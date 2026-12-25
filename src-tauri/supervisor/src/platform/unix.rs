use std::{
    io,
    os::unix::process::CommandExt,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const FORCE_GRACE: Duration = Duration::from_millis(500);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub(crate) struct OwnedChild {
    child: Child,
    pgid: libc::pid_t,
    finished: bool,
    // Dropping this ends the owner thread. Fields drop after `Drop::drop`, so the child is
    // reaped first.
    _owner: mpsc::Sender<()>,
}

impl OwnedChild {
    pub(crate) fn spawn(mut command: Command) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        let parent_pid = unsafe { libc::getpid() };

        // A session of its own gives the child a process group, which ends as one. It has no terminal
        // there: a shell that wants the app's one would only stop itself. Its files are for the owner alone.
        unsafe {
            command.pre_exec(move || {
                libc::umask(0o077);
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                #[cfg(target_os = "linux")]
                {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) == -1 {
                        return Err(io::Error::last_os_error());
                    }
                    if libc::getppid() != parent_pid {
                        libc::_exit(1);
                    }
                }
                Ok(())
            });
        }

        // Linux sends the parent-death signal when the thread that forked ends, not the whole app.
        // The caller's thread may end right after start-up, so fork on one that outlives the child.
        let (owner, released) = mpsc::channel::<()>();
        let (report, spawned) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("factory-desktop-owner".into())
            .spawn(move || {
                let _ = report.send(command.spawn());
                let _ = released.recv();
            })?;
        let mut child = spawned
            .recv()
            .map_err(|_| io::Error::other("The desktop sidecar owner thread ended early."))??;
        let pgid = match libc::pid_t::try_from(child.id()) {
            Ok(pid) => pid,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::other(
                    "The desktop sidecar process identifier is unavailable.",
                ));
            }
        };
        Ok(Self {
            child,
            pgid,
            finished: false,
            _owner: owner,
        })
    }

    pub(crate) fn stdin(&mut self) -> Option<&mut ChildStdin> {
        self.child.stdin.as_mut()
    }

    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    /// Closes its input, which asks the child to end. If it hasn't after this time, it's forced to.
    pub(crate) fn stop_tree(&mut self, timeout: Duration) -> io::Result<ExitStatus> {
        if self.finished {
            return self.child.wait();
        }
        drop(self.child.stdin.take());
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait()? {
                let _ = signal_group(self.pgid, libc::SIGKILL);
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
        let _ = signal_group(self.pgid, libc::SIGTERM);
        let grace_deadline = Instant::now() + FORCE_GRACE;
        while Instant::now() < grace_deadline {
            if let Some(status) = self.child.try_wait()? {
                let _ = signal_group(self.pgid, libc::SIGKILL);
                self.finished = true;
                return Ok(status);
            }
            thread::sleep(POLL_INTERVAL);
        }
        let _ = signal_group(self.pgid, libc::SIGKILL);
        let status = self.child.wait()?;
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

fn signal_group(pgid: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
    let result = unsafe { libc::kill(-pgid, signal) };
    if result == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(error)
    }
}
