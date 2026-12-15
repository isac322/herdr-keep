// Shared session/workspace test factories for headless Keep UI tests.

export function mkSessionView(overrides = {}) {
  const now = overrides.now ?? Date.now();
  const id = overrides.id ?? "tb1";
  const shelf =
    overrides.shelf ??
    (overrides.archivedAt != null
      ? "archived"
      : overrides.settled
        ? "settled"
        : overrides.snoozedUntil > now
          ? "snoozed"
          : overrides.pinnedAt != null
            ? "pinned"
            : "active");
  const residency = overrides.residency ?? (overrides.unloaded ? "unloaded" : "live");
  const ownActivity = overrides.ownActivity ?? overrides.lastStatus ?? "idle";
  const effectiveActivity = overrides.effectiveActivity ?? ownActivity;
  const isWorkingEffective = overrides.isWorkingEffective ?? effectiveActivity === "working";
  const attentionKind =
    overrides.attentionKind !== undefined
      ? overrides.attentionKind
      : ["pending_approval", "awaiting_input", "failed", "plan_ready"].includes(effectiveActivity)
        ? effectiveActivity
        : overrides.wake != null && shelf === "active" && !isWorkingEffective
          ? "woke"
          : null;
  const primaryAttention =
    overrides.primaryAttention !== undefined
      ? overrides.primaryAttention
      : attentionKind
        ? {
            kind: attentionKind,
            source: attentionKind === "woke" ? "system" : "self",
            urgencyRank:
              attentionKind === "pending_approval"
                ? 6
                : attentionKind === "awaiting_input"
                  ? 5
                  : attentionKind === "failed"
                    ? 4
                    : attentionKind === "woke"
                      ? 3
                      : 2,
            elevatesInActive: true,
            childAddress: null,
            sinceMs: overrides.sinceMs ?? null,
          }
        : null;
  return {
    id,
    spaceId: overrides.spaceId ?? "sp1",
    machine: overrides.machine ?? null,
    revision: overrides.revision ?? 1,
    liveEpoch: overrides.liveEpoch ?? 1,
    title: overrides.title ?? "",
    titleSource: overrides.titleSource ?? "auto",
    jsonlTitle: overrides.jsonlTitle ?? "",
    shelf,
    residency,
    pinnedAt: overrides.pinnedAt ?? null,
    settledAt: overrides.settledAt ?? null,
    settledReason: overrides.settledReason ?? null,
    settledWhileWorking: overrides.settledWhileWorking ?? false,
    snoozedAt: overrides.snoozedAt ?? null,
    snoozedUntil: overrides.snoozedUntil ?? null,
    archivedAt: overrides.archivedAt ?? null,
    unloadedAt: overrides.unloadedAt ?? null,
    parked: overrides.parked ?? null,
    snapshot: overrides.snapshot ?? null,
    ownActivity,
    effectiveActivity,
    isWorkingEffective,
    hasBusyPane:
      overrides.hasBusyPane ??
      (isWorkingEffective || effectiveActivity === "pending_approval" || effectiveActivity === "awaiting_input"),
    statusKind: overrides.statusKind ?? null,
    statusMsg: overrides.statusMsg ?? null,
    statusProgress: overrides.statusProgress ?? null,
    workingSince: overrides.workingSince ?? null,
    workingLeftAt: overrides.workingLeftAt ?? null,
    awaitingChildrenSince: overrides.awaitingChildrenSince ?? null,
    wake: overrides.wake ?? null,
    unread: overrides.unread ?? false,
    seenTurn: overrides.seenTurn ?? 0,
    lastTurn: overrides.lastTurn ?? 0,
    turnStarts: overrides.turnStarts ?? 0,
    primaryAttention,
    lastKnownAgent: overrides.lastKnownAgent ?? null,
    liveAgent: overrides.liveAgent ?? null,
    transcriptId: overrides.transcriptId ?? overrides.snapshot?.transcriptId ?? null,
    transcriptFile: overrides.transcriptFile ?? overrides.snapshot?.transcriptFile ?? null,
    handoffLineage: overrides.handoffLineage ?? null,
    handoffBanner: overrides.handoffBanner ?? null,
    agentStartedAtMs: overrides.agentStartedAtMs ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    lastActivityAt: overrides.lastActivityAt ?? now,
    children: overrides.children ?? {
      total: 0,
      working: 0,
      attention: 0,
      failed: 0,
      done: 0,
      idle: 0,
      hasActive: false,
      hasCrossProject: false,
      items: [],
    },
    recentFailedChildren: overrides.recentFailedChildren ?? [],
    detachedFromTab: overrides.detachedFromTab ?? null,
    detachedTerminal: overrides.detachedTerminal ?? null,
    guards: overrides.guards ?? {
      canArchive: true,
      canAutoUnload: true,
      canAutoSettle: true,
      settleNeedsCascadeConfirm: false,
      activeChildCount: 0,
    },
    trackedPrs: overrides.trackedPrs ?? null,
    ...(overrides.fromSnap !== undefined ? { fromSnap: overrides.fromSnap } : {}),
    ...(overrides.resuming !== undefined ? { resuming: overrides.resuming } : {}),
    ...(overrides.unloading !== undefined ? { unloading: overrides.unloading } : {}),
    ...(overrides.checkingResult !== undefined ? { checkingResult: overrides.checkingResult } : {}),
  };
}

export function patchSessionView(base, patch = {}) {
  const next = { ...(base || {}) };
  delete next.primaryAttention;
  delete next.isWorkingEffective;
  Object.assign(next, patch);
  if ("ownActivity" in patch && !("effectiveActivity" in patch)) next.effectiveActivity = patch.ownActivity;
  if (!("shelf" in patch)) {
    const s = next.shelf;
    if (s === "snoozed" && !(next.snoozedUntil > Date.now())) delete next.shelf;
  }
  return mkSessionView(next);
}

export function seedWorkspace(drv) {
  const { host, core, resetLayout, now } = drv;
  const tNow = now();
  host.shared.clear();
  host.runs.length = 0;
  host.overlays.length = 0;
  host.closedOverlays.length = 0;
  host.props = {};
  host.shared.set("keep.headerOwnerAlive", { at: tNow });
  resetLayout({ sideHidden: false, panelHidden: false, panelTab: "diff", bannerHidden: false });

  host.spaces = [
    {
      id: "sp1",
      name: "alpha",
      folder: "/tmp/alpha",
      machine: null,
      active: true,
      tabs: [
        { id: "tb1", index: 1, name: "Active Thread", named: true, active: true, settled: false },
        { id: "tb2", index: 2, name: "Working Thread", named: true, active: false, settled: false },
        { id: "tb3", index: 3, name: "Settled Thread", named: true, active: false, settled: true },
        { id: "tb4", index: 4, name: "Snoozed Thread", named: true, active: false, settled: false },
      ],
    },
  ];
  host.panes = [
    { pane: "p1", tab: "tb1", terminal: "term1", status: "idle", cwd: "/tmp/alpha", program: "claude" },
    { pane: "p2", tab: "tb2", terminal: "term2", status: "working", cwd: "/tmp/alpha", program: "omo" },
    { pane: "p3", tab: "tb3", mod: "keep-dormant", cwd: "/tmp/alpha" },
    { pane: "p4", tab: "tb4", terminal: "term4", status: "idle", cwd: "/tmp/alpha", program: "codex" },
  ];
  host.terminals = [
    { address: "term1", status: "idle", turn: 2, labels: { "keep.session_id": "sid-abc" } },
    { address: "term2", status: "working", turn: 3 },
    { address: "term4", status: "idle", turn: 1 },
  ];
  host.agents = [
    { address: "term1", status: "idle" },
    { address: "term2", status: "working" },
    { address: "term4", status: "idle" },
  ];
  host.focused = { space: "sp1", tab: "tb1", pane: "p1" };

  core.mutateState((d) => {
    d.projects = {
      "local::/tmp/alpha": {
        key: "local::/tmp/alpha",
        name: "alpha",
        folder: "/tmp/alpha",
        machine: null,
        createdAt: tNow - 10000,
        updatedAt: tNow,
      },
      "local::/tmp/idle-proj": {
        key: "local::/tmp/idle-proj",
        name: "idle-proj",
        folder: "/tmp/idle-proj",
        machine: null,
        createdAt: tNow - 20000,
        updatedAt: tNow - 5000,
      },
    };
    d.gitCache = {
      "local::/tmp/alpha": {
        checkedAt: tNow,
        isGit: true,
        root: "/tmp/alpha",
        commonDir: "/tmp/alpha/.git",
        branch: "feat/ui",
        isWorktree: true,
        dirty: true,
        aheadCount: 1,
      },
    };
    d.prCache = {
      "local::/tmp/alpha:feat/ui": {
        checkedAt: tNow,
        number: 42,
        title: "Scale UI",
        url: "https://github.com/org/repo/pull/42",
        state: "OPEN",
        additions: 10,
        deletions: 2,
      },
    };
    d.sessions = {
      tb1: mkSessionView({
        now: tNow,
        id: "tb1",
        spaceId: "sp1",
        title: "Active Thread",
        ownActivity: "idle",
        lastActivityAt: tNow,
        createdAt: tNow - 5000,
        updatedAt: tNow,
        trackedPrs: [
          {
            repo: "github.com/org/repo",
            branch: "feat/ui",
            number: 42,
            state: "OPEN",
            url: "https://github.com/org/repo/pull/42",
            title: "Scale UI",
            additions: 10,
            deletions: 2,
          },
        ],
      }),
      tb2: mkSessionView({
        now: tNow,
        id: "tb2",
        spaceId: "sp1",
        title: "Working Thread",
        ownActivity: "working",
        workingSince: tNow - 2000,
        lastActivityAt: tNow,
        createdAt: tNow - 4000,
        updatedAt: tNow,
      }),
      tb3: mkSessionView({
        now: tNow,
        id: "tb3",
        spaceId: "sp1",
        title: "Settled Thread",
        shelf: "settled",
        settledAt: tNow - 60000,
        residency: "unloaded",
        unloadedAt: tNow - 30000,
        lastActivityAt: tNow - 60000,
        transcriptId: "sid-old",
        snapshot: {
          agent: "claude",
          title: "Settled Thread",
          cwd: "/tmp/alpha",
          branch: "old",
          transcriptId: "sid-old",
          previewLines: ["done"],
        },
      }),
      tb4: mkSessionView({
        now: tNow,
        id: "tb4",
        spaceId: "sp1",
        title: "Snoozed Thread",
        shelf: "snoozed",
        snoozedUntil: tNow + 3600000,
        snoozedAt: tNow - 1000,
        lastActivityAt: tNow - 1000,
      }),
    };
    d.ui.toast = {
      id: "t1",
      message: "Settled 1 thread",
      undoAction: { type: "unsettle", tabId: "tb3" },
      createdAt: tNow,
    };
  });
}
