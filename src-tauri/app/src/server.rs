//! Keeps the server running. It starts the server, starts it again when it stops, and gives up if it
//! keeps stopping.

use std::{
    io, mem,
    panic::{AssertUnwindSafe, catch_unwind},
    path::PathBuf,
    process::ExitStatus,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};

use factory_desktop_protocol::PipeMessage;
use factory_desktop_supervisor::{EndedBeforeReady, Sidecar, describe};
use zeroize::Zeroizing;

use crate::issue::StartupIssue;

/// Stopping a server by force takes about this long. The app is exiting then and doesn't wait any
/// longer. Windows ends a server that's left. Linux sends it a signal, and on macOS it only sees its
/// input close. One that hangs can miss both, outlive the app and keep the data folder locked.
const STOP_LIMIT: Duration = Duration::from_secs(10);

/// How often to start a server that keeps stopping, and how long to wait each time.
pub struct RestartPolicy {
    delays: [Duration; 3],
    window: Duration,
    stops: Vec<Instant>,
}

impl Default for RestartPolicy {
    fn default() -> Self {
        Self {
            delays: [1, 5, 15].map(Duration::from_secs),
            window: Duration::from_secs(5 * 60),
            stops: Vec::new(),
        }
    }
}

impl RestartPolicy {
    /// How long to wait before starting again. None: stop trying.
    pub fn stopped(&mut self, now: Instant) -> Option<Duration> {
        self.stops
            .retain(|stop| now.duration_since(*stop) < self.window);
        let delay = self.delays.get(self.stops.len()).copied();
        self.stops.push(now);
        delay
    }

    pub fn reset(&mut self) {
        self.stops.clear();
    }
}

pub enum ServerEvent {
    /// The server answers on this port, to whoever has the channel's token.
    Ready {
        port: u16,
        channel: Zeroizing<String>,
    },
    /// The server that's ready said something. It begins with a status.
    Message(PipeMessage),
    /// The first start failed. The next one waits for [`ServerKeeper::retry`].
    Failed(StartupIssue),
    /// The server stopped, or didn't start again. Another start follows by itself.
    Restarting,
    /// The server stopped too often. The next start waits for [`ServerKeeper::retry`].
    GaveUp(StartupIssue),
}

/// A server that has started. Dropping it frees the data folder for the next one.
pub trait RunningServer: Send {
    fn port(&self) -> u16;
    fn channel(&self) -> Zeroizing<String>;
    /// Stops the server, unless it ended by itself, and says how it ended.
    fn stop(&mut self) -> io::Result<ExitStatus>;
}

/// What a server tells its keeper.
pub struct ServerSignals {
    /// The server said something. The thread that reads its output calls this, and doesn't read on
    /// before it returns. So this must not wait for anything.
    pub on_message: Box<dyn FnMut(PipeMessage) + Send>,
    /// The server ended by itself.
    pub on_exit: Box<dyn FnOnce() + Send>,
}

pub type StartServer = Box<dyn FnMut(ServerSignals) -> io::Result<Box<dyn RunningServer>> + Send>;

/// The server that comes with the app. Both folders must come from the app, never from a web request.
pub fn packaged_server(stage: PathBuf, data: PathBuf, client_id: Option<String>) -> StartServer {
    Box::new(move |signals| {
        let server = Sidecar::start_with_handlers(
            &stage,
            &data,
            client_id.as_deref(),
            signals.on_message,
            signals.on_exit,
        )?;
        Ok(Box::new(server))
    })
}

impl RunningServer for Sidecar {
    fn port(&self) -> u16 {
        Sidecar::port(self)
    }

    fn channel(&self) -> Zeroizing<String> {
        self.channel_token()
    }

    fn stop(&mut self) -> io::Result<ExitStatus> {
        Sidecar::stop(self)
    }
}

/// Leaves the server to one thread, which does every start and stop. So they never overlap, and each
/// start finds the data folder free.
pub struct ServerKeeper {
    shared: Arc<Shared>,
}

impl ServerKeeper {
    /// Starts the server. `report` runs on the server's thread, so it must never wait for the owner
    /// or the window. Meanwhile messages pile up, and a server that stops isn't started again.
    pub fn spawn(
        start: StartServer,
        policy: RestartPolicy,
        report: impl Fn(ServerEvent) + Send + 'static,
    ) -> io::Result<Self> {
        let shared = Arc::new(Shared::default());
        let done = Done(Arc::clone(&shared));
        thread::Builder::new()
            .name("factory-desktop-server".into())
            .spawn(move || {
                let done = done;
                keep_running(start, policy, &done.0, report);
            })?;
        Ok(Self { shared })
    }

    /// Starts the server now, if it isn't running.
    pub fn retry(&self) {
        self.shared.change(|state| state.retry = true);
    }

    /// Returns once the server has stopped, or after 10 seconds. Nothing starts after this.
    pub fn stop(&self) {
        self.stop_within(STOP_LIMIT);
    }

    fn stop_within(&self, limit: Duration) {
        let now = Instant::now();
        // The app asks several times while it exits. All of them together wait only this long.
        let stop_by = self
            .shared
            .change(|state| *state.stop_by.get_or_insert(now + limit));
        let left = stop_by.saturating_duration_since(now);
        if !self.shared.wait_up_to(left, |state| state.done) && !left.is_zero() {
            log::warn!("The app exits before the server has stopped.");
        }
    }
}

impl Drop for ServerKeeper {
    fn drop(&mut self) {
        self.stop();
    }
}

/// What the server's thread and the rest of the app tell each other.
#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    /// The owner asked for another start.
    retry: bool,
    /// The app is exiting, and waits until then.
    stop_by: Option<Instant>,
    /// The thread has ended, and its server with it.
    done: bool,
}

impl State {
    fn is_stopping(&self) -> bool {
        self.stop_by.is_some()
    }
}

/// What the server of one start has told its keeper, until the keeper takes it out.
#[derive(Default)]
struct Inbox(Mutex<Told>);

#[derive(Default)]
struct Told {
    messages: Vec<PipeMessage>,
    /// The server ended by itself. Its messages come before that.
    has_exited: bool,
}

impl Inbox {
    fn told(&self) -> MutexGuard<'_, Told> {
        // Nothing panics while it holds the lock.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn is_empty(&self) -> bool {
        let told = self.told();
        told.messages.is_empty() && !told.has_exited
    }
}

impl Shared {
    fn change<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        let result = change(&mut self.state());
        self.changed.notify_all();
        result
    }

    /// Waits until there's something in the inbox, and takes it out. None: the app is exiting.
    fn take_from(&self, inbox: &Inbox) -> Option<Told> {
        self.wait_until(|state| state.is_stopping() || !inbox.is_empty());
        (!self.is_stopping()).then(|| mem::take(&mut *inbox.told()))
    }

    fn wait_until(&self, reached: impl Fn(&State) -> bool) {
        let _state = self
            .changed
            .wait_while(self.state(), |state| !reached(state));
    }

    /// Whether it was reached in time.
    fn wait_up_to(&self, limit: Duration, reached: impl Fn(&State) -> bool) -> bool {
        let waited = self
            .changed
            .wait_timeout_while(self.state(), limit, |state| !reached(state));
        let (state, _) = waited.unwrap_or_else(PoisonError::into_inner);
        reached(&state)
    }

    fn is_stopping(&self) -> bool {
        self.state().is_stopping()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // Nothing panics while it holds the lock.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Says that the thread has ended, even if it panicked.
struct Done(Arc<Shared>);

impl Drop for Done {
    fn drop(&mut self) {
        self.0.change(|state| state.done = true);
    }
}

/// The server's thread. It ends when the app does.
fn keep_running(
    mut start: StartServer,
    mut policy: RestartPolicy,
    shared: &Arc<Shared>,
    report: impl Fn(ServerEvent),
) {
    // Until the server has run once, waiting doesn't help. The owner has to see what's wrong.
    let mut has_run = false;
    while let Some(issue) = run_once(&mut start, shared, |event| {
        // Only a server that has started has something to report.
        has_run = true;
        report(event);
    }) {
        // The owner can only answer what comes next. Anything asked before was about this start.
        shared.change(|state| state.retry = false);
        let delay = has_run.then(|| policy.stopped(Instant::now())).flatten();
        if let Some(delay) = delay {
            log::warn!("The server starts again in {delay:?}.");
            report(ServerEvent::Restarting);
            shared.wait_up_to(delay, |state| state.retry || state.is_stopping());
            continue;
        }
        report(if has_run {
            let issue = match issue {
                // It ran before, so there's no point in checking the installation.
                StartupIssue::Unknown => StartupIssue::RuntimeExited,
                issue => issue,
            };
            log::error!("The server stopped too often. The app gave up: {issue:?}.");
            ServerEvent::GaveUp(issue)
        } else {
            ServerEvent::Failed(issue)
        });
        shared.wait_until(|state| state.retry || state.is_stopping());
        policy.reset();
    }
}

/// Starts the server and stays with it to its end. Returns what went wrong, or None if the app is
/// exiting.
fn run_once(
    start: &mut StartServer,
    shared: &Arc<Shared>,
    mut report: impl FnMut(ServerEvent),
) -> Option<StartupIssue> {
    if shared.is_stopping() {
        return None;
    }
    // Each start has an inbox of its own, so nothing that an older server says or does counts.
    let inbox = Arc::new(Inbox::default());
    let on_message = {
        let (shared, inbox) = (Arc::clone(shared), Arc::clone(&inbox));
        move |message| shared.change(|_| inbox.told().messages.push(message))
    };
    let on_exit = {
        let (shared, inbox) = (Arc::clone(shared), Arc::clone(&inbox));
        move || shared.change(|_| inbox.told().has_exited = true)
    };
    let began = Instant::now();
    let signals = ServerSignals {
        on_message: Box::new(on_message),
        on_exit: Box::new(on_exit),
    };
    // A panic would end this thread. Nobody would start the server then, or say that it's gone.
    let started = catch_unwind(AssertUnwindSafe(|| start(signals))).unwrap_or_else(|_| {
        log::error!("Starting the server panicked.");
        Err(io::Error::other("The start panicked."))
    });
    let ready = Instant::now();
    let took = ready - began;
    let mut server = match started {
        Ok(server) => server,
        Err(error) => {
            let issue = StartupIssue::from_error(&error);
            let why = EndedBeforeReady::in_error(&error).map_or_else(
                || format!("{:?}", error.kind()),
                |end| end.status.to_string(),
            );
            log::warn!("The server failed to start after {took:.1?}: {issue:?} ({why}).");
            return (!shared.is_stopping()).then_some(issue);
        }
    };
    if !shared.is_stopping() {
        log::info!("The server started in {took:.1?}.");
        report(ServerEvent::Ready {
            port: server.port(),
            channel: server.channel(),
        });
    }
    while let Some(told) = shared.take_from(&inbox) {
        for message in told.messages {
            // Not a status, because one comes every minute.
            if let PipeMessage::Ended(_) = message {
                log::info!("The server says: {}.", describe(&message));
            }
            report(ServerEvent::Message(message));
        }
        if told.has_exited {
            break;
        }
    }
    let ran = ready.elapsed();
    let end = match server.stop() {
        Ok(status) => status.to_string(),
        Err(error) => format!("no exit code, {:?}", error.kind()),
    };
    if shared.is_stopping() {
        log::info!("The server stopped with the app ({end}).");
        return None;
    }
    let issue = StartupIssue::RuntimeExited;
    log::warn!("The server stopped by itself after {ran:.1?}: {issue:?} ({end}).");
    Some(issue)
}

#[cfg(test)]
mod tests {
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

    use Step::{Crashes, EndsEarly, Fails, FailsWith, Hangs, Panics, Runs};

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

        fn start(&self, signals: ServerSignals) -> io::Result<Box<dyn RunningServer>> {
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
            match step {
                Fails => return Err(io::Error::other("invented")),
                FailsWith(kind, text) => return Err(io::Error::new(kind, text)),
                EndsEarly => {
                    return Err(io::Error::other(EndedBeforeReady {
                        status: exit_code(9),
                        reason: None,
                    }));
                }
                Panics => panic!("invented"),
                Crashes | Runs | Hangs(_) => {}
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
            self.script.say(self.port.into(), ended());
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

    fn ended() -> PipeMessage {
        PipeMessage::Ended(Ended {
            id: "run:9c".into(),
            kind: ItemKind::Run,
            outcome: Outcome::Failed,
            label: "Secret label".into(),
            title: "Secret title".into(),
            place: "acme/web-portal #198".into(),
            href: "/runs/9c".to_owned().try_into().unwrap(),
        })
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
        let (keeper, events) =
            server.keep(RestartPolicy::with_delays([Duration::from_millis(1); 3]));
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
        server.say(1, ended());
        server.say(1, status(7));
        server.crash();
        assert_eq!(events.next_message(), ended());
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
        let (send, messages) = mpsc::channel();
        let (go_on, goes_on) = mpsc::channel::<()>();
        let running = server.clone();
        let _keeper = ServerKeeper::spawn(
            Box::new(move |signals| running.start(signals)),
            quick(),
            move |event| {
                if let ServerEvent::Message(message) = event {
                    let _ = send.send(message);
                    let _ = goes_on.recv_timeout(Duration::from_secs(30));
                }
            },
        )
        .unwrap();
        let next = || messages.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(next(), status(1));
        // The app is still at it.
        let before = Instant::now();
        server.say(1, status(7));
        server.say(1, ended());
        assert!(before.elapsed() < Duration::from_secs(15));
        drop(go_on);
        assert_eq!([next(), next()], [status(7), ended()]);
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
        server.say(1, ended());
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
    fn an_incomplete_installation_is_named_before_anything_starts() {
        let root = std::env::temp_dir();
        let mut start = packaged_server(root.join("no-such-stage"), root, None);
        let signals = ServerSignals {
            on_message: Box::new(|_| panic!("nothing ran")),
            on_exit: Box::new(|| panic!("nothing ran")),
        };
        let error = start(signals).err().unwrap();
        assert_eq!(StartupIssue::from_error(&error), StartupIssue::Runtime);
    }
}
