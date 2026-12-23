use std::path::PathBuf;

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    runtime::Handle,
    sync::mpsc::{UnboundedReceiver, unbounded_channel},
};

use super::*;

/// A request as the server received it.
struct Seen {
    path: String,
    headers: HeaderMap,
    body: Bytes,
}

/// Stands in for the server. Every answer sets a session cookie, as signing in does.
async fn fake_server(answer: fn(&str) -> StatusCode) -> (u16, UnboundedReceiver<Seen>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (report, seen) = unbounded_channel();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let report = report.clone();
            let service = service_fn(move |request: Request<Incoming>| {
                let report = report.clone();
                async move {
                    let (parts, body) = request.into_parts();
                    let path = parts.uri.path().to_string();
                    let reply = Response::builder()
                        .status(answer(&path))
                        .header(SET_COOKIE, "session=new; Path=/; HttpOnly; Secure")
                        .body(Full::<Bytes>::default())
                        .unwrap();
                    let body = body.collect().await?.to_bytes();
                    let _ = report.send(Seen {
                        path,
                        headers: parts.headers,
                        body,
                    });
                    Ok::<_, hyper::Error>(reply)
                }
            });
            tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), service));
        }
    });
    (port, seen)
}

/// Answers for the owner without opening anything.
pub(crate) struct FakeNative {
    folder: Option<PathBuf>,
}

impl FakeNative {
    pub(crate) fn none() -> Arc<Self> {
        Arc::new(Self { folder: None })
    }

    fn choosing(folder: &str) -> Arc<Self> {
        Arc::new(Self {
            folder: Some(folder.into()),
        })
    }
}

impl Native for FakeNative {
    fn pick_folder(&self) -> Option<PathBuf> {
        // The real picker blocks its thread. This panics on one that serves requests.
        Handle::current().block_on(async {});
        self.folder.clone()
    }
}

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
    let proxy = NativeProxy::start(1, Zeroizing::new("ab".repeat(32)), None, FakeNative::none())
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
async fn an_approved_pick_sends_the_chosen_folder_to_the_server() {
    let (port, mut seen) = fake_server(|path| match path {
        PICK_ROUTE => StatusCode::NO_CONTENT,
        _ => StatusCode::OK,
    })
    .await;
    let native = FakeNative::choosing("/work/repo");
    let proxy = NativeProxy::start(port, Zeroizing::new("ab".repeat(32)), None, native)
        .await
        .unwrap();

    assert!(
        post(&proxy, PICK_ROUTE, "{}")
            .await
            .starts_with("HTTP/1.1 200")
    );
    assert_eq!(seen.recv().await.unwrap().path, PICK_ROUTE);
    let selected = seen.recv().await.unwrap();
    assert_eq!(selected.path, "/api/connectors/local/selected");
    assert_eq!(selected.headers[NATIVE_SELECTION], "1");
    assert_eq!(selected.body, r#"{"directory":"/work/repo"}"#);
}

#[tokio::test]
async fn a_refused_or_cancelled_pick_sends_no_folder() {
    let refuses: fn(&str) -> StatusCode = |_| StatusCode::FORBIDDEN;
    let approves: fn(&str) -> StatusCode = |_| StatusCode::NO_CONTENT;
    for (answer, native, expected) in [
        (refuses, FakeNative::choosing("/work/repo"), "HTTP/1.1 403"),
        (approves, FakeNative::none(), "HTTP/1.1 204"),
    ] {
        let (port, mut seen) = fake_server(answer).await;
        let proxy = NativeProxy::start(port, Zeroizing::new("ab".repeat(32)), None, native)
            .await
            .unwrap();

        assert!(post(&proxy, PICK_ROUTE, "{}").await.starts_with(expected));
        assert_eq!(seen.recv().await.unwrap().path, PICK_ROUTE);
        assert!(seen.try_recv().is_err());
    }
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
        FakeNative::none(),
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
        FakeNative::none(),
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
        FakeNative::none(),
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
        FakeNative::none(),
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
    send(authority, "PUT", STORAGE_ROUTE, extra, body).await
}

#[tokio::test]
async fn requests_with_untrusted_proxy_origin_are_rejected() {
    let (upstream_port, _) = fake_server(|_| StatusCode::OK).await;
    let mut proxy = NativeProxy::start(
        upstream_port,
        Zeroizing::new("ab".repeat(32)),
        None,
        FakeNative::none(),
    )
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
    proxy.stop().await;
}

#[tokio::test]
async fn rejects_unproved_requests_and_authoritatively_forwards_proven_requests() {
    let (upstream_port, mut seen) = fake_server(|_| StatusCode::OK).await;
    let mut proxy = NativeProxy::start(
        upstream_port,
        Zeroizing::new("ab".repeat(32)),
        None,
        FakeNative::none(),
    )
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

    let Seen { headers, .. } = seen.recv().await.unwrap();
    assert_eq!(headers[ORIGIN], DESKTOP_ORIGIN);
    assert_eq!(headers.get_all(ORIGIN).iter().count(), 1);
    assert_eq!(headers[HOST], format!("127.0.0.1:{upstream_port}"));
    assert_eq!(headers[CHANNEL_HEADER], "ab".repeat(32));
    assert_eq!(headers.get_all(CHANNEL_HEADER).iter().count(), 1);
    assert!(headers.get(CONNECTION).is_none());
    assert_eq!(headers[COOKIE], "session=opaque");
    assert!(seen.try_recv().is_err());

    proxy.stop().await;
    assert!(TcpStream::connect(&authority).await.is_err());
}

/// Posts JSON as the portal's page does, with the window's proof.
async fn post(proxy: &NativeProxy, path: &str, body: &str) -> String {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let proof = format!(
        "Cookie: {PROOF_COOKIE}={}\r\nOrigin: http://{authority}\r\n",
        proxy.proof.as_str()
    );
    send(authority, "POST", path, &proof, body).await
}

async fn send(authority: &str, method: &str, path: &str, extra: &str, body: &str) -> String {
    let mut stream = TcpStream::connect(authority).await.unwrap();
    let payload = format!(
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}\r\n{body}",
        body.len()
    );
    stream.write_all(payload.as_bytes()).await.unwrap();
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).await.unwrap();
    String::from_utf8(bytes).unwrap()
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
