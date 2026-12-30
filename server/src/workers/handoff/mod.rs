pub mod agents;
pub mod git_bundle;
pub mod preflight;
pub mod stream;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify};

use crate::config::write_atomic_private;
use crate::core_client::TerminalRunOpts;
use crate::domain::DomainError;
use crate::domain::doc_canonical::{AttachOutcome, rollback_detach_owned_tab};
use crate::domain::session::{
    ActivityKind, ActivityState, DORMANT_PREVIEW_LINE_CAP, SessionAggregate, SessionEvent,
    TransitionCtx, sanitize_preview_lines,
};
use crate::hub::{Hub, RpcErr};
use crate::protocol::domain::{
    AgentRuntimeInfo, DomainEvent, DomainRequest, HandoffBanner, HandoffGitignoredCandidate,
    HandoffLineage, HandoffLogEntry, HandoffPreflightReport, HandoffTransferView, PeerStatusInfo,
    PrInfoRecord, SessionSnapshot, TargetSpec,
};
use crate::store::{
    ADOPTED_TAB_PREFIX, MutationPolicy, PendingPrRow, Store, StoreMutationError, now_ms,
};
use crate::workers::reconciler::{
    attach_tab_into_doc_or_recreate_space, build_keep_dormant_root, build_terminal_spawn_labels,
    cleanup_spawned_after_doc_update_err, collect_doc_terminal_ids, detect_terminal_agent_kind,
    is_pane_busy, normalize_tab_id, random_hex_id, scrub_doc_after_tab_removed,
};

use agents::{
    AgentCaptureManifest, AgentMaterializeResult, build_dual_layer_handoff_docs,
    capture_agent_state, check_gh_authenticated_fast, current_arch_name, current_os_name,
    fallback_discover_transcript, finalize_source_agent_state, home_dir,
    materialize_agent_on_target, probe_installed_agents_fast, resolve_effective_handoff_agent,
};
use git_bundle::{
    GitCaptureManifest, canonicalize_path_or_self, capture_git_bundle_zero_mutation,
    collect_candidate_shas, detect_git_common_dir, detect_git_root, ensure_git_info_exclude,
    filter_existing_shas, git_stdout, is_clean_existing_worktree, list_gitignored_candidates,
    pack_selected_gitignored, restore_git_bundle_on_target,
};
use preflight::evaluate_preflight;
use stream::{
    append_stream_chunk, cleanup_staged_transfer_dir, prepare_stream_token,
    send_file_over_ssh_stream, staged_artifact_path,
};

const MAX_LOG_ENTRIES: usize = 80;
const STREAM_CHUNK_SIZE: usize = 64 * 1024;
const BUSY_WAIT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartParams {
    tab_id: String,
    src_machine: Option<String>,
    target_machine: String,
    mode: Option<String>,
    source_disposition: Option<String>,
    code_scope: Option<String>,
    cross_agent_fallback: Option<bool>,
    target_agent: Option<String>,
    include_gitignored: Vec<String>,
    wait_for_idle: bool,
    clean_handoff: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalCaptureState {
    transfer_id: String,
    tab_id: String,
    #[serde(default)]
    lineage_id: String,
    space_id: String,
    prev_doc_root: Option<Value>,
    live_terminal_ids: Vec<String>,
    git_manifest: Option<GitCaptureManifest>,
    agent_manifest: AgentCaptureManifest,
    bundle_path: Option<String>,
    bundle_sha256: String,
    bundle_bytes: u64,
    gitignored_path: Option<String>,
    gitignored_sha256: String,
    gitignored_bytes: u64,
    agent_tgz_path: Option<String>,
    agent_tgz_sha256: String,
    agent_tgz_bytes: u64,
    transcript_id: String,
    transcript_file: String,
    agent: String,
    title: String,
    branch: Option<String>,
    src_cwd: String,
    space_name: String,
    space_folder: String,
    tracked_prs: Vec<PendingPrRow>,
    pr_cache_records: Vec<PrInfoRecord>,
    snapshot: Option<SessionSnapshot>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetRollbackRecord {
    transfer_id: String,
    created_repo_dir: Option<String>,
    created_worktree: Option<String>,
    main_repo: Option<String>,
    reused_worktree: Option<String>,
    reused_prev_ref: Option<String>,
    handoff_dir: Option<String>,
    spawned_terminal: Option<String>,
    #[serde(default)]
    spawned_core_id: Option<String>,
    target_tab_id: Option<String>,
    recreated_space_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnconfirmedTargetRecord {
    transfer_id: String,
    src_machine: String,
    target_machine: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingSourceFinalizeRecord {
    transfer_id: String,
    src_machine: String,
    dst_machine: String,
    payload: Value,
}

struct TransferRuntime {
    cancel_requested: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
    src_machine: String,
    target_machine: String,
}

#[derive(Default)]
pub struct HandoffManager {
    runtimes: Mutex<HashMap<String, Arc<TransferRuntime>>>,
    unconfirmed_targets: std::sync::Mutex<HashMap<String, UnconfirmedTargetRecord>>,
    /// Source threads (machine, tab) whose handoff is being started.
    starting: Arc<std::sync::Mutex<HashSet<(String, String)>>>,
}

/// Held from the checks of a new handoff until its transfer is stored, so that two requests cannot
/// both pass them.
struct StartClaim {
    starting: Arc<std::sync::Mutex<HashSet<(String, String)>>>,
    thread: (String, String),
}

impl Drop for StartClaim {
    fn drop(&mut self) {
        self.starting.lock().unwrap().remove(&self.thread);
    }
}

/// What became of the thread that a failed handoff left on its source machine.
#[derive(Debug, PartialEq)]
enum SourceThread {
    /// The peer is not connected, so its state here can be old.
    Unknown,
    Here,
    Archived,
    Deleted,
    Moved {
        to: String,
    },
}

impl HandoffManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reconcile_startup(&self, hub: Arc<Hub>) {
        let pending_ids = self.reconcile_interrupted_transfers(&hub);
        for tid in pending_ids {
            spawn_source_finalize_recovery(Arc::clone(&hub), tid);
        }
        spawn_failure_watch(hub);
    }

    async fn source_thread(&self, hub: &Arc<Hub>, tr: &HandoffTransferView) -> SourceThread {
        if let Some(done) = later_handoffs(hub, tr)
            .await
            .into_iter()
            .find(|later| later.status == "completed")
        {
            let to = match done.target_core_id.as_deref() {
                _ if is_machine_local(hub, &done.target_machine).await => "this machine".into(),
                Some(core_id) => hub.peer_name(core_id).await.unwrap_or(done.target_machine),
                None => done.target_machine,
            };
            return SourceThread::Moved { to };
        }
        let tab_id = normalize_tab_id(&tr.src_tab_id);
        let (archived, lineage) = if is_machine_local(hub, &tr.src_machine).await {
            match hub.store.get_session(&tab_id) {
                Ok(Some((agg, _))) => (agg.is_archived(), agg.handoff_lineage().cloned()),
                Ok(None) => return SourceThread::Deleted,
                Err(_) => return SourceThread::Unknown,
            }
        } else {
            match hub.peer_session(&tr.src_machine, &tab_id).await {
                Some(Some(view)) => (view.shelf == "archived", view.handoff_lineage),
                Some(None) => return SourceThread::Deleted,
                None => return SourceThread::Unknown,
            }
        };
        // A handoff that another daemon ran leaves no transfer here, but the source thread names its target.
        if let Some(lineage) = lineage
            && lineage.to_machine.is_some()
            && lineage.moved_at_ms >= tr.started_at_ms
            && (lineage.to_tab_id.is_none() || lineage.to_tab_id != tr.target_tab_id)
        {
            // The stored name can be the one that another machine has for it.
            let to = match lineage.to_core_id {
                Some(core_id) if core_id == hub.local_core_id().await => {
                    Some("this machine".into())
                }
                Some(core_id) => hub.peer_name(&core_id).await,
                None => None,
            }
            .unwrap_or_else(|| "another machine".into());
            return SourceThread::Moved { to };
        }
        if archived {
            SourceThread::Archived
        } else {
            SourceThread::Here
        }
    }

    /// Ends the failed handoffs that Retry must not repeat: the thread has moved, is gone or archived,
    /// or a later handoff took over. A failure of a thread that is still here stays, with its Retry.
    async fn end_settled_failures(&self, hub: &Arc<Hub>) {
        for mut tr in hub
            .store
            .list_failed_handoff_transfers()
            .unwrap_or_default()
        {
            follow_machine_names(hub, &mut tr).await;
            // Only Retry can finish the source, or find out whether the target has a copy.
            if self.may_have_copy(hub, &tr) {
                continue;
            }
            let reason = match self.source_thread(hub, &tr).await {
                SourceThread::Moved { to } => format!("The thread has moved to {to}"),
                SourceThread::Deleted => "The thread was deleted".into(),
                SourceThread::Archived => "The thread was archived".into(),
                _ if !later_handoffs(hub, &tr).await.is_empty() => {
                    "A later handoff of the thread took over".into()
                }
                _ => continue,
            };
            self.end_failure(hub, tr, &reason).await;
        }
    }

    /// Whether the target has a copy of the thread, or nobody knows. Its records must survive then.
    fn may_have_copy(&self, hub: &Arc<Hub>, tr: &HandoffTransferView) -> bool {
        let work_dir = transfer_work_dir(&hub.paths.state_dir, &tr.id);
        tr.pending_source_finalize.is_some()
            || tr.target_rollback_unconfirmed
            || self
                .unconfirmed_targets
                .lock()
                .unwrap()
                .contains_key(&tr.id)
            || ["pending_source_finalize.json", "unconfirmed_target.json"]
                .iter()
                .any(|name| work_dir.join(name).is_file())
    }

    async fn end_failure(&self, hub: &Arc<Hub>, mut tr: HandoffTransferView, reason: &str) {
        // Every client hides a cancelled transfer, also one that is older than this daemon.
        tr.status = "cancelled".into();
        tr.updated_at_ms = now_ms();
        push_log(&mut tr, "info", reason);
        if hub
            .store
            .update_failed_handoff_transfer(&tr)
            .unwrap_or(false)
        {
            emit_transfer_event(hub, &tr).await;
        }
    }

    /// `src_key` is the `machine_key` of the source.
    fn claim_start(&self, src_key: String, tab_id: &str) -> Result<StartClaim, RpcErr> {
        let thread = (src_key, normalize_tab_id(tab_id));
        if !self.starting.lock().unwrap().insert(thread.clone()) {
            return Err(RpcErr::new(
                "handoff_in_progress",
                format!("A handoff of tab {tab_id} is already starting"),
            ));
        }
        Ok(StartClaim {
            starting: Arc::clone(&self.starting),
            thread,
        })
    }

    pub(crate) fn reconcile_interrupted_transfers(&self, hub: &Arc<Hub>) -> Vec<String> {
        let mut recovery_ids = Vec::new();
        let mut active_by_id: HashMap<String, HandoffTransferView> = hub
            .store
            .list_active_handoff_transfers()
            .unwrap_or_default()
            .into_iter()
            .map(|tr| (tr.id.clone(), tr))
            .collect();

        let transfers_root = hub.paths.state_dir.join("handoff-transfers");
        if let Ok(entries) = fs::read_dir(&transfers_root) {
            for ent in entries.flatten() {
                let pending_path = ent.path().join("pending_source_finalize.json");
                if !pending_path.is_file() {
                    continue;
                }
                let Ok(raw) = fs::read(&pending_path) else {
                    continue;
                };
                let Ok(rec) = serde_json::from_slice::<PendingSourceFinalizeRecord>(&raw) else {
                    continue;
                };
                let existing = active_by_id.remove(&rec.transfer_id).or_else(|| {
                    hub.store
                        .get_handoff_transfer(&rec.transfer_id)
                        .ok()
                        .flatten()
                });
                let Some(mut tr) = existing else {
                    let _ = fs::remove_file(&pending_path);
                    continue;
                };
                if matches!(tr.status.as_str(), "completed" | "cancelled") {
                    let _ = fs::remove_file(&pending_path);
                    continue;
                }
                let payload_tid = rec
                    .payload
                    .get("targetTabId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let db_tid = tr
                    .target_tab_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if db_tid.is_none() || payload_tid != db_tid {
                    // Pre-ack aborted or unconfirmed cutover: NEVER finalize Source A from an unpersisted/mismatched pending file!
                    tr.status = "failed".into();
                    tr.commit_locked = true;
                    tr.target_rollback_unconfirmed = true;
                    tr.updated_at_ms = now_ms();
                    let unconfirmed = UnconfirmedTargetRecord {
                        transfer_id: tr.id.clone(),
                        src_machine: tr.src_machine.clone(),
                        target_machine: tr.target_machine.clone(),
                    };
                    if let Ok(mut guard) = self.unconfirmed_targets.lock() {
                        guard.insert(tr.id.clone(), unconfirmed);
                    }
                    let msg = "Handoff interrupted before target persistence confirmed — Retry will reconcile target first";
                    tr.fail_reason.get_or_insert_with(|| msg.into());
                    push_log(&mut tr, "warn", msg);
                    let _ = hub.store.upsert_handoff_transfer(&tr);
                    continue;
                }
                if tr.pending_source_finalize.is_none()
                    && let Ok(val) = serde_json::to_value(&rec)
                {
                    tr.pending_source_finalize = Some(val);
                }
                tr.commit_locked = true;
                tr.stage_idx = 3;
                tr.stage_pct = 90;
                tr.status = "failed".into();
                tr.updated_at_ms = now_ms();
                if tr.fail_reason.is_none() {
                    let msg = format!(
                        "Target live ({} on {}), source finalization pending after daemon restart — Retry to finalize source",
                        db_tid.unwrap_or("?"),
                        rec.dst_machine
                    );
                    tr.fail_reason = Some(msg.clone());
                    push_log(&mut tr, "warn", &msg);
                }
                let _ = hub.store.upsert_handoff_transfer(&tr);
                recovery_ids.push(rec.transfer_id);
            }
        }

        for (_, mut tr) in active_by_id {
            if let Some(ref embedded_pending) = tr.pending_source_finalize
                && let (Some(db_tid), Ok(rec)) = (
                    tr.target_tab_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    serde_json::from_value::<PendingSourceFinalizeRecord>(embedded_pending.clone()),
                )
            {
                let payload_tid = rec
                    .payload
                    .get("targetTabId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if payload_tid == Some(db_tid) {
                    tr.commit_locked = true;
                    tr.stage_idx = 3;
                    tr.stage_pct = 90;
                    tr.status = "failed".into();
                    tr.updated_at_ms = now_ms();
                    if tr.fail_reason.is_none() {
                        let msg = format!(
                            "Target live ({} on {}), source finalization pending after daemon restart — Retry to finalize source",
                            db_tid, rec.dst_machine
                        );
                        tr.fail_reason = Some(msg.clone());
                        push_log(&mut tr, "warn", &msg);
                    }
                    let _ = hub.store.upsert_handoff_transfer(&tr);
                    recovery_ids.push(tr.id);
                    continue;
                }
            }
            if matches!(
                tr.status.as_str(),
                "queued_busy" | "running" | "staged" | "activated"
            ) {
                tr.status = "failed".into();
                tr.updated_at_ms = now_ms();
                let reason = if tr.commit_locked && tr.target_tab_id.is_none() {
                    tr.target_rollback_unconfirmed = true;
                    let rec = UnconfirmedTargetRecord {
                        transfer_id: tr.id.clone(),
                        src_machine: tr.src_machine.clone(),
                        target_machine: tr.target_machine.clone(),
                    };
                    if let Ok(mut guard) = self.unconfirmed_targets.lock() {
                        guard.insert(tr.id.clone(), rec);
                    }
                    "Handoff interrupted across commit boundary; target state unconfirmed — Retry will reconcile target first"
                } else {
                    "Handoff interrupted by daemon restart — Retry or Cancel"
                };
                tr.fail_reason.get_or_insert_with(|| reason.into());
                push_log(&mut tr, "warn", reason);
                let _ = hub.store.upsert_handoff_transfer(&tr);
            } else if tr.target_rollback_unconfirmed {
                let rec = UnconfirmedTargetRecord {
                    transfer_id: tr.id.clone(),
                    src_machine: tr.src_machine.clone(),
                    target_machine: tr.target_machine.clone(),
                };
                if let Ok(mut guard) = self.unconfirmed_targets.lock() {
                    guard.insert(tr.id.clone(), rec);
                }
            }
        }

        recovery_ids
    }

    pub async fn preflight(&self, hub: &Arc<Hub>, params: Value) -> Result<Value, RpcErr> {
        let req: StartParams = serde_json::from_value(params.clone())
            .or_else(|_| {
                Ok::<_, serde_json::Error>(StartParams {
                    tab_id: params
                        .get("tabId")
                        .or_else(|| params.get("tab_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    src_machine: params
                        .get("srcMachine")
                        .or_else(|| params.get("src_machine"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    target_machine: params
                        .get("targetMachine")
                        .or_else(|| params.get("target_machine"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    mode: params
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    code_scope: params
                        .get("codeScope")
                        .or_else(|| params.get("code_scope"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    cross_agent_fallback: params
                        .get("crossAgentFallback")
                        .or_else(|| params.get("cross_agent_fallback"))
                        .and_then(|v| v.as_bool()),
                    target_agent: params
                        .get("targetAgent")
                        .or_else(|| params.get("target_agent"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    include_gitignored: params
                        .get("includeGitignored")
                        .or_else(|| params.get("include_gitignored"))
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|x| x.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    ..Default::default()
                })
            })
            .map_err(|e| RpcErr::invalid_params(format!("Invalid preflight params: {}", e)))?;

        let tab_id = req.tab_id.trim().to_string();
        if tab_id.is_empty() {
            return Err(RpcErr::invalid_params("tabId is required"));
        }
        let target_machine = req.target_machine.trim().to_string();
        if target_machine.is_empty() {
            return Err(RpcErr::invalid_params("targetMachine is required"));
        }

        let src_machine = normalize_machine_arg(hub, req.src_machine.as_deref()).await;
        let is_src_local = is_machine_local(hub, &src_machine).await;

        let src_probe = if is_src_local {
            self.collect_local_source_summary(hub, &tab_id, true)
                .await?
        } else {
            hub.call_peer_domain_request(
                &src_machine,
                DomainRequest::HandoffPeerProbe {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(src_machine.clone()),
                    },
                    payload: json!({
                        "tabId": tab_id,
                        "includeGitignored": true,
                    }),
                },
            )
            .await?
        };

        let src_cwd_str = src_probe
            .get("cwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let src_os = src_probe
            .get("os")
            .and_then(|v| v.as_str())
            .unwrap_or("macos")
            .to_string();
        let agent = src_probe
            .get("agent")
            .and_then(|v| v.as_str())
            .unwrap_or("shell")
            .to_string();
        let is_busy = src_probe
            .get("isBusy")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let busy_children = src_probe
            .get("busyChildren")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let repo_identity = src_probe
            .get("repoIdentity")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let branch = src_probe
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let lineage_id = src_probe
            .get("lineageId")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let used_mcps: Vec<String> = src_probe
            .get("usedMcps")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let tracked_paths: Vec<String> = src_probe
            .get("trackedPathsSample")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let estimated_payload_bytes = src_probe
            .get("estimatedBytes")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let gitignored_candidates: Vec<HandoffGitignoredCandidate> = src_probe
            .get("gitignoredCandidates")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        // Read handoff settings (global + project override)
        let (
            mode,
            source_disposition,
            code_scope,
            cross_agent_fallback,
            include_gitignored_cfg,
            gitignored_policy,
        ) = resolve_effective_settings(hub, repo_identity.as_deref(), &src_cwd_str, &req);

        // Probe target peer (also discovers existing project folder / worktree reuse on Target B)
        let is_dst_local = is_machine_local(hub, &target_machine).await;
        let target_peer_status = if is_dst_local {
            Some(build_local_peer_status(hub).await)
        } else {
            hub.peer_status(&target_machine).await
        };

        let target_probe = if is_dst_local {
            self.collect_local_target_probe(
                hub,
                repo_identity.as_deref(),
                branch.as_deref(),
                &src_cwd_str,
                &[],
                lineage_id.as_deref(),
            )
            .await
        } else if target_peer_status
            .as_ref()
            .is_some_and(|p| p.state == "connected")
        {
            hub.call_peer_domain_request(
                &target_machine,
                DomainRequest::HandoffPeerProbe {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(target_machine.clone()),
                    },
                    payload: json!({
                        "repoIdentity": repo_identity,
                        "branch": branch,
                        "srcCwd": src_cwd_str,
                        "lineageId": lineage_id,
                    }),
                },
            )
            .await
            .unwrap_or_else(|_| json!({}))
        } else {
            json!({})
        };

        let target_cwd_preview = target_probe
            .get("targetCwdPreview")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                infer_target_cwd_preview(&target_peer_status, &src_cwd_str, branch.as_deref())
            });
        let reuse_worktree = target_probe
            .get("reuseWorktree")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut report: HandoffPreflightReport = evaluate_preflight(
            &tab_id,
            &src_machine,
            &target_machine,
            target_peer_status.as_ref(),
            &src_os,
            Path::new(&src_cwd_str),
            &agent,
            &mode,
            &source_disposition,
            &code_scope,
            cross_agent_fallback,
            req.target_agent.as_deref(),
            is_busy,
            busy_children,
            &used_mcps,
            target_cwd_preview,
            reuse_worktree,
            None,
            &tracked_paths,
            &include_gitignored_cfg,
        );
        report.estimated_bytes = report.estimated_bytes.max(estimated_payload_bytes);
        report.gitignored_candidates = if gitignored_policy == "exclude" {
            Vec::new()
        } else {
            gitignored_candidates
                .into_iter()
                .map(|mut c| {
                    if include_gitignored_cfg.iter().any(|p| p == &c.path) {
                        c.selected = true;
                    }
                    c
                })
                .collect()
        };

        serde_json::to_value(report)
            .map_err(|e| RpcErr::internal_error(format!("serialize preflight: {}", e)))
    }

    pub async fn start(&self, hub: &Arc<Hub>, params: StartParamsInput) -> Result<Value, RpcErr> {
        let tab_id = params.tab_id.trim().to_string();
        if tab_id.is_empty() {
            return Err(RpcErr::invalid_params("tabId is required"));
        }
        if params.target_machine.trim().is_empty() {
            return Err(RpcErr::invalid_params("targetMachine is required"));
        }
        let src_machine = normalize_machine_arg(hub, params.src_machine.as_deref()).await;
        let src_key = machine_key(hub, None, &src_machine).await;
        let claim = self.claim_start(src_key, &tab_id)?;
        self.start_claimed(hub, params, src_machine, claim).await
    }

    async fn start_claimed(
        &self,
        hub: &Arc<Hub>,
        params: StartParamsInput,
        src_machine: String,
        claim: StartClaim,
    ) -> Result<Value, RpcErr> {
        let tab_id = params.tab_id.trim().to_string();
        let target_machine = normalize_machine_arg(hub, Some(&params.target_machine)).await;
        if src_machine == target_machine {
            return Err(RpcErr::invalid_params(
                "Source and destination machines must differ",
            ));
        }

        // Prevent concurrent active handoffs for the same source tab
        let bare_tab = normalize_tab_id(&tab_id);
        let src_key = machine_key(hub, None, &src_machine).await;
        for running in hub
            .store
            .list_active_handoff_transfers()
            .unwrap_or_default()
        {
            if matches!(
                running.status.as_str(),
                "queued_busy" | "running" | "staged" | "activated"
            ) && normalize_tab_id(&running.src_tab_id) == bare_tab
                && source_key(hub, &running).await == src_key
            {
                return Err(RpcErr::new(
                    "handoff_in_progress",
                    format!(
                        "Handoff {} is already in progress for tab {}",
                        running.id, tab_id
                    ),
                ));
            }
        }

        // An earlier handoff can have left a copy of the thread on its target.
        self.end_settled_failures(hub).await;
        for mut failed in hub
            .store
            .list_failed_handoff_transfers()
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
        {
            if normalize_tab_id(&failed.src_tab_id) != bare_tab {
                continue;
            }
            if failed.src_core_id.is_none()
                && failed.src_machine != LOCAL_MACHINE
                && !is_machine_local(hub, &src_machine).await
            {
                let machine = hub
                    .peer_name(&src_machine)
                    .await
                    .unwrap_or_else(|| src_machine.clone());
                match learn_source(hub, &mut failed, &machine).await {
                    Some(true) => store_machines(hub, &failed).await,
                    Some(false) => continue,
                    None if self.may_have_copy(hub, &failed) => {
                        return Err(RpcErr::new(
                            "target_rollback_unconfirmed",
                            format!(
                                "An earlier handoff may have left a copy of this thread on {}. {machine} has to be connected and show the thread to check that. Bring {machine} online and try again",
                                failed.target_machine
                            ),
                        ));
                    }
                    None => {}
                }
            }
            if source_key(hub, &failed).await != src_key {
                continue;
            }
            if source_unfinished(hub, &failed) {
                return Err(RpcErr::new(
                    "already_activated",
                    format!(
                        "This thread already runs on {}. Retry the last handoff to finish it here",
                        failed.target_machine
                    ),
                ));
            }
            let moved = matches!(
                self.source_thread(hub, &failed).await,
                SourceThread::Moved { .. }
            );
            self.settle_unconfirmed_target(hub, &mut failed, moved)
                .await?;
        }

        let transfer_id = format!("hoff_{}", &random_hex_id("")[..16]);
        let start_req = StartParams {
            tab_id: tab_id.clone(),
            src_machine: Some(src_machine.clone()),
            target_machine: target_machine.clone(),
            mode: params.mode,
            source_disposition: params.source_disposition,
            code_scope: params.code_scope,
            cross_agent_fallback: params.cross_agent_fallback,
            target_agent: params.target_agent,
            include_gitignored: params.include_gitignored,
            wait_for_idle: params.wait_for_idle,
            clean_handoff: params.clean_handoff,
        };

        // Quick metadata read for immediate optimistic UI view
        let is_src_local = is_machine_local(hub, &src_machine).await;
        let src_summary = if is_src_local {
            self.collect_local_source_summary(hub, &tab_id, false)
                .await?
        } else {
            hub.call_peer_domain_request(
                &src_machine,
                DomainRequest::HandoffPeerProbe {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(src_machine.clone()),
                    },
                    payload: json!({ "tabId": tab_id, "includeGitignored": false }),
                },
            )
            .await?
        };
        let space_id = src_summary
            .get("spaceId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let agent = src_summary
            .get("agent")
            .and_then(|v| v.as_str())
            .unwrap_or("shell")
            .to_string();
        let title = src_summary
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&tab_id)
            .to_string();
        let branch = src_summary
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let src_cwd = src_summary
            .get("cwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let repo_identity = src_summary
            .get("repoIdentity")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let (
            mode,
            source_disposition,
            code_scope,
            cross_agent_fallback,
            include_gitignored,
            gitignored_policy,
        ) = resolve_effective_settings(hub, repo_identity.as_deref(), &src_cwd, &start_req);
        let include_gitignored = if gitignored_policy == "exclude" {
            Vec::new()
        } else {
            include_gitignored
        };

        // Save start_params for retry
        let transfer_dir = transfer_work_dir(&hub.paths.state_dir, &transfer_id);
        let _ = fs::create_dir_all(&transfer_dir);
        if let Ok(bytes) = serde_json::to_vec_pretty(&start_req) {
            let _ = fs::write(transfer_dir.join("start_params.json"), bytes);
        }

        let is_busy = src_summary
            .get("isBusy")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || src_summary
                .get("busyChildren")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                > 0;

        let now = now_ms();
        let view = HandoffTransferView {
            id: transfer_id.clone(),
            src_tab_id: tab_id.clone(),
            src_space_id: space_id,
            src_machine: src_machine.clone(),
            src_core_id: hub.peer_core_id(&src_machine).await,
            target_machine: target_machine.clone(),
            target_core_id: hub.peer_core_id(&target_machine).await,
            target_tab_id: None,
            target_space_id: None,
            target_cwd: None,
            agent: agent.clone(),
            target_agent: start_req
                .target_agent
                .clone()
                .unwrap_or_else(|| agent.clone()),
            title,
            branch,
            mode: mode.clone(),
            method: if start_req.clean_handoff
                || mode == "handoff_only"
                || mode == "offline_summary"
            {
                "handoff_md".into()
            } else {
                "native".into()
            },
            status: if is_busy && start_req.wait_for_idle {
                "queued_busy".into()
            } else {
                "running".into()
            },
            stage_idx: 0,
            stage_pct: 5,
            used_fallback: false,
            fallback_reason: None,
            commit_locked: false,
            target_rollback_unconfirmed: false,
            pending_source_finalize: None,
            bytes_sent: 0,
            bytes_total: 0,
            started_at_ms: now,
            updated_at_ms: now,
            fail_reason: None,
            logs: vec![HandoffLogEntry {
                at_ms: now,
                level: "info".into(),
                text: format!(
                    "Queued handoff {} -> {} ({}, {}, {})",
                    src_machine, target_machine, mode, source_disposition, code_scope
                ),
            }],
        };

        let rt = Arc::new(TransferRuntime {
            cancel_requested: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(Notify::new()),
            src_machine,
            target_machine,
        });
        let mgr_req = StartParams {
            mode: Some(mode),
            source_disposition: Some(source_disposition),
            code_scope: Some(code_scope),
            cross_agent_fallback: Some(cross_agent_fallback),
            include_gitignored,
            ..start_req
        };
        {
            // Nobody may see the transfer without its worker: a cancel would find nothing to stop.
            // So nothing waits between storing it and starting the worker.
            let mut runtimes = self.runtimes.lock().await;
            hub.store
                .upsert_handoff_transfer(&view)
                .map_err(|e| RpcErr::internal_error(format!("persist transfer: {}", e)))?;
            runtimes.insert(transfer_id, Arc::clone(&rt));
            let hub = Arc::clone(hub);
            let view = view.clone();
            tokio::spawn(async move {
                emit_transfer_event(&hub, &view).await;
                hub.handoff
                    .execute_pipeline(Arc::clone(&hub), view, mgr_req, rt)
                    .await;
            });
        }
        drop(claim);
        self.end_settled_failures(hub).await;

        Ok(json!({ "transfer": view }))
    }

    pub async fn cancel(&self, hub: &Arc<Hub>, transfer_id: &str) -> Result<Value, RpcErr> {
        let mut tr = hub
            .store
            .get_handoff_transfer(transfer_id)
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
            .ok_or_else(|| {
                RpcErr::not_found(format!("Unknown handoff transfer {}", transfer_id))
            })?;

        if tr.commit_locked || tr.stage_idx >= 3 || tr.status == "completed" {
            return Err(RpcErr::new(
                "commit_boundary_locked",
                "Cannot cancel handoff after Stage 4 commit boundary",
            ));
        }
        if matches!(tr.status.as_str(), "cancelled" | "failed") {
            return Ok(json!({ "transfer": tr }));
        }

        let rt_opt = {
            let guard = self.runtimes.lock().await;
            guard.get(transfer_id).cloned()
        };
        if let Some(rt) = rt_opt {
            rt.cancel_requested.store(true, Ordering::SeqCst);
            rt.cancel_notify.notify_waiters();
            push_log(&mut tr, "warn", "Cancellation requested by user");
            let _ = hub.store.upsert_handoff_transfer(&tr);
            emit_transfer_event(hub, &tr).await;
            Ok(json!({ "transfer": tr }))
        } else {
            // Daemon restarted while transfer was incomplete; clean up directly.
            let _ = rollback_peer_or_local(hub, &tr.target_machine, &tr.id).await;
            let _ = rollback_peer_or_local(hub, &tr.src_machine, &tr.id).await;
            tr.status = "cancelled".into();
            tr.updated_at_ms = now_ms();
            push_log(
                &mut tr,
                "warn",
                "Cancelled orphaned handoff and rolled back",
            );
            let _ = hub.store.upsert_handoff_transfer(&tr);
            emit_transfer_event(hub, &tr).await;
            Ok(json!({ "transfer": tr }))
        }
    }

    /// Removes the copy that a failed handoff may have left on its target, and restores the source
    /// unless it has `moved`: its layout is newer then.
    async fn settle_unconfirmed_target(
        &self,
        hub: &Arc<Hub>,
        prev: &mut HandoffTransferView,
        moved: bool,
    ) -> Result<(), RpcErr> {
        let work_dir = transfer_work_dir(&hub.paths.state_dir, &prev.id);
        let unconfirmed_path = work_dir.join("unconfirmed_target.json");
        if unconfirmed_path.is_file()
            || prev.target_rollback_unconfirmed
            || self
                .unconfirmed_targets
                .lock()
                .unwrap()
                .contains_key(&prev.id)
        {
            if let Some(left) = remove_target_copy(hub, prev).await? {
                push_log(prev, "warn", &left);
            }
            // The record goes last, so that a source that cannot be restored now is not forgotten.
            if !moved {
                rollback_peer_or_local(hub, &prev.src_machine, &prev.id)
                    .await
                    .map_err(|e| {
                        RpcErr::internal_error(format!(
                            "Restoring source {} after target cleanup failed: {}",
                            prev.src_machine, e.message
                        ))
                    })?;
            }
            if unconfirmed_path.exists() {
                fs::remove_file(&unconfirmed_path).map_err(|e| {
                    RpcErr::internal_error(format!("remove unconfirmed_target.json: {}", e))
                })?;
            }
            let aborted_pending = work_dir.join("pending_source_finalize.json");
            if prev.target_tab_id.is_none() && aborted_pending.is_file() {
                let _ = fs::remove_file(&aborted_pending);
            }
            self.unconfirmed_targets.lock().unwrap().remove(&prev.id);
            if prev.target_rollback_unconfirmed {
                prev.target_rollback_unconfirmed = false;
                prev.updated_at_ms = now_ms();
                hub.store
                    .upsert_handoff_transfer(prev)
                    .map_err(|e| RpcErr::internal_error(e.to_string()))?;
            }
        }
        Ok(())
    }

    pub async fn retry(&self, hub: &Arc<Hub>, transfer_id: &str) -> Result<Value, RpcErr> {
        let mut prev = hub
            .store
            .get_handoff_transfer(transfer_id)
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
            .ok_or_else(|| {
                RpcErr::not_found(format!("Unknown handoff transfer {}", transfer_id))
            })?;

        follow_machine_names(hub, &mut prev).await;
        let claim = self.claim_start(source_key(hub, &prev).await, &prev.src_tab_id)?;
        // The copy is there; only the source has to be finished.
        if source_unfinished(hub, &prev) {
            let updated = self.retry_pending_source_finalize(hub, transfer_id).await?;
            return Ok(json!({ "transfer": updated }));
        }
        let moved_to = match self.source_thread(hub, &prev).await {
            SourceThread::Moved { to } => Some(to),
            _ => None,
        };
        self.settle_unconfirmed_target(hub, &mut prev, moved_to.is_some())
            .await?;
        if let Some(to) = moved_to {
            self.end_failure(hub, prev, &format!("The thread has moved to {to}"))
                .await;
            return Err(RpcErr::new(
                "already_moved",
                format!(
                    "This thread has already moved to {to}. Open it there, or resume it here and switch again"
                ),
            ));
        }

        if prev.target_tab_id.is_some() {
            return Err(RpcErr::new(
                "already_activated",
                format!(
                    "Transfer {} already activated target tab {:?} and cannot start a duplicate handoff",
                    transfer_id, prev.target_tab_id
                ),
            ));
        }

        if !matches!(prev.status.as_str(), "failed" | "cancelled") {
            return Err(RpcErr::invalid_params(format!(
                "Cannot retry transfer {} in status {}",
                transfer_id, prev.status
            )));
        }
        let params_path =
            transfer_work_dir(&hub.paths.state_dir, transfer_id).join("start_params.json");
        let start_req: StartParams = fs::read(&params_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(|| StartParams {
                tab_id: prev.src_tab_id.clone(),
                src_machine: Some(prev.src_machine.clone()),
                target_machine: prev.target_machine.clone(),
                mode: Some(prev.mode.clone()),
                target_agent: Some(prev.target_agent.clone()),
                ..Default::default()
            });
        self.start_claimed(
            hub,
            StartParamsInput {
                tab_id: start_req.tab_id,
                src_machine: start_req.src_machine,
                target_machine: prev.target_machine,
                mode: start_req.mode,
                source_disposition: start_req.source_disposition,
                code_scope: start_req.code_scope,
                cross_agent_fallback: start_req.cross_agent_fallback,
                target_agent: start_req.target_agent,
                include_gitignored: start_req.include_gitignored,
                wait_for_idle: start_req.wait_for_idle,
                clean_handoff: start_req.clean_handoff,
            },
            prev.src_machine,
            claim,
        )
        .await
    }

    pub async fn status(
        &self,
        hub: &Arc<Hub>,
        transfer_id: Option<String>,
    ) -> Result<Value, RpcErr> {
        if let Some(id) = transfer_id {
            let tr = hub
                .store
                .get_handoff_transfer(&id)
                .map_err(|e| RpcErr::internal_error(e.to_string()))?
                .ok_or_else(|| RpcErr::not_found(format!("Unknown handoff transfer {}", id)))?;
            Ok(json!({ "transfer": tr }))
        } else {
            let list = hub
                .store
                .list_handoff_transfers()
                .map_err(|e| RpcErr::internal_error(e.to_string()))?;
            Ok(json!({ "transfers": list }))
        }
    }

    pub async fn dismiss_banner(&self, hub: &Arc<Hub>, tab_id: &str) -> Result<Value, RpcErr> {
        let guard = hub.tab_locks.lock(tab_id).await;
        let ctx = TransitionCtx {
            now_ms: now_ms(),
            working_hysteresis_ms: crate::domain::session::DEFAULT_WORKING_HYSTERESIS_MS,
            snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::Never,
            auto_await_children: false,
        };
        let res = hub
            .coordinator
            .apply_locked(
                &guard,
                tab_id,
                MutationPolicy::ExistingOnly,
                &ctx,
                |existing| {
                    if existing.is_none() {
                        return Err(crate::domain::DomainError::NotFound(tab_id.to_string()));
                    }
                    Ok((None, SessionEvent::DismissHandoffBanner))
                },
            )
            .await
            .map_err(crate::hub::map_mutation_err)?;
        Ok(json!({ "session": res.view, "changed": res.changed }))
    }

    // ------------------------------------------------------------------
    // 4-Step Pipeline Execution
    // ------------------------------------------------------------------
    async fn execute_pipeline(
        &self,
        hub: Arc<Hub>,
        mut view: HandoffTransferView,
        req: StartParams,
        rt: Arc<TransferRuntime>,
    ) {
        let outcome = self.run_pipeline_inner(&hub, &mut view, &req, &rt).await;
        {
            let mut guard = self.runtimes.lock().await;
            guard.remove(&view.id);
        }

        if let Err(err_msg) = outcome {
            self.handle_pipeline_failure(&hub, &mut view, &rt, err_msg)
                .await;
        }
    }

    pub async fn retry_pending_source_finalize(
        &self,
        hub: &Arc<Hub>,
        transfer_id: &str,
    ) -> Result<HandoffTransferView, RpcErr> {
        let work_dir = transfer_work_dir(&hub.paths.state_dir, transfer_id);
        let pending_path = work_dir.join("pending_source_finalize.json");
        let mut view = hub
            .store
            .get_handoff_transfer(transfer_id)
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
            .ok_or_else(|| {
                RpcErr::not_found(format!("Unknown handoff transfer {}", transfer_id))
            })?;
        if view.status == "completed" {
            if pending_path.is_file() {
                let _ = fs::remove_file(&pending_path);
            }
            return Ok(view);
        }
        let rec: PendingSourceFinalizeRecord = if let Some(ref embedded) =
            view.pending_source_finalize
        {
            serde_json::from_value(embedded.clone()).map_err(|e| {
                RpcErr::internal_error(format!("corrupt embedded pending_source_finalize: {}", e))
            })?
        } else {
            let raw = fs::read(&pending_path).map_err(|e| {
                RpcErr::not_found(format!(
                    "No pending source finalization for {}: {}",
                    transfer_id, e
                ))
            })?;
            serde_json::from_slice(&raw).map_err(|e| {
                RpcErr::internal_error(format!("corrupt pending_source_finalize: {}", e))
            })?
        };
        let payload_tid = rec
            .payload
            .get("targetTabId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let db_tid = view
            .target_tab_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if db_tid.is_none() || payload_tid != db_tid {
            return Err(RpcErr::new(
                "unconfirmed_cutover",
                format!(
                    "Refusing source finalization for {} with unconfirmed targetTabId",
                    transfer_id
                ),
            ));
        }

        let is_src_local = is_machine_local(hub, &view.src_machine).await;
        let fin_res = if is_src_local {
            self.handle_peer_finalize_source(hub, transfer_id.to_string(), rec.payload.clone())
                .await
                .map(|_| ())
                .map_err(|e| e.message)
        } else {
            hub.call_peer_domain_request(
                &view.src_machine,
                DomainRequest::HandoffPeerFinalizeSource {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(view.src_machine.clone()),
                    },
                    transfer_id: transfer_id.to_string(),
                    payload: rec.payload.clone(),
                },
            )
            .await
            .map(|_| ())
            .map_err(|e| e.message)
        };

        view = hub
            .store
            .get_handoff_transfer(transfer_id)
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
            .ok_or_else(|| {
                RpcErr::not_found(format!("Unknown handoff transfer {}", transfer_id))
            })?;

        match fin_res {
            Ok(()) => {
                let mut completed = view.clone();
                completed.status = "completed".into();
                completed.stage_idx = 4;
                completed.stage_pct = 100;
                completed.fail_reason = None;
                completed.pending_source_finalize = None;
                completed.updated_at_ms = now_ms();
                push_log(
                    &mut completed,
                    "info",
                    &format!(
                        "Source A finalization recovered cleanly; handoff complete -> {}",
                        rec.dst_machine
                    ),
                );
                hub.store.upsert_handoff_transfer(&completed).map_err(|e| {
                    RpcErr::internal_error(format!("persist completed transfer: {}", e))
                })?;
                if pending_path.is_file() {
                    let _ = fs::remove_file(&pending_path);
                }
                emit_transfer_event(hub, &completed).await;
                Ok(completed)
            }
            Err(err_msg) => {
                view.updated_at_ms = now_ms();
                view.fail_reason = Some(format!(
                    "Target live ({} on {}), source finalization pending: {} — Retry to finalize source",
                    view.target_tab_id.as_deref().unwrap_or("?"),
                    rec.dst_machine,
                    err_msg
                ));
                push_log(
                    &mut view,
                    "warn",
                    &format!("Source A finalization retry failed: {}", err_msg),
                );
                let _ = hub.store.upsert_handoff_transfer(&view);
                emit_transfer_event(hub, &view).await;
                Err(RpcErr::internal_error(err_msg))
            }
        }
    }

    async fn handle_pipeline_failure(
        &self,
        hub: &Arc<Hub>,
        view: &mut HandoffTransferView,
        rt: &Arc<TransferRuntime>,
        err_msg: String,
    ) {
        let cancelled = rt.cancel_requested.load(Ordering::SeqCst);
        let final_status = if cancelled { "cancelled" } else { "failed" };
        push_log(view, if cancelled { "warn" } else { "error" }, &err_msg);
        view.status = final_status.into();
        if !cancelled {
            view.fail_reason = Some(err_msg);
        }
        view.updated_at_ms = now_ms();
        let dst_rb_res = if view.target_tab_id.is_none() {
            rollback_peer_or_local(hub, &rt.target_machine, &view.id).await
        } else {
            Ok(())
        };
        if view.target_tab_id.is_none() {
            if !view.commit_locked || dst_rb_res.is_ok() {
                if dst_rb_res.is_ok() {
                    let _ = fs::remove_file(
                        transfer_work_dir(&hub.paths.state_dir, &view.id)
                            .join("pending_source_finalize.json"),
                    );
                }
                let _ = rollback_peer_or_local(hub, &rt.src_machine, &view.id).await;
            } else {
                view.target_rollback_unconfirmed = true;
                let work_dir = transfer_work_dir(&hub.paths.state_dir, &view.id);
                let unconfirmed = UnconfirmedTargetRecord {
                    transfer_id: view.id.clone(),
                    src_machine: rt.src_machine.clone(),
                    target_machine: rt.target_machine.clone(),
                };
                self.unconfirmed_targets
                    .lock()
                    .unwrap()
                    .insert(view.id.clone(), unconfirmed.clone());
                let persist_res: Result<(), String> = (|| {
                    fs::create_dir_all(&work_dir)
                        .map_err(|e| format!("mkdir {}: {}", work_dir.display(), e))?;
                    let b = serde_json::to_vec_pretty(&unconfirmed)
                        .map_err(|e| format!("serialize unconfirmed_target.json: {}", e))?;
                    write_atomic_private(&work_dir.join("unconfirmed_target.json"), &b)
                        .map_err(|e| format!("write unconfirmed_target.json: {}", e))?;
                    Ok(())
                })();
                if let Err(persist_err) = persist_res {
                    let msg = format!(
                        "Failed to persist unconfirmed_target.json ({}); retaining fail-closed retry guard",
                        persist_err
                    );
                    push_log(view, "error", &msg);
                }
                let guard_note =
                    "Target rollback unconfirmed — Source A kept frozen to prevent split-brain";
                push_log(view, "warn", guard_note);
                view.fail_reason = Some(match view.fail_reason.take() {
                    Some(prev) => format!("{} ({})", prev, guard_note),
                    None => guard_note.into(),
                });
            }
        }
        cleanup_relay_artifacts(&hub.paths.state_dir, &view.id);
        if let Err(store_err) = hub.store.upsert_handoff_transfer(view) {
            push_log(
                view,
                "error",
                &format!("Persist failed transfer state error: {}", store_err),
            );
        }
        if view.target_tab_id.is_some() && view.pending_source_finalize.is_some() {
            spawn_source_finalize_recovery(Arc::clone(hub), view.id.clone());
        }
        emit_transfer_event(hub, view).await;
    }

    async fn run_pipeline_inner(
        &self,
        hub: &Arc<Hub>,
        view: &mut HandoffTransferView,
        req: &StartParams,
        rt: &Arc<TransferRuntime>,
    ) -> Result<(), String> {
        let src_machine = rt.src_machine.clone();
        let dst_machine = rt.target_machine.clone();
        let is_src_local = is_machine_local(hub, &src_machine).await;
        let is_dst_local = is_machine_local(hub, &dst_machine).await;

        // 0a. If Busy + wait_for_idle, wait up to 30s until session settles to idle/done
        if view.status == "queued_busy" {
            push_log(
                view,
                "info",
                "Waiting for current agent turn to finish (max 30s)...",
            );
            emit_transfer_event(hub, view).await;
            let deadline = tokio::time::Instant::now() + BUSY_WAIT_TIMEOUT;
            loop {
                if rt.cancel_requested.load(Ordering::SeqCst) {
                    return Err("Handoff cancelled while waiting for turn to finish".into());
                }
                let probe = if is_src_local {
                    self.collect_local_source_summary(hub, &req.tab_id, false)
                        .await
                        .map_err(|e| e.message)?
                } else {
                    hub.call_peer_domain_request(
                        &src_machine,
                        DomainRequest::HandoffPeerProbe {
                            target: TargetSpec {
                                target_core: None,
                                machine: Some(src_machine.clone()),
                            },
                            payload: json!({ "tabId": req.tab_id, "includeGitignored": false }),
                        },
                    )
                    .await
                    .map_err(|e| e.message)?
                };
                let busy = probe
                    .get("isBusy")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                    || probe
                        .get("busyChildren")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0)
                        > 0;
                if !busy {
                    break;
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err("Timed out waiting for session to become idle (30s)".into());
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(450)) => {}
                    _ = rt.cancel_notify.notified() => {
                        return Err("Handoff cancelled while waiting for turn".into());
                    }
                }
            }
        }

        check_not_cancelled(rt)?;
        view.status = "running".into();
        view.stage_idx = 0;
        view.stage_pct = 20;
        push_log(
            view,
            "info",
            "Stage 1/4: Locking viewport & capturing workspace snapshot",
        );
        let _ = hub.store.upsert_handoff_transfer(view);
        emit_transfer_event(hub, view).await;

        // 0b. Swap Source A into Frozen Viewport & read lightweight source git candidate SHAs
        let pre_probe = if is_src_local {
            self.collect_local_source_summary(hub, &req.tab_id, false)
                .await
                .map_err(|e| e.message)?
        } else {
            hub.call_peer_domain_request(
                &src_machine,
                DomainRequest::HandoffPeerProbe {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(src_machine.clone()),
                    },
                    payload: json!({ "tabId": req.tab_id, "includeGitignored": false }),
                },
            )
            .await
            .map_err(|e| e.message)?
        };
        let cand_shas: Vec<String> = pre_probe
            .get("candidateShas")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let repo_identity = pre_probe
            .get("repoIdentity")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let branch = pre_probe
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let src_cwd = pre_probe
            .get("cwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let lineage_id = pre_probe
            .get("lineageId")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_default();

        // 0c. Probe Target B (OS/arch/installed agents/existing commit SHAs via 1-RTT cat-file --batch-check)
        let dst_probe = if is_dst_local {
            self.collect_local_target_probe(
                hub,
                repo_identity.as_deref(),
                branch.as_deref(),
                &src_cwd,
                &cand_shas,
                Some(lineage_id.as_str()).filter(|s| !s.is_empty()),
            )
            .await
        } else {
            hub.call_peer_domain_request(
                &dst_machine,
                DomainRequest::HandoffPeerProbe {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(dst_machine.clone()),
                    },
                    payload: json!({
                        "repoIdentity": repo_identity,
                        "branch": branch,
                        "srcCwd": src_cwd,
                        "candidateShas": cand_shas,
                        "lineageId": (!lineage_id.is_empty()).then_some(lineage_id.as_str()),
                    }),
                },
            )
            .await
            .map_err(|e| format!("Target peer {} unreachable: {}", dst_machine, e.message))?
        };
        let have_shas: Vec<String> = dst_probe
            .get("existingShas")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let target_os = dst_probe
            .get("os")
            .and_then(|v| v.as_str())
            .unwrap_or("linux")
            .to_string();
        let target_agents: Vec<AgentRuntimeInfo> = dst_probe
            .get("installedAgents")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let target_cwd_preview = dst_probe
            .get("targetCwdPreview")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let (resolved_target_agent, cross_fallback_reason) = resolve_effective_handoff_agent(
            &view.agent,
            req.target_agent.as_deref(),
            &target_agents,
            req.cross_agent_fallback.unwrap_or(true),
        )
        .ok_or_else(|| {
            let explicit_req = req
                .target_agent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let requested_name = explicit_req.unwrap_or(&view.agent);
            if explicit_req.is_some_and(|t| t != view.agent) {
                format!(
                    "Target machine {} does not have a viable '{}' installation supporting startup handoff prompts (explicit harness selection does not fall back)",
                    dst_machine, requested_name
                )
            } else {
                format!(
                    "Target machine {} does not have a viable '{}' installation supporting startup handoff prompts, and cross-agent fallback is disabled",
                    dst_machine, requested_name
                )
            }
        })?;

        view.target_agent = resolved_target_agent.clone();
        if let Some(reason) = cross_fallback_reason.clone() {
            view.used_fallback = true;
            view.fallback_reason = Some(reason);
        }

        // 0d. Capture on Source A (freezes viewport cleanly!)
        let capture_payload = json!({
            "transferId": view.id,
            "tabId": req.tab_id,
            "srcMachine": src_machine,
            "dstMachine": dst_machine,
            "dstCwdPreview": target_cwd_preview,
            "targetOs": target_os,
            "targetAgent": resolved_target_agent,
            "mode": view.mode,
            "codeScope": req.code_scope.as_deref().unwrap_or("working_tree"),
            "cleanHandoff": req.clean_handoff,
            "includeGitignored": req.include_gitignored,
            "haveShas": have_shas,
            "transferView": view,
        });

        let capture_val = if is_src_local {
            self.handle_peer_capture(hub, capture_payload)
                .await
                .map_err(|e| e.message)?
        } else {
            hub.call_peer_domain_request(
                &src_machine,
                DomainRequest::HandoffPeerCapture {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(src_machine.clone()),
                    },
                    payload: capture_payload,
                },
            )
            .await
            .map_err(|e| e.message)?
        };
        let capture: LocalCaptureState = serde_json::from_value(capture_val)
            .map_err(|e| format!("decode capture state: {}", e))?;

        view.used_fallback = capture.agent_manifest.used_fallback;
        view.fallback_reason = capture.agent_manifest.fallback_reason.clone();
        view.method = if capture.agent_manifest.used_fallback {
            "handoff_md".into()
        } else {
            "native".into()
        };
        view.bytes_total =
            capture.bundle_bytes + capture.gitignored_bytes + capture.agent_tgz_bytes;
        view.stage_pct = 100;
        let bundle_note = if capture
            .git_manifest
            .as_ref()
            .is_some_and(|g| g.bundle_skipped)
        {
            "clean HEAD already present on target (0 B git transfer)".to_string()
        } else {
            format!(
                "git={}B, gitignored={}B, agent={}B (delta against {} existing SHAs)",
                capture.bundle_bytes,
                capture.gitignored_bytes,
                capture.agent_tgz_bytes,
                have_shas.len()
            )
        };
        push_log(view, "info", &format!("Captured snapshot: {}", bundle_note));
        let _ = hub.store.upsert_handoff_transfer(view);
        emit_transfer_event(hub, view).await;

        check_not_cancelled(rt)?;

        // ------------------------------------------------------------------
        // Stage 1: Transfer payloads -> Target B
        // ------------------------------------------------------------------
        view.stage_idx = 1;
        view.stage_pct = 5;
        view.updated_at_ms = now_ms();
        push_log(
            view,
            "info",
            &format!(
                "Stage 2/4: Transferring {} bytes to {}",
                view.bytes_total, dst_machine
            ),
        );
        let _ = hub.store.upsert_handoff_transfer(view);
        emit_transfer_event(hub, view).await;

        let artifacts: Vec<(&str, Option<&str>, &str, u64)> = vec![
            (
                "git.bundle",
                capture.bundle_path.as_deref(),
                &capture.bundle_sha256,
                capture.bundle_bytes,
            ),
            (
                "gitignored.tar.gz",
                capture.gitignored_path.as_deref(),
                &capture.gitignored_sha256,
                capture.gitignored_bytes,
            ),
            (
                "agent.tar.gz",
                capture.agent_tgz_path.as_deref(),
                &capture.agent_tgz_sha256,
                capture.agent_tgz_bytes,
            ),
        ];

        for (kind, path_opt, expected_sha, size_bytes) in artifacts {
            check_not_cancelled(rt)?;
            if size_bytes == 0 || expected_sha.is_empty() {
                continue;
            }
            let Some(src_path_str) = path_opt else {
                continue;
            };

            if is_dst_local && is_src_local {
                // impossible since src != dst, keep explicit
            }

            let dst_stage_path = if is_dst_local {
                // Running on Hub where destination is local -> pull chunks from remote Source if needed
                let dst_path = staged_artifact_path(&hub.paths.state_dir, &view.id, kind)?;
                if is_src_local {
                    fs::copy(src_path_str, &dst_path)
                        .map_err(|e| format!("copy {}: {}", kind, e))?;
                } else {
                    let tid_copy = view.id.clone();
                    pull_remote_artifact_to_local(
                        hub,
                        &src_machine,
                        &tid_copy,
                        kind,
                        size_bytes,
                        expected_sha,
                        &dst_path,
                        rt,
                        view,
                    )
                    .await?;
                }
                dst_path
            } else {
                // Target B is remote -> prepare stream token on B
                let prep = hub
                    .call_peer_domain_request(
                        &dst_machine,
                        DomainRequest::HandoffPeerPrepareStream {
                            target: TargetSpec {
                                target_core: None,
                                machine: Some(dst_machine.clone()),
                            },
                            transfer_id: view.id.clone(),
                            kind: kind.to_string(),
                            expected_sha256: expected_sha.to_string(),
                            total_bytes: size_bytes,
                        },
                    )
                    .await
                    .map_err(|e| {
                        format!("prepare stream {} on {}: {}", kind, dst_machine, e.message)
                    })?;
                let token = prep
                    .get("token")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing stream token".to_string())?
                    .to_string();

                let streamed_ok = if is_src_local {
                    if let Some((ssh_target, via, ssh_session)) =
                        hub.peer_transport_info(&dst_machine).await
                    {
                        match send_file_over_ssh_stream(
                            &ssh_target,
                            via,
                            ssh_session.as_deref(),
                            &token,
                            Path::new(src_path_str),
                        )
                        .await
                        {
                            Ok(()) => {
                                view.bytes_sent = view.bytes_sent.saturating_add(size_bytes);
                                push_log(
                                    view,
                                    "info",
                                    &format!(
                                        "Streamed {} via direct SSH pipe ({} B)",
                                        kind, size_bytes
                                    ),
                                );
                                true
                            }
                            Err(e) => {
                                push_log(
                                    view,
                                    "info",
                                    &format!("SSH pipe fallback to RPC chunks for {}: {}", kind, e),
                                );
                                false
                            }
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };

                if !streamed_ok {
                    // Read bytes locally or from remote Source B, and push via HandoffPeerStageChunk
                    let payload_bytes = if is_src_local {
                        tokio::fs::read(src_path_str)
                            .await
                            .map_err(|e| format!("read {}: {}", src_path_str, e))?
                    } else {
                        let tmp_dir = transfer_work_dir(&hub.paths.state_dir, &view.id);
                        let _ = fs::create_dir_all(&tmp_dir);
                        let tmp_file = tmp_dir.join(format!("relay_{}", kind));
                        let tid_copy = view.id.clone();
                        pull_remote_artifact_to_local(
                            hub,
                            &src_machine,
                            &tid_copy,
                            kind,
                            size_bytes,
                            expected_sha,
                            &tmp_file,
                            rt,
                            view,
                        )
                        .await?;
                        tokio::fs::read(&tmp_file)
                            .await
                            .inspect(|_| {
                                let _ = fs::remove_file(&tmp_file);
                            })
                            .map_err(|e| format!("read relay {}: {}", kind, e))?
                    };
                    send_bytes_via_stage_chunks(
                        hub,
                        &dst_machine,
                        &token,
                        &payload_bytes,
                        rt,
                        view,
                    )
                    .await?;
                }
                PathBuf::new()
            };
            let _ = dst_stage_path;
            view.stage_pct = (view.bytes_sent * 100)
                .checked_div(view.bytes_total)
                .map(|pct| pct.min(99) as u8)
                .unwrap_or(95);
            view.updated_at_ms = now_ms();
            let _ = hub.store.upsert_handoff_transfer(view);
            emit_transfer_event(hub, view).await;
        }
        view.stage_pct = 100;
        let _ = hub.store.upsert_handoff_transfer(view);
        emit_transfer_event(hub, view).await;

        check_not_cancelled(rt)?;

        // ------------------------------------------------------------------
        // Stage 2: Materialize on Target B (worktree + agent artifacts)
        // ------------------------------------------------------------------
        view.stage_idx = 2;
        view.stage_pct = 20;
        view.updated_at_ms = now_ms();
        push_log(
            view,
            "info",
            &format!(
                "Stage 3/4: Materializing repository & agent state on {}",
                dst_machine
            ),
        );
        let _ = hub.store.upsert_handoff_transfer(view);
        emit_transfer_event(hub, view).await;

        let mat_payload = json!({
            "srcMachine": src_machine,
            "srcTabId": req.tab_id,
            "lineageId": (!capture.lineage_id.is_empty()).then_some(capture.lineage_id.as_str()),
            "srcCwd": capture.src_cwd,
            "spaceName": capture.space_name,
            "spaceFolder": capture.space_folder,
            "branch": capture.branch,
            "gitManifest": capture.git_manifest,
            "agentManifest": capture.agent_manifest,
        });
        let mat_val = if is_dst_local {
            self.handle_peer_materialize(hub, view.id.clone(), mat_payload)
                .await
                .map_err(|e| e.message)?
        } else {
            hub.call_peer_domain_request(
                &dst_machine,
                DomainRequest::HandoffPeerMaterialize {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(dst_machine.clone()),
                    },
                    transfer_id: view.id.clone(),
                    payload: mat_payload,
                },
            )
            .await
            .map_err(|e| e.message)?
        };
        let mat_res: MaterializePeerResponse = serde_json::from_value(mat_val)
            .map_err(|e| format!("decode materialize response: {}", e))?;

        view.target_cwd = Some(mat_res.dest_cwd.clone());
        view.stage_pct = 100;
        push_log(
            view,
            "info",
            &format!(
                "Materialized at {} ({})",
                mat_res.dest_cwd,
                if view.used_fallback {
                    "Dual-Layer HANDOFF.md"
                } else {
                    "native resume"
                }
            ),
        );
        let _ = hub.store.upsert_handoff_transfer(view);
        emit_transfer_event(hub, view).await;

        // LAST CANCEL CHECK BEFORE COMMIT BOUNDARY!
        check_not_cancelled(rt)?;

        // ------------------------------------------------------------------
        // Stage 3: Verify & Cutover (Commit Boundary Locked!)
        // ------------------------------------------------------------------
        view.stage_idx = 3;
        view.stage_pct = 15;
        view.commit_locked = true;
        view.updated_at_ms = now_ms();
        push_log(
            view,
            "info",
            "Stage 4/4: Commit boundary locked — launching and verifying target session",
        );
        if let Err(e) = hub.store.upsert_handoff_transfer(view) {
            view.commit_locked = false;
            return Err(format!("persist commit boundary before activation: {}", e));
        }
        emit_transfer_event(hub, view).await;

        let banner_tone = if view.used_fallback {
            "info".to_string()
        } else {
            "done".to_string()
        };
        let lineage_for_dst = HandoffLineage {
            lineage_id: (!capture.lineage_id.is_empty()).then(|| capture.lineage_id.clone()),
            from_machine: src_machine.clone(),
            from_tab_id: req.tab_id.clone(),
            from_worktree: capture.src_cwd.clone(),
            to_machine: None,
            to_core_id: None,
            to_tab_id: None,
            method: view.method.clone(),
            moved_at_ms: now_ms(),
        };
        let banner_for_dst = HandoffBanner {
            tone: banner_tone,
            method: view.method.clone(),
            from_machine: src_machine.clone(),
            from_core_id: machine_core_id(hub, &src_machine).await,
            to_machine: dst_machine.clone(),
            fallback_reason: view.fallback_reason.clone(),
            dismissed: false,
        };

        let activate_payload = json!({
            "destCwd": mat_res.dest_cwd,
            "isGit": mat_res.is_git,
            "launchArgv": mat_res.launch_argv,
            "agent": view.target_agent,
            "transcriptId": mat_res.new_transcript_id.clone().unwrap_or_else(|| capture.transcript_id.clone()),
            "transcriptFile": mat_res.handoff_md_path.clone(),
            "title": capture.title,
            "spaceName": capture.space_name,
            "spaceFolder": mat_res.space_folder,
            "branch": capture.branch,
            "trackedPrs": capture.tracked_prs,
            "prCacheRecords": capture.pr_cache_records,
            "handoffLineage": lineage_for_dst,
            "handoffBanner": banner_for_dst,
        });

        let act_call_res = if is_dst_local {
            self.handle_peer_activate(hub, view.id.clone(), activate_payload)
                .await
                .map_err(|e| e.message)
        } else {
            hub.call_peer_domain_request(
                &dst_machine,
                DomainRequest::HandoffPeerActivate {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(dst_machine.clone()),
                    },
                    transfer_id: view.id.clone(),
                    payload: activate_payload,
                },
            )
            .await
            .map_err(|e| e.message)
        };
        let act_val = match act_call_res {
            Ok(v) => v,
            Err(act_err) => {
                // F6: Reconcile target activation status in case response was lost in transit
                let status_res = if is_dst_local {
                    self.handle_peer_activate(hub, view.id.clone(), json!({ "action": "status" }))
                        .await
                        .ok()
                } else {
                    hub.call_peer_domain_request(
                        &dst_machine,
                        DomainRequest::HandoffPeerActivate {
                            target: TargetSpec {
                                target_core: None,
                                machine: Some(dst_machine.clone()),
                            },
                            transfer_id: view.id.clone(),
                            payload: json!({ "action": "status" }),
                        },
                    )
                    .await
                    .ok()
                };
                if let Some(st) = status_res {
                    if st.get("activated").and_then(|v| v.as_bool()) == Some(true)
                        && st
                            .get("targetTabId")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| !s.is_empty())
                    {
                        push_log(
                            view,
                            "info",
                            "Reconciled already-live target session after lost activation reply",
                        );
                        st
                    } else {
                        return Err(act_err);
                    }
                } else {
                    return Err(act_err);
                }
            }
        };
        let target_tab_id = act_val
            .get("targetTabId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Target activate did not return targetTabId".to_string())?
            .to_string();
        let target_space_id = act_val
            .get("targetSpaceId")
            .and_then(|v| v.as_str())
            .map(str::to_string);

        view.target_tab_id = Some(target_tab_id.clone());
        view.target_space_id = target_space_id.clone();
        view.stage_pct = 80;
        push_log(
            view,
            "info",
            &format!(
                "Target session verified live ({} on {})",
                target_tab_id, dst_machine
            ),
        );
        // F7: Persist pending source finalization AND coordinator transfer state BEFORE acking Target B
        let source_disp = req
            .source_disposition
            .as_deref()
            .unwrap_or("settle_unload")
            .to_string();
        let finalize_payload = json!({
            "tabId": req.tab_id,
            "lineageId": (!capture.lineage_id.is_empty()).then_some(capture.lineage_id.as_str()),
            "targetMachine": dst_machine,
            "targetCoreId": machine_core_id(hub, &dst_machine).await,
            "targetTabId": target_tab_id,
            "sourceDisposition": source_disp,
            "method": view.method,
            "agent": capture.agent,
            "transcriptFile": capture.transcript_file,
            "transcriptId": capture.transcript_id,
        });
        let pending_rec = PendingSourceFinalizeRecord {
            transfer_id: view.id.clone(),
            src_machine: src_machine.clone(),
            dst_machine: dst_machine.clone(),
            payload: finalize_payload.clone(),
        };
        let hub_work_dir = transfer_work_dir(&hub.paths.state_dir, &view.id);
        let pending_path = hub_work_dir.join("pending_source_finalize.json");
        let pending_val = serde_json::to_value(&pending_rec)
            .map_err(|e| format!("serialize pending_source_finalize value: {}", e))?;
        // F7/F8: Persist target_tab_id AND pending_source_finalize atomically in one DB transaction BEFORE acking Target B
        view.pending_source_finalize = Some(pending_val);
        hub.store.upsert_handoff_transfer(view).map_err(|e| {
            view.target_tab_id = None;
            view.target_space_id = None;
            view.pending_source_finalize = None;
            format!(
                "persist handoff target_tab_id & pending_source_finalize: {}",
                e
            )
        })?;
        // Best-effort mirror on disk (DB already holds atomic recovery state)
        if fs::create_dir_all(&hub_work_dir).is_ok()
            && let Ok(pending_bytes) = serde_json::to_vec_pretty(&pending_rec)
        {
            let _ = write_atomic_private(&pending_path, &pending_bytes);
        }
        emit_transfer_event(hub, view).await;

        // Coordinator has durably persisted target_tab_id & pending_source_finalize; now ack Target B
        if is_dst_local {
            let _ = self
                .handle_peer_activate(hub, view.id.clone(), json!({ "action": "ack" }))
                .await;
        } else {
            let _ = hub
                .call_peer_domain_request(
                    &dst_machine,
                    DomainRequest::HandoffPeerActivate {
                        target: TargetSpec {
                            target_core: None,
                            machine: Some(dst_machine.clone()),
                        },
                        transfer_id: view.id.clone(),
                        payload: json!({ "action": "ack" }),
                    },
                )
                .await;
        }

        let finalize_res = if is_src_local {
            self.handle_peer_finalize_source(hub, view.id.clone(), finalize_payload)
                .await
                .map(|_| ())
                .map_err(|e| e.message)
        } else {
            hub.call_peer_domain_request(
                &src_machine,
                DomainRequest::HandoffPeerFinalizeSource {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(src_machine.clone()),
                    },
                    transfer_id: view.id.clone(),
                    payload: finalize_payload,
                },
            )
            .await
            .map(|_| ())
            .map_err(|e| e.message)
        };

        // Clean Hub staging & relay artifacts if any (pending_source_finalize.json preserved on error)
        cleanup_staged_transfer_dir(&hub.paths.state_dir, &view.id);
        cleanup_relay_artifacts(&hub.paths.state_dir, &view.id);

        if let Err(fin_err) = finalize_res {
            view.status = "failed".into();
            view.stage_idx = 3;
            view.stage_pct = 90;
            view.commit_locked = true;
            let reason = format!(
                "Target live ({} on {}), source finalization pending: {} — Retry to finalize source",
                target_tab_id, dst_machine, fin_err
            );
            view.fail_reason = Some(reason.clone());
            view.updated_at_ms = now_ms();
            push_log(view, "error", &reason);
            let _ = hub.store.upsert_handoff_transfer(view);
            emit_transfer_event(hub, view).await;
            spawn_source_finalize_recovery(Arc::clone(hub), view.id.clone());
            return Ok(());
        }

        let mut completed = view.clone();
        completed.status = "completed".into();
        completed.stage_idx = 4;
        completed.stage_pct = 100;
        completed.fail_reason = None;
        completed.pending_source_finalize = None;
        completed.updated_at_ms = now_ms();
        push_log(
            &mut completed,
            "info",
            &format!("Handoff complete -> {} ({})", dst_machine, view.method),
        );
        hub.store
            .upsert_handoff_transfer(&completed)
            .map_err(|e| format!("persist completed handoff transfer: {}", e))?;
        *view = completed;
        if pending_path.is_file() {
            let _ = fs::remove_file(&pending_path);
        }
        emit_transfer_event(hub, view).await;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Peer / Local Role Handlers
    // ------------------------------------------------------------------

    pub async fn handle_peer_probe(&self, hub: &Arc<Hub>, payload: Value) -> Result<Value, RpcErr> {
        // Optional Source inspection branch (for B -> A / B -> C)
        if let Some(tab_id) = payload
            .get("tabId")
            .or_else(|| payload.get("tab_id"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            let inc_gi = payload
                .get("includeGitignored")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            return self.collect_local_source_summary(hub, tab_id, inc_gi).await;
        }

        // Target probe branch
        let repo_identity = payload.get("repoIdentity").and_then(|v| v.as_str());
        let branch = payload.get("branch").and_then(|v| v.as_str());
        let src_cwd = payload.get("srcCwd").and_then(|v| v.as_str()).unwrap_or("");
        let lineage_id = payload.get("lineageId").and_then(|v| v.as_str());
        let cand_shas: Vec<String> = payload
            .get("candidateShas")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        Ok(self
            .collect_local_target_probe(hub, repo_identity, branch, src_cwd, &cand_shas, lineage_id)
            .await)
    }

    pub async fn handle_peer_capture(
        &self,
        hub: &Arc<Hub>,
        payload: Value,
    ) -> Result<Value, RpcErr> {
        if payload.get("action").and_then(|v| v.as_str()) == Some("read_chunk") {
            let transfer_id = payload
                .get("transferId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| RpcErr::invalid_params("transferId required"))?;
            let kind = payload
                .get("kind")
                .and_then(|v| v.as_str())
                .ok_or_else(|| RpcErr::invalid_params("kind required"))?;
            let offset = payload.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let len = payload
                .get("len")
                .and_then(|v| v.as_u64())
                .unwrap_or(STREAM_CHUNK_SIZE as u64) as usize;
            let work_dir = transfer_work_dir(&hub.paths.state_dir, transfer_id);
            let artifact_path = work_dir.join(format!("capture_{}", sanitize_filename(kind)));
            let bytes = fs::read(&artifact_path).map_err(|e| {
                RpcErr::internal_error(format!("read capture {}: {}", artifact_path.display(), e))
            })?;
            let end = (offset.saturating_add(len)).min(bytes.len());
            let slice = if offset < bytes.len() {
                &bytes[offset..end]
            } else {
                &[]
            };
            return Ok(json!({
                "dataHex": hex_encode(slice),
                "totalBytes": bytes.len(),
                "isLast": end >= bytes.len(),
            }));
        }

        let transfer_id = payload
            .get("transferId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RpcErr::invalid_params("transferId required"))?
            .to_string();
        let tab_id = payload
            .get("tabId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RpcErr::invalid_params("tabId required"))?
            .to_string();
        let src_machine = payload
            .get("srcMachine")
            .and_then(|v| v.as_str())
            .unwrap_or("local")
            .to_string();
        let dst_machine = payload
            .get("dstMachine")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let dst_cwd_preview = payload
            .get("dstCwdPreview")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let target_os = payload
            .get("targetOs")
            .and_then(|v| v.as_str())
            .unwrap_or("linux")
            .to_string();
        let target_agent = payload
            .get("targetAgent")
            .and_then(|v| v.as_str())
            .unwrap_or("claude")
            .to_string();
        let mode = payload
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("auto")
            .to_string();
        let code_scope = payload
            .get("codeScope")
            .and_then(|v| v.as_str())
            .unwrap_or("working_tree")
            .to_string();
        let clean_handoff = payload
            .get("cleanHandoff")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let include_gitignored: Vec<String> = payload
            .get("includeGitignored")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let have_shas: Vec<String> = payload
            .get("haveShas")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let transfer_view: Option<HandoffTransferView> = payload
            .get("transferView")
            .and_then(|v| serde_json::from_value(v.clone()).ok());

        let guard = hub.tab_locks.lock(&tab_id).await;
        let core_snap = hub.core_client.snapshot().await;
        let sess = hub
            .store
            .get_session(&tab_id)
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
            .map(|(agg, _)| agg);

        let tab_panes: Vec<_> = core_snap
            .panes
            .iter()
            .filter(|p| normalize_tab_id(&p.tab) == normalize_tab_id(&tab_id))
            .collect();
        let live_terminal_ids: Vec<String> = tab_panes
            .iter()
            .filter_map(|p| p.terminal.clone())
            .collect();
        let lead_pane = tab_panes
            .iter()
            .find(|p| p.terminal.is_some())
            .or_else(|| tab_panes.first())
            .copied();
        let lead_term = lead_pane
            .and_then(|p| p.terminal.as_deref())
            .and_then(|addr| core_snap.terminals.get(addr));
        let lead_pane_id = lead_pane.map(|p| p.pane.clone());

        let space_info = lead_pane
            .and_then(|p| core_snap.spaces.iter().find(|s| s.id == p.space))
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| core_snap.spaces.iter().find(|sp| sp.id == s.space_id()))
            });

        let src_cwd = lead_term
            .map(|t| t.cwd.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.cwd.as_str())
            })
            .filter(|s| !s.is_empty())
            .or_else(|| space_info.map(|s| s.folder.as_str()))
            .unwrap_or("")
            .to_string();
        if src_cwd.is_empty() {
            return Err(RpcErr::invalid_params("Session has no working directory"));
        }

        let agent = lead_term
            .map(|t| detect_terminal_agent_kind(t, lead_pane))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.agent.clone())
            })
            .unwrap_or_else(|| "shell".to_string());
        let mut transcript_id = lead_term
            .and_then(|t| t.labels.get("keep.session_id").cloned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.transcript_id.clone())
            })
            .unwrap_or_default();
        let mut transcript_file = lead_term
            .and_then(|t| t.labels.get("keep.transcript").cloned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.transcript_file.clone())
            })
            .unwrap_or_default();
        if (transcript_file.is_empty() || !Path::new(&transcript_file).is_file())
            && let Some((disc_id, disc_file)) =
                fallback_discover_transcript(&agent, &src_cwd, &transcript_id)
        {
            if transcript_id.is_empty() {
                transcript_id = disc_id;
            }
            transcript_file = disc_file;
        }
        let title = sess
            .as_ref()
            .map(|s| s.title().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                space_info.and_then(|sp| {
                    sp.tabs
                        .iter()
                        .find(|t| normalize_tab_id(&t.id) == normalize_tab_id(&tab_id))
                        .map(|t| t.name.clone())
                })
            })
            .unwrap_or_else(|| tab_id.clone());
        let branch = lead_pane
            .and_then(|p| p.branch.clone())
            .or_else(|| git_stdout(Path::new(&src_cwd), &["branch", "--show-current"]))
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .and_then(|sn| sn.branch.clone())
            });

        let mut raw_scroll = String::new();
        if let Some(addr) = lead_term.map(|t| t.address.as_str()) {
            raw_scroll = hub
                .core_client
                .read_terminal(addr, 240)
                .await
                .unwrap_or_default();
        }
        let scrollback_lines: Vec<String> = raw_scroll.lines().map(str::to_string).collect();
        let preview_lines = sess
            .as_ref()
            .and_then(|s| s.snapshot())
            .map(|sn| sn.preview_lines.clone())
            .unwrap_or_else(|| sanitize_preview_lines(&raw_scroll, DORMANT_PREVIEW_LINE_CAP));

        let snapshot_for_dormant = SessionSnapshot {
            tab_id: tab_id.clone(),
            agent: agent.clone(),
            machine: Some(src_machine.clone()),
            transcript_id: transcript_id.clone(),
            pending_transcript_id: None,
            transcript_file: transcript_file.clone(),
            transcript_file_exists: !transcript_file.is_empty()
                && Path::new(&transcript_file).exists(),
            cwd: src_cwd.clone(),
            branch: branch.clone(),
            is_scratch: sess
                .as_ref()
                .and_then(|s| s.snapshot())
                .is_some_and(|sn| sn.is_scratch),
            title: title.clone(),
            preview_lines: preview_lines.clone(),
            captured_at: now_ms(),
            secondary_panes: Vec::new(),
            pane_layout: None,
        };

        let lineage_id = resolve_source_lineage_id(hub, sess.as_ref(), &tab_id).await;

        // Prepare transfer staging dir BEFORE mutating Source A doc so rollback always has prev_doc_root
        let work_dir = transfer_work_dir(&hub.paths.state_dir, &transfer_id);
        fs::create_dir_all(&work_dir)
            .map_err(|e| RpcErr::internal_error(format!("mkdir {}: {}", work_dir.display(), e)))?;
        let mut early_state = LocalCaptureState {
            transfer_id: transfer_id.clone(),
            tab_id: tab_id.clone(),
            lineage_id: lineage_id.clone(),
            space_id: space_info.map(|s| s.id.clone()).unwrap_or_default(),
            prev_doc_root: None,
            live_terminal_ids: live_terminal_ids.clone(),
            git_manifest: None,
            agent_manifest: AgentCaptureManifest::default(),
            bundle_path: None,
            bundle_sha256: String::new(),
            bundle_bytes: 0,
            gitignored_path: None,
            gitignored_sha256: String::new(),
            gitignored_bytes: 0,
            agent_tgz_path: None,
            agent_tgz_sha256: String::new(),
            agent_tgz_bytes: 0,
            transcript_id: transcript_id.clone(),
            transcript_file: transcript_file.clone(),
            agent: agent.clone(),
            title: title.clone(),
            branch: branch.clone(),
            src_cwd: src_cwd.clone(),
            space_name: space_info
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Workspace".into()),
            space_folder: space_info.map(|s| s.folder.clone()).unwrap_or_default(),
            tracked_prs: Vec::new(),
            pr_cache_records: Vec::new(),
            snapshot: Some(snapshot_for_dormant.clone()),
        };

        // F3: Persist & verify source_capture.json strictly BEFORE mutating herdr-app doc!
        let mut prev_doc_root: Option<Value> = None;
        let tid_bare = normalize_tab_id(&tab_id);
        if core_snap.connected && core_snap.doc_loaded {
            let pre_doc = hub
                .core_client
                .doc_get_raw("herdr-app")
                .await
                .map_err(|e| {
                    RpcErr::internal_error(format!("read herdr-app doc before swap: {}", e))
                })?;
            let pre_root = pre_doc.as_ref().and_then(|(val, _)| {
                val.get("spaces")
                    .and_then(|v| v.as_array())
                    .and_then(|spaces| {
                        spaces.iter().find_map(|sp| {
                            sp.get("tabs").and_then(|v| v.as_array()).and_then(|tabs| {
                                tabs.iter()
                                    .find(|tb| {
                                        tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                            s == tab_id || normalize_tab_id(s) == tid_bare
                                        })
                                    })
                                    .and_then(|tb| tb.get("root").cloned())
                            })
                        })
                    })
            });
            early_state.prev_doc_root = pre_root.clone();
            let cap_path = work_dir.join("source_capture.json");
            let pre_bytes = serde_json::to_vec_pretty(&early_state).map_err(|e| {
                RpcErr::internal_error(format!("serialize early source_capture: {}", e))
            })?;
            write_atomic_private(&cap_path, &pre_bytes).map_err(|e| {
                RpcErr::internal_error(format!("persist source_capture.json before swap: {}", e))
            })?;
            let mut last_persisted_root = pre_root;

            let snap_json = serde_json::to_value(&snapshot_for_dormant).unwrap_or(json!({}));
            let tv_json = transfer_view
                .as_ref()
                .and_then(|v| serde_json::to_value(v).ok())
                .unwrap_or(json!({ "id": transfer_id, "status": "running", "stageIdx": 0 }));
            hub.core_client
                .update_herdr_app_doc_detailed(|existed, val| {
                    if !existed {
                        return Ok(((), false));
                    }
                    let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) else {
                        return Ok(((), false));
                    };
                    for sp in spaces.iter_mut() {
                        let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) else {
                            continue;
                        };
                        for tb in tabs.iter_mut() {
                            let matched = tb
                                .get("id")
                                .and_then(|v| v.as_str())
                                .is_some_and(|s| s == tab_id || normalize_tab_id(s) == tid_bare);
                            if matched {
                                let cas_root = tb.get("root").cloned();
                                if cas_root != last_persisted_root {
                                    let mut refreshed = early_state.clone();
                                    refreshed.prev_doc_root = cas_root.clone();
                                    let b = serde_json::to_vec_pretty(&refreshed)
                                        .map_err(|e| format!("serialize source_capture: {}", e))?;
                                    write_atomic_private(&cap_path, &b)
                                        .map_err(|e| format!("write source_capture.json: {}", e))?;
                                    last_persisted_root = cas_root.clone();
                                }
                                prev_doc_root = cas_root;
                                let mut dormant_root = build_keep_dormant_root(
                                    &tab_id,
                                    snap_json.clone(),
                                    prev_doc_root.as_ref(),
                                    lead_pane_id.as_deref(),
                                );
                                // Attach `props.handoff` so keep-dormant renders Approach 1 Frozen Viewport
                                if let Some(props) = dormant_root
                                    .pointer_mut("/children/0/content/props")
                                    .and_then(|v| v.as_object_mut())
                                {
                                    props.insert("handoff".into(), tv_json.clone());
                                }
                                tb["root"] = dormant_root;
                                return Ok(((), true));
                            }
                        }
                    }
                    Ok(((), false))
                })
                .await
                .map_err(|e| RpcErr::internal_error(format!("swap source dormant doc: {}", e)))?;
        }
        drop(guard);

        // Capture git bundle & selected gitignored files (ZERO mutation to Source A repo!)

        let src_cwd_path = PathBuf::from(&src_cwd);
        let git_root = detect_git_root(&src_cwd_path);
        let git_info_proj = git_root.as_ref().and_then(|r| {
            hub.store.list_git_cache().ok().and_then(|m| {
                let canon = canonicalize_path_or_self(r).to_string_lossy().into_owned();
                m.values()
                    .find(|gi| gi.root == canon || gi.root == src_cwd)
                    .and_then(|gi| gi.repo_identity.clone())
            })
        });

        let mut git_manifest: Option<GitCaptureManifest> = None;
        let mut bundle_path_str: Option<String> = None;
        let mut bundle_sha256 = String::new();
        let mut bundle_bytes = 0u64;
        let mut gitignored_path_str: Option<String> = None;
        let mut gitignored_sha256 = String::new();
        let mut gitignored_bytes = 0u64;

        if let Some(ref root) = git_root {
            let bundle_out = work_dir.join("capture_git.bundle");
            let gm = capture_git_bundle_zero_mutation(
                root,
                &transfer_id,
                &code_scope,
                branch.clone(),
                git_info_proj.clone(),
                &have_shas,
                &bundle_out,
            )
            .map_err(RpcErr::internal_error)?;
            if !gm.bundle_skipped && bundle_out.is_file() {
                bundle_sha256 = gm.bundle_sha256.clone().unwrap_or_default();
                bundle_bytes = gm.bundle_bytes;
                bundle_path_str = Some(bundle_out.to_string_lossy().into_owned());
            }
            git_manifest = Some(gm);

            if !include_gitignored.is_empty() {
                let gi_out = work_dir.join("capture_gitignored.tar.gz");
                if let Some((sz, sha)) =
                    pack_selected_gitignored(root, &include_gitignored, &gi_out)
                        .map_err(RpcErr::internal_error)?
                {
                    gitignored_bytes = sz;
                    gitignored_sha256 = sha;
                    gitignored_path_str = Some(gi_out.to_string_lossy().into_owned());
                }
            }
        }

        let agent_tgz_out = work_dir.join("capture_agent.tar.gz");
        let agent_manifest = capture_agent_state(
            &agent,
            &target_agent,
            &transcript_id,
            &transcript_file,
            &mode,
            clean_handoff,
            &current_os_name(),
            &target_os,
            false,
            &src_machine,
            &dst_machine,
            &src_cwd,
            &dst_cwd_preview,
            branch.as_deref(),
            &title,
            &preview_lines,
            &scrollback_lines,
            &transfer_id,
            &agent_tgz_out,
        )
        .map_err(RpcErr::internal_error)?;
        let (agent_tgz_path, agent_tgz_sha256, agent_tgz_bytes) =
            if !agent_manifest.used_fallback && agent_manifest.archive_bytes > 0 {
                (
                    Some(agent_tgz_out.to_string_lossy().into_owned()),
                    agent_manifest.archive_sha256.clone().unwrap_or_default(),
                    agent_manifest.archive_bytes,
                )
            } else {
                (None, String::new(), 0)
            };

        let tracked_prs: Vec<PendingPrRow> = hub
            .store
            .list_pending_prs()
            .unwrap_or_default()
            .into_iter()
            .filter(|r| normalize_tab_id(&r.tab_id) == tid_bare)
            .collect();
        let pr_cache_records: Vec<PrInfoRecord> = hub
            .store
            .list_pr_cache()
            .unwrap_or_default()
            .into_values()
            .filter(|pr| branch.as_deref() == Some(pr.branch.as_str()))
            .collect();

        let state = LocalCaptureState {
            transfer_id: transfer_id.clone(),
            tab_id: tab_id.clone(),
            lineage_id,
            space_id: space_info.map(|s| s.id.clone()).unwrap_or_default(),
            prev_doc_root,
            live_terminal_ids,
            git_manifest,
            agent_manifest,
            bundle_path: bundle_path_str,
            bundle_sha256,
            bundle_bytes,
            gitignored_path: gitignored_path_str,
            gitignored_sha256,
            gitignored_bytes,
            agent_tgz_path,
            agent_tgz_sha256,
            agent_tgz_bytes,
            transcript_id,
            transcript_file,
            agent,
            title,
            branch,
            src_cwd,
            space_name: space_info
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Workspace".into()),
            space_folder: space_info.map(|s| s.folder.clone()).unwrap_or_default(),
            tracked_prs,
            pr_cache_records,
            snapshot: Some(snapshot_for_dormant),
        };
        let full_bytes = serde_json::to_vec_pretty(&state)
            .map_err(|e| RpcErr::internal_error(format!("serialize capture state: {}", e)))?;
        write_atomic_private(&work_dir.join("source_capture.json"), &full_bytes)
            .map_err(|e| RpcErr::internal_error(format!("persist source_capture.json: {}", e)))?;
        serde_json::to_value(state)
            .map_err(|e| RpcErr::internal_error(format!("serialize capture state: {}", e)))
    }

    pub async fn handle_peer_prepare_stream(
        &self,
        hub: &Arc<Hub>,
        transfer_id: String,
        kind: String,
        expected_sha256: String,
        total_bytes: u64,
    ) -> Result<Value, RpcErr> {
        let rec = prepare_stream_token(
            &hub.paths.state_dir,
            &transfer_id,
            &kind,
            &expected_sha256,
            total_bytes,
        )
        .map_err(RpcErr::internal_error)?;
        Ok(json!({ "token": rec.token, "stagedPath": rec.staged_path }))
    }

    pub async fn handle_peer_stage_chunk(
        &self,
        hub: &Arc<Hub>,
        token: String,
        offset: u64,
        data_hex: String,
        is_last: bool,
    ) -> Result<Value, RpcErr> {
        let (written, completed) =
            append_stream_chunk(&hub.paths.state_dir, &token, offset, &data_hex, is_last)
                .map_err(RpcErr::internal_error)?;
        Ok(json!({ "written": written, "completed": completed }))
    }

    pub async fn handle_peer_materialize(
        &self,
        hub: &Arc<Hub>,
        transfer_id: String,
        payload: Value,
    ) -> Result<Value, RpcErr> {
        let src_machine = payload
            .get("srcMachine")
            .and_then(|v| v.as_str())
            .unwrap_or("source");
        let src_cwd = payload.get("srcCwd").and_then(|v| v.as_str()).unwrap_or("");
        let space_name = payload
            .get("spaceName")
            .and_then(|v| v.as_str())
            .unwrap_or("Workspace");
        let space_folder = payload
            .get("spaceFolder")
            .and_then(|v| v.as_str())
            .unwrap_or(src_cwd);
        let branch = payload.get("branch").and_then(|v| v.as_str());
        let lineage_id = payload.get("lineageId").and_then(|v| v.as_str());
        let git_manifest: Option<GitCaptureManifest> = payload
            .get("gitManifest")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let agent_manifest: AgentCaptureManifest = payload
            .get("agentManifest")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .ok_or_else(|| RpcErr::invalid_params("missing agentManifest"))?;

        let mut rb = TargetRollbackRecord {
            transfer_id: transfer_id.clone(),
            ..Default::default()
        };

        let bundle_staged = staged_artifact_path(&hub.paths.state_dir, &transfer_id, "git.bundle")
            .ok()
            .filter(|p| p.is_file());
        let gitignored_staged =
            staged_artifact_path(&hub.paths.state_dir, &transfer_id, "gitignored.tar.gz")
                .ok()
                .filter(|p| p.is_file());
        let agent_staged = staged_artifact_path(&hub.paths.state_dir, &transfer_id, "agent.tar.gz")
            .ok()
            .filter(|p| p.is_file());

        let (dest_cwd, final_space_folder, is_git) = if let Some(ref gm) = git_manifest {
            let repo_id = gm.repo_identity.as_deref();
            let target_repo = self
                .find_local_repo_for_identity(hub, repo_id)
                .unwrap_or_else(|| default_target_repo_path(hub, space_name, space_folder));
            let repo_was_existing = target_repo.join(".git").exists();
            let repo_dir_existed_before = target_repo.exists();
            if !repo_was_existing {
                fs::create_dir_all(&target_repo).map_err(|e| {
                    RpcErr::internal_error(format!("mkdir {}: {}", target_repo.display(), e))
                })?;
                if !repo_dir_existed_before {
                    rb.created_repo_dir = Some(target_repo.to_string_lossy().into_owned());
                    if let Err(rb_err) =
                        save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb)
                    {
                        let _ = fs::remove_dir_all(&target_repo);
                        return Err(RpcErr::internal_error(rb_err));
                    }
                }
                git_bundle::init_empty_repo(&target_repo).map_err(RpcErr::internal_error)?;
            }
            let src_base = Path::new(&gm.src_cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("worktree");
            let preferred_wt = target_repo
                .parent()
                .unwrap_or(target_repo.as_path())
                .join(".herdr-worktrees")
                .join(format!(
                    "{}-{}",
                    src_base,
                    &transfer_id[5..11.min(transfer_id.len())]
                ));

            // Reuse existing clean handoff-owned worktree on Target B when matching this handoff lineage and not in active use (F2)
            let active_cwds = collect_active_worktree_cwds(hub).await;
            let reuse_clean = find_clean_reusable_worktree(
                &active_cwds,
                &target_repo,
                branch,
                repo_id,
                lineage_id,
            );
            if let Some(ref rw) = reuse_clean {
                let prev_ref = git_stdout(rw, &["symbolic-ref", "--quiet", "--short", "HEAD"])
                    .or_else(|| git_stdout(rw, &["rev-parse", "--verify", "HEAD"]));
                rb.reused_worktree = Some(rw.to_string_lossy().into_owned());
                rb.reused_prev_ref = prev_ref;
                save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb)
                    .map_err(RpcErr::internal_error)?;
            }
            let existed_before = reuse_clean.is_some()
                || (!target_repo.join(".git").exists() && preferred_wt.exists());
            let final_wt = restore_git_bundle_on_target(
                &target_repo,
                &preferred_wt,
                reuse_clean.as_deref(),
                gm,
                bundle_staged.as_deref(),
                gitignored_staged.as_deref(),
                src_machine,
            )
            .map_err(RpcErr::internal_error)?;

            if !existed_before && final_wt != target_repo {
                rb.created_worktree = Some(final_wt.to_string_lossy().into_owned());
                rb.main_repo = Some(target_repo.to_string_lossy().into_owned());
                if let Err(rb_err) = save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb) {
                    let _ = git_bundle::remove_worktree_safe(&target_repo, &final_wt);
                    return Err(RpcErr::internal_error(rb_err));
                }
            }
            if final_wt != target_repo {
                mark_handoff_managed_worktree(&final_wt, &transfer_id, repo_id, lineage_id)
                    .map_err(RpcErr::internal_error)?;
            }
            let sf = target_repo.to_string_lossy().into_owned();
            (final_wt, sf, true)
        } else {
            let dir = default_target_non_git_path(hub, space_name, src_cwd);
            let dir_existed = dir.exists();
            fs::create_dir_all(&dir)
                .map_err(|e| RpcErr::internal_error(format!("mkdir {}: {}", dir.display(), e)))?;
            if !dir_existed {
                rb.created_repo_dir = Some(dir.to_string_lossy().into_owned());
                if let Err(rb_err) = save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb) {
                    let _ = fs::remove_dir_all(&dir);
                    return Err(RpcErr::internal_error(rb_err));
                }
            }
            let ds = dir.to_string_lossy().into_owned();
            (dir, ds, false)
        };

        let handoff_dir = dest_cwd.join(".herdr-handoff").join(&transfer_id);
        rb.handoff_dir = Some(handoff_dir.to_string_lossy().into_owned());
        save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb)
            .map_err(RpcErr::internal_error)?;

        let mat: AgentMaterializeResult = materialize_agent_on_target(
            &transfer_id,
            &dest_cwd,
            is_git,
            &hub.paths.app_home,
            agent_staged.as_deref(),
            &agent_manifest,
        )
        .map_err(RpcErr::internal_error)?;

        save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb)
            .map_err(RpcErr::internal_error)?;

        serde_json::to_value(MaterializePeerResponse {
            dest_cwd: dest_cwd.to_string_lossy().into_owned(),
            space_folder: final_space_folder,
            is_git,
            launch_argv: mat.launch_argv,
            used_fallback: mat.used_fallback,
            fallback_reason: mat.fallback_reason,
            handoff_md_path: mat.handoff_md_path,
            new_transcript_id: Some(mat.transcript_id).filter(|s| !s.is_empty()),
        })
        .map_err(|e| RpcErr::internal_error(e.to_string()))
    }

    pub async fn handle_peer_activate(
        &self,
        hub: &Arc<Hub>,
        transfer_id: String,
        payload: Value,
    ) -> Result<Value, RpcErr> {
        let work_dir = transfer_work_dir(&hub.paths.state_dir, &transfer_id);
        let act_res_path = work_dir.join("activation_result.json");
        match payload.get("action").and_then(|v| v.as_str()) {
            Some("status") => {
                if let Ok(bytes) = fs::read(&act_res_path)
                    && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                    && val.get("activated").and_then(|v| v.as_bool()) == Some(true)
                {
                    return Ok(val);
                }
                return Ok(json!({ "activated": false }));
            }
            Some("ack") => {
                let _ = fs::remove_file(work_dir.join("rollback.json"));
                let _ = fs::remove_file(&act_res_path);
                cleanup_staged_transfer_dir(&hub.paths.state_dir, &transfer_id);
                return Ok(json!({ "ok": true }));
            }
            _ => {}
        }

        // Idempotent activation: if already activated for this transfer, return saved result
        if let Ok(bytes) = fs::read(&act_res_path)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && val.get("activated").and_then(|v| v.as_bool()) == Some(true)
        {
            return Ok(val);
        }

        let dest_cwd = payload
            .get("destCwd")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RpcErr::invalid_params("destCwd required"))?
            .to_string();
        let launch_argv: Vec<String> = payload
            .get("launchArgv")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let agent = payload
            .get("agent")
            .and_then(|v| v.as_str())
            .unwrap_or("shell")
            .to_string();
        let transcript_id = payload
            .get("transcriptId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let transcript_file = payload
            .get("transcriptFile")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let title = payload
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Moved Session")
            .to_string();
        let space_name = payload
            .get("spaceName")
            .and_then(|v| v.as_str())
            .unwrap_or("Workspace")
            .to_string();
        let space_folder = payload
            .get("spaceFolder")
            .and_then(|v| v.as_str())
            .unwrap_or(&dest_cwd)
            .to_string();
        let branch = payload
            .get("branch")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let tracked_prs: Vec<PendingPrRow> = payload
            .get("trackedPrs")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let pr_cache_records: Vec<PrInfoRecord> = payload
            .get("prCacheRecords")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let handoff_lineage: Option<HandoffLineage> = payload
            .get("handoffLineage")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let mut handoff_banner: Option<HandoffBanner> = payload
            .get("handoffBanner")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        if let Some(banner) = &mut handoff_banner {
            banner.from_machine =
                own_machine_name(hub, banner.from_core_id.as_deref(), &banner.from_machine).await;
        }

        let target_tab_id = random_hex_id("tb");
        let new_space_id = random_hex_id("sp");

        // Acquire target tab lock BEFORE spawning or exposing the attachment so periodic reconciler
        // never races ahead of handoff session persistence.
        let guard = hub.tab_locks.lock(&target_tab_id).await;

        // Spawn WITHOUT pre-attach herdr.space/herdr.tab labels (matching resume F-11) so herdr-app
        // does not auto-adopt the terminal during the pre-CAS crash check window.
        let (term_addr, spawn_core_id) = hub
            .core_client
            .terminal_run_with_core(
                TerminalRunOpts {
                    argv: if launch_argv.is_empty() {
                        None
                    } else {
                        Some(launch_argv.clone())
                    },
                    line: None,
                    cwd: Some(dest_cwd.clone()),
                    keep: true,
                    rm: false,
                    no_parent: false,
                    outlive_parent: false,
                    wait: Some(false),
                    labels: BTreeMap::new(),
                    name: None,
                },
                None,
            )
            .await
            .map_err(|e| RpcErr::internal_error(format!("spawn target terminal: {}", e)))?;

        // Track spawned terminal & owning core immediately so rollback can clean it up on early failure
        let mut rb = load_target_rollback(&hub.paths.state_dir, &transfer_id);
        rb.spawned_terminal = Some(term_addr.clone());
        rb.spawned_core_id = spawn_core_id.clone();
        rb.target_tab_id = Some(target_tab_id.clone());
        if let Err(rb_err) = save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb) {
            let _ = hub.core_client.kill_terminal(&term_addr).await;
            let _ = hub.core_client.rm_terminal(&term_addr).await;
            return Err(RpcErr::internal_error(rb_err));
        }

        // Verify terminal did not crash immediately with non-zero exit
        for _ in 0..4 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if let Ok(tv) = hub.core_client.get_terminal(&term_addr).await {
                let st = tv
                    .pointer("/record/term_state")
                    .or_else(|| tv.get("term_state"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let exit_code = tv
                    .pointer("/record/exit_code")
                    .or_else(|| tv.get("exit_code"))
                    .and_then(|v| v.as_i64());
                if st == "finished" && exit_code.unwrap_or(1) != 0 {
                    let _ = hub.core_client.kill_terminal(&term_addr).await;
                    let _ = hub.core_client.rm_terminal(&term_addr).await;
                    return Err(RpcErr::internal_error(format!(
                        "Target agent '{}' exited immediately with code {:?}",
                        agent, exit_code
                    )));
                }
            }
        }

        // Insert tab into herdr-app doc CAS
        let root_val = json!({
            "id": random_hex_id("p"),
            "type": "row",
            "children": [{
                "id": random_hex_id("p"),
                "type": "block",
                "size": { "weight": 1.0 },
                "content": { "terminal": term_addr },
            }],
        });

        let core_snap = hub.core_client.snapshot().await;
        if !core_snap.connected || !core_snap.doc_loaded {
            let _ = hub.core_client.kill_terminal(&term_addr).await;
            let _ = hub.core_client.rm_terminal(&term_addr).await;
            return Err(RpcErr::internal_error(
                "Target herdr-app doc is disconnected or not loaded",
            ));
        }
        let tid_ins = target_tab_id.clone();
        let sp_ins = new_space_id.clone();
        let sf_ins = space_folder.clone();
        let sn_ins = space_name.clone();
        let br_ins = branch.clone();
        let title_ins = title.clone();
        let doc_res = hub
            .core_client
            .update_herdr_app_doc_detailed_for_core(spawn_core_id.as_deref(), |_existed, val| {
                match attach_tab_into_doc_or_recreate_space(
                    val,
                    &tid_ins,
                    "",
                    &sp_ins,
                    &sf_ins,
                    &sn_ins,
                    br_ins.as_deref(),
                    &title_ins,
                    root_val.clone(),
                ) {
                    AttachOutcome::AttachedChanged {
                        space_id,
                        created_space,
                        ..
                    } => Ok(((space_id, created_space), true)),
                    AttachOutcome::AttachedUnchanged { space_id, .. } => {
                        Ok(((space_id, false), false))
                    }
                    AttachOutcome::Conflict(reason) => Err(reason),
                }
            })
            .await;
        let (final_space_id, created_sp) = match doc_res {
            Ok(pair) => pair,
            Err(err) => {
                cleanup_spawned_after_doc_update_err(
                    &hub.store,
                    &hub.core_client,
                    &target_tab_id,
                    &[(term_addr.clone(), spawn_core_id.clone())],
                    &err,
                )
                .await;
                return Err(RpcErr::internal_error(format!(
                    "Insert target tab into herdr-app doc failed: {}",
                    err
                )));
            }
        };
        if created_sp {
            rb.recreated_space_id = Some(final_space_id.clone());
            save_target_rollback(&hub.paths.state_dir, &transfer_id, &rb)
                .map_err(RpcErr::internal_error)?;
        }

        let mut final_labels = build_terminal_spawn_labels(&final_space_id, &target_tab_id);
        final_labels.insert("keep.agent".into(), agent.clone());
        if !transcript_id.is_empty() {
            final_labels.insert("keep.session_id".into(), transcript_id.clone());
        }
        if !transcript_file.is_empty() {
            final_labels.insert("keep.transcript".into(), transcript_file.clone());
        }
        if let Err(err) = hub
            .core_client
            .label_terminal_for_core(&term_addr, final_labels, spawn_core_id.as_deref())
            .await
        {
            tracing::warn!(
                terminal = %term_addr,
                %err,
                "post-attach placement labeling failed; scheduling reconciler retry"
            );
            hub.core_client
                .mark_terminal_needs_placement_label(spawn_core_id.clone(), term_addr.clone());
        }

        // Seed the PR cache so PR badges follow the session to Target B
        for pr in &pr_cache_records {
            let _ = hub.store.upsert_pr_cache(pr);
        }

        // Persist target SessionAggregate with title + lineage + banner + tracked PRs (reusing target lock guard)
        let now = now_ms();
        let ctx = TransitionCtx {
            now_ms: now,
            working_hysteresis_ms: crate::domain::session::DEFAULT_WORKING_HYSTERESIS_MS,
            snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::Never,
            auto_await_children: false,
        };
        let title_c = title.clone();
        let space_c = final_space_id.clone();
        let agent_c = agent.clone();
        let cwd_c = dest_cwd.clone();
        let br_c = branch.clone();
        let tid_c = transcript_id.clone();
        let tfile_c = transcript_file.clone();
        let lineage_c = handoff_lineage.clone();
        let banner_c = handoff_banner.clone();

        hub.coordinator
            .apply_locked_with(
                &guard,
                &target_tab_id,
                MutationPolicy::CreateForce,
                &ctx,
                |_| {
                    let mut agg = SessionAggregate::new_default(&target_tab_id, now);
                    let mut row = agg.to_persisted_row();
                    row.space_id = space_c.clone();
                    row.title = title_c.clone();
                    row.title_source = "manual".into();
                    row.snapshot = Some(SessionSnapshot {
                        tab_id: target_tab_id.clone(),
                        agent: agent_c.clone(),
                        machine: None,
                        transcript_id: tid_c.clone(),
                        pending_transcript_id: None,
                        transcript_file: tfile_c.clone(),
                        transcript_file_exists: !tfile_c.is_empty(),
                        cwd: cwd_c.clone(),
                        branch: br_c.clone(),
                        is_scratch: false,
                        title: title_c.clone(),
                        preview_lines: Vec::new(),
                        captured_at: now,
                        secondary_panes: Vec::new(),
                        pane_layout: None,
                    });
                    agg = SessionAggregate::from_persisted_row(row);
                    Ok((
                        Some(agg),
                        SessionEvent::SetHandoffMeta {
                            handoff_lineage: Some(lineage_c),
                            handoff_banner: Some(banner_c),
                        },
                    ))
                },
                |tx, _| {
                    for mut row in tracked_prs {
                        row.tab_id = target_tab_id.clone();
                        // Names a settle of the source session.
                        for pr in &mut row.prs {
                            pr.caused_settle_at = 0;
                        }
                        Store::write_pending_pr_tx(tx, &row)?;
                    }
                    Ok(())
                },
            )
            .await
            .map_err(|e| RpcErr::internal_error(e.to_string()))?;

        // Save idempotent activation result while keeping rollback.json until coordinator acks cutover (F6)
        let _ = fs::create_dir_all(&work_dir);
        let res_val = json!({
            "activated": true,
            "targetTabId": target_tab_id,
            "targetSpaceId": final_space_id,
            "terminal": term_addr,
        });
        if let Ok(bytes) = serde_json::to_vec_pretty(&res_val) {
            let _ = write_atomic_private(&act_res_path, &bytes);
        }

        Ok(res_val)
    }

    pub async fn handle_peer_finalize_source(
        &self,
        hub: &Arc<Hub>,
        transfer_id: String,
        payload: Value,
    ) -> Result<Value, RpcErr> {
        let work_dir = transfer_work_dir(&hub.paths.state_dir, &transfer_id);
        let finalized_marker = work_dir.join("source_finalized.json");
        if finalized_marker.is_file() {
            return Ok(json!({ "ok": true, "alreadyFinalized": true }));
        }

        let tab_id = payload
            .get("tabId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RpcErr::invalid_params("tabId required"))?
            .to_string();
        let target_core_id = payload
            .get("targetCoreId")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let target_machine = own_machine_name(
            hub,
            target_core_id.as_deref(),
            payload
                .get("targetMachine")
                .and_then(|v| v.as_str())
                .unwrap_or(""),
        )
        .await;
        let target_tab_id = payload
            .get("targetTabId")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let source_disposition = payload
            .get("sourceDisposition")
            .and_then(|v| v.as_str())
            .unwrap_or("settle_unload");
        let method = payload
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("native")
            .to_string();
        let agent = payload
            .get("agent")
            .and_then(|v| v.as_str())
            .unwrap_or("shell");
        let transcript_file = payload
            .get("transcriptFile")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let transcript_id = payload
            .get("transcriptId")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let work_dir = transfer_work_dir(&hub.paths.state_dir, &transfer_id);
        let capture_opt: Option<LocalCaptureState> = fs::read(work_dir.join("source_capture.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok());

        let guard = hub.tab_locks.lock(&tab_id).await;
        let existing_agg = hub
            .store
            .get_session(&tab_id)
            .ok()
            .flatten()
            .map(|(a, _)| a);
        if let Some(ref t_id) = target_tab_id
            && existing_agg
                .as_ref()
                .and_then(|a| a.handoff_lineage())
                .and_then(|l| l.to_tab_id.as_deref())
                == Some(t_id.as_str())
        {
            let _ = fs::create_dir_all(&work_dir);
            let marker = json!({ "ok": true, "transferId": transfer_id, "targetTabId": t_id });
            if let Ok(b) = serde_json::to_vec_pretty(&marker) {
                let _ = write_atomic_private(&finalized_marker, &b);
            }
            return Ok(json!({ "ok": true, "alreadyFinalized": true }));
        }
        let existing_snap = existing_agg.as_ref().and_then(|a| a.snapshot()).cloned();

        finalize_source_agent_state(agent, transcript_file, transcript_id, &target_machine);

        let now = now_ms();
        let ctx = TransitionCtx {
            now_ms: now,
            working_hysteresis_ms: crate::domain::session::DEFAULT_WORKING_HYSTERESIS_MS,
            snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::Never,
            auto_await_children: false,
        };
        let tid_bare = normalize_tab_id(&tab_id);

        match source_disposition {
            "keep_live" => {
                // Restore original live terminal layout in herdr-app doc!
                if let Some(ref cap) = capture_opt
                    && let Some(ref prev_root) = cap.prev_doc_root
                {
                    hub.core_client
                        .update_herdr_app_doc(|existed, val| {
                            if !existed {
                                return Ok(((), false));
                            }
                            if let Some(spaces) =
                                val.get_mut("spaces").and_then(|v| v.as_array_mut())
                            {
                                for sp in spaces.iter_mut() {
                                    if let Some(tabs) =
                                        sp.get_mut("tabs").and_then(|v| v.as_array_mut())
                                    {
                                        for tb in tabs.iter_mut() {
                                            if tb.get("id").and_then(|v| v.as_str()).is_some_and(
                                                |s| s == tab_id || normalize_tab_id(s) == tid_bare,
                                            ) {
                                                tb["root"] = prev_root.clone();
                                                return Ok(((), true));
                                            }
                                        }
                                    }
                                }
                            }
                            Ok(((), false))
                        })
                        .await
                        .map_err(|e| {
                            RpcErr::internal_error(format!("restore keep_live doc failed: {}", e))
                        })?;
                }
            }
            "archive" => {
                let mut doc_terms = capture_opt
                    .as_ref()
                    .map(|c| c.live_terminal_ids.clone())
                    .unwrap_or_default();
                hub.core_client
                    .update_herdr_app_doc(|existed, val| {
                        if !existed {
                            return Ok(((), false));
                        }
                        let mut removed_space = None;
                        let mut changed = false;
                        if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
                            spaces.retain_mut(|sp| {
                                let sid = sp
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut())
                                else {
                                    return true;
                                };
                                for tb in tabs.iter() {
                                    if tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                        s == tab_id || normalize_tab_id(s) == tid_bare
                                    }) && let Some(r) = tb.get("root")
                                    {
                                        collect_doc_terminal_ids(r, &mut doc_terms);
                                    }
                                }
                                let before = tabs.len();
                                tabs.retain(|tb| {
                                    !tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                        s == tab_id || normalize_tab_id(s) == tid_bare
                                    })
                                });
                                if tabs.len() != before {
                                    changed = true;
                                    if tabs.is_empty() {
                                        removed_space = Some(sid);
                                        return false;
                                    }
                                }
                                true
                            });
                            if changed {
                                scrub_doc_after_tab_removed(val, &tab_id, removed_space.as_deref());
                            }
                        }
                        Ok(((), changed))
                    })
                    .await
                    .map_err(|e| {
                        RpcErr::internal_error(format!("archive doc update failed: {}", e))
                    })?;
                for tid_rm in doc_terms {
                    if let Err(e) = hub.core_client.kill_terminal(&tid_rm).await
                        && !is_already_gone_error(&e)
                    {
                        return Err(RpcErr::internal_error(format!(
                            "kill source terminal {} failed: {}",
                            tid_rm, e
                        )));
                    }
                    if let Err(e) = hub.core_client.rm_terminal(&tid_rm).await
                        && !is_already_gone_error(&e)
                    {
                        return Err(RpcErr::internal_error(format!(
                            "rm source terminal {} failed: {}",
                            tid_rm, e
                        )));
                    }
                }
                if let Err(e) = hub
                    .coordinator
                    .apply_locked(&guard, &tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                        Ok((
                            None,
                            SessionEvent::Archive {
                                archived: true,
                                live_activity: Some(ActivityState::Idle),
                                has_busy_pane: false,
                                has_live_children: false,
                            },
                        ))
                    })
                    .await
                    && !matches!(e, StoreMutationError::Domain(DomainError::NotFound(_)))
                {
                    return Err(RpcErr::internal_error(format!(
                        "archive session failed: {}",
                        e
                    )));
                }
            }
            _ => {
                // Default: `"settle_unload"` — kill Source A PTY & settle/unload backup card
                let doc_terms = capture_opt
                    .as_ref()
                    .map(|c| c.live_terminal_ids.clone())
                    .unwrap_or_default();
                let snap = capture_opt
                    .as_ref()
                    .and_then(|c| c.snapshot.clone())
                    .or(existing_snap)
                    .unwrap_or_else(|| SessionSnapshot {
                        tab_id: tab_id.clone(),
                        agent: agent.to_string(),
                        ..Default::default()
                    });
                let snap_val = serde_json::to_value(&snap).unwrap_or(json!({}));
                hub.core_client
                    .update_herdr_app_doc(|existed, val| {
                        if !existed {
                            return Ok(((), false));
                        }
                        if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
                            for sp in spaces.iter_mut() {
                                if let Some(tabs) =
                                    sp.get_mut("tabs").and_then(|v| v.as_array_mut())
                                {
                                    for tb in tabs.iter_mut() {
                                        if tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                            s == tab_id || normalize_tab_id(s) == tid_bare
                                        }) {
                                            // Strip `props.handoff` so keep-dormant renders clean Settled backup card
                                            let old_r = tb.get("root").cloned();
                                            tb["root"] = build_keep_dormant_root(
                                                &tab_id,
                                                snap_val.clone(),
                                                old_r.as_ref(),
                                                None,
                                            );
                                            return Ok(((), true));
                                        }
                                    }
                                }
                            }
                        }
                        Ok(((), false))
                    })
                    .await
                    .map_err(|e| {
                        RpcErr::internal_error(format!("settle_unload doc update failed: {}", e))
                    })?;
                for tid_rm in doc_terms {
                    if let Err(e) = hub.core_client.kill_terminal(&tid_rm).await
                        && !is_already_gone_error(&e)
                    {
                        return Err(RpcErr::internal_error(format!(
                            "kill source terminal {} failed: {}",
                            tid_rm, e
                        )));
                    }
                    if let Err(e) = hub.core_client.rm_terminal(&tid_rm).await
                        && !is_already_gone_error(&e)
                    {
                        return Err(RpcErr::internal_error(format!(
                            "rm source terminal {} failed: {}",
                            tid_rm, e
                        )));
                    }
                }
                if let Err(e) = hub
                    .coordinator
                    .apply_locked(&guard, &tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                        Ok((
                            None,
                            SessionEvent::Settle {
                                settled: true,
                                reason: Some(format!("handed_off:{}", target_machine)),
                                live_activity: Some(ActivityState::Idle),
                                live_turn: None,
                                children_active: false,
                                child_baseline: BTreeMap::new(),
                            },
                        ))
                    })
                    .await
                    && !matches!(e, StoreMutationError::Domain(DomainError::NotFound(_)))
                {
                    return Err(RpcErr::internal_error(format!(
                        "settle session failed: {}",
                        e
                    )));
                }
                if let Err(e) = hub
                    .coordinator
                    .apply_locked(&guard, &tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                        Ok((
                            None,
                            SessionEvent::Unload {
                                snapshot: snap.clone(),
                                force: true,
                                live_activity: Some(ActivityState::Idle),
                                has_busy_pane: false,
                                has_live_children: false,
                            },
                        ))
                    })
                    .await
                    && !matches!(e, StoreMutationError::Domain(DomainError::NotFound(_)))
                {
                    return Err(RpcErr::internal_error(format!(
                        "unload session failed: {}",
                        e
                    )));
                }
            }
        }

        // Always update Source A lineage pointing to destination machine/tab
        let src_cwd = capture_opt
            .as_ref()
            .map(|c| c.src_cwd.clone())
            .unwrap_or_default();
        let preserved_lineage_id = payload
            .get("lineageId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                capture_opt
                    .as_ref()
                    .map(|c| c.lineage_id.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| {
                existing_agg
                    .as_ref()
                    .and_then(|a| a.handoff_lineage())
                    .and_then(|l| l.lineage_id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
        let preserved_lineage_id = match preserved_lineage_id {
            Some(id) => Some(id),
            None => Some(resolve_source_lineage_id(hub, existing_agg.as_ref(), &tab_id).await),
        };
        if let Err(e) = hub
            .coordinator
            .apply_locked(&guard, &tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                Ok((
                    None,
                    SessionEvent::SetHandoffMeta {
                        handoff_lineage: Some(Some(HandoffLineage {
                            lineage_id: preserved_lineage_id.clone(),
                            from_machine: "local".into(),
                            from_tab_id: tab_id.clone(),
                            from_worktree: src_cwd.clone(),
                            to_machine: Some(target_machine.clone()),
                            to_core_id: target_core_id.clone(),
                            to_tab_id: target_tab_id.clone(),
                            method: method.clone(),
                            moved_at_ms: now,
                        })),
                        handoff_banner: None,
                    },
                ))
            })
            .await
            && !matches!(e, StoreMutationError::Domain(DomainError::NotFound(_)))
        {
            return Err(RpcErr::internal_error(format!(
                "update source handoff lineage failed: {}",
                e
            )));
        }

        fs::create_dir_all(&work_dir)
            .map_err(|e| RpcErr::internal_error(format!("mkdir {}: {}", work_dir.display(), e)))?;
        let marker = json!({
            "ok": true,
            "transferId": transfer_id,
            "tabId": tab_id,
            "targetTabId": target_tab_id,
            "sourceDisposition": source_disposition,
        });
        let marker_bytes = serde_json::to_vec_pretty(&marker)
            .map_err(|e| RpcErr::internal_error(format!("serialize source_finalized: {}", e)))?;
        write_atomic_private(&finalized_marker, &marker_bytes)
            .map_err(|e| RpcErr::internal_error(format!("persist source_finalized.json: {}", e)))?;
        let _ = fs::remove_file(work_dir.join("source_capture.json"));
        if let Ok(rd) = fs::read_dir(&work_dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("capture_") || n.starts_with("relay_"))
                {
                    let _ = fs::remove_file(p);
                }
            }
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn handle_peer_rollback(
        &self,
        hub: &Arc<Hub>,
        transfer_id: String,
    ) -> Result<Value, RpcErr> {
        let work_dir = transfer_work_dir(&hub.paths.state_dir, &transfer_id);
        let mut rb_errs: Vec<String> = Vec::new();

        // 1. If acting as Target B: detach-first from docs.json, verify unreferenced ownership
        //    (fail closed on lookup/core mismatch), kill/rm core-scoped terminal, then delete session
        //    and backing worktree/handoff files ONLY when detachment & ownership checks succeed.
        let rb = load_target_rollback(&hub.paths.state_dir, &transfer_id);
        let target_guard = match &rb.target_tab_id {
            Some(t_tab) => Some(hub.tab_locks.lock(t_tab).await),
            None => None,
        };
        // Verify owning core BEFORE mutating docs.json so a core switch never detaches an unrelated core's tab.
        if let Some(expected_cid) = rb.spawned_core_id.as_deref()
            && let Err(e) = hub
                .core_client
                .referenced_doc_terminals_with_core(Some(expected_cid))
                .await
        {
            return Err(RpcErr::internal_error(format!(
                "Rollback deferred before detach because owning core {} could not be verified: {}",
                expected_cid, e
            )));
        }
        let mut detach_ok = true;
        if rb.target_tab_id.is_some() || rb.spawned_terminal.is_some() {
            let t_tab_opt = rb.target_tab_id.clone();
            let term_opt = rb.spawned_terminal.clone();
            let created_sp_opt = rb.recreated_space_id.clone();
            if let Err(e) = hub
                .core_client
                .update_herdr_app_doc_for_core(rb.spawned_core_id.as_deref(), |existed, val| {
                    if !existed {
                        return Ok(((), false));
                    }
                    let (changed, removed_sp) = rollback_detach_owned_tab(
                        val,
                        t_tab_opt.as_deref(),
                        term_opt.as_deref(),
                        created_sp_opt.as_deref(),
                    );
                    if changed && let Some(t_tab) = &t_tab_opt {
                        let still_present =
                            crate::domain::doc_canonical::analyze_herdr_app_doc(val)
                                .tabs
                                .iter()
                                .any(|t| {
                                    t.is_local
                                        && (t.tab_id_raw == *t_tab
                                            || t.tab_id_bare == normalize_tab_id(t_tab))
                                });
                        if !still_present {
                            scrub_doc_after_tab_removed(val, t_tab, removed_sp.as_deref());
                        }
                    }
                    Ok(((), changed))
                })
                .await
            {
                detach_ok = false;
                rb_errs.push(format!("detach target tab from doc: {}", e));
            }
        }
        let mut terminal_cleared = true;
        if detach_ok && let Some(tid_term) = &rb.spawned_terminal {
            match hub
                .core_client
                .referenced_doc_terminals_with_core(rb.spawned_core_id.as_deref())
                .await
            {
                Ok((conn_cid, _, referenced)) => {
                    if referenced.contains(tid_term.as_str()) {
                        terminal_cleared = false;
                        rb_errs.push(format!(
                                "target terminal {} still referenced in doc after detach; deferred cleanup",
                                tid_term
                            ));
                    } else {
                        let owner_cid = rb.spawned_core_id.as_deref().or(conn_cid.as_deref());
                        if let Err(e) = hub
                            .core_client
                            .kill_terminal_for_core(tid_term, owner_cid)
                            .await
                        {
                            let msg = e.to_string();
                            if !is_already_gone_error(&msg) {
                                terminal_cleared = false;
                                rb_errs.push(format!("kill target terminal {}: {}", tid_term, msg));
                            }
                        }
                        if let Err(e) = hub
                            .core_client
                            .rm_terminal_for_core(tid_term, owner_cid)
                            .await
                        {
                            let msg = e.to_string();
                            if !is_already_gone_error(&msg) {
                                terminal_cleared = false;
                                rb_errs.push(format!("rm target terminal {}: {}", tid_term, msg));
                            }
                        }
                    }
                }
                Err(e) => {
                    // Fail closed: never kill an unverified terminal on lookup error or CoreMismatch.
                    terminal_cleared = false;
                    rb_errs.push(format!(
                        "verify terminal {} ownership before kill failed: {}",
                        tid_term, e
                    ));
                }
            }
        }
        if !detach_ok || !terminal_cleared {
            return Err(RpcErr::internal_error(format!(
                "Rollback deferred to preserve live attachment/ownership: {}",
                rb_errs.join("; ")
            )));
        }
        if let (Some(t_tab), Some(guard)) = (&rb.target_tab_id, &target_guard)
            && let Err(e) = hub
                .coordinator
                .delete_session_locked(guard, t_tab, false)
                .await
        {
            rb_errs.push(format!("delete target session {}: {}", t_tab, e));
        }
        if let Some(ref hdir) = rb.handoff_dir {
            let p = Path::new(hdir);
            if p.exists()
                && let Err(e) = fs::remove_dir_all(p)
            {
                rb_errs.push(format!("remove handoff dir {}: {}", p.display(), e));
            }
        }
        if let (Some(wt), Some(repo)) = (&rb.created_worktree, &rb.main_repo)
            && let Err(e) = git_bundle::remove_worktree_safe(Path::new(repo), Path::new(wt))
        {
            rb_errs.push(format!("remove created worktree {}: {}", wt, e));
        }
        if let Some(ref rw) = rb.reused_worktree {
            let rw_path = Path::new(rw);
            if rw_path.is_dir() {
                if let Some(ref prev_ref) = rb.reused_prev_ref
                    && let Err(e) = crate::workers::git_cmd::run_git_blocking(
                        Some(rw_path),
                        &["checkout", "--force", prev_ref],
                        Duration::from_secs(10),
                    )
                    .map_err(|ge| ge.best_message())
                    .and_then(|out| {
                        if out.status.success() {
                            Ok(())
                        } else {
                            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
                        }
                    })
                {
                    rb_errs.push(format!("restore reused worktree {}: {}", rw, e));
                }
                let _ = crate::workers::git_cmd::run_git_blocking(
                    Some(rw_path),
                    &["clean", "-fd"],
                    Duration::from_secs(10),
                );
            }
        }
        if let Some(ref created_repo) = rb.created_repo_dir {
            let p = Path::new(created_repo);
            if p.exists()
                && let Err(e) = fs::remove_dir_all(p)
            {
                rb_errs.push(format!("remove created repo {}: {}", p.display(), e));
            }
        }

        // 2. If acting as Source A: restore prev_doc_root back into herdr-app doc
        if let Ok(bytes) = fs::read(work_dir.join("source_capture.json"))
            && let Ok(cap) = serde_json::from_slice::<LocalCaptureState>(&bytes)
            && let Some(ref prev_root) = cap.prev_doc_root
        {
            let tid_bare = normalize_tab_id(&cap.tab_id);
            let guard = hub.tab_locks.lock(&cap.tab_id).await;
            if let Err(e) = hub
                .core_client
                .update_herdr_app_doc(|existed, val| {
                    if !existed {
                        return Ok(((), false));
                    }
                    if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
                        for sp in spaces.iter_mut() {
                            if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
                                for tb in tabs.iter_mut() {
                                    if tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                        s == cap.tab_id || normalize_tab_id(s) == tid_bare
                                    }) {
                                        tb["root"] = prev_root.clone();
                                        return Ok(((), true));
                                    }
                                }
                            }
                        }
                    }
                    Ok(((), false))
                })
                .await
            {
                rb_errs.push(format!("restore source doc tab {}: {}", cap.tab_id, e));
            }
            drop(guard);
        }

        if !rb_errs.is_empty() {
            return Err(RpcErr::internal_error(rb_errs.join("; ")));
        }

        cleanup_staged_transfer_dir(&hub.paths.state_dir, &transfer_id);
        let _ = fs::remove_dir_all(&work_dir);
        Ok(json!({ "ok": true }))
    }

    // ------------------------------------------------------------------
    // Local Probe Helpers
    // ------------------------------------------------------------------

    async fn collect_local_source_summary(
        &self,
        hub: &Arc<Hub>,
        tab_id: &str,
        include_gitignored: bool,
    ) -> Result<Value, RpcErr> {
        let snap = hub.core_client.snapshot().await;
        let sess = hub
            .store
            .get_session(tab_id)
            .map_err(|e| RpcErr::internal_error(e.to_string()))?
            .map(|(agg, _)| agg);
        let tid_bare = normalize_tab_id(tab_id);
        let tab_panes: Vec<_> = snap
            .panes
            .iter()
            .filter(|p| normalize_tab_id(&p.tab) == tid_bare)
            .collect();
        let lead_pane = tab_panes
            .iter()
            .find(|p| p.terminal.is_some())
            .or_else(|| tab_panes.first())
            .copied();
        let lead_term = lead_pane
            .and_then(|p| p.terminal.as_deref())
            .and_then(|addr| snap.terminals.get(addr));
        let space = lead_pane
            .and_then(|p| snap.spaces.iter().find(|s| s.id == p.space))
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| snap.spaces.iter().find(|sp| sp.id == s.space_id()))
            });
        let cwd = lead_term
            .map(|t| t.cwd.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.cwd.as_str())
            })
            .filter(|s| !s.is_empty())
            .or_else(|| space.map(|s| s.folder.as_str()))
            .unwrap_or("")
            .to_string();
        if cwd.is_empty() && sess.is_none() {
            return Err(RpcErr::not_found(format!("Unknown session {}", tab_id)));
        }

        let agent = lead_term
            .map(|t| detect_terminal_agent_kind(t, lead_pane))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.agent.clone())
            })
            .unwrap_or_else(|| "shell".to_string());
        let mut transcript_file = lead_term
            .and_then(|t| t.labels.get("keep.transcript").cloned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                sess.as_ref()
                    .and_then(|s| s.snapshot())
                    .map(|sn| sn.transcript_file.clone())
            })
            .unwrap_or_default();
        if transcript_file.is_empty() || !Path::new(&transcript_file).is_file() {
            let tid_hint = lead_term
                .and_then(|t| t.labels.get("keep.session_id").cloned())
                .or_else(|| {
                    sess.as_ref()
                        .and_then(|s| s.snapshot())
                        .map(|sn| sn.transcript_id.clone())
                })
                .unwrap_or_default();
            if let Some((_, disc_file)) = fallback_discover_transcript(&agent, &cwd, &tid_hint) {
                transcript_file = disc_file;
            }
        }
        let title = sess
            .as_ref()
            .map(|s| s.title().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| tab_id.to_string());

        let mut is_busy = tab_panes.iter().any(|p| is_pane_busy(p, &snap.terminals));
        let lead_term_settled = lead_term
            .is_some_and(|t| matches!(t.status.as_str(), "idle" | "done" | "finished" | ""));
        let mut busy_children = 0usize;
        if let Some(ref s) = sess {
            let view = hub.coordinator.project_session(s, None, now_ms()).await;
            if (!lead_term_settled && (view.is_working_effective || view.has_busy_pane))
                || ActivityKind::from_wire(&view.own_activity).is_busy_for_archive()
            {
                is_busy = true;
            }
            busy_children = view.children.working + view.children.attention;
        }

        let cwd_path = PathBuf::from(&cwd);
        let git_root = detect_git_root(&cwd_path);
        let branch = lead_pane
            .and_then(|p| p.branch.clone())
            .or_else(|| git_stdout(&cwd_path, &["branch", "--show-current"]));
        let repo_identity = git_root.as_ref().and_then(|r| {
            let canon = canonicalize_path_or_self(r).to_string_lossy().into_owned();
            hub.store.list_git_cache().ok().and_then(|m| {
                m.values()
                    .find(|gi| gi.root == canon || gi.root == cwd)
                    .and_then(|gi| gi.repo_identity.clone())
            })
        });
        let candidate_shas = git_root
            .as_ref()
            .map(|r| collect_candidate_shas(r))
            .unwrap_or_default();
        let gi_cands = if include_gitignored {
            git_root
                .as_ref()
                .map(|r| list_gitignored_candidates(r))
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let (_, _, detected_mcps) = build_dual_layer_handoff_docs(
            &agent,
            "",
            &transcript_file,
            "local",
            "",
            &cwd,
            "",
            branch.as_deref(),
            &title,
            None,
            &[],
            &[],
        );

        let tf_bytes = if !transcript_file.is_empty() {
            fs::metadata(&transcript_file).map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };

        let lineage_id = resolve_source_lineage_id(hub, sess.as_ref(), tab_id).await;

        Ok(json!({
            "tabId": tab_id,
            "lineageId": lineage_id,
            "spaceId": space.map(|s| s.id.as_str()).unwrap_or(""),
            "cwd": cwd,
            "os": current_os_name(),
            "arch": current_arch_name(),
            "agent": agent,
            "title": title,
            "branch": branch,
            "repoIdentity": repo_identity,
            "isBusy": is_busy,
            "busyChildren": busy_children,
            "usedMcps": detected_mcps,
            "trackedPathsSample": Vec::<String>::new(),
            "candidateShas": candidate_shas,
            "gitignoredCandidates": gi_cands,
            "estimatedBytes": tf_bytes,
        }))
    }

    async fn collect_local_target_probe(
        &self,
        hub: &Arc<Hub>,
        repo_identity: Option<&str>,
        branch: Option<&str>,
        src_cwd: &str,
        cand_shas: &[String],
        lineage_id: Option<&str>,
    ) -> Value {
        let local_repo = self.find_local_repo_for_identity(hub, repo_identity);
        let existing_shas = if let Some(ref repo) = local_repo {
            if !cand_shas.is_empty() {
                filter_existing_shas(repo, cand_shas).await
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };
        let active_cwds = collect_active_worktree_cwds(hub).await;
        let reuse_wt = local_repo.as_ref().and_then(|r| {
            find_clean_reusable_worktree(&active_cwds, r, branch, repo_identity, lineage_id)
        });
        let target_cwd_preview = reuse_wt
            .as_ref()
            .or(local_repo.as_ref())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| {
                default_target_repo_path(hub, "", src_cwd)
                    .to_string_lossy()
                    .into_owned()
            });

        json!({
            "os": current_os_name(),
            "arch": current_arch_name(),
            "installedAgents": probe_installed_agents_fast(),
            "keepsRunningAfterLogout": check_keeps_running_after_logout(),
            "ghAuthenticated": check_gh_authenticated_fast(),
            "existingShas": existing_shas,
            "reuseWorktree": reuse_wt.is_some(),
            "targetCwdPreview": target_cwd_preview,
        })
    }

    fn find_local_repo_for_identity(
        &self,
        hub: &Arc<Hub>,
        repo_identity: Option<&str>,
    ) -> Option<PathBuf> {
        let id = repo_identity.map(str::trim).filter(|s| !s.is_empty())?;
        let base_dir = canonicalize_path_or_self(&configured_projects_base(hub));
        if let Ok(map) = hub.store.list_git_cache() {
            let mut candidates: Vec<PathBuf> = Vec::new();
            for gi in map.values() {
                if gi.repo_identity.as_deref() != Some(id) {
                    continue;
                }
                let p = PathBuf::from(&gi.root);
                if !p.exists() || p.file_name().and_then(|n| n.to_str()) == Some(".git") {
                    continue;
                }
                // `detect_git_common_dir` returns `<main_repo>/.git`; always resolve to the main
                // worktree root so callers never treat `.git` itself as a working tree.
                let resolved = if let Some(common) = detect_git_common_dir(&p) {
                    if common.file_name().and_then(|n| n.to_str()) == Some(".git") {
                        common.parent().unwrap_or(&p).to_path_buf()
                    } else {
                        detect_git_root(&p).unwrap_or(p)
                    }
                } else {
                    detect_git_root(&p).unwrap_or(p)
                };
                if resolved.exists()
                    && resolved.file_name().and_then(|n| n.to_str()) != Some(".git")
                {
                    candidates.push(resolved);
                }
            }
            if let Some(in_base) = candidates
                .iter()
                .find(|c| canonicalize_path_or_self(c).starts_with(&base_dir))
            {
                return Some(in_base.clone());
            }
            if let Some(first) = candidates.into_iter().next() {
                return Some(first);
            }
        }
        None
    }
}

#[derive(Default)]
pub struct StartParamsInput {
    pub tab_id: String,
    pub src_machine: Option<String>,
    pub target_machine: String,
    pub mode: Option<String>,
    pub source_disposition: Option<String>,
    pub code_scope: Option<String>,
    pub cross_agent_fallback: Option<bool>,
    pub target_agent: Option<String>,
    pub include_gitignored: Vec<String>,
    pub wait_for_idle: bool,
    pub clean_handoff: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MaterializePeerResponse {
    dest_cwd: String,
    space_folder: String,
    is_git: bool,
    launch_argv: Vec<String>,
    used_fallback: bool,
    fallback_reason: Option<String>,
    handoff_md_path: Option<String>,
    new_transcript_id: Option<String>,
}

fn check_not_cancelled(rt: &TransferRuntime) -> Result<(), String> {
    if rt.cancel_requested.load(Ordering::SeqCst) {
        Err("Cancelled by user".into())
    } else {
        Ok(())
    }
}

fn push_log(view: &mut HandoffTransferView, level: &str, text: &str) {
    view.logs.push(HandoffLogEntry {
        at_ms: now_ms(),
        level: level.to_string(),
        text: text.to_string(),
    });
    if view.logs.len() > MAX_LOG_ENTRIES {
        let drop_n = view.logs.len() - MAX_LOG_ENTRIES;
        view.logs.drain(0..drop_n);
    }
}

async fn emit_transfer_event(hub: &Arc<Hub>, view: &HandoffTransferView) {
    let cid = hub.local_core_id().await;
    let _ = hub.events.send(DomainEvent::HandoffUpdated {
        core_id: cid,
        machine: None,
        transfer: Box::new(view.clone()),
    });
}

async fn rollback_peer_or_local(
    hub: &Arc<Hub>,
    machine: &str,
    transfer_id: &str,
) -> Result<(), RpcErr> {
    if is_machine_local(hub, machine).await {
        hub.handoff
            .handle_peer_rollback(hub, transfer_id.to_string())
            .await?;
    } else {
        hub.call_peer_domain_request(
            machine,
            DomainRequest::HandoffPeerRollback {
                target: TargetSpec {
                    target_core: None,
                    machine: Some(machine.to_string()),
                },
                transfer_id: transfer_id.to_string(),
            },
        )
        .await?;
    }
    Ok(())
}

/// How a transfer stores this machine. An older daemon could store its name or Core id as a target.
/// Another source name was always a peer's, also when this machine has that name now.
const LOCAL_MACHINE: &str = "local";

async fn normalize_machine_arg(hub: &Arc<Hub>, raw: Option<&str>) -> String {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() || trimmed == "local" {
        return "local".into();
    }
    let cid = hub.local_core_id().await;
    if trimmed == cid {
        return "local".into();
    }
    if let Some(ref cname) = hub.core_client.snapshot().await.core_name
        && trimmed == cname
    {
        return "local".into();
    }
    trimmed.to_string()
}

async fn is_machine_local(hub: &Arc<Hub>, machine: &str) -> bool {
    let m = machine.trim();
    if m.is_empty() || m == "local" {
        return true;
    }
    if m == hub.local_core_id().await {
        return true;
    }
    if let Some(ref cname) = hub.core_client.snapshot().await.core_name
        && m == cname
    {
        return true;
    }
    false
}

pub async fn build_local_peer_status(hub: &Arc<Hub>) -> PeerStatusInfo {
    let cid = hub.local_core_id().await;
    let snap = hub.core_client.snapshot().await;
    PeerStatusInfo {
        core_id: cid,
        name: snap.core_name.clone().unwrap_or_else(|| "local".into()),
        target: "local".into(),
        via: false,
        state: "connected".into(),
        daemon_version: Some(env!("CARGO_PKG_VERSION").to_string()),
        protocol_version: Some(3),
        protocol_mismatch: false,
        error_code: None,
        message: None,
        head_seq: hub.store.head_seq().unwrap_or(0),
        os: Some(current_os_name()),
        arch: Some(current_arch_name()),
        installed_agents: Some(probe_installed_agents_fast()),
        keeps_running_after_logout: Some(check_keeps_running_after_logout()),
        gh_authenticated: Some(check_gh_authenticated_fast()),
    }
}

pub fn check_keeps_running_after_logout() -> bool {
    #[cfg(target_os = "linux")]
    {
        if let Some(user) = std::env::var_os("USER").and_then(|s| s.into_string().ok()) {
            let p = Path::new("/var/lib/systemd/linger").join(user);
            if p.exists() {
                return true;
            }
        }
        false
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

fn resolve_effective_settings(
    hub: &Arc<Hub>,
    repo_identity: Option<&str>,
    src_cwd: &str,
    req: &StartParams,
) -> (String, String, String, bool, Vec<String>, String) {
    let settings = hub.store.get_settings_map().unwrap_or_default();
    let global = settings.get("sessionHandoff").and_then(|v| v.as_object());
    let overrides = settings
        .get("projectHandoffOverrides")
        .and_then(|v| v.as_object());

    let proj_rule = overrides.and_then(|ov| {
        if let Some(ri) = repo_identity {
            let rk = format!("remote:{}", ri);
            if let Some(found) = ov.get(&rk).and_then(|v| v.as_object()) {
                return Some(found);
            }
        }
        if let Some(canon) = crate::domain::path::canonical_folder_key(src_cwd) {
            let local_canon = format!("local::{}", canon);
            if let Some(found) = ov
                .get(&local_canon)
                .or_else(|| ov.get(&canon))
                .and_then(|v| v.as_object())
            {
                return Some(found);
            }
        }
        let local_raw = format!("local::{}", src_cwd);
        ov.get(&local_raw)
            .or_else(|| ov.get(src_cwd))
            .and_then(|v| v.as_object())
    });

    let get_str = |key: &str, def: &str| -> String {
        proj_rule
            .and_then(|m| m.get(key))
            .and_then(|v| v.as_str())
            .or_else(|| global.and_then(|m| m.get(key)).and_then(|v| v.as_str()))
            .unwrap_or(def)
            .to_string()
    };
    let get_bool = |key: &str, def: bool| -> bool {
        proj_rule
            .and_then(|m| m.get(key))
            .and_then(|v| v.as_bool())
            .or_else(|| global.and_then(|m| m.get(key)).and_then(|v| v.as_bool()))
            .unwrap_or(def)
    };
    let get_vec = |key: &str| -> Vec<String> {
        proj_rule
            .and_then(|m| m.get(key))
            .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            .or_else(|| {
                global
                    .and_then(|m| m.get(key))
                    .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            })
            .unwrap_or_default()
    };

    let mode = req.mode.clone().unwrap_or_else(|| get_str("mode", "auto"));
    let disp = req
        .source_disposition
        .clone()
        .unwrap_or_else(|| get_str("sourceDisposition", "settle_unload"));
    let scope = req
        .code_scope
        .clone()
        .unwrap_or_else(|| get_str("codeScope", "working_tree"));
    let cross = req
        .cross_agent_fallback
        .unwrap_or_else(|| get_bool("crossAgentFallback", true));
    let gi_policy = get_str("gitignoredPolicy", "prompt");
    let mut gi = if gi_policy == "exclude" {
        Vec::new()
    } else {
        get_vec("gitignoredPatterns")
    };
    if gi_policy != "exclude" {
        for extra in &req.include_gitignored {
            if !gi.contains(extra) {
                gi.push(extra.clone());
            }
        }
    }
    (mode, disp, scope, cross, gi, gi_policy)
}

fn infer_target_cwd_preview(
    peer: &Option<PeerStatusInfo>,
    src_cwd: &str,
    _branch: Option<&str>,
) -> String {
    let leaf = Path::new(src_cwd)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("workspace");
    if peer.as_ref().and_then(|p| p.os.as_deref()) == Some("windows") {
        format!("C:\\Workspaces\\{}", leaf)
    } else {
        format!("~/Workspaces/{}", leaf)
    }
}

fn is_already_gone_error(err: &str) -> bool {
    let low = err.to_ascii_lowercase();
    low.contains("not found")
        || low.contains("no running")
        || low.contains("no such")
        || low.contains("does not exist")
        || low.contains("unknown terminal")
}

async fn resolve_source_lineage_id(
    hub: &Arc<Hub>,
    sess: Option<&SessionAggregate>,
    tab_id: &str,
) -> String {
    if let Some(lin) = sess.and_then(|s| s.handoff_lineage()) {
        if let Some(id) = lin
            .lineage_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return id.to_string();
        }
        return format!(
            "{}:{}",
            lin.from_machine.trim(),
            normalize_tab_id(&lin.from_tab_id)
        );
    }
    let cid = hub.local_core_id().await;
    format!("{}:{}", cid, normalize_tab_id(tab_id))
}

fn mark_handoff_managed_worktree(
    wt_dir: &Path,
    transfer_id: &str,
    repo_identity: Option<&str>,
    lineage_id: Option<&str>,
) -> Result<(), String> {
    ensure_git_info_exclude(wt_dir, ".herdr-handoff/")?;
    let meta_dir = wt_dir.join(".herdr-handoff");
    fs::create_dir_all(&meta_dir).map_err(|e| format!("mkdir {}: {}", meta_dir.display(), e))?;
    let clean_lineage = lineage_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let clean_repo = repo_identity
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let owner_bytes = serde_json::to_vec_pretty(&json!({
        "transferId": transfer_id,
        "lineageId": clean_lineage,
        "repoIdentity": clean_repo,
    }))
    .map_err(|e| format!("serialize .owner: {}", e))?;
    write_atomic_private(&meta_dir.join(".owner"), &owner_bytes)
        .map_err(|e| format!("write .owner: {}", e))
}

async fn collect_active_worktree_cwds(hub: &Arc<Hub>) -> Vec<PathBuf> {
    let mut active = Vec::new();
    let snap = hub.core_client.snapshot().await;
    for term in snap.terminals.values() {
        if term.term_state != "finished" && !term.cwd.trim().is_empty() {
            active.push(canonicalize_path_or_self(Path::new(term.cwd.trim())));
        }
    }
    if let Ok(sessions) = hub.store.list_sessions() {
        for sess in sessions.values() {
            if sess.is_archived() || sess.is_settled() {
                continue;
            }
            if let Some(sn) = sess.snapshot()
                && !sn.cwd.trim().is_empty()
            {
                active.push(canonicalize_path_or_self(Path::new(sn.cwd.trim())));
            }
        }
    }
    active
}

fn find_clean_reusable_worktree(
    active_cwds: &[PathBuf],
    main_repo: &Path,
    branch: Option<&str>,
    expected_repo_identity: Option<&str>,
    expected_lineage_id: Option<&str>,
) -> Option<PathBuf> {
    let br = branch.map(str::trim).filter(|s| !s.is_empty())?;
    let exp_lineage = expected_lineage_id
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let exp_repo = expected_repo_identity
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let canon_main = canonicalize_path_or_self(main_repo);
    let is_managed_worktree = |cp: &Path| -> bool {
        let canon_cp = canonicalize_path_or_self(cp);
        if canon_cp == canon_main {
            return false;
        }
        if !cp.components().any(|c| c.as_os_str() == ".herdr-worktrees") {
            return false;
        }
        if active_cwds
            .iter()
            .any(|cwd| cwd == &canon_cp || cwd.starts_with(&canon_cp))
        {
            return false;
        }
        let owner_path = cp.join(".herdr-handoff/.owner");
        let Ok(bytes) = fs::read(&owner_path) else {
            return false;
        };
        let Ok(meta) = serde_json::from_slice::<Value>(&bytes) else {
            return false;
        };
        let got_lineage = meta
            .get("lineageId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if got_lineage != Some(exp_lineage) {
            return false;
        }
        let got_repo = meta
            .get("repoIdentity")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(exp) = exp_repo
            && got_repo != Some(exp)
        {
            return false;
        }
        true
    };
    let out = git_stdout(main_repo, &["worktree", "list", "--porcelain"])?;
    let mut cur_path: Option<PathBuf> = None;
    let mut cur_branch: Option<String> = None;
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            if let (Some(cp), Some(cb)) = (cur_path.take(), cur_branch.take())
                && cb == br
                && is_managed_worktree(&cp)
                && is_clean_existing_worktree(&cp)
            {
                return Some(cp);
            }
            cur_path = Some(PathBuf::from(p.trim()));
            cur_branch = None;
        } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
            cur_branch = Some(b.trim().to_string());
        }
    }
    if let (Some(cp), Some(cb)) = (cur_path, cur_branch)
        && cb == br
        && is_managed_worktree(&cp)
        && is_clean_existing_worktree(&cp)
    {
        return Some(cp);
    }
    None
}

fn configured_projects_base(hub: &Arc<Hub>) -> PathBuf {
    if let Ok(settings) = hub.store.get_settings_map()
        && let Some(raw) = settings
            .get("projectsBaseDir")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        && let Some(expanded) = crate::domain::path::expand_tilde_nonempty(raw)
    {
        return expanded;
    }
    home_dir().join("Workspaces")
}

fn default_target_repo_path(hub: &Arc<Hub>, space_name: &str, space_folder: &str) -> PathBuf {
    let folder_name = Path::new(space_folder)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .or_else(|| Some(space_name).filter(|s| !s.is_empty()))
        .unwrap_or("workspace");
    configured_projects_base(hub).join(sanitize_filename(folder_name))
}

fn default_target_non_git_path(hub: &Arc<Hub>, space_name: &str, src_cwd: &str) -> PathBuf {
    let folder_name = Path::new(src_cwd)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(space_name);
    configured_projects_base(hub).join(sanitize_filename(folder_name))
}

fn transfer_work_dir(state_dir: &Path, transfer_id: &str) -> PathBuf {
    state_dir
        .join("handoff-transfers")
        .join(sanitize_filename(transfer_id))
}

fn load_target_rollback(state_dir: &Path, transfer_id: &str) -> TargetRollbackRecord {
    let p = transfer_work_dir(state_dir, transfer_id).join("rollback.json");
    fs::read(&p)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| TargetRollbackRecord {
            transfer_id: transfer_id.to_string(),
            ..Default::default()
        })
}

fn save_target_rollback(
    state_dir: &Path,
    transfer_id: &str,
    rb: &TargetRollbackRecord,
) -> Result<(), String> {
    let dir = transfer_work_dir(state_dir, transfer_id);
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {}", dir.display(), e))?;
    let b = serde_json::to_vec_pretty(rb).map_err(|e| format!("serialize rollback.json: {}", e))?;
    write_atomic_private(&dir.join("rollback.json"), &b)
        .map_err(|e| format!("write rollback.json: {}", e))
}

fn cleanup_relay_artifacts(state_dir: &Path, transfer_id: &str) {
    let dir = transfer_work_dir(state_dir, transfer_id);
    let Ok(rd) = fs::read_dir(&dir) else {
        return;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("relay_"))
        {
            let _ = fs::remove_file(p);
        }
    }
}

fn spawn_source_finalize_recovery(hub: Arc<Hub>, transfer_id: String) {
    tokio::spawn(async move {
        let pending_path = transfer_work_dir(&hub.paths.state_dir, &transfer_id)
            .join("pending_source_finalize.json");
        for delay_secs in [1u64, 5, 15, 30] {
            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
            let has_db_pending = hub
                .store
                .get_handoff_transfer(&transfer_id)
                .ok()
                .flatten()
                .is_some_and(|tr| {
                    tr.status != "completed"
                        && tr.status != "cancelled"
                        && tr.pending_source_finalize.is_some()
                });
            if !has_db_pending && !pending_path.is_file() {
                break;
            }
            if hub
                .handoff
                .retry_pending_source_finalize(&hub, &transfer_id)
                .await
                .is_ok()
            {
                break;
            }
        }
    });
}

/// The target has the thread, and the source does not know it yet.
fn source_unfinished(hub: &Hub, tr: &HandoffTransferView) -> bool {
    tr.target_tab_id.is_some()
        && (tr.pending_source_finalize.is_some()
            || transfer_work_dir(&hub.paths.state_dir, &tr.id)
                .join("pending_source_finalize.json")
                .is_file())
}

/// Identifies a machine under every name it had: a peer by its Core, also when it was renamed.
async fn machine_key(hub: &Arc<Hub>, core_id: Option<&str>, name: &str) -> String {
    if is_machine_local(hub, name).await {
        return "local".into();
    }
    match core_id {
        Some(core_id) => core_id.into(),
        None => hub.peer_core_id(name).await.unwrap_or_else(|| name.into()),
    }
}

async fn machine_core_id(hub: &Arc<Hub>, name: &str) -> Option<String> {
    if is_machine_local(hub, name).await {
        return Some(hub.local_core_id().await);
    }
    hub.peer_core_id(name).await
}

/// This daemon's name for a machine that the daemon running the handoff calls `name`.
async fn own_machine_name(hub: &Arc<Hub>, core_id: Option<&str>, name: &str) -> String {
    let own = match core_id {
        Some(core_id) => hub.peer_name(core_id).await,
        None => None,
    };
    own.unwrap_or_else(|| name.into())
}

async fn source_key(hub: &Arc<Hub>, tr: &HandoffTransferView) -> String {
    machine_key(hub, tr.src_core_id.as_deref(), &tr.src_machine).await
}

/// The handoffs of the same thread that were started after `tr`.
async fn later_handoffs(hub: &Arc<Hub>, tr: &HandoffTransferView) -> Vec<HandoffTransferView> {
    let key = source_key(hub, tr).await;
    let mut later = Vec::new();
    for other in hub.store.later_handoff_transfers(tr).unwrap_or_default() {
        if source_key(hub, &other).await == key {
            later.push(other);
        }
    }
    later
}

/// An older daemon stored only the names of the machines, and a name can belong to another machine by
/// now. So only a connected `machine` that shows the thread becomes the source. Tab ids are random,
/// except those of adopted terminals, which every Core counts from the start: there the space has to
/// match too. `None` when that cannot be told.
async fn learn_source(hub: &Arc<Hub>, tr: &mut HandoffTransferView, machine: &str) -> Option<bool> {
    let tab_id = normalize_tab_id(&tr.src_tab_id);
    let thread = hub.peer_session(machine, &tab_id).await??;
    if tab_id.starts_with(ADOPTED_TAB_PREFIX) && thread.space_id != tr.src_space_id {
        return if machine == tr.src_machine {
            None
        } else {
            Some(false)
        };
    }
    tr.src_core_id = Some(hub.peer_core_id(machine).await?);
    tr.src_machine = machine.into();
    Some(true)
}

/// Removes the copy that a failed handoff may have left on its target. When the user removed the
/// target from Core's machines, nothing here reaches a copy on it any more, so that is no failure:
/// the answer says so for the log. An offline or renamed machine is still listed. Only done when the
/// user wants a new handoff: a machine that is added again before that is still protected.
async fn remove_target_copy(
    hub: &Arc<Hub>,
    tr: &HandoffTransferView,
) -> Result<Option<String>, RpcErr> {
    let target = &tr.target_machine;
    let refused = |text: String| RpcErr::new("target_rollback_unconfirmed", text);
    let text =
        |machine: &Value, key: &str| machine.get(key).and_then(Value::as_str).map(str::to_string);
    let target_is_local = target == LOCAL_MACHINE;
    if target_is_local || tr.target_core_id.is_some() {
        let Err(err) = rollback_peer_or_local(hub, target, &tr.id).await else {
            return Ok(None);
        };
        // A machine that was set up again can have another id under its name.
        let is_target = |machine: &Value| {
            text(machine, "name").as_ref() == Some(target)
                || text(machine, "id") == tr.target_core_id
        };
        return match hub.core_client.read_machines().await {
            Ok(machines) if !target_is_local && !machines.iter().any(is_target) => {
                Ok(Some(format!(
                    "{target} was removed from the machines. A copy of the thread that it may have stays there"
                )))
            }
            _ => Err(refused(format!(
                "{target} may already have a copy of this thread, and removing it failed: {}. Bring {target} online and try again. If it is gone for good, remove {target} under Machines in Settings > System",
                err.message
            ))),
        };
    }
    // An older daemon stored only the name of the target, which can be another machine by now. So
    // every machine is asked. Only the target has something to undo, and the source, which must not
    // be restored before that.
    let source = &tr.src_machine;
    let source_is_local = source == LOCAL_MACHINE;
    if !source_is_local && tr.src_core_id.is_none() {
        return Err(refused(format!(
            "{target} may have a copy of this thread, but it is not certain that {source} is still the machine that the thread is on. Bring that machine online and switch the thread again from there"
        )));
    }
    let machines = hub.core_client.read_machines().await.map_err(|err| {
        refused(format!(
            "{target} may have a copy of this thread, and the machines could not be read: {err}. Try again"
        ))
    })?;
    let ask = async |name: &str| {
        let Err(err) = rollback_peer_or_local(hub, name, &tr.id).await else {
            return Ok(());
        };
        if name != target && err.code == "peer_not_installed" {
            return Ok(());
        }
        Err(refused(format!(
            "An earlier handoff to {target} may have left a copy of this thread. Machines can have been renamed since, so {name} has to confirm that it has none, and that failed: {}. Bring {name} online and try again. If it is gone for good, remove {name} under Machines in Settings > System",
            err.message
        )))
    };
    // It could store this machine as a target by its name or Core id, and Core need not list it.
    let mut target_is_listed = is_machine_local(hub, target).await;
    if !source_is_local {
        ask(LOCAL_MACHINE).await?;
    }
    for machine in &machines {
        let (Some(id), Some(name)) = (text(machine, "id"), text(machine, "name")) else {
            continue;
        };
        target_is_listed |= name == *target;
        let is_source = if source_is_local {
            is_machine_local(hub, &id).await || is_machine_local(hub, &name).await
        } else {
            name == *source || tr.src_core_id.as_ref() == Some(&id)
        };
        let is_temporary = machine.get("temporary").and_then(Value::as_bool) == Some(true);
        if is_source || (is_temporary && name != *target) {
            continue;
        }
        ask(&name).await?;
    }
    Ok((!target_is_listed).then(|| {
        format!(
            "{target} is not one of the machines any more, and none of them has a copy of the thread. If {target} was removed, a copy stays there"
        )
    }))
}

/// Gives a failed handoff the current names of its machines, which its Retry reaches them by.
async fn follow_machine_names(hub: &Arc<Hub>, tr: &mut HandoffTransferView) {
    async fn follow(hub: &Hub, core_id: Option<&str>, name: &mut String) -> bool {
        let Some(id) = core_id else {
            return false;
        };
        match hub.peer_name(id).await {
            Some(current) if current != *name => {
                *name = current;
                true
            }
            _ => false,
        }
    }
    let src = if tr.src_core_id.is_none() && tr.src_machine != LOCAL_MACHINE {
        let machine = tr.src_machine.clone();
        learn_source(hub, tr, &machine).await == Some(true)
    } else {
        follow(hub, tr.src_core_id.as_deref(), &mut tr.src_machine).await
    };
    let target = follow(hub, tr.target_core_id.as_deref(), &mut tr.target_machine).await;
    if src || target {
        store_machines(hub, tr).await;
    }
}

async fn store_machines(hub: &Arc<Hub>, tr: &HandoffTransferView) {
    // The rest of the row can have changed meanwhile.
    if let Ok(Some(mut stored)) = hub.store.get_handoff_transfer(&tr.id) {
        stored.src_machine.clone_from(&tr.src_machine);
        stored.src_core_id.clone_from(&tr.src_core_id);
        stored.target_machine.clone_from(&tr.target_machine);
        stored.target_core_id.clone_from(&tr.target_core_id);
        if hub
            .store
            .update_failed_handoff_transfer(&stored)
            .unwrap_or(false)
        {
            emit_transfer_event(hub, &stored).await;
        }
    }
}

/// A thread can move, be deleted or be archived long after its handoff failed, also on a peer.
fn spawn_failure_watch(hub: Arc<Hub>) {
    let mut events = hub.events.subscribe();
    let mut shutdown = hub.subscribe_shutdown();
    tokio::spawn(async move {
        hub.handoff.end_settled_failures(&hub).await;
        loop {
            let event = tokio::select! {
                _ = shutdown.changed() => break,
                event = events.recv() => event,
            };
            let relevant = match event {
                Ok(env) => match &env.event {
                    DomainEvent::SessionUpserted { session, .. } => {
                        session.shelf == "archived"
                            || session
                                .handoff_lineage
                                .as_ref()
                                .is_some_and(|l| l.to_machine.is_some())
                    }
                    DomainEvent::StatePatch { kind, .. } => {
                        matches!(kind.as_str(), "upsert_session" | "remove_session")
                    }
                    // A peer that is connected again has a current state.
                    DomainEvent::PeerStatusChanged(_)
                    | DomainEvent::SessionRemoved { .. }
                    | DomainEvent::StateSnapshot { .. }
                    | DomainEvent::MachinesUpdated { .. } => true,
                    _ => false,
                },
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => true,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            if relevant {
                hub.handoff.end_settled_failures(&hub).await;
            }
        }
    });
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "item".into()
    } else {
        cleaned
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(LUT[(b >> 4) as usize] as char);
        s.push(LUT[(b & 0x0f) as usize] as char);
    }
    s
}

#[allow(clippy::too_many_arguments)]
async fn pull_remote_artifact_to_local(
    hub: &Arc<Hub>,
    src_machine: &str,
    transfer_id: &str,
    kind: &str,
    total_bytes: u64,
    expected_sha: &str,
    dst_path: &Path,
    rt: &Arc<TransferRuntime>,
    view: &mut HandoffTransferView,
) -> Result<(), String> {
    if let Some(parent) = dst_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let tmp_path = dst_path.with_extension("part");
    let mut out = Vec::with_capacity(total_bytes as usize);
    let mut offset = 0u64;
    loop {
        check_not_cancelled(rt)?;
        let res = hub
            .call_peer_domain_request(
                src_machine,
                DomainRequest::HandoffPeerCapture {
                    target: TargetSpec {
                        target_core: None,
                        machine: Some(src_machine.to_string()),
                    },
                    payload: json!({
                        "action": "read_chunk",
                        "transferId": transfer_id,
                        "kind": kind,
                        "offset": offset,
                        "len": STREAM_CHUNK_SIZE,
                    }),
                },
            )
            .await
            .map_err(|e| e.message)?;
        let hex_data = res.get("dataHex").and_then(|v| v.as_str()).unwrap_or("");
        let is_last = res.get("isLast").and_then(|v| v.as_bool()).unwrap_or(true);
        let chunk = decode_hex_str(hex_data)?;
        offset += chunk.len() as u64;
        view.bytes_sent = view.bytes_sent.saturating_add(chunk.len() as u64);
        out.extend_from_slice(&chunk);
        if is_last || chunk.is_empty() {
            break;
        }
    }
    let actual_sha = stream::sha256_hex(&out);
    if !expected_sha.is_empty() && actual_sha != expected_sha {
        return Err(format!(
            "SHA-256 mismatch pulling {}: expected {}, got {}",
            kind, expected_sha, actual_sha
        ));
    }
    write_atomic_private(&tmp_path, &out)
        .map_err(|e| format!("write {}: {}", tmp_path.display(), e))?;
    fs::rename(&tmp_path, dst_path).map_err(|e| format!("rename {}: {}", dst_path.display(), e))?;
    Ok(())
}

async fn send_bytes_via_stage_chunks(
    hub: &Arc<Hub>,
    dst_machine: &str,
    token: &str,
    bytes: &[u8],
    rt: &Arc<TransferRuntime>,
    view: &mut HandoffTransferView,
) -> Result<(), String> {
    let mut offset = 0usize;
    if bytes.is_empty() {
        return Ok(());
    }
    while offset < bytes.len() {
        check_not_cancelled(rt)?;
        let end = (offset + STREAM_CHUNK_SIZE).min(bytes.len());
        let chunk = &bytes[offset..end];
        let is_last = end >= bytes.len();
        hub.call_peer_domain_request(
            dst_machine,
            DomainRequest::HandoffPeerStageChunk {
                target: TargetSpec {
                    target_core: None,
                    machine: Some(dst_machine.to_string()),
                },
                token: token.to_string(),
                offset: offset as u64,
                data_hex: hex_encode(chunk),
                is_last,
            },
        )
        .await
        .map_err(|e| format!("stage_chunk on {}: {}", dst_machine, e.message))?;
        view.bytes_sent = view.bytes_sent.saturating_add(chunk.len() as u64);
        offset = end;
    }
    Ok(())
}

fn decode_hex_str(hex: &str) -> Result<Vec<u8>, String> {
    let b = hex.as_bytes();
    if !b.len().is_multiple_of(2) {
        return Err("odd hex length".into());
    }
    let mut out = Vec::with_capacity(b.len() / 2);
    for i in (0..b.len()).step_by(2) {
        let hi = hex_nibble(b[i]).ok_or_else(|| "invalid hex".to_string())?;
        let lo = hex_nibble(b[i + 1]).ok_or_else(|| "invalid hex".to_string())?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::DaemonPaths;
    use crate::core_client::CoreClient;
    use crate::protocol::EventBus;
    use crate::store::Store;
    use crate::store::ThreadPr;
    use crate::workers::git_pr::GitPrWorker;
    use agents::{rewrite_codex_rollout, transform_claude_jsonl};
    use stream::{ArchiveEntrySpec, pack_tar_gz, unpack_tar_gz_safe};

    fn run_git(dir: &Path, args: &[&str]) {
        let st = std::process::Command::new("git")
            .args(["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Keep Test")
            .env("GIT_AUTHOR_EMAIL", "test@keep.local")
            .env("GIT_COMMITTER_NAME", "Keep Test")
            .env("GIT_COMMITTER_EMAIL", "test@keep.local")
            .status()
            .expect("spawn git");
        assert!(st.success(), "git {:?} failed", args);
    }

    #[tokio::test]
    async fn git_bundle_zero_mutation_preserves_index_worktree_untracked_and_reuses_clean_wt() {
        let tmp = tempfile::tempdir().unwrap();
        let src_repo = tmp.path().join("src_repo");
        let dst_repo = tmp.path().join("dst_repo");
        fs::create_dir_all(&src_repo).unwrap();
        run_git(&src_repo, &["init", "--initial-branch=main"]);
        fs::write(src_repo.join("base.txt"), "v1\n").unwrap();
        run_git(&src_repo, &["add", "base.txt"]);
        run_git(&src_repo, &["commit", "-m", "init"]);

        // Dirty tracked + staged index diff + untracked + .env secret
        fs::write(src_repo.join("base.txt"), "v2-worktree\n").unwrap();
        fs::write(src_repo.join("staged.txt"), "staged-content\n").unwrap();
        run_git(&src_repo, &["add", "staged.txt"]);
        fs::write(src_repo.join("new_untracked.txt"), "hello untracked\n").unwrap();
        fs::write(src_repo.join(".gitignore"), ".env\n").unwrap();
        fs::write(src_repo.join(".env"), "API_KEY=secret\n").unwrap();

        let status_before = git_stdout(&src_repo, &["status", "--porcelain=v1"]).unwrap();

        let bundle_path = tmp.path().join("cap.bundle");
        let gi_path = tmp.path().join("gi.tar.gz");
        let gm = capture_git_bundle_zero_mutation(
            &src_repo,
            "hoff_test1",
            "working_tree",
            Some("main".into()),
            Some("github.com/test/repo".into()),
            &[],
            &bundle_path,
        )
        .expect("capture bundle");
        assert!(!gm.bundle_skipped);
        assert!(bundle_path.is_file());

        // Source working tree & index MUST be 100% untouched (Zero-Mutation)
        let status_after = git_stdout(&src_repo, &["status", "--porcelain=v1"]).unwrap();
        assert_eq!(status_before, status_after);

        let gi_res = pack_selected_gitignored(&src_repo, &[".env".into()], &gi_path).unwrap();
        assert!(gi_res.is_some());

        // Restore onto empty target repo
        fs::create_dir_all(&dst_repo).unwrap();
        git_bundle::init_empty_repo(&dst_repo).unwrap();
        let wt_pref = tmp.path().join(".herdr-worktrees").join("dst_wt");
        let restored = restore_git_bundle_on_target(
            &dst_repo,
            &wt_pref,
            None,
            &gm,
            Some(&bundle_path),
            Some(&gi_path),
            "macbook",
        )
        .expect("restore on target");

        assert_eq!(
            fs::read_to_string(restored.join("base.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "v2-worktree\n"
        );
        assert_eq!(
            fs::read_to_string(restored.join("staged.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "staged-content\n"
        );
        assert_eq!(
            fs::read_to_string(restored.join("new_untracked.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "hello untracked\n"
        );
        assert_eq!(
            fs::read_to_string(restored.join(".env"))
                .unwrap()
                .replace("\r\n", "\n"),
            "API_KEY=secret\n"
        );

        // Verify 1-RTT filter_existing_shas finds HEAD after restore
        let cands = collect_candidate_shas(&src_repo);
        assert!(!cands.is_empty());
        let have = filter_existing_shas(&restored, &cands).await;
        assert!(have.contains(&gm.head_sha));

        // Main checkout must never be returned by find_clean_reusable_worktree; only managed .herdr-worktrees worktree
        run_git(&restored, &["checkout", "--", "base.txt"]);
        run_git(&restored, &["reset", "HEAD", "staged.txt"]);
        let _ = fs::remove_file(restored.join("staged.txt"));
        let _ = fs::remove_file(restored.join("new_untracked.txt"));
        let _ = fs::remove_file(restored.join(".gitignore"));
        let _ = fs::remove_file(restored.join(".env"));
        assert!(
            find_clean_reusable_worktree(&[], &dst_repo, Some("main"), None, Some("lin_t1"))
                .is_none(),
            "F2: Main checkout on main must never be reused"
        );
        let wt_br = git_stdout(&restored, &["branch", "--show-current"]).unwrap();
        assert!(
            find_clean_reusable_worktree(&[], &dst_repo, Some(&wt_br), None, Some("lin_t1"))
                .is_none(),
            "F2: Worktree without handoff .owner marker must never be reused"
        );
        mark_handoff_managed_worktree(
            &restored,
            "hoff_t1",
            Some("github.com/test/repo"),
            Some("lin_t1"),
        )
        .unwrap();
        let reused = find_clean_reusable_worktree(
            &[],
            &dst_repo,
            Some(&wt_br),
            Some("github.com/test/repo"),
            Some("lin_t1"),
        );
        assert_eq!(
            reused.map(|p| canonicalize_path_or_self(&p)),
            Some(canonicalize_path_or_self(&restored))
        );
    }

    #[tokio::test]
    async fn git_bundle_incremental_dirty_restore_when_target_already_has_head() {
        let tmp = tempfile::tempdir().unwrap();
        let src_repo = tmp.path().join("src");
        let dst_repo = tmp.path().join("dst");
        fs::create_dir_all(&src_repo).unwrap();
        run_git(&src_repo, &["init", "--initial-branch=main"]);
        run_git(&src_repo, &["config", "user.email", "qa@example.com"]);
        run_git(&src_repo, &["config", "user.name", "QA"]);
        run_git(&src_repo, &["config", "commit.gpgsign", "false"]);
        fs::write(src_repo.join("app.txt"), "base\n").unwrap();
        run_git(&src_repo, &["add", "app.txt"]);
        run_git(&src_repo, &["commit", "-m", "init"]);

        // Mirror base commit onto dst_repo so target already holds head_sha
        run_git(
            tmp.path(),
            &[
                "clone",
                src_repo.to_str().unwrap(),
                dst_repo.to_str().unwrap(),
            ],
        );
        run_git(&src_repo, &["config", "user.email", "qa@example.com"]);
        fs::write(src_repo.join("app.txt"), "dirty-mod\n").unwrap();
        fs::write(src_repo.join("fresh.txt"), "untracked\n").unwrap();

        let cands = collect_candidate_shas(&src_repo);
        let have = filter_existing_shas(&dst_repo, &cands).await;
        assert!(!have.is_empty());

        let bundle_path = tmp.path().join("inc.bundle");
        let gm = capture_git_bundle_zero_mutation(
            &src_repo,
            "hoff_inc1",
            "working_tree",
            Some("main".into()),
            Some("github.com/test/repo".into()),
            &have,
            &bundle_path,
        )
        .expect("capture incremental dirty bundle");
        assert!(!gm.bundle_skipped);

        let wt_pref = tmp.path().join("dst_wt");
        let restored = restore_git_bundle_on_target(
            &dst_repo,
            &wt_pref,
            None,
            &gm,
            Some(&bundle_path),
            None,
            "macbook",
        )
        .expect("incremental dirty restore must succeed even when ^head_sha omitted refs/.../head");
        assert_eq!(
            fs::read_to_string(restored.join("app.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "dirty-mod\n"
        );
        assert_eq!(
            fs::read_to_string(restored.join("fresh.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "untracked\n"
        );
    }

    #[test]
    fn stream_pack_unpack_and_token_verification() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("src");
        let dst_dir = tmp.path().join("dst");
        fs::create_dir_all(&src_dir).unwrap();
        let f1 = src_dir.join("session.jsonl");
        fs::write(&f1, "{\"type\":\"user\",\"content\":\"hi\"}\n").unwrap();
        let tgz = tmp.path().join("payload.tar.gz");
        let (sz, sha) = pack_tar_gz(
            &[ArchiveEntrySpec {
                rel_path: "sub/session.jsonl".into(),
                src_path: f1,
                mode: 0o600,
            }],
            &tgz,
        )
        .unwrap();
        assert!(sz > 0);

        let rec = prepare_stream_token(tmp.path(), "hoff_s1", "agent.tar.gz", &sha, sz).unwrap();
        let raw = fs::read(&tgz).unwrap();
        let (written, done) =
            append_stream_chunk(tmp.path(), &rec.token, 0, &hex_encode(&raw), true).unwrap();
        assert_eq!(written, sz);
        assert!(done);

        let unpacked =
            unpack_tar_gz_safe(&PathBuf::from(&rec.staged_path), &dst_dir, Some(0o600)).unwrap();
        assert_eq!(unpacked.len(), 1);
        assert_eq!(
            fs::read_to_string(dst_dir.join("sub/session.jsonl")).unwrap(),
            "{\"type\":\"user\",\"content\":\"hi\"}\n"
        );
    }

    #[test]
    fn claude_jsonl_strips_thinking_on_cross_os_and_codex_uses_fresh_uuidv7() {
        let tmp = tempfile::tempdir().unwrap();
        let src_c = tmp.path().join("claude.jsonl");
        let dst_c = tmp.path().join("claude_out.jsonl");
        fs::write(
            &src_c,
            r#"{"type":"assistant","cwd":"/Users/alice/repo","slug":"my-plan","message":{"content":[{"type":"thinking","thinking":"secret"},{"type":"tool_use","name":"mcp__linear__list"},{"type":"text","text":"done"}]}}
"#,
        )
        .unwrap();
        let (slugs, mcps) = transform_claude_jsonl(
            &src_c,
            &dst_c,
            "/Users/alice/repo",
            "/home/alice/repo",
            true,
        )
        .unwrap();
        assert_eq!(slugs, vec!["my-plan".to_string()]);
        assert_eq!(mcps, vec!["linear".to_string()]);
        let out_c = fs::read_to_string(&dst_c).unwrap();
        assert!(!out_c.contains("\"thinking\""));
        assert!(out_c.contains("/home/alice/repo"));

        let src_x = tmp.path().join("rollout.jsonl");
        let dst_x = tmp.path().join("rollout_out.jsonl");
        fs::write(
            &src_x,
            r#"{"type":"session_meta","payload":{"id":"old-id","cwd":"/Users/alice/repo"}}
{"type":"event_msg","payload":{"cwd":"/Users/alice/repo"}}
"#,
        )
        .unwrap();
        let new_uuid = uuid::Uuid::now_v7().to_string();
        rewrite_codex_rollout(&src_x, &dst_x, &new_uuid, "/Users/alice/repo", "/srv/repo").unwrap();
        let out_x = fs::read_to_string(&dst_x).unwrap();
        assert!(out_x.contains(&new_uuid));
        assert!(!out_x.contains("old-id"));
        assert!(out_x.contains("/srv/repo"));
    }

    #[test]
    fn preflight_detects_offline_busy_and_windows_path_hazards() {
        let tmp = tempfile::tempdir().unwrap();
        let rep = evaluate_preflight(
            "tb1",
            "local",
            "gpu-box",
            None,
            "macos",
            tmp.path(),
            "claude",
            "auto",
            "settle_unload",
            "working_tree",
            true,
            None,
            true,
            1,
            &["figma".into()],
            "~/Workspaces/app".into(),
            false,
            None,
            &["docs/report:2026.md".into()],
            &[],
        );
        assert!(!rep.can_move);
        assert!(rep.issues.iter().any(|i| i.code == "target_offline"));
        assert!(rep.issues.iter().any(|i| i.code == "session_busy"));
        assert!(
            rep.issues
                .iter()
                .any(|i| i.code == "session_busy" && i.detail.contains("working child subagents"))
        );
    }

    fn make_handoff_test_hub(tmp: &tempfile::TempDir) -> Arc<Hub> {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let core_client = CoreClient::new(PathBuf::from("/nonexistent/core.sock"));
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let mut paths = DaemonPaths::resolve(Some("test-hoff"), Some(0));
        paths.state_dir = tmp.path().join("state");
        paths.app_home = tmp.path().to_path_buf();
        fs::create_dir_all(&paths.state_dir).unwrap();

        Arc::new(Hub::new_for_test(paths, store, core_client, git_pr, events))
    }

    #[tokio::test]
    async fn handoff_manager_cancel_locked_at_stage_4_and_banner_dismiss() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let store = Arc::clone(&hub.store);

        // Insert a Stage 4 commit-locked transfer -> cancel MUST fail with commit_boundary_locked
        let tr_locked = HandoffTransferView {
            id: "hoff_locked_1".into(),
            src_tab_id: "tb1".into(),
            src_space_id: "sp1".into(),
            src_machine: "local".into(),
            target_machine: "srv".into(),
            agent: "claude".into(),
            target_agent: "claude".into(),
            title: "Test".into(),
            mode: "auto".into(),
            method: "native".into(),
            status: "running".into(),
            stage_idx: 3,
            stage_pct: 50,
            commit_locked: true,
            started_at_ms: 1000,
            updated_at_ms: 1000,
            ..Default::default()
        };
        store.upsert_handoff_transfer(&tr_locked).unwrap();
        let err = hub
            .handoff
            .cancel(&hub, "hoff_locked_1")
            .await
            .expect_err("Stage 4 cancel must be rejected");
        assert_eq!(err.code, "commit_boundary_locked");

        // Stage < 3 transfer -> cancel marks cancelled cleanly
        let tr_early = HandoffTransferView {
            id: "hoff_early_1".into(),
            stage_idx: 1,
            commit_locked: false,
            ..tr_locked
        };
        store.upsert_handoff_transfer(&tr_early).unwrap();
        let ok_res = hub.handoff.cancel(&hub, "hoff_early_1").await.unwrap();
        assert_eq!(ok_res["transfer"]["status"], "cancelled");

        // Seed a session with Option A handoffBanner and dismiss it cleanly
        let agg = SessionAggregate::new_default("tb_ban", 1000);
        store.upsert_session(&agg).unwrap();
        let guard = hub.tab_locks.lock("tb_ban").await;
        let ctx = TransitionCtx {
            now_ms: 1001,
            working_hysteresis_ms: crate::domain::session::DEFAULT_WORKING_HYSTERESIS_MS,
            snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::Never,
            auto_await_children: false,
        };
        hub.coordinator
            .apply_locked(&guard, "tb_ban", MutationPolicy::ExistingOnly, &ctx, |_| {
                Ok((
                    None,
                    SessionEvent::SetHandoffMeta {
                        handoff_lineage: None,
                        handoff_banner: Some(Some(HandoffBanner {
                            tone: "info".into(),
                            method: "handoff_md".into(),
                            from_machine: "mac".into(),
                            from_core_id: None,
                            to_machine: "local".into(),
                            fallback_reason: Some("cross_agent:agy->claude".into()),
                            dismissed: false,
                        })),
                    },
                ))
            })
            .await
            .unwrap();
        drop(guard);

        let dis = hub.handoff.dismiss_banner(&hub, "tb_ban").await.unwrap();
        assert_eq!(dis["changed"], true);
        assert_eq!(dis["session"]["handoffBanner"]["dismissed"], true);

        // Regression check: resolve_effective_settings honors `local::<path>` override keys saved by Settings UI
        let ov_path = tmp.path().join("proj-ov");
        fs::create_dir_all(&ov_path).unwrap();
        let canon = canonicalize_path_or_self(&ov_path)
            .to_string_lossy()
            .into_owned();
        hub.store
            .update_settings_patch(
                serde_json::json!({
                    "projectHandoffOverrides": {
                        format!("local::{}", canon): {
                            "mode": "handoff_only",
                            "codeScope": "committed_only"
                        }
                    }
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();
        let (eff_mode, _disp, eff_scope, _cross, _gi, eff_gi_policy) = resolve_effective_settings(
            &hub,
            None,
            &ov_path.to_string_lossy(),
            &StartParams::default(),
        );
        assert_eq!(eff_mode, "handoff_only");
        assert_eq!(eff_scope, "committed_only");
        assert_eq!(eff_gi_policy, "prompt");

        // Verify gitignoredPolicy="exclude" suppresses include_gitignored
        let excl_start = StartParams {
            include_gitignored: vec![".env".into()],
            ..Default::default()
        };
        hub.store
            .update_settings_patch(
                serde_json::json!({
                    "sessionHandoff": { "gitignoredPolicy": "exclude" }
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();
        let (_m2, _d2, _s2, _c2, eff_gi2, eff_gi_policy2) =
            resolve_effective_settings(&hub, None, &ov_path.to_string_lossy(), &excl_start);
        assert_eq!(eff_gi_policy2, "exclude");
        assert!(eff_gi2.is_empty());
    }

    #[tokio::test]
    async fn filter_existing_shas_excludes_detached_head_unreferenced_commits() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("base.txt"), "base\n").unwrap();
        run_git(&repo, &["add", "base.txt"]);
        run_git(&repo, &["commit", "-m", "base"]);
        let main_sha = git_bundle::collect_candidate_shas(&repo)
            .into_iter()
            .next()
            .unwrap();

        // Create a detached commit with no ref in refs/* pointing to it
        run_git(&repo, &["checkout", "--orphan", "temp-orphan"]);
        fs::write(repo.join("base.txt"), "orphan\n").unwrap();
        run_git(&repo, &["add", "base.txt"]);
        run_git(&repo, &["commit", "-m", "orphan"]);
        run_git(&repo, &["checkout", "--detach"]);
        run_git(&repo, &["branch", "-D", "temp-orphan"]);
        let detached_sha = git_bundle::collect_candidate_shas(&repo)
            .into_iter()
            .next()
            .unwrap();
        assert_ne!(detached_sha, main_sha);

        let have =
            git_bundle::filter_existing_shas(&repo, &[main_sha.clone(), detached_sha.clone()])
                .await;
        assert!(have.contains(&main_sha));
        assert!(
            !have.contains(&detached_sha),
            "detached-HEAD commit without any ref in refs/* must be excluded so git fetch never rejects incremental bundles"
        );
    }

    #[test]
    fn omp_fallback_discover_finds_both_relative_and_abs_buckets() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let work = home.join("work/qa-repo");
        fs::create_dir_all(&work).unwrap();
        let canon = crate::domain::path::clean_display_path(&canonicalize_path_or_self(&work));
        let abs_bucket = agents::encode_omo_bucket(&canon);
        let sess_dir = home.join(".omp/agent/sessions").join(abs_bucket);
        fs::create_dir_all(&sess_dir).unwrap();
        let transcript = sess_dir.join("2026-12-11T00-00-00-000Z_test-omp-sid.jsonl");
        fs::write(
            &transcript,
            "{\"type\":\"session\",\"id\":\"test-omp-sid\"}\n",
        )
        .unwrap();

        let (sid, path) =
            agents::find_omp_transcript_in_home(&home, &canon, "").expect("discover omp");
        assert_eq!(sid, "test-omp-sid");
        assert!(path.ends_with("2026-12-11T00-00-00-000Z_test-omp-sid.jsonl"));
    }

    #[tokio::test]
    async fn find_local_repo_for_identity_returns_main_worktree_root_never_dot_git() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let base = tmp.path().join("work");
        let main_repo = base.join("demo-repo");
        fs::create_dir_all(&main_repo).unwrap();
        run_git(&main_repo, &["init", "-b", "main"]);
        fs::write(main_repo.join("a.txt"), "hi\n").unwrap();
        run_git(&main_repo, &["add", "a.txt"]);
        run_git(&main_repo, &["commit", "-m", "init"]);

        let wt_dir = base.join(".herdr-worktrees/demo-wt");
        fs::create_dir_all(wt_dir.parent().unwrap()).unwrap();
        run_git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "wt-branch",
                wt_dir.to_str().unwrap(),
            ],
        );

        let canon_main = canonicalize_path_or_self(&main_repo);
        let canon_wt = canonicalize_path_or_self(&wt_dir);
        hub.store
            .upsert_git_cache(&crate::protocol::domain::GitInfoRecord {
                cwd: canon_wt.to_string_lossy().into_owned(),
                is_git: true,
                root: canon_wt.to_string_lossy().into_owned(),
                repo_identity: Some("github.com/test/demo-repo".into()),
                is_worktree: true,
                ..Default::default()
            })
            .unwrap();
        // Also seed an accidental `.git` cache entry to verify it is always ignored
        let dot_git = main_repo.join(".git");
        hub.store
            .upsert_git_cache(&crate::protocol::domain::GitInfoRecord {
                cwd: dot_git.to_string_lossy().into_owned(),
                is_git: true,
                root: dot_git.to_string_lossy().into_owned(),
                repo_identity: Some("github.com/test/demo-repo".into()),
                ..Default::default()
            })
            .unwrap();

        let resolved = hub
            .handoff
            .find_local_repo_for_identity(&hub, Some("github.com/test/demo-repo"))
            .expect("resolve main worktree root");
        assert_eq!(canonicalize_path_or_self(&resolved), canon_main);
        assert_ne!(resolved.file_name().and_then(|n| n.to_str()), Some(".git"));
    }

    #[test]
    fn restore_git_bundle_preserves_existing_unchecked_out_branch_f1() {
        let tmp = tempfile::tempdir().unwrap();
        let src_repo = tmp.path().join("src");
        let dst_repo = tmp.path().join("dst");
        fs::create_dir_all(&src_repo).unwrap();
        run_git(&src_repo, &["init", "-b", "main"]);
        run_git(&src_repo, &["config", "user.email", "qa@example.com"]);
        run_git(&src_repo, &["config", "user.name", "QA"]);
        run_git(&src_repo, &["config", "commit.gpgsign", "false"]);
        fs::write(src_repo.join("f.txt"), "base\n").unwrap();
        run_git(&src_repo, &["add", "f.txt"]);
        run_git(&src_repo, &["commit", "-m", "init"]);
        run_git(
            tmp.path(),
            &[
                "clone",
                src_repo.to_str().unwrap(),
                dst_repo.to_str().unwrap(),
            ],
        );

        // Target B already has local unchecked-out branch `feat/existing`
        run_git(&dst_repo, &["branch", "feat/existing"]);
        let orig_dst_sha = git_stdout(
            &dst_repo,
            &["rev-parse", "--verify", "refs/heads/feat/existing"],
        )
        .unwrap();

        // Source A advances on its own branch named `feat/existing`
        run_git(&src_repo, &["checkout", "-b", "feat/existing"]);
        fs::write(src_repo.join("f.txt"), "from-source-a\n").unwrap();
        run_git(&src_repo, &["add", "f.txt"]);
        run_git(&src_repo, &["commit", "-m", "source advance"]);

        let bundle_path = tmp.path().join("f1.bundle");
        let gm = capture_git_bundle_zero_mutation(
            &src_repo,
            "hoff_f1_1234",
            "working_tree",
            Some("feat/existing".into()),
            None,
            std::slice::from_ref(&orig_dst_sha),
            &bundle_path,
        )
        .unwrap();

        let wt_pref = tmp.path().join(".herdr-worktrees/f1-wt");
        let restored = restore_git_bundle_on_target(
            &dst_repo,
            &wt_pref,
            None,
            &gm,
            Some(&bundle_path),
            None,
            "macbook",
        )
        .expect("restore on target with existing unchecked-out branch");

        let dst_sha_after = git_stdout(
            &dst_repo,
            &["rev-parse", "--verify", "refs/heads/feat/existing"],
        )
        .unwrap();
        assert_eq!(
            dst_sha_after, orig_dst_sha,
            "F1: Target B's existing unchecked-out branch must never be overwritten by -B"
        );
        let wt_branch = git_stdout(&restored, &["branch", "--show-current"]).unwrap();
        assert!(wt_branch.starts_with("feat/existing-from-macbook-"));
        assert_eq!(
            fs::read_to_string(restored.join("f.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "from-source-a\n"
        );
    }

    #[test]
    fn find_clean_reusable_worktree_never_returns_main_checkout_f2() {
        let tmp = tempfile::tempdir().unwrap();
        let main_repo = tmp.path().join("repo");
        fs::create_dir_all(&main_repo).unwrap();
        run_git(&main_repo, &["init", "-b", "main"]);
        run_git(&main_repo, &["config", "user.email", "qa@example.com"]);
        run_git(&main_repo, &["config", "user.name", "QA"]);
        run_git(&main_repo, &["config", "commit.gpgsign", "false"]);
        fs::write(main_repo.join("a.txt"), "hi\n").unwrap();
        run_git(&main_repo, &["add", "a.txt"]);
        run_git(&main_repo, &["commit", "-m", "init"]);

        assert!(
            find_clean_reusable_worktree(&[], &main_repo, Some("main"), None, Some("lin_f2"))
                .is_none(),
            "F2: Main primary checkout must never be reused by handoff"
        );

        let managed_wt = tmp.path().join(".herdr-worktrees/wt-clean");
        fs::create_dir_all(managed_wt.parent().unwrap()).unwrap();
        run_git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/reuse",
                managed_wt.to_str().unwrap(),
            ],
        );
        assert!(
            find_clean_reusable_worktree(
                &[],
                &main_repo,
                Some("feat/reuse"),
                None,
                Some("lin_f2"),
            )
            .is_none(),
            "F2: Unmarked .herdr-worktrees checkout must never be reused"
        );
        mark_handoff_managed_worktree(
            &managed_wt,
            "hoff_f2",
            Some("github.com/test/f2"),
            Some("lin_f2"),
        )
        .unwrap();
        assert!(
            find_clean_reusable_worktree(
                &[canonicalize_path_or_self(&managed_wt)],
                &main_repo,
                Some("feat/reuse"),
                Some("github.com/test/f2"),
                Some("lin_f2"),
            )
            .is_none(),
            "F2: Worktree actively held by a live terminal/session must never be reused"
        );
        // Descendant subdirectory active cwd MUST also block reuse
        let descendant_cwd = canonicalize_path_or_self(&managed_wt)
            .join("packages")
            .join("app");
        assert!(
            find_clean_reusable_worktree(
                &[descendant_cwd],
                &main_repo,
                Some("feat/reuse"),
                Some("github.com/test/f2"),
                Some("lin_f2"),
            )
            .is_none(),
            "F2: Worktree whose descendant subdirectory is held by an active session/terminal must never be reused"
        );
        // Another handoff's lineage (or missing lineage/repo) MUST never reuse this worktree
        assert!(
            find_clean_reusable_worktree(
                &[],
                &main_repo,
                Some("feat/reuse"),
                Some("github.com/test/f2"),
                Some("lin_other"),
            )
            .is_none(),
            "F2: Worktree from a different handoff lineage must never be reused"
        );
        assert!(
            find_clean_reusable_worktree(
                &[],
                &main_repo,
                Some("feat/reuse"),
                Some("github.com/test/f2"),
                None,
            )
            .is_none(),
            "F2: Expected lineageId must be required to reuse a worktree"
        );
        // Sibling non-descendant prefix path must NOT false-positive as active
        let sibling_path =
            canonicalize_path_or_self(managed_wt.parent().unwrap()).join("wt-clean2");
        let reused = find_clean_reusable_worktree(
            &[sibling_path],
            &main_repo,
            Some("feat/reuse"),
            Some("github.com/test/f2"),
            Some("lin_f2"),
        );
        assert_eq!(
            reused.map(|p| canonicalize_path_or_self(&p)),
            Some(canonicalize_path_or_self(&managed_wt))
        );
    }

    struct MockCoreHarness {
        doc: Value,
        calls: Vec<(String, Value)>,
        fail_methods: BTreeMap<String, String>,
        scripted_get_docs: std::collections::VecDeque<Value>,
        scripted_doc_set_errs: std::collections::VecDeque<String>,
        watch_capture_file: Option<PathBuf>,
        saw_capture_before_doc_set: bool,
        /// `None`: the answer has no list.
        machines: Option<Value>,
    }

    async fn spawn_handoff_mock_core(
        sock_path: &Path,
        initial_doc: Value,
        watch_capture_file: Option<PathBuf>,
    ) -> Arc<std::sync::Mutex<MockCoreHarness>> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let state = Arc::new(std::sync::Mutex::new(MockCoreHarness {
            doc: initial_doc,
            calls: Vec::new(),
            fail_methods: BTreeMap::new(),
            scripted_get_docs: std::collections::VecDeque::new(),
            scripted_doc_set_errs: std::collections::VecDeque::new(),
            watch_capture_file,
            saw_capture_before_doc_set: false,
            machines: None,
        }));
        let mut listener = crate::platform::LocalListener::bind(sock_path).unwrap();
        let st_outer = Arc::clone(&state);
        tokio::spawn(async move {
            while let Ok(stream) = listener.accept().await {
                let st = Arc::clone(&st_outer);
                tokio::spawn(async move {
                    let (r, mut w) = crate::platform::split_server(stream);
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    while br.read_line(&mut line).await.unwrap_or(0) > 0 {
                        let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                            line.clear();
                            continue;
                        };
                        line.clear();
                        let id = req.get("id").cloned().unwrap_or(json!(1));
                        let method = req
                            .get("method")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let params = req.get("params").cloned().unwrap_or(json!({}));
                        let frame = {
                            let mut g = st.lock().unwrap();
                            g.calls.push((method.clone(), params.clone()));
                            let scripted_err = if method == "doc.set" {
                                g.scripted_doc_set_errs.pop_front()
                            } else {
                                None
                            };
                            if let Some(err_msg) =
                                scripted_err.or_else(|| g.fail_methods.get(&method).cloned())
                            {
                                json!({ "id": id, "ok": false, "error": err_msg })
                            } else {
                                if method == "doc.set"
                                    && let Some(ref wf) = g.watch_capture_file
                                    && wf.is_file()
                                {
                                    g.saw_capture_before_doc_set = true;
                                }
                                let result = match method.as_str() {
                                    "hello" => {
                                        json!({ "core_id": "core-test", "core_name": "core-test" })
                                    }
                                    "machine.list" => match g.machines.clone() {
                                        Some(machines) => json!({ "machines": machines }),
                                        None => json!({ "ok": true }),
                                    },
                                    "doc.get" => {
                                        let v = g
                                            .scripted_get_docs
                                            .pop_front()
                                            .unwrap_or_else(|| g.doc.clone());
                                        json!({ "value": v, "version": 1 })
                                    }
                                    "doc.set" => {
                                        g.doc = params
                                            .get("value")
                                            .or_else(|| params.get("data"))
                                            .cloned()
                                            .unwrap_or_else(|| g.doc.clone());
                                        json!({ "version": 2 })
                                    }
                                    "terminal.run" => json!({ "address": "term-new-1" }),
                                    // A finished screen: colored output, a gap, and blank rows down to the bottom.
                                    "terminal.read" => {
                                        json!({ "text": "$ make\n\u{1b}[32mok\u{1b}[0m\n\n\ndone\n\n" })
                                    }
                                    "terminal.get" => {
                                        json!({ "record": { "address": "term-new-1", "term_state": "running" } })
                                    }
                                    _ => json!({ "ok": true }),
                                };
                                json!({ "id": id, "ok": true, "result": result })
                            }
                        };
                        let resp = serde_json::to_string(&frame).unwrap();
                        let _ = w.write_all(format!("{}\n", resp).as_bytes()).await;
                    }
                });
            }
        });
        state
    }

    #[tokio::test]
    async fn capture_error_preserves_early_rollback_state_and_f4_f5_safety() {
        let tmp = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(tmp.path(), "mock-core.sock");
        let empty_repo = tmp.path().join("unborn-repo");
        fs::create_dir_all(&empty_repo).unwrap();
        run_git(&empty_repo, &["init", "-b", "main"]);

        let orig_root = json!({
            "id": "p_orig",
            "type": "block",
            "content": { "terminal": "term-src-1" }
        });
        let doc = json!({
            "spaces": [{
                "id": "sp1",
                "name": "Demo",
                "folder": empty_repo.to_string_lossy(),
                "tabs": [{
                    "id": "tb_f3",
                    "name": "T1",
                    "root": orig_root
                }]
            }]
        });
        let f3_cap_watch = tmp
            .path()
            .join("state/handoff-transfers/hoff_f3/source_capture.json");
        let mock_state = spawn_handoff_mock_core(&sock_path, doc, Some(f3_cap_watch)).await;

        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let core_client = CoreClient::new(sock_path.clone());
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let mut paths = DaemonPaths::resolve(Some("test-f345"), Some(0));
        paths.state_dir = tmp.path().join("state");
        paths.app_home = tmp.path().to_path_buf();
        fs::create_dir_all(&paths.state_dir).unwrap();
        let hub = Arc::new(Hub::new_for_test(paths, store, core_client, git_pr, events));

        // Seed CoreSnapshot with connected + doc_loaded + space/tab/terminal
        let mut snap = (*hub.core_client.snapshot().await).clone();
        snap.connected = true;
        snap.doc_loaded = true;
        snap.spaces.push(crate::core_client::CoreSpace {
            id: "sp1".into(),
            name: "Demo".into(),
            folder: empty_repo.to_string_lossy().into_owned(),
            tabs: vec![crate::core_client::CoreTab {
                id: "tb_f3".into(),
                space_id: "sp1".into(),
                index: 0,
                name: "T1".into(),
                active: true,
                changed_at: None,
                working_since: None,
            }],
            ..Default::default()
        });
        snap.panes.push(crate::core_client::CorePane {
            pane: "p_orig".into(),
            tab: "tb_f3".into(),
            space: "sp1".into(),
            terminal: Some("term-src-1".into()),
            ..Default::default()
        });
        snap.terminals.insert(
            "term-src-1".into(),
            crate::core_client::CoreTerminal {
                address: "term-src-1".into(),
                cwd: empty_repo.to_string_lossy().into_owned(),
                term_state: "running".into(),
                ..Default::default()
            },
        );
        hub.core_client.set_snapshot_for_test(snap.clone()).await;

        // F3: capture on repo with no HEAD fails in git capture AFTER doc swap,
        // and source_capture.json must already hold prev_doc_root so rollback restores orig_root
        let cap_err = hub
            .handoff
            .handle_peer_capture(
                &hub,
                json!({
                    "transferId": "hoff_f3",
                    "tabId": "tb_f3",
                    "dstMachine": "remote-b",
                    "targetOs": "linux",
                    "targetAgent": "claude",
                    "codeScope": "working_tree",
                }),
            )
            .await
            .expect_err("capture on unborn repo must fail");
        assert!(cap_err.message.contains("HEAD"));
        assert!(
            mock_state.lock().unwrap().saw_capture_before_doc_set,
            "F3: source_capture.json MUST be persisted & verified on disk BEFORE doc.set runs"
        );
        let doc_during_fail = mock_state.lock().unwrap().doc.clone();
        assert_eq!(
            doc_during_fail["spaces"][0]["tabs"][0]["root"]["children"][0]["content"]["mod"],
            "keep-dormant"
        );
        // Without a stored snapshot the preview comes from the terminal, as it read.
        let content = &doc_during_fail["spaces"][0]["tabs"][0]["root"]["children"][0]["content"];
        assert_eq!(
            content["props"]["snapshot"]["previewLines"],
            json!(["$ make", "ok", "", "done"])
        );
        hub.handoff
            .handle_peer_rollback(&hub, "hoff_f3".into())
            .await
            .expect("rollback after early capture error");
        let doc_restored = mock_state.lock().unwrap().doc.clone();
        assert_eq!(doc_restored["spaces"][0]["tabs"][0]["root"], orig_root);

        // F3 CAS retry regression:
        // pre-read observes A -> CAS attempt 0 observes B and persists B, then conflicts ->
        // CAS retry 1 observes A again (matching pre_root) -> MUST overwrite B back to A!
        let alt_root_b = json!({
            "id": "p_alt_b",
            "type": "block",
            "content": { "terminal": "term-src-1" }
        });
        {
            let mut g = mock_state.lock().unwrap();
            let doc_a = g.doc.clone();
            let mut doc_b = doc_a.clone();
            doc_b["spaces"][0]["tabs"][0]["root"] = alt_root_b.clone();
            g.scripted_get_docs.push_back(doc_a);
            g.scripted_get_docs.push_back(doc_b);
            g.scripted_doc_set_errs.push_back("version conflict".into());
        }
        let _ = hub
            .handoff
            .handle_peer_capture(
                &hub,
                json!({
                    "transferId": "hoff_f3_cas",
                    "tabId": "tb_f3",
                    "dstMachine": "remote-b",
                    "targetOs": "linux",
                    "targetAgent": "claude",
                    "codeScope": "working_tree",
                }),
            )
            .await
            .expect_err("capture fails later on unborn repo");
        let cas_cap: LocalCaptureState = serde_json::from_slice(
            &fs::read(
                transfer_work_dir(&hub.paths.state_dir, "hoff_f3_cas").join("source_capture.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            cas_cap.prev_doc_root.as_ref(),
            Some(&orig_root),
            "F3: CAS retry observing A after persisting B must overwrite B back to A"
        );
        hub.handoff
            .handle_peer_rollback(&hub, "hoff_f3_cas".into())
            .await
            .expect("rollback after CAS retry restores orig_root A");
        assert_eq!(
            mock_state.lock().unwrap().doc["spaces"][0]["tabs"][0]["root"],
            orig_root
        );

        // F4: activate when doc_loaded == false must fail closed and clean up spawned terminal
        snap.doc_loaded = false;
        hub.core_client.set_snapshot_for_test(snap).await;
        let act_err = hub
            .handoff
            .handle_peer_activate(
                &hub,
                "hoff_f4".into(),
                json!({
                    "destCwd": empty_repo.to_string_lossy(),
                    "isGit": true,
                    "launchArgv": [],
                    "agent": "shell",
                    "title": "T1",
                    "spaceName": "Demo",
                    "spaceFolder": empty_repo.to_string_lossy(),
                }),
            )
            .await
            .expect_err("F4: activate without loaded doc must fail closed");
        assert!(act_err.message.contains("not loaded") || act_err.message.contains("disconnected"));
        let calls: Vec<String> = mock_state
            .lock()
            .unwrap()
            .calls
            .iter()
            .map(|(m, _)| m.clone())
            .collect();
        assert!(calls.iter().any(|m| m == "terminal.kill"));
        assert!(calls.iter().any(|m| m == "terminal.rm"));

        // F5 + F6: Stage 4 reachable-target failure rolls back BOTH target and Source A;
        // Stage 4 unreachable-target failure keeps Source A frozen to prevent split-brain
        let sw_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f5");
        fs::create_dir_all(&sw_dir).unwrap();
        let cap_f5 = LocalCaptureState {
            transfer_id: "hoff_f5".into(),
            tab_id: "tb_f3".into(),
            prev_doc_root: Some(orig_root.clone()),
            ..Default::default()
        };
        fs::write(
            sw_dir.join("source_capture.json"),
            serde_json::to_vec(&cap_f5).unwrap(),
        )
        .unwrap();
        mock_state.lock().unwrap().doc["spaces"][0]["tabs"][0]["root"] =
            json!({ "mod": "dormant" });
        let mut view_f5_local = HandoffTransferView {
            id: "hoff_f5".into(),
            src_tab_id: "tb_f3".into(),
            src_machine: "local".into(),
            target_machine: "local".into(),
            commit_locked: true,
            target_tab_id: None,
            stage_idx: 3,
            ..Default::default()
        };
        let rt_f5_local = Arc::new(TransferRuntime {
            cancel_requested: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(Notify::new()),
            src_machine: "local".into(),
            target_machine: "local".into(),
        });
        hub.handoff
            .handle_pipeline_failure(
                &hub,
                &mut view_f5_local,
                &rt_f5_local,
                "activate failed".into(),
            )
            .await;
        assert_eq!(view_f5_local.status, "failed");
        assert_eq!(
            mock_state.lock().unwrap().doc["spaces"][0]["tabs"][0]["root"],
            orig_root
        );

        // Unreachable target with commit_locked == true MUST preserve dormant Source A and block retry (F6)
        let sw_dir_u = transfer_work_dir(&hub.paths.state_dir, "hoff_f6_unreach");
        fs::create_dir_all(&sw_dir_u).unwrap();
        let cap_u = LocalCaptureState {
            transfer_id: "hoff_f6_unreach".into(),
            tab_id: "tb_f3".into(),
            prev_doc_root: Some(orig_root.clone()),
            ..Default::default()
        };
        fs::write(
            sw_dir_u.join("source_capture.json"),
            serde_json::to_vec(&cap_u).unwrap(),
        )
        .unwrap();
        let dormant_marker = json!({ "mod": "dormant" });
        mock_state.lock().unwrap().doc["spaces"][0]["tabs"][0]["root"] = dormant_marker.clone();
        let mut view_f6_unreach = HandoffTransferView {
            id: "hoff_f6_unreach".into(),
            src_tab_id: "tb_f3".into(),
            src_machine: "local".into(),
            target_machine: "unreachable-b".into(),
            commit_locked: true,
            target_tab_id: None,
            stage_idx: 3,
            ..Default::default()
        };
        let rt_f6_unreach = Arc::new(TransferRuntime {
            cancel_requested: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(Notify::new()),
            src_machine: "local".into(),
            target_machine: "unreachable-b".into(),
        });
        hub.handoff
            .handle_pipeline_failure(
                &hub,
                &mut view_f6_unreach,
                &rt_f6_unreach,
                "activation reply lost".into(),
            )
            .await;
        assert!(
            view_f6_unreach
                .fail_reason
                .as_deref()
                .unwrap_or("")
                .contains("split-brain")
        );
        assert_eq!(
            mock_state.lock().unwrap().doc["spaces"][0]["tabs"][0]["root"],
            dormant_marker
        );
        assert!(sw_dir_u.join("unconfirmed_target.json").is_file());
        let retry_blocked = hub
            .handoff
            .retry(&hub, "hoff_f6_unreach")
            .await
            .expect_err("F6: retry must refuse while target rollback is unconfirmed");
        assert_eq!(retry_blocked.code, "target_rollback_unconfirmed");

        // F6: rollback MUST fail closed and preserve rollback.json if terminal kill fails
        let mut rb_fail = TargetRollbackRecord {
            transfer_id: "hoff_f6_rberr".into(),
            spawned_terminal: Some("term-rb-err".into()),
            ..Default::default()
        };
        save_target_rollback(&hub.paths.state_dir, "hoff_f6_rberr", &rb_fail).unwrap();
        mock_state
            .lock()
            .unwrap()
            .fail_methods
            .insert("terminal.kill".into(), "kill denied".into());
        let rb_err = hub
            .handoff
            .handle_peer_rollback(&hub, "hoff_f6_rberr".into())
            .await
            .expect_err("F6: handle_peer_rollback must propagate terminal kill failure");
        assert!(rb_err.message.contains("kill denied"));
        assert!(
            transfer_work_dir(&hub.paths.state_dir, "hoff_f6_rberr")
                .join("rollback.json")
                .is_file()
        );
        mock_state.lock().unwrap().fail_methods.clear();
        rb_fail.spawned_terminal = Some("term-rb-err".into());
        save_target_rollback(&hub.paths.state_dir, "hoff_f6_rberr", &rb_fail).unwrap();
        hub.handoff
            .handle_peer_rollback(&hub, "hoff_f6_rberr".into())
            .await
            .expect("rollback succeeds once terminal kill works");

        // F6: handle_peer_activate retains rollback.json & activation_result.json until ack
        let mut snap2 = (*hub.core_client.snapshot().await).clone();
        snap2.doc_loaded = true;
        hub.core_client.set_snapshot_for_test(snap2).await;
        let act_ok = hub
            .handoff
            .handle_peer_activate(
                &hub,
                "hoff_f6_ack".into(),
                json!({
                    "destCwd": empty_repo.to_string_lossy(),
                    "isGit": true,
                    "launchArgv": [],
                    "agent": "shell",
                    "title": "F6 Tab",
                    "spaceName": "Demo",
                    "spaceFolder": empty_repo.to_string_lossy(),
                }),
            )
            .await
            .expect("activate should succeed with loaded doc");
        let ttab = act_ok["targetTabId"].as_str().unwrap().to_string();
        let f6_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f6_ack");
        assert!(f6_dir.join("rollback.json").is_file());
        assert!(f6_dir.join("activation_result.json").is_file());
        let st_check = hub
            .handoff
            .handle_peer_activate(&hub, "hoff_f6_ack".into(), json!({ "action": "status" }))
            .await
            .unwrap();
        assert_eq!(st_check["activated"], true);
        assert_eq!(st_check["targetTabId"], ttab);
        // Repeating activate returns idempotent result without spawning another tab
        let act_dup = hub
            .handoff
            .handle_peer_activate(
                &hub,
                "hoff_f6_ack".into(),
                json!({
                    "destCwd": empty_repo.to_string_lossy(),
                    "isGit": true,
                }),
            )
            .await
            .unwrap();
        assert_eq!(act_dup["targetTabId"], ttab);
        hub.handoff
            .handle_peer_activate(&hub, "hoff_f6_ack".into(), json!({ "action": "ack" }))
            .await
            .unwrap();
        assert!(!f6_dir.join("rollback.json").is_file());
        assert!(!f6_dir.join("activation_result.json").is_file());

        // F7: pending_source_finalize.json allows Retry to recover source finalization without re-spawning Target B
        let agg_src = SessionAggregate::new_default("tb_f7_src", 1000);
        hub.store.upsert_session(&agg_src).unwrap();
        let f7_tr = HandoffTransferView {
            id: "hoff_f7".into(),
            src_tab_id: "tb_f7_src".into(),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
            target_tab_id: Some("tb_remote_live".into()),
            agent: "shell".into(),
            target_agent: "shell".into(),
            title: "F7".into(),
            mode: "auto".into(),
            method: "native".into(),
            status: "failed".into(),
            stage_idx: 3,
            stage_pct: 90,
            commit_locked: true,
            started_at_ms: 1000,
            updated_at_ms: 1000,
            ..Default::default()
        };
        hub.store.upsert_handoff_transfer(&f7_tr).unwrap();
        let f7_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f7");
        fs::create_dir_all(&f7_dir).unwrap();
        let pending_f7 = PendingSourceFinalizeRecord {
            transfer_id: "hoff_f7".into(),
            src_machine: "local".into(),
            dst_machine: "remote-b".into(),
            payload: json!({
                "tabId": "tb_f7_src",
                "targetMachine": "remote-b",
                "targetTabId": "tb_remote_live",
                "sourceDisposition": "keep_live",
                "method": "native",
                "agent": "shell",
                "transcriptFile": "",
                "transcriptId": "",
            }),
        };
        fs::write(
            f7_dir.join("pending_source_finalize.json"),
            serde_json::to_vec(&pending_f7).unwrap(),
        )
        .unwrap();
        let recovered = hub.handoff.retry(&hub, "hoff_f7").await.unwrap();
        assert_eq!(recovered["transfer"]["status"], "completed");
        assert_eq!(recovered["transfer"]["targetTabId"], "tb_remote_live");
        assert!(!f7_dir.join("pending_source_finalize.json").is_file());

        // F8: handle_peer_finalize_source is idempotent if ACK is lost and retry/recovery re-invokes it
        let agg_f8 = SessionAggregate::new_default("tb_f8_src", 1000);
        hub.store.upsert_session(&agg_f8).unwrap();
        let f8_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f8");
        fs::create_dir_all(&f8_dir).unwrap();
        let f8_snap = SessionSnapshot {
            tab_id: "tb_f8_src".into(),
            agent: "claude".into(),
            cwd: "/captured/rich/repo".into(),
            title: "Rich Captured Title".into(),
            transcript_id: "sid-rich-123".into(),
            ..Default::default()
        };
        let f8_cap = LocalCaptureState {
            transfer_id: "hoff_f8".into(),
            tab_id: "tb_f8_src".into(),
            src_cwd: "/captured/rich/repo".into(),
            title: "Rich Captured Title".into(),
            agent: "claude".into(),
            snapshot: Some(f8_snap.clone()),
            ..Default::default()
        };
        fs::write(
            f8_dir.join("source_capture.json"),
            serde_json::to_vec(&f8_cap).unwrap(),
        )
        .unwrap();
        let f8_payload = json!({
            "tabId": "tb_f8_src",
            "targetMachine": "its-name-there",
            "targetCoreId": "core-b",
            "targetTabId": "tb_f8_dst",
            "sourceDisposition": "settle_unload",
            "method": "native",
            "agent": "claude",
            "transcriptFile": "",
            "transcriptId": "sid-rich-123",
        });
        hub.set_peer_state_for_test("core-b", "remote-b", "connected")
            .await;
        // F7: finalize error propagates instead of silently returning Ok (so pending recovery stays active)
        {
            let mut st = mock_state.lock().unwrap();
            st.doc["spaces"][0]["tabs"]
                .as_array_mut()
                .unwrap()
                .push(json!({ "id": "tb_f8_src", "root": { "mod": "terminal" } }));
            st.fail_methods
                .insert("doc.set".into(), "doc CAS unavailable".into());
        }
        let f8_fail_err = hub
            .handoff
            .handle_peer_finalize_source(&hub, "hoff_f8_err".into(), f8_payload.clone())
            .await
            .expect_err("F7: finalize must fail when settle_unload doc update fails");
        assert!(f8_fail_err.message.contains("doc CAS unavailable"));
        assert!(
            !transfer_work_dir(&hub.paths.state_dir, "hoff_f8_err")
                .join("source_finalized.json")
                .is_file()
        );
        mock_state.lock().unwrap().fail_methods.clear();

        let fin1 = hub
            .handoff
            .handle_peer_finalize_source(&hub, "hoff_f8".into(), f8_payload.clone())
            .await
            .unwrap();
        assert_eq!(fin1["ok"], true);
        assert!(f8_dir.join("source_finalized.json").is_file());
        assert!(!f8_dir.join("source_capture.json").is_file());

        // Second call simulating lost response retry MUST short-circuit idempotently without clobbering snapshot
        let fin2 = hub
            .handoff
            .handle_peer_finalize_source(&hub, "hoff_f8".into(), f8_payload)
            .await
            .unwrap();
        assert_eq!(fin2["alreadyFinalized"], true);
        let (stored_f8, _) = hub.store.get_session("tb_f8_src").unwrap().unwrap();
        let lineage = stored_f8.handoff_lineage().unwrap();
        assert_eq!(lineage.to_core_id.as_deref(), Some("core-b"));
        assert_eq!(lineage.to_machine.as_deref(), Some("remote-b"), "own name");
        let stored_snap = stored_f8.snapshot().expect("snapshot preserved");
        assert_eq!(stored_snap.cwd, "/captured/rich/repo");
        assert_eq!(stored_snap.title, "Rich Captured Title");
        assert_eq!(stored_snap.transcript_id, "sid-rich-123");

        // F6 fail-closed when unconfirmed_target.json cannot be written on disk
        let blocked_dir_path = transfer_work_dir(&hub.paths.state_dir, "hoff_f6_write_err");
        fs::create_dir_all(blocked_dir_path.parent().unwrap()).unwrap();
        fs::write(&blocked_dir_path, b"not-a-directory").unwrap();
        let mut view_f6_werr = HandoffTransferView {
            id: "hoff_f6_write_err".into(),
            src_tab_id: "tb_f3".into(),
            src_machine: "local".into(),
            target_machine: "unreachable-b".into(),
            commit_locked: true,
            target_tab_id: None,
            stage_idx: 3,
            ..Default::default()
        };
        let rt_f6_werr = Arc::new(TransferRuntime {
            cancel_requested: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(Notify::new()),
            src_machine: "local".into(),
            target_machine: "unreachable-b".into(),
        });
        hub.handoff
            .handle_pipeline_failure(
                &hub,
                &mut view_f6_werr,
                &rt_f6_werr,
                "activation lost with RO workdir".into(),
            )
            .await;
        assert!(view_f6_werr.target_rollback_unconfirmed);
        assert!(
            view_f6_werr
                .logs
                .iter()
                .any(|l| l.text.contains("unconfirmed_target.json"))
        );
        let stored_werr = hub
            .store
            .get_handoff_transfer("hoff_f6_write_err")
            .unwrap()
            .unwrap();
        assert!(stored_werr.target_rollback_unconfirmed);
        let err_werr = hub
            .handoff
            .retry(&hub, "hoff_f6_write_err")
            .await
            .expect_err("F6: retry must remain fail-closed even when unconfirmed_target.json could not be written");
        assert_eq!(err_werr.code, "target_rollback_unconfirmed");

        // F7 startup reconciliation transitions interrupted running transfer with pending_source_finalize.json
        // to retryable "failed" and completes it via recovery/retry
        let agg_restart = SessionAggregate::new_default("tb_f7_restart", 1000);
        hub.store.upsert_session(&agg_restart).unwrap();
        let restart_tr = HandoffTransferView {
            id: "hoff_f7_restart".into(),
            src_tab_id: "tb_f7_restart".into(),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
            target_tab_id: Some("tb_remote_restart".into()),
            agent: "shell".into(),
            target_agent: "shell".into(),
            title: "F7 Restart".into(),
            mode: "auto".into(),
            method: "native".into(),
            status: "running".into(),
            stage_idx: 3,
            stage_pct: 80,
            commit_locked: true,
            started_at_ms: 1000,
            updated_at_ms: 1000,
            ..Default::default()
        };
        hub.store.upsert_handoff_transfer(&restart_tr).unwrap();
        let r_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f7_restart");
        fs::create_dir_all(&r_dir).unwrap();
        let r_pending = PendingSourceFinalizeRecord {
            transfer_id: "hoff_f7_restart".into(),
            src_machine: "local".into(),
            dst_machine: "remote-b".into(),
            payload: json!({
                "tabId": "tb_f7_restart",
                "targetMachine": "remote-b",
                "targetTabId": "tb_remote_restart",
                "sourceDisposition": "keep_live",
                "method": "native",
                "agent": "shell",
                "transcriptFile": "",
                "transcriptId": "",
            }),
        };
        fs::write(
            r_dir.join("pending_source_finalize.json"),
            serde_json::to_vec(&r_pending).unwrap(),
        )
        .unwrap();
        let rec_ids = hub.handoff.reconcile_interrupted_transfers(&hub);
        assert!(rec_ids.contains(&"hoff_f7_restart".to_string()));
        let after_rec = hub
            .store
            .get_handoff_transfer("hoff_f7_restart")
            .unwrap()
            .unwrap();
        assert_eq!(after_rec.status, "failed");
        assert!(after_rec.fail_reason.is_some());
        let recovered_r = hub.handoff.retry(&hub, "hoff_f7_restart").await.unwrap();
        assert_eq!(recovered_r["transfer"]["status"], "completed");
        assert_eq!(recovered_r["transfer"]["targetTabId"], "tb_remote_restart");
        assert!(!r_dir.join("pending_source_finalize.json").is_file());

        // F7 duplicate-start guard: failed transfer that already persisted target_tab_id without pending file MUST reject retry
        let dup_tr = HandoffTransferView {
            id: "hoff_f7_dup".into(),
            src_tab_id: "tb_f7_dup".into(),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
            target_tab_id: Some("tb_dup_live".into()),
            status: "failed".into(),
            commit_locked: true,
            ..Default::default()
        };
        hub.store.upsert_handoff_transfer(&dup_tr).unwrap();
        let dup_err =
            hub.handoff.retry(&hub, "hoff_f7_dup").await.expect_err(
                "F7: must never start duplicate handoff when target_tab_id already exists",
            );
        assert_eq!(dup_err.code, "already_activated");

        // F7 leftover pending file after completed status is cleaned up during startup reconciliation
        let done_tr = HandoffTransferView {
            id: "hoff_f7_done_leftover".into(),
            src_tab_id: "tb_f7_restart".into(),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
            target_tab_id: Some("tb_done_live".into()),
            status: "completed".into(),
            stage_idx: 4,
            stage_pct: 100,
            ..Default::default()
        };
        hub.store.upsert_handoff_transfer(&done_tr).unwrap();
        let done_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f7_done_leftover");
        fs::create_dir_all(&done_dir).unwrap();
        fs::write(
            done_dir.join("pending_source_finalize.json"),
            serde_json::to_vec(&PendingSourceFinalizeRecord {
                transfer_id: "hoff_f7_done_leftover".into(),
                src_machine: "local".into(),
                dst_machine: "remote-b".into(),
                payload: json!({ "tabId": "tb_f7_restart", "targetTabId": "tb_done_live" }),
            })
            .unwrap(),
        )
        .unwrap();
        let rec_done = hub.handoff.reconcile_interrupted_transfers(&hub);
        assert!(!rec_done.contains(&"hoff_f7_done_leftover".to_string()));
        assert!(!done_dir.join("pending_source_finalize.json").is_file());

        // F8 aborted pre-ack protection: pending file WITHOUT persisted DB target_tab_id MUST NOT finalize source
        let aborted_src = SessionAggregate::new_default("tb_f8_aborted", 1000);
        hub.store.upsert_session(&aborted_src).unwrap();
        let aborted_tr = HandoffTransferView {
            id: "hoff_f8_aborted".into(),
            src_tab_id: "tb_f8_aborted".into(),
            src_machine: "local".into(),
            target_machine: "unreachable-b".into(),
            target_tab_id: None,
            status: "failed".into(),
            commit_locked: true,
            ..Default::default()
        };
        hub.store.upsert_handoff_transfer(&aborted_tr).unwrap();
        let aborted_dir = transfer_work_dir(&hub.paths.state_dir, "hoff_f8_aborted");
        fs::create_dir_all(&aborted_dir).unwrap();
        fs::write(
            aborted_dir.join("pending_source_finalize.json"),
            serde_json::to_vec(&PendingSourceFinalizeRecord {
                transfer_id: "hoff_f8_aborted".into(),
                src_machine: "local".into(),
                dst_machine: "unreachable-b".into(),
                payload: json!({
                    "tabId": "tb_f8_aborted",
                    "targetMachine": "unreachable-b",
                    "targetTabId": "tb_ghost",
                    "sourceDisposition": "settle_unload",
                }),
            })
            .unwrap(),
        )
        .unwrap();
        let rec_aborted = hub.handoff.reconcile_interrupted_transfers(&hub);
        assert!(
            !rec_aborted.contains(&"hoff_f8_aborted".to_string()),
            "F8: aborted pre-ack pending record without persisted target_tab_id must NEVER schedule source finalization"
        );
        let stored_aborted = hub
            .store
            .get_handoff_transfer("hoff_f8_aborted")
            .unwrap()
            .unwrap();
        assert!(stored_aborted.target_tab_id.is_none());
        assert!(stored_aborted.target_rollback_unconfirmed);
        let aborted_retry_err = hub.handoff.retry(&hub, "hoff_f8_aborted").await.expect_err(
            "F8: retry on unconfirmed pre-ack record must reconcile target fail-closed first",
        );
        assert_eq!(aborted_retry_err.code, "target_rollback_unconfirmed");
        let (src_after, _) = hub.store.get_session("tb_f8_aborted").unwrap().unwrap();
        assert!(src_after.handoff_lineage().is_none());

        // F7 atomic DB recovery: crash right after single SQLite upsert BEFORE pending_source_finalize.json exists on disk
        let agg_atomic = SessionAggregate::new_default("tb_f7_atomic", 1000);
        hub.store.upsert_session(&agg_atomic).unwrap();
        let atomic_rec = PendingSourceFinalizeRecord {
            transfer_id: "hoff_f7_atomic".into(),
            src_machine: "local".into(),
            dst_machine: "remote-b".into(),
            payload: json!({
                "tabId": "tb_f7_atomic",
                "targetMachine": "remote-b",
                "targetTabId": "tb_remote_atomic",
                "sourceDisposition": "keep_live",
                "method": "native",
                "agent": "shell",
                "transcriptFile": "",
                "transcriptId": "",
            }),
        };
        let atomic_tr = HandoffTransferView {
            id: "hoff_f7_atomic".into(),
            src_tab_id: "tb_f7_atomic".into(),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
            target_tab_id: Some("tb_remote_atomic".into()),
            pending_source_finalize: Some(serde_json::to_value(&atomic_rec).unwrap()),
            status: "running".into(),
            stage_idx: 3,
            stage_pct: 80,
            commit_locked: true,
            ..Default::default()
        };
        hub.store.upsert_handoff_transfer(&atomic_tr).unwrap();
        assert!(
            !transfer_work_dir(&hub.paths.state_dir, "hoff_f7_atomic")
                .join("pending_source_finalize.json")
                .is_file()
        );
        let rec_atomic = hub.handoff.reconcile_interrupted_transfers(&hub);
        assert!(
            rec_atomic.contains(&"hoff_f7_atomic".to_string()),
            "F7: restart reconciliation must recover atomic DB pending_source_finalize even when pending file is absent"
        );
        let after_atomic_rec = hub
            .store
            .get_handoff_transfer("hoff_f7_atomic")
            .unwrap()
            .unwrap();
        assert_eq!(after_atomic_rec.status, "failed");
        let recovered_atomic = hub.handoff.retry(&hub, "hoff_f7_atomic").await.unwrap();
        assert_eq!(recovered_atomic["transfer"]["status"], "completed");
        assert!(recovered_atomic["transfer"]["pendingSourceFinalize"].is_null());

        // Round 8 regression: if handle_pipeline_failure runs after target activation & atomic pending save
        // (e.g. final completed upsert failed), pending_source_finalize MUST remain intact so Retry recovers
        let agg_r8 = SessionAggregate::new_default("tb_f7_r8", 1000);
        hub.store.upsert_session(&agg_r8).unwrap();
        let r8_rec = PendingSourceFinalizeRecord {
            transfer_id: "hoff_f7_r8".into(),
            src_machine: "local".into(),
            dst_machine: "remote-b".into(),
            payload: json!({
                "tabId": "tb_f7_r8",
                "targetMachine": "remote-b",
                "targetTabId": "tb_remote_r8",
                "sourceDisposition": "keep_live",
                "method": "native",
                "agent": "shell",
                "transcriptFile": "",
                "transcriptId": "",
            }),
        };
        let mut r8_view = HandoffTransferView {
            id: "hoff_f7_r8".into(),
            src_tab_id: "tb_f7_r8".into(),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
            target_tab_id: Some("tb_remote_r8".into()),
            pending_source_finalize: Some(serde_json::to_value(&r8_rec).unwrap()),
            status: "running".into(),
            stage_idx: 3,
            stage_pct: 80,
            commit_locked: true,
            ..Default::default()
        };
        let r8_rt = Arc::new(TransferRuntime {
            cancel_requested: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(Notify::new()),
            src_machine: "local".into(),
            target_machine: "remote-b".into(),
        });
        hub.handoff
            .handle_pipeline_failure(
                &hub,
                &mut r8_view,
                &r8_rt,
                "persist completed handoff transfer: SQLITE_BUSY".into(),
            )
            .await;
        assert!(r8_view.pending_source_finalize.is_some());
        let stored_r8 = hub
            .store
            .get_handoff_transfer("hoff_f7_r8")
            .unwrap()
            .unwrap();
        assert_eq!(stored_r8.status, "failed");
        assert!(stored_r8.pending_source_finalize.is_some());
        let recovered_r8 = hub.handoff.retry(&hub, "hoff_f7_r8").await.unwrap();
        assert_eq!(recovered_r8["transfer"]["status"], "completed");
        assert!(recovered_r8["transfer"]["pendingSourceFinalize"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn pack_gitignored_and_unpack_block_symlinks_and_windows_quotes_safely() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let secret_dir = tmp.path().join("outside-secrets");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&secret_dir).unwrap();
        fs::write(secret_dir.join("id_rsa"), "PRIVATE").unwrap();
        std::os::unix::fs::symlink(&secret_dir, repo.join("link_out")).unwrap();

        let out_tgz = tmp.path().join("gi.tar.gz");
        let packed = pack_selected_gitignored(
            &repo,
            &[
                "link_out".into(),
                "link_out/id_rsa".into(),
                "../outside-secrets/id_rsa".into(),
            ],
            &out_tgz,
        )
        .unwrap();
        assert!(
            packed.is_none(),
            "Symlink escape and traversal paths must never be packed"
        );

        // Verify unpack_tar_gz_safe refuses to overwrite an existing symlink
        let dest = tmp.path().join("dest");
        fs::create_dir_all(&dest).unwrap();
        let payload_src = tmp.path().join("payload.txt");
        fs::write(&payload_src, b"GOOD").unwrap();
        let tgz = tmp.path().join("ok.tar.gz");
        stream::pack_tar_gz(
            &[stream::ArchiveEntrySpec {
                rel_path: "sub/evil.txt".into(),
                src_path: payload_src,
                mode: 0o600,
            }],
            &tgz,
        )
        .unwrap();
        fs::create_dir_all(dest.join("sub")).unwrap();
        let target_victim = tmp.path().join("victim.txt");
        fs::write(&target_victim, b"UNTOUCHED").unwrap();
        std::os::unix::fs::symlink(&target_victim, dest.join("sub/evil.txt")).unwrap();
        let err = stream::unpack_tar_gz_safe(&tgz, &dest, Some(0o600)).unwrap_err();
        assert!(err.contains("symlink"));
        assert_eq!(fs::read_to_string(&target_victim).unwrap(), "UNTOUCHED");

        // Windows PowerShell argv quoting check
        let ps = agents::format_windows_handoff_argv(
            r"C:\Users\O'Brien\My Repo",
            Some(&[
                "claude".into(),
                "--resume".into(),
                "id with spaces; & $env:SECRET".into(),
            ]),
        );
        assert_eq!(ps[0], "powershell.exe");
        assert!(ps[4].contains("Set-Location -LiteralPath 'C:\\Users\\O''Brien\\My Repo'; & 'claude' '--resume' 'id with spaces; & $env:SECRET'"));
    }

    fn build_dismiss_test_hub(tmp: &Path) -> Arc<Hub> {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let sock_path = crate::platform::test_local_endpoint(tmp, "dismiss-mock.sock");
        let core_client = CoreClient::new(sock_path);
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let mut paths = DaemonPaths::resolve(Some("test-dismiss"), Some(0));
        paths.state_dir = tmp.join("state");
        paths.app_home = tmp.to_path_buf();
        fs::create_dir_all(&paths.state_dir).unwrap();
        Arc::new(Hub::new_for_test(paths, store, core_client, git_pr, events))
    }

    async fn seed_handoff_banner_state(
        hub: &Arc<Hub>,
        tab_id: &str,
        banner: Option<HandoffBanner>,
    ) {
        let agg = SessionAggregate::new_default(tab_id, 1000);
        hub.store.upsert_session(&agg).unwrap();
        if let Some(ban) = banner {
            let guard = hub.tab_locks.lock(tab_id).await;
            let ctx = TransitionCtx {
                now_ms: 1001,
                working_hysteresis_ms: crate::domain::session::DEFAULT_WORKING_HYSTERESIS_MS,
                snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::Never,
                auto_await_children: false,
            };
            hub.coordinator
                .apply_locked(&guard, tab_id, MutationPolicy::ExistingOnly, &ctx, |_| {
                    Ok((
                        None,
                        SessionEvent::SetHandoffMeta {
                            handoff_lineage: None,
                            handoff_banner: Some(Some(ban)),
                        },
                    ))
                })
                .await
                .unwrap();
        }
    }

    fn failed_handoff(id: &str, tab: &str, machine: &str) -> HandoffTransferView {
        HandoffTransferView {
            id: id.into(),
            src_tab_id: tab.into(),
            src_machine: machine.into(),
            target_machine: "bee".into(),
            status: "failed".into(),
            fail_reason: Some("ssh: No route to host".into()),
            started_at_ms: 1_000,
            updated_at_ms: 2_000,
            ..Default::default()
        }
    }

    fn moved_lineage(to: &str, to_tab: &str, moved_at_ms: i64) -> HandoffLineage {
        HandoffLineage {
            from_machine: "local".into(),
            to_machine: Some(to.into()),
            to_core_id: None,
            to_tab_id: Some(to_tab.into()),
            method: "native".into(),
            moved_at_ms,
            ..Default::default()
        }
    }

    fn seed_thread(hub: &Hub, tab: &str, lineage: Option<HandoffLineage>, archived: bool) {
        let mut row = SessionAggregate::new_default(tab, 500).to_persisted_row();
        row.handoff_lineage = lineage;
        if archived {
            row.shelf_state = "archived".into();
        }
        hub.store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();
    }

    #[tokio::test]
    async fn a_failed_handoff_ends_when_its_thread_is_settled_another_way() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let store = &hub.store;
        let status = |id: &str| store.get_handoff_transfer(id).unwrap().unwrap().status;
        let add = |tr: HandoffTransferView| store.upsert_handoff_transfer(&tr).unwrap();
        let recovering = |id: &str, tab: &str| HandoffTransferView {
            target_rollback_unconfirmed: true,
            ..failed_handoff(id, tab, "local")
        };

        seed_thread(&hub, "tb_here", None, false);
        add(failed_handoff("here", "tb_here", "local"));
        // It moved before this handoff started, and was taken up here again.
        seed_thread(&hub, "tb_back", Some(moved_lineage("bee", "x", 900)), false);
        add(failed_handoff("back", "tb_back", "local"));
        // Its own target is live; Retry finishes the source.
        seed_thread(
            &hub,
            "tb_own",
            Some(moved_lineage("bee", "x", 3_000)),
            false,
        );
        add(HandoffTransferView {
            target_tab_id: Some("x".into()),
            pending_source_finalize: Some(json!({})),
            ..failed_handoff("own", "tb_own", "local")
        });
        seed_thread(&hub, "tb_arch_rec", None, true);
        add(recovering("archived_recovering", "tb_arch_rec"));
        add(failed_handoff("peer_unknown", "tb_peer", "aye"));
        // A copy may be on the target, whatever became of the source.
        seed_thread(
            &hub,
            "tb_moved_rec",
            Some(moved_lineage("cee", "y", 3_000)),
            false,
        );
        add(recovering("moved_recovering", "tb_moved_rec"));
        add(recovering("deleted_recovering", "tb_deleted"));

        seed_thread(
            &hub,
            "tb_moved",
            Some(moved_lineage("cee", "y", 3_000)),
            false,
        );
        add(failed_handoff("moved", "tb_moved", "local"));
        add(failed_handoff("deleted", "tb_deleted", "local"));
        seed_thread(&hub, "tb_arch", None, true);
        add(failed_handoff("archived", "tb_arch", "local"));
        // Rows of an older daemon: the retry of a failed handoff completed, or failed again.
        seed_thread(&hub, "tb_retried", None, false);
        add(failed_handoff("retried", "tb_retried", "local"));
        add(HandoffTransferView {
            status: "completed".into(),
            ..failed_handoff("retry", "tb_retried", "local")
        });
        seed_thread(&hub, "tb_twice", None, false);
        add(failed_handoff("first", "tb_twice", "local"));
        add(failed_handoff("second", "tb_twice", "local"));
        // The same tab id on another machine is another thread.
        add(failed_handoff("other_machine", "tb_twice", "aye"));

        hub.handoff.end_settled_failures(&hub).await;
        for id in [
            "here",
            "back",
            "own",
            "archived_recovering",
            "moved_recovering",
            "deleted_recovering",
            "peer_unknown",
            "second",
            "other_machine",
        ] {
            assert_eq!(status(id), "failed", "{id}");
        }
        for id in ["moved", "deleted", "archived", "retried", "first"] {
            assert_eq!(status(id), "cancelled", "{id}");
        }
        assert!(
            hub.store
                .list_active_handoff_transfers()
                .unwrap()
                .iter()
                .all(|tr| tr.id != "retried")
        );
    }

    fn peer_thread(
        tab: &str,
        shelf: &str,
        lineage: Option<HandoffLineage>,
    ) -> BTreeMap<String, crate::protocol::domain::SessionView> {
        let view = crate::protocol::domain::SessionView {
            id: tab.into(),
            shelf: shelf.into(),
            handoff_lineage: lineage,
            ..Default::default()
        };
        BTreeMap::from([(tab.to_string(), view)])
    }

    /// The copy of a peer's state stays while the peer is offline, and says nothing about now.
    #[tokio::test]
    async fn only_the_current_state_of_a_peer_ends_a_failed_handoff() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let status = |id: &str| hub.store.get_handoff_transfer(id).unwrap().unwrap().status;
        let moved = || Some(moved_lineage("cee", "y", 3_000));
        for (n, views) in [
            BTreeMap::new(),
            peer_thread("tb", "archived", None),
            peer_thread("tb", "active", moved()),
        ]
        .into_iter()
        .enumerate()
        {
            let (plain, unsure) = (format!("plain{n}"), format!("unsure{n}"));
            let (peer, core) = (format!("bee{n}"), format!("core-b{n}"));
            let work_dir = transfer_work_dir(&hub.paths.state_dir, &unsure);
            fs::create_dir_all(&work_dir).unwrap();
            fs::write(work_dir.join("unconfirmed_target.json"), "{}").unwrap();
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    target_rollback_unconfirmed: true,
                    ..failed_handoff(&unsure, "tb", &peer)
                })
                .unwrap();
            hub.store
                .upsert_handoff_transfer(&failed_handoff(&plain, "tb", &peer))
                .unwrap();
            hub.set_peer_sessions_for_test(&core, views).await;
            for state in ["reconnecting", "unreachable"] {
                hub.set_peer_state_for_test(&core, &peer, state).await;
                hub.handoff.end_settled_failures(&hub).await;
                assert_eq!(status(&plain), "failed", "{n} {state}");
            }
            hub.set_peer_state_for_test(&core, &peer, "connected").await;
            hub.handoff.end_settled_failures(&hub).await;
            assert_eq!(status(&plain), "cancelled", "{n}");
            let kept = hub.store.get_handoff_transfer(&unsure).unwrap().unwrap();
            assert_eq!(kept.status, "failed", "{n}");
            assert!(kept.target_rollback_unconfirmed);
            assert!(work_dir.join("unconfirmed_target.json").is_file());
        }
        // The thread is there: its failure stays open.
        hub.store
            .upsert_handoff_transfer(&failed_handoff("open", "tb", "dee"))
            .unwrap();
        hub.set_peer_sessions_for_test("core-d", peer_thread("tb", "active", None))
            .await;
        hub.set_peer_state_for_test("core-d", "dee", "connected")
            .await;
        hub.handoff.end_settled_failures(&hub).await;
        assert_eq!(status("open"), "failed");
    }

    #[tokio::test]
    async fn retry_removes_an_unconfirmed_copy_before_it_ends_the_handoff_of_a_moved_thread() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        seed_thread(&hub, "tb", Some(moved_lineage("cee", "y", 3_000)), false);
        let add = |id: &str, target: &str| {
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    target_machine: target.into(),
                    target_rollback_unconfirmed: true,
                    ..failed_handoff(id, "tb", "local")
                })
                .unwrap();
        };
        let row = |id: &str| hub.store.get_handoff_transfer(id).unwrap().unwrap();

        add("offline", "bee");
        let err = hub.handoff.retry(&hub, "offline").await.unwrap_err();
        assert_eq!(err.code, "target_rollback_unconfirmed");
        assert_eq!(row("offline").status, "failed");
        assert!(row("offline").target_rollback_unconfirmed);

        // This daemon plays the target that answers.
        add("answers", "local");
        let err = hub.handoff.retry(&hub, "answers").await.unwrap_err();
        assert_eq!(err.code, "already_moved");
        assert_eq!(row("answers").status, "cancelled");
        assert!(!row("answers").target_rollback_unconfirmed);
    }

    /// As an older daemon left it, when the source was renamed before this one ever saw its name.
    #[tokio::test]
    async fn a_source_renamed_before_the_upgrade_is_recognized_by_its_thread() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let threads = |spaces: &[(&str, &str)]| {
            spaces
                .iter()
                .map(|(tab, space)| {
                    let view = crate::protocol::domain::SessionView {
                        id: (*tab).into(),
                        space_id: (*space).into(),
                        shelf: "active".into(),
                        ..Default::default()
                    };
                    (tab.to_string(), view)
                })
                .collect::<BTreeMap<_, _>>()
        };
        for (core, name, spaces) in [
            ("core-b", "bee2", [("tb1", "s-new"), ("adopt:tb:t3", "s-b")]),
            ("core-d", "dee", [("tb-d", "s-d"), ("adopt:tb:t3", "s-d")]),
        ] {
            hub.set_peer_sessions_for_test(core, threads(&spaces)).await;
            hub.set_peer_state_for_test(core, name, "connected").await;
        }
        let start = |tab: &str, src: Option<&str>| {
            hub.handoff.start(
                &hub,
                StartParamsInput {
                    tab_id: tab.into(),
                    src_machine: src.map(str::to_string),
                    target_machine: "cee".into(),
                    ..Default::default()
                },
            )
        };
        let row = |id: &str| hub.store.get_handoff_transfer(id).unwrap().unwrap();
        for (id, tab) in [("random", "tb1"), ("adopted", "adopt:tb:t3")] {
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    src_space_id: "s-b".into(),
                    target_tab_id: Some("x".into()),
                    pending_source_finalize: Some(json!({})),
                    ..failed_handoff(id, tab, "bee")
                })
                .unwrap();
            // Other threads: one that is here, and one that only counts the same.
            if id == "adopted" {
                seed_thread(&hub, tab, None, false);
                start(tab, None).await.expect("a thread of this machine");
                tokio::time::timeout(Duration::from_secs(3), async {
                    while !hub.handoff.runtimes.lock().await.is_empty() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .expect("cee is not connected");
                let err = start(tab, Some("dee")).await.expect_err("no connection");
                assert_ne!(err.code, "already_activated", "{}", err.message);
                assert_eq!(row(id).src_core_id, None);
                // The old name of the source proves nothing either.
                hub.set_peer_state_for_test("core-d", "bee", "connected")
                    .await;
                let err = start(tab, Some("bee")).await.expect_err("not the source");
                assert_eq!(err.code, "target_rollback_unconfirmed", "{}", err.message);
                assert_eq!(row(id).src_core_id, None);
                hub.set_peer_state_for_test("core-d", "dee", "connected")
                    .await;
            }
            // Nothing is assumed about machines that cannot show their thread.
            for (core, name) in [("core-b", "bee2"), ("core-d", "dee")] {
                hub.set_peer_state_for_test(core, name, "unreachable").await;
                let err = start(tab, Some(name)).await.expect_err("offline");
                assert_eq!(err.code, "target_rollback_unconfirmed", "{id}");
                let bring = format!("Bring {name} online");
                assert!(err.message.contains(&bring), "{}", err.message);
                assert_eq!(row(id).src_core_id, None, "{id}: {name}");
                hub.set_peer_state_for_test(core, name, "connected").await;
            }
            let err = start(tab, Some("bee2")).await.expect_err("live copy");
            assert_eq!(err.code, "already_activated", "{id}: {}", err.message);
            // Retry can reach it now.
            assert_eq!(row(id).src_machine, "bee2");
            assert_eq!(row(id).src_core_id.as_deref(), Some("core-b"));
            assert_eq!(row(id).status, "failed");
        }
    }

    #[tokio::test]
    async fn a_copy_on_a_removed_machine_does_not_block_a_new_handoff() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        let core = spawn_handoff_mock_core(
            &crate::platform::test_local_endpoint(tmp.path(), "dismiss-mock.sock"),
            json!({ "spaces": [] }),
            None,
        )
        .await;
        seed_thread(&hub, "tb", None, false);
        let row = |id: &str| hub.store.get_handoff_transfer(id).unwrap().unwrap();
        let record =
            |id: &str| transfer_work_dir(&hub.paths.state_dir, id).join("unconfirmed_target.json");
        let add = |id: &str, target_core_id: Option<&str>| {
            fs::create_dir_all(record(id).parent().unwrap()).unwrap();
            fs::write(record(id), "{}").unwrap();
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    target_core_id: target_core_id.map(str::to_string),
                    target_rollback_unconfirmed: true,
                    ..failed_handoff(id, "tb", "local")
                })
                .unwrap();
        };
        let start = || {
            hub.handoff.start(
                &hub,
                StartParamsInput {
                    tab_id: "tb".into(),
                    target_machine: "cee".into(),
                    ..Default::default()
                },
            )
        };
        let machine =
            |id: &str, name: &str| json!([{ "id": id, "name": name, "state": "unreachable" }]);

        add("f", Some("core-b"));
        for (case, machines) in [
            ("not loaded", None),
            ("offline", Some(machine("core-b", "bee"))),
            ("renamed", Some(machine("core-b", "bee2"))),
            ("set up again", Some(machine("core-new", "bee"))),
            (
                "short-lived",
                Some(json!([{ "id": "core-b", "name": "bee", "temporary": true }])),
            ),
        ] {
            core.lock().unwrap().machines = machines;
            for err in [
                start().await.expect_err(case),
                hub.handoff.retry(&hub, "f").await.expect_err(case),
            ] {
                assert_eq!(err.code, "target_rollback_unconfirmed", "{case}");
                assert!(err.message.contains("Bring bee online"), "{}", err.message);
                assert!(
                    err.message
                        .contains("remove bee under Machines in Settings > System")
                );
            }
            assert_eq!(row("f").status, "failed", "{case}");
            assert!(row("f").target_rollback_unconfirmed, "{case}");
            assert!(record("f").is_file(), "{case}");
        }

        core.lock().unwrap().machines = Some(machine("core-c", "cee"));
        hub.handoff.end_settled_failures(&hub).await;
        assert!(record("f").is_file(), "it can still be added again");
        let started = start().await.expect("bee was removed");
        assert_eq!(row("f").status, "cancelled");
        assert!(!row("f").target_rollback_unconfirmed);
        assert!(!record("f").exists());

        // Retry gets on as well.
        let id = started["transfer"]["id"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while row(id).status != "failed" {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("cee is not connected");
        add("g", Some("core-b"));
        let retried = hub.handoff.retry(&hub, "g").await.expect("removed");
        assert_eq!(row("g").status, "cancelled");
        let id = retried["transfer"]["id"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while row(id).status != "failed" {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("cee is not connected");
    }

    /// An older daemon stored only the names, so every machine but the source has to confirm first.
    #[tokio::test]
    async fn a_source_is_restored_only_after_every_possible_target_confirmed() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        let core = spawn_handoff_mock_core(
            &crate::platform::test_local_endpoint(tmp.path(), "dismiss-mock.sock"),
            json!({ "spaces": [] }),
            None,
        )
        .await;
        let (dir_a, dir_b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let source = make_handoff_test_hub(&dir_a);
        let renamed = make_handoff_test_hub(&dir_b);
        hub.connect_peer_for_test("core-a", "ant", Arc::clone(&source))
            .await;
        hub.connect_peer_for_test("core-b", "bee2", Arc::clone(&renamed))
            .await;
        hub.set_peer_state_for_test("core-z", "zed", "unreachable")
            .await;
        hub.set_peer_sessions_for_test("core-a", peer_thread("tb", "active", None))
            .await;
        let (ant, bee2, zed) = (
            json!({ "id": "core-a", "name": "ant" }),
            json!({ "id": "core-b", "name": "bee2" }),
            json!({ "id": "core-z", "name": "zed" }),
        );
        let row = |id: &str| hub.store.get_handoff_transfer(id).unwrap().unwrap();
        let recovery = |of: &Arc<Hub>, id: &str| {
            let dir = transfer_work_dir(&of.paths.state_dir, id);
            fs::create_dir_all(&dir).unwrap();
            dir
        };
        let add = |id: &str, src: &str| {
            let copy = dir_b.path().join(format!("copy-{id}"));
            fs::create_dir_all(&copy).unwrap();
            recovery(&renamed, id);
            save_target_rollback(
                &renamed.paths.state_dir,
                id,
                &TargetRollbackRecord {
                    handoff_dir: Some(copy.to_string_lossy().into_owned()),
                    ..Default::default()
                },
            )
            .unwrap();
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    target_rollback_unconfirmed: true,
                    ..failed_handoff(id, "tb", src)
                })
                .unwrap();
            copy
        };

        // Nobody knows which machine the source is, so it could be restored by mistake.
        let layout = recovery(&source, "lost");
        let copy = add("lost", "old");
        core.lock().unwrap().machines = Some(json!([ant, bee2]));
        let err = hub.handoff.retry(&hub, "lost").await.expect_err("unknown");
        assert_eq!(err.code, "target_rollback_unconfirmed");
        assert!(layout.exists() && copy.exists());
        hub.store
            .upsert_handoff_transfer(&HandoffTransferView {
                status: "cancelled".into(),
                ..row("lost")
            })
            .unwrap();

        let layout = recovery(&source, "peer");
        let copy = add("peer", "ant");
        core.lock().unwrap().machines = Some(json!([ant, bee2, zed]));
        let err = hub.handoff.retry(&hub, "peer").await.expect_err("zed");
        assert_eq!(err.code, "target_rollback_unconfirmed");
        assert!(err.message.contains("Bring zed online"), "{}", err.message);
        assert!(layout.exists(), "the copy could still be on zed");
        assert!(row("peer").target_rollback_unconfirmed);

        // A source that cannot be restored now is not forgotten.
        core.lock().unwrap().machines = Some(json!([ant, bee2]));
        hub.set_peer_state_for_test("core-a", "ant", "unreachable")
            .await;
        let err = hub.handoff.retry(&hub, "peer").await.expect_err("ant");
        assert!(err.message.contains("Restoring source"), "{}", err.message);
        assert!(!copy.exists(), "bee2 is bee");
        assert!(row("peer").target_rollback_unconfirmed);

        hub.set_peer_state_for_test("core-a", "ant", "connected")
            .await;
        let _ = hub.handoff.retry(&hub, "peer").await;
        assert!(!layout.exists(), "the source is restored");
        assert!(!row("peer").target_rollback_unconfirmed);

        // The target can be this machine under its name, which Core need not list.
        let copy = tmp.path().join("copy-here");
        fs::create_dir_all(&copy).unwrap();
        recovery(&hub, "here");
        save_target_rollback(
            &hub.paths.state_dir,
            "here",
            &TargetRollbackRecord {
                handoff_dir: Some(copy.to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        hub.store
            .upsert_handoff_transfer(&HandoffTransferView {
                target_machine: "me".into(),
                target_rollback_unconfirmed: true,
                ..failed_handoff("here", "tb", "ant")
            })
            .unwrap();
        let layout = recovery(&source, "here");
        let _ = hub.handoff.retry(&hub, "here").await;
        assert!(!copy.exists(), "the copy on this machine is removed");
        assert!(!layout.exists(), "and then the source is restored");

        // The same when the source is this machine, which Core can list too. Another machine that is
        // called bee now proves nothing.
        seed_thread(&hub, "tb", None, false);
        let layout = recovery(&hub, "own");
        add("own", "local");
        let me = json!({ "id": hub.local_core_id().await, "name": "me" });
        hub.set_peer_state_for_test("core-b", "bee", "connected")
            .await;
        let bee = json!({ "id": "core-b", "name": "bee" });
        core.lock().unwrap().machines = Some(json!([me, bee, zed]));
        let err = hub.handoff.retry(&hub, "own").await.expect_err("zed");
        assert!(err.message.contains("Bring zed online"), "{}", err.message);
        assert!(layout.exists());

        // Nor when this machine has the old name of the target now.
        let mut snapshot = (*hub.core_client.snapshot().await).clone();
        snapshot.core_name = Some("me".into());
        hub.core_client.set_snapshot_for_test(snapshot).await;
        hub.store
            .upsert_handoff_transfer(&HandoffTransferView {
                target_machine: "me".into(),
                ..row("own")
            })
            .unwrap();
        let err = hub.handoff.retry(&hub, "own").await.expect_err("zed");
        assert!(err.message.contains("Bring zed online"), "{}", err.message);
        assert!(layout.exists());
    }

    #[tokio::test]
    async fn a_renamed_machine_is_still_the_same_source() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        hub.set_peer_state_for_test("core-b", "bee", "connected")
            .await;
        let start = |src: &str| {
            hub.handoff.start(
                &hub,
                StartParamsInput {
                    tab_id: "tb".into(),
                    src_machine: Some(src.into()),
                    target_machine: "cee".into(),
                    ..Default::default()
                },
            )
        };
        hub.set_peer_sessions_for_test("core-b", peer_thread("tb", "active", None))
            .await;
        // As an older daemon stored it, without Core ids.
        hub.store
            .upsert_handoff_transfer(&HandoffTransferView {
                target_tab_id: Some("x".into()),
                pending_source_finalize: Some(json!({})),
                ..failed_handoff("old", "tb", "bee")
            })
            .unwrap();
        hub.handoff.end_settled_failures(&hub).await;

        hub.set_peer_state_for_test("core-b", "bee2", "connected")
            .await;
        assert_eq!(
            start("bee2").await.expect_err("live copy").code,
            "already_activated"
        );
        let row = hub.store.get_handoff_transfer("old").unwrap().unwrap();
        assert_eq!(row.src_machine, "bee2", "Retry reaches it by this name");

        // Another machine that took the old name has other threads.
        hub.set_peer_state_for_test("core-c", "bee", "connected")
            .await;
        assert_ne!(
            start("bee").await.expect_err("no connection").code,
            "already_activated"
        );
        // Its Core id names the same machine.
        assert_eq!(
            start("core-b").await.expect_err("core id").code,
            "already_activated"
        );
        assert_eq!(hub.store.list_handoff_transfers().unwrap().len(), 1);
    }

    /// Every Core counts the ids of adopted terminals from the start.
    #[tokio::test]
    async fn a_running_handoff_blocks_only_its_own_thread() {
        const TAB: &str = "adopt:tb:t3";
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        seed_thread(&hub, TAB, None, false);
        hub.set_peer_state_for_test("core-b", "bee", "connected")
            .await;
        hub.set_peer_state_for_test("core-d", "dee", "connected")
            .await;
        let start = |src: Option<&str>| {
            hub.handoff.start(
                &hub,
                StartParamsInput {
                    tab_id: TAB.into(),
                    src_machine: src.map(str::to_string),
                    target_machine: "cee".into(),
                    ..Default::default()
                },
            )
        };
        let run = |src: &str, core_id: Option<&str>| {
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    status: "running".into(),
                    src_core_id: core_id.map(str::to_string),
                    ..failed_handoff("run", TAB, src)
                })
                .unwrap();
        };
        run("bee", Some("core-b"));
        let err = start(Some("dee")).await.expect_err("no connection");
        assert_ne!(err.code, "handoff_in_progress", "{}", err.message);
        hub.set_peer_state_for_test("core-b", "bee2", "connected")
            .await;
        for name in ["bee2", "core-b"] {
            let err = start(Some(name)).await.expect_err("runs already");
            assert_eq!(err.code, "handoff_in_progress", "{name}: {}", err.message);
        }
        start(None).await.expect("a thread of this machine");

        run("local", None);
        let err = start(None).await.expect_err("runs already");
        assert_eq!(err.code, "handoff_in_progress", "{}", err.message);
    }

    /// The app sends Cancel and Retry of a peer's handoff to its own daemon, with the peer as target.
    #[tokio::test]
    async fn the_controls_of_a_handoff_reach_the_daemon_that_runs_it() {
        let (dir, peer_dir) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let hub = make_handoff_test_hub(&dir);
        let peer = make_handoff_test_hub(&peer_dir);
        hub.connect_peer_for_test("core-b", "bee", Arc::clone(&peer))
            .await;
        seed_thread(&peer, "tb", None, false);
        // Only the peer knows the machine that it hands the thread to.
        peer.set_peer_state_for_test("core-c", "cee", "unreachable")
            .await;
        for of in [&hub, &peer] {
            of.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    status: "queued_busy".into(),
                    target_machine: "cee".into(),
                    ..failed_handoff("same", "tb", "local")
                })
                .unwrap();
        }
        let ask = |method: &'static str, id: &str, target: Value| {
            let mut params = json!({ "transfer_id": id });
            params
                .as_object_mut()
                .unwrap()
                .extend(target.as_object().unwrap().clone());
            let hub = Arc::clone(&hub);
            async move {
                let codec = crate::protocol::codec_for(3).unwrap();
                let req = codec.decode_request(method, params).unwrap();
                let ctx = crate::hub::ConnContext {
                    conn_id: 1,
                    client_kind: "herdr-app".into(),
                    is_peer: false,
                    is_local_socket: false,
                };
                match hub
                    .handle_local_request_with_ctx(codec.as_ref(), req, &ctx)
                    .await?
                {
                    crate::protocol::RpcResult::Json(value) => Ok::<Value, RpcErr>(value),
                    _ => panic!("{method}: not JSON"),
                }
            }
        };
        let bee = || json!({ "machine": "bee" });
        let status =
            |of: &Arc<Hub>, id: &str| of.store.get_handoff_transfer(id).unwrap().unwrap().status;

        // Nothing happens here when the peer cannot be asked.
        hub.set_peer_state_for_test("core-b", "bee", "unreachable")
            .await;
        for target in [bee(), json!({ "machine": "nobody" })] {
            for method in ["session.handoff.cancel", "session.handoff.retry"] {
                let err = ask(method, "same", target.clone()).await.expect_err(method);
                assert_ne!(err.code, "not_found", "{method}: {}", err.message);
            }
        }
        assert_eq!(status(&hub, "same"), "queued_busy");
        assert_eq!(status(&peer, "same"), "queued_busy");
        hub.set_peer_state_for_test("core-b", "bee", "connected")
            .await;

        ask("session.handoff.cancel", "same", bee()).await.unwrap();
        assert_eq!(status(&peer, "same"), "cancelled");
        assert_eq!(status(&hub, "same"), "queued_busy", "another handoff");
        let told = ask("session.handoff.status", "same", bee()).await.unwrap();
        assert_eq!(told["transfer"]["status"], "cancelled");

        let retried = ask("session.handoff.retry", "same", bee()).await.unwrap();
        let id = retried["transfer"]["id"].as_str().unwrap();
        let row = peer.store.get_handoff_transfer(id).unwrap().unwrap();
        assert_eq!(row.target_core_id.as_deref(), Some("core-c"));
        assert!(hub.store.get_handoff_transfer(id).unwrap().is_none());

        // Without a target, as older apps ask, or with this Core as target, it is a handoff of this daemon.
        let told = ask("session.handoff.status", "same", json!({}))
            .await
            .unwrap();
        assert_eq!(told["transfer"]["status"], "queued_busy");
        let here = json!({ "target_core": hub.local_core_id().await });
        ask("session.handoff.cancel", "same", here).await.unwrap();
        assert_eq!(status(&hub, "same"), "cancelled");
    }

    /// Whoever sees a transfer can cancel it, and it has a worker, also when its request is dropped.
    #[tokio::test]
    async fn a_stored_handoff_always_has_its_worker() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        seed_thread(&hub, "tb", None, false);
        let start = || {
            hub.handoff.start(
                &hub,
                StartParamsInput {
                    tab_id: "tb".into(),
                    target_machine: "bee".into(),
                    ..Default::default()
                },
            )
        };
        let mut events = hub.events.subscribe();
        // The worker cannot be registered yet.
        let runtimes = hub.handoff.runtimes.lock().await;
        assert!(
            tokio::time::timeout(Duration::from_millis(100), start())
                .await
                .is_err()
        );
        assert!(events.try_recv().is_err(), "nobody sees it");
        drop(runtimes);
        assert!(hub.store.list_handoff_transfers().unwrap().is_empty());

        let started = start().await.unwrap();
        let id = started["transfer"]["id"].as_str().unwrap();
        hub.handoff.cancel(&hub, id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while !hub.handoff.runtimes.lock().await.is_empty()
                || hub.store.get_handoff_transfer(id).unwrap().unwrap().status != "cancelled"
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the worker stops");
    }

    #[tokio::test]
    async fn retry_never_copies_a_thread_that_has_moved() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let count = || hub.store.list_handoff_transfers().unwrap().len();
        // As an old client asks, or a second click that comes after the first one's handoff is done.
        for (id, tab, status, lineage) in [
            ("by_retry", "tb_a", "failed", None),
            ("ended", "tb_b", "cancelled", None),
            (
                "elsewhere",
                "tb_c",
                "failed",
                Some(moved_lineage("cee", "y", 3_000)),
            ),
        ] {
            let by_retry = lineage.is_none();
            seed_thread(&hub, tab, lineage, false);
            hub.store
                .upsert_handoff_transfer(&HandoffTransferView {
                    status: status.into(),
                    ..failed_handoff(id, tab, "local")
                })
                .unwrap();
            if by_retry {
                hub.store
                    .upsert_handoff_transfer(&HandoffTransferView {
                        status: "completed".into(),
                        ..failed_handoff(&format!("{id}_done"), tab, "local")
                    })
                    .unwrap();
            }
            let before = count();
            let mut events = hub.events.subscribe();
            let err = hub.handoff.retry(&hub, id).await.expect_err(id);
            assert_eq!(err.code, "already_moved", "{id}");
            assert!(err.message.contains("already moved to"), "{}", err.message);
            assert_eq!(count(), before, "{id}: no new handoff");
            let row = hub.store.get_handoff_transfer(id).unwrap().unwrap();
            assert_eq!(row.status, "cancelled");
            // The window that still offers Retry learns it.
            assert_eq!(events.try_recv().is_ok(), status == "failed", "{id}");
        }
    }

    /// The daemon that ran the other handoff can have another name for its target.
    #[tokio::test]
    async fn a_moved_thread_is_told_by_the_name_that_this_machine_has() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        hub.set_peer_state_for_test("core-c", "cee", "connected")
            .await;
        let here = hub.local_core_id().await;
        for (id, core_id, name) in [
            ("known", Some("core-c"), "cee"),
            ("back", Some(here.as_str()), "this machine"),
            ("not_a_peer", Some("core-x"), "another machine"),
            ("older_daemon", None, "another machine"),
        ] {
            let lineage = HandoffLineage {
                to_core_id: core_id.map(str::to_string),
                ..moved_lineage("sea", "y", 3_000)
            };
            seed_thread(&hub, id, Some(lineage), false);
            hub.store
                .upsert_handoff_transfer(&failed_handoff(id, id, "local"))
                .unwrap();
            let err = hub.handoff.retry(&hub, id).await.expect_err(id);
            let told = format!("already moved to {name}.");
            assert!(err.message.contains(&told), "{id}: {}", err.message);
        }
    }

    #[tokio::test]
    async fn a_new_handoff_takes_over_or_waits_for_the_failed_one() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        let start = |tab: &str| {
            hub.handoff.start(
                &hub,
                StartParamsInput {
                    tab_id: tab.into(),
                    target_machine: "bee".into(),
                    ..Default::default()
                },
            )
        };
        let status = |id: &str| hub.store.get_handoff_transfer(id).unwrap().unwrap().status;

        seed_thread(&hub, "tb_a", None, false);
        hub.store
            .upsert_handoff_transfer(&failed_handoff("a", "tb_a", "local"))
            .unwrap();
        // Another click is between its checks and its stored handoff.
        let claim = hub.handoff.claim_start("local".into(), "tb_a").unwrap();
        let err = hub.handoff.retry(&hub, "a").await.expect_err("claimed");
        assert_eq!(err.code, "handoff_in_progress");
        assert_eq!(status("a"), "failed");
        drop(claim);
        hub.handoff.retry(&hub, "a").await.expect("retry");
        assert_eq!(status("a"), "cancelled", "the retry took over");

        // The thread already runs on the target; only its source is unfinished.
        seed_thread(&hub, "tb_b", None, false);
        hub.store
            .upsert_handoff_transfer(&HandoffTransferView {
                target_tab_id: Some("x".into()),
                pending_source_finalize: Some(json!({})),
                ..failed_handoff("b", "tb_b", "local")
            })
            .unwrap();
        assert_eq!(
            start("tb_b").await.expect_err("live").code,
            "already_activated"
        );
        // Nobody knows whether the target has a copy, and it cannot be asked.
        seed_thread(&hub, "tb_c", None, false);
        hub.store
            .upsert_handoff_transfer(&HandoffTransferView {
                target_rollback_unconfirmed: true,
                ..failed_handoff("c", "tb_c", "local")
            })
            .unwrap();
        assert_eq!(
            start("tb_c").await.expect_err("unconfirmed").code,
            "target_rollback_unconfirmed"
        );
        assert_eq!(
            (status("b"), status("c")),
            ("failed".into(), "failed".into())
        );
    }

    #[tokio::test]
    async fn deleting_the_thread_ends_its_failed_handoff_at_once() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = make_handoff_test_hub(&tmp);
        seed_thread(&hub, "tb_a", None, false);
        hub.store
            .upsert_handoff_transfer(&failed_handoff("a", "tb_a", "local"))
            .unwrap();
        let mut events = hub.events.subscribe();
        hub.handoff.reconcile_startup(Arc::clone(&hub));
        let guard = hub.tab_locks.lock("tb_a").await;
        hub.coordinator
            .delete_session_locked(&guard, "tb_a", false)
            .await
            .unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let DomainEvent::HandoffUpdated { transfer, .. } =
                    &events.recv().await.unwrap().event
                {
                    break transfer.status.clone();
                }
            }
        })
        .await
        .expect("clients hear of it");
        assert_eq!(ended, "cancelled");
    }

    #[tokio::test]
    async fn dismiss_banner_nonexistent_tab_returns_not_found() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        let err = hub
            .handoff
            .dismiss_banner(&hub, "nonexistent-tab-id")
            .await
            .expect_err("nonexistent tab must return not_found");
        assert_eq!(err.code, "not_found");
    }

    #[tokio::test]
    async fn dismiss_banner_tombstoned_tab_returns_session_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        seed_handoff_banner_state(&hub, "tb-tomb", None).await;
        let guard = hub.tab_locks.lock("tb-tomb").await;
        hub.coordinator
            .delete_session_locked(&guard, "tb-tomb", true)
            .await
            .unwrap();
        drop(guard);

        let err = hub
            .handoff
            .dismiss_banner(&hub, "tb-tomb")
            .await
            .expect_err("tombstoned tab must return session_deleted");
        assert_eq!(err.code, "session_deleted");
    }

    #[tokio::test]
    async fn dismiss_banner_without_banner_returns_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        seed_handoff_banner_state(&hub, "tb-no-banner", None).await;

        let res = hub
            .handoff
            .dismiss_banner(&hub, "tb-no-banner")
            .await
            .unwrap();
        assert_eq!(res["changed"], false);
        assert!(res["session"]["handoffBanner"].is_null());
    }

    #[tokio::test]
    async fn dismiss_banner_already_dismissed_returns_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        seed_handoff_banner_state(
            &hub,
            "tb-dismissed",
            Some(HandoffBanner {
                tone: "done".into(),
                method: "native".into(),
                from_machine: "mac-a".into(),
                from_core_id: None,
                to_machine: "local".into(),
                fallback_reason: None,
                dismissed: true,
            }),
        )
        .await;

        let res = hub
            .handoff
            .dismiss_banner(&hub, "tb-dismissed")
            .await
            .unwrap();
        assert_eq!(res["changed"], false);
        assert_eq!(res["session"]["handoffBanner"]["dismissed"], true);
    }

    #[tokio::test]
    async fn dismiss_banner_active_banner_marks_dismissed() {
        let tmp = tempfile::tempdir().unwrap();
        let hub = build_dismiss_test_hub(tmp.path());
        seed_handoff_banner_state(
            &hub,
            "tb-active",
            Some(HandoffBanner {
                tone: "info".into(),
                method: "handoff_md".into(),
                from_machine: "mac-a".into(),
                from_core_id: None,
                to_machine: "local".into(),
                fallback_reason: Some("cross_agent:codex->claude".into()),
                dismissed: false,
            }),
        )
        .await;

        let res = hub.handoff.dismiss_banner(&hub, "tb-active").await.unwrap();
        assert_eq!(res["changed"], true);
        assert_eq!(res["session"]["handoffBanner"]["dismissed"], true);

        let res2 = hub.handoff.dismiss_banner(&hub, "tb-active").await.unwrap();
        assert_eq!(res2["changed"], false);
        assert_eq!(res2["session"]["handoffBanner"]["dismissed"], true);
    }

    #[tokio::test]
    async fn handle_peer_activate_spawns_unlabeled_absorbs_adopt_stub_and_rollback_detaches_first()
    {
        let tmp = tempfile::tempdir().unwrap();
        let sock_path = crate::platform::test_local_endpoint(tmp.path(), "mock-core-activate.sock");
        let repo_dir = tmp.path().join("repo");
        let wt_dir = tmp.path().join("wt-a");
        fs::create_dir_all(&repo_dir).unwrap();
        fs::create_dir_all(&wt_dir).unwrap();

        // Simulate an adopt:p:term-new-1 stub under an unrelated space/tab ID (unlabeled adoption race)
        let initial_doc = json!({
            "spaces": [{
                "id": "sp_unlabeled_stub",
                "name": "",
                "folder": wt_dir.to_string_lossy(),
                "tabs": [{
                    "id": "tb_unlabeled_stub",
                    "name": "",
                    "root": {
                        "id": "tb_unlabeled_stub",
                        "type": "row",
                        "children": [{
                            "id": "adopt:p:term-new-1",
                            "type": "block",
                            "content": { "terminal": "term-new-1" }
                        }]
                    }
                }]
            }]
        });
        let mock_state = spawn_handoff_mock_core(&sock_path, initial_doc, None).await;

        let store = Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(32);
        let core_client = CoreClient::new(sock_path.clone());
        let git_pr = GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-local".into()),
        );
        let mut paths = DaemonPaths::resolve(Some("test-activate-adopt"), Some(0));
        paths.state_dir = tmp.path().join("state");
        paths.app_home = tmp.path().to_path_buf();
        fs::create_dir_all(&paths.state_dir).unwrap();
        let hub = Arc::new(Hub::new_for_test(paths, store, core_client, git_pr, events));

        let mut snap = (*hub.core_client.snapshot().await).clone();
        snap.connected = true;
        snap.doc_loaded = true;
        hub.core_client.set_snapshot_for_test(snap).await;

        let open_pr = ThreadPr {
            number: 7,
            state: "OPEN".into(),
            url: Some("https://github.com/o/r/pull/7".into()),
            title: "Open".into(),
            is_draft: true,
            additions: 5,
            deletions: 6,
            checked_at: 40,
            consumed_at: 0,
            caused_settle_at: 0,
        };
        // Already settled the source thread, so it must not settle the target.
        let settled_pr = ThreadPr {
            number: 6,
            state: "MERGED".into(),
            consumed_at: 50,
            caused_settle_at: 50,
            ..open_pr.clone()
        };
        let two_prs = PendingPrRow {
            tab_id: "tb-source".into(),
            repo: "github.com/o/r".into(),
            branch: "a-two".into(),
            shas: vec!["s1".into(), "s2".into()],
            first_pushed_at: 10,
            last_pushed_at: 30,
            confirmed_at: 20,
            waiting_sha: "s2".into(),
            prs: vec![settled_pr.clone(), open_pr.clone()],
        };
        let old_row = |branch: &str, pr: Value| {
            let mut row = json!({
                "tab_id": "tb-source", "repo": "github.com/o/r", "branch": branch, "shas": ["s3", "s4"],
                "first_pushed_at": 700_000, "last_pushed_at": 700_001, "pr_number": null, "pr_state": null,
                "pr_url": null, "checked_at": 0, "pr_title": "", "pr_is_draft": false, "pr_additions": 0,
                "pr_deletions": 0, "consumed_at": 0, "caused_settle_at": 0,
            });
            row.as_object_mut()
                .unwrap()
                .extend(pr.as_object().unwrap().clone());
            row
        };
        // One PR per branch, as v0.22 sends it, and v0.21 without `confirmed_at`.
        let tracked = json!([
            two_prs,
            old_row(
                "b-merged",
                json!({
                    "pr_number": 5, "pr_state": "MERGED", "pr_url": "https://github.com/o/r/pull/7",
                    "checked_at": 40, "pr_title": "Open", "pr_is_draft": true, "pr_additions": 5,
                    "pr_deletions": 6, "consumed_at": 50, "caused_settle_at": 50, "confirmed_at": 700_000,
                })
            ),
            old_row("c-stale", json!({ "confirmed_at": 1 })),
            old_row("d-claimed", json!({})),
        ]);
        let payload = json!({
            "destCwd": wt_dir.to_string_lossy(),
            "launchArgv": ["zsh"],
            "agent": "omp",
            "title": "Session A",
            "spaceName": "repo",
            "spaceFolder": repo_dir.to_string_lossy(),
            "branch": "keep/session-a",
            "handoffBanner": { "tone": "done", "method": "native", "fromMachine": "local", "fromCoreId": "core-a", "toMachine": "x" },
            "trackedPrs": tracked
        });
        hub.set_peer_state_for_test("core-a", "ant", "connected")
            .await;
        let res = hub
            .handoff
            .handle_peer_activate(&hub, "hoff_adopt_race".into(), payload)
            .await
            .expect("handle_peer_activate should succeed");
        let (moved, _) = hub
            .store
            .get_session(res["targetTabId"].as_str().unwrap())
            .unwrap()
            .unwrap();
        let banner = moved.to_persisted_row().handoff_banner.unwrap();
        assert_eq!(banner.from_machine, "ant", "own name for core-a");
        assert_eq!(banner.from_core_id.as_deref(), Some("core-a"));
        assert_eq!(res["activated"], true);
        assert_eq!(res["terminal"], "term-new-1");

        let target = res["targetTabId"].as_str().unwrap().to_string();
        let here = |pr: &ThreadPr| ThreadPr {
            caused_settle_at: 0,
            ..pr.clone()
        };
        let converted =
            |branch: &str, confirmed_at: i64, waiting_sha: &str, prs: Vec<ThreadPr>| PendingPrRow {
                tab_id: target.clone(),
                repo: "github.com/o/r".into(),
                branch: branch.into(),
                shas: vec!["s3".into(), "s4".into()],
                first_pushed_at: 700_000,
                last_pushed_at: 700_001,
                confirmed_at,
                waiting_sha: waiting_sha.into(),
                prs,
            };
        let merged_before = ThreadPr {
            number: 5,
            ..here(&settled_pr)
        };
        assert_eq!(
            hub.store.list_pending_prs().unwrap(),
            [
                PendingPrRow {
                    tab_id: target.clone(),
                    prs: vec![here(&settled_pr), here(&open_pr)],
                    ..two_prs
                },
                converted("b-merged", 700_000, "", vec![merged_before]),
                converted("c-stale", 0, "s4", vec![]),
                converted("d-claimed", 0, "s4", vec![]),
            ]
        );
        // Clients get the pull requests with the event that adds the thread.
        let crate::store::CachedSyncOutcome::Delta { events, .. } =
            hub.store.sync_since_cached(0).unwrap()
        else {
            panic!("a delta from the event log");
        };
        let added = events.iter().find(|e| e.entity_id == target).unwrap();
        assert_eq!(added.payload["trackedPrs"].as_array().unwrap().len(), 5);

        // Verify spawn labels were empty, doc.set happened BEFORE terminal.label, and stub was absorbed
        {
            let g = mock_state.lock().unwrap();
            let run_idx = g
                .calls
                .iter()
                .position(|(m, _)| m == "terminal.run")
                .expect("terminal.run called");
            let run_params = &g.calls[run_idx].1;
            let labels_obj = run_params.get("labels").and_then(|v| v.as_object());
            assert!(
                labels_obj.is_none_or(|m| m.is_empty()),
                "terminal.run must spawn with empty labels, got: {:?}",
                labels_obj
            );
            let doc_set_idx = g
                .calls
                .iter()
                .position(|(m, _)| m == "doc.set")
                .expect("doc.set called");
            let label_idx = g
                .calls
                .iter()
                .position(|(m, _)| m == "terminal.label")
                .expect("terminal.label called");
            assert!(
                doc_set_idx < label_idx,
                "doc.set ({}) must precede terminal.label ({})",
                doc_set_idx,
                label_idx
            );
            let analysis = crate::domain::doc_canonical::analyze_herdr_app_doc(&g.doc);
            assert!(analysis.duplicate_space_ids.is_empty());
            assert!(analysis.duplicate_tab_ids.is_empty());
            assert!(analysis.duplicate_terminals.is_empty());
            assert!(analysis.redundant_adopt_stubs.is_empty());
            assert_eq!(g.doc["spaces"].as_array().unwrap().len(), 1);
            assert_eq!(g.doc["spaces"][0]["name"], json!("repo"));
        }

        // Now verify detach-first rollback: doc.set happens BEFORE terminal.kill, and created space is pruned
        let pre_rb_calls = mock_state.lock().unwrap().calls.len();
        let rb_res = hub
            .handoff
            .handle_peer_rollback(&hub, "hoff_adopt_race".into())
            .await
            .expect("rollback should succeed");
        assert_eq!(rb_res["ok"], true);
        {
            let g = mock_state.lock().unwrap();
            let rb_calls = &g.calls[pre_rb_calls..];
            let detach_idx = rb_calls
                .iter()
                .position(|(m, _)| m == "doc.set")
                .expect("rollback doc.set");
            let kill_idx = rb_calls
                .iter()
                .position(|(m, _)| m == "terminal.kill")
                .expect("rollback terminal.kill");
            assert!(
                detach_idx < kill_idx,
                "rollback must detach from doc ({}) before killing terminal ({})",
                detach_idx,
                kill_idx
            );
            assert!(g.doc["spaces"].as_array().unwrap().is_empty());
        }
        assert!(hub.store.list_pending_prs().unwrap().is_empty());
    }
}
