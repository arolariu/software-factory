#[cfg(unix)]
use std::os::unix::process::ExitStatusExt as _;
#[cfg(windows)]
use std::os::windows::process::ExitStatusExt as _;
use std::{
    collections::VecDeque,
    io::ErrorKind,
    sync::{Barrier, Once, mpsc},
    thread::ThreadId,
};

use factory_desktop_protocol::{Ended, ItemKind, Outcome, Status};

use Step::{Crashes, EndsEarly, Fails, FailsWith, Hangs, Panics, Runs, TakesForever, Upgrades};

use super::*;

/// What the server does when it's started.
enum Step {
    Runs,
    /// Has already ended when the start returns.
    Crashes,
    Fails,
    FailsWith(ErrorKind, &'static str),
    /// Ends with exit code 9 before it's ready, as the supervisor reports it.
    EndsEarly,
    Panics,
    /// Meets the test at the barrier twice, then takes the next step.
    Hangs(Arc<Barrier>),
    /// Says that it brings the data up to date, then takes the next step.
    Upgrades,
    /// Isn't ready before the app exits.
    TakesForever,
}

/// Stands in for the server. Each start takes the next step.
#[derive(Clone)]
struct Scripted(Arc<Mutex<Script>>);

struct Script {
    steps: VecDeque<Step>,
    /// How the server of each start says something.
    voices: Vec<Box<dyn FnMut(PipeMessage) + Send>>,
    /// How the server of each start says that it ended.
    exits: Vec<Option<Box<dyn FnOnce() + Send>>>,
    /// The data folder has one lock.
    folder_is_locked: bool,
    last_was_stopped: bool,
    keeper: Option<ThreadId>,
}

impl Scripted {
    fn new(steps: impl IntoIterator<Item = Step>) -> Self {
        Self(Arc::new(Mutex::new(Script {
            steps: steps.into_iter().collect(),
            voices: Vec::new(),
            exits: Vec::new(),
            folder_is_locked: false,
            last_was_stopped: false,
            keeper: None,
        })))
    }

    fn keep(&self, policy: RestartPolicy) -> (ServerKeeper, Events) {
        let (send, events) = mpsc::channel();
        let server = self.clone();
        let keeper = ServerKeeper::spawn(
            Box::new(move |signals| server.start(signals)),
            policy,
            move |event| {
                let _ = send.send(event);
            },
        )
        .unwrap();
        (keeper, Events(events))
    }

    /// Keeps the server for an app that's busy with each message until it may go on, or until nobody
    /// is left to tell it. Returns the messages after the first one, which it's busy with already.
    fn keep_for_a_busy_app(&self) -> (ServerKeeper, mpsc::Receiver<PipeMessage>, mpsc::Sender<()>) {
        let (send, messages) = mpsc::channel();
        let (go_on, goes_on) = mpsc::channel();
        let server = self.clone();
        let keeper = ServerKeeper::spawn(
            Box::new(move |signals| server.start(signals)),
            quick(),
            move |event| {
                if let ServerEvent::Message(message) = event {
                    let _ = send.send(message);
                    let _ = goes_on.recv_timeout(Duration::from_secs(30));
                }
            },
        )
        .unwrap();
        let first = messages.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(first, status(1));
        (keeper, messages, go_on)
    }

    fn start(&self, signals: ServerSignals<'_>) -> io::Result<Box<dyn RunningServer>> {
        let mut step = {
            let mut script = self.script();
            assert!(!script.folder_is_locked, "the old server is still there");
            script.keeper = Some(thread::current().id());
            script.voices.push(signals.on_message);
            script.exits.push(Some(signals.on_exit));
            script.next_step()
        };
        while let Hangs(barrier) = step {
            barrier.wait();
            barrier.wait();
            step = self.script().next_step();
        }
        if matches!(step, Upgrades) {
            (signals.on_upgrade)();
            step = self.script().next_step();
        }
        match step {
            Fails => return Err(io::Error::other("invented")),
            TakesForever => {
                while !(signals.is_stopping)() {
                    thread::sleep(Duration::from_millis(10));
                }
                return Err(ErrorKind::Interrupted.into());
            }
            FailsWith(kind, text) => return Err(io::Error::new(kind, text)),
            EndsEarly => {
                return Err(io::Error::other(EndedBeforeReady {
                    status: exit_code(9),
                    reason: None,
                }));
            }
            Panics => panic!("invented"),
            Crashes | Runs | Hangs(_) | Upgrades => {}
        }
        // The supervisor refuses a server that doesn't begin with a status.
        self.say(self.starts(), status(self.starts()));
        if matches!(step, Crashes) {
            self.crash();
        }
        let mut script = self.script();
        script.folder_is_locked = true;
        script.last_was_stopped = false;
        Ok(Box::new(ScriptedServer {
            port: u16::try_from(script.exits.len()).unwrap(),
            script: self.clone(),
        }))
    }

    fn starts(&self) -> usize {
        self.script().exits.len()
    }

    /// The server of this start says something.
    fn say(&self, start: usize, message: PipeMessage) {
        self.script().voices[start - 1](message);
    }

    /// The newest server ends by itself.
    fn crash(&self) {
        self.report_exit_of(self.starts());
    }

    fn report_exit_of(&self, start: usize) {
        let exit = self.script().exits[start - 1].take().unwrap();
        exit();
    }

    fn last_was_stopped(&self) -> bool {
        self.script().last_was_stopped
    }

    fn script(&self) -> MutexGuard<'_, Script> {
        self.0.lock().unwrap()
    }
}

impl Script {
    fn next_step(&mut self) -> Step {
        self.steps.pop_front().expect("one start too many")
    }
}

struct ScriptedServer {
    port: u16,
    script: Scripted,
}

impl RunningServer for ScriptedServer {
    fn port(&self) -> u16 {
        self.port
    }

    fn channel(&self) -> Zeroizing<String> {
        Zeroizing::new(format!("channel {}", self.port))
    }

    fn stop(&mut self) -> io::Result<ExitStatus> {
        // Nobody listens to it any more.
        self.script.say(self.port.into(), ended(99));
        self.script.script().last_was_stopped = true;
        Ok(exit_code(3))
    }
}

impl Drop for ScriptedServer {
    fn drop(&mut self) {
        self.script.script().folder_is_locked = false;
    }
}

/// A status that can be told apart by its number of local sessions.
fn status(local_sessions: usize) -> PipeMessage {
    PipeMessage::Status(Status {
        signed_in: true,
        waiting: Vec::new(),
        waiting_total: 0,
        in_progress: 0,
        local_sessions: u32::try_from(local_sessions).unwrap(),
    })
}

fn ended(run: usize) -> PipeMessage {
    PipeMessage::Ended(Ended {
        id: format!("run:{run}"),
        kind: ItemKind::Run,
        outcome: Outcome::Failed,
        label: "Secret label".into(),
        title: "Secret title".into(),
        place: "acme/web-portal #198".into(),
        href: "/runs/9c".to_owned().try_into().unwrap(),
    })
}

/// Tells messages apart, which `{:?}` doesn't.
fn name(message: &PipeMessage) -> String {
    match message {
        PipeMessage::Status(status) => format!("status {}", status.local_sessions),
        PipeMessage::Ended(ended) => format!("ended {}", ended.id),
    }
}

fn exit_code(code: u8) -> ExitStatus {
    let code = code.into();
    // Unix keeps it in the second byte.
    ExitStatus::from_raw(if cfg!(windows) { code } else { code << 8 })
}

/// What the keeper reported, in order.
struct Events(mpsc::Receiver<ServerEvent>);

impl Events {
    fn receive(&self) -> ServerEvent {
        self.0
            .recv_timeout(Duration::from_secs(30))
            .expect("nothing was reported")
    }

    fn next(&self) -> &'static str {
        match self.receive() {
            ServerEvent::Upgrading => "Upgrading",
            ServerEvent::Ready { .. } => "Ready",
            ServerEvent::Message(_) => "Message",
            ServerEvent::Failed(_) => "Failed",
            ServerEvent::Restarting => "Restarting",
            ServerEvent::GaveUp(_) => "GaveUp",
        }
    }

    fn next_message(&self) -> PipeMessage {
        match self.receive() {
            ServerEvent::Message(message) => message,
            _ => panic!("something else came first"),
        }
    }

    fn take(&self, count: usize) -> Vec<&'static str> {
        (0..count).map(|_| self.next()).collect()
    }

    fn is_quiet_for(&self, time: Duration) -> bool {
        matches!(
            self.0.recv_timeout(time),
            Err(mpsc::RecvTimeoutError::Timeout)
        )
    }

    /// Whether the keeper's thread ended without another word.
    fn are_over(&self) -> bool {
        matches!(
            self.0.recv_timeout(Duration::from_secs(30)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        )
    }
}

impl RestartPolicy {
    fn with_delays(delays: [Duration; 3]) -> Self {
        Self {
            delays,
            ..Self::default()
        }
    }
}

fn quick() -> RestartPolicy {
    RestartPolicy::with_delays([Duration::from_millis(1); 3])
}

/// Keeps what all tests log, with the thread it came from.
struct Recorder(Mutex<Vec<(ThreadId, String)>>);

static RECORDER: Recorder = Recorder(Mutex::new(Vec::new()));

impl log::Log for Recorder {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        let line = format!("{} {}", record.level(), record.args());
        let entry = (thread::current().id(), line);
        self.0.lock().unwrap().push(entry);
    }

    fn flush(&self) {}
}

impl Recorder {
    fn start() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            log::set_logger(&RECORDER).unwrap();
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    fn lines_of(server: &Scripted) -> Vec<String> {
        let keeper = server.script().keeper.unwrap();
        let entries = RECORDER.0.lock().unwrap();
        entries
            .iter()
            .filter(|(thread, _)| *thread == keeper)
            .map(|(_, line)| line.clone())
            .collect()
    }
}

#[test]
fn waits_longer_each_time_then_gives_up() {
    let start = Instant::now();
    let at = |seconds| start + Duration::from_secs(seconds);
    let mut policy = RestartPolicy::default();
    assert_eq!(policy.stopped(at(0)), Some(Duration::from_secs(1)));
    assert_eq!(policy.stopped(at(10)), Some(Duration::from_secs(5)));
    assert_eq!(policy.stopped(at(20)), Some(Duration::from_secs(15)));
    assert_eq!(policy.stopped(at(40)), None);
    assert_eq!(policy.stopped(at(400)), Some(Duration::from_secs(1)));
}

#[test]
fn restarts_gives_up_and_tries_again_when_asked() {
    let server = Scripted::new([Runs, Fails, Fails, Fails, Runs]);
    let (keeper, events) = server.keep(RestartPolicy::with_delays([Duration::from_millis(1); 3]));
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.crash();
    assert_eq!(
        events.take(4),
        ["Restarting", "Restarting", "Restarting", "GaveUp"]
    );
    keeper.retry();
    assert_eq!(events.next(), "Ready");
    keeper.stop();
    assert!(server.last_was_stopped());
}

#[test]
fn a_first_start_that_fails_waits_for_the_owner() {
    let server = Scripted::new([Fails, Runs]);
    let (keeper, events) = server.keep(RestartPolicy::default());
    assert_eq!(events.next(), "Failed");
    assert!(events.is_quiet_for(Duration::from_millis(50)));
    keeper.retry();
    assert_eq!(events.next(), "Ready");
}

#[test]
fn each_start_brings_its_own_port_and_channel() {
    let server = Scripted::new([Runs, Runs]);
    let (_keeper, events) = server.keep(quick());
    for start in [1, 2] {
        let ServerEvent::Ready { port, channel } = events.receive() else {
            panic!("start {start} wasn't ready");
        };
        assert_eq!(
            (port, channel.as_str()),
            (start, &*format!("channel {start}"))
        );
        assert_eq!(events.next_message(), status(start.into()));
        if start == 1 {
            server.crash();
            assert_eq!(events.next(), "Restarting");
        }
    }
}

#[test]
fn a_server_that_ends_right_away_is_noticed() {
    let server = Scripted::new([Crashes, Runs]);
    let (_keeper, events) = server.keep(quick());
    assert_eq!(
        events.take(5),
        ["Ready", "Message", "Restarting", "Ready", "Message"]
    );
}

#[test]
fn the_exit_of_an_older_server_does_not_count() {
    let server = Scripted::new([Fails, Runs, Runs]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.next(), "Failed");
    keeper.retry();
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.report_exit_of(1);
    assert!(events.is_quiet_for(Duration::from_millis(50)));
    server.crash();
    assert_eq!(events.take(2), ["Restarting", "Ready"]);
}

#[test]
fn the_last_messages_before_a_crash_still_count() {
    let server = Scripted::new([Runs, Runs]);
    let (_keeper, events) = server.keep(quick());
    assert_eq!(events.next(), "Ready");
    assert_eq!(events.next_message(), status(1));
    server.say(1, ended(6));
    server.say(1, status(7));
    server.crash();
    assert_eq!(events.next_message(), ended(6));
    assert_eq!(events.next_message(), status(7));
    assert_eq!(events.take(2), ["Restarting", "Ready"]);
}

#[test]
fn what_an_older_server_says_does_not_count() {
    let server = Scripted::new([Runs, Runs]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.crash();
    assert_eq!(events.take(3), ["Restarting", "Ready", "Message"]);
    server.say(1, status(7));
    server.say(2, status(8));
    assert_eq!(events.next_message(), status(8));
    keeper.stop();
    assert!(events.are_over());
}

#[test]
fn a_busy_app_does_not_hold_up_the_server() {
    let server = Scripted::new([Runs]);
    let (_keeper, messages, go_on) = server.keep_for_a_busy_app();
    let before = Instant::now();
    server.say(1, status(7));
    server.say(1, ended(8));
    assert!(before.elapsed() < Duration::from_secs(15));
    drop(go_on);
    let next = || messages.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!([next(), next()], [status(7), ended(8)]);
}

#[test]
fn a_busy_app_gets_only_the_newest_status_and_the_last_endings() {
    let server = Scripted::new([Runs]);
    let (_keeper, messages, go_on) = server.keep_for_a_busy_app();
    for round in 1..=1_000 {
        server.say(1, status(round));
        server.say(1, ended(round));
    }
    drop(go_on);
    let next = || messages.recv_timeout(Duration::from_secs(30)).unwrap();
    let got: Vec<_> = (0..101).map(|_| name(&next())).collect();
    let mut expected: Vec<_> = (901..=1_000).map(|run| name(&ended(run))).collect();
    // It was said just before the last ending.
    expected.insert(99, "status 1000".into());
    assert_eq!(got, expected);
}

#[test]
fn an_app_that_exits_gets_no_more_messages() {
    let server = Scripted::new([Runs]);
    let (keeper, messages, go_on) = server.keep_for_a_busy_app();
    for run in 1..=50 {
        server.say(1, ended(run));
    }
    let next = || messages.recv_timeout(Duration::from_secs(30));
    // The app exits while it's busy with the first of them.
    go_on.send(()).unwrap();
    assert_eq!(next(), Ok(ended(1)));
    keeper.stop_within(Duration::from_millis(1));
    drop(go_on);
    assert_eq!(next(), Err(mpsc::RecvTimeoutError::Disconnected));
    assert!(server.last_was_stopped());
}

#[test]
fn asking_again_gives_the_server_all_its_tries_back() {
    let server = Scripted::new([Runs, Fails, Fails, Fails, Fails, Runs]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.crash();
    assert_eq!(events.take(4).last(), Some(&"GaveUp"));
    keeper.retry();
    assert_eq!(events.take(2), ["Restarting", "Ready"]);
}

#[test]
fn asking_during_a_start_does_not_ask_for_another() {
    let barrier = Arc::new(Barrier::new(2));
    let server = Scripted::new([Hangs(Arc::clone(&barrier)), Fails]);
    let (keeper, events) = server.keep(quick());
    barrier.wait();
    keeper.retry();
    barrier.wait();
    assert_eq!(events.next(), "Failed");
    assert!(events.is_quiet_for(Duration::from_millis(50)));
}

#[test]
fn says_what_was_wrong_with_the_last_start() {
    const LOCKED: Step = FailsWith(
        ErrorKind::WouldBlock,
        "Desktop instance lock failed: operation would block",
    );
    const REMOVED: Step = FailsWith(
        ErrorKind::NotFound,
        "Desktop runtime paths failed: not found",
    );
    for (steps, issue) in [
        ([Runs, Fails, Fails, LOCKED], StartupIssue::AlreadyRunning),
        ([Runs, Fails, Fails, REMOVED], StartupIssue::Runtime),
        // It ran before, so there's nothing wrong with the installation.
        ([Runs, LOCKED, Fails, Fails], StartupIssue::RuntimeExited),
        (
            [Runs, EndsEarly, EndsEarly, EndsEarly],
            StartupIssue::RuntimeExited,
        ),
    ] {
        let server = Scripted::new(steps);
        let (_keeper, events) = server.keep(quick());
        assert_eq!(events.take(2), ["Ready", "Message"]);
        server.crash();
        assert_eq!(events.take(3), ["Restarting"; 3]);
        assert!(matches!(events.receive(), ServerEvent::GaveUp(found) if found == issue));
    }
    for (step, issue) in [
        (LOCKED, StartupIssue::AlreadyRunning),
        (Fails, StartupIssue::Unknown),
        (EndsEarly, StartupIssue::Unknown),
    ] {
        let (_keeper, events) = Scripted::new([step]).keep(quick());
        assert!(matches!(events.receive(), ServerEvent::Failed(found) if found == issue));
    }
}

#[test]
fn nothing_starts_after_stopping() {
    let server = Scripted::new([Runs]);
    let an_hour = Duration::from_secs(60 * 60);
    let (keeper, events) = server.keep(RestartPolicy::with_delays([an_hour; 3]));
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.crash();
    assert_eq!(events.next(), "Restarting");
    let before = Instant::now();
    keeper.stop();
    assert!(before.elapsed() < STOP_LIMIT);
    keeper.retry();
    assert!(events.are_over());
    assert_eq!(server.starts(), 1);
}

#[test]
fn stopping_does_not_wait_for_a_start_that_hangs() {
    for (then, stops) in [(Runs, true), (Fails, false)] {
        let barrier = Arc::new(Barrier::new(2));
        let server = Scripted::new([Hangs(Arc::clone(&barrier)), then]);
        let (keeper, events) = server.keep(quick());
        barrier.wait();

        keeper.stop_within(Duration::from_millis(1));
        let before = Instant::now();
        // The app stops its server in several places while it exits. They share one limit.
        keeper.stop();
        assert!(before.elapsed() < STOP_LIMIT);

        // The start goes on for a while. Its server has to go too, and nobody hears of it.
        barrier.wait();
        assert!(events.are_over());
        assert_eq!(server.last_was_stopped(), stops);
        assert_eq!(server.starts(), 1);
    }
}

#[test]
fn a_start_that_panics_counts_as_one_that_failed() {
    Recorder::start();
    let server = Scripted::new([Panics, Runs, Panics, Runs]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.next(), "Failed");
    keeper.retry();
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.crash();
    assert_eq!(events.take(3), ["Restarting", "Restarting", "Ready"]);
    let lines = Recorder::lines_of(&server);
    assert!(lines.iter().any(|line| line.contains("panicked")));
}

#[test]
fn the_log_says_why_a_server_stopped_but_nothing_private() {
    Recorder::start();
    let server = Scripted::new([
        Runs,
        FailsWith(
            ErrorKind::PermissionDenied,
            r"Desktop vault key failed: C:\Users\owner\acme\web-portal",
        ),
        EndsEarly,
        Fails,
    ]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.take(2), ["Ready", "Message"]);
    server.say(1, ended(9));
    server.crash();
    assert_eq!(events.take(5).last(), Some(&"GaveUp"));
    keeper.stop();

    let lines = Recorder::lines_of(&server);
    let holds = |parts: &[&str]| {
        lines
            .iter()
            .any(|line| parts.iter().all(|part| line.contains(part)))
    };
    assert!(holds(&["INFO", "started in"]), "{lines:#?}");
    assert!(holds(&["INFO", "ended: run failed"]), "{lines:#?}");
    assert!(holds(&["WARN", "RuntimeExited", ": 3)"]), "{lines:#?}");
    assert!(holds(&["WARN", "Vault", "PermissionDenied"]), "{lines:#?}");
    assert!(holds(&["WARN", "failed to start", ": 9)"]), "{lines:#?}");
    assert!(holds(&["WARN", "again in 1ms"]), "{lines:#?}");
    assert!(holds(&["ERROR", "gave up: RuntimeExited"]), "{lines:#?}");
    // The last one is from a status. The log has none, because one comes every minute.
    for absent in ["acme", "Secret", "/runs", "channel", "waiting"] {
        assert!(!holds(&[absent]), "{absent}: {lines:#?}");
    }
}

#[test]
fn a_server_that_repeats_an_ending_does_not_fill_the_log() {
    Recorder::start();
    let server = Scripted::new([Runs]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.take(2), ["Ready", "Message"]);
    for _ in 0..1_000 {
        server.say(1, ended(9));
        // The log comes before the app.
        assert_eq!(events.next(), "Message");
    }
    keeper.stop();
    let lines = Recorder::lines_of(&server);
    let endings: Vec<_> = lines.iter().filter(|line| line.contains("ended")).collect();
    // The first ten, the 100th and the 1,000th.
    assert_eq!(endings.len(), 12);
    assert!(endings[11].contains("1000"), "{}", endings[11]);
}

/// Until the server has run once, waiting doesn't help. An upgrade that fails isn't a run yet.
#[test]
fn an_upgrade_is_reported_and_its_failure_waits_for_the_owner() {
    let server = Scripted::new([Upgrades, Fails, Upgrades, Runs]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.take(2), ["Upgrading", "Failed"]);
    keeper.retry();
    assert_eq!(events.take(3), ["Upgrading", "Ready", "Message"]);
}

/// An upgrade can take minutes. The app doesn't wait for it, and the server doesn't go on without the app.
#[test]
fn quitting_ends_a_start_that_is_under_way() {
    Recorder::start();
    let server = Scripted::new([Upgrades, TakesForever]);
    let (keeper, events) = server.keep(quick());
    assert_eq!(events.next(), "Upgrading");
    let began = Instant::now();
    keeper.stop();
    assert!(began.elapsed() < STOP_LIMIT / 2);
    assert!(events.are_over());
    let lines = Recorder::lines_of(&server);
    assert_eq!(lines, ["INFO The app exits before the server has started."]);
}

#[test]
fn an_incomplete_installation_is_named_before_anything_starts() {
    let root = std::env::temp_dir();
    let mut start = packaged_server(root.join("no-such-stage"), root, None);
    let signals = ServerSignals {
        is_stopping: &|| false,
        on_upgrade: &mut || panic!("nothing ran"),
        on_message: Box::new(|_| panic!("nothing ran")),
        on_exit: Box::new(|| panic!("nothing ran")),
    };
    let error = start(signals).err().unwrap();
    assert_eq!(StartupIssue::from_error(&error), StartupIssue::Runtime);
}
