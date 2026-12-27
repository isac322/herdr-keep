use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, AuthResult, Handle};
use russh::keys::agent::AgentIdentity;
use russh::keys::{
    Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate,
    decode_secret_key,
};
use russh::{ChannelMsg, Disconnect, MethodKind, Signer};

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

#[derive(Clone, Copy)]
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
    let mut config = client::Config::default();
    config.inactivity_timeout = None;
    config.keepalive_interval = Some(Duration::from_secs(10));
    config.keepalive_max = 2;
    config.nodelay = true;
    let config = Arc::new(config);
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

/// The commands Keep runs print at most a few KiB.
const MAX_EXEC_OUTPUT: usize = 4 * 1024 * 1024;

/// Run one command and collect its output (bounded by `timeout` and `MAX_EXEC_OUTPUT`).
pub async fn exec(
    handle: &SshHandle,
    cmd: &str,
    timeout: Duration,
) -> Result<ExecResult, CoreError> {
    let timed_out = |_| CoreError::other(format!("`{cmd}` timed out"));
    let deadline = tokio::time::Instant::now() + timeout;
    let mut ch = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(timed_out)?
        .map_err(CoreError::other)?;
    let run = async {
        ch.exec(true, cmd).await.map_err(CoreError::other)?;
        let mut out = ExecResult {
            code: None,
            stdout: Vec::new(),
            stderr: Vec::new(),
        };
        while let Some(msg) = ch.wait().await {
            let (kept, data) = match msg {
                ChannelMsg::Data { data } => (&mut out.stdout, data),
                ChannelMsg::ExtendedData { data, ext: 1 } => (&mut out.stderr, data),
                ChannelMsg::ExitStatus { exit_status } => {
                    out.code = Some(exit_status);
                    continue;
                }
                _ => continue,
            };
            kept.extend_from_slice(&data);
            if out.stdout.len() + out.stderr.len() > MAX_EXEC_OUTPUT {
                return Err(CoreError::other("the command printed too much output"));
            }
        }
        Ok(out)
    };
    let result = tokio::time::timeout_at(deadline, run)
        .await
        .map_err(timed_out)
        .flatten();
    if result.is_err() {
        // Dropping a channel leaves it open, and sshd limits how many one connection may have.
        let _ = ch.close().await;
    }
    result
}

/// Install the device key over the old connection, remove the old key only over a
/// second, freshly authenticated connection using the device key alone, then
/// check that the server really rejects the old key.
pub async fn switch_key(
    live: &SshHandle,
    t: Target<'_>,
    signer: Arc<dyn KeySigner>,
    legacy_private_key: &str,
) -> Result<(), CoreError> {
    let legacy_key = decode_secret_key(legacy_private_key, None).map_err(CoreError::other)?;
    if legacy_key.algorithm() != Algorithm::Ed25519 {
        return Err(CoreError::other("expected an Ed25519 legacy key"));
    }
    let legacy = legacy_key
        .public_key()
        .to_openssh()
        .map_err(CoreError::other)?;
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
    result?;
    if accepts_key(&t, legacy_key).await? {
        return Err(CoreError::LegacyKeyUnmanaged);
    }
    Ok(())
}

async fn accepts_key(t: &Target<'_>, key: PrivateKey) -> Result<bool, CoreError> {
    let (mut handle, _) = dial(t).await?;
    let auth = handle
        .authenticate_publickey(t.user, PrivateKeyWithHashAlg::new(Arc::new(key), None))
        .await;
    disconnect(&handle).await;
    key_verdict(&auth.map_err(CoreError::other)?).ok_or_else(|| CoreError::Connect {
        detail: "the server did not say whether it still accepts the old key".into(),
    })
}

/// Whether the server accepts the offered key; None if it never gave an answer about it.
fn key_verdict(auth: &AuthResult) -> Option<bool> {
    match auth {
        AuthResult::Success
        | AuthResult::Failure {
            partial_success: true,
            ..
        } => Some(true),
        // russh also reports a dropped connection as a failure, with no methods left.
        // A rejection of this key still offers public-key authentication.
        AuthResult::Failure {
            remaining_methods, ..
        } => remaining_methods
            .contains(&MethodKind::PublicKey)
            .then_some(false),
    }
}

fn key_fields(key: &str) -> (&str, &str) {
    let mut fields = key.split_ascii_whitespace();
    // Both fields come from PublicKey::to_openssh, not from an unparsed line.
    (fields.next().unwrap(), fields.next().unwrap())
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

async fn edit_authorized_keys(handle: &SshHandle, cmd: &str) -> Result<(), CoreError> {
    let result = exec(handle, cmd, Duration::from_secs(20)).await?;
    match result.code {
        Some(0) => Ok(()),
        Some(UNMANAGED) => Err(CoreError::LegacyKeyUnmanaged),
        _ => Err(CoreError::other(format!(
            "could not update ~/.ssh/authorized_keys: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        ))),
    }
}

/// The editor's exit code when it can't see the restrictions on the old key.
const UNMANAGED: u32 = 3;

// Compare key type and blob, not comments. Carry legacy restrictions onto the
// new entry; don't mistake words in a comment or quoted option for a key.
// Without a legacy entry to copy them from, never add an unrestricted key.
const AUTHORIZED_KEYS_EDITOR: &str = r#"
set -eu
umask 077
dir=${HOME:?}/.ssh
file=$dir/authorized_keys
if [ -L "$file" ] || [ ! -f "$file" ]; then exit 3; fi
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
                if (!count) exit 3
            }
        }' "$file"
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
    if ! cmp -s "$file" "$tmp"; then mv "$tmp" "$file"; fi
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;

    use russh::keys::ssh_key::private::Ed25519Keypair;
    use tokio::net::TcpListener;

    const OLD: &str = "ssh-ed25519 OLDBLOB";
    const NEW: &str = "ecdsa-sha2-nistp256 NEWBLOB phone";

    /// A throwaway home directory for the editor script.
    struct Home(PathBuf);

    impl Home {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("keep-ssh-{}-{name}", std::process::id()));
            fs::create_dir_all(dir.join(".ssh")).unwrap();
            Home(dir)
        }

        fn keys(&self) -> PathBuf {
            self.0.join(".ssh/authorized_keys")
        }

        fn edit(&self, mode: &str) -> Option<i32> {
            Command::new("sh")
                .args(["-c", AUTHORIZED_KEYS_EDITOR, "keep-ssh", mode])
                .args(["ssh-ed25519", "OLDBLOB", "ecdsa-sha2-nistp256", "NEWBLOB"])
                .arg(NEW)
                .env("HOME", &self.0)
                .status()
                .unwrap()
                .code()
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct Server;

    impl russh::server::Handler for Server {
        type Error = russh::Error;
    }

    /// The device key must not be offered to a host that isn't trusted.
    struct NeverAsked;

    impl KeySigner for NeverAsked {
        fn public_key_openssh(&self) -> Result<String, CoreError> {
            panic!("offered the device key")
        }

        fn sign(&self, _data: Vec<u8>) -> Result<Vec<u8>, CoreError> {
            panic!("signed for an untrusted host")
        }
    }

    // Guards: I11
    #[tokio::test]
    async fn only_the_pinned_host_key_is_trusted() {
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]));
        let actual = key.fingerprint(HashAlg::Sha256).to_string();
        let mut config = russh::server::Config::default();
        config.keys = vec![key];
        let config = Arc::new(config);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(russh::server::run_stream(config.clone(), stream, Server));
            }
        });
        let target = |pinned_host_key| Target {
            host: "127.0.0.1",
            port,
            user: "me",
            pinned_host_key,
        };

        let old = "SHA256:the-key-trusted-before";
        let changed = connect(target(Some(old)), Arc::new(NeverAsked), None).await;
        assert!(
            matches!(&changed, Err(CoreError::HostKeyMismatch { expected, actual: seen })
                if expected == old && *seen == actual)
        );
        let first = connect(target(None), Arc::new(NeverAsked), None).await;
        assert!(
            matches!(&first, Err(CoreError::HostKeyUnknown { fingerprint }) if *fingerprint == actual)
        );
        assert_eq!(dial(&target(Some(&actual))).await.unwrap().1, actual);
    }

    #[test]
    fn migration_copies_restrictions_and_removes_only_the_old_entry() {
        let home = Home::new("copy");
        let options = r#"from="10.0.0.0/8",command="echo \"ssh-ed25519 OLDBLOB\"",no-pty "#;
        let other = "ssh-ed25519 OTHER ssh-ed25519 OLDBLOB";
        // No trailing newline: the new entry must still start on its own line.
        fs::write(home.keys(), format!("# keys\n{other}\n{options}{OLD} me")).unwrap();

        assert_eq!(home.edit("add"), Some(0));
        assert_eq!(home.edit("add"), Some(0));
        let added = fs::read_to_string(home.keys()).unwrap();
        assert_eq!(added.matches("NEWBLOB").count(), 1);

        assert_eq!(home.edit("remove"), Some(0));
        assert_eq!(
            fs::read_to_string(home.keys()).unwrap(),
            format!("# keys\n{other}\n{options}{NEW}\n")
        );
    }

    #[test]
    fn migration_adds_nothing_without_the_old_entry() {
        let unmanaged = Some(UNMANAGED as i32);
        let home = Home::new("unmanaged");
        assert_eq!(home.edit("add"), unmanaged);
        assert!(!home.keys().exists());

        let decoys = format!("# {OLD}\nssh-ed25519 OTHER {OLD}\n");
        fs::write(home.keys(), &decoys).unwrap();
        assert_eq!(home.edit("add"), unmanaged);
        assert_eq!(fs::read_to_string(home.keys()).unwrap(), decoys);

        let real = home.0.join("managed");
        fs::rename(home.keys(), &real).unwrap();
        std::os::unix::fs::symlink(&real, home.keys()).unwrap();
        fs::write(&real, OLD).unwrap();
        assert_eq!(home.edit("add"), unmanaged);
        assert_eq!(fs::read_to_string(&real).unwrap(), OLD);
    }

    #[test]
    fn only_an_explicit_rejection_proves_the_old_key_is_gone() {
        let failure = |methods: &[MethodKind], partial_success| AuthResult::Failure {
            remaining_methods: methods.into(),
            partial_success,
        };
        assert_eq!(key_verdict(&AuthResult::Success), Some(true));
        assert_eq!(
            key_verdict(&failure(&[MethodKind::Password], true)),
            Some(true)
        );
        assert_eq!(
            key_verdict(&failure(&[MethodKind::PublicKey], false)),
            Some(false)
        );
        // What russh returns when the connection drops mid-request.
        assert_eq!(key_verdict(&failure(&[], false)), None);
        assert_eq!(key_verdict(&failure(&[MethodKind::Password], false)), None);
    }

    #[test]
    fn a_device_key_installed_by_hand_is_left_alone() {
        let home = Home::new("installed");
        fs::write(home.keys(), format!("{NEW}\n")).unwrap();
        assert_eq!(home.edit("add"), Some(0));
        assert_eq!(home.edit("remove"), Some(0));
        assert_eq!(fs::read_to_string(home.keys()).unwrap(), format!("{NEW}\n"));
    }

    #[test]
    fn quoted_values_reach_the_shell_unchanged() {
        for value in ["/run/o'brien/$(id).sock", "a b;`c` \\ \"d\"\n'"] {
            let out = Command::new("sh")
                .args(["-c", &format!("printf %s {}", shell_quote(value))])
                .output()
                .unwrap();
            assert_eq!(String::from_utf8(out.stdout).unwrap(), value);
        }
    }
}
