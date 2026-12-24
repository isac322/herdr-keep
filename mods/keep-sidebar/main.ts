import { View, div, svg } from "gpui-kit";
import type { AsyncContext, ClickEvent, Color, Context, Element, FocusHandle, MouseButtonEvent } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle } from "gpui-base";
import { checking, run, openOverlay, closeOverlay, nextCommand, setShared } from "herdr";
import {
  C,
  I,
  UI,
  withAlpha,
  hostCodeFont,
  lookupSessionView,
  getActiveHandoffForTab,
  renderAgentIcon,
  renderProjectIcon,
  middleTruncate,
  refreshLocalHostLabel,
  getLocalHostLabel,
  isWindowVisible,
  formatLocalMachineScope,
  SCRATCH_PROJECT_KEY,
  formatDurationCompact,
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
  getAllProjects,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  openProjectHome,
  formatBindingCountLabel,
  formatHostLabel,
  isProjectCollapsedLocal,
  toggleCollapsedProjectKey,
  isShelfCollapsedLocal,
  toggleShelfCollapsedLocal,
  removeProject,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  clearFocusedField,
  focusThreadContent,
  onInputChange,
  isInputFocused,
  flexTruncateText,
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
  handleUndoToast,
  clearToast,
  formatRelativeAge,
  formatStatusAge,
  formatTimeLeft,
  buildShortcutMap,
  captureAnchorBounds,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  closeActivePopup,
  openNewThreadDialog,
  openNewProjectDialog,
  openSettingsDialog,
  openPrsDialog,
  openConfirmDialog,
  toggleRightPanel,
  openRightPanel,
  snoozeThread,
  archiveThread,
  runStorageCleanup,
  unloadThread,
  resumeThread,
  updateSettings,
  locKey,
  refreshMachinesList,
  getMachineOptions,
  zedIconBtn,
  zedInputBar,
  zedPill,
  zedRailRow,
  zedBtn,
  zedInteractive,
  zedListRow,
  zedDisclosureHeader,
  zedHoverGroup,
  zedInertRegion,
  zedScrollRegion,
  setQaScopeMeta,
  getQaFrameCollector,
  t,
  getActiveLocale,
  withFrameSnapshot,
  frameShared as shared,
  frameHostSettings as hostSettings,
  frameSpaces as spaces,
  framePanes as panes,
  frameTerminals as terminals,
  frameAgents as agents,
  frameFocused as focused,
  frameMachines as machines,
  frameLayout as layout,
  frameHome as home,
  SIDEBAR_MOTION,
  planSidebarMotion,
  sidebarMoveMarks,
  placeSidebarFlip,
  sortTrackedPrs,
  settledByPrs,
  prVisual,
  trackedPrTooltip,
  prRepoName,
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

const BOTTOM_SHELF_KEYS = ["working", "snoozed", "settled"] as const;

// Upper rows and bottom shelves have independent densities. Pins always use full cards.
const COMPACT_ROW_H = 42;
const SINGLE_PROJECT_ROW_H = 38;
const PROJECT_ROW_H = 58;
const CARD_PADDING = 8;
const CARD_LINE_GAP = 2;
/** Hover actions of a thread row. */
const ROW_ACTION_SIZE = 28;
const ROW_ACTION_ICON = 16;
/** Rail, side padding and icon column: what a card's text column gives up of the sidebar's width. */
const CARD_TEXT_INSET = 58;
// Full cards keep one order at every width; the width only decides how many lines they take.
// Widths are for the default 13px UI font and scale with it.
type CardTier = "narrow" | "medium" | "wide";
const CARD_NARROW_BELOW = 300;
const CARD_WIDE_FROM = 400;
/** A tier is left this far past the width it was entered at, so a drag along a boundary holds still. */
const CARD_TIER_SLACK = 10;
const MOON_SLOT_W = 15;

/** Estimated width of one line of metadata: full em for CJK, a little over half for the rest. */
function metaTextW(text: string): number {
  let em = 0;
  for (const chr of text) em += chr >= "\u1100" ? 1 : 0.55;
  return em * UI.fsMeta;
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

const UNLOADING_BLINK = { from: 0.25, to: 1, period: 1100 };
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

/** `tooltip` only works on a plain element: on an `svg` or `image` the host ignores it and logs a warning per frame. */
function iconTip(tip: string, icon: Element): Element {
  return div().flex_none().child(icon).tooltip(tip);
}

export default class KeepSidebar extends View {
  _closed?: boolean;
  _searchLocale!: ReturnType<typeof getActiveLocale>;
  search!: InputState;
  searchQuery!: string;
  private searchCursor: string | null = null;
  private searchTarget: string | null = null;
  _scope!: ViewScope | null;
  _localeSyncPending!: boolean;
  hoveredRow!: string | null;
  workTickScheduled!: boolean;
  _cancelWorkTick!: (() => void) | null;
  _workTickAt!: number;
  _waitingRows!: ResolvedSession[];
  _filterPress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _snoozePress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _projMenuPress!: ReturnType<typeof capturePopupTriggerPress> | null;
  _modelCache!: SidebarModelCache | null;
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
  _hoveredShelfHdr!: string | null;
  _userDockRatio!: number | null;
  _dragPreviewRatio!: number | null;
  _sashHovered!: boolean;
  _sashDragging!: boolean;
  _sashResetAnim!: boolean;
  _sashDrag!: { startY: number; startBotH: number; avail: number; minH: number; maxH: number } | null;
  _prevViewH!: number;
  _prevShelfCollapsed!: Record<string, boolean> | null;
  _prevShelfSnapshots!: Record<string, { rows: any[]; contentH: number; allocH: number; scrollY: number }>;
  _shelfHasUnloaded: Record<string, boolean> = {};
  _closingShelves!: Map<string, { rows: any[]; contentH: number; scrollY: number; cancel: (() => void) | null }>;
  /** Laid-out body height of each bottom shelf (`measureHeight`), so a shelf that fits closes around its rows. */
  _shelfBodyH!: Record<string, number>;
  private previousTopHeight = 0;
  private previousShelfHeight = 0;
  private previousCardHeight = 0;
  private _cardTier: CardTier = "medium";
  _shelfBatchMs!: number;
  _shelfBatchUntil!: number;
  _scrollEdgeState!: Record<string, { top: boolean; bottom: boolean }>;
  _cancelScrollEdgeTimers!: Array<() => void>;

  private bindSearch(input: InputState) {
    onInputChange(input, (_e, c2) => {
      this.searchQuery = input.value();
      this.searchCursor = this.searchTarget = null;
      this.topScroll?.scroll_to_item?.(0);
      setUi({ searchQuery: this.searchQuery });
      c2.notify();
    });
    input.on("submit", () => {
      if (this.searchTarget && input.value().trim()) selectThread(this.searchTarget);
    });
  }

  createSearchInput() {
    this._searchLocale = getActiveLocale();
    this.search = trackInputFocus(InputState.new({ placeholder: t("sidebar.searchPlaceholder") }), {
      field: "sidebar-search",
    });
    this.bindSearch(this.search);
  }

  syncSearchLocale() {
    if (this._closed) return;
    const loc = getActiveLocale();
    if (loc === this._searchLocale) return;
    const old = this.search;
    const prevVal = old?.value?.() ?? this.searchQuery ?? "";
    const wasFocused = isInputFocused(old);
    let next: InputState | null = null;
    try {
      next = trackInputFocus(InputState.new({ placeholder: t("sidebar.searchPlaceholder"), value: prevVal }), {
        initialFocused: wasFocused,
        field: "sidebar-search",
      });
      this.bindSearch(next);
    } catch {
      next?.release?.();
      return;
    }
    this.search = next;
    this._searchLocale = loc;
    if (wasFocused) next.focus();
    old?.release();
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    this._scope = createViewScope(this, cx, { modName: "keep-sidebar", slot: "sidebar" });
    this._localeSyncPending = false;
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
    this._moves = new Map();
    this._moveTimers = new Map();
    this._moveSeq = 0;
    this._flips = new Map();
    this._flipSeen = new Set();
    this._flipTimer = null;
    this._hostPrev = null;
    this._heldTabs = new Map();
    this._heldTimer = null;
    this._hoveredShelfHdr = null;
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

    this.createSearchInput();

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
  holdUnloadingTabs(host: SidebarHost, sessions: KeepState["sessions"], now: number, cx: Context): SidebarHost {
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
        this._scope?.after(
          nextExpiry - now,
          () => {
            this._heldTimer = null;
            if (!this._closed) this._scope?.notify?.();
          },
          cx
        ) ?? null;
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

  /** The unloaded mark; it blinks while the thread is still being unloaded. */
  private moonIcon(c: ThemePalette, item: ResolvedSession): Element {
    return svg(I("moon"))
      .w(11)
      .h(11)
      .flex_none()
      .text_color(c.dim)
      .when(this.isUnloading(item), (el) => el.loop("opacity", UNLOADING_BLINK));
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

  computeScrollEdge(handle: ScrollHandle | null | undefined, hasOverflow: boolean): { top: boolean; bottom: boolean } {
    if (!hasOverflow) return { top: false, bottom: false };
    const y = Number(handle?.offset?.()?.y) || 0;
    const vh = Number(handle?.viewport_size?.()?.height) || 0;
    const ch = Number(handle?.content_size?.()?.height) || 0;
    if (ch > 0 && vh > 0) {
      return { top: y > 1, bottom: y + vh < ch - 1 };
    }
    return { top: false, bottom: true };
  }

  readCurrentScrollEdges(scrollFlags: Record<string, boolean>): Record<string, { top: boolean; bottom: boolean }> {
    const out: Record<string, { top: boolean; bottom: boolean }> = {
      top: this.computeScrollEdge(this.topScroll, Boolean(scrollFlags.top)),
    };
    for (const key of BOTTOM_SHELF_KEYS) {
      out[key] = this.computeScrollEdge(this.shelfScrolls?.[key], Boolean(scrollFlags[key]));
    }
    return out;
  }

  scheduleScrollEdgeSync(cx: Context): void {
    if (checking() || this._closed || !this._scope) return;
    this.cancelScrollEdgeTimers();
    const check = () => {
      if (checking() || this._closed) return;
      let changed = false;
      for (const k of ["top", ...BOTTOM_SHELF_KEYS]) {
        const handle = k === "top" ? this.topScroll : this.shelfScrolls?.[k];
        if (!handle || typeof handle.offset !== "function") continue;
        const y = Number(handle.offset()?.y) || 0;
        const vh = Number(handle.viewport_size?.()?.height) || 0;
        const ch = Number(handle.content_size?.()?.height) || 0;
        if (!(ch > 0 && vh > 0)) continue;
        const hasOverflow = ch > vh + 1;
        const nextTop = hasOverflow && y > 1;
        const nextBottom = hasOverflow && y + vh < ch - 1;
        const prev = this._scrollEdgeState[k] || { top: false, bottom: false };
        if (prev.top !== nextTop || prev.bottom !== nextBottom) {
          this._scrollEdgeState[k] = { top: nextTop, bottom: nextBottom };
          changed = true;
        }
      }
      if (changed) this._scope?.notify?.();
    };
    for (const delay of [45, 160]) {
      const cancel = this._scope.after(delay, check, cx);
      if (cancel) this._cancelScrollEdgeTimers.push(cancel);
    }
  }

  renderScrollEdgeShadow(
    c: ThemePalette,
    id: string,
    direction: "top" | "bottom",
    visible: boolean,
    shadowMs: number
  ): Element {
    // 2px discrete translucent slices build a soft Physical Ledge without shadow_* clipping artifacts.
    const alphas =
      direction === "bottom"
        ? c.isDark
          ? [0.03, 0.07, 0.13, 0.21, 0.31, 0.44]
          : [0.01, 0.025, 0.045, 0.075, 0.115, 0.165]
        : c.isDark
          ? [0.34, 0.21, 0.1, 0.03]
          : [0.12, 0.075, 0.035, 0.01];
    const baseHex = c.isDark ? "#000000" : c.fg;
    let wrap = v_flex()
      .id(id)
      .absolute()
      .left(0)
      .right(0)
      .gap(0)
      .opacity(visible ? 1 : 0)
      .transition("opacity", { duration: checking() ? 0 : shadowMs, easing: "ease-out" });
    wrap = direction === "bottom" ? wrap.bottom(0) : wrap.top(0);
    return wrap.children(alphas.map((a) => div().w_full().h(2).flex_none().bg(withAlpha(baseHex, a))));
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

  shelfHeader(
    c: ThemePalette,
    key: string,
    label: string,
    count: number,
    telemetryText = "",
    topDivider = false
  ): Element {
    const collapsed = isSectionCollapsed(getState(), key);
    const hdrId = `sec-hdr-${key}`;
    const isHov = this._hoveredShelfHdr === key;
    const chevColor = isHov ? c.fg : c.dim;
    const chevMs = checking() ? 0 : SIDEBAR_MOTION.shelfChevMs;
    const insetRuleColor = c.isDark ? c.borderSubtle : c.border;
    return zedDisclosureHeader(
      h_flex()
        .relative()
        .w_full()
        .h(32)
        .px(12)
        .gap(6)
        .items_center()
        .bg(c.chrome)
        .hover((sh) => sh.bg(c.hdrHover))
        .when(topDivider, (el) =>
          el.child(
            div()
              .id(`sec-hdr-sep-${key}`)
              .absolute()
              .left(0)
              .right(0)
              .top(0)
              .border_t(1)
              .border_color(c.isDark ? c.border : c.borderSubtle)
          )
        )
        .child(div().flex_none().text_size(UI.fsSub).font_medium().text_color(c.muted).child(String(label)))
        .when(Boolean(telemetryText), (el) =>
          el.child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(telemetryText))
        )
        .child(div().flex_1())
        .child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(`${count}`))
        .child(
          div()
            .id(`sec-chev-${key}`)
            .relative()
            .w(13)
            .h(13)
            .flex_none()
            .child(
              svg(I("chevron-right"))
                .id(`sec-chev-r-${key}`)
                .absolute()
                .left(0)
                .top(0)
                .w(13)
                .h(13)
                .text_color(chevColor)
                .opacity(collapsed ? 1 : 0)
                .transition("opacity", { duration: chevMs, easing: "ease-out" })
            )
            .child(
              svg(I("chevron-down"))
                .id(`sec-chev-d-${key}`)
                .absolute()
                .left(0)
                .top(0)
                .w(13)
                .h(13)
                .text_color(chevColor)
                .opacity(collapsed ? 0 : 1)
                .transition("opacity", { duration: chevMs, easing: "ease-out" })
            )
        )
        .child(
          div()
            .id(`sec-hdr-rule-${key}`)
            .absolute()
            .left(12)
            .right(12)
            .bottom(0)
            .border_b(1)
            .border_color(insetRuleColor)
            .opacity(collapsed ? 0 : 1)
            .transition("opacity", { duration: checking() ? 0 : 100, easing: "ease-out" })
        ),
      {
        id: hdrId,
        label: String(label),
        expanded: !collapsed,
        onHover: (hov, c2) => {
          const next = hov ? key : this._hoveredShelfHdr === key ? null : this._hoveredShelfHdr;
          if (next !== this._hoveredShelfHdr) {
            this._hoveredShelfHdr = next;
            c2.notify();
          }
        },
        onToggle: () => this.toggleSection(key),
      }
    );
  }

  isWokeAttention(item: ResolvedSession | null | undefined): boolean {
    return item?.primaryAttention?.kind === "woke";
  }

  rowSelectionVisuals(
    c: ThemePalette,
    item: ResolvedSession,
    s: KeepSettings,
    isSel: boolean
  ): {
    railColor: Color;
    bg: Color;
    borderTopColor: Color | null;
    borderBottomColor: Color | null;
  } {
    const highlight = Boolean(s.uxHighlightNeedsYou);
    const style = s.uxSelectionStyle || "rail";

    let attnRail: Color = "#00000000";
    let attnBg: Color = "#00000000";
    if (highlight) {
      const tone = resolveSessionAttentionTone(item);
      if (tone === "indigo") {
        attnRail = c.indigo;
        attnBg = c.indigoSoft;
      } else if (tone === "blocked") {
        attnRail = c.blocked;
        attnBg = c.blockedSurface;
      } else if (tone === "error") {
        attnRail = c.error;
        attnBg = c.errorSurface;
      } else if (tone === "violet") {
        attnRail = c.violet;
        attnBg = c.violetSurface;
      } else if (tone === "done") {
        attnRail = c.done;
        attnBg = c.doneSurface;
      }
    }

    let railColor: Color = attnRail;
    const bg: Color = isSel ? c.selected : attnBg;
    let borderTopColor: Color | null = null;
    let borderBottomColor: Color | null = null;

    if (isSel) {
      if (style === "rail") railColor = c.selRail;
      else if (style === "surface") railColor = "#00000000";
      else if (style === "ring") {
        railColor = c.focusBorder;
        borderTopColor = c.focusBorder;
        borderBottomColor = c.focusBorder;
      }
    }

    return { railColor, bg, borderTopColor, borderBottomColor };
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
    return this.cardTier === "wide" ? 1 : 2;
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

  rowHeight(s: KeepSettings, pinned = false): number {
    if (pinned) return this.cardHeight;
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
    return this.cardRow(c, item, s, activeTabId, sec === "attn", now, inert, false, idPrefix);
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
        absY: Math.min(Math.max(g.origin + slot.y, g.lo), Math.max(g.lo, g.hi - 32)),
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
    if (sec === "settled") return c.done;
    if (sec === "snoozed") return c.dim;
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
    view: { c: ThemePalette; s: KeepSettings; activeTabId: string | null; now: number; spring: boolean }
  ): Element {
    const M = SIDEBAR_MOTION;
    const { c, s, activeTabId, now } = view;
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

  attnShelfHeader(c: ThemePalette, count: number): Element {
    const collapsed = isSectionCollapsed(getState(), "attn");
    return zedDisclosureHeader(
      h_flex()
        .w_full()
        .h(32)
        .px(12)
        .gap(6)
        .items_center()
        .justify_between()
        .bg(c.indigoSoft)
        .hover((sh) => sh.bg(c.hover))
        .child(flexTruncateText(t("sidebar.needsAttention"), { size: UI.fsSub, weight: "semibold", color: c.indigo }))
        .child(
          h_flex()
            .flex_none()
            .gap(6)
            .items_center()
            .child(
              zedPill(c, {
                label: `${count}`,
                tone: "indigo",
                size: "xs",
                fontWeight: "medium",
              })
            )
            .child(
              svg(I(collapsed ? "chevron-right" : "chevron-down"))
                .w(13)
                .h(13)
                .text_color(c.indigo)
            )
        ),
      {
        id: "sec-hdr-attn",
        label: t("sidebar.needsAttention"),
        expanded: !collapsed,
        onToggle: () => this.toggleSection("attn"),
      }
    );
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
    showHostInFolder = false,
    idPrefix = "th-item-"
  ): Element {
    if (!item.pinned && (s.uxCompactRows || s.boringSidebarEnabled)) {
      return this.slimRow(
        c,
        item,
        s,
        activeTabId,
        item.snoozedActive
          ? "snoozed"
          : item.settled
            ? "settled"
            : inAttn
              ? "attn"
              : s.boringSidebarEnabled
                ? "folder"
                : "compact",
        now,
        inert,
        showHostInFolder,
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
    const activePopupCard = shared("keep.activePopup") as ActivePopupState | null;
    const isSnoozeOpen = Boolean(activePopupCard?.open && activePopupCard.triggerId === snoozeTriggerId);
    return zedHoverGroup(`${idPrefix}${item.tabId}`, () =>
      h_flex()
        .h(ROW_ACTION_SIZE)
        .gap(2)
        .items_center()
        .when(Boolean(item.isAwaitingChildren || item.canAwaitChildren), (el) =>
          el.child(
            zedIconBtn(c, {
              id: innerId(`ra-await-${item.tabId}`),
              icon: item.isAwaitingChildren ? "rotate-ccw" : "hourglass",
              tip: item.isAwaitingChildren ? t("sidebar.stopAwaitChildren") : t("sidebar.awaitChildren"),
              bg: item.isAwaitingChildren ? c.workingSurface : c.raised,
              color: c.working,
              hoverBg: c.workingSurface,
              active: Boolean(item.isAwaitingChildren),
              activeBg: c.workingSurface,
              activeColor: c.working,
              size: ROW_ACTION_SIZE,
              iconSize: ROW_ACTION_ICON,
              onClick: () => awaitChildrenThread(item.tabId, !item.isAwaitingChildren),
            })
          )
        )
        .child(
          zedIconBtn(c, {
            id: innerId(`ra-pin-${item.tabId}`),
            icon: item.pinned ? "pin-off" : "pin",
            tip: item.pinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"),
            bg: c.raised,
            active: item.pinned,
            activeColor: c.fg,
            size: ROW_ACTION_SIZE,
            iconSize: ROW_ACTION_ICON,
            onClick: () => (item.pinned ? unpinThread(item.tabId) : pinThread(item.tabId)),
          })
        )
        .child(
          zedIconBtn(c, {
            id: snoozeTriggerId,
            icon: "alarm-clock",
            tip: isSnoozeOpen ? "" : t("sidebar.snoozeThread"),
            bg: c.raised,
            size: ROW_ACTION_SIZE,
            iconSize: ROW_ACTION_ICON,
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
            id: innerId(`ra-stl-${item.tabId}`),
            icon: item.settled ? "rotate-ccw" : "circle-check",
            tip: item.settled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"),
            bg: c.raised,
            size: ROW_ACTION_SIZE,
            iconSize: ROW_ACTION_ICON,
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
    const isHov = !inert && this.hoveredRow === item.tabId;
    const isRecessive = recessive && !isSel && !isHov;
    const rowH = this.cardHeight;
    const tier = this.cardTier;
    const metaH = this.cardMetaH;
    const titleH = this.titleLineHeight * this.cardTitleLines;
    const age = formatRelativeAge(item.lastActivityAt, s.timestampFormat, now);
    const pr = item.pr && !item.pr.none ? item.pr : null;
    // Only show diff totals when the counts describe a single tracked PR.
    const tracked = sortTrackedPrs(item.trackedPrs);
    const branchPrOwnershipKnown = Array.isArray(item.trackedPrs);
    const lead = tracked[0] || null;
    const leadVis = lead ? prVisual(c, lead) : null;
    const diffPr = tracked.length === 1 && lead?.number ? lead : null;
    const diffAdds = diffPr?.additions || 0;
    const diffDels = diffPr?.deletions || 0;
    const projectLabel = item.isScratch
      ? t("common.noProject")
      : item.projectName || item.space?.name || t("common.project");
    const innerId = (suffix: string) => (idPrefix === "th-item-" ? suffix : `${idPrefix}${suffix}`);
    const narrowHover = isHov && tier === "narrow";
    // The hover actions take the right edge from the time; a status that needs an answer stays,
    // as an icon when the card is narrow.
    const status = dormantSlot
      ? dormantSlot.status
      : isHov && !this.keepsStatusOnHover(item)
        ? null
        : this.rowStatus(c, item, now, age, inAttn, inert, isRecessive, narrowHover, innerId, narrowHover);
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
          .child(svg(I(leadVis.icon)).w(11).h(11).flex_none().text_color(leadVis.color))
          .child(div().text_size(UI.fsMeta).font_medium().text_color(leadVis.color).child(leadVis.label))
          .when(tracked.length > 1, (el) =>
            el.child(
              div()
                .text_size(UI.fsMeta)
                .text_color(c.dim)
                .child(`+${tracked.length - 1}`)
            )
          )
      : null;
    const { railColor, bg, borderTopColor, borderBottomColor } = this.rowSelectionVisuals(c, item, s, isSel);
    const activeHandoff = getActiveHandoffForTab(item.tabId);
    const hasActiveHandoff = Boolean(activeHandoff && !["completed", "cancelled"].includes(activeHandoff.status));
    const handedOffTarget = item.settled
      ? lookupSessionView(getState().sessions, item.tabId)?.handoffLineage?.toMachine || null
      : null;

    const title = div()
      .id(innerId(`ra-title-${item.tabId}`))
      .flex_none()
      .w_full()
      .when(tier === "wide", (el) => el.truncate())
      .when(tier !== "wide", (el) => el.whitespace_normal())
      .line_height(`${this.titleLineHeight}px`)
      .text_size(UI.fsBody)
      .when(isSel || inAttn, (el) => el.font_semibold())
      .when(!isSel && !inAttn, (el) => el.font_medium())
      .text_color((item.isUntitled && !item.promotedBranchTitle) || item.isUnloaded || isRecessive ? c.muted : c.fg)
      .child(item.title);
    const font = item.promotedBranchTitle && hostCodeFont().family;
    if (font) title.font_family(font);
    const branchPrEl =
      !leadVis && pr
        ? div()
            .id(innerId(`ra-bpr-${item.tabId}`))
            .flex_none()
            .text_size(UI.fsMeta)
            // An older daemon does not say which PRs a thread pushed: keep the plain branch badge.
            .when(branchPrOwnershipKnown, (d) => d.text_color(c.dim).tooltip(t("pr.notOwnedTip")))
            .when(!branchPrOwnershipKnown, (d) =>
              d
                .font_medium()
                .text_color(prVisual(c, pr).color)
                .tooltip(`PR #${pr.number}: ${pr.title || ""}`)
            )
            .child(`#${pr.number}`)
        : null;
    const prEl = dormantSlot ? null : (leadPrEl ?? branchPrEl);
    const prText = leadVis
      ? `${leadVis.label}${tracked.length > 1 ? ` +${tracked.length - 1}` : ""}`
      : pr
        ? `#${pr.number}`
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

    const textRoom = (this.viewW > 0 ? this.viewW : 312) - CARD_TEXT_INSET;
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
    const beside =
      tier === "narrow" ? 0 : (subText ? metaTextW(subText) + 15 : 0) + (prEl ? metaTextW(prText) + 20 : 0);
    const branchRoom = textRoom - beside - 16;
    const diffText = !dormantSlot && hasDiff ? `+${diffAdds} −${diffDels}` : "";
    // Line totals only take room the whole branch name leaves over; the PR tooltip always has them.
    const showDiff =
      tier !== "narrow" && Boolean(diffText) && metaTextW(branch) + metaTextW(diffText) + 6 <= branchRoom;
    const diffEl = showDiff
      ? h_flex()
          .flex_none()
          .gap(4)
          .text_size(UI.fsMeta)
          .child(div().text_color(c.diffAdd).child(`+${diffAdds}`))
          .child(div().text_color(c.diffDel).child(`−${diffDels}`))
      : null;
    const branchChars = Math.max(8, Math.floor((branchRoom * branch.length) / Math.max(1, metaTextW(branch))));
    const metaText = (text: string, color: Color) => flexTruncateText(text, { size: UI.fsMeta, color, flex: false });
    const branchLine = h_flex()
      .flex_1()
      .min_w(0)
      .overflow_hidden()
      .gap(5)
      .items_center()
      .tooltip([projectLabel, item.branch, item.machineLabel].filter(Boolean).join(" · "))
      .when(Boolean(item.promotedBranchTitle && item.untitledSubLabel), (el) =>
        el.child(metaText(item.untitledSubLabel!, c.dim))
      )
      .when(Boolean(branch), (el) =>
        el
          .child(
            svg(I(item.isWorktree ? "folder-git" : "git-branch"))
              .size(12)
              .flex_none()
              .text_color(c.dim)
          )
          .child(metaText(middleTruncate(branch, branchChars), c.dim))
      )
      .when(!item.branch && item.isScratch && Boolean(item.machineLabel), (el) =>
        el
          .child(svg(I("device-pill")).w(13).h(13).flex_none().text_color(c.dim))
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

    const rowEl = zedRailRow(c, {
      id: `${idPrefix}${item.tabId}`,
      railW: 3,
      h: rowH,
      px: 12,
      py: CARD_PADDING,
      col: true,
      railColor,
      bg,
      hoverBg: isSel ? c.selected : c.hover,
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
          .items_start()
          .gap(9)
          .child(
            v_flex()
              .w(22)
              .flex_none()
              .items_center()
              .gap(7)
              .child(
                iconTip(
                  projectLabel,
                  renderProjectIcon(projectLabel, {
                    isScratch: item.isScratch,
                    size: 22,
                    c,
                    showFavicons: s.showRepoFavicons !== false,
                    opacity: isRecessive ? 0.72 : 1,
                    color: item.projectColor,
                    faviconPath: item.projectFavicon,
                    faviconMachine: item.projectFaviconMachine,
                    icon: item.projectIcon,
                    seed: item.projectSeed || item.projectKey,
                  })
                )
              )
              .child(iconTip(item.agent.name, renderAgentIcon(item.agent, 14, { c, opacity: isRecessive ? 0.72 : 1 })))
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(
                line(metaH + 2, [
                  leading([
                    item.pinned ? svg(I("pin")).size(11).flex_none().text_color(c.muted) : null,
                    metaText(projectLabel, c.muted),
                    tier === "narrow" ? null : machineEl,
                  ]),
                  status,
                  hoverActions,
                ])
              )
              .child(
                div()
                  .w_full()
                  .flex_none()
                  .my(CARD_LINE_GAP)
                  .max_h(titleH)
                  .overflow_hidden()
                  .tooltip(item.title)
                  .child(title)
              )
              .child(line(metaH, tier === "narrow" ? [branchLine] : [branchLine, subEl, diffEl, prEl]))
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

  /** The unread Settle pill is not kept: the Settle action takes its place. */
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
    inAttn: boolean,
    inert: boolean,
    isRecessive: boolean,
    compactActions: boolean,
    innerId: (id: string) => string,
    iconOnly = false,
    trailingIcon = false
  ): Element {
    const status = (icon: string, color: Color, label: string) => {
      const iconEl = svg(I(icon))
        .size(12)
        .flex_none()
        .text_color(color)
        .when(icon === "spinner", (el) => el.spin(900))
        .when(icon === "moon" && this.isUnloading(item), (el) => el.loop("opacity", UNLOADING_BLINK));
      const labelEl = div().text_size(UI.fsMeta).font_medium().text_color(color).child(label);
      const el = h_flex().h(20).flex_none().gap(4).items_center();
      if (iconOnly) {
        return el
          .id(innerId(`ra-status-${item.tabId}`))
          .tooltip(label)
          .child(iconEl);
      }
      return el.children(trailingIcon ? [labelEl, iconEl] : [iconEl, labelEl]);
    };
    if (this.isUnloading(item)) return status("moon", c.dim, t("ctx.memUnloading"));
    const badge = item.badge?.id;
    const alert = (icon: string, color: Color, surface: Color, label: string) => {
      const waitAge = formatStatusAge(item.statusSince, now);
      if (!inert && item.statusSince && !compactActions) this._waitingRows.push(item);
      return h_flex()
        .h(20)
        .flex_none()
        .px(6)
        .bg(surface)
        .gap(4)
        .items_center()
        .child(svg(I(icon)).size(12).flex_none().text_color(color))
        .when(iconOnly, (el) => el.id(innerId(`ra-status-${item.tabId}`)).tooltip(label))
        .when(!iconOnly, (el) => el.child(div().text_size(UI.fsMeta).font_semibold().text_color(color).child(label)))
        .when(Boolean(waitAge) && !compactActions, (el) =>
          el.child(div().text_size(UI.fsMeta).font_medium().text_color(color).opacity(0.8).child(waitAge))
        );
    };
    if (badge === "pending_approval")
      return alert("alert-circle", c.blocked, c.blockedSurface, t("badge.shortApprove"));
    if (badge === "awaiting_input") return alert("edit", c.indigo, c.indigoSurface, t("badge.shortInput"));
    if (badge === "failed") return alert("x", c.error, c.errorSurface, t("badge.shortFail"));
    if (badge === "plan_ready") return alert("sparkles", c.violet, c.violetSurface, t("badge.shortPlan"));
    if (!item.isOwnBlocked && item.children?.attention)
      return status("alert-circle", c.blocked, t("sidebar.childWaitingBadge"));
    if (item.children?.failed || item.recentFailedChildren?.length)
      return status("x", c.error, t("sidebar.childFailedBadge"));
    if (badge === "working")
      return status(
        "spinner",
        isRecessive ? c.dim : c.working,
        item.workingSince ? formatDurationCompact(Math.max(0, now - item.workingSince)) : t("badge.shortWork")
      );
    if (item.children?.working)
      return status(
        "spinner",
        isRecessive ? c.dim : c.working,
        t("sidebar.childWorkingBadge", { n: item.children.working })
      );
    if (this.isWokeAttention(item) && iconOnly && !inert)
      return zedIconBtn(c, {
        id: innerId(`ra-woke-${item.tabId}`),
        icon: "bell",
        tip: t("sidebar.dismissWokeTip"),
        bg: c.blockedSurface,
        color: c.blocked,
        size: 20,
        iconSize: 12,
        onClick: () => dismissWoke(item.tabId),
      });
    if (this.isWokeAttention(item))
      return zedPill(c, {
        id: innerId(`ra-woke-${item.tabId}`),
        label: t("badge.shortWoke"),
        icon: "bell",
        tone: "blocked",
        size: "xs",
        tooltip: inert ? null : t("sidebar.dismissWokeTip"),
        onClick: inert ? null : () => dismissWoke(item.tabId),
      });
    if (canShowUnreadSettlePill(item, inAttn)) {
      const id = innerId(`ra-attn-stl-${item.tabId}`);
      const pill = h_flex()
        .id(id)
        .h(20)
        .px(7)
        .bg(c.doneSurface)
        .items_center()
        .child(div().text_size(UI.fsMeta).font_medium().text_color(c.done).child(t("common.settle")));
      return inert
        ? pill
        : zedInteractive(pill.hover((sh) => sh.opacity(0.85)).tooltip(t("sidebar.settleUnreadTip")), {
            id,
            role: "pill",
            label: t("common.settle"),
            stopProp: true,
            onClick: () => requestSettleThread(item.tabId, true, "manual"),
          });
    }
    if (badge && badge !== "sleeping") return status("check", c.done, age || t("badge.shortDone"));
    if (item.isUnloaded) return status("moon", c.dim, t("badge.sleeping"));
    return div().h(20).flex().items_center().text_size(UI.fsMeta).text_color(c.dim).child(age);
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
    const isHov = !inert && this.hoveredRow === item.tabId;
    const isRecessive = recessive && !isSel && !isHov;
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
          .child(svg(I(settledVis.icon)).w(11).h(11).flex_none().text_color(settledVis.color))
          .child(div().text_size(UI.fsMeta).font_medium().text_color(settledVis.color).child(settledVis.label))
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
                  bg: c.raised,
                  activeColor: c.blocked,
                  size: ROW_ACTION_SIZE,
                  iconSize: ROW_ACTION_ICON,
                  onClick: () => wakeThread(item.tabId),
                })
              : zedIconBtn(c, {
                  id: innerId(`ra-unstl-${item.tabId}`),
                  icon: "rotate-ccw",
                  tip: t("sidebar.unsettleThread"),
                  bg: c.raised,
                  size: ROW_ACTION_SIZE,
                  iconSize: ROW_ACTION_ICON,
                  onClick: () => requestSettleThread(item.tabId, false, "manual"),
                })
          );
    const keepStatus = !dormant && this.keepsStatusOnHover(item);
    const unloading = this.isUnloading(item);
    const renderMoonSlot = () => {
      const showMoon = item.isUnloaded || unloading;
      const reserveMoon = Boolean(this._shelfHasUnloaded[mode] || showMoon);
      return div()
        .id(innerId(`ra-moon-slot-${item.tabId}`))
        .flex_none()
        .h(16)
        .w(reserveMoon ? MOON_SLOT_W : 0)
        .overflow_hidden()
        .flex()
        .items_center()
        .justify_end()
        .opacity(showMoon ? 1 : 0)
        .transition("width", { duration: checking() ? 0 : 180, easing: "ease-out" })
        .transition("opacity", { duration: checking() ? 0 : 140, easing: "ease-out" })
        .child(this.moonIcon(c, item));
    };
    const tightHover = isHov && this.viewW > 0 && this.viewW < 300;
    if (isHov && !keepStatus && !unloading) {
      rightSlot = fullShelf ? null : buildSlimHoverSlot();
    } else if (!dormant) {
      rightSlot = this.rowStatus(
        c,
        item,
        now,
        age,
        mode === "attn",
        inert,
        compactShelf || isRecessive,
        isHov || (this.viewW > 0 && this.viewW < 300),
        innerId,
        tightHover,
        compactShelf
      );
      if (isHov && !fullShelf) {
        rightSlot = h_flex().items_center().gap(4).child(rightSlot).child(buildSlimHoverSlot());
      }
    } else if (mode === "snoozed" && item.snoozedUntil) {
      const leftEl = div()
        .text_size(UI.fsMeta)
        .text_color(compactShelf ? c.dim : c.blocked)
        .child(formatTimeLeft(item.snoozedUntil - now));
      rightSlot = compactShelf
        ? h_flex().items_center().child(leftEl).child(renderMoonSlot())
        : item.isUnloaded || unloading
          ? h_flex().gap(4).items_center().child(this.moonIcon(c, item)).child(leftEl)
          : leftEl;
    } else {
      const ageEl = div().text_size(UI.fsMeta).text_color(c.dim).child(age);
      rightSlot = compactShelf
        ? h_flex().items_center().child(ageEl).child(renderMoonSlot())
        : item.isUnloaded || unloading
          ? h_flex().gap(4).items_center().child(this.moonIcon(c, item)).child(ageEl)
          : ageEl;
    }
    if (rightSlot && dormant && isHov && unloading && !fullShelf) {
      rightSlot = h_flex().items_center().gap(4).child(rightSlot).child(buildSlimHoverSlot());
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
      if (!tracked.length && item.pr && !item.pr.none) sub.push(`#${item.pr.number}`);
      if (item.isUnloaded) sub.push(t("sidebar.sleepingTag"));
    }
    if ((item.children?.total || 0) > 0) {
      sub.push(t("sidebar.subCount", { n: item.children.total }));
    }
    if (multiline && !sub.length) sub.push(item.machineLabel || projectLabel);

    const { railColor, bg, borderTopColor, borderBottomColor } = this.rowSelectionVisuals(c, item, s, isSel);
    const compact = onShelf || s.uxCompactRows;
    const hostLine = compact && (onShelf || dormant);
    const dimOpacity = (compactShelf || dormant) && !isSel && !isHov ? (compact ? 0.9 : 0.72) : 1;
    const iconOpacity = (compactShelf || mode === "settled") && !isSel && !isHov ? (compact ? 0.8 : 0.55) : 1;
    const iconSize = compact ? 22 : 16;
    const leadingIcon =
      compact || dormant
        ? renderProjectIcon(projectLabel, {
            isScratch: item.isScratch,
            size: iconSize,
            c,
            showFavicons: s.showRepoFavicons !== false,
            opacity: iconOpacity,
            color: item.projectColor,
            faviconPath: item.projectFavicon,
            faviconMachine: item.projectFaviconMachine,
            icon: item.projectIcon,
            seed: item.projectSeed || item.projectKey,
          })
        : renderAgentIcon(item.agent, 16, { c, opacity: isRecessive ? 0.72 : 1 });

    const title = flexTruncateText(item.title, {
      size: onShelf ? UI.fsSub : UI.fsControl,
      weight: compact && isSel ? "semibold" : "medium",
      color:
        item.isUntitled && !item.promotedBranchTitle
          ? c.dim
          : compactShelf || mode === "settled" || (!compact && isRecessive)
            ? c.muted
            : c.fg,
      fontFamily: item.promotedBranchTitle ? hostCodeFont().family : null,
    });
    const machine = item.machine || t("common.thisComputer");
    return div()
      .opacity(dimOpacity)
      .child(
        zedRailRow(c, {
          id: `${idPrefix}${item.tabId}`,
          railW: 3,
          h: rowH,
          px: compact ? 10 : mode === "folder" ? 14 : 12,
          py: multiline ? 6 : 0,
          col: multiline,
          gap: 3,
          railColor,
          bg,
          hoverBg: isSel ? c.selected : c.hover,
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
              .items_center()
              .justify_between()
              .gap(8)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(compact ? 12 : 8)
                  .items_center()
                  .child(
                    dormant && !compact
                      ? leadingIcon
                      : div()
                          .size(iconSize)
                          .flex_none()
                          .relative()
                          .flex()
                          .items_center()
                          .justify_center()
                          .child(leadingIcon)
                          .when(compact, (el) =>
                            el.child(
                              div()
                                .absolute()
                                .right(-5)
                                .bottom(-5)
                                .size(16)
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded_full()
                                .bg(isSel ? c.selected : isHov ? c.hover : c.chrome)
                                .child(
                                  iconTip(item.agent.name, renderAgentIcon(item.agent, 12, { c, opacity: iconOpacity }))
                                )
                            )
                          )
                          .when(!compactShelf && item.isWorkingNow, (el) =>
                            el.child(
                              div()
                                .absolute()
                                .when(compact, (dot) => dot.left(-2).top(-2))
                                .when(!compact, (dot) => dot.right(-2).bottom(-2))
                                .w(6)
                                .h(6)
                                .rounded_full()
                                .bg(c.working)
                                .loop("opacity", { from: 0.35, to: 1, period: 1100 })
                            )
                          )
                          .when(
                            !compactShelf &&
                              !item.isWorkingNow &&
                              resolveSessionAttentionTone(item, { includeUnread: false }) != null,
                            (el) => {
                              const tone = resolveSessionAttentionTone(item, { includeUnread: false });
                              const dotColor =
                                tone === "indigo"
                                  ? c.indigo
                                  : tone === "error"
                                    ? c.error
                                    : tone === "violet"
                                      ? c.violet
                                      : c.blocked;
                              return el.child(
                                div()
                                  .absolute()
                                  .when(compact, (dot) => dot.left(-2).top(-2))
                                  .when(!compact, (dot) => dot.right(-2).bottom(-2))
                                  .w(6)
                                  .h(6)
                                  .rounded_full()
                                  .bg(dotColor)
                                  .loop("opacity", { from: 0.45, to: 1, period: 1200 })
                              );
                            }
                          )
                          .when(
                            !compactShelf &&
                              !item.isWorkingNow &&
                              resolveSessionAttentionTone(item, { includeUnread: false }) == null &&
                              item.isUnloaded,
                            (el) =>
                              el.child(
                                div()
                                  .absolute()
                                  .when(compact, (dot) => dot.left(-2).top(-2))
                                  .when(!compact, (dot) => dot.right(-2).bottom(-2))
                                  .w(6)
                                  .h(6)
                                  .rounded_full()
                                  .bg(c.background)
                                  .border_1()
                                  .border_color(c.dim)
                              )
                          )
                  )
                  .child(
                    hostLine
                      ? v_flex()
                          .flex_1()
                          .min_w(0)
                          .justify_center()
                          .child(h_flex().h(19).w_full().items_center().child(title))
                          .child(
                            h_flex()
                              .h(15)
                              .w_full()
                              .items_center()
                              .gap(4)
                              .child(
                                svg(I(item.machine ? "server" : "monitor"))
                                  .size(11)
                                  .flex_none()
                                  .text_color(c.muted)
                              )
                              .child(
                                flexTruncateText(sub.length ? [machine, ...sub].join(" · ") : machine, {
                                  size: UI.fsMeta,
                                  color: c.muted,
                                }).tooltip(machine)
                              )
                          )
                      : title
                  )
                  .when(!hostLine && !isHov && !multiline && sub.length > 0, (el) =>
                    el.child(div().flex_none().text_size(UI.fsMeta).text_color(c.muted).child(sub.join(" · ")))
                  )
                  .when(!isHov && mode === "folder" && showHostInFolder && !item.machine, (el) =>
                    el.child(
                      iconTip(t("common.thisComputer"), svg(I("monitor")).w(11).h(11).flex_none().text_color(c.dim))
                    )
                  )
                  .when(!hostLine && !isHov && (mode !== "folder" || showHostInFolder) && Boolean(item.machine), (el) =>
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
                  .min_w(compact ? 0 : 68)
                  .flex_none()
                  .justify_end()
                  .items_center()
                  .when(Boolean(rightSlot), (el) => el.child(rightSlot!))
              ),
            ...(multiline
              ? [
                  div()
                    .w_full()
                    .min_w(0)
                    .overflow_hidden()
                    .pl(24)
                    .child(div().text_size(UI.fsMeta).text_color(c.dim).truncate().child(sub.join(" · "))),
                ]
              : []),
          ],
        })
      );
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
        this._motionPrev = null;
        this.clearMoves();
        this.clearFlips();
        this.clearHeldTabs();
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });

      this._waitingRows = [];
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
        now,
        cx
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
      const activePopup = shared("keep.activePopup") as ActivePopupState | null;
      const activePopupTrigger = activePopup?.open ? activePopup.triggerId : null;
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
      if (!checking() && activeLocale !== this._searchLocale && !this._localeSyncPending) {
        this._localeSyncPending = true;
        this._scope?.spawn(async (c2, isClosed) => {
          await c2.sleep(0);
          this._localeSyncPending = false;
          if (isClosed()) return;
          this.syncSearchLocale();
          c2.notify();
        });
      }

      const c = C();
      const quiet = Boolean(s.uxQuietChrome);
      // Focus returns to a held thread once its tab is back, so its row stays the selected one.
      const retainedTab = (shared("keep.focusRetain") as { tabId?: string } | null)?.tabId;
      const heldFocus = retainedTab && this._heldTabs.get(retainedTab)?.shown ? retainedTab : null;
      const activeTabId = st.ui?.projectHomeKey
        ? null
        : heldFocus || curFocused?.tab || allSpaces.flatMap((sp) => sp.tabs || []).find((t) => t.active)?.id || null;
      const rawQuery = this.searchQuery || st.ui.searchQuery || "";
      const q = rawQuery.trim().toLowerCase();
      const projFilter = st.ui.projectFilter || null;
      const settledLimit = st.ui.settledVisibleCount || 10;
      const expandedSettled = Boolean(st.ui.expandedOlderSettled);
      const localHostLabel = getLocalHostLabel();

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
        s.worktreeBaseDir || "",
        s.scratchBaseDir || "",
        flatMapSig(s.machineSettings),
        s.sidebarWorkingShelfEnabled ? 1 : 0,
        s.uxGroupAttention ? 1 : 0,
        s.sidebarProjectGroupingMode || "",
        s.sidebarThreadSortOrder || "",
        s.sidebarProjectSortOrder || "",
        s.boringSidebarEnabled ? 1 : 0,
        s.showRepoFavicons !== false ? 1 : 0,
        s.boringSidebarMultilineRows ? 1 : 0,
        s.workingHysteresisMs || 0,
        (s.collapsedProjectKeys || []).join(","),
        flatMapSig(s.collapsedShelves),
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

      let model =
        this._modelCache?.sig === cacheSig &&
        this._modelCache.palette === c &&
        (this._modelCache.nextTimeTransitionAt == null || now < this._modelCache.nextTimeTransitionAt)
          ? this._modelCache
          : null;
      if (!model) {
        const rowEpoch = [
          JSON.stringify(s),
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
        const openPrUrls = new Set<string>();
        for (const p of Object.values(st.prCache || {}) as any[]) {
          if (!p || p.none || p.state !== "OPEN") continue;
          const k = String(p.url || `${p.root || ""}#${p.number || ""}`)
            .trim()
            .replace(/\/+$/, "")
            .toLowerCase();
          if (k) openPrUrls.add(k);
        }
        const openPrCount = openPrUrls.size;

        const resolvedFilterKey =
          projFilter && projFilter !== SCRATCH_PROJECT_KEY
            ? memberToUnified.get(projFilter) ||
              findUnifiedProjectByKey(projFilter, st, allSpaces)?.projectId ||
              projFilter
            : projFilter;

        const visible = items.filter((i) => !i.archived && (!resolvedFilterKey || i.projectKey === resolvedFilterKey));
        const sortBy = s.sidebarThreadSortOrder === "created_at" ? "createdAt" : "lastActivityAt";

        const attnSet = new Set<string>();
        const attnRows = s.uxGroupAttention
          ? visible.filter((i) => isSessionInAttentionGroup(i)).sort((a, b) => b[sortBy] - a[sortBy])
          : [];
        for (const a of attnRows) attnSet.add(a.tabId);

        const activeUrgency = (item: ResolvedSession): number =>
          item.primaryAttention?.elevatesInActive ? item.primaryAttention.urgencyRank : 0;
        const workingRows = visible
          .filter((i) => i.sidebarShelf === "working" && !attnSet.has(i.tabId))
          .sort((a, b) => b[sortBy] - a[sortBy]);
        const pinnedRows = visible
          .filter((i) => i.sidebarShelf === "pinned" && !attnSet.has(i.tabId))
          .sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
        const activeRows = visible
          .filter((i) => i.sidebarShelf === "active" && !attnSet.has(i.tabId))
          .sort((a, b) => activeUrgency(b) - activeUrgency(a) || b[sortBy] - a[sortBy]);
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
                    .sort((a, b) => activeUrgency(b) - activeUrgency(a) || b[sortBy] - a[sortBy]),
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

        model = {
          sig: cacheSig,
          palette: c,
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
        this._modelCache = model;
      }

      const {
        projectsMap,
        projectList,
        attnRows,
        workingRows,
        pinnedRows,
        activeRows,
        snoozedRows,
        settledRows,
        searchMatches,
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
      const searchIndex = this.searchCursor
        ? Math.max(
            0,
            searchMatches.findIndex((item) => item.tabId === this.searchCursor)
          )
        : 0;
      this.searchTarget = searchMatches[searchIndex]?.tabId ?? null;
      let searchStart = 0;
      const activeWorkingItems = [...workingRows, ...attnRows, ...pinnedRows, ...activeRows].filter(
        (i) => i.isWorkingNow && i.workingSince
      );

      const shortcut = buildShortcutMap();
      const secCollapsed = (k: string) => isSectionCollapsed(st, k);
      const toast = st.ui.toast as Record<string, any> | null | undefined;
      const resultMessage = toast?.message ?? (st.ui.checkingResult ? t("toast.checkingResult") : null);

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
            .h(28)
            .min_w(countBadge > 0 ? 40 : 28)
            .px(countBadge > 0 ? 7 : 0)
            .rounded(0)
            .gap(5)
            .items_center()
            .justify_center()
            .opacity(quiet ? 0.68 : 1)
            .tooltip(tip)
            .hover((sh) => sh.bg(c.hover).opacity(1))
            .child(svg(I(icon)).w(15).h(15).text_color(c.muted))
            .when(countBadge > 0, (el) =>
              el.child(div().text_size(UI.fsMeta).font_medium().text_color(c.muted).child(`${countBadge}`))
            )
            .when(notifDot, (el) => el.child(div().absolute().right(3).top(3).w(6).h(6).rounded_full().bg(c.blocked))),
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
      const rowH = this.rowHeight(s);
      const shelfRowH = this.shelfRowHeight(s);
      // Density changes replace slot geometry, not the order of the threads.
      if (
        this.previousTopHeight !== rowH ||
        this.previousShelfHeight !== shelfRowH ||
        this.previousCardHeight !== this.cardHeight
      ) {
        this.clearFlips();
        this.previousTopHeight = rowH;
        this.previousCardHeight = this.cardHeight;
        if (this.previousShelfHeight !== shelfRowH) {
          this.previousShelfHeight = shelfRowH;
          this._shelfBodyH = {};
          this.cancelClosingShelves();
          this._prevShelfSnapshots = {};
        }
      }
      const topFlowNodes: Element[] = [];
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
          topFlowNodes.push(
            div()
              .w_full()
              .h(28)
              .px(12)
              .bg(c.raised)
              .flex()
              .items_center()
              .text_size(UI.fsMeta)
              .font_semibold()
              .text_color(c.dim)
              .child(t("sidebar.projectsSection"))
          );
          topCursorY += 28;
          for (const mp of matchingProjs.slice(0, 6)) {
            const countTxt = formatBindingCountLabel(mp.hostCount || 1, mp.bindingCount || 1);
            topFlowNodes.push(
              zedRailRow(c, {
                id: `sb-search-proj-${mp.key}`,
                h: 32,
                px: 12,
                gap: 8,
                hoverBg: c.hover,
                onClick: () => openProjectHome(mp.key),
                child: h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(6)
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(7)
                      .items_center()
                      .child(
                        renderProjectIcon(mp.name, {
                          size: 16,
                          c,
                          showFavicons: s.showRepoFavicons !== false,
                          color: mp.color,
                          faviconPath: mp.faviconPath,
                          faviconMachine: mp.faviconMachine,
                          icon: mp.icon,
                          seed: mp.repoIdentity || mp.key || mp.name,
                        })
                      )
                      .child(flexTruncateText(mp.name, { size: UI.fsControl, weight: "medium", color: c.fg }))
                  )
                  .when(Boolean(countTxt), (el) => el.child(zedPill(c, { label: countTxt, size: "xs" }))),
              })
            );
            topCursorY += 32;
          }
        }
        topFlowNodes.push(
          div()
            .w_full()
            .h(32)
            .px(12)
            .bg(c.raised)
            .flex()
            .items_center()
            .text_size(UI.fsMeta)
            .font_semibold()
            .text_color(c.dim)
            .child(t("sidebar.resultsCount", { n: searchMatches.length }))
            .when(searchMatches.length > 0, (el) =>
              el.child(div().flex_1()).child(div().text_color(c.muted).child(t("sidebar.searchNavigate")))
            )
        );
        topCursorY += 32;
        searchStart = topFlowNodes.length;
        const marked = isInputFocused(this.search, cx) ? this.searchTarget : activeTabId;
        for (const item of searchMatches) {
          listThread(item.tabId, true);
          topFlowNodes.push(this.cardRow(c, item, s, marked, false, now));
          topCursorY += this.rowHeight(s, item.pinned);
        }
        if (searchMatches.length === 0 && matchingProjs.length === 0) {
          topFlowNodes.push(
            div()
              .px(14)
              .py(16)
              .text_size(UI.fsControl)
              .text_color(c.dim)
              .child(t("sidebar.noSearchMatches", { q: rawQuery }))
          );
          topCursorY += 48;
        }
        // Direct children let scroll_to_item reveal the active result. Do not let
        // flexbox squeeze an overflowing result list into the visible viewport.
        for (const node of topFlowNodes) node.flex_none();
      } else if (s.boringSidebarEnabled) {
        if (s.uxGroupAttention && attnRows.length > 0) {
          const colAttn = secCollapsed("attn");
          topFlowNodes.push(this.attnShelfHeader(c, attnRows.length));
          topCursorY += 32;
          for (const item of attnRows) listThread(item.tabId, !colAttn);
          if (!colAttn) {
            for (const item of attnRows) {
              topFlowNodes.push(this.cardRow(c, item, s, activeTabId, true, now));
              topCursorY += this.rowHeight(s, item.pinned);
            }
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
              if (pg.isScratch) return;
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
            const rowBase = h_flex()
              .id(`pg-row-${pg.key}`)
              .w_full()
              .h(36)
              .pr(12)
              .pl(isHomeActive ? 3 : 6)
              .border_l(isHomeActive ? 3 : 0)
              .border_color(c.selRail)
              .bg(isHomeActive ? c.selected : c.chrome)
              .items_center()
              .justify_between()
              .gap(4)
              .child(
                zedDisclosureHeader(
                  h_flex()
                    .w(26)
                    .h_full()
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .hover((sh) => sh.bg(c.hover))
                    .child(
                      svg(I(col ? "chevron-right" : "chevron-down"))
                        .w(13)
                        .h(13)
                        .flex_none()
                        .text_color(c.dim)
                    ),
                  {
                    id: `pg-chevron-${pg.key}`,
                    label: `Toggle ${pg.name}`,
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
                    .px(4)
                    .gap(7)
                    .items_center()
                    .min_w(0)
                    .when(!pg.isScratch, (el) => el.tooltip(t("projectHome.openTip")))
                    .hover((sh) => {
                      if (!isHomeActive) sh.bg(c.hover);
                    })
                    .child(
                      renderProjectIcon(pg.name, {
                        isScratch: Boolean(pg.isScratch),
                        size: 16,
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
                        size: UI.fsControl,
                        weight: isHomeActive ? "semibold" : "medium",
                        color: c.fg,
                      })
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
              .child(
                h_flex()
                  .flex_none()
                  .gap(2)
                  .items_center()
                  .when(!pg.isScratch, (el) =>
                    el.child(
                      zedIconBtn(c, {
                        id: pgMenuId,
                        icon: "more-vertical",
                        tip: activePopupTrigger === pgMenuId ? "" : t("sidebar.projectMenuTip"),
                        size: 26,
                        iconSize: 14,
                        quiet: true,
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
                      size: 26,
                      iconSize: 14,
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
            const groupChildren = [
              pg.isScratch
                ? rowBase
                : zedListRow(rowBase, {
                    id: `pg-row-${pg.key}`,
                    label: pg.name,
                    cursorPointer: false,
                    onRightClick: (ev) => openProjMenuFromHdr(ev),
                  }),
            ];
            topCursorY += 36;
            for (const item of pg.rows) listThread(item.tabId, !col);
            if (!col) {
              for (const item of pg.rows) {
                groupChildren.push(this.cardRow(c, item, s, activeTabId, false, now, false, Boolean(pg.isMultiHost)));
                topCursorY += this.rowHeight(s, item.pinned);
              }
              if (pg.rows.length === 0) {
                groupChildren.push(
                  div()
                    .px(16)
                    .h(32)
                    .flex()
                    .items_center()
                    .text_size(UI.fsSub)
                    .text_color(pg.attnCount > 0 ? c.indigo : c.dim)
                    .child(
                      pg.attnCount > 0 ? t("sidebar.inAttentionCount", { n: pg.attnCount }) : t("sidebar.emptyProj")
                    )
                );
                topCursorY += 32;
              }
            }
            topFlowNodes.push(v_flex().id(`pg-grp-${pg.key}`).w_full().flex_none().gap(0).children(groupChildren));
          }
        }
      } else {
        if (s.uxGroupAttention && attnRows.length > 0) {
          const colAttn = secCollapsed("attn");
          const attnHdrY = topCursorY;
          pushTopHdr("attn", 32, this.attnShelfHeader(c, attnRows.length));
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
          pushTopHdr(
            "empty-filtered",
            76,
            v_flex()
              .id("sb-empty-filtered")
              .w_full()
              .px(14)
              .py(12)
              .gap(8)
              .child(div().text_size(UI.fsSub).text_color(c.dim).child(t("sidebar.emptyFilteredTitle")))
              .child(
                h_flex()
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
                  )
              )
          );
        }
      }

      if (this._syncedOrderedAddrs !== model.orderedAddrs) {
        this._syncedOrderedAddrs = model.orderedAddrs;
        syncAgentOrder(model.orderedAddrs);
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
        headerNode: Element;
        collapsed: boolean;
        rows: ShelfRow[];
        extras: Array<{ key: string; y: number; h: number; node: Element }>;
        contentH: number;
        allocH: number;
        needsScroll: boolean;
      }
      const bottomShelves: BottomShelf[] = [];
      this._shelfHasUnloaded = {
        snoozed: snoozedRows.some((item) => item.isUnloaded || this.isUnloading(item)),
        settled: shownSettled.some((item) => item.isUnloaded || this.isUnloading(item)),
      };
      if (q.length === 0) {
        if (!s.boringSidebarEnabled && workingRows.length > 0) {
          const colWork = secCollapsed("working");
          const firstSince = workingRows.find((r) => r.workingSince)?.workingSince || null;
          const workTelemetry = firstSince ? formatDurationCompact(Math.max(0, now - firstSince)) : "";
          const rows: ShelfRow[] = [];
          let contentH = 0;
          for (const item of workingRows) {
            const h = shelfRowH;
            if (colWork) {
              rows.push({ item, y: 0, h, drawn: false });
              continue;
            }
            rows.push({ item, y: contentH, h, drawn: true });
            contentH += h;
          }
          bottomShelves.push({
            key: "working",
            hdrH: 32,
            headerNode: this.shelfHeader(
              c,
              "working",
              t("shelf.titleWorking"),
              workingRows.length,
              workTelemetry,
              bottomShelves.length > 0
            ),
            collapsed: colWork,
            rows,
            extras: [],
            contentH,
            allocH: 0,
            needsScroll: false,
          });
        }

        if (snoozedRows.length > 0) {
          const colSnz = secCollapsed("snoozed");
          const nextWake = snoozedRows[0]?.snoozedUntil ? formatTimeLeft(snoozedRows[0].snoozedUntil - now) : "";
          const rows: ShelfRow[] = [];
          let contentH = 0;
          for (const item of snoozedRows) {
            const h = shelfRowH;
            if (colSnz) {
              rows.push({ item, y: 0, h, drawn: false });
              continue;
            }
            rows.push({ item, y: contentH, h, drawn: true });
            contentH += h;
          }
          bottomShelves.push({
            key: "snoozed",
            hdrH: 32,
            headerNode: this.shelfHeader(
              c,
              "snoozed",
              t("shelf.titleSnoozed"),
              snoozedRows.length,
              nextWake,
              bottomShelves.length > 0
            ),
            collapsed: colSnz,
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
          const rows: ShelfRow[] = [];
          const extras: BottomShelf["extras"] = [];
          let contentH = 0;
          for (const item of settledRows) {
            const h = shelfRowH;
            if (!shownIds.has(item.tabId)) {
              rows.push({ item, y: 0, h, drawn: false });
              continue;
            }
            rows.push({ item, y: contentH, h, drawn: true });
            contentH += h;
          }
          if (!colSet && hasMoreSettled) {
            const moreLabel = t("sidebar.showMore", { n: Math.min(25, settledRows.length - shownSettled.length) });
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
              h: 34,
              node: zedInteractive(
                h_flex()
                  .w_full()
                  .h(34)
                  .px(12)
                  .bg(c.rowAlt)
                  .gap(6)
                  .items_center()
                  .hover((sh) => sh.bg(c.hover))
                  .child(svg(I("chevron-down")).w(12).h(12).text_color(c.dim))
                  .child(div().text_size(UI.fsMeta).text_color(c.muted).child(moreLabel)),
                {
                  id: "sb-show-more-settled",
                  role: "button",
                  label: moreLabel,
                  onClick: onMore,
                }
              ),
            });
            contentH += 34;
          }
          if (!colSet && expandedSettled && settledRows.length > 10) {
            const onLess = () => setUi({ expandedOlderSettled: false, settledVisibleCount: 10 });
            extras.push({
              key: "less",
              y: contentH,
              h: 32,
              node: zedInteractive(
                h_flex()
                  .w_full()
                  .h(32)
                  .px(12)
                  .items_center()
                  .hover((sh) => sh.bg(c.hover))
                  .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("sidebar.showLess"))),
                {
                  id: "sb-collapse-settled",
                  role: "button",
                  label: t("sidebar.showLess"),
                  onClick: onLess,
                }
              ),
            });
            contentH += 32;
          }
          bottomShelves.push({
            key: "settled",
            hdrH: 32,
            headerNode: this.shelfHeader(
              c,
              "settled",
              t("shelf.titleSettled"),
              settledRows.length,
              "",
              bottomShelves.length > 0
            ),
            collapsed: colSet,
            rows,
            extras,
            contentH,
            allocH: 0,
            needsScroll: false,
          });
        }
      }

      for (const sh of bottomShelves) {
        for (const r of sh.rows) listThread(r.item.tabId, r.drawn);
      }
      publishThreadOrder(threadOrder);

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
      const rawTopMinH = Math.min(topContentH, Math.max(168, Math.floor(availH * 0.35)));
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
      const botBoxH = fixedHeadersH + bottomShelves.reduce((acc, sh) => acc + sh.allocH, 0);
      const hasExpandedShelf = bottomShelves.some((sh) => !sh.collapsed && sh.contentH > 0);

      // Scroll-edge shadow state for top list and scrollable bottom shelves.
      const topViewportH = Math.max(0, availH - botBoxH);
      const scrollFlags: Record<string, boolean> = {
        top: topContentH > topViewportH,
      };
      for (const sh of bottomShelves) {
        scrollFlags[sh.key] = !sh.collapsed && sh.needsScroll;
      }
      this._scrollEdgeState = this.readCurrentScrollEdges(scrollFlags);

      // Shelf open/close transitions (M4 Calm Decel: 260ms open, 200ms close, 1:1 batch lockstep).
      let anyExpanding = false;
      let anyCollapsing = false;
      if (q.length === 0 && hasBottomShelves && bottomShelves.length > 0) {
        const nextCollapsedMap: Record<string, boolean> = {};
        for (const sh of bottomShelves) {
          nextCollapsedMap[sh.key] = sh.collapsed;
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
          }
        }
        this._prevShelfCollapsed = nextCollapsedMap;
        const nextSnapshots: Record<string, { rows: any[]; contentH: number; allocH: number; scrollY: number }> = {};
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
        rowH,
        shelfRowH,
        this.cardHeight,
        flatMapSig(st.ui.collapsedSections),
        settledLimit,
        expandedSettled ? 1 : 0,
        activeLocale,
      ].join("|");
      if (useFlowTop || checking()) {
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
        const topScrollY = topScrolls ? liveScroll("top") : 0;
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
          const scrollY = sh.needsScroll ? liveScroll(`shelf:${sh.key}`) : 0;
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
        // A user mark explains the layout change rendered with it (the action's own optimistic
        // update) and nothing later, even when that change moved nothing. Even then it only
        // explains a move into a section its action leads to.
        const userMoves: Record<string, SidebarUserMove> = {};
        const marks = (shared("keep.userShelfMoves") as Record<string, SidebarUserMove> | null) || {};
        for (const [tabId, mark] of Object.entries(marks)) {
          const at = Number(mark?.at);
          if (!(at > (this._userMovesSeen.get(tabId) || 0)) || !Array.isArray(mark?.secs)) continue;
          userMoves[tabId] = mark;
          this._userMovesSeen.set(tabId, at);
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
        for (const [tabId, at] of this._userMovesSeen) {
          if (now - at > SIDEBAR_MOTION.userMoveWindowMs) this._userMovesSeen.delete(tabId);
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
      } else if (anyCollapsing) {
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

      const rowView = { c, s, activeTabId, now, spring: !useFlowTop };
      // Lists flow in layout order (see `flowSlot`); `y` orders their headers, rows and extras.
      const flowList = (slots: Array<{ y: number; node: Element }>) =>
        v_flex()
          .w_full()
          .flex_none()
          .gap(0)
          .children(slots.sort((a, b) => a.y - b.y).map((slot) => slot.node));
      // In By Project mode the shelves keep the static layout: no springs, no motion.
      const buildShelfBody = (sh: BottomShelf) =>
        flowList([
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
                rowView
              ),
            })),
          ...sh.extras.map((x) => ({
            y: x.y,
            node: this.flowSlot(`sb-sx-${sh.key}-${x.key}`, `shelf:${sh.key}:x:${x.key}`, x.y, x.h, rowView, x.node),
          })),
        ]);

      const buildClosingShelfBody = (shKey: string, snap: { rows: ShelfRow[]; contentH: number; scrollY: number }) =>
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
                  .map((r) =>
                    div()
                      .id(`sb-closing-wrap-${shKey}-${r.item.tabId}`)
                      .w_full()
                      .flex_none()
                      .h(r.h)
                      .overflow_hidden()
                      .child(this.rowNodeFor(c, r.item, shKey, s, activeTabId, now, true, "sb-closing-"))
                  )
              )
          );

      // Only the scroll viewport clips this list. Its content height already excludes a
      // departing row while the last follower is still drawn below the new bottom edge.
      const topListNode = q
        ? null
        : !resolvedFilterKey && !projectList.length && !allSpaces.length && !hasBottomShelves && !topContentH
          ? v_flex()
              .id("sb-start")
              .w_full()
              .p(16)
              .gap(10)
              .child(div().text_size(UI.fsBody).font_semibold().text_color(c.fg).child(t("sidebar.getStarted")))
              .child(div().text_size(UI.fsSub).text_color(c.muted).child(t("sidebar.startHint")))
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
              )
          : useFlowTop
            ? v_flex().w_full().flex_none().gap(0).children(topFlowNodes)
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
                    rowView
                  ),
                })),
              ]);

      const focusActiveTerminal = () => {
        const curTabId = curFocused?.tab || allSpaces.flatMap((x) => x.tabs || []).find((tb) => tb.active)?.id || null;
        if (curTabId) focusThreadContent(curTabId);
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
            this.searchQuery = "";
            this.search.set_value("");
            if (st.ui.searchQuery) setUi({ searchQuery: "" });
            c2?.notify?.();
            return;
          }
          focusActiveTerminal();
        }
      };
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
              Math.abs(nextH - (this.viewH || 0)) >= 8 ||
              Math.abs(nextW - (this.viewW || 0)) >= 8 ||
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
          label: "Sidebar",
          focusHandle: this.handle,
          cx,
          cursorPointer: false,
          onWindowMouseMove: (ev, c2) => {
            const drag = this._sashDrag;
            if (!drag) return;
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
            if (!this._sashDrag && !this._sashDragging) return;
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
              .px(10)
              .gap(4)
              .items_center()
              .child(
                zedInputBar(c, {
                  id: "sb-search-wrap",
                  input: this.search,
                  cx,
                  flex: true,
                  h: UI.inputH,
                  px: 10,
                  gap: 7,
                  textSize: UI.fsControl,
                  quiet: true,
                  hoverBg: c.hover,
                  placeholderIcon: "search",
                  placeholderIconSize: 15,
                  trailing:
                    q.length > 0
                      ? zedInteractive(
                          div()
                            .w(22)
                            .h(22)
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .hover((sh) => sh.bg(c.selected))
                            .child(svg(I("x")).w(13).h(13).text_color(c.muted)),
                          {
                            id: "sb-search-clear",
                            role: "button",
                            label: "Clear search",
                            onClick: (_e, c2) => {
                              this.searchQuery = "";
                              this.search.set_value("");
                              if (st.ui.searchQuery) setUi({ searchQuery: "" });
                              focusActiveTerminal();
                              c2?.notify();
                            },
                          }
                        )
                      : null,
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
                        this.topScroll?.scroll_to_item?.(searchStart + next);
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
                        this.searchQuery = "";
                        this.search.set_value("");
                        if (st.ui.searchQuery) setUi({ searchQuery: "" });
                        c2.notify();
                      } else {
                        focusActiveTerminal();
                      }
                    }
                  },
                })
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
                      .w(32)
                      .h(32)
                      .flex_none()
                      .bg(projFilter ? c.hover : "#00000000")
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
                          : svg(I("list-filter")).w(16).h(16).text_color(c.muted)
                      )
                      .when(Boolean(projFilter), (dotEl) =>
                        dotEl.child(div().absolute().right(3).bottom(3).w(6).h(6).rounded_full().bg(c.accent))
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
                  icon: "folder-plus",
                  tip: shortcut("mod.open:keep-new-project")
                    ? `${t("sidebar.addProject")} (${shortcut("mod.open:keep-new-project")})`
                    : t("sidebar.addProject"),
                  size: 32,
                  iconSize: 16,
                  quiet,
                  onClick: () => openNewProjectDialog({}),
                })
              )
              .child(
                zedIconBtn(c, {
                  id: "sb-new-thread",
                  icon: "edit",
                  tip: (() => {
                    const ntKey = shortcut("mod.open:keep-new-thread");
                    return ntKey ? `${t("sidebar.newThread")} (${ntKey})` : t("sidebar.newThread");
                  })(),
                  size: 32,
                  iconSize: 16,
                  quiet,
                  onClick: () => openNewThreadDialog({}),
                })
              )
          )
          // Scrollable top thread list with P2-A Physical Ledge scroll-edge shadows
          .child(
            div()
              .id("sb-top-region")
              .relative()
              .w_full()
              .flex_1()
              .min_h(0)
              .overflow_hidden()
              .child(
                zedScrollRegion(
                  v_flex()
                    .size_full()
                    .overflow_hidden()
                    .overflow_y_scrollbar()
                    .p(0)
                    .gap(0)
                    .children(topListNode ? [topListNode] : topFlowNodes),
                  "sb-top-scroll",
                  this.topScroll,
                  {
                    trackScroll: Boolean(this.topScroll),
                    onScrollWheel: (_ev, c2) => this.scheduleScrollEdgeSync(c2),
                  }
                )
              )
              .child(
                this.renderScrollEdgeShadow(
                  c,
                  "sb-top-shadow-top",
                  "top",
                  Boolean(this._scrollEdgeState.top?.top),
                  shadowMs
                )
              )
              .child(
                this.renderScrollEdgeShadow(
                  c,
                  "sb-top-shadow-bottom",
                  "bottom",
                  Boolean(this._scrollEdgeState.top?.bottom),
                  shadowMs
                )
              )
          )
          .when(q.length === 0 && hasBottomShelves && bottomShelves.length > 0, (el) => {
            const sashMinH = fixedHeadersH;
            const sashMaxH = Math.max(fixedHeadersH, availH - Math.min(topContentH, 120));
            const curRatio = activeDockRatio ?? botBoxH / Math.max(1, availH);
            const dragPct = Math.round(Math.max(0, Math.min(100, curRatio * 100)));
            return el.child(
              v_flex()
                .id("sb-bottom-shelves")
                .relative()
                .flex_none()
                .w_full()
                .bg(c.chrome)
                .border_t(1)
                .border_color(c.border)
                .pt(1)
                .gap(0)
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
                      .child(sh.headerNode)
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
                                .overflow_hidden()
                                .when(isOpen && sh.needsScroll && Boolean(this.shelfScrolls[sh.key]), (scEl) =>
                                  scEl.overflow_y_scrollbar()
                                )
                                .gap(0)
                                .child(
                                  measureHeight(
                                    div().id(`sb-shelf-content-${sh.key}`).w_full().flex_none(),
                                    this._shelfBodyH,
                                    sh.key,
                                    // A shut shelf holds its closing snapshot or nothing: not its rows.
                                    () => Boolean(this._closed) || !isOpen
                                  )
                                    .opacity(isOpen ? 1 : 0)
                                    .transition("opacity", { duration: fadeMs, easing: "ease-out" })
                                    .child(
                                      isOpen
                                        ? buildShelfBody(sh)
                                        : closingSnap
                                          ? buildClosingShelfBody(sh.key, closingSnap)
                                          : div().id(`sb-shelf-empty-${sh.key}`).w_full().h(0)
                                    )
                                ),
                              `sb-shelf-body-${sh.key}`,
                              isOpen && sh.needsScroll ? this.shelfScrolls[sh.key] : null,
                              {
                                trackScroll: Boolean(isOpen && sh.needsScroll && this.shelfScrolls[sh.key]),
                                onScrollWheel:
                                  isOpen && sh.needsScroll ? (_ev, c2) => this.scheduleScrollEdgeSync(c2) : null,
                              }
                            )
                          )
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
                            this.renderScrollEdgeShadow(
                              c,
                              `sb-shelf-shadow-top-${sh.key}`,
                              "top",
                              isOpen && sh.needsScroll && edge.top,
                              shadowMs
                            )
                          )
                          .child(
                            this.renderScrollEdgeShadow(
                              c,
                              `sb-shelf-shadow-bottom-${sh.key}`,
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
              .pl(10)
              .bg(c.popover)
              .when(Boolean(resultMessage), (el) => el.border_t(1).border_color(c.border))
              .items_stretch()
              .justify_between()
              .gap(8)
              .transition("height", { duration: 160, easing: "ease-out" })
              .transition("opacity", { duration: 130, easing: "ease-out" })
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .items_center()
                  .child(flexTruncateText(resultMessage || "", { size: UI.fsSub, color: c.fg }))
              )
              .when(Boolean(toast), (el) =>
                el.child(
                  h_flex()
                    .flex_none()
                    .h_full()
                    .gap(0)
                    .items_stretch()
                    .when(Boolean(toast?.undoAction), (e2) =>
                      e2.child(
                        zedBtn(c, {
                          id: "sb-toast-undo",
                          label: t("common.undo"),
                          flush: true,
                          onClick: () => handleUndoToast(),
                        })
                      )
                    )
                    .child(
                      zedIconBtn(c, {
                        id: "sb-toast-x",
                        icon: "x",
                        tip: t("common.dismiss"),
                        size: UI.dlgFootH,
                        iconSize: 13,
                        flush: true,
                        onClick: () => clearToast(),
                      })
                    )
                )
              )
          )
          // Variation C Footer (38px) with Inbox / By Project mode toggle chip
          .child(
            (() => {
              const narrowFooter = this.viewW > 0 && this.viewW < 280;
              return h_flex()
                .flex_none()
                .w_full()
                .h(UI.statusH)
                .px(narrowFooter ? 6 : 10)
                .gap(narrowFooter ? 2 : 4)
                .bg(c.chrome)
                .items_center()
                .justify_between()
                .overflow_hidden()
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(narrowFooter ? 1 : 2)
                    .items_center()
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
                      footerBadgeBtn("sb-footer-prs", "git-pull-request", t("sidebar.pullRequests"), openPrCount, () =>
                        openPrsDialog({})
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
                          : t("sidebar.machines");
                        return footerBadgeBtn(
                          "sb-footer-machines",
                          "server",
                          tipText,
                          remoteMachines.length,
                          () => openSettingsDialog({ tab: "machines" }),
                          needsAttn
                        );
                      })()
                    )
                    .when(archivedCount > 0, (el) =>
                      el.child(
                        footerBadgeBtn("sb-footer-arch", "archive", t("sidebar.archivedThreads"), archivedCount, () =>
                          run("mod.open", { name: "keep-archive" })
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
                  zedInteractive(
                    div()
                      .flex_none()
                      .h(24)
                      .px(narrowFooter ? 6 : 8)
                      .bg(c.raised)
                      .flex()
                      .items_center()
                      .tooltip(t("sidebar.toggleModeTip"))
                      .text_size(UI.fsMeta)
                      .font_medium()
                      .text_color(c.muted)
                      .hover((sh) => sh.text_color(c.fg).bg(c.hover))
                      .child(s.boringSidebarEnabled ? t("sidebar.modeByProject") : t("sidebar.modeInbox")),
                    {
                      id: "sb-footer-mode",
                      role: "button",
                      label: s.boringSidebarEnabled ? t("sidebar.modeByProject") : t("sidebar.modeInbox"),
                      selected: Boolean(s.boringSidebarEnabled),
                      stopProp: true,
                      onClick: () => updateSettings({ boringSidebarEnabled: !s.boringSidebarEnabled }),
                    }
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
