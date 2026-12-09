use std::{
    io,
    os::unix::process::CommandExt,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

use crate::unix_process::process_scope_members;

const FORCE_PROOF_TIMEOUT: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub(crate) struct OwnedChild {
    child: Child,
    session: libc::pid_t,
    scope_owner: libc::pid_t,
    finished: bool,
    identity_pinned: bool,
}

impl OwnedChild {
    #[cfg(any(test, target_os = "macos"))]
    pub(crate) fn spawn(command: &mut Command) -> io::Result<Self> {
        Self::spawn_scoped(command, false)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn spawn_with_reaper(command: &mut Command) -> io::Result<Self> {
        Self::spawn_scoped(command, true)
    }

    fn spawn_scoped(command: &mut Command, reaper: bool) -> io::Result<Self> {
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        let mut child = command.spawn()?;
        let session = match libc::pid_t::try_from(child.id()) {
            Ok(session) => session,
            Err(_) => {
                let _ = child.kill();
                let _ = reap_child(&mut child, Instant::now() + FORCE_PROOF_TIMEOUT);
                return Err(io::Error::other(
                    "The desktop guardian process identifier is unavailable.",
                ));
            }
        };
        Ok(Self {
            child,
            session,
            scope_owner: if reaper {
                libc::pid_t::try_from(std::process::id()).map_err(io::Error::other)?
            } else {
                session
            },
            finished: false,
            identity_pinned: true,
        })
    }

    pub(crate) fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    #[cfg(test)]
    pub(crate) fn has_exited(&mut self) -> io::Result<bool> {
        Ok(self.child.try_wait()?.is_some())
    }

    pub(crate) fn stop_tree(&mut self, timeout: Duration) -> io::Result<ExitStatus> {
        if self.finished {
            return cached_exit_status(&mut self.child);
        }

        let status = settle_stop(self, timeout)?;
        self.finished = true;
        Ok(status)
    }

    pub(crate) fn force_stop_tree(&mut self) -> io::Result<ExitStatus> {
        if self.finished {
            return cached_exit_status(&mut self.child);
        }

        let status = settle_stop(self, Duration::ZERO)?;
        self.finished = true;
        Ok(status)
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.force_stop_tree();
        }
    }
}

trait StopOperations {
    type Status;

    fn leader_exited(&mut self) -> io::Result<bool>;
    fn group_quiescent(&mut self) -> io::Result<bool>;
    fn request_force(&mut self) -> io::Result<()>;
    fn reap_before(&mut self, deadline: Instant) -> io::Result<Self::Status>;
}

impl StopOperations for OwnedChild {
    type Status = ExitStatus;

    fn leader_exited(&mut self) -> io::Result<bool> {
        #[cfg(target_os = "macos")]
        {
            return Ok(self.child.try_wait()?.is_some());
        }

        #[cfg(not(target_os = "macos"))]
        match leader_exited(self.session) {
            Err(error) if error.raw_os_error() == Some(libc::ECHILD) => {
                self.identity_pinned = false;
                Err(error)
            }
            result => result,
        }
    }

    fn group_quiescent(&mut self) -> io::Result<bool> {
        group_quiescent(self.session, self.scope_owner)
    }

    fn request_force(&mut self) -> io::Result<()> {
        if !self.identity_pinned {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The desktop guardian process identity is no longer reserved.",
            ));
        }
        signal_scope(self.session, self.scope_owner, libc::SIGKILL)
    }

    fn reap_before(&mut self, deadline: Instant) -> io::Result<ExitStatus> {
        match reap_child(&mut self.child, deadline) {
            Ok(status) => {
                self.identity_pinned = false;
                Ok(status)
            }
            Err(error) if error.kind() == io::ErrorKind::TimedOut => Err(error),
            Err(error) => {
                self.identity_pinned = false;
                Err(error)
            }
        }
    }
}

fn signal_process(process: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
    loop {
        let result = unsafe { libc::kill(process, signal) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error().unwrap_or(0) {
            libc::ESRCH => return Ok(()),
            libc::EINTR => continue,
            _ => return Err(error),
        }
    }
}

fn signal_scope(session: libc::pid_t, owner: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
    for process in process_scope_members(session, owner)? {
        signal_process(process, signal)?;
    }
    if process_session_exists(session)? {
        signal_process(session, signal)?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn leader_exited(process: libc::pid_t) -> io::Result<bool> {
    let process = libc::id_t::try_from(process).map_err(io::Error::other)?;
    let mut information: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                process,
                &mut information,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == 0 {
            return Ok(information.si_signo == libc::SIGCHLD
                && matches!(
                    information.si_code,
                    libc::CLD_EXITED | libc::CLD_KILLED | libc::CLD_DUMPED
                ));
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return Err(error);
    }
}

fn reap_child(child: &mut Child, deadline: Instant) -> io::Result<ExitStatus> {
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "The desktop guardian was not reaped before the cleanup deadline.",
            ));
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn cached_exit_status(child: &mut Child) -> io::Result<ExitStatus> {
    child
        .try_wait()?
        .ok_or_else(|| io::Error::other("The desktop guardian cleanup is incomplete."))
}

fn group_quiescent(session: libc::pid_t, owner: libc::pid_t) -> io::Result<bool> {
    Ok(process_scope_members(session, owner)?.is_empty())
}

fn process_session_exists(process: libc::pid_t) -> io::Result<bool> {
    loop {
        let result = unsafe { libc::getsid(process) };
        if result >= 0 {
            return Ok(result == process);
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error().unwrap_or(0) {
            libc::ESRCH => return Ok(false),
            libc::EINTR => continue,
            _ => return Err(error),
        }
    }
}

fn settle_stop<T: StopOperations>(operations: &mut T, timeout: Duration) -> io::Result<T::Status> {
    let deadline = Instant::now() + timeout;
    loop {
        if operations.leader_exited()? && operations.group_quiescent()? {
            return operations.reap_before(Instant::now() + FORCE_PROOF_TIMEOUT);
        }
        if Instant::now() >= deadline {
            return settle_forced_stop(operations);
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn settle_forced_stop<T: StopOperations>(operations: &mut T) -> io::Result<T::Status> {
    let deadline = Instant::now() + FORCE_PROOF_TIMEOUT;
    loop {
        operations.request_force()?;
        if operations.leader_exited()? && operations.group_quiescent()? {
            return operations.reap_before(Instant::now() + FORCE_PROOF_TIMEOUT);
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "The desktop guardian process session did not become quiescent.",
            ));
        }
        thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use std::{
        io,
        time::{Duration, Instant},
    };

    use super::{StopOperations, settle_stop};

    #[derive(Default)]
    struct OrderProbe {
        events: Vec<&'static str>,
        force_requests: usize,
        forced: bool,
    }

    impl StopOperations for OrderProbe {
        type Status = ();

        fn leader_exited(&mut self) -> io::Result<bool> {
            self.events.push("leader-exit");
            Ok(true)
        }

        fn group_quiescent(&mut self) -> io::Result<bool> {
            self.events.push("group-proof");
            Ok(self.forced)
        }

        fn request_force(&mut self) -> io::Result<()> {
            self.events.push("force");
            self.force_requests += 1;
            self.forced = true;
            Ok(())
        }

        fn reap_before(&mut self, deadline: Instant) -> io::Result<()> {
            assert!(deadline > Instant::now());
            self.events.push("reap");
            Ok(())
        }
    }

    #[test]
    fn stop_tree_signals_force_before_reaping_exited_leader() {
        let mut probe = OrderProbe::default();

        settle_stop(&mut probe, Duration::ZERO).unwrap();

        assert_eq!(probe.force_requests, 1);
        assert_eq!(
            probe.events,
            [
                "leader-exit",
                "group-proof",
                "force",
                "leader-exit",
                "group-proof",
                "reap",
            ]
        );
    }

    #[derive(Default)]
    struct RepeatedForceProbe {
        force_requests: usize,
    }

    impl StopOperations for RepeatedForceProbe {
        type Status = ();

        fn leader_exited(&mut self) -> io::Result<bool> {
            Ok(self.force_requests >= 2)
        }

        fn group_quiescent(&mut self) -> io::Result<bool> {
            Ok(true)
        }

        fn request_force(&mut self) -> io::Result<()> {
            self.force_requests += 1;
            Ok(())
        }

        fn reap_before(&mut self, _deadline: Instant) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn forced_stop_repeats_signalling_while_the_leader_survives() {
        let mut probe = RepeatedForceProbe::default();

        settle_stop(&mut probe, Duration::ZERO).unwrap();

        assert_eq!(probe.force_requests, 2);
    }
}
