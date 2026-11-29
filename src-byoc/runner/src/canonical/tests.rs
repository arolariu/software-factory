use serde_json::Value;

use super::tool_definition_hash;

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

#[test]
fn matches_the_factory_hash_for_a_plain_tool() {
    let schema = json(
        r#"{"type":"object","required":["query"],"properties":{"query":{"type":"string","description":"Text to find"},"limit":{"type":"integer","minimum":1,"maximum":50}}}"#,
    );
    assert_eq!(
        tool_definition_hash("search_issues", "Search issues by text.", &schema),
        "d832d1efeb9660c74f289a2d2314f90886f9040a941183b65fea6e85ff7a24be"
    );
}

#[test]
fn matches_for_escapes_unicode_and_exponents() {
    let schema = json(
        r#"{"type":"object","properties":{"ratio":{"type":"number","default":0.5},"big":{"type":"number","default":1e21},"b":{"type":"boolean"},"a":{"type":"null"}}}"#,
    );
    assert_eq!(
        tool_definition_hash(
            "ünïcode_tool",
            "Quotes \" and \\ and a tab\t and é",
            &schema
        ),
        "1ba6f6682646a86a94eccbd6159b9e4199f0195c2b39f1d0bc0cf6a13799fe75"
    );
}

#[test]
fn matches_rfc_8785_for_integer_like_keys() {
    // RFC 8785 puts "10" before "2". `JSON.stringify` of a rebuilt object would put "2" first.
    let schema = json(
        r#"{"type":"object","properties":{"b":{"type":"string"},"10":{"type":"string"},"2":{"type":"string"}}}"#,
    );
    assert_eq!(
        tool_definition_hash("numbered_keys", "Keys that look like numbers.", &schema),
        "f07920dd3e1a22d27bfb3a637554295bf0d77f9fb7e6a0f6df2109f0d6e4e255"
    );
}

#[test]
fn key_order_does_not_matter() {
    let schema = json(
        r#"{"type":"object","properties":{"query":{"type":"string","minLength":1},"limit":{"type":"integer"}}}"#,
    );
    let reordered = json(
        r#"{"properties":{"limit":{"type":"integer"},"query":{"minLength":1,"type":"string"}},"type":"object"}"#,
    );
    assert_eq!(
        tool_definition_hash("search", "Search.", &schema),
        tool_definition_hash("search", "Search.", &reordered)
    );
}
