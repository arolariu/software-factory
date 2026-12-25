use std::{
    path::PathBuf,
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use factory_desktop_protocol::{Action, Reply, Reveal, WindowRequest, ZoomStep};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpSocket,
    runtime::Handle,
    sync::mpsc::{UnboundedReceiver, unbounded_channel},
};

use super::*;
use crate::actions::ActionError;

/// The server's side of what the proxy has to do in the same way.
const SERVER_CONSTANTS: &str = include_str!("../../../../src/server/core/http/constants.ts");
const CONTRACT: &str = include_str!("../../../../src/shared/core/desktop.ts");
/// What a web view accepts when it loads a page.
const PAGE: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const ANSWER: &str = "from the server";
/// Instead of answering with this, a fake server closes the connection, as one that crashes does.
const CRASHES: StatusCode = StatusCode::IM_A_TEAPOT;

/// A request as the server received it.
pub(crate) struct Seen {
    path: String,
    headers: HeaderMap,
    body: Bytes,
}

/// Stands in for the server. Every answer sets a session cookie, as signing in does.
pub(crate) async fn fake_server(answer: fn(&str) -> StatusCode) -> (u16, UnboundedReceiver<Seen>) {
    serve(move |path| {
        Response::builder()
            .status(answer(path))
            .header(SET_COOKIE, "session=new; Path=/; HttpOnly; Secure")
            .body(Full::from(ANSWER))
            .unwrap()
    })
    .await
}

async fn serve(
    answer: impl Fn(&str) -> Response<Full<Bytes>> + Clone + Send + Sync + 'static,
) -> (u16, UnboundedReceiver<Seen>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (report, seen) = unbounded_channel();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (report, answer) = (report.clone(), answer.clone());
            let service = service_fn(move |request: Request<Incoming>| {
                let (report, answer) = (report.clone(), answer.clone());
                async move {
                    let (parts, body) = request.into_parts();
                    let path = parts.uri.path().to_string();
                    let reply = answer(&path);
                    let body = body.collect().await?.to_bytes();
                    let _ = report.send(Seen {
                        path,
                        headers: parts.headers,
                        body,
                    });
                    if reply.status() == CRASHES {
                        return Err(io::Error::other("crashed").into());
                    }
                    Ok::<_, BoxError>(reply)
                }
            });
            tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), service));
        }
    });
    (port, seen)
}

/// Answers for the owner without opening anything.
#[derive(Default)]
pub(crate) struct FakeNative {
    folder: Option<PathBuf>,
    picks: AtomicUsize,
    /// Why the app can't do what the server approved.
    fault: Option<ActionError>,
    actions: Mutex<Vec<Action>>,
    requests: Mutex<Vec<WindowRequest>>,
}

impl FakeNative {
    pub(crate) fn none() -> Arc<Self> {
        Arc::default()
    }

    fn choosing(folder: &str) -> Arc<Self> {
        Arc::new(Self {
            folder: Some(folder.into()),
            ..Self::default()
        })
    }

    fn failing(fault: ActionError) -> Arc<Self> {
        Arc::new(Self {
            fault: Some(fault),
            ..Self::default()
        })
    }

    fn actions(&self) -> Vec<Action> {
        self.actions.lock().unwrap().clone()
    }

    /// How often the folder picker opened.
    fn picks(&self) -> usize {
        self.picks.load(Ordering::Relaxed)
    }
}

impl Native for FakeNative {
    fn pick_folder(&self) -> Option<PathBuf> {
        // The real picker blocks its thread. This panics on one that serves requests.
        Handle::current().block_on(async {});
        self.picks.fetch_add(1, Ordering::Relaxed);
        self.folder.clone()
    }

    fn act(&self, action: Action) -> Result<Reply, ActionError> {
        // Neither may this run on a thread that serves requests.
        Handle::current().block_on(async {});
        self.actions.lock().unwrap().push(action);
        self.fault.map_or(Ok(Reply::Done {}), Err)
    }

    fn window(&self, request: WindowRequest) -> Result<Reply, ActionError> {
        Handle::current().block_on(async {});
        self.requests.lock().unwrap().push(request);
        self.fault.map_or(Ok(Reply::Zoomed { percent: 110 }), Err)
    }
}

/// A proxy without a server, on a port that no other test asks for. `NativeProxy::start` prefers
/// the app's own port, so tests that run together would compete for it.
async fn start_proxy(native: Arc<FakeNative>) -> NativeProxy {
    NativeProxy::start_with_preferred_port(None, None, native)
        .await
        .unwrap()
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

/// The app sends the window to the portal, and macOS 26 leaves out strict cookies then. Before that,
/// macOS took a cookie for a secure one if it said anything about that, and the portal has no TLS.
#[tokio::test]
async fn the_window_sends_the_proof_to_the_first_page() {
    let mut proxy = start_proxy(Arc::default()).await;
    let proof = proxy.proof_cookie();
    assert_eq!(proof.same_site(), Some(cookie::SameSite::Lax));
    assert_eq!(proof.secure(), None);
    assert_eq!(proof.http_only(), Some(true));
    proxy.stop().await;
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
        strip_secure("session=abc; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax"),
        "session=abc; Max-Age=34560000; Path=/; HttpOnly; SameSite=Lax"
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
    let proxy = start_proxy(FakeNative::none()).await;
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
    let proxy = start_proxy(native).await;
    proxy.attach(port, Zeroizing::new("ab".repeat(32)));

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
        let proxy = start_proxy(native).await;
        proxy.attach(port, Zeroizing::new("ab".repeat(32)));

        assert!(post(&proxy, PICK_ROUTE, "{}").await.starts_with(expected));
        assert_eq!(seen.recv().await.unwrap().path, PICK_ROUTE);
        assert!(seen.try_recv().is_err());
    }
}

#[tokio::test]
async fn without_a_server_the_folder_picker_stays_closed() {
    let native = FakeNative::choosing("/work/repo");
    let proxy = start_proxy(native.clone()).await;

    let refused = post(&proxy, PICK_ROUTE, "{}").await;
    assert!(refused.starts_with("HTTP/1.1 503"), "{refused}");
    assert_eq!(native.picks(), 0);
}

#[tokio::test]
async fn a_request_stays_with_the_server_it_started_with() {
    let (first, mut seen) = fake_server(|path| match path {
        PICK_ROUTE => StatusCode::NO_CONTENT,
        _ => StatusCode::OK,
    })
    .await;
    let (second, mut seen_by_second) = fake_server(|_| StatusCode::OK).await;
    let native = FakeNative::choosing("/work/repo");
    let proxy = start_proxy(native.clone()).await;
    proxy.attach(first, Zeroizing::new("ab".repeat(32)));

    // The owner can take minutes to choose a folder, and the server can restart meanwhile.
    let (answer, ()) = tokio::join!(post(&proxy, PICK_ROUTE, "{}"), async {
        assert_eq!(seen.recv().await.unwrap().path, PICK_ROUTE);
        assert_eq!(native.picks(), 0);
        proxy.attach(second, Zeroizing::new("cd".repeat(32)));
    });

    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    let selected = seen.try_recv().unwrap();
    assert_eq!(selected.path, "/api/connectors/local/selected");
    assert_eq!(selected.headers[CHANNEL_HEADER], "ab".repeat(32));

    get(&proxy, "/api/build").await;
    let next = seen_by_second.try_recv().unwrap();
    assert_eq!(next.path, "/api/build");
    assert_eq!(next.headers[CHANNEL_HEADER], "cd".repeat(32));
}

#[tokio::test]
async fn a_request_under_way_fails_with_its_server() {
    let server = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let proxy = start_proxy(FakeNative::none()).await;
    let port = server.local_addr().unwrap().port();
    proxy.attach(port, Zeroizing::new("ab".repeat(32)));

    let (answer, ()) = tokio::join!(get(&proxy, "/api/me"), async {
        let (mut request, _) = server.accept().await.unwrap();
        request.read_u8().await.unwrap();
        proxy.detach();
        // The server stops, and its connections with it.
        drop((request, server));
    });
    assert_unavailable(&answer, 502);
}

#[tokio::test]
async fn a_page_that_loses_its_server_comes_back_as_it_does_without_one() {
    let proxy = start_proxy(FakeNative::none()).await;
    let without_a_server = load(&proxy, "/runs/3f?tab=plan").await;
    let (crashing, mut seen) = fake_server(|_| CRASHES).await;
    for port in [crashing, silent_port()] {
        proxy.attach(port, Zeroizing::new("ab".repeat(32)));
        let page = load(&proxy, "/runs/3f?tab=plan").await;
        assert_eq!(undated(&page), undated(&without_a_server));
    }
    assert_eq!(seen.try_recv().unwrap().path, "/runs/3f");
}

#[tokio::test]
async fn other_requests_that_lose_their_server_get_an_error_the_portal_can_read() {
    let proxy = start_proxy(FakeNative::none()).await;
    let (crashing, _) = fake_server(|_| CRASHES).await;
    for port in [crashing, silent_port()] {
        proxy.attach(port, Zeroizing::new("ab".repeat(32)));
        assert_unavailable(&get(&proxy, "/api/me").await, 502);
    }
}

#[tokio::test]
async fn a_chosen_folder_that_loses_its_server_gets_the_same_error() {
    let (port, mut seen) = fake_server(|path| match path {
        PICK_ROUTE => StatusCode::NO_CONTENT,
        _ => CRASHES,
    })
    .await;
    let proxy = start_proxy(FakeNative::choosing("/work/repo")).await;
    proxy.attach(port, Zeroizing::new("ab".repeat(32)));

    assert_unavailable(&post(&proxy, PICK_ROUTE, "{}").await, 502);
    assert_eq!(seen.try_recv().unwrap().path, PICK_ROUTE);
    let selected = seen.try_recv().unwrap();
    assert_eq!(selected.path, "/api/connectors/local/selected");
}

const REVEAL_ROUTE: &str = "/api/desktop/reveal";
const REVEAL: &str =
    r#"{"v":1,"type":"reveal","data":{"target":"workspace","path":"/work/secret"}}"#;

/// What the page gets when the server gives this answer, and the actions that the app performed.
async fn answered(
    native: Arc<FakeNative>,
    path: &str,
    status: StatusCode,
    marked: bool,
    body: &str,
) -> (String, Vec<Action>) {
    let body = Bytes::from(body.to_owned());
    let (port, _) = serve(move |_| {
        let mut answer = Response::new(Full::new(body.clone()));
        *answer.status_mut() = status;
        if marked {
            let headers = answer.headers_mut();
            headers.insert(ACTION_HEADER, HeaderValue::from_static("1"));
        }
        answer
    })
    .await;
    let proxy = start_proxy(native.clone()).await;
    proxy.attach(port, Zeroizing::new("ab".repeat(32)));
    let page = post(&proxy, path, r#"{"target":"workspace","runId":"r1"}"#).await;
    (page, native.actions())
}

#[tokio::test]
async fn an_approved_action_is_performed_and_never_reaches_the_page() {
    let (page, actions) = answered(
        FakeNative::none(),
        REVEAL_ROUTE,
        StatusCode::OK,
        true,
        REVEAL,
    )
    .await;
    let (head, body) = page.split_once("\r\n\r\n").unwrap();
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert!(head.contains("content-type: application/json; charset=utf-8"));
    assert!(head.contains("cache-control: no-store"));
    assert!(!head.contains(ACTION_HEADER));
    assert_eq!(body, r#"{"v":1,"type":"done","data":{}}"#);
    let path = "/work/secret".into();
    assert_eq!(actions, [Action::Reveal(Reveal::Workspace { path })]);
    assert!(CONTRACT.contains(&format!("DESKTOP_ACTION_HEADER = '{ACTION_HEADER}'")));
}

#[tokio::test]
async fn the_page_never_sees_what_the_server_approved() {
    for (path, status) in [
        (REVEAL_ROUTE, StatusCode::FORBIDDEN),
        // Nothing else on the server can approve an action.
        ("/api/build", StatusCode::OK),
        // The server reads this as the first one.
        ("/api/%64esktop/reveal", StatusCode::OK),
    ] {
        let (page, actions) = answered(FakeNative::none(), path, status, true, REVEAL).await;
        assert_problem(&page, 502, "Internal server error", "INTERNAL_ERROR");
        assert!(!page.contains("secret"), "{page}");
        assert!(actions.is_empty());
    }
}

#[tokio::test]
async fn an_answer_that_is_not_for_the_app_goes_to_the_page() {
    for status in [StatusCode::OK, StatusCode::FORBIDDEN] {
        let native = FakeNative::none();
        let (page, actions) = answered(native, REVEAL_ROUTE, status, false, REVEAL).await;
        let expected = format!("HTTP/1.1 {}", status.as_u16());
        assert!(
            page.starts_with(&expected) && page.ends_with(REVEAL),
            "{page}"
        );
        assert!(actions.is_empty());
    }
}

#[tokio::test]
async fn an_action_that_the_app_cannot_read_is_an_error() {
    let too_long = format!("{REVEAL}{}", " ".repeat(MAX_ACTION_BYTES));
    for action in [
        "not JSON",
        r#"{"v":2,"type":"reveal","data":{"target":"data"}}"#,
        r#"{"v":1,"type":"format","data":{}}"#,
        &too_long,
    ] {
        let (page, actions) = answered(
            FakeNative::none(),
            REVEAL_ROUTE,
            StatusCode::OK,
            true,
            action,
        )
        .await;
        assert_problem(&page, 502, "Internal server error", "INTERNAL_ERROR");
        assert!(actions.is_empty());
    }
}

#[tokio::test]
async fn an_action_that_fails_gets_an_error_like_the_servers_own() {
    for (fault, status, title, code) in [
        (ActionError::NotFound, 404, "Not found", "NOT_FOUND"),
        (
            ActionError::Failed,
            500,
            "Internal server error",
            "INTERNAL_ERROR",
        ),
    ] {
        let native = FakeNative::failing(fault);
        let (page, _) = answered(native, REVEAL_ROUTE, StatusCode::OK, true, REVEAL).await;
        assert_problem(&page, status, title, code);
        assert!(SERVER_CONSTANTS.contains(&format!("{code}: [{status}, '{title}']")));
    }
}

const ZOOM: &str = r#"{"v":1,"type":"zoom","data":{"step":"in"}}"#;

#[tokio::test]
async fn the_window_does_what_its_page_asks_without_a_server() {
    let native = FakeNative::none();
    let proxy = start_proxy(native.clone()).await;
    let answer = post(&proxy, WINDOW_ROUTE, ZOOM).await;
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.contains("cache-control: no-store"), "{answer}");
    let zoomed = r#"{"v":1,"type":"zoomed","data":{"percent":110}}"#;
    assert!(answer.ends_with(zoomed), "{answer}");
    let quit = r#"{"v":1,"type":"quit","data":{}}"#;
    post(&proxy, WINDOW_ROUTE, quit).await;
    let zoom = WindowRequest::Zoom { step: ZoomStep::In };
    let requests = native.requests.lock().unwrap();
    assert_eq!(*requests, [zoom, WindowRequest::Quit {}]);
}

#[tokio::test]
async fn the_window_ignores_everyone_and_everything_else() {
    let native = FakeNative::none();
    let proxy = start_proxy(native.clone()).await;
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let elsewhere = format!(
        "Cookie: {PROOF_COOKIE}={}\r\nOrigin: http://127.0.0.1:9\r\n",
        proxy.proof.as_str()
    );
    for headers in ["", &elsewhere] {
        let refused = send(authority, "POST", WINDOW_ROUTE, headers, ZOOM).await;
        assert!(refused.starts_with("HTTP/1.1 404"), "{refused}");
    }
    let read = get(&proxy, WINDOW_ROUTE).await;
    assert!(read.starts_with("HTTP/1.1 405"), "{read}");
    let long = format!("{ZOOM}{}", " ".repeat(4096));
    for (body, expected) in [
        ("{}", "HTTP/1.1 400"),
        (r#"{"v":1,"type":"minimize","data":{}}"#, "HTTP/1.1 400"),
        (&long, "HTTP/1.1 413"),
    ] {
        let refused = post(&proxy, WINDOW_ROUTE, body).await;
        assert!(refused.starts_with(expected), "{refused}");
    }
    assert!(native.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_window_request_that_fails_gets_an_error_like_the_servers_own() {
    let proxy = start_proxy(FakeNative::failing(ActionError::Failed)).await;
    let answer = post(&proxy, WINDOW_ROUTE, ZOOM).await;
    assert_problem(&answer, 500, "Internal server error", "INTERNAL_ERROR");
}

/// A port that nobody listens on. The socket stays open, so that no other test gets it.
fn silent_port() -> u16 {
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let port = socket.local_addr().unwrap().port();
    // macOS refuses nothing on a port that is only taken, and a caller would wait for over a minute.
    if cfg!(not(target_os = "macos")) {
        std::mem::forget(socket);
    }
    port
}

#[tokio::test]
async fn binds_preferred_port_for_stable_origin_and_falls_back_when_occupied() {
    let preferred_port = free_port();

    let mut primary =
        NativeProxy::start_with_preferred_port(Some(preferred_port), None, FakeNative::none())
            .await
            .unwrap();
    assert_eq!(
        primary.origin(),
        format!("http://127.0.0.1:{preferred_port}")
    );

    let mut fallback =
        NativeProxy::start_with_preferred_port(Some(preferred_port), None, FakeNative::none())
            .await
            .unwrap();
    assert_ne!(fallback.origin(), primary.origin());
    assert!(fallback.origin().starts_with("http://127.0.0.1:"));

    fallback.stop().await;
    primary.stop().await;
}

/// A port that's still free when this test takes it. A test that asks for any port gets a higher
/// one from the system.
fn free_port() -> u16 {
    // Test runs side by side start at different ports.
    let first = 20_000 + (std::process::id() % 5_000) as u16;
    (first..DEFAULT_PROXY_PORT)
        .find(|port| std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok())
        .unwrap()
}

#[tokio::test]
async fn persists_desktop_storage_through_proved_proxy_requests_across_ports() {
    let dir = temp_dir("across-ports");
    let storage = Arc::new(DesktopStorage::open(&dir).unwrap());
    let mut first = NativeProxy::start_with_preferred_port(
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

#[tokio::test]
async fn saves_desktop_storage_while_there_is_no_server() {
    let dir = temp_dir("no-server");
    let storage = Arc::new(DesktopStorage::open(&dir).unwrap());
    let (port, mut seen) = fake_server(|_| StatusCode::OK).await;
    let proxy = NativeProxy::start_with_preferred_port(
        None,
        Some(Arc::clone(&storage)),
        FakeNative::none(),
    )
    .await
    .unwrap();
    proxy.attach(port, Zeroizing::new("ab".repeat(32)));
    proxy.detach();

    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let body = r#"{"factory.shortcuts":"off"}"#;
    let saved = put_storage(authority, &proof(&proxy), body).await;
    assert!(saved.starts_with("HTTP/1.1 204"), "{saved}");
    assert_eq!(storage.snapshot_json().unwrap(), body);
    assert!(seen.try_recv().is_err());
    std::fs::remove_dir_all(dir).unwrap();
}

pub(crate) fn temp_dir(name: &str) -> PathBuf {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "software-factory-proxy-storage-{name}-{}-{unique}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn put_storage(authority: &str, extra: &str, body: &str) -> String {
    send(authority, "PUT", STORAGE_ROUTE, extra, body).await
}

#[tokio::test]
async fn requests_with_untrusted_proxy_origin_are_rejected() {
    let (upstream_port, _) = fake_server(|_| StatusCode::OK).await;
    let mut proxy = start_proxy(FakeNative::none()).await;
    proxy.attach(upstream_port, Zeroizing::new("ab".repeat(32)));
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
    let mut proxy = start_proxy(FakeNative::none()).await;
    proxy.attach(upstream_port, Zeroizing::new("ab".repeat(32)));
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
    assert!(allowed.ends_with(&format!("\r\n\r\n{ANSWER}")));

    let Seen { headers, .. } = seen.recv().await.unwrap();
    assert_eq!(headers[ORIGIN], DESKTOP_ORIGIN);
    assert_eq!(headers.get_all(ORIGIN).iter().count(), 1);
    assert_eq!(headers[HOST], format!("127.0.0.1:{upstream_port}"));
    assert_eq!(headers[CHANNEL_HEADER], "ab".repeat(32));
    assert_eq!(headers.get_all(CHANNEL_HEADER).iter().count(), 1);
    assert!(headers.get(CONNECTION).is_none());
    assert_eq!(headers[COOKIE], "session=opaque");
    assert!(seen.try_recv().is_err());

    // The listener belongs to this task, so the port closes when the task ends. Connecting to it
    // proves nothing, because another test can have been given the port by then.
    let listening = proxy.task.as_ref().unwrap().abort_handle();
    proxy.stop().await;
    assert!(listening.is_finished());
}

#[tokio::test]
async fn keeps_its_address_while_servers_come_and_go() {
    let (first, _) = fake_server(|_| StatusCode::OK).await;
    let (second, mut seen) = fake_server(|_| StatusCode::OK).await;
    let proxy = NativeProxy::start_with_preferred_port(None, None, FakeNative::none())
        .await
        .unwrap();
    let origin = proxy.origin().to_string();

    assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 503"));
    proxy.attach(first, Zeroizing::new("ab".repeat(32)));
    assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 200"));
    proxy.detach();
    assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 503"));
    proxy.attach(second, Zeroizing::new("cd".repeat(32)));
    assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 200"));

    assert_eq!(
        seen.recv().await.unwrap().headers[CHANNEL_HEADER],
        "cd".repeat(32).as_str()
    );
    assert_eq!(proxy.origin(), origin);
}

#[tokio::test]
async fn a_page_loaded_without_a_server_tries_again_until_there_is_one() {
    let proxy = start_proxy(FakeNative::none()).await;
    let page = load(&proxy, "/runs/3f?tab=plan").await;
    assert!(page.starts_with("HTTP/1.1 503"), "{page}");
    assert!(page.contains("content-type: text/html; charset=utf-8\r\n"));
    assert!(page.contains("cache-control: no-store\r\n"));
    assert!(page.contains("Software Factory is starting again."));
    // A refresh without an address does nothing in Chromium if the page's own has a fragment.
    let again = format!("refresh: 1; url={}/runs/3f?tab=plan\r\n", proxy.origin());
    assert!(page.contains(&again), "{page}");
    assert!(proxy.has_stand_in());

    let (port, _) = fake_server(|_| StatusCode::OK).await;
    proxy.attach(port, Zeroizing::new("ab".repeat(32)));
    // That one doesn't come into the window.
    get(&proxy, "/api/me").await;
    assert!(proxy.has_stand_in());
    let portal = load(&proxy, "/runs/3f?tab=plan").await;
    assert!(portal.starts_with("HTTP/1.1 200"), "{portal}");
    assert!(portal.ends_with(ANSWER));
    assert!(!proxy.has_stand_in());
}

#[tokio::test]
async fn without_a_server_other_requests_get_an_error_like_the_servers_own() {
    let proxy = start_proxy(FakeNative::none()).await;
    assert_unavailable(&get(&proxy, "/api/me").await, 503);
    assert!(SERVER_CONSTANTS.contains("TEMPORARILY_UNAVAILABLE: [503, 'Temporarily unavailable']"));
}

fn assert_unavailable(answer: &str, status: u16) {
    assert_problem(
        answer,
        status,
        "Temporarily unavailable",
        "TEMPORARILY_UNAVAILABLE",
    );
}

fn assert_problem(answer: &str, status: u16, title: &str, code: &str) {
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    assert!(head.starts_with(&format!("HTTP/1.1 {status}")), "{head}");
    assert!(
        head.contains("content-type: application/problem+json; charset=utf-8"),
        "{answer}"
    );
    assert!(head.contains("cache-control: no-store"));
    assert!(!head.contains("refresh"));

    let problem: Value = serde_json::from_str(body).unwrap();
    assert_eq!(
        problem,
        json!({
            "type": "about:blank",
            "title": title,
            "status": status,
            "code": code,
            "requestId": "desktop",
        })
    );
}

/// An answer without the time it was sent, which can differ between two that are the same.
fn undated(answer: &str) -> String {
    let lines = answer.lines().filter(|line| !line.starts_with("date: "));
    lines.collect::<Vec<_>>().join("\n")
}

#[tokio::test]
async fn checks_the_window_before_it_says_that_there_is_no_server() {
    let proxy = start_proxy(FakeNative::none()).await;
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let proved = proof(&proxy);
    let other_origin = proved.replace(proxy.origin(), "https://attacker.example");
    for (host, headers) in [
        (authority, ""),
        (authority, &other_origin),
        ("attacker.example", &proved),
    ] {
        for accept in [PAGE, "*/*"] {
            let refused = exchange(
                authority,
                &format!(
                    "GET /overview HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nAccept: {accept}\r\n{headers}\r\n"
                ),
            )
            .await;
            assert!(
                refused.starts_with("HTTP/1.1 404"),
                "{host} {headers}{refused}"
            );
        }
    }
}

#[test]
fn tells_a_page_load_from_other_requests_as_the_server_does() {
    // The cases of `navigation.test.ts`, beside the function that this follows.
    let html = "text/html";
    for (method, path, accept, mode, is_page) in [
        ("GET", "/", PAGE, "navigate", true),
        (
            "GET",
            "/overview?tab=1",
            "text/plain, text/html;q=0.9",
            "navigate",
            true,
        ),
        ("HEAD", "/runs/run.1", html, "", true),
        ("GET", "/issues/brainstorming/board.1", html, "", true),
        (
            "GET",
            "/issues/brainstorming/board.1/missing.js",
            html,
            "",
            false,
        ),
        ("POST", "/overview", html, "", false),
        ("GET", "/overview", html, "cors", false),
        ("GET", "/overview", "application/json", "", false),
        ("GET", "/overview", "text/html; q=0", "", false),
        ("GET", "/overview", "", "", false),
        ("GET", "/api/me", html, "", false),
        ("GET", "/API/me", html, "", false),
        ("GET", "/auth/github/callback", html, "", false),
        ("GET", "/healthz", html, "", false),
        ("GET", "/assets/index.js", html, "", false),
        ("GET", "/robots.txt", html, "", false),
    ] {
        let mut request = Request::builder().method(method).uri(path);
        for (name, value) in [("accept", accept), ("sec-fetch-mode", mode)] {
            if !value.is_empty() {
                request = request.header(name, value);
            }
        }
        let request = request.body(()).unwrap();
        assert_eq!(
            is_page_navigation(&request),
            is_page,
            "{method} {path} {accept} {mode}"
        );
    }

    let reserved = RESERVED_SEGMENTS.map(|segment| format!("'{segment}'"));
    assert!(SERVER_CONSTANTS.contains(&format!(
        "PORTAL_RESERVED_SEGMENTS = [{}]",
        reserved.join(", ")
    )));
}

/// Loads a page as the window does, with its proof.
async fn load(proxy: &NativeProxy, path: &str) -> String {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let headers = format!(
        "{}Accept: {PAGE}\r\nSec-Fetch-Mode: navigate\r\n",
        proof(proxy)
    );
    send(authority, "GET", path, &headers, "").await
}

/// Reads as the portal's page does, with the window's proof.
async fn get(proxy: &NativeProxy, path: &str) -> String {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    send(authority, "GET", path, &proof(proxy), "").await
}

/// Posts JSON as the portal's page does, with the window's proof.
async fn post(proxy: &NativeProxy, path: &str, body: &str) -> String {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    send(authority, "POST", path, &proof(proxy), body).await
}

/// The headers that show a request comes from the window's own page.
fn proof(proxy: &NativeProxy) -> String {
    format!(
        "Cookie: {PROOF_COOKIE}={}\r\nOrigin: {}\r\n",
        proxy.proof.as_str(),
        proxy.origin()
    )
}

pub(crate) async fn send(
    authority: &str,
    method: &str,
    path: &str,
    extra: &str,
    body: &str,
) -> String {
    let payload = format!(
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}\r\n{body}",
        body.len()
    );
    exchange(authority, &payload).await
}

async fn exchange(authority: &str, payload: &str) -> String {
    let mut stream = TcpStream::connect(authority).await.unwrap();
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
