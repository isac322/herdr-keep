import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import type { VirtualListScrollHandle } from "gpui-base";
import * as gpuiBase from "gpui-base";
import {
  focused,
  spaces,
  panes,
  layout,
  watchFolder,
  home,
  checking,
  machines,
  terminals,
  shared,
  setShared,
} from "herdr";
import type { FolderWatch } from "herdr";
import {
  C,
  I,
  UI,
  createViewScope,
  AsyncLoader,
  flexTruncateText,
  getState,
  getPanelAnim,
  isPanelOpen,
  closeRightPanel,
  findLayoutNode,
  resolveFocusedTab,
  resolveShownTerminalContext,
  parentDir,
  listMachineFiles,
  getMachineHealth,
  formatHostLabel,
  renderHostPill,
  openSettingsDialog,
  isWindowsDriveRoot,
  isWindowVisible,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  trackInputFocus,
  clearFocusedField,
  normalizeKey,
  onInputChange,
  isInputFocused,
  t,
  setUi,
  logicalWindowWidth,
  isSidebarHidden,
  closeLeftSidebar,
  getThreadFileStage,
  openFileInStage,
  openRightPanel,
  pinFileTab,
  fileTabKey,
  basenameOfPath,
  showToast,
  zedVirtualList,
  setQaScopeMeta,
  withFrameSnapshot,
} from "../../src/keep_core.ts";
import {
  DIFF_FOCUS_REQUEST_KEY,
  FILE_LINK_REQUEST_KEY,
  panelRequest,
  readFileLinkRequest,
  splitLinkParentAndName,
} from "../../src/keep_links.ts";
import type { FileLinkRequest } from "../../src/keep_links.ts";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";

const FILES_PAGE_LIMIT = 120;
const DOUBLE_CLICK_MS = 400;
/** Pages Show-in-tree loads past the first while looking for its entry (120 × 10 entries). */
const REVEAL_MAX_PAGES = 10;
/** Hosts older than the virtual-list scroll API lack it; Show in tree then highlights without scrolling. */
const VListScroll = "VirtualListScrollHandle" in gpuiBase ? gpuiBase.VirtualListScrollHandle : null;

/** Header crumb: the folder name, and the path leading to it relative to the workspace root when inside it. */
function folderCrumb(cwd: string | null, root: string | null): { trail: string; name: string } {
  if (!cwd) return { trail: "", name: "" };
  if (cwd === "/" || isWindowsDriveRoot(cwd)) return { trail: "", name: cwd };
  const name = basenameOfPath(cwd) || cwd;
  const base = root ? root.replace(/\/+$/, "") : "";
  if (base && cwd !== root && cwd.startsWith(`${base}/`)) {
    const rel = cwd.slice(base.length + 1);
    const cut = rel.lastIndexOf("/");
    const rootName = basenameOfPath(base) || base;
    return { trail: cut < 0 ? `${rootName}/` : `${rootName}/${rel.slice(0, cut)}/`, name };
  }
  if (base && cwd === root) return { trail: "", name };
  const parent = parentDir(cwd);
  return { trail: parent.endsWith("/") ? parent : `${parent}/`, name };
}

// The daemon reports `/`-separated paths, so only `/` is a separator here; POSIX names may end in `\`.
function childPath(dir: string, name: string): string {
  const base = dir === "/" ? "" : dir.replace(/\/+$/, "");
  return `${base}/${name.replace(/\/$/, "")}`;
}

/**
 * Whether dragging file rows into terminals is safe. The daemon routes machines named `local`
 * or `all` to this computer (#41).
 */
function fileDragSafe(): boolean {
  const aliased = (name: string | null | undefined): boolean => {
    const n = (name || "").trim();
    return n === "local" || n === "all";
  };
  if (machines().some((m) => aliased(m.name))) return false;
  return !terminals().some((tm) => {
    const address = typeof tm.address === "string" ? tm.address : "";
    const slash = address.indexOf("/");
    return slash > 0 && aliased(address.slice(0, slash));
  });
}

function rootKeyFor(machine: string | null, cwd: string | null): string {
  return `${machine ? `@${machine}` : ""}::${cwd || ""}`;
}

export default class KeepFiles extends View {
  _scope!: ViewScope | null;
  _loader!: AsyncLoader;
  _closed!: boolean;
  _queuedDirOverride?: string | null;
  _queuedMachineOverride?: string | null;
  rootKey!: string;
  cwd!: string | null;
  machine!: string | null;
  entries!: string[];
  total!: number;
  hasMore!: boolean;
  partial!: boolean;
  loadError!: string | null;
  loading!: boolean;
  loadingMore!: boolean;
  loadQueued!: boolean;
  _pendingRootKey!: string | null;
  wasVisible!: boolean;
  watchedDir!: string | null;
  watcher!: FolderWatch | null;
  watchGen!: number;
  pendingReload!: boolean;
  reloadTimer!: object | null;
  _navGen!: number;
  _lastLinkId!: string | null;
  filterInput!: InputState | null;
  filterQuery!: string;
  _lastClickEntry!: string | null;
  _lastClickAt!: number;
  /** Holds back the open-file row, which would push the list down between the clicks of a double-click. */
  _holdActiveRow!: boolean;
  _cancelHoldActiveRow!: (() => void) | null;
  /** Entry Show-in-tree landed on; highlighted until the folder changes or another row is clicked. */
  revealName!: string | null;
  listScroll!: VirtualListScrollHandle | null;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._scope = createViewScope(this, cx, { modName: "keep-files" });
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
    this.loading = false;
    this.loadingMore = false;
    this.loadQueued = false;
    this._queuedDirOverride = null;
    this._queuedMachineOverride = undefined;
    this._pendingRootKey = null;
    this.wasVisible = false;
    this.watchedDir = null;
    this.watcher = null;
    this.watchGen = 0;
    this.pendingReload = false;
    this.reloadTimer = null;
    this._navGen = 0;
    this._lastLinkId = null;
    this.filterQuery = "";
    this._lastClickEntry = null;
    this._lastClickAt = 0;
    this._holdActiveRow = false;
    this._cancelHoldActiveRow = null;
    this.revealName = null;
    this.listScroll = VListScroll ? VListScroll.new() : null;

    this.filterInput = trackInputFocus(InputState.new({ placeholder: t("files.filterPlaceholder") }), {
      field: "files-filter",
    });
    onInputChange(this.filterInput, (_e, c2) => {
      this.filterQuery = this.filterInput?.value() || "";
      c2.notify();
    });
  }

  close(): void | Promise<void> {
    this._closed = true;
    this._loader?.cancel();
    const closing = this._scope?.close();
    this._scope = null;
    this.stopWatch();
    this.filterInput?.release();
    clearFocusedField("files-filter");
    this.filterInput = null;
    this.listScroll?.release();
    this.listScroll = null;
    return closing;
  }

  stopWatch(): void {
    this.watchGen++;
    this.watcher?.cancel();
    this.watcher = null;
    this.watchedDir = null;
  }

  leaveFolder(): void {
    this.pendingReload = false;
    this.reloadTimer = null;
    this.revealName = null;
  }

  queueReload(): void {
    if (this.reloadTimer) return;
    const timer = {};
    this.reloadTimer = timer;
    this._scope?.spawn(async (c2, isClosed) => {
      await c2.sleep(250);
      if (this.reloadTimer !== timer || isClosed() || !this.cwd) return;
      this.reloadTimer = null;
      const loc = this.activeLoc();
      const away = rootKeyFor(loc.on, loc.cwd) !== this.rootKey;
      if (away || !isWindowVisible() || this._loader.loading) {
        this.pendingReload = true;
        return;
      }
      this.pendingReload = false;
      await this.loadFiles(this.cwd, c2);
    });
  }

  resumePendingReload(): void {
    if (this.pendingReload && !this._loader.loading && isWindowVisible()) this.queueReload();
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
    this._scope?.spawn(async (_c2, isClosed) => {
      try {
        while (!isClosed() && this.watchGen === gen) {
          const w = watchFolder(dir);
          this.watcher = w;
          const paths = await w;
          if (isClosed() || this.watchGen !== gen || !paths?.length) break;
          if (dir !== this.cwd || this.machine) continue;
          if (isWindowVisible()) this.queueReload();
          else this.pendingReload = true;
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
    const m = tabId ? getState().sessions[tabId] : null;
    const sp =
      spaces().find((x) => x.id === f?.space || (tabId && (x.tabs || []).some((tb) => tb.id === tabId))) ||
      spaces().find((x) => x.active);
    const cwd = shownCtx?.cwd || p?.cwd || m?.snapshot?.cwd || sp?.folder || null;
    const on = shownCtx?.machine ?? sp?.machine ?? m?.machine ?? m?.snapshot?.machine ?? null;
    return { cwd, on };
  }

  async loadFiles(
    dirOverride: string | null = null,
    cx: KeepCx | null = null,
    machineOverride?: string | null
  ): Promise<number | null> {
    if (this._loader.loading) {
      this.loadQueued = true;
      this._queuedDirOverride = dirOverride;
      this._queuedMachineOverride = machineOverride;
      return null;
    }
    const myGen = ++this._navGen;
    const loc = this.activeLoc();
    const newRootKey = rootKeyFor(loc.on, loc.cwd);
    this.rootKey = newRootKey;
    const dir = dirOverride || loc.cwd;
    const on = machineOverride !== undefined ? machineOverride : dirOverride ? this.machine : loc.on;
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
      this.leaveFolder();
      return myGen;
    }
    if ((on ?? null) !== (this.machine ?? null)) this.leaveFolder();
    let committed = false;
    await this._loader.run(
      async (isStale) => {
        const res = await listMachineFiles(dir, on, { offset: 0, limit: FILES_PAGE_LIMIT, exactPath: true });
        if (isStale() || this._closed) return null;
        committed = true;
        const nextCwd = res.cwd || dir;
        if (nextCwd !== this.cwd || (on ?? null) !== (this.machine ?? null)) {
          this.leaveFolder();
        }
        this.machine = on;
        this.cwd = nextCwd;
        this.entries = res.entries || [];
        this.total = Number.isFinite(res.total) ? res.total : this.entries.length;
        this.hasMore = Boolean(res.hasMore);
        this.partial = Boolean(res.partial);
        return res;
      },
      { cx, showLoadingDelayMs: 0 }
    );
    if (this._closed) return null;
    if (cx && this.cwd && this.wasVisible && !this.loadError && this._navGen === myGen) {
      this.ensureWatch(this.cwd, this.machine, cx);
    }
    if (this.loadQueued) {
      this.loadQueued = false;
      const queuedDir = this._queuedDirOverride ?? null;
      const queuedMachine = this._queuedMachineOverride;
      this._queuedDirOverride = null;
      this._queuedMachineOverride = undefined;
      await this.loadFiles(queuedDir, cx, queuedMachine);
    }
    this.resumePendingReload();
    return committed && !this._closed && this._navGen === myGen ? myGen : null;
  }

  private clearFilter(cx: Context): void {
    this.filterInput?.set_value("");
    this.filterQuery = "";
    this.filterInput?.focus();
    cx.notify();
  }

  visibleEntries(): string[] {
    const q = this.filterQuery.trim().toLowerCase();
    return q ? this.entries.filter((e) => e.toLowerCase().includes(q)) : this.entries;
  }

  /** Highlights `name` in the loaded folder and scrolls it into view, paging in entries past the first page. */
  async revealEntry(name: string, cx: KeepCx): Promise<void> {
    const gen = this._navGen;
    const hit = (): boolean => this.entries.includes(name) || this.entries.includes(`${name}/`);
    for (let page = 0; !hit() && this.hasMore && page < REVEAL_MAX_PAGES; page++) {
      await this.loadMore(cx);
      if (this._closed || this._navGen !== gen) return;
    }
    if (this._closed || this._navGen !== gen) return;
    const entry = this.entries.includes(name) ? name : `${name}/`;
    if (!this.entries.includes(entry)) {
      showToast(t("files.revealMissing", { name }));
      return;
    }
    if (!this.visibleEntries().includes(entry)) {
      this.filterInput?.set_value("");
      this.filterQuery = "";
    }
    this.revealName = entry;
    this.listScroll?.scroll_to_item(this.visibleEntries().indexOf(entry), "center");
    cx.notify();
  }

  /** Shows the folder holding `path` and lands on its entry, without opening it in the main view. */
  async revealPath(path: string, machine: string | null, cx: KeepCx): Promise<void> {
    const gen = await this.loadFiles(parentDir(path), cx, machine);
    if (gen === null || this._closed || this._navGen !== gen) return;
    await this.revealEntry(basenameOfPath(path), cx);
  }

  /** Opens Changes narrowed to `path`'s diff. */
  showDiffFor(path: string, machine: string | null, cx: KeepCx): void {
    const { tabId } = resolveFocusedTab(focused(), spaces());
    if (!tabId) return;
    setShared(DIFF_FOCUS_REQUEST_KEY, panelRequest(tabId, path, machine));
    openRightPanel("diff", cx);
  }

  async loadMore(cx: KeepCx | null = null): Promise<void> {
    if (!this.hasMore || !this.cwd) return;
    await this._loader.runAppend(
      async (isStale) => {
        const res = await listMachineFiles(this.cwd, this.machine, {
          offset: this.entries.length,
          limit: FILES_PAGE_LIMIT,
          exactPath: true,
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

  openEntryInMainStage(entry: string, isDouble: boolean, cx: KeepCx): void {
    if (!this.cwd || !entry || entry.endsWith("/")) return;
    const f = focused();
    const { tabId } = resolveFocusedTab(f, spaces());
    if (!tabId) return;
    const fullPath = childPath(this.cwd, entry);
    const machine = this.machine ?? null;
    const openSwitchMode = getState().settings?.fileOpenMode === "split" ? "split_if_terminal" : "file_full";
    if (!getThreadFileStage(tabId).activePath) {
      this._holdActiveRow = true;
      this._cancelHoldActiveRow?.();
      this._cancelHoldActiveRow =
        this._scope?.after(DOUBLE_CLICK_MS, () => {
          this._holdActiveRow = false;
          this._scope?.notify();
        }) ?? null;
    }
    if (isDouble) {
      openFileInStage(tabId, {
        path: fullPath,
        name: entry,
        machine,
        preview: false,
        switchMode: openSwitchMode,
        focusFiles: true,
      });
      pinFileTab(tabId, fullPath, machine);
    } else {
      openFileInStage(tabId, {
        path: fullPath,
        name: entry,
        machine,
        preview: true,
        switchMode: openSwitchMode,
        focusFiles: true,
      });
    }
    const winW = logicalWindowWidth();
    if (winW > 0 && winW < 1080 && !isSidebarHidden() && isPanelOpen("panel")) {
      closeRightPanel(cx);
    }
    cx.notify();
  }

  /** `reveal`: land on the entry in the tree (Changes' Show in Files) instead of opening it in the main view. */
  async openLinkTarget(req: FileLinkRequest, cx: KeepCx): Promise<void> {
    if ((shared(FILE_LINK_REQUEST_KEY) as { id?: string } | null)?.id === req.id) {
      setShared(FILE_LINK_REQUEST_KEY, null);
    }
    setUi({ rightPanelTab: "files" });
    if (req.openedPanel) {
      const winW = logicalWindowWidth();
      if (winW > 0 && winW < 960 && !isSidebarHidden()) closeLeftSidebar(cx);
    }
    const isCurrent = (): boolean => !this._closed && this._lastLinkId === req.id;
    this._loader.cancel();
    this.loadQueued = false;
    this._queuedDirOverride = null;
    this._queuedMachineOverride = undefined;
    this.stopWatch();
    if (req.dir) {
      await this.loadFiles(req.path, cx, req.machine);
      return;
    }
    const { parent, name } = splitLinkParentAndName(req.path);
    const linkGen = await this.loadFiles(parent, cx, req.machine);
    if (linkGen === null || !isCurrent() || this._navGen !== linkGen || !this.cwd || !name) return;
    if (this.entries.includes(`${name}/`)) {
      await this.loadFiles(req.path, cx, req.machine);
      return;
    }
    if (req.reveal) {
      await this.revealEntry(name, cx);
      return;
    }
    const { tabId } = resolveFocusedTab(focused(), spaces());
    if (tabId) {
      const openSwitchMode = getState().settings?.fileOpenMode === "split" ? "split_if_terminal" : "file_full";
      openFileInStage(tabId, {
        path: req.path,
        name,
        machine: req.machine ?? null,
        line: req.line,
        column: req.column,
        preview: false,
        switchMode: openSwitchMode,
        focusFiles: true,
      });
    }
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const lTree = layout() as { root?: unknown } | null;
      const panelActive =
        findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
      const panelVisible = isPanelOpen("panel") && panelActive === "files";

      if (!panelVisible) {
        if (this.wasVisible || this.watcher) {
          this.wasVisible = false;
          this.stopWatch();
        }
        setQaScopeMeta(this._scope, { visible: false, busy: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true, busy: Boolean(this.loading || this.loadingMore) });

      const { cwd, on } = this.activeLoc();
      const k = rootKeyFor(on, cwd);
      const dragSafe = fileDragSafe();
      const rawLink = checking() ? null : shared(FILE_LINK_REQUEST_KEY);
      const linkReq = rawLink ? readFileLinkRequest(rawLink, Date.now()) : null;
      if (linkReq && linkReq.id !== this._lastLinkId) {
        this._lastLinkId = linkReq.id;
        this.wasVisible = true;
        this.rootKey = k;
        this._scope?.spawn(async (c2, isClosed) => {
          if (linkReq.tabId && linkReq.tabId !== resolveFocusedTab(focused(), spaces()).tabId) {
            if ((shared(FILE_LINK_REQUEST_KEY) as { id?: string } | null)?.id === linkReq.id)
              setShared(FILE_LINK_REQUEST_KEY, null);
            this.wasVisible = false;
            if (!isClosed()) c2.notify();
            return;
          }
          await this.openLinkTarget(linkReq, c2);
          if (!isClosed()) c2.notify();
        });
      }
      if ((!this.wasVisible || (k !== this.rootKey && k !== this._pendingRootKey)) && !checking()) {
        this.wasVisible = true;
        this.pendingReload = false;
        this._pendingRootKey = k;
        this._scope?.spawn(async (c2, isClosed) => {
          try {
            await this.loadFiles(null, c2);
          } finally {
            if (this._pendingRootKey === k) this._pendingRootKey = null;
          }
          if (!isClosed()) c2.notify();
        });
      } else if (!checking()) {
        this.resumePendingReload();
      }

      const c = C();
      const effectiveMachine = this.machine ?? on ?? null;
      const mHealth = getMachineHealth(effectiveMachine);
      const panelOut = getPanelAnim() !== "open";

      const { tabId } = resolveFocusedTab(focused(), spaces());
      const stage = tabId ? getThreadFileStage(tabId) : null;
      const openKeys = new Set((stage?.files || []).map((ft) => fileTabKey(ft.path, ft.machine)));
      const activeStageKey = stage?.activePath ? fileTabKey(stage.activePath, stage.activeMachine) : "";
      const activeFile =
        stage?.activePath && (stage.activeMachine ?? null) === (effectiveMachine ?? null)
          ? { path: stage.activePath, machine: stage.activeMachine ?? null }
          : null;

      const q = this.filterQuery.trim().toLowerCase();
      const filteredEntries = this.visibleEntries();
      const displayEntries = !q && this.hasMore ? [...filteredEntries, "__LOAD_MORE__"] : filteredEntries;
      // The workspace root is where the focused thread works; the tree may have walked below it.
      const root = cwd && (on ?? null) === (this.machine ?? null) ? cwd : null;
      const crumb = folderCrumb(this.cwd, root);
      const awayFromRoot = Boolean(root && this.cwd && this.cwd !== root);
      const busy = Boolean(this.loading || this.loadingMore);
      // A folder switch keeps the old rows on screen, dimmed only if it runs long, so quick loads never flicker.
      const listDim = Boolean(this.loading && this.entries.length > 0);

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
                .id("files-head")
                .relative()
                .flex_none()
                .h(40)
                .px(12)
                .bg(c.chrome)
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .id("files-crumb")
                    .flex_1()
                    .min_w(0)
                    .gap(8)
                    .items_center()
                    .when(Boolean(this.cwd), (el) => el.tooltip(this.cwd || ""))
                    .when(Boolean(this.cwd || this.machine), (el) =>
                      el.child(
                        renderHostPill(c, {
                          id: "files-host-pill",
                          machine: this.machine,
                          online: getMachineHealth(this.machine).online,
                          showLocalIcon: true,
                        })
                      )
                    )
                    .child(
                      this.cwd
                        ? h_flex()
                            .flex_1()
                            .min_w(0)
                            .items_center()
                            .when(Boolean(crumb.trail), (el) =>
                              el.child(flexTruncateText(crumb.trail, { size: UI.fsMeta, color: c.dim, flex: false }))
                            )
                            .child(
                              flexTruncateText(crumb.name, {
                                size: UI.fsControl,
                                weight: "medium",
                                color: c.fg,
                                flex: false,
                              })
                            )
                        : flexTruncateText(t("files.noWorkspace"), { size: UI.fsControl, color: c.dim })
                    )
                )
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
                          size: 28,
                          iconSize: 14,
                          onClick: (_e, c2) => {
                            c2.spawn(async (c3) => {
                              await this.loadFiles(parentDir(this.cwd), c3);
                              c3.notify();
                            });
                          },
                        })
                      )
                    )
                    .when(awayFromRoot, (el) =>
                      el.child(
                        zedIconBtn(c, {
                          id: "files-root",
                          icon: "home",
                          tip: t("files.workspaceRoot"),
                          size: 28,
                          iconSize: 14,
                          onClick: (_e, c2) => {
                            c2.spawn(async (c3) => {
                              await this.loadFiles(root, c3, on);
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
                        size: 28,
                        iconSize: 14,
                        onClick: (_e, c2) => {
                          c2.spawn(async (c3) => {
                            await this.loadFiles(this.cwd, c3);
                            c3.notify();
                          });
                        },
                      })
                    )
                )
                .child(
                  div()
                    .id("files-busy")
                    .absolute()
                    .left(0)
                    .right(0)
                    .bottom(0)
                    .h(2)
                    .bg(c.accent)
                    .opacity(busy ? 1 : 0)
                    .transition(
                      "opacity",
                      busy ? { duration: 160, delay: 220, easing: "ease-out" } : { duration: 120, easing: "ease-out" }
                    )
                )
            )
            .when(Boolean(activeFile) && !this._holdActiveRow, (el) => {
              const af = activeFile as { path: string; machine: string | null };
              const afName = basenameOfPath(af.path) || af.path;
              const afDir = folderCrumb(parentDir(af.path), root);
              return el.child(
                h_flex()
                  .id("files-active")
                  .flex_none()
                  .w_full()
                  .min_w(0)
                  .h(32)
                  .px(12)
                  .gap(8)
                  .bg(c.raised)
                  .items_center()
                  .tooltip(af.path)
                  .child(svg(I("files")).w(14).h(14).flex_none().text_color(c.accentText))
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(8)
                      .items_center()
                      .child(flexTruncateText(afName, { size: UI.fsControl, color: c.fg, flex: false }))
                      .child(
                        flexTruncateText(`${afDir.trail}${afDir.name}`, { size: UI.fsMeta, color: c.dim, flex: true })
                      )
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .gap(4)
                      .child(
                        zedIconBtn(c, {
                          id: "files-reveal-active",
                          icon: "folder-open",
                          tip: t("files.revealActive"),
                          size: 24,
                          iconSize: 13,
                          onClick: (_e, c2) => {
                            c2.spawn(async (c3) => {
                              await this.revealPath(af.path, af.machine, c3);
                              c3.notify();
                            });
                          },
                        })
                      )
                      .child(
                        zedIconBtn(c, {
                          id: "files-view-diff",
                          icon: "file-diff",
                          tip: t("files.viewDiff"),
                          size: 24,
                          iconSize: 13,
                          onClick: (_e, c2) => this.showDiffFor(af.path, af.machine, c2),
                        })
                      )
                  )
              );
            })
            .child(
              div()
                .flex_none()
                .px(10)
                .pb(6)
                .child(
                  zedInputBar(c, {
                    id: "files-filter-bar",
                    input: this.filterInput!,
                    cx,
                    h: 28,
                    px: 8,
                    textSize: UI.fsSub,
                    quiet: true,
                    hoverBg: c.hover,
                    focused: isInputFocused(this.filterInput!, cx),
                    onKeyDown: (ev, c2) => {
                      const key = normalizeKey(ev);
                      if (this.filterQuery && key.unmodified && key.key === "escape") {
                        c2.stop_propagation();
                        this.clearFilter(c2);
                      }
                    },
                    placeholderIcon: "search",
                    trailing: this.filterQuery
                      ? zedIconBtn(c, {
                          id: "files-filter-clear",
                          icon: "x",
                          tip: t("browser.clearFilterTip"),
                          size: 24,
                          iconSize: 12,
                          quiet: true,
                          onClick: (_e, c2) => this.clearFilter(c2),
                        })
                      : null,
                  })
                )
            )
            .when(Boolean(effectiveMachine && mHealth.known && !mHealth.online), (el) =>
              el.child(
                h_flex()
                  .id("files-offline-notice")
                  .flex_none()
                  .w_full()
                  .px(14)
                  .py(10)
                  .gap(8)
                  .bg(c.blockedSurface)
                  .items_center()
                  .justify_between()
                  .child(
                    flexTruncateText(t("files.offlineNotice", { host: formatHostLabel(effectiveMachine) }), {
                      size: UI.fsControl,
                      color: c.blocked,
                    })
                  )
                  .child(
                    zedBtn(c, {
                      id: "files-open-machines",
                      label: t("projectHome.openMachines"),
                      size: "xs",
                      onClick: () => openSettingsDialog({ tab: "machines" }),
                    })
                  )
              )
            )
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
                      onClick: (_e, _c2) =>
                        this._scope?.spawn(async (c3) => {
                          await (this.entries.length > 0 && this.hasMore
                            ? this.loadMore(c3)
                            : this.loadFiles(this.cwd, c3));
                        }),
                    })
                  )
              )
            )
            .child(
              div()
                .id("files-list-wrap")
                .relative()
                .flex_1()
                .min_h(0)
                .w_full()
                .opacity(listDim ? 0.55 : 1)
                .transition(
                  "opacity",
                  listDim ? { duration: 160, delay: 220, easing: "ease-out" } : { duration: 120, easing: "ease-out" }
                )
                .when(!this.loadError && displayEntries.length === 0, (el) =>
                  el.child(
                    div()
                      .p(16)
                      .text_size(UI.fsControl)
                      .text_color(c.dim)
                      .child(
                        this.loading
                          ? t("files.loadingFiles")
                          : !this.cwd
                            ? t("files.noWorkspace")
                            : q && this.entries.length
                              ? t(this.hasMore ? "files.noLoadedMatches" : "files.noMatches")
                              : t("files.emptyFolder")
                      )
                  )
                )
                .when(displayEntries.length > 0, (el) =>
                  el.child(
                    (() => {
                      const onItemClick = (entry: string, c2: KeepCx | Context | null | undefined) => {
                        if (!entry || !c2) return;
                        if (entry === "__LOAD_MORE__") {
                          c2.spawn?.(async (c3: AsyncContext) => this.loadMore(c3));
                          return;
                        }
                        this.revealName = null;
                        if (entry.endsWith("/")) {
                          const sub = childPath(this.cwd || "/", entry);
                          c2.spawn?.(async (c3: AsyncContext) => {
                            await this.loadFiles(sub, c3);
                            c3.notify();
                          });
                        } else {
                          const now = Date.now();
                          const isDouble = this._lastClickEntry === entry && now - this._lastClickAt < DOUBLE_CLICK_MS;
                          this._lastClickEntry = entry;
                          this._lastClickAt = now;
                          this.openEntryInMainStage(entry, isDouble, c2 as KeepCx);
                        }
                      };
                      return zedVirtualList({
                        id: "keep-files-list",
                        itemCount: displayEntries.length,
                        rowHeight: 36,
                        keyFn: (i) => displayEntries[i] || String(i),
                        items: displayEntries.map((e) => ({ key: e, id: e, label: e })),
                        selectedKey: this.revealName,
                        scrollHandle: this.listScroll,
                        scrollbar: true,
                        onSelect: (v, c2) => onItemClick(String(v ?? ""), c2),
                        renderRange: (range) =>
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
                                    .child(
                                      this.loadingMore ? t("files.loadingMoreEntries") : t("files.loadMoreEntries")
                                    )
                                );
                            }
                            const isDir = entry.endsWith("/");
                            const fullPath = !isDir && this.cwd ? childPath(this.cwd, entry) : "";
                            const fk = fullPath ? fileTabKey(fullPath, this.machine) : "";
                            const isActiveInStage = Boolean(fk && fk === activeStageKey);
                            const isOpenInStage = Boolean(fk && openKeys.has(fk));
                            const isRevealed = entry === this.revealName;
                            const isSelected = isActiveInStage || isRevealed;
                            const rowId = `files-row-${this.machine || ""}:${this.cwd}/${entry}`;
                            return h_flex()
                              .id(rowId)
                              .when(dragSafe, (el2) =>
                                el2.drag_paths([childPath(this.cwd || "/", entry)], { on: this.machine })
                              )
                              .w_full()
                              .h(36)
                              .pr(12)
                              .gap(9)
                              .items_center()
                              .bg(isSelected ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000")
                              .cursor_pointer()
                              .when(!isDir, (el2) => el2.tooltip(t("files.openInStage")))
                              .hover((sh) => sh.bg(isSelected ? c.selected : c.hover))
                              .child(
                                // The rail stays mounted and fades, so moving the selection never pops.
                                div()
                                  .id(`${rowId}-rail`)
                                  .w(3)
                                  .h_full()
                                  .flex_none()
                                  .mr(2)
                                  .bg(isSelected ? c.selRail : c.borderStrong)
                                  .opacity(isSelected || isOpenInStage ? 1 : 0)
                                  .transition("opacity", { duration: 150, easing: "ease-out" })
                              )
                              .child(
                                svg(I(isDir ? "folder" : "files"))
                                  .w(15)
                                  .h(15)
                                  .flex_none()
                                  .text_color(isDir ? c.accentText : isSelected ? c.fg : c.muted)
                              )
                              .child(
                                flexTruncateText(entry, {
                                  size: UI.fsControl,
                                  color: isSelected ? c.fg : c.muted,
                                })
                              )
                              .when(isOpenInStage && !isActiveInStage, (el2) =>
                                el2.child(div().w(5).h(5).flex_none().rounded_full().bg(c.accentText))
                              );
                          }),
                      });
                    })()
                  )
                )
            )
            .when(this.hasMore && !q, (el) =>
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
        );
    }, this._scope);
  }
}
