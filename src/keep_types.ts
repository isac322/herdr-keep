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
  surface: Color;
  background: Color;
  popover: Color;
  raised: Color;
  hover: Color;
  selected: Color;
  active: Color;
  btnBg: Color;
  inputBg: Color;
  codeBg: Color;
  scrim: Color;
  rimTop: Color;
  floatEdge: Color;
  shadowBacking: Color;
  rowAlt: Color;
  border: Color;
  borderSubtle: Color;
  borderStrong: Color;
  focusBorder: Color;
  input: Color;
  fg: Color;
  muted: Color;
  dim: Color;
  accent: Color;
  accentText: Color;
  accentFg: Color;
  accentSurface: Color;
  accentBorder: Color;
  solid: Color;
  solidFg: Color;
  selRail: Color;
  working: Color;
  workingSurface: Color;
  workingBorder: Color;
  blocked: Color;
  blockedSurface: Color;
  blockedBorder: Color;
  done: Color;
  doneSurface: Color;
  doneBorder: Color;
  diffAdd: Color;
  diffDel: Color;
  error: Color;
  errorFg: Color;
  errorSurface: Color;
  errorBorder: Color;
  violet: Color;
  violetSurface: Color;
  indigo: Color;
  indigoSurface: Color;
  indigoSoft: Color;
  indigoBorder: Color;
  sleeping: Color;
  sleepingSurface: Color;
  switchKnob: Color;
  switchKnobOff: Color;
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
  close(): void;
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
  worktreeKeepWhen?: string;
  settledAction?: string;
  deleteAfterDays?: number;
  maxAgeDays?: number;
  [key: string]: any;
}

export type KeepUiState = Record<string, any>;
export type DormantSnapshot = Record<string, any>;

export interface SnoozePreset {
  id?: string;
  kind: "after" | "at" | string;
  minutes?: number;
  day?: number | string;
  time?: string;
  [key: string]: any;
}

export type ThreadMeta = Record<string, any>;
export type ProjectMeta = Record<string, any>;
export type KeepState = {
  threads: Record<string, ThreadMeta>;
  liveViews?: Record<string, any>;
  projects: Record<string, ProjectMeta>;
  ui: KeepUiState;
  cleanup: Record<string, any>;
  cleanupByMachine?: Record<string, any>;
  prCache: Record<string, any>;
  gitCache: Record<string, any>;
  machines: any[];
  [key: string]: any;
};

export type GitAutoFetchOverride = { mode: "inherit" | "off" } | { mode: "custom"; minutes: number };
export type SnoozeWakePolicy = "never" | "on_escalation";

export type KeepSettings = Record<string, any> & {
  gitAutoFetchMinutes?: number;
  projectGitAutoFetchOverrides?: Record<string, GitAutoFetchOverride | null>;
  snoozeWakePolicy?: SnoozeWakePolicy;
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

export type ClassifiedThread = {
  tabId: string;
  spaceId: string;
  title: string;
  agentKind: string;
  agent: AgentDef;
  isUntitled: boolean;
  promotedBranchTitle?: boolean;
  untitledSubLabel?: string | null;
  [key: string]: any;
};

export type InputFocusTrackable = InputState | null | undefined;
