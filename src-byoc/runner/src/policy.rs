//! The role policy: each role's built-in tools, and the runner's answers to permission requests.

use serde::{Deserialize, Serialize};

use crate::gate::ToolGate;

/// A session's role in a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Planner,
    Implementer,
    Reviewer,
}

pub const READ_TOOLS: &[&str] = &["view", "glob", "grep"];
pub const SHELL_TOOLS: &[&str] = &["bash", "read_bash", "write_bash", "stop_bash", "list_bash"];
pub const WRITE_TOOLS: &[&str] = &["create", "edit", "apply_patch"];
pub const SHARED_TOOLS: &[&str] = &["skill", "task", "ask_user", "report_intent"];

/// The runtime's built-in tools that `role` gets. Every role reads, reviewers and implementers
/// also run a shell, and implementers also write.
pub fn builtin_tools(role: Role) -> Vec<&'static str> {
    let groups: &[&[&'static str]] = match role {
        Role::Planner => &[READ_TOOLS, SHARED_TOOLS],
        Role::Reviewer => &[READ_TOOLS, SHELL_TOOLS, SHARED_TOOLS],
        Role::Implementer => &[READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, SHARED_TOOLS],
    };
    groups.concat()
}

/// What a session's permission request asks for. Paths are absolute paths in the session
/// container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Permission {
    Shell,
    Write { path: String },
    Read { path: String },
    Mcp { runtime_name: String },
    ClientTool { name: String },
    Url,
    Other,
}

/// The runner's answer to a permission request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow,
    /// Denied, for the reason given, which the agent sees.
    Deny(String),
}

const WORKSPACE: &str = "/workspace";
const LOADOUT: &str = "/loadout";

/// Answers a permission request from a session of `role`, whose tools `gate` decides.
pub fn decide(role: Role, permission: &Permission, gate: &ToolGate) -> Decision {
    match permission {
        Permission::Shell if role == Role::Planner => {
            Decision::Deny("planners can't run shell commands".to_owned())
        }
        Permission::Shell => Decision::Allow,
        Permission::Write { .. } if role != Role::Implementer => {
            Decision::Deny("only implementers can write files".to_owned())
        }
        Permission::Write { path } => within(path, &[WORKSPACE]),
        Permission::Read { path } => within(path, &[WORKSPACE, LOADOUT]),
        Permission::Mcp { runtime_name: name } | Permission::ClientTool { name } => {
            match gate.check(name) {
                Ok(()) => Decision::Allow,
                Err(blocked) => Decision::Deny(blocked.to_string()),
            }
        }
        Permission::Url => Decision::Deny("sessions can't fetch URLs".to_owned()),
        Permission::Other => Decision::Deny("the role's policy doesn't allow this".to_owned()),
    }
}

fn within(path: &str, roots: &[&str]) -> Decision {
    if roots.iter().any(|root| inside(path, root)) {
        Decision::Allow
    } else {
        Decision::Deny(format!("{path:?} is outside {}", roots.join(" and ")))
    }
}

/// Whether the absolute path `path` is `root` or under it, lexically: skipping empty and `.`
/// segments, it starts with `root`'s segments, and each later `..` removes a segment below `root`.
/// A `..` that would climb out of `root` makes the path outside.
fn inside(path: &str, root: &str) -> bool {
    let Some(path) = path.strip_prefix('/') else {
        return false;
    };
    let mut segments = path
        .split('/')
        .filter(|segment| !matches!(*segment, "" | "."));
    let starts_with_root = root
        .split('/')
        .filter(|segment| !segment.is_empty())
        .all(|expected| segments.next() == Some(expected));
    starts_with_root
        && segments
            .try_fold(0_usize, |depth, segment| match segment {
                ".." => depth.checked_sub(1),
                _ => Some(depth + 1),
            })
            .is_some()
}

#[cfg(test)]
mod tests;
