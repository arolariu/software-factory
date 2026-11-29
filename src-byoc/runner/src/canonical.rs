//! Tool definition hashes. Loadouts pin an MCP tool by the hash of its definition, which the
//! factory computes from the server's listing and the runner computes from the session's.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// The lower-case SHA-256 hex of the RFC 8785 serialization of
/// `{"name", "description", "inputSchema"}`. The factory's `canonicalJson`, which sorts keys
/// recursively before `JSON.stringify`, gives the same bytes, except that JavaScript puts
/// array-index keys such as `"10"` first, in numeric order.
pub fn tool_definition_hash(name: &str, description: &str, input_schema: &Value) -> String {
    let definition = json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
    });
    // Only non-finite numbers and duplicate keys fail, and a `Value` can hold neither.
    let canonical = serde_json_canonicalizer::to_string(&definition)
        .expect("every JSON value has an RFC 8785 serialization");
    hex::encode(Sha256::digest(canonical))
}

#[cfg(test)]
mod tests;
