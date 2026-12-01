// Layout-agnostic, schema-versioned WebSocket SDK for herdr-keepd.
// Usable by any Herdr mod/layout, or from CLI/test harnesses via injected transport hooks.

import { WebSocket } from "websocket";
import * as fs from "fs/promises";
import { home } from "herdr";
import { CLIENT_RELEASE_VERSION, CLIENT_SCHEMA_VERSION } from "./keep_schema_version.js";

export { CLIENT_SCHEMA_VERSION, CLIENT_RELEASE_VERSION };

const SLOW_RETRY_INCOMPATIBLE_MS = 15000;
const MIN_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 10000;
const DEFAULT_RPC_TIMEOUT_MS = 15000;

let _defaultTimerProvider = null;
let _liveTimerResolver = null;

/**
 * Registers the active mod runtime timer provider ({ sleep, after }) for environments without global setTimeout.
 */
export function setDefaultTimerProvider(provider) {
  _defaultTimerProvider = provider || null;
}

/**
 * Registers a callback returning active fallback timer providers from mounted mod scopes.
 */
export function registerLiveTimerResolver(fn) {
  _liveTimerResolver = typeof fn === "function" ? fn : null;
}

function isProviderDisposed(p) {
  return Boolean(p && typeof p.isDisposed === "function" && p.isDisposed());
}

function collectLiveProviders(preferred = null) {
  const out = [];
  const add = (p) => {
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

export function hasLiveTimerProvider(provider = null) {
  if (collectLiveProviders(provider).length > 0) return true;
  return typeof globalThis !== "undefined" && typeof globalThis.setTimeout === "function";
}

/**
 * Schedules a cancellable one-shot timer without assuming global setTimeout/clearTimeout exist.
 * On p.sleep rejection (e.g. pane reload), falls back across remaining live providers without 0ms spin.
 */
export function scheduleSafeTimer(delayMs, fn, optsOrProvider = null) {
  const ms = Math.max(0, Number(delayMs) || 0);
  const isOpts = Boolean(
    optsOrProvider &&
      typeof optsOrProvider === "object" &&
      ("provider" in optsOrProvider || "onCancel" in optsOrProvider)
  );
  const initialProvider = isOpts ? optsOrProvider.provider || null : optsOrProvider;
  const onCancel = isOpts && typeof optsOrProvider.onCancel === "function" ? optsOrProvider.onCancel : null;

  let cancelled = false;
  let activeCancel = null;
  const exhausted = new Set();

  const scheduleAttempt = (waitMs, preferred) => {
    if (cancelled) return true;
    const delay = Math.max(0, Number(waitMs) || 0);
    const candidates = collectLiveProviders(preferred).filter((p) => !exhausted.has(p));

    for (const p of candidates) {
      if (typeof p.after === "function") {
        try {
          let localCancelled = false;
          p.after(delay, () => {
            if (!cancelled && !localCancelled) fn();
          });
          activeCancel = () => {
            localCancelled = true;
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

    if (typeof globalThis !== "undefined" && typeof globalThis.setTimeout === "function") {
      const id = globalThis.setTimeout(() => {
        if (!cancelled) fn();
      }, delay);
      activeCancel = () => {
        if (typeof globalThis.clearTimeout === "function") {
          globalThis.clearTimeout(id);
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

export async function closeSocketWithTimeout(ws, timeoutMs = 500, provider = null) {
  if (!ws || typeof ws.close !== "function") return;
  try {
    const p = ws.close();
    if (!p || typeof p.then !== "function") return;
    if (!hasLiveTimerProvider(provider)) {
      await Promise.race([p.catch(() => {}), Promise.resolve()]);
      return;
    }
    let cancelTimer = null;
    await Promise.race([
      p.catch(() => {}),
      new Promise((resolve) => {
        cancelTimer = scheduleSafeTimer(timeoutMs, resolve, { provider, onCancel: resolve });
      }),
    ]);
    cancelTimer?.();
  } catch {}
}

export function defaultWsJsonPath(session = "default") {
  const h = typeof home === "function" ? String(home() || "").replace(/[\\/]+$/, "") : "";
  const sess = String(session || "default").trim() || "default";
  return `${h}/.local/state/herdr-keepd/${sess}/ws.json`;
}

export async function defaultReadWsConfig(session = "default") {
  const path = defaultWsJsonPath(session);
  const raw = await fs.readFile(path, "utf8");
  return JSON.parse(raw);
}

function decodeUtf8BytesFallback(bytes) {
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

function decodeMessageText(raw) {
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) {
    if (typeof TextDecoder === "function") {
      return new TextDecoder().decode(raw);
    }
    return decodeUtf8BytesFallback(raw);
  }
  return String(raw ?? "");
}

function toTargetParams(target) {
  if (!target) return {};
  if (typeof target === "string") {
    return target === "local" ? {} : { machine: target };
  }
  if (typeof target === "object") {
    const out = {};
    if (target.targetCore) out.target_core = target.targetCore;
    if (target.target_core) out.target_core = target.target_core;
    if (target.machine) out.machine = target.machine;
    return out;
  }
  return {};
}

export class KeepClientError extends Error {
  constructor(code, message, details = null) {
    super(message || code);
    this.name = "KeepClientError";
    this.code = code || "client_error";
    this.details = details;
  }
}

function isClosedSocketError(err) {
  if (!err) return false;
  if (err.code === "disconnected") return true;
  const msg = String(err.message || err || "");
  return /websocket.*closed|connection.*closed|actor stopped/i.test(msg);
}

function wsUrlFromCfg(cfg) {
  return cfg?.url || `ws://${cfg?.host || "127.0.0.1"}:${cfg?.port}/ws`;
}

function endpointKeyFromCfg(cfg) {
  if (!cfg || (!cfg.port && !cfg.url)) return null;
  return `${wsUrlFromCfg(cfg)}|${cfg.token || ""}`;
}

export class KeepClient {
  constructor(opts = {}) {
    this.session = opts.session || "default";
    this.clientKind = opts.clientKind || "herdr-app";
    this.clientName = opts.clientName || "herdr-keep";
    this.clientVersion = opts.clientVersion || CLIENT_RELEASE_VERSION;
    this.schemaVersion = Number.isInteger(opts.schemaVersion) ? opts.schemaVersion : CLIENT_SCHEMA_VERSION;
    this.subscribeEvents = opts.subscribeEvents !== false;
    this.readWsConfig = opts.readWsConfig || (() => defaultReadWsConfig(this.session));
    this.connectSocket = opts.connectSocket || ((url) => WebSocket.connect(url));
    this.autoReconnect = opts.autoReconnect !== false;
    this.timerProvider = opts.timerProvider || null;

    this._ws = null;
    this._closed = false;
    this._gen = 0;
    this._nextId = 1;
    this._writeChain = Promise.resolve();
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
    };
  }

  getStatus() {
    return { ...this.statusInfo };
  }

  isConnected() {
    return this.statusInfo.status === "connected" && Boolean(this._ws);
  }

  onEvent(fn) {
    this._eventListeners.add(fn);
    return () => this._eventListeners.delete(fn);
  }

  onStatus(fn) {
    this._statusListeners.add(fn);
    return () => this._statusListeners.delete(fn);
  }

  _setStatus(patch) {
    this.statusInfo = { ...this.statusInfo, ...patch };
    const snap = this.getStatus();
    for (const fn of this._statusListeners) {
      try {
        fn(snap);
      } catch {}
    }
  }

  _resolveConnectWaiters(err = null) {
    this._connectingGen = null;
    const waiters = this._connectWaiters.splice(0, this._connectWaiters.length);
    for (const w of waiters) {
      w.cancelTimer?.();
      if (err) w.reject(err);
      else w.resolve(this.getStatus());
    }
    this._notifyPendingWaiters();
  }

  isBusy() {
    return (
      this._activeRequestCount > 0 ||
      this._pending.size > 0 ||
      this._connectingGen !== null ||
      this._connectWaiters.length > 0
    );
  }

  _notifyPendingWaiters() {
    if (this.isBusy() || this._pendingWaiters.length === 0) return;
    const waiters = this._pendingWaiters.splice(0, this._pendingWaiters.length);
    for (const fn of waiters) {
      try {
        fn(true);
      } catch {}
    }
  }

  pendingCount() {
    return this._pending.size + (this._activeRequestCount > 0 && this._pending.size === 0 ? 1 : 0);
  }

  waitForIdle(timeoutMs = 1500) {
    if (!this.isBusy()) return Promise.resolve(true);
    if (!hasLiveTimerProvider(this.timerProvider)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      let cancelTimer = null;
      const finish = (ok) => {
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

  _cancelAuthProbe() {
    if (this._authProbeTimer) {
      this._authProbeTimer();
      this._authProbeTimer = null;
    }
  }

  _rejectAllPending(code, message) {
    for (const [, p] of this._pending) {
      p.cancelTimer?.();
      p.reject(new KeepClientError(code, message));
    }
    this._pending.clear();
    this._notifyPendingWaiters();
  }

  _invalidateBrokenSocket(ws, err) {
    if (!ws || this._ws !== ws) return;
    this._gen++;
    this._ws = null;
    this._writeChain = Promise.resolve();
    const msg = err?.message || "Connection closed";
    this._rejectAllPending("disconnected", msg);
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

  _enqueueWrite(ws, obj, writeTimeoutMs = 8000) {
    const line = typeof obj === "string" ? obj : JSON.stringify(obj);
    const next = this._writeChain.catch(() => {}).then(async () => {
      if (this._ws !== ws) throw new KeepClientError("disconnected", "WebSocket replaced");
      const writePromise = Promise.resolve(ws.write(line));
      if (!hasLiveTimerProvider(this.timerProvider) || !writeTimeoutMs || writeTimeoutMs <= 0) {
        await writePromise;
        return;
      }
      let cancelTimer = null;
      try {
        await Promise.race([
          writePromise,
          new Promise((_, reject) => {
            cancelTimer = scheduleSafeTimer(
              writeTimeoutMs,
              () => reject(new KeepClientError("disconnected", "WebSocket write timed out")),
              this.timerProvider
            );
          }),
        ]);
      } finally {
        cancelTimer?.();
      }
    });
    this._writeChain = next;
    return next;
  }

  async connect({ timeoutMs = 10000 } = {}) {
    this._closed = false;
    if (this.statusInfo.status === "connected" && this._ws) {
      return this.getStatus();
    }
    const addWaiter = () =>
      new Promise((resolve, reject) => {
        const waiter = { resolve, reject, cancelTimer: null };
        waiter.cancelTimer = scheduleSafeTimer(
          timeoutMs,
          () => {
            const idx = this._connectWaiters.indexOf(waiter);
            if (idx >= 0) this._connectWaiters.splice(idx, 1);
            if (this._connectingGen === this._gen && this._connectWaiters.length === 0) {
              this._connectingGen = null;
              this._notifyPendingWaiters();
            }
            reject(new KeepClientError("timeout", `Daemon connect timed out after ${timeoutMs}ms`));
          },
          this.timerProvider
        );
        this._connectWaiters.push(waiter);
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

    this._runLifecycle(gen);
    return waitPromise;
  }

  async reconnect() {
    if (this._closed) return this.getStatus();
    this._backoffMs = MIN_RECONNECT_MS;
    this._cancelAuthProbe();
    this._authFailureKey = null;
    await this.disconnect({ keepReconnectFalse: false });
    if (this._closed) return this.getStatus();
    return this.connect();
  }

  async disconnect({ keepReconnectFalse = true } = {}) {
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
    this._writeChain = Promise.resolve();
    this._rejectAllPending("disconnected", "Client disconnected");
    this._resolveConnectWaiters(new KeepClientError("disconnected", "Client disconnected"));
    if (keepReconnectFalse) {
      this._setStatus({
        status: "disconnected",
        errorCode: null,
        message: null,
        lastFailure: null,
        managedByApp: false,
      });
    } else {
      this._setStatus({ status: "disconnected", managedByApp: false });
    }
    if (ws) {
      await closeSocketWithTimeout(ws, 500, this.timerProvider);
    }
  }

  async _runLifecycle(gen) {
    if (this._closed || gen !== this._gen) return;
    this._connectingGen = gen;
    // Preserve sticky lastFailure/errorCode across reconnect attempts so banners don't flicker.
    this._setStatus({ status: "connecting" });

    let cfg;
    try {
      cfg = await this.readWsConfig();
    } catch (e) {
      if (this._closed || gen !== this._gen) return;
      const msg = e?.message || "herdr-keepd ws.json not found (daemon offline)";
      const failure = { status: "disconnected", errorCode: "daemon_offline", message: msg };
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
      const failure = { status: "disconnected", errorCode: "daemon_offline", message: err.message };
      this._setStatus({ ...failure, lastFailure: failure });
      this._resolveConnectWaiters(err);
      this._scheduleRetry(gen, this._backoffMs);
      return;
    }

    let ws;
    try {
      ws = await this.connectSocket(url);
    } catch (e) {
      if (this._closed || gen !== this._gen) return;
      const msg = e?.message || `Failed to connect to ${url}`;
      const failure = { status: "disconnected", errorCode: "connect_failed", message: msg };
      this._setStatus({ ...failure, lastFailure: failure });
      this._resolveConnectWaiters(new KeepClientError("connect_failed", msg));
      this._scheduleRetry(gen, this._backoffMs);
      return;
    }

    if (this._closed || gen !== this._gen) {
      await closeSocketWithTimeout(ws, 500, this.timerProvider);
      return;
    }

    this._ws = ws;
    this._writeChain = Promise.resolve();

    // Frame 1 MUST be version-first hello handshake (never send token in headers)
    const helloId = `hello-${this._nextId++}`;
    try {
      await this._enqueueWrite(ws, {
        type: "hello",
        id: helloId,
        token,
        client: {
          kind: this.clientKind,
          name: this.clientName,
          version: this.clientVersion,
          schema_version: this.schemaVersion,
          subscribe_events: this.subscribeEvents,
        },
      });
    } catch (e) {
      this._ws = null;
      await closeSocketWithTimeout(ws, 500, this.timerProvider);
      if (this._closed || gen !== this._gen) return;
      const msg = e?.message || "Send failed";
      const failure = { status: "disconnected", errorCode: "handshake_failed", message: msg };
      this._setStatus({ ...failure, lastFailure: failure });
      this._resolveConnectWaiters(new KeepClientError("handshake_failed", msg));
      this._scheduleRetry(gen, this._backoffMs);
      return;
    }

    // Strict single outstanding ws.read() loop
    let incompatible = false;
    let authTerminal = false;
    let otherTerminalError = false;
    try {
      while (!this._closed && gen === this._gen && this._ws === ws) {
        const raw = await ws.read();
        if (raw === null || raw === undefined) break;
        const txt = decodeMessageText(raw).trim();
        if (!txt) continue;
        let msg;
        try {
          msg = JSON.parse(txt);
        } catch {
          continue;
        }

        if (msg.type === "welcome") {
          const sRange = msg.server_schema_range || { min: 0, max: 0 };
          // Defensive client check: refuse lower server max schema
          if (msg.negotiated_schema !== this.schemaVersion || sRange.max < this.schemaVersion || sRange.min > this.schemaVersion) {
            incompatible = true;
            const err = new KeepClientError(
              "server_too_old",
              `Incompatible schema: client=${this.schemaVersion}, server=[${sRange.min}..${sRange.max}]`,
              msg
            );
            const failure = { status: "incompatible", errorCode: "server_too_old", message: err.message };
            this._setStatus({
              ...failure,
              lastFailure: failure,
              serverSchemaRange: sRange,
              serverVersion: msg.server_version || null,
              negotiatedSchema: null,
              managedByApp: Boolean(msg.managed_by_app),
            });
            this._resolveConnectWaiters(err);
            await closeSocketWithTimeout(ws, 500, this.timerProvider);
            break;
          }

          this._backoffMs = MIN_RECONNECT_MS;
          this._authFailureKey = null;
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
          });
          this._resolveConnectWaiters(null);
          continue;
        }

        if (msg.type === "hello_error") {
          const code = msg.code || "incompatible";
          const isVersion = code === "server_too_old" || code === "client_too_old";
          if (isVersion) incompatible = true;
          const err = new KeepClientError(code, msg.message || code, msg);
          const failure = {
            status: isVersion ? "incompatible" : "error",
            errorCode: code,
            message: msg.message || code,
          };
          if (code === "unauthorized") {
            let freshCfg = null;
            try {
              freshCfg = await this.readWsConfig();
            } catch {}
            if (this._closed || gen !== this._gen) {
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
              pending.resolve(msg.result);
            } else {
              const eObj = msg.error || {};
              pending.reject(new KeepClientError(eObj.code || "rpc_error", eObj.message || "RPC failed", eObj.details));
            }
          }
          continue;
        }

        if (msg.type === "event") {
          for (const fn of this._eventListeners) {
            try {
              fn(msg);
            } catch {}
          }
        }
      }
    } catch (e) {
      if (!this._closed && gen === this._gen && this.statusInfo.status === "connecting") {
        this._resolveConnectWaiters(new KeepClientError("disconnected", e?.message || "Connection closed during handshake"));
      }
    } finally {
      if (this._connectWaiters.length > 0 && (this._connectingGen === gen || (gen === this._gen && this.statusInfo.status === "connecting"))) {
        this._resolveConnectWaiters(new KeepClientError("disconnected", "Connection closed during handshake"));
      } else if (this._connectingGen === gen) {
        this._connectingGen = null;
        this._notifyPendingWaiters();
      }
      if (this._ws === ws) {
        this._ws = null;
      }
      this._rejectAllPending("disconnected", "Connection closed");
      if (!this._closed && gen === this._gen) {
        if (authTerminal) {
          this._scheduleAuthProbe(gen, endpointKey);
        } else {
          if (!incompatible && !otherTerminalError) {
            const errCode = this.statusInfo.errorCode || "disconnected";
            const msg = this.statusInfo.message || "Connection closed";
            const failure = this.statusInfo.lastFailure || { status: "disconnected", errorCode: errCode, message: msg };
            this._setStatus({ status: "disconnected", errorCode: errCode, message: msg, lastFailure: failure });
          }
          this._scheduleRetry(gen, incompatible ? SLOW_RETRY_INCOMPATIBLE_MS : this._backoffMs);
        }
      }
    }
  }

  _scheduleAuthProbe(gen, staleKey) {
    this._cancelAuthProbe();
    if (!this.autoReconnect || this._closed || gen !== this._gen) return;
    this._authProbeTimer = scheduleSafeTimer(
      SLOW_RETRY_INCOMPATIBLE_MS,
      async () => {
        this._authProbeTimer = null;
        if (this._closed || gen !== this._gen) return;
        let cfg = null;
        try {
          cfg = await this.readWsConfig();
        } catch {}
        if (this._closed || gen !== this._gen) return;
        const freshKey = endpointKeyFromCfg(cfg);
        if (freshKey && freshKey !== staleKey) {
          this._authFailureKey = null;
          this._backoffMs = MIN_RECONNECT_MS;
          this._runLifecycle(gen);
        } else {
          this._scheduleAuthProbe(gen, staleKey);
        }
      },
      this.timerProvider
    );
  }

  _scheduleRetry(gen, delayMs) {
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
          this._runLifecycle(gen);
        }
      },
      this.timerProvider
    );
  }

  async ping(timeoutMs = 2500) {
    return await this.request("protocol.describe", {}, { timeoutMs, _retried: true });
  }

  _rpcTimeout(targetOrParams = null, baseMs = DEFAULT_RPC_TIMEOUT_MS) {
    const t = targetOrParams && typeof targetOrParams === "object"
      ? (targetOrParams.machine || targetOrParams.targetCore || targetOrParams.target_core || null)
      : (typeof targetOrParams === "string" && targetOrParams !== "local" ? targetOrParams : null);
    return t ? Math.max(baseMs, 120000) : baseMs;
  }

  async request(method, params = {}, opts = {}) {
    const _retried = Boolean(opts?._retried);
    const timeoutMs = opts?.timeoutMs ?? this._rpcTimeout(params, DEFAULT_RPC_TIMEOUT_MS);
    if (this._closed) {
      throw new KeepClientError("disconnected", "Client disconnected");
    }
    this._activeRequestCount++;
    try {
      if (!this.isConnected()) {
        const staleWs = this._ws;
        try {
          await this.connect({ timeoutMs: Math.min(timeoutMs, 10000) });
        } catch (err) {
          if (!_retried && !this._closed && isClosedSocketError(err)) {
            if (this._ws === staleWs && !this._connectingGen) {
              await this.disconnect({ keepReconnectFalse: false });
            }
            return await this.request(method, params, { timeoutMs, _retried: true });
          }
          throw err;
        }
      }
      const ws = this._ws;
      if (!ws || !this.isConnected()) {
        throw new KeepClientError(this.statusInfo.errorCode || "disconnected", this.statusInfo.message || "Not connected");
      }
      const id = `r-${this._nextId++}`;
      const writeTimeoutMs = Math.min(Math.max(timeoutMs, 1000), 8000);
      return await new Promise((resolve, reject) => {
        const cancelTimer = scheduleSafeTimer(
          timeoutMs,
          () => {
            this._pending.delete(id);
            this._notifyPendingWaiters();
            if (method !== "protocol.describe" && this._ws === ws && !this._closed) {
              this.ping(2500).catch((pingErr) => {
                if (this._ws === ws && (isClosedSocketError(pingErr) || pingErr?.code === "timeout")) {
                  this._invalidateBrokenSocket(ws, pingErr);
                }
              });
            }
            reject(new KeepClientError("timeout", `Request ${method} timed out after ${timeoutMs}ms`));
          },
          {
            provider: this.timerProvider,
            onCancel: () => {
              if (this._pending.has(id)) {
                this._pending.delete(id);
                this._notifyPendingWaiters();
                reject(new KeepClientError("disconnected", `Request ${method} cancelled on teardown`));
              }
            },
          }
        );
        this._pending.set(id, { resolve, reject, cancelTimer });
        this._enqueueWrite(ws, { type: "req", id, method, params }, writeTimeoutMs).catch((err) => {
          if (this._pending.has(id)) {
            cancelTimer();
            this._pending.delete(id);
            this._notifyPendingWaiters();
            if (isClosedSocketError(err)) {
              this._invalidateBrokenSocket(ws, err);
              if (!_retried && !this._closed) {
                resolve(this.request(method, params, { timeoutMs, _retried: true }));
                return;
              }
            }
            reject(err);
          }
        });
      });
    } finally {
      this._activeRequestCount = Math.max(0, this._activeRequestCount - 1);
      this._notifyPendingWaiters();
    }
  }

  // ── Stable Domain RPC Convenience API (layout-agnostic) ──

  describe() {
    return this.request("protocol.describe", {});
  }

  getSnapshot(target = null) {
    const params = target === "local" ? { machine: "local" } : toTargetParams(target);
    return this.request("state.snapshot", params, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  syncSince(target = null, afterSeq = 0) {
    return this.request("sync.since", { ...toTargetParams(target), after_seq: afterSeq }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  pinThread(tabId, pinned = true, target = null, opts = null) {
    const extra = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request("thread.pin", { ...toTargetParams(target), tab_id: tabId, pinned, ...extra }, { timeoutMs: this._rpcTimeout(target, base) });
  }

  settleThread(tabId, settled = true, reason = "manual", target = null, opts = null) {
    const extra = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request("thread.settle", { ...toTargetParams(target), tab_id: tabId, settled, reason, ...extra }, { timeoutMs: this._rpcTimeout(target, base) });
  }

  snoozeThread(tabId, untilMs, target = null, opts = null) {
    const extra = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    return this.request("thread.snooze", { ...toTargetParams(target), tab_id: tabId, until_ms: untilMs, ...extra }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  wakeThread(tabId, target = null, opts = null) {
    const extra = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request("thread.wake", { ...toTargetParams(target), tab_id: tabId, ...extra }, { timeoutMs: this._rpcTimeout(target, base) });
  }

  dismissWoke(tabId, target = null) {
    return this.request("thread.dismiss_woke", { ...toTargetParams(target), tab_id: tabId }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  markUnread(tabId, unread = true, target = null) {
    return this.request("thread.mark_unread", { ...toTargetParams(target), tab_id: tabId, unread }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  markSeen(tabId, seenTurn = 0, target = null) {
    return this.request("thread.mark_seen", { ...toTargetParams(target), tab_id: tabId, seen_turn: seenTurn }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  renameThread(tabId, title = null, target = null) {
    return this.request("thread.rename", { ...toTargetParams(target), tab_id: tabId, title }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  archiveThread(tabId, archived = true, target = null, opts = null) {
    const extra = {};
    if (opts && typeof opts.resumeIfUnloaded === "boolean") extra.resume_if_unloaded = opts.resumeIfUnloaded;
    const base = opts?.resumeIfUnloaded ? 45000 : DEFAULT_RPC_TIMEOUT_MS;
    return this.request("thread.archive", { ...toTargetParams(target), tab_id: tabId, archived, ...extra }, { timeoutMs: this._rpcTimeout(target, base) });
  }

  deleteThread(tabId, target = null) {
    return this.request("thread.delete", { ...toTargetParams(target), tab_id: tabId }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  unloadThread(tabId, force = false, target = null) {
    return this.request("thread.unload", { ...toTargetParams(target), tab_id: tabId, force }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  ackDormantPane(tabId, target = null) {
    return this.request("thread.ack_dormant_pane", { ...toTargetParams(target), tab_id: tabId }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  resumeThread(tabId, fallbackSnapshot = null, target = null, opts = null) {
    const extra = {};
    if (opts && typeof opts.unsettle === "boolean") extra.unsettle = opts.unsettle;
    if (opts && typeof opts.unarchive === "boolean") extra.unarchive = opts.unarchive;
    if (opts && typeof opts.wake === "boolean") extra.wake = opts.wake;
    if (opts && typeof opts.pin === "boolean") extra.pin = opts.pin;
    return this.request(
      "thread.resume",
      { ...toTargetParams(target), tab_id: tabId, fallback_snapshot: fallbackSnapshot, ...extra },
      { timeoutMs: this._rpcTimeout(target, 45000) }
    );
  }

  upsertProject(proj, target = null) {
    return this.request("project.upsert", { ...toTargetParams(target), ...proj }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  renameProject(key, name, target = null) {
    return this.request("project.rename", { ...toTargetParams(target), key, name }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  setProjectColor(key, color = null, target = null) {
    return this.request("project.set_color", { ...toTargetParams(target), key, color }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  reorderProjects(order, target = null) {
    return this.request("project.reorder", { ...toTargetParams(target), order }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  removeProject(key, target = null) {
    return this.request("project.remove", { ...toTargetParams(target), key }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  updateMachineSettings(patch, target = null) {
    return this.request("settings.update", { ...toTargetParams(target), patch }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  resetMachineSettings(key = null, target = null) {
    return this.request("settings.reset_machine", { ...toTargetParams(target), key }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  fsDirs({ path = "~", showHidden = false, offset = 0, limit = 100, query = "", target = null } = {}) {
    return this.request("fs.dirs", { ...toTargetParams(target), path, show_hidden: showHidden, offset, limit, query }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  fsFiles({ path = "~", offset = 0, limit = 120, query = "", target = null } = {}) {
    return this.request("fs.files", { ...toTargetParams(target), path, offset, limit, query }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  fsRepos({ limit = 40, rootSpecs = [], target = null } = {}) {
    return this.request("fs.repos", { ...toTargetParams(target), limit, root_specs: rootSpecs }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  fsStat(path, target = null) {
    return this.request("fs.stat", { ...toTargetParams(target), path }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  fsClone(url, destFolder, target = null) {
    return this.request("fs.clone", { ...toTargetParams(target), url, dest_folder: destFolder }, { timeoutMs: this._rpcTimeout(target, 120000) });
  }

  fsDiff(cwd, target = null) {
    return this.request("fs.diff", { ...toTargetParams(target), cwd }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  fsRead(path, maxBytes = 524288, target = null) {
    return this.request("fs.read", { ...toTargetParams(target), path, max_bytes: maxBytes }, { timeoutMs: this._rpcTimeout(target, DEFAULT_RPC_TIMEOUT_MS) });
  }

  fsBranches(folder, target = null) {
    return this.request("fs.branches", { ...toTargetParams(target), folder }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  probeAgents(target = null) {
    return this.request("env.probe_agents", toTargetParams(target), { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  prepareThread(params, target = null) {
    return this.request("workspace.prepare_thread", { ...toTargetParams(target), ...params }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  refreshGit(folders = [], force = false, target = null) {
    return this.request("git.refresh", { ...toTargetParams(target), folders, force }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  prList(folders = [], target = null) {
    return this.request("pr.list", { ...toTargetParams(target), folders }, { timeoutMs: this._rpcTimeout(target, 45000) });
  }

  runCleanup(force = false, target = null) {
    return this.request("cleanup.run", { ...toTargetParams(target), force }, { timeoutMs: this._rpcTimeout(target, 60000) });
  }

  refreshPeers() {
    return this.request("peer.refresh", {});
  }
}
