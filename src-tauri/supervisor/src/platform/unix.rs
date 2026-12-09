use std::{
    io,
    os::unix::process::CommandExt,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "linux")]
use std::fs;

const FORCE_PROOF_TIMEOUT: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub(crate) struct OwnedChild {
    child: Child,
    group: libc::pid_t,
    finished: bool,
    force_requested: bool,
    identity_pinned: bool,
}

impl OwnedChild {
    pub(crate) fn spawn(command: &mut Command) -> io::Result<Self> {
        let mut child = command.process_group(0).spawn()?;
        let group = match libc::pid_t::try_from(child.id()) {
            Ok(group) => group,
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
            group,
            finished: false,
            force_requested: false,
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
        match leader_exited(self.group) {
            Err(error) if error.raw_os_error() == Some(libc::ECHILD) => {
                self.identity_pinned = false;
                Err(error)
            }
            result => result,
        }
    }

    fn group_quiescent(&mut self) -> io::Result<bool> {
        group_quiescent(self.group)
    }

    fn request_force(&mut self) -> io::Result<()> {
        if self.force_requested {
            return Ok(());
        }
        if !self.identity_pinned {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The desktop guardian process identity is no longer reserved.",
            ));
        }
        self.force_requested = true;
        signal_group(self.group, libc::SIGKILL)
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

fn signal_group(group: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
    loop {
        let result = unsafe { libc::kill(-group, signal) };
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

fn group_quiescent(group: libc::pid_t) -> io::Result<bool> {
    loop {
        let result = unsafe { libc::kill(-group, 0) };
        if result == 0 {
            break;
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error().unwrap_or(0) {
            libc::ESRCH => return Ok(true),
            libc::EINTR => continue,
            _ => return Err(error),
        }
    }

    for process in process_group_members(group)? {
        // A zombie leader still satisfies kill(-pgid, 0); it is the one member
        // allowed while the leader remains unreaped.
        if process != group {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(target_os = "linux")]
fn process_group_members(group: libc::pid_t) -> io::Result<Vec<libc::pid_t>> {
    let mut members = Vec::new();
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Ok(process) = name.parse::<libc::pid_t>() else {
            continue;
        };
        let stat = match fs::read_to_string(entry.path().join("stat")) {
            Ok(stat) => stat,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                ) =>
            {
                continue;
            }
            Err(error) => return Err(error),
        };
        let Some(process_group) = stat_process_group(&stat) else {
            continue;
        };
        if process_group == group {
            members.push(process);
        }
    }
    Ok(members)
}

#[cfg(target_os = "linux")]
fn stat_process_group(stat: &str) -> Option<libc::pid_t> {
    let mut fields = stat.get(stat.rfind(')')? + 1..)?.split_whitespace();
    let _state = fields.next()?;
    let _parent = fields.next()?;
    fields.next()?.parse().ok()
}

#[cfg(target_os = "macos")]
fn process_group_members(group: libc::pid_t) -> io::Result<Vec<libc::pid_t>> {
    const PROC_PGRP_ONLY: u32 = 2;
    const MAX_GROUP_SNAPSHOT_MEMBERS: usize = 65_536;

    let group_id = u32::try_from(group).map_err(io::Error::other)?;
    let required =
        unsafe { libc::proc_listpids(PROC_PGRP_ONLY, group_id, std::ptr::null_mut(), 0) };
    if required < 0 {
        return Err(io::Error::last_os_error());
    }
    if required == 0 {
        return Ok(Vec::new());
    }

    let entry_size = std::mem::size_of::<libc::pid_t>();
    let mut capacity = (required as usize / entry_size).max(1) + 8;
    while capacity <= MAX_GROUP_SNAPSHOT_MEMBERS {
        let size = libc::c_int::try_from(capacity * entry_size).map_err(io::Error::other)?;
        let mut members = vec![0; capacity];
        let written = unsafe {
            libc::proc_listpids(PROC_PGRP_ONLY, group_id, members.as_mut_ptr().cast(), size)
        };
        if written < 0 {
            return Err(io::Error::last_os_error());
        }
        let written = written as usize;
        if written < size as usize {
            members.truncate(written / entry_size);
            return Ok(members);
        }
        capacity = capacity.saturating_mul(2);
    }
    Err(io::Error::other(
        "The owned desktop guardian process group snapshot was too large.",
    ))
}

fn settle_stop<T: StopOperations>(operations: &mut T, timeout: Duration) -> io::Result<T::Status> {
    let deadline = Instant::now() + timeout;
    loop {
        if operations.leader_exited()? && operations.group_quiescent()? {
            return operations.reap_before(Instant::now() + FORCE_PROOF_TIMEOUT);
        }
        if Instant::now() >= deadline {
            operations.request_force()?;
            return settle_forced_stop(operations);
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn settle_forced_stop<T: StopOperations>(operations: &mut T) -> io::Result<T::Status> {
    let deadline = Instant::now() + FORCE_PROOF_TIMEOUT;
    loop {
        if operations.leader_exited()? && operations.group_quiescent()? {
            return operations.reap_before(Instant::now() + FORCE_PROOF_TIMEOUT);
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "The desktop guardian process group did not become quiescent.",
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
}
