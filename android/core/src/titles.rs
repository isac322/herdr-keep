//! Thread titles, by the rules of desktop Keep and the agent catalog in protocol/agents.json.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::model::{Json, Thread, TitleSources};
use crate::projects::folder_leaf;

/// An agent of the shared catalog.
#[derive(uniffi::Record, Clone, Debug)]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    /// The icon's name in src/icons, without its extension.
    pub icon: Option<String>,
}

struct Agent {
    info: AgentInfo,
    transcript_first: bool,
    marks: Vec<(String, bool)>,
    spin: Regex,
}

struct Agents {
    list: Vec<Agent>,
    tokens: HashSet<String>,
    prefixes: Option<Regex>,
    all_marks: Vec<(String, bool)>,
    any_spin: Regex,
}

static AGENTS: LazyLock<Agents> =
    LazyLock::new(|| Agents::parse(include_str!("../../../protocol/agents.json")));

fn full(pattern: &str) -> Regex {
    Regex::new(&format!(r"^(?:{pattern})\z")).expect("valid pattern")
}

macro_rules! pattern {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| full($text));
    };
}
pattern!(USER_HOST, r"[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::.*)?");
pattern!(PATH, r"(?:~|/)[^ \t\n\x0B\f\r]*");
pattern!(
    WORKTREE,
    r"(?i)(?:keep|t3)-(?:[0-9]{8,}-[0-9a-f]{4,}(?:-[0-9a-f]{4,})?|[a-z0-9]{6,})"
);
pattern!(
    TAB_PLACEHOLDER,
    r"(?i)(?:[0-9]+|(?:tab|thread)[ \t]+[0-9]+|new thread|keep-dormant)"
);
pattern!(
    GENERIC_BRANCH,
    r"(?i)(?:main|master|develop|trunk|head|(?:keep|t3)[/-][0-9]{8,}(?:-[0-9a-f]{4,}){0,2})"
);
static NEWLINES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\r\n\t]+").unwrap());
static SPINNER_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[^\p{L}\p{N}]{1,2}[ \t\n\x0B\f\r]+").unwrap());

const BRAILLE: &str = r"\x{2800}-\x{28ff}";
const PRIVATE_USE: &str = r"\x{E000}-\x{F8FF}\x{F0000}-\x{FFFFD}";
const STATUS: &str = "✳✶✻✽✦✧✓✔✕✖✗✘⚙●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~⏸…❏";
const SEPARATORS: &str = ">:|·-";

fn spin_pattern(classes: &[String]) -> Regex {
    let chars: String = if classes.is_empty() {
        [BRAILLE, PRIVATE_USE, STATUS].concat()
    } else {
        classes
            .iter()
            .map(|c| match c.as_str() {
                "braille" => BRAILLE,
                "pua" => PRIVATE_USE,
                "status" => STATUS,
                _ => "",
            })
            .collect()
    };
    Regex::new(&format!(r"^(?:⚙\x{{FE0F}}|[ \t\n\x0B\f\r{chars}])+"))
        .expect("valid spinner pattern")
}

fn strings(v: &Value, key: &str) -> Vec<String> {
    let items = v.list(key).iter();
    items
        .filter_map(|s| s.as_str().map(str::to_owned))
        .collect()
}

impl Agents {
    fn parse(catalog: &str) -> Self {
        let catalog: Value = serde_json::from_str(catalog).expect("protocol/agents.json");
        let mut list = Vec::new();
        let mut tokens: HashSet<String> =
            ["terminal", "zsh", "bash", "sh", "fish", "tmux", "login"]
                .map(String::from)
                .into();
        let mut prefixes: Vec<String> = Vec::new();
        for entry in catalog.list("agents") {
            let (Some(id), Some(name)) = (entry.text("id"), entry.text("name")) else {
                continue;
            };
            let title = entry.at("title");
            tokens.extend(
                strings(title, "genericTokens")
                    .iter()
                    .map(|t| t.to_lowercase()),
            );
            prefixes.extend(strings(title, "prefixes"));
            let configurable = title.flag("configurableSpinner") == Some(true);
            list.push(Agent {
                info: AgentInfo {
                    id,
                    name,
                    icon: entry.text("icon"),
                },
                transcript_first: title.at("priority").as_str() == Some("transcript-over-osc"),
                marks: strings(title, "marks")
                    .into_iter()
                    .map(|m| (m, configurable))
                    .collect(),
                spin: spin_pattern(&strings(title, "spinnerClasses")),
            });
        }
        prefixes.sort_by_key(|p| std::cmp::Reverse(p.chars().count()));
        let prefixes = (!prefixes.is_empty()).then(|| {
            let any: Vec<_> = prefixes.iter().map(|p| regex::escape(p)).collect();
            Regex::new(&format!(r"(?i)^(?:{})[ \t]*[>:|·-][ \t]*", any.join("|"))).unwrap()
        });
        Agents {
            all_marks: list.iter().flat_map(|a| a.marks.clone()).collect(),
            any_spin: spin_pattern(&[]),
            list,
            tokens,
            prefixes,
        }
    }

    fn get(&self, id: Option<&str>) -> Option<&Agent> {
        self.list.iter().find(|a| Some(a.info.id.as_str()) == id)
    }

    /// Without a leading agent mark, and the spinner character that may follow it.
    fn strip_mark<'a>(&self, s: &'a str, agent: Option<&Agent>) -> &'a str {
        for (mark, configurable) in agent.map_or(&self.all_marks, |a| &a.marks) {
            let Some(rest) = s.strip_prefix(mark.as_str()) else {
                continue;
            };
            let Some(next) = rest.chars().next() else {
                return "";
            };
            if !next.is_whitespace() && !SEPARATORS.contains(next) {
                continue;
            }
            let mut rest = rest.trim_start();
            if rest.starts_with(|c| SEPARATORS.contains(c)) {
                let mut chars = rest.chars();
                chars.next();
                rest = chars.as_str().trim_start();
            }
            return match SPINNER_TOKEN.find(rest) {
                Some(token) if *configurable => &rest[token.end()..],
                _ => rest,
            };
        }
        s
    }

    /// A title worth showing, or None when it only names the program, a path or a host.
    fn clean(&self, raw: Option<&str>, thread: &Thread) -> Option<String> {
        let mut title = NEWLINES.replace_all(raw?, " ").trim().to_owned();
        let agent = self.get(thread.session.agent.as_deref());
        let spin = agent.map_or(&self.any_spin, |a| &a.spin);
        for _ in 0..4 {
            let next = spin.replace(&title, "");
            let next = spin
                .replace(self.strip_mark(next.trim(), agent), "")
                .trim()
                .to_owned();
            let next = match &self.prefixes {
                Some(prefixes) => prefixes.replace(&next, "").trim().to_owned(),
                None => next,
            };
            if next == title {
                break;
            }
            title = next;
        }
        let is_folder =
            |path: &Option<String>| path.as_deref().is_some_and(|p| folder_leaf(p) == title);
        if title.is_empty()
            || self.tokens.contains(&title.to_lowercase())
            || [&*TAB_PLACEHOLDER, &*USER_HOST, &*WORKTREE, &*PATH]
                .iter()
                .any(|p| p.is_match(&title))
            || is_folder(&thread.cwd)
            || is_folder(&thread.space_folder)
            || thread.space_name.as_ref() == Some(&title)
        {
            return None;
        }
        if title.chars().count() > 84 {
            title = title.chars().take(83).chain(['…']).collect();
        }
        Some(title)
    }
}

/// The agents that Keep knows, with their names and icons.
#[uniffi::export]
pub fn known_agents() -> Vec<AgentInfo> {
    AGENTS.list.iter().map(|a| a.info.clone()).collect()
}

/// An agent's display name; None for a plain shell.
pub(crate) fn agent_name(agent: Option<&str>) -> Option<String> {
    match AGENTS.get(agent) {
        Some(a) => Some(a.info.name.clone()),
        None => agent.filter(|a| *a != "shell").map(str::to_owned),
    }
}

/// The title of a thread; None when the list has to name it by its agent.
pub(crate) fn display_title(thread: &Thread, sources: &TitleSources) -> Option<String> {
    let agents = &*AGENTS;
    let stored = thread.session.stored_title.as_deref();
    let tab = sources.tab.as_deref().map(str::trim).filter(|t| {
        !t.is_empty()
            && thread.space_name.as_deref() != Some(*t)
            && !TAB_PLACEHOLDER.is_match(t)
            && !WORKTREE.is_match(t)
    });
    if sources.manual {
        return stored
            .filter(|t| !t.trim().is_empty())
            .or(tab)
            .map(str::to_owned);
    }
    let transcript = || agents.clean(sources.transcript.as_deref(), thread);
    let terminal = || agents.clean(sources.terminal.as_deref(), thread);
    let transcript_first = agents
        .get(thread.session.agent.as_deref())
        .is_some_and(|a| a.transcript_first);
    let reported = if transcript_first {
        transcript().or_else(terminal)
    } else {
        terminal().or_else(transcript)
    };
    reported
        .or_else(|| tab.map(str::to_owned))
        .or_else(|| agents.clean(stored, thread))
        .or_else(|| {
            let snapshot = sources
                .snapshot
                .as_deref()
                .filter(|_| thread.session.unloaded);
            agents.clean(snapshot, thread)
        })
        .or_else(|| {
            let branch = thread.session.branch.as_deref().map(str::trim)?;
            (!branch.is_empty() && !GENERIC_BRANCH.is_match(branch)).then(|| branch.to_owned())
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::tests::thread;
    use serde_json::json;

    fn sources(manual: bool, transcript: &str, terminal: &str) -> TitleSources {
        TitleSources {
            manual,
            transcript: Some(transcript.into()),
            terminal: Some(terminal.into()),
            ..Default::default()
        }
    }

    /// An agent whose transcript title does or does not go first.
    fn agent(transcript_first: bool) -> String {
        let mut agents = AGENTS.list.iter();
        let found = agents.find(|a| a.transcript_first == transcript_first);
        found.unwrap().info.id.clone()
    }

    #[test]
    fn a_manual_title_wins_and_the_catalog_orders_the_rest() {
        for (id, expected) in [
            (agent(false), "OSC title"),
            (agent(true), "Transcript title"),
        ] {
            let t = thread(json!({"id": "t", "title": "Cached title", "liveAgent": id}));
            let title =
                |manual| display_title(&t, &sources(manual, "Transcript title", "OSC title"));
            assert_eq!(title(false).as_deref(), Some(expected), "{id}");
            assert_eq!(title(true).as_deref(), Some("Cached title"));
        }
    }

    #[test]
    fn only_a_telling_branch_becomes_the_title() {
        let title = |branch: &str| {
            display_title(
                &thread(json!({"id": "t", "snapshot": {"branch": branch}})),
                &TitleSources::default(),
            )
        };
        assert_eq!(
            title("feature/greeting").as_deref(),
            Some("feature/greeting")
        );
        assert_eq!(title("main"), None);
        assert_eq!(title("keep/1798045111-987a0d"), None);
    }

    #[test]
    fn spinners_prefixes_and_generic_titles_go() {
        let t = thread(json!({
            "id": "t", "liveAgent": "claude", "snapshot": {"cwd": "/work/tool"},
        }));
        let clean = |raw: &str| AGENTS.clean(Some(raw), &t);
        for raw in [
            "✳ Fix login",
            "⠋ Fix login",
            "claude: Fix login",
            "⚙\u{FE0F} Fix\nlogin",
        ] {
            assert_eq!(clean(raw).as_deref(), Some("Fix login"), "{raw}");
        }
        for raw in [
            "",
            "✳",
            "zsh",
            "Claude Code",
            "me@host: ~",
            "/work/other",
            "tool",
            "Tab 2",
            "12",
        ] {
            assert_eq!(clean(raw), None, "{raw}");
        }
        let long = clean(&"가".repeat(100)).unwrap();
        assert_eq!((long.chars().count(), long.ends_with('…')), (84, true));
    }
}
