use std::{
    convert::Infallible, error::Error as StdError, fmt::Write as _, io, sync::Arc, time::Duration,
};

use bytes::Bytes;
use http::{
    HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Uri,
    header::{CONNECTION, COOKIE, HOST, LOCATION, ORIGIN, REFERER, SET_COOKIE},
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
    native::Native,
    storage::{DesktopStorage, MAX_STORAGE_BYTES, STORAGE_ROUTE, StorageWriteError},
};

const PROOF_COOKIE: &str = "factory_desktop_proxy";
const CHANNEL_HEADER: &str = "x-factory-desktop-channel";
const NATIVE_SELECTION: &str = "x-factory-native-selection";
const PICK_ROUTE: &str = "/api/connectors/local/pick";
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

type BoxError = Box<dyn StdError + Send + Sync>;
type ProxyBody = UnsyncBoxBody<Bytes, BoxError>;
type ProxyClient = Client<HttpConnector, Incoming>;

#[derive(Clone)]
struct ProxyState {
    proxy_authority: String,
    proxy_origin: String,
    upstream_authority: String,
    proof: Arc<Zeroizing<String>>,
    channel: Arc<Zeroizing<String>>,
    storage: Option<Arc<DesktopStorage>>,
    native: Arc<dyn Native>,
    client: ProxyClient,
}

pub struct NativeProxy {
    port: u16,
    #[cfg(test)]
    origin: String,
    proof: Arc<Zeroizing<String>>,
    shutdown: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl NativeProxy {
    pub async fn start(
        upstream_port: u16,
        channel: Zeroizing<String>,
        storage: Option<Arc<DesktopStorage>>,
        native: Arc<dyn Native>,
    ) -> io::Result<Self> {
        Self::start_with_preferred_port(
            upstream_port,
            channel,
            Some(DEFAULT_PROXY_PORT),
            storage,
            native,
        )
        .await
    }

    pub async fn start_with_preferred_port(
        upstream_port: u16,
        channel: Zeroizing<String>,
        preferred_port: Option<u16>,
        storage: Option<Arc<DesktopStorage>>,
        native: Arc<dyn Native>,
    ) -> io::Result<Self> {
        let proof = Arc::new(Zeroizing::new(random_hex()?));
        let listener = bind_loopback_listener(preferred_port).await?;
        let address = listener.local_addr()?;
        let proxy_authority = address.to_string();
        let proxy_origin = format!("http://{address}");
        let upstream_authority = format!("127.0.0.1:{upstream_port}");
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        let client = Client::builder(TokioExecutor::new()).build(connector);
        let state = ProxyState {
            proxy_authority,
            proxy_origin: proxy_origin.clone(),
            upstream_authority,
            proof: Arc::clone(&proof),
            channel: Arc::new(channel),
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
            shutdown,
            task: Some(task),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    #[cfg(test)]
    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn proof_cookie(&self) -> cookie::Cookie<'static> {
        cookie::Cookie::build((PROOF_COOKIE, self.proof.as_str()))
            .domain("127.0.0.1")
            .path("/")
            .http_only(true)
            .same_site(cookie::SameSite::Strict)
            .secure(false)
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
    let Some(prepared) = prepare_request(request, &state) else {
        return response(
            StatusCode::NOT_FOUND,
            Full::new(Bytes::new()).boxed_unsync(),
        );
    };
    if prepared.uri().path() == STORAGE_ROUTE {
        return handle_storage_request(prepared, state.storage.as_deref()).await;
    }
    let pick = (prepared.method() == Method::POST && prepared.uri().path() == PICK_ROUTE)
        .then(|| prepared.headers().clone());
    let upstream = match state.client.request(prepared).await {
        Ok(response) => response,
        Err(_) => {
            return response(
                StatusCode::BAD_GATEWAY,
                Full::new(Bytes::from_static(b"Factory is unavailable.")).boxed_unsync(),
            );
        }
    };
    if let Some(headers) = pick
        && upstream.status() == StatusCode::NO_CONTENT
    {
        return pick_repository(headers, &state).await;
    }
    prepare_response(upstream, &state.proxy_authority)
}

// The sidecar authenticates the owner and CSRF token before a native dialog
// opens. Only this proxy can turn the result into a host selection.
async fn pick_repository(headers: HeaderMap, state: &ProxyState) -> Response<ProxyBody> {
    let empty = |status| response(status, Full::new(Bytes::new()).boxed_unsync());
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
        state.upstream_authority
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
        Err(_) => empty(StatusCode::BAD_GATEWAY),
    }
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

fn prepare_request(
    mut request: Request<Incoming>,
    state: &ProxyState,
) -> Option<Request<Incoming>> {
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
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");
    *request.uri_mut() = Uri::builder()
        .scheme("http")
        .authority(state.upstream_authority.as_str())
        .path_and_query(path)
        .build()
        .ok()?;
    request
        .headers_mut()
        .insert(HOST, HeaderValue::from_str(&state.upstream_authority).ok()?);
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static(DESKTOP_ORIGIN));
    request.headers_mut().insert(
        HeaderName::from_static(CHANNEL_HEADER),
        HeaderValue::from_str(state.channel.as_str()).ok()?,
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
