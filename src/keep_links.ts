// Terminal file links: what the keep-files link handler accepts, and how a click
// travels to the Files panel. Imports nothing, so link.js can load it without
// the view runtime (gpui-kit) and tests can exercise it directly.

export const FILE_LINK_REQUEST_KEY = "keep.fileLinkRequest";
export const DIFF_FOCUS_REQUEST_KEY = "keep.diffFocusRequest";
/** A request older than this is a leftover from an earlier session (shared values persist). */
export const FILE_LINK_REQUEST_TTL_MS = 30000;

export interface FileLinkClick {
  link: {
    kind: string;
    raw?: string;
    path?: string | null;
    line?: number;
    column?: number;
  };
  source: { machine?: string | null; cwd?: string | null };
}

export interface FileLinkTarget {
  path: string;
  machine: string | null;
  line: number | null;
  column: number | null;
  /** The link spelled a directory (trailing slash). */
  dir: boolean;
}

export interface FileLinkRequest extends FileLinkTarget {
  id: string;
  at: number;
  /** The handler had to show the panel, so the view applies the narrow-window sidebar rule. */
  openedPanel: boolean;
  /** Cross-panel requests stay within the thread that sent them. */
  tabId?: string;
  reveal?: boolean;
}

export function panelRequest(tabId: string, path: string, machine: string | null, dir = false): FileLinkRequest {
  const at = Date.now();
  return {
    id: `${at.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    at,
    tabId,
    path,
    machine,
    dir,
    line: null,
    column: null,
    openedPanel: false,
    reveal: true,
  };
}

// Files the system opener shows better than a text preview. A local click on one
// passes to the next handler or the opener; a link with a line number is always text.
const SYSTEM_OPENER_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "icns",
  "tif",
  "tiff",
  "heic",
  "heif",
  "avif",
  "svg",
  "psd",
  "pdf",
  "epub",
  "mp3",
  "wav",
  "flac",
  "ogg",
  "oga",
  "m4a",
  "aac",
  "opus",
  "mp4",
  "m4v",
  "mov",
  "mkv",
  "webm",
  "avi",
  "wmv",
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "zst",
  "7z",
  "rar",
  "dmg",
  "pkg",
  "iso",
  "jar",
  "deb",
  "rpm",
  "apk",
  "ipa",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "key",
  "pages",
  "numbers",
  "exe",
  "dll",
  "so",
  "dylib",
  "a",
  "o",
  "bin",
  "wasm",
  "class",
  "pyc",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "sqlite",
  "sqlite3",
  "db",
]);

function isNumber(text: string): boolean {
  return /^[0-9]+$/.test(text);
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** `5`, `5-12` or `5-L12`: true when it names a valid first line. Mirrors Herdr's `line_range`. */
function isLineRange(text: string): boolean {
  const dash = text.indexOf("-");
  const start = dash < 0 ? text : text.slice(0, dash);
  let end = dash < 0 ? "1" : text.slice(dash + 1);
  if (end.startsWith("L")) end = end.slice(1);
  return isNumber(end) && isNumber(start) && Number(start) > 0;
}

function withoutCoordinates(path: string): string {
  let bare = path;
  for (let i = 0; i < 2; i++) {
    const idx = bare.lastIndexOf(":");
    if (idx < 0 || !isNumber(bare.slice(idx + 1))) break;
    bare = bare.slice(0, idx);
  }
  return bare;
}

/**
 * The path part of a plain terminal link: drops `:line`, `:line:column`, `:5-12`,
 * `#L5`, `#L5-L12` and a trailing period. Mirrors Herdr's `without_suffix(raw, true)`,
 * which is how it matches remote links it cannot check against the disk.
 */
export function stripLinkSuffix(raw: string): string {
  const bare = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  const hash = bare.lastIndexOf("#L");
  if (hash >= 0 && isLineRange(bare.slice(hash + 2))) return bare.slice(0, hash);
  const colon = bare.lastIndexOf(":");
  if (colon >= 0) {
    const lines = bare.slice(colon + 1);
    if (lines.includes("-") && isLineRange(lines)) return bare.slice(0, colon);
  }
  return withoutCoordinates(bare);
}

/** Parsed authority and decoded path of a `file:` URI, or null when `raw` is not one. */
export function parseFileUri(raw: string): { host: string; path: string } | null {
  const m = /^file:(?:\/\/([^/]*))?(\/.*)?$/i.exec(raw);
  if (!m) return null;
  const rawHost = m[1] || "";
  const spelled = (m[2] || "").replace(/[?#].*$/, "");
  if (!spelled) return null;
  try {
    return { host: decodeURIComponent(rawHost), path: decodeURIComponent(spelled) };
  } catch {
    return null;
  }
}

/** The decoded path of a `file:` URI, or null when `raw` is not one. */
export function fileUriPath(raw: string): string | null {
  return parseFileUri(raw)?.path ?? null;
}

function isAllowedFileUriHost(host: string, machine: string | null): boolean {
  if (!host) return true;
  const lower = host.toLowerCase();
  if (lower === "localhost") return true;
  return Boolean(machine && lower === machine.toLowerCase());
}

/**
 * Splits a verified file path into parent folder and filename without mangling
 * literal backslashes inside POSIX paths.
 */
export function splitLinkParentAndName(filePath: string): { parent: string; name: string } {
  const isPosixAbs = filePath.startsWith("/") && !/^\/[a-zA-Z]:[\\/]/.test(filePath);
  if (isPosixAbs) {
    const idx = filePath.lastIndexOf("/");
    return {
      parent: idx <= 0 ? "/" : filePath.slice(0, idx),
      name: filePath.slice(idx + 1),
    };
  }
  const clean = filePath.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (lastSlash < 0) return { parent: "~", name: clean };
  const parentRaw = clean.slice(0, lastSlash);
  const parent = /^[a-zA-Z]:$/.test(parentRaw) ? `${parentRaw}/` : parentRaw || "/";
  return { parent, name: clean.slice(lastSlash + 1) };
}

function isAbsoluteLike(p: string): boolean {
  return p.startsWith("/") || p === "~" || p.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(p);
}

function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Decides whether keep-files takes a terminal link click, and where it points.
 * Null means "pass": let the next link handler or the system opener have it.
 */
export function resolveFileLink(click: FileLinkClick): FileLinkTarget | null {
  const link = click.link;
  if (link?.kind !== "file") return null;
  const machine = typeof click.source?.machine === "string" && click.source.machine ? click.source.machine : null;
  const line = positiveInt(link.line);
  const column = line === null ? null : positiveInt(link.column);

  const raw = typeof link.raw === "string" ? link.raw.trim() : "";
  const fileUri = parseFileUri(raw);
  if (fileUri && !isAllowedFileUriHost(fileUri.host, machine)) return null;

  let path: string | null;
  if (!machine) {
    // Herdr verified local paths; null means missing, unresolved or not UTF-8.
    path = typeof link.path === "string" && link.path ? link.path : null;
    if (path && line === null && SYSTEM_OPENER_EXTENSIONS.has(extensionOf(path))) return null;
  } else {
    // Remote paths arrive unresolved: Herdr cannot see that machine's disk.
    const spelled = fileUri?.path ?? stripLinkSuffix(raw);
    if (!spelled) return null;
    if (isAbsoluteLike(spelled)) {
      path = spelled;
    } else {
      // `..` stays for the destination machine to resolve: folding it here would skip symlinked folders.
      // Trim `/` only for POSIX paths so a trailing literal `\` in a POSIX cwd is preserved.
      const cwd = typeof click.source?.cwd === "string" ? click.source.cwd : "";
      const isPosixCwd = cwd.startsWith("/") && !/^\/[a-zA-Z]:[\\/]/.test(cwd);
      const trimmedCwd = cwd === "/" ? "" : isPosixCwd ? cwd.replace(/\/+$/, "") : cwd.replace(/[\\/]+$/, "");
      path = cwd ? `${trimmedCwd}/${spelled.replace(/^(?:\.\/)+/, "")}` : null;
    }
  }
  if (!path) return null;

  const isPosixAbs = path.startsWith("/") && !/^\/[a-zA-Z]:[\\/]/.test(path);
  const dir =
    path.length > 1 && (isPosixAbs ? path.endsWith("/") : /[\\/]$/.test(path) && !/^[a-zA-Z]:[\\/]$/.test(path));
  return { path: dir ? path.slice(0, -1) : path, machine, line, column, dir };
}

/** A pending request from shared state, or null when it is malformed or stale. */
export function readFileLinkRequest(value: unknown, now: number): FileLinkRequest | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id || typeof v.path !== "string" || !v.path) return null;
  const at = typeof v.at === "number" && Number.isFinite(v.at) ? v.at : NaN;
  if (!(now - at <= FILE_LINK_REQUEST_TTL_MS && at - now <= FILE_LINK_REQUEST_TTL_MS)) return null;
  const line = positiveInt(v.line);
  return {
    id: v.id,
    at,
    path: v.path,
    machine: typeof v.machine === "string" && v.machine ? v.machine : null,
    line,
    column: line === null ? null : positiveInt(v.column),
    dir: v.dir === true,
    openedPanel: v.openedPanel === true,
    ...(typeof v.tabId === "string" && v.tabId ? { tabId: v.tabId, reveal: v.reveal === true } : {}),
  };
}

/** `:12` or `:12:5` for the preview header, empty without a line. */
export function formatLinkPlace(line: number | null | undefined, column: number | null | undefined): string {
  if (!line) return "";
  return column ? `:${line}:${column}` : `:${line}`;
}

/**
 * UTF-16 ranges for revealing a 1-based line: `lead` is a caret a few lines past
 * it, so the minimal scroll that follows lands the line inside the viewport
 * instead of on its bottom edge; `line` then selects the whole line. A line past
 * the end clamps to the last line.
 */
export function lineRevealRanges(
  text: string,
  line: number,
  leadLines = 3
): { lead: { start: number; end: number }; line: { start: number; end: number } } {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  if (starts.length > 1 && starts[starts.length - 1] === text.length) starts.pop();
  const idx = Math.min(Math.max(1, Math.floor(line)) - 1, starts.length - 1);
  const leadIdx = Math.min(idx + Math.max(0, leadLines), starts.length - 1);
  // A line ends before its newline (and a CRLF's carriage return).
  let end = idx + 1 < starts.length ? starts[idx + 1] - 1 : text.endsWith("\n") ? text.length - 1 : text.length;
  if (end > starts[idx] && text[end - 1] === "\r") end--;
  return {
    lead: { start: starts[leadIdx], end: starts[leadIdx] },
    line: { start: starts[idx], end },
  };
}
