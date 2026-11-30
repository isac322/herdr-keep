import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { focused, spaces, panes, terminals, agents, layout, watchFolder, home, checking } from "herdr";
import { C, I, UI, hostCodeFont, bindModTimerContext, getState, getPanelAnim, isPanelOpen, findLayoutNode, fetchGitDiff, isWindowsDriveRoot, zedIconBtn, t } from "./keep_core.js";

export default class KeepDiff extends View {
  init(_props, cx) {
    this._unbindTimer = bindModTimerContext(cx);
    this._closed = false;
    this.cwd = null;
    this.machine = null;
    this.lines = [];
    this.statusLines = [];
    this.loading = false;
    this.refreshQueued = false;
    this.wasVisible = false;
    this.lastTriggerKey = "";
    this.watchedRoot = null;
    this.watcher = null;
    this.watchGen = 0;
    this.collapsed = { files: false, diff: false };
  }

  close() {
    this._closed = true;
    this._unbindTimer?.();
    this._unbindTimer = null;
    this.stopWatch();
  }

  stopWatch() {
    this.watchGen++;
    this.watcher?.cancel();
    this.watcher = null;
    this.watchedRoot = null;
  }

  ensureWatch(root, on, cx) {
    const localHome = home();
    if (checking() || on || !root || root === localHome || root === "/" || isWindowsDriveRoot(root)) {
      this.stopWatch();
      return;
    }
    if (this.watchedRoot === root && this.watcher) return;
    this.stopWatch();
    this.watchedRoot = root;
    const gen = ++this.watchGen;
    cx.spawn(async (c2) => {
      try {
        while (this.watchGen === gen) {
          const w = watchFolder(root);
          this.watcher = w;
          const paths = await w;
          if (this.watchGen !== gen || !paths?.length) break;
          await c2.sleep(250);
          if (this.watchGen !== gen) break;
          await this.refresh(c2);
        }
      } catch {
        if (this.watchGen === gen) this.stopWatch();
      }
    });
  }

  activeLoc() {
    const f = focused();
    const tabId = f?.tab;
    const p = panes().find((x) => x.tab === tabId && x.cwd);
    const m = tabId ? getState().threads[tabId] : null;
    const sp = spaces().find((x) => x.id === f?.space || (tabId && (x.tabs || []).some((t) => t.id === tabId))) || spaces().find((x) => x.active);
    const cwd = p?.cwd || m?.snapshot?.cwd || sp?.folder || null;
    const on = sp?.machine ?? m?.snapshot?.machine ?? null;
    return { cwd, on, tabId, tabPanes: tabId ? panes().filter((x) => x.tab === tabId) : [] };
  }

  async refresh(cx = null) {
    if (this.loading) {
      this.refreshQueued = true;
      return;
    }
    const { cwd: dir, on } = this.activeLoc();
    if (!dir) {
      this.cwd = null;
      this.machine = on;
      this.lines = [];
      this.statusLines = [];
      this.stopWatch();
      cx?.notify();
      return;
    }
    this.cwd = dir;
    this.machine = on;
    this.loading = true;
    const diffRes = await fetchGitDiff(dir, on).catch(() => null);
    if (this._closed) return;
    this.statusLines = Array.isArray(diffRes?.statusLines) ? diffRes.statusLines : [];
    this.lines = Array.isArray(diffRes?.diffLines) ? diffRes.diffLines : [];
    this.loading = false;

    const repoRoot = diffRes?.repoRoot || null;
    if (cx && repoRoot && this.wasVisible) {
      this.ensureWatch(repoRoot, on, cx);
    } else if (!repoRoot) {
      this.stopWatch();
    }
    cx?.notify();
    if (this.refreshQueued) {
      this.refreshQueued = false;
      await this.refresh(cx);
    }
  }

  sectionHead(c, key, label, countText) {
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
          .gap(6)
          .items_center()
          .min_w(0)
          .child(svg(I(col ? "chevron-right" : "chevron-down")).w(13).h(13).text_color(c.dim))
          .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.dim).truncate().child(label))
      )
      .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(countText));
  }

  render(cx) {
    const lTree = layout();
    const panelActive = findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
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
      cx.spawn(async (c2) => {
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
      .bg(c.chrome)
      .overflow_hidden()
      .child(
        v_flex()
          .id("panel-diff-anim")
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
              .flex_none()
              .h(40)
              .px(14)
              .bg(c.chrome)
              .items_center()
              .justify_between()
              .gap(8)
              .child(div().flex_1().min_w(0).text_size(UI.fsSub).text_color(c.dim).truncate().child(locLabel))
              .child(
                zedIconBtn(c, {
                  id: "diff-refresh",
                  icon: "refresh-cw",
                  tip: t("diff.refreshTip"),
                  size: 30,
                  iconSize: 15,
                  onClick: (_e, c2) => {
                    c2.spawn(async (c3) => {
                      await this.refresh(c3);
                    });
                  },
                })
              )
          )
          .when(this.statusLines.length === 0 && this.lines.length === 0, (el) =>
            el.child(div().px(16).py(16).text_size(UI.fsControl).text_color(c.dim).child(t("diff.clean")))
          )
          .when(this.statusLines.length > 0, (el) =>
            el
              .child(this.sectionHead(c, "files", t("diff.changedFiles"), `${this.statusLines.length}`))
              .child(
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
                        div()
                          .h(26)
                          .px(14)
                          .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                          .flex_none()
                          .flex()
                          .items_center()
                          .text_size(UI.fsSub)
                          .text_color(c.fg)
                          .truncate()
                          .child(l)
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
                            return div()
                              .w_full()
                              .h(lineH)
                              .px(14)
                              .flex()
                              .items_center()
                              .when(Boolean(cf.family), (el) => el.font_family(cf.family))
                              .text_size(cf.size)
                              .text_color(fg)
                              .truncate()
                              .child(item.text);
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
