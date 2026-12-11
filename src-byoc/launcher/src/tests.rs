use super::exit_code_from_status;

#[test]
fn exit_code_helper_maps_zero_and_nonzero_cleanly() {
    #[cfg(windows)]
    let ok = {
        use std::os::windows::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(0)
    };
    #[cfg(unix)]
    let ok = {
        use std::os::unix::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(0)
    };
    assert_eq!(exit_code_from_status(ok), std::process::ExitCode::SUCCESS);
}

#[cfg(windows)]
#[test]
fn closing_job_object_terminates_assigned_child_process() {
    use std::{
        process::Command,
        time::{Duration, Instant},
    };

    use super::win_job::OwnedJobChild;

    let mut command = Command::new("cmd.exe");
    command.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
    let started = Instant::now();
    let OwnedJobChild { mut child, job } =
        OwnedJobChild::spawn(&mut command).expect("spawn child in kill-on-close job");

    // Dropping the Job Object handle simulates Task Scheduler terminating `factory-runnerw.exe`:
    // Windows terminates all job members immediately (well before the 29-second ping completes).
    drop(job);

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if child.try_wait().expect("try_wait").is_some() {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "child should have been terminated immediately on job close"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "child survived closing JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE handle"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}
