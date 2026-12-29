import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import type { VirtualListScrollHandle } from "gpui-base";
import * as gpuiBase from "gpui-base";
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
  ACTION_ICON,
  C,
  I,
  UI,
  codeLineH,
  editorSyntaxColors,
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
  getFileViewerSoftWrap,
  setFileViewerSoftWrap,
  getMachineHealth,
  formatHostLabel,
  UNRESOLVED_MACHINE,
  renderHostPill,
  openSettingsDialog,
  isWindowsDriveRoot,
  isWindowVisible,
  zedBtn,
  zedIconBtn,
  t,
  zedEmpty,
  zedNotice,
  zedDisclosureHeader,
  zedDisclosureBody,
  zedScrollRegion,
  zedVirtualList,
  zedListRow,
  zedInteractive,
  zedParentScope,
  zedHoverGroup,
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

interface PatchLine {
  /** "+", "-" or " " for code, "@" for a skipped stretch, "n" for a note about the file. */
  kind: "+" | "-" | " " | "@" | "n";
  /** Line numbers before and after the change; 0 on the side that lacks the line. */
  oldNo: number;
  newNo: number;
  /** Code without its sign, the enclosing scope of a hunk, or a note's string key. */
  text: string;
  params?: Record<string, string>;
  /** `tokenize` of `text`, made when the line is first drawn. */
  tokens?: Token[];
}

interface PatchFile {
  /** Relative to the repo root; empty for lines git printed outside any file. */
  path: string;
  /** "M", "A", "D", "R" or "C". */
  code: string;
  adds: number;
  dels: number;
  /** Highest line number shown. */
  maxNo: number;
  lines: PatchLine[];
}

/** One drawn row of the patch. */
interface PatchRow {
  key: string;
  label?: string;
  /** A file head when `line` is null. */
  file: PatchFile;
  line: PatchLine | null;
  text: string;
  /** Where `text` starts in the line's own text; less by the added indent of a wrapped rest. */
  at: number;
  /** The rest of a wrapped line: no number, no sign. */
  cont: boolean;
}

interface PatchLayout {
  files: PatchFile[];
  cols: number;
  lineH: number;
  rows: PatchRow[];
  heights: number[];
  /** Length of the longest code row, in code-font cells. */
  cells: number;
  adds: number;
  dels: number;
}

const NO_FILES: PatchFile[] = [];

/** A list this short starts folded when the patch below names the same files. */
const SHORT_LIST_MAX = 3;

/** Hosts older than the virtual-list scroll API lack it; file heads then scroll sideways with the code. */
const VListScroll = "VirtualListScrollHandle" in gpuiBase ? gpuiBase.VirtualListScrollHandle : null;
/** How long after the last scroll input the drawn heads are checked against the settled position. */
const SCROLL_SETTLE_MS = 60;

/** Characters in the hidden sample that measures one cell of the code font. */
const CELL_SAMPLE = "0".repeat(40);

const FILE_HEAD_H = 28;
/** Space above every file head. */
const FILE_GAP = 8;
const HUNK_H = 24;
/** Space between the old and the new line number. */
const NUM_GAP = 6;
/** Space between the gutter and the code. */
const CODE_PAD = 5;

/** Word beside a file's name; a plain edit needs none. */
const STATUS_TAG: Record<string, string> = {
  A: "diff.tagNew",
  D: "diff.tagDeleted",
  R: "diff.tagRenamed",
  C: "diff.tagCopied",
};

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

/** Reads one line between a file's `diff` line and its first hunk; false when it is not such a line. */
function readFileHeader(file: PatchFile, text: string): boolean {
  const note = (key: string, params?: Record<string, string>): void => {
    file.lines.push({ kind: "n", oldNo: 0, newNo: 0, text: key, params });
  };
  if (text.startsWith("new file mode ")) file.code = "A";
  else if (text.startsWith("deleted file mode ")) file.code = "D";
  else if (text.startsWith("old mode ")) note("diff.modeChange", { from: text.slice(9), to: "" });
  else if (text.startsWith("new mode ")) {
    const mode = file.lines.at(-1)?.params;
    if (mode) mode.to = text.slice(9);
  } else if (/^(rename|copy) from /.test(text)) {
    file.code = text[0] === "r" ? "R" : "C";
    note("diff.fromPath", { path: unquoteGitPath(text.slice(text.indexOf(" from ") + 6)) });
  } else if (/^(rename|copy) to /.test(text)) file.path = unquoteGitPath(text.slice(text.indexOf(" to ") + 4));
  else if (text.startsWith("Binary files ")) note("diff.binary");
  else return /^(index |--- |\+\+\+ |similarity |dissimilarity )/.test(text);
  return true;
}

/** Splits `git diff` output into files with numbered lines. */
function parsePatch(src: Array<{ text: string }>): PatchFile[] {
  const files: PatchFile[] = [];
  let file: PatchFile | null = null;
  // Past the first hunk, `--- x` is a removed `-- x`.
  let inHeader = false;
  let oldNo = 0;
  let newNo = 0;
  const open = (path: string): PatchFile => {
    const next = { path, code: "M", adds: 0, dels: 0, maxNo: 0, lines: [] };
    files.push(next);
    oldNo = newNo = 0;
    return next;
  };
  for (const { text } of src) {
    if (text.startsWith("diff ")) {
      file = open(diffHeaderPath(text) ?? text.replace(/^diff --\S+ /, ""));
      inHeader = true;
      continue;
    }
    file ??= open("");
    if (text.startsWith("@@")) {
      inHeader = false;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(text);
      oldNo = m ? Number(m[1]) : 0;
      newNo = m ? Number(m[2]) : 0;
      // A hunk that starts the file skips nothing.
      if (!m || oldNo > 1 || newNo > 1) file.lines.push({ kind: "@", oldNo: 0, newNo: 0, text: m?.[3] ?? "" });
      continue;
    }
    if (inHeader && readFileHeader(file, text)) continue;
    if (text[0] === "\\") {
      file.lines.push({ kind: "n", oldNo: 0, newNo: 0, text: "diff.noNewline" });
      continue;
    }
    const kind = text[0] === "+" || text[0] === "-" ? text[0] : " ";
    const line = {
      kind,
      oldNo: kind === "+" ? 0 : oldNo,
      newNo: kind === "-" ? 0 : newNo,
      text: text.slice(1).replace(/\t/g, "    "),
    } satisfies PatchLine;
    if (line.oldNo) oldNo++;
    if (line.newNo) newNo++;
    if (kind === "+") file.adds++;
    else if (kind === "-") file.dels++;
    file.maxNo = Math.max(file.maxNo, line.oldNo, line.newNo);
    file.lines.push(line);
  }
  for (const f of files) {
    if (f.lines.length === 0 && (f.code === "A" || f.code === "D")) {
      f.lines.push({ kind: "n", oldNo: 0, newNo: 0, text: "diff.emptyFile" });
    }
  }
  return files;
}

/** Width in code-font cells; CJK glyphs take two. */
function cellsOf(text: string): number {
  return text.length + (text.match(/[\u1100-\uffff]/g)?.length ?? 0);
}

/** Breaks a line into pieces of at most `cols` cells, after a space when one is near. The rest hangs under its indent. */
function wrapText(text: string, cols: number): Array<{ text: string; at: number }> {
  const lead = text.length - text.trimStart().length;
  const pad = " ".repeat(Math.min(lead, cols >> 1) + 2);
  const narrow = cellsOf(text) === text.length;
  const out: Array<{ text: string; at: number }> = [];
  let start = 0;
  let room = cols;
  for (;;) {
    let end = start + room;
    if (!narrow) {
      end = start;
      for (let used = 0; end < text.length; end++) {
        used += text.charCodeAt(end) >= 0x1100 ? 2 : 1;
        if (used > room) break;
      }
      // Never split a surrogate pair.
      if ((text.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
    }
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > Math.max(start + room / 2, lead)) end = space + 1;
    }
    const indent = start > 0 ? pad : "";
    out.push({ text: indent + text.slice(start, end), at: start - indent.length });
    if (end >= text.length) return out;
    start = end;
    room = cols - pad.length;
  }
}

/** The rows to draw for `files`; `cols` > 0 wraps code at that many cells. */
function layoutPatch(files: PatchFile[], cols: number, lineH: number): PatchLayout {
  const rows: PatchRow[] = [];
  const heights: number[] = [];
  let cells = 0;
  let adds = 0;
  let dels = 0;
  const push = (file: PatchFile, line: PatchLine | null, text: string, at: number, cont: boolean, h: number): void => {
    const label = line ? (line.kind === "n" ? undefined : line.kind + text) : text;
    rows.push({ key: String(rows.length), label, file, line, text, at, cont });
    heights.push(h);
  };
  for (const file of files) {
    adds += file.adds;
    dels += file.dels;
    if (file.path) push(file, null, file.path, 0, false, FILE_GAP + FILE_HEAD_H);
    for (const line of file.lines) {
      const { kind, text } = line;
      if (kind === "@" || kind === "n") {
        push(file, line, text, 0, false, kind === "@" ? HUNK_H : lineH);
        continue;
      }
      // Only a line that could be too long is worth scanning for wide glyphs.
      if (cols > 0) {
        if (text.length * 2 > cols && cellsOf(text) > cols) {
          let cont = false;
          for (const part of wrapText(text, cols)) {
            push(file, line, part.text, part.at, cont, lineH);
            cont = true;
          }
          continue;
        }
      } else if (text.length * 2 > cells) cells = Math.max(cells, cellsOf(text));
      push(file, line, text, 0, false, lineH);
    }
  }
  return { files, cols, lineH, rows, heights, cells, adds, dels };
}

/** A colored piece of a line: `kind` is a key of `editorSyntaxColors`. */
interface Token {
  start: number;
  end: number;
  kind: string;
}

const COMMENT_SLASH = String.raw`\/\/.*|\/\*.*?(?:\*\/|$)|^\s*\*(?:\s.*|\/|$)`;
const COMMENT_HASH = String.raw`(?:^|(?<=\s))#.*`;
const STRING = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|` + "`(?:\\\\.|[^`\\\\])*(?:`|$)";
/** Rust and Go: a single quote holds one character or marks a lifetime. */
const STRING_CHAR = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|` + "`[^`]*(?:`|$)";
const REST = String.raw`(?<word>[A-Za-z_$][\w$]*)|(?<number>\b\d[\w.]*)`;

const LITERALS = "true false null undefined nil nullptr None True False";
/** Keywords by language. A word that is as often a plain name (`get`, `set`, `is`, `data`) is left out. */
const JS_WORDS =
  "abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function if implements import in infer instanceof interface keyof let namespace new of override private protected public readonly return satisfies static super switch this throw try type typeof var void while with yield";
const JAVA_WORDS =
  "abstract assert break case catch class const continue default do else enum extends final finally for if implements import instanceof interface native new package permits private protected public record return sealed static super switch synchronized this throw throws transient try var void volatile while yield";
const KOTLIN_WORDS =
  "abstract as break by catch class companion const constructor continue crossinline do else enum final finally for fun if import in init inline inner interface internal is lateinit noinline object open operator out override package private protected public reified return sealed super suspend tailrec this throw try typealias val var vararg when where while";
const SWIFT_WORDS =
  "actor as associatedtype async await break case catch class continue convenience default defer deinit do else enum extension fallthrough fileprivate final for func guard if import in indirect init inout internal is lazy let mutating nonisolated nonmutating open operator override private protocol public repeat required rethrows return self Self static struct subscript super switch throw throws try typealias unowned var weak where while";
const DART_WORDS =
  "abstract as assert async await base break case catch class const continue covariant default deferred do else enum export extends extension external factory final finally for if implements import in interface is late library mixin new on operator part required rethrow return sealed static super switch sync this throw try typedef var void when while with yield";
const C_WORDS =
  "alignas alignof auto break case catch class co_await co_return co_yield concept const const_cast consteval constexpr constinit continue decltype default define delete do dynamic_cast else endif enum explicit export extern final for friend goto if ifdef ifndef include inline mutable namespace new noexcept operator override pragma private protected public register reinterpret_cast requires restrict return sizeof static static_assert static_cast struct switch template this thread_local throw try typedef typeid typename undef union using virtual void volatile while";
const CSHARP_WORDS =
  "abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach goto if implicit in init interface internal is lock namespace new operator out override params partial private protected public readonly record ref required return sealed sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using var virtual void volatile when where while with yield";
const PHP_WORDS =
  "abstract and as break callable case catch class clone const continue declare default do echo else elseif endfor endforeach endif endswitch endwhile enum extends final finally fn for foreach from function global goto if implements include include_once instanceof insteadof interface match namespace new or parent print private protected public readonly require require_once return self static switch throw trait try unset use var void while xor yield";
const SCALA_WORDS =
  "abstract case catch class def derives do else enum export extends extension final finally for given if implicit import inline lazy match new object opaque open override package private protected return sealed super then this throw trait try type using val var while with yield";
const RUST_WORDS =
  "as async await break const continue crate dyn else enum extern fn for if impl in let loop macro_rules match mod move mut pub ref return self Self static struct super trait type union unsafe use where while yield";
const GO_WORDS =
  "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var";
const PY_WORDS =
  "and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self try while with yield";
const RB_WORDS =
  "alias and begin break case class def do else elsif end ensure extend for if in include module next not or prepend private protected public raise redo require require_relative rescue retry return self super then undef unless until when while yield";
const SH_WORDS =
  "break case continue declare do done elif else esac eval exec exit export fi for function if in local readonly return select set shift source then trap unset until while";
const TF_WORDS = "for if in";

interface Grammar {
  re: RegExp;
  words: Set<string>;
}

/** Only languages listed here are colored; any other file keeps plain text. */
const GRAMMARS = new Map<string, Grammar>();
for (const [exts, comment, string, words] of [
  ["ts tsx mts cts js jsx mjs cjs", COMMENT_SLASH, STRING, JS_WORDS],
  ["java", COMMENT_SLASH, STRING, JAVA_WORDS],
  ["kt kts", COMMENT_SLASH, STRING, KOTLIN_WORDS],
  ["swift", COMMENT_SLASH, STRING, SWIFT_WORDS],
  ["dart", COMMENT_SLASH, STRING, DART_WORDS],
  ["c h cc cpp hpp", COMMENT_SLASH, STRING, C_WORDS],
  ["cs", COMMENT_SLASH, STRING, CSHARP_WORDS],
  ["php", COMMENT_SLASH, STRING, PHP_WORDS],
  ["scala", COMMENT_SLASH, STRING, SCALA_WORDS],
  ["rs", COMMENT_SLASH, STRING_CHAR, RUST_WORDS],
  ["go", COMMENT_SLASH, STRING_CHAR, GO_WORDS],
  ["json jsonc", COMMENT_SLASH, STRING, ""],
  ["py", COMMENT_HASH, STRING, PY_WORDS],
  ["rb", COMMENT_HASH, STRING, RB_WORDS],
  ["sh bash zsh", COMMENT_HASH, STRING, SH_WORDS],
  ["tf", COMMENT_HASH, STRING, TF_WORDS],
  ["yml yaml toml", COMMENT_HASH, STRING, ""],
]) {
  const grammar = {
    re: new RegExp(`(?<comment>${comment})|(?<string>${string})|${REST}`, "g"),
    words: new Set(words.split(" ")),
  };
  for (const ext of exts.split(" ")) GRAMMARS.set(ext, grammar);
}
const LITERAL_WORDS = new Set(LITERALS.split(" "));
const DECLARES_FUNCTION = /\b(?:function\*?|fn|func|fun|def)\s+$/;

/** The colored pieces of one line. Each line stands alone: a hunk may start inside a comment or string. */
function tokenize(text: string, grammar: Grammar): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(grammar.re)) {
    const g = m.groups ?? {};
    const start = m.index;
    let kind: string | null = g.comment ? "comment" : g.string ? "string" : g.number ? "number" : null;
    if (g.word) {
      // A name after a single dot is a member, as in `cache.delete`; after a spread or range it is not.
      const member = text[start - 1] === "." && text[start - 2] !== ".";
      if (LITERAL_WORDS.has(g.word)) kind = "boolean";
      // Rust writes `call().await`.
      else if (grammar.words.has(g.word) && (g.word === "await" || !member)) kind = "keyword";
      else if (DECLARES_FUNCTION.test(text.slice(0, start))) kind = "function";
    }
    if (kind) out.push({ start, end: start + m[0].length, kind });
  }
  return out;
}

function splitPath(path: string): { name: string; dir: string } {
  const cut = path.lastIndexOf("/", path.length - 2);
  return { name: path.slice(cut + 1), dir: cut > 0 ? path.slice(0, cut) : "" };
}

/** `+n -n`, or nothing when no line changed. */
function lineCounts(c: ThemePalette, adds: number, dels: number): Element | null {
  if (adds === 0 && dels === 0) return null;
  return h_flex()
    .flex_none()
    .gap(6)
    .items_center()
    .whitespace_nowrap()
    .text_size(UI.fsMeta)
    .when(adds > 0, (el) => el.child(div().text_color(c.diffAdd).child(`+${adds}`)))
    .when(dels > 0, (el) => el.child(div().text_color(c.diffDel).child(`-${dels}`)));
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
  files!: PatchFile[];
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
  filesFolded!: boolean;
  /** The user folded or unfolded the list, so loads leave it alone. */
  _foldChosen!: boolean;
  filesScroll!: ScrollHandle | null;
  /** Laid-out height of the changed-files rows (`measureHeight`), so the open section closes around them. */
  _filesBodyH!: Record<string, number>;
  repoRoot!: string | null;
  private repoPrefix?: string;
  /** Absolute path whose diff the panel is narrowed to; cleared with the location. */
  focusPath!: string | null;
  _lastFocusReqId!: string | null;
  /** `files` by absolute path; rebuilt after a load. */
  _filesByPath!: Map<string, PatchFile[]> | null;
  /** The drawn patch, rebuilt when its files or wrap width change. */
  _patch!: PatchLayout | null;
  /** Width of one code-font cell in authored px; 0 until the first layout. */
  _cellW!: number;
  /** Width of the patch area in authored px; 0 until the first layout. */
  _viewW!: number;
  /** Scroll position of each patch list by its focused path, "" for all changes. */
  _patchScrolls!: Map<string, VirtualListScrollHandle>;
  /** Path of the changed-file row under the pointer; its actions show only then. */
  _hoverPath!: string | null;
  /** Sideways scroll the file heads were last drawn against. */
  _headX!: number;
  _cancelHeadSync!: (() => void) | null;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-diff" });
    this._loader = new AsyncLoader({ view: this });
    this.filesScroll = ScrollHandle.new();
    this._filesBodyH = {};
    this.cwd = null;
    this.machine = null;
    this.files = [];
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
    this.filesFolded = false;
    this._foldChosen = false;
    this.repoRoot = null;
    this.focusPath = null;
    this._lastFocusReqId = null;
    this._filesByPath = null;
    this._patch = null;
    this._cellW = 0;
    this._viewW = 0;
    this._patchScrolls = new Map();
    this.ensurePatchScroll("");
    this._hoverPath = null;
    this._headX = 0;
    this._cancelHeadSync = null;
  }

  close(): void | Promise<void> {
    this._loader?.cancel();
    this.filesScroll?.release();
    this.filesScroll = null;
    this._cancelHeadSync?.();
    this._cancelHeadSync = null;
    for (const handle of this._patchScrolls.values()) handle.release();
    this._patchScrolls.clear();
    const closing = this._scope?.close();
    this._scope = null;
    this.stopWatch();
    return closing;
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
    const tabPanes = tabId ? panes().filter((x) => x.tab === tabId) : [];
    // A folder belongs to one machine: take both from the shown terminal, or both from the thread.
    if (shownCtx?.machine === UNRESOLVED_MACHINE) return { cwd: null, on: UNRESOLVED_MACHINE, tabId, tabPanes };
    if (shownCtx?.cwd) return { cwd: shownCtx.cwd, on: shownCtx.machine, tabId, tabPanes };
    const cwd = p?.cwd || m?.snapshot?.cwd || sp?.folder || null;
    const on = sp?.machine ?? m?.machine ?? m?.snapshot?.machine ?? null;
    return { cwd, on, tabId, tabPanes };
  }

  diffLocKey(cwd: string | null | undefined, on: string | null | undefined): string | null {
    const dir = typeof cwd === "string" ? cwd.trim() : "";
    if (!dir) return null;
    return on ? `m:${on}::${dir}` : `local::${dir}`;
  }

  clearDiffData(): void {
    this.files = [];
    this.statusLines = [];
    this.truncated = false;
    this.error = null;
    this.loadedLocKey = null;
    this.repoRoot = null;
    this.repoPrefix = undefined;
    this._filesByPath = null;
  }

  /** What git printed for the file at an absolute path; empty for an untracked or unchanged one. */
  patchFilesAt(path: string): PatchFile[] {
    if (!this._filesByPath) {
      const map = new Map<string, PatchFile[]>();
      for (const f of this.files) {
        if (!f.path || !this.repoRoot) continue;
        const abs = joinPath(this.repoRoot, f.path);
        const list = map.get(abs) ?? [];
        list.push(f);
        map.set(abs, list);
        // Git resolves symlinks for --show-toplevel. The file browser and terminal
        // retain the user's spelling, so index the file under that path as well.
        if (this.repoPrefix !== undefined && this.cwd) {
          const local = f.path.startsWith(this.repoPrefix)
            ? f.path.slice(this.repoPrefix.length)
            : "../".repeat(this.repoPrefix.split("/").length - 1) + f.path;
          map.set(joinPath(this.cwd, local), list);
        }
      }
      this._filesByPath = map;
    }
    return this._filesByPath.get(path) ?? NO_FILES;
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

  /** Handles cannot be made while rendering, so a patch gets its own when it is focused. */
  ensurePatchScroll(key: string): void {
    if (VListScroll && !this._patchScrolls.has(key)) this._patchScrolls.set(key, VListScroll.new());
  }

  patchScrollX(): number {
    return Number(this._patchScrolls.get(this.focusPath ?? "")?.offset?.()?.x) || 0;
  }

  /** The list reports its last layout, so the frame a scroll ends on may place the heads one step behind. */
  scheduleHeadSync(): void {
    this._cancelHeadSync?.();
    this._cancelHeadSync =
      this._scope?.after(SCROLL_SETTLE_MS, () => {
        this._cancelHeadSync = null;
        if (Math.abs(this.patchScrollX() - this._headX) > 0.5) this._scope?.notify();
      }) ?? null;
  }

  setFocus(path: string | null, cx: KeepCx | Context | null | undefined): void {
    this.focusPath = path;
    if (path) this.ensurePatchScroll(path);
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

  /** Whether a short list only repeats the file heads under it. A file without a patch shows in the list alone. */
  listRepeatsPatch(dir: string): boolean {
    return (
      this.statusLines.length <= SHORT_LIST_MAX &&
      this.statusLines.every((l) => {
        const file = parseStatusLine(String(l), dir);
        return file !== null && this.patchFilesAt(file.path).length > 0;
      })
    );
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
        const firstRows = this.statusLines.length === 0;
        this.statusLines = Array.isArray(diffRes?.statusLines) ? diffRes.statusLines : [];
        this.files = parsePatch(Array.isArray(diffRes?.diffLines) ? diffRes.diffLines : []);
        this._filesByPath = null;
        this.truncated = Boolean(diffRes?.truncated);
        repoRoot = diffRes?.repoRoot || null;
        this.repoRoot = repoRoot;
        this.repoPrefix = diffRes?.repoPrefix;
        if (firstRows && !this._foldChosen) this.filesFolded = this.listRepeatsPatch(dir);
        // A file that still has a patch keeps its scroll spot.
        for (const [key, handle] of this._patchScrolls) {
          if (key === "" || key === this.focusPath || this.patchFilesAt(key).length > 0) continue;
          handle.release();
          this._patchScrolls.delete(key);
        }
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

  /** The rows of `files` as drawn, kept between renders of the same files at the same width. */
  patchOf(files: PatchFile[], cols: number, lineH: number): PatchLayout {
    const last = this._patch;
    if (last?.files === files && last.cols === cols && last.lineH === lineH) return last;
    this._patch = layoutPatch(files, cols, lineH);
    return this._patch;
  }

  /** The code of a row, cut where its color changes. */
  codeParts(row: PatchRow, syntax: Record<string, string>): Element[] {
    const { line, text, at, file } = row;
    const grammar = line?.kind === "@" ? null : GRAMMARS.get(file.path.slice(file.path.lastIndexOf(".") + 1));
    if (!line || !grammar) return [div().child(text)];
    line.tokens ??= tokenize(line.text, grammar);
    const out: Element[] = [];
    let done = 0;
    for (const tok of line.tokens) {
      const from = Math.max(done, tok.start - at);
      const to = Math.min(text.length, tok.end - at);
      if (to <= from) continue;
      if (from > done) out.push(div().flex_none().child(text.slice(done, from)));
      out.push(
        div()
          .flex_none()
          .text_color((syntax[tok.kind] ?? C().fg) as Color)
          .child(text.slice(from, to))
      );
      done = to;
    }
    if (done < text.length || out.length === 0) out.push(div().flex_none().child(text.slice(done)));
    return out;
  }

  /** Name, status and counts of one file, over the rows of its patch. */
  renderFileHead(c: ThemePalette, file: PatchFile): Element {
    const { name, dir } = splitPath(file.path);
    const tag = STATUS_TAG[file.code];
    const counts = lineCounts(c, file.adds, file.dels);
    return h_flex()
      .flex_none()
      .w_full()
      .min_w(0)
      .h(FILE_HEAD_H)
      .px(UI.inset)
      .gap(8)
      .items_center()
      .bg(c.chrome)
      .border_color(c.border)
      .border_b(1)
      .border_t(1)
      .child(
        div()
          .w(UI.icon)
          .flex_none()
          .text_size(UI.fsMeta)
          .font_medium()
          .text_color(statusColor(c, file.code))
          .child(file.code)
      )
      .child(flexTruncateText(name, { size: UI.fsControl, weight: "medium", color: c.fg, flex: false }))
      .child(flexTruncateText(dir, { size: UI.fsMeta, color: c.dim }))
      .when(Boolean(tag), (el) =>
        el.child(div().flex_none().whitespace_nowrap().text_size(UI.fsMeta).text_color(c.dim).child(t(tag)))
      )
      .when(Boolean(counts), (el) => (counts ? el.child(counts) : el));
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const lTree = layout() as { root?: unknown } | null;
      const panelActive =
        findLayoutNode(lTree?.root || lTree, "panel-body")?.active || getState().ui.rightPanelTab || "diff";
      const panelVisible = isPanelOpen("panel") && panelActive === "diff";

      if (!panelVisible) {
        this._hoverPath = null;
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
        }
        this._scope?.spawn(async (c2, isClosed) => {
          if (isClosed()) return;
          if (this.focusPath === focusReq.path) {
            this.ensurePatchScroll(focusReq.path);
            c2.notify();
          }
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
      const codeSize = UI.fsSub;
      const lineH = codeLineH(codeSize);
      const mHealth = getMachineHealth(this.machine);
      const panelOut = getPanelAnim() !== "open";
      const filesOpen = !this.filesFolded;
      const filesBodyH = Math.min(
        200,
        measuredHeight(this._filesBodyH, "files", this.statusLines.length * UI.listRowH)
      );
      const listCwd = this.cwd;
      const changed = listCwd
        ? this.statusLines.map((l) => parseStatusLine(String(l), listCwd)).filter((f): f is ChangedFile => f !== null)
        : [];
      const focusPath = this.focusPath;
      const shownFiles = focusPath ? this.patchFilesAt(focusPath) : this.files;
      const wrap = getFileViewerSoftWrap();
      const cellW = this._cellW || codeSize * 0.6;
      const digits = Math.max(2, String(shownFiles.reduce((max, f) => Math.max(max, f.maxNo), 0)).length);
      const numW = Math.ceil(digits * cellW);
      // A file that is all new or all gone has numbers on one side only; alone, it needs one column.
      const paired = shownFiles.some((f) => f.code !== "A" && f.code !== "D");
      const gutterW = UI.inset + (paired ? numW * 2 + NUM_GAP : numW);
      const signW = Math.ceil(cellW) + 14;
      const codeX = gutterW + signW;
      const cols = wrap && this._viewW > 0 ? Math.max(20, Math.floor((this._viewW - codeX - UI.inset) / cellW)) : 0;
      const patch = this.patchOf(shownFiles, cols, lineH);
      const syntax = editorSyntaxColors([c.canvas, c.doneSurface, c.errorSurface]);
      const patchW = codeX + Math.ceil(patch.cells * cellW) + UI.inset;
      const busy = Boolean(this._loader.loading);
      const hasTarget = Boolean(targetLocKey);
      const unresolved = on === UNRESOLVED_MACHINE;
      const noFolder = unresolved ? formatHostLabel(on) : t("diff.noWorkspace");
      const hasDataForLoc = hasTarget && this.loadedLocKey === targetLocKey;
      const showError = Boolean(this.error) && (!this.loading || !hasDataForLoc);
      const showTruncated = hasDataForLoc && this.truncated;
      const showLoading =
        hasTarget &&
        !checking() &&
        !this.error &&
        (!hasDataForLoc || (this.loading && this.statusLines.length === 0 && this.files.length === 0));
      const showClean =
        !showLoading && !this.error && hasDataForLoc && this.statusLines.length === 0 && this.files.length === 0;

      // One head for the tab: it names the place, sums the changes and folds the file list.
      const canFold = hasDataForLoc && this.statusLines.length > 0;
      const totals = focusPath ? null : lineCounts(c, patch.adds, patch.dels);
      const toggleFiles = (c2: Context | null | undefined): void => {
        this._foldChosen = true;
        this.filesFolded = !this.filesFolded;
        c2?.notify?.();
      };
      const head = h_flex()
        .id("diff-head")
        .relative()
        .flex_none()
        .w_full()
        .min_w(0)
        .h(UI.dlgHeadH)
        .pl(canFold ? 0 : UI.inset)
        .gap(canFold ? 2 : 8)
        .items_center()
        .child(
          canFold
            ? zedParentScope("diff-hdr-files", () =>
                zedIconBtn(c, {
                  id: "diff-files-toggle",
                  icon: "list",
                  tip: t("diff.fileList"),
                  pressed: filesOpen,
                  flush: true,
                  size: UI.inset + UI.icon + 6,
                  onClick: (_e, c2) => toggleFiles(c2),
                })
                  // The glyph stands on the rows' icon column, the name on their names.
                  .pl(UI.inset)
                  .pr(6)
              )
            : svg(I("folder")).size(UI.icon).flex_none().text_color(c.muted)
        )
        .child(
          h_flex()
            .id("diff-loc")
            .flex_1()
            .min_w(0)
            .overflow_hidden()
            .gap(8)
            .items_center()
            .when(Boolean(this.cwd), (el) => el.tooltip(this.cwd || ""))
            .when(Boolean(this.machine) && !unresolved, (el) =>
              el.child(renderHostPill(c, { id: "diff-host-pill", machine: this.machine, health: mHealth }))
            )
            .child(
              flexTruncateText(this.cwd ? basenameOfPath(this.cwd) || this.cwd : noFolder, {
                size: UI.fsControl,
                weight: this.cwd ? "medium" : null,
                color: this.cwd ? c.fg : c.dim,
                flex: false,
              })
            )
            .when(canFold && !focusPath, (el) =>
              el.child(
                div()
                  .flex_none()
                  .whitespace_nowrap()
                  .text_size(UI.fsMeta)
                  .text_color(c.dim)
                  .child(t("statusbar.fileCount", { n: this.statusLines.length }))
              )
            )
            .when(Boolean(totals), (el) => (totals ? el.child(totals) : el))
        )
        .child(
          zedParentScope("diff-hdr-files", () =>
            h_flex()
              .flex_none()
              .h_full()
              .when(hasDataForLoc && Boolean(focusPath), (el) =>
                el.child(
                  zedBtn(c, {
                    id: "diff-all-changes",
                    label: t("diff.allChanges"),
                    icon: "chevron-left",
                    variant: "ghost",
                    size: "xs",
                    flush: true,
                    onClick: (_e, c2) => this.setFocus(null, c2),
                  })
                )
              )
              .when(hasDataForLoc && patch.rows.length > 0, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "diff-wrap-toggle",
                    icon: "wrap-text",
                    tip: t("files.softWrap"),
                    pressed: wrap,
                    flush: true,
                    onClick: (_e, c2) => {
                      setFileViewerSoftWrap(!getFileViewerSoftWrap());
                      c2.notify();
                    },
                  })
                )
              )
              .child(
                zedIconBtn(c, {
                  id: "diff-refresh",
                  flush: true,
                  icon: "refresh-cw",
                  tip: this.machine
                    ? `${t("diff.refreshTip")} · ${t("diff.remoteManualRefresh")}`
                    : t("diff.refreshTip"),
                  onClick: () => {
                    this._scope?.spawn((c3) => this.refresh(c3));
                  },
                })
              )
          )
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
        );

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
              canFold
                ? zedDisclosureHeader(head.hover((sh) => sh.bg(c.hover)).tooltip(t("diff.fileList")), {
                    id: "diff-hdr-files",
                    label: t("diff.fileList"),
                    expanded: filesOpen,
                    onToggle: toggleFiles,
                  })
                : head
            )
            .when(Boolean(this.cwd && this.machine && mHealth.known && !mHealth.online), (el) =>
              el.child(
                zedNotice(c, {
                  id: "diff-offline-notice",
                  text: `${formatHostLabel(this.machine)} · ${t("details.offlineNote")}`,
                  action: zedBtn(c, {
                    id: "diff-open-machines",
                    label: t("projectHome.openMachines"),
                    size: "xs",
                    flush: true,
                    onClick: () => openSettingsDialog({ tab: "machines" }),
                  }),
                })
              )
            )
            .when(showError, (el) =>
              el.child(
                zedNotice(c, {
                  id: "diff-error",
                  tone: "error",
                  text: this.error || "",
                  action: zedBtn(c, {
                    id: "diff-retry",
                    label: t("common.refresh"),
                    size: "xs",
                    flush: true,
                    onClick: () => this._scope?.spawn((c3) => this.refresh(c3)),
                  }),
                })
              )
            )
            .when(showTruncated, (el) =>
              el.child(zedNotice(c, { id: "diff-truncated", text: t("diff.truncatedNotice") }))
            )
            .when(unresolved, (el) =>
              el.child(
                zedEmpty(c, {
                  id: "diff-unresolved",
                  title: formatHostLabel(on),
                  hint: t("common.unresolvedMachineHint"),
                })
              )
            )
            .when(showLoading, (el) => el.child(zedEmpty(c, { id: "diff-loading", title: t("diff.loading") })))
            .when(showClean, (el) =>
              el.child(zedEmpty(c, { id: "diff-clean", title: t("diff.clean"), hint: t("diff.cleanHint") }))
            )
            .when(hasDataForLoc && this.statusLines.length > 0, (el) =>
              el.child(
                zedScrollRegion(
                  v_flex()
                    .w_full()
                    .flex_none()
                    .h(filesOpen ? filesBodyH : 0)
                    .opacity(filesOpen ? 1 : 0)
                    .gap(0)
                    .transition("height", { duration: 160, easing: "ease-out" })
                    .transition("opacity", { duration: 130, easing: "ease-out" }),
                  "diff-sec-files",
                  this.filesScroll,
                  {
                    trackScroll: true,
                    bar: "fit",
                    children: filesOpen
                      ? zedDisclosureBody(filesOpen, () => [
                          measureHeight(v_flex().w_full().flex_none().gap(0), this._filesBodyH, "files", () =>
                            Boolean(this._closed)
                          ).children(
                            changed.map((f) => {
                              const rowId = `diff-file-${f.path}`;
                              const on = f.path === focusPath;
                              const hot = this._hoverPath === f.path;
                              const canOpen = !f.dir && !f.deleted;
                              const { name, dir } = splitPath(f.rel);
                              const printed = this.patchFilesAt(f.path);
                              const counts = lineCounts(
                                c,
                                printed.reduce((n, p) => n + p.adds, 0),
                                printed.reduce((n, p) => n + p.dels, 0)
                              );
                              const row = zedListRow(
                                h_flex()
                                  .id(rowId)
                                  .relative()
                                  .w_full()
                                  .h(UI.listRowH)
                                  .px(UI.inset)
                                  .gap(8)
                                  .bg(on ? c.selected : hot ? c.hover : "#00000000")
                                  .hover((sh) => sh.bg(on ? c.selected : c.hover))
                                  .flex_none()
                                  .items_center()
                                  .min_w(0)
                                  .overflow_hidden()
                                  .tooltip(f.dir ? t("diff.showInFiles") : t("diff.focusFile"))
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
                                    flexTruncateText(name, {
                                      size: UI.fsControl,
                                      color: c.fg,
                                      flex: false,
                                    })
                                  )
                                  .child(flexTruncateText(dir, { size: UI.fsMeta, color: c.dim })),
                                {
                                  id: rowId,
                                  label: f.rel,
                                  selected: on,
                                  onClick: (_e, c2) => {
                                    if (f.dir) this.showInFiles(f, c2);
                                    else this.setFocus(on ? null : f.path, c2);
                                  },
                                  onDoubleClick: canOpen ? (_e, c2) => this.openChangedFile(f, c2) : null,
                                  onHover: (over, c2) => {
                                    if (over === (this._hoverPath === f.path)) return;
                                    this._hoverPath = over ? f.path : null;
                                    c2.notify();
                                  },
                                }
                              );
                              return zedHoverGroup(rowId, () =>
                                row
                                  .when(Boolean(counts), (el2) =>
                                    counts ? el2.child(counts.opacity(hot ? 0 : 1)) : el2
                                  )
                                  .child(
                                    // Takes the place of the counts, so pointing at a row moves nothing in it.
                                    h_flex()
                                      .absolute()
                                      .top(0)
                                      .bottom(0)
                                      .right(UI.inset)
                                      .pl(8)
                                      .items_center()
                                      .bg(on ? c.selected : c.hover)
                                      .opacity(hot ? 1 : 0)
                                      .when(canOpen, (el2) =>
                                        el2.child(
                                          zedIconBtn(c, {
                                            id: `${rowId}-open`,
                                            icon: "arrow-up-right",
                                            tip: t("files.openInStage"),
                                            size: "tray",
                                            onClick: (_e, c2) => this.openChangedFile(f, c2),
                                          })
                                        )
                                      )
                                      .child(
                                        zedIconBtn(c, {
                                          id: `${rowId}-reveal`,
                                          edgeRight: true,
                                          icon: ACTION_ICON.showInFiles,
                                          tip: t("diff.showInFiles"),
                                          size: "tray",
                                          onClick: (_e, c2) => this.showInFiles(f, c2),
                                        })
                                      )
                                  )
                              );
                            })
                          ),
                        ])
                      : [],
                  }
                )
              )
            )
            .when(hasDataForLoc && (this.files.length > 0 || Boolean(focusPath)), (el) =>
              el
                .when(Boolean(focusPath) && patch.rows.length === 0, (e2) =>
                  e2.child(
                    zedEmpty(c, { id: "diff-focus-empty", title: t("diff.noFileDiff"), hint: t("diff.noFileDiffHint") })
                  )
                )
                .when(patch.rows.length > 0, (e2) =>
                  e2.child(
                    zedInteractive(
                      div()
                        .id("diff-patch-area")
                        .relative()
                        .flex_1()
                        .min_h(0)
                        .w_full()
                        .bg(c.canvas)
                        .overflow_hidden()
                        .on_size_change((sz, c2) => {
                          if (this._closed || !sz || sz.width <= 0) return;
                          const w = sz.width / hostZoom();
                          if (Math.abs(w - this._viewW) < 0.5) return;
                          this._viewW = w;
                          c2?.notify?.();
                        })
                        .child(
                          div()
                            .id("diff-cell-sample")
                            .absolute()
                            .left(0)
                            .top(0)
                            .opacity(0)
                            .whitespace_nowrap()
                            .when(Boolean(cf.family), (el) => (cf.family ? el.font_family(cf.family) : el))
                            .text_size(codeSize)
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
                          zedScrollRegion(
                            div()
                              .size_full()
                              .child(
                                zedVirtualList({
                                  // Each file keeps its own scroll spot, and All changes returns to where it was.
                                  id: focusPath ? `keep-diff-patch:${focusPath}` : "keep-diff-patch",
                                  itemCount: patch.rows.length,
                                  rowHeight: patch.heights,
                                  keyFn: (i) => patch.rows[i]?.key ?? String(i),
                                  items: patch.rows,
                                  scrollHandle: this._patchScrolls.get(focusPath ?? ""),
                                  scrollbar: true,
                                  scrollX: !wrap,
                                  renderRange: (range) => {
                                    this._headX = this.patchScrollX();
                                    const headX = wrap ? 0 : this._headX;
                                    return patch.rows.slice(range.start, range.end).map((item, offset) => {
                                      const { line } = item;
                                      const index = range.start + offset;
                                      // Unwrapped, every row is as wide as the longest line, so the tints reach its end.
                                      const row = h_flex()
                                        .flex_none()
                                        .min_w_full()
                                        .h(patch.heights[index])
                                        .whitespace_nowrap()
                                        .when(!wrap, (el) => el.w(patchW))
                                        .when(wrap, (el) => el.w_full().overflow_hidden());
                                      if (!line || line.kind === "n") {
                                        // Heads and notes keep to the visible part while the code scrolls sideways under it.
                                        return row.items_end().child(
                                          h_flex()
                                            .flex_none()
                                            .relative()
                                            .left(headX)
                                            .when(this._viewW > 0, (el) => el.w(this._viewW))
                                            .when(this._viewW <= 0, (el) => el.w_full())
                                            .child(
                                              line
                                                ? h_flex()
                                                    .w_full()
                                                    .min_w(0)
                                                    .h(lineH)
                                                    .pl(codeX)
                                                    .pr(UI.inset)
                                                    .items_center()
                                                    .child(
                                                      flexTruncateText(t(line.text, line.params), {
                                                        size: UI.fsMeta,
                                                        color: c.dim,
                                                      })
                                                    )
                                                : this.renderFileHead(c, item.file)
                                            )
                                        );
                                      }
                                      const { kind, oldNo, newNo } = line;
                                      const number = (no: number, w: number): Element =>
                                        h_flex()
                                          .flex_none()
                                          .w(w)
                                          .justify_end()
                                          .child(no > 0 && !item.cont ? String(no) : "");
                                      const tone = kind === "+" ? c.diffAdd : kind === "-" ? c.diffDel : c.dim;
                                      const fill = kind === "+" ? c.doneSurface : kind === "-" ? c.errorSurface : null;
                                      return row
                                        .items_center()
                                        .when(Boolean(cf.family), (el) => (cf.family ? el.font_family(cf.family) : el))
                                        .text_size(codeSize)
                                        .text_color(tone)
                                        .when(fill !== null, (el) => (fill ? el.bg(fill) : el))
                                        .child(
                                          kind === "@"
                                            ? h_flex().flex_none().w(gutterW).justify_end().child("…")
                                            : paired
                                              ? h_flex()
                                                  .flex_none()
                                                  .w(gutterW)
                                                  .pl(UI.inset)
                                                  .gap(NUM_GAP)
                                                  .child(number(oldNo, numW))
                                                  .child(number(newNo, numW))
                                              : number(oldNo || newNo, gutterW)
                                        )
                                        .child(
                                          h_flex()
                                            .flex_none()
                                            .w(signW - CODE_PAD)
                                            .pl(6)
                                            .child((kind === "+" || kind === "-") && !item.cont ? kind : "")
                                        )
                                        .child(
                                          h_flex()
                                            .flex_none()
                                            .pl(CODE_PAD)
                                            .text_color(kind === "@" ? c.dim : kind === " " ? c.muted : c.fg)
                                            .children(this.codeParts(item, syntax))
                                        );
                                    });
                                  },
                                })
                              ),
                            "diff-patch-scroll",
                            this._patchScrolls.get(focusPath ?? ""),
                            { onScrollWheel: wrap ? null : () => this.scheduleHeadSync() }
                          )
                        ),
                      {
                        id: "diff-patch-area",
                        role: "region",
                        label: t("diff.unifiedDiff"),
                        // Dragging the scrollbar sends no wheel events.
                        onWindowMouseMove: wrap
                          ? null
                          : (ev) => {
                              if (ev.pressed_button === "left") this.scheduleHeadSync();
                            },
                      }
                    )
                  )
                )
            )
        );
    }, this._scope);
  }
}
