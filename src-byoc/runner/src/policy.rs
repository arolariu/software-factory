//! The role policy: each role's built-in tools, scoped write containment, and the runner's
//! answers to permission requests.

use serde::{Deserialize, Serialize};

use crate::gate::ToolGate;

/// A session's role in a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Planner,
    Implementer,
    Reviewer,
    Merger,
}

impl Role {
    /// The canonical agent name inside the factory-bundled Open Plugin package for this role.
    pub fn default_agent_name(self) -> &'static str {
        match self {
            Role::Planner => "planner",
            Role::Implementer => "implementer",
            Role::Reviewer => "reviewer",
            Role::Merger => "merger",
        }
    }

    /// The read-only mount path of the factory-bundled Open Plugin package for this role inside
    /// the session container's `/loadout`.
    pub fn default_plugin_directory(self) -> &'static str {
        match self {
            Role::Planner => "/loadout/plugins/factory-planner",
            Role::Implementer => "/loadout/plugins/factory-implementer",
            Role::Reviewer => "/loadout/plugins/factory-reviewer",
            Role::Merger => "/loadout/plugins/factory-merger",
        }
    }
}

pub const READ_TOOLS: &[&str] = &["view", "glob", "grep"];
pub const SHELL_TOOLS: &[&str] = &["bash", "read_bash", "write_bash", "stop_bash", "list_bash"];
pub const WRITE_TOOLS: &[&str] = &["create", "edit", "apply_patch"];
pub const SHARED_TOOLS: &[&str] = &["skill", "task", "ask_user", "report_intent"];

/// The runtime's built-in tools that `role` gets. Every role reads and has write tools
/// (`Planner` and `Reviewer` are restricted to their allowed prefixes by [`decide_scoped`]), and
/// only implementers and mergers run a shell.
pub fn builtin_tools(role: Role) -> Vec<&'static str> {
    let groups: &[&[&'static str]] = match role {
        Role::Planner | Role::Reviewer => &[READ_TOOLS, WRITE_TOOLS, SHARED_TOOLS],
        Role::Implementer | Role::Merger => &[READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, SHARED_TOOLS],
    };
    groups.concat()
}

/// Allowed workspace write prefixes for [`Role::Planner`] and [`Role::Reviewer`] sessions (for
/// example `"docs/plans/issue-42/"` or `"/workspace/docs/plans/issue-42/"`). Any prefix containing
/// `..`, `.git`, `.github/workflows`, backslashes, or pointing outside `/workspace` is ignored.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WriteScope {
    pub allowed_prefixes: Vec<String>,
}

impl WriteScope {
    /// Whether `rel` (already normalized segments below `/workspace`) falls inside at least one
    /// valid prefix in [`Self::allowed_prefixes`].
    fn allows_relative_segments(&self, rel: &[&str]) -> bool {
        self.allowed_prefixes.iter().any(|prefix| {
            let Some((normalized, dir_only)) = normalize_allowed_prefix(prefix) else {
                return false;
            };
            if dir_only {
                rel.len() > normalized.len() && rel.starts_with(&normalized)
            } else {
                rel.starts_with(&normalized)
            }
        })
    }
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

/// Answers a permission request from a session of `role`, whose tools `gate` decides, with an
/// empty [`WriteScope`].
pub fn decide(role: Role, permission: &Permission, gate: &ToolGate) -> Decision {
    decide_scoped(role, permission, gate, &WriteScope::default())
}

/// Answers a permission request from a session of `role`, whose tools `gate` decides and whose
/// [`Role::Planner`] / [`Role::Reviewer`] file writes are restricted to `scope`.
pub fn decide_scoped(
    role: Role,
    permission: &Permission,
    gate: &ToolGate,
    scope: &WriteScope,
) -> Decision {
    match permission {
        Permission::Shell => match role {
            Role::Implementer | Role::Merger => Decision::Allow,
            Role::Planner => Decision::Deny("planners can't run shell commands".to_owned()),
            Role::Reviewer => Decision::Deny("reviewers can't run shell commands".to_owned()),
        },
        Permission::Write { path } => decide_write(role, path, scope),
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

fn decide_write(role: Role, path: &str, scope: &WriteScope) -> Decision {
    let Some(rel) = workspace_relative_segments(path) else {
        return Decision::Deny(format!("{path:?} is outside {WORKSPACE}"));
    };
    if let Some(reason) = forbidden_write_reason(&rel, path) {
        return Decision::Deny(reason);
    }
    match role {
        Role::Implementer | Role::Merger => Decision::Allow,
        Role::Planner | Role::Reviewer => {
            if scope.allows_relative_segments(&rel) {
                Decision::Allow
            } else {
                Decision::Deny(format!(
                    "{path:?} is outside this session's allowed write prefixes"
                ))
            }
        }
    }
}

/// Resolves an absolute path inside `/workspace` into normalized segments below `/workspace`.
/// Returns `None` if `path` is not absolute, starts with `//`, contains `\\` or NUL, does not
/// start with `/workspace`, or uses `..` to climb out of `/workspace`.
fn workspace_relative_segments(path: &str) -> Option<Vec<&str>> {
    if path.contains('\\') || path.contains('\0') || path.starts_with("//") {
        return None;
    }
    let path = path.strip_prefix('/')?;
    let mut segments = path
        .split('/')
        .filter(|segment| !matches!(*segment, "" | "."));
    if segments.next() != Some("workspace") {
        return None;
    }
    let mut rel = Vec::new();
    for segment in segments {
        if segment == ".." {
            rel.pop()?;
        } else {
            rel.push(segment);
        }
    }
    Some(rel)
}

/// Normalizes a prefix in [`WriteScope::allowed_prefixes`] into relative segments below
/// `/workspace`, returning `(segments, dir_only)`. Rejects empty prefixes, `..`, `.git`,
/// `.github/workflows`, backslashes, NUL bytes, and absolute paths outside `/workspace`.
fn normalize_allowed_prefix(prefix: &str) -> Option<(Vec<&str>, bool)> {
    if prefix.is_empty() || prefix.contains('\\') || prefix.contains('\0') {
        return None;
    }
    let dir_only = prefix.ends_with('/');
    let rel: Vec<&str> = if let Some(rest) = prefix.strip_prefix('/') {
        let mut segs = rest.split('/').filter(|s| !matches!(*s, "" | "."));
        if segs.next() != Some("workspace") {
            return None;
        }
        segs.collect()
    } else {
        prefix
            .split('/')
            .filter(|s| !matches!(*s, "" | "."))
            .collect()
    };
    if rel.is_empty() || rel.contains(&"..") || is_forbidden_write_target(&rel) {
        return None;
    }
    Some((rel, dir_only))
}

/// Whether `rel` targets `.git` (any segment) or `.github/workflows` (exact or descendant).
/// Case-insensitive comparison guards host bind-mounts on case-insensitive filesystems.
fn is_forbidden_write_target(rel: &[&str]) -> bool {
    rel.iter().any(|seg| seg.eq_ignore_ascii_case(".git"))
        || (rel.len() >= 2
            && rel[0].eq_ignore_ascii_case(".github")
            && rel[1].eq_ignore_ascii_case("workflows"))
}

fn forbidden_write_reason(rel: &[&str], path: &str) -> Option<String> {
    if rel.iter().any(|seg| seg.eq_ignore_ascii_case(".git")) {
        return Some(format!("writes to .git are not allowed ({path:?})"));
    }
    if rel.len() >= 2
        && rel[0].eq_ignore_ascii_case(".github")
        && rel[1].eq_ignore_ascii_case("workflows")
    {
        return Some(format!(
            "writes to .github/workflows are not allowed ({path:?})"
        ));
    }
    None
}

/// Whether `path` is an absolute POSIX path contained within the read-only `/loadout` mount.
pub(crate) fn is_within_loadout(path: &str) -> bool {
    inside(path, LOADOUT)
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
/// A `..` that would climb out of `root`, a NUL byte, a backslash, or a leading `//` makes the
/// path outside.
fn inside(path: &str, root: &str) -> bool {
    if path.contains('\0') || path.contains('\\') || path.starts_with("//") {
        return false;
    }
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
