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
    if let Some(stripped) = s.strip_prefix("//?/UNC/") {
        return format!("//{}", stripped.replace('\\', "/"));
    }
    if let Some(stripped) = s.strip_prefix("//?/") {
        return stripped.replace('\\', "/");
    }
    if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        return stripped.replace('\\', "/");
    }
    s.to_string()
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return home_dir();
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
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
    if lower.contains("claude") {
        "claude".into()
    } else if lower.contains("codex") {
        "codex".into()
    } else if lower.contains("antigravity")
        || lower == "agy"
        || lower.contains("/agy")
        || lower.ends_with(" agy")
    {
        "agy".into()
    } else if lower.contains("oh-my-openagent") || lower == "omo" || lower.contains(" omo") {
        "omo".into()
    } else if lower == "omp" || lower.contains("/omp") || lower.contains(" oh-my-pi") {
        "omp".into()
    } else if lower.is_empty() {
        String::new()
    } else {
        "shell".into()
    }
}

pub fn clean_harness_title(raw: &str, cwd: &str, space_folder: &str) -> String {
    let mut s = raw
        .replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    s = s.trim().to_string();
    if s.is_empty() {
        return String::new();
    }
    // Strip common bracketed/spinner prefixes from Claude/Codex pane titles
    let trimmed = s
        .trim_start_matches(|c: char| "✳✶✻✽✦✧⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●•▸▹ ".contains(c))
        .trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let low = trimmed.to_lowercase();
    for bad in [
        "claude code",
        "codex",
        "antigravity",
        "zsh",
        "bash",
        "fish",
        "sh",
    ] {
        if low == bad {
            return String::new();
        }
    }
    if (!cwd.is_empty() && trimmed == cwd) || (!space_folder.is_empty() && trimmed == space_folder)
    {
        return String::new();
    }
    trimmed.chars().take(120).collect()
}

pub fn read_session_jsonl_title(agent_kind: &str, session_file: &str) -> String {
    if session_file.trim().is_empty() {
        return String::new();
    }
    let path = expand_tilde(session_file);
    let Ok(f) = File::open(&path) else {
        return String::new();
    };
    let reader = BufReader::new(f);
    let mut last_user_text = String::new();
    for (idx, line_res) in reader.lines().take(120).enumerate() {
        let Ok(line) = line_res else { break };
        let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        if let Some(title) = val
            .get("customTitle")
            .or_else(|| val.get("title"))
            .or_else(|| val.get("summary"))
            .and_then(|v| v.as_str())
        {
            let clean = title.trim();
            if !clean.is_empty() && clean.len() < 160 {
                return clean.to_string();
            }
        }
        if idx < 40 {
            let role = val
                .get("type")
                .or_else(|| val.get("role"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if role == "user" || role == "human" {
                let text = val
                    .pointer("/message/content")
                    .or_else(|| val.get("content"))
                    .or_else(|| val.pointer("/payload/message"))
                    .and_then(|c| match c {
                        Value::String(s) => Some(s.clone()),
                        Value::Array(arr) => arr
                            .iter()
                            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                            .next()
                            .map(str::to_string),
                        _ => None,
                    })
                    .unwrap_or_default();
                let cleaned = clean_harness_title(&text, "", "");
                if !cleaned.is_empty() && last_user_text.is_empty() {
                    last_user_text = cleaned;
                }
            } else if agent_kind == "codex" {
                if let Some(msg) = val
                    .pointer("/payload/user_message")
                    .and_then(|v| v.as_str())
                {
                    let cleaned = clean_harness_title(msg, "", "");
                    if !cleaned.is_empty() && last_user_text.is_empty() {
                        last_user_text = cleaned;
                    }
                }
            }
        }
    }
    last_user_text
}

pub fn read_agy_conversation_meta(cwd: &str, session_id: &str) -> Option<DiscoveredSession> {
    let sid_clean = session_id.trim();
    let db_path = home_dir().join(".gemini/antigravity-cli/conversation_summaries.db");
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1200));
    let _ = conn.execute_batch("PRAGMA query_only=ON;");

    if !sid_clean.is_empty() {
        let row = conn
            .query_row(
                "SELECT conversation_id, COALESCE(title, '') FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
                rusqlite::params![sid_clean],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .ok();
        if let Some((cid, title)) = row {
            return Some(DiscoveredSession {
                session_id: cid,
                session_file: String::new(),
                title,
            });
        }
    }

    let real_cwd = if cwd.trim().is_empty() {
        String::new()
    } else {
        clean_display_path(&canonical_path(&expand_tilde(cwd)))
            .trim_end_matches('/')
            .to_string()
    };
    if real_cwd.is_empty() {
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
            trimmed == real_cwd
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
        let enc = clean_display_path(&target_cwd).replace(['/', '\\'], "-");
        let pdir = home.join(".claude/projects").join(enc);
        let files = list_sorted_by_mtime(&pdir, "jsonl");
        if let Some(first) = files.first() {
            sfile = clean_display_path(first);
            if sid.is_empty() {
                if let Some(stem) = first.file_stem().and_then(|s| s.to_str()) {
                    sid = stem.to_string();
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
                let _ = cmd
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }

    if agent == "agy" {
        let _ = writeln!(io::stdout(), "{{}}");
        let _ = io::stdout().flush();
    }
    0
}
