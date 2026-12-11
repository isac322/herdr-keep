use serde::Deserialize;
use std::collections::HashSet;
use std::sync::OnceLock;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDetectSpec {
    #[serde(default)]
    pub substrings: Vec<String>,
    #[serde(default)]
    pub commands: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTitleSpec {
    #[serde(default)]
    pub prefixes: Vec<String>,
    #[serde(default)]
    pub generic_tokens: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCatalogEntry {
    pub id: String,
    pub name: String,
    pub bin: String,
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

fn matches_command_boundary(lower: &str, leaf: &str, cmd: &str) -> bool {
    if cmd.is_empty() {
        return false;
    }
    if lower == cmd || leaf == cmd {
        return true;
    }
    if lower.starts_with(cmd) && lower[cmd.len()..].starts_with(' ') {
        return true;
    }
    if lower.ends_with(cmd) && lower[..lower.len() - cmd.len()].ends_with(' ') {
        return true;
    }
    let slash_cmd = format!("/{cmd}");
    let backslash_cmd = format!("\\{cmd}");
    let space_cmd_space = format!(" {cmd} ");
    lower.contains(&slash_cmd) || lower.contains(&backslash_cmd) || lower.contains(&space_cmd_space)
}

pub fn detect_agent_kind(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    let leaf = lower.rsplit(['/', '\\']).next().unwrap_or(lower.as_str());
    for entry in all_agents() {
        if entry
            .detect
            .substrings
            .iter()
            .any(|sub| !sub.is_empty() && lower.contains(sub.as_str()))
        {
            return entry.id.clone();
        }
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

pub fn strip_agent_title_prefix(s: &str) -> &str {
    for entry in all_agents() {
        for prefix in &entry.title.prefixes {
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
    }
    s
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
        Some(entry.launch_args.clone())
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
    Some(
        tmpl.iter()
            .map(|a| a.replace("{sid}", sid).replace("{file}", sfile))
            .collect(),
    )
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
        assert_eq!(ids, vec!["claude", "codex", "omp", "omo", "agy"]);
    }

    #[test]
    fn detects_existing_agents_and_guards_command_boundaries() {
        assert_eq!(detect_agent_kind("claude"), "claude");
        assert_eq!(detect_agent_kind("codex --no-daemon"), "codex");
        assert_eq!(detect_agent_kind("/usr/local/bin/omp"), "omp");
        assert_eq!(detect_agent_kind("oh-my-openagent"), "omo");
        assert_eq!(detect_agent_kind("agy --conversation abc"), "agy");
        assert_eq!(detect_agent_kind("strategy"), "shell");
        assert_eq!(detect_agent_kind("promo-tool"), "shell");
        assert_eq!(detect_agent_kind("zsh"), "shell");
        assert_eq!(detect_agent_kind(""), "");
    }

    #[test]
    fn title_prefixes_tokens_and_handoff_fallbacks_match_legacy() {
        assert_eq!(
            strip_agent_title_prefix("Claude Code: fix"),
            "Claude Code: fix"
        );
        assert_eq!(strip_agent_title_prefix("claude: fix"), "fix");
        assert_eq!(strip_agent_title_prefix("omo | task"), "task");
        assert!(is_agent_generic_title_token("claude code"));
        assert!(is_agent_generic_title_token("π"));
        assert!(!is_agent_generic_title_token("my task"));
        assert_eq!(
            handoff_fallback_candidates(),
            vec!["claude", "codex", "omp", "omo", "shell"]
        );
        assert!(!is_handoff_native("agy"));
        assert!(is_handoff_native("claude"));
        assert_eq!(
            handoff_prompt_args("agy", "hello"),
            Some(vec!["agy".into(), "-i".into(), "hello".into()])
        );
        assert_eq!(
            handoff_prompt_args("omp", "hello"),
            Some(vec!["omp".into(), "hello".into()])
        );
    }
}
