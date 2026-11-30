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

/**
 * Registers the active mod runtime timer provider ({ sleep, after }) for environments without global setTimeout.
 */
export function setDefaultTimerProvider(provider) {
  _defaultTimerProvider = provider || null;
}

/**
 * Schedules a cancellable one-shot timer without assuming global setTimeout/clearTimeout exist.
 */
export function scheduleSafeTimer(delayMs, fn, provider = null) {
  const ms = Math.max(0, Number(delayMs) || 0);
  let cancelled = false;
  const p = provider || _defaultTimerProvider;
  // Prefer cx.timer.after (bound to live View lifetime) over async spawn sleep.
  if (p && typeof p.after === "function") {
    try {
      p.after(ms, () => {
        if (!cancelled) fn();
      });
      return () => {
        cancelled = true;
      };
    } catch {}
  }
  if (p && typeof p.sleep === "function") {
    try {
      Promise.resolve(p.sleep(ms))
        .then(() => {
          if (!cancelled) fn();
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    } catch {}
  }
  if (typeof globalThis !== "undefined" && typeof globalThis.setTimeout === "function") {
    const id = globalThis.setTimeout(() => {
      if (!cancelled) fn();
    }, ms);
    return () => {
      cancelled = true;
      if (typeof globalThis.clearTimeout === "function") {
        globalThis.clearTimeout(id);
      }
    };
  }
  return () => {
    cancelled = true;
  };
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
      cancelTimer = scheduleSafeTimer(timeoutMs, () => finish(false), this.timerProvider);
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
    const msg = err?.message || "Connection closed";
    this._rejectAllPending("disconnected", msg);
    this._resolveConnectWaiters(new KeepClientError("disconnected", msg));
    this._setStatus({
      status: "disconnected",
      errorCode: "disconnected",
      message: msg,
      lastFailure: { status: "disconnected", errorCode: "disconnected", message: msg },
    });
    try {
      const p = ws.close?.();
      p?.catch?.(() => {});
    } catch {}
    if (this.autoReconnect && !this._closed) {
      this._scheduleRetry(this._gen, this._backoffMs);
    }
  }

  _enqueueWrite(ws, obj) {
    const line = typeof obj === "string" ? obj : JSON.stringify(obj);
    const next = this._writeChain.catch(() => {}).then(async () => {
      if (this._ws !== ws) throw new KeepClientError("disconnected", "WebSocket replaced");
      await ws.write(line);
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
      try {
        const p = ws.close?.();
        if (p && typeof p.then === "function") {
          Promise.race([p.catch(() => {}), new Promise((r) => scheduleSafeTimer(500, r, this.timerProvider))]);
        }
      } catch {}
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
      try { await ws.close(); } catch {}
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
      try { await ws.close(); } catch {}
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
            try { await ws.close(); } catch {}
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
              try { await ws.close(); } catch {}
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
            try { await ws.close(); } catch {}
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
          try { await ws.close(); } catch {}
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

  async request(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, _retried = false } = {}) {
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
      return await new Promise((resolve, reject) => {
        const cancelTimer = scheduleSafeTimer(
          timeoutMs,
          () => {
            this._pending.delete(id);
            this._notifyPendingWaiters();
            reject(new KeepClientError("timeout", `Request ${method} timed out after ${timeoutMs}ms`));
          },
          this.timerProvider
        );
        this._pending.set(id, { resolve, reject, cancelTimer });
        this._enqueueWrite(ws, { type: "req", id, method, params }).catch((err) => {
          if (this._pending.has(id)) {
            cancelTimer();
            this._pending.delete(id);
            this._notifyPendingWaiters();
            if (!_retried && !this._closed && isClosedSocketError(err)) {
              this._invalidateBrokenSocket(ws, err);
              resolve(this.request(method, params, { timeoutMs, _retried: true }));
              return;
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
    return this.request("state.snapshot", params);
  }

  syncSince(target = null, afterSeq = 0) {
    return this.request("sync.since", { ...toTargetParams(target), after_seq: afterSeq });
  }

  pinThread(tabId, pinned = true, target = null) {
    return this.request("thread.pin", { ...toTargetParams(target), tab_id: tabId, pinned });
  }

  settleThread(tabId, settled = true, reason = "manual", target = null) {
    return this.request("thread.settle", { ...toTargetParams(target), tab_id: tabId, settled, reason });
  }

  snoozeThread(tabId, untilMs, target = null) {
    return this.request("thread.snooze", { ...toTargetParams(target), tab_id: tabId, until_ms: untilMs });
  }

  wakeThread(tabId, target = null) {
    return this.request("thread.wake", { ...toTargetParams(target), tab_id: tabId });
  }

  dismissWoke(tabId, target = null) {
    return this.request("thread.dismiss_woke", { ...toTargetParams(target), tab_id: tabId });
  }

  markUnread(tabId, unread = true, target = null) {
    return this.request("thread.mark_unread", { ...toTargetParams(target), tab_id: tabId, unread });
  }

  markSeen(tabId, seenTurn = 0, target = null) {
    return this.request("thread.mark_seen", { ...toTargetParams(target), tab_id: tabId, seen_turn: seenTurn });
  }

  renameThread(tabId, title = null, target = null) {
    return this.request("thread.rename", { ...toTargetParams(target), tab_id: tabId, title });
  }

  archiveThread(tabId, archived = true, target = null) {
    return this.request("thread.archive", { ...toTargetParams(target), tab_id: tabId, archived });
  }

  deleteThread(tabId, target = null) {
    return this.request("thread.delete", { ...toTargetParams(target), tab_id: tabId });
  }

  unloadThread(tabId, force = false, target = null) {
    return this.request("thread.unload", { ...toTargetParams(target), tab_id: tabId, force });
  }

  ackDormantPane(tabId, target = null) {
    return this.request("thread.ack_dormant_pane", { ...toTargetParams(target), tab_id: tabId });
  }

  resumeThread(tabId, fallbackSnapshot = null, target = null) {
    return this.request("thread.resume", { ...toTargetParams(target), tab_id: tabId, fallback_snapshot: fallbackSnapshot });
  }

  upsertProject(proj, target = null) {
    return this.request("project.upsert", { ...toTargetParams(target), ...proj });
  }

  renameProject(key, name, target = null) {
    return this.request("project.rename", { ...toTargetParams(target), key, name });
  }

  setProjectColor(key, color = null, target = null) {
    return this.request("project.set_color", { ...toTargetParams(target), key, color });
  }

  reorderProjects(order, target = null) {
    return this.request("project.reorder", { ...toTargetParams(target), order });
  }

  removeProject(key, target = null) {
    return this.request("project.remove", { ...toTargetParams(target), key });
  }

  updateMachineSettings(patch, target = null) {
    return this.request("settings.update", { ...toTargetParams(target), patch });
  }

  resetMachineSettings(key = null, target = null) {
    return this.request("settings.reset_machine", { ...toTargetParams(target), key });
  }

  fsDirs({ path = "~", showHidden = false, offset = 0, limit = 100, query = "", target = null } = {}) {
    return this.request("fs.dirs", { ...toTargetParams(target), path, show_hidden: showHidden, offset, limit, query });
  }

  fsFiles({ path = "~", offset = 0, limit = 120, query = "", target = null } = {}) {
    return this.request("fs.files", { ...toTargetParams(target), path, offset, limit, query });
  }

  fsRepos({ limit = 40, rootSpecs = [], target = null } = {}) {
    return this.request("fs.repos", { ...toTargetParams(target), limit, root_specs: rootSpecs });
  }

  fsStat(path, target = null) {
    return this.request("fs.stat", { ...toTargetParams(target), path });
  }

  fsClone(url, destFolder, target = null) {
    return this.request("fs.clone", { ...toTargetParams(target), url, dest_folder: destFolder }, { timeoutMs: 120000 });
  }

  fsDiff(cwd, target = null) {
    return this.request("fs.diff", { ...toTargetParams(target), cwd });
  }

  fsRead(path, maxBytes = 524288, target = null) {
    return this.request("fs.read", { ...toTargetParams(target), path, max_bytes: maxBytes });
  }

  probeAgents(target = null) {
    return this.request("env.probe_agents", toTargetParams(target));
  }

  prepareThread(params, target = null) {
    return this.request("workspace.prepare_thread", { ...toTargetParams(target), ...params });
  }

  refreshGit(folders = [], force = false, target = null) {
    return this.request("git.refresh", { ...toTargetParams(target), folders, force });
  }

  prList(folders = [], target = null) {
    return this.request("pr.list", { ...toTargetParams(target), folders });
  }

  runCleanup(force = false, target = null) {
    return this.request("cleanup.run", { ...toTargetParams(target), force });
  }

  refreshPeers() {
    return this.request("peer.refresh", {});
  }
}
