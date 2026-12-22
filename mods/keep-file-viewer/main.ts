import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element, FocusHandle, Size } from "gpui-kit";
import { v_flex, h_flex, EditorState, InputState, ScrollHandle } from "gpui-base";
import {
  checking,
  focused,
  nextCommand,
  props,
  readTextFile,
  setShared,
  settings as hostSettings,
  shared,
  spaces,
  theme,
  watchFolder,
  layout,
  home,
} from "herdr";
import type { FolderWatch } from "herdr";
import {
  C,
  I,
  UI,
  t,
  AsyncLoader,
  hostCodeFont,
  createViewScope,
  flexTruncateText,
  zedIconBtn,
  zedInputBar,
  normalizeKey,
  onInputChange,
  trackInputFocus,
  isInputFocused,
  getState,
  getUi,
  getDaemonPeers,
  isPanelOpen,
  isProjectHomeOpen,
  openRightPanel,
  closeRightPanel,
  findLayoutNode,
  focusActiveTerminalPane,
  keepKeyboardAfterPress,
  resolveFocusedTab,
  resolveSubtabChildren,
  readMachineFile,
  getMachineHealth,
  formatHostLabel,
  renderHostPill,
  getFileViewerSoftWrap,
  setFileViewerSoftWrap,
  isWindowVisible,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  getThreadFileStage,
  activateFileTab,
  pinFileTab,
  closeFileTab,
  reorderFileTabs,
  setFileStageMode,
  setFileSplitAxis,
  setFileStageFocus,
  toggleFileSplitCompare,
  getHeaderSubtabsMode,
  fileTabKey,
  fileExtensionOf,
  fileExtensionColor,
  type OpenFileTab,
  zedInteractive,
  zedTab,
  zedReorderStrip,
  zedCodeEditor,
  zedMarkdownView,
  setQaScopeMeta,
  withFrameSnapshot,
  hostZoom,
} from "../../src/keep_core.ts";
import {
  FILE_LINK_REQUEST_KEY,
  formatLinkPlace,
  lineRevealRanges,
  splitLinkParentAndName,
} from "../../src/keep_links.ts";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";

const TRANSPARENT: Color = "#00000000";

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

const PREVIEW_CHAR_LIMIT = 400000;
const MARKDOWN_EXTS: Record<string, true> = { md: true, markdown: true, mdown: true, mkd: true };
const MARKDOWN_RENDER_LIMIT = 200000;
const INDENT_SAMPLE_LINES = 2000;
const DEFAULT_INDENT = { size: 2, hardTabs: false };
const HARD_TAB_SIZE = 4;
const MAX_FIND_MATCHES = 4000;
const POST_SCROLL_DELAYS_MS = [16, 32, 64, 128, 256] as const;

interface EditorSpec {
  language: string;
  value: string;
  fontFamily: string;
  indent: { size: number; hardTabs: boolean };
}

interface LoadedDoc {
  key: string;
  path: string;
  machine: string | null;
  error: string | null;
  truncated: boolean;
  loading: boolean;
  spec: EditorSpec | null;
  previewMarkdown: boolean;
  markdownRendered: boolean;
}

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

function detectIndent(text: string): { size: number; hardTabs: boolean } {
  let tabLines = 0;
  let spaceLines = 0;
  let prev = 0;
  let inComment = false;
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
    if (quote !== 96) quote = 0;
    const startsInComment = inComment || quote === 96;
    for (let k = i; k < end; k++) {
      const a = text.charCodeAt(k);
      const b = text.charCodeAt(k + 1);
      if (inComment) {
        if (a === 42 && b === 47) {
          inComment = false;
          k++;
        }
      } else if (quote) {
        if (a === 92) k++;
        else if (a === quote) quote = 0;
      } else if (a === 34 || a === 39 || a === 96) {
        quote = a;
      } else if (a === 47 && b === 47) {
        break;
      } else if (a === 47 && b === 42) {
        inComment = true;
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

function emptyDoc(): LoadedDoc {
  return {
    key: "",
    path: "",
    machine: null,
    error: null,
    truncated: false,
    loading: false,
    spec: null,
    previewMarkdown: false,
    markdownRendered: false,
  };
}

function computeFindMatches(text: string, query: string): Array<{ start: number; end: number }> {
  const q = query.trim();
  if (!text || !q) return [];
  const hay = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: Array<{ start: number; end: number }> = [];
  let pos = 0;
  while (pos <= hay.length - needle.length && out.length < MAX_FIND_MATCHES) {
    const idx = hay.indexOf(needle, pos);
    if (idx < 0) break;
    out.push({ start: idx, end: idx + needle.length });
    pos = idx + Math.max(1, needle.length);
  }
  return out;
}

export default class KeepFileViewer extends View {
  _scope!: ViewScope | null;
  _loader!: AsyncLoader;
  _closed!: boolean;
  scroll!: ScrollHandle | null;
  focusHandle!: FocusHandle | null;
  findInput!: InputState | null;

  _primaryGen!: number;
  _secondaryGen!: number;
  primaryDoc!: LoadedDoc;
  secondaryDoc!: LoadedDoc;
  editorState!: EditorState | null;
  secondaryEditorState!: EditorState | null;
  _revealCancels!: Array<() => void>;
  _lastRevealKey!: string;

  findOpen!: boolean;
  findQuery!: string;
  findIdx!: number;
  _lastFindKey!: string;

  watchedDir!: string | null;
  watchedFilePath!: string | null;
  watcher!: FolderWatch | null;
  watchGen!: number;
  pendingReload!: boolean;
  reloadTimer!: object | null;
  wasVisible!: boolean;

  _tabWidths!: Record<string, number>;
  _availSlotWidth!: number;
  _headerWidth!: number;
  _lastOverflowSig!: string;
  _wheelIdx!: number;
  _lastWheelOffsetX!: number;
  _lastWheelDir!: number;
  _lastStepTargetIdx!: number;
  _cancelWheelRefresh!: (() => void) | null;
  _computeOverflowMetrics!:
    | (() => {
        contW: number;
        availW: number;
        boundViewW: number;
        offX: number;
        bounds: Array<{ left: number; right: number }>;
        showStepCtrls: boolean;
        canScrollLeft: boolean;
        canScrollRight: boolean;
        estHidden: number;
        sig: string;
      })
    | null;

  _dragCandidate!: { key: string; startX: number; startY: number } | null;
  _dragActive!: { key: string; targetKey: string | null; after: boolean } | null;
  _lastDragCommitAt!: number;
  _secTriggerPress!: { bounds: any; suppressOpen: boolean } | null;
  _ovPickerPress!: { bounds: any; suppressOpen: boolean } | null;
  _lastActiveTabKey!: string;
  _lastFocusNonce!: number;
  _cancelFocusTimer!: (() => void) | null;
  _focusPendingOnLoad!: boolean;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    const initSlot = (_props?.slot ?? props()?.slot) === "bottom" ? "bottom" : "right";
    this._scope = createViewScope(this, cx, {
      modName: "keep-file-viewer",
      instanceId: `keep-file-viewer:${initSlot}`,
      slot: initSlot,
    });
    this._loader = new AsyncLoader({
      view: this,
      fields: { loading: "loadingPrimary", loadingMore: "loadingSecondary", error: "loadErr" },
    });
    this.scroll = ScrollHandle.new();
    this.focusHandle = cx.focus_handle();
    this.findInput = trackInputFocus(InputState.new({ placeholder: t("files.findPlaceholder") }));
    onInputChange(this.findInput, (_e, c2) => {
      const nextQ = this.findInput?.value() || "";
      if (nextQ !== this.findQuery) {
        this.findQuery = nextQ;
        this.findIdx = 0;
        this.revealCurrentFindMatch();
      }
      c2.notify();
    });
    this.findInput.on("submit", (ev: any, c2) => {
      const shift = Boolean(ev?.modifiers?.shift);
      this.stepFind(shift ? -1 : 1, c2);
    });

    this._primaryGen = 0;
    this._secondaryGen = 0;
    this.primaryDoc = emptyDoc();
    this.secondaryDoc = emptyDoc();
    this.editorState = null;
    this.secondaryEditorState = null;
    this._revealCancels = [];
    this._lastRevealKey = "";

    this.findOpen = false;
    this.findQuery = "";
    this.findIdx = 0;
    this._lastFindKey = "";

    this.watchedDir = null;
    this.watchedFilePath = null;
    this.watcher = null;
    this.watchGen = 0;
    this.pendingReload = false;
    this.reloadTimer = null;
    this.wasVisible = false;

    this._tabWidths = {};
    this._availSlotWidth = -1;
    this._headerWidth = 720;
    this._lastOverflowSig = "";
    this._wheelIdx = 0;
    this._lastWheelOffsetX = -1;
    this._lastWheelDir = 0;
    this._lastStepTargetIdx = -1;
    this._cancelWheelRefresh = null;
    this._computeOverflowMetrics = null;
    this._dragCandidate = null;
    this._dragActive = null;
    this._lastDragCommitAt = 0;
    this._secTriggerPress = null;
    this._ovPickerPress = null;
    this._lastActiveTabKey = "";
    this._lastFocusNonce = 0;
    this._cancelFocusTimer = null;
    this._focusPendingOnLoad = false;

    if (!checking()) {
      this._scope.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
        while (!isClosed()) {
          const cmd = await nextCommand().catch(() => null);
          if (!cmd || isClosed()) break;
          // Every copy gets the command; the undrawn slot must not take the keyboard.
          if (cmd === "focus" && this.wasVisible) {
            this._focusPendingOnLoad = false;
            this.cancelViewerFocusTimer();
            const tabId = this.activeTabId();
            if (tabId) setFileStageFocus(tabId, "files");
            this.focusHandle?.focus();
            c2.notify();
          }
        }
      });
    }
  }

  cancelViewerFocusTimer(): void {
    this._cancelFocusTimer?.();
    this._cancelFocusTimer = null;
  }

  tryFocusViewer(tabId: string): boolean {
    if (this._closed || !this.wasVisible || this.findOpen) return false;
    if (this.activeTabId() !== tabId) return false;
    if (getThreadFileStage(tabId).focus !== "files") return false;
    if ((shared("keep.activePopup") as Record<string, any> | null)?.open) return false;
    if (isInputFocused(this.findInput)) return false;
    this.focusHandle?.focus();
    return true;
  }

  scheduleViewerFocus(tabId: string): void {
    this.cancelViewerFocusTimer();
    this._focusPendingOnLoad = true;
    this._scope?.spawn(async (_c2, isClosed) => {
      await Promise.resolve();
      if (isClosed()) return;
      this.tryFocusViewer(tabId);
    });
    if (!checking()) {
      this._cancelFocusTimer =
        this._scope?.after(40, () => {
          this._cancelFocusTimer = null;
          this.tryFocusViewer(tabId);
        }) ?? null;
    }
  }

  close(): void {
    this._closed = true;
    this._focusPendingOnLoad = false;
    this.cancelViewerFocusTimer();
    this._cancelWheelRefresh?.();
    this._cancelWheelRefresh = null;
    this._computeOverflowMetrics = null;
    this.stopWatch();
    this.releasePrimaryEditor();
    this.releaseSecondaryEditor();
    this._loader?.cancel();
    this._scope?.close();
    this._scope = null;
    this.scroll?.release();
    this.scroll = null;
    this.focusHandle?.release();
    this.focusHandle = null;
    this.findInput?.release();
    this.findInput = null;
    this._tabWidths = {};
    this._dragCandidate = null;
    this._dragActive = null;
    this._lastDragCommitAt = 0;
    this._secTriggerPress = null;
    this._ovPickerPress = null;
    this._lastActiveTabKey = "";
  }

  releasePrimaryEditor(): void {
    for (const cancel of this._revealCancels) cancel();
    this._revealCancels = [];
    const es = this.editorState;
    if (es) {
      if (typeof es.blur === "function") es.blur();
      es.release();
      this.editorState = null;
    }
  }

  releaseSecondaryEditor(): void {
    const es = this.secondaryEditorState;
    if (es) {
      if (typeof es.blur === "function") es.blur();
      es.release();
      this.secondaryEditorState = null;
    }
  }

  buildEditorState(spec: EditorSpec): EditorState {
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
    if (typeof es.set_tab_size === "function") es.set_tab_size(spec.indent.size, spec.indent.hardTabs);
    return es;
  }

  activeTabId(): string | null {
    const f = focused();
    const { tabId } = resolveFocusedTab(f, spaces());
    return tabId || null;
  }

  stopWatch(): void {
    this.watchGen++;
    this.watcher?.cancel();
    this.watcher = null;
    this.watchedDir = null;
    this.watchedFilePath = null;
    this.pendingReload = false;
    this.reloadTimer = null;
  }

  queueReload(tab: OpenFileTab, c2?: KeepCx | Context | null): void {
    if (this.reloadTimer) return;
    const token = {};
    this.reloadTimer = token;
    this._scope?.spawn(async (cxAsync, isClosed) => {
      await cxAsync.sleep(200);
      if (this.reloadTimer !== token || isClosed()) return;
      this.reloadTimer = null;
      if (!isWindowVisible()) {
        this.pendingReload = true;
        return;
      }
      this.pendingReload = false;
      await this.loadDoc("primary", tab, { force: true });
      if (!isClosed()) {
        cxAsync.notify();
        c2?.notify?.();
      }
    });
  }

  ensureWatch(tab: OpenFileTab): void {
    const localHome = home();
    if (checking() || tab.machine || !tab.path) {
      this.stopWatch();
      return;
    }
    const { parent } = splitLinkParentAndName(tab.path);
    if (!parent || parent === "/" || parent === localHome) {
      this.stopWatch();
      return;
    }
    if (this.watchedDir === parent && this.watchedFilePath === tab.path && this.watcher) return;
    this.stopWatch();
    this.watchedDir = parent;
    this.watchedFilePath = tab.path;
    const gen = ++this.watchGen;
    const watchedPath = tab.path;
    this._scope?.spawn(async (_cxAsync, isClosed) => {
      try {
        while (!isClosed() && this.watchGen === gen) {
          const w = watchFolder(parent);
          this.watcher = w;
          const paths = await w;
          if (isClosed() || this.watchGen !== gen || !paths?.length) break;
          if (this.watchedFilePath !== watchedPath) continue;
          const hits = paths.some((p) => p === watchedPath || p === parent || p.startsWith(`${parent}/`));
          if (!hits) continue;
          if (isWindowVisible()) this.queueReload(tab);
          else this.pendingReload = true;
        }
        if (this.watchGen === gen) {
          this.watcher = null;
        }
      } catch {
        if (!isClosed() && this.watchGen === gen) this.stopWatch();
      }
    });
  }

  revealLine(es: EditorState, text: string, line: number): void {
    for (const cancel of this._revealCancels) cancel();
    this._revealCancels = [];
    const ranges = lineRevealRanges(text, line);
    const steps: Array<[number, { start: number; end: number }]> = [
      [24, ranges.lead],
      [96, ranges.line],
      [260, ranges.lead],
      [340, ranges.line],
    ];
    for (const [ms, range] of steps) {
      const cancel = this._scope?.after(ms, () => {
        if (this.editorState !== es || typeof es.set_selected_range !== "function") return;
        try {
          es.set_selected_range(range);
        } catch {}
      });
      if (cancel) this._revealCancels.push(cancel);
    }
  }

  revealCurrentFindMatch(): void {
    const text = this.primaryDoc.spec?.value || "";
    const matches = computeFindMatches(text, this.findQuery);
    if (matches.length === 0 || !this.editorState || typeof this.editorState.set_selected_range !== "function") return;
    const idx = ((this.findIdx % matches.length) + matches.length) % matches.length;
    this.findIdx = idx;
    try {
      this.editorState.set_selected_range(matches[idx]);
    } catch {}
  }

  stepFind(delta: number, c2?: Context): void {
    const matches = computeFindMatches(this.primaryDoc.spec?.value || "", this.findQuery);
    if (matches.length === 0) return;
    this.findIdx = (this.findIdx + delta + matches.length) % matches.length;
    this.revealCurrentFindMatch();
    c2?.notify?.();
  }

  async fetchFileText(
    filePath: string,
    machine: string | null
  ): Promise<{
    raw: string | null;
    isBinary: boolean;
    isDir?: boolean;
    truncated: boolean;
    error: string | null;
  }> {
    if (machine) {
      const mHealth = getMachineHealth(machine);
      if (mHealth.known && !mHealth.online) {
        return {
          raw: null,
          isBinary: false,
          truncated: false,
          error: t("files.offlineNotice", { host: formatHostLabel(machine) }),
        };
      }
    }
    let raw: string | null = null;
    let isBinary = false;
    let truncated = false;
    let error: string | null = null;
    const preserveWs = filePath !== filePath.trim();
    const daemonRes = preserveWs ? null : await readMachineFile(filePath, machine).catch(() => null);
    if (daemonRes?.ok) {
      isBinary = Boolean(daemonRes.binary);
      truncated = !isBinary && Boolean(daemonRes.truncated);
      raw = isBinary ? "" : typeof daemonRes.text === "string" ? daemonRes.text : null;
    } else {
      error = daemonRes?.error || null;
      if (error !== "Path is a directory") {
        raw = await readTextFile(filePath, machine ? { on: machine } : undefined).catch((e: any) => {
          error = String(e?.message || e || "");
          return null;
        });
        if (raw?.includes("\0")) isBinary = true;
      }
    }
    if (isBinary) {
      return { raw: null, isBinary: true, truncated: false, error: t("files.binaryError") };
    }
    if (raw === null) {
      const isDir = error === "Path is a directory" || /\bEISDIR\b|is a directory/i.test(error || "");
      return { raw: null, isBinary: false, isDir, truncated: false, error: error || t("files.readError") };
    }
    if (raw.length > PREVIEW_CHAR_LIMIT) {
      truncated = true;
      raw = raw.slice(0, PREVIEW_CHAR_LIMIT);
    }
    return { raw, isBinary: false, truncated, error: null };
  }

  async loadDoc(slot: "primary" | "secondary", tab: OpenFileTab, opts: { force?: boolean } = {}): Promise<void> {
    const machine = tab.machine ?? null;
    const key = fileTabKey(tab.path, machine);
    const cur = slot === "primary" ? this.primaryDoc : this.secondaryDoc;
    if (!opts.force && cur.key === key && !cur.loading && (cur.spec || cur.error)) return;

    const myGen = slot === "primary" ? ++this._primaryGen : ++this._secondaryGen;
    const nextLoading: LoadedDoc = {
      key,
      path: tab.path,
      machine,
      error: null,
      truncated: false,
      loading: true,
      spec: null,
      previewMarkdown: false,
      markdownRendered: cur.key === key ? cur.markdownRendered : false,
    };
    if (slot === "primary") {
      this.releasePrimaryEditor();
      this.primaryDoc = nextLoading;
    } else {
      this.releaseSecondaryEditor();
      this.secondaryDoc = nextLoading;
    }

    const res = await this.fetchFileText(tab.path, machine);
    if (this._closed) return;
    if ((slot === "primary" ? this._primaryGen : this._secondaryGen) !== myGen) return;

    if (res.raw === null) {
      if (slot === "primary" && res.isDir) {
        const curTabId = this.activeTabId();
        if (curTabId) {
          closeFileTab(curTabId, tab.path, machine);
        }
        const openedPanel = !isPanelOpen("panel");
        setShared(FILE_LINK_REQUEST_KEY, {
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
          at: Date.now(),
          path: tab.path,
          machine,
          line: null,
          column: null,
          dir: true,
          openedPanel,
        });
        openRightPanel("files");
        this.primaryDoc = emptyDoc();
        this._scope?.notify();
        return;
      }
      const errDoc: LoadedDoc = {
        ...nextLoading,
        loading: false,
        error: res.error || t("files.readError"),
      };
      if (slot === "primary") this.primaryDoc = errDoc;
      else this.secondaryDoc = errDoc;
      this._scope?.notify();
      return;
    }

    const ext = fileExtensionOf(tab.path);
    const cf = hostCodeFont();
    const spec: EditorSpec = {
      language: LANG[ext] ?? ext,
      value: res.raw,
      fontFamily: cf.family || "",
      indent: detectIndent(res.raw),
    };
    const isMd =
      MARKDOWN_EXTS[ext] === true &&
      !res.truncated &&
      utf8Size(res.raw, MARKDOWN_RENDER_LIMIT) <= MARKDOWN_RENDER_LIMIT;

    const readyDoc: LoadedDoc = {
      ...nextLoading,
      loading: false,
      truncated: res.truncated,
      spec,
      previewMarkdown: isMd,
    };
    const es = this.buildEditorState(spec);
    if (slot === "primary") {
      this.primaryDoc = readyDoc;
      this.editorState = es;
      if (tab.line) {
        this._lastRevealKey = `${key}:${tab.line}:${tab.column || 0}:${tab.revealNonce}`;
        this.revealLine(es, spec.value, tab.line);
      } else if (this.findOpen && this.findQuery.trim()) {
        this.revealCurrentFindMatch();
      }
      if (this._focusPendingOnLoad) {
        this._focusPendingOnLoad = false;
        const curTabId = this.activeTabId();
        if (curTabId) this.tryFocusViewer(curTabId);
      }
    } else {
      this.secondaryDoc = readyDoc;
      this.secondaryEditorState = es;
    }
    this._scope?.notify();
  }

  toggleSoftWrap(c2: Context): void {
    const nextWrap = !getFileViewerSoftWrap();
    setFileViewerSoftWrap(nextWrap);
    for (const [doc, slot] of [
      [this.primaryDoc, "primary"],
      [this.secondaryDoc, "secondary"],
    ] as const) {
      const es = slot === "primary" ? this.editorState : this.secondaryEditorState;
      if (es && typeof es.set_soft_wrap === "function") {
        es.set_soft_wrap(nextWrap);
      } else if (doc.spec) {
        if (slot === "primary") {
          this.releasePrimaryEditor();
          this.editorState = this.buildEditorState(doc.spec);
        } else {
          this.releaseSecondaryEditor();
          this.secondaryEditorState = this.buildEditorState(doc.spec);
        }
      }
    }
    c2.notify();
  }

  openFind(c2?: Context): void {
    this._focusPendingOnLoad = false;
    this.cancelViewerFocusTimer();
    this.findOpen = true;
    const q = this.findInput?.value() || "";
    if (q) this.findInput?.set_selected_range?.({ start: 0, end: q.length });
    this.findInput?.focus();
    this.revealCurrentFindMatch();
    c2?.notify?.();
  }

  closeFind(c2?: Context): void {
    this.findOpen = false;
    this.findInput?.blur?.();
    this.focusHandle?.focus();
    c2?.notify?.();
  }

  returnTerminalFocus(tabId: string | null, opts: { backToTerminal?: boolean } = {}): void {
    this._focusPendingOnLoad = false;
    this.cancelViewerFocusTimer();
    this.editorState?.blur?.();
    this.secondaryEditorState?.blur?.();
    this.findInput?.blur?.();
    if (tabId) {
      if (opts.backToTerminal) setFileStageMode(tabId, "terminal_full");
      else setFileStageFocus(tabId, "terminal");
    }
    focusActiveTerminalPane(tabId);
  }

  toggleBrowseFilesPanel(tabId: string | null, c2?: Context): void {
    if (isPanelOpen("panel") && getUi().rightPanelTab === "files") {
      closeRightPanel(c2 as KeepCx);
      if (tabId) setFileStageFocus(tabId, "files");
      return;
    }
    openRightPanel("files", c2 as KeepCx);
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const mySlot = props()?.slot === "bottom" ? "bottom" : "right";
      const myNodeId = mySlot === "bottom" ? "file-stage-bottom" : "file-stage";
      const c = C();
      const st = getState();
      const allSpaces = spaces();
      const f = focused();
      const { tab, tabId } = resolveFocusedTab(f, allSpaces);
      const lTree = layout() as Record<string, any> | null;
      const myNode = findLayoutNode(lTree?.root || lTree, myNodeId);

      const fileStage = tabId ? getThreadFileStage(tabId) : null;
      const isSlotActive = Boolean(
        !checking() &&
          tab &&
          tabId &&
          !isProjectHomeOpen(st) &&
          fileStage &&
          fileStage.files.length > 0 &&
          fileStage.mode !== "terminal_full" &&
          ((fileStage.mode === "split" && fileStage.splitAxis === "col" && mySlot === "bottom") ||
            ((fileStage.mode === "file_full" || fileStage.splitAxis !== "col") && mySlot === "right")) &&
          !myNode?.hidden
      );

      if (!isSlotActive || !tabId || !fileStage || !tab) {
        if (
          this.wasVisible ||
          this.watcher ||
          this.editorState ||
          this.secondaryEditorState ||
          this._cancelWheelRefresh
        ) {
          this.wasVisible = false;
          this._focusPendingOnLoad = false;
          this._lastFocusNonce = 0;
          this.cancelViewerFocusTimer();
          this._lastActiveTabKey = "";
          this._cancelWheelRefresh?.();
          this._cancelWheelRefresh = null;
          this.stopWatch();
          this._primaryGen++;
          this._secondaryGen++;
          this.primaryDoc = emptyDoc();
          this.secondaryDoc = emptyDoc();
          this._dragCandidate = null;
          this._dragActive = null;
          this.findOpen = false;
          if (this.editorState || this.secondaryEditorState) {
            this._scope?.spawn(async (_c2, isClosed) => {
              await Promise.resolve();
              if (isClosed() || this.wasVisible) return;
              this.releasePrimaryEditor();
              this.releaseSecondaryEditor();
            });
          }
        }
        setQaScopeMeta(this._scope, { visible: false, slot: mySlot, busy: false });
        return div().id(`keep-file-viewer-empty-${mySlot}`).w_full().h(0);
      }

      setQaScopeMeta(this._scope, {
        visible: true,
        slot: mySlot,
        busy: Boolean(this.primaryDoc.loading || this.secondaryDoc.loading),
      });
      const wasVisibleBefore = this.wasVisible;
      this.wasVisible = true;
      const wantViewerFocus =
        fileStage.focus === "files" && (!wasVisibleBefore || fileStage.focusNonce !== this._lastFocusNonce);
      this._lastFocusNonce = fileStage.focusNonce;
      if (wantViewerFocus) {
        this.scheduleViewerFocus(tabId);
      }
      const files = fileStage.files;
      const activeTab =
        files.find(
          (x) => x.path === fileStage.activePath && (x.machine ?? null) === (fileStage.activeMachine ?? null)
        ) || files[0];
      const activeKey = fileTabKey(activeTab.path, activeTab.machine);

      // Prune stale measured tab widths
      const liveKeys = new Set(files.map((x) => fileTabKey(x.path, x.machine)));
      for (const k of Object.keys(this._tabWidths)) {
        if (!liveKeys.has(k)) delete this._tabWidths[k];
      }

      // Auto-reveal active tab horizontally when selection switches or a new file opens
      const activeRevealId = `${tabId}:${activeKey}`;
      if (activeRevealId !== this._lastActiveTabKey) {
        this._lastActiveTabKey = activeRevealId;
        const activeIdx = files.findIndex((x) => fileTabKey(x.path, x.machine) === activeKey);
        if (activeIdx >= 0 && files.length > 1) {
          this.scroll?.scroll_to_item(activeIdx);
        }
      }

      // Trigger async load or re-reveal if active file changed (defer release/creation past render())
      if (this.primaryDoc.key !== activeKey) {
        // Reject the previous read now, before the deferred load can start.
        this._primaryGen++;
        this.primaryDoc = {
          ...emptyDoc(),
          key: activeKey,
          path: activeTab.path,
          machine: activeTab.machine ?? null,
          loading: true,
        };
        this._scope?.spawn(async (_c2, isClosed) => {
          await Promise.resolve();
          if (isClosed() || !this.wasVisible || this.primaryDoc.key !== activeKey) return;
          await this.loadDoc("primary", activeTab, { force: true });
        });
      } else if (activeTab.line && this.editorState && this.primaryDoc.spec) {
        const revealKey = `${activeKey}:${activeTab.line}:${activeTab.column || 0}:${activeTab.revealNonce}`;
        if (revealKey !== this._lastRevealKey) {
          this._lastRevealKey = revealKey;
          this.revealLine(this.editorState, this.primaryDoc.spec.value, activeTab.line);
        }
      }
      this.ensureWatch(activeTab);
      if (this.pendingReload && isWindowVisible()) {
        this.queueReload(activeTab);
      }

      // Load secondary file if internal compare split is enabled (defer release/creation past render())
      const secTab =
        fileStage.splitCompare && fileStage.secondaryPath
          ? files.find(
              (x) => x.path === fileStage.secondaryPath && (x.machine ?? null) === (fileStage.secondaryMachine ?? null)
            ) ||
            files.find((x) => fileTabKey(x.path, x.machine) !== activeKey) ||
            activeTab
          : null;
      if (fileStage.splitCompare && secTab) {
        const secKey = fileTabKey(secTab.path, secTab.machine);
        if (this.secondaryDoc.key !== secKey) {
          this._secondaryGen++;
          this.secondaryDoc = {
            ...emptyDoc(),
            key: secKey,
            path: secTab.path,
            machine: secTab.machine ?? null,
            loading: true,
          };
          this._scope?.spawn(async (_c2, isClosed) => {
            await Promise.resolve();
            if (isClosed() || !this.wasVisible || this.secondaryDoc.key !== secKey) return;
            await this.loadDoc("secondary", secTab, { force: true });
          });
        }
      } else if (this.secondaryEditorState || this.secondaryDoc.key) {
        this._secondaryGen++;
        this.secondaryDoc = emptyDoc();
        if (this.secondaryEditorState) {
          this._scope?.spawn(async (_c2, isClosed) => {
            await Promise.resolve();
            if (isClosed() || this.secondaryDoc.key) return;
            this.releaseSecondaryEditor();
          });
        }
      }

      const totalItems = files.length;
      const computeOverflowMetrics = () => {
        const viewW = Number(this.scroll?.viewport_size()?.width) || 0;
        const availW = this._availSlotWidth > 0 ? this._availSlotWidth : viewW;
        const boundViewW = viewW > 0 ? viewW : availW;
        const offX = Number(this.scroll?.offset()?.x) || 0;
        let contW = 0;
        let allMeasured = totalItems > 0;
        const bounds: Array<{ left: number; right: number }> = [];
        let cursor = 0;
        for (const ft of files) {
          const k = fileTabKey(ft.path, ft.machine);
          const w = this._tabWidths[k];
          if (typeof w === "number" && w > 0) {
            contW += w + 1;
            bounds.push({ left: cursor, right: cursor + w });
            cursor += w + 1;
          } else {
            allMeasured = false;
            bounds.push({ left: cursor, right: cursor + 120 });
            cursor += 121;
          }
        }
        if (!allMeasured) contW = Math.max(Number(this.scroll?.content_size()?.width) || 0, contW);
        const showStepCtrls = contW > availW + 1 && availW > 0 && totalItems > 1;
        const canScrollLeft = showStepCtrls && offX > 1;
        const canScrollRight = showStepCtrls && offX + boundViewW < contW - 1;
        let estHidden = 0;
        if (showStepCtrls) {
          estHidden = allMeasured
            ? bounds.filter((b) => b.right > offX + boundViewW + 2 || b.left < offX - 2).length
            : Math.max(1, totalItems - Math.max(1, Math.floor((boundViewW / Math.max(1, contW)) * totalItems)));
          if (estHidden === 0) estHidden = 1;
        }
        const sig = `${showStepCtrls ? 1 : 0}:${estHidden}:${canScrollLeft ? 1 : 0}:${canScrollRight ? 1 : 0}`;
        return {
          contW,
          availW,
          boundViewW,
          offX,
          bounds,
          showStepCtrls,
          canScrollLeft,
          canScrollRight,
          estHidden,
          sig,
        };
      };
      this._computeOverflowMetrics = computeOverflowMetrics;
      const ov = computeOverflowMetrics();
      this._lastOverflowSig = ov.sig;

      const schedulePostScrollRefresh = (baselineOffX: number, attemptIdx = 0): void => {
        if (!this._scope || attemptIdx >= POST_SCROLL_DELAYS_MS.length) return;
        this._cancelWheelRefresh?.();
        this._cancelWheelRefresh = this._scope.after(POST_SCROLL_DELAYS_MS[attemptIdx], () => {
          this._cancelWheelRefresh = null;
          const m = this._computeOverflowMetrics?.();
          if (!m) return;
          if (m.sig !== this._lastOverflowSig) {
            this._lastOverflowSig = m.sig;
            this._scope?.notify();
          }
          if (Math.abs(m.offX - baselineOffX) <= 0.5 && attemptIdx + 1 < POST_SCROLL_DELAYS_MS.length) {
            schedulePostScrollRefresh(m.offX, attemptIdx + 1);
          }
        });
      };

      const stepScroll = (dir: number, c2?: Context): void => {
        if (!this.scroll || totalItems <= 1) return;
        const m = computeOverflowMetrics();
        if (m.contW > 0 && m.contW <= m.availW + 1) return;
        let nextIdx = 0;
        if (dir > 0) {
          const clipped = m.bounds.findIndex((b) => b.right > m.offX + m.boundViewW + 2);
          nextIdx =
            this._lastWheelDir === 1 && m.offX === this._lastWheelOffsetX && this._lastStepTargetIdx >= 0
              ? Math.min(totalItems - 1, Math.max(clipped >= 0 ? clipped : totalItems - 1, this._lastStepTargetIdx + 1))
              : clipped >= 0
                ? clipped
                : totalItems - 1;
        } else {
          let lastClipped = 0;
          for (let i = totalItems - 1; i >= 0; i--) {
            if (m.bounds[i].left < m.offX - 2) {
              lastClipped = i;
              break;
            }
          }
          nextIdx =
            this._lastWheelDir === -1 && m.offX === this._lastWheelOffsetX && this._lastStepTargetIdx >= 0
              ? Math.max(0, Math.min(lastClipped, this._lastStepTargetIdx - 1))
              : lastClipped;
        }
        this._lastWheelOffsetX = m.offX;
        this._lastWheelDir = dir;
        this._lastStepTargetIdx = nextIdx;
        this._wheelIdx = nextIdx;
        this.scroll.scroll_to_item(nextIdx);
        c2?.notify?.();
        schedulePostScrollRefresh(m.offX);
      };

      const focusIsFiles = fileStage.focus === "files" || fileStage.mode === "file_full";
      const isFull = fileStage.mode === "file_full";
      const isColSplit = fileStage.mode === "split" && fileStage.splitAxis === "col";
      const compactViewBtns = this._headerWidth < 430;
      const subCount = resolveSubtabChildren(tabId, st).length;
      const mainActiveBackLabel = subCount > 0 ? `${t("subtabs.parentTab")} (+${subCount})` : t("subtabs.parentTab");
      const activeMetaPlace = formatLinkPlace(activeTab.line, activeTab.column);
      const cf = hostCodeFont();

      const findMatches = this.findOpen ? computeFindMatches(this.primaryDoc.spec?.value || "", this.findQuery) : [];
      const safeFindIdx =
        findMatches.length > 0 ? ((this.findIdx % findMatches.length) + findMatches.length) % findMatches.length : 0;

      // 1. Top 34px File Tab Bar (aligns pixel-for-pixel with keep-subtabs on row split)
      const tabBarEl = h_flex()
        .id(`fv-tabbar-${mySlot}`)
        .flex_none()
        .w_full()
        .h(34)
        .px(8)
        .gap(4)
        .items_center()
        .bg(c.chrome)
        .on_size_change((sz: Size, c2: Context) => {
          if (!sz || sz.width <= 0) return;
          const zoom = hostZoom();
          const wLog = Math.round(sz.width / zoom);
          if (Math.abs(wLog - this._headerWidth) > 2) {
            this._headerWidth = wLog;
            c2.notify();
          }
        })
        .when(isFull, (el) => {
          return el.child(
            zedInteractive(
              h_flex()
                .h(24)
                .px(8)
                .mr(4)
                .gap(5)
                .flex_none()
                .items_center()
                .bg(c.raised)
                .border_r(1)
                .border_color(c.borderStrong)
                .tooltip(t("files.backToTerminal"))
                .hover((sh) => sh.bg(c.hover))
                .child(svg(I("chevron-left")).w(12).h(12).flex_none().text_color(c.fg))
                .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.fg).child(mainActiveBackLabel)),
              {
                id: "fv-back-to-term",
                role: "button",
                label: mainActiveBackLabel,
                onClick: (_ev, c2) => {
                  this.returnTerminalFocus(tabId, { backToTerminal: true });
                  c2?.notify?.();
                },
              }
            )
          );
        })
        .child(
          h_flex()
            .id(`fv-tabs-slot-${mySlot}`)
            .flex_1()
            .min_w(0)
            .h_full()
            .items_center()
            .gap(2)
            .on_size_change((sz: Size, c2: Context) => {
              if (!sz || sz.width <= 0) return;
              const zoom = hostZoom();
              const wLog = sz.width / zoom;
              if (Math.abs(wLog - this._availSlotWidth) > 0.5) {
                this._availSlotWidth = wLog;
                const m = computeOverflowMetrics();
                if (m.sig !== this._lastOverflowSig) {
                  this._lastOverflowSig = m.sig;
                  c2.notify();
                }
              }
            })
            .child(
              (() => {
                return zedReorderStrip(h_flex().overflow_x_scroll().flex_1().min_w(0).h_full().gap(1).items_center(), {
                  id: `fv-tabs-strip-${mySlot}`,
                  items: files.map((ft) => ({ key: fileTabKey(ft.path, ft.machine), label: ft.name })),
                  scrollHandle: this.scroll,
                  trackScroll: true,
                  onReorder: (fromKey, toKey, after, c2) => {
                    reorderFileTabs(tabId, fromKey, toKey, after);
                    c2?.notify?.();
                  },
                  onWindowMouseMove: (ev, c2) => {
                    if (!this._dragCandidate && !this._dragActive) return;
                    if (ev.pressed_button !== "left") {
                      this._dragCandidate = null;
                      if (this._dragActive) {
                        this._dragActive = null;
                        c2.notify();
                      }
                      return;
                    }
                    if (this._dragCandidate && !this._dragActive) {
                      if (Math.abs(ev.position.x - this._dragCandidate.startX) / hostZoom() < 6) return;
                      this._dragActive = { key: this._dragCandidate.key, targetKey: null, after: false };
                    }
                    if (this._dragActive && files.length > 1) {
                      const offX = Number(this.scroll?.offset()?.x) || 0;
                      const relX = ev.local_position.x / hostZoom() + offX;
                      const dragIdx = files.findIndex(
                        (ft) => fileTabKey(ft.path, ft.machine) === this._dragActive!.key
                      );
                      let cursor = 0;
                      let nextTarget: string | null = null;
                      let nextAfter = false;
                      for (let idx = 0; idx < files.length; idx++) {
                        const ft = files[idx];
                        const k = fileTabKey(ft.path, ft.machine);
                        const w = this._tabWidths[k] || 110;
                        const inTab = relX <= cursor + w || idx === files.length - 1;
                        if (inTab) {
                          if (k !== this._dragActive.key) {
                            nextTarget = k;
                            if (dragIdx >= 0 && idx === dragIdx + 1) {
                              nextAfter = relX > cursor + Math.min(w * 0.35, 36);
                            } else if (dragIdx >= 0 && idx === dragIdx - 1) {
                              nextAfter = relX >= cursor + w - Math.min(w * 0.35, 36);
                            } else {
                              nextAfter = relX > cursor + w / 2;
                            }
                          }
                          break;
                        }
                        cursor += w + 1;
                      }
                      if (this._dragActive.targetKey !== nextTarget || this._dragActive.after !== nextAfter) {
                        this._dragActive = { ...this._dragActive, targetKey: nextTarget, after: nextAfter };
                        c2.notify();
                      }
                    }
                  },
                  onWindowMouseUp: (_ev, c2) => {
                    const active = this._dragActive;
                    this._dragCandidate = null;
                    this._dragActive = null;
                    if (active) {
                      this._lastDragCommitAt = Date.now();
                      if (active.targetKey && active.targetKey !== active.key) {
                        reorderFileTabs(tabId, active.key, active.targetKey, active.after);
                      }
                    }
                    c2.notify();
                  },
                  onScrollWheel: (ev, c2) => {
                    if (!this.scroll || totalItems <= 1) return;
                    const dx = Number(ev?.delta?.x) || 0;
                    const dy = Number(ev?.delta?.y) || 0;
                    const ldx = Number(ev?.delta_lines?.x) || 0;
                    const ldy = Number(ev?.delta_lines?.y) || 0;
                    const primary = Math.abs(dy) >= Math.abs(dx) ? (dy !== 0 ? dy : ldy) : dx !== 0 ? dx : ldx;
                    if (!primary) return;
                    stepScroll(primary < 0 ? 1 : -1, c2);
                  },
                }).children(
                  files.map((ft, idx) => {
                    const k = fileTabKey(ft.path, ft.machine);
                    const isAct = k === activeKey;
                    const ext = fileExtensionOf(ft.name);
                    const ec = fileExtensionColor(c, ext);
                    const dragLeft = this._dragActive?.targetKey === k && !this._dragActive.after;
                    const dragRight = this._dragActive?.targetKey === k && this._dragActive.after;
                    const draggingSelf = this._dragActive?.key === k;

                    return zedTab(
                      h_flex()
                        .h_full()
                        .flex_none()
                        .pl(9)
                        .pr(6)
                        .gap(6)
                        .items_center()
                        .bg(isAct ? c.raised : c.chrome)
                        .when(draggingSelf, (el) => el.opacity(0.5))
                        .border_b(2)
                        .border_color(isAct ? (focusIsFiles ? c.accent : c.borderStrong) : TRANSPARENT)
                        .when(dragLeft, (el) => el.border_l(2).border_color(c.accent))
                        .when(dragRight, (el) => el.border_r(2).border_color(c.accent))
                        .tooltip(ft.path)
                        .hover((sh) => {
                          if (!isAct) sh.bg(c.hover);
                        })
                        .on_size_change((sz: Size) => {
                          if (!sz || sz.width <= 0) return;
                          const zoom = hostZoom();
                          const wLog = sz.width / zoom;
                          if (Math.abs(wLog - (this._tabWidths[k] ?? -1)) > 0.5) {
                            this._tabWidths[k] = wLog;
                          }
                        })
                        .child(div().text_size(UI.fsMicro).font_semibold().text_color(ec).child(ext))
                        .child(
                          flexTruncateText(ft.name, {
                            size: UI.fsMeta,
                            weight: isAct ? "semibold" : "medium",
                            color: isAct ? c.fg : c.muted,
                            flex: false,
                            maxW: 150,
                            childEl: div()
                              .when(ft.preview, (el) => el.italic())
                              .text_size(UI.fsMeta)
                              .when(isAct, (el) => el.font_semibold())
                              .when(!isAct, (el) => el.font_medium())
                              .text_color(isAct ? c.fg : c.muted)
                              .truncate()
                              .child(ft.name),
                          })
                        )
                        .child(
                          zedIconBtn(c, {
                            id: `fv-tab-close-${mySlot}-${idx}`,
                            icon: "x",
                            tip: t("common.close"),
                            size: 18,
                            iconSize: 11,
                            quiet: true,
                            onMouseDown: (_e, c2) => c2.stop_propagation(),
                            onClick: (_e, c2) => {
                              c2.stop_propagation();
                              const nextStage = closeFileTab(tabId, ft.path, ft.machine);
                              if (nextStage.files.length === 0) this.returnTerminalFocus(tabId);
                              c2.notify();
                            },
                          })
                        ),
                      {
                        id: `fv-tab-${mySlot}-${idx}`,
                        label: ft.name,
                        selected: isAct,
                        onMouseDownLeft: (ev, c2) => {
                          this._dragCandidate = { key: k, startX: ev.position.x, startY: ev.position.y };
                          if (ev.click_count >= 2 && ft.preview) {
                            pinFileTab(tabId, ft.path, ft.machine);
                            c2.notify();
                          }
                        },
                        onMiddleClick: (_ev, c2) => {
                          const nextStage = closeFileTab(tabId, ft.path, ft.machine);
                          if (nextStage.files.length === 0) this.returnTerminalFocus(tabId);
                          c2.notify();
                        },
                        onClick: (_ev, c2) => {
                          if (Date.now() - this._lastDragCommitAt < 120) return;
                          activateFileTab(tabId, ft.path, ft.machine, { focusFiles: true });
                          this.focusHandle?.focus();
                          c2.notify();
                        },
                        onDoubleClick: (_ev, c2) => {
                          if (Date.now() - this._lastDragCommitAt < 120) return;
                          if (ft.preview) pinFileTab(tabId, ft.path, ft.machine);
                          else activateFileTab(tabId, ft.path, ft.machine, { focusFiles: true });
                          this.focusHandle?.focus();
                          c2.notify();
                        },
                      }
                    );
                  })
                );
              })()
            )
            .when(ov.showStepCtrls, (el) => {
              return el.child(
                h_flex()
                  .id(`fv-overflow-${mySlot}`)
                  .flex_none()
                  .h_full()
                  .items_center()
                  .gap(2)
                  .child(div().h(16).mx(2).border_l(1).border_color(c.border))
                  .child(
                    zedInteractive(
                      h_flex()
                        .h(20)
                        .px(6)
                        .items_center()
                        .bg(c.raised)
                        .tooltip(t("files.openFilesSwitch"))
                        .hover((sh) => sh.bg(c.hover))
                        .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.fg).child(`+${ov.estHidden}`)),
                      {
                        id: `fv-ov-count-${mySlot}`,
                        role: "button",
                        label: `+${ov.estHidden}`,
                        stopProp: true,
                        onMouseDownLeft: (ev) => {
                          this._ovPickerPress = capturePopupTriggerPress(`fv-ov-count-${mySlot}`, ev);
                        },
                        onClick: (_ev, c2) => {
                          const press = this._ovPickerPress || { bounds: null, suppressOpen: false };
                          this._ovPickerPress = null;
                          if (press.suppressOpen) return;
                          toggleAnchoredPopup({
                            triggerId: `fv-ov-count-${mySlot}`,
                            pressState: press,
                            mod: "keep-file-picker",
                            props: { tabId, mode: "stage" },
                            width: 280,
                            align: "right",
                          });
                          c2.notify();
                        },
                      }
                    )
                  )
                  .child(
                    zedIconBtn(c, {
                      id: `fv-ov-left-${mySlot}`,
                      icon: "chevron-left",
                      tip: t("subtabs.scrollLeftTip"),
                      size: 20,
                      iconSize: 12,
                      quiet: !ov.canScrollLeft,
                      disabled: !ov.canScrollLeft,
                      onClick: (_ev, c2) => stepScroll(-1, c2),
                    })
                  )
                  .child(
                    zedIconBtn(c, {
                      id: `fv-ov-right-${mySlot}`,
                      icon: "chevron-right",
                      tip: t("subtabs.scrollRightTip"),
                      size: 20,
                      iconSize: 12,
                      quiet: !ov.canScrollRight,
                      disabled: !ov.canScrollRight,
                      onClick: (_ev, c2) => stepScroll(1, c2),
                    })
                  )
              );
            })
            .child(
              zedIconBtn(c, {
                id: `fv-add-tab-${mySlot}`,
                icon: "plus",
                tip: t("files.addFileTab"),
                size: 22,
                iconSize: 12,
                onClick: (_ev, c2) => this.toggleBrowseFilesPanel(tabId, c2),
              })
            )
        )
        .child(
          h_flex()
            .id(`fv-view-ctrls-${mySlot}`)
            .flex_none()
            .gap(2)
            .items_center()
            .child(
              (() => {
                const splitAct = fileStage.mode === "split";
                return zedTab(
                  h_flex()
                    .h(24)
                    .px(compactViewBtns ? 6 : 8)
                    .gap(4)
                    .flex_none()
                    .items_center()
                    .bg(splitAct ? c.selected : TRANSPARENT)
                    .border_b(2)
                    .border_color(splitAct ? c.accent : TRANSPARENT)
                    .hover((sh) => {
                      if (!splitAct) sh.bg(c.hover);
                    })
                    .tooltip(t("files.splitView"))
                    .child(
                      svg(I(isColSplit ? "panel-bottom" : "panel-right"))
                        .w(12)
                        .h(12)
                        .flex_none()
                        .text_color(splitAct ? c.accentText : c.muted)
                    )
                    .when(!compactViewBtns, (el) =>
                      el.child(
                        div()
                          .text_size(UI.fsSub)
                          .when(splitAct, (lbl) => lbl.font_semibold())
                          .when(!splitAct, (lbl) => lbl.font_medium())
                          .text_color(splitAct ? c.fg : c.muted)
                          .child(t("files.splitView"))
                      )
                    ),
                  {
                    id: `fv-mode-split-${mySlot}`,
                    label: t("files.splitView"),
                    selected: splitAct,
                    stopProp: true,
                    onClick: (_ev, c2) => {
                      setFileStageMode(tabId, "split");
                      c2.notify();
                    },
                  }
                );
              })()
            )
            .child(
              zedTab(
                h_flex()
                  .h(24)
                  .px(compactViewBtns ? 6 : 8)
                  .gap(4)
                  .flex_none()
                  .items_center()
                  .bg(isFull ? c.selected : TRANSPARENT)
                  .border_b(2)
                  .border_color(isFull ? c.accent : TRANSPARENT)
                  .hover((sh) => {
                    if (!isFull) sh.bg(c.hover);
                  })
                  .tooltip(t("files.fullView"))
                  .child(
                    svg(I("arrow-up-right"))
                      .w(12)
                      .h(12)
                      .flex_none()
                      .text_color(isFull ? c.accentText : c.muted)
                  )
                  .when(!compactViewBtns, (el) =>
                    el.child(
                      div()
                        .text_size(UI.fsSub)
                        .when(isFull, (lbl) => lbl.font_semibold())
                        .when(!isFull, (lbl) => lbl.font_medium())
                        .text_color(isFull ? c.fg : c.muted)
                        .child(t("files.fullView"))
                    )
                  ),
                {
                  id: `fv-mode-full-${mySlot}`,
                  label: t("files.fullView"),
                  selected: isFull,
                  stopProp: true,
                  onClick: (_ev, c2) => {
                    setFileStageMode(tabId, "file_full");
                    this.focusHandle?.focus();
                    c2.notify();
                  },
                }
              )
            )
            .child(div().h(14).mx(2).border_l(1).border_color(c.borderSubtle))
            .child(
              zedIconBtn(c, {
                id: `fv-minimize-${mySlot}`,
                icon: "x",
                tip: t("files.closePreview"),
                size: 22,
                iconSize: 12,
                quiet: true,
                onClick: (_ev, c2) => {
                  this.returnTerminalFocus(tabId, { backToTerminal: true });
                  c2.notify();
                },
              })
            )
        );

      const showHostPill = activeTab.machine !== null || getDaemonPeers().length > 0;
      const spFolder = (allSpaces.find((sp) => sp?.tabs?.some((tb) => tb?.id === tabId))?.folder || "").replace(
        /[\\/]+$/,
        ""
      );
      const relDisplayPath =
        spFolder && activeTab.path.startsWith(`${spFolder}/`)
          ? activeTab.path.slice(spFolder.length + 1)
          : activeTab.path;

      // 2. Second-row File Toolbar (path breadcrumb + find / md / wrap / compare / split-axis)
      const toolbarEl = h_flex()
        .id(`fv-toolbar-${mySlot}`)
        .flex_none()
        .w_full()
        .h(32)
        .px(10)
        .gap(8)
        .items_center()
        .justify_between()
        .bg(c.surface)
        .border_b(1)
        .border_color(c.borderSubtle)
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .when(showHostPill, (el) =>
              el.child(
                renderHostPill(c, {
                  id: `fv-host-pill-${mySlot}`,
                  machine: activeTab.machine,
                  online: getMachineHealth(activeTab.machine).online,
                  showLocalIcon: true,
                })
              )
            )
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .tooltip(`${activeTab.path}${activeMetaPlace}`)
                .child(
                  flexTruncateText(`${relDisplayPath}${activeMetaPlace}`, {
                    childEl: div()
                      .when(Boolean(cf.family), (el) => el.font_family(cf.family!))
                      .text_size(UI.fsSub)
                      .text_color(this.primaryDoc.truncated ? c.blocked : c.muted)
                      .truncate()
                      .child(
                        `${relDisplayPath}${activeMetaPlace}${this.primaryDoc.truncated ? ` (${t("files.truncatedSuffix")})` : ""}`
                      ),
                  })
                )
            )
        )
        .child(
          h_flex()
            .flex_none()
            .gap(2)
            .items_center()
            .child(
              zedIconBtn(c, {
                id: `fv-find-toggle-${mySlot}`,
                icon: "search",
                tip: `${t("files.findInFile")} (⌘/Ctrl+F)`,
                active: this.findOpen,
                size: 24,
                iconSize: 13,
                onClick: (_ev, c2) => {
                  if (this.findOpen) this.closeFind(c2);
                  else this.openFind(c2);
                },
              })
            )
            .when(this.primaryDoc.previewMarkdown && Boolean(this.editorState), (el) =>
              el.child(
                zedIconBtn(c, {
                  id: `fv-md-toggle-${mySlot}`,
                  icon: "eye",
                  tip: t("files.renderMarkdown"),
                  active: this.primaryDoc.markdownRendered,
                  size: 24,
                  iconSize: 13,
                  onClick: (_ev, c2) => {
                    this.primaryDoc = {
                      ...this.primaryDoc,
                      markdownRendered: !this.primaryDoc.markdownRendered,
                    };
                    c2.notify();
                  },
                })
              )
            )
            .when(
              Boolean(this.primaryDoc.spec && this.editorState) &&
                !(this.primaryDoc.previewMarkdown && this.primaryDoc.markdownRendered),
              (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: `fv-wrap-toggle-${mySlot}`,
                    icon: "wrap-text",
                    tip: t("files.softWrap"),
                    active: getFileViewerSoftWrap(),
                    size: 24,
                    iconSize: 13,
                    onClick: (_ev, c2) => this.toggleSoftWrap(c2),
                  })
                )
            )
            .child(
              zedIconBtn(c, {
                id: `fv-compare-toggle-${mySlot}`,
                icon: "columns-2",
                tip: t("files.compareSplit"),
                active: fileStage.splitCompare,
                size: 24,
                iconSize: 13,
                onClick: (_ev, c2) => {
                  toggleFileSplitCompare(tabId);
                  c2.notify();
                },
              })
            )
            .when(fileStage.mode === "split", (el) =>
              el.child(
                zedIconBtn(c, {
                  id: `fv-axis-toggle-${mySlot}`,
                  icon: isColSplit ? "panel-right" : "panel-bottom",
                  tip: isColSplit ? t("files.splitRight") : t("files.splitBottom"),
                  active: isColSplit,
                  size: 24,
                  iconSize: 13,
                  onClick: (_ev, c2) => {
                    setFileSplitAxis(tabId, isColSplit ? "row" : "col");
                    c2.notify();
                  },
                })
              )
            )
        );

      // 3. Optional inline Find Bar
      const findBarEl = this.findOpen
        ? h_flex()
            .id(`fv-find-bar-${mySlot}`)
            .flex_none()
            .w_full()
            .h(34)
            .px(10)
            .gap(6)
            .items_center()
            .bg(c.chrome)
            .border_b(1)
            .border_color(c.borderSubtle)
            .child(
              zedInputBar(c, {
                id: `fv-find-input-bar-${mySlot}`,
                input: this.findInput!,
                cx,
                h: 24,
                px: 8,
                flex: true,
                textSize: UI.fsMeta,
                focused: isInputFocused(this.findInput!, cx),
                placeholderIcon: "search",
                placeholderIconSize: 12,
                onKeyDown: (ev, c2) => {
                  const nk = normalizeKey(ev);
                  if (nk.key === "escape" && nk.unmodified) {
                    c2.stop_propagation();
                    this.closeFind(c2);
                  }
                },
              })
            )
            .child(
              div()
                .flex_none()
                .text_size(UI.fsMeta)
                .text_color(findMatches.length > 0 ? c.muted : c.dim)
                .child(
                  this.findQuery.trim()
                    ? findMatches.length > 0
                      ? `${safeFindIdx + 1}/${findMatches.length}`
                      : t("files.findNoMatch")
                    : ""
                )
            )
            .child(
              zedIconBtn(c, {
                id: `fv-find-prev-${mySlot}`,
                icon: "chevron-up",
                tip: t("files.findPrev"),
                size: 22,
                iconSize: 12,
                disabled: findMatches.length === 0,
                onClick: (_ev, c2) => this.stepFind(-1, c2),
              })
            )
            .child(
              zedIconBtn(c, {
                id: `fv-find-next-${mySlot}`,
                icon: "chevron-down",
                tip: t("files.findNext"),
                size: 22,
                iconSize: 12,
                disabled: findMatches.length === 0,
                onClick: (_ev, c2) => this.stepFind(1, c2),
              })
            )
            .child(
              zedIconBtn(c, {
                id: `fv-find-close-${mySlot}`,
                icon: "x",
                tip: t("common.close"),
                size: 22,
                iconSize: 12,
                onClick: (_ev, c2) => this.closeFind(c2),
              })
            )
        : null;

      const renderDocBody = (doc: LoadedDoc, es: EditorState | null, paneId: string, showMd: boolean): Element => {
        if (doc.spec && showMd) {
          return div()
            .id(paneId)
            .flex_1()
            .min_h(0)
            .w_full()
            .px(16)
            .py(12)
            .bg(c.codeBg)
            .text_size(UI.fsControl)
            .text_color(c.fg)
            .child(
              zedMarkdownView({
                id: `fv-md-view-${paneId}`,
                viewKey: `fv-md-${paneId}-${this._primaryGen}`,
                markdown: doc.spec.value,
                label: doc.path || paneId,
                selectable: true,
                scrollable: true,
              })
            );
        }
        // Editor release is deferred past render. Its content still belongs to the old tab.
        if (doc.spec && es) {
          return zedCodeEditor({
            id: paneId,
            editorState: es,
            label: doc.path || paneId,
            fontFamily: cf.family,
            fontSize: cf.size,
            flex: true,
          });
        }
        return div()
          .id(paneId)
          .flex_1()
          .min_h(0)
          .w_full()
          .p(16)
          .bg(c.codeBg)
          .text_size(UI.fsSub)
          .text_color(doc.error ? c.error : c.dim)
          .child(doc.error || t("files.loadingFile"));
      };

      const primaryMdActive = this.primaryDoc.previewMarkdown && this.primaryDoc.markdownRendered;
      const contentEl = fileStage.splitCompare
        ? h_flex()
            .id(`fv-compare-panes-${mySlot}`)
            .flex_1()
            .min_h(0)
            .min_w(0)
            .w_full()
            .child(
              v_flex()
                .id(`fv-pane-left-${mySlot}`)
                .flex_1()
                .min_w(0)
                .min_h(0)
                .h_full()
                .bg(c.codeBg)
                .child(
                  h_flex()
                    .flex_none()
                    .h(26)
                    .px(10)
                    .bg(c.chrome)
                    .items_center()
                    .child(flexTruncateText(activeTab.name, { size: UI.fsMeta, weight: "medium", color: c.fg }))
                )
                .child(renderDocBody(this.primaryDoc, this.editorState, `fv-body-primary-${mySlot}`, primaryMdActive))
            )
            .child(
              v_flex()
                .id(`fv-pane-right-${mySlot}`)
                .flex_1()
                .min_w(0)
                .min_h(0)
                .h_full()
                .bg(c.codeBg)
                .border_l(1)
                .border_color(c.border)
                .child(
                  h_flex()
                    .flex_none()
                    .h(26)
                    .px(10)
                    .gap(6)
                    .bg(c.chrome)
                    .items_center()
                    .justify_between()
                    .child(
                      zedInteractive(
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .h(22)
                          .px(6)
                          .gap(5)
                          .items_center()
                          .hover((sh) => sh.bg(c.hover))
                          .tooltip(t("files.comparePickSecond"))
                          .child(
                            flexTruncateText(secTab?.name || t("files.comparePickSecond"), {
                              size: UI.fsMeta,
                              weight: "medium",
                              color: c.muted,
                            })
                          )
                          .child(svg(I("chevron-down")).w(11).h(11).flex_none().text_color(c.dim)),
                        {
                          id: `fv-sec-picker-trigger-${mySlot}`,
                          role: "button",
                          label: secTab?.name || t("files.comparePickSecond"),
                          onMouseDownLeft: (ev) => {
                            this._secTriggerPress = capturePopupTriggerPress(`fv-sec-picker-trigger-${mySlot}`, ev);
                          },
                          onClick: (_ev, c2) => {
                            const press = this._secTriggerPress || { bounds: null, suppressOpen: false };
                            this._secTriggerPress = null;
                            if (press.suppressOpen) return;
                            toggleAnchoredPopup({
                              triggerId: `fv-sec-picker-trigger-${mySlot}`,
                              pressState: press,
                              mod: "keep-file-picker",
                              props: { tabId, mode: "secondary" },
                              width: 280,
                              align: "left",
                            });
                            c2.notify();
                          },
                        }
                      )
                    )
                    .child(
                      zedIconBtn(c, {
                        id: `fv-compare-close-${mySlot}`,
                        icon: "x",
                        tip: t("common.close"),
                        size: 20,
                        iconSize: 11,
                        quiet: true,
                        onClick: (_ev, c2) => {
                          toggleFileSplitCompare(tabId);
                          c2.notify();
                        },
                      })
                    )
                )
                .child(renderDocBody(this.secondaryDoc, this.secondaryEditorState, `fv-body-sec-${mySlot}`, false))
            )
        : renderDocBody(this.primaryDoc, this.editorState, `fv-body-primary-${mySlot}`, primaryMdActive);

      const headerOwnsFileTabs = getHeaderSubtabsMode() === "header";
      return zedInteractive(
        v_flex()
          .size_full()
          .min_w(0)
          .min_h(0)
          .bg(c.surface)
          .overflow_hidden()
          .when(!headerOwnsFileTabs, (el) => el.child(tabBarEl))
          .child(toolbarEl)
          .when(Boolean(findBarEl), (el) => el.child(findBarEl!))
          .child(contentEl),
        {
          id: `keep-file-viewer-${mySlot}`,
          role: "region",
          label: activeTab.name,
          focused: focusIsFiles,
          focusHandle: this.focusHandle,
          cursorPointer: false,
          onClick: (_ev, c2) => {
            this._focusPendingOnLoad = false;
            this.cancelViewerFocusTimer();
            if (fileStage.focus !== "files") setFileStageFocus(tabId, "files");
            this.focusHandle?.focus();
            c2?.notify?.();
          },
          onFocus: () => {
            if (fileStage.focus !== "files") setFileStageFocus(tabId, "files");
            this.focusHandle?.focus();
          },
          onBlur: (c2) => {
            this._focusPendingOnLoad = false;
            this.cancelViewerFocusTimer();
            if (fileStage.focus === "files") {
              this.editorState?.blur?.();
              this.secondaryEditorState?.blur?.();
              this.findInput?.blur?.();
              setFileStageFocus(tabId, "terminal");
              c2?.notify?.();
            }
          },
          onMouseDownLeft: () => {
            if (fileStage.focus !== "files") {
              setFileStageFocus(tabId, "files");
            }
          },
          onMouseDownOut: (ev, c2) => {
            if (fileStage.mode === "file_full") {
              // A focus still queued for the opening file would ignore what was pressed.
              this._focusPendingOnLoad = false;
              this.cancelViewerFocusTimer();
              keepKeyboardAfterPress(
                this._scope,
                this.focusHandle,
                ev,
                () =>
                  this.wasVisible &&
                  !isInputFocused(this.findInput) &&
                  !isProjectHomeOpen(getState()) &&
                  this.activeTabId() === tabId &&
                  getThreadFileStage(tabId).mode === "file_full"
              );
              return;
            }
            const popupOpen = Boolean((shared("keep.activePopup") as Record<string, any> | null)?.open);
            if (popupOpen) return;
            this._focusPendingOnLoad = false;
            this.cancelViewerFocusTimer();
            if (fileStage.focus === "files") {
              this.editorState?.blur?.();
              this.secondaryEditorState?.blur?.();
              this.findInput?.blur?.();
              setFileStageFocus(tabId, "terminal");
              c2.notify();
            }
          },
          onKeyDown: (ev, c2) => {
            const nk = normalizeKey(ev);
            if ((nk.key === "f" && (ev.modifiers?.platform || ev.modifiers?.control)) || false) {
              c2.stop_propagation();
              this.openFind(c2);
              return;
            }
            if (nk.key === "escape" && nk.unmodified) {
              c2?.stop_propagation?.();
              if (this.findOpen) {
                this.closeFind(c2);
              } else {
                this.returnTerminalFocus(tabId);
                c2?.notify?.();
              }
            }
          },
        }
      );
    }, this._scope);
  }
}
