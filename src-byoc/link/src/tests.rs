use std::{
    net::{Ipv4Addr, SocketAddr},
    time::Duration,
};

use tokio::time::timeout;

use super::{
    AcceptDecision, LinkAddr, LinkEndpoint, LinkError, PathKind, RelayChoice, backoff,
    generate_secret, public_id_from_secret, validate_endpoint_id, validate_relay_url,
};

/// Binds without a relay, and on loopback only, so that Windows Firewall never prompts.
async fn loopback_endpoint() -> LinkEndpoint {
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    LinkEndpoint::bind_on(generate_secret(), RelayChoice::None, true, Some(loopback))
        .await
        .expect("binds to loopback")
}

/// Fails the test instead of hanging it.
async fn within<T>(future: impl Future<Output = T>) -> T {
    timeout(Duration::from_secs(10), future)
        .await
        .expect("finishes within 10 seconds")
}

#[test]
fn backoff_doubles_to_thirty_seconds() {
    assert_eq!(backoff(0), Duration::from_secs(1));
    assert_eq!(backoff(1), Duration::from_secs(2));
    assert_eq!(backoff(4), Duration::from_secs(16));
    assert_eq!(backoff(5), Duration::from_secs(30));
    assert_eq!(backoff(20), Duration::from_secs(30));
}

#[tokio::test]
async fn dials_by_key_on_loopback() {
    let gateway = loopback_endpoint().await;
    let runner = loopback_endpoint().await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (gateway_id, runner_id) = (gateway.id(), runner.id());

    let answering = tokio::spawn(async move {
        let connection = gateway.accept(&|_| true).await.unwrap();
        let (mut send, mut recv) = connection.accept_stream().await.unwrap();
        let request = recv.read_to_end(16).await.unwrap();
        let reply: &[u8] = if request == b"ping" { b"pong" } else { b"?" };
        send.write_all(reply).await.unwrap();
        send.finish().unwrap();
        (connection, gateway)
    });

    let connection = within(runner.dial(&gateway_addr)).await.unwrap();
    assert_eq!(connection.remote_id(), gateway_id);
    let (mut send, mut recv) = connection.open().await.unwrap();
    send.write_all(b"ping").await.unwrap();
    send.finish().unwrap();
    assert_eq!(within(recv.read_to_end(16)).await.unwrap(), b"pong");
    assert_eq!(connection.path(), Some(PathKind::Direct));

    let (accepted, gateway) = within(answering).await.unwrap();
    assert_eq!(accepted.remote_id(), runner_id);
    runner.close().await;
    gateway.close().await;
}

#[tokio::test]
async fn rejects_an_unlisted_key() {
    let gateway = loopback_endpoint().await;
    let runner = loopback_endpoint().await;
    let stranger = loopback_endpoint().await;
    let gateway_addr = gateway.addr().await.unwrap();
    let runner_id = runner.id();

    let listed_id = runner_id.clone();
    let accepting = tokio::spawn(async move {
        let accepted = gateway.accept(&|id| id == listed_id).await;
        (accepted, gateway)
    });

    // The handshake completes before the gateway checks the key, so the refusal arrives as the
    // connection's close.
    let refusal = timeout(Duration::from_secs(5), async {
        let connection = stranger.dial(&gateway_addr).await?;
        connection.accept_stream().await
    })
    .await
    .expect("the stranger hears back within 5 seconds");
    assert!(matches!(refusal, Err(LinkError::Refused)), "{refusal:?}");

    let connection = within(runner.dial(&gateway_addr)).await.unwrap();
    let (accepted, gateway) = within(accepting).await.unwrap();
    assert_eq!(accepted.unwrap().remote_id(), runner_id);
    assert_eq!(connection.remote_id(), gateway.id());
    stranger.close().await;
    runner.close().await;
    gateway.close().await;
}

#[test]
fn addr_round_trips_through_json() {
    let addr = LinkAddr {
        id: "ae58ff8833241ac82d6ff7611046ed67b5072d142c588d0063e942d9a75502b6".to_owned(),
        direct: vec![
            "192.168.1.20:7842".parse().unwrap(),
            "[2001:db8::7]:7842".parse().unwrap(),
        ],
        relay: Some("https://relay.example.com./".to_owned()),
    };

    let json = serde_json::to_string(&addr).unwrap();

    assert_eq!(serde_json::from_str::<LinkAddr>(&json).unwrap(), addr);
}

#[tokio::test]
async fn close_refused_and_close_graceful_send_distinct_codes() {
    let gateway = loopback_endpoint().await;
    let runner_refused = loopback_endpoint().await;
    let runner_graceful = loopback_endpoint().await;
    let gateway_addr = gateway.addr().await.unwrap();

    let server = tokio::spawn(async move {
        let conn1 = gateway.accept(&|_| true).await.unwrap();
        conn1.close_refused();

        let conn2 = gateway.accept(&|_| true).await.unwrap();
        conn2.close_graceful();

        gateway
    });

    let refused_err = within(async {
        let conn = runner_refused.dial(&gateway_addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(refused_err, Err(LinkError::Refused)),
        "expected LinkError::Refused, got {refused_err:?}"
    );

    let graceful_err = within(async {
        let conn = runner_graceful.dial(&gateway_addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(graceful_err, Err(LinkError::Connection(_))),
        "expected non-refused LinkError::Connection, got {graceful_err:?}"
    );

    let gateway = within(server).await.unwrap();
    runner_refused.close().await;
    runner_graceful.close().await;
    gateway.close().await;
}

#[tokio::test]
async fn accept_with_distinguishes_close_graceful_from_refuse() {
    let gateway = loopback_endpoint().await;
    let busy_peer = loopback_endpoint().await;
    let refused_peer = loopback_endpoint().await;
    let allowed_peer = loopback_endpoint().await;
    let gateway_addr = gateway.addr().await.unwrap();

    let busy_id = busy_peer.id();
    let refused_id = refused_peer.id();
    let allowed_id = allowed_peer.id();

    let busy_match = busy_id.clone();
    let refused_match = refused_id.clone();
    let accepting = tokio::spawn(async move {
        let accepted = gateway
            .accept_with(&|id| {
                if id == busy_match {
                    AcceptDecision::CloseGraceful
                } else if id == refused_match {
                    AcceptDecision::Refuse
                } else {
                    AcceptDecision::Allow
                }
            })
            .await;
        (accepted, gateway)
    });

    let busy_err = within(async {
        let conn = busy_peer.dial(&gateway_addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(busy_err, Err(LinkError::Connection(_))),
        "expected graceful LinkError::Connection for CloseGraceful, got {busy_err:?}"
    );

    let refused_err = within(async {
        let conn = refused_peer.dial(&gateway_addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(refused_err, Err(LinkError::Refused)),
        "expected LinkError::Refused for Refuse, got {refused_err:?}"
    );

    let allowed_conn = within(allowed_peer.dial(&gateway_addr)).await.unwrap();
    let (accepted, gateway) = within(accepting).await.unwrap();
    assert_eq!(accepted.unwrap().remote_id(), allowed_id);
    assert_eq!(allowed_conn.remote_id(), gateway.id());

    busy_peer.close().await;
    refused_peer.close().await;
    allowed_peer.close().await;
    gateway.close().await;
}

#[test]
fn public_id_from_secret_is_deterministic_and_valid_endpoint_id() {
    let secret = generate_secret();
    let first = public_id_from_secret(&secret);
    let second = public_id_from_secret(&secret);

    assert_eq!(first, second);
    assert!(validate_endpoint_id(&first).is_ok());

    let other = generate_secret();
    assert_ne!(first, public_id_from_secret(&other));
}

#[tokio::test]
async fn public_id_from_secret_matches_bound_endpoint_id() {
    let secret = generate_secret();
    let expected = public_id_from_secret(&secret);
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let endpoint = LinkEndpoint::bind_on(secret, RelayChoice::None, true, Some(loopback))
        .await
        .expect("binds to loopback");

    assert_eq!(endpoint.id(), expected);
    endpoint.close().await;
}

#[test]
fn validate_endpoint_id_rejects_malformed_ids() {
    for bad in ["", "not-an-id", "zzzz", "ae58ff88"] {
        let err = validate_endpoint_id(bad).unwrap_err();
        assert!(
            matches!(err, LinkError::InvalidId { .. }),
            "{bad:?}: {err:?}"
        );
    }
}

#[test]
fn validate_relay_url_accepts_https_and_rejects_malformed_urls() {
    assert!(validate_relay_url("https://relay.example.com").is_ok());
    assert!(validate_relay_url("https://relay.example.com./").is_ok());
    for bad in ["", "not a url", "://missing-scheme"] {
        let err = validate_relay_url(bad).unwrap_err();
        assert!(
            matches!(err, LinkError::InvalidRelayUrl { .. }),
            "{bad:?}: {err:?}"
        );
    }
}
