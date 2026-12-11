use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use factory_link::{LinkAddr, generate_secret, public_id_from_secret};
use serde_json::json;

use super::{MAX_TICKET_BYTES, PairingTicket, TICKET_PREFIX, TicketError};

fn sample_gateway() -> LinkAddr {
    LinkAddr {
        id: public_id_from_secret(&generate_secret()),
        direct: vec!["127.0.0.1:41234".parse().unwrap()],
        relay: Some("https://relay.example.com".to_owned()),
    }
}

fn encode_raw_json(value: &serde_json::Value) -> String {
    let bytes = serde_json::to_vec(value).unwrap();
    format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
}

#[test]
fn parses_valid_ticket_and_trims_clipboard_whitespace() {
    let gateway = sample_gateway();
    let encoded = PairingTicket::encode_for_test(
        &gateway,
        "one-time-secret-value",
        Some("My Software Factory"),
    );
    let pasted = format!("  \r\n\t{encoded}\r\n  ");

    let parsed = PairingTicket::parse(&pasted).expect("valid ticket parses");
    assert_eq!(parsed.gateway, gateway);
    assert_eq!(parsed.secret.as_str(), "one-time-secret-value");
    assert_eq!(parsed.instance_name.as_deref(), Some("My Software Factory"));

    // Relay-only gateway with omitted instanceName is valid.
    let relay_only = LinkAddr {
        id: gateway.id.clone(),
        direct: vec![],
        relay: Some("https://relay.example.com".to_owned()),
    };
    let encoded_relay = PairingTicket::encode_for_test(&relay_only, "relay-secret", None);
    let parsed_relay = PairingTicket::parse(&encoded_relay).expect("relay-only ticket parses");
    assert_eq!(parsed_relay.gateway, relay_only);
    assert_eq!(parsed_relay.instance_name, None);

    // Direct-only gateway with relay: None is valid.
    let direct_only = LinkAddr {
        id: gateway.id,
        direct: vec!["127.0.0.1:41234".parse().unwrap()],
        relay: None,
    };
    let encoded_direct = PairingTicket::encode_for_test(&direct_only, "direct-secret", Some("  "));
    let parsed_direct = PairingTicket::parse(&encoded_direct).expect("direct-only ticket parses");
    assert_eq!(parsed_direct.gateway, direct_only);
    assert_eq!(parsed_direct.instance_name, None);
}

#[test]
fn rejects_oversized_wrong_prefix_bad_version_empty_secret_or_unroutable_gateway() {
    let gateway = sample_gateway();

    // > 4096 bytes rejected immediately.
    let oversized = format!("{TICKET_PREFIX}{}", "a".repeat(MAX_TICKET_BYTES));
    assert!(oversized.len() > MAX_TICKET_BYTES);
    assert!(matches!(
        PairingTicket::parse(&oversized),
        Err(TicketError::TooLarge {
            max: MAX_TICKET_BYTES
        })
    ));

    // Wrong prefix.
    let wrong_prefix = format!(
        "sf-pair-2.{}",
        URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "v": 1,
                "gateway": gateway,
                "secret": "abc"
            }))
            .unwrap()
        )
    );
    assert!(matches!(
        PairingTicket::parse(&wrong_prefix),
        Err(TicketError::InvalidPrefix)
    ));

    // Unsupported version.
    let bad_version = encode_raw_json(&json!({
        "v": 2,
        "gateway": gateway,
        "secret": "abc"
    }));
    assert!(matches!(
        PairingTicket::parse(&bad_version),
        Err(TicketError::UnsupportedVersion { version: 2 })
    ));

    // Empty and whitespace-only secret.
    for empty_secret in ["", "   \t\n "] {
        let encoded = encode_raw_json(&json!({
            "v": 1,
            "gateway": gateway,
            "secret": empty_secret
        }));
        assert!(matches!(
            PairingTicket::parse(&encoded),
            Err(TicketError::EmptySecret)
        ));
    }

    // Unroutable gateway: direct is empty and relay is None.
    let unroutable = encode_raw_json(&json!({
        "v": 1,
        "gateway": {
            "id": gateway.id,
            "direct": [],
            "relay": null
        },
        "secret": "abc"
    }));
    assert!(matches!(
        PairingTicket::parse(&unroutable),
        Err(TicketError::UnroutableGateway)
    ));

    // Invalid endpoint ID.
    let bad_id = encode_raw_json(&json!({
        "v": 1,
        "gateway": {
            "id": "not-a-valid-endpoint-id",
            "direct": ["127.0.0.1:41234"],
            "relay": null
        },
        "secret": "abc"
    }));
    assert!(matches!(
        PairingTicket::parse(&bad_id),
        Err(TicketError::InvalidGatewayId)
    ));

    // Invalid relay URL.
    let bad_relay = encode_raw_json(&json!({
        "v": 1,
        "gateway": {
            "id": gateway.id,
            "direct": ["127.0.0.1:41234"],
            "relay": "not a relay url"
        },
        "secret": "abc"
    }));
    assert!(matches!(
        PairingTicket::parse(&bad_relay),
        Err(TicketError::InvalidRelayUrl)
    ));

    // Malformed base64 and malformed JSON.
    assert!(matches!(
        PairingTicket::parse("sf-pair-1.!!!not-base64!!!"),
        Err(TicketError::InvalidBase64)
    ));
    let bad_json = format!("{TICKET_PREFIX}{}", URL_SAFE_NO_PAD.encode(b"{not json"));
    assert!(matches!(
        PairingTicket::parse(&bad_json),
        Err(TicketError::InvalidJson)
    ));
}

#[test]
fn debug_and_error_output_never_contain_secret_canary() {
    const CANARY: &str = "CANARY-SECRET-9f8e7d6c";
    let gateway = sample_gateway();

    let encoded = PairingTicket::encode_for_test(&gateway, CANARY, Some("Factory"));
    let ticket = PairingTicket::parse(&encoded).unwrap();
    let debug = format!("{ticket:?}");
    assert!(!debug.contains(CANARY), "Debug leaked secret: {debug}");
    assert!(debug.contains("<redacted>"), "Debug should redact secret");

    // Malformed tickets carrying the canary must never echo it in Display or Debug errors.
    let bad_inputs = [
        format!("sf-pair-2.{CANARY}"),
        format!("{TICKET_PREFIX}{CANARY}!!!"),
        format!(
            "{TICKET_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(format!("{{\"v\":\"{CANARY}\"}}"))
        ),
        encode_raw_json(&json!({
            "v": 99,
            "gateway": gateway,
            "secret": CANARY
        })),
        encode_raw_json(&json!({
            "v": 1,
            "gateway": {
                "id": "invalid-id",
                "direct": ["127.0.0.1:41234"],
                "relay": null
            },
            "secret": CANARY
        })),
        encode_raw_json(&json!({
            "v": 1,
            "gateway": {
                "id": gateway.id,
                "direct": [],
                "relay": null
            },
            "secret": CANARY
        })),
        format!(
            "{TICKET_PREFIX}{CANARY}{}",
            "x".repeat(MAX_TICKET_BYTES + 16)
        ),
    ];

    for input in bad_inputs {
        let err = PairingTicket::parse(&input).unwrap_err();
        let display = err.to_string();
        let debug = format!("{err:?}");
        assert!(
            !display.contains(CANARY),
            "Error Display leaked canary: {display}"
        );
        assert!(
            !debug.contains(CANARY),
            "Error Debug leaked canary: {debug}"
        );
    }
}
