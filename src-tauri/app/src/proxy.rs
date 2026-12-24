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

use crate::storage::{DesktopStorage, MAX_STORAGE_BYTES, STORAGE_ROUTE, StorageWriteError};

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
    ) -> io::Result<Self> {
        Self::start_with_preferred_port(upstream_port, channel, Some(DEFAULT_PROXY_PORT), storage)
            .await
    }

    pub async fn start_with_preferred_port(
        upstream_port: u16,
        channel: Zeroizing<String>,
        preferred_port: Option<u16>,
        storage: Option<Arc<DesktopStorage>>,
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
    let picked = tokio::task::spawn_blocking(|| rfd::FileDialog::new().pick_folder()).await;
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
mod tests {
    use http::header::CONTENT_LENGTH;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    #[test]
    fn removes_only_the_native_proof_cookie() {
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            HeaderValue::from_static("session=abc; factory_desktop_proxy=0123; preference=dark"),
        );
        let (found, retained) = remove_proof_cookie(&headers, "0123");
        assert!(found);
        assert_eq!(retained.as_deref(), Some("session=abc; preference=dark"));
    }

    #[test]
    fn rejects_duplicate_or_wrong_proofs() {
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            HeaderValue::from_static("factory_desktop_proxy=wrong; factory_desktop_proxy=right"),
        );
        assert!(!remove_proof_cookie(&headers, "right").0);
    }

    #[test]
    fn keeps_cookie_attributes_except_secure() {
        assert_eq!(
            strip_secure("session=abc; Path=/; HttpOnly; Secure; SameSite=Lax"),
            "session=abc; Path=/; HttpOnly; SameSite=Lax"
        );
    }

    #[test]
    fn rewrites_only_the_exact_desktop_origin() {
        assert_eq!(
            rewrite_location(
                "https://factory.localhost/api/auth/callback?flow=1#done",
                "127.0.0.1:43123"
            )
            .as_deref(),
            Some("http://127.0.0.1:43123/api/auth/callback?flow=1#done")
        );
        assert_eq!(
            rewrite_location(
                "https://factory.localhost.attacker.example/",
                "127.0.0.1:43123"
            ),
            None
        );
    }

    #[tokio::test]
    async fn browser_cannot_supply_a_native_folder_selection() {
        let proxy = NativeProxy::start(1, Zeroizing::new("ab".repeat(32)), None)
            .await
            .unwrap();
        let authority = proxy.origin().strip_prefix("http://").unwrap();
        let headers = format!(
            "Cookie: {PROOF_COOKIE}={}\r\nOrigin: http://{authority}\r\nx-factory-native-selection: 1\r\n",
            proxy.proof.as_str()
        );
        let refused = request(authority, &headers).await;
        assert!(refused.starts_with("HTTP/1.1 404"));
    }

    #[tokio::test]
    async fn binds_preferred_port_for_stable_origin_and_falls_back_when_occupied() {
        let probe = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let preferred_port = probe.local_addr().unwrap().port();
        drop(probe);

        let mut primary = NativeProxy::start_with_preferred_port(
            1,
            Zeroizing::new("ab".repeat(32)),
            Some(preferred_port),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            primary.origin(),
            format!("http://127.0.0.1:{preferred_port}")
        );

        let mut fallback = NativeProxy::start_with_preferred_port(
            1,
            Zeroizing::new("cd".repeat(32)),
            Some(preferred_port),
            None,
        )
        .await
        .unwrap();
        assert_ne!(fallback.origin(), primary.origin());
        assert!(fallback.origin().starts_with("http://127.0.0.1:"));

        fallback.stop().await;
        primary.stop().await;
    }

    #[tokio::test]
    async fn persists_desktop_storage_through_proved_proxy_requests_across_ports() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "software-factory-proxy-storage-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = Arc::new(DesktopStorage::open(&dir).unwrap());
        let mut first = NativeProxy::start_with_preferred_port(
            1,
            Zeroizing::new("ab".repeat(32)),
            None,
            Some(Arc::clone(&storage)),
        )
        .await
        .unwrap();
        let authority = first.origin().strip_prefix("http://").unwrap().to_string();
        let proof = format!("{PROOF_COOKIE}={}", first.proof.as_str());
        let body = r#"{"factory.jobs.v1":"[{\"id\":\"job-1\"}]","factory.shortcuts":"modifier"}"#;

        let unproved = put_storage(&authority, "", body).await;
        assert!(unproved.starts_with("HTTP/1.1 404"));

        let saved = put_storage(
            &authority,
            &format!("Cookie: {proof}\r\nOrigin: http://{authority}\r\n"),
            body,
        )
        .await;
        assert!(saved.starts_with("HTTP/1.1 204"));
        first.stop().await;

        let reopened = Arc::new(DesktopStorage::open(&dir).unwrap());
        assert_eq!(reopened.snapshot_json().unwrap(), body);
        let mut second = NativeProxy::start_with_preferred_port(
            1,
            Zeroizing::new("cd".repeat(32)),
            None,
            Some(Arc::clone(&reopened)),
        )
        .await
        .unwrap();
        let script = reopened.init_script(second.origin(), "nonce-2").unwrap();
        assert!(script.contains("factory.jobs.v1"));
        assert!(script.contains("job-1"));
        second.stop().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    async fn put_storage(authority: &str, extra: &str, body: &str) -> String {
        let mut stream = TcpStream::connect(authority).await.unwrap();
        let payload = format!(
            "PUT {STORAGE_ROUTE} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}\r\n{body}",
            body.len()
        );
        stream.write_all(payload.as_bytes()).await.unwrap();
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).await.unwrap();
        String::from_utf8(bytes).unwrap()
    }

    #[tokio::test]
    async fn requests_with_untrusted_proxy_origin_are_rejected() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let upstream_task = tokio::spawn(async move {
            let (stream, _) = upstream.accept().await.unwrap();
            let service = service_fn(move |_request: Request<Incoming>| async move {
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_LENGTH, "2")
                        .body(Full::new(Bytes::from_static(b"ok")).boxed_unsync())
                        .unwrap(),
                )
            });
            http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await
                .unwrap();
        });
        let mut proxy = NativeProxy::start(upstream_port, Zeroizing::new("ab".repeat(32)), None)
            .await
            .unwrap();
        let authority = proxy.origin().strip_prefix("http://").unwrap().to_string();
        let proof = format!("{PROOF_COOKIE}={}", proxy.proof.as_str());

        let mismatched = request(
            &authority,
            &format!("Cookie: {proof}\r\nOrigin: https://attacker.example\r\n"),
        )
        .await;
        assert!(mismatched.starts_with("HTTP/1.1 404"));

        let mut malformed_headers = format!("Cookie: {proof}\r\nOrigin: ").into_bytes();
        malformed_headers.push(0xff);
        malformed_headers.extend_from_slice(b"\r\n");
        let malformed = request_bytes(&authority, &malformed_headers).await;
        assert!(malformed.starts_with(b"HTTP/1.1 404"));

        let omitted = request(&authority, &format!("Cookie: {proof}\r\n")).await;
        assert!(omitted.starts_with("HTTP/1.1 200"));
        upstream_task.abort();
        proxy.stop().await;
    }

    #[tokio::test]
    async fn rejects_unproved_requests_and_authoritatively_forwards_proven_requests() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let (observed_tx, observed_rx) = tokio::sync::oneshot::channel();
        let observed_tx = std::sync::Arc::new(std::sync::Mutex::new(Some(observed_tx)));
        let upstream_task = tokio::spawn(async move {
            let (stream, _) = upstream.accept().await.unwrap();
            let service = service_fn(move |request: Request<Incoming>| {
                let observed_tx = std::sync::Arc::clone(&observed_tx);
                async move {
                    assert_eq!(request.headers().get(ORIGIN).unwrap(), DESKTOP_ORIGIN);
                    assert_eq!(request.headers().get_all(ORIGIN).iter().count(), 1);
                    assert_eq!(
                        request.headers().get(HOST).unwrap(),
                        &format!("127.0.0.1:{upstream_port}")
                    );
                    assert_eq!(
                        request
                            .headers()
                            .get(HeaderName::from_static(CHANNEL_HEADER))
                            .unwrap(),
                        "ab".repeat(32).as_str()
                    );
                    assert_eq!(
                        request
                            .headers()
                            .get_all(HeaderName::from_static(CHANNEL_HEADER))
                            .iter()
                            .count(),
                        1
                    );
                    assert!(request.headers().get(CONNECTION).is_none());
                    assert_eq!(request.headers().get(COOKIE).unwrap(), "session=opaque");
                    if let Some(tx) = observed_tx.lock().unwrap().take() {
                        tx.send(()).unwrap();
                    }
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(SET_COOKIE, "session=new; Path=/; HttpOnly; Secure")
                            .header(CONTENT_LENGTH, "2")
                            .body(Full::new(Bytes::from_static(b"ok")).boxed_unsync())
                            .unwrap(),
                    )
                }
            });
            http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await
                .unwrap();
        });
        let mut proxy = NativeProxy::start(upstream_port, Zeroizing::new("ab".repeat(32)), None)
            .await
            .unwrap();
        let authority = proxy.origin().strip_prefix("http://").unwrap().to_string();

        let denied = request(
            &authority,
            "Cookie: session=opaque\r\nX-Factory-Desktop-Channel: forged\r\n",
        )
        .await;
        assert!(denied.starts_with("HTTP/1.1 404"));

        let allowed = request(
            &authority,
            &format!(
                "Cookie: session=opaque; {PROOF_COOKIE}={}\r\nOrigin: https://attacker.example\r\nX-Factory-Desktop-Channel: forged\r\nConnection: origin, x-factory-desktop-channel\r\n",
                proxy.proof.as_str()
            ),
        )
        .await;
        assert!(allowed.starts_with("HTTP/1.1 200"));
        assert!(allowed.contains("set-cookie: session=new; Path=/; HttpOnly\r\n"));
        observed_rx.await.unwrap();
        upstream_task.abort();

        proxy.stop().await;
        assert!(TcpStream::connect(&authority).await.is_err());
    }

    async fn request(authority: &str, extra: &str) -> String {
        String::from_utf8(request_bytes(authority, extra.as_bytes()).await).unwrap()
    }

    async fn request_bytes(authority: &str, extra: &[u8]) -> Vec<u8> {
        let mut stream = TcpStream::connect(authority).await.unwrap();
        let mut request =
            format!("GET /api/test HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n")
                .into_bytes();
        request.extend_from_slice(extra);
        request.extend_from_slice(b"\r\n");
        stream.write_all(&request).await.unwrap();
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 1024];
        loop {
            let count = stream.read(&mut buffer).await.unwrap();
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..count]);
            if let Some(end) = find(&bytes, b"\r\n\r\n") {
                let header = std::str::from_utf8(&bytes[..end]).unwrap();
                let length = header
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length: ")
                            .and_then(|value| value.parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                if bytes.len() >= end + 4 + length {
                    break;
                }
            }
        }
        bytes
    }

    fn find(bytes: &[u8], needle: &[u8]) -> Option<usize> {
        bytes
            .windows(needle.len())
            .position(|value| value == needle)
    }
}
