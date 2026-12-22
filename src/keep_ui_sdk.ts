// Headless UI SDK core: definePrimitive(state + api + allow) and atomic behaviors
// shared by user GPUI interactions, the opt-in QA bridge, and headless JS unit tests.

import type {
  QaActionKind,
  QaNodeInput,
  QaNodeRole,
  UiActionMeta,
  UiAllowDecision,
  UiAllowFn,
  UiPrimitiveInstance,
} from "./keep_types.ts";

const PASSIVE_ACTIONS = new Set(["hover", "focus", "blur"]);

function normalizeAllowDecision(raw: UiAllowDecision | boolean | string | null | undefined): UiAllowDecision {
  if (raw === undefined || raw === null || raw === true) return { ok: true };
  if (raw === false)
    return { ok: false, code: "ACTION_CANCELLED", message: "Action rejected by component allow guard" };
  if (typeof raw === "string") return { ok: false, code: "ACTION_CANCELLED", message: raw };
  return raw;
}

export interface PrimitiveSpec<
  P extends Record<string, any>,
  S extends Record<string, any>,
  A extends Record<string, (...args: any[]) => any>,
> {
  name: string;
  role: QaNodeRole | ((props: P, state: S) => QaNodeRole);
  state: (props: P) => S;
  allow?: (
    action: string,
    payload: any,
    state: S,
    meta: UiActionMeta,
    props: P
  ) => UiAllowDecision | boolean | string | null | undefined;
  api: (ctx: { props: P; get: () => S; set: (patch: Partial<S>) => S }) => A;
  actions: (props: P, state: S) => QaActionKind[];
  dispatch: (
    action: string,
    payload: any,
    ctx: { props: P; state: S; api: A; meta: UiActionMeta }
  ) => { handled: true; result?: unknown } | { handled: false };
  describe?: (props: P, state: S) => Omit<QaNodeInput, "id" | "role" | "component" | "primitive" | "actions">;
}

export function definePrimitive<
  P extends Record<string, any>,
  S extends Record<string, any>,
  A extends Record<string, (...args: any[]) => any>,
>(spec: PrimitiveSpec<P, S, A>): (id: string, props: P) => UiPrimitiveInstance<S, A> {
  return (id: string, props: P): UiPrimitiveInstance<S, A> => {
    const state = spec.state(props);
    const set = (patch: Partial<S>): S => Object.assign(state, patch);
    const get = (): S => state;
    // Built on first use: a render mounts hundreds of controls and almost none are pressed.
    let rawApi: A | null = null;
    const getApi = (): A => (rawApi ??= spec.api({ props, get, set }));

    const role: QaNodeRole = typeof spec.role === "function" ? spec.role(props, state) : spec.role;

    const allow = (action: string, payload: any, meta: UiActionMeta): UiAllowDecision => {
      if (state.enabled === false && !PASSIVE_ACTIONS.has(action)) {
        return { ok: false, code: "NODE_DISABLED", message: `Node '${id}' is disabled` };
      }
      if (
        state.confirmRequired &&
        (meta.source ?? "agent") === "agent" &&
        !meta.allowConfirm &&
        !PASSIVE_ACTIONS.has(action)
      ) {
        return {
          ok: false,
          code: "CONFIRM_REQUIRED",
          message: `Node '${id}' requires --allow-confirm / allowConfirm=true because it is destructive/confirm-gated`,
        };
      }
      if (spec.allow) {
        const d1 = normalizeAllowDecision(spec.allow(action, payload, state, meta, props));
        if (!d1.ok) return d1;
      }
      const userAllow = props.allow as UiAllowFn<S> | undefined;
      if (typeof userAllow === "function") {
        const d2 = normalizeAllowDecision(userAllow(action, payload, state, meta));
        if (!d2.ok) return d2;
      }
      return { ok: true };
    };

    const invoke = (
      action: string,
      payload: any,
      meta: UiActionMeta
    ): { ok: boolean; result?: unknown; error?: { code: string; message: string } } => {
      const gate = allow(action, payload, meta);
      if (!gate.ok) {
        return { ok: false, error: { code: gate.code, message: gate.message } };
      }
      const res = spec.dispatch(action, payload, { props, state, api: getApi(), meta });
      if (!res.handled) {
        return {
          ok: false,
          error: { code: "UNSUPPORTED_ACTION", message: `Node '${id}' (${spec.name}) does not support '${action}'` },
        };
      }
      return { ok: true, ...(res.result !== undefined ? { result: res.result } : {}) };
    };

    // Methods must reach the instance through `this`, never a captured variable: a closure over the object that
    // holds it is a reference cycle, and only a full QuickJS collection (inside some render) can free one.
    return {
      id,
      component: spec.name,
      role,
      state,
      get api() {
        return getApi();
      },
      allow,
      invoke,
      toQaNode(): QaNodeInput {
        const desc = spec.describe ? spec.describe(props, state) : {};
        return {
          id,
          role,
          component: spec.name,
          ...desc,
          actions: spec.actions(props, state),
          primitive: this,
        };
      },
    };
  };
}

// ---------------------------------------------------------------------------
// 1. createAction — click / double_click / right_click / middle_click / hover / key
// ---------------------------------------------------------------------------

export interface ActionBehaviorProps {
  role?: QaNodeRole;
  label?: string | null;
  value?: string | boolean | number | null;
  enabled?: boolean;
  visible?: boolean;
  selected?: boolean;
  checked?: boolean;
  focused?: boolean;
  confirmRequired?: boolean;
  requiresHover?: boolean;
  hoverParentId?: string | null;
  meta?: Record<string, unknown>;
  allow?: UiAllowFn<any>;
  onClick?: ((meta: UiActionMeta) => void) | null;
  onDoubleClick?: ((meta: UiActionMeta) => void) | null;
  onRightClick?: ((meta: UiActionMeta) => void) | null;
  onMiddleClick?: ((meta: UiActionMeta) => void) | null;
  onMouseDownLeft?: ((meta: UiActionMeta) => void) | null;
  onMouseDownOut?: ((meta: UiActionMeta) => void) | null;
  onHover?: ((hovered: boolean, meta: UiActionMeta) => void) | null;
  onFocus?: ((meta: UiActionMeta) => void) | null;
  onBlur?: ((meta: UiActionMeta) => void) | null;
  onKey?: ((key: string, meta: UiActionMeta) => void) | null;
  onAction?: ((meta: UiActionMeta) => void) | null;
}

export const createAction = definePrimitive({
  name: "action",
  role: (p: ActionBehaviorProps) => p.role || "button",
  state: (p: ActionBehaviorProps) => ({
    enabled: p.enabled !== false,
    visible: p.visible !== false,
    focused: Boolean(p.focused),
    selected: p.selected,
    checked: p.checked,
    confirmRequired: Boolean(p.confirmRequired),
  }),
  api: ({ props }) => ({
    press: (meta: UiActionMeta) => {
      if (props.onClick) props.onClick(meta);
      else if (props.onAction) props.onAction(meta);
    },
    doubleClick: (meta: UiActionMeta) => props.onDoubleClick?.(meta),
    rightClick: (meta: UiActionMeta) => props.onRightClick?.(meta),
    middleClick: (meta: UiActionMeta) => props.onMiddleClick?.(meta),
    mouseDownLeft: (meta: UiActionMeta) => props.onMouseDownLeft?.(meta),
    dismissOutside: (meta: UiActionMeta) => props.onMouseDownOut?.(meta),
    hover: (hovered: boolean, meta: UiActionMeta) => props.onHover?.(hovered, meta),
    focus: (meta: UiActionMeta) => props.onFocus?.(meta),
    blur: (meta: UiActionMeta) => props.onBlur?.(meta),
    key: (key: string, meta: UiActionMeta) => props.onKey?.(key, meta),
  }),
  actions: (p) => {
    const out: QaActionKind[] = [];
    if (p.onClick || p.onAction) {
      out.push("click");
      if (p.role === "segment" || p.role === "tab") out.push("select");
    }
    if (p.onDoubleClick) out.push("double_click");
    if (p.onRightClick) out.push("right_click");
    if (p.onMiddleClick) out.push("middle_click");
    if (p.onHover) out.push("hover");
    if (p.onFocus) out.push("focus");
    if (p.onBlur) out.push("blur");
    if (p.onKey) out.push("key");
    if (p.onMouseDownOut) out.push("dismiss");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    switch (action) {
      case "click":
        if (!props.onClick && !props.onAction) return { handled: false };
        api.press(meta);
        return { handled: true };
      case "select":
        if ((props.role !== "segment" && props.role !== "tab") || (!props.onClick && !props.onAction)) {
          return { handled: false };
        }
        api.press(meta);
        return { handled: true };
      case "double_click":
        if (!props.onDoubleClick) return { handled: false };
        api.doubleClick(meta);
        return { handled: true };
      case "right_click":
        if (!props.onRightClick) return { handled: false };
        api.rightClick(meta);
        return { handled: true };
      case "middle_click":
        if (!props.onMiddleClick) return { handled: false };
        api.middleClick(meta);
        return { handled: true };
      case "mouse_down_left":
        if (!props.onMouseDownLeft) return { handled: false };
        api.mouseDownLeft(meta);
        return { handled: true };
      case "dismiss":
        if (!props.onMouseDownOut) return { handled: false };
        api.dismissOutside(meta);
        return { handled: true };
      case "hover": {
        const hovered = payload?.value !== false && payload?.value !== "false";
        api.hover(hovered, meta);
        return { handled: true };
      }
      case "focus":
        if (!props.onFocus) return { handled: false };
        api.focus(meta);
        return { handled: true };
      case "blur":
        if (!props.onBlur) return { handled: false };
        api.blur(meta);
        return { handled: true };
      case "key":
        if (!props.onKey || typeof payload?.key !== "string") return { handled: false };
        api.key(payload.key, meta);
        return { handled: true };
      default:
        return { handled: false };
    }
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: p.value ?? null,
    enabled: s.enabled,
    visible: s.visible,
    focused: s.focused,
    ...(s.selected !== undefined ? { selected: Boolean(s.selected) } : {}),
    ...(s.checked !== undefined ? { checked: Boolean(s.checked) } : {}),
    ...(p.hoverParentId !== undefined ? { hoverParentId: p.hoverParentId } : {}),
    ...(p.requiresHover !== undefined ? { requiresHover: p.requiresHover } : {}),
    ...(s.confirmRequired ? { confirmRequired: true } : {}),
    ...(p.meta ? { meta: p.meta } : {}),
  }),
});

// ---------------------------------------------------------------------------
// 2. createToggle — boolean switch / pin / checkbox
// ---------------------------------------------------------------------------

export interface ToggleBehaviorProps {
  label?: string | null;
  checked: boolean;
  enabled?: boolean;
  confirmRequired?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onToggle: (nextChecked: boolean, meta: UiActionMeta) => void;
}

export const createToggle = definePrimitive({
  name: "toggle",
  role: "toggle",
  state: (p: ToggleBehaviorProps) => ({
    checked: Boolean(p.checked),
    enabled: p.enabled !== false,
    confirmRequired: Boolean(p.confirmRequired),
  }),
  api: ({ props, get, set }) => ({
    toggle: (meta: UiActionMeta) => {
      const next = !get().checked;
      set({ checked: next });
      props.onToggle(next, meta);
      return next;
    },
    setChecked: (next: boolean, meta: UiActionMeta) => {
      const target = Boolean(next);
      if (get().checked !== target) {
        set({ checked: target });
        props.onToggle(target, meta);
      }
      return target;
    },
  }),
  actions: () => ["toggle", "set_checked", "click"],
  dispatch: (action, payload, { api, meta }) => {
    if (action === "click") {
      return { handled: true, result: api.toggle(meta) };
    }
    if (action === "toggle" || action === "set_checked") {
      const v = payload?.checked !== undefined ? payload.checked : payload?.value;
      if (typeof v === "boolean") return { handled: true, result: api.setChecked(v, meta) };
      if (v === "true" || v === "false") return { handled: true, result: api.setChecked(v === "true", meta) };
      return { handled: true, result: api.toggle(meta) };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    checked: s.checked,
    value: s.checked,
    enabled: s.enabled,
    ...(s.confirmRequired ? { confirmRequired: true } : {}),
    ...(p.meta ? { meta: p.meta } : {}),
  }),
});

// ---------------------------------------------------------------------------
// 3. createSelection — roving single selection (segmented controls, tab strips, lists)
// ---------------------------------------------------------------------------

export interface SelectionOption<T extends string = string> {
  key: T;
  label: string;
  disabled?: boolean;
}

export interface SelectionBehaviorProps<T extends string = string> {
  role?: QaNodeRole;
  label?: string | null;
  value: T;
  options: Array<SelectionOption<T>>;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onSelect: (value: T, meta: UiActionMeta) => void;
}

export const createSelection = definePrimitive({
  name: "selection",
  role: (p: SelectionBehaviorProps) => p.role || "segment",
  state: (p: SelectionBehaviorProps) => ({
    value: p.value,
    enabled: p.enabled !== false,
  }),
  allow: (action, payload, _state, _meta, props) => {
    if (action === "select" && typeof payload?.value === "string") {
      const opt = props.options.find((o) => o.key === payload.value);
      if (!opt) return { ok: false, code: "ITEM_NOT_FOUND", message: `Unknown selection option '${payload.value}'` };
      if (opt.disabled) {
        return { ok: false, code: "ITEM_DISABLED", message: `Selection option '${payload.value}' is disabled` };
      }
    }
    return true;
  },
  api: ({ props, get, set }) => {
    const selectValue = (next: string, meta: UiActionMeta): boolean => {
      const opt = props.options.find((o) => o.key === next);
      if (!opt || opt.disabled) return false;
      set({ value: next });
      props.onSelect(next, meta);
      return true;
    };
    const move = (delta: number, meta: UiActionMeta): boolean => {
      const enabledOpts = props.options.filter((o) => !o.disabled);
      if (enabledOpts.length === 0) return false;
      const curIdx = enabledOpts.findIndex((o) => o.key === get().value);
      const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + enabledOpts.length) % enabledOpts.length;
      return selectValue(enabledOpts[nextIdx].key, meta);
    };
    return {
      select: selectValue,
      selectNext: (meta: UiActionMeta) => move(1, meta),
      selectPrev: (meta: UiActionMeta) => move(-1, meta),
      selectFirst: (meta: UiActionMeta) => {
        const first = props.options.find((o) => !o.disabled);
        return first ? selectValue(first.key, meta) : false;
      },
      selectLast: (meta: UiActionMeta) => {
        const enabledOpts = props.options.filter((o) => !o.disabled);
        return enabledOpts.length > 0 ? selectValue(enabledOpts[enabledOpts.length - 1].key, meta) : false;
      },
      handleKey: (key: string, meta: UiActionMeta): boolean => {
        const k = key.toLowerCase();
        if (k === "arrowright" || k === "right" || k === "arrowdown" || k === "down") return move(1, meta);
        if (k === "arrowleft" || k === "left" || k === "arrowup" || k === "up") return move(-1, meta);
        if (k === "home") {
          const first = props.options.find((o) => !o.disabled);
          return first ? selectValue(first.key, meta) : false;
        }
        if (k === "end") {
          const enabledOpts = props.options.filter((o) => !o.disabled);
          return enabledOpts.length > 0 ? selectValue(enabledOpts[enabledOpts.length - 1].key, meta) : false;
        }
        return false;
      },
    };
  },
  actions: () => ["select", "key"],
  dispatch: (action, payload, { props, state, api, meta }) => {
    if (action === "select") {
      if (typeof payload?.value === "string") {
        const ok = api.select(payload.value, meta);
        return ok ? { handled: true, result: payload.value } : { handled: false };
      }
      if (typeof payload?.index === "number" && props.options[payload.index]) {
        const key = props.options[payload.index].key;
        return api.select(key, meta) ? { handled: true, result: key } : { handled: false };
      }
      return { handled: false };
    }
    if (action === "key" && typeof payload?.key === "string") {
      api.handleKey(payload.key, meta);
      return { handled: true, result: state.value };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: s.value,
    enabled: s.enabled,
    meta: { options: p.options.map((o) => ({ key: o.key, label: o.label })), ...(p.meta || {}) },
  }),
});

// ---------------------------------------------------------------------------
// 4. createDisclosure — collapsible / accordion section expand & collapse
// ---------------------------------------------------------------------------

export interface DisclosureBehaviorProps {
  label?: string | null;
  expanded: boolean;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onHover?: ((hovered: boolean, meta: UiActionMeta) => void) | null;
  onToggle: (nextExpanded: boolean, meta: UiActionMeta) => void;
}

export const createDisclosure = definePrimitive({
  name: "disclosure",
  role: "button",
  state: (p: DisclosureBehaviorProps) => ({
    expanded: Boolean(p.expanded),
    enabled: p.enabled !== false,
  }),
  api: ({ props, get, set }) => ({
    hover: (hovered: boolean, meta: UiActionMeta) => {
      props.onHover?.(Boolean(hovered), meta);
    },
    toggle: (meta: UiActionMeta) => {
      const next = !get().expanded;
      set({ expanded: next });
      props.onToggle(next, meta);
      return next;
    },
    expand: (meta: UiActionMeta) => {
      if (!get().expanded) {
        set({ expanded: true });
        props.onToggle(true, meta);
      }
      return true;
    },
    collapse: (meta: UiActionMeta) => {
      if (get().expanded) {
        set({ expanded: false });
        props.onToggle(false, meta);
      }
      return false;
    },
  }),
  actions: (p) => {
    const out: QaActionKind[] = ["click", "toggle", "expand", "collapse"];
    if (p.onHover) out.push("hover");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    if (action === "click" || action === "toggle") return { handled: true, result: api.toggle(meta) };
    if (action === "expand") return { handled: true, result: api.expand(meta) };
    if (action === "collapse") return { handled: true, result: api.collapse(meta) };
    if (action === "hover" && props.onHover) {
      const hovered = payload?.value !== false && payload?.value !== "false";
      api.hover(hovered, meta);
      return { handled: true, result: hovered };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: s.expanded,
    enabled: s.enabled,
    meta: { expanded: s.expanded, ...(p.meta || {}) },
  }),
});

// ---------------------------------------------------------------------------
// 5. createTextField — InputState value / focus / submit / key lifecycle
// ---------------------------------------------------------------------------

export interface TextFieldBehaviorProps {
  label?: string | null;
  placeholder?: string | null;
  value: string;
  focused?: boolean;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onSetValue: (nextValue: string, opts: { replace: boolean }, meta: UiActionMeta) => void;
  onClear?: ((meta: UiActionMeta) => void) | null;
  onFocus?: ((meta: UiActionMeta) => void) | null;
  onBlur?: ((meta: UiActionMeta) => void) | null;
  onKey?: ((key: string, meta: UiActionMeta) => void) | null;
  onSubmit?: ((value: string, meta: UiActionMeta) => void) | null;
}

export const createTextField = definePrimitive({
  name: "text-field",
  role: "input",
  state: (p: TextFieldBehaviorProps) => ({
    value: p.value,
    focused: Boolean(p.focused),
    enabled: p.enabled !== false,
  }),
  api: ({ props, get, set }) => ({
    setValue: (text: string, opts: { replace?: boolean }, meta: UiActionMeta) => {
      const replace = Boolean(opts?.replace);
      const next = replace ? text : `${get().value}${text}`;
      set({ value: next });
      props.onSetValue(text, { replace }, meta);
      return next;
    },
    clear: (meta: UiActionMeta) => {
      set({ value: "" });
      if (props.onClear) props.onClear(meta);
      else props.onSetValue("", { replace: true }, meta);
      return "";
    },
    focus: (meta: UiActionMeta) => {
      set({ focused: true });
      props.onFocus?.(meta);
    },
    blur: (meta: UiActionMeta) => {
      set({ focused: false });
      props.onBlur?.(meta);
    },
    key: (key: string, meta: UiActionMeta) => {
      props.onKey?.(key, meta);
      if (key.toLowerCase() === "enter") props.onSubmit?.(get().value, meta);
    },
  }),
  actions: (p) => {
    const out: QaActionKind[] = ["focus", "blur", "type", "set_value", "clear"];
    if (p.onKey || p.onSubmit) out.push("key");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    switch (action) {
      case "focus":
        api.focus(meta);
        return { handled: true };
      case "blur":
        api.blur(meta);
        return { handled: true };
      case "type":
      case "set_value":
        api.setValue(
          String(payload?.text ?? payload?.value ?? ""),
          { replace: action === "set_value" ? true : Boolean(payload?.replace) },
          meta
        );
        return { handled: true };
      case "clear":
        api.clear(meta);
        return { handled: true };
      case "key":
        if (!props.onKey && !props.onSubmit) return { handled: false };
        if (typeof payload?.key !== "string") return { handled: false };
        api.key(payload.key, meta);
        return { handled: true };
      default:
        return { handled: false };
    }
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: s.value,
    placeholder: p.placeholder ?? null,
    focused: s.focused,
    enabled: s.enabled,
    ...(p.meta ? { meta: p.meta } : {}),
  }),
});

// ---------------------------------------------------------------------------
// 6. createOverlay — dialogs / popups / modals (focus, Escape, dismiss, close)
// ---------------------------------------------------------------------------

export interface OverlayBehaviorProps {
  label?: string | null;
  modal?: boolean;
  open?: boolean;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onOpen?: ((meta: UiActionMeta) => void) | null;
  onClose?: ((meta: UiActionMeta) => void) | null;
  onEscape?: ((meta: UiActionMeta) => void) | null;
  onFocus?: ((meta: UiActionMeta) => void) | null;
  onKey?: ((key: string, meta: UiActionMeta) => void) | null;
}

export const createOverlay = definePrimitive({
  name: "overlay",
  role: "modal",
  state: (p: OverlayBehaviorProps) => ({
    open: p.open !== false,
    modal: Boolean(p.modal),
    enabled: p.enabled !== false,
  }),
  api: ({ props, set }) => ({
    open: (meta: UiActionMeta) => {
      set({ open: true });
      props.onOpen?.(meta);
    },
    close: (meta: UiActionMeta) => {
      set({ open: false });
      if (props.onClose) props.onClose(meta);
      else props.onEscape?.(meta);
    },
    dismiss: (meta: UiActionMeta) => {
      if (props.onEscape) props.onEscape(meta);
      else props.onClose?.(meta);
    },
    focus: (meta: UiActionMeta) => props.onFocus?.(meta),
    key: (key: string, meta: UiActionMeta, opts?: { raw?: boolean }) => {
      if (!opts?.raw && key.toLowerCase() === "escape") {
        if (props.onEscape) props.onEscape(meta);
        else if (props.onClose) props.onClose(meta);
      }
      props.onKey?.(key, meta);
    },
  }),
  actions: (p) => {
    const out: QaActionKind[] = ["open", "close", "dismiss"];
    if (p.onFocus) out.push("focus");
    if (p.onKey || p.onEscape || p.onClose) out.push("key");
    if (p.onEscape) out.push("blur");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    switch (action) {
      case "open":
        api.open(meta);
        return { handled: true };
      case "close":
        api.close(meta);
        return { handled: true };
      case "dismiss":
      case "blur":
        if (!props.onEscape && !props.onClose) return { handled: false };
        api.dismiss(meta);
        return { handled: true };
      case "focus":
        if (!props.onFocus) return { handled: false };
        api.focus(meta);
        return { handled: true };
      case "key":
        if (typeof payload?.key !== "string") return { handled: false };
        api.key(payload.key, meta, { raw: Boolean(payload?.raw) });
        return { handled: true };
      default:
        return { handled: false };
    }
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    modal: s.modal,
    visible: s.open,
    enabled: s.enabled,
    ...(p.meta ? { meta: p.meta } : {}),
  }),
});

// ---------------------------------------------------------------------------
// 7. createHoverReveal — parent hover state that reveals child hover actions
// ---------------------------------------------------------------------------

export interface HoverRevealBehaviorProps {
  role?: QaNodeRole;
  label?: string | null;
  hovered?: boolean;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onHover?: ((hovered: boolean, meta: UiActionMeta) => void) | null;
  onClick?: ((meta: UiActionMeta) => void) | null;
  onDoubleClick?: ((meta: UiActionMeta) => void) | null;
  onRightClick?: ((meta: UiActionMeta) => void) | null;
}

export const createHoverReveal = definePrimitive({
  name: "hover-reveal",
  role: (p: HoverRevealBehaviorProps) => p.role || "row",
  state: (p: HoverRevealBehaviorProps) => ({
    hovered: Boolean(p.hovered),
    enabled: p.enabled !== false,
  }),
  api: ({ props, set }) => ({
    setHovered: (hovered: boolean, meta: UiActionMeta) => {
      set({ hovered: Boolean(hovered) });
      props.onHover?.(Boolean(hovered), meta);
    },
    press: (meta: UiActionMeta) => props.onClick?.(meta),
    doubleClick: (meta: UiActionMeta) => props.onDoubleClick?.(meta),
    rightClick: (meta: UiActionMeta) => props.onRightClick?.(meta),
  }),
  actions: (p) => {
    const out: QaActionKind[] = ["hover"];
    if (p.onClick) out.push("click");
    if (p.onDoubleClick) out.push("double_click");
    if (p.onRightClick) out.push("right_click");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    switch (action) {
      case "hover":
        api.setHovered(payload?.value !== false && payload?.value !== "false", meta);
        return { handled: true };
      case "click":
        if (!props.onClick) return { handled: false };
        api.press(meta);
        return { handled: true };
      case "double_click":
        if (!props.onDoubleClick) return { handled: false };
        api.doubleClick(meta);
        return { handled: true };
      case "right_click":
        if (!props.onRightClick) return { handled: false };
        api.rightClick(meta);
        return { handled: true };
      default:
        return { handled: false };
    }
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    enabled: s.enabled,
    ...(p.meta || s.hovered ? { meta: { ...(p.meta || {}), hovered: s.hovered } } : {}),
  }),
});

// ---------------------------------------------------------------------------
// 8. createVirtualList — virtualized list selection & item scrolling
// ---------------------------------------------------------------------------

export interface VirtualListItemSpec {
  id: string;
  key: string;
  label?: string;
}

export interface VirtualListBehaviorProps {
  label?: string | null;
  items: VirtualListItemSpec[];
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onSelect?: ((itemKey: string, meta: UiActionMeta) => void) | null;
  onScrollTo?: ((offset: number, meta: UiActionMeta) => void) | null;
  onScrollToItem?: ((index: number, itemKey: string | undefined, meta: UiActionMeta) => void) | null;
}

export const createVirtualList = definePrimitive({
  name: "virtual-list",
  role: "list",
  state: (p: VirtualListBehaviorProps) => ({
    itemCount: p.items.length,
    enabled: p.enabled !== false,
  }),
  api: ({ props }) => ({
    select: (itemKey: string, meta: UiActionMeta) => props.onSelect?.(itemKey, meta),
    scrollTo: (offset: number, meta: UiActionMeta) => props.onScrollTo?.(offset, meta),
    scrollToItem: (index: number, itemKey: string | undefined, meta: UiActionMeta) =>
      props.onScrollToItem?.(index, itemKey, meta),
  }),
  actions: (p) => {
    const out: QaActionKind[] = [];
    if (p.onSelect) out.push("select");
    if (p.onScrollTo) out.push("scroll_to");
    if (p.onScrollToItem || p.items.length > 0) out.push("scroll_to_item");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    if (action === "select" && props.onSelect) {
      let chosen = typeof payload?.itemKey === "string" ? payload.itemKey : undefined;
      if (chosen === undefined && payload?.value !== undefined) {
        const targetVal = String(payload.value);
        const byVal = props.items.find((it) => it.key === targetVal || it.id === targetVal || it.label === targetVal);
        chosen = byVal ? byVal.key : targetVal;
      } else if (chosen === undefined && typeof payload?.index === "number" && props.items[payload.index]) {
        chosen = props.items[payload.index].key;
      }
      if (chosen === undefined) return { handled: false };
      api.select(chosen, meta);
      return { handled: true, result: chosen };
    }
    if (action === "scroll_to" && props.onScrollTo) {
      api.scrollTo(Number(payload?.value ?? 0) || 0, meta);
      return { handled: true };
    }
    if (action === "scroll_to_item" && props.onScrollToItem) {
      const idx =
        typeof payload?.index === "number"
          ? payload.index
          : typeof payload?.itemKey === "string"
            ? Math.max(
                0,
                props.items.findIndex((it) => it.key === payload.itemKey || it.id === payload.itemKey)
              )
            : 0;
      const itemKey = typeof payload?.itemKey === "string" ? payload.itemKey : props.items[idx]?.key;
      api.scrollToItem(idx, itemKey, meta);
      return { handled: true };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    enabled: s.enabled,
    meta: {
      itemCount: p.items.length,
      items: p.items.slice(0, 50).map((it) => ({ id: it.id, key: it.key, label: it.label ?? it.key })),
      ...(p.meta || {}),
    },
  }),
});

// ---------------------------------------------------------------------------
// 9. createReorder — drag-and-drop strip + wheel scrolling (file-viewer & subtabs)
// ---------------------------------------------------------------------------

export interface ReorderItemSpec {
  key: string;
  label?: string;
}

export interface ReorderBehaviorProps {
  label?: string | null;
  items: ReorderItemSpec[];
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onReorder: (fromKey: string, toKey: string, after: boolean, meta: UiActionMeta) => void;
  onScrollTo?: ((offset: number, meta: UiActionMeta) => void) | null;
  onScrollToItem?: ((index: number, itemKey: string | undefined, meta: UiActionMeta) => void) | null;
}

export const createReorder = definePrimitive({
  name: "reorder-strip",
  role: "list",
  state: (p: ReorderBehaviorProps) => ({
    draggingKey: null as string | null,
    targetKey: null as string | null,
    after: false,
    enabled: p.enabled !== false,
  }),
  allow: (action, payload, _state, meta, props) => {
    if (action === "reorder") {
      const fromKey = String(payload?.fromKey ?? payload?.itemKey ?? meta.fromKey ?? "");
      const toKey = String(payload?.toKey ?? payload?.value ?? meta.toKey ?? "");
      if (!props.items.some((it) => it.key === fromKey) || !props.items.some((it) => it.key === toKey)) {
        return { ok: false, code: "ITEM_NOT_FOUND", message: `Unknown reorder key '${fromKey}' -> '${toKey}'` };
      }
    }
    return true;
  },
  api: ({ props, get, set }) => ({
    startDrag: (key: string) => {
      set({ draggingKey: key, targetKey: null, after: false });
    },
    updateTarget: (targetKey: string | null, after: boolean) => {
      set({ targetKey, after });
    },
    finishDrag: (meta: UiActionMeta) => {
      const s = get();
      const fromKey = s.draggingKey;
      const toKey = s.targetKey;
      const after = s.after;
      set({ draggingKey: null, targetKey: null, after: false });
      if (fromKey && toKey && fromKey !== toKey) {
        props.onReorder(fromKey, toKey, after, meta);
        return true;
      }
      return false;
    },
    reorder: (fromKey: string, toKey: string, after: boolean, meta: UiActionMeta) => {
      if (!fromKey || !toKey || fromKey === toKey) return false;
      props.onReorder(fromKey, toKey, after, meta);
      return true;
    },
    scrollTo: (offset: number, meta: UiActionMeta) => props.onScrollTo?.(offset, meta),
    scrollToItem: (index: number, itemKey: string | undefined, meta: UiActionMeta) =>
      props.onScrollToItem?.(index, itemKey, meta),
  }),
  actions: (p) => {
    const out: QaActionKind[] = ["reorder"];
    if (p.onScrollTo) out.push("scroll_to");
    if (p.onScrollToItem) out.push("scroll_to_item");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    if (action === "reorder") {
      const fromKey = String(payload?.fromKey ?? payload?.itemKey ?? meta.fromKey ?? "");
      const toKey = String(payload?.toKey ?? payload?.value ?? meta.toKey ?? "");
      const after = Boolean(payload?.after ?? meta.after);
      if (!fromKey || !toKey || fromKey === toKey) return { handled: false };
      if (!props.items.some((it) => it.key === fromKey) || !props.items.some((it) => it.key === toKey)) {
        return { handled: false };
      }
      const ok = api.reorder(fromKey, toKey, after, meta);
      return ok ? { handled: true, result: { fromKey, toKey, after } } : { handled: false };
    }
    if (action === "scroll_to" && props.onScrollTo) {
      api.scrollTo(Number(payload?.value ?? 0) || 0, meta);
      return { handled: true };
    }
    if (action === "scroll_to_item" && props.onScrollToItem) {
      const idx = typeof payload?.index === "number" ? payload.index : 0;
      const itemKey = typeof payload?.itemKey === "string" ? payload.itemKey : props.items[idx]?.key;
      api.scrollToItem(idx, itemKey, meta);
      return { handled: true };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    enabled: s.enabled,
    meta: {
      items: p.items.map((it) => ({ key: it.key, label: it.label ?? it.key })),
      ...(s.draggingKey ? { draggingKey: s.draggingKey } : {}),
      ...(p.meta || {}),
    },
  }),
});

// ---------------------------------------------------------------------------
// 10. createContextMenu — right-click popup trigger + outside dismissal
// ---------------------------------------------------------------------------

export interface ContextMenuBehaviorProps {
  role?: QaNodeRole;
  label?: string | null;
  open?: boolean;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onOpen: (meta: UiActionMeta) => void;
  onDismiss?: ((meta: UiActionMeta) => void) | null;
}

export const createContextMenu = definePrimitive({
  name: "context-menu",
  role: (p: ContextMenuBehaviorProps) => p.role || "button",
  state: (p: ContextMenuBehaviorProps) => ({
    open: Boolean(p.open),
    enabled: p.enabled !== false,
  }),
  api: ({ props, set }) => ({
    openMenu: (meta: UiActionMeta) => {
      set({ open: true });
      props.onOpen(meta);
    },
    dismiss: (meta: UiActionMeta) => {
      set({ open: false });
      props.onDismiss?.(meta);
    },
  }),
  actions: (p) => {
    const out: QaActionKind[] = ["right_click", "open"];
    if (p.onDismiss) out.push("dismiss", "close");
    return out;
  },
  dispatch: (action, _payload, { props, api, meta }) => {
    if (action === "right_click" || action === "open") {
      api.openMenu(meta);
      return { handled: true };
    }
    if ((action === "dismiss" || action === "close") && props.onDismiss) {
      api.dismiss(meta);
      return { handled: true };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    enabled: s.enabled,
    meta: { open: s.open, ...(p.meta || {}) },
  }),
});

// ---------------------------------------------------------------------------
// 11. createInlineEdit — title rename lifecycle (begin / type / commit / cancel)
// ---------------------------------------------------------------------------

export interface InlineEditBehaviorProps {
  label?: string | null;
  value: string;
  editing: boolean;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onBegin: (meta: UiActionMeta) => void;
  onSetValue: (next: string, opts: { replace: boolean }, meta: UiActionMeta) => void;
  onCommit: (meta: UiActionMeta) => void;
  onCancel: (meta: UiActionMeta) => void;
}

export const createInlineEdit = definePrimitive({
  name: "inline-edit",
  role: "input",
  state: (p: InlineEditBehaviorProps) => ({
    value: p.value,
    editing: Boolean(p.editing),
    enabled: p.enabled !== false,
  }),
  api: ({ props, get, set }) => ({
    beginEdit: (meta: UiActionMeta) => {
      set({ editing: true });
      props.onBegin(meta);
    },
    setValue: (text: string, opts: { replace?: boolean }, meta: UiActionMeta) => {
      const replace = Boolean(opts?.replace);
      const next = replace ? text : `${get().value}${text}`;
      set({ value: next });
      props.onSetValue(text, { replace }, meta);
      return next;
    },
    commitEdit: (meta: UiActionMeta) => {
      set({ editing: false });
      props.onCommit(meta);
    },
    cancelEdit: (meta: UiActionMeta) => {
      set({ editing: false });
      props.onCancel(meta);
    },
  }),
  actions: () => ["begin_edit", "double_click", "type", "set_value", "clear", "commit_edit", "cancel_edit", "key"],
  dispatch: (action, payload, { api, meta }) => {
    switch (action) {
      case "begin_edit":
      case "double_click":
        api.beginEdit(meta);
        return { handled: true };
      case "type":
      case "set_value":
        api.setValue(
          String(payload?.text ?? payload?.value ?? ""),
          { replace: action === "set_value" ? true : Boolean(payload?.replace) },
          meta
        );
        return { handled: true };
      case "clear":
        api.setValue("", { replace: true }, meta);
        return { handled: true };
      case "commit_edit":
        api.commitEdit(meta);
        return { handled: true };
      case "cancel_edit":
        api.cancelEdit(meta);
        return { handled: true };
      case "key": {
        const k = String(payload?.key || "").toLowerCase();
        if (k === "f2") {
          api.beginEdit(meta);
          return { handled: true };
        }
        if (k === "enter") {
          api.commitEdit(meta);
          return { handled: true };
        }
        if (k === "escape") {
          api.cancelEdit(meta);
          return { handled: true };
        }
        return { handled: false };
      }
      default:
        return { handled: false };
    }
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: s.value,
    enabled: s.enabled,
    meta: { editing: s.editing, ...(p.meta || {}) },
  }),
});

// ---------------------------------------------------------------------------
// 12. createCodeEditor — EditorState code editor & TextView markdown view
// ---------------------------------------------------------------------------

export interface CodeEditorBehaviorProps {
  label?: string | null;
  value: string;
  mode?: "editor" | "markdown";
  focused?: boolean;
  enabled?: boolean;
  readOnly?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onSetValue?: ((nextValue: string, opts: { replace: boolean }, meta: UiActionMeta) => void) | null;
  onClear?: ((meta: UiActionMeta) => void) | null;
  onFocus?: ((meta: UiActionMeta) => void) | null;
  onBlur?: ((meta: UiActionMeta) => void) | null;
  onKey?: ((key: string, meta: UiActionMeta) => void) | null;
}

export const createCodeEditor = definePrimitive({
  name: "code-editor",
  role: (p: CodeEditorBehaviorProps) => (p.mode === "markdown" ? "text" : "editor"),
  state: (p: CodeEditorBehaviorProps) => ({
    value: p.value,
    focused: Boolean(p.focused),
    enabled: p.enabled !== false && !p.readOnly,
  }),
  api: ({ props, get, set }) => ({
    setValue: (text: string, opts: { replace?: boolean }, meta: UiActionMeta) => {
      const replace = Boolean(opts?.replace);
      const next = replace ? text : `${get().value}${text}`;
      set({ value: next });
      props.onSetValue?.(text, { replace }, meta);
      return next;
    },
    clear: (meta: UiActionMeta) => {
      set({ value: "" });
      if (props.onClear) props.onClear(meta);
      else props.onSetValue?.("", { replace: true }, meta);
      return "";
    },
    focus: (meta: UiActionMeta) => {
      set({ focused: true });
      props.onFocus?.(meta);
    },
    blur: (meta: UiActionMeta) => {
      set({ focused: false });
      props.onBlur?.(meta);
    },
    key: (key: string, meta: UiActionMeta) => props.onKey?.(key, meta),
  }),
  actions: (p) => {
    if (p.mode === "markdown" || p.readOnly) return ["focus"];
    const out: QaActionKind[] = ["focus", "blur", "type", "set_value", "clear"];
    if (p.onKey) out.push("key");
    return out;
  },
  dispatch: (action, payload, { props, api, meta }) => {
    if (pIsReadOnly(props) && action !== "focus" && action !== "blur") {
      return { handled: false };
    }
    switch (action) {
      case "focus":
        api.focus(meta);
        return { handled: true };
      case "blur":
        api.blur(meta);
        return { handled: true };
      case "type":
      case "set_value":
        api.setValue(
          String(payload?.text ?? payload?.value ?? ""),
          { replace: action === "set_value" ? true : Boolean(payload?.replace) },
          meta
        );
        return { handled: true };
      case "clear":
        api.clear(meta);
        return { handled: true };
      case "key":
        if (!props.onKey || typeof payload?.key !== "string") return { handled: false };
        api.key(payload.key, meta);
        return { handled: true };
      default:
        return { handled: false };
    }
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: s.value,
    focused: s.focused,
    enabled: p.enabled !== false,
    meta: { mode: p.mode || "editor", ...(p.meta || {}) },
  }),
});

function pIsReadOnly(p: CodeEditorBehaviorProps): boolean {
  return Boolean(p.readOnly || p.mode === "markdown");
}

// ---------------------------------------------------------------------------
// 13. createStepper — numeric stepper with min/max clamping
// ---------------------------------------------------------------------------

export interface StepperBehaviorProps {
  label?: string | null;
  value: number;
  min: number;
  max: number;
  step?: number;
  enabled?: boolean;
  allow?: UiAllowFn<any>;
  meta?: Record<string, unknown>;
  onChange?: ((nextValue: number, meta: UiActionMeta) => void) | null;
  onDecrement?: ((meta: UiActionMeta) => void) | null;
  onIncrement?: ((meta: UiActionMeta) => void) | null;
}

export const createStepper = definePrimitive({
  name: "stepper",
  role: "stepper",
  state: (p: StepperBehaviorProps) => ({
    value: Number(p.value),
    enabled: p.enabled !== false,
  }),
  api: ({ props, get, set }) => {
    const stepSize = props.step ?? 1;
    const clampVal = (n: number) => Math.max(props.min, Math.min(props.max, Math.round(n)));
    const applyStep = (delta: number, meta: UiActionMeta) => {
      if (typeof props.onChange === "function") {
        const next = clampVal(get().value + delta);
        set({ value: next });
        props.onChange(next, meta);
        return next;
      }
      if (delta < 0) props.onDecrement?.(meta);
      else if (delta > 0) props.onIncrement?.(meta);
      return get().value;
    };
    return {
      step: applyStep,
      increment: (meta: UiActionMeta) => applyStep(stepSize, meta),
      decrement: (meta: UiActionMeta) => applyStep(-stepSize, meta),
      setValue: (val: number, meta: UiActionMeta) => {
        if (typeof props.onChange !== "function" || !Number.isFinite(val)) return get().value;
        const next = clampVal(val);
        set({ value: next });
        props.onChange(next, meta);
        return next;
      },
    };
  },
  actions: (p) => (typeof p.onChange === "function" ? ["step", "set_value", "select"] : ["step"]),
  dispatch: (action, payload, { props, api, meta }) => {
    if (action === "step") {
      const d = Number(payload?.delta ?? payload?.value ?? props.step ?? 1);
      if (!Number.isFinite(d)) return { handled: false };
      return { handled: true, result: api.step(d, meta) };
    }
    if ((action === "set_value" || action === "select") && typeof props.onChange === "function") {
      const v = Number(payload?.value);
      if (!Number.isFinite(v)) return { handled: false };
      return { handled: true, result: api.setValue(v, meta) };
    }
    return { handled: false };
  },
  describe: (p, s) => ({
    label: p.label ?? null,
    value: s.value,
    enabled: s.enabled,
    meta: { min: p.min, max: p.max, step: p.step ?? 1, ...(p.meta || {}) },
  }),
});
