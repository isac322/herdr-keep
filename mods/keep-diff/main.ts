import { View, div } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  focused,
  spaces,
  panes,
  terminals,
  agents,
  layout,
  watchFolder,
  home,
  checking,
  shared,
  setShared,
} from "herdr";
import type { FolderWatch, PaneInfo } from "herdr";
import {
  C,
  UI,
  hostCodeFont,
  hostZoom,
  createViewScope,
  AsyncLoader,
  flexTruncateText,
  getState,
  getPanelAnim,
  isPanelOpen,
  findLayoutNode,
  resolveShownTerminalContext,
  resolveFocusedTab,
  openFileInStage,
  openRightPanel,
  closeRightPanel,
  logicalWindowWidth,
  isSidebarHidden,
  basenameOfPath,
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
  zedEmpty,
  zedSectionHead,
  zedDisclosureBody,
  zedScrollRegion,
  zedVirtualList,
  zedListRow,
  zedParentScope,
  setQaScopeMeta,
  withFrameSnapshot,
  measureHeight,
  measuredHeight,
} from "../../src/keep_core.ts";
import {
  DIFF_FOCUS_REQUEST_KEY,
  FILE_LINK_REQUEST_KEY,
  panelRequest,
  readFileLinkRequest,
} from "../../src/keep_links.ts";
import type { KeepCx, ThemePalette, ViewScope } from "../../src/keep_types.ts";

interface DiffLineItem {
  kind: string;
  text: string;
}

/** One drawn row of the patch. */
interface PatchRow {
  key: string;
  label: string;
  /** "d" file row, "h" file header detail (mode, rename, binary), otherwise the diff line's kind. */
  kind: string;
  /** Status letter of a file row. */
  code: string;
}

interface Patch {
  src: DiffLineItem[];
  rows: PatchRow[];
  /** Length of the longest row, in code-font cells. */
  cells: number;
}

/** Characters in the hidden sample that measures one cell of the code font. */
const CELL_SAMPLE = "0".repeat(40);

/** One `git status --short` row, resolved to an absolute path. */
interface ChangedFile {
  code: string;
  /** As git printed it: relative to the panel's folder. */
  rel: string;
  path: string;
  dir: boolean;
  deleted: boolean;
}

/** Joins a `/`-separated base and relative path, folding `.` and `..` (git status prints `../x` outside the folder). */
function joinPath(base: string, rel: string): string {
  const out: string[] = [];
  if (/^[A-Za-z]:[\\/]/.test(base) || base.startsWith("\\\\")) base = base.replace(/\\/g, "/");
  for (const part of `${base.replace(/\/+$/, "")}/${rel}`.split("/")) {
    if (part === "." || (part === "" && out.length > 0)) continue;
    if (part === "..") {
      if (out.length > 1) out.pop();
      continue;
    }
    out.push(part);
  }
  return (base.startsWith("//") ? "/" : "") + (out.join("/") || "/");
}

/** Git quotes paths with special characters; undo the escapes that matter for a path. */
function unquoteGitPath(p: string): string {
  if (p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  const escapes: Record<string, string> = { t: "\t", n: "\n", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return p.slice(1, -1).replace(/\\(["\\tnrabfv])/g, (_, ch) => escapes[ch] ?? ch);
}

function parseStatusLine(line: string, cwd: string): ChangedFile | null {
  if (line.length < 4) return null;
  const code = line.slice(0, 2);
  let rest = line.slice(3);
  const arrow = rest.indexOf(" -> ");
  if (arrow >= 0 && /[RC]/.test(code)) rest = rest.slice(arrow + 4);
  const rel = unquoteGitPath(rest);
  if (!rel) return null;
  const dir = rel.endsWith("/");
  return { code, rel, path: joinPath(cwd, dir ? rel.slice(0, -1) : rel), dir, deleted: code.includes("D") };
}

/** The post-image path of a `diff --git a/x b/x` header, relative to the repo root. */
function diffHeaderPath(text: string): string | null {
  if (!text.startsWith("diff --git ")) return null;
  const rest = text.slice("diff --git ".length);
  if (rest.endsWith('"')) {
    const q = rest.lastIndexOf(' "b/');
    return q >= 0 ? unquoteGitPath(rest.slice(q + 1)).slice(2) : null;
  }
  // Same path on both sides (no rename): split in the middle, which survives spaces in the name.
  if (rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2;
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return b.slice(2);
  }
  const idx = rest.lastIndexOf(" b/");
  return idx >= 0 ? rest.slice(idx + 3) : null;
}

/** The patch as it is drawn: one row per file in place of git's `diff`, `index`, `---` and `+++` lines. */
function buildPatch(src: DiffLineItem[]): Patch {
  const rows: PatchRow[] = [];
  let cells = 0;
  // Set between a file's `diff` line and its first hunk. Past it, `--- x` is a removed `-- x`.
  let file: PatchRow | null = null;
  for (const line of src) {
    let label = line.text;
    let kind = line.kind;
    if (kind === "d") {
      label = diffHeaderPath(label) ?? label;
    } else if (kind === "@") {
      file = null;
    } else if (kind === " ") {
      if (file) {
        if (/^(index |--- |\+\+\+ )/.test(label)) continue;
        if (label.startsWith("new file mode ")) file.code = "A";
        else if (label.startsWith("deleted file mode ")) file.code = "D";
        else if (label.startsWith("rename to ")) file.code = "R";
        kind = "h";
      } else if (label[0] === "+" || label[0] === "-") {
        kind = label[0];
      }
    }
    if (label.includes("\t")) label = label.replace(/\t/g, "    ");
    const row = { key: String(rows.length), label, kind, code: "M" };
    if (kind === "d") file = row;
    rows.push(row);
    // CJK glyphs take two cells; only a row that could be the longest is worth scanning for them.
    if (label.length * 2 > cells) {
      cells = Math.max(cells, label.length + (label.match(/[\u1100-\uffff]/g)?.length ?? 0));
    }
  }
  return { src, rows, cells };
}

function statusColor(c: ThemePalette, code: string): Color {
  if (code.includes("D")) return c.error;
  if (code.includes("A") || code === "??") return c.done;
  if (code.includes("U")) return c.blocked;
  return c.working;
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
  repoRoot!: string | null;
  private repoPrefix?: string;
  /** Absolute path whose diff the panel is narrowed to; cleared with the location. */
  focusPath!: string | null;
  _lastFocusReqId!: string | null;
  /** Per-file slices of `lines`, rebuilt when a load replaces them. */
  _fileLines!: Map<string, DiffLineItem[]> | null;
  _fileLinesOf!: DiffLineItem[] | null;
  /** The drawn patch, rebuilt when its source lines change. */
  _patch!: Patch | null;
  /** Width of one code-font cell in authored px; 0 until the first layout. */
  _cellW!: number;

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
    this.repoRoot = null;
    this.focusPath = null;
    this._lastFocusReqId = null;
    this._fileLines = null;
    this._fileLinesOf = null;
    this._patch = null;
    this._cellW = 0;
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
    this.repoRoot = null;
    this.repoPrefix = undefined;
    this._fileLines = this._fileLinesOf = null;
  }

  /** The focused file's diff lines; empty when git printed none for it (untracked, binary, or no change). */
  fileLines(path: string): DiffLineItem[] {
    if (this._fileLinesOf !== this.lines || !this._fileLines) {
      const map = new Map<string, DiffLineItem[]>();
      let cur: DiffLineItem[] | null = null;
      for (const l of this.lines) {
        if (l.kind === "d") {
          const rel = this.repoRoot ? diffHeaderPath(l.text) : null;
          const abs = rel && this.repoRoot ? joinPath(this.repoRoot, rel) : null;
          cur = abs ? map.get(abs) || [] : null;
          if (abs && cur && rel) {
            map.set(abs, cur);
            // Git resolves symlinks for --show-toplevel. The file browser and terminal
            // retain the user's spelling, so index this hunk under that path as well.
            if (this.repoPrefix !== undefined && this.cwd) {
              const local = rel.startsWith(this.repoPrefix)
                ? rel.slice(this.repoPrefix.length)
                : "../".repeat(this.repoPrefix.split("/").length - 1) + rel;
              const alias = joinPath(this.cwd, local);
              if (alias !== abs) map.set(alias, cur);
            }
          }
        }
        cur?.push(l);
      }
      this._fileLines = map;
      this._fileLinesOf = this.lines;
    }
    return this._fileLines.get(path) || [];
  }

  openChangedFile(f: ChangedFile, cx: KeepCx): void {
    const { tabId } = resolveFocusedTab(focused(), spaces());
    if (!tabId || f.dir || f.deleted) return;
    openFileInStage(tabId, {
      path: f.path,
      name: basenameOfPath(f.path),
      machine: this.machine ?? null,
      preview: true,
      switchMode: getState().settings?.fileOpenMode === "split" ? "split_if_terminal" : "file_full",
      focusFiles: true,
    });
    // Same narrow-window rule as opening from Files: give the main view the room.
    const winW = logicalWindowWidth();
    if (winW > 0 && winW < 1080 && !isSidebarHidden() && isPanelOpen("panel")) closeRightPanel(cx);
    cx.notify();
  }

  /** Switches to Files on the folder holding `f`, landing on its row without opening it. */
  showInFiles(f: ChangedFile, cx: KeepCx): void {
    const { tabId } = resolveFocusedTab(focused(), spaces());
    if (!tabId) return;
    setShared(FILE_LINK_REQUEST_KEY, panelRequest(tabId, f.path, this.machine, f.dir));
    openRightPanel("files", cx);
  }

  setFocus(path: string | null, cx: KeepCx | Context | null | undefined): void {
    this.focusPath = path;
    if (path) this.collapsed.diff = false;
    cx?.notify?.();
  }

  syncTargetLocation(dir: string | null, on: string | null): boolean {
    const nextKey = this.diffLocKey(dir, on);
    const prevKey = this.diffLocKey(this.cwd, this.machine);
    if (nextKey === prevKey && (this.machine ?? null) === (on ?? null)) return false;
    this._loader.cancel();
    this.cwd = dir || null;
    this.machine = on ?? null;
    // A file from another workspace or machine must not stay focused here.
    this.focusPath = null;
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
        this.repoRoot = repoRoot;
        this.repoPrefix = diffRes?.repoPrefix;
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

  sectionHead(c: ThemePalette, key: "files" | "diff", label: string, count: string | number): Element {
    return zedSectionHead(c, {
      id: `diff-hdr-${key}`,
      label,
      count,
      expanded: !this.collapsed[key],
      onToggle: (c2) => {
        this.collapsed[key] = !this.collapsed[key];
        c2?.notify?.();
      },
    });
  }

  /** Rows of `src` as drawn, kept between renders of the same lines. */
  patchOf(src: DiffLineItem[]): Patch {
    if (this._patch && this._patch.src === src) return this._patch;
    const patch = buildPatch(src);
    this._patch = patch;
    return patch;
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

      const { cwd, on, tabPanes, tabId } = this.activeLoc();
      this.syncTargetLocation(cwd, on);
      const targetLocKey = this.diffLocKey(cwd, on);
      const rawFocus = checking() ? null : shared(DIFF_FOCUS_REQUEST_KEY);
      const focusReq = rawFocus ? readFileLinkRequest(rawFocus, Date.now()) : null;
      if (focusReq && focusReq.id !== this._lastFocusReqId) {
        this._lastFocusReqId = focusReq.id;
        if (targetLocKey && focusReq.tabId === tabId && focusReq.machine === this.machine) {
          this.focusPath = focusReq.path;
          this.collapsed.diff = false;
        }
        this._scope?.spawn(async () => {
          const cur = shared(DIFF_FOCUS_REQUEST_KEY);
          if (cur && typeof cur === "object" && "id" in cur && cur.id === focusReq.id) {
            setShared(DIFF_FOCUS_REQUEST_KEY, null);
          }
        });
      }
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
      const filesBodyH = Math.min(
        200,
        measuredHeight(this._filesBodyH, "files", this.statusLines.length * UI.listRowH)
      );
      const diffOpen = !this.collapsed.diff;
      const listCwd = this.cwd;
      const changed = listCwd
        ? this.statusLines.map((l) => parseStatusLine(String(l), listCwd)).filter((f): f is ChangedFile => f !== null)
        : [];
      const focusPath = this.focusPath;
      const focusFile = focusPath ? changed.find((f) => f.path === focusPath) || null : null;
      const focusRel =
        focusFile?.rel ||
        (focusPath && this.repoRoot && focusPath.startsWith(`${this.repoRoot.replace(/\/+$/, "")}/`)
          ? focusPath.slice(this.repoRoot.replace(/\/+$/, "").length + 1)
          : focusPath || "");
      const shownLines = focusPath ? this.fileLines(focusPath) : this.lines;
      const patch = this.patchOf(shownLines);
      const cellW = this._cellW || cf.size * 0.6;
      const patchW = Math.ceil(patch.cells * cellW) + UI.inset * 2 + UI.icon + 8;
      const busy = Boolean(this._loader.loading);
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
                .id("diff-head")
                .relative()
                .flex_none()
                .min_w(0)
                .h(40)
                .px(UI.inset)
                .bg(c.chrome)
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .id("diff-loc")
                    .flex_1()
                    .min_w(0)
                    .gap(8)
                    .items_center()
                    .when(Boolean(this.cwd), (el) => el.tooltip(this.cwd || ""))
                    .when(Boolean(this.cwd || this.machine), (el) =>
                      el.child(
                        renderHostPill(c, {
                          id: "diff-host-pill",
                          machine: this.machine,
                          health: mHealth,
                          showLocalIcon: true,
                        })
                      )
                    )
                    .child(
                      flexTruncateText(this.cwd ? basenameOfPath(this.cwd) || this.cwd : t("diff.noWorkspace"), {
                        size: UI.fsControl,
                        weight: this.cwd ? "medium" : null,
                        color: this.cwd ? c.fg : c.dim,
                      })
                    )
                )
                .child(
                  zedIconBtn(c, {
                    id: "diff-refresh",
                    icon: "refresh-cw",
                    tip: this.machine
                      ? `${t("diff.refreshTip")} · ${t("diff.remoteManualRefresh")}`
                      : t("diff.refreshTip"),
                    onClick: () => {
                      this._scope?.spawn((c3) => this.refresh(c3));
                    },
                  })
                )
                .child(
                  div()
                    .id("diff-busy")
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
            .when(Boolean(this.cwd && this.machine && mHealth.known && !mHealth.online), (el) =>
              el.child(
                h_flex()
                  .id("diff-offline-notice")
                  .flex_none()
                  .w_full()
                  .min_w(0)
                  .px(UI.inset)
                  .py(6)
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
                  .flex_none()
                  .w_full()
                  .min_w(0)
                  .px(UI.inset)
                  .py(6)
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
                  .flex_none()
                  .w_full()
                  .min_w(0)
                  .px(UI.inset)
                  .py(6)
                  .bg(c.blockedSurface)
                  .text_size(UI.fsSub)
                  .text_color(c.blocked)
                  .child(t("diff.truncatedNotice"))
              )
            )
            .when(showLoading, (el) => el.child(zedEmpty(c, { id: "diff-loading", title: t("diff.loading") })))
            .when(showClean, (el) =>
              el.child(zedEmpty(c, { id: "diff-clean", title: t("diff.clean"), hint: t("diff.cleanHint") }))
            )
            .when(hasDataForLoc && this.statusLines.length > 0, (el) =>
              el.child(this.sectionHead(c, "files", t("diff.changedFiles"), this.statusLines.length)).child(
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
                          measureHeight(v_flex().w_full().flex_none().gap(0), this._filesBodyH, "files", () =>
                            Boolean(this._closed)
                          ).children(
                            changed.map((f, idx) => {
                              const rowId = `diff-file-${f.path}`;
                              const on = f.path === focusPath;
                              const canOpen = !f.dir && !f.deleted;
                              const row = zedListRow(
                                h_flex()
                                  .id(rowId)
                                  .relative()
                                  .w_full()
                                  .h(UI.listRowH)
                                  .px(UI.inset)
                                  .gap(8)
                                  .bg(on ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000")
                                  .hover((sh) => sh.bg(on ? c.selected : c.hover))
                                  .flex_none()
                                  .items_center()
                                  .min_w(0)
                                  .overflow_hidden()
                                  .tooltip(f.dir ? t("diff.showInFiles") : t("diff.focusFile"))
                                  .child(
                                    div()
                                      .id(`${rowId}-rail`)
                                      .absolute()
                                      .left(0)
                                      .top(0)
                                      .w(3)
                                      .h_full()
                                      .bg(c.selRail)
                                      .opacity(on ? 1 : 0)
                                      .transition("opacity", { duration: 150, easing: "ease-out" })
                                  )
                                  .child(
                                    div()
                                      .w(UI.icon)
                                      .flex_none()
                                      .whitespace_nowrap()
                                      .text_size(UI.fsMeta)
                                      .font_medium()
                                      .text_color(statusColor(c, f.code))
                                      .child(f.code.trim() || f.code)
                                  )
                                  .child(
                                    flexTruncateText(f.rel, {
                                      size: UI.fsControl,
                                      color: on ? c.fg : f.deleted ? c.dim : c.muted,
                                    })
                                  ),
                                {
                                  id: rowId,
                                  label: f.rel,
                                  selected: on,
                                  onClick: (_e, c2) => {
                                    if (f.dir) this.showInFiles(f, c2);
                                    else this.setFocus(on ? null : f.path, c2);
                                  },
                                  onDoubleClick: canOpen ? (_e, c2) => this.openChangedFile(f, c2) : null,
                                }
                              );
                              return zedParentScope(rowId, () =>
                                row.child(
                                  h_flex()
                                    .flex_none()
                                    .gap(2)
                                    .when(canOpen, (el2) =>
                                      el2.child(
                                        zedIconBtn(c, {
                                          id: `${rowId}-open`,
                                          icon: "arrow-up-right",
                                          tip: t("files.openInStage"),
                                          size: "sm",
                                          quiet: true,
                                          onClick: (_e, c2) => this.openChangedFile(f, c2),
                                        })
                                      )
                                    )
                                    .child(
                                      zedIconBtn(c, {
                                        id: `${rowId}-reveal`,
                                        icon: "folder-open",
                                        tip: t("diff.showInFiles"),
                                        size: "sm",
                                        quiet: true,
                                        onClick: (_e, c2) => this.showInFiles(f, c2),
                                      })
                                    )
                                )
                              );
                            })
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
            .when(hasDataForLoc && (this.lines.length > 0 || Boolean(focusPath)), (el) =>
              el
                .child(
                  this.sectionHead(
                    c,
                    "diff",
                    focusPath ? basenameOfPath(focusPath) || focusRel : t("diff.unifiedDiff"),
                    t("diff.linesCount", { n: patch.rows.length })
                  )
                )
                .when(diffOpen && Boolean(focusPath), (e2) =>
                  e2.child(
                    h_flex()
                      .id("diff-focus-bar")
                      .flex_none()
                      .w_full()
                      .min_w(0)
                      .h(UI.listRowH)
                      .px(UI.inset)
                      .gap(8)
                      .bg(c.chrome)
                      .items_center()
                      .child(
                        zedBtn(c, {
                          id: "diff-all-changes",
                          label: t("diff.allChanges"),
                          icon: "chevron-left",
                          size: "xs",
                          onClick: (_e, c2) => this.setFocus(null, c2),
                        })
                      )
                      .child(flexTruncateText(focusRel, { size: UI.fsSub, color: c.muted }))
                  )
                )
                .when(diffOpen && Boolean(focusPath) && patch.rows.length === 0, (e2) =>
                  e2.child(
                    zedEmpty(c, { id: "diff-focus-empty", title: t("diff.noFileDiff"), hint: t("diff.noFileDiffHint") })
                  )
                )
                .when(diffOpen && patch.rows.length > 0, (e2) =>
                  e2.child(
                    div()
                      .relative()
                      .flex_1()
                      .min_h(0)
                      .w_full()
                      .bg(c.codeBg)
                      .overflow_hidden()
                      .child(
                        div()
                          .id("diff-cell-sample")
                          .absolute()
                          .left(0)
                          .top(0)
                          .opacity(0)
                          .whitespace_nowrap()
                          .when(Boolean(cf.family), (el) => (cf.family ? el.font_family(cf.family) : el))
                          .text_size(cf.size)
                          .on_size_change((sz, c2) => {
                            if (this._closed || !sz || sz.width <= 0) return;
                            const w = sz.width / hostZoom() / CELL_SAMPLE.length;
                            if (Math.abs(w - this._cellW) < 0.01) return;
                            this._cellW = w;
                            c2?.notify?.();
                          })
                          .child(CELL_SAMPLE)
                      )
                      .child(
                        zedVirtualList({
                          // Each file keeps its own scroll spot, and All changes returns to where it was.
                          id: focusPath ? `keep-diff-patch:${focusPath}` : "keep-diff-patch",
                          itemCount: patch.rows.length,
                          rowHeight: lineH,
                          keyFn: (i) => patch.rows[i]?.key ?? String(i),
                          items: patch.rows,
                          scrollbar: true,
                          scrollX: true,
                          renderRange: (range) =>
                            patch.rows.slice(range.start, range.end).map((item) => {
                              // Every row is as wide as the longest one, so the tints reach its end.
                              const row = h_flex()
                                .flex_none()
                                .w(patchW)
                                .min_w_full()
                                .h(lineH)
                                .px(UI.inset)
                                .items_center()
                                .whitespace_nowrap();
                              if (item.kind === "d") {
                                return row
                                  .gap(8)
                                  .bg(c.raised)
                                  .child(
                                    div()
                                      .w(UI.icon)
                                      .flex_none()
                                      .text_size(UI.fsMeta)
                                      .font_medium()
                                      .text_color(statusColor(c, item.code))
                                      .child(item.code)
                                  )
                                  .child(
                                    div()
                                      .flex_none()
                                      .text_size(UI.fsControl)
                                      .font_medium()
                                      .text_color(c.fg)
                                      .child(item.label)
                                  );
                              }
                              let fg = c.muted;
                              if (item.kind === "+") fg = c.done;
                              else if (item.kind === "-") fg = c.error;
                              else if (item.kind === "@") fg = c.working;
                              else if (item.kind === "h") fg = c.dim;
                              return row
                                .when(item.kind === "+", (el) => el.bg(c.doneSurface))
                                .when(item.kind === "-", (el) => el.bg(c.errorSurface))
                                .child(
                                  div()
                                    .flex_none()
                                    .when(Boolean(cf.family), (el) => (cf.family ? el.font_family(cf.family) : el))
                                    .text_size(cf.size)
                                    .text_color(fg)
                                    .child(item.label)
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
