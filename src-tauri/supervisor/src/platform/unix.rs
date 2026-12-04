use std::{
    io,
    os::unix::process::CommandExt,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

const FORCE_GRACE: Duration = Duration::from_secs(1);
const FORCE_PROOF_TIMEOUT: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub(crate) struct OwnedChild {
    child: Child,
    group: libc::pid_t,
    finished: bool,
}

impl OwnedChild {
    pub(crate) fn spawn(command: &mut Command) -> io::Result<Self> {
        let mut child = command.process_group(0).spawn()?;
        let group = match libc::pid_t::try_from(child.id()) {
            Ok(group) => group,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::other(
                    "The desktop guardian process identifier is unavailable.",
                ));
            }
        };
        Ok(Self {
            child,
            group,
            finished: false,
        })
    }

    pub(crate) fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    pub(crate) fn stop_tree(&mut self, timeout: Duration) -> io::Result<ExitStatus> {
        if self.finished {
            return self.child.wait();
        }

        let deadline = Instant::now() + timeout;
        let terminate_at = deadline
            .checked_sub(FORCE_GRACE)
            .unwrap_or_else(Instant::now);
        let mut termination_requested = false;
        loop {
            if leader_exited(self.group)? {
                return self.finish(deadline);
            }

            let now = Instant::now();
            if !termination_requested && now >= terminate_at {
                signal_group(self.group, libc::SIGTERM)?;
                termination_requested = true;
            }
            if now >= deadline {
                return self.force_stop_tree();
            }
            thread::sleep(POLL_INTERVAL);
        }
    }

    pub(crate) fn force_stop_tree(&mut self) -> io::Result<ExitStatus> {
        if leader_exited(self.group)? {
            return self.finish(Instant::now() + FORCE_PROOF_TIMEOUT);
        }

        signal_group(self.group, libc::SIGTERM)?;
        let deadline = Instant::now() + FORCE_PROOF_TIMEOUT;
        loop {
            if leader_exited(self.group)? {
                return self.finish(deadline);
            }
            if Instant::now() >= deadline {
                signal_group(self.group, libc::SIGKILL)?;
                return self.finish(Instant::now() + FORCE_PROOF_TIMEOUT);
            }
            thread::sleep(POLL_INTERVAL);
        }
    }

    fn finish(&mut self, deadline: Instant) -> io::Result<ExitStatus> {
        let status = self.child.wait()?;
        // The guardian can exit before descendants that share its process group.
        if group_exists(self.group) {
            signal_group(self.group, libc::SIGTERM)?;
            let grace_deadline = std::cmp::min(
                deadline,
                Instant::now()
                    .checked_add(FORCE_GRACE)
                    .unwrap_or_else(Instant::now),
            );
            if wait_for_group_to_disappear(self.group, grace_deadline).is_err() {
                signal_group(self.group, libc::SIGKILL)?;
                wait_for_group_to_disappear(self.group, Instant::now() + FORCE_PROOF_TIMEOUT)?;
            }
        }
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

fn signal_group(group: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
    let result = unsafe { libc::kill(-group, signal) };
    if result == 0 || last_error() == libc::ESRCH {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn leader_exited(group: libc::pid_t) -> io::Result<bool> {
    // WNOWAIT keeps the guardian's PID and group identity reserved until cleanup is settled.
    let mut status = 0;
    loop {
        let result =
            unsafe { libc::waitpid(group, &raw mut status, libc::WNOHANG | libc::WNOWAIT) };
        if result == group {
            return Ok(true);
        }
        if result == 0 {
            return Ok(false);
        }
        if last_error() == libc::EINTR {
            continue;
        }
        return Err(io::Error::last_os_error());
    }
}

fn wait_for_group_to_disappear(group: libc::pid_t, deadline: Instant) -> io::Result<()> {
    while group_exists(group) {
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "The desktop guardian process group did not become empty.",
            ));
        }
        thread::sleep(POLL_INTERVAL);
    }
    Ok(())
}

fn group_exists(group: libc::pid_t) -> bool {
    let result = unsafe { libc::kill(-group, 0) };
    result == 0 || last_error() != libc::ESRCH
}

fn last_error() -> libc::c_int {
    io::Error::last_os_error().raw_os_error().unwrap_or(0)
}
