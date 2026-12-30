// Layout-agnostic, schema-versioned WebSocket SDK for herdr-keepd.
// Usable by any Herdr mod/layout, or from CLI/test harnesses via injected transport hooks.

import { WebSocket } from "websocket";
import * as fs from "fs/promises";
import { home } from "herdr";
import { CLIENT_RELEASE_VERSION, CLIENT_SCHEMA_VERSION } from "./keep_schema_version.ts";
import type {
  KeepClientOpts,
  KeepClientStatusInfo,
  KeepFailureInfo,
  KeepRpcEvent,
  KeepSchemaRange,
  KeepSocketLike,
  KeepTarget,
  KeepTcpSocket,
  KeepWsConfig,
  ScheduleTimerOpts,
  TimerProvider,
} from "./keep_types.ts";

export { CLIENT_SCHEMA_VERSION, CLIENT_RELEASE_VERSION };
export type {
  KeepClientOpts,
  KeepClientStatusInfo,
  KeepFailureInfo,
  KeepRpcEvent,
  KeepSchemaRange,
  KeepSocketLike,
  KeepTarget,
  KeepTcpSocket,
  KeepWsConfig,
  ScheduleTimerOpts,
  TimerProvider,
};

const SLOW_RETRY_INCOMPATIBLE_MS = 15000;
const MIN_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 10000;
const DEFAULT_RPC_TIMEOUT_MS = 15000;
// Reads the daemon can run twice with no effect. Only these are sent again after a closed socket; any
// other request fails, with `notSent` when its frame never reached write(), and the caller decides.
const IDEMPOTENT_RPC_METHODS = new Set([
  "protocol.describe",
  "state.snapshot",
  "sync.since",
  "fs.stat",
  "fs.dirs",
  "fs.files",
  "fs.read",
  "fs.repos",
  "fs.branches",
  "fs.diff",
  "env.probe_agents",
  "pr.list",
]);
const TCP_READ_CHUNK_BYTES = 65536;
const WS_MAX_INFLIGHT_RPCS = 4;
const WS_MAX_INFLIGHT_PER_TARGET = 2;
const TCP_UNSUPPORTED_TTL_MS = 60_000;

type TcpConnectFn = (host: string, port: number) => Promise<KeepTcpSocket>;
type Utf8DecoderFn = (bytes: Uint8Array) => string;

let _cachedNetConnect: TcpConnectFn | null | undefined;
let _cachedUtf8Decoder: Utf8DecoderFn | null | undefined;

function isBunRuntime(): boolean {
  try {
    const p = (globalThis as Record<string, any>).process;
    return Boolean(p && typeof p === "object" && p.versions?.bun);
  } catch {
    return false;
  }
}

async function resolveDynamicNetConnect(): Promise<TcpConnectFn | null> {
  if (_cachedNetConnect !== undefined) return _cachedNetConnect;
  if (isBunRuntime()) {
    _cachedNetConnect = null;
    return null;
  }
  try {
    const mod = await import("net");
    _cachedNetConnect = typeof mod?.connect === "function" ? (mod.connect as TcpConnectFn) : null;
  } catch {
    _cachedNetConnect = null;
  }
  return _cachedNetConnect;
}

async function resolveDynamicUtf8Decoder(): Promise<Utf8DecoderFn | null> {
  if (_cachedUtf8Decoder !== undefined) return _cachedUtf8Decoder;
  try {
    const mod = await import("buffer");
    const Buf = mod?.Buffer;
    _cachedUtf8Decoder =
      typeof Buf?.from === "function" ? (bytes: Uint8Array) => Buf.from(bytes).toString("utf8") : null;
  } catch {
    _cachedUtf8Decoder = null;
  }
  return _cachedUtf8Decoder;
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function parseLoopbackHostPort(url: string): { host: string; port: number } | null {
  const m = /^ws:\/\/(\[::1\]|127\.0\.0\.1|localhost):(\d+)(?:\/|$)/i.exec(String(url || "").trim());
  if (!m) return null;
  const host = m[1] === "[::1]" ? "::1" : m[1];
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function isInterruptedError(err: any): boolean {
  if (!err) return false;
  if (err.code === "EINTR") return true;
  const msg = String(err.message || err || "");
  return /interrupted|eintr/i.test(msg);
}

type LiveTimerResolver = () => TimerProvider | Array<TimerProvider | null | undefined> | null | undefined;

let _defaultTimerProvider: TimerProvider | null = null;
let _liveTimerResolver: LiveTimerResolver | null = null;

/**
 * Registers the active mod runtime timer provider ({ sleep, after }) for environments without global setTimeout.
 */
export function setDefaultTimerProvider(provider: TimerProvider | null): void {
  _defaultTimerProvider = provider || null;
}

export function getDefaultTimerProvider(): TimerProvider | null {
  return _defaultTimerProvider;
}

/**
 * Registers a callback returning active fallback timer providers from mounted mod scopes.
 */
export function registerLiveTimerResolver(fn: LiveTimerResolver | null): void {
  _liveTimerResolver = typeof fn === "function" ? fn : null;
}

function isProviderDisposed(p: TimerProvider | null | undefined): boolean {
  return Boolean(p && typeof p.isDisposed === "function" && p.isDisposed());
}

function collectLiveProviders(preferred: TimerProvider | null = null): TimerProvider[] {
  const out: TimerProvider[] = [];
  const add = (p: TimerProvider | null | undefined): void => {
    if (!p || isProviderDisposed(p)) return;
    if (typeof p.after !== "function" && typeof p.sleep !== "function") return;
    if (!out.includes(p)) out.push(p);
  };
  add(preferred);
  add(_defaultTimerProvider);
  if (_liveTimerResolver) {
    try {
      const extras = _liveTimerResolver();
      if (Array.isArray(extras)) {
        for (const p of extras) add(p);
      } else {
        add(extras);
      }
    } catch {}
  }
  return out;
}

export function hasLiveTimerProvider(provider: TimerProvider | null = null): boolean {
  if (collectLiveProviders(provider).length > 0) return true;
  return typeof globalThis !== "undefined" && typeof (globalThis as Record<string, unknown>).setTimeout === "function";
}

/**
 * Schedules a cancellable one-shot timer without assuming global setTimeout/clearTimeout exist.
 * On p.sleep rejection (e.g. pane reload), falls back across remaining live providers without 0ms spin.
 */
export function scheduleSafeTimer(
  delayMs: number,
  fn: () => void,
  optsOrProvider: ScheduleTimerOpts | TimerProvider | null = null
): () => void {
  const ms = Math.max(0, Number(delayMs) || 0);
  const isOpts = Boolean(
    optsOrProvider &&
      typeof optsOrProvider === "object" &&
      ("provider" in optsOrProvider || "onCancel" in optsOrProvider)
  );
  const optsObj = isOpts ? (optsOrProvider as ScheduleTimerOpts) : null;
  const initialProvider = optsObj ? optsObj.provider || null : (optsOrProvider as TimerProvider | null);
  const onCancel = optsObj && typeof optsObj.onCancel === "function" ? optsObj.onCancel : null;

  let cancelled = false;
  let activeCancel: (() => void) | null = null;
  const exhausted = new Set<TimerProvider>();

  const scheduleAttempt = (waitMs: number, preferred: TimerProvider | null): boolean => {
    if (cancelled) return true;
    const delay = Math.max(0, Number(waitMs) || 0);
    const candidates = collectLiveProviders(preferred).filter((p) => !exhausted.has(p));

    for (const p of candidates) {
      if (typeof p.after === "function") {
        try {
          let localCancelled = false;
          const handle = p.after(delay, () => {
            if (!cancelled && !localCancelled) fn();
          }) as { cancel?: () => void } | null | undefined;
          activeCancel = () => {
            localCancelled = true;
            try {
              handle?.cancel?.();
            } catch {}
          };
          return true;
        } catch {
          exhausted.add(p);
          continue;
        }
      }
      if (typeof p.sleep === "function") {
        try {
          let localCancelled = false;
          const startedAt = Date.now();
          Promise.resolve(p.sleep(delay)).then(
            () => {
              if (!cancelled && !localCancelled) fn();
            },
            () => {
              if (cancelled || localCancelled) return;
              exhausted.add(p);
              const elapsed = Math.max(0, Date.now() - startedAt);
              const remaining = Math.max(0, delay - elapsed);
              if (!scheduleAttempt(remaining, null)) {
                cancelled = true;
                try {
                  onCancel?.();
                } catch {}
              }
            }
          );
          activeCancel = () => {
            localCancelled = true;
          };
          return true;
        } catch {
          exhausted.add(p);
        }
      }
    }

    const g = typeof globalThis !== "undefined" ? (globalThis as Record<string, any>) : null;
    if (g && typeof g.setTimeout === "function") {
      let id: unknown;
      try {
        id = g.setTimeout(() => {
          if (!cancelled) fn();
        }, delay);
      } catch {
        // The host defines a setTimeout that only throws.
        return false;
      }
      activeCancel = () => {
        if (typeof g.clearTimeout === "function") {
          g.clearTimeout(id);
        }
      };
      return true;
    }

    return false;
  };

  if (!scheduleAttempt(ms, initialProvider)) {
    try {
      onCancel?.();
    } catch {}
  }

  return () => {
    cancelled = true;
    try {
      activeCancel?.();
    } catch {}
  };
}

export async function closeSocketWithTimeout(
  ws: KeepSocketLike | null | undefined,
  timeoutMs = 500,
  provider: TimerProvider | null = null
): Promise<void> {
  if (!ws || typeof ws.close !== "function") return;
  try {
    const p = ws.close();
    if (!p || typeof (p as Promise<unknown>).then !== "function") return;
    if (!hasLiveTimerProvider(provider)) {
      await Promise.race([(p as Promise<unknown>).catch(() => {}), Promise.resolve()]);
      return;
    }
    let cancelTimer: (() => void) | null = null;
    try {
      await Promise.race([
        (p as Promise<unknown>).catch(() => {}),
        new Promise<void>((resolve) => {
          cancelTimer = scheduleSafeTimer(timeoutMs, resolve, { provider, onCancel: resolve });
        }),
      ]);
    } finally {
      (cancelTimer as (() => void) | null)?.();
    }
  } catch {}
}

export function defaultWsJsonPath(session = "default"): string {
  const h = typeof home === "function" ? String(home() || "").replace(/[\\/]+$/, "") : "";
  const sess = String(session || "default").trim() || "default";
  return `${h}/.local/state/herdr-keepd/${sess}/ws.json`;
}

export async function defaultReadWsConfig(session = "default"): Promise<KeepWsConfig> {
  const path = defaultWsJsonPath(session);
  const raw = await fs.readFile(path, "utf8");
  return JSON.parse(raw) as KeepWsConfig;
}

function decodeUtf8BytesFallback(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b1 = bytes[i++];
    if (b1 < 0x80) {
      out += String.fromCharCode(b1);
    } else if ((b1 & 0xe0) === 0xc0 && i < len) {
      const b2 = bytes[i++];
      if ((b2 & 0xc0) === 0x80) {
        const cp = ((b1 & 0x1f) << 6) | (b2 & 0x3f);
        out += cp >= 0x80 ? String.fromCharCode(cp) : "\ufffd";
      } else {
        out += "\ufffd";
      }
    } else if ((b1 & 0xf0) === 0xe0 && i + 1 < len) {
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      if ((b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
        const cp = ((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        out += cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff) ? String.fromCharCode(cp) : "\ufffd";
      } else {
        out += "\ufffd";
      }
    } else if ((b1 & 0xf8) === 0xf0 && i + 2 < len) {
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const b4 = bytes[i++];
      if ((b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80 && (b4 & 0xc0) === 0x80) {
        let cp = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          cp -= 0x10000;
          out += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
        } else {
          out += "\ufffd";
        }
      } else {
        out += "\ufffd";
      }
    } else {
      out += "\ufffd";
    }
  }
  return out;
}

function decodeMessageText(raw: string | Uint8Array | unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) {
    if (typeof TextDecoder === "function") {
      return new TextDecoder().decode(raw);
    }
    return decodeUtf8BytesFallback(raw);
  }
  return String(raw ?? "");
}

const TARGET_FIELD_ALIAS = { target_core: "targetCore", machine: "on" } as const;

function readTargetField(fields: Record<string, unknown>, key: keyof typeof TARGET_FIELD_ALIAS): string {
  // Undefined fields are omitted on the wire; an explicit null takes precedence over the alias.
  const value = fields[key] === undefined ? fields[TARGET_FIELD_ALIAS[key]] : fields[key];
  return typeof value === "string" ? value.trim() : "";
}

function toTargetParams(target: KeepTarget): Record<string, string> {
  if (!target) return {};
  if (typeof target === "string") {
    return target === "local" ? {} : { machine: target };
  }
  if (typeof target === "object") {
    const out: Record<string, string> = {};
    const core = target.target_core?.trim() || target.targetCore?.trim();
    const machine = target.machine?.trim();
    if (core) out.target_core = core;
    if (machine) out.machine = machine;
    return out;
  }
  return {};
}

export class KeepClientError extends Error {
  code: string;
  details: any;
  /** True only when the request frame never reached `write()`, so the daemon cannot have run it. */
  notSent: boolean;

  constructor(code: string, message?: string | null, details: any = null) {
    super(message || code);
    this.name = "KeepClientError";
    this.code = code || "client_error";
    this.details = details;
    this.notSent = details?.not_sent === true;
  }
}

function isClosedSocketError(err: any): boolean {
  if (!err) return false;
  if (err.code === "disconnected") return true;
  const msg = String(err.message || err || "");
  return /websocket.*closed|connection.*closed|actor stopped|broken pipe|connection reset|socket closed|timed out|\beof\b/i.test(
    msg
  );
}

function wsUrlFromCfg(cfg: KeepWsConfig | null | undefined): string {
  return cfg?.url || `ws://${cfg?.host || "127.0.0.1"}:${cfg?.port}/ws`;
}

function endpointKeyFromCfg(cfg: KeepWsConfig | null | undefined): string | null {
  if (!cfg || (!cfg.port && !cfg.url)) return null;
  return `${wsUrlFromCfg(cfg)}|${cfg.token || ""}`;
}

interface PendingRequestEntry {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  cancelTimer?: (() => void) | null;
}

interface ConnectWaiterEntry {
  resolve: (value: KeepClientStatusInfo) => void;
  reject: (reason?: any) => void;
  cancelTimer?: (() => void) | null;
}

interface WsSlotWaiter {
  target: string;
  wake: (granted: boolean) => boolean;
}

export class KeepClient {
  session: string;
  clientKind: string;
  clientName: string;
  clientVersion: string;
  schemaVersion: number;
  subscribeEvents: boolean;
  readWsConfig: () => Promise<KeepWsConfig>;
  connectSocket: (url: string) => Promise<KeepSocketLike>;
  connectTcp: TcpConnectFn | null;
  _hasCustomSocketConnector: boolean;
  _replaceSlot: boolean;
  readonly _slotId: string;
  autoReconnect: boolean;
  timerProvider: TimerProvider | null;
  _ws: KeepSocketLike | null;
  _isTcp: boolean;
  _lastReadAt: number;
  _tcpUnsupportedUntil: Map<string, number>;
  _eventQueue: Array<{ gen: number; ev: KeepRpcEvent }>;
  _eventDrainScheduled: boolean;
  private _wsActiveTargets: string[];
  private _wsSlotWaiters: WsSlotWaiter[];
  private _wsPeerCores: Map<string, string> | null;
  _closed: boolean;
  private _lifecycle: Promise<void> = Promise.resolve();
  _gen: number;
  _nextId: number;
  _writeChain: Promise<void> | null;
  _pending: Map<string, PendingRequestEntry>;
  _pendingWaiters: Array<(idle: boolean) => void>;
  _activeRequestCount: number;
  _eventListeners: Set<(ev: KeepRpcEvent) => void>;
  _statusListeners: Set<(status: KeepClientStatusInfo) => void>;
  _connectWaiters: ConnectWaiterEntry[];
  _connectingGen: number | null;
  _reconnectTimer: (() => void) | null;
  _authProbeTimer: (() => void) | null;
  _authFailureKey: string | null;
  _backoffMs: number;
  capabilities: string[];
  _onServerRequest:
    | ((msg: { id: string; method: string; params?: Record<string, unknown> }) => void | Promise<void>)
    | null;
  statusInfo: KeepClientStatusInfo;

  constructor(opts: KeepClientOpts = {}) {
    this.session = opts.session || "default";
    this.clientKind = opts.clientKind || "herdr-app";
    this.clientName = opts.clientName || "herdr-keep";
    this.clientVersion = opts.clientVersion || CLIENT_RELEASE_VERSION;
    this.schemaVersion =
      typeof opts.schemaVersion === "number" && Number.isInteger(opts.schemaVersion)
        ? opts.schemaVersion
        : CLIENT_SCHEMA_VERSION;
    this.subscribeEvents = opts.subscribeEvents !== false;
    this.readWsConfig = opts.readWsConfig || (() => defaultReadWsConfig(this.session));
    this._hasCustomSocketConnector = typeof opts.connectSocket === "function";
    this.connectSocket = opts.connectSocket || ((url: string) => WebSocket.connect(url));
    this.connectTcp = typeof opts.connectTcp === "function" ? opts.connectTcp : null;
    this._replaceSlot = Boolean(opts.replaceSlot) && this.subscribeEvents && this.clientKind === "herdr-app";
    this._slotId =
      typeof opts.slotId === "string" && opts.slotId.trim()
        ? opts.slotId.trim()
        : `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.autoReconnect = opts.autoReconnect !== false;
    this.timerProvider = opts.timerProvider || null;

    this._ws = null;
    this._isTcp = false;
    this._lastReadAt = 0;
    this._tcpUnsupportedUntil = new Map();
    this._eventQueue = [];
    this._eventDrainScheduled = false;
    this._wsActiveTargets = [];
    this._wsSlotWaiters = [];
    this._wsPeerCores = null;
    this._closed = false;
    this._gen = 0;
    this._nextId = 1;
    this._writeChain = null;
    this._pending = new Map();
    this._pendingWaiters = [];
    this._activeRequestCount = 0;
    this._eventListeners = new Set();
    this._statusListeners = new Set();
    this._connectWaiters = [];
    this._connectingGen = null;
    this._reconnectTimer = null;
    this._authProbeTimer = null;
    this._authFailureKey = null;
    this._backoffMs = MIN_RECONNECT_MS;
    this.capabilities = [];
    this._onServerRequest = typeof opts.onServerRequest === "function" ? opts.onServerRequest : null;

    this.statusInfo = {
      status: "disconnected", // disconnected | connecting | connected | incompatible | error
      errorCode: null,
      message: null,
      lastFailure: null,
      clientSchema: this.schemaVersion,
      serverSchemaRange: null,
      negotiatedSchema: null,
      serverVersion: null,
      localCoreId: null,
      session: this.session,
      managedByApp: false,
      capabilities: [],
    };
  }

  getStatus(): KeepClientStatusInfo {
    return { ...this.statusInfo };
  }

  isConnected(): boolean {
    return this.statusInfo.status === "connected" && Boolean(this._ws);
  }

  async sendFrame(payload: Record<string, unknown>, timeoutMs = 8000): Promise<void> {
    const ws = this._ws;
    if (this._closed || !ws || this.statusInfo.status !== "connected") {
      throw new KeepClientError("disconnected", "Client is not connected");
    }
    await this._enqueueWrite(ws, payload, timeoutMs);
  }

  onEvent(fn: (ev: KeepRpcEvent) => void): () => void {
    this._eventListeners.add(fn);
    return () => {
      this._eventListeners.delete(fn);
    };
  }

  onStatus(fn: (status: KeepClientStatusInfo) => void): () => void {
    this._statusListeners.add(fn);
    return () => {
      this._statusListeners.delete(fn);
    };
  }

  _setStatus(patch: Partial<KeepClientStatusInfo>): void {
    this.statusInfo = { ...this.statusInfo, ...patch };
    const snap = this.getStatus();
    for (const fn of this._statusListeners) {
      try {
        fn(snap);
      } catch {}
    }
  }

  _resolveConnectWaiters(err: Error | null = null): void {
    this._connectingGen = null;
    const waiters = this._connectWaiters.splice(0, this._connectWaiters.length);
    for (const w of waiters) {
      w.cancelTimer?.();
      if (err) w.reject(err);
      else w.resolve(this.getStatus());
    }
    this._notifyPendingWaiters();
  }

  isBusy(): boolean {
    return (
      this._activeRequestCount > 0 ||
      this._pending.size > 0 ||
      this._connectingGen !== null ||
      this._connectWaiters.length > 0
    );
  }

  _notifyPendingWaiters(): void {
    if (this.isBusy() || this._pendingWaiters.length === 0) return;
    const waiters = this._pendingWaiters.splice(0, this._pendingWaiters.length);
    for (const fn of waiters) {
      try {
        fn(true);
      } catch {}
    }
  }

  pendingCount(): number {
    return this._pending.size + (this._activeRequestCount > 0 && this._pending.size === 0 ? 1 : 0);
  }

  waitForIdle(timeoutMs = 1500): Promise<boolean> {
    if (!this.isBusy()) return Promise.resolve(true);
    if (!hasLiveTimerProvider(this.timerProvider)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      let cancelTimer: (() => void) | null = null;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        cancelTimer?.();
        const idx = this._pendingWaiters.indexOf(finish);
        if (idx >= 0) this._pendingWaiters.splice(idx, 1);
        resolve(ok);
      };
      this._pendingWaiters.push(finish);
      cancelTimer = scheduleSafeTimer(timeoutMs, () => finish(false), {
        provider: this.timerProvider,
        onCancel: () => finish(false),
      });
    });
  }

  _cancelAuthProbe(): void {
    if (this._authProbeTimer) {
      this._authProbeTimer();
      this._authProbeTimer = null;
    }
  }

  _isTcpUnsupported(cacheKey: string): boolean {
    const until = this._tcpUnsupportedUntil.get(cacheKey);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this._tcpUnsupportedUntil.delete(cacheKey);
      return false;
    }
    return true;
  }

  _markTcpUnsupported(cacheKey: string): void {
    this._tcpUnsupportedUntil.set(cacheKey, Date.now() + TCP_UNSUPPORTED_TTL_MS);
  }

  _rejectAllPending(code: string, message: string): void {
    for (const [, p] of this._pending) {
      p.cancelTimer?.();
      p.reject(new KeepClientError(code, message));
    }
    this._pending.clear();
    this._notifyPendingWaiters();
  }

  private _rememberWsPeer(peer: unknown): void {
    if (
      peer &&
      typeof peer === "object" &&
      "name" in peer &&
      "core_id" in peer &&
      typeof peer.name === "string" &&
      typeof peer.core_id === "string" &&
      peer.name &&
      peer.core_id
    ) {
      this._wsPeerCores ??= new Map();
      const aliases = this._wsPeerCores;
      const alias = `machine:${peer.name}`;
      const core = `core:${peer.core_id}`;
      const previous = aliases.get(alias);
      if (previous === core) return;
      aliases.set(alias, core);
      if (previous) this._flushWsSlotWaiters();
    }
  }

  private _wsSlotTarget(params: Record<string, unknown>): string {
    const core = readTargetField(params, "target_core");
    if (core && core !== "local" && core !== "all" && core !== this.statusInfo.localCoreId) return `core:${core}`;
    const machine = readTargetField(params, "machine");
    return machine && machine !== "local" && machine !== "all" ? `machine:${machine}` : "local";
  }

  private _canTakeWsSlot(target: string): boolean {
    if (this._wsActiveTargets.length >= WS_MAX_INFLIGHT_RPCS) return false;
    const core = this._wsPeerCores?.get(target) ?? target;
    let active = 0;
    for (const held of this._wsActiveTargets) {
      if ((this._wsPeerCores?.get(held) ?? held) === core && ++active === WS_MAX_INFLIGHT_PER_TARGET) return false;
    }
    return true;
  }

  _flushWsSlotWaiters(forceReject = false): void {
    if (forceReject) {
      for (const waiter of this._wsSlotWaiters.splice(0)) waiter.wake(false);
      return;
    }
    for (let i = 0; i < this._wsSlotWaiters.length && this._wsActiveTargets.length < WS_MAX_INFLIGHT_RPCS; ) {
      const waiter = this._wsSlotWaiters[i];
      if (!this._canTakeWsSlot(waiter.target)) {
        i++;
        continue;
      }
      this._wsSlotWaiters.splice(i, 1);
      if (waiter.wake(true)) this._wsActiveTargets.push(waiter.target);
    }
  }

  _scheduleEventDrain(): void {
    if (this._eventDrainScheduled) return;
    this._eventDrainScheduled = true;
    Promise.resolve().then(() => {
      this._eventDrainScheduled = false;
      const batch = this._eventQueue.splice(0, this._eventQueue.length);
      for (const item of batch) {
        if (this._closed || item.gen !== this._gen) continue;
        for (const fn of this._eventListeners) {
          try {
            fn(item.ev);
          } catch {}
        }
      }
      if (this._eventQueue.length > 0 && !this._closed) {
        this._scheduleEventDrain();
      }
    });
  }

  _invalidateBrokenSocket(ws: KeepSocketLike | null, err: any): void {
    if (!ws || this._ws !== ws) return;
    this._gen++;
    this._ws = null;
    this._isTcp = false;
    this._eventQueue.length = 0;
    this._writeChain = null;
    const msg = err?.message || "Connection closed";
    this._rejectAllPending("disconnected", msg);
    this._flushWsSlotWaiters(true);
    this._resolveConnectWaiters(new KeepClientError("disconnected", msg));
    this._setStatus({
      status: "disconnected",
      errorCode: "disconnected",
      message: msg,
      lastFailure: { status: "disconnected", errorCode: "disconnected", message: msg },
    });
    closeSocketWithTimeout(ws, 500, this.timerProvider).catch(() => {});
    if (this.autoReconnect && !this._closed) {
      this._scheduleRetry(this._gen, this._backoffMs);
    }
  }

  /** `beforeWrite` runs just before the frame reaches `write()`; returning false skips the write. */
  _enqueueWrite(
    ws: KeepSocketLike,
    obj: string | Record<string, unknown>,
    writeTimeoutMs = 8000,
    beforeWrite: (() => boolean) | null = null
  ): Promise<void> {
    const rawLine = typeof obj === "string" ? obj : JSON.stringify(obj);
    const isTcp = this._isTcp;
    const wireLine = isTcp && !rawLine.endsWith("\n") ? `${rawLine}\n` : rawLine;
    // An idle write starts in the caller's turn. A promise job can run in a later turn that belongs to
    // another mod; when that mod closes, the host drops the write and its timeout, and neither settles.
    const start = async (): Promise<void> => {
      if (this._ws !== ws) throw new KeepClientError("disconnected", "Socket replaced");
      if (beforeWrite && !beforeWrite()) return;
      const writePromise = Promise.resolve(ws.write(wireLine));
      if (!hasLiveTimerProvider(this.timerProvider) || !writeTimeoutMs || writeTimeoutMs <= 0) {
        await writePromise;
        return;
      }
      let cancelTimer: (() => void) | null = null;
      try {
        await Promise.race([
          writePromise,
          new Promise<never>((_, reject) => {
            cancelTimer = scheduleSafeTimer(
              writeTimeoutMs,
              () => reject(new KeepClientError("disconnected", "Socket write timed out")),
              {
                provider: this.timerProvider,
                onCancel: () => reject(new KeepClientError("cancelled", "Socket write cancelled on teardown")),
              }
            );
          }),
        ]);
      } finally {
        (cancelTimer as (() => void) | null)?.();
      }
    };
    const next = this._writeChain ? this._writeChain.catch(() => {}).then(start) : start();
    this._writeChain = next;
    const idle = (): void => {
      if (this._writeChain === next) this._writeChain = null;
    };
    next.then(idle, idle);
    return next;
  }

  async connect({ timeoutMs = 10000 }: { timeoutMs?: number } = {}): Promise<KeepClientStatusInfo> {
    this._closed = false;
    if (this.statusInfo.status === "connected" && this._ws) {
      return this.getStatus();
    }
    const addWaiter = (): Promise<KeepClientStatusInfo> =>
      new Promise((resolve, reject) => {
        const waiter: ConnectWaiterEntry = { resolve, reject, cancelTimer: null };
        this._connectWaiters.push(waiter);
        const drop = (): void => {
          const idx = this._connectWaiters.indexOf(waiter);
          if (idx >= 0) this._connectWaiters.splice(idx, 1);
          if (this._connectingGen === this._gen && this._connectWaiters.length === 0) {
            this._connectingGen = null;
            this._notifyPendingWaiters();
          }
        };
        waiter.cancelTimer = scheduleSafeTimer(
          timeoutMs,
          () => {
            drop();
            reject(new KeepClientError("timeout", `Daemon connect timed out after ${timeoutMs}ms`));
          },
          {
            provider: this.timerProvider,
            onCancel: () => {
              drop();
              reject(new KeepClientError("cancelled", "Daemon connect cancelled on teardown"));
            },
          }
        );
      });
    if (
      this.statusInfo.status === "connecting" &&
      this._connectingGen !== null &&
      this._connectingGen === this._gen &&
      !this._reconnectTimer
    ) {
      return addWaiter();
    }
    if (this._reconnectTimer) {
      this._reconnectTimer();
      this._reconnectTimer = null;
    }
    this._cancelAuthProbe();
    this._authFailureKey = null;

    const gen = ++this._gen;
    this._connectingGen = gen;
    const waitPromise = addWaiter();

    this._startLifecycle(gen);
    return waitPromise;
  }

  async reconnect(): Promise<KeepClientStatusInfo> {
    if (this._closed) return this.getStatus();
    this._backoffMs = MIN_RECONNECT_MS;
    this._cancelAuthProbe();
    this._authFailureKey = null;
    await this.disconnect({ keepReconnectFalse: false });
    if (this._closed) return this.getStatus();
    return this.connect();
  }

  async disconnect({ keepReconnectFalse = true }: { keepReconnectFalse?: boolean } = {}): Promise<void> {
    if (keepReconnectFalse) this._closed = true;
    this._gen++;
    if (this._reconnectTimer) {
      this._reconnectTimer();
      this._reconnectTimer = null;
    }
    this._cancelAuthProbe();
    this._authFailureKey = null;
    const ws = this._ws;
    this._ws = null;
    this._isTcp = false;
    this._eventQueue.length = 0;
    this._writeChain = null;
    this._rejectAllPending("disconnected", "Client disconnected");
    this._flushWsSlotWaiters(true);
    this._resolveConnectWaiters(new KeepClientError("disconnected", "Client disconnected"));
    if (keepReconnectFalse) {
      this._setStatus({
        status: "disconnected",
        errorCode: null,
        message: null,
        lastFailure: null,
        managedByApp: false,
        capabilities: [],
      });
    } else {
      this._setStatus({ status: "disconnected", managedByApp: false, capabilities: [] });
    }
    if (ws) {
      await closeSocketWithTimeout(ws, 500, this.timerProvider);
    }
  }

  _startLifecycle(gen: number): void {
    this._lifecycle = this._runLifecycle(gen);
  }

  /** Settles once the current connection's read loop has ended (right after `disconnect()` shuts the socket). */
  whenReadLoopEnds(): Promise<void> {
    return this._lifecycle;
  }

  async _runLifecycle(gen: number): Promise<void> {
    if (this._closed || gen !== this._gen) return;
    this._connectingGen = gen;
    // Preserve sticky lastFailure/errorCode across reconnect attempts so banners don't flicker.
    this._setStatus({ status: "connecting" });

    let cfg: KeepWsConfig;
    try {
      cfg = await this.readWsConfig();
    } catch (e: any) {
      if (this._closed || gen !== this._gen) return;
      const msg = e?.message || "herdr-keepd ws.json not found (daemon offline)";
      const failure: KeepFailureInfo = { status: "disconnected", errorCode: "daemon_offline", message: msg };
      this._setStatus({ ...failure, lastFailure: failure });
      this._resolveConnectWaiters(new KeepClientError("daemon_offline", msg));
      this._scheduleRetry(gen, this._backoffMs);
      return;
    }
    if (this._closed || gen !== this._gen) return;

    const url = wsUrlFromCfg(cfg);
    const token = cfg?.token || "";
    const endpointKey = endpointKeyFromCfg(cfg);
    if (!endpointKey) {
      const err = new KeepClientError("daemon_offline", "Invalid ws.json: missing port/url");
      const failure: KeepFailureInfo = { status: "disconnected", errorCode: "daemon_offline", message: err.message };
      this._setStatus({ ...failure, lastFailure: failure });
      this._resolveConnectWaiters(err);
      this._scheduleRetry(gen, this._backoffMs);
      return;
    }

    const loopback = parseLoopbackHostPort(url);
    const tcpCacheKey = `${url}\0${token}`;
    const canFallbackToWs = !this.connectTcp || this._hasCustomSocketConnector;
    const canTryTcp =
      Boolean(loopback) &&
      !this._isTcpUnsupported(tcpCacheKey) &&
      (Boolean(this.connectTcp) || !this._hasCustomSocketConnector);

    let ws: KeepSocketLike | null = null;
    let isTcp = false;
    let tcpRxBuf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let utf8Decode: Utf8DecoderFn = decodeUtf8BytesFallback;

    const closeRawSocket = (sock: KeepSocketLike | null): Promise<void> =>
      sock ? closeSocketWithTimeout(sock, 500, this.timerProvider) : Promise.resolve();

    const tryOpenTcp = async (): Promise<KeepSocketLike | null> => {
      if (!canTryTcp || !loopback) return null;
      const tcpFn = this.connectTcp || (await resolveDynamicNetConnect());
      if (!tcpFn) return null;
      const bufDec = await resolveDynamicUtf8Decoder();
      if (bufDec) utf8Decode = bufDec;
      let sock: KeepTcpSocket | null = null;
      try {
        sock = await tcpFn(loopback.host, loopback.port);
      } catch {
        return null;
      }
      if (!sock || typeof sock.read !== "function" || typeof sock.write !== "function") {
        try {
          sock?.close?.();
        } catch {}
        return null;
      }
      return {
        read: () => sock!.read(TCP_READ_CHUNK_BYTES),
        write: (d: string | Uint8Array) => sock!.write(typeof d === "string" ? d : utf8Decode(d)),
        close: () => sock!.close(),
      };
    };

    if (canTryTcp) {
      ws = await tryOpenTcp();
      if (ws) isTcp = true;
    }

    if (!ws) {
      try {
        ws = await this.connectSocket(url);
        isTcp = false;
      } catch (e: any) {
        if (this._closed || gen !== this._gen) return;
        const msg = e?.message || `Failed to connect to ${url}`;
        const failure: KeepFailureInfo = { status: "disconnected", errorCode: "connect_failed", message: msg };
        this._setStatus({ ...failure, lastFailure: failure });
        this._resolveConnectWaiters(new KeepClientError("connect_failed", msg));
        this._scheduleRetry(gen, this._backoffMs);
        return;
      }
    }

    if (this._closed || gen !== this._gen) {
      await closeRawSocket(ws);
      return;
    }

    const sendHelloAndSetup = async (sock: KeepSocketLike, tcpMode: boolean): Promise<boolean> => {
      this._ws = sock;
      this._isTcp = tcpMode;
      this._writeChain = null;
      const replaceSlot = this._replaceSlot;
      const helloId = `hello-${this._nextId++}`;
      const helloPayload: Record<string, any> = {
        type: "hello",
        id: helloId,
        token,
        replace_slot: replaceSlot,
        client: {
          kind: this.clientKind,
          name: this.clientName,
          version: this.clientVersion,
          schema_version: this.schemaVersion,
          subscribe_events: this.subscribeEvents,
        },
      };
      if (replaceSlot) {
        helloPayload.slot_id = this._slotId;
      }
      await this._enqueueWrite(sock, helloPayload);
      return true;
    };

    // Frame 1 MUST be version-first hello handshake (never send token in headers)
    try {
      await sendHelloAndSetup(ws, isTcp);
    } catch (e: any) {
      const failedSock = ws;
      if (this._ws === failedSock) {
        this._ws = null;
        this._isTcp = false;
      }
      await closeRawSocket(failedSock);
      if (this._closed || gen !== this._gen) return;
      if (isTcp && canFallbackToWs) {
        this._markTcpUnsupported(tcpCacheKey);
        isTcp = false;
        tcpRxBuf = new Uint8Array(0);
        let fallbackWs: KeepSocketLike | null = null;
        try {
          fallbackWs = await this.connectSocket(url);
          if (this._closed || gen !== this._gen) {
            await closeRawSocket(fallbackWs);
            return;
          }
          ws = fallbackWs;
          await sendHelloAndSetup(ws, false);
        } catch (fallbackErr: any) {
          if (fallbackWs && this._ws === fallbackWs) {
            this._ws = null;
            this._isTcp = false;
          }
          await closeRawSocket(fallbackWs);
          if (this._closed || gen !== this._gen) return;
          const msg = fallbackErr?.message || "Send failed";
          const failure: KeepFailureInfo = { status: "disconnected", errorCode: "handshake_failed", message: msg };
          this._setStatus({ ...failure, lastFailure: failure });
          this._resolveConnectWaiters(new KeepClientError("handshake_failed", msg));
          this._scheduleRetry(gen, this._backoffMs);
          return;
        }
      } else {
        const msg = e?.message || "Send failed";
        const failure: KeepFailureInfo = { status: "disconnected", errorCode: "handshake_failed", message: msg };
        this._setStatus({ ...failure, lastFailure: failure });
        this._resolveConnectWaiters(new KeepClientError("handshake_failed", msg));
        this._scheduleRetry(gen, this._backoffMs);
        return;
      }
    }

    const nextTcpLine = async (sock: KeepSocketLike): Promise<string | null> => {
      while (!this._closed && gen === this._gen && this._ws === sock) {
        const nl = tcpRxBuf.indexOf(0x0a);
        if (nl !== -1) {
          let end = nl;
          if (end > 0 && tcpRxBuf[end - 1] === 0x0d) end--;
          const lineBytes = tcpRxBuf.subarray(0, end);
          tcpRxBuf = tcpRxBuf.subarray(nl + 1);
          return utf8Decode(lineBytes);
        }
        let chunk: string | Uint8Array | null | undefined;
        try {
          chunk = await sock.read();
        } catch (err: any) {
          if (isInterruptedError(err)) continue;
          throw err;
        }
        if (chunk === null || chunk === undefined) {
          if (tcpRxBuf.length > 0) {
            const tail = utf8Decode(tcpRxBuf);
            tcpRxBuf = new Uint8Array(0);
            return tail;
          }
          return null;
        }
        if (typeof chunk === "string") return chunk;
        if (chunk.length === 0) continue;
        tcpRxBuf = concatUint8(tcpRxBuf, chunk);
      }
      return null;
    };

    // Strict single outstanding read() loop
    let incompatible = false;
    let authTerminal = false;
    let otherTerminalError = false;
    let sawServerHandshakeReply = false;
    let closedSocketInLoop = false;
    let loopErrMsg: string | null = null;
    try {
      while (!this._closed && gen === this._gen && this._ws === ws) {
        let txtRaw: string | null = null;
        let tcpPreWelcomeReadErr: any = null;
        if (isTcp) {
          try {
            txtRaw = await nextTcpLine(ws);
          } catch (readErr: any) {
            if (!sawServerHandshakeReply && canFallbackToWs && !this._closed && gen === this._gen) {
              tcpPreWelcomeReadErr = readErr;
            } else {
              throw readErr;
            }
          }
        } else {
          const raw = await ws.read();
          txtRaw = raw === null || raw === undefined ? null : decodeMessageText(raw);
        }
        if (tcpPreWelcomeReadErr !== null || txtRaw === null || txtRaw === undefined) {
          if (isTcp && !sawServerHandshakeReply && canFallbackToWs && !this._closed && gen === this._gen) {
            // Peer daemon rejected NDJSON hello or closed/errored pre-welcome: fall back to WebSocket in this attempt.
            this._markTcpUnsupported(tcpCacheKey);
            const failedTcp = ws;
            if (this._ws === failedTcp) {
              this._ws = null;
              this._isTcp = false;
            }
            isTcp = false;
            tcpRxBuf = new Uint8Array(0);
            await closeRawSocket(failedTcp);
            if (this._closed || gen !== this._gen) break;
            let fallbackWs: KeepSocketLike | null = null;
            try {
              fallbackWs = await this.connectSocket(url);
              if (this._closed || gen !== this._gen) {
                await closeRawSocket(fallbackWs);
                break;
              }
              ws = fallbackWs;
              await sendHelloAndSetup(ws, false);
            } catch (fbErr: any) {
              if (fallbackWs && this._ws === fallbackWs) {
                this._ws = null;
                this._isTcp = false;
              }
              await closeRawSocket(fallbackWs);
              throw fbErr;
            }
            continue;
          }
          break;
        }
        this._lastReadAt = Date.now();
        const txt = txtRaw.trim();
        if (!txt) continue;
        let msg: any;
        try {
          msg = JSON.parse(txt);
        } catch {
          continue;
        }

        if (msg.type === "hb") {
          continue;
        }

        if (msg.type === "welcome") {
          sawServerHandshakeReply = true;
          const sRange = msg.server_schema_range || { min: 0, max: 0 };
          // Defensive client check: refuse lower server max schema
          if (
            msg.negotiated_schema !== this.schemaVersion ||
            sRange.max < this.schemaVersion ||
            sRange.min > this.schemaVersion
          ) {
            incompatible = true;
            const err = new KeepClientError(
              "server_too_old",
              `Incompatible schema: client=${this.schemaVersion}, server=[${sRange.min}..${sRange.max}]`,
              msg
            );
            const failure: KeepFailureInfo = {
              status: "incompatible",
              errorCode: "server_too_old",
              message: err.message,
            };
            this._setStatus({
              ...failure,
              lastFailure: failure,
              serverSchemaRange: sRange,
              serverVersion: msg.server_version || null,
              negotiatedSchema: null,
              managedByApp: Boolean(msg.managed_by_app),
            });
            this._resolveConnectWaiters(err);
            closedSocketInLoop = true;
            await closeSocketWithTimeout(ws, 500, this.timerProvider);
            break;
          }

          this._backoffMs = MIN_RECONNECT_MS;
          this._authFailureKey = null;
          const caps = Array.isArray(msg.capabilities) ? msg.capabilities.map((x: unknown) => String(x)) : [];
          this.capabilities = caps;
          this._setStatus({
            status: "connected",
            errorCode: null,
            message: null,
            lastFailure: null,
            serverSchemaRange: sRange,
            negotiatedSchema: msg.negotiated_schema,
            serverVersion: msg.server_version || null,
            localCoreId: msg.local_core_id || null,
            session: msg.session || this.session,
            managedByApp: Boolean(msg.managed_by_app),
            capabilities: caps,
          });
          this._resolveConnectWaiters(null);
          continue;
        }

        if (msg.type === "hello_error") {
          sawServerHandshakeReply = true;
          const code = msg.code || "incompatible";
          const isVersion = code === "server_too_old" || code === "client_too_old";
          if (isVersion) incompatible = true;
          const err = new KeepClientError(code, msg.message || code, msg);
          const failure: KeepFailureInfo = {
            status: isVersion ? "incompatible" : "error",
            errorCode: code,
            message: msg.message || code,
          };
          if (code === "unauthorized") {
            let freshCfg: KeepWsConfig | null = null;
            try {
              freshCfg = await this.readWsConfig();
            } catch {}
            if (this._closed || gen !== this._gen) {
              closedSocketInLoop = true;
              await closeSocketWithTimeout(ws, 500, this.timerProvider);
              break;
            }
            const freshKey = endpointKeyFromCfg(freshCfg);
            this._setStatus({
              ...failure,
              lastFailure: failure,
              serverSchemaRange: msg.server_schema_range || null,
              serverVersion: msg.server_version || null,
              negotiatedSchema: null,
            });
            this._resolveConnectWaiters(err);
            closedSocketInLoop = true;
            await closeSocketWithTimeout(ws, 500, this.timerProvider);
            if (freshKey && freshKey !== endpointKey) {
              // Token/port updated on disk since read — retry quickly.
              otherTerminalError = true;
              this._backoffMs = MIN_RECONNECT_MS;
            } else {
              // Unchanged token/port — enter terminal unauthorized state with fs probe only.
              authTerminal = true;
              this._authFailureKey = endpointKey;
            }
            break;
          }
          if (!isVersion) otherTerminalError = true;
          this._setStatus({
            ...failure,
            lastFailure: failure,
            serverSchemaRange: msg.server_schema_range || null,
            serverVersion: msg.server_version || null,
            negotiatedSchema: null,
          });
          this._resolveConnectWaiters(err);
          closedSocketInLoop = true;
          await closeSocketWithTimeout(ws, 500, this.timerProvider);
          break;
        }

        if (msg.type === "res" && msg.id != null) {
          const pending = this._pending.get(String(msg.id));
          if (pending) {
            this._pending.delete(String(msg.id));
            pending.cancelTimer?.();
            this._notifyPendingWaiters();
            if (msg.ok) {
              if (!isTcp && Array.isArray(msg.result?.peers)) {
                for (const peer of msg.result.peers) this._rememberWsPeer(peer);
              }
              pending.resolve(msg.result);
            } else {
              const eObj = msg.error || {};
              pending.reject(new KeepClientError(eObj.code || "rpc_error", eObj.message || "RPC failed", eObj.details));
            }
          }
          continue;
        }

        if (msg.type === "event") {
          if (!isTcp && msg.event === "peer.status") this._rememberWsPeer(msg.data);
          this._eventQueue.push({ gen, ev: msg as KeepRpcEvent });
          this._scheduleEventDrain();
          continue;
        }

        if (msg.type === "ui_req" && typeof this._onServerRequest === "function") {
          try {
            Promise.resolve(
              this._onServerRequest({
                id: String(msg.id || ""),
                method: String(msg.method || ""),
                params: msg.params && typeof msg.params === "object" ? msg.params : {},
              })
            ).catch(() => {});
          } catch {}
        }
      }
    } catch (e: any) {
      if (e?.message) loopErrMsg = String(e.message);
      if (isTcp && !sawServerHandshakeReply && canFallbackToWs && !this._closed && gen === this._gen) {
        this._markTcpUnsupported(tcpCacheKey);
      }
      if (!this._closed && gen === this._gen && this.statusInfo.status === "connecting") {
        this._resolveConnectWaiters(
          new KeepClientError("disconnected", e?.message || "Connection closed during handshake")
        );
      }
    } finally {
      if (
        this._connectWaiters.length > 0 &&
        (this._connectingGen === gen || (gen === this._gen && this.statusInfo.status === "connecting"))
      ) {
        this._resolveConnectWaiters(
          new KeepClientError("disconnected", loopErrMsg || "Connection closed during handshake")
        );
      } else if (this._connectingGen === gen) {
        this._connectingGen = null;
        this._notifyPendingWaiters();
      }
      if (this._ws === ws) {
        this._ws = null;
        this._isTcp = false;
      }
      if (!closedSocketInLoop && ws) {
        closeSocketWithTimeout(ws, 500, this.timerProvider).catch(() => {});
      }
      if (gen === this._gen) {
        this._rejectAllPending("disconnected", loopErrMsg || "Connection closed");
        this._flushWsSlotWaiters(true);
      }
      if (!this._closed && gen === this._gen) {
        if (authTerminal) {
          this._scheduleAuthProbe(gen, endpointKey);
        } else {
          if (!incompatible && !otherTerminalError) {
            const errCode = this.statusInfo.errorCode || "disconnected";
            const msg = this.statusInfo.message || loopErrMsg || "Connection closed";
            const failure = this.statusInfo.lastFailure || { status: "disconnected", errorCode: errCode, message: msg };
            this._setStatus({ status: "disconnected", errorCode: errCode, message: msg, lastFailure: failure });
          }
          const retryDelay = incompatible
            ? SLOW_RETRY_INCOMPATIBLE_MS
            : isTcp && !sawServerHandshakeReply && canFallbackToWs
              ? 0
              : this._backoffMs;
          this._scheduleRetry(gen, retryDelay);
        }
      }
    }
  }

  _scheduleAuthProbe(gen: number, staleKey: string): void {
    this._cancelAuthProbe();
    if (!this.autoReconnect || this._closed || gen !== this._gen) return;
    this._authProbeTimer = scheduleSafeTimer(
      SLOW_RETRY_INCOMPATIBLE_MS,
      async () => {
        this._authProbeTimer = null;
        if (this._closed || gen !== this._gen) return;
        let cfg: KeepWsConfig | null = null;
        try {
          cfg = await this.readWsConfig();
        } catch {}
        if (this._closed || gen !== this._gen) return;
        const freshKey = endpointKeyFromCfg(cfg);
        if (freshKey && freshKey !== staleKey) {
          this._authFailureKey = null;
          this._backoffMs = MIN_RECONNECT_MS;
          this._startLifecycle(gen);
        } else {
          this._scheduleAuthProbe(gen, staleKey);
        }
      },
      this.timerProvider
    );
  }

  _scheduleRetry(gen: number, delayMs: number): void {
    if (!this.autoReconnect || this._closed || gen !== this._gen) return;
    if (this._reconnectTimer) {
      this._reconnectTimer();
      this._reconnectTimer = null;
    }
    this._backoffMs = Math.min(MAX_RECONNECT_MS, Math.max(MIN_RECONNECT_MS, this._backoffMs * 2));
    this._reconnectTimer = scheduleSafeTimer(
      delayMs,
      () => {
        this._reconnectTimer = null;
        if (!this._closed && gen === this._gen) {
          this._startLifecycle(gen);
        }
      },
      this.timerProvider
    );
  }

  async ping(timeoutMs = 2500): Promise<any> {
    return await this.request("protocol.describe", {}, { timeoutMs, _retried: true });
  }

  _rpcTimeout(targetOrParams: KeepTarget = null, baseMs = DEFAULT_RPC_TIMEOUT_MS): number {
    const t =
      targetOrParams && typeof targetOrParams === "object"
        ? targetOrParams.machine || targetOrParams.targetCore || targetOrParams.target_core || null
        : typeof targetOrParams === "string" && targetOrParams !== "local"
          ? targetOrParams
          : null;
    return t ? Math.max(baseMs, 120000) : baseMs;
  }

  async request(
    method: string,
    params: Record<string, any> = {},
    opts: { timeoutMs?: number; _retried?: boolean; shouldSend?: () => boolean } = {}
  ): Promise<any> {
    const attempt = { written: false };
    try {
      return await this._requestAttempt(method, params, opts, attempt);
    } catch (err: any) {
      // The transport is the only layer that knows whether the frame reached write(). The client never
      // resends after a failed write; the caller decides, with fresh state, whether to send again.
      if (!attempt.written && err && typeof err === "object") err.notSent = true;
      throw err;
    }
  }

  async _requestAttempt(
    method: string,
    params: Record<string, any>,
    opts: { timeoutMs?: number; _retried?: boolean; shouldSend?: () => boolean },
    attempt: { written: boolean }
  ): Promise<any> {
    const _retried = Boolean(opts?._retried);
    const timeoutMs = opts?.timeoutMs ?? this._rpcTimeout(params, DEFAULT_RPC_TIMEOUT_MS);
    const checkShouldSend = () => {
      if (opts?.shouldSend && !opts.shouldSend()) {
        throw new KeepClientError("aborted", `Request ${method} aborted`);
      }
    };
    if (this._closed) {
      throw new KeepClientError("disconnected", "Client disconnected");
    }
    this._activeRequestCount++;
    try {
      checkShouldSend();
      if (!this.isConnected()) {
        const staleWs = this._ws;
        try {
          await this.connect({ timeoutMs: Math.min(timeoutMs, 10000) });
        } catch (err) {
          checkShouldSend();
          // Nothing was sent yet; only a read is tried over one more connection. A mutation fails `notSent`.
          if (!_retried && !this._closed && IDEMPOTENT_RPC_METHODS.has(method) && isClosedSocketError(err)) {
            if (this._ws === staleWs && !this._connectingGen) {
              await this.disconnect({ keepReconnectFalse: false });
            }
            checkShouldSend();
            return await this._requestAttempt(
              method,
              params,
              { timeoutMs, _retried: true, shouldSend: opts?.shouldSend },
              attempt
            );
          }
          throw err;
        }
      }
      checkShouldSend();
      const ws = this._ws;
      if (!ws || !this.isConnected()) {
        throw new KeepClientError(
          this.statusInfo.errorCode || "disconnected",
          this.statusInfo.message || "Not connected"
        );
      }
      const wsTarget = this._isTcp ? null : this._wsSlotTarget(params);
      if (wsTarget !== null) {
        if (this._canTakeWsSlot(wsTarget)) {
          this._wsActiveTargets.push(wsTarget);
        } else {
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            let cancelSlotTimer: (() => void) | null = null;
            const waiter: WsSlotWaiter = {
              target: wsTarget,
              wake: (granted) => {
                if (settled) return false;
                settled = true;
                cancelSlotTimer?.();
                if (!granted || this._closed || this._ws !== ws) {
                  reject(new KeepClientError("disconnected", "Connection closed while waiting for RPC slot"));
                  return false;
                }
                resolve();
                return true;
              },
            };
            this._wsSlotWaiters.push(waiter);
            const giveUp = (err: KeepClientError): void => {
              if (settled) return;
              settled = true;
              const idx = this._wsSlotWaiters.indexOf(waiter);
              if (idx >= 0) this._wsSlotWaiters.splice(idx, 1);
              reject(err);
            };
            cancelSlotTimer = scheduleSafeTimer(
              timeoutMs,
              () => {
                const slotErr = new KeepClientError("timeout", `Request ${method} timed out waiting for WS slot`);
                (slotErr as any).isSlotAdmissionTimeout = true;
                giveUp(slotErr);
              },
              {
                provider: this.timerProvider,
                onCancel: () => giveUp(new KeepClientError("cancelled", `Request ${method} cancelled on teardown`)),
              }
            );
          });
        }
      }
      const id = `r-${this._nextId++}`;
      const writeTimeoutMs = Math.min(Math.max(timeoutMs, 1000), 8000);
      try {
        checkShouldSend();
        return await new Promise((resolve, reject) => {
          let timerGone = false;
          const cancelTimer = scheduleSafeTimer(
            timeoutMs,
            () => {
              this._pending.delete(id);
              this._notifyPendingWaiters();
              if (method !== "protocol.describe" && this._ws === ws && !this._closed) {
                const pingStartedAt = Date.now();
                this.ping(2500).catch((pingErr) => {
                  const readDuringPing = this._lastReadAt >= pingStartedAt;
                  if (
                    this._ws === ws &&
                    !pingErr?.isSlotAdmissionTimeout &&
                    !readDuringPing &&
                    (isClosedSocketError(pingErr) || pingErr?.code === "timeout")
                  ) {
                    this._invalidateBrokenSocket(ws, pingErr);
                  }
                });
              }
              reject(new KeepClientError("timeout", `Request ${method} timed out after ${timeoutMs}ms`));
            },
            {
              provider: this.timerProvider,
              // No timer is left to bound the reply (the timer provider was torn down), possibly before the
              // request was registered. The request ends here, is never written later, and is not a lost
              // socket, so nothing resends it.
              onCancel: () => {
                timerGone = true;
                if (this._pending.delete(id)) this._notifyPendingWaiters();
                reject(new KeepClientError("cancelled", `Request ${method} cancelled on teardown`));
              },
            }
          );
          if (timerGone) return;
          this._pending.set(id, { resolve, reject, cancelTimer });
          // A request that already settled (timed out or torn down while queued) is never written later.
          const beforeWrite = (): boolean => {
            if (timerGone || !this._pending.has(id)) return false;
            if (opts?.shouldSend && !opts.shouldSend()) {
              throw new KeepClientError("aborted", `Request ${method} aborted`);
            }
            attempt.written = true;
            return true;
          };
          this._enqueueWrite(ws, { type: "req", id, method, params }, writeTimeoutMs, beforeWrite).catch((err) => {
            if (this._pending.has(id)) {
              cancelTimer();
              this._pending.delete(id);
              this._notifyPendingWaiters();
              if (isClosedSocketError(err)) {
                this._invalidateBrokenSocket(ws, err);
                // Only a read is sent again; a mutation fails here and its caller reports it.
                if (!_retried && !this._closed && IDEMPOTENT_RPC_METHODS.has(method)) {
                  resolve(
                    this._requestAttempt(
                      method,
                      params,
                      { timeoutMs, _retried: true, shouldSend: opts?.shouldSend },
                      attempt
                    )
                  );
                  return;
                }
                reject(new KeepClientError("disconnected", err?.message));
                return;
              }
              reject(err);
            }
          });
        });
      } finally {
        if (wsTarget !== null) {
          this._wsActiveTargets.splice(this._wsActiveTargets.indexOf(wsTarget), 1);
          this._flushWsSlotWaiters();
        }
      }
    } finally {
      this._activeRequestCount = Math.max(0, this._activeRequestCount - 1);
      this._notifyPendingWaiters();
    }
  }

  // ── Stable Domain RPC Convenience API (layout-agnostic) ──

  describe(): Promise<any> {
    return this.request("protocol.describe", {});
  }

  getSnapshot(target: KeepTarget = null): Promise<any> {
    const params = target === "local" ? { machine: "local" } : toTargetParams(target);
    return this.request("state.snapshot", params, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  syncSince(target: KeepTarget = null, afterSeq = 0): Promise<any> {
    return this.request(
      "sync.since",
      { ...toTargetParams(target), after_seq: afterSeq },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  pinSession(
    tabId: string,
    pinned = true,
    target: KeepTarget = null,
    opts: { resumeIfUnloaded?: boolean } | null = null
  ): Promise<any> {
    const extra: Record<string, boolean> = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request(
      "session.pin",
      { ...toTargetParams(target), tab_id: tabId, pinned, ...extra },
      { timeoutMs: this._rpcTimeout(target, base) }
    );
  }

  settleSession(
    tabId: string,
    settled = true,
    reason: string | null = "manual",
    target: KeepTarget = null,
    opts: { resumeIfUnloaded?: boolean; cascade?: string } | null = null
  ): Promise<any> {
    const extra: Record<string, boolean | string> = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    if (opts && typeof opts.cascade === "string" && opts.cascade) extra.cascade = opts.cascade;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request(
      "session.settle",
      { ...toTargetParams(target), tab_id: tabId, settled, reason, ...extra },
      { timeoutMs: this._rpcTimeout(target, base) }
    );
  }

  killChild(tabId: string, address: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.kill_child",
      { ...toTargetParams(target), tab_id: tabId, address },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  detachChild(tabId: string, address: string, spaceId: string | null = null, target: KeepTarget = null): Promise<any> {
    const extra: Record<string, string> = {};
    if (spaceId) extra.space_id = spaceId;
    return this.request(
      "session.detach_child",
      { ...toTargetParams(target), tab_id: tabId, address, ...extra },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  reattachChild(tabId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.reattach_child",
      { ...toTargetParams(target), tab_id: tabId },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  snoozeSession(
    tabId: string,
    untilMs: number,
    target: KeepTarget = null,
    opts: { resumeIfUnloaded?: boolean } | null = null
  ): Promise<any> {
    const extra: Record<string, boolean> = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    return this.request(
      "session.snooze",
      { ...toTargetParams(target), tab_id: tabId, until_ms: untilMs, ...extra },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  wakeSession(
    tabId: string,
    target: KeepTarget = null,
    opts: { resumeIfUnloaded?: boolean } | null = null
  ): Promise<any> {
    const extra: Record<string, boolean> = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request(
      "session.wake",
      { ...toTargetParams(target), tab_id: tabId, ...extra },
      { timeoutMs: this._rpcTimeout(target, base) }
    );
  }

  dismissWoke(tabId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.dismiss_woke",
      { ...toTargetParams(target), tab_id: tabId },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  awaitChildren(tabId: string, awaiting = true, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.await_children",
      { ...toTargetParams(target), tab_id: tabId, awaiting },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  markUnread(tabId: string, unread = true, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.mark_unread",
      { ...toTargetParams(target), tab_id: tabId, unread },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  markSeen(tabId: string, seenTurn = 0, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.mark_seen",
      { ...toTargetParams(target), tab_id: tabId, seen_turn: seenTurn },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  renameSession(tabId: string, title: string | null = null, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.rename",
      { ...toTargetParams(target), tab_id: tabId, title },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  archiveSession(
    tabId: string,
    archived = true,
    target: KeepTarget = null,
    opts: { resumeIfUnloaded?: boolean } | null = null
  ): Promise<any> {
    const extra: Record<string, boolean> = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request(
      "session.archive",
      { ...toTargetParams(target), tab_id: tabId, archived, ...extra },
      { timeoutMs: this._rpcTimeout(target, base) }
    );
  }

  deleteSession(tabId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.delete",
      { ...toTargetParams(target), tab_id: tabId },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  unloadSession(tabId: string, force = false, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.unload",
      { ...toTargetParams(target), tab_id: tabId, force },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  sessionInFront(tabId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.in_front",
      { ...toTargetParams(target), tab_id: tabId },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  ackDormantPane(tabId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.ack_dormant_pane",
      { ...toTargetParams(target), tab_id: tabId },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  resumeSession(
    tabId: string,
    fallbackSnapshot: Record<string, any> | null = null,
    target: KeepTarget = null,
    opts: { unsettle?: boolean; unarchive?: boolean; wake?: boolean; pin?: boolean } | null = null
  ): Promise<any> {
    const extra: Record<string, boolean> = {};
    if (opts && typeof opts.unsettle === "boolean") extra.unsettle = opts.unsettle;
    if (opts && typeof opts.unarchive === "boolean") extra.unarchive = opts.unarchive;
    if (opts && typeof opts.wake === "boolean") extra.wake = opts.wake;
    if (opts && typeof opts.pin === "boolean") extra.pin = opts.pin;
    return this.request(
      "session.resume",
      { ...toTargetParams(target), tab_id: tabId, fallback_snapshot: fallbackSnapshot, ...extra },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  handoffPreflight(params: Record<string, any>, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.handoff.preflight",
      { ...toTargetParams(target), ...params },
      { timeoutMs: this._rpcTimeout(target, 20000) }
    );
  }

  handoffStart(params: Record<string, any>, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.handoff.start",
      { ...toTargetParams(target), ...params },
      { timeoutMs: this._rpcTimeout(target, 60000) }
    );
  }

  handoffCancel(transferId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.handoff.cancel",
      { ...toTargetParams(target), transfer_id: transferId },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  handoffRetry(transferId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.handoff.retry",
      { ...toTargetParams(target), transfer_id: transferId },
      { timeoutMs: this._rpcTimeout(target, 60000) }
    );
  }

  handoffStatus(transferId: string | null = null, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.handoff.status",
      { ...toTargetParams(target), ...(transferId ? { transfer_id: transferId } : {}) },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  handoffDismissBanner(tabId: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "session.handoff.dismiss_banner",
      { ...toTargetParams(target), tab_id: tabId },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  upsertProject(proj: Record<string, any>, target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.upsert",
      { ...toTargetParams(target), ...proj },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  renameProject(key: string, name: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.rename",
      { ...toTargetParams(target), key, name },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  setProjectColor(key: string, color: string | null = null, target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.set_color",
      { ...toTargetParams(target), key, color },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  setProjectIcon(key: string, icon: string | null = null, target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.set_icon",
      { ...toTargetParams(target), key, icon },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  syncProjectFavicon(machine: string, relPath: string): Promise<any> {
    return this.request("project.sync_favicon", { machine, rel_path: relPath }, { timeoutMs: DEFAULT_RPC_TIMEOUT_MS });
  }

  /** Looks for the icons of `keys`, or of every project, in their folders again. */
  refreshProjectFavicons(keys: string[] | null = null, target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.refresh_favicons",
      { ...toTargetParams(target), keys },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  reorderProjects(order: string[], target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.reorder",
      { ...toTargetParams(target), order },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  removeProject(key: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "project.remove",
      { ...toTargetParams(target), key },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  updateMachineSettings(
    patch: Record<string, any>,
    target: KeepTarget = null,
    scope: "fleet" | "machine" | null = null
  ): Promise<any> {
    const params: Record<string, any> = { ...toTargetParams(target), patch };
    if (scope) params.scope = scope;
    return this.request("settings.update", params, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  resetMachineSettings(
    key: string | null = null,
    target: KeepTarget = null,
    scope: "fleet" | "machine" | null = null
  ): Promise<any> {
    const params: Record<string, any> = { ...toTargetParams(target), key };
    if (scope) params.scope = scope;
    return this.request("settings.reset_machine", params, {
      timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS),
    });
  }

  updateFleetSettings(patch: Record<string, any>): Promise<any> {
    return this.updateMachineSettings(patch, null, "fleet");
  }

  resetFleetSettings(key: string | null = null): Promise<any> {
    return this.resetMachineSettings(key, null, "fleet");
  }

  fsDirs({
    path = "~",
    showHidden = false,
    offset = 0,
    limit = 100,
    query = "",
    prefetchChildren = false,
    fallbackToHome = false,
    target = null,
  }: {
    path?: string;
    showHidden?: boolean;
    offset?: number;
    limit?: number;
    query?: string;
    prefetchChildren?: boolean;
    fallbackToHome?: boolean;
    target?: KeepTarget;
  } = {}): Promise<any> {
    const params: Record<string, any> = {
      ...toTargetParams(target),
      path,
      show_hidden: showHidden,
      offset,
      limit,
      query,
    };
    if (prefetchChildren) params.prefetch_children = true;
    if (fallbackToHome) params.fallback_to_home = true;
    return this.request("fs.dirs", params, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  fsFiles({
    path = "~",
    offset = 0,
    limit = 120,
    query = "",
    target = null,
  }: {
    path?: string;
    offset?: number;
    limit?: number;
    query?: string;
    target?: KeepTarget;
  } = {}): Promise<any> {
    return this.request(
      "fs.files",
      { ...toTargetParams(target), path, offset, limit, query },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  fsRepos({
    limit = 40,
    rootSpecs = [],
    target = null,
  }: {
    limit?: number;
    rootSpecs?: string[];
    target?: KeepTarget;
  } = {}): Promise<any> {
    return this.request(
      "fs.repos",
      { ...toTargetParams(target), limit, root_specs: rootSpecs },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  fsStat(path: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "fs.stat",
      { ...toTargetParams(target), path },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  fsClone(
    url: string,
    destFolder: string,
    target: KeepTarget = null,
    reqOpts: { shouldSend?: () => boolean } = {}
  ): Promise<any> {
    return this.request(
      "fs.clone",
      { ...toTargetParams(target), url, dest_folder: destFolder },
      { timeoutMs: this._rpcTimeout(target, 120000), shouldSend: reqOpts?.shouldSend }
    );
  }

  fsDiff(cwd: string, target: KeepTarget = null): Promise<any> {
    return this.request("fs.diff", { ...toTargetParams(target), cwd }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  fsRead(path: string, maxBytes = 524288, target: KeepTarget = null): Promise<any> {
    return this.request(
      "fs.read",
      { ...toTargetParams(target), path, max_bytes: maxBytes },
      { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) }
    );
  }

  fsBranches(folder: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "fs.branches",
      { ...toTargetParams(target), folder },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  probeAgents(target: KeepTarget = null): Promise<any> {
    return this.request("env.probe_agents", toTargetParams(target), { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  prepareThread(
    params: Record<string, any>,
    target: KeepTarget = null,
    reqOpts: { shouldSend?: () => boolean } = {}
  ): Promise<any> {
    return this.request(
      "workspace.prepare_thread",
      { ...toTargetParams(target), ...params },
      { timeoutMs: this._rpcTimeout(target, 45000), shouldSend: reqOpts?.shouldSend }
    );
  }

  refreshGit(folders: string[] = [], force = false, target: KeepTarget = null): Promise<any> {
    return this.request(
      "git.refresh",
      { ...toTargetParams(target), folders, force },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  gitFetch(folder: string, target: KeepTarget = null): Promise<any> {
    return this.request(
      "git.fetch",
      { ...toTargetParams(target), folder },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  prList(folders: string[] = [], target: KeepTarget = null): Promise<any> {
    return this.request(
      "pr.list",
      { ...toTargetParams(target), folders },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  runCleanup(force = false, target: KeepTarget = null): Promise<any> {
    return this.request(
      "cleanup.run",
      { ...toTargetParams(target), force },
      { timeoutMs: this._rpcTimeout(target, 60000) }
    );
  }

  refreshPeers(): Promise<any> {
    return this.request("peer.refresh", {});
  }
}
