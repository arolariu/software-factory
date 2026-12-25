//! Keeps the server running. It starts the server, starts it again when it stops, and gives up if it
//! keeps stopping.

use std::{
    collections::VecDeque,
    io, mem,
    panic::{AssertUnwindSafe, catch_unwind},
    path::PathBuf,
    process::ExitStatus,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};

use factory_desktop_protocol::PipeMessage;
use factory_desktop_supervisor::{EndedBeforeReady, LogLimit, Sidecar, describe};
use zeroize::Zeroizing;

use crate::issue::StartupIssue;

/// Stopping a server by force takes about this long. The app is exiting then and doesn't wait any
/// longer. Windows ends a server that's left. Linux sends it a signal, and on macOS it only sees its
/// input close. One that hangs can miss both, outlive the app and keep the data folder locked.
const STOP_LIMIT: Duration = Duration::from_secs(10);

/// How many endings wait while the app is busy. The server keeps as many for an app that's behind.
const ENDINGS_MAX: usize = 100;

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
    /// The server that's starting brings the owner's data up to date first. That can take minutes.
    Upgrading,
    /// The server answers on this port, to whoever has the channel's token.
    Ready {
        port: u16,
        channel: Zeroizing<String>,
    },
    /// The server that's ready said something. If the app was busy, it gets only the newest status and
    /// the last endings.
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
pub struct ServerSignals<'a> {
    /// Whether the app is exiting. A start gives up then, and ends the server.
    pub is_stopping: &'a dyn Fn() -> bool,
    /// The server brings the owner's data up to date before it's ready.
    pub on_upgrade: &'a mut dyn FnMut(),
    /// The server said something. The thread that reads its output calls this, and doesn't read on
    /// before it returns. So this must not wait for anything.
    pub on_message: Box<dyn FnMut(PipeMessage) + Send>,
    /// The server ended by itself.
    pub on_exit: Box<dyn FnOnce() + Send>,
}

pub type StartServer =
    Box<dyn FnMut(ServerSignals<'_>) -> io::Result<Box<dyn RunningServer>> + Send>;

/// The server that comes with the app. Both folders must come from the app, never from a web request.
pub fn packaged_server(stage: PathBuf, data: PathBuf, client_id: Option<String>) -> StartServer {
    Box::new(move |signals| {
        let server = Sidecar::start_with_handlers(
            &stage,
            &data,
            client_id.as_deref(),
            signals.is_stopping,
            signals.on_upgrade,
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
    /// or the window. Meanwhile older messages get lost, and a server that stops isn't started again.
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
    messages: VecDeque<PipeMessage>,
    /// The server ended by itself. Its messages come before that.
    has_exited: bool,
}

impl Told {
    /// Adds a message. If too many of its kind wait already, the oldest of them goes. Only the newest
    /// status counts, and a server that floods must not fill the memory.
    fn add(&mut self, message: PipeMessage) {
        let limit = match message {
            PipeMessage::Status(_) => 1,
            PipeMessage::Ended(_) => ENDINGS_MAX,
        };
        let is_alike =
            |other: &PipeMessage| mem::discriminant(other) == mem::discriminant(&message);
        let alike = self.messages.iter().filter(|other| is_alike(other)).count();
        if alike == limit
            && let Some(oldest) = self.messages.iter().position(is_alike)
        {
            self.messages.remove(oldest);
        }
        self.messages.push_back(message);
    }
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

    /// Waits for the server's next message, and takes it out of the inbox. None: the server has ended,
    /// or the app is exiting. Then it doesn't matter what's still in there.
    fn next_message(&self, inbox: &Inbox) -> Option<PipeMessage> {
        self.wait_until(|state| state.is_stopping() || !inbox.is_empty());
        if self.is_stopping() {
            return None;
        }
        inbox.told().messages.pop_front()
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
        // Everything else comes from a server that has started.
        has_run |= !matches!(event, ServerEvent::Upgrading);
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
        move |message| shared.change(|_| inbox.told().add(message))
    };
    let on_exit = {
        let (shared, inbox) = (Arc::clone(shared), Arc::clone(&inbox));
        move || shared.change(|_| inbox.told().has_exited = true)
    };
    let began = Instant::now();
    let signals = ServerSignals {
        is_stopping: &|| shared.is_stopping(),
        on_upgrade: &mut || report(ServerEvent::Upgrading),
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
        Err(_) if shared.is_stopping() => {
            log::info!("The app exits before the server has started.");
            return None;
        }
        Err(error) => {
            let issue = StartupIssue::from_error(&error);
            let why = EndedBeforeReady::in_error(&error).map_or_else(
                || format!("{:?}", error.kind()),
                |end| end.status.to_string(),
            );
            log::warn!("The server failed to start after {took:.1?}: {issue:?} ({why}).");
            return Some(issue);
        }
    };
    if !shared.is_stopping() {
        log::info!("The server started in {took:.1?}.");
        report(ServerEvent::Ready {
            port: server.port(),
            channel: server.channel(),
        });
    }
    let mut endings = LogLimit::default();
    while let Some(message) = shared.next_message(&inbox) {
        // Not a status, because one comes every minute.
        if let PipeMessage::Ended(_) = message
            && let Some(count) = endings.count()
        {
            log::info!("The server says: {} (ending {count}).", describe(&message));
        }
        report(ServerEvent::Message(message));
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
mod tests;
