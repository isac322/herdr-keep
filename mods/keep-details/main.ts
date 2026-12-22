import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { focused, spaces, panes, terminals, agents, layout, checking, setShared } from "herdr";
import { FILE_LINK_REQUEST_KEY, panelRequest } from "../../src/keep_links.ts";
import type { ThemePalette, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  getState,
  getSettings,
  getPanelAnim,
  isPanelOpen,
  findLayoutNode,
  lookupSessionView,
  resolveSessionView,
  resolveShownTerminalContext,
  locKey,
  projectStorageKey,
  findUnifiedProjectByKey,
  openProjectHome,
  getMachineHealth,
  formatHostLabel,
  renderHostPill,
  openRightPanel,
  unloadThread,
  resumeThread,
  formatRelativeAge,
  formatTimeClock,
  threadStateSince,
  copyToClipboard,
  middleTruncate,
  openExternalUrl,
  openLocalFolder,
  showToast,
  zedBtn,
  zedIconBtn,
  zedPill,
  flexTruncateText,
  createViewScope,
  zedDisclosureHeader,
  zedDisclosureBody,
  zedScrollRegion,
  setQaScopeMeta,
  t,
  withFrameSnapshot,
  sortTrackedPrs,
  prVisual,
  prRepoName,
  type TrackedPr,
  measureHeight,
  measuredHeight,
} from "../../src/keep_core.ts";

export default class KeepDetails extends View {
  _scope!: ViewScope | null;
  _closed!: boolean;
  collapsed!: { state: boolean; workspace: boolean };
  /** The Since row's start time while it is on screen, so its age can tick. */
  _shownSince!: number | null;
  _cancelSinceTick!: (() => void) | null;
  _sinceTickAt!: number;
  bodyScroll!: ScrollHandle | null;
  /** Laid-out height of each section's rows (`measureHeight`), so an open section closes around them. */
  _sectionH!: Record<string, number>;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._sectionH = {};
    this._scope = createViewScope(this, cx, { modName: "keep-details" });
    this.collapsed = { state: false, workspace: false };
    this._shownSince = null;
    this._cancelSinceTick = null;
    this._sinceTickAt = 0;
    this.bodyScroll = ScrollHandle.new();
  }

  close(): void | Promise<void> {
    this.cancelSinceTick();
    this.bodyScroll?.release();
    this.bodyScroll = null;
    const closing = this._scope?.close();
    this._scope = null;
    return closing;
  }

  cancelSinceTick(): void {
    this._cancelSinceTick?.();
    this._cancelSinceTick = null;
  }

  /** Herdr redraws a mod only when its inputs change, so a visible Since age re-renders at each whole minute.
   *  The deadline comes from the clock the age was drawn with, and a pending tick for the same deadline stays. */
  syncSinceTick(now: number, cx: Context): void {
    const since = this._shownSince;
    if (since == null || checking() || !this._scope) {
      this.cancelSinceTick();
      return;
    }
    // Anchored on `since`, so every render in one minute (even with a peer clock ahead of ours) gets the same deadline.
    const at = since + (Math.floor(Math.max(0, now - since) / 60000) + 1) * 60000 + 25;
    if (this._cancelSinceTick && this._sinceTickAt === at) return;
    this.cancelSinceTick();
    this._sinceTickAt = at;
    this._cancelSinceTick =
      this._scope.after(
        Math.max(25, at - Date.now()),
        () => {
          this._cancelSinceTick = null;
          this._scope?.notify?.();
        },
        cx
      ) ?? null;
  }

  sectionHead(c: ThemePalette, key: "state" | "workspace", label: string, _borderTop: boolean): Element {
    const col = Boolean(this.collapsed[key]);
    const headId = `dt-hdr-${key}`;
    return zedDisclosureHeader(
      h_flex()
        .flex_none()
        .w_full()
        .h(32)
        .px(12)
        .bg(c.raised)
        .items_center()
        .justify_between()
        .hover((sh) => sh.bg(c.hover))
        .child(flexTruncateText(label, { size: UI.fsMeta, weight: "semibold", color: c.dim }))
        .child(
          svg(I(col ? "chevron-right" : "chevron-down"))
            .w(13)
            .h(13)
            .flex_none()
            .text_color(c.dim)
        ),
      {
        id: headId,
        label,
        expanded: !col,
        onToggle: (c2) => {
          this.collapsed[key] = !this.collapsed[key];
          c2?.notify?.();
        },
      }
    );
  }

  kv(
    c: ThemePalette,
    k: string,
    v: string,
    {
      valColor = null,
      actions = null,
      alt = false,
    }: { valColor?: Color | null; actions?: Element | null; alt?: boolean } = {}
  ): Element {
    return h_flex()
      .w_full()
      .h(UI.rowH)
      .px(12)
      .bg(alt ? c.rowAlt : "#00000000")
      .items_center()
      .justify_between()
      .gap(12)
      .child(div().text_size(UI.fsSub).text_color(c.dim).flex_none().child(k))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .justify_end()
          .items_center()
          .gap(6)
          .child(flexTruncateText(v, { size: UI.fsControl, color: valColor || c.fg, align: "right", flex: false }))
          .when(Boolean(actions), (el) =>
            actions ? el.child(h_flex().flex_none().items_center().gap(4).child(actions)) : el
          )
      );
  }

  /** Opens Files at `dir`, the same request a terminal folder link makes. */
  browseFiles(tabId: string, dir: string, machine: string | null, cx: Context): void {
    setShared(FILE_LINK_REQUEST_KEY, panelRequest(tabId, dir, machine, true));
    openRightPanel("files", cx);
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const now = Date.now();
      this._shownSince = null;
      const el = this.renderDetails(now);
      this.syncSinceTick(now, cx);
      return el;
    }, this._scope);
  }

  renderDetails(now: number): Element {
    const lTree = layout() as { root?: unknown } | null;
    const panelActive =
      findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
    if (!isPanelOpen("panel") || panelActive !== "details") {
      setQaScopeMeta(this._scope, { visible: false });
      return div();
    }
    setQaScopeMeta(this._scope, { visible: true });

    const c = C();
    const s = getSettings();
    const st = getState();
    const f = focused();
    const sp = spaces().find((x) => x.id === f?.space) || spaces().find((x) => x.active);
    const tab = sp?.tabs?.find((t) => t.id === f?.tab) || sp?.tabs?.find((t) => t.active);
    const panelOut = getPanelAnim() !== "open";

    if (!sp || !tab) {
      return v_flex()
        .id("dt-empty")
        .size_full()
        .bg(c.chrome)
        .p(16)
        .gap(8)
        .child(svg(I("info")).w(16).h(16).flex_none().text_color(c.dim))
        .child(div().text_size(UI.fsControl).text_color(c.dim).child(t("details.empty")));
    }
    const tabPanes = panes().filter((p) => p.tab === tab.id);
    const termMap = new Map(terminals().map((t) => [t.address, t]));
    const agentMap = new Map(agents().map((a) => [a.address, a]));
    const sess = lookupSessionView(st.sessions, tab.id);
    const info = resolveSessionView(tab, sp, sess, s, st, tabPanes, termMap, agentMap, c);
    const shownCtx = resolveShownTerminalContext(f, st);
    const effMachine = shownCtx?.machine ?? sp.machine ?? null;
    const effCwd = shownCtx?.cwd || info.cwd;
    const effBranch = shownCtx?.branch || info.branch;
    const gitInfo = shownCtx?.child ? st.gitCache?.[locKey(shownCtx.machine, shownCtx.cwd)] : info.gitInfo;
    const effAgentName = shownCtx?.child?.agent || shownCtx?.term?.program?.name || info.agent.name;
    const snap = info.session?.snapshot;
    const liveTerm = tabPanes.find((p) => p.terminal);
    const termObj = liveTerm?.terminal ? termMap.get(liveTerm.terminal) : null;
    const sid =
      snap?.transcriptId ||
      info.session?.transcriptId ||
      termObj?.labels?.["keep.session_id"] ||
      termObj?.labels?.["t3.session_id"] ||
      "";

    const stateRows: Array<(alt: boolean) => Element> = [];
    if (info.badge?.label) {
      stateRows.push((alt) => this.kv(c, t("details.badge"), info.badge.label, { valColor: info.badge.color, alt }));
      const since = threadStateSince(info);
      if (since) {
        if (!this.collapsed.state) this._shownSince = since;
        stateRows.push((alt) =>
          this.kv(
            c,
            t("details.since"),
            t("details.sinceValue", {
              time: formatTimeClock(since, s.timestampFormat),
              age: formatRelativeAge(since, "relative", now),
            }),
            { alt }
          )
        );
      }
    }
    if (info.settled) {
      stateRows.push((alt) =>
        this.kv(
          c,
          t("details.settled"),
          t("details.settledYes", { age: formatRelativeAge(info.settledAt, s.timestampFormat) }),
          { alt }
        )
      );
      if (info.session?.settledReason) {
        const reasonKey = `details.reason.${info.session.settledReason}`;
        const reasonText = t(reasonKey) === reasonKey ? info.session.settledReason : t(reasonKey);
        stateRows.push((alt) => this.kv(c, t("details.settledReason"), reasonText, { alt }));
      }
    }
    if (info.snoozedActive) {
      stateRows.push((alt) =>
        this.kv(
          c,
          t("details.snoozed"),
          t("details.snoozedUntil", { time: formatTimeClock(info.snoozedUntil, s.timestampFormat) }),
          {
            valColor: c.blocked,
            alt,
          }
        )
      );
    }
    if (info.session?.wake?.origin?.kind === "timer_expired") {
      stateRows.push((alt) =>
        this.kv(c, t("details.woke"), t("details.wokeTimerExpired"), {
          valColor: c.blocked,
          alt,
        })
      );
    }
    if (info.pinned) {
      stateRows.push((alt) =>
        this.kv(
          c,
          t("details.pinned"),
          t("details.pinnedYes", { age: formatRelativeAge(info.pinnedAt, s.timestampFormat) }),
          { alt }
        )
      );
    }
    const effHealth = getMachineHealth(effMachine);
    const knownOffline = Boolean(effMachine && effHealth.known && !effHealth.online);
    const livePaneCount = tabPanes.filter((p) => p.terminal).length || tabPanes.length;
    stateRows.push((alt) =>
      this.kv(
        c,
        t("details.memory"),
        info.isUnloaded ? t("details.memUnloaded") : t("details.memLive", { n: livePaneCount }),
        {
          valColor: info.isUnloaded ? c.done : c.working,
          alt,
          actions: zedBtn(c, {
            id: "dt-mem",
            label: info.isUnloaded ? t("common.resume") : t("common.unload"),
            size: "xs",
            disabled: knownOffline,
            confirmRequired: !info.isUnloaded,
            onClick: () => {
              if (knownOffline) return;
              if (info.isUnloaded) resumeThread(tab.id, snap);
              else unloadThread(tab.id, true);
            },
          }),
        }
      )
    );

    const wsRows: Array<(alt: boolean) => Element> = [];
    wsRows.push((alt) =>
      this.kv(c, t("details.machine"), formatHostLabel(effMachine), {
        valColor: knownOffline ? c.blocked : effMachine ? c.accentText : c.fg,
        alt,
        actions: knownOffline ? zedPill(c, { label: t("details.offlineNote"), size: "xs", tone: "blocked" }) : null,
      })
    );
    wsRows.push((alt) => this.kv(c, t("details.agent"), effAgentName, { alt }));
    if (sid) {
      wsRows.push((alt) =>
        this.kv(c, t("details.sessionId"), middleTruncate(sid, 18), {
          alt,
          actions: zedIconBtn(c, {
            id: "dt-copy-sid",
            icon: "copy",
            tip: t("dormant.copyId"),
            size: 26,
            iconSize: 14,
            onClick: (_e, cx) => {
              copyToClipboard(sid, cx);
              showToast(t("common.copied"));
            },
          }),
        })
      );
    }
    if (effCwd) {
      const wsActions = h_flex()
        .items_center()
        .gap(2)
        .child(
          zedIconBtn(c, {
            id: "dt-browse-files",
            icon: "files",
            tip: t("details.browseFiles"),
            size: 26,
            iconSize: 14,
            disabled: knownOffline,
            onClick: (_e, cx) => this.browseFiles(tab.id, effCwd, effMachine ?? null, cx),
          })
        )
        .when(!effMachine, (el) =>
          el.child(
            zedIconBtn(c, {
              id: "dt-open-ws",
              icon: "folder-open",
              tip: t("details.openFolder"),
              size: 26,
              iconSize: 14,
              onClick: () => openLocalFolder(effCwd, effMachine ?? null),
            })
          )
        )
        .child(
          zedIconBtn(c, {
            id: "dt-copy-ws",
            icon: "copy",
            tip: t("ctx.copyPath"),
            size: 26,
            iconSize: 14,
            onClick: (_e, cx) => {
              copyToClipboard(effCwd, cx);
              showToast(t("toast.pathCopied"));
            },
          })
        );
      wsRows.push((alt) => this.kv(c, t("details.workspace"), middleTruncate(effCwd, 24), { actions: wsActions, alt }));
      const projKey = projectStorageKey(effMachine, effCwd);
      const uProj = findUnifiedProjectByKey(projKey, st, spaces());
      if (uProj && !uProj.isScratch) {
        const activeBinding = uProj.bindings.find(
          (b) => (b.machine ?? null) === (effMachine ?? null) && b.folder === effCwd
        );
        wsRows.push((alt) =>
          this.kv(c, t("details.projectHome"), uProj.name, {
            alt,
            actions: zedBtn(c, {
              id: "dt-open-ph",
              label: t("details.projectHome"),
              icon: "home",
              size: "xs",
              onClick: () => openProjectHome(uProj.projectId, { bindingKey: activeBinding?.bindingKey }),
            }),
          })
        );
      }
    }
    if (effBranch) {
      wsRows.push((alt) =>
        this.kv(c, t("details.branch"), middleTruncate(effBranch, 22), {
          alt,
          actions: h_flex()
            .items_center()
            .gap(2)
            .child(
              zedIconBtn(c, {
                id: "dt-view-changes",
                icon: "file-diff",
                tip: t("details.viewChanges"),
                size: 26,
                iconSize: 14,
                onClick: (_e, cx) => openRightPanel("diff", cx),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "dt-copy-br",
                icon: "copy",
                tip: t("details.copyBranch"),
                size: 26,
                iconSize: 14,
                onClick: (_e, cx) => {
                  copyToClipboard(effBranch, cx);
                  showToast(t("common.copied"));
                },
              })
            ),
        })
      );
    }
    if (gitInfo?.isGit) {
      wsRows.push((alt) =>
        this.kv(c, t("details.gitWorktree"), gitInfo.isWorktree ? t("details.wtLinked") : t("details.wtMain"), { alt })
      );
    }
    const trackedPrs = sortTrackedPrs(info.trackedPrs);
    trackedPrs.forEach((pr: TrackedPr, i: number) => {
      const vis = prVisual(c, pr);
      const url = pr.url;
      const value = pr.number
        ? `${prRepoName(pr)} #${pr.number} · ${vis.state}`
        : `${prRepoName(pr)} ${pr.branch} · ${vis.state}`;
      wsRows.push((alt) =>
        this.kv(c, i === 0 ? t("details.sessionPrs") : "", value, {
          alt,
          valColor: vis.color,
          actions: url
            ? zedIconBtn(c, {
                id: `dt-open-pr-${i}`,
                icon: "external-link",
                tip: t("details.openPr"),
                size: 26,
                iconSize: 14,
                onClick: (_e, cx) => openExternalUrl(url, cx),
              })
            : null,
        })
      );
    });
    if (!trackedPrs.length && info.pr && !info.pr.none) {
      // Without a tracked list (a daemon that predates it) ownership is unknown: keep the plain PR row.
      const known = Array.isArray(info.trackedPrs);
      const vis = prVisual(c, info.pr);
      wsRows.push((alt) =>
        this.kv(
          c,
          known ? t("details.branchPr") : t("details.pullRequest"),
          known ? `#${info.pr.number} · ${vis.state} (${t("details.notOwned")})` : `#${info.pr.number} · ${vis.state}`,
          {
            alt,
            valColor: known ? c.dim : vis.color,
            actions: info.pr.url
              ? zedIconBtn(c, {
                  id: "dt-open-pr",
                  icon: "external-link",
                  tip: t("details.openPr"),
                  size: 26,
                  iconSize: 14,
                  onClick: (_e, cx) => openExternalUrl(info.pr.url, cx),
                })
              : null,
          }
        )
      );
    }

    const stateOpen = !this.collapsed.state;
    const wsOpen = !this.collapsed.workspace;
    const renderedState = zedDisclosureBody(stateOpen, () => stateRows.map((fn, idx) => fn(idx % 2 === 1)));
    const renderedWs = zedDisclosureBody(wsOpen, () => wsRows.map((fn, idx) => fn(idx % 2 === 1)));

    return div()
      .size_full()
      .bg(c.chrome)
      .overflow_hidden()
      .child(
        v_flex()
          .id("panel-details-anim")
          .size_full()
          .min_h(0)
          .relative()
          .left(panelOut ? 18 : 0)
          .opacity(panelOut ? 0 : 1)
          .spring("left", { response: 200, damping: 0.92 })
          .transition("opacity", { duration: 140, easing: "ease-out" })
          .bg(c.chrome)
          .child(
            // Same 40px location bar as Changes and Files, so switching tabs keeps the eye in one place.
            h_flex()
              .id("dt-head")
              .flex_none()
              .min_w(0)
              .h(40)
              .px(12)
              .gap(8)
              .bg(c.chrome)
              .items_center()
              .child(
                renderHostPill(c, {
                  id: "dt-host-pill",
                  machine: effMachine,
                  online: effHealth.online,
                  showLocalIcon: true,
                })
              )
              .child(
                flexTruncateText(info.title || tab.name, {
                  size: UI.fsControl,
                  weight: "medium",
                  color: c.fg,
                })
              )
          )
          .child(
            zedScrollRegion(
              v_flex()
                .flex_1()
                .min_h(0)
                .overflow_y_scrollbar()
                .gap(0)
                .child(this.sectionHead(c, "state", t("details.stateMachine"), false))
                .child(
                  v_flex()
                    .id("dt-sec-state")
                    .w_full()
                    .flex_none()
                    .h(stateOpen ? measuredHeight(this._sectionH, "state", renderedState.length * UI.rowH) : 0)
                    .opacity(stateOpen ? 1 : 0)
                    .overflow_hidden()
                    .gap(0)
                    .transition("height", { duration: 180, easing: "ease-out" })
                    .transition("opacity", { duration: 150, easing: "ease-out" })
                    .child(
                      measureHeight(v_flex().w_full().flex_none().gap(0), this._sectionH, "state", () =>
                        Boolean(this._closed)
                      ).children(renderedState)
                    )
                )
                .child(this.sectionHead(c, "workspace", t("details.agentWorkspace"), stateOpen))
                .child(
                  v_flex()
                    .id("dt-sec-ws")
                    .w_full()
                    .flex_none()
                    .h(wsOpen ? measuredHeight(this._sectionH, "workspace", renderedWs.length * UI.rowH) : 0)
                    .opacity(wsOpen ? 1 : 0)
                    .overflow_hidden()
                    .gap(0)
                    .transition("height", { duration: 180, easing: "ease-out" })
                    .transition("opacity", { duration: 150, easing: "ease-out" })
                    .child(
                      measureHeight(v_flex().w_full().flex_none().gap(0), this._sectionH, "workspace", () =>
                        Boolean(this._closed)
                      ).children(renderedWs)
                    )
                ),
              "dt-body-scroll",
              this.bodyScroll,
              { trackScroll: true }
            )
          )
      );
  }
}
