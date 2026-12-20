//! # sorng-mcp — Native MCP Server
//!
//! Loopback MCP server and desktop approval requests for SortOfRemote NG.
//!
//! ## Modules
//!
//! - **types** — MCP protocol types (JSON-RPC, Tool, Resource, Prompt, etc.)
//! - **protocol** — JSON-RPC message parsing, routing, and response building
//! - **transport** — Streamable HTTP request and response types
//! - **session** — MCP session lifecycle management
//! - **server** — Main MCP server start/stop/configure
//! - **tools** — Tool definitions (connection mgmt, SSH, SFTP, network, DB, system)
//! - **resources** — Resource definitions (connections, sessions, settings, logs)
//! - **prompts** — Prompt templates (troubleshoot, bulk command, audit)
//! - **auth** — API key / bearer token authentication
//! - **capabilities** — Server capability negotiation
//! - **logging** — MCP logging notifications
//! - **service** — Central McpService orchestrator + state
//! - **commands** — Tauri command handlers

pub mod auth;
pub mod capabilities;
mod catalog;
pub mod cef_requests;
mod desktop_shares;
mod listener;
pub mod logging;
mod modern;
pub mod prompts;
pub mod protocol;
pub mod resources;
pub mod server;
pub mod service;
mod session_channels;
mod vault;
mod automation;
mod documents;
pub mod session;
pub mod tools;
pub mod transport;
pub mod types;

pub use service::{McpService, McpServiceState};
pub use types::*;
