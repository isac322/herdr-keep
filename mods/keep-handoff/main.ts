import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { focused, spaces } from "herdr";
import type {
  AgentRuntimeInfo,
  HandoffPreflightReport,
  KeepCx,
  KeepState,
  ThemePalette,
  ViewScope,
} from "../../src/keep_types.ts";
import {
  ACTION_ICON,
  C,
  I,
  UI,
  t,
  AGENT_CATALOG,
  agentMeta,
  renderAgentIcon,
  getState,
  lookupSessionView,
  getMachineOptions,
  getDaemonPeers,
  handoffIssueText,
  listCursorIndex,
  localHostTooltip,
  machineIcon,
  machineTone,
  handoffPreflight,
  hostCodeFont,
  shortFolder,
  handoffStart,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  openSettingsDialog,
  zedBtn,
  zedSeg,
  zedSwitch,
  zedInteractive,
  zedCheckbox,
  zedEmpty,
  zedMenuList,
  zedMenuRow,
  zedDisclosureHeader,
  zedDlgHead,
  zedDlgFoot,
  zedPopupFrame,
  zedScrollRegion,
  bindPopupEscapeKey,
  copyToClipboard,
  middleTruncate,
  zedIconBtn,
  normalizeKey,
  createViewScope,
  formatHostLabel,
  flexTruncateText,
  withFrameSnapshot,
  overlayProps,
} from "../../src/keep_core.ts";

interface MachineRow {
  key: string;
  label: string;
  isCurrent: boolean;
  online: boolean;
  osArch: string;
  /** Connection state, for the note on a machine that cannot be picked. */
  state: string;
}

interface HarnessOption {
  id: string;
  name: string;
  installed: boolean;
  handoffNative: boolean;
  supportsPrompt: boolean;
}

interface HarnessRow {
  opt: HarnessOption;
  isSource: boolean;
  enabled: boolean;
  selected: boolean;
}

const POPUP_WIDTH = 320;
/** Right insets that center the check of a row, a chevron and a small icon button under Close in the head. */
const CHECK_INSET = Math.round((UI.dlgHeadH - UI.iconSm) / 2);
const CHEVRON_INSET = (UI.dlgHeadH - UI.icon) / 2;
const ICON_BTN_INSET = (UI.dlgHeadH - UI.btnSmH) / 2;
const PEER_LIST_H = 168;

/** The command that settles a check, run on the target machine. */
const ISSUE_COMMANDS: Record<string, string> = {
  linux_linger_disabled: "loginctl enable-linger",
  gh_auth_missing: "gh auth login",
};
/** Caveats that go away once something is set up on the target machine; the others only inform. */
const SETUP_ISSUES = new Set([...Object.keys(ISSUE_COMMANDS), "used_mcp_missing", "codex_provider_mismatch"]);
/** What the switch does to the thread it leaves behind. */
const SOURCE_FATES: Record<string, { icon: string; text: string }> = {
  settle_unload: { icon: ACTION_ICON.settle, text: "handoff.sourceSettle" },
  archive: { icon: ACTION_ICON.archive, text: "handoff.sourceArchive" },
  keep_live: { icon: "info", text: "handoff.sourceKeep" },
};
const FATE_H = 32;

/** Notes for a state that says more than "Offline". */
const STATE_LABEL_KEYS: Record<string, string> = {
  connecting: "settings.machineStateConnecting",
  needs_login: "settings.machineStateNeedsLogin",
  unreachable: "settings.machineStateUnreachable",
  not_installed: "settings.machineStateNotInstalled",
};
const PRIMARY_HARNESS_ORDER = ["claude", "codex", "agy", "omo", "opencode", "gemini", "pi", "cursor"];

function formatSize(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function peerInstalledAgents(peer: Record<string, any> | undefined): AgentRuntimeInfo[] {
  if (!peer) return [];
  const raw = peer.installedAgents ?? peer.installed_agents;
  return Array.isArray(raw) ? (raw as AgentRuntimeInfo[]) : [];
}

function harnessDisplayName(agentId: string): string {
  if (agentId === "shell") return "Shell";
  const cat = AGENT_CATALOG.find((a) => a.id === agentId);
  if (cat?.name) return cat.name;
  return agentMeta(agentId).name || agentId;
}

export default class KeepHandoff extends View {
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  peerScroll!: ScrollHandle | null;
  bodyScroll!: ScrollHandle | null;
  handle!: FocusHandle;
  _preflightSeq!: number;
  _lastTabId!: string | null;
  _lastPreflightKey!: string | null;
  targetMachine!: string | null;
  explicitAgent!: string | null;
  showHarnessMenu!: boolean;
  /** Row of the open harness menu under the arrow keys; null follows the selected one. */
  private harnessAt: number | null = null;
  preflight!: HandoffPreflightReport | null;
  preflightLoading!: boolean;
  preflightErr!: string | null;
  showOptions!: boolean;
  showCaveats!: boolean;
  cleanHandoff!: boolean;
  gitignoredSelected!: Record<string, boolean>;
  waitForIdle!: boolean;
  starting!: boolean;
  private copied: string | null = null;

  private liveProps(initial?: Record<string, any> | null): Record<string, any> {
    return overlayProps(this, initial);
  }

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-handoff",
      overlay: p.overlay as string | undefined,
      autoReconnect: false,
    });
    bindPopupEscapeKey(cx);
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.peerScroll = ScrollHandle.new();
    this.bodyScroll = ScrollHandle.new();
    this._preflightSeq = 0;
    this._lastTabId = this.tabId();
    this._lastPreflightKey = null;
    this.targetMachine = null;
    this.explicitAgent = null;
    this.showHarnessMenu = false;
    this.preflight = null;
    this.preflightLoading = false;
    this.preflightErr = null;
    this.showOptions = false;
    this.showCaveats = false;
    this.cleanHandoff = false;
    this.gitignoredSelected = {};
    this.waitForIdle = true;
    this.starting = false;

    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);

    const machines = this.buildMachines(getState());
    const remoteTargets = machines.filter((m) => !m.isCurrent);
    const firstTarget = remoteTargets.find((m) => m.online) || remoteTargets[0] || null;
    if (firstTarget) {
      this.targetMachine = firstTarget.key;
      if (this._lastTabId) {
        this._lastPreflightKey = this.preflightKey(this._lastTabId, firstTarget.key, null);
      }
      this.refreshPreflight(cx);
    }
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    this.peerScroll?.release?.();
    this.peerScroll = null;
    this.bodyScroll?.release?.();
    this.bodyScroll = null;
    this.handle?.release();
    const p = this.liveProps();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
  }

  tabId(): string | null {
    return this.liveProps().tabId || focused()?.tab || null;
  }

  srcMachine(st: KeepState): string {
    const id = this.tabId();
    const sess = id ? lookupSessionView(st.sessions, id) : null;
    if (sess?.machine) return sess.machine;
    const sp = id ? spaces().find((s: any) => s?.tabs?.some((tb: any) => tb.id === id)) : null;
    return sp?.machine || "local";
  }

  srcAgent(st: KeepState): string {
    if (this.preflight?.agent) return this.preflight.agent;
    const id = this.tabId();
    const sess = id ? lookupSessionView(st.sessions, id) : null;
    const candidate = sess?.liveAgent || sess?.lastKnownAgent || sess?.snapshot?.agent || "";
    return typeof candidate === "string" && candidate.trim() ? candidate.trim() : "shell";
  }

  private preflightKey(tabId: string, targetMachine: string, targetAgent: string | null): string {
    return `${tabId}::${targetMachine}::${targetAgent || ""}`;
  }

  buildMachines(st: KeepState): MachineRow[] {
    const src = this.srcMachine(st);
    const srcNorm = !src || src === "local" ? "local" : src;
    const opts = getMachineOptions();
    const peersByName = new Map(
      getDaemonPeers()
        .filter((p) => p?.name)
        .map((p) => [p.name, p])
    );

    const seenKeys = new Set<string>();
    const out: MachineRow[] = [];

    const pushRow = (key: string, isCurrent: boolean, online: boolean, osArch: string, state: string) => {
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      out.push({
        key,
        label: formatHostLabel(key),
        isCurrent,
        online: isCurrent ? true : online,
        osArch,
        state,
      });
    };

    for (const opt of opts) {
      const key = opt.name || "local";
      const isCurrent = key === srcNorm;
      const peer = opt.name ? (peersByName.get(opt.name) as Record<string, any> | undefined) : undefined;
      const online =
        key === "local"
          ? true
          : (opt.state === "connected" || opt.layout === "ready") &&
            peer?.state !== "not_installed" &&
            peer?.state !== "needs_login" &&
            !peer?.protocol_mismatch;
      const osStr = typeof peer?.os === "string" ? peer.os : "";
      const archStr = typeof peer?.arch === "string" ? peer.arch : "";
      const osArch = osStr && archStr ? `${osStr}/${archStr}` : osStr || archStr || "";
      const peerState = peer?.state && peer.state !== "connected" ? peer.state : opt.state;
      pushRow(key, isCurrent, online, osArch, peer?.protocol_mismatch ? "mismatch" : peerState || "offline");
    }

    for (const [name, pRaw] of peersByName.entries()) {
      if (!name) continue;
      const peer = pRaw as Record<string, any>;
      const isCurrent = name === srcNorm;
      const online =
        peer?.state === "connected" &&
        peer?.state !== "not_installed" &&
        peer?.state !== "needs_login" &&
        !peer?.protocol_mismatch;
      const osStr = typeof peer?.os === "string" ? peer.os : "";
      const archStr = typeof peer?.arch === "string" ? peer.arch : "";
      const osArch = osStr && archStr ? `${osStr}/${archStr}` : osStr || archStr || "";
      pushRow(name, isCurrent, online, osArch, peer?.protocol_mismatch ? "mismatch" : peer?.state || "offline");
    }

    if (!seenKeys.has(srcNorm)) {
      out.unshift({
        key: srcNorm,
        label: formatHostLabel(srcNorm),
        isCurrent: true,
        online: true,
        osArch: "",
        state: "connected",
      });
    } else {
      // Keep current machine anchored at the top for predictable spatial order.
      out.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
    }

    return out;
  }

  targetRuntimeAgents(targetKey: string | null): AgentRuntimeInfo[] {
    if (
      this.preflight &&
      this.preflight.targetMachine === targetKey &&
      Array.isArray(this.preflight.targetInstalledAgents) &&
      this.preflight.targetInstalledAgents.length > 0
    ) {
      return this.preflight.targetInstalledAgents;
    }
    if (!targetKey || targetKey === "local") return [];
    const peer = getDaemonPeers().find((p) => p?.name === targetKey) as Record<string, any> | undefined;
    return peerInstalledAgents(peer);
  }

  buildHarnessOptions(srcAgentId: string, targetKey: string | null): HarnessOption[] {
    const runtime = this.targetRuntimeAgents(targetKey);
    const hasProbe = runtime.length > 0;
    const runtimeById = new Map(runtime.map((r) => [r.agent, r]));

    const catIds = AGENT_CATALOG.map((a) => a.id);
    const orderedIds: string[] = [];
    const pushUnique = (id: string) => {
      if (id && id !== "shell" && !orderedIds.includes(id) && catIds.includes(id)) orderedIds.push(id);
    };
    pushUnique(srcAgentId);
    for (const id of PRIMARY_HARNESS_ORDER) pushUnique(id);
    for (const id of catIds) pushUnique(id);

    const out: HarnessOption[] = orderedIds.map((id) => {
      const cat = AGENT_CATALOG.find((a) => a.id === id);
      const info = runtimeById.get(id);
      const installed = hasProbe ? Boolean(info?.installed) : true;
      return {
        id,
        name: cat?.name || id,
        installed,
        handoffNative: Boolean(cat?.handoffNative),
        supportsPrompt: Boolean(cat?.supportsHandoffPrompt),
      };
    });

    // Show installed & prompt-capable harnesses first while keeping source agent anchored first.
    const rest = out.filter((o) => o.id !== srcAgentId);
    rest.sort((a, b) => {
      const aOk = a.installed && a.supportsPrompt ? 1 : 0;
      const bOk = b.installed && b.supportsPrompt ? 1 : 0;
      if (aOk !== bOk) return bOk - aOk;
      if (a.installed !== b.installed) return Number(b.installed) - Number(a.installed);
      return 0;
    });
    const head = out.filter((o) => o.id === srcAgentId);
    const combined = [...head, ...rest].filter((o) => {
      // Keep source harness + installed or primary choices so the inline list stays compact.
      if (o.id === srcAgentId) return true;
      if (hasProbe) return o.installed || PRIMARY_HARNESS_ORDER.slice(0, 4).includes(o.id);
      return PRIMARY_HARNESS_ORDER.slice(0, 5).includes(o.id);
    });

    const shellOpt: HarnessOption = {
      id: "shell",
      name: "Shell",
      installed: true,
      handoffNative: false,
      supportsPrompt: true,
    };
    if (srcAgentId === "shell") combined.unshift(shellOpt);
    else combined.push(shellOpt);
    return combined;
  }

  selectedGitignored(): string[] {
    return Object.entries(this.gitignoredSelected)
      .filter(([, on]) => Boolean(on))
      .map(([path]) => path);
  }

  refreshPreflight(cx: KeepCx | AsyncContext | null = null): void {
    const id = this.tabId();
    const target = this.targetMachine;
    if (!id || !target) return;
    this._lastPreflightKey = this.preflightKey(id, target, this.explicitAgent);
    const src = this.srcMachine(getState());
    const seq = ++this._preflightSeq;
    this.preflightLoading = true;
    this.preflightErr = null;
    (cx as any)?.notify?.();

    const runCheck = async () => {
      try {
        const report = await handoffPreflight({
          tabId: id,
          srcMachine: src === "local" ? null : src,
          targetMachine: target,
          mode: this.cleanHandoff ? "handoff_only" : null,
          targetAgent: this.explicitAgent,
          includeGitignored: this.selectedGitignored(),
        });
        if (!this._scope || this._scope.closed || seq !== this._preflightSeq) return;
        this.preflight = report;
        this.preflightLoading = false;
        this.preflightErr = null;
        if (Array.isArray(report?.gitignoredCandidates)) {
          const nextSel: Record<string, boolean> = { ...this.gitignoredSelected };
          for (const cnd of report.gitignoredCandidates) {
            if (!(cnd.path in nextSel)) nextSel[cnd.path] = Boolean(cnd.selected);
          }
          this.gitignoredSelected = nextSel;
        }
        (cx as any)?.notify?.();
      } catch (err: any) {
        if (!this._scope || this._scope.closed || seq !== this._preflightSeq) return;
        this.preflight = null;
        this.preflightLoading = false;
        this.preflightErr = String(err?.message || err);
        (cx as any)?.notify?.();
      }
    };
    void runCheck();
  }

  triggerStart(cx: KeepCx | Context): void {
    const id = this.tabId();
    const target = this.targetMachine;
    if (!id || !target || this.starting) return;
    const src = this.srcMachine(getState());
    const st = getState();
    const cand = this.buildMachines(st).find((m) => m.key === target);
    if (!cand || cand.isCurrent || !cand.online) return;
    if (this.preflight && !this.preflight.canMove) return;

    this.starting = true;
    cx?.notify?.();
    const isSessionBusy = Boolean(this.preflight && (this.preflight.isBusy || (this.preflight.busyChildren || 0) > 0));
    const waitForIdle = Boolean(isSessionBusy ? this.waitForIdle : false);
    const srcAgent = this.srcAgent(st);
    const srcCat = AGENT_CATALOG.find((a) => a.id === srcAgent);
    const effectiveCross = Boolean(this.explicitAgent && this.explicitAgent !== srcAgent);
    const forceHandoffOnly = this.cleanHandoff || effectiveCross || (srcAgent !== "shell" && !srcCat?.handoffNative);
    void handoffStart({
      tabId: id,
      srcMachine: src === "local" ? null : src,
      targetMachine: target,
      mode: forceHandoffOnly ? "handoff_only" : null,
      targetAgent: this.explicitAgent,
      includeGitignored: this.selectedGitignored(),
      waitForIdle,
      cleanHandoff: this.cleanHandoff,
    })
      .then(() => {
        if (this._scope?.closed) return;
        this.starting = false;
        closePopupAction(this.liveProps(), "handoff_started");
      })
      .catch((err: any) => {
        if (this._scope?.closed) return;
        this.starting = false;
        this.preflightErr = String(err?.message || err);
        cx?.notify?.();
      });
  }

  private selectMachine(key: string, cx: Context): void {
    if (this.targetMachine === key) return;
    this.targetMachine = key;
    this.showHarnessMenu = false;
    const nextAgents = this.targetRuntimeAgents(key);
    if (
      this.explicitAgent &&
      this.explicitAgent !== "shell" &&
      nextAgents.length > 0 &&
      !nextAgents.some((a) => a.agent === this.explicitAgent && a.installed)
    ) {
      this.explicitAgent = null;
    }
    this.preflight = null;
    this.refreshPreflight(cx);
  }

  private toggleHarnessMenu(open: boolean, cx: Context): void {
    this.showHarnessMenu = open;
    this.harnessAt = null;
    cx.notify();
  }

  private pickHarness(row: HarnessRow, cx: Context): void {
    this.explicitAgent = row.isSource ? null : row.opt.id;
    this.toggleHarnessMenu(false, cx);
    this.refreshPreflight(cx);
  }

  /** A problem that stops the switch: what it is, then what to do about it. */
  private blockRow(c: ThemePalette, title: string, hint = "", detail: string | null = null): Element {
    return h_flex()
      .w_full()
      .min_w(0)
      .gap(8)
      .items_start()
      .when(Boolean(detail), (x) => x.tooltip(detail!))
      .child(
        div()
          .flex_none()
          .pt(2)
          .child(svg(I("alert-circle")).size(UI.icon).text_color(c.error))
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(div().text_size(UI.fsSub).text_color(c.error).child(title))
          .when(Boolean(hint), (x) => x.child(div().text_size(UI.fsSub).text_color(c.muted).child(hint)))
      );
  }

  /** One caveat of the switch, in the label column. `command` settles it, run on the other machine. */
  private caveatRow(c: ThemePalette, title: string, hint: string, command: string | null): Element {
    const copied = command != null && this.copied === command;
    return v_flex()
      .w_full()
      .min_w(0)
      .child(
        div()
          .pr(UI.inset - ICON_BTN_INSET)
          .text_size(UI.fsSub)
          .text_color(c.fg)
          .child(title)
      )
      .when(command == null && Boolean(hint), (x) =>
        x.child(
          div()
            .pr(UI.inset - ICON_BTN_INSET)
            .text_size(UI.fsSub)
            .text_color(c.muted)
            .child(hint)
        )
      )
      .when(command != null, (x) =>
        x.child(
          h_flex()
            .w_full()
            .min_w(0)
            .h(UI.btnSmH)
            .gap(6)
            .items_center()
            .child(div().flex_none().text_size(UI.fsSub).text_color(c.muted).child(hint))
            // The box is as wide as its command; Copy sits in the icon column of the popup.
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .child(
                  div()
                    .min_w(0)
                    .px(6)
                    .py(2)
                    .bg(c.raised)
                    .child(
                      flexTruncateText(command, {
                        size: UI.fsMeta,
                        color: c.fg,
                        fontFamily: hostCodeFont().family,
                        flex: false,
                      })
                    )
                )
            )
            .child(
              zedIconBtn(c, {
                id: `ho-copy-${command!.split(" ")[0]}`,
                icon: copied ? "check" : "copy",
                tip: copied ? t("common.copied") : t("handoff.copyCommand", { command }),
                size: "sm",
                onClick: (_e, c2) => {
                  copyToClipboard(command!, c2);
                  this.copied = command;
                  c2.notify();
                },
              })
            )
        )
      );
  }

  /** A folding row under the machines. Its icon, label and value share their columns. */
  private settingRow(
    c: ThemePalette,
    {
      id,
      icon,
      label,
      caveat = false,
      value = "",
      note = null,
      expanded,
      onToggle,
    }: {
      id: string;
      icon: Element;
      label: string;
      /** A notice that folds, and has no value. */
      caveat?: boolean;
      value?: string;
      note?: string | null;
      expanded: boolean;
      onToggle: (cx: Context) => void;
    }
  ): Element {
    return zedDisclosureHeader(
      h_flex()
        .w_full()
        .h(UI.listRowH)
        .flex_none()
        .pl(UI.inset)
        .pr(CHEVRON_INSET)
        .gap(8)
        .items_center()
        .hover((sh) => sh.bg(c.hover))
        .child(icon)
        .child(
          caveat
            ? flexTruncateText(label, { size: UI.fsSub, color: c.muted })
            : div().flex_none().text_size(UI.fsControl).text_color(c.fg).child(label)
        )
        .when(!caveat, (row) =>
          row.child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(4)
              .items_center()
              .justify_end()
              .child(flexTruncateText(value, { size: UI.fsMeta, color: c.muted, flex: false }))
              .when(note != null, (el) =>
                el
                  .child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child("·"))
                  .child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(note!))
              )
          )
        )
        .child(
          svg(I(expanded ? "chevron-up" : "chevron-down"))
            .size(UI.icon)
            .flex_none()
            .text_color(c.dim)
        ),
      { id, label: value ? `${label}: ${value}` : label, expanded, stopProp: true, onToggle }
    );
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const st = getState();
      const id = this.tabId();
      if (id !== this._lastTabId) {
        this._lastTabId = id;
        this._lastPreflightKey = null;
        this.explicitAgent = null;
        this.showHarnessMenu = false;
        this.preflight = null;
        this.preflightErr = null;
      }

      const machines = this.buildMachines(st);
      const remoteMachines = machines.filter((m) => !m.isCurrent);
      let selectedCand = remoteMachines.find((m) => m.key === this.targetMachine) || null;
      if (!selectedCand && remoteMachines.length > 0 && !this.preflightLoading) {
        const nextFirst = remoteMachines.find((m) => m.online) || remoteMachines[0];
        this.targetMachine = nextFirst.key;
        selectedCand = nextFirst;
      }
      const nextPfKey =
        id && this.targetMachine && remoteMachines.length > 0
          ? this.preflightKey(id, this.targetMachine, this.explicitAgent)
          : null;
      if (
        nextPfKey &&
        nextPfKey !== this._lastPreflightKey &&
        !this.preflightLoading &&
        this._scope &&
        !this._scope.closed
      ) {
        this._lastPreflightKey = nextPfKey;
        this._scope.after(1, () => this.refreshPreflight(cx as KeepCx), cx as KeepCx);
      }

      const pf = this.preflight;
      const srcAgent = this.srcAgent(st);
      const srcCat = AGENT_CATALOG.find((a) => a.id === srcAgent);
      const effectiveAgent = this.explicitAgent || pf?.targetAgent || srcAgent;
      const effectiveCat = AGENT_CATALOG.find((a) => a.id === effectiveAgent);
      const isCrossHarness = effectiveAgent !== srcAgent;
      const isFallback = Boolean(pf?.willFallback && !this.explicitAgent && effectiveAgent !== srcAgent);
      const isExplicitCross = Boolean(this.explicitAgent && this.explicitAgent !== srcAgent);
      const usesHandoffMd = Boolean(
        this.cleanHandoff ||
          pf?.willFallback ||
          isCrossHarness ||
          (srcAgent !== "shell" && !effectiveCat?.handoffNative)
      );
      const cleanForced = Boolean(isCrossHarness || (srcAgent !== "shell" && !srcCat?.handoffNative));

      const harnessRows: HarnessRow[] = this.buildHarnessOptions(srcAgent, this.targetMachine).map((opt) => {
        const isSource = opt.id === srcAgent;
        const enabled = opt.id === "shell" || (opt.installed && opt.supportsPrompt);
        return {
          opt,
          isSource,
          enabled,
          selected: enabled && (isSource ? !this.explicitAgent : this.explicitAgent === opt.id),
        };
      });
      const harnessCursor = this.harnessAt ?? harnessRows.findIndex((r) => r.selected);
      const modeLabel = (native: boolean, agent: string): string | null =>
        !native ? t("handoff.modeHandoff") : agent === "shell" ? null : t("handoff.modeNative");

      // Deduplicate alerts already represented inline (busy strip, offline badge, harness note).
      const dedupedIssues = (pf?.issues || []).filter(
        (iss) => iss.code !== "session_busy" && iss.code !== "target_offline" && iss.code !== "cross_agent_fallback"
      );
      const blockers = dedupedIssues.filter((iss) => iss.severity === "block");
      const warnings = dedupedIssues.filter((iss) => iss.severity !== "block");

      const target = this.targetMachine || "local";
      const blockRows = blockers.map((issue) => {
        const { title, hint } = handoffIssueText(issue, target);
        return this.blockRow(c, title, hint, issue.detail);
      });
      if (this.preflightErr) blockRows.unshift(this.blockRow(c, this.preflightErr));
      const extraFiles = this.selectedGitignored().length;
      const optionsValue =
        [
          cleanForced || this.cleanHandoff ? t("handoff.cleanHandoffShort") : null,
          extraFiles ? t("handoff.optionsFiles", { n: extraFiles }) : null,
        ]
          .filter(Boolean)
          .join(" · ") || t("handoff.optionsDefault");
      const fate = SOURCE_FATES[pf?.sourceDisposition ?? ""] ?? SOURCE_FATES.settle_unload;

      const canStart =
        Boolean(id && selectedCand?.online && !this.starting && !this.preflightLoading && !this.preflightErr) &&
        (!pf || pf.canMove);

      const isSessionBusy = Boolean(pf && (pf.isBusy || (pf.busyChildren || 0) > 0));
      const startLabel = this.preflightLoading
        ? t("common.loading")
        : isSessionBusy
          ? this.waitForIdle
            ? t("handoff.queueBtn")
            : t("handoff.startBtn")
          : t("handoff.switchBtn", { target: middleTruncate(formatHostLabel(this.targetMachine), 20) });

      const renderMachineRow = (cand: MachineRow) => {
        const disabled = !cand.isCurrent && !cand.online;
        const active = !cand.isCurrent && !disabled && cand.key === this.targetMachine;
        return zedMenuRow(c, {
          id: `ho-peer-${cand.key}`,
          label: cand.label,
          tooltip: localHostTooltip(cand.key),
          icon: machineIcon(cand.key),
          // Up, Down and Enter act on the target, until the open agent list takes them; then a check marks it.
          chosen: active && !this.showHarnessMenu,
          current: active && this.showHarnessMenu,
          disabled,
          readOnly: cand.isCurrent,
          selectable: true,
          trailing: cand.isCurrent
            ? t("handoff.currentBadge")
            : cand.online
              ? cand.osArch
              : div()
                  .flex_none()
                  .text_size(UI.fsMeta)
                  .text_color(c[machineTone(cand.state)])
                  .child(t(STATE_LABEL_KEYS[cand.state] || "handoff.offlineBadge")),
          onClick: (_e, c2) => this.selectMachine(cand.key, c2),
        }).pr(CHECK_INSET);
      };

      const columnH = Number(this.liveProps().columnH) || 0;
      // Between the head and the foot, so both stay in view when the column is short.
      const bodyRegion = (content: Element): Element =>
        zedScrollRegion(
          v_flex()
            .w_full()
            .when(columnH > 0, (el) =>
              el.max_h(Math.max(0, columnH - UI.dlgHeadH - (remoteMachines.length ? FATE_H : 0) - UI.dlgActionH - 2))
            ),
          "handoff-body-scroll",
          this.bodyScroll,
          { trackScroll: true, bar: "fit", children: [content] }
        );
      const frame = zedPopupFrame(c, {
        id: "keep-handoff-popup",
        width: POPUP_WIDTH,
        focusHandle: this.handle,
        onEscape: () => {
          if (this.showHarnessMenu) {
            this.toggleHarnessMenu(false, cx);
            return;
          }
          closePopupAction(this.liveProps(), "escape");
        },
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (!nk.unmodified) return;
          if (this.showHarnessMenu) {
            const usable = harnessRows.flatMap((r, idx) => (r.enabled ? [idx] : []));
            const next = listCursorIndex(nk.key, usable.indexOf(harnessCursor), usable.length);
            if (next !== null) {
              c2.stop_propagation();
              this.harnessAt = usable[next];
              c2.notify();
            } else if (nk.key === "enter" && harnessRows[harnessCursor]?.enabled) {
              c2.stop_propagation();
              this.pickHarness(harnessRows[harnessCursor], c2);
            }
            return;
          }
          const targets = remoteMachines.filter((m) => m.online);
          const next = listCursorIndex(
            nk.key,
            targets.findIndex((m) => m.key === this.targetMachine),
            targets.length
          );
          if (next !== null) {
            c2.stop_propagation();
            this.peerScroll?.scroll_to_item(machines.indexOf(targets[next]));
            this.selectMachine(targets[next].key, c2);
          } else if (nk.key === "enter" && canStart) {
            c2.stop_propagation();
            this.triggerStart(c2);
          }
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .child(
            zedDlgHead(c, {
              icon: "server",
              title: t("handoff.pickerTitle"),
              onClose: () => closePopupAction(this.liveProps(), "cancel"),
              closeId: "ho-close",
            })
          )
          .child(
            bodyRegion(
              v_flex()
                .w_full()
                .flex_none()
                .child(
                  zedScrollRegion(
                    v_flex().w_full().max_h(PEER_LIST_H).border_t_1().border_color(c.ruleOnPopover),
                    "handoff-peer-scroll",
                    this.peerScroll,
                    {
                      trackScroll: true,
                      bar: "fit",
                      padY: UI.menuPadY,
                      children: machines.map(renderMachineRow),
                    }
                  )
                )
                // Empty remote state (current machine stays visible above)
                .when(remoteMachines.length === 0, (el) =>
                  el.child(
                    v_flex()
                      .border_t_1()
                      .border_color(c.ruleOnPopover)
                      .child(
                        zedEmpty(c, {
                          title: t("handoff.noPeersTitle"),
                          hint: t("handoff.noPeersSub"),
                          action: zedBtn(c, {
                            id: "ho-open-machines",
                            label: t("projectHome.openMachines"),
                            onClick: () => {
                              closePopupAction(this.liveProps(), "machines");
                              openSettingsDialog({ tab: "machines" });
                            },
                          }),
                        })
                      )
                  )
                )
                .when(remoteMachines.length > 0, (el) =>
                  el
                    // Compact 1-line harness picker + inline expandable list
                    .child(
                      v_flex()
                        .pt(UI.menuPadY)
                        .border_t_1()
                        .border_color(c.ruleOnPopover)
                        .child(
                          this.settingRow(c, {
                            id: "ho-harness-toggle",
                            icon: renderAgentIcon(agentMeta(effectiveAgent, c), UI.icon, { c }),
                            label: t("handoff.harnessLabel"),
                            value: harnessDisplayName(effectiveAgent),
                            note: modeLabel(!usesHandoffMd, effectiveAgent),
                            expanded: this.showHarnessMenu,
                            onToggle: (c2) => this.toggleHarnessMenu(!this.showHarnessMenu, c2),
                          })
                        )
                        .when(this.showHarnessMenu, (hEl) =>
                          hEl.child(
                            zedMenuList(
                              harnessRows.map((row, idx) => {
                                const { opt, isSource, enabled } = row;
                                const useNative =
                                  isSource && (opt.handoffNative || opt.id === "shell") && !this.cleanHandoff;
                                return zedMenuRow(c, {
                                  id: isSource ? "ho-harness-opt-source" : `ho-harness-opt-${opt.id}`,
                                  label: opt.name,
                                  icon: renderAgentIcon(agentMeta(opt.id, c), UI.icon, {
                                    c,
                                    opacity: enabled ? 1 : 0.6,
                                  }),
                                  trailing: !opt.installed
                                    ? t("handoff.notInstalled")
                                    : !opt.supportsPrompt
                                      ? t("handoff.unsupported")
                                      : modeLabel(useNative, opt.id),
                                  cursor: idx === harnessCursor,
                                  current: row.selected,
                                  selectable: true,
                                  disabled: !enabled,
                                  onClick: (_e, c2) => this.pickHarness(row, c2),
                                }).pr(CHECK_INSET);
                              })
                            ).bg(c.chrome)
                          )
                        )
                        .when(isFallback || isExplicitCross, (hNote) =>
                          hNote.child(
                            h_flex()
                              .w_full()
                              .min_w(0)
                              .px(UI.inset)
                              .pb(6)
                              .gap(8)
                              .items_start()
                              .child(
                                div()
                                  .w(UI.icon)
                                  .flex_none()
                                  .pt(2)
                                  .child(svg(I("info")).size(UI.iconSm).text_color(c.accentText))
                              )
                              .child(
                                div()
                                  .flex_1()
                                  .min_w(0)
                                  .text_size(UI.fsSub)
                                  .text_color(c.muted)
                                  .child(
                                    t(isFallback ? "handoff.fallbackNote" : "handoff.crossNote", {
                                      src: harnessDisplayName(srcAgent),
                                      dst: harnessDisplayName(effectiveAgent),
                                    })
                                  )
                              )
                          )
                        )
                    )
                    // Single-line busy control (replaces both legacy busy box and duplicate session_busy banner)
                    .when(isSessionBusy, (el2) =>
                      el2.child(
                        h_flex()
                          .w_full()
                          .px(UI.inset)
                          .h(UI.listRowH)
                          .gap(8)
                          .items_center()
                          .justify_between()
                          .child(
                            h_flex()
                              .gap(8)
                              .items_center()
                              .child(
                                h_flex()
                                  .w(UI.icon)
                                  .flex_none()
                                  .justify_center()
                                  .child(div().flex_none().size(6).rounded_full().bg(c.working))
                              )
                              .child(div().text_size(UI.fsSub).text_color(c.working).child(t("handoff.busyShort")))
                          )
                          .child(
                            zedSeg(
                              c,
                              "ho-busy",
                              [
                                { value: "wait", label: t("handoff.busyWaitShort") },
                                { value: "now", label: t("handoff.busyNowShort") },
                              ],
                              this.waitForIdle ? "wait" : "now",
                              (val, c2) => {
                                this.waitForIdle = val === "wait";
                                c2.notify();
                              },
                              { h: UI.btnSmH }
                            )
                          )
                      )
                    )
                    .child(
                      v_flex()
                        .child(
                          this.settingRow(c, {
                            id: "ho-opt-toggle",
                            icon: svg(I("sliders")).size(UI.icon).flex_none().text_color(c.muted),
                            label: t("handoff.optionsShort"),
                            value: optionsValue,
                            expanded: this.showOptions,
                            onToggle: (c2) => {
                              this.showOptions = !this.showOptions;
                              c2.notify();
                            },
                          })
                        )
                        .when(this.showOptions, (el3) =>
                          el3.child(
                            v_flex()
                              .pl(UI.inset + UI.icon + 8)
                              .pr(UI.inset)
                              .pt(4)
                              .pb(8)
                              .gap(8)
                              .child(
                                h_flex()
                                  .w_full()
                                  .justify_between()
                                  .items_center()
                                  .gap(8)
                                  .child(
                                    div()
                                      .flex_1()
                                      .text_size(UI.fsControl)
                                      .text_color(cleanForced ? c.dim : c.fg)
                                      .child(t("handoff.cleanHandoffShort"))
                                  )
                                  .child(
                                    zedSwitch(
                                      c,
                                      "ho-opt-clean",
                                      cleanForced || this.cleanHandoff,
                                      (_e, c2) => {
                                        if (cleanForced) return;
                                        this.cleanHandoff = !this.cleanHandoff;
                                        this.refreshPreflight(c2);
                                      },
                                      { label: t("handoff.cleanHandoffShort"), disabled: cleanForced }
                                    )
                                  )
                              )
                              .when(cleanForced, (x) =>
                                x.child(
                                  div().text_size(UI.fsSub).text_color(c.muted).child(t("handoff.cleanHandoffAuto"))
                                )
                              )
                              .when(Boolean(pf), (x) =>
                                x
                                  .child(
                                    h_flex()
                                      .w_full()
                                      .gap(8)
                                      .items_center()
                                      .justify_between()
                                      .text_size(UI.fsSub)
                                      .child(div().text_color(c.muted).child(t("handoff.estimatedSize")))
                                      .child(div().flex_none().text_color(c.fg).child(formatSize(pf!.estimatedBytes)))
                                  )
                                  .child(
                                    v_flex()
                                      .gap(2)
                                      .child(
                                        div().text_size(UI.fsSub).text_color(c.muted).child(t("handoff.targetPath"))
                                      )
                                      .child(
                                        flexTruncateText(shortFolder(pf!.targetCwdPreview, this.targetMachine) || "—", {
                                          size: UI.fsSub,
                                          color: c.fg,
                                          flex: false,
                                        }).tooltip(pf!.targetCwdPreview || "")
                                      )
                                      .when(Boolean(pf!.reuseWorktree), (y) =>
                                        y.child(
                                          div()
                                            .text_size(UI.fsSub)
                                            .text_color(c.muted)
                                            .child(t("handoff.reusesWorktree"))
                                        )
                                      )
                                  )
                              )
                              .when(Boolean(pf?.gitignoredCandidates?.length), (x) =>
                                x.child(
                                  v_flex()
                                    .child(
                                      div()
                                        .text_size(UI.fsSub)
                                        .text_color(c.muted)
                                        .child(t("handoff.includeGitignored"))
                                    )
                                    .children(
                                      (pf?.gitignoredCandidates || []).map((g, idx) => {
                                        const checked = Boolean(this.gitignoredSelected[g.path]);
                                        return zedInteractive(
                                          h_flex()
                                            .w_full()
                                            .h(UI.listRowH)
                                            .gap(8)
                                            .items_center()
                                            .hover((sh) => sh.bg(c.hover))
                                            .child(zedCheckbox(c, { checked }))
                                            .child(flexTruncateText(g.path, { size: UI.fsControl, color: c.fg }))
                                            .child(
                                              div()
                                                .text_size(UI.fsMeta)
                                                .text_color(c.dim)
                                                .child(formatSize(g.sizeBytes))
                                            ),
                                          {
                                            id: `ho-gi-${idx}`,
                                            role: "toggle",
                                            label: g.path,
                                            checked,
                                            stopProp: true,
                                            onClick: (_e, c2) => {
                                              this.gitignoredSelected = {
                                                ...this.gitignoredSelected,
                                                [g.path]: !checked,
                                              };
                                              this.refreshPreflight(c2);
                                            },
                                          }
                                        );
                                      })
                                    )
                                )
                              )
                          )
                        )
                    )
                    // Only what stops the switch is open and filled; the rest folds into one line.
                    .when(blockRows.length > 0, (x) =>
                      x.child(
                        v_flex()
                          .w_full()
                          .min_w(0)
                          .flex_none()
                          .px(UI.inset)
                          .py(8)
                          .gap(8)
                          .bg(c.errorSurface)
                          .children(blockRows)
                      )
                    )
                    .when(warnings.length > 0, (x) =>
                      x
                        .child(
                          this.settingRow(c, {
                            id: "ho-caveats",
                            icon: svg(I("info")).size(UI.icon).flex_none().text_color(c.muted),
                            label: [
                              blockRows.length === 0 && pf?.canMove && t("handoff.canSwitch"),
                              t(
                                warnings.every(({ code }) => SETUP_ISSUES.has(code))
                                  ? "handoff.caveatsSetUp"
                                  : "handoff.caveats",
                                {
                                  n: warnings.length,
                                }
                              ),
                            ]
                              .filter(Boolean)
                              .join(" · "),
                            caveat: true,
                            expanded: this.showCaveats,
                            onToggle: (c2) => {
                              this.showCaveats = !this.showCaveats;
                              c2.notify();
                            },
                          })
                        )
                        .when(this.showCaveats, (el) =>
                          el.child(
                            v_flex()
                              .w_full()
                              .min_w(0)
                              .flex_none()
                              .pl(UI.inset + UI.icon + 8)
                              .pr(ICON_BTN_INSET)
                              .pb(4)
                              .gap(8)
                              .children(
                                warnings.map((issue) => {
                                  const { title, hint } = handoffIssueText(issue, target);
                                  return this.caveatRow(c, title, hint, ISSUE_COMMANDS[issue.code] ?? null);
                                })
                              )
                          )
                        )
                    )
                )
            )
          )
          // What becomes of the thread left behind: apart from the caveats, right above the buttons.
          .when(remoteMachines.length > 0, (el) =>
            el.child(
              h_flex()
                .id("ho-source")
                .flex_none()
                .w_full()
                .h(FATE_H)
                .px(UI.inset)
                .gap(8)
                .items_center()
                .border_t(1)
                .border_color(c.ruleOnPopover)
                .when(pf != null, (x) =>
                  x
                    .child(svg(I(fate.icon)).size(UI.icon).flex_none().text_color(c.muted))
                    .child(flexTruncateText(t(fate.text), { size: UI.fsSub, color: c.muted }))
                )
            )
          )
          .child(
            zedDlgFoot(c, {
              rightEl: h_flex()
                .gap(8)
                .child(
                  zedBtn(c, {
                    id: "ho-cancel",
                    label: t("common.cancel"),
                    variant: "ghost",
                    minW: 64,
                    onClick: () => closePopupAction(this.liveProps(), "cancel"),
                  })
                )
                .child(
                  zedBtn(c, {
                    id: "ho-start",
                    label: startLabel,
                    icon: this.preflightLoading || this.starting ? "spinner" : null,
                    kbd: canStart ? "↵" : null,
                    variant: "primary",
                    minW: 64,
                    disabled: !canStart,
                    onClick: (_e, c2) => this.triggerStart(c2),
                  })
                ),
            })
          ),
      });
      if (!columnH) return frame;
      // The popup covers the column over its trigger: the card sits at the bottom, and a press on
      // the empty part above it closes the popup like a press anywhere else outside.
      return v_flex()
        .w_full()
        .h(columnH)
        .child(
          zedInteractive(div().flex_1().w_full(), {
            id: "ho-outside",
            role: "button",
            label: t("common.close"),
            cursorPointer: false,
            onClick: () => closePopupAction(this.liveProps(), "cancel"),
          })
        )
        .child(frame.flex_none());
    }, this._scope);
  }
}
