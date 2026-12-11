use serde_json::json;
use tokio::io::BufReader;
use zeroize::Zeroizing;

use super::{
    ERR_METHOD_NOT_FOUND, HeartbeatParams, HeartbeatResult, HelloParams, JsonRpcErrorObject,
    JsonRpcId, JsonRpcMessage, MAX_FRAME_BYTES, METHOD_HEARTBEAT, METHOD_HELLO, METHOD_PAIR_CLAIM,
    METHOD_PAIRING_UPDATED, METHOD_RUNNER_UNPAIR, METHOD_RUNNER_UNPAIRED, PROTOCOL_VERSION,
    PairClaimParams, PairClaimResult, PairingUpdatedParams, ProtocolError, UnpairParams,
    WelcomeResult, host_arch, host_platform, read_frame, write_frame,
};
use crate::pairing::PairingState;

#[tokio::test]
async fn frame_round_trip_and_rejects_over_1_mib_frame() {
    let messages = vec![
        JsonRpcMessage::request(
            1u64,
            METHOD_HELLO,
            &HelloParams {
                runner_id: "runner-1".to_owned(),
                runner_name: "workstation".to_owned(),
                version: "0.1.0".to_owned(),
                platform: host_platform().to_owned(),
                arch: host_arch().to_owned(),
                protocol_versions: vec![PROTOCOL_VERSION],
                capacity: 4,
            },
        )
        .unwrap(),
        JsonRpcMessage::response(
            1u64,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 30,
                runner_id: None,
            },
        )
        .unwrap(),
        JsonRpcMessage::notification(
            METHOD_PAIRING_UPDATED,
            &PairingUpdatedParams {
                state: PairingState::NeedsCopilot,
            },
        )
        .unwrap(),
        JsonRpcMessage::error(
            Some(JsonRpcId::Number(2)),
            ERR_METHOD_NOT_FOUND,
            "Method not found",
            None,
        ),
    ];

    let mut wire = Vec::new();
    for msg in &messages {
        write_frame(&mut wire, msg).await.unwrap();
    }

    let mut reader = BufReader::new(wire.as_slice());
    for expected in &messages {
        let decoded = read_frame(&mut reader)
            .await
            .unwrap()
            .expect("expected frame");
        assert_eq!(&decoded, expected);
    }
    assert_eq!(read_frame(&mut reader).await.unwrap(), None);

    // Reject oversized frame on write (> 1 MiB).
    let oversized_msg = JsonRpcMessage::Notification {
        method: METHOD_RUNNER_UNPAIRED.to_owned(),
        params: json!({ "padding": "x".repeat(MAX_FRAME_BYTES) }),
    };
    let mut sink = Vec::new();
    assert!(matches!(
        write_frame(&mut sink, &oversized_msg).await,
        Err(ProtocolError::FrameTooLarge {
            max: MAX_FRAME_BYTES
        })
    ));

    // Reject oversized frame on read (with and without trailing newline).
    let mut oversized_wire = vec![b'a'; MAX_FRAME_BYTES + 1];
    let mut reader_no_nl = BufReader::new(oversized_wire.as_slice());
    assert!(matches!(
        read_frame(&mut reader_no_nl).await,
        Err(ProtocolError::FrameTooLarge {
            max: MAX_FRAME_BYTES
        })
    ));

    oversized_wire.push(b'\n');
    let mut reader_with_nl = BufReader::new(oversized_wire.as_slice());
    assert!(matches!(
        read_frame(&mut reader_with_nl).await,
        Err(ProtocolError::FrameTooLarge {
            max: MAX_FRAME_BYTES
        })
    ));
}

#[test]
fn host_platform_and_arch_match_canonical_values() {
    assert!(
        ["windows", "macos", "linux"].contains(&host_platform()),
        "unexpected platform: {}",
        host_platform()
    );
    assert!(
        ["x64", "arm64"].contains(&host_arch()),
        "unexpected arch: {}",
        host_arch()
    );
}

#[test]
fn parses_request_response_error_and_notification_envelopes() {
    let request: JsonRpcMessage = serde_json::from_str(
        r#"{"jsonrpc":"2.0","id":7,"method":"heartbeat","params":{"capacity":2,"path":"direct"}}"#,
    )
    .unwrap();
    assert_eq!(
        request,
        JsonRpcMessage::Request {
            id: JsonRpcId::Number(7),
            method: METHOD_HEARTBEAT.to_owned(),
            params: json!({ "capacity": 2, "path": "direct" }),
        }
    );

    let response: JsonRpcMessage = serde_json::from_str(
        r#"{"jsonrpc":"2.0","id":"req-1","result":{"pairingState":"paired"}}"#,
    )
    .unwrap();
    assert_eq!(
        response,
        JsonRpcMessage::Response {
            id: JsonRpcId::String("req-1".to_owned()),
            result: json!({ "pairingState": "paired" }),
        }
    );

    // Explicit `"result": null` must parse as Response, not fail.
    let null_response: JsonRpcMessage =
        serde_json::from_str(r#"{"jsonrpc":"2.0","id":9,"result":null}"#).unwrap();
    assert_eq!(
        null_response,
        JsonRpcMessage::Response {
            id: JsonRpcId::Number(9),
            result: serde_json::Value::Null,
        }
    );

    let error: JsonRpcMessage = serde_json::from_str(
        r#"{"jsonrpc":"2.0","id":7,"error":{"code":-32001,"message":"INVALID_SECRET","data":{"reason":"expired"}}}"#,
    )
    .unwrap();
    assert_eq!(
        error,
        JsonRpcMessage::Error {
            id: Some(JsonRpcId::Number(7)),
            error: JsonRpcErrorObject {
                code: -32001,
                message: "INVALID_SECRET".to_owned(),
                data: Some(json!({ "reason": "expired" })),
            },
        }
    );

    let notification: JsonRpcMessage =
        serde_json::from_str(r#"{"jsonrpc":"2.0","method":"runner.unpaired"}"#).unwrap();
    assert_eq!(
        notification,
        JsonRpcMessage::Notification {
            method: METHOD_RUNNER_UNPAIRED.to_owned(),
            params: serde_json::Value::Null,
        }
    );

    // Reject wrong JSON-RPC version and ambiguous messages.
    for invalid in [
        r#"{"jsonrpc":"1.0","id":1,"method":"hello"}"#,
        r#"{"jsonrpc":"2.0","id":1}"#,
        r#"{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"both"}}"#,
        r#"{"jsonrpc":"2.0","id":null,"method":"hello"}"#,
    ] {
        assert!(
            serde_json::from_str::<JsonRpcMessage>(invalid).is_err(),
            "expected error for {invalid}"
        );
    }
}

#[test]
fn typed_payloads_round_trip_and_redact_pair_claim_secret() {
    const CANARY: &str = "CANARY-PAIR-CLAIM-SECRET";
    let claim = PairClaimParams {
        secret: Zeroizing::new(CANARY.to_owned()),
        runner_name: "box-1".to_owned(),
        platform: host_platform().to_owned(),
        arch: host_arch().to_owned(),
        version: "0.1.0".to_owned(),
        protocol_versions: vec![PROTOCOL_VERSION],
    };

    let debug = format!("{claim:?}");
    assert!(!debug.contains(CANARY), "Debug leaked secret: {debug}");
    assert!(debug.contains("<redacted>"));

    let claim_msg = JsonRpcMessage::request(1u64, METHOD_PAIR_CLAIM, &claim).unwrap();
    let msg_debug = format!("{claim_msg:?}");
    assert!(
        !msg_debug.contains(CANARY),
        "JsonRpcMessage Debug leaked pair.claim secret: {msg_debug}"
    );
    assert!(msg_debug.contains("<redacted>"));

    let claim_notif = JsonRpcMessage::notification(METHOD_PAIR_CLAIM, &claim).unwrap();
    let notif_debug = format!("{claim_notif:?}");
    assert!(
        !notif_debug.contains(CANARY),
        "JsonRpcMessage Notification Debug leaked pair.claim secret: {notif_debug}"
    );
    assert!(notif_debug.contains("<redacted>"));

    let claim_json = serde_json::to_value(&claim_msg).unwrap();
    assert_eq!(claim_json["params"]["runnerName"], "box-1");
    assert_eq!(claim_json["params"]["protocolVersions"], json!([1]));
    let decoded_claim: PairClaimParams =
        serde_json::from_value(claim_json["params"].clone()).unwrap();
    assert_eq!(decoded_claim, claim);

    let claim_result = PairClaimResult {
        instance_name: "My Factory".to_owned(),
        runner_id: "runner-42".to_owned(),
        state: PairingState::NeedsCopilot,
    };
    let claim_result_json = serde_json::to_value(&claim_result).unwrap();
    assert_eq!(claim_result_json["instanceName"], "My Factory");
    assert_eq!(claim_result_json["runnerId"], "runner-42");
    assert_eq!(claim_result_json["state"], "needs_copilot");
    assert_eq!(
        serde_json::from_value::<PairClaimResult>(claim_result_json).unwrap(),
        claim_result
    );

    let hb = HeartbeatParams {
        capacity: 3,
        path: Some("relay".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<HeartbeatParams>(serde_json::to_value(&hb).unwrap()).unwrap(),
        hb
    );

    let hb_res: HeartbeatResult = serde_json::from_str("{}").unwrap();
    assert_eq!(hb_res.pairing_state, None);

    let unpair = UnpairParams {
        runner_id: "runner-42".to_owned(),
    };
    let unpair_msg = JsonRpcMessage::request(2u64, METHOD_RUNNER_UNPAIR, &unpair).unwrap();
    let unpair_val = serde_json::to_value(&unpair_msg).unwrap();
    assert_eq!(unpair_val["params"]["runnerId"], "runner-42");
    assert_eq!(
        serde_json::from_value::<UnpairParams>(unpair_val["params"].clone()).unwrap(),
        unpair
    );
}
