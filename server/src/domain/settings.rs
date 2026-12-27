use crate::domain::DomainError;
use crate::domain::path::{canonical_folder_key, clean_display_path, normalize_folder};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::str::FromStr;

/// Authoritative list of settings keys synchronized through SQLite (`machine_settings`).
pub const SYNCED_SETTINGS_KEYS: &[&str] = &[
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "snoozePresets",
    "snoozeWakePolicy",
    "childAwaitMode",
    "worktreeCleanup",
    "projectCleanupOverrides",
    "gitAutoFetchMinutes",
    "projectGitAutoFetchOverrides",
    "settledThreadCleanupAction",
    "unloadSettledWhenIdle",
    "unloadGraceSeconds",
    "unloadSnoozedWhenIdle",
    "autoResumeOnUnsettle",
    "projectOrder",
    "prPollSeconds",
    "workingHysteresisMs",
    "projectsBaseDir",
    "worktreeBaseDir",
    "scratchBaseDir",
    "sessionHandoff",
    "projectHandoffOverrides",
];

/// Keys eligible for cross-machine Fleet Common replication via `uhlc` (`machine` overrides layer on top).
/// Includes host path strings (1A) and excludes per-machine project override/order maps and client-local UI prefs (2A).
pub const FLEET_SYNCED_KEYS: &[&str] = &[
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "snoozePresets",
    "snoozeWakePolicy",
    "childAwaitMode",
    "worktreeCleanup",
    "gitAutoFetchMinutes",
    "settledThreadCleanupAction",
    "unloadSettledWhenIdle",
    "unloadGraceSeconds",
    "unloadSnoozedWhenIdle",
    "autoResumeOnUnsettle",
    "prPollSeconds",
    "workingHysteresisMs",
    "projectsBaseDir",
    "worktreeBaseDir",
    "scratchBaseDir",
    "sessionHandoff",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FleetSettingEntry {
    /// Null is a value ('never'), which a v0.20 hub sends; only a tombstone has none.
    #[serde(
        default,
        deserialize_with = "present_value",
        skip_serializing_if = "Option::is_none"
    )]
    pub value: Option<Value>,
    pub hlc: String,
    #[serde(default)]
    pub tombstone: bool,
}

fn present_value<'de, D: serde::Deserializer<'de>>(raw: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(raw).map(Some)
}

/// The entries as every peer takes them: up to v0.20 a daemon refuses all of them when one is null. The one
/// setting that can be null means the same as 0, and is stored as null again.
pub fn fleet_entries_for_wire(
    mut entries: BTreeMap<String, FleetSettingEntry>,
) -> BTreeMap<String, FleetSettingEntry> {
    if let Some(days) = entries.get_mut("sidebarAutoSettleAfterDays") {
        if days.value == Some(Value::Null) {
            days.value = Some(json!(0));
        }
    }
    entries
}

pub fn parse_hlc_timestamp(raw: &str) -> Option<uhlc::Timestamp> {
    uhlc::Timestamp::from_str(raw.trim()).ok()
}

pub fn compare_hlc(a: &str, b: &str) -> Ordering {
    match (parse_hlc_timestamp(a), parse_hlc_timestamp(b)) {
        (Some(ta), Some(tb)) => ta.cmp(&tb),
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (None, None) => a.cmp(b),
    }
}

pub fn validate_fleet_setting_entry(
    key: &str,
    entry: &FleetSettingEntry,
) -> Result<FleetSettingEntry, DomainError> {
    if !FLEET_SYNCED_KEYS.contains(&key) {
        return Err(DomainError::InvalidInput(format!(
            "Setting key '{}' cannot sync as fleet common",
            key
        )));
    }
    if parse_hlc_timestamp(&entry.hlc).is_none() {
        return Err(DomainError::InvalidInput(format!(
            "Invalid uhlc timestamp for key '{}'",
            key
        )));
    }
    if entry.tombstone {
        return Ok(FleetSettingEntry {
            value: None,
            hlc: entry.hlc.trim().to_string(),
            tombstone: true,
        });
    }
    let raw_val = entry.value.clone().ok_or_else(|| {
        DomainError::InvalidInput(format!("Non-tombstone fleet entry '{}' missing value", key))
    })?;
    let mut patch = Map::new();
    patch.insert(key.to_string(), raw_val);
    let mut validated = validate_settings_patch(&patch)?;
    let clean = validated.remove(key).ok_or_else(|| {
        DomainError::InvalidInput(format!("Failed to validate fleet entry '{}'", key))
    })?;
    Ok(FleetSettingEntry {
        value: Some(clean),
        hlc: entry.hlc.trim().to_string(),
        tombstone: false,
    })
}

/// Validates a fleet-scoped settings patch (only `FLEET_SYNCED_KEYS` allowed).
pub fn validate_fleet_settings_patch(
    patch: &Map<String, Value>,
) -> Result<Map<String, Value>, DomainError> {
    for key in patch.keys() {
        if !FLEET_SYNCED_KEYS.contains(&key.as_str()) {
            return Err(DomainError::InvalidInput(format!(
                "Setting key '{}' is machine/project-specific and cannot be set on fleet scope",
                key
            )));
        }
    }
    validate_settings_patch(patch)
}

/// Two-tier resolution: factory defaults -> `fleet_settings` -> `machine_settings` overrides.
/// `worktreeCleanup` overrides are sparse and layer over the inherited rule field by field.
pub fn compute_effective_settings(
    defaults: &Map<String, Value>,
    fleet: &Map<String, Value>,
    overrides: &Map<String, Value>,
) -> Map<String, Value> {
    let mut out = defaults.clone();
    for (k, v) in fleet {
        if FLEET_SYNCED_KEYS.contains(&k.as_str()) {
            out.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in overrides {
        if let (Some(Value::Object(base)), Value::Object(fields)) = (out.get_mut(k), v) {
            if k == "worktreeCleanup" {
                base.extend(fields.iter().map(|(f, fv)| (f.clone(), fv.clone())));
                continue;
            }
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

/// What a machine runs with for `key` when it has no override: Fleet Common, else the default.
pub fn inherited_setting<'a>(
    key: &str,
    defaults: &'a Map<String, Value>,
    fleet: &'a Map<String, Value>,
) -> Option<&'a Value> {
    fleet
        .get(key)
        .filter(|_| FLEET_SYNCED_KEYS.contains(&key))
        .or_else(|| defaults.get(key))
}

/// Reduces a machine override of a Fleet key to what differs from its inherited value; `None`
/// means the machine inherits. An override equal to the inherited value would pin the machine:
/// it shows no difference, yet hides every later Fleet Common edit from that machine.
/// `worktreeCleanup` keeps only its differing fields, so editing one field on a machine leaves
/// the other fields following Fleet Common.
pub fn sparse_machine_override(
    key: &str,
    value: &Value,
    inherited: Option<&Value>,
) -> Option<Value> {
    if let (true, Value::Object(fields), Some(Value::Object(base))) =
        (key == "worktreeCleanup", value, inherited)
    {
        let diff: Map<String, Value> = fields
            .iter()
            .filter(|(f, fv)| base.get(f.as_str()) != Some(*fv))
            .map(|(f, fv)| (f.clone(), fv.clone()))
            .collect();
        return (!diff.is_empty()).then_some(Value::Object(diff));
    }
    (inherited != Some(value)).then(|| value.clone())
}

/// Normalizes a persisted `machine_settings` row. A `worktreeCleanup` override holds only the
/// fields that differ from Fleet Common, so absent fields stay absent instead of taking defaults.
pub fn normalize_stored_override_entry(key: &str, val: Value) -> Option<Value> {
    if key != "worktreeCleanup" {
        return normalize_stored_setting_entry(key, val);
    }
    let mut fields = normalize_worktree_cleanup_map(val.as_object(), true);
    if fields.get("mode").and_then(Value::as_str) == Some("inherit") {
        fields.remove("mode");
    }
    Some(Value::Object(fields))
}

pub const PROJECT_OVERRIDE_MAP_KEYS: &[&str] = &[
    "projectCleanupOverrides",
    "projectGitAutoFetchOverrides",
    "projectHandoffOverrides",
];

pub const VALID_SETTLED_CLEANUP_ACTIONS: &[&str] =
    &["delete_thread", "archive_thread", "worktree_only"];

pub const VALID_SNOOZE_WAKE_POLICIES: &[&str] = &["never", "on_escalation"];

const VALID_CHILD_AWAIT_MODES: &[&str] = &["auto", "manual"];

pub const VALID_WORKTREE_KEEP_WHEN: &[&str] = &[
    "any-local-files",
    "uncommitted-changes",
    "tracked-changes",
    "never",
];

const REMOVED_WORKTREE_CLEANUP_SUBKEY: &str = concat!("worktree", "AfterDays");

const WORKTREE_CLEANUP_SUBKEYS: &[&str] = &[
    "mode",
    "worktreeOnDelete",
    "worktreeOnClose",
    "worktreeOnMerge",
    "worktreeSettledAfterDays",
    "worktreeUnchanged",
    "worktreeKeepWhen",
];

/// Safe baseline when global or override cleanup is disabled (`mode: "off"`).
/// Ensures disabled global thresholds or `"never"` never leak into overrides.
pub fn off_worktree_cleanup_defaults() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("mode".into(), json!("off"));
    m.insert("worktreeOnDelete".into(), Value::Bool(false));
    m.insert("worktreeOnClose".into(), Value::Bool(false));
    m.insert("worktreeOnMerge".into(), Value::Bool(false));
    m.insert("worktreeSettledAfterDays".into(), Value::Null);
    m.insert("worktreeUnchanged".into(), Value::Bool(false));
    m.insert("worktreeKeepWhen".into(), json!("uncommitted-changes"));
    m
}

pub fn default_worktree_cleanup_map() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("mode".into(), json!("custom"));
    m.insert("worktreeOnDelete".into(), Value::Bool(true));
    m.insert("worktreeOnClose".into(), Value::Bool(true));
    m.insert("worktreeOnMerge".into(), Value::Bool(false));
    m.insert("worktreeSettledAfterDays".into(), Value::Null);
    m.insert("worktreeUnchanged".into(), Value::Bool(false));
    m.insert("worktreeKeepWhen".into(), json!("uncommitted-changes"));
    m
}

pub fn normalize_worktree_keep_when(raw: Option<&str>) -> &'static str {
    match raw {
        Some("any-local-files") => "any-local-files",
        Some("uncommitted-changes") => "uncommitted-changes",
        Some("tracked-changes") => "tracked-changes",
        Some("never") => "never",
        // Unknown or corrupt values fail closed to uncommitted-changes (never fail open to "never").
        _ => "uncommitted-changes",
    }
}

pub fn normalize_settled_cleanup_action(raw: Option<&str>) -> &'static str {
    match raw {
        Some("delete_thread") => "delete_thread",
        Some("archive_thread") => "archive_thread",
        Some("worktree_only") => "worktree_only",
        _ => "delete_thread",
    }
}

pub fn normalize_snooze_wake_policy(raw: Option<&str>) -> &'static str {
    match raw {
        Some("on_escalation") => "on_escalation",
        _ => "never",
    }
}

pub fn normalize_child_await_mode(raw: Option<&str>) -> &'static str {
    match raw {
        Some("manual") => "manual",
        _ => "auto",
    }
}

pub const VALID_HANDOFF_MODES: &[&str] =
    &["auto", "native_only", "handoff_only", "offline_summary"];

pub const VALID_HANDOFF_DISPOSITIONS: &[&str] = &["settle_unload", "archive", "keep_live"];

pub const VALID_HANDOFF_CODE_SCOPES: &[&str] = &["working_tree", "committed_only"];

pub const VALID_HANDOFF_GITIGNORED_POLICIES: &[&str] = &["prompt", "exclude"];

const SESSION_HANDOFF_SUBKEYS: &[&str] = &[
    "mode",
    "sourceDisposition",
    "codeScope",
    "crossAgentFallback",
    "gitignoredPolicy",
    "gitignoredPatterns",
    "overrideMode",
];

pub fn default_session_handoff_map() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("mode".into(), json!("auto"));
    m.insert("sourceDisposition".into(), json!("settle_unload"));
    m.insert("codeScope".into(), json!("working_tree"));
    m.insert("crossAgentFallback".into(), Value::Bool(true));
    m.insert("gitignoredPolicy".into(), json!("prompt"));
    m.insert("gitignoredPatterns".into(), Value::Array(Vec::new()));
    m
}

pub fn normalize_handoff_override_key(raw_key: &str) -> Option<String> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("remote:") {
        let rest_tr = rest.trim();
        if rest_tr.is_empty() {
            return None;
        }
        return Some(format!("remote:{}", rest_tr));
    }
    normalize_override_key(trimmed)
}

pub fn validate_session_handoff_rule(
    val: &Value,
    is_project_override: bool,
) -> Result<Map<String, Value>, DomainError> {
    let obj = val
        .as_object()
        .ok_or_else(|| DomainError::InvalidInput("sessionHandoff rule must be an object".into()))?;
    let mut out = Map::new();
    for (k, v) in obj {
        if !SESSION_HANDOFF_SUBKEYS.contains(&k.as_str()) {
            return Err(DomainError::InvalidInput(format!(
                "Unknown sessionHandoff key: {}",
                k
            )));
        }
        match k.as_str() {
            "overrideMode" => {
                if !is_project_override {
                    return Err(DomainError::InvalidInput(
                        "sessionHandoff.overrideMode is only valid per project".into(),
                    ));
                }
                out.insert(
                    k.clone(),
                    expect_enum("sessionHandoff.overrideMode", v, &["inherit", "custom"])?,
                );
            }
            "mode" => {
                out.insert(
                    k.clone(),
                    expect_enum("sessionHandoff.mode", v, VALID_HANDOFF_MODES)?,
                );
            }
            "sourceDisposition" => {
                out.insert(
                    k.clone(),
                    expect_enum(
                        "sessionHandoff.sourceDisposition",
                        v,
                        VALID_HANDOFF_DISPOSITIONS,
                    )?,
                );
            }
            "codeScope" => {
                out.insert(
                    k.clone(),
                    expect_enum("sessionHandoff.codeScope", v, VALID_HANDOFF_CODE_SCOPES)?,
                );
            }
            "crossAgentFallback" => {
                out.insert(
                    k.clone(),
                    expect_bool("sessionHandoff.crossAgentFallback", v)?,
                );
            }
            "gitignoredPolicy" => {
                out.insert(
                    k.clone(),
                    expect_enum(
                        "sessionHandoff.gitignoredPolicy",
                        v,
                        VALID_HANDOFF_GITIGNORED_POLICIES,
                    )?,
                );
            }
            "gitignoredPatterns" => {
                let arr = expect_string_array("sessionHandoff.gitignoredPatterns", v)?;
                if let Some(items) = arr.as_array() {
                    if items.len() > 64 {
                        return Err(DomainError::InvalidInput(
                            "sessionHandoff.gitignoredPatterns exceeds max 64 patterns".into(),
                        ));
                    }
                }
                out.insert(k.clone(), arr);
            }
            _ => {}
        }
    }
    Ok(out)
}

fn validate_project_handoff_overrides(val: &Value) -> Result<Map<String, Value>, DomainError> {
    let obj = val.as_object().ok_or_else(|| {
        DomainError::InvalidInput("projectHandoffOverrides must be an object".into())
    })?;
    let mut out = Map::new();
    for (raw_key, rule_val) in obj {
        let key = normalize_handoff_override_key(raw_key).ok_or_else(|| {
            DomainError::InvalidInput("projectHandoffOverrides key must be non-empty".into())
        })?;
        if rule_val.is_null() {
            continue;
        }
        let clean_rule = validate_session_handoff_rule(rule_val, true)?;
        if clean_rule.get("overrideMode").and_then(|v| v.as_str()) == Some("inherit")
            && clean_rule.len() == 1
        {
            continue;
        }
        out.insert(key, Value::Object(clean_rule));
    }
    Ok(out)
}

fn normalize_session_handoff_map(
    raw: Option<&Map<String, Value>>,
    is_project_override: bool,
) -> Map<String, Value> {
    let mut out = if is_project_override {
        Map::new()
    } else {
        default_session_handoff_map()
    };
    let Some(obj) = raw else {
        return out;
    };
    if is_project_override {
        if let Some(om) = obj.get("overrideMode").and_then(|v| v.as_str()) {
            let norm = if om == "custom" { "custom" } else { "inherit" };
            out.insert("overrideMode".into(), json!(norm));
        }
    }
    if let Some(m) = obj.get("mode").and_then(|v| v.as_str()) {
        if VALID_HANDOFF_MODES.contains(&m) {
            out.insert("mode".into(), json!(m));
        }
    }
    if let Some(d) = obj.get("sourceDisposition").and_then(|v| v.as_str()) {
        if VALID_HANDOFF_DISPOSITIONS.contains(&d) {
            out.insert("sourceDisposition".into(), json!(d));
        }
    }
    if let Some(cs) = obj.get("codeScope").and_then(|v| v.as_str()) {
        if VALID_HANDOFF_CODE_SCOPES.contains(&cs) {
            out.insert("codeScope".into(), json!(cs));
        }
    }
    if let Some(b) = obj.get("crossAgentFallback").and_then(|v| v.as_bool()) {
        out.insert("crossAgentFallback".into(), Value::Bool(b));
    }
    if let Some(gp) = obj.get("gitignoredPolicy").and_then(|v| v.as_str()) {
        if VALID_HANDOFF_GITIGNORED_POLICIES.contains(&gp) {
            out.insert("gitignoredPolicy".into(), json!(gp));
        }
    }
    if let Some(arr) = obj.get("gitignoredPatterns").and_then(|v| v.as_array()) {
        let cleaned: Vec<Value> = arr
            .iter()
            .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()))
            .take(64)
            .map(|s| Value::String(s.to_string()))
            .collect();
        out.insert("gitignoredPatterns".into(), Value::Array(cleaned));
    }
    out
}

fn normalize_project_handoff_overrides_map(raw: Option<&Map<String, Value>>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = raw else {
        return out;
    };
    for (k, v) in obj {
        let Some(ckey) = normalize_handoff_override_key(k) else {
            continue;
        };
        if v.is_null() {
            continue;
        }
        let norm_rule = normalize_session_handoff_map(v.as_object(), true);
        if !norm_rule.is_empty() {
            out.insert(ckey, Value::Object(norm_rule));
        }
    }
    out
}

/// Validates and canonicalizes an incoming `settings.update` RPC patch.
/// Rejects unknown top-level keys, unknown subkeys, invalid enums, or out-of-range numbers
/// with `DomainError::InvalidInput` (`-32602 invalid_params`).
pub fn validate_settings_patch(
    patch: &Map<String, Value>,
) -> Result<Map<String, Value>, DomainError> {
    let mut out = Map::new();
    for (key, val) in patch {
        if !SYNCED_SETTINGS_KEYS.contains(&key.as_str()) {
            return Err(DomainError::InvalidInput(format!(
                "Unknown setting key: {}",
                key
            )));
        }
        let clean = match key.as_str() {
            "sidebarAutoSettleOnMerge"
            | "sidebarAutoSettleKeepPullRequests"
            | "unloadSettledWhenIdle"
            | "unloadSnoozedWhenIdle"
            | "autoResumeOnUnsettle" => expect_bool(key, val)?,
            "sidebarAutoSettleAfterDays" => expect_opt_i64_range(key, val, 0, 3650)?,
            "unloadGraceSeconds" => expect_i64_range(key, val, 0, 86_400)?,
            "prPollSeconds" => expect_i64_range(key, val, 5, 86_400)?,
            "gitAutoFetchMinutes" => expect_i64_range(key, val, 0, 1440)?,
            "workingHysteresisMs" => expect_i64_range(key, val, 0, 120_000)?,
            "projectsBaseDir" | "worktreeBaseDir" | "scratchBaseDir" => expect_string(key, val)?,
            "settledThreadCleanupAction" => expect_enum(key, val, VALID_SETTLED_CLEANUP_ACTIONS)?,
            "snoozeWakePolicy" => expect_enum(key, val, VALID_SNOOZE_WAKE_POLICIES)?,
            "childAwaitMode" => expect_enum(key, val, VALID_CHILD_AWAIT_MODES)?,
            "projectOrder" => expect_string_array(key, val)?,
            "snoozePresets" => validate_snooze_presets(val)?,
            "worktreeCleanup" => Value::Object(validate_worktree_cleanup_rule(val, false)?),
            "projectCleanupOverrides" => Value::Object(validate_project_cleanup_overrides(val)?),
            "projectGitAutoFetchOverrides" => {
                Value::Object(validate_project_auto_fetch_overrides(val)?)
            }
            "sessionHandoff" => Value::Object(validate_session_handoff_rule(val, false)?),
            "projectHandoffOverrides" => Value::Object(validate_project_handoff_overrides(val)?),
            _ => unreachable!(),
        };
        out.insert(key.clone(), clean);
    }
    Ok(out)
}

/// Normalizes persisted settings loaded from SQLite on daemon startup so legacy
/// corrupt enums or out-of-range numeric bounds always fail closed instead of deleting worktrees.
pub fn normalize_stored_setting_entry(key: &str, val: Value) -> Option<Value> {
    if !SYNCED_SETTINGS_KEYS.contains(&key) {
        return None;
    }
    match key {
        "sidebarAutoSettleOnMerge"
        | "sidebarAutoSettleKeepPullRequests"
        | "unloadSettledWhenIdle"
        | "unloadSnoozedWhenIdle"
        | "autoResumeOnUnsettle" => val.as_bool().map(Value::Bool),
        "sidebarAutoSettleAfterDays" => match val {
            Value::Null => Some(Value::Null),
            Value::Number(ref n) => n.as_i64().map(|days| match days {
                ..=0 => Value::Null,
                _ => json!(days.min(3650)),
            }),
            _ => Some(json!(7)),
        },
        "unloadGraceSeconds" => Some(json!(val.as_i64().unwrap_or(10).clamp(0, 86_400))),
        "prPollSeconds" => Some(json!(val.as_i64().unwrap_or(60).clamp(5, 86_400))),
        "gitAutoFetchMinutes" => Some(json!(val.as_i64().unwrap_or(15).clamp(0, 1440))),
        "workingHysteresisMs" => Some(json!(val.as_i64().unwrap_or(2000).clamp(0, 120_000))),
        "projectsBaseDir" | "worktreeBaseDir" | "scratchBaseDir" => {
            Some(Value::String(val.as_str().unwrap_or("").trim().to_string()))
        }
        "settledThreadCleanupAction" => Some(Value::String(
            normalize_settled_cleanup_action(val.as_str()).to_string(),
        )),
        "snoozeWakePolicy" => Some(Value::String(
            normalize_snooze_wake_policy(val.as_str()).to_string(),
        )),
        "childAwaitMode" => Some(Value::String(
            normalize_child_await_mode(val.as_str()).to_string(),
        )),
        "projectOrder" => {
            let arr = val
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|x| x.as_str().map(|s| Value::String(s.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            Some(Value::Array(arr))
        }
        "snoozePresets" => validate_snooze_presets(&val).ok(),
        "worktreeCleanup" => {
            let rule = val.as_object();
            // An empty rule (including a patch with only the retired field) has no effect.
            if rule.is_some_and(|rule| {
                rule.is_empty()
                    || (rule.len() == 1 && rule.contains_key(REMOVED_WORKTREE_CLEANUP_SUBKEY))
            }) {
                return None;
            }
            Some(Value::Object(normalize_worktree_cleanup_map(rule, false)))
        }
        "projectCleanupOverrides" => Some(Value::Object(normalize_project_overrides_map(
            val.as_object(),
        ))),
        "projectGitAutoFetchOverrides" => Some(Value::Object(
            normalize_project_auto_fetch_overrides_map(val),
        )),
        "sessionHandoff" => Some(Value::Object(normalize_session_handoff_map(
            val.as_object(),
            false,
        ))),
        "projectHandoffOverrides" => Some(Value::Object(normalize_project_handoff_overrides_map(
            val.as_object(),
        ))),
        _ => None,
    }
}

fn expect_bool(key: &str, val: &Value) -> Result<Value, DomainError> {
    val.as_bool()
        .map(Value::Bool)
        .ok_or_else(|| DomainError::InvalidInput(format!("{} must be a boolean", key)))
}

fn expect_string(key: &str, val: &Value) -> Result<Value, DomainError> {
    val.as_str()
        .map(|s| Value::String(s.trim().to_string()))
        .ok_or_else(|| DomainError::InvalidInput(format!("{} must be a string", key)))
}

fn expect_enum(key: &str, val: &Value, allowed: &[&str]) -> Result<Value, DomainError> {
    let s = val
        .as_str()
        .ok_or_else(|| DomainError::InvalidInput(format!("{} must be a string", key)))?;
    if allowed.contains(&s) {
        Ok(Value::String(s.to_string()))
    } else {
        Err(DomainError::InvalidInput(format!(
            "{} must be one of {:?}",
            key, allowed
        )))
    }
}

fn expect_i64_range(key: &str, val: &Value, min: i64, max: i64) -> Result<Value, DomainError> {
    let n = val
        .as_i64()
        .ok_or_else(|| DomainError::InvalidInput(format!("{} must be an integer", key)))?;
    if n < min || n > max {
        return Err(DomainError::InvalidInput(format!(
            "{} must be between {} and {}",
            key, min, max
        )));
    }
    Ok(json!(n))
}

fn expect_opt_i64_range(key: &str, val: &Value, min: i64, max: i64) -> Result<Value, DomainError> {
    if val.is_null() {
        return Ok(Value::Null);
    }
    expect_i64_range(key, val, min, max)
}

fn expect_string_array(key: &str, val: &Value) -> Result<Value, DomainError> {
    let arr = val
        .as_array()
        .ok_or_else(|| DomainError::InvalidInput(format!("{} must be an array", key)))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| DomainError::InvalidInput(format!("{} items must be strings", key)))?;
        out.push(Value::String(s.to_string()));
    }
    Ok(Value::Array(out))
}

fn validate_snooze_presets(val: &Value) -> Result<Value, DomainError> {
    let arr = val
        .as_array()
        .ok_or_else(|| DomainError::InvalidInput("snoozePresets must be an array".into()))?;
    for item in arr {
        let obj = item.as_object().ok_or_else(|| {
            DomainError::InvalidInput("snoozePresets items must be objects".into())
        })?;
        let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
        if id.is_empty() {
            return Err(DomainError::InvalidInput(
                "snoozePresets item id must be a non-empty string".into(),
            ));
        }
        let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "after" => {
                let mins = obj.get("minutes").and_then(|v| v.as_i64()).ok_or_else(|| {
                    DomainError::InvalidInput(
                        "snoozePresets after item requires integer minutes".into(),
                    )
                })?;
                if !(1..=525_600).contains(&mins) {
                    return Err(DomainError::InvalidInput(
                        "snoozePresets minutes out of range".into(),
                    ));
                }
            }
            "at" => {
                let day = obj.get("day").and_then(|v| v.as_str()).unwrap_or("").trim();
                let tm = obj
                    .get("time")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if day.is_empty() || tm.is_empty() {
                    return Err(DomainError::InvalidInput(
                        "snoozePresets at item requires day and time".into(),
                    ));
                }
            }
            _ => {
                return Err(DomainError::InvalidInput(format!(
                    "Invalid snoozePreset kind: {}",
                    kind
                )));
            }
        }
    }
    Ok(Value::Array(arr.clone()))
}

fn validate_worktree_cleanup_rule(
    val: &Value,
    is_project_override: bool,
) -> Result<Map<String, Value>, DomainError> {
    let obj = val.as_object().ok_or_else(|| {
        DomainError::InvalidInput("worktreeCleanup rule must be an object".into())
    })?;
    let mut out = Map::new();
    for (k, v) in obj {
        if k == REMOVED_WORKTREE_CLEANUP_SUBKEY {
            continue;
        }
        if !WORKTREE_CLEANUP_SUBKEYS.contains(&k.as_str()) {
            return Err(DomainError::InvalidInput(format!(
                "Unknown worktreeCleanup key: {}",
                k
            )));
        }
        match k.as_str() {
            "mode" => {
                let allowed: &[&str] = if is_project_override {
                    &["inherit", "off", "custom"]
                } else {
                    &["off", "custom"]
                };
                out.insert(k.clone(), expect_enum("worktreeCleanup.mode", v, allowed)?);
            }
            "worktreeOnDelete" | "worktreeOnClose" | "worktreeOnMerge" | "worktreeUnchanged" => {
                out.insert(k.clone(), expect_bool(k, v)?);
            }
            "worktreeSettledAfterDays" => {
                out.insert(k.clone(), expect_opt_i64_range(k, v, 0, 3650)?);
            }
            "worktreeKeepWhen" => {
                out.insert(
                    k.clone(),
                    expect_enum("worktreeKeepWhen", v, VALID_WORKTREE_KEEP_WHEN)?,
                );
            }
            _ => {}
        }
    }
    Ok(out)
}

pub fn normalize_override_key(raw_key: &str) -> Option<String> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((prefix, rest)) = trimmed.split_once("::") {
        let canon = canonical_folder_key(rest)?;
        return Some(format!("{}::{}", prefix, canon));
    }
    canonical_folder_key(trimmed)
}

fn validate_project_cleanup_overrides(val: &Value) -> Result<Map<String, Value>, DomainError> {
    let obj = val.as_object().ok_or_else(|| {
        DomainError::InvalidInput("projectCleanupOverrides must be an object".into())
    })?;
    let mut out = Map::new();
    for (raw_key, rule_val) in obj {
        let key = normalize_override_key(raw_key).ok_or_else(|| {
            DomainError::InvalidInput("projectCleanupOverrides key must be non-empty".into())
        })?;
        // Setting `null` removes the per-project override entry cleanly.
        if rule_val.is_null() {
            continue;
        }
        let clean_rule = validate_worktree_cleanup_rule(rule_val, true)?;
        if clean_rule.get("mode").and_then(|v| v.as_str()) == Some("inherit")
            && clean_rule.len() == 1
        {
            continue;
        }
        out.insert(key, Value::Object(clean_rule));
    }
    Ok(out)
}

fn validate_project_auto_fetch_override(rule: &Value) -> Result<Option<&Value>, DomainError> {
    if rule.is_null() {
        return Ok(None);
    }
    let obj = rule.as_object().ok_or_else(|| {
        DomainError::InvalidInput("projectGitAutoFetchOverrides rule must be an object".into())
    })?;
    for key in obj.keys() {
        if key != "mode" && key != "minutes" {
            return Err(DomainError::InvalidInput(format!(
                "Unknown projectGitAutoFetchOverrides key: {key}"
            )));
        }
    }
    match (obj.get("mode").and_then(Value::as_str), obj.get("minutes")) {
        (Some("inherit"), None) => Ok(None),
        (Some("off"), None) => Ok(Some(rule)),
        (Some("custom"), Some(minutes)) => {
            expect_i64_range("projectGitAutoFetchOverrides.minutes", minutes, 1, 1440)?;
            Ok(Some(rule))
        }
        (Some("custom"), None) => Err(DomainError::InvalidInput(
            "projectGitAutoFetchOverrides.minutes is required in custom mode".into(),
        )),
        (Some("inherit" | "off"), Some(_)) => Err(DomainError::InvalidInput(
            "projectGitAutoFetchOverrides.minutes is only allowed in custom mode".into(),
        )),
        _ => Err(DomainError::InvalidInput(
            "projectGitAutoFetchOverrides.mode must be inherit, off, or custom".into(),
        )),
    }
}

fn validate_project_auto_fetch_overrides(val: &Value) -> Result<Map<String, Value>, DomainError> {
    let obj = val.as_object().ok_or_else(|| {
        DomainError::InvalidInput("projectGitAutoFetchOverrides must be an object".into())
    })?;
    let mut out = Map::new();
    for (raw_key, rule) in obj {
        let key = normalize_override_key(raw_key).ok_or_else(|| {
            DomainError::InvalidInput("projectGitAutoFetchOverrides key must be non-empty".into())
        })?;
        if let Some(rule) = validate_project_auto_fetch_override(rule)? {
            out.insert(key, rule.clone());
        }
    }
    Ok(out)
}

fn normalize_worktree_cleanup_map(
    raw: Option<&Map<String, Value>>,
    is_project_override: bool,
) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = raw else {
        return if is_project_override {
            out
        } else {
            default_worktree_cleanup_map()
        };
    };
    if let Some(m) = obj.get("mode").and_then(|v| v.as_str()) {
        let norm_mode = if is_project_override {
            match m {
                "inherit" => "inherit",
                "custom" => "custom",
                _ => "off",
            }
        } else if m == "custom" {
            "custom"
        } else {
            // Corrupt legacy modes fail closed to "off".
            "off"
        };
        out.insert("mode".into(), json!(norm_mode));
    } else if !is_project_override {
        // Explicit "off" fail-closed when mode is missing or malformed on stored global rule.
        out.insert("mode".into(), json!("off"));
    }

    for bkey in [
        "worktreeOnDelete",
        "worktreeOnClose",
        "worktreeOnMerge",
        "worktreeUnchanged",
    ] {
        if let Some(b) = obj.get(bkey).and_then(|v| v.as_bool()) {
            out.insert(bkey.into(), Value::Bool(b));
        }
    }
    if !is_project_override && !out.contains_key("worktreeOnClose") {
        let mode_is_custom = out.get("mode").and_then(|v| v.as_str()) == Some("custom");
        out.insert("worktreeOnClose".into(), Value::Bool(mode_is_custom));
    }
    if let Some(v) = obj.get("worktreeSettledAfterDays") {
        if v.is_null() {
            out.insert("worktreeSettledAfterDays".into(), Value::Null);
        } else if let Some(n) = v.as_i64() {
            out.insert("worktreeSettledAfterDays".into(), json!(n.clamp(0, 3650)));
        }
    }
    if obj.contains_key("worktreeKeepWhen") || !is_project_override {
        let kw = normalize_worktree_keep_when(obj.get("worktreeKeepWhen").and_then(|v| v.as_str()));
        out.insert("worktreeKeepWhen".into(), json!(kw));
    }
    out
}

fn normalize_project_overrides_map(raw: Option<&Map<String, Value>>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = raw else {
        return out;
    };
    for (k, v) in obj {
        let Some(ckey) = normalize_override_key(k) else {
            continue;
        };
        if v.is_null() {
            continue;
        }
        let norm_rule = normalize_worktree_cleanup_map(v.as_object(), true);
        if !norm_rule.is_empty() {
            out.insert(ckey, Value::Object(norm_rule));
        }
    }
    out
}

fn normalize_project_auto_fetch_overrides_map(raw: Value) -> Map<String, Value> {
    let Value::Object(map) = raw else {
        return Map::new();
    };
    map.into_iter()
        .filter_map(|(key, rule)| {
            validate_project_auto_fetch_override(&rule).ok()??;
            Some((normalize_override_key(&key)?, rule))
        })
        .collect()
}

/// Resolves the main repository root directory from a worktree's `root` and `git_common_dir`.
/// Handles relative `.git` paths cleanly by anchoring them at `root`.
pub fn main_repo_root_from_common_dir(root: &str, common_dir: Option<&str>) -> Option<String> {
    let cd_raw = common_dir?.trim();
    if cd_raw.is_empty() {
        return None;
    }
    let cd_path = Path::new(cd_raw);
    let abs_cd = if cd_path.is_absolute() {
        cd_path.to_path_buf()
    } else {
        let r = Path::new(root.trim());
        if r.as_os_str().is_empty() {
            return None;
        }
        lexical_normalize_path(&r.join(cd_path))
    };
    let disp = normalize_folder(&clean_display_path(&abs_cd));
    let resolved = canonical_folder_key(&disp).unwrap_or(disp);
    let trimmed = resolved.trim_end_matches('/');
    if trimmed.ends_with("/.git") {
        let parent = Path::new(trimmed).parent()?;
        canonical_folder_key(&clean_display_path(parent))
            .or_else(|| Some(normalize_folder(&clean_display_path(parent))))
    } else if !trimmed.is_empty() {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn lexical_normalize_path(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Shared custom-override merge helper used identically by rule resolution AND `any_cleanup_rule_active`.
/// Never lets disabled global thresholds or global `worktreeKeepWhen: "never"` leak into a custom
/// project override when `global_rule.mode != "custom"`.
pub fn merge_custom_rule(global_rule: &Value, ov: &Value) -> Value {
    let global_is_custom = global_rule.get("mode").and_then(|v| v.as_str()) == Some("custom");
    let mut merged = if global_is_custom {
        normalize_worktree_cleanup_map(global_rule.as_object(), false)
    } else {
        off_worktree_cleanup_defaults()
    };
    if let Some(ov_obj) = ov.as_object() {
        for (k, v) in normalize_worktree_cleanup_map(Some(ov_obj), true) {
            if k == "worktreeKeepWhen" && !ov_obj.contains_key("worktreeKeepWhen") {
                continue;
            }
            merged.insert(k, v);
        }
    }
    merged.insert("mode".into(), json!("custom"));
    Value::Object(merged)
}

pub fn rule_is_active(rule: &Value) -> bool {
    let Some(mode) = rule.get("mode").and_then(|v| v.as_str()) else {
        return false;
    };
    if mode != "custom" {
        return false;
    }
    rule.get("worktreeOnMerge")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || rule
            .get("worktreeSettledAfterDays")
            .and_then(|v| v.as_i64())
            .is_some()
        || rule
            .get("worktreeUnchanged")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
}

pub fn normalized_global_cleanup_rule(settings: &Map<String, Value>) -> Value {
    Value::Object(normalize_worktree_cleanup_map(
        settings.get("worktreeCleanup").and_then(|v| v.as_object()),
        false,
    ))
}

/// Returns the per-project override entry matching any candidate folder (same key matching as cleanup).
pub fn find_project_override<'a>(
    ov_map: &'a Map<String, Value>,
    candidates: &[&str],
) -> Option<&'a Value> {
    if ov_map.is_empty() {
        return None;
    }
    for &raw in candidates {
        let canon = canonical_folder_key(raw);
        if let Some(c) = canon.as_deref() {
            if let Some(rule) = ov_map.get(&format!("local::{c}")).or_else(|| ov_map.get(c)) {
                return Some(rule);
            }
        }
        let norm = normalize_folder(raw);
        if !norm.is_empty() && canon.as_deref() != Some(norm.as_str()) {
            if let Some(rule) = ov_map
                .get(&format!("local::{norm}"))
                .or_else(|| ov_map.get(&norm))
            {
                return Some(rule);
            }
        }
        if !raw.is_empty() {
            if let Some(rule) = ov_map.get(raw) {
                return Some(rule);
            }
        }
        // Stored keys may use a symlink or an unnormalized path.
        if let Some(c) = canon.as_deref() {
            if let Some(rule) = ov_map.iter().find_map(|(key, rule)| {
                let path = key.strip_prefix("local::").unwrap_or(key);
                (canonical_folder_key(path).as_deref() == Some(c)).then_some(rule)
            }) {
                return Some(rule);
            }
        }
    }
    None
}

pub fn resolve_project_cleanup_rule(
    global_rule: &Value,
    settings: &Map<String, Value>,
    candidates: &[&str],
) -> Value {
    let safe_global = Value::Object(normalize_worktree_cleanup_map(
        global_rule.as_object(),
        false,
    ));
    let Some(ov) = settings
        .get("projectCleanupOverrides")
        .and_then(Value::as_object)
        .and_then(|ov_map| find_project_override(ov_map, candidates))
    else {
        return safe_global;
    };
    match ov.get("mode").and_then(|v| v.as_str()) {
        Some("off") => Value::Object(off_worktree_cleanup_defaults()),
        Some("custom") => merge_custom_rule(&safe_global, ov),
        Some("inherit") | None => safe_global,
        _ => Value::Object(off_worktree_cleanup_defaults()),
    }
}

/// Effective auto-fetch interval in minutes for a project folder; None = disabled.
pub fn resolve_project_auto_fetch_minutes(
    settings: &Map<String, Value>,
    candidates: &[&str],
) -> Option<u64> {
    if let Some(ov) = settings
        .get("projectGitAutoFetchOverrides")
        .and_then(Value::as_object)
        .and_then(|ov_map| find_project_override(ov_map, candidates))
    {
        match ov.get("mode").and_then(Value::as_str) {
            Some("off") => return None,
            Some("custom") => return ov.get("minutes").and_then(Value::as_u64),
            _ => {}
        }
    }
    let minutes = settings
        .get("gitAutoFetchMinutes")
        .and_then(Value::as_u64)
        .unwrap_or(15);
    (minutes != 0).then_some(minutes)
}

pub fn any_cleanup_rule_active(settings: &Map<String, Value>) -> bool {
    let global_rule = normalized_global_cleanup_rule(settings);
    if rule_is_active(&global_rule) {
        return true;
    }
    if let Some(ov_map) = settings
        .get("projectCleanupOverrides")
        .and_then(|v| v.as_object())
    {
        for ov in ov_map.values() {
            if ov.get("mode").and_then(|v| v.as_str()) == Some("custom") {
                let merged = merge_custom_rule(&global_rule, ov);
                if rule_is_active(&merged) {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn validates_known_settings_and_rejects_unknown_or_bad_values() {
        let mut ok_patch = Map::new();
        ok_patch.insert("unloadGraceSeconds".into(), json!(15));
        ok_patch.insert("prPollSeconds".into(), json!(10));
        ok_patch.insert("settledThreadCleanupAction".into(), json!("archive_thread"));
        ok_patch.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "custom",
                "worktreeOnDelete": true,
                "worktreeKeepWhen": "never"
            }),
        );
        let validated = validate_settings_patch(&ok_patch).unwrap();
        assert_eq!(validated["unloadGraceSeconds"], json!(15));

        let mut bad_key = Map::new();
        bad_key.insert("theme".into(), json!("keep-light"));
        assert!(matches!(
            validate_settings_patch(&bad_key),
            Err(DomainError::InvalidInput(_))
        ));

        let mut bad_enum = Map::new();
        bad_enum.insert(
            "worktreeCleanup".into(),
            json!({ "worktreeKeepWhen": "typo" }),
        );
        assert!(matches!(
            validate_settings_patch(&bad_enum),
            Err(DomainError::InvalidInput(_))
        ));

        let mut bad_poll = Map::new();
        bad_poll.insert("prPollSeconds".into(), json!(1));
        assert!(matches!(
            validate_settings_patch(&bad_poll),
            Err(DomainError::InvalidInput(_))
        ));
    }

    #[test]
    fn validates_git_auto_fetch_settings() {
        for val in [json!(0), json!(15), json!(1440)] {
            let patch = json!({ "gitAutoFetchMinutes": val });
            assert_eq!(
                validate_settings_patch(patch.as_object().unwrap()).unwrap(),
                *patch.as_object().unwrap()
            );
        }
        for val in [json!(-1), json!(1441), json!(1.5), json!("15"), Value::Null] {
            let patch = json!({ "gitAutoFetchMinutes": val });
            assert!(matches!(
                validate_settings_patch(patch.as_object().unwrap()),
                Err(DomainError::InvalidInput(_))
            ));
        }
        let patch = json!({
            "projectGitAutoFetchOverrides": {
                "local::/worktrees-example/null": null,
                "local::/worktrees-example/inherit": { "mode": "inherit" },
                "local::/worktrees-example/off/": { "mode": "off" },
                "local::/worktrees-example/minimum": { "mode": "custom", "minutes": 1 },
                "/worktrees-example/maximum": { "mode": "custom", "minutes": 1440 }
            }
        });
        let clean = validate_settings_patch(patch.as_object().unwrap()).unwrap();
        assert_eq!(
            clean["projectGitAutoFetchOverrides"],
            json!({
                "local::/worktrees-example/off": { "mode": "off" },
                "local::/worktrees-example/minimum": { "mode": "custom", "minutes": 1 },
                "/worktrees-example/maximum": { "mode": "custom", "minutes": 1440 }
            })
        );
        for invalid_map in [
            Value::Null,
            json!([]),
            json!({ " ": { "mode": "off" } }),
            json!({ "local::": { "mode": "off" } }),
        ] {
            let patch = json!({ "projectGitAutoFetchOverrides": invalid_map });
            assert!(matches!(
                validate_settings_patch(patch.as_object().unwrap()),
                Err(DomainError::InvalidInput(_))
            ));
        }
        for invalid_rule in [
            json!("off"),
            json!({}),
            json!({ "mode": "unknown" }),
            json!({ "mode": "inherit", "extra": true }),
            json!({ "mode": "inherit", "minutes": 5 }),
            json!({ "mode": "off", "minutes": 5 }),
            json!({ "mode": "custom" }),
            json!({ "mode": "custom", "minutes": 0 }),
            json!({ "mode": "custom", "minutes": 1441 }),
            json!({ "mode": "custom", "minutes": 1.5 }),
            json!({ "mode": "custom", "minutes": "5" }),
        ] {
            let patch = json!({
                "projectGitAutoFetchOverrides": { "/worktrees-example/repo": invalid_rule }
            });
            assert!(matches!(
                validate_settings_patch(patch.as_object().unwrap()),
                Err(DomainError::InvalidInput(_))
            ));
        }
    }

    #[test]
    fn normalizes_stored_git_auto_fetch_settings() {
        for (stored, expected) in [(json!(-1), 0), (json!(1441), 1440), (json!("15"), 15)] {
            assert_eq!(
                normalize_stored_setting_entry("gitAutoFetchMinutes", stored),
                Some(json!(expected))
            );
        }
        assert_eq!(
            normalize_stored_setting_entry(
                "projectGitAutoFetchOverrides",
                json!({
                    "mbp::/worktrees-example/minimum/": { "mode": "custom", "minutes": 1 },
                    "/worktrees-example/off": { "mode": "off" },
                    "/worktrees-example/inherit": { "mode": "inherit" },
                    "/worktrees-example/below-minimum": { "mode": "custom", "minutes": 0 },
                    "/worktrees-example/above-maximum": { "mode": "custom", "minutes": 1441 },
                    "/worktrees-example/bad-off": { "mode": "off", "minutes": 15 },
                    "/worktrees-example/unknown": { "mode": "unknown" }
                }),
            ),
            Some(json!({
                "mbp::/worktrees-example/minimum": { "mode": "custom", "minutes": 1 },
                "/worktrees-example/off": { "mode": "off" }
            }))
        );
    }

    #[test]
    fn resolves_project_git_auto_fetch_minutes() {
        let settings = json!({
            "gitAutoFetchMinutes": 15,
            "projectGitAutoFetchOverrides": {
                "/worktrees-example/inherit": { "mode": "inherit" },
                "local::/worktrees-example/off": { "mode": "off" },
                "/worktrees-example/custom": { "mode": "custom", "minutes": 4 }
            }
        });
        let mut settings = settings.as_object().unwrap().clone();
        let inherit = ["/worktrees-example/inherit"];
        let absent = ["/worktrees-example/absent"];
        let off = ["/worktrees-example/missing", "/worktrees-example/off/"];
        let custom = ["/worktrees-example/custom"];
        assert_eq!(
            resolve_project_auto_fetch_minutes(&settings, &inherit),
            Some(15)
        );
        assert_eq!(
            resolve_project_auto_fetch_minutes(&settings, &absent),
            Some(15)
        );
        assert_eq!(resolve_project_auto_fetch_minutes(&settings, &off), None);
        settings.insert("gitAutoFetchMinutes".into(), json!(0));
        assert_eq!(resolve_project_auto_fetch_minutes(&settings, &absent), None);
        assert_eq!(
            resolve_project_auto_fetch_minutes(&settings, &custom),
            Some(4)
        );
    }

    #[test]
    fn corrupt_stored_values_fail_closed_and_off_global_does_not_leak() {
        let norm_wt = normalize_stored_setting_entry(
            "worktreeCleanup",
            json!({
                "mode": "bogus_mode",
                "worktreeKeepWhen": "typo_keep_when",
                "worktreeOnDelete": true
            }),
        )
        .unwrap();
        assert_eq!(norm_wt["mode"], json!("off"));
        assert_eq!(norm_wt["worktreeKeepWhen"], json!("uncommitted-changes"));

        // A custom project rule must not inherit cleanup thresholds or keepWhen from a disabled global rule.
        let mut settings = Map::new();
        settings.insert(
            "worktreeCleanup".into(),
            json!({
                "mode": "off",
                "worktreeOnDelete": true,
                "worktreeSettledAfterDays": 1,
                "worktreeKeepWhen": "never"
            }),
        );
        settings.insert(
            "projectCleanupOverrides".into(),
            json!({
                "local::/repo/app": {
                    "mode": "custom",
                    "worktreeOnMerge": true
                }
            }),
        );
        let resolved =
            resolve_project_cleanup_rule(&settings["worktreeCleanup"], &settings, &["/repo/app"]);
        assert_eq!(resolved["mode"], json!("custom"));
        assert_eq!(resolved["worktreeOnMerge"], json!(true));
        assert_eq!(resolved["worktreeOnDelete"], json!(false));
        assert_eq!(resolved["worktreeSettledAfterDays"], Value::Null);
        assert_eq!(resolved["worktreeKeepWhen"], json!("uncommitted-changes"));
        assert!(any_cleanup_rule_active(&settings));
    }

    #[test]
    fn main_repo_root_anchors_relative_dot_git() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let root_str = clean_display_path(&repo);
        let got = main_repo_root_from_common_dir(&root_str, Some(".git"));
        let expected = canonical_folder_key(&root_str);
        assert_eq!(got, expected);
    }

    #[test]
    fn fleet_settings_validation_and_two_tier_merge() {
        let mut bad = Map::new();
        bad.insert("projectCleanupOverrides".into(), json!({}));
        assert!(validate_fleet_settings_patch(&bad).is_err());

        let mut fleet_patch = Map::new();
        fleet_patch.insert("unloadGraceSeconds".into(), json!(45));
        fleet_patch.insert("worktreeBaseDir".into(), json!("~/wt"));
        let clean_fleet = validate_fleet_settings_patch(&fleet_patch).unwrap();
        assert_eq!(clean_fleet["unloadGraceSeconds"], json!(45));

        let bad_entry = FleetSettingEntry {
            value: Some(json!("ok")),
            hlc: "not-a-timestamp".into(),
            tombstone: false,
        };
        assert!(validate_fleet_setting_entry("worktreeBaseDir", &bad_entry).is_err());

        // 'Never' is null here, 0 on the wire, and both from a peer.
        let never: FleetSettingEntry =
            serde_json::from_value(json!({ "value": null, "hlc": "1/a" })).unwrap();
        assert_eq!(never.value, Some(Value::Null));
        let key = "sidebarAutoSettleAfterDays".to_string();
        let sent = fleet_entries_for_wire(BTreeMap::from([(key.clone(), never)]));
        assert_eq!(sent[&key].value, Some(json!(0)));
        assert_eq!(
            normalize_stored_setting_entry(&key, json!(0)),
            Some(Value::Null)
        );

        let mut defaults = Map::new();
        defaults.insert("unloadGraceSeconds".into(), json!(10));
        defaults.insert("unloadSettledWhenIdle".into(), json!(true));
        defaults.insert("worktreeBaseDir".into(), json!(""));

        let mut overrides = Map::new();
        overrides.insert("unloadGraceSeconds".into(), json!(90));

        let eff = compute_effective_settings(&defaults, &clean_fleet, &overrides);
        assert_eq!(eff["unloadGraceSeconds"], json!(90));
        assert_eq!(eff["worktreeBaseDir"], json!("~/wt"));
        assert_eq!(eff["unloadSettledWhenIdle"], json!(true));
    }

    #[test]
    fn validates_and_normalizes_snooze_wake_policy() {
        assert!(FLEET_SYNCED_KEYS.contains(&"snoozeWakePolicy"));
        assert!(SYNCED_SETTINGS_KEYS.contains(&"snoozeWakePolicy"));

        for val in ["never", "on_escalation"] {
            let mut patch = Map::new();
            patch.insert("snoozeWakePolicy".into(), json!(val));
            let clean = validate_fleet_settings_patch(&patch).unwrap();
            assert_eq!(clean["snoozeWakePolicy"], json!(val));
        }

        for invalid in [json!("always"), json!(true), Value::Null] {
            let mut patch = Map::new();
            patch.insert("snoozeWakePolicy".into(), invalid);
            assert!(matches!(
                validate_settings_patch(&patch),
                Err(DomainError::InvalidInput(_))
            ));
        }

        assert_eq!(
            normalize_stored_setting_entry("snoozeWakePolicy", json!("on_escalation")),
            Some(json!("on_escalation"))
        );
        assert_eq!(
            normalize_stored_setting_entry("snoozeWakePolicy", json!("bogus")),
            Some(json!("never"))
        );
    }

    #[test]
    fn validates_and_normalizes_child_await_mode() {
        for mode in ["auto", "manual"] {
            let patch = json!({ "childAwaitMode": mode });
            assert_eq!(
                validate_fleet_settings_patch(patch.as_object().unwrap()).unwrap(),
                *patch.as_object().unwrap()
            );
            assert_eq!(
                normalize_stored_setting_entry("childAwaitMode", json!(mode)),
                Some(json!(mode))
            );
        }
        for invalid in [json!("always"), json!(true), Value::Null] {
            let patch = json!({ "childAwaitMode": invalid });
            assert!(validate_settings_patch(patch.as_object().unwrap()).is_err());
            assert_eq!(
                normalize_stored_setting_entry("childAwaitMode", invalid),
                Some(json!("auto"))
            );
        }
    }

    #[test]
    fn retired_inactive_worktree_cleanup_subkey_is_ignored() {
        let retired = concat!("worktree", "AfterDays");
        let current_rule = json!({ "mode": "custom", "worktreeSettledAfterDays": 10 });
        let mut old_rule = current_rule.clone();
        old_rule[retired] = json!("not a valid threshold");
        let patch = json!({
            "worktreeCleanup": old_rule,
            "projectCleanupOverrides": { "/repo": old_rule }
        });
        let clean = validate_settings_patch(patch.as_object().unwrap()).unwrap();
        assert_eq!(clean["worktreeCleanup"], current_rule);
        assert_eq!(
            clean["projectCleanupOverrides"],
            json!({ "/repo": current_rule })
        );
        for key in ["worktreeCleanup", "projectCleanupOverrides"] {
            assert_eq!(
                normalize_stored_setting_entry(key, patch[key].clone()),
                normalize_stored_setting_entry(key, clean[key].clone())
            );
        }

        let retired_only = json!({ (retired): 1 });
        let patch = json!({ "worktreeCleanup": retired_only });
        let clean = validate_fleet_settings_patch(patch.as_object().unwrap()).unwrap();
        assert_eq!(
            normalize_stored_setting_entry("worktreeCleanup", retired_only),
            None
        );
        assert_eq!(
            normalize_stored_setting_entry("worktreeCleanup", clean["worktreeCleanup"].clone()),
            None
        );
    }

    #[test]
    fn worktree_on_close_defaults_validation_and_legacy_normalization() {
        let def_map = default_worktree_cleanup_map();
        assert_eq!(def_map["mode"], json!("custom"));
        assert_eq!(def_map["worktreeOnClose"], json!(true));
        assert_eq!(
            off_worktree_cleanup_defaults()["worktreeOnClose"],
            json!(false)
        );

        let mut ok_patch = Map::new();
        ok_patch.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "custom", "worktreeOnClose": false }),
        );
        let validated = validate_settings_patch(&ok_patch).unwrap();
        assert_eq!(
            validated["worktreeCleanup"]["worktreeOnClose"],
            json!(false)
        );

        let mut bad_patch = Map::new();
        bad_patch.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "custom", "worktreeOnClose": "yes" }),
        );
        assert!(matches!(
            validate_settings_patch(&bad_patch),
            Err(DomainError::InvalidInput(_))
        ));

        // Legacy global custom rule missing worktreeOnClose defaults to true; mode=off defaults to false.
        let legacy_custom = normalize_stored_setting_entry(
            "worktreeCleanup",
            json!({ "mode": "custom", "worktreeOnDelete": true }),
        )
        .unwrap();
        assert_eq!(legacy_custom["worktreeOnClose"], json!(true));

        let legacy_off = normalize_stored_setting_entry(
            "worktreeCleanup",
            json!({ "mode": "off", "worktreeOnDelete": true }),
        )
        .unwrap();
        assert_eq!(legacy_off["worktreeOnClose"], json!(false));

        // Global mode=off with stale worktreeOnClose=true must not leak into custom project override.
        let mut settings = Map::new();
        settings.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "off", "worktreeOnClose": true }),
        );
        settings.insert(
            "projectCleanupOverrides".into(),
            json!({ "local::/repo/app": { "mode": "custom", "worktreeOnMerge": true } }),
        );
        let resolved =
            resolve_project_cleanup_rule(&settings["worktreeCleanup"], &settings, &["/repo/app"]);
        assert_eq!(resolved["worktreeOnClose"], json!(false));

        // worktreeOnClose alone must not trigger periodic 15m sweep (rule_is_active stays false).
        let mut close_only = Map::new();
        close_only.insert(
            "worktreeCleanup".into(),
            json!({ "mode": "custom", "worktreeOnClose": true, "worktreeOnDelete": true }),
        );
        assert!(!rule_is_active(&close_only["worktreeCleanup"]));
        assert!(!any_cleanup_rule_active(&close_only));
    }

    #[test]
    fn validates_and_normalizes_session_handoff_settings() {
        assert!(FLEET_SYNCED_KEYS.contains(&"sessionHandoff"));
        assert!(SYNCED_SETTINGS_KEYS.contains(&"sessionHandoff"));
        assert!(SYNCED_SETTINGS_KEYS.contains(&"projectHandoffOverrides"));
        assert!(!FLEET_SYNCED_KEYS.contains(&"projectHandoffOverrides"));

        let mut patch = Map::new();
        patch.insert(
            "sessionHandoff".into(),
            json!({
                "mode": "handoff_only",
                "sourceDisposition": "archive",
                "codeScope": "committed_only",
                "crossAgentFallback": false,
                "gitignoredPolicy": "exclude",
                "gitignoredPatterns": [".env.local"]
            }),
        );
        let clean = validate_fleet_settings_patch(&patch).unwrap();
        assert_eq!(clean["sessionHandoff"]["mode"], json!("handoff_only"));
        assert_eq!(
            clean["sessionHandoff"]["gitignoredPatterns"],
            json!([".env.local"])
        );

        let mut ov_patch = Map::new();
        ov_patch.insert(
            "projectHandoffOverrides".into(),
            json!({
                "remote:github.com/isac322/herdr-keep": {
                    "overrideMode": "custom",
                    "mode": "native_only"
                },
                "local::/tmp/drop": {
                    "overrideMode": "inherit"
                }
            }),
        );
        let clean_ov = validate_settings_patch(&ov_patch).unwrap();
        assert_eq!(
            clean_ov["projectHandoffOverrides"]["remote:github.com/isac322/herdr-keep"]["mode"],
            json!("native_only")
        );
        assert!(
            clean_ov["projectHandoffOverrides"]
                .as_object()
                .unwrap()
                .get("local::/tmp/drop")
                .is_none()
        );

        let mut bad = Map::new();
        bad.insert("sessionHandoff".into(), json!({ "mode": "bogus" }));
        assert!(matches!(
            validate_settings_patch(&bad),
            Err(DomainError::InvalidInput(_))
        ));

        let norm = normalize_stored_setting_entry(
            "sessionHandoff",
            json!({ "mode": "invalid", "sourceDisposition": "keep_live" }),
        )
        .unwrap();
        assert_eq!(norm["mode"], json!("auto"));
        assert_eq!(norm["sourceDisposition"], json!("keep_live"));
    }
}
