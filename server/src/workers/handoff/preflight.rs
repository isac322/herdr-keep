use crate::protocol::domain::{
    AgentRuntimeInfo, HandoffGitignoredCandidate, HandoffIssue, HandoffPreflightReport,
    PeerStatusInfo,
};
use crate::workers::handoff::git_bundle::{
    check_in_progress_git_state, detect_git_root, list_gitignored_candidates,
};
use std::path::Path;

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn check_windows_path_hazards(paths: &[String]) -> Option<String> {
    for raw in paths {
        for seg in raw.split(['/', '\\']) {
            if seg.is_empty() {
                continue;
            }
            if seg
                .chars()
                .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
            {
                return Some(format!("illegal Windows path character in {:?}", raw));
            }
            let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
            if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
                return Some(format!(
                    "Windows reserved device name {:?} in {:?}",
                    stem, raw
                ));
            }
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_preflight(
    src_tab_id: &str,
    src_machine: &str,
    target_machine: &str,
    target_peer: Option<&PeerStatusInfo>,
    src_os: &str,
    src_cwd: &Path,
    agent: &str,
    mode: &str,
    source_disposition: &str,
    code_scope: &str,
    cross_agent_fallback: bool,
    requested_target_agent: Option<&str>,
    is_busy: bool,
    busy_children: usize,
    used_mcps: &[String],
    target_cwd_preview: String,
    reuse_worktree: bool,
    src_provider: Option<&str>,
    tracked_paths_sample: &[String],
    include_gitignored: &[String],
) -> HandoffPreflightReport {
    let mut issues: Vec<HandoffIssue> = Vec::new();
    let target_online =
        target_machine == "local" || target_peer.is_some_and(|p| p.state == "connected");
    if !target_online {
        issues.push(HandoffIssue {
            severity: "block".into(),
            code: "target_offline".into(),
            title: "Target machine offline".into(),
            detail: format!("@{} is not connected.", target_machine),
        });
    }

    let git_root = detect_git_root(src_cwd);
    if let Some(ref root) = git_root {
        if let Some(git_err) = check_in_progress_git_state(root) {
            issues.push(HandoffIssue {
                severity: "block".into(),
                code: "git_in_progress".into(),
                title: "Unresolved Git merge/rebase state".into(),
                detail: git_err,
            });
        }
    }

    let target_os = if target_machine == "local" {
        crate::workers::handoff::agents::current_os_name()
    } else {
        target_peer
            .and_then(|p| p.os.clone())
            .unwrap_or_else(|| "linux".into())
    };
    if target_os == "windows" {
        if let Some(hz) = check_windows_path_hazards(tracked_paths_sample) {
            issues.push(HandoffIssue {
                severity: "block".into(),
                code: "windows_path_hazard".into(),
                title: "Incompatible path for Windows target".into(),
                detail: hz,
            });
        }
    }

    let target_agents: Vec<AgentRuntimeInfo> = target_peer
        .and_then(|p| p.installed_agents.clone())
        .unwrap_or_default();

    let explicit_target = requested_target_agent
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let requested = explicit_target.unwrap_or(agent);
    let mut target_agent = requested.to_string();
    let explicit_cross_harness = explicit_target.is_some_and(|t| t != agent);
    let cross_harness = !agent.is_empty() && target_agent != agent;
    let non_native =
        !agent.is_empty() && agent != "shell" && !crate::domain::agents::is_handoff_native(agent);
    let mut will_fallback =
        mode == "handoff_only" || mode == "offline_summary" || non_native || cross_harness;
    let mut fallback_reason: Option<String> = if cross_harness {
        Some(format!(
            "Cross-harness handoff ({} → {}) via HANDOFF.md",
            agent, target_agent
        ))
    } else if agent == "agy" {
        Some("Antigravity continues cleanly via HANDOFF.md".into())
    } else if non_native {
        Some(format!("{} continues cleanly via HANDOFF.md", agent))
    } else if mode == "handoff_only" {
        Some("Clean HANDOFF.md mode".into())
    } else if mode == "offline_summary" {
        Some("Offline summary mode (Zero-LLM)".into())
    } else {
        None
    };

    if target_agent != "shell" && !target_agents.is_empty() {
        let same_installed = target_agents
            .iter()
            .any(|a| a.agent == target_agent && a.installed);
        if !same_installed {
            if !explicit_cross_harness && cross_agent_fallback {
                if let Some(alt) = crate::workers::handoff::agents::pick_handoff_fallback_agent(
                    &target_agents,
                    &target_agent,
                ) {
                    fallback_reason = Some(format!(
                        "{} not installed on target → switching to {} via HANDOFF.md",
                        agent, alt
                    ));
                    issues.push(HandoffIssue {
                        severity: "info".into(),
                        code: "cross_agent_fallback".into(),
                        title: format!("Using {} on target via HANDOFF.md", alt),
                        detail: format!(
                            "{} is unavailable on @{}; context will continue cleanly via HANDOFF.md.",
                            agent, target_machine
                        ),
                    });
                    target_agent = alt;
                    will_fallback = true;
                } else {
                    target_agent = "shell".into();
                    will_fallback = true;
                    fallback_reason = Some(
                        "No coding agent installed on target → continuing with shell + context"
                            .into(),
                    );
                }
            } else {
                let missing_name = target_agent.clone();
                issues.push(HandoffIssue {
                    severity: "block".into(),
                    code: "target_agent_missing".into(),
                    title: format!("{} is not installed on target", missing_name),
                    detail: if explicit_cross_harness {
                        "Choose an installed target harness or switch back to the source harness."
                            .into()
                    } else {
                        "Enable cross-agent fallback in Settings or install the CLI on the target."
                            .into()
                    },
                });
            }
        }
    }

    if target_agent != "shell" && !crate::domain::agents::supports_handoff_prompt(&target_agent) {
        if !explicit_cross_harness && cross_agent_fallback {
            if let Some(alt) = crate::workers::handoff::agents::pick_handoff_fallback_agent(
                &target_agents,
                &target_agent,
            ) {
                let prev = target_agent.clone();
                fallback_reason = Some(format!(
                    "{} does not accept a startup handoff prompt → switching to {} via HANDOFF.md",
                    prev, alt
                ));
                issues.push(HandoffIssue {
                    severity: "info".into(),
                    code: "cross_agent_fallback".into(),
                    title: format!("Using {} on target via HANDOFF.md", alt),
                    detail: format!(
                        "{} cannot take an automatic startup prompt on @{}; switching to {}.",
                        prev, target_machine, alt
                    ),
                });
                target_agent = alt;
                will_fallback = true;
            } else {
                let prev = target_agent.clone();
                target_agent = "shell".into();
                will_fallback = true;
                fallback_reason = Some(format!(
                    "{} does not accept a startup handoff prompt → continuing with shell + HANDOFF.md",
                    prev
                ));
            }
        } else {
            issues.push(HandoffIssue {
                severity: "block".into(),
                code: "target_agent_no_handoff_prompt".into(),
                title: format!(
                    "{} cannot receive a startup HANDOFF.md prompt automatically",
                    target_agent
                ),
                detail: if explicit_cross_harness {
                    "Choose a target harness that supports startup handoff prompts or switch back to the source harness."
                        .into()
                } else {
                    "Choose a target agent that supports initial handoff prompts or enable cross-agent fallback."
                        .into()
                },
            });
        }
    }

    // Check used MCP servers only (avoid alert fatigue for unused MCPs)
    if !used_mcps.is_empty() {
        if let Some(t_info) = target_agents.iter().find(|a| a.agent == target_agent) {
            let missing: Vec<String> = used_mcps
                .iter()
                .filter(|m| !t_info.mcp_servers.iter().any(|tm| tm == *m))
                .cloned()
                .collect();
            if !missing.is_empty() {
                issues.push(HandoffIssue {
                    severity: "warn".into(),
                    code: "used_mcp_missing".into(),
                    title: format!("Used MCP server missing: {}", missing.join(", ")),
                    detail: format!(
                        "This session called MCP tool(s) ({}) not configured in {} on @{}.",
                        missing.join(", "),
                        target_agent,
                        target_machine
                    ),
                });
            }
        }
    }

    // Codex provider mismatch guard
    if agent == "codex" && !will_fallback {
        if let (Some(sp), Some(t_info)) = (
            src_provider,
            target_agents.iter().find(|a| a.agent == "codex"),
        ) {
            if !t_info.providers.is_empty() && !t_info.providers.iter().any(|p| p == sp) {
                if mode == "native_only" {
                    issues.push(HandoffIssue {
                        severity: "block".into(),
                        code: "codex_provider_mismatch".into(),
                        title: format!("Codex model_provider '{}' missing on target", sp),
                        detail:
                            "Cross-provider encrypted reasoning tokens will fail on native resume."
                                .into(),
                    });
                } else {
                    will_fallback = true;
                    fallback_reason = Some(format!(
                        "Codex model_provider '{}' differs on target → continuing via HANDOFF.md",
                        sp
                    ));
                }
            }
        }
    }

    // Linux linger warning
    if target_os == "linux" {
        if let Some(peer) = target_peer {
            if peer.keeps_running_after_logout == Some(false) {
                issues.push(HandoffIssue {
                    severity: "warn".into(),
                    code: "linux_linger_disabled".into(),
                    title: "Target user linger is disabled".into(),
                    detail: "loginctl enable-linger is off on Linux target; SSH logout may terminate background agent processes.".into(),
                });
            }
            if peer.gh_authenticated == Some(false) {
                issues.push(HandoffIssue {
                    severity: "info".into(),
                    code: "gh_auth_missing".into(),
                    title: "GitHub CLI (gh) not authenticated on target".into(),
                    detail:
                        "PR tracking badges and auto-settle on merge will be paused on the target."
                            .into(),
                });
            }
        }
    }

    if src_os != target_os && agent == "claude" && !will_fallback {
        issues.push(HandoffIssue {
            severity: "info".into(),
            code: "claude_cross_os_strip".into(),
            title: "Cross-OS Claude resume".to_string(),
            detail:
                "Cached thinking signatures will be sanitized safely at turn boundaries if needed."
                    .into(),
        });
    }

    if is_busy || busy_children > 0 {
        issues.push(HandoffIssue {
            severity: "warn".into(),
            code: "session_busy".into(),
            title: "Agent turn currently running".into(),
            detail: if busy_children > 0 {
                format!("Main pane busy={} ({} working child subagents). Waiting for turn completion avoids split-brain.", is_busy, busy_children)
            } else {
                "Waiting for the current turn to flush avoids torn JSONL state.".into()
            },
        });
    }

    let mut gitignored_candidates: Vec<HandoffGitignoredCandidate> =
        if let Some(ref root) = git_root {
            list_gitignored_candidates(root)
        } else {
            Vec::new()
        };
    for cand in &mut gitignored_candidates {
        if include_gitignored.iter().any(|p| p == &cand.path) {
            cand.selected = true;
        }
    }

    let can_move = !issues.iter().any(|i| i.severity == "block");
    HandoffPreflightReport {
        src_tab_id: src_tab_id.to_string(),
        src_machine: src_machine.to_string(),
        target_machine: target_machine.to_string(),
        target_online,
        agent: agent.to_string(),
        target_agent,
        is_busy,
        busy_children,
        can_move,
        will_fallback,
        fallback_reason,
        estimated_bytes: 0,
        mode: mode.to_string(),
        source_disposition: source_disposition.to_string(),
        code_scope: code_scope.to_string(),
        target_cwd_preview,
        reuse_worktree,
        issues,
        gitignored_candidates,
        target_installed_agents: target_agents,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_peer(agents: &[(&str, bool)]) -> PeerStatusInfo {
        PeerStatusInfo {
            core_id: "core-b".into(),
            name: "peer-b".into(),
            target: "ssh://peer-b".into(),
            state: "connected".into(),
            os: Some("linux".into()),
            installed_agents: Some(
                agents
                    .iter()
                    .map(|(agent, installed)| AgentRuntimeInfo {
                        agent: (*agent).into(),
                        installed: *installed,
                        ..Default::default()
                    })
                    .collect(),
            ),
            ..Default::default()
        }
    }

    #[test]
    fn preflight_handles_promptless_target_agent_by_fallback_setting() {
        let tmp = tempfile::TempDir::new().unwrap();
        let peer = mk_peer(&[("kimi", true), ("claude", true)]);
        let evaluate = |cross_agent_fallback, requested_target_agent| {
            evaluate_preflight(
                "tab_1",
                "local",
                "peer-b",
                Some(&peer),
                "linux",
                tmp.path(),
                "kimi",
                "full_context",
                "keep",
                "working_tree",
                cross_agent_fallback,
                requested_target_agent,
                false,
                0,
                &[],
                tmp.path().to_string_lossy().into_owned(),
                false,
                None,
                &[],
                &[],
            )
        };

        for requested_target_agent in [None, Some("kimi")] {
            let blocked = evaluate(false, requested_target_agent);
            assert!(!blocked.can_move);
            assert_eq!(blocked.target_agent, "kimi");
            let issue = blocked
                .issues
                .iter()
                .find(|i| i.code == "target_agent_no_handoff_prompt")
                .unwrap();
            assert_eq!(
                issue.detail,
                "Choose a target agent that supports initial handoff prompts or enable cross-agent fallback."
            );

            let fallback = evaluate(true, requested_target_agent);
            assert!(fallback.can_move);
            assert_eq!(fallback.target_agent, "claude");
            assert!(fallback.will_fallback);
            assert!(
                fallback
                    .issues
                    .iter()
                    .any(|i| i.code == "cross_agent_fallback")
            );
        }
    }

    #[test]
    fn preflight_blocks_explicit_promptless_target_without_offering_fallback() {
        let tmp = tempfile::TempDir::new().unwrap();
        let peer = mk_peer(&[("amp", true), ("claude", true)]);

        for cross_agent_fallback in [false, true] {
            let blocked = evaluate_preflight(
                "tab_1",
                "local",
                "peer-b",
                Some(&peer),
                "linux",
                tmp.path(),
                "claude",
                "auto",
                "keep",
                "working_tree",
                cross_agent_fallback,
                Some("amp"),
                false,
                0,
                &[],
                tmp.path().to_string_lossy().into_owned(),
                false,
                None,
                &[],
                &[],
            );
            assert!(!blocked.can_move);
            assert_eq!(blocked.target_agent, "amp");
            assert!(!blocked.issues.iter().any(|i| matches!(
                i.code.as_str(),
                "cross_agent_fallback" | "target_agent_missing"
            )));
            let issue = blocked
                .issues
                .iter()
                .find(|i| i.code == "target_agent_no_handoff_prompt")
                .unwrap();
            assert_eq!(issue.severity, "block");
            assert_eq!(
                issue.detail,
                "Choose a target harness that supports startup handoff prompts or switch back to the source harness.",
                "cross-agent fallback setting: {cross_agent_fallback}"
            );
        }
    }

    #[test]
    fn preflight_keeps_source_harness_by_default_and_honors_explicit_target() {
        let tmp = tempfile::TempDir::new().unwrap();
        let peer = mk_peer(&[("omp", true), ("claude", true), ("codex", false)]);

        let default_rep = evaluate_preflight(
            "tab_1",
            "local",
            "peer-b",
            Some(&peer),
            "linux",
            tmp.path(),
            "omp",
            "auto",
            "keep",
            "working_tree",
            true,
            None,
            false,
            0,
            &[],
            tmp.path().to_string_lossy().into_owned(),
            false,
            None,
            &[],
            &[],
        );
        assert!(default_rep.can_move);
        assert_eq!(default_rep.target_agent, "omp");
        assert!(!default_rep.will_fallback);
        assert_eq!(default_rep.target_installed_agents.len(), 3);

        let explicit_ok = evaluate_preflight(
            "tab_1",
            "local",
            "peer-b",
            Some(&peer),
            "linux",
            tmp.path(),
            "omp",
            "auto",
            "keep",
            "working_tree",
            true,
            Some("claude"),
            false,
            0,
            &[],
            tmp.path().to_string_lossy().into_owned(),
            false,
            None,
            &[],
            &[],
        );
        assert!(explicit_ok.can_move);
        assert_eq!(explicit_ok.target_agent, "claude");
        assert!(explicit_ok.will_fallback);
        assert!(
            explicit_ok
                .fallback_reason
                .as_deref()
                .is_some_and(|r| r.contains("omp → claude"))
        );

        let explicit_missing = evaluate_preflight(
            "tab_1",
            "local",
            "peer-b",
            Some(&peer),
            "linux",
            tmp.path(),
            "omp",
            "auto",
            "keep",
            "working_tree",
            true,
            Some("codex"),
            false,
            0,
            &[],
            tmp.path().to_string_lossy().into_owned(),
            false,
            None,
            &[],
            &[],
        );
        assert!(!explicit_missing.can_move);
        let issue = explicit_missing
            .issues
            .iter()
            .find(|i| i.code == "target_agent_missing" && i.title.contains("codex"))
            .unwrap();
        assert_eq!(
            issue.detail,
            "Choose an installed target harness or switch back to the source harness."
        );
    }
}
