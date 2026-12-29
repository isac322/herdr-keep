use crate::config::home_dir;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

pub use crate::domain::path::{canonical_path, clean_display_path, expand_tilde_nonempty};

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SessionDiscoveryFilter {
    pub min_modified_ms: Option<i64>,
    pub started_at_ms: Option<i64>,
    pub exclude_session_ids: BTreeSet<String>,
    pub exclude_session_files: BTreeSet<String>,
    pub foreground_pid: Option<u32>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSession {
    pub session_id: String,
    pub session_file: String,
    #[serde(default)]
    pub title: String,
}

fn modified_ns(p: &Path) -> u128 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn file_mtime_ms(p: &Path) -> Option<i64> {
    let mtime = fs::metadata(p).and_then(|m| m.modified()).ok()?;
    let dur = mtime.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

fn passes_filter(sid: &str, path: &Path, filter: Option<&SessionDiscoveryFilter>) -> bool {
    let Some(f) = filter else {
        return true;
    };
    if !sid.is_empty() && f.exclude_session_ids.contains(sid) {
        return false;
    }
    let disp = clean_display_path(path);
    if f.exclude_session_files.contains(&disp) {
        return false;
    }
    let canon = clean_display_path(&canonical_path(path));
    if f.exclude_session_files.contains(&canon) {
        return false;
    }
    if let Some(min_ms) = f.min_modified_ms {
        let Some(mtime_ms) = file_mtime_ms(path) else {
            return false;
        };
        if mtime_ms + 2_000 < min_ms {
            return false;
        }
    }
    true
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
    items.into_iter().take(64).map(|(_, p)| p).collect()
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

fn matching_omp_session_id(path: &Path, target_cwd: &Path) -> Option<String> {
    // The session header is first, or follows OMP's optional title slot.
    let reader = BufReader::new(File::open(path).ok()?);
    for line in reader.lines().take(2) {
        let obj: Value = serde_json::from_str(line.ok()?.trim()).ok()?;
        if obj.get("type").and_then(Value::as_str) != Some("session") {
            continue;
        }
        let cwd = Path::new(obj.get("cwd")?.as_str()?);
        if !cwd.is_absolute() || !fs::canonicalize(cwd).is_ok_and(|resolved| resolved == target_cwd)
        {
            return None;
        }
        return Some(obj.get("id")?.as_str()?.trim().to_owned()).filter(|id| !id.is_empty());
    }
    None
}

/// The folder a conversation was started in, as its transcript names it. Agents look a conversation
/// up by this folder, which can be below the workspace folder of the thread.
pub fn read_transcript_cwd(transcript_file: &str) -> Option<String> {
    let path = crate::domain::path::expand_tilde_nonempty(transcript_file)?;
    let reader = BufReader::new(File::open(path).ok()?);
    reader
        .lines()
        .take(64)
        .map_while(Result::ok)
        .find_map(|line| {
            let obj: Value = serde_json::from_str(line.trim()).ok()?;
            let cwd = obj.get("cwd").or_else(|| obj.pointer("/payload/cwd"))?;
            let cwd = cwd.as_str()?;
            Path::new(cwd).is_dir().then(|| cwd.to_string())
        })
}

pub fn detect_agent_kind(raw: &str) -> String {
    crate::domain::agents::detect_agent_kind(raw)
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

fn is_spinner_prefix_char(c: char) -> bool {
    c.is_whitespace()
        || ('\u{2800}'..='\u{28FF}').contains(&c)
        || ('\u{E000}'..='\u{F8FF}').contains(&c)
        || ('\u{F0000}'..='\u{FFFFD}').contains(&c)
        || "✳✶✻✽✦✧✓✔✕✖✗✘⚙\u{fe0f}●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~⏸…❏".contains(c)
}

fn strip_spinner_prefixes(s: &str) -> &str {
    s.trim_start_matches(is_spinner_prefix_char).trim()
}

fn strip_harness_prefix(s: &str) -> &str {
    crate::domain::agents::strip_agent_title_prefix(s)
}

fn is_generic_title_token(low: &str) -> bool {
    if crate::domain::agents::is_agent_generic_title_token(low) {
        return true;
    }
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
    ) {
        return true;
    }
    if let Some(rest) = low
        .strip_prefix("thread ")
        .or_else(|| low.strip_prefix("tab "))
        && !rest.is_empty()
        && rest.chars().all(|c| c.is_ascii_digit())
    {
        return true;
    }
    for slug in ["keep-", "t3-"] {
        if let Some(rest) = low.strip_prefix(slug)
            && is_worktree_slug_rest(rest)
        {
            return true;
        }
    }
    false
}

fn is_worktree_slug_rest(rest: &str) -> bool {
    if rest.len() >= 6 && rest.chars().all(|c| c.is_ascii_alphanumeric()) {
        return true;
    }
    let parts: Vec<&str> = rest.split('-').collect();
    (2..=3).contains(&parts.len())
        && parts[0].len() >= 8
        && parts[0].chars().all(|c| c.is_ascii_digit())
        && parts[1..]
            .iter()
            .all(|p| p.len() >= 4 && p.chars().all(|c| c.is_ascii_hexdigit()))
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

/// Cleans harness/spinner/cwd noise using purely lexical operations without truncating.
fn clean_harness_title_lexical_untruncated(raw: &str, cwd: &str, space_folder: &str) -> String {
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
    trimmed.to_string()
}

/// Cleans harness/spinner/cwd noise using purely lexical operations (no filesystem syscalls).
pub fn clean_harness_title_lexical(raw: &str, cwd: &str, space_folder: &str) -> String {
    clean_harness_title_lexical_untruncated(raw, cwd, space_folder)
        .chars()
        .take(120)
        .collect()
}

pub fn clean_harness_title(raw: &str, cwd: &str, space_folder: &str) -> String {
    let lexical = clean_harness_title_lexical_untruncated(raw, cwd, space_folder);
    if lexical.is_empty() {
        return lexical;
    }
    if let Some(exp) = expand_tilde_nonempty(cwd) {
        let canon = clean_display_path(&canonical_path(&exp));
        let canon_leaf = folder_leaf(&canon);
        if (!canon.is_empty() && lexical == canon.trim_end_matches('/'))
            || (!canon_leaf.is_empty() && lexical == canon_leaf)
        {
            return String::new();
        }
    }
    if let Some(exp) = expand_tilde_nonempty(space_folder) {
        let canon = clean_display_path(&canonical_path(&exp));
        let canon_leaf = folder_leaf(&canon);
        if (!canon.is_empty() && lexical == canon.trim_end_matches('/'))
            || (!canon_leaf.is_empty() && lexical == canon_leaf)
        {
            return String::new();
        }
    }
    lexical.chars().take(120).collect()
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
    let (after_harness, stripped_spinner) =
        crate::domain::agents::strip_agent_title_prefix_with_meta(tr);
    if stripped_spinner
        || (after_harness != tr && strip_spinner_prefixes(after_harness) != after_harness)
    {
        return true;
    }
    clean_harness_title_lexical(tr, "", space_name).is_empty()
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

fn read_lossy_line<R: std::io::BufRead>(reader: &mut R, scratch: &mut Vec<u8>) -> Option<String> {
    scratch.clear();
    match reader.read_until(b'\n', scratch) {
        Ok(0) | Err(_) => None,
        Ok(_) => Some(String::from_utf8_lossy(scratch).into_owned()),
    }
}

pub fn read_session_jsonl_title(agent_kind: &str, session_file: &str) -> String {
    use std::io::{BufRead, Seek, SeekFrom};
    let Some(path) = expand_tilde_nonempty(session_file) else {
        return String::new();
    };
    let Ok(mut f) = File::open(&path) else {
        return String::new();
    };
    let file_len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut latest_custom = String::new();
    let mut first_user = String::new();
    let mut line_buf = Vec::new();

    {
        let mut reader = BufReader::new(&mut f);
        for idx in 0..120 {
            let Some(line) = read_lossy_line(&mut reader, &mut line_buf) else {
                break;
            };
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
            let mut reader = BufReader::new(f);
            if seek_pos > 0 {
                // Arbitrary byte seek may land mid-UTF-8 codepoint or mid-JSON line;
                // consume up to the first '\n' as raw bytes so valid trailing lines decode cleanly.
                let mut discard = Vec::new();
                let _ = reader.read_until(b'\n', &mut discard);
            }
            while let Some(line) = read_lossy_line(&mut reader, &mut line_buf) {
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

fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days_in_month(y: i64, m: u32) -> Option<u32> {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Some(31),
        4 | 6 | 9 | 11 => Some(30),
        2 => Some(if is_leap_year(y) { 29 } else { 28 }),
        _ => None,
    }
}

/// Howard Hinnant's `days_from_civil` formula: days since 1970-01-01.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn parse_ascii_digits<T: std::str::FromStr>(s: &str) -> Option<T> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<T>().ok()
}

pub(crate) fn parse_iso_timestamp_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 || !s.is_ascii() {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't' | b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }

    let year: i64 = parse_ascii_digits(&s[0..4])?;
    let month: u32 = parse_ascii_digits(&s[5..7])?;
    let day: u32 = parse_ascii_digits(&s[8..10])?;
    let max_day = days_in_month(year, month)?;
    if day == 0 || day > max_day {
        return None;
    }

    let hour: i64 = parse_ascii_digits(&s[11..13])?;
    let minute: i64 = parse_ascii_digits(&s[14..16])?;
    let second: i64 = parse_ascii_digits(&s[17..19])?;
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }

    let rest = &s[19..];
    let (frac_ms, tz_raw) = if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 || frac_len > 9 {
            return None;
        }
        let mut ms = 0_i64;
        for (idx, &b) in after_dot.as_bytes()[..frac_len].iter().take(3).enumerate() {
            let d = (b - b'0') as i64;
            ms += match idx {
                0 => d * 100,
                1 => d * 10,
                _ => d,
            };
        }
        (ms, &after_dot[frac_len..])
    } else {
        (0_i64, rest)
    };

    let tz = tz_raw.trim();
    let offset_ms: i64 = if tz.is_empty() || tz.eq_ignore_ascii_case("z") {
        0
    } else {
        let rest_off = tz.strip_prefix('+').or_else(|| tz.strip_prefix('-'))?;
        let sign = if tz.starts_with('+') { 1_i64 } else { -1_i64 };
        let (oh, om): (i64, i64) = match rest_off.len() {
            5 if rest_off.as_bytes()[2] == b':' => (
                parse_ascii_digits(&rest_off[0..2])?,
                parse_ascii_digits(&rest_off[3..5])?,
            ),
            4 => (
                parse_ascii_digits(&rest_off[0..2])?,
                parse_ascii_digits(&rest_off[2..4])?,
            ),
            2 => (parse_ascii_digits(&rest_off[0..2])?, 0),
            _ => return None,
        };
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3_600 + om * 60) * 1_000
    };

    let days = days_from_civil(year, month, day);
    let day_secs = hour * 3_600 + minute * 60 + second;
    let total_secs = days.checked_mul(86_400)?.checked_add(day_secs)?;
    let local_ms = total_secs.checked_mul(1_000)?.checked_add(frac_ms)?;
    local_ms.checked_sub(offset_ms)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AgyConversationResolution {
    Root {
        conversation_id: String,
        title: String,
    },
    SubagentOfRoot {
        root_id: String,
        root_title: String,
    },
    UnresolvedSubagent,
    NotFound,
}

impl AgyConversationResolution {
    pub fn resolved_root(&self) -> Option<(&str, &str)> {
        match self {
            Self::Root {
                conversation_id,
                title,
            } => Some((conversation_id.as_str(), title.as_str())),
            Self::SubagentOfRoot {
                root_id,
                root_title,
            } => Some((root_id.as_str(), root_title.as_str())),
            Self::UnresolvedSubagent | Self::NotFound => None,
        }
    }
}

fn agy_summary_columns(conn: &Connection) -> (bool, bool) {
    let mut has_nesting_depth = false;
    let mut has_agent_name = false;
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(conversation_summaries)")
        && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1))
    {
        for col in rows.flatten() {
            if col == "nesting_depth" {
                has_nesting_depth = true;
            } else if col == "agent_name" {
                has_agent_name = true;
            }
        }
    }
    (has_nesting_depth, has_agent_name)
}

pub fn resolve_agy_conversation(conn: &Connection, sid: &str) -> AgyConversationResolution {
    let mut cur = sid.trim().to_string();
    if cur.is_empty() {
        return AgyConversationResolution::NotFound;
    }
    let (has_depth, has_agent) = agy_summary_columns(conn);
    let depth_expr = if has_depth {
        "COALESCE(nesting_depth, 0)"
    } else {
        "0"
    };
    let agent_expr = if has_agent {
        "COALESCE(agent_name, '')"
    } else {
        "''"
    };
    let query = format!(
        "SELECT conversation_id, COALESCE(title, ''), COALESCE(parent_conversation_id, ''), {depth_expr}, {agent_expr}
         FROM conversation_summaries
         WHERE conversation_id = ?1
         LIMIT 1"
    );
    let mut stmt = match conn.prepare(&query) {
        Ok(s) => s,
        Err(_) => return AgyConversationResolution::NotFound,
    };
    let mut seen = HashSet::new();
    for hop in 0..16 {
        if !seen.insert(cur.clone()) {
            return AgyConversationResolution::UnresolvedSubagent;
        }
        let row = stmt
            .query_row(rusqlite::params![cur], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .ok();
        let Some((cid, title, parent_id, nesting_depth, agent_name)) = row else {
            return if hop > 0 {
                AgyConversationResolution::UnresolvedSubagent
            } else {
                AgyConversationResolution::NotFound
            };
        };
        let parent_clean = parent_id.trim();
        let is_sub_row = nesting_depth > 0 || !agent_name.trim().is_empty();
        if parent_clean.is_empty() {
            if is_sub_row {
                return AgyConversationResolution::UnresolvedSubagent;
            }
            return if hop == 0 {
                AgyConversationResolution::Root {
                    conversation_id: cid,
                    title,
                }
            } else {
                AgyConversationResolution::SubagentOfRoot {
                    root_id: cid,
                    root_title: title,
                }
            };
        }
        if parent_clean == cid {
            if is_sub_row || hop > 0 {
                return AgyConversationResolution::UnresolvedSubagent;
            }
            return AgyConversationResolution::Root {
                conversation_id: cid,
                title,
            };
        }
        cur = parent_clean.to_string();
    }
    AgyConversationResolution::UnresolvedSubagent
}

pub fn resolve_agy_conversation_from_db(db_path: &Path, sid: &str) -> AgyConversationResolution {
    if !db_path.is_file() {
        return AgyConversationResolution::NotFound;
    }
    let Ok(conn) = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return AgyConversationResolution::NotFound;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1200));
    let _ = conn.execute_batch("PRAGMA query_only=ON;");
    resolve_agy_conversation(&conn, sid)
}

pub fn resolve_agy_conversation_default(sid: &str) -> AgyConversationResolution {
    let db_path = home_dir().join(".gemini/antigravity-cli/conversation_summaries.db");
    resolve_agy_conversation_from_db(&db_path, sid)
}

pub fn probe_agy_conversation_from_db_filtered(
    db_path: &Path,
    cwd: &str,
    session_id: &str,
    filter: Option<&SessionDiscoveryFilter>,
) -> (AgyConversationResolution, Option<DiscoveredSession>) {
    if !db_path.is_file() {
        return (AgyConversationResolution::NotFound, None);
    }
    let Ok(conn) = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return (AgyConversationResolution::NotFound, None);
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1200));
    let _ = conn.execute_batch("PRAGMA query_only=ON;");

    let sid_clean = session_id.trim();
    if !sid_clean.is_empty() {
        let res = resolve_agy_conversation(&conn, sid_clean);
        let disc = res.resolved_root().map(|(cid, title)| DiscoveredSession {
            session_id: cid.to_string(),
            session_file: String::new(),
            title: title.to_string(),
        });
        return (res, disc);
    }

    let Some(exp) = expand_tilde_nonempty(cwd) else {
        return (AgyConversationResolution::NotFound, None);
    };
    let raw_cwd = clean_display_path(&exp).trim_end_matches('/').to_string();
    let real_cwd = clean_display_path(&canonical_path(&exp))
        .trim_end_matches('/')
        .to_string();
    if raw_cwd.is_empty() && real_cwd.is_empty() {
        return (AgyConversationResolution::NotFound, None);
    }

    let (has_depth, has_agent) = agy_summary_columns(&conn);
    let mut where_parts = vec!["COALESCE(parent_conversation_id, '') = ''"];
    if has_depth {
        where_parts.push("COALESCE(nesting_depth, 0) = 0");
    }
    if has_agent {
        where_parts.push("COALESCE(agent_name, '') = ''");
    }
    let query = format!(
        "SELECT conversation_id, COALESCE(title, ''), COALESCE(workspace_uris, ''), COALESCE(last_modified_time, '')
         FROM conversation_summaries
         WHERE {}
         ORDER BY last_modified_time DESC LIMIT 80",
        where_parts.join(" AND ")
    );
    let Ok(mut stmt) = conn.prepare(&query) else {
        return (AgyConversationResolution::NotFound, None);
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    }) else {
        return (AgyConversationResolution::NotFound, None);
    };

    let mut fallback: Option<(AgyConversationResolution, DiscoveredSession)> = None;
    for row in rows.flatten() {
        let (cid, title, uris_raw, lmt_raw) = row;
        if let Some(f) = filter {
            if f.exclude_session_ids.contains(&cid) {
                continue;
            }
            if let Some(min_ms) = f.min_modified_ms {
                match parse_iso_timestamp_ms(&lmt_raw) {
                    Some(row_ms) if row_ms + 2_000 >= min_ms => {}
                    _ => continue,
                }
            }
        }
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
            let res = AgyConversationResolution::Root {
                conversation_id: cid.clone(),
                title: title.clone(),
            };
            let disc = DiscoveredSession {
                session_id: cid,
                session_file: String::new(),
                title,
            };
            if !disc.title.trim().is_empty() {
                return (res, Some(disc));
            }
            if fallback.is_none() {
                fallback = Some((res, disc));
            }
        }
    }
    match fallback {
        Some((res, disc)) => (res, Some(disc)),
        None => (AgyConversationResolution::NotFound, None),
    }
}

pub fn probe_agy_conversation(
    cwd: &str,
    session_id: &str,
    filter: Option<&SessionDiscoveryFilter>,
) -> (AgyConversationResolution, Option<DiscoveredSession>) {
    let db_path = home_dir().join(".gemini/antigravity-cli/conversation_summaries.db");
    probe_agy_conversation_from_db_filtered(&db_path, cwd, session_id, filter)
}

pub fn read_agy_conversation_meta_from_db_filtered(
    db_path: &Path,
    cwd: &str,
    session_id: &str,
    filter: Option<&SessionDiscoveryFilter>,
) -> Option<DiscoveredSession> {
    probe_agy_conversation_from_db_filtered(db_path, cwd, session_id, filter).1
}

#[allow(dead_code)]
pub fn read_agy_conversation_meta_from_db(
    db_path: &Path,
    cwd: &str,
    session_id: &str,
) -> Option<DiscoveredSession> {
    read_agy_conversation_meta_from_db_filtered(db_path, cwd, session_id, None)
}

pub fn read_agy_conversation_meta_filtered(
    cwd: &str,
    session_id: &str,
    filter: Option<&SessionDiscoveryFilter>,
) -> Option<DiscoveredSession> {
    let db_path = home_dir().join(".gemini/antigravity-cli/conversation_summaries.db");
    read_agy_conversation_meta_from_db_filtered(&db_path, cwd, session_id, filter)
}

#[allow(dead_code)]
pub fn read_agy_conversation_meta(cwd: &str, session_id: &str) -> Option<DiscoveredSession> {
    read_agy_conversation_meta_filtered(cwd, session_id, None)
}

fn try_claude_session_file(
    f: &Path,
    target_cwd: &Path,
    pdir: Option<&PathBuf>,
    filter: Option<&SessionDiscoveryFilter>,
) -> Option<String> {
    let txt = fs::read_to_string(f).ok()?;
    let obj = serde_json::from_str::<Value>(&txt).ok()?;
    let cwd_val = obj.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let s_val = obj.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    if s_val.is_empty() {
        return None;
    }
    let cwd_matches = if cwd_val.is_empty() {
        false
    } else {
        canonical_path(Path::new(cwd_val)) == target_cwd
    };
    if !cwd_matches || !passes_filter(s_val, f, filter) {
        return None;
    }
    let exact_rejected = pdir.is_some_and(|dir| {
        let exact = dir.join(format!("{}.jsonl", s_val));
        exact.is_file() && !passes_filter(s_val, &exact, filter)
    });
    if exact_rejected {
        return None;
    }
    Some(s_val.to_string())
}

pub fn can_scan_fallback_sessions(reported: bool, turn: i64, foreground_name: &str) -> bool {
    reported
        || turn > 0
        || (!foreground_name.trim().is_empty()
            && !crate::core_client::is_shell_program(foreground_name))
}

pub fn extract_first_message_title(
    first_message: Option<&str>,
    cwd: &str,
    space_folder: &str,
) -> String {
    let Some(raw) = first_message.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let cleaned = strip_xml_blocks(raw);
    for line in cleaned.lines() {
        let cand = clean_harness_title(line, cwd, space_folder);
        if !cand.is_empty() {
            return cand;
        }
    }
    String::new()
}

pub fn discover_session_filtered(
    agent: &str,
    raw_cwd: &str,
    filter: Option<&SessionDiscoveryFilter>,
) -> DiscoveredSession {
    if agent == "agy" {
        return read_agy_conversation_meta_filtered(raw_cwd, "", filter).unwrap_or_default();
    }
    let Some(expanded_cwd) = expand_tilde_nonempty(raw_cwd) else {
        return DiscoveredSession::default();
    };
    let target_cwd = canonical_path(&expanded_cwd);
    let home = home_dir();
    let mut sid = String::new();
    let mut sfile = String::new();

    if agent == "claude" {
        let clean_cwd = clean_display_path(&target_cwd);
        let enc_full = clean_cwd.replace(['/', '\\', '.', '_', ':'], "-");
        let enc_slash = clean_cwd.replace(['/', '\\'], "-");
        let projects_root = home.join(".claude/projects");
        let pdir = [enc_full, enc_slash]
            .into_iter()
            .map(|e| projects_root.join(e))
            .find(|d| d.is_dir());

        // Deterministic foreground.pid -> ~/.claude/sessions/<pid>.json lookup before scanning.
        if let Some(fg_pid) = filter.and_then(|f| f.foreground_pid).filter(|&p| p > 0) {
            let pid_file = home
                .join(".claude/sessions")
                .join(format!("{}.json", fg_pid));
            if pid_file.is_file()
                && let Some(hit) =
                    try_claude_session_file(&pid_file, &target_cwd, pdir.as_ref(), filter)
            {
                sid = hit;
            }
        }

        if sid.is_empty() {
            for f in list_sorted_by_mtime(&home.join(".claude/sessions"), "json") {
                if let Some(hit) = try_claude_session_file(&f, &target_cwd, pdir.as_ref(), filter) {
                    sid = hit;
                    break;
                }
            }
        }
        if let Some(pdir) = pdir {
            if !sid.is_empty() {
                let exact = pdir.join(format!("{}.jsonl", sid));
                if exact.is_file() && passes_filter(&sid, &exact, filter) {
                    sfile = clean_display_path(&exact);
                }
            } else {
                for cand in list_sorted_by_mtime(&pdir, "jsonl") {
                    let stem = cand
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    if passes_filter(&stem, &cand, filter) {
                        sfile = clean_display_path(&cand);
                        sid = stem;
                        break;
                    }
                }
            }
        }
    } else if agent == "codex" {
        let mut candidates: Vec<(u128, PathBuf)> = Vec::new();
        walk_codex_jsonl(&home.join(".codex/sessions"), 3, &mut candidates);
        candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
        let target_started = filter.and_then(|f| f.started_at_ms);
        let mut inspected = 0usize;
        let mut best: Option<(i64, u128, String, String)> = None;
        for (mtime_ns, f) in candidates {
            if !passes_filter("", &f, filter) {
                continue;
            }
            inspected += 1;
            if inspected > 48 {
                break;
            }
            let line = read_first_line(&f);
            if let Ok(obj) = serde_json::from_str::<Value>(&line)
                && let Some(payload) = obj.get("payload")
            {
                let cwd_val = payload.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
                let id_val = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if !cwd_val.is_empty()
                    && !id_val.is_empty()
                    && canonical_path(Path::new(cwd_val)) == target_cwd
                    && passes_filter(id_val, &f, filter)
                {
                    let disp = clean_display_path(&f);
                    if let Some(started) = target_started {
                        let line_ts = payload
                            .get("timestamp")
                            .or_else(|| obj.get("timestamp"))
                            .and_then(|v| v.as_str())
                            .and_then(parse_iso_timestamp_ms)
                            .or_else(|| file_mtime_ms(&f));
                        if let Some(ts) = line_ts {
                            // Ignore sessions whose start timestamp predates launch by > 30s.
                            if ts + 30_000 < started {
                                continue;
                            }
                            let delta = (ts - started).abs();
                            let replace = match &best {
                                None => true,
                                Some((b_delta, b_mtime, _, _)) => {
                                    delta < *b_delta || (delta == *b_delta && mtime_ns > *b_mtime)
                                }
                            };
                            if replace {
                                best = Some((delta, mtime_ns, id_val.to_string(), disp));
                            }
                        } else if best.is_none() {
                            best = Some((i64::MAX, mtime_ns, id_val.to_string(), disp));
                        }
                    } else {
                        sid = id_val.to_string();
                        sfile = disp;
                        break;
                    }
                }
            }
        }
        if let Some((_, _, best_sid, best_file)) = best {
            sid = best_sid;
            sfile = best_file;
        }
    } else if agent == "omp" || agent == "omo" {
        let clean = clean_display_path(&target_cwd);
        let encode_seg = |p: &str| {
            p.trim_matches(['/', '\\']).replace(
                |c| matches!(c, '/' | '\\') || (cfg!(windows) && c == ':'),
                "-",
            )
        };
        let mut bucket_names: Vec<String> = Vec::new();
        if agent == "omp" {
            let tmp_canon = clean_display_path(
                &env::temp_dir()
                    .canonicalize()
                    .unwrap_or_else(|_| env::temp_dir()),
            );
            let home_clean = clean_display_path(&home);
            if let Some(rel) = clean.strip_prefix(&tmp_canon) {
                let r = encode_seg(rel);
                bucket_names.push(if r.is_empty() {
                    "-tmp".into()
                } else {
                    format!("-tmp-{}", r)
                });
            } else if let Some(rel) = clean.strip_prefix(&home_clean) {
                let r = encode_seg(rel);
                bucket_names.push(if r.is_empty() {
                    "-".into()
                } else {
                    format!("-{}", r)
                });
            }
        }
        let trimmed = encode_seg(&clean);
        let abs_bucket = format!("--{}--", trimmed);
        if !bucket_names.contains(&abs_bucket) {
            bucket_names.push(abs_bucket);
        }
        let sessions_root = home.join(format!(".{}", agent)).join("agent/sessions");
        let mut cands: Vec<PathBuf> = Vec::new();
        for enc in bucket_names {
            cands.extend(list_sorted_by_mtime(&sessions_root.join(enc), "jsonl"));
        }
        for cand in cands {
            if !passes_filter("", &cand, filter) {
                continue;
            }
            let mut cand_sid = if cfg!(windows) {
                let Some(id) = matching_omp_session_id(&cand, &target_cwd) else {
                    continue;
                };
                id
            } else {
                let line = read_first_line(&cand);
                serde_json::from_str::<Value>(&line)
                    .ok()
                    .and_then(|obj| Some(obj.get("id")?.as_str()?.trim().to_owned()))
                    .unwrap_or_default()
            };
            if cand_sid.is_empty()
                && let Some(stem) = cand.file_stem().and_then(|s| s.to_str())
            {
                cand_sid = stem.rsplit('_').next().unwrap_or(stem).to_string();
            }
            if passes_filter(&cand_sid, &cand, filter) {
                sfile = clean_display_path(&cand);
                sid = cand_sid;
                break;
            }
        }
    }

    DiscoveredSession {
        session_id: sid,
        session_file: sfile,
        title: String::new(),
    }
}

pub fn discover_session(agent: &str, raw_cwd: &str) -> DiscoveredSession {
    discover_session_filtered(agent, raw_cwd, None)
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

#[cfg(unix)]
fn unix_socket_send_recv(
    writer: &mut std::os::unix::net::UnixStream,
    reader: &mut BufReader<std::os::unix::net::UnixStream>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let mut line = serde_json::to_string(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    }))
    .map_err(|e| e.to_string())?;
    line.push('\n');
    writer
        .write_all(line.as_bytes())
        .and_then(|_| writer.flush())
        .map_err(|e| e.to_string())?;
    let mut resp = String::new();
    loop {
        resp.clear();
        let n = reader.read_line(&mut resp).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("EOF from herdr-core socket".to_string());
        }
        let Ok(v) = serde_json::from_str::<Value>(resp.trim()) else {
            continue;
        };
        if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
            if let Some(err) = v.get("error") {
                return Err(err.to_string());
            }
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
    }
}

#[cfg(unix)]
fn open_unix_core_rpc(
    sock_path: &Path,
) -> Result<
    (
        std::os::unix::net::UnixStream,
        BufReader<std::os::unix::net::UnixStream>,
    ),
    String,
> {
    use std::os::unix::net::UnixStream;
    use std::time::Duration;
    let stream = UnixStream::connect(sock_path).map_err(|e| e.to_string())?;
    let timeout = Some(Duration::from_secs(2));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let mut writer = stream.try_clone().map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream);
    unix_socket_send_recv(&mut writer, &mut reader, 1, "hello", serde_json::json!({}))?;
    Ok((writer, reader))
}

#[cfg(unix)]
fn send_terminal_labels_unix_socket(
    sock_path: &Path,
    term_id: &str,
    labels: &BTreeMap<String, String>,
) -> Result<(), String> {
    let (mut writer, mut reader) = open_unix_core_rpc(sock_path)?;
    unix_socket_send_recv(
        &mut writer,
        &mut reader,
        2,
        "terminal.label",
        serde_json::json!({ "terminal": term_id, "labels": labels }),
    )?;
    Ok(())
}

fn extract_labels_from_terminal_json(val: &Value) -> BTreeMap<String, String> {
    let raw = val.get("terminal").unwrap_or(val);
    let mut labels = BTreeMap::new();
    if let Some(obj) = raw.get("labels").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                labels.insert(k.clone(), s.to_string());
            }
        }
    }
    labels
}

#[cfg(unix)]
fn sync_own_terminal_labels_unix_socket(
    sock_path: &Path,
    term_id: &str,
    agent: &str,
    raw_stdin: &str,
    agy_db_path: Option<&Path>,
) -> Result<(), String> {
    let (mut writer, mut reader) = open_unix_core_rpc(sock_path)?;
    let mut next_id = 2u64;
    let cur_labels = if agent == "agy" {
        let val = unix_socket_send_recv(
            &mut writer,
            &mut reader,
            next_id,
            "terminal.get",
            serde_json::json!({ "terminal": term_id }),
        )?;
        next_id += 1;
        Some(extract_labels_from_terminal_json(&val))
    } else {
        None
    };

    let existing_sid = cur_labels
        .as_ref()
        .and_then(|l| l.get("keep.session_id").map(String::as_str));
    let Some(desired) =
        resolve_hook_labels_with_existing(agent, raw_stdin, agy_db_path, existing_sid)
    else {
        return Ok(());
    };

    let patch: BTreeMap<String, String> = if let Some(ref cur) = cur_labels {
        desired
            .into_iter()
            .filter(|(k, v)| {
                if v.is_empty() {
                    cur.contains_key(k)
                } else {
                    cur.get(k).map(String::as_str) != Some(v.as_str())
                }
            })
            .collect()
    } else {
        desired
    };

    if patch.is_empty() {
        return Ok(());
    }

    unix_socket_send_recv(
        &mut writer,
        &mut reader,
        next_id,
        "terminal.label",
        serde_json::json!({ "terminal": term_id, "labels": patch }),
    )?;
    Ok(())
}

/// Line appended to Claude Code's `CLAUDE_ENV_FILE` (sourced before its shell commands) so git there loads
/// herdr-keep's `pre-push` hook config through `GIT_CONFIG_*`. It goes after any include already set this
/// way (a count git accepts, like `+1` or `01`, is normalized to decimal; anything else is left untouched) and
/// is applied once, however often the file is sourced.
#[cfg(unix)]
pub fn claude_git_hook_env_line(hook_file: &str) -> String {
    let quoted = format!("'{}'", hook_file.replace('\'', "'\\''"));
    format!(
        "if [ -z \"${{HERDR_KEEP_GIT_HOOK:-}}\" ]; then _hk_n=\"${{GIT_CONFIG_COUNT:-0}}\"; _hk_n=\"${{_hk_n#+}}\"; \
         case \"$_hk_n\" in ''|*[!0-9]*) ;; *) \
         while [ \"${{_hk_n#0}}\" != \"$_hk_n\" ] && [ -n \"${{_hk_n#0}}\" ]; do _hk_n=\"${{_hk_n#0}}\"; done; \
         export HERDR_KEEP_GIT_HOOK=1 \"GIT_CONFIG_KEY_$_hk_n=include.path\" \
         \"GIT_CONFIG_VALUE_$_hk_n=\"{quoted} GIT_CONFIG_COUNT=$((_hk_n + 1)) ;; esac; unset _hk_n; fi\n"
    )
}

/// Claude Code's `SessionStart` hook: lets its shell commands record pushes through the `pre-push` hook.
/// Only Claude launched with herdr-keep's plugin runs this, so nothing outside Herdr changes.
#[cfg(unix)]
fn export_claude_git_hook_env() {
    let Some(env_file) = env::var_os("CLAUDE_ENV_FILE").filter(|v| !v.is_empty()) else {
        return;
    };
    let hook = crate::config::DaemonPaths::resolve(None, None)
        .app_home
        .join("git")
        .join("herdr-keep.gitconfig");
    if !hook.is_file() {
        return;
    }
    let line = claude_git_hook_env_line(&hook.to_string_lossy());
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(env_file)
        .and_then(|mut f| f.write_all(line.as_bytes()));
}

fn first_bool_in_obj(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    for k in keys {
        if obj.get(*k).and_then(|v| v.as_bool()) == Some(true) {
            return true;
        }
    }
    false
}

fn has_positive_depth(obj: &serde_json::Map<String, Value>) -> bool {
    for k in ["nesting_depth", "nestingDepth"] {
        if obj.get(k).and_then(|v| v.as_i64()).is_some_and(|n| n > 0) {
            return true;
        }
    }
    false
}

pub(crate) fn resolve_hook_labels_with_existing(
    agent: &str,
    raw_stdin: &str,
    agy_db_path: Option<&Path>,
    existing_sid: Option<&str>,
) -> Option<BTreeMap<String, String>> {
    let mut sid = String::new();
    let mut sfile = String::new();
    let mut parent_cid = String::new();
    let mut explicit_subagent = false;

    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw_stdin.trim()) {
        sid = first_str_in_obj(
            &obj,
            &[
                "session_id",
                "sessionId",
                "conversationId",
                "conversation_id",
                "thread_id",
                "threadId",
                "chat_id",
                "chatId",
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
        parent_cid = first_str_in_obj(&obj, &["parent_conversation_id", "parentConversationId"]);
        let has_parent_agent =
            !first_str_in_obj(&obj, &["parent_agent_id", "parentAgentId"]).is_empty();
        explicit_subagent = first_bool_in_obj(&obj, &["is_subagent", "isSubagent"])
            || has_positive_depth(&obj)
            || (agent != "agy" && (has_parent_agent || !parent_cid.is_empty()));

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
                            "chat_id",
                            "chatId",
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
                if parent_cid.is_empty() {
                    parent_cid = first_str_in_obj(
                        nested,
                        &["parent_conversation_id", "parentConversationId"],
                    );
                }
                if !explicit_subagent {
                    explicit_subagent = first_bool_in_obj(nested, &["is_subagent", "isSubagent"])
                        || has_positive_depth(nested)
                        || (agent != "agy"
                            && (!first_str_in_obj(nested, &["parent_agent_id", "parentAgentId"])
                                .is_empty()
                                || !parent_cid.is_empty()));
                }
            }
        }
    }

    let mut pending_sid = String::new();
    if agent == "agy" {
        let existing_sid_clean = existing_sid.map(str::trim).filter(|s| !s.is_empty());
        let db_opt = agy_db_path.filter(|db| db.is_file());
        if !parent_cid.is_empty() {
            match db_opt.map(|db| resolve_agy_conversation_from_db(db, &parent_cid)) {
                Some(AgyConversationResolution::Root {
                    conversation_id, ..
                })
                | Some(AgyConversationResolution::SubagentOfRoot {
                    root_id: conversation_id,
                    ..
                }) => {
                    sid = conversation_id;
                }
                Some(AgyConversationResolution::UnresolvedSubagent) => return None,
                Some(AgyConversationResolution::NotFound) | None => {
                    if existing_sid_clean.is_some_and(|ex| ex != parent_cid) {
                        pending_sid = parent_cid;
                        sid.clear();
                    } else {
                        sid = parent_cid;
                    }
                }
            }
        } else if explicit_subagent {
            return None;
        } else if !sid.is_empty()
            && let Some(db) = db_opt
        {
            match resolve_agy_conversation_from_db(db, &sid) {
                AgyConversationResolution::Root {
                    conversation_id, ..
                } => {
                    sid = conversation_id;
                }
                AgyConversationResolution::SubagentOfRoot { root_id, .. } => {
                    sid = root_id;
                }
                AgyConversationResolution::UnresolvedSubagent => return None,
                AgyConversationResolution::NotFound => {
                    if existing_sid_clean.is_some_and(|ex| ex != sid) {
                        pending_sid = std::mem::take(&mut sid);
                    }
                }
            }
        }
        // `agy` never owns `keep.session_file`; clear any stale subagent transcript path.
        sfile.clear();
    } else if explicit_subagent {
        return None;
    }

    if sid.is_empty() && sfile.is_empty() && pending_sid.is_empty() {
        return None;
    }

    let mut labels = BTreeMap::new();
    labels.insert("keep.agent".to_string(), agent.to_string());
    if !sid.is_empty() {
        labels.insert("keep.session_id".to_string(), sid);
        if agent == "agy" {
            labels.insert("keep.pending_session_id".to_string(), String::new());
        }
    } else if !pending_sid.is_empty() {
        labels.insert("keep.pending_session_id".to_string(), pending_sid);
    }
    if agent == "agy" {
        labels.insert("keep.session_file".to_string(), String::new());
    } else if !sfile.is_empty() {
        labels.insert("keep.session_file".to_string(), sfile);
    }
    Some(labels)
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn resolve_hook_labels(
    agent: &str,
    raw_stdin: &str,
    agy_db_path: Option<&Path>,
) -> Option<BTreeMap<String, String>> {
    resolve_hook_labels_with_existing(agent, raw_stdin, agy_db_path, None)
}

fn read_own_terminal_session_id_hc(term_id: &str) -> Option<String> {
    let hc_bin = find_hc_bin()?;
    let mut cmd = Command::new(hc_bin);
    cmd.arg("get").arg(term_id).arg("--json");
    crate::platform::hide_window(&mut cmd);
    let out = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val: Value = serde_json::from_slice(&out.stdout).ok()?;
    extract_labels_from_terminal_json(&val)
        .remove("keep.session_id")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn format_hook_osc7501(agent: &str, event: &str) -> Option<String> {
    let ag = agent.trim();
    if ag.is_empty() {
        return None;
    }
    let norm = event.trim().to_ascii_lowercase().replace('-', "_");
    let (state, extra) = match norm.as_str() {
        "working"
        | "before_agent"
        | "before_tool"
        | "pre_tool_use"
        | "user_prompt_submitted"
        | "before_submit_prompt" => ("working", ""),
        "blocked" | "notification" | "permission_request" => ("blocked", ":kind=permission"),
        "done" | "stop" | "agent_stop" | "after_agent" => ("done", ""),
        "idle" | "session_start" | "session_end" => ("idle", ""),
        _ => return None,
    };
    Some(format!("\x1b]7501;state={state}:app={ag}{extra}\x1b\\"))
}

fn emit_hook_osc7501(agent: &str, event: Option<&str>) {
    let Some(ev) = event else {
        return;
    };
    let Some(seq) = format_hook_osc7501(agent, ev) else {
        return;
    };
    #[cfg(unix)]
    if let Ok(mut tty) = std::fs::OpenOptions::new().write(true).open("/dev/tty") {
        let _ = tty.write_all(seq.as_bytes());
        let _ = tty.flush();
    }
    #[cfg(not(unix))]
    let _ = seq;
}

pub(crate) fn is_subagent_hook_payload(agent: &str, raw_stdin: &str) -> bool {
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw_stdin.trim()) else {
        return false;
    };
    let parent_cid = first_str_in_obj(&obj, &["parent_conversation_id", "parentConversationId"]);
    let has_parent_agent =
        !first_str_in_obj(&obj, &["parent_agent_id", "parentAgentId"]).is_empty();
    if first_bool_in_obj(&obj, &["is_subagent", "isSubagent"])
        || has_positive_depth(&obj)
        || (agent != "agy" && (has_parent_agent || !parent_cid.is_empty()))
    {
        return true;
    }
    for nk in ["session", "conversation", "payload", "context"] {
        if let Some(Value::Object(nested)) = obj.get(nk) {
            let nested_parent_cid =
                first_str_in_obj(nested, &["parent_conversation_id", "parentConversationId"]);
            let nested_parent_agent =
                !first_str_in_obj(nested, &["parent_agent_id", "parentAgentId"]).is_empty();
            if first_bool_in_obj(nested, &["is_subagent", "isSubagent"])
                || has_positive_depth(nested)
                || (agent != "agy" && (nested_parent_agent || !nested_parent_cid.is_empty()))
            {
                return true;
            }
        }
    }
    false
}

pub fn run_hook_cli(agent: &str, event: Option<&str>) -> i32 {
    let emit_json_ack = || {
        if matches!(agent, "agy" | "gemini" | "cursor" | "copilot" | "grok") {
            let _ = writeln!(io::stdout(), "{{}}");
            let _ = io::stdout().flush();
        }
    };

    let term_id = env::var("HC_TERMINAL_ID")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if term_id.is_empty() || agent.trim().is_empty() {
        emit_json_ack();
        return 0;
    }

    let mut raw = String::new();
    if !io::stdin().is_terminal() {
        let _ = io::stdin().read_to_string(&mut raw);
    }

    if !is_subagent_hook_payload(agent, &raw) {
        emit_hook_osc7501(agent, event);
    }
    #[cfg(unix)]
    if agent == "claude" {
        export_claude_git_hook_env();
    }

    let agy_db = (agent == "agy")
        .then(|| home_dir().join(".gemini/antigravity-cli/conversation_summaries.db"));

    #[cfg(unix)]
    {
        let paths = crate::config::DaemonPaths::resolve(None, None);
        if sync_own_terminal_labels_unix_socket(
            &paths.core_sock_path,
            &term_id,
            agent,
            &raw,
            agy_db.as_deref(),
        )
        .is_ok()
        {
            emit_json_ack();
            return 0;
        }
    }

    let existing_sid = (agent == "agy")
        .then(|| read_own_terminal_session_id_hc(&term_id))
        .flatten();
    if let Some(labels) =
        resolve_hook_labels_with_existing(agent, &raw, agy_db.as_deref(), existing_sid.as_deref())
    {
        write_own_terminal_labels_hc(&term_id, &labels);
    }

    emit_json_ack();
    0
}

fn write_own_terminal_labels_hc(term_id: &str, labels: &BTreeMap<String, String>) {
    let debug = env::var("HERDR_KEEPD_DEBUG").ok().as_deref() == Some("1");
    let Some(hc_bin) = find_hc_bin() else {
        if debug {
            let _ = writeln!(io::stderr(), "herdr-keepd hook: hc binary not found");
        }
        return;
    };
    let mut cmd = Command::new(hc_bin);
    cmd.arg("label").arg(term_id);
    for (k, v) in labels {
        cmd.arg(format!("{}={}", k, v));
    }
    crate::platform::hide_window(&mut cmd);
    let res = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    if debug {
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
                let _ = writeln!(io::stderr(), "herdr-keepd hook: failed to run hc: {}", e);
            }
            _ => {}
        }
    }
}

/// Writes labels onto the calling terminal (`HC_TERMINAL_ID`) via the core socket, falling back to `hc label`.
/// Best effort: hook callers must never fail or block the host program because of label delivery.
pub(crate) fn write_own_terminal_labels(term_id: &str, labels: &BTreeMap<String, String>) {
    #[cfg(unix)]
    let sock_ok = {
        let paths = crate::config::DaemonPaths::resolve(None, None);
        send_terminal_labels_unix_socket(&paths.core_sock_path, term_id, labels).is_ok()
    };
    #[cfg(not(unix))]
    let sock_ok = false;
    if sock_ok {
        return;
    }
    write_own_terminal_labels_hc(term_id, labels);
}

#[cfg(test)]
pub(crate) static TEST_HOME_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
pub(crate) struct TestHomeGuard {
    prev_home: Option<std::ffi::OsString>,
    prev_userprofile: Option<std::ffi::OsString>,
}

#[cfg(test)]
impl TestHomeGuard {
    pub(crate) fn set(path: &Path) -> Self {
        let prev_home = env::var_os("HOME");
        let prev_userprofile = env::var_os("USERPROFILE");
        // SAFETY: tests that set or read these hold TEST_HOME_LOCK.
        unsafe {
            env::set_var("HOME", path);
            env::set_var("USERPROFILE", path);
        }
        Self {
            prev_home,
            prev_userprofile,
        }
    }
}

#[cfg(test)]
impl Drop for TestHomeGuard {
    fn drop(&mut self) {
        for (key, prev) in [
            ("HOME", self.prev_home.take()),
            ("USERPROFILE", self.prev_userprofile.take()),
        ] {
            // SAFETY: as in `set`.
            unsafe {
                match prev {
                    Some(v) => env::set_var(key, v),
                    None => env::remove_var(key),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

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
            "API: Diagnose api.example.com access failure"
        );
        assert_eq!(
            clean_harness_title("π > 󰓩 SUBTAB: Fix remote Settle delay", "", ""),
            "SUBTAB: Fix remote Settle delay"
        );
        assert_eq!(
            clean_harness_title(
                "⏸ keep-1796809539-a92eed-a92eed",
                "/tmp/w/keep-1796809539-a92eed-a92eed",
                ""
            ),
            ""
        );
        assert_eq!(
            clean_harness_title("… keep-1796809539-a92eed-a92eed", "", ""),
            ""
        );
        assert_eq!(
            clean_harness_title("!important CSS fix", "", ""),
            "!important CSS fix"
        );
        assert_eq!(
            clean_harness_title("keep-project-home", "", ""),
            "keep-project-home"
        );
        assert!(is_auto_placeholder_title("keep-1796809539-a92eed", ""));
        assert!(!is_auto_placeholder_title("keep-project-home", ""));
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

        // Exact subagent sid (1-hop & 2-hop) walks parent_conversation_id to root and never returns empty child title.
        let conn = Connection::open(&db_path).expect("open sqlite");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-sub-empty",
                "",
                "cid-1",
                uri_json,
                "2026-11-29 12:00:00"
            ],
        )
        .expect("insert cid-sub-empty");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-grandchild",
                "",
                "cid-sub-empty",
                uri_json,
                "2026-11-29 12:05:00"
            ],
        )
        .expect("insert cid-grandchild");
        // Cycle guard check
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-cyc-a",
                "Cycle",
                "cid-cyc-b",
                uri_json,
                "2026-11-29 12:06:00"
            ],
        )
        .expect("insert cid-cyc-a");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-cyc-b",
                "",
                "cid-cyc-a",
                uri_json,
                "2026-11-29 12:07:00"
            ],
        )
        .expect("insert cid-cyc-b");
        drop(conn);

        let sub1 = read_agy_conversation_meta_from_db(&db_path, &cwd_str, "cid-sub-empty")
            .expect("1-hop subagent resolves to root");
        assert_eq!(sub1.session_id, "cid-1");
        assert_eq!(sub1.title, "Real Session One");

        let sub2 = read_agy_conversation_meta_from_db(&db_path, &cwd_str, "cid-grandchild")
            .expect("2-hop subagent resolves to root");
        assert_eq!(sub2.session_id, "cid-1");
        assert_eq!(sub2.title, "Real Session One");

        let cyc = read_agy_conversation_meta_from_db(&db_path, &cwd_str, "cid-cyc-b");
        assert!(
            cyc.is_none(),
            "cycle terminates safely as unresolved without returning a fake root"
        );
        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-cyc-b"),
            AgyConversationResolution::UnresolvedSubagent
        );

        // Hook resolution for agy subagent preserves root session_id and explicitly clears keep.session_file.
        let sub_hook = resolve_hook_labels(
            "agy",
            r#"{"conversation_id":"cid-grandchild","transcript_path":"/tmp/sub.jsonl"}"#,
            Some(&db_path),
        )
        .expect("subagent hook labels");
        assert_eq!(
            sub_hook.get("keep.session_id").map(String::as_str),
            Some("cid-1")
        );
        assert_eq!(
            sub_hook.get("keep.session_file").map(String::as_str),
            Some("")
        );

        let root_hook = resolve_hook_labels(
            "agy",
            r#"{"conversation_id":"cid-1","transcript_path":"/tmp/root.jsonl"}"#,
            Some(&db_path),
        )
        .expect("root hook labels");
        assert_eq!(
            root_hook.get("keep.session_id").map(String::as_str),
            Some("cid-1")
        );
        assert_eq!(
            root_hook.get("keep.session_file").map(String::as_str),
            Some("")
        );

        assert!(
            resolve_hook_labels(
                "agy",
                r#"{"conversation_id":"cid-x","is_subagent":true}"#,
                Some(&db_path)
            )
            .is_none()
        );
    }

    #[test]
    fn agy_resolution_handles_orphan_subagents_dangling_parents_and_hook_protection() {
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
                nesting_depth INTEGER NOT NULL DEFAULT 0,
                agent_name TEXT NOT NULL DEFAULT '',
                workspace_uris TEXT,
                last_modified_time TEXT
            );",
        )
        .expect("create full schema table");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).expect("json");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "cid-root",
                "Root Task",
                "",
                0,
                "",
                uri_json,
                "2026-12-09 10:00:00+00:00"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "cid-sub",
                "",
                "cid-root",
                1,
                "research",
                uri_json,
                "2026-12-09 10:01:00+00:00"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "cid-orphan-agent",
                "",
                "",
                0,
                "self",
                uri_json,
                "2026-12-09 10:05:00+00:00"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "cid-orphan-depth",
                "",
                "",
                1,
                "",
                uri_json,
                "2026-12-09 10:06:00+00:00"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                "cid-dangling",
                "",
                "cid-missing-parent",
                1,
                "research",
                uri_json,
                "2026-12-09 10:07:00+00:00"
            ],
        )
        .unwrap();
        drop(conn);

        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-root"),
            AgyConversationResolution::Root {
                conversation_id: "cid-root".into(),
                title: "Root Task".into(),
            }
        );
        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-sub"),
            AgyConversationResolution::SubagentOfRoot {
                root_id: "cid-root".into(),
                root_title: "Root Task".into(),
            }
        );
        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-orphan-agent"),
            AgyConversationResolution::UnresolvedSubagent
        );
        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-orphan-depth"),
            AgyConversationResolution::UnresolvedSubagent
        );
        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-dangling"),
            AgyConversationResolution::UnresolvedSubagent
        );
        assert_eq!(
            resolve_agy_conversation_from_db(&db_path, "cid-uncommitted"),
            AgyConversationResolution::NotFound
        );

        let cwd_str = repo_dir.to_string_lossy().to_string();
        let cwd_hit = read_agy_conversation_meta_from_db(&db_path, &cwd_str, "")
            .expect("cwd fallback skips orphan subagents and picks root");
        assert_eq!(cwd_hit.session_id, "cid-root");
        assert_eq!(cwd_hit.title, "Root Task");

        assert!(
            resolve_hook_labels_with_existing(
                "agy",
                r#"{"conversationId":"cid-orphan-agent"}"#,
                Some(&db_path),
                Some("cid-root"),
            )
            .is_none()
        );
        assert!(
            resolve_hook_labels_with_existing(
                "agy",
                r#"{"conversationId":"cid-dangling"}"#,
                Some(&db_path),
                Some("cid-root"),
            )
            .is_none()
        );
        let uncommitted_switch = resolve_hook_labels_with_existing(
            "agy",
            r#"{"conversationId":"cid-uncommitted"}"#,
            Some(&db_path),
            Some("cid-root"),
        )
        .expect("uncommitted switch retains candidate via keep.pending_session_id");
        assert!(!uncommitted_switch.contains_key("keep.session_id"));
        assert_eq!(
            uncommitted_switch
                .get("keep.pending_session_id")
                .map(String::as_str),
            Some("cid-uncommitted")
        );
        assert_eq!(
            uncommitted_switch
                .get("keep.session_file")
                .map(String::as_str),
            Some("")
        );

        let fresh_uncommitted = resolve_hook_labels_with_existing(
            "agy",
            r#"{"conversationId":"cid-uncommitted","transcriptPath":"/tmp/new.jsonl"}"#,
            Some(&db_path),
            None,
        )
        .expect("fresh terminal without existing sid accepts initial stamp");
        assert_eq!(
            fresh_uncommitted.get("keep.session_id").map(String::as_str),
            Some("cid-uncommitted")
        );
        assert_eq!(
            fresh_uncommitted
                .get("keep.pending_session_id")
                .map(String::as_str),
            Some("")
        );
        assert_eq!(
            fresh_uncommitted
                .get("keep.session_file")
                .map(String::as_str),
            Some("")
        );

        let sub_to_root = resolve_hook_labels_with_existing(
            "agy",
            r#"{"conversationId":"cid-sub","transcriptPath":"/tmp/sub.jsonl"}"#,
            Some(&db_path),
            Some("cid-sub"),
        )
        .expect("subagent resolves to root and clears keep.session_file");
        assert_eq!(
            sub_to_root.get("keep.session_id").map(String::as_str),
            Some("cid-root")
        );
        assert_eq!(
            sub_to_root
                .get("keep.pending_session_id")
                .map(String::as_str),
            Some("")
        );
        assert_eq!(
            sub_to_root.get("keep.session_file").map(String::as_str),
            Some("")
        );
    }

    #[test]
    fn parse_iso_timestamp_ms_parses_agy_and_iso_variants() {
        // 2026-11-29 13:36:02.293994+00:00
        let ms_agy = parse_iso_timestamp_ms("2026-11-29 13:36:02.293994+00:00")
            .expect("parse sqlite microsecond timestamp");
        assert_eq!(ms_agy, 1_795_959_362_293);

        // 2026-11-30T04:50:15Z
        let ms_z = parse_iso_timestamp_ms("2026-11-30T04:50:15Z").expect("parse Z timestamp");
        assert_eq!(ms_z, 1_796_014_215_000);

        // Single-digit fractional second + positive/negative offsets + compact offset
        assert_eq!(
            parse_iso_timestamp_ms("2026-11-30T04:50:15.5Z"),
            Some(1_796_014_215_500)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-11-30T13:50:15+09:00"),
            Some(1_796_014_215_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-11-29T23:50:15-0500"),
            Some(1_796_014_215_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-11-29 10:00:00"),
            Some(1_795_946_400_000)
        );
        // Leap day vs non-leap day
        assert!(parse_iso_timestamp_ms("2024-02-29T00:00:00Z").is_some());
        assert!(parse_iso_timestamp_ms("2026-02-29T00:00:00Z").is_none());
        assert!(parse_iso_timestamp_ms("2026-11-30T25:00:00Z").is_none());
        assert!(parse_iso_timestamp_ms("not-a-timestamp").is_none());
    }

    #[test]
    fn read_agy_conversation_meta_from_db_filtered_respects_min_modified_and_excludes() {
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
                "cid-old",
                "Old Session",
                "",
                uri_json,
                "2026-11-29 13:36:02.293994+00:00"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-claimed",
                "Claimed Newer Session",
                "",
                uri_json,
                "2026-11-30T04:50:15Z"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "cid-mine",
                "My New Session",
                "",
                uri_json,
                "2026-11-30T04:50:10Z"
            ],
        )
        .unwrap();
        drop(conn);

        let cwd_str = repo_dir.to_string_lossy().to_string();
        let min_ms = parse_iso_timestamp_ms("2026-11-30T04:50:00Z").unwrap();

        // Filter rejects cid-old (too old) and cid-claimed (excluded), returning cid-mine.
        let mut excl = BTreeSet::new();
        excl.insert("cid-claimed".to_string());
        let filter = SessionDiscoveryFilter {
            min_modified_ms: Some(min_ms),
            exclude_session_ids: excl,
            ..Default::default()
        };
        let hit =
            read_agy_conversation_meta_from_db_filtered(&db_path, &cwd_str, "", Some(&filter))
                .expect("should find cid-mine");
        assert_eq!(hit.session_id, "cid-mine");
        assert_eq!(hit.title, "My New Session");

        // Rejects everything if min_modified_ms is after all rows (outside 2s tolerance).
        let strict_filter = SessionDiscoveryFilter {
            min_modified_ms: Some(parse_iso_timestamp_ms("2026-11-30T04:50:18Z").unwrap()),
            ..Default::default()
        };
        assert!(
            read_agy_conversation_meta_from_db_filtered(
                &db_path,
                &cwd_str,
                "",
                Some(&strict_filter)
            )
            .is_none()
        );

        // Within 2s jitter tolerance still succeeds.
        let jitter_filter = SessionDiscoveryFilter {
            min_modified_ms: Some(parse_iso_timestamp_ms("2026-11-30T04:50:16.5Z").unwrap()),
            ..Default::default()
        };
        let jitter_hit = read_agy_conversation_meta_from_db_filtered(
            &db_path,
            &cwd_str,
            "",
            Some(&jitter_filter),
        )
        .expect("within 2s jitter");
        assert_eq!(jitter_hit.session_id, "cid-claimed");

        // Exact session_id lookup ignores filter even if old and in exclude_session_ids.
        let mut exact_excl = BTreeSet::new();
        exact_excl.insert("cid-old".to_string());
        let exact_filter = SessionDiscoveryFilter {
            min_modified_ms: Some(parse_iso_timestamp_ms("2026-11-30T05:00:00Z").unwrap()),
            exclude_session_ids: exact_excl,
            ..Default::default()
        };
        let exact_hit = read_agy_conversation_meta_from_db_filtered(
            &db_path,
            &cwd_str,
            "cid-old",
            Some(&exact_filter),
        )
        .expect("exact sid lookup ignores filter");
        assert_eq!(exact_hit.title, "Old Session");
    }

    #[test]
    fn discover_session_filtered_omp_and_claude_skip_older_and_claimed_files() {
        let _lock = TEST_HOME_LOCK.blocking_lock();
        let dir = tempfile::tempdir().expect("tempdir");
        let home_dir_tmp = dir.path().join("home");
        let repo_dir = dir.path().join("repo");
        fs::create_dir_all(&home_dir_tmp).unwrap();
        fs::create_dir_all(&repo_dir).unwrap();
        let _guard = TestHomeGuard::set(&home_dir_tmp);

        let canon_repo = canonical_path(&repo_dir);
        let clean_repo = clean_display_path(&canon_repo);
        let now_sys = SystemTime::now();
        let now_ms =
            i64::try_from(now_sys.duration_since(UNIX_EPOCH).unwrap().as_millis()).unwrap();

        // 1. OMP: old file + claimed newest file + unclaimed newer file
        let omp_enc = format!(
            "--{}--",
            clean_repo
                .trim_matches(['/', '\\'])
                .replace(['/', '\\'], "-")
        );
        #[cfg(windows)]
        let omp_enc = omp_enc.replace(':', "-");
        let omp_dir = home_dir_tmp.join(".omp/agent/sessions").join(omp_enc);
        fs::create_dir_all(&omp_dir).unwrap();

        let omp_old = omp_dir.join("2026-11-28_omp-old.jsonl");
        let omp_claimed = omp_dir.join("2026-11-30_omp-claimed.jsonl");
        let omp_mine = omp_dir.join("2026-11-30_omp-mine.jsonl");
        {
            let f_old = File::create(&omp_old).unwrap();
            writeln!(
                &f_old,
                "{}",
                serde_json::json!({ "id": "omp-old", "type": "session", "cwd": canon_repo })
            )
            .unwrap();
            f_old
                .set_modified(now_sys - Duration::from_secs(600))
                .unwrap();

            let f_mine = File::create(&omp_mine).unwrap();
            #[cfg(windows)]
            writeln!(&f_mine, r#"{{"type":"session_title","title":"Fixture"}}"#).unwrap();
            writeln!(
                &f_mine,
                "{}",
                serde_json::json!({ "id": "omp-mine", "type": "session", "cwd": canon_repo })
            )
            .unwrap();
            f_mine
                .set_modified(now_sys - Duration::from_secs(1))
                .unwrap();

            let f_claimed = File::create(&omp_claimed).unwrap();
            writeln!(
                &f_claimed,
                "{}",
                serde_json::json!({ "id": "omp-claimed", "type": "session", "cwd": canon_repo })
            )
            .unwrap();
            f_claimed.set_modified(now_sys).unwrap();
        }
        #[cfg(windows)]
        {
            let other = dir.path().join("other-repo");
            fs::create_dir(&other).unwrap();
            let file = File::create(omp_dir.join("2026-11-30_omp-other.jsonl")).unwrap();
            writeln!(
                &file,
                "{}",
                serde_json::json!({ "id": "omp-other", "type": "session", "cwd": other })
            )
            .unwrap();
            file.set_modified(now_sys + Duration::from_secs(1)).unwrap();
        }

        // Only omp_old exists relative to a strict min_modified_ms when omp_claimed & omp_mine are excluded
        let mut omp_excl_ids = BTreeSet::new();
        omp_excl_ids.insert("omp-claimed".to_string());
        let omp_filter = SessionDiscoveryFilter {
            min_modified_ms: Some(now_ms - 10_000),
            exclude_session_ids: omp_excl_ids,
            ..Default::default()
        };
        let omp_hit =
            discover_session_filtered("omp", &repo_dir.to_string_lossy(), Some(&omp_filter));
        assert_eq!(omp_hit.session_id, "omp-mine");
        assert_eq!(omp_hit.session_file, clean_display_path(&omp_mine));

        // If omp_mine is also excluded by file path, omp_old must NOT be returned because it's older than min_modified_ms
        let mut omp_excl_files = BTreeSet::new();
        omp_excl_files.insert(clean_display_path(&omp_mine));
        let omp_filter_none = SessionDiscoveryFilter {
            min_modified_ms: Some(now_ms - 10_000),
            exclude_session_ids: ["omp-claimed".to_string()].into_iter().collect(),
            exclude_session_files: omp_excl_files,
            ..Default::default()
        };
        let omp_miss =
            discover_session_filtered("omp", &repo_dir.to_string_lossy(), Some(&omp_filter_none));
        assert!(omp_miss.session_id.is_empty());
        assert!(omp_miss.session_file.is_empty());

        // 2. Claude: .claude/sessions/*.json with excluded sid keeps searching + .claude/projects/*/*.jsonl skips old/claimed
        let claude_sessions = home_dir_tmp.join(".claude/sessions");
        let claude_enc = clean_repo.replace(['/', '\\', '.', '_', ':'], "-");
        let claude_proj = home_dir_tmp.join(".claude/projects").join(claude_enc);
        fs::create_dir_all(&claude_sessions).unwrap();
        fs::create_dir_all(&claude_proj).unwrap();

        let s_claimed_json = claude_sessions.join("101.json");
        let s_claimed_jsonl = claude_proj.join("cl-claimed.jsonl");
        let s_old_jsonl = claude_proj.join("cl-old.jsonl");
        let s_mine_jsonl = claude_proj.join("cl-mine.jsonl");
        fs::write(
            &s_claimed_json,
            serde_json::json!({ "cwd": canon_repo, "sessionId": "cl-claimed" }).to_string(),
        )
        .unwrap();
        {
            let f1 = File::create(&s_claimed_jsonl).unwrap();
            writeln!(
                &f1,
                r#"{{"type":"user","message":{{"role":"user","content":"claimed"}}}}"#
            )
            .unwrap();
            f1.set_modified(now_sys).unwrap();

            let f2 = File::create(&s_old_jsonl).unwrap();
            writeln!(
                &f2,
                r#"{{"type":"user","message":{{"role":"user","content":"old"}}}}"#
            )
            .unwrap();
            f2.set_modified(now_sys - Duration::from_secs(600)).unwrap();

            let f3 = File::create(&s_mine_jsonl).unwrap();
            writeln!(
                &f3,
                r#"{{"type":"user","message":{{"role":"user","content":"mine"}}}}"#
            )
            .unwrap();
            f3.set_modified(now_sys - Duration::from_secs(1)).unwrap();
        }

        let cl_filter = SessionDiscoveryFilter {
            min_modified_ms: Some(now_ms - 10_000),
            exclude_session_ids: ["cl-claimed".to_string()].into_iter().collect(),
            ..Default::default()
        };
        let cl_hit =
            discover_session_filtered("claude", &repo_dir.to_string_lossy(), Some(&cl_filter));
        assert_eq!(cl_hit.session_id, "cl-mine");
        assert_eq!(cl_hit.session_file, clean_display_path(&s_mine_jsonl));

        // Also test second .claude/sessions/*.json entry found after skipping excluded first entry
        let s_mine_json = claude_sessions.join("102.json");
        fs::write(
            &s_mine_json,
            serde_json::json!({ "cwd": canon_repo, "sessionId": "cl-mine-2" }).to_string(),
        )
        .unwrap();
        let cl_filter_2 = SessionDiscoveryFilter {
            min_modified_ms: Some(now_ms - 10_000),
            exclude_session_ids: ["cl-claimed".to_string()].into_iter().collect(),
            ..Default::default()
        };
        let cl_hit_2 =
            discover_session_filtered("claude", &repo_dir.to_string_lossy(), Some(&cl_filter_2));
        assert_eq!(cl_hit_2.session_id, "cl-mine-2");

        // 3. Deterministic foreground_pid lookup picks PID 101's older entry over newer PID 102 when unclaimed
        let cl_pid_filter = SessionDiscoveryFilter {
            foreground_pid: Some(101),
            ..Default::default()
        };
        let pid_hit =
            discover_session_filtered("claude", &repo_dir.to_string_lossy(), Some(&cl_pid_filter));
        assert_eq!(pid_hit.session_id, "cl-claimed");

        // 4. Empty cwd never scans $HOME
        let empty_hit = discover_session_filtered("claude", "   ", None);
        assert!(empty_hit.session_id.is_empty());
        assert!(empty_hit.session_file.is_empty());

        // 5. Fallback session scan gate blocks idle shells
        assert!(!can_scan_fallback_sessions(false, 0, "-zsh"));
        assert!(!can_scan_fallback_sessions(false, 0, "bash"));
        assert!(can_scan_fallback_sessions(true, 0, "-zsh"));
        assert!(can_scan_fallback_sessions(false, 1, "-zsh"));
        assert!(can_scan_fallback_sessions(false, 0, "claude"));

        // 6. First message fallback extracts clean title
        assert_eq!(
            extract_first_message_title(
                Some("<system>ignored</system>\nFix websocket reconnect race"),
                &clean_repo,
                &clean_repo
            ),
            "Fix websocket reconnect race"
        );
    }

    #[test]
    fn read_session_jsonl_title_recovers_when_tail_seek_lands_mid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("huge-utf8.jsonl");
        let mut raw = Vec::new();
        raw.extend_from_slice(br#"{"type":"user","message":{"content":"Initial seed"}}"#);
        raw.push(b'\n');
        // Pad > 70KB using 3-byte UTF-8 Hangul chars across lines so file_len - 65536 splits a char
        let filler_line = format!(
            "{{\"type\":\"assistant\",\"message\":\"{}\"}}\n",
            "가".repeat(300)
        );
        while raw.len() < 70_000 {
            raw.extend_from_slice(filler_line.as_bytes());
        }
        // Adjust padding by 1 byte if needed so seek_pos lands inside a multi-byte char
        let target_trail =
            b"{\"customTitle\":\"Recovered Korean \xED\x95\x9C\xEA\xB8\x80 Title\"}\n";
        let final_len = raw.len() + target_trail.len();
        let seek_pos = final_len - 65_536;
        if seek_pos < raw.len() && (raw[seek_pos] & 0b1100_0000) == 0b1100_0000 {
            raw.push(b' ');
        }
        raw.extend_from_slice(target_trail);
        fs::write(&file, &raw).unwrap();

        let title = read_session_jsonl_title("claude", &file.to_string_lossy());
        assert_eq!(title, "Recovered Korean 한글 Title");
    }

    #[test]
    fn codex_session_discovery_matches_nearest_started_at_timestamp() {
        let _lock = TEST_HOME_LOCK.blocking_lock();
        let home_dir = tempfile::tempdir().unwrap();
        let _home_guard = TestHomeGuard::set(home_dir.path());
        let repo_dir = tempfile::tempdir().unwrap();
        let canon_repo = clean_display_path(&canonical_path(repo_dir.path()));

        let sess_dir = home_dir.path().join(".codex/sessions/2026/12/01");
        fs::create_dir_all(&sess_dir).unwrap();

        let f_earlier = sess_dir.join("rollout-earlier.jsonl");
        let f_later = sess_dir.join("rollout-later.jsonl");
        let f_stale = sess_dir.join("rollout-stale.jsonl");

        fs::write(
            &f_stale,
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex-stale",
                    "cwd": canon_repo,
                    "timestamp": "2026-12-01T00:00:00Z"
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            &f_earlier,
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex-earlier",
                    "cwd": canon_repo,
                    "timestamp": "2026-12-01T10:00:05Z"
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            &f_later,
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex-later",
                    "cwd": canon_repo,
                    "timestamp": "2026-12-01T10:01:00Z"
                }
            })
            .to_string(),
        )
        .unwrap();

        // Tab started at 10:00:06Z must pick codex-earlier even though codex-later has newer mtime!
        let filter_early = SessionDiscoveryFilter {
            started_at_ms: Some(parse_iso_timestamp_ms("2026-12-01T10:00:06Z").unwrap()),
            ..Default::default()
        };
        let hit_early = discover_session_filtered(
            "codex",
            &repo_dir.path().to_string_lossy(),
            Some(&filter_early),
        );
        assert_eq!(hit_early.session_id, "codex-earlier");

        // Tab started at 10:00:59Z must pick codex-later.
        let filter_late = SessionDiscoveryFilter {
            started_at_ms: Some(parse_iso_timestamp_ms("2026-12-01T10:00:59Z").unwrap()),
            ..Default::default()
        };
        let hit_late = discover_session_filtered(
            "codex",
            &repo_dir.path().to_string_lossy(),
            Some(&filter_late),
        );
        assert_eq!(hit_late.session_id, "codex-later");
    }

    #[cfg(unix)]
    #[test]
    fn claude_env_line_appends_the_hook_include_once_after_existing_ones() {
        let dir = tempfile::TempDir::new().unwrap();
        let env_file = dir.path().join("claude.env");
        let hook = "/app home/it's/herdr-keep.gitconfig";
        let line = claude_git_hook_env_line(hook);
        // Claude may source the file before every command; the include must still be added once.
        std::fs::write(&env_file, format!("{line}{line}")).unwrap();
        let script = format!(
            ". '{0}'; . '{0}'; git config --get-all include.path",
            env_file.display()
        );
        let includes = |count: &str| {
            let out = std::process::Command::new("sh")
                .args(["-c", &script])
                .current_dir(dir.path())
                .env_clear()
                .env("PATH", std::env::var("PATH").unwrap_or_default())
                .env("HOME", dir.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_COUNT", count)
                .env("GIT_CONFIG_KEY_0", "include.path")
                .env("GIT_CONFIG_VALUE_0", "/user/own.gitconfig")
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        // `+1` and `01` are counts git accepts; they must not become variable names like `GIT_CONFIG_KEY_+1`.
        for count in ["1", "+1", "01"] {
            assert_eq!(
                includes(count),
                vec!["/user/own.gitconfig", hook],
                "count {count}"
            );
        }
        // A count git would reject is left alone rather than made worse.
        assert!(includes("x").is_empty());
    }

    #[test]
    fn clean_harness_title_and_placeholder_handle_pi_and_all_braille_spinners() {
        assert_eq!(
            clean_harness_title("π ⠸ 󰾆 TASK1", "/tmp/w", "/tmp/w"),
            "TASK1"
        );
        assert_eq!(clean_harness_title("π ⣠ TASK3", "", ""), "TASK3");
        assert_eq!(
            clean_harness_title("⣾⣽⣻⢿⡿⣟⣯⣷ Build server", "", ""),
            "Build server"
        );
        assert_eq!(clean_harness_title("π", "", ""), "");
        assert_eq!(clean_harness_title("πr^2 formula", "", ""), "πr^2 formula");
        assert!(is_auto_placeholder_title("π ⠸ Fix bug", ""));
        assert!(is_auto_placeholder_title("π", ""));
        assert_eq!(
            clean_harness_title_lexical("π ⠸ repo", "/nonexistent/mount/repo", ""),
            ""
        );
        assert_eq!(
            clean_harness_title_lexical("π ⠸ Fix bug", "/nonexistent/mount/repo", ""),
            "Fix bug"
        );
        #[cfg(unix)]
        {
            let tmp = tempfile::TempDir::new().unwrap();
            let long_leaf = "x".repeat(125);
            let real_dir = tmp.path().join(&long_leaf);
            let link_dir = tmp.path().join("s");
            std::fs::create_dir_all(&real_dir).unwrap();
            std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
            assert_eq!(
                clean_harness_title(&long_leaf, &link_dir.to_string_lossy(), ""),
                ""
            );
        }
    }

    #[test]
    fn format_hook_osc7501_and_multi_agent_session_capture() {
        assert_eq!(
            format_hook_osc7501("gemini", "before_agent").as_deref(),
            Some("\x1b]7501;state=working:app=gemini\x1b\\")
        );
        assert_eq!(
            format_hook_osc7501("copilot", "permission_request").as_deref(),
            Some("\x1b]7501;state=blocked:app=copilot:kind=permission\x1b\\")
        );
        assert_eq!(
            format_hook_osc7501("cursor", "stop").as_deref(),
            Some("\x1b]7501;state=done:app=cursor\x1b\\")
        );
        assert_eq!(
            format_hook_osc7501("gemini", "session_end").as_deref(),
            Some("\x1b]7501;state=idle:app=gemini\x1b\\")
        );
        assert_eq!(format_hook_osc7501("", "working"), None);
        assert_eq!(format_hook_osc7501("gemini", "unknown_ev"), None);

        let copilot_labels = resolve_hook_labels("copilot", r#"{"sessionId":"cop-123"}"#, None)
            .expect("copilot sessionId captured");
        assert_eq!(
            copilot_labels.get("keep.session_id").map(String::as_str),
            Some("cop-123")
        );
        let gemini_labels = resolve_hook_labels(
            "gemini",
            r#"{"session_id":"gem-1","transcript_path":"/tmp/gem.json"}"#,
            None,
        )
        .expect("gemini labels captured");
        assert_eq!(
            gemini_labels.get("keep.session_id").map(String::as_str),
            Some("gem-1")
        );
        assert!(
            resolve_hook_labels(
                "copilot",
                r#"{"sessionId":"sub-1","parentAgentId":"root-1"}"#,
                None,
            )
            .is_none(),
            "copilot subagent events must not overwrite parent keep.session_id"
        );
        assert!(
            resolve_hook_labels(
                "cursor",
                r#"{"conversation_id":"sub-2","parent_agent_id":"root-2"}"#,
                None,
            )
            .is_none()
        );
        assert!(
            is_subagent_hook_payload(
                "copilot",
                r#"{"sessionId":"sub-1","parentAgentId":"root-1"}"#
            ),
            "subagent payload helper must suppress OSC 7501 status updates"
        );
        assert!(is_subagent_hook_payload(
            "gemini",
            r#"{"session_id":"sub-3","parent_conversation_id":"root-3"}"#
        ));
        assert!(!is_subagent_hook_payload(
            "gemini",
            r#"{"session_id":"root-3"}"#
        ));
        assert!(
            resolve_hook_labels(
                "gemini",
                r#"{"session_id":"sub-3","parent_conversation_id":"root-3"}"#,
                None,
            )
            .is_none(),
            "non-agy subagent events with parent_conversation_id must not overwrite parent session"
        );
    }
}
