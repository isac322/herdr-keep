use crate::config::{write_atomic_private, DaemonPaths};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use tar::{Archive, Builder, EntryType, Header};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamTokenRecord {
    pub token: String,
    pub transfer_id: String,
    pub kind: String,
    pub expected_sha256: String,
    pub total_bytes: u64,
    pub staged_path: String,
    pub created_at_ms: i64,
    #[serde(default)]
    pub completed: bool,
}

#[derive(Clone, Debug)]
pub struct ArchiveEntrySpec {
    pub rel_path: String,
    pub src_path: PathBuf,
    pub mode: u32,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut file =
        File::open(path).map_err(|e| format!("open {} for sha256: {}", path.display(), e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read {} for sha256: {}", path.display(), e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, hex::encode(hasher.finalize())))
}

pub fn validate_archive_rel_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(format!("invalid archive entry path {:?}", raw));
    }
    if trimmed.starts_with('/') {
        return Err(format!("absolute archive entry rejected: {:?}", raw));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(&trimmed).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.starts_with("._") || s == ".DS_Store" {
                    return Err(format!("appledouble/metadata entry skipped: {:?}", raw));
                }
                if s.contains(':') && out.as_os_str().is_empty() {
                    return Err(format!("drive prefix rejected in archive path {:?}", raw));
                }
                out.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("unsafe archive traversal rejected: {:?}", raw));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(format!("empty archive path {:?}", raw));
    }
    Ok(out)
}

/// Packages entries into a deterministic, stripped, pure-Rust `.tar.gz` archive (no AppleDouble,
/// UID=0, zero xattrs) and returns `(byte_len, sha256_hex)`.
pub fn pack_tar_gz(entries: &[ArchiveEntrySpec], out_tgz: &Path) -> Result<(u64, String), String> {
    if let Some(parent) = out_tgz.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let tmp = out_tgz.with_extension("tgz.part");
    {
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| format!("create {}: {}", tmp.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        let enc = GzEncoder::new(file, Compression::default());
        let mut tar = Builder::new(enc);
        tar.follow_symlinks(false);
        for spec in entries {
            let safe_rel = validate_archive_rel_path(&spec.rel_path)?;
            if !spec.src_path.is_file() {
                continue;
            }
            let meta = fs::symlink_metadata(&spec.src_path)
                .map_err(|e| format!("stat {}: {}", spec.src_path.display(), e))?;
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "refusing to pack symlink inside archive: {}",
                    spec.src_path.display()
                ));
            }
            let mut f = File::open(&spec.src_path)
                .map_err(|e| format!("open {}: {}", spec.src_path.display(), e))?;
            let mut hdr = Header::new_ustar();
            hdr.set_size(meta.len());
            hdr.set_mode(spec.mode & 0o777);
            hdr.set_uid(0);
            hdr.set_gid(0);
            hdr.set_mtime(0);
            hdr.set_entry_type(EntryType::Regular);
            hdr.set_cksum();
            tar.append_data(&mut hdr, &safe_rel, &mut f)
                .map_err(|e| format!("append tar {}: {}", safe_rel.display(), e))?;
        }
        let enc = tar
            .into_inner()
            .map_err(|e| format!("finish tar {}: {}", tmp.display(), e))?;
        enc.finish()
            .map_err(|e| format!("finish gzip {}: {}", tmp.display(), e))?;
    }
    fs::rename(&tmp, out_tgz).map_err(|e| format!("rename {}: {}", out_tgz.display(), e))?;
    sha256_file(out_tgz)
}

/// Extracts a `.tar.gz` archive safely inside `dest_dir`, rejecting symlinks, hardlinks, and
/// any traversal escaping `dest_dir`, while enforcing private file permissions (`force_mode`).
pub fn unpack_tar_gz_safe(
    tgz_path: &Path,
    dest_dir: &Path,
    force_mode: Option<u32>,
) -> Result<Vec<PathBuf>, String> {
    let _ = force_mode;
    fs::create_dir_all(dest_dir).map_err(|e| format!("mkdir {}: {}", dest_dir.display(), e))?;
    let canon_dest = dest_dir
        .canonicalize()
        .map_err(|e| format!("canonicalize {}: {}", dest_dir.display(), e))?;

    let f = File::open(tgz_path).map_err(|e| format!("open {}: {}", tgz_path.display(), e))?;
    let gz = GzDecoder::new(f);
    let mut archive = Archive::new(gz);
    let mut extracted = Vec::new();
    let entries = archive
        .entries()
        .map_err(|e| format!("read archive {}: {}", tgz_path.display(), e))?;

    for item in entries {
        let mut entry = item.map_err(|e| format!("corrupt tar entry: {}", e))?;
        let etype = entry.header().entry_type();
        if etype.is_symlink() || etype.is_hard_link() {
            return Err("symlinks and hardlinks are forbidden in handoff archives".into());
        }
        if !etype.is_file() {
            continue;
        }
        let raw_path = entry
            .path()
            .map_err(|e| format!("invalid archive entry path: {}", e))?
            .to_string_lossy()
            .into_owned();
        if Path::new(&raw_path)
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("._") || n == ".DS_Store")
        {
            continue;
        }
        let rel = validate_archive_rel_path(&raw_path)?;
        let out_path = canon_dest.join(&rel);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
            let canon_parent = parent
                .canonicalize()
                .map_err(|e| format!("canonicalize {}: {}", parent.display(), e))?;
            if !canon_parent.starts_with(&canon_dest) {
                return Err(format!("zip-slip target escaped destination: {:?}", rel));
            }
        }
        if let Ok(existing_meta) = fs::symlink_metadata(&out_path) {
            if existing_meta.file_type().is_symlink() {
                return Err(format!("refusing to extract over symlink: {:?}", rel));
            }
        }
        let mut out_file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&out_path)
            .map_err(|e| format!("write {}: {}", out_path.display(), e))?;
        io::copy(&mut entry, &mut out_file)
            .map_err(|e| format!("extract {}: {}", out_path.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let orig_mode = entry.header().mode().unwrap_or(0o600);
            let target_mode =
                force_mode.unwrap_or(if orig_mode & 0o111 != 0 { 0o700 } else { 0o600 });
            let _ = out_file.set_permissions(fs::Permissions::from_mode(target_mode));
        }
        extracted.push(out_path);
    }
    Ok(extracted)
}

pub fn generate_stream_token_hex() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn streams_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("handoff-streams")
}

pub fn token_record_path(state_dir: &Path, token: &str) -> Result<PathBuf, String> {
    let clean = token.trim();
    if clean.is_empty() || !clean.chars().all(|c| c.is_ascii_hexdigit()) || clean.len() > 128 {
        return Err("invalid handoff stream token".into());
    }
    Ok(streams_dir(state_dir).join(format!("{}.json", clean)))
}

pub fn staged_artifact_path(
    state_dir: &Path,
    transfer_id: &str,
    kind: &str,
) -> Result<PathBuf, String> {
    let clean_id: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let clean_kind: String = kind
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean_id.is_empty() || clean_kind.is_empty() {
        return Err("invalid transfer_id or artifact kind".into());
    }
    Ok(streams_dir(state_dir)
        .join(clean_id)
        .join(format!("{}.bin", clean_kind)))
}

pub fn prepare_stream_token(
    state_dir: &Path,
    transfer_id: &str,
    kind: &str,
    expected_sha256: &str,
    total_bytes: u64,
) -> Result<StreamTokenRecord, String> {
    let token = generate_stream_token_hex();
    let staged_path = staged_artifact_path(state_dir, transfer_id, kind)?;
    if let Some(parent) = staged_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let rec = StreamTokenRecord {
        token: token.clone(),
        transfer_id: transfer_id.to_string(),
        kind: kind.to_string(),
        expected_sha256: expected_sha256.trim().to_ascii_lowercase(),
        total_bytes,
        staged_path: staged_path.to_string_lossy().into_owned(),
        created_at_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        completed: false,
    };
    let tpath = token_record_path(state_dir, &token)?;
    let bytes = serde_json::to_vec(&rec).map_err(|e| e.to_string())?;
    write_atomic_private(&tpath, &bytes).map_err(|e| format!("write token: {}", e))?;
    Ok(rec)
}

pub fn append_stream_chunk(
    state_dir: &Path,
    token: &str,
    offset: u64,
    data_hex: &str,
    is_last: bool,
) -> Result<(u64, bool), String> {
    let tpath = token_record_path(state_dir, token)?;
    let raw = fs::read(&tpath).map_err(|_| "unknown or expired stream token".to_string())?;
    let mut rec: StreamTokenRecord =
        serde_json::from_slice(&raw).map_err(|e| format!("corrupt token record: {}", e))?;
    if rec.completed {
        return Err("stream token already finalized".into());
    }
    let bytes = hex::decode(data_hex.trim()).map_err(|e| format!("invalid hex chunk: {}", e))?;
    let dest = PathBuf::from(&rec.staged_path);
    let partial = dest.with_extension("bin.part");
    if offset == 0 && partial.exists() {
        let _ = fs::remove_file(&partial);
    }
    let current_len = partial.metadata().map(|m| m.len()).unwrap_or(0);
    if current_len != offset {
        return Err(format!(
            "chunk offset mismatch: expected {}, got {}",
            current_len, offset
        ));
    }
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&partial)
        .map_err(|e| format!("open partial: {}", e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = f.set_permissions(fs::Permissions::from_mode(0o600));
    }
    f.write_all(&bytes)
        .map_err(|e| format!("write partial: {}", e))?;
    drop(f);
    let next_len = current_len + bytes.len() as u64;
    if is_last {
        let (actual_len, actual_sha) = sha256_file(&partial)?;
        if !rec.expected_sha256.is_empty() && actual_sha != rec.expected_sha256 {
            let _ = fs::remove_file(&partial);
            return Err(format!(
                "sha256 mismatch: expected {}, got {}",
                rec.expected_sha256, actual_sha
            ));
        }
        fs::rename(&partial, &dest).map_err(|e| format!("finalize staged file: {}", e))?;
        rec.completed = true;
        rec.total_bytes = actual_len;
        let updated = serde_json::to_vec(&rec).map_err(|e| e.to_string())?;
        let _ = write_atomic_private(&tpath, &updated);
    }
    Ok((next_len, is_last))
}

/// CLI entry point for `herdr-keepd stream-recv --token <hex>`: reads raw binary payload from
/// stdin, checks SHA-256 against the prepared token file, and atomically commits to disk.
pub fn run_stream_recv_cli(paths: &DaemonPaths, token: &str) -> Result<serde_json::Value, String> {
    let tpath = token_record_path(&paths.state_dir, token)?;
    let raw = fs::read(&tpath).map_err(|_| "unknown or expired stream token".to_string())?;
    let mut rec: StreamTokenRecord =
        serde_json::from_slice(&raw).map_err(|e| format!("corrupt token record: {}", e))?;
    if rec.completed {
        return Err("stream token already finalized".into());
    }
    let dest = PathBuf::from(&rec.staged_path);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let partial = dest.with_extension("bin.part");
    {
        let mut out = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&partial)
            .map_err(|e| format!("open {}: {}", partial.display(), e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = out.set_permissions(fs::Permissions::from_mode(0o600));
        }
        let mut stdin = io::stdin().lock();
        io::copy(&mut stdin, &mut out).map_err(|e| format!("stream copy: {}", e))?;
        out.flush().map_err(|e| format!("flush: {}", e))?;
    }
    let (actual_len, actual_sha) = sha256_file(&partial)?;
    if !rec.expected_sha256.is_empty() && actual_sha != rec.expected_sha256 {
        let _ = fs::remove_file(&partial);
        return Err(format!(
            "stream sha256 mismatch: expected {}, got {}",
            rec.expected_sha256, actual_sha
        ));
    }
    fs::rename(&partial, &dest).map_err(|e| format!("rename {}: {}", dest.display(), e))?;
    rec.completed = true;
    rec.total_bytes = actual_len;
    let updated = serde_json::to_vec(&rec).map_err(|e| e.to_string())?;
    let _ = write_atomic_private(&tpath, &updated);
    Ok(serde_json::json!({
        "ok": true,
        "bytes": actual_len,
        "sha256": actual_sha,
        "stagedPath": rec.staged_path,
    }))
}

fn shell_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn build_remote_stream_recv_script(session: Option<&str>, token: &str) -> String {
    let sess_arg = session
        .filter(|s| !s.trim().is_empty())
        .map(|s| format!(" --session {}", shell_quote_single(s)))
        .unwrap_or_default();
    let tok_q = shell_quote_single(token);
    format!(
        "PATH=\"$HOME/.nix-profile/bin:/etc/profiles/per-user/${{USER:-$(id -un)}}/bin:$HOME/.local/bin:$HOME/.config/herdr-app/bin:/usr/local/bin:$PATH\"; \
         exec herdr-keepd stream-recv{} --token {}",
        sess_arg, tok_q
    )
}

/// Streams a local file directly to a remote peer's `herdr-keepd stream-recv` over existing
/// `ssh -T` or `--via` transport (0 extra listening ports).
pub async fn send_file_over_ssh_stream(
    target: &str,
    via: bool,
    session: Option<&str>,
    token: &str,
    local_file: &Path,
) -> Result<(), String> {
    let payload = tokio::fs::read(local_file)
        .await
        .map_err(|e| format!("read {}: {}", local_file.display(), e))?;
    let remote_script = build_remote_stream_recv_script(session, token);
    let remote_cmd = format!("sh -c {}", shell_quote_single(&remote_script));

    let mut cmd = if via {
        let parts: Vec<&str> = target.split_whitespace().collect();
        if parts.is_empty() {
            return Err("empty via target".into());
        }
        let mut c = Command::new(parts[0]);
        for arg in &parts[1..] {
            c.arg(arg);
        }
        c.arg(&remote_cmd);
        c
    } else {
        let mut c = Command::new("ssh");
        c.args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "--",
            target.trim(),
            &remote_cmd,
        ]);
        c
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::platform::hide_window_async(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn stream transport: {}", e))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&payload)
            .await
            .map_err(|e| format!("write stream stdin: {}", e))?;
        let _ = stdin.shutdown().await;
    }
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(120),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| "ssh binary stream timed out after 120s".to_string())?
    .map_err(|e| format!("ssh binary stream failed: {}", e))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "remote stream-recv failed ({:?}): {}",
            out.status.code(),
            err.trim()
        ));
    }
    let stdout_str = String::from_utf8_lossy(&out.stdout);
    let parsed: serde_json::Value = serde_json::from_str(stdout_str.trim()).unwrap_or_default();
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(format!(
            "unexpected stream-recv reply: {}",
            stdout_str.trim()
        ));
    }
    Ok(())
}

pub fn cleanup_staged_transfer_dir(state_dir: &Path, transfer_id: &str) {
    let clean_id: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean_id.is_empty() {
        return;
    }
    let dir = streams_dir(state_dir).join(clean_id);
    if dir.exists() {
        let _ = fs::remove_dir_all(dir);
    }
}
