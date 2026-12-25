use std::{
    convert::Infallible,
    error::Error as StdError,
    fmt::Write as _,
    io,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use factory_desktop_protocol::{Message, Read, Reply};
use http::{
    HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Uri,
    header::{
        ACCEPT, CACHE_CONTROL, CONNECTION, CONTENT_TYPE, COOKIE, HOST, LOCATION, ORIGIN, REFERER,
        REFRESH, SET_COOKIE,
    },
};
use http_body_util::{BodyExt, Full, Limited, combinators::UnsyncBoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo},
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinHandle,
};
use zeroize::Zeroizing;

use crate::{
    actions::ActionError,
    native::Native,
    storage::{DesktopStorage, MAX_STORAGE_BYTES, STORAGE_ROUTE, StorageWriteError},
};

const PROOF_COOKIE: &str = "factory_desktop_proxy";
const CHANNEL_HEADER: &str = "x-factory-desktop-channel";
const NATIVE_SELECTION: &str = "x-factory-native-selection";
const PICK_ROUTE: &str = "/api/connectors/local/pick";
/// What the page can ask the app to do, once the server agrees.
const ACTION_ROUTES: &str = "/api/desktop/";
/// The server marks its answer with this if it's meant for the app.
const ACTION_HEADER: &str = "x-factory-desktop-action";
const MAX_ACTION_BYTES: usize = 64 * 1024;
/// What the page asks of its window. This never gets to the server.
pub const WINDOW_ROUTE: &str = "/__factory_desktop_window";
const MAX_WINDOW_BYTES: usize = 4 * 1024;
const DESKTOP_HOST: &str = "factory.localhost";
const DESKTOP_ORIGIN: &str = "https://factory.localhost";
const DEFAULT_PROXY_PORT: u16 = 27_419;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const HOP_HEADERS: [HeaderName; 9] = [
    CONNECTION,
    HeaderName::from_static("keep-alive"),
    HeaderName::from_static("proxy-authenticate"),
    HeaderName::from_static("proxy-authorization"),
    HeaderName::from_static("proxy-connection"),
    HeaderName::from_static("te"),
    HeaderName::from_static("trailer"),
    HeaderName::from_static("transfer-encoding"),
    HeaderName::from_static("upgrade"),
];
/// Paths that start with one of these don't lead to pages. The server has the same list.
const RESERVED_SEGMENTS: [&str; 4] = ["api", "auth", "healthz", "assets"];
/// What the window gets when it loads a page that no server can send. It looks like the start screen.
pub(crate) const STARTING_AGAIN: &str = r#"<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="color-scheme" content="light">
<title>Software Factory</title>
<style>
  :root { --canvas: #f7f8fd; --ink: #242949; background: var(--canvas); color: var(--ink) }
  body { display: grid; place-content: center; min-height: 90vh; font: 13px/1.4 'Segoe UI', Aptos, Calibri, -apple-system, BlinkMacSystemFont, sans-serif }
</style>
<p>Software Factory is starting again.</p>
</html>
"#;

type BoxError = Box<dyn StdError + Send + Sync>;
type ProxyBody = UnsyncBoxBody<Bytes, BoxError>;
type ProxyClient = Client<HttpConnector, Incoming>;

/// Where requests go. Each server has its own port and token, so the two are only ever replaced
/// together.
struct Server {
    authority: String,
    channel: Zeroizing<String>,
}

#[derive(Clone)]
struct ProxyState {
    proxy_authority: String,
    proxy_origin: String,
    proof: Arc<Zeroizing<String>>,
    server: watch::Receiver<Option<Arc<Server>>>,
    /// The last page that the window loaded only says that the app is starting again.
    has_stand_in: Arc<AtomicBool>,
    storage: Option<Arc<DesktopStorage>>,
    native: Arc<dyn Native>,
    client: ProxyClient,
}

pub struct NativeProxy {
    port: u16,
    #[cfg(test)]
    origin: String,
    proof: Arc<Zeroizing<String>>,
    server: watch::Sender<Option<Arc<Server>>>,
    has_stand_in: Arc<AtomicBool>,
    shutdown: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl NativeProxy {
    /// Starts without a server. The page's address contains this port, so the proxy has to outlive
    /// every server it's attached to.
    pub async fn start(
        storage: Option<Arc<DesktopStorage>>,
        native: Arc<dyn Native>,
    ) -> io::Result<Self> {
        Self::start_with_preferred_port(Some(DEFAULT_PROXY_PORT), storage, native).await
    }

    pub async fn start_with_preferred_port(
        preferred_port: Option<u16>,
        storage: Option<Arc<DesktopStorage>>,
        native: Arc<dyn Native>,
    ) -> io::Result<Self> {
        let proof = Arc::new(Zeroizing::new(random_hex()?));
        let listener = bind_loopback_listener(preferred_port).await?;
        let address = listener.local_addr()?;
        let proxy_authority = address.to_string();
        let proxy_origin = format!("http://{address}");
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        let client = Client::builder(TokioExecutor::new()).build(connector);
        let (server, attached) = watch::channel(None);
        let has_stand_in = Arc::new(AtomicBool::new(false));
        let state = ProxyState {
            proxy_authority,
            proxy_origin: proxy_origin.clone(),
            proof: Arc::clone(&proof),
            server: attached,
            has_stand_in: Arc::clone(&has_stand_in),
            storage,
            native,
            client,
        };
        let (shutdown, receive) = watch::channel(false);
        let task = tokio::spawn(run_listener(listener, state, receive));
        Ok(Self {
            port: address.port(),
            #[cfg(test)]
            origin: proxy_origin,
            proof,
            server,
            has_stand_in,
            shutdown,
            task: Some(task),
        })
    }

    /// Sends requests to this server from now on.
    pub fn attach(&self, upstream_port: u16, channel: Zeroizing<String>) {
        self.server.send_replace(Some(Arc::new(Server {
            authority: format!("127.0.0.1:{upstream_port}"),
            channel,
        })));
    }

    /// Answers without a server until the next [`attach`](Self::attach). Requests that are under
    /// way end with the server's connections.
    pub fn detach(&self) {
        self.server.send_replace(None);
    }

    pub fn has_server(&self) -> bool {
        self.server.borrow().is_some()
    }

    /// Whether the window's page came from here, because no server could send the portal's.
    pub fn has_stand_in(&self) -> bool {
        self.has_stand_in.load(Ordering::Relaxed)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    #[cfg(test)]
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// macOS sends it only like this. For macOS, any word on `Secure` makes a cookie a secure one, also
    /// `false`, and the portal has no TLS. And if the app opens the portal, macOS 26 leaves out strict
    /// cookies. With `Lax`, another page can only open the portal with it, and never read or send
    /// anything there.
    pub fn proof_cookie(&self) -> cookie::Cookie<'static> {
        cookie::Cookie::build((PROOF_COOKIE, self.proof.as_str()))
            .domain("127.0.0.1")
            .path("/")
            .http_only(true)
            .same_site(cookie::SameSite::Lax)
            .build()
            .into_owned()
    }

    pub async fn stop(&mut self) {
        let _ = self.shutdown.send(true);
        if let Some(task) = self.task.take() {
            let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, task).await;
        }
    }
}

impl Drop for NativeProxy {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

fn random_hex() -> io::Result<String> {
    let mut bytes = Zeroizing::new([0_u8; 32]);
    getrandom::fill(bytes.as_mut_slice())
        .map_err(|_| io::Error::other("Could not generate the desktop proxy proof."))?;
    let mut value = Zeroizing::new(String::with_capacity(64));
    for byte in bytes.iter() {
        let _ = write!(value, "{byte:02x}");
    }
    Ok(std::mem::take(&mut value))
}

async fn bind_loopback_listener(preferred_port: Option<u16>) -> io::Result<TcpListener> {
    if let Some(port) = preferred_port.filter(|port| *port != 0) {
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => return Ok(listener),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                ) => {}
            Err(error) => return Err(error),
        }
    }
    TcpListener::bind(("127.0.0.1", 0)).await
}

async fn run_listener(
    listener: TcpListener,
    state: ProxyState,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            result = listener.accept() => {
                match result {
                    Ok((stream, _)) => {
                        let _ = stream.set_nodelay(true);
                        spawn_connection(stream, state.clone(), shutdown.clone());
                    }
                    Err(_) => {
                        tokio::select! {
                            _ = tokio::time::sleep(ACCEPT_ERROR_BACKOFF) => {}
                            _ = shutdown.changed() => break,
                        }
                    }
                }
            }
            _ = shutdown.changed() => break,
        }
    }
}

fn spawn_connection(stream: TcpStream, state: ProxyState, mut shutdown: watch::Receiver<bool>) {
    tokio::spawn(async move {
        let service = service_fn(move |request| {
            let state = state.clone();
            async move { Ok::<_, Infallible>(proxy_request(request, state).await) }
        });
        let connection = http1::Builder::new().serve_connection(TokioIo::new(stream), service);
        tokio::pin!(connection);
        tokio::select! {
            _ = &mut connection => {}
            _ = shutdown.changed() => {}
        }
    });
}

async fn proxy_request(request: Request<Incoming>, state: ProxyState) -> Response<ProxyBody> {
    let Some(request) = check_request(request, &state) else {
        return empty(StatusCode::NOT_FOUND);
    };
    match request.uri().path() {
        STORAGE_ROUTE => return handle_storage_request(request, state.storage.as_deref()).await,
        WINDOW_ROUTE => return handle_window_request(request, &state).await,
        _ => {}
    }
    // When the window loads a page, an error would be a dead end. It gets a page that tries again.
    let page = is_page_navigation(&request).then(|| request.uri().clone());
    let unanswered = |status| match &page {
        Some(address) => {
            state.has_stand_in.store(true, Ordering::Relaxed);
            starting_again(address, &state.proxy_origin)
        }
        None => unavailable(status),
    };
    // Taken once: while this request waits, another server can take over.
    let Some(server) = state.server.borrow().clone() else {
        return unanswered(StatusCode::SERVICE_UNAVAILABLE);
    };
    let Some(prepared) = prepare_request(request, &server) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let pick = (prepared.method() == Method::POST && prepared.uri().path() == PICK_ROUTE)
        .then(|| prepared.headers().clone());
    let asks_the_app = prepared.uri().path().starts_with(ACTION_ROUTES);
    let Ok(upstream) = state.client.request(prepared).await else {
        return unanswered(StatusCode::BAD_GATEWAY);
    };
    if page.is_some() {
        state.has_stand_in.store(false, Ordering::Relaxed);
    }
    if let Some(headers) = pick
        && upstream.status() == StatusCode::NO_CONTENT
    {
        return pick_repository(headers, &server, &state).await;
    }
    if upstream.headers().contains_key(ACTION_HEADER) {
        if asks_the_app && upstream.status() == StatusCode::OK {
            return perform_action(upstream.into_body(), &state).await;
        }
        // It can hold a path, so the page mustn't see it either.
        log::warn!("The server approved something where it can't.");
        return failed(StatusCode::BAD_GATEWAY);
    }
    prepare_response(upstream, &state.proxy_authority)
}

/// Answers a page load that no server can answer. The window has no button to try again, so the
/// page loads itself again every second.
fn starting_again(address: &Uri, proxy_origin: &str) -> Response<ProxyBody> {
    let mut page = uncached(
        StatusCode::SERVICE_UNAVAILABLE,
        "text/html; charset=utf-8",
        STARTING_AGAIN,
    );
    // Without an address here, Chromium would only scroll if the page's own has a fragment. That
    // part gets lost, because the proxy never sees it.
    let again = format!("1; url={proxy_origin}{address}");
    if let Ok(again) = HeaderValue::from_str(&again) {
        page.headers_mut().insert(REFRESH, again);
    }
    page
}

/// Answers any other request that no server can answer.
fn unavailable(status: StatusCode) -> Response<ProxyBody> {
    problem(status, "Temporarily unavailable", "TEMPORARILY_UNAVAILABLE")
}

/// Looks like one of the server's own errors, so the portal can read it.
fn problem(status: StatusCode, title: &str, code: &str) -> Response<ProxyBody> {
    let problem = serde_json::json!({
        "type": "about:blank",
        "title": title,
        "status": status.as_u16(),
        "code": code,
        "requestId": "desktop",
    });
    uncached(
        status,
        "application/problem+json; charset=utf-8",
        problem.to_string(),
    )
}

/// Whether the window is loading a page. The server decides it the same way, in `isPageNavigation`
/// (`src/server/core/http/navigation.ts`), but on the decoded path. For the portal's addresses
/// that makes no difference.
fn is_page_navigation<B>(request: &Request<B>) -> bool {
    let headers = request.headers();
    let mode = header(headers, HeaderName::from_static("sec-fetch-mode"));
    if !matches!(request.method(), &Method::GET | &Method::HEAD)
        || mode.is_some_and(|mode| mode != "navigate")
        || !header(headers, ACCEPT).is_some_and(accepts_html)
    {
        return false;
    }
    let path = request.uri().path();
    let segments: Vec<_> = path.split('/').filter(|part| !part.is_empty()).collect();
    match segments[..] {
        // These end in an ID, which can have a dot. Anywhere else, a dot means a file.
        ["runs", _] | ["issues", "brainstorming", _] => true,
        [first, ..] if RESERVED_SEGMENTS.contains(&first.to_ascii_lowercase().as_str()) => false,
        _ => !path.contains('.'),
    }
}

fn accepts_html(accept: &str) -> bool {
    accept.split(',').any(|entry| {
        let mut parts = entry.split(';').map(str::trim);
        let is_html = parts
            .next()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("text/html"));
        let quality = parts
            .filter_map(|part| part.split_once('='))
            .find(|(name, _)| name.trim().eq_ignore_ascii_case("q"));
        is_html
            && quality
                .is_none_or(|(_, value)| value.trim().parse::<f32>().is_ok_and(|value| value > 0.0))
    })
}

// The sidecar authenticates the owner and CSRF token before a native dialog
// opens. Only this proxy can turn the result into a host selection.
async fn pick_repository(
    headers: HeaderMap,
    server: &Server,
    state: &ProxyState,
) -> Response<ProxyBody> {
    let native = Arc::clone(&state.native);
    let picked = tokio::task::spawn_blocking(move || native.pick_folder()).await;
    let directory = match picked {
        Ok(Some(path)) => path,
        Ok(None) => return empty(StatusCode::NO_CONTENT),
        Err(_) => return empty(StatusCode::INTERNAL_SERVER_ERROR),
    };
    let Some(path) = directory.to_str() else {
        return empty(StatusCode::UNPROCESSABLE_ENTITY);
    };
    let mut request = Request::post(format!(
        "http://{}/api/connectors/local/selected",
        server.authority
    ))
    .header(NATIVE_SELECTION, "1")
    .header("content-type", "application/json");
    for name in [
        COOKIE,
        ORIGIN,
        HOST,
        HeaderName::from_static(CHANNEL_HEADER),
        HeaderName::from_static("x-csrf-token"),
    ] {
        if let Some(value) = headers.get(&name) {
            request = request.header(name, value);
        }
    }
    let body = serde_json::json!({ "directory": path }).to_string();
    let Ok(request) = request.body(Full::new(Bytes::from(body))) else {
        return empty(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let client = Client::builder(TokioExecutor::new()).build_http::<Full<Bytes>>();
    match client.request(request).await {
        Ok(reply) => prepare_response(reply, &state.proxy_authority),
        Err(_) => unavailable(StatusCode::BAD_GATEWAY),
    }
}

/// Does what the server approved, and answers with the result. What the server said stays here.
async fn perform_action(approved: Incoming, state: &ProxyState) -> Response<ProxyBody> {
    let Ok(action) = read_message(approved, MAX_ACTION_BYTES, "the server").await else {
        return failed(StatusCode::BAD_GATEWAY);
    };
    let native = Arc::clone(&state.native);
    result_for_page(move || native.act(action)).await
}

/// Does what the page asks of its window. This works before sign-in and without a server, and can do
/// no harm.
async fn handle_window_request(
    request: Request<Incoming>,
    state: &ProxyState,
) -> Response<ProxyBody> {
    if request.method() != Method::POST {
        return empty(StatusCode::METHOD_NOT_ALLOWED);
    }
    let request = read_message(request.into_body(), MAX_WINDOW_BYTES, "the page").await;
    let native = Arc::clone(&state.native);
    match request {
        Ok(request) => result_for_page(move || native.window(request)).await,
        Err(status) => empty(status),
    }
}

/// Reads a message of up to this many bytes. If that fails, the log says why, but not what was in it.
async fn read_message<M: Message>(
    body: Incoming,
    limit: usize,
    sender: &str,
) -> Result<M, StatusCode> {
    let (status, why) = match Limited::new(body, limit).collect().await {
        Err(_) => (StatusCode::PAYLOAD_TOO_LARGE, "too long or cut off"),
        Ok(body) => match factory_desktop_protocol::read(&body.to_bytes()) {
            Read::Message(message) => return Ok(message),
            Read::Refused(reason) => (StatusCode::BAD_REQUEST, reason),
            Read::Unknown(_) => (StatusCode::BAD_REQUEST, "unknown type"),
        },
    };
    log::warn!("The app can't read a message from {sender}: {why}.");
    Err(status)
}

/// Does something that may take a while, away from the threads that serve requests.
async fn result_for_page(
    act: impl FnOnce() -> Result<Reply, ActionError> + Send + 'static,
) -> Response<ProxyBody> {
    let done = tokio::task::spawn_blocking(act).await;
    match done.unwrap_or(Err(ActionError::Failed)) {
        Ok(reply) => uncached(
            StatusCode::OK,
            "application/json; charset=utf-8",
            factory_desktop_protocol::write(&reply),
        ),
        Err(ActionError::NotFound) => problem(StatusCode::NOT_FOUND, "Not found", "NOT_FOUND"),
        Err(ActionError::Failed) => failed(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

fn failed(status: StatusCode) -> Response<ProxyBody> {
    problem(status, "Internal server error", "INTERNAL_ERROR")
}

async fn handle_storage_request(
    request: Request<Incoming>,
    storage: Option<&DesktopStorage>,
) -> Response<ProxyBody> {
    let Some(storage) = storage else {
        return response(
            StatusCode::NOT_FOUND,
            Full::new(Bytes::new()).boxed_unsync(),
        );
    };
    if request.method() != Method::PUT {
        return response(
            StatusCode::METHOD_NOT_ALLOWED,
            Full::new(Bytes::new()).boxed_unsync(),
        );
    }
    let Ok(collected) = Limited::new(request.into_body(), MAX_STORAGE_BYTES)
        .collect()
        .await
    else {
        return response(
            StatusCode::PAYLOAD_TOO_LARGE,
            Full::new(Bytes::new()).boxed_unsync(),
        );
    };
    let status = match storage.replace_from_json(&collected.to_bytes()) {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(StorageWriteError::Invalid) => StatusCode::BAD_REQUEST,
        Err(StorageWriteError::TooLarge) => StatusCode::PAYLOAD_TOO_LARGE,
        Err(StorageWriteError::Io) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    response(status, Full::new(Bytes::new()).boxed_unsync())
}

/// Accepts a request only if it comes from the window's own page, and takes the proof out of it.
fn check_request(mut request: Request<Incoming>, state: &ProxyState) -> Option<Request<Incoming>> {
    if matches!(request.method(), &Method::CONNECT | &Method::TRACE)
        || request.headers().contains_key(NATIVE_SELECTION)
    {
        return None;
    }
    if request.uri().scheme().is_some() || request.uri().authority().is_some() {
        return None;
    }
    if header(request.headers(), HOST) != Some(state.proxy_authority.as_str()) {
        return None;
    }
    strip_hop_headers(request.headers_mut());
    if !accepts_proxy_origin(request.headers(), &state.proxy_origin) {
        return None;
    }
    let (has_proof, cookie) = remove_proof_cookie(request.headers(), state.proof.as_str());
    if !has_proof {
        return None;
    }
    request.headers_mut().remove(COOKIE);
    if let Some(cookie) = cookie {
        request
            .headers_mut()
            .insert(COOKIE, HeaderValue::from_str(&cookie).ok()?);
    }
    Some(request)
}

/// Addresses the request to this server, and adds what the server asks of the desktop app.
fn prepare_request(mut request: Request<Incoming>, server: &Server) -> Option<Request<Incoming>> {
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");
    *request.uri_mut() = Uri::builder()
        .scheme("http")
        .authority(server.authority.as_str())
        .path_and_query(path)
        .build()
        .ok()?;
    request
        .headers_mut()
        .insert(HOST, HeaderValue::from_str(&server.authority).ok()?);
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static(DESKTOP_ORIGIN));
    request.headers_mut().insert(
        HeaderName::from_static(CHANNEL_HEADER),
        HeaderValue::from_str(server.channel.as_str()).ok()?,
    );
    request.headers_mut().remove(REFERER);
    Some(request)
}

fn prepare_response(response: Response<Incoming>, proxy_authority: &str) -> Response<ProxyBody> {
    let (mut parts, body) = response.into_parts();
    strip_hop_headers(&mut parts.headers);
    if let Some(location) = parts.headers.get(LOCATION).cloned()
        && let Ok(location) = location.to_str()
        && let Some(location) = rewrite_location(location, proxy_authority)
        && let Ok(value) = HeaderValue::from_str(&location)
    {
        parts.headers.insert(LOCATION, value);
    }
    let cookies: Vec<_> = parts
        .headers
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok().map(strip_secure))
        .filter(|value| {
            value
                .split(';')
                .next()
                .and_then(|part| part.split_once('='))
                .is_none_or(|(name, _)| name.trim() != PROOF_COOKIE)
        })
        .collect();
    parts.headers.remove(SET_COOKIE);
    for value in cookies {
        if let Ok(value) = HeaderValue::from_str(&value) {
            parts.headers.append(SET_COOKIE, value);
        }
    }
    Response::from_parts(parts, box_body(body))
}

fn response(status: StatusCode, body: UnsyncBoxBody<Bytes, Infallible>) -> Response<ProxyBody> {
    Response::builder()
        .status(status)
        .body(body.map_err(|never| match never {}).boxed_unsync())
        .expect("static proxy response")
}

fn empty(status: StatusCode) -> Response<ProxyBody> {
    response(status, Full::new(Bytes::new()).boxed_unsync())
}

fn uncached(
    status: StatusCode,
    content_type: &'static str,
    body: impl Into<Bytes>,
) -> Response<ProxyBody> {
    let mut answer = response(status, Full::new(body.into()).boxed_unsync());
    let headers = answer.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer
}

fn box_body(body: Incoming) -> ProxyBody {
    body.map_err(|error| Box::new(error) as BoxError)
        .boxed_unsync()
}

fn header(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

fn accepts_proxy_origin(headers: &HeaderMap, expected: &str) -> bool {
    let mut origins = headers.get_all(ORIGIN).iter();
    let Some(origin) = origins.next() else {
        return true;
    };
    origins.next().is_none() && origin.to_str().is_ok_and(|origin| origin == expected)
}

fn remove_proof_cookie(headers: &HeaderMap, proof: &str) -> (bool, Option<String>) {
    let mut seen = 0;
    let mut valid = false;
    let mut retained = Vec::new();
    for value in headers.get_all(COOKIE) {
        let Ok(value) = value.to_str() else {
            return (false, None);
        };
        for part in value.split(';') {
            let part = part.trim();
            if let Some(value) = part.strip_prefix(PROOF_COOKIE)
                && let Some(value) = value.strip_prefix('=')
            {
                seen += 1;
                if value == proof {
                    valid = true;
                }
                continue;
            }
            if !part.is_empty() {
                retained.push(part.to_string());
            }
        }
    }
    (
        seen == 1 && valid,
        (!retained.is_empty()).then(|| retained.join("; ")),
    )
}

fn strip_hop_headers(headers: &mut HeaderMap) {
    let connection_names: Vec<HeaderName> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| HeaderName::from_bytes(name.trim().as_bytes()).ok())
        .collect();
    for name in &HOP_HEADERS {
        headers.remove(name);
    }
    for name in connection_names {
        headers.remove(name);
    }
}

fn strip_secure(value: &str) -> String {
    value
        .split(';')
        .filter(|part| !part.trim().eq_ignore_ascii_case("Secure"))
        .collect::<Vec<_>>()
        .join(";")
}

fn rewrite_location(location: &str, proxy_authority: &str) -> Option<String> {
    let location = url::Url::parse(location).ok()?;
    if location.scheme() != "https"
        || location.host_str() != Some(DESKTOP_HOST)
        || location.port_or_known_default() != Some(443)
    {
        return None;
    }
    let mut rewritten = format!("http://{proxy_authority}{}", location.path());
    if let Some(query) = location.query() {
        rewritten.push('?');
        rewritten.push_str(query);
    }
    if let Some(fragment) = location.fragment() {
        rewritten.push('#');
        rewritten.push_str(fragment);
    }
    Some(rewritten)
}

#[cfg(test)]
pub(crate) mod tests;
