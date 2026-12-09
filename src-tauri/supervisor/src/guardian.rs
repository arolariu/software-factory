use std::{
    env,
    ffi::OsString,
    io::{self, Read, Write},
    path::PathBuf,
    process::Stdio,
    sync::mpsc,
    thread,
    time::Duration,
};

use zeroize::{Zeroize, Zeroizing};

use platform::NodeTree;

const PRIVATE_FRAME_BYTES: usize = 64;
const NODE_STOP_TIMEOUT: Duration = Duration::from_secs(4);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const SANITIZED_STARTUP_ERROR: &[u8] = b"error startup\n";

#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(unix)]
static TERMINATION_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug)]
pub(crate) struct GuardianOptions {
    pub(crate) node: PathBuf,
    pub(crate) stage: PathBuf,
    pub(crate) node_args: Vec<OsString>,
}

impl GuardianOptions {
    fn from_args(mut arguments: impl Iterator<Item = OsString>) -> io::Result<Self> {
        let node = arguments
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing Node path."))?;
        let stage = arguments
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing stage path."))?;
        if arguments.next().as_deref() != Some(std::ffi::OsStr::new("--")) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Missing Node argument separator.",
            ));
        }
        let node_args = arguments.collect::<Vec<_>>();
        if node_args.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Missing Node arguments.",
            ));
        }
        Ok(Self {
            node: node.into(),
            stage: stage.into(),
            node_args,
        })
    }
}

pub fn run_from_args() -> io::Result<()> {
    run(GuardianOptions::from_args(env::args_os().skip(1))?)
}

pub(crate) fn run(options: GuardianOptions) -> io::Result<()> {
    #[cfg(unix)]
    {
        unsafe { libc::umask(0o077) };
        #[cfg(target_os = "linux")]
        install_subreaper()?;
        install_signal_handler()?;
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    supervise(options, stdin, stdout)
}

fn supervise(
    options: GuardianOptions,
    mut input: impl Read + Send + 'static,
    output: impl Write + Send + 'static,
) -> io::Result<()> {
    let mut frame = Zeroizing::new([0_u8; PRIVATE_FRAME_BYTES]);
    match input.read_exact(frame.as_mut_slice()) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
        Err(error) => return Err(error),
    }

    let mut node = match NodeTree::spawn(options) {
        Ok(node) => node,
        Err(_) => {
            let mut output = output;
            output.write_all(SANITIZED_STARTUP_ERROR)?;
            output.flush()?;
            return Ok(());
        }
    };
    let mut node_input = node
        .take_stdin()
        .ok_or_else(|| io::Error::other("The desktop Node control pipe is unavailable."))?;
    let node_output = node
        .take_stdout()
        .ok_or_else(|| io::Error::other("The desktop Node readiness pipe is unavailable."))?;
    if let Err(error) = node_input
        .write_all(frame.as_slice())
        .and_then(|_| node_input.flush())
    {
        frame.zeroize();
        node.force_stop_tree()?;
        let mut output = output;
        let _ = output.write_all(SANITIZED_STARTUP_ERROR);
        let _ = output.flush();
        return Err(error);
    }
    frame.zeroize();

    enum Event {
        Control(io::Result<()>),
        NodeExited,
        NodeOutput(io::Result<()>),
        Termination,
    }

    let (event_send, event_receive) = mpsc::channel();
    let control_send = event_send.clone();
    thread::spawn(move || {
        let state = io::copy(&mut input, &mut node_input).map(|_| ());
        let _ = control_send.send(Event::Control(state));
    });
    thread::spawn(move || {
        let mut node_output = node_output;
        let mut output = output;
        let state = io::copy(&mut node_output, &mut output).map(|_| ());
        let _ = event_send.send(Event::NodeOutput(state));
    });

    let event = loop {
        if termination_requested() {
            break Event::Termination;
        }
        if node.has_exited()? {
            break Event::NodeExited;
        }
        match event_receive.recv_timeout(POLL_INTERVAL) {
            Ok(event) => break event,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                node.force_stop_tree()?;
                return Err(io::Error::other(
                    "The desktop supervision relays stopped unexpectedly.",
                ));
            }
        }
    };

    match event {
        Event::Control(result) => {
            node.stop_tree(NODE_STOP_TIMEOUT)?;
            result
        }
        Event::NodeExited => {
            node.force_stop_after_node_exit()?;
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "The desktop Node process exited unexpectedly.",
            ))
        }
        Event::NodeOutput(result) => {
            node.force_stop_after_node_exit()?;
            result.and_then(|_| {
                Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "The desktop Node process exited unexpectedly.",
                ))
            })
        }
        Event::Termination => node.stop_tree(NODE_STOP_TIMEOUT),
    }
}

#[cfg(unix)]
fn termination_requested() -> bool {
    TERMINATION_REQUESTED.load(Ordering::Relaxed)
}

#[cfg(not(unix))]
fn termination_requested() -> bool {
    false
}

#[cfg(unix)]
fn install_signal_handler() -> io::Result<()> {
    TERMINATION_REQUESTED.store(false, Ordering::Relaxed);
    extern "C" fn request_termination(_: libc::c_int) {
        TERMINATION_REQUESTED.store(true, Ordering::Relaxed);
    }
    let handler = request_termination as *const () as libc::sighandler_t;
    let previous = unsafe { libc::signal(libc::SIGTERM, handler) };
    if previous == libc::SIG_ERR {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn node_command(options: &GuardianOptions) -> std::process::Command {
    let mut command = std::process::Command::new(&options.node);
    command.env_clear();
    for (name, value) in env::vars_os() {
        if environment_is_allowed(&name) {
            command.env(name, value);
        }
    }
    command
        .args(&options.node_args)
        .current_dir(&options.stage)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

pub(crate) fn environment_is_allowed(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_uppercase();
    #[cfg(test)]
    if name.starts_with("FACTORY_TEST_") {
        return true;
    }
    matches!(
        name.as_str(),
        "PATH"
            | "PATHEXT"
            | "SYSTEMROOT"
            | "COMSPEC"
            | "WINDIR"
            | "TEMP"
            | "TMP"
            | "TMPDIR"
            | "HOME"
            | "USERPROFILE"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "PROGRAMDATA"
            | "XDG_CACHE_HOME"
            | "XDG_CONFIG_HOME"
            | "XDG_DATA_HOME"
            | "XDG_RUNTIME_DIR"
            | "XDG_STATE_HOME"
            | "DBUS_SESSION_BUS_ADDRESS"
            | "GNOME_KEYRING_CONTROL"
            | "SSH_AUTH_SOCK"
            | "DISPLAY"
            | "WAYLAND_DISPLAY"
            | "XAUTHORITY"
            | "LANG"
            | "LC_ALL"
            | "LC_CTYPE"
            | "TZ"
            | "HTTP_PROXY"
            | "HTTPS_PROXY"
            | "ALL_PROXY"
            | "NO_PROXY"
            | "SSL_CERT_FILE"
            | "SSL_CERT_DIR"
            | "NODE_EXTRA_CA_CERTS"
            | "FACTORY_REPOSITORY_AUTO_SYNC"
            | "FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS"
    )
}

#[cfg(windows)]
mod platform {
    use std::{
        io, mem,
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        process::{Child, ChildStdin, ChildStdout},
        ptr::null,
        thread,
        time::{Duration, Instant},
    };

    use windows_sys::Win32::System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
            QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        },
        Threading::CREATE_NO_WINDOW,
    };

    use super::{GuardianOptions, POLL_INTERVAL, node_command};

    pub(super) struct NodeTree {
        child: Child,
        job: OwnedHandle,
        finished: bool,
    }

    impl NodeTree {
        pub(super) fn spawn(options: GuardianOptions) -> io::Result<Self> {
            let job = create_job()?;
            let mut child = node_command(&options)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()?;
            if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0
            {
                let error = io::Error::last_os_error();
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            Ok(Self {
                child,
                job,
                finished: false,
            })
        }

        pub(super) fn take_stdin(&mut self) -> Option<ChildStdin> {
            self.child.stdin.take()
        }

        pub(super) fn take_stdout(&mut self) -> Option<ChildStdout> {
            self.child.stdout.take()
        }

        pub(super) fn has_exited(&mut self) -> io::Result<bool> {
            Ok(self.child.try_wait()?.is_some())
        }

        pub(super) fn force_stop_after_node_exit(&mut self) -> io::Result<()> {
            self.force_stop_tree()
        }

        pub(super) fn stop_tree(&mut self, timeout: Duration) -> io::Result<()> {
            let deadline = Instant::now() + timeout;
            while self.child.try_wait()?.is_none() {
                if Instant::now() >= deadline {
                    return self.force_stop_tree();
                }
                thread::sleep(POLL_INTERVAL);
            }
            let proof_deadline = Instant::now() + Duration::from_secs(2);
            terminate_active_job(&self.job, proof_deadline)?;
            self.child.wait()?;
            wait_for_empty_job(&self.job, proof_deadline)?;
            self.finished = true;
            Ok(())
        }

        pub(super) fn force_stop_tree(&mut self) -> io::Result<()> {
            let deadline = Instant::now() + Duration::from_secs(2);
            terminate_active_job(&self.job, deadline)?;
            self.child.wait()?;
            wait_for_empty_job(&self.job, deadline)?;
            self.finished = true;
            Ok(())
        }
    }

    impl Drop for NodeTree {
        fn drop(&mut self) {
            if !self.finished {
                let _ = self.force_stop_tree();
            }
        }
    }

    fn create_job() -> io::Result<OwnedHandle> {
        let raw = unsafe { CreateJobObjectW(null(), null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    fn active_processes(job: &OwnedHandle) -> io::Result<u32> {
        let mut information = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let mut returned = 0;
        if unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut information).cast(),
                mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                &raw mut returned,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(information.ActiveProcesses)
    }

    fn terminate_active_job(job: &OwnedHandle, deadline: Instant) -> io::Result<()> {
        if active_processes(job)? == 0 {
            return Ok(());
        }
        if unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        wait_for_empty_job(job, deadline)
    }

    fn wait_for_empty_job(job: &OwnedHandle, deadline: Instant) -> io::Result<()> {
        while active_processes(job)? != 0 {
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "The desktop Node job did not become empty.",
                ));
            }
            thread::sleep(POLL_INTERVAL);
        }
        Ok(())
    }
}

#[cfg(unix)]
mod platform {
    use std::{
        io,
        process::{Child, ChildStdin, ChildStdout},
        thread,
        time::{Duration, Instant},
    };

    use super::{GuardianOptions, POLL_INTERVAL, node_command};
    use crate::unix_process::{PROCESS_SCOPE_ENV, process_scope_members};

    const FORCE_GRACE: Duration = Duration::from_millis(500);
    const SESSION_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

    pub(super) struct NodeTree {
        child: Child,
        child_pid: libc::pid_t,
        session: libc::pid_t,
        finished: bool,
    }

    impl NodeTree {
        pub(super) fn spawn(options: GuardianOptions) -> io::Result<Self> {
            let session = owned_session()?;
            // Node inherits a private session; child tools may create additional process groups.
            let mut command = node_command(&options);
            command.env(PROCESS_SCOPE_ENV, session.to_string());
            let mut child = command.spawn()?;
            let child_pid = match libc::pid_t::try_from(child.id()) {
                Ok(pid) => pid,
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(io::Error::other(
                        "The desktop Node process identifier is unavailable.",
                    ));
                }
            };
            let child_group = unsafe { libc::getpgid(child_pid) };
            if child_group == -1 {
                let error = io::Error::last_os_error();
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            if child_group != session || unsafe { libc::getsid(child_pid) } != session {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::other(
                    "The desktop Node did not inherit the guardian process session.",
                ));
            }
            Ok(Self {
                child,
                child_pid,
                session,
                finished: false,
            })
        }

        pub(super) fn take_stdin(&mut self) -> Option<ChildStdin> {
            self.child.stdin.take()
        }

        pub(super) fn take_stdout(&mut self) -> Option<ChildStdout> {
            self.child.stdout.take()
        }

        pub(super) fn has_exited(&mut self) -> io::Result<bool> {
            Ok(self.child.try_wait()?.is_some())
        }

        pub(super) fn force_stop_after_node_exit(&mut self) -> io::Result<()> {
            let _ = self.child.try_wait()?;
            self.stop_descendants()
        }

        pub(super) fn stop_tree(&mut self, timeout: Duration) -> io::Result<()> {
            let deadline = Instant::now() + timeout;
            loop {
                if self.child.try_wait()?.is_some() {
                    return self.stop_descendants();
                }
                if Instant::now() >= deadline {
                    return self.force_stop_inherited_session();
                }
                thread::sleep(POLL_INTERVAL);
            }
        }

        pub(super) fn force_stop_tree(&mut self) -> io::Result<()> {
            if self.finished {
                return Ok(());
            }
            if self.child.try_wait()?.is_some() {
                return self.stop_descendants();
            }
            signal_process(self.child_pid, libc::SIGTERM)?;
            let force_at = Instant::now() + FORCE_GRACE;
            loop {
                if self.child.try_wait()?.is_some() {
                    return self.stop_descendants();
                }
                if Instant::now() >= force_at {
                    signal_process(self.child_pid, libc::SIGKILL)?;
                    self.child.wait()?;
                    return self.stop_descendants();
                }
                thread::sleep(POLL_INTERVAL);
            }
        }

        fn stop_descendants(&mut self) -> io::Result<()> {
            let guardian = libc::pid_t::try_from(std::process::id()).map_err(|_| {
                io::Error::other("The desktop guardian process identifier is invalid.")
            })?;
            let deadline = Instant::now() + SESSION_CLEANUP_TIMEOUT;
            loop {
                let members = process_scope_members(self.session, guardian)?;
                for process in &members {
                    signal_process(*process, libc::SIGKILL)?;
                }
                if members.is_empty() {
                    self.finished = true;
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "The desktop Node descendants did not become quiescent.",
                    ));
                }
                thread::sleep(POLL_INTERVAL);
            }
        }

        fn force_stop_inherited_session(&mut self) -> io::Result<()> {
            let guardian = libc::pid_t::try_from(std::process::id()).map_err(|_| {
                io::Error::other("The desktop guardian process identifier is invalid.")
            })?;
            for process in process_scope_members(self.session, guardian)? {
                signal_process(process, libc::SIGKILL)?;
            }
            let _ = self.child.wait()?;
            self.stop_descendants()
        }
    }

    impl Drop for NodeTree {
        fn drop(&mut self) {
            if !self.finished {
                let _ = self.force_stop_tree();
            }
        }
    }

    fn owned_session() -> io::Result<libc::pid_t> {
        let guardian = libc::pid_t::try_from(std::process::id())
            .map_err(|_| io::Error::other("The desktop guardian process identifier is invalid."))?;
        let group = unsafe { libc::getpgrp() };
        let session = unsafe { libc::getsid(0) };
        if group != guardian || session != guardian {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The desktop guardian does not own its process session.",
            ));
        }
        Ok(session)
    }

    fn signal_process(process: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
        let result = unsafe { libc::kill(process, signal) };
        if result == 0 || last_error() == libc::ESRCH {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn last_error() -> libc::c_int {
        io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }
}

#[cfg(target_os = "linux")]
fn install_subreaper() -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}
