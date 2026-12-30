import type { Color, Context, AsyncContext, Element } from "gpui-kit";
import type { InputState } from "gpui-base";

export type { Color, Context, AsyncContext, Element };

export type KeepCx = Context | AsyncContext;

export interface TimerProvider {
  sleep?: ((ms: number) => Promise<unknown>) | null;
  after?: ((ms: number, cb: () => void) => unknown) | null;
  isDisposed?: (() => boolean) | null;
}

export interface ScheduleTimerOpts {
  provider?: TimerProvider | null;
  onCancel?: (() => void) | null;
}

export type KeepTarget =
  | string
  | {
      machine?: string | null;
      targetCore?: string | null;
      target_core?: string | null;
    }
  | null
  | undefined;

export interface KeepSchemaRange {
  min: number;
  max: number;
}

export type KeepConnectionStatus = "disconnected" | "connecting" | "connected" | "incompatible" | "error";

export interface KeepFailureInfo {
  status: KeepConnectionStatus;
  errorCode: string;
  message: string;
}

export interface KeepClientStatusInfo {
  status: KeepConnectionStatus;
  errorCode: string | null;
  message: string | null;
  lastFailure: KeepFailureInfo | null;
  clientSchema: number;
  serverSchemaRange: KeepSchemaRange | null;
  negotiatedSchema: number | null;
  serverVersion: string | null;
  localCoreId: string | null;
  session: string;
  managedByApp: boolean;
  capabilities?: string[];
}

export interface KeepWsConfig {
  url?: string;
  host?: string;
  port?: number;
  token?: string;
}

export interface KeepSocketLike {
  read(): Promise<string | Uint8Array | null | undefined>;
  write(data: string | Uint8Array): Promise<void>;
  close(): Promise<void> | void;
}

export interface KeepTcpSocket {
  write(data: string): Promise<void>;
  read(maxBytes?: number): Promise<Uint8Array | null>;
  close(): Promise<void> | void;
}

export interface KeepClientOpts {
  session?: string;
  clientKind?: string;
  clientName?: string;
  clientVersion?: string;
  schemaVersion?: number;
  subscribeEvents?: boolean;
  readWsConfig?: () => Promise<KeepWsConfig>;
  connectSocket?: (url: string) => Promise<KeepSocketLike>;
  connectTcp?: (host: string, port: number) => Promise<KeepTcpSocket>;
  replaceSlot?: boolean;
  slotId?: string;
  autoReconnect?: boolean;
  timerProvider?: TimerProvider | null;
  onServerRequest?:
    | ((msg: { id: string; method: string; params?: Record<string, unknown> }) => void | Promise<void>)
    | null;
}

export interface KeepRpcEvent {
  type: "event";
  event?: string;
  data?: any;
  [key: string]: any;
}

export interface ThemePalette {
  isDark: boolean;
  canvas: Color;
  chrome: Color;
  /** A page that holds groups of rows, one clear step from their `popover` fill in both themes. */
  well: Color;
  surface: Color;
  background: Color;
  popover: Color;
  raised: Color;
  hover: Color;
  /** A stored choice, with `accentText` label and icon, or the current item of a list. */
  selected: Color;
  /** The track of a segmented control, and the fill of its chosen segment, with an `fg` label. */
  segTrack: Color;
  segOn: Color;
  /** The fill of a chosen chip, tab or segment that stands on the page itself: quieter, as there is no track to beat. */
  chosen: Color;
  /** An unchosen segment under the pointer. */
  segHover: Color;
  active: Color;
  btnBg: Color;
  inputBg: Color;
  scrim: Color;
  rimTop: Color;
  floatEdge: Color;
  border: Color;
  borderSubtle: Color;
  borderStrong: Color;
  /** Dividers and card outlines drawn on `popover`; `borderSubtle` is for canvas and chrome. */
  ruleOnPopover: Color;
  focusBorder: Color;
  input: Color;
  /** The fill of a text field that sits on `chrome`, where `inputBg` would not show. */
  inputOnChrome: Color;
  fg: Color;
  muted: Color;
  dim: Color;
  /** Text and icon of a control that cannot be used now. `dim` is metadata. */
  disabled: Color;
  accent: Color;
  accentText: Color;
  accentFg: Color;
  accentSurface: Color;
  accentBorder: Color;
  solid: Color;
  solidFg: Color;
  /** The line of the open thread when the user picked the "Bar" selection indicator. */
  selRail: Color;
  working: Color;
  workingSurface: Color;
  blocked: Color;
  blockedSurface: Color;
  blockedBorder: Color;
  done: Color;
  doneSurface: Color;
  diffAdd: Color;
  diffDel: Color;
  error: Color;
  errorFg: Color;
  errorSurface: Color;
  violet: Color;
  violetSurface: Color;
  indigo: Color;
  indigoSurface: Color;
  indigoSoft: Color;
  sleeping: Color;
  sleepingSurface: Color;
}

export interface ViewScope {
  readonly closed: boolean;
  readonly cleanupCount: number;
  track<T extends () => void>(fn: T): T;
  spawn(
    fn: (cx: AsyncContext, isClosed: () => boolean) => Promise<void>,
    onError?: ((err: unknown, cx: AsyncContext) => void) | null
  ): unknown;
  after(delayMs: number, fn: () => void, cxOverride?: KeepCx | null): () => void;
  notify(targetCx?: KeepCx | null): void;
  /**
   * Runs `handler` for every command sent to this mod. It runs inside a hidden child view, so it may only move
   * focus, set fields and use the `cx` it is given: an InputState made there would report to that child.
   */
  onCommand(handler: (cmd: string, cx: AsyncContext) => void): void;
  /** Return the result from the mod's `close()`: the host then waits for the daemon socket to finish closing. */
  close(): void | Promise<void>;
}

export interface NormalizedKey {
  key: string;
  control: boolean;
  alt: boolean;
  shift: boolean;
  platform: boolean;
  hasModifier: boolean;
  unmodified: boolean;
}

export interface PopupPressState {
  triggerId: string;
  at: number;
  wasOpen: boolean;
  wasClosedAt?: number;
  bounds?: any;
}

export interface ActivePopupState {
  open: boolean;
  triggerId: string | null;
  overlayId: string | null;
  reason?: string;
  closedAt?: number;
}

export interface WorktreeCleanupRule {
  mode: "inherit" | "off" | "custom" | string;
  worktreeOnDelete?: boolean;
  worktreeOnClose?: boolean;
  worktreeOnMerge?: boolean;
  worktreeUnchanged?: boolean;
  worktreeSettledAfterDays?: number | null;
  worktreeKeepWhen?: string;
  settledAction?: string;
  deleteAfterDays?: number;
  maxAgeDays?: number;
  [key: string]: any;
}

export type KeepUiState = Record<string, any>;

export type SessionShelf = "active" | "pinned" | "snoozed" | "settled" | "archived";
export type SessionResidency = "live" | "unloaded";
export type AttentionKind = "pending_approval" | "awaiting_input" | "failed" | "woke" | "plan_ready";
export type AttentionSource = "self" | "child" | "snooze";

export type WakeOrigin =
  { kind: "timer_expired"; snoozedAt: number; untilMs: number } | { kind: "escalated"; trigger: string };

export interface WakeSignalView {
  seq: number;
  origin: WakeOrigin;
  wokeAtMs: number;
}

export interface SessionAttention {
  kind: AttentionKind;
  source: AttentionSource;
  urgencyRank: number;
  elevatesInActive: boolean;
  sinceMs?: number | null;
  message?: string | null;
  childAddress?: string | null;
}

export interface ChildAgentView {
  /**
   * As this app's Core names it: bare on this machine, `machine/id` on another. On an unresolved
   * machine, a key that names no other terminal here.
   */
  address: string;
  parent?: string | null;
  rootTabId: string;
  /** As the thread's own daemon names it: child RPCs to that daemon take this one. */
  wireAddress?: string | null;
  name: string;
  agent: string;
  cwd: string;
  projectName?: string | null;
  branch?: string | null;
  /** The machine that runs the child, which need not be the thread's: null here, or `UNRESOLVED_MACHINE`. */
  machine?: string | null;
  /** Core id of that machine, sent when it is not the thread's. */
  coreId?: string | null;
  isCrossProject?: boolean;
  isCrossWorktree?: boolean;
  status: string;
  statusKind?: string | null;
  statusMsg?: string | null;
  termState: string;
  depth?: number;
  createdMs?: number | null;
  isDetached?: boolean;
  title?: string | null;
  [key: string]: any;
}

export interface ChildrenRollup {
  total: number;
  working: number;
  attention: number;
  failed: number;
  done: number;
  idle: number;
  highestStatus: string;
  highestStatusKind?: string | null;
  highestStatusMsg?: string | null;
  hasActive: boolean;
  hasCrossProject: boolean;
  items: ChildAgentView[];
}

export interface SessionGuards {
  canArchive: boolean;
  canAutoUnload: boolean;
  canAutoSettle: boolean;
  archiveBlockedReason?: string | null;
  settleNeedsCascadeConfirm: boolean;
  activeChildCount: number;
}

export interface TrackedPr {
  repo: string;
  branch: string;
  number?: number | null;
  state?: "OPEN" | "MERGED" | "CLOSED" | null;
  title?: string;
  url?: string | null;
  isDraft?: boolean;
  additions?: number;
  deletions?: number;
  lastPushedAt?: number;
  causedSettleAt?: number | null;
}

export interface SecondaryPaneSnapshot {
  paneId?: string | null;
  slot?: number;
  weight?: number;
  agent: string;
  cwd: string;
  shell?: string | null;
  title?: string | null;
  transcriptId?: string | null;
  transcriptFile?: string | null;
}

export interface SessionSnapshot {
  tabId?: string;
  spaceId?: string | null;
  agent: string;
  machine?: string | null;
  transcriptId?: string | null;
  pendingTranscriptId?: string | null;
  pendingTranscriptCheckedAt?: number | null;
  transcriptFile?: string | null;
  transcriptFileExists?: boolean;
  cwd: string;
  branch?: string | null;
  isScratch?: boolean;
  title: string;
  capturedAt?: number;
  previewLines?: string[];
  secondaryPanes?: SecondaryPaneSnapshot[];
  paneLayout?: Record<string, any> | null;
  [key: string]: any;
}

export interface AgentRuntimeInfo {
  agent: string;
  installed: boolean;
  version?: string | null;
  providers: string[];
  defaultModel?: string | null;
  mcpServers: string[];
}

export interface HandoffLineage {
  lineageId?: string | null;
  fromMachine: string;
  fromTabId: string;
  fromWorktree: string;
  toMachine?: string | null;
  /** Names differ between machines, and change. Older daemons leave it out: see `movedTo`. */
  toCoreId?: string | null;
  toTabId?: string | null;
  method: string;
  movedAtMs: number;
}

export interface HandoffBanner {
  tone: "done" | "info" | string;
  method: string;
  fromMachine: string;
  fromCoreId?: string | null;
  toMachine: string;
  fallbackReason?: string | null;
  dismissed: boolean;
}

export interface HandoffLogEntry {
  atMs: number;
  level: string;
  text: string;
}

export interface HandoffIssue {
  severity: "block" | "warn" | "info" | string;
  code: string;
  title: string;
  detail: string;
}

export interface HandoffGitignoredCandidate {
  path: string;
  sizeBytes: number;
  sensitive: boolean;
  selected: boolean;
}

export interface HandoffPreflightReport {
  srcTabId: string;
  srcMachine: string;
  targetMachine: string;
  targetOnline: boolean;
  agent: string;
  targetAgent: string;
  isBusy: boolean;
  busyChildren: number;
  canMove: boolean;
  willFallback: boolean;
  fallbackReason?: string | null;
  estimatedBytes: number;
  mode: string;
  sourceDisposition: string;
  codeScope: string;
  targetCwdPreview: string;
  reuseWorktree: boolean;
  issues: HandoffIssue[];
  gitignoredCandidates: HandoffGitignoredCandidate[];
  targetInstalledAgents?: AgentRuntimeInfo[];
}

export interface HandoffTransferView {
  id: string;
  srcTabId: string;
  srcSpaceId: string;
  srcMachine: string;
  /** Set when the source is another machine than the daemon's own. Older daemons leave it out. */
  srcCoreId?: string | null;
  targetMachine: string;
  /** Set when the target is another machine than the daemon's own. Older daemons leave it out. */
  targetCoreId?: string | null;
  targetTabId?: string | null;
  targetSpaceId?: string | null;
  targetCwd?: string | null;
  agent: string;
  targetAgent: string;
  title: string;
  branch?: string | null;
  mode: string;
  method: string;
  status: string;
  stageIdx: number;
  stagePct: number;
  usedFallback: boolean;
  fallbackReason?: string | null;
  commitLocked: boolean;
  targetRollbackUnconfirmed?: boolean;
  pendingSourceFinalize?: unknown | null;
  bytesSent: number;
  bytesTotal: number;
  startedAtMs: number;
  updatedAtMs: number;
  failReason?: string | null;
  logs: HandoffLogEntry[];
  /** Set by the client: the peer whose daemon runs it, or null for the own daemon. */
  owner?: string | null;
}

export type SessionHandoffMode = "auto" | "native_only" | "handoff_only" | "offline_summary";
export type SessionHandoffDisposition = "settle_unload" | "archive" | "keep_live";
export type SessionHandoffCodeScope = "working_tree" | "committed_only";
export type SessionHandoffGitignoredPolicy = "prompt" | "exclude";

export interface SessionHandoffSettings {
  mode: SessionHandoffMode;
  sourceDisposition: SessionHandoffDisposition;
  codeScope: SessionHandoffCodeScope;
  crossAgentFallback: boolean;
  gitignoredPolicy: SessionHandoffGitignoredPolicy;
  gitignoredPatterns: string[];
}

export type DormantSnapshot = SessionSnapshot;

export interface SessionView {
  id: string;
  spaceId: string;
  machine?: string | null;
  revision: number;
  liveEpoch: number;
  title: string;
  titleSource: "auto" | "manual";
  jsonlTitle: string;
  shelf: SessionShelf;
  residency: SessionResidency;
  pinnedAt?: number | null;
  settledAt?: number | null;
  settledReason?: string | null;
  settledWhileWorking: boolean;
  snoozedAt?: number | null;
  snoozedUntil?: number | null;
  archivedAt?: number | null;
  unloadedAt?: number | null;
  snapshot?: SessionSnapshot | null;
  ownActivity: string;
  effectiveActivity: string;
  isWorkingEffective: boolean;
  hasBusyPane: boolean;
  statusKind?: string | null;
  statusMsg?: string | null;
  statusProgress?: number | null;
  workingSince?: number | null;
  workingLeftAt?: number | null;
  awaitingChildrenSince?: number | null;
  wake?: WakeSignalView | null;
  unread: boolean;
  seenTurn: number;
  lastTurn: number;
  turnStarts: number;
  primaryAttention?: SessionAttention | null;
  lastKnownAgent?: string | null;
  liveAgent?: string | null;
  transcriptId?: string | null;
  transcriptFile?: string | null;
  agentStartedAtMs?: number | null;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  children: ChildrenRollup;
  recentFailedChildren: ChildAgentView[];
  detachedFromTab?: string | null;
  detachedTerminal?: string | null;
  guards: SessionGuards;
  trackedPrs?: TrackedPr[] | null;
  handoffLineage?: HandoffLineage | null;
  handoffBanner?: HandoffBanner | null;
  resuming?: any;
  unloading?: boolean;
  checkingResult?: boolean;
  [key: string]: any;
}

export type PendingIntent =
  | { kind: "pin"; pinned: boolean }
  | { kind: "settle"; settled: boolean; reason?: string | null }
  | { kind: "snooze"; untilMs: number }
  | { kind: "wake" }
  | { kind: "dismiss_woke" }
  | { kind: "await_children"; awaiting: boolean }
  | { kind: "mark_unread"; unread: boolean; seenTurn?: number }
  | { kind: "archive"; archived: boolean }
  | { kind: "rename"; title: string | null }
  | { kind: "delete" }
  | { kind: "unload" }
  | { kind: "resume" };

export interface SnoozePreset {
  id?: string;
  kind: "after" | "at" | string;
  minutes?: number;
  day?: number | string;
  time?: string;
  [key: string]: any;
}

export type ProjectMeta = Record<string, any>;

export interface GitInfoRecord {
  cwd: string;
  canonicalCwd?: string | null;
  machine?: string | null;
  checkedAt: number;
  isGit: boolean;
  root: string;
  commonDir?: string | null;
  branch?: string | null;
  isWorktree: boolean;
  dirty: boolean;
  aheadCount: number;
  aheadKnown: boolean;
  repoIdentity?: string | null;
  remoteUrl?: string | null;
  remoteForge?: string | null;
  remoteSlug?: string | null;
  defaultBranch?: string | null;
  [key: string]: any;
}

export interface PrInfoRecord {
  root: string;
  branch: string;
  machine?: string | null;
  checkedAt: number;
  none: boolean;
  number?: number | null;
  title?: string | null;
  url?: string | null;
  state?: string | null;
  isDraft?: boolean | null;
  headRefName?: string | null;
  baseRefName?: string | null;
  additions?: number | null;
  deletions?: number | null;
  [key: string]: any;
}

export type KeepState = {
  sessions: Record<string, SessionView>;
  projects: Record<string, ProjectMeta>;
  ui: KeepUiState;
  cleanup: Record<string, any>;
  cleanupByMachine?: Record<string, any>;
  prCache: Record<string, any>;
  gitCache: Record<string, any>;
  machines: any[];
  activeHandoffs?: Record<string, HandoffTransferView>;
  [key: string]: any;
};

export type GitAutoFetchOverride = { mode: "inherit" | "off" } | { mode: "custom"; minutes: number };
export type SnoozeWakePolicy = "never" | "on_escalation";
/** "auto": a parent whose turn ends while a child is still working waits for its children; "manual": per-thread via the context menu. */
export type ChildAwaitMode = "auto" | "manual";
export type SubtabsPlacement = "auto" | "header" | "overlay";
export type FileOpenMode = "full" | "split";

export type KeepSettings = Record<string, any> & {
  uxCompactRows?: boolean;
  uxCompactShelfRows?: boolean;
  subtabsPlacement?: SubtabsPlacement;
  fileOpenMode?: FileOpenMode;
  sidebarAutoSettleOnMerge?: boolean;
  sidebarAutoSettleAfterDays?: any;
  sidebarAutoSettleKeepPullRequests?: boolean;
  snoozePresets?: SnoozePreset[];
  snoozeWakePolicy?: SnoozeWakePolicy;
  childAwaitMode?: ChildAwaitMode;
  worktreeCleanup?: any;
  projectCleanupOverrides?: Record<string, any>;
  gitAutoFetchMinutes?: number;
  projectGitAutoFetchOverrides?: Record<string, GitAutoFetchOverride | null>;
  sessionHandoff?: SessionHandoffSettings;
  projectHandoffOverrides?: Record<string, Partial<SessionHandoffSettings> | null>;
  settledThreadCleanupAction?: string;
  unloadSettledWhenIdle?: boolean;
  unloadGraceSeconds?: any;
  unloadSnoozedWhenIdle?: boolean;
  autoResumeOnUnsettle?: boolean;
  projectOrder?: string[];
  prPollSeconds?: any;
  workingHysteresisMs?: any;
  projectsBaseDir?: string;
  worktreeBaseDir?: string;
  scratchBaseDir?: string;
  pinnedAgentsByMachine?: Record<string, string[]>;
  seenInstalledAgentsByMachine?: Record<string, string[]>;
};
export type DaemonStatus = KeepClientStatusInfo & Record<string, any>;
export type DaemonPeer = Record<string, any>;
export interface AgentDef {
  id: string;
  name: string;
  icon: string;
  tint: boolean;
  color: Color | null;
  tile?: Color;
}

export interface ResolvedMachineAgent extends AgentDef {
  installed: boolean;
  pinned: boolean;
  pinIndex: number;
  run?: string[] | null;
}

export type ResolvedSession = {
  tabId: string;
  spaceId: string;
  title: string;
  agentKind: string;
  agent: AgentDef;
  isUntitled: boolean;
  promotedBranchTitle?: boolean;
  untitledSubLabel?: string | null;
  ownActivity: string;
  isOwnBlocked: boolean;
  isAwaitingChildren?: boolean;
  canAwaitChildren?: boolean;
  settled?: boolean;
  snoozedActive?: boolean;
  archived?: boolean;
  isWorkingNow?: boolean;
  unread?: boolean;
  primaryAttention?: SessionAttention | null;
  session: SessionView;
  [key: string]: any;
};

export type InputFocusTrackable = InputState | null | undefined;

export type QaNodeRole =
  | "button"
  | "input"
  | "editor"
  | "toggle"
  | "segment"
  | "stepper"
  | "row"
  | "pill"
  | "tab"
  | "scroll"
  | "list"
  | "modal"
  | "region"
  | "text"
  | "custom";

export type UiActionSource = "agent" | "user";

export interface UiActionMeta {
  source: UiActionSource;
  cx?: KeepCx | Record<string, any> | null;
  ev?: any;
  allowConfirm?: boolean;
  revealHover?: boolean;
  delta?: number;
  fromKey?: string;
  toKey?: string;
  after?: boolean;
}

export type UiAllowDecision = { ok: true } | { ok: false; code: string; message: string };

export type UiAllowFn<S = Record<string, any>> = (
  action: string,
  payload: any,
  state: S,
  meta: UiActionMeta
) => UiAllowDecision | boolean | string | null | undefined;

export interface UiPrimitiveInstance<
  S extends Record<string, any> = Record<string, any>,
  A extends Record<string, any> = Record<string, any>,
> {
  readonly id: string;
  readonly component: string;
  readonly role: QaNodeRole;
  readonly state: S;
  readonly api: A;
  allow(action: string, payload: any, meta: UiActionMeta): UiAllowDecision;
  invoke(
    action: string,
    payload: any,
    meta: UiActionMeta
  ): { ok: boolean; result?: unknown; error?: { code: string; message: string } };
  toQaNode(): QaNodeInput;
}

export type QaActionKind =
  | "click"
  | "double_click"
  | "right_click"
  | "middle_click"
  | "hover"
  | "focus"
  | "blur"
  | "type"
  | "clear"
  | "key"
  | "toggle"
  | "select"
  | "scroll_to"
  | "scroll_to_item"
  | "set_value"
  | "set_checked"
  | "expand"
  | "collapse"
  | "step"
  | "reorder"
  | "begin_edit"
  | "commit_edit"
  | "cancel_edit"
  | "open"
  | "close"
  | "dismiss";

export interface QaNodeHandlers {
  onClick?: ((ev: any, cx: any) => void) | null;
  onDoubleClick?: ((ev: any, cx: any) => void) | null;
  onRightClick?: ((ev: any, cx: any) => void) | null;
  onMiddleClick?: ((ev: any, cx: any) => void) | null;
  onHover?: ((hovered: boolean, cx: any) => void) | null;
  onFocus?: ((cx: any) => void) | null;
  onBlur?: ((cx: any) => void) | null;
  onType?: ((text: string, cx: any, opts?: { replace?: boolean }) => void) | null;
  onClear?: ((cx: any) => void) | null;
  onKey?: ((key: string, cx: any) => void) | null;
  onToggle?: ((next: boolean | undefined, cx: any) => void) | null;
  onSelect?: ((value: string | number | boolean | undefined, cx: any) => void) | null;
  onScrollTo?: ((offset: number, cx: any) => void) | null;
  onScrollToItem?: ((index: number, itemKey: string | undefined, cx: any) => void) | null;
}

export interface QaNodeInput {
  id: string;
  role: QaNodeRole;
  component?: string;
  parentId?: string | null;
  label?: string | null;
  value?: string | boolean | number | null;
  placeholder?: string | null;
  enabled?: boolean;
  visible?: boolean;
  focused?: boolean;
  checked?: boolean;
  selected?: boolean;
  modal?: boolean;
  hoverParentId?: string | null;
  requiresHover?: boolean;
  confirmRequired?: boolean;
  actions?: QaActionKind[];
  meta?: Record<string, unknown>;
  handlers?: QaNodeHandlers;
  primitive?: UiPrimitiveInstance | null;
}

export interface QaNodeSnapshot {
  ref: string;
  id: string;
  instanceId: string;
  mod: string;
  role: QaNodeRole;
  component?: string;
  parentId?: string;
  label?: string;
  value?: string | boolean | number;
  placeholder?: string;
  enabled: boolean;
  visible: boolean;
  inert: boolean;
  collapsed: boolean;
  focused: boolean;
  checked?: boolean;
  selected?: boolean;
  modal?: boolean;
  hoverParentId?: string;
  requiresHover?: boolean;
  confirmRequired?: boolean;
  actions: QaActionKind[];
  meta?: Record<string, unknown>;
}

export interface QaFrameCollector {
  readonly instanceId: string;
  readonly modName: string;
  register(node: QaNodeInput): void;
  pushInert(inert: boolean): void;
  popInert(): void;
  pushCollapsed(collapsed: boolean): void;
  popCollapsed(): void;
  pushHoverParent(parentId: string | null): void;
  popHoverParent(): void;
  pushParent?(parentId: string | null): void;
  popParent?(): void;
}

export interface QaBridgePeerMeta {
  instanceId: string;
  mod: string;
  slot?: string | null;
  overlay?: string | null;
  modal?: boolean;
  visible?: boolean;
  treeVersion?: number;
  renderEpoch?: number;
  focused?: boolean;
  busy?: boolean;
}

export interface QaBridgeIncomingRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface QaBridgeTransport {
  connect(meta: QaBridgePeerMeta, onRequest: (req: QaBridgeIncomingRequest) => Promise<unknown>): void;
  sendState(patch: Partial<QaBridgePeerMeta>): void;
  sendEvent(kind: string, data?: Record<string, unknown>): void;
  dispose(): void;
}

export interface QaBridgeViewOpts {
  modName?: string;
  instanceId?: string;
  slot?: string | null;
  overlay?: string | null;
  modal?: boolean;
  visible?: boolean;
  autoReconnect?: boolean;
  qaTransport?: QaBridgeTransport | null;
  bridgeSession?: string;
}

export interface QaActParams {
  ref?: string;
  instance?: string;
  id?: string;
  action: QaActionKind;
  text?: string;
  key?: string;
  value?: string | number | boolean;
  index?: number;
  itemKey?: string;
  replace?: boolean;
  forceStale?: boolean;
  allowConfirm?: boolean;
  revealHover?: boolean;
  source?: "agent" | "user";
  delta?: number;
  fromKey?: string;
  toKey?: string;
  after?: boolean;
}

export interface QaActResult {
  ok: boolean;
  ref?: string;
  id?: string;
  treeVersion?: number;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface QaQueryParams {
  id?: string;
  role?: QaNodeRole | string;
  textContains?: string;
  state?: string;
  visible?: boolean;
  enabled?: boolean;
  limit?: number;
}

export interface QaSnapshotResult {
  instanceId: string;
  mod: string;
  slot?: string | null;
  overlay?: string | null;
  modal: boolean;
  visible: boolean;
  treeVersion: number;
  renderEpoch: number;
  frameRenderMs: number;
  nodes: QaNodeSnapshot[];
  duplicateIds?: string[];
}

export interface QaBridgeSessionLike {
  readonly collector: QaFrameCollector;
  readonly treeVersion: number;
  readonly renderEpoch: number;
  readonly lastFrameMs: number;
  beginFrame(): void;
  endFrame(elapsedMs: number): void;
  setMeta(patch: Partial<QaBridgePeerMeta>): void;
  emitEvent(kind: string, data?: Record<string, unknown>): void;
  dispose(): void;
}
