//! The Copilot adapter. [`plan_session`] decides which tools, skills, plugin directories and
//! settings each session gets, by role, and [`adapter`] drives the sessions through copilot-sdk.

pub mod adapter;

use std::collections::BTreeSet;

use serde_json::Value;
use thiserror::Error;

use crate::{
    canonical::tool_definition_hash,
    factory_tools::{FactoryTool, tools_for},
    policy::{Role, builtin_tools, is_within_loadout},
    protocol::LoadoutMcpToolEntry,
};

/// Where the session's checkout is mounted, read-write, in its container.
pub const WORKING_DIRECTORY: &str = "/workspace";
/// The loadout's standalone skills, in its read-only mount.
pub const SKILLS_DIRECTORY: &str = "/loadout/skills";
/// The loadout's generated plugin directory, in its read-only mount (ADR 0016).
pub const PLUGIN_DIRECTORY: &str = "/loadout/plugin";

/// Why a [`SessionSpec`] or [`SessionPlan`] was refused before starting a session.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SessionPlanError {
    #[error("shim tool name must not be empty")]
    InvalidShimToolName { name: String },
    #[error("shim tool {name:?} input schema must be a JSON object")]
    InvalidShimToolSchema { name: String },
    #[error(
        "shim tool {name:?} schema hash mismatch: manifest pinned {expected}, computed {actual}"
    )]
    ShimSchemaHashMismatch {
        name: String,
        expected: String,
        actual: String,
    },
    #[error("shim tool {name:?} collides with another tool in this session")]
    DuplicateToolName { name: String },
}

/// A session that the factory asks the runner to run.
#[derive(Debug, Clone)]
pub struct SessionSpec {
    pub session_id: String,
    pub role: Role,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    /// Appended to the runtime's system message.
    pub instructions: String,
    pub loadout: LoadoutSpec,
}

/// The pinned MCP shim tools, Open Plugin directories, and active agent that a session's loadout
/// chose. No MCP server runs in the container and no MCP secret ever leaves the factory vault
/// (ADR 0017).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LoadoutSpec {
    pub shim_tools: Vec<ShimToolSpec>,
    /// Pinned built-in `software-factory` tools allowed for this session's role. When `None`,
    /// every tool in [`tools_for`] for the role is registered; when `Some(allowed)`, only the
    /// role's tools whose names appear in `allowed` are registered.
    pub builtin_tools: Option<Vec<String>>,
    pub plugin_directories: Vec<String>,
    pub selected_agent: Option<String>,
}

/// A pinned remote MCP tool registered as an SDK client tool backed by [`ToolForwarder`].
///
/// [`ToolForwarder`]: crate::factory_tools::ToolForwarder
#[derive(Debug, Clone, PartialEq)]
pub struct ShimToolSpec {
    /// Delivered tool name (for example `"docs__search"`).
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    /// Lower-case SHA-256 hex of RFC 8785 `{"name","description","inputSchema"}`.
    pub schema_hash: String,
}

impl ShimToolSpec {
    /// Verifies that `name` is non-empty, `input_schema` is a JSON object, and `schema_hash`
    /// matches [`tool_definition_hash`].
    pub fn verify(&self) -> Result<(), SessionPlanError> {
        if self.name.is_empty() {
            return Err(SessionPlanError::InvalidShimToolName {
                name: self.name.clone(),
            });
        }
        if !self.input_schema.is_object() {
            return Err(SessionPlanError::InvalidShimToolSchema {
                name: self.name.clone(),
            });
        }
        let actual = tool_definition_hash(&self.name, &self.description, &self.input_schema);
        if actual != self.schema_hash {
            return Err(SessionPlanError::ShimSchemaHashMismatch {
                name: self.name.clone(),
                expected: self.schema_hash.clone(),
                actual,
            });
        }
        Ok(())
    }
}

impl From<LoadoutMcpToolEntry> for ShimToolSpec {
    fn from(entry: LoadoutMcpToolEntry) -> Self {
        Self {
            name: entry.name,
            description: entry.description,
            input_schema: entry.input_schema,
            schema_hash: entry.schema_hash,
        }
    }
}

/// What a session gets: its tools, skills, plugin directories, active agent, shim tools and
/// settings. Container MCP servers are never configured (ADR 0017).
#[derive(Debug, Clone)]
pub struct SessionPlan {
    pub session_id: String,
    pub working_directory: &'static str,
    pub skill_directories: Vec<&'static str>,
    pub plugin_directories: Vec<String>,
    pub selected_agent: Option<String>,
    /// The tools the runtime may offer: the role's built-in tools, then its built-in factory
    /// client tools, then each pinned MCP shim tool by name.
    pub available_tools: Vec<String>,
    pub client_tools: Vec<FactoryTool>,
    pub shim_tools: Vec<ShimToolSpec>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    /// Appended to the runtime's system message.
    pub system_append: String,
    /// Whether the runtime discovers the repository's configuration, such as its MCP servers,
    /// hooks and agents.
    pub config_discovery: bool,
    /// Whether the runtime applies the repository's custom instructions.
    pub custom_instructions: bool,
}

impl SessionPlan {
    /// Every client tool name (built-in `FactoryTool`s plus pinned `ShimToolSpec`s) to register
    /// in [`crate::gate::ToolGate`].
    pub fn all_client_tool_names(&self) -> Vec<String> {
        self.client_tools
            .iter()
            .map(|tool| tool.name().to_owned())
            .chain(self.shim_tools.iter().map(|tool| tool.name.clone()))
            .collect()
    }

    /// Re-verifies every pinned [`ShimToolSpec`] in this plan against its `schema_hash` and
    /// checks for tool-name collisions against built-in, factory, and other shim tools.
    pub fn verify_shim_tools(&self, role: Role) -> Result<(), SessionPlanError> {
        let mut seen: BTreeSet<String> = builtin_tools(role)
            .into_iter()
            .map(str::to_ascii_lowercase)
            .chain(
                self.client_tools
                    .iter()
                    .map(|tool| tool.name().to_ascii_lowercase()),
            )
            .collect();
        for tool in &self.shim_tools {
            tool.verify()?;
            if !seen.insert(tool.name.to_ascii_lowercase()) {
                return Err(SessionPlanError::DuplicateToolName {
                    name: tool.name.clone(),
                });
            }
        }
        Ok(())
    }
}

/// Builds and validates the plan for `spec`'s session. Refuses any [`ShimToolSpec`] whose
/// `schema_hash` does not match [`tool_definition_hash`], whose schema is not a JSON object, or
/// whose name collides with a built-in, factory, or earlier shim tool.
pub fn plan_session(spec: &SessionSpec) -> Result<SessionPlan, SessionPlanError> {
    let client_tools: Vec<FactoryTool> = match spec.loadout.builtin_tools.as_deref() {
        Some(allowed) => {
            let allowset: BTreeSet<&str> = allowed.iter().map(String::as_str).collect();
            tools_for(spec.role)
                .into_iter()
                .filter(|tool| allowset.contains(tool.name()))
                .collect()
        }
        None => tools_for(spec.role),
    };
    let builtins: Vec<String> = builtin_tools(spec.role)
        .into_iter()
        .map(str::to_owned)
        .collect();
    let mut seen: BTreeSet<String> = builtins
        .iter()
        .map(|name| name.to_ascii_lowercase())
        .chain(
            client_tools
                .iter()
                .map(|tool| tool.name().to_ascii_lowercase()),
        )
        .collect();

    for tool in &spec.loadout.shim_tools {
        tool.verify()?;
        if !seen.insert(tool.name.to_ascii_lowercase()) {
            return Err(SessionPlanError::DuplicateToolName {
                name: tool.name.clone(),
            });
        }
    }

    let factory_tools = client_tools.iter().map(|tool| tool.name().to_owned());
    let shim_names = spec.loadout.shim_tools.iter().map(|tool| tool.name.clone());
    let plugin_directories = if spec.loadout.plugin_directories.is_empty() {
        vec![PLUGIN_DIRECTORY.to_owned()]
    } else {
        spec.loadout
            .plugin_directories
            .iter()
            .map(|dir| dir.trim())
            .filter(|dir| is_within_loadout(dir))
            .map(str::to_owned)
            .collect()
    };
    let selected_agent = spec
        .loadout
        .selected_agent
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);

    Ok(SessionPlan {
        session_id: spec.session_id.clone(),
        working_directory: WORKING_DIRECTORY,
        skill_directories: vec![SKILLS_DIRECTORY],
        plugin_directories,
        selected_agent,
        available_tools: builtins
            .into_iter()
            .chain(factory_tools)
            .chain(shim_names)
            .collect(),
        client_tools,
        shim_tools: spec.loadout.shim_tools.clone(),
        model: spec.model.clone(),
        reasoning_effort: spec.reasoning_effort.clone(),
        system_append: spec.instructions.clone(),
        config_discovery: false,
        custom_instructions: true,
    })
}

#[cfg(test)]
mod tests;
