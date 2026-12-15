import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props, focused, spaces } from "herdr";
import type { HandoffPreflightReport, KeepCx, KeepState, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  t,
  getState,
  lookupSessionView,
  getMachineOptions,
  getDaemonPeers,
  handoffPreflight,
  handoffStart,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  openSettingsDialog,
  zedBtn,
  zedPill,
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
  withFrameSnapshot,
} from "../../src/keep_core.ts";

function formatSize(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export default class KeepHandoff extends View {
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  peerScroll!: ScrollHandle | null;
  handle!: FocusHandle;
  _preflightSeq!: number;
  _lastTabId!: string | null;
  _lastPreflightKey!: string | null;
  targetMachine!: string | null;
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
    this._preflightSeq = 0;
    this._lastTabId = this.tabId();
    this._lastPreflightKey = null;
    this.targetMachine = null;
    this.preflight = null;
    this.preflightLoading = false;
    this.preflightErr = null;
    this.showOptions = false;
    this.cleanHandoff = false;
    this.gitignoredSelected = {};
    this.waitForIdle = true;
    this.starting = false;

    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);

    const candidates = this.buildCandidates(getState());
    const firstOnline = candidates.find((c) => c.online) || candidates[0] || null;
    if (firstOnline) {
      this.targetMachine = firstOnline.key;
      if (this._lastTabId) {
        this._lastPreflightKey = `${this._lastTabId}::${firstOnline.key}`;
      }
      this.refreshPreflight(cx);
    }
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    this.peerScroll?.release?.();
    this.peerScroll = null;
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

  buildCandidates(st: KeepState): Array<{
    key: string;
    label: string;
    online: boolean;
    osArch: string;
    stateLabel: string | null;
  }> {
    const src = this.srcMachine(st);
    const srcNorm = !src || src === "local" ? "local" : src;
    const opts = getMachineOptions();
    const peersByName = new Map(
      getDaemonPeers()
        .filter((p) => p?.name)
        .map((p) => [p.name, p])
    );

    const seenKeys = new Set<string>();
    const out: Array<{
      key: string;
      label: string;
      online: boolean;
      osArch: string;
      stateLabel: string | null;
    }> = [];
    for (const opt of opts) {
      const key = opt.name || "local";
      if (key === srcNorm || seenKeys.has(key)) continue;
      seenKeys.add(key);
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
      out.push({
        key,
        label: key === "local" ? formatHostLabel("local") : opt.name || key,
        online,
        osArch,
        stateLabel: !online ? t("handoff.offlineBadge") : null,
      });
    }
    for (const [name, pRaw] of peersByName.entries()) {
      if (!name || name === srcNorm || seenKeys.has(name)) continue;
      seenKeys.add(name);
      const peer = pRaw as Record<string, any>;
      const online =
        peer?.state === "connected" &&
        peer?.state !== "not_installed" &&
        peer?.state !== "needs_login" &&
        !peer?.protocol_mismatch;
      const osStr = typeof peer?.os === "string" ? peer.os : "";
      const archStr = typeof peer?.arch === "string" ? peer.arch : "";
      const osArch = osStr && archStr ? `${osStr}/${archStr}` : osStr || archStr || "";
      out.push({
        key: name,
        label: name,
        online,
        osArch,
        stateLabel: !online ? t("handoff.offlineBadge") : null,
      });
    }
    return out;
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
    this._lastPreflightKey = `${id}::${target}`;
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
    const cand = this.buildCandidates(st).find((c) => c.key === target);
    if (!cand?.online) return;
    if (this.preflight && !this.preflight.canMove) return;

    this.starting = true;
    cx?.notify?.();
    const waitForIdle = Boolean(this.preflight?.isBusy ? this.waitForIdle : false);
    void handoffStart({
      tabId: id,
      srcMachine: src === "local" ? null : src,
      targetMachine: target,
      mode: this.cleanHandoff ? "handoff_only" : null,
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
      const p = this.liveProps();
      const c = C();
      const st = getState();
      const id = this.tabId();
      if (id !== this._lastTabId) {
        this._lastTabId = id;
        this._lastPreflightKey = null;
        this.preflight = null;
        this.preflightErr = null;
      }

      const sess = id ? lookupSessionView(st.sessions, id) : null;
      const src = this.srcMachine(st);
      const candidates = this.buildCandidates(st);
      const selectedCand = candidates.find((cand) => cand.key === this.targetMachine) || null;
      if (!selectedCand && candidates.length > 0 && !this.preflightLoading) {
        const nextFirst = candidates.find((cand) => cand.online) || candidates[0];
        this.targetMachine = nextFirst.key;
      }
      const nextPfKey = id && this.targetMachine ? `${id}::${this.targetMachine}` : null;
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
      const blockers = (pf?.issues || []).filter((iss) => iss.severity === "block");
      const warnings = (pf?.issues || []).filter((iss) => iss.severity !== "block");
      const canStart =
        Boolean(id && selectedCand?.online && !this.starting && !this.preflightLoading && !this.preflightErr) &&
        (!pf || pf.canMove);

      const pickerTitle = t("handoff.pickerTitle");
      const threadTitle = sess?.title || p.title || "";
      const srcHostDisplay = formatHostLabel(src === "local" ? null : src, { atPrefix: true });

      return zedPopupFrame(c, {
        id: "keep-handoff-popup",
        width: 288,
        focusHandle: this.handle,
        onEscape: () => closePopupAction(this.liveProps(), "escape"),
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
              title: threadTitle && threadTitle !== pickerTitle ? `${pickerTitle} · ${threadTitle}` : pickerTitle,
              rightEl: zedPill(c, { label: srcHostDisplay, tone: "neutral", size: "xs", maxW: 72 }),
              onClose: () => closePopupAction(this.liveProps(), "cancel"),
              closeId: "ho-close",
            })
          )
          // Peer list / empty state
          .when(candidates.length === 0, (el) =>
            el.child(
              v_flex()
                .px(12)
                .py(14)
                .gap(8)
                .child(div().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(t("handoff.noPeersTitle")))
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
          .when(candidates.length > 0, (el) =>
            el
              .child(
                v_flex()
                  .id("handoff-peer-scroll")
                  .track_scroll(this.peerScroll!)
                  .max_h(168)
                  .overflow_y_scroll()
                  .py(4)
                  .children(
                    candidates.map((cand) => {
                      const active = cand.key === this.targetMachine;
                      return zedInteractive(
                        h_flex()
                          .w_full()
                          .h(UI.listRowH)
                          .px(8)
                          .gap(8)
                          .items_center()
                          .justify_between()
                          .bg(active ? c.selected : "#00000000")
                          .hover((sh) => sh.bg(active ? c.selected : c.hover))
                          .child(
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .gap(7)
                              .items_center()
                              .child(
                                div()
                                  .flex_none()
                                  .size(6)
                                  .rounded_full()
                                  .bg(cand.online ? c.done : c.blocked)
                              )
                              .child(
                                svg(I(cand.key === "local" ? "monitor" : "server"))
                                  .w(13)
                                  .h(13)
                                  .flex_none()
                                  .text_color(active ? c.fg : c.muted)
                              )
                              .child(
                                flexTruncateText(cand.label, {
                                  size: UI.fsControl,
                                  weight: active ? "semibold" : "medium",
                                  color: cand.online ? c.fg : c.dim,
                                })
                              )
                          )
                          .child(
                            h_flex()
                              .flex_none()
                              .gap(4)
                              .items_center()
                              .when(Boolean(cand.osArch), (x) =>
                                x.child(div().text_size(UI.fsMeta).text_color(c.dim).child(cand.osArch))
                              )
                              .when(Boolean(cand.stateLabel), (x) =>
                                x.child(zedPill(c, { label: cand.stateLabel!, tone: "error", size: "xs" }))
                              )
                          ),
                        {
                          id: `ho-peer-${cand.key}`,
                          role: "row",
                          label: cand.label,
                          selected: active,
                          enabled: cand.online,
                          stopProp: true,
                          onClick: (_e, c2) => {
                            if (this.targetMachine !== cand.key) {
                              this.targetMachine = cand.key;
                              this.preflight = null;
                              this.refreshPreflight(c2);
                            }
                          },
                        }
                      );
                    })
                  )
              )
              // Busy split-brain selector when active agent is mid-turn
              .when(Boolean(pf?.isBusy), (el2) =>
                el2.child(
                  v_flex()
                    .px(12)
                    .py(8)
                    .gap(6)
                    .bg(c.workingSurface)
                    .border_t_1()
                    .border_color(c.borderSubtle)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(svg(I("alert-circle")).w(13).h(13).flex_none().text_color(c.working))
                        .child(
                          div().text_size(UI.fsSub).font_semibold().text_color(c.working).child(t("handoff.busyTitle"))
                        )
                    )
                    .child(div().text_size(UI.fsMeta).text_color(c.muted).child(t("handoff.busySub")))
                    .child(
                      h_flex()
                        .gap(6)
                        .w_full()
                        .child(
                          zedInteractive(
                            div()
                              .flex_1()
                              .px(7)
                              .py(5)
                              .bg(this.waitForIdle ? c.selected : c.raised)
                              .border_1()
                              .border_color(this.waitForIdle ? c.accent : c.borderSubtle)
                              .child(
                                div()
                                  .text_size(UI.fsMeta)
                                  .font_medium()
                                  .text_color(this.waitForIdle ? c.fg : c.muted)
                                  .child(t("handoff.busyWaitBtn"))
                              ),
                            {
                              id: "ho-busy-wait",
                              role: "segment",
                              label: t("handoff.busyWaitBtn"),
                              selected: this.waitForIdle,
                              stopProp: true,
                              onClick: (_e, c2) => {
                                this.waitForIdle = true;
                                c2.notify();
                              },
                            }
                          )
                        )
                        .child(
                          zedInteractive(
                            div()
                              .flex_1()
                              .px(7)
                              .py(5)
                              .bg(!this.waitForIdle ? c.selected : c.raised)
                              .border_1()
                              .border_color(!this.waitForIdle ? c.accent : c.borderSubtle)
                              .child(
                                div()
                                  .text_size(UI.fsMeta)
                                  .font_medium()
                                  .text_color(!this.waitForIdle ? c.fg : c.muted)
                                  .child(t("handoff.busyNowBtn"))
                              ),
                            {
                              id: "ho-busy-now",
                              role: "segment",
                              label: t("handoff.busyNowBtn"),
                              selected: !this.waitForIdle,
                              stopProp: true,
                              onClick: (_e, c2) => {
                                this.waitForIdle = false;
                                c2.notify();
                              },
                            }
                          )
                        )
                    )
                )
              )
              // Collapsed Options + Preflight disclosure
              .child(
                v_flex()
                  .border_t_1()
                  .border_color(c.borderSubtle)
                  .child(
                    zedInteractive(
                      h_flex()
                        .w_full()
                        .h(UI.listRowH)
                        .px(8)
                        .items_center()
                        .justify_between()
                        .hover((sh) => sh.bg(c.hover))
                        .child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .child(
                              div()
                                .text_size(UI.fsSub)
                                .font_medium()
                                .text_color(c.muted)
                                .child(t("handoff.optionsToggle"))
                            )
                            .when(Boolean(pf), (x) =>
                              x.child(
                                div()
                                  .text_size(UI.fsMeta)
                                  .text_color(c.dim)
                                  .child(`· ${formatSize(pf!.estimatedBytes)}`)
                              )
                            )
                        )
                        .child(
                          svg(I(this.showOptions ? "chevron-up" : "chevron-down"))
                            .w(13)
                            .h(13)
                            .text_color(c.dim)
                        ),
                      {
                        id: "ho-opt-toggle",
                        role: "button",
                        label: t("handoff.optionsToggle"),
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
                        .px(12)
                        .pb(10)
                        .pt(4)
                        .gap(8)
                        .bg(c.raised)
                        .child(
                          h_flex()
                            .w_full()
                            .justify_between()
                            .items_center()
                            .gap(8)
                            .child(
                              div().flex_1().text_size(UI.fsMeta).text_color(c.fg).child(t("handoff.cleanHandoffOpt"))
                            )
                            .child(
                              zedSwitch(
                                c,
                                "ho-opt-clean",
                                this.cleanHandoff,
                                (_e, c2) => {
                                  this.cleanHandoff = !this.cleanHandoff;
                                  c2.notify();
                                },
                                { label: t("handoff.cleanHandoffOpt") }
                              )
                            )
                        )
                        .when(Boolean(pf), (x) =>
                          x.child(
                            v_flex()
                              .gap(4)
                              .child(
                                h_flex()
                                  .justify_between()
                                  .text_size(UI.fsMeta)
                                  .child(div().text_color(c.dim).child(t("handoff.estimatedSize")))
                                  .child(div().text_color(c.fg).child(formatSize(pf!.estimatedBytes)))
                              )
                              .child(
                                v_flex()
                                  .gap(1)
                                  .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("handoff.targetPath")))
                                  .child(
                                    flexTruncateText(pf!.targetCwdPreview || "—", { size: UI.fsMeta, color: c.muted })
                                  )
                              )
                              .when(Boolean(pf!.reuseWorktree), (r) =>
                                r.child(
                                  h_flex()
                                    .gap(5)
                                    .items_center()
                                    .child(svg(I("check")).w(11).h(11).text_color(c.done))
                                    .child(
                                      div().text_size(UI.fsMeta).text_color(c.done).child(t("handoff.reusesWorktree"))
                                    )
                                )
                              )
                          )
                        )
                        .when(Boolean(pf?.gitignoredCandidates?.length), (x) =>
                          x.child(
                            v_flex()
                              .gap(4)
                              .pt(4)
                              .border_t_1()
                              .border_color(c.borderSubtle)
                              .child(
                                div()
                                  .text_size(UI.fsMeta)
                                  .font_medium()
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
                                              .size(14)
                                              .flex_none()
                                              .border_1()
                                              .border_color(checked ? c.accent : c.border)
                                              .bg(checked ? c.accent : "#00000000")
                                              .items_center()
                                              .justify_center()
                                              .when(checked, (chk) =>
                                                chk.child(svg(I("check")).w(12).h(12).text_color(c.accentFg))
                                              )
                                          )
                                          .child(flexTruncateText(g.path, { size: UI.fsMeta, color: c.fg }))
                                      )
                                      .child(
                                        div().text_size(UI.fsMeta).text_color(c.dim).child(formatSize(g.sizeBytes))
                                      ),
                                    {
                                      id: `ho-gi-${idx}`,
                                      role: "toggle",
                                      label: g.path,
                                      checked,
                                      stopProp: true,
                                      onClick: (_e, c2) => {
                                        this.gitignoredSelected = { ...this.gitignoredSelected, [g.path]: !checked };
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
              // Blockers / Warnings / Errors
              .when(Boolean(this.preflightErr || blockers.length > 0 || warnings.length > 0), (el4) =>
                el4.child(
                  v_flex()
                    .px(12)
                    .py(7)
                    .gap(4)
                    .bg(this.preflightErr || blockers.length > 0 ? c.errorSurface : c.accentSurface)
                    .when(Boolean(this.preflightErr), (x) =>
                      x.child(div().text_size(UI.fsMeta).text_color(c.error).child(this.preflightErr!))
                    )
                    .children(
                      blockers.map((b) =>
                        div().text_size(UI.fsMeta).text_color(c.error).child(`${b.title}: ${b.detail}`)
                      )
                    )
                    .children(
                      warnings.map((w) =>
                        div().text_size(UI.fsMeta).text_color(c.accentText).child(`${w.title}: ${w.detail}`)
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
                    minW: 64,
                    onClick: () => closePopupAction(this.liveProps(), "cancel"),
                  })
                )
                .child(
                  zedBtn(c, {
                    id: "ho-start",
                    label: this.preflightLoading ? t("common.loading") : t("handoff.startBtn"),
                    icon: this.preflightLoading || this.starting ? "spinner" : "arrow-up-right",
                    kbd: canStart ? "↵" : null,
                    variant: "primary",
                    flush: true,
                    minW: 64,
                    disabled: !canStart,
                    onClick: (_e, c2) => this.triggerStart(c2),
                  })
                ),
            })
          ),
      });
    }, this._scope);
  }
}
