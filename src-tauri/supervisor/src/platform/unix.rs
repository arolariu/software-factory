use std::{
    fs::File,
    io,
    os::fd::AsRawFd,
    os::unix::process::CommandExt,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

const FORCE_GRACE: Duration = Duration::from_secs(1);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

pub(crate) struct OwnedChild {
    child: Child,
    group: libc::pid_t,
    watcher: Option<libc::pid_t>,
    finished: bool,
}

impl OwnedChild {
    pub(crate) fn spawn<T>(
        command: &mut Command,
        lock: Option<&File>,
        before_spawn: impl FnOnce() -> io::Result<T>,
    ) -> io::Result<(Self, T)> {
        let pending_watcher = PendingDeathWatch::spawn(lock.map(AsRawFd::as_raw_fd))?;
        let prepared = match before_spawn() {
            Ok(prepared) => prepared,
            Err(error) => {
                drop(pending_watcher);
                return Err(error);
            }
        };
        let child = match command.process_group(0).spawn() {
            Ok(child) => child,
            Err(error) => {
                drop(pending_watcher);
                return Err(error);
            }
        };
        let mut child = child;
        let group = match libc::pid_t::try_from(child.id()) {
            Ok(group) => group,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::other(
                    "The desktop sidecar process identifier is unavailable.",
                ));
            }
        };
        let watcher = match pending_watcher.watch(group) {
            Ok(watcher) => watcher,
            Err(error) => {
                let _ = signal_group(group, libc::SIGKILL);
                let _ = child.wait();
                return Err(error);
            }
        };
        Ok((
            Self {
                child,
                group,
                watcher: Some(watcher),
                finished: false,
            },
            prepared,
        ))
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
        let mut status = None;
        let mut terminated = false;
        loop {
            if status.is_none() {
                status = self.child.try_wait()?;
            }
            if let Some(status) = status.as_ref() {
                if !terminated {
                    signal_group(self.group, libc::SIGTERM)?;
                    terminated = true;
                }
                if !group_exists(self.group) {
                    self.finish_watcher();
                    self.finished = true;
                    return Ok(*status);
                }
            }

            let now = Instant::now();
            if !terminated && now >= terminate_at {
                signal_group(self.group, libc::SIGTERM)?;
                terminated = true;
            }
            if now >= deadline {
                return self.force_stop_tree();
            }
            thread::sleep(POLL_INTERVAL);
        }
    }

    pub(crate) fn force_stop_tree(&mut self) -> io::Result<ExitStatus> {
        signal_group(self.group, libc::SIGTERM)?;
        signal_group(self.group, libc::SIGKILL)?;
        let status = self.child.wait()?;
        self.finish_watcher();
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

impl OwnedChild {
    fn finish_watcher(&mut self) {
        let Some(watcher) = self.watcher.take() else {
            return;
        };
        unsafe {
            libc::kill(watcher, libc::SIGKILL);
        }
        loop {
            let waited = unsafe { libc::waitpid(watcher, std::ptr::null_mut(), 0) };
            if waited == watcher || waited == -1 && last_error() != libc::EINTR {
                break;
            }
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

fn group_exists(group: libc::pid_t) -> bool {
    let result = unsafe { libc::kill(-group, 0) };
    result == 0 || last_error() != libc::ESRCH
}

fn last_error() -> libc::c_int {
    io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

struct PendingDeathWatch {
    watcher: libc::pid_t,
    message: libc::c_int,
}

impl PendingDeathWatch {
    fn spawn(close: Option<libc::c_int>) -> io::Result<Self> {
        let mut descriptors = [-1; 2];
        if unsafe { libc::pipe(descriptors.as_mut_ptr()) } == -1 {
            return Err(io::Error::last_os_error());
        }
        let read = descriptors[0];
        let write = descriptors[1];
        if let Err(error) = set_close_on_exec(read).and_then(|_| set_close_on_exec(write)) {
            unsafe {
                libc::close(read);
                libc::close(write);
            }
            return Err(error);
        }
        let parent = unsafe { libc::getpid() };
        match unsafe { libc::fork() } {
            0 => {
                run_death_watch(read, write, parent, close);
            }
            -1 => {
                unsafe {
                    libc::close(read);
                    libc::close(write);
                }
                Err(io::Error::last_os_error())
            }
            watcher => {
                unsafe {
                    libc::close(read);
                }
                Ok(Self {
                    watcher,
                    message: write,
                })
            }
        }
    }

    fn watch(mut self, group: libc::pid_t) -> io::Result<libc::pid_t> {
        write_process_group(self.message, group)?;
        unsafe {
            libc::close(self.message);
        }
        self.message = -1;
        Ok(self.watcher)
    }
}

impl Drop for PendingDeathWatch {
    fn drop(&mut self) {
        if self.message != -1 {
            unsafe {
                libc::close(self.message);
                libc::kill(self.watcher, libc::SIGKILL);
            }
            loop {
                let waited = unsafe { libc::waitpid(self.watcher, std::ptr::null_mut(), 0) };
                if waited == self.watcher || waited == -1 && last_error() != libc::EINTR {
                    break;
                }
            }
        }
    }
}

fn write_process_group(descriptor: libc::c_int, group: libc::pid_t) -> io::Result<()> {
    let encoded = group.to_ne_bytes();
    let mut bytes = encoded.as_slice();
    while !bytes.is_empty() {
        let written = unsafe { libc::write(descriptor, bytes.as_ptr().cast(), bytes.len()) };
        if written > 0 {
            bytes = &bytes[written as usize..];
        } else if written == -1 && last_error() == libc::EINTR {
            continue;
        } else {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn set_close_on_exec(descriptor: libc::c_int) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(descriptor, libc::F_GETFD) };
    if flags == -1
        || unsafe { libc::fcntl(descriptor, libc::F_SETFD, flags | libc::FD_CLOEXEC) } == -1
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn run_death_watch(
    read: libc::c_int,
    write: libc::c_int,
    supervisor: libc::pid_t,
    close: Option<libc::c_int>,
) -> ! {
    unsafe {
        libc::close(write);
        if let Some(close) = close {
            libc::close(close);
        }
        libc::close(libc::STDIN_FILENO);
        libc::close(libc::STDOUT_FILENO);
        libc::close(libc::STDERR_FILENO);
        libc::setsid();
    }
    let group = read_process_group(read);
    unsafe {
        libc::close(read);
    }
    let Some(group) = group else {
        unsafe {
            libc::_exit(0);
        }
    };
    loop {
        let parent_changed = unsafe { libc::getppid() } != supervisor;
        let parent_missing =
            unsafe { libc::kill(supervisor, 0) } == -1 && last_error() == libc::ESRCH;
        if parent_changed || parent_missing {
            unsafe {
                libc::kill(-group, libc::SIGKILL);
                libc::_exit(0);
            }
        }
        if unsafe { libc::kill(-group, 0) } == -1 && last_error() == libc::ESRCH {
            unsafe {
                libc::_exit(0);
            }
        }
        let pause = libc::timespec {
            tv_sec: 0,
            tv_nsec: POLL_INTERVAL.as_nanos() as libc::c_long,
        };
        unsafe {
            libc::nanosleep(&pause, std::ptr::null_mut());
        }
    }
}

fn read_process_group(read: libc::c_int) -> Option<libc::pid_t> {
    let mut group = 0_i32;
    let mut offset = 0;
    let bytes = &mut group.to_ne_bytes();
    while offset < bytes.len() {
        let received = unsafe {
            libc::read(
                read,
                bytes[offset..].as_mut_ptr().cast(),
                bytes.len() - offset,
            )
        };
        if received > 0 {
            offset += received as usize;
        } else if received == -1 && last_error() == libc::EINTR {
            continue;
        } else {
            return None;
        }
    }
    group = libc::pid_t::from_ne_bytes(*bytes);
    (group > 0).then_some(group)
}
