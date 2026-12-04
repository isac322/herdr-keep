import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { focused, spaces, panes, terminals, agents, layout, watchFolder, home, checking } from "herdr";
import type { FolderWatch, PaneInfo } from "herdr";
import {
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
  isWindowsDriveRoot,
  zedBtn,
  zedIconBtn,
  t,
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
  refreshQueued!: boolean;
  wasVisible!: boolean;
  lastTriggerKey!: string;
  watchedRoot!: string | null;
  watcher!: FolderWatch | null;
  watchGen!: number;
  collapsed!: { files: boolean; diff: boolean };

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx);
    this._loader = new AsyncLoader({ view: this });
    this.cwd = null;
    this.machine = null;
    this.lines = [];
    this.statusLines = [];
    this.loading = false;
    this.truncated = false;
    this.error = null;
    this.refreshQueued = false;
    this.wasVisible = false;
    this.lastTriggerKey = "";
    this.watchedRoot = null;
    this.watcher = null;
    this.watchGen = 0;
    this.collapsed = { files: false, diff: false };
  }

  close(): void {
    this._loader?.cancel();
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
    this._scope?.spawn(async (c2, isClosed) => {
      try {
        while (!isClosed() && this.watchGen === gen) {
          const w = watchFolder(root);
          this.watcher = w;
          const paths = await w;
          if (isClosed() || this.watchGen !== gen || !paths?.length) break;
          await c2.sleep(250);
          if (isClosed() || this.watchGen !== gen) break;
          await this.refresh(c2);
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
    const m = tabId ? getState().threads[tabId] : null;
    const sp =
      spaces().find((x) => x.id === f?.space || (tabId && (x.tabs || []).some((t) => t.id === tabId))) ||
      spaces().find((x) => x.active);
    const cwd = shownCtx?.cwd || p?.cwd || m?.snapshot?.cwd || sp?.folder || null;
    const on = shownCtx?.machine ?? sp?.machine ?? m?.snapshot?.machine ?? null;
    return { cwd, on, tabId, tabPanes: tabId ? panes().filter((x) => x.tab === tabId) : [] };
  }

  async refresh(cx: KeepCx | null = null): Promise<void> {
    const { cwd: dir, on } = this.activeLoc();
    if (!dir) {
      this._loader.cancel();
      this.cwd = null;
      this.machine = on;
      this.lines = [];
      this.statusLines = [];
      this.truncated = false;
      this.error = null;
      this.stopWatch();
      if (!this._closed) cx?.notify();
      return;
    }
    this.cwd = dir;
    this.machine = on;
    let repoRoot: string | null = null;
    await this._loader.run(
      async (isStale) => {
        const diffRes = await fetchGitDiff(dir, on);
        if (isStale() || this._closed) return null;
        this.statusLines = Array.isArray(diffRes?.statusLines) ? diffRes.statusLines : [];
        this.lines = Array.isArray(diffRes?.diffLines) ? diffRes.diffLines : [];
        this.truncated = Boolean(diffRes?.truncated);
        repoRoot = diffRes?.repoRoot || null;
        if (diffRes?.error) return { error: diffRes.error };
        return null;
      },
      { cx, showLoadingDelayMs: 0 }
    );
    if (this._closed) return;
    if (cx && repoRoot && this.wasVisible) {
      this.ensureWatch(repoRoot, on, cx);
    } else if (!repoRoot) {
      this.stopWatch();
    }
    if (!this._closed) cx?.notify();
  }

  sectionHead(c: ThemePalette, key: "files" | "diff", label: string, countText: string): Element {
    const col = Boolean(this.collapsed[key]);
    return h_flex()
      .id(`diff-hdr-${key}`)
      .flex_none()
      .w_full()
      .h(32)
      .px(14)
      .bg(c.raised)
      .items_center()
      .justify_between()
      .cursor_pointer()
      .hover((sh) => sh.bg(c.hover))
      .on_click((_e, c2) => {
        this.collapsed[key] = !this.collapsed[key];
        c2.notify();
      })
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
      .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(countText));
  }

  render(cx: Context): Element {
    const lTree = layout() as { root?: unknown } | null;
    const panelActive =
      findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
    const panelVisible = isPanelOpen("panel") && panelActive === "diff";

    if (!panelVisible) {
      if (this.wasVisible || this.watcher) {
        this.wasVisible = false;
        this.stopWatch();
      }
      return div();
    }

    const { cwd, on, tabPanes } = this.activeLoc();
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
    const triggerKey = `${on || "local"}::${cwd || ""}::${tabState}`;
    if ((!this.wasVisible || triggerKey !== this.lastTriggerKey) && !checking()) {
      this.wasVisible = true;
      this.lastTriggerKey = triggerKey;
      this._scope?.spawn(async (c2) => {
        await this.refresh(c2);
      });
    }

    const c = C();
    const cf = hostCodeFont();
    const lineH = Math.max(22, Math.round(cf.size * 1.65));
    const locLabel = this.cwd ? (this.machine ? `${this.machine}:${this.cwd}` : `${this.cwd}`) : t("diff.noWorkspace");
    const panelOut = getPanelAnim() !== "open";
    const filesOpen = !this.collapsed.files;
    const filesBodyH = Math.min(200, this.statusLines.length * 26 + 12);
    const diffOpen = !this.collapsed.diff;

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
              .child(flexTruncateText(locLabel, { size: UI.fsSub, color: c.dim }))
              .child(
                zedIconBtn(c, {
                  id: "diff-refresh",
                  icon: "refresh-cw",
                  tip: t("diff.refreshTip"),
                  size: 30,
                  iconSize: 15,
                  onClick: () => {
                    this._scope?.spawn((c3) => this.refresh(c3));
                  },
                })
              )
          )
          .when(Boolean(this.error), (el) =>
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
                .child(flexTruncateText(this.error, { size: UI.fsSub, color: c.error }))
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
          .when(this.truncated, (el) =>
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
          .when(this.loading && !this.error && this.statusLines.length === 0 && this.lines.length === 0, (el) =>
            el.child(div().min_w(0).px(16).py(16).text_size(UI.fsControl).text_color(c.dim).child(t("diff.loading")))
          )
          .when(!this.loading && !this.error && this.statusLines.length === 0 && this.lines.length === 0, (el) =>
            el.child(div().min_w(0).px(16).py(16).text_size(UI.fsControl).text_color(c.dim).child(t("diff.clean")))
          )
          .when(this.statusLines.length > 0, (el) =>
            el.child(this.sectionHead(c, "files", t("diff.changedFiles"), `${this.statusLines.length}`)).child(
              v_flex()
                .id("diff-sec-files")
                .w_full()
                .flex_none()
                .h(filesOpen ? filesBodyH : 0)
                .opacity(filesOpen ? 1 : 0)
                .overflow_y_scrollbar()
                .px(0)
                .py(filesOpen ? 4 : 0)
                .gap(0)
                .transition("height", { duration: 160, easing: "ease-out" })
                .transition("opacity", { duration: 130, easing: "ease-out" })
                .when(filesOpen, (e2) =>
                  e2.children(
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
          )
          .when(this.lines.length > 0, (el) =>
            el
              .child(this.sectionHead(c, "diff", t("diff.unifiedDiff"), t("diff.linesCount", { n: this.lines.length })))
              .when(diffOpen, (e2) =>
                e2.child(
                  div()
                    .relative()
                    .flex_1()
                    .min_h(0)
                    .w_full()
                    .bg(c.codeBg)
                    .child(
                      v_virtual_list(
                        "keep-diff-patch",
                        this.lines.length,
                        lineH,
                        (i) => String(i),
                        (range) =>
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
                          })
                      ).size_full()
                    )
                    .child(Scrollbar.vertical("keep-diff-patch").viewport_from_layout().absolute().inset_0())
                )
              )
          )
      );
  }
}
