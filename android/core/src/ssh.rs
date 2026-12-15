use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, AuthResult, Handle};
use russh::keys::agent::AgentIdentity;
use russh::keys::{
    Algorithm, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate, decode_secret_key,
};
use russh::{ChannelMsg, Disconnect, Signer};

use crate::keys::{DEVICE_KEY_ALGORITHM, append_device_signature};
use crate::{CoreError, KeySigner};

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
    pub pinned_host_key: Option<&'a str>,
}

struct ExternalSigner(Arc<dyn KeySigner>);

impl ExternalSigner {
    async fn platform_sign(&self, data: Vec<u8>) -> Result<Vec<u8>, CoreError> {
        let signer = self.0.clone();
        tokio::task::spawn_blocking(move || signer.sign(data))
            .await
            .map_err(CoreError::other)?
    }
}

impl From<russh::SendError> for CoreError {
    fn from(error: russh::SendError) -> Self {
        Self::Connect {
            detail: error.to_string(),
        }
    }
}

impl Signer for ExternalSigner {
    type Error = CoreError;

    async fn auth_sign(
        &mut self,
        _key: &AgentIdentity,
        _hash_alg: Option<HashAlg>,
        mut to_sign: Vec<u8>,
    ) -> Result<Vec<u8>, CoreError> {
        let der = self.platform_sign(to_sign.clone()).await?;
        // russh takes the original userauth payload with one SSH string appended.
        append_device_signature(&mut to_sign, &der)?;
        Ok(to_sign)
    }
}

async fn dial(t: &Target<'_>) -> Result<(SshHandle, String), CoreError> {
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
    let handle = match res {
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
    Ok((handle, seen_fp.unwrap_or_default()))
}

fn device_public_key(signer: &dyn KeySigner) -> Result<PublicKey, CoreError> {
    let key = PublicKey::from_openssh(&signer.public_key_openssh()?).map_err(CoreError::other)?;
    if key.algorithm() != DEVICE_KEY_ALGORITHM {
        return Err(CoreError::other("expected an ECDSA P-256 device key"));
    }
    Ok(key)
}

/// Dial, verify the host pin, and try the legacy key only if the device key is rejected.
pub async fn connect(
    t: Target<'_>,
    signer: Arc<dyn KeySigner>,
    legacy_key: Option<&str>,
) -> Result<(SshHandle, String, bool), CoreError> {
    let (mut handle, fp) = dial(&t).await?;
    let device_key = device_public_key(signer.as_ref())?;
    let mut signer = ExternalSigner(signer);
    let auth = handle
        .authenticate_publickey_with(t.user, device_key, None, &mut signer)
        .await?;
    if auth.success() {
        return Ok((handle, fp, false));
    }
    if handle.is_closed() {
        return Err(CoreError::Connect {
            detail: "connection closed during SSH authentication".into(),
        });
    }
    if matches!(
        auth,
        AuthResult::Failure {
            partial_success: true,
            ..
        }
    ) {
        return Err(CoreError::Auth {
            detail: "the server requires another SSH authentication method".into(),
        });
    }
    if let Some(legacy_key) = legacy_key {
        // A rejected key offer may never call auth_sign. Recheck authorization
        // before using the migration key in case the window expired during dial.
        signer.platform_sign(Vec::new()).await?;
        let key = decode_secret_key(legacy_key, None).map_err(|e| CoreError::Auth {
            detail: format!("invalid legacy key: {e}"),
        })?;
        let auth = handle
            .authenticate_publickey(t.user, PrivateKeyWithHashAlg::new(Arc::new(key), None))
            .await
            .map_err(|e| CoreError::Auth {
                detail: e.to_string(),
            })?;
        if auth.success() {
            return Ok((handle, fp, true));
        }
    }
    Err(CoreError::Auth {
        detail: format!(
            "{}@{} did not accept this phone's key; add it to ~/.ssh/authorized_keys",
            t.user, t.host
        ),
    })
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

/// Install the device key over the old connection, then remove the old key only
/// over a second, freshly authenticated connection using the device key alone.
pub async fn switch_key(
    live: &SshHandle,
    t: Target<'_>,
    signer: Arc<dyn KeySigner>,
    legacy_public_key: &str,
) -> Result<(), CoreError> {
    let legacy = PublicKey::from_openssh(legacy_public_key).map_err(CoreError::other)?;
    if legacy.algorithm() != Algorithm::Ed25519 {
        return Err(CoreError::other("expected an Ed25519 legacy key"));
    }
    let legacy = legacy.to_openssh().map_err(CoreError::other)?;
    let device = device_public_key(signer.as_ref())?
        .to_openssh()
        .map_err(CoreError::other)?;
    let (old_type, old_blob) = key_fields(&legacy);
    let (new_type, new_blob) = key_fields(&device);
    let args = [old_type, old_blob, new_type, new_blob, &device]
        .map(shell_quote)
        .join(" ");
    let script = shell_quote(AUTHORIZED_KEYS_EDITOR);

    edit_authorized_keys(live, &format!("sh -c {script} keep-ssh add {args}")).await?;
    let (verified, _, _) = connect(t, signer, None).await?;
    let result =
        edit_authorized_keys(&verified, &format!("sh -c {script} keep-ssh remove {args}")).await;
    disconnect(&verified).await;
    result
}

fn key_fields(key: &str) -> (&str, &str) {
    let mut fields = key.split_ascii_whitespace();
    // Both fields come from PublicKey::to_openssh, not from an unparsed line.
    (fields.next().unwrap(), fields.next().unwrap())
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

async fn edit_authorized_keys(handle: &SshHandle, cmd: &str) -> Result<(), CoreError> {
    let result = exec(handle, cmd, Duration::from_secs(20)).await?;
    if result.code == Some(0) {
        Ok(())
    } else {
        Err(CoreError::other(format!(
            "could not update ~/.ssh/authorized_keys: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        )))
    }
}

// Compare key type and blob, not comments. Carry legacy restrictions onto the
// new entry; don't mistake words in a comment or quoted option for a key.
const AUTHORIZED_KEYS_EDITOR: &str = r#"
set -eu
umask 077
dir=${HOME:?}/.ssh
file=$dir/authorized_keys
mkdir -p "$dir"
if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
    echo 'authorized_keys is not a regular file' >&2
    exit 1
fi
input=/dev/null
if [ -f "$file" ]; then input=$file; fi
edit() {
    awk -v mode="$1" -v old_type="$2" -v old_blob="$3" \
        -v new_type="$4" -v new_blob="$5" -v new_line="$6" '
        {
            line = $0
            sub(/^[[:space:]]+/, "", line)
            legacy = 0
            if (line != "" && line !~ /^#/) {
                split(line, field, /[[:space:]]+/)
                prefix = ""
                if (field[1] != old_type && field[1] != new_type &&
                    match(line, /^([^"[:space:]]|"([^"\\]|\\.)*")+[[:space:]]+/)) {
                    prefix = substr(line, 1, RLENGTH)
                    split(substr(line, RLENGTH + 1), field, /[[:space:]]+/)
                }
                legacy = field[1] == old_type && field[2] == old_blob
                if (legacy) options[prefix] = 1
                if (field[1] == new_type && field[2] == new_blob) installed = 1
            }
            if (mode == "remove" && !legacy) print
        }
        END {
            if (mode == "add" && !installed) {
                for (prefix in options) {
                    print prefix new_line
                    count++
                }
                if (!count) print new_line
            }
        }' "$input"
}
if [ "$1" = add ]; then
    additions=$(edit "$@")
    if [ -n "$additions" ]; then
        # Separate the new entry even if the last existing line has no newline.
        if [ -s "$file" ]; then printf '\n' >> "$file"; fi
        printf '%s\n' "$additions" >> "$file"
    fi
else
    tmp=$(mktemp "$dir/.keep-authorized-keys.XXXXXXXX")
    trap 'rm -f "$tmp"' 0
    edit "$@" > "$tmp"
    if ! cmp -s "$input" "$tmp"; then mv "$tmp" "$file"; fi
fi
"#;

pub async fn disconnect(handle: &SshHandle) {
    // A dead link must not hold up reconnecting.
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        handle.disconnect(Disconnect::ByApplication, "bye", "en"),
    )
    .await;
}
