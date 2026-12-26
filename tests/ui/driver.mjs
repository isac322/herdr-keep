/**
 * In-process GPUI / QuickJS UI test driver. Run `bun run build` before `bun test tests/ui`.
 *
 * Golden Dual-Channel template (see `docs/UI_FRAMEWORK.md`):
 *   const drv = createUiDriver({ qaBridge: true, virtualClock: true });
 *   drv.seedWorkspace();
 *   const m = await drv.mountReady("keep-sidebar"); // wait for async bridge connect BEFORE m.render()
 *   const frame = m.render();                       // frame has .has(), .find(), .text(), .click(), .tree
 *   const snap = await m.snapshot();
 *   drv.assertTreeBridgeParity(frame, snap);
 *   await m.act({ id: "some-btn", action: "click" });
 *   drv.dispose({ checkLeaks: true });              // put in afterEach
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { mkSessionView, patchSessionView, seedWorkspace } from "./fixtures.mjs";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
export const layoutJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "layouts", "keep.json"), "utf8"));

export function resolveJsRoot() {
  const distRoot = path.join(REPO_ROOT, "dist");
  if (fs.existsSync(path.join(distRoot, "src", "keep_core.js"))) return distRoot;
  if (fs.existsSync(path.join(REPO_ROOT, "src", "keep_core.js"))) return REPO_ROOT;
  throw new Error("Built JS modules not found; run 'bun run build' first.");
}

export const JS_ROOT = resolveJsRoot();

const RealDate = Date;
const scriptCache = new Map();

function compileModuleScript(filePath) {
  let cached = scriptCache.get(filePath);
  if (cached) return cached;

  let src = fs.readFileSync(filePath, "utf8");
  src = src
    .replace(
      /^import\s+\*\s+as\s+(\w+)\s+from\s*["']([^"']+)["'];?/gm,
      (_m, name, mod) => `const ${name} = __import(${JSON.stringify(mod)});`
    )
    .replace(/^import\s*\{([\s\S]*?)\}\s*from\s*["']([^"']+)["'];?/gm, (_m, specs, mod) => {
      const mapped = specs
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/g, ": "))
        .join(", ");
      return `const { ${mapped} } = __import(${JSON.stringify(mod)});`;
    })
    .replace(
      /^import\s+(\w+)\s+from\s*["']([^"']+)["'];?/gm,
      (_m, name, mod) => `const ${name} = __import(${JSON.stringify(mod)});`
    )
    .replace(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, (_m, mod) => `__importDynamic(${JSON.stringify(mod)})`);

  const exportNames = [];
  let hasDefaultClass = null;
  src = src
    .replace(/^export\s+default\s+class\s+(\w+)(\s+extends\s+\w+)?/gm, (_m, name, ext) => {
      hasDefaultClass = name;
      return `class ${name}${ext || ""}`;
    })
    .replace(/^export\s+async\s+function\s+(\w+)/gm, (_m, name) => {
      exportNames.push(name);
      return `async function ${name}`;
    })
    .replace(/^export\s+function\s+(\w+)/gm, (_m, name) => {
      exportNames.push(name);
      return `function ${name}`;
    })
    .replace(/^export\s+class\s+(\w+)/gm, (_m, name) => {
      exportNames.push(name);
      return `class ${name}`;
    })
    .replace(/^export\s+const\s+(\w+)/gm, (_m, name) => {
      exportNames.push(name);
      return `const ${name}`;
    })
    .replace(/^export\s+let\s+(\w+)/gm, (_m, name) => {
      exportNames.push(name);
      return `let ${name}`;
    })
    .replace(/^export\s*\{([^}]+)\};?/gm, (_m, specs) => {
      const binds = [];
      for (const s of specs
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)) {
        const m = s.match(/^(\w+)\s+as\s+(\w+)$/);
        if (m) {
          exportNames.push(m[2]);
          binds.push(`const ${m[2]} = ${m[1]};`);
        } else {
          exportNames.push(s);
        }
      }
      return binds.join(" ");
    });

  if (hasDefaultClass) {
    src += `\n;__exports = { default: ${hasDefaultClass}, ${exportNames.join(", ")} };\n`;
  } else {
    src += `\n;__exports = { ${exportNames.join(", ")}, __sandbox: globalThis };\n`;
  }

  cached = new vm.Script(src, { filename: filePath });
  scriptCache.set(filePath, cached);
  return cached;
}

const BUNDLED_ICON_DIR = "mods/keep-sidebar/icons/";
const bundledIcons = new Set(fs.readdirSync(path.join(REPO_ROOT, "src", "icons")));

/** GPUI draws nothing for a missing asset, so a wrong icon name would otherwise pass unnoticed. */
function assertBundledIcon(src) {
  if (typeof src === "string" && src.startsWith(BUNDLED_ICON_DIR)) {
    assert.ok(bundledIcons.has(src.slice(BUNDLED_ICON_DIR.length)), `Icon ${src} is missing from src/icons`);
  }
  return src;
}

const unwrapTree = (x) => (x && typeof x === "object" && "tree" in x ? x.tree : x);

export function walkTree(node, fn, parent = null) {
  node = unwrapTree(node);
  if (!node || typeof node !== "object") return;
  fn(node, parent);
  const children = node._meta?.children || [];
  for (const ch of children) {
    walkTree(ch, fn, node);
  }
}

export function collectIds(tree) {
  const out = [];
  walkTree(tree, (n) => {
    if (n._meta?.id) out.push(n._meta.id);
  });
  return out;
}

export function findById(tree, id) {
  let found = null;
  let foundPath = [];
  const visit = (node, ancestors) => {
    if (!node || typeof node !== "object" || found) return;
    if (node._meta?.id === id) {
      found = node;
      foundPath = [...ancestors, node];
      return;
    }
    for (const ch of node._meta?.children || []) {
      visit(ch, [...ancestors, node]);
    }
  };
  visit(unwrapTree(tree), []);
  return { node: found, path: foundPath };
}

export function collectTooltips(tree) {
  const map = new Map();
  walkTree(tree, (n) => {
    if (n._meta?.id && n._meta?.tooltip) map.set(n._meta.id, n._meta.tooltip);
  });
  return map;
}

export function collectText(node, acc = []) {
  node = unwrapTree(node);
  if (node == null || node === false) return acc;
  if (typeof node === "string" || typeof node === "number") {
    acc.push(String(node));
    return acc;
  }
  for (const ch of node._meta?.children || []) collectText(ch, acc);
  return acc;
}

export function nodeProps(node) {
  return node?._meta?.props || {};
}

export function nodeId(node) {
  return node?._meta?.id ?? null;
}

export function nodeTag(node) {
  return node?._meta?.tag ?? null;
}

export function nodeTooltip(node) {
  return node?._meta?.tooltip ?? null;
}

export function nodeChildren(node) {
  return node?._meta?.children || [];
}

export function nodeHasHandler(node, name) {
  return typeof node?._meta?.handlers?.[name] === "function";
}

export function nodeHandler(node, name) {
  return node?._meta?.handlers?.[name];
}

export function nodeHandlers(node) {
  return node?._meta?.handlers || {};
}

export function invokeHandler(node, name, ...args) {
  const fn = node?._meta?.handlers?.[name];
  if (typeof fn !== "function") return undefined;
  return fn(...args);
}

function createVirtualClock(initialNow = RealDate.now()) {
  let currentNow = initialNow;
  let nextId = 1;
  const queue = [];

  class SandboxDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() {
      return currentNow;
    }
  }

  return {
    now() {
      return currentNow;
    },
    pendingCount() {
      return queue.filter((e) => !e.canceled).length;
    },
    SandboxDate,
    schedule(delayMs, fn) {
      const d = Math.max(0, Number(delayMs) || 0);
      const entry = { id: nextId++, at: currentNow + d, fn, canceled: false };
      queue.push(entry);
      return () => {
        entry.canceled = true;
      };
    },
    sleep(ms = 0) {
      return new Promise((resolve) => {
        this.schedule(ms, () => resolve());
      });
    },
    async advance(ms) {
      const target = currentNow + Math.max(0, Number(ms) || 0);
      let steps = 0;
      const maxSteps = 10000;
      while (steps < maxSteps) {
        let bestIdx = -1;
        for (let i = 0; i < queue.length; i++) {
          const item = queue[i];
          if (item.canceled) continue;
          if (
            item.at <= target &&
            (bestIdx === -1 ||
              item.at < queue[bestIdx].at ||
              (item.at === queue[bestIdx].at && item.id < queue[bestIdx].id))
          ) {
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;
        const [item] = queue.splice(bestIdx, 1);
        currentNow = Math.max(currentNow, item.at);
        steps++;
        try {
          item.fn();
        } catch {}
        for (let t = 0; t < 6; t++) {
          await Promise.resolve();
        }
      }
      if (steps >= maxSteps) {
        throw new Error(`FakeClock.advance(${ms}) exceeded ${maxSteps} timer ticks (possible infinite timer loop)`);
      }
      currentNow = Math.max(currentNow, target);
      for (let t = 0; t < 6; t++) {
        await Promise.resolve();
      }
    },
  };
}

export function assertTreeBridgeParity(frameOrTree, snapshot) {
  const tree = frameOrTree?.tree ?? frameOrTree;
  assert.ok(!snapshot.duplicateIds?.length, `Duplicate QA node IDs in frame: ${snapshot.duplicateIds?.join(", ")}`);
  const snapById = new Map((snapshot.nodes || []).map((n) => [n.id, n]));
  walkTree(tree, (node) => {
    const id = node?._meta?.id;
    if (!id) return;
    const handlers = node._meta?.handlers || {};
    const hasInteractiveHandler = Boolean(
      handlers.click || handlers.mousedown_right || handlers.hover || handlers.item_click
    );
    const snapNode = snapById.get(id);
    if (hasInteractiveHandler && !node._meta?.props?.inert && !id.endsWith("-scrim")) {
      assert.ok(snapNode, `Interactive GPUI element '${id}' missing from QA snapshot (${snapshot.mod})`);
    }
    if (snapNode && snapNode.enabled === false) {
      assert.equal(typeof handlers.click, "undefined", `Disabled QA node '${id}' should not expose GPUI click handler`);
    }
  });
}

export function createUiDriver(opts = {}) {
  const virtualClock = Boolean(opts.virtualClock);
  const clock = virtualClock ? createVirtualClock(opts.initialNow) : null;
  const qaBridge = Boolean(opts.qaBridge);
  const enableUiBridge = Boolean(opts.enableUiBridge ?? qaBridge);

  const stats = {
    inputCreated: 0,
    inputReleased: 0,
    editorCreated: 0,
    editorReleased: 0,
    focusCreated: 0,
    focusReleased: 0,
    watchCreated: 0,
    watchCanceled: 0,
    scrollCreated: 0,
    scrollReleased: 0,
  };

  let inRender = false;
  let inUiAct = false;
  let activeFocusedInput = null;
  let activeMountCx = null;
  let ovSeq = 0;
  let disposed = false;
  const activeViews = [];
  const createdTransports = [];

  const nowFn = () => (clock ? clock.now() : RealDate.now());
  const mockInputCx = { notify() {}, stop_propagation() {} };

  const themeMock = new Proxy(
    {
      dark: true,
      ansi1: "#e06c75",
      ansi2: "#98c379",
      ansi3: "#e5c07b",
      ansi4: "#61afef",
      ansi5: "#c678dd",
      ansi6: "#56b6c2",
    },
    { get: (t, p) => (p in t ? t[p] : typeof p === "string" ? "#888888" : undefined) }
  );

  const host = {
    appHome: "/Users/tester/.config/herdr-app",
    home: "/Users/tester",
    settings: { font_size: 14, ui_font_size: 13, zoom: 1, dark: true, font_family: "JetBrains Mono" },
    window: { platform: "macos", titlebar: "none", buttons: true, maximized: false, fullscreen: false, active: true },
    keys: [
      { section: "layout:keep", action: "keep-header.toggle_sidebar", keys: "cmd-b" },
      { section: "layout:keep", action: "mod.open:keep-new-thread", keys: "cmd-shift-n" },
      { section: "layout:keep", action: "mod.open:keep-new-project", keys: "cmd-shift-o" },
      { section: "layout:keep", action: "mod.open:keep-settings", keys: "cmd-shift-," },
      { section: "layout:keep", action: "keep-header.toggle_panel", keys: "cmd-shift-b" },
      { section: "layout:keep", action: "keep-header.toggle_settle", keys: "cmd-shift-s" },
      { section: "layout:keep", action: "keep-header.open_snooze", keys: "cmd-alt-z" },
      { section: "layout:keep", action: "keep-header.toggle_pin", keys: "cmd-alt-p" },
      { section: "global", action: "app.settings", keys: "cmd-," },
      { section: "global", action: "app.help", keys: "f1" },
    ],
    spaces: [],
    panes: [],
    terminals: [],
    agents: [],
    focused: { space: "sp1", tab: "tb1", pane: "p1" },
    machines: [
      { name: null, status: "connected" },
      { name: "gpu-box", status: "connected", layout: "ready" },
    ],
    layout: null,
    layoutOptions: {},
    unavailableLayoutOptions: {},
    shared: new Map(),
    runs: [],
    overlays: [],
    closedOverlays: [],
    props: {},
    commandQueue: [],
    execImpl: async () => ({ code: 1, stdout: "", stderr: "" }),
    readTextFileImpl: async () => "line 1\nline 2",
    writeTextFileImpl: async () => {},
    wsMockActive: false,
    helloOverride: null,
    rpcHandler: async () => ({}),
    _activeWsPush: null,
    modelSync: true, // false measures a frame alone, without the model sync before it
    pushWsEvent(ev) {
      this._activeWsPush?.(ev);
    },
    pickFolderResult: "/Users/tester/picked-repo",
    clipboard: [],
    openedUrls: [],
    boundKeys: [],
    asyncTasks: [],
    watches: [],
    notifications: [],
    checking: false, // false under tests/ui runner; production `herdr-app check` sets true
    foreignPropsDuringAct: Boolean(opts.foreignPropsDuringAct),
    emitChangeOnSetValue: opts.nonFiringInputs ? false : true,
  };

  function resetLayout({ sideHidden = false, panelHidden = false, panelTab = "diff", bannerHidden = false } = {}) {
    host.layout = {
      id: "root",
      traffic_lights: [12, 14],
      children: [
        { id: "sidebar", hidden: sideHidden, anim: sideHidden ? "closed" : "open" },
        { id: "statusbar", hidden: false, size: { px: 26 }, content: { mod: "keep-statusbar" } },
        {
          id: "work-content",
          type: "stack",
          active: "active-tab",
          children: [
            { id: "active-tab", children: [] },
            { id: "project-home", children: [] },
          ],
        },
        {
          id: "panel",
          hidden: panelHidden,
          anim: panelHidden ? "closed" : "open",
          children: [{ id: "panel-body", type: "stack", active: panelTab, children: [] }],
        },
        { id: "header", hidden: false, content: { mod: "keep-header" } },
      ],
    };
  }
  resetLayout();

  function makeCx() {
    let stopped = false;
    const cx = {
      focus_handle() {
        if (inRender) throw new Error("cx.focus_handle() cannot be called during render");
        stats.focusCreated++;
        let released = false;
        const handle = {
          focusCalls: 0,
          focus() {
            handle.focusCalls++;
          },
          release() {
            if (!released) {
              released = true;
              stats.focusReleased++;
            }
          },
        };
        return handle;
      },
      notify() {},
      stop_propagation() {
        stopped = true;
      },
      get _stopped() {
        return stopped;
      },
      resetStop() {
        stopped = false;
      },
      spawn(fn) {
        const p = Promise.resolve()
          .then(() => fn(cx))
          .catch(() => {});
        host.asyncTasks.push(p);
      },
      timer: {
        after(ms, fn) {
          if (clock) {
            return clock.schedule(ms, () => fn(cx));
          }
          if (ms > 500) return () => {};
          let canceled = false;
          let t = null;
          host.asyncTasks.push(
            new Promise((res) => {
              t = setTimeout(() => {
                if (!canceled) {
                  try {
                    fn(cx);
                  } catch {}
                }
                res();
              }, 0);
              t.unref?.();
            })
          );
          return () => {
            canceled = true;
            if (t) clearTimeout(t);
          };
        },
      },
      sleep(ms = 0) {
        if (clock) return clock.sleep(ms);
        return new Promise((res) => {
          const t = setTimeout(res, Math.max(0, Number(ms) || 0));
          t.unref?.();
        });
      },
      write_to_clipboard: (v) => host.clipboard.push(v),
      open_url: (u) => host.openedUrls.push(u),
      bind_keys: (list) => {
        if (Array.isArray(list)) host.boundKeys.push(...list);
      },
    };
    return cx;
  }

  // The host's single-use rule, as `herdr-app check` reports it: a child takes no further calls and
  // no second parent; an element in a named slot can still be styled but not placed again.
  const nameOf = (m) => {
    const text = m.id ? "" : collectText({ _meta: m }).join(" ").slice(0, 60);
    return `\`${m.tag}\` (id: ${m.id ?? "none"}${text ? `, text: "${text}"` : ""})`;
  };

  function assertNotAttached(m, by) {
    if (m.attached !== "child") return;
    throw new Error(`element ${nameOf(m)} was already added to a parent; elements are single-use values (${by()})`);
  }

  function attach(parent, el, as) {
    const m = el?._meta;
    if (m) {
      const by = () => `${as} of ${nameOf(parent)}`;
      if (m === parent) throw new Error(`an element cannot be added to itself: ${nameOf(m)}`);
      assertNotAttached(m, by);
      if (m.attached === "slot") {
        throw new Error(`element ${nameOf(m)} already fills a slot and cannot be added again (${by()})`);
      }
      m.attached = as;
    }
    parent.children.push(el);
  }

  class MockElement {
    constructor(tag, initProps = {}) {
      this._meta = {
        tag,
        attached: null,
        id: initProps.id || null,
        children: [],
        handlers: {},
        tooltip: null,
        hoverFn: null,
        stopPropOnMouseDown: false,
        props: { ...initProps },
      };
      const proxy = new Proxy(this, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "then" || prop === "toJSON") return undefined;
          return (...args) => {
            const m = target._meta;
            if (prop !== "when" && prop !== "map") assertNotAttached(m, () => `call to ${String(prop)}()`);
            if (prop === "id") {
              m.id = args[0];
            } else if (prop === "tooltip") {
              assert.ok(m.tag !== "svg" && m.tag !== "image", `tooltip on a bare ${m.tag} is ignored by the host`);
              m.tooltip = args[0];
            } else if (prop === "child") {
              if (args[0] !== null && args[0] !== undefined && args[0] !== false) attach(m, args[0], "child");
            } else if (prop === "children") {
              for (const c of args[0] || []) {
                if (c !== null && c !== undefined && c !== false) attach(m, c, "child");
              }
            } else if (prop === "content") {
              if (args[0] !== null && args[0] !== undefined && args[0] !== false) {
                m.props.content = args[0];
                attach(m, args[0], "slot");
              }
            } else if (prop === "when") {
              if (args[0] && typeof args[1] === "function") {
                const res = args[1](proxy);
                if (res) return res;
              }
            } else if (prop === "on_click") {
              m.handlers.click = args[0];
            } else if (prop === "on_mouse_down") {
              m.handlers[`mousedown_${args[0]}`] = args[1];
            } else if (prop === "on_mouse_down_out") {
              m.handlers.mousedown_out = args[0];
            } else if (prop === "on_hover") {
              m.handlers.hover = args[0];
            } else if (prop === "on_key_down") {
              m.handlers.keydown = args[0];
            } else if (prop === "on_action") {
              m.handlers[`action_${args[0]}`] = args[1];
            } else if (prop === "key_context") {
              m.props.keyContext = args[0];
            } else if (prop === "on_item_click") {
              m.handlers.item_click = args[0];
            } else if (prop === "on_size_change") {
              m.handlers.size_change = args[0];
            } else if (prop === "on_scroll_wheel") {
              m.handlers.scroll_wheel = args[0];
            } else if (prop === "on_window_mouse_move") {
              m.handlers.window_mouse_move = args[0];
            } else if (prop === "on_window_mouse_up") {
              m.handlers[`window_mouseup_${args[0]}`] = args[1];
            } else if (prop === "track_focus") {
              m.props.focusHandle = args[0];
            } else if (prop === "transition") {
              if (!Array.isArray(m.props.transitions)) m.props.transitions = [];
              m.props.transitions.push(args);
              m.props.transition = args;
            } else {
              m.props[prop] = args.length <= 1 ? args[0] : args;
            }
            return proxy;
          };
        },
      });
      // biome-ignore lint/correctness/noConstructorReturn: MockElement returns a fluent method Proxy
      return proxy;
    }
  }

  class MockInputState {
    constructor(inputOpts = {}) {
      stats.inputCreated++;
      this._val = inputOpts.value ?? "";
      this.placeholder = inputOpts.placeholder ?? "";
      this._listeners = {};
      this._focused = false;
      this.released = false;
      this._boundCx = activeMountCx || makeCx();
      this._emitChangeOnSetValue = inputOpts.emitChangeOnSetValue;
    }
    static new(inputOpts) {
      if (inRender) throw new Error("InputState.new() cannot be called during render");
      return new MockInputState(inputOpts);
    }
    value() {
      return this._val;
    }
    set_value(v) {
      const prev = this._val;
      const next = String(v ?? "");
      this._val = next;
      const shouldEmit =
        this._emitChangeOnSetValue !== undefined ? this._emitChangeOnSetValue : host.emitChangeOnSetValue !== false;
      if (shouldEmit && next !== prev) {
        this.emit("change", {}, this._boundCx || makeCx());
      }
    }
    on(ev, fn) {
      if (inRender) throw new Error("InputState.on() cannot be called during render");
      if (!Array.isArray(this._listeners[ev])) this._listeners[ev] = [];
      this._listeners[ev].push(fn);
      return true;
    }
    focus() {
      if (activeFocusedInput && activeFocusedInput !== this) {
        const prev = activeFocusedInput;
        prev._focused = false;
        activeFocusedInput = null;
        prev.emit("blur", {}, mockInputCx);
      }
      this._focused = true;
      activeFocusedInput = this;
      this.emit("focus", {}, mockInputCx);
    }
    blur() {
      this._focused = false;
      if (activeFocusedInput === this) activeFocusedInput = null;
      this.emit("blur", {}, mockInputCx);
    }
    release() {
      if (inRender) throw new Error("InputState.release() cannot be called during render");
      if (!this.released) {
        this.released = true;
        this._focused = false;
        if (activeFocusedInput === this) activeFocusedInput = null;
        stats.inputReleased++;
      }
    }
    emit(ev, payload = {}, cx = null) {
      const fns = this._listeners[ev];
      if (!Array.isArray(fns)) return undefined;
      let last;
      for (const fn of fns) {
        last = fn(payload, cx);
      }
      return last;
    }
  }

  const LEGACY_EDITOR_OPTIONS = new Set([
    "language",
    "value",
    "line_numbers",
    "folding",
    "readonly",
    "soft_wrap",
    "syntax",
    "font_family",
    "font_size",
  ]);

  class MockEditorState {
    static legacy = false;
    constructor(editorOpts = {}) {
      if (MockEditorState.legacy) {
        for (const k of Object.keys(editorOpts)) {
          if (!LEGACY_EDITOR_OPTIONS.has(k)) throw new Error(`EditorState.new: unknown field \`${k}\``);
        }
        this.set_soft_wrap = undefined;
        this.set_tab_size = undefined;
        this.blur = undefined;
      }
      stats.editorCreated++;
      this.opts = editorOpts;
      this.released = false;
      this.calls = [];
      this.selections = [];
    }
    static new(editorOpts) {
      if (inRender) throw new Error("EditorState.new() cannot be called during render");
      return new MockEditorState(editorOpts);
    }
    set_soft_wrap(wrap) {
      if (this.released) throw new Error("EditorState used after release");
      this.calls.push(["set_soft_wrap", wrap]);
    }
    set_tab_size(size, hardTabs = false) {
      if (this.released) throw new Error("EditorState used after release");
      this.calls.push(["set_tab_size", size, hardTabs]);
    }
    blur() {
      if (this.released) throw new Error("EditorState used after release");
      this.calls.push(["blur"]);
    }
    release() {
      if (inRender) throw new Error("EditorState.release() cannot be called during render");
      if (!this.released) {
        this.released = true;
        stats.editorReleased++;
      }
    }
    set_selected_range(range) {
      if (this.released) throw new Error("set_selected_range on a released EditorState");
      this.selections.push(range);
    }
  }

  class MockScrollHandle {
    constructor() {
      stats.scrollCreated++;
      this.released = false;
      this.scrollToCalls = [];
      this._mockOffset = { x: 0, y: 0 };
      this._mockContentSize = { width: 0, height: 0 };
      this._mockViewportSize = { width: 0, height: 0 };
    }
    static new() {
      if (inRender) throw new Error("ScrollHandle.new() cannot be called during render");
      return new MockScrollHandle();
    }
    offset() {
      return this._mockOffset;
    }
    content_size() {
      return this._mockContentSize;
    }
    viewport_size() {
      return this._mockViewportSize;
    }
    scroll_to_item(index) {
      this.scrollToCalls.push(index);
    }
    release() {
      if (inRender) throw new Error("ScrollHandle.release() cannot be called during render");
      if (!this.released) {
        this.released = true;
        stats.scrollReleased++;
      }
      return true;
    }
  }

  class MockView {}

  const gpuiKitMock = {
    View: MockView,
    div: () => new MockElement("div"),
    svg: (p) => new MockElement("svg", { src: assertBundledIcon(p) }),
    image: (p) => new MockElement("image", { src: assertBundledIcon(p) }),
  };

  const gpuiBaseMock = {
    v_flex: () => new MockElement("v_flex"),
    h_flex: () => new MockElement("h_flex"),
    InputState: MockInputState,
    Input: { new: (s) => new MockElement("Input", { state: s }) },
    EditorState: MockEditorState,
    Editor: { new: (s) => new MockElement("Editor", { state: s }) },
    TextView: { markdown: (id, markdown) => new MockElement("TextView", { id, markdown }) },
    ScrollHandle: MockScrollHandle,
    VirtualListScrollHandle: MockScrollHandle,
    Scrollbar: {
      new: (id) => new MockElement("Scrollbar", { id }),
      vertical: (id) => new MockElement("Scrollbar", { id }),
      horizontal: (id) => new MockElement("Scrollbar", { id }),
    },
    Popup: {
      new: (id, trigger) => {
        const el = new MockElement("Popup", { id });
        if (trigger !== null && trigger !== undefined && trigger !== false) attach(el._meta, trigger, "slot");
        return el;
      },
    },
    v_virtual_list: (id, count, rowH, keyFn, renderRange) => {
      const el = new MockElement("v_virtual_list", { id, count, rowH });
      const rendered = count > 0 ? renderRange({ start: 0, end: Math.min(count, 20) }) : [];
      for (let i = 0; i < rendered.length; i++) {
        if (rendered[i]) {
          rendered[i]._meta.props.__itemKey = keyFn(i);
          el._meta.children.push(rendered[i]);
        }
      }
      return el;
    },
  };

  const herdrMock = {
    spaces: () => host.spaces,
    panes: () => host.panes,
    agents: () => host.agents,
    terminals: () => host.terminals,
    focused: () => host.focused,
    machines: () => host.machines,
    layout: () => host.layout,
    layoutOptions: () => host.layoutOptions,
    unavailableLayoutOptions: () => host.unavailableLayoutOptions,
    theme: () => themeMock,
    settings: () => host.settings,
    window: () => host.window,
    keys: () => host.keys,
    knownAgents: async (opts) =>
      typeof host.knownAgents === "function"
        ? await host.knownAgents(opts)
        : Array.isArray(host.knownAgents)
          ? host.knownAgents
          : [
              { name: "claude", installed: true },
              { name: "codex", installed: true },
              { name: "omo", installed: true },
            ],
    run: (cmd, args) => {
      host.runs.push({ cmd, args });
      if (cmd === "layout.select" && args?.stack && args?.child) {
        const findStack = (node) => {
          if (!node || typeof node !== "object") return null;
          if (node.id === args.stack) return node;
          if (Array.isArray(node.children)) {
            for (const ch of node.children) {
              const hit = findStack(ch);
              if (hit) return hit;
            }
          }
          return null;
        };
        const stNode = findStack(host.layout);
        if (stNode) stNode.active = args.child;
      }
    },
    openOverlay: (spec) => {
      const id = `ov-${++ovSeq}`;
      host.overlays.push({ id, spec });
      return id;
    },
    closeOverlay: (id) => {
      host.closedOverlays.push(id);
    },
    notify: (n) => {
      host.notifications.push(n);
      return `ov-note-${host.notifications.length}`;
    },
    exec: (cmd, args, execOpts) => host.execImpl(cmd, args, execOpts),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile: (p, fOpts) => host.readTextFileImpl(p, fOpts),
    writeTextFile: (p, c, fOpts) => host.writeTextFileImpl(p, c, fOpts),
    watchFolder: () => {
      stats.watchCreated++;
      let canceled = false;
      let resFn = null;
      let rejFn = null;
      const p = new Promise((res, rej) => {
        resFn = res;
        rejFn = rej;
      });
      p.cancel = () => {
        if (!canceled) {
          canceled = true;
          stats.watchCanceled++;
          resFn?.([]);
        }
      };
      const handle = {
        fire(paths) {
          if (!canceled) {
            canceled = true;
            stats.watchCanceled++;
            resFn?.(paths);
          }
        },
        fail(err) {
          if (!canceled) {
            canceled = true;
            stats.watchCanceled++;
            rejFn?.(err);
          }
        },
        get settled() {
          return canceled;
        },
      };
      host.watches.push(handle);
      return p;
    },
    pickFolder: async () => host.pickFolderResult,
    nextCommand: async () => host.commandQueue.shift() || null,
    updates: () => ({ core: { version: "0.1.0" } }),
    home: () => host.home,
    appHome: () => host.appHome,
    shared: (k) => (host.shared.has(k) ? host.shared.get(k) : undefined),
    setShared: (k, v) => {
      host.shared.set(k, v);
      return null;
    },
    setWindowTitle: () => {},
    setBadge: () => {},
    setAgentOrder: () => {},
    checking: () => Boolean(host.checking),
    // In a task the host can answer for another mod's copy: here a sleeping pane's props.
    props: () => (inUiAct && host.foreignPropsDuringAct ? { snapshot: { agent: "claude" } } : host.props),
  };

  function loadModuleFile(filePath, extraImports = {}) {
    const script = compileModuleScript(filePath);
    const mods = {
      "gpui-kit": gpuiKitMock,
      "gpui-base": gpuiBaseMock,
      herdr: herdrMock,
      "fs/promises": {
        ...fsp,
        readFile: async (p, enc) => {
          if (String(p).endsWith("/ws.json") || String(p).endsWith("\\ws.json")) {
            if (host.wsMockActive) {
              return JSON.stringify({
                host: "127.0.0.1",
                port: 4444,
                url: "ws://127.0.0.1:4444/ws",
                token: "mock-tok",
              });
            }
            const err = new Error("ENOENT: daemon ws.json mocked offline");
            err.code = "ENOENT";
            throw err;
          }
          return fsp.readFile(p, enc);
        },
        exists: async (p) => {
          if (String(p).endsWith("/ws.json") || String(p).endsWith("\\ws.json")) {
            return Boolean(host.wsMockActive);
          }
          try {
            await fsp.access(p);
            return true;
          } catch {
            return false;
          }
        },
      },
      websocket: {
        WebSocket: {
          connect: async (_url) => {
            if (!host.wsMockActive) throw new Error("mock daemon offline");
            const queue = [];
            const waiters = [];
            let closed = false;
            const push = (obj) => {
              if (closed) return;
              const line = typeof obj === "string" ? obj : JSON.stringify(obj);
              if (waiters.length > 0) waiters.shift().resolve(line);
              else queue.push(line);
            };
            host._activeWsPush = push;
            return {
              write: async (line) => {
                if (closed) throw new Error("ws closed");
                const msg = JSON.parse(String(line));
                if (msg.type === "hello") {
                  const reply = host.helloOverride
                    ? host.helloOverride(msg)
                    : {
                        type: "welcome",
                        id: msg.id,
                        ok: true,
                        negotiated_schema: msg.client?.schema_version ?? 3,
                        server_schema_range: { min: 3, max: 3 },
                        server_version: "0.7.1",
                        local_core_id: "local-1",
                        session: "default",
                      };
                  queueMicrotask(() => push(reply));
                } else if (msg.type === "req") {
                  Promise.resolve()
                    .then(() => host.rpcHandler(msg.method, msg.params || {}))
                    .then((result) => push({ type: "res", id: msg.id, ok: true, result: result ?? {} }))
                    .catch((err) =>
                      push({
                        type: "res",
                        id: msg.id,
                        ok: false,
                        error: { code: err?.code || "rpc_error", message: err?.message || String(err) },
                      })
                    );
                }
              },
              read: () => {
                if (queue.length > 0) return Promise.resolve(queue.shift());
                if (closed) return Promise.reject(new Error("ws closed"));
                return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
              },
              close: async () => {
                closed = true;
                if (host._activeWsPush === push) host._activeWsPush = null;
                while (waiters.length > 0) waiters.shift().reject(new Error("ws closed"));
              },
            };
          },
        },
      },
      ...extraImports,
    };

    const sandbox = {
      __import: (m) => {
        if (!(m in mods)) throw new Error(`Unexpected import ${m} in ${filePath}`);
        return mods[m];
      },
      __importDynamic: (m) =>
        m in mods ? Promise.resolve(mods[m]) : Promise.reject(new Error(`Optional import not installed: ${m}`)),
      __exports: {},
      globalThis: {},
      Map,
      Set,
      Date: clock ? clock.SandboxDate : RealDate,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      Promise,
      Error,
      RegExp,
      Uint8Array,
      TextDecoder,
      console,
      queueMicrotask,
    };
    sandbox.globalThis = sandbox;
    // GPUI's `window` global (viewport size etc.); tests that need it set `host.gpuiWindow`.
    Object.defineProperty(sandbox, "window", { get: () => host.gpuiWindow, configurable: true });
    script.runInNewContext(sandbox);
    return sandbox.__exports;
  }

  if (enableUiBridge) {
    host.shared.set("keep.ui_bridge.enabled", true);
  }

  const schemaMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_schema_version.js"));
  const clientMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_client.js"), {
    "./keep_schema_version.js": schemaMod,
  });
  const i18nMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_i18n.js"));
  const semanticsMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_session_semantics.js"));
  const agentsMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_agents.js"));
  const fileStageMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_file_stage.js"));
  const uiSdkMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_sdk.js"));
  const uiBridgeMod = qaBridge
    ? loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
        "./keep_client.js": clientMod,
      })
    : null;
  const uiBaseMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
    "./keep_i18n.js": i18nMod,
    "./keep_client.js": clientMod,
    "./keep_ui_sdk.js": uiSdkMod,
    ...(uiBridgeMod ? { "./keep_ui_bridge.js": uiBridgeMod } : {}),
  });
  const uiMod = qaBridge
    ? new Proxy(uiBaseMod, {
        get(target, prop) {
          if (prop === "createViewScope") {
            return (view, cx, scopeOpts = {}) => {
              const tr = scopeOpts?.qaTransport || new uiBridgeMod.InMemoryQaTransport();
              const merged = { ...scopeOpts, qaTransport: tr };
              createdTransports.push({
                transport: tr,
                modName: merged.modName || view?._modName || null,
              });
              return target.createViewScope(view, cx, merged);
            };
          }
          return target[prop];
        },
      })
    : uiBaseMod;

  const core = loadModuleFile(path.join(JS_ROOT, "src", "keep_core.js"), {
    "./keep_i18n.js": i18nMod,
    "./keep_schema_version.js": schemaMod,
    "./keep_client.js": clientMod,
    "./keep_ui_sdk.js": uiSdkMod,
    "./keep_ui.js": uiMod,
    "./keep_file_stage.js": fileStageMod,
    "./keep_session_semantics.js": semanticsMod,
    "./keep_agents.js": agentsMod,
  });
  const browserMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_folder_browser.js"), {
    "./keep_core.js": core,
    "./keep_ui.js": uiMod,
  });
  const settingsHistoryMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_settings_history.js"), {
    "./keep_core.js": core,
  });
  const linksMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_links.js"));
  const modClasses = {};
  for (const entry of manifest.mods) {
    const loaded = loadModuleFile(path.join(JS_ROOT, "mods", entry.name, "main.js"), {
      "./keep_core.js": core,
      "./keep_folder_browser.js": browserMod,
      "./keep_settings_history.js": settingsHistoryMod,
      "./keep_links.js": linksMod,
      "./keep_file_stage.js": fileStageMod,
      "./keep_i18n.js": i18nMod,
      "./keep_schema_version.js": schemaMod,
      "./keep_session_semantics.js": semanticsMod,
      "./keep_agents.js": agentsMod,
      "./keep_client.js": clientMod,
      "./keep_ui_sdk.js": uiSdkMod,
      "./keep_ui.js": uiMod,
    });
    assert.equal(typeof loaded.default, "function", `${entry.name} must export default View class`);
    modClasses[entry.name] = loaded.default;
  }

  function clickElement(tree, id, clickOpts = {}) {
    const { node, path: elPath } = findById(tree, id);
    assert.ok(node, `Expected element id "${id}" in rendered tree`);
    const cx = makeCx();
    const ev = {
      bounds: clickOpts.bounds || { x: 400, y: 12, width: 28, height: 28 },
      position: clickOpts.position || { x: 414, y: 26 },
      click_count: clickOpts.clickCount || 1,
    };
    for (let i = elPath.length - 1; i >= 0; i--) {
      const md = elPath[i]._meta?.handlers?.mousedown_left;
      if (md) {
        md(ev, cx);
        if (cx._stopped) break;
      }
    }
    cx.resetStop();
    for (let i = elPath.length - 1; i >= 0; i--) {
      const clk = elPath[i]._meta?.handlers?.click;
      if (clk) {
        clk(ev, cx);
        if (cx._stopped) break;
      }
    }
    return { node, cx };
  }

  function rightClickElement(tree, id, clickOpts = {}) {
    const { node, path: elPath } = findById(tree, id);
    assert.ok(node, `Expected element id "${id}" in rendered tree`);
    const cx = makeCx();
    const ev = {
      bounds: clickOpts.bounds || { x: 400, y: 12, width: 28, height: 28 },
      position: clickOpts.position || { x: 414, y: 26 },
      button: "right",
    };
    for (let i = elPath.length - 1; i >= 0; i--) {
      const md = elPath[i]._meta?.handlers?.mousedown_right;
      if (md) {
        md(ev, cx);
        if (cx._stopped) break;
      }
    }
    return { node, cx };
  }

  function hoverElement(tree, id, hov = true) {
    const { node } = findById(tree, id);
    assert.ok(node, `Expected hover element "${id}"`);
    assert.equal(typeof node._meta?.handlers?.hover, "function", `Expected on_hover on "${id}"`);
    const cx = makeCx();
    node._meta.handlers.hover(hov, cx);
    return cx;
  }

  function pressKey(tree, id, key, modifiers = {}) {
    const unwrapped = unwrapTree(tree);
    const target = id != null ? findById(unwrapped, id).node || unwrapped : unwrapped;
    const cx = makeCx();
    target._meta?.handlers?.keydown?.({ key, modifiers }, cx);
    return cx;
  }

  function wrapFrame(tree) {
    return {
      tree,
      ids: () => collectIds(tree),
      has: (id) => Boolean(findById(tree, id).node),
      find: (id) => findById(tree, id).node,
      text: () => collectText(tree).join(" "),
      tooltips: () => collectTooltips(tree),
      props: (id) => {
        const node = findById(tree, id).node;
        return node ? { ...node._meta.props } : null;
      },
      tag: (id) => findById(tree, id).node?._meta?.tag ?? null,
      tooltip: (id) => findById(tree, id).node?._meta?.tooltip ?? null,
      childrenIds: (id) => (findById(tree, id).node?._meta?.children || []).map((c) => c?._meta?.id).filter(Boolean),
      hasHandler: (id, name) => typeof findById(tree, id).node?._meta?.handlers?.[name] === "function",
      handlerNames: (id) => Object.keys(findById(tree, id).node?._meta?.handlers || {}),
      click: (id, clickOpts) => clickElement(tree, id, clickOpts),
      rightClick: (id, clickOpts) => rightClickElement(tree, id, clickOpts),
      hover: (id, hov = true) => hoverElement(tree, id, hov),
      pressKey: (id, key, modifiers) => pressKey(tree, id, key, modifiers),
      assertParity: (snap) => assertTreeBridgeParity(tree, snap),
    };
  }

  function mountView(name, propsObj = {}, customCx = null) {
    host.props = { overlay: `self-${name}`, ...propsObj };
    const cx = customCx || makeCx();
    const Cls = modClasses[name];
    if (!Cls) throw new Error(`Unknown mod '${name}'`);
    const view = new Cls();
    if (typeof view.render === "function") {
      const origRender = view.render.bind(view);
      view.render = (...args) => {
        // herdr-app runs keep-sidebar's 0 ms model sync between two frames; tests look at the settled one.
        if (host.modelSync) view.syncModel?.();
        const prevInRender = inRender;
        inRender = true;
        try {
          return origRender(...args);
        } finally {
          inRender = prevInRender;
        }
      };
    }
    const prevMountCx = activeMountCx;
    const prevTransports = createdTransports.length;
    activeMountCx = cx;
    try {
      view.init?.(host.props, cx);
    } finally {
      activeMountCx = prevMountCx;
    }
    const transport = createdTransports.slice(prevTransports).at(-1)?.transport || null;
    const entry = { view, cx, props: host.props, modName: name, transport, closed: false };
    activeViews.push(entry);
    return {
      view,
      cx,
      props: host.props,
      bridge: transport,
      render: (renderCx = cx) => wrapFrame(view.render(renderCx)),
      async snapshot() {
        assert.ok(transport, `Mod '${name}' has no connected InMemoryQaTransport`);
        if (!transport.meta) {
          throw new Error(
            `UI Bridge transport for '${name}' is not connected yet. Call await drv.mountReady('${name}', ...) (or await drv.flushMicrotasks()) BEFORE m.render().`
          );
        }
        const snap = await transport.snapshot();
        if (snap.renderEpoch === 0) {
          throw new Error(
            `UI Bridge snapshot for '${name}' has renderEpoch === 0 (m.render() ran before session attached). Call await drv.mountReady('${name}', ...) BEFORE m.render().`
          );
        }
        assert.ok(!snap.duplicateIds?.length, `Duplicate QA IDs in '${name}': ${snap.duplicateIds?.join(", ")}`);
        return snap;
      },
      async query(q = {}) {
        assert.ok(transport, `Mod '${name}' has no connected InMemoryQaTransport`);
        return await transport.query(q);
      },
      async act(p) {
        assert.ok(transport, `Mod '${name}' has no connected InMemoryQaTransport`);
        if (!transport.meta) {
          throw new Error(
            `UI Bridge transport for '${name}' is not connected yet. Call await drv.mountReady('${name}', ...) (or await drv.flushMicrotasks()) BEFORE m.render().`
          );
        }
        inUiAct = true;
        try {
          return await transport.act(p);
        } finally {
          inUiAct = false;
        }
      },
      dispatchSizeChange(id, width, height, c2 = cx) {
        const tree = view.render(cx);
        const node = findById(tree, id).node;
        assert.ok(node && typeof node._meta?.handlers?.size_change === "function", `Missing on_size_change on '${id}'`);
        return node._meta.handlers.size_change({ width, height }, c2);
      },
      dispatchWheel(id, dx, dy, wheelOpts = {}) {
        const tree = view.render(cx);
        const node = findById(tree, id).node;
        assert.ok(
          node && typeof node._meta?.handlers?.scroll_wheel === "function",
          `Missing on_scroll_wheel on '${id}'`
        );
        const ev = { delta: { x: dx, y: dy }, delta_x: dx, delta_y: dy, ...wheelOpts.ev };
        return node._meta.handlers.scroll_wheel(ev, wheelOpts.cx || cx);
      },
      dispatchHandler(id, handlerName, ev = {}, c2 = cx) {
        const tree = view.render(cx);
        const node = findById(tree, id).node;
        assert.ok(
          node && typeof node._meta?.handlers?.[handlerName] === "function",
          `Missing '${handlerName}' on '${id}'`
        );
        return node._meta.handlers[handlerName](ev, c2);
      },
      close() {
        if (!entry.closed) {
          entry.closed = true;
          view.close?.(cx);
        }
      },
    };
  }

  async function mountReady(name, propsObj = {}, customCx = null) {
    const m = mountView(name, propsObj, customCx);
    await flushMicrotasks();
    return m;
  }

  async function flushMicrotasks(ticks = 6) {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  }

  async function flushAsync() {
    for (let i = 0; i < 6; i++) {
      const pending = host.asyncTasks.splice(0, host.asyncTasks.length);
      if (pending.length > 0) {
        let tid = null;
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((res) => {
            tid = setTimeout(res, 15);
            tid.unref?.();
          }),
        ]);
        if (tid) clearTimeout(tid);
      }
      await new Promise((res) => {
        const t = setTimeout(res, 2);
        t.unref?.();
      });
      await flushMicrotasks(4);
      if (host.asyncTasks.length === 0) break;
    }
  }

  function assertZeroLeaks(label = "driver") {
    assert.equal(
      stats.inputReleased,
      stats.inputCreated,
      `${label}: leaked InputState (${stats.inputCreated - stats.inputReleased})`
    );
    assert.equal(
      stats.editorReleased,
      stats.editorCreated,
      `${label}: leaked EditorState (${stats.editorCreated - stats.editorReleased})`
    );
    assert.equal(
      stats.focusReleased,
      stats.focusCreated,
      `${label}: leaked FocusHandle (${stats.focusCreated - stats.focusReleased})`
    );
    assert.equal(
      stats.watchCanceled,
      stats.watchCreated,
      `${label}: leaked watchFolder (${stats.watchCreated - stats.watchCanceled})`
    );
    assert.equal(
      stats.scrollReleased,
      stats.scrollCreated,
      `${label}: leaked ScrollHandle (${stats.scrollCreated - stats.scrollReleased})`
    );
  }

  function dispose({ checkLeaks = true } = {}) {
    if (disposed) return;
    disposed = true;
    for (const entry of activeViews) {
      if (!entry.closed) {
        entry.closed = true;
        try {
          entry.view.close?.(entry.cx);
        } catch {}
      }
    }
    try {
      core.stopDaemonSync?.({ disconnect: true });
    } catch {}
    if (checkLeaks) assertZeroLeaks("dispose");
  }

  const drv = {
    REPO_ROOT,
    JS_ROOT,
    manifest,
    layoutJson,
    stats,
    host,
    clock,
    now: nowFn,
    makeCx,
    resetLayout,
    setProps: (nextProps) => {
      host.props = nextProps;
    },
    seedWorkspace: () => {
      seedWorkspace(drv);
      if (enableUiBridge) host.shared.set("keep.ui_bridge.enabled", true);
    },
    mkSessionView: (o = {}) => mkSessionView({ now: nowFn(), ...o }),
    patchSessionView,
    mount: mountView,
    mountView,
    mountReady,
    wrapFrame,
    loadModuleFile,
    MockInputState,
    MockEditorState,
    MockScrollHandle,
    MockElement,
    gpuiKitMock,
    gpuiBaseMock,
    schemaMod,
    clientMod,
    i18nMod,
    semanticsMod,
    fileStageMod,
    uiSdkMod,
    uiBridgeMod,
    uiMod,
    core,
    browserMod,
    linksMod,
    modClasses,
    createdTransports,
    walkTree,
    collectIds,
    findById,
    collectTooltips,
    collectText,
    clickElement,
    rightClickElement,
    hoverElement,
    pressKey,
    assertTreeBridgeParity,
    flushMicrotasks,
    flushAsync,
    assertZeroLeaks,
    dispose,
    assertPopupToggleBothOrders(renderTreeFn, triggerId, expectedMod) {
      const preOverlays = host.overlays.length;
      clickElement(renderTreeFn(), triggerId);
      assert.equal(host.overlays.length, preOverlays + 1, `${triggerId}: first click opens ${expectedMod}`);
      assert.equal(host.overlays.at(-1).spec.mod, expectedMod);
      assert.equal(host.overlays.at(-1).spec.modal, undefined, `${expectedMod} is a popup, not modal`);
      const openedId1 = host.overlays.at(-1).id;

      clickElement(renderTreeFn(), triggerId);
      assert.ok(host.closedOverlays.includes(openedId1), `${triggerId}: second click closes popup`);
      assert.equal(host.overlays.length, preOverlays + 1, `${triggerId}: second click must NOT reopen popup (order A)`);

      clickElement(renderTreeFn(), triggerId);
      assert.equal(host.overlays.length, preOverlays + 2, `${triggerId}: reopens cleanly after toggle close`);
      const openedId2 = host.overlays.at(-1).id;
      core.markPopupClosed(triggerId, openedId2, "dismiss");
      clickElement(renderTreeFn(), triggerId);
      assert.equal(
        host.overlays.length,
        preOverlays + 2,
        `${triggerId}: backdrop-dismiss-first click must NOT reopen popup (order B)`
      );
      core.markPopupClosed(triggerId, openedId2, "action");
    },
  };
  return drv;
}
