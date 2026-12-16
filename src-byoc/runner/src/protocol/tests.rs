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
                capabilities: None,
                engine_available: None,
                held_sessions: None,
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
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: None,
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
        running_sessions: None,
        parked_sessions: None,
        path: Some("relay".to_owned()),
        engine_available: None,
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

#[test]
fn session_rpc_payloads_round_trip_redact_tokens_reject_unknown_fields_and_encode_lease_errors() {
    use super::{
        BlobGetParams, BlobGetResult, CAPABILITY_MCP_SHIM_V1, CAPABILITY_SESSIONS_V1, CommitAuthor,
        ERR_LEASE_NOT_CURRENT, GatewayRelayUpdatedParams, GitChangedFile, GitPushedParams,
        HeldSessionSummary, LeaseNotCurrentDetail, LeaseNotCurrentErrorData, LeaseOfferParams,
        LeaseOfferResult, LeaseRevokeParams, LoadoutFileEntry, LoadoutGetParams, LoadoutGetResult,
        LoadoutManifest, LoadoutMcpToolEntry, MAX_BLOB_CHUNK_BYTES, METHOD_BLOB_GET,
        METHOD_GATEWAY_RELAY_UPDATED, METHOD_GIT_PUSHED, METHOD_LEASE_OFFER, METHOD_LEASE_REVOKE,
        METHOD_LOADOUT_GET, METHOD_QUESTION_ANSWER, METHOD_QUESTION_ASK, METHOD_SESSION_EVENTS,
        METHOD_SESSION_STATE, METHOD_TOKEN_GET, METHOD_TOKEN_ROTATED, METHOD_TOOL_CALL,
        METHOD_USAGE_REPORT, OkResult, QuestionAnswerParams, QuestionAskParams, ReadoptedSession,
        SessionEventItem, SessionEventsParams, SessionEventsResult, TokenGetParams, TokenGetResult,
        TokenKind, TokenPurpose, TokenRotatedKind, TokenRotatedParams, ToolCallOutcome,
        ToolCallParams, ToolCallResult, ToolCallResultBlob, UsageReportParams, UsageSource,
    };
    use factory_link::LinkAddr;

    assert_eq!(ERR_LEASE_NOT_CURRENT, -32010);
    assert_eq!(MAX_BLOB_CHUNK_BYTES, 256 * 1024);

    // -32010 LEASE_NOT_CURRENT error encoding for every detail variant
    for (detail, wire_detail) in [
        (LeaseNotCurrentDetail::Lapsed, "LAPSED"),
        (LeaseNotCurrentDetail::Revoked, "REVOKED"),
        (LeaseNotCurrentDetail::Moved, "MOVED"),
        (LeaseNotCurrentDetail::EpochStale, "EPOCH_STALE"),
    ] {
        let msg = JsonRpcMessage::lease_not_current_error(
            Some(JsonRpcId::Number(9)),
            detail,
            "Lease is no longer current",
        );
        let val = serde_json::to_value(&msg).unwrap();
        assert_eq!(val["error"]["code"], -32010);
        assert_eq!(val["error"]["data"]["code"], "LEASE_NOT_CURRENT");
        assert_eq!(val["error"]["data"]["detail"], wire_detail);
        let parsed_data: LeaseNotCurrentErrorData =
            serde_json::from_value(val["error"]["data"].clone()).unwrap();
        assert_eq!(parsed_data.detail, detail);
    }

    // Extended hello, welcome, heartbeat
    let gw_addr = LinkAddr {
        id: "ae58ff8833241ac82d6ff7611046ed67b5072d142c588d0063e942d9a75502b6".to_owned(),
        direct: vec!["127.0.0.1:41234".parse().unwrap()],
        relay: Some("https://relay.example.com".to_owned()),
    };
    let hello = HelloParams {
        runner_id: "runner-1".to_owned(),
        runner_name: "box-1".to_owned(),
        version: "0.2.0".to_owned(),
        platform: host_platform().to_owned(),
        arch: host_arch().to_owned(),
        protocol_versions: vec![PROTOCOL_VERSION],
        capacity: 4,
        capabilities: Some(vec![
            CAPABILITY_SESSIONS_V1.to_owned(),
            CAPABILITY_MCP_SHIM_V1.to_owned(),
        ]),
        engine_available: Some(true),
        held_sessions: Some(vec![HeldSessionSummary {
            lease_id: "lease-1".to_owned(),
            epoch: 2,
            session_id: "sess-1".to_owned(),
            state: "running".to_owned(),
            last_acked_seq: 42,
        }]),
    };
    let hello_val = serde_json::to_value(&hello).unwrap();
    assert_eq!(hello_val["engineAvailable"], true);
    assert_eq!(hello_val["heldSessions"][0]["lastAckedSeq"], 42);
    assert_eq!(
        serde_json::from_value::<HelloParams>(hello_val).unwrap(),
        hello
    );

    let welcome = WelcomeResult {
        protocol_version: PROTOCOL_VERSION,
        pairing_state: PairingState::Paired,
        heartbeat_interval_secs: 30,
        runner_id: Some("runner-1".to_owned()),
        capabilities: Some(vec![
            CAPABILITY_SESSIONS_V1.to_owned(),
            CAPABILITY_MCP_SHIM_V1.to_owned(),
        ]),
        gateway_addr: Some(gw_addr.clone()),
        readopted_sessions: Some(vec![ReadoptedSession {
            lease_id: "lease-1".to_owned(),
            epoch: 2,
        }]),
    };
    let welcome_val = serde_json::to_value(&welcome).unwrap();
    assert_eq!(
        welcome_val["gatewayAddr"]["relay"],
        "https://relay.example.com"
    );
    assert_eq!(welcome_val["readoptedSessions"][0]["leaseId"], "lease-1");
    assert_eq!(welcome_val["readoptedSessions"][0]["epoch"], 2);
    assert_eq!(
        serde_json::from_value::<WelcomeResult>(welcome_val).unwrap(),
        welcome
    );
    let welcome_minimal = WelcomeResult {
        protocol_version: PROTOCOL_VERSION,
        pairing_state: PairingState::Paired,
        heartbeat_interval_secs: 30,
        runner_id: None,
        capabilities: None,
        gateway_addr: None,
        readopted_sessions: None,
    };
    let minimal_val = serde_json::to_value(&welcome_minimal).unwrap();
    assert!(minimal_val.get("readoptedSessions").is_none());

    let hb = HeartbeatParams {
        capacity: 4,
        running_sessions: Some(1),
        parked_sessions: Some(0),
        path: Some("direct".to_owned()),
        engine_available: Some(true),
    };
    let hb_val = serde_json::to_value(&hb).unwrap();
    assert_eq!(hb_val["runningSessions"], 1);
    assert_eq!(hb_val["engineAvailable"], true);
    assert_eq!(
        serde_json::from_value::<HeartbeatParams>(hb_val).unwrap(),
        hb
    );

    // Factory -> Runner requests & notifications
    let offer = LeaseOfferParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        run_id: "run-1".to_owned(),
        session_id: "sess-1".to_owned(),
        role: "implementer".to_owned(),
        pass_kind: "implement".to_owned(),
        repo_url: "https://github.com/org/repo.git".to_owned(),
        default_branch: "main".to_owned(),
        branch_name: "sf/run-1".to_owned(),
        base_sha: "a".repeat(40),
        expected_head_sha: None,
        head_must_exist: false,
        allowed_write_prefixes: Some(vec!["src/".to_owned()]),
        model: "claude-sonnet-5".to_owned(),
        reasoning_effort: "medium".to_owned(),
        instructions: "Follow rules".to_owned(),
        prompt: "Build feature".to_owned(),
        loadout_digest: "b".repeat(64),
        author: CommitAuthor {
            name: "Factory".to_owned(),
            email: "factory@example.com".to_owned(),
        },
        commit_message: "feat: build".to_owned(),
        push_branch: true,
        timeout_secs: 1800,
    };
    let offer_msg = JsonRpcMessage::request(10u64, METHOD_LEASE_OFFER, &offer).unwrap();
    let offer_val = serde_json::to_value(&offer_msg).unwrap();
    assert_eq!(offer_val["method"], "lease.offer");
    assert_eq!(offer_val["params"]["headMustExist"], false);
    assert_eq!(
        serde_json::from_value::<LeaseOfferParams>(offer_val["params"].clone()).unwrap(),
        offer
    );

    assert_eq!(
        serde_json::to_value(LeaseOfferResult::accept()).unwrap(),
        json!({ "accepted": true })
    );
    assert_eq!(
        serde_json::to_value(LeaseOfferResult::decline("CAPACITY_FULL")).unwrap(),
        json!({ "accepted": false, "reason": "CAPACITY_FULL" })
    );

    let revoke = LeaseRevokeParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        reason: "OWNER_CANCELED".to_owned(),
    };
    let revoke_msg = JsonRpcMessage::request(11u64, METHOD_LEASE_REVOKE, &revoke).unwrap();
    assert_eq!(
        serde_json::from_value::<LeaseRevokeParams>(
            serde_json::to_value(&revoke_msg).unwrap()["params"].clone()
        )
        .unwrap(),
        revoke
    );

    let answer = QuestionAnswerParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        question_id: "q-1".to_owned(),
        answer: "Use SQLite".to_owned(),
    };
    let answer_msg = JsonRpcMessage::request(12u64, METHOD_QUESTION_ANSWER, &answer).unwrap();
    assert_eq!(
        serde_json::from_value::<QuestionAnswerParams>(
            serde_json::to_value(&answer_msg).unwrap()["params"].clone()
        )
        .unwrap(),
        answer
    );

    let token_rot = TokenRotatedParams {
        kind: TokenRotatedKind::Copilot,
    };
    let rot_msg = JsonRpcMessage::notification(METHOD_TOKEN_ROTATED, &token_rot).unwrap();
    assert_eq!(
        serde_json::to_value(&rot_msg).unwrap(),
        json!({ "jsonrpc": "2.0", "method": "token.rotated", "params": { "kind": "copilot" } })
    );

    let relay_upd = GatewayRelayUpdatedParams {
        relay: Some("https://relay2.example.com".to_owned()),
    };
    let relay_msg = JsonRpcMessage::notification(METHOD_GATEWAY_RELAY_UPDATED, &relay_upd).unwrap();
    assert_eq!(
        serde_json::to_value(&relay_msg).unwrap(),
        json!({ "jsonrpc": "2.0", "method": "gateway.relay_updated", "params": { "relay": "https://relay2.example.com" } })
    );

    // Runner -> Factory requests & results
    let loadout_req = LoadoutGetParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        loadout_digest: "c".repeat(64),
    };
    let loadout_msg = JsonRpcMessage::request(20u64, METHOD_LOADOUT_GET, &loadout_req).unwrap();
    assert_eq!(
        serde_json::from_value::<LoadoutGetParams>(
            serde_json::to_value(&loadout_msg).unwrap()["params"].clone()
        )
        .unwrap(),
        loadout_req
    );

    let loadout_res = LoadoutGetResult {
        digest: "c".repeat(64),
        manifest: LoadoutManifest {
            digest: Some("c".repeat(64)),
            files: vec![LoadoutFileEntry {
                path: "skills/s1/SKILL.md".to_owned(),
                sha256: "d".repeat(64),
                size: 128,
                mode: "100644".to_owned(),
            }],
            mcp_tools: vec![LoadoutMcpToolEntry {
                name: "github__list_issues".to_owned(),
                description: "List issues".to_owned(),
                input_schema: json!({ "type": "object" }),
                schema_hash: "e".repeat(64),
            }],
            builtin_tools: vec!["bash".to_owned()],
        },
    };
    assert_eq!(
        serde_json::from_value::<LoadoutGetResult>(serde_json::to_value(&loadout_res).unwrap())
            .unwrap(),
        loadout_res
    );

    let blob_req = BlobGetParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        sha256: "d".repeat(64),
        offset: 0,
        length: 4096,
    };
    let blob_msg = JsonRpcMessage::request(21u64, METHOD_BLOB_GET, &blob_req).unwrap();
    assert_eq!(
        serde_json::from_value::<BlobGetParams>(
            serde_json::to_value(&blob_msg).unwrap()["params"].clone()
        )
        .unwrap(),
        blob_req
    );
    let blob_res = BlobGetResult {
        data_base64: "aGVsbG8=".to_owned(),
        total_size: 5,
        eof: true,
    };
    assert_eq!(
        serde_json::from_value::<BlobGetResult>(serde_json::to_value(&blob_res).unwrap()).unwrap(),
        blob_res
    );

    // token.get request + REDACTED token.get response
    const TOKEN_CANARY: &str = "ghu_CANARY_RUNNER_TOKEN_DO_NOT_LOG";
    let token_req = TokenGetParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        kind: TokenKind::Copilot,
        purpose: Some(TokenPurpose::Initial),
        branch: None,
        head_sha: None,
    };
    let token_req_msg = JsonRpcMessage::request(22u64, METHOD_TOKEN_GET, &token_req).unwrap();
    assert_eq!(
        serde_json::from_value::<TokenGetParams>(
            serde_json::to_value(&token_req_msg).unwrap()["params"].clone()
        )
        .unwrap(),
        token_req
    );
    let token_res = TokenGetResult {
        token: Zeroizing::new(TOKEN_CANARY.to_owned()),
        expires_in_secs: 900,
    };
    let token_res_debug = format!("{token_res:?}");
    assert!(
        !token_res_debug.contains(TOKEN_CANARY),
        "TokenGetResult Debug leaked token: {token_res_debug}"
    );
    assert!(token_res_debug.contains("<redacted>"));

    let token_resp_msg = JsonRpcMessage::response(22u64, &token_res).unwrap();
    let token_resp_debug = format!("{token_resp_msg:?}");
    assert!(
        !token_resp_debug.contains(TOKEN_CANARY),
        "JsonRpcMessage Response Debug leaked token.get result: {token_resp_debug}"
    );
    assert!(token_resp_debug.contains("<redacted>"));
    assert_eq!(
        serde_json::from_value::<TokenGetResult>(
            serde_json::to_value(&token_resp_msg).unwrap()["result"].clone()
        )
        .unwrap(),
        token_res
    );

    // session.state, session.events, usage.report, tool.call, question.ask, git.pushed
    let state_req = super::SessionStateParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        state: "running".to_owned(),
        head_sha: Some("a".repeat(40)),
        base_sha: Some("b".repeat(40)),
        result_sha: None,
        error_code: None,
        error_category: None,
        error_note: None,
        exit_code: None,
    };
    assert_eq!(
        serde_json::from_value::<super::SessionStateParams>(
            serde_json::to_value(
                JsonRpcMessage::request(23u64, METHOD_SESSION_STATE, &state_req).unwrap()
            )
            .unwrap()["params"]
                .clone()
        )
        .unwrap(),
        state_req
    );

    let events_req = SessionEventsParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        events: vec![
            SessionEventItem {
                seq: 1,
                kind: "status".to_owned(),
                payload: json!({ "step": "clone" }),
                occurred_at: "2026-12-14T10:00:00Z".to_owned(),
                sdk_type: None,
                event_id: None,
                parent_event_id: None,
            },
            SessionEventItem {
                seq: 2,
                kind: "tool_start".to_owned(),
                payload: json!({ "toolName": "view" }),
                occurred_at: "2026-12-14T10:00:01Z".to_owned(),
                sdk_type: Some("tool.execution_start".to_owned()),
                event_id: Some("ev-2".to_owned()),
                parent_event_id: Some("ev-1".to_owned()),
            },
        ],
    };
    let events_val = serde_json::to_value(
        JsonRpcMessage::request(24u64, METHOD_SESSION_EVENTS, &events_req).unwrap(),
    )
    .unwrap()["params"]
        .clone();
    assert!(events_val["events"][0].get("sdkType").is_none());
    assert_eq!(events_val["events"][1]["sdkType"], "tool.execution_start");
    assert_eq!(events_val["events"][1]["eventId"], "ev-2");
    assert_eq!(events_val["events"][1]["parentEventId"], "ev-1");
    assert_eq!(
        serde_json::from_value::<SessionEventsParams>(events_val).unwrap(),
        events_req
    );
    let events_res = SessionEventsResult { acked_seq: 1 };
    assert_eq!(
        serde_json::from_value::<SessionEventsResult>(serde_json::to_value(events_res).unwrap())
            .unwrap(),
        events_res
    );

    let usage_req = UsageReportParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        ai_credits: Some(0.5),
        premium_requests: Some(2),
        source: UsageSource::Sdk,
    };
    assert_eq!(
        serde_json::from_value::<UsageReportParams>(
            serde_json::to_value(
                JsonRpcMessage::request(25u64, METHOD_USAGE_REPORT, &usage_req).unwrap()
            )
            .unwrap()["params"]
                .clone()
        )
        .unwrap(),
        usage_req
    );

    let tool_req = ToolCallParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        call_id: "call-1".to_owned(),
        tool: "github__list_issues".to_owned(),
        arguments: json!({ "state": "open" }),
    };
    assert_eq!(
        serde_json::from_value::<ToolCallParams>(
            serde_json::to_value(
                JsonRpcMessage::request(26u64, METHOD_TOOL_CALL, &tool_req).unwrap()
            )
            .unwrap()["params"]
                .clone()
        )
        .unwrap(),
        tool_req
    );
    let tool_res = ToolCallResult {
        call_id: "call-1".to_owned(),
        outcome: ToolCallOutcome::Ok,
        code: None,
        message: None,
        content: Some(json!([{ "type": "text", "text": "ok" }])),
        structured_content: None,
        result_blob: Some(ToolCallResultBlob {
            sha256: "f".repeat(64),
            size: 1200000,
        }),
    };
    assert_eq!(
        serde_json::from_value::<ToolCallResult>(serde_json::to_value(&tool_res).unwrap()).unwrap(),
        tool_res
    );

    let ask_req = QuestionAskParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        question_id: "q-1".to_owned(),
        question: "Proceed?".to_owned(),
        choices: Some(vec!["yes".to_owned(), "no".to_owned()]),
    };
    assert_eq!(
        serde_json::from_value::<QuestionAskParams>(
            serde_json::to_value(
                JsonRpcMessage::request(27u64, METHOD_QUESTION_ASK, &ask_req).unwrap()
            )
            .unwrap()["params"]
                .clone()
        )
        .unwrap(),
        ask_req
    );

    let pushed_req = GitPushedParams {
        lease_id: "lease-1".to_owned(),
        epoch: 3,
        session_id: "sess-1".to_owned(),
        branch: "sf/run-1".to_owned(),
        base_sha: "a".repeat(40),
        head_sha: "b".repeat(40),
        changed_files: vec![GitChangedFile {
            path: "src/lib.rs".to_owned(),
            status: "M".to_owned(),
        }],
    };
    assert_eq!(
        serde_json::from_value::<GitPushedParams>(
            serde_json::to_value(
                JsonRpcMessage::request(28u64, METHOD_GIT_PUSHED, &pushed_req).unwrap()
            )
            .unwrap()["params"]
                .clone()
        )
        .unwrap(),
        pushed_req
    );

    assert_eq!(
        serde_json::from_value::<OkResult>(json!({ "ok": true })).unwrap(),
        OkResult { ok: true }
    );

    // Reject unknown fields across new/extended structs
    assert!(
        serde_json::from_value::<LoadoutGetParams>(
            json!({ "leaseId": "l", "epoch": 1, "loadoutDigest": "a", "unexpected": 1 })
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<GatewayRelayUpdatedParams>(
            json!({ "relay": null, "extra": true })
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<LeaseOfferResult>(json!({ "accepted": true, "extra": 123 }))
            .is_err()
    );
}
