// Single semantic constants module aligned with protocol/session_semantics.json.
// Verified in CI against protocol/session_semantics.json and Rust server domain constants.

export const SESSION_SHELVES = ["active", "pinned", "snoozed", "settled", "archived"] as const;
export type SessionShelf = (typeof SESSION_SHELVES)[number];

export const ACTIVITY_SEVERITY: Record<string, number> = {
  pending_approval: 6,
  awaiting_input: 5,
  failed: 4,
  working: 3,
  plan_ready: 2,
  completed: 1,
  idle: 0,
};

export const ATTENTION_PRIORITY = ["pending_approval", "awaiting_input", "failed", "woke", "plan_ready"] as const;

export const ELEVATED_ATTENTION_KINDS = new Set<string>(ATTENTION_PRIORITY);

export const ATTENTION_URGENCY_RANKS: Record<string, number> = {
  pending_approval: 6,
  awaiting_input: 5,
  failed: 4,
  woke: 3,
  plan_ready: 2,
  unread: 0,
  completed: 0,
};

export const WORKING_HYSTERESIS_MAX_MS = 120_000;
export const DEFAULT_WORKING_HYSTERESIS_MS = 2_000;
export const RESUME_RESTORE_WOKE_GRACE_MS = 15_000;

export function normalizeRawHostStatus(rawStatus: unknown, statusKind?: unknown): string {
  const s = String(rawStatus || "idle")
    .trim()
    .toLowerCase();
  const kind = String(statusKind || "")
    .trim()
    .toLowerCase();
  if (s === "working" || s === "running" || s === "busy") return "working";
  if (s === "blocked" || s === "pending_approval" || s === "approval") {
    if (kind === "question") return "awaiting_input";
    if (kind === "plan" || kind === "plan_ready") return "plan_ready";
    return "pending_approval";
  }
  if (s === "waiting" || s === "awaiting_input" || s === "input") return "awaiting_input";
  if (s === "failed" || s === "error") return "failed";
  if (s === "plan_ready" || s === "plan") return "plan_ready";
  if (s === "completed" || s === "done") return "completed";
  return "idle";
}

/** The agent stopped mid-task until the user answers, so ending its terminal loses the request. */
export function isWaitingOnUser(activity: string | null | undefined): boolean {
  return activity === "pending_approval" || activity === "awaiting_input" || activity === "plan_ready";
}

/** Work that ending the terminal would lose. Mirrors `ActivityKind::is_busy_for_archive` in the daemon. */
export function isBusyActivity(activity: string | null | undefined): boolean {
  return activity === "working" || isWaitingOnUser(activity);
}

export function activitySeverity(status: string | null | undefined): number {
  if (!status) return 0;
  return ACTIVITY_SEVERITY[status] ?? 0;
}

export function isElevatedAttentionKind(kind: string | null | undefined): boolean {
  return Boolean(kind && ELEVATED_ATTENTION_KINDS.has(kind));
}
