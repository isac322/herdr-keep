import { View, div } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { focused, spaces, panes, terminals, agents, layout, checking, setShared } from "herdr";
import { FILE_LINK_REQUEST_KEY, panelRequest } from "../../src/keep_links.ts";
import type { ThemePalette, ViewScope } from "../../src/keep_types.ts";
import {
  ACTION_ICON,
  activityGlyph,
  C,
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
  UNRESOLVED_MACHINE,
  renderHostPill,
  openRightPanel,
  unloadThread,
  resumeThread,
  formatSinceAge,
  formatStatusAge,
  formatTimeClock,
  shortFolder,
  threadOpenedPr,
  threadStateSince,
  copyToClipboard,
  middleTruncate,
  hostZoom,
  openExternalUrl,
  openLocalFolder,
  showToast,
  openSettingsDialog,
  machineTone,
  zedBtn,
  zedIconBtn,
  zedEmpty,
  zedNotice,
  zedSectionHead,
  zedListRow,
  zedHoverGroup,
  zedParentScope,
  zedInteractive,
  renderAgentIcon,
  flexTruncateText,
  createViewScope,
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

/** Width of the label column; every value starts right after it. */
const LABEL_W = 104;
/** Average glyph width of a value, to decide where a long one is cut in the middle. */
const VALUE_CHAR_W = 7;
const TRAY_BTN_W = 28;

export default class KeepDetails extends View {
  _scope!: ViewScope | null;
  _closed!: boolean;
  collapsed!: { state: boolean; workspace: boolean };
  /** When the shown state began while its age is on screen, so the age can tick. */
  _shownSince!: number | null;
  _cancelSinceTick!: (() => void) | null;
  _sinceTickAt!: number;
  bodyScroll!: ScrollHandle | null;
  /** Row under the pointer; its icons show only then. */
  _hoverRow!: string | null;
  /** Width of the panel in authored px; 0 until the first layout. */
  _viewW!: number;
  /** Laid-out height of each section's rows (`measureHeight`), so an open section closes around them. */
  _sectionH!: Record<string, number>;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._viewW = 0;
    this._hoverRow = null;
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

  /** Herdr redraws a mod only when its inputs change, so a visible status age re-renders at each whole minute.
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

  sectionHead(c: ThemePalette, key: "state" | "workspace", label: string): Element {
    return zedSectionHead(c, {
      bg: null,
      strong: true,
      spaced: key === "workspace",
      id: `dt-hdr-${key}`,
      label,
      expanded: !this.collapsed[key],
      onToggle: (c2) => {
        this.collapsed[key] = !this.collapsed[key];
        c2?.notify?.();
      },
    });
  }

  /**
   * One fact. `action` changes something. `rest` is the row's main icon, always drawn in the last column;
   * `icons` stand before it and show on hover. With `link` the value opens it.
   */
  kv(
    c: ThemePalette,
    k: string,
    v: string,
    {
      valColor = null,
      mark = null,
      tooltip = null,
      link = null,
      tail = [],
      action = null,
      icons = null,
      rest = null,
    }: {
      valColor?: Color | null;
      mark?: Element | null;
      tooltip?: string | null;
      link?: { id: string; open: (cx: Context) => void } | null;
      tail?: Array<{ text: string; color: Color }>;
      action?: Element | null;
      icons?: (() => Element) | null;
      rest?: (() => Element) | null;
    } = {}
  ): Element {
    const id = `dt-row-${k || v}`;
    const value = flexTruncateText(v, {
      size: UI.fsControl,
      color: link ? c.accentText : valColor || c.fg,
      flex: !link && tail.length === 0,
    });
    let row = h_flex()
      .id(id)
      .w_full()
      .h(UI.listRowH)
      .px(UI.inset)
      .items_center()
      .child(
        div()
          .w(LABEL_W)
          .flex_none()
          .pr(8)
          .child(flexTruncateText(k, { size: UI.fsSub, color: c.dim, flex: false }))
      )
      .when(Boolean(mark), (el) => el.child(mark!).child(div().w(6).flex_none()))
      .child(
        link
          ? zedInteractive(
              value.hover((el) => el.underline()),
              {
                id: link.id,
                role: "button",
                label: v,
                onClick: (_e, cx) => link.open(cx),
              }
            )
          : value
      )
      .children(
        tail.map(({ text, color }, i) =>
          flexTruncateText(text, { size: UI.fsControl, color, flex: i === tail.length - 1 }).pl(4)
        )
      );
    if (tooltip) row = row.tooltip(tooltip);
    if (action) return row.child(h_flex().flex_none().pl(8).items_center().child(action));
    if (!icons && !rest) return row;
    const hot = this._hoverRow === id;
    return zedListRow(
      row
        .when(hot, (el) => el.bg(c.hover))
        .child(
          h_flex()
            .flex_none()
            .pl(8)
            .items_center()
            .when(Boolean(icons), (el) =>
              el.child(
                zedHoverGroup(id, () =>
                  div()
                    .opacity(hot ? 1 : 0)
                    .child(icons!())
                )
              )
            )
            .when(Boolean(rest), (el) => el.child(zedParentScope(id, rest!)))
        ),
      {
        id,
        label: k || v,
        cursorPointer: false,
        onHover: (over, c2) => {
          if (over === hot) return;
          this._hoverRow = over ? id : null;
          c2.notify();
        },
      }
    );
  }

  /** `v` cut in the middle, where a path or branch says least, to the room beside `icons` icon buttons. */
  fitValue(v: string, icons: number): string {
    if (this._viewW <= 0) return middleTruncate(v, 24);
    const room = this._viewW - UI.inset * 2 - LABEL_W - 8 - icons * TRAY_BTN_W;
    return middleTruncate(v, Math.max(12, Math.floor(room / VALUE_CHAR_W)));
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
      this._hoverRow = null;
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
        .size_full()
        .bg(c.chrome)
        .child(zedEmpty(c, { id: "dt-empty", title: t("details.empty") }));
    }
    const tabPanes = panes().filter((p) => p.tab === tab.id);
    const termMap = new Map(terminals().map((t) => [t.address, t]));
    const agentMap = new Map(agents().map((a) => [a.address, a]));
    const sess = lookupSessionView(st.sessions, tab.id);
    const info = resolveSessionView(tab, sp, sess, s, st, tabPanes, termMap, agentMap, c);
    const shownCtx = resolveShownTerminalContext(f, st);
    const threadMachine = sp.machine ?? null;
    const unresolved = shownCtx?.machine === UNRESOLVED_MACHINE;
    const effMachine = shownCtx?.cwd || unresolved ? (shownCtx?.machine ?? null) : threadMachine;
    const effCwd = shownCtx?.cwd || (unresolved ? null : info.cwd);
    const gitInfo = shownCtx?.child ? st.gitCache?.[locKey(shownCtx.machine, shownCtx.cwd)] : info.gitInfo;
    // The thread's branch says nothing about a checkout on another machine.
    const effBranch = shownCtx?.branch || (effMachine === threadMachine ? info.branch : gitInfo?.branch);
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

    const stateRows: Array<() => Element> = [];
    // A sleeping thread has no agent state; the Terminal row says it sleeps.
    if (info.badge?.label && info.badge.id !== "sleeping") {
      const since = threadStateSince(info);
      if (since && !this.collapsed.state) this._shownSince = since;
      // A finished turn lies in the past; any other state still runs, so its time is a duration.
      const age = info.badge.id === "completed" ? formatSinceAge(since, "relative", now) : formatStatusAge(since, now);
      stateRows.push(() =>
        this.kv(c, t("details.badge"), [info.badge.label, age].filter(Boolean).join(" · "), {
          mark: activityGlyph(c, info.badge.id, { unread: Boolean(info.unread) }),
          tooltip: since ? t("header.statusSinceTip", { time: formatTimeClock(since, s.timestampFormat) }) : null,
        })
      );
    }
    if (info.settled) {
      stateRows.push(() =>
        this.kv(
          c,
          t("details.settled"),
          t("details.settledYes", { age: formatSinceAge(info.settledAt, s.timestampFormat) })
        )
      );
      if (info.session?.settledReason) {
        const reasonKey = `details.reason.${info.session.settledReason}`;
        const reasonText = t(reasonKey) === reasonKey ? info.session.settledReason : t(reasonKey);
        stateRows.push(() => this.kv(c, t("details.settledReason"), reasonText));
      }
    }
    if (info.snoozedActive) {
      stateRows.push(() =>
        this.kv(
          c,
          t("details.snoozed"),
          t("details.snoozedUntil", { time: formatTimeClock(info.snoozedUntil, s.timestampFormat) }),
          {
            valColor: c.blocked,
          }
        )
      );
    }
    if (info.session?.wake?.origin?.kind === "timer_expired") {
      stateRows.push(() =>
        this.kv(c, t("details.woke"), t("details.wokeTimerExpired"), {
          valColor: c.blocked,
        })
      );
    }
    if (info.pinned) {
      stateRows.push(() =>
        this.kv(
          c,
          t("details.pinned"),
          t("details.pinnedYes", { age: formatSinceAge(info.pinnedAt, s.timestampFormat) })
        )
      );
    }
    const effHealth = getMachineHealth(effMachine);
    const knownOffline = Boolean(effMachine && effHealth.known && !effHealth.online);
    const threadHealth = getMachineHealth(threadMachine);
    const threadOffline = Boolean(threadMachine && threadHealth.known && !threadHealth.online);
    const livePaneCount = tabPanes.filter((p) => p.terminal).length || tabPanes.length;
    stateRows.push(() =>
      this.kv(
        c,
        t("details.terminal"),
        info.isUnloaded ? t("details.memUnloaded") : t("details.memLive", { n: livePaneCount }),
        {
          action: zedBtn(c, {
            id: "dt-mem",
            label: info.isUnloaded ? t("common.resume") : t("common.unload"),
            size: "xs",
            disabled: threadOffline,
            confirmRequired: !info.isUnloaded,
            onClick: () => {
              if (threadOffline) return;
              if (info.isUnloaded) resumeThread(tab.id, snap);
              else unloadThread(tab.id, true);
            },
          }),
        }
      )
    );

    const wsRows: Array<() => Element> = [];
    wsRows.push(() =>
      this.kv(c, t("details.machine"), formatHostLabel(effMachine), {
        valColor: knownOffline ? c[machineTone(effHealth)] : null,
      })
    );
    wsRows.push(() => this.kv(c, t("details.agent"), effAgentName));
    if (sid) {
      wsRows.push(() =>
        this.kv(c, t("details.sessionId"), middleTruncate(sid, 18), {
          rest: () =>
            zedIconBtn(c, {
              id: "dt-copy-sid",
              icon: "copy",
              tip: t("dormant.copyId"),
              size: "tray",
              edgeRight: true,
              onClick: (_e, cx) => {
                copyToClipboard(sid, cx);
                showToast(t("common.copied"));
              },
            }),
        })
      );
    }
    if (effCwd) {
      const wsIcons = () =>
        h_flex()
          .items_center()
          .child(
            zedIconBtn(c, {
              id: "dt-browse-files",
              icon: ACTION_ICON.showInFiles,
              tip: t("details.browseFiles"),
              size: "tray",
              disabled: knownOffline || unresolved,
              onClick: (_e, cx) => this.browseFiles(tab.id, effCwd, effMachine ?? null, cx),
            })
          )
          .when(!effMachine, (el) =>
            el.child(
              zedIconBtn(c, {
                id: "dt-open-ws",
                icon: ACTION_ICON.openFolder,
                tip: t("ctx.openInFinder"),
                size: "tray",
                onClick: () => openLocalFolder(effCwd, effMachine ?? null),
              })
            )
          );
      const wsCopy = () =>
        zedIconBtn(c, {
          id: "dt-copy-ws",
          icon: "copy",
          tip: t("ctx.copyPath"),
          size: "tray",
          edgeRight: true,
          onClick: (_e, cx) => {
            copyToClipboard(effCwd, cx);
            showToast(t("toast.pathCopied"));
          },
        });
      wsRows.push(() =>
        this.kv(c, t("details.workspace"), this.fitValue(shortFolder(effCwd, effMachine), effMachine ? 2 : 3), {
          tooltip: effCwd,
          icons: wsIcons,
          rest: wsCopy,
        })
      );
      const projKey = projectStorageKey(effMachine, effCwd);
      const uProj = findUnifiedProjectByKey(projKey, st, spaces());
      if (uProj && !uProj.isScratch) {
        const activeBinding = uProj.bindings.find(
          (b) => (b.machine ?? null) === (effMachine ?? null) && b.folder === effCwd
        );
        wsRows.push(() =>
          this.kv(c, t("common.project"), uProj.name, {
            icons: () =>
              zedIconBtn(c, {
                id: "dt-open-ph",
                tip: t("projectHome.openTip"),
                icon: "home",
                size: "tray",
                edgeRight: true,
                onClick: () => openProjectHome(uProj.projectId, { bindingKey: activeBinding?.bindingKey }),
              }),
          })
        );
      }
    }
    if (effBranch) {
      wsRows.push(() =>
        this.kv(c, t("details.branch"), this.fitValue(effBranch, 2), {
          icons: () =>
            zedIconBtn(c, {
              id: "dt-view-changes",
              icon: "file-diff",
              tip: t("details.viewChanges"),
              size: "tray",
              onClick: (_e, cx) => openRightPanel("diff", cx),
            }),
          rest: () =>
            zedIconBtn(c, {
              id: "dt-copy-br",
              icon: "copy",
              tip: t("details.copyBranch"),
              size: "tray",
              edgeRight: true,
              onClick: (_e, cx) => {
                copyToClipboard(effBranch, cx);
                showToast(t("common.copied"));
              },
            }),
        })
      );
    }
    if (gitInfo?.isGit) {
      wsRows.push(() =>
        this.kv(c, t("details.gitWorktree"), gitInfo.isWorktree ? t("details.wtLinked") : t("details.wtMain"))
      );
    }
    const trackedPrs = sortTrackedPrs(info.trackedPrs);
    trackedPrs.forEach((pr: TrackedPr, i: number) => {
      const vis = prVisual(c, pr);
      const url = pr.url;
      const value = `${prRepoName(pr)} ${pr.number ? `#${pr.number}` : pr.branch}`;
      wsRows.push(() =>
        this.kv(c, i === 0 ? t("details.sessionPrs") : "", value, {
          link: url ? { id: `dt-pr-link-${i}`, open: (cx) => openExternalUrl(url, cx) } : null,
          tail: [{ text: `· ${vis.state}`, color: vis.color }],
          rest: url
            ? () =>
                zedIconBtn(c, {
                  id: `dt-open-pr-${i}`,
                  icon: "external-link",
                  tip: t("details.openPr"),
                  size: "tray",
                  edgeRight: true,
                  onClick: (_e, cx) => openExternalUrl(url, cx),
                })
            : null,
        })
      );
    });
    if (!trackedPrs.length && info.pr && !info.pr.none) {
      // A daemon that does not say who opened it leaves the plain PR row.
      const elsewhere = threadOpenedPr(info.trackedPrs, info.pr.url) === false;
      const vis = prVisual(c, info.pr);
      wsRows.push(() =>
        this.kv(c, elsewhere ? t("details.branchPr") : t("details.pullRequest"), `#${info.pr.number}`, {
          link: info.pr.url ? { id: "dt-pr-link", open: (cx) => openExternalUrl(info.pr.url, cx) } : null,
          // Another thread's pull request is a plain fact here; this thread's own shows its state color.
          tail: [
            { text: `· ${vis.state}`, color: elsewhere ? c.fg : vis.color },
            ...(elsewhere ? [{ text: `· ${t("details.notOpenedHere")}`, color: c.dim }] : []),
          ],
          rest: info.pr.url
            ? () =>
                zedIconBtn(c, {
                  id: "dt-open-pr",
                  icon: "external-link",
                  tip: t("details.openPr"),
                  size: "tray",
                  edgeRight: true,
                  onClick: (_e, cx) => openExternalUrl(info.pr.url, cx),
                })
            : null,
        })
      );
    }

    const stateOpen = !this.collapsed.state;
    const wsOpen = !this.collapsed.workspace;
    const renderedState = zedDisclosureBody(stateOpen, () => stateRows.map((fn) => fn()));
    const renderedWs = zedDisclosureBody(wsOpen, () => wsRows.map((fn) => fn()));

    return div()
      .size_full()
      .bg(c.chrome)
      .overflow_hidden()
      .on_size_change((sz, c2) => {
        if (this._closed || !sz || sz.width <= 0) return;
        const w = sz.width / hostZoom();
        if (Math.abs(w - this._viewW) < 0.5) return;
        this._viewW = w;
        c2?.notify?.();
      })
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
            h_flex()
              .id("dt-head")
              .flex_none()
              .min_w(0)
              .h(UI.dlgHeadH)
              .px(UI.inset)
              .gap(8)
              .items_center()
              .child(renderAgentIcon(info.agent, UI.icon, { c }))
              .when(Boolean(effMachine) && !unresolved, (el) =>
                el.child(renderHostPill(c, { id: "dt-host-pill", machine: effMachine, health: effHealth }))
              )
              .child(
                flexTruncateText(info.title || tab.name, {
                  size: UI.fsControl,
                  weight: "medium",
                  color: c.fg,
                })
              )
          )
          .when(unresolved, (el) =>
            el.child(zedNotice(c, { id: "dt-unresolved-notice", text: t("common.unresolvedMachineHint") }))
          )
          .when(knownOffline, (el) =>
            el.child(
              zedNotice(c, {
                id: "dt-offline-notice",
                text: t("details.offlineNote"),
                action: zedBtn(c, {
                  id: "dt-open-machines",
                  label: t("projectHome.openMachines"),
                  size: "xs",
                  flush: true,
                  onClick: () => openSettingsDialog({ tab: "machines" }),
                }),
              })
            )
          )
          .child(
            zedScrollRegion(v_flex().gap(0), "dt-body-scroll", this.bodyScroll, {
              trackScroll: true,
              bar: "fill",
              children: [
                div()
                  .w_full()
                  .flex_none()
                  .pt(8)
                  .child(this.sectionHead(c, "state", t("details.stateMachine"))),
                v_flex()
                  .id("dt-sec-state")
                  .w_full()
                  .flex_none()
                  .h(
                    stateOpen
                      ? measuredHeight(this._sectionH, "state", renderedState.length * UI.listRowH + UI.menuPadY)
                      : 0
                  )
                  .opacity(stateOpen ? 1 : 0)
                  .overflow_hidden()
                  .gap(0)
                  .transition("height", { duration: 180, easing: "ease-out" })
                  .transition("opacity", { duration: 150, easing: "ease-out" })
                  .child(
                    measureHeight(v_flex().w_full().flex_none().pb(UI.menuPadY), this._sectionH, "state", () =>
                      Boolean(this._closed)
                    ).children(renderedState)
                  ),
                this.sectionHead(c, "workspace", t("details.agentWorkspace")),
                v_flex()
                  .id("dt-sec-ws")
                  .w_full()
                  .flex_none()
                  .h(
                    wsOpen
                      ? measuredHeight(this._sectionH, "workspace", renderedWs.length * UI.listRowH + UI.menuPadY)
                      : 0
                  )
                  .opacity(wsOpen ? 1 : 0)
                  .overflow_hidden()
                  .gap(0)
                  .transition("height", { duration: 180, easing: "ease-out" })
                  .transition("opacity", { duration: 150, easing: "ease-out" })
                  .child(
                    measureHeight(v_flex().w_full().flex_none().pb(UI.menuPadY), this._sectionH, "workspace", () =>
                      Boolean(this._closed)
                    ).children(renderedWs)
                  ),
              ],
            })
          )
      );
  }
}
