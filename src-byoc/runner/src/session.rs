//! The Copilot adapter. [`plan_session`] decides which tools, skills, MCP servers and settings each
//! session gets, by role, and [`adapter`] drives the sessions through copilot-sdk.

pub mod adapter;

use std::collections::BTreeMap;

use zeroize::Zeroizing;

use crate::{
    factory_tools::{FactoryTool, tools_for},
    gate::PinnedTool,
    policy::{Role, builtin_tools, is_within_loadout},
};

/// Where the session's checkout is mounted, read-write, in its container.
const WORKING_DIRECTORY: &str = "/workspace";
/// The loadout's skills, in its read-only mount.
const SKILLS_DIRECTORY: &str = "/loadout/skills";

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

/// The MCP servers, Open Plugin directories, and active agent that a session's loadout chose,
/// plus the pins of its MCP tools.
#[derive(Debug, Clone, Default)]
pub struct LoadoutSpec {
    pub mcp_servers: Vec<McpServerSpec>,
    pub pinned: Vec<PinnedTool>,
    pub plugin_directories: Vec<String>,
    pub selected_agent: Option<String>,
}

/// An MCP server, and the tools that the loadout chose from it.
#[derive(Debug, Clone)]
pub struct McpServerSpec {
    /// The server's key in the loadout. The runtime names its tools `<key>-<tool>`.
    pub key: String,
    pub transport: McpTransport,
    /// The chosen tools' names on the server. The runtime offers no other tool of the server.
    pub tools: Vec<String>,
}

/// How the runtime reaches an MCP server. The secret values are wiped from memory when they're
/// dropped, and `Debug` hides them.
#[derive(Debug, Clone)]
pub enum McpTransport {
    /// A server that the runtime starts in the session container, with `env` added to its
    /// environment.
    Local {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, Zeroizing<String>>,
    },
    /// A remote server, sent `headers` with every request.
    Http {
        url: String,
        headers: BTreeMap<String, Zeroizing<String>>,
    },
}

/// What a session gets: its tools, skills, plugins, agent, MCP servers and settings.
#[derive(Debug, Clone)]
pub struct SessionPlan {
    pub session_id: String,
    pub working_directory: &'static str,
    pub skill_directories: Vec<&'static str>,
    pub plugin_directories: Vec<String>,
    pub selected_agent: Option<String>,
    /// The tools the runtime may offer: the role's built-in tools, then its client tools, both by
    /// name, then `mcp:<server key>-<tool>` for each MCP tool that the loadout chose.
    pub available_tools: Vec<String>,
    pub client_tools: Vec<FactoryTool>,
    pub mcp_servers: Vec<McpServerSpec>,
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

/// The plan for `spec`'s session. The repository's instructions apply; its MCP servers, hooks and
/// agents don't.
pub fn plan_session(spec: &SessionSpec) -> SessionPlan {
    let client_tools = tools_for(spec.role);
    let builtins = builtin_tools(spec.role).into_iter().map(str::to_owned);
    let factory_tools = client_tools.iter().map(|tool| tool.name().to_owned());
    let mcp_tools = spec.loadout.mcp_servers.iter().flat_map(|server| {
        let key = &server.key;
        server
            .tools
            .iter()
            .map(move |tool| format!("mcp:{key}-{tool}"))
    });
    let plugin_directories = spec
        .loadout
        .plugin_directories
        .iter()
        .map(|dir| dir.trim())
        .filter(|dir| is_within_loadout(dir))
        .map(str::to_owned)
        .collect();
    let selected_agent = spec
        .loadout
        .selected_agent
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    SessionPlan {
        session_id: spec.session_id.clone(),
        working_directory: WORKING_DIRECTORY,
        skill_directories: vec![SKILLS_DIRECTORY],
        plugin_directories,
        selected_agent,
        available_tools: builtins.chain(factory_tools).chain(mcp_tools).collect(),
        client_tools,
        mcp_servers: spec.loadout.mcp_servers.clone(),
        model: spec.model.clone(),
        reasoning_effort: spec.reasoning_effort.clone(),
        system_append: spec.instructions.clone(),
        config_discovery: false,
        custom_instructions: true,
    }
}

#[cfg(test)]
mod tests;
