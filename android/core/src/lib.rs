//! Rust core for the Keep Android client.
//!
//! Everything that is protocol- or terminal-shaped lives here so a future iOS
//! client can reuse it through the same UniFFI surface:
//! - one SSH connection per machine (`russh`, platform signer, pinned host key),
//! - herdr-core over `hc connect` in framed mode (JSON-RPC, events, attach streams),
//! - herdr-keepd v3 NDJSON over the daemon's Unix socket (direct-streamlocal),
//! - a terminal engine (`alacritty_terminal`) that turns attach bytes into frames,
//! - Keep's rules: the state of all machines, threads, projects, order, titles, alerts
//!   and commands. An app only draws them and supplies words, storage and platform facts.

mod commands;
mod hc;
mod hub;
mod keepd;
mod keys;
mod launch;
mod lines;
mod list;
mod machine;
mod model;
mod projects;
mod snooze;
mod ssh;
mod starts;
mod state;
mod term;
mod titles;

use std::sync::LazyLock;

pub use commands::{FolderEntry, FolderPage, NewThread, SessionCommand, ThreadMode, ThreadStep};
pub use hub::{
    Alert, AlertKind, AlertTracker, CoreRoute, HubCounts, HubView, MachineInput, MachineName,
    derive_hub, machine_color_indices,
};
pub use launch::{
    Launch, LaunchPlace, LaunchSpot, LaunchStart, LaunchTarget, LaunchTargets, launch_agent,
    launch_match, launch_spot,
};
pub use list::{ListWording, ThreadBuckets, ThreadList, ThreadRow};
pub use machine::{
    AttachRequest, ConnectInfo, KeepdInfo, Machine, MachineConfig, MachineListener,
    reconnect_delay_ms,
};
pub use model::{
    Attention, ChildAgent, PullRequest, Session, Shelf, ThreadAction, ThreadMark, ThreadTab,
};
pub use projects::{
    Project, ProjectFavicon, ProjectGrouping, UnifiedProject, folder_name, parent_folder,
    project_grouping, same_folder,
};
pub use snooze::{SnoozePreset, custom_snooze};
pub use starts::{StartedThread, Starts, can_take_back};
pub use state::{GridSize, MachineState, StateListener};
pub use term::{
    TermFrame, TermKey, TermLine, TermRun, TermTheme, TerminalEnd, TerminalListener,
    TerminalSession,
};
pub use titles::{AgentInfo, known_agents};

uniffi::setup_scaffolding!();

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum CoreError {
    /// The server presented a host key that is not pinned yet.
    #[error("unknown host key {fingerprint}")]
    HostKeyUnknown { fingerprint: String },
    /// The server presented a different host key than the pinned one.
    #[error("host key changed: expected {expected}, got {actual}")]
    HostKeyMismatch { expected: String, actual: String },
    #[error("authentication failed: {detail}")]
    Auth { detail: String },
    #[error("unlock the device SSH key to connect")]
    KeyLocked,
    #[error("the device SSH key is unavailable")]
    KeyUnavailable,
    #[error("connection failed: {detail}")]
    Connect { detail: String },
    /// A JSON-RPC or keepd error with its stable kind/code.
    #[error("{kind}: {detail}")]
    Rpc { kind: String, detail: String },
    #[error("not available: {detail}")]
    Unavailable { detail: String },
    /// The old key isn't in the `~/.ssh/authorized_keys` file Keep can edit, or
    /// the server still accepts it from somewhere else.
    #[error("the old SSH key must be removed on the machine itself")]
    LegacyKeyUnmanaged,
    #[error("cannot start the thread: {step:?}")]
    NewThread { step: ThreadStep },
    #[error("connection closed")]
    Closed,
    #[error("{detail}")]
    Other { detail: String },
}

impl CoreError {
    pub(crate) fn other(e: impl std::fmt::Display) -> Self {
        CoreError::Other {
            detail: e.to_string(),
        }
    }
}

impl From<uniffi::UnexpectedUniFFICallbackError> for CoreError {
    fn from(_error: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::KeyUnavailable
    }
}

static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("keep-core")
        .enable_all()
        .build()
        .expect("tokio runtime")
});

pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
    &RUNTIME
}

/// Initialise logging once (Android logcat tag `KeepCore`).
#[uniffi::export]
pub fn init_core() {
    #[cfg(target_os = "android")]
    {
        android_logger::init_once(
            android_logger::Config::default()
                .with_max_level(log::LevelFilter::Info)
                // Dependencies may log endpoints or remote text.
                .with_filter(
                    android_logger::FilterBuilder::new()
                        .filter_module(env!("CARGO_CRATE_NAME"), log::LevelFilter::Info)
                        .build(),
                )
                .with_tag("KeepCore"),
        );
    }
    let _ = runtime();
}

pub use keys::{KeySigner, encode_device_public_key};
