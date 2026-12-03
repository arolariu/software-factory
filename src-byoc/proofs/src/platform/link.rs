//! Proof 5's work on the runner link: a listener that echoes, a dialer that measures, and a
//! restart of the listener in between. Both ends speak in frames: a 4-byte big-endian length, then
//! that many bytes. The listener echoes each frame back on its stream, and an empty frame tells it
//! that the dialer has finished.

use std::{
    cell::Cell,
    fs,
    io::{self, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    panic,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU32, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use factory_link::{
    LinkAddr, LinkConnection, LinkEndpoint, LinkError, RelayChoice, backoff, generate_secret,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{Notify, watch},
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

use super::{P5Listened, P5Observed, PlatformError, Scenario, hundredths, millis, p50, tenths};
use crate::{cli::LinkArgs, receipt::Secrets};

/// The largest frame that either end reads.
pub(super) const MAX_FRAME: usize = 1 << 20;
const PING_BYTES: usize = 1024;
const PINGS: usize = 20;
/// What the dialer sends to measure the throughput, in frames of [`BULK_FRAME`] bytes.
const BULK_BYTES: usize = 64 << 20;
const BULK_FRAME: usize = 64 << 10;
/// How long the first dial may take, over a relay too.
const DIAL_WITHIN: Duration = Duration::from_secs(30);
/// How long each dial may take while the dialer reconnects.
const REDIAL_WITHIN: Duration = Duration::from_secs(10);
/// How long a ping's echo may take before the listener counts as gone.
const PING_WITHIN: Duration = Duration::from_secs(5);
/// How long the throughput's measurement may take, through a slow relay too.
const BULK_WITHIN: Duration = Duration::from_secs(10 * 60);
/// How long the listener has to go away and come back.
pub(super) const RESTART_WITHIN: Duration = Duration::from_secs(5 * 60);
/// How often the dialer checks that the listener is still there.
const PROBE_EVERY: Duration = Duration::from_millis(500);
/// How long the listener stays away when `run` restarts it in this process: less than the first
/// backoff, so that the dialer's first retry finds it back.
const DOWN_FOR: Duration = Duration::from_millis(500);
/// How long the dialer waits for the echo of its empty frame.
const BYE_WITHIN: Duration = Duration::from_secs(2);
const LOOPBACK: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);

/// What a listener echoed.
#[derive(Default)]
pub(super) struct Stats {
    connections: AtomicU32,
    frames: AtomicU64,
    bytes: AtomicU64,
}

impl Stats {
    pub(super) fn connections(&self) -> u32 {
        self.connections.load(Ordering::Relaxed)
    }

    pub(super) fn frames(&self) -> u64 {
        self.frames.load(Ordering::Relaxed)
    }

    pub(super) fn bytes(&self) -> u64 {
        self.bytes.load(Ordering::Relaxed)
    }
}

/// Reads one frame of at most `max` bytes, or `None` when the stream ends between frames.
pub(super) async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max: usize,
) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0; 4];
    let mut filled = 0;
    while filled < header.len() {
        let read = reader.read(&mut header[filled..]).await?;
        if read == 0 {
            return if filled == 0 {
                Ok(None)
            } else {
                Err(io::ErrorKind::UnexpectedEof.into())
            };
        }
        filled += read;
    }
    let length = usize::try_from(u32::from_be_bytes(header)).unwrap_or(usize::MAX);
    if length > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("a frame of {length} bytes is over the limit of {max}"),
        ));
    }
    let mut payload = vec![0; length];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

pub(super) async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
) -> io::Result<()> {
    let length = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "the frame is too long"))?;
    writer.write_all(&length.to_be_bytes()).await?;
    writer.write_all(payload).await
}

/// Echoes each frame from `reader` back to `writer`, until the stream ends or until the dialer's
/// empty frame, which is echoed too. Whether the dialer said that it had finished.
pub(super) async fn echo<R, W>(reader: &mut R, writer: &mut W, stats: &Stats) -> io::Result<bool>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    loop {
        let Some(frame) = read_frame(reader, MAX_FRAME).await? else {
            writer.shutdown().await?;
            return Ok(false);
        };
        write_frame(writer, &frame).await?;
        if frame.is_empty() {
            writer.shutdown().await?;
            return Ok(true);
        }
        stats.frames.fetch_add(1, Ordering::Relaxed);
        stats.bytes.fetch_add(frame.len() as u64, Ordering::Relaxed);
    }
}

/// An endpoint that echoes, served by a task of its own. Dropping it stops the task, which closes
/// the endpoint.
struct Listener {
    addr: LinkAddr,
    stats: Arc<Stats>,
    stop: watch::Sender<bool>,
    task: JoinHandle<Result<bool, LinkError>>,
}

impl Listener {
    async fn start(endpoint: LinkEndpoint) -> Result<Listener, LinkError> {
        let addr = endpoint.addr().await?;
        let stats = Arc::new(Stats::default());
        let (stop, stopped) = watch::channel(false);
        let task = tokio::spawn(serve(endpoint, Arc::clone(&stats), stopped));
        Ok(Listener {
            addr,
            stats,
            stop,
            task,
        })
    }

    /// Waits until a dialer says that it has finished, which ends the listener. Whether one did.
    async fn finished(self) -> Result<bool, PlatformError> {
        let Listener { stop, task, .. } = self;
        let served = joined(task).await;
        drop(stop);
        served
    }

    /// Stops the listener now, which closes its endpoint and its connections.
    async fn stop(self) -> Result<bool, PlatformError> {
        self.stop.send_replace(true);
        joined(self.task).await
    }
}

async fn joined(task: JoinHandle<Result<bool, LinkError>>) -> Result<bool, PlatformError> {
    match task.await {
        Ok(served) => Ok(served?),
        Err(error) if error.is_panic() => panic::resume_unwind(error.into_panic()),
        Err(_) => Err(PlatformError::Unexpected(
            "the listener's task was cancelled".to_owned(),
        )),
    }
}

/// Accepts every key, and echoes each stream of each connection, until `stop` changes or is
/// dropped, or until a dialer says that it has finished. Whether one did.
async fn serve(
    endpoint: LinkEndpoint,
    stats: Arc<Stats>,
    mut stop: watch::Receiver<bool>,
) -> Result<bool, LinkError> {
    let finished = Arc::new(Notify::new());
    let mut connections = JoinSet::new();
    let served = loop {
        tokio::select! {
            accepted = endpoint.accept(&anyone) => match accepted {
                Ok(connection) => {
                    stats.connections.fetch_add(1, Ordering::Relaxed);
                    let (stats, finished) = (Arc::clone(&stats), Arc::clone(&finished));
                    connections.spawn(serve_connection(connection, stats, finished));
                }
                Err(error) => break Err(error),
            },
            () = finished.notified() => break Ok(true),
            _ = stop.changed() => break Ok(false),
        }
    };
    endpoint.close().await;
    connections.shutdown().await;
    served
}

/// Proof 5's listener lets every key in: it only echoes.
fn anyone(_: &str) -> bool {
    true
}

async fn serve_connection(connection: LinkConnection, stats: Arc<Stats>, finished: Arc<Notify>) {
    let mut streams = JoinSet::new();
    while let Ok((mut send, mut recv)) = connection.accept_stream().await {
        let (stats, finished) = (Arc::clone(&stats), Arc::clone(&finished));
        streams.spawn(async move {
            if let Ok(true) = echo(&mut recv, &mut send, &stats).await {
                finished.notify_one();
            }
        });
    }
}

/// Dials `to`, and measures the link: how long the dial took, 20 pings of 1 KiB, and the
/// throughput of 64 MiB echoed back, then the path that the connection uses. A refused key shows
/// on the first ping, not in the dial, so the first echo is what makes the dialer connected.
async fn measure(
    endpoint: &LinkEndpoint,
    to: &LinkAddr,
    observed: &mut P5Observed,
) -> Result<LinkConnection, PlatformError> {
    let started = Instant::now();
    let connection = within(DIAL_WITHIN, "the dial", endpoint.dial(to)).await??;
    observed.connect_ms = Some(hundredths(millis(started.elapsed())));
    let (mut send, mut recv) = connection.open().await?;
    let payload = pattern(PING_BYTES);
    let mut round_trips = Vec::with_capacity(PINGS);
    for _ in 0..PINGS {
        let sent = Instant::now();
        within(
            PING_WITHIN,
            "a ping's echo",
            round_trip(&mut send, &mut recv, &payload),
        )
        .await??;
        round_trips.push(millis(sent.elapsed()));
        observed.connected = true;
    }
    end_stream(&mut send, &mut recv).await?;
    observed.rtt_ms_p50 = p50(&round_trips).map(hundredths);
    let throughput = within(
        BULK_WITHIN,
        "the throughput's measurement",
        bulk(&connection),
    );
    observed.throughput_mbps = Some(throughput.await??);
    observed.path = connection.path();
    Ok(connection)
}

/// Sends `payload` as a frame, and checks that the same frame comes back.
async fn round_trip<W, R>(send: &mut W, recv: &mut R, payload: &[u8]) -> Result<(), PlatformError>
where
    W: AsyncWrite + Unpin,
    R: AsyncRead + Unpin,
{
    write_frame(send, payload).await.map_err(stream_failed)?;
    match read_frame(recv, MAX_FRAME).await.map_err(stream_failed)? {
        Some(echoed) if echoed == payload => Ok(()),
        Some(_) => Err(PlatformError::Unexpected(
            "the listener echoed something else".to_owned(),
        )),
        None => Err(PlatformError::Unexpected(
            "the listener ended the stream".to_owned(),
        )),
    }
}

/// Finishes the dialer's side of a stream, and reads the listener's end of it, so that the
/// stream is closed on both sides.
async fn end_stream<W, R>(send: &mut W, recv: &mut R) -> Result<(), PlatformError>
where
    W: AsyncWrite + Unpin,
    R: AsyncRead + Unpin,
{
    send.shutdown().await.map_err(stream_failed)?;
    match read_frame(recv, MAX_FRAME).await.map_err(stream_failed)? {
        None => Ok(()),
        Some(_) => Err(PlatformError::Unexpected(
            "the listener echoed more than it was sent".to_owned(),
        )),
    }
}

/// Megabits per second, for [`BULK_BYTES`] sent and echoed back on a stream of their own, with
/// the echo read while the frames are sent.
async fn bulk(connection: &LinkConnection) -> Result<f64, PlatformError> {
    let (mut send, mut recv) = connection.open().await?;
    let frame = pattern(BULK_FRAME);
    let frames = BULK_BYTES / BULK_FRAME;
    let started = Instant::now();
    let sending = async {
        for _ in 0..frames {
            write_frame(&mut send, &frame).await?;
        }
        send.shutdown().await
    };
    let receiving = async {
        for _ in 0..frames {
            match read_frame(&mut recv, MAX_FRAME).await? {
                Some(echoed) if echoed.len() == BULK_FRAME => {}
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "the listener didn't echo every frame",
                    ));
                }
            }
        }
        read_frame(&mut recv, MAX_FRAME).await.map(|_| ())
    };
    let (sent, received) = tokio::join!(sending, receiving);
    sent.and(received).map_err(stream_failed)?;
    let bits = (BULK_BYTES * 8) as f64;
    Ok(tenths(bits / started.elapsed().as_secs_f64() / 1e6))
}

/// A ping on a stream of its own, which must come back within [`PING_WITHIN`].
async fn ping(connection: &LinkConnection) -> Result<(), PlatformError> {
    within(PING_WITHIN, "a ping's echo", async {
        let (mut send, mut recv) = connection.open().await?;
        round_trip(&mut send, &mut recv, &pattern(PING_BYTES)).await?;
        end_stream(&mut send, &mut recv).await
    })
    .await?
}

/// Tells the listener that the dialer has finished, with an empty frame, and waits briefly for
/// its echo. A listener that's gone already is no failure of the dialer's.
async fn bye(connection: &LinkConnection) {
    let said = timeout(BYE_WITHIN, async {
        let (mut send, mut recv) = connection.open().await.ok()?;
        write_frame(&mut send, b"").await.ok()?;
        send.shutdown().await.ok()?;
        read_frame(&mut recv, MAX_FRAME).await.ok()
    });
    let _ = said.await;
}

/// Waits for the listener behind `connection` to go away, then drops that connection and dials the
/// listener whose ID is `id` again with [`backoff`] until a ping comes back, all within `within`.
/// `current` gives the listener's address at each attempt, since a restarted listener has a new
/// port. An address with another ID belongs to a listener with another key, which isn't the one
/// that went away, so it's never dialed. Returns the new connection, and the milliseconds that the
/// link was down as the dialer saw it: from the old listener's last echo to the restarted
/// listener's first.
async fn reconnect(
    endpoint: &LinkEndpoint,
    connection: LinkConnection,
    id: &str,
    current: impl Fn() -> Option<LinkAddr>,
    within: Duration,
) -> Result<(LinkConnection, f64), PlatformError> {
    let deadline = Instant::now() + within;
    let mut last_echo = Instant::now();
    while ping(&connection).await.is_ok() {
        last_echo = Instant::now();
        if last_echo >= deadline {
            return Err(PlatformError::Timeout(format!(
                "the listener didn't go away within {}",
                spoken(within)
            )));
        }
        sleep(PROBE_EVERY).await;
    }
    // As a runner would, so that nothing keeps the dead connection's path in use.
    drop(connection);
    let mut other = None;
    for attempt in 0_u32.. {
        match current() {
            Some(addr) if addr.id == id => {
                other = None;
                if let Ok(again) = redial(endpoint, &addr).await {
                    return Ok((again, hundredths(millis(last_echo.elapsed()))));
                }
            }
            Some(addr) => other = Some(addr.id),
            None => {}
        }
        let wait = backoff(attempt);
        if Instant::now() + wait >= deadline {
            break;
        }
        sleep(wait).await;
    }
    Err(PlatformError::Timeout(match other {
        Some(other) => format!(
            "the listener came back with another ID, {other}, not {id}: restart it with the same \
             --key-file, which keeps its ID"
        ),
        None => format!("the listener didn't come back within {}", spoken(within)),
    }))
}

/// `duration` in minutes when it's a whole number of them, and in seconds otherwise.
fn spoken(duration: Duration) -> String {
    match duration.as_secs() {
        1 => "1 second".to_owned(),
        60 => "1 minute".to_owned(),
        secs if secs % 60 == 0 && secs > 0 => format!("{} minutes", secs / 60),
        secs => format!("{secs} seconds"),
    }
}

/// A new connection to `addr`, once a ping has come back on it.
async fn redial(endpoint: &LinkEndpoint, addr: &LinkAddr) -> Result<LinkConnection, PlatformError> {
    let connection = within(REDIAL_WITHIN, "the dial", endpoint.dial(addr)).await??;
    ping(&connection).await?;
    Ok(connection)
}

/// `work`'s outcome, unless it takes longer than `limit`.
async fn within<T>(
    limit: Duration,
    what: &str,
    work: impl Future<Output = T>,
) -> Result<T, PlatformError> {
    timeout(limit, work).await.map_err(|_| {
        PlatformError::Timeout(format!(
            "{what} took longer than {} seconds",
            limit.as_secs()
        ))
    })
}

fn stream_failed(error: io::Error) -> PlatformError {
    PlatformError::Stream(error.to_string())
}

/// `length` bytes that count up, so that an echo that got mixed up shows.
fn pattern(length: usize) -> Vec<u8> {
    (0..length).map(|at| (at % 251) as u8).collect()
}

/// `run`'s same-computer scenario, in this process: a listener and a dialer on loopback, without
/// a relay, then the listener restarted with the same key.
pub(super) async fn same_computer(observed: &mut P5Observed) -> Result<(), PlatformError> {
    let key = generate_secret();
    let listener = Listener::start(loopback(key).await?).await?;
    let dialer = loopback(generate_secret()).await?;
    let dialed = restart_in_process(&dialer, listener, key, observed).await;
    dialer.close().await;
    dialed
}

async fn restart_in_process(
    dialer: &LinkEndpoint,
    listener: Listener,
    key: [u8; 32],
    observed: &mut P5Observed,
) -> Result<(), PlatformError> {
    let connection = measure(dialer, &listener.addr, observed).await?;
    let id = listener.addr.id.clone();
    listener.stop().await?;
    let current = Mutex::new(None);
    let restarting = async {
        sleep(DOWN_FOR).await;
        let restarted = Listener::start(loopback(key).await?).await?;
        *current.lock().unwrap_or_else(PoisonError::into_inner) = Some(restarted.addr.clone());
        Ok::<_, PlatformError>(restarted)
    };
    let latest = || {
        current
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    };
    let (reconnected, restarted) = tokio::join!(
        reconnect(dialer, connection, &id, latest, RESTART_WITHIN),
        restarting
    );
    let restarted = restarted?;
    let (again, reconnect_ms) = reconnected?;
    observed.reconnected = true;
    observed.reconnect_ms = Some(reconnect_ms);
    bye(&again).await;
    restarted.stop().await?;
    Ok(())
}

async fn loopback(key: [u8; 32]) -> Result<LinkEndpoint, LinkError> {
    LinkEndpoint::bind_on(key, RelayChoice::None, true, Some(LOOPBACK)).await
}

/// `link-listen`: binds with the key from `--key-file`, writes its address to stdout and beside
/// its receipt, and echoes until a dialer has finished.
pub(super) async fn listen(
    args: &LinkArgs,
    scenario: Scenario,
    secrets: &Secrets,
    observed: &mut P5Listened,
) -> Result<(), PlatformError> {
    let key = match &args.key_file {
        Some(path) => {
            let (key, created) = listener_key(path, secrets)?;
            if created {
                println!("Created the key file {}.", path.display());
            }
            key
        }
        None => {
            println!(
                "Without --key-file, a restarted listener gets a new key, so it has another ID, \
                 and the dialer won't reconnect to it. Pass --key-file to keep the ID."
            );
            generate_secret()
        }
    };
    let listener = Listener::start(bind(args, scenario, key).await?).await?;
    observed.home_relay = listener.addr.relay.clone();
    observed.direct_addresses = u32::try_from(listener.addr.direct.len()).unwrap_or(u32::MAX);
    let text = serde_json::to_string(&listener.addr).expect("an address always serializes");
    let path = addr_path(&args.receipt);
    fs::write(&path, format!("{text}\n")).map_err(|error| {
        PlatformError::Files(format!("could not write {}: {error}", path.display()))
    })?;
    println!("{text}");
    println!(
        "Listening as {}. The dialer's --to is {}. The listener stops once a dialer has finished; \
         Ctrl+C stops it sooner, without a receipt.",
        listener.addr.id,
        path.display()
    );
    let stats = Arc::clone(&listener.stats);
    let finished = listener.finished().await;
    observed.connections = stats.connections();
    observed.frames_echoed = stats.frames();
    observed.bytes_echoed = stats.bytes();
    observed.dialer_finished = finished?;
    Ok(())
}

/// `link-dial`: measures the link to the listener at `--to`, asks the operator to restart the
/// listener, and reconnects to it within `restart_within`.
pub(super) async fn dial(
    args: &LinkArgs,
    scenario: Scenario,
    restart_within: Duration,
    observed: &mut P5Observed,
) -> Result<(), PlatformError> {
    let to_path = args
        .to
        .as_deref()
        .ok_or_else(|| PlatformError::Unexpected("link-dial needs --to".to_owned()))?;
    let to = read_addr(to_path)?;
    observed.listener_relay = to.relay.clone();
    let endpoint = bind(args, scenario, generate_secret()).await?;
    let dialed = dial_and_redial(&endpoint, &to, to_path, restart_within, observed).await;
    endpoint.close().await;
    dialed
}

async fn dial_and_redial(
    endpoint: &LinkEndpoint,
    to: &LinkAddr,
    to_path: &Path,
    restart_within: Duration,
    observed: &mut P5Observed,
) -> Result<(), PlatformError> {
    println!("Dialing {}.", to.id);
    let connection = measure(endpoint, to, observed).await?;
    println!(
        "Connected in {} ms. Round trips: {} ms at the median. Throughput: {} Mbps. Path: {}.",
        shown(observed.connect_ms),
        shown(observed.rtt_ms_p50),
        shown(observed.throughput_mbps),
        observed.path.map_or("none", super::path_name)
    );
    println!(
        "Now restart the listener: stop it with Ctrl+C, then run the same link-listen command \
         again, with the same --key-file. If it runs on another computer, copy its new address \
         over {} here. Waiting up to {}.",
        to_path.display(),
        spoken(restart_within)
    );
    // The operator learns at once of a listener with another key, while there's time to restart it.
    let warned = Cell::new(false);
    let current = || {
        let addr = read_addr(to_path).ok()?;
        if addr.id != to.id && !warned.replace(true) {
            println!(
                "{} names another listener, {}, which has another key. Restart the listener with \
                 the same --key-file.",
                to_path.display(),
                addr.id
            );
        }
        Some(addr)
    };
    let (again, reconnect_ms) =
        reconnect(endpoint, connection, &to.id, current, restart_within).await?;
    observed.reconnected = true;
    observed.reconnect_ms = Some(reconnect_ms);
    println!("Reconnected: the link was down for {reconnect_ms} ms.");
    bye(&again).await;
    Ok(())
}

fn shown(value: Option<f64>) -> String {
    value.map_or_else(|| "?".to_owned(), |value| value.to_string())
}

/// The command's endpoint: on loopback alone for the same-computer scenario, so that Windows
/// Firewall never asks, and on every interface otherwise.
async fn bind(
    args: &LinkArgs,
    scenario: Scenario,
    key: [u8; 32],
) -> Result<LinkEndpoint, LinkError> {
    let address = (scenario == Scenario::SameComputer).then_some(LOOPBACK);
    LinkEndpoint::bind_on(key, args.relay.clone(), !args.relay_only, address).await
}

/// Where `link-listen` writes its address: beside its receipt, as `<receipt>.addr.json`.
fn addr_path(receipt: &Path) -> PathBuf {
    let mut path = receipt.as_os_str().to_owned();
    path.push(".addr.json");
    PathBuf::from(path)
}

fn read_addr(path: &Path) -> Result<LinkAddr, PlatformError> {
    let text = fs::read_to_string(path).map_err(|error| {
        PlatformError::Files(format!(
            "could not read the listener's address from {}: {error}",
            path.display()
        ))
    })?;
    serde_json::from_str(&text).map_err(|error| {
        PlatformError::Files(format!(
            "{} doesn't hold a listener's address: {error}",
            path.display()
        ))
    })
}

/// The listener's key from the file at `path`, as 64 hex digits, and whether the file was
/// created: a missing file gets a new key, which only its owner can read on Unix. The key is
/// remembered as a secret of the run.
pub(super) fn listener_key(
    path: &Path,
    secrets: &Secrets,
) -> Result<([u8; 32], bool), PlatformError> {
    let text = match fs::read_to_string(path) {
        Ok(text) => Zeroizing::new(text),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return create_key(path, secrets).map(|key| (key, true));
        }
        Err(error) => {
            return Err(PlatformError::Files(format!(
                "could not read the key file {}: {error}",
                path.display()
            )));
        }
    };
    let mut key = [0; 32];
    hex::decode_to_slice(text.trim(), &mut key).map_err(|_| {
        PlatformError::Files(format!(
            "the key file {} doesn't hold a key: expected 64 hex digits",
            path.display()
        ))
    })?;
    secrets.remember(text.trim());
    Ok((key, false))
}

fn create_key(path: &Path, secrets: &Secrets) -> Result<[u8; 32], PlatformError> {
    let key = generate_secret();
    let text = Zeroizing::new(hex::encode(key));
    secrets.remember(&text);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(path)
        .and_then(|mut file| writeln!(file, "{}", text.as_str()))
        .map_err(|error| {
            PlatformError::Files(format!(
                "could not create the key file {}: {error}",
                path.display()
            ))
        })?;
    Ok(key)
}

/// The relay's host and port, in lower case, without the trailing dot of a fully qualified name
/// nor its scheme's default port: what tells two spellings of one relay apart.
fn relay_authority(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?.to_ascii_lowercase();
    let (host, port) = match authority.rfind(':') {
        Some(colon) if !authority[colon..].contains(']') => {
            (&authority[..colon], &authority[colon + 1..])
        }
        _ => (authority.as_str(), ""),
    };
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "https" => "443",
        "http" => "80",
        _ => "",
    };
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        None
    } else if port.is_empty() || port == default_port {
        Some(host.to_owned())
    } else {
        Some(format!("{host}:{port}"))
    }
}

/// Whether `a` and `b` name the same relay.
pub(super) fn same_relay(a: &str, b: &str) -> bool {
    matches!((relay_authority(a), relay_authority(b)), (Some(a), Some(b)) if a == b)
}

/// Whether `url` is one of n0's public relays, which iroh's defaults name.
pub(super) fn is_n0_relay(url: &str) -> bool {
    relay_authority(url).is_some_and(|authority| {
        let host = authority.split(':').next().unwrap_or_default();
        host.ends_with(".n0.iroh.link")
    })
}

#[cfg(test)]
mod tests;
