use serde::Deserialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDetectSpec {
    #[serde(default)]
    pub substrings: Vec<String>,
    #[serde(default)]
    pub commands: Vec<String>,
}

fn default_title_priority() -> String {
    "osc-over-transcript".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTitleSpec {
    #[serde(default)]
    pub prefixes: Vec<String>,
    #[serde(default)]
    pub generic_tokens: Vec<String>,
    #[serde(default)]
    pub marks: Vec<String>,
    #[serde(default)]
    pub spinner_classes: Vec<String>,
    #[serde(default)]
    pub configurable_spinner: bool,
    #[serde(default = "default_title_priority")]
    pub priority: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCatalogEntry {
    pub id: String,
    pub name: String,
    pub bin: String,
    #[serde(default)]
    pub extra_bins: Vec<String>,
    pub icon: String,
    pub handoff_native: bool,
    #[serde(default)]
    pub handoff_fallback_order: Option<u32>,
    #[serde(default)]
    pub handoff_prompt_args: Vec<String>,
    pub detect: AgentDetectSpec,
    pub title: AgentTitleSpec,
    #[serde(default)]
    pub launch_args: Vec<String>,
    #[serde(default)]
    pub resume_args: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct RawAgentRegistry {
    agents: Vec<AgentCatalogEntry>,
}

struct AgentRegistry {
    agents: Vec<AgentCatalogEntry>,
    handoff_fallbacks: Vec<String>,
}

static REGISTRY: OnceLock<AgentRegistry> = OnceLock::new();

fn validate_entries(entries: &[AgentCatalogEntry]) -> Result<(), String> {
    let mut ids = HashSet::new();
    for entry in entries {
        if entry.id.trim().is_empty() {
            return Err("agent entry has empty id".into());
        }
        if !matches!(
            entry.title.priority.as_str(),
            "osc-over-transcript" | "transcript-over-osc"
        ) {
            return Err(format!(
                "agent {} has invalid title.priority '{}'",
                entry.id, entry.title.priority
            ));
        }
        for cls in &entry.title.spinner_classes {
            if !matches!(cls.as_str(), "braille" | "pua" | "status") {
                return Err(format!(
                    "agent {} has invalid title.spinnerClasses entry '{}'",
                    entry.id, cls
                ));
            }
        }
        if !ids.insert(entry.id.as_str()) {
            return Err(format!("duplicate agent id '{}'", entry.id));
        }
        if entry.name.trim().is_empty() {
            return Err(format!("agent '{}' has empty name", entry.id));
        }
        if entry.bin.trim().is_empty() {
            return Err(format!("agent '{}' has empty bin", entry.id));
        }
        if entry.icon.trim().is_empty() {
            return Err(format!("agent '{}' has empty icon", entry.id));
        }
    }
    Ok(())
}

fn registry() -> &'static AgentRegistry {
    REGISTRY.get_or_init(|| {
        let raw_json = include_str!("../../../protocol/agents.json");
        let parsed: RawAgentRegistry =
            serde_json::from_str(raw_json).expect("protocol/agents.json must be valid JSON");

        if let Err(err) = validate_entries(&parsed.agents) {
            panic!("protocol/agents.json invariant failure: {err}");
        }

        let mut fallbacks: Vec<(u32, String)> = parsed
            .agents
            .iter()
            .filter_map(|a| a.handoff_fallback_order.map(|ord| (ord, a.id.clone())))
            .collect();
        fallbacks.sort_by_key(|(ord, _)| *ord);
        let mut handoff_fallbacks: Vec<String> = fallbacks.into_iter().map(|(_, id)| id).collect();
        handoff_fallbacks.push("shell".to_string());

        AgentRegistry {
            agents: parsed.agents,
            handoff_fallbacks,
        }
    })
}

pub fn all_agents() -> &'static [AgentCatalogEntry] {
    &registry().agents
}

pub fn find_agent(id: &str) -> Option<&'static AgentCatalogEntry> {
    let key = id.trim();
    if key.is_empty() {
        return None;
    }
    all_agents().iter().find(|a| a.id == key)
}

fn normalize_cmd_token_leaf(tok: &str) -> &str {
    let trimmed = tok.trim_matches(['"', '\'']);
    let leaf = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    for ext in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(stripped) = leaf.strip_suffix(ext) {
            return stripped;
        }
    }
    leaf
}

fn matches_command_boundary(lower: &str, _leaf: &str, cmd: &str) -> bool {
    if cmd.is_empty() {
        return false;
    }
    lower
        .split_whitespace()
        .any(|tok| normalize_cmd_token_leaf(tok) == cmd)
}

pub fn detect_agent_kind(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    let leaf = lower.rsplit(['/', '\\']).next().unwrap_or(lower.as_str());
    // Pass 1: substring rules across the whole catalog win over command tokens so specific wrapper/path
    // hints (e.g., "oh-my-opencode", "antigravity", ".grok/bin/") outrank generic command boundaries.
    for entry in all_agents() {
        if entry
            .detect
            .substrings
            .iter()
            .any(|sub| !sub.is_empty() && lower.contains(sub.as_str()))
        {
            return entry.id.clone();
        }
    }
    // Pass 2: command boundary rules across the catalog.
    for entry in all_agents() {
        if entry
            .detect
            .commands
            .iter()
            .any(|cmd| matches_command_boundary(&lower, leaf, cmd))
        {
            return entry.id.clone();
        }
    }
    "shell".to_string()
}

fn candidate_bin_is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn extra_agent_probe_dirs(home: &Path) -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        let mut dirs = vec![
            home.join(".local/bin"),
            home.join(".grok/bin"),
            home.join(".kimi-code/bin"),
            home.join(".nix-profile/bin"),
        ];
        if let Ok(user) = std::env::var("USER") {
            if !user.is_empty() {
                dirs.push(
                    PathBuf::from("/etc/profiles/per-user")
                        .join(user)
                        .join("bin"),
                );
            }
        }
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs
    }
    #[cfg(windows)]
    {
        vec![
            home.join(".local\\bin"),
            home.join(".grok\\bin"),
            home.join(".kimi-code\\bin"),
        ]
    }
}

fn find_bin_in_dir(dir: &Path, bin: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let cands = [
        bin.to_string(),
        format!("{bin}.exe"),
        format!("{bin}.cmd"),
        format!("{bin}.bat"),
    ];
    #[cfg(not(windows))]
    let cands = [bin];
    cands.iter().find_map(|cand| {
        let p = dir.join(cand);
        candidate_bin_is_executable(&p).then_some(p)
    })
}

fn resolve_agent_executable_with_probe_dirs(
    entry: &AgentCatalogEntry,
    path_os: Option<&std::ffi::OsStr>,
    probe_dirs: &[PathBuf],
    home: &Path,
) -> Option<String> {
    let path_dirs: Vec<PathBuf> = path_os
        .map(std::env::split_paths)
        .into_iter()
        .flatten()
        .collect();
    let bins: Vec<&str> = std::iter::once(entry.bin.as_str())
        .chain(entry.extra_bins.iter().map(String::as_str))
        .filter(|b| !b.is_empty())
        .collect();

    for bin in &bins {
        if path_dirs
            .iter()
            .any(|dir| find_bin_in_dir(dir, bin).is_some())
        {
            return Some((*bin).to_string());
        }
    }

    for dir in probe_dirs {
        for bin in &bins {
            if let Some(found) = find_bin_in_dir(dir, bin) {
                return Some(found.to_string_lossy().into_owned());
            }
        }
    }

    // Grok also installs an `agent` wrapper strictly under ~/.grok/bin/agent (kept isolated from Cursor).
    if entry.id == "grok" {
        let grok_bin_dir = home.join(".grok").join("bin");
        if let Some(found) = find_bin_in_dir(&grok_bin_dir, "agent") {
            return Some(found.to_string_lossy().into_owned());
        }
    }
    None
}

fn resolve_agent_executable_with_env(
    entry: &AgentCatalogEntry,
    path_os: Option<&std::ffi::OsStr>,
    home: &Path,
) -> Option<String> {
    resolve_agent_executable_with_probe_dirs(entry, path_os, &extra_agent_probe_dirs(home), home)
}

/// Resolves the command or full executable path for whichever installed binary backs `entry`.
/// Returns a bare command name when matched on `PATH`, or the full path when found in extra probe dirs.
pub fn resolve_agent_executable(entry: &AgentCatalogEntry) -> Option<String> {
    resolve_agent_executable_with_env(
        entry,
        std::env::var_os("PATH").as_deref(),
        &crate::config::home_dir(),
    )
}

pub fn resolve_agent_executable_or_bin(id: &str) -> String {
    let Some(entry) = find_agent(id) else {
        return id.to_string();
    };
    resolve_agent_executable(entry).unwrap_or_else(|| entry.bin.clone())
}

pub fn supports_handoff_prompt(id: &str) -> bool {
    find_agent(id).is_some_and(|e| e.handoff_native || !e.handoff_prompt_args.is_empty())
}

/// Checks if an agent's primary `bin` or any `extra_bins` exists as an executable in `PATH` or known user bins.
pub fn is_agent_bin_installed(entry: &AgentCatalogEntry) -> bool {
    resolve_agent_executable(entry).is_some()
}

fn apply_resolved_executable(args: &mut [String], entry: &AgentCatalogEntry) {
    if args.first().map(String::as_str) == Some(entry.bin.as_str()) {
        if let Some(resolved) = resolve_agent_executable(entry) {
            args[0] = resolved;
        }
    }
}

fn is_configurable_spinner_token(tok: &str) -> bool {
    if tok.is_empty() {
        return false;
    }
    let count = tok.chars().count();
    if count > 2 {
        return false;
    }
    !tok.chars().any(|c| c.is_alphanumeric())
}

fn strip_optional_configurable_spinner(s: &str) -> (&str, bool) {
    let trimmed = s.trim_start();
    if let Some((first, rest)) = trimmed.split_once(char::is_whitespace) {
        let rest_trimmed = rest.trim_start();
        if !rest_trimmed.is_empty() && is_configurable_spinner_token(first) {
            return (rest_trimmed, true);
        }
    }
    (trimmed, false)
}

fn strip_leading_mark<'a>(
    s: &'a str,
    mark: &str,
    configurable_spinner: bool,
) -> Option<(&'a str, bool)> {
    let rest = s.strip_prefix(mark)?;
    if rest.is_empty() {
        return Some(("", false));
    }
    if rest.starts_with(char::is_whitespace) {
        let trimmed = rest.trim_start();
        if configurable_spinner {
            return Some(strip_optional_configurable_spinner(trimmed));
        }
        if let Some(ch) = trimmed.chars().next() {
            if matches!(ch, '>' | ':' | '|' | '·' | '-')
                && trimmed[ch.len_utf8()..].starts_with(char::is_whitespace)
            {
                return Some((trimmed[ch.len_utf8()..].trim(), false));
            }
        }
        return Some((trimmed, false));
    }
    if let Some(ch) = rest.chars().next() {
        if matches!(ch, '>' | ':' | '|' | '·' | '-') {
            let after_sep = rest[ch.len_utf8()..].trim();
            return Some(if configurable_spinner {
                strip_optional_configurable_spinner(after_sep)
            } else {
                (after_sep, false)
            });
        }
    }
    None
}

pub fn strip_agent_title_prefix_with_meta(s: &str) -> (&str, bool) {
    // 1. Check per-agent leading brand marks (e.g. `π` for omp/pi) with whitespace or separator.
    for entry in all_agents() {
        for mark in &entry.title.marks {
            if let Some(stripped) = strip_leading_mark(s, mark, entry.title.configurable_spinner) {
                return stripped;
            }
        }
    }
    // 2. Match longest prefix first across all agents so `cursor-agent` beats `cursor`.
    let mut best: Option<(usize, &str)> = None;
    for entry in all_agents() {
        for prefix in &entry.title.prefixes {
            if let Some(head) = s.get(..prefix.len()) {
                if head.eq_ignore_ascii_case(prefix) {
                    let after_kw = &s[prefix.len()..];
                    let trimmed_kw = after_kw.trim_start();
                    if let Some(ch) = trimmed_kw.chars().next() {
                        if matches!(ch, '>' | ':' | '|' | '·' | '-') {
                            let candidate = trimmed_kw[ch.len_utf8()..].trim();
                            if best.is_none_or(|(len, _)| prefix.len() > len) {
                                best = Some((prefix.len(), candidate));
                            }
                        }
                    }
                }
            }
        }
    }
    best.map_or((s, false), |(_, rest)| (rest, false))
}

pub fn strip_agent_title_prefix(s: &str) -> &str {
    strip_agent_title_prefix_with_meta(s).0
}

pub fn is_agent_generic_title_token(low: &str) -> bool {
    all_agents()
        .iter()
        .any(|entry| entry.title.generic_tokens.iter().any(|tok| tok == low))
}

pub fn default_launch_args(id: &str) -> Option<Vec<String>> {
    let entry = find_agent(id)?;
    if entry.launch_args.is_empty() {
        None
    } else {
        let mut args = entry.launch_args.clone();
        apply_resolved_executable(&mut args, entry);
        Some(args)
    }
}

pub fn default_resume_args(
    id: &str,
    sid: &str,
    sfile: &str,
    file_exists: bool,
) -> Option<Vec<String>> {
    let entry = find_agent(id)?;
    let Some(tmpl) = entry.resume_args.as_ref() else {
        return default_launch_args(id);
    };
    let uses_sid = tmpl.iter().any(|a| a.contains("{sid}"));
    let uses_file = tmpl.iter().any(|a| a.contains("{file}"));
    if (uses_sid && sid.is_empty()) || (uses_file && (!file_exists || sfile.is_empty())) {
        return default_launch_args(id);
    }
    let mut args: Vec<String> = tmpl
        .iter()
        .map(|a| a.replace("{sid}", sid).replace("{file}", sfile))
        .collect();
    apply_resolved_executable(&mut args, entry);
    Some(args)
}

pub fn is_handoff_native(id: &str) -> bool {
    find_agent(id).is_some_and(|e| e.handoff_native)
}

pub fn handoff_fallback_candidates() -> Vec<&'static str> {
    registry()
        .handoff_fallbacks
        .iter()
        .map(String::as_str)
        .collect()
}

pub fn handoff_prompt_args(id: &str, prompt: &str) -> Option<Vec<String>> {
    let entry = find_agent(id)?;
    let mut args = if entry.launch_args.is_empty() {
        vec![entry.bin.clone()]
    } else {
        entry.launch_args.clone()
    };
    apply_resolved_executable(&mut args, entry);
    for tmpl in &entry.handoff_prompt_args {
        args.push(tmpl.replace("{prompt}", prompt));
    }
    Some(args)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_parses_and_satisfies_invariants() {
        validate_entries(all_agents()).expect("agents.json invariants hold");
        let ids: Vec<&str> = all_agents().iter().map(|a| a.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "claude", "codex", "pi", "opencode", "cursor", "copilot", "amp", "gemini", "grok",
                "agy", "omp", "omo", "crush", "dsh-tui", "goose", "hermes", "kimi", "kiro", "pig",
                "qoder",
            ]
        );
    }

    #[test]
    fn detects_existing_agents_and_guards_command_boundaries() {
        assert_eq!(detect_agent_kind("claude"), "claude");
        assert_eq!(detect_agent_kind("codex --no-daemon"), "codex");
        assert_eq!(detect_agent_kind("pi"), "pi");
        assert_eq!(detect_agent_kind("opencode"), "opencode");
        assert_eq!(detect_agent_kind("/usr/local/bin/opencode2"), "opencode");
        assert_eq!(detect_agent_kind("cursor-agent"), "cursor");
        assert_eq!(detect_agent_kind("copilot"), "copilot");
        assert_eq!(detect_agent_kind("amp"), "amp");
        assert_eq!(detect_agent_kind("gemini"), "gemini");
        assert_eq!(detect_agent_kind("/data/gemini/antigravity"), "agy");
        assert_eq!(detect_agent_kind("/root/.grok/bin/agent"), "grok");
        assert_eq!(detect_agent_kind("grok"), "grok");
        assert_eq!(detect_agent_kind("gork"), "grok");
        assert_eq!(detect_agent_kind("/usr/local/bin/omp"), "omp");
        assert_eq!(detect_agent_kind("oh-my-openagent"), "omo");
        assert_eq!(detect_agent_kind("oh-my-opencode"), "omo");
        assert_eq!(detect_agent_kind("omo"), "omo");
        assert_eq!(detect_agent_kind("crush"), "crush");
        assert_eq!(detect_agent_kind("dsh-tui"), "dsh-tui");
        assert_eq!(detect_agent_kind("dst"), "dsh-tui");
        assert_eq!(detect_agent_kind("goose"), "goose");
        assert_eq!(detect_agent_kind("hermes"), "hermes");
        assert_eq!(detect_agent_kind("/root/.kimi-code/bin/kimi"), "kimi");
        assert_eq!(detect_agent_kind("kiro-cli"), "kiro");
        assert_eq!(detect_agent_kind("pig"), "pig");
        assert_eq!(detect_agent_kind("/usr/local/bin/pig"), "pig");
        assert_eq!(detect_agent_kind(r"C:\bin\pig.exe"), "pig");
        assert_eq!(detect_agent_kind("opencode.exe"), "opencode");
        assert_eq!(
            detect_agent_kind(r"C:\Users\alice\.grok\bin\agent.exe"),
            "grok"
        );
        assert_eq!(detect_agent_kind("/home/pi/project/zsh"), "shell");
        assert_eq!(detect_agent_kind("qodercli"), "qoder");
        assert_eq!(detect_agent_kind("qoder"), "qoder");
        assert_eq!(detect_agent_kind("agy --conversation abc"), "agy");
        assert_eq!(detect_agent_kind("strategy"), "shell");
        assert_eq!(detect_agent_kind("promo-tool"), "shell");
        assert_eq!(detect_agent_kind("zsh"), "shell");
        assert_eq!(detect_agent_kind(""), "");
    }

    #[test]
    fn resume_args_cover_all_new_agents() {
        let b = resolve_agent_executable_or_bin;
        assert_eq!(
            default_resume_args("pi", "s1", "", false),
            Some(vec![b("pi"), "--session".into(), "s1".into()])
        );
        assert_eq!(
            default_resume_args("opencode", "s1", "", false),
            Some(vec![b("opencode"), "--session".into(), "s1".into()])
        );
        assert_eq!(
            default_resume_args("cursor", "s1", "", false),
            Some(vec![b("cursor"), "--resume".into(), "s1".into()])
        );
        assert_eq!(
            default_resume_args("copilot", "s1", "", false),
            Some(vec![b("copilot"), "--resume=s1".into()])
        );
        assert_eq!(
            default_resume_args("amp", "T-123", "", false),
            Some(vec![
                b("amp"),
                "threads".into(),
                "continue".into(),
                "T-123".into()
            ])
        );
        assert_eq!(
            default_resume_args("gemini", "s1", "", false),
            Some(vec![b("gemini"), "--resume".into(), "s1".into()])
        );
        assert_eq!(
            default_resume_args("goose", "s1", "", false),
            Some(vec![
                b("goose"),
                "session".into(),
                "--resume".into(),
                "--session-id".into(),
                "s1".into()
            ])
        );
        assert_eq!(
            default_resume_args("kiro", "s1", "", false),
            Some(vec![
                b("kiro"),
                "chat".into(),
                "--resume-id".into(),
                "s1".into()
            ])
        );
        assert_eq!(
            default_resume_args("qoder", "s1", "", false),
            Some(vec![b("qoder"), "--resume".into(), "s1".into()])
        );
    }

    #[test]
    fn title_prefixes_tokens_and_handoff_fallbacks_match_legacy() {
        let b = resolve_agent_executable_or_bin;
        assert_eq!(
            strip_agent_title_prefix("Claude Code: fix"),
            "Claude Code: fix"
        );
        assert_eq!(strip_agent_title_prefix("claude: fix"), "fix");
        assert_eq!(strip_agent_title_prefix("omo | task"), "task");
        assert_eq!(strip_agent_title_prefix("opencode: build"), "build");
        assert_eq!(strip_agent_title_prefix("cursor-agent: fix"), "fix");
        assert_eq!(strip_agent_title_prefix("kiro-cli: fix"), "fix");
        assert!(is_agent_generic_title_token("claude code"));
        assert!(is_agent_generic_title_token("π"));
        assert!(!is_agent_generic_title_token("my task"));
        assert_eq!(
            handoff_fallback_candidates(),
            vec!["claude", "codex", "omp", "omo", "shell"]
        );
        assert!(!is_handoff_native("agy"));
        assert!(!is_handoff_native("cursor"));
        assert!(is_handoff_native("claude"));
        assert!(!is_handoff_native("pi"));
        assert!(supports_handoff_prompt("opencode"));
        assert!(supports_handoff_prompt("copilot"));
        assert!(!supports_handoff_prompt("amp"));
        assert!(!supports_handoff_prompt("kimi"));
        assert_eq!(
            handoff_prompt_args("agy", "hello"),
            Some(vec![b("agy"), "-i".into(), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("omp", "hello"),
            Some(vec![b("omp"), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("opencode", "hello"),
            Some(vec![b("opencode"), "--prompt".into(), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("copilot", "hello"),
            Some(vec![b("copilot"), "-i".into(), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("gemini", "hello"),
            Some(vec![b("gemini"), "-i".into(), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("dsh-tui", "hello"),
            Some(vec![b("dsh-tui"), "--".into(), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("goose", "hello"),
            Some(vec![
                b("goose"),
                "session".into(),
                "--system".into(),
                "hello".into()
            ])
        );
        assert_eq!(
            handoff_prompt_args("kiro", "hello"),
            Some(vec![b("kiro"), "chat".into(), "hello".into()])
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_executable_finds_aliases_and_extra_probe_dirs_without_cursor_collision() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let path_dir = tmp.path().join("pathbin");
        let grok_bin = home.join(".grok/bin");
        let kimi_bin = home.join(".kimi-code/bin");
        std::fs::create_dir_all(&path_dir).unwrap();
        std::fs::create_dir_all(&grok_bin).unwrap();
        std::fs::create_dir_all(&kimi_bin).unwrap();

        let mk_exec = |p: &Path| {
            std::fs::write(p, "#!/bin/sh\nexit 0\n").unwrap();
            let mut perms = std::fs::metadata(p).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(p, perms).unwrap();
        };

        mk_exec(&path_dir.join("opencode2"));
        mk_exec(&grok_bin.join("agent"));
        mk_exec(&kimi_bin.join("kimi"));

        let empty_path = Some(std::ffi::OsStr::new(""));
        let path_os = Some(path_dir.as_os_str());
        let probe_dirs = [home.join(".local/bin"), grok_bin.clone(), kimi_bin.clone()];
        assert_eq!(
            resolve_agent_executable_with_probe_dirs(
                find_agent("opencode").unwrap(),
                path_os,
                &probe_dirs,
                &home,
            ),
            Some("opencode2".to_string())
        );
        assert_eq!(
            resolve_agent_executable_with_probe_dirs(
                find_agent("kimi").unwrap(),
                empty_path,
                &probe_dirs,
                &home,
            ),
            Some(kimi_bin.join("kimi").to_string_lossy().into_owned())
        );
        assert_eq!(
            resolve_agent_executable_with_probe_dirs(
                find_agent("grok").unwrap(),
                empty_path,
                &probe_dirs,
                &home,
            ),
            Some(grok_bin.join("agent").to_string_lossy().into_owned())
        );
        assert_eq!(
            resolve_agent_executable_with_probe_dirs(
                find_agent("cursor").unwrap(),
                empty_path,
                &probe_dirs,
                &home,
            ),
            None
        );
    }

    #[test]
    fn per_agent_title_rules_strip_omp_configurable_spinners_and_longest_prefixes() {
        assert_eq!(
            strip_agent_title_prefix("π ⠇ Fix render stalls"),
            "Fix render stalls"
        );
        assert_eq!(
            strip_agent_title_prefix("π / Fix render stalls"),
            "Fix render stalls"
        );
        assert_eq!(
            strip_agent_title_prefix_with_meta("π | Fix render stalls"),
            ("Fix render stalls", true)
        );
        assert_eq!(
            strip_agent_title_prefix_with_meta("π - Fix render stalls"),
            ("Fix render stalls", true)
        );
        assert_eq!(
            strip_agent_title_prefix_with_meta("π | 🚀 Deploy"),
            ("🚀 Deploy", true)
        );
        assert_eq!(
            strip_agent_title_prefix_with_meta("π / 🚀 Deploy"),
            ("🚀 Deploy", true)
        );
        assert_eq!(
            strip_agent_title_prefix("π 🚀 Fix render stalls"),
            "Fix render stalls"
        );
        assert_eq!(
            strip_agent_title_prefix("π Fix render stalls"),
            "Fix render stalls"
        );
        assert_eq!(strip_agent_title_prefix("πr^2"), "πr^2");
        assert_eq!(strip_agent_title_prefix("cursor-agent: fix bug"), "fix bug");
        assert_eq!(strip_agent_title_prefix("kiro-cli: fix bug"), "fix bug");
        assert_eq!(strip_agent_title_prefix("qodercli: fix bug"), "fix bug");
        assert_eq!(
            find_agent("agy").unwrap().title.priority,
            "transcript-over-osc"
        );
        assert!(find_agent("omp").unwrap().title.configurable_spinner);
        assert!(!find_agent("claude").unwrap().title.configurable_spinner);
    }
}
