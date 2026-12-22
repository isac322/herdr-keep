import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props, focused, spaces } from "herdr";
import type { AgentRuntimeInfo, HandoffPreflightReport, KeepCx, KeepState, ViewScope } from "../../src/keep_types.ts";
import {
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
  getLocalHostLabel,
  handoffPreflight,
  handoffStart,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  openSettingsDialog,
  zedBtn,
  zedSeg,
  zedSwitch,
  zedInteractive,
  zedDlgHead,
  zedDlgFoot,
  zedPopupFrame,
  bindPopupEscapeKey,
  normalizeKey,
  createViewScope,
  formatHostLabel,
  flexTruncateText,
  hostCodeFont,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

interface MachineRow {
  key: string;
  label: string;
  isCurrent: boolean;
  online: boolean;
  osArch: string;
  stateLabel: string | null;
}

interface HarnessOption {
  id: string;
  name: string;
  installed: boolean;
  handoffNative: boolean;
  supportsPrompt: boolean;
}

const POPUP_WIDTH = 268;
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

function harnessShortName(agentId: string): string {
  if (agentId === "shell") return "Shell";
  const cat = AGENT_CATALOG.find((a) => a.id === agentId);
  if (cat?.id === "omp") return "omp";
  if (cat?.id === "agy") return "agy";
  if (cat?.id === "claude") return "Claude";
  return cat?.name || agentId;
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
  preflight!: HandoffPreflightReport | null;
  preflightLoading!: boolean;
  preflightErr!: string | null;
  showOptions!: boolean;
  cleanHandoff!: boolean;
  gitignoredSelected!: Record<string, boolean>;
  waitForIdle!: boolean;
  starting!: boolean;

  private liveProps(fallback?: Record<string, unknown> | null): Record<string, any> {
    const live = props();
    if (live && typeof live === "object") {
      this._props =
        fallback && typeof fallback === "object" && fallback.overlay && !live.overlay
          ? { ...live, overlay: fallback.overlay }
          : live;
      return this._props;
    }
    if (fallback && typeof fallback === "object") {
      this._props = { ...fallback };
      return this._props;
    }
    return this._props || {};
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

  close(): void | Promise<void> {
    const closing = this._scope?.close();
    this._scope = null;
    this.peerScroll?.release?.();
    this.peerScroll = null;
    this.bodyScroll?.release?.();
    this.bodyScroll = null;
    this.handle?.release();
    const p = this.liveProps();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    return closing;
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

    const pushRow = (key: string, label: string, isCurrent: boolean, online: boolean, osArch: string) => {
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      out.push({
        key,
        label,
        isCurrent,
        online: isCurrent ? true : online,
        osArch,
        stateLabel: isCurrent ? t("handoff.currentBadge") : !online ? t("handoff.offlineBadge") : null,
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
      const label = key === "local" ? getLocalHostLabel() || formatHostLabel("local") : opt.name || key;
      pushRow(key, label, isCurrent, online, osArch);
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
      pushRow(name, name, isCurrent, online, osArch);
    }

    if (!seenKeys.has(srcNorm)) {
      const selfLabel = srcNorm === "local" ? getLocalHostLabel() || formatHostLabel("local") : srcNorm;
      out.unshift({
        key: srcNorm,
        label: selfLabel,
        isCurrent: true,
        online: true,
        osArch: "",
        stateLabel: t("handoff.currentBadge"),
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
        this.preflightErr = String(err?.message || err || "Preflight failed");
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
        this.preflightErr = String(err?.message || err || "Failed to start handoff");
        cx?.notify?.();
      });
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

      const harnessOptions = this.buildHarnessOptions(srcAgent, this.targetMachine);
      const harnessValueText =
        !isExplicitCross && !isFallback
          ? t("handoff.keepSourceWithAgent", { agent: harnessShortName(effectiveAgent) })
          : harnessDisplayName(effectiveAgent);
      const harnessModeLabel = usesHandoffMd ? t("handoff.modeHandoff") : t("handoff.modeNative");

      // Deduplicate alerts already represented inline (busy strip, offline badge, harness note).
      const dedupedIssues = (pf?.issues || []).filter(
        (iss) => iss.code !== "session_busy" && iss.code !== "target_offline" && iss.code !== "cross_agent_fallback"
      );
      const blockers = dedupedIssues.filter((iss) => iss.severity === "block");
      const warnings = dedupedIssues.filter((iss) => iss.severity !== "block");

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
          : t("handoff.switchBtn");

      const optHeaderMeta = pf
        ? pf.reuseWorktree
          ? `· ${formatSize(pf.estimatedBytes)} · ${t("handoff.reusesWorktree")}`
          : `· ${formatSize(pf.estimatedBytes)}`
        : "";

      const renderMachineRow = (cand: MachineRow) => {
        const disabled = cand.isCurrent || !cand.online;
        const active = !disabled && cand.key === this.targetMachine;
        const dotColor = cand.isCurrent ? c.dim : cand.online ? c.done : c.error;
        const iconName = cand.isCurrent ? "monitor" : "server";
        const content = h_flex()
          .w_full()
          .h(UI.listRowH)
          .px(10)
          .gap(7)
          .items_center()
          .justify_between()
          .bg(active ? c.selected : "#00000000")
          .when(disabled, (el) => el.opacity(0.62))
          .when(!disabled, (el) => el.hover((sh) => sh.bg(active ? c.selected : c.hover)))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(7)
              .items_center()
              .child(div().flex_none().size(6).rounded_full().bg(dotColor))
              .child(
                svg(I(iconName))
                  .w(13)
                  .h(13)
                  .flex_none()
                  .text_color(active ? c.fg : disabled ? c.dim : c.muted)
              )
              .child(
                flexTruncateText(cand.label, {
                  size: UI.fsControl,
                  weight: active ? "semibold" : "medium",
                  color: disabled ? c.dim : c.fg,
                })
              )
          )
          .child(
            h_flex()
              .flex_none()
              .gap(5)
              .items_center()
              .when(cand.isCurrent, (x) =>
                x.child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("handoff.currentBadge")))
              )
              .when(!cand.isCurrent && !cand.online, (x) =>
                x.child(div().text_size(UI.fsMeta).text_color(c.error).child(t("handoff.offlineBadge")))
              )
              .when(!cand.isCurrent && cand.online && Boolean(cand.osArch), (x) =>
                x.child(div().text_size(UI.fsMeta).text_color(c.dim).child(cand.osArch))
              )
              .when(active, (x) => x.child(svg(I("check")).w(12).h(12).flex_none().text_color(c.accentText)))
          );

        return zedInteractive(content, {
          id: `ho-peer-${cand.key}`,
          role: "row",
          label: cand.label,
          selected: active,
          enabled: !disabled,
          stopProp: true,
          onClick: (_e, c2) => {
            if (this.targetMachine !== cand.key) {
              this.targetMachine = cand.key;
              this.showHarnessMenu = false;
              const nextAgents = this.targetRuntimeAgents(cand.key);
              if (
                this.explicitAgent &&
                this.explicitAgent !== "shell" &&
                nextAgents.length > 0 &&
                !nextAgents.some((a) => a.agent === this.explicitAgent && a.installed)
              ) {
                this.explicitAgent = null;
              }
              this.preflight = null;
              this.refreshPreflight(c2);
            }
          },
        });
      };

      const columnH = Number(this.liveProps().columnH) || 0;
      // Between the head and the foot, so both stay in view when the column is short.
      const bodyRegion = v_flex()
        .id("handoff-body-scroll")
        .track_scroll(this.bodyScroll!)
        .w_full()
        .overflow_y_scroll()
        .when(columnH > 0, (el) => el.max_h(Math.max(0, columnH - UI.dlgHeadH - UI.dlgFootH - 2)));
      const frame = zedPopupFrame(c, {
        id: "keep-handoff-popup",
        width: POPUP_WIDTH,
        focusHandle: this.handle,
        onEscape: () => {
          if (this.showHarnessMenu) {
            this.showHarnessMenu = false;
            cx.notify();
            return;
          }
          closePopupAction(this.liveProps(), "escape");
        },
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "enter" && nk.unmodified && canStart) {
            c2.stop_propagation();
            this.triggerStart(c2);
          }
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .child(
            zedDlgHead(c, {
              icon: "arrow-up-right",
              iconColor: c.accentText,
              title: t("handoff.pickerTitle"),
              onClose: () => closePopupAction(this.liveProps(), "cancel"),
              closeId: "ho-close",
            })
          )
          .child(
            bodyRegion.child(
              v_flex()
                .w_full()
                .flex_none()
                .child(
                  v_flex()
                    .id("handoff-peer-scroll")
                    .track_scroll(this.peerScroll!)
                    .max_h(168)
                    .overflow_y_scroll()
                    .py(3)
                    .border_t_1()
                    .border_color(c.borderSubtle)
                    .children(machines.map(renderMachineRow))
                )
                // Empty remote state (current machine stays visible above)
                .when(remoteMachines.length === 0, (el) =>
                  el.child(
                    v_flex()
                      .px(10)
                      .py(10)
                      .gap(7)
                      .border_t_1()
                      .border_color(c.borderSubtle)
                      .child(
                        div().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(t("handoff.noPeersTitle"))
                      )
                      .child(div().text_size(UI.fsSub).text_color(c.muted).child(t("handoff.noPeersSub")))
                      .child(
                        zedBtn(c, {
                          id: "ho-open-machines",
                          label: t("projectHome.openMachines"),
                          variant: "default",
                          size: "sm",
                          onClick: () => {
                            closePopupAction(this.liveProps(), "machines");
                            openSettingsDialog({ tab: "machines" });
                          },
                        })
                      )
                  )
                )
                .when(remoteMachines.length > 0, (el) =>
                  el
                    // Compact 1-line harness picker + inline expandable list
                    .child(
                      v_flex()
                        .border_t_1()
                        .border_color(c.borderSubtle)
                        .child(
                          zedInteractive(
                            h_flex()
                              .w_full()
                              .h(UI.listRowH)
                              .px(10)
                              .gap(8)
                              .items_center()
                              .justify_between()
                              .hover((sh) => sh.bg(c.hover))
                              .child(
                                div()
                                  .flex_none()
                                  .text_size(UI.fsMeta)
                                  .text_color(c.dim)
                                  .child(t("handoff.harnessLabel"))
                              )
                              .child(
                                h_flex()
                                  .flex_1()
                                  .min_w(0)
                                  .gap(5)
                                  .items_center()
                                  .justify_end()
                                  .child(renderAgentIcon(agentMeta(effectiveAgent, c), 13, { c }))
                                  .child(
                                    flexTruncateText(harnessValueText, {
                                      size: UI.fsSub,
                                      weight: "medium",
                                      color: c.fg,
                                      flex: false,
                                      maxW: 112,
                                    })
                                  )
                                  .child(
                                    div()
                                      .flex_none()
                                      .text_size(UI.fsMeta)
                                      .text_color(usesHandoffMd ? c.accentText : c.dim)
                                      .child(harnessModeLabel)
                                  )
                                  .child(
                                    svg(I(this.showHarnessMenu ? "chevron-up" : "chevron-down"))
                                      .w(12)
                                      .h(12)
                                      .flex_none()
                                      .text_color(c.dim)
                                  )
                              ),
                            {
                              id: "ho-harness-toggle",
                              role: "button",
                              label: `${t("handoff.harnessLabel")}: ${harnessValueText}`,
                              stopProp: true,
                              onClick: (_e, c2) => {
                                this.showHarnessMenu = !this.showHarnessMenu;
                                c2.notify();
                              },
                            }
                          )
                        )
                        .when(this.showHarnessMenu, (hEl) =>
                          hEl.child(
                            v_flex()
                              .bg(c.raised)
                              .border_t_1()
                              .border_color(c.borderSubtle)
                              .py(3)
                              .children(
                                harnessOptions.map((opt) => {
                                  const isSource = opt.id === srcAgent;
                                  const enabled = opt.id === "shell" || (opt.installed && opt.supportsPrompt);
                                  const selected =
                                    enabled && (isSource ? !this.explicitAgent : this.explicitAgent === opt.id);
                                  const useNative =
                                    isSource && (opt.handoffNative || opt.id === "shell") && !this.cleanHandoff;
                                  const label = isSource ? `${t("handoff.keepSource")} · ${opt.name}` : opt.name;
                                  const rightLabel = !opt.installed
                                    ? t("handoff.notInstalled")
                                    : !opt.supportsPrompt
                                      ? t("handoff.unsupported")
                                      : useNative
                                        ? t("handoff.modeNative")
                                        : t("handoff.modeHandoff");
                                  return zedInteractive(
                                    h_flex()
                                      .w_full()
                                      .h(26)
                                      .px(10)
                                      .gap(8)
                                      .items_center()
                                      .justify_between()
                                      .bg(selected ? c.selected : "#00000000")
                                      .when(!enabled, (x) => x.opacity(0.55))
                                      .when(enabled, (x) => x.hover((sh) => sh.bg(selected ? c.selected : c.hover)))
                                      .child(
                                        h_flex()
                                          .flex_1()
                                          .min_w(0)
                                          .gap(6)
                                          .items_center()
                                          .child(
                                            renderAgentIcon(agentMeta(opt.id, c), 13, { c, opacity: enabled ? 1 : 0.6 })
                                          )
                                          .child(
                                            flexTruncateText(label, {
                                              size: UI.fsSub,
                                              weight: selected ? "semibold" : "medium",
                                              color: enabled ? c.fg : c.dim,
                                            })
                                          )
                                      )
                                      .child(
                                        h_flex()
                                          .flex_none()
                                          .gap(4)
                                          .items_center()
                                          .child(
                                            div()
                                              .text_size(UI.fsMeta)
                                              .text_color(enabled && !useNative ? c.accentText : c.dim)
                                              .child(rightLabel)
                                          )
                                          .when(selected, (x) =>
                                            x.child(svg(I("check")).w(11).h(11).flex_none().text_color(c.accentText))
                                          )
                                      ),
                                    {
                                      id: isSource ? "ho-harness-opt-source" : `ho-harness-opt-${opt.id}`,
                                      role: "row",
                                      label,
                                      selected,
                                      enabled,
                                      stopProp: true,
                                      onClick: (_e, c2) => {
                                        this.explicitAgent = isSource ? null : opt.id;
                                        this.showHarnessMenu = false;
                                        this.refreshPreflight(c2);
                                      },
                                    }
                                  );
                                })
                              )
                          )
                        )
                        .when(isFallback || isExplicitCross, (hNote) =>
                          hNote.child(
                            h_flex()
                              .w_full()
                              .min_w(0)
                              .px(10)
                              .py(5)
                              .gap(5)
                              .items_start()
                              .bg(c.accentSurface)
                              .border_t_1()
                              .border_color(c.borderSubtle)
                              .child(
                                div()
                                  .flex_none()
                                  .pt(2)
                                  .child(svg(I("info")).w(11).h(11).text_color(c.accentText))
                              )
                              .child(
                                div()
                                  .flex_1()
                                  .min_w(0)
                                  .text_size(UI.fsMeta)
                                  .text_color(c.accentText)
                                  .child(
                                    isFallback
                                      ? t("handoff.fallbackNote", {
                                          src: harnessShortName(srcAgent),
                                          dst: harnessDisplayName(effectiveAgent),
                                        })
                                      : t("handoff.crossNote", {
                                          src: harnessShortName(srcAgent),
                                          dst: harnessShortName(effectiveAgent),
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
                          .px(10)
                          .py(6)
                          .gap(8)
                          .items_center()
                          .justify_between()
                          .bg(c.workingSurface)
                          .border_t_1()
                          .border_color(c.borderSubtle)
                          .child(
                            h_flex()
                              .gap(6)
                              .items_center()
                              .child(div().flex_none().size(6).rounded_full().bg(c.working))
                              .child(
                                div()
                                  .text_size(UI.fsMeta)
                                  .font_semibold()
                                  .text_color(c.working)
                                  .child(t("handoff.busyShort"))
                              )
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
                              { h: 22 }
                            )
                          )
                      )
                    )
                    // Slim Options disclosure (estimated size shown once in toggle header)
                    .child(
                      v_flex()
                        .border_t_1()
                        .border_color(c.borderSubtle)
                        .child(
                          zedInteractive(
                            h_flex()
                              .w_full()
                              .h(26)
                              .px(10)
                              .items_center()
                              .justify_between()
                              .gap(6)
                              .hover((sh) => sh.bg(c.hover))
                              .child(
                                h_flex()
                                  .flex_1()
                                  .min_w(0)
                                  .gap(5)
                                  .items_center()
                                  .child(
                                    div()
                                      .flex_none()
                                      .text_size(UI.fsMeta)
                                      .font_medium()
                                      .text_color(c.muted)
                                      .child(t("handoff.optionsShort"))
                                  )
                                  .when(Boolean(optHeaderMeta), (x) =>
                                    x.child(flexTruncateText(optHeaderMeta, { size: UI.fsMeta, color: c.dim }))
                                  )
                              )
                              .child(
                                svg(I(this.showOptions ? "chevron-up" : "chevron-down"))
                                  .w(12)
                                  .h(12)
                                  .flex_none()
                                  .text_color(c.dim)
                              ),
                            {
                              id: "ho-opt-toggle",
                              role: "button",
                              label: t("handoff.optionsShort"),
                              stopProp: true,
                              onClick: (_e, c2) => {
                                this.showOptions = !this.showOptions;
                                c2.notify();
                              },
                            }
                          )
                        )
                        .when(this.showOptions, (el3) =>
                          el3.child(
                            v_flex()
                              .px(10)
                              .py(7)
                              .gap(6)
                              .bg(c.raised)
                              .child(
                                h_flex()
                                  .w_full()
                                  .justify_between()
                                  .items_center()
                                  .gap(8)
                                  .child(
                                    div()
                                      .flex_1()
                                      .text_size(UI.fsMeta)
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
                                  div().text_size(UI.fsMeta).text_color(c.dim).child(t("handoff.cleanHandoffAuto"))
                                )
                              )
                              .when(Boolean(pf), (x) =>
                                x.child(
                                  v_flex()
                                    .gap(2)
                                    .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("handoff.targetPath")))
                                    .child(
                                      flexTruncateText(pf!.targetCwdPreview || "—", {
                                        size: UI.fsMeta,
                                        color: c.muted,
                                        fontFamily: hostCodeFont().family,
                                      })
                                    )
                                )
                              )
                              .when(Boolean(pf?.gitignoredCandidates?.length), (x) =>
                                x.child(
                                  v_flex()
                                    .gap(3)
                                    .pt(4)
                                    .border_t_1()
                                    .border_color(c.borderSubtle)
                                    .children(
                                      (pf?.gitignoredCandidates || []).map((g, idx) => {
                                        const checked = Boolean(this.gitignoredSelected[g.path]);
                                        return zedInteractive(
                                          h_flex()
                                            .w_full()
                                            .h(24)
                                            .gap(6)
                                            .items_center()
                                            .justify_between()
                                            .child(
                                              h_flex()
                                                .flex_1()
                                                .min_w(0)
                                                .gap(6)
                                                .items_center()
                                                .child(
                                                  div()
                                                    .size(13)
                                                    .flex_none()
                                                    .border_1()
                                                    .border_color(checked ? c.accent : c.borderStrong)
                                                    .bg(checked ? c.accent : "#00000000")
                                                    .items_center()
                                                    .justify_center()
                                                    .when(checked, (chk) =>
                                                      chk.child(svg(I("check")).w(10).h(10).text_color(c.accentFg))
                                                    )
                                                )
                                                .child(flexTruncateText(g.path, { size: UI.fsMeta, color: c.fg }))
                                            )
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
                    // Deduplicated real blockers / warnings / errors
                    .when(Boolean(this.preflightErr || blockers.length > 0 || warnings.length > 0), (el4) =>
                      el4.child(
                        v_flex()
                          .w_full()
                          .min_w(0)
                          .px(10)
                          .py(6)
                          .gap(4)
                          .border_t_1()
                          .border_color(c.borderSubtle)
                          .bg(this.preflightErr || blockers.length > 0 ? c.errorSurface : c.blockedSurface)
                          .when(Boolean(this.preflightErr), (x) =>
                            x.child(
                              h_flex()
                                .w_full()
                                .min_w(0)
                                .gap(5)
                                .items_start()
                                .child(
                                  div()
                                    .flex_none()
                                    .pt(2)
                                    .child(svg(I("alert-circle")).w(12).h(12).text_color(c.error))
                                )
                                .child(
                                  div()
                                    .flex_1()
                                    .min_w(0)
                                    .text_size(UI.fsMeta)
                                    .text_color(c.error)
                                    .child(this.preflightErr!)
                                )
                            )
                          )
                          .children(
                            blockers.map((b) =>
                              h_flex()
                                .w_full()
                                .min_w(0)
                                .gap(5)
                                .items_start()
                                .child(
                                  div()
                                    .flex_none()
                                    .pt(2)
                                    .child(svg(I("alert-circle")).w(12).h(12).text_color(c.error))
                                )
                                .child(
                                  div()
                                    .flex_1()
                                    .min_w(0)
                                    .text_size(UI.fsMeta)
                                    .text_color(c.error)
                                    .child(b.detail ? `${b.title}: ${b.detail}` : b.title)
                                )
                            )
                          )
                          .children(
                            warnings.map((w) =>
                              h_flex()
                                .w_full()
                                .min_w(0)
                                .gap(5)
                                .items_start()
                                .when(Boolean(w.detail), (x) => x.tooltip(w.detail))
                                .child(
                                  div()
                                    .flex_none()
                                    .pt(2)
                                    .child(svg(I("alert-triangle")).w(12).h(12).text_color(c.blocked))
                                )
                                .child(
                                  div().flex_1().min_w(0).text_size(UI.fsMeta).text_color(c.blocked).child(w.title)
                                )
                            )
                          )
                      )
                    )
                )
            )
          )
          .child(
            zedDlgFoot(c, {
              rightEl: h_flex()
                .h_full()
                .child(
                  zedBtn(c, {
                    id: "ho-cancel",
                    label: t("common.cancel"),
                    variant: "ghost",
                    flush: true,
                    minW: 58,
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
                    flush: true,
                    minW: 58,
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
