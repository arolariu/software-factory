//! The tool gate: which tools a session may call. The role's built-in tools and the client tools
//! pass by name. Any other tool must be an MCP tool that the runtime listed and the loadout pinned,
//! with the pinned definition when the pin has a hash. Everything else is blocked.

use std::{
    collections::BTreeSet,
    sync::{Arc, RwLock},
};

use async_trait::async_trait;
use copilot_sdk::hooks::{HookEvent, HookOutput, PreToolUseOutput, SessionHooks};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::{
    canonical::tool_definition_hash,
    policy::{Role, builtin_tools},
};

/// An MCP tool that the loadout chose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedTool {
    /// The MCP server's key in the loadout.
    pub server: String,
    /// The tool's name on its server.
    pub tool: String,
    /// The [`tool_definition_hash`] of the tool's definition. `None` for a declared tool, which is
    /// pinned by name.
    pub definition_hash: Option<String>,
}

/// A tool as the session's runtime lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedTool {
    /// The name the agent calls the tool by.
    pub runtime_name: String,
    /// For an MCP tool, its server.
    pub mcp_server: Option<String>,
    /// For an MCP tool, its name on its server.
    pub mcp_tool: Option<String>,
    pub description: String,
    pub input_schema: Option<Value>,
}

/// Why the gate blocks a tool.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum Blocked {
    #[error("{0:?} is not in this session's loadout")]
    NotInLoadout(String),
    #[error("{0:?} is not among the tools the runtime listed for this session")]
    NotObserved(String),
    #[error("the definition of {tool:?} on the MCP server {server:?} no longer matches its pin")]
    DefinitionChanged { server: String, tool: String },
    #[error("the pinned tool {tool:?} is missing from the MCP server {server:?}")]
    DefinitionMissing { server: String, tool: String },
}

/// Decides which tools a session may call. It blocks every MCP tool until the runtime's tools
/// are observed.
#[derive(Debug)]
pub struct ToolGate {
    /// The role's built-in tools and the client tools.
    by_name: BTreeSet<String>,
    pinned: Vec<PinnedTool>,
    /// The latest observation.
    observed: Vec<Seen>,
}

impl ToolGate {
    /// A gate for a session of `role`, with the session's client tools and the loadout's pins.
    pub fn new(role: Role, client_tools: Vec<String>, pinned: Vec<PinnedTool>) -> ToolGate {
        let mut by_name: BTreeSet<String> =
            builtin_tools(role).into_iter().map(str::to_owned).collect();
        by_name.extend(client_tools);
        ToolGate {
            by_name,
            pinned,
            observed: Vec::new(),
        }
    }

    /// Replaces the observed tools with the runtime's current list.
    pub fn observe(&mut self, tools: &[ObservedTool]) {
        self.observed = tools.iter().map(Seen::new).collect();
    }

    /// Whether the session may call the tool that the runtime names `runtime_name`.
    pub fn check(&self, runtime_name: &str) -> Result<(), Blocked> {
        if self.by_name.contains(runtime_name) {
            return Ok(());
        }
        let mut listed = self
            .observed
            .iter()
            .filter(|seen| seen.runtime_name == runtime_name)
            .peekable();
        if listed.peek().is_none() {
            return Err(Blocked::NotObserved(runtime_name.to_owned()));
        }
        // Every tool listed under the name must pass, so a duplicate can't slip through.
        listed.try_for_each(|seen| self.check_seen(seen))
    }

    fn check_seen(&self, seen: &Seen) -> Result<(), Blocked> {
        let not_in_loadout = || Blocked::NotInLoadout(seen.runtime_name.clone());
        let mcp = seen.mcp.as_ref().ok_or_else(not_in_loadout)?;
        let mut pins = self
            .pinned
            .iter()
            .filter(|pin| pin.server == mcp.server && pin.tool == mcp.tool)
            .peekable();
        if pins.peek().is_none() {
            return Err(not_in_loadout());
        }
        // A declared pin passes by name, and every hashed pin must match.
        let matches = |pin: &PinnedTool| {
            pin.definition_hash
                .as_ref()
                .is_none_or(|hash| *hash == mcp.hash)
        };
        if pins.all(matches) {
            Ok(())
        } else {
            Err(Blocked::DefinitionChanged {
                server: mcp.server.clone(),
                tool: mcp.tool.clone(),
            })
        }
    }

    /// The hashed pins that the latest observation doesn't match: each pinned tool that's missing,
    /// or whose definition changed. Before the first observation, every hashed pin is missing.
    pub fn mismatches(&self) -> Vec<Blocked> {
        self.pinned
            .iter()
            .filter_map(|pin| {
                let pinned_hash = pin.definition_hash.as_ref()?;
                let mut definitions = self
                    .observed
                    .iter()
                    .filter_map(|seen| seen.mcp.as_ref())
                    .filter(|mcp| mcp.server == pin.server && mcp.tool == pin.tool)
                    .peekable();
                let (server, tool) = (pin.server.clone(), pin.tool.clone());
                if definitions.peek().is_none() {
                    Some(Blocked::DefinitionMissing { server, tool })
                } else if definitions.any(|mcp| mcp.hash != *pinned_hash) {
                    Some(Blocked::DefinitionChanged { server, tool })
                } else {
                    None
                }
            })
            .collect()
    }
}

/// What the gate keeps of an observed tool.
#[derive(Debug)]
struct Seen {
    runtime_name: String,
    /// `None` when it isn't an MCP tool.
    mcp: Option<McpDefinition>,
}

#[derive(Debug)]
struct McpDefinition {
    server: String,
    tool: String,
    hash: String,
}

impl Seen {
    /// An MCP tool's definition is its name on its server, its description, and its input schema
    /// or `{}` when it has none.
    fn new(tool: &ObservedTool) -> Seen {
        let mcp = tool
            .mcp_server
            .as_ref()
            .zip(tool.mcp_tool.as_ref())
            .map(|(server, name)| {
                let no_schema = Value::Object(Map::new());
                let input_schema = tool.input_schema.as_ref().unwrap_or(&no_schema);
                McpDefinition {
                    server: server.clone(),
                    tool: name.clone(),
                    hash: tool_definition_hash(name, &tool.description, input_schema),
                }
            });
        Seen {
            runtime_name: tool.runtime_name.clone(),
            mcp,
        }
    }
}

/// Session hooks that deny every tool call the gate blocks, before the tool runs.
#[derive(Debug, Clone)]
pub struct LoadoutHooks {
    pub gate: Arc<RwLock<ToolGate>>,
}

#[async_trait]
impl SessionHooks for LoadoutHooks {
    async fn on_hook(&self, event: HookEvent) -> HookOutput {
        let HookEvent::PreToolUse { input, .. } = event else {
            return HookOutput::None;
        };
        let checked = match self.gate.read() {
            Ok(gate) => gate
                .check(&input.tool_name)
                .map_err(|blocked| blocked.to_string()),
            // A writer panicked, so the gate may be half updated.
            Err(_) => Err("the tool gate is unavailable".to_owned()),
        };
        match checked {
            // The permission handler still decides.
            Ok(()) => HookOutput::None,
            Err(reason) => HookOutput::PreToolUse(PreToolUseOutput {
                permission_decision: Some("deny".to_owned()),
                permission_decision_reason: Some(reason),
                ..PreToolUseOutput::default()
            }),
        }
    }
}

#[cfg(test)]
mod tests;
