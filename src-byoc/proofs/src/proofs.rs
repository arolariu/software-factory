//! The proof list and its dispatch.

use std::{any::Any, collections::BTreeMap, panic::AssertUnwindSafe};

use factory_runner::engine::Engine;
use futures_util::FutureExt;

use crate::{
    context::ProofContext,
    platform,
    receipt::{self, ProofReceipt},
    sessions,
};

/// One of the design's proofs, and what it needs from the run.
pub struct Proof {
    pub id: u8,
    pub title: &'static str,
    pub needs_engine: bool,
    /// A Copilot grant from the device flow.
    pub needs_grant: bool,
    /// A disposable repository, from `--repo`.
    pub needs_repo: bool,
}

/// The proofs, as the design numbers and names them.
pub const PROOFS: [Proof; 10] = [
    Proof {
        id: 1,
        title: "The Rust SDK in a container",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
    Proof {
        id: 2,
        title: "Token refresh",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
    Proof {
        id: 3,
        title: "Hooks fail closed",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
    Proof {
        id: 4,
        title: "Resuming in a new container",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
    Proof {
        id: 5,
        title: "iroh paths",
        needs_engine: false,
        needs_grant: false,
        needs_repo: false,
    },
    Proof {
        id: 6,
        title: "Engines",
        needs_engine: true,
        needs_grant: false,
        needs_repo: false,
    },
    Proof {
        id: 7,
        title: "One account in parallel",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
    Proof {
        id: 8,
        title: "Safe git",
        needs_engine: true,
        needs_grant: true,
        needs_repo: true,
    },
    Proof {
        id: 9,
        title: "Pinned MCP tools",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
    Proof {
        id: 10,
        title: "A runner's Copilot grant",
        needs_engine: true,
        needs_grant: true,
        needs_repo: false,
    },
];

/// Proof `id`, if there's one.
pub fn proof(id: u8) -> Option<&'static Proof> {
    let proofs: &'static [Proof] = &PROOFS;
    proofs.iter().find(|proof| proof.id == id)
}

/// Runs Proof `id`, and returns its receipt. A proof fails without running when the run lacks
/// something it needs, and a proof that panics fails with the panic's message.
pub async fn run_proof(id: u8, ctx: &ProofContext) -> ProofReceipt {
    let Some(proof) = proof(id) else {
        return failed(id, "Unknown", None, format!("there is no Proof {id}"));
    };
    if let Some(need) = unmet_need(proof, ctx) {
        return failed(proof.id, proof.title, None, format!("it needs {need}"));
    }
    match AssertUnwindSafe(dispatch(proof, ctx)).catch_unwind().await {
        Ok(receipt) => receipt,
        Err(panic) => {
            let engine = ctx.engine.as_ref().filter(|_| proof.needs_engine);
            let problem = format!("the proof panicked: {}", panic_message(&*panic));
            failed(proof.id, proof.title, engine, problem)
        }
    }
}

/// What the run lacks that `proof` needs, if anything.
fn unmet_need(proof: &Proof, ctx: &ProofContext) -> Option<&'static str> {
    if proof.needs_engine && ctx.engine.is_none() {
        Some("a container engine")
    } else if proof.needs_grant && ctx.grant().is_none() {
        Some("a Copilot grant from the device flow")
    } else if proof.needs_repo && ctx.repo.is_none() {
        Some("--repo, a disposable repository")
    } else {
        None
    }
}

async fn dispatch(proof: &Proof, ctx: &ProofContext) -> ProofReceipt {
    // A proof's future can hold whole sessions, so it's kept on the heap.
    match proof.id {
        1 => Box::pin(sessions::proof_1(ctx)).await,
        2 => Box::pin(sessions::proof_2(ctx)).await,
        3 => Box::pin(sessions::proof_3(ctx)).await,
        4 => Box::pin(sessions::proof_4(ctx)).await,
        5 => Box::pin(platform::proof_5(ctx)).await,
        6 => Box::pin(platform::proof_6(ctx)).await,
        7 => Box::pin(platform::proof_7(ctx)).await,
        8 => Box::pin(platform::proof_8(ctx)).await,
        9 => Box::pin(sessions::proof_9(ctx)).await,
        10 => Box::pin(platform::proof_10(ctx)).await,
        _ => failed(proof.id, proof.title, None, "it has no implementation"),
    }
}

/// A failed receipt, observed now.
fn failed(
    id: u8,
    title: &str,
    engine: Option<&Engine>,
    problem: impl Into<String>,
) -> ProofReceipt {
    ProofReceipt {
        proof: id,
        title: title.to_owned(),
        passed: false,
        observed_at: receipt::now(),
        platform: receipt::platform(engine),
        evidence: BTreeMap::new(),
        problem: Some(problem.into()),
    }
}

fn panic_message(panic: &(dyn Any + Send)) -> &str {
    panic
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("it has no message")
}
