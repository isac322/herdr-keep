// Opt-in QA/test UI Monitoring & Interaction Bridge session & transports.
// Excluded from release tarballs and never imported unless ui-bridge is enabled.

import { KeepClient, getDefaultTimerProvider } from "./keep_client.ts";
import type {
  QaActParams,
  QaActResult,
  QaActionKind,
  QaBridgeIncomingRequest,
  QaBridgePeerMeta,
  QaBridgeSessionLike,
  QaBridgeTransport,
  QaFrameCollector,
  QaNodeHandlers,
  QaNodeInput,
  QaNodeSnapshot,
  QaQueryParams,
  QaSnapshotResult,
  UiActionMeta,
  UiPrimitiveInstance,
} from "./keep_types.ts";

interface CommittedQaNode {
  snapshot: Omit<QaNodeSnapshot, "ref">;
  handlers: QaNodeHandlers;
  primitive?: UiPrimitiveInstance | null;
}

function inferActions(node: QaNodeInput): QaActionKind[] {
  if (Array.isArray(node.actions) && node.actions.length > 0) {
    return [...node.actions];
  }
  const h = node.handlers;
  if (!h) return [];
  const out: QaActionKind[] = [];
  if (h.onClick) out.push("click");
  if (h.onDoubleClick) out.push("double_click");
  if (h.onRightClick) out.push("right_click");
  if (h.onHover) out.push("hover");
  if (h.onFocus) out.push("focus");
  if (h.onBlur) out.push("blur");
  if (h.onType) out.push("type");
  if (h.onClear) out.push("clear");
  if (h.onKey) out.push("key");
  if (h.onToggle) out.push("toggle");
  if (h.onSelect) out.push("select");
  if (h.onScrollTo) out.push("scroll_to");
  if (h.onScrollToItem) out.push("scroll_to_item");
  return out;
}

function signatureForNode(n: Omit<QaNodeSnapshot, "ref">): string {
  return [
    n.id,
    n.role,
    n.component ?? "",
    n.parentId ?? "",
    n.label ?? "",
    n.value ?? "",
    n.placeholder ?? "",
    n.enabled ? "1" : "0",
    n.visible ? "1" : "0",
    n.inert ? "1" : "0",
    n.collapsed ? "1" : "0",
    n.focused ? "1" : "0",
    n.checked === undefined ? "" : n.checked ? "1" : "0",
    n.selected === undefined ? "" : n.selected ? "1" : "0",
    n.modal ? "1" : "0",
    n.requiresHover ? "1" : "0",
    n.confirmRequired ? "1" : "0",
    n.hoverParentId ?? "",
    n.actions.join(","),
  ].join("\x1f");
}

function parseRef(refStr: string): { instanceId: string; treeVersion: number; nodeId: string } | null {
  const atPos = refStr.lastIndexOf("@v");
  if (atPos <= 0) return null;
  const colonPos = refStr.indexOf(":", atPos + 2);
  if (colonPos <= atPos + 2) return null;
  const verStr = refStr.slice(atPos + 2, colonPos);
  if (!/^\d+$/.test(verStr)) return null;
  const instanceId = refStr.slice(0, atPos);
  const nodeId = refStr.slice(colonPos + 1);
  if (!instanceId || !nodeId) return null;
  return { instanceId, treeVersion: Number(verStr), nodeId };
}

function errResult(code: string, message: string, details?: Record<string, unknown>): QaActResult {
  return {
    ok: false,
    error: details ? { code, message, details } : { code, message },
  };
}

export class InMemoryQaTransport implements QaBridgeTransport {
  meta: QaBridgePeerMeta | null = null;
  events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  private _onRequest: ((req: QaBridgeIncomingRequest) => Promise<unknown>) | null = null;
  private _reqSeq = 0;

  connect(meta: QaBridgePeerMeta, onRequest: (req: QaBridgeIncomingRequest) => Promise<unknown>): void {
    this.meta = { ...meta };
    this._onRequest = onRequest;
  }

  sendState(patch: Partial<QaBridgePeerMeta>): void {
    if (!this.meta) return;
    this.meta = { ...this.meta, ...patch };
  }

  sendEvent(kind: string, data: Record<string, unknown> = {}): void {
    this.events.push({ kind, data });
  }

  dispose(): void {
    this._onRequest = null;
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this._onRequest) {
      throw new Error("InMemoryQaTransport is not connected");
    }
    const id = `mem-${++this._reqSeq}`;
    return await this._onRequest({ id, method, params });
  }

  async snapshot(): Promise<QaSnapshotResult> {
    return (await this.request("ui.instance.snapshot", {})) as QaSnapshotResult;
  }

  async query(params: QaQueryParams = {}): Promise<{ matches: QaNodeSnapshot[] }> {
    return (await this.request("ui.instance.query", params as Record<string, unknown>)) as {
      matches: QaNodeSnapshot[];
    };
  }

  async act(params: QaActParams): Promise<QaActResult> {
    return (await this.request("ui.instance.act", params as unknown as Record<string, unknown>)) as QaActResult;
  }
}

export class KeepClientQaTransport implements QaBridgeTransport {
  private _client: KeepClient;
  private _meta: QaBridgePeerMeta | null = null;
  private _onRequest: ((req: QaBridgeIncomingRequest) => Promise<unknown>) | null = null;
  private _unsubStatus: (() => void) | null = null;
  private _disposed = false;

  constructor(opts: { session?: string; clientName?: string; autoReconnect?: boolean } = {}) {
    this._client = new KeepClient({
      session: opts.session || "default",
      clientKind: "ui-bridge",
      clientName: opts.clientName || "herdr-keep-ui-bridge",
      subscribeEvents: false,
      autoReconnect: opts.autoReconnect ?? true,
      timerProvider: getDefaultTimerProvider(),
      onServerRequest: async (msg) => {
        await this._handleServerReq(msg);
      },
    });
    this._unsubStatus = this._client.onStatus((st) => {
      if (this._disposed) return;
      if (st.status === "connected" && this._meta) {
        void this._client
          .sendFrame({
            type: "ui_register",
            ...this._meta,
          })
          .catch(() => {});
      } else if (st.errorCode === "ui_bridge_disabled") {
        void this._client.disconnect({ keepReconnectFalse: true });
      }
    });
  }

  private async _handleServerReq(msg: { id: string; method: string; params?: Record<string, unknown> }): Promise<void> {
    if (!this._onRequest || this._disposed) return;
    try {
      const result = await this._onRequest({
        id: msg.id,
        method: msg.method,
        params: msg.params || {},
      });
      await this._client.sendFrame({
        type: "ui_res",
        id: msg.id,
        ok: true,
        result,
      });
    } catch (err: any) {
      await this._client
        .sendFrame({
          type: "ui_res",
          id: msg.id,
          ok: false,
          error: {
            code: String(err?.code || "UI_BRIDGE_ERROR"),
            message: String(err?.message || err || "UI bridge handler failed"),
          },
        })
        .catch(() => {});
    }
  }

  connect(meta: QaBridgePeerMeta, onRequest: (req: QaBridgeIncomingRequest) => Promise<unknown>): void {
    this._meta = { ...meta };
    this._onRequest = onRequest;
    this._client.connect().catch(() => {});
  }

  sendState(patch: Partial<QaBridgePeerMeta>): void {
    if (!this._meta || this._disposed) return;
    this._meta = { ...this._meta, ...patch };
    if (this._client.isConnected()) {
      void this._client
        .sendFrame({
          type: "ui_state",
          instanceId: this._meta.instanceId,
          ...patch,
        })
        .catch(() => {});
    }
  }

  sendEvent(kind: string, data: Record<string, unknown> = {}): void {
    if (!this._meta || this._disposed) return;
    if (this._client.isConnected()) {
      void this._client
        .sendFrame({
          type: "ui_event",
          instanceId: this._meta.instanceId,
          kind,
          data,
        })
        .catch(() => {});
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._onRequest = null;
    try {
      this._unsubStatus?.();
    } catch {}
    this._unsubStatus = null;
    void this._client.disconnect({ keepReconnectFalse: true });
  }
}

export class UiBridgeSession implements QaBridgeSessionLike {
  readonly collector: QaFrameCollector;
  private _transport: QaBridgeTransport;
  private _meta: QaBridgePeerMeta;
  private _notify: (() => void) | null;
  private _spawn: ((fn: (cx: Record<string, any>) => Promise<void> | void) => any) | null;
  private _treeVersion = 0;
  private _renderEpoch = 0;
  private _lastFrameMs = 0;
  private _lastTreeSig = "";
  private _lastReportedKey = "";
  private _committed: CommittedQaNode[] = [];
  private _committedById = new Map<string, CommittedQaNode>();
  private _hoveredIds = new Set<string>();
  private _disposed = false;
  private _pendingActRejectors = new Set<() => void>();

  // Frame-local collection scratch state
  private _building: CommittedQaNode[] = [];
  private _buildingById = new Map<string, number>();
  private _duplicateIds: string[] = [];
  private _inertStack: boolean[] = [];
  private _collapsedStack: boolean[] = [];
  private _hoverStack: Array<string | null> = [];
  private _parentStack: Array<string | null> = [];

  constructor(opts: {
    instanceId: string;
    modName: string;
    slot?: string | null;
    overlay?: string | null;
    modal?: boolean;
    visible?: boolean;
    transport: QaBridgeTransport;
    notify?: (() => void) | null;
    spawn?: ((fn: (cx: Record<string, any>) => Promise<void> | void) => any) | null;
  }) {
    this._meta = {
      instanceId: opts.instanceId,
      mod: opts.modName,
      slot: opts.slot ?? null,
      overlay: opts.overlay ?? null,
      modal: Boolean(opts.modal),
      visible: opts.visible !== false,
      treeVersion: 0,
      renderEpoch: 0,
      focused: false,
      busy: false,
    };
    this._transport = opts.transport;
    this._notify = typeof opts.notify === "function" ? opts.notify : null;
    this._spawn = typeof opts.spawn === "function" ? opts.spawn : null;

    const session = this;
    this.collector = {
      instanceId: opts.instanceId,
      modName: opts.modName,
      register(node: QaNodeInput): void {
        session._registerNode(node);
      },
      pushInert(inert: boolean): void {
        session._inertStack.push(Boolean(inert));
      },
      popInert(): void {
        session._inertStack.pop();
      },
      pushCollapsed(collapsed: boolean): void {
        session._collapsedStack.push(Boolean(collapsed));
      },
      popCollapsed(): void {
        session._collapsedStack.pop();
      },
      pushHoverParent(parentId: string | null): void {
        session._hoverStack.push(parentId ?? null);
      },
      popHoverParent(): void {
        session._hoverStack.pop();
      },
      pushParent(parentId: string | null): void {
        session._parentStack.push(parentId ?? null);
      },
      popParent(): void {
        session._parentStack.pop();
      },
    };

    this._transport.connect({ ...this._meta }, async (req) => {
      return await this._handleRequest(req);
    });
  }

  get treeVersion(): number {
    return this._treeVersion;
  }

  get renderEpoch(): number {
    return this._renderEpoch;
  }

  get lastFrameMs(): number {
    return this._lastFrameMs;
  }

  get duplicateIds(): string[] {
    return [...this._duplicateIds];
  }

  beginFrame(): void {
    this._renderEpoch += 1;
    this._building = [];
    this._buildingById.clear();
    this._duplicateIds.length = 0;
    this._inertStack.length = 0;
    this._collapsedStack.length = 0;
    this._hoverStack.length = 0;
    this._parentStack.length = 0;
  }

  private _isInert(): boolean {
    for (let i = 0; i < this._inertStack.length; i++) {
      if (this._inertStack[i]) return true;
    }
    return false;
  }

  private _isCollapsed(): boolean {
    for (let i = 0; i < this._collapsedStack.length; i++) {
      if (this._collapsedStack[i]) return true;
    }
    return false;
  }

  private _currentHoverParent(): string | undefined {
    for (let i = this._hoverStack.length - 1; i >= 0; i--) {
      const p = this._hoverStack[i];
      if (p) return p;
    }
    return undefined;
  }

  private _currentParent(): string | undefined {
    for (let i = this._parentStack.length - 1; i >= 0; i--) {
      const p = this._parentStack[i];
      if (p) return p;
    }
    return undefined;
  }

  private _registerNode(node: QaNodeInput): void {
    if (!node.id) return;
    const hoverParentId = node.hoverParentId ?? this._currentHoverParent();
    const parentId = node.parentId ?? this._currentParent();
    const snapshot: Omit<QaNodeSnapshot, "ref"> = {
      id: node.id,
      instanceId: this._meta.instanceId,
      mod: this._meta.mod,
      role: node.role,
      ...(node.component ? { component: node.component } : {}),
      ...(parentId ? { parentId } : {}),
      ...(node.label != null ? { label: String(node.label) } : {}),
      ...(node.value !== undefined && node.value !== null ? { value: node.value } : {}),
      ...(node.placeholder != null ? { placeholder: String(node.placeholder) } : {}),
      enabled: node.enabled !== false,
      visible: node.visible !== false,
      inert: this._isInert(),
      collapsed: this._isCollapsed(),
      focused: Boolean(node.focused),
      ...(node.checked !== undefined ? { checked: Boolean(node.checked) } : {}),
      ...(node.selected !== undefined ? { selected: Boolean(node.selected) } : {}),
      ...(node.modal ? { modal: true } : {}),
      ...(hoverParentId ? { hoverParentId } : {}),
      ...((node.requiresHover !== undefined ? node.requiresHover : Boolean(hoverParentId))
        ? { requiresHover: true }
        : {}),
      ...(node.confirmRequired ? { confirmRequired: true } : {}),
      actions: inferActions(node),
      ...(node.meta ? { meta: node.meta } : {}),
    };
    const entry: CommittedQaNode = {
      snapshot,
      handlers: node.handlers || {},
      ...(node.primitive ? { primitive: node.primitive } : {}),
    };
    const prevIdx = this._buildingById.get(node.id);
    if (prevIdx !== undefined) {
      if (!this._duplicateIds.includes(node.id)) {
        this._duplicateIds.push(node.id);
        this._transport.sendEvent("duplicate_id", {
          id: node.id,
          mod: this._meta.mod,
          instanceId: this._meta.instanceId,
          renderEpoch: this._renderEpoch,
        });
      }
      this._building[prevIdx] = entry;
    } else {
      this._buildingById.set(node.id, this._building.length);
      this._building.push(entry);
    }
  }

  endFrame(elapsedMs: number): void {
    this._lastFrameMs = elapsedMs;
    const anyFocused = this._building.some((n) => n.snapshot.focused);
    const hasModal = Boolean(this._meta.modal || this._building.some((n) => n.snapshot.modal));
    this._meta.focused = anyFocused;
    this._meta.modal = hasModal;

    const sigParts = [
      this._meta.visible !== false ? "1" : "0",
      hasModal ? "1" : "0",
      ...this._building.map((n) => signatureForNode(n.snapshot)),
    ];
    const sig = sigParts.join("\n");
    if (sig !== this._lastTreeSig) {
      this._lastTreeSig = sig;
      this._treeVersion += 1;
    }

    this._committed = this._building;
    this._committedById = new Map();
    for (const entry of this._committed) {
      this._committedById.set(entry.snapshot.id, entry);
    }
    this._building = [];
    this._buildingById.clear();

    const reportKey = `${this._treeVersion}|${this._meta.visible !== false}|${hasModal}|${anyFocused}|${Boolean(this._meta.busy)}`;
    if (reportKey !== this._lastReportedKey) {
      this._lastReportedKey = reportKey;
      this._meta.treeVersion = this._treeVersion;
      this._meta.renderEpoch = this._renderEpoch;
      this._transport.sendState({
        treeVersion: this._treeVersion,
        renderEpoch: this._renderEpoch,
        visible: this._meta.visible,
        modal: hasModal,
        focused: anyFocused,
        busy: this._meta.busy,
      });
    }
  }

  setMeta(patch: Partial<QaBridgePeerMeta>): void {
    const delta: Partial<QaBridgePeerMeta> = {};
    for (const key of Object.keys(patch) as Array<keyof QaBridgePeerMeta>) {
      const nextVal = patch[key];
      if (nextVal !== undefined && this._meta[key] !== nextVal) {
        (this._meta as any)[key] = nextVal;
        (delta as any)[key] = nextVal;
      }
    }
    if (Object.keys(delta).length > 0) {
      this._transport.sendState(delta);
    }
  }

  emitEvent(kind: string, data: Record<string, unknown> = {}): void {
    this._transport.sendEvent(kind, data);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    for (const rejectPending of [...this._pendingActRejectors]) {
      try {
        rejectPending();
      } catch {}
    }
    this._pendingActRejectors.clear();
    this._committed = [];
    this._committedById.clear();
    this._building = [];
    this._buildingById.clear();
    this._transport.dispose();
  }

  private _withRef(n: Omit<QaNodeSnapshot, "ref">): QaNodeSnapshot {
    return {
      ref: `${this._meta.instanceId}@v${this._treeVersion}:${n.id}`,
      ...n,
    };
  }

  private async _handleRequest(req: QaBridgeIncomingRequest): Promise<unknown> {
    const params = req.params || {};
    if (req.method === "ui.instance.snapshot") {
      return this.snapshot();
    }
    if (req.method === "ui.instance.query") {
      return this.query(params as QaQueryParams);
    }
    if (req.method === "ui.instance.act") {
      if (this._disposed) {
        const err = new Error(`UI bridge session '${this._meta.instanceId}' is closed`) as Error & { code?: string };
        err.code = "VIEW_CLOSED";
        throw err;
      }
      if (!this._spawn) {
        return this.act(params as unknown as QaActParams);
      }
      return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          this._pendingActRejectors.delete(rejectClosed);
          fn();
        };
        const rejectClosed = () => {
          finish(() => {
            const err = new Error(`UI bridge session '${this._meta.instanceId}' is closed`) as Error & {
              code?: string;
            };
            err.code = "VIEW_CLOSED";
            reject(err);
          });
        };
        this._pendingActRejectors.add(rejectClosed);
        let spawnRes: any;
        try {
          spawnRes = this._spawn!((hostCx) => {
            this._pendingActRejectors.delete(rejectClosed);
            if (this._disposed) {
              rejectClosed();
              return;
            }
            try {
              const res = this.act(params as unknown as QaActParams, hostCx);
              finish(() => resolve(res));
            } catch (err) {
              finish(() => reject(err));
            }
          });
        } catch (err) {
          finish(() => reject(err));
          return;
        }
        if (spawnRes === null) {
          rejectClosed();
        }
      });
    }
    throw new Error(`Unknown UI bridge instance method: ${req.method}`);
  }

  snapshot(): QaSnapshotResult {
    return {
      instanceId: this._meta.instanceId,
      mod: this._meta.mod,
      slot: this._meta.slot ?? null,
      overlay: this._meta.overlay ?? null,
      modal: Boolean(this._meta.modal),
      visible: this._meta.visible !== false,
      treeVersion: this._treeVersion,
      renderEpoch: this._renderEpoch,
      frameRenderMs: Number(this._lastFrameMs.toFixed(3)),
      nodes: this._committed.map((n) => this._withRef(n.snapshot)),
      ...(this._duplicateIds.length > 0 ? { duplicateIds: [...this._duplicateIds] } : {}),
    };
  }

  query(params: QaQueryParams = {}): { matches: QaNodeSnapshot[] } {
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(params.limit, 500) : 50;
    const textNeedle = params.textContains ? String(params.textContains).toLowerCase() : null;
    const stateFilter = params.state ? String(params.state).toLowerCase() : null;
    const matches: QaNodeSnapshot[] = [];

    for (const entry of this._committed) {
      const s = entry.snapshot;
      if (params.id && s.id !== params.id) continue;
      if (params.role && s.role !== params.role) continue;
      if (typeof params.visible === "boolean" && s.visible !== params.visible) continue;
      if (typeof params.enabled === "boolean" && s.enabled !== params.enabled) continue;
      if (textNeedle) {
        const hay = `${s.label ?? ""} ${s.value ?? ""} ${s.placeholder ?? ""} ${s.id}`.toLowerCase();
        if (!hay.includes(textNeedle)) continue;
      }
      if (stateFilter) {
        if (stateFilter === "focused" && !s.focused) continue;
        if (stateFilter === "disabled" && s.enabled) continue;
        if (stateFilter === "enabled" && !s.enabled) continue;
        if (stateFilter === "checked" && !s.checked) continue;
        if (stateFilter === "selected" && !s.selected) continue;
        if (stateFilter === "inert" && !s.inert) continue;
        if (stateFilter === "collapsed" && !s.collapsed) continue;
      }
      matches.push(this._withRef(s));
      if (matches.length >= limit) break;
    }
    return { matches };
  }

  act(params: QaActParams, hostCx?: Record<string, any> | null): QaActResult {
    let targetId = params.id ? String(params.id) : "";
    if (params.ref) {
      const parsed = parseRef(String(params.ref));
      if (!parsed) {
        return errResult("INVALID_PARAMS", `Malformed ref '${params.ref}'`);
      }
      if (parsed.instanceId !== this._meta.instanceId) {
        return errResult(
          "NODE_NOT_FOUND",
          `Ref '${params.ref}' belongs to '${parsed.instanceId}', not '${this._meta.instanceId}'`
        );
      }
      if (parsed.treeVersion !== this._treeVersion && !params.forceStale) {
        return errResult("STALE_REF", `Ref '${params.ref}' is stale (current treeVersion=${this._treeVersion})`, {
          expectedVersion: parsed.treeVersion,
          currentVersion: this._treeVersion,
        });
      }
      targetId = parsed.nodeId;
    }

    if (!targetId) {
      return errResult("INVALID_PARAMS", "ui.instance.act requires 'ref' or 'id'");
    }

    const entry = this._committedById.get(targetId);
    if (!entry) {
      return errResult("NODE_NOT_FOUND", `No node '${targetId}' in '${this._meta.instanceId}'`);
    }

    const s = entry.snapshot;
    if (s.inert) {
      return errResult("NODE_INERT", `Node '${targetId}' is inside an inert region`);
    }
    if (s.collapsed) {
      return errResult("NODE_COLLAPSED", `Node '${targetId}' is inside a collapsed container`);
    }
    if (!s.visible) {
      return errResult("NODE_NOT_VISIBLE", `Node '${targetId}' is not visible`);
    }

    const synthCx: Record<string, any> = {
      stop_propagation: () => {},
      notify: () => {
        if (typeof hostCx?.notify === "function") {
          try {
            hostCx.notify();
          } catch {}
        }
        try {
          this._notify?.();
        } catch {}
      },
      ...(hostCx?.timer ? { timer: hostCx.timer } : {}),
      ...(typeof hostCx?.sleep === "function" ? { sleep: (ms?: number) => hostCx.sleep(ms) } : {}),
      spawn: (fn: (cAsync: Record<string, any>) => Promise<void> | void) => {
        if (typeof fn !== "function") return null;
        if (typeof hostCx?.spawn === "function") return hostCx.spawn(fn);
        if (this._spawn) return this._spawn(fn);
        let canceled = false;
        Promise.resolve()
          .then(() => (canceled ? undefined : fn(synthCx)))
          .catch(() => {});
        return {
          cancel: () => {
            canceled = true;
          },
        };
      },
    };

    if (s.requiresHover && params.action !== "hover") {
      const hoverKey = s.hoverParentId || s.id;
      if (!this._hoveredIds.has(hoverKey) && !this._hoveredIds.has(s.id)) {
        if (params.revealHover) {
          this._hoveredIds.add(hoverKey);
          const parentEntry = this._committedById.get(hoverKey);
          if (parentEntry?.primitive) {
            parentEntry.primitive.invoke("hover", { value: true }, { source: params.source ?? "agent", cx: synthCx });
          } else {
            parentEntry?.handlers.onHover?.(true, synthCx);
          }
        } else {
          return errResult("NOT_VISIBLE_UNTIL_HOVERED", `Node '${targetId}' requires hovering '${hoverKey}' first`);
        }
      }
    }
    if (s.confirmRequired && (params.source ?? "agent") === "agent" && !params.allowConfirm) {
      return errResult(
        "CONFIRM_REQUIRED",
        `Node '${targetId}' requires allowConfirm=true because it is destructive/confirm-gated`
      );
    }
    const allowDisabled = params.action === "hover" || params.action === "focus" || params.action === "blur";
    if (!allowDisabled && !s.enabled) {
      return errResult("NODE_DISABLED", `Node '${targetId}' is disabled`);
    }

    const h = entry.handlers;
    const ev = {
      button: params.action === "right_click" ? "right" : params.action === "middle_click" ? "middle" : "left",
    };

    if (entry.primitive) {
      if (params.action === "hover") {
        const hovered = params.value !== false && params.value !== "false";
        if (hovered) this._hoveredIds.add(s.id);
        else this._hoveredIds.delete(s.id);
      }
      const meta: UiActionMeta = {
        source: params.source ?? "agent",
        cx: synthCx,
        ev,
        allowConfirm: params.allowConfirm,
        revealHover: params.revealHover,
        delta: params.delta,
        fromKey: params.fromKey,
        toKey: params.toKey,
        after: params.after,
      };
      const inv = entry.primitive.invoke(params.action, params, meta);
      if (!inv.ok) {
        return { ok: false, error: inv.error || { code: "UI_BRIDGE_ERROR", message: "Primitive action failed" } };
      }
      try {
        if (typeof hostCx?.notify === "function") hostCx.notify();
      } catch {}
      try {
        this._notify?.();
      } catch {}
      this._transport.sendEvent("act_completed", {
        id: s.id,
        action: params.action,
        source: params.source ?? "agent",
        treeVersion: this._treeVersion,
      });
      return {
        ok: true,
        ref: `${this._meta.instanceId}@v${this._treeVersion}:${s.id}`,
        id: s.id,
        treeVersion: this._treeVersion,
      };
    }

    switch (params.action) {
      case "hover": {
        const hovered = params.value !== false && params.value !== "false";
        if (hovered) this._hoveredIds.add(s.id);
        else this._hoveredIds.delete(s.id);
        if (h.onHover) h.onHover(hovered, synthCx);
        else if (
          !s.actions.includes("hover") &&
          s.hoverParentId === undefined &&
          !s.requiresHover &&
          s.role !== "row"
        ) {
          // Hover tracking still updates _hoveredIds even on plain rows so child hover-reveal actions work
        }
        break;
      }
      case "click": {
        if (h.onClick) h.onClick(ev, synthCx);
        else if (h.onToggle) h.onToggle(undefined, synthCx);
        else return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'click'`);
        break;
      }
      case "double_click": {
        if (!h.onDoubleClick) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'double_click'`);
        }
        h.onDoubleClick(ev, synthCx);
        break;
      }
      case "right_click": {
        if (!h.onRightClick) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'right_click'`);
        }
        h.onRightClick(ev, synthCx);
        break;
      }
      case "focus": {
        if (!h.onFocus) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'focus'`);
        }
        h.onFocus(synthCx);
        break;
      }
      case "blur": {
        if (!h.onBlur) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'blur'`);
        }
        h.onBlur(synthCx);
        break;
      }
      case "type": {
        if (!h.onType) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'type'`);
        }
        h.onType(String(params.text ?? ""), synthCx, { replace: params.replace });
        break;
      }
      case "clear": {
        if (h.onClear) h.onClear(synthCx);
        else if (h.onType) h.onType("", synthCx, { replace: true });
        else return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'clear'`);
        break;
      }
      case "key": {
        if (!h.onKey) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'key'`);
        }
        h.onKey(String(params.key ?? ""), synthCx);
        break;
      }
      case "toggle": {
        if (h.onToggle) {
          const next = typeof params.value === "boolean" ? params.value : undefined;
          h.onToggle(next, synthCx);
        } else if (h.onClick) {
          h.onClick(ev, synthCx);
        } else {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'toggle'`);
        }
        break;
      }
      case "select": {
        if (h.onSelect) {
          h.onSelect(params.value, synthCx);
        } else if (h.onClick) {
          h.onClick(ev, synthCx);
        } else {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'select'`);
        }
        break;
      }
      case "scroll_to": {
        if (!h.onScrollTo) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'scroll_to'`);
        }
        h.onScrollTo(Number(params.index ?? params.value ?? 0), synthCx);
        break;
      }
      case "scroll_to_item": {
        if (!h.onScrollToItem) {
          return errResult("UNSUPPORTED_ACTION", `Node '${targetId}' does not support 'scroll_to_item'`);
        }
        h.onScrollToItem(Number(params.index ?? 0), params.itemKey, synthCx);
        break;
      }
      default:
        return errResult("UNSUPPORTED_ACTION", `Unknown action '${String(params.action)}'`);
    }

    try {
      if (typeof hostCx?.notify === "function") hostCx.notify();
    } catch {}
    try {
      this._notify?.();
    } catch {}

    return {
      ok: true,
      ref: `${this._meta.instanceId}@v${this._treeVersion}:${s.id}`,
      id: s.id,
      treeVersion: this._treeVersion,
    };
  }
}
