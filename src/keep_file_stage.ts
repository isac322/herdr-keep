// Shared state helpers for the main-stage file viewer (Option 1) and session subtab ordering.
// Imports only "herdr" so terminal link handlers (link.ts, no gpui-kit runtime) can use it directly.
import { setShared, shared } from "herdr";

export const FILE_STAGE_KEY = "keep.fileStage";
export const SUBTAB_ORDER_KEY = "keep.subtabOrder";
export const SUBTABS_RESOLVED_MODE_KEY = "keep.subtabsResolvedMode";
export const HEADER_BOUNDS_KEY = "keep.headerBounds";

export type FileStageMode = "terminal_full" | "split" | "file_full";
export type FileSplitAxis = "row" | "col";
export type FileStageFocus = "terminal" | "files";

export interface OpenFileTab {
  path: string;
  name: string;
  machine: string | null;
  line: number | null;
  column: number | null;
  revealNonce: number;
  preview: boolean;
}

export interface ThreadFileStage {
  files: OpenFileTab[];
  splitFiles: string[];
  activePath: string | null;
  activeMachine: string | null;
  activeSplitPath: string | null;
  activeSplitMachine: string | null;
  mode: FileStageMode;
  splitAxis: FileSplitAxis;
  focus: FileStageFocus;
  focusNonce: number;
  splitCompare: boolean;
  secondaryPath: string | null;
  secondaryMachine: string | null;
}

export type FileStageStore = Record<string, ThreadFileStage>;
export type SubtabOrderStore = Record<string, string[]>;

let _revealSeq = 0;
function nextRevealNonce(): number {
  _revealSeq = (_revealSeq + 1) % 1_000_000_000;
  return Date.now() * 1000 + (_revealSeq % 1000);
}

let _focusSeq = 0;
function nextFocusNonce(): number {
  _focusSeq = (_focusSeq + 1) % 1_000_000_000;
  return Date.now() * 1000 + (_focusSeq % 1000);
}

export function fileTabKey(path: string, machine?: string | null): string {
  return `${machine || ""}::${path}`;
}

export function fileExtensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() || name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "txt";
}

export function basenameOfPath(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean || filePath;
}

export function emptyThreadFileStage(): ThreadFileStage {
  return {
    files: [],
    splitFiles: [],
    activePath: null,
    activeMachine: null,
    activeSplitPath: null,
    activeSplitMachine: null,
    mode: "terminal_full",
    splitAxis: "row",
    focus: "terminal",
    focusNonce: 0,
    splitCompare: false,
    secondaryPath: null,
    secondaryMachine: null,
  };
}

function normalizeFileTab(raw: unknown): OpenFileTab | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const path = typeof r.path === "string" ? r.path : "";
  if (!path) return null;
  const line = typeof r.line === "number" && Number.isInteger(r.line) && r.line > 0 ? r.line : null;
  const column =
    line !== null && typeof r.column === "number" && Number.isInteger(r.column) && r.column > 0 ? r.column : null;
  return {
    path,
    name: typeof r.name === "string" && r.name ? r.name : basenameOfPath(path),
    machine: typeof r.machine === "string" && r.machine ? r.machine : null,
    line,
    column,
    revealNonce: typeof r.revealNonce === "number" && Number.isFinite(r.revealNonce) ? r.revealNonce : 0,
    preview: r.preview === true,
  };
}

function normalizeThreadStage(raw: unknown): ThreadFileStage {
  const base = emptyThreadFileStage();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const files = Array.isArray(r.files) ? r.files.map(normalizeFileTab).filter((x): x is OpenFileTab => Boolean(x)) : [];
  const mode: FileStageMode =
    files.length === 0
      ? "terminal_full"
      : r.mode === "split" || r.mode === "file_full" || r.mode === "terminal_full"
        ? r.mode
        : "split";
  const splitAxis: FileSplitAxis = r.splitAxis === "col" ? "col" : "row";
  const focus: FileStageFocus =
    mode === "terminal_full" || files.length === 0 ? "terminal" : r.focus === "files" ? "files" : "terminal";
  const rawActivePath = typeof r.activePath === "string" && r.activePath ? r.activePath : null;
  const rawActiveMachine = typeof r.activeMachine === "string" && r.activeMachine ? r.activeMachine : null;
  const activeHit =
    (rawActivePath ? files.find((f) => f.path === rawActivePath && (f.machine ?? null) === rawActiveMachine) : null) ||
    files[0] ||
    null;

  const rawSecPath = typeof r.secondaryPath === "string" && r.secondaryPath ? r.secondaryPath : null;
  const rawSecMachine = typeof r.secondaryMachine === "string" && r.secondaryMachine ? r.secondaryMachine : null;
  const secHit = rawSecPath
    ? files.find((f) => f.path === rawSecPath && (f.machine ?? null) === rawSecMachine) || null
    : null;

  const validKeys = new Set(files.map((f) => fileTabKey(f.path, f.machine)));
  const rawSplit = Array.isArray(r.splitFiles)
    ? r.splitFiles.filter((x): x is string => typeof x === "string" && validKeys.has(x))
    : [];
  const splitFiles =
    mode === "split" && rawSplit.length === 0 && activeHit ? [fileTabKey(activeHit.path, activeHit.machine)] : rawSplit;
  const rawSplitPath = typeof r.activeSplitPath === "string" && r.activeSplitPath ? r.activeSplitPath : null;
  const rawSplitMachine =
    typeof r.activeSplitMachine === "string" && r.activeSplitMachine ? r.activeSplitMachine : null;
  const splitHit =
    (rawSplitPath
      ? files.find(
          (f) =>
            f.path === rawSplitPath &&
            (f.machine ?? null) === rawSplitMachine &&
            splitFiles.includes(fileTabKey(f.path, f.machine))
        )
      : null) ||
    (splitFiles.length > 0 ? files.find((f) => splitFiles.includes(fileTabKey(f.path, f.machine))) || null : null);

  return {
    files,
    splitFiles,
    activePath: activeHit?.path ?? null,
    activeMachine: activeHit?.machine ?? null,
    activeSplitPath: splitHit?.path ?? null,
    activeSplitMachine: splitHit?.machine ?? null,
    mode,
    splitAxis,
    focus,
    focusNonce: typeof r.focusNonce === "number" && Number.isFinite(r.focusNonce) ? r.focusNonce : 0,
    splitCompare: r.splitCompare === true && files.length > 0,
    secondaryPath: secHit?.path ?? null,
    secondaryMachine: secHit?.machine ?? null,
  };
}

export function readFileStageStore(): FileStageStore {
  const raw = shared(FILE_STAGE_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: FileStageStore = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k) continue;
    const norm = normalizeThreadStage(v);
    if (norm.files.length > 0 || norm.splitAxis !== "row" || norm.mode !== "terminal_full") {
      out[k] = norm;
    }
  }
  return out;
}

export function getThreadFileStage(tabId: string | null | undefined): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const store = readFileStageStore();
  return store[tabId] || emptyThreadFileStage();
}

function writeThreadFileStage(tabId: string, next: ThreadFileStage): ThreadFileStage {
  const store = readFileStageStore();
  if (next.files.length === 0 && next.splitAxis === "row" && next.mode === "terminal_full") {
    if (tabId in store) {
      delete store[tabId];
      setShared(FILE_STAGE_KEY, store);
    }
    return next;
  }
  store[tabId] = next;
  setShared(FILE_STAGE_KEY, store);
  return next;
}

export function reorderListItems<T>(
  list: T[],
  fromKey: string,
  toKey: string,
  after: boolean,
  keyOf: (item: T) => string
): T[] {
  if (!fromKey || !toKey || fromKey === toKey) return list;
  const fromIdx = list.findIndex((item) => keyOf(item) === fromKey);
  if (fromIdx < 0) return list;
  const next = [...list];
  const [moved] = next.splice(fromIdx, 1);
  const toIdx = next.findIndex((item) => keyOf(item) === toKey);
  if (toIdx < 0) return list;
  next.splice(after ? toIdx + 1 : toIdx, 0, moved);
  return next;
}

export function openFileInStage(
  tabId: string,
  entry: {
    path: string;
    name?: string;
    machine?: string | null;
    line?: number | null;
    column?: number | null;
    preview?: boolean;
    switchMode?: "split_if_terminal" | "split" | "file_full" | "keep";
    focusFiles?: boolean;
  }
): ThreadFileStage {
  if (!tabId || !entry.path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  const machine = entry.machine ?? null;
  const name = entry.name || basenameOfPath(entry.path);
  const line = typeof entry.line === "number" && Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null;
  const column =
    line !== null && typeof entry.column === "number" && Number.isInteger(entry.column) && entry.column > 0
      ? entry.column
      : null;
  const preview = entry.preview === true;

  const existingIdx = cur.files.findIndex((f) => f.path === entry.path && (f.machine ?? null) === machine);
  const files = [...cur.files];
  if (existingIdx >= 0) {
    const prevTab = files[existingIdx];
    files[existingIdx] = {
      ...prevTab,
      name,
      preview: entry.preview === false ? false : prevTab.preview && preview,
      line: line !== null ? line : prevTab.line,
      column: line !== null ? column : prevTab.column,
      revealNonce: line !== null ? nextRevealNonce() : prevTab.revealNonce,
    };
  } else {
    const newTab: OpenFileTab = {
      path: entry.path,
      name,
      machine,
      line,
      column,
      revealNonce: line !== null ? nextRevealNonce() : 0,
      preview,
    };
    const previewIdx = preview ? files.findIndex((f) => f.preview) : -1;
    if (previewIdx >= 0) {
      files[previewIdx] = newTab;
    } else {
      files.push(newTab);
    }
  }

  let nextMode: FileStageMode = cur.mode;
  const sw = entry.switchMode ?? "file_full";
  if (sw === "file_full") nextMode = "file_full";
  else if (sw === "split") nextMode = "split";
  else if (sw === "split_if_terminal" && cur.mode === "terminal_full") nextMode = "split";
  const key = fileTabKey(entry.path, machine);
  let nextSplitFiles = cur.splitFiles;
  let nextActiveSplitPath = cur.activeSplitPath;
  let nextActiveSplitMachine = cur.activeSplitMachine;
  if (nextMode === "split") {
    if (!nextSplitFiles.includes(key)) nextSplitFiles = [...nextSplitFiles, key];
    nextActiveSplitPath = entry.path;
    nextActiveSplitMachine = machine;
  } else if (nextMode === "file_full" && nextSplitFiles.includes(key)) {
    nextSplitFiles = nextSplitFiles.filter((k) => k !== key);
    if (nextActiveSplitPath === entry.path && (nextActiveSplitMachine ?? null) === machine) {
      const rem = files.find((f) => nextSplitFiles.includes(fileTabKey(f.path, f.machine))) || null;
      nextActiveSplitPath = rem?.path ?? null;
      nextActiveSplitMachine = rem?.machine ?? null;
    }
  }

  const nextFocus: FileStageFocus =
    nextMode === "terminal_full" ? "terminal" : entry.focusFiles === false ? cur.focus : "files";
  const nextFocusVal = nextMode !== "terminal_full" && entry.focusFiles !== false ? nextFocusNonce() : cur.focusNonce;

  return writeThreadFileStage(tabId, {
    ...cur,
    files,
    splitFiles: nextSplitFiles,
    activePath: entry.path,
    activeMachine: machine,
    activeSplitPath: nextActiveSplitPath,
    activeSplitMachine: nextActiveSplitMachine,
    mode: nextMode,
    focus: nextFocus,
    focusNonce: nextFocusVal,
  });
}

export function pinFileTab(tabId: string, path: string, machine: string | null = null): ThreadFileStage {
  if (!tabId || !path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  let changed = false;
  const files = cur.files.map((f) => {
    if (f.path === path && (f.machine ?? null) === (machine ?? null) && f.preview) {
      changed = true;
      return { ...f, preview: false };
    }
    return f;
  });
  if (!changed && cur.activePath === path && (cur.activeMachine ?? null) === (machine ?? null)) return cur;
  return writeThreadFileStage(tabId, {
    ...cur,
    files,
    activePath: path,
    activeMachine: machine ?? null,
    mode: cur.mode === "terminal_full" ? "split" : cur.mode,
    focus: "files",
    focusNonce: nextFocusNonce(),
  });
}

export function activateFileTab(
  tabId: string,
  path: string,
  machine: string | null = null,
  options?: { ensureVisible?: boolean; focusFiles?: boolean }
): ThreadFileStage {
  if (!tabId || !path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  const hit = cur.files.find((f) => f.path === path && (f.machine ?? null) === (machine ?? null));
  if (!hit) return cur;
  const ensureVisible = options?.ensureVisible !== false;
  const k = fileTabKey(hit.path, hit.machine);
  const inSplit = cur.splitFiles.includes(k);
  const nextMode: FileStageMode = inSplit ? "split" : ensureVisible ? "file_full" : cur.mode;
  const nextFocus: FileStageFocus =
    nextMode === "terminal_full" ? "terminal" : options?.focusFiles === false ? cur.focus : "files";
  const nextFocusVal =
    nextMode !== "terminal_full" && options?.focusFiles !== false ? nextFocusNonce() : cur.focusNonce;
  return writeThreadFileStage(tabId, {
    ...cur,
    activePath: hit.path,
    activeMachine: hit.machine ?? null,
    activeSplitPath: inSplit ? hit.path : cur.activeSplitPath,
    activeSplitMachine: inSplit ? (hit.machine ?? null) : cur.activeSplitMachine,
    mode: nextMode,
    focus: nextFocus,
    focusNonce: nextFocusVal,
  });
}

export function closeFileTab(tabId: string, path: string, machine: string | null = null): ThreadFileStage {
  if (!tabId || !path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  const idx = cur.files.findIndex((f) => f.path === path && (f.machine ?? null) === (machine ?? null));
  if (idx < 0) return cur;
  const files = cur.files.filter((_, i) => i !== idx);
  if (files.length === 0) {
    return writeThreadFileStage(tabId, {
      ...cur,
      files: [],
      activePath: null,
      activeMachine: null,
      mode: "terminal_full",
      focus: "terminal",
      splitCompare: false,
      secondaryPath: null,
      secondaryMachine: null,
    });
  }
  const closingActive = cur.activePath === path && (cur.activeMachine ?? null) === (machine ?? null);
  const nextActive = closingActive ? files[Math.min(idx, files.length - 1)] : null;
  const finalActivePath = closingActive ? (nextActive?.path ?? null) : cur.activePath;
  const finalActiveMachine = closingActive ? (nextActive?.machine ?? null) : cur.activeMachine;
  const finalActiveKey = finalActivePath ? fileTabKey(finalActivePath, finalActiveMachine) : "";

  let nextSecPath = cur.secondaryPath;
  let nextSecMachine = cur.secondaryMachine;
  const secMatchesClosed = nextSecPath === path && (nextSecMachine ?? null) === (machine ?? null);
  const secMatchesActive =
    Boolean(nextSecPath) && Boolean(finalActiveKey) && fileTabKey(nextSecPath!, nextSecMachine) === finalActiveKey;
  if (secMatchesClosed || secMatchesActive) {
    const alt = files.find((f) => fileTabKey(f.path, f.machine) !== finalActiveKey) || null;
    nextSecPath = alt?.path ?? null;
    nextSecMachine = alt?.machine ?? null;
  }
  const nextCompare = cur.splitCompare && files.length >= 2;
  const closedKey = fileTabKey(path, machine);
  const nextSplitFiles = cur.splitFiles.filter((k) => k !== closedKey);
  const nextMode: FileStageMode = cur.mode === "split" && nextSplitFiles.length === 0 ? "terminal_full" : cur.mode;
  const prevSplitStillOpen =
    cur.activeSplitPath &&
    nextSplitFiles.includes(fileTabKey(cur.activeSplitPath, cur.activeSplitMachine)) &&
    files.some((f) => f.path === cur.activeSplitPath && (f.machine ?? null) === (cur.activeSplitMachine ?? null));
  const nextSplitHit = prevSplitStillOpen
    ? { path: cur.activeSplitPath!, machine: cur.activeSplitMachine ?? null }
    : nextSplitFiles.length > 0
      ? files.find((f) => nextSplitFiles.includes(fileTabKey(f.path, f.machine))) || null
      : null;
  const alignedActivePath = nextMode === "split" && nextSplitHit ? nextSplitHit.path : finalActivePath;
  const alignedActiveMachine =
    nextMode === "split" && nextSplitHit ? (nextSplitHit.machine ?? null) : finalActiveMachine;
  return writeThreadFileStage(tabId, {
    ...cur,
    files,
    splitFiles: nextSplitFiles,
    mode: nextMode,
    activePath: alignedActivePath,
    activeMachine: alignedActiveMachine,
    activeSplitPath: nextSplitHit?.path ?? null,
    activeSplitMachine: nextSplitHit?.machine ?? null,
    splitCompare: nextCompare,
    secondaryPath: nextSecPath,
    secondaryMachine: nextSecMachine,
  });
}

export function closeAllFileTabs(tabId: string): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const cur = getThreadFileStage(tabId);
  if (cur.files.length === 0 && cur.mode === "terminal_full") return cur;
  return writeThreadFileStage(tabId, {
    ...cur,
    files: [],
    activePath: null,
    activeMachine: null,
    mode: "terminal_full",
    focus: "terminal",
    splitCompare: false,
    secondaryPath: null,
    secondaryMachine: null,
  });
}

export function reorderFileTabs(tabId: string, fromKey: string, toKey: string, after: boolean): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const cur = getThreadFileStage(tabId);
  const files = reorderListItems(cur.files, fromKey, toKey, after, (f) => fileTabKey(f.path, f.machine));
  if (files === cur.files) return cur;
  return writeThreadFileStage(tabId, { ...cur, files });
}

export function setFileStageMode(tabId: string, mode: FileStageMode): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const cur = getThreadFileStage(tabId);
  const effective: FileStageMode = cur.files.length === 0 ? "terminal_full" : mode;
  const focus: FileStageFocus = effective === "terminal_full" ? "terminal" : "files";

  let splitFiles = cur.splitFiles;
  let activeSplitPath = cur.activeSplitPath;
  let activeSplitMachine = cur.activeSplitMachine;
  let activePath = cur.activePath;
  let activeMachine = cur.activeMachine;

  if (effective === "split" && splitFiles.length === 0 && cur.files.length > 0) {
    const target =
      cur.files.find((f) => f.path === cur.activePath && (f.machine ?? null) === cur.activeMachine) || cur.files[0];
    splitFiles = [fileTabKey(target.path, target.machine)];
    activeSplitPath = target.path;
    activeSplitMachine = target.machine ?? null;
  } else if (effective === "file_full" && splitFiles.length > 0) {
    const activeSplit =
      cur.files.find((f) => f.path === cur.activeSplitPath && (f.machine ?? null) === cur.activeSplitMachine) ||
      cur.files.find((f) => splitFiles.includes(fileTabKey(f.path, f.machine))) ||
      null;
    splitFiles = [];
    activeSplitPath = null;
    activeSplitMachine = null;
    if (activeSplit) {
      activePath = activeSplit.path;
      activeMachine = activeSplit.machine ?? null;
    }
  }

  if (
    cur.mode === effective &&
    cur.focus === focus &&
    splitFiles === cur.splitFiles &&
    activeSplitPath === cur.activeSplitPath &&
    activePath === cur.activePath
  ) {
    return cur;
  }
  return writeThreadFileStage(tabId, {
    ...cur,
    mode: effective,
    focus,
    focusNonce: focus === "files" ? nextFocusNonce() : cur.focusNonce,
    splitFiles,
    activeSplitPath,
    activeSplitMachine,
    activePath,
    activeMachine,
  });
}

export function setFileSplitAxis(tabId: string, axis: FileSplitAxis): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const cur = getThreadFileStage(tabId);
  const nextMode: FileStageMode = cur.files.length > 0 ? "split" : cur.mode;
  if (cur.splitAxis === axis && cur.mode === nextMode) return cur;
  return writeThreadFileStage(tabId, {
    ...cur,
    splitAxis: axis,
    mode: nextMode,
    focus: "files",
    focusNonce: nextMode !== "terminal_full" ? nextFocusNonce() : cur.focusNonce,
  });
}

export function setFileStageFocus(tabId: string, focus: FileStageFocus): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const cur = getThreadFileStage(tabId);
  const effective: FileStageFocus = cur.files.length === 0 || cur.mode === "terminal_full" ? "terminal" : focus;
  if (cur.focus === effective) return cur;
  return writeThreadFileStage(tabId, {
    ...cur,
    focus: effective,
    focusNonce: effective === "files" && cur.focus !== "files" ? nextFocusNonce() : cur.focusNonce,
  });
}

export function toggleFileSplitCompare(tabId: string): ThreadFileStage {
  if (!tabId) return emptyThreadFileStage();
  const cur = getThreadFileStage(tabId);
  const nextOn = !cur.splitCompare;
  let secPath = cur.secondaryPath;
  let secMachine = cur.secondaryMachine;
  if (nextOn) {
    const validExisting = secPath && cur.files.some((f) => f.path === secPath && (f.machine ?? null) === secMachine);
    if (!validExisting) {
      const alt =
        cur.files.find((f) => f.path !== cur.activePath || (f.machine ?? null) !== cur.activeMachine) || cur.files[0];
      secPath = alt?.path ?? null;
      secMachine = alt?.machine ?? null;
    }
  }
  return writeThreadFileStage(tabId, {
    ...cur,
    splitCompare: nextOn,
    secondaryPath: secPath,
    secondaryMachine: secMachine,
    focus: "files",
  });
}

export function setSecondaryFileTab(tabId: string, path: string, machine: string | null = null): ThreadFileStage {
  if (!tabId || !path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  return writeThreadFileStage(tabId, {
    ...cur,
    splitCompare: true,
    secondaryPath: path,
    secondaryMachine: machine ?? null,
    focus: "files",
  });
}

export function splitFileTab(
  tabId: string,
  path: string,
  machine: string | null = null,
  axis: FileSplitAxis = "row"
): ThreadFileStage {
  if (!tabId || !path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  const hit = cur.files.find((f) => f.path === path && (f.machine ?? null) === (machine ?? null));
  if (!hit) return cur;
  const k = fileTabKey(hit.path, hit.machine);
  const splitFiles = cur.splitFiles.includes(k) ? cur.splitFiles : [...cur.splitFiles, k];
  return writeThreadFileStage(tabId, {
    ...cur,
    splitFiles,
    activePath: hit.path,
    activeMachine: hit.machine ?? null,
    activeSplitPath: hit.path,
    activeSplitMachine: hit.machine ?? null,
    mode: "split",
    splitAxis: axis,
    focus: "files",
  });
}

export function unsplitFileTab(tabId: string, path: string, machine: string | null = null): ThreadFileStage {
  if (!tabId || !path) return getThreadFileStage(tabId);
  const cur = getThreadFileStage(tabId);
  const k = fileTabKey(path, machine);
  const splitFiles = cur.splitFiles.filter((x) => x !== k);
  const nextSplitHit =
    splitFiles.length > 0 ? cur.files.find((f) => splitFiles.includes(fileTabKey(f.path, f.machine))) || null : null;
  const nextMode: FileStageMode = splitFiles.length === 0 ? "file_full" : "split";
  return writeThreadFileStage(tabId, {
    ...cur,
    splitFiles,
    activePath: nextMode === "split" && nextSplitHit ? nextSplitHit.path : path,
    activeMachine: nextMode === "split" && nextSplitHit ? (nextSplitHit.machine ?? null) : (machine ?? null),
    activeSplitPath: nextSplitHit?.path ?? null,
    activeSplitMachine: nextSplitHit?.machine ?? null,
    mode: nextMode,
    focus: "files",
  });
}

export function setHeaderSubtabsMode(mode: "header" | "overlay"): void {
  if (shared(SUBTABS_RESOLVED_MODE_KEY) !== mode) {
    setShared(SUBTABS_RESOLVED_MODE_KEY, mode);
  }
}

export function getHeaderSubtabsMode(): "header" | "overlay" {
  return shared(SUBTABS_RESOLVED_MODE_KEY) === "header" ? "header" : "overlay";
}

export function readSubtabOrderStore(): SubtabOrderStore {
  const raw = shared(SUBTAB_ORDER_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: SubtabOrderStore = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && Array.isArray(v)) {
      out[k] = v.filter((x): x is string => typeof x === "string" && Boolean(x));
    }
  }
  return out;
}

export function applySubtabOrder<T extends { address: string }>(tabId: string | null | undefined, children: T[]): T[] {
  if (!tabId || children.length <= 1) return children;
  const order = readSubtabOrderStore()[tabId];
  if (!order || order.length === 0) return children;
  const rank = new Map<string, number>();
  order.forEach((addr, idx) => {
    rank.set(addr, idx);
  });
  return [...children].sort((a, b) => {
    const ra = rank.has(a.address) ? rank.get(a.address)! : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.address) ? rank.get(b.address)! : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

export function reorderSubtabs(
  tabId: string,
  currentOrderedAddrs: string[],
  fromAddr: string,
  toAddr: string,
  after: boolean
): void {
  if (!tabId || !fromAddr || !toAddr || fromAddr === toAddr) return;
  const nextAddrs = reorderListItems(currentOrderedAddrs, fromAddr, toAddr, after, (a) => a);
  if (nextAddrs === currentOrderedAddrs) return;
  const store = readSubtabOrderStore();
  store[tabId] = nextAddrs;
  setShared(SUBTAB_ORDER_KEY, store);
}

export function pruneDeadFileStages(liveTabIds: Iterable<string>): void {
  const live = new Set(liveTabIds);
  if (live.size === 0) return;

  const fsStore = readFileStageStore();
  let fsChanged = false;
  for (const tabId of Object.keys(fsStore)) {
    if (!live.has(tabId)) {
      delete fsStore[tabId];
      fsChanged = true;
    }
  }
  if (fsChanged) setShared(FILE_STAGE_KEY, fsStore);

  const subStore = readSubtabOrderStore();
  let subChanged = false;
  for (const tabId of Object.keys(subStore)) {
    if (!live.has(tabId)) {
      delete subStore[tabId];
      subChanged = true;
    }
  }
  if (subChanged) setShared(SUBTAB_ORDER_KEY, subStore);
}

export function fileStageSignature(stage: ThreadFileStage): string {
  const filesSig = stage.files
    .map((f) => `${f.machine || ""}:${f.path}:${f.line || 0}:${f.column || 0}:${f.revealNonce}:${f.preview ? 1 : 0}`)
    .join("|");
  const splitSig = (stage.splitFiles || []).join(",");
  return `${stage.mode}:${stage.splitAxis}:${stage.focus}:${stage.focusNonce}:${stage.activeMachine || ""}:${stage.activePath || ""}:${stage.activeSplitMachine || ""}:${stage.activeSplitPath || ""}:${splitSig}:${stage.splitCompare ? 1 : 0}:${stage.secondaryMachine || ""}:${stage.secondaryPath || ""}:${filesSig}`;
}
