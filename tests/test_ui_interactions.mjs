import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

// ---------------------------------------------------------------------------
// 1. Structural & Manifest/Layout/Program Integrity Invariants
// ---------------------------------------------------------------------------
const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
const layoutJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "layouts", "keep.json"), "utf8"));
const programsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "programs.keep.json"), "utf8"));

assert.equal(manifest.mods.length, 24, "Expected exactly 24 mods");
assert.ok(!manifest.mods.some((m) => m.name === "keep-home"), "keep-home must not be in manifest");
assert.ok(
  manifest.mods.some((m) => m.name === "keep-subtabs"),
  "keep-subtabs must be in manifest"
);
assert.ok(
  manifest.mods.some((m) => m.name === "keep-project-home"),
  "keep-project-home must be in manifest"
);
assert.ok(
  manifest.mods.some((m) => m.name === "keep-pane"),
  "keep-pane must be in manifest"
);
assert.equal(layoutJson.toast, "keep-toast", "layouts/keep.json routes toasts through keep-toast");

const modalMods = manifest.mods.filter((m) => m.manifest?.overlay?.modal === true).map((m) => m.name);
assert.deepEqual(modalMods, ["keep-confirm"], "ONLY keep-confirm may have overlay.modal: true");

const collectLayoutIds = (node, acc = {}) => {
  if (!node || typeof node !== "object") return acc;
  if (node.id) acc[node.id] = node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectLayoutIds(c, acc);
  }
  return acc;
};
const layoutStr = JSON.stringify(layoutJson);
assert.equal(layoutStr.includes("main-stack"), false, "layouts/keep.json must not reference main-stack");
assert.equal(layoutStr.includes("keep-home"), false, "layouts/keep.json must not reference keep-home");
const lNodes = collectLayoutIds(layoutJson);
assert.equal(lNodes.sidebar?.resizable, false, "sidebar must set resizable: false");
assert.equal(lNodes.work?.resizable, false, "work must set resizable: false");
assert.equal(lNodes.panel?.resizable, false, "panel must set resizable: false");
assert.equal(lNodes["work-stack"], undefined, "work-body must NOT use full-window work-stack");
assert.equal(lNodes["new-thread-draft"], undefined, "new-thread-draft block removed in favor of centered dialog");
assert.equal(lNodes["sub-tabs"]?.content?.mod, "keep-subtabs", "sub-tabs block mounts keep-subtabs");
assert.equal(lNodes["sub-tabs"]?.hidden, true, "sub-tabs block hidden by default");
assert.equal(lNodes["work-content"]?.type, "stack", "work-content wraps work-stage and project-home");
assert.equal(lNodes["work-content"]?.active, "work-stage", "work-content defaults to work-stage");
assert.equal(lNodes["work-stage"]?.type, "column", "work-stage wraps work-stage-row and file-stage-bottom");
assert.equal(lNodes["work-stage-row"]?.type, "row", "work-stage-row wraps terminal-col and file-stage");
assert.equal(lNodes["terminal-col"]?.type, "column", "terminal-col wraps sub-tabs and active-tab");
assert.equal(lNodes["file-stage"]?.content?.mod, "keep-file-viewer", "file-stage mounts keep-file-viewer");
assert.equal(
  lNodes["file-stage-bottom"]?.content?.mod,
  "keep-file-viewer",
  "file-stage-bottom mounts keep-file-viewer"
);
assert.equal(lNodes["project-home"]?.content?.mod, "keep-project-home", "project-home block mounts keep-project-home");
assert.equal(lNodes["active-tab"]?.content?.tab, "active", "active-tab renders inside terminal-col");
const assertZeroPaneRadius = (node, loc = "layouts/keep.json") => {
  let count = 0;
  if (!node || typeof node !== "object") return count;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => {
      count += assertZeroPaneRadius(item, `${loc}[${idx}]`);
    });
    return count;
  }
  if (node.pane && typeof node.pane === "object" && "radius" in node.pane) {
    assert.equal(node.pane.radius, 0, `${loc}.pane.radius must be 0 (Option B square layout)`);
    count++;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== "pane") count += assertZeroPaneRadius(v, `${loc}.${k}`);
  }
  return count;
};
assert.ok(assertZeroPaneRadius(layoutJson) >= 4, "layouts/keep.json checks active-tab and all pane_gaps presets");
assert.equal(lNodes["active-tab"]?.content?.pane?.header?.content?.mod, "keep-pane", "pane header uses keep-pane mod");

const overlayMods = manifest.mods.filter((m) => m.manifest?.overlay);
assert.ok(overlayMods.length >= 8, "Expected overlay mods in manifest.json");
for (const m of overlayMods) {
  const ov = m.manifest.overlay;
  assert.equal(ov.frame, "none", `${m.name}: overlay must use frameless frame: "none"`);
}
for (const [modName, expected] of [
  ["keep-new-thread", { kind: "dialog", frame: "none", width: 1, height: 1 }],
  ["keep-new-project", { kind: "dialog", frame: "none", width: 1, height: 1 }],
  ["keep-settings", { kind: "dialog", frame: "none", width: 1, height: 1 }],
  ["keep-prs", { kind: "dialog", frame: "none", width: 1, height: 1 }],
  ["keep-confirm", { kind: "dialog", frame: "none", modal: true, width: 1, height: 1 }],
  ["keep-snooze", { kind: "popup", frame: "none", width: 264 }],
  ["keep-handoff", { kind: "popup", frame: "none", width: 288 }],
  ["keep-project-filter", { kind: "popup", frame: "none", width: 244 }],
  ["keep-context-menu", { kind: "popup", frame: "none", width: 244 }],
]) {
  assert.deepEqual(
    manifest.mods.find((m) => m.name === modName)?.manifest?.overlay,
    expected,
    `${modName} manifest matches expected overlay config`
  );
}
const setModEntry = manifest.mods.find((m) => m.name === "keep-settings");
assert.equal(setModEntry?.folderBrowser, true, "keep-settings enables folderBrowser for remote location picking");
assert.equal(
  manifest.mods.find((m) => m.name === "keep-new-project")?.folderBrowser,
  true,
  "keep-new-project enables folderBrowser"
);

const darkThemeJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "themes", "keep.json"), "utf8"));
assert.equal(darkThemeJson.colors?.chrome, "#0e1016", "Dark theme Monotone Step Bleed chrome #0e1016");
assert.equal(darkThemeJson.colors?.surface, "#08090b", "Dark theme keeps terminal surface #08090b");
assert.equal(darkThemeJson.colors?.popover, "#141821", "Dark theme Monotone Step Bleed popover #141821");
assert.equal(darkThemeJson.colors?.raised, "#1a202d", "Dark theme Monotone Step Bleed raised #1a202d");
assert.equal(lNodes.panel?.background, "chrome", "Right panel matches sidebar chrome background");

for (const iconName of [
  "harness-antigravity.png",
  "harness-omp.png",
  "harness-claude.svg",
  "harness-codex.svg",
  "omo-native.svg",
]) {
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, "src", "icons", iconName)),
    `Official harness icon src/icons/${iconName} must exist`
  );
}
const omoSvg = fs.readFileSync(path.join(REPO_ROOT, "src", "icons", "omo-native.svg"), "utf8");
assert.ok(
  omoSvg.includes("<svg") && omoSvg.includes('fill-rule="evenodd"') && omoSvg.length > 1500,
  "src/icons/omo-native.svg must be valid detailed vector SVG"
);
assert.equal(programsJson.programs?.antigravity?.icon, "mods/keep-sidebar/icons/harness-antigravity.png");
assert.equal(programsJson.programs?.claude?.icon, "mods/keep-sidebar/icons/harness-claude.svg");
assert.equal(programsJson.programs?.codex?.icon, "mods/keep-sidebar/icons/harness-codex.svg");
assert.equal(programsJson.programs?.omp?.icon, "mods/keep-sidebar/icons/harness-omp.png");
assert.equal(programsJson.programs?.omo?.tint, true);
assert.equal(
  programsJson.programs?.omo?.tile,
  undefined,
  "OmO program entry uses transparent vector SVG without tile box"
);
assert.equal(programsJson.programs?.omo?.icon, "mods/keep-sidebar/icons/omo-native.svg");
assert.ok(programsJson.programs?.omo?.match?.includes("oh-my-openagent"));

console.log(
  "PASS UI-Struct: manifest (24 mods, alert modal only on keep-confirm, frameless popups), layout (work-stage split, 0px pane radius, keep-pane, sub-tabs, file-stage/bottom, work-content/project-home), 5 harness assets"
);

// ---------------------------------------------------------------------------
// 2. Recording GPUI + Herdr Harness
// ---------------------------------------------------------------------------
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

class MockElement {
  constructor(tag, initProps = {}) {
    this._meta = {
      tag,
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
        if (prop === "then") return undefined;
        return (...args) => {
          const m = target._meta;
          if (prop === "id") {
            m.id = args[0];
          } else if (prop === "tooltip") {
            m.tooltip = args[0];
          } else if (prop === "child") {
            if (args[0] !== null && args[0] !== undefined && args[0] !== false) m.children.push(args[0]);
          } else if (prop === "children") {
            for (const c of args[0] || []) {
              if (c !== null && c !== undefined && c !== false) m.children.push(c);
            }
          } else if (prop === "content") {
            if (args[0] !== null && args[0] !== undefined && args[0] !== false) {
              m.props.content = args[0];
              m.children.push(args[0]);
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

let inRender = false;
let activeFocusedInput = null;

const mockInputCx = { notify() {}, stop_propagation() {} };

class MockInputState {
  constructor(opts = {}) {
    stats.inputCreated++;
    this._val = opts.value ?? "";
    this.placeholder = opts.placeholder ?? "";
    this._listeners = {};
    this._focused = false;
    this.released = false;
  }
  static new(opts) {
    if (inRender) throw new Error("InputState.new() cannot be called during render");
    return new MockInputState(opts);
  }
  value() {
    return this._val;
  }
  set_value(v) {
    this._val = String(v ?? "");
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

// herdr-app 0.1.17 decodes EditorState.new options strictly and has no live setters or blur().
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
  constructor(opts = {}) {
    if (MockEditorState.legacy) {
      for (const k of Object.keys(opts)) {
        if (!LEGACY_EDITOR_OPTIONS.has(k)) throw new Error(`EditorState.new: unknown field \`${k}\``);
      }
      this.set_soft_wrap = undefined;
      this.set_tab_size = undefined;
      this.blur = undefined;
    }
    stats.editorCreated++;
    this.opts = opts;
    this.released = false;
    this.calls = [];
    this.selections = [];
  }
  static new(opts) {
    if (inRender) throw new Error("EditorState.new() cannot be called during render");
    return new MockEditorState(opts);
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

let ovSeq = 0;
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
};

const resetLayout = ({ sideHidden = false, panelHidden = false, panelTab = "diff", bannerHidden = false } = {}) => {
  host.layout = {
    id: "root",
    traffic_lights: [12, 14],
    children: [
      { id: "sidebar", hidden: sideHidden, anim: sideHidden ? "closed" : "open" },
      { id: "banner", hidden: bannerHidden },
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
};
resetLayout();

const makeCx = () => {
  let stopped = false;
  const cx = {
    focus_handle() {
      if (inRender) throw new Error("cx.focus_handle() cannot be called during render");
      stats.focusCreated++;
      let released = false;
      return {
        focus() {},
        release() {
          if (!released) {
            released = true;
            stats.focusReleased++;
          }
        },
      };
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
        if (ms > 500) return;
        host.asyncTasks.push(
          new Promise((res) => {
            const t = setTimeout(() => {
              try {
                fn(cx);
              } catch {}
              res();
            }, 0);
            t.unref?.();
          })
        );
      },
    },
    sleep: (ms = 0) =>
      new Promise((res) => {
        const t = setTimeout(res, Math.max(0, Number(ms) || 0));
        t.unref?.();
      }),
    write_to_clipboard: (v) => host.clipboard.push(v),
    open_url: (u) => host.openedUrls.push(u),
    bind_keys: (list) => {
      if (Array.isArray(list)) host.boundKeys.push(...list);
    },
  };
  return cx;
};

const gpuiKitMock = {
  View: MockView,
  div: () => new MockElement("div"),
  svg: (p) => new MockElement("svg", { src: p }),
  image: (p) => new MockElement("image", { src: p }),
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
  Scrollbar: { vertical: (id) => new MockElement("Scrollbar", { id }) },
  Popup: {
    new: (id, trigger) => {
      const el = new MockElement("Popup", { id });
      if (trigger !== null && trigger !== undefined && trigger !== false) el._meta.children.push(trigger);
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
  knownAgents: async () => [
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
  exec: (cmd, args, opts) => host.execImpl(cmd, args, opts),
  hc: async () => ({ code: 0, stdout: "", stderr: "" }),
  readTextFile: (p, opts) => host.readTextFileImpl(p, opts),
  writeTextFile: (p, c, opts) => host.writeTextFileImpl(p, c, opts),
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
    // A watch that reports changes is spent, like the host's: it counts as released.
    const handle = {
      fire(paths) {
        if (!canceled) {
          canceled = true;
          stats.watchCanceled++;
          resFn?.(paths);
        }
      },
      // The host ends a wait with an error when the folder's watcher fails (e.g. Linux watch limits).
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
  props: () => host.props,
};

function loadModuleFile(filePath, extraImports = {}) {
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
    Date,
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
  vm.runInNewContext(src, sandbox, { filename: filePath });
  return sandbox.__exports;
}

function resolveJsRoot() {
  const distRoot = path.join(REPO_ROOT, "dist");
  if (fs.existsSync(path.join(distRoot, "src", "keep_core.js"))) return distRoot;
  if (fs.existsSync(path.join(REPO_ROOT, "src", "keep_core.js"))) return REPO_ROOT;
  throw new Error("Built JS modules not found; run 'bun run build' first.");
}
const JS_ROOT = resolveJsRoot();

const schemaMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_schema_version.js"));
const clientMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_client.js"), {
  "./keep_schema_version.js": schemaMod,
});
const i18nMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_i18n.js"));
const semanticsMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_session_semantics.js"));
const fileStageMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_file_stage.js"));
const uiSdkMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_sdk.js"));
const uiMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
  "./keep_i18n.js": i18nMod,
  "./keep_client.js": clientMod,
  "./keep_ui_sdk.js": uiSdkMod,
});
const core = loadModuleFile(path.join(JS_ROOT, "src", "keep_core.js"), {
  "./keep_i18n.js": i18nMod,
  "./keep_schema_version.js": schemaMod,
  "./keep_client.js": clientMod,
  "./keep_ui_sdk.js": uiSdkMod,
  "./keep_ui.js": uiMod,
  "./keep_file_stage.js": fileStageMod,
  "./keep_session_semantics.js": semanticsMod,
});
const browserMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_folder_browser.js"), { "./keep_core.js": core });
const linksMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_links.js"));
const modClasses = {};
for (const entry of manifest.mods) {
  const loaded = loadModuleFile(path.join(JS_ROOT, "mods", entry.name, "main.js"), {
    "./keep_core.js": core,
    "./keep_folder_browser.js": browserMod,
    "./keep_links.js": linksMod,
    "./keep_file_stage.js": fileStageMod,
    "./keep_i18n.js": i18nMod,
    "./keep_schema_version.js": schemaMod,
    "./keep_client.js": clientMod,
    "./keep_ui_sdk.js": uiSdkMod,
    "./keep_ui.js": uiMod,
    "./keep_session_semantics.js": semanticsMod,
  });
  assert.equal(typeof loaded.default, "function", `${entry.name} must export default View class`);
  modClasses[entry.name] = loaded.default;
}

// ---------------------------------------------------------------------------
// Tree inspection & interaction helpers
// ---------------------------------------------------------------------------
function walkTree(node, fn, parent = null) {
  if (!node || typeof node !== "object") return;
  fn(node, parent);
  const children = node._meta?.children || [];
  for (const ch of children) {
    walkTree(ch, fn, node);
  }
}

function collectIds(tree) {
  const out = [];
  walkTree(tree, (n) => {
    if (n._meta?.id) out.push(n._meta.id);
  });
  return out;
}

function findById(tree, id) {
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
  visit(tree, []);
  return { node: found, path: foundPath };
}

function collectTooltips(tree) {
  const map = new Map();
  walkTree(tree, (n) => {
    if (n._meta?.id && n._meta?.tooltip) map.set(n._meta.id, n._meta.tooltip);
  });
  return map;
}

function collectText(node, acc = []) {
  if (node == null || node === false) return acc;
  if (typeof node === "string" || typeof node === "number") {
    acc.push(String(node));
    return acc;
  }
  for (const ch of node._meta?.children || []) collectText(ch, acc);
  return acc;
}

function clickElement(tree, id, opts = {}) {
  const { node, path: elPath } = findById(tree, id);
  assert.ok(node, `Expected element id "${id}" in rendered tree`);
  const cx = makeCx();
  const ev = {
    bounds: opts.bounds || { x: 400, y: 12, width: 28, height: 28 },
    position: opts.position || { x: 414, y: 26 },
    click_count: opts.clickCount || 1,
  };
  // Dispatch mouse down inner -> outer until stop_propagation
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

function hoverElement(tree, id, hov = true) {
  const { node } = findById(tree, id);
  assert.ok(node, `Expected hover element "${id}"`);
  assert.equal(typeof node._meta?.handlers?.hover, "function", `Expected on_hover on "${id}"`);
  node._meta.handlers.hover(hov, makeCx());
}

function pressKey(tree, id, key, modifiers = {}) {
  const target = id != null ? findById(tree, id).node || tree : tree;
  const cx = makeCx();
  target._meta?.handlers?.keydown?.({ key, modifiers }, cx);
  return cx;
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    const pending = host.asyncTasks.splice(0, host.asyncTasks.length);
    await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 15))]);
    await new Promise((r) => setTimeout(r, 2));
    if (host.asyncTasks.length === 0) break;
  }
}

function mkSessionView(overrides = {}) {
  const now = overrides.now ?? Date.now();
  const id = overrides.id ?? "tb1";
  const shelf =
    overrides.shelf ??
    (overrides.archivedAt != null
      ? "archived"
      : overrides.settled
        ? "settled"
        : overrides.snoozedUntil > now
          ? "snoozed"
          : overrides.pinnedAt != null
            ? "pinned"
            : "active");
  const residency = overrides.residency ?? (overrides.unloaded ? "unloaded" : "live");
  const ownActivity = overrides.ownActivity ?? overrides.lastStatus ?? "idle";
  const effectiveActivity = overrides.effectiveActivity ?? ownActivity;
  const isWorkingEffective = overrides.isWorkingEffective ?? effectiveActivity === "working";
  const attentionKind =
    overrides.attentionKind !== undefined
      ? overrides.attentionKind
      : ["pending_approval", "awaiting_input", "failed", "plan_ready"].includes(effectiveActivity)
        ? effectiveActivity
        : overrides.wake != null && shelf === "active" && !isWorkingEffective
          ? "woke"
          : null;
  const primaryAttention =
    overrides.primaryAttention !== undefined
      ? overrides.primaryAttention
      : attentionKind
        ? {
            kind: attentionKind,
            source: attentionKind === "woke" ? "system" : "self",
            urgencyRank:
              attentionKind === "pending_approval"
                ? 6
                : attentionKind === "awaiting_input"
                  ? 5
                  : attentionKind === "failed"
                    ? 4
                    : attentionKind === "woke"
                      ? 3
                      : 2,
            elevatesInActive: true,
            childAddress: null,
            sinceMs: overrides.sinceMs ?? null,
          }
        : null;
  return {
    id,
    spaceId: overrides.spaceId ?? "sp1",
    machine: overrides.machine ?? null,
    revision: overrides.revision ?? 1,
    liveEpoch: overrides.liveEpoch ?? 1,
    title: overrides.title ?? "",
    titleSource: overrides.titleSource ?? "auto",
    jsonlTitle: overrides.jsonlTitle ?? "",
    shelf,
    residency,
    pinnedAt: overrides.pinnedAt ?? null,
    settledAt: overrides.settledAt ?? null,
    settledReason: overrides.settledReason ?? null,
    settledWhileWorking: overrides.settledWhileWorking ?? false,
    snoozedAt: overrides.snoozedAt ?? null,
    snoozedUntil: overrides.snoozedUntil ?? null,
    archivedAt: overrides.archivedAt ?? null,
    unloadedAt: overrides.unloadedAt ?? null,
    snapshot: overrides.snapshot ?? null,
    ownActivity,
    effectiveActivity,
    isWorkingEffective,
    hasBusyPane:
      overrides.hasBusyPane ??
      (isWorkingEffective || effectiveActivity === "pending_approval" || effectiveActivity === "awaiting_input"),
    statusKind: overrides.statusKind ?? null,
    statusMsg: overrides.statusMsg ?? null,
    statusProgress: overrides.statusProgress ?? null,
    workingSince: overrides.workingSince ?? null,
    workingLeftAt: overrides.workingLeftAt ?? null,
    awaitingChildrenSince: overrides.awaitingChildrenSince ?? null,
    wake: overrides.wake ?? null,
    unread: overrides.unread ?? false,
    seenTurn: overrides.seenTurn ?? 0,
    lastTurn: overrides.lastTurn ?? 0,
    turnStarts: overrides.turnStarts ?? 0,
    primaryAttention,
    lastKnownAgent: overrides.lastKnownAgent ?? null,
    liveAgent: overrides.liveAgent ?? null,
    transcriptId: overrides.transcriptId ?? overrides.snapshot?.transcriptId ?? null,
    transcriptFile: overrides.transcriptFile ?? overrides.snapshot?.transcriptFile ?? null,
    handoffLineage: overrides.handoffLineage ?? null,
    handoffBanner: overrides.handoffBanner ?? null,
    agentStartedAtMs: overrides.agentStartedAtMs ?? null,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    lastActivityAt: overrides.lastActivityAt ?? now,
    children: overrides.children ?? {
      total: 0,
      working: 0,
      attention: 0,
      failed: 0,
      done: 0,
      idle: 0,
      hasActive: false,
      hasCrossProject: false,
      items: [],
    },
    recentFailedChildren: overrides.recentFailedChildren ?? [],
    detachedFromTab: overrides.detachedFromTab ?? null,
    detachedTerminal: overrides.detachedTerminal ?? null,
    guards: overrides.guards ?? {
      canArchive: true,
      canAutoUnload: true,
      canAutoSettle: true,
      settleNeedsCascadeConfirm: false,
      activeChildCount: 0,
    },
    trackedPrs: overrides.trackedPrs ?? null,
    ...(overrides.fromSnap !== undefined ? { fromSnap: overrides.fromSnap } : {}),
    ...(overrides.resuming !== undefined ? { resuming: overrides.resuming } : {}),
    ...(overrides.unloading !== undefined ? { unloading: overrides.unloading } : {}),
    ...(overrides.checkingResult !== undefined ? { checkingResult: overrides.checkingResult } : {}),
  };
}

function patchSessionView(base, patch = {}) {
  const next = { ...(base || {}) };
  delete next.primaryAttention;
  delete next.isWorkingEffective;
  Object.assign(next, patch);
  if ("ownActivity" in patch && !("effectiveActivity" in patch)) next.effectiveActivity = patch.ownActivity;
  if (!("shelf" in patch)) {
    const s = next.shelf;
    if (s === "snoozed" && !(next.snoozedUntil > Date.now())) delete next.shelf;
  }
  return mkSessionView(next);
}

// Seed realistic fixture workspace state
function seedWorkspace() {
  host.shared.clear();
  host.runs.length = 0;
  host.overlays.length = 0;
  host.closedOverlays.length = 0;
  host.props = {};
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
  resetLayout({ sideHidden: false, panelHidden: false, panelTab: "diff", bannerHidden: false });

  host.spaces = [
    {
      id: "sp1",
      name: "alpha",
      folder: "/tmp/alpha",
      machine: null,
      active: true,
      tabs: [
        { id: "tb1", index: 1, name: "Active Thread", named: true, active: true, settled: false },
        { id: "tb2", index: 2, name: "Working Thread", named: true, active: false, settled: false },
        { id: "tb3", index: 3, name: "Settled Thread", named: true, active: false, settled: true },
        { id: "tb4", index: 4, name: "Snoozed Thread", named: true, active: false, settled: false },
      ],
    },
  ];
  host.panes = [
    { pane: "p1", tab: "tb1", terminal: "term1", status: "idle", cwd: "/tmp/alpha", program: "claude" },
    { pane: "p2", tab: "tb2", terminal: "term2", status: "working", cwd: "/tmp/alpha", program: "omo" },
    { pane: "p3", tab: "tb3", mod: "keep-dormant", cwd: "/tmp/alpha" },
    { pane: "p4", tab: "tb4", terminal: "term4", status: "idle", cwd: "/tmp/alpha", program: "codex" },
  ];
  host.terminals = [
    { address: "term1", status: "idle", turn: 2, labels: { "keep.session_id": "sid-abc" } },
    { address: "term2", status: "working", turn: 3 },
    { address: "term4", status: "idle", turn: 1 },
  ];
  host.agents = [
    { address: "term1", status: "idle" },
    { address: "term2", status: "working" },
    { address: "term4", status: "idle" },
  ];
  host.focused = { space: "sp1", tab: "tb1", pane: "p1" };

  core.mutateState((d) => {
    const now = Date.now();
    d.projects = {
      "local::/tmp/alpha": {
        key: "local::/tmp/alpha",
        name: "alpha",
        folder: "/tmp/alpha",
        machine: null,
        createdAt: now - 10000,
        updatedAt: now,
      },
      "local::/tmp/idle-proj": {
        key: "local::/tmp/idle-proj",
        name: "idle-proj",
        folder: "/tmp/idle-proj",
        machine: null,
        createdAt: now - 20000,
        updatedAt: now - 5000,
      },
    };
    d.gitCache = {
      "local::/tmp/alpha": {
        checkedAt: now,
        isGit: true,
        root: "/tmp/alpha",
        commonDir: "/tmp/alpha/.git",
        branch: "feat/ui",
        isWorktree: true,
        dirty: true,
        aheadCount: 1,
      },
    };
    d.prCache = {
      "local::/tmp/alpha:feat/ui": {
        checkedAt: now,
        number: 42,
        title: "Scale UI",
        url: "https://github.com/org/repo/pull/42",
        state: "OPEN",
        additions: 10,
        deletions: 2,
      },
    };
    d.sessions = {
      tb1: mkSessionView({
        now,
        id: "tb1",
        spaceId: "sp1",
        title: "Active Thread",
        ownActivity: "idle",
        lastActivityAt: now,
        createdAt: now - 5000,
        updatedAt: now,
        trackedPrs: [
          {
            repo: "github.com/org/repo",
            branch: "feat/ui",
            number: 42,
            state: "OPEN",
            url: "https://github.com/org/repo/pull/42",
            title: "Scale UI",
            additions: 10,
            deletions: 2,
          },
        ],
      }),
      tb2: mkSessionView({
        now,
        id: "tb2",
        spaceId: "sp1",
        title: "Working Thread",
        ownActivity: "working",
        workingSince: now - 2000,
        lastActivityAt: now,
        createdAt: now - 4000,
        updatedAt: now,
      }),
      tb3: mkSessionView({
        now,
        id: "tb3",
        spaceId: "sp1",
        title: "Settled Thread",
        shelf: "settled",
        settledAt: now - 60000,
        residency: "unloaded",
        unloadedAt: now - 30000,
        lastActivityAt: now - 60000,
        transcriptId: "sid-old",
        snapshot: {
          agent: "claude",
          title: "Settled Thread",
          cwd: "/tmp/alpha",
          branch: "old",
          transcriptId: "sid-old",
          previewLines: ["done"],
        },
      }),
      tb4: mkSessionView({
        now,
        id: "tb4",
        spaceId: "sp1",
        title: "Snoozed Thread",
        shelf: "snoozed",
        snoozedUntil: now + 3600000,
        snoozedAt: now - 1000,
        lastActivityAt: now - 1000,
      }),
    };
    d.ui.toast = {
      id: "t1",
      message: "Settled 1 thread",
      undoAction: { type: "unsettle", tabId: "tb3" },
      createdAt: now,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. Instantiate, Render & Click Every Interactive Element Across All 18 Mods
// ---------------------------------------------------------------------------
const activeViews = [];
function mountView(name, propsObj = {}) {
  host.props = { overlay: `self-${name}`, ...propsObj };
  const cx = makeCx();
  const Cls = modClasses[name];
  const view = new Cls();
  if (typeof view.render === "function") {
    const origRender = view.render.bind(view);
    view.render = (...args) => {
      const prevInRender = inRender;
      inRender = true;
      try {
        return origRender(...args);
      } finally {
        inRender = prevInRender;
      }
    };
  }
  view.init?.(host.props, cx);
  activeViews.push({ view, props: host.props });
  return { view, cx, props: host.props };
}

seedWorkspace();

// Helper to test popup toggle in BOTH event orders
function assertPopupToggleBothOrders(renderTreeFn, triggerId, expectedMod) {
  // Order A: open -> on_mouse_down fires BEFORE dismiss -> click closes & does not reopen
  const preOverlays = host.overlays.length;
  clickElement(renderTreeFn(), triggerId);
  assert.equal(host.overlays.length, preOverlays + 1, `${triggerId}: first click opens ${expectedMod}`);
  assert.equal(host.overlays.at(-1).spec.mod, expectedMod);
  assert.equal(host.overlays.at(-1).spec.modal, undefined, `${expectedMod} is a popup, not modal`);
  const openedId1 = host.overlays.at(-1).id;

  // Click same trigger again while popup open
  clickElement(renderTreeFn(), triggerId);
  assert.ok(host.closedOverlays.includes(openedId1), `${triggerId}: second click closes popup`);
  assert.equal(host.overlays.length, preOverlays + 1, `${triggerId}: second click must NOT reopen popup (order A)`);

  // Order B: open -> host dismisses on backdrop click -> immediately delivers click to trigger (<280ms)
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

  // Reset cooldown via closePopupAction so subsequent actions work
  core.markPopupClosed(triggerId, openedId2, "action");
}

// --- (1) keep-panel-head: no #ph-active-bar green flash + tab switching + close + hidden fast path ---
{
  const { view, cx } = mountView("keep-panel-head");
  const tree = view.render(cx);
  const ids = collectIds(tree);
  assert.ok(!ids.includes("ph-active-bar"), "keep-panel-head must NOT render #ph-active-bar");
  for (const tid of ["ph-tab-diff", "ph-tab-files", "ph-tab-details"]) clickElement(tree, tid);
  clickElement(tree, "ph-close");
  await flushAsync();
  assert.ok(host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "panel"));

  resetLayout({ panelHidden: true });
  assert.deepEqual(collectIds(view.render(cx)), [], "keep-panel-head hidden fast-path returns empty div");
  resetLayout({ panelHidden: false });
}

// --- (2) keep-side-head: toggle sidebar (with shortcut tooltip), prev/next thread, hidden fast path ---
{
  const { view, cx } = mountView("keep-side-head");
  const tree = view.render(cx);
  const tips = collectTooltips(tree);
  assert.ok(tips.get("side-toggle-btn")?.includes("⌘B"), "side-head uses buildShortcutMap() shortcut");
  let hasJustifyStart = false;
  walkTree(tree, (n) => {
    if ("justify_start" in (n._meta?.props || {})) hasJustifyStart = true;
  });
  assert.ok(hasJustifyStart, "keep-side-head left-aligns toggle button for 0.0px lock");
  const navOrder = collectIds(tree).filter((id) => ["side-toggle-btn", "side-nav-back", "side-nav-fwd"].includes(id));
  assert.deepEqual(
    navOrder,
    ["side-toggle-btn", "side-nav-back", "side-nav-fwd"],
    "keep-side-head places toggle at left edge before back/fwd"
  );
  const animNode = findById(tree, "side-head-anim").node;
  assert.ok(
    !collectIds(animNode).includes("side-toggle-btn"),
    "side-toggle-btn stays outside side-head-anim slide container"
  );
  clickElement(tree, "side-nav-back");
  clickElement(tree, "side-nav-fwd");
  clickElement(tree, "side-toggle-btn");
  assert.ok(host.runs.some((r) => r.cmd === "tab.prev"));
  assert.ok(host.runs.some((r) => r.cmd === "tab.next"));

  resetLayout({ sideHidden: true });
  assert.deepEqual(collectIds(view.render(cx)), [], "keep-side-head hidden fast-path returns empty div");
  resetLayout({ sideHidden: false });
}

// --- (3) keep-header: all buttons, window controls, breadcrumb (regular dialog), popup toggles BOTH orders ---
{
  const { view, cx } = mountView("keep-header");
  const getTree = () => view.render(cx);
  const tree = getTree();
  const tips = collectTooltips(tree);
  assert.ok(tips.get("hdr-pin")?.includes("⌥⌘P"));
  assert.ok(tips.get("hdr-snooze")?.includes("⌥⌘Z"));
  assert.ok(tips.get("hdr-settle")?.includes("⇧⌘S"));
  assert.ok(tips.get("hdr-panel-toggle")?.includes("⇧⌘B"));

  // Popup toggles on header buttons: hdr-more, hdr-snooze
  assertPopupToggleBothOrders(getTree, "hdr-more", "keep-context-menu");
  assertPopupToggleBothOrders(getTree, "hdr-snooze", "keep-snooze");

  // Double-click title opens inline rename InputState & commits title into keep.state
  clickElement(getTree(), "hdr-thread-title-btn", { clickCount: 2 });
  const renIds = collectIds(getTree());
  assert.ok(
    renIds.includes("hdr-rename-ok") && renIds.includes("hdr-rename-cancel"),
    "Double-clicking hdr-thread-title-btn opens inline rename controls"
  );
  assert.ok(view._renameInput, "Double-clicking hdr-thread-title-btn creates _renameInput");
  view._renameInput.set_value("Renamed Active Thread");
  view._renameInput.emit("submit", {}, cx);
  assert.equal(
    core.getState().sessions.tb1?.title,
    "Renamed Active Thread",
    "Submitting inline rename updates thread title"
  );
  assert.equal(core.getState().sessions.tb1?.titleSource, "manual");
  assert.equal(view._renameInput, null, "Submitting inline rename releases InputState immediately");

  // Non-scratch breadcrumb opens Project Home view (instead of keep-new-thread dialog)
  const preOv = host.overlays.length;
  clickElement(getTree(), "hdr-project-crumb");
  assert.equal(
    host.overlays.length,
    preOv,
    "hdr-project-crumb opens Project Home without spawning modal/dialog overlay"
  );
  assert.equal(core.isProjectHomeOpen(), true, "hdr-project-crumb opens Project Home");
  assert.ok(
    host.runs.some(
      (r) => r.cmd === "layout.select" && r.args?.stack === "work-content" && r.args?.child === "project-home"
    ),
    "openProjectHome selects project-home inside work-content"
  );
  core.closeProjectHome();
  assert.equal(core.isProjectHomeOpen(), false, "closeProjectHome restores active-tab");

  core.updateSettings({ uxGroupAttention: true });
  clickElement(getTree(), "hdr-primary-act");

  // Responsive headerBucket via keep-header-root.on_size_change (xs < 540, sm < 680, md)
  const hdrRoot = findById(getTree(), "keep-header-root").node;
  assert.equal(typeof hdrRoot?._meta?.handlers?.size_change, "function", "keep-header-root wires on_size_change");
  hdrRoot._meta.handlers.size_change({ width: 500, height: 42 }, cx);
  assert.equal(view.headerBucket, "xs", "width < 540 sets headerBucket='xs'");
  const xsIds = collectIds(getTree());
  assert.ok(!xsIds.includes("hdr-primary-act"), "xs width hides hdr-primary-act");
  assert.ok(xsIds.includes("hdr-settle"), "xs width falls back to hdr-settle icon");
  hdrRoot._meta.handlers.size_change({ width: 800, height: 42 }, cx);
  assert.equal(view.headerBucket, "md", "width >= 680 restores headerBucket='md'");
  core.updateSettings({ uxGroupAttention: false });

  for (const id of [
    "hdr-pin",
    "hdr-settle",
    "hdr-split-term",
    "hdr-panel-toggle",
    "hdr-pr-0",
    "hdr-win-min",
    "hdr-win-max",
    "hdr-win-close",
  ]) {
    clickElement(getTree(), id);
  }
  assert.ok(host.openedUrls.includes("https://github.com/org/repo/pull/42"), "hdr-pr-0 opens the tracked PR");
  resetLayout({ sideHidden: true });
  clickElement(getTree(), "hdr-show-sidebar");
  resetLayout({ sideHidden: false });
  // Restore tb1 back to active shelf after exercising hdr-pin / hdr-settle
  core.unpinThread("tb1", true);
  core.unsettleThread("tb1");
}

// --- (4) keep-sidebar: search filter + escape + submit, filter popup toggle, add proj/thread (non-modal), hover row, collapsible sections ---
{
  const { view, cx } = mountView("keep-sidebar");
  const getTree = () => view.render(cx);

  // Check shortcut tooltips built via buildShortcutMap()
  const tips = collectTooltips(getTree());
  assert.ok(tips.get("sb-add-proj")?.includes("⇧⌘O"));
  assert.ok(tips.get("sb-new-thread")?.includes("⇧⌘N"));
  assert.ok(tips.get("sb-footer-settings")?.includes("⇧⌘,"));

  // Popup toggle on sb-filter-proj
  assertPopupToggleBothOrders(getTree, "sb-filter-proj", "keep-project-filter");

  // Hover tb1 -> reveals all 3 rail actions: ra-pin-tb1, ra-snz-tb1 & ra-stl-tb1
  hoverElement(getTree(), "th-item-tb1", true);
  assert.ok(collectIds(getTree()).includes("ra-pin-tb1"), "Hover rail includes Pin button (preview parity)");
  clickElement(getTree(), "ra-pin-tb1");
  core.unpinThread("tb1", true);
  assertPopupToggleBothOrders(getTree, "ra-snz-tb1", "keep-snooze");
  clickElement(getTree(), "ra-stl-tb1");
  // Restore tb1 unsettled
  core.unsettleThread("tb1");

  // Canonical P4 × Herdr Keep Inbox: Headerless Pinned & Active, NO pinned-divider, bottom docked shelves, clean P4 row visuals
  assert.equal(
    core.getSettings().uxHighlightNeedsYou,
    false,
    "Clean P4 preview default disables full-row attention tints"
  );
  const initIds = collectIds(getTree());
  assert.ok(!initIds.includes("sec-hdr-pinned"), "Inbox mode has headerless Pinned (no sec-hdr-pinned)");
  assert.ok(!initIds.includes("sec-hdr-active"), "Inbox mode has headerless Active (no sec-hdr-active)");
  assert.ok(!initIds.includes("sec-hdr-projects"), "Inbox mode must NOT invent sec-hdr-projects");
  assert.ok(!initIds.includes("pinned-divider"), "P4 Inbox removes 7px pinned-divider gap");
  assert.ok(initIds.includes("sb-bottom-shelves"), "Bottom shelves dock in sb-bottom-shelves container");
  assert.ok(initIds.includes("sb-footer-mode"), "ZU footer includes Inbox / By Project mode chip");
  assert.ok(
    initIds.includes("sec-hdr-working") && initIds.includes("sec-hdr-snoozed") && initIds.includes("sec-hdr-settled")
  );

  // uxGroupAttention must NEVER hoist settled/snoozed threads out of their bottom shelves even when completed/unread
  const prevSettledMeta = { ...core.getState().sessions.tb3 };
  const prevSnoozedMeta = { ...core.getState().sessions.tb4 };
  const prevTab3Status = host.spaces[0].tabs[2].status;
  const prevTerm4Status = host.terminals[2].status;
  const prevPane4Status = host.panes[3].status;
  const prevAg4Status = host.agents[2].status;
  try {
    core.updateSettings({ uxGroupAttention: true });
    host.spaces[0].tabs[2].status = "done";
    host.terminals[2].status = "done";
    host.panes[3].status = "done";
    host.agents[2].status = "done";
    core.mutateState((d) => {
      if (d.sessions.tb3) {
        d.sessions.tb3.unread = true;
        d.sessions.tb3.ownActivity = "completed";
        d.sessions.tb3.effectiveActivity = "completed";
      }
      if (d.sessions.tb4) {
        d.sessions.tb4.unread = true;
        d.sessions.tb4.ownActivity = "completed";
        d.sessions.tb4.effectiveActivity = "completed";
      }
    });
    const attnIds = collectIds(getTree());
    assert.ok(
      !attnIds.includes("th-item-tb3"),
      "uxGroupAttention keeps settled completed/unread thread off top Attention section"
    );
    assert.ok(
      !attnIds.includes("th-item-tb4"),
      "uxGroupAttention keeps actively snoozed completed/unread thread off top Attention section"
    );
    assert.ok(
      !attnIds.includes("sb-hdr-attn"),
      "Attention shelf omits settled/snoozed threads so empty header is hidden"
    );
  } finally {
    core.updateSettings({ uxGroupAttention: false });
    host.spaces[0].tabs[2].status = prevTab3Status;
    host.terminals[2].status = prevTerm4Status;
    host.panes[3].status = prevPane4Status;
    host.agents[2].status = prevAg4Status;
    core.mutateState((d) => {
      d.sessions.tb3 = prevSettledMeta;
      d.sessions.tb4 = prevSnoozedMeta;
    });
  }

  // Working shelf starts expanded by default while Snoozed & Settled start collapsed
  assert.ok(initIds.includes("th-item-tb2"), "Working shelf starts expanded by default");
  assert.ok(!initIds.includes("th-item-tb3"), "Settled shelf starts collapsed by default");
  assert.ok(!initIds.includes("th-item-tb4"), "Snoozed shelf starts collapsed by default");
  clickElement(getTree(), "sec-hdr-working");
  assert.ok(!collectIds(getTree()).includes("th-item-tb2"), "Clicking sec-hdr-working collapses Working shelf");
  clickElement(getTree(), "sec-hdr-working");
  assert.ok(collectIds(getTree()).includes("th-item-tb2"), "Re-clicking sec-hdr-working expands Working shelf");

  // Automatic 3-line (84px for branch/PR/scratch+machine) vs 2-line (62px for bare non-git row) at 13px UI scale
  assert.equal(findById(getTree(), "th-item-tb1").node._meta.props.h, 84, "Git/PR thread uses 84px 3-line card");
  const prevSpaces = [...host.spaces];
  const prevPanes = [...host.panes];
  const prevTerms = [...host.terminals];
  host.spaces.push({
    id: "sp-plain",
    name: "plain-notes",
    folder: "/tmp/plain-notes",
    machine: null,
    active: false,
    tabs: [{ id: "tb-2l", index: 1, name: "Bare Non-Git Thread", named: true, active: false, settled: false }],
  });
  host.panes.push({
    pane: "p-2l",
    tab: "tb-2l",
    terminal: "term-2l",
    status: "idle",
    cwd: "/tmp/plain-notes",
    program: "claude",
  });
  host.terminals.push({ address: "term-2l", status: "idle", turn: 1 });
  assert.equal(
    findById(getTree(), "th-item-tb-2l").node._meta.props.h,
    62,
    "Bare non-git/non-scratch thread auto-switches to 62px 2-line card"
  );
  host.spaces = prevSpaces;
  host.panes = prevPanes;
  host.terminals = prevTerms;

  // Grouping mode toggle via footer chip (Inbox <-> By Project) -> pg-hdr-* & pg-new-* & pg-rm-*
  const alphaKey = core.getAllProjects().find((p) => p.name === "alpha").key;
  clickElement(getTree(), "sb-footer-mode");
  assert.equal(core.getSettings().boringSidebarEnabled, true, "sb-footer-mode switches to By Project mode");
  const prePgOv = host.overlays.length;
  clickElement(getTree(), `pg-new-${alphaKey}`);
  assert.equal(host.overlays.length, prePgOv + 1, "pg-new opens keep-new-thread non-modal dialog");
  assert.equal(host.overlays.at(-1).spec.mod, "keep-new-thread");
  assert.equal(host.overlays.at(-1).spec.modal, undefined, "pg-new keep-new-thread must be non-modal");
  clickElement(getTree(), `pg-menu-${alphaKey}`);
  assert.equal(host.overlays.at(-1).spec.mod, "keep-context-menu");
  assert.equal(host.overlays.at(-1).spec.props?.mode, "project", "pg-menu opens project context menu");
  clickElement(getTree(), `pg-chevron-${alphaKey}`); // collapse group without opening Project Home
  assert.equal(core.isProjectCollapsedLocal(alphaKey), true, "pg-chevron collapses project group");
  clickElement(getTree(), `pg-chevron-${alphaKey}`);
  assert.equal(core.isProjectCollapsedLocal(alphaKey), false, "pg-chevron expands project group");
  clickElement(getTree(), `pg-hdr-${alphaKey}`); // project header opens Project Home
  assert.equal(core.isProjectHomeOpen(), true, "pg-hdr opens Project Home in By Project mode");
  core.closeProjectHome();
  clickElement(getTree(), "sb-footer-mode");
  assert.equal(core.getSettings().boringSidebarEnabled, false, "sb-footer-mode toggles back to Inbox");

  // Search typing + Escape chain: (1) closes open popup if any -> (2) clears search -> (3) focuses terminal pane
  view.search.set_value("Active");
  view.search.emit("change", {}, cx);
  let sTree = getTree();
  assert.ok(collectIds(sTree).includes("sb-search-clear"));
  view.search.emit("submit", {}, cx);
  assert.ok(host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "tb1"));
  pressKey(sTree, "sb-search-wrap", "escape"); // closes open pg-menu popup first
  assert.equal(
    Boolean(host.shared.get("keep.activePopup")?.open),
    false,
    "First Escape dismisses open popup before clearing search"
  );
  pressKey(getTree(), "sb-search-wrap", "escape");
  assert.equal(view.searchQuery, "", "Escape clears sidebar search");
  host.runs.length = 0;
  pressKey(getTree(), "sb-search-wrap", "escape");
  assert.ok(
    host.runs.some((r) => r.cmd === "pane.focus" && r.args?.pane === "p1"),
    "Escape in empty sidebar focuses active terminal pane"
  );

  // Project filter uses compact filter icon badge only (NO sb-filter-strip bar) & footer buttons + dialog assertions
  core.setUi({ projectFilter: alphaKey });
  sTree = getTree();
  assert.ok(!collectIds(sTree).includes("sb-filter-strip"), "Must NOT render sb-filter-strip bar");
  core.setUi({ projectFilter: null });
  const preNtOv = host.overlays.length;
  clickElement(getTree(), "sb-new-thread");
  assert.equal(host.overlays.length, preNtOv + 1, "sb-new-thread opens centered keep-new-thread dialog");
  assert.equal(host.overlays.at(-1).spec.mod, "keep-new-thread");
  assert.equal(host.overlays.at(-1).spec.modal, undefined, "sb-new-thread opens non-modal dialog");
  core.showToast("Settled toast", { type: "restore_thread_meta", tabId: "tb1", prev: { settled: false } });
  clickElement(getTree(), "sb-toast-undo");
  core.showToast("Simple toast");
  for (const id of [
    "sb-add-proj",
    "sb-toast-x",
    "sb-footer-settings",
    "sb-footer-machines",
    "sb-footer-prs",
    "sb-footer-keys",
  ]) {
    clickElement(getTree(), id);
  }
  const dlgOverlays = host.overlays.filter((o) =>
    ["keep-new-thread", "keep-new-project", "keep-settings", "keep-prs"].includes(o.spec.mod)
  );
  assert.ok(
    dlgOverlays.length >= 4 && dlgOverlays.every((o) => o.spec.modal !== true),
    "Regular dialogs never set modal: true"
  );

  // Responsive uncapped bottom-shelf height & independent per-shelf scroll without shrinking top area
  const sbRoot = findById(getTree(), "keep-sidebar-root").node;
  assert.equal(typeof sbRoot?._meta?.handlers?.size_change, "function", "keep-sidebar-root wires on_size_change");
  sbRoot._meta.handlers.size_change({ width: 230, height: 600 }, cx);
  assert.equal(view.viewH, 600, "keep-sidebar records viewH from size_change");
  const defBotTree = getTree();
  const defBot = findById(defBotTree, "sb-bottom-shelves").node;
  const defWorkBody = findById(defBotTree, "sb-shelf-body-working").node;
  const defSnzBody = findById(defBotTree, "sb-shelf-body-snoozed").node;
  const defSetBody = findById(defBotTree, "sb-shelf-body-settled").node;
  assert.equal(defBot?._meta?.props?.h, undefined, "sb-bottom-shelves auto-sizes for 1:1 lockstep motion");
  assert.equal(defWorkBody?._meta?.props?.h, 84, "sb-shelf-body-working hugs exact 84px height");
  assert.equal(defSnzBody?._meta?.props?.h, 0, "Collapsed sb-shelf-body-snoozed stays mounted at h=0");
  assert.equal(defSetBody?._meta?.props?.h, 0, "Collapsed sb-shelf-body-settled stays mounted at h=0");
  assert.equal(
    "overflow_y_scrollbar" in (defWorkBody?._meta?.props || {}),
    false,
    "Fitting sb-shelf-body-working omits overflow_y_scrollbar"
  );
  clickElement(getTree(), "sec-hdr-working");
  const snugTree = getTree();
  const snugWorkBody = findById(snugTree, "sb-shelf-body-working").node;
  const snugWorkContent = findById(snugTree, "sb-shelf-content-working").node;
  assert.equal(snugWorkBody?._meta?.props?.h, 0, "Collapsed shelf keeps sb-shelf-body-working mounted at h=0");
  assert.equal(snugWorkContent?._meta?.props?.opacity, 0, "Collapsed shelf fades content to opacity 0");

  // Uncapped (>280px) expansion + water-filling + per-shelf independent scrollbars + top area never shrinks
  const prevSpWork = [...host.spaces[0].tabs];
  const prevPnWork = [...host.panes];
  const prevTmWork = [...host.terminals];
  const prevAgWork = [...host.agents];
  const addedThreadIds = [];
  try {
    const now = Date.now();
    // Add 5 more Working threads (6 total -> 504px)
    for (let i = 2; i <= 6; i++) {
      const tid = `tb-work-${i}`;
      const pid = `p-work-${i}`;
      const termId = `term-work-${i}`;
      addedThreadIds.push(tid);
      host.spaces[0].tabs.push({
        id: tid,
        index: 10 + i,
        name: `Working Thread ${i}`,
        named: true,
        active: false,
        settled: false,
      });
      host.panes.push({
        pane: pid,
        tab: tid,
        terminal: termId,
        status: "working",
        cwd: "/tmp/alpha",
        program: "claude",
      });
      host.terminals.push({ address: termId, status: "working", turn: 1 });
      host.agents.push({ address: termId, status: "working" });
      core.mutateState((d) => {
        d.sessions[tid] = mkSessionView({
          now,
          id: tid,
          spaceId: "sp1",
          title: `Working Thread ${i}`,
          ownActivity: "working",
          workingSince: now - i * 1000,
          lastActivityAt: now,
          createdAt: now - 2000,
          updatedAt: now,
        });
      });
    }
    // Add 11 more Settled threads (12 total -> 10 shown * 38 + 34 showMore = 414px)
    for (let i = 2; i <= 12; i++) {
      const tid = `tb-set-${i}`;
      const pid = `p-set-${i}`;
      addedThreadIds.push(tid);
      host.spaces[0].tabs.push({
        id: tid,
        index: 30 + i,
        name: `Settled Thread ${i}`,
        named: true,
        active: false,
        settled: true,
      });
      host.panes.push({ pane: pid, tab: tid, mod: "keep-dormant", cwd: "/tmp/alpha" });
      core.mutateState((d) => {
        d.sessions[tid] = mkSessionView({
          now,
          id: tid,
          spaceId: "sp1",
          title: `Settled Thread ${i}`,
          shelf: "settled",
          settledAt: now - i * 1000,
          residency: "unloaded",
          unloadedAt: now - i * 500,
          lastActivityAt: now - i * 1000,
          snapshot: { agent: "claude", title: `Settled Thread ${i}`, cwd: "/tmp/alpha" },
        });
      });
    }

    sbRoot._meta.handlers.size_change({ width: 280, height: 900 }, cx);
    for (const secId of ["sec-hdr-working", "sec-hdr-snoozed", "sec-hdr-settled"]) {
      clickElement(getTree(), secId);
    }
    const expTree = getTree();
    const expBot = findById(expTree, "sb-bottom-shelves").node;
    const expWorkBody = findById(expTree, "sb-shelf-body-working").node;
    const expSnzBody = findById(expTree, "sb-shelf-body-snoozed").node;
    const expSetBody = findById(expTree, "sb-shelf-body-settled").node;
    const expTotalH =
      2 +
      32 * 3 +
      (expWorkBody?._meta?.props?.h || 0) +
      (expSnzBody?._meta?.props?.h || 0) +
      (expSetBody?._meta?.props?.h || 0);
    assert.equal(
      expTotalH,
      732,
      "Uncapped expanded bottom shelves expand beyond 280px into remaining spare space (732px at 900px viewport)"
    );
    assert.equal(
      "overflow_y_scrollbar" in (expBot?._meta?.props || {}),
      false,
      "sb-bottom-shelves outer container has no shared scrollbar"
    );
    assert.equal(
      expSnzBody?._meta?.props?.h,
      38,
      "Water-filling gives fitting Snoozed shelf exact 38px without scrollbar"
    );
    assert.equal(
      "overflow_y_scrollbar" in (expSnzBody?._meta?.props || {}),
      false,
      "Fitting sb-shelf-body-snoozed omits overflow_y_scrollbar"
    );
    assert.equal(expWorkBody?._meta?.props?.h, 411, "Weighted water-filling gives 84px Working shelf 411px");
    assert.ok(
      "overflow_y_scrollbar" in (expWorkBody?._meta?.props || {}),
      "sb-shelf-body-working enables independent vertical scrollbar"
    );
    assert.equal(expSetBody?._meta?.props?.h, 185, "Weighted water-filling gives 38px Settled shelf 185px");
    assert.ok(
      "overflow_y_scrollbar" in (expSetBody?._meta?.props || {}),
      "sb-shelf-body-settled enables independent vertical scrollbar"
    );

    // When top area fills the viewport, Adaptive Dock (1-A) grants bottom shelves up to 60% while protecting top 35%/168px
    sbRoot._meta.handlers.size_change({ width: 280, height: 600 }, cx);
    for (let i = 2; i <= 7; i++) {
      const tid = `tb-top-${i}`;
      const pid = `p-top-${i}`;
      const termId = `term-top-${i}`;
      addedThreadIds.push(tid);
      host.spaces[0].tabs.push({
        id: tid,
        index: 60 + i,
        name: `Active Top ${i}`,
        named: true,
        active: false,
        settled: false,
      });
      host.panes.push({ pane: pid, tab: tid, terminal: termId, status: "idle", cwd: "/tmp/alpha", program: "claude" });
      host.terminals.push({ address: termId, status: "idle", turn: 1 });
      core.mutateState((d) => {
        d.sessions[tid] = mkSessionView({
          now,
          id: tid,
          spaceId: "sp1",
          title: `Active Top ${i}`,
          ownActivity: "idle",
          lastActivityAt: now - i * 1000,
          createdAt: now - 2000,
          updatedAt: now,
        });
      });
    }
    const fullTopTree = getTree();
    const fullWorkBody = findById(fullTopTree, "sb-shelf-body-working").node;
    const fullSnzBody = findById(fullTopTree, "sb-shelf-body-snoozed").node;
    const fullSetBody = findById(fullTopTree, "sb-shelf-body-settled").node;
    const fullBotTotal =
      2 +
      32 * 3 +
      (fullWorkBody?._meta?.props?.h || 0) +
      (fullSnzBody?._meta?.props?.h || 0) +
      (fullSetBody?._meta?.props?.h || 0);
    const availAt600 = 600 - (46 + 38);
    assert.ok(fullWorkBody?._meta?.props?.h > 0, "Expanded Working stays visible instead of 0px when top overflows");
    assert.ok(fullSnzBody?._meta?.props?.h > 0, "Expanded Snoozed stays visible when top overflows");
    assert.ok(fullSetBody?._meta?.props?.h > 0, "Expanded Settled stays visible when top overflows");
    assert.ok(
      fullBotTotal <= Math.floor(availAt600 * 0.6),
      `Bottom dock (${fullBotTotal}px) respects 60% cap (${Math.floor(availAt600 * 0.6)}px)`
    );
    assert.ok(
      availAt600 - fullBotTotal >= Math.max(168, Math.floor(availAt600 * 0.35)),
      "Protected top list viewport retains at least max(168px, 35%)"
    );
    assert.equal(
      findById(fullTopTree, "sb-top-shadow-bottom").node?._meta?.props?.opacity,
      1,
      "Top overflow shows P2-A Physical Ledge bottom scroll shadow"
    );
  } finally {
    host.spaces[0].tabs = prevSpWork;
    host.panes = prevPnWork;
    host.terminals = prevTmWork;
    host.agents = prevAgWork;
    core.mutateState((d) => {
      for (const tid of addedThreadIds) delete d.sessions[tid];
      d.ui.collapsedSections = { working: false, snoozed: true, settled: true };
    });
    getTree();
    view.cancelClosingShelves();
  }

  // Live 1s working timer: schedules tick ONLY when working threads exist & sidebar visible; cancels when hidden
  let workNotifyCount = 0;
  const origCxNotify = cx.notify;
  cx.notify = () => {
    workNotifyCount++;
    return origCxNotify?.();
  };
  const scheduledWorkTimers = [];
  const timerCx = {
    ...cx,
    notify() {
      throw new Error("syncWorkingTimer must not invoke stale render cx.notify()");
    },
    timer: {
      after(ms, fn) {
        scheduledWorkTimers.push({ ms, fn });
      },
    },
  };
  const savedWinTick = host.window;
  try {
    view._cancelWorkTick?.();
    view._cancelWorkTick = null;
    view.workTickScheduled = false;
    view.render(timerCx);
    assert.equal(view.workTickScheduled, true, "keep-sidebar arms 1s tick when working thread exists");
    assert.equal(scheduledWorkTimers.length, 1, "keep-sidebar schedules single-shot working tick");
    assert.ok(
      scheduledWorkTimers[0].ms >= 120 && scheduledWorkTimers[0].ms <= 1050,
      `Expected 1s working delay, got ${scheduledWorkTimers[0].ms}`
    );
    const cleanupsBeforeTick = view._scope?.cleanupCount;
    scheduledWorkTimers[0].fn(timerCx);
    assert.equal(view.workTickScheduled, false, "Timer callback clears workTickScheduled");
    assert.equal(workNotifyCount, 1, "Timer callback triggers persistent scope notify() when window is visible");
    assert.equal(
      view._scope?.cleanupCount,
      cleanupsBeforeTick - 1,
      "Fired one-shot timer removes itself from view scope cleanups"
    );

    // Hidden window (herdr-app 0.1.18+ window().visible === false): the tick neither notifies nor
    // re-arms; the re-render herdr-app runs when the window shows again restarts it.
    host.window = { ...savedWinTick, visible: false };
    view.render(timerCx);
    assert.equal(scheduledWorkTimers.length, 2, "Render arms one tick while the window is hidden");
    scheduledWorkTimers[1].fn(timerCx);
    assert.equal(workNotifyCount, 1, "Tick firing while the window is hidden does not notify");
    assert.equal(view.workTickScheduled, false, "Tick firing while the window is hidden does not re-arm");
    host.window = { ...savedWinTick, visible: true };
    view.render(timerCx);
    assert.equal(view.workTickScheduled, true, "Render after the window shows restarts the tick");
  } finally {
    cx.notify = origCxNotify;
    host.window = savedWinTick;
  }

  resetLayout({ sideHidden: true });
  view.render(timerCx);
  assert.equal(view.workTickScheduled, false, "Hidden sidebar cancels working timer (zero idle CPU)");
  resetLayout({ sideHidden: false });

  const tb1Row = findById(getTree(), "th-item-tb1").node;
  assert.equal(
    typeof tb1Row?._meta?.handlers?.mousedown_right,
    "function",
    "Sidebar row wires right-click context menu"
  );
  const preCmOv = host.overlays.length;
  tb1Row._meta.handlers.mousedown_right(
    { position: { x: 120, y: 140 }, bounds: { x: 0, y: 120, width: 230, height: 74 } },
    cx
  );
  assert.equal(host.overlays.length, preCmOv + 1, "Right-click opens sidebar context menu");
  assert.equal(host.overlays.at(-1).spec.mod, "keep-context-menu");
  assert.equal(host.overlays.at(-1).spec.frame, "none", "Sidebar context menu uses frameless square popup frame");
  assert.equal(host.overlays.at(-1).spec.width, core.UI.popupMenuW, "Sidebar context menu uses compact width");
  core.markPopupClosed("ctx-tb1", host.overlays.at(-1).id, "action");

  // Hidden fast-path
  resetLayout({ sideHidden: true });
  assert.deepEqual(collectIds(view.render(cx)), [], "keep-sidebar hidden fast-path returns empty div");
  resetLayout({ sideHidden: false });
}

// --- (4b) keep-sidebar row motion: a background change lands in place, a user action travels ---
{
  const { view, cx } = mountView("keep-sidebar");
  const pending = [];
  const motionCx = {
    ...cx,
    timer: {
      after(ms, fn) {
        pending.push({ ms, fn });
      },
    },
  };
  const getTree = () => view.render(motionCx);
  const fireUpTo = (ms) => {
    pending.sort((a, b) => a.ms - b.ms);
    while (pending.length > 0 && pending[0].ms <= ms) pending.shift().fn(motionCx);
  };
  const idsWith = (tree, prefix) => collectIds(tree).filter((id) => id.startsWith(prefix));
  const prevSessions = JSON.parse(JSON.stringify(core.getState().sessions));
  const prevCollapsed = { ...(core.getState().ui.collapsedSections || {}) };
  try {
    core.mutateState((d) => {
      d.ui.collapsedSections = { working: false, snoozed: true, settled: true };
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
        shelf: "active",
        settledAt: null,
        pinnedAt: null,
        snoozedUntil: null,
      });
      d.sessions.tb4 = patchSessionView(d.sessions.tb4, {
        shelf: "snoozed",
        snoozedUntil: Date.now() + 3600000,
        wake: null,
        primaryAttention: null,
      });
    });
    getTree();
    getTree();
    assert.equal(view._moves.size, 0, "Steady renders plan no row motion");

    // Background: the snooze ends on its own -> the row arrives in Needs attention without flying.
    core.mutateState((d) => {
      d.sessions.tb4 = patchSessionView(d.sessions.tb4, {
        shelf: "active",
        snoozedUntil: null,
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
      });
    });
    let tree = getTree();
    const landingStart = findById(tree, "sb-pos-tb4").node;
    assert.equal(landingStart?._meta?.props?.opacity, 0, "Woken row starts transparent");
    // GPUI adopts the first value of a newly declared transition, so the fade must exist from step 0.
    assert.ok(
      landingStart?._meta?.props?.transitions?.some((tr) => tr[0] === "opacity"),
      "Arrival declares its fade on the first frame"
    );
    assert.equal(
      findById(landingStart, "th-item-tb4").node?._meta?.handlers?.click,
      undefined,
      "Row is not clickable while it is still invisible"
    );
    const startTint = idsWith(tree, "sb-tint-tb4-");
    assert.ok(
      findById(tree, startTint[0]).node?._meta?.props?.transitions?.some((tr) => tr[0] === "opacity"),
      "Tint declares its fade on the first frame"
    );
    assert.deepEqual(idsWith(tree, "sb-fly-"), [], "Background change does not fly the row");
    const M = core.SIDEBAR_MOTION;
    fireUpTo(M.armMs);
    tree = getTree();
    assert.equal(
      findById(tree, "sb-pos-tb4").node?._meta?.props?.opacity,
      0,
      "Row stays hidden while the ghost leaves"
    );
    assert.equal(
      findById(tree, "th-item-tb4").node?._meta?.handlers?.click,
      undefined,
      "Arriving row stays inert until its fade starts"
    );
    const tintIds = idsWith(tree, "sb-tint-tb4-");
    assert.equal(tintIds.length, 1, "Arrival tints the row in its new state color");
    assert.equal(findById(tree, tintIds[0]).node?._meta?.props?.opacity, 0, "Tint fades out");
    fireUpTo(M.armMs + M.landFadeDelayMs);
    tree = getTree();
    const arrived = findById(tree, "sb-pos-tb4").node;
    assert.equal(arrived?._meta?.props?.opacity, 1, "Woken row fades in at its new place");
    const arrivalFade = arrived?._meta?.props?.transitions?.find((tr) => tr[0] === "opacity")?.[1];
    assert.ok(arrivalFade && !arrivalFade.delay, "Arrival fade starts in this frame, with no native delay");
    assert.equal(
      typeof findById(tree, "th-item-tb4").node?._meta?.handlers?.click,
      "function",
      "Arriving row takes clicks from the frame that starts its fade"
    );
    fireUpTo(2000);
    pending.length = 0;

    // User: Settle moves the row from the top list into the collapsed Settled shelf -> it flies there.
    core.settleThread("tb1", "manual");
    assert.deepEqual(
      [...(host.shared.get("keep.userShelfMoves")?.tb1?.secs || [])],
      ["settled"],
      "Settle records a user move toward Settled"
    );
    tree = getTree();
    const flyIds = idsWith(tree, "sb-fly-tb1-");
    assert.equal(flyIds.length, 1, "User settle flies the row");
    const flyStartTop = findById(tree, flyIds[0]).node?._meta?.props?.top;
    fireUpTo(M.armMs);
    tree = getTree();
    const flying = findById(tree, flyIds[0]).node;
    assert.ok(flying?._meta?.props?.top > flyStartTop, "Row flies down toward the Settled shelf header");
    assert.equal(flying?._meta?.props?.opacity, 1, "Flight stays visible while it travels");
    fireUpTo(M.armMs + M.flightMs - M.flightFadeMs);
    const fading = findById(getTree(), flyIds[0]).node;
    assert.equal(fading?._meta?.props?.opacity, 0, "Flight into a collapsed shelf fades out on arrival");
    const flightFade = fading?._meta?.props?.transitions?.find((tr) => tr[0] === "opacity")?.[1];
    assert.ok(flightFade && !flightFade.delay, "Flight fade has no native delay");
    fireUpTo(2000);
    assert.deepEqual(idsWith(getTree(), "sb-fly-"), [], "Flight ends after landing");

    // Removal (archived from elsewhere): an inert copy fades out where the row was.
    core.mutateState((d) => {
      d.sessions.tb4 = patchSessionView(d.sessions.tb4, {
        shelf: "archived",
        archivedAt: Date.now(),
        wake: null,
        primaryAttention: null,
      });
    });
    tree = getTree();
    const ghostIds = idsWith(tree, "sb-ghost-tb4-");
    assert.equal(ghostIds.length, 1, "Removed row leaves a fading copy");
    const ghost = findById(tree, ghostIds[0]).node;
    assert.equal(ghost?._meta?.props?.opacity, 1, "Copy starts where the row was, fully visible");
    const removedFrom = view._moves.get("tb4").from;
    assert.equal(
      ghost?._meta?.props?.top,
      removedFrom.absY - removedFrom.viewLo,
      "Top-list copy animates in its old viewport's coordinates, independent of its clip"
    );
    assert.equal(findById(ghost, "th-item-tb4").node, null, "Ghost copy must not collide with live th-item-tb4 id");
    assert.equal(findById(ghost, "th-ghost-tb4").node?._meta?.handlers?.click, undefined, "Copy is not clickable");
    fireUpTo(40);
    assert.equal(findById(getTree(), ghostIds[0]).node?._meta?.props?.opacity, 0, "Copy fades out");
    fireUpTo(2000);
    assert.deepEqual(idsWith(getTree(), "sb-ghost-"), [], "Copy is removed after fading");

    // A user mark explains only moves into the sections its action leads to, even when the
    // action and a background change reach the same render.
    host.shared.set("keep.userShelfMoves", { tb2: { at: Date.now(), secs: ["attn"] } });
    core.mutateState((d) => {
      d.sessions.tb2 = mkSessionView({
        ...d.sessions.tb2,
        shelf: "settled",
        settledAt: Date.now(),
        settledWhileWorking: true,
        ownActivity: "working",
        effectiveActivity: "working",
        isWorkingEffective: true,
        primaryAttention: null,
      });
    });
    tree = getTree();
    assert.ok(view._moves.get("tb2"), "Working row moving to Settled plans a move");
    assert.equal(view._moves.get("tb2").kind, "land", "A mark for another section does not make the move fly");
    fireUpTo(2000);

    // A row leaving a shelf that stays open: the shelf shrinks and its header moves into the
    // freed space, so the departing copy is clipped to what the shelf body still holds.
    core.mutateState((d) => {
      d.ui.collapsedSections = { working: false, snoozed: true, settled: false };
    });
    getTree();
    getTree();
    core.mutateState((d) => {
      d.sessions.tb2 = mkSessionView({
        ...d.sessions.tb2,
        shelf: "active",
        settledAt: null,
        settledWhileWorking: false,
        ownActivity: "working",
        effectiveActivity: "working",
        isWorkingEffective: true,
      });
    });
    tree = getTree();
    // The copy sits in a non-scrolling layer over the Settled body, which GPUI clips as the
    // shelf resizes, so the header never sits under it; nothing is drawn for it in the overlay.
    assert.deepEqual(
      idsWith(findById(tree, "sb-motion-layer").node, "sb-ghost-tb2-"),
      [],
      "Open-shelf copy is not in the overlay layer"
    );
    const settledGhosts = findById(tree, "sb-shelf-ghosts-settled").node;
    assert.equal(
      idsWith(settledGhosts, "sb-ghost-tb2-").length,
      1,
      "Row leaving the open Settled shelf fades out over that shelf's body"
    );
    fireUpTo(2000);

    // A scrolled shelf that stops scrolling as its bottom row leaves: three 38 px Settled rows
    // in an 82 px body, scrolled 32 px. The copy starts where the row showed (76 - 32 = 44 px),
    // not at its content position, and keeps the old viewport's crop.
    core.mutateState((d) => {
      d.sessions.tb2 = mkSessionView({
        ...d.sessions.tb2,
        shelf: "settled",
        settledAt: Date.now(),
        settledWhileWorking: true,
        ownActivity: "working",
        effectiveActivity: "working",
        isWorkingEffective: true,
        primaryAttention: null,
      });
    });
    view.viewH = 200;
    view.shelfScrolls.settled.offset = () => ({ x: 0, y: 32 });
    try {
      getTree();
      getTree();
      assert.equal(
        view._motionGeom.get("shelf:settled")?.scrolls,
        true,
        "Three Settled rows scroll in a short sidebar"
      );
      const [bottomId, bottomSlot] = [...view._motionPrev]
        .filter(([, slot]) => slot.container === "shelf:settled")
        .sort((a, b) => b[1].y - a[1].y)[0];
      core.mutateState((d) => {
        d.sessions[bottomId] = mkSessionView({ ...d.sessions[bottomId], shelf: "archived", archivedAt: Date.now() });
      });
      tree = getTree();
      assert.equal(view._motionGeom.get("shelf:settled")?.scrolls, false, "Two rows fit, so the shelf stops scrolling");
      const scrolledGhosts = findById(tree, "sb-shelf-ghosts-settled").node;
      const [ghostId] = idsWith(scrolledGhosts, `sb-ghost-${bottomId}-`);
      assert.ok(ghostId, "Bottom row of the scrolled shelf leaves a fading copy");
      assert.equal(
        findById(scrolledGhosts, ghostId).node?._meta?.props?.top,
        bottomSlot.y - 32,
        "Copy starts at the row's viewport offset, not its content position"
      );
      const [cropId] = idsWith(scrolledGhosts, `sb-ghost-clip-${bottomId}-`);
      const leavingBottom = view._moves.get(bottomId);
      assert.equal(
        findById(scrolledGhosts, cropId).node?._meta?.props?.h,
        leavingBottom.from.viewHi - leavingBottom.from.viewLo,
        "Copy keeps the old viewport's crop while the body resizes"
      );
      fireUpTo(2000);
    } finally {
      delete view.shelfScrolls.settled.offset;
      view.viewH = 720;
    }
    fireUpTo(2000);

    // By Project keeps the shelves static: rows have no spring.
    core.mutateState((d) => {
      d.ui.collapsedSections = { working: false, snoozed: true, settled: false };
    });
    core.updateSettings({ boringSidebarEnabled: true });
    const byProject = getTree();
    const settledRowIds = idsWith(byProject, "sb-spos-settled-");
    assert.ok(settledRowIds.length > 0, "By Project shows the expanded Settled shelf");
    for (const id of settledRowIds) {
      assert.equal("spring" in findById(byProject, id).node._meta.props, false, `${id} has no spring in By Project`);
    }
    core.updateSettings({ boringSidebarEnabled: false });

    // Search mode keeps flow layout and plans no motion.
    view.search.set_value("Thread");
    view.search.emit("change", {}, motionCx);
    getTree();
    core.unsettleThread("tb1");
    getTree();
    assert.equal(view._moves.size, 0, "Search results never animate row moves");
    view.search.set_value("");
    view.search.emit("change", {}, motionCx);
  } finally {
    pending.length = 0;
    core.mutateState((d) => {
      d.sessions = prevSessions;
      d.ui.collapsedSections = prevCollapsed;
      d.ui.searchQuery = "";
    });
    host.shared.delete("keep.userShelfMoves");
  }
  console.log("PASS (4b): keep-sidebar row motion (background land, user flight, search stays static)");
}

// --- (4c) keep-sidebar dock improvements: 1-A Sash, P2-A Physical Ledge shadows, 1안 header/recessive tier, M4 close-linger & Zero-Leak ---
{
  const { view, cx } = mountView("keep-sidebar");
  const pending = [];
  const timedCx = {
    ...cx,
    timer: {
      after(ms, fn) {
        pending.push({ ms, fn });
      },
    },
  };
  const getTree = () => view.render(timedCx);
  const fireUpTo = (ms) => {
    pending.sort((a, b) => a.ms - b.ms);
    while (pending.length > 0 && pending[0].ms <= ms) {
      const item = pending.shift();
      item.fn(timedCx);
    }
  };

  const prevSp = [...host.spaces[0].tabs];
  const prevPn = [...host.panes];
  const prevTm = [...host.terminals];
  const prevAg = [...host.agents];
  const prevSessions = JSON.parse(JSON.stringify(core.getState().sessions));
  const prevCollapsed = { ...(core.getState().ui.collapsedSections || {}) };
  const added = [];
  try {
    const now = Date.now();
    // Add extra top & working rows so both top list and working shelf can overflow at 600px height
    for (let i = 2; i <= 7; i++) {
      const tid = `tb-4c-top-${i}`;
      added.push(tid);
      host.spaces[0].tabs.push({ id: tid, index: 10 + i, name: `Top Focus ${i}`, named: true, active: false });
      host.panes.push({
        pane: `p-4c-top-${i}`,
        tab: tid,
        terminal: `t-4c-top-${i}`,
        status: "idle",
        cwd: "/tmp/alpha",
        program: "claude",
      });
      host.terminals.push({ address: `t-4c-top-${i}`, status: "idle", turn: 1 });
      core.mutateState((d) => {
        d.sessions[tid] = mkSessionView({
          now,
          id: tid,
          spaceId: "sp1",
          title: `Top Focus ${i}`,
          ownActivity: "idle",
          lastActivityAt: now - i * 1000,
          createdAt: now,
          updatedAt: now,
        });
      });
    }
    for (let i = 2; i <= 5; i++) {
      const tid = `tb-4c-work-${i}`;
      added.push(tid);
      host.spaces[0].tabs.push({ id: tid, index: 30 + i, name: `BG Worker ${i}`, named: true, active: false });
      host.panes.push({
        pane: `p-4c-work-${i}`,
        tab: tid,
        terminal: `t-4c-work-${i}`,
        status: "working",
        cwd: "/tmp/alpha",
        program: "claude",
      });
      host.terminals.push({ address: `t-4c-work-${i}`, status: "working", turn: 1 });
      host.agents.push({ address: `t-4c-work-${i}`, status: "working" });
      core.mutateState((d) => {
        d.sessions[tid] = mkSessionView({
          now,
          id: tid,
          spaceId: "sp1",
          title: `BG Worker ${i}`,
          ownActivity: "working",
          workingSince: now - i * 5000,
          lastActivityAt: now,
          createdAt: now,
          updatedAt: now,
        });
      });
    }
    core.mutateState((d) => {
      d.ui.collapsedSections = { working: false, snoozed: true, settled: true };
    });

    const sbRoot = findById(getTree(), "keep-sidebar-root").node;
    sbRoot._meta.handlers.size_change({ width: 312, height: 600 }, timedCx);
    let tree = getTree();

    // 1. Original 32px header + inset 1px horizontal rule + Dual-SVG chevrons (0 vertical lines)
    const hdrWork = findById(tree, "sec-hdr-working").node;
    assert.equal(hdrWork?._meta?.props?.h, 32, "1안 preserves exact 32px shelfHeader height");
    assert.equal(
      findById(tree, "sec-hdr-rule-working").node?._meta?.props?.opacity,
      1,
      "Open header shows 12px inset 1px horizontal rule"
    );
    assert.equal(
      findById(tree, "sec-chev-d-working").node?._meta?.props?.opacity,
      1,
      "Open shelf shows downward SVG chevron at opacity 1"
    );
    assert.equal(
      findById(tree, "sec-chev-r-working").node?._meta?.props?.opacity,
      0,
      "Open shelf hides right SVG chevron at opacity 0"
    );

    // 2. Recessive working row uses c.muted + restores to c.fg on hover or selection
    const cPal = core.C();
    const bgWorkRow = findById(tree, "th-item-tb-4c-work-2").node;
    const findTextColor = (node, text) => {
      if (!node || typeof node !== "object") return null;
      if (node._meta?.children?.includes(text)) return node._meta?.props?.text_color || null;
      for (const ch of node._meta?.children || []) {
        const res = findTextColor(ch, text);
        if (res) return res;
      }
      return null;
    };
    assert.equal(
      findTextColor(bgWorkRow, "BG Worker 2"),
      cPal.muted,
      "Working shelf card dims unselected/unhovered title to c.muted"
    );
    bgWorkRow._meta.handlers.hover(true, timedCx);
    assert.equal(
      findTextColor(findById(getTree(), "th-item-tb-4c-work-2").node, "BG Worker 2"),
      cPal.fg,
      "Hovering working card restores full c.fg title contrast"
    );
    bgWorkRow._meta.handlers.hover(false, timedCx);

    // 3. M4 close-linger keeps inert rows during 200ms close animation, then clears
    clickElement(getTree(), "sec-hdr-working");
    tree = getTree();
    assert.equal(
      findById(tree, "sec-hdr-rule-working").node?._meta?.props?.opacity,
      0,
      "Collapsed header hides inset horizontal rule"
    );
    const closedWorkBody = findById(tree, "sb-shelf-body-working").node;
    assert.equal(closedWorkBody?._meta?.props?.h, 0, "Collapsing sets sb-shelf-body-working target h=0");
    assert.equal(
      closedWorkBody?._meta?.props?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
      core.SIDEBAR_MOTION.shelfCloseMs,
      "Collapsing uses M4 200ms close duration"
    );
    const closingRow = findById(tree, "sb-closing-tb-4c-work-2").node;
    assert.ok(closingRow, "Close-linger keeps inert closing row mounted during fade-out");
    assert.equal(closingRow?._meta?.handlers?.click, undefined, "Close-linger row is non-clickable");
    fireUpTo(core.SIDEBAR_MOTION.shelfCloseMs + 60);
    tree = getTree();
    assert.equal(
      findById(tree, "sb-closing-tb-4c-work-2").node,
      null,
      "Close-linger row is cleaned up after fade completes"
    );

    // Expanding uses M4 260ms open duration
    clickElement(getTree(), "sec-hdr-working");
    tree = getTree();
    const openWorkBody = findById(tree, "sb-shelf-body-working").node;
    assert.equal(
      openWorkBody?._meta?.props?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
      core.SIDEBAR_MOTION.shelfOpenMs,
      "Expanding uses M4 260ms open duration"
    );

    // 4. P1-1 Sash z-order, hover reset, missing position guard, drag & double-click auto reset
    const beforeDragH = openWorkBody?._meta?.props?.h || 0;
    const dockNode = findById(tree, "sb-bottom-shelves").node;
    const sash = findById(tree, "sb-dock-sash").node;
    assert.ok(sash, "sb-dock-sash renders when bottom shelf is expanded");
    assert.equal(
      dockNode?._meta?.children?.at(-1)?._meta?.id,
      "sb-dock-sash",
      "sb-dock-sash mounts as last child so it paints and hit-tests above first shelf header"
    );
    sash._meta.handlers.hover(true, timedCx);
    assert.equal(view._sashHovered, true, "Hovering sb-dock-sash lights accent bar");
    sash._meta.handlers.mousedown_left({ click_count: 1 }, timedCx);
    assert.equal(view._sashDrag, null, "Missing ev.position is safely ignored on Sash mousedown");
    sash._meta.handlers.mousedown_left({ position: { x: 100, y: 300 }, click_count: 1 }, timedCx);
    const rootNode = findById(getTree(), "keep-sidebar-root").node;
    rootNode._meta.handlers.window_mouse_move({ pressed_button: "left" }, timedCx);
    assert.equal(view._dragPreviewRatio, null, "Missing ev.position is safely ignored on Sash mousemove");
    rootNode._meta.handlers.window_mouse_move({ position: { x: 100, y: 210 }, pressed_button: "left" }, timedCx);
    tree = getTree();
    const draggingWorkBody = findById(tree, "sb-shelf-body-working").node;
    assert.ok(draggingWorkBody?._meta?.props?.h > beforeDragH, "Dragging Sash upward expands bottom dock immediately");
    assert.equal(
      draggingWorkBody?._meta?.props?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
      0,
      "Active Sash drag snaps height at 0ms for zero lag"
    );
    assert.ok(findById(tree, "sb-dock-sash-pill").node, "Active Sash drag shows % feedback pill");
    findById(tree, "keep-sidebar-root").node._meta.handlers.window_mouseup_left(
      { position: { x: 100, y: 210 } },
      timedCx
    );
    tree = getTree();
    const pinnedAfterDragH = findById(tree, "sb-shelf-body-working").node?._meta?.props?.h;
    assert.ok(pinnedAfterDragH > beforeDragH, "Releasing Sash persists user dock height ratio");
    assert.equal(findById(tree, "sb-dock-sash-pill").node, null, "Releasing Sash hides % feedback pill");

    // Double-click Sash resets back to default 60% auto-budget with M4 open animation
    findById(tree, "sb-dock-sash").node._meta.handlers.mousedown_left(
      { position: { x: 100, y: 210 }, click_count: 2 },
      timedCx
    );
    tree = getTree();
    const resetWorkBody = findById(tree, "sb-shelf-body-working").node;
    assert.equal(
      resetWorkBody?._meta?.props?.h,
      beforeDragH,
      "Double-clicking Sash resets height back to default 60% budget"
    );
    assert.equal(
      resetWorkBody?._meta?.props?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
      core.SIDEBAR_MOTION.shelfOpenMs,
      "Double-click Sash reset animates with M4 open duration"
    );

    // 5. P2-A Physical Ledge scroll-edge shadows respond dynamically to scroll offset + wheel event
    view.topScroll._mockContentSize = { width: 312, height: 600 };
    view.topScroll._mockViewportSize = { width: 312, height: 220 };
    view.topScroll._mockOffset = { x: 0, y: 120 };
    findById(getTree(), "sb-top-scroll").node._meta.handlers.scroll_wheel({ delta: { x: 0, y: -12 } }, timedCx);
    fireUpTo(200);
    tree = getTree();
    assert.equal(
      findById(tree, "sb-top-shadow-top").node?._meta?.props?.opacity,
      1,
      "Mid-scroll shows top Physical Ledge shadow"
    );
    assert.equal(
      findById(tree, "sb-top-shadow-bottom").node?._meta?.props?.opacity,
      1,
      "Mid-scroll shows bottom Physical Ledge shadow"
    );

    view.topScroll._mockOffset = { x: 0, y: 380 };
    findById(tree, "sb-top-scroll").node._meta.handlers.scroll_wheel({ delta: { x: 0, y: -12 } }, timedCx);
    fireUpTo(200);
    tree = getTree();
    assert.equal(
      findById(tree, "sb-top-shadow-top").node?._meta?.props?.opacity,
      1,
      "Bottom-of-list keeps top scroll shadow"
    );
    assert.equal(
      findById(tree, "sb-top-shadow-bottom").node?._meta?.props?.opacity,
      0,
      "Bottom-of-list hides bottom scroll shadow"
    );
  } finally {
    pending.length = 0;
    view.close();
    assert.equal(view._closingShelves.size, 0, "close() cleans up pending close-linger shelves");
    assert.equal(view._cancelScrollEdgeTimers.length, 0, "close() cleans up scroll-edge timers");
    host.spaces[0].tabs = prevSp;
    host.panes = prevPn;
    host.terminals = prevTm;
    host.agents = prevAg;
    core.mutateState((d) => {
      d.sessions = prevSessions;
      for (const tid of added) delete d.sessions[tid];
      d.ui.collapsedSections = prevCollapsed;
    });
  }
  console.log(
    "PASS (4c): keep-sidebar 1-A Sash, P2-A Physical Ledge shadows, 1안 original header/recessive tier, M4 close-linger & zero-leak"
  );
}

// --- (5) keep-banner: single-bar dormant suppression, snoozed/settled/woke fallback & system alerts ---
{
  const { view, cx } = mountView("keep-banner");
  const savedPanes5 = [...host.panes];
  const savedDaemonSt5 = host.shared.get("keep.daemonStatus");
  try {
    // 5a) settled + unloaded with keep-dormant mounted suppresses keep-banner (single top bar only)
    host.focused = { space: "sp1", tab: "tb3", pane: "p3" };
    assert.equal(
      core.resolveBannerViewModel().visible,
      false,
      "keep-banner suppressed when keep-dormant renders settled thread"
    );
    assert.deepEqual(
      collectIds(view.render(cx)),
      [],
      "keep-banner renders empty div when keep-dormant is active on settled tab"
    );

    // 5b) system/daemon alert STILL shows over dormant pane
    host.shared.set("keep.daemonStatus", { status: "disconnected", errorCode: "daemon_offline" });
    assert.ok(
      collectIds(view.render(cx)).includes("banner-daemon-reconnect"),
      "System disconnected alert stays visible over keep-dormant"
    );
    host.shared.set("keep.daemonStatus", savedDaemonSt5);

    // 5c) transient fallback when unloaded=true before keep-dormant mounts still shows banner-resume-keep & banner-primary-act
    host.panes = host.panes.map((p) => (p.tab === "tb3" ? { pane: "p3", tab: "tb3", cwd: "/tmp/alpha" } : p));
    const tree = view.render(cx);
    clickElement(tree, "banner-resume-keep");
    clickElement(tree, "banner-primary-act");
    host.panes = [...savedPanes5];

    // 5d) live snoozed thread shows keep-banner; dormant snoozed thread suppresses keep-banner & renders countdown + Wake & Resume in keep-dormant
    host.focused = { space: "sp1", tab: "tb4", pane: "p4" };
    clickElement(view.render(cx), "banner-primary-act");

    // Reset tb4 snooze for dormant snooze check (clear outbox wake patch first)
    host.shared.set("keep.rpcOutbox", []);
    core.mutateState((d) => {
      if (d.sessions.tb4) {
        d.sessions.tb4 = mkSessionView({
          ...d.sessions.tb4,
          shelf: "snoozed",
          snoozedUntil: Date.now() + 3600000,
          wake: null,
          primaryAttention: null,
          settledAt: null,
        });
      }
    });
    host.panes = host.panes.map((p) =>
      p.tab === "tb4" ? { pane: "p4", tab: "tb4", mod: "keep-dormant", cwd: "/tmp/alpha" } : p
    );
    assert.equal(core.resolveBannerViewModel().visible, false, "keep-banner suppressed on dormant snoozed thread");
    assert.deepEqual(collectIds(view.render(cx)), [], "keep-banner hides while keep-dormant handles snoozed state");
    const { view: dmSnzView, cx: dmSnzCx } = mountView("keep-dormant", {
      overlay: "self-keep-dormant-snoozed",
      tabId: "tb4",
      snapshot: { agent: "codex", title: "Snoozed Thread", cwd: "/tmp/alpha" },
    });
    const dmSnzTree = dmSnzView.render(dmSnzCx);
    const dmSnzIds = collectIds(dmSnzTree);
    const dmSnzTxt = collectText(dmSnzTree).join(" ");
    assert.ok(dmSnzIds.includes("dormant-resume-keep"), "Dormant snoozed bar renders Resume here secondary button");
    assert.ok(
      collectText(findById(dmSnzTree, "dormant-resume-primary").node)
        .join(" ")
        .includes(core.t("dormant.wakeAndResume")),
      "Dormant snoozed primary button shows Wake & Resume"
    );
    assert.ok(dmSnzTxt.includes(core.t("dormant.statusSnoozed")), "Dormant snoozed bar renders Snoozed status label");
    assert.ok(
      dmSnzTxt.includes(core.t("dormant.footerHintSnoozed")),
      "Dormant snoozed footer shows wake & resume shortcut hint"
    );
    dmSnzView.close?.();
  } finally {
    host.panes = savedPanes5;
    host.shared.set("keep.daemonStatus", savedDaemonSt5);
    host.shared.set("keep.rpcOutbox", []);
    resetLayout({ bannerHidden: true });
    assert.deepEqual(collectIds(view.render(cx)), [], "keep-banner hidden fast-path");
    host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
    resetLayout({ bannerHidden: false });
  }
}

// --- (6) keep-details: section collapsibles & inline row actions (#09 Option A) ---
{
  const { view, cx } = mountView("keep-details");
  resetLayout({ panelTab: "details" });
  const getTree = () => view.render(cx);
  const dtTree = getTree();
  const dtIds = collectIds(dtTree);
  assert.ok(
    !dtIds.includes("dt-status-band") && !dtIds.includes("dt-primary"),
    "keep-details removes top status header band"
  );
  assert.ok(
    !dtIds.includes("dt-pin") && !dtIds.includes("dt-snz") && !dtIds.includes("dt-cln"),
    "keep-details removes bottom triage footer and global storage cleanup"
  );
  assert.ok(
    dtIds.includes("dt-mem") &&
      dtIds.includes("dt-copy-ws") &&
      dtIds.includes("dt-open-ws") &&
      dtIds.includes("dt-copy-br"),
    "keep-details renders inline memory & copy/open buttons"
  );
  assert.ok(
    !collectText(dtTree).some((s) => s.includes("상단 헤더에서 바로 제어")),
    "keep-details must not render preview hint copy"
  );
  assert.ok(collectText(dtTree).includes(core.t("details.wtLinked")), "Details shows the parent's linked checkout");
  const previousFocus = host.focused;
  const previousTb1Children = core.getState().sessions.tb1?.children;
  core.mutateState((d) => {
    if (d.sessions.tb1) {
      d.sessions.tb1 = {
        ...d.sessions.tb1,
        children: {
          ...d.sessions.tb1.children,
          items: [{ address: "detail-child", cwd: "/tmp/details-child", machine: null }],
        },
      };
    }
    d.gitCache["local::/tmp/details-child"] = { isGit: true, isWorktree: false };
  });
  host.focused = { ...previousFocus, shown: "detail-child" };
  const childDetails = getTree();
  assert.ok(collectText(childDetails).includes(core.t("details.wtMain")), "Details shows the child's main checkout");
  assert.ok(
    !collectText(childDetails).includes(core.t("details.wtLinked")),
    "Details does not show the parent's worktree"
  );
  assert.ok(collectIds(childDetails).includes("dt-open-ws"), "Details can open a local child's folder");
  host.focused = previousFocus;
  core.mutateState((d) => {
    if (d.sessions.tb1 && previousTb1Children) d.sessions.tb1.children = previousTb1Children;
    delete d.gitCache["local::/tmp/details-child"];
  });
  for (const id of ["dt-hdr-state", "dt-hdr-workspace", "dt-mem", "dt-copy-ws"]) {
    clickElement(getTree(), id);
  }
  resetLayout({ panelTab: "diff", panelHidden: true });
  assert.deepEqual(collectIds(view.render(cx)), [], "keep-details hidden fast-path");
  resetLayout({ panelHidden: false });
}

// --- (6b) AgentInfo.since (herdr-app 0.1.19+): sidebar wait age, details "Since" row, header pill tooltip ---
{
  const prev = {
    panes: host.panes,
    terminals: host.terminals,
    agents: host.agents,
    sessions: JSON.parse(JSON.stringify(core.getState().sessions)),
  };
  const blockedSince = Date.now() - 5 * 60_000 - 5_000;
  // term1 blocks; with othersIdle the working fixture thread (term2) goes idle so only the wait age ticks.
  const block = (since, { othersIdle = false } = {}) => {
    const st = (addr, s) => (addr === "term1" ? "blocked" : othersIdle && addr === "term2" ? "idle" : s);
    host.panes = prev.panes.map((p) => (p.terminal ? { ...p, status: st(p.terminal, p.status) } : p));
    host.terminals = prev.terminals.map((tm) => ({ ...tm, status: st(tm.address, tm.status) }));
    host.agents = prev.agents.map((a) => ({
      ...a,
      status: st(a.address, a.status),
      ...(a.address === "term1" ? { since } : {}),
    }));
    core.mutateState((d) => {
      if (d.sessions.tb1) {
        d.sessions.tb1 = patchSessionView(prev.sessions.tb1, {
          ownActivity: "pending_approval",
          isWorkingEffective: false,
          sinceMs: since ?? null,
        });
      }
      if (d.sessions.tb2) {
        d.sessions.tb2 = patchSessionView(prev.sessions.tb2, {
          ownActivity: othersIdle ? "idle" : "working",
          isWorkingEffective: !othersIdle,
          workingSince: othersIdle ? null : (prev.sessions.tb2?.workingSince ?? Date.now() - 2000),
        });
      }
    });
  };
  try {
    resetLayout({ panelTab: "details", panelHidden: false });
    const sb = mountView("keep-sidebar");
    const dt = mountView("keep-details");
    const hd = mountView("keep-header");
    const sinceRow = core.t("details.since");

    // Only waiting rows: one tick at the next whole minute of the wait age.
    block(blockedSince, { othersIdle: true });
    const rowText = collectText(findById(sb.view.render(sb.cx), "th-item-tb1").node);
    assert.ok(rowText.includes(core.t("badge.shortApprove")), `blocked row shows Approve: ${rowText}`);
    assert.ok(rowText.includes("5m"), `blocked row shows how long it has waited: ${rowText}`);
    assert.equal(sb.view.workTickScheduled, true, "a dated needs-you badge keeps the row timer running");
    assert.ok(sb.view._workTickAt - Date.now() > 30_000, "a wait age alone ticks at the minute, not every second");
    // A row that starts working must not wait behind that minute tick.
    block(blockedSince);
    sb.view.render(sb.cx);
    assert.ok(sb.view._workTickAt - Date.now() <= 1_100, "a working row re-arms the tick for its seconds");

    assert.ok(collectText(dt.view.render(dt.cx)).includes(sinceRow), "details shows when the state began");
    assert.notEqual(dt.view._cancelSinceTick, null, "a visible Since row ticks its age");
    assert.equal((dt.view._sinceTickAt - 25 - blockedSince) % 60_000, 0, "the tick lands on the age's next minute");
    const pendingTick = dt.view._cancelSinceTick;
    dt.view.render(dt.cx);
    assert.equal(dt.view._cancelSinceTick, pendingTick, "a re-render for the same minute keeps the pending tick");
    // A peer clock ahead of ours: the deadline is anchored on since, so renders keep one timer.
    const aheadSince = Date.now() + 30_000;
    block(aheadSince);
    dt.view.render(dt.cx);
    const aheadTick = dt.view._cancelSinceTick;
    assert.equal(dt.view._sinceTickAt, aheadSince + 60_025, "a future since ticks one minute after it");
    dt.view.render(dt.cx);
    assert.equal(dt.view._cancelSinceTick, aheadTick, "a future since keeps the pending tick across renders");
    block(blockedSince);
    const tip = collectTooltips(hd.view.render(hd.cx)).get("hdr-status-pill");
    assert.ok(
      typeof tip === "string" && tip.startsWith("Since "),
      `header status pill tooltip dates the state: ${tip}`
    );

    // herdr-app 0.1.17/0.1.18 send no since: the badge, details and header fall back to undated.
    block(undefined);
    const legacyText = collectText(findById(sb.view.render(sb.cx), "th-item-tb1").node);
    assert.ok(legacyText.includes(core.t("badge.shortApprove")), "legacy host still shows the badge");
    assert.ok(!legacyText.includes("5m"), `legacy host shows no wait age: ${legacyText}`);
    assert.ok(!collectText(dt.view.render(dt.cx)).includes(sinceRow), "legacy host omits the Since row");
    assert.equal(dt.view._cancelSinceTick, null, "no Since row, no details tick");
    assert.equal(
      collectTooltips(hd.view.render(hd.cx)).get("hdr-status-pill"),
      undefined,
      "legacy host leaves the status pill without a tooltip"
    );
  } finally {
    host.panes = prev.panes;
    host.terminals = prev.terminals;
    host.agents = prev.agents;
    core.mutateState((d) => {
      d.sessions = prev.sessions;
    });
    resetLayout({ panelTab: "diff", panelHidden: false });
  }
}

// --- (7) keep-diff: async daemon RPC refresh, section toggle, virtual list, stopWatch on hidden ---
{
  const diffCalls = [];
  core.stopDaemonSync({ disconnect: true });
  core.clearToast();
  await flushAsync();
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "fs.diff") {
      diffCalls.push(params);
      return {
        cwd: params.cwd,
        repoRoot: "/tmp/alpha",
        statusLines: [" M src/app.js", "A  src/staged.js"],
        diffLines: [
          { kind: "meta", text: "diff --git a/x b/x" },
          { kind: "hunk", text: "@@ -1 +1 @@" },
          { kind: "del", text: "-old" },
          { kind: "add", text: "+new" },
        ],
      };
    }
    return {};
  };
  try {
    const { view, cx } = mountView("keep-diff");
    let tree = view.render(cx);
    await flushAsync();
    assert.ok(
      diffCalls.some((p) => p.cwd === "/tmp/alpha"),
      "keep-diff queries fs.diff RPC via herdr-keepd"
    );
    tree = view.render(cx);
    assert.ok(collectIds(tree).includes("diff-hdr-files"));
    clickElement(tree, "diff-hdr-files");
    clickElement(tree, "diff-hdr-diff");
    clickElement(tree, "diff-refresh");
    await flushAsync();
    resetLayout({ panelHidden: true });
    assert.deepEqual(collectIds(view.render(cx)), [], "keep-diff hidden fast-path stops watcher");
    resetLayout({ panelHidden: false });

    // Unborn HEAD / combined staged + unstaged response returned from fs.diff RPC
    host.rpcHandler = async (method, params) => {
      if (method === "fs.diff") {
        return {
          cwd: params.cwd,
          repoRoot: "/tmp/alpha",
          statusLines: ["A  staged.ts", " M unstaged.ts"],
          diffLines: [
            { kind: "meta", text: "diff --git a/staged.ts b/staged.ts" },
            { kind: "add", text: "+const s = 1;" },
            { kind: "meta", text: "diff --git a/unstaged.ts b/unstaged.ts" },
            { kind: "add", text: "+const u = 2;" },
          ],
        };
      }
      return {};
    };
    const { view: dfFbView, cx: dfFbCx } = mountView("keep-diff");
    dfFbView.render(dfFbCx);
    await flushAsync();
    const dfFbText = collectText(dfFbView.render(dfFbCx)).join("\n");
    assert.ok(
      dfFbText.includes("staged.ts") && dfFbText.includes("unstaged.ts"),
      "keep-diff renders staged + unstaged diffs from fs.diff RPC"
    );
    view.close?.();
    dfFbView.close?.();

    // Regression suite for #24: path/machine/null switches clear previous rows & show loading immediately
    {
      const savedSpaces24 = host.spaces;
      const savedPanes24 = host.panes;
      const savedTerms24 = host.terminals;
      const savedAgents24 = host.agents;
      const savedFocused24 = host.focused;
      const savedChecking24 = host.checking;
      const pendingByCwd = new Map();
      const setDeferred = (cwdKey) => {
        let resFn;
        const p = new Promise((r) => {
          resFn = r;
        });
        pendingByCwd.set(cwdKey, { promise: p, resolve: resFn });
        return resFn;
      };
      host.rpcHandler = async (method, params) => {
        if (method === "fs.diff") {
          const k = `${params.machine || params.target_core || "local"}::${params.cwd}`;
          if (pendingByCwd.has(k)) {
            const entry = pendingByCwd.get(k);
            pendingByCwd.delete(k);
            return await entry.promise;
          }
          if (params.cwd === "/tmp/alpha") {
            return {
              cwd: "/tmp/alpha",
              repoRoot: "/tmp/alpha",
              statusLines: [" M alpha-only.txt"],
              diffLines: [{ kind: "+", text: "+ALPHA_SENTINEL" }],
              truncated: true,
            };
          }
          if (params.cwd === "/tmp/alpha-wt") {
            return {
              cwd: "/tmp/alpha-wt",
              repoRoot: "/tmp/alpha-wt",
              statusLines: [" M wt-only.txt"],
              diffLines: [{ kind: "+", text: "+WT_SENTINEL" }],
              truncated: false,
            };
          }
          return { cwd: params.cwd, repoRoot: params.cwd, statusLines: [], diffLines: [], truncated: false };
        }
        return {};
      };

      const { view: v24, cx: cx24 } = mountView("keep-diff");
      try {
        // QA-02a: initial mount Frame 0 shows loading and never flashes diff.clean
        const resolveAlphaInit = setDeferred("local::/tmp/alpha");
        const frame0Txt = collectText(v24.render(cx24)).join("\n");
        assert.ok(frame0Txt.includes(core.t("diff.loading")), "QA-02: Frame 0 shows diff.loading before refresh runs");
        assert.ok(!frame0Txt.includes(core.t("diff.clean")), "QA-02: Frame 0 must not flash diff.clean");
        await flushAsync();
        const midInitTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(midInitTxt.includes(core.t("diff.loading")), "QA-02: still loading while initial fs.diff is pending");
        resolveAlphaInit({
          cwd: "/tmp/alpha",
          repoRoot: "/tmp/alpha",
          statusLines: [" M alpha-only.txt"],
          diffLines: [{ kind: "+", text: "+ALPHA_SENTINEL" }],
          truncated: true,
        });
        await flushAsync();
        const loadedATxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          loadedATxt.includes("/tmp/alpha") &&
            loadedATxt.includes("alpha-only.txt") &&
            loadedATxt.includes("+ALPHA_SENTINEL") &&
            loadedATxt.includes(core.t("diff.truncatedNotice")),
          "QA-01 setup: Path A diff + truncated notice loaded"
        );

        // QA-01: Path A -> Path B clears old rows/truncated immediately on Frame 0 and mid-flight
        host.spaces = [
          ...savedSpaces24,
          {
            id: "sp-wt",
            name: "alpha-wt",
            folder: "/tmp/alpha-wt",
            machine: null,
            active: true,
            tabs: [{ id: "tb-wt", index: 1, name: "WT", named: true, active: true, settled: false }],
          },
        ];
        host.panes = [
          ...savedPanes24,
          { pane: "p-wt", tab: "tb-wt", terminal: "term-wt", status: "idle", cwd: "/tmp/alpha-wt", program: "claude" },
        ];
        host.terminals = [...savedTerms24, { address: "term-wt", status: "idle", turn: 1 }];
        host.agents = [...savedAgents24, { address: "term-wt", status: "idle" }];
        host.focused = { space: "sp-wt", tab: "tb-wt", pane: "p-wt" };

        const resolveWt = setDeferred("local::/tmp/alpha-wt");
        const bFrame0Tree = v24.render(cx24);
        const bFrame0Txt = collectText(bFrame0Tree).join("\n");
        assert.ok(bFrame0Txt.includes("/tmp/alpha-wt"), "QA-01: Frame 0 header switches to Path B");
        assert.ok(bFrame0Txt.includes(core.t("diff.loading")), "QA-01: Frame 0 shows diff.loading on path switch");
        assert.ok(
          !bFrame0Txt.includes("alpha-only.txt") &&
            !bFrame0Txt.includes("+ALPHA_SENTINEL") &&
            !bFrame0Txt.includes(core.t("diff.truncatedNotice")) &&
            !bFrame0Txt.includes(core.t("diff.clean")) &&
            !collectIds(bFrame0Tree).includes("diff-hdr-files"),
          "QA-01: Frame 0 must not render previous path rows or truncated banner"
        );
        await flushAsync();
        const bInFlightTree = v24.render(cx24);
        const bInFlightTxt = collectText(bInFlightTree).join("\n");
        assert.ok(
          bInFlightTxt.includes("/tmp/alpha-wt") &&
            bInFlightTxt.includes(core.t("diff.loading")) &&
            !bInFlightTxt.includes("alpha-only.txt") &&
            !bInFlightTxt.includes("+ALPHA_SENTINEL") &&
            !bInFlightTxt.includes(core.t("diff.truncatedNotice")) &&
            !bInFlightTxt.includes(core.t("diff.clean")),
          "QA-01: In-flight Path B shows diff.loading and zero Path A rows"
        );
        resolveWt({
          cwd: "/tmp/alpha-wt",
          repoRoot: "/tmp/alpha-wt",
          statusLines: [" M wt-only.txt"],
          diffLines: [{ kind: "+", text: "+WT_SENTINEL" }],
          truncated: false,
        });
        await flushAsync();
        const bLoadedTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          bLoadedTxt.includes("wt-only.txt") &&
            bLoadedTxt.includes("+WT_SENTINEL") &&
            !bLoadedTxt.includes("alpha-only.txt") &&
            !bLoadedTxt.includes(core.t("diff.loading")),
          "QA-01: Path B diff renders cleanly after resolve"
        );

        // QA-08 (Healthy control): same-location refresh keeps existing rows visible (no loading flash)
        const resolveWtRefresh = setDeferred("local::/tmp/alpha-wt");
        clickElement(v24.render(cx24), "diff-refresh");
        await flushAsync();
        const sameLocInFlightTree = v24.render(cx24);
        const sameLocInFlightTxt = collectText(sameLocInFlightTree).join("\n");
        assert.ok(
          sameLocInFlightTxt.includes("wt-only.txt") &&
            sameLocInFlightTxt.includes("+WT_SENTINEL") &&
            !sameLocInFlightTxt.includes(core.t("diff.loading")) &&
            collectIds(sameLocInFlightTree).includes("keep-diff-patch"),
          "QA-08: same-location refresh preserves existing rows without diff.loading flash"
        );
        resolveWtRefresh({
          cwd: "/tmp/alpha-wt",
          repoRoot: "/tmp/alpha-wt",
          statusLines: [" M wt-v2.txt"],
          diffLines: [{ kind: "+", text: "+WT_V2" }],
          truncated: false,
        });
        await flushAsync();
        const sameLocDoneTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          sameLocDoneTxt.includes("wt-v2.txt") && sameLocDoneTxt.includes("+WT_V2"),
          "QA-08: same-location refresh updates diff on resolve"
        );

        // QA-03: cwd -> null clears rows, error, truncated, and stops watcher without diff.loading or diff.clean
        const preNullCancel = stats.watchCanceled;
        host.spaces = [
          {
            id: "sp-empty",
            name: "No project",
            folder: "",
            machine: null,
            active: true,
            tabs: [{ id: "tb-empty", index: 1, name: "Scratch", named: true, active: true, settled: false }],
          },
        ];
        host.panes = [{ pane: "p-empty", tab: "tb-empty", terminal: "term-empty", status: "idle", cwd: "" }];
        host.terminals = [{ address: "term-empty", status: "idle", turn: 1 }];
        host.agents = [{ address: "term-empty", status: "idle" }];
        host.focused = { space: "sp-empty", tab: "tb-empty", pane: "p-empty" };
        const nullFrame0Txt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          nullFrame0Txt.includes(core.t("diff.noWorkspace")) &&
            !nullFrame0Txt.includes("wt-v2.txt") &&
            !nullFrame0Txt.includes(core.t("diff.loading")) &&
            !nullFrame0Txt.includes(core.t("diff.clean")),
          "QA-03: cwd -> null clears rows immediately on Frame 0"
        );
        assert.ok(stats.watchCanceled > preNullCancel, "QA-03: cwd -> null stops previous watcher");
        await flushAsync();
        const nullPostTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          nullPostTxt.includes(core.t("diff.noWorkspace")) &&
            !nullPostTxt.includes(core.t("diff.loading")) &&
            !nullPostTxt.includes(core.t("diff.clean")),
          "QA-03: cwd -> null does not show diff.loading or diff.clean after refresh"
        );

        // QA-04: Error on Path A -> switch to Path B clears error; Error -> Retry on Path A shows diff.loading
        host.spaces = [
          {
            id: "sp-err",
            name: "err",
            folder: "/tmp/err-repo",
            machine: null,
            active: true,
            tabs: [{ id: "tb-err", index: 1, name: "Err", named: true, active: true, settled: false }],
          },
          {
            id: "sp-ok",
            name: "ok",
            folder: "/tmp/ok-repo",
            machine: null,
            active: false,
            tabs: [{ id: "tb-ok", index: 1, name: "Ok", named: true, active: true, settled: false }],
          },
        ];
        host.panes = [
          { pane: "p-err", tab: "tb-err", terminal: "term-err", status: "idle", cwd: "/tmp/err-repo" },
          { pane: "p-ok", tab: "tb-ok", terminal: "term-ok", status: "idle", cwd: "/tmp/ok-repo" },
        ];
        host.terminals = [
          { address: "term-err", status: "idle", turn: 1 },
          { address: "term-ok", status: "idle", turn: 1 },
        ];
        host.agents = [
          { address: "term-err", status: "idle" },
          { address: "term-ok", status: "idle" },
        ];
        host.focused = { space: "sp-err", tab: "tb-err", pane: "p-err" };
        const resolveErrA = setDeferred("local::/tmp/err-repo");
        v24.render(cx24);
        await flushAsync();
        resolveErrA({ cwd: "/tmp/err-repo", repoRoot: null, statusLines: [], diffLines: [], error: "git failed on A" });
        await flushAsync();
        const errATxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(errATxt.includes("git failed on A"), "QA-04: error banner shown for errored repo");

        // Retry on errored Path A shows diff.loading (not error, not diff.clean) while in flight
        const resolveRetryA = setDeferred("local::/tmp/err-repo");
        clickElement(v24.render(cx24), "diff-retry");
        await flushAsync();
        const retryInFlightTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          retryInFlightTxt.includes(core.t("diff.loading")) &&
            !retryInFlightTxt.includes("git failed on A") &&
            !retryInFlightTxt.includes(core.t("diff.clean")),
          "QA-04: retrying errored location shows diff.loading while pending"
        );
        resolveRetryA({
          cwd: "/tmp/err-repo",
          repoRoot: null,
          statusLines: [],
          diffLines: [],
          error: "git failed on A",
        });
        await flushAsync();
        assert.ok(collectText(v24.render(cx24)).join("\n").includes("git failed on A"));

        // Switch from errored A -> pending B clears error immediately
        host.focused = { space: "sp-ok", tab: "tb-ok", pane: "p-ok" };
        const resolveOkB = setDeferred("local::/tmp/ok-repo");
        const okFrame0Txt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          okFrame0Txt.includes("/tmp/ok-repo") &&
            okFrame0Txt.includes(core.t("diff.loading")) &&
            !okFrame0Txt.includes("git failed on A") &&
            !okFrame0Txt.includes(core.t("diff.clean")),
          "QA-04: switching away from errored path clears error immediately"
        );
        resolveOkB({
          cwd: "/tmp/ok-repo",
          repoRoot: "/tmp/ok-repo",
          statusLines: [" M ok.ts"],
          diffLines: [{ kind: "+", text: "+OK_LINE" }],
          truncated: false,
        });
        await flushAsync();

        // QA-04b: Loaded rows on Path A -> refresh fails with error -> old rows cleared, retry shows loading
        const resolveAForErr = setDeferred("local::/tmp/ok-repo");
        clickElement(v24.render(cx24), "diff-refresh");
        await flushAsync();
        resolveAForErr({ cwd: "/tmp/ok-repo", repoRoot: null, statusLines: [], diffLines: [], error: "refresh boom" });
        await flushAsync();
        const errAfterLoadTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          errAfterLoadTxt.includes("refresh boom") &&
            !errAfterLoadTxt.includes("ok.ts") &&
            !errAfterLoadTxt.includes(core.t("diff.clean")),
          "QA-04b: refresh error clears prior loaded rows and shows error banner"
        );
        const resolveRetryAfterLoad = setDeferred("local::/tmp/ok-repo");
        clickElement(v24.render(cx24), "diff-retry");
        await flushAsync();
        const retryAfterLoadTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          retryAfterLoadTxt.includes(core.t("diff.loading")) &&
            !retryAfterLoadTxt.includes("refresh boom") &&
            !retryAfterLoadTxt.includes("ok.ts"),
          "QA-04b: retry after refresh error shows diff.loading"
        );
        resolveRetryAfterLoad({
          cwd: "/tmp/ok-repo",
          repoRoot: "/tmp/ok-repo",
          statusLines: [" M ok.ts"],
          diffLines: [{ kind: "+", text: "+OK_LINE" }],
          truncated: false,
        });
        await flushAsync();

        // QA-05: Out-of-order slow B -> fast C does not overwrite C or cancel C's watcher
        host.spaces = [
          {
            id: "sp-b",
            name: "b",
            folder: "/tmp/beta",
            machine: null,
            active: false,
            tabs: [{ id: "tb-b", index: 1, name: "B", named: true, active: true, settled: false }],
          },
          {
            id: "sp-c",
            name: "c",
            folder: "/tmp/gamma",
            machine: null,
            active: true,
            tabs: [{ id: "tb-c", index: 1, name: "C", named: true, active: true, settled: false }],
          },
        ];
        host.panes = [
          { pane: "p-b", tab: "tb-b", terminal: "term-b", status: "idle", cwd: "/tmp/beta" },
          { pane: "p-c", tab: "tb-c", terminal: "term-c", status: "idle", cwd: "/tmp/gamma" },
        ];
        host.terminals = [
          { address: "term-b", status: "idle", turn: 1 },
          { address: "term-c", status: "idle", turn: 1 },
        ];
        host.agents = [
          { address: "term-b", status: "idle" },
          { address: "term-c", status: "idle" },
        ];
        host.focused = { space: "sp-b", tab: "tb-b", pane: "p-b" };
        const resolveSlowB = setDeferred("local::/tmp/beta");
        v24.render(cx24);
        await flushAsync(); // starts fs.diff for /tmp/beta

        // Now switch to /tmp/gamma and resolve fast
        host.focused = { space: "sp-c", tab: "tb-c", pane: "p-c" };
        const resolveFastC = setDeferred("local::/tmp/gamma");
        v24.render(cx24);
        await flushAsync();
        const preWatcherCreatedC = stats.watchCreated;
        resolveFastC({
          cwd: "/tmp/gamma",
          repoRoot: "/tmp/gamma",
          statusLines: [" M gamma.ts"],
          diffLines: [{ kind: "+", text: "+GAMMA_LINE" }],
          truncated: false,
        });
        await flushAsync();
        assert.ok(stats.watchCreated > preWatcherCreatedC, "QA-05: Path C started its watchFolder watcher");
        const preStaleBCancel = stats.watchCanceled;

        // Resolve stale B late with different repoRoot
        resolveSlowB({
          cwd: "/tmp/beta",
          repoRoot: "/tmp/beta",
          statusLines: [" M beta.ts"],
          diffLines: [{ kind: "+", text: "+BETA_LINE" }],
          truncated: false,
        });
        await flushAsync();
        const afterStaleBTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          afterStaleBTxt.includes("/tmp/gamma") &&
            afterStaleBTxt.includes("gamma.ts") &&
            afterStaleBTxt.includes("+GAMMA_LINE") &&
            !afterStaleBTxt.includes("beta.ts"),
          "QA-05: stale B resolution does not overwrite C rows"
        );
        assert.equal(
          stats.watchCanceled,
          preStaleBCancel,
          "QA-05: stale B finishing must NOT cancel Path C's active watcher"
        );

        // QA-05b: C -> B (pending) -> back to C ignores late B resolution
        host.focused = { space: "sp-b", tab: "tb-b", pane: "p-b" };
        const resolvePendingB2 = setDeferred("local::/tmp/beta");
        v24.render(cx24);
        await flushAsync();
        host.focused = { space: "sp-c", tab: "tb-c", pane: "p-c" };
        const resolveBackC = setDeferred("local::/tmp/gamma");
        const backCFrame0 = collectText(v24.render(cx24)).join("\n");
        assert.ok(backCFrame0.includes("/tmp/gamma") && backCFrame0.includes(core.t("diff.loading")));
        await flushAsync();
        resolveBackC({
          cwd: "/tmp/gamma",
          repoRoot: "/tmp/gamma",
          statusLines: [" M gamma-back.ts"],
          diffLines: [{ kind: "+", text: "+GAMMA_BACK" }],
          truncated: false,
        });
        await flushAsync();
        resolvePendingB2({
          cwd: "/tmp/beta",
          repoRoot: "/tmp/beta",
          statusLines: [" M beta-late.ts"],
          diffLines: [{ kind: "+", text: "+BETA_LATE" }],
          truncated: false,
        });
        await flushAsync();
        const backCTxt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          backCTxt.includes("gamma-back.ts") && !backCTxt.includes("beta-late.ts"),
          "QA-05b: returning to C ignores late B response"
        );

        // QA-05c: activeLoc() changes mid-flight BEFORE next render() runs
        const resolveMidC = setDeferred("local::/tmp/gamma");
        clickElement(v24.render(cx24), "diff-refresh");
        await flushAsync();
        host.focused = { space: "sp-b", tab: "tb-b", pane: "p-b" };
        const resolveMidB = setDeferred("local::/tmp/beta");
        resolveMidC({
          cwd: "/tmp/gamma",
          repoRoot: "/tmp/gamma",
          statusLines: [" M gamma-stale-mid.ts"],
          diffLines: [{ kind: "+", text: "+GAMMA_STALE_MID" }],
          truncated: false,
        });
        await flushAsync();
        const midBFrame0 = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          midBFrame0.includes("/tmp/beta") &&
            midBFrame0.includes(core.t("diff.loading")) &&
            !midBFrame0.includes("gamma-stale-mid.ts"),
          "QA-05c: mid-flight location change before render() discards stale response"
        );
        resolveMidB({
          cwd: "/tmp/beta",
          repoRoot: "/tmp/beta",
          statusLines: [" M beta-clean.ts"],
          diffLines: [{ kind: "+", text: "+BETA_CLEAN" }],
          truncated: false,
        });
        await flushAsync();

        // QA-06: Same cwd, machine switch (local:/srv/app -> gpu-box:/srv/app -> peer-b:/srv/app)
        host.spaces = [
          {
            id: "sp-loc",
            name: "app",
            folder: "/srv/app",
            machine: null,
            active: true,
            tabs: [{ id: "tb-loc", index: 1, name: "Loc", named: true, active: true, settled: false }],
          },
          {
            id: "sp-rem",
            name: "app",
            folder: "/srv/app",
            machine: "gpu-box",
            active: false,
            tabs: [{ id: "tb-rem", index: 1, name: "Rem", named: true, active: true, settled: false }],
          },
        ];
        host.panes = [
          { pane: "p-loc", tab: "tb-loc", terminal: "term-loc", status: "idle", cwd: "/srv/app" },
          { pane: "p-rem", tab: "tb-rem", terminal: "term-rem", status: "idle", cwd: "/srv/app" },
        ];
        host.terminals = [
          { address: "term-loc", status: "idle", turn: 1 },
          { address: "term-rem", status: "idle", turn: 1, machine: "gpu-box" },
        ];
        host.agents = [
          { address: "term-loc", status: "idle" },
          { address: "term-rem", status: "idle" },
        ];
        host.focused = { space: "sp-loc", tab: "tb-loc", pane: "p-loc" };
        const resolveLocApp = setDeferred("local::/srv/app");
        v24.render(cx24);
        await flushAsync();
        resolveLocApp({
          cwd: "/srv/app",
          repoRoot: "/srv/app",
          statusLines: [" M local-app.ts"],
          diffLines: [{ kind: "+", text: "+LOCAL_APP" }],
          truncated: false,
        });
        await flushAsync();
        assert.ok(collectText(v24.render(cx24)).join("\n").includes("local-app.ts"));

        const preRemoteSwitchCancel = stats.watchCanceled;
        host.focused = { space: "sp-rem", tab: "tb-rem", pane: "p-rem" };
        const resolveRemApp = setDeferred("gpu-box::/srv/app");
        const remFrame0Txt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          remFrame0Txt.includes("@gpu-box") &&
            remFrame0Txt.includes("/srv/app") &&
            remFrame0Txt.includes(core.t("diff.loading")) &&
            !remFrame0Txt.includes("local-app.ts") &&
            !remFrame0Txt.includes("+LOCAL_APP"),
          "QA-06: same-cwd machine switch clears previous machine rows on Frame 0"
        );
        assert.ok(stats.watchCanceled > preRemoteSwitchCancel, "QA-06: switching to remote stops local watcher");
        resolveRemApp({
          cwd: "/srv/app",
          repoRoot: "/srv/app",
          statusLines: [" M remote-app.ts"],
          diffLines: [{ kind: "+", text: "+REMOTE_APP" }],
          truncated: false,
        });
        await flushAsync();
        assert.ok(collectText(v24.render(cx24)).join("\n").includes("remote-app.ts"));

        // QA-07: Hidden panel -> switch path -> reopen shows loading (no stale rows) + checking() safety
        resetLayout({ panelHidden: true });
        assert.deepEqual(collectIds(v24.render(cx24)), []);
        host.focused = { space: "sp-loc", tab: "tb-loc", pane: "p-loc" };
        const resolveReopen = setDeferred("local::/srv/app");
        resetLayout({ panelHidden: false });
        const reopenFrame0Txt = collectText(v24.render(cx24)).join("\n");
        assert.ok(
          reopenFrame0Txt.includes("/srv/app") &&
            reopenFrame0Txt.includes(core.t("diff.loading")) &&
            !reopenFrame0Txt.includes("remote-app.ts"),
          "QA-07: reopening panel on a new location shows loading with zero stale rows"
        );
        resolveReopen({ cwd: "/srv/app", repoRoot: null, statusLines: [], diffLines: [] });
        await flushAsync();

        // QA-02b: checking() === true does not call RPC or crash or start watcher
        const { view: chkView, cx: chkCx } = mountView("keep-diff");
        const preChkWatches = stats.watchCreated;
        host.checking = true;
        const chkIds = collectIds(chkView.render(chkCx));
        assert.ok(chkIds.includes("panel-diff-anim"), "QA-02b: checking() renders keep-diff structure cleanly");
        assert.equal(stats.watchCreated, preChkWatches, "QA-02b: checking() creates zero watchers");
        chkView.close?.();
      } finally {
        v24.close?.();
        host.spaces = savedSpaces24;
        host.panes = savedPanes24;
        host.terminals = savedTerms24;
        host.agents = savedAgents24;
        host.focused = savedFocused24;
        host.checking = savedChecking24;
        resetLayout();
      }
    }
  } finally {
    core.stopDaemonSync({ disconnect: true });
    core.clearToast();
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
  }
}

// --- (8) keep-files explorer & keep-file-viewer: pagination, filter, main-stage open, race & _closed zero-leak guards ---
{
  const tmpFilesDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-files-"));
  fs.mkdirSync(path.join(tmpFilesDir, "subdir"));
  fs.writeFileSync(path.join(tmpFilesDir, "subdir", "nested.txt"), "nested");
  for (let i = 0; i < 130; i++)
    fs.writeFileSync(path.join(tmpFilesDir, `file-${String(i).padStart(3, "0")}.js`), `const x = ${i};\n`);
  const savedFilesLayout = host.layout;
  try {
    host.spaces[0].folder = tmpFilesDir;
    host.panes[0].cwd = tmpFilesDir;
    host.home = path.dirname(tmpFilesDir);
    host.readTextFileImpl = async (p) => (p.endsWith(".js") ? "const hello = 1;" : null);
    core.stopDaemonSync({ disconnect: true });
    core.clearToast();
    host.shared.delete("keep.fileStage");
    await flushAsync();
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.files") {
        const dir = params.path === "~" ? host.home : params.path;
        if (!fs.existsSync(dir))
          return { cwd: dir, entries: [], total: 0, hasMore: false, partial: false, error: "Not found" };
        const ents = fs.readdirSync(dir, { withFileTypes: true });
        const dirs = ents
          .filter((e) => e.isDirectory())
          .map((e) => `${e.name}/`)
          .sort();
        const files = ents
          .filter((e) => !e.isDirectory())
          .map((e) => e.name)
          .sort();
        const all = [...dirs, ...files].filter(
          (name) => !params.query || name.toLowerCase().includes(String(params.query).toLowerCase())
        );
        const off = params.offset || 0;
        const lim = params.limit || 120;
        const slice = all.slice(off, off + lim);
        return {
          cwd: fs.realpathSync(dir),
          entries: slice,
          total: all.length,
          hasMore: off + slice.length < all.length,
          partial: false,
          error: null,
        };
      }
      return {};
    };

    resetLayout({ panelTab: "files" });
    const { view, cx } = mountView("keep-files");
    const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
    view.render(cx);
    await flushAsync();
    let tree = view.render(cx);
    assert.equal(view.hasMore, true, "keep-files paginates > 120 files");
    await view.loadMore(cx);
    tree = view.render(cx);
    assert.equal(view.entries.length, 131);

    // Filter narrows entries live & Clear resets
    view.filterInput.set_value("file-042");
    view.filterInput.emit("change", {}, cx);
    tree = view.render(cx);
    assert.equal(findById(tree, "keep-files-list").node._meta.props.count, 1, "filter narrows virtual list");
    clickElement(tree, "files-filter-clear");
    assert.equal(view.filterQuery, "", "clear resets file filter");

    // Clicking a file opens it in main file stage as a preview tab, and keep-file-viewer renders EditorState
    const listNode = findById(view.render(cx), "keep-files-list").node;
    assert.ok(listNode?._meta?.handlers?.item_click, "v_virtual_list item_click wired");
    listNode._meta.handlers.item_click("file-000.js", cx);
    const stageAfterOpen = core.getThreadFileStage("tb1");
    assert.equal(stageAfterOpen.mode, "split", "opening a file switches terminal_full -> split");
    assert.equal(stageAfterOpen.files.length, 1);
    assert.equal(stageAfterOpen.files[0].preview, true, "single click opens as preview tab");
    fv.render(fvCx);
    await flushAsync();
    assert.ok(fv.editorState, "keep-file-viewer creates EditorState for opened file");
    const fvTexts = collectText(fv.render(fvCx));
    assert.ok(fvTexts.includes("file-000.js"), "keep-file-viewer tab bar preserves exact filename case");

    clickElement(fv.render(fvCx), "fv-tab-close-right-0");
    assert.equal(core.getThreadFileStage("tb1").files.length, 0);
    fv.render(fvCx);
    await flushAsync();
    assert.equal(fv.editorState, null, "Closing last tab returns viewer inactive and releases EditorState");

    clickElement(view.render(cx), "files-up");
    clickElement(view.render(cx), "files-refresh");
    await flushAsync();
    view.close();
    fv.close();

    // Closing keep-file-viewer while loadDoc read is in flight must not create/leak EditorState
    let resolveLateRead;
    host.readTextFileImpl = () =>
      new Promise((res) => {
        resolveLateRead = res;
      });
    core.openFileInStage("tb1", {
      path: `${tmpFilesDir}/file-000.js`,
      name: "file-000.js",
      machine: null,
      preview: true,
    });
    const { view: fvClosed, cx: fvClosedCx } = mountView("keep-file-viewer", { slot: "right" });
    const preEditorCreated = stats.editorCreated;
    fvClosed.render(fvClosedCx);
    fvClosed.close();
    assert.equal(fvClosed._closed, true, "keep-file-viewer close() marks _closed=true");
    resolveLateRead?.("const late = 1;");
    await flushAsync();
    assert.equal(
      stats.editorCreated,
      preEditorCreated,
      "Closed keep-file-viewer ignores late loadDoc resolution without creating EditorState"
    );
    assert.equal(fvClosed.editorState, null);

    // Late remote loadDoc resolution after switching to another file must not overwrite/leak EditorState
    let resolveFallback;
    let fallbackCall = 0;
    host.readTextFileImpl = (fpath) => {
      fallbackCall++;
      if (fallbackCall === 1) {
        return new Promise((res) => {
          resolveFallback = res;
        });
      }
      return Promise.resolve(`new content for ${fpath}`);
    };
    const { view: raceFv, cx: raceFvCx } = mountView("keep-file-viewer", { slot: "right" });
    const firstPromise = raceFv.loadDoc("primary", {
      path: "/srv/a/same.ts",
      name: "same.ts",
      machine: "peer-a",
      line: null,
      column: null,
      revealNonce: 0,
      preview: false,
    });
    await flushAsync();
    await raceFv.loadDoc("primary", {
      path: `${tmpFilesDir}/same.ts`,
      name: "same.ts",
      machine: null,
      line: null,
      column: null,
      revealNonce: 0,
      preview: false,
    });
    assert.ok(raceFv.editorState, "new loadDoc EditorState created");
    const preStaleCreated = stats.editorCreated;
    resolveFallback?.("STALE PEER CONTENT");
    await firstPromise;
    await flushAsync();
    assert.equal(stats.editorCreated, preStaleCreated, "stale loadDoc fallback creates zero extra EditorState");
    raceFv.close();
  } finally {
    core.stopDaemonSync({ disconnect: true });
    core.clearToast();
    host.shared.delete("keep.fileStage");
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
    host.spaces[0].folder = "/tmp/alpha";
    host.panes[0].cwd = "/tmp/alpha";
    host.home = "/Users/tester";
    host.readTextFileImpl = async () => "line 1\nline 2";
    host.layout = savedFilesLayout;
    fs.rmSync(tmpFilesDir, { recursive: true, force: true });
  }
}

// --- (8b) keep-files drag_paths & keep-file-viewer: indent detection, soft wrap, Markdown, Find, Escape ---
{
  const repo = "/srv/repo";
  const files = {
    [`${repo}/a b.py`]: "def f():\n    if x:\n        return 1\n    return 2\n",
    [`${repo}/tabs.go`]: "func f() {\n\tif x {\n\t\treturn\n\t}\n}\n",
    [`${repo}/plain.txt`]: "no indentation here\n",
    [`${repo}/deref.c`]:
      '/*\n * Doc.\n *\n * More.\n */\nint g; /* inline\n * a\n * b\n */ // see /* not a block\nchar *u = "http://x"; /* real\n * c\n * d\n */\nvoid f(int *ptr) {\n    * ptr = 0;\n}\n',
    [`${repo}/tmpl.js`]: "const s = `\n/* not a comment\n`;\nfunction f() {\n    return 1;\n}\n",
    [`${repo}/README.md`]: "# Title\n\n![badge](https://example.com/b.svg)\n",
    [`${repo}/huge.md`]: `# Big\n\n${"x".repeat(200001)}`,
    [`${repo}/hangul.md`]: `# 한글\n\n${"가".repeat(70000)}`,
  };
  const savedFolder = host.spaces[0].folder;
  const savedPaneCwd = host.panes[0].cwd;
  host.spaces[0].folder = repo;
  host.panes[0].cwd = repo;
  host.readTextFileImpl = async (p) => files[p] ?? null;
  core.stopDaemonSync({ disconnect: true });
  host.shared.delete("keep.fileStage");
  await flushAsync();
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "fs.files") {
      return { cwd: repo, entries: ["docs/", "a b.py", "README.md"], total: 3, hasMore: false, partial: false };
    }
    return { error: "daemon read unavailable" };
  };
  const keyCx = () => makeCx();
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const openInStageAndRender = async (fv, fvCx, name) => {
    core.openFileInStage("tb1", { path: `${repo}/${name}`, name, machine: null, preview: false });
    fv.render(fvCx);
    await flushAsync();
    return fv.render(fvCx);
  };
  const pressEscapeViewer = (fv, fvCx) => {
    const root = findById(fv.render(fvCx), "keep-file-viewer-right").node;
    assert.ok(root?._meta?.handlers?.keydown, "viewer root handles keys");
    const kcx = keyCx();
    root._meta.handlers.keydown({ key: "escape", keystroke: "escape", modifiers: {} }, kcx);
    return kcx;
  };
  try {
    resetLayout({ panelTab: "files" });
    const { view, cx } = mountView("keep-files");
    const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
    view.render(cx);
    await flushAsync();
    let tree = view.render(cx);

    // File and folder rows in explorer remain native drag sources carrying absolute paths and machine.
    assert.deepEqual(plain(findById(tree, `files-row-:${repo}/a b.py`).node._meta.props.drag_paths), [
      [`${repo}/a b.py`],
      { on: null },
    ]);
    assert.deepEqual(plain(findById(tree, `files-row-:${repo}/docs/`).node._meta.props.drag_paths), [
      [`${repo}/docs`],
      { on: null },
    ]);
    view.machine = "peer-a";
    tree = view.render(cx);
    assert.deepEqual(plain(findById(tree, `files-row-peer-a:${repo}/README.md`).node._meta.props.drag_paths), [
      [`${repo}/README.md`],
      { on: "peer-a" },
    ]);
    view.machine = null;
    const savedMachines = host.machines;
    for (const alias of ["local", "all"]) {
      host.machines = [...savedMachines, { name: alias, status: "connected", layout: "ready" }];
      tree = view.render(cx);
      assert.equal(findById(tree, `files-row-:${repo}/README.md`).node._meta.props.drag_paths, undefined);
    }
    host.machines = savedMachines;
    const savedTerminals = host.terminals;
    host.terminals = [...savedTerminals, { address: "local/t9", status: "idle" }];
    tree = view.render(cx);
    assert.equal(findById(tree, `files-row-:${repo}/README.md`).node._meta.props.drag_paths, undefined);
    host.terminals = savedTerminals;

    // Defer machine switch until listing commits
    let releaseListing;
    host.rpcHandler = async (method) => {
      if (method !== "fs.files") return { error: "daemon read unavailable" };
      await new Promise((res) => {
        releaseListing = res;
      });
      return { cwd: "/srv/peer", entries: ["remote.txt"], total: 1, hasMore: false, partial: false };
    };
    const savedActiveLoc = view.activeLoc;
    view.activeLoc = () => ({ cwd: "/srv/peer", on: "peer-b" });
    const switching = view.loadFiles(null, cx);
    await flushAsync();
    tree = view.render(cx);
    assert.deepEqual(plain(findById(tree, `files-row-:${repo}/a b.py`).node?._meta.props.drag_paths), [
      [`${repo}/a b.py`],
      { on: null },
    ]);
    releaseListing();
    await switching;
    view.activeLoc = savedActiveLoc;
    view.close();

    // Indent unit follows file in keep-file-viewer
    await openInStageAndRender(fv, fvCx, "a b.py");
    const pyEditor = fv.editorState;
    assert.equal(pyEditor.opts.soft_wrap, true);
    assert.equal("tab_size" in pyEditor.opts, false);
    assert.deepEqual(pyEditor.calls, [["set_tab_size", 4, false]]);
    await openInStageAndRender(fv, fvCx, "tabs.go");
    assert.equal(pyEditor.released, true, "switching files releases the previous editor");
    assert.deepEqual(fv.editorState.calls, [["set_tab_size", 4, true]], "tab-indented files use hard tabs");
    await openInStageAndRender(fv, fvCx, "plain.txt");
    assert.deepEqual(fv.editorState.calls, [["set_tab_size", 2, false]], "no indentation keeps editor default");
    await openInStageAndRender(fv, fvCx, "deref.c");
    assert.deepEqual(fv.editorState.calls, [["set_tab_size", 4, false]]);
    await openInStageAndRender(fv, fvCx, "tmpl.js");
    assert.deepEqual(fv.editorState.calls, [["set_tab_size", 4, false]]);
    await openInStageAndRender(fv, fvCx, "plain.txt");

    // Soft wrap toggles live & persists
    let fvTree = fv.render(fvCx);
    assert.equal(findById(fvTree, "fv-md-toggle-right").node, null, "non-Markdown files have no render toggle");
    const plainEditor = fv.editorState;
    clickElement(fvTree, "fv-wrap-toggle-right");
    assert.equal(fv.editorState, plainEditor);
    assert.deepEqual(plainEditor.calls.at(-1), ["set_soft_wrap", false]);
    await openInStageAndRender(fv, fvCx, "a b.py");
    assert.equal(fv.editorState.opts.soft_wrap, false);

    // Inline Find searches text and jumps across matches, Esc closes Find first then returns focus
    clickElement(fv.render(fvCx), "fv-find-toggle-right");
    assert.equal(fv.findOpen, true);
    fv.findInput.set_value("return");
    fv.findInput.emit("change", {}, fvCx);
    fvTree = fv.render(fvCx);
    assert.ok(collectText(fvTree).includes("1/2"), "Find displays match counter 1/2");
    clickElement(fvTree, "fv-find-next-right");
    assert.ok(collectText(fv.render(fvCx)).includes("2/2"), "Find next steps to 2/2");
    pressEscapeViewer(fv, fvCx);
    assert.equal(fv.findOpen, false, "First Escape closes find bar without closing file");
    clickElement(fv.render(fvCx), "fv-wrap-toggle-right");
    assert.deepEqual(fv.editorState.calls.at(-1), ["set_soft_wrap", true]);

    // Escape returns focus to focused terminal
    const savedFocused = host.focused;
    host.focused = { space: "sp1", tab: "tb1", pane: "p4", terminal: "term4", shown: "term9" };
    const runsAt = host.runs.length;
    pressEscapeViewer(fv, fvCx);
    assert.deepEqual(plain(host.runs.slice(runsAt)), [
      { cmd: "terminal.show", args: { terminal: "term9", pane: "p4" } },
    ]);
    assert.equal(core.getThreadFileStage("tb1").focus, "terminal");
    host.focused = savedFocused;

    // Markdown opens as source until user toggles preview
    await openInStageAndRender(fv, fvCx, "README.md");
    fvTree = fv.render(fvCx);
    assert.equal(fv.primaryDoc.previewMarkdown, true);
    assert.equal(findById(fvTree, `fv-md-fv-body-primary-right-${fv._primaryGen}`).node, null);
    clickElement(fvTree, "fv-md-toggle-right");
    fvTree = fv.render(fvCx);
    const md = findById(fvTree, `fv-md-fv-body-primary-right-${fv._primaryGen}`).node;
    assert.equal(md?._meta?.tag, "TextView");
    assert.equal(md._meta.props.markdown, files[`${repo}/README.md`]);
    assert.equal(findById(fvTree, "fv-wrap-toggle-right").node, null);

    await openInStageAndRender(fv, fvCx, "huge.md");
    assert.equal(fv.primaryDoc.previewMarkdown, false);
    await openInStageAndRender(fv, fvCx, "hangul.md");
    assert.equal(fv.primaryDoc.previewMarkdown, false);
    fv.close();

    // herdr-app 0.1.17 legacy EditorState
    MockEditorState.legacy = true;
    const { view: oldFv, cx: oldFvCx } = mountView("keep-file-viewer", { slot: "right" });
    await openInStageAndRender(oldFv, oldFvCx, "a b.py");
    const oldEditor = oldFv.editorState;
    assert.ok(oldEditor);
    clickElement(oldFv.render(oldFvCx), "fv-wrap-toggle-right");
    assert.equal(oldEditor.released, true, "0.1.17 soft-wrap toggle rebuilds editor");
    assert.equal(oldFv.editorState.opts.soft_wrap, false);
    clickElement(oldFv.render(oldFvCx), "fv-wrap-toggle-right");
    oldFv.close();
  } finally {
    MockEditorState.legacy = false;
    core.stopDaemonSync({ disconnect: true });
    host.shared.delete("keep.fileStage");
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
    host.spaces[0].folder = savedFolder;
    host.panes[0].cwd = savedPaneCwd;
    host.readTextFileImpl = async () => "line 1\nline 2";
  }
}

// --- (8c) terminal file links: keep_links parsing, link.js routes to file-stage on keep layout and panel fallback elsewhere ---
{
  const plain = (v) => (v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v);
  const L = new Proxy(linksMod, {
    get: (mod, key) => (typeof mod[key] === "function" ? (...args) => plain(mod[key](...args)) : mod[key]),
  });
  assert.equal(L.stripLinkSuffix("src/main.rs:12:5"), "src/main.rs");
  assert.equal(L.stripLinkSuffix("src/main.rs:12"), "src/main.rs");
  assert.equal(L.stripLinkSuffix("lib.ts#L5-L12"), "lib.ts");
  assert.equal(L.stripLinkSuffix("lib.ts#L5"), "lib.ts");
  assert.equal(L.stripLinkSuffix("lib.ts:5-12"), "lib.ts");
  assert.equal(L.stripLinkSuffix("notes.md."), "notes.md");
  assert.equal(L.stripLinkSuffix("/srv/app/a.ts"), "/srv/app/a.ts");
  assert.equal(L.stripLinkSuffix("a.ts#Lx"), "a.ts#Lx", "an invalid anchor stays part of the name");
  assert.equal(L.fileUriPath("file:///srv/my%20app/a.ts"), "/srv/my app/a.ts");
  assert.equal(L.fileUriPath("file://box/srv/a.ts"), "/srv/a.ts");
  assert.equal(L.fileUriPath("src/a.ts"), null);

  const local = (link) => ({
    link: { kind: "file", raw: link.path || "", ...link },
    source: { machine: null, cwd: "/w" },
  });
  assert.deepEqual(L.resolveFileLink(local({ path: "/w/src/a.rs", line: 12, column: 5 })), {
    path: "/w/src/a.rs",
    machine: null,
    line: 12,
    column: 5,
    dir: false,
  });
  assert.equal(L.resolveFileLink(local({ path: null, raw: "missing.rs:3", line: 3 })), null, "unresolved local passes");
  assert.equal(L.resolveFileLink(local({ path: "/w/logo.png" })), null, "local image passes to the opener");
  assert.equal(L.resolveFileLink(local({ path: "/w/logo.PNG", line: 2 }))?.line, 2, "a line number means text");
  assert.equal(L.resolveFileLink({ link: { kind: "url", raw: "https://x", url: "https://x" }, source: {} }), null);
  assert.deepEqual(
    L.resolveFileLink(local({ path: "/w/a.ts", line: 0, column: 4 })),
    { path: "/w/a.ts", machine: null, line: null, column: null, dir: false },
    "invalid line drops the column too"
  );
  assert.deepEqual(L.resolveFileLink(local({ path: "/w/src/" })), {
    path: "/w/src",
    machine: null,
    line: null,
    column: null,
    dir: true,
  });
  const remote = (raw, cwd = "/srv/app", extra = {}) => ({
    link: { kind: "file", raw, path: null, ...extra },
    source: { machine: "peer-a", cwd },
  });
  assert.deepEqual(L.resolveFileLink(remote("../lib/x.ts:3:9", "/srv/app", { line: 3, column: 9 })), {
    path: "/srv/app/../lib/x.ts",
    machine: "peer-a",
    line: 3,
    column: 9,
    dir: false,
  });
  assert.equal(L.resolveFileLink(remote("src/a.ts", null)), null, "relative remote link without cwd passes");
  assert.equal(L.resolveFileLink(remote("~/notes.md:4", null, { line: 4 }))?.path, "~/notes.md");
  assert.equal(L.resolveFileLink(remote("file://peer-a/srv/a%20b.ts"))?.path, "/srv/a b.ts");
  assert.equal(
    L.resolveFileLink(remote("file://other-host/srv/a.ts")),
    null,
    "remote file:// URI naming a different host passes"
  );
  assert.equal(
    L.resolveFileLink(local({ kind: "file", raw: "file://other-host/w/a.ts", path: "/w/a.ts" })),
    null,
    "local file:// URI naming a foreign host passes"
  );
  assert.equal(
    L.resolveFileLink(local({ kind: "file", raw: "file://localhost/w/a.ts", path: "/w/a.ts" }))?.path,
    "/w/a.ts"
  );
  assert.deepEqual(L.splitLinkParentAndName("/work/report\\draft.txt"), {
    parent: "/work",
    name: "report\\draft.txt",
  });
  assert.equal(
    L.resolveFileLink(remote("./draft.txt", "/tmp/work\\", {}))?.path,
    "/tmp/work\\/draft.txt",
    "POSIX terminal cwd preserves trailing literal backslash"
  );
  assert.equal(
    L.resolveFileLink({
      link: { kind: "file", raw: "C:\\work\\a.ts:2", path: "C:\\work\\a.ts", line: 2 },
      source: { machine: "win-box", cwd: "C:\\work\\" },
    })?.path,
    "C:\\work\\a.ts"
  );
  assert.deepEqual(L.splitLinkParentAndName("C:\\work\\draft.txt"), {
    parent: "C:\\work",
    name: "draft.txt",
  });
  assert.equal(L.resolveFileLink(remote("assets/logo.png"))?.path, "/srv/app/assets/logo.png", "remote has no opener");
  assert.equal(L.resolveFileLink(remote("./src/a.ts"))?.path, "/srv/app/src/a.ts");
  assert.equal(L.resolveFileLink(remote("etc/hosts", "/"))?.path, "/etc/hosts", "root cwd joins without //");

  const now = Date.now();
  assert.equal(L.readFileLinkRequest({ id: "a", path: "/x", at: now - L.FILE_LINK_REQUEST_TTL_MS - 1 }, now), null);
  assert.equal(L.readFileLinkRequest({ id: "", path: "/x", at: now }, now), null);
  assert.equal(L.readFileLinkRequest(null, now), null);
  assert.equal(L.readFileLinkRequest({ id: "a", path: "/x", at: now, line: 2, column: 3 }, now)?.column, 3);

  const text = "one\r\ntwo\nthree\n";
  assert.deepEqual(L.lineRevealRanges(text, 2, 1), { lead: { start: 9, end: 9 }, line: { start: 5, end: 8 } });
  assert.deepEqual(L.lineRevealRanges(text, 99), { lead: { start: 9, end: 9 }, line: { start: 9, end: 14 } });
  assert.deepEqual(L.lineRevealRanges("", 3), { lead: { start: 0, end: 0 }, line: { start: 0, end: 0 } });
  assert.equal(L.formatLinkPlace(12, 5), ":12:5");
  assert.equal(L.formatLinkPlace(12, null), ":12");
  assert.equal(L.formatLinkPlace(null, 5), "");

  // link.js: passes outside keep/panel layouts, routes files to file-stage when present, falls back to panel for custom layouts
  const linkJs = loadModuleFile(path.join(JS_ROOT, "mods", "keep-files", "link.js"), {
    "./keep_links.js": linksMod,
    "./keep_file_stage.js": fileStageMod,
  });
  assert.equal(typeof linkJs.handleLink, "function", "keep-files/link.js exports handleLink");
  const click = {
    link: { kind: "file", raw: "src/a.ts:3:2", path: null, line: 3, column: 2 },
    source: { terminal: "t1", machine: null, cwd: "/w", pane: "p1", tab: "tb1", space: "sp1" },
  };
  const withPath = (p) => ({ ...click, link: { ...click.link, path: p } });
  const savedLayout = host.layout;
  const savedPanelAnim = host.shared.get("keep.panelAnim");
  const savedPanelTab = core.getState().ui.rightPanelTab;
  try {
    host.shared.delete("keep.fileLinkRequest");
    host.shared.delete("keep.fileStage");
    host.layout = { id: "root", children: [{ id: "active-tab" }] };
    assert.equal(
      await linkJs.handleLink(withPath("/w/src/a.ts")),
      "pass",
      "layouts without Files panel or file-stage pass"
    );

    // Layout with keep file-stage opens files directly in main stage!
    host.layout = JSON.parse(JSON.stringify(layoutJson));
    host.runs.length = 0;
    assert.equal(await linkJs.handleLink(withPath("/w/src/a.ts")), "handled", "file-stage handles terminal link");
    const linkStage = core.getThreadFileStage("tb1");
    assert.equal(linkStage.mode, "split");
    assert.equal(linkStage.activePath, "/w/src/a.ts");
    assert.equal(linkStage.files[0].line, 3);
    assert.equal(linkStage.files[0].column, 2);
    assert.ok(host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "file-stage"));
    // Setting off disables link handling even on file-stage layout
    host.shared.set("keep.settings", { openFileLinksInPanel: false });
    assert.equal(await linkJs.handleLink(withPath("/w/src/b.ts")), "pass", "openFileLinksInPanel=false passes");
    host.shared.delete("keep.settings");
    host.shared.delete("keep.fileStage");

    // Directory link in keep layout falls back to panel -> files cleanly without mutating keep.fileStage
    host.runs.length = 0;
    host.shared.delete("keep.fileStage");
    host.shared.delete("keep.fileLinkRequest");
    assert.equal(
      await linkJs.handleLink({ ...click, link: { kind: "file", raw: "src/", path: "/w/src/", is_dir: true } }),
      "handled",
      "keep layout routes directory link to Files panel"
    );
    assert.equal(host.shared.get("keep.fileLinkRequest")?.dir, true);
    assert.equal(host.shared.has("keep.fileStage"), false, "directory link does not open main file stage");
    host.shared.delete("keep.fileLinkRequest");

    // Legacy / custom layout without file-stage passes non-dir file links, and falls back to panel -> files for directory links
    resetLayout({ panelHidden: true });
    const dirClick = { ...click, link: { kind: "file", raw: "src/", path: null } };
    const dirWithPath = (p) => ({ ...dirClick, link: { ...dirClick.link, path: p } });
    const filesSlot = { id: "files", content: { mod: "keep-files" } };
    const panelBody = host.layout.children[3].children[0];
    panelBody.children = [{ id: "diff" }, filesSlot, { id: "details" }];
    panelBody.type = "row";
    assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "non-stack panel-body passes");
    panelBody.type = "stack";
    filesSlot.hidden = true;
    assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "hidden files slot passes");
    delete filesSlot.hidden;
    panelBody.hidden = true;
    assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "hidden panel-body passes");
    delete panelBody.hidden;
    filesSlot.content.mod = "my-files";
    assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "a Files slot without keep-files passes");
    filesSlot.content.mod = "keep-files";
    assert.equal(
      await linkJs.handleLink(withPath("/w/src/a.ts")),
      "pass",
      "custom layout without file-stage passes file links"
    );
    assert.equal(await linkJs.handleLink(dirClick), "pass", "unresolved local link passes");
    assert.equal(host.shared.has("keep.fileLinkRequest"), false);

    host.runs.length = 0;
    assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "handled");
    const req = host.shared.get("keep.fileLinkRequest");
    assert.equal(req.path, "/w/src");
    assert.equal(req.dir, true);
    assert.equal(req.openedPanel, true);
    assert.ok(host.runs.some((r) => r.cmd === "layout.select" && r.args?.child === "files"));
    assert.ok(host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "panel"));

    host.layout.children[3].hidden = false;
    host.shared.set("keep.panelAnim", "closing");
    host.runs.length = 0;
    assert.equal(await linkJs.handleLink(dirWithPath("/w/src/sub/")), "handled");
    assert.equal(host.shared.get("keep.panelAnim"), "open", "a pending close animation is cancelled");
    assert.equal(host.shared.get("keep.fileLinkRequest").openedPanel, false);
    assert.ok(!host.runs.some((r) => r.cmd === "layout.show"));
  } finally {
    host.layout = savedLayout;
    host.shared.delete("keep.fileLinkRequest");
    host.shared.delete("keep.fileStage");
    host.shared.set("keep.panelAnim", savedPanelAnim);
  }

  // Folder links, special POSIX paths & line reveal in main keep-file-viewer
  const tmpLinkDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-links-"))).replace(/\\/g, "/");
  fs.mkdirSync(`${tmpLinkDir}/src/nested`, { recursive: true });
  fs.writeFileSync(`${tmpLinkDir}/src/a.ts`, "l1\nl2\nl3\nl4\n");
  try {
    host.spaces[0].folder = tmpLinkDir;
    host.panes[0].cwd = tmpLinkDir;
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.files") {
        if (!fs.existsSync(params.path)) return { cwd: params.path, entries: [], total: 0, error: "Not found" };
        const ents = fs.readdirSync(params.path, { withFileTypes: true });
        const entries = ents.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
        return { cwd: params.path, entries, total: entries.length, hasMore: false, partial: false, error: null };
      }
      if (method === "fs.read") {
        if (fs.statSync(params.path).isDirectory()) return { ok: false, error: "Path is a directory" };
        return { ok: true, text: fs.readFileSync(params.path, "utf8"), binary: false, truncated: false };
      }
      return {};
    };
    resetLayout({ panelTab: "files" });
    const { view, cx } = mountView("keep-files");
    const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
    view.render(cx);
    await flushAsync();
    assert.equal(view.cwd, tmpLinkDir);

    const filePath = `${tmpLinkDir}/src/a.ts`;
    host.shared.set("keep.fileLinkRequest", {
      id: "req-1",
      at: Date.now(),
      path: filePath,
      machine: null,
      line: 3,
      column: 2,
      dir: false,
      openedPanel: false,
    });
    view.render(cx);
    await flushAsync();
    await flushAsync();
    fv.render(fvCx);
    await flushAsync();
    assert.equal(view.cwd, `${tmpLinkDir}/src`, "lists the link's folder");
    assert.ok(fv.editorState, "main viewer opens EditorState for file link");
    assert.deepEqual(
      plain(fv.editorState.selections.slice(-2)),
      [
        { start: 9, end: 9 },
        { start: 6, end: 8 },
      ],
      "reveal moves past the line, then selects line 3"
    );
    assert.ok(
      collectText(fv.render(fvCx)).includes("src/a.ts:3:2"),
      "viewer header shows workspace-relative path:line:column"
    );

    if (process.platform !== "win32") {
      const bsPath = `${tmpLinkDir}/report\\draft.txt`;
      fs.writeFileSync(bsPath, "backslash ok\n");
      const savedReadImpl = host.readTextFileImpl;
      host.readTextFileImpl = async (p) => fs.readFileSync(p, "utf8");
      try {
        core.openFileInStage("tb1", { path: bsPath, machine: null, line: 1, preview: false });
        fv.render(fvCx);
        await flushAsync();
        assert.equal(fv.editorState?.opts?.value, "backslash ok\n");

        const spacePath = `${tmpLinkDir}/note.txt `;
        fs.writeFileSync(spacePath, "trailing-space-file\n");
        const rpcReads = [];
        const realRpc = host.rpcHandler;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.read") rpcReads.push(params.path);
          return realRpc(method, params);
        };
        core.openFileInStage("tb1", { path: spacePath, machine: null, line: 1, preview: false });
        fv.render(fvCx);
        await flushAsync();
        assert.deepEqual(rpcReads, [], "trailing-space filename bypasses trimming readMachineFile RPC");
        assert.equal(fv.editorState?.opts?.value, "trailing-space-file\n");
        host.rpcHandler = realRpc;
      } finally {
        host.readTextFileImpl = savedReadImpl;
      }
    }

    const lastEditor = fv.editorState;
    view.close();
    fv.close();
    await flushAsync();
    assert.equal(lastEditor?.released ?? true, true, "close releases viewer editor");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
    host.spaces[0].folder = "/tmp/alpha";
    host.panes[0].cwd = "/tmp/alpha";
    host.shared.delete("keep.fileLinkRequest");
    host.shared.delete("keep.fileStage");
    host.layout = savedLayout;
    core.setUi({ rightPanelTab: savedPanelTab });
    fs.rmSync(tmpLinkDir, { recursive: true, force: true });
  }
  console.log("PASS (8c): terminal file links route to file-stage, parse POSIX paths, and reveal target lines");
}

// --- (8d) Option 1 Multi-Tab, Split Axis (row/col), Compare Split, Subtabs File Zone & Compact Picker ---
{
  const savedLayout = host.layout;
  const savedFocused = host.focused;
  const savedTerminals = host.terminals;
  try {
    host.layout = JSON.parse(JSON.stringify(layoutJson));
    host.readTextFileImpl = async (p) => `// ${p}\nline 1\nline 2\n`;
    host.focused = { space: "sp1", tab: "tb1", pane: "p1", terminal: "t1", shown: null };
    host.shared.delete("keep.fileStage");
    host.shared.delete("keep.subtabOrder");

    // 1) Inactive slot returns 0-height & releases any editors
    const fvRightM = mountView("keep-file-viewer", { slot: "right" });
    const fvBottomM = mountView("keep-file-viewer", { slot: "bottom" });
    const fvRight = fvRightM.view;
    const fvBottom = fvBottomM.view;
    const findNode = (n, id) =>
      n?.id === id
        ? n
        : Array.isArray(n?.children)
          ? n.children.map((c) => findNode(c, id)).find(Boolean) || null
          : null;
    const syncChromeAndNodes = () => {
      core.syncHostChrome();
      const st = core.getThreadFileStage("tb1");
      const hasF = st.files.length > 0;
      const rightNode = findNode(host.layout, "file-stage");
      const botNode = findNode(host.layout, "file-stage-bottom");
      if (rightNode)
        rightNode.hidden = !(hasF && (st.mode === "file_full" || (st.mode === "split" && st.splitAxis === "row")));
      if (botNode) botNode.hidden = !(hasF && st.mode === "split" && st.splitAxis === "col");
    };
    const renderRight = () => {
      host.props = fvRightM.props;
      return fvRight.render(fvRightM.cx);
    };
    const renderBottom = () => {
      host.props = fvBottomM.props;
      return fvBottom.render(fvBottomM.cx);
    };
    core.openFileInStage("tb1", { path: "/w/alpha.ts", name: "alpha.ts", preview: false });
    core.openFileInStage("tb1", { path: "/w/beta.ts", name: "beta.ts", preview: false });
    syncChromeAndNodes();
    const rightTree1 = renderRight();
    assert.ok(findById(rightTree1, "keep-file-viewer-right")?.node);
    assert.ok(
      findById(findById(rightTree1, "fv-tabbar-right")?.node, "fv-minimize-right")?.node,
      "minimize button sits cleanly on Row 1 tab bar"
    );
    assert.equal(
      findById(rightTree1, "fv-host-pill-right")?.node,
      null,
      "local-only workspace omits redundant host pill in toolbar"
    );
    assert.equal(fvRight.scroll.scrollToCalls.at(-1), 1, "active tab opens and auto-reveals via scroll_to_item");
    assert.equal(findById(renderBottom(), "keep-file-viewer-bottom")?.node, null, "bottom slot inactive in row split");
    await flushAsync();
    assert.ok(fvRight.editorState);
    assert.equal(fvBottom.editorState, null);

    // 1b) Find open/close refocuses viewer so second Escape returns focus cleanly to terminal
    fvRight.openFind(fvRightM.cx);
    assert.equal(fvRight.findOpen, true);
    fvRight.closeFind(fvRightM.cx);
    assert.equal(fvRight.findOpen, false);
    const fvRoot = findById(renderRight(), "keep-file-viewer-right").node;
    fvRoot._meta.handlers.keydown({ key: "escape", keystroke: "escape", modifiers: {} }, fvRightM.cx);
    assert.equal(core.getThreadFileStage("tb1").focus, "terminal", "Escape returns focus to terminal pane");

    // 2) Drag reorder file tabs in viewer
    core.reorderFileTabs("tb1", core.fileTabKey("/w/beta.ts", null), core.fileTabKey("/w/alpha.ts", null), false);
    assert.deepEqual(
      Array.from(core.getThreadFileStage("tb1").files, (f) => f.name),
      ["beta.ts", "alpha.ts"]
    );

    // 3) Internal 2-file compare split + keep-file-picker secondary & stage selection
    clickElement(renderRight(), "fv-compare-toggle-right");
    assert.equal(core.getThreadFileStage("tb1").splitCompare, true);
    renderRight();
    await flushAsync();
    assert.ok(fvRight.secondaryEditorState, "2-file compare allocates secondary EditorState");
    const pickerSecM = mountView("keep-file-picker", { tabId: "tb1", mode: "secondary" });
    host.props = pickerSecM.props;
    clickElement(pickerSecM.view.render(pickerSecM.cx), "fp-row-0-::/w/beta.ts");
    pickerSecM.view.close();
    assert.equal(core.getThreadFileStage("tb1").secondaryPath, "/w/beta.ts");

    // 4) Switch row -> col split axis moves active viewer from right slot to bottom slot without leaking handles
    clickElement(renderRight(), "fv-axis-toggle-right");
    syncChromeAndNodes();
    assert.equal(core.getThreadFileStage("tb1").splitAxis, "col");
    assert.equal(findById(renderRight(), "keep-file-viewer-right")?.node, null);
    await flushAsync();
    assert.equal(fvRight.editorState, null, "inactive right slot releases primary editor");
    assert.equal(fvRight.secondaryEditorState, null, "inactive right slot releases secondary editor");
    assert.ok(findById(renderBottom(), "keep-file-viewer-bottom")?.node, "bottom slot activates");
    await flushAsync();

    // 5) Full mode -> [<- Main] back anchor -> terminal_full shows right-anchored file zone & bidirectional compact picker in keep-subtabs
    clickElement(renderBottom(), "fv-mode-full-bottom");
    syncChromeAndNodes();
    renderBottom();
    renderRight();
    assert.ok(findById(renderRight(), "fv-back-to-term")?.node, "Full mode shows [<- Main] anchor");
    clickElement(renderRight(), "fv-back-to-term");
    syncChromeAndNodes();
    assert.equal(core.getThreadFileStage("tb1").mode, "terminal_full");

    // 5b) Machine-keyed compare deduplication, pruneDeadFileStages, hysteresis, and thread isolation
    core.openFileInStage("tb1", { path: "/w/shared.ts", name: "shared.ts", machine: "peer-a", preview: false });
    core.openFileInStage("tb1", { path: "/w/shared.ts", name: "shared.ts", machine: null, preview: false });
    core.setSecondaryFileTab("tb1", "/w/shared.ts", "peer-a");
    core.closeFileTab("tb1", "/w/shared.ts", "peer-a");
    const afterSecClose = core.getThreadFileStage("tb1");
    assert.equal(
      afterSecClose.secondaryPath !== "/w/shared.ts" || (afterSecClose.secondaryMachine ?? null) !== null,
      true,
      "closing remote duplicate re-picks secondary without duplicating active local tab"
    );
    // Prune dead file stages skips empty list at startup and removes closed tabs
    core.openFileInStage("tb_dead", { path: "/w/dead.ts", name: "dead.ts", preview: false });
    core.pruneDeadFileStages([]);
    assert.equal(
      core.getThreadFileStage("tb_dead").files.length,
      1,
      "empty live tab list does not wipe stages at startup"
    );
    core.pruneDeadFileStages(["tb1"]);
    assert.equal(core.getThreadFileStage("tb_dead").files.length, 0, "prunes dead thread file stage");
    core.setFileStageMode("tb1", "terminal_full");

    host.terminals = [
      { address: "s1", parent: "t1", name: "agent-1", status: "working" },
      { address: "s2", parent: "t1", name: "agent-2", status: "idle" },
    ];
    const subM = mountView("keep-subtabs");
    const sub = subM.view;
    sub._barWidth = 1100;
    host.props = subM.props;
    const subWideTree = sub.render(subM.cx);
    assert.ok(
      findById(subWideTree, "st-filetabs-strip")?.node,
      "wide terminal_full shows unfolded file tabs in keep-subtabs"
    );
    const ft0 = findById(subWideTree, "st-filetab-0")?.node;
    assert.equal(typeof ft0?._meta?.handlers?.mousedown_middle, "function", "st-filetab-0 binds middle-click close");
    assert.equal(ft0?._meta?.handlers?.mousedown_right, undefined, "st-filetab-0 must not bind right-click close");
    assert.equal(findById(subWideTree, "st-compact-file-picker")?.node, null);
    // Simulate st-file-view-ctrls size_change while unfolded vs folded (width guard + hysteresis)
    sub._fileViewCtrlsWidth = 130;
    sub._barWidth = 340;
    const subNarrowTree = sub.render(subM.cx);
    assert.ok(
      findById(subNarrowTree, "st-compact-file-picker")?.node,
      "narrow terminal_full folds files into compact picker (session-first)"
    );
    assert.equal(findById(subNarrowTree, "st-filetabs-strip")?.node, null);
    const ctrlsFolded = findById(subNarrowTree, "st-file-view-ctrls")?.node;
    ctrlsFolded?._meta?.handlers?.size_change?.({ width: 52, height: 24 }, subM.cx);
    assert.equal(sub._fileViewCtrlsWidth, 130, "unfolded control width is preserved while folded");
    sub._barWidth = 1100;
    assert.ok(
      findById(sub.render(subM.cx), "st-filetabs-strip")?.node,
      "widening past hysteresis deadband restores unfolded file tabs automatically"
    );

    // 6) Subtab order reorder + drag-reorder pointer handlers + watchFolder consecutive reload & dir redirect
    core.reorderSubtabs("tb1", ["s1", "s2"], "s2", "s1", false);
    assert.deepEqual(
      Array.from(core.applySubtabOrder("tb1", host.terminals), (x) => x.address),
      ["s2", "s1"]
    );

    const savedRpc = host.rpcHandler;
    const savedReadImpl = host.readTextFileImpl;
    try {
      const baseWatches = host.watches.length;
      let reloads = 0;
      const origQueueReload = fvRight.queueReload.bind(fvRight);
      fvRight.queueReload = (tabArg) => {
        reloads++;
        return origQueueReload(tabArg);
      };
      const wTab = {
        path: "/w/watch_test.ts",
        name: "watch_test.ts",
        machine: null,
        line: null,
        column: null,
        revealNonce: 0,
        preview: false,
      };
      fvRight.ensureWatch(wTab);
      await flushAsync();
      assert.equal(host.watches.length, baseWatches + 1);
      host.watches.at(-1).fire(["/w/watch_test.ts"]);
      await flushAsync();
      assert.equal(reloads, 1, "first watchFolder resolution triggers reload instead of breaking on watchGen === gen");
      assert.equal(host.watches.length, baseWatches + 2, "watch loop continues for second filesystem event");
      host.watches.at(-1).fire([]);
      await flushAsync();
      assert.equal(fvRight.watcher, null, "empty watch resolution clears watcher handle");
      fvRight.stopWatch();

      // Directory target routed to loadDoc redirects to Files panel and drops stage tab
      resetLayout({ panelHidden: true });
      core.openFileInStage("tb1", { path: "/w/unsuffixed_dir", name: "unsuffixed_dir", preview: false });
      host.readTextFileImpl = async () => {
        throw new Error("EISDIR: illegal operation on a directory");
      };
      host.shared.delete("keep.fileLinkRequest");
      await fvRight.loadDoc(
        "primary",
        {
          path: "/w/unsuffixed_dir",
          name: "unsuffixed_dir",
          machine: null,
          line: null,
          column: null,
          revealNonce: 0,
          preview: false,
        },
        { force: true }
      );
      const reqDir = host.shared.get("keep.fileLinkRequest");
      assert.equal(reqDir?.dir, true, "directory error redirects to keep-files link handler");
      assert.equal(reqDir?.path, "/w/unsuffixed_dir");
      assert.equal(
        core.getThreadFileStage("tb1").files.some((f) => f.path === "/w/unsuffixed_dir"),
        false,
        "directory tab removed from stage after redirect"
      );
      host.shared.delete("keep.fileLinkRequest");
    } finally {
      host.rpcHandler = savedRpc;
      host.readTextFileImpl = savedReadImpl;
    }

    const pickerStageM = mountView("keep-file-picker", { tabId: "tb1", mode: "stage" });
    host.props = pickerStageM.props;
    host.runs.length = 0;
    clickElement(pickerStageM.view.render(pickerStageM.cx), "fp-close-all");
    pickerStageM.view.close();
    assert.equal(core.getThreadFileStage("tb1").files.length, 0);
    assert.ok(
      host.runs.some((r) => r.cmd === "pane.focus" || r.cmd === "terminal.show"),
      "Close all restores terminal focus"
    );

    sub.close();
    fvRight.close();
    fvBottom.close();
    console.log("PASS (8d): Option 1 keep-file-viewer, keep-file-picker & keep-subtabs integration verified");
  } finally {
    host.layout = savedLayout;
    host.focused = savedFocused;
    host.terminals = savedTerminals;
    host.readTextFileImpl = async () => "line 1\nline 2";
    host.shared.delete("keep.fileStage");
    host.shared.delete("keep.subtabOrder");
  }
}

// --- (9) keep-context-menu, keep-snooze, keep-project-filter popups ---
{
  const { view: cmView, cx: cmCx } = mountView("keep-context-menu", {
    tabId: "tb1",
    spaceId: "sp1",
    triggerId: "hdr-more",
  });
  const cmFlatTree = cmView.render(cmCx);
  clickElement(cmFlatTree, "cm-pin-0");
  // Opening right panel from context menu must transition panelAnim straight to 'open' (not stuck 'entering')
  const cmFlatChgTree = cmView.render(cmCx);
  const cmChangesId = collectIds(cmFlatChgTree).find((id) => id.startsWith("cm-changes-"));
  assert.ok(cmChangesId, "Flat context menu includes cm-changes-* action");
  clickElement(cmFlatChgTree, cmChangesId);
  assert.equal(host.shared.get("keep.panelAnim"), "open", "Context menu cm-changes sets keep.panelAnim='open' cleanly");

  core.updateSettings({ uxGroupAttention: true });
  const cmGridTree = cmView.render(cmCx);
  clickElement(cmGridTree, "cm-grid-pin");
  core.updateSettings({ uxGroupAttention: false });
  assert.equal(host.shared.get("keep.activePopup")?.reason, "action");

  // cm-mem-* awaits unloadThread before closing popup when daemon is connected
  const prevWsCm = host.wsMockActive;
  const prevHandlerCm = host.rpcHandler;
  const cmUnloadRpc = [];
  let refuseUnload = true;
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    cmUnloadRpc.push({ method, params });
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: {
          "local-1": {
            head_seq: 1,
            projects: {},
            sessions: { tb1: mkSessionView({ id: "tb1", spaceId: "sp1", residency: "live", shelf: "active" }) },
            settings: {},
          },
        },
        peers: [],
      };
    }
    if (method === "session.unload") {
      if (refuseUnload) return { unloaded: false };
      return {
        unloaded: true,
        session: mkSessionView({ id: "tb1", spaceId: "sp1", residency: "unloaded", shelf: "active" }),
      };
    }
    return { ok: true };
  };
  core.startDaemonSync();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 30));
  core.mutateState((d) => {
    if (d.sessions.tb1) {
      d.sessions.tb1 = {
        ...d.sessions.tb1,
        children: {
          ...d.sessions.tb1.children,
          items: [{ address: "idle-child", status: "idle", termState: "running" }],
        },
      };
    }
  });
  assert.equal(await core.unloadThread("tb1"), false, "a live idle child can block explicit unload");
  const unloadWarning = host.notifications.at(-1);
  assert.equal(unloadWarning?.level, "warning");
  assert.equal(unloadWarning?.title, core.t("notify.cannotUnloadTitle"));
  assert.equal(unloadWarning?.body, core.t("notify.cannotUnloadChildrenBody"));
  refuseUnload = false;
  const {
    view: cmMemView,
    cx: cmMemCx,
    props: cmMemProps,
  } = mountView("keep-context-menu", {
    overlay: "ov-cm-mem-async",
    tabId: "tb1",
    spaceId: "sp1",
    triggerId: "hdr-more",
  });
  const cmMemTree = cmMemView.render(cmMemCx);
  const cmMemId = collectIds(cmMemTree).find((id) => id.startsWith("cm-mem-"));
  assert.ok(cmMemId, "Context menu includes cm-mem-* action");
  clickElement(cmMemTree, cmMemId);
  assert.equal(
    host.closedOverlays.includes(cmMemProps.overlay),
    false,
    "cm-mem-* awaits unloadThread before closing overlay"
  );
  await flushAsync();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    cmUnloadRpc.some((c) => c.method === "session.unload" && c.params?.tab_id === "tb1"),
    "cm-mem-* dispatches session.unload RPC"
  );
  assert.ok(host.closedOverlays.includes(cmMemProps.overlay), "cm-mem-* closes overlay after unloadThread resolves");
  cmMemView.close?.();
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = prevWsCm;
  host.rpcHandler = prevHandlerCm;
  seedWorkspace();

  pressKey(cmGridTree, null, "escape");

  const { view: snzView, cx: snzCx } = mountView("keep-snooze", { tabId: "tb1", triggerId: "hdr-snooze" });
  const snzTree = snzView.render(snzCx);
  clickElement(snzTree, "snz-opt-0");
  snzView.input.set_value("invalid!");
  snzView.input.emit("change", {}, snzCx);
  snzView.input.emit("submit", {}, snzCx);
  assert.equal(snzView.invalid, true);
  snzView.input.set_value("30m");
  snzView.input.emit("change", {}, snzCx);
  clickElement(snzView.render(snzCx), "snz-custom-go");
  clickElement(snzView.render(snzCx), "snz-edit-options");

  const { view: pfView, cx: pfCx } = mountView("keep-project-filter", { triggerId: "sb-filter-proj" });
  const pfTree = pfView.render(pfCx);
  const pfListProps = findById(pfTree, "pf-list").node?._meta?.props || {};
  assert.equal(
    "overflow_y_scrollbar" in pfListProps,
    false,
    "Small project filter list omits overflow_y_scrollbar (no empty void)"
  );
  assert.equal(pfListProps.h, undefined, "Small project filter list lets natural content size apply");
  const manyProjects = Array.from({ length: 15 }, (_, idx) => ({
    key: `local::/tmp/p-${idx}`,
    name: `proj-${idx}`,
    folder: `/tmp/p-${idx}`,
    machine: null,
  }));
  const { view: pfBigView, cx: pfBigCx } = mountView("keep-project-filter", {
    triggerId: "sb-filter-proj",
    projects: manyProjects,
  });
  const pfBigProps = findById(pfBigView.render(pfBigCx), "pf-list").node?._meta?.props || {};
  assert.equal(pfBigProps.h, 340, "Large project filter list (>340px) caps height at 340");
  assert.ok("overflow_y_scrollbar" in pfBigProps, "Large project filter list (>340px) enables overflow_y_scrollbar");
  pressKey(pfTree, null, "down");
  pressKey(pfTree, null, "up");
  clickElement(pfTree, "pf-all");
  const pfAlphaKey = core.getAllProjects().find((p) => p.name === "alpha")?.key || "local::/tmp/alpha";
  clickElement(pfTree, `pf-${pfAlphaKey}`);
  core.setUi({ projectFilter: null });
}

// --- (10) keep-new-thread, keep-new-project, FolderBrowserController (pagination + filter + Esc), keep-prs, keep-confirm, keep-settings, keep-dormant ---
{
  const tmpBrowse = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-browser-"));
  for (let i = 0; i < 120; i++) fs.mkdirSync(path.join(tmpBrowse, `dir-${String(i).padStart(3, "0")}`));
  host.home = tmpBrowse;
  try {
    // Centered Command Launcher Dialog (Proposal A: zero promptInput/titleInput bloat)
    const prevNtGitCache = { ...(core.getState().gitCache || {}) };
    core.mutateState((d) => {
      d.gitCache = {
        ...(d.gitCache || {}),
        [core.locKey(null, "/tmp/alpha")]: {
          checkedAt: Date.now(),
          isGit: true,
          commonDir: "/tmp/alpha/.git",
          branch: "main",
          root: "/tmp/alpha",
        },
      };
    });
    const { view: ntView, cx: ntCx, props: ntProps } = mountView("keep-new-thread", {});
    await flushAsync();
    assert.equal(ntView.promptInput, undefined, "Proposal A removes promptInput completely");
    assert.equal(ntView.titleInput, undefined, "Proposal A removes titleInput completely");
    let ntTree = ntView.render(ntCx);
    const alphaRowId = `nt-pr-${core.getAllProjects().find((p) => !p.isScratch).key}`;
    assert.ok(collectIds(ntTree).includes(alphaRowId));
    assert.ok(collectIds(ntTree).includes("nt-no-project"));
    assert.ok(collectIds(ntTree).includes("nt-agent-toggle"));
    assert.ok(collectIds(ntTree).includes("nt-start") && collectIds(ntTree).includes("nt-close"));
    assert.ok(!collectIds(ntTree).includes("nt-ag-omo"), "Agent strip starts collapsed until nt-agent-toggle clicked");

    // Toggle floating agent selector menu & pick OmO (zero layout shift on parent bands)
    clickElement(ntTree, "nt-agent-toggle");
    ntTree = ntView.render(ntCx);
    assert.ok(
      collectIds(ntTree).includes("nt-agent-popover"),
      "Clicking nt-agent-toggle mounts floating nt-agent-popover"
    );
    assert.ok(collectIds(ntTree).includes("nt-ag-omo"), "Floating agent popover contains all 6 agent choices");
    clickElement(ntTree, "nt-ag-omo");
    assert.equal(ntView.agent, "omo");
    assert.equal(ntView.showAgents, false, "Selecting an agent collapses floating agent popover");

    // Tab cycles agents forward and back
    pressKey(ntView.render(ntCx), null, "tab");
    assert.equal(ntView.agent, "agy");
    pressKey(ntView.render(ntCx), null, "tab", { shift: true });
    assert.equal(ntView.agent, "omo");

    // Git mode Local <-> Worktree toggles branchInput cleanly; Scratch disables Worktree in place (Zero-Shift)
    ntView.isGit = true;
    ntTree = ntView.render(ntCx);
    assert.ok(collectIds(ntTree).includes("nt-mode-worktree"));
    clickElement(ntTree, "nt-mode-worktree");
    assert.equal(ntView.worktreeMode, "worktree");
    ntView.branchInput.set_value("feat/launcher");
    clickElement(ntView.render(ntCx), "nt-no-project");
    ntTree = ntView.render(ntCx);
    assert.equal(ntView.isScratch, true);
    assert.equal(ntView.isGit, false);
    assert.ok(
      collectIds(ntTree).includes("nt-mode-local") && collectIds(ntTree).includes("nt-mode-worktree"),
      "Zero-Shift: mode buttons remain mounted in Scratch mode"
    );
    assert.equal(
      findById(ntTree, "nt-mode-slot")?.node?._meta?.props?.opacity,
      0.35,
      "Scratch mode dims Worktree slot in place"
    );
    assert.equal(
      findById(ntTree, "nt-mode-worktree")?.node?._meta?.handlers?.click,
      undefined,
      "Scratch mode disables nt-mode-worktree click"
    );
    clickElement(ntTree, alphaRowId);

    // Search filtering + no-match guard + clear + Escape clearing query before close
    ntView.searchInput.set_value("scratch");
    ntView.searchInput.emit("change", {}, ntCx);
    ntTree = ntView.render(ntCx);
    assert.equal(ntView.isScratch, true, "Filtering to Scratch selects it automatically");
    assert.ok(collectIds(ntTree).includes("nt-search-clear"));
    clickElement(ntTree, "nt-search-clear");
    assert.equal(ntView.query, "", "nt-search-clear resets query");

    const ovBeforeEmptySubmit = host.closedOverlays.length;
    ntView.searchInput.set_value("no-such-project-xyz");
    ntView.searchInput.emit("change", {}, ntCx);
    ntTree = ntView.render(ntCx);
    assert.ok(collectIds(ntTree).includes("nt-mode-worktree"), "Zero-Shift: empty search keeps mode controls mounted");
    assert.equal(
      findById(ntTree, "nt-mode-slot")?.node?._meta?.props?.opacity,
      0.35,
      "Empty search dims mode slot in place"
    );
    assert.equal(
      findById(ntTree, "nt-mode-worktree")?.node?._meta?.handlers?.click,
      undefined,
      "Empty search disables worktree click"
    );
    await ntView.submit(ntCx);
    assert.equal(host.closedOverlays.length, ovBeforeEmptySubmit, "submit() is a no-op when search matches 0 targets");

    pressKey(ntView.render(ntCx), null, "escape");
    assert.equal(ntView.query, "", "First Escape clears active search query instead of closing dialog");
    assert.equal(ntView.searchInput.value(), "");

    // Arrow down / up navigation moves target highlight step-by-step
    const targets = ntView.getTargetItems();
    assert.ok(targets.length >= 2);
    clickElement(ntView.render(ntCx), alphaRowId);
    const startIdx = targets.findIndex((x) => x.key === ntView.selectedProjKey);
    pressKey(ntView.render(ntCx), null, "down");
    assert.equal(
      ntView.selectedProjKey,
      targets[(startIdx + 1) % targets.length].key,
      "Arrow Down moves to next target"
    );
    pressKey(ntView.render(ntCx), null, "up");
    assert.equal(ntView.selectedProjKey, targets[startIdx].key, "Arrow Up moves back to previous target");

    // Re-clicking / double-clicking already-selected project preserves worktreeMode
    ntView.isGit = true;
    clickElement(ntView.render(ntCx), "nt-mode-worktree");
    assert.equal(ntView.worktreeMode, "worktree");
    clickElement(ntView.render(ntCx), alphaRowId);
    assert.equal(ntView.worktreeMode, "worktree", "Clicking already-selected project keeps worktreeMode");

    // Worktree-backed project with commonDir (main repo uncached) immediately enables Git toggle on frame 1
    const prevSpaces = host.spaces;
    const prevGitCache = { ...(core.getState().gitCache || {}) };
    host.spaces = [
      ...prevSpaces,
      {
        id: "sp-wt-only",
        name: "wt1",
        folder: "/Users/test/.keep-worktrees/repo-wt-only/wt1",
        machine: null,
        active: false,
        tabs: [],
      },
    ];
    core.mutateState((d) => {
      d.gitCache = {
        ...prevGitCache,
        [core.locKey(null, "/Users/test/.keep-worktrees/repo-wt-only/wt1")]: {
          isGit: true,
          isWorktree: true,
          commonDir: "/tmp/repo-wt-only/.git",
          root: "/Users/test/.keep-worktrees/repo-wt-only/wt1",
          branch: "wt1",
        },
      };
    });
    const {
      view: ntWtView,
      cx: ntWtCx,
      props: ntWtProps,
    } = mountView("keep-new-thread", { projectKey: "repo:local:/tmp/repo-wt-only/.git" });
    assert.equal(ntWtView.isGit, true, "commonDir marks worktree-backed project as isGit immediately on init");
    assert.ok(
      collectIds(ntWtView.render(ntWtCx)).includes("nt-mode-worktree"),
      "nt-mode-worktree renders on frame 1 from commonDir"
    );
    await flushAsync();
    clickElement(ntWtView.render(ntWtCx), "nt-close");
    host.spaces = prevSpaces;
    core.mutateState((d) => {
      d.gitCache = prevGitCache;
    });

    // Add project row & Close button
    clickElement(ntView.render(ntCx), "nt-add-proj-link");
    assert.equal(host.overlays.at(-1).spec.mod, "keep-new-project");
    assert.equal(host.overlays.at(-1).spec.modal, undefined, "nt-add-proj-link opens non-modal dialog");
    clickElement(ntView.render(ntCx), "nt-close");
    assert.ok(host.closedOverlays.includes(ntProps.overlay));

    // Double-submit guard & awaits createNewThread before closeOverlay + lastAgent persistence
    const { view: nt2, cx: nt2Cx } = mountView("keep-new-thread", { isScratch: true, agent: "omo" });
    await flushAsync();
    const runsBeforeNt2 = host.runs.length;
    const p1 = nt2.submit(nt2Cx);
    const p2 = nt2.submit(nt2Cx);
    await Promise.all([p1, p2]);
    await flushAsync();
    const nt2Creates = host.runs.slice(runsBeforeNt2).filter((r) => r.cmd === "space.new" || r.cmd === "tab.new");
    assert.equal(nt2Creates.length, 1, "KeepNewThread.submit guards against double-submit");
    assert.equal(core.getState().ui?.lastAgent, "omo", "Successful launch persists lastAgent");
    core.mutateState((d) => {
      d.gitCache = prevNtGitCache;
    });

    // KeepNewProject A2: FolderBrowserController pagination, filter, Escape, & immediate selection registration
    core.stopDaemonSync({ disconnect: true });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    core.clearToast();
    await flushAsync();
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.dirs") {
        const raw = params.path || "~";
        const dir = raw === "~" ? host.home : raw;
        if (!fs.existsSync(dir)) {
          return {
            cwd: dir,
            isGit: false,
            dirs: [],
            total: 0,
            hasMore: false,
            truncated: false,
            partial: false,
            error: "Not found",
          };
        }
        const q = String(params.query || "").toLowerCase();
        const showHid = Boolean(params.show_hidden);
        const realDir = fs.realpathSync(dir);
        const all = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && (showHid || !e.name.startsWith(".")))
          .filter((e) => !q || e.name.toLowerCase().includes(q))
          .map((e) => ({
            name: e.name,
            path: path.join(realDir, e.name),
            isGit: fs.existsSync(path.join(dir, e.name, ".git")),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const off = params.offset || 0;
        const lim = params.limit || 100;
        const slice = all.slice(off, off + lim);
        return {
          cwd: realDir,
          isGit: fs.existsSync(path.join(dir, ".git")),
          dirs: slice,
          total: all.length,
          hasMore: off + slice.length < all.length,
          truncated: false,
          partial: false,
          error: null,
        };
      }
      if (method === "fs.repos") return { repos: [] };
      if (method === "env.probe_agents") return { agents: ["claude", "codex", "omo"], home: host.home };
      if (method === "fs.stat") {
        const p = params.path === "~" ? host.home : params.path;
        return { path: params.path, expanded: p, canonical: p, exists: fs.existsSync(p), isDir: true, home: host.home };
      }
      return {};
    };
    const { view: npBrowseView, cx: npBrowseCx } = mountView("keep-new-project", { openBrowser: true });
    await flushAsync();
    const npTree = npBrowseView.render(npBrowseCx);
    assert.equal(npBrowseView.browser.hasMore, true, "FolderBrowserController paginates > 100 subdirs");
    const fbList = findById(npTree, "fb-dir-list").node;
    assert.ok(fbList?._meta?.handlers?.item_click, "fb-dir-list virtual list wired");
    fbList._meta.handlers.item_click("__LOAD_MORE__", npBrowseCx);
    await flushAsync();
    assert.equal(npBrowseView.browser.dirs.length, 120);
    npBrowseView.browser.filterInput.set_value("dir-01");
    npBrowseView.browser.filterInput.emit("change", {}, npBrowseCx);
    await flushAsync();
    assert.equal(npBrowseView.browser.dirs.length, 10, "FolderBrowser filter narrows dirs");
    pressKey(npBrowseView.render(npBrowseCx), "fb-filter-wrap", "escape");
    await flushAsync();
    assert.equal(npBrowseView.browser.filterQuery, "", "Escape inside filter clears filter before closing browser");
    clickElement(npBrowseView.render(npBrowseCx), "fb-up");
    await flushAsync();
    clickElement(npBrowseView.render(npBrowseCx), "fb-home");
    await flushAsync();
    clickElement(npBrowseView.render(npBrowseCx), "fb-hidden");
    await flushAsync();
    clickElement(npBrowseView.render(npBrowseCx), "fb-refresh");
    await flushAsync();
    const ovClosedBeforePick = host.closedOverlays.length;
    clickElement(npBrowseView.render(npBrowseCx), "fb-select");
    await flushAsync();
    assert.equal(
      host.closedOverlays.length,
      ovClosedBeforePick + 1,
      "Remote FolderBrowser fb-select immediately registers and closes without bouncing to form"
    );

    // KeepNewProject A2 Command Launcher: fixed top host strip, search/path/Git URL clone, zero confirmation Finder pick
    const { view: npView, cx: npCx, props: npProps } = mountView("keep-new-project", {});
    await flushAsync();
    npView.cloneBase = "/Users/tester/workspace";
    npView.discoveredRepos = [
      {
        name: "fresh-alpha",
        path: "/Users/tester/workspace/fresh-alpha",
        displayPath: "~/workspace/fresh-alpha",
        branch: "main",
        mtimeMs: 200,
      },
      {
        name: "fresh-beta",
        path: "/Users/tester/workspace/fresh-beta",
        displayPath: "~/workspace/fresh-beta",
        branch: "feat/x",
        mtimeMs: 100,
      },
    ];
    let a2Tree = npView.render(npCx);
    const a2Ids = collectIds(a2Tree);
    assert.ok(
      a2Ids.includes("np-m-local") && a2Ids.includes("np-m-gpu-box") && a2Ids.includes("np-m-add"),
      "A2 renders fixed top host bar"
    );
    assert.ok(
      a2Ids.includes("np-repo-0") &&
        a2Ids.includes("np-repo-1") &&
        a2Ids.includes("np-browse") &&
        a2Ids.includes("np-open-tab") &&
        a2Ids.includes("np-submit")
    );

    // Keyboard nav & search filtering
    pressKey(a2Tree, null, "down");
    assert.equal(npView.selectedIdx, 1, "Arrow Down moves selection in A2 list");
    pressKey(npView.render(npCx), null, "up");
    assert.equal(npView.selectedIdx, 0, "Arrow Up moves back");

    npView.queryInput.set_value("beta");
    npView.queryInput.emit("change", {}, npCx);
    a2Tree = npView.render(npCx);
    assert.equal(npView.getItems().length, 1);
    assert.ok(collectIds(a2Tree).includes("np-query-clear"));
    clickElement(a2Tree, "np-query-clear");
    assert.equal(npView.query, "");

    // Open-after-add defaults to true and remembers local toggle
    assert.equal(npView.openTabNow, true, "Open-after-add defaults to checked (Project Home)");
    clickElement(npView.render(npCx), "np-open-tab");
    assert.equal(npView.openTabNow, false, "Clicking np-open-tab unchecks Open-after-add");
    assert.equal(core.getSettings().addProjectOpenHome, false);
    clickElement(npView.render(npCx), "np-open-tab");
    assert.equal(npView.openTabNow, true, "Clicking np-open-tab re-checks Open-after-add");
    assert.equal(core.getSettings().addProjectOpenHome, true);

    // Local Finder pick registers immediately and navigates to Project Home when openTabNow=true
    const prevPick = host.pickFolderResult;
    host.pickFolderResult = "/Users/tester/picked-immediate";
    const runsPrePick = host.runs.length;
    await npView.browse(npCx);
    const pickedProjKey = core.projectStorageKey(null, "/Users/tester/picked-immediate");
    assert.ok(
      core.getState().projects[pickedProjKey],
      "Local Finder selection registers project immediately without confirm dialog"
    );
    assert.equal(core.isProjectHomeOpen(), true, "Open-after-add navigates to Project Home on Finder pick");
    assert.ok(
      host.runs
        .slice(runsPrePick)
        .some((r) => r.cmd === "layout.select" && r.args?.stack === "work-content" && r.args?.child === "project-home"),
      "Open-after-add selects project-home inside work-content"
    );
    core.closeProjectHome();
    host.pickFolderResult = prevPick;

    // Git URL clone + double-submit guard
    const { view: npCloneView, cx: npCloneCx, props: npCloneProps } = mountView("keep-new-project", {});
    await flushAsync();
    npCloneView.cloneBase = "/Users/tester/workspace";
    npCloneView.queryInput.set_value("https://github.com/org/demo-clone.git");
    npCloneView.queryInput.emit("change", {}, npCloneCx);
    const cloneTree = npCloneView.render(npCloneCx);
    assert.ok(collectIds(cloneTree).includes("np-item-clone"), "Git URL morphs list to clone action row");
    const cloneCmds = [];
    core.stopDaemonSync({ disconnect: true });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    core.clearToast();
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.stat") {
        if (String(params.path).includes("missing")) {
          return {
            path: params.path,
            expanded: params.path,
            canonical: params.path,
            exists: false,
            isDir: false,
            home: "/Users/tester",
          };
        }
        return {
          path: params.path,
          expanded: params.path,
          canonical: params.path,
          exists: false,
          isDir: false,
          home: "/Users/tester",
        };
      }
      if (method === "fs.clone") {
        cloneCmds.push(params);
        return { ok: true, folder: params.dest_folder };
      }
      if (method === "fs.dirs") {
        return {
          cwd: params.path || "/Users/tester",
          isGit: false,
          dirs: [],
          total: 0,
          hasMore: false,
          truncated: false,
          partial: false,
          error: null,
        };
      }
      return {};
    };
    try {
      await Promise.all([npCloneView.submit(npCloneCx), npCloneView.submit(npCloneCx)]);
      assert.equal(cloneCmds.length, 1, "KeepNewProject.submit clones once under double-submit guard via fs.clone RPC");
      const clonedKey = core.projectStorageKey(null, "/Users/tester/workspace/demo-clone");
      assert.ok(core.getState().projects[clonedKey], "Successful git clone registers cloned project");
      assert.ok(host.closedOverlays.includes(npCloneProps.overlay), "Successful clone closes overlay");
      assert.equal(core.isProjectHomeOpen(), true, "Successful git clone navigates to Project Home");
      core.closeProjectHome();

      // Invalid direct path keeps overlay open & renders inline error
      const { view: npErrView, cx: npErrCx } = mountView("keep-new-project", {});
      await flushAsync();
      npErrView.queryInput.set_value("/nonexistent/ssd/missing");
      npErrView.queryInput.emit("change", {}, npErrCx);
      const ovBeforeErr = host.closedOverlays.length;
      await npErrView.submit(npErrCx);
      assert.equal(host.closedOverlays.length, ovBeforeErr, "Missing path keeps dialog open");
      assert.ok(Boolean(npErrView.error), "Missing path shows inline error");
      clickElement(npErrView.render(npErrCx), "np-close");
      clickElement(npView.render(npCx), "np-close");
      assert.ok(host.closedOverlays.includes(npProps.overlay));

      // Remote machine repo discovery error/warnings surface in inline banner, and remote browser
      // automatically falls back to '~' when inherited projectsBaseDir does not exist on remote host
      {
        const prevProjectsBase = core.getSettings().projectsBaseDir;
        core.updateSettings({ projectsBaseDir: "~/missing-workspace" });
        host.rpcHandler = async (method, params) => {
          if (method === "fs.stat") {
            return {
              path: "~",
              expanded: "/home/remote",
              canonical: "/home/remote",
              exists: true,
              isDir: true,
              home: "/home/remote",
            };
          }
          if (method === "fs.repos") {
            return { repos: [], warnings: ["macOS blocked access to /data (Interrupted system call)"] };
          }
          if (method === "fs.dirs") {
            if (params.path === "~/missing-workspace") {
              return {
                cwd: "/home/remote/missing-workspace",
                isGit: false,
                dirs: [],
                total: 0,
                hasMore: false,
                truncated: false,
                partial: false,
                error: "Not a directory: /home/remote/missing-workspace",
              };
            }
            return {
              cwd: "/home/remote",
              isGit: false,
              dirs: [{ name: "remote-proj", path: "/home/remote/remote-proj", isGit: true }],
              total: 1,
              hasMore: false,
              truncated: false,
              partial: false,
              error: null,
            };
          }
          return {};
        };
        const { view: npRemView, cx: npRemCx } = mountView("keep-new-project", { machine: "gpu-box" });
        await flushAsync();
        await new Promise((r) => setTimeout(r, 20));
        await flushAsync();
        assert.ok(
          String(npRemView.error).includes("macOS blocked access"),
          "KeepNewProject shows fs.repos warning when no repos found"
        );
        const remErrTexts = collectText(npRemView.render(npRemCx));
        assert.ok(
          remErrTexts.some((txt) => txt.includes("macOS blocked access")),
          "Inline error banner renders discovery error text"
        );

        clickElement(npRemView.render(npRemCx), "np-browse");
        await flushAsync();
        assert.equal(npRemView.browsing, true);
        assert.equal(
          npRemView.browser.error,
          null,
          "Remote FolderBrowser falls back to '~' when inherited ~/missing-workspace does not exist"
        );
        assert.equal(npRemView.browser.cwd, "/home/remote");
        assert.equal(npRemView.browser.dirs[0]?.name, "remote-proj");

        // Real permission error on '~' is NOT swallowed
        host.rpcHandler = async (method) => {
          if (method === "fs.dirs") {
            return {
              cwd: "/home/remote",
              isGit: false,
              dirs: [],
              total: 0,
              hasMore: false,
              truncated: false,
              partial: false,
              error: "macOS blocked access to /home/remote",
            };
          }
          return {};
        };
        await npRemView.browser.navigate("~", npRemCx, { resetFilter: false, fallbackToHome: true });
        assert.ok(
          String(npRemView.browser.error).includes("macOS blocked access"),
          "Remote FolderBrowser surfaces non-missing-dir errors"
        );
        clickElement(npRemView.render(npRemCx), "fb-close");
        clickElement(npRemView.render(npRemCx), "np-close");
        core.updateSettings({ projectsBaseDir: prevProjectsBase || "" });
      }
    } finally {
      core.closeProjectHome();
      core.stopDaemonSync({ disconnect: true });
      core.clearToast();
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});
    }
  } finally {
    host.home = "/Users/tester";
    fs.rmSync(tmpBrowse, { recursive: true, force: true });
  }

  // keep-prs (via pr.list RPC)
  const prevPrGitCache = { ...(core.getState().gitCache || {}) };
  core.mutateState((d) => {
    const lk = core.locKey(null, "/tmp/alpha");
    d.gitCache = {
      ...(d.gitCache || {}),
      [lk]: {
        ...(d.gitCache?.[lk] || {}),
        isGit: true,
        root: "/tmp/alpha",
        commonDir: "/tmp/alpha/.git",
        branch: "feat/ui",
      },
    };
  });
  core.stopDaemonSync({ disconnect: true });
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
  core.clearToast();
  await flushAsync();
  host.wsMockActive = true;
  host.rpcHandler = async (method, _params) => {
    if (method === "pr.list") {
      return {
        prs: [
          {
            number: 7,
            title: "Fix",
            url: "https://example.com/7",
            state: "OPEN",
            headRefName: "feat/ui",
            updatedAt: new Date().toISOString(),
          },
        ],
      };
    }
    return {};
  };
  const { view: prView, cx: prCx } = mountView("keep-prs");
  await flushAsync();
  const prTree = prView.render(prCx);
  assert.ok(
    collectIds(prTree).includes("pr-stl-7"),
    "keep-prs matches unsettled live space git branch and renders pr-stl-7"
  );
  assert.equal(
    collectTooltips(prTree).get("prs-close"),
    "Close",
    "zedDlgHead uses localized t('common.close') tooltip"
  );
  for (const id of [
    "prs-flt-OPEN",
    "prs-flt-MERGED",
    "prs-flt-CLOSED",
    "prs-flt-ALL",
    "pr-open-7",
    "prs-done",
    "prs-close",
  ]) {
    clickElement(prTree, id);
  }

  clickElement(prTree, "prs-refresh");
  await flushAsync();

  let resolvePrRpc;
  host.rpcHandler = (method, _params) =>
    method === "pr.list"
      ? new Promise((res) => {
          resolvePrRpc = res;
        })
      : Promise.resolve({});
  const { view: prClosedView } = mountView("keep-prs");
  prClosedView.close();
  assert.equal(prClosedView._closed, true, "keep-prs close() sets _closed=true");
  resolvePrRpc?.({
    prs: [
      {
        number: 99,
        title: "Late",
        url: "https://example.com/99",
        state: "OPEN",
        headRefName: "feat/ui",
        updatedAt: new Date().toISOString(),
      },
    ],
  });
  await flushAsync();
  assert.equal(prClosedView.prs.length, 0, "Closed keep-prs skips late pr.list RPC results");
  core.stopDaemonSync({ disconnect: true });
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
  core.clearToast();
  host.wsMockActive = false;
  host.rpcHandler = async () => ({});
  core.mutateState((d) => {
    d.gitCache = prevPrGitCache;
  });

  // keep-confirm (the ONLY alert dialog)
  const { view: cfView, cx: cfCx } = mountView("keep-confirm", {
    title: "Delete?",
    destructive: true,
    action: { type: "unpin", tabId: "tb1" },
  });
  const cfTree = cfView.render(cfCx);
  clickElement(cfTree, "confirm-cancel");
  clickElement(cfTree, "confirm-ok");
  clickElement(cfTree, "confirm-close");

  // keep-confirm async delete awaits deleteThread before closing overlay
  const prevDelTabs = [...host.spaces[0].tabs];
  const prevDelPanes = [...host.panes];
  const prevDelTerms = [...host.terminals];
  try {
    host.spaces[0].tabs.push({
      id: "tb-del-qa",
      index: 6,
      name: "Delete QA",
      named: true,
      active: false,
      settled: false,
    });
    host.panes.push({
      pane: "p-del-qa",
      tab: "tb-del-qa",
      terminal: "term-del-qa",
      status: "idle",
      cwd: "/tmp/alpha",
      program: "claude",
    });
    host.terminals.push({ address: "term-del-qa", status: "idle", turn: 1 });
    core.mutateState((d) => {
      const now = Date.now();
      d.sessions["tb-del-qa"] = mkSessionView({
        now,
        id: "tb-del-qa",
        spaceId: "sp1",
        title: "Delete QA",
        ownActivity: "idle",
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
      });
    });
    const {
      view: cfDelView,
      cx: cfDelCx,
      props: cfDelProps,
    } = mountView("keep-confirm", {
      overlay: "ov-cf-del-async",
      title: "Delete?",
      destructive: true,
      action: { type: "delete", tabId: "tb-del-qa" },
    });
    const cfDelTree = cfDelView.render(cfDelCx);
    clickElement(cfDelTree, "confirm-ok");
    assert.equal(
      host.closedOverlays.includes(cfDelProps.overlay),
      false,
      "keep-confirm awaits deleteThread before closing"
    );
    await flushAsync();
    assert.ok(
      host.closedOverlays.includes(cfDelProps.overlay),
      "keep-confirm closes overlay after deleteThread completes"
    );
    assert.ok(
      host.runs.some((r) => r.cmd === "tab.close" && r.args?.id === "tb-del-qa"),
      "keep-confirm ran tab.close for deleted thread"
    );
  } finally {
    host.spaces[0].tabs = prevDelTabs;
    host.panes = prevDelPanes;
    host.terminals = prevDelTerms;
    core.mutateState((d) => {
      delete d.sessions["tb-del-qa"];
    });
  }

  // keep-settings (all 7 tabs + controls + shortcut badge + daemon RPC agent probe & remote folder browser)
  core.stopDaemonSync({ disconnect: true });
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
  core.clearToast();
  await flushAsync();
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "env.probe_agents") {
      return { agents: ["claude", "codex", "omo"], home: params.machine ? "/home/remote" : "/Users/tester" };
    }
    if (method === "fs.dirs") {
      return {
        cwd: params.path && params.path !== "~" ? params.path : "/home/remote",
        isGit: false,
        dirs: [{ name: "wt-dir", isGit: false }],
        total: 1,
        hasMore: false,
        truncated: false,
        partial: false,
        error: null,
      };
    }
    return {};
  };
  const { view: setView, cx: setCx } = mountView("keep-settings");
  await flushAsync();
  for (const navId of ["display", "automation", "storage", "system"]) {
    clickElement(setView.render(setCx), `set-nav-${navId}`);
    await flushAsync();
  }
  // Storage Locations settings controls (SSD/custom project, worktree, scratch paths + reset)
  clickElement(setView.render(setCx), "set-nav-storage");
  const stIds = collectIds(setView.render(setCx));
  assert.ok(
    stIds.includes("set-loc-projects-pick") &&
      stIds.includes("set-loc-worktrees-pick") &&
      stIds.includes("set-loc-scratch-pick"),
    "Storage tab renders pick buttons for projects, worktrees, and scratch locations"
  );
  setView.worktreeDirInput.set_value("/Volumes/FastSSD/wt");
  setView.worktreeDirInput.emit("change", {}, setCx);
  await flushAsync();
  assert.equal(core.getSettings().worktreeBaseDir, "/Volumes/FastSSD/wt");
  const modifiedLocTree = setView.render(setCx);
  assert.ok(
    collectIds(modifiedLocTree).includes("set-loc-worktrees-reset"),
    "Modified worktree location shows Reset button"
  );
  clickElement(modifiedLocTree, "set-loc-worktrees-reset");
  assert.equal(core.getSettings().worktreeBaseDir, "", "Resetting worktree location clears back to default");
  assert.equal(setView.worktreeDirInput.value(), "");

  clickElement(setView.render(setCx), "set-nav-system");
  await flushAsync();
  const agTabTree = setView.render(setCx);
  const agTexts = collectText(agTabTree);
  assert.ok(
    agTexts.some((t) => t.toLowerCase().includes("omo")),
    "System Agents card lists OmO"
  );
  assert.ok(
    !agTexts.some((t) => t.includes("~/.gemini") || t.includes("--plugin-dir") || t.includes("Strategy A")),
    "System Agents card hides internal hook paths and jargon"
  );
  assert.equal(setView.agentsLoaded, true, "keep-settings marks agentsLoaded after async env.probe_agents RPC");

  // 4-tab Bento topbar + Proposal B machine scope bar & override/reset
  const setIds = collectIds(agTabTree);
  assert.ok(
    setIds.includes("set-nav-display") &&
      setIds.includes("set-nav-automation") &&
      setIds.includes("set-nav-storage") &&
      setIds.includes("set-nav-system"),
    "Settings top bar renders all 4 Bento tabs"
  );
  host.machines = [{ name: "devbox", layout: "ready" }];
  clickElement(setView.render(setCx), "set-nav-storage");
  clickElement(setView.render(setCx), "set-scope-devbox");
  assert.equal(setView.targetMachine, "devbox");
  const remoteStorageIds = collectIds(setView.render(setCx));
  assert.ok(
    remoteStorageIds.includes("set-loc-projects-pick") &&
      remoteStorageIds.includes("set-loc-worktrees-pick") &&
      remoteStorageIds.includes("set-loc-scratch-pick"),
    "Remote machine scope in Storage tab still renders folder browser pick buttons"
  );
  clickElement(setView.render(setCx), "set-loc-worktrees-pick");
  await flushAsync();
  assert.equal(
    setView.browsingLoc?.key,
    "worktreeBaseDir",
    "Clicking remote worktree pick opens remote FolderBrowserController"
  );
  const fbSettingsTree = setView.render(setCx);
  assert.ok(collectIds(fbSettingsTree).includes("fb-select"), "Remote settings folder browser renders fb-select");
  pressKey(fbSettingsTree, "keep-settings-card-wrap", "escape");
  assert.equal(setView.browsingLoc, null, "Escape closes FolderBrowserController back to Settings");
  clickElement(setView.render(setCx), "set-loc-worktrees-pick");
  await flushAsync();
  const pickedRemotePath = setView.browser.cwd;
  assert.ok(Boolean(pickedRemotePath), "Remote folder browser resolves cwd on devbox");
  clickElement(setView.render(setCx), "fb-select");
  assert.equal(setView.browsingLoc, null, "fb-select closes folder browser");
  assert.equal(
    core.getMachineSettings("devbox").worktreeBaseDir,
    pickedRemotePath,
    "Remote fb-select saves chosen path to machine settings"
  );
  core.stopDaemonSync({ disconnect: true });
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
  core.clearToast();
  host.wsMockActive = false;
  host.rpcHandler = async () => ({});

  // keep-banner: schema incompatibility, daemon_offline & peer not_installed banners + keep-settings/keep-sidebar alerts
  {
    const prevDaemonStatus = host.shared.get("keep.daemonStatus");
    const prevDaemonPeers = host.shared.get("keep.daemonPeers");
    const prevLocalHostLabel = host.shared.get("keep.localHostLabel");
    const prevMachines = host.machines;
    const prevFocusedBn = host.focused;
    host.shared.set("keep.localHostLabel", "test-air");
    const { view: dBnView, cx: dBnCx } = mountView("keep-banner");
    host.shared.set("keep.daemonStatus", {
      status: "incompatible",
      errorCode: "server_too_old",
      clientSchema: 1,
      serverSchemaRange: { min: 0, max: 0 },
    });
    const incompTree = dBnView.render(dBnCx);
    assert.ok(
      collectIds(incompTree).includes("banner-daemon-reconnect"),
      "keep-banner renders reconnect button on incompatible schema"
    );
    assert.ok(
      collectText(incompTree).join(" ").includes("Local (test-air)"),
      "keep-banner names local host on incompatible schema"
    );

    host.shared.set("keep.daemonStatus", {
      status: "disconnected",
      errorCode: "daemon_offline",
      clientSchema: 1,
      serverSchemaRange: null,
    });
    const offlineTree = dBnView.render(dBnCx);
    assert.ok(
      collectIds(offlineTree).includes("banner-daemon-reconnect"),
      "keep-banner renders reconnect button when daemon is offline"
    );
    assert.ok(
      collectText(offlineTree).join(" ").includes("Local (test-air)"),
      "keep-banner names local host when local daemon is offline"
    );

    // Settings (machines tab) must reflect local disconnected state cleanly (never hardcoded Online)
    const { view: setOffView, cx: setOffCx } = mountView("keep-settings", { tab: "machines" });
    const setOffText = collectText(setOffView.render(setOffCx)).join(" ");
    assert.ok(
      setOffText.includes("This computer (test-air)"),
      "keep-settings shows local hostname on local machine row"
    );
    assert.ok(
      setOffText.includes(core.t("settings.machineStateOffline")) && !setOffText.includes(core.t("settings.online")),
      "keep-settings shows offline pill instead of hardcoded Online when daemon is disconnected"
    );
    setOffView.close?.();

    // Remote peer unreachable/reconnecting triggers banner only when focused on a tab of that machine, and flags settings + sidebar
    host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
    host.spaces.push({
      id: "sp-rem-mbp",
      index: 9,
      name: "rem-proj",
      folder: "/repo/rem",
      machine: "mbp",
      tabs: [{ id: "mbp/tb-rem1", index: 1, name: "Rem", named: true, active: false, settled: false }],
    });
    host.machines = [
      { name: null, status: "connected" },
      { name: "mbp", state: "connected", target: "ssh://mbp" },
    ];
    host.focused = { space: "sp-rem-mbp", tab: "mbp/tb-rem1", pane: "p-rem" };
    host.shared.set("keep.daemonPeers", [
      {
        core_id: "c-mbp",
        name: "mbp",
        target: "mbp",
        via: false,
        state: "unreachable",
        error_code: "ssh_failed",
        message: "timed out",
        protocol_mismatch: false,
      },
    ]);
    assert.equal(
      core.syncHostChrome().bannerNeeded,
      true,
      "syncHostChrome unhides banner when focused remote tab peer is unreachable"
    );
    const remDiscText = collectText(dBnView.render(dBnCx)).join(" ");
    assert.ok(
      remDiscText.includes("Remote machine mbp") && remDiscText.includes("ssh_failed"),
      "keep-banner names disconnected remote machine on active remote tab"
    );
    const { view: setRemView, cx: setRemCx } = mountView("keep-settings", { tab: "machines" });
    const setRemText = collectText(setRemView.render(setRemCx)).join(" ");
    assert.ok(
      setRemText.includes(core.t("settings.machineStateUnreachable")),
      "keep-settings shows unreachable pill when remote peer is unreachable"
    );
    assert.ok(setRemText.includes("timed out"), "keep-settings shows remote peer unreachable hint");
    setRemView.close?.();
    host.focused = prevFocusedBn;
    host.spaces = host.spaces.filter((sp) => sp.id !== "sp-rem-mbp");

    host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
    host.shared.set("keep.daemonPeers", [
      {
        core_id: "c-miss1",
        name: "vps1",
        target: "vps1",
        via: false,
        state: "not_installed",
        error_code: "not_installed",
        protocol_mismatch: false,
      },
    ]);
    const notInstSingleTree = dBnView.render(dBnCx);
    const notInstSingleIds = collectIds(notInstSingleTree);
    const notInstSingleText = collectText(notInstSingleTree).join(" ");
    assert.ok(
      notInstSingleIds.includes("banner-open-machines"),
      "keep-banner renders Machines button on not_installed peer"
    );
    assert.ok(
      notInstSingleIds.includes("banner-refresh-peers"),
      "keep-banner renders Refresh button on not_installed peer"
    );
    assert.ok(
      notInstSingleText.includes("vps1") && notInstSingleText.includes("herdr-keepd"),
      "keep-banner names not_installed peer"
    );
    const prevOvLen = host.overlays.length;
    clickElement(notInstSingleTree, "banner-open-machines");
    assert.equal(host.overlays.length, prevOvLen + 1);
    assert.equal(host.overlays.at(-1)?.spec?.mod, "keep-settings");
    assert.equal(host.overlays.at(-1)?.spec?.props?.tab, "machines");

    host.shared.set("keep.daemonPeers", [
      {
        core_id: "c-miss1",
        name: "vps1",
        target: "vps1",
        via: false,
        state: "not_installed",
        error_code: "not_installed",
        protocol_mismatch: false,
      },
      {
        core_id: "c-miss2",
        name: "vps2",
        target: "vps2",
        via: false,
        state: "not_installed",
        error_code: "not_installed",
        protocol_mismatch: false,
      },
    ]);
    const notInstMultiTree = dBnView.render(dBnCx);
    const notInstMultiText = collectText(notInstMultiTree).join(" ");
    assert.ok(notInstMultiText.includes("vps1"), "keep-banner shows first not_installed peer");
    clickElement(notInstMultiTree, "banner-dismiss-peer");
    const afterDismissText = collectText(dBnView.render(dBnCx)).join(" ");
    assert.ok(afterDismissText.includes("vps2"), "dismissing first not_installed peer surfaces next peer vps2");
    core.mutateUi((u) => {
      u.dismissedPeerAlerts = [];
    });

    // keep-settings (tab: machines): not_installed pill + hint + copy-install-prompt button
    host.machines = [
      { name: null, status: "connected" },
      { name: "vps1", state: "connected", target: "ssh://vps1" },
    ];
    const { view: setMissView, cx: setMissCx } = mountView("keep-settings", { tab: "machines" });
    const setMissTree = setMissView.render(setMissCx);
    const setMissText = collectText(setMissTree).join(" ");
    assert.ok(setMissText.includes("keepd not installed"), "keep-settings renders keepd not installed status pill");
    assert.ok(
      setMissText.includes("Install herdr-keepd (--daemon-only) on vps1"),
      "keep-settings renders not_installed hint"
    );
    assert.ok(
      collectIds(setMissTree).includes("set-m-copy-keepd-vps1"),
      "keep-settings renders copy install prompt button"
    );
    clickElement(setMissTree, "set-m-copy-keepd-vps1");
    assert.ok(
      host.clipboard.at(-1)?.includes("--daemon-only") && host.clipboard.at(-1)?.includes("RECIPE.md"),
      "Copy install prompt puts RECIPE.md --daemon-only prompt onto clipboard"
    );
    const setMissCopiedText = collectText(setMissView.render(setMissCx)).join(" ");
    assert.ok(setMissCopiedText.includes("Copied"), "Copy install prompt button transitions to Copied state");

    // keep-sidebar footer: sb-footer-machines shows blocked notif dot when a remote peer is not_installed
    const { view: sbMissView, cx: sbMissCx } = mountView("keep-sidebar");
    const findById = (node, id) => {
      let found = null;
      walkTree(node, (n) => {
        if (!found && (n._meta?.id === id || n._meta?.props?.id === id)) found = n;
      });
      return found;
    };
    const sbMissTree = sbMissView.render(sbMissCx);
    const badgeWithMiss = findById(sbMissTree, "sb-footer-machines");
    assert.ok(
      badgeWithMiss?._meta?.children?.some((ch) => "rounded_full" in (ch?._meta?.props || {})),
      "keep-sidebar sb-footer-machines shows attention dot when remote peer is not_installed"
    );
    const sbMissTip = collectTooltips(sbMissTree).get("sb-footer-machines") || "";
    assert.ok(
      sbMissTip.includes("vps1") && sbMissTip.includes("vps2"),
      "sb-footer-machines tooltip names affected remote machines"
    );

    if (prevDaemonStatus === undefined) host.shared.delete("keep.daemonStatus");
    else host.shared.set("keep.daemonStatus", prevDaemonStatus);
    if (prevDaemonPeers === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", prevDaemonPeers);
    if (prevLocalHostLabel === undefined) host.shared.delete("keep.localHostLabel");
    else host.shared.set("keep.localHostLabel", prevLocalHostLabel);
    host.machines = prevMachines;
    host.focused = prevFocusedBn;

    const badgeClean = findById(sbMissView.render(sbMissCx), "sb-footer-machines");
    assert.ok(
      !badgeClean?._meta?.children?.some((ch) => "rounded_full" in (ch?._meta?.props || {})),
      "keep-sidebar sb-footer-machines clears attention dot once peers/machines are healthy"
    );
  }
  assert.equal(setView.worktreeDirInput.value(), pickedRemotePath);
  setView.worktreeDirInput.set_value("/srv/devbox-wt");
  setView.worktreeDirInput.emit("change", {}, setCx);
  await flushAsync();
  assert.equal(core.getMachineSettings("devbox").worktreeBaseDir, "/srv/devbox-wt");
  assert.equal(core.getSettings().worktreeBaseDir, "", "Per-machine worktree override leaves local default untouched");
  clickElement(setView.render(setCx), "set-scope-reset");
  assert.equal(core.hasMachineOverride("devbox"), false, "set-scope-reset clears per-machine overrides");
  assert.equal(setView.worktreeDirInput.value(), "");
  clickElement(setView.render(setCx), "set-scope-local");
  host.machines = [{ name: null, status: "connected" }];

  clickElement(setView.render(setCx), "set-nav-display");
  clickElement(setView.render(setCx), "set-fav");
  assert.equal(core.getSettings().showRepoFavicons, false, "set-fav toggles showRepoFavicons");
  clickElement(setView.render(setCx), "set-fav-reset");
  assert.equal(core.getSettings().showRepoFavicons, true, "set-fav-reset restores default true");
  clickElement(setView.render(setCx), "set-filelinks");
  assert.equal(core.getSettings().openFileLinksInPanel, false, "set-filelinks turns terminal file links off");
  clickElement(setView.render(setCx), "set-filelinks-reset");
  assert.equal(core.getSettings().openFileLinksInPanel, true, "set-filelinks-reset restores default true");

  clickElement(setView.render(setCx), "set-ux-attn");
  const modifiedGeneralTree = setView.render(setCx);
  assert.ok(
    collectIds(modifiedGeneralTree).includes("set-ux-attn-reset"),
    "Modified General setting shows Reset button even when uxHighlightNeedsYou=false"
  );

  // zedDialogFrame: scrim closes non-modal dialogs, does NOT close modal keep-confirm
  const preScrimClosed = host.closedOverlays.length;
  clickElement(setView.render(setCx), "keep-settings-card-scrim");
  assert.equal(host.closedOverlays.length, preScrimClosed + 1, "Scrim click closes non-modal zedDialogFrame");
  const cfPreScrim = host.closedOverlays.length;
  clickElement(cfTree, "keep-confirm-card-scrim");
  assert.equal(host.closedOverlays.length, cfPreScrim, "Modal keep-confirm scrim click does NOT dismiss dialog");

  // keep-project-filter renders pf-menu-* only on non-scratch rows
  const { view: pfOnlyView, cx: pfOnlyCx } = mountView("keep-project-filter", { projects: core.getAllProjects() });
  const pfIds = collectIds(pfOnlyView.render(pfOnlyCx));
  assert.ok(
    pfIds.some((id) => id.startsWith("pf-menu-")),
    "keep-project-filter renders single overflow menu button on projects"
  );
  assert.ok(
    !pfIds.includes(`pf-menu-${core.SCRATCH_PROJECT_KEY}`),
    "keep-project-filter omits overflow menu on No project"
  );

  // keep-context-menu mode:'project' (palette swatch, inline rename, open, copy) + cm-reset-title
  const alphaProj = core.getAllProjects().find((p) => p.name === "alpha");
  const { view: cmProjView, cx: cmProjCx } = mountView("keep-context-menu", {
    mode: "project",
    projectKey: alphaProj.persistedKey || alphaProj.key,
    projectName: alphaProj.name,
    folder: alphaProj.folder,
    machine: null,
    spaceId: alphaProj.spaceIds?.[0] || "sp1",
    color: alphaProj.color,
  });
  const cmProjTree = cmProjView.render(cmProjCx);
  assert.ok(collectIds(cmProjTree).includes("cm-proj-col-2"), "Project menu renders 8 OKLCH swatches");
  clickElement(cmProjTree, "cm-proj-col-2");
  assert.equal(core.getAllProjects().find((p) => p.folder === alphaProj.folder).color, core.PROJECT_QUICK_SWATCHES[2]);
  cmProjView.renameInput.set_value("Alpha Renamed");
  clickElement(cmProjTree, "cm-proj-rename-ok");
  assert.equal(core.getAllProjects().find((p) => p.folder === alphaProj.folder).name, "Alpha Renamed");

  // Thread context menu shows cm-reset-title only when titleSource === 'manual'
  core.mutateState((d) => {
    d.sessions.tb1 = mkSessionView({ ...(d.sessions.tb1 || { id: "tb1" }), titleSource: "manual", title: "Locked" });
  });
  const { view: cmManualView, cx: cmManualCx } = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1" });
  assert.ok(
    collectIds(cmManualView.render(cmManualCx)).some((id) => id.startsWith("cm-reset-title")),
    "Context menu shows Restore auto title when manual"
  );

  // keep-dormant recovers remote cwd/branch/title from props().snapshot & space fallback even when st.sessions lacks prefixed key
  const { view: dmRemView, cx: dmRemCx } = mountView("keep-dormant", {
    tabId: "devbox/tb-remote-missing",
    snapshot: {
      cwd: "/srv/my-remote-repo",
      branch: "feat/remote-dormant",
      title: "Remote Dormant Task",
      machine: "devbox",
      agent: "claude",
    },
  });
  const dmRemText = collectText(dmRemView.render(dmRemCx)).join(" ");
  assert.ok(
    dmRemText.includes("/srv/my-remote-repo") && dmRemText.includes("Remote Dormant Task"),
    "keep-dormant displays embedded snapshot folder and title"
  );

  // keep-dormant preserves explicit manual title starting with "π"
  core.mutateState((d) => {
    d.sessions["tb-pi-manual"] = mkSessionView({
      id: "tb-pi-manual",
      spaceId: "sp1",
      title: "π calculations",
      titleSource: "manual",
    });
  });
  const { view: dmPiView, cx: dmPiCx } = mountView("keep-dormant", {
    tabId: "tb-pi-manual",
    snapshot: { cwd: "/tmp/alpha", title: "Thread 3" },
  });
  const dmPiText = collectText(dmPiView.render(dmPiCx)).join(" ");
  assert.ok(dmPiText.includes("π calculations"), "keep-dormant preserves manual title starting with pi");
  assert.ok(
    !dmPiText.includes("Thread 3"),
    "keep-dormant does not fall back to placeholder when manual title starts with pi"
  );

  // keep-header hides duplicate hdr-settle icon when uxGroupAttention promotes hdr-primary-act (Settle/Un-settle)
  core.wakeThread("tb1");
  core.unsettleThread("tb1");
  core.updateSettings({ uxGroupAttention: true });
  const { view: hdAttnView, cx: hdAttnCx } = mountView("keep-header");
  const hdAttnIds = collectIds(hdAttnView.render(hdAttnCx));
  assert.ok(hdAttnIds.includes("hdr-primary-act"), "Header renders promoted primary action when uxGroupAttention=true");
  assert.ok(!hdAttnIds.includes("hdr-settle"), "Header omits duplicate hdr-settle when hdr-primary-act is shown");
  core.updateSettings({ uxGroupAttention: false });

  // keep-dormant
  core.settleThread("tb3", "manual");
  const { view: dmView, cx: dmCx } = mountView("keep-dormant", { tabId: "tb3" });
  const dmTree = dmView.render(dmCx);
  for (const id of ["dormant-copy-sid", "dormant-resume-primary", "dormant-resume-keep", "dormant-delete"]) {
    clickElement(dmTree, id);
  }
}

// --- (10b) QuickJS No-Timer Parity (Toast Auto-Dismiss, RPC Dialogs & Compact Dialog Scale) ---
{
  const findCardProps = (tree, id) => findById(tree, id)?.node?._meta?.props || null;

  // Assert host.wsMockActive RPC dialogs succeed without global setTimeout/clearTimeout and use compact card sizes
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "fs.repos") {
      return { repos: [{ name: "alpha-repo", path: "/Users/tester/workspace/alpha-repo" }], warnings: [] };
    }
    if (method === "fs.dirs") {
      return {
        cwd: params.path === "~" ? "/home/remote" : params.path || "/home/remote",
        isGit: false,
        dirs: [{ name: "remote-dir", path: "/home/remote/remote-dir", isGit: true }],
        total: 1,
        hasMore: false,
        truncated: false,
        partial: false,
        error: null,
      };
    }
    if (method === "fs.stat") {
      return {
        path: "~",
        expanded: "/home/remote",
        canonical: "/home/remote",
        exists: true,
        isDir: true,
        home: "/home/remote",
      };
    }
    if (method === "pr.list") {
      return { prs: [] };
    }
    return {};
  };

  try {
    // 1. keep-new-project: compact card (520x400) & browser (600x440), remote fs.repos + fs.dirs work without setTimeout
    const { view: npCompactView, cx: npCompactCx } = mountView("keep-new-project", { machine: "gpu-box" });
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    await flushAsync();
    assert.equal(
      npCompactView.discoveredRepos.length,
      1,
      "keep-new-project discovers remote repos without global setTimeout"
    );
    const npCard = findCardProps(npCompactView.render(npCompactCx), "keep-new-project-card");
    assert.equal(npCard?.w, 520, "keep-new-project compact width === 520");
    assert.equal(npCard?.h, 400, "keep-new-project compact height === 400");
    assert.equal(npCard?.rounded, 0, "keep-new-project card uses square corners (rounded 0)");

    clickElement(npCompactView.render(npCompactCx), "np-browse");
    await flushAsync();
    assert.equal(npCompactView.browsing, true, "keep-new-project opens remote folder browser");
    assert.equal(
      npCompactView.browser.dirs.length,
      1,
      "FolderBrowserController loads remote dirs without global setTimeout"
    );
    const npBrowserTree = npCompactView.render(npCompactCx);
    const npBrowserCard = findCardProps(npBrowserTree, "keep-new-project-card");
    assert.equal(npBrowserCard?.w, 600, "keep-new-project folder browser width === 600");
    assert.equal(npBrowserCard?.h, 440, "keep-new-project folder browser height === 440");
    const remHostHeader = findById(npBrowserTree, "fb-host-header")?.node;
    assert.ok(remHostHeader, "Remote FolderBrowser renders fb-host-header bar");
    const remHeaderTexts = collectText(remHostHeader).join(" ");
    assert.ok(
      remHeaderTexts.includes("🌐 gpu-box"),
      `Remote FolderBrowser header shows emoji + lowercase host name, got: ${remHeaderTexts}`
    );
    const remHostTextNode = remHostHeader?._meta?.children?.[0]?._meta?.children?.[1];
    assert.ok(
      remHostTextNode && "flex_1" in remHostTextNode._meta.props && "min_w" in remHostTextNode._meta.props,
      "FolderBrowser host label uses flex_1 + min_w(0) so GPUI never collapses it to 0px"
    );
    const remBrowserTexts = collectText(npBrowserTree).join("\n");
    assert.ok(
      !remBrowserTexts.includes("Remote · @") && !remBrowserTexts.includes("원격 · @"),
      "Remote FolderBrowser omits duplicate footer host label"
    );
    clickElement(npBrowserTree, "fb-close");
    npCompactView.close?.();

    const { view: npLocalBrowserView, cx: npLocalBrowserCx } = mountView("keep-new-project", {
      machine: null,
      openBrowser: true,
    });
    await flushAsync();
    const locBrowserTree = npLocalBrowserView.render(npLocalBrowserCx);
    const locHeaderTexts = collectText(findById(locBrowserTree, "fb-host-header")?.node).join(" ");
    assert.ok(
      locHeaderTexts.includes("💻 Local") || locHeaderTexts.includes("💻 로컬"),
      `Local FolderBrowser header shows laptop emoji + Local/로컬, got: ${locHeaderTexts}`
    );
    const locBrowserTexts = collectText(locBrowserTree).join("\n");
    assert.ok(
      !locBrowserTexts.includes("Local filesystem") && !locBrowserTexts.includes("로컬 파일 시스템"),
      "Local FolderBrowser omits duplicate footer host label"
    );
    clickElement(locBrowserTree, "fb-close");
    npLocalBrowserView.close?.();

    // 2. keep-new-thread compact card (520x412)
    const { view: ntCompactView, cx: ntCompactCx } = mountView("keep-new-thread", {});
    await flushAsync();
    const ntCard = findCardProps(ntCompactView.render(ntCompactCx), "keep-new-thread-card");
    assert.equal(ntCard?.w, 520, "keep-new-thread compact width === 520");
    assert.equal(ntCard?.h, 412, "keep-new-thread compact height === 412");
    assert.equal(ntCard?.rounded, 0, "keep-new-thread card uses square corners (rounded 0)");
    ntCompactView.showAgents = true;
    const ntPopoverCard = findCardProps(ntCompactView.render(ntCompactCx), "nt-agent-popover");
    assert.equal(ntPopoverCard?.rounded, 0, "nt-agent-popover uses square corners (rounded 0)");
    ntCompactView.close?.();

    // 3. keep-confirm compact card (420x184)
    const { view: cfCompactView, cx: cfCompactCx } = mountView("keep-confirm", {
      title: "Confirm",
      message: "Proceed?",
      action: { type: "unpin", tabId: "tb1" },
    });
    const cfCard = findCardProps(cfCompactView.render(cfCompactCx), "keep-confirm-card");
    assert.equal(cfCard?.w, 420, "keep-confirm compact width === 420");
    assert.equal(cfCard?.h, 184, "keep-confirm compact height === 184");
    assert.equal(cfCard?.rounded, 0, "keep-confirm card uses square corners (rounded 0)");
    cfCompactView.close?.();

    // 4. keep-prs compact card (660x470)
    const { view: prCompactView, cx: prCompactCx } = mountView("keep-prs", {});
    await flushAsync();
    const prCard = findCardProps(prCompactView.render(prCompactCx), "keep-prs-card");
    assert.equal(prCard?.w, 660, "keep-prs compact width === 660");
    assert.equal(prCard?.h, 470, "keep-prs compact height === 470");
    assert.equal(prCard?.rounded, 0, "keep-prs card uses square corners (rounded 0)");
    prCompactView.close?.();

    // 5. keep-settings Bento card (940x640)
    const { view: stCompactView, cx: stCompactCx } = mountView("keep-settings", {});
    await flushAsync();
    const stCard = findCardProps(stCompactView.render(stCompactCx), "keep-settings-card");
    assert.equal(stCard?.w, 940, "keep-settings Bento width === 940");
    assert.equal(stCard?.h, 640, "keep-settings Bento height === 640");
    assert.equal(stCard?.rounded, 0, "keep-settings card uses square corners (rounded 0)");
    stCompactView.close?.();

    // 6. keep-banner mount & close() cleanup + sidebar toast auto-dismiss without global setTimeout
    const { view: bnTimerView, cx: bnTimerCx } = mountView("keep-banner");
    bnTimerView.render(bnTimerCx);
    bnTimerView.close?.();

    const scheduledToastTimers = [];
    let toastNotifyCount = 0;
    const hdrToastCx = Object.assign(makeCx(), {
      notify() {
        toastNotifyCount++;
      },
      timer: {
        after(ms, fn) {
          scheduledToastTimers.push({ ms, fn });
        },
      },
    });
    const hdrToastView = new modClasses["keep-header"]();
    hdrToastView.init({}, hdrToastCx);
    await flushAsync();
    const { view: sbToastView, cx: sbToastCx } = mountView("keep-sidebar");

    core.clearToast();
    scheduledToastTimers.length = 0;
    toastNotifyCount = 0;
    core.showToast("Toast without setTimeout");
    const toastObj = core.getState().ui.toast;
    assert.ok(toastObj, "showToast sets toast even without global setTimeout");
    assert.ok(toastObj.expiresAt >= toastObj.createdAt + 4900, "showToast stamps ~5000ms expiresAt");

    sbToastView.render(sbToastCx);
    const expiryTimer = scheduledToastTimers.find((t) => t.ms >= 4800 && t.ms <= 5200);
    assert.ok(
      expiryTimer,
      `Expected ~5s toast expiry timer via keep-header timer provider, got ${JSON.stringify(scheduledToastTimers.map((t) => t.ms))}`
    );
    assert.ok(core.getState().ui.toast, "Toast remains visible until timer fires");
    expiryTimer.fn();
    assert.equal(core.getState().ui.toast, null, "syncToastTimer clears toast when 5s timer fires");

    // Already-expired toast clears immediately during syncToastTimer without leaking extra timers
    scheduledToastTimers.length = 0;
    toastNotifyCount = 0;
    core.showToast("Expired toast");
    core.mutateUi((d) => {
      if (d.toast) d.toast.expiresAt = Date.now() - 10;
    });
    hdrToastView.render(hdrToastCx);
    assert.equal(core.getState().ui.toast, null, "Expired toast clears immediately on syncToastTimer");
    assert.ok(toastNotifyCount >= 1, "Clearing expired toast notifies keep-header");
    hdrToastView.close?.();

    // Unsettled sleeping active card displays moon/sleeping status in inbox, and deleted tombstone tabs stay hidden
    const prevSpacesUi = host.spaces;
    const prevPanesUi = host.panes;
    const prevTermsUi = host.terminals;
    const prevAgentsUi = host.agents;
    const prevActUi = core.getState().ui.viewingSettledTab;
    try {
      host.spaces = [
        {
          id: "sp-sleep-ui",
          name: "SleepProj",
          folder: "/tmp/sleep-proj",
          tabs: [
            { id: "tb-inbox-sleep", index: 1, name: "Sleepy Active", named: true, active: false },
            { id: "tb-deleted-ui", index: 2, name: "Deleted Ghost", named: true, active: false },
          ],
        },
      ];
      host.panes = [
        {
          pane: "p-is",
          tab: "tb-inbox-sleep",
          mod: "keep-dormant",
          props: { snapshot: { agent: "claude", title: "Sleepy Active", cwd: "/tmp/sleep-proj" } },
        },
        { pane: "p-du", tab: "tb-deleted-ui", mod: "keep-dormant" },
      ];
      host.terminals = [];
      host.agents = [];
      core.startDaemonSync();
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      host._activeWsPush?.({
        type: "event",
        event: "state.snapshot",
        core_id: "local-1",
        data: {
          snapshot: {
            head_seq: 10,
            projects: {},
            sessions: {
              "tb-inbox-sleep": mkSessionView({
                id: "tb-inbox-sleep",
                spaceId: "sp-sleep-ui",
                title: "Sleepy Active",
                shelf: "active",
                residency: "unloaded",
                ownActivity: "idle",
              }),
            },
            deleted_tabs: ["tb-deleted-ui"],
            settings: {},
          },
        },
      });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      sbToastView._modelCache = null;
      const sbSleepTree = sbToastView.render(sbToastCx);
      const inboxRow = findById(sbSleepTree, "th-item-tb-inbox-sleep")?.node;
      assert.ok(inboxRow, "Active inbox renders unsettled unloaded row");
      const inboxRowTexts = collectText(inboxRow).join(" ");
      assert.ok(
        inboxRowTexts.includes("Sleeping") || inboxRowTexts.includes("절전 중"),
        `Expected sleeping label on unsettled sleeping inbox card, got: ${inboxRowTexts}`
      );
      assert.equal(
        findById(sbSleepTree, "th-item-tb-deleted-ui")?.node ?? null,
        null,
        "Deleted tombstone tab is hidden from keep-sidebar"
      );
    } finally {
      core.closeProjectHome();
      core.stopDaemonSync({ disconnect: true });
      host.spaces = prevSpacesUi;
      host.panes = prevPanesUi;
      host.terminals = prevTermsUi;
      host.agents = prevAgentsUi;
      core.mutateState((d) => {
        delete d.sessions["tb-inbox-sleep"];
        d.ui.viewingSettledTab = prevActUi;
      });
    }

    sbToastView.close?.();
  } finally {
    core.stopDaemonSync({ disconnect: true });
    core.clearToast();
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
  }
}

// --- (11) i18n Live Multi-Mod Switching (ko <-> en <-> system + Herdr host sync, 0 input leaks) ---
{
  host.execImpl = async () => ({ code: 1, stdout: "", stderr: "" });
  host.settings = { font_size: 14, ui_font_size: 13, zoom: 1, dark: true, font_family: "JetBrains Mono" };
  seedWorkspace();
  core.settleThread("tb3", "manual");

  const setM = mountView("keep-settings");
  const sbM = mountView("keep-sidebar");
  const hdM = mountView("keep-header");
  const shM = mountView("keep-side-head");
  const phM = mountView("keep-panel-head");
  const dtM = mountView("keep-details");
  const dfM = mountView("keep-diff");
  const flM = mountView("keep-files");
  const bnM = mountView("keep-banner");
  const snM = mountView("keep-snooze", { tabId: "tb1", title: "Active Thread" });
  const pfM = mountView("keep-project-filter", { projects: core.getAllProjects() });
  const cmM = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1" });
  const cfM = mountView("keep-confirm", { title: "확인", message: "테스트", action: { type: "unpin", tabId: "tb1" } });
  const prM = mountView("keep-prs");
  const npM = mountView("keep-new-project");
  const dmM = mountView("keep-dormant", { tabId: "tb3" });
  await flushAsync();
  core.stopDaemonSync({ disconnect: true });
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
  core.clearToast();

  const textStr = (m) => {
    host.props = m.props;
    return collectText(m.view.render(m.cx)).join("\n");
  };

  // Switch to Korean via Settings segmented button -> all mods re-render in Korean
  host.props = setM.props;
  clickElement(setM.view.render(setM.cx), "lang-ko");
  assert.equal(core.getLanguageSetting(), "ko");
  assert.equal(core.getActiveLocale(), "ko");

  assert.ok(textStr(setM).includes("화면 · 사이드바"));
  assert.ok(textStr(setM).includes("언어"));
  assert.ok(collectIds(setM.view.render(setM.cx)).includes("set-language-reset"));

  const sbKo = textStr(sbM);
  assert.ok(sbKo.includes("받은함"), "keep-sidebar footer mode shows Korean 받은함");

  const ntKoM = mountView("keep-new-thread", { isScratch: true });
  const ntKo = textStr(ntKoM);
  assert.ok(
    ntKo.includes("프로젝트 없음") && ntKo.includes("새 프로젝트 추가...") && ntKo.includes("시작"),
    "keep-new-thread launcher renders Korean"
  );
  assert.equal(ntKoM.view.searchInput.placeholder, "프로젝트 검색 (↑/↓ 이동 · Enter 시작)...");
  await flushAsync();
  assert.equal(sbM.view.search.placeholder, "검색", "keep-sidebar search InputState placeholder switches to Korean");
  assert.ok(textStr(sbM).includes("받은함"), "keep-sidebar renders cleanly after search InputState sync");

  assert.ok(textStr(phM).includes("변경 사항") && textStr(phM).includes("세부 정보"), "keep-panel-head renders Korean");
  resetLayout({ panelTab: "details" });
  const dtKoTxt = textStr(dtM);
  assert.ok(
    dtKoTxt.includes("스레드 상태") && !dtKoTxt.includes("상태 머신") && !dtKoTxt.includes("상단 헤더에서 바로 제어"),
    "keep-details renders clean Korean without jargon or hint"
  );
  resetLayout({ panelTab: "diff" });
  const prevWsKoDiff = host.wsMockActive;
  const prevRpcKoDiff = host.rpcHandler;
  host.wsMockActive = true;
  host.rpcHandler = async (method) =>
    method === "fs.diff" ? { cwd: "/tmp/alpha", repoRoot: null, statusLines: [], diffLines: [] } : {};
  try {
    assert.ok(textStr(dfM).includes("Diff 불러오는 중..."), "keep-diff renders Korean loading on Frame 0");
    await flushAsync();
    assert.ok(textStr(dfM).includes("작업 트리가 깨끗합니다"), "keep-diff renders Korean");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.wsMockActive = prevWsKoDiff;
    host.rpcHandler = prevRpcKoDiff;
  }
  resetLayout({ panelTab: "files" });
  host.props = flM.props;
  const flTreeKo = flM.view.render(flM.cx);
  const flTxtKo = collectText(flTreeKo).join("\n");
  assert.ok(
    flTxtKo.includes("작업 공간 없음") || flTxtKo.includes("파일") || flTxtKo.includes("폴더"),
    "keep-files renders Korean"
  );
  assert.equal(collectTooltips(flTreeKo).get("files-refresh"), "새로고침");
  resetLayout({ panelTab: "diff" });

  host.focused = { space: "sp1", tab: "tb3", pane: "p3" };
  assert.ok(textStr(bnM).includes("데몬"), "keep-banner renders Korean daemon offline alert");
  host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
  host.shared.set("keep.daemonPeers", [
    {
      core_id: "c-ko-miss",
      name: "vps1",
      target: "vps1",
      via: false,
      state: "not_installed",
      error_code: "not_installed",
      protocol_mismatch: false,
    },
  ]);
  assert.ok(
    textStr(bnM).includes("원격 머신 vps1에 herdr-keepd가 설치되어 있지 않습니다"),
    "keep-banner renders Korean not_installed peer alert"
  );
  host.shared.delete("keep.daemonPeers");
  assert.equal(textStr(bnM), "", "keep-banner hides settled duplicate over keep-dormant pane");
  const prevPanesKo = host.panes;
  host.panes = host.panes.map((p) => (p.tab === "tb3" ? { pane: "p3", tab: "tb3", cwd: "/tmp/alpha" } : p));
  assert.ok(textStr(bnM).includes("정리됨"), "keep-banner renders Korean settled thread banner when connected");
  host.panes = prevPanesKo;
  host.focused = { space: "sp1", tab: "tb1", pane: "p1" };

  const snKo = textStr(snM);
  assert.ok(snKo.includes("다시 알림 옵션 편집...") && snKo.includes("설정"), "keep-snooze renders Korean");
  assert.ok(
    textStr(pfM).includes("프로젝트 필터") && textStr(pfM).includes("모든 프로젝트"),
    "keep-project-filter renders Korean"
  );
  assert.ok(
    textStr(cmM).includes("스레드 고정") && textStr(cmM).includes("스레드 삭제"),
    "keep-context-menu renders Korean"
  );
  assert.ok(textStr(cfM).includes("취소"), "keep-confirm renders Korean");
  assert.ok(textStr(prM).includes("Pull Request") && textStr(prM).includes("닫기"), "keep-prs renders Korean");
  host.props = prM.props;
  assert.equal(
    collectTooltips(prM.view.render(prM.cx)).get("prs-close"),
    "닫기",
    "zedDlgHead close tooltip renders Korean '닫기'"
  );
  const npKoTxt = textStr(npM);
  assert.ok(
    npKoTxt.includes("추가 후 프로젝트 홈 열기") && npKoTxt.includes("호스트") && !npKoTxt.includes("newProject."),
    "keep-new-project A2 renders Korean without raw i18n keys"
  );
  const dmKo = textStr(dmM);
  assert.ok(dmKo.includes("다시 열기 및 재개") && dmKo.includes("여기서 재개"), "keep-dormant renders Korean");
  host.props = shM.props;
  assert.ok(
    collectTooltips(shM.view.render(shM.cx)).get("side-toggle-btn")?.includes("사이드바 토글"),
    "keep-side-head tooltip renders Korean"
  );

  // Switch back to English via Settings segmented button
  host.props = setM.props;
  clickElement(setM.view.render(setM.cx), "lang-en");
  assert.equal(core.getActiveLocale(), "en");
  assert.ok(textStr(setM).includes("Display"));
  assert.ok(textStr(sbM).includes("Inbox"));
  const ntEnM = mountView("keep-new-thread", {});
  const ntEn = textStr(ntEnM);
  await flushAsync();
  assert.equal(sbM.view.search.placeholder, "Search");
  assert.equal(ntEnM.view.searchInput.placeholder, "Search projects (↑/↓ · Enter to start)...");
  assert.ok(
    ntEn.includes("No project") && ntEn.includes("Add new project...") && ntEn.includes("Start"),
    "keep-new-thread launcher renders English"
  );
  assert.ok(textStr(sbM).includes("Inbox"), "keep-sidebar renders cleanly after English InputState sync");
  assert.ok(textStr(phM).includes("Changes") && textStr(phM).includes("Details"));

  // Reset to System & verify sync with host.settings().language
  host.props = setM.props;
  clickElement(setM.view.render(setM.cx), "set-language-reset");
  assert.equal(core.getLanguageSetting(), "system");
  host.settings = { ...host.settings, language: "ko" };
  assert.equal(core.getActiveLocale(), "ko");
  assert.ok(textStr(sbM).includes("받은함"), "language: system follows Herdr host settings language=ko");
  host.settings = { font_size: 14, ui_font_size: 13, zoom: 1, dark: true, font_family: "JetBrains Mono" };
}

// --- (12) scripts/install.py atomic mod ordering, qa_shim cleanup, duplicated layout state recovery, and --reset-layout-state ---
{
  const tmpInstallHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-install-"));
  try {
    const stateDir = path.join(tmpInstallHome, "layouts", ".state");
    const stateFile = path.join(stateDir, "keep.json");
    const shimDir = path.join(tmpInstallHome, "mods", "keep-sidebar");
    const staleShim = path.join(shimDir, "qa_shim.js");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        id: "root",
        children: [
          { id: "dup-1", content: { mod: "keep-sidebar" } },
          { id: "dup-2", content: { mod: "keep-sidebar" } },
        ],
      })
    );
    fs.writeFileSync(staleShim, "// stale shim");

    execFileSync(
      "python3",
      [
        path.join(REPO_ROOT, "scripts", "install.py"),
        "--app-home",
        tmpInstallHome,
        "--no-native",
        "--no-check",
        "--no-keys",
        "--no-programs",
      ],
      { cwd: REPO_ROOT }
    );
    assert.equal(
      fs.existsSync(stateFile),
      false,
      "install.py removes corrupted layouts/.state/keep.json with duplicate mods"
    );
    assert.equal(fs.existsSync(staleShim), false, "install.py removes leftover qa_shim.js");
    for (const m of manifest.mods) {
      const modJson = JSON.parse(fs.readFileSync(path.join(tmpInstallHome, "mods", m.name, "mod.json"), "utf8"));
      assert.equal(modJson.place, "none", `${m.name}/mod.json keeps place='none'`);
    }

    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ id: "root", children: [] }));
    execFileSync(
      "python3",
      [
        path.join(REPO_ROOT, "scripts", "install.py"),
        "--app-home",
        tmpInstallHome,
        "--no-native",
        "--no-check",
        "--no-keys",
        "--no-programs",
        "--reset-layout-state",
      ],
      { cwd: REPO_ROOT }
    );
    assert.equal(
      fs.existsSync(stateFile),
      false,
      "install.py --reset-layout-state removes existing layouts/.state/keep.json"
    );
  } finally {
    fs.rmSync(tmpInstallHome, { recursive: true, force: true });
  }
}

// --- (13) Regression Guards: Normal-Flow By-Project Sidebar & Universal Unclipped Elevation Shadows ---
{
  const prevBoring = core.getSettings().boringSidebarEnabled;
  core.updateSettings({ boringSidebarEnabled: true });
  const { view: sbBpView, cx: sbBpCx } = mountView("keep-sidebar");
  const bpTree = sbBpView.render(sbBpCx);
  const bpIds = collectIds(bpTree);
  assert.ok(
    bpIds.some((id) => id.startsWith("pg-grp-")),
    "By-Project sidebar wraps each project group in normal-flow pg-grp-*"
  );
  assert.ok(
    bpIds.some((id) => id.startsWith("pg-hdr-")),
    "By-Project sidebar renders project group headers"
  );
  assert.ok(
    !bpIds.some((id) => id.startsWith("sb-hdr-proj-")),
    "By-Project sidebar eliminates absolute sb-hdr-proj-* collision wrappers"
  );
  assert.ok(
    !bpIds.some((id) => id.startsWith("sb-pos-")),
    "By-Project sidebar renders rows in sequential flow without sb-pos-* absolute nodes"
  );
  core.updateSettings({ boringSidebarEnabled: Boolean(prevBoring) });

  const assertUnclippedShadows = (tree, label, expectedElevation = "dialog") => {
    let shadow2xlCount = 0;
    let shadowMdCount = 0;
    walkTree(tree, (n) => {
      const p = n._meta?.props || {};
      const hasShadow =
        "shadow_2xl" in p || "shadow_xl" in p || "shadow_lg" in p || "shadow_md" in p || "shadow_sm" in p;
      if ("shadow_2xl" in p) shadow2xlCount++;
      if ("shadow_md" in p) shadowMdCount++;
      assert.ok(
        !(hasShadow && "overflow_hidden" in p),
        `${label}: shadow_* must never share a div with overflow_hidden`
      );
    });
    if (expectedElevation === "popup") {
      assert.equal(shadow2xlCount, 0, `${label}: compact native popup should not render oversized 3-tier shadow_2xl`);
      assert.equal(
        shadowMdCount,
        0,
        `${label}: frameless square popup omits drop shadow (uses 1px floatEdge + rimTop)`
      );
      let rootId = null;
      walkTree(tree, (n) => {
        if (!rootId && typeof n._meta?.id === "string") {
          rootId = n._meta.id;
        }
      });
      assert.equal(rootId, `${label}-popup`, `${label}: expected native popup root id`);
    } else {
      assert.ok(shadow2xlCount >= 1, `${label}: expected multi-layer shadow_2xl wrapper`);
    }
  };

  for (const [mod, p, elev] of [
    ["keep-new-thread", { agent: "claude" }, "dialog"],
    ["keep-new-project", {}, "dialog"],
    ["keep-settings", { tab: "agents" }, "dialog"],
    ["keep-prs", {}, "dialog"],
    ["keep-confirm", { title: "Delete", message: "Sure?" }, "dialog"],
    ["keep-snooze", { tabId: "tb1" }, "popup"],
    ["keep-project-filter", { projects: core.getAllProjects() }, "popup"],
    ["keep-context-menu", { tabId: "tb1", spaceId: "sp1" }, "popup"],
  ]) {
    const { view: v, cx: c2 } = mountView(mod, p);
    assertUnclippedShadows(v.render(c2), mod, elev);
  }
}

// --- (14) Regression Guards: Filter Row ⋮ Menu Left-Click & Dormant Unsettle+Resume ---
{
  const projects = core.getAllProjects();
  assert.ok(projects.length >= 1);
  const targetProj = projects[0];
  const { view: pfView, cx: pfCx } = mountView("keep-project-filter", { projects });
  const pfTree = pfView.render(pfCx);
  const preOv = host.overlays.length;
  clickElement(pfTree, `pf-menu-${targetProj.key}`);
  assert.equal(host.overlays.length, preOv + 1, "Left-clicking pf-menu-* switches to keep-context-menu");
  assert.equal(host.overlays.at(-1).spec.mod, "keep-context-menu");
  assert.equal(host.overlays.at(-1).spec.props?.mode, "project");
  assert.equal(host.overlays.at(-1).spec.props?.projectKey, targetProj.persistedKey || targetProj.key);
  core.markPopupClosed(`pf-menu-${targetProj.key}`, host.overlays.at(-1).id, "action");
}

{
  // Header renders state track & divider; Dormant Option C renders hint + flush footer actions
  {
    const { view: hView, cx: hCx } = mountView("keep-header");
    const hIds = collectIds(hView.render(hCx));
    assert.ok(hIds.includes("hdr-state-track"), "keep-header wraps state controls inside hdr-state-track");
    assert.ok(
      hIds.includes("hdr-state-divider"),
      "keep-header separates state controls from tool buttons via hdr-state-divider"
    );
    hView.close?.();
  }

  // Server-owned compound Unsettle & Resume in keep-dormant when daemon is connected
  const prevWsDm = host.wsMockActive;
  const prevHandlerDm = host.rpcHandler;
  const dmResumeRpc = [];
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    dmResumeRpc.push({ method, params });
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: {
          "local-1": {
            head_seq: 1,
            projects: {},
            sessions: {
              tb3: mkSessionView({
                id: "tb3",
                spaceId: "sp1",
                shelf: "settled",
                residency: "unloaded",
                settledAt: Date.now() - 5000,
                transcriptId: "sess-tb3",
                snapshot: {
                  tabId: "tb3",
                  title: "Settled Tab",
                  cwd: "/tmp/alpha",
                  agent: "claude",
                  transcriptId: "sess-tb3",
                },
              }),
            },
            settings: {},
          },
        },
        peers: [],
      };
    }
    if (method === "session.resume") {
      return {
        resumed: true,
        session: mkSessionView({ id: "tb3", spaceId: "sp1", shelf: "active", residency: "live" }),
      };
    }
    return { ok: true };
  };
  core.startDaemonSync();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 30));

  host.runs.length = 0;
  const { view: dmView, cx: dmCx } = mountView("keep-dormant", { tabId: "tb3" });
  const dmTree = dmView.render(dmCx);
  const dmIds = collectIds(dmTree);
  const dmTxt = collectText(dmTree).join(" ");
  assert.ok(
    dmIds.includes("keep-dormant-pane") && !dmIds.includes("keep-dormant-card"),
    "keep-dormant renders full-pane layout without floating dialog card"
  );
  assert.ok(
    dmIds.includes("dormant-status-strip") && dmIds.includes("dormant-statusline"),
    "keep-dormant renders top status strip and bottom terminal statusline"
  );
  let dormantShadow2xl = 0;
  walkTree(dmTree, (n) => {
    if ("shadow_2xl" in (n._meta?.props || {})) dormantShadow2xl++;
  });
  assert.equal(dormantShadow2xl, 0, "keep-dormant Proposal A renders zero dialog shadow layers");
  assert.ok(
    dmIds.includes("dormant-delete") &&
      dmIds.includes("dormant-resume-primary") &&
      dmIds.includes("dormant-resume-keep"),
    "keep-dormant settled status strip renders all 3 actions"
  );
  assert.ok(dmTxt.includes(core.t("dormant.footerHintSettled")), "keep-dormant renders shortcut resume hint");
  clickElement(dmTree, "dormant-resume-primary");
  await flushAsync();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    dmResumeRpc.some((c) => c.method === "session.resume" && c.params?.tab_id === "tb3" && c.params?.unsettle === true),
    "dormant-resume-primary dispatches single compound session.resume { unsettle: true }"
  );
  assert.equal(
    host.runs.filter((r) => r.cmd === "pane.split" || r.cmd === "tab.new").length,
    0,
    "compound dormant resume delegates terminal creation to daemon doc.set"
  );
  dmView.close?.();
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = prevWsDm;
  host.rpcHandler = prevHandlerDm;

  // #1A (F-25): Unsettled awake threads keep lastActivityAt sort order even when unread=true or completed, while pending_approval stays pinned above
  {
    const baseNow = Date.now();
    const prevSpacesOrd = host.spaces;
    const prevPanesOrd = host.panes;
    const prevTermsOrd = host.terminals;
    try {
      host.spaces = [
        {
          id: "sp-ord",
          index: 1,
          name: "OrderProj",
          folder: "/tmp/alpha",
          active: true,
          tabs: [
            { id: "tb-newer-act", index: 1, name: "Newer Act", named: true, active: true, settled: false },
            { id: "tb-older-act", index: 2, name: "Older Act", named: true, active: false, settled: false },
          ],
        },
      ];
      host.panes = [
        { pane: "p-ord-1", tab: "tb-newer-act", terminal: "t-ord-1", cwd: "/tmp/alpha", status: "idle" },
        { pane: "p-ord-2", tab: "tb-older-act", terminal: "t-ord-2", cwd: "/tmp/alpha", status: "idle" },
      ];
      host.terminals = [
        { address: "t-ord-1", status: "idle", state: "running", turn: 2 },
        { address: "t-ord-2", status: "idle", state: "running", turn: 1 },
      ];
      core.mutateState((d) => {
        d.sessions["tb-newer-act"] = mkSessionView({
          now: baseNow,
          id: "tb-newer-act",
          spaceId: "sp-ord",
          title: "Newer Act",
          ownActivity: "idle",
          lastTurn: 2,
          seenTurn: 2,
          unread: false,
          lastActivityAt: baseNow - 60_000,
          updatedAt: baseNow - 60_000,
          createdAt: baseNow - 120_000,
        });
        d.sessions["tb-older-act"] = mkSessionView({
          now: baseNow,
          id: "tb-older-act",
          spaceId: "sp-ord",
          title: "Older Act",
          ownActivity: "idle",
          lastTurn: 1,
          seenTurn: 1,
          unread: false,
          lastActivityAt: baseNow - 3_600_000,
          updatedAt: baseNow, // newer updatedAt must NOT override lastActivityAt sort order
          createdAt: baseNow - 180_000,
        });
      });
      core.updateSettings({
        uxGroupAttention: false,
        sidebarProjectGroupingMode: "flat",
        sidebarThreadSortOrder: "updated_at",
      });
      const { view: sbOrdView, cx: sbOrdCx } = mountView("keep-sidebar");
      sbOrdView._modelCache = null;
      const ordTree1 = sbOrdView.render(sbOrdCx);
      const topNew1 = findById(ordTree1, "sb-pos-tb-newer-act")?.node?._meta?.props?.top;
      const topOld1 = findById(ordTree1, "sb-pos-tb-older-act")?.node?._meta?.props?.top;
      assert.ok(
        typeof topNew1 === "number" && typeof topOld1 === "number" && topNew1 < topOld1,
        "Sidebar sorts unsettled awake threads by lastActivityAt desc"
      );
      clickElement(ordTree1, "th-item-tb-older-act");
      await flushAsync();
      sbOrdView._modelCache = null;
      const ordTree2 = sbOrdView.render(sbOrdCx);
      const topNew2 = findById(ordTree2, "sb-pos-tb-newer-act")?.node?._meta?.props?.top;
      const topOld2 = findById(ordTree2, "sb-pos-tb-older-act")?.node?._meta?.props?.top;
      assert.ok(topNew2 < topOld2, "Clicking an unsettled already-seen thread must NOT reorder sidebar rows");

      // Mark older thread unread=true + completed: must NOT jump above newer idle thread (#1A)
      core.mutateState((d) => {
        d.sessions["tb-older-act"] = mkSessionView({
          ...d.sessions["tb-older-act"],
          unread: true,
          ownActivity: "completed",
          effectiveActivity: "completed",
        });
      });
      sbOrdView._modelCache = null;
      const ordTreeUnread = sbOrdView.render(sbOrdCx);
      const topNewUnread = findById(ordTreeUnread, "sb-pos-tb-newer-act")?.node?._meta?.props?.top;
      const topOldUnread = findById(ordTreeUnread, "sb-pos-tb-older-act")?.node?._meta?.props?.top;
      assert.ok(
        topNewUnread < topOldUnread,
        "#1A (F-25): unread/completed must NOT jump older thread above newer active thread in Inbox"
      );

      // By Project mode must apply the exact same urgency + lastActivityAt sort
      core.updateSettings({ sidebarProjectGroupingMode: "by_project" });
      sbOrdView._modelCache = null;
      const ordTreeProj = sbOrdView.render(sbOrdCx);
      const topNewProj = findById(ordTreeProj, "sb-pos-tb-newer-act")?.node?._meta?.props?.top;
      const topOldProj = findById(ordTreeProj, "sb-pos-tb-older-act")?.node?._meta?.props?.top;
      assert.ok(
        topNewProj < topOldProj,
        "#1A (F-25): By Project keeps lastActivityAt order without promoting unread/completed"
      );

      // pending_approval (herdr terminal status 'blocked') DOES pin older urgent thread above newer idle in By Project
      host.panes[1].status = "blocked";
      host.terminals[1].status = "blocked";
      core.mutateState((d) => {
        d.sessions["tb-older-act"] = patchSessionView(d.sessions["tb-older-act"], {
          ownActivity: "pending_approval",
        });
      });
      sbOrdView._modelCache = null;
      const ordTreeUrg = sbOrdView.render(sbOrdCx);
      const topNewUrg = findById(ordTreeUrg, "sb-pos-tb-newer-act")?.node?._meta?.props?.top;
      const topOldUrg = findById(ordTreeUrg, "sb-pos-tb-older-act")?.node?._meta?.props?.top;
      assert.ok(topOldUrg < topNewUrg, "#1A (F-25): pending_approval stays promoted in By Project");
      core.updateSettings({ sidebarProjectGroupingMode: "flat" });
      sbOrdView.close?.();
    } finally {
      host.spaces = prevSpacesOrd;
      host.panes = prevPanesOrd;
      host.terminals = prevTermsOrd;
      core.mutateState((d) => {
        delete d.sessions["tb-newer-act"];
        delete d.sessions["tb-older-act"];
      });
    }
  }

  // Settled + finished terminal pane renders as sleeping in keep-sidebar & keep-context-menu
  seedWorkspace();
  core.settleThread("tb3", "manual");
  core.mutateState((d) => {
    d.ui.collapsedSections = { ...(d.ui.collapsedSections || {}), settled: false };
    d.sessions["tb3"] = mkSessionView({
      ...(d.sessions["tb3"] || { id: "tb3" }),
      shelf: "settled",
      settledAt: Date.now() - 12_000,
      residency: "unloaded",
      unloadedAt: Date.now() - 2_000,
    });
  });
  host.panes = host.panes.map((p) =>
    p.tab === "tb3" ? { pane: "p3", tab: "tb3", terminal: "t3", cwd: "/tmp/alpha" } : p
  );
  host.terminals = [
    ...host.terminals.filter((tObj) => tObj.address !== "t3"),
    { address: "t3", state: "finished", status: "idle" },
  ];
  const { view: sbSleepView, cx: sbSleepCx } = mountView("keep-sidebar");
  const sbSleepTree = sbSleepView.render(sbSleepCx);
  assert.ok(
    collectIds(sbSleepTree).includes("th-item-tb3"),
    "Settled sleeping tb3 renders cleanly in expanded settled shelf"
  );
  const { view: cmSleepView, cx: cmSleepCx } = mountView("keep-context-menu", { tabId: "tb3", spaceId: "sp2" });
  const cmSleepTxt = collectText(cmSleepView.render(cmSleepCx)).join(" ");
  assert.ok(
    cmSleepTxt.includes(core.t("common.resume")) || cmSleepTxt.includes(core.t("ctx.memResume")),
    "Context menu shows Resume action for settled sleeping thread with finished terminal"
  );
  assert.ok(!cmSleepTxt.includes(core.t("common.unload")), "Context menu hides Unload action when already sleeping");

  // v0.1.11 Architectural & UX Regressions:
  // 1) Option 4A: keep-header owns startDaemonSync/stopDaemonSync; keep-sidebar never opens WS sync
  seedWorkspace();
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: { "local-1": { snapshot: { projects: {}, sessions: {}, settings: {} } } },
        peers: [],
      };
    }
    return {};
  };
  const { view: sbOnlyView, cx: sbOnlyCx } = mountView("keep-sidebar");
  await flushAsync();
  assert.equal(core.getDaemonStatus().status, "disconnected", "keep-sidebar never initiates daemon WS sync");
  const hdrOwnerCx = Object.assign(makeCx(), { timer: { after() {} } });
  const { view: hdrOwnerView } = mountView("keep-header", {}, hdrOwnerCx);
  await flushAsync();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(core.getDaemonStatus().status, "connected", "keep-header owns sole startDaemonSync lifecycle");
  hdrOwnerView.close?.();
  assert.equal(core.getDaemonStatus().status, "disconnected", "closing keep-header stops daemon sync cleanly");
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });

  // 2) createViewScope disposes pending timers on close() and shrinks cleanup set after firing
  const scopeTimers = [];
  const scopeCx = Object.assign(makeCx(), {
    timer: {
      after(ms, fn) {
        scopeTimers.push({ ms, fn });
      },
    },
  });
  const { view: sbScopeView } = mountView("keep-sidebar", {}, scopeCx);
  let firedClosed = false;
  let firedCompleted = false;
  sbScopeView._scope.after(
    20,
    () => {
      firedCompleted = true;
    },
    scopeCx
  );
  scopeTimers.pop().fn();
  assert.equal(firedCompleted, true);
  assert.equal(sbScopeView._scope.cleanupCount, 0, "Fired one-shot timer prunes itself from view scope cleanups");
  sbScopeView._scope.after(
    50,
    () => {
      firedClosed = true;
    },
    scopeCx
  );
  assert.equal(sbScopeView._scope.cleanupCount, 1);
  sbScopeView.close?.();
  scopeTimers.pop().fn();
  assert.equal(firedClosed, false, "Pending scope timer must never fire after view.close()");

  // 3) keep-sidebar narrow width hides sb-footer-keys, wide shows it, By-Project honors projectFilter & uxGroupAttention, 3L 84px scratch preserved
  seedWorkspace();
  const { view: sbNarrowView, cx: sbNarrowCx } = mountView("keep-sidebar");
  sbNarrowView.viewW = 252;
  assert.ok(
    !collectIds(sbNarrowView.render(sbNarrowCx)).includes("sb-footer-keys"),
    "Narrow 252px sidebar hides sb-footer-keys"
  );
  sbNarrowView.viewW = 320;
  assert.ok(
    collectIds(sbNarrowView.render(sbNarrowCx)).includes("sb-footer-keys"),
    "Wide 320px sidebar renders sb-footer-keys"
  );
  assert.equal(
    sbNarrowView.cardRowHeight(
      { branch: null, isScratch: true, machineLabel: "MacBook Pro", pr: null, panes: [] },
      core.getSettings()
    ),
    84,
    "Local scratch card keeps 3-line 84px height"
  );

  core.updateSettings({ boringSidebarEnabled: true, uxGroupAttention: true });
  host.panes = host.panes.map((p) => (p.tab === "tb1" || p.tab === "tb2" ? { ...p, status: "blocked" } : p));
  host.terminals = host.terminals.map((tm) =>
    tm.address === "term1" || tm.address === "term2" ? { ...tm, status: "blocked" } : tm
  );
  host.agents = host.agents.map((ag) =>
    ag.address === "term1" || ag.address === "term2" ? { ...ag, status: "blocked" } : ag
  );
  core.mutateState((d) => {
    d.sessions.tb1 = mkSessionView({
      ...(d.sessions.tb1 || { id: "tb1", spaceId: "sp1" }),
      ownActivity: "pending_approval",
      effectiveActivity: "pending_approval",
      shelf: "active",
    });
    d.sessions.tb2 = mkSessionView({
      ...(d.sessions.tb2 || { id: "tb2", spaceId: "sp1" }),
      ownActivity: "pending_approval",
      effectiveActivity: "pending_approval",
      isWorkingEffective: false,
      shelf: "active",
    });
    d.ui.projectFilter = "repo:local:/tmp/alpha/.git";
  });
  sbNarrowView._modelCache = null;
  const byProjTree = sbNarrowView.render(sbNarrowCx);
  const byProjText = collectText(byProjTree).join(" ");
  assert.ok(
    collectIds(byProjTree).includes("pg-grp-repo:local:/tmp/alpha/.git"),
    "By-Project shows filtered project group"
  );
  assert.ok(
    !collectIds(byProjTree).includes("pg-grp-local::/tmp/idle-proj"),
    "projectFilter hides unrelated project groups"
  );
  assert.ok(
    byProjText.includes(core.t("sidebar.inAttentionCount", { n: 2 })),
    `By-Project with uxGroupAttention shows inAttentionCount, got: ${byProjText}`
  );
  core.updateSettings({ boringSidebarEnabled: false });
  sbNarrowView.close?.();

  // 4) keep-dormant disables resume button while keep.ui.resumingByTab is active
  seedWorkspace();
  host.spaces[0].tabs[0].id = "tb-dorm-busy";
  host.panes = [
    {
      pane: "p-dorm-busy",
      tab: "tb-dorm-busy",
      mod: "keep-dormant",
      props: { tabId: "tb-dorm-busy", snapshot: { agent: "claude", title: "Sleeping", cwd: "/tmp/alpha" } },
    },
  ];
  host.shared.set("keep.rpcActionFlight", [
    {
      kind: "resume",
      id: "act-dorm-busy",
      tabId: "tb-dorm-busy",
      metaKey: "tb-dorm-busy",
      dedupeKey: "resume:tb-dorm-busy",
      createdAt: Date.now(),
    },
  ]);
  const { view: dormBusyView, cx: dormBusyCx } = mountView("keep-dormant", {
    tabId: "tb-dorm-busy",
    snapshot: { agent: "claude", title: "Sleeping", cwd: "/tmp/alpha" },
  });
  const dormBusyTree = dormBusyView.render(dormBusyCx);
  const resumeBtn = findById(dormBusyTree, "dormant-resume-primary").node;
  assert.equal(
    resumeBtn?._meta?.handlers?.click,
    undefined,
    "keep-dormant disables resume click while resumingByTab is active"
  );
  assert.ok(
    collectText(resumeBtn).join(" ").includes(core.t("common.loading")),
    "keep-dormant shows loading label while resuming"
  );
  dormBusyView.close?.();

  // 5) keep-new-thread renders error notice & stays open when createNewThread fails closed
  seedWorkspace();
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "workspace.prepare_thread") return { ok: false, error: "Worktree branch conflict" };
    return {};
  };
  core.mutateState((d) => {
    d.gitCache = {
      ...(d.gitCache || {}),
      [core.locKey(null, "/tmp/alpha")]: { isGit: true, commonDir: "/tmp/alpha/.git", root: "/tmp/alpha" },
    };
  });
  const { view: ntFailView, cx: ntFailCx } = mountView("keep-new-thread", {});
  await flushAsync();
  ntFailView.isGit = true;
  ntFailView.worktreeMode = "worktree";
  const closedBeforeFail = host.closedOverlays.length;
  await ntFailView.submit(ntFailCx);
  const ntFailTxt = collectText(ntFailView.render(ntFailCx)).join(" ");
  assert.equal(
    host.closedOverlays.length,
    closedBeforeFail,
    "Failed createNewThread keeps keep-new-thread dialog open"
  );
  assert.ok(ntFailTxt.includes("Worktree branch conflict"), "keep-new-thread displays backend error text");
  ntFailView.close?.();
  sbOnlyView.close?.();

  // 6) KeepFiles preserves loaded entries when loadMore fails, retries append, and keeps binary preview un-truncated
  seedWorkspace();
  resetLayout({ panelTab: "files" });
  let filesCallIdx = 0;
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "fs.files") {
      filesCallIdx++;
      if (filesCallIdx === 1) {
        return {
          cwd: "/tmp/alpha",
          entries: ["src/", "README.md"],
          total: 4,
          hasMore: true,
          truncated: false,
          partial: false,
          error: null,
        };
      }
      if (filesCallIdx === 2) {
        return { cwd: "/tmp/alpha", entries: [], total: 4, hasMore: true, error: "Page 2 timed out" };
      }
      return { cwd: "/tmp/alpha", entries: ["Cargo.toml", "main.rs"], total: 4, hasMore: false, error: null };
    }
    if (method === "fs.read") {
      return { path: "/tmp/alpha/huge.bin", ok: true, binary: true, truncated: true, text: "" };
    }
    return {};
  };
  const { view: filesErrView, cx: filesErrCx } = mountView("keep-files");
  filesErrView.render(filesErrCx);
  await flushAsync();
  await filesErrView.loadMore(filesErrCx);
  const filesErrTree = filesErrView.render(filesErrCx);
  assert.ok(
    findById(filesErrTree, "keep-files-list").node,
    "KeepFiles keeps already-loaded virtual list visible on loadMore failure"
  );
  assert.ok(findById(filesErrTree, "files-retry").node, "KeepFiles shows retry button when loadMore fails");
  clickElement(filesErrTree, "files-retry");
  await flushAsync();
  assert.equal(filesErrView.entries.includes("Cargo.toml"), true, "files-retry resumes append pagination cleanly");
  assert.equal(filesErrView.loadError, null, "files-retry clears loadError after append succeeds");
  assert.equal(
    findById(filesErrView.render(filesErrCx), "files-retry").node,
    null,
    "files-retry removes error banner after append succeeds"
  );
  const { view: fvBin } = mountView("keep-file-viewer", { slot: "right" });
  await fvBin.loadDoc("primary", {
    path: "/tmp/alpha/huge.bin",
    name: "huge.bin",
    machine: null,
    line: null,
    column: null,
    revealNonce: 0,
    preview: false,
  });
  assert.equal(fvBin.primaryDoc.truncated, false, "Binary preview rejection must not stamp truncated=true");
  fvBin.close?.();
  filesErrView.close?.();

  // 7) keep-context-menu 'mem' (resume) awaits async resumeThread before closing overlay
  core.stopDaemonSync({ disconnect: true });
  seedWorkspace();
  host.wsMockActive = true;
  let releaseCtxResume;
  let signalCtxResumeStarted;
  const ctxResumeStartedP = new Promise((r) => {
    signalCtxResumeStarted = r;
  });
  host.rpcHandler = async (method) => {
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: {
          "local-1": {
            projects: {},
            sessions: {
              tb3: mkSessionView({
                id: "tb3",
                spaceId: "sp1",
                title: "Settled Thread",
                shelf: "settled",
                residency: "unloaded",
                unloadedAt: Date.now() - 30000,
              }),
            },
            settings: {},
          },
        },
        peers: [],
      };
    }
    if (method === "session.resume") {
      signalCtxResumeStarted?.();
      await new Promise((res) => {
        releaseCtxResume = res;
      });
      return { argv: ["claude", "--resume", "s-ctx"], secondary_commands: [] };
    }
    return {};
  };
  core.startDaemonSync();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 25));
  const {
    view: cmResView,
    cx: cmResCx,
    props: cmResProps,
  } = mountView("keep-context-menu", {
    overlay: "ov-cm-resume-async",
    tabId: "tb3",
    spaceId: "sp1",
    triggerId: "hdr-more",
  });
  const cmResTree = cmResView.render(cmResCx);
  const cmResId = collectIds(cmResTree).find((id) => id.startsWith("cm-mem-"));
  assert.ok(cmResId);
  clickElement(cmResTree, cmResId);
  assert.equal(
    host.closedOverlays.includes(cmResProps.overlay),
    false,
    "cm-mem-* awaits async resumeThread before closing overlay"
  );
  await ctxResumeStartedP;
  assert.equal(
    host.closedOverlays.includes(cmResProps.overlay),
    false,
    "cm-mem-* stays open while thread.resume RPC is in flight"
  );
  releaseCtxResume?.();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(host.closedOverlays.includes(cmResProps.overlay), "cm-mem-* closes overlay after resumeThread completes");
  cmResView.close?.();
  core.stopDaemonSync({ disconnect: true });

  // 8) KeepHeader preserving sync timer.after when AsyncApp c2 in startDaemonSync lacks timer.after
  core.stopDaemonSync({ disconnect: true });
  seedWorkspace();
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "state.snapshot")
      return {
        local_core_id: "local-1",
        machines: { "local-1": { snapshot: { projects: {}, sessions: {}, settings: {} } } },
        peers: [],
      };
    return {};
  };
  const hdrSyncCx = makeCx();
  hdrSyncCx.spawn = (fn) => {
    const cAsyncNoTimer = {
      sleep: hdrSyncCx.sleep,
      notify() {},
    };
    host.asyncTasks.push(
      Promise.resolve()
        .then(() => fn(cAsyncNoTimer))
        .catch(() => {})
    );
  };
  const { view: hdrAsyncView } = (() => {
    host.props = { overlay: "self-keep-header-async-timer" };
    const view = new modClasses["keep-header"]();
    view.init?.(host.props, hdrSyncCx);
    return { view };
  })();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(
    typeof uiMod.syncDefaultTimerProvider()?.after,
    "function",
    "startDaemonSync(cAsync) without timer.after preserves sync View timer.after"
  );
  hdrAsyncView.close?.();

  // 9) Dismissing keep-context-menu while async directAsync item is in-flight prevents delayed closePopupAction + cm-pin awaits autoResume
  core.stopDaemonSync({ disconnect: true });
  seedWorkspace();
  host.wsMockActive = true;
  let releasePinResume;
  let sigPinResume;
  const pinResumeP = new Promise((r) => {
    sigPinResume = r;
  });
  host.rpcHandler = async (method) => {
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: {
          "local-1": {
            projects: {},
            sessions: {
              tb3: mkSessionView({
                id: "tb3",
                spaceId: "sp1",
                title: "Settled Thread",
                shelf: "settled",
                residency: "unloaded",
                unloadedAt: Date.now() - 30000,
              }),
            },
            settings: { autoResumeOnUnsettle: true },
          },
        },
        peers: [],
      };
    }
    if (method === "session.pin") {
      sigPinResume?.();
      await new Promise((res) => {
        releasePinResume = res;
      });
      return {
        ok: true,
        resumed: true,
        session: mkSessionView({
          id: "tb3",
          spaceId: "sp1",
          title: "Settled Thread",
          shelf: "pinned",
          residency: "live",
          pinnedAt: Date.now(),
        }),
      };
    }
    return {};
  };
  core.startDaemonSync();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 25));
  core.mutateState((d) => {
    d.settings = { ...core.getSettings(), autoResumeOnUnsettle: true };
  });
  const {
    view: cmPinView,
    cx: cmPinCx,
    props: cmPinProps,
  } = mountView("keep-context-menu", {
    overlay: "ov-cm-dismissed",
    tabId: "tb3",
    spaceId: "sp1",
    triggerId: "hdr-more",
  });
  const cmPinTree = cmPinView.render(cmPinCx);
  const cmPinId = collectIds(cmPinTree).find((id) => id.startsWith("cm-pin-"));
  assert.ok(cmPinId);
  clickElement(cmPinTree, cmPinId);
  await pinResumeP;
  assert.equal(
    host.closedOverlays.includes(cmPinProps.overlay),
    false,
    "cm-pin awaits async resumeThread when autoResumeOnUnsettle=true"
  );
  cmPinView.close?.();
  host.props = { overlay: "ov-cm-newer" };
  releasePinResume?.();
  await flushAsync();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    host.closedOverlays.includes(cmPinProps.overlay),
    false,
    "Closed keep-context-menu ignores deferred finally closePopupAction"
  );
  assert.equal(
    host.closedOverlays.includes("ov-cm-newer"),
    false,
    "Closed keep-context-menu never closes newer overlay"
  );
  core.stopDaemonSync({ disconnect: true });
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });

  host.wsMockActive = false;
  host.rpcHandler = async () => ({});
}

// Settings → Storage: Git auto fetch stays independent of worktree cleanup.
{
  seedWorkspace();
  const alphaKey = "local::/tmp/alpha";
  const orphanKey = "local::/tmp/old-repo";
  const fetchWithCleanupOff = {
    worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, mode: "off" },
    gitAutoFetchMinutes: 7,
    projectGitAutoFetchOverrides: { [orphanKey]: { mode: "off" } },
  };
  core.updateSettings(fetchWithCleanupOff);
  const { view, cx } = mountView("keep-settings", { tab: "storage", machine: "local" });
  try {
    const render = () => view.render(cx);
    const latestMutation = () => JSON.parse(JSON.stringify(host.shared.get("keep.rpcOutbox").at(-1)));
    const selected = (tree, id) => {
      const { node, path } = findById(tree, id);
      assert.ok(node, `${id} is rendered`);
      assert.ok(
        path.every((el) => el._meta.props.opacity !== 0),
        `${id} is visible`
      );
      assert.ok(Object.hasOwn(node._meta.props, "font_semibold"), `${id} is selected`);
    };
    const clickProjectMode = (id, expected) => {
      clickElement(render(), id);
      const { method, params, projectOverrideDeltas } = latestMutation();
      assert.equal(method, "settings.update");
      assert.ok(!Object.hasOwn(params.patch, "projectCleanupOverrides"));
      assert.deepEqual(projectOverrideDeltas.projectGitAutoFetchOverrides, { [alphaKey]: expected });
      assert.deepEqual(params.patch.projectGitAutoFetchOverrides[alphaKey], expected ?? undefined);
    };

    const tree = render();
    assert.ok(collectText(tree).some((s) => s.includes(core.t("settings.pcFetchInherit"))));
    assert.ok(collectText(tree).includes("old-repo"), "Orphan auto-fetch overrides remain editable");
    selected(tree, "git-auto-fetch-7");
    const alphaRow = collectIds(tree).find((id) => {
      if (!/^pc-proj-\d+$/.test(id)) return false;
      return collectText(findById(tree, id).node).includes("/tmp/alpha");
    });
    assert.ok(alphaRow, "The local project has an auto-fetch override row");
    const alphaIdx = alphaRow.slice("pc-proj-".length);
    const modePrefix = `pc-fetch-mode-${alphaIdx}`;
    const intervalPrefix = `pc-fetch-interval-${alphaIdx}`;
    selected(tree, `${modePrefix}-inherit`);
    assert.equal(findById(tree, `set-pc-fetch-reveal-${alphaKey}`).node._meta.props.h, 0);
    clickProjectMode(`${modePrefix}-custom`, { mode: "custom", minutes: 7 });
    selected(render(), `${intervalPrefix}-7`);
    clickProjectMode(`${intervalPrefix}-30`, { mode: "custom", minutes: 30 });
    clickProjectMode(`${modePrefix}-off`, { mode: "off" });
    clickProjectMode(`${modePrefix}-inherit`, null);
    assert.ok(!Object.hasOwn(core.getSettings().projectGitAutoFetchOverrides, alphaKey));

    clickElement(render(), "git-auto-fetch-0");
    assert.equal(latestMutation().method, "settings.update");
    assert.deepEqual(latestMutation().params.patch, { gitAutoFetchMinutes: 0 });
    selected(render(), "git-auto-fetch-0");
    clickProjectMode(`${modePrefix}-custom`, { mode: "custom", minutes: 15 });
    clickElement(render(), "git-auto-fetch-reset");
    assert.equal(latestMutation().method, "settings.reset_machine");
    assert.deepEqual(latestMutation().params, { key: "gitAutoFetchMinutes" });
    selected(render(), "git-auto-fetch-15");

    const peer = "gpu-box";
    const peerKey = `${peer}::/tmp/peer-repo`;
    core.mutateState((d) => {
      d.projects[peerKey] = { key: peerKey, name: "peer-repo", folder: "/tmp/peer-repo", machine: peer };
    });
    view.targetMachine = peer;
    clickElement(render(), "git-auto-fetch-15");
    assert.deepEqual(latestMutation().params, { machine: peer, patch: { gitAutoFetchMinutes: 15 } });
    clickElement(render(), "pc-fetch-mode-0-off");
    assert.deepEqual(latestMutation().params, {
      machine: peer,
      patch: { projectGitAutoFetchOverrides: { "local::/tmp/peer-repo": { mode: "off" } } },
    });
    clickElement(render(), "git-auto-fetch-reset");
    assert.equal(latestMutation().method, "settings.reset_machine");
    assert.deepEqual(latestMutation().params, { machine: peer, key: "gitAutoFetchMinutes" });
  } finally {
    view.close?.();
  }
}

// ---------------------------------------------------------------------------
// 3b. Pillars 4–7 & Decisions #1A–#5A Verification (F-10..F-36)
// ---------------------------------------------------------------------------
{
  seedWorkspace();

  // F-10: Settled banner displays live status suffix
  core.mutateState((d) => {
    d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
      shelf: "settled",
      settledAt: Date.now() - 120_000,
      ownActivity: "pending_approval",
    });
  });
  host.panes[0].status = "blocked";
  host.terminals[0].status = "blocked";
  if (host.agents[0]) host.agents[0].status = "blocked";
  const { view: bnView, cx: bnCx } = mountView("keep-banner");
  const bnTxt = collectText(bnView.render(bnCx)).join(" ");
  assert.ok(bnTxt.includes("Pending Approval"), `F-10: Settled banner renders live status suffix (got: ${bnTxt})`);
  bnView.close?.();
  core.mutateState((d) => {
    d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
      shelf: "active",
      settledAt: null,
      ownActivity: "idle",
    });
  });
  host.panes[0].status = "idle";
  host.terminals[0].status = "idle";
  if (host.agents[0]) host.agents[0].status = "idle";

  // F-19 (#3A), F-21, F-22: per-project cleanup overrides, read-only "never", set-delete-now disabled, & @peer baseline isolation
  const { view: setView, cx: setCx } = mountView("keep-settings", { tab: "storage", machine: "local" });
  core.updateSettings({
    unloadGraceSeconds: 33,
    worktreeCleanup: {
      mode: "off",
      worktreeOnDelete: false,
      worktreeOnMerge: false,
      worktreeSettledAfterDays: null,
      worktreeAfterDays: null,
      worktreeUnchanged: false,
      worktreeKeepWhen: "never",
    },
  });
  const setOffTree = setView.render(setCx);
  assert.equal(
    findById(setOffTree, "set-delete-now")?.node?._meta?.handlers?.click,
    undefined,
    "F-21: set-delete-now disabled (no click handler) when global=off and no overrides active"
  );
  core.updateSettings({
    worktreeCleanup: {
      mode: "custom",
      worktreeOnDelete: false,
      worktreeOnMerge: false,
      worktreeSettledAfterDays: 7,
      worktreeAfterDays: null,
      worktreeUnchanged: false,
      worktreeKeepWhen: "never",
    },
  });
  const setStTree = setView.render(setCx);
  const setStIds = collectIds(setStTree);
  const setStTxt = collectText(setStTree).join(" ");
  assert.ok(
    setStIds.includes("wc-keep-safe-reset"),
    "#3A (F-19): worktreeKeepWhen='never' renders safe reset button instead of casual segmented option"
  );
  assert.ok(
    setStTxt.includes(core.t("settings.cardProjectRulesTitle")),
    "#3A (F-19): Settings -> Storage renders per-project exceptions card"
  );

  // @peer settings baseline compares against DEFAULT_SETTINGS (10), never local (33)
  setView.targetMachine = "gpu-box";
  setView.tab = "memory";
  const setRemMemTree = setView.render(setCx);
  assert.ok(
    collectIds(setRemMemTree).includes("set-mem-unload"),
    "F-22: settings switched to memory/automation tab for @peer"
  );
  assert.equal(
    findById(setRemMemTree, "set-mem-grace-reset")?.node ?? null,
    null,
    "F-22: unmodified @peer does NOT mark set-mem-grace modified when only local changed"
  );
  setView.close?.();
  core.updateSettings({ ...core.DEFAULT_SETTINGS });

  // F-26: Archived count excludes pending deletion tombstones across isolates (sidebar & settings)
  const prevWsArch = host.wsMockActive;
  const prevHandlerArch = host.rpcHandler;
  host.spaces[0].tabs.push({
    id: "tb-arch-del",
    index: 9,
    name: "Deleted Arch",
    named: true,
    archived: true,
    active: false,
    settled: true,
  });
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: {
          "local-1": {
            head_seq: 99,
            projects: {},
            sessions: {
              "tb-arch-keep": mkSessionView({
                id: "tb-arch-keep",
                spaceId: "sp-x",
                title: "Kept Arch",
                shelf: "archived",
                archivedAt: Date.now() - 1000,
              }),
            },
            deleted_tabs: ["tb-arch-del"],
            settings: {},
          },
        },
        peers: [],
      };
    }
    return {};
  };
  core.startDaemonSync(makeCx());
  for (let i = 0; i < 20 && !core.getState().sessions["tb-arch-keep"]; i++) {
    await flushAsync();
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(
    Boolean(host.shared.get("keep.pendingDeletedTabs")?.["tb-arch-del"]),
    true,
    "F-26: deleted_tabs mirrored into shared keep.pendingDeletedTabs across isolates"
  );
  core.mutateState((d) => {
    d.sessions["tb-arch-del"] = mkSessionView({
      id: "tb-arch-del",
      spaceId: "sp-x",
      title: "Deleted Arch",
      shelf: "archived",
      archivedAt: Date.now() - 1000,
    });
  });
  const { view: setArchView, cx: setArchCx } = mountView("keep-settings", { tab: "archived" });
  const setArchTree = setArchView.render(setArchCx);
  const setArchIds = collectIds(setArchTree);
  const setArchTxt = collectText(setArchTree).join(" ");
  assert.ok(
    setArchIds.includes("arch-rest-tb-arch-keep") && !setArchIds.includes("arch-rest-tb-arch-del"),
    "F-26: keep-settings archived hides pending deletion tombstone"
  );
  assert.ok(
    setArchTxt.includes("Kept Arch") && !setArchTxt.includes("Deleted Arch"),
    "F-26: keep-settings archived renders only Kept Arch"
  );
  const { view: sbArchView, cx: sbArchCx } = mountView("keep-sidebar");
  sbArchView._modelCache = null;
  const sbArchTree = sbArchView.render(sbArchCx);
  const sbArchTip = collectText(findById(sbArchTree, "sb-footer-arch")?.node || {}).join(" ");
  assert.equal(
    sbArchTip.trim(),
    "1",
    `F-26: keep-sidebar archived badge excludes pending deletion tombstone (got: ${sbArchTip})`
  );
  sbArchView.close?.();
  setArchView.close?.();
  core.mutateState((d) => {
    delete d.sessions["tb-arch-keep"];
    delete d.sessions["tb-arch-del"];
  });
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = prevWsArch;
  host.rpcHandler = prevHandlerArch;
  seedWorkspace();

  // F-29: keep-diff shows loading state and never drops refresh while loading
  const pendingDiffs = [];
  host.rpcHandler = async (method) => {
    if (method === "fs.diff") {
      return await new Promise((r) => {
        pendingDiffs.push(r);
      });
    }
    return {};
  };
  host.wsMockActive = true;
  const { view: dfView, cx: dfCx } = mountView("keep-diff");
  dfView.render(dfCx);
  await flushAsync();
  assert.equal(pendingDiffs.length, 1);
  const dfLoadingTxt = collectText(dfView.render(dfCx)).join(" ");
  assert.ok(
    dfLoadingTxt.includes(core.t("diff.loading")),
    "F-29: keep-diff shows diff.loading while initial RPC is in flight"
  );
  clickElement(dfView.render(dfCx), "diff-refresh"); // must re-issue without dropping!
  await flushAsync();
  assert.equal(pendingDiffs.length, 2, "F-29: refresh reaches the daemon while an earlier diff is in flight");
  for (const resolve of pendingDiffs) {
    resolve({
      cwd: "/tmp/alpha",
      repoRoot: null,
      statusLines: [" M a.js"],
      diffLines: [{ kind: "+", text: "+a" }],
      truncated: false,
    });
  }
  await flushAsync();
  dfView.close?.();
  host.wsMockActive = false;
  host.rpcHandler = async () => ({});

  // F-30 & F-31 & F-36: keep-panel-head compact mode + keys.linux/windows/macos.json + np-open-tab + context menu inline rename
  resetLayout({ panelHidden: false });
  const { view: phView, cx: phCx } = mountView("keep-panel-head");
  const phRoot = phView.render(phCx);
  assert.equal(typeof phRoot?._meta?.handlers?.size_change, "function", "F-30: keep-panel-head wires on_size_change");
  phRoot._meta.handlers.size_change({ width: 220, height: 42 }, phCx);
  assert.equal(phView.compact, true, "F-30: panel width < 270 enables compact tab icons");
  phView.close?.();
  resetLayout();

  const keysLinux = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "keys.linux.json"), "utf8"));
  const keysMac = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "keys.macos.json"), "utf8"));
  assert.equal(
    keysLinux["layout:keep"]["alt-,"],
    "mod.open:keep-settings",
    "#2A (F-31): Linux binds alt-, to keep-settings"
  );
  assert.equal(
    keysLinux["layout:keep"]["f2"],
    "keep-header.rename_thread",
    "#2A (F-34): Linux binds F2 to keep-header.rename_thread"
  );
  assert.equal(
    keysMac["layout:keep"]["cmd-shift-r"],
    "keep-header.rename_thread",
    "#2A (F-34): macOS binds cmd-shift-r to keep-header.rename_thread"
  );

  // F-33: keep-new-thread populates branch quick-picks when worktree mode is active
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method === "fs.stat")
      return {
        path: "/tmp/alpha",
        expanded: "/tmp/alpha",
        canonical: "/tmp/alpha",
        exists: true,
        isDir: true,
        home: "/Users/tester",
      };
    if (method === "git.refresh")
      return { git: [{ cwd: "/tmp/alpha", isGit: true, branch: "main", root: "/tmp/alpha" }] };
    if (method === "fs.branches")
      return {
        ok: true,
        isGit: true,
        current: "main",
        defaultBranch: "main",
        branches: [
          { name: "main", kind: "local", isCurrent: true },
          { name: "upstream/feature", kind: "remote", remote: "upstream" },
        ],
      };
    return {};
  };
  core.registerProject({ name: "alpha", folder: "/tmp/alpha", machine: null });
  core.mutateState((d) => {
    d.gitCache = {
      ...(d.gitCache || {}),
      "local::/tmp/alpha": { cwd: "/tmp/alpha", isGit: true, branch: "main", checkedAt: Date.now() },
    };
  });
  const { view: ntView, cx: ntCx } = mountView("keep-new-thread", { projectSpaceId: "sp1", folder: "/tmp/alpha" });
  ntView.isScratch = false;
  ntView.folder = "/tmp/alpha";
  ntView.isGit = true;
  await ntView.checkFolderGit();
  await flushAsync();
  clickElement(ntView.render(ntCx), "nt-mode-worktree");
  const ntTree = ntView.render(ntCx);
  assert.ok(
    collectIds(ntTree).includes("nt-branch-opt-1"),
    `F-33: keep-new-thread renders branch quick-pick options (got branches=${JSON.stringify(ntView.branches)}, isScratch=${ntView.isScratch}, isGit=${ntView.isGit})`
  );
  clickElement(ntTree, "nt-branch-opt-1");
  assert.equal(
    ntView.branchInput.value(),
    "upstream/feature",
    "F-33: clicking remote branch pick populates branchInput"
  );
  ntView.close?.();
  host.wsMockActive = false;
  host.rpcHandler = async () => ({});

  // F-34: keep-context-menu inline rename for both active and inactive threads (releases FocusHandle/InputState cleanly)
  const { view: cmRenView, cx: cmRenCx } = mountView("keep-context-menu", {
    overlay: "ov-cm-ren",
    tabId: "tb3",
    spaceId: "sp1",
    triggerId: "hdr-more",
  });
  const cmRenTree1 = cmRenView.render(cmRenCx);
  const cmRenBtnId = collectIds(cmRenTree1).find((id) => id.startsWith("cm-rename-"));
  assert.ok(cmRenBtnId, "F-34: keep-context-menu includes rename button for inactive tab tb3");
  clickElement(cmRenTree1, cmRenBtnId);
  assert.equal(
    host.closedOverlays.includes("ov-cm-ren"),
    false,
    "F-34: keepOpen inline rename keeps context menu open"
  );
  assert.ok(
    collectIds(cmRenView.render(cmRenCx)).includes("cm-thread-rename-ok"),
    "F-34: keep-context-menu shows inline cm-thread-rename-ok control"
  );
  assert.ok(cmRenView.renameInput, "F-34: startThreadRename creates renameInput");
  cmRenView.renameInput.set_value("Inactive Renamed Title");
  cmRenView.renameInput.emit("submit", {}, cmRenCx);
  assert.equal(
    core.getState().sessions.tb3?.title,
    "Inactive Renamed Title",
    "F-34: context menu inline rename updates inactive thread title"
  );
  cmRenView.close?.();

  // F-36: keep-new-project unchecked 14x14 open-after-add square
  const { view: npChkView, cx: npChkCx } = mountView("keep-new-project");
  const npChkNode = findById(npChkView.render(npChkCx), "np-open-tab")?.node;
  assert.ok(npChkNode, "F-36: keep-new-project renders np-open-tab toggle");
  npChkView.close?.();

  // F-33 + Outbox Wakeup + Hidden-Sidebar Global Commands (Re-QA Round 2 Fixes)
  {
    core.setUi({ searchQuery: "codex" });
    host.runs.length = 0;
    core.closePopupAction({ triggerId: "sb-filter-proj", overlay: "ov-f33-a" }, "escape");
    assert.ok(
      host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
      "F-33: Escape from sidebar popup restores focus to keep-sidebar.focus_search when searchQuery is non-empty"
    );
    host.runs.length = 0;
    core.closePopupAction({ triggerId: "hdr-more", overlay: "ov-f33-b" }, "escape");
    assert.equal(
      host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
      false,
      "F-33: Escape from header popup does not hijack sidebar search"
    );
    core.setUi({ searchQuery: "" });

    // Non-owner isolate enqueueDaemonMutation wakes keep-header.flush_outbox when connected
    core.stopDaemonSync({ disconnect: false });
    host.shared.set("keep.daemonStatus", { status: "connected" });
    host.runs.length = 0;
    core.settleThread("tb1", "manual");
    assert.ok(
      host.runs.some((r) => r.cmd === "keep-header.flush_outbox"),
      "Non-owner enqueueDaemonMutation triggers keep-header.flush_outbox wakeup"
    );

    // keep-header handles toggle_panel / toggle_settle / toggle_pin / open_snooze even when sidebar is hidden
    resetLayout({ sideHidden: true, panelHidden: true });
    const { view: khCmdView, cx: khCmdCx } = mountView("keep-header");
    host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
    host.runs.length = 0;
    host.commandQueue.push("toggle_panel", "toggle_pin", "toggle_settle", "open_snooze");
    await flushAsync();
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "panel"),
      "keep-header handles toggle_panel while sidebar is hidden"
    );
    khCmdView.render(khCmdCx);
    khCmdView.close?.();
    resetLayout();

    // Round 3 Fixes: keep-toast doc-write suppression vs genuine toast + F-33 keep_popup_escape action
    host.shared.set("keep.lastDocWrite", null);
    core.markKeepDocWrite({ machine: null, version: 12 });
    const { view: ktSupView, cx: ktSupCx } = mountView("keep-toast", {
      overlay: "ov-toast-sup",
      title: "Layout changed elsewhere",
      body: "The other screen's layout is shown.",
    });
    assert.ok(
      host.closedOverlays.includes("ov-toast-sup"),
      "keep-toast immediately closes Keep-authored 'Layout changed elsewhere' toast"
    );
    assert.equal(
      collectIds(ktSupView.render(ktSupCx)).includes("keep-toast"),
      false,
      "suppressed keep-toast renders empty"
    );
    ktSupView.close?.();

    const { view: ktNormView, cx: ktNormCx } = mountView("keep-toast", {
      overlay: "ov-toast-norm",
      title: "Updated to 0.1.18",
      body: "What changed",
    });
    const ktNormTree = ktNormView.render(ktNormCx);
    assert.ok(
      collectText(ktNormTree).join(" ").includes("Updated to 0.1.18"),
      "keep-toast renders non-suppressed toast title"
    );
    clickElement(ktNormTree, "keep-toast");
    assert.ok(host.closedOverlays.includes("ov-toast-norm"), "clicking keep-toast closes overlay");
    ktNormView.close?.();

    const { view: ktLoginView, cx: ktLoginCx } = mountView("keep-toast", {
      overlay: "ov-toast-login",
      title: "Login",
      body: "gpu-box needs login; run hc machine login gpu-box",
    });
    const ktLoginTree = ktLoginView.render(ktLoginCx);
    clickElement(ktLoginTree, "toast-login-copy");
    assert.ok(
      host.clipboard.includes("hc machine login gpu-box"),
      "keep-toast login copy button copies hc machine login cmd"
    );
    ktLoginView.close?.();

    // Session toasts: host agent alerts name the session and the status it changed to
    {
      const savedTerms = host.terminals;
      const toastText = (props) => {
        const { view, cx } = mountView("keep-toast", props);
        const read = () => collectText(view.render(cx)).join(" ");
        return { view, read };
      };
      const alert = (terminal, level, title) => ({
        overlay: `ov-alert-${terminal}-${level}`,
        title,
        body: "alpha / 1",
        level,
        action: { name: "agent.focus", args: { terminal } },
      });

      // herdr-app flattens `status` to a word and keeps the agent's report (kind) under `report`.
      const asked = { status: "blocked", report: { app: "claude", state: "blocked", kind: "question" } };
      host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, ...asked } : tm));

      // Sidebar and header badges: the host rolls questions, plans and errors up to "blocked" in agents()
      // and tab status, so the pane's own record has to decide which one it is (#16).
      const badgeStatus = (record, agentStatus = "blocked", tabStatus = "blocked") =>
        core.pickHighestStatus(
          [{ pane: "p1", tab: "tb1", terminal: "term1", status: agentStatus }],
          new Map([["term1", { address: "term1", ...record }]]),
          new Map([["term1", { address: "term1", status: agentStatus }]]),
          { id: "tb1", status: tabStatus }
        ).status;
      assert.equal(badgeStatus(asked), "awaiting_input", "a question reads as input, not approval");
      assert.equal(
        badgeStatus({ status: "blocked", report: { app: "claude", state: "blocked", kind: "plan" } }),
        "plan_ready",
        "a plan reads as plan ready"
      );
      assert.equal(
        badgeStatus({ status: "blocked", report: { app: "claude", state: "blocked", kind: "permission" } }),
        "pending_approval",
        "a permission request still reads as approval"
      );
      assert.equal(
        badgeStatus({ status: "error", report: { app: "codex", state: "error" } }),
        "failed",
        "an errored agent reads as failed, not approval"
      );
      assert.equal(
        badgeStatus({ status: "working", report: { app: "claude", state: "working" } }, "working", "blocked"),
        "pending_approval",
        "a blocked tab with no pane saying why still reads as approval"
      );
      // A working sibling pane must not hand the badge back to the tab's generic "blocked".
      const twoPanes = (record) =>
        core.pickHighestStatus(
          [
            { pane: "p1", tab: "tb1", terminal: "term1", status: "working" },
            { pane: "p2", tab: "tb1", terminal: "term2", status: "blocked" },
          ],
          new Map([
            ["term1", { address: "term1", status: "working", report: { app: "claude", state: "working" } }],
            ["term2", { address: "term2", ...record }],
          ]),
          new Map([
            ["term1", { address: "term1", status: "working" }],
            ["term2", { address: "term2", status: "blocked" }],
          ]),
          { id: "tb1", status: "blocked" }
        ).status;
      assert.equal(
        twoPanes({ status: "blocked", report: { app: "codex", state: "blocked", kind: "plan" } }),
        "plan_ready",
        "a plan beside a working pane reads as plan ready"
      );
      assert.equal(
        twoPanes({ status: "error", report: { app: "codex", state: "error" } }),
        "failed",
        "an error beside a working pane reads as failed"
      );
      const question = toastText(alert("term1", "error", "Claude Code needs you"));
      let txt = question.read();
      assert.ok(txt.includes("Active Thread"), `question toast names the session: ${txt}`);
      assert.ok(
        txt.includes("Has a question") && txt.includes("alpha"),
        `question toast shows status and project: ${txt}`
      );
      assert.ok(!txt.includes("needs you"), "question toast drops the program-name title");
      host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, status: "working" } : tm));
      assert.ok(
        question.read().includes("Has a question"),
        "a settled alert keeps its status after the agent moves on"
      );
      question.view.close?.();

      // The host opens the toast before publishing the new terminal record: re-read until it agrees.
      host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, status: "working" } : tm));
      const early = toastText(alert("term1", "error", "Claude Code needs you"));
      assert.ok(early.read().includes("Needs approval"), "an unconfirmed blocked alert reads as approval");
      host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, ...asked } : tm));
      assert.ok(early.read().includes("Has a question"), "the toast picks up the question once the record arrives");
      early.view.close?.();

      host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, status: "error" } : tm));
      const failed = toastText(alert("term1", "error", "Claude Code needs you"));
      assert.ok(failed.read().includes("Failed"), "an agent in error state reads as failed, not needs you");
      failed.view.close?.();

      host.terminals = savedTerms;
      const done = toastText(alert("term1", "info", "Claude Code finished"));
      txt = done.read();
      assert.ok(txt.includes("Done") && txt.includes("Active Thread"), `finished alert names the session: ${txt}`);
      done.view.close?.();

      const unknown = toastText(alert("term-gone", "error", "Claude Code needs you"));
      assert.ok(
        unknown.read().includes("Claude Code needs you"),
        "an alert outside Keep's sessions keeps the host text"
      );
      unknown.view.close?.();

      const ended = toastText({
        overlay: "ov-ended",
        title: "agent.focus failed",
        body: 'no running terminal "t7"',
        level: "error",
      });
      txt = ended.read();
      assert.ok(txt.includes("That session already ended"), `stale agent click explains itself: ${txt}`);
      assert.ok(!txt.includes("agent.focus"), "stale agent click hides the command name");
      ended.view.close?.();

      const sub = toastText({
        overlay: "ov-sub",
        title: "Active Thread",
        body: "Sub-agent needs approval · alpha",
        level: "warning",
        action: { name: "terminal.show", args: { terminal: "child-1" } },
        keep: { tabId: "tb1", status: "approve", subAgent: true },
      });
      txt = sub.read();
      assert.ok(txt.includes("Sub-agent needs approval") && txt.includes("Active Thread"), `sub-agent toast: ${txt}`);
      // child-1 has no host record yet; once it arrives with a question, the toast follows it.
      host.terminals = [
        ...savedTerms,
        { address: "child-1", status: "blocked", report: { app: "codex", state: "blocked", kind: "question" } },
      ];
      assert.ok(sub.read().includes("Sub-agent has a question"), "a sub-agent toast picks up the reported question");
      host.terminals = savedTerms;
      sub.view.close?.();

      const savedPanes = host.panes;
      host.panes = [...savedPanes, { tab: "peer/tb-child-owner", pane: "peer/p-owner", terminal: "peer/t-owner" }];
      host.terminals = [...savedTerms, { address: "child-live" }, { address: "peer/child-live", state: "running" }];
      const peerToast = mountView("keep-toast", {
        action: { name: "terminal.show", args: { terminal: "peer/child-live" } },
        keep: { tabId: "peer/tb-child-owner", status: "approve", subAgent: true },
      });
      const beforeClick = host.runs.length;
      clickElement(peerToast.view.render(peerToast.cx), "keep-toast");
      assert.deepEqual(JSON.parse(JSON.stringify(host.runs.slice(beforeClick))), [
        { cmd: "tab.select", args: { id: "peer/tb-child-owner" } },
        { cmd: "terminal.show", args: { terminal: "peer/child-live", pane: "peer/p-owner" } },
      ]);
      host.terminals.pop();
      const beforeStaleClick = host.runs.length;
      clickElement(peerToast.view.render(peerToast.cx), "keep-toast");
      assert.equal(
        host.runs.length,
        beforeStaleClick,
        "a stale peer toast cannot fall back to the colliding local child"
      );
      assert.equal(host.notifications.at(-1)?.title, core.t("toast.sessionEnded"));
      peerToast.view.close?.();
      host.panes = savedPanes;
      host.terminals = savedTerms;
    }

    // Session notices the host never posts: sub-agents needing the person, snoozes running out
    {
      const childView = (status, address = "child-1", extra = {}) =>
        mkSessionView({
          id: "tb2",
          ownActivity: "idle",
          effectiveActivity: status,
          isWorkingEffective: false,
          primaryAttention: {
            kind: status,
            source: "child",
            urgencyRank: 6,
            elevatesInActive: true,
            childAddress: address,
            sinceMs: null,
          },
          children: {
            total: 1,
            working: 0,
            attention: 1,
            failed: status === "failed" ? 1 : 0,
            done: 0,
            idle: 0,
            hasActive: true,
            hasCrossProject: false,
            items: [{ address, status, termState: "running" }],
          },
          ...extra,
        });
      const quiet = mkSessionView({
        id: "tb2",
        ownActivity: "working",
        effectiveActivity: "working",
        isWorkingEffective: true,
        primaryAttention: null,
      });
      const snoozedView = mkSessionView({
        id: "tb2",
        shelf: "snoozed",
        snoozedUntil: Date.now() + 3600000,
        ownActivity: "idle",
        effectiveActivity: "idle",
        primaryAttention: null,
      });
      const wokeView = (seq = 1) =>
        mkSessionView({
          id: "tb2",
          shelf: "active",
          snoozedUntil: null,
          ownActivity: "idle",
          effectiveActivity: "idle",
          wake: { seq, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
          primaryAttention: {
            kind: "woke",
            source: "system",
            urgencyRank: 3,
            elevatesInActive: true,
            childAddress: null,
            sinceMs: null,
          },
        });
      // Results come from the module's VM realm: compare as plain JSON.
      const diffSessionNotices = (...args) => JSON.parse(JSON.stringify(core.diffSessionNotices(...args)));
      let r = diffSessionNotices(null, { tb2: childView("pending_approval") });
      assert.deepEqual(r.notices, [], "the first look only sets a baseline");
      r = diffSessionNotices({ tb2: "" }, { tb2: childView("pending_approval") });
      assert.deepEqual(
        r.notices,
        [{ tabId: "tb2", status: "approve", subAgent: true, terminal: "child-1" }],
        "a sub-agent becoming blocked is news"
      );
      assert.deepEqual(diffSessionNotices(r.next, { tb2: childView("pending_approval") }).notices, []);
      assert.equal(
        diffSessionNotices(r.next, { tb2: childView("awaiting_input") }).notices[0]?.status,
        "input",
        "a sub-agent switching to a question is news again"
      );
      assert.deepEqual(
        diffSessionNotices({}, { tb2: childView("failed") }).notices,
        [],
        "a tab seen for the first time (new machine, new thread) only sets a baseline"
      );
      assert.deepEqual(
        diffSessionNotices({ tb2: "" }, { tb2: childView("failed", "child-1", { shelf: "archived", archivedAt: 1 }) })
          .notices,
        [],
        "archived threads stay quiet"
      );
      assert.deepEqual(
        diffSessionNotices({ tb2: "snoozed" }, { tb2: wokeView(1) }).notices,
        [{ tabId: "tb2", status: "woke", subAgent: false, terminal: null }],
        "a snooze running out is news once SessionView carries TimerExpired wake"
      );
      assert.deepEqual(
        diffSessionNotices(
          { tb2: "snoozed" },
          {
            tb2: mkSessionView({
              id: "tb2",
              shelf: "active",
              snoozedUntil: null,
              ownActivity: "pending_approval",
              effectiveActivity: "pending_approval",
              wake: { seq: 1, origin: { kind: "escalated" }, wokeAtMs: 100 },
              primaryAttention: {
                kind: "pending_approval",
                source: "self",
                urgencyRank: 6,
                elevatesInActive: true,
                childAddress: null,
                sinceMs: null,
              },
            }),
          }
        ).notices,
        [],
        "a wake caused by the agent itself needing you is left to the host's own toast"
      );

      // Child masking TimerExpired wake (1A) for question & crash
      {
        const base = diffSessionNotices(null, { tb2: snoozedView });
        const arrivedQ = diffSessionNotices(base.next, {
          tb2: childView("awaiting_input", "child-q", {
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
          }),
        });
        assert.deepEqual(
          arrivedQ.notices,
          [{ tabId: "tb2", status: "input", subAgent: true, terminal: "child-q" }],
          "QA-01: sub-agent question while woken emits child notice and remembers timer_expired wake"
        );
        assert.equal(arrivedQ.next.tb2, "woke:1|child:awaiting_input:child-q");

        const failedView = mkSessionView({
          id: "tb2",
          ownActivity: "idle",
          effectiveActivity: "failed",
          wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
          primaryAttention: {
            kind: "failed",
            source: "child",
            urgencyRank: 4,
            elevatesInActive: true,
            childAddress: "child-f",
            sinceMs: null,
          },
          children: {
            total: 0,
            working: 0,
            attention: 0,
            failed: 0,
            done: 0,
            idle: 0,
            hasActive: false,
            hasCrossProject: false,
            items: [],
          },
          recentFailedChildren: [{ address: "child-f", status: "failed", termState: "finished" }],
        });
        const arrivedF = diffSessionNotices(base.next, { tb2: failedView });
        assert.deepEqual(
          arrivedF.notices,
          [{ tabId: "tb2", status: "fail", subAgent: true, terminal: null }],
          "QA-01: ended failed child (recentFailedChildren) emits one child fail notice"
        );
        assert.equal(arrivedF.next.tb2, "woke:1|child:failed:child-f");

        // QA-02: child clears back to idle while TimerExpired remains -> no delayed woke toast
        const cleared = diffSessionNotices(arrivedQ.next, { tb2: wokeView(1) });
        assert.deepEqual(
          cleared.notices,
          [],
          "QA-02: clearing sub-agent alert back to idle must not emit a delayed woke toast"
        );

        // QA-02: startup baseline when already woken with blocked child -> clearing emits no delayed woke
        const startupBase = diffSessionNotices(null, {
          tb2: childView("awaiting_input", "child-q", {
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
          }),
        });
        assert.deepEqual(startupBase.notices, []);
        assert.deepEqual(
          diffSessionNotices(startupBase.next, { tb2: wokeView(1) }).notices,
          [],
          "QA-02: startup baseline with blocked woken child remembers wake across clear"
        );

        // QA-03: self attention while TimerExpired active -> clears to idle -> zero Keep toasts throughout
        const selfLive = diffSessionNotices(base.next, {
          tb2: mkSessionView({
            id: "tb2",
            ownActivity: "pending_approval",
            effectiveActivity: "pending_approval",
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
            primaryAttention: {
              kind: "pending_approval",
              source: "self",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: null,
              sinceMs: null,
            },
          }),
        });
        assert.deepEqual(selfLive.notices, [], "QA-03: self-wake live view emits 0 Keep toasts");
        const selfCleared = diffSessionNotices(selfLive.next, { tb2: wokeView(1) });
        assert.deepEqual(selfCleared.notices, [], "QA-03: self-attention clearing emits 0 delayed woke toasts");

        // QA-04: dismiss_woke while child stays blocked does NOT re-emit duplicate child toast
        const dismissedWhileBlocked = diffSessionNotices(arrivedQ.next, {
          tb2: childView("awaiting_input", "child-q", { wake: null }),
        });
        assert.deepEqual(
          dismissedWhileBlocked.notices,
          [],
          "QA-04: clearing wake while child remains blocked must not duplicate child toast"
        );

        // Pure wake -> re-snooze -> second timer expiry emits woke both times via wake.seq bump
        const wake1 = diffSessionNotices(base.next, { tb2: wokeView(1) });
        assert.deepEqual(wake1.notices, [{ tabId: "tb2", status: "woke", subAgent: false, terminal: null }]);
        const reSnoozed = diffSessionNotices(wake1.next, { tb2: snoozedView });
        assert.deepEqual(reSnoozed.notices, []);
        const wake2 = diffSessionNotices(reSnoozed.next, { tb2: wokeView(2) });
        assert.deepEqual(
          wake2.notices,
          [{ tabId: "tb2", status: "woke", subAgent: false, terminal: null }],
          "QA-04: second snooze expiry after re-snooze emits woke again"
        );

        // Brief working pulse during restore -> returning to idle with same wake.seq must not re-emit
        const restoringWorking = diffSessionNotices(wake2.next, {
          tb2: mkSessionView({
            id: "tb2",
            shelf: "active",
            ownActivity: "working",
            effectiveActivity: "working",
            isWorkingEffective: true,
            wake: { seq: 2, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
            primaryAttention: null,
          }),
        });
        assert.deepEqual(restoringWorking.notices, []);
        assert.equal(restoringWorking.next.tb2, "woke:2");
        const backToIdle = diffSessionNotices(restoringWorking.next, { tb2: wokeView(2) });
        assert.deepEqual(backToIdle.notices, [], "woke toast does not fire twice after brief working restore");
      }

      const savedFocused = host.focused;
      const savedSessionsForNotices = JSON.parse(JSON.stringify(core.getState().sessions));
      const setViews = (views) =>
        core.mutateState((d) => {
          d.sessions = views;
        });
      host.shared.set("keep.sessionNoticeSeen", null);
      host.notifications.length = 0;
      setViews({ tb2: quiet });
      core.syncSessionNotices();
      assert.equal(host.notifications.length, 0, "sync starts with a baseline");
      setViews({ tb2: childView("pending_approval") });
      core.syncSessionNotices();
      assert.equal(host.notifications.length, 1, "sync posts a sub-agent notice");
      const note = host.notifications[0];
      assert.equal(note.title, "Working Thread");
      assert.ok(note.body.startsWith("Sub-agent needs approval · "), `notice body: ${note.body}`);
      assert.deepEqual(JSON.parse(JSON.stringify(note.action)), {
        name: "terminal.show",
        args: { terminal: "child-1" },
      });
      assert.deepEqual(JSON.parse(JSON.stringify(note.keep)), { tabId: "tb2", status: "approve", subAgent: true });
      core.syncSessionNotices();
      assert.equal(host.notifications.length, 1, "the same state is not announced twice");

      // The daemon rolls any blocked child up as pending_approval; the host record says it asked a question.
      const savedTermsForChild = host.terminals;
      host.terminals = [
        ...savedTermsForChild,
        { address: "child-2", status: "blocked", report: { app: "codex", state: "blocked", kind: "question" } },
      ];
      setViews({ tb2: childView("pending_approval", "child-2") });
      core.syncSessionNotices();
      host.terminals = savedTermsForChild;
      assert.equal(host.notifications.length, 2, "a different blocked child is news");
      assert.ok(
        host.notifications[1].body.startsWith("Sub-agent has a question · "),
        `child question notice: ${host.notifications[1].body}`
      );
      assert.equal(host.notifications[1].keep.status, "input");

      host.focused = { space: "sp1", tab: "tb2", pane: "p2" };
      setViews({ tb2: childView("failed") });
      core.syncSessionNotices();
      assert.equal(host.notifications.length, 2, "the session on screen is not announced");
      host.focused = savedFocused;
      setViews({
        tb2: patchSessionView(childView("failed"), {
          primaryAttention: {
            kind: "failed",
            source: "child",
            urgencyRank: 4,
            elevatesInActive: true,
            childAddress: "child-ended",
            sinceMs: null,
          },
          children: {
            total: 0,
            working: 0,
            attention: 0,
            failed: 0,
            done: 0,
            idle: 0,
            hasActive: false,
            hasCrossProject: false,
            items: [],
          },
          recentFailedChildren: [{ address: "child-ended", status: "failed", termState: "finished" }],
        }),
      });
      core.syncSessionNotices();
      assert.equal(host.notifications.length, 3);
      assert.deepEqual(JSON.parse(JSON.stringify(host.notifications[2].action)), {
        name: "tab.select",
        args: { id: "tb2" },
      });
      setViews({});
      host.shared.set("keep.sessionNoticeSeen", null);
      host.notifications.length = 0;

      // Sub-agent toast identity regression suite (issue #22: QA-01..QA-09)
      const collectIconSrcs = (tree) => {
        const acc = [];
        walkTree(tree, (node) => {
          const tag = node._meta?.tag;
          if ((tag === "svg" || tag === "image") && node._meta?.props?.src) {
            acc.push(String(node._meta.props.src));
          }
        });
        return acc;
      };

      const savedSpacesForSub = host.spaces;
      const savedPanesForSub = host.panes;
      const savedTermsForSub = host.terminals;
      const savedAgentsForSub = host.agents;
      const savedFocusedForSub = host.focused;
      try {
        host.spaces = [
          {
            id: "sp-parent",
            name: "alpha",
            folder: "/tmp/alpha",
            active: true,
            tabs: [{ id: "tb-parent", name: "Parent Alpha", active: true }],
          },
          {
            id: "sp-peer",
            name: "alpha",
            folder: "/tmp/alpha",
            machine: "peer",
            active: false,
            tabs: [{ id: "peer/tb-peer", name: "Peer Parent", active: false }],
          },
          {
            id: "sp-other",
            name: "beta-app",
            folder: "/tmp/beta-app",
            active: false,
            tabs: [{ id: "tb-other", name: "Focused Beta", active: false }],
          },
        ];
        host.panes = [
          { pane: "p-parent", tab: "tb-parent", terminal: "t-parent", active: true },
          { pane: "peer/p-peer", tab: "peer/tb-peer", terminal: "peer/t-peer", active: true },
          { pane: "p-other", tab: "tb-other", terminal: "t-other", active: true },
        ];
        host.terminals = [
          {
            address: "t-parent",
            cwd: "/tmp/alpha",
            state: "live",
            status: "done",
            program: { key: "claude", name: "Claude Code", shell: false, agent: true },
          },
          {
            address: "t-child-codex",
            parent: "t-parent",
            cwd: "/tmp/alpha",
            state: "live",
            status: "blocked",
            name: "worker-codex",
            report: { app: "codex", state: "blocked", kind: "question" },
            program: { key: "codex", name: "Codex", shell: false, agent: true },
          },
          {
            address: "peer/t-peer",
            cwd: "/tmp/alpha",
            state: "live",
            status: "done",
            program: { key: "claude", name: "Claude Code", shell: false, agent: true },
          },
          {
            address: "peer/t-peer-codex",
            parent: "peer/t-peer",
            cwd: "/tmp/alpha",
            state: "live",
            status: "blocked",
            name: "peer-worker",
            report: { app: "codex", state: "blocked", kind: "question" },
            program: { key: "codex", name: "Codex", shell: false, agent: true },
          },
          {
            address: "t-other",
            cwd: "/tmp/beta-app",
            state: "live",
            status: "idle",
          },
        ];
        host.agents = [
          { address: "t-parent", app: "claude", status: "done" },
          { address: "peer/t-peer", app: "claude", status: "done" },
        ];
        host.focused = { space: "sp-other", tab: "tb-other", pane: "p-other" };
        const baseSessionsSub = {
          "tb-parent": mkSessionView({
            id: "tb-parent",
            spaceId: "sp-parent",
            title: "Parent Alpha",
            lastKnownAgent: "claude",
            ownActivity: "working",
            effectiveActivity: "working",
            isWorkingEffective: true,
          }),
          "peer/tb-peer": mkSessionView({
            id: "peer/tb-peer",
            spaceId: "sp-peer",
            machine: "peer",
            title: "Peer Parent",
            lastKnownAgent: "claude",
            ownActivity: "working",
            effectiveActivity: "working",
            isWorkingEffective: true,
          }),
          "tb-other": mkSessionView({
            id: "tb-other",
            spaceId: "sp-other",
            title: "Focused Beta",
            lastKnownAgent: "shell",
          }),
        };

        // Baseline sync
        host.shared.set("keep.sessionNoticeSeen", null);
        host.notifications.length = 0;
        setViews(baseSessionsSub);
        core.syncSessionNotices();
        assert.equal(host.notifications.length, 0);

        // QA-01: Local live sub-agent shows sub-agent name + parent title + sub-agent icon
        setViews({
          ...baseSessionsSub,
          "tb-parent": mkSessionView({
            ...baseSessionsSub["tb-parent"],
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "pending_approval",
              source: "child",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: "t-child-codex",
              sinceMs: null,
            },
            children: {
              total: 1,
              working: 0,
              attention: 1,
              failed: 0,
              done: 0,
              idle: 0,
              hasActive: true,
              hasCrossProject: false,
              items: [
                {
                  address: "t-child-codex",
                  name: "worker-codex",
                  agent: "codex",
                  status: "pending_approval",
                  termState: "running",
                  projectName: "alpha",
                  machine: null,
                },
              ],
            },
          }),
        });
        core.syncSessionNotices();
        assert.equal(host.notifications.length, 1);
        const localNote = host.notifications[0];
        assert.equal(
          localNote.title,
          "worker-codex · Parent Alpha",
          "QA-01: notification title names sub-agent and parent"
        );
        assert.equal(localNote.body, "Sub-agent has a question · alpha");
        assert.equal(localNote.keep.childName, "worker-codex");
        assert.equal(localNote.keep.childAgent, "codex");

        const localView = mountView("keep-toast", { overlay: "ov-qa01", ...JSON.parse(JSON.stringify(localNote)) });
        const localTree = localView.view.render(localView.cx);
        const localTxt = collectText(localTree).join(" ");
        const localIcons = collectIconSrcs(localTree);
        assert.ok(localTxt.includes("worker-codex") && localTxt.includes("Parent Alpha"), `QA-01 text: ${localTxt}`);
        assert.ok(
          localTxt.includes("Sub-agent has a question") && localTxt.includes("alpha"),
          `QA-01 body: ${localTxt}`
        );
        assert.ok(
          localIcons.some((s) => s.includes("harness-codex")),
          `QA-01 must show codex icon, got ${JSON.stringify(localIcons)}`
        );
        assert.ok(
          !localIcons.some((s) => s.includes("harness-claude")),
          `QA-01 must NOT show parent claude icon, got ${JSON.stringify(localIcons)}`
        );
        localView.view.close?.();

        // QA-02: SSH-peer live sub-agent + cross-project place + click focus
        setViews({
          ...baseSessionsSub,
          "tb-parent": mkSessionView({
            ...baseSessionsSub["tb-parent"],
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "pending_approval",
              source: "child",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: "t-child-codex",
              sinceMs: null,
            },
            children: {
              total: 1,
              working: 0,
              attention: 1,
              failed: 0,
              done: 0,
              idle: 0,
              hasActive: true,
              hasCrossProject: false,
              items: [
                {
                  address: "t-child-codex",
                  name: "worker-codex",
                  agent: "codex",
                  status: "pending_approval",
                  termState: "running",
                },
              ],
            },
          }),
          "peer/tb-peer": mkSessionView({
            ...baseSessionsSub["peer/tb-peer"],
            ownActivity: "idle",
            effectiveActivity: "awaiting_input",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "awaiting_input",
              source: "child",
              urgencyRank: 5,
              elevatesInActive: true,
              childAddress: "peer/t-peer-codex",
              sinceMs: null,
            },
            children: {
              total: 1,
              working: 0,
              attention: 1,
              failed: 0,
              done: 0,
              idle: 0,
              hasActive: true,
              hasCrossProject: false,
              items: [
                {
                  address: "peer/t-peer-codex",
                  name: "peer-worker",
                  agent: "codex",
                  status: "awaiting_input",
                  termState: "running",
                  projectName: "alpha",
                  machine: "peer",
                },
              ],
            },
          }),
        });
        core.syncSessionNotices();
        assert.equal(host.notifications.length, 2);
        const peerNote = host.notifications[1];
        assert.equal(peerNote.title, "peer-worker · Peer Parent");
        assert.equal(peerNote.body, "Sub-agent has a question · alpha · peer");
        const peerQa = mountView("keep-toast", { overlay: "ov-qa02", ...JSON.parse(JSON.stringify(peerNote)) });
        const peerTree = peerQa.view.render(peerQa.cx);
        assert.ok(collectIconSrcs(peerTree).some((s) => s.includes("harness-codex")));
        const runsBeforePeer = host.runs.length;
        clickElement(peerTree, "keep-toast");
        assert.deepEqual(JSON.parse(JSON.stringify(host.runs.slice(runsBeforePeer))), [
          { cmd: "tab.select", args: { id: "peer/tb-peer" } },
          { cmd: "terminal.show", args: { terminal: "peer/t-peer-codex", pane: "peer/p-peer" } },
        ]);
        peerQa.view.close?.();

        // QA-03: Ended failed child preserves tab.select action AND names the failed sub-agent
        setViews({
          ...baseSessionsSub,
          "tb-parent": mkSessionView({
            ...baseSessionsSub["tb-parent"],
            ownActivity: "idle",
            effectiveActivity: "failed",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "failed",
              source: "child",
              urgencyRank: 4,
              elevatesInActive: true,
              childAddress: "t-child-ended-omp",
              sinceMs: null,
            },
            recentFailedChildren: [
              {
                address: "t-child-ended-omp",
                name: "worker-omp",
                agent: "omp",
                status: "failed",
                termState: "finished",
              },
            ],
          }),
        });
        core.syncSessionNotices();
        assert.equal(host.notifications.length, 3);
        const endedNote = host.notifications[2];
        assert.equal(endedNote.title, "worker-omp · Parent Alpha");
        assert.equal(endedNote.body, "Sub-agent failed · alpha");
        assert.deepEqual(JSON.parse(JSON.stringify(endedNote.action)), {
          name: "tab.select",
          args: { id: "tb-parent" },
        });
        assert.equal(endedNote.keep.terminal, "t-child-ended-omp");
        assert.equal(endedNote.keep.childName, "worker-omp");
        assert.equal(endedNote.keep.childAgent, "omp");
        const endedQa = mountView("keep-toast", { overlay: "ov-qa03", ...JSON.parse(JSON.stringify(endedNote)) });
        const endedTree = endedQa.view.render(endedQa.cx);
        assert.ok(collectIconSrcs(endedTree).some((s) => s.includes("harness-omp.png")));
        const runsBeforeEndedClick = host.runs.length;
        clickElement(endedTree, "keep-toast");
        assert.deepEqual(JSON.parse(JSON.stringify(host.runs.slice(runsBeforeEndedClick))), [
          { cmd: "tab.select", args: { id: "tb-parent" } },
        ]);
        endedQa.view.close?.();

        // QA-04 + QA-05: Delayed host terminal arrival upgrades icon/name, then disappearing state keeps cached identity
        setViews({
          ...baseSessionsSub,
          "tb-parent": mkSessionView({
            ...baseSessionsSub["tb-parent"],
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "pending_approval",
              source: "child",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: "t-delayed",
              sinceMs: null,
            },
            children: {
              total: 1,
              working: 0,
              attention: 1,
              failed: 0,
              done: 0,
              idle: 0,
              hasActive: true,
              hasCrossProject: false,
              items: [{ address: "t-delayed", status: "pending_approval", termState: "running" }],
            },
          }),
        });
        const delayedView = mountView("keep-toast", {
          overlay: "ov-qa05",
          action: { name: "terminal.show", args: { terminal: "t-delayed" } },
          keep: { tabId: "tb-parent", status: "approve", subAgent: true },
        });
        assert.ok(collectText(delayedView.view.render(delayedView.cx)).join(" ").includes("Sub-agent needs approval"));
        host.terminals = [
          ...host.terminals,
          {
            address: "t-delayed",
            parent: "t-parent",
            status: "blocked",
            report: { app: "omp", state: "blocked", kind: "question" },
          },
        ];
        const upgradedTree = delayedView.view.render(delayedView.cx);
        const upgradedTxt = collectText(upgradedTree).join(" ");
        assert.ok(
          upgradedTxt.includes("oh-my-pi") &&
            upgradedTxt.includes("Parent Alpha") &&
            upgradedTxt.includes("Sub-agent has a question"),
          `QA-05 upgraded toast: ${upgradedTxt}`
        );
        assert.ok(collectIconSrcs(upgradedTree).some((s) => s.includes("harness-omp.png")));
        // Now clear both sessions and terminals while toast stays open (QA-04)
        setViews({});
        host.terminals = [];
        const survivedTree = delayedView.view.render(delayedView.cx);
        const survivedTxt = collectText(survivedTree).join(" ");
        assert.ok(
          survivedTxt.includes("oh-my-pi") && survivedTxt.includes("Parent Alpha"),
          `QA-04 survived disappearance: ${survivedTxt}`
        );
        assert.ok(collectIconSrcs(survivedTree).some((s) => s.includes("harness-omp.png")));
        delayedView.view.close?.();

        // QA-06: Unnamed harness, bare shell (not lowercase "shell", no parent icon leak), same name, and line-1 truncation
        setViews({
          ...baseSessionsSub,
          "tb-parent": mkSessionView({
            ...baseSessionsSub["tb-parent"],
            ownActivity: "idle",
            effectiveActivity: "plan_ready",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "plan_ready",
              source: "child",
              urgencyRank: 2,
              elevatesInActive: true,
              childAddress: "t-unnamed-codex",
              sinceMs: null,
            },
            children: {
              total: 4,
              working: 0,
              attention: 4,
              failed: 1,
              done: 0,
              idle: 0,
              hasActive: true,
              hasCrossProject: true,
              items: [
                { address: "t-unnamed-codex", name: "codex", agent: "codex", status: "plan_ready" },
                { address: "t-bare-shell", name: "shell", agent: "shell", status: "failed" },
                { address: "t-same-name", name: "Parent Alpha", agent: "claude", status: "awaiting_input" },
                {
                  address: "t-long-name",
                  name: "Very Long Subagent Worker Name For Truncation Check",
                  agent: "codex",
                  status: "pending_approval",
                  isCrossProject: true,
                  projectName: "beta-app",
                },
              ],
            },
          }),
        });
        const unnamedDesc = core.describeSessionToast({
          tabId: "tb-parent",
          terminal: "t-unnamed-codex",
          status: "plan",
          subAgent: true,
        });
        assert.equal(unnamedDesc?.title, "Codex");
        assert.equal(unnamedDesc?.parentTitle, "Parent Alpha");
        assert.equal(unnamedDesc?.agent?.id, "codex");

        const bareShellDesc = core.describeSessionToast({
          tabId: "tb-parent",
          terminal: "t-bare-shell",
          status: "fail",
          subAgent: true,
        });
        assert.equal(bareShellDesc?.title, "Terminal", "QA-06: bare shell must not display lowercase 'shell'");
        assert.equal(bareShellDesc?.agent?.id, "shell");
        assert.ok(
          String(bareShellDesc?.agent?.icon || "").includes("terminal"),
          "QA-06: bare shell uses terminal icon"
        );

        const sameNameDesc = core.describeSessionToast({
          tabId: "tb-parent",
          terminal: "t-same-name",
          status: "input",
          subAgent: true,
        });
        assert.equal(sameNameDesc?.title, "Parent Alpha");
        assert.equal(sameNameDesc?.parentTitle, null, "QA-06: omits duplicate parentTitle");

        // QA-07: Cross-project child place
        const crossProjDesc = core.describeSessionToast({
          tabId: "tb-parent",
          terminal: "t-long-name",
          status: "approve",
          subAgent: true,
        });
        assert.equal(crossProjDesc?.place, "beta-app", "QA-07: cross-project child uses its own projectName");

        // QA-08: Host agent.focus toast targeting a child terminal
        const hostFocusView = mountView("keep-toast", {
          overlay: "ov-qa08",
          level: "error",
          title: "Codex needs you",
          body: "alpha / 1",
          action: { name: "agent.focus", args: { terminal: "t-unnamed-codex" } },
        });
        const hostFocusTree = hostFocusView.view.render(hostFocusView.cx);
        const hostFocusTxt = collectText(hostFocusTree).join(" ");
        assert.ok(
          hostFocusTxt.includes("Codex") && hostFocusTxt.includes("Parent Alpha") && hostFocusTxt.includes("Sub-agent"),
          `QA-08 host focus child: ${hostFocusTxt}`
        );
        assert.ok(collectIconSrcs(hostFocusTree).some((s) => s.includes("harness-codex")));
        hostFocusView.view.close?.();

        // QA-09: fitHeight + max_w(180) only applied when parentTitle is set
        const fitView = mountView("keep-toast", {
          overlay: "ov-qa09",
          fitHeight: true,
          action: { name: "terminal.show", args: { terminal: "t-long-name" } },
          keep: { tabId: "tb-parent", status: "approve", subAgent: true },
        });
        const fitTree = fitView.view.render(fitView.cx);
        assert.ok(findById(fitTree, "toast-subagent-name").node, "Line 1 splits subagent name when parentTitle is set");
        assert.ok(findById(fitTree, "toast-parent-title").node, "Line 1 renders parent title when parentTitle is set");
        fitView.view.close?.();
      } finally {
        host.spaces = savedSpacesForSub;
        host.panes = savedPanesForSub;
        host.terminals = savedTermsForSub;
        host.agents = savedAgentsForSub;
        host.focused = savedFocusedForSub;
        setViews(savedSessionsForNotices);
        host.shared.set("keep.sessionNoticeSeen", null);
        host.notifications.length = 0;
      }
    }

    host.shared.set("keep.lastDocWrite", null);
    const { view: ktGenView, cx: ktGenCx } = mountView("keep-toast", {
      overlay: "ov-toast-gen",
      title: "Layout changed elsewhere",
      body: "The other screen's layout is shown.",
    });
    assert.equal(
      collectIds(ktGenView.render(ktGenCx)).includes("keep-toast"),
      false,
      "keep-toast waits quietly during 180ms grace check"
    );
    await new Promise((r) => setTimeout(r, 230));
    await flushAsync();
    assert.equal(
      host.closedOverlays.includes("ov-toast-gen"),
      false,
      "genuine 'Layout changed elsewhere' toast is NOT suppressed after grace"
    );
    assert.ok(
      collectIds(ktGenView.render(ktGenCx)).includes("keep-toast"),
      "genuine 'Layout changed elsewhere' toast renders after grace"
    );
    ktGenView.close?.();

    // F-33 keep_popup_escape action across keep-project-filter, keep-snooze, keep-context-menu
    core.setUi({ searchQuery: "codex" });
    host.boundKeys.length = 0;
    host.runs.length = 0;
    const { view: pfEscView, cx: pfEscCx } = mountView("keep-project-filter", {
      overlay: "ov-pf-esc",
      triggerId: "sb-filter-proj",
    });
    assert.ok(
      host.boundKeys.some(
        (k) => k.keystroke === "escape" && k.action === "keep_popup_escape" && k.context === "KeepPopup"
      ),
      "F-33: popup binds escape -> keep_popup_escape in KeepPopup context"
    );
    const pfEscTree = pfEscView.render(pfEscCx);
    assert.equal(pfEscTree._meta?.props?.keyContext, "KeepPopup");
    pfEscTree._meta.handlers.action_keep_popup_escape({}, pfEscCx);
    assert.ok(host.closedOverlays.includes("ov-pf-esc"), "F-33: keep_popup_escape closes keep-project-filter");
    assert.ok(
      host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
      "F-33: keep_popup_escape on project-filter restores search focus"
    );
    pfEscView.close?.();

    host.runs.length = 0;
    const { view: snzEscView, cx: snzEscCx } = mountView("keep-snooze", {
      overlay: "ov-snz-esc",
      triggerId: "sb-snooze-btn",
      tabId: "tb1",
    });
    snzEscView.render(snzEscCx)._meta.handlers.action_keep_popup_escape({}, snzEscCx);
    assert.ok(host.closedOverlays.includes("ov-snz-esc"), "F-33: keep_popup_escape closes keep-snooze");
    assert.ok(
      host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
      "F-33: keep_popup_escape on keep-snooze restores search focus"
    );
    snzEscView.close?.();

    host.runs.length = 0;
    const { view: cmProjEscView, cx: cmProjEscCx } = mountView("keep-context-menu", {
      overlay: "ov-cm-proj-esc",
      triggerId: "sb-proj-menu",
      mode: "project",
      projectKey: "local::/tmp/alpha",
      projectName: "alpha",
      folder: "/tmp/alpha",
    });
    cmProjEscView.render(cmProjEscCx)._meta.handlers.action_keep_popup_escape({}, cmProjEscCx);
    assert.ok(host.closedOverlays.includes("ov-cm-proj-esc"), "F-33: keep_popup_escape closes project context menu");
    assert.ok(
      host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
      "F-33: keep_popup_escape on project menu restores search focus"
    );
    cmProjEscView.close?.();

    core.setUi({ searchQuery: "beta" });
    host.runs.length = 0;
    const { view: cmThreadEscView, cx: cmThreadEscCx } = mountView("keep-context-menu", {
      overlay: "ov-cm-thread-esc",
      triggerId: "row-cm-tb1",
      tabId: "tb1",
      spaceId: "sp1",
    });
    const cmRenIdEsc = collectIds(cmThreadEscView.render(cmThreadEscCx)).find((id) => id.startsWith("cm-rename-"));
    clickElement(cmThreadEscView.render(cmThreadEscCx), cmRenIdEsc);
    assert.ok(
      cmThreadEscView._threadRenameActive && cmThreadEscView.renameInput,
      "inline rename active before Escape #1"
    );
    assert.equal(
      typeof cmThreadEscView.renameInput.is_focused,
      "undefined",
      "MockInputState matches gpui-kit.d.ts without is_focused()"
    );
    cmThreadEscView.render(cmThreadEscCx)._meta.handlers.keydown({ key: "down", modifiers: {} }, cmThreadEscCx);
    assert.equal(cmThreadEscView.at, 0, "ArrowDown while inline rename InputState focused does not move menu cursor");
    cmThreadEscView.render(cmThreadEscCx)._meta.handlers.action_keep_popup_escape({}, cmThreadEscCx);
    assert.equal(cmThreadEscView._threadRenameActive, false, "Escape during inline rename cancels rename cleanly");
    assert.equal(
      host.closedOverlays.includes("ov-cm-thread-esc"),
      false,
      "Escape cancelling inline rename keeps context menu open"
    );
    cmThreadEscView.render(cmThreadEscCx)._meta.handlers.action_keep_popup_escape({}, cmThreadEscCx);
    assert.ok(host.closedOverlays.includes("ov-cm-thread-esc"), "F-33: second Escape closes thread context menu");
    assert.ok(
      host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
      "F-33: closing thread context menu restores search focus"
    );
    cmThreadEscView.close?.();
    core.setUi({ searchQuery: "" });

    // Round 4 Fix 2: project context menu renameInput blocks arrow nav when focused & unblocks on blur()
    host.runs.length = 0;
    const { view: cmProjNavView, cx: cmProjNavCx } = mountView("keep-context-menu", {
      overlay: "ov-cm-proj-nav",
      triggerId: "sb-proj-nav",
      mode: "project",
      projectKey: "local::/tmp/alpha",
      projectName: "alpha",
      folder: "/tmp/alpha",
    });
    cmProjNavView.renameInput.focus();
    const cmProjNavTree = cmProjNavView.render(cmProjNavCx);
    cmProjNavTree._meta.handlers.keydown({ key: "down", modifiers: {} }, cmProjNavCx);
    assert.equal(cmProjNavView.at, 0, "ArrowDown ignored while project renameInput has focus");
    cmProjNavView.renameInput.blur();
    cmProjNavTree._meta.handlers.keydown({ key: "down", modifiers: {} }, cmProjNavCx);
    assert.equal(cmProjNavView.at, 1, "ArrowDown navigates project menu once renameInput blurs");
    cmProjNavView.close?.();

    // Round 4 Fix 1: Peer & Local 2-Space Focus Retention across Unload (Explicit + Auto Ordering 2A/2B + Delete/User Cancel)
    const savedSpaces = host.spaces;
    const savedPanes = host.panes;
    const savedTerms = host.terminals;
    const savedFocused = host.focused;
    const savedWsActive = host.wsMockActive;
    const savedRpcHandler = host.rpcHandler;
    const savedOutbox = host.shared.get("keep.rpcOutbox");
    try {
      host.shared.set("keep.rpcOutbox", []);
      const peerSpace = {
        id: "qa-peer/sp-rem",
        name: "beta-app",
        folder: "/home/qa/work/beta-app",
        machine: "qa-peer",
        tabs: [{ id: "qa-peer/tb-r", index: 1, name: "1", settled: false }],
      };
      const localAlphaUnread = {
        id: "sp-alpha-unr",
        name: "alpha",
        folder: "/tmp/alpha",
        machine: null,
        tabs: [{ id: "tb-alpha-unr", index: 1, name: "1", settled: false }],
      };
      const livePeerPane = { pane: "qa-peer/p-r", tab: "qa-peer/tb-r", terminal: "qa-peer/t1" };
      const dormantPeerPane = { pane: "qa-peer/p-r", tab: "qa-peer/tb-r", terminal: null, mod: "keep-dormant" };
      const liveAlphaPane = { pane: "p-alpha-unr", tab: "tb-alpha-unr", terminal: "t-alpha-unr" };
      const livePeerTerm = { address: "qa-peer/t1", status: "done", state: "live" };
      const liveAlphaTerm = { address: "t-alpha-unr", status: "done", state: "live" };

      core.mutateState((d) => {
        d.sessions["tb-alpha-unr"] = mkSessionView({
          id: "tb-alpha-unr",
          spaceId: "sp-alpha-unr",
          title: "Alpha Unread",
          ownActivity: "completed",
          lastTurn: 1,
          seenTurn: 0,
          unread: true,
          residency: "live",
        });
        d.sessions["qa-peer/tb-r"] = mkSessionView({
          id: "qa-peer/tb-r",
          spaceId: "qa-peer/sp-rem",
          machine: "qa-peer",
          revision: 1,
          title: "Beta Peer",
          ownActivity: "completed",
          lastTurn: 1,
          seenTurn: 1,
          unread: false,
          residency: "live",
          transcriptId: "sid-peer-1",
          snapshot: { agent: "codex", machine: "qa-peer", cwd: "/home/qa/work/beta-app", transcriptId: "sid-peer-1" },
        });
      });

      // 1A. Explicit unloadThread retains peer focus & keep-header suppresses markTabSeen during bounce to alpha
      let curPeerUnloaded = false;
      let curPeerHeadSeq = 5;
      const peerSnap = {
        agent: "codex",
        machine: "qa-peer",
        cwd: "/home/qa/work/beta-app",
        transcriptId: "sid-peer-1",
      };
      const buildSnapRes = () => ({
        local_core_id: "local-1",
        machines: {
          "local-1": {
            head_seq: 10,
            projects: {},
            sessions: {
              "tb-alpha-unr": mkSessionView({
                id: "tb-alpha-unr",
                spaceId: "sp-alpha-unr",
                title: "Alpha Unread",
                ownActivity: "completed",
                lastTurn: 1,
                seenTurn: 0,
                unread: true,
                residency: "live",
              }),
            },
            deleted_tabs: [],
            settings: {},
          },
          "peer-1": {
            machine: "qa-peer",
            head_seq: curPeerHeadSeq,
            projects: {},
            sessions: {
              "tb-r": mkSessionView({
                id: "tb-r",
                spaceId: "sp-rem",
                machine: "qa-peer",
                revision: 5,
                title: "Beta Peer",
                ownActivity: "completed",
                lastTurn: 1,
                seenTurn: 1,
                unread: false,
                residency: curPeerUnloaded ? "unloaded" : "live",
                transcriptId: "sid-peer-1",
                snapshot: peerSnap,
              }),
            },
            deleted_tabs: [],
            settings: {},
          },
        },
        peers: [{ core_id: "peer-1", name: "qa-peer", state: "connected" }],
      });

      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, livePeerPane];
      host.terminals = [liveAlphaTerm, livePeerTerm];
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      host.shared.set("keep.daemonStatus", { status: "disconnected" });
      host.wsMockActive = true;
      host.rpcHandler = async (method) => {
        if (method === "state.snapshot") return buildSnapRes();
        if (method === "peers.list") return { peers: [{ core_id: "peer-1", name: "qa-peer", state: "connected" }] };
        if (method === "session.unload") {
          curPeerUnloaded = true;
          return {
            unloaded: true,
            session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
          };
        }
        if (method === "session.delete") return { deleted: true };
        return {};
      };
      core.stopDaemonSync({ disconnect: true });
      const { view: khRetView, cx: khRetCx } = mountView("keep-header");
      for (
        let i = 0;
        i < 40 && (!core.isDaemonConnected() || core.getState().sessions["qa-peer/tb-r"]?.revision !== 5);
        i++
      ) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(core.isDaemonConnected(), true, "KeepHeader daemon sync connected cleanly");
      khRetView.render(khRetCx);

      const unloadRes = await core.unloadThread("qa-peer/tb-r", true);
      assert.equal(unloadRes, true, "explicit unloadThread succeeds cleanly");
      assert.equal(
        host.shared.get("keep.focusRetain")?.tabId,
        "qa-peer/tb-r",
        "explicit unload arms cross-isolate focusRetain"
      );

      // Simulate herdr-app terminal_ended bounce to local unread alpha BEFORE mirror_sync pulls keep-dormant
      host.spaces = [localAlphaUnread];
      host.panes = [liveAlphaPane];
      host.terminals = [liveAlphaTerm];
      host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
      host.runs.length = 0;
      khRetView.render(khRetCx);
      await flushAsync();
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        true,
        "keep-header preserves alpha unread during transient unload bounce"
      );

      // Simulate mirror_sync restoring qa-peer/tb-r with keep-dormant -> keep-header syncHostChrome restores focus
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, dormantPeerPane];
      khRetView.render(khRetCx);
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "keep-header syncHostChrome restores tab.select to qa-peer/tb-r once keep-dormant appears"
      );
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      khRetView.render(khRetCx);
      assert.equal(host.shared.get("keep.focusRetain"), null, "focusRetain clears once keep-dormant is focused");

      // 1B-1. Auto-unload Ordering 2A: session.upserted arrives BEFORE terminal_ended bounce
      curPeerUnloaded = false;
      core.mutateState((d) => {
        d.sessions["qa-peer/tb-r"] = { ...d.sessions["qa-peer/tb-r"], residency: "live" };
      });
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, livePeerPane];
      host.terminals = [liveAlphaTerm, livePeerTerm];
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      khRetView.render(khRetCx);
      host._activeWsPush?.({
        type: "event",
        event: "session.upserted",
        core_id: "peer-1",
        seq: ++curPeerHeadSeq,
        data: {
          machine: "qa-peer",
          session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
        },
      });
      await flushAsync();
      assert.equal(
        host.shared.get("keep.focusRetain")?.tabId,
        "qa-peer/tb-r",
        "Ordering 2A: session.upserted arms focusRetain while tab focused"
      );
      host.spaces = [localAlphaUnread];
      host.panes = [liveAlphaPane];
      host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
      khRetView.render(khRetCx);
      await flushAsync();
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        true,
        "Ordering 2A preserves alpha unread during bounce"
      );
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, dormantPeerPane];
      host.runs.length = 0;
      khRetView.render(khRetCx);
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "Ordering 2A restores qa-peer/tb-r once keep-dormant appears"
      );
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      khRetView.render(khRetCx);

      // 1B-2. Auto-unload Ordering 2B: bounce to alpha arrives BEFORE session.upserted (residency: unloaded)
      curPeerUnloaded = false;
      core.mutateState((d) => {
        d.sessions["qa-peer/tb-r"] = { ...d.sessions["qa-peer/tb-r"], residency: "live" };
      });
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, livePeerPane];
      host.terminals = [liveAlphaTerm, livePeerTerm];
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      khRetView.render(khRetCx);

      // Step 1: terminal_ended kills peer pane & jumps focus to alpha FIRST
      host.spaces = [localAlphaUnread];
      host.panes = [liveAlphaPane];
      host.terminals = [liveAlphaTerm];
      host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
      khRetView.render(khRetCx);
      assert.equal(host.shared.get("keep.focusTrack")?.prevTabVanished, true, "Ordering 2B tracks vanished prevTab");

      // Step 2: mirror_sync restores keep-dormant, then session.upserted (residency: unloaded) arrives via daemon event bus
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, dormantPeerPane];
      host.runs.length = 0;
      host._activeWsPush?.({
        type: "event",
        event: "session.upserted",
        core_id: "peer-1",
        seq: ++curPeerHeadSeq,
        data: {
          machine: "qa-peer",
          session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
        },
      });
      await flushAsync();
      khRetView.render(khRetCx);
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "Ordering 2B: session.upserted after bounce arms focusRetain and restores qa-peer/tb-r"
      );
      khRetView.close?.();

      // 1B-3. Retry Timer Recovery: KeepHeader retries tab.select after 100ms when 1st attempt is dropped/overwritten
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, dormantPeerPane];
      host.terminals = [liveAlphaTerm];
      host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      const { view: khRetryView, cx: khRetryCx } = mountView("keep-header");
      for (
        let i = 0;
        i < 40 && (!core.isDaemonConnected() || core.getState().sessions["qa-peer/tb-r"]?.revision !== 5);
        i++
      ) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 10));
      }
      core.armFocusRetain("qa-peer/tb-r", "unload");
      host.runs.length = 0;
      khRetryView.render(khRetryCx);
      assert.equal(
        host.runs.filter((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r").length,
        1,
        "Retry Timer Recovery: initial render fires attempt 1 tab.select"
      );
      assert.ok(khRetryView._cancelFocusRetainTimer, "Retry Timer Recovery: KeepHeader schedules 100ms retry timer");
      await new Promise((r) => setTimeout(r, 130));
      await flushAsync();
      khRetryView.render(khRetryCx);
      assert.equal(
        host.runs.filter((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r").length,
        2,
        "Retry Timer Recovery: attempt 2 tab.select fires after 100ms retry timer"
      );
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      khRetryView.render(khRetryCx);
      assert.equal(host.shared.get("keep.focusRetain"), null, "Retry Timer Recovery: clears focusRetain once focused");
      assert.equal(khRetryView._cancelFocusRetainTimer, null, "Retry Timer Recovery: clears retry timer once focused");
      khRetryView.close?.();

      // 1B-4. Same-Frame CAS Bounce (prevTabHasDormant): single-step jump to alpha while dormant peer pane already present
      curPeerUnloaded = false;
      core.mutateState((d) => {
        d.sessions["qa-peer/tb-r"] = { ...d.sessions["qa-peer/tb-r"], residency: "live" };
      });
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, livePeerPane];
      host.terminals = [liveAlphaTerm, livePeerTerm];
      host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      core.stopDaemonSync({ disconnect: true });
      const { view: khCasView, cx: khCasCx } = mountView("keep-header");
      for (
        let i = 0;
        i < 40 && (!core.isDaemonConnected() || core.getState().sessions["qa-peer/tb-r"]?.revision !== 5);
        i++
      ) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 10));
      }
      khCasView.render(khCasCx);

      // Single frame jump: alpha focused WHILE peer space already shows keep-dormant pane
      host.spaces = [localAlphaUnread, peerSpace];
      host.panes = [liveAlphaPane, dormantPeerPane];
      host.terminals = [liveAlphaTerm];
      host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
      khCasView.render(khCasCx);
      assert.equal(
        host.shared.get("keep.focusTrack")?.prevTabVanished,
        true,
        "Same-Frame CAS Bounce: prevTabVanished detected via prevTabHasDormant"
      );
      host.runs.length = 0;
      host._activeWsPush?.({
        type: "event",
        event: "session.upserted",
        core_id: "peer-1",
        seq: ++curPeerHeadSeq,
        data: {
          machine: "qa-peer",
          session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
        },
      });
      await flushAsync();
      khCasView.render(khCasCx);
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "Same-Frame CAS Bounce: restores qa-peer/tb-r cleanly"
      );
      khCasView.close?.();

      // 1C. Explicit user selectThread cancels focusRetain immediately
      core.armFocusRetain("qa-peer/tb-r", "unload");
      core.selectThread("tb-alpha-unr");
      assert.equal(host.shared.get("keep.focusRetain"), null, "user selectThread cancels active focusRetain");

      // 1D. deleteThread cancels focusRetain immediately
      core.armFocusRetain("qa-peer/tb-r", "unload");
      host.rpcHandler = async () => ({ deleted: true });
      await core.deleteThread("qa-peer/tb-r", true);
      assert.equal(host.shared.get("keep.focusRetain"), null, "deleteThread cancels active focusRetain");
    } finally {
      core.closeProjectHome();
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = savedWsActive;
      host.rpcHandler = savedRpcHandler;
      host.spaces = savedSpaces;
      host.panes = savedPanes;
      host.terminals = savedTerms;
      host.focused = savedFocused;
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      host.shared.set("keep.rpcOutbox", savedOutbox ?? []);
      core.mutateState((d) => {
        delete d.sessions["qa-peer/tb-r"];
        delete d.sessions["tb-alpha-unr"];
      });
    }
  }

  // 1B-4 .. 1B-7: Round 6 cross-tunnel focus retention, alpha.unread preservation, vanish hold, manual switch, snapshot transition
  {
    const savedWsActive = host.wsMockActive;
    const savedRpcHandler = host.rpcHandler;
    const savedSpaces = host.spaces;
    const savedPanes = host.panes;
    const savedTerms = host.terminals;
    const savedFocused = host.focused;
    const savedOutbox = host.shared.get("keep.rpcOutbox");
    const savedLayout = host.layout;

    const makeRemoteSnap = ({ peerUnloaded = false, alphaUnread = true } = {}) => ({
      local_core_id: "local-1",
      machines: {
        "local-1": {
          machine: null,
          projects: {},
          sessions: {
            "tb-alpha-unr": mkSessionView({
              id: "tb-alpha-unr",
              spaceId: "sp-alpha",
              title: "Alpha Unread",
              unread: alphaUnread,
              lastTurn: 1,
              seenTurn: alphaUnread ? 0 : 1,
              residency: "live",
            }),
          },
          settings: {},
        },
        "peer-qa": {
          machine: "qa-peer",
          projects: {},
          sessions: {
            "tb-r": mkSessionView({
              id: "tb-r",
              spaceId: "sp-peer",
              machine: "qa-peer",
              title: "Remote Peer",
              residency: peerUnloaded ? "unloaded" : "live",
              shelf: "active",
              snapshot: { machine: "qa-peer", agent: "claude", title: "Remote Peer" },
            }),
          },
          settings: {},
        },
      },
      peers: [{ core_id: "peer-qa", name: "qa-peer", state: "connected" }],
    });

    const seedDualFocusSpaces = ({ peerDormant = false, peerPresent = true } = {}) => {
      host.spaces = [
        {
          id: "sp-alpha",
          name: "Alpha",
          active: false,
          tabs: [{ id: "tb-alpha-unr", active: false, title: "Alpha Unread" }],
        },
        {
          id: "sp-peer",
          name: "qa-peer",
          machine: "qa-peer",
          active: true,
          tabs: peerPresent ? [{ id: "qa-peer/tb-r", active: true, title: "Remote Peer" }] : [],
        },
      ];
      host.panes = [
        { pane: "p-a", tab: "tb-alpha-unr", terminal: "term-a" },
        ...(peerPresent
          ? [
              peerDormant
                ? { pane: "p-dorm-r", tab: "qa-peer/tb-r", mod: "keep-dormant" }
                : { pane: "p-r", tab: "qa-peer/tb-r", terminal: "term-r" },
            ]
          : []),
      ];
      host.terminals = [
        { address: "term-a", state: "running" },
        ...(peerPresent && !peerDormant ? [{ address: "term-r", state: "running" }] : []),
      ];
    };

    let markSeenCalls1b = [];
    let mockPeerUnloaded1b = false;
    let mockAlphaUnread1b = true;
    const rpcFor1b = async (method, params) => {
      if (method === "state.snapshot") {
        return makeRemoteSnap({ peerUnloaded: mockPeerUnloaded1b, alphaUnread: mockAlphaUnread1b });
      }
      if (method === "session.mark_seen") {
        markSeenCalls1b.push(params);
        if (params?.tab_id === "tb-alpha-unr") {
          mockAlphaUnread1b = false;
          host.pushWsEvent({
            type: "event",
            event: "session.upserted",
            core_id: "local-1",
            data: {
              core_id: "local-1",
              machine: null,
              session: mkSessionView({
                id: "tb-alpha-unr",
                spaceId: "sp-alpha",
                title: "Alpha Unread",
                unread: false,
                lastTurn: 1,
                seenTurn: params.seen_turn || 1,
                residency: "live",
              }),
            },
          });
        }
      }
      return {};
    };

    try {
      // 1B-4: Remote unload focus bounce preserves sibling alpha.unread === true and restores qa-peer/tb-r
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      seedDualFocusSpaces({ peerDormant: false });
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
      host.wsMockActive = true;
      markSeenCalls1b = [];
      mockPeerUnloaded1b = false;
      mockAlphaUnread1b = true;
      host.rpcHandler = rpcFor1b;

      const { view: kh4, cx: cx4 } = mountView("keep-header", { overlay: "self-kh-1b4" });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(core.isDaemonConnected(), true, "1B-4: daemon connected");
      kh4.render(cx4);
      await flushAsync();
      assert.equal(host.shared.get("keep.focusTrack")?.currentTab, "qa-peer/tb-r");
      assert.equal(core.getState().sessions["tb-alpha-unr"]?.unread, true);

      host.runs.length = 0;
      seedDualFocusSpaces({ peerDormant: true });
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      host.pushWsEvent({
        type: "event",
        event: "session.upserted",
        core_id: "peer-qa",
        data: {
          core_id: "peer-qa",
          machine: "qa-peer",
          session: mkSessionView({
            id: "tb-r",
            spaceId: "sp-peer",
            machine: "qa-peer",
            title: "Remote Peer",
            residency: "unloaded",
            shelf: "active",
            snapshot: { machine: "qa-peer", agent: "claude", title: "Remote Peer" },
          }),
        },
      });
      await flushAsync();
      kh4.render(cx4);
      await flushAsync();
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "1B-4: focus restored to qa-peer/tb-r"
      );
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        true,
        "1B-4: alpha.unread stays true across focus bounce"
      );
      kh4.close?.();

      // 1B-5: Cycle 2 race — bounce + session.upserted(unloaded) arrive BEFORE KeepHeader.render()
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      seedDualFocusSpaces({ peerDormant: false });
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
      const { view: kh5, cx: cx5 } = mountView("keep-header", { overlay: "self-kh-1b5" });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(core.isDaemonConnected(), true, "1B-5: daemon connected");
      kh5.render(cx5);
      await flushAsync();

      host.runs.length = 0;
      seedDualFocusSpaces({ peerDormant: true });
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      // Emit session.upserted BEFORE render runs: shouldRetainFocusForTransition must trackObservedFocus first!
      host.pushWsEvent({
        type: "event",
        event: "session.upserted",
        core_id: "peer-qa",
        data: {
          core_id: "peer-qa",
          machine: "qa-peer",
          session: mkSessionView({
            id: "tb-r",
            spaceId: "sp-peer",
            machine: "qa-peer",
            title: "Remote Peer",
            residency: "unloaded",
            shelf: "active",
            snapshot: { machine: "qa-peer", agent: "claude", title: "Remote Peer" },
          }),
        },
      });
      await flushAsync();
      assert.equal(
        host.shared.get("keep.focusRetain")?.tabId,
        "qa-peer/tb-r",
        "1B-5: applySessionUpsertedEvent arms focusRetain even when bounce happened before render"
      );
      kh5.render(cx5);
      await flushAsync();
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "1B-5: Cycle 2 race restores qa-peer/tb-r"
      );
      assert.equal(core.getState().sessions["tb-alpha-unr"]?.unread, true, "1B-5: Cycle 2 race preserves alpha.unread");
      kh5.close?.();

      // 1B-6A: Pre-session.upserted bounce with keep-dormant visible -> auto-arm & preserve alpha.unread
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      seedDualFocusSpaces({ peerDormant: false });
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
      const { view: kh6a, cx: cx6a } = mountView("keep-header", { overlay: "self-kh-1b6a" });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 20));
      kh6a.render(cx6a);
      await flushAsync();

      host.runs.length = 0;
      seedDualFocusSpaces({ peerDormant: true });
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      // NOTE: sessions["qa-peer/tb-r"].residency is STILL live (session.upserted hasn't arrived yet)
      kh6a.render(cx6a);
      await flushAsync();
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "1B-6A: pre-patch keep-dormant bounce auto-arms and restores focus"
      );
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        true,
        "1B-6A: pre-patch bounce protects alpha.unread"
      );
      kh6a.close?.();

      // 1B-6B: Temporary vanish hold + 100ms retry timer preserved across identical syncSig + notify() fires
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      seedDualFocusSpaces({ peerDormant: false });
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
      const vanishTimers = [];
      let notifyCount6b = 0;
      const cx6b = Object.assign(makeCx(), {
        notify() {
          notifyCount6b++;
        },
        timer: {
          after(ms, fn) {
            vanishTimers.push({ ms, fn });
          },
        },
      });
      const kh6b = new modClasses["keep-header"]();
      host.props = { overlay: "self-kh-1b6b" };
      kh6b.init?.(host.props, cx6b);
      await flushAsync();
      await new Promise((r) => setTimeout(r, 20));
      kh6b.render(cx6b);
      await flushAsync();

      host.runs.length = 0;
      vanishTimers.length = 0;
      seedDualFocusSpaces({ peerPresent: false }); // briefly absent from spaces before keep-dormant appears
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      kh6b.render(cx6b);
      await flushAsync();
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        true,
        "1B-6B: vanish hold suppresses markTabSeen on alpha"
      );
      assert.equal(kh6b._focusHoldActive, true, "1B-6B: _focusHoldActive set during vanish hold");
      assert.ok(
        kh6b._cancelFocusRetainTimer && vanishTimers.length === 1 && vanishTimers[0].ms === 100,
        "1B-6B: 100ms retry timer scheduled"
      );
      // Second render with identical syncSig must NOT cancel the hold timer
      kh6b.render(cx6b);
      await flushAsync();
      assert.ok(
        kh6b._cancelFocusRetainTimer,
        "1B-6B: identical syncSig preserves _cancelFocusRetainTimer while _focusHoldActive"
      );
      const prevNotify6b = notifyCount6b;
      vanishTimers.pop().fn();
      assert.equal(kh6b._cancelFocusRetainTimer, null, "1B-6B: firing 100ms timer clears handle");
      assert.equal(kh6b._lastSyncSig, "", "1B-6B: firing 100ms timer clears _lastSyncSig for re-check");
      assert.ok(notifyCount6b > prevNotify6b, "1B-6B: firing 100ms timer invokes notify()");
      kh6b.close?.();

      // 1B-6C: Manual switch away from dormant tab -> 0 snap-back, alpha.unread clears
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      markSeenCalls1b = [];
      mockPeerUnloaded1b = true;
      mockAlphaUnread1b = true;
      host.rpcHandler = rpcFor1b;
      seedDualFocusSpaces({ peerDormant: true });
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-dorm-r" };
      const { view: kh6c, cx: cx6c } = mountView("keep-header", { overlay: "self-kh-1b6c" });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      kh6c.render(cx6c);
      await flushAsync();

      // Part 1: Sidebar click immediately after tab became dormant (tests USER_SELECT_GRACE_MS)
      host.runs.length = 0;
      core.selectThread("tb-alpha-unr");
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      kh6c.render(cx6c);
      await flushAsync();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        false,
        "1B-6C Part 1: manual selectThread never snaps back to dormant peer"
      );
      assert.ok(
        markSeenCalls1b.some((c) => c.tab_id === "tb-alpha-unr"),
        "1B-6C Part 1: manual switch sent mark_seen RPC"
      );
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        false,
        "1B-6C Part 1: manual switch clears alpha.unread"
      );

      // Part 2: Native pane switch without lastUserSelect once already settled on dormant tab
      mockAlphaUnread1b = true;
      markSeenCalls1b = [];
      core.mutateState((d) => {
        if (d.sessions["tb-alpha-unr"]) {
          d.sessions["tb-alpha-unr"].unread = true;
          d.sessions["tb-alpha-unr"].seenTurn = 0;
        }
      });
      host.shared.set("keep.lastUserSelect", null);
      host.shared.set("keep.focusRetain", null);
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-dorm-r" };
      kh6c.render(cx6c);
      await flushAsync();
      // Age currentTabDormantSince past FOCUS_VANISH_HOLD_MS
      const trk = host.shared.get("keep.focusTrack");
      host.shared.set("keep.focusTrack", { ...trk, currentTabDormantSince: 0 });
      host.runs.length = 0;
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      kh6c.render(cx6c);
      await flushAsync();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        false,
        "1B-6C Part 2: native switch from dormant tab does not snap back"
      );
      assert.ok(
        markSeenCalls1b.some((c) => c.tab_id === "tb-alpha-unr"),
        "1B-6C Part 2: native switch sent mark_seen RPC"
      );
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        false,
        "1B-6C Part 2: native switch clears alpha.unread"
      );
      kh6c.close?.();

      // 1B-7: state.snapshot transition unloaded false -> true retains focus & protects alpha.unread
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      markSeenCalls1b = [];
      mockPeerUnloaded1b = false;
      mockAlphaUnread1b = true;
      host.rpcHandler = rpcFor1b;
      seedDualFocusSpaces({ peerDormant: false });
      host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
      const { view: kh7, cx: cx7 } = mountView("keep-header", { overlay: "self-kh-1b7" });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      kh7.render(cx7);
      await flushAsync();

      host.runs.length = 0;
      seedDualFocusSpaces({ peerDormant: true });
      host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
      host.pushWsEvent({
        type: "event",
        event: "state.snapshot",
        core_id: "peer-qa",
        data: {
          core_id: "peer-qa",
          snapshot: makeRemoteSnap({ peerUnloaded: true, alphaUnread: true }).machines["peer-qa"],
        },
      });
      await flushAsync();
      assert.equal(
        host.shared.get("keep.focusRetain")?.tabId,
        "qa-peer/tb-r",
        "1B-7: applySingleMachineSnapshot arms focusRetain on state.snapshot unload"
      );
      kh7.render(cx7);
      await flushAsync();
      assert.ok(
        host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
        "1B-7: state.snapshot unload restores focus to qa-peer/tb-r"
      );
      assert.equal(
        core.getState().sessions["tb-alpha-unr"]?.unread,
        true,
        "1B-7: state.snapshot unload preserves alpha.unread"
      );
      assert.equal(markSeenCalls1b.length, 0, "1B-7: zero mark_seen RPCs on snapshot unload bounce");
      kh7.close?.();

      console.log(
        "PASS 1B-4..1B-7: alpha.unread protection, Cycle 2 race, pre-patch/vanish hold, manual switch, state.snapshot unload focus retention"
      );
    } finally {
      core.closeProjectHome();
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = savedWsActive;
      host.rpcHandler = savedRpcHandler;
      host.spaces = savedSpaces;
      host.panes = savedPanes;
      host.terminals = savedTerms;
      host.focused = savedFocused;
      host.layout = savedLayout;
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      host.shared.set("keep.rpcOutbox", savedOutbox ?? []);
      core.mutateState((d) => {
        delete d.sessions["qa-peer/tb-r"];
        delete d.sessions["tb-alpha-unr"];
      });
    }
  }

  // 1E: Lifecycle RPC delegation to keep-header + rawDomainState shouldResume + error rollback + stranded transient recovery
  {
    const savedWsActive = host.wsMockActive;
    const savedRpcHandler = host.rpcHandler;
    const savedSpaces = host.spaces;
    const savedPanes = host.panes;
    const savedTerms = host.terminals;
    const savedFocused = host.focused;
    const savedLayout = host.layout;
    const savedOutbox = host.shared.get("keep.rpcOutbox");

    const seed1eSessions = () => ({
      "tb-1e-dorm": mkSessionView({
        id: "tb-1e-dorm",
        spaceId: "sp-1e",
        title: "Dormant",
        shelf: "active",
        residency: "unloaded",
        snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Dormant" },
      }),
      "tb-1e-stl": mkSessionView({
        id: "tb-1e-stl",
        spaceId: "sp-1e",
        title: "Settled Unloaded",
        shelf: "settled",
        residency: "unloaded",
        snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Settled Unloaded" },
      }),
      "tb-1e-live": mkSessionView({
        id: "tb-1e-live",
        spaceId: "sp-1e",
        title: "Live Idle",
        shelf: "active",
        residency: "live",
      }),
      "tb-1e-del": mkSessionView({
        id: "tb-1e-del",
        spaceId: "sp-1e",
        title: "To Delete",
        shelf: "active",
        residency: "unloaded",
      }),
      "tb-1e-err": mkSessionView({
        id: "tb-1e-err",
        spaceId: "sp-1e",
        title: "Error Rollback",
        shelf: "settled",
        residency: "unloaded",
        snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Error Rollback" },
      }),
    });

    const reset1eWorkspace = () => {
      host.spaces = [
        {
          id: "sp-1e",
          name: "Alpha",
          active: true,
          folder: "/tmp/alpha",
          tabs: [
            { id: "tb-1e-dorm", active: true, title: "Dormant" },
            { id: "tb-1e-stl", active: false, title: "Settled Unloaded" },
            { id: "tb-1e-live", active: false, title: "Live Idle" },
            { id: "tb-1e-del", active: false, title: "To Delete" },
            { id: "tb-1e-err", active: false, title: "Error Rollback" },
          ],
        },
      ];
      host.panes = [
        { pane: "p-1e-dorm", tab: "tb-1e-dorm", mod: "keep-dormant" },
        { pane: "p-1e-stl", tab: "tb-1e-stl", mod: "keep-dormant" },
        { pane: "p-1e-live", tab: "tb-1e-live", terminal: "term-1e-live" },
        { pane: "p-1e-del", tab: "tb-1e-del", mod: "keep-dormant" },
        { pane: "p-1e-err", tab: "tb-1e-err", mod: "keep-dormant" },
      ];
      host.terminals = [{ address: "term-1e-live", state: "idle" }];
      host.focused = { space: "sp-1e", tab: "tb-1e-dorm", pane: "p-1e-dorm" };
      resetLayout();
      host.layout.children = [{ id: "header", hidden: false }, ...(host.layout.children || [])];
    };

    try {
      // 1E-a: Non-owner transient calls queue to keep.rpcActions with zero direct RPC calls
      core.stopDaemonSync({ disconnect: true });
      await core.releaseTransientRpcClient().catch(() => {});
      reset1eWorkspace();
      host.wsMockActive = true;
      const directRpcs = [];
      host.rpcHandler = async (method, params) => {
        directRpcs.push({ method, params });
        return {};
      };
      core.mutateState((d) => {
        d.sessions = { ...d.sessions, ...seed1eSessions() };
        d.settings = { ...core.getSettings(), autoResumeOnUnsettle: true };
      });
      host.shared.set("keep.daemonStatus", { status: "connected" });
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      host.shared.set("keep.rpcActions", []);
      host.shared.set("keep.rpcOutbox", []);
      host.runs.length = 0;

      const r1 = await core.resumeThread("tb-1e-dorm", null, { unsettle: true });
      const u1 = core.unsettleThread("tb-1e-stl");
      const un1 = await core.unloadThread("tb-1e-live", true);
      const del1 = await core.deleteThread("tb-1e-del", true);
      assert.equal(r1, true);
      assert.equal(u1, true);
      assert.equal(un1, true);
      assert.equal(del1, true);
      assert.equal(
        directRpcs.length,
        0,
        "1E-a: transient caller executes ZERO direct daemon RPCs when keep-header owns daemon sync"
      );
      assert.ok(
        host.runs.filter((r) => r.cmd === "keep-header.flush_actions").length >= 4,
        "1E-a: wakes keep-header.flush_actions"
      );
      assert.equal(
        core.getState().sessions["tb-1e-stl"]?.residency,
        "unloaded",
        "1E-a: in-flight resume does not flip residency"
      );
      assert.ok(core.getState().sessions["tb-1e-stl"]?.resuming, "1E-a: queued compound resume is in flight");
      assert.equal(
        host.shared.get("keep.state")?.sessions["tb-1e-stl"]?.residency,
        "unloaded",
        "1E-a: rawDomainState retains residency=unloaded"
      );

      const queuedActions = [...(host.shared.get("keep.rpcActions") || [])];
      assert.equal(queuedActions.length, 4, "1E-a: all 4 lifecycle actions queued in keep.rpcActions");
      assert.equal(
        "_delegatedFromUi" in (queuedActions.find((a) => a.kind === "resume")?.opts || {}),
        false,
        "1E-a: queued resume opts exclude _delegatedFromUi"
      );

      // 1E-b: Owner KeepHeader flushes delegated actions, strips _delegatedFromUi, honors rawDomainState, and rolls back errors
      const ownerRpcs = [];
      let rejectSettle;
      let holdUnload = false;
      let finishUnload;
      let failUnload;
      host.rpcHandler = async (method, params) => {
        ownerRpcs.push({ method, params });
        if (method === "state.snapshot") {
          return {
            local_core_id: "local-1",
            machines: {
              "local-1": {
                machine: null,
                projects: {},
                sessions: seed1eSessions(),
                settings: { autoResumeOnUnsettle: true },
              },
            },
            peers: [],
          };
        }
        if (method === "session.resume") {
          return { resumed: true, session: { ...seed1eSessions()["tb-1e-dorm"], residency: "live" } };
        }
        if (method === "session.settle") {
          if (params?.tab_id === "tb-1e-err") {
            return new Promise((_, reject) => {
              rejectSettle = reject;
            });
          }
          if (params?.tab_id === "tb-1e-stl") {
            return {
              ok: true,
              resumed: true,
              session: { ...seed1eSessions()["tb-1e-stl"], shelf: "active", residency: "live" },
            };
          }
          return {};
        }
        if (method === "session.unload") {
          if (holdUnload)
            return new Promise((resolve, reject) => {
              finishUnload = resolve;
              failUnload = reject;
            });
          return { unloaded: true, session: { ...seed1eSessions()["tb-1e-live"], residency: "unloaded" } };
        }
        if (method === "session.delete") {
          return { ok: true, deleted: true };
        }
        return {};
      };

      const { view: kh1e, cx: cx1e } = mountView("keep-header", { overlay: "self-kh-1e" });
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      // Restore delegated queue + optimistic states as written by transient context, then flush via KeepHeader.render()
      assert.equal(
        Boolean(core.getState().sessions["tb-1e-live"]?.unloading),
        false,
        "owner restart clears queued unload"
      );
      assert.equal(core.getState().ui.toast?.message, core.t("toast.notSent"));
      host.shared.set("keep.rpcActions", queuedActions);
      kh1e.render(cx1e);
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));

      const resumeCall = ownerRpcs.find((c) => c.method === "session.resume");
      assert.ok(resumeCall, "1E-b: KeepHeader executed delegated session.resume");
      assert.equal(
        "_delegatedFromUi" in (resumeCall.params || {}),
        false,
        "1E-b: _delegatedFromUi stripped from wire session.resume params"
      );
      assert.equal(resumeCall.params?.unsettle, true, "1E-b: real opts preserved");
      const stlCall = ownerRpcs.find((c) => c.method === "session.settle" && c.params?.tab_id === "tb-1e-stl");
      assert.ok(
        stlCall && stlCall.params?.resume_if_unloaded === true,
        "1E-b: KeepHeader read rawDomainState so compound unsettle kept resume_if_unloaded=true"
      );
      assert.ok(
        ownerRpcs.some((c) => c.method === "session.unload" && c.params?.tab_id === "tb-1e-live"),
        "1E-b: KeepHeader executed delegated session.unload"
      );
      assert.ok(
        ownerRpcs.some((c) => c.method === "session.delete" && c.params?.tab_id === "tb-1e-del"),
        "1E-b: KeepHeader executed delegated session.delete"
      );
      assert.equal(host.shared.get("keep.rpcActions").length, 0, "1E-b: queue drained");

      // Command wakeup path (keep-header.flush_actions) + RPC failure rollback
      const snapshotsBeforeFailure = ownerRpcs.filter((rpc) => rpc.method === "state.snapshot").length;
      host.shared.set("keep.rpcActions", [
        {
          kind: "compound_shelf",
          action: "unsettle",
          dedupeKey: "shelf:unsettle:tb-1e-err",
          tabId: "tb-1e-err",
          createdAt: Date.now(),
          id: "act-err",
        },
      ]);
      const settling = core.flushDaemonRpcActions(cx1e);
      await flushAsync();
      assert.equal(core.getState().sessions["tb-1e-err"].shelf, "active", "pending unsettle is optimistic");
      assert.equal(
        host.shared.get("keep.state").sessions["tb-1e-err"].shelf,
        "settled",
        "pending unsettle leaves raw state alone"
      );
      rejectSettle(Object.assign(new Error("Busy"), { code: "thread_busy" }));
      await settling;
      await flushAsync();
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(ownerRpcs.filter((rpc) => rpc.method === "state.snapshot").length > snapshotsBeforeFailure);
      assert.equal(
        core.getState().sessions["tb-1e-err"].shelf,
        "settled",
        "rejected unsettle rolls back the projection"
      );
      assert.equal(
        Boolean(core.getState().ui?.resumingByTab?.["tb-1e-err"]),
        false,
        "1E-b: error clears resumingByTab"
      );
      assert.equal(
        host.shared.get("keep.state")?.sessions?.["tb-1e-err"]?.shelf,
        "settled",
        "1E-b: owner error triggers syncSnapshotFromDaemon rolling back shelf:settled"
      );

      core.mutateState((d) => {
        d.sessions["tb-1e-live"] = seed1eSessions()["tb-1e-live"];
      });
      const unloadCalls = () => ownerRpcs.filter((rpc) => rpc.method === "session.unload").length;
      const unloadCount = unloadCalls();
      const queuedUnload = queuedActions.find((entry) => entry.kind === "unload");
      host.shared.set("keep.rpcActions", [{ ...queuedUnload, createdAt: Date.now() - 15001 }]);
      assert.equal(core.getState().sessions["tb-1e-live"].unloading, true);
      await core.flushDaemonRpcActions(cx1e);
      assert.equal(Boolean(core.getState().sessions["tb-1e-live"].unloading), false, "expired action clears marker");
      assert.equal(core.getState().ui.toast?.message, core.t("toast.notSent"));
      assert.equal(unloadCalls(), unloadCount, "expired action is never sent");

      const openMemMenu = () => mountView("keep-context-menu", { tabId: "tb-1e-live" });
      const memRow = (tree) => {
        const grid = findById(tree, "cm-grid-mem").node;
        if (grid) return grid;
        let row;
        walkTree(tree, (node) => {
          if (node._meta?.id?.startsWith("cm-mem-")) row = node;
        });
        return row;
      };
      const firstMenu = openMemMenu();
      const firstTree = firstMenu.view.render(firstMenu.cx);
      holdUnload = true;
      clickElement(firstTree, memRow(firstTree)._meta.id);
      await flushAsync();
      assert.equal(unloadCalls(), unloadCount + 1, "one click sends one request after expiry");

      const pendingMenu = openMemMenu();
      const pendingTree = pendingMenu.view.render(pendingMenu.cx);
      const pendingRow = memRow(pendingTree);
      assert.ok(collectText(pendingRow).includes(core.t("ctx.memUnloading")));
      const closes = host.closedOverlays.length;
      clickElement(pendingTree, pendingRow._meta.id);
      await flushAsync();
      assert.equal(unloadCalls(), unloadCount + 1, "in-flight menu does not send another request");
      assert.equal(host.closedOverlays.length, closes, "disabled menu item stays open");
      finishUnload({ unloaded: false });
      await flushAsync();

      holdUnload = false;
      const retryTree = pendingMenu.view.render(pendingMenu.cx);
      clickElement(retryTree, memRow(retryTree)._meta.id);
      await flushAsync();
      assert.equal(unloadCalls(), unloadCount + 2, "one click after rejection sends exactly one request");
      assert.equal(core.getState().sessions["tb-1e-live"].residency, "unloaded");

      core.clearToast();
      core.mutateState((d) => {
        d.sessions["tb-1e-live"] = seed1eSessions()["tb-1e-live"];
      });
      holdUnload = true;
      const lostReply = core.unloadThread("tb-1e-live");
      await flushAsync();
      failUnload(Object.assign(new Error("Remote peer request timed out"), { code: "timeout" }));
      await lostReply;
      const checkingTree = pendingMenu.view.render(pendingMenu.cx);
      const checkingRow = memRow(checkingTree);
      assert.ok(collectText(checkingRow).includes(core.t("toast.checkingResult")));
      assert.equal(core.getState().ui.toast, null);
      clickElement(checkingTree, checkingRow._meta.id);
      assert.equal(unloadCalls(), unloadCount + 3, "checking the result keeps the action disabled");
      host.pushWsEvent({
        type: "event",
        event: "state.snapshot",
        core_id: "local-1",
        data: {
          snapshot: { sessions: { "tb-1e-live": { ...seed1eSessions()["tb-1e-live"], residency: "unloaded" } } },
        },
      });
      await flushAsync();
      assert.equal(Boolean(core.getState().sessions["tb-1e-live"].unloading), false);
      assert.equal(core.getState().ui.toast, null, "matching unload snapshot clears checking without an error");
      assert.equal(unloadCalls(), unloadCount + 3);
      firstMenu.view.close();
      pendingMenu.view.close();
      kh1e.close?.();

      console.log(
        "PASS 1E-ab: lifecycle RPC delegation to keep-header, rawDomainState projection check, error rollback"
      );
    } finally {
      core.closeProjectHome();
      core.stopDaemonSync({ disconnect: true });
      await core.releaseTransientRpcClient().catch(() => {});
      host.wsMockActive = savedWsActive;
      host.rpcHandler = savedRpcHandler;
      host.spaces = savedSpaces;
      host.panes = savedPanes;
      host.terminals = savedTerms;
      host.focused = savedFocused;
      host.layout = savedLayout;
      host.shared.set("keep.focusRetain", null);
      host.shared.set("keep.focusTrack", null);
      host.shared.set("keep.lastUserSelect", null);
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      host.shared.set("keep.rpcActions", []);
      host.shared.set("keep.rpcOutbox", savedOutbox ?? []);
      core.mutateState((d) => {
        delete d.sessions["tb-1e-dorm"];
        delete d.sessions["tb-1e-stl"];
        delete d.sessions["tb-1e-live"];
        delete d.sessions["tb-1e-del"];
        delete d.sessions["tb-1e-err"];
      });
    }
  }
}

// --- (17) Header hug-text shrink + Settings scroll stability & animated reveals ---
{
  seedWorkspace();
  core.updateSettings({ ...core.DEFAULT_SETTINGS });

  // Header: hdr-thread-title-btn hugs short title (flex_initial + flex: false wrap) and hdr-project-crumb keeps flex_none
  const { view: hdrWView, cx: hdrWCx } = mountView("keep-header");
  const hdrWTree = hdrWView.render(hdrWCx);
  const titleBtn = findById(hdrWTree, "hdr-thread-title-btn").node;
  assert.ok(titleBtn, "hdr-thread-title-btn exists");
  assert.equal(
    "flex_initial" in titleBtn._meta.props,
    true,
    "hdr-thread-title-btn uses flex_initial so short title hugs text"
  );
  assert.equal("flex_1" in titleBtn._meta.props, false, "hdr-thread-title-btn must NOT use flex_1");
  const titleWrap = titleBtn._meta.children[0];
  assert.ok(
    titleWrap && !("flex_1" in titleWrap._meta.props),
    "hdr-thread-title-btn inner text wrap must NOT use flex_1"
  );
  const projCrumb = findById(hdrWTree, "hdr-project-crumb").node;
  assert.ok(
    projCrumb && "flex_none" in projCrumb._meta.props,
    "hdr-project-crumb uses flex_none in md so long titles never collapse it"
  );
  const projTextWrap = projCrumb._meta.children.find((ch) => ch?._meta?.props?.max_w != null);
  assert.ok(
    projTextWrap && !("flex_1" in projTextWrap._meta.props),
    "hdr-project-crumb inner text wrap sets flex:false"
  );
  const projCrumbJson = JSON.stringify(projCrumb);
  assert.equal(
    projCrumbJson.includes("harness-") ||
      projCrumbJson.includes("omo-native.svg") ||
      projCrumbJson.includes("terminal.svg"),
    false,
    "hdr-project-crumb must NOT render harness/agent icon inside project breadcrumb"
  );
  assert.ok(findById(hdrWTree, "hdr-thread-agent").node, "hdr-thread-agent renders after '/' in md width");
  assert.ok(collectText(hdrWTree).includes("feat/ui"), "Branch pill renders in md width");

  // Narrow sm width (< 680): hdr-project-crumb becomes flex_initial, hdr-thread-agent stays visible, branch pill is omitted
  const hdrRootNode = findById(hdrWTree, "keep-header-root").node;
  hdrRootNode._meta.handlers.size_change({ width: 600, height: 42 }, hdrWCx);
  assert.equal(hdrWView.headerBucket, "sm", "width=600 switches headerBucket='sm'");
  const hdrSmTree = hdrWView.render(hdrWCx);
  const projCrumbSm = findById(hdrSmTree, "hdr-project-crumb").node;
  assert.equal("flex_initial" in projCrumbSm._meta.props, true, "hdr-project-crumb uses flex_initial in sm width");
  assert.equal("flex_none" in projCrumbSm._meta.props, false, "hdr-project-crumb omits flex_none in sm width");
  assert.ok(findById(hdrSmTree, "hdr-thread-agent").node, "hdr-thread-agent remains visible in sm width");
  assert.equal(
    collectText(hdrSmTree).includes("feat/ui"),
    false,
    "Branch pill is omitted in sm width to preserve thread title"
  );
  // Narrow xs width (< 540): hdr-thread-agent hides to protect thread title from collapsing
  hdrRootNode._meta.handlers.size_change({ width: 480, height: 42 }, hdrWCx);
  assert.equal(hdrWView.headerBucket, "xs", "width=480 switches headerBucket='xs'");
  const hdrXsTree = hdrWView.render(hdrWCx);
  assert.equal(Boolean(findById(hdrXsTree, "hdr-thread-agent").node), false, "hdr-thread-agent hides in xs width");
  hdrRootNode._meta.handlers.size_change({ width: 800, height: 42 }, hdrWCx);
  hdrWView.startRename?.(host.focused?.tabId, hdrWCx);
  const hdrRenameTree = hdrWView.render(hdrWCx);
  assert.ok(
    findById(hdrRenameTree, "hdr-thread-agent").node,
    "hdr-thread-agent stays anchored before rename input during inline rename"
  );
  hdrWView.cancelRename?.(hdrWCx);
  hdrWView.close?.();
  host.shared.set("keep.headerOwnerAlive", { at: Date.now() });

  // Settings: stable ScrollHandle & IDs across mutations + animatedReveal transitions + per-row reset slot opacity
  const { view: stAView, cx: stACx } = mountView("keep-settings", { tab: "display" });
  try {
    await flushAsync();
    const genTree1 = stAView.render(stACx);
    assert.ok(
      collectIds(genTree1).includes("set-nav-display") && collectIds(genTree1).includes("set-nav-system"),
      "Bento settings top bar renders tabs"
    );

    const genScrollNode1 = findById(genTree1, "set-body-scroll-display").node;
    const genHandle = stAView.tabScrolls.display;
    assert.ok(
      genScrollNode1 && genScrollNode1._meta.props.track_scroll === genHandle,
      "set-body-scroll-display attaches dedicated ScrollHandle"
    );
    assert.equal("overflow_y_scrollbar" in genScrollNode1._meta.props, true);

    const resetSlotOff = findById(genTree1, "set-ux-attn-reset-slot").node;
    assert.equal(resetSlotOff?._meta?.props?.opacity, 0, "Unmodified row reset-slot renders opacity 0");
    assert.equal(
      resetSlotOff?._meta?.props?.transitions?.some((tr) => tr[0] === "opacity"),
      true,
      "Row reset-slot carries opacity transition"
    );
    assert.equal(
      collectIds(genTree1).includes("set-ux-attn-reset"),
      false,
      "Unmodified row mounts no clickable *-reset id"
    );

    clickElement(genTree1, "set-ux-attn");
    clickElement(genTree1, "set-cunpin");
    const genTree2 = stAView.render(stACx);
    assert.equal(
      findById(genTree2, "set-body-scroll-display").node?._meta?.props?.track_scroll,
      genHandle,
      "Toggling Display settings keeps same set-body-scroll-display ScrollHandle (no jump)"
    );
    const resetSlotOn = findById(genTree2, "set-ux-attn-reset-slot").node;
    assert.equal(resetSlotOn?._meta?.props?.opacity, 1, "Modified row reset-slot animates to opacity 1");
    assert.equal(
      collectIds(genTree2).includes("set-ux-attn-reset"),
      true,
      "Modified row renders clickable set-ux-attn-reset"
    );

    // Storage tab: per-tab ScrollHandle, wc.mode custom<->off animation, per-project custom<->inherit animation
    clickElement(genTree2, "set-nav-storage");
    const stTree1 = stAView.render(stACx);
    const stHandle = stAView.tabScrolls.storage;
    assert.ok(stHandle && stHandle !== genHandle, "Storage tab uses its own dedicated ScrollHandle");
    assert.equal(findById(stTree1, "set-body-scroll-storage").node?._meta?.props?.track_scroll, stHandle);

    const wcInner = findById(stTree1, "set-wc-custom-reveal-inner").node;
    wcInner._meta.handlers.size_change({ width: 560, height: 340 }, stACx);
    const stTree2 = stAView.render(stACx);
    const wcOpen = findById(stTree2, "set-wc-custom-reveal").node;
    assert.equal(wcOpen?._meta?.props?.h, 340);
    assert.equal(wcOpen?._meta?.props?.opacity, 1);

    // Measure & toggle first per-project cleanup override while open->inherit->custom
    const pcRevId = collectIds(stTree2).find((id) => id.startsWith("set-pc-reveal-") && !id.endsWith("-inner"));
    assert.ok(pcRevId, "Storage tab mounts per-project animatedReveal");
    findById(stTree2, `${pcRevId}-inner`).node._meta.handlers.size_change({ width: 560, height: 270 }, stACx);
    const stTree3 = stAView.render(stACx);
    assert.equal(
      findById(stTree3, pcRevId).node?._meta?.props?.h,
      0,
      "Inherited project override starts collapsed (h=0)"
    );
    clickElement(stTree3, "pcmode-0-custom");
    const stTree4 = stAView.render(stACx);
    assert.equal(
      findById(stTree4, pcRevId).node?._meta?.props?.h,
      270,
      "Switching project override to custom reveals to measured height"
    );
    assert.equal(findById(stTree4, pcRevId).node?._meta?.props?.opacity, 1);
    assert.equal(
      findById(stTree4, "set-body-scroll-storage").node?._meta?.props?.track_scroll,
      stHandle,
      "Toggling project override keeps Storage ScrollHandle"
    );

    clickElement(stTree4, "wcmode-off");
    const stTree5 = stAView.render(stACx);
    const wcClosed = findById(stTree5, "set-wc-custom-reveal").node;
    assert.equal(wcClosed?._meta?.props?.h, 0, "Switching wc.mode to off collapses set-wc-custom-reveal to h=0");
    assert.equal(wcClosed?._meta?.props?.opacity, 0);
    assert.equal(
      findById(stTree5, "set-body-scroll-storage").node?._meta?.props?.track_scroll,
      stHandle,
      "Toggling wc.mode keeps Storage ScrollHandle"
    );

    // Automation tab: set-snz-quick-reveal animation
    clickElement(stTree5, "set-nav-automation");
    const thTree1 = stAView.render(stACx);
    assert.equal(
      findById(thTree1, "set-body-scroll-automation").node?._meta?.props?.track_scroll,
      stAView.tabScrolls.automation
    );
    const snzQuickInner = findById(thTree1, "set-snz-quick-reveal-inner").node;
    snzQuickInner._meta.handlers.size_change({ width: 560, height: 44 }, stACx);
    const snzQuick = findById(stAView.render(stACx), "set-snz-quick-reveal").node;
    assert.equal(snzQuick?._meta?.props?.h, 44);
    assert.equal(snzQuick?._meta?.props?.opacity, 1);

    console.log("PASS (17): keep-header title shrink & keep-settings ScrollHandle + animatedReveal transitions");
  } finally {
    stAView.close?.();
    core.updateSettings({ ...core.DEFAULT_SETTINGS });
  }
}

// ---------------------------------------------------------------------------
// 4. Close ALL Mounted Views & Assert ZERO Leaked Handles
// ---------------------------------------------------------------------------
for (const { view, props: p } of activeViews) {
  host.props = p;
  view.close?.();
}

// 1E-c: After all Section 3 views close (timer pool empty), test stranded transient ViewScope close + remount recovery
{
  const savedWsActive = host.wsMockActive;
  const savedRpcHandler = host.rpcHandler;
  const savedSpaces = host.spaces;
  const savedPanes = host.panes;
  const savedTerms = host.terminals;
  const savedFocused = host.focused;
  try {
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient().catch(() => {});
    host.spaces = [
      {
        id: "sp-1e",
        name: "Alpha",
        active: true,
        folder: "/tmp/alpha",
        tabs: [{ id: "tb-1e-dorm", active: true, title: "Dormant" }],
      },
    ];
    host.panes = [{ pane: "p-1e-dorm", tab: "tb-1e-dorm", mod: "keep-dormant" }];
    host.terminals = [];
    host.focused = { space: "sp-1e", tab: "tb-1e-dorm", pane: "p-1e-dorm" };
    core.mutateState((d) => {
      d.sessions["tb-1e-dorm"] = mkSessionView({
        id: "tb-1e-dorm",
        spaceId: "sp-1e",
        title: "Dormant",
        shelf: "active",
        residency: "unloaded",
        snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Dormant" },
      });
    });
    host.shared.set("keep.headerOwnerAlive", null);
    host.shared.set("keep.daemonStatus", { status: "connected" });
    core.mutateUi((u) => {
      if (u.resumingByTab) delete u.resumingByTab["tb-1e-dorm"];
    });
    host.wsMockActive = true;
    let resolveStalledResume;
    let stalledMode = true;
    let failResume = false;
    let snapshotAvailable = false;
    let snapshotAttempts = 0;
    let resumeCalls = 0;
    host.rpcHandler = (method, params) => {
      if (method === "state.snapshot") {
        snapshotAttempts++;
        if (!snapshotAvailable) throw Object.assign(new Error("Snapshot unavailable"), { code: "target_offline" });
        const snapshot = {
          core_id: "local-1",
          machine: null,
          sessions: { "tb-1e-dorm": mkSessionView({ id: "tb-1e-dorm", spaceId: "sp-1e", residency: "live" }) },
        };
        return params.machine === "local"
          ? { local_core_id: "local-1", snapshot }
          : { local_core_id: "local-1", machines: { "local-1": snapshot } };
      }
      if (method === "session.resume") {
        resumeCalls++;
        if (failResume) throw Object.assign(new Error("Reply lost"), { code: "timeout" });
        const dormSession = mkSessionView({
          id: "tb-1e-dorm",
          spaceId: "sp-1e",
          title: "Dormant",
          shelf: "active",
          residency: "live",
          snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Dormant" },
        });
        if (stalledMode) {
          return new Promise((res) => {
            resolveStalledResume = () => res({ resumed: true, session: dormSession });
          });
        }
        return Promise.resolve({ resumed: true, session: dormSession });
      }
      return Promise.resolve({});
    };
    const transientCx1 = makeCx();
    const scope1 = uiMod.createViewScope({ _closed: false }, transientCx1);
    const pendingP = core.resumeThread("tb-1e-dorm", null, null);
    await flushAsync();
    assert.equal(
      await core.resumeThread("tb-1e-dorm", null, null),
      false,
      "1E-c: duplicate resume blocked while in-flight"
    );
    scope1.close();
    stalledMode = false;
    const transientCx2 = makeCx();
    const scope2 = uiMod.createViewScope({ _closed: false }, transientCx2);
    assert.equal(
      await core.resumeThread("tb-1e-dorm", null, null),
      false,
      "1E-c: handed-off resume stays in flight across a transient remount"
    );
    resolveStalledResume?.();
    assert.equal(await pendingP, false, "the old socket was closed before its reply could arrive");
    await flushAsync();
    assert.equal(core.getState().sessions["tb-1e-dorm"].checkingResult, true);
    assert.equal(resumeCalls, 1, "remount sends no replacement frame");
    const beforeRemountRead = snapshotAttempts;
    snapshotAvailable = true;
    scope2.close();
    const scope3 = uiMod.createViewScope({ _closed: false }, makeCx());
    await flushAsync();
    assert.equal(snapshotAttempts, beforeRemountRead + 1, "headerless remount performs one read");
    assert.equal(
      Boolean(core.getState().sessions["tb-1e-dorm"].resuming),
      false,
      "matching snapshot releases the action"
    );
    assert.equal(resumeCalls, 1, "headerless remount sends only the read-only recheck");
    host.shared.set("keep.daemonStatus", { status: "connected" });
    core.mutateState((d) => {
      d.sessions["tb-1e-dorm"].residency = "unloaded";
    });
    assert.equal(await core.resumeThread("tb-1e-dorm"), true, "a new explicit resume works after reconciliation");

    core.clearToast();
    core.mutateState((d) => {
      d.sessions["tb-1e-dorm"].residency = "unloaded";
    });
    snapshotAvailable = false;
    failResume = true;
    const beforeFailure = resumeCalls;
    const beforeSnapshotAttempts = snapshotAttempts;
    assert.equal(await core.resumeThread("tb-1e-dorm"), false);
    await flushAsync();
    assert.equal(snapshotAttempts, beforeSnapshotAttempts + 1, "transient reconcile attempted to read a snapshot");
    assert.equal(core.getState().sessions["tb-1e-dorm"].checkingResult, true, "failed read preserves the marker");
    assert.equal(core.getState().ui.toast, null, "failed read is not a result disagreement");
    assert.equal(await core.resumeThread("tb-1e-dorm"), false, "pending transient result cannot be resent");
    assert.equal(resumeCalls, beforeFailure + 1);
    snapshotAvailable = true;
    scope3.close();
    const scope4 = uiMod.createViewScope({ _closed: false }, makeCx());
    await flushAsync();
    assert.equal(Boolean(core.getState().sessions["tb-1e-dorm"].resuming), false);
    assert.equal(core.getState().sessions["tb-1e-dorm"].residency, "live");
    assert.equal(core.getState().ui.toast, null, "the matching snapshot clears the marker without a toast");
    assert.equal(resumeCalls, beforeFailure + 1);
    scope4.close();
    console.log("PASS 1E-c: transient remount does not clear a handed-off resume");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient().catch(() => {});
    host.wsMockActive = savedWsActive;
    host.rpcHandler = savedRpcHandler;
    host.spaces = savedSpaces;
    host.panes = savedPanes;
    host.terminals = savedTerms;
    host.focused = savedFocused;
    host.shared.set("keep.focusRetain", null);
    host.shared.set("keep.focusTrack", null);
    host.shared.set("keep.lastUserSelect", null);
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.shared.set("keep.rpcActions", []);
    core.mutateState((d) => {
      delete d.sessions["tb-1e-dorm"];
    });
  }
}

// Window visibility pause (herdr-app 0.1.18+ window().visible): a hidden window's diff/files panel
// drops its watcher on the next change instead of reloading, and render reloads and re-arms it
// once the window shows again.
{
  const savedWinVis = host.window;
  const savedRpcVis = host.rpcHandler;
  const savedWsVis = host.wsMockActive;
  const calls = { diff: 0, files: 0 };
  const settle = async () => {
    await flushAsync();
    await new Promise((r) => setTimeout(r, 300));
    await flushAsync();
  };
  seedWorkspace();
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "fs.diff") {
      calls.diff++;
      if (calls.deferDiff) {
        const pending = calls.deferDiff;
        calls.deferDiff = null;
        await pending;
      }
      return {
        cwd: params.cwd,
        repoRoot: params.cwd,
        statusLines: [" M vis.ts"],
        diffLines: [{ kind: "+", text: "+VIS_LINE" }],
        truncated: false,
      };
    }
    if (method === "fs.files") {
      calls.files++;
      calls.filesCwd = params.path;
      if (calls.defer?.path === params.path) {
        const { promise } = calls.defer;
        calls.defer = null;
        await promise;
      }
      return { cwd: params.path, entries: ["vis.ts"], total: 1, hasMore: false, partial: false, error: null };
    }
    return {};
  };
  const checkPanel = async (name, panelTab, key) => {
    resetLayout({ panelTab });
    host.window = { ...savedWinVis, visible: true };
    const { view, cx } = mountView(name);
    try {
      view.render(cx);
      await settle();
      if (key === "files") {
        // Browse into a subfolder: resuming must reload it, not jump back to the root.
        await view.loadFiles("/tmp/alpha/src", cx);
        await settle();
      }
      const base = calls[key];
      const first = host.watches.at(-1);
      assert.ok(first && !first.settled, `${name}: shown panel arms a folder watch`);

      first.fire(["vis.ts"]);
      await settle();
      assert.equal(calls[key], base + 1, `${name}: change while the window is visible reloads`);
      const rearmed = host.watches.at(-1);
      assert.ok(rearmed !== first && !rearmed.settled, `${name}: visible reload re-arms the watch`);

      // Hidden: changes keep draining from the folder (so none queue up for later) but reload nothing.
      host.window = { ...savedWinVis, visible: false };
      rearmed.fire(["vis.ts"]);
      await settle();
      const hiddenWatch = host.watches.at(-1);
      assert.ok(hiddenWatch !== rearmed && !hiddenWatch.settled, `${name}: hidden window keeps waiting on the folder`);
      hiddenWatch.fire(["vis2.ts"]);
      await settle();
      assert.equal(calls[key], base + 1, `${name}: changes while the window is hidden run no reload`);
      view.render(cx);
      await settle();
      assert.equal(calls[key], base + 1, `${name}: a render while still hidden runs no reload`);

      // A change that lands while hidden and the window showing inside its debounce still adds no reload.
      host.watches.at(-1).fire(["vis3.ts"]);
      await new Promise((r) => setTimeout(r, 20));

      // Shown: herdr-app re-renders the mod, which reloads exactly once. A hidden-time batch that
      // herdr delivers just after the restore joins that reload.
      host.window = { ...savedWinVis, visible: true };
      view.render(cx);
      host.watches.at(-1).fire(["vis4.ts"]);
      await settle();
      assert.equal(calls[key], base + 2, `${name}: showing the window reloads once`);
      if (key === "files") assert.equal(calls.filesCwd, "/tmp/alpha/src", `${name}: resume reloads the browsed folder`);
      view.render(cx);
      await settle();
      assert.equal(calls[key], base + 2, `${name}: later renders do not reload again`);
      assert.ok(collectText(view.render(cx)).join("\n").includes("vis.ts"), `${name}: rows survive the pause`);

      const live = host.watches.at(-1);
      assert.ok(!live.settled, `${name}: the watch stays armed after showing`);
      live.fire(["vis.ts"]);
      await settle();
      assert.equal(calls[key], base + 3, `${name}: changes after showing reload again`);

      // A visible change's debounce that wakes after the window shows, before the restored render,
      // also covers a change delivered while hidden: one request.
      host.watches.at(-1).fire(["vis.ts"]);
      await new Promise((r) => setTimeout(r, 20));
      host.window = { ...savedWinVis, visible: false };
      host.watches.at(-1).fire(["vis5.ts"]);
      await new Promise((r) => setTimeout(r, 20));
      host.window = { ...savedWinVis, visible: true };
      await settle();
      view.render(cx);
      await settle();
      assert.equal(calls[key], base + 4, `${name}: debounce waking after show consumes the hidden change`);

      // A change delivered while hidden survives the watch failing afterwards.
      host.window = { ...savedWinVis, visible: false };
      host.watches.at(-1).fire(["vis6.ts"]);
      await new Promise((r) => setTimeout(r, 20));
      host.watches.at(-1).fail(new Error("watch limit"));
      await settle();
      assert.equal(view.watcher, null, `${name}: a failed watch is dropped`);
      host.window = { ...savedWinVis, visible: true };
      view.render(cx);
      await settle();
      assert.equal(calls[key], base + 5, `${name}: restore reloads a change from before the watch failed`);
      assert.ok(view.watcher && !host.watches.at(-1).settled, `${name}: that reload re-arms the watch`);

      if (key === "files") {
        // The old folder's watch firing while hidden must not undo a navigation still loading on restore.
        host.window = { ...savedWinVis, visible: false };
        host.watches.at(-1).fire(["vis.ts"]);
        await settle();
        let release = null;
        calls.defer = { path: "/tmp/alpha/other", promise: new Promise((r) => (release = r)) };
        const nav = view.loadFiles("/tmp/alpha/other", cx);
        await flushAsync();
        host.window = { ...savedWinVis, visible: true };
        view.render(cx);
        await settle();
        const beforeNav = calls.files;
        release();
        await nav;
        await settle();
        assert.equal(view.cwd, "/tmp/alpha/other", `${name}: restore keeps the navigation`);
        assert.equal(calls.files, beforeNav, `${name}: restore does not relist the folder left behind`);
        assert.equal(calls.filesCwd, "/tmp/alpha/other", `${name}: last listing is the new folder`);
      }

      if (key === "files") {
        // A debounce still pending for one folder must not swallow the next folder's change.
        host.watches.at(-1).fire(["vis.ts"]);
        await new Promise((r) => setTimeout(r, 20));
        const beforeThird = calls.files;
        await view.loadFiles("/tmp/alpha/third", cx);
        host.watches.at(-1).fire(["third.ts"]);
        await settle();
        assert.equal(calls.files, beforeThird + 2, `${name}: the new folder's change still relists`);
        assert.equal(calls.filesCwd, "/tmp/alpha/third", `${name}: the relist targets the new folder`);

        // Leaving a folder and coming back drops the debounce queued on the first visit.
        host.watches.at(-1).fire(["third.ts"]);
        await new Promise((r) => setTimeout(r, 20));
        const beforeRevisit = calls.files;
        await view.loadFiles("/tmp/alpha/other", cx);
        await view.loadFiles("/tmp/alpha/third", cx);
        await settle();
        assert.equal(calls.files, beforeRevisit + 2, `${name}: a left visit's debounce sends nothing`);

        // Focus moving to another workspace before the restore relist runs lists the new root instead.
        host.window = { ...savedWinVis, visible: false };
        host.watches.at(-1).fire(["third.ts"]);
        await settle();
        host.window = { ...savedWinVis, visible: true };
        view.render(cx);
        const beforeFocus = calls.files;
        const savedPanesFocus = host.panes;
        host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
        try {
          await settle();
          view.render(cx);
          await settle();
          assert.equal(view.cwd, "/tmp/beta", `${name}: focus on another root shows that root`);
          assert.equal(calls.files, beforeFocus + 1, `${name}: only the new root is listed`);
          assert.equal(calls.filesCwd, "/tmp/beta", `${name}: no relist of the folder left behind`);

          // A change queued just before hiding survives a brief focus change while hidden.
          const onBeta = host.panes;
          host.watches.at(-1).fire(["beta.ts"]);
          await new Promise((r) => setTimeout(r, 20));
          host.window = { ...savedWinVis, visible: false };
          host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/gamma" } : p));
          await settle();
          host.panes = onBeta;
          host.window = { ...savedWinVis, visible: true };
          const beforeBack = calls.files;
          view.render(cx);
          await settle();
          assert.equal(calls.files, beforeBack + 1, `${name}: returning focus relists the held change`);
          assert.equal(calls.filesCwd, "/tmp/beta", `${name}: the held relist targets the folder on screen`);

          // A local watch firing after the panel moved to the same path on a peer is ignored.
          view.machine = "gpu-box";
          const beforePeer = calls.files;
          host.watches.at(-1).fire(["beta.ts"]);
          await settle();
          view.machine = null;
          assert.equal(calls.files, beforePeer, `${name}: a local watch does not relist a peer folder`);
        } finally {
          host.panes = savedPanesFocus;
        }
      } else {
        // A restore refresh dropped because focus left mid-fetch is still owed when focus returns.
        const savedPanesOwed = host.panes;
        host.window = { ...savedWinVis, visible: false };
        host.watches.at(-1).fire(["owed.ts"]);
        await settle();
        let releaseDiff = null;
        calls.deferDiff = new Promise((r) => (releaseDiff = r));
        host.window = { ...savedWinVis, visible: true };
        view.render(cx);
        await settle();
        const beforeOwed = calls.diff;
        host.window = { ...savedWinVis, visible: false };
        host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
        releaseDiff();
        await settle();
        host.panes = savedPanesOwed;
        host.window = { ...savedWinVis, visible: true };
        view.render(cx);
        await settle();
        assert.equal(calls.diff, beforeOwed + 1, `${name}: rows dropped mid-fetch are fetched again on return`);

        // Focus moving before the debounce wakes: the new location's render makes the only request.
        const savedPanesDiff = host.panes;
        host.watches.at(-1).fire(["vis.ts"]);
        await new Promise((r) => setTimeout(r, 20));
        const beforeMove = calls.diff;
        host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
        try {
          await settle();
          view.render(cx);
          await settle();
          assert.equal(calls.diff, beforeMove + 1, `${name}: one request for the new location`);
        } finally {
          host.panes = savedPanesDiff;
        }
      }
    } finally {
      view.close();
    }
  };
  try {
    await checkPanel("keep-diff", "diff", "diff");
    await checkPanel("keep-files", "files", "files");
    console.log("PASS window-visibility: hidden diff/files panels pause watch reloads and resume on show");
  } finally {
    host.window = savedWinVis;
    host.rpcHandler = savedRpcVis;
    host.wsMockActive = savedWsVis;
    resetLayout();
  }
}

core.stopDaemonSync({ disconnect: true });
host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
core.clearToast();
host.wsMockActive = false;

assert.equal(
  stats.inputReleased,
  stats.inputCreated,
  `Leaked InputState handles: created=${stats.inputCreated} released=${stats.inputReleased}`
);
assert.equal(
  stats.editorReleased,
  stats.editorCreated,
  `Leaked EditorState handles: created=${stats.editorCreated} released=${stats.editorReleased}`
);
assert.equal(
  stats.focusReleased,
  stats.focusCreated,
  `Leaked FocusHandle handles: created=${stats.focusCreated} released=${stats.focusReleased}`
);
assert.equal(
  stats.watchCanceled,
  stats.watchCreated,
  `Leaked watchFolder handles: created=${stats.watchCreated} canceled=${stats.watchCanceled}`
);
assert.equal(
  stats.scrollReleased,
  stats.scrollCreated,
  `Leaked ScrollHandle handles: created=${stats.scrollCreated} released=${stats.scrollReleased}`
);

console.log(
  `PASS UI-All-20-Mods: buttons, popups (both orders), dialogs vs alert modal, zero ph-active-bar, 0 leaks (inputs=${stats.inputReleased}, editors=${stats.editorReleased}, focus=${stats.focusReleased}, watches=${stats.watchCanceled}, scrolls=${stats.scrollReleased})`
);

// --- (18) keep-subtabs, 3-button Cascade Settle confirm, Distilled V2 sidebar & hdr-reattach ---
{
  const savedTerminals = host.terminals;
  const savedPanes = host.panes.map((p) => ({ ...p }));
  const savedAgents = Array.isArray(host.agents) ? host.agents.map((a) => ({ ...a })) : host.agents;
  const savedFocused = { ...host.focused };
  const prevTb1Session18 = core.getState().sessions.tb1;
  try {
    host.terminals = [
      { address: "term1", cwd: "/tmp/proj-a", status: "idle", state: "running" },
      { address: "sub-a", cwd: "/tmp/proj-b", branch: "feat/x", state: "running" },
      { address: "sub-b", cwd: "/tmp/proj-a", branch: "wt/fix", state: "finished" },
    ];
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...(d.sessions.tb1 || { id: "tb1", spaceId: "sp1" }),
        ownActivity: "idle",
        effectiveActivity: "pending_approval",
        isWorkingEffective: false,
        shelf: "active",
        primaryAttention: {
          kind: "pending_approval",
          source: "child",
          urgencyRank: 6,
          elevatesInActive: true,
          childAddress: "sub-a",
          sinceMs: null,
        },
        detachedFromTab: "tb-parent-0",
        children: {
          total: 2,
          working: 1,
          attention: 1,
          failed: 0,
          done: 0,
          idle: 0,
          hasActive: true,
          hasCrossProject: true,
          items: [
            {
              address: "sub-a",
              rootTabId: "tb1",
              name: "worker-a",
              agent: "claude",
              cwd: "/tmp/proj-b",
              projectName: "proj-b",
              branch: "feat/x",
              status: "pending_approval",
              termState: "running",
              isCrossProject: true,
              isCrossWorktree: true,
              isDetached: false,
              depth: 1,
            },
            {
              address: "sub-b",
              rootTabId: "tb1",
              name: "helper-b",
              agent: "codex",
              cwd: "/tmp/proj-a",
              branch: "wt/fix",
              status: "idle",
              termState: "finished",
              isCrossProject: false,
              isCrossWorktree: true,
              isDetached: false,
              depth: 1,
            },
          ],
        },
        guards: {
          canArchive: false,
          canAutoUnload: false,
          canAutoSettle: false,
          settleNeedsCascadeConfirm: true,
          activeChildCount: 2,
        },
      });
    });

    // A legacy peer can retain finished rows; only the live row gets a tab.
    // Option A animates width 0 <-> 44 on an always-mounted reveal wrapper only when hovered.
    const { view: subView, cx: subCx } = mountView("keep-subtabs");
    let subTree = subView.render(subCx);
    const subIds = collectIds(subTree);
    assert.ok(subIds.includes("subtab-main") && subIds.includes("subtab-child-0"));
    assert.ok(subIds.includes("subtab-actions-reveal-sub-a"));
    const revClosed = findById(subTree, "subtab-actions-reveal-sub-a")?.node;
    assert.equal(revClosed?._meta?.props?.w, 0, "unhovered reveal wrapper starts at w(0)");
    assert.equal(revClosed?._meta?.props?.opacity, 0, "unhovered reveal wrapper starts at opacity(0)");
    assert.equal(revClosed?._meta?.props?.spring?.[0], "width", "reveal wrapper carries spring('width')");
    assert.ok(
      revClosed?._meta?.props?.transitions?.some((tr) => tr[0] === "opacity"),
      "reveal wrapper carries transition('opacity')"
    );
    assert.ok(!subIds.includes("subtab-child-1") && !subIds.includes("subtab-detach-1"));

    host.runs.length = 0;
    clickElement(subTree, "subtab-child-0");
    assert.ok(
      host.runs.some((r) => r.cmd === "terminal.show" && r.args?.terminal === "sub-a"),
      "clicking child subtab calls terminal.show"
    );
    clickElement(subTree, "subtab-detach-0");
    assert.ok(!host.runs.some((r) => r.cmd === "terminal.keep"), "unhovered w(0) action button ignores stray clicks");
    clickElement(subTree, "subtab-main");
    assert.ok(
      host.runs.some((r) => r.cmd === "terminal.show" && !r.args?.terminal),
      "clicking Main subtab restores pane"
    );

    // Hover expands reveal wrapper to w(44) + opacity(1); leaving animates back to w(0) + opacity(0)
    hoverElement(subTree, "subtab-child-0", true);
    subTree = subView.render(subCx);
    const revOpen = findById(subTree, "subtab-actions-reveal-sub-a")?.node;
    assert.equal(revOpen?._meta?.props?.w, 44, "hovered reveal wrapper expands to w(44)");
    assert.equal(revOpen?._meta?.props?.opacity, 1, "hovered reveal wrapper fades to opacity(1)");
    assert.equal(
      findById(subTree, "subtab-actions-0")?.node?._meta?.props?.w,
      44,
      "inner action row locks width at 44px"
    );
    clickElement(subTree, "subtab-detach-0");
    assert.ok(
      host.runs.some((r) => r.cmd === "terminal.keep" && r.args?.terminal === "sub-a" && r.args?.place === "tab"),
      "clicking Detach without another project Space promotes the child to a native tab"
    );
    hoverElement(subTree, "subtab-child-0", false);
    subTree = subView.render(subCx);
    const revOut = findById(subTree, "subtab-actions-reveal-sub-a")?.node;
    assert.equal(revOut?._meta?.props?.w, 0, "hover exit shrinks reveal wrapper back to w(0)");
    assert.equal(revOut?._meta?.props?.opacity, 0, "hover exit fades reveal wrapper back to opacity(0)");

    // 3-button Cascade Settle confirm modal
    const { view: cfView, cx: cfCx } = mountView("keep-confirm", {
      overlay: "ov-cascade-1",
      title: "Settle with active sub-agents?",
      message: "2 sub-agent(s) running",
      secondaryLabel: "Leave running",
      secondaryAction: { type: "settleCascade", tabId: "tb1", reason: "manual", cascade: "keep_children" },
      confirmLabel: "Stop & settle",
      destructive: true,
      action: { type: "settleCascade", tabId: "tb1", reason: "manual", cascade: "kill_children" },
    });
    const cfTree = cfView.render(cfCx);
    const cfIds = collectIds(cfTree);
    assert.ok(
      cfIds.includes("confirm-cancel") && cfIds.includes("confirm-secondary") && cfIds.includes("confirm-ok"),
      "Cascade confirm renders 3 buttons"
    );
    clickElement(cfTree, "confirm-secondary");

    // Distilled V2 sidebar renders subCount + child badge & preserves working-parent child attention badge and compact height
    core.unsettleThread("tb1");
    host.terminals[0].status = "working";
    for (const p of host.panes) {
      if (p.tab === "tb1") p.status = "working";
    }
    if (Array.isArray(host.agents)) {
      for (const a of host.agents) {
        if (a.address === "term1") a.status = "working";
      }
    }
    core.mutateState((d) => {
      if (d.sessions?.tb1) {
        d.sessions.tb1.ownActivity = "working";
        d.sessions.tb1.isWorkingEffective = true;
      }
    });
    const { view: sbView, cx: sbCx } = mountView("keep-sidebar");
    const sbTree = sbView.render(sbCx);
    const sbTxt = collectText(sbTree).join(" ");
    assert.ok(sbTxt.includes("sub") || sbTxt.includes("하위"), "keep-sidebar renders N sub indicator");
    assert.ok(
      sbTxt.includes("Sub: Input") || sbTxt.includes("하위: 입력"),
      "working parent with child awaiting approval/input shows child attention badge"
    );

    // Ended reporting child keeps Sub: Err badge with zero child rows
    const prevRecentFailTb1 = core.getState().sessions.tb1?.recentFailedChildren;
    const prevChildrenTb1 = core.getState().sessions.tb1?.children;
    core.mutateState((d) => {
      if (d.sessions?.tb1) {
        d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
          ownActivity: "idle",
          effectiveActivity: "failed",
          isWorkingEffective: false,
          children: {
            total: 0,
            working: 0,
            attention: 0,
            failed: 0,
            done: 0,
            idle: 0,
            hasActive: false,
            hasCrossProject: false,
            items: [],
          },
          recentFailedChildren: [{ address: "sub-err", status: "failed", termState: "finished" }],
        });
      }
    });
    const sbSubErrTree = sbView.render(sbCx);
    const sbSubErrTxt = collectText(findById(sbSubErrTree, "th-item-tb1").node).join(" ");
    assert.ok(
      sbSubErrTxt.includes(core.t("sidebar.childFailedBadge")),
      "ended reporting failed child shows Sub: Err badge on parent row"
    );
    assert.ok(
      !/\b\d+\s+sub\b/.test(sbSubErrTxt) && !sbSubErrTxt.includes("하위:"),
      "ended child leaves zero subCount rows"
    );
    core.mutateState((d) => {
      if (d.sessions?.tb1) {
        d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
          ownActivity: "working",
          effectiveActivity: "pending_approval",
          isWorkingEffective: true,
          children: prevChildrenTb1,
          recentFailedChildren: prevRecentFailTb1,
        });
      }
    });
    const compactWithChild = core.resolveSessionView(
      { id: "tb1", name: "Main", active: true },
      host.spaces[0],
      core.getState().sessions.tb1,
      { ...core.getSettings(), uxCompactRows: true },
      core.getState(),
      host.panes.filter((p) => p.tab === "tb1"),
      new Map(host.terminals.map((t) => [t.address, t])),
      new Map((host.agents || []).map((a) => [a.address, a]))
    );
    assert.equal(compactWithChild.isWorkingNow, true);
    assert.equal(
      sbView.cardRowHeight(compactWithChild, { ...core.getSettings(), uxCompactRows: true }),
      58,
      "cardRowHeight matches slimRow 58px height when uxCompactRows is true and children exist"
    );
    const compactWithoutChild = { ...compactWithChild, children: null };
    assert.equal(
      sbView.cardRowHeight(compactWithoutChild, { ...core.getSettings(), uxCompactRows: true }),
      38,
      "cardRowHeight returns 38px when uxCompactRows is true and no children exist"
    );

    // hdr-reattach shows when detachedFromTab is present
    const { view: hdrView, cx: hdrCx } = mountView("keep-header");
    const hdrIds = collectIds(hdrView.render(hdrCx));
    assert.ok(hdrIds.includes("hdr-reattach"), "keep-header shows hdr-reattach when detachedFromTab is present");
    assert.ok(hdrIds.includes("hdr-panel-toggle"), "keep-header renders unified hdr-panel-toggle");

    // Swapping background attention child from one terminal to another with identical effectiveActivity & counts triggers new child notice
    host.focused = { space: "sp-other", tab: "tb-other", pane: "p-other" };
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        ownActivity: "idle",
        effectiveActivity: "pending_approval",
        isWorkingEffective: false,
        primaryAttention: {
          kind: "pending_approval",
          source: "child",
          urgencyRank: 6,
          elevatesInActive: true,
          childAddress: "t-child-a",
          sinceMs: null,
        },
        children: {
          total: 1,
          working: 0,
          attention: 1,
          failed: 0,
          done: 0,
          idle: 0,
          hasActive: true,
          hasCrossProject: false,
          items: [{ address: "t-child-a", status: "pending_approval", termState: "running", title: "Child A" }],
        },
      });
    });
    hdrView.render(hdrCx);
    host.shared.set("keep.sessionNoticeSeen", { tb1: "child:pending_approval:t-child-a" });
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        ownActivity: "idle",
        effectiveActivity: "pending_approval",
        isWorkingEffective: false,
        primaryAttention: {
          kind: "pending_approval",
          source: "child",
          urgencyRank: 6,
          elevatesInActive: true,
          childAddress: "t-child-b",
          sinceMs: null,
        },
        children: {
          total: 1,
          working: 0,
          attention: 1,
          failed: 0,
          done: 0,
          idle: 0,
          hasActive: true,
          hasCrossProject: false,
          items: [{ address: "t-child-b", status: "pending_approval", termState: "running", title: "Child B" }],
        },
      });
    });
    const preNotifyCount = host.notifications.length;
    hdrView.render(hdrCx);
    assert.ok(
      host.notifications.length > preNotifyCount,
      "keep-header re-runs syncSessionNotices when attention child address changes despite identical counts"
    );
    assert.equal(host.notifications.at(-1)?.action?.args?.terminal, "t-child-b");
    assert.equal(host.shared.get("keep.sessionNoticeSeen")?.tb1, "child:pending_approval:t-child-b");

    // QA-05: keep-header syncSig re-runs syncSessionNotices when shelf/wake transitions to woke
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        id: "tb1",
        spaceId: "sp1",
        ownActivity: "idle",
        effectiveActivity: "idle",
        shelf: "snoozed",
        snoozedUntil: Date.now() + 60_000,
        primaryAttention: null,
        wake: null,
      });
    });
    hdrView.render(hdrCx);
    host.shared.set("keep.sessionNoticeSeen", { tb1: "snoozed" });
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        id: "tb1",
        spaceId: "sp1",
        ownActivity: "idle",
        effectiveActivity: "idle",
        shelf: "active",
        snoozedUntil: null,
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
        primaryAttention: {
          kind: "woke",
          source: "system",
          urgencyRank: 3,
          elevatesInActive: true,
          childAddress: null,
          sinceMs: null,
        },
      });
    });
    const preWokeCount = host.notifications.length;
    hdrView.render(hdrCx);
    assert.ok(
      host.notifications.length > preWokeCount,
      "QA-05: keep-header syncSig changes when shelf/wake transitions to woke"
    );
    assert.equal(host.notifications.at(-1)?.keep?.status, "woke");
    assert.equal(host.shared.get("keep.sessionNoticeSeen")?.tb1, "woke:1");

    subView.close?.();
    cfView.close?.();
    sbView.close?.();
    hdrView.close?.();
    console.log("PASS (18): keep-subtabs, 3-button Cascade Settle confirm, Distilled V2 sidebar & hdr-reattach");
  } finally {
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.terminals = savedTerminals;
    host.panes = savedPanes;
    host.agents = savedAgents;
    host.focused = savedFocused;
    core.mutateState((d) => {
      if (prevTb1Session18) d.sessions.tb1 = prevTb1Session18;
      else delete d.sessions.tb1;
    });
  }
}

// ---------------------------------------------------------------------------
// 19. Settings Debounced Location Edits & Sidebar Move Timer Cancellation
// ---------------------------------------------------------------------------
{
  const savedSettings = JSON.parse(JSON.stringify(core.getSettings()));
  const savedOverrides = JSON.parse(JSON.stringify(core.getMachineOverrides?.() || {}));
  try {
    const settingsScheduled = [];
    let settingsCanceled = 0;
    const setCx = Object.assign(makeCx(), {
      timer: {
        after(_ms, fn) {
          const rec = { fn, canceled: false };
          settingsScheduled.push(rec);
          return {
            cancel() {
              if (!rec.canceled) {
                rec.canceled = true;
                settingsCanceled++;
              }
            },
          };
        },
      },
    });
    const { view: setView } = mountView("keep-settings", { machine: "local" }, setCx);

    // 1. Typing on default machine and switching within 300ms flushes captured edit to default, not target machine.
    setView.projectsDirInput.set_value("/tmp/local-before-switch");
    setView.projectsDirInput.emit("change", {}, setCx);
    assert.equal(settingsScheduled.length, 1);
    assert.equal(setView._pendingLocEdits.size, 1);
    setView.selectTargetMachine("remote-m19", setCx);
    assert.equal(settingsCanceled, 1, "switching targetMachine cancels pending 300ms timer");
    assert.equal(setView._pendingLocEdits.size, 0);
    assert.equal(
      core.getMachineSettings(null).projectsBaseDir,
      "/tmp/local-before-switch",
      "captured local edit must flush to default machine on switch"
    );
    assert.equal(
      core.getMachineSettings("remote-m19").projectsBaseDir,
      "",
      "remote machine must keep isolated default without receiving local machine's pending edit"
    );
    assert.equal(setView.projectsDirInput.value(), "");
    assert.equal(
      core.hasMachineOverride("remote-m19", "projectsBaseDir"),
      false,
      "switching machines must not attribute previous machine edit as remote override"
    );

    // 2. Explicit reset of one remote field cancels ONLY that field and preserves other pending inputs.
    core.updateMachineSettings("remote-m19", {
      projectsBaseDir: "/tmp/remote-custom-dir",
      worktreeBaseDir: "/tmp/remote-wt-override",
    });
    setView.syncLocationInputsForMachine();
    setView.projectsDirInput.set_value("/tmp/remote-pending-proj");
    setView.projectsDirInput.emit("change", {}, setCx);
    setView.worktreeDirInput.set_value("/tmp/remote-wt-pending");
    setView.worktreeDirInput.emit("change", {}, setCx);
    setView.tab = "storage";
    clickElement(setView.render(setCx), "set-loc-worktrees-reset");
    assert.equal(setView.worktreeDirInput.value(), "", "resetting worktreeBaseDir clears its input");
    assert.equal(
      setView.projectsDirInput.value(),
      "/tmp/remote-pending-proj",
      "resetting worktreeBaseDir must not overwrite unrelated pending projectsBaseDir input"
    );
    assert.equal(
      setView._pendingLocEdits.get("projectsBaseDir")?.value,
      "/tmp/remote-pending-proj",
      "unrelated pending projectsBaseDir edit remains scheduled"
    );
    assert.equal(setView._pendingLocEdits.has("worktreeBaseDir"), false);

    // 2b. Machine-wide reset cancels pending debounce and keeps override removed even if old callback executes.
    const canceledRec = settingsScheduled.at(-2);
    clickElement(setView.render(setCx), "set-scope-reset");
    assert.equal(canceledRec.canceled, true, "machine reset must cancel pending location debounce");
    assert.equal(core.hasMachineOverride("remote-m19", "projectsBaseDir"), false);

    // 3. Closing keep-settings within 300ms flushes pending edit for active machine before teardown.
    setView.projectsDirInput.set_value("/tmp/remote-flushed-on-close");
    setView.projectsDirInput.emit("change", {}, setCx);
    const closePendingRec = settingsScheduled.at(-1);
    setView.close();
    assert.equal(closePendingRec.canceled, true, "close() cancels raw debounce timer");
    assert.equal(
      core.getMachineSettings("remote-m19").projectsBaseDir,
      "/tmp/remote-flushed-on-close",
      "close() flushes captured pending location edit"
    );

    // 4. keep-sidebar move abandon/clear must cancel and delete all _moveTimers entries.
    let moveCanceled = 0;
    let moveScheduled = 0;
    const sbMoveCx = Object.assign(makeCx(), {
      timer: {
        after(_ms, _fn) {
          moveScheduled++;
          let done = false;
          return {
            cancel() {
              if (!done) {
                done = true;
                moveCanceled++;
              }
            },
          };
        },
      },
    });
    const { view: sbMoveView } = mountView("keep-sidebar", {}, sbMoveCx);
    sbMoveView.armMove({ tabId: "tb-mv-1", kind: "tint", dir: 1 }, null, null, sbMoveCx);
    assert.equal(sbMoveView._moves.size, 1);
    assert.equal(sbMoveView._moveTimers.size, 1);
    const scheduledBatch1 = moveScheduled;
    sbMoveView.clearMoves();
    assert.equal(sbMoveView._moves.size, 0);
    assert.equal(sbMoveView._moveTimers.size, 0);
    assert.equal(moveCanceled, scheduledBatch1, "clearMoves must cancel every scheduled move timer");

    sbMoveView.armMove({ tabId: "tb-mv-2", kind: "tint", dir: 1 }, null, null, sbMoveCx);
    const scheduledBatch2 = moveScheduled - scheduledBatch1;
    sbMoveView.cancelMove("tb-mv-2");
    assert.equal(sbMoveView._moves.size, 0);
    assert.equal(sbMoveView._moveTimers.size, 0);
    assert.equal(moveCanceled, scheduledBatch1 + scheduledBatch2, "cancelMove must cancel per-tab move timers");
    sbMoveView.close();
    console.log("PASS (19): settings debounced location flush/cancel & sidebar _moveTimers cleanup");
  } finally {
    core.updateSettings?.(savedSettings);
    for (const m of Object.keys(core.getMachineOverrides?.() || {})) {
      if (!(m in savedOverrides)) core.resetMachineSettings?.(m);
    }
    for (const [m, ov] of Object.entries(savedOverrides)) {
      core.updateMachineSettings?.(m, ov);
    }
  }
}

// ---------------------------------------------------------------------------
// 20. Remote 6-child subtabs, wheel scroll, scroll_to_item & keep-header syncSig
// ---------------------------------------------------------------------------
{
  const savedSpaces = host.spaces;
  const savedPanes = host.panes;
  const savedTerminals = host.terminals;
  const savedFocused = host.focused;
  const savedLayout = host.layout;
  try {
    const wtNames = ["issue-173", "issue-231", "issue-244", "issue-245", "issue-246", "issue-247"];
    host.spaces = [
      {
        id: "mbp/sp1",
        name: "herdr-keep",
        folder: "/work/repo",
        machine: "mbp",
        active: true,
        tabs: [{ id: "mbp/tb-wt", name: "Main", active: true }],
      },
    ];
    host.panes = [{ tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true }];
    host.terminals = [
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
      ...wtNames.map((name, i) => ({
        address: `mbp/t-sub-${i + 1}`,
        parent: "mbp/t-lead",
        name,
        title: name,
        cwd: `/work/repo/.worktrees/${name}`,
        branch: i === 0 ? "feat/custom-ctx" : name,
        isCrossWorktree: true,
        state: "running",
        status: "working",
        program: { key: "agy", name: "Antigravity", shell: false, agent: true },
      })),
    ];

    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };
    core.mutateState((d) => {
      d.sessions = {};
    });

    const { view: subView, cx: subCx } = mountView("keep-subtabs");
    const tree0 = subView.render(subCx);
    const subTexts = collectText(tree0);
    for (const name of wtNames) {
      assert.ok(subTexts.includes(name), `keep-subtabs renders worktree child name ${name}`);
    }
    // Option A suppresses redundant branch label when branch === name, and shows distinct branch inline
    assert.ok(subTexts.includes("feat/custom-ctx"), "distinct branch renders inline");
    assert.equal(subTexts.filter((tVal) => tVal === "issue-231").length, 1, "identical branch is suppressed once");

    // subtab-main is pinned anchor outside keep-subtabs-strip; initial Main render does not scroll child strip
    const strip0 = findById(tree0, "keep-subtabs-strip")?.node;
    assert.ok(!findById(strip0, "subtab-main")?.node, "subtab-main lives outside scrollable keep-subtabs-strip");
    assert.ok(
      findById(tree0, "subtab-main")?.node && findById(tree0, "subtabs-anchor-divider")?.node,
      "pinned main anchor + divider exist"
    );
    assert.deepEqual(subView.scroll.scrollToCalls, [], "initial Main render does not scroll child strip");

    // Option A zero-jitter animated hover invariant: uniform LTI spring('width') + single w(44) target regardless of active tab
    const revealWidths = (tree) =>
      wtNames.map((_, i) => findById(tree, `subtab-actions-reveal-mbp/t-sub-${i + 1}`)?.node?._meta?.props?.w);
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: "mbp/t-sub-2" };
    const tActiveB = subView.render(subCx);
    assert.deepEqual(
      revealWidths(tActiveB),
      [0, 0, 0, 0, 0, 0],
      "active tab alone leaves every reveal wrapper at w(0)"
    );
    hoverElement(tActiveB, "subtab-child-1", true);
    const tHoverB = subView.render(subCx);
    assert.deepEqual(
      revealWidths(tHoverB),
      [0, 44, 0, 0, 0, 0],
      "hovering active child B sets only B reveal wrapper to w(44)"
    );
    const revB = findById(tHoverB, "subtab-actions-reveal-mbp/t-sub-2")?.node;
    assert.equal(revB?._meta?.props?.spring?.[0], "width", "B uses unified LTI spring width");
    assert.equal(revB?._meta?.props?.spring?.[1]?.response, 150, "B spring response = 150");
    assert.equal(revB?._meta?.props?.spring?.[1]?.damping, 1, "B spring damping = 1");
    assert.equal(
      findById(tHoverB, "subtab-actions-1")?.node?._meta?.props?.w,
      44,
      "B inner slot has constant width 44px"
    );
    hoverElement(tHoverB, "subtab-child-2", true);
    const tHoverC = subView.render(subCx);
    assert.deepEqual(
      revealWidths(tHoverC),
      [0, 0, 44, 0, 0, 0],
      "moving hover B->C switches target cleanly to [0, 0, 44, ...]"
    );
    const revC = findById(tHoverC, "subtab-actions-reveal-mbp/t-sub-3")?.node;
    assert.equal(revC?._meta?.props?.spring?.[0], "width", "C uses identical LTI spring width");
    assert.equal(revC?._meta?.props?.spring?.[1]?.response, 150, "C spring response = 150");
    assert.equal(revC?._meta?.props?.spring?.[1]?.damping, 1, "C spring damping = 1");
    // Late leave from B must NOT clear C's active hover slot
    hoverElement(tHoverB, "subtab-child-1", false);
    assert.deepEqual(
      revealWidths(subView.render(subCx)),
      [0, 0, 44, 0, 0, 0],
      "stale leave from B preserves C hover state"
    );
    // Leaving C outside closes all reveal wrappers back to w(0)
    hoverElement(tHoverC, "subtab-child-2", false);
    assert.deepEqual(
      revealWidths(subView.render(subCx)),
      [0, 0, 0, 0, 0, 0],
      "cursor leaving C outside strip closes all reveal wrappers"
    );
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };

    // Clicking the 6th child qualifies remote address & updates scroll_to_item(5) (0-based child index)
    host.runs.length = 0;
    clickElement(tree0, "subtab-child-5");
    assert.ok(
      host.runs.some(
        (r) => r.cmd === "terminal.show" && r.args?.terminal === "mbp/t-sub-6" && r.args?.pane === "mbp/p1"
      ),
      "clicking 6th remote subtab calls terminal.show with mbp/t-sub-6"
    );
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: "mbp/t-sub-6" };
    const tree1 = subView.render(subCx);
    assert.equal(subView.scroll.scrollToCalls.at(-1), 5, "active shown change calls scroll_to_item(5) on child strip");

    // Vertical mouse wheel & overflow step buttons scroll overflowing horizontal strip
    const strip = findById(tree1, "keep-subtabs-strip")?.node;
    assert.ok(typeof strip?._meta?.handlers?.scroll_wheel === "function", "keep-subtabs-strip binds on_scroll_wheel");
    subView.scroll._mockContentSize = { width: 960, height: 34 };
    subView.scroll._mockViewportSize = { width: 420, height: 34 };
    subView.scroll._mockOffset = { x: 0, y: 0 };
    const treeOv = subView.render(subCx);
    assert.ok(findById(treeOv, "subtabs-overflow-ctrls")?.node, "overflow renders right-side scroll controls");
    assert.ok(findById(treeOv, "subtabs-overflow-count")?.node, "overflow renders +N hidden count badge");
    const preCalls = subView.scroll.scrollToCalls.length;
    clickElement(treeOv, "subtabs-scroll-right");
    assert.ok(subView.scroll.scrollToCalls.length > preCalls, "clicking scroll-right button calls scroll_to_item");
    const steppedRightIdx = subView.scroll.scrollToCalls.at(-1);
    strip._meta.handlers.scroll_wheel({ delta: { x: 0, y: -40 }, delta_lines: { x: 0, y: -1 } }, subCx);
    const scrolledRightIdx = subView.scroll.scrollToCalls.at(-1);
    assert.ok(
      scrolledRightIdx >= steppedRightIdx && scrolledRightIdx >= 2,
      `wheel down targets overflowing tab index (got ${scrolledRightIdx})`
    );
    subView.scroll._mockOffset = { x: 420, y: 0 };
    const treeOvScrolled = subView.render(subCx);
    clickElement(treeOvScrolled, "subtabs-scroll-left");
    assert.ok(subView.scroll.scrollToCalls.at(-1) < scrolledRightIdx, "clicking scroll-left scrolls backward cleanly");

    // Bounds-based stepScroll & +N badge with unequal tab widths measured via on_size_change on stable (tab.id, child.address) slot
    const sampleWidths = [44, 44, 44, 44, 44, 216];
    for (let i = 0; i < sampleWidths.length; i++) {
      const slotNode = findById(treeOv, `subtab-slot-mbp/tb-wt::mbp/t-sub-${i + 1}`)?.node;
      assert.equal(
        typeof slotNode?._meta?.handlers?.size_change,
        "function",
        `subtab-slot-mbp/tb-wt::mbp/t-sub-${i + 1} wires on_size_change`
      );
      slotNode._meta.handlers.size_change({ width: sampleWidths[i], height: 34 }, subCx);
    }
    // Total row = 5*(44+4) + 216 = 456; in 220px viewport at offX=0, first 5 fit (max right=236? wait: 4*48+44=236) -> wait let's check: 0..44, 48..92, 96..140, 144..188, 192..236
    subView.scroll._mockContentSize = { width: 456, height: 34 };
    subView.scroll._mockViewportSize = { width: 240, height: 34 };
    subView.scroll._mockOffset = { x: 0, y: 0 };
    const treeUnequal = subView.render(subCx);
    const badgeNode = findById(treeUnequal, "subtabs-overflow-count")?.node;
    assert.deepEqual(collectText(badgeNode), ["+1"], "unequal widths count only overflowing 6th tab");
    subView.scroll.scrollToCalls.length = 0;
    clickElement(treeUnequal, "subtabs-scroll-right");
    assert.equal(subView.scroll.scrollToCalls.at(-1), 5, "stepScroll(1) jumps directly to first clipped tab index 5");

    // Horizontal wheel timer uses retained ViewScope AsyncContext (not expired event c2)
    // and keeps retrying until initial scroll movement is observed (> 48ms)
    let subNotifyCalls = 0;
    const origSubNotify = subCx.notify;
    subCx.notify = () => {
      subNotifyCalls++;
      return origSubNotify?.();
    };
    const expiredWheelCx = {
      ...subCx,
      notify() {
        throw new Error("horizontal wheel refresh must not invoke expired event Context");
      },
    };
    const origScrollOffset = subView.scroll.offset.bind(subView.scroll);
    let wheelOffsetReads = 0;
    subView.scroll.offset = () => {
      wheelOffsetReads++;
      // Reads 1..3 (wheel handler + first 16ms + second 32ms checks) still see pre-layout x=0;
      // 3rd check (64ms+) observes published x=220 and updates overflow controls.
      return wheelOffsetReads <= 3 ? { x: 0, y: 0 } : { x: 220, y: 0 };
    };
    const stripUnequal = findById(treeUnequal, "keep-subtabs-strip")?.node;
    stripUnequal._meta.handlers.scroll_wheel({ delta: { x: -24, y: 0 }, delta_lines: { x: 0, y: 0 } }, expiredWheelCx);
    await flushAsync();
    subView.scroll.offset = origScrollOffset;
    subView.scroll._mockOffset = { x: 220, y: 0 };
    assert.ok(
      wheelOffsetReads >= 4 && subNotifyCalls >= 1,
      `horizontal wheel keeps polling past 48ms until initial offset arrives (reads=${wheelOffsetReads}, notify=${subNotifyCalls})`
    );
    subCx.notify = origSubNotify;

    // Removing children drops measured extent immediately even while _mockContentSize is still stale from previous layout
    const fullTerminals = [...host.terminals];
    host.terminals = [fullTerminals[0], fullTerminals[1], fullTerminals[2]];
    subView.scroll._mockOffset = { x: 0, y: 0 };
    const treeReduced = subView.render(subCx);
    assert.equal(
      findById(treeReduced, "subtabs-overflow-ctrls")?.node ?? null,
      null,
      "removing children drops overflow controls on the same render despite stale _mockContentSize"
    );

    // Single oversized child hides dead step chevrons and keeps native horizontal scrollbar
    host.terminals = [
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
      {
        address: "mbp/t-sub-1",
        parent: "mbp/t-lead",
        name: "very-long-single-child-tab",
        cwd: "/work/repo",
        branch: "shared-parent-branch",
        state: "running",
        status: "working",
      },
    ];
    host.panes = [
      {
        tab: "mbp/tb-wt",
        pane: "mbp/p1",
        terminal: "mbp/t-lead",
        cwd: "/work/repo",
        branch: "shared-parent-branch",
        focused: true,
      },
    ];
    subView.scroll._mockContentSize = { width: 420, height: 34 };
    subView.scroll._mockViewportSize = { width: 200, height: 34 };
    subView.scroll._mockOffset = { x: 0, y: 0 };
    const treeSingleInit = subView.render(subCx);
    findById(treeSingleInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node?._meta?.handlers?.size_change(
      { width: 420, height: 34 },
      subCx
    );
    const treeSingle = subView.render(subCx);
    assert.equal(
      findById(treeSingle, "subtabs-overflow-ctrls")?.node ?? null,
      null,
      "single oversized child omits dead step chevrons"
    );
    const singleStripProps = findById(treeSingle, "keep-subtabs-strip")?.node?._meta?.props || {};
    assert.ok(
      "overflow_x_scrollbar" in singleStripProps,
      "single oversized child retains draggable horizontal scrollbar"
    );
    const singleTexts = collectText(treeSingle);
    assert.ok(singleTexts.includes("very-long-single-child-tab"), "single child name renders");
    assert.ok(
      !singleTexts.includes("shared-parent-branch"),
      "PaneInfo.branch suppresses redundant matching child branch label"
    );
    host.panes = [{ tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true }];
    host.terminals = [
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
      ...wtNames.map((name, i) => ({
        address: `mbp/t-sub-${i + 1}`,
        parent: "mbp/t-lead",
        name,
        title: name,
        cwd: `/work/repo/.worktrees/${name}`,
        branch: i === 0 ? "feat/custom-ctx" : name,
        isCrossWorktree: true,
        state: "running",
        status: "working",
        program: { key: "agy", name: "Antigravity", shell: false, agent: true },
      })),
    ];

    // Hover-controls hysteresis prevention: full slot width decides control visibility while viewport tracks actual shrunk width
    host.terminals = [host.terminals[0], host.terminals[1], host.terminals[2]];
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };
    subView.scroll._mockViewportSize = { width: 240, height: 34 };
    subView.scroll._mockOffset = { x: 0, y: 0 };
    const treeSlotInit = subView.render(subCx);
    findById(treeSlotInit, "keep-subtabs-strip-slot")?.node?._meta?.handlers?.size_change(
      { width: 240, height: 34 },
      subCx
    );
    findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node?._meta?.handlers?.size_change(
      { width: 100, height: 34 },
      subCx
    );
    findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-2")?.node?._meta?.handlers?.size_change(
      { width: 100, height: 34 },
      subCx
    );
    assert.equal(
      findById(subView.render(subCx), "subtabs-overflow-ctrls")?.node ?? null,
      null,
      "200px total tabs in 240px slot keeps overflow controls hidden"
    );
    findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node?._meta?.handlers?.size_change(
      { width: 144, height: 34 },
      subCx
    );
    subView.scroll._mockViewportSize = { width: 176, height: 34 };
    assert.ok(
      findById(subView.render(subCx), "subtabs-overflow-ctrls")?.node,
      "hover expanding total width to 244px (> 240px slot) shows overflow controls"
    );
    findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node?._meta?.handlers?.size_change(
      { width: 100, height: 34 },
      subCx
    );
    assert.equal(
      findById(subView.render(subCx), "subtabs-overflow-ctrls")?.node ?? null,
      null,
      "ending hover collapses overflow controls despite still-narrowed 176px strip viewport"
    );

    // Active-child auto-reveal schedules post-layout offset refresh via retained ViewScope
    host.terminals = [
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
      ...wtNames.map((name, i) => ({
        address: `mbp/t-sub-${i + 1}`,
        parent: "mbp/t-lead",
        name,
        title: name,
        cwd: `/work/repo/.worktrees/${name}`,
        branch: i === 0 ? "feat/custom-ctx" : name,
        isCrossWorktree: true,
        state: "running",
        status: "working",
        program: { key: "agy", name: "Antigravity", shell: false, agent: true },
      })),
    ];
    const treeAutoInit = subView.render(subCx);
    for (let i = 0; i < sampleWidths.length; i++) {
      findById(treeAutoInit, `subtab-slot-mbp/tb-wt::mbp/t-sub-${i + 1}`)?.node?._meta?.handlers?.size_change(
        { width: sampleWidths[i], height: 34 },
        subCx
      );
    }
    subView.scroll._mockViewportSize = { width: 176, height: 34 };
    subView.scroll._mockOffset = { x: 0, y: 0 };
    subView.render(subCx);
    let autoNotifyCalls = 0;
    const prevAutoNotify = subCx.notify;
    subCx.notify = () => {
      autoNotifyCalls++;
      return prevAutoNotify?.();
    };
    subView.scroll.scrollToCalls.length = 0;
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: "mbp/t-sub-6" };
    subView.render(subCx);
    assert.equal(
      subView.scroll.scrollToCalls.at(-1),
      5,
      "auto-reveal queues scroll_to_item(5) for offscreen active child"
    );
    subView.scroll._mockOffset = { x: 220, y: 0 };
    await flushAsync();
    assert.ok(autoNotifyCalls >= 1, "active-child auto-reveal schedules post-layout ViewScope overflow refresh");
    subCx.notify = prevAutoNotify;

    // Hovering keep-subtabs-strip-slot self-heals overflow state if offset changed after backoff
    let hoverHealCalls = 0;
    const healCx = {
      ...subCx,
      notify() {
        hoverHealCalls++;
      },
    };
    const slotAfterAuto = findById(subView.render(subCx), "keep-subtabs-strip-slot")?.node;
    subView.scroll._mockOffset = { x: 0, y: 0 };
    slotAfterAuto._meta.handlers.hover(true, healCx);
    assert.ok(
      hoverHealCalls >= 1,
      "hovering keep-subtabs-strip-slot refreshes overflow controls after late offset change"
    );

    // Switching parent tab uses distinct subtab-slot IDs per (tab.id, child.address)
    host.spaces = [
      {
        id: "mbp/sp1",
        name: "herdr-keep",
        folder: "/work/repo",
        machine: "mbp",
        active: true,
        tabs: [
          { id: "mbp/tb-wt", name: "Main", active: false },
          { id: "mbp/tb-wt-2", name: "Second", active: true },
        ],
      },
    ];
    host.panes = [{ tab: "mbp/tb-wt-2", pane: "mbp/p2", terminal: "mbp/t-lead-2", cwd: "/work/repo", focused: true }];
    host.terminals = [
      { address: "mbp/t-lead-2", state: "running", status: "idle", cwd: "/work/repo" },
      ...wtNames.map((name, i) => ({
        address: `mbp/t-alt-${i + 1}`,
        parent: "mbp/t-lead-2",
        name,
        title: name,
        cwd: `/work/repo/.worktrees/${name}`,
        branch: name,
        isCrossWorktree: true,
        state: "running",
        status: "working",
      })),
    ];
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt-2", pane: "mbp/p2", shown: null };
    const treeTab2Init = subView.render(subCx);
    findById(treeTab2Init, "keep-subtabs-strip-slot")?.node?._meta?.handlers?.size_change(
      { width: 240, height: 34 },
      subCx
    );
    for (let i = 0; i < sampleWidths.length; i++) {
      const altSlot = findById(treeTab2Init, `subtab-slot-mbp/tb-wt-2::mbp/t-alt-${i + 1}`)?.node;
      assert.ok(altSlot, `new parent tab renders distinct measurement ID subtab-slot-mbp/tb-wt-2::mbp/t-alt-${i + 1}`);
      altSlot._meta.handlers.size_change({ width: sampleWidths[i], height: 34 }, subCx);
    }
    subView.scroll._mockViewportSize = { width: 240, height: 34 };
    subView.scroll._mockOffset = { x: 0, y: 0 };
    const treeTab2Ov = subView.render(subCx);
    const ovCountNode = findById(treeTab2Ov, "subtabs-overflow-count")?.node;
    assert.deepEqual(collectText(ovCountNode), ["+1"], "new parent tab populates fresh per-child measurements cleanly");
    assert.equal(ovCountNode?._meta?.props?.rounded, 2, "Option B: subtabs-overflow-count uses rounded(2)");
    assert.equal(
      "border_1" in (ovCountNode?._meta?.props || {}),
      false,
      "Option B: subtabs-overflow-count omits border_1"
    );
    subView.scroll.scrollToCalls.length = 0;
    clickElement(treeTab2Ov, "subtabs-scroll-right");
    assert.equal(subView.scroll.scrollToCalls.at(-1), 5, "stepScroll(1) jumps to index 5 on switched parent tab");

    host.spaces = [
      {
        id: "mbp/sp1",
        name: "herdr-keep",
        folder: "/work/repo",
        machine: "mbp",
        active: true,
        tabs: [{ id: "mbp/tb-wt", name: "Main", active: true }],
      },
    ];
    host.panes = [{ tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true }];
    host.terminals = [
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
      ...wtNames.map((name, i) => ({
        address: `mbp/t-sub-${i + 1}`,
        parent: "mbp/t-lead",
        name,
        title: name,
        cwd: `/work/repo/.worktrees/${name}`,
        branch: i === 0 ? "feat/custom-ctx" : name,
        isCrossWorktree: true,
        state: "running",
        status: "working",
        program: { key: "agy", name: "Antigravity", shell: false, agent: true },
      })),
    ];
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };

    // keep-header syncSig reacts to sub-tabs.hidden flip & child termState transition
    host.layout = {
      id: "root",
      children: [
        { id: "sidebar", hidden: false, px: 300 },
        { id: "banner", hidden: true },
        { id: "sub-tabs", hidden: true },
        { id: "panel", hidden: true },
      ],
    };
    core.mutateState((d) => {
      d.sessions = {
        "mbp/tb-wt": mkSessionView({
          id: "mbp/tb-wt",
          spaceId: "sp1",
          machine: "mbp",
          ownActivity: "idle",
          effectiveActivity: "working",
          isWorkingEffective: false,
          shelf: "active",
          children: {
            total: 1,
            working: 1,
            attention: 0,
            failed: 0,
            done: 0,
            idle: 0,
            hasActive: true,
            hasCrossProject: false,
            items: [{ address: "mbp/t-sub-1", status: "working", termState: "running" }],
          },
        }),
      };
    });
    const { view: hdrView, cx: hdrCx } = mountView("keep-header");
    host.runs.length = 0;
    hdrView.render(hdrCx);
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "sub-tabs"),
      "keep-header initial render shows sub-tabs when hidden=true"
    );

    // Simulate layout node staying hidden without state changing: syncSig detects subTabsNode.hidden!
    host.runs.length = 0;
    hdrView.render(hdrCx);
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "sub-tabs"),
      "keep-header syncSig re-runs syncHostChrome when sub-tabs.hidden remains true"
    );

    // Now set sub-tabs.hidden = false, clear shown, and mark child termState = "finished"
    host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };
    host.layout.children[2].hidden = false;
    host.terminals = [{ address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" }];
    hdrView.render(hdrCx);
    host.runs.length = 0;
    core.mutateState((d) => {
      d.sessions["mbp/tb-wt"].children.items[0].termState = "finished";
    });
    hdrView.render(hdrCx);
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "sub-tabs"),
      "keep-header syncSig detects child termState transition to finished and hides sub-tabs"
    );

    // Switching spaces with identical bare focused().tab ("tb-wt") & per-space tb.active triggers keep-header syncSig
    core.mutateState((d) => {
      d.sessions["mbp/tb-wt"].children.items[0].termState = "running";
    });
    host.spaces = [
      {
        id: "sp-local",
        name: "local",
        folder: "/tmp/local",
        machine: null,
        active: true,
        tabs: [{ id: "tb-wt", name: "Local", active: true }],
      },
      {
        id: "mbp/sp1",
        name: "herdr-keep",
        folder: "/work/repo",
        machine: "mbp",
        active: false,
        tabs: [{ id: "mbp/tb-wt", name: "Main", active: true }],
      },
    ];
    host.panes = [
      { tab: "tb-wt", pane: "p-loc", terminal: "t-loc", cwd: "/tmp/local" },
      { tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true },
    ];
    host.terminals = [
      { address: "t-loc", state: "running", status: "idle", cwd: "/tmp/local" },
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
    ];
    host.layout.children[2].hidden = true;
    host.focused = { space: "sp-local", tab: "tb-wt", pane: "p-loc", shown: null };
    host.runs.length = 0;
    hdrView.render(hdrCx);
    assert.equal(
      host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "sub-tabs"),
      false,
      "local bare focus leaves sub-tabs hidden when local tab has no children"
    );
    host.spaces[0].active = false;
    host.spaces[1].active = true;
    host.focused = { space: "mbp/sp1", tab: "tb-wt", pane: "mbp/p1", shown: null };
    host.runs.length = 0;
    hdrView.render(hdrCx);
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "sub-tabs"),
      "keep-header syncSig shows sub-tabs on space switch with identical bare focused().tab and constant sub-tabs.hidden"
    );

    subView.close?.();
    hdrView.close?.();
    console.log("PASS (20): remote 6-child subtabs, wheel scroll, scroll_to_item & keep-header syncSig");
  } finally {
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.spaces = savedSpaces;
    host.panes = savedPanes;
    host.terminals = savedTerminals;
    host.focused = savedFocused;
    host.layout = savedLayout;
    core.mutateState((d) => {
      delete d.sessions["mbp/tb-wt"];
    });
  }
}

// --- (21) Option B Carbon-Style UI consistency & keep-pane mod ---
{
  const savedSpaces = host.spaces;
  const savedPanes = host.panes;
  const savedFocused = { ...host.focused };
  try {
    const c = core.C();

    // 1. zedPill uses 2px micro-rounding (sm & xs), optional maxW truncation, stop_propagation; zedSwitch preserves full pill
    const pillEl = core.zedPill(c, { id: "optb-pill", label: "PR #1", tone: "done" });
    assert.equal(pillEl._meta.props.rounded, 2, "Option B: zedPill uses rounded(2)");
    let pillClicked = false;
    const xsPill = core.zedPill(c, {
      id: "optb-pill-xs",
      label: "feature/very-long-branch",
      tone: "accent",
      size: "xs",
      maxW: 96,
      fontWeight: "semibold",
      onClick: () => {
        pillClicked = true;
      },
    });
    assert.equal(xsPill._meta.props.rounded, 2, "Option B: zedPill size=xs uses rounded(2)");
    assert.equal(xsPill._meta.props.h, 18, "Option B: zedPill size=xs uses h(18)");
    assert.equal(
      xsPill._meta.children[0]?._meta?.props?.max_w,
      96,
      "Option B: zedPill forwards maxW to child max_w(96)"
    );
    assert.ok(
      "overflow_hidden" in (xsPill._meta.children[0]?._meta?.props || {}),
      "Option B: zedPill maxW child truncates overflow"
    );
    const xsClickCx = makeCx();
    xsPill._meta.handlers.click({}, xsClickCx);
    assert.equal(pillClicked, true, "zedPill onClick fires");
    assert.equal(xsClickCx._stopped, true, "zedPill onClick calls cx.stop_propagation()");
    const raisedDonePill = core.zedPill(c, { label: "main", tone: "done", surface: "raised", size: "xs" });
    assert.equal(raisedDonePill._meta.props.bg, c.raised, "Option B: zedPill surface=raised uses c.raised fill");
    const swEl = core.zedSwitch(c, "optb-sw", true, () => {});
    assert.ok("rounded_full" in swEl._meta.props, "Option B: zedSwitch preserves rounded_full");

    // 1b. zedInputBar, zedInputField & trackInputFocus Option B invariants
    const barCx = makeCx();
    const barInput = core.trackInputFocus(gpuiBaseMock.InputState.new(barCx, {}), {
      onFocus: () => {},
    });
    assert.equal(core.isInputFocused(barInput), false);
    const barUnfocused = core.zedInputBar(c, {
      id: "optb-bar",
      input: barInput,
      cx: barCx,
      leading: gpuiKitMock.div().id("optb-lead"),
      trailing: [null, false, gpuiKitMock.div().id("optb-trail")],
    });
    assert.equal(barUnfocused._meta.props.rounded, 0, "zedInputBar uses 0px square corners");
    assert.equal(barUnfocused._meta.props.bg, c.inputBg, "unfocused zedInputBar uses tonal c.inputBg");
    assert.equal("border_1" in barUnfocused._meta.props, false, "unfocused zedInputBar omits 1px box border");
    assert.equal("border_b" in barUnfocused._meta.props, false, "unfocused zedInputBar omits bottom focus border");
    assert.ok(findById(barUnfocused, "optb-lead"), "zedInputBar renders leading slot");
    assert.ok(findById(barUnfocused, "optb-trail"), "zedInputBar renders truthy trailing items");

    let notifyCount = 0;
    const focusCx = { ...makeCx(), notify: () => notifyCount++ };
    barInput.emit("focus", {}, focusCx);
    assert.equal(core.isInputFocused(barInput), true, "trackInputFocus flips focused true on focus");
    assert.equal(notifyCount, 1, "trackInputFocus notifies by default on focus");
    const barFocused = core.zedInputBar(c, {
      id: "optb-bar",
      input: barInput,
      cx: focusCx,
      focused: core.isInputFocused(barInput),
    });
    assert.equal(barFocused._meta.props.border_b, 2, "focused zedInputBar draws 2px bottom ring border");
    barInput.emit("blur", {}, focusCx);
    assert.equal(core.isInputFocused(barInput), false, "trackInputFocus flips focused false on blur");
    assert.equal(notifyCount, 2, "trackInputFocus notifies by default on blur");
    const barInvalid = core.zedInputBar(c, {
      id: "optb-bar-err",
      input: barInput,
      cx: barCx,
      invalid: true,
    });
    assert.equal(barInvalid._meta.props.border_b, 2, "invalid zedInputBar draws 2px bottom border");
    assert.equal(barInvalid._meta.props.bg, c.errorSurface, "invalid zedInputBar uses errorSurface bg");
    assert.equal(barInvalid._meta.props.border_color, c.error, "invalid zedInputBar sets error border_color");
    barInput.release();

    const silentInput = core.trackInputFocus(gpuiBaseMock.InputState.new(barCx, {}), { notify: false });
    let silentNotified = 0;
    const silentCx = { ...makeCx(), notify: () => silentNotified++ };
    silentInput.emit("focus", {}, silentCx);
    assert.equal(silentNotified, 0, "trackInputFocus({ notify: false }) suppresses cx.notify()");
    const fieldDefault = core.zedInputField(c, silentInput, silentCx, {
      focused: core.isInputFocused(silentInput),
    });
    assert.equal(fieldDefault._meta.props.rounded, 0, "zedInputField uses rounded(0)");
    assert.equal(fieldDefault._meta.props.bg, c.inputBg, "zedInputField uses tonal c.inputBg");
    assert.equal(fieldDefault._meta.props.border_b, 2, "focused zedInputField draws 2px bottom focus border");
    const fieldQuiet = core.zedInputField(c, silentInput, silentCx, { quiet: true, focused: false });
    assert.equal(fieldQuiet._meta.props.bg, "#00000000", "quiet unfocused zedInputField uses transparent bg");
    assert.equal("border_b" in fieldQuiet._meta.props, false, "quiet unfocused zedInputField omits border_b");
    silentInput.release();

    // 2. zedPopupFrame uses 0px corners, border_1, and top rim highlight (in all 3 popup mods)
    for (const [modName, frameId, viewProps] of [
      ["keep-project-filter", "keep-project-filter-popup", {}],
      ["keep-snooze", "keep-snooze-popup", { tabId: "t1" }],
      ["keep-handoff", "keep-handoff-popup", { tabId: "t1" }],
      ["keep-context-menu", "keep-context-menu-popup", { tabId: "t1" }],
    ]) {
      const { view, cx } = mountView(modName, viewProps);
      const tree = view.render(cx);
      const frame = findById(tree, frameId)?.node;
      assert.ok(frame, `Option B: ${modName} renders ${frameId}`);
      assert.equal(frame._meta.props.rounded, 0, `Option B: ${modName} renders ${frameId} with 0px corners`);
      assert.ok("border_1" in frame._meta.props, `Option B: ${frameId} draws crisp 1px outer float border`);
      view.close?.();
    }

    // 3. keep-new-project checkbox uses 0px corners; scratch pill in keep-new-thread uses rounded(2)
    const { view: npOptBView, cx: npOptBCx } = mountView("keep-new-project", {});
    const npOptBTree = npOptBView.render(npOptBCx);
    const chkRow = findById(npOptBTree, "np-open-tab")?.node;
    const chkBox = chkRow?._meta?.children?.[0];
    assert.equal(chkBox?._meta?.props?.rounded, 0, "Option B: np-open-tab checkbox uses rounded(0)");
    npOptBView.close?.();

    const { view: ntOptBView, cx: ntOptBCx } = mountView("keep-new-thread", {});
    const ntOptBTree = ntOptBView.render(ntOptBCx);
    let scratchPillRounded = null;
    walkTree(ntOptBTree, (n) => {
      const txt = collectText(n).join("");
      if (txt === core.t("newThread.scratchPill") && n._meta?.props?.rounded === 2) {
        scratchPillRounded = n._meta.props.rounded;
      }
    });
    assert.equal(scratchPillRounded, 2, "Option B: keep-new-thread scratch tag uses zedPill rounded(2)");
    ntOptBView.close?.();

    // 4. keep-header state track & winControls use 0px; startRename focuses hdr-rename-wrap with border_b(2)
    const savedWin = host.window;
    host.window = { ...host.window, platform: "linux", buttons: true, maximized: false };
    const { view: hdrOptBView, cx: hdrOptBCx } = mountView("keep-header", {});
    const hdrOptBTree = hdrOptBView.render(hdrOptBCx);
    const stateTrack = findById(hdrOptBTree, "hdr-state-track")?.node;
    assert.equal(stateTrack?._meta?.props?.rounded, 0, "Option B: hdr-state-track uses rounded(0)");
    assert.equal("border_1" in (stateTrack?._meta?.props || {}), false, "Option B: hdr-state-track omits border_1");
    assert.equal(
      findById(hdrOptBTree, "hdr-win-min")?.node?._meta?.props?.rounded,
      0,
      "Option B: hdr-win-min rounded(0)"
    );
    assert.equal(
      findById(hdrOptBTree, "hdr-win-max")?.node?._meta?.props?.rounded,
      0,
      "Option B: hdr-win-max rounded(0)"
    );
    hdrOptBView.startRename(savedFocused.tab || "tb1", hdrOptBCx);
    const hdrRenameWrap = findById(hdrOptBView.render(hdrOptBCx), "hdr-rename-wrap")?.node;
    assert.equal(
      hdrRenameWrap?._meta?.props?.border_b,
      2,
      "Option B: hdr-rename-wrap draws 2px bottom focus ring via trackInputFocus"
    );
    hdrOptBView._renameInput.emit("blur", {}, hdrOptBCx);
    const hdrRenameBlurred = findById(hdrOptBView.render(hdrOptBCx), "hdr-rename-wrap")?.node;
    assert.equal(
      "border_b" in (hdrRenameBlurred?._meta?.props || {}),
      false,
      "Option B: blurring hdr-rename-wrap removes bottom focus ring via trackInputFocus"
    );
    hdrOptBView._renameInput.emit("focus", {}, hdrOptBCx);
    const hdrRenameRefocused = findById(hdrOptBView.render(hdrOptBCx), "hdr-rename-wrap")?.node;
    assert.equal(
      hdrRenameRefocused?._meta?.props?.border_b,
      2,
      "Option B: refocusing hdr-rename-wrap restores bottom focus ring via trackInputFocus"
    );
    hdrOptBView.close?.();
    host.window = savedWin;

    // 5. keep-toast omits redundant inner border_1, uses rounded(0) Copy button & rounded_full avatar dot
    const { view: ktOptBView, cx: ktOptBCx } = mountView("keep-toast", {
      overlay: "ov-toast-optb",
      title: "Login",
      body: "gpu-box needs login; run hc machine login gpu-box",
    });
    const ktOptBTree = ktOptBView.render(ktOptBCx);
    const ktRoot = findById(ktOptBTree, "keep-toast")?.node;
    assert.equal("border_1" in (ktRoot?._meta?.props || {}), false, "Option B: keep-toast removes inner border_1");
    const copyBtn = findById(ktOptBTree, "toast-login-copy")?.node;
    assert.equal(copyBtn?._meta?.props?.rounded, 0, "Option B: toast-login-copy uses zedBtn rounded(0)");
    ktOptBView.close?.();

    const { view: ktDotView, cx: ktDotCx } = mountView("keep-toast", {
      overlay: "ov-toast-dot",
      title: "Alpha",
      body: "alpha / 1",
      level: "done",
      action: { name: "agent.focus", args: { terminal: "term1" } },
    });
    const ktDotIcon = findById(ktDotView.render(ktDotCx), "toast-agent-icon")?.node;
    const ktStatusDot = ktDotIcon?._meta?.children?.[1];
    assert.ok(
      "rounded_full" in (ktStatusDot?._meta?.props || {}),
      "Option B: keep-toast session avatar status dot uses rounded_full"
    );
    ktDotView.close?.();

    // 5b. keep-sidebar Needs Attention settles preserve 0px square action button while woke pill uses rounded(2)
    seedWorkspace();
    host.panes = host.panes.map((p) => (p.tab === "tb1" || p.tab === "tb2" ? { ...p, status: "idle" } : p));
    host.terminals = host.terminals.map((tm) =>
      tm.address === "term1" || tm.address === "term2" ? { ...tm, status: "idle" } : tm
    );
    host.agents = host.agents.map((ag) =>
      ag.address === "term1" || ag.address === "term2" ? { ...ag, status: "idle" } : ag
    );
    core.updateSettings({ uxGroupAttention: true, uxGroupBy: "project" });
    core.mutateState((d) => {
      d.ui.projectFilter = null;
      d.ui.collapsedSections = {};
      d.sessions.tb1 = patchSessionView(d.sessions.tb1 || { id: "tb1", spaceId: "sp1" }, {
        ownActivity: "idle",
        shelf: "active",
        snoozedUntil: null,
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
      });
      d.sessions.tb2 = patchSessionView(d.sessions.tb2 || { id: "tb2", spaceId: "sp1" }, {
        ownActivity: "completed",
        unread: true,
        shelf: "active",
        snoozedUntil: null,
        wake: null,
      });
    });
    const { view: sbOptBView, cx: sbOptBCx } = mountView("keep-sidebar");
    sbOptBView._modelCache = null;
    const sbOptBTree = sbOptBView.render(sbOptBCx);
    const wokePill = findById(sbOptBTree, "ra-woke-tb1")?.node;
    assert.equal(wokePill?._meta?.props?.rounded, 2, "Option B: woke badge uses zedPill rounded(2)");
    const attnSettleBtn = findById(sbOptBTree, "ra-attn-stl-tb2")?.node;
    assert.ok(attnSettleBtn, "Needs Attention renders ra-attn-stl-tb2");
    assert.equal(
      attnSettleBtn?._meta?.props?.rounded,
      undefined,
      "Option B: Needs Attention Settle action button stays 0px square"
    );
    sbOptBView.close?.();

    // 5c. Working / urgent threads with preserved TimerExpired wake mask woke pill & blocked highlight (1A)
    const savedFocused5c = host.focused;
    host.focused = { ...savedFocused5c, tab: "tb-other" };
    host.panes = host.panes.map((p) => {
      if (p.tab === "tb1") return { ...p, status: "working" };
      if (p.tab === "tb2") return { ...p, status: "blocked" };
      return p;
    });
    host.terminals = host.terminals.map((tm) => {
      if (tm.address === "term1") return { ...tm, status: "working" };
      if (tm.address === "term2") return { ...tm, status: "blocked", status_kind: "permission" };
      return tm;
    });
    host.agents = host.agents.map((ag) => {
      if (ag.address === "term1") return { ...ag, status: "working" };
      if (ag.address === "term2") return { ...ag, status: "blocked" };
      return ag;
    });
    core.mutateState((d) => {
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
        ownActivity: "working",
        isWorkingEffective: true,
        workingSince: Date.now() - 5000,
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
        primaryAttention: null,
      });
      d.sessions.tb2 = patchSessionView(d.sessions.tb2, {
        ownActivity: "pending_approval",
        isWorkingEffective: false,
        unread: false,
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
      });
    });
    const { view: sbPriorityView, cx: sbPriorityCx } = mountView("keep-sidebar");
    sbPriorityView._modelCache = null;
    const sbPriorityTree = sbPriorityView.render(sbPriorityCx);
    assert.equal(
      findById(sbPriorityTree, "ra-woke-tb1")?.node ?? null,
      null,
      "working thread with wake does not show woke pill"
    );
    assert.equal(
      findById(sbPriorityTree, "ra-woke-tb2")?.node ?? null,
      null,
      "pending_approval thread with wake shows Approve instead of woke pill"
    );
    const tb1Row = findById(sbPriorityTree, "th-item-tb1")?.node;
    assert.equal(
      tb1Row?._meta?.props?.bg,
      "#00000000",
      "working thread with wake does not paint blockedSurface highlight"
    );
    assert.ok(
      collectText(findById(sbPriorityTree, "th-item-tb2")?.node).includes("Approve"),
      "pending_approval thread with wake renders Approve badge"
    );
    sbPriorityView.close?.();

    // Also verify failed thread with preserved TimerExpired wake renders Fail instead of woke pill
    host.panes = host.panes.map((p) => (p.tab === "tb2" ? { ...p, status: "error" } : p));
    host.terminals = host.terminals.map((tm) =>
      tm.address === "term2" ? { ...tm, status: "error", status_kind: null } : tm
    );
    host.agents = host.agents.map((ag) => (ag.address === "term2" ? { ...ag, status: "error" } : ag));
    core.mutateState((d) => {
      d.sessions.tb2 = patchSessionView(d.sessions.tb2, {
        ownActivity: "failed",
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
      });
    });
    const { view: sbFailView, cx: sbFailCx } = mountView("keep-sidebar");
    sbFailView._modelCache = null;
    const sbFailTree = sbFailView.render(sbFailCx);
    assert.equal(
      findById(sbFailTree, "ra-woke-tb2")?.node ?? null,
      null,
      "failed thread with wake shows Fail instead of woke pill"
    );
    assert.ok(
      collectText(findById(sbFailTree, "th-item-tb2")?.node).includes("Fail"),
      "failed thread with wake renders Fail badge"
    );
    sbFailView.close?.();
    host.focused = savedFocused5c;

    // 6. keep-context-menu cleanup policy segments omit border_1 and thread rename uses border_b(2)
    const { view: cmProjView, cx: cmProjCx } = mountView("keep-context-menu", {
      mode: "project",
      projectKey: "/tmp/proj-a",
      projectName: "proj-a",
      folder: "/tmp/proj-a",
    });
    const cmProjTree = cmProjView.render(cmProjCx);
    for (const optId of ["inherit", "off", "custom"]) {
      const segNode = findById(cmProjTree, `cm-proj-cl-${optId}`)?.node;
      assert.ok(segNode, `cm-proj-cl-${optId} renders`);
      assert.equal("border_1" in segNode._meta.props, false, `Option B: cm-proj-cl-${optId} omits border_1`);
    }
    cmProjView.close?.();

    const { view: cmThView, cx: cmThCx } = mountView("keep-context-menu", { tabId: "t1" });
    cmThView.startThreadRename(cmThCx);
    const renameBar = findById(cmThView.render(cmThCx), "cm-thread-rename-bar")?.node;
    assert.equal(renameBar?._meta?.props?.border_b, 2, "Option B: cm-thread-rename-bar uses 2px bottom focus border");
    assert.equal("border_1" in (renameBar?._meta?.props || {}), false, "Option B: cm-thread-rename-bar omits border_1");
    cmThView.close?.();

    // 7. keep-pane renders 0px pane header buttons, 2px Needs you pill, & routes pane actions
    host.panes = [
      {
        pane: "pane-optb",
        terminal: "term1",
        tab: "t1",
        title: "shell",
        name: "Claude",
        cwd: "/tmp/proj-a",
        branch: "main",
        status: "blocked",
        app: "claude",
        program: { name: "Claude", icon: "mods/keep-sidebar/icons/harness-claude.svg", tint: true },
        focused: true,
        zoomed: false,
      },
    ];
    host.runs.length = 0;
    const { view: paneView, cx: paneCx } = mountView("keep-pane", { pane: "pane-optb", terminal: "term1" });
    const paneHeadInitial = paneView.render(paneCx);
    assert.ok(findById(paneHeadInitial, "pane-head-pane-optb"), "keep-pane renders pane header");
    const blockedBadge = findById(paneHeadInitial, "pane-blocked-pane-optb")?.node;
    assert.equal(blockedBadge?._meta?.props?.rounded, 2, "Option B: keep-pane blocked badge uses rounded(2)");
    paneHeadInitial._meta.handlers.hover?.(true, paneCx);
    const paneHeadHovered = paneView.render(paneCx);
    for (const btnId of ["ph-r-pane-optb", "ph-d-pane-optb", "ph-z-pane-optb", "ph-x-pane-optb"]) {
      const btn = findById(paneHeadHovered, btnId)?.node;
      assert.ok(btn, `keep-pane hovered shows ${btnId}`);
      assert.equal(btn._meta.props.rounded, 0, `Option B: ${btnId} uses rounded(0)`);
    }
    clickElement(paneHeadHovered, "ph-r-pane-optb");
    clickElement(paneHeadHovered, "ph-z-pane-optb");
    clickElement(paneHeadHovered, "ph-x-pane-optb");
    assert.ok(host.runs.some((r) => r.cmd === "pane.split" && r.args?.pane === "pane-optb"));
    assert.ok(host.runs.some((r) => r.cmd === "pane.zoom" && r.args?.pane === "pane-optb"));
    assert.ok(host.runs.some((r) => r.cmd === "pane.close" && r.args?.pane === "pane-optb"));
    paneView.close?.();

    console.log("PASS (21): Option B 0px structure, 2px zedPill, input primitives, toast/menu cleanup, and keep-pane");
  } finally {
    host.spaces = savedSpaces;
    host.panes = savedPanes;
    host.focused = savedFocused;
  }
}

// --- (22) keep-project-home, multi-machine pickers, branch-before-machine tags & baseRef launch ---
{
  const savedSpaces = host.spaces;
  const savedPanes = host.panes;
  const savedTerminals = host.terminals;
  const savedFocused = host.focused;
  const origWs = host.wsMockActive;
  const origRpcHandler = host.rpcHandler;
  const phRpcCalls = [];

  try {
    core.stopDaemonSync({ disconnect: true });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      phRpcCalls.push({ method, params });
      if (method === "fs.branches") {
        return {
          ok: true,
          isGit: true,
          current: "main",
          upstreamDefault: "upstream/main",
          upstreamDefaultRef: "refs/remotes/upstream/main",
          supportsBaseRef: true,
          repoIdentity: "github.com/acme/api",
          branches: [
            {
              name: "upstream/main",
              shortName: "main",
              ref: "refs/remotes/upstream/main",
              remote: "upstream",
              kind: "remote",
              isDefault: true,
              committerDate: 1700000000,
            },
            {
              name: "origin/main",
              shortName: "main",
              ref: "refs/remotes/origin/main",
              remote: "origin",
              kind: "remote",
              committerDate: 1699999000,
            },
            {
              name: "feat/existing",
              shortName: "feat/existing",
              ref: "refs/heads/feat/existing",
              kind: "local",
              checkedOutIn: "/Users/tester/acme/.worktrees/wt-1",
              committerDate: 1699998000,
            },
          ],
          worktrees: [{ path: "/Users/tester/acme/.worktrees/wt-1", branch: "feat/existing" }],
        };
      }
      if (method === "protocol.describe") {
        return {
          schema_version: 2,
          methods: ["state.snapshot", "fs.branches", "git.fetch", "workspace.prepare_thread"],
        };
      }
      if (method === "git.fetch") {
        return { ok: true };
      }
      if (method === "workspace.prepare_thread") {
        return { ok: true, cwd: "/Users/tester/acme/.worktrees/ph-test", branch: params.name, argv: ["claude"] };
      }
      if (method === "thread.resume_or_new" || method === "space.new") {
        return { ok: true };
      }
      return {};
    };

    core.mutateState((d) => {
      d.machines = {
        ...d.machines,
        "core-local": { core_id: "core-local", machine: null, head_seq: 1 },
        "core-gpu": { core_id: "core-gpu", machine: "gpu-box", head_seq: 1 },
      };
      d.peers = [{ name: "gpu-box", core_id: "core-gpu", connected: false }];
      d.gitCache = {
        ...(d.gitCache || {}),
        "local::/Users/tester/acme": {
          isGit: true,
          branch: "main",
          dirty: true,
          repoIdentity: "github.com/acme/api",
          remoteUrl: "https://github.com/acme/api.git",
          remoteForge: "github",
          remoteSlug: "acme/api",
          defaultBranch: "upstream/main",
        },
        "gpu-box::/srv/acme": {
          isGit: true,
          branch: "feat/gpu",
          repoIdentity: "github.com/acme/api",
          remoteUrl: "https://github.com/acme/api.git",
          remoteForge: "github",
          remoteSlug: "acme/api",
          defaultBranch: "upstream/main",
        },
      };
    });
    host.spaces = [
      {
        id: "sp-acme-loc",
        name: "acme-api",
        folder: "/Users/tester/acme",
        machine: null,
        tabs: [{ id: "tb-acme-1", name: "API fix" }],
      },
      {
        id: "sp-acme-wt",
        name: "acme-api",
        folder: "/Users/tester/acme/.worktrees/wt-1",
        machine: null,
        tabs: [{ id: "tb-acme-wt", name: "WT thread" }],
      },
      { id: "gpu/sp-acme-rem", name: "acme-api", folder: "/srv/acme", machine: "gpu-box", tabs: [] },
    ];

    const unified = core.getUnifiedProjects(core.getState(), host.spaces, core.getSettings());
    const acmeProj = unified.find((u) => u.repoIdentity === "github.com/acme/api");
    assert.ok(acmeProj && acmeProj.bindings.length === 2, "(22): unified multi-machine project built");

    // keep-project-filter pf-home-* opens Project Home
    const { view: pfView, cx: pfCx, props: pfProps } = mountView("keep-project-filter", {});
    const pfTree = pfView.render(pfCx);
    const homeBtnId = collectIds(pfTree).find((id) => id.startsWith("pf-home-"));
    assert.ok(homeBtnId, "(22): keep-project-filter renders pf-home-* button");
    clickElement(pfTree, homeBtnId);
    assert.equal(core.isProjectHomeOpen(), true, "(22): pf-home-* opens Project Home");
    assert.ok(host.closedOverlays.includes(pfProps.overlay), "(22): pf-home-* closes filter popover");
    pfView.close?.();

    // Mount Project Home pointing to offline gpu-box binding explicitly, verify zero-shift offline notice + switch to online local host
    core.openProjectHome(acmeProj.projectId, { bindingKey: "gpu-box::/srv/acme" });
    const { view: phView, cx: phCx } = mountView("keep-project-home", {});
    let phTree = phView.render(phCx);
    assert.ok(
      collectIds(phTree).includes("ph-offline-switch"),
      "(22): offline binding renders ph-offline-switch without shifting controls"
    );
    clickElement(phTree, "ph-offline-switch");
    assert.equal(
      core.getState().ui.projectHomeBindingKey,
      "local::/Users/tester/acme",
      "(22): ph-offline-switch switches to online local binding"
    );

    await flushAsync();
    phTree = phView.render(phCx);
    clickElement(phTree, "ph-mode-worktree");
    assert.equal(
      core.getRememberedWorktreeMode(null, "/Users/tester/acme"),
      "worktree",
      "(22): ph-mode-worktree saves per-binding worktree mode"
    );

    clickElement(phView.render(phCx), "ph-trigger-base");
    phTree = phView.render(phCx);
    assert.ok(
      collectIds(phTree).includes("ph-base-fetch"),
      "(22): ph-trigger-base opens base branch popover with fetch button"
    );
    clickElement(phTree, "ph-base-fetch");
    await flushAsync();
    assert.ok(
      phRpcCalls.some((c) => c.method === "git.fetch"),
      "(22): ph-base-fetch invokes git.fetch RPC"
    );

    clickElement(phView.render(phCx), "ph-base-origin/main");
    phView.branchInput.set_value("feat/ph-launch");
    clickElement(phView.render(phCx), "ph-cta-start");
    await flushAsync();
    const prepCall = phRpcCalls.find((c) => c.method === "workspace.prepare_thread");
    assert.ok(prepCall, "(22): ph-cta-start invokes workspace.prepare_thread");
    assert.equal(
      prepCall.params?.base_ref,
      "refs/remotes/origin/main",
      "(22): Project Home passes full ref for explicit pick"
    );

    // Existing checked-out worktree attaches in worktree folder instead of rejecting
    core.openProjectHome(acmeProj.projectId, { bindingKey: "local::/Users/tester/acme" });
    phRpcCalls.length = 0;
    phView.branchInput.set_value("feat/existing");
    clickElement(phView.render(phCx), "ph-cta-start");
    await flushAsync();
    const attachCall = phRpcCalls.find((c) => c.method === "workspace.prepare_thread");
    assert.equal(attachCall?.params?.folder, "/Users/tester/acme/.worktrees/wt-1");
    assert.equal(attachCall?.params?.worktree_mode, "local");

    // Linked worktree threads belong to local::/Users/tester/acme binding (no phantom extra host)
    const buckets = phView.projectThreadBuckets(acmeProj);
    assert.equal(
      buckets.hasMultiHostThreads,
      false,
      "(22): worktrees on local machine count as 1 host, not multi-host"
    );

    // Fixed geometry invariants across online/offline/mode switches
    const rowH = findById(phTree, "ph-input-row")?.node?._meta?.props?.h;
    assert.equal(rowH, 34, "(22): ph-input-row maintains fixed h=34px");

    phView.close?.();
    core.closeProjectHome();

    // Legacy binding projectFilter normalizes cleanly to unified remote project in sidebar
    const legacyBindingFilter =
      acmeProj.memberKeys?.find((k) => k !== acmeProj.projectId) || acmeProj.bindings?.[0]?.projectKey;
    assert.ok(legacyBindingFilter, "(22): acmeProj has a legacy member key for alias filter test");
    core.setUi({ projectFilter: legacyBindingFilter });
    const { view: sbFiltView, cx: sbFiltCx } = mountView("keep-sidebar", {});
    const sbFiltText = collectText(sbFiltView.render(sbFiltCx)).join(" ");
    assert.ok(sbFiltText.includes("API fix"), "(22): legacy binding filter key still matches unified project rows");
    sbFiltView.close?.();
    core.setUi({ projectFilter: null });

    // toggleRightPanel(null) closes an open Files tab instead of switching to Diff
    host.runs.length = 0;
    host.layout.children.find((c) => c.id === "panel").hidden = false;
    host.layout.children.find((c) => c.id === "panel").children[0].active = "files";
    core.updateSettings({ rightPanelTab: "diff" });
    core.toggleRightPanel(null);
    assert.ok(host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "panel"));
    host.layout.children.find((c) => c.id === "panel").hidden = true;
    host.layout.children.find((c) => c.id === "panel").children[0].active = "diff";

    // keep-new-thread renders branch BEFORE host count pill in right-hand row tags
    const { view: ntView, cx: ntCx } = mountView("keep-new-thread", {});
    const ntTree = ntView.render(ntCx);
    const acmeRow =
      findById(ntTree, `nt-pr-${acmeProj.projectId}`)?.node ||
      findById(ntTree, `nt-pr-${acmeProj.memberKeys[0]}`)?.node ||
      findById(ntTree, `nt-pr-${acmeProj.bindings[0].projectKey}`)?.node;
    assert.ok(acmeRow, "(22): keep-new-thread renders acme project row");
    const rowTexts = collectText(acmeRow).join(" | ");
    const brPos = rowTexts.indexOf("main");
    const hostPos = Math.max(rowTexts.indexOf("hosts"), rowTexts.indexOf("호스트"));
    assert.ok(brPos >= 0 && hostPos > brPos, `(22): keep-new-thread places git branch before host badge (${rowTexts})`);
    ntView.close?.();

    console.log(
      "PASS (22): keep-project-home (multi-machine, offline recovery, fetch, base_ref, 0 leaks) & keep-new-thread branch-first order"
    );
  } finally {
    core.closeProjectHome();
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = origWs;
    host.rpcHandler = origRpcHandler;
    host.spaces = savedSpaces;
    host.panes = savedPanes;
    host.terminals = savedTerminals;
    host.focused = savedFocused;
  }
}

assert.equal(
  stats.inputReleased,
  stats.inputCreated,
  `Leaked InputState after (21): created=${stats.inputCreated} released=${stats.inputReleased}`
);
assert.equal(
  stats.editorReleased,
  stats.editorCreated,
  `Leaked EditorState after (21): created=${stats.editorCreated} released=${stats.editorReleased}`
);
assert.equal(
  stats.focusReleased,
  stats.focusCreated,
  `Leaked FocusHandle after (21): created=${stats.focusCreated} released=${stats.focusReleased}`
);
assert.equal(
  stats.watchCanceled,
  stats.watchCreated,
  `Leaked watchFolder after (21): created=${stats.watchCreated} canceled=${stats.watchCanceled}`
);
assert.equal(
  stats.scrollReleased,
  stats.scrollCreated,
  `Leaked ScrollHandle after (21): created=${stats.scrollCreated} released=${stats.scrollReleased}`
);

assert.equal(
  stats.inputReleased,
  stats.inputCreated,
  `Leaked InputState after (18): created=${stats.inputCreated} released=${stats.inputReleased}`
);
assert.equal(
  stats.editorReleased,
  stats.editorCreated,
  `Leaked EditorState after (18): created=${stats.editorCreated} released=${stats.editorReleased}`
);
assert.equal(
  stats.focusReleased,
  stats.focusCreated,
  `Leaked FocusHandle after (18): created=${stats.focusCreated} released=${stats.focusReleased}`
);
assert.equal(
  stats.watchCanceled,
  stats.watchCreated,
  `Leaked watchFolder after (18): created=${stats.watchCreated} canceled=${stats.watchCanceled}`
);
assert.equal(
  stats.scrollReleased,
  stats.scrollCreated,
  `Leaked ScrollHandle after (18): created=${stats.scrollCreated} released=${stats.scrollReleased}`
);

// ---------------------------------------------------------------------------
// 22. Command palette entries, Keep-layout guard & recovery, pre-write abort, and race fixes
// ---------------------------------------------------------------------------
{
  const savedLayout = host.layout;
  const savedLayoutOptions = host.layoutOptions;
  const savedUnavailOptions = host.unavailableLayoutOptions;
  const savedWsActive = host.wsMockActive;
  const savedRpcHandler = host.rpcHandler;
  const savedSpaces = host.spaces;
  const savedHeaderOwner = host.shared.get("keep.headerOwnerAlive");
  const savedDaemonSt = host.shared.get("keep.daemonStatus");
  const savedSettings22 = JSON.parse(JSON.stringify(core.getSettings()));
  const savedNotifications = [...host.notifications];

  try {
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient().catch(() => {});
    host.layoutOptions = {};
    host.unavailableLayoutOptions = {};
    host.shared.set("keep.daemonStatus", { status: "connected" });

    // (a) Opening all 4 dialogs outside Keep layout performs ZERO RPCs/timers and renders Keep-layout switch prompt
    host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
    host.shared.delete("keep.headerOwnerAlive");
    host.wsMockActive = true;
    const stockRpcs = [];
    host.rpcHandler = async (method, params) => {
      stockRpcs.push({ method, params });
      return {};
    };
    await flushAsync();
    const runsBeforeStock = host.runs.length;
    const tasksBeforeStock = host.asyncTasks.length;

    const guardSpecs = [
      { mod: "keep-new-thread", treeId: "nt-keep-required", btnId: "nt-keep-required-switch" },
      { mod: "keep-new-project", treeId: "np-keep-required", btnId: "np-keep-required-switch" },
      { mod: "keep-settings", treeId: "settings-keep-required", btnId: "settings-keep-required-switch" },
      { mod: "keep-prs", treeId: "prs-keep-required", btnId: "prs-keep-required-switch" },
    ];
    for (const spec of guardSpecs) {
      const ovId = `ov-stock-${spec.mod}`;
      const { view, cx } = mountView(spec.mod, { overlay: ovId });
      const tree = view.render(cx);
      assert.ok(findById(tree, spec.treeId).node, `${spec.mod} renders ${spec.treeId} on stock layout frame 1`);
      clickElement(tree, spec.btnId);
      assert.ok(
        host.runs.slice(runsBeforeStock).some((c) => c.cmd === "layout.switch" && c.args?.name === "keep"),
        `${spec.mod} primary button switches to Keep layout`
      );
      assert.ok(host.closedOverlays.includes(ovId), `${spec.mod} switch closes overlay`);
      view.close?.();
    }
    assert.equal(host.asyncTasks.length, tasksBeforeStock, "opening all 4 dialogs outside Keep schedules zero timers");
    await flushAsync();
    assert.equal(stockRpcs.length, 0, "opening all 4 dialogs outside Keep issues zero daemon RPCs");

    // (b) Normal opens inside Keep layout render actual dialogs on frame 1 (no verifying flash)
    resetLayout();
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    for (const [mod, id] of [
      ["keep-new-thread", "keep-new-thread-card"],
      ["keep-new-project", "keep-new-project-card"],
      ["keep-settings", "keep-settings-card"],
      ["keep-prs", "keep-prs-card"],
    ]) {
      const { view, cx } = mountView(mod, { overlay: `ov-open-${mod}` });
      const tree = view.render(cx);
      assert.ok(findById(tree, id).node, `${mod} renders ${id} immediately when Keep header is active`);
      view.close?.();
    }
    await flushAsync();

    // (c) Recovery emits layout.show BEFORE layout.select for hidden inactive stack child (Fix 6c)
    host.layout = {
      name: "custom-stacked",
      id: "root",
      type: "stack",
      active: "other",
      children: [
        { id: "other", children: [{ id: "active-tab", children: [] }] },
        {
          id: "keep-tab",
          hidden: true,
          children: [{ id: "hdr-stacked", hidden: true, content: { mod: "keep-header" } }],
        },
      ],
    };
    const { view: stStack, cx: stStackCx } = mountView("keep-prs", { overlay: "ov-stack-rec" });
    const stackTree = stStack.render(stStackCx);
    const runsBeforeStack = host.runs.length;
    clickElement(stackTree, "prs-keep-required-switch");
    const stackCmds = host.runs.slice(runsBeforeStack).map((r) => ({ cmd: r.cmd, args: r.args }));
    const showIdx = stackCmds.findIndex((c) => c.cmd === "layout.show" && c.args?.id === "keep-tab");
    const hdrShowIdx = stackCmds.findIndex((c) => c.cmd === "layout.show" && c.args?.id === "hdr-stacked");
    const selIdx = stackCmds.findIndex((c) => c.cmd === "layout.select" && c.args?.stack === "root");
    assert.ok(showIdx >= 0 && hdrShowIdx >= 0 && selIdx >= 0, "emits layout.show for hidden nodes and layout.select");
    assert.ok(showIdx < selIdx && hdrShowIdx < selIdx, "all layout.show commands precede layout.select");
    stStack.close?.();

    // (d) Manually hidden header with active hidden:false option keeps "Show Keep header" button (Fix 6b)
    host.shared.delete("keep.headerOwnerAlive");
    host.layout = {
      name: "keep",
      id: "root",
      options: {
        show_header: {
          kind: "switch",
          default: true,
          set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
        },
      },
      children: [{ id: "header", hidden: true, content: { mod: "keep-header" } }, { id: "active-tab" }],
    };
    host.layoutOptions = { show_header: true };
    const { view: optManualView, cx: optManualCx } = mountView("keep-settings", { overlay: "ov-opt-manual" });
    const optManualTree = optManualView.render(optManualCx);
    assert.ok(findById(optManualTree, "settings-keep-required-switch").node);
    const runsBeforeManual = host.runs.length;
    clickElement(optManualTree, "settings-keep-required-switch");
    assert.ok(
      host.runs.slice(runsBeforeManual).some((c) => c.cmd === "layout.show" && c.args?.id === "header"),
      "manually hidden header under active hidden:false option triggers layout.show"
    );
    assert.ok(findById(optManualTree, "settings-keep-required-look").node, "still offers secondary Look settings btn");
    optManualView.close?.();

    // (e) Option-hiding header offers Open Settings -> Look; unrecoverable anonymous hidden node falls back to layout.switch
    host.layoutOptions = { show_header: false };
    const { view: optHiddenView, cx: optHiddenCx } = mountView("keep-prs", { overlay: "ov-opt-hidden" });
    const runsBeforeOptHide = host.runs.length;
    clickElement(optHiddenView.render(optHiddenCx), "prs-keep-required-switch");
    assert.ok(
      host.runs.slice(runsBeforeOptHide).some((c) => c.cmd === "app.settings" && c.args?.section === "look"),
      "option-hidden header opens Look settings"
    );
    optHiddenView.close?.();

    host.layoutOptions = {};
    host.layout = {
      name: "keep",
      id: "root",
      children: [{ hidden: true, children: [{ id: "header", content: { mod: "keep-header" } }] }],
    };
    const { view: anonView, cx: anonCx } = mountView("keep-new-project", { overlay: "ov-anon" });
    const runsBeforeAnon = host.runs.length;
    clickElement(anonView.render(anonCx), "np-keep-required-switch");
    assert.ok(
      host.runs.slice(runsBeforeAnon).some((c) => c.cmd === "layout.switch" && c.args?.name === "keep"),
      "hidden ancestor without id falls back to layout.switch instead of no-op layout.show"
    );
    anonView.close?.();

    // (f) KeepHeader.init sets headerOwnerAlive synchronously before async loadSettingsFromDisk completes (Fix 5e)
    resetLayout();
    host.shared.delete("keep.headerOwnerAlive");
    const hdrStartup = mountView("keep-header", {});
    assert.equal(
      core.isKeepLayoutActive(),
      true,
      "KeepHeader.init marks header mounted synchronously so immediate dialog opens succeed"
    );
    const { view: immView, cx: immCx } = mountView("keep-new-thread", { overlay: "ov-imm" });
    assert.ok(findById(immView.render(immCx), "keep-new-thread-card").node);
    immView.close?.();
    hdrStartup.view.close?.();
    await flushAsync();
    assert.equal(host.shared.get("keep.headerOwnerAlive") ?? null, null, "KeepHeader.close clears headerOwnerAlive");

    // (g) keep-prs Refresh & Settle block RPCs/actions when Keep layout becomes inactive mid-session (Fix 6a)
    resetLayout();
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.spaces = [
      { id: "sp-pr", name: "alpha", folder: "/tmp/alpha", active: true, tabs: [{ id: "tb-pr", active: true }] },
    ];
    core.mutateState((d) => {
      d.gitCache = { "/tmp/alpha": { isGit: true, branch: "feat/x", root: "/tmp/alpha" } };
    });
    const prRpcs = [];
    host.rpcHandler = async (method, params) => {
      prRpcs.push(method);
      if (method === "pr.list") {
        return {
          prs: [
            {
              number: 1,
              title: "Fix",
              state: "OPEN",
              url: "https://example/1",
              headRefName: "feat/x",
              updatedAt: new Date().toISOString(),
            },
          ],
          errors: [],
        };
      }
      return {};
    };
    const { view: prLiveView, cx: prLiveCx } = mountView("keep-prs", { overlay: "ov-pr-live" });
    await flushAsync();
    assert.equal(prRpcs.filter((m) => m === "pr.list").length, 1);
    const prLiveTree = prLiveView.render(prLiveCx);
    host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
    const countBeforeRefresh = prRpcs.length;
    clickElement(prLiveTree, "prs-refresh");
    await flushAsync();
    assert.equal(prRpcs.length, countBeforeRefresh, "prs-refresh issues zero RPCs outside Keep layout");
    assert.ok(findById(prLiveView.render(prLiveCx), "prs-keep-required").node);
    prLiveView.close?.();

    // (h) cloneGitRepository & createNewThread: pre-write shouldSend abort, post-write error preserved (Fix 4), and toast on mid-flight layout leave
    resetLayout();
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    const cloneCalls = [];
    host.rpcHandler = async (method, params) => {
      if (method === "fs.expand") return { path: params?.path || "/tmp/ws/repo" };
      if (method === "fs.clone") {
        cloneCalls.push(params);
        if (params?.dest_folder?.includes("post-err")) {
          // Leave Keep after ws.write, then fail RPC with peer_offline -> real error must NOT become "aborted"
          host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
          const e = new Error("peer offline");
          e.code = "peer_offline";
          throw e;
        }
        host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
        return { ok: true, folder: "/tmp/ws/cloned-away" };
      }
      if (method === "workspace.prepare_thread") {
        cloneCalls.push(params);
        host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
        return { ok: true, folder: "/tmp/wt-away", baseProjectFolder: "/tmp/alpha", isWorktree: true };
      }
      return {};
    };
    const preAbortClone = await core.cloneGitRepository({
      url: "https://github.com/org/repo.git",
      destFolder: "/tmp/ws/never",
      shouldDispatch: () => false,
    });
    assert.equal(preAbortClone.aborted, true);
    assert.equal(cloneCalls.length, 0, "pre-write shouldSend prevents fs.clone");

    const postErrClone = await core.cloneGitRepository({
      url: "https://github.com/org/post-err.git",
      destFolder: "/tmp/ws/post-err",
      shouldDispatch: () => core.isKeepLayoutActive(),
    });
    assert.equal(postErrClone.aborted, undefined, "post-write RPC failure is not overwritten with aborted");
    assert.equal(postErrClone.ok, false);

    // Clone finishes after leaving Keep -> toast instead of registering / space.new
    resetLayout();
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    const { view: npLeaveView } = mountView("keep-new-project", { overlay: "ov-np-leave" });
    await flushAsync();
    npLeaveView.query = "https://github.com/org/cloned-away.git";
    npLeaveView.cloneBase = "/tmp/ws";
    const runsBeforeCloneLeave = host.runs.length;
    const notifsBeforeClone = host.notifications.length;
    await npLeaveView.submit(npLeaveView._scope);
    assert.equal(host.runs.slice(runsBeforeCloneLeave).filter((c) => c.cmd === "space.new").length, 0);
    assert.equal(host.notifications.length, notifsBeforeClone + 1, "clone after layout switch notifies user with path");
    npLeaveView.close?.();
    await flushAsync();

    // Worktree prepares after leaving Keep -> toast instead of space.new
    resetLayout();
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    const { view: ntLeaveView } = mountView("keep-new-thread", { folder: "/tmp/alpha", overlay: "ov-nt-leave" });
    ntLeaveView.isScratch = false;
    ntLeaveView.isGit = true;
    ntLeaveView.worktreeMode = "worktree";
    ntLeaveView.branchInput.set_value("feat/away");
    const runsBeforeWtLeave = host.runs.length;
    const notifsBeforeWt = host.notifications.length;
    await ntLeaveView.submit(ntLeaveView._scope);
    assert.equal(host.runs.slice(runsBeforeWtLeave).filter((c) => c.cmd === "space.new").length, 0);
    assert.equal(host.notifications.length, notifsBeforeWt + 1);
    assert.ok(
      host.notifications.at(-1)?.body?.includes("/tmp/wt-away"),
      `worktree prepared after leaving Keep notifies user without opening tab/space (got ${JSON.stringify(host.notifications.at(-1))})`
    );
    ntLeaveView.close?.();
    await flushAsync();

    // (i) Stale project switch in KeepNewThread + cleanupNow machine capture & debounced loc close flush in KeepSettings
    resetLayout();
    let resolveBranchesA = null;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.expand") return { path: params?.path || "/tmp/repo-a" };
      if (method === "git.refresh") return { folders: [{ path: params?.folders?.[0] || "/tmp/repo-a", isGit: true }] };
      if (method === "fs.branches") {
        return await new Promise((res) => {
          resolveBranchesA = res;
        });
      }
      if (method === "cleanup.run") return { ran: true, entries: [] };
      return {};
    };
    const { view: ntRaceView, cx: ntRaceCx } = mountView("keep-new-thread", {
      folder: "/tmp/repo-a",
      overlay: "ov-nt-race",
    });
    await flushAsync();
    ntRaceView.folder = "/tmp/repo-b";
    ntRaceView.selectMachine("gpu-box", ntRaceCx);
    resolveBranchesA?.({ ok: true, isGit: true, branches: [{ name: "stale-a" }] });
    await flushAsync();
    assert.equal(ntRaceView.branches.length, 0, "stale fs.branches for old project does not overwrite switched target");
    ntRaceView.close?.();

    core.updateMachineSettings("gpu-box", {
      worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, worktreeSettledAfterDays: 7 },
    });
    const { view: setCleanView, cx: setCleanCx } = mountView("keep-settings", {
      tab: "storage",
      overlay: "ov-set-clean",
    });
    await flushAsync();
    let cleanupMachineUsed = "unset";
    host.rpcHandler = async (method, params) => {
      if (method === "cleanup.run") {
        cleanupMachineUsed = params?.machine ?? null;
        return { ran: true, entries: [] };
      }
      return {};
    };
    setCleanView.targetMachine = "gpu-box";
    const setTreeClean = setCleanView.render(setCleanCx);
    clickElement(setTreeClean, "set-delete-now");
    setCleanView.targetMachine = null;
    await flushAsync();
    assert.equal(cleanupMachineUsed, "gpu-box", "cleanupNow captures targetMachine at click time");

    setCleanView.projectsDirInput.set_value("/tmp/custom-projects");
    setCleanView.projectsDirInput.emit("change", {}, setCleanCx);
    setCleanView.close?.();
    assert.equal(
      core.getMachineSettings(null).projectsBaseDir,
      "/tmp/custom-projects",
      "KeepSettings.close flushes debounced location edits synchronously"
    );
    await flushAsync();

    console.log(
      "PASS (22): command palette guards, option/stack recovery, KeepHeader sync mark, pre-write abort, and race fixes"
    );
  } finally {
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient().catch(() => {});
    host.layout = savedLayout;
    host.layoutOptions = savedLayoutOptions;
    host.unavailableLayoutOptions = savedUnavailOptions;
    host.wsMockActive = savedWsActive;
    host.rpcHandler = savedRpcHandler;
    host.spaces = savedSpaces;
    host.notifications.length = 0;
    host.notifications.push(...savedNotifications);
    if (savedHeaderOwner === undefined) host.shared.delete("keep.headerOwnerAlive");
    else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner);
    if (savedDaemonSt === undefined) host.shared.delete("keep.daemonStatus");
    else host.shared.set("keep.daemonStatus", savedDaemonSt);
    core.updateSettings(savedSettings22);
  }
}

// --- (23) Polish batch: keep-project-home keyboard/health/remote tracking, keep-settings, keep-prs, keep-details/diff/files & 0 leaks ---
{
  const savedSpaces = host.spaces;
  const savedPanes = host.panes;
  const savedTerminals = host.terminals;
  const savedFocused = host.focused;
  const savedLayout = host.layout;
  const savedPeers = host.shared.get("keep.daemonPeers");
  const savedSettings = { ...core.getSettings() };
  const savedState = core.getState();
  const origWs = host.wsMockActive;
  const origRpc = host.rpcHandler;

  try {
    core.stopDaemonSync({ disconnect: true });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.wsMockActive = true;
    host.layout = {
      id: "root",
      options: { show_bar: { kind: "switch", default: true } },
      children: [
        { id: "header", hidden: false, content: { mod: "keep-header" } },
        {
          id: "work-content",
          type: "stack",
          active: "active-tab",
          children: [{ id: "active-tab" }, { id: "project-home", content: { mod: "keep-project-home" } }],
        },
        {
          id: "panel",
          hidden: false,
          children: [
            {
              id: "panel-body",
              type: "stack",
              active: "diff",
              children: [{ id: "diff" }, { id: "files" }, { id: "details" }],
            },
          ],
        },
      ],
    };
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "core-gpu", state: "needs_login", protocol_mismatch: false },
    ]);
    core.mutateState((d) => {
      d.machines = [{ name: "gpu-box", target: "gpu-box" }];
      d.projects = {
        "local::/Users/tester/app": {
          key: "local::/Users/tester/app",
          name: "App",
          folder: "/Users/tester/app",
          machine: null,
          persisted: true,
        },
        "gpu-box::/srv/app": {
          key: "gpu-box::/srv/app",
          name: "App",
          folder: "/srv/app",
          machine: "gpu-box",
          persisted: true,
        },
      };
      d.gitCache = {
        "local::/Users/tester/app": {
          isGit: true,
          branch: "main",
          root: "/Users/tester/app",
          commonDir: "/Users/tester/app/.git",
          repoIdentity: "github.com/acme/app",
        },
        "gpu-box::/srv/app": {
          isGit: true,
          branch: "gpu-dev",
          root: "/srv/app",
          commonDir: "/srv/app/.git",
          repoIdentity: "github.com/acme/app",
        },
      };
      d.sessions = {
        "gpu-box/tb-arch": mkSessionView({
          id: "gpu-box/tb-arch",
          machine: "gpu-box",
          title: "Archived GPU Thread",
          shelf: "archived",
          archivedAt: Date.now() - 60000,
          snapshot: { machine: "gpu-box", agent: "codex", cwd: "/srv/app" },
        }),
      };
    });
    host.spaces = [
      {
        id: "sp-app",
        name: "App",
        folder: "/Users/tester/app",
        machine: null,
        active: true,
        tabs: [{ id: "tb-app", active: true }],
      },
    ];
    host.panes = [{ pane: "p-app", tab: "tb-app", terminal: "term-app", cwd: "/Users/tester/app" }];
    host.focused = { space: "sp-app", tab: "tb-app", pane: "p-app" };

    // 1. keep-project-home: Alt+W, agent popover + 1..6 shortcut, needs_login notice, >8 matching branches "+N more"
    const appProj = core.findUnifiedProjectByKey("local::/Users/tester/app");
    core.openProjectHome(appProj.projectId, { bindingKey: "gpu-box::/srv/app" });
    const { view: phView, cx: phCx } = mountView("keep-project-home", {});
    let phTree = phView.render(phCx);
    assert.ok(
      collectIds(phTree).includes("ph-offline-machines"),
      "needs_login host shows Open Machines CTA in Project Home"
    );
    assert.equal(
      findById(phTree, "ph-input-row")?.node?._meta?.props?.h,
      34,
      "needs_login notice preserves ph-input-row h=34"
    );

    // Switch back to online local binding, open agent popover and press "2" (Codex) and "Alt+W"
    core.openProjectHome(appProj.projectId, { bindingKey: "local::/Users/tester/app" });
    phView.branchCache["local::/Users/tester/app"] = {
      branches: Array.from({ length: 26 }, (_, i) => ({
        kind: "local",
        name: `feat/b${i}`,
        ref: `refs/heads/feat/b${i}`,
      })),
      worktrees: [],
    };
    core.setInputFocusTracked(phView.branchInput, false);
    core.setInputFocusTracked(phView.titleInput, false);
    phView.branchInput.set_value("feat/");
    phView.popover = "agent";
    phTree = phView.render(phCx);
    const rootKd = phTree?._meta?.handlers?.keydown;
    assert.equal(typeof rootKd, "function");
    rootKd({ key: "2" }, phCx);
    assert.equal(phView.agent, "codex", "Number key 2 switches agent even when agent popover is open");
    const modeBefore = core.getRememberedWorktreeMode(null, "/Users/tester/app");
    rootKd({ key: "w", modifiers: { alt: true } }, phCx);
    assert.notEqual(
      core.getRememberedWorktreeMode(null, "/Users/tester/app"),
      modeBefore,
      "Alt+W toggles worktree/local mode"
    );
    phTree = phView.render(phCx);
    phTree._meta.handlers.keydown({ key: "w", modifiers: { alt: true } }, phCx);
    assert.equal(core.getRememberedWorktreeMode(null, "/Users/tester/app"), modeBefore, "Alt+W toggles back");
    core.setRememberedWorktreeMode(null, "/Users/tester/app", "worktree");
    phView.popover = "base";
    const moreBranchesTxt = collectText(phView.render(phCx)).join("\n");
    assert.ok(moreBranchesTxt.includes("+2"), "Branch matcher shows +N more indicator when > 24 branches match");

    // 1b. Native Popup anchoring, zoom-adjusted on_size_change, _popScrollIndexMap, outside-click guard, and non-collapsed v_flex rows
    phView.branchInput.set_value("");
    phView.branchCache["local::/Users/tester/app"].worktrees = [
      { path: "/Users/tester/app/.worktrees/wt-alpha", branch: "feat/wt-alpha" },
    ];
    phView.popover = null;
    const baseWrapTree = phView.render(phCx);
    for (const wrapId of [
      "ph-pop-wrap-machine",
      "ph-pop-wrap-agent",
      "ph-pop-wrap-base",
      "ph-pop-wrap-worktrees",
      "ph-pop-wrap-threads",
    ]) {
      const wrapNode = findById(baseWrapTree, wrapId).node;
      assert.equal(wrapNode?._meta?.tag, "Popup", `${wrapId} uses native gpui-base Popup`);
    }
    const allIdsNoLayers = collectIds(baseWrapTree);
    assert.ok(
      !allIdsNoLayers.some((id) => id.startsWith("ph-layer-") || id === "ph-popover-backdrop"),
      "Project Home must not render hardcoded ph-layer-* overlays or manual ph-popover-backdrop"
    );

    const savedZoom = host.settings.zoom;
    try {
      host.settings.zoom = 1.25;
      baseWrapTree._meta.handlers.size_change({ width: 1250, height: 1000 }, phCx);
      assert.equal(phView._viewW, 1000, "Project Home on_size_change divides width by settings().zoom");
      assert.equal(phView._viewH, 800, "Project Home on_size_change divides height by settings().zoom");
    } finally {
      host.settings.zoom = savedZoom;
    }

    // _popScrollIndexMap skips group headers and dividers in base popover
    phView.popover = "base";
    phView.popIdx = -1;
    phView.render(phCx);
    assert.ok(
      phView._popScrollIndexMap.length > 1 && phView._popScrollIndexMap[0] >= 1,
      `Base popover _popScrollIndexMap skips section header (got ${JSON.stringify(phView._popScrollIndexMap)})`
    );
    phView.render(phCx)._meta.handlers.keydown({ key: "arrowdown" }, phCx);
    assert.equal(phView.popIdx, 0, "ArrowDown from -1 highlights index 0");
    assert.equal(
      phView.popScroll.scrollToCalls.at(-1),
      phView._popScrollIndexMap[0],
      "ArrowDown scrolls to mapped child index rather than raw popIdx"
    );

    // on_mouse_down_out closes same trigger without reopening on click, and switches cleanly to another trigger
    clickElement(phView.render(phCx), "ph-trigger-agent");
    assert.equal(phView.popover, "agent", "Clicking agent trigger opens agent popover");
    const agPopTree = phView.render(phCx);
    const agWrap = findById(agPopTree, "ph-pop-wrap-agent").node;
    const agContentWrap = agWrap?._meta?.props?.content;
    assert.equal(
      typeof agContentWrap?._meta?.handlers?.mousedown_out,
      "function",
      "Popover content wires on_mouse_down_out"
    );
    agContentWrap._meta.handlers.mousedown_out({}, phCx);
    assert.equal(phView.popover, null, "on_mouse_down_out closes active popover");
    clickElement(phView.render(phCx), "ph-trigger-agent");
    assert.equal(phView.popover, null, "Clicking same trigger immediately after on_mouse_down_out does not reopen");
    agContentWrap._meta.handlers.mousedown_out({}, phCx);
    clickElement(phView.render(phCx), "ph-trigger-base");
    assert.equal(phView.popover, "base", "Clicking a different trigger after on_mouse_down_out opens it immediately");

    phView.close?.();
    core.closeProjectHome();

    // 2. keep-settings: scope offline notice + local-prefs reset button + archived @host pill
    const { view: setView, cx: setCx } = mountView("keep-settings", { tab: "general", overlay: "ov-set-23" });
    clickElement(setView.render(setCx), "set-reset-remembered-btn");
    setView.tab = "storage";
    setView.targetMachine = "gpu-box";
    const storageTree = setView.render(setCx);
    assert.ok(
      collectIds(storageTree).includes("set-scope-offline-notice"),
      "Settings shows offline scope notice for known offline machine"
    );
    setView.tab = "archived";
    const archTxt = collectText(setView.render(setCx)).join("\n");
    assert.ok(
      archTxt.includes("@gpu-box") && archTxt.includes(core.t("projectHome.offline")),
      "Archived list labels remote host and offline pill"
    );
    setView.close?.();

    // 3. keep-details, keep-diff, keep-files: Project Home row & offline host indicators on knownOffline peer
    host.spaces[0].machine = "gpu-box";
    host.spaces[0].folder = "/srv/app";
    host.panes[0].cwd = "/srv/app";
    host.panes[0].machine = "gpu-box";
    host.layout.children.find((ch) => ch.id === "panel").hidden = false;

    host.layout.children.find((ch) => ch.id === "panel").children[0].active = "details";
    const { view: dtView, cx: dtCx } = mountView("keep-details", {});
    const dtTree = dtView.render(dtCx);
    assert.ok(collectIds(dtTree).includes("dt-open-ph"), "Details renders Project Home action row");
    assert.ok(collectText(dtTree).join("\n").includes(core.t("details.offlineNote")), "Details notes offline host");
    dtView.close?.();

    host.layout.children.find((ch) => ch.id === "panel").children[0].active = "diff";
    const { view: dfView, cx: dfCx } = mountView("keep-diff", {});
    dfView.machine = "gpu-box";
    dfView.cwd = "/srv/app";
    const dfTree = dfView.render(dfCx);
    assert.ok(
      collectIds(dfTree).includes("diff-offline-notice"),
      "Diff shows offline notice with Machines CTA for known offline host"
    );
    dfView.close?.();

    host.layout.children.find((ch) => ch.id === "panel").children[0].active = "files";
    const { view: flView, cx: flCx } = mountView("keep-files", {});
    flView.machine = "gpu-box";
    flView.cwd = "/srv/app";
    const flTree = flView.render(flCx);
    await flushAsync();
    assert.ok(
      collectIds(flTree).includes("files-offline-notice"),
      "Files shows offline notice banner for known offline host"
    );
    const { view: fvOff } = mountView("keep-file-viewer", { slot: "right" });
    await fvOff.loadDoc("primary", {
      path: "/srv/app/a.ts",
      name: "a.ts",
      machine: "gpu-box",
      line: null,
      column: null,
      revealNonce: 0,
      preview: false,
    });
    assert.ok(
      fvOff.primaryDoc.error && fvOff.editorState === null,
      "keep-file-viewer refuses offline remote reads cleanly"
    );
    fvOff.close?.();
    flView.close?.();

    // 4. keep-prs: unique IDs when two repos share same PR #1 & repo-filtered Settle
    host.spaces[0].machine = null;
    host.spaces[0].folder = "/Users/tester/app";
    host.rpcHandler = async () => ({
      prs: [
        {
          number: 1,
          title: "Repo One PR",
          state: "OPEN",
          url: "https://github.com/acme/one/pull/1",
          headRefName: "feat/1",
          updatedAt: new Date().toISOString(),
          repoIdentity: "github.com/acme/one",
        },
        {
          number: 1,
          title: "Repo Two PR",
          state: "OPEN",
          url: "https://github.com/acme/two/pull/1",
          headRefName: "feat/1",
          updatedAt: new Date().toISOString(),
          repoIdentity: "github.com/acme/two",
        },
      ],
    });
    const { view: prsView, cx: prsCx } = mountView("keep-prs", { projectId: appProj.projectId });
    await flushAsync();
    const prsTree = prsView.render(prsCx);
    assert.ok(
      collectIds(prsTree).includes("pr-open-0-1") && collectIds(prsTree).includes("pr-open-1-1"),
      "Duplicate PR numbers across repos get unique element IDs"
    );
    prsView.close?.();

    // 5. ScrollHandle clean release on keep-project-filter & keep-new-project & keep-new-thread
    for (const modName of ["keep-project-filter", "keep-new-project", "keep-new-thread"]) {
      const { view, cx } = mountView(modName, {});
      view.render(cx);
      view.close?.();
    }

    // 6. Project Home threads popover shows real agent icons (not terminal >_ fallback) + 3U2 untitled branch promotion
    host.spaces = [
      {
        id: "sp-ph-u2",
        name: "app",
        folder: "/Users/tester/app",
        machine: null,
        tabs: [
          { id: "tb-ph-agy", index: 1, name: "", active: true },
          { id: "tb-ph-br", index: 2, name: "", active: false },
        ],
      },
    ];
    host.panes = [
      { pane: "p-ph-1", tab: "tb-ph-agy", terminal: "t-ph-1", cwd: "/Users/tester/app" },
      { pane: "p-ph-2", tab: "tb-ph-br", terminal: "t-ph-2", cwd: "/Users/tester/app-wt" },
    ];
    host.terminals = [
      { address: "t-ph-1", program: "agy", agent: "agy", status: "working", cwd: "/Users/tester/app" },
      { address: "t-ph-2", program: "claude", agent: "claude", status: "idle", cwd: "/Users/tester/app-wt" },
    ];
    core.mutateState((d) => {
      d.projects = {
        "local::/Users/tester/app": {
          key: "local::/Users/tester/app",
          folder: "/Users/tester/app",
          name: "app",
          machine: null,
          persisted: true,
          color: "#2563eb",
        },
      };
      d.gitCache = {
        "local::/Users/tester/app": { isGit: true, branch: "main", root: "/Users/tester/app" },
        "local::/Users/tester/app-wt": {
          isGit: true,
          branch: "feat/oauth-refresh",
          root: "/Users/tester/app",
          isWorktree: true,
        },
      };
      d.sessions = {
        "tb-ph-agy": mkSessionView({
          id: "tb-ph-agy",
          spaceId: "sp-ph-u2",
          jsonlTitle: "Agy Real Session",
          title: "Agy Real Session",
        }),
        "tb-ph-br": mkSessionView({ id: "tb-ph-br", spaceId: "sp-ph-u2", lastKnownAgent: "claude" }),
      };
    });
    const phU2Proj = core.findUnifiedProjectByKey("local::/Users/tester/app");
    core.openProjectHome(phU2Proj.projectId, { bindingKey: "local::/Users/tester/app" });
    const { view: phU2View, cx: phU2Cx } = mountView("keep-project-home", {});
    phU2View.render(phU2Cx);
    phU2View.popover = "threads";
    const phU2Tree = phU2View.render(phU2Cx);
    const phU2Text = collectText(phU2Tree).join(" | ");
    assert.ok(phU2Text.includes("Agy Real Session"), "Project Home threads popover displays agy jsonlTitle");
    assert.ok(phU2Text.includes("feat/oauth-refresh"), "Project Home threads popover promotes meaningful branch");
    assert.ok(
      phU2Text.includes("Untitled · Claude Code") || phU2Text.includes("제목 없음 · Claude Code"),
      "Project Home threads popover shows untitled agent sublabel for promoted branch"
    );
    const agyRowNode = findById(phU2Tree, "ph-th-tb-ph-agy");
    const agyRowSerialized = JSON.stringify(agyRowNode);
    assert.ok(
      agyRowSerialized.includes("harness-antigravity.png"),
      "Project Home threads popover uses cls.agentKind to render Antigravity icon instead of terminal.svg"
    );
    assert.ok(
      !agyRowSerialized.includes("terminal.svg"),
      "Project Home agy row must not fall back to generic terminal.svg"
    );

    // Verify Project Home threads popover grouping order, action alignment, and zero flex_1 children inside v_flex
    host.spaces = [
      {
        id: "sp-ph-grp",
        name: "app",
        folder: "/Users/tester/app",
        machine: null,
        tabs: [
          { id: "tb-g-dormant", index: 1, name: "Dormant Settled", settled: true, active: false },
          { id: "tb-g-active", index: 2, name: "Active Idle", active: false },
          { id: "tb-g-working", index: 3, name: "Working Agent", active: false },
          { id: "tb-g-attn", index: 4, name: "Needs Approval", active: true },
        ],
      },
    ];
    host.panes = [
      { pane: "p-g-1", tab: "tb-g-dormant", terminal: null, mod: "keep-dormant" },
      { pane: "p-g-2", tab: "tb-g-active", terminal: "t-g-2", cwd: "/Users/tester/app" },
      { pane: "p-g-3", tab: "tb-g-working", terminal: "t-g-3", cwd: "/Users/tester/app" },
      { pane: "p-g-4", tab: "tb-g-attn", terminal: "t-g-4", cwd: "/Users/tester/app" },
    ];
    host.terminals = [
      { address: "t-g-2", program: "claude", agent: "claude", status: "idle", cwd: "/Users/tester/app" },
      { address: "t-g-3", program: "codex", agent: "codex", status: "working", cwd: "/Users/tester/app" },
      { address: "t-g-4", program: "claude", agent: "claude", status: "blocked", cwd: "/Users/tester/app" },
    ];
    core.mutateState((d) => {
      d.sessions = {
        "tb-g-dormant": mkSessionView({
          id: "tb-g-dormant",
          spaceId: "sp-ph-grp",
          settled: true,
          title: "Dormant Settled",
          lastKnownAgent: "claude",
        }),
        "tb-g-active": mkSessionView({
          id: "tb-g-active",
          spaceId: "sp-ph-grp",
          title: "Active Idle",
          lastActivityAt: 1000,
        }),
        "tb-g-working": mkSessionView({
          id: "tb-g-working",
          spaceId: "sp-ph-grp",
          title: "Working Agent",
          ownActivity: "working",
          lastActivityAt: 2000,
        }),
        "tb-g-attn": mkSessionView({
          id: "tb-g-attn",
          spaceId: "sp-ph-grp",
          title: "Needs Approval",
          ownActivity: "pending_approval",
          lastActivityAt: 500,
        }),
      };
    });
    const grpBuckets = phU2View.projectThreadBuckets(phU2Proj);
    const grpOrderIds = [...phU2View.groupThreadRows(grpBuckets.all).map((g) => g.id)];
    assert.deepEqual(
      grpOrderIds,
      ["attn", "working", "active", "dormant"],
      "Threads popover groups in attn -> working -> active -> dormant order"
    );
    const grpTree = phU2View.render(phU2Cx);
    const thScrollNode = findById(grpTree, "ph-pop-threads-scroll").node;
    const thRowOrder = [];
    walkTree(thScrollNode, (n) => {
      if (typeof n._meta?.id === "string" && n._meta.id.startsWith("ph-th-tb-g-")) {
        thRowOrder.push(n._meta.id.replace("ph-th-", ""));
      }
      if (n._meta?.tag === "v_flex") {
        for (const ch of n._meta?.children || []) {
          if (ch?._meta?.tag === "div" && "flex_1" in (ch._meta?.props || {})) {
            throw new Error("v_flex must not contain a direct div().flex_1() child (collapses vertical text height)");
          }
        }
      }
    });
    assert.deepEqual(
      thRowOrder,
      ["tb-g-attn", "tb-g-working", "tb-g-active", "tb-g-dormant"],
      "Threads popover renders grouped rows in expected visual order"
    );
    const thActions = phU2View.getPopoverActions(phU2Proj, phU2Proj.bindings[0], grpBuckets, "main");
    assert.equal(thActions.length, 4, "getPopoverActions returns one action per thread");
    host.runs.length = 0;
    thActions[1](phU2Cx);
    assert.ok(
      host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "tb-g-working"),
      "getPopoverActions[1] selects the second rendered row (working thread)"
    );
    core.openProjectHome(phU2Proj.projectId, { bindingKey: "local::/Users/tester/app" });

    // 6b. Worktree tab cwd preservation (cls.cwd || sp.folder) matches live status in worktrees popover,
    // and overflowing scrollable popovers apply explicit .h(scrollMaxH) + .overflow_hidden()
    host.spaces[0].tabs.push({ id: "tb-g-wt", index: 5, name: "Worktree Live", active: false });
    host.panes.push({
      pane: "p-g-wt",
      tab: "tb-g-wt",
      terminal: "t-g-wt",
      cwd: "/Users/tester/app/.worktrees/wt-live",
    });
    host.terminals.push({
      address: "t-g-wt",
      program: "codex",
      agent: "codex",
      status: "working",
      cwd: "/Users/tester/app/.worktrees/wt-live",
    });
    core.mutateState((d) => {
      d.sessions["tb-g-wt"] = mkSessionView({
        id: "tb-g-wt",
        spaceId: "sp-ph-grp",
        title: "Worktree Live",
        ownActivity: "working",
        lastActivityAt: 3000,
      });
    });
    const wtBuckets = phU2View.projectThreadBuckets(phU2Proj);
    const wtThreadRow = wtBuckets.all.find((r) => r.tabId === "tb-g-wt");
    assert.equal(
      wtThreadRow?.folder,
      "/Users/tester/app/.worktrees/wt-live",
      "projectThreadBuckets preserves pane cls.cwd as row folder instead of space folder"
    );
    phU2View.branchCache["local::/Users/tester/app"] = {
      isGit: true,
      branches: ["main", "feat/wt-live", "feat/a", "feat/b", "feat/c", "feat/d", "feat/e", "feat/f"].map((name) => ({
        name,
        ref: `refs/heads/${name}`,
        kind: "local",
        shortName: name,
      })),
      worktrees: [{ path: "/Users/tester/app/.worktrees/wt-live", branch: "feat/wt-live" }],
    };
    phU2View.popover = "worktrees";
    const wtPopTree = phU2View.render(phU2Cx);
    const wtPopContent = findById(wtPopTree, "ph-pop-wrap-worktrees").node?._meta?.props?.content;
    const wtLiveNode = findById(wtPopContent, "ph-wt-feat/wt-live").node;
    assert.ok(
      collectText(wtLiveNode).join(" ").includes(core.t("badge.working")),
      "Worktrees popover matches live working status using cls.cwd path"
    );

    // Explicit viewport height .h(scrollMaxH) + .overflow_hidden() for short-viewport hero popovers & tall threads popover
    phU2View._viewW = 1024;
    phU2View._viewH = 356; // triggers flipHeroPopUp (< 430): availH = 178 + 12 = 190
    phU2View.popover = "agent";
    const shortAgTree = phU2View.render(phU2Cx);
    const shortAgContent = findById(shortAgTree, "ph-pop-wrap-agent").node?._meta?.props?.content;
    const shortAgScroll = findById(shortAgContent, "ph-pop-agent-scroll").node;
    assert.equal(
      shortAgScroll?._meta?.props?.h,
      148,
      "Short-viewport agent popover sets explicit h(148) when estH > 148"
    );
    assert.ok("overflow_hidden" in (shortAgScroll?._meta?.props || {}), "Agent scroll sets overflow_hidden");
    assert.ok("overflow_y_scrollbar" in (shortAgScroll?._meta?.props || {}), "Agent scroll sets overflow_y_scrollbar");

    core.setRememberedWorktreeMode(null, "/Users/tester/app", "worktree");
    phU2View.popover = "base";
    const shortBaseTree = phU2View.render(phU2Cx);
    const shortBaseContent = findById(shortBaseTree, "ph-pop-wrap-base").node?._meta?.props?.content;
    const shortBaseScroll = findById(shortBaseContent, "ph-pop-base-scroll").node;
    assert.ok(shortBaseScroll, "Worktree mode short-viewport renders ph-pop-base-scroll");
    assert.equal(
      shortBaseScroll._meta?.props?.h,
      142,
      "Short-viewport base popover sets explicit h(142) when estH > 142"
    );
    assert.ok("overflow_hidden" in (shortBaseScroll?._meta?.props || {}), "Base scroll sets overflow_hidden");

    for (let i = 0; i < 10; i++) {
      const tid = `tb-g-extra-${i}`;
      host.spaces[0].tabs.push({ id: tid, index: 10 + i, name: `Extra ${i}`, active: false });
      host.panes.push({ pane: `p-g-extra-${i}`, tab: tid, terminal: `t-g-extra-${i}`, cwd: "/Users/tester/app" });
      host.terminals.push({
        address: `t-g-extra-${i}`,
        program: "claude",
        agent: "claude",
        status: "idle",
        cwd: "/Users/tester/app",
      });
    }
    phU2View._viewH = 600;
    phU2View.popover = "threads";
    const tallThTree = phU2View.render(phU2Cx);
    const tallThContent = findById(tallThTree, "ph-pop-wrap-threads").node?._meta?.props?.content;
    const tallThScroll = findById(tallThContent, "ph-pop-threads-scroll").node;
    assert.equal(
      tallThScroll?._meta?.props?.h,
      460,
      "Overflowing threads popover sets explicit h(460) when estH > 460"
    );
    assert.ok("overflow_hidden" in (tallThScroll?._meta?.props || {}), "Threads scroll sets overflow_hidden");
    assert.ok("overflow_y_scrollbar" in (tallThScroll?._meta?.props || {}), "Threads scroll sets overflow_y_scrollbar");

    phU2View.close?.();

    // 7. Topic A (1C) cross-machine provenance, separate mode, tilde alreadyBound, no Tier-3 name collision & Context Menu 2B custom icon picker
    core.mutateState((d) => {
      d.projects = {
        "gpu-box::/srv/homelab": {
          key: "gpu-box::/srv/homelab",
          folder: "/srv/homelab",
          machine: "gpu-box",
          name: "homelab",
          color: "#2563eb",
          icon: "server",
          persisted: true,
        },
        "gpu-box::/srv/backend": {
          key: "gpu-box::/srv/backend",
          folder: "/srv/backend",
          machine: "gpu-box",
          name: "acme-api",
          color: "#16a34a",
          persisted: true,
        },
        "local::/Users/tester/other-folder-repo": {
          key: "local::/Users/tester/other-folder-repo",
          folder: "/Users/tester/other-folder-repo",
          machine: null,
          name: "other-copy",
          color: "#9333ea",
          persisted: true,
        },
        "local::/Users/tester/projects/already-added": {
          key: "local::/Users/tester/projects/already-added",
          folder: "/Users/tester/projects/already-added",
          machine: null,
          name: "already-added",
          persisted: true,
        },
        "gpu-box::/srv/same-name-different-repo": {
          key: "gpu-box::/srv/same-name-different-repo",
          folder: "/srv/same-name-different-repo",
          machine: "gpu-box",
          name: "homelab-clone",
          persisted: true,
        },
      };
      d.gitCache = {
        "gpu-box::/srv/homelab": {
          isGit: true,
          branch: "master",
          root: "/srv/homelab",
          repoIdentity: "github.com/acme/homelab",
        },
        "gpu-box::/srv/backend": {
          isGit: true,
          branch: "main",
          root: "/srv/backend",
          repoIdentity: "github.com/acme/backend-svc",
        },
        "local::/Users/tester/other-folder-repo": {
          isGit: true,
          branch: "main",
          root: "/Users/tester/other-folder-repo",
          repoIdentity: "github.com/acme/monorepo",
        },
        "gpu-box::/srv/same-name-different-repo": {
          isGit: true,
          branch: "main",
          root: "/srv/same-name-different-repo",
          repoIdentity: "github.com/other/completely-unrelated",
        },
      };
    });
    core.updateSettings({ sidebarProjectGroupingMode: "repository" });
    const { view: np1cView, cx: np1cCx } = mountView("keep-new-project", { machine: null });
    np1cView.discoveredRepos = [
      {
        name: "homelab",
        path: "/Users/tester/projects/homelab",
        displayPath: "~/projects/homelab",
        branch: "master",
        repoIdentity: "github.com/acme/homelab",
      },
      {
        name: "backend-svc",
        path: "/Users/tester/projects/backend-svc",
        displayPath: "~/projects/backend-svc",
        branch: "feat/v2",
        repoIdentity: "github.com/acme/backend-svc",
      },
      {
        name: "monorepo-2",
        path: "/Users/tester/projects/monorepo-2",
        displayPath: "~/projects/monorepo-2",
        branch: "main",
        repoIdentity: "github.com/acme/monorepo",
      },
      {
        name: "homelab-clone",
        path: "/Users/tester/projects/homelab-clone",
        displayPath: "~/projects/homelab-clone",
        branch: "main",
        repoIdentity: "github.com/acme/homelab-clone-own",
      },
    ];
    np1cView.selectedIdx = 0;
    const np1cTree0 = np1cView.render(np1cCx);
    const np1cTxt0 = collectText(np1cTree0).join(" | ");
    assert.ok(np1cTxt0.includes("gpu-box"), "1C row 0 displays remote host gpu-box");
    assert.ok(
      np1cTxt0.includes("함께 묶임") || np1cTxt0.includes("grouped"),
      "1C row 0 shows quiet grouped provenance"
    );
    assert.ok(
      np1cTxt0.includes("연결 추가") || np1cTxt0.includes("Link & add"),
      "1C contextual footer CTA says Link & add on grouped match"
    );
    assert.ok(np1cTxt0.includes("acme-api"), "1C row 1 shows differing unified project name acme-api");
    assert.ok(
      np1cTxt0.includes("다른 폴더에 있음") || np1cTxt0.includes("Other folder on this host"),
      "1C row 2 shows same-host other-folder grouped provenance"
    );
    // Row 3 ('homelab-clone') has different repoIdentity -> MUST NOT match Tier-3 plain name!
    const npRow3Text = collectText(findById(np1cTree0, "np-repo-3")?.node).join(" | ");
    assert.ok(
      !npRow3Text.includes("gpu-box") && !npRow3Text.includes("묶임") && !npRow3Text.includes("grouped"),
      "Tier-3 plain name fallback is removed; unrelated repo shows no link provenance"
    );
    // Switching grouping mode to separate updates provenance to separate and CTA to + Add
    core.updateSettings({ sidebarProjectGroupingMode: "separate" });
    const np1cSepText = collectText(np1cView.render(np1cCx)).join(" | ");
    assert.ok(
      np1cSepText.includes("개별 추가") || np1cSepText.includes("separate"),
      "1C respects separate grouping mode"
    );
    assert.ok(
      !np1cSepText.includes("연결 추가") && !np1cSepText.includes("Link & add"),
      "Separate mode footer CTA stays + Add instead of Link & add"
    );
    core.updateSettings({ sidebarProjectGroupingMode: "repository" });

    // Tilde path matches alreadyBound & turns CTA into Open project home
    np1cView.query = "~/projects/already-added";
    const npAlreadyText = collectText(np1cView.render(np1cCx)).join(" | ");
    assert.ok(
      npAlreadyText.includes("이미 추가됨") || npAlreadyText.includes("Already added"),
      "Tilde path expands home for alreadyBound detection"
    );
    assert.ok(
      npAlreadyText.includes(core.t("projectHome.openTip")),
      "alreadyBound row switches footer CTA to Open project home"
    );
    np1cView.close?.();

    // Context menu custom Lucide icon picker & reset to Auto
    const { view: cmIconView, cx: cmIconCx } = mountView("keep-context-menu", {
      mode: "project",
      projectKey: "gpu-box::/srv/homelab",
      projectName: "homelab",
      folder: "/srv/homelab",
      machine: "gpu-box",
    });
    const cmIconTree0 = cmIconView.render(cmIconCx);
    clickElement(cmIconTree0, "cm-proj-icon-terminal");
    assert.equal(
      core.getState().projects["gpu-box::/srv/homelab"]?.icon,
      "terminal",
      "keep-context-menu sets custom Lucide icon"
    );
    clickElement(cmIconView.render(cmIconCx), "cm-proj-icon-auto");
    assert.equal(
      core.getState().projects["gpu-box::/srv/homelab"]?.icon,
      null,
      "cm-proj-icon-auto resets custom Lucide icon to null"
    );
    cmIconView.close?.();

    // 2B renderProjectIcon tree tests: custom Lucide plate, deterministic 2x2 Bauhaus sigil, and verified local favicon image()
    core.clearFaviconCache();
    const customSvgNode = core.renderProjectIcon("homelab", {
      size: 16,
      color: "#2563eb",
      icon: "server",
      faviconPath: "keep-favicons/nonexistent.svg",
      seed: "github.com/acme/homelab",
    });
    assert.ok(
      JSON.stringify(customSvgNode).includes("server.svg"),
      "renderProjectIcon renders custom Lucide plate and ignores missing favicon"
    );
    const sig1 = core.renderProjectIcon("alpha", { size: 16, seed: "github.com/acme/alpha" });
    const sig1Dup = core.renderProjectIcon("alpha", { size: 16, seed: "github.com/acme/alpha" });
    const sig2 = core.renderProjectIcon("beta", { size: 16, seed: "github.com/acme/beta" });
    assert.ok(JSON.stringify(sig1).includes("sigil-"), "fallback renders bundled symmetric sigil SVG");
    assert.equal(
      JSON.stringify(sig1),
      JSON.stringify(sig1Dup),
      "Symmetric vector sigil tree is deterministic per seed"
    );
    assert.notEqual(JSON.stringify(sig1), JSON.stringify(sig2), "Symmetric vector sigil differs across seeds");

    assert.equal(
      core.classifySvgPlateMode(
        '<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="#ffffff"/><path d="M0 0"/></svg>'
      ),
      "self"
    );
    assert.equal(
      core.classifySvgPlateMode(
        '<svg viewBox="0 0 16 16"><style>@media (prefers-color-scheme: dark){.ink{fill:#fff}}</style><path class="ink" fill="#18191c"/></svg>'
      ),
      "light-plate"
    );
    assert.equal(
      core.classifySvgPlateMode(
        '<svg viewBox="0 0 16 16"><style>@media (prefers-color-scheme: dark){.a{fill:#fff}.b{stroke:#eee}}</style><path class="a" fill="#18191c"/></svg>'
      ),
      "light-plate"
    );
    assert.equal(
      core.classifySvgPlateMode('<svg viewBox="0 0 16 16"><rect fill="#fafafa" width="16" height="2"/></svg>'),
      "dark-plate"
    );
    assert.equal(
      core.classifySvgPlateMode('<svg viewBox="0 0 16 16"><rect fill="#fafafa" width="10" height="4"/></svg>'),
      "dark-plate"
    );
    assert.equal(
      core.classifySvgPlateMode('<svg viewBox="0 0 16 16"><path fill="#E77B35" d="M0 0"/></svg>'),
      "mid-plate"
    );
    const negPlate = core.deriveProjectPlateColors(null, -5, true);
    assert.ok(negPlate.plateBg.startsWith("#") && negPlate.ink.startsWith("#"));

    const tmpFavUiApp = fs.mkdtempSync(path.join(os.tmpdir(), "keep-fav-ui-"));
    const prevUiAppHome = host.appHome;
    try {
      host.appHome = tmpFavUiApp;
      fs.mkdirSync(path.join(tmpFavUiApp, "keep-favicons"), { recursive: true });
      fs.writeFileSync(path.join(tmpFavUiApp, "keep-favicons", "ui1234.svg"), "<svg/>");
      core.clearFaviconCache();
      const firstPass = core.renderProjectIcon("real-fav", { size: 16, faviconPath: "keep-favicons/ui1234.svg" });
      assert.ok(
        !JSON.stringify(firstPass).includes("ui1234.svg"),
        "Unverified favicon falls back to Bauhaus instead of blank image box"
      );
      await new Promise((r) => setTimeout(r, 25));
      const readyPass = core.renderProjectIcon("real-fav", { size: 16, faviconPath: "keep-favicons/ui1234.svg" });
      assert.ok(
        JSON.stringify(readyPass).includes("keep-favicons/ui1234.svg"),
        "Verified local favicon renders image() element after async exists check"
      );
    } finally {
      host.appHome = prevUiAppHome;
      core.clearFaviconCache();
      fs.rmSync(tmpFavUiApp, { recursive: true, force: true });
    }

    console.log(
      "PASS (23): Project Home keyboard/health/branches, Settings scope/reset, Details/Diff/Files offline notices, PRs dedupe IDs & ScrollHandle release"
    );
  } finally {
    core.closeProjectHome();
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient().catch(() => {});
    host.wsMockActive = origWs;
    host.rpcHandler = origRpc;
    host.spaces = savedSpaces;
    host.panes = savedPanes;
    host.terminals = savedTerminals;
    host.focused = savedFocused;
    host.layout = savedLayout;
    if (savedPeers === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", savedPeers);
    core.updateSettings(savedSettings);
    core.mutateState((d) => {
      Object.assign(d, savedState);
    });
  }
}

// --- (24) Bento Proposal 2 Settings (1-click presets, Scope B 1/2-3/4+ hosts, jump badge, overrides only, Clear all) ---
{
  const savedMachines24 = host.machines;
  const savedSpaces24 = host.spaces;
  const savedLayout24 = host.layout;
  const savedHeaderOwner24 = host.shared.get("keep.headerOwnerAlive");
  const savedPeers24 = host.shared.get("keep.daemonPeers");
  const savedDaemonStatus24 = host.shared.get("keep.daemonStatus");
  const savedReconnectReq24 = host.shared.get("keep.daemonReconnectReq");
  const savedState24 = JSON.parse(JSON.stringify(core.getState()));
  const savedSettings24 = core.getSettings();
  const savedRawSettings24 = host.shared.get("keep.settings");
  try {
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.layout = {
      id: "root",
      children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }],
    };
    host.shared.set("keep.rpcOutbox", []);
    host.shared.delete("keep.fleetSettings");
    host.shared.delete("keep.localSettingsOverrides");
    host.shared.delete("keep.daemonPeers");
    host.machines = [{ name: null, status: "connected" }];
    host.spaces = host.spaces.map((sp) => ({ ...sp, machine: null }));
    core.mutateState((d) => {
      d.machines = [];
    });

    // 1. 1-host hides scope bar/dropdown & renders Display 1-click presets
    const { view: b1View, cx: b1Cx } = mountView("keep-settings", { tab: "display" });
    await flushAsync();
    clickElement(b1View.render(b1Cx), "set-preset-sidebar-projects");
    assert.equal(core.getSettings().boringSidebarEnabled, true, "24: sidebar preset 'projects' enables grouping");
    assert.equal(
      core.getSettings().boringSidebarMultilineRows,
      true,
      "24: sidebar preset 'projects' enables 2-line rows"
    );
    clickElement(b1View.render(b1Cx), "set-preset-sidebar-compact");
    assert.equal(core.getSettings().uxCompactRows, true, "24: sidebar preset 'compact' enables compact rows");

    clickElement(b1View.render(b1Cx), "set-nav-automation");
    const auto1HostIds = collectIds(b1View.render(b1Cx));
    assert.equal(auto1HostIds.includes("set-scope-bar"), false, "24: single host hides scope chip bar");
    assert.equal(auto1HostIds.includes("set-scope-dd-btn"), false, "24: single host hides scope dropdown");
    clickElement(b1View.render(b1Cx), "set-preset-policy-lean");
    assert.equal(
      core.getFleetSettings().unloadGraceSeconds,
      3,
      "24: policy preset 'lean' updates Fleet Common grace=3s"
    );
    b1View.close?.();

    // 1b. 1-host upgrade with pre-existing local machine override exposes scope switcher & Clear all, then hides once cleared
    host.shared.set("keep.localSettingsOverrides", { unloadGraceSeconds: 77 });
    const { view: b1OvView, cx: b1OvCx } = mountView("keep-settings", { tab: "automation" });
    await flushAsync();
    const t1Ov = b1OvView.render(b1OvCx);
    assert.ok(
      collectIds(t1Ov).includes("set-scope-bar"),
      "24 (R1-1): 1-host with local override exposes scope switcher"
    );
    assert.ok(
      collectIds(t1Ov).includes("set-jump-ov-unloadGraceSeconds"),
      "24 (R1-1): 1-host with local override shows Custom · This computer jump pill"
    );
    clickElement(t1Ov, "set-jump-ov-unloadGraceSeconds");
    assert.equal(b1OvView._targetScope, core.LOCAL_SCOPE_ID, "24 (R1-1): jump pill selects This computer");
    const t1Local = b1OvView.render(b1OvCx);
    assert.ok(collectIds(t1Local).includes("set-scope-reset"), "24 (R1-1): This computer banner offers Clear all");
    clickElement(t1Local, "set-scope-reset");
    const t1Cleared = b1OvView.render(b1OvCx);
    assert.equal(core.countScopeOverrides(core.LOCAL_SCOPE_ID), 0, "24 (R1-1): Clear all removes local overrides");
    assert.equal(b1OvView._targetScope, null, "24 (R1-1): clearing last 1-host override returns to unified scope");
    assert.equal(
      collectIds(t1Cleared).includes("set-scope-bar"),
      false,
      "24 (R1-1): scope switcher hides once overrides cleared"
    );
    b1OvView.close?.();

    // 1c. Persisted local worktreeCleanup equal to Fleet values still exposes switcher so it can be cleared
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", { worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP } });
    host.shared.set("keep.localSettingsOverrides", { worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP } });
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID), true);
    assert.ok(core.countScopeOverrides(core.LOCAL_SCOPE_ID) >= 1);
    const { view: b1WcView, cx: b1WcCx } = mountView("keep-settings", { tab: "storage" });
    await flushAsync();
    assert.ok(
      collectIds(b1WcView.render(b1WcCx)).includes("set-scope-bar"),
      "24 (R1-1): persisted equal-valued worktreeCleanup override exposes switcher"
    );
    clickElement(b1WcView.render(b1WcCx), "set-scope-local");
    clickElement(b1WcView.render(b1WcCx), "set-scope-reset");
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID), false);
    assert.equal(collectIds(b1WcView.render(b1WcCx)).includes("set-scope-bar"), false);
    b1WcView.close?.();

    // 1d. Persisted local snoozePresets override alone still exposes switcher, filters to snoozeCard, and clears via Clear all
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", {
      snoozePresets: [{ id: "f1", kind: "after", minutes: 30 }],
    });
    host.shared.set("keep.localSettingsOverrides", {
      snoozePresets: [{ id: "l1", kind: "after", minutes: 15 }],
    });
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID), true);
    const { view: b1SnzView, cx: b1SnzCx } = mountView("keep-settings", { tab: "automation" });
    await flushAsync();
    assert.ok(
      collectIds(b1SnzView.render(b1SnzCx)).includes("set-scope-bar"),
      "24 (R3-1): persisted snoozePresets override alone exposes scope switcher"
    );
    assert.ok(
      collectIds(b1SnzView.render(b1SnzCx)).includes("set-jump-ov-snoozePresets"),
      "24 (R3-1): All scope shows jump pill on snoozeCard"
    );
    clickElement(b1SnzView.render(b1SnzCx), "set-scope-local");
    clickElement(b1SnzView.render(b1SnzCx), "set-scope-only-ov");
    assert.ok(
      collectIds(b1SnzView.render(b1SnzCx)).includes("set-card-snooze"),
      "24 (R3-1): Overrides only keeps snoozeCard visible when snoozePresets is overridden"
    );
    clickElement(b1SnzView.render(b1SnzCx), "set-scope-reset");
    assert.equal(host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope, "machine");
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID), false);
    assert.equal(collectIds(b1SnzView.render(b1SnzCx)).includes("set-scope-bar"), false);
    b1SnzView.close?.();

    // 1e. snoozeWakePolicy control inside Snooze card (Fleet edit + machine override + Overrides only)
    host.shared.set("keep.rpcOutbox", []);
    host.shared.delete("keep.fleetSettings");
    host.shared.delete("keep.localSettingsOverrides");
    const { view: snzPolView, cx: snzPolCx } = mountView("keep-settings", { tab: "automation" });
    await flushAsync();
    const snzPolTree = snzPolView.render(snzPolCx);
    const snzPolIds = collectIds(snzPolTree);
    assert.ok(
      snzPolIds.includes("set-snooze-wake-policy-never") && snzPolIds.includes("set-snooze-wake-policy-on_escalation"),
      "snoozeWakePolicy segmented control renders inside set-card-snooze"
    );
    clickElement(snzPolTree, "set-snooze-wake-policy-on_escalation");
    assert.equal(
      core.getFleetSettings().snoozeWakePolicy,
      "on_escalation",
      "clicking On new alert updates Fleet Common snoozeWakePolicy"
    );
    assert.equal(host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope, "fleet");
    snzPolView.close?.();

    // 2. 2-3 hosts show inline chips + Fleet edit + Machine override + All jump badge + Overrides only + Clear all
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "connected", layout: "ready" },
    ];
    const { view: b2View, cx: b2Cx } = mountView("keep-settings", { tab: "automation" });
    await flushAsync();
    const t2A = b2View.render(b2Cx);
    const ids2A = collectIds(t2A);
    assert.ok(
      ids2A.includes("set-scope-all") && ids2A.includes("set-scope-local") && ids2A.includes("set-scope-gpu-box"),
      "24: 2-host shows inline All | Local | @gpu-box scope chips"
    );
    clickElement(t2A, "set-mem-grace-plus");
    assert.equal(host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope, "fleet", "24: All scope edit uses fleet");

    clickElement(b2View.render(b2Cx), "set-scope-gpu-box");
    clickElement(b2View.render(b2Cx), "set-mem-grace-plus");
    assert.equal(core.hasScopeOverride("gpu-box", "unloadGraceSeconds"), true);

    clickElement(b2View.render(b2Cx), "set-scope-all");
    const allJumpTree = b2View.render(b2Cx);
    assert.ok(
      collectIds(allJumpTree).includes("set-jump-ov-unloadGraceSeconds"),
      "24: Fleet Common view shows clickable Custom · @gpu-box jump pill"
    );
    clickElement(allJumpTree, "set-jump-ov-unloadGraceSeconds");
    assert.equal(b2View.targetMachine, "gpu-box", "24: clicking jump pill switches scope to @gpu-box");

    clickElement(b2View.render(b2Cx), "set-scope-only-ov");
    const ovOnlyIds = collectIds(b2View.render(b2Cx));
    assert.ok(ovOnlyIds.includes("set-mem-grace-row"), "24: Overrides only keeps overridden grace row");
    assert.equal(ovOnlyIds.includes("set-as-merge-row"), false, "24: Overrides only hides inherited settle row");

    clickElement(b2View.render(b2Cx), "set-scope-reset");
    const afterResetIds = collectIds(b2View.render(b2Cx));
    assert.equal(core.hasScopeOverride("gpu-box"), false, "24: Clear all reverts @gpu-box overrides");
    assert.ok(afterResetIds.includes("set-scope-empty-show-all"), "24: empty override view offers Show all");
    clickElement(b2View.render(b2Cx), "set-scope-empty-show-all");
    assert.equal(b2View.scopeOnlyOverrides, false);
    b2View.close?.();

    // 3. 4+ hosts render dropdown menu with Escape dismiss (keeping Settings open)
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "connected", layout: "ready" },
      { name: "arm-node", state: "connected", layout: "ready" },
      { name: "ml-box", state: "connected", layout: "ready" },
    ];
    const { view: b4View, cx: b4Cx } = mountView("keep-settings", { tab: "storage" });
    await flushAsync();
    const t4A = b4View.render(b4Cx);
    assert.ok(collectIds(t4A).includes("set-scope-dd-btn"), "24: 4+ hosts switch to dropdown selector");
    clickElement(t4A, "set-scope-dd-btn");
    const ddTree = b4View.render(b4Cx);
    assert.ok(collectIds(ddTree).includes("set-scope-dd-menu"), "24: clicking dropdown button opens host menu");
    pressKey(ddTree, "keep-settings-card-wrap", "escape");
    assert.equal(b4View.machineMenuOpen, false, "24: Escape closes scope dropdown cleanly");
    clickElement(b4View.render(b4Cx), "set-scope-dd-btn");
    clickElement(b4View.render(b4Cx), "set-scope-dd-ml-box");
    assert.equal(b4View.targetMachine, "ml-box", "24: selecting host from dropdown switches active scope");

    // E2: System tab CLI agents includes 4th host without slice(0, 3) truncation & resets agentsLoaded on scope change
    b4View._tab = "system";
    const sys4Ids = collectIds(b4View.render(b4Cx));
    assert.ok(sys4Ids.includes("set-ag-host-3"), "24 (E2): 4+ hosts keep 4th host selectable in Agents card");
    b4View.agentsLoaded = true;
    b4View.selectTargetScope("arm-node", b4Cx);
    assert.equal(b4View.agentsLoaded, false, "24 (E2): changing target scope invalidates stale agent probe cache");
    b4View.close?.();

    // B1 / B2 / B3 / E1 / E3 / Performance regression test suite (v0.7.1)
    // Performance: 60 projects x 2 hosts on All-scope Storage tab stays bounded in FFI shared reads
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "connected", layout: "ready" },
    ];
    host.shared.set("keep.daemonStatus", { status: "connected" });
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
    ]);
    host.shared.set("keep.remoteV2Peers", { "gpu-box": true });
    host.shared.set("keep.remoteMachineEffective", {});
    host.shared.set("keep.localSettingsOverrides", {});
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", {
      worktreeCleanup: { ...core.OFF_WORKTREE_CLEANUP_DEFAULTS, mode: "off" },
    });
    host.shared.set("keep.settings", {
      ...core.DEFAULT_SETTINGS,
      worktreeCleanup: { ...core.OFF_WORKTREE_CLEANUP_DEFAULTS, mode: "off" },
      projectCleanupOverrides: {},
      machineSettings: {},
    });
    const perfProjs = {};
    for (let i = 0; i < 5; i++) {
      const k = `local::/Users/tester/perf-loc-${i}`;
      perfProjs[k] = { key: k, machine: null, name: `perf-loc-${i}`, folder: `/Users/tester/perf-loc-${i}` };
    }
    for (let i = 0; i < 55; i++) {
      const k = `gpu-box::/data/repos/perf-gpu-${i}`;
      perfProjs[k] = { key: k, machine: "gpu-box", name: `perf-gpu-${i}`, folder: `/data/repos/perf-gpu-${i}` };
    }
    core.mutateState((d) => {
      d.projects = perfProjs;
    });
    const { view: perfView, cx: perfCx } = mountView("keep-settings", { tab: "storage" });
    await flushAsync();
    const origSharedGet = host.shared.get.bind(host.shared);
    let perfSharedReads = 0;
    host.shared.get = (k) => {
      perfSharedReads += 1;
      return origSharedGet(k);
    };
    let allIds = [];
    try {
      allIds = collectIds(perfView.render(perfCx));
    } finally {
      host.shared.get = origSharedGet;
    }
    assert.ok(perfSharedReads < 150, `24 (Perf): 60-project All storage render sharedReads=${perfSharedReads} < 150`);
    assert.ok(allIds.includes("pc-proj-59"), "24 (Perf): renders all 60 project exception headers cleanly");

    // Verify getAllProjectsCached honors fleet & peer-effective scratchBaseDir exclusion for remote projects
    const prevFleetPerf = host.shared.get("keep.fleetSettings");
    host.shared.set("keep.fleetSettings", {
      ...prevFleetPerf,
      scratchBaseDir: "/data/repos/perf-gpu-0",
    });
    const filteredText = collectText(perfView.render(perfCx)).join(" ");
    assert.equal(
      filteredText.includes("perf-gpu-0"),
      false,
      "24 (Review): Storage project exceptions honor fleet scratchBaseDir on remote hosts"
    );
    host.shared.set("keep.fleetSettings", prevFleetPerf);

    // E1: All-scope Run cleanup button enabled when project custom rule or machine cleanup is active while fleet=off
    assert.equal(
      findById(perfView.render(perfCx), "set-delete-now").node?._meta?.handlers?.click,
      undefined,
      "24 (E1): Run cleanup disabled when all rules are off"
    );
    clickElement(perfView.render(perfCx), "pcmode-0-custom");
    clickElement(perfView.render(perfCx), "pc-mrg-0");
    const afterCustomTree = perfView.render(perfCx);
    assert.equal(
      typeof findById(afterCustomTree, "set-delete-now").node?._meta?.handlers?.click,
      "function",
      "24 (E1): active project custom rule enables All-scope Run cleanup"
    );
    // B2: pc-inact-0 (worktreeAfterDays) & pc-close-0 (worktreeOnClose) in Custom project override + Storage set-wc-close
    const afterCustomIds = collectIds(afterCustomTree);
    assert.ok(
      afterCustomIds.includes("pc-inact-0-row") && afterCustomIds.includes("pc-inact-0-plus"),
      "24 (B2): Custom project override includes worktreeAfterDays"
    );
    assert.ok(
      afterCustomIds.includes("pc-close-0"),
      "Custom project override includes worktreeOnClose switch (pc-close-0)"
    );
    clickElement(afterCustomTree, "pc-close-0");
    const closeOutbox = host.shared.get("keep.rpcOutbox").at(-1);
    const closeDeltaEntries = Object.values(closeOutbox?.projectOverrideDeltas?.projectCleanupOverrides || {});
    const closePatchEntries = Object.values(closeOutbox?.params?.patch?.projectCleanupOverrides || {});
    assert.equal(
      closeDeltaEntries[0]?.$fields?.worktreeOnClose,
      true,
      "toggling pc-close-0 from off records worktreeOnClose=true field delta"
    );
    assert.ok(
      closePatchEntries.some((r) => r?.mode === "custom" && r?.worktreeOnClose === true),
      "toggling pc-close-0 from off sets project override worktreeOnClose=true"
    );
    host.shared.set("keep.fleetSettings", { worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP } });
    const customGlobalTree = perfView.render(perfCx);
    assert.ok(collectIds(customGlobalTree).includes("set-wc-close"), "Storage tab renders set-wc-close");
    clickElement(customGlobalTree, "set-wc-close");
    assert.equal(
      core.getFleetSettings().worktreeCleanup.worktreeOnClose,
      false,
      "set-wc-close toggles worktreeOnClose"
    );
    clickElement(perfView.render(perfCx), "set-wc-close");
    assert.equal(core.getFleetSettings().worktreeCleanup.worktreeOnClose, true, "set-wc-close restores true");

    // Policy presets (safe/balanced/lean) set worktreeOnClose appropriately
    perfView._tab = "automation";
    const presetsTree = perfView.render(perfCx);
    clickElement(presetsTree, "set-preset-policy-safe");
    assert.equal(core.getFleetSettings().worktreeCleanup.worktreeOnClose, false);
    clickElement(perfView.render(perfCx), "set-preset-policy-balanced");
    assert.equal(core.getFleetSettings().worktreeCleanup.worktreeOnClose, true);
    perfView._tab = "storage";

    // E3: Fleet Common worktreeKeepWhen="never" warning restores fleet scope from both All scope & inheriting machine scope
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", {
      worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, worktreeKeepWhen: "never" },
    });
    const neverTree = perfView.render(perfCx);
    assert.ok(collectIds(neverTree).includes("set-ext-never-restore-0"));
    clickElement(neverTree, "set-ext-never-restore-0");
    const lastFleetRestore = host.shared.get("keep.rpcOutbox").at(-1);
    assert.equal(lastFleetRestore?.params?.scope, "fleet", "24 (E3): Fleet never restore targets fleet scope");

    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", {
      worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, worktreeKeepWhen: "never" },
    });
    perfView.selectTargetScope("gpu-box", perfCx);
    const machineNeverTree = perfView.render(perfCx);
    assert.ok(collectIds(machineNeverTree).includes("set-ext-never-restore-0"));
    clickElement(machineNeverTree, "set-ext-never-restore-0");
    assert.equal(
      host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope,
      "fleet",
      "24 (E3-inherited): Machine scope inheriting Fleet never restores fleet scope"
    );
    perfView.selectTargetScope(null, perfCx);

    // E1-agg: All scope aggregates remote cleanupByMachine running & lastRun when local cleanup is idle
    core.mutateState((d) => {
      d.cleanup = {};
      d.cleanupByMachine = {
        "gpu-box": {
          running: true,
          lastRun: {
            finishedAt: Date.now() - 5000,
            counts: { removed: 2, kept: 1, failed: 0 },
            entries: [{ tabId: "t-rem", title: "remote-task", outcome: "deleted", reason: "merged" }],
          },
        },
      };
    });
    const aggTree = perfView.render(perfCx);
    const aggText = collectText(aggTree).join(" ");
    assert.ok(aggText.includes(core.t("settings.cleanupRunning")), "24 (E1-agg): All scope reflects remote running");
    assert.ok(aggText.includes("@gpu-box · remote-task"), "24 (E1-agg): All scope includes remote lastRun entries");

    // E2-local & E2-race: Switching back to local resets agentInspectScope & ignores stale in-flight remote probe
    perfView.selectTargetScope("gpu-box", perfCx);
    const inFlightRemote = perfView.refreshAgentsCheck("gpu-box");
    perfView.selectTargetScope(core.LOCAL_SCOPE_ID, perfCx);
    assert.equal(perfView.agentInspectScope, core.LOCAL_SCOPE_ID, "24 (E2-local): agentInspectScope resets to local");
    assert.equal(perfView.agentsLoaded, false, "24 (E2-local): agentsLoaded invalidates on return to local");
    await inFlightRemote;
    assert.equal(
      perfView.agentsLoaded,
      false,
      "24 (E2-race): stale in-flight remote probe does not overwrite newly selected local scope"
    );
    perfView.selectTargetScope(null, perfCx);

    // 1A-browse: All-scope Browse contracts $HOME paths to ~/, while local scope preserves exact picked path
    const prevPick24 = host.pickFolderResult;
    try {
      host.shared.set("keep.rpcOutbox", []);
      host.pickFolderResult = `${host.home}/fleet-repos`;
      clickElement(perfView.render(perfCx), "set-loc-projects-pick");
      await flushAsync();
      assert.equal(
        host.shared.get("keep.rpcOutbox").at(-1)?.params?.patch?.projectsBaseDir,
        "~/fleet-repos",
        "24 (1A-browse): All scope contracts $HOME subdir to ~/..."
      );
      host.shared.set("keep.rpcOutbox", []);
      perfView.selectTargetScope(core.LOCAL_SCOPE_ID, perfCx);
      host.pickFolderResult = `${host.home}/local-repos`;
      clickElement(perfView.render(perfCx), "set-loc-projects-pick");
      await flushAsync();
      assert.equal(
        host.shared.get("keep.rpcOutbox").at(-1)?.params?.patch?.projectsBaseDir,
        `${host.home}/local-repos`,
        "24 (1A-browse): Local scope preserves absolute picked path"
      );
    } finally {
      host.pickFolderResult = prevPick24;
    }
    perfView.close?.();

    // B1: Snooze quick-add buttons emit id and semantically deduplicate against daemon p-tom preset
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", { snoozePresets: [...core.DEFAULT_SNOOZE_PRESETS] });
    const { view: snzView, cx: snzCx } = mountView("keep-settings", { tab: "automation" });
    await flushAsync();
    const outBeforeDup = host.shared.get("keep.rpcOutbox").length;
    clickElement(snzView.render(snzCx), "snz-add-4"); // +Tomorrow 09:00 matches p-tom
    assert.equal(
      host.shared.get("keep.rpcOutbox").length,
      outBeforeDup,
      "24 (B1): duplicate Tomorrow 09:00 does not emit redundant update"
    );
    clickElement(snzView.render(snzCx), "snz-add-0"); // +15m
    const snzOut = host.shared.get("keep.rpcOutbox").at(-1)?.params?.patch?.snoozePresets;
    assert.equal(snzOut?.at(-1)?.id, "q-15m", "24 (B1): quick-add snooze preset includes non-empty id");
    snzView.close?.();

    // B3: Local daemon offline shows Reconnect button in System tab
    const prevReqTs = host.shared.get("keep.daemonReconnectReq")?.ts || 0;
    host.shared.set("keep.daemonStatus", { status: "disconnected" });
    const { view: offView, cx: offCx } = mountView("keep-settings", { tab: "system" });
    await flushAsync();
    const offTree = offView.render(offCx);
    assert.ok(
      collectIds(offTree).includes("set-daemon-reconnect"),
      "24 (B3): disconnected daemon exposes Reconnect btn"
    );
    clickElement(offTree, "set-daemon-reconnect");
    await flushAsync();
    assert.ok(
      (host.shared.get("keep.daemonReconnectReq")?.ts || 0) > prevReqTs,
      "24 (B3): clicking set-daemon-reconnect triggers reconnectDaemon"
    );
    offView.close?.();

    // All-scope cleanup lastRun entries interleave hosts round-robin so one host with 8+ entries does not hide peers
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "connected", layout: "ready" },
    ];
    host.shared.set("keep.daemonStatus", { status: "connected" });
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
    ]);
    core.mutateState((d) => {
      const now = Date.now();
      d.cleanup = {
        running: false,
        lastRun: {
          finishedAt: now - 1000,
          counts: { removed: 10, kept: 0, failed: 0 },
          entries: Array.from({ length: 10 }, (_, i) => ({
            tabId: `t-loc-${i}`,
            title: `local-task-${i}`,
            outcome: "deleted",
            reason: "merged",
          })),
        },
      };
      d.cleanupByMachine = {
        "gpu-box": {
          running: false,
          lastRun: {
            finishedAt: now - 5000,
            counts: { removed: 2, kept: 0, failed: 0 },
            entries: [
              { tabId: "t-rem-0", title: "peer-task-0", outcome: "deleted", reason: "merged" },
              { tabId: "t-rem-1", title: "peer-task-1", outcome: "kept", reason: "dirty" },
            ],
          },
        },
      };
    });
    const { view: rrView, cx: rrCx } = mountView("keep-settings", { tab: "storage" });
    await flushAsync();
    const rrText = collectText(rrView.render(rrCx)).join(" ");
    assert.ok(rrText.includes("local-task-0"), "24 (All-lastRun-fairness): keeps newest local entries");
    assert.ok(
      rrText.includes("@gpu-box · peer-task-0"),
      "24 (All-lastRun-fairness): includes remote entries even when local has 10 entries"
    );
    rrView.close?.();

    // Remote offline -> online transition re-probes CLI agents instead of getting stuck on Not found
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "disconnected", layout: "ready" },
    ];
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "c-gpu", state: "disconnected", protocol_version: 2 },
    ]);
    const { view: reView, cx: reCx } = mountView("keep-settings", { tab: "system", machine: "gpu-box" });
    await flushAsync();
    assert.equal(reView.agentsLoaded, false, "24 (Agent-online-reprobe): offline remote keeps agentsLoaded=false");
    const offlineSysText = collectText(reView.render(reCx)).join(" ");
    assert.ok(
      offlineSysText.includes(core.t("settings.machineStateOffline")),
      "24 (Agent-online-reprobe): offline remote displays Offline pill"
    );
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "connected", layout: "ready" },
    ];
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
    ]);
    reView.render(reCx);
    await flushAsync();
    const reOnlineText = collectText(reView.render(reCx)).join(" ");
    assert.equal(reView.agentsLoaded, true, "24 (Agent-online-reprobe): online recovery completes agent probe");
    assert.ok(
      reOnlineText.includes(core.t("settings.agentReady")),
      "24 (Agent-online-reprobe): re-probed online host shows Ready agents instead of stale Not found"
    );
    reView.close?.();

    console.log(
      "PASS (24): Bento Proposal 2 presets, Scope B switcher (1/2-3/4+ hosts), jump pill, overrides-only, reset & v0.7.1 fixes"
    );
  } finally {
    host.machines = savedMachines24;
    host.spaces = savedSpaces24;
    host.layout = savedLayout24;
    if (savedHeaderOwner24 === undefined) host.shared.delete("keep.headerOwnerAlive");
    else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner24);
    if (savedPeers24 === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", savedPeers24);
    if (savedDaemonStatus24 === undefined) host.shared.delete("keep.daemonStatus");
    else host.shared.set("keep.daemonStatus", savedDaemonStatus24);
    if (savedReconnectReq24 === undefined) host.shared.delete("keep.daemonReconnectReq");
    else host.shared.set("keep.daemonReconnectReq", savedReconnectReq24);
    host.shared.set("keep.rpcOutbox", []);
    host.shared.delete("keep.fleetSettings");
    host.shared.delete("keep.localSettingsOverrides");
    if (savedRawSettings24 === undefined) host.shared.delete("keep.settings");
    else host.shared.set("keep.settings", savedRawSettings24);
    core.updateSettings(savedSettings24);
    core.mutateState((d) => {
      Object.assign(d, savedState24);
    });
  }
}

// ---------------------------------------------------------------------------
// 25. Frame Snapshot FFI Budget, 15s Cache Fix & Resize 16px Deadband Regression Gate
// ---------------------------------------------------------------------------
{
  const savedSpaces25 = host.spaces;
  const savedPanes25 = host.panes;
  const savedTerms25 = host.terminals;
  const savedAgents25 = host.agents;
  const savedMachines25 = host.machines;
  const savedFocused25 = host.focused;
  const savedLayout25 = host.layout;
  const savedProps25 = host.props;
  const savedSettings25 = core.getSettings();
  const savedState25 = core.getState();
  const savedHdrW25 = host.shared.get("keep.hdrW");
  const savedSideW25 = host.shared.get("keep.sideW");
  const savedStateRev25 = host.shared.get("keep.stateRev");
  const savedNotice25 = host.shared.get("keep.sessionNoticeSeen");
  const savedFocusTrack25 = host.shared.get("keep.focusTrack");
  const origDateNow25 = Date.now;
  const origSharedGet25 = host.shared.get.bind(host.shared);
  const origSharedSet25 = host.shared.set.bind(host.shared);
  const origWinDesc25 = Object.getOwnPropertyDescriptor(host, "window");
  const origSetDesc25 = Object.getOwnPropertyDescriptor(host, "settings");
  const origHomeDesc25 = Object.getOwnPropertyDescriptor(host, "home");

  const ffiCounts = { sharedGet: 0, sharedSet: 0, window: 0, settings: 0, home: 0 };
  const resetCounts = () => {
    ffiCounts.sharedGet = 0;
    ffiCounts.sharedSet = 0;
    ffiCounts.window = 0;
    ffiCounts.settings = 0;
    ffiCounts.home = 0;
  };
  const wrapProp = (prop, origDesc) => {
    const val = origDesc && "value" in origDesc ? origDesc.value : host[prop];
    Object.defineProperty(host, prop, {
      configurable: true,
      enumerable: true,
      get() {
        ffiCounts[prop]++;
        return val;
      },
    });
  };

  let sbPerf = null;
  let hdPerf = null;
  let pfPerf = null;
  let sbSnooze = null;
  let hdResize = null;
  let sbResize = null;

  try {
    host.machines = [
      { name: null, status: "connected" },
      { name: "gpu-box", state: "connected", layout: "ready" },
    ];
    host.shared.set("keep.daemonStatus", { status: "connected" });
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
    ]);
    host.shared.set("keep.machineHomes", { "gpu-box": "/home/tester" });
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.rpcActionFlight", {});

    const spaces60 = [];
    const panes100 = [];
    const terms100 = [];
    const agents100 = [];
    const sessions100 = {};
    const projects60 = {};
    const gitCache60 = {};
    const prCache60 = {};
    const now25 = origDateNow25();

    for (let p = 0; p < 60; p++) {
      const machine = p < 20 ? null : "gpu-box";
      const folder = machine ? `/data/repos/r-${p}` : `/Users/tester/dev/r-${p}`;
      const pKey = `${machine || "local"}::${folder}`;
      projects60[pKey] = { key: pKey, machine, name: `r-${p}`, folder };
      gitCache60[pKey] = {
        cwd: folder,
        root: folder,
        branch: `feat/work-${p}`,
        isGit: true,
        isWorktree: p % 3 === 0,
        dirty: p % 2 === 0,
        aheadCount: p % 4,
        repoIdentity: `github.com/org/r-${p}`,
      };
      prCache60[`${machine || "local"}::${folder}:feat/work-${p}`] = {
        number: 100 + p,
        state: "OPEN",
        title: `PR ${p}`,
        url: `https://github.com/org/r-${p}/pull/${100 + p}`,
        additions: 12,
        deletions: 4,
        root: folder,
        machine,
      };
      const spId = `sp-25-${p}`;
      const spTabs = [];
      const tCount = p < 40 ? 2 : 1;
      for (let ti = 0; ti < tCount; ti++) {
        const idx = p * 2 + ti;
        const tabId = `tab-25-${idx}`;
        const termAddr = `${machine ? `${machine}/` : ""}t-25-${idx}`;
        const status =
          idx % 10 === 0 ? "pending_approval" : idx % 7 === 0 ? "working" : idx % 5 === 0 ? "completed" : "idle";
        const settled = idx >= 70 && idx < 85;
        const snoozedUntil = idx >= 85 ? now25 + 3600000 : null;
        spTabs.push({ id: tabId, name: `Thread ${idx}`, named: true, active: idx === 0, status, settled });
        panes100.push({
          pane: `pane-25-${idx}`,
          tab: tabId,
          terminal: termAddr,
          cwd: folder,
          branch: `feat/work-${p}`,
          status,
        });
        terms100.push({ address: termAddr, state: "running", status: { state: status }, turn: 2 });
        agents100.push({ address: termAddr, status, title: `Agent ${idx}`, since: now25 - 5000 });
        sessions100[tabId] = mkSessionView({
          now: now25,
          id: tabId,
          spaceId: spId,
          title: `Task ${idx}`,
          ownActivity: status,
          effectiveActivity: status,
          shelf: settled ? "settled" : snoozedUntil ? "snoozed" : idx < 3 ? "pinned" : "active",
          settledAt: settled ? now25 - 60000 : null,
          snoozedUntil,
          wake: idx === 1 ? { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: now25 - 1000 } : null,
          pinnedAt: idx < 3 ? now25 - 1000 : null,
          unread: idx % 5 === 0,
          lastTurn: 2,
          seenTurn: idx % 5 === 0 ? 1 : 2,
          lastActivityAt: now25 - idx * 5000,
          updatedAt: now25 - idx * 5000,
          createdAt: now25 - idx * 10000,
          trackedPrs: idx % 3 === 0 ? [{ number: 100 + p, state: "OPEN", additions: 12, deletions: 4 }] : [],
        });
      }
      spaces60.push({ id: spId, name: `r-${p}`, folder, machine, active: p === 0, tabs: spTabs });
    }

    host.spaces = spaces60;
    host.panes = panes100;
    host.terminals = terms100;
    host.agents = agents100;
    host.focused = { space: "sp-25-0", tab: "tab-25-0", pane: "pane-25-0" };
    host.layout = {
      id: "root",
      children: [
        { id: "sidebar", hidden: false, px: 312 },
        { id: "panel", hidden: true, px: 436 },
        { id: "banner", hidden: true },
        { id: "sub-tabs", hidden: true },
        {
          id: "work-content",
          active: "work-stage",
          children: [
            {
              id: "work-stage",
              children: [
                { id: "terminal-col", hidden: false },
                { id: "file-stage", hidden: true },
                { id: "file-stage-bottom", hidden: true },
              ],
            },
          ],
        },
        { id: "panel-body", active: "diff" },
      ],
    };
    core.updateSettings({ sidebarWorkingShelfEnabled: true, uxGroupAttention: true, showRepoFavicons: true });
    core.mutateState((d) => {
      d.sessions = sessions100;
      d.projects = projects60;
      d.gitCache = gitCache60;
      d.prCache = prCache60;
      d.machines = host.machines;
    });

    const sbM = mountView("keep-sidebar");
    sbPerf = sbM.view;
    const hdM = mountView("keep-header");
    hdPerf = hdM.view;

    host.shared.get = (k) => {
      ffiCounts.sharedGet++;
      return origSharedGet25(k);
    };
    host.shared.set = (k, v) => {
      ffiCounts.sharedSet++;
      return origSharedSet25(k, v);
    };
    wrapProp("window", origWinDesc25);
    wrapProp("settings", origSetDesc25);
    wrapProp("home", origHomeDesc25);

    resetCounts();
    sbPerf.render(sbM.cx);
    assert.ok(ffiCounts.sharedGet < 50, `25: KeepSidebar COLD sharedGet=${ffiCounts.sharedGet} < 50`);
    assert.ok(ffiCounts.window <= 3, `25: KeepSidebar COLD window=${ffiCounts.window} <= 3`);
    assert.ok(ffiCounts.settings <= 3, `25: KeepSidebar COLD settings=${ffiCounts.settings} <= 3`);
    assert.ok(ffiCounts.home <= 2, `25: KeepSidebar COLD home=${ffiCounts.home} <= 2`);

    resetCounts();
    sbPerf.render(sbM.cx);
    assert.ok(ffiCounts.sharedGet < 30, `25: KeepSidebar WARM sharedGet=${ffiCounts.sharedGet} < 30`);
    assert.ok(ffiCounts.window <= 2, `25: KeepSidebar WARM window=${ffiCounts.window} <= 2`);
    assert.ok(ffiCounts.settings <= 2, `25: KeepSidebar WARM settings=${ffiCounts.settings} <= 2`);
    assert.equal(ffiCounts.sharedSet, 0, "25: KeepSidebar WARM render emits 0 setShared calls");

    resetCounts();
    hdPerf.render(hdM.cx);
    assert.ok(ffiCounts.sharedGet < 50, `25: KeepHeader COLD sharedGet=${ffiCounts.sharedGet} < 50`);
    assert.ok(ffiCounts.window <= 3, `25: KeepHeader COLD window=${ffiCounts.window} <= 3`);
    assert.ok(ffiCounts.settings <= 3, `25: KeepHeader COLD settings=${ffiCounts.settings} <= 3`);
    assert.ok(ffiCounts.home <= 2, `25: KeepHeader COLD home=${ffiCounts.home} <= 2`);

    resetCounts();
    hdPerf.render(hdM.cx);
    assert.ok(ffiCounts.sharedGet < 50, `25: KeepHeader WARM sharedGet=${ffiCounts.sharedGet} < 50`);
    assert.ok(ffiCounts.window <= 3, `25: KeepHeader WARM window=${ffiCounts.window} <= 3`);
    assert.ok(ffiCounts.settings <= 3, `25: KeepHeader WARM settings=${ffiCounts.settings} <= 3`);
    assert.ok(ffiCounts.home <= 2, `25: KeepHeader WARM home=${ffiCounts.home} <= 2`);
    assert.equal(ffiCounts.sharedSet, 0, "25: KeepHeader WARM render emits 0 setShared calls");

    const pfM = mountView("keep-project-filter", { projects: Object.values(projects60) });
    pfPerf = pfM.view;
    resetCounts();
    pfPerf.render(pfM.cx);
    assert.ok(ffiCounts.sharedGet < 40, `25: KeepProjectFilter (60 proj) sharedGet=${ffiCounts.sharedGet} < 40`);
    assert.ok(ffiCounts.window <= 3, `25: KeepProjectFilter (60 proj) window=${ffiCounts.window} <= 3`);

    // 15s wipe removal & exact snoozedUntil invalidation
    let fakeNow = origDateNow25();
    Date.now = () => fakeNow;
    host.spaces = [
      {
        id: "sp-snz",
        name: "snz-proj",
        folder: "/Users/tester/dev/snz-proj",
        machine: null,
        active: true,
        tabs: [{ id: "tab-snz", name: "Snoozed", named: true, active: true, status: "idle" }],
      },
    ];
    host.panes = [{ pane: "pane-snz", tab: "tab-snz", terminal: "t-snz", cwd: "/Users/tester/dev/snz-proj" }];
    host.terminals = [{ address: "t-snz", state: "running", status: { state: "idle" } }];
    host.agents = [];
    host.focused = { space: "sp-snz", tab: "tab-snz", pane: "pane-snz" };
    core.mutateState((d) => {
      d.projects = {
        "local::/Users/tester/dev/snz-proj": {
          key: "local::/Users/tester/dev/snz-proj",
          machine: null,
          name: "snz-proj",
          folder: "/Users/tester/dev/snz-proj",
        },
      };
      d.sessions = {
        "tab-snz": mkSessionView({
          now: fakeNow,
          id: "tab-snz",
          spaceId: "sp-snz",
          title: "Snoozed Task",
          shelf: "snoozed",
          snoozedUntil: fakeNow + 60000,
          wake: null,
          lastActivityAt: fakeNow,
        }),
      };
      d.gitCache = {};
      d.prCache = {};
    });
    const sbSnzM = mountView("keep-sidebar");
    sbSnooze = sbSnzM.view;
    sbSnooze.render(sbSnzM.cx);
    const cacheT0 = sbSnooze._modelCache;
    assert.equal(cacheT0.snoozedRows.length, 1, "25: active snoozed thread placed in snoozedRows at t0");
    assert.equal(
      cacheT0.nextTimeTransitionAt,
      fakeNow + 60000,
      "25: nextTimeTransitionAt pinned to exact snoozedUntil"
    );

    fakeNow += 30000;
    sbSnooze.render(sbSnzM.cx);
    assert.equal(sbSnooze._modelCache, cacheT0, "25: _modelCache preserved past 15s/30s before snoozedUntil");

    fakeNow += 30000;
    sbSnooze.render(sbSnzM.cx);
    assert.notEqual(sbSnooze._modelCache, cacheT0, "25: _modelCache rebuilds once now reaches snoozedUntil");
    core.mutateState((d) => {
      d.sessions["tab-snz"] = patchSessionView(d.sessions["tab-snz"], {
        shelf: "active",
        snoozedUntil: null,
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: fakeNow },
      });
    });
    sbSnooze.render(sbSnzM.cx);
    assert.equal(
      sbSnooze._modelCache.snoozedRows.length,
      0,
      "25: woke session leaves snoozedRows immediately on server SSOT shelf transition"
    );

    // Host-field changes (pane.branch / pane.program) invalidate _modelCache without a stateRev bump
    const cacheBeforeHostField = sbSnooze._modelCache;
    host.panes[0].branch = "feat/host-branch";
    sbSnooze.render(sbSnzM.cx);
    assert.notEqual(sbSnooze._modelCache, cacheBeforeHostField, "25: pane.branch change invalidates _modelCache");
    const cacheBeforeProg = sbSnooze._modelCache;
    host.panes[0].program = { key: "claude", name: "claude", shell: false, agent: true };
    sbSnooze.render(sbSnzM.cx);
    assert.notEqual(sbSnooze._modelCache, cacheBeforeProg, "25: pane.program change invalidates _modelCache");
    const cacheBeforeAgentApp = sbSnooze._modelCache;
    host.agents = [{ address: "t-snz", status: "working", app: "codex", program: { key: "codex" } }];
    sbSnooze.render(sbSnzM.cx);
    assert.notEqual(sbSnooze._modelCache, cacheBeforeAgentApp, "25: agent seeded in cache");
    const cacheBeforeAppOnly = sbSnooze._modelCache;
    host.agents[0].app = "claude";
    sbSnooze.render(sbSnzM.cx);
    assert.notEqual(sbSnooze._modelCache, cacheBeforeAppOnly, "25: agent.app change invalidates _modelCache");
    const cacheBeforeAgentProgKey = sbSnooze._modelCache;
    host.agents[0].program = { key: "omp" };
    sbSnooze.render(sbSnzM.cx);
    assert.notEqual(
      sbSnooze._modelCache,
      cacheBeforeAgentProgKey,
      "25: agent.program.key change invalidates _modelCache"
    );
    Date.now = origDateNow25;

    // 16px resize setShared deadband for keep.hdrW & keep.sideW
    host.shared.delete("keep.hdrW");
    host.shared.delete("keep.sideW");
    const hdrWrites = [];
    const sideWrites = [];
    host.shared.set = (k, v) => {
      if (k === "keep.hdrW") hdrWrites.push(v);
      if (k === "keep.sideW") sideWrites.push(v);
      return origSharedSet25(k, v);
    };
    const hdRM = mountView("keep-header");
    hdResize = hdRM.view;
    const hdrNodeR = findById(hdResize.render(hdRM.cx), "keep-header-root").node;
    hdrNodeR._meta.handlers.size_change({ width: 700, height: 42 }, hdRM.cx);
    for (let w = 701; w <= 710; w++) {
      hdrNodeR._meta.handlers.size_change({ width: w, height: 42 }, hdRM.cx);
    }
    assert.deepEqual(hdrWrites, [700], "25: keep.hdrW ignores 1px resize jitter inside 16px deadband");
    hdrNodeR._meta.handlers.size_change({ width: 720, height: 42 }, hdRM.cx);
    assert.deepEqual(hdrWrites, [700, 720], "25: keep.hdrW updates once resize delta >= 16px");

    const sbRM = mountView("keep-sidebar");
    sbResize = sbRM.view;
    const sbNodeR = findById(sbResize.render(sbRM.cx), "keep-sidebar-root").node;
    sbNodeR._meta.handlers.size_change({ width: 300, height: 700 }, sbRM.cx);
    for (let w = 301; w <= 310; w++) {
      sbNodeR._meta.handlers.size_change({ width: w, height: 700 }, sbRM.cx);
    }
    assert.deepEqual(sideWrites, [300], "25: keep.sideW ignores 1px resize jitter inside 16px deadband");
    sbNodeR._meta.handlers.size_change({ width: 320, height: 700 }, sbRM.cx);
    assert.deepEqual(sideWrites, [300, 320], "25: keep.sideW updates once resize delta >= 16px");

    console.log("PASS (25): Frame snapshot FFI budget (<50), 15s cache fix & 16px resize deadband");
  } finally {
    Date.now = origDateNow25;
    sbPerf?.close?.();
    hdPerf?.close?.();
    pfPerf?.close?.();
    sbSnooze?.close?.();
    hdResize?.close?.();
    sbResize?.close?.();
    host.shared.get = origSharedGet25;
    host.shared.set = origSharedSet25;
    if (origWinDesc25) Object.defineProperty(host, "window", origWinDesc25);
    if (origSetDesc25) Object.defineProperty(host, "settings", origSetDesc25);
    if (origHomeDesc25) Object.defineProperty(host, "home", origHomeDesc25);
    host.spaces = savedSpaces25;
    host.panes = savedPanes25;
    host.terminals = savedTerms25;
    host.agents = savedAgents25;
    host.machines = savedMachines25;
    host.focused = savedFocused25;
    host.layout = savedLayout25;
    host.props = savedProps25;
    if (savedHdrW25 === undefined) host.shared.delete("keep.hdrW");
    else host.shared.set("keep.hdrW", savedHdrW25);
    if (savedSideW25 === undefined) host.shared.delete("keep.sideW");
    else host.shared.set("keep.sideW", savedSideW25);
    if (savedNotice25 === undefined) host.shared.delete("keep.sessionNoticeSeen");
    else host.shared.set("keep.sessionNoticeSeen", savedNotice25);
    if (savedFocusTrack25 === undefined) host.shared.delete("keep.focusTrack");
    else host.shared.set("keep.focusTrack", savedFocusTrack25);
    if (savedStateRev25 === undefined) host.shared.delete("keep.stateRev");
    else host.shared.set("keep.stateRev", savedStateRev25);
    core.updateSettings(savedSettings25);
    core.mutateState((d) => {
      Object.assign(d, savedState25);
    });
  }
}

// 26. Remote FolderBrowser: lookahead prefetch cache hit (0-RPC child/parent nav), 0-RPC local filter,
// deferred remembered-path persistence, and host modal render isolation from keep.state
{
  const savedLayout26 = host.layout;
  const savedMachines26 = [...host.machines];
  const savedProps26 = host.props;
  const savedSettings26 = core.getSettings();
  const savedHeaderOwner26 = host.shared.get("keep.headerOwnerAlive");
  const origSharedGet26 = host.shared.get.bind(host.shared);
  const origSharedSet26 = host.shared.set.bind(host.shared);
  const origRpc26 = host.rpcHandler;
  const origWsMock26 = host.wsMockActive;
  let fbSetView = null;
  let fbNpView = null;
  try {
    host.layout = JSON.parse(JSON.stringify(layoutJson));
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.machines = [
      { name: null, status: "connected" },
      { name: "mbp", target: "dev@mbp", state: "connected", layout: "ready" },
    ];
    host.wsMockActive = true;
    const dirCalls = [];
    const tree = {
      "/": {
        cwd: "/",
        isGit: false,
        dirs: [{ name: "data", path: "/data", isGit: false }],
        prefetched: {
          "/data": {
            cwd: "/data",
            isGit: false,
            dirs: [{ name: "workspace", path: "/data/workspace", isGit: false }],
            total: 1,
            hasMore: false,
            truncated: false,
            partial: false,
            error: null,
          },
        },
      },
      "/data": {
        cwd: "/data",
        isGit: false,
        dirs: [{ name: "workspace", path: "/data/workspace", isGit: false }],
        prefetched: {
          "/data/workspace": {
            cwd: "/data/workspace",
            isGit: false,
            dirs: [
              { name: "projects", path: "/data/workspace/projects", isGit: false },
              { name: "rust", path: "/data/workspace/rust", isGit: true },
            ],
            total: 2,
            hasMore: false,
            truncated: false,
            partial: false,
            error: null,
          },
        },
      },
      "/data/workspace": {
        cwd: "/data/workspace",
        isGit: false,
        dirs: [
          { name: "projects", path: "/data/workspace/projects", isGit: false },
          { name: "rust", path: "/data/workspace/rust", isGit: true },
        ],
        prefetched: {
          "/data/workspace/projects": {
            cwd: "/data/workspace/projects",
            isGit: false,
            dirs: [{ name: "herdr-keep", path: "/data/workspace/projects/herdr-keep", isGit: true }],
            total: 1,
            hasMore: false,
            truncated: false,
            partial: false,
            error: null,
          },
        },
      },
    };
    host.rpcHandler = async (method, params) => {
      if (method === "fs.dirs") {
        dirCalls.push({
          path: params.path,
          query: params.query || "",
          prefetchChildren: Boolean(params.prefetch_children ?? params.prefetchChildren),
        });
        const entry = tree[params.path] || { cwd: params.path, isGit: false, dirs: [], prefetched: null };
        const q = String(params.query || "").toLowerCase();
        const filtered = q ? entry.dirs.filter((d) => d.name.toLowerCase().includes(q)) : entry.dirs;
        return {
          cwd: entry.cwd,
          isGit: entry.isGit,
          dirs: filtered,
          total: filtered.length,
          hasMore: false,
          truncated: false,
          partial: false,
          error: null,
          prefetched: params.prefetch_children && !q ? entry.prefetched || null : null,
        };
      }
      if (method === "env.probe_agents") return { agents: [], home: "/home/dev" };
      return {};
    };

    const settingsWrites = [];
    let stateReadsDuringRender = 0;
    let countingStateReads = false;
    host.shared.get = (k) => {
      if (countingStateReads && k === "keep.state") stateReadsDuringRender++;
      return origSharedGet26(k);
    };
    host.shared.set = (k, v) => {
      if (k === "keep.settings") settingsWrites.push(v);
      return origSharedSet26(k, v);
    };

    const { view: setV, cx: setCx } = mountView("keep-settings");
    fbSetView = setV;
    await flushAsync();
    setV.browsingLoc = { key: "projectsBaseDir", inputRef: setV.projectsDirInput, title: "Projects" };
    setV.browser.open("mbp", "/", setCx);
    await flushAsync();

    // 1. Render isolation while keep-settings browser is active
    countingStateReads = true;
    setV.render(setCx);
    countingStateReads = false;
    assert.equal(
      stateReadsDuringRender,
      0,
      "26: KeepSettings.render skips shared('keep.state') completely while folder browser is open"
    );

    assert.equal(dirCalls.length, 1, "26: initial open issues exactly 1 fs.dirs RPC with prefetch_children");
    assert.equal(dirCalls[0].prefetchChildren, true);
    settingsWrites.length = 0;

    // 2. Navigate to prefetched child /data -> immediate synchronous update (0 blocking wait)
    const navDataP = setV.browser.navigate("/data", setCx);
    assert.equal(setV.browser.cwd, "/data", "26: prefetched child /data displays synchronously");
    assert.equal(setV.browser.dirs[0]?.name, "workspace");
    assert.equal(settingsWrites.length, 0, "26: intermediate navigate does not write keep.settings");
    await navDataP;
    await flushAsync();

    // Background revalidation fetched /data with prefetch_children -> /data/workspace is now cached too
    const navWsP = setV.browser.navigate("/data/workspace", setCx);
    assert.equal(
      setV.browser.cwd,
      "/data/workspace",
      "26: lookahead-prefetched /data/workspace displays synchronously"
    );
    assert.equal(setV.browser.dirs.length, 2);
    assert.equal(settingsWrites.length, 0, "26: still zero keep.settings writes during drilldown");
    await navWsP;
    await flushAsync();

    // 3. Local instant filtering on complete directory issues 0 RPCs
    const callsBeforeFilter = dirCalls.length;
    setV.browser.filterInput.set_value("rust");
    setV.browser.filterInput.emit("change", {}, setCx);
    assert.equal(setV.browser.dirs.length, 1, "26: local instant filter narrows dirs synchronously");
    assert.equal(setV.browser.dirs[0]?.name, "rust");
    setV.browser.clearFilter(setCx);
    assert.equal(setV.browser.dirs.length, 2, "26: local clearFilter restores dirs synchronously");
    await flushAsync();
    assert.equal(dirCalls.length, callsBeforeFilter, "26: complete-dir filter & clear issue 0 remote RPCs");

    // 4. Parent navigation (fb-up -> /data) hits cache immediately with 0 extra RPC when recent
    const callsBeforeUp = dirCalls.length;
    clickElement(setV.render(setCx), "fb-up");
    assert.equal(setV.browser.cwd, "/data", "26: fb-up switches synchronously via cache");
    await flushAsync();
    assert.equal(dirCalls.length, callsBeforeUp, "26: recent parent directory fb-up issues 0 extra RPCs");

    // 5. Commit remembered path only once on select
    clickElement(setV.render(setCx), "fb-select");
    await flushAsync();
    assert.equal(
      core.getRememberedBrowsePath("mbp"),
      "/data",
      "26: fb-select commits final remembered browse path once"
    );

    // 6. KeepNewProject browser mode also skips shared('keep.state') during render
    const { view: npB, cx: npBCx } = mountView("keep-new-project", { machine: "mbp", openBrowser: true });
    fbNpView = npB;
    await flushAsync();
    countingStateReads = true;
    npB.render(npBCx);
    countingStateReads = false;
    assert.equal(
      stateReadsDuringRender,
      0,
      "26: KeepNewProject.render skips shared('keep.state') completely while folder browser is open"
    );
    clickElement(npB.render(npBCx), "fb-close");
    await flushAsync();

    console.log(
      "PASS (26): Remote FolderBrowser lookahead prefetch cache, 0-RPC local filter, deferred settings commit & render isolation"
    );
  } finally {
    fbSetView?.close?.();
    fbNpView?.close?.();
    host.shared.get = origSharedGet26;
    host.shared.set = origSharedSet26;
    host.rpcHandler = origRpc26;
    host.wsMockActive = origWsMock26;
    host.layout = savedLayout26;
    host.machines = savedMachines26;
    host.props = savedProps26;
    if (savedHeaderOwner26 === undefined) host.shared.delete("keep.headerOwnerAlive");
    else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner26);
    core.updateSettings(savedSettings26);
  }
}

// ---------------------------------------------------------------------------
// 27. Opt-in UI Monitoring & Interaction Bridge (InMemoryQaTransport + keep_ui primitives)
// ---------------------------------------------------------------------------
{
  const savedBridgeShared = host.shared.has("keep.ui_bridge.enabled")
    ? host.shared.get("keep.ui_bridge.enabled")
    : undefined;
  const savedChecking26 = host.checking;
  host.checking = false;
  host.shared.delete("keep.ui_bridge.enabled");

  const uiBridgeMod = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
    "./keep_client.js": clientMod,
  });
  const uiWithBridge = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
    "./keep_i18n.js": i18nMod,
    "./keep_client.js": clientMod,
    "./keep_ui_sdk.js": uiSdkMod,
    "./keep_ui_bridge.js": uiBridgeMod,
  });

  // 26a: Default disabled (even with keep_ui_bridge loaded in loader) stays completely inert
  let defaultNotifies = 0;
  const offScope = uiWithBridge.createViewScope(
    { _modName: "test-off" },
    {
      notify() {
        defaultNotifies++;
      },
    }
  );
  const offRes = uiWithBridge.withFrameSnapshot(() => {
    assert.equal(uiWithBridge.getQaFrameCollector(), null, "26a: _qaFrame is null when disabled");
    return "ok-off";
  }, offScope);
  assert.equal(offRes, "ok-off");
  await Promise.resolve();
  assert.equal(defaultNotifies, 0, "26a: disabled bridge emits 0 notifications");
  offScope.close();

  // 26b: Opt-in session via InMemoryQaTransport covers primitives, actionability gates & stale refs
  const transport = new uiBridgeMod.InMemoryQaTransport();
  let bridgeNotifies = 0;
  let btnClicks = 0;
  let switchState = false;
  let segVal = "a";
  let stepVal = 10;
  let keyPressed = null;
  let btnLabel = "Save";
  let hoverRevealedClicks = 0;
  const inp = new MockInputState({ value: "" });
  const mockCx = {
    notify() {
      bridgeNotifies++;
    },
    spawn() {
      return null;
    },
  };
  const brScope = uiWithBridge.createViewScope({ _modName: "test-bridge" }, mockCx, {
    modName: "test-bridge",
    instanceId: "test-bridge",
    slot: "sidebar",
    qaTransport: transport,
  });

  try {
    // Allow lazy import("./keep_ui_bridge.js") microtask to settle
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(bridgeNotifies >= 1, "26b: session attachment triggers initial notify");

    const renderBridgeFrame = () =>
      uiWithBridge.withFrameSnapshot(() => {
        const pal = uiWithBridge.C();
        assert.ok(uiWithBridge.getQaFrameCollector(), "26b: collector active during render");
        uiWithBridge.zedBtn(pal, {
          id: "br-save",
          label: btnLabel,
          onClick: () => {
            btnClicks++;
          },
        });
        uiWithBridge.zedBtn(pal, {
          id: "br-disabled",
          label: "Disabled",
          disabled: true,
          onClick: () => {
            btnClicks += 100;
          },
        });
        uiWithBridge.zedInputBar(pal, {
          id: "br-input",
          input: inp,
          cx: mockCx,
          onKeyDown: (ev) => {
            keyPressed = ev?.key ?? null;
          },
        });
        uiWithBridge.zedSwitch(pal, "br-switch", switchState, () => {
          switchState = !switchState;
        });
        uiWithBridge.zedSeg(
          pal,
          "br-seg",
          [
            { value: "a", label: "Alpha" },
            { value: "b", label: "Beta" },
          ],
          segVal,
          (v) => {
            segVal = v;
          }
        );
        uiWithBridge.zedStepper(
          pal,
          "br-step",
          String(stepVal),
          () => {
            stepVal--;
          },
          () => {
            stepVal++;
          }
        );
        uiWithBridge.zedInertRegion(true, () => {
          uiWithBridge.zedBtn(pal, { id: "br-inert", label: "Inert", onClick: () => {} });
        });
        uiWithBridge.zedDisclosureBody(false, () => {
          uiWithBridge.zedBtn(pal, { id: "br-collapsed", label: "Collapsed", onClick: () => {} });
        });
        uiWithBridge.zedRailRow(pal, {
          id: "br-row-1",
          onClick: () => {},
        });
        uiWithBridge.zedHoverGroup("br-row-1", () => {
          uiWithBridge.zedInteractive(gpuiKitMock.div(), {
            id: "br-row-action",
            role: "button",
            label: "More",
            requiresHover: true,
            onClick: () => {
              hoverRevealedClicks++;
            },
          });
        });
        return true;
      }, brScope);

    renderBridgeFrame();
    const snap1 = await transport.snapshot();
    assert.equal(snap1.treeVersion, 1, "26b: first populated render sets treeVersion=1");
    assert.equal(snap1.renderEpoch, 1, "26b: renderEpoch=1");
    const saveNode = snap1.nodes.find((n) => n.id === "br-save");
    assert.equal(saveNode?.ref, "test-bridge@v1:br-save");
    assert.equal(saveNode?.component, "action", "26b: primitive component metadata exposed");
    const hoverActionNode = snap1.nodes.find((n) => n.id === "br-row-action");
    assert.equal(hoverActionNode?.parentId, "br-row-1", "26b: hover group sets parentId");

    // Unchanged re-render must increment renderEpoch without bumping treeVersion
    renderBridgeFrame();
    const snap1b = await transport.snapshot();
    assert.equal(snap1b.treeVersion, 1, "26b: unchanged frame keeps treeVersion=1");
    assert.equal(snap1b.renderEpoch, 2, "26b: unchanged frame bumps renderEpoch");

    // Query filters
    const qDisabled = await transport.query({ state: "disabled" });
    assert.equal(qDisabled.matches.length, 1);
    assert.equal(qDisabled.matches[0].id, "br-disabled");
    const qInput = await transport.query({ role: "input" });
    assert.equal(qInput.matches[0]?.id, "br-input");

    // Actionability gates
    const resDis = await transport.act({ ref: "test-bridge@v1:br-disabled", action: "click" });
    assert.equal(resDis.ok, false);
    assert.equal(resDis.error?.code, "NODE_DISABLED");

    const resInert = await transport.act({ ref: "test-bridge@v1:br-inert", action: "click" });
    assert.equal(resInert.ok, false);
    assert.equal(resInert.error?.code, "NODE_INERT");

    const resCol = await transport.act({ ref: "test-bridge@v1:br-collapsed", action: "click" });
    assert.equal(resCol.ok, false);
    assert.equal(resCol.error?.code, "NODE_COLLAPSED");

    const resHoverBlocked = await transport.act({ ref: "test-bridge@v1:br-row-action", action: "click" });
    assert.equal(resHoverBlocked.ok, false);
    assert.equal(resHoverBlocked.error?.code, "NOT_VISIBLE_UNTIL_HOVERED");

    const resHover = await transport.act({ ref: "test-bridge@v1:br-row-1", action: "hover" });
    assert.equal(resHover.ok, true);
    const resAfterHover = await transport.act({ ref: "test-bridge@v1:br-row-action", action: "click" });
    assert.equal(resAfterHover.ok, true);
    assert.equal(hoverRevealedClicks, 1);

    // Valid actions on primitives
    const resClick = await transport.act({ ref: "test-bridge@v1:br-save", action: "click" });
    assert.equal(resClick.ok, true);
    assert.equal(btnClicks, 1);

    const resType = await transport.act({ id: "br-input", action: "type", text: "hello" });
    assert.equal(resType.ok, true);
    assert.equal(inp.value(), "hello");
    await transport.act({ id: "br-input", action: "key", key: "enter" });
    assert.equal(keyPressed, "enter");
    await transport.act({ id: "br-input", action: "clear" });
    assert.equal(inp.value(), "");

    await transport.act({ id: "br-switch", action: "toggle" });
    assert.equal(switchState, true);
    await transport.act({ id: "br-seg-b", action: "select", value: "b" });
    assert.equal(segVal, "b");
    await transport.act({ id: "br-step-plus", action: "click" });
    assert.equal(stepVal, 11);

    // Mutation bumps treeVersion -> old v1 ref rejected unless forceStale=true
    btnLabel = "Save Now";
    renderBridgeFrame();
    const snap2 = await transport.snapshot();
    assert.equal(snap2.treeVersion, 2, "26b: mutated label bumps treeVersion=2");
    const resStale = await transport.act({ ref: "test-bridge@v1:br-save", action: "click" });
    assert.equal(resStale.ok, false);
    assert.equal(resStale.error?.code, "STALE_REF");
    const resForce = await transport.act({
      ref: "test-bridge@v1:br-save",
      action: "click",
      forceStale: true,
    });
    assert.equal(resForce.ok, true);
    assert.equal(btnClicks, 2);

    // Regression: socket-microtask act where cx.notify/cx.spawn throw outside host call falls back to timer.after(0, cb, { owner })
    let timerNotifyCount = 0;
    let timerSchedules = 0;
    let pendingTimerCb = null;
    let lastTimerOpts = null;
    const timerView = {};
    const throwingCx = {
      notify() {
        throw new Error("outside host call");
      },
      spawn() {
        throw new Error("outside host call");
      },
      timer: {
        after(ms, cb, opts) {
          assert.equal(ms, 0, "26b: coalesced notify fallback uses 0ms timer");
          timerSchedules++;
          pendingTimerCb = cb;
          lastTimerOpts = opts;
          return { cancel() {} };
        },
      },
    };
    const timerTransport = new uiBridgeMod.InMemoryQaTransport();
    const timerScope = uiWithBridge.createViewScope(timerView, throwingCx, {
      modName: "test-timer-notify",
      instanceId: "test-timer-notify",
      qaTransport: timerTransport,
    });
    try {
      await new Promise((r) => setTimeout(r, 15));
      let toggled = false;
      uiWithBridge.withFrameSnapshot(() => {
        uiWithBridge.zedDisclosureHeader(gpuiKitMock.div(), {
          id: "tn-disc",
          label: "State",
          expanded: !toggled,
          onToggle: (c2) => {
            toggled = !toggled;
            c2?.notify?.();
          },
        });
      }, timerScope);
      // Wait for queued timer callback from initial session mount to clear before triggering act
      if (pendingTimerCb) {
        pendingTimerCb({
          notify() {
            timerNotifyCount++;
          },
        });
        pendingTimerCb = null;
      }
      const beforeTimers = timerSchedules;
      const beforeNotifies = timerNotifyCount;
      lastTimerOpts = null;
      await timerTransport.act({ id: "tn-disc", action: "collapse" });
      await timerTransport.act({ id: "tn-disc", action: "expand" });
      assert.equal(timerSchedules, beforeTimers + 1, "26b: coalesce multiple notifies before timer tick");
      assert.strictEqual(lastTimerOpts?.owner, timerView, "26b: timer.after fallback receives { owner: slot.view }");
      assert.ok(typeof pendingTimerCb === "function", "26b: scheduled timer.after(0) notify callback");
      pendingTimerCb({
        notify() {
          timerNotifyCount++;
        },
      });
      assert.equal(timerNotifyCount, beforeNotifies + 1, "26b: cTimer.notify() runs inside GPUI timer callback");
    } finally {
      timerScope.close();
    }

    // Verify GUI callbacks and QA bridge actions dispatch through the same shared primitive & allow guards,
    // both when QA bridge is OFF (_qaFrame === null) and when QA bridge is ON (_qaFrame !== null).
    {
      let allowGate = false;
      let parStepVal = 10;
      const counts = { inter: 0, btn: 0, disc: 0, sw: 0, seg: 0, step: 0, confirmHuman: 0, escOnly: 0, keyDown: 0 };
      const pal = uiWithBridge.C();
      const renderParTree = (inBridge = false) =>
        uiWithBridge.withFrameSnapshot(
          () => {
            assert.equal(Boolean(uiWithBridge.getQaFrameCollector()), inBridge);
            const root = gpuiKitMock.div();
            const children = [
              uiWithBridge.zedInteractive(gpuiKitMock.div(), {
                id: "par-inter",
                label: "Par Inter",
                allow: () => allowGate,
                onClick: () => counts.inter++,
              }),
              uiWithBridge.zedBtn(pal, {
                id: "par-btn",
                label: "Par Btn",
                allow: () => allowGate,
                onClick: () => counts.btn++,
              }),
              uiWithBridge.zedDisclosureHeader(gpuiKitMock.div(), {
                id: "par-disc",
                label: "Par Disc",
                expanded: false,
                allow: () => allowGate,
                onToggle: () => counts.disc++,
              }),
              uiWithBridge.zedSwitch(pal, "par-sw", false, () => counts.sw++, {
                label: "Par Switch",
                allow: () => allowGate,
              }),
              uiWithBridge.zedSeg(
                pal,
                "par-seg",
                [
                  { value: "x", label: "X" },
                  { value: "y", label: "Y" },
                ],
                "x",
                () => counts.seg++,
                { allow: (act, p) => allowGate && !(act === "select" && p?.value === "z") }
              ),
              uiWithBridge.zedStepper(
                pal,
                "par-step",
                String(parStepVal),
                () => {
                  throw new Error("should not bypass createStepper onMinus when stepperOpts.onChange is present");
                },
                () => {
                  throw new Error("should not bypass createStepper onPlus when stepperOpts.onChange is present");
                },
                84,
                {
                  value: parStepVal,
                  min: 0,
                  max: 20,
                  step: 2,
                  // Action + state + payload-sensitive guard: blocks stepping up while value === 10
                  allow: (act, p, st) => {
                    if (!allowGate) return false;
                    if (act === "step" && Number(p?.delta) > 0 && st.value === 10) return false;
                    return true;
                  },
                  onChange: (nextVal) => {
                    parStepVal = nextVal;
                    counts.step++;
                  },
                }
              ),
              uiWithBridge.zedBtn(pal, {
                id: "par-danger",
                label: "Danger",
                variant: "danger",
                onClick: () => counts.confirmHuman++,
              }),
              uiWithBridge.zedPopupFrame(pal, {
                id: "par-popup",
                onEscape: () => counts.escOnly++,
                onKeyDown: (ev) => {
                  counts.keyDown++;
                  if (ev?.key === "Escape") counts.escOnly++;
                },
                child: gpuiKitMock.div().child("body"),
              }),
            ];
            return children.reduce((acc, ch) => acc.child(ch), root);
          },
          inBridge ? brScope : null
        );

      // Part A: Normal rendering (_qaFrame === null) enforces allow guards on GPUI handlers
      const offTreeDenied = renderParTree(false);
      findById(offTreeDenied, "par-inter")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(offTreeDenied, "par-btn")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(offTreeDenied, "par-disc")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(offTreeDenied, "par-sw")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(offTreeDenied, "par-seg-y")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(offTreeDenied, "par-step-plus")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(offTreeDenied, "par-step-minus")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg, counts.step],
        [0, 0, 0, 0, 0, 0],
        "26b parity (off): allow=false blocks GPUI clicks on all shared primitive adapters including stepper"
      );

      // Confirm-gated danger button still executes on direct human click when _qaFrame is off
      findById(offTreeDenied, "par-danger")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.equal(counts.confirmHuman, 1, "26b parity (off): human click executes confirmRequired button");

      // GPUI keydown with Escape must not double-fire onEscape via createOverlay.key
      findById(offTreeDenied, "par-popup")?.node?._meta?.handlers?.keydown?.({ key: "Escape" }, mockCx);
      assert.equal(counts.keyDown, 1, "26b parity (off): zedPopupFrame keydown invokes onKeyDown once");
      assert.equal(counts.escOnly, 1, "26b parity (off): zedPopupFrame keydown Escape does not double-fire onEscape");

      // Part B: Opt-in bridge active (_qaFrame !== null) rejects both GPUI and QA bridge when allow=false
      allowGate = false;
      const onTreeDenied = renderParTree(true);
      findById(onTreeDenied, "par-inter")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeDenied, "par-btn")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeDenied, "par-disc")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeDenied, "par-sw")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeDenied, "par-seg-y")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeDenied, "par-step-plus")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeDenied, "par-step-minus")?.node?._meta?.handlers?.click?.({}, mockCx);
      for (const actReq of [
        { id: "par-inter", action: "click" },
        { id: "par-btn", action: "click" },
        { id: "par-disc", action: "toggle" },
        { id: "par-sw", action: "toggle" },
        { id: "par-seg", action: "select", value: "y" },
        { id: "par-seg-y", action: "click" },
        { id: "par-step", action: "step", delta: 2 },
        { id: "par-step-plus", action: "click" },
        { id: "par-step-minus", action: "click" },
      ]) {
        const res = await transport.act(actReq);
        assert.equal(res.ok, false, `26b parity (on): bridge denies ${actReq.id} when allow=false`);
        assert.equal(res.error?.code, "ACTION_CANCELLED");
      }
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg, counts.step],
        [0, 0, 0, 0, 0, 0],
        "26b parity (on): allow=false blocks both GPUI and bridge invocations including seg cell & stepper"
      );

      // confirmRequired blocks agent act without allowConfirm, while allowing human GPUI click
      const resConfirmDeny = await transport.act({ id: "par-danger", action: "click" });
      assert.equal(resConfirmDeny.ok, false);
      assert.equal(resConfirmDeny.error?.code, "CONFIRM_REQUIRED");
      findById(onTreeDenied, "par-danger")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.equal(counts.confirmHuman, 2, "26b parity (on): human GPUI click bypasses agent-only confirmRequired");

      // QA bridge synthetic Escape key still triggers onEscape
      const resEscBridge = await transport.act({ id: "par-popup", action: "key", key: "Escape" });
      assert.equal(resEscBridge.ok, true);
      assert.equal(counts.escOnly, 3, "26b parity (on): bridge key=Escape triggers onEscape (+onKeyDown)");

      // Part C: allow=true permits both GPUI and QA bridge invocations
      allowGate = true;
      const onTreeAllowed = renderParTree(true);
      findById(onTreeAllowed, "par-inter")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeAllowed, "par-btn")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeAllowed, "par-disc")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeAllowed, "par-sw")?.node?._meta?.handlers?.click?.({}, mockCx);
      findById(onTreeAllowed, "par-seg-y")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg],
        [1, 1, 1, 1, 1],
        "26b parity: allow=true permits GPUI clicks"
      );
      for (const actReq of [
        { id: "par-inter", action: "click" },
        { id: "par-btn", action: "click" },
        { id: "par-disc", action: "toggle" },
        { id: "par-sw", action: "toggle" },
        { id: "par-seg", action: "select", value: "y" },
      ]) {
        const res = await transport.act(actReq);
        assert.equal(res.ok, true, `26b parity: bridge permits ${actReq.id} when allow=true`);
      }
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg],
        [2, 2, 2, 2, 2],
        "26b parity: allow=true permits bridge actions"
      );

      // Part D: Action-sensitive stepper allow guard checks `step` with delta & state across GUI and bridge
      // Step-up is blocked at parStepVal=10 through GUI +click, bridge par-step-plus click, and bridge step(+2)
      parStepVal = 10;
      const onStepTree = renderParTree(true);
      findById(onStepTree, "par-step-plus")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.equal(parStepVal, 10, "26b stepper parity: GUI +click honors step allow guard");
      const resStepPlus = await transport.act({ id: "par-step-plus", action: "click" });
      assert.equal(resStepPlus.ok, false);
      assert.equal(resStepPlus.error?.code, "ACTION_CANCELLED");
      const resStepUp = await transport.act({ id: "par-step", action: "step", delta: 2 });
      assert.equal(resStepUp.ok, false);
      assert.equal(resStepUp.error?.code, "ACTION_CANCELLED");
      assert.equal(parStepVal, 10);

      // Stepping down uses delta=-2, which IS permitted by the action-sensitive guard (10 -> 8 -> 6 -> 4)
      findById(onStepTree, "par-step-minus")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.equal(parStepVal, 8, "26b stepper parity: GUI -click steps via createStepper (10 -> 8)");
      const resStepMinus = await transport.act({ id: "par-step-minus", action: "click" });
      assert.equal(resStepMinus.ok, true);
      assert.equal(parStepVal, 6, "26b stepper parity: bridge -click steps via createStepper (8 -> 6)");
      const resStepDown = await transport.act({ id: "par-step", action: "step", delta: -2 });
      assert.equal(resStepDown.ok, true);
      assert.equal(parStepVal, 4, "26b stepper parity: bridge step(-2) steps via createStepper (6 -> 4)");

      // Now value != 10, so stepping up IS allowed through GUI +click too (4 -> 6)
      findById(onStepTree, "par-step-plus")?.node?._meta?.handlers?.click?.({}, mockCx);
      assert.equal(parStepVal, 6, "26b stepper parity: GUI +click allowed once value != 10");
    }

    console.log(
      "PASS (26b): UI bridge unit tests (default-off inertness, actionability gates, stale refs, primitives)"
    );
  } finally {
    brScope.close();
    inp.release();
    host.checking = savedChecking26;
    if (savedBridgeShared === undefined) host.shared.delete("keep.ui_bridge.enabled");
    else host.shared.set("keep.ui_bridge.enabled", savedBridgeShared);
  }
}

// ---------------------------------------------------------------------------
// SECTION 26c: Headless UI SDK unit tests (definePrimitive + all 13 behaviors)
// ---------------------------------------------------------------------------
{
  const userMeta = { source: "user", cx: { notify() {} } };
  const agentMeta = { source: "agent", cx: { notify() {} } };

  // 1. definePrimitive + createAction + confirmRequired + custom allow guard
  let actClicks = 0;
  let allowReject = false;
  const actInst = uiSdkMod.createAction("sdk-act", {
    label: "Run",
    confirmRequired: true,
    allow: (action) => (allowReject && action === "click" ? "Custom blocked" : true),
    onClick: () => {
      actClicks++;
    },
  });
  assert.equal(actInst.component, "action");
  assert.equal(actInst.invoke("click", null, agentMeta).error?.code, "CONFIRM_REQUIRED");
  assert.equal(actInst.invoke("click", null, userMeta).ok, true);
  assert.equal(actInst.invoke("click", null, { ...agentMeta, allowConfirm: true }).ok, true);
  assert.equal(actClicks, 2);
  allowReject = true;
  assert.equal(actInst.invoke("click", null, userMeta).error?.code, "ACTION_CANCELLED");

  // 2. createToggle (toggle / set_checked)
  let togVal = false;
  const togInst = uiSdkMod.createToggle("sdk-tog", {
    checked: togVal,
    onToggle: (next) => {
      togVal = next;
    },
  });
  assert.equal(togInst.invoke("set_checked", { checked: true }, agentMeta).ok, true);
  assert.equal(togVal, true);
  assert.equal(togInst.invoke("toggle", null, userMeta).ok, true);
  assert.equal(togVal, false);

  // 3. createSelection (select + roving key navigation)
  let selVal = "a";
  const selInst = uiSdkMod.createSelection("sdk-sel", {
    options: [
      { key: "a", label: "Alpha" },
      { key: "b", label: "Beta", disabled: true },
      { key: "c", label: "Gamma" },
    ],
    value: selVal,
    onSelect: (v) => {
      selVal = v;
    },
  });
  assert.equal(selInst.api.selectNext(userMeta), true, "26c: roving focus skips disabled item");
  assert.equal(selVal, "c");
  assert.equal(selInst.invoke("select", { value: "a" }, agentMeta).ok, true);
  assert.equal(selVal, "a");
  assert.equal(selInst.invoke("select", { value: "b" }, agentMeta).error?.code, "ITEM_DISABLED");

  // 4. createDisclosure (expand / collapse / toggle)
  let openState = false;
  const discInst = uiSdkMod.createDisclosure("sdk-disc", {
    label: "Details",
    expanded: openState,
    onToggle: (next) => {
      openState = next;
    },
  });
  assert.equal(discInst.invoke("expand", null, agentMeta).ok, true);
  assert.equal(openState, true);
  assert.equal(discInst.invoke("collapse", null, agentMeta).ok, true);
  assert.equal(openState, false);

  // 5. createTextField
  let tfVal = "init";
  let tfFocused = false;
  let tfKey = "";
  const tfInst = uiSdkMod.createTextField("sdk-tf", {
    value: tfVal,
    onSetValue: (text, opts) => {
      tfVal = opts.replace ? text : tfVal + text;
    },
    onClear: () => {
      tfVal = "";
    },
    onFocus: () => {
      tfFocused = true;
    },
    onBlur: () => {
      tfFocused = false;
    },
    onKey: (k) => {
      tfKey = k;
    },
  });
  assert.equal(tfInst.invoke("set_value", { value: "abc" }, agentMeta).ok, true);
  assert.equal(tfVal, "abc");
  assert.equal(tfInst.invoke("type", { text: "!" }, agentMeta).ok, true);
  assert.equal(tfVal, "abc!");
  assert.equal(tfInst.invoke("focus", null, agentMeta).ok, true);
  assert.equal(tfFocused, true);
  assert.equal(tfInst.invoke("blur", null, agentMeta).ok, true);
  assert.equal(tfFocused, false);
  assert.equal(tfInst.invoke("key", { key: "enter" }, agentMeta).ok, true);
  assert.equal(tfKey, "enter");

  // 6. createOverlay
  let ovOpen = false;
  const ovInst = uiSdkMod.createOverlay("sdk-ov", {
    open: ovOpen,
    onOpen: () => {
      ovOpen = true;
    },
    onClose: () => {
      ovOpen = false;
    },
    onEscape: () => {
      ovOpen = false;
    },
  });
  assert.equal(ovInst.invoke("open", null, agentMeta).ok, true);
  assert.equal(ovOpen, true);
  assert.equal(ovInst.invoke("dismiss", null, agentMeta).ok, true);
  assert.equal(ovOpen, false);

  // 7. createHoverReveal
  let hovOpen = false;
  const hrInst = uiSdkMod.createHoverReveal("sdk-hr", {
    hovered: hovOpen,
    onHover: (next) => {
      hovOpen = next;
    },
  });
  assert.equal(hrInst.state.hovered, false);
  assert.equal(hrInst.invoke("hover", { value: true }, agentMeta).ok, true);
  assert.equal(hovOpen, true);
  assert.equal(hrInst.state.hovered, true);

  // 8. createVirtualList
  let vlSel = "";
  let vlScrolled = -1;
  const vlInst = uiSdkMod.createVirtualList("sdk-vl", {
    items: [
      { id: "k1", key: "k1", label: "One" },
      { id: "k2", key: "k2", label: "Two" },
    ],
    onSelect: (k) => {
      vlSel = k;
    },
    onScrollTo: (off) => {
      vlScrolled = off;
    },
  });
  assert.equal(vlInst.invoke("select", { value: "k2" }, agentMeta).ok, true);
  assert.equal(vlSel, "k2");
  assert.equal(vlInst.invoke("scroll_to", { value: 1 }, agentMeta).ok, true);
  assert.equal(vlScrolled, 1);

  // 9. createReorder
  let reordered = null;
  const roInst = uiSdkMod.createReorder("sdk-ro", {
    items: [
      { key: "t1", label: "Tab 1" },
      { key: "t2", label: "Tab 2" },
    ],
    onReorder: (fromKey, toKey, after) => {
      reordered = { fromKey, toKey, after };
    },
  });
  assert.equal(roInst.invoke("reorder", { fromKey: "t1", toKey: "t2", after: true }, agentMeta).ok, true);
  assert.deepEqual(reordered, { fromKey: "t1", toKey: "t2", after: true });
  assert.equal(roInst.invoke("reorder", { fromKey: "missing", toKey: "t2" }, agentMeta).error?.code, "ITEM_NOT_FOUND");

  // 10. createContextMenu
  let cmClosed = 0;
  let cmOpened = 0;
  const cmInst = uiSdkMod.createContextMenu("sdk-cm", {
    open: false,
    onOpen: () => {
      cmOpened++;
    },
    onDismiss: () => {
      cmClosed++;
    },
  });
  assert.equal(cmInst.invoke("open", null, agentMeta).ok, true);
  assert.equal(cmOpened, 1);
  assert.equal(cmInst.invoke("dismiss", null, agentMeta).ok, true);
  assert.equal(cmClosed, 1);

  // 11. createInlineEdit
  let ieVal = "title";
  let ieEditing = false;
  let ieCommitted = false;
  const ieInst = uiSdkMod.createInlineEdit("sdk-ie", {
    value: ieVal,
    editing: ieEditing,
    onBegin: () => {
      ieEditing = true;
    },
    onSetValue: (next) => {
      ieVal = next;
    },
    onCommit: () => {
      ieCommitted = true;
      ieEditing = false;
    },
    onCancel: () => {
      ieEditing = false;
    },
  });
  assert.equal(ieInst.invoke("begin_edit", null, agentMeta).ok, true);
  assert.equal(ieEditing, true);
  assert.equal(ieInst.invoke("set_value", { value: "new title" }, agentMeta).ok, true);
  assert.equal(ieInst.invoke("commit_edit", null, agentMeta).ok, true);
  assert.equal(ieCommitted, true);
  assert.equal(ieVal, "new title");

  // 12. createCodeEditor
  let ceVal = "const x = 1;";
  const ceInst = uiSdkMod.createCodeEditor("sdk-ce", {
    value: ceVal,
    onSetValue: (next) => {
      ceVal = next;
    },
    onClear: () => {
      ceVal = "";
    },
  });
  assert.equal(ceInst.invoke("set_value", { value: "const y = 2;" }, agentMeta).ok, true);
  assert.equal(ceVal, "const y = 2;");

  // 13. createStepper
  let stepN = 5;
  const stInst = uiSdkMod.createStepper("sdk-st", {
    value: stepN,
    min: 0,
    max: 10,
    step: 1,
    onChange: (next) => {
      stepN = next;
    },
  });
  assert.equal(stInst.invoke("step", { delta: -2 }, agentMeta).ok, true);
  assert.equal(stepN, 3);

  console.log("PASS (26c): Headless UI SDK primitives & 13 behaviors unit tests");
}

// ---------------------------------------------------------------------------
// SECTION 27a: Static coverage lint across all 24 mods + src/keep_folder_browser.ts
// ---------------------------------------------------------------------------
{
  const modDirs = fs
    .readdirSync(path.join(REPO_ROOT, "mods"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("keep-"))
    .map((d) => d.name)
    .sort();
  assert.equal(modDirs.length, 24, `27a: expected 24 keep-* mod dirs, got ${modDirs.length}`);
  assert.deepEqual(
    manifest.mods.map((m) => m.name).sort(),
    modDirs,
    "27a: manifest.json matches all 24 keep-* mod dirs"
  );

  const FORBIDDEN_LEGACY =
    /\b(qaNode|qaInput|qaVirtualList|qaEditor|qaScroll|qaFocus|withQaInert|withQaCollapsed|withQaHoverParent)\b/;
  const FORBIDDEN_RAW_HANDLER =
    /\.(on_click|on_mouse_down|on_key_down|on_hover|on_item_click|on_window_mouse_move|on_window_mouse_up|on_mouse_down_out|on_scroll_wheel|on_action)\s*\(/;

  for (const modName of modDirs) {
    const src = fs.readFileSync(path.join(REPO_ROOT, "mods", modName, "main.ts"), "utf8");
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    assert.ok(src.includes("createViewScope("), `27a (${modName}): missing createViewScope call`);
    assert.ok(
      new RegExp(`modName:\\s*"${modName}"`).test(src),
      `27a (${modName}): createViewScope must pass modName: "${modName}"`
    );
    assert.ok(
      src.includes("withFrameSnapshot(") && /withFrameSnapshot\([\s\S]*,\s*this\._scope\s*\)/.test(src),
      `27a (${modName}): render must pass this._scope to withFrameSnapshot`
    );

    const legacyMatch = stripped.match(FORBIDDEN_LEGACY);
    assert.equal(
      legacyMatch,
      null,
      `27a (${modName}): legacy instrumentation '${legacyMatch?.[0]}' must not appear in mods; use zed* SDK primitives`
    );
    const rawMatch = stripped.match(FORBIDDEN_RAW_HANDLER);
    assert.equal(
      rawMatch,
      null,
      `27a (${modName}): raw GPUI handler '${rawMatch?.[0]}' must be routed through zed* SDK primitives`
    );
    assert.equal(
      /\bv_virtual_list\s*\(/.test(stripped),
      false,
      `27a (${modName}): use zedVirtualList instead of raw v_virtual_list`
    );
    assert.equal(
      /\bEditor\.new\s*\(/.test(stripped),
      false,
      `27a (${modName}): use zedCodeEditor instead of raw Editor.new`
    );
    assert.equal(
      /\bTextView\.markdown\s*\(/.test(stripped),
      false,
      `27a (${modName}): use zedMarkdownView instead of raw TextView.markdown`
    );
    if (/\bInput(?:State)?\.new\s*\(/.test(stripped)) {
      assert.ok(
        /\b(zedInputBar|zedInputField)\s*\(/.test(stripped) || modName === "keep-files",
        `27a (${modName}): InputState must be paired with zedInputBar/zedInputField`
      );
    }
  }
  const fbSrc = fs
    .readFileSync(path.join(REPO_ROOT, "src", "keep_folder_browser.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.equal(FORBIDDEN_LEGACY.test(fbSrc), false, "27a (keep_folder_browser): no legacy qa* calls");
  assert.equal(FORBIDDEN_RAW_HANDLER.test(fbSrc), false, "27a (keep_folder_browser): no raw .on_* handlers");
  console.log("PASS (27a): strict UI SDK architectural lint across all 24 mods + FolderBrowserController");
}

// ---------------------------------------------------------------------------
// SECTION 27b: All 24 mods InMemoryQaTransport + confirmRequired/revealHover + 120-thread/30-proj perf
// ---------------------------------------------------------------------------
{
  const savedChecking27 = host.checking;
  const savedBridge27 = host.shared.has("keep.ui_bridge.enabled")
    ? host.shared.get("keep.ui_bridge.enabled")
    : undefined;
  const mountedQaViews = [];
  const createdTransports = [];

  try {
    host.checking = false;
    host.shared.set("keep.ui_bridge.enabled", true);
    seedWorkspace();

    const uiBridge27 = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
      "./keep_client.js": clientMod,
    });
    const uiBase27 = loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
      "./keep_i18n.js": i18nMod,
      "./keep_client.js": clientMod,
      "./keep_ui_sdk.js": uiSdkMod,
      "./keep_ui_bridge.js": uiBridge27,
    });
    const uiProxy27 = new Proxy(uiBase27, {
      get(target, prop) {
        if (prop === "createViewScope") {
          return (view, cx, opts = {}) => {
            const tr = new uiBridge27.InMemoryQaTransport();
            const mergedOpts = { ...opts, qaTransport: opts?.qaTransport || tr };
            createdTransports.push({
              transport: mergedOpts.qaTransport,
              modName: mergedOpts.modName || view?._modName || null,
            });
            return target.createViewScope(view, cx, mergedOpts);
          };
        }
        return target[prop];
      },
    });
    const core27 = loadModuleFile(path.join(JS_ROOT, "src", "keep_core.js"), {
      "./keep_i18n.js": i18nMod,
      "./keep_schema_version.js": schemaMod,
      "./keep_session_semantics.js": semanticsMod,
      "./keep_client.js": clientMod,
      "./keep_ui_sdk.js": uiSdkMod,
      "./keep_ui.js": uiProxy27,
      "./keep_file_stage.js": fileStageMod,
    });
    const browser27 = loadModuleFile(path.join(JS_ROOT, "src", "keep_folder_browser.js"), {
      "./keep_core.js": core27,
    });
    const qaModClasses = {};
    for (const entry of manifest.mods) {
      const loaded = loadModuleFile(path.join(JS_ROOT, "mods", entry.name, "main.js"), {
        "./keep_core.js": core27,
        "./keep_folder_browser.js": browser27,
        "./keep_links.js": linksMod,
        "./keep_file_stage.js": fileStageMod,
        "./keep_i18n.js": i18nMod,
        "./keep_schema_version.js": schemaMod,
        "./keep_session_semantics.js": semanticsMod,
        "./keep_client.js": clientMod,
        "./keep_ui_sdk.js": uiSdkMod,
        "./keep_ui.js": uiProxy27,
      });
      qaModClasses[entry.name] = loaded.default;
    }

    const mountQaMod = async (modName, propsObj = {}) => {
      const prevLen = createdTransports.length;
      host.props = { overlay: `qa-${modName}`, ...propsObj };
      const cx = makeCx();
      const Cls = qaModClasses[modName];
      const view = new Cls();
      view.init?.(host.props, cx);
      mountedQaViews.push({ view, cx, modName });
      await new Promise((r) => setTimeout(r, 15));
      const tr = createdTransports.slice(prevLen).at(-1)?.transport || null;
      assert.ok(tr, `27b (${modName}): InMemoryQaTransport connected`);
      return { view, cx, transport: tr };
    };

    const assertSnap = async (tr, expectedMod, minNodes = 0) => {
      const snap = await tr.snapshot();
      assert.equal(snap.mod, expectedMod, `27b: snapshot.mod === ${expectedMod}`);
      assert.ok(snap.nodes.length >= minNodes, `27b (${expectedMod}): nodes=${snap.nodes.length} >= ${minNodes}`);
      return snap;
    };

    // 1. keep-side-head
    resetLayout({ sideHidden: false, panelHidden: false, panelTab: "diff", bannerHidden: false });
    {
      const { view, cx, transport } = await mountQaMod("keep-side-head");
      view.render(cx);
      await assertSnap(transport, "keep-side-head", 1);
      const res = await transport.act({ id: "side-toggle-btn", action: "click" });
      assert.equal(res.ok, true, "27b (keep-side-head): toggle sidebar click");
    }

    // 2. keep-panel-head
    {
      const { view, cx, transport } = await mountQaMod("keep-panel-head");
      view.render(cx);
      await assertSnap(transport, "keep-panel-head", 3);
      const res = await transport.act({ id: "ph-tab-files", action: "click" });
      assert.equal(res.ok, true, "27b (keep-panel-head): switch to files tab");
    }

    // 3. keep-pane + confirmRequired/revealHover on ph-x-p1
    {
      const { view, cx, transport } = await mountQaMod("keep-pane", { pane: "p1" });
      view.render(cx);
      const snap = await assertSnap(transport, "keep-pane", 2);
      const closeBtn = snap.nodes.find((n) => n.id === "ph-x-p1");
      assert.ok(closeBtn?.confirmRequired, "27b (keep-pane): ph-x-p1 has confirmRequired");
      assert.ok(closeBtn?.requiresHover, "27b (keep-pane): ph-x-p1 inherits requiresHover");
      const rNoHover = await transport.act({ id: "ph-x-p1", action: "click" });
      assert.equal(rNoHover.ok, false);
      assert.equal(rNoHover.error?.code, "NOT_VISIBLE_UNTIL_HOVERED", "27b (keep-pane): requires hover first");
      const rNoConfirm = await transport.act({ id: "ph-x-p1", action: "click", revealHover: true });
      assert.equal(rNoConfirm.ok, false);
      assert.equal(
        rNoConfirm.error?.code,
        "CONFIRM_REQUIRED",
        "27b (keep-pane): revealHover unlocks hover, still requires confirm"
      );
      const rAllowed = await transport.act({
        id: "ph-x-p1",
        action: "click",
        revealHover: true,
        allowConfirm: true,
      });
      assert.equal(rAllowed.ok, true, "27b (keep-pane): revealHover + allowConfirm executes");
    }

    // 4. keep-banner
    {
      core27.mutateState((d) => {
        if (d.sessions?.tb1) {
          d.sessions.tb1.wake = { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() };
        }
      });
      const { view, cx, transport } = await mountQaMod("keep-banner");
      view.render(cx);
      const snap = await assertSnap(transport, "keep-banner", 1);
      const wakeAct = snap.nodes.find((n) => n.actions.includes("click"));
      if (wakeAct) {
        const res = await transport.act({ id: wakeAct.id, action: "click" });
        assert.equal(res.ok, true, "27b (keep-banner): primary banner action");
      }
      core27.mutateState((d) => {
        if (d.sessions?.tb1) d.sessions.tb1.wake = null;
      });
    }

    // 5. keep-toast
    {
      const { view, cx, transport } = await mountQaMod("keep-toast", {
        overlay: "qa-toast-1",
        toast: { id: "qa-t1", title: "Ready", agent: "claude", status: "done" },
      });
      view.render(cx);
      await assertSnap(transport, "keep-toast", 1);
      const res = await transport.act({ id: "keep-toast", action: "click" });
      assert.equal(res.ok, true, "27b (keep-toast): click toast");
    }

    // 6. keep-dormant
    {
      host.focused = { space: "sp1", tab: "tb3", pane: "p3" };
      const { view, cx, transport } = await mountQaMod("keep-dormant");
      view.render(cx);
      const snap = await assertSnap(transport, "keep-dormant", 1);
      assert.ok(snap.nodes.some((n) => n.id === "dormant-resume-primary" || n.id === "dormant-resume-keep"));
      host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
    }

    // 7. keep-details (disclosure semantic collapse/expand + component metadata)
    {
      resetLayout({ sideHidden: false, panelHidden: false, panelTab: "details", bannerHidden: false });
      const { view, cx, transport } = await mountQaMod("keep-details");
      view.render(cx);
      const snap = await assertSnap(transport, "keep-details", 2);
      const hdrNode = snap.nodes.find((n) => n.id === "dt-hdr-state");
      assert.equal(hdrNode?.component, "disclosure", "27b (keep-details): dt-hdr-state uses disclosure primitive");
      const res = await transport.act({ id: "dt-hdr-state", action: "collapse" });
      assert.equal(res.ok, true, "27b (keep-details): collapse state section via semantic action");
      assert.equal(view.collapsed.state, true);
      view.render(cx);
      const expRes = await transport.act({ id: "dt-hdr-state", action: "expand" });
      assert.equal(expRes.ok, true, "27b (keep-details): expand state section via semantic action");
      assert.equal(view.collapsed.state, false);
    }

    // 8. keep-subtabs & 15. keep-file-viewer (dual right/bottom slot instances + reorder strip)
    {
      core27.openFileInStage("tb1", {
        path: "/tmp/alpha/README.md",
        name: "README.md",
        machine: null,
        preview: false,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      core27.openFileInStage("tb1", {
        path: "/tmp/alpha/index.ts",
        name: "index.ts",
        machine: null,
        preview: false,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      const subM = await mountQaMod("keep-subtabs");
      subM.view.render(subM.cx);
      const subSnap = await assertSnap(subM.transport, "keep-subtabs", 1);
      assert.ok(
        subSnap.nodes.some((n) => n.id === "subtabs-scroll" && n.component === "reorder-strip"),
        "27b (keep-subtabs): subtabs-scroll backed by reorder primitive"
      );
      const subRes = await subM.transport.act({ id: "subtab-main", action: "click" });
      assert.equal(subRes.ok, true, "27b (keep-subtabs): click subtab-main");

      const fvRight = await mountQaMod("keep-file-viewer", { slot: "right" });
      const fvBottom = await mountQaMod("keep-file-viewer", { slot: "bottom" });
      host.props = { slot: "right" };
      fvRight.view.render(fvRight.cx);
      host.props = { slot: "bottom" };
      fvBottom.view.render(fvBottom.cx);
      const snapR = await assertSnap(fvRight.transport, "keep-file-viewer", 3);
      const snapB = await assertSnap(fvBottom.transport, "keep-file-viewer", 0);
      assert.equal(snapR.instanceId, "keep-file-viewer:right", "27b: right file viewer instanceId");
      assert.equal(snapB.instanceId, "keep-file-viewer:bottom", "27b: bottom file viewer instanceId");
      assert.equal(snapR.visible, true);
      assert.equal(snapB.visible, false, "27b: inactive bottom slot reports visible=false");
      assert.ok(
        snapR.nodes.some((n) => n.id === "fv-tabs-strip-right" && n.component === "reorder-strip"),
        "27b (keep-file-viewer): fv-tabs-strip-right backed by reorder primitive"
      );
      host.props = { slot: "right" };
      const reordRes = await fvRight.transport.act({
        id: "fv-tabs-strip-right",
        action: "reorder",
        fromKey: core27.fileTabKey("/tmp/alpha/README.md", null),
        toKey: core27.fileTabKey("/tmp/alpha/index.ts", null),
        after: true,
      });
      assert.equal(reordRes.ok, true, "27b (keep-file-viewer): reorder file tabs semantically");
      fvRight.view.render(fvRight.cx);
      const modeRes = await fvRight.transport.act({ id: "fv-mode-full-right", action: "click" });
      assert.equal(modeRes.ok, true, "27b (keep-file-viewer): switch to full view");
      assert.equal(core27.getThreadFileStage("tb1").mode, "file_full");
      core27.closeAllFileTabs("tb1");
    }

    // 9. keep-header
    {
      const { view, cx, transport } = await mountQaMod("keep-header");
      view.render(cx);
      await assertSnap(transport, "keep-header", 2);
      const res = await transport.act({ id: "hdr-pin", action: "click" });
      assert.equal(res.ok, true, "27b (keep-header): toggle pin");
    }

    // 10. keep-sidebar + revealHover check
    {
      const { view, cx, transport } = await mountQaMod("keep-sidebar");
      view.render(cx);
      await assertSnap(transport, "keep-sidebar", 3);
      const typeRes = await transport.act({ id: "sb-search-wrap", action: "type", text: "Active" });
      assert.equal(typeRes.ok, true, "27b (keep-sidebar): type in search");
      assert.equal(view.search.value(), "Active");
      await transport.act({ id: "sb-search-wrap", action: "clear" });
      assert.equal(view.search.value(), "");
    }

    // 11. keep-project-home
    {
      core27.openProjectHome("local::/tmp/alpha");
      const { view, cx, transport } = await mountQaMod("keep-project-home");
      view.render(cx);
      const snap = await assertSnap(transport, "keep-project-home", 3);
      const inpRes = await transport.act({ id: "ph-active-input", action: "type", text: "feat-branch" });
      assert.equal(inpRes.ok, true, "27b (keep-project-home): type into ph-active-input");
      assert.ok(snap.nodes.some((n) => n.id === "ph-cta-start"));
      core27.closeProjectHome();
    }

    // 12. keep-diff
    {
      resetLayout({ sideHidden: false, panelHidden: false, panelTab: "diff", bannerHidden: false });
      const { view, cx, transport } = await mountQaMod("keep-diff");
      const loc = view.activeLoc();
      view.cwd = loc.cwd;
      view.machine = loc.on ?? null;
      view.statusLines = ["M  src/keep_ui.ts"];
      view.lines = [{ kind: "+", text: "+added line" }];
      view.loadedLocKey = view.diffLocKey(loc.cwd, loc.on);
      view.render(cx);
      const snap = await assertSnap(transport, "keep-diff", 2);
      assert.ok(
        snap.nodes.some((n) => n.id === "keep-diff-patch"),
        "27b (keep-diff): virtual diff list present"
      );
      const colRes = await transport.act({ id: "diff-hdr-files", action: "click" });
      assert.equal(colRes.ok, true, "27b (keep-diff): toggle changed files header");
      assert.equal(view.collapsed.files, true);
    }

    // 13. keep-files (async spawn controls: files-up, files-refresh, and directory navigation)
    {
      resetLayout({ sideHidden: false, panelHidden: false, panelTab: "files", bannerHidden: false });
      const origRpcFiles = host.rpcHandler;
      const origWsFiles = host.wsMockActive;
      const fileRpcCalls = [];
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "fs.files") {
          fileRpcCalls.push(params.path);
          if (params.path === "/tmp") {
            return { cwd: "/tmp", entries: ["alpha/"], total: 1, hasMore: false, partial: false, error: null };
          }
          return {
            cwd: params.path,
            entries: ["README.md", "src/"],
            total: 2,
            hasMore: false,
            partial: false,
            error: null,
          };
        }
        return origRpcFiles ? origRpcFiles(method, params) : {};
      };
      try {
        const { view, cx, transport } = await mountQaMod("keep-files");
        const loc = view.activeLoc();
        view.wasVisible = true;
        view.cwd = loc.cwd;
        view.machine = loc.on ?? null;
        view.rootKey = loc.cwd ? `${loc.on || "local"}::${loc.cwd}` : "";
        view.entries = ["README.md", "src/"];
        view.render(cx);
        const snap = await assertSnap(transport, "keep-files", 1);
        assert.ok(
          snap.nodes.some((n) => n.id === "keep-files-list"),
          "27b (keep-files): virtual list present"
        );
        const selRes = await transport.act({ id: "keep-files-list", action: "select", value: "README.md" });
        assert.equal(selRes.ok, true, "27b (keep-files): select entry");
        const upRes = await transport.act({ id: "files-up", action: "click" });
        assert.equal(upRes.ok, true, "27b (keep-files): files-up click with spawn");
        await flushAsync();
        assert.equal(view.cwd, "/tmp", "27b (keep-files): files-up navigates to parent dir");
        view.render(cx);
        const dirRes = await transport.act({ id: "keep-files-list", action: "select", value: "alpha/" });
        assert.equal(dirRes.ok, true, "27b (keep-files): select directory with spawn");
        await flushAsync();
        assert.equal(view.cwd, "/tmp/alpha", "27b (keep-files): directory click navigates via spawn");
        view.render(cx);
        const callsBeforeRefresh = fileRpcCalls.length;
        const refRes = await transport.act({ id: "files-refresh", action: "click" });
        assert.equal(refRes.ok, true, "27b (keep-files): files-refresh click with spawn");
        await flushAsync();
        assert.ok(fileRpcCalls.length > callsBeforeRefresh, "27b (keep-files): files-refresh triggers RPC");
      } finally {
        host.rpcHandler = origRpcFiles;
        host.wsMockActive = origWsFiles;
        core27.closeAllFileTabs("tb1");
      }
    }

    // 14. keep-file-picker
    {
      core27.openFileInStage("tb1", {
        path: "/tmp/alpha/a.ts",
        name: "a.ts",
        machine: null,
        preview: true,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      core27.openFileInStage("tb1", {
        path: "/tmp/alpha/b.ts",
        name: "b.ts",
        machine: null,
        preview: false,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      const { view, cx, transport } = await mountQaMod("keep-file-picker", { tabId: "tb1", mode: "stage" });
      view.render(cx);
      await assertSnap(transport, "keep-file-picker", 2);
      const res = await transport.act({ id: "fp-close-all", action: "click" });
      assert.equal(res.ok, true, "27b (keep-file-picker): close all file tabs");
    }

    // 15. keep-handoff
    {
      const { view, cx, transport } = await mountQaMod("keep-handoff", { tabId: "tb1" });
      view.render(cx);
      const snap = await assertSnap(transport, "keep-handoff", 1);
      if (snap.nodes.some((n) => n.id === "ho-opt-toggle")) {
        const optRes = await transport.act({ id: "ho-opt-toggle", action: "click" });
        assert.equal(optRes.ok, true, "27b (keep-handoff): toggle options disclosure");
        assert.equal(view.showOptions, true);
      } else {
        const machRes = await transport.act({ id: "ho-open-machines", action: "click" });
        assert.equal(machRes.ok, true, "27b (keep-handoff): click ho-open-machines in empty peer state");
      }
    }

    // 16. keep-confirm (modal:true + confirmRequired on destructive)
    {
      const { view, cx, transport } = await mountQaMod("keep-confirm", {
        overlay: "qa-confirm-1",
        destructive: true,
        title: "Delete thread?",
        action: { type: "archive", tabId: "tb4" },
      });
      view.render(cx);
      const snap = await assertSnap(transport, "keep-confirm", 3);
      assert.equal(snap.modal, true, "27b (keep-confirm): modal=true");
      const blocked = await transport.act({ id: "confirm-ok", action: "click" });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error?.code, "CONFIRM_REQUIRED", "27b (keep-confirm): destructive requires allowConfirm");
      const allowed = await transport.act({ id: "confirm-ok", action: "click", allowConfirm: true });
      assert.equal(allowed.ok, true, "27b (keep-confirm): allowConfirm=true proceeds");
    }

    // 17. keep-snooze
    {
      const { view, cx, transport } = await mountQaMod("keep-snooze", { tabId: "tb1" });
      view.render(cx);
      await assertSnap(transport, "keep-snooze", 2);
      const res = await transport.act({ id: "snz-custom-bar", action: "type", text: "20m", replace: true });
      assert.equal(res.ok, true, "27b (keep-snooze): type custom snooze");
      assert.equal(view.input.value(), "20m");
    }

    // 18. keep-project-filter
    {
      const { view, cx, transport } = await mountQaMod("keep-project-filter");
      view.render(cx);
      await assertSnap(transport, "keep-project-filter", 2);
      const res = await transport.act({ id: "pf-all", action: "click" });
      assert.equal(res.ok, true, "27b (keep-project-filter): select all projects");
    }

    // 19. keep-prs
    {
      const { view, cx, transport } = await mountQaMod("keep-prs");
      view.render(cx);
      await assertSnap(transport, "keep-prs", 4);
      const res = await transport.act({ id: "prs-flt-MERGED", action: "click" });
      assert.equal(res.ok, true, "27b (keep-prs): switch filter to MERGED");
      assert.equal(view.filter, "MERGED");
    }

    // 20. keep-context-menu
    {
      const { view, cx, transport } = await mountQaMod("keep-context-menu", { tabId: "tb1", mode: "thread" });
      view.render(cx);
      const snap = await assertSnap(transport, "keep-context-menu", 3);
      const delRow = snap.nodes.find((n) => n.id.startsWith("cm-delete-"));
      assert.ok(delRow?.confirmRequired, "27b (keep-context-menu): delete item marks confirmRequired");
      const resDel = await transport.act({ id: delRow.id, action: "click" });
      assert.equal(resDel.error?.code, "CONFIRM_REQUIRED");
      const nonDanger = snap.nodes.find((n) => n.id.startsWith("cm-grid-pin") || n.id.startsWith("cm-pin-"));
      if (nonDanger) {
        const resPin = await transport.act({ id: nonDanger.id, action: "click" });
        assert.equal(resPin.ok, true, "27b (keep-context-menu): click pin item");
      }
    }

    // 21. keep-new-project
    {
      const { view, cx, transport } = await mountQaMod("keep-new-project");
      view.render(cx);
      await assertSnap(transport, "keep-new-project", 3);
      const beforeOpenTab = view.openTabNow;
      const togRes = await transport.act({ id: "np-open-tab", action: "click" });
      assert.equal(togRes.ok, true, "27b (keep-new-project): toggle np-open-tab");
      assert.equal(view.openTabNow, !beforeOpenTab);
    }

    // 22. keep-new-thread
    {
      const { view, cx, transport } = await mountQaMod("keep-new-thread");
      view.render(cx);
      await assertSnap(transport, "keep-new-thread", 3);
      const agRes = await transport.act({ id: "nt-agent-toggle", action: "click" });
      assert.equal(agRes.ok, true, "27b (keep-new-thread): toggle agent popover");
      assert.equal(view.showAgents, true);
    }

    // 23. keep-settings (tabs + confirmRequired + keep-required fallback safety)
    {
      const { view, cx, transport } = await mountQaMod("keep-settings", { tab: "display" });
      view.render(cx);
      await assertSnap(transport, "keep-settings", 4);
      const navRes = await transport.act({ id: "set-nav-storage", action: "click" });
      assert.equal(navRes.ok, true, "27b (keep-settings): switch to storage tab");
      assert.equal(view._tab, "storage");
      view.render(cx);
      const snapStorage = await transport.snapshot();
      if (snapStorage.nodes.some((n) => n.id === "set-delete-now")) {
        const delBlocked = await transport.act({ id: "set-delete-now", action: "click" });
        assert.equal(delBlocked.ok, false);
        assert.equal(delBlocked.error?.code, "CONFIRM_REQUIRED");
      }

      // Inactive keep layout fallback safely closes without leaking
      const savedLayoutRoot = host.layout.root;
      host.layout.root = { type: "pane", children: [] };
      const reqFallback = await mountQaMod("keep-settings", { overlay: "qa-settings-req" });
      reqFallback.view.render(reqFallback.cx);
      const reqSnap = await assertSnap(reqFallback.transport, "keep-settings", 1);
      assert.ok(reqSnap.nodes.some((n) => n.id.includes("settings-keep-required")));
      host.layout.root = savedLayoutRoot;
    }

    // Verify all 24 mods were covered via InMemoryQaTransport
    const coveredMods = new Set(mountedQaViews.map((m) => m.modName));
    assert.equal(coveredMods.size, 24, `27b: covered ${coveredMods.size}/24 mods`);

    // Large scale perf + FFI budget check: 30 projects x 4 threads = 120 threads
    host.spaces = Array.from({ length: 30 }, (_, pi) => ({
      id: `perf30-sp-${pi}`,
      name: `proj-${pi}`,
      folder: `/tmp/perf30-${pi}`,
      machine: null,
      active: pi === 0,
      tabs: Array.from({ length: 4 }, (_, ti) => ({
        id: `perf30-tb-${pi}-${ti}`,
        index: ti + 1,
        name: `Thread ${pi}-${ti}`,
        named: true,
        active: pi === 0 && ti === 0,
        settled: false,
      })),
    }));
    host.panes = host.spaces.flatMap((sp, pi) =>
      sp.tabs.map((tb, ti) => ({
        pane: `perf30-p-${pi}-${ti}`,
        tab: tb.id,
        terminal: `perf30-term-${pi}-${ti}`,
        status: ti === 1 ? "working" : "idle",
        cwd: sp.folder,
        program: "claude",
      }))
    );
    host.focused = { space: "perf30-sp-0", tab: "perf30-tb-0-0", pane: "perf30-p-0-0" };

    // With bridge OFF: sidebar preserves strict warm FFI budget & zero collector
    host.shared.delete("keep.ui_bridge.enabled");
    const sbOffM = mountView("keep-sidebar");
    sbOffM.view.render(sbOffM.cx);
    let getCallsOff = 0;
    let setCallsOff = 0;
    const origGet27 = host.shared.get.bind(host.shared);
    const origSet27 = host.shared.set.bind(host.shared);
    host.shared.get = (k) => {
      getCallsOff++;
      return origGet27(k);
    };
    host.shared.set = (k, v) => {
      setCallsOff++;
      return origSet27(k, v);
    };
    try {
      sbOffM.view.render(sbOffM.cx);
    } finally {
      host.shared.get = origGet27;
      host.shared.set = origSet27;
    }
    sbOffM.view.close();
    assert.ok(getCallsOff < 30, `27b (120-thread OFF): sharedGet=${getCallsOff} < 30`);
    assert.equal(setCallsOff, 0, "27b (120-thread OFF): sharedSet === 0");

    // With bridge ON: 120-thread snapshot & query complete quickly and stay bounded
    host.shared.set("keep.ui_bridge.enabled", true);
    const sbOnM = await mountQaMod("keep-sidebar");
    const t0 = performance.now();
    sbOnM.view.render(sbOnM.cx);
    const largeSnap = await sbOnM.transport.snapshot();
    const rowMatches = await sbOnM.transport.query({ role: "row" });
    const elapsedMs = performance.now() - t0;
    assert.equal(largeSnap.mod, "keep-sidebar");
    assert.ok(rowMatches.matches.length >= 20, `27b (120-thread ON): rows=${rowMatches.matches.length}`);
    assert.ok(elapsedMs < 1500, `27b (120-thread ON): snapshot+query took ${elapsedMs.toFixed(1)}ms < 1500ms`);

    console.log(
      `PASS (27b): 23-mod QA bridge matrix, dual-instance viewer, confirmRequired/revealHover, 120-thread perf (${elapsedMs.toFixed(1)}ms)`
    );
  } finally {
    for (const item of mountedQaViews) {
      try {
        item.view?.close?.();
      } catch {}
    }
    host.checking = savedChecking27;
    if (savedBridge27 === undefined) host.shared.delete("keep.ui_bridge.enabled");
    else host.shared.set("keep.ui_bridge.enabled", savedBridge27);
    seedWorkspace();
  }
}

// --- (27) 4-Surface UI/UX Contract Verification for Session SSOT v3 ---
{
  seedWorkspace();
  const savedWs27 = host.wsMockActive;
  const savedRpc27 = host.rpcHandler;
  const savedLayout27 = host.layout;
  const views27 = [];
  try {
    core.updateSettings({ uxGroupAttention: true });
    resetLayout({ sideHidden: false, panelHidden: false, panelTab: "details", bannerHidden: false });
    host.focused = { space: "sp1", tab: "tb1", pane: "p1" };

    // 1. Seed tb1 as active + unloaded with TimerExpired wake + transcriptId/transcriptFile
    const wokeAt = Date.now() - 10_000;
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        id: "tb1",
        spaceId: "sp1",
        title: "Woken Dormant",
        shelf: "active",
        residency: "unloaded",
        ownActivity: "idle",
        effectiveActivity: "idle",
        snoozedUntil: null,
        wake: { seq: 3, origin: { kind: "timer_expired" }, wokeAtMs: wokeAt },
        transcriptId: "tx-v3-abc",
        transcriptFile: "/tmp/alpha/.transcripts/tx-v3-abc.jsonl",
        snapshot: {
          agent: "claude",
          title: "Woken Dormant",
          cwd: "/tmp/alpha",
          transcriptId: "tx-v3-abc",
          transcriptFile: "/tmp/alpha/.transcripts/tx-v3-abc.jsonl",
          previewLines: ["waiting on you"],
        },
      });
    });

    // 27a) keep-header: #hdr-status-pill stays process/agent-status-only (ignores wake) & preserves #hdr-primary-act + #hdr-snooze
    const hd27 = mountView("keep-header");
    views27.push(hd27.view);
    const hdTreeDormantWoke = hd27.view.render(hd27.cx);
    const dormantPillTxt = collectText(findById(hdTreeDormantWoke, "hdr-status-pill")?.node).join(" ");
    assert.equal(
      dormantPillTxt,
      core.t("badge.sleeping"),
      "27a: keep-header shows process Sleeping pill (never Woke) when unloaded+woke"
    );
    core.mutateState((d) => {
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, { residency: "live" });
    });
    assert.equal(
      findById(hd27.view.render(hd27.cx), "hdr-status-pill")?.node ?? null,
      null,
      "27a: keep-header omits #hdr-status-pill when live+idle+woke (process/agent-status-only)"
    );
    core.mutateState((d) => {
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, { ownActivity: "working", isWorkingEffective: true });
    });
    assert.equal(
      collectText(findById(hd27.view.render(hd27.cx), "hdr-status-pill")?.node).join(" "),
      core.t("badge.working"),
      "27a: keep-header shows Working pill (ignoring wake) while working"
    );
    core.mutateState((d) => {
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
        residency: "unloaded",
        ownActivity: "idle",
        isWorkingEffective: false,
      });
    });
    const hdIds = collectIds(hd27.view.render(hd27.cx));
    assert.ok(hdIds.includes("hdr-primary-act"), "27a: #hdr-primary-act remains intact");
    assert.ok(hdIds.includes("hdr-snooze"), "27a: #hdr-snooze remains intact");

    // 27b) keep-dormant: c.chrome strip bg, bell icon (c.blocked), statusWoke/stripWoke, [Resume Session], NO Dismiss/Resume here, transcriptId/transcriptFile
    const dm27 = mountView("keep-dormant", { tabId: "tb1" });
    views27.push(dm27.view);
    const dmTree = dm27.view.render(dm27.cx);
    const dmIds = collectIds(dmTree);
    const dmTxt = collectText(dmTree).join(" ");
    const dmStrip = findById(dmTree, "dormant-status-strip")?.node;
    assert.equal(dmStrip?._meta?.props?.bg, core.C().chrome, "27b: keep-dormant strip keeps c.chrome bg");
    let foundBlockedBell = false;
    walkTree(dmStrip, (n) => {
      if (n._meta?.tag === "svg" && String(n._meta?.props?.src || "").includes("bell")) {
        if (n._meta?.props?.text_color === core.C().blocked) foundBlockedBell = true;
      }
    });
    assert.ok(foundBlockedBell, "27b: keep-dormant strip renders bell icon with c.blocked");
    assert.ok(dmTxt.includes(core.t("dormant.statusWoke")), "27b: keep-dormant renders dormant.statusWoke");
    assert.ok(dmTxt.includes(core.t("dormant.stripWoke")), "27b: keep-dormant renders dormant.stripWoke");
    const dmPrimaryTxt = collectText(findById(dmTree, "dormant-resume-primary")?.node).join(" ");
    assert.ok(
      dmPrimaryTxt.includes(core.t("dormant.resumeSession")),
      "27b: keep-dormant primary button shows Resume Session"
    );
    assert.ok(!dmIds.includes("dormant-resume-keep"), "27b: keep-dormant omits Resume here when woke");
    assert.ok(
      !dmTxt.includes(core.t("ctx.dismissWoke")) && !dmIds.some((id) => id.includes("dismiss")),
      "27b: keep-dormant omits Dismiss button"
    );
    assert.ok(
      dmIds.includes("dormant-copy-sid") && dmTxt.includes("tx-v3-ab…"),
      "27b: keep-dormant displays transcriptId copy button & truncated transcriptId"
    );
    clickElement(dmTree, "dormant-copy-sid");
    assert.equal(host.clipboard.at(-1), "tx-v3-abc", "27b: clicking dormant-copy-sid copies full transcriptId");

    // 27c) keep-details: read-only details.woke / details.wokeTimerExpired KV row (c.blocked, 0 buttons) & transcriptId
    const dt27 = mountView("keep-details");
    views27.push(dt27.view);
    const dtTree = dt27.view.render(dt27.cx);
    const dtTxt = collectText(dtTree).join(" ");
    assert.ok(
      dtTxt.includes(core.t("details.woke")) && dtTxt.includes(core.t("details.wokeTimerExpired")),
      "27c: keep-details renders read-only woke / wokeTimerExpired KV row"
    );
    assert.ok(dtTxt.includes("tx-v3-abc"), "27c: keep-details displays transcriptId");
    let foundBlockedWokeVal = false;
    walkTree(dtTree, (n) => {
      const txt = collectText(n).join(" ");
      if (txt === core.t("details.wokeTimerExpired") && n._meta?.props?.text_color === core.C().blocked) {
        foundBlockedWokeVal = true;
      }
    });
    assert.ok(foundBlockedWokeVal, "27c: keep-details styles details.wokeTimerExpired with c.blocked");
    const dtAllIds = collectIds(dtTree);
    assert.ok(!dtAllIds.some((id) => id.includes("woke")), "27c: keep-details woke row adds zero inline buttons");

    // 27d) keep-context-menu: 2x2 TRIAGE_IDS untouched; dismiss-woke first in utilityItems when wake!=null; dispatches session.dismiss_woke
    const dismissRpcs = [];
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      dismissRpcs.push({ method, params });
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: {
            "local-1": { head_seq: 1, projects: {}, sessions: core.getState().sessions, settings: core.getSettings() },
          },
          peers: [],
        };
      }
      if (method === "session.dismiss_woke") {
        return { ok: true, session: patchSessionView(core.getState().sessions.tb1, { wake: null }) };
      }
      return { ok: true };
    };
    const cm27Woke = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-woke-27" });
    views27.push(cm27Woke.view);
    const cmWokeTree = cm27Woke.view.render(cm27Woke.cx);
    const cmWokeIds = collectIds(cmWokeTree);
    for (const tid of ["cm-grid-pin", "cm-grid-snooze", "cm-grid-settle", "cm-grid-mem"]) {
      assert.ok(cmWokeIds.includes(tid), `27d: triage button ${tid} preserved`);
    }
    const dismissIdx = cmWokeIds.findIndex((id) => id.startsWith("cm-dismiss-woke-"));
    const unreadIdx = cmWokeIds.findIndex((id) => id.startsWith("cm-unread-"));
    assert.ok(dismissIdx >= 0, "27d: context menu renders cm-dismiss-woke-* when wake!=null");
    assert.ok(unreadIdx > dismissIdx, "27d: dismiss-woke sits at top of utilityItems before unread");
    clickElement(cmWokeTree, cmWokeIds[dismissIdx]);
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      dismissRpcs.some((r) => r.method === "session.dismiss_woke" && r.params?.tab_id === "tb1") ||
        core.getState().sessions.tb1?.wake == null,
      "27d: clicking cm-dismiss-woke-* clears wake / dispatches dismissWoke"
    );

    // Clear wake and confirm context menu hides cm-dismiss-woke-* and details hides details.woke
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({ ...d.sessions.tb1, wake: null, primaryAttention: null });
    });
    const cm27Quiet = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-quiet-27" });
    views27.push(cm27Quiet.view);
    assert.ok(
      !collectIds(cm27Quiet.view.render(cm27Quiet.cx)).some((id) => id.startsWith("cm-dismiss-woke-")),
      "27d: context menu hides cm-dismiss-woke-* when wake == null"
    );
    assert.ok(
      !collectText(dt27.view.render(dt27.cx)).join(" ").includes(core.t("details.wokeTimerExpired")),
      "27c: keep-details hides details.woke row when wake == null"
    );

    // Regression checks for Escalated wake (not timer_expired), banner SessionView activity, and slimRow indigo dot
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        shelf: "active",
        residency: "unloaded",
        wake: { seq: 8, origin: { kind: "escalated" }, wokeAtMs: 5000 },
        primaryAttention: { kind: "pending_approval", source: "child", urgencyRank: 6, sinceMs: 5000 },
        snapshot: { tabId: "tb1", agent: "codex", transcriptId: "sid-esc", cwd: "/tmp/p1", previewLines: [] },
      });
    });
    const dm27Esc = mountView("keep-dormant", { tabId: "tb1", spaceId: "sp1" });
    views27.push(dm27Esc.view);
    const dm27EscText = collectText(dm27Esc.view.render(dm27Esc.cx)).join(" ");
    assert.ok(
      !dm27EscText.includes(core.t("dormant.statusWoke")),
      "27b: escalated wake never shows dormant.statusWoke"
    );
    const cm27Esc = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-esc-27" });
    views27.push(cm27Esc.view);
    assert.ok(
      !collectIds(cm27Esc.view.render(cm27Esc.cx)).some((id) => id.startsWith("cm-dismiss-woke-")),
      "27d: context menu hides cm-dismiss-woke-* for escalated wake"
    );
    assert.ok(
      !collectText(dt27.view.render(dt27.cx)).join(" ").includes(core.t("details.wokeTimerExpired")),
      "27c: keep-details hides details.wokeTimerExpired for escalated wake"
    );

    // keep-banner reads sess.effectiveActivity directly (not masked by idle host pane)
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        shelf: "settled",
        residency: "live",
        settledAt: Date.now() - 1000,
        ownActivity: "idle",
        effectiveActivity: "pending_approval",
        wake: null,
        primaryAttention: { kind: "pending_approval", source: "child", urgencyRank: 6, sinceMs: Date.now() },
      });
    });
    const bn27Settled = mountView("keep-banner");
    views27.push(bn27Settled.view);
    const bn27Text = collectText(bn27Settled.view.render(bn27Settled.cx)).join(" ");
    assert.ok(
      bn27Text.includes(core.t("banner.settledSuffixApproval")),
      `27e: keep-banner uses SessionView effectiveActivity instead of idle pane mask (got: ${bn27Text})`
    );

    // keep-sidebar slimRow (mode="folder") renders c.indigo dot on effectiveActivity="awaiting_input"
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        shelf: "active",
        residency: "live",
        ownActivity: "awaiting_input",
        effectiveActivity: "awaiting_input",
        primaryAttention: { kind: "awaiting_input", source: "self", urgencyRank: 5, sinceMs: Date.now() },
      });
    });
    const sb27Slim = mountView("keep-sidebar");
    views27.push(sb27Slim.view);
    const slimResolved = core.resolveSessionView(
      { id: "tb1", space: "sp1", active: true },
      { id: "sp1", folder: "/tmp/p1", name: "p1" },
      core.getState().sessions.tb1,
      core.getSettings(),
      core.getState(),
      [],
      new Map(),
      new Map()
    );
    const slimDots = [];
    (function walk(node) {
      if (!node || typeof node !== "object") return;
      const meta = node._meta || node;
      if (meta?.props?.bg === core.C().indigo) slimDots.push(node);
      if (Array.isArray(meta?.children)) meta.children.forEach(walk);
    })(sb27Slim.view.slimRow(core.C(), slimResolved, core.getSettings(), "tb1", "folder", Date.now(), false));
    assert.ok(slimDots.length > 0, "27f: slimRow awaiting_input dot uses c.indigo");

    console.log(
      "PASS (27): 4-Surface Session SSOT UI/UX contract (keep-header, keep-dormant, keep-details, keep-context-menu)"
    );
  } finally {
    for (const v of views27) v?.close?.();
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = savedWs27;
    host.rpcHandler = savedRpc27;
    host.layout = savedLayout27;
    core.updateSettings({ uxGroupAttention: false });
  }
}

// --- (28) Option A Await-Children UI Placement & Dispatch Contract ---
{
  seedWorkspace();
  const savedWs28 = host.wsMockActive;
  const savedRpc28 = host.rpcHandler;
  const savedLayout28 = host.layout;
  const views28 = [];
  try {
    const awaitRpcs = [];
    core.updateSettings({ uxGroupAttention: true });
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    resetLayout({ sideHidden: false, panelHidden: true, panelTab: "details", bannerHidden: true });
    host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      awaitRpcs.push({ method, params });
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: {
            "local-1": {
              head_seq: 1,
              projects: {},
              sessions: core.getState().sessions,
              settings: core.getSettings(),
              settings_overrides: {},
            },
          },
          peers: [],
        };
      }
      if (method === "session.await_children") {
        const cur = core.getState().sessions.tb1;
        return {
          ok: true,
          session: patchSessionView(cur, {
            awaitingChildrenSince: params?.awaiting ? Date.now() : null,
            isWorkingEffective: Boolean(params?.awaiting),
            effectiveActivity: params?.awaiting ? "working" : "completed",
          }),
        };
      }
      return { ok: true };
    };

    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        id: "tb1",
        spaceId: "sp1",
        title: "Await Parent",
        shelf: "active",
        residency: "live",
        ownActivity: "completed",
        effectiveActivity: "completed",
        isWorkingEffective: false,
        awaitingChildrenSince: null,
        children: {
          total: 1,
          working: 1,
          attention: 0,
          failed: 0,
          done: 0,
          idle: 0,
          highestStatus: "working",
          hasActive: true,
          hasCrossProject: false,
          items: [{ address: "t-sub-1", label: "build-worker", agent: "codex", status: "working" }],
        },
      });
    });

    // 28a) keep-header places hdr-await-children outside left of hdr-state-track and preserves Settle/Pin/Snooze inside track
    const hd28 = mountView("keep-header");
    views28.push(hd28.view);
    await flushAsync();
    core.updateSettings({ uxGroupAttention: true });
    const hdTreeBefore = hd28.view.render(hd28.cx);
    const hdIdsBefore = collectIds(hdTreeBefore);
    const awaitBtnIdx = hdIdsBefore.indexOf("hdr-await-children");
    const trackIdx = hdIdsBefore.indexOf("hdr-state-track");
    const trackNode = findById(hdTreeBefore, "hdr-state-track")?.node;
    const trackChildIds = collectIds(trackNode);
    assert.ok(awaitBtnIdx >= 0, "28a: hdr-await-children renders when done parent has working child");
    assert.ok(trackIdx > awaitBtnIdx, "28a: hdr-await-children sits outside left of hdr-state-track");
    assert.ok(!trackChildIds.includes("hdr-await-children"), "28a: hdr-await-children is outside hdr-state-track");
    for (const tid of ["hdr-pin", "hdr-snooze", "hdr-primary-act"]) {
      assert.ok(trackChildIds.includes(tid), `28a: hdr-state-track preserves triage button ${tid}`);
    }

    // 28b) keep-sidebar hover cardRow places ra-await-tb1 left of ra-pin-tb1
    const sb28 = mountView("keep-sidebar");
    views28.push(sb28.view);
    const resolvedBefore = core.resolveSessionView(
      { id: "tb1", space: "sp1", active: true },
      { id: "sp1", folder: "/tmp/p1", name: "p1" },
      core.getState().sessions.tb1,
      core.getSettings(),
      core.getState(),
      [],
      new Map(),
      new Map()
    );
    sb28.view.hoveredRow = "tb1";
    const cardIdsBefore = collectIds(
      sb28.view.cardRow(core.C(), resolvedBefore, core.getSettings(), "tb1", false, Date.now(), false)
    );
    const sbAwaitIdx = cardIdsBefore.indexOf("ra-await-tb1");
    const sbPinIdx = cardIdsBefore.indexOf("ra-pin-tb1");
    assert.ok(sbAwaitIdx >= 0 && sbPinIdx > sbAwaitIdx, "28b: hover ra-await-tb1 sits left of ra-pin-tb1");

    // Clicking hdr-await-children updates state to awaiting_children + Awaiting Sub pill
    clickElement(hdTreeBefore, "hdr-await-children");
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      awaitRpcs.some(
        (r) => r.method === "session.await_children" && r.params?.tab_id === "tb1" && r.params?.awaiting === true
      ),
      "28a: clicking hdr-await-children dispatches session.await_children(true)"
    );
    const hdTreeAfter = hd28.view.render(hd28.cx);
    assert.equal(
      collectText(findById(hdTreeAfter, "hdr-status-pill")?.node).join(" "),
      core.t("badge.awaitingSub"),
      "28a: awaiting state renders badge.awaitingSub pill in header"
    );

    // 28c) keep-context-menu keeps 2x2 TRIAGE_IDS untouched and includes cm-await-children-* in utilityItems
    const cm28 = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-await-28" });
    views28.push(cm28.view);
    const cmTree = cm28.view.render(cm28.cx);
    const cmIds = collectIds(cmTree);
    for (const tid of ["cm-grid-pin", "cm-grid-snooze", "cm-grid-settle", "cm-grid-mem"]) {
      assert.ok(cmIds.includes(tid), `28c: triage button ${tid} preserved`);
    }
    const cmAwaitIdx = cmIds.findIndex((id) => id.startsWith("cm-await-children-"));
    const cmUnreadIdx = cmIds.findIndex((id) => id.startsWith("cm-unread-"));
    assert.ok(cmAwaitIdx >= 0 && cmUnreadIdx > cmAwaitIdx, "28c: await-children sits at top of utilityItems");
    clickElement(cmTree, cmIds[cmAwaitIdx]);
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      awaitRpcs.some(
        (r) => r.method === "session.await_children" && r.params?.tab_id === "tb1" && r.params?.awaiting === false
      ),
      "28c: clicking cm-await-children-* while awaiting dispatches session.await_children(false)"
    );

    console.log("PASS (28): Option A Await-Children placement, badge, and dispatch contract");
  } finally {
    for (const v of views28) v?.close?.();
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = savedWs28;
    host.rpcHandler = savedRpc28;
    host.layout = savedLayout28;
    core.updateSettings({ uxGroupAttention: false });
  }
}

// =========================================================================
// (29) Cross-Machine Session Handoff UI/UX Contracts (frozen viewport, Option A banner, header chip, settings)
// =========================================================================
{
  const savedSpaces29 = host.spaces;
  const savedFocused29 = host.focused;
  const savedPanes29 = host.panes;
  const savedState29 = JSON.parse(JSON.stringify(core.getState()));
  const savedRpc29 = host.rpcHandler;
  const savedWs29 = host.wsMockActive;
  const savedPeers29 = host.shared.get("keep.daemonPeers");
  const views29 = [];
  const hoRpcCalls = [];

  try {
    host.spaces = [{ id: "sp1", folder: "/tmp/p1", name: "p1", tabs: [{ id: "tb1", name: "Work Tab", active: true }] }];
    host.focused = { tab: "tb1", space: "sp1", pane: "p1" };
    host.panes = [{ pane: "p1", tab: "tb1", terminal: "term-1" }];
    core.mutateState((d) => {
      d.machines = [{ name: "server-b", state: "connected", target: "qa@server-b" }];
    });
    host.shared.set("keep.daemonPeers", [
      { name: "server-b", core_id: "c-b", state: "connected", os: "linux", arch: "aarch64" },
    ]);
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      hoRpcCalls.push({ method, params });
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: { "local-1": { head_seq: 1, projects: {}, sessions: core.getState().sessions, settings: {} } },
          peers: [{ name: "server-b", core_id: "c-b", state: "connected", os: "linux", arch: "aarch64" }],
        };
      }
      if (method === "session.handoff.preflight") {
        return {
          srcTabId: "tb1",
          srcMachine: "local",
          targetMachine: "server-b",
          targetOnline: true,
          agent: "claude",
          targetAgent: "claude",
          isBusy: true,
          busyChildren: 0,
          canMove: true,
          willFallback: false,
          estimatedBytes: 4096,
          mode: "auto",
          sourceDisposition: "settle_unload",
          codeScope: "working_tree",
          targetCwdPreview: "/srv/p1",
          reuseWorktree: true,
          issues: [],
          gitignoredCandidates: [{ path: ".env.local", sizeBytes: 120, sensitive: true, selected: false }],
        };
      }
      if (
        method === "session.handoff.start" ||
        method === "session.handoff.cancel" ||
        method === "session.handoff.retry"
      ) {
        return {
          transfer: {
            id: "tr-28",
            srcTabId: "tb1",
            srcSpaceId: "sp1",
            srcMachine: "local",
            targetMachine: "server-b",
            agent: "claude",
            targetAgent: "claude",
            title: "Work Tab",
            mode: "auto",
            method: "native",
            status: method === "session.handoff.cancel" ? "cancelled" : "running",
            stageIdx: 1,
            stagePct: 40,
            usedFallback: false,
            commitLocked: false,
            bytesSent: 512,
            bytesTotal: 4096,
            startedAtMs: Date.now() - 500,
            updatedAtMs: Date.now(),
            logs: [],
          },
        };
      }
      return { ok: true };
    };
    core.startDaemonSync(makeCx());
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    core.mutateState((d) => {
      d.machines = [{ name: "server-b", state: "connected", target: "qa@server-b" }];
    });
    host.shared.set("keep.daemonPeers", [
      { name: "server-b", core_id: "c-b", state: "connected", os: "linux", arch: "aarch64" },
    ]);

    // 28a) keep-handoff popup renders peer list, Busy selector, collapsed Options -> expands, binds ScrollHandle
    const preHoScrollCreated = stats.scrollCreated;
    const kh28 = mountView("keep-handoff", { tabId: "tb1", triggerId: "hdr-handoff-btn", overlay: "ov-ho-28" });
    views29.push(kh28.view);
    await flushAsync();
    await new Promise((r) => setTimeout(r, 20));
    const khTree1 = kh28.view.render(kh28.cx);
    assert.ok(collectIds(khTree1).includes("ho-peer-server-b"), "28a: lists remote peer server-b");
    assert.ok(collectIds(khTree1).includes("ho-busy-wait"), "28a: renders Busy wait selector");
    assert.ok(collectIds(khTree1).includes("ho-busy-now"), "28a: renders Busy snapshot-now selector");
    assert.ok(!collectIds(khTree1).includes("ho-opt-clean"), "28a: Options drawer starts collapsed");
    clickElement(khTree1, "ho-opt-toggle");
    const khTree2 = kh28.view.render(kh28.cx);
    assert.ok(collectIds(khTree2).includes("ho-opt-clean"), "28a: clicking ho-opt-toggle reveals options");
    assert.ok(collectIds(khTree2).includes("ho-gi-0"), "28a: shows opt-in .env.local checkbox");
    assert.equal(stats.scrollCreated, preHoScrollCreated + 1, "28a: keep-handoff owns 1 ScrollHandle");
    kh28.view.close();
    assert.equal(stats.scrollReleased, stats.scrollCreated, "28a: closing keep-handoff releases ScrollHandle cleanly");

    // 28b) keep-header hdr-handoff-btn normal -> active -> Stage 4 commitLocked hides cancel X
    const hd28 = mountView("keep-header");
    views29.push(hd28.view);
    const hdTreeNormal = hd28.view.render(hd28.cx);
    assert.ok(collectIds(hdTreeNormal).includes("hdr-handoff-btn"), "28b: keep-header renders hdr-handoff-btn");
    assert.equal(
      findById(hdTreeNormal, "hdr-handoff-btn")?.node?._meta?.props?.h,
      28,
      "28b: hdr-handoff-btn height is 28px"
    );

    core.mutateState((d) => {
      d.activeHandoffs = {
        "tr-28": {
          id: "tr-28",
          srcTabId: "tb1",
          srcSpaceId: "sp1",
          srcMachine: "local",
          targetMachine: "server-b",
          agent: "claude",
          targetAgent: "claude",
          title: "Work Tab",
          mode: "auto",
          method: "handoff_md",
          status: "running",
          stageIdx: 1,
          stagePct: 48,
          usedFallback: true,
          commitLocked: false,
          bytesSent: 1024,
          bytesTotal: 2048,
          startedAtMs: Date.now() - 3000,
          updatedAtMs: Date.now(),
          logs: [
            { atMs: Date.now() - 2000, level: "info", text: "Creating git bundle" },
            { atMs: Date.now() - 1000, level: "info", text: "Streaming payload" },
          ],
        },
      };
    });
    assert.ok(
      collectIds(hd28.view.render(hd28.cx)).includes("hdr-handoff-cancel"),
      "28b: cancel button visible before stage 4"
    );
    core.mutateState((d) => {
      d.activeHandoffs["tr-28"].stageIdx = 3;
      d.activeHandoffs["tr-28"].commitLocked = true;
    });
    assert.ok(
      !collectIds(hd28.view.render(hd28.cx)).includes("hdr-handoff-cancel"),
      "28b: Stage 4 commitLocked hides hdr-handoff-cancel"
    );

    // 28c) keep-dormant Frozen Viewport (>2.5s auto-expands log drawer, scroll_to_item, Stage 4 lock, Failed Retry, Settled backup)
    core.mutateState((d) => {
      d.activeHandoffs["tr-28"].stageIdx = 1;
      d.activeHandoffs["tr-28"].commitLocked = false;
    });
    const dm28 = mountView("keep-dormant", { tabId: "tb1" });
    views29.push(dm28.view);
    const dmTreeFrozen = dm28.view.render(dm28.cx);
    assert.ok(
      collectIds(dmTreeFrozen).includes("dormant-frozen-strip"),
      "28c: keep-dormant renders Frozen Viewport strip"
    );
    assert.ok(collectIds(dmTreeFrozen).includes("handoff-log-scroll"), "28c: >2.5s elapsed auto-expands log drawer");
    assert.ok(collectIds(dmTreeFrozen).includes("dormant-handoff-cancel"), "28c: Stage < 4 shows cancel button");

    core.mutateState((d) => {
      d.activeHandoffs["tr-28"].commitLocked = true;
      d.activeHandoffs["tr-28"].stageIdx = 3;
    });
    const dmTreeLocked = dm28.view.render(dm28.cx);
    assert.ok(
      !collectIds(dmTreeLocked).includes("dormant-handoff-cancel"),
      "28c: Stage 4 hides dormant-handoff-cancel"
    );
    assert.ok(
      collectIds(dmTreeLocked).includes("dormant-commit-locked"),
      "28c: Stage 4 renders dormant-commit-locked pill"
    );

    core.mutateState((d) => {
      d.activeHandoffs["tr-28"].status = "failed";
      d.activeHandoffs["tr-28"].failReason = "SSH EOF";
    });
    assert.ok(
      collectIds(dm28.view.render(dm28.cx)).includes("dormant-handoff-retry"),
      "28c: failed handoff offers Retry"
    );

    core.mutateState((d) => {
      d.activeHandoffs = {};
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        shelf: "settled",
        residency: "unloaded",
        handoffLineage: {
          fromMachine: "local",
          fromTabId: "tb1",
          fromWorktree: "/tmp/p1",
          toMachine: "server-b",
          toTabId: "tb-remote-1",
          method: "native",
          movedAtMs: Date.now(),
        },
      });
    });
    const dmTreeBackup = dm28.view.render(dm28.cx);
    assert.ok(
      collectIds(dmTreeBackup).includes("dormant-open-target"),
      "28c: settled backup renders Open on @server-b"
    );
    assert.ok(
      collectIds(dmTreeBackup).includes("dormant-resume-primary"),
      "28c: settled backup renders Resume local copy"
    );
    const dmStaleProp = mountView("keep-dormant", {
      tabId: "tb1",
      handoff: {
        id: "tr-28",
        srcTabId: "tb1",
        targetMachine: "server-b",
        agent: "claude",
        targetAgent: "claude",
        title: "UI Thread",
        mode: "auto",
        method: "native",
        status: "running",
        stageIdx: 3,
        stagePct: 95,
        commitLocked: true,
      },
    });
    core.mutateState((d) => {
      d.activeHandoffs = {
        "tr-28": {
          id: "tr-28",
          srcTabId: "tb1",
          srcSpaceId: "sp1",
          srcMachine: "local",
          targetMachine: "server-b",
          agent: "claude",
          targetAgent: "claude",
          title: "UI Thread",
          mode: "auto",
          method: "native",
          status: "completed",
          stageIdx: 4,
          stagePct: 100,
          usedFallback: false,
          commitLocked: true,
          startedAtMs: Date.now() - 4000,
          updatedAtMs: Date.now(),
          logs: [],
        },
      };
    });
    const dmStaleIds = collectIds(dmStaleProp.view.render(dmStaleProp.cx));
    assert.ok(
      !dmStaleIds.includes("dormant-frozen-strip"),
      "28c: completed live transfer overrides stale props.handoff"
    );
    assert.ok(
      dmStaleIds.includes("dormant-open-target"),
      "28c: stale props.handoff transitions immediately to settled backup card"
    );
    dmStaleProp.view.close();
    dm28.view.close();
    assert.equal(
      stats.scrollReleased,
      stats.scrollCreated,
      "28c: closing keep-dormant releases log ScrollHandle cleanly"
    );

    // 28d) keep-banner Option A blue handoff_info + neutral HANDOFF.md pill vs green handoff_done
    core.mutateState((d) => {
      d.sessions.tb1 = mkSessionView({
        ...d.sessions.tb1,
        shelf: "active",
        residency: "live",
        handoffBanner: {
          tone: "info",
          method: "handoff_md",
          fromMachine: "macbook",
          toMachine: "server-b",
          dismissed: false,
        },
      });
    });
    const bn28 = mountView("keep-banner");
    views29.push(bn28.view);
    const bnInfoTree = bn28.view.render(bn28.cx);
    const bnInfoNode = findById(bnInfoTree, "banner-anim")?.node;
    assert.equal(
      bnInfoNode?._meta?.props?.bg,
      core.C().accentSurface,
      "28d: Option A handoff_info uses blue accentSurface"
    );
    assert.ok(
      collectIds(bnInfoTree).includes("banner-handoff-pill"),
      "28d: handoff_info renders neutral HANDOFF.md pill"
    );
    assert.ok(collectText(findById(bnInfoTree, "banner-handoff-pill")?.node).join("").includes("HANDOFF.md"));

    // 28e) keep-sidebar renders 2px progress hairline during handoff; keep-settings renders set-card-handoff & pc-handoff-mode-0
    core.mutateState((d) => {
      d.activeHandoffs = {
        "tr-28": {
          id: "tr-28",
          srcTabId: "tb1",
          srcSpaceId: "sp1",
          srcMachine: "local",
          targetMachine: "server-b",
          agent: "claude",
          targetAgent: "claude",
          title: "Work Tab",
          mode: "auto",
          method: "native",
          status: "running",
          stageIdx: 2,
          stagePct: 68,
          usedFallback: false,
          commitLocked: false,
          bytesSent: 100,
          bytesTotal: 100,
          startedAtMs: Date.now(),
          updatedAtMs: Date.now(),
          logs: [],
        },
      };
    });
    const sb28 = mountView("keep-sidebar");
    views29.push(sb28.view);
    assert.ok(
      collectIds(sb28.view.render(sb28.cx)).includes("th-item-ho-bar-tb1"),
      "28e: sidebar renders in-place 2px hairline"
    );

    const st28 = mountView("keep-settings");
    views29.push(st28.view);
    assert.ok(
      collectIds(st28.view.renderAutomationTab(core.C(), core.getSettings())).includes("set-card-handoff"),
      "28e: keep-settings Automation renders set-card-handoff"
    );
    assert.ok(
      collectIds(st28.view.renderStorageTab(core.C(), core.getSettings(), st28.cx)).includes(
        "pc-handoff-mode-0-inherit"
      ),
      "28e: keep-settings Storage Project Rules renders per-project handoff override"
    );

    // 28f) keep-toast handoff_info uses c.accent dot (Option A) and handoff_done uses c.done dot
    const originalProps = host.props;
    const tst28 = mountView("keep-toast");
    views29.push(tst28.view);
    host.props = {
      title: "Continued",
      body: "macbook -> server-b",
      level: "warning",
      keep: { handoffStatus: "handoff_info" },
    };
    const tstInfoDots = [];
    walkTree(tst28.view.render(tst28.cx), (n) => {
      if ("rounded_full" in (n._meta?.props || {}) && n._meta?.props?.bg) tstInfoDots.push(n._meta.props.bg);
    });
    assert.ok(tstInfoDots.includes(core.C().accent), "28f: handoff_info toast renders Option A blue c.accent dot");
    assert.equal(
      core.resolveHandoffTabKey("server-b", "tb-remote-1"),
      "server-b/tb-remote-1",
      "28f: remote handoff target scopes tab ID with machine prefix"
    );
    assert.equal(
      core.resolveHandoffTabKey("local", "tb-local-1"),
      "tb-local-1",
      "28f: local handoff target keeps bare tab ID"
    );
    host.props = originalProps;

    console.log("PASS (29): Cross-Machine Session Handoff UI/UX & 0-leak ScrollHandle contracts");
  } finally {
    for (const v of views29) v?.close?.();
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = savedWs29;
    host.rpcHandler = savedRpc29;
    host.spaces = savedSpaces29;
    host.focused = savedFocused29;
    host.panes = savedPanes29;
    if (savedPeers29 === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", savedPeers29);
    core.mutateState((d) => {
      Object.assign(d, savedState29);
    });
  }
}

assert.equal(
  stats.inputReleased,
  stats.inputCreated,
  `Leaked InputState after (22): created=${stats.inputCreated} released=${stats.inputReleased}`
);
assert.equal(
  stats.editorReleased,
  stats.editorCreated,
  `Leaked EditorState after (22): created=${stats.editorCreated} released=${stats.editorReleased}`
);
assert.equal(
  stats.focusReleased,
  stats.focusCreated,
  `Leaked FocusHandle after (22): created=${stats.focusCreated} released=${stats.focusReleased}`
);
assert.equal(
  stats.watchCanceled,
  stats.watchCreated,
  `Leaked watchFolder after (22): created=${stats.watchCreated} canceled=${stats.watchCanceled}`
);
assert.equal(
  stats.scrollReleased,
  stats.scrollCreated,
  `Leaked ScrollHandle after (22): created=${stats.scrollCreated} released=${stats.scrollReleased}`
);
