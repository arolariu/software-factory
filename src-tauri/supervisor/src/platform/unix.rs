use std::{
    io,
    os::unix::process::CommandExt,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

const FORCE_PROOF_TIMEOUT: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub(crate) struct OwnedChild {
    child: Child,
    group: libc::pid_t,
    finished: bool,
    force_requested: bool,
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
            force_requested: false,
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
        let mut leader_status = None;
        loop {
            if leader_status.is_none() && leader_exited(self.group)? {
                leader_status = Some(self.child.wait()?);
            }
            if let Some(status) = leader_status
                && !group_exists(self.group)?
            {
                self.finished = true;
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return self.force_stop_tree();
            }
            thread::sleep(POLL_INTERVAL);
        }
    }

    pub(crate) fn force_stop_tree(&mut self) -> io::Result<ExitStatus> {
        if self.finished {
            return self.child.wait();
        }

        if !self.force_requested {
            signal_group(self.group, libc::SIGKILL)?;
            self.force_requested = true;
        }
        let status = self.child.wait()?;
        wait_for_group_to_disappear(self.group, Instant::now() + FORCE_PROOF_TIMEOUT)?;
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

fn leader_exited(group: libc::pid_t) -> io::Result<bool> {
    // WNOWAIT lets cleanup observe exit without reaping the guardian during the poll.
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
    while group_exists(group)? {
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

fn group_exists(group: libc::pid_t) -> io::Result<bool> {
    loop {
        let result = unsafe { libc::kill(-group, 0) };
        if result == 0 {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error().unwrap_or(0) {
            libc::ESRCH => return Ok(false),
            libc::EINTR => continue,
            _ => return Err(error),
        }
    }
}

fn last_error() -> libc::c_int {
    io::Error::last_os_error().raw_os_error().unwrap_or(0)
}
