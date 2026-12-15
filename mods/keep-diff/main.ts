import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { watchFolder, home, checking } from "herdr";
import type { FolderWatch, PaneInfo } from "herdr";
import {
  frameFocused as focused,
  frameSpaces as spaces,
  framePanes as panes,
  frameTerminals as terminals,
  frameAgents as agents,
  frameLayout as layout,
  C,
  I,
  UI,
  hostCodeFont,
  createViewScope,
  AsyncLoader,
  flexTruncateText,
  getState,
  getPanelAnim,
  isPanelOpen,
  findLayoutNode,
  resolveShownTerminalContext,
  fetchGitDiff,
  getMachineHealth,
  formatHostLabel,
  renderHostPill,
  openSettingsDialog,
  isWindowsDriveRoot,
  isWindowVisible,
  zedBtn,
  zedIconBtn,
  t,
  zedDisclosureHeader,
  zedDisclosureBody,
  zedScrollRegion,
  zedVirtualList,
  setQaScopeMeta,
  withFrameSnapshot,
  measureHeight,
  measuredHeight,
} from "../../src/keep_core.ts";
import type { KeepCx, ThemePalette, ViewScope } from "../../src/keep_types.ts";

interface DiffLineItem {
  kind: string;
  text: string;
}

export default class KeepDiff extends View {
  _scope!: ViewScope | null;
  _loader!: AsyncLoader;
  _closed!: boolean;
  cwd!: string | null;
  machine!: string | null;
  lines!: DiffLineItem[];
  statusLines!: string[];
  loading!: boolean;
  truncated!: boolean;
  error!: string | null;
  loadedLocKey!: string | null;
  wasVisible!: boolean;
  lastTriggerKey!: string;
  watchedRoot!: string | null;
  watcher!: FolderWatch | null;
  watchGen!: number;
  pendingReload!: boolean;
  reloadTimer!: object | null;
  collapsed!: { files: boolean; diff: boolean };
  filesScroll!: ScrollHandle | null;
  /** Laid-out height of the changed-files rows (`measureHeight`), so the open section closes around them. */
  _filesBodyH!: Record<string, number>;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-diff" });
    this._loader = new AsyncLoader({ view: this });
    this.filesScroll = ScrollHandle.new();
    this._filesBodyH = {};
    this.cwd = null;
    this.machine = null;
    this.lines = [];
    this.statusLines = [];
    this.loading = false;
    this.truncated = false;
    this.error = null;
    this.loadedLocKey = null;
    this.wasVisible = false;
    this.lastTriggerKey = "";
    this.watchedRoot = null;
    this.watcher = null;
    this.watchGen = 0;
    this.pendingReload = false;
    this.reloadTimer = null;
    this.collapsed = { files: false, diff: false };
  }

  close(): void {
    this._loader?.cancel();
    this.filesScroll?.release();
    this.filesScroll = null;
    this._scope?.close();
    this._scope = null;
    this.stopWatch();
  }

  stopWatch(): void {
    this.watchGen++;
    this.watcher?.cancel();
    this.watcher = null;
    this.watchedRoot = null;
  }

  /** Leaving a location drops the reload held or queued for it; its next visit loads fresh. */
  leaveLocation(): void {
    this.pendingReload = false;
    this.reloadTimer = null;
  }

  /** Refreshes after the watch debounce, so changes that land meanwhile share one git run. */
  queueReload(): void {
    if (this.reloadTimer) return;
    const timer = {};
    this.reloadTimer = timer;
    this._scope?.spawn(async (c2, isClosed) => {
      await c2.sleep(250);
      // Superseded, or the location it was queued for was left.
      if (this.reloadTimer !== timer || isClosed()) return;
      this.reloadTimer = null;
      // Hidden: render refreshes once the window shows. Loading: that fetch may predate the change.
      // Focus elsewhere: hold it; render either returns here and refreshes or takes the new location.
      const live = this.activeLoc();
      const away = this.diffLocKey(live.cwd, live.on) !== this.diffLocKey(this.cwd, this.machine);
      if (away || !isWindowVisible() || this._loader.loading) {
        this.pendingReload = true;
        return;
      }
      // Consumed as the request starts: a change landing during it holds a follow-up.
      this.pendingReload = false;
      await this.refresh(c2);
    });
  }

  /** Runs a refresh held back while hidden or loading, once the window shows and the panel is idle. */
  resumePendingReload(): void {
    if (this.pendingReload && !this._loader.loading && isWindowVisible()) this.queueReload();
  }

  ensureWatch(root: string, on: string | null, _cx: KeepCx): void {
    const localHome = home();
    if (checking() || on || !root || root === localHome || root === "/" || isWindowsDriveRoot(root)) {
      this.stopWatch();
      return;
    }
    if (this.watchedRoot === root && this.watcher) return;
    this.stopWatch();
    this.watchedRoot = root;
    const gen = ++this.watchGen;
    this._scope?.spawn(async (_c2, isClosed) => {
      try {
        while (!isClosed() && this.watchGen === gen) {
          const w = watchFolder(root);
          this.watcher = w;
          const paths = await w;
          if (isClosed() || this.watchGen !== gen || !paths?.length) break;
          // Nobody sees the panel: skip git but keep waiting, so the folder's queued changes keep
          // draining here. The window showing again re-renders this mod, which refreshes once.
          if (isWindowVisible()) this.queueReload();
          else this.pendingReload = true;
        }
      } catch {
        if (!isClosed() && this.watchGen === gen) this.stopWatch();
      }
    });
  }

  activeLoc(): { cwd: string | null; on: string | null; tabId: string | undefined; tabPanes: PaneInfo[] } {
    const f = focused();
    const tabId = f?.tab;
    const shownCtx = resolveShownTerminalContext(f);
    const p = panes().find((x) => x.tab === tabId && x.cwd);
    const m = tabId ? getState().sessions[tabId] : null;
    const sp =
      spaces().find((x) => x.id === f?.space || (tabId && (x.tabs || []).some((t) => t.id === tabId))) ||
      spaces().find((x) => x.active);
    const cwd = shownCtx?.cwd || p?.cwd || m?.snapshot?.cwd || sp?.folder || null;
    const on = shownCtx?.machine ?? sp?.machine ?? m?.machine ?? m?.snapshot?.machine ?? null;
    return { cwd, on, tabId, tabPanes: tabId ? panes().filter((x) => x.tab === tabId) : [] };
  }

  diffLocKey(cwd: string | null | undefined, on: string | null | undefined): string | null {
    const dir = typeof cwd === "string" ? cwd.trim() : "";
    if (!dir) return null;
    return on ? `m:${on}::${dir}` : `local::${dir}`;
  }

  clearDiffData(): void {
    this.lines = [];
    this.statusLines = [];
    this.truncated = false;
    this.error = null;
    this.loadedLocKey = null;
  }

  syncTargetLocation(dir: string | null, on: string | null): boolean {
    const nextKey = this.diffLocKey(dir, on);
    const prevKey = this.diffLocKey(this.cwd, this.machine);
    if (nextKey === prevKey && (this.machine ?? null) === (on ?? null)) return false;
    this._loader.cancel();
    this.cwd = dir || null;
    this.machine = on ?? null;
    this.clearDiffData();
    this.stopWatch();
    this.leaveLocation();
    return true;
  }

  async refresh(cx: KeepCx | null = null): Promise<void> {
    const { cwd: dir, on } = this.activeLoc();
    const targetLocKey = this.diffLocKey(dir, on);
    if (!dir || !targetLocKey) {
      this._loader.cancel();
      this.cwd = null;
      this.machine = on ?? null;
      this.clearDiffData();
      this.stopWatch();
      this.leaveLocation();
      if (!this._closed) cx?.notify();
      return;
    }
    this.syncTargetLocation(dir, on);
    let repoRoot: string | null = null;
    let applied = false;
    const runRes = await this._loader.run(
      async (isStale) => {
        const diffRes = await fetchGitDiff(dir, on);
        const cur = this.activeLoc();
        if (isStale() || this._closed || this.diffLocKey(cur.cwd, cur.on) !== targetLocKey) return null;
        applied = true;
        this.statusLines = Array.isArray(diffRes?.statusLines) ? diffRes.statusLines : [];
        this.lines = Array.isArray(diffRes?.diffLines) ? diffRes.diffLines : [];
        this.truncated = Boolean(diffRes?.truncated);
        repoRoot = diffRes?.repoRoot || null;
        if (diffRes?.error) {
          this.loadedLocKey = null;
          return { error: diffRes.error };
        }
        this.loadedLocKey = targetLocKey;
        return null;
      },
      { cx, showLoadingDelayMs: 0 }
    );
    if (this._closed || runRes.stale) return;
    if (!applied) {
      // Focus left while fetching, so the rows were dropped: still owed while this location is on screen.
      if (this.diffLocKey(this.cwd, this.machine) === targetLocKey) {
        this.pendingReload = true;
        this.resumePendingReload();
      }
      return;
    }
    const postLoc = this.activeLoc();
    if (
      this.diffLocKey(this.cwd, this.machine) !== targetLocKey ||
      this.diffLocKey(postLoc.cwd, postLoc.on) !== targetLocKey
    ) {
      return;
    }
    if (runRes.error || this.error) {
      this.loadedLocKey = null;
      this.stopWatch();
    } else if (cx && repoRoot && this.wasVisible) {
      this.ensureWatch(repoRoot, on, cx);
    } else if (!repoRoot) {
      this.stopWatch();
    }
    if (!this._closed) cx?.notify();
    this.resumePendingReload();
  }

  sectionHead(c: ThemePalette, key: "files" | "diff", label: string, countText: string): Element {
    const col = Boolean(this.collapsed[key]);
    return zedDisclosureHeader(
      h_flex()
        .flex_none()
        .w_full()
        .h(32)
        .px(14)
        .bg(c.raised)
        .items_center()
        .justify_between()
        .hover((sh) => sh.bg(c.hover))
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .child(
              svg(I(col ? "chevron-right" : "chevron-down"))
                .w(13)
                .h(13)
                .flex_none()
                .text_color(c.dim)
            )
            .child(flexTruncateText(label, { size: UI.fsMeta, weight: "semibold", color: c.dim }))
        )
        .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(countText)),
      {
        id: `diff-hdr-${key}`,
        label,
        expanded: !col,
        meta: { expanded: !col },
        onToggle: (c2) => {
          this.collapsed[key] = !this.collapsed[key];
          c2?.notify?.();
        },
      }
    );
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const lTree = layout() as { root?: unknown } | null;
      const panelActive =
        findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
      const panelVisible = isPanelOpen("panel") && panelActive === "diff";

      if (!panelVisible) {
        if (this.wasVisible || this.watcher || this._loader.loading) {
          this.wasVisible = false;
          this._loader.cancel();
          this.stopWatch();
        }
        setQaScopeMeta(this._scope, { visible: false, busy: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true, busy: Boolean(this._loader.loading) });

      const { cwd, on, tabPanes } = this.activeLoc();
      this.syncTargetLocation(cwd, on);
      const targetLocKey = this.diffLocKey(cwd, on);
      const termMap = new Map(terminals().map((t) => [t.address, t]));
      const agentMap = new Map(agents().map((a) => [a.address, a]));
      const tabState = tabPanes
        .map((p) => {
          const t = p.terminal ? termMap.get(p.terminal) : null;
          const a = p.terminal ? agentMap.get(p.terminal) : null;
          const stWord = a?.status ?? p.status ?? (typeof t?.status === "object" ? t.status?.state : t?.status) ?? "";
          return `${p.pane}:${stWord}:${t?.turn || 0}`;
        })
        .join(",");
      const triggerKey = `${targetLocKey || "none"}::${tabState}`;
      if ((!this.wasVisible || triggerKey !== this.lastTriggerKey) && !checking()) {
        this.wasVisible = true;
        this.pendingReload = false;
        this.lastTriggerKey = triggerKey;
        this._scope?.spawn(async (c2) => {
          await this.refresh(c2);
        });
      } else if (!checking()) {
        this.resumePendingReload();
      }

      const c = C();
      const cf = hostCodeFont();
      const lineH = Math.max(22, Math.round(cf.size * 1.65));
      const mHealth = getMachineHealth(this.machine);
      const panelOut = getPanelAnim() !== "open";
      const filesOpen = !this.collapsed.files;
      const filesBodyH = Math.min(200, measuredHeight(this._filesBodyH, "files", this.statusLines.length * 26 + 8));
      const diffOpen = !this.collapsed.diff;
      const hasTarget = Boolean(targetLocKey);
      const hasDataForLoc = hasTarget && this.loadedLocKey === targetLocKey;
      const showError = Boolean(this.error) && (!this.loading || !hasDataForLoc);
      const showTruncated = hasDataForLoc && this.truncated;
      const showLoading =
        hasTarget &&
        !checking() &&
        !this.error &&
        (!hasDataForLoc || (this.loading && this.statusLines.length === 0 && this.lines.length === 0));
      const showClean =
        !showLoading && !this.error && hasDataForLoc && this.statusLines.length === 0 && this.lines.length === 0;

      return div()
        .size_full()
        .min_w(0)
        .bg(c.chrome)
        .overflow_hidden()
        .child(
          v_flex()
            .id("panel-diff-anim")
            .size_full()
            .min_w(0)
            .min_h(0)
            .relative()
            .left(panelOut ? 18 : 0)
            .opacity(panelOut ? 0 : 1)
            .spring("left", { response: 200, damping: 0.92 })
            .transition("opacity", { duration: 140, easing: "ease-out" })
            .bg(c.chrome)
            .child(
              h_flex()
                .flex_none()
                .min_w(0)
                .h(40)
                .px(14)
                .bg(c.chrome)
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(6)
                    .items_center()
                    .when(Boolean(this.cwd || this.machine), (el) =>
                      el.child(
                        renderHostPill(c, {
                          id: "diff-host-pill",
                          machine: this.machine,
                          online: mHealth.online,
                          showLocalIcon: true,
                        })
                      )
                    )
                    .child(flexTruncateText(this.cwd || t("diff.noWorkspace"), { size: UI.fsSub, color: c.dim }))
                )
                .child(
                  zedIconBtn(c, {
                    id: "diff-refresh",
                    icon: "refresh-cw",
                    tip: this.machine
                      ? `${t("diff.refreshTip")} · ${t("diff.remoteManualRefresh")}`
                      : t("diff.refreshTip"),
                    size: 30,
                    iconSize: 15,
                    onClick: () => {
                      this._scope?.spawn((c3) => this.refresh(c3));
                    },
                  })
                )
            )
            .when(Boolean(this.cwd && this.machine && mHealth.known && !mHealth.online), (el) =>
              el.child(
                h_flex()
                  .id("diff-offline-notice")
                  .w_full()
                  .min_w(0)
                  .px(14)
                  .py(8)
                  .gap(8)
                  .bg(c.blockedSurface)
                  .items_center()
                  .justify_between()
                  .child(
                    flexTruncateText(`${formatHostLabel(this.machine)} · ${t("details.offlineNote")}`, {
                      size: UI.fsSub,
                      color: c.blocked,
                    })
                  )
                  .child(
                    zedBtn(c, {
                      id: "diff-open-machines",
                      label: t("projectHome.openMachines"),
                      size: "xs",
                      onClick: () => openSettingsDialog({ tab: "machines" }),
                    })
                  )
              )
            )
            .when(showError, (el) =>
              el.child(
                h_flex()
                  .w_full()
                  .min_w(0)
                  .px(14)
                  .py(8)
                  .gap(8)
                  .bg(c.errorSurface)
                  .items_center()
                  .justify_between()
                  .child(flexTruncateText(this.error || "", { size: UI.fsSub, color: c.error }))
                  .child(
                    zedBtn(c, {
                      id: "diff-retry",
                      label: t("common.refresh"),
                      size: "xs",
                      onClick: () => this._scope?.spawn((c3) => this.refresh(c3)),
                    })
                  )
              )
            )
            .when(showTruncated, (el) =>
              el.child(
                div()
                  .w_full()
                  .min_w(0)
                  .px(14)
                  .py(6)
                  .bg(c.blockedSurface)
                  .text_size(UI.fsMeta)
                  .text_color(c.blocked)
                  .child(t("diff.truncatedNotice"))
              )
            )
            .when(showLoading, (el) =>
              el.child(div().min_w(0).px(16).py(16).text_size(UI.fsControl).text_color(c.dim).child(t("diff.loading")))
            )
            .when(showClean, (el) =>
              el.child(div().min_w(0).px(16).py(16).text_size(UI.fsControl).text_color(c.dim).child(t("diff.clean")))
            )
            .when(hasDataForLoc && this.statusLines.length > 0, (el) =>
              el.child(this.sectionHead(c, "files", t("diff.changedFiles"), `${this.statusLines.length}`)).child(
                zedScrollRegion(
                  v_flex()
                    .w_full()
                    .flex_none()
                    .h(filesOpen ? filesBodyH : 0)
                    .opacity(filesOpen ? 1 : 0)
                    .overflow_y_scrollbar()
                    .gap(0)
                    .transition("height", { duration: 160, easing: "ease-out" })
                    .transition("opacity", { duration: 130, easing: "ease-out" })
                    .when(filesOpen, (e2) =>
                      zedDisclosureBody(filesOpen, () =>
                        e2.child(
                          measureHeight(v_flex().w_full().flex_none().py(4).gap(0), this._filesBodyH, "files", () =>
                            Boolean(this._closed)
                          ).children(
                            this.statusLines.map((l, idx) =>
                              h_flex()
                                .w_full()
                                .h(26)
                                .px(14)
                                .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                                .flex_none()
                                .items_center()
                                .min_w(0)
                                .overflow_hidden()
                                .child(flexTruncateText(l, { size: UI.fsSub, color: c.fg }))
                            )
                          )
                        )
                      )
                    ),
                  "diff-sec-files",
                  this.filesScroll,
                  { trackScroll: true }
                )
              )
            )
            .when(hasDataForLoc && this.lines.length > 0, (el) =>
              el
                .child(
                  this.sectionHead(c, "diff", t("diff.unifiedDiff"), t("diff.linesCount", { n: this.lines.length }))
                )
                .when(diffOpen, (e2) =>
                  e2.child(
                    div()
                      .relative()
                      .flex_1()
                      .min_h(0)
                      .w_full()
                      .bg(c.codeBg)
                      .child(
                        zedVirtualList({
                          id: "keep-diff-patch",
                          itemCount: this.lines.length,
                          rowHeight: lineH,
                          keyFn: (i) => String(i),
                          items: this.lines.map((l, i) => ({ key: String(i), label: l.text })),
                          scrollbar: true,
                          renderRange: (range) =>
                            this.lines.slice(range.start, range.end).map((item) => {
                              let fg = c.muted;
                              if (item.kind === "+") fg = c.done;
                              else if (item.kind === "-") fg = c.error;
                              else if (item.kind === "@") fg = c.working;
                              else if (item.kind === "d") fg = c.fg;
                              return h_flex()
                                .w_full()
                                .h(lineH)
                                .px(14)
                                .items_center()
                                .min_w(0)
                                .overflow_hidden()
                                .child(
                                  flexTruncateText(item.text, {
                                    childEl: div()
                                      .when(Boolean(cf.family), (el) => (cf.family ? el.font_family(cf.family) : el))
                                      .text_size(cf.size)
                                      .text_color(fg)
                                      .truncate()
                                      .child(item.text),
                                  })
                                );
                            }),
                        })
                      )
                  )
                )
            )
        );
    }, this._scope);
  }
}
