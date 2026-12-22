//! Rust core for the Keep Android client.
//!
//! Everything that is protocol- or terminal-shaped lives here so a future iOS
//! client can reuse it through the same UniFFI surface:
//! - one SSH connection per machine (`russh`, platform signer, pinned host key),
//! - herdr-core over `hc connect` in framed mode (JSON-RPC, events, attach streams),
//! - herdr-keepd v3 NDJSON over the daemon's Unix socket (direct-streamlocal),
//! - a terminal engine (`alacritty_terminal`) that turns attach bytes into frames.

mod hc;
mod keepd;
mod keys;
mod lines;
mod machine;
mod ssh;
mod term;

use std::sync::LazyLock;

pub use machine::{
    AttachRequest, ConnectInfo, ExecOutput, Machine, MachineConfig, MachineListener,
};
pub use term::{
    TermFrame, TermKey, TermLine, TermRun, TermTheme, TerminalListener, TerminalSession,
};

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
