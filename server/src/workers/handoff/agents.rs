use crate::config::write_atomic_private;
use crate::domain::path::clean_display_path;
use crate::protocol::domain::AgentRuntimeInfo;
use crate::workers::handoff::git_bundle::{ensure_git_info_exclude, git_stdout};
use crate::workers::handoff::stream::{pack_tar_gz, unpack_tar_gz_safe, ArchiveEntrySpec};
use ruzstd::decoding::StreamingDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use tempfile::TempDir;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCaptureManifest {
    pub agent: String,
    pub target_agent: String,
    pub transcript_id: String,
    pub transcript_file: String,
    pub method: String,
    pub used_fallback: bool,
    pub fallback_reason: Option<String>,
    pub clean_handoff: bool,
    pub strip_claude_thinking: bool,
    pub new_codex_uuid: Option<String>,
    pub used_mcps: Vec<String>,
    pub src_cwd: String,
    pub handoff_md: String,
    pub transcript_md: String,
    pub archive_bytes: u64,
    pub archive_sha256: Option<String>,
    pub staged_rel_entry: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMaterializeResult {
    pub target_agent: String,
    pub transcript_id: String,
    pub transcript_file: String,
    pub method: String,
    pub used_fallback: bool,
    pub fallback_reason: Option<String>,
    pub handoff_md_path: Option<String>,
    pub launch_argv: Vec<String>,
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

pub fn current_os_name() -> String {
    if cfg!(target_os = "macos") {
        "macos".into()
    } else if cfg!(target_os = "windows") {
        "windows".into()
    } else {
        "linux".into()
    }
}

pub fn current_arch_name() -> String {
    std::env::consts::ARCH.to_string()
}

/// Fast non-blocking probe for Frame-1 `peer_welcome` handshakes and `<100ms` preflight (zero child processes).
pub fn probe_installed_agents_fast() -> Vec<AgentRuntimeInfo> {
    let mut out = Vec::new();
    let home = home_dir();
    for entry in crate::domain::agents::all_agents() {
        let ag = entry.id.as_str();
        let installed = crate::domain::agents::is_agent_bin_installed(entry);
        let version: Option<String> = None;
        let mut providers = Vec::new();
        let mut default_model = None;
        let mut mcp_servers = Vec::new();

        if ag == "codex" {
            let cfg_path = std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"))
                .join("config.toml");
            if let Ok(txt) = fs::read_to_string(cfg_path) {
                for line in txt.lines() {
                    let tr = line.trim();
                    if let Some(rest) = tr.strip_prefix("model_provider") {
                        if let Some((_, val)) = rest.split_once('=') {
                            let p = val.trim().trim_matches('"').trim_matches('\'').to_string();
                            if !p.is_empty() && !providers.contains(&p) {
                                providers.push(p);
                            }
                        }
                    } else if let Some(rest) = tr.strip_prefix("model ") {
                        if let Some((_, val)) = rest.split_once('=') {
                            default_model = Some(val.trim().trim_matches('"').to_string());
                        }
                    } else if tr.starts_with("[mcp_servers.") && tr.ends_with(']') {
                        let name = tr.trim_start_matches("[mcp_servers.").trim_end_matches(']');
                        if !name.is_empty() {
                            mcp_servers.push(name.split('.').next().unwrap_or(name).to_string());
                        }
                    }
                }
            }
        } else if ag == "claude" {
            if let Ok(txt) = fs::read_to_string(home.join(".claude/settings.json")) {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if let Some(m) = v.get("model").and_then(Value::as_str) {
                        default_model = Some(m.to_string());
                    }
                    if let Some(obj) = v.get("mcpServers").and_then(Value::as_object) {
                        mcp_servers.extend(obj.keys().cloned());
                    }
                }
            }
        } else if ag == "omp" || ag == "omo" {
            let cfg = home.join(format!(".{}/agent/models.yml", ag));
            if let Ok(txt) = fs::read_to_string(cfg) {
                for line in txt.lines() {
                    let tr = line.trim();
                    if let Some(rest) = tr.strip_prefix("defaultModel:") {
                        let v = rest.trim().trim_matches('"').to_string();
                        if !v.is_empty() {
                            default_model = Some(v);
                        }
                    }
                }
            }
        }
        mcp_servers.sort();
        mcp_servers.dedup();
        out.push(AgentRuntimeInfo {
            agent: ag.to_string(),
            installed,
            version,
            providers,
            default_model,
            mcp_servers,
        });
    }
    out
}

pub fn check_gh_authenticated_fast() -> bool {
    if std::env::var_os("GH_TOKEN")
        .or_else(|| std::env::var_os("GITHUB_TOKEN"))
        .is_some_and(|v| !v.is_empty())
    {
        return true;
    }
    let cfg_dir = std::env::var_os("GH_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".config").join("gh"));
    fs::metadata(cfg_dir.join("hosts.yml"))
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

/// Picks the best installed fallback agent capable of receiving a startup HANDOFF.md prompt.
pub fn pick_handoff_fallback_agent(
    target_agents: &[AgentRuntimeInfo],
    exclude: &str,
) -> Option<String> {
    let is_viable = |name: &str| {
        name != exclude
            && name != "shell"
            && target_agents.iter().any(|a| a.agent == name && a.installed)
            && crate::domain::agents::supports_handoff_prompt(name)
    };
    for cand in crate::domain::agents::handoff_fallback_candidates() {
        if is_viable(cand) {
            return Some((*cand).to_string());
        }
    }
    target_agents
        .iter()
        .find(|a| is_viable(&a.agent))
        .map(|a| a.agent.clone())
}

/// Resolves which agent to launch on Target B, returning `(effective_agent, fallback_reason_opt)`.
/// Returns `None` if an explicit cross-harness choice is unavailable, or if target lacks a viable
/// agent and `cross_agent_fallback` is disabled.
pub fn resolve_effective_handoff_agent(
    src_agent: &str,
    requested_target_agent: Option<&str>,
    target_agents: &[AgentRuntimeInfo],
    cross_agent_fallback: bool,
) -> Option<(String, Option<String>)> {
    let explicit_target = requested_target_agent
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let preferred = explicit_target.unwrap_or(src_agent);
    let explicit_cross_harness = explicit_target.is_some_and(|t| t != src_agent);

    let is_handoff_viable = |name: &str| {
        name == "shell"
            || (target_agents.iter().any(|a| a.agent == name && a.installed)
                && crate::domain::agents::supports_handoff_prompt(name))
    };

    if is_handoff_viable(preferred) {
        let reason = if preferred != src_agent {
            Some(format!("cross_agent:{}->{}", src_agent, preferred))
        } else {
            None
        };
        return Some((preferred.to_string(), reason));
    }
    if explicit_cross_harness || !cross_agent_fallback {
        return None;
    }
    if let Some(cand) = pick_handoff_fallback_agent(target_agents, preferred) {
        return Some((
            cand.clone(),
            Some(format!("cross_agent_fallback:{}->{}", src_agent, cand)),
        ));
    }
    Some((
        "shell".into(),
        Some(format!("cross_agent_fallback:{}->shell", src_agent)),
    ))
}

pub fn encode_claude_project_dir(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

pub fn encode_omo_bucket(cwd: &str) -> String {
    let cleaned = clean_display_path(Path::new(cwd));
    let trimmed = cleaned.trim_matches(['/', '\\']).replace(
        |c| matches!(c, '/' | '\\' | '?') || (cfg!(windows) && c == ':'),
        "-",
    );
    format!("--{}--", trimmed)
}

pub fn encode_omp_bucket(cwd: &str, home: &Path) -> String {
    let clean = clean_display_path(Path::new(cwd.trim())).replace('\\', "/");
    let home_s = clean_display_path(home).replace('\\', "/");
    let tmp_canon = clean_display_path(
        &std::env::temp_dir()
            .canonicalize()
            .unwrap_or_else(|_| std::env::temp_dir()),
    )
    .replace('\\', "/");
    let enc = |s: &str| {
        s.trim_matches(['/', '\\'])
            .replace(['/', '\\', ':', '?'], "-")
    };
    if let Some(rel) = clean.strip_prefix(&tmp_canon) {
        let r = enc(rel);
        if r.is_empty() {
            "-tmp".into()
        } else {
            format!("-tmp-{}", r)
        }
    } else if let Some(rel) = clean.strip_prefix(&home_s) {
        let r = enc(rel);
        if r.is_empty() {
            "-".into()
        } else {
            format!("-{}", r)
        }
    } else {
        format!("--{}--", enc(&clean))
    }
}

pub fn claude_config_dir() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".claude"))
}

pub fn codex_home_dir() -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".codex"))
}

fn rewrite_json_cwd_recursive(val: &mut Value, from_cwd: &str, to_cwd: &str) {
    match val {
        Value::Object(map) => {
            if let Some(Value::String(s)) = map.get_mut("cwd") {
                if !from_cwd.is_empty() && s.starts_with(from_cwd) {
                    *s = format!("{}{}", to_cwd, &s[from_cwd.len()..]);
                } else {
                    *s = to_cwd.to_string();
                }
            }
            if let Some(Value::Array(roots)) = map.get_mut("runtime_workspace_roots") {
                for r in roots.iter_mut() {
                    if let Value::String(s) = r {
                        if !from_cwd.is_empty() && s.starts_with(from_cwd) {
                            *s = format!("{}{}", to_cwd, &s[from_cwd.len()..]);
                        }
                    }
                }
            }
            for v in map.values_mut() {
                rewrite_json_cwd_recursive(v, from_cwd, to_cwd);
            }
        }
        Value::Array(arr) => {
            for v in arr.iter_mut() {
                rewrite_json_cwd_recursive(v, from_cwd, to_cwd);
            }
        }
        _ => {}
    }
}

/// Strips historical `thinking` / `redacted_thinking` content items on completed turn boundaries
/// when cross-OS or MCP/provider changes could trigger Claude API HTTP 400 signature mismatches.
pub fn transform_claude_jsonl(
    src_jsonl: &Path,
    dst_jsonl: &Path,
    from_cwd: &str,
    to_cwd: &str,
    strip_thinking: bool,
) -> Result<(Vec<String>, Vec<String>), String> {
    let raw = fs::read_to_string(src_jsonl)
        .map_err(|e| format!("read claude jsonl {}: {}", src_jsonl.display(), e))?;
    let mut plan_slugs = BTreeSet::new();
    let mut used_mcps = BTreeSet::new();
    let mut out_lines = Vec::new();

    for line in raw.lines() {
        let tr = line.trim();
        if tr.is_empty() {
            continue;
        }
        let Ok(mut val) = serde_json::from_str::<Value>(tr) else {
            out_lines.push(tr.to_string());
            continue;
        };
        if let Some(slug) = val.get("slug").and_then(Value::as_str) {
            if !slug.trim().is_empty() {
                plan_slugs.insert(slug.trim().to_string());
            }
        }
        if let Some(arr) = val
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array)
        {
            for item in arr {
                if item.get("type").and_then(Value::as_str) == Some("tool_use") {
                    if let Some(name) = item.get("name").and_then(Value::as_str) {
                        if let Some(rest) = name.strip_prefix("mcp__") {
                            if let Some((srv, _)) = rest.split_once("__") {
                                used_mcps.insert(srv.to_string());
                            }
                        }
                    }
                }
            }
        }
        rewrite_json_cwd_recursive(&mut val, from_cwd, to_cwd);
        if strip_thinking {
            if let Some(content_arr) = val
                .get_mut("message")
                .and_then(|m| m.get_mut("content"))
                .and_then(Value::as_array_mut)
            {
                let mut filtered: Vec<Value> = content_arr
                    .drain(..)
                    .filter(|item| {
                        !matches!(
                            item.get("type").and_then(Value::as_str),
                            Some("thinking") | Some("redacted_thinking")
                        )
                    })
                    .collect();
                if filtered.is_empty() {
                    filtered
                        .push(json!({ "type": "text", "text": "(thinking cleared across hosts)" }));
                }
                *content_arr = filtered;
            }
        }
        out_lines.push(serde_json::to_string(&val).unwrap_or_else(|_| tr.to_string()));
    }

    if let Some(parent) = dst_jsonl.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let body = format!("{}\n", out_lines.join("\n"));
    write_atomic_private(dst_jsonl, body.as_bytes())
        .map_err(|e| format!("write claude jsonl {}: {}", dst_jsonl.display(), e))?;
    Ok((
        plan_slugs.into_iter().collect(),
        used_mcps.into_iter().collect(),
    ))
}

fn read_codex_rollout_text(path: &Path) -> Result<String, String> {
    let f = File::open(path).map_err(|e| format!("open {}: {}", path.display(), e))?;
    if path.extension().and_then(|e| e.to_str()) == Some("zst") {
        let mut decoder = StreamingDecoder::new(f)
            .map_err(|e| format!("zstd decode {}: {:?}", path.display(), e))?;
        let mut s = String::new();
        decoder
            .read_to_string(&mut s)
            .map_err(|e| format!("read zst rollout {}: {}", path.display(), e))?;
        Ok(s)
    } else {
        fs::read_to_string(path).map_err(|e| format!("read rollout {}: {}", path.display(), e))
    }
}

/// Checks if Codex rollout uses Paginated ancestor segments that cannot safely resume alone.
pub fn inspect_codex_rollout(path: &Path) -> Result<(bool, Vec<String>), String> {
    let text = read_codex_rollout_text(path)?;
    let mut is_paginated = false;
    let mut used_mcps = BTreeSet::new();
    for (idx, line) in text.lines().enumerate() {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if idx == 0 {
            let hmode = val
                .get("payload")
                .and_then(|p| p.get("history_mode"))
                .and_then(Value::as_str);
            let hbase = val
                .get("payload")
                .and_then(|p| p.get("history_base"))
                .and_then(|b| b.get("thread_id"))
                .and_then(Value::as_str);
            if hmode == Some("Paginated") || hbase.is_some_and(|s| !s.trim().is_empty()) {
                is_paginated = true;
            }
        }
        if let Some(name) = val
            .get("payload")
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
        {
            if let Some(rest) = name.strip_prefix("mcp__") {
                if let Some((srv, _)) = rest.split_once("__") {
                    used_mcps.insert(srv.to_string());
                }
            }
        }
    }
    Ok((is_paginated, used_mcps.into_iter().collect()))
}

/// Rewrites Codex rollout JSONL with a freshly minted UUIDv7 + target `cwd` +
/// `runtime_workspace_roots`. Never touches `state_5.sqlite`!
pub fn rewrite_codex_rollout(
    src_path: &Path,
    dst_path: &Path,
    new_uuid: &str,
    from_cwd: &str,
    to_cwd: &str,
) -> Result<(), String> {
    let raw = read_codex_rollout_text(src_path)?;
    let mut lines = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let tr = line.trim();
        if tr.is_empty() {
            continue;
        }
        let Ok(mut val) = serde_json::from_str::<Value>(tr) else {
            lines.push(tr.to_string());
            continue;
        };
        if idx == 0 && val.get("type").and_then(Value::as_str) == Some("session_meta") {
            if let Some(payload) = val.get_mut("payload").and_then(Value::as_object_mut) {
                payload.insert("id".into(), Value::String(new_uuid.to_string()));
            }
        }
        rewrite_json_cwd_recursive(&mut val, from_cwd, to_cwd);
        lines.push(serde_json::to_string(&val).unwrap_or_else(|_| tr.to_string()));
    }
    if let Some(parent) = dst_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let body = format!("{}\n", lines.join("\n"));
    write_atomic_private(dst_path, body.as_bytes())
        .map_err(|e| format!("write codex rollout {}: {}", dst_path.display(), e))?;
    Ok(())
}

/// Deterministic Zero-LLM Dual-Layer (`HANDOFF.md` + `transcript.md`) generator (`< 100ms`).
#[allow(clippy::too_many_arguments)]
pub fn build_dual_layer_handoff_docs(
    agent: &str,
    transcript_id: &str,
    transcript_file: &str,
    src_machine: &str,
    dst_machine: &str,
    src_cwd: &str,
    dst_cwd: &str,
    branch: Option<&str>,
    title: &str,
    fallback_reason: Option<&str>,
    preview_lines: &[String],
    scrollback_lines: &[String],
) -> (String, String, Vec<String>) {
    let mut user_turns: Vec<String> = Vec::new();
    let mut assistant_turns: Vec<String> = Vec::new();
    let mut all_transcript_lines: Vec<String> = Vec::new();
    let mut used_mcps = BTreeSet::new();

    if agent == "agy" && !transcript_id.is_empty() {
        let brain_dir = home_dir()
            .join(".gemini/antigravity-cli/brain")
            .join(transcript_id);
        let full_log = brain_dir.join(".system_generated/logs/transcript_full.jsonl");
        let compact_log = brain_dir.join(".system_generated/logs/transcript.jsonl");
        let path = if full_log.is_file() {
            full_log
        } else {
            compact_log
        };
        if let Ok(f) = File::open(&path) {
            for line in BufReader::new(f).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    let role = v
                        .get("role")
                        .or_else(|| v.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("event");
                    let content = v
                        .get("text")
                        .or_else(|| v.get("content"))
                        .or_else(|| v.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !content.trim().is_empty() {
                        let snippet: String = content.chars().take(280).collect();
                        all_transcript_lines.push(format!("[{}] {}", role, snippet));
                        if role.contains("user") {
                            user_turns.push(snippet);
                        } else if role.contains("assistant") || role.contains("model") {
                            assistant_turns.push(snippet);
                        }
                    }
                }
            }
        }
    } else if !transcript_file.is_empty() && Path::new(transcript_file).is_file() {
        let raw = read_codex_rollout_text(Path::new(transcript_file)).unwrap_or_default();
        for line in raw.lines() {
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            // Scan MCP usage and concise turns across Claude / Codex / OMP / OMO schemas
            let serialized = line;
            if let Some(pos) = serialized.find("mcp__") {
                let tail = &serialized[pos + 5..];
                if let Some((srv, _)) = tail.split_once("__") {
                    if !srv.is_empty() && srv.len() < 48 {
                        used_mcps.insert(srv.to_string());
                    }
                }
            }
            if let Some(msg) = v.get("message") {
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
                let txt = msg
                    .get("content")
                    .and_then(|c| {
                        c.as_str().map(str::to_string).or_else(|| {
                            c.as_array().map(|arr| {
                                arr.iter()
                                    .filter_map(|it| it.get("text").and_then(Value::as_str))
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                        })
                    })
                    .unwrap_or_default();
                if !txt.trim().is_empty() {
                    let clip: String = txt.chars().take(320).collect();
                    all_transcript_lines.push(format!("[{}] {}", role, clip));
                    if role == "user" {
                        user_turns.push(clip);
                    } else if role == "assistant" {
                        assistant_turns.push(clip);
                    }
                }
            } else if let Some(payload) = v.get("payload") {
                if let Some(msg) = payload.get("message").and_then(Value::as_str) {
                    let clip: String = msg.chars().take(320).collect();
                    all_transcript_lines.push(format!("[user] {}", clip));
                    user_turns.push(clip);
                }
            }
        }
    }

    if all_transcript_lines.is_empty() {
        let fallback_lines = if !scrollback_lines.is_empty() {
            scrollback_lines
        } else {
            preview_lines
        };
        // Each line becomes a list item, so a blank one has no place here.
        for l in fallback_lines.iter().filter(|l| !l.trim().is_empty()) {
            all_transcript_lines.push(l.clone());
        }
    }

    let git_stat = git_stdout(Path::new(src_cwd), &["status", "--short"]).unwrap_or_default();
    let head_log =
        git_stdout(Path::new(src_cwd), &["log", "-n", "3", "--oneline"]).unwrap_or_default();

    let mut md = String::new();
    md.push_str("# Session Handoff Context\n\n");
    md.push_str(&format!("- **Task**: {}\n", title));
    md.push_str(&format!(
        "- **Route**: `{}` (`{}`) → `{}` (`{}`)\n",
        src_machine, src_cwd, dst_machine, dst_cwd
    ));
    md.push_str(&format!(
        "- **Source Agent**: `{}` (session `{}`)\n",
        agent,
        if transcript_id.is_empty() {
            "unknown"
        } else {
            transcript_id
        }
    ));
    if let Some(br) = branch {
        md.push_str(&format!("- **Branch**: `{}`\n", br));
    }
    if let Some(reason) = fallback_reason {
        md.push_str(&format!(
            "- **Handoff Mode Note**: `{}` (full history saved in sibling `transcript.md`)\n",
            reason
        ));
    }
    if !user_turns.is_empty() {
        md.push_str("\n## Recent User Requests\n");
        for u in user_turns.iter().rev().take(4).rev() {
            md.push_str(&format!("- {}\n", u.replace('\n', " ")));
        }
    }
    if let Some(last_a) = assistant_turns.last() {
        md.push_str("\n## Last Assistant Response\n");
        md.push_str(&format!("> {}\n", last_a.replace('\n', "\n> ")));
    }
    if !head_log.is_empty() {
        md.push_str("\n## Recent Commits\n```text\n");
        md.push_str(&head_log);
        md.push_str("\n```\n");
    }
    if !git_stat.is_empty() {
        md.push_str("\n## Working Tree Status\n```text\n");
        md.push_str(&git_stat);
        md.push_str("\n```\n");
    }
    let tail_src = if !scrollback_lines.is_empty() {
        scrollback_lines
    } else {
        preview_lines
    };
    if !tail_src.is_empty() {
        md.push_str("\n## Recent Terminal Output\n```text\n");
        for l in tail_src.iter().rev().take(20).rev() {
            md.push_str(l);
            md.push('\n');
        }
        md.push_str("```\n");
    }
    md.push_str("\nRead sibling `transcript.md` in this directory if exact earlier tool output is needed.\n");

    let mut transcript_md = String::from("# Sanitized Session Transcript\n\n");
    for l in &all_transcript_lines {
        transcript_md.push_str("- ");
        transcript_md.push_str(&l.replace('\n', " "));
        transcript_md.push('\n');
    }

    (md, transcript_md, used_mcps.into_iter().collect())
}

/// Stages agent state on Source A into an optional `.tar.gz` plus Dual-Layer docs ready for stream.
#[allow(clippy::too_many_arguments)]
pub fn capture_agent_state(
    agent: &str,
    target_agent: &str,
    transcript_id: &str,
    transcript_file: &str,
    mode: &str,
    clean_handoff: bool,
    src_os: &str,
    target_os: &str,
    mcp_provider_mismatch: bool,
    src_machine: &str,
    dst_machine: &str,
    src_cwd: &str,
    dst_cwd: &str,
    branch: Option<&str>,
    title: &str,
    preview_lines: &[String],
    scrollback_lines: &[String],
    transfer_id: &str,
    out_tgz: &Path,
) -> Result<AgentCaptureManifest, String> {
    let want_handoff_only = clean_handoff
        || mode == "handoff_only"
        || mode == "offline_summary"
        || agent != target_agent
        || !crate::domain::agents::is_handoff_native(agent)
        || agent == "shell";

    let (mut handoff_md, transcript_md, detected_mcps) = build_dual_layer_handoff_docs(
        agent,
        transcript_id,
        transcript_file,
        src_machine,
        dst_machine,
        src_cwd,
        dst_cwd,
        branch,
        title,
        None,
        preview_lines,
        scrollback_lines,
    );

    if want_handoff_only {
        let method = if agent == "shell" && transcript_id.is_empty() && transcript_file.is_empty() {
            "scrollback_only"
        } else if mode == "offline_summary" {
            "handoff_deterministic"
        } else {
            "handoff_llm"
        };
        let reason = if agent == "agy" {
            "Antigravity uses private summary DB; resumed via HANDOFF.md"
        } else if agent != target_agent {
            "Cross-agent handoff via HANDOFF.md"
        } else if clean_handoff || mode == "handoff_only" {
            "Clean HANDOFF.md mode selected"
        } else {
            "Scrollback & workspace continuation"
        };
        return Ok(AgentCaptureManifest {
            agent: agent.to_string(),
            target_agent: target_agent.to_string(),
            transcript_id: transcript_id.to_string(),
            transcript_file: transcript_file.to_string(),
            method: method.to_string(),
            used_fallback: method != "native_pack" && agent != "shell",
            fallback_reason: Some(reason.to_string()),
            clean_handoff,
            strip_claude_thinking: false,
            new_codex_uuid: None,
            used_mcps: detected_mcps,
            src_cwd: src_cwd.to_string(),
            handoff_md,
            transcript_md,
            archive_bytes: 0,
            archive_sha256: None,
            staged_rel_entry: None,
        });
    }

    let tmp = TempDir::new().map_err(|e| format!("tempdir: {}", e))?;
    let mut specs: Vec<ArchiveEntrySpec> = Vec::new();
    let mut method = String::new();
    let mut fallback_reason: Option<String> = None;
    let mut used_fallback = false;
    let mut new_codex_uuid: Option<String> = None;
    let mut staged_rel_entry: Option<String> = None;
    let strip_claude_thinking = agent == "claude" && (src_os != target_os || mcp_provider_mismatch);

    match agent {
        "omp" => {
            let pack_out = tmp.path().join("omp-session.tar");
            let mut packed = false;
            if !transcript_file.is_empty() && Path::new(transcript_file).is_file() {
                let mut cmd = Command::new("omp");
                cmd.args(["session", "pack", transcript_file])
                    .arg(&pack_out)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                crate::platform::configure_isolated_subprocess(&mut cmd);
                if let Ok(out) = cmd.output() {
                    if out.status.success() && pack_out.is_file() {
                        packed = true;
                        specs.push(ArchiveEntrySpec {
                            rel_path: "omp/session.tar".into(),
                            src_path: pack_out.clone(),
                            mode: 0o600,
                        });
                        staged_rel_entry = Some("omp/session.tar".into());
                        method = "native_pack".into();
                    }
                }
            }
            if !packed && !transcript_file.is_empty() && Path::new(transcript_file).is_file() {
                let jf = Path::new(transcript_file);
                specs.push(ArchiveEntrySpec {
                    rel_path: "omp/raw.jsonl".into(),
                    src_path: jf.to_path_buf(),
                    mode: 0o600,
                });
                staged_rel_entry = Some("omp/raw.jsonl".into());
                method = "native_pack".into();
            } else if !packed {
                used_fallback = true;
                fallback_reason = Some("omp session file missing; using HANDOFF.md".into());
                method = "handoff_deterministic".into();
            }
        }
        "omo" => {
            let jf = Path::new(transcript_file);
            if !transcript_file.is_empty() && jf.is_file() {
                let fname = jf
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("session.jsonl");
                let stem = jf.file_stem().and_then(|s| s.to_str()).unwrap_or("session");
                let rel_j = format!("omo/{}", fname);
                specs.push(ArchiveEntrySpec {
                    rel_path: rel_j.clone(),
                    src_path: jf.to_path_buf(),
                    mode: 0o600,
                });
                if let Some(bucket_dir) = jf.parent() {
                    let artifacts_dir = bucket_dir.join(format!("{}-artifacts", stem));
                    if artifacts_dir.is_dir() {
                        collect_dir_specs(
                            &artifacts_dir,
                            &format!("omo/{}-artifacts", stem),
                            &mut specs,
                        );
                    }
                    let root_sess = bucket_dir.parent().unwrap_or(bucket_dir);
                    for sidecar in ["extensions", "resident-blobs"] {
                        let sd = root_sess.join(sidecar);
                        if sd.is_dir() {
                            collect_dir_specs(&sd, &format!("omo/{}", sidecar), &mut specs);
                        }
                    }
                }
                staged_rel_entry = Some(rel_j);
                method = "native_rebind".into();
            } else {
                used_fallback = true;
                fallback_reason = Some("omo session file missing; using HANDOFF.md".into());
                method = "handoff_deterministic".into();
            }
        }
        "claude" => {
            let jf = Path::new(transcript_file);
            if !transcript_file.is_empty() && jf.is_file() && !transcript_id.is_empty() {
                specs.push(ArchiveEntrySpec {
                    rel_path: format!("claude/{}.jsonl", transcript_id),
                    src_path: jf.to_path_buf(),
                    mode: 0o600,
                });
                if let Some(proj_dir) = jf.parent() {
                    for companion in ["subagents", "tool-results", "mcp-tasks"] {
                        let d = proj_dir.join(transcript_id).join(companion);
                        if d.is_dir() {
                            collect_dir_specs(
                                &d,
                                &format!("claude/{}/{}", transcript_id, companion),
                                &mut specs,
                            );
                        }
                    }
                    let mem_dir = proj_dir.join("memory");
                    if mem_dir.is_dir() {
                        collect_dir_specs(&mem_dir, "claude/memory", &mut specs);
                    }
                }
                let cfg = claude_config_dir();
                let fh_dir = cfg.join("file-history").join(transcript_id);
                if fh_dir.is_dir() {
                    collect_dir_specs(
                        &fh_dir,
                        &format!("claude/file-history/{}", transcript_id),
                        &mut specs,
                    );
                }
                let dummy = tmp.path().join("scan.jsonl");
                if let Ok((plan_slugs, mcps)) =
                    transform_claude_jsonl(jf, &dummy, src_cwd, src_cwd, false)
                {
                    let _ = mcps;
                    for slug in plan_slugs {
                        let pfile = cfg.join("plans").join(format!("{}.md", slug));
                        if pfile.is_file() {
                            specs.push(ArchiveEntrySpec {
                                rel_path: format!("claude/plans/{}.md", slug),
                                src_path: pfile,
                                mode: 0o600,
                            });
                        }
                    }
                }
                staged_rel_entry = Some(format!("claude/{}.jsonl", transcript_id));
                method = "native_jsonl".into();
            } else {
                used_fallback = true;
                fallback_reason = Some("Claude transcript unavailable; using HANDOFF.md".into());
                method = "handoff_deterministic".into();
            }
        }
        "codex" => {
            let rf = Path::new(transcript_file);
            if !transcript_file.is_empty() && rf.is_file() {
                match inspect_codex_rollout(rf) {
                    Ok((true, _)) => {
                        used_fallback = true;
                        fallback_reason = Some(
                            "Codex paginated history cannot relocate without ancestor segments; using HANDOFF.md"
                                .into(),
                        );
                        method = "handoff_deterministic".into();
                    }
                    Ok((false, _)) => {
                        let fresh_id = uuid::Uuid::now_v7().to_string();
                        let decoded = tmp.path().join("codex-rollout.jsonl");
                        rewrite_codex_rollout(rf, &decoded, &fresh_id, src_cwd, src_cwd)?;
                        let rel = format!("codex/rollout-2026-handoff-{}.jsonl", fresh_id);
                        specs.push(ArchiveEntrySpec {
                            rel_path: rel.clone(),
                            src_path: decoded,
                            mode: 0o600,
                        });
                        new_codex_uuid = Some(fresh_id);
                        staged_rel_entry = Some(rel);
                        method = "native_rollout".into();
                    }
                    Err(e) => {
                        used_fallback = true;
                        fallback_reason =
                            Some(format!("Codex rollout unreadable ({e}); using HANDOFF.md"));
                        method = "handoff_deterministic".into();
                    }
                }
            } else {
                used_fallback = true;
                fallback_reason = Some("Codex rollout file missing; using HANDOFF.md".into());
                method = "handoff_deterministic".into();
            }
        }
        _ => {
            used_fallback = true;
            fallback_reason = Some("Agent lacks Tier-1 transport; using HANDOFF.md".into());
            method = "handoff_deterministic".into();
        }
    }

    if mode == "native_only" && used_fallback {
        return Err(fallback_reason.unwrap_or_else(|| "native resume unavailable".into()));
    }
    if used_fallback && !handoff_md.contains("Handoff Mode Note") {
        if let Some(ref reason) = fallback_reason {
            handoff_md.push_str(&format!("\n*Note: {}*\n", reason));
        }
    }

    let _ = transfer_id;
    let (archive_bytes, archive_sha256) = if !specs.is_empty() {
        let (b, s) = pack_tar_gz(&specs, out_tgz)?;
        (b, Some(s))
    } else {
        (0, None)
    };

    Ok(AgentCaptureManifest {
        agent: agent.to_string(),
        target_agent: target_agent.to_string(),
        transcript_id: transcript_id.to_string(),
        transcript_file: transcript_file.to_string(),
        method,
        used_fallback,
        fallback_reason,
        clean_handoff,
        strip_claude_thinking,
        new_codex_uuid,
        used_mcps: detected_mcps,
        src_cwd: src_cwd.to_string(),
        handoff_md,
        transcript_md,
        archive_bytes,
        archive_sha256,
        staged_rel_entry,
    })
}

fn collect_dir_specs(dir: &Path, rel_prefix: &str, out: &mut Vec<ArchiveEntrySpec>) {
    let mut stack = vec![(PathBuf::from(rel_prefix), dir.to_path_buf())];
    while let Some((rel, abs)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&abs) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let next_rel = rel.join(ent.file_name());
            if meta.is_dir() {
                stack.push((next_rel, p));
            } else if meta.is_file() {
                out.push(ArchiveEntrySpec {
                    rel_path: next_rel.to_string_lossy().replace('\\', "/"),
                    src_path: p,
                    mode: 0o600,
                });
            }
        }
    }
}

/// Materializes transferred agent state on Target B and builds exact launch argv.
pub fn materialize_agent_on_target(
    transfer_id: &str,
    dest_cwd: &Path,
    is_git: bool,
    app_home: &Path,
    agent_tgz: Option<&Path>,
    manifest: &AgentCaptureManifest,
) -> Result<AgentMaterializeResult, String> {
    let dest_cwd_str = dest_cwd.to_string_lossy().into_owned();
    let home = home_dir();

    // Always stage Dual-Layer docs (git-excluded) when falling back or for clean inspection
    let handoff_dir = dest_cwd.join(".herdr-handoff").join(transfer_id);

    let write_dual_layer = || -> Result<PathBuf, String> {
        fs::create_dir_all(&handoff_dir)
            .map_err(|e| format!("mkdir {}: {}", handoff_dir.display(), e))?;
        if is_git {
            ensure_git_info_exclude(dest_cwd, ".herdr-handoff/")?;
        }
        let hpath = handoff_dir.join("HANDOFF.md");
        let tpath = handoff_dir.join("transcript.md");
        write_atomic_private(&hpath, manifest.handoff_md.as_bytes())
            .map_err(|e| format!("write {}: {}", hpath.display(), e))?;
        write_atomic_private(&tpath, manifest.transcript_md.as_bytes())
            .map_err(|e| format!("write {}: {}", tpath.display(), e))?;
        Ok(hpath)
    };

    if manifest.used_fallback || agent_tgz.is_none() || manifest.archive_bytes == 0 {
        if manifest.target_agent != "shell"
            && !crate::domain::agents::supports_handoff_prompt(&manifest.target_agent)
        {
            return Err(format!(
                "Target agent '{}' does not support a startup HANDOFF.md prompt parameter",
                manifest.target_agent
            ));
        }
        let hpath = write_dual_layer()?;
        let hstr = hpath.to_string_lossy().into_owned();
        let handoff_md_path = Some(hstr.clone());
        let pointer = format!(
            "Workspace transferred to {}. Read {} before continuing.",
            dest_cwd_str, hstr
        );
        let argv = build_fallback_launch_argv(
            &manifest.target_agent,
            &hstr,
            &dest_cwd_str,
            &pointer,
            app_home,
        );
        return Ok(AgentMaterializeResult {
            target_agent: manifest.target_agent.clone(),
            transcript_id: manifest.transcript_id.clone(),
            transcript_file: hstr,
            method: manifest.method.clone(),
            used_fallback: manifest.used_fallback,
            fallback_reason: manifest.fallback_reason.clone(),
            handoff_md_path,
            launch_argv: argv,
        });
    }

    let tmp = TempDir::new().map_err(|e| format!("tempdir: {}", e))?;
    let tgz = agent_tgz.unwrap();
    unpack_tar_gz_safe(tgz, tmp.path(), Some(0o600))?;

    match manifest.target_agent.as_str() {
        "omp" => {
            let omp_bin = crate::domain::agents::resolve_agent_executable_or_bin("omp");
            let staged_tar = tmp.path().join("omp/session.tar");
            if staged_tar.is_file() {
                let mut cmd = Command::new(&omp_bin);
                cmd.args(["session", "unpack"])
                    .arg(&staged_tar)
                    .args(["--cwd", &dest_cwd_str])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                crate::platform::configure_isolated_subprocess(&mut cmd);
                if let Ok(out) = cmd.output() {
                    if out.status.success() {
                        let dirs = omp_session_dirs(&home, &dest_cwd_str);
                        let unpacked = find_newest_jsonl_in_dirs(&dirs).unwrap_or_default();
                        if !unpacked.is_empty() {
                            return Ok(AgentMaterializeResult {
                                target_agent: "omp".into(),
                                transcript_id: manifest.transcript_id.clone(),
                                transcript_file: unpacked.clone(),
                                method: "native_pack".into(),
                                used_fallback: false,
                                fallback_reason: None,
                                handoff_md_path: None,
                                launch_argv: wrap_unix_win(
                                    &dest_cwd_str,
                                    Some(vec![omp_bin.clone(), format!("--resume={}", unpacked)]),
                                ),
                            });
                        }
                    }
                }
            }
            let raw_jsonl = tmp.path().join("omp/raw.jsonl");
            if raw_jsonl.is_file() {
                let bucket = encode_omp_bucket(&dest_cwd_str, &home);
                let dest_dir = home.join(".omp/agent/sessions").join(bucket);
                fs::create_dir_all(&dest_dir)
                    .map_err(|e| format!("mkdir {}: {}", dest_dir.display(), e))?;
                let dest_file =
                    dest_dir.join(format!("2026-handoff_{}.jsonl", manifest.transcript_id));
                let _ = transform_claude_jsonl(
                    &raw_jsonl,
                    &dest_file,
                    &manifest.src_cwd,
                    &dest_cwd_str,
                    false,
                )?;
                let df_str = dest_file.to_string_lossy().into_owned();
                return Ok(AgentMaterializeResult {
                    target_agent: "omp".into(),
                    transcript_id: manifest.transcript_id.clone(),
                    transcript_file: df_str.clone(),
                    method: "native_pack".into(),
                    used_fallback: false,
                    fallback_reason: None,
                    handoff_md_path: None,
                    launch_argv: wrap_unix_win(
                        &dest_cwd_str,
                        Some(vec![omp_bin, format!("--resume={}", df_str)]),
                    ),
                });
            }
        }
        "omo" => {
            if let Some(ref rel) = manifest.staged_rel_entry {
                let src_j = tmp.path().join(rel);
                if src_j.is_file() {
                    let bucket = encode_omo_bucket(&dest_cwd_str);
                    let root_sess = home.join(".omo/agent/sessions");
                    let dest_dir = root_sess.join(bucket);
                    fs::create_dir_all(&dest_dir)
                        .map_err(|e| format!("mkdir {}: {}", dest_dir.display(), e))?;
                    let fname = src_j
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("session.jsonl");
                    let dest_j = dest_dir.join(fname);
                    let _ = transform_claude_jsonl(
                        &src_j,
                        &dest_j,
                        &manifest.src_cwd,
                        &dest_cwd_str,
                        false,
                    )?;
                    let stem = src_j
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("session");
                    let src_art = tmp.path().join("omo").join(format!("{}-artifacts", stem));
                    if src_art.is_dir() {
                        let _ = copy_dir_recursive(
                            &src_art,
                            &dest_dir.join(format!("{}-artifacts", stem)),
                        );
                    }
                    for sidecar in ["extensions", "resident-blobs"] {
                        let sd = tmp.path().join("omo").join(sidecar);
                        if sd.is_dir() {
                            let _ = copy_dir_recursive(&sd, &root_sess.join(sidecar));
                        }
                    }
                    let omo_bin = crate::domain::agents::resolve_agent_executable_or_bin("omo");
                    let mut cmd = Command::new(&omo_bin);
                    cmd.args(["--rebind"])
                        .arg(&dest_j)
                        .current_dir(dest_cwd)
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped());
                    crate::platform::configure_isolated_subprocess(&mut cmd);
                    if let Ok(out) = cmd.output() {
                        if out.status.success() {
                            let dj_str = dest_j.to_string_lossy().into_owned();
                            return Ok(AgentMaterializeResult {
                                target_agent: "omo".into(),
                                transcript_id: manifest.transcript_id.clone(),
                                transcript_file: dj_str.clone(),
                                method: "native_rebind".into(),
                                used_fallback: false,
                                fallback_reason: None,
                                handoff_md_path: None,
                                launch_argv: wrap_unix_win(
                                    &dest_cwd_str,
                                    Some(vec![omo_bin, "--session".into(), dj_str]),
                                ),
                            });
                        }
                    }
                }
            }
        }
        "claude" => {
            if let Some(ref rel) = manifest.staged_rel_entry {
                let src_j = tmp.path().join(rel);
                if src_j.is_file() && !manifest.transcript_id.is_empty() {
                    let cfg = claude_config_dir();
                    // Deduplicate any prior copy of same UUID in other project dirs before writing
                    dedup_claude_uuid(&cfg.join("projects"), &manifest.transcript_id);
                    let enc = encode_claude_project_dir(&dest_cwd_str);
                    let dest_proj = cfg.join("projects").join(enc);
                    fs::create_dir_all(&dest_proj)
                        .map_err(|e| format!("mkdir {}: {}", dest_proj.display(), e))?;
                    let dest_j = dest_proj.join(format!("{}.jsonl", manifest.transcript_id));
                    transform_claude_jsonl(
                        &src_j,
                        &dest_j,
                        &manifest.src_cwd,
                        &dest_cwd_str,
                        manifest.strip_claude_thinking,
                    )?;
                    let unpacked_sub = tmp.path().join("claude").join(&manifest.transcript_id);
                    if unpacked_sub.is_dir() {
                        let _ = copy_dir_recursive(
                            &unpacked_sub,
                            &dest_proj.join(&manifest.transcript_id),
                        );
                    }
                    let fh_src = tmp
                        .path()
                        .join("claude/file-history")
                        .join(&manifest.transcript_id);
                    if fh_src.is_dir() {
                        let _ = copy_dir_recursive(
                            &fh_src,
                            &cfg.join("file-history").join(&manifest.transcript_id),
                        );
                    }
                    let plans_src = tmp.path().join("claude/plans");
                    if plans_src.is_dir() {
                        let _ = copy_dir_recursive(&plans_src, &cfg.join("plans"));
                    }
                    let mem_src = tmp.path().join("claude/memory");
                    if mem_src.is_dir() {
                        let _ = copy_dir_recursive(&mem_src, &dest_proj.join("memory"));
                    }
                    let mut v = vec![crate::domain::agents::resolve_agent_executable_or_bin(
                        "claude",
                    )];
                    let pdir = app_home.join("agent-hooks/claude-plugin");
                    if pdir.is_dir() {
                        v.push("--plugin-dir".into());
                        v.push(pdir.to_string_lossy().into_owned());
                    }
                    v.push("--resume".into());
                    v.push(manifest.transcript_id.clone());
                    return Ok(AgentMaterializeResult {
                        target_agent: "claude".into(),
                        transcript_id: manifest.transcript_id.clone(),
                        transcript_file: dest_j.to_string_lossy().into_owned(),
                        method: "native_jsonl".into(),
                        used_fallback: false,
                        fallback_reason: None,
                        handoff_md_path: None,
                        launch_argv: wrap_unix_win(&dest_cwd_str, Some(v)),
                    });
                }
            }
        }
        "codex" => {
            if let Some(ref rel) = manifest.staged_rel_entry {
                let src_r = tmp.path().join(rel);
                if src_r.is_file() {
                    let new_uuid = manifest
                        .new_codex_uuid
                        .clone()
                        .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
                    let codex_dir = codex_home_dir()
                        .join("sessions")
                        .join("2026")
                        .join("12")
                        .join("11");
                    fs::create_dir_all(&codex_dir)
                        .map_err(|e| format!("mkdir {}: {}", codex_dir.display(), e))?;
                    let dest_r =
                        codex_dir.join(format!("rollout-2026-12-11T00-00-00-{}.jsonl", new_uuid));
                    rewrite_codex_rollout(
                        &src_r,
                        &dest_r,
                        &new_uuid,
                        &manifest.src_cwd,
                        &dest_cwd_str,
                    )?;
                    let mut v = vec![
                        crate::domain::agents::resolve_agent_executable_or_bin("codex"),
                        "--no-daemon".into(),
                    ];
                    v.extend(crate::workers::pending_prs::codex_git_hook_args(app_home));
                    v.push("resume".into());
                    v.push(new_uuid.clone());
                    v.push("-C".into());
                    v.push(dest_cwd_str.clone());
                    return Ok(AgentMaterializeResult {
                        target_agent: "codex".into(),
                        transcript_id: new_uuid,
                        transcript_file: dest_r.to_string_lossy().into_owned(),
                        method: "native_rollout".into(),
                        used_fallback: false,
                        fallback_reason: None,
                        handoff_md_path: None,
                        launch_argv: wrap_unix_win(&dest_cwd_str, Some(v)),
                    });
                }
            }
        }
        _ => {}
    }

    // Native materialization fell through safely -> Dual-Layer HANDOFF.md
    if manifest.target_agent != "shell"
        && !crate::domain::agents::supports_handoff_prompt(&manifest.target_agent)
    {
        return Err(format!(
            "Target agent '{}' does not support a startup HANDOFF.md prompt parameter",
            manifest.target_agent
        ));
    }
    let hpath = write_dual_layer()?;
    let hstr = hpath.to_string_lossy().into_owned();
    let pointer = format!(
        "Workspace transferred to {}. Read {} and continue.",
        dest_cwd_str, hstr
    );
    Ok(AgentMaterializeResult {
        target_agent: manifest.target_agent.clone(),
        transcript_id: manifest.transcript_id.clone(),
        transcript_file: hstr.clone(),
        method: "handoff_deterministic".into(),
        used_fallback: true,
        fallback_reason: Some(
            manifest
                .fallback_reason
                .clone()
                .unwrap_or_else(|| "Native materialization fell back to HANDOFF.md".into()),
        ),
        handoff_md_path: Some(hstr.clone()),
        launch_argv: build_fallback_launch_argv(
            &manifest.target_agent,
            &hstr,
            &dest_cwd_str,
            &pointer,
            app_home,
        ),
    })
}

fn build_fallback_launch_argv(
    agent: &str,
    handoff_md_path: &str,
    dest_cwd: &str,
    pointer_prompt: &str,
    app_home: &Path,
) -> Vec<String> {
    let short_ptr: String = pointer_prompt.chars().take(280).collect();
    let agent_argv = match agent {
        "claude" => {
            let mut v = vec![crate::domain::agents::resolve_agent_executable_or_bin(
                "claude",
            )];
            let pdir = app_home.join("agent-hooks/claude-plugin");
            if pdir.is_dir() {
                v.push("--plugin-dir".into());
                v.push(pdir.to_string_lossy().into_owned());
            }
            v.push("--append-system-prompt-file".into());
            v.push(handoff_md_path.to_string());
            v.push(short_ptr);
            Some(v)
        }
        "codex" => {
            let mut v = vec![
                crate::domain::agents::resolve_agent_executable_or_bin("codex"),
                "--no-daemon".into(),
            ];
            v.extend(crate::workers::pending_prs::codex_git_hook_args(app_home));
            v.push("-C".into());
            v.push(dest_cwd.to_string());
            v.push(short_ptr);
            Some(v)
        }
        other => crate::domain::agents::handoff_prompt_args(other, &short_ptr),
    };
    wrap_unix_win(dest_cwd, agent_argv)
}

fn ps_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

pub fn format_windows_handoff_argv(cwd: &str, agent_argv: Option<&[String]>) -> Vec<String> {
    let cd_stmt = format!("Set-Location -LiteralPath {}", ps_single_quote(cwd));
    let script = match agent_argv {
        Some(a) if !a.is_empty() => {
            let mut invoke = format!("& {}", ps_single_quote(&a[0]));
            for arg in &a[1..] {
                invoke.push(' ');
                invoke.push_str(&ps_single_quote(arg));
            }
            format!("{}; {}", cd_stmt, invoke)
        }
        _ => cd_stmt,
    };
    vec![
        "powershell.exe".into(),
        "-NoLogo".into(),
        "-NoExit".into(),
        "-Command".into(),
        script,
    ]
}

pub fn wrap_unix_win(cwd: &str, agent_argv: Option<Vec<String>>) -> Vec<String> {
    if cfg!(windows) {
        format_windows_handoff_argv(cwd, agent_argv.as_deref())
    } else {
        let mut argv = vec![
            "sh".into(),
            "-c".into(),
            "cd -- \"$1\" 2>/dev/null || true; shift; if [ \"$#\" -gt 0 ]; then \"$@\"; fi; exec \"${SHELL:-/bin/zsh}\" -li"
                .into(),
            "keep-handoff".into(),
            cwd.to_string(),
        ];
        if let Some(a) = agent_argv {
            argv.extend(a);
        }
        argv
    }
}

pub fn dedup_claude_uuid(projects_root: &Path, uuid: &str) {
    let Ok(rd) = fs::read_dir(projects_root) else {
        return;
    };
    let target_name = format!("{}.jsonl", uuid);
    for ent in rd.flatten() {
        let p = ent.path().join(&target_name);
        if p.is_file() {
            let _ = fs::remove_file(p);
        }
    }
}

/// Discovers the newest transcript `(transcript_id, transcript_file)` on disk matching `agent` + `cwd`
/// when periodic session discovery hasn't populated the snapshot yet.
pub fn fallback_discover_transcript(
    agent: &str,
    cwd: &str,
    transcript_id: &str,
) -> Option<(String, String)> {
    let home = home_dir();
    let canon_cwd =
        clean_display_path(&fs::canonicalize(cwd).unwrap_or_else(|_| PathBuf::from(cwd)));
    match agent {
        "claude" => {
            let dir = claude_config_dir()
                .join("projects")
                .join(encode_claude_project_dir(&canon_cwd));
            if !transcript_id.is_empty() {
                let exact = dir.join(format!("{}.jsonl", transcript_id));
                if exact.is_file() {
                    return Some((
                        transcript_id.to_string(),
                        exact.to_string_lossy().into_owned(),
                    ));
                }
            }
            let newest = find_newest_jsonl(&dir)?;
            let sid = Path::new(&newest)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(transcript_id)
                .to_string();
            Some((sid, newest))
        }
        "omp" => find_omp_transcript_in_home(&home, &canon_cwd, transcript_id),
        "omo" => {
            let dir = home
                .join(".omo/agent/sessions")
                .join(encode_omo_bucket(&canon_cwd));
            let newest = find_newest_jsonl(&dir)?;
            let sid = Path::new(&newest)
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.rsplit('_').next().unwrap_or(s).to_string())
                .unwrap_or_else(|| transcript_id.to_string());
            Some((sid, newest))
        }
        "codex" => {
            let root = codex_home_dir().join("sessions");
            if !root.is_dir() {
                return None;
            }
            let mut stack = vec![root];
            let mut best: Option<(std::time::SystemTime, String, String)> = None;
            while let Some(d) = stack.pop() {
                let Ok(rd) = fs::read_dir(&d) else {
                    continue;
                };
                for ent in rd.flatten() {
                    let p = ent.path();
                    if p.is_dir() {
                        stack.push(p);
                        continue;
                    }
                    if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                        continue;
                    }
                    let Ok(txt) = fs::read_to_string(&p) else {
                        continue;
                    };
                    let Some(first_line) = txt.lines().next() else {
                        continue;
                    };
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(first_line) else {
                        continue;
                    };
                    let meta_cwd = val
                        .pointer("/payload/cwd")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let meta_id = val
                        .pointer("/payload/id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if meta_cwd == canon_cwd
                        || meta_cwd == cwd
                        || (!transcript_id.is_empty() && meta_id == transcript_id)
                    {
                        let mtime = fs::metadata(&p)
                            .and_then(|m| m.modified())
                            .unwrap_or(std::time::UNIX_EPOCH);
                        if best.as_ref().is_none_or(|b| mtime > b.0) {
                            best = Some((
                                mtime,
                                meta_id.to_string(),
                                p.to_string_lossy().into_owned(),
                            ));
                        }
                    }
                }
            }
            best.map(|(_, id, path)| (id, path))
        }
        _ => None,
    }
}

/// Returns both candidate `~/.omp/agent/sessions/<bucket>` directories for `cwd`:
/// the legacy `$HOME`-stripped form and the modern `--<abs>--` form used by `sessions.rs`.
pub fn omp_session_dirs(home: &Path, cwd: &str) -> Vec<PathBuf> {
    let base = home.join(".omp/agent/sessions");
    let mut dirs = Vec::with_capacity(2);
    for bucket in [encode_omp_bucket(cwd, home), encode_omo_bucket(cwd)] {
        let dir = base.join(bucket);
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

pub fn find_omp_transcript_in_home(
    home: &Path,
    cwd: &str,
    transcript_id: &str,
) -> Option<(String, String)> {
    let canon_cwd =
        clean_display_path(&fs::canonicalize(cwd).unwrap_or_else(|_| PathBuf::from(cwd)));
    let dirs = omp_session_dirs(home, &canon_cwd);
    let newest = find_newest_jsonl_in_dirs(&dirs)?;
    let sid = Path::new(&newest)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.rsplit('_').next().unwrap_or(s).to_string())
        .unwrap_or_else(|| transcript_id.to_string());
    Some((sid, newest))
}

fn find_newest_jsonl_in_dirs(dirs: &[PathBuf]) -> Option<String> {
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for dir in dirs {
        let Ok(rd) = fs::read_dir(dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                let mt = p
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::UNIX_EPOCH);
                if best.as_ref().is_none_or(|(b, _)| mt > *b) {
                    best = Some((mt, p));
                }
            }
        }
    }
    best.map(|(_, p)| p.to_string_lossy().into_owned())
}

fn find_newest_jsonl(dir: &Path) -> Option<String> {
    find_newest_jsonl_in_dirs(&[dir.to_path_buf()])
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("mkdir {}: {}", dst.display(), e))?;
    let rd = fs::read_dir(src).map_err(|e| format!("readdir {}: {}", src.display(), e))?;
    for ent in rd.flatten() {
        let p = ent.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let target = dst.join(ent.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&p, &target)?;
        } else if meta.is_file() {
            fs::copy(&p, &target).map_err(|e| format!("copy {}: {}", target.display(), e))?;
        }
    }
    Ok(())
}

/// Finalizes Source A agent artifacts after B has verified live (`omp session moved`, or
/// deduplicating Claude UUID so round-trip returns don't hit "duplicate UUID" errors).
pub fn finalize_source_agent_state(
    agent: &str,
    transcript_file: &str,
    transcript_id: &str,
    target_machine: &str,
) {
    if agent == "omp" && !transcript_file.is_empty() && Path::new(transcript_file).is_file() {
        let mut cmd = Command::new("omp");
        cmd.args(["session", "moved", transcript_file, "--to", target_machine])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        crate::platform::configure_isolated_subprocess(&mut cmd);
        let _ = cmd.output();
    } else if agent == "claude" && !transcript_id.is_empty() {
        dedup_claude_uuid(&claude_config_dir().join("projects"), transcript_id);
    }
    let _ = Duration::from_secs(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_runtime(agent: &str, installed: bool) -> AgentRuntimeInfo {
        AgentRuntimeInfo {
            agent: agent.to_string(),
            installed,
            ..Default::default()
        }
    }

    #[test]
    fn resolve_effective_handoff_agent_skips_promptless_targets() {
        let target_agents = vec![
            mk_runtime("kimi", true),
            mk_runtime("opencode", true),
            mk_runtime("codex", true),
        ];
        let (chosen, reason) =
            resolve_effective_handoff_agent("kimi", None, &target_agents, true).unwrap();
        assert_eq!(chosen, "codex");
        assert_eq!(reason.as_deref(), Some("cross_agent_fallback:kimi->codex"));
        assert!(resolve_effective_handoff_agent("kimi", None, &target_agents, false).is_none());

        let non_candidate_only = vec![mk_runtime("kimi", true), mk_runtime("opencode", true)];
        let (fallback, _) =
            resolve_effective_handoff_agent("kimi", None, &non_candidate_only, true).unwrap();
        assert_eq!(fallback, "opencode");

        // Explicit cross-harness choice must never silently fall back when missing or promptless
        let missing_explicit = vec![mk_runtime("omp", true), mk_runtime("claude", true)];
        assert!(
            resolve_effective_handoff_agent("omp", Some("codex"), &missing_explicit, true)
                .is_none()
        );
        assert!(
            resolve_effective_handoff_agent("omp", Some("kimi"), &target_agents, true).is_none()
        );
    }

    #[test]
    fn materialize_rejects_promptless_fallback_target_agent() {
        let tmp = tempfile::TempDir::new().unwrap();
        let dest = tmp.path().join("repo");
        fs::create_dir_all(&dest).unwrap();
        let manifest = AgentCaptureManifest {
            agent: "kimi".into(),
            target_agent: "kimi".into(),
            transcript_id: "tx_kimi".into(),
            method: "handoff_deterministic".into(),
            used_fallback: true,
            handoff_md: "# Handoff\n".into(),
            ..Default::default()
        };
        let err = materialize_agent_on_target("tx_1", &dest, false, tmp.path(), None, &manifest)
            .expect_err("promptless target agent must fail instead of dropping HANDOFF.md");
        assert!(err.contains("kimi"));
    }
}
