use crate::config::home_dir;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSession {
    pub session_id: String,
    pub session_file: String,
    #[serde(default)]
    pub title: String,
}

pub fn clean_display_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(stripped) = s
        .strip_prefix("//?/UNC/")
        .or_else(|| s.strip_prefix("\\\\?\\UNC\\"))
    {
        return format!("//{}", stripped.replace('\\', "/"));
    }
    if let Some(stripped) = s.strip_prefix("//?/").or_else(|| s.strip_prefix("\\\\?\\")) {
        return stripped.replace('\\', "/");
    }
    let bytes = s.as_bytes();
    let is_win_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if cfg!(windows) || is_win_drive {
        return s.replace('\\', "/");
    }
    s.to_string()
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return home_dir();
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        return home_dir().join(rest);
    }
    PathBuf::from(trimmed)
}

pub fn canonical_path(p: &Path) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

fn modified_ns(p: &Path) -> u128 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn list_sorted_by_mtime(dir: &Path, ext: &str) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items: Vec<(u128, PathBuf)> = Vec::new();
    for ent in rd.flatten() {
        let p = ent.path();
        if p.extension().and_then(|e| e.to_str()) == Some(ext) && p.is_file() {
            items.push((modified_ns(&p), p));
        }
    }
    items.sort_by_key(|a| std::cmp::Reverse(a.0));
    items.into_iter().take(16).map(|(_, p)| p).collect()
}

fn walk_codex_jsonl(dir: &Path, depth_left: usize, out: &mut Vec<(u128, PathBuf)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() {
            if depth_left > 0 {
                walk_codex_jsonl(&p, depth_left - 1, out);
            }
        } else if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push((modified_ns(&p), p));
        }
    }
}

fn read_first_line(path: &Path) -> String {
    let Ok(f) = File::open(path) else {
        return String::new();
    };
    let mut reader = BufReader::new(f);
    let mut line = String::new();
    let _ = reader.read_line(&mut line);
    line
}

pub fn detect_agent_kind(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    let leaf = lower.rsplit(['/', '\\']).next().unwrap_or(lower.as_str());
    if lower.contains("claude") {
        "claude".into()
    } else if lower.contains("codex") {
        "codex".into()
    } else if lower.contains("antigravity")
        || leaf == "agy"
        || lower == "agy"
        || lower.contains("/agy")
        || lower.contains("\\agy")
        || lower.ends_with(" agy")
    {
        "agy".into()
    } else if lower.contains("oh-my-openagent")
        || lower.contains("oh-my-opencode")
        || lower.contains("omo-native")
        || lower.contains("opencode")
        || leaf == "omo"
        || lower == "omo"
        || lower.contains("/omo")
        || lower.contains("\\omo")
        || lower.contains(" omo")
    {
        "omo".into()
    } else if leaf == "omp"
        || lower == "omp"
        || lower.contains("/omp")
        || lower.contains("\\omp")
        || lower.contains("oh-my-pi")
        || lower.ends_with(" omp")
    {
        "omp".into()
    } else {
        "shell".into()
    }
}

pub fn detect_agent_from_argv(argv: &[String]) -> String {
    for arg in argv {
        let k = detect_agent_kind(arg);
        if !k.is_empty() && k != "shell" {
            return k;
        }
    }
    String::new()
}

fn strip_spinner_prefixes(s: &str) -> &str {
    s.trim_start_matches(|c: char| {
        c.is_whitespace() || "✳✶✻✽✦✧⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✓✔✕✖✗✘⚙\u{fe0f}●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~".contains(c)
    })
    .trim()
}

fn strip_harness_prefix(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix("π") {
        let trimmed_kw = rest.trim_start();
        if let Some(ch) = trimmed_kw.chars().next() {
            if matches!(ch, '>' | ':' | '|' | '·' | '-') {
                return trimmed_kw[ch.len_utf8()..].trim();
            }
        }
    }
    for prefix in ["claude", "codex", "omp", "omo", "agy", "opencode"] {
        if let Some(head) = s.get(..prefix.len()) {
            if head.eq_ignore_ascii_case(prefix) {
                let after_kw = &s[prefix.len()..];
                let trimmed_kw = after_kw.trim_start();
                if let Some(ch) = trimmed_kw.chars().next() {
                    if matches!(ch, '>' | ':' | '|' | '·' | '-') {
                        return trimmed_kw[ch.len_utf8()..].trim();
                    }
                }
            }
        }
    }
    s
}

fn is_generic_title_token(low: &str) -> bool {
    if matches!(
        low,
        "new thread"
            | "keep-dormant"
            | "t3-dormant"
            | "terminal"
            | "zsh"
            | "bash"
            | "sh"
            | "fish"
            | "pwsh"
            | "powershell"
            | "powershell.exe"
            | "cmd"
            | "cmd.exe"
            | "nu"
            | "node"
            | "bun"
            | "tmux"
            | "login"
            | "claude"
            | "claude code"
            | "codex"
            | "openai codex"
            | "agy"
            | "antigravity"
            | "omp"
            | "oh-my-pi"
            | "omo"
            | "omo-native"
            | "opencode"
    ) {
        return true;
    }
    if let Some(rest) = low.strip_prefix("thread ") {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    for slug in ["keep-", "t3-"] {
        if let Some(rest) = low.strip_prefix(slug) {
            if rest.len() >= 6 && rest.chars().all(|c| c.is_ascii_alphanumeric()) {
                return true;
            }
        }
    }
    false
}

fn is_user_host_title(s: &str) -> bool {
    let Some((user, rest)) = s.split_once('@') else {
        return false;
    };
    if user.is_empty()
        || !user
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return false;
    }
    let host = rest.split(':').next().unwrap_or("");
    !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

fn folder_leaf(p: &str) -> String {
    let norm = p.trim().replace('\\', "/");
    let trimmed = norm.trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed.rsplit('/').next().unwrap_or("").to_string()
}

pub fn clean_harness_title(raw: &str, cwd: &str, space_folder: &str) -> String {
    let mut s = raw
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for _ in 0..4 {
        let stripped = strip_harness_prefix(strip_spinner_prefixes(&s)).to_string();
        if stripped == s {
            break;
        }
        s = stripped;
    }
    let trimmed = strip_spinner_prefixes(&s);
    if trimmed.is_empty() || trimmed.chars().all(|c| c.is_ascii_digit()) {
        return String::new();
    }
    let low = trimmed.to_lowercase();
    if is_generic_title_token(&low) || is_user_host_title(trimmed) {
        return String::new();
    }
    let win_drive = trimmed.len() >= 3
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
        && (trimmed.as_bytes()[2] == b'\\' || trimmed.as_bytes()[2] == b'/');
    if (trimmed.starts_with("~/")
        || trimmed.starts_with("~\\")
        || trimmed.starts_with('/')
        || win_drive)
        && !trimmed.chars().any(char::is_whitespace)
    {
        return String::new();
    }
    let cwd_norm = cwd.trim().replace('\\', "/");
    let cwd_norm = cwd_norm.trim_end_matches('/');
    let space_norm = space_folder.trim().replace('\\', "/");
    let space_norm = space_norm.trim_end_matches('/');
    let trimmed_slash = trimmed.replace('\\', "/");
    if (!cwd_norm.is_empty() && trimmed_slash == cwd_norm)
        || (!space_norm.is_empty() && trimmed_slash == space_norm)
    {
        return String::new();
    }
    let cwd_leaf = folder_leaf(cwd);
    let space_leaf = folder_leaf(space_folder);
    if (!cwd_leaf.is_empty() && trimmed == cwd_leaf)
        || (!space_leaf.is_empty() && trimmed == space_leaf)
    {
        return String::new();
    }
    if !cwd.trim().is_empty() {
        let canon = clean_display_path(&canonical_path(&expand_tilde(cwd)));
        let canon_leaf = folder_leaf(&canon);
        if (!canon.is_empty() && trimmed == canon.trim_end_matches('/'))
            || (!canon_leaf.is_empty() && trimmed == canon_leaf)
        {
            return String::new();
        }
    }
    if !space_folder.trim().is_empty() {
        let canon = clean_display_path(&canonical_path(&expand_tilde(space_folder)));
        let canon_leaf = folder_leaf(&canon);
        if (!canon.is_empty() && trimmed == canon.trim_end_matches('/'))
            || (!canon_leaf.is_empty() && trimmed == canon_leaf)
        {
            return String::new();
        }
    }
    trimmed.chars().take(120).collect()
}

pub fn is_auto_placeholder_title(name: &str, space_name: &str) -> bool {
    let tr = name.trim();
    if tr.is_empty() || (!space_name.is_empty() && tr == space_name.trim()) {
        return true;
    }
    if tr.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if strip_spinner_prefixes(tr) != tr {
        return true;
    }
    clean_harness_title(tr, "", space_name).is_empty()
}

fn strip_xml_blocks(raw: &str) -> String {
    let mut s = raw.to_string();
    while let Some(open_start) = s.find('<') {
        let rest = &s[open_start + 1..];
        let Some(open_end_rel) = rest.find('>') else {
            break;
        };
        let tag_header = rest[..open_end_rel].trim();
        let tag_name = tag_header
            .trim_start_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or("");
        if tag_name.is_empty()
            || !tag_name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            // Not an XML-like tag; advance past '<' to avoid infinite loop
            s.replace_range(open_start..open_start + 1, " ");
            continue;
        }
        let after_open = open_start + 1 + open_end_rel + 1;
        let close_pat = format!("</{}>", tag_name);
        if let Some(close_rel) = s[after_open..].find(&close_pat) {
            let remove_end = after_open + close_rel + close_pat.len();
            s.replace_range(open_start..remove_end, " ");
        } else {
            s.replace_range(open_start..after_open, " ");
        }
    }
    s
}

fn process_jsonl_title_line(
    agent_kind: &str,
    line: &str,
    latest_custom: &mut String,
    first_user: &mut String,
    capture_first_user: bool,
) {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return;
    };
    let rec_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let explicit_title = val
        .get("customTitle")
        .or_else(|| val.get("title"))
        .or_else(|| val.get("summary"))
        .or_else(|| {
            (rec_type == "session_info")
                .then(|| val.get("name"))
                .flatten()
        })
        .or_else(|| {
            (rec_type == "title_change")
                .then(|| val.pointer("/payload/title"))
                .flatten()
        })
        .and_then(|v| v.as_str());
    if let Some(raw_t) = explicit_title {
        let clean = clean_harness_title(raw_t, "", "");
        if !clean.is_empty() && clean.len() < 160 {
            *latest_custom = clean;
        }
    }
    if capture_first_user && first_user.is_empty() {
        let role = val
            .get("role")
            .or_else(|| val.pointer("/message/role"))
            .and_then(|v| v.as_str())
            .unwrap_or(rec_type);
        let is_user_msg = role == "user"
            || role == "human"
            || (rec_type == "message"
                && val.pointer("/message/role").and_then(|v| v.as_str()) == Some("user"));
        if is_user_msg {
            let text = val
                .pointer("/message/content")
                .or_else(|| val.get("content"))
                .or_else(|| val.pointer("/payload/message"))
                .and_then(|c| match c {
                    Value::String(s) => Some(s.clone()),
                    Value::Array(arr) => Some(
                        arr.iter()
                            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                            .collect::<Vec<_>>()
                            .join(" "),
                    ),
                    _ => None,
                })
                .unwrap_or_default();
            let stripped = strip_xml_blocks(&text);
            let cleaned = clean_harness_title(&stripped, "", "");
            if !cleaned.is_empty() {
                *first_user = cleaned;
            }
        } else if agent_kind == "codex" {
            let codex_msg = if rec_type == "event_msg"
                && val.pointer("/payload/type").and_then(|v| v.as_str()) == Some("user_message")
            {
                val.pointer("/payload/message").and_then(|v| v.as_str())
            } else {
                None
            }
            .or_else(|| {
                val.pointer("/payload/user_message")
                    .and_then(|v| v.as_str())
            });
            if let Some(msg) = codex_msg {
                let stripped = strip_xml_blocks(msg);
                let cleaned = clean_harness_title(&stripped, "", "");
                if !cleaned.is_empty() {
                    *first_user = cleaned;
                }
            }
        }
    }
}

pub fn read_session_jsonl_title(agent_kind: &str, session_file: &str) -> String {
    use std::io::{Seek, SeekFrom};
    if session_file.trim().is_empty() {
        return String::new();
    }
    let path = expand_tilde(session_file);
    let Ok(mut f) = File::open(&path) else {
        return String::new();
    };
    let file_len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut latest_custom = String::new();
    let mut first_user = String::new();

    {
        let reader = BufReader::new(&mut f);
        for (idx, line_res) in reader.lines().take(120).enumerate() {
            let Ok(line) = line_res else { break };
            process_jsonl_title_line(
                agent_kind,
                &line,
                &mut latest_custom,
                &mut first_user,
                idx < 60,
            );
        }
    }

    if file_len > 16_384 {
        let seek_pos = file_len.saturating_sub(65_536);
        if f.seek(SeekFrom::Start(seek_pos)).is_ok() {
            let reader = BufReader::new(f);
            for (idx, line_res) in reader.lines().enumerate() {
                let Ok(line) = line_res else { break };
                // Skip potential partial first line after arbitrary byte seek
                if seek_pos > 0 && idx == 0 && !line.trim_start().starts_with('{') {
                    continue;
                }
                let capture_first_user = first_user.is_empty();
                process_jsonl_title_line(
                    agent_kind,
                    &line,
                    &mut latest_custom,
                    &mut first_user,
                    capture_first_user,
                );
            }
        }
    }

    if !latest_custom.is_empty() {
        latest_custom
    } else {
        first_user
    }
}

pub fn read_agy_conversation_meta_from_db(
    db_path: &Path,
    cwd: &str,
    session_id: &str,
) -> Option<DiscoveredSession> {
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1200));
    let _ = conn.execute_batch("PRAGMA query_only=ON;");

    let sid_clean = session_id.trim();
    if !sid_clean.is_empty() {
        return conn
            .query_row(
                "SELECT conversation_id, COALESCE(title, '') FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
                rusqlite::params![sid_clean],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .ok()
            .map(|(cid, title)| DiscoveredSession {
                session_id: cid,
                session_file: String::new(),
                title,
            });
    }

    let raw_cwd = if cwd.trim().is_empty() {
        String::new()
    } else {
        clean_display_path(&expand_tilde(cwd))
            .trim_end_matches('/')
            .to_string()
    };
    let real_cwd = if cwd.trim().is_empty() {
        String::new()
    } else {
        clean_display_path(&canonical_path(&expand_tilde(cwd)))
            .trim_end_matches('/')
            .to_string()
    };
    if raw_cwd.is_empty() && real_cwd.is_empty() {
        return None;
    }

    let mut stmt = conn
        .prepare(
            "SELECT conversation_id, COALESCE(title, ''), COALESCE(workspace_uris, '')
             FROM conversation_summaries
             WHERE COALESCE(parent_conversation_id, '') = ''
             ORDER BY last_modified_time DESC LIMIT 80",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .ok()?;

    let mut fallback: Option<DiscoveredSession> = None;
    for row in rows.flatten() {
        let (cid, title, uris_raw) = row;
        let uris: Vec<String> =
            serde_json::from_str(&uris_raw).unwrap_or_else(|_| vec![uris_raw.clone()]);
        let matches = uris.iter().any(|u| {
            let trimmed = u.strip_prefix("file://").unwrap_or(u).trim_end_matches('/');
            if trimmed.is_empty() {
                return false;
            }
            if trimmed == raw_cwd || trimmed == real_cwd {
                return true;
            }
            let canon = clean_display_path(&canonical_path(Path::new(trimmed)));
            !canon.is_empty() && canon.trim_end_matches('/') == real_cwd
        });
        if matches {
            if !title.trim().is_empty() {
                return Some(DiscoveredSession {
                    session_id: cid,
                    session_file: String::new(),
                    title,
                });
            }
            if fallback.is_none() {
                fallback = Some(DiscoveredSession {
                    session_id: cid,
                    session_file: String::new(),
                    title,
                });
            }
        }
    }
    fallback
}

pub fn read_agy_conversation_meta(cwd: &str, session_id: &str) -> Option<DiscoveredSession> {
    let db_path = home_dir().join(".gemini/antigravity-cli/conversation_summaries.db");
    read_agy_conversation_meta_from_db(&db_path, cwd, session_id)
}

pub fn discover_session(agent: &str, raw_cwd: &str) -> DiscoveredSession {
    if agent == "agy" {
        return read_agy_conversation_meta(raw_cwd, "").unwrap_or_default();
    }
    let target_cwd = canonical_path(&expand_tilde(raw_cwd));
    let home = home_dir();
    let mut sid = String::new();
    let mut sfile = String::new();

    if agent == "claude" {
        for f in list_sorted_by_mtime(&home.join(".claude/sessions"), "json") {
            if let Ok(txt) = fs::read_to_string(&f) {
                if let Ok(obj) = serde_json::from_str::<Value>(&txt) {
                    let cwd_val = obj.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
                    let s_val = obj.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                    if !cwd_val.is_empty()
                        && !s_val.is_empty()
                        && canonical_path(Path::new(cwd_val)) == target_cwd
                    {
                        sid = s_val.to_string();
                        break;
                    }
                }
            }
        }
        let clean_cwd = clean_display_path(&target_cwd);
        let enc_full = clean_cwd.replace(['/', '\\', '.', '_', ':'], "-");
        let enc_slash = clean_cwd.replace(['/', '\\'], "-");
        let projects_root = home.join(".claude/projects");
        let pdir = [enc_full, enc_slash]
            .into_iter()
            .map(|e| projects_root.join(e))
            .find(|d| d.is_dir());
        if let Some(pdir) = pdir {
            if !sid.is_empty() {
                let exact = pdir.join(format!("{}.jsonl", sid));
                if exact.is_file() {
                    sfile = clean_display_path(&exact);
                }
            } else {
                let files = list_sorted_by_mtime(&pdir, "jsonl");
                if let Some(first) = files.first() {
                    sfile = clean_display_path(first);
                    if let Some(stem) = first.file_stem().and_then(|s| s.to_str()) {
                        sid = stem.to_string();
                    }
                }
            }
        }
    } else if agent == "codex" {
        let mut candidates: Vec<(u128, PathBuf)> = Vec::new();
        walk_codex_jsonl(&home.join(".codex/sessions"), 3, &mut candidates);
        candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
        for (_, f) in candidates.into_iter().take(12) {
            let line = read_first_line(&f);
            if let Ok(obj) = serde_json::from_str::<Value>(&line) {
                if let Some(payload) = obj.get("payload") {
                    let cwd_val = payload.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
                    let id_val = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if !cwd_val.is_empty()
                        && !id_val.is_empty()
                        && canonical_path(Path::new(cwd_val)) == target_cwd
                    {
                        sid = id_val.to_string();
                        sfile = clean_display_path(&f);
                        break;
                    }
                }
            }
        }
    } else if agent == "omp" || agent == "omo" {
        let clean = clean_display_path(&target_cwd);
        let trimmed = clean.trim_matches(['/', '\\']).replace(['/', '\\'], "-");
        let enc = format!("--{}--", trimmed);
        let base = home
            .join(format!(".{}", agent))
            .join("agent/sessions")
            .join(enc);
        let files = list_sorted_by_mtime(&base, "jsonl");
        if let Some(first) = files.first() {
            sfile = clean_display_path(first);
            let line = read_first_line(first);
            if let Ok(obj) = serde_json::from_str::<Value>(&line) {
                if let Some(id_val) = obj.get("id").and_then(|v| v.as_str()) {
                    sid = id_val.trim().to_string();
                }
            }
            if sid.is_empty() {
                if let Some(stem) = first.file_stem().and_then(|s| s.to_str()) {
                    sid = stem.rsplit('_').next().unwrap_or(stem).to_string();
                }
            }
        }
    }

    DiscoveredSession {
        session_id: sid,
        session_file: sfile,
        title: String::new(),
    }
}

fn find_hc_bin() -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "hc.exe" } else { "hc" };
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let cand = dir.join(exe_name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    let home = home_dir();
    #[cfg(unix)]
    let cands = {
        let mut cands = vec![
            home.join(".nix-profile/bin/hc"),
            PathBuf::from("/opt/homebrew/bin/hc"),
            PathBuf::from("/usr/local/bin/hc"),
            home.join(".local/bin/hc"),
        ];
        if let Some(u) = env::var("USER").ok().filter(|u| !u.is_empty()) {
            cands.insert(
                1,
                PathBuf::from(format!("/etc/profiles/per-user/{}/bin/hc", u)),
            );
        }
        cands
    };
    #[cfg(windows)]
    let cands = {
        let mut cands = vec![home.join(".local").join("bin").join("hc.exe")];
        if let Some(local) = env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let local_base = PathBuf::from(local);
            cands.insert(
                0,
                local_base
                    .join("Programs")
                    .join("herdr-core")
                    .join("hc.exe"),
            );
            cands.insert(
                1,
                local_base.join("Programs").join("herdr-app").join("hc.exe"),
            );
        }
        cands
    };
    cands.into_iter().find(|p| p.is_file())
}

fn first_str_in_obj(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for &k in keys {
        if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

pub fn run_hook_cli(agent: &str) -> i32 {
    let mut raw = String::new();
    if !io::stdin().is_terminal() {
        let _ = io::stdin().read_to_string(&mut raw);
    }

    let mut sid = String::new();
    let mut sfile = String::new();
    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw.trim()) {
        sid = first_str_in_obj(
            &obj,
            &[
                "session_id",
                "sessionId",
                "conversationId",
                "conversation_id",
                "thread_id",
                "threadId",
            ],
        );
        sfile = first_str_in_obj(
            &obj,
            &[
                "transcript_path",
                "transcriptPath",
                "session_file",
                "sessionFile",
            ],
        );
        if sid.is_empty() || sfile.is_empty() {
            for nk in ["session", "conversation", "payload", "context"] {
                if let Some(Value::Object(nested)) = obj.get(nk) {
                    if sid.is_empty() {
                        sid = first_str_in_obj(
                            nested,
                            &[
                                "session_id",
                                "sessionId",
                                "conversationId",
                                "conversation_id",
                                "id",
                                "thread_id",
                            ],
                        );
                    }
                    if sfile.is_empty() {
                        sfile = first_str_in_obj(
                            nested,
                            &[
                                "transcript_path",
                                "transcriptPath",
                                "session_file",
                                "sessionFile",
                            ],
                        );
                    }
                }
            }
        }
    }

    if let Ok(term_id) = env::var("HC_TERMINAL_ID") {
        if !term_id.is_empty() && !agent.is_empty() && (!sid.is_empty() || !sfile.is_empty()) {
            if let Some(hc_bin) = find_hc_bin() {
                let mut cmd = Command::new(hc_bin);
                cmd.arg("label")
                    .arg(&term_id)
                    .arg(format!("keep.agent={}", agent));
                if !sid.is_empty() {
                    cmd.arg(format!("keep.session_id={}", sid));
                }
                if !sfile.is_empty() {
                    cmd.arg(format!("keep.session_file={}", sfile));
                }
                crate::platform::hide_window(&mut cmd);
                let res = cmd
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .output();
                if env::var("HERDR_KEEPD_DEBUG").ok().as_deref() == Some("1") {
                    match res {
                        Ok(out) if !out.status.success() => {
                            let err = String::from_utf8_lossy(&out.stderr);
                            let _ = writeln!(
                                io::stderr(),
                                "herdr-keepd hook: hc label failed ({}): {}",
                                out.status,
                                err.trim()
                            );
                        }
                        Err(e) => {
                            let _ =
                                writeln!(io::stderr(), "herdr-keepd hook: failed to run hc: {}", e);
                        }
                        _ => {}
                    }
                }
            } else if env::var("HERDR_KEEPD_DEBUG").ok().as_deref() == Some("1") {
                let _ = writeln!(io::stderr(), "herdr-keepd hook: hc binary not found");
            }
        }
    }

    if agent == "agy" {
        let _ = writeln!(io::stdout(), "{{}}");
        let _ = io::stdout().flush();
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_harness_title_strips_status_prefixes_and_rejects_noise() {
        assert_eq!(
            clean_harness_title(
                "⚙ demo-app",
                "/private/workspace/demo-app",
                "/workspace/demo-app"
            ),
            ""
        );
        assert_eq!(
            clean_harness_title(
                "⚙\u{fe0f} demo-app",
                "/private/workspace/demo-app",
                "/workspace/demo-app"
            ),
            ""
        );
        assert_eq!(
            clean_harness_title(
                "✓ demo-api",
                "/workspace/projects/demo-api",
                "/workspace/projects/demo-api"
            ),
            ""
        );
        assert_eq!(
            clean_harness_title("alice@dev-box:/workspace/demo-app", "", ""),
            ""
        );
        assert_eq!(clean_harness_title("~/projects/foo", "", ""), "");
        assert_eq!(clean_harness_title("Thread 1", "", ""), "");
        assert_eq!(
            clean_harness_title("✓ keep-q7k2m9xd", "/tmp/worktrees/keep-q7k2m9xd", ""),
            ""
        );
        assert_eq!(
            clean_harness_title(
                "π > 󰌙 API: Diagnose api.example.com access failure",
                "/tmp/web-app",
                "/tmp/web-app"
            ),
            "󰌙 API: Diagnose api.example.com access failure"
        );
        assert_eq!(
            clean_harness_title("✓ claude: Fix auth race", "/tmp/repo", "/tmp/repo"),
            "Fix auth race"
        );
    }

    #[test]
    fn read_agy_conversation_meta_enforces_exact_sid_and_cwd_fallback() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo_dir = dir.path().join("repo");
        fs::create_dir_all(&repo_dir).expect("mkdir repo");
        let db_path = dir.path().join("conversation_summaries.db");

        let conn = Connection::open(&db_path).expect("open sqlite");
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                parent_conversation_id TEXT,
                workspace_uris TEXT,
                last_modified_time TEXT
            );",
        )
        .expect("create table");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).expect("json");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-1",
                "Real Session One",
                "",
                uri_json,
                "2026-11-29 10:00:00"
            ],
        )
        .expect("insert cid-1");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-child",
                "Child Subagent",
                "cid-1",
                uri_json,
                "2026-11-29 11:00:00"
            ],
        )
        .expect("insert cid-child");
        drop(conn);

        let hit = read_agy_conversation_meta_from_db(&db_path, "", "cid-1").expect("exact sid hit");
        assert_eq!(hit.title, "Real Session One");

        // Unknown non-empty sid must NOT steal cid-1's title even when cwd matches.
        let miss = read_agy_conversation_meta_from_db(
            &db_path,
            &repo_dir.to_string_lossy(),
            "cid-not-created-yet",
        );
        assert!(miss.is_none(), "unknown sid must return None");

        // Empty sid falls back by cwd and skips subagent rows with parent_conversation_id != ''.
        let cwd_str = repo_dir.to_string_lossy().to_string();
        let fallback = read_agy_conversation_meta_from_db(&db_path, &cwd_str, "").expect("cwd hit");
        assert_eq!(fallback.session_id, "cid-1");
        assert_eq!(fallback.title, "Real Session One");
    }
}
