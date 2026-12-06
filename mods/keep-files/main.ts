import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, Editor, EditorState, TextView } from "gpui-base";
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
  run,
  machines,
  terminals,
  settings as hostSettings,
  shared,
  setShared,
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
  getMachineHealth,
  formatHostLabel,
  renderHostPill,
  openSettingsDialog,
  isWindowsDriveRoot,
  isWindowVisible,
  zedIconBtn,
  zedBtn,
  normalizeKey,
  zedColHead,
  t,
  setUi,
  getFileViewerSoftWrap,
  setFileViewerSoftWrap,
  logicalWindowWidth,
  isSidebarHidden,
  closeLeftSidebar,
} from "../../src/keep_core.ts";
import {
  FILE_LINK_REQUEST_KEY,
  readFileLinkRequest,
  formatLinkPlace,
  lineRevealRanges,
  splitLinkParentAndName,
} from "../../src/keep_links.ts";
import type { FileLinkRequest } from "../../src/keep_links.ts";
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
const PREVIEW_CHAR_LIMIT = 400000;
const MARKDOWN_EXTS: Record<string, true> = { md: true, markdown: true, mdown: true, mkd: true };
// Rendering is slower than highlighting; larger documents (in UTF-8 bytes) open as source.
const MARKDOWN_RENDER_LIMIT = 200000;
const INDENT_SAMPLE_LINES = 2000;
// The editor's own default when a file shows no indentation style.
const DEFAULT_INDENT = { size: 2, hardTabs: false };
// Linux shapes tabs at 4 columns; matching it keeps indent guides on the tab stops.
const HARD_TAB_SIZE = 4;

// Viewer soft-wrap preference now persists locally via keep_core.ts.

interface EditorSpec {
  language: string;
  value: string;
  fontFamily: string;
  indent: { size: number; hardTabs: boolean };
}

// The daemon reports `/`-separated paths, so only `/` is a separator here; POSIX names may end in `\`.
function childPath(dir: string, name: string): string {
  const base = dir === "/" ? "" : dir.replace(/\/+$/, "");
  return `${base}/${name.replace(/\/$/, "")}`;
}

/**
 * Whether dragging file rows into terminals is safe. The daemon routes machines named `local`
 * or `all` to this computer (#41). While such a peer is connected, a listing, a shown terminal,
 * or a workspace can pair this computer's paths with that peer's name in ways the panel can't
 * see, so file drag stays off until the routing tells the two apart. `machines()` omits
 * temporary peers, so live terminal addresses (`machine/terminal`) are checked as well.
 */
function fileDragSafe(): boolean {
  const aliased = (name: string | null | undefined): boolean => {
    const n = (name || "").trim();
    return n === "local" || n === "all";
  };
  if (machines().some((m) => aliased(m.name))) return false;
  return !terminals().some((t) => {
    const address = typeof t.address === "string" ? t.address : "";
    const slash = address.indexOf("/");
    return slash > 0 && aliased(address.slice(0, slash));
  });
}

/** Root identity of a listing. This computer has no name, so a peer literally named `local` gets its own key. */
function rootKeyFor(machine: string | null, cwd: string | null): string {
  return `${machine ? `@${machine}` : ""}::${cwd || ""}`;
}

/** UTF-8 size of `text`, counted only until it passes `cap`. */
function utf8Size(text: string, cap: number): number {
  let bytes = 0;
  for (let i = 0; i < text.length && bytes <= cap; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Infers the indent unit from leading whitespace, like editors do for files without config. */
function detectIndent(text: string): { size: number; hardTabs: boolean } {
  let tabLines = 0;
  let spaceLines = 0;
  let prev = 0;
  let inComment = false;
  // Template literals may span lines; other quotes end with their line.
  let quote = 0;
  const deltas = new Map<number, number>();
  let start = 0;
  for (let n = 0; n < INDENT_SAMPLE_LINES && start < text.length; n++) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const lineStart = start;
    start = end + 1;
    let i = lineStart;
    while (i < end && text[i] === " ") i++;
    const ch = text[i];
    if (i === end || ch === "\r") continue;
    // Lines that start inside a /* */ block or a template literal sit wherever that text puts
    // them, not on the code indent. One pass over the line tracks delimiters outside quotes.
    if (quote !== 96) quote = 0;
    const startsInComment = inComment || quote === 96;
    for (let k = i; k < end; k++) {
      const a = text.charCodeAt(k);
      const b = text.charCodeAt(k + 1);
      if (inComment) {
        if (a === 42 && b === 47) {
          inComment = false; // "*/"
          k++;
        }
      } else if (quote) {
        if (a === 92)
          k++; // backslash escape
        else if (a === quote) quote = 0;
      } else if (a === 34 || a === 39 || a === 96) {
        quote = a; // ", ', `
      } else if (a === 47 && b === 47) {
        break; // "//": the rest of the line is a line comment
      } else if (a === 47 && b === 42) {
        inComment = true; // "/*"
        k++;
      }
    }
    if (startsInComment) continue;
    if (ch === "\t") {
      if (i === lineStart) tabLines++;
      continue;
    }
    const width = i - lineStart;
    if (width > 0) spaceLines++;
    const delta = Math.abs(width - prev);
    if (delta > 0 && delta <= 16) deltas.set(delta, (deltas.get(delta) || 0) + 1);
    prev = width;
  }
  if (tabLines > spaceLines) return { size: HARD_TAB_SIZE, hardTabs: true };
  let best = 0;
  let bestCount = 0;
  for (const [delta, count] of deltas) {
    if (count > bestCount || (count === bestCount && delta < best)) {
      best = delta;
      bestCount = count;
    }
  }
  return best > 0 ? { size: best, hardTabs: false } : DEFAULT_INDENT;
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
  selectedFile!: string | null;
  fileError!: string | null;
  fileTruncated!: boolean;
  editorState!: EditorState | null;
  editorSpec!: EditorSpec | null;
  previewMarkdown!: boolean;
  markdownRendered!: boolean;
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
  previewGen!: number;
  previewPlace!: { line: number; column: number | null } | null;
  _lastLinkId!: string | null;
  _revealCancels!: Array<() => void>;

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
    this.editorSpec = null;
    this.previewMarkdown = false;
    this.markdownRendered = false;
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
    this.previewGen = 0;
    this.previewPlace = null;
    this._lastLinkId = null;
    this._revealCancels = [];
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
    for (const cancel of this._revealCancels) cancel();
    this._revealCancels = [];
    this.releaseEditor();
    this.editorSpec = null;
    this.previewMarkdown = false;
    this.markdownRendered = false;
    this.fileError = null;
    this.fileTruncated = false;
    this.previewPlace = null;
  }

  releaseEditor(): void {
    const es = this.editorState;
    if (!es) return;
    // release() is not a blur: hand the keyboard back first so it never stays on a freed editor.
    if (typeof es.blur === "function") es.blur();
    es.release();
    this.editorState = null;
  }

  /** Builds the read-only editor; herdr-app 0.1.17 lacks the live setters, so it rebuilds instead. */
  buildEditor(spec: EditorSpec): void {
    this.releaseEditor();
    const th = theme() || {};
    const es = EditorState.new({
      language: spec.language,
      readonly: true,
      value: spec.value,
      soft_wrap: getFileViewerSoftWrap(),
      ...(spec.fontFamily ? { font_family: spec.fontFamily } : {}),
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
    // tab_size is not an EditorState.new option before 0.1.18, whose strict decoder rejects it.
    if (typeof es.set_tab_size === "function") es.set_tab_size(spec.indent.size, spec.indent.hardTabs);
    this.editorState = es;
  }

  showingMarkdown(): boolean {
    return this.previewMarkdown && this.markdownRendered;
  }

  toggleSoftWrap(cx: KeepCx): void {
    const nextWrap = !getFileViewerSoftWrap();
    setFileViewerSoftWrap(nextWrap);
    const es = this.editorState;
    if (es && typeof es.set_soft_wrap === "function") es.set_soft_wrap(nextWrap);
    else if (this.editorSpec) this.buildEditor(this.editorSpec);
    cx.notify();
  }

  // TextView fetches a document's remote images, so each file renders only when asked.
  toggleMarkdown(cx: KeepCx): void {
    this.markdownRendered = !this.markdownRendered;
    cx.notify();
  }

  /** Escape leaves the preview: the editor gives up the keyboard, else the last focused terminal takes it. */
  returnFocus(): void {
    const es = this.editorState;
    if (es && !this.showingMarkdown() && typeof es.blur === "function") {
      es.blur();
      return;
    }
    // focused() still names the pane the user left while the preview holds the keyboard.
    const f = focused();
    if (f?.shown && f.pane) {
      // terminal.show focuses the pane and keeps the shown terminal's view; pane.focus would drop it.
      run("terminal.show", { terminal: f.shown, pane: f.pane });
    } else if (f?.pane) {
      run("pane.focus", { pane: f.pane });
    } else if (f?.terminal) {
      run("pane.focus", { terminal: f.terminal });
    }
  }

  stopWatch(): void {
    this.watchGen++;
    this.watcher?.cancel();
    this.watcher = null;
    this.watchedDir = null;
  }

  /** Leaving a folder drops the relist held or queued for it; its next visit lists fresh. */
  leaveFolder(): void {
    this.pendingReload = false;
    this.reloadTimer = null;
  }

  /** Relists after the watch debounce, so changes that land meanwhile share one listing. */
  queueReload(): void {
    if (this.reloadTimer) return;
    const timer = {};
    this.reloadTimer = timer;
    this._scope?.spawn(async (c2, isClosed) => {
      await c2.sleep(250);
      // Superseded, or the folder it was queued for was left.
      if (this.reloadTimer !== timer || isClosed() || !this.cwd) return;
      this.reloadTimer = null;
      // Hidden: render relists once the window shows. Loading: that listing may predate the change.
      // Focus on another root: hold it; render either returns here and relists or lists that root.
      const loc = this.activeLoc();
      const away = rootKeyFor(loc.on, loc.cwd) !== this.rootKey;
      if (away || !isWindowVisible() || this._loader.loading) {
        this.pendingReload = true;
        return;
      }
      // Consumed as the request starts: a change landing during it holds a follow-up.
      this.pendingReload = false;
      await this.loadFiles(this.cwd, c2);
    });
  }

  /** Runs a relist held back while hidden or loading, once the window shows and the panel is idle. */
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
          // Nobody sees the panel: skip the relist but keep waiting, so the folder's queued changes
          // keep draining here. The window showing again re-renders this mod, which relists once.
          // Only changes to the local folder on screen (watches are local-only); a watch outliving a
          // navigation, including one to the same path on a peer, is ignored.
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
    const m = tabId ? getState().threads[tabId] : null;
    const sp =
      spaces().find((x) => x.id === f?.space || (tabId && (x.tabs || []).some((t) => t.id === tabId))) ||
      spaces().find((x) => x.active);
    const cwd = shownCtx?.cwd || p?.cwd || m?.snapshot?.cwd || sp?.folder || null;
    const on = shownCtx?.machine ?? sp?.machine ?? m?.snapshot?.machine ?? null;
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
    if (!dirOverride && this.rootKey !== newRootKey) {
      this.selectedFile = null;
      this.releasePreview();
    }
    this.rootKey = newRootKey;
    const dir = dirOverride || loc.cwd;
    // Browsing within a listing stays on its machine, which a remote terminal link can set.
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
      this.selectedFile = null;
      this.releasePreview();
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
        // Publish machine, directory and entries together so rows never pair one machine's paths with another's name.
        const nextCwd = res.cwd || dir;
        if (nextCwd !== this.cwd || (on ?? null) !== (this.machine ?? null)) {
          this.leaveFolder();
          this.selectedFile = null;
          this.releasePreview();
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

  /** Returns "dir" when the name turned out to be a directory (only a terminal link can name one). */
  async openPreview(
    name: string,
    cx: KeepCx,
    place: { line: number; column: number | null } | null = null,
    exactPath: string | null = null
  ): Promise<"dir" | undefined> {
    if (!this.cwd || !name || name.endsWith("/")) return;
    const reqCwd = this.cwd;
    const reqMachine = this.machine;
    const offlineCheckMachine = reqMachine ?? this.activeLoc().on;
    if (offlineCheckMachine) {
      const mHealth = getMachineHealth(offlineCheckMachine);
      if (mHealth.known && !mHealth.online) {
        this.loadError = t("files.offlineNotice", { host: formatHostLabel(offlineCheckMachine) });
        cx.notify();
        return;
      }
    }
    const full = exactPath || childPath(reqCwd, name);
    this.selectedFile = name;
    this.releasePreview();
    this.previewPlace = place;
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
    const preserveWhitespace = full !== full.trim();
    const daemonRes = preserveWhitespace ? null : await readMachineFile(full, reqMachine).catch(() => null);
    if (isStalePreview()) return;
    if (daemonRes && daemonRes.ok) {
      isBinary = Boolean(daemonRes.binary);
      this.fileTruncated = isBinary ? false : Boolean(daemonRes.truncated);
      raw = isBinary ? "" : typeof daemonRes.text === "string" ? daemonRes.text : null;
    } else {
      this.fileTruncated = false;
      daemonErr = daemonRes?.error || null;
      if (daemonErr === "Path is a directory") {
        this.selectedFile = null;
        this.releasePreview();
        cx.notify();
        return "dir";
      }
      let readErrMsg: string | null = null;
      raw = await readTextFile(full, reqMachine ? { on: reqMachine } : undefined).catch((e: any) => {
        readErrMsg = String(e?.message || e || "");
        return null;
      });
      if (isStalePreview()) return;
      if (raw === null && readErrMsg && /is a directory|eisdir/i.test(readErrMsg)) {
        this.selectedFile = null;
        this.releasePreview();
        cx.notify();
        return "dir";
      }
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
    const ext = name.includes(".") ? (name.split(".").pop() || "txt").toLowerCase() : "txt";
    const clipped = raw.length > PREVIEW_CHAR_LIMIT;
    if (clipped) this.fileTruncated = true;
    const value = clipped ? raw.slice(0, PREVIEW_CHAR_LIMIT) : raw;
    const rawHsFont = hostSettings()?.font_family;
    const spec: EditorSpec = {
      language: LANG[ext] ?? ext,
      value,
      fontFamily: typeof rawHsFont === "string" ? rawHsFont : "",
      indent: detectIndent(value),
    };
    this.editorSpec = spec;
    this.previewMarkdown =
      MARKDOWN_EXTS[ext] === true &&
      !this.fileTruncated &&
      utf8Size(value, MARKDOWN_RENDER_LIMIT) <= MARKDOWN_RENDER_LIMIT;
    this.buildEditor(spec);
    if (place && this.editorState) this.revealLine(this.editorState, value, place.line);
    cx.notify();
  }

  /** Scrolls the preview to a 1-based line and selects it. The editor scrolls on
   * its next paint and only once laid out, so the caret past the line and the
   * line selection go in separate ticks, and the pair repeats after the drawer
   * has grown in. */
  revealLine(state: EditorState, text: string, line: number): void {
    const ranges = lineRevealRanges(text, line);
    const steps: Array<[number, { start: number; end: number }]> = [
      [48, ranges.lead],
      [140, ranges.line],
      [380, ranges.lead],
      [470, ranges.line],
    ];
    for (const [ms, range] of steps) {
      const cancel = this._scope?.after(ms, () => {
        // Older hosts without set_selected_range still open the file, just at the top.
        if (this.editorState !== state || typeof state.set_selected_range !== "function") return;
        try {
          state.set_selected_range(range);
        } catch {}
      });
      if (cancel) this._revealCancels.push(cancel);
    }
  }

  /** Opens what a terminal link pointed at: its folder, then the file at the line. */
  async openLinkTarget(req: FileLinkRequest, cx: KeepCx): Promise<void> {
    if ((shared(FILE_LINK_REQUEST_KEY) as { id?: string } | null)?.id === req.id) {
      setShared(FILE_LINK_REQUEST_KEY, null);
    }
    setUi({ rightPanelTab: "files" });
    if (req.openedPanel) {
      const winW = logicalWindowWidth();
      if (winW > 0 && winW < 960 && !isSidebarHidden()) closeLeftSidebar(cx);
    }
    // A later click replaces this one; every await below re-checks.
    const isCurrent = (): boolean => !this._closed && this._lastLinkId === req.id;
    this._loader.cancel();
    this.loadQueued = false;
    this._queuedDirOverride = null;
    this._queuedMachineOverride = undefined;
    this.stopWatch();
    this.selectedFile = null;
    this.releasePreview();
    if (req.dir) {
      await this.loadFiles(req.path, cx, req.machine);
      return;
    }
    const { parent, name } = splitLinkParentAndName(req.path);
    const linkGen = await this.loadFiles(parent, cx, req.machine);
    // A failed listing still sets cwd, so the preview can fall back to reading the file itself;
    // bail if a tab switch or newer navigation drained a different listing during the wait.
    if (linkGen === null || !isCurrent() || this._navGen !== linkGen || !this.cwd || !name) return;
    if (this.entries.includes(`${name}/`)) {
      await this.loadFiles(req.path, cx, req.machine);
      return;
    }
    const opened = await this.openPreview(name, cx, req.line ? { line: req.line, column: req.column } : null, req.path);
    if (opened === "dir" && isCurrent() && this._navGen === linkGen) {
      await this.loadFiles(req.path, cx, req.machine);
    }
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
    const k = rootKeyFor(on, cwd);
    const dragSafe = fileDragSafe();
    const linkReq = checking() ? null : readFileLinkRequest(shared(FILE_LINK_REQUEST_KEY), Date.now());
    if (linkReq && linkReq.id !== this._lastLinkId) {
      // A terminal link wins over following the focused terminal's folder.
      this._lastLinkId = linkReq.id;
      this.wasVisible = true;
      this.rootKey = k;
      this._scope?.spawn(async (c2, isClosed) => {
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
    const cf = hostCodeFont();
    const effectiveMachine = this.machine ?? on ?? null;
    const mHealth = getMachineHealth(effectiveMachine);
    const panelOut = getPanelAnim() !== "open";
    const hasPreview = Boolean(this.selectedFile);
    const previewName = this.selectedFile
      ? `${this.selectedFile}${formatLinkPlace(this.previewPlace?.line, this.previewPlace?.column)}`
      : t("common.preview");
    const previewTitle = this.fileTruncated ? `${previewName} (${t("files.truncatedSuffix")})` : previewName;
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
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(6)
                  .items_center()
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
                  .child(flexTruncateText(this.cwd || t("files.noWorkspace"), { size: UI.fsSub, color: c.dim }))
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
          // Offline / Error banners sit above virtual-list flex container so list & scrollbar keep their own bounds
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
                    onClick: (_e, c2) =>
                      this._scope?.spawn(async (c3) => {
                        await (this.entries.length > 0 && this.hasMore
                          ? this.loadMore(c3)
                          : this.loadFiles(this.cwd, c3));
                      }),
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
                          return (
                            h_flex()
                              // The source is part of the identity, so a press on an old row never drags a new listing's path.
                              .id(`files-row-${this.machine || ""}:${this.cwd}/${entry}`)
                              .when(dragSafe, (el) =>
                                el.drag_paths([childPath(this.cwd || "/", entry)], { on: this.machine })
                              )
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
                              .child(flexTruncateText(entry, { size: UI.fsControl, color: sel ? c.fg : c.muted }))
                          );
                        })
                    )
                      .size_full()
                      .on_item_click((entry, c2) => {
                        if (!entry) return;
                        if (entry === "__LOAD_MORE__") {
                          c2.spawn(async (c3) => this.loadMore(c3));
                        } else if (entry.endsWith("/")) {
                          const sub = childPath(this.cwd || "/", entry);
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
                    flexTruncateText(previewTitle, {
                      childEl: div()
                        .when(Boolean(cf.family), (el) => el.font_family(cf.family!))
                        .text_size(UI.fsSub)
                        .font_semibold()
                        .text_color(this.fileTruncated ? c.blocked : c.fg)
                        .truncate()
                        .child(previewTitle),
                    })
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .gap(2)
                      .items_center()
                      .when(this.previewMarkdown && Boolean(this.editorState), (el) =>
                        el.child(
                          zedIconBtn(c, {
                            id: "files-preview-markdown",
                            icon: "eye",
                            tip: t("files.renderMarkdown"),
                            active: this.markdownRendered,
                            size: 26,
                            iconSize: 13,
                            onClick: (_e, c2) => this.toggleMarkdown(c2),
                          })
                        )
                      )
                      .when(Boolean(this.editorState) && !this.showingMarkdown(), (el) =>
                        el.child(
                          zedIconBtn(c, {
                            id: "files-preview-wrap",
                            icon: "wrap-text",
                            tip: t("files.softWrap"),
                            active: getFileViewerSoftWrap(),
                            size: 26,
                            iconSize: 13,
                            onClick: (_e, c2) => this.toggleSoftWrap(c2),
                          })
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
              )
              .when(hasPreview, (el) =>
                el.child(
                  v_flex()
                    .id("files-preview-body")
                    .flex_1()
                    .min_h(0)
                    .w_full()
                    .bg(c.codeBg)
                    .on_key_down((ev, c2) => {
                      const nk = normalizeKey(ev);
                      if (nk.key !== "escape" || !nk.unmodified) return;
                      c2.stop_propagation();
                      this.returnFocus();
                    })
                    .child(
                      this.editorSpec && this.showingMarkdown()
                        ? div()
                            .flex_1()
                            .min_h(0)
                            .w_full()
                            .px(14)
                            .py(10)
                            .text_size(UI.fsControl)
                            .text_color(c.fg)
                            .child(
                              TextView.markdown(`files-md-${this.previewGen}`, this.editorSpec.value)
                                .selectable(true)
                                .scrollable(true)
                                .size_full()
                            )
                        : this.editorState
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
