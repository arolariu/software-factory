use std::{
    io, mem,
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus},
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

const POLL_INTERVAL: Duration = Duration::from_millis(25);
const FORCE_PROOF_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) struct OwnedChild {
    child: Child,
    job: OwnedHandle,
    finished: bool,
}

impl OwnedChild {
    pub(crate) fn spawn(mut command: Command) -> io::Result<Self> {
        let job = create_job()?;
        let mut child = command.creation_flags(CREATE_NO_WINDOW).spawn()?;
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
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
                let proof_deadline = Instant::now() + FORCE_PROOF_TIMEOUT;
                terminate_active_job(&self.job, proof_deadline)?;
                self.finished = true;
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return self.force_stop_tree();
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    pub(crate) fn force_stop_tree(&mut self) -> io::Result<ExitStatus> {
        let deadline = Instant::now() + FORCE_PROOF_TIMEOUT;
        terminate_active_job(&self.job, deadline)?;
        let status = self.child.wait()?;
        wait_for_empty_job(&self.job, deadline)?;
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

fn create_job() -> io::Result<OwnedHandle> {
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let success = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if success == 0 {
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
                "The desktop sidecar job did not become empty.",
            ));
        }
        thread::sleep(POLL_INTERVAL);
    }
    Ok(())
}
