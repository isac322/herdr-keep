use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, decode_secret_key};
use russh::{ChannelMsg, Disconnect};

use crate::CoreError;

pub struct Client {
    pinned: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fp = server_public_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        let ok = self.pinned.as_deref() == Some(fp.as_str());
        *self.seen.lock().unwrap() = Some(fp);
        Ok(ok)
    }
}

pub type SshHandle = Handle<Client>;

pub struct Target<'a> {
    pub host: &'a str,
    pub port: u16,
    pub user: &'a str,
    pub private_key: &'a str,
    pub pinned_host_key: Option<&'a str>,
}

/// Dial, verify the pinned host key, and authenticate with the phone's key.
/// Returns the handle and the server's SHA256 host-key fingerprint.
pub async fn connect(t: Target<'_>) -> Result<(SshHandle, String), CoreError> {
    let key = decode_secret_key(t.private_key, None).map_err(|e| CoreError::Auth {
        detail: format!("bad private key: {e}"),
    })?;
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(10)),
        keepalive_max: 2,
        nodelay: true,
        ..Default::default()
    });
    let seen = Arc::new(Mutex::new(None));
    let handler = Client {
        pinned: t.pinned_host_key.map(str::to_owned),
        seen: seen.clone(),
    };
    let dial = client::connect(config, (t.host, t.port), handler);
    let res = tokio::time::timeout(Duration::from_secs(20), dial)
        .await
        .map_err(|_| CoreError::Connect {
            detail: format!("timed out reaching {}:{}", t.host, t.port),
        })?;
    let seen_fp = seen.lock().unwrap().clone();
    let mut handle = match res {
        Ok(h) => h,
        Err(e) => {
            return Err(match (seen_fp, t.pinned_host_key) {
                (Some(fp), None) => CoreError::HostKeyUnknown { fingerprint: fp },
                (Some(fp), Some(pin)) if fp != pin => CoreError::HostKeyMismatch {
                    expected: pin.to_owned(),
                    actual: fp,
                },
                _ => CoreError::Connect {
                    detail: e.to_string(),
                },
            });
        }
    };
    let fp = seen_fp.unwrap_or_default();
    let hash = handle
        .best_supported_rsa_hash()
        .await
        .map_err(|e| CoreError::Connect {
            detail: e.to_string(),
        })?
        .flatten();
    let auth = handle
        .authenticate_publickey(t.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
        .await
        .map_err(|e| CoreError::Auth {
            detail: e.to_string(),
        })?;
    if !auth.success() {
        return Err(CoreError::Auth {
            detail: format!(
                "{}@{} did not accept this phone's key; add it to ~/.ssh/authorized_keys",
                t.user, t.host
            ),
        });
    }
    Ok((handle, fp))
}

pub struct ExecResult {
    pub code: Option<u32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Run one command and collect its output (bounded by `timeout`).
pub async fn exec(
    handle: &SshHandle,
    cmd: &str,
    timeout: Duration,
) -> Result<ExecResult, CoreError> {
    let run = async {
        let mut ch = handle
            .channel_open_session()
            .await
            .map_err(CoreError::other)?;
        ch.exec(true, cmd).await.map_err(CoreError::other)?;
        let mut out = ExecResult {
            code: None,
            stdout: Vec::new(),
            stderr: Vec::new(),
        };
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } => out.stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, ext: 1 } => out.stderr.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => out.code = Some(exit_status),
                _ => {}
            }
        }
        Ok(out)
    };
    tokio::time::timeout(timeout, run)
        .await
        .map_err(|_| CoreError::Other {
            detail: format!("`{cmd}` timed out"),
        })?
}

pub async fn disconnect(handle: &SshHandle) {
    // A dead link must not hold up reconnecting.
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        handle.disconnect(Disconnect::ByApplication, "bye", "en"),
    )
    .await;
}
