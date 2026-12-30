import { View, div, svg } from "gpui-kit";
import type {
  AsyncContext,
  ClickEvent,
  Color,
  Context,
  Element,
  FocusHandle,
  MouseButtonEvent,
  ScrollWheelEvent,
} from "gpui-kit";
import { v_flex, h_flex, type InputState, ScrollHandle } from "gpui-base";
import { checking, run, closeOverlay, nextCommand, setShared } from "herdr";
import {
  ACTION_ICON,
  C,
  I,
  UI,
  lookupSessionView,
  getActiveHandoffForTab,
  renderAgentIcon,
  renderProjectIcon,
  middleTruncate,
  getLocalHostLabel,
  isWindowVisible,
  formatLocalMachineScope,
  SCRATCH_PROJECT_KEY,
  getSettings,
  getState,
  readStateRev,
  mutateUi,
  setUi,
  resolveSessionViewMemo,
  createSessionRowMemo,
  beginSessionRowPass,
  endSessionRowPass,
  resolveEffectiveProject,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  openProjectHome,
  openThreadPrCount,
  formatBindingCountLabel,
  formatHostLabel,
  isProjectCollapsedLocal,
  toggleCollapsedProjectKey,
  isShelfCollapsedLocal,
  toggleShelfCollapsedLocal,
  createViewScope,
  createPlaceholderSync,
  normalizeKey,
  newTextInput,
  clearFocusedField,
  focusThreadContent,
  onInputChange,
  isInputFocused,
  flexTruncateText,
  fairTextWidth,
  getDaemonStatus,
  getDaemonPeers,
  daemonPeersSignature,
  normalizeTitleForCacheSig,
  isTabPendingDeletion,
  isSidebarHidden,
  getSideAnim,
  selectThread,
  pinThread,
  unpinThread,
  requestSettleThread,
  syncAgentOrder,
  publishThreadOrder,
  wakeThread,
  dismissWoke,
  awaitChildrenThread,
  estimateTextW,
  renderPinMark,
  renderThreadStatus,
  resolveThreadStatus,
  settledAge,
  renderCompletion,
  workingLabel,
  toastMessage,
  renderToastStrip,
  activeUrgency,
  attentionPill,
  ATTENTION_PILL,
  formatRelativeAge,
  formatSinceAge,
  formatStatusAge,
  formatWakeIn,
  buildShortcutMap,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  closeActivePopup,
  openNewThreadDialog,
  openNewProjectDialog,
  openSettingsDialog,
  openPrsDialog,
  openArchiveDialog,
  toggleRightPanel,
  openRightPanel,
  snoozeThread,
  archiveThread,
  runStorageCleanup,
  unloadThread,
  resumeThread,
  updateSettings,
  locKey,
  getMachineOptions,
  zedIconBtn,
  zedSearchBar,
  zedSectionHead,
  zedKbd,
  zedMenuRow,
  zedEmpty,
  zedSeg,
  zedPill,
  zedRailRow,
  zedBtn,
  zedInteractive,
  zedListRow,
  zedDisclosureHeader,
  zedHoverGroup,
  zedInertRegion,
  zedScrollRegion,
  zedScrollThumb,
  setQaScopeMeta,
  getQaFrameCollector,
  t,
  getActiveLocale,
  withFrameSnapshot,
  frameShared as shared,
  frameSpaces as spaces,
  framePanes as panes,
  frameTerminals as terminals,
  frameAgents as agents,
  frameFocused as focused,
  frameMachines as machines,
  frameHome as home,
  SIDEBAR_MOTION,
  planSidebarMotion,
  sidebarMoveMarks,
  placeSidebarFlip,
  sidebarSpringOffset,
  sortTrackedPrs,
  settledByPrs,
  prVisual,
  trackedPrTooltip,
  isSessionInAttentionGroup,
  resolveSessionAttentionTone,
  canShowUnreadSettlePill,
  type TrackedPr,
  hostZoom,
  measureHeight,
  measuredHeight,
} from "../../src/keep_core.ts";
import type {
  ActivePopupState,
  KeepSettings,
  KeepState,
  ProjectMeta,
  ResolvedSession,
  ThemePalette,
  ViewScope,
} from "../../src/keep_types.ts";
import type { SidebarFlip, SidebarMovePlan, SidebarRowSlot, SidebarUserMove } from "../../src/keep_ui.ts";
import type { UnifiedProject } from "../../src/keep_core.ts";

/** The hover actions: how far their last button reaches past the content, so its glyph sits near the status edge. */
const TRAY_OUT = 4;
/** What stands in the place of a project's tile on a shelf head. */
const SHELF_ICON: Record<string, string> = {
  working: "spinner",
  attn: "alert-circle",
  snoozed: ACTION_ICON.snooze,
  settled: ACTION_ICON.settle,
};
const BOTTOM_SHELF_KEYS = ["working", "snoozed", "settled"] as const;

// Upper rows and bottom shelves have independent densities. Pins keep full cards in a compact inbox.
const COMPACT_ROW_H = 42;
const SINGLE_PROJECT_ROW_H = 32;
const PROJECT_ROW_H = 58;
const PROJECT_HEAD_H = UI.sectionHeadH;
/** Space above each shelf head, in place of a line. */
const SHELF_GAP = 4;
/** Space under the last row of the shelves, which end at the footer. */
const SHELF_END_PAD = 6;
/** Room an empty top list asks for: a title and two small buttons. */
const EMPTY_LIST_H = 134;
/** Space above every project but the first. */
const PROJECT_GAP = 12;
/** Inbox rows that come before the rows of the Working shelf when the window is short. */
const INBOX_NEED_ROWS = 6;
/** Title width a one-line row keeps before its status shrinks to an icon, and while its actions show. */
const MIN_TITLE_W = 120;
const MIN_HOVER_TITLE_W = 80;
/** Between a one-line row's title and what follows it. */
const TITLE_GAP = 10;
const CARD_PADDING = 6;
const CARD_LINE_GAP = 2;
/** How much wider medium and semibold run than the regular weight `estimateTextW` measures. */
const MEDIUM_W = 1.025;
const SEMIBOLD_W = 1.05;
/** A title this much too long for its line is cut: a second line would make every card taller for a word's end. */
const TITLE_SLACK = 16;
/** The "Bar" selection indicator, and the side padding after it that puts row content on the sidebar's inset. */
const RAIL_W = 3;
const ROW_PAD = UI.inset - RAIL_W;
/** Bar padding beside an icon button, whose own padding completes the inset. */
const BAR_PAD = UI.inset - (UI.iconBtn - UI.icon) / 2;
/** Where the arrow of a project or shelf head starts: its ink is on the inset, its label on the titles' column. */
const HEAD_ARROW_X = UI.inset - 2;
/** Between a head's arrow and its icon. */
const PROJECT_ARROW_GAP = 2;
/** Icon and gap before the name on project heads and their rows. */
const GROUP_ICON = 14;
const GROUP_ICON_GAP = 6;
/** By Project rows step in 12px from their project's head. */
const GROUP_INDENT = HEAD_ARROW_X + UI.iconXs + PROJECT_ARROW_GAP + 12 - UI.inset;
/** What a card's text column gives up of the sidebar's width: both insets, the icon column and its gap. */
const CARD_TEXT_INSET = 55;
/** Rows this far outside the visible part of a list are drawn, the rest only hold their place. */
const ROW_OVERSCAN = 400;
/** When a requested scroll has been laid out. */
const SCROLL_SETTLE_MS = 50;
/** The row over the list's top edge that stands for the pinned cards above it. */
const PINNED_ROW_H = 28;
/** A model sync that has not run after this long was dropped with an overrun host turn. */
const MODEL_SYNC_LOST_MS = 1000;
// Full cards keep one order at every width; the width only decides how many lines they take.
// Widths are for the default 13px UI font and scale with it.
type CardTier = "narrow" | "medium" | "wide";
const CARD_NARROW_BELOW = 300;
const CARD_WIDE_FROM = 400;
/** A tier is left this far past the width it was entered at, so a drag along a boundary holds still. */
const CARD_TIER_SLACK = 10;

/**
 * Where a list scrolls to show `row`, or null when it stays. A row starts at the
 * top edge, by the smallest move. Rows of `keep` that are on screen stay there, and
 * win over a row that has no room beside them (`force`: the row wins).
 */
function revealOffset(
  row: { y: number; h: number },
  rows: Array<{ y: number }>,
  keep: Array<{ y: number; h: number }>,
  at: number,
  viewH: number,
  force: boolean
): number | null {
  if (row.y >= at && row.y + row.h <= at + viewH) return null;
  let top = row.y;
  let bottom = row.y + row.h;
  for (const k of keep) {
    if (k.y >= at + viewH || k.y + k.h <= at) continue;
    top = Math.min(top, k.y);
    bottom = Math.max(bottom, k.y + k.h);
  }
  if (bottom - top > viewH) {
    if (!force) return null;
    top = row.y;
    bottom = row.y + row.h;
  }
  // All the way up when the row stays in view there: the pinned cards are at the top.
  if (row.y < at) return bottom <= viewH ? 0 : top;
  const least = bottom - viewH;
  return rows.reduce((best, r) => (r.y >= least && r.y < best ? r.y : best), top);
}

/** A thread to look at: running, waiting for the user, or with an unread result. */
function isLiveRow(item: ResolvedSession): boolean {
  return (
    Boolean(item.unread || item.isWorkingNow) || resolveSessionAttentionTone(item, { includeUnread: false }) != null
  );
}

/** The title color: `c.fg` for live rows, `c.dim` for read and finished ones. */
function rowTitleColor(c: ThemePalette, item: ResolvedSession, marked: boolean, recessive: boolean): Color {
  if (item.isUntitled && !item.promotedBranchTitle) return c.muted;
  if (marked) return c.fg;
  if (!isLiveRow(item)) return c.dim;
  return recessive ? c.muted : c.fg;
}

/** Width the hover actions of an active thread take. */
function trayWidth(item: ResolvedSession): number {
  return (item.isAwaitingChildren || item.canAwaitChildren ? 4 : 3) * (UI.iconBtn + 2) - 2;
}

function metaNote(c: ThemePalette, text: string): Element {
  return div().flex_none().text_size(UI.fsMeta).line_height(UI.metaLine).text_color(c.dim).child(text);
}

/** One line of text with the searched part marked, or null when `text` does not hold it. */
function matchedText(c: ThemePalette, text: string, q: string, size: number, color: Color): Element | null {
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  if (at < 0) return null;
  const end = at + q.length;
  return h_flex()
    .min_w(0)
    .overflow_hidden()
    .text_size(size)
    .text_color(color)
    .when(at > 0, (el) => el.child(div().flex_none().child(text.slice(0, at))))
    .child(div().flex_none().font_semibold().text_color(c.accentText).child(text.slice(at, end)))
    .when(end < text.length, (el) => el.child(div().min_w(0).truncate().child(text.slice(end))));
}

/** Host icons take no tooltip, so the box around them carries it. */
function withTip(el: Element, tip: string): Element {
  return div().flex_none().tooltip(tip).child(el);
}

/** A planned row motion while it plays; `step` advances on the boundaries from `sidebarMoveMarks`. */
interface SidebarMove extends SidebarMovePlan {
  seq: number;
  flightId: number;
  step: number;
  /** The row as it looked where it left from, drawn as the departing ghost. */
  fromItem: ResolvedSession | null;
  lastFromSlot?: SidebarRowSlot | null;
  /** The row as it is now, drawn in flight. */
  toItem: ResolvedSession | null;
  /** When a glide lands (its landing step), so a late fade-out still finishes before it. */
  landAt: number | null;
  /** The flight's opacity target and the fade duration chosen when that target was set. */
  fade: { visible: boolean; ms: number } | null;
  /** The flight's position target and the travel duration chosen when that target was set. */
  track: { y: number; ms: number } | null;
}

/** Where one row container (top list or a shelf body) sits in the sidebar body this frame. */
interface MotionGeom {
  /** Body y of the container content's first pixel, after scrolling. */
  origin: number;
  /** Visible body range of the container. */
  lo: number;
  hi: number;
  /** Body y of the header that stands in for rows that are not drawn. */
  hdr: number;
  /** False when the scroll offset cannot be read (Herdr 0.1.17) and the container scrolls. */
  measured: boolean;
  /** Scroll offset folded into `origin`, and whether the container scrolls at all. */
  scrollY: number;
  scrolls: boolean;
}

const DEFAULT_COLLAPSED_SHELVES = new Set(["snoozed", "settled"]);

type SidebarProjectEntry = ProjectMeta & {
  spaceIds: any[];
  rows: ResolvedSession[];
  totalThreads: number;
  memberKeys?: string[];
  hostCount?: number;
  bindingCount?: number;
  bindings?: any[];
  isMultiMachine?: boolean;
  isMultiHost?: boolean;
  isMultiBinding?: boolean;
  repoIdentity?: string | null;
  faviconMachine?: string | null;
  icon?: string | null;
  remote?: { forge: string; slug: string; url: string } | null;
};

type SidebarProjectGroup = SidebarProjectEntry & {
  attnCount: number;
};

function flatMapSig(obj: unknown): string {
  if (obj === null || obj === undefined) return "";
  if (typeof obj !== "object") return String(obj);
  if (Array.isArray(obj)) {
    if (obj.length === 0) return "[]";
    let out = `[${obj.length}`;
    for (let i = 0; i < obj.length; i++) out += `,${flatMapSig(obj[i])}`;
    return `${out}]`;
  }
  const rec = obj as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0) return "";
  let out = `${keys.length}`;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out += `|${k}=${flatMapSig(rec[k])}`;
  }
  return out;
}

function settingsOutboxSig(outboxArr: any[] | null | undefined): string {
  if (!Array.isArray(outboxArr) || outboxArr.length === 0) return "";
  let settingsEntries: any[] | null = null;
  for (let i = 0; i < outboxArr.length; i++) {
    const entry = outboxArr[i];
    if (typeof entry?.method === "string" && entry.method.startsWith("settings.")) {
      if (!settingsEntries) settingsEntries = [];
      settingsEntries.push(entry);
    }
  }
  return settingsEntries ? JSON.stringify(settingsEntries) : "";
}

/** How long a thread that finished unloading may be missing from the host before its row is dropped. */
const UNLOADED_HOLD_MS = 8000;
/** How long a shelved thread may be missing before the daemon reports that it was unloaded. */
const UNLOAD_REPORT_HOLD_MS = 1200;

/** The host lists a frame is drawn from. */
interface SidebarHost {
  spaces: ReturnType<typeof spaces>;
  panes: ReturnType<typeof panes>;
  terms: ReturnType<typeof terminals>;
  agents: ReturnType<typeof agents>;
}

/** A tab the host dropped, as it was in the last frame that had it. */
interface HeldTab {
  space: SidebarHost["spaces"][number];
  spaceIndex: number;
  tab: SidebarHost["spaces"][number]["tabs"][number];
  tabIndex: number;
  panes: SidebarHost["panes"];
  terms: SidebarHost["terms"];
  agents: SidebarHost["agents"];
  since: number;
  shown: boolean;
}

interface SidebarModelCache {
  sig: string;
  palette: ThemePalette;
  /** The settings, search and filter the rows were built for: a frame lays them out with the same ones. */
  settings: KeepSettings;
  rawQuery: string;
  q: string;
  projFilter: string | null;
  settledLimit: number;
  expandedSettled: boolean;
  /** Archived threads whose title matches the search. */
  archivedMatches: number;
  nextTimeTransitionAt: number | null;
  projectsMap: Map<string, SidebarProjectEntry>;
  projectList: SidebarProjectEntry[];
  attnRows: ResolvedSession[];
  workingRows: ResolvedSession[];
  pinnedRows: ResolvedSession[];
  activeRows: ResolvedSession[];
  snoozedRows: ResolvedSession[];
  settledRows: ResolvedSession[];
  searchMatches: ResolvedSession[];
  /** Title widths in em by thread, for the lines a card needs. */
  titleEms: Map<string, number>;
  shownSettled: ResolvedSession[];
  hasMoreSettled: boolean;
  projectGroups: SidebarProjectGroup[];
  orderedAddrs: string[];
  archivedCount: number;
  openPrCount: number;
  hasBottomShelves: boolean;
  filterProject: SidebarProjectEntry | null;
  filterName: string;
  resolvedFilterKey: string | null;
}

interface ShelfRow {
  item: ResolvedSession;
  y: number;
  h: number;
  /** False when the row is not drawn (collapsed shelf, past "show more"). */
  drawn: boolean;
}

interface BottomShelf {
  key: string;
  hdrH: number;
  head: Element;
  /** Shut by the user; it may still show the open thread's row. */
  folded: boolean;
  /** Shows no row at all. */
  collapsed: boolean;
  rows: ShelfRow[];
  extras: Array<{ key: string; y: number; h: number; node: Element }>;
  contentH: number;
  allocH: number;
  needsScroll: boolean;
}

/** One entry of a list without row motion (search, By Project), built only when it is drawn. */
interface FlowEntry {
  y: number;
  h: number;
  /** The thread of a row, which may be replaced by a spacer. */
  tabId: string | null;
  build: () => Element;
}

function isSectionCollapsed(
  st: { ui?: { collapsedSections?: Record<string, boolean> } } | KeepState | null | undefined,
  key: string
): boolean {
  const map = st?.ui?.collapsedSections || {};
  if (Object.hasOwn(map, key)) return Boolean(map[key]);
  if (key.startsWith("proj:")) return isProjectCollapsedLocal(key.slice(5));
  if (key === "attn" || key === "working" || key === "snoozed" || key === "settled") {
    return isShelfCollapsedLocal(key);
  }
  return DEFAULT_COLLAPSED_SHELVES.has(key);
}

export default class KeepSidebar extends View {
  _closed?: boolean;
  search!: InputState;
  searchQuery!: string;
  private searchCursor: string | null = null;
  private searchTarget: string | null = null;
  _scope!: ViewScope | null;
  _syncPlaceholder!: () => void;
  hoveredRow!: string | null;
  private _hoveredGroup: string | null = null;
  /** The control whose popup is open, or null. */
  private _popupTrigger: string | null = null;
  workTickScheduled!: boolean;
  _cancelWorkTick!: (() => void) | null;
  _workTickAt!: number;
  _waitingRows!: ResolvedSession[];
  _filterPress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _snoozePress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _projMenuPress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _modelCache!: SidebarModelCache | null;
  /** When a model sync was scheduled; 0 once it ran. */
  _modelSyncAt!: number;
  /** A hidden sidebar syncs nothing, so its model may be old until the next sync: rows must not travel out of it. */
  _modelParked!: boolean;
  _rowMemo = createSessionRowMemo();
  _spaceProjectMemo = new Map<string, { key: string; proj: ReturnType<typeof resolveEffectiveProject> }>();
  _unifiedMemo: { key: string; list: UnifiedProject[] } | null = null;
  _syncedOrderedAddrs!: string[] | null;
  viewH!: number;
  viewW!: number;
  handle!: FocusHandle | null;
  topScroll!: ScrollHandle | null;
  shelfScrolls!: Record<string, ScrollHandle>;
  _motionPrev!: Map<string, SidebarRowSlot> | null;
  _motionItems!: Map<string, ResolvedSession>;
  _motionCtx!: string;
  _motionGeom!: Map<string, MotionGeom>;
  /** Set once a frame had rows, so a later empty layout is a real state to animate from. */
  _motionSeeded!: boolean;
  /** The newest user mark already explained by a move, per thread. */
  _userMovesSeen!: Map<string, number>;
  /** User marks that came with the model the next frame draws. */
  _userMoves!: Record<string, SidebarUserMove>;
  _moves!: Map<string, SidebarMove>;
  _moveTimers!: Map<string, Array<() => void>>;
  _moveSeq!: number;
  /** Flow slots by `container:id`, and the ones this frame drew (see `flowSlot`). */
  _flips!: Map<string, SidebarFlip>;
  _flipSeen!: Set<string>;
  _flipTimer!: (() => void) | null;
  /** The previous frame's host lists, with the tabs being deleted at that time. */
  _hostPrev!: (SidebarHost & { deleting: Record<string, boolean> | null }) | null;
  _heldTabs!: Map<string, HeldTab>;
  _heldTimer!: (() => void) | null;
  _userDockRatio!: number | null;
  _dragPreviewRatio!: number | null;
  _sashHovered!: boolean;
  _sashDragging!: boolean;
  _sashResetAnim!: boolean;
  _sashDrag!: { startY: number; startBotH: number; avail: number; minH: number; maxH: number } | null;
  _prevViewH!: number;
  _prevShelfCollapsed!: Record<string, boolean> | null;
  private _prevShelfFolded: Record<string, boolean> = {};
  _prevShelfSnapshots!: Record<string, { rows: ShelfRow[]; contentH: number; allocH: number; scrollY: number }>;
  _closingShelves!: Map<
    string,
    { rows: ShelfRow[]; contentH: number; allocH: number; scrollY: number; cancel: (() => void) | null }
  >;
  /** Laid-out body height of each bottom shelf (`measureHeight`), so a shelf that fits closes around its rows. */
  _shelfBodyH!: Record<string, number>;
  private previousDensity = "";
  private previousShelfDensity = "";
  /** Title lines every card reserves now; 0 before the first frame. */
  private _titleLines = 0;
  /** The sidebar width under which some listed title needs a second line. */
  private _wrapBelow = 0;
  /** The pointer is over the list or the shelves, so their rows keep their height. */
  private _hoveredLists = new Set<string>();
  /** How many rows a short window leaves the Working shelf; null before the first layout. */
  private _workingLimit: number | null = null;
  /** The user asked for every row of a capped Working shelf. */
  private _workingAll = false;
  /** The open thread, when the user folded its shelf over it: the shelf's head is marked in place of its row. */
  private _foldedOver: string | null = null;
  /** A change of `_workingLimit` waits until the pointer leaves the lists. */
  private _capPending = false;
  /** The search of this frame, and the result the arrow keys are on while the field has focus. */
  private _query = "";
  private _cursorTab: string | null = null;
  /** The lists this frame lays out with more rows than room. */
  private _scrolling: Record<string, { contentH: number; viewH: number; rows: number }> = {};
  private _cardTier: CardTier = "medium";
  _shelfBatchMs!: number;
  _shelfBatchUntil!: number;
  _scrollEdgeState!: Record<string, { top: boolean; bottom: boolean }>;
  _cancelScrollEdgeTimers!: Array<() => void>;
  /** Scroll offset each list with undrawn rows was last drawn for. */
  _drawnAt!: Record<string, number>;
  /** The place a requested scroll goes to; its rows stay drawn until the scroll lands. */
  _reveal!: { container: string; y: number; h: number } | null;
  /** The thread and mode whose row was last brought into view. */
  _revealSig!: string;
  /** The open thread's row in the top list as the last frame laid it out. */
  private _openRow: { y: number; h: number; viewH: number } | null = null;
  /** The open thread's row had no room beside the waiting ones; it is shown once it has, unless the user scrolls. */
  private _revealOwed = false;
  /** Where the pinned cards of the inbox end, and whether the last frame drew the row that stands for them. */
  private _pinnedEnd = 0;
  private _pinnedAway = false;
  private _pinnedRowHovered = false;
  /** The pointer over the list holds back a reveal. */
  private _openHeld = false;

  private bindSearch(input: InputState) {
    onInputChange(input, (_e, c2) => {
      this.searchQuery = input.value();
      this.searchCursor = this.searchTarget = null;
      this.scrollList("top", 0, 0, 0);
      setUi({ searchQuery: this.searchQuery });
      this.syncModel();
      c2.notify();
    });
    input.on("submit", () => {
      if (this.searchTarget && input.value().trim()) selectThread(this.searchTarget);
    });
  }

  private makeSearchInput(value: string, focused: boolean): InputState {
    const input = newTextInput(
      { placeholder: t("sidebar.searchPlaceholder"), value },
      {
        initialFocused: focused,
        field: "sidebar-search",
      }
    );
    this.bindSearch(input);
    return input;
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    this._scope = createViewScope(this, cx, { modName: "keep-sidebar", slot: "sidebar" });
    this.hoveredRow = null;
    this.searchQuery = "";
    this.workTickScheduled = false;
    this._cancelWorkTick = null;
    this._workTickAt = 0;
    this._waitingRows = [];
    this._filterPress = null;
    this._snoozePress = null;
    this._projMenuPress = null;
    this._modelCache = null;
    this._modelSyncAt = 0;
    this._modelParked = false;
    this._syncedOrderedAddrs = null;
    this.searchCursor = this.searchTarget = null;
    this.viewH = 0;
    this.viewW = 0;
    this.handle = cx.focus_handle();
    this.topScroll = ScrollHandle.new();
    this.shelfScrolls = Object.fromEntries(BOTTOM_SHELF_KEYS.map((key) => [key, ScrollHandle.new()]));
    this._motionPrev = null;
    this._motionItems = new Map();
    this._motionCtx = "";
    this._motionGeom = new Map();
    this._motionSeeded = false;
    this._userMovesSeen = new Map();
    this._userMoves = {};
    this._moves = new Map();
    this._moveTimers = new Map();
    this._moveSeq = 0;
    this._flips = new Map();
    this._flipSeen = new Set();
    this._flipTimer = null;
    this._hostPrev = null;
    this._heldTabs = new Map();
    this._heldTimer = null;
    this._userDockRatio = null;
    this._dragPreviewRatio = null;
    this._sashHovered = false;
    this._sashDragging = false;
    this._sashResetAnim = false;
    this._sashDrag = null;
    this._prevViewH = 0;
    this._prevShelfCollapsed = null;
    this._prevShelfSnapshots = {};
    this._closingShelves = new Map();
    this._shelfBodyH = {};
    this._shelfBatchMs = 0;
    this._shelfBatchUntil = 0;
    this._scrollEdgeState = {};
    this._cancelScrollEdgeTimers = [];
    this._drawnAt = {};
    this._pinnedEnd = 0;
    this._pinnedAway = false;
    this._pinnedRowHovered = false;
    this._reveal = null;
    this._revealSig = "";
    this.search = this.makeSearchInput("", false);
    this._syncPlaceholder = createPlaceholderSync(this._scope, [
      {
        get: () => this.search,
        set: (next) => {
          this.search = next;
        },
        make: (value, focused) => this.makeSearchInput(value, focused),
      },
    ]);
    this.syncModel();

    setShared("frame.welcomed", "finished");
    closeOverlay("frame-welcome");

    if (!checking()) {
      this._scope.spawn(async (cCmd, isClosed) => {
        while (!isClosed()) {
          const cmd = await nextCommand().catch(() => null);
          if (!cmd || isClosed()) break;
          const f = focused();
          const tabId = f?.tab;
          if (cmd === "toggle_settle" && tabId) {
            const sess = lookupSessionView(getState().sessions, tabId);
            requestSettleThread(tabId, sess?.shelf !== "settled", "shortcut");
          } else if (cmd === "open_snooze" && tabId) {
            toggleAnchoredPopup({
              triggerId: `cmd-snz-${tabId}`,
              fromShortcut: true,
              mod: "keep-snooze",
              width: UI.popupSnoozeW,
              props: { tabId },
            });
          } else if (cmd === "toggle_pin" && tabId) {
            const sess = lookupSessionView(getState().sessions, tabId);
            if (sess?.shelf === "pinned" || sess?.pinnedAt != null) unpinThread(tabId);
            else pinThread(tabId);
          } else if (cmd === "toggle_panel") {
            toggleRightPanel(null, cCmd);
          } else if (cmd === "snooze_5s" && tabId) {
            snoozeThread(tabId, Date.now() + 5000);
          } else if (cmd === "archive_cur" && tabId) {
            archiveThread(tabId, true);
          } else if (cmd === "unload_cur" && tabId) {
            await unloadThread(tabId, true);
          } else if (cmd === "resume_cur" && tabId) {
            await resumeThread(tabId);
          } else if (cmd === "run_cleanup") {
            await runStorageCleanup({ force: true });
          } else if (cmd === "test_grace_2") {
            updateSettings({ unloadGraceSeconds: 2 });
          } else if (cmd === "test_wt_0") {
            const curWc = getSettings().worktreeCleanup;
            updateSettings({ worktreeCleanup: { ...curWc, worktreeSettledAfterDays: 0 } });
          } else if (cmd === "restore_defaults") {
            const curWc = getSettings().worktreeCleanup;
            updateSettings({
              boringSidebarEnabled: false,
              unloadGraceSeconds: 10,
              worktreeCleanup: { ...curWc, worktreeSettledAfterDays: null },
            });
            this.searchQuery = "";
            this.search.set_value("");
            setUi({ rightPanelTab: "diff", projectFilter: null, searchQuery: "" });
          } else if (cmd === "toggle_boring_sidebar") {
            updateSettings({ boringSidebarEnabled: !getSettings().boringSidebarEnabled });
          } else if (cmd === "open_settings_general") {
            openSettingsDialog({ tab: "general" });
          } else if (cmd === "open_settings_storage") {
            openSettingsDialog({ tab: "storage" });
          } else if (cmd === "open_settings_threads") {
            openSettingsDialog({ tab: "threads" });
          } else if (cmd === "open_settings_memory") {
            openSettingsDialog({ tab: "memory" });
          } else if (cmd === "open_settings_machines") {
            openSettingsDialog({ tab: "machines" });
          } else if (cmd === "open_settings_agents") {
            openSettingsDialog({ tab: "agents" });
          } else if (cmd === "open_new_project") {
            openNewProjectDialog({});
          } else if (cmd === "test_folder_browser") {
            openNewProjectDialog({ openBrowser: true });
          } else if (cmd === "open_project_filter") {
            toggleAnchoredPopup({
              triggerId: "cmd-filter",
              fromShortcut: true,
              mod: "keep-project-filter",
              width: UI.popupFilterW,
              props: {},
            });
          } else if (cmd === "open_prs") {
            openPrsDialog({});
          } else if (cmd === "open_context_menu" && tabId) {
            toggleAnchoredPopup({
              triggerId: `cmd-cm-${tabId}`,
              fromShortcut: true,
              mod: "keep-context-menu",
              width: UI.popupMenuW,
              props: { tabId, spaceId: f?.space },
            });
          } else if (cmd === "open_diff") {
            openRightPanel("diff", cCmd);
          } else if (cmd === "open_files") {
            openRightPanel("files", cCmd);
          } else if (cmd === "open_details") {
            openRightPanel("details", cCmd);
          } else if (cmd === "focus_search") {
            this.search?.focus?.();
            cCmd.notify();
            this._scope?.after?.(
              35,
              () => {
                if (
                  !this._closed &&
                  !(shared("keep.activePopup") as ActivePopupState | null)?.open &&
                  String(this.searchQuery || "").trim().length > 0 &&
                  !isInputFocused(this.search)
                ) {
                  this.search?.focus?.();
                }
              },
              cCmd
            );
          }
        }
      });
    }
  }

  close(): void | Promise<void> {
    this.cancelWorkTick();
    this.cancelClosingShelves();
    this.cancelScrollEdgeTimers();
    this._sashDrag = null;
    this._sashHovered = false;
    this._sashDragging = false;
    this._dragPreviewRatio = null;
    const closing = this._scope?.close();
    this._scope = null;
    this.search?.release();
    clearFocusedField("sidebar-search");
    this.handle?.release?.();
    this.handle = null;
    this.topScroll?.release();
    this.topScroll = null;
    for (const handle of Object.values(this.shelfScrolls || {})) handle?.release?.();
    this.shelfScrolls = {};
    this.clearMoves();
    this.clearFlips();
    this.clearHeldTabs();
    this._motionPrev = null;
    return closing;
  }

  clearHeldTabs(): void {
    this._heldTimer?.();
    this._heldTimer = null;
    this._heldTabs?.clear();
    this._hostPrev = null;
  }

  /**
   * Keeps the row of a thread that is being unloaded. The host drops a tab when its last
   * terminal ends and adds it back with the dormant pane, so in between the tab is put back
   * where it was. A tab the user closed or deleted is not held.
   */
  holdUnloadingTabs(host: SidebarHost, sessions: KeepState["sessions"], now: number): SidebarHost {
    this._heldTimer?.();
    this._heldTimer = null;
    const prev = this._hostPrev;
    const deleting = shared("keep.pendingDeletedTabs") as Record<string, boolean> | null;
    this._hostPrev = { ...host, deleting };
    const present = new Set<string>();
    for (const sp of host.spaces) for (const tab of sp.tabs || []) present.add(tab.id);

    prev?.spaces.forEach((space, spaceIndex) => {
      (space.tabs || []).forEach((tab, tabIndex) => {
        if (present.has(tab.id) || prev.deleting?.[tab.id]) return;
        const tabPanes = prev.panes.filter((p) => p.tab === tab.id);
        const addrs = new Set(tabPanes.map((p) => p.terminal).filter(Boolean));
        // A dormant tab has nothing left to unload: it went away because it was closed.
        if (!addrs.size) return;
        this._heldTabs.set(tab.id, {
          space,
          spaceIndex,
          tab,
          tabIndex,
          panes: tabPanes,
          terms: prev.terms.filter((x) => addrs.has(x.address)),
          agents: prev.agents.filter((x) => addrs.has(x.address)),
          since: now,
          shown: false,
        });
      });
    });
    if (!this._heldTabs.size) return host;

    let nextExpiry = Infinity;
    const shown: HeldTab[] = [];
    for (const [tabId, held] of this._heldTabs) {
      const sess = lookupSessionView(sessions, tabId);
      if (sess?.unloading) held.since = now;
      if (present.has(tabId) || !sess || isTabPendingDeletion(tabId) || now >= held.since + UNLOADED_HOLD_MS) {
        this._heldTabs.delete(tabId);
        continue;
      }
      const unloaded = Boolean(sess.unloading) || sess.residency === "unloaded";
      // An automatic unload can end the terminal before its session update arrives.
      const mayUnload = (sess.shelf === "settled" || sess.shelf === "snoozed") && sess.guards?.canAutoUnload !== false;
      const until = held.since + (unloaded ? UNLOADED_HOLD_MS : mayUnload ? UNLOAD_REPORT_HOLD_MS : 0);
      held.shown = now < until;
      if (!held.shown) continue;
      shown.push(held);
      nextExpiry = Math.min(nextExpiry, until);
    }
    if (!shown.length) return host;

    if (!checking()) {
      this._heldTimer =
        this._scope?.after(nextExpiry - now, () => {
          this._heldTimer = null;
          if (!this._closed) this._scope?.notify?.();
        }) ?? null;
    }
    const nextSpaces = [...host.spaces];
    shown.sort((a, b) => a.spaceIndex - b.spaceIndex || a.tabIndex - b.tabIndex);
    for (const held of shown) {
      const at = nextSpaces.findIndex((sp) => sp.id === held.space.id);
      if (at < 0) {
        nextSpaces.splice(held.spaceIndex, 0, { ...held.space, tabs: [held.tab] });
      } else {
        const tabs = [...(nextSpaces[at].tabs || [])];
        tabs.splice(held.tabIndex, 0, held.tab);
        nextSpaces[at] = { ...nextSpaces[at], tabs };
      }
    }
    return {
      spaces: nextSpaces,
      panes: [...host.panes, ...shown.flatMap((held) => held.panes)],
      terms: [...host.terms, ...shown.flatMap((held) => held.terms)],
      agents: [...host.agents, ...shown.flatMap((held) => held.agents)],
    };
  }

  private isUnloading(item: ResolvedSession): boolean {
    return Boolean(item.session?.unloading);
  }

  cancelClosingShelves(): void {
    for (const entry of this._closingShelves?.values() || []) {
      entry?.cancel?.();
    }
    this._closingShelves?.clear();
  }

  cancelScrollEdgeTimers(): void {
    for (const cancel of this._cancelScrollEdgeTimers || []) {
      cancel?.();
    }
    if (this._cancelScrollEdgeTimers) this._cancelScrollEdgeTimers.length = 0;
  }

  /**
   * Where a list stands in this frame. A handle still has the offset of the last layout, which the
   * host cuts to the new end when it lays out this one.
   */
  private listOffset(container: string): number {
    const list = this._scrolling[container];
    if (!list) return 0;
    const handle = container === "top" ? this.topScroll : this.shelfScrolls?.[container];
    return Math.min(Math.max(0, Number(handle?.offset?.()?.y) || 0), list.contentH - list.viewH);
  }

  /** `listOffset`, or the place a pending reveal takes the list to. */
  private targetOffset(container: string): number {
    const list = this._scrolling[container];
    return list && this._reveal?.container === container
      ? Math.min(this._reveal.y, list.contentH - list.viewH)
      : this.listOffset(container);
  }

  /** Which edges of each list hide rows, from the heights of this frame and not of the last layout. */
  private readScrollEdges(): Record<string, { top: boolean; bottom: boolean }> {
    const zoom = hostZoom();
    return Object.fromEntries(
      Object.entries(this._scrolling).map(([key, { contentH, viewH, rows }]) => {
        const y = this.targetOffset(key);
        // At a fractional zoom the host rounds each row by up to half a pixel.
        const slack = 1 + (Number.isInteger(zoom) ? 0 : (rows * 0.5) / zoom);
        return [key, { top: y > 1, bottom: contentH - viewH - y > slack }];
      })
    );
  }

  /** Whether a list scrolled, which repaints without a render, so far that the last frame no longer fits. */
  private scrolledPastFrame(): boolean {
    return (
      this.pinnedAwayAt(this.targetOffset("top")) !== this._pinnedAway ||
      this.rowWindowMoved() ||
      Object.entries(this.readScrollEdges()).some(
        ([key, edge]) =>
          edge.top !== this._scrollEdgeState[key]?.top || edge.bottom !== this._scrollEdgeState[key]?.bottom
      )
    );
  }

  /** The offset moves only after the wheel event. */
  private scheduleScrollEdgeSync(cx: Context): void {
    if (checking() || this._closed || !this._scope) return;
    this.cancelScrollEdgeTimers();
    const check = () => {
      if (checking() || this._closed) return;
      if (this.scrolledPastFrame()) this._scope?.notify?.();
    };
    for (const delay of [45, 160]) {
      const cancel = this._scope.after(delay, check, cx);
      if (cancel) this._cancelScrollEdgeTimers.push(cancel);
    }
  }

  /**
   * Scrolls a list to its child `index`, which sits at `y`, and keeps the rows there drawn meanwhile.
   * A child that `fills` the view follows its height while a shelf opens or closes: shorter than the
   * view, it would come to rest away from the top edge.
   */
  private scrollList(container: string, index: number, y: number, h: number, fills = false): void {
    const handle = container === "top" ? this.topScroll : this.shelfScrolls?.[container];
    if (!handle) return;
    handle.scroll_to_item?.(index);
    const target = { container, y, h };
    this._reveal = target;
    const settle = () => {
      if (this._reveal !== target) return;
      if (fills && Date.now() < this._shelfBatchUntil + SCROLL_SETTLE_MS) {
        target.h = Number(handle.viewport_size?.()?.height) || target.h;
        handle.scroll_to_item?.(index);
        this._scope?.after(SCROLL_SETTLE_MS, settle);
      } else {
        this._reveal = null;
      }
      // Also takes the mark out of the list, whose length the scrollbar shows.
      this._scope?.notify?.();
    };
    this._scope?.after(SCROLL_SETTLE_MS, settle);
  }

  /** Whether a list scrolled to `at` shows no pinned card below the row that stands for them. */
  private pinnedAwayAt(at: number): boolean {
    return this._pinnedEnd > 0 && at + PINNED_ROW_H >= this._pinnedEnd;
  }

  /** Brings a row into view by `revealOffset`, through the mark drawn as the list's child 1. False when it has no room. */
  private revealRow(
    container: string,
    row: { y: number; h: number },
    rows: Array<{ y: number }>,
    waiting: Array<{ y: number; h: number }>,
    viewH: number
  ): boolean {
    const handle = container === "top" ? this.topScroll : this.shelfScrolls?.[container];
    // Herdr 0.1.17 cannot say where a list is scrolled to.
    if (typeof handle?.offset !== "function") {
      this.scrollList(container, 1, row.y, row.h);
      return true;
    }
    const at = this.listOffset(container);
    const end = this._scrolling[container].contentH - viewH;
    const offsetBelow = (over: number) => {
      const top = revealOffset(row, rows, waiting, at + over, viewH - over, waiting.includes(row));
      // At the end of the list the last row meets the bottom edge, and the first one shown may be cut.
      return top === null ? null : Math.min(Math.max(0, top - over), end);
    };
    const over = container === "top" && this.pinnedAwayAt(at) ? PINNED_ROW_H : 0;
    let target = offsetBelow(over);
    // The way there may bring the pinned row in or take it out.
    if (target !== null && container === "top") {
      const overThen = this.pinnedAwayAt(target) ? PINNED_ROW_H : 0;
      if (overThen !== over) target = offsetBelow(overThen);
    }
    if (target === null) return row.y >= at + over && row.y + row.h <= at + viewH;
    // As tall as the view: scrolling it into view puts its top at the top edge from either side.
    this.scrollList(container, 1, target, Number(handle.viewport_size?.()?.height) || viewH, true);
    return true;
  }

  /** Which rows of a scrolling list to draw this frame: those near its visible part or near a pending scroll. */
  private rowWindow(container: string, contentH: number, viewH: number): (y: number, h: number) => boolean {
    const handle = container === "top" ? this.topScroll : this.shelfScrolls?.[container];
    // Herdr 0.1.17 cannot say where a list is scrolled to.
    if (contentH <= viewH + ROW_OVERSCAN || typeof handle?.offset !== "function") return () => true;
    const at = this.listOffset(container);
    this._drawnAt[container] = at;
    const reveal = this._reveal?.container === container ? this._reveal : null;
    return (y, h) =>
      (y + h > at - ROW_OVERSCAN && y < at + viewH + ROW_OVERSCAN) ||
      (reveal !== null && y + h > reveal.y - viewH && y < reveal.y + reveal.h + viewH);
  }

  /** Whether a list scrolled (or is about to, by `by`) far enough that its undrawn rows come near. */
  private rowWindowMoved(by = 0): boolean {
    for (const [container, at] of Object.entries(this._drawnAt)) {
      const handle = container === "top" ? this.topScroll : this.shelfScrolls?.[container];
      if (Math.abs((Number(handle?.offset?.()?.y) || 0) - at) + by > ROW_OVERSCAN / 2) return true;
    }
    return false;
  }

  /** Scrolling repaints without a render, so a list draws its next rows while the wheel turns. */
  private onListWheel(ev: ScrollWheelEvent, cx: Context): void {
    this._revealOwed = false;
    this._openRow = null;
    this._reveal = null;
    if (this.rowWindowMoved(Math.abs(Number(ev?.delta?.y) || 0) / hostZoom())) cx.notify();
    this.scheduleScrollEdgeSync(cx);
  }

  /** Holds the place of a row too far away to draw. */
  private rowSpacer(id: string, tabId: string, h: number): Element {
    // The element that would report the pointer leaving is gone.
    if (this.hoveredRow === tabId) this.hoveredRow = null;
    return div().id(id).w_full().flex_none().h(h);
  }

  /** Marks a list edge that hides more rows. */
  private scrollEdge(c: ThemePalette, id: string, edge: "top" | "bottom", visible: boolean, ms: number): Element {
    const line = div()
      .id(id)
      .absolute()
      .left(0)
      .right(0)
      .border_color(c.borderStrong)
      .opacity(visible ? 1 : 0)
      .transition("opacity", { duration: ms, easing: "ease-out" });
    return edge === "top" ? line.top(0).border_t(1) : line.bottom(0).border_b(1);
  }

  cancelMove(tabId: string): void {
    const cancels = this._moveTimers?.get(tabId);
    if (cancels) {
      this._moveTimers.delete(tabId);
      for (const cancel of cancels) cancel?.();
    }
    this._moves?.delete(tabId);
  }

  clearMoves(): void {
    for (const cancels of [...(this._moveTimers?.values() || [])]) {
      for (const cancel of cancels) cancel?.();
    }
    this._moveTimers?.clear();
    this._moves?.clear();
  }

  /** One tick for live row durations: at the next whole minute of any shown working time or wait age,
   *  since both show minutes. */
  syncWorkingTimer(workingItems: ResolvedSession[], waitingItems: ResolvedSession[], now: number, cx: Context) {
    if (checking() || this._closed || (workingItems.length === 0 && waitingItems.length === 0)) {
      this.cancelWorkTick();
      return;
    }
    const nextMinute = (since: number) => Math.max(120, 60000 - (Math.max(0, now - since) % 60000) + 25);
    let delay = 60000;
    for (const item of workingItems) delay = Math.min(delay, nextMinute(item.workingSince));
    for (const item of waitingItems) delay = Math.min(delay, nextMinute(item.statusSince));
    const at = now + delay;
    // A pending tick that fires in time stays; a later one (armed for a wait age before a row started
    // working) is replaced so the working seconds keep counting.
    if (this.workTickScheduled && this._workTickAt <= at + 50) return;
    this.cancelWorkTick();
    this.workTickScheduled = true;
    this._workTickAt = at;
    this._cancelWorkTick =
      this._scope?.after(
        delay,
        () => {
          this._cancelWorkTick = null;
          this.workTickScheduled = false;
          if (this._closed || !isWindowVisible()) return;
          this._scope?.notify?.();
        },
        cx
      ) ?? null;
  }

  cancelWorkTick() {
    this._cancelWorkTick?.();
    this._cancelWorkTick = null;
    this.workTickScheduled = false;
  }

  toggleSection(key: string) {
    const nextVal = !isSectionCollapsed(getState(), key);
    if (key.startsWith("proj:")) {
      toggleCollapsedProjectKey(key.slice(5));
    } else if (key === "attn" || key === "working" || key === "snoozed" || key === "settled") {
      toggleShelfCollapsedLocal(key);
    }
    mutateUi((u) => {
      if (!u.collapsedSections) u.collapsedSections = {};
      u.collapsedSections[key] = nextVal;
    });
  }

  /** A foldable section head. Folded over the open thread, it is marked the way that thread's row would be. */
  private sectionHead(
    c: ThemePalette,
    key: string,
    opts: {
      label: string;
      count: number | string;
      expanded: boolean;
      trailing?: Element;
      bg: Color;
      holdsActive?: boolean;
      onToggle?: () => void;
    }
  ): Element {
    return div()
      .id(`sec-head-${key}`)
      .relative()
      .flex_none()
      .w_full()
      .h(UI.sectionHeadH)
      .child(
        zedSectionHead(c, {
          id: `sec-hdr-${key}`,
          label: opts.label,
          count: opts.count,
          trailing: opts.trailing,
          expanded: opts.expanded,
          bg: opts.holdsActive ? c.selected : opts.bg,
          // The columns of the project heads: arrow, icon, name.
          lead: { x: HEAD_ARROW_X, icon: SHELF_ICON[key] },
          onToggle: opts.onToggle ?? (() => this.toggleSection(key)),
        })
      )
      .when(Boolean(opts.holdsActive) && getSettings().uxSelectionStyle !== "surface", (el) =>
        el.child(div().absolute().left(0).top(0).bottom(0).w(RAIL_W).bg(c.selRail))
      );
  }

  /**
   * What the pointer and an open menu do to a row. Actions show on the hovered row while no menu is
   * open, and on the row whose own snooze button opened one; the row a menu belongs to keeps its fill.
   */
  private rowPointer(tabId: string, inert: boolean): { isHov: boolean; hasMenu: boolean } {
    const open = this._popupTrigger;
    if (inert || open === null) {
      return { isHov: !inert && this.hoveredRow === tabId && !this._pinnedRowHovered, hasMenu: false };
    }
    const snoozes = open === `ra-snz-${tabId}`;
    const hasMenu = snoozes || [`row-cm-${tabId}`, `cmd-cm-${tabId}`, `cmd-snz-${tabId}`].includes(open);
    return { isHov: snoozes, hasMenu };
  }

  isWokeAttention(item: ResolvedSession | null | undefined): boolean {
    return item?.primaryAttention?.kind === "woke";
  }

  rowSelectionVisuals(
    c: ThemePalette,
    item: ResolvedSession,
    s: KeepSettings,
    isSel: boolean,
    hasMenu = false
  ): {
    railColor: Color;
    bg: Color;
    hoverBg: Color;
    borderTopColor: Color | null;
    borderBottomColor: Color | null;
  } {
    // In search results the fill marks what Enter opens; the open thread says "Current" instead.
    const isCursor = item.tabId === this._cursorTab;
    if (isCursor || (this._query && isSel)) {
      return {
        railColor: "#00000000",
        bg: isCursor ? c.selected : hasMenu ? c.hover : "#00000000",
        hoverBg: isCursor ? c.selected : c.hover,
        borderTopColor: null,
        borderBottomColor: null,
      };
    }
    const style = s.uxSelectionStyle;

    let attnBg: Color = "#00000000";
    if (s.uxHighlightNeedsYou) {
      const tone = resolveSessionAttentionTone(item);
      if (tone === "indigo") attnBg = c.indigoSoft;
      else if (tone === "blocked") attnBg = c.blockedSurface;
      else if (tone === "error") attnBg = c.errorSurface;
      else if (tone === "violet") attnBg = c.violetSurface;
      else if (tone === "done") attnBg = c.doneSurface;
    }

    let railColor: Color = "#00000000";
    const bg: Color = isSel ? c.selected : hasMenu ? c.hover : attnBg;
    let borderTopColor: Color | null = null;
    let borderBottomColor: Color | null = null;

    if (isSel) {
      if (style === "rail") railColor = c.selRail;
      else if (style === "ring") {
        railColor = c.focusBorder;
        borderTopColor = c.focusBorder;
        borderBottomColor = c.focusBorder;
      }
    }

    return { railColor, bg, hoverBg: isSel ? c.selected : c.hover, borderTopColor, borderBottomColor };
  }

  private get titleLineHeight(): number {
    return Math.max(19, Math.ceil(UI.fsBody * 1.46));
  }

  private cardTierAt(viewW: number): CardTier {
    if (!(viewW > 0)) return "medium";
    const w = (viewW * 13) / UI.fsBody;
    const narrowBelow = CARD_NARROW_BELOW + (this._cardTier === "narrow" ? CARD_TIER_SLACK : 0);
    const wideFrom = CARD_WIDE_FROM - (this._cardTier === "wide" ? CARD_TIER_SLACK : 0);
    return w < narrowBelow ? "narrow" : w >= wideFrom ? "wide" : "medium";
  }

  private get cardTier(): CardTier {
    this._cardTier = this.cardTierAt(this.viewW);
    return this._cardTier;
  }

  private get cardTitleLines(): number {
    return this.cardTier === "wide" ? 1 : this._titleLines || 1;
  }

  /** Title lines the listed titles ask for at this width. */
  private titleLinesAt(viewW: number): number {
    return (viewW || 312) < this._wrapBelow ? 2 : 1;
  }

  private get cardMetaH(): number {
    return Math.max(18, Math.ceil(UI.fsMeta * 1.6));
  }

  private get cardHeight(): number {
    const metaLines = this.cardTier === "narrow" ? 3 : 2;
    return (
      CARD_PADDING * 2 +
      (this.cardMetaH * metaLines + 2) +
      this.titleLineHeight * this.cardTitleLines +
      CARD_LINE_GAP * 2
    );
  }

  /** What a row height depends on besides the title lines, whose change moves the rows. */
  private density(h: number): string {
    return h === this.cardHeight ? `${this.cardTier}:${this.titleLineHeight}:${this.cardMetaH}` : `${h}`;
  }

  rowHeight(s: KeepSettings, pinned = false): number {
    if (pinned && !s.boringSidebarEnabled) return this.cardHeight;
    if (s.uxCompactRows) return COMPACT_ROW_H;
    if (s.boringSidebarEnabled) return s.boringSidebarMultilineRows ? PROJECT_ROW_H : SINGLE_PROJECT_ROW_H;
    return this.cardHeight;
  }

  private shelfRowHeight(s: KeepSettings): number {
    return s.uxCompactShelfRows !== false ? COMPACT_ROW_H : this.cardHeight;
  }

  rowNodeFor(
    c: ThemePalette,
    item: ResolvedSession,
    sec: string,
    s: KeepSettings,
    activeTabId: string | null,
    now: number,
    inert = false,
    idPrefix = "th-item-"
  ): Element {
    if (sec === "working" || sec === "snoozed" || sec === "settled") {
      if (sec === "working" && s.uxCompactShelfRows === false) {
        return this.fullCard(c, item, s, activeTabId, false, now, inert, true, idPrefix);
      }
      return this.slimRow(c, item, s, activeTabId, sec, now, inert, false, true, idPrefix);
    }
    return this.cardRow(c, item, s, activeTabId, sec === "attn", now, inert, null, idPrefix);
  }

  /**
   * Body position of a row slot in a container this frame. `offscreen` when none of it is
   * visible; `viewLo`/`viewHi` bound the container's visible area, for clipping a departure.
   */
  motionPlace(
    slot: SidebarRowSlot,
    g: MotionGeom
  ): Pick<SidebarRowSlot, "absY" | "offscreen" | "unmeasured" | "viewLo" | "viewHi"> {
    const view = { viewLo: g.lo, viewHi: g.hi };
    // A row in a collapsed shelf stands at that shelf's header.
    if (slot.hidden && slot.container !== "top") return { absY: g.hdr, offscreen: false, ...view };
    if (slot.hidden) {
      return {
        absY: Math.min(Math.max(g.origin + slot.y, g.lo), Math.max(g.lo, g.hi - UI.sectionHeadH)),
        offscreen: false,
        ...view,
      };
    }
    const absY = g.origin + slot.y;
    return {
      absY,
      offscreen: !g.measured || absY + slot.h <= g.lo || absY >= g.hi,
      unmeasured: !g.measured,
      ...view,
    };
  }

  motionTintColor(c: ThemePalette, item: ResolvedSession | null, sec: string): Color {
    if (sec === "attn") {
      const tone = resolveSessionAttentionTone(item);
      if (tone === "indigo") return c.indigo;
      if (tone === "blocked") return c.blocked;
      if (tone === "error") return c.error;
      if (tone === "violet") return c.violet;
      return c.done;
    }
    if (sec === "working") return c.working;
    if (sec === "settled" || sec === "snoozed") return c.dim;
    return c.accent;
  }

  /**
   * Starts a planned motion: step 0 renders now, later steps follow its marks.
   * The render `cx` only schedules the timers; it is stale once render returns,
   * so each step redraws through the view scope's async context.
   */
  armMove(plan: SidebarMovePlan, fromItem: ResolvedSession | null, toItem: ResolvedSession | null, cx: Context) {
    const prevCancels = this._moveTimers.get(plan.tabId);
    if (prevCancels) {
      for (const c of prevCancels) c?.();
      this._moveTimers.delete(plan.tabId);
    }
    const seq = ++this._moveSeq;
    // Retarget the native transition from its painted position when a move reverses mid-flight.
    // Timers still get a fresh sequence so an old landing cannot finish the new move.
    const prev = this._moves.get(plan.tabId);
    const continuing = plan.kind === "glide" && prev?.kind === "glide" && prev.step < 3;
    const move: SidebarMove = {
      ...plan,
      seq,
      flightId: continuing ? prev.flightId : seq,
      step: continuing ? 1 : 0,
      fromItem,
      toItem,
      landAt: null,
      fade: null,
      track: null,
    };
    this._moves.set(plan.tabId, move);
    if (plan.kind !== "glide" || continuing) this.scheduleMove(move, cx);
  }

  private scheduleMove(move: SidebarMove, cx: Context) {
    const marks = sidebarMoveMarks(move);
    // The first frame of a flight is shared with the list. Count travel time from
    // that frame, including when a previous batch delayed the lift.
    const elapsed = move.kind === "glide" ? marks[0] : 0;
    if (move.kind === "glide") move.landAt = Date.now() + marks[2] - elapsed;
    const cancels: Array<() => void> = [];
    marks.forEach((at, idx) => {
      if (idx < move.step) return;
      const cancel = this._scope?.after(
        at - elapsed,
        () => {
          if (this._moves.get(move.tabId) !== move) return;
          if (idx === marks.length - 1) {
            this._moves.delete(move.tabId);
            this._moveTimers.delete(move.tabId);
          } else {
            move.step = idx + 1;
          }
          this._scope?.notify();
        },
        cx
      );
      if (cancel) cancels.push(cancel);
    });
    if (cancels.length > 0) {
      this._moveTimers.set(move.tabId, cancels);
    }
  }

  /** This frame's flip for the flow slot `key` laid out at `y` (see `placeSidebarFlip`). */
  flipFor(key: string, y: number, now: number): SidebarFlip {
    const flip = placeSidebarFlip(this._flips.get(key), y, now);
    this._flips.set(key, flip);
    this._flipSeen.add(key);
    return flip;
  }

  /**
   * Ends a frame's flips: drops slots this frame did not draw, and `armMs` after a frame drew
   * moved rows at their old place, retargets those layers to 0 so the spring carries them home.
   * A row that moves again meanwhile has a new layer that has not been drawn for `armMs`; it
   * waits for the next timer, which the render after this one schedules.
   */
  settleFlips(cx: Context): void {
    for (const key of [...this._flips.keys()]) {
      if (!this._flipSeen.has(key)) this._flips.delete(key);
    }
    this._flipSeen.clear();
    if (this._flipTimer) return;
    // Snapshot just the moves drawn in this generation. A later departure needs its
    // own initial frame, even if a daemon update arrives while this timer is pending.
    let departures: SidebarMove[] | undefined;
    for (const move of this._moves.values()) {
      if (move.kind !== "glide" || move.step !== 0) continue;
      departures ??= [];
      departures.push(move);
    }
    const due = [...this._flips]
      .filter(([, f]) => f.armedAt === null && f.from !== 0)
      .map(([key, f]) => ({ key, gen: f.gen }));
    if (!due.length && !departures) return;
    this._flipTimer =
      this._scope?.after(
        SIDEBAR_MOTION.armMs,
        () => {
          this._flipTimer = null;
          const at = Date.now();
          if (departures) {
            for (const move of departures) {
              if (this._moves.get(move.tabId) === move && move.step === 0) move.step = 1;
            }
          }
          for (const { key, gen } of due) {
            const f = this._flips.get(key);
            if (f?.gen === gen && f.armedAt === null) this._flips.set(key, { ...f, armedAt: at });
          }
          this._scope?.notify();
        },
        cx
      ) ?? null;
  }

  clearFlips(): void {
    this._flipTimer?.();
    this._flipTimer = null;
    this._flips?.clear();
    this._flipSeen?.clear();
  }

  /**
   * One slot of a flowing sidebar list. The slot holds the place, so it starts where the slot
   * above it ends at any zoom; its layer draws `content`, offset by the slot's flip and `shift`.
   * A new flip generation gives the layer a new id, so its spring adopts the start offset.
   */
  flowSlot(
    id: string,
    key: string,
    y: number,
    h: number,
    view: { c: ThemePalette; now: number; spring: boolean },
    content: Element,
    opts: { shift?: number; opacity?: number | null; fadeMs?: number | null; overlay?: Element | null } = {}
  ): Element {
    const M = SIDEBAR_MOTION;
    const flip = view.spring ? this.flipFor(key, y, view.now) : null;
    let layer = div()
      .id(`${id}-l${flip?.gen ?? 0}`)
      .absolute()
      .left(0)
      .right(0)
      .top((flip && flip.armedAt === null ? flip.from : 0) + (opts.shift ?? 0))
      .h(h)
      .overflow_hidden();
    if (view.spring) {
      // A newly inserted header can sit behind a row while it slides out of the way.
      layer = layer.bg(view.c.chrome).spring("top", { response: M.springResponse, damping: M.springDamping });
    }
    layer = layer.child(content);
    if (opts.overlay) layer = layer.child(opts.overlay);
    let slot = div().id(id).relative().w_full().flex_none().h(h);
    if (opts.opacity != null) slot = slot.opacity(opts.opacity);
    if (opts.fadeMs != null) slot = slot.transition("opacity", { duration: opts.fadeMs, easing: "ease-out" });
    return slot.child(layer);
  }

  /**
   * Places one row in its container's flow, applying the arrival half of a motion.
   * Every animated property declares its transition from step 0: GPUI creates a motion's
   * state on the first frame that declares it and adopts that frame's value without animating.
   * An arriving row stays transparent and inert until the step that starts its fade, so the
   * empty slot takes no clicks and the fade starts in the frame that makes the row clickable.
   */
  motionRowWrap(
    id: string,
    key: string,
    y: number,
    h: number,
    item: ResolvedSession,
    sec: string,
    move: SidebarMove | null,
    view: { c: ThemePalette; s: KeepSettings; activeTabId: string | null; now: number; spring: boolean },
    inWindow: (y: number, h: number) => boolean
  ): Element {
    const M = SIDEBAR_MOTION;
    const { c, s, activeTabId, now } = view;
    if (!move) {
      // A row out of the window is drawn only while its spring still starts inside it.
      const flip = view.spring ? this.flipFor(key, y, now) : null;
      const off = !flip ? 0 : flip.armedAt === null ? flip.from : sidebarSpringOffset(flip.from, now - flip.armedAt);
      if (!inWindow(y, h) && !inWindow(y + off, h)) return this.rowSpacer(id, item.tabId, h);
    }
    let shift = 0;
    let opacity: number | null = null;
    let fadeMs: number | null = null;
    if (move?.to && !move.to.hidden) {
      if (move.kind === "land") {
        fadeMs = M.landFadeMs;
        opacity = move.step < 2 ? 0 : 1;
        if (move.step < 2) shift = -M.landShiftPx * move.dir;
      } else if (move.kind === "glide") {
        opacity = move.step < 3 ? 0 : 1;
      } else if (move.kind === "enter") {
        fadeMs = M.enterFadeMs;
        opacity = move.step === 0 ? 0 : 1;
        if (move.step === 0) shift = -M.enterShiftPx;
      }
    }
    const content = zedInertRegion(opacity === 0, () =>
      this.rowNodeFor(c, item, sec, s, activeTabId, now, opacity === 0)
    );

    let overlay: Element | null = null;
    if (move?.to && !move.to.hidden && (move.kind === "tint" || move.kind === "land" || move.kind === "glide")) {
      const shown = move.kind !== "glide" || move.step >= 3;
      const fading = move.kind === "glide" ? move.step >= 4 : move.step >= 1;
      const delay = move.kind === "land" ? M.landTintDelayMs : move.kind === "tint" ? M.tintDelayMs : 0;
      if (shown) {
        overlay = div()
          .id(`sb-tint-${move.tabId}-${move.seq}`)
          .absolute()
          .left(0)
          .right(0)
          .top(0)
          .h(h)
          .bg(this.motionTintColor(c, item, move.to.sec))
          .opacity(fading ? 0 : M.tintAlpha)
          .transition("opacity", { duration: M.tintFadeMs, delay, easing: "ease-out" });
      }
    }
    return this.flowSlot(id, key, y, h, view, content, { shift, opacity, fadeMs, overlay });
  }

  /**
   * Departing copies of rows that left their place. A copy from a shelf that is still open is
   * drawn in a non-scrolling layer over that shelf's body (`place.shelf`), at the row's old
   * viewport offset. GPUI clips the layer to the body as it resizes, so the shelf header always
   * stays above the copy and a scroll change does not move it. Copies from
   * the top list or from a shelf that closed sit in the motion layer above the sidebar body
   * (top at `place.layerTop`), clipped to the part of the area they left that their container
   * still holds in this layout.
   */
  motionGhosts(
    c: ThemePalette,
    s: KeepSettings,
    activeTabId: string | null,
    now: number,
    place: { shelf: string } | { layerTop: number }
  ): Element[] {
    const M = SIDEBAR_MOTION;
    const out: Element[] = [];
    for (const move of this._moves.values()) {
      const from = move.from;
      if (!from || from.hidden || from.offscreen || !move.fromItem) continue;
      let shift = 0;
      let ms: number = M.exitFadeMs;
      if (move.kind === "land") {
        if (move.step >= 3) continue;
        shift = M.landShiftPx * move.dir;
        ms = M.ghostMs;
      } else if (move.kind !== "exit") {
        continue;
      }
      const inOpenShelf = from.container !== "top" && this._motionGeom.has(from.container);
      if ("shelf" in place ? from.container !== place.shelf || !inOpenShelf : inOpenShelf) continue;
      const leaving = move.step >= 1;
      const ghost = div()
        .id(`sb-ghost-${move.tabId}-${move.seq}`)
        .absolute()
        .left(0)
        .right(0)
        .h(from.h)
        .overflow_hidden()
        .bg(c.chrome)
        .opacity(leaving ? 0 : 1)
        .transition("top", { duration: ms, easing: "ease-in" })
        .transition("opacity", { duration: ms, easing: "ease-in" })
        .child(
          this.rowNodeFor(c, move.fromItem, from.sec, s, activeTabId, now, true, `th-ghost-${move.fromItem.tabId}`)
        );
      // Every copy animates in its old viewport's coordinates (origin `vLo`), so its animation
      // target stays the same when it changes parent (its shelf closes mid-fade), when the shelf
      // stops scrolling, or when its clip moves. The clip keeps the old viewport's crop. If the
      // shelf has already shifted on screen before the copy moves to the overlay, the copy shifts
      // by that much once.
      const drift = leaving ? shift : 0;
      const vLo = from.viewLo ?? from.absY - from.y;
      const vHi = from.viewHi ?? from.absY + from.h;
      const placed = ghost.top(from.absY - vLo + drift);
      let clipLo = vLo;
      let clipHi = vHi;
      let clipTop = 0;
      if (!("shelf" in place)) {
        // Also off any space its container gave up in this layout.
        const cur = this._motionGeom.get(from.container);
        clipLo = Math.max(vLo, cur?.lo ?? Number.NEGATIVE_INFINITY);
        clipHi = Math.min(vHi, cur?.hi ?? Number.POSITIVE_INFINITY);
        clipTop = clipLo - place.layerTop;
      }
      out.push(
        div()
          .id(`sb-ghost-clip-${move.tabId}-${move.seq}`)
          .absolute()
          .left(0)
          .right(0)
          .top(clipTop)
          .h(Math.max(0, clipHi - clipLo))
          .overflow_hidden()
          // Unanimated offset from the clip to the old viewport's origin.
          .child(
            div()
              .absolute()
              .left(0)
              .right(0)
              .top(vLo - clipLo)
              .child(placed)
          )
      );
    }
    return out;
  }

  /** Draw one inert copy above the lists, resizing when a pin crosses shelves. */
  motionFlights(
    c: ThemePalette,
    s: KeepSettings,
    activeTabId: string | null,
    now: number,
    layerTop: number
  ): Element[] {
    const M = SIDEBAR_MOTION;
    const out: Element[] = [];
    for (const move of this._moves.values()) {
      const { from, to, toItem } = move;
      if (move.kind !== "glide" || !from || !to || !toItem || move.step >= 3) continue;
      const flying = move.step >= 1;
      // A flight from out of view fades in as it starts; one whose destination is out of view
      // fades out over the last `flightFadeMs` (step 2). No native delay and one easing, so a
      // destination that leaves or re-enters view only reverses the fade. A fade-out that starts
      // late is shortened to the time left; the duration is chosen once per target change.
      const visible = flying ? !(move.step >= 2 && (to.hidden || to.offscreen)) : !(from.hidden || from.offscreen);
      const left = move.landAt === null ? M.flightMs : move.landAt - now;
      const fitLeft = (ms: number) => Math.max(16, Math.min(ms, left));
      if (move.fade?.visible !== visible) {
        move.fade = { visible, ms: visible ? M.flightFadeMs : fitLeft(M.flightFadeMs) };
      }
      // Each position target (the first leg, or a destination that moves later on resize or a
      // row change above it) is reached by the landing deadline.
      const y = (flying ? to.absY : from.absY) - layerTop;
      if (flying && move.track?.y !== y) {
        move.track = { y, ms: fitLeft(M.flightMs) };
      }
      const travelMs = move.track?.ms ?? M.flightMs;
      const el = div()
        .id(`sb-fly-${move.tabId}-${move.flightId}`)
        .absolute()
        .left(0)
        .right(0)
        .top(y)
        .h(flying || from.hidden || from.offscreen ? to.h : from.h)
        .when(from.h !== to.h, (el) => el.transition("height", { duration: travelMs, easing: M.flightEasing }))
        .transition("top", { duration: travelMs, easing: M.flightEasing })
        .when(flying, (layer) => layer.shadow_md())
        .opacity(visible ? 1 : 0)
        .transition("opacity", { duration: move.fade.ms, easing: M.flightEasing });
      // Retain the lifted row until landing rather than replacing its title mid-flight.
      const source = move.fromItem && !from.hidden && !from.offscreen ? move.fromItem : null;
      out.push(
        el.child(
          div()
            .size_full()
            .overflow_hidden()
            .bg(c.chrome)
            .child(
              this.rowNodeFor(c, source ?? toItem, source ? from.sec : to.sec, s, activeTabId, now, true, "th-fly-")
            )
        )
      );
    }
    return out;
  }

  attnShelfHeader(c: ThemePalette, count: number, holdsActive: boolean): Element {
    return this.sectionHead(c, "attn", {
      label: t("sidebar.needsAttention"),
      count,
      expanded: !isSectionCollapsed(getState(), "attn"),
      bg: c.indigoSoft,
      holdsActive,
    });
  }

  cardRow(
    c: ThemePalette,
    item: ResolvedSession,
    s: KeepSettings,
    activeTabId: string | null,
    inAttn = false,
    now = Date.now(),
    /** Display-only copy (departing ghost, flight): no hover, clicks or actions. */
    inert = false,
    /** Set for a row under its project's header in By Project mode. */
    group: { multiHost: boolean } | null = null,
    idPrefix = "th-item-"
  ): Element {
    if (s.boringSidebarEnabled || (s.uxCompactRows && !item.pinned)) {
      return this.slimRow(
        c,
        item,
        s,
        activeTabId,
        item.snoozedActive ? "snoozed" : item.settled ? "settled" : inAttn ? "attn" : group ? "folder" : "compact",
        now,
        inert,
        Boolean(group?.multiHost),
        false,
        idPrefix
      );
    }
    return this.fullCard(c, item, s, activeTabId, inAttn, now, inert, false, idPrefix);
  }

  private activeActions(
    c: ThemePalette,
    item: ResolvedSession,
    idPrefix: string,
    innerId: (id: string) => string
  ): Element {
    const snoozeTriggerId = innerId(`ra-snz-${item.tabId}`);
    const isSnoozeOpen = this._popupTrigger === snoozeTriggerId;
    // The hovered row already has the usual hover fill, so its buttons take the next grey: blue means chosen.
    const rowBtn = { size: "tray", hoverBg: c.borderStrong } as const;
    return zedHoverGroup(`${idPrefix}${item.tabId}`, () =>
      h_flex()
        .flex_none()
        .gap(2)
        .items_center()
        .when(Boolean(item.isAwaitingChildren || item.canAwaitChildren), (el) =>
          el.child(
            zedIconBtn(c, {
              id: innerId(`ra-await-${item.tabId}`),
              icon: item.isAwaitingChildren ? "rotate-ccw" : "hourglass",
              tip: item.isAwaitingChildren ? t("sidebar.stopAwaitChildren") : t("sidebar.awaitChildren"),
              color: c.working,
              hoverBg: c.workingSurface,
              active: Boolean(item.isAwaitingChildren),
              activeBg: c.workingSurface,
              activeColor: c.working,
              size: "tray",
              onClick: () => awaitChildrenThread(item.tabId, !item.isAwaitingChildren),
            })
          )
        )
        .child(
          zedIconBtn(c, {
            ...rowBtn,
            id: innerId(`ra-pin-${item.tabId}`),
            icon: item.pinned ? ACTION_ICON.unpin : ACTION_ICON.pin,
            tip: item.pinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"),
            onClick: () => (item.pinned ? unpinThread(item.tabId) : pinThread(item.tabId)),
          })
        )
        .child(
          zedIconBtn(c, {
            ...rowBtn,
            id: snoozeTriggerId,
            icon: ACTION_ICON.snooze,
            tip: t("sidebar.snoozeThread"),
            open: isSnoozeOpen,
            onMouseDown: (ev) => {
              this._snoozePress = capturePopupTriggerPress(snoozeTriggerId, ev);
            },
            onClick: () => {
              toggleAnchoredPopup({
                triggerId: snoozeTriggerId,
                pressState: this._snoozePress,
                mod: "keep-snooze",
                width: UI.popupSnoozeW,
                align: "left",
                props: { tabId: item.tabId, title: item.title },
              });
              this._snoozePress = null;
            },
          })
        )
        .child(
          zedIconBtn(c, {
            ...rowBtn,
            id: innerId(`ra-stl-${item.tabId}`),
            icon: item.settled ? ACTION_ICON.unsettle : ACTION_ICON.settle,
            tip: item.settled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"),
            onClick: () => requestSettleThread(item.tabId, !item.settled, "manual"),
          })
        )
    );
  }

  private fullCard(
    c: ThemePalette,
    item: ResolvedSession,
    s: KeepSettings,
    activeTabId: string | null,
    inAttn: boolean,
    now: number,
    inert: boolean,
    recessive: boolean,
    idPrefix: string,
    /** Status and hover actions of a snoozed or settled card, which differ from an active thread's. */
    dormantSlot: { status: Element | null; actions: Element | null } | null = null
  ): Element {
    const isSel = item.tabId === activeTabId;
    const { isHov, hasMenu } = this.rowPointer(item.tabId, inert);
    const isRecessive = recessive && !isSel && !isHov && !hasMenu;
    const rowH = this.cardHeight;
    const tier = this.cardTier;
    const metaH = this.cardMetaH;
    const titleH = this.titleLineHeight * this.cardTitleLines;
    const age = formatRelativeAge(item.lastActivityAt, s.timestampFormat, now);
    // Only show diff totals when the counts describe a single tracked PR.
    const tracked = sortTrackedPrs(item.trackedPrs);
    // An older daemon does not say which PRs a thread pushed: only then does the branch's PR stand in for them.
    const branchPr = !Array.isArray(item.trackedPrs) && item.pr && !item.pr.none ? item.pr : null;
    const lead = tracked[0] || null;
    const leadVis = lead ? prVisual(c, lead) : null;
    const diffPr = tracked.length === 1 && lead?.number ? lead : null;
    const diffAdds = diffPr?.additions || 0;
    const diffDels = diffPr?.deletions || 0;
    const projectLabel = item.isScratch
      ? t("common.noProject")
      : item.projectName || item.space?.name || t("common.project");
    const innerId = (suffix: string) => (idPrefix === "th-item-" ? suffix : `${idPrefix}${suffix}`);
    const status = dormantSlot
      ? dormantSlot.status
      : this.rowStatus(c, item, now, age, innerId, {
          inAttn,
          inert,
          short: tier === "narrow",
          hideAge: false,
          iconOnly: false,
        });
    const hoverActions = !isHov
      ? null
      : dormantSlot
        ? dormantSlot.actions
        : this.activeActions(c, item, idPrefix, innerId);
    const hasDiff = diffAdds > 0 || diffDels > 0;
    if (!dormantSlot && !isHov && !inert && getQaFrameCollector()) {
      // Register hover-revealed row actions for QA bridge revealHover without altering GPUI unhovered badges.
      this.activeActions(c, item, idPrefix, innerId);
    }
    const leadPrEl = leadVis
      ? h_flex()
          .id(innerId(`ra-pr-${item.tabId}`))
          .flex_none()
          .gap(3)
          .items_center()
          .tooltip(
            hasDiff ? `${trackedPrTooltip(c, tracked)}\n+${diffAdds} −${diffDels}` : trackedPrTooltip(c, tracked)
          )
          .child(svg(I(leadVis.icon)).size(UI.iconXs).flex_none().text_color(leadVis.color))
          .child(div().text_size(UI.fsMeta).text_color(c.dim).child(leadVis.label))
          .when(tracked.length > 1, (el) =>
            el.child(
              div()
                .text_size(UI.fsMeta)
                .text_color(c.dim)
                .child(`+${tracked.length - 1}`)
            )
          )
      : null;
    const { railColor, bg, hoverBg, borderTopColor, borderBottomColor } = this.rowSelectionVisuals(
      c,
      item,
      s,
      isSel,
      hasMenu
    );
    const activeHandoff = getActiveHandoffForTab(item.tabId);
    const hasActiveHandoff = Boolean(activeHandoff && !["completed", "cancelled"].includes(activeHandoff.status));
    const handedOffTarget = item.settled
      ? lookupSessionView(getState().sessions, item.tabId)?.handoffLineage?.toMachine || null
      : null;

    const textRoom = (this.viewW || 312) - CARD_TEXT_INSET;
    // As if medium, so a title keeps its lines when its result is read.
    const titleW = estimateTextW(item.title, UI.fsBody) * MEDIUM_W;
    const titleColor = rowTitleColor(c, item, isSel || isHov || hasMenu || item.tabId === this._cursorTab, isRecessive);
    const title = div()
      .id(innerId(`ra-title-${item.tabId}`))
      .flex_none()
      .w_full()
      .when(this.cardTitleLines === 1, (el) => el.truncate())
      .when(this.cardTitleLines !== 1, (el) => el.whitespace_normal())
      .line_height(`${this.titleLineHeight}px`)
      .text_size(UI.fsBody)
      // The weight follows the thread's state alone: under the pointer it would make the title wrap differently.
      .when(isLiveRow(item), (el) => el.font_medium())
      .text_color(titleColor)
      .child(
        // The marked text is one line, so a title that wraps stays plain.
        (titleW <= textRoom ? matchedText(c, item.title, this._query, UI.fsBody, titleColor) : null) ?? item.title
      );
    const branchPrEl = branchPr
      ? div()
          .id(innerId(`ra-bpr-${item.tabId}`))
          .flex_none()
          .text_size(UI.fsMeta)
          .text_color(c.dim)
          .tooltip(`PR #${branchPr.number}: ${branchPr.title || ""}`)
          .child(`#${branchPr.number}`)
      : null;
    const prEl = dormantSlot ? null : (leadPrEl ?? branchPrEl);
    const prText = leadVis
      ? `${leadVis.label}${tracked.length > 1 ? ` +${tracked.length - 1}` : ""}`
      : branchPr
        ? `#${branchPr.number}`
        : "";
    let subText = "";
    let subDot = c.dim;
    const ch = item.children;
    if ((ch?.total || 0) > 0) {
      const subParts = [t("sidebar.subCount", { n: ch.total })];
      if ((ch.attention || 0) > 0) {
        subParts.push(t("sidebar.subAttnTag", { n: ch.attention }));
        subDot = c.blocked;
      } else if ((ch.working || 0) > 0) {
        subParts.push(t("sidebar.subWorkingTag", { n: ch.working }));
        subDot = c.working;
      } else if ((ch.failed || 0) > 0) {
        subParts.push(t("sidebar.subFailedTag", { n: ch.failed }));
        subDot = c.error;
      }
      subText = subParts.join(" · ");
    }
    const subEl = subText
      ? h_flex()
          .min_w(0)
          .gap(4)
          .items_center()
          .child(div().w(5).h(5).rounded_full().flex_none().bg(subDot))
          .child(flexTruncateText(subText, { size: UI.fsMeta, color: c.muted, flex: false }))
      : null;

    // A long machine name is cut before it pushes the project or the sub-threads off its line.
    const machineEl =
      item.machine && !item.isScratch
        ? zedPill(c, {
            id: innerId(`ra-host-${item.tabId}`),
            label: item.machine,
            size: "xs",
            maxW: Math.round(textRoom * (tier === "narrow" && !subText ? 0.62 : 0.45)),
            tooltip: item.machine,
          })
        : null;

    // GPUI cannot shorten the middle of a text, so the branch is cut to the room the line leaves it.
    const branch = item.promotedBranchTitle ? "" : item.branch || "";
    // The hover actions end this line, so the status, the project and the title never move.
    const trayW = !hoverActions ? 0 : dormantSlot ? UI.iconBtn : trayWidth(item);
    const lineRoom = textRoom - 16 - trayW - (tier !== "narrow" && prEl ? estimateTextW(prText) + 20 : 0);
    const subW = subText ? estimateTextW(subText) + 15 : 0;
    const showSub = tier !== "narrow" && Boolean(subText) && (!isHov || estimateTextW(branch) + subW <= lineRoom);
    const branchRoom = lineRoom - (showSub ? subW : 0);
    const diffText = !dormantSlot && hasDiff ? `+${diffAdds} −${diffDels}` : "";
    // Line totals only take room the whole branch name leaves over; the PR tooltip always has them.
    const showDiff =
      tier !== "narrow" && Boolean(diffText) && estimateTextW(branch) + estimateTextW(diffText) + 6 <= branchRoom;
    const diffEl = showDiff
      ? h_flex()
          .flex_none()
          .gap(4)
          .text_size(UI.fsMeta)
          .child(div().text_color(c.diffAdd).child(`+${diffAdds}`))
          .child(div().text_color(c.diffDel).child(`−${diffDels}`))
      : null;
    const branchChars = Math.max(8, Math.floor((branchRoom * branch.length) / Math.max(1, estimateTextW(branch))));
    const metaText = (text: string, color: Color) =>
      matchedText(c, text, this._query, UI.fsMeta, color) ??
      flexTruncateText(text, { size: UI.fsMeta, color, flex: false });
    const openTag =
      this._query && isSel
        ? h_flex()
            .flex_none()
            .gap(6)
            .child(metaNote(c, "·"))
            .child(metaNote(c, t("sidebar.openTag")))
        : null;
    const branchLine = h_flex()
      .flex_1()
      .min_w(0)
      .overflow_hidden()
      .gap(5)
      .items_center()
      .tooltip([projectLabel, item.branch, item.machineLabel, subText].filter(Boolean).join(" · "))
      .when(Boolean(item.promotedBranchTitle && item.untitledSubLabel), (el) =>
        el.child(metaText(item.untitledSubLabel!, c.dim))
      )
      .when(Boolean(branch), (el) =>
        el
          .child(
            svg(I(item.isWorktree ? "folder-git" : "git-branch"))
              .size(UI.iconXs)
              .flex_none()
              .text_color(c.dim)
          )
          .child(metaText(middleTruncate(branch, branchChars), c.dim))
      )
      .when(!item.branch && item.isScratch && Boolean(item.machineLabel), (el) =>
        el
          .child(svg(I("device-pill")).size(UI.iconXs).flex_none().text_color(c.dim))
          .child(metaText(item.machineLabel, c.dim))
      )
      .when(Boolean(handedOffTarget), (el) => el.child(metaText(`→ @${handedOffTarget}`, c.accentText)));
    const line = (h: number, children: Array<Element | null>) =>
      h_flex()
        .h(h)
        .flex_none()
        .gap(6)
        .items_center()
        .children(children.filter((el) => el !== null));
    const leading = (children: Array<Element | null>) =>
      h_flex()
        .flex_1()
        .min_w(0)
        .overflow_hidden()
        .gap(6)
        .items_center()
        .children(children.filter((el) => el !== null));

    const agentIcon = withTip(renderAgentIcon(item.agent, 14, { c }), item.agent.name);
    const rowEl = zedRailRow(c, {
      id: `${idPrefix}${item.tabId}`,
      railW: RAIL_W,
      h: rowH,
      px: ROW_PAD,
      py: CARD_PADDING,
      col: true,
      railColor,
      bg,
      hoverBg,
      borderTopColor,
      borderBottomColor,
      onHover: inert
        ? null
        : (hov, cx) => {
            const next = hov ? item.tabId : this.hoveredRow === item.tabId ? null : this.hoveredRow;
            if (next !== this.hoveredRow) {
              this.hoveredRow = next;
              cx.notify();
            }
          },
      onClick: inert ? null : () => selectThread(item.tabId),
      onRightClick: inert
        ? null
        : (ev) => {
            toggleAnchoredPopup({
              triggerId: `row-cm-${item.tabId}`,
              pressState: {
                bounds: ev?.position
                  ? {
                      x: Math.max(0, Math.round(ev.position.x)),
                      y: Math.max(0, Math.round(ev.position.y)),
                      width: 0,
                      height: 0,
                    }
                  : null,
                suppressOpen: false,
              },
              mod: "keep-context-menu",
              width: UI.popupMenuW,
              props: { tabId: item.tabId, spaceId: item.spaceId },
            });
          },
      children: [
        h_flex()
          .w_full()
          .pr(RAIL_W)
          .items_start()
          .gap(9)
          .child(
            v_flex()
              .w(22)
              .flex_none()
              .items_center()
              .gap(7)
              .child(
                withTip(
                  renderProjectIcon(projectLabel, {
                    isScratch: item.isScratch,
                    size: 22,
                    c,
                    showFavicons: s.showRepoFavicons !== false,
                    color: item.projectColor,
                    faviconPath: item.projectFavicon,
                    faviconMachine: item.projectFaviconMachine,
                    icon: item.projectIcon,
                    seed: item.projectSeed || item.projectKey,
                  }),
                  projectLabel
                )
              )
              .child(agentIcon)
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(
                line(metaH + 2, [
                  leading([
                    metaText(projectLabel, titleColor === c.dim ? c.dim : c.muted),
                    openTag,
                    tier === "narrow" ? null : machineEl,
                  ]),
                  item.pinned ? renderPinMark(c) : null,
                  status,
                ])
              )
              .child(
                div()
                  .flex_none()
                  .my(CARD_LINE_GAP)
                  .max_h(titleH)
                  .overflow_hidden()
                  // It would open over the actions below, so only a title that may be cut has one.
                  .when(titleW > textRoom * Math.max(1, this.cardTitleLines - 0.1), (el) => el.tooltip(item.title))
                  .child(title)
              )
              .child(
                line(metaH, [
                  branchLine,
                  ...(tier === "narrow" ? [] : [showSub ? subEl : null, diffEl, prEl]),
                  hoverActions?.mr(-TRAY_OUT) ?? null,
                ])
              )
              .when(tier === "narrow", (el) => el.child(line(metaH, [leading([machineEl, subEl]), diffEl, prEl])))
          ),
      ],
    });
    if (!hasActiveHandoff || !activeHandoff) return rowEl;
    const pct = Math.max(8, Math.min(100, Math.round(activeHandoff.stagePct || 0)));
    return div()
      .relative()
      .w_full()
      .child(rowEl)
      .child(
        div()
          .id(`${idPrefix}ho-bar-${item.tabId}`)
          .absolute()
          .left(0)
          .right(0)
          .bottom(0)
          .h(2)
          .bg(c.borderSubtle)
          .child(
            div()
              .h_full()
              .w(`${pct}%`)
              .bg(activeHandoff.status === "failed" ? c.error : c.accent)
          )
      );
  }

  /** On a compact row, whose hover actions take the place of the time and of the unread Settle pill. */
  private keepsStatusOnHover(item: ResolvedSession): boolean {
    return (
      this.isUnloading(item) ||
      this.isWokeAttention(item) ||
      Boolean(item.isOwnBlocked || item.children?.attention) ||
      Boolean(item.children?.failed || item.recentFailedChildren?.length) ||
      ["failed", "plan_ready", "pending_approval", "awaiting_input"].includes(item.badge?.id || "")
    );
  }

  private rowStatus(
    c: ThemePalette,
    item: ResolvedSession,
    now: number,
    age: string,
    innerId: (id: string) => string,
    opts: {
      inAttn: boolean;
      inert: boolean;
      /** One-word labels, for one-line rows and narrow cards. */
      short: boolean;
      hideAge: boolean;
      iconOnly: boolean;
      /** Attention pills without their icon, for one-line rows. */
      bare?: boolean;
      /** Attention pills as icon and wait time; the tooltip has the word. For By Project rows. */
      ageOnly?: boolean;
      /** The row stands in the Snoozed or Settled shelf. */
      grouped?: boolean;
    }
  ): Element {
    const { inAttn, inert, short, hideAge, iconOnly, bare = false, ageOnly = false, grouped = false } = opts;
    const id = innerId(`ra-status-${item.tabId}`);
    const status = resolveThreadStatus(item, { now, age, grouped, fmt: getSettings().timestampFormat });
    if (status.kind === "attention") {
      const look = ATTENTION_PILL[status.attention];
      const { waited } = status;
      if (!inert && waited) this._waitingRows.push(item);
      const tooltip = waited ? `${t(look.label)} · ${waited}` : t(look.label);
      if (iconOnly || (ageOnly && !waited)) {
        return h_flex()
          .id(id)
          .size(18)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(2)
          .bg(c[`${look.tone}Surface`])
          .role("label")
          .accessibility_label(tooltip)
          .tooltip(tooltip)
          .child(svg(I(look.icon)).size(UI.iconXs).flex_none().text_color(c[look.tone]));
      }
      if (ageOnly) {
        return zedPill(c, {
          id,
          label: waited,
          icon: look.icon,
          tone: look.tone,
          size: "xs",
          fontWeight: "semibold",
          tooltip,
        })
          .role("label")
          .accessibility_label(tooltip);
      }
      const suffix = hideAge ? null : waited;
      if (!bare) return attentionPill(c, status.attention, { short, suffix });
      const word = t(look.short);
      return zedPill(c, {
        id,
        label: suffix ? `${word} · ${suffix}` : word,
        tone: look.tone,
        size: "xs",
        fontWeight: "semibold",
        tooltip,
      });
    }
    if (status.kind === "woke") {
      const wokeId = innerId(`ra-woke-${item.tabId}`);
      if (iconOnly && !inert) {
        return zedIconBtn(c, {
          id: wokeId,
          icon: "bell",
          tip: t("sidebar.dismissWokeTip"),
          bg: c.blockedSurface,
          color: c.blocked,
          size: "xs",
          onClick: () => dismissWoke(item.tabId),
        });
      }
      return zedPill(c, {
        id: wokeId,
        label: t("badge.shortWoke"),
        icon: "bell",
        tone: "blocked",
        size: "xs",
        tooltip: inert ? null : t("sidebar.dismissWokeTip"),
        onClick: inert ? null : () => dismissWoke(item.tabId),
      });
    }
    if (status.kind === "mark") {
      return renderThreadStatus(c, {
        id,
        icon: status.icon,
        color: c[status.color],
        label: iconOnly ? null : status.label,
        tooltip: iconOnly ? status.label : status.tooltip,
        blink: status.blink,
      });
    }
    if (status.kind === "done") {
      if (canShowUnreadSettlePill(item, inAttn)) {
        return zedPill(c, {
          id: innerId(`ra-attn-stl-${item.tabId}`),
          label: t("common.settle"),
          icon: ACTION_ICON.settle,
          tone: "done",
          size: "xs",
          fontWeight: "semibold",
          tooltip: inert ? null : t("sidebar.settleUnreadTip"),
          onClick: inert ? null : () => requestSettleThread(item.tabId, true, "manual"),
        });
      }
      const alone = iconOnly || (hideAge && !item.unread);
      return renderCompletion(c, {
        id,
        unread: status.unread,
        label: alone ? null : status.label,
        tooltip: alone ? status.label : null,
      });
    }
    return div()
      .h(20)
      .flex()
      .items_center()
      .text_size(UI.fsMeta)
      .line_height(UI.metaLine)
      .text_color(c.dim)
      .child(hideAge ? "" : status.label);
  }

  slimRow(
    c: ThemePalette,
    item: ResolvedSession,
    s: KeepSettings,
    activeTabId: string | null,
    mode = "slim",
    now = Date.now(),
    /** Display-only copy (departing ghost, flight): no hover, clicks or actions. */
    inert = false,
    showHostInFolder = false,
    onShelf = false,
    idPrefix = "th-item-"
  ): Element {
    const recessive = mode === "working";
    const compactShelf = onShelf && s.uxCompactShelfRows !== false;
    const fullShelf = onShelf && !compactShelf;
    const innerId = (suffix: string) => (idPrefix === "th-item-" ? suffix : `${idPrefix}${suffix}`);
    const isSel = item.tabId === activeTabId;
    const { isHov, hasMenu } = this.rowPointer(item.tabId, inert);
    const isRecessive = recessive && !isSel && !isHov && !hasMenu;
    const age = formatRelativeAge(item.lastActivityAt, s.timestampFormat, now);
    const projectLabel = item.isScratch
      ? t("common.noProject")
      : item.projectName || item.space?.name || t("common.project");

    // A thread its PRs settled says which ones (the latest settle), so "why is this settled" needs no click. Other
    // settles (by hand, inactivity) show none. It stays next to the Unsettle action on hover, so its tooltip is
    // still reachable.
    const prSettled = item.session?.settledReason === "pr_merged" || item.session?.settledReason === "pr_closed";
    const settledPrs = mode === "settled" && prSettled ? settledByPrs(item.trackedPrs) : [];
    const settledVis = settledPrs[0] ? prVisual(c, settledPrs[0]) : null;
    const settledBadge = settledVis
      ? h_flex()
          .id(innerId(`ra-spr-${item.tabId}`))
          .flex_none()
          .gap(3)
          .items_center()
          .tooltip(trackedPrTooltip(c, settledPrs))
          .child(svg(I(settledVis.icon)).size(UI.iconXs).flex_none().text_color(settledVis.color))
          .child(div().text_size(UI.fsMeta).text_color(c.dim).child(settledVis.label))
          .when(settledPrs.length > 1, (el) =>
            el.child(
              div()
                .text_size(UI.fsMeta)
                .text_color(c.dim)
                .child(`+${settledPrs.length - 1}`)
            )
          )
      : null;

    let rightSlot: Element | null = null;
    const dormant = mode === "settled" || mode === "snoozed";
    const buildSlimHoverSlot = () =>
      !dormant
        ? this.activeActions(c, item, idPrefix, innerId)
        : zedHoverGroup(`${idPrefix}${item.tabId}`, () =>
            mode === "snoozed"
              ? zedIconBtn(c, {
                  id: innerId(`ra-wake-${item.tabId}`),
                  icon: "bell",
                  tip: t("sidebar.wakeThread"),
                  size: "tray",
                  hoverBg: c.borderStrong,
                  onClick: () => wakeThread(item.tabId),
                })
              : zedIconBtn(c, {
                  id: innerId(`ra-unstl-${item.tabId}`),
                  icon: ACTION_ICON.unsettle,
                  tip: t("sidebar.unsettleThread"),
                  size: "tray",
                  hoverBg: c.borderStrong,
                  onClick: () => requestSettleThread(item.tabId, false, "manual"),
                })
          );
    const keepStatus = !dormant && this.keepsStatusOnHover(item);
    const compact = onShelf || s.uxCompactRows;
    const hostLine = compact && (onShelf || dormant);
    const inGroup = mode === "folder";
    const machine = item.machine || t("common.thisComputer");
    const showMachine = !hostLine && !isHov && (!inGroup || showHostInFolder) && Boolean(item.machine);
    const showLocal = !isHov && inGroup && showHostInFolder && !item.machine;
    const openTag = this._query && isSel && !isHov ? t("sidebar.openTag") : "";
    // What a one-line row has for its title and its status.
    const room =
      (this.viewW || 312) -
      UI.inset * 2 -
      (inGroup ? GROUP_INDENT : 0) -
      (compact ? 31 : inGroup ? GROUP_ICON + GROUP_ICON_GAP : 24) -
      TITLE_GAP -
      (item.pinned && !isHov ? UI.iconXs + 6 : 0) -
      (openTag ? estimateTextW(openTag) + 8 : 0) -
      (isHov ? trayWidth(item) + 4 : 0) -
      (showMachine ? (compact ? Math.min(60, estimateTextW(machine)) : estimateTextW(machine) + 10) + 8 : 0) -
      (showLocal ? UI.iconXs + 8 : 0);
    const titleW = estimateTextW(item.title, UI.fsControl) * (isLiveRow(item) ? MEDIUM_W : 1);
    const spare = room - titleW;
    const attention =
      item.badge?.id && Object.hasOwn(ATTENTION_PILL, item.badge.id)
        ? ATTENTION_PILL[item.badge.id as keyof typeof ATTENTION_PILL]
        : null;
    const waitAge = attention ? formatStatusAge(item.statusSince, now) : "";
    // The wait time gives way to a whole title. The word stays until the title would get too short.
    const pillW = !attention
      ? 0
      : inGroup
        ? UI.iconXs + 3 + estimateTextW(waitAge) * SEMIBOLD_W + 10
        : estimateTextW(t(attention.short)) * SEMIBOLD_W + 10;
    // By project a read row has its age in the tooltip alone, so its column shows only what is running or new.
    const hideAge =
      isHov ||
      (attention !== null ? spare < pillW + (waitAge ? estimateTextW(` · ${waitAge}`) : 0) : inGroup && !item.unread);
    const iconOnly =
      attention !== null
        ? !hostLine && room - pillW < Math.min(titleW, isHov ? MIN_HOVER_TITLE_W : MIN_TITLE_W)
        : isHov && (inGroup || (this.viewW > 0 && this.viewW < 300));
    const unloading = this.isUnloading(item);
    if (isHov && !keepStatus && !unloading && !fullShelf) {
      rightSlot = buildSlimHoverSlot().mr(-TRAY_OUT);
    } else {
      const grouped = dormant && onShelf;
      rightSlot = this.rowStatus(c, item, now, age, innerId, {
        inAttn: mode === "attn",
        inert,
        short: true,
        hideAge: hideAge && !grouped,
        iconOnly: (iconOnly || (unloading && !hostLine)) && !grouped,
        bare: !hostLine,
        ageOnly: inGroup,
        grouped,
      });
      if (isHov && !fullShelf && (!grouped || unloading)) {
        rightSlot = h_flex().items_center().gap(4).child(buildSlimHoverSlot()).child(rightSlot);
      }
    }
    if (!isHov && !inert && getQaFrameCollector()) {
      // Register hover-revealed slim-row actions for QA bridge revealHover without altering GPUI unhovered badges.
      buildSlimHoverSlot();
    }
    if (settledBadge) {
      rightSlot = rightSlot ? h_flex().gap(6).items_center().child(settledBadge).child(rightSlot) : settledBadge;
    }

    if (fullShelf) {
      return this.fullCard(c, item, s, activeTabId, false, now, inert, true, idPrefix, {
        status: rightSlot,
        actions: isHov ? buildSlimHoverSlot() : null,
      });
    }
    const rowH = onShelf ? this.shelfRowHeight(s) : this.rowHeight(s);
    const multiline = rowH === PROJECT_ROW_H;
    const sub: string[] = [];
    if (multiline) {
      if (item.promotedBranchTitle && item.untitledSubLabel) sub.push(item.untitledSubLabel);
      else if (!item.promotedBranchTitle && item.branch) sub.push(middleTruncate(item.branch, 24));
      const tracked = sortTrackedPrs(item.trackedPrs);
      if (tracked[0]) sub.push(tracked[0].number ? `#${tracked[0].number}` : t("pr.pushed"));
      if (tracked.length > 1) sub.push(`+${tracked.length - 1}`);
      if (!Array.isArray(item.trackedPrs) && item.pr && !item.pr.none) sub.push(`#${item.pr.number}`);
      if (item.isUnloaded) sub.push(t("sidebar.sleepingTag"));
    }
    if ((item.children?.total || 0) > 0) {
      sub.push(t("sidebar.subCount", { n: item.children.total }));
    }
    if (multiline && !sub.length) sub.push(item.machineLabel || projectLabel);

    const { railColor, bg, hoverBg, borderTopColor, borderBottomColor } = this.rowSelectionVisuals(
      c,
      item,
      s,
      isSel,
      hasMenu
    );
    const subText = sub.join(" · ");
    const statusW = attention
      ? iconOnly
        ? 18
        : pillW + (hideAge || !waitAge ? 0 : estimateTextW(` · ${waitAge}`))
      : estimateTextW(item.isWorkingNow ? workingLabel(item.workingSince, now) : age) + UI.iconXs + 4;
    // A running thread names its sub-threads even when that shortens the title; by project the tooltip does.
    const subRoom = room - statusW - TITLE_GAP - estimateTextW(subText);
    const showSub =
      !hostLine &&
      !inGroup &&
      !isHov &&
      !multiline &&
      sub.length > 0 &&
      subRoom >= (item.isWorkingNow ? Math.min(titleW, MIN_TITLE_W) : titleW);
    const iconSize = compact ? 22 : 16;
    const leadingIcon =
      compact || !inGroup
        ? renderProjectIcon(projectLabel, {
            isScratch: item.isScratch,
            size: iconSize,
            c,
            showFavicons: s.showRepoFavicons !== false,
            color: item.projectColor,
            faviconPath: item.projectFavicon,
            faviconMachine: item.projectFaviconMachine,
            icon: item.projectIcon,
            seed: item.projectSeed || item.projectKey,
          })
        : renderAgentIcon(item.agent, GROUP_ICON, { c });

    const titleSize = onShelf ? UI.fsSub : UI.fsControl;
    const titleColor = rowTitleColor(
      c,
      item,
      isSel || isHov || hasMenu || item.tabId === this._cursorTab,
      onShelf || dormant || isRecessive
    );
    const live = isLiveRow(item);
    const marked = matchedText(c, item.title, this._query, titleSize, titleColor);
    // The hovered row has its action in place of the time, whose tooltip says this too.
    const lastActive =
      onShelf && mode === "settled" && item.settledAt && item.lastActivityAt
        ? t("sidebar.lastActivity", { age: formatSinceAge(item.lastActivityAt, s.timestampFormat, now) })
        : "";
    const title = flexTruncateText(item.title, {
      size: titleSize,
      weight: live ? "medium" : "normal",
      color: titleColor,
      childEl: (live ? marked?.font_medium() : marked) ?? null,
    }).tooltip(
      [item.title, [showSub ? "" : subText, inGroup ? age : "", lastActive].filter(Boolean).join(" · ")]
        .filter(Boolean)
        .join("\n")
    );
    const cornerDot = (color: Color) => div().absolute().left(-2).top(-2).w(6).h(6).rounded_full().bg(color);
    const attnTone = item.isWorkingNow ? null : resolveSessionAttentionTone(item, { includeUnread: false });
    // A dot and the agent sit on the tile only where the row has no second line or status word for them.
    const iconEl =
      !compact || hostLine
        ? withTip(leadingIcon, inGroup ? item.agent.name : projectLabel)
        : div()
            .size(iconSize)
            .flex_none()
            .relative()
            .flex()
            .items_center()
            .justify_center()
            .child(leadingIcon)
            .child(
              div()
                .absolute()
                // Over the tile's corner only, clear of its symbol and of the text beside it.
                .right(-4)
                .bottom(-7)
                .size(14)
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .bg(isHov ? hoverBg : bg === "#00000000" ? c.chrome : bg)
                .tooltip(item.agent.name)
                .child(renderAgentIcon(item.agent, 12, { c }))
            )
            .when(item.isWorkingNow, (el) =>
              el.child(cornerDot(c.working).loop("opacity", { from: 0.35, to: 1, period: 1100 }))
            )
            .when(attnTone !== null, (el) =>
              el.child(cornerDot(c[attnTone!]).loop("opacity", { from: 0.45, to: 1, period: 1200 }))
            )
            .when(!item.isWorkingNow && attnTone === null && item.isUnloaded, (el) =>
              el.child(cornerDot(c.background).border_1().border_color(c.dim))
            );
    // Only what tells rows apart: the branch, and a machine other than this one.
    let projectText = projectLabel;
    let branchText = item.promotedBranchTitle ? item.untitledSubLabel || "" : item.branch || "";
    const placeRest = [item.machine, ...sub, openTag].filter((text): text is string => Boolean(text));
    if (hostLine) {
      const restText = !dormant
        ? workingLabel(item.workingSince, now)
        : mode === "snoozed" && item.snoozedUntil
          ? formatWakeIn(item.snoozedUntil - now)
          : onShelf
            ? (settledAge(item, s.timestampFormat, now) ?? age)
            : t("shelf.titleSettled");
      const rightW = isHov
        ? (dormant ? 1 : 3) * UI.iconBtn + 4
        : estimateTextW(restText) + 16 + (settledVis ? estimateTextW(settledVis.label) + 20 : 0);
      const placeRoom =
        (this.viewW || 312) -
        CARD_TEXT_INSET -
        8 -
        (UI.iconXs + 4) -
        rightW -
        (branchText ? 12 : 0) -
        placeRest.reduce((sum, text) => sum + Math.min(110, estimateTextW(text)) + 12, 0);
      // The project and the branch share the rest. They are cut by characters, so a box ends at its text.
      const wants = [estimateTextW(projectLabel), estimateTextW(branchText)];
      // An ellipsis is about as wide as the few pixels a near fit is short of.
      if (wants[0] + wants[1] > placeRoom + 6) {
        const share = fairTextWidth(wants, placeRoom, 30, placeRoom);
        const cut = (text: string, w: number) =>
          w > share ? middleTruncate(text, Math.max(5, Math.floor((share * text.length) / w))) : text;
        projectText = cut(projectLabel, wants[0]);
        branchText = cut(branchText, wants[1]);
      }
    }
    const place = branchText ? [branchText, ...placeRest] : placeRest;
    const placeLine = h_flex()
      .h(15)
      .w_full()
      .min_w(0)
      .items_center()
      .gap(4)
      .child(withTip(renderAgentIcon(item.agent, UI.iconXs, { c }), item.agent.name))
      .child(flexTruncateText(projectText, { size: UI.fsMeta, color: c.dim, flex: false }).tooltip(projectLabel))
      .children(
        place.flatMap((text) => [
          div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child("·"),
          flexTruncateText(text, { size: UI.fsMeta, color: c.dim, flex: false, maxW: 110 }).flex_none().tooltip(text),
        ])
      );
    return zedRailRow(c, {
      id: `${idPrefix}${item.tabId}`,
      railW: RAIL_W,
      h: rowH,
      px: ROW_PAD,
      py: multiline ? 6 : 0,
      col: multiline,
      gap: 3,
      railColor,
      bg,
      hoverBg,
      borderTopColor,
      borderBottomColor,
      onHover: inert
        ? null
        : (hov, cx) => {
            const next = hov ? item.tabId : this.hoveredRow === item.tabId ? null : this.hoveredRow;
            if (next !== this.hoveredRow) {
              this.hoveredRow = next;
              cx.notify();
            }
          },
      onClick: inert ? null : () => selectThread(item.tabId),
      onRightClick: inert
        ? null
        : (ev) => {
            toggleAnchoredPopup({
              triggerId: `row-cm-${item.tabId}`,
              pressState: {
                bounds: ev?.position
                  ? {
                      x: Math.max(0, Math.round(ev.position.x)),
                      y: Math.max(0, Math.round(ev.position.y)),
                      width: 0,
                      height: 0,
                    }
                  : null,
                suppressOpen: false,
              },
              mod: "keep-context-menu",
              width: UI.popupMenuW,
              props: { tabId: item.tabId, spaceId: item.spaceId },
            });
          },
      children: [
        h_flex()
          .w_full()
          .pl(inGroup ? GROUP_INDENT : 0)
          .pr(RAIL_W)
          .items_center()
          .justify_between()
          .gap(TITLE_GAP)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(compact ? 9 : inGroup ? GROUP_ICON_GAP : 8)
              .items_center()
              .child(iconEl)
              .child(
                hostLine
                  ? v_flex()
                      .flex_1()
                      .min_w(0)
                      .justify_center()
                      .child(h_flex().h(19).w_full().items_center().child(title))
                      .child(placeLine)
                  : title
              )
              .when(showSub, (el) => el.child(metaNote(c, subText).ml(TITLE_GAP - 8)))
              .when(Boolean(openTag) && !hostLine, (el) => el.child(metaNote(c, openTag)))
              .when(showLocal, (el) =>
                el.child(withTip(svg(I("monitor")).size(UI.iconXs).flex_none().text_color(c.dim), machine))
              )
              .when(showMachine, (el) =>
                el.child(
                  compact
                    ? flexTruncateText(machine, { size: UI.fsMeta, color: c.muted, flex: false, maxW: 60 }).tooltip(
                        machine
                      )
                    : zedPill(c, { label: machine, size: "xs" })
                )
              )
          )
          .child(
            h_flex()
              .flex_none()
              .justify_end()
              .items_center()
              .gap(6)
              .when(Boolean(item.pinned) && !isHov, (el) => el.child(renderPinMark(c)))
              .when(Boolean(rightSlot), (el) => el.child(rightSlot!))
          ),
        ...(multiline
          ? [
              div()
                .w_full()
                .min_w(0)
                .overflow_hidden()
                .pl(inGroup ? GROUP_INDENT + GROUP_ICON + GROUP_ICON_GAP : 24)
                .pr(RAIL_W)
                .child(div().text_size(UI.fsMeta).text_color(c.dim).truncate().child(subText)),
            ]
          : []),
      ],
    });
  }

  /** Runs `syncModel` after this frame and redraws when it changed something. */
  private scheduleModelSync(now: number): void {
    if (checking() || now - this._modelSyncAt < MODEL_SYNC_LOST_MS) return;
    this._modelSyncAt = now;
    this._scope?.after(0, () => {
      this._modelSyncAt = 0;
      if (this.syncModel()) this._scope?.notify?.();
    });
  }

  /**
   * Rebuilds the rows when something they come from changed; returns whether it did.
   * Never called from `render`: the host stops a render after 50 ms and drops the frame.
   */
  syncModel(): boolean {
    return withFrameSnapshot(() => {
      const now = Date.now();
      const s = getSettings();
      const st = getState();
      const {
        spaces: allSpaces,
        panes: allPanes,
        terms: allTerms,
        agents: allAgents,
      } = this.holdUnloadingTabs(
        { spaces: spaces(), panes: panes(), terms: terminals(), agents: agents() },
        st.sessions,
        now
      );
      const allMachines = machines();
      const curFocused = focused();

      const panesByTab = new Map<string, ReturnType<typeof panes>>();
      for (const p of allPanes) {
        if (!p?.tab) continue;
        let arr = panesByTab.get(p.tab);
        if (!arr) {
          arr = [];
          panesByTab.set(p.tab, arr);
        }
        arr.push(p);
      }

      const dStatus = getDaemonStatus();
      const dPeers = getDaemonPeers();
      const stateRev = readStateRev();
      const outboxArr = shared("keep.rpcOutbox") as any[] | null;
      const outboxLen = Array.isArray(outboxArr) ? outboxArr.length : 0;
      const settingsOutbox = settingsOutboxSig(outboxArr);
      const flightObj = shared("keep.rpcActionFlight") as Record<string, any> | null;
      // A request waits in the queue until keep-header picks it up; its row already shows it.
      const queued = shared("keep.rpcActions") as unknown[] | null;
      const hasFlight = Boolean((flightObj && Object.keys(flightObj).length > 0) || queued?.length);
      const useDetailedDomainSig = stateRev <= 0 || outboxLen > 0 || hasFlight;
      const daemonSig = `${dStatus.status || ""}:${dStatus.errorCode || ""}:${daemonPeersSignature(dPeers)}`;
      const machinesSig = [
        allMachines.map((m) => `${m.name || "local"}:${m.layout}`).join("|"),
        useDetailedDomainSig
          ? (st.machines || []).map((m) => `${m.name || ""}:${m.state || ""}:${m.target || ""}`).join("|")
          : "",
      ].join("||");
      const sigProg = (raw: any) =>
        !raw
          ? ""
          : typeof raw === "string"
            ? raw
            : `${raw.key || ""}:${raw.name || ""}:${raw.shell ? 1 : 0}:${raw.agent ? 1 : 0}`;
      const liveSig = [
        curFocused?.tab || "",
        daemonSig,
        allSpaces
          .map(
            (sp) =>
              `${sp.id}:${sp.name}:${sp.folder || ""}:${sp.machine || ""}:${(sp.tabs || []).map((t) => `${t.id}:${t.named ? 1 : 0}:${t.name || ""}:${t.status || ""}:${t.settled ? 1 : 0}:${t.active ? 1 : 0}:${t.working_since || 0}`).join(",")}`
          )
          .join(";"),
        allPanes
          .map((p: Record<string, any>) => {
            const pAgent = (typeof p.program === "object" ? p.program?.key : null) || p.app || null;
            return `${p.pane}:${p.tab}:${p.terminal || ""}:${p.mod || ""}:${p.status || ""}:${p.cwd || ""}:${normalizeTitleForCacheSig(p.title, pAgent)}:${p.branch || ""}:${p.app || ""}:${p.active ? 1 : 0}:${sigProg(p.program)}`;
          })
          .join(";"),
        allTerms
          .map((t: Record<string, any>) => {
            const tAgent =
              t.labels?.["keep.agent"] || t.agent || (typeof t.program === "object" ? t.program?.key : null) || null;
            return `${t.address}:${typeof t.status === "object" ? t.status?.state : t.status}:${t.report?.kind || ""}:${t.status_kind || t.status?.kind || ""}:${t.turn || 0}:${t.state}:${t.exit_code ?? ""}:${t.reason || ""}:${sigProg(t.program)}:${normalizeTitleForCacheSig(t.agent_title, tAgent)}:${normalizeTitleForCacheSig(t.report?.title, tAgent)}:${normalizeTitleForCacheSig(t.title, tAgent)}:${t.agent || ""}:${t.labels?.["keep.agent"] || ""}`;
          })
          .join(";"),
        allAgents
          .map((a: Record<string, any>) => {
            const aAgent = a.program?.key || a.app || null;
            return `${a.address}:${a.status}:${a.status_kind || ""}:${normalizeTitleForCacheSig(a.title, aAgent)}:${a.since || 0}:${a.terminal || ""}:${a.app || ""}:${a.program?.key || ""}`;
          })
          .join(";"),
        useDetailedDomainSig
          ? Object.entries(st.sessions || {})
              .map(
                ([id, sv]) =>
                  `${id}:${sv.revision || 0}:${sv.shelf || ""}:${sv.residency || ""}:${sv.effectiveActivity || ""}:${sv.isWorkingEffective ? 1 : 0}:${sv.awaitingChildrenSince ? 1 : 0}:${sv.primaryAttention?.kind || ""}:${sv.wake?.seq || 0}:${sv.statusKind || ""}:${sv.titleSource || ""}:${sv.title || ""}:${sv.jsonlTitle || ""}:${sv.snapshot?.title || ""}:${sv.snoozedUntil || 0}:${sv.workingLeftAt || 0}:${sv.resuming ? 1 : 0}:${sv.unloading ? 1 : 0}:${sv.pinnedAt || 0}:${sv.archivedAt || 0}:${sv.unread ? 1 : 0}:${sv.seenTurn || 0}:${sv.lastTurn || 0}:${sv.workingSince || 0}:${sv.lastActivityAt || 0}:${sv.children?.total || 0}:${sv.children?.working || 0}:${sv.children?.attention || 0}:${sv.children?.failed || 0}:${(sv.trackedPrs || []).map((p: TrackedPr) => `${p.number || ""}/${p.state || ""}/${p.isDraft ? 1 : 0}/${p.additions || 0}/${p.deletions || 0}/${p.causedSettleAt || 0}`).join("+")}`
              )
              .join(";")
          : `rev:${stateRev}`,
        useDetailedDomainSig
          ? Object.entries(st.projects || {})
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => `${k}:${v?.name || ""}:${v?.color || ""}:${v?.faviconPath || ""}:${v?.icon || ""}`)
              .join(",")
          : "",
        st.ui?.toast?.id || "",
        st.ui?.checkingResult ? "checking-result" : "",
      ].join("||");

      const activeLocale = getActiveLocale();
      const c = C();
      const rawQuery = this.searchQuery || st.ui.searchQuery || "";
      const q = rawQuery.trim().toLowerCase();
      const projFilter = st.ui.projectFilter || null;
      const settledLimit = st.ui.settledVisibleCount || 10;
      const expandedSettled = Boolean(st.ui.expandedOlderSettled);
      const localHostLabel = getLocalHostLabel();
      const settingsSig = JSON.stringify(s);

      const cacheSig = [
        liveSig,
        machinesSig,
        flatMapSig(shared("keep.machineHomes")),
        flatMapSig(shared("keep.remoteMachineEffective")),
        flatMapSig(shared("keep.remoteV2Peers")),
        flatMapSig(shared("keep.fleetSettings")),
        settingsOutbox,
        flatMapSig(shared("keep.pendingDeletedTabs")),
        home(),
        localHostLabel,
        activeLocale,
        q,
        projFilter || "",
        settingsSig,
        st.ui?.projectHomeKey || "",
        settledLimit,
        expandedSettled ? 1 : 0,
        useDetailedDomainSig
          ? Object.entries(st.gitCache || {})
              .map(
                ([k, g]) =>
                  `${k}:${g?.branch || ""}:${g?.isWorktree ? 1 : 0}:${g?.dirty ? 1 : 0}:${g?.aheadCount || 0}:${g?.repoIdentity || ""}`
              )
              .join(";")
          : "",
        useDetailedDomainSig
          ? Object.entries(st.prCache || {})
              .map(
                ([k, p]) =>
                  `${k}:${p?.none ? "n" : p?.number || ""}:${p?.state || ""}:${p?.additions || 0}:${p?.deletions || 0}`
              )
              .join(";")
          : "",
      ].join("#");

      const cached = this._modelCache;
      const stale =
        cached?.sig !== cacheSig ||
        cached.palette !== c ||
        (cached.nextTimeTransitionAt != null && now >= cached.nextTimeTransitionAt);
      if (stale) {
        const rowEpoch = [
          settingsSig,
          activeLocale,
          JSON.stringify(c),
          localHostLabel,
          flatMapSig(shared("keep.machineHomes")),
          flatMapSig(shared("keep.remoteMachineEffective")),
          flatMapSig(shared("keep.remoteV2Peers")),
          flatMapSig(shared("keep.fleetSettings")),
          settingsOutbox,
          settingsOutbox ? flatMapSig((shared("keep.settings") as KeepSettings | null)?.machineSettings) : "",
          home(),
        ].join("\u0001");
        beginSessionRowPass(this._rowMemo, rowEpoch);
        const nextSpaceProjects = new Map<string, { key: string; proj: ReturnType<typeof resolveEffectiveProject> }>();
        let nextTimeTransitionAt = Infinity;
        const termMap = new Map(allTerms.map((t) => [t.address, t]));
        const agentMap = new Map(allAgents.map((a) => [a.address, a]));
        const items: ResolvedSession[] = [];
        const projectsMap = new Map<string, SidebarProjectEntry>();
        const memberToUnified = new Map<string, string>();
        const spaceToUnified = new Map<string, string>();
        const unifiedKey = [
          rowEpoch,
          daemonSig,
          machinesSig,
          JSON.stringify(st.projects),
          JSON.stringify(st.gitCache),
          allSpaces
            .map((sp) => `${sp.id}\u0002${sp.name}\u0002${sp.folder || ""}\u0002${sp.machine || ""}`)
            .join("\u0003"),
        ].join("\u0001");
        if (this._unifiedMemo?.key !== unifiedKey) {
          this._unifiedMemo = { key: unifiedKey, list: getUnifiedProjects(st, allSpaces) };
        }
        const unifiedList = this._unifiedMemo.list;
        for (const up of unifiedList) {
          const primaryB = up.bindings[0] || null;
          for (const mk of up.memberKeys || [up.projectId]) {
            memberToUnified.set(mk, up.projectId);
          }
          for (const sid of up.spaceIds || []) {
            spaceToUnified.set(sid, up.projectId);
          }
          projectsMap.set(up.projectId, {
            key: up.projectId,
            persistedKey: primaryB?.persistedKey || null,
            persisted: up.bindings.some((b) => b.persisted),
            machine: up.bindings.length === 1 ? (primaryB?.machine ?? null) : null,
            name: up.name,
            folder: primaryB?.folder || "",
            root: primaryB?.root || "",
            commonDir: primaryB?.commonDir || null,
            color: up.color,
            customColor: up.customColor,
            faviconPath: up.faviconPath,
            faviconMachine: up.faviconMachine ?? null,
            icon: up.icon || null,
            repoIdentity: up.repoIdentity || null,
            isScratch: up.isScratch,
            spaceIds: [...(up.spaceIds || [])],
            memberKeys: [...(up.memberKeys || [up.projectId])],
            hostCount: up.hostCount || 1,
            bindingCount: up.bindingCount || up.bindings.length,
            bindings: up.bindings,
            isMultiMachine: up.bindings.length > 1,
            isMultiHost: Boolean(up.isMultiHost),
            isMultiBinding: Boolean(up.isMultiBinding),
            remote: up.remote || null,
            updatedAt: up.updatedAt,
            createdAt: up.createdAt,
            rows: [],
            totalThreads: 0,
          });
        }
        for (const sp of allSpaces) {
          const gi = st.gitCache?.[locKey(sp.machine, sp.folder)] || st.gitCache?.[sp.folder] || null;
          const projKey = `${rowEpoch}\u0001${JSON.stringify(sp, (k, v) => (k === "tabs" ? undefined : v))}\u0001${JSON.stringify(gi)}`;
          const projHit = this._spaceProjectMemo.get(sp.id);
          const proj =
            projHit && projHit.key === projKey
              ? projHit.proj
              : resolveEffectiveProject(sp, gi, s.sidebarProjectGroupingMode);
          nextSpaceProjects.set(sp.id, { key: projKey, proj });
          const mappedKey =
            memberToUnified.get(proj.key) ||
            spaceToUnified.get(sp.id) ||
            findUnifiedProjectByKey(proj.key, st, allSpaces)?.projectId ||
            proj.key;
          if (proj.isScratch && !projectsMap.has(mappedKey)) {
            projectsMap.set(mappedKey, {
              ...proj,
              key: mappedKey,
              persisted: false,
              persistedKey: null,
              spaceIds: [sp.id],
              updatedAt: 0,
              createdAt: Infinity,
              rows: [],
              totalThreads: 0,
            });
          }
          const pEntry = projectsMap.get(mappedKey);
          for (const tab of sp.tabs || []) {
            if (isTabPendingDeletion(tab.id)) continue;
            const tabPanes = panesByTab.get(tab.id) || [];
            const item = resolveSessionViewMemo(
              this._rowMemo,
              tab,
              sp,
              lookupSessionView(st.sessions, tab.id),
              s,
              st,
              tabPanes,
              termMap,
              agentMap,
              c
            );
            item.projectKey = mappedKey;
            item.projectName = pEntry?.name || proj.name;
            item.projectColor = pEntry?.color || null;
            item.projectFavicon = pEntry?.faviconPath || "";
            item.projectFaviconMachine = pEntry?.faviconMachine ?? null;
            item.projectIcon = pEntry?.icon || null;
            item.projectSeed = pEntry?.repoIdentity || mappedKey || proj.name;
            const m = item.session;
            if (
              m?.snoozedUntil != null &&
              m.shelf === "snoozed" &&
              m.snoozedUntil > now &&
              m.snoozedUntil < nextTimeTransitionAt
            ) {
              nextTimeTransitionAt = m.snoozedUntil;
            }
            if (item.isWorkingNow && m?.workingLeftAt != null && (s.workingHysteresisMs || 0) > 0) {
              const hystEnd = m.workingLeftAt + (s.workingHysteresisMs || 0);
              if (hystEnd > now && hystEnd < nextTimeTransitionAt) {
                nextTimeTransitionAt = hystEnd;
              }
            }
            items.push(item);
            if (!item.archived && pEntry) {
              pEntry.totalThreads += 1;
              pEntry.updatedAt = Math.max(pEntry.updatedAt || 0, item.lastActivityAt || item.updatedAt);
              pEntry.createdAt = Math.min(pEntry.createdAt || Infinity, item.createdAt);
            }
          }
        }

        endSessionRowPass(this._rowMemo);
        this._spaceProjectMemo = nextSpaceProjects;

        const archivedIds = new Set<string>(
          items.filter((i) => i.archived && !isTabPendingDeletion(i.tabId)).map((i) => i.tabId)
        );
        for (const m of Object.values(st.sessions || {})) {
          if ((m?.shelf === "archived" || m?.archivedAt != null) && m.id && !isTabPendingDeletion(m.id)) {
            archivedIds.add(m.id);
          }
        }
        const archivedCount = archivedIds.size;
        let archivedMatches = 0;
        if (q) {
          for (const id of archivedIds) {
            const title = lookupSessionView(st.sessions, id)?.title || id;
            if (title.toLowerCase().includes(q)) archivedMatches++;
          }
        }
        const openPrCount = openThreadPrCount(st, allSpaces);

        const resolvedFilterKey =
          projFilter && projFilter !== SCRATCH_PROJECT_KEY
            ? memberToUnified.get(projFilter) ||
              findUnifiedProjectByKey(projFilter, st, allSpaces)?.projectId ||
              projFilter
            : projFilter;

        const visible = items.filter((i) => !i.archived && (!resolvedFilterKey || i.projectKey === resolvedFilterKey));
        const sortBy = s.sidebarThreadSortOrder === "created_at" ? "createdAt" : "lastActivityAt";

        const byUrgency = (a: ResolvedSession, b: ResolvedSession) =>
          activeUrgency(b) - activeUrgency(a) || b[sortBy] - a[sortBy];
        const attnSet = new Set<string>();
        const attnRows = s.uxGroupAttention ? visible.filter((i) => isSessionInAttentionGroup(i)).sort(byUrgency) : [];
        for (const a of attnRows) attnSet.add(a.tabId);
        const workingRows = visible
          .filter((i) => i.sidebarShelf === "working" && !attnSet.has(i.tabId))
          .sort((a, b) => b[sortBy] - a[sortBy]);
        const pinnedRows = visible
          .filter((i) => i.sidebarShelf === "pinned" && !attnSet.has(i.tabId))
          .sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
        const activeRows = visible.filter((i) => i.sidebarShelf === "active" && !attnSet.has(i.tabId)).sort(byUrgency);
        const snoozedRows = visible
          .filter((i) => i.sidebarShelf === "snoozed" && !attnSet.has(i.tabId))
          .sort((a, b) => (a.snoozedUntil || 0) - (b.snoozedUntil || 0));
        const settledRows = visible
          .filter((i) => i.sidebarShelf === "settled" && !attnSet.has(i.tabId))
          .sort((a, b) => (b.settledAt || 0) - (a.settledAt || 0));

        const searchMatches = q
          ? visible
              .filter((i) => {
                const hostStr = formatHostLabel(i.machine ?? null).toLowerCase();
                return (
                  i.title.toLowerCase().includes(q) ||
                  (i.projectName || "").toLowerCase().includes(q) ||
                  (i.branch || "").toLowerCase().includes(q) ||
                  (i.agent.name || "").toLowerCase().includes(q) ||
                  hostStr.includes(q)
                );
              })
              .sort((a, b) => b[sortBy] - a[sortBy])
          : [];

        const titleEms = new Map(visible.map((i) => [i.tabId, estimateTextW(i.title, 1)]));
        const shownSettled = expandedSettled ? settledRows : settledRows.slice(0, settledLimit);
        const hasMoreSettled = !expandedSettled && settledRows.length > settledLimit;

        const projectGroups: SidebarProjectGroup[] = s.boringSidebarEnabled
          ? Array.from(projectsMap.values())
              .filter((p) => !resolvedFilterKey || p.key === resolvedFilterKey)
              .map(
                (p): SidebarProjectGroup => ({
                  ...p,
                  rows: [...pinnedRows, ...activeRows, ...workingRows]
                    .filter((r) => r.projectKey === p.key)
                    .sort(byUrgency),
                  attnCount: attnRows.filter((r) => r.projectKey === p.key).length,
                })
              )
              .sort((a, b) =>
                s.sidebarProjectSortOrder === "created_at" ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt
              )
          : [];

        const orderedAddrs: string[] = [];
        for (const item of [...attnRows, ...pinnedRows, ...activeRows, ...workingRows]) {
          const mainAddr = item.panes?.find((p: any) => p.terminal)?.terminal;
          if (mainAddr) orderedAddrs.push(mainAddr);
          for (const ch of item.children?.items || []) {
            if (ch?.address) orderedAddrs.push(ch.address);
          }
        }

        const hasBottomShelves = workingRows.length > 0 || snoozedRows.length > 0 || settledRows.length > 0;
        const filterProject = resolvedFilterKey ? projectsMap.get(resolvedFilterKey) || null : null;
        const filterName =
          resolvedFilterKey === SCRATCH_PROJECT_KEY
            ? t("common.noProject")
            : filterProject?.name || t("common.project");

        this._modelCache = {
          sig: cacheSig,
          palette: c,
          settings: s,
          rawQuery,
          q,
          projFilter,
          settledLimit,
          expandedSettled,
          archivedMatches,
          nextTimeTransitionAt: Number.isFinite(nextTimeTransitionAt) ? nextTimeTransitionAt : null,
          projectsMap,
          projectList: Array.from(projectsMap.values()),
          attnRows,
          workingRows,
          pinnedRows,
          activeRows,
          snoozedRows,
          settledRows,
          searchMatches,
          titleEms,
          shownSettled,
          hasMoreSettled,
          projectGroups,
          orderedAddrs,
          archivedCount,
          openPrCount,
          hasBottomShelves,
          filterProject,
          filterName,
          resolvedFilterKey,
        };
      }

      // A user mark explains the layout change that comes with it (the action's own optimistic
      // update) and nothing later, even when that change moved nothing. Even then it only
      // explains a move into a section its action leads to.
      const marks = (shared("keep.userShelfMoves") as Record<string, SidebarUserMove> | null) || {};
      for (const [tabId, mark] of Object.entries(marks)) {
        const at = Number(mark?.at);
        if (!(at > (this._userMovesSeen.get(tabId) || 0)) || !Array.isArray(mark?.secs)) continue;
        if (stale) this._userMoves[tabId] = mark;
        this._userMovesSeen.set(tabId, at);
      }
      for (const [tabId, at] of this._userMovesSeen) {
        if (now - at > SIDEBAR_MOTION.userMoveWindowMs) this._userMovesSeen.delete(tabId);
      }
      this._modelParked = false;
      return stale;
    });
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const now = Date.now();
      if (isSidebarHidden()) {
        setQaScopeMeta(this._scope, { visible: false });
        this.syncWorkingTimer([], [], now, cx);
        this.cancelClosingShelves();
        this.cancelScrollEdgeTimers();
        this._sashDrag = null;
        this._sashHovered = false;
        this._sashDragging = false;
        this._dragPreviewRatio = null;
        this._hoveredLists.clear();
        this._motionPrev = null;
        this._modelParked = true;
        this.clearMoves();
        this.clearFlips();
        this.clearHeldTabs();
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });

      this._waitingRows = [];
      this._syncPlaceholder();
      this.scheduleModelSync(now);
      const c = C();
      const model = this._modelCache;
      if (!model) return div().size_full().bg(c.chrome);

      // A mod re-renders for the host values its render reads. These four only feed `syncModel`.
      panes();
      terminals();
      agents();
      machines();
      const st = getState();
      const allSpaces = spaces();
      const curFocused = focused();
      // Focus returns to a held thread once its tab is back, so its row stays the selected one.
      const retainedTab = (shared("keep.focusRetain") as { tabId?: string } | null)?.tabId;
      const heldFocus = retainedTab && this._heldTabs.get(retainedTab)?.shown ? retainedTab : null;
      const activeTabId = st.ui?.projectHomeKey
        ? null
        : heldFocus ||
          curFocused?.tab ||
          allSpaces.flatMap((sp) => sp.tabs || []).find((tab) => tab.active)?.id ||
          null;
      const activePopup = shared("keep.activePopup") as ActivePopupState | null;
      const activePopupTrigger = activePopup?.open ? activePopup.triggerId : null;
      // A menu item leads somewhere else, often to a dialog: the row under the pointer drops its actions.
      if (this._popupTrigger !== null && activePopupTrigger === null && activePopup?.reason === "action") {
        this.hoveredRow = this._hoveredGroup = null;
      }
      this._popupTrigger = activePopupTrigger;
      const userMoves = this._userMoves;
      this._userMoves = {};
      const {
        settings: s,
        rawQuery,
        q,
        projFilter,
        settledLimit,
        expandedSettled,
        archivedMatches,
        projectsMap,
        projectList,
        attnRows,
        workingRows,
        pinnedRows,
        activeRows,
        snoozedRows,
        settledRows,
        searchMatches,
        titleEms,
        shownSettled,
        hasMoreSettled,
        projectGroups,
        archivedCount,
        openPrCount,
        hasBottomShelves,
        filterProject,
        filterName,
        resolvedFilterKey,
      } = model;
      this._query = q;
      // Project heads that are not drawn cannot report the pointer leaving.
      if (q || !s.boringSidebarEnabled) this._hoveredGroup = null;
      const searchIndex = this.searchCursor
        ? Math.max(
            0,
            searchMatches.findIndex((item) => item.tabId === this.searchCursor)
          )
        : 0;
      this.searchTarget = searchMatches[searchIndex]?.tabId ?? null;
      this._cursorTab = q && isInputFocused(this.search, cx) ? this.searchTarget : null;
      const quiet = Boolean(s.uxQuietChrome);
      const activeWorkingItems = [...workingRows, ...attnRows, ...pinnedRows, ...activeRows].filter(
        (i) => i.isWorkingNow && i.workingSince
      );

      const shortcut = buildShortcutMap();
      const secCollapsed = (k: string) => isSectionCollapsed(st, k);
      const resultMessage = toastMessage();

      // The footer's buttons fill its height side by side; a narrow sidebar has less room for each.
      const footerCellW = (this.viewW || 312) < 300 ? UI.statusH : UI.icon + UI.inset * 2;
      const footerBadgeBtn = (
        id: string,
        icon: string,
        tip: string,
        countBadge: number,
        onClick: (ev: ClickEvent, cx: Context) => void,
        notifDot = false
      ): Element => {
        return zedInteractive(
          h_flex()
            .relative()
            .flex_none()
            .h_full()
            .min_w(footerCellW)
            .px(countBadge > 0 ? (footerCellW - UI.icon) / 2 : 0)
            .rounded(0)
            .gap(5)
            .items_center()
            .justify_center()
            .tooltip(tip)
            .hover((sh) => sh.bg(c.hover))
            .child(
              svg(I(icon))
                .size(UI.icon)
                .text_color(quiet ? c.dim : c.muted)
            )
            .when(countBadge > 0, (el) =>
              el.child(
                div()
                  .text_size(UI.fsMeta)
                  .font_medium()
                  .text_color(quiet ? c.dim : c.muted)
                  .child(`${countBadge}`)
              )
            )
            .when(notifDot, (el) =>
              el.child(
                div()
                  .absolute()
                  .right(footerCellW / 2 - 11)
                  .top(5)
                  .w(6)
                  .h(6)
                  .rounded_full()
                  .bg(c.blocked)
              )
            ),
          {
            id,
            role: "button",
            label: tip,
            value: countBadge || undefined,
            stopProp: true,
            onClick,
          }
        );
      };

      // Use normal-flow v_flex for Search & By-Project modes (zero position collision),
      // and deterministic .spring("top") canvas only for Inbox mode.
      const useFlowTop = q.length > 0 || Boolean(s.boringSidebarEnabled);
      const isActiveRow = (item: ResolvedSession) => item.tabId === activeTabId;
      if (activeTabId && this._foldedOver !== activeTabId) this._foldedOver = null;

      // Every card has the same height: two title lines while a listed title needs them, else one.
      const listCards = !s.uxCompactRows && !s.boringSidebarEnabled;
      this._wrapBelow = 0;
      const fitTitles = (rows: ResolvedSession[]) => {
        for (const row of rows) {
          const w = (titleEms.get(row.tabId) || 0) * UI.fsBody * MEDIUM_W + CARD_TEXT_INSET - TITLE_SLACK;
          if (w > this._wrapBelow) this._wrapBelow = w;
        }
      };
      // By Project draws no cards in the list; a compact inbox only its pins.
      const cardsOf = (rows: ResolvedSession[]) =>
        listCards ? rows : s.boringSidebarEnabled ? [] : rows.filter((r) => r.pinned);
      if (q) {
        fitTitles(cardsOf(searchMatches));
      } else {
        if (!secCollapsed("attn")) fitTitles(cardsOf(attnRows));
        fitTitles(cardsOf(pinnedRows));
        fitTitles(cardsOf(activeRows));
        if (s.uxCompactShelfRows === false) {
          const shelfCards = (key: string, rows: ResolvedSession[]) =>
            fitTitles(secCollapsed(key) ? rows.filter(isActiveRow) : rows);
          if (!s.boringSidebarEnabled) shelfCards("working", workingRows);
          shelfCards("snoozed", snoozedRows);
          shelfCards("settled", shownSettled);
        }
      }
      const titleLines = this.titleLinesAt(this.viewW);
      if (titleLines !== this._titleLines && (this._hoveredLists.size === 0 || this._titleLines === 0)) {
        this._titleLines = titleLines;
        if (s.uxCompactShelfRows === false) this._shelfBodyH = {};
      }

      const rowH = this.rowHeight(s);
      const shelfRowH = this.shelfRowHeight(s);
      // Density changes replace slot geometry, not the order of the threads.
      const topDensity = `${this.density(rowH)}|${this.density(this.cardHeight)}`;
      const shelfDensity = this.density(shelfRowH);
      if (this.previousDensity !== topDensity || this.previousShelfDensity !== shelfDensity) {
        this.clearFlips();
        this.previousDensity = topDensity;
        if (this.previousShelfDensity !== shelfDensity) {
          this.previousShelfDensity = shelfDensity;
          this._shelfBodyH = {};
          this.cancelClosingShelves();
          this._prevShelfSnapshots = {};
        }
      }
      const topFlow: FlowEntry[] = [];
      const topGroups: Array<{ key: string; gap: number; entries: FlowEntry[] }> = [];
      let emptyNode: Element | null = null;
      let topCursorY = 0;
      const topHdrEntries: Array<{ key: string; y: number; h: number; node: Element }> = [];
      const topRowEntries: Array<{ tabId: string; y: number; h: number; item: ResolvedSession; sec: string }> = [];
      const topHiddenRows: Array<{ item: ResolvedSession; y: number; h: number }> = [];
      const seenTopTabs = new Set<string>();
      const threadOrder = { all: [] as string[], shown: [] as string[] };
      const listThread = (tabId: string, shown: boolean) => {
        threadOrder.all.push(tabId);
        if (shown) threadOrder.shown.push(tabId);
      };
      const pushTopHdr = (key: string, h: number, node: Element) => {
        topHdrEntries.push({ key, y: topCursorY, h, node });
        topCursorY += h;
      };
      const pushTopRow = (item: ResolvedSession, h: number, sec: string) => {
        if (seenTopTabs.has(item.tabId)) return;
        seenTopTabs.add(item.tabId);
        topRowEntries.push({ tabId: item.tabId, y: topCursorY, h, item, sec });
        listThread(item.tabId, true);
        topCursorY += h;
      };

      const pushFlow = (into: FlowEntry[], h: number, build: () => Element, tabId: string | null = null) => {
        into.push({ y: topCursorY, h, tabId, build });
        topCursorY += h;
      };
      if (q.length > 0) {
        const matchingProjs = projectList.filter((p) => {
          if (p.isScratch) return false;
          const nameMatch = (p.name || "").toLowerCase().includes(q);
          const remoteMatch = (p.remote?.slug || "").toLowerCase().includes(q);
          const hostMatch = (p.bindings || []).some((b: any) =>
            formatHostLabel(b?.machine ?? null)
              .toLowerCase()
              .includes(q)
          );
          return nameMatch || remoteMatch || hostMatch;
        });

        if (matchingProjs.length > 0) {
          pushFlow(topFlow, UI.sectionHeadH, () =>
            zedSectionHead(c, { label: t("sidebar.projectsSection"), count: matchingProjs.length })
          );
          for (const mp of matchingProjs.slice(0, 6)) {
            const countTxt = formatBindingCountLabel(mp.hostCount || 1, mp.bindingCount || 1);
            pushFlow(topFlow, UI.listRowH, () =>
              zedMenuRow(c, {
                id: `sb-search-proj-${mp.key}`,
                label: mp.name,
                icon: renderProjectIcon(mp.name, {
                  size: UI.icon,
                  c,
                  showFavicons: s.showRepoFavicons !== false,
                  color: mp.color,
                  faviconPath: mp.faviconPath,
                  faviconMachine: mp.faviconMachine,
                  icon: mp.icon,
                  seed: mp.repoIdentity || mp.key || mp.name,
                }),
                trailing: countTxt ? zedPill(c, { label: countTxt, size: "xs" }) : null,
                onClick: () => openProjectHome(mp.key),
              })
            );
          }
        }
        if (searchMatches.length > 0) {
          const spaced = topFlow.length > 0;
          pushFlow(topFlow, UI.sectionHeadH + (spaced ? UI.groupGap : 0), () =>
            zedSectionHead(c, {
              spaced,
              label: t("sidebar.results"),
              count: searchMatches.length,
              trailing: zedKbd(c, t("sidebar.searchNavigate")),
            })
          );
          for (const item of searchMatches) {
            listThread(item.tabId, true);
            pushFlow(
              topFlow,
              this.rowHeight(s, item.pinned),
              () => this.cardRow(c, item, s, activeTabId, false, now),
              item.tabId
            );
          }
        }
        const openArchive = () => openArchiveDialog({ query: rawQuery.trim() });
        const archiveLabel = t("sidebar.archiveMatches", { n: archivedMatches });
        if (topFlow.length === 0) {
          emptyNode = zedEmpty(c, {
            id: "sb-search-empty",
            title: t("sidebar.noSearchMatches", { q: rawQuery }),
            action:
              archivedMatches > 0
                ? zedBtn(c, { id: "sb-search-archive", icon: "archive", label: archiveLabel, onClick: openArchive })
                : null,
          });
        } else if (archivedMatches > 0) {
          pushFlow(topFlow, UI.listRowH, () =>
            zedMenuRow(c, { id: "sb-search-archive", icon: "archive", label: archiveLabel, onClick: openArchive })
          );
        }
      } else if (s.boringSidebarEnabled) {
        if (s.uxGroupAttention && attnRows.length > 0) {
          const colAttn = secCollapsed("attn");
          pushFlow(topFlow, UI.sectionHeadH, () =>
            this.attnShelfHeader(c, attnRows.length, colAttn && attnRows.some(isActiveRow))
          );
          for (const item of attnRows) {
            listThread(item.tabId, !colAttn);
            if (colAttn) continue;
            pushFlow(
              topFlow,
              this.rowHeight(s, item.pinned),
              () => this.cardRow(c, item, s, activeTabId, true, now),
              item.tabId
            );
          }
        }
        if (projectGroups.length > 0) {
          const activeHomeKey = st.ui?.projectHomeKey || null;
          for (const pg of projectGroups) {
            const pSecKey = `proj:${pg.key}`;
            const col = secCollapsed(pSecKey);
            const isHomeActive = Boolean(
              activeHomeKey &&
                (activeHomeKey === pg.key ||
                  pg.memberKeys?.includes(activeHomeKey) ||
                  pg.bindings?.some((b: any) => b.bindingKey === activeHomeKey || b.projectKey === activeHomeKey))
            );
            // A folded group stands in for the open thread inside it.
            const isMarked = isHomeActive || (col && pg.rows.some(isActiveRow));
            const countTxt = !pg.isScratch ? formatBindingCountLabel(pg.hostCount || 1, pg.bindingCount || 1) : "";
            const pgMenuId = `pg-menu-${pg.key}`;
            const projMenuProps = {
              mode: "project",
              projectId: pg.key,
              projectKey: pg.persistedKey || pg.key,
              allowRename: Boolean(pg.persistedKey),
              projectName: pg.name,
              folder: pg.folder || "",
              machine: pg.machine ?? null,
              spaceId: pg.spaceIds?.[0] || null,
              color: pg.color || null,
              faviconPath: pg.faviconPath || "",
              faviconMachine: pg.faviconMachine ?? null,
              icon: pg.icon || null,
              repoIdentity: pg.repoIdentity || null,
            };
            const openProjMenuFromHdr = (ev: MouseButtonEvent) => {
              const press = capturePopupTriggerPress(pgMenuId, ev);
              toggleAnchoredPopup({
                triggerId: pgMenuId,
                pressState: press,
                mod: "keep-context-menu",
                width: UI.popupMenuW,
                align: "right",
                props: projMenuProps,
              });
            };
            const menuOpen = activePopupTrigger === pgMenuId;
            // The buttons show under the pointer, and while their menu is open.
            const showActions = menuOpen || (activePopupTrigger === null && this._hoveredGroup === pg.key);
            const buildActions = () =>
              zedHoverGroup(`pg-row-${pg.key}`, () =>
                h_flex()
                  .flex_none()
                  .gap(2)
                  .items_center()
                  .when(!pg.isScratch, (el) =>
                    el.child(
                      zedIconBtn(c, {
                        id: pgMenuId,
                        icon: "more-vertical",
                        tip: t("sidebar.projectMenuTip"),
                        size: "sm",
                        open: menuOpen,
                        hoverBg: c.borderStrong,
                        onMouseDown: (ev) => {
                          this._projMenuPress = capturePopupTriggerPress(pgMenuId, ev);
                        },
                        onClick: () => {
                          toggleAnchoredPopup({
                            triggerId: pgMenuId,
                            pressState: this._projMenuPress,
                            mod: "keep-context-menu",
                            width: UI.popupMenuW,
                            align: "right",
                            props: projMenuProps,
                          });
                          this._projMenuPress = null;
                        },
                      })
                    )
                  )
                  .child(
                    zedIconBtn(c, {
                      id: `pg-new-${pg.key}`,
                      icon: "plus",
                      tip: t("sidebar.newThreadIn", { name: pg.isScratch ? t("common.noProject") : pg.name }),
                      size: "sm",
                      hoverBg: c.borderStrong,
                      onClick: () =>
                        openNewThreadDialog(
                          pg.isScratch
                            ? { isScratch: true, machine: pg.machine ?? null }
                            : pg.isMultiBinding
                              ? { projectKey: pg.key }
                              : {
                                  projectKey: pg.key,
                                  projectSpaceId: pg.spaceIds?.[0] || null,
                                  folder: pg.folder,
                                  machine: pg.machine ?? null,
                                }
                        ),
                    })
                  )
              );
            if (!showActions && getQaFrameCollector()) buildActions();
            const asking = pg.rows.filter(
              (r) => r.badge?.id === "pending_approval" || r.badge?.id === "awaiting_input"
            );
            const approvals = asking.filter((r) => r.badge?.id === "pending_approval").length;
            const headBg = isMarked ? c.selected : menuOpen ? c.hover : c.chrome;
            const headLine = isMarked && s.uxSelectionStyle !== "surface";
            const rowBase = h_flex()
              .id(`pg-row-${pg.key}`)
              .w_full()
              .h(PROJECT_HEAD_H)
              .pr(BAR_PAD)
              .pl(headLine ? 0 : RAIL_W)
              .border_l(headLine ? RAIL_W : 0)
              .border_color(c.selRail)
              .bg(headBg)
              .hover((sh) => sh.bg(isMarked ? c.selected : c.hover))
              .items_center()
              .child(
                zedDisclosureHeader(
                  h_flex()
                    .pl(HEAD_ARROW_X - RAIL_W)
                    .pr(PROJECT_ARROW_GAP)
                    .h_full()
                    .flex_none()
                    .items_center()
                    .child(
                      svg(I(col ? "chevron-right" : "chevron-down"))
                        .size(UI.iconXs)
                        .flex_none()
                        .text_color(c.dim)
                    ),
                  {
                    id: `pg-chevron-${pg.key}`,
                    label: t("sidebar.toggleGroup", { name: pg.name }),
                    expanded: !col,
                    stopProp: true,
                    onToggle: () => this.toggleSection(pSecKey),
                  }
                )
              )
              .child(
                zedInteractive(
                  h_flex()
                    .flex_1()
                    .h_full()
                    .items_center()
                    .min_w(0)
                    .when(!pg.isScratch, (el) => el.tooltip(t("projectHome.openTip")))
                    .gap(GROUP_ICON_GAP)
                    .child(
                      renderProjectIcon(pg.name, {
                        isScratch: Boolean(pg.isScratch),
                        size: GROUP_ICON,
                        c,
                        showFavicons: s.showRepoFavicons !== false,
                        color: pg.color,
                        faviconPath: pg.faviconPath,
                        faviconMachine: pg.faviconMachine,
                        icon: pg.icon,
                        seed: pg.repoIdentity || pg.key || pg.name,
                      })
                    )
                    .child(
                      flexTruncateText(pg.name, {
                        size: UI.fsSub,
                        weight: "semibold",
                        color: c.fg,
                        flex: false,
                      })
                    )
                    .when(pg.rows.length > 0, (e3) => e3.child(zedKbd(c, `${pg.rows.length}`, c.muted)))
                    .when(asking.length > 0, (e3) =>
                      e3.child(
                        zedPill(c, {
                          id: `pg-attn-${pg.key}`,
                          label: `${asking.length}`,
                          // Mixed waits take the arrow of the "Needs attention" pill, which counts them too.
                          icon:
                            approvals === asking.length
                              ? ACTION_ICON.needsApproval
                              : approvals === 0
                                ? ACTION_ICON.needsInput
                                : "arrow-down",
                          tone: approvals > 0 ? "blocked" : "indigo",
                          size: "xs",
                          fontWeight: "semibold",
                          tooltip: t("sideHead.nextWaiting", { n: asking.length }),
                        })
                      )
                    )
                    .when(Boolean(countTxt), (e3) => e3.child(zedPill(c, { label: countTxt, size: "xs" })))
                    .when(!countTxt && !pg.isMultiMachine && Boolean(pg.machine), (e3) =>
                      e3.child(zedPill(c, { label: `@${pg.machine}`, size: "xs" }))
                    ),
                  {
                    id: `pg-hdr-${pg.key}`,
                    role: "button",
                    label: pg.name,
                    selected: isHomeActive,
                    onClick: () => {
                      if (pg.isScratch) this.toggleSection(pSecKey);
                      else openProjectHome(pg.key);
                    },
                  }
                )
              )
              .when(showActions, (el) => el.child(buildActions()));
            const entries: FlowEntry[] = [];
            const gap = topFlow.length + topGroups.length > 0 ? PROJECT_GAP : 0;
            topGroups.push({ key: pg.key, gap, entries });
            topCursorY += gap;
            pushFlow(entries, PROJECT_HEAD_H, () =>
              zedListRow(rowBase, {
                id: `pg-row-${pg.key}`,
                label: pg.name,
                cursorPointer: false,
                onHover: (hovered, c2) => {
                  const next = hovered ? pg.key : this._hoveredGroup === pg.key ? null : this._hoveredGroup;
                  if (next === this._hoveredGroup) return;
                  this._hoveredGroup = next;
                  c2.notify();
                },
                onRightClick: pg.isScratch ? null : (ev) => openProjMenuFromHdr(ev),
              })
            );
            for (const item of pg.rows) {
              listThread(item.tabId, !col);
              if (col) continue;
              pushFlow(
                entries,
                this.rowHeight(s, item.pinned),
                () => this.cardRow(c, item, s, activeTabId, false, now, false, { multiHost: Boolean(pg.isMultiHost) }),
                item.tabId
              );
            }
            if (!col && pg.rows.length === 0) {
              pushFlow(entries, UI.listRowH, () =>
                div()
                  .pl(UI.inset + GROUP_INDENT + GROUP_ICON + GROUP_ICON_GAP)
                  .pr(UI.inset)
                  .h(UI.listRowH)
                  .flex()
                  .items_center()
                  .text_size(UI.fsSub)
                  .text_color(pg.attnCount > 0 ? c.indigo : c.dim)
                  .child(pg.attnCount > 0 ? t("sidebar.inAttentionCount", { n: pg.attnCount }) : t("sidebar.emptyProj"))
              );
            }
          }
        }
      } else {
        if (s.uxGroupAttention && attnRows.length > 0) {
          const colAttn = secCollapsed("attn");
          const attnHdrY = topCursorY;
          pushTopHdr(
            "attn",
            UI.sectionHeadH,
            this.attnShelfHeader(c, attnRows.length, colAttn && attnRows.some(isActiveRow))
          );
          for (const item of attnRows) {
            if (colAttn) {
              listThread(item.tabId, false);
              topHiddenRows.push({ item, y: attnHdrY, h: this.rowHeight(s, item.pinned) });
            } else {
              pushTopRow(item, this.rowHeight(s, item.pinned), "attn");
            }
          }
        }

        // Canonical Inbox: Headerless Pinned -> Headerless Active
        for (const item of pinnedRows) {
          pushTopRow(item, this.cardHeight, "pinned");
        }
        for (const item of activeRows) {
          pushTopRow(item, rowH, "active");
        }
        if (resolvedFilterKey && pinnedRows.length === 0 && activeRows.length === 0 && attnRows.length === 0) {
          emptyNode = zedEmpty(c, {
            id: "sb-empty-filtered",
            title: t("sidebar.emptyFilteredTitle"),
            action: v_flex()
              .gap(6)
              .items_center()
              .when(Boolean(filterProject && !filterProject.isScratch), (el) =>
                el.child(
                  zedBtn(c, {
                    id: "sb-empty-open-home",
                    label: t("projectHome.openTip"),
                    size: "xs",
                    variant: "primary",
                    onClick: () => openProjectHome(filterProject!.key),
                  })
                )
              )
              .child(
                zedBtn(c, {
                  id: "sb-empty-clear-filter",
                  label: t("sidebar.clearFilter"),
                  size: "xs",
                  variant: "ghost",
                  onClick: () => setUi({ projectFilter: null }),
                })
              ),
          });
          topCursorY = EMPTY_LIST_H;
        }
      }

      if (this._syncedOrderedAddrs !== model.orderedAddrs) {
        this._syncedOrderedAddrs = model.orderedAddrs;
        syncAgentOrder(model.orderedAddrs);
      }

      const bottomShelves: BottomShelf[] = [];
      // The open thread keeps its row in a shut shelf, until the user folds that away as well.
      const layoutShelf = (items: ResolvedSession[], shown: (item: ResolvedSession) => boolean) => {
        let contentH = 0;
        const rows = items.map((item): ShelfRow => {
          const drawn = shown(item) || (isActiveRow(item) && this._foldedOver === null);
          const y = drawn ? contentH : 0;
          if (drawn) contentH += shelfRowH;
          return { item, y, h: shelfRowH, drawn };
        });
        return { rows, contentH };
      };
      // The arrow points down while a row shows, and a click then folds every row; a button shows the hidden ones.
      const shelfHead = (
        key: "working" | "snoozed" | "settled",
        label: string,
        rows: ShelfRow[],
        folded: boolean,
        note = ""
      ) => {
        const drawn = rows.filter((r) => r.drawn).length;
        const hidden = rows.length - drawn;
        const holdsActive = rows.some((r) => isActiveRow(r.item));
        const pinned = key === "working" ? pinnedRows.filter((i) => i.isWorkingNow).length : 0;
        const count = pinned > 0 ? `${rows.length + pinned} · ${t("sidebar.pinnedAbove", { n: pinned })}` : rows.length;
        const show = () => {
          if (key === "working") this._workingAll = true;
          if (folded) this.toggleSection(key);
          else this._scope?.notify();
        };
        const trailing =
          drawn === 1 && hidden > 0
            ? zedBtn(c, {
                id: `sb-more-${key}`,
                label: t("sidebar.showMore", { n: hidden }),
                variant: "ghost",
                size: "xs",
                flush: true,
                // The head under it has the usual hover fill.
                hoverBg: c.borderStrong,
                onClick: show,
                // Out of the head's inset to the edge; the label keeps the inset.
              }).mr(-UI.inset)
            : note
              ? zedKbd(c, note)
              : undefined;
        return this.sectionHead(c, key, {
          label,
          count,
          expanded: drawn > 0,
          trailing,
          bg: c.chrome,
          holdsActive: holdsActive && drawn === 0,
          onToggle: () => {
            this._foldedOver = holdsActive && drawn > 0 ? activeTabId : null;
            if (drawn === 0) show();
            // A shut shelf that shows the open thread's row has only that row left to fold.
            else if (folded) this._scope?.notify();
            else this.toggleSection(key);
          },
        });
      };
      if (q.length === 0) {
        if (!s.boringSidebarEnabled && workingRows.length > 0) {
          const colWork = secCollapsed("working");
          const firstSince = workingRows.find((r) => r.workingSince)?.workingSince || null;
          // Open, the shelf's first row says the same.
          const workTelemetry = colWork && firstSince ? workingLabel(firstSince, now) : "";
          const { rows, contentH } = layoutShelf(workingRows, () => !colWork);
          bottomShelves.push({
            key: "working",
            hdrH: SHELF_GAP + UI.sectionHeadH,
            head: shelfHead("working", t("shelf.titleWorking"), rows, colWork, workTelemetry),
            folded: colWork,
            collapsed: contentH === 0,
            rows,
            extras: [],
            contentH,
            allocH: 0,
            needsScroll: false,
          });
        }

        if (snoozedRows.length > 0) {
          const colSnz = secCollapsed("snoozed");
          const nextWake = snoozedRows[0]?.snoozedUntil ? formatWakeIn(snoozedRows[0].snoozedUntil - now) : "";
          const { rows, contentH } = layoutShelf(snoozedRows, () => !colSnz);
          bottomShelves.push({
            key: "snoozed",
            hdrH: SHELF_GAP + UI.sectionHeadH,
            head: shelfHead("snoozed", t("shelf.titleSnoozed"), rows, colSnz, nextWake),
            folded: colSnz,
            collapsed: contentH === 0,
            rows,
            extras: [],
            contentH,
            allocH: 0,
            needsScroll: false,
          });
        }

        if (settledRows.length > 0) {
          const colSet = secCollapsed("settled");
          const shownIds = new Set(colSet ? [] : shownSettled.map((i) => i.tabId));
          const extras: BottomShelf["extras"] = [];
          const settledLayout = layoutShelf(settledRows, (item) => shownIds.has(item.tabId));
          const rows = settledLayout.rows;
          let contentH = settledLayout.contentH;
          if (!colSet && hasMoreSettled) {
            const moreLabel = t("sidebar.showMore", { n: Math.min(25, rows.filter((r) => !r.drawn).length) });
            const onMore = () => {
              if (settledLimit + 5 >= settledRows.length) {
                setUi({ expandedOlderSettled: true });
              } else {
                setUi({ settledVisibleCount: settledLimit + 5 });
              }
            };
            extras.push({
              key: "more",
              y: contentH,
              h: UI.listRowH,
              node: zedMenuRow(c, {
                id: "sb-show-more-settled",
                role: "button",
                icon: "chevron-down",
                label: moreLabel,
                onClick: onMore,
              }),
            });
            contentH += UI.listRowH;
          }
          if (!colSet && expandedSettled && settledRows.length > 10) {
            const onLess = () => setUi({ expandedOlderSettled: false, settledVisibleCount: 10 });
            extras.push({
              key: "less",
              y: contentH,
              h: UI.listRowH,
              node: zedMenuRow(c, {
                id: "sb-collapse-settled",
                role: "button",
                icon: "chevron-up",
                label: t("sidebar.showLess"),
                onClick: onLess,
              }),
            });
            contentH += UI.listRowH;
          }
          bottomShelves.push({
            key: "settled",
            hdrH: SHELF_GAP + UI.sectionHeadH,
            head: shelfHead("settled", t("shelf.titleSettled"), rows, colSet),
            folded: colSet,
            collapsed: contentH === 0,
            rows,
            extras,
            contentH,
            allocH: 0,
            needsScroll: false,
          });
        }
      }

      const lastShelf = bottomShelves.at(-1);
      if (lastShelf && !lastShelf.collapsed) lastShelf.contentH += SHELF_END_PAD;

      topRowEntries.sort((a, b) => a.tabId.localeCompare(b.tabId));

      const topContentH = topCursorY;
      const sideOut = getSideAnim() !== "open";
      const effViewH = this.viewH > 0 ? this.viewH : 720;
      const viewHChanged = this._prevViewH > 0 && this._prevViewH !== effViewH;
      this._prevViewH = effViewH;
      const chromeH = UI.barH + (resultMessage ? UI.dlgFootH : 0) + UI.statusH;
      const availH = Math.max(0, effViewH - chromeH);
      const botPadTop = bottomShelves.length > 0 ? 2 : 0;
      const headersTotalH = bottomShelves.reduce((acc, sh) => acc + sh.hdrH, 0);
      const fixedHeadersH = botPadTop + headersTotalH;
      const spareH = Math.max(0, availH - topContentH);
      // The list holds the threads to act on; the shelves share the rest.
      const rawTopMinH = Math.min(topContentH, Math.max(rowH * 3, Math.floor(availH * 0.55)));
      const topMinH = Math.min(rawTopMinH, Math.max(0, availH - fixedHeadersH));

      let botMaxTotal = fixedHeadersH;
      const activeDockRatio = this._dragPreviewRatio ?? this._userDockRatio;
      if (bottomShelves.length > 0) {
        if (activeDockRatio !== null) {
          const dragTopMinH = Math.min(topContentH, 120);
          botMaxTotal = Math.min(availH - dragTopMinH, Math.max(fixedHeadersH, Math.floor(availH * activeDockRatio)));
        } else {
          botMaxTotal = Math.min(availH - topMinH, Math.max(Math.floor(availH * 0.6), spareH));
        }
      }
      const freeBodyBudget = Math.max(0, botMaxTotal - fixedHeadersH);
      let pendingShelves = bottomShelves.filter((sh) => !sh.collapsed && sh.contentH > 0);
      let remainingBudget = freeBodyBudget;
      while (pendingShelves.length > 0 && remainingBudget > 0) {
        const share = Math.floor(remainingBudget / pendingShelves.length);
        const fitting = pendingShelves.filter((sh) => sh.contentH <= share);
        if (fitting.length === 0) {
          let used = 0;
          pendingShelves.forEach((sh) => {
            sh.allocH = share;
            used += sh.allocH;
          });
          let left = remainingBudget - used;
          for (let i = 0; i < pendingShelves.length && left > 0; i++) {
            pendingShelves[i].allocH += 1;
            left -= 1;
          }
          for (const sh of pendingShelves) {
            sh.allocH = Math.min(sh.contentH, sh.allocH);
            sh.needsScroll = sh.contentH > sh.allocH;
          }
          remainingBudget = 0;
          break;
        }
        for (const sh of fitting) {
          sh.allocH = sh.contentH;
          sh.needsScroll = false;
          remainingBudget -= sh.contentH;
        }
        const fitSet = new Set(fitting);
        pendingShelves = pendingShelves.filter((sh) => !fitSet.has(sh));
      }
      // In a short window the inbox comes first: the Working shelf shows one row until its head is clicked.
      const working = bottomShelves.find((sh) => sh.key === "working" && !sh.folded);
      const inboxNeedH = Math.min(topContentH, rowH * INBOX_NEED_ROWS);
      const isShort =
        activeDockRatio === null &&
        working !== undefined &&
        workingRows.length > 1 &&
        availH - fixedHeadersH - bottomShelves.reduce((acc, sh) => acc + sh.allocH, 0) < inboxNeedH;
      if (!isShort && activeDockRatio === null) this._workingAll = false;
      // Pinned cards that scroll away leave a row over the list, which takes the shelf's last one.
      const listH =
        availH - fixedHeadersH - bottomShelves.reduce((acc, sh) => acc + (sh === working ? 0 : sh.allocH), 0);
      const wanted =
        !isShort || this._workingAll ? Infinity : pinnedRows.length > 0 && listH - shelfRowH < inboxNeedH ? 0 : 1;
      const capHeld = this._workingLimit !== null && this._hoveredLists.size > 0 && !this._workingAll;
      const capChanged = this._workingLimit !== null && !capHeld && wanted !== this._workingLimit;
      if (!capHeld) this._workingLimit = wanted;
      this._capPending = wanted !== this._workingLimit;
      if (this._workingLimit !== Infinity && working && activeDockRatio === null && workingRows.length > 1) {
        const kept = this._workingLimit === 0 ? null : (workingRows.find(isActiveRow) ?? workingRows[0]);
        const capped = layoutShelf(workingRows, (item) => item === kept);
        if (kept && working === lastShelf) capped.contentH += SHELF_END_PAD;
        Object.assign(working, capped, {
          collapsed: capped.contentH === 0,
          allocH: capped.contentH,
          needsScroll: false,
        });
        working.head = shelfHead("working", t("shelf.titleWorking"), working.rows, false);
      }
      for (const sh of bottomShelves) {
        for (const r of sh.rows) listThread(r.item.tabId, r.drawn);
      }
      publishThreadOrder(threadOrder);

      const botBoxH = fixedHeadersH + bottomShelves.reduce((acc, sh) => acc + sh.allocH, 0);
      const hasExpandedShelf = bottomShelves.some((sh) => !sh.folded && sh.contentH > 0);

      const topViewportH = Math.max(0, availH - botBoxH);
      const topRows = [...topRowEntries, ...topFlow, ...topGroups.flatMap((g) => g.entries)];
      this._scrolling = {};
      if (topContentH > topViewportH) {
        this._scrolling.top = {
          contentH: topContentH,
          viewH: topViewportH,
          rows: topHdrEntries.length + topRows.length,
        };
      }
      for (const sh of bottomShelves) {
        if (sh.collapsed || !sh.needsScroll) continue;
        const rows = sh.rows.filter((r) => r.drawn).length + sh.extras.length;
        this._scrolling[sh.key] = { contentH: sh.contentH, viewH: sh.allocH, rows };
      }

      // Another thread or mode brings the open thread's row into view, once it has one.
      const activeTopRow = q || !activeTabId ? null : topRows.find((r) => r.tabId === activeTabId);
      const activeShelf = bottomShelves.find((sh) => sh.rows.some((r) => r.drawn && isActiveRow(r.item)));
      const activeShelfRow = activeShelf?.rows.find((r) => isActiveRow(r.item));
      const revealSig = `${activeTabId}|${s.boringSidebarEnabled ? 1 : 0}`;
      const opened = revealSig !== this._revealSig;
      const pinnedIds = new Set(q || s.boringSidebarEnabled ? [] : pinnedRows.map((i) => i.tabId));
      const pinnedCards = topRows.filter((r) => r.tabId !== null && pinnedIds.has(r.tabId));
      this._pinnedEnd = topContentH > topViewportH ? Math.max(0, ...pinnedCards.map((r) => r.y + r.h)) : 0;
      if (this.viewH > 0 && activeTopRow) {
        // Rows that arrive, grow or lose room must not push the open thread out of view. What the
        // user scrolled away stays away, and nothing scrolls under the pointer.
        // The last frame's row, so the last layout's offset.
        const at = Number(this.topScroll?.offset?.()?.y) || 0;
        const last = this._openRow;
        const wasShown = last !== null && last.y >= at && last.y + last.h <= at + last.viewH;
        const due = opened || ((this._revealOwed || wasShown) && this._hoveredLists.size === 0);
        if (due && topContentH > topViewportH) {
          const waiting = new Set(
            [...attnRows, ...pinnedRows, ...activeRows].filter((i) => activeUrgency(i) > 0).map((i) => i.tabId)
          );
          this._revealOwed = !this.revealRow(
            "top",
            activeTopRow,
            [...topHdrEntries, ...topRows],
            topRows.filter((r) => r.tabId !== null && waiting.has(r.tabId)),
            topViewportH
          );
        } else if (due) this._revealOwed = false;
        this._openHeld = wasShown && !due;
        // Until the pointer leaves, the row counts as shown where it was.
        if (due || !wasShown) this._openRow = { y: activeTopRow.y, h: activeTopRow.h, viewH: topViewportH };
      } else if (opened && this.viewH > 0 && activeShelf?.needsScroll && activeShelfRow) {
        const drawn = activeShelf.rows.filter((r) => r.drawn);
        this.revealRow(activeShelf.key, activeShelfRow, drawn, [], activeShelf.allocH);
      }
      if (this.viewH > 0 && (activeTopRow || activeShelfRow)) this._revealSig = revealSig;
      if (!activeTopRow) this._openRow = null;
      // Child 1 of a scrolling list while `revealRow` scrolls to it. It ends with the rows: past them
      // it would make the list longer.
      const revealMark = (container: string): Element | null => {
        const list = this._scrolling[container];
        if (!list || this._reveal?.container !== container) return null;
        const y = Math.min(this._reveal.y, list.contentH);
        return div()
          .id("sb-reveal-mark")
          .absolute()
          .left(0)
          .top(y)
          .w(1)
          .h(Math.min(this._reveal.h, list.contentH - y));
      };

      this._scrollEdgeState = this.readScrollEdges();
      this._pinnedAway = this.pinnedAwayAt(this.targetOffset("top"));
      if (!this._pinnedAway) this._pinnedRowHovered = false;
      // It has the columns of the cards below it: tile, title, status.
      const pinnedRow = this._pinnedAway
        ? zedInteractive(
            h_flex()
              .absolute()
              .top(0)
              .left(0)
              .right(0)
              .h(PINNED_ROW_H)
              .px(UI.inset)
              .gap(9)
              .items_center()
              .bg(c.chrome)
              .border_b(1)
              .border_color(c.borderStrong)
              .hover((sh) => sh.bg(c.hover))
              .tooltip(t("sidebar.pinnedRowTip"))
              .child(
                h_flex()
                  .w(22)
                  .flex_none()
                  .justify_center()
                  .child(svg(I(ACTION_ICON.pin)).size(UI.icon).text_color(c.dim))
              )
              .child(
                div()
                  .flex_1()
                  .text_size(UI.fsSub)
                  .text_color(c.muted)
                  .child(t("sidebar.pinnedRow", { n: pinnedCards.length }))
              )
              .child(svg(I("arrow-up")).size(UI.icon).flex_none().text_color(c.muted)),
            {
              id: "sb-pinned-row",
              role: "button",
              label: t("sidebar.pinnedRow", { n: pinnedCards.length }),
              stopProp: true,
              // The card under it is not the one pointed at.
              onHover: (hovered, c2) => {
                this._pinnedRowHovered = hovered;
                c2.notify();
              },
              onClick: (_ev, c2) => {
                this._revealOwed = false;
                this._openRow = null;
                this.scrollList("top", 1, Math.min(...pinnedCards.map((r) => r.y)), topViewportH, true);
                c2.notify();
              },
            }
          )
        : null;

      this._drawnAt = {};
      const inTopWindow = this.rowWindow("top", topContentH, topViewportH);

      // Shelf open/close transitions (M4 Calm Decel: 260ms open, 200ms close, 1:1 batch lockstep).
      let anyExpanding = false;
      let anyCollapsing = false;
      if (q.length === 0 && hasBottomShelves && bottomShelves.length > 0) {
        const nextCollapsedMap: Record<string, boolean> = {};
        const nextFoldedMap: Record<string, boolean> = {};
        for (const sh of bottomShelves) {
          nextCollapsedMap[sh.key] = sh.collapsed;
          nextFoldedMap[sh.key] = sh.folded;
          if (this._prevShelfCollapsed && Object.hasOwn(this._prevShelfCollapsed, sh.key)) {
            const wasCollapsed = this._prevShelfCollapsed[sh.key];
            if (wasCollapsed && !sh.collapsed && sh.allocH > 0) {
              anyExpanding = true;
              // Rows may have changed while it was shut: open toward the summed estimate until
              // the reopened body is measured.
              delete this._shelfBodyH[sh.key];
              const closing = this._closingShelves.get(sh.key);
              if (closing) {
                closing.cancel?.();
                this._closingShelves.delete(sh.key);
              }
            } else if (!wasCollapsed && sh.collapsed) {
              anyCollapsing = true;
              const prevSnap = this._prevShelfSnapshots[sh.key];
              if (!checking() && prevSnap && prevSnap.allocH > 0) {
                const prevClosing = this._closingShelves.get(sh.key);
                prevClosing?.cancel?.();
                const sKey = sh.key;
                const cancel =
                  this._scope?.after(
                    SIDEBAR_MOTION.shelfCloseMs + 50,
                    () => {
                      if (this._closed) return;
                      this._closingShelves.delete(sKey);
                      this._scope?.notify?.();
                    },
                    cx
                  ) ?? null;
                this._closingShelves.set(sh.key, {
                  rows: prevSnap.rows,
                  contentH: prevSnap.contentH,
                  allocH: prevSnap.allocH,
                  scrollY: prevSnap.scrollY,
                  cancel,
                });
              }
            }
          } else if (!sh.collapsed) {
            const closing = this._closingShelves.get(sh.key);
            if (closing) {
              closing.cancel?.();
              this._closingShelves.delete(sh.key);
            }
            // Folded around the open thread's row, the body only changes height.
            const wasFolded = this._prevShelfFolded[sh.key];
            if (wasFolded !== undefined && wasFolded !== sh.folded) {
              if (sh.folded) anyCollapsing = true;
              else anyExpanding = true;
              delete this._shelfBodyH[sh.key];
            }
          }
        }
        this._prevShelfCollapsed = nextCollapsedMap;
        this._prevShelfFolded = nextFoldedMap;
        const nextSnapshots: typeof this._prevShelfSnapshots = {};
        for (const sh of bottomShelves) {
          const curScrollY =
            !sh.collapsed && sh.needsScroll && typeof this.shelfScrolls?.[sh.key]?.offset === "function"
              ? Number(this.shelfScrolls[sh.key]?.offset?.()?.y) || 0
              : 0;
          nextSnapshots[sh.key] =
            !sh.collapsed && sh.allocH > 0
              ? { rows: sh.rows, contentH: sh.contentH, allocH: sh.allocH, scrollY: curScrollY }
              : { rows: [], contentH: 0, allocH: 0, scrollY: 0 };
        }
        this._prevShelfSnapshots = nextSnapshots;
        if (!hasExpandedShelf) this._sashHovered = false;
      } else {
        this.cancelClosingShelves();
        this._sashHovered = false;
        this._prevShelfCollapsed = null;
        this._prevShelfSnapshots = {};
      }

      // Row motion (Inbox mode only): diff this frame's row slots against the last frame's.
      const motionCtx = [
        projFilter || "",
        s.uxGroupAttention ? 1 : 0,
        s.sidebarWorkingShelfEnabled ? 1 : 0,
        topDensity,
        shelfDensity,
        flatMapSig(st.ui.collapsedSections),
        settledLimit,
        expandedSettled ? 1 : 0,
        getActiveLocale(),
      ].join("|");
      if (useFlowTop || checking() || this._modelParked) {
        this._motionPrev = null;
        this.clearMoves();
      } else {
        // Container geometry this frame, from the live scroll offsets.
        const canMeasure = typeof this.topScroll?.offset === "function";
        const liveScroll = (container: string): number => {
          if (!canMeasure) return 0;
          const handle = container === "top" ? this.topScroll : this.shelfScrolls[container.slice("shelf:".length)];
          return Number(handle?.offset().y) || 0;
        };
        const topAreaTop = UI.barH;
        const topAreaBottom = topAreaTop + Math.max(0, availH - botBoxH);
        const geom = new Map<string, MotionGeom>();
        const topScrolls = topCursorY > topAreaBottom - topAreaTop;
        const topScrollY = this.listOffset("top");
        geom.set("top", {
          origin: topAreaTop - topScrollY,
          lo: topAreaTop,
          hi: topAreaBottom,
          hdr: topAreaTop,
          measured: canMeasure || !topScrolls,
          scrollY: topScrollY,
          scrolls: topScrolls,
        });
        let shelfY = topAreaBottom + botPadTop;
        for (const sh of bottomShelves) {
          const bodyTop = shelfY + sh.hdrH;
          const scrollY = this.listOffset(sh.key);
          geom.set(`shelf:${sh.key}`, {
            origin: bodyTop - scrollY,
            lo: bodyTop,
            hi: bodyTop + sh.allocH,
            hdr: shelfY,
            measured: canMeasure || !sh.needsScroll,
            scrollY,
            scrolls: sh.needsScroll,
          });
          shelfY = bodyTop + sh.allocH;
        }
        const slots = new Map<string, SidebarRowSlot>();
        const slotItems = new Map<string, ResolvedSession>();
        const addSlot = (
          item: ResolvedSession,
          container: string,
          sec: string,
          y: number,
          h: number,
          hidden: boolean
        ) => {
          const slot: SidebarRowSlot = { container, sec, y, h, hidden, absY: 0, status: item.effectiveActivity };
          slots.set(item.tabId, { ...slot, ...this.motionPlace(slot, geom.get(container)!) });
          slotItems.set(item.tabId, item);
        };
        for (const r of topRowEntries) addSlot(r.item, "top", r.sec, r.y, r.h, false);
        for (const r of topHiddenRows) {
          if (!slots.has(r.item.tabId)) addSlot(r.item, "top", "attn", r.y, r.h, true);
        }
        for (const sh of bottomShelves) {
          const bodyShown = !sh.collapsed && sh.allocH > 0;
          for (const r of sh.rows) addSlot(r.item, `shelf:${sh.key}`, sh.key, r.y, r.h, !(bodyShown && r.drawn));
        }

        const ctxSame = motionCtx === this._motionCtx;
        if (!ctxSame) this.clearMoves();
        // Last frame's rows, placed where they were on screen just before this layout: in last
        // frame's viewport, moved by any native scrolling since (scrolling repaints without a
        // render). An empty last frame is a baseline only after rows were seen once (not at startup).
        let prevSlots: Map<string, SidebarRowSlot> | null = null;
        if (ctxSame && this._motionPrev && (this._motionPrev.size > 0 || this._motionSeeded)) {
          prevSlots = new Map();
          for (const [tabId, slot] of this._motionPrev) {
            const old = this._motionGeom.get(slot.container) ?? geom.get(slot.container);
            if (!old) {
              prevSlots.set(tabId, { ...slot, offscreen: true });
              continue;
            }
            const scrollY = old.scrolls && old.measured ? liveScroll(slot.container) : old.scrollY;
            prevSlots.set(tabId, { ...slot, ...this.motionPlace(slot, { ...old, origin: old.lo - scrollY }) });
          }
        }
        for (const plan of planSidebarMotion(prevSlots, slots, userMoves, now)) {
          // A thread may be marked seen and switch sections during flight.
          // Follow the new endpoint without restarting the clock for that same list.
          const current = this._moves.get(plan.tabId);
          if (
            current?.kind === "glide" &&
            current.step < 3 &&
            plan.to &&
            plan.to.container === current.to?.container &&
            plan.to.hidden === current.to.hidden
          )
            continue;
          this.armMove(plan, this._motionItems.get(plan.tabId) ?? null, slotItems.get(plan.tabId) ?? null, cx);
        }
        // Moves follow this frame's layout. A move whose row went somewhere else since it was
        // planned (or an exit whose row came back) is dropped rather than finished in the wrong
        // place, and so is a flight whose destination can no longer be measured.
        for (const [tabId, move] of [...this._moves]) {
          const latest = slots.get(tabId);
          if (move.kind === "exit") {
            if (latest) this.cancelMove(tabId);
          } else if (!latest || latest.container !== move.to?.container || latest.hidden !== move.to?.hidden) {
            this.cancelMove(tabId);
          } else if (move.kind === "glide" && move.step < 3 && latest.unmeasured) {
            this.cancelMove(tabId);
          } else {
            move.to = latest;
            move.toItem = slotItems.get(tabId) ?? move.toItem;
            if (move.kind === "glide" && move.step === 1 && move.landAt === null) this.scheduleMove(move, cx);
          }
        }
        if (slots.size > 0) this._motionSeeded = true;
        this._motionPrev = slots;
        this._motionItems = slotItems;
        this._motionGeom = geom;
      }
      this._motionCtx = motionCtx;
      const moveIn = (tabId: string, container: string): SidebarMove | null => {
        const move = this._moves.get(tabId);
        return move?.to?.container === container ? move : null;
      };
      // Determine synchronized M4 batch duration across all bottom shelves (1:1 lockstep with top flex_1).
      let batchHMs = 0;
      if (checking() || this._sashDragging || viewHChanged) {
        batchHMs = 0;
        this._shelfBatchUntil = 0;
        this._sashResetAnim = false;
      } else if (anyExpanding || this._sashResetAnim) {
        batchHMs = SIDEBAR_MOTION.shelfOpenMs;
        this._shelfBatchMs = batchHMs;
        this._shelfBatchUntil = now + SIDEBAR_MOTION.shelfOpenMs + 40;
        this._sashResetAnim = false;
      } else if (anyCollapsing || capChanged) {
        batchHMs = SIDEBAR_MOTION.shelfCloseMs;
        this._shelfBatchMs = batchHMs;
        this._shelfBatchUntil = now + SIDEBAR_MOTION.shelfCloseMs + 40;
      } else if (now < this._shelfBatchUntil) {
        batchHMs = this._shelfBatchMs;
      } else if (this._moves.size > 0) {
        batchHMs = SIDEBAR_MOTION.shelfResizeMs;
      }
      const shelfResize = {
        duration: batchHMs,
        easing: "ease-out" as const,
      };
      const shadowMs = checking() ? 0 : SIDEBAR_MOTION.shelfShadowMs;

      const rowView = { c, s, activeTabId, now, spring: !useFlowTop && !this._modelParked };
      // Lists flow in layout order (see `flowSlot`); `y` orders their headers, rows and extras.
      const flowList = (slots: Array<{ y: number; node: Element }>) =>
        v_flex()
          .w_full()
          .flex_none()
          .gap(0)
          .children(slots.sort((a, b) => a.y - b.y).map((slot) => slot.node));
      // In By Project mode the shelves keep the static layout: no springs, no motion.
      const buildShelfBody = (sh: BottomShelf) => {
        const inWindow = this.rowWindow(sh.key, sh.contentH, sh.allocH);
        return flowList([
          ...sh.rows
            .filter((r) => r.drawn)
            .map((r) => ({
              y: r.y,
              node: this.motionRowWrap(
                `sb-spos-${sh.key}-${r.item.tabId}`,
                `shelf:${sh.key}:${r.item.tabId}`,
                r.y,
                r.h,
                r.item,
                sh.key,
                moveIn(r.item.tabId, `shelf:${sh.key}`),
                rowView,
                inWindow
              ),
            })),
          ...sh.extras.map((x) => ({
            y: x.y,
            node: this.flowSlot(`sb-sx-${sh.key}-${x.key}`, `shelf:${sh.key}:x:${x.key}`, x.y, x.h, rowView, x.node),
          })),
        ]);
      };

      const buildClosingShelfBody = (
        shKey: string,
        snap: { rows: ShelfRow[]; contentH: number; allocH: number; scrollY: number }
      ) =>
        div()
          .relative()
          .w_full()
          .flex_none()
          .h(Math.max(snap.contentH, 1))
          .child(
            v_flex()
              .absolute()
              .left(0)
              .right(0)
              .top(-(snap.scrollY || 0))
              .children(
                snap.rows
                  .filter((r) => r.drawn)
                  .map((r) => {
                    const wrapId = `sb-closing-wrap-${shKey}-${r.item.tabId}`;
                    if (r.y + r.h <= snap.scrollY || r.y >= snap.scrollY + snap.allocH) {
                      return this.rowSpacer(wrapId, r.item.tabId, r.h);
                    }
                    return div()
                      .id(wrapId)
                      .w_full()
                      .flex_none()
                      .h(r.h)
                      .overflow_hidden()
                      .child(this.rowNodeFor(c, r.item, shKey, s, activeTabId, now, true, "sb-closing-"));
                  })
              )
          );

      if (!q && !resolvedFilterKey && !projectList.length && !allSpaces.length && !hasBottomShelves && !topContentH) {
        emptyNode = zedEmpty(c, {
          id: "sb-start",
          title: t("sidebar.getStarted"),
          hint: t("sidebar.startHint"),
          action: v_flex()
            .gap(6)
            .items_center()
            .child(
              zedBtn(c, {
                id: "sb-start-project",
                label: t("sidebar.addProject"),
                icon: "folder-plus",
                variant: "primary",
                onClick: () => openNewProjectDialog({}),
              })
            )
            .child(
              zedBtn(c, {
                id: "sb-start-scratch",
                label: t("sidebar.startScratch"),
                variant: "ghost",
                onClick: () => openNewThreadDialog({ isScratch: true }),
              })
            ),
        });
      }
      const drawFlow = (e: FlowEntry) =>
        e.tabId !== null && !inTopWindow(e.y, e.h) ? this.rowSpacer(`sb-gap-${e.tabId}`, e.tabId, e.h) : e.build();
      const buildTopNodes = (): Element[] => {
        if (emptyNode) return [emptyNode];
        // Direct children let scroll_to_item reveal the active result. Do not let
        // flexbox squeeze an overflowing result list into the visible viewport.
        if (q) return topFlow.map((e) => drawFlow(e).flex_none());
        // Only the scroll viewport clips this list. Its content height already excludes a
        // departing row while the last follower is still drawn below the new bottom edge.
        const list = useFlowTop
          ? v_flex()
              .w_full()
              .flex_none()
              .gap(0)
              .children(topFlow.map(drawFlow))
              .children(
                topGroups.map((g) =>
                  v_flex().id(`pg-grp-${g.key}`).w_full().flex_none().mt(g.gap).gap(0).children(g.entries.map(drawFlow))
                )
              )
          : flowList([
              ...topHdrEntries.map((hItem) => ({
                y: hItem.y,
                node: this.flowSlot(
                  `sb-hdr-${hItem.key}`,
                  `top:hdr:${hItem.key}`,
                  hItem.y,
                  hItem.h,
                  rowView,
                  hItem.node
                ),
              })),
              ...topRowEntries.map((r) => ({
                y: r.y,
                node: this.motionRowWrap(
                  `sb-pos-${r.tabId}`,
                  `top:${r.tabId}`,
                  r.y,
                  r.h,
                  r.item,
                  r.sec,
                  moveIn(r.tabId, "top"),
                  rowView,
                  inTopWindow
                ),
              })),
            ]);
        const mark = revealMark("top");
        return mark ? [list, mark] : [list];
      };

      const focusActiveTerminal = () => {
        const curTabId = curFocused?.tab || allSpaces.flatMap((x) => x.tabs || []).find((tb) => tb.active)?.id || null;
        if (curTabId) focusThreadContent(curTabId);
      };
      const clearSearch = (c2: Context) => {
        this.searchQuery = "";
        this.search.set_value("");
        if (st.ui.searchQuery) setUi({ searchQuery: "" });
        this.syncModel();
        c2.notify();
      };

      // Rows never change height under the pointer; the change waits until it leaves.
      const holdRowHeights = (list: string) => (hovered: boolean, c2: Context) => {
        if (hovered) this._hoveredLists.add(list);
        else this._hoveredLists.delete(list);
        if (this._hoveredLists.size > 0) return;
        if (this._capPending || this._openHeld || this.titleLinesAt(this.viewW) !== this._titleLines) c2.notify();
      };

      const onRootKey = (ev: any, c2: any) => {
        const nk = normalizeKey(ev);
        if (nk.key === "escape" && nk.unmodified) {
          c2?.stop_propagation?.();
          if (closeActivePopup("escape")) {
            if (q.length > 0) this.search?.focus?.();
            c2?.notify?.();
            return;
          }
          if (q.length > 0) {
            clearSearch(c2);
            return;
          }
          focusActiveTerminal();
        }
      };
      const shelvesShown = q.length === 0 && hasBottomShelves && bottomShelves.length > 0;
      const tree = zedInteractive(
        div()
          .size_full()
          .bg(c.chrome)
          .overflow_hidden()
          .on_size_change((sz, c2) => {
            if (!sz || sz.height <= 0) return;
            const zoom = hostZoom();
            const nextH = Math.round(sz.height / zoom);
            const nextW = sz.width > 0 ? Math.round(sz.width / zoom) : this.viewW || 0;
            const prevSideW = Number(shared("keep.sideW") || 0);
            if (nextW > 0 && (prevSideW === 0 || Math.abs(nextW - prevSideW) >= 16)) {
              setShared("keep.sideW", nextW);
            }
            if (
              // Every pixel counts: the lists scroll and mark hidden rows by this height.
              nextH !== this.viewH ||
              Math.abs(nextW - (this.viewW || 0)) >= 8 ||
              this.titleLinesAt(nextW) !== this.titleLinesAt(this.viewW) ||
              this.cardTierAt(nextW) !== this._cardTier
            ) {
              this.viewH = nextH;
              this.viewW = nextW;
              c2?.notify?.();
            }
          }),
        {
          id: "keep-sidebar-root",
          role: "region",
          label: t("sidebar.regionLabel"),
          focusHandle: this.handle,
          cx,
          cursorPointer: false,
          onWindowMouseMove: (ev, c2) => {
            const drag = this._sashDrag;
            if (!drag) {
              // Dragging a scrollbar sends no wheel events.
              if (ev.pressed_button === "left" && this.scrolledPastFrame()) c2.notify();
              return;
            }
            if (ev.pressed_button !== "left") {
              if (this._dragPreviewRatio !== null) this._userDockRatio = this._dragPreviewRatio;
              this._dragPreviewRatio = null;
              this._sashDrag = null;
              this._sashDragging = false;
              c2.notify();
              return;
            }
            if (typeof ev?.position?.y !== "number") return;
            const zoom = hostZoom();
            const curY = ev.position.y / zoom;
            const dy = drag.startY - curY;
            const avail = Math.max(1, drag.avail);
            const nextBotH = Math.max(drag.minH, Math.min(drag.maxH, Math.round(drag.startBotH + dy)));
            const minRatio = drag.minH / avail;
            const maxRatio = Math.max(minRatio, drag.maxH / avail);
            const nextRatio = Math.max(minRatio, Math.min(maxRatio, nextBotH / avail));
            if (this._dragPreviewRatio === null || Math.abs(nextRatio - this._dragPreviewRatio) >= 0.004) {
              this._dragPreviewRatio = nextRatio;
              c2.notify();
            }
          },
          onWindowMouseUp: (_ev, c2) => {
            if (!this._sashDrag && !this._sashDragging) {
              if (this.scrolledPastFrame()) c2.notify();
              return;
            }
            if (this._dragPreviewRatio !== null) this._userDockRatio = this._dragPreviewRatio;
            this._dragPreviewRatio = null;
            this._sashDrag = null;
            this._sashDragging = false;
            c2.notify();
          },
          onKeyDown: onRootKey,
        }
      ).child(
        v_flex()
          .id("side-body-anim")
          .size_full()
          .min_h(0)
          .overflow_hidden()
          .relative()
          .left(sideOut ? -18 : 0)
          .opacity(sideOut ? 0 : 1)
          .spring("left", { response: 200, damping: 0.92 })
          .transition("opacity", { duration: 140, easing: "ease-out" })
          .bg(c.chrome)
          // Variation C Header: [flex-1 Search] + [list-filter] [folder-plus] [square-pen]
          .child(
            h_flex()
              .flex_none()
              .h(UI.barH)
              .bg(c.chrome)
              .items_center()
              .child(
                zedSearchBar(c, {
                  id: "sb-search-wrap",
                  onChrome: true,
                  // The text starts where the cards' titles do.
                  px: UI.inset * 2 - 3,
                  input: this.search,
                  cx,
                  flex: true,
                  onClear: (c2) => {
                    clearSearch(c2);
                    focusActiveTerminal();
                  },
                  onKeyDown: (ev, c2) => {
                    const nk = normalizeKey(ev);
                    if (nk.unmodified && searchMatches.length) {
                      const direction =
                        nk.key === "down" || nk.key === "arrowdown"
                          ? 1
                          : nk.key === "up" || nk.key === "arrowup"
                            ? -1
                            : 0;
                      if (direction) {
                        c2.stop_propagation();
                        const next = (searchIndex + direction + searchMatches.length) % searchMatches.length;
                        this.searchCursor = this.searchTarget = searchMatches[next].tabId;
                        const index = topFlow.findIndex((e) => e.tabId !== null) + next;
                        this.scrollList("top", index, topFlow[index].y, topFlow[index].h);
                        c2.notify();
                        return;
                      }
                    }
                    if (nk.key === "escape" && nk.unmodified) {
                      c2.stop_propagation();
                      if (closeActivePopup("escape")) {
                        if (q.length > 0) this.search?.focus?.();
                        c2.notify();
                        return;
                      }
                      if (q.length > 0) {
                        clearSearch(c2);
                      } else {
                        focusActiveTerminal();
                      }
                    }
                  },
                }).h_full()
              )
              .when(projectsMap.size > 0, (el) => {
                const filterTip = projFilter
                  ? t("sidebar.filterByProjectActive", { name: filterName })
                  : t("sidebar.filterByProject");
                const onFilterClick = (_ev: any, cx: any) => {
                  cx?.stop_propagation?.();
                  toggleAnchoredPopup({
                    triggerId: "sb-filter-proj",
                    pressState: this._filterPress,
                    mod: "keep-project-filter",
                    width: UI.popupFilterW,
                    align: "left",
                    props: { projects: projectList },
                  });
                  this._filterPress = null;
                };
                return el.child(
                  zedInteractive(
                    div()
                      .relative()
                      .w(UI.icon + UI.inset * 2)
                      .h_full()
                      .flex_none()
                      .bg(projFilter || activePopupTrigger === "sb-filter-proj" ? c.hover : "#00000000")
                      .flex()
                      .items_center()
                      .justify_center()
                      .when(activePopupTrigger !== "sb-filter-proj", (e2) => e2.tooltip(filterTip))
                      .hover((sh) => sh.bg(c.hover))
                      .child(
                        projFilter
                          ? renderProjectIcon(filterName, {
                              isScratch: projFilter === SCRATCH_PROJECT_KEY || Boolean(filterProject?.isScratch),
                              size: 16,
                              c,
                              showFavicons: s.showRepoFavicons !== false,
                              color: filterProject?.color,
                              faviconPath: filterProject?.faviconPath,
                              faviconMachine: filterProject?.faviconMachine,
                              icon: filterProject?.icon,
                              seed: filterProject?.repoIdentity || filterProject?.key || filterName,
                            })
                          : svg(I("list-filter")).size(UI.icon).text_color(c.muted)
                      )
                      .when(Boolean(projFilter), (dotEl) =>
                        dotEl.child(div().absolute().right(8).bottom(12).w(6).h(6).rounded_full().bg(c.accent))
                      ),
                    {
                      id: "sb-filter-proj",
                      role: "button",
                      label: filterTip,
                      selected: Boolean(projFilter),
                      stopProp: true,
                      onMouseDownLeft: (ev) => {
                        this._filterPress = capturePopupTriggerPress("sb-filter-proj", ev);
                      },
                      onClick: onFilterClick,
                    }
                  )
                );
              })
              .child(
                zedIconBtn(c, {
                  id: "sb-add-proj",
                  flush: true,
                  icon: "folder-plus",
                  tip: shortcut("mod.open:keep-new-project")
                    ? `${t("sidebar.addProject")} (${shortcut("mod.open:keep-new-project")})`
                    : t("sidebar.addProject"),
                  quiet,
                  onClick: () => openNewProjectDialog({}),
                })
              )
              .child(
                zedIconBtn(c, {
                  id: "sb-new-thread",
                  flush: true,
                  icon: ACTION_ICON.newThread,
                  tip: (() => {
                    const ntKey = shortcut("mod.open:keep-new-thread");
                    return ntKey ? `${t("sidebar.newThread")} (${ntKey})` : t("sidebar.newThread");
                  })(),
                  quiet,
                  onClick: () => openNewThreadDialog({}),
                })
              )
          )
          .child(
            zedInteractive(div().relative().w_full().flex_1().min_h(0).overflow_hidden(), {
              id: "sb-top-region",
              role: "region",
              label: t("sidebar.regionLabel"),
              cursorPointer: false,
              onHover: holdRowHeights("top"),
            })
              .child(
                zedScrollRegion(
                  // `overflow_hidden` before `overflow_y_scroll` would make the host ignore `scroll_to_item`.
                  v_flex().size_full().overflow_y_scroll().p(0).gap(0).children(buildTopNodes()),
                  "sb-top-scroll",
                  this.topScroll,
                  {
                    trackScroll: Boolean(this.topScroll),
                    onScrollWheel: (ev, c2) => this.onListWheel(ev, c2),
                  }
                )
              )
              .when(topContentH > topViewportH, (el) => el.child(zedScrollThumb("sb-top-scroll")))
              .child(
                this.scrollEdge(
                  c,
                  "sb-top-edge-top",
                  "top",
                  Boolean(this._scrollEdgeState.top?.top) && !pinnedRow,
                  shadowMs
                )
              )
              .when(pinnedRow !== null, (el) => el.child(pinnedRow!))
              .child(
                this.scrollEdge(
                  c,
                  "sb-top-edge-bottom",
                  "bottom",
                  // The shelves' own top line takes over where there are shelves.
                  Boolean(this._scrollEdgeState.top?.bottom) && !shelvesShown,
                  shadowMs
                )
              )
          )
          .when(shelvesShown, (el) => {
            const sashMinH = fixedHeadersH;
            const sashMaxH = Math.max(fixedHeadersH, availH - Math.min(topContentH, 120));
            const curRatio = activeDockRatio ?? botBoxH / Math.max(1, availH);
            const dragPct = Math.round(Math.max(0, Math.min(100, curRatio * 100)));
            return el.child(
              zedInteractive(
                v_flex()
                  .relative()
                  .flex_none()
                  .w_full()
                  .bg(c.chrome)
                  .border_t(1)
                  .border_color(this._scrollEdgeState.top?.bottom ? c.borderStrong : c.border)
                  .pt(1)
                  .gap(0),
                {
                  id: "sb-bottom-shelves",
                  role: "region",
                  label: t("sidebar.regionLabel"),
                  cursorPointer: false,
                  onHover: holdRowHeights("shelves"),
                }
              )
                .children(
                  bottomShelves.map((sh) => {
                    const isOpen = !sh.collapsed && sh.allocH > 0;
                    const closingSnap = !isOpen ? this._closingShelves.get(sh.key) || null : null;
                    const edge = this._scrollEdgeState[sh.key] || { top: false, bottom: false };
                    const fadeMs = checking()
                      ? 0
                      : isOpen
                        ? SIDEBAR_MOTION.shelfContentFadeInMs
                        : SIDEBAR_MOTION.shelfContentFadeOutMs;
                    return v_flex()
                      .id(`sb-shelf-${sh.key}`)
                      .flex_none()
                      .w_full()
                      .gap(0)
                      .child(div().flex_none().w_full().pt(SHELF_GAP).child(sh.head))
                      .child(
                        // Always-mounted container so GPUI animates both open (0 -> allocH) and close (allocH -> 0).
                        div()
                          .id(`sb-shelf-wrap-${sh.key}`)
                          .relative()
                          .flex_none()
                          .w_full()
                          .child(
                            zedScrollRegion(
                              v_flex()
                                .flex_none()
                                .w_full()
                                .h(
                                  !isOpen
                                    ? 0
                                    : sh.needsScroll
                                      ? sh.allocH
                                      : measuredHeight(this._shelfBodyH, sh.key, sh.allocH)
                                )
                                .transition("height", shelfResize)
                                .when(isOpen && sh.needsScroll, (scEl) => scEl.overflow_y_scroll())
                                .when(!isOpen || !sh.needsScroll, (scEl) => scEl.overflow_hidden())
                                .gap(0)
                                .child(
                                  measureHeight(
                                    div().id(`sb-shelf-content-${sh.key}`).w_full().flex_none(),
                                    this._shelfBodyH,
                                    sh.key,
                                    // A shut shelf holds its closing snapshot or nothing: not its rows.
                                    () => Boolean(this._closed) || !isOpen
                                  )
                                    .pb(isOpen && sh === lastShelf ? SHELF_END_PAD : 0)
                                    .opacity(isOpen ? 1 : 0)
                                    .transition("opacity", { duration: fadeMs, easing: "ease-out" })
                                    .child(
                                      isOpen
                                        ? buildShelfBody(sh)
                                        : closingSnap
                                          ? buildClosingShelfBody(sh.key, closingSnap)
                                          : div().id(`sb-shelf-empty-${sh.key}`).w_full().h(0)
                                    )
                                )
                                .children(
                                  isOpen && sh.needsScroll ? [revealMark(sh.key)].filter((m) => m !== null) : []
                                ),
                              `sb-shelf-body-${sh.key}`,
                              isOpen && sh.needsScroll ? this.shelfScrolls[sh.key] : null,
                              {
                                trackScroll: Boolean(isOpen && sh.needsScroll && this.shelfScrolls[sh.key]),
                                onScrollWheel: isOpen && sh.needsScroll ? (ev, c2) => this.onListWheel(ev, c2) : null,
                              }
                            )
                          )
                          .when(isOpen && sh.needsScroll, (el) => el.child(zedScrollThumb(`sb-shelf-body-${sh.key}`)))
                          .child(
                            div()
                              .id(`sb-shelf-ghosts-${sh.key}`)
                              .absolute()
                              .top(0)
                              .bottom(0)
                              .left(0)
                              .right(0)
                              .overflow_hidden()
                              .children(this.motionGhosts(c, s, activeTabId, now, { shelf: `shelf:${sh.key}` }))
                          )
                          .child(
                            this.scrollEdge(
                              c,
                              `sb-shelf-edge-top-${sh.key}`,
                              "top",
                              isOpen && sh.needsScroll && edge.top,
                              shadowMs
                            )
                          )
                          .child(
                            this.scrollEdge(
                              c,
                              `sb-shelf-edge-bottom-${sh.key}`,
                              "bottom",
                              isOpen && sh.needsScroll && edge.bottom,
                              shadowMs
                            )
                          )
                      );
                  })
                )
                // Mount Sash last so it paints and hit-tests above the first shelf header.
                .when(hasExpandedShelf, (dEl) =>
                  dEl.child(
                    zedInteractive(
                      div()
                        .absolute()
                        .left(0)
                        .right(0)
                        .top(-3)
                        .h(8)
                        .cursor_ns_resize()
                        .tooltip(t("sidebar.resizeDockTip"))
                        .child(
                          div()
                            .id("sb-dock-sash-bar")
                            .absolute()
                            .left(0)
                            .right(0)
                            .top(3)
                            .h(2)
                            .bg(c.accent)
                            .opacity(this._sashHovered || this._sashDragging ? 1 : 0)
                            .transition("opacity", { duration: checking() ? 0 : 100, easing: "ease-out" })
                        )
                        .when(this._sashDragging, (pEl) =>
                          pEl.child(
                            div()
                              .id("sb-dock-sash-pill")
                              .absolute()
                              .right(8)
                              .top(-14)
                              .px(5)
                              .py(1)
                              .rounded(2)
                              .bg(c.solid)
                              .text_size(UI.fsMeta)
                              .font_medium()
                              .text_color(c.solidFg)
                              .child(`${dragPct}%`)
                          )
                        ),
                      {
                        id: "sb-dock-sash",
                        role: "region",
                        label: t("sidebar.resizeDockTip"),
                        cursorPointer: false,
                        onHover: (hov, c2) => {
                          if (this._sashHovered !== hov) {
                            this._sashHovered = hov;
                            c2.notify();
                          }
                        },
                        onMouseDownLeft: (ev, c2) => {
                          c2.stop_propagation();
                          if (ev.click_count >= 2) {
                            this._sashDrag = null;
                            this._sashDragging = false;
                            this._dragPreviewRatio = null;
                            this._userDockRatio = null;
                            this._sashResetAnim = true;
                            c2.notify();
                            return;
                          }
                          if (typeof ev?.position?.y !== "number") return;
                          const zoom = hostZoom();
                          this._sashDrag = {
                            startY: ev.position.y / zoom,
                            startBotH: botBoxH,
                            avail: availH,
                            minH: sashMinH,
                            maxH: sashMaxH,
                          };
                          this._sashDragging = true;
                          this._sashResetAnim = false;
                          c2.notify();
                        },
                      }
                    )
                  )
                )
            );
          })
          // Animated Undo toast strip (always mounted for height+opacity glide)
          .child(
            h_flex()
              .id("sb-toast-strip")
              .flex_none()
              .w_full()
              .h(resultMessage ? UI.dlgFootH : 0)
              .opacity(resultMessage ? 1 : 0)
              .overflow_hidden()
              .pl(UI.inset)
              .bg(c.popover)
              .when(Boolean(resultMessage), (el) => el.border_t(1).border_color(c.border))
              .transition("height", { duration: 160, easing: "ease-out" })
              .transition("opacity", { duration: 130, easing: "ease-out" })
              .child(renderToastStrip(c, UI.dlgFootH))
          )
          // Variation C Footer (38px) with Inbox / By Project mode toggle chip
          .child(
            (() => {
              const footerW = this.viewW > 0 ? this.viewW : 312;
              const narrowFooter = footerW < 280;
              const modeTabs = [
                { value: "inbox", label: t("sidebar.modeInbox"), icon: "list" },
                { value: "projects", label: t("sidebar.modeByProject"), icon: "folder" },
              ];
              const mode = s.boringSidebarEnabled ? "projects" : "inbox";
              const setMode = (value: string) => updateSettings({ boringSidebarEnabled: value === "projects" });
              // A number marks something to act on; the other totals are in the tooltips.
              const prsTip = openPrCount > 0 ? t("sidebar.openPrsTip", { n: openPrCount }) : t("sidebar.pullRequests");
              const withTotal = (label: string, n: number) => (n > 0 ? `${label} · ${n}` : label);
              // Room for the words beside the buttons, and for a cell's 8px padding.
              const buttonsW = footerCellW * (archivedCount > 0 ? 5 : 4) + (openPrCount > 0 ? 18 : 0);
              const modeW = modeTabs.reduce((sum, tab) => sum + estimateTextW(tab.label, UI.fsControl) + 16, 0);
              const wideMode = footerW - buttonsW >= modeW;
              return (
                h_flex()
                  .flex_none()
                  .w_full()
                  .h(UI.statusH)
                  // One line across the window with the status bar's.
                  .border_t(1)
                  .border_color(c.border)
                  .bg(c.chrome)
                  .items_center()
                  .justify_between()
                  .overflow_hidden()
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .h_full()
                      .child(
                        footerBadgeBtn(
                          "sb-footer-settings",
                          "settings",
                          shortcut("mod.open:keep-settings")
                            ? `${t("sidebar.settings")} (${shortcut("mod.open:keep-settings")})`
                            : t("sidebar.settings"),
                          0,
                          () => openSettingsDialog({})
                        )
                      )
                      .child(
                        footerBadgeBtn("sb-footer-prs", "git-pull-request", prsTip, openPrCount, () =>
                          openPrsDialog(openPrCount > 0 ? { filter: "yours" } : {})
                        )
                      )
                      .child(
                        (() => {
                          const remoteMachines = getMachineOptions().filter((m) => m.name !== null);
                          const dStatus = getDaemonStatus();
                          const dPeers = getDaemonPeers();
                          const issues: string[] = [];
                          if (dStatus.status === "incompatible") {
                            issues.push(`${formatLocalMachineScope()}: ${dStatus.errorCode || "incompatible"}`);
                          } else if (dStatus.status === "disconnected" && dStatus.errorCode) {
                            issues.push(`${formatLocalMachineScope()}: ${t("settings.machineStateOffline")}`);
                          }
                          const seenNames = new Set<string>();
                          for (const p of dPeers) {
                            const pName = p?.name || p?.target;
                            if (!pName || seenNames.has(pName)) continue;
                            seenNames.add(pName);
                            if (p?.protocol_mismatch) {
                              issues.push(`${pName}: ${p.error_code || "incompatible"}`);
                            } else if (p?.state === "not_installed" || p?.error_code === "not_installed") {
                              issues.push(`${pName}: ${t("settings.machineStateNotInstalled")}`);
                            } else if (
                              p?.state === "unreachable" ||
                              p?.state === "reconnecting" ||
                              p?.state === "offline"
                            ) {
                              issues.push(
                                `${pName}: ${
                                  p.state === "reconnecting"
                                    ? t("settings.machineStateConnecting")
                                    : t("settings.machineStateUnreachable")
                                }`
                              );
                            }
                          }
                          for (const m of remoteMachines) {
                            if (!m.name || seenNames.has(m.name)) continue;
                            if (m.protocolMismatch) {
                              seenNames.add(m.name);
                              issues.push(`${m.name}: ${m.daemonErrorCode || "incompatible"}`);
                            } else if (m.daemonState === "not_installed" || m.daemonErrorCode === "not_installed") {
                              seenNames.add(m.name);
                              issues.push(`${m.name}: ${t("settings.machineStateNotInstalled")}`);
                            } else if (m.state === "needs_login") {
                              seenNames.add(m.name);
                              issues.push(`${m.name}: ${t("settings.machineStateNeedsLogin")}`);
                            } else if (m.state === "unreachable" || m.layout === "unavailable") {
                              seenNames.add(m.name);
                              issues.push(`${m.name}: ${t("settings.machineStateUnreachable")}`);
                            }
                          }
                          const needsAttn = issues.length > 0;
                          const tipText = needsAttn
                            ? `${t("sidebar.machines")} — ${issues.join(", ")}`
                            : withTotal(t("sidebar.machines"), remoteMachines.length);
                          return footerBadgeBtn(
                            "sb-footer-machines",
                            "server",
                            tipText,
                            0,
                            () => openSettingsDialog({ tab: "machines" }),
                            needsAttn
                          );
                        })()
                      )
                      .when(archivedCount > 0, (el) =>
                        el.child(
                          footerBadgeBtn(
                            "sb-footer-arch",
                            "archive",
                            withTotal(t("sidebar.archivedThreads"), archivedCount),
                            0,
                            () => run("mod.open", { name: "keep-archive" })
                          )
                        )
                      )
                      .when(!narrowFooter, (el) =>
                        el.child(
                          footerBadgeBtn(
                            "sb-footer-keys",
                            "keyboard",
                            shortcut("app.help")
                              ? `${t("sidebar.keybinds")} (${shortcut("app.help")})`
                              : t("sidebar.keybinds"),
                            0,
                            () => run("app.help")
                          )
                        )
                      )
                  )
                  .child(
                    wideMode
                      ? zedSeg(c, "sb-footer-mode", modeTabs, mode, setMode, { flush: true })
                      : h_flex()
                          .id("sb-footer-mode")
                          .flex_none()
                          .h_full()
                          .bg(c.segTrack)
                          .children(
                            modeTabs.map((tab) =>
                              zedIconBtn(c, {
                                id: `sb-footer-mode-${tab.value}`,
                                icon: tab.icon,
                                tip: tab.label,
                                flush: true,
                                size: footerCellW,
                                active: tab.value === mode,
                                activeBg: c.segOn,
                                activeColor: c.fg,
                                hoverBg: c.segHover,
                                onClick: () => setMode(tab.value),
                              })
                            )
                          )
                  )
              );
            })()
          )
          // Ghosts and flights move between containers, so they draw in one layer over the
          // list and shelves, clipped to that area (never over the search header or footer).
          .when(this._moves.size > 0, (el) =>
            el.child(
              div()
                .id("sb-motion-layer")
                .absolute()
                .left(0)
                .right(0)
                .top(UI.barH)
                .h(availH)
                .overflow_hidden()
                .children(zedInertRegion(true, () => this.motionGhosts(c, s, activeTabId, now, { layerTop: UI.barH })))
                .children(zedInertRegion(true, () => this.motionFlights(c, s, activeTabId, now, UI.barH)))
            )
          )
      );
      this.syncWorkingTimer(activeWorkingItems, this._waitingRows, now, cx);
      this.settleFlips(cx);
      return tree;
    }, this._scope);
  }
}
