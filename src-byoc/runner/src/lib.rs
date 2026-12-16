//! The runner's building blocks: it runs Software Factory sessions in session containers on the
//! requester's computer.

pub mod atomic;
pub mod canonical;
pub mod capacity;
pub mod cli;
pub mod control;
pub mod daemon;
pub mod doctor;
pub mod engine;
pub mod factory_tools;
pub mod gate;
pub mod git;
pub mod image;
pub mod keystore;
pub mod link_client;
pub mod pairing;
pub mod paths;
pub mod policy;
pub mod protocol;
pub mod service;
pub mod session;
pub mod session_manager;
pub mod settings;
pub mod ticket;
pub mod token;
pub mod ui;

#[cfg(test)]
mod test_support;
