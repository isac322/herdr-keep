import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, Editor, EditorState } from "gpui-base";
import {
  focused,
  spaces,
  panes,
  layout,
  watchFolder,
  home,
  checking,
  readTextFile,
  theme,
  settings as hostSettings,
} from "herdr";
import type { FolderWatch } from "herdr";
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
  parentDir,
  listMachineFiles,
  readMachineFile,
  isWindowsDriveRoot,
  zedIconBtn,
  zedBtn,
  zedColHead,
  t,
} from "../../src/keep_core.ts";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";

const LANG: Record<string, string> = {
  ts: "js",
  tsx: "js",
  mts: "js",
  cts: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  toml: "yaml",
  jsonc: "json",
  svelte: "html",
  vue: "html",
};
const FILES_PAGE_LIMIT = 120;

export default class KeepFiles extends View {
  _scope!: ViewScope | null;
  _loader!: AsyncLoader;
  _closed!: boolean;
  _queuedDirOverride?: string | null;
  rootKey!: string;
  cwd!: string | null;
  machine!: string | null;
  entries!: string[];
  total!: number;
  hasMore!: boolean;
  partial!: boolean;
  loadError!: string | null;
  selectedFile!: string | null;
  fileError!: string | null;
  fileTruncated!: boolean;
  editorState!: EditorState | null;
  loading!: boolean;
  loadingMore!: boolean;
  loadQueued!: boolean;
  _pendingRootKey!: string | null;
  wasVisible!: boolean;
  watchedDir!: string | null;
  watcher!: FolderWatch | null;
  watchGen!: number;
  previewGen!: number;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx);
    this._loader = new AsyncLoader({
      view: this,
      fields: { loading: "loading", loadingMore: "loadingMore", showLoading: undefined, error: "loadError" },
    });
    this.rootKey = "";
    this.cwd = null;
    this.machine = null;
    this.entries = [];
    this.total = 0;
    this.hasMore = false;
    this.partial = false;
    this.loadError = null;
    this.selectedFile = null;
    this.fileError = null;
    this.fileTruncated = false;
    this.editorState = null;
    this.loading = false;
    this.loadingMore = false;
    this.loadQueued = false;
    this._queuedDirOverride = null;
    this._pendingRootKey = null;
    this.wasVisible = false;
    this.watchedDir = null;
    this.watcher = null;
    this.watchGen = 0;
    this.previewGen = 0;
  }

  close(): void {
    this._loader?.cancel();
    this._scope?.close();
    this._scope = null;
    this.stopWatch();
    this.releasePreview();
  }

  releasePreview(): void {
    this.previewGen++;
    this.editorState?.release();
    this.editorState = null;
    this.fileError = null;
    this.fileTruncated = false;
  }

  stopWatch(): void {
    this.watchGen++;
    this.watcher?.cancel();
    this.watcher = null;
    this.watchedDir = null;
  }

  ensureWatch(dir: string, on: string | null, _cx: KeepCx): void {
    const localHome = home();
    if (checking() || on || !dir || dir === localHome || dir === "/") {
      this.stopWatch();
      return;
    }
    if (this.watchedDir === dir && this.watcher) return;
    this.stopWatch();
    this.watchedDir = dir;
    const gen = ++this.watchGen;
    this._scope?.spawn(async (c2, isClosed) => {
      try {
        while (!isClosed() && this.watchGen === gen) {
          const w = watchFolder(dir);
          this.watcher = w;
          const paths = await w;
          if (isClosed() || this.watchGen !== gen || !paths?.length) break;
          await c2.sleep(250);
          if (isClosed() || this.watchGen !== gen) break;
          await this.loadFiles(this.cwd, c2);
          if (!isClosed() && this.watchGen === gen) c2.notify();
        }
      } catch {
        if (!isClosed() && this.watchGen === gen) this.stopWatch();
      }
    });
  }

  activeLoc(): { cwd: string | null; on: string | null } {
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
    return { cwd, on };
  }

  async loadFiles(dirOverride: string | null = null, cx: KeepCx | null = null): Promise<void> {
    if (this._loader.loading) {
      this.loadQueued = true;
      this._queuedDirOverride = dirOverride;
      return;
    }
    const loc = this.activeLoc();
    const newRootKey = `${loc.on || "local"}::${loc.cwd || ""}`;
    if (!dirOverride && this.rootKey !== newRootKey) {
      this.selectedFile = null;
      this.releasePreview();
    }
    this.rootKey = newRootKey;
    const dir = dirOverride || loc.cwd;
    const on = loc.on;
    if (!dir) {
      this._loader.cancel();
      this.cwd = null;
      this.machine = on;
      this.entries = [];
      this.total = 0;
      this.hasMore = false;
      this.partial = false;
      this.loadError = null;
      this.stopWatch();
      return;
    }
    this.machine = on;
    await this._loader.run(
      async (isStale) => {
        const res = await listMachineFiles(dir, on, { offset: 0, limit: FILES_PAGE_LIMIT });
        if (isStale() || this._closed) return null;
        this.cwd = res.cwd || dir;
        this.entries = res.entries || [];
        this.total = Number.isFinite(res.total) ? res.total : this.entries.length;
        this.hasMore = Boolean(res.hasMore);
        this.partial = Boolean(res.partial);
        return res;
      },
      { cx, showLoadingDelayMs: 0 }
    );
    if (this._closed) return;
    if (cx && this.cwd && this.wasVisible && !this.loadError) {
      this.ensureWatch(this.cwd, this.machine, cx);
    }
    if (this.loadQueued) {
      this.loadQueued = false;
      const queuedDir = this._queuedDirOverride ?? null;
      this._queuedDirOverride = null;
      await this.loadFiles(queuedDir, cx);
    }
  }

  async loadMore(cx: KeepCx | null = null): Promise<void> {
    if (!this.hasMore || !this.cwd) return;
    await this._loader.runAppend(
      async (isStale) => {
        const res = await listMachineFiles(this.cwd, this.machine, {
          offset: this.entries.length,
          limit: FILES_PAGE_LIMIT,
        });
        if (isStale() || this._closed) return null;
        if (!res.error && Array.isArray(res.entries) && res.entries.length > 0) {
          const seen = new Set(this.entries);
          const merged = [...this.entries];
          for (const e of res.entries) {
            if (!seen.has(e)) {
              seen.add(e);
              merged.push(e);
            }
          }
          this.entries = merged;
          this.total = Number.isFinite(res.total) ? Math.max(this.total, res.total) : merged.length;
          this.hasMore = Boolean(res.hasMore);
          this.partial = Boolean(res.partial);
        } else if (!res.error) {
          this.hasMore = false;
        }
        return res;
      },
      { cx }
    );
  }

  async openPreview(name: string, cx: KeepCx): Promise<void> {
    if (!this.cwd || !name || name.endsWith("/")) return;
    const reqCwd = this.cwd;
    const reqMachine = this.machine;
    const base = reqCwd === "/" ? "" : reqCwd.replace(/[\\/]+$/, "");
    const full = `${base}/${name}`;
    this.selectedFile = name;
    this.releasePreview();
    const reqGen = this.previewGen;
    const isStalePreview = (): boolean =>
      this._closed ||
      this.previewGen !== reqGen ||
      this.selectedFile !== name ||
      this.cwd !== reqCwd ||
      this.machine !== reqMachine;
    cx.notify();

    let raw: string | null = null;
    let isBinary = false;
    let daemonErr: string | null = null;
    const daemonRes = await readMachineFile(full, reqMachine).catch(() => null);
    if (isStalePreview()) return;
    if (daemonRes && daemonRes.ok) {
      isBinary = Boolean(daemonRes.binary);
      this.fileTruncated = isBinary ? false : Boolean(daemonRes.truncated);
      raw = isBinary ? "" : typeof daemonRes.text === "string" ? daemonRes.text : null;
    } else {
      this.fileTruncated = false;
      daemonErr = daemonRes?.error || null;
      raw = await readTextFile(full, reqMachine ? { on: reqMachine } : undefined).catch(() => null);
      if (isStalePreview()) return;
      if (raw !== null && raw.includes("\0")) isBinary = true;
    }

    if (isBinary) {
      this.fileTruncated = false;
      this.fileError = t("files.binaryError");
      cx.notify();
      return;
    }
    if (raw === null) {
      this.fileError = daemonErr || t("files.readError");
      cx.notify();
      return;
    }
    const th = theme() || {};
    const ext = name.includes(".") ? (name.split(".").pop() || "txt").toLowerCase() : "txt";
    const clipped = raw.length > 400000;
    if (clipped) this.fileTruncated = true;
    const value = clipped ? raw.slice(0, 400000) : raw;
    const rawHsFont = hostSettings()?.font_family;
    const hsFont = typeof rawHsFont === "string" ? rawHsFont : "";
    this.editorState?.release();
    this.editorState = EditorState.new({
      language: LANG[ext] ?? ext,
      readonly: true,
      value,
      ...(hsFont ? { font_family: hsFont } : {}),
      syntax: {
        keyword: th.ansi5,
        string: th.ansi2,
        comment: th.dim,
        function: th.ansi4,
        type: th.ansi3,
        number: th.ansi1,
        constant: th.ansi6,
      },
    });
    cx.notify();
  }

  render(cx: Context): Element {
    const lTree = layout() as { root?: unknown } | null;
    const panelActive =
      findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
    const panelVisible = isPanelOpen("panel") && panelActive === "files";

    if (!panelVisible) {
      if (this.wasVisible || this.watcher) {
        this.wasVisible = false;
        this.stopWatch();
      }
      return div();
    }

    const { cwd, on } = this.activeLoc();
    const k = `${on || "local"}::${cwd || ""}`;
    if ((!this.wasVisible || (k !== this.rootKey && k !== this._pendingRootKey)) && !checking()) {
      this.wasVisible = true;
      this._pendingRootKey = k;
      this._scope?.spawn(async (c2, isClosed) => {
        try {
          await this.loadFiles(null, c2);
        } finally {
          if (this._pendingRootKey === k) this._pendingRootKey = null;
        }
        if (!isClosed()) c2.notify();
      });
    }

    const c = C();
    const hs = (typeof hostSettings === "function" ? hostSettings() : null) as { font_family?: string } | null;
    const cf = hostCodeFont();
    const headerTitle = this.cwd
      ? this.machine
        ? `${this.machine}:${this.cwd}`
        : `${this.cwd}`
      : t("files.noWorkspace");
    const panelOut = getPanelAnim() !== "open";
    const hasPreview = Boolean(this.selectedFile);
    const displayEntries = this.hasMore ? [...this.entries, "__LOAD_MORE__"] : this.entries;

    return div()
      .size_full()
      .bg(c.chrome)
      .overflow_hidden()
      .child(
        v_flex()
          .id("panel-files-anim")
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
              .child(flexTruncateText(headerTitle, { size: UI.fsSub, color: c.dim }))
              .child(
                h_flex()
                  .flex_none()
                  .gap(4)
                  .when(Boolean(this.cwd && this.cwd !== "/" && !isWindowsDriveRoot(this.cwd)), (el) =>
                    el.child(
                      zedIconBtn(c, {
                        id: "files-up",
                        icon: "arrow-up",
                        tip: t("files.parentFolder"),
                        size: 30,
                        iconSize: 15,
                        onClick: (_e, c2) => {
                          c2.spawn(async (c3) => {
                            await this.loadFiles(parentDir(this.cwd), c3);
                            c3.notify();
                          });
                        },
                      })
                    )
                  )
                  .child(
                    zedIconBtn(c, {
                      id: "files-refresh",
                      icon: "refresh-cw",
                      tip: t("common.refresh"),
                      size: 30,
                      iconSize: 15,
                      onClick: (_e, c2) => {
                        c2.spawn(async (c3) => {
                          await this.loadFiles(this.cwd, c3);
                          c3.notify();
                        });
                      },
                    })
                  )
              )
          )
          // Error banner sits above virtual-list flex container so list & scrollbar keep their own bounds
          .when(Boolean(this.loadError), (el) =>
            el.child(
              h_flex()
                .flex_none()
                .w_full()
                .px(14)
                .py(10)
                .gap(8)
                .bg(c.errorSurface)
                .items_center()
                .justify_between()
                .child(flexTruncateText(this.loadError, { size: UI.fsControl, color: c.error }))
                .child(
                  zedBtn(c, {
                    id: "files-retry",
                    label: t("common.refresh"),
                    size: "xs",
                    onClick: (_e, c2) =>
                      this._scope?.spawn((c3) =>
                        this.entries.length > 0 && this.hasMore ? this.loadMore(c3) : this.loadFiles(this.cwd, c3)
                      ),
                  })
                )
            )
          )
          // Virtualized paginated file & folder list
          .child(
            div()
              .relative()
              .flex_1()
              .min_h(0)
              .w_full()
              .when(!this.loadError && this.entries.length === 0, (el) =>
                el.child(
                  div()
                    .p(16)
                    .text_size(UI.fsControl)
                    .text_color(c.dim)
                    .child(
                      this.loading
                        ? t("files.loadingFiles")
                        : this.cwd
                          ? t("files.emptyFolder")
                          : t("files.noWorkspace")
                    )
                )
              )
              .when(this.entries.length > 0, (el) =>
                el
                  .child(
                    v_virtual_list(
                      "keep-files-list",
                      displayEntries.length,
                      36,
                      (i) => displayEntries[i] || String(i),
                      (range) =>
                        displayEntries.slice(range.start, range.end).map((entry, offset) => {
                          const idx = range.start + offset;
                          if (entry === "__LOAD_MORE__") {
                            return h_flex()
                              .w_full()
                              .h(36)
                              .px(14)
                              .bg(c.raised)
                              .items_center()
                              .justify_center()
                              .cursor_pointer()
                              .hover((sh) => sh.bg(c.hover))
                              .child(
                                div()
                                  .text_size(UI.fsSub)
                                  .font_medium()
                                  .text_color(c.accentText)
                                  .child(this.loadingMore ? t("files.loadingMoreEntries") : t("files.loadMoreEntries"))
                              );
                          }
                          const isDir = entry.endsWith("/");
                          const sel = this.selectedFile === entry;
                          return h_flex()
                            .w_full()
                            .h(36)
                            .pr(12)
                            .gap(9)
                            .items_center()
                            .bg(sel ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000")
                            .cursor_pointer()
                            .hover((sh) => sh.bg(sel ? c.selected : c.hover))
                            .child(
                              div()
                                .w(3)
                                .h_full()
                                .flex_none()
                                .mr(2)
                                .bg(sel ? c.selRail : "#00000000")
                            )
                            .child(
                              svg(I(isDir ? "folder" : "files"))
                                .w(15)
                                .h(15)
                                .flex_none()
                                .text_color(isDir ? c.accentText : sel ? c.fg : c.muted)
                            )
                            .child(flexTruncateText(entry, { size: UI.fsControl, color: sel ? c.fg : c.muted }));
                        })
                    )
                      .size_full()
                      .on_item_click((entry, c2) => {
                        if (!entry) return;
                        if (entry === "__LOAD_MORE__") {
                          c2.spawn(async (c3) => this.loadMore(c3));
                        } else if (entry.endsWith("/")) {
                          const base = this.cwd === "/" ? "" : this.cwd;
                          const sub = `${base}/${entry.slice(0, -1)}`;
                          c2.spawn(async (c3) => {
                            await this.loadFiles(sub, c3);
                            c3.notify();
                          });
                        } else {
                          c2.spawn(async (c3) => this.openPreview(entry, c3));
                        }
                      })
                  )
                  .child(Scrollbar.vertical("keep-files-list").viewport_from_layout().absolute().inset_0())
              )
          )
          .when(this.hasMore, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .h(36)
                .px(14)
                .bg(c.raised)
                .items_center()
                .justify_between()
                .child(
                  div()
                    .text_size(UI.fsSub)
                    .text_color(c.dim)
                    .child(
                      t("files.showingOf", {
                        shown: this.entries.length,
                        total: this.partial ? `${this.total}+` : this.total,
                      })
                    )
                )
                .child(
                  zedBtn(c, {
                    id: "files-load-more",
                    label: this.loadingMore ? t("common.loading") : t("files.loadMore"),
                    size: "xs",
                    disabled: this.loadingMore,
                    onClick: (_e, c2) => c2.spawn(async (c3) => this.loadMore(c3)),
                  })
                )
            )
          )
          // Always-mounted bottom preview drawer with native GPU Editor
          .child(
            v_flex()
              .id("files-preview-drawer")
              .w_full()
              .h(hasPreview ? 260 : 0)
              .opacity(hasPreview ? 1 : 0)
              .overflow_hidden()
              .flex_none()
              .spring("height", { response: 220, damping: 0.92 })
              .transition("opacity", { duration: 150, easing: "ease-out" })
              .child(
                h_flex()
                  .w_full()
                  .h(34)
                  .px(14)
                  .bg(c.raised)
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .child(
                    flexTruncateText(
                      this.fileTruncated
                        ? `${this.selectedFile || t("common.preview")} (${t("files.truncatedSuffix")})`
                        : this.selectedFile || t("common.preview"),
                      {
                        childEl: div()
                          .when(Boolean(hs?.font_family), (el) =>
                            hs?.font_family ? el.font_family(hs.font_family) : el
                          )
                          .text_size(UI.fsSub)
                          .font_semibold()
                          .text_color(this.fileTruncated ? c.blocked : c.fg)
                          .truncate()
                          .child(
                            this.fileTruncated
                              ? `${this.selectedFile || t("common.preview")} (${t("files.truncatedSuffix")})`
                              : this.selectedFile || t("common.preview")
                          ),
                      }
                    )
                  )
                  .child(
                    zedIconBtn(c, {
                      id: "files-preview-close",
                      icon: "x",
                      tip: t("files.closePreview"),
                      size: 26,
                      iconSize: 13,
                      onClick: (_e, c2) => {
                        this.selectedFile = null;
                        this.releasePreview();
                        c2.notify();
                      },
                    })
                  )
              )
              .when(hasPreview, (el) =>
                el.child(
                  v_flex()
                    .flex_1()
                    .min_h(0)
                    .w_full()
                    .bg(c.codeBg)
                    .child(
                      this.editorState
                        ? Editor.new(this.editorState)
                            .when(Boolean(cf.family), (el) => (cf.family ? el.font_family(cf.family) : el))
                            .text_size(cf.size)
                            .flex_1()
                            .min_h(0)
                        : div()
                            .p(14)
                            .text_size(UI.fsSub)
                            .text_color(c.dim)
                            .child(this.fileError || t("files.loadingFile"))
                    )
                )
              )
          )
      );
  }
}
