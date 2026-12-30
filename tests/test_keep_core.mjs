import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";

const execFileAsync = promisify(execFile);

async function waitUntil(predicate, { timeoutMs = 1500, intervalMs = 5, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitUntil(${label}) timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
function resolveJsRoot() {
  const distRoot = path.join(REPO_ROOT, "dist");
  if (fs.existsSync(path.join(distRoot, "src", "keep_core.js"))) return distRoot;
  if (fs.existsSync(path.join(REPO_ROOT, "src", "keep_core.js"))) return REPO_ROOT;
  throw new Error("Built JS modules not found; run 'bun run build' first.");
}
const JS_ROOT = resolveJsRoot();
const SCHEMA_PATH = path.join(JS_ROOT, "src", "keep_schema_version.js");
const SEMANTICS_PATH = path.join(JS_ROOT, "src", "keep_session_semantics.js");
const AGENTS_PATH = path.join(JS_ROOT, "src", "keep_agents.js");
const CLIENT_PATH = path.join(JS_ROOT, "src", "keep_client.js");
const UI_SDK_PATH = path.join(JS_ROOT, "src", "keep_ui_sdk.js");
const UI_PATH = path.join(JS_ROOT, "src", "keep_ui.js");
const FILE_STAGE_PATH = path.join(JS_ROOT, "src", "keep_file_stage.js");
const CORE_PATH = path.join(JS_ROOT, "src", "keep_core.js");
const I18N_PATH = path.join(JS_ROOT, "src", "keep_i18n.js");
const rawSchemaSrc = fs.readFileSync(SCHEMA_PATH, "utf8");
const rawClientSrc = fs.readFileSync(CLIENT_PATH, "utf8");
const rawSrc = fs.readFileSync(CORE_PATH, "utf8");
const rawI18nSrc = fs.readFileSync(I18N_PATH, "utf8");

let overlaySeq = 0;

// Mock mutable Herdr host state
const host = {
  appHome: "/Users/tester/.config/herdr-app",
  home: "/Users/tester",
  settings: { font_size: 14, ui_font_size: 13, zoom: 1 },
  window: { platform: "macos", titlebar: "none", buttons: false, maximized: false, fullscreen: false, active: true },
  keys: [],
  spaces: [],
  panes: [],
  terminals: [],
  agents: [],
  focused: { space: null, tab: null, pane: null },
  machines: [{ name: null, status: "connected" }],
  layoutOptions: {},
  unavailableLayoutOptions: {},
  layout: {
    id: "root",
    traffic_lights: [12, 13],
    children: [
      { id: "active-tab", children: [] },
      { id: "statusbar", hidden: false },
      { id: "panel", hidden: true, children: [{ id: "panel-body", active: "diff", children: [] }] },
    ],
  },
  execImpl: async () => ({ code: 1, stdout: "", stderr: "" }),
  readTextFileImpl: async () => null,
  writeTextFileImpl: async () => {},
  rpcHandler: async () => ({}),
  helloOverride: null,
  wsMockActive: false,
  _activeWsPush: null,
  pushWsEvent: (evObj) => host._activeWsPush?.(evObj),
  shared: new Map(),
  runs: [],
  badges: [],
  titles: [],
  notifications: [],
  agentOrders: [],
  overlays: [],
  closedOverlays: [],
  helloMsgs: [],
};

const chainProxy = () => {
  const fn = () => proxy;
  const proxy = new Proxy(fn, {
    get: (_t, prop) => (prop === "then" ? undefined : fn),
    apply: () => proxy,
  });
  return proxy;
};

const themeMock = new Proxy(
  { dark: true },
  {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === "string") return "#888888";
      return undefined;
    },
  }
);

function loadI18n() {
  const exportNames = [];
  const src =
    rawI18nSrc
      .replace(/^export\s+function\s+(\w+)/gm, (_m, name) => {
        exportNames.push(name);
        return `function ${name}`;
      })
      .replace(/^export\s+const\s+(\w+)/gm, (_m, name) => {
        exportNames.push(name);
        return `const ${name}`;
      }) + `\n;__exports = { ${exportNames.join(", ")} };\n`;
  const sandbox = { __exports: {}, Map, Set, Object, Array, String, Number, Boolean, RegExp, JSON };
  vm.runInNewContext(src, sandbox, { filename: I18N_PATH });
  return sandbox.__exports;
}

const i18nMod = loadI18n();

const mockModules = {
  "./keep_i18n.js": i18nMod,
  "gpui-kit": {
    View: class {},
    div: chainProxy,
    svg: chainProxy,
    image: chainProxy,
  },
  "gpui-base": {
    h_flex: chainProxy,
    v_flex: chainProxy,
    Input: { new: chainProxy },
  },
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
        const socket = {
          write: async (line) => {
            if (closed) throw new Error("ws closed");
            const msg = JSON.parse(String(line));
            if (msg.type === "hello") {
              host.helloMsgs.push(msg);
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
                    error: {
                      code: err?.code || "rpc_error",
                      message: err?.message || String(err),
                      details: err?.details,
                    },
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
        host.dropWs = socket.close;
        return socket;
      },
    },
  },
  herdr: {
    spaces: () => host.spaces,
    panes: () => host.panes,
    agents: () => host.agents,
    terminals: () => host.terminals,
    focused: () => host.focused,
    machines: () => host.machines,
    layout: () => host.layout,
    layoutOptions: () => host.layoutOptions ?? {},
    unavailableLayoutOptions: () => host.unavailableLayoutOptions ?? {},
    theme: () => themeMock,
    settings: () => host.settings,
    window: () => host.window,
    keys: () => host.keys,
    knownAgents: () => [],
    run: (cmd, args) => {
      host.runs.push({ cmd, args });
    },
    openOverlay: (spec) => {
      const id = `ov-${++overlaySeq}`;
      host.overlays.push({ id, spec });
      return id;
    },
    closeOverlay: (id) => {
      host.closedOverlays.push(id);
    },
    notify: (n) => {
      host.notifications.push(n);
    },
    exec: (cmd, args, opts) => host.execImpl(cmd, args, opts),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    readTextFile: (p, opts) => host.readTextFileImpl(p, opts),
    writeTextFile: (p, c, opts) => host.writeTextFileImpl(p, c, opts),
    home: () => host.home,
    appHome: () => host.appHome,
    shared: (k) => (host.shared.has(k) ? host.shared.get(k) : undefined),
    setShared: (k, v) => {
      host.shared.set(k, v);
      return null;
    },
    setWindowTitle: (t) => host.titles.push(t),
    setBadge: (b) => host.badges.push(b),
    setAgentOrder: (addrs) => {
      host.agentOrders.push(addrs);
      return null;
    },
    checking: () => false,
  },
};

function loadEsmInVm(filePath, extraImports = {}, { omitGlobals = [] } = {}) {
  let src = fs
    .readFileSync(filePath, "utf8")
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
  src = src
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

  src += `\n;__exports = { ${exportNames.join(", ")}, __sandbox: globalThis };\n`;

  const imports = { ...mockModules, ...extraImports };
  const sandbox = {
    __import: (m) => {
      if (!(m in imports)) throw new Error(`Unexpected module import: ${m} in ${filePath}`);
      return imports[m];
    },
    __importDynamic: (m) =>
      m in imports ? Promise.resolve(imports[m]) : Promise.reject(new Error(`Optional module not loaded: ${m}`)),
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
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  for (const key of omitGlobals) delete sandbox[key];
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: filePath });
  return sandbox.__exports;
}

const schemaMod = loadEsmInVm(SCHEMA_PATH);
mockModules["./keep_schema_version.js"] = schemaMod;
const semanticsMod = loadEsmInVm(SEMANTICS_PATH);
mockModules["./keep_session_semantics.js"] = semanticsMod;
const agentsMod = loadEsmInVm(AGENTS_PATH);
mockModules["./keep_agents.js"] = agentsMod;
const clientMod = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schemaMod });
mockModules["./keep_client.js"] = clientMod;
const uiSdkMod = loadEsmInVm(UI_SDK_PATH);
mockModules["./keep_ui_sdk.js"] = uiSdkMod;
const uiMod = loadEsmInVm(UI_PATH, {
  "./keep_i18n.js": i18nMod,
  "./keep_client.js": clientMod,
  "./keep_ui_sdk.js": uiSdkMod,
});
mockModules["./keep_ui.js"] = uiMod;
const fileStageMod = loadEsmInVm(FILE_STAGE_PATH);
mockModules["./keep_file_stage.js"] = fileStageMod;

function loadCore() {
  return loadEsmInVm(CORE_PATH);
}

const core = loadCore();
assert.equal(typeof core.resolveSessionView, "function", "resolveSessionView exported");
assert.equal(typeof core.syncHostChrome, "function", "syncHostChrome exported");
assert.equal(typeof core.resolveBannerViewModel, "function", "resolveBannerViewModel exported");
assert.equal(typeof core.applySessionIntentToView, "function", "applySessionIntentToView exported");
assert.equal(typeof core.applyPendingIntents, "function", "applyPendingIntents exported");
assert.equal(typeof core.createViewScope, "function", "createViewScope exported");
assert.equal(typeof core.AsyncLoader, "function", "AsyncLoader exported");
assert.equal(typeof core.normalizeKey, "function", "normalizeKey exported");
assert.equal(typeof core.flexTruncateText, "function", "flexTruncateText exported");
assert.equal(typeof core.startDaemonSync, "function", "startDaemonSync exported");
assert.equal(typeof core.stopDaemonSync, "function", "stopDaemonSync exported");
assert.equal(typeof core.statMachinePath, "function", "statMachinePath exported");
assert.equal(typeof core.fetchGitDiff, "function", "fetchGitDiff exported");
assert.equal(typeof core.probeMachineAgents, "function", "probeMachineAgents exported");
assert.equal(typeof core.listMachinePrs, "function", "listMachinePrs exported");
assert.equal(core.CLIENT_SCHEMA_VERSION, 3, "CLIENT_SCHEMA_VERSION === 3");

// ---------------------------------------------------------------------------
// Part A: resolveSessionView SSOT projection, Golden pending_intent_cases & Pick/Clock checks
// ---------------------------------------------------------------------------
const baseSettings = {
  workingHysteresisMs: 2000,
  sidebarWorkingShelfEnabled: true,
};
const baseSt = { gitCache: {}, prCache: {}, sessions: {} };
const mkSpace = (id = "sp1") => ({ id, name: "repo", folder: "/tmp/repo", machine: null, tabs: [] });
const mkTab = (overrides = {}) => ({
  id: "tb1",
  index: 1,
  name: "Thread 1",
  named: true,
  active: true,
  settled: false,
  ...overrides,
});
const mkPane = (terminal = "t1", status = "idle", turn = 1) => ({
  pane: "p1",
  tab: "tb1",
  terminal,
  status,
  cwd: "/tmp/repo",
});
const mkTermMap = (address, status, turn = 1) => new Map([[address, { address, status, turn }]]);
const mkAgentMap = (address, status) => new Map([[address, { address, status }]]);
const mkSessionView = (overrides = {}) => ({
  id: "tb1",
  spaceId: "sp1",
  machine: null,
  revision: 1,
  liveEpoch: 1,
  title: "Thread 1",
  titleSource: "auto",
  jsonlTitle: "",
  shelf: "active",
  residency: "live",
  pinnedAt: null,
  settledAt: null,
  settledReason: null,
  settledWhileWorking: false,
  snoozedAt: null,
  snoozedUntil: null,
  archivedAt: null,
  unloadedAt: null,
  snapshot: null,
  ownActivity: "idle",
  effectiveActivity: "idle",
  isWorkingEffective: false,
  hasBusyPane: false,
  statusKind: null,
  statusMsg: null,
  statusProgress: null,
  workingSince: null,
  workingLeftAt: null,
  wake: null,
  unread: false,
  seenTurn: 1,
  lastTurn: 1,
  turnStarts: 0,
  primaryAttention: null,
  lastKnownAgent: null,
  liveAgent: null,
  transcriptId: null,
  transcriptFile: null,
  agentStartedAtMs: null,
  createdAt: 0,
  updatedAt: 0,
  lastActivityAt: 0,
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
  recentFailedChildren: [],
  detachedFromTab: null,
  detachedTerminal: null,
  guards: {
    canArchive: true,
    canAutoUnload: true,
    canAutoSettle: true,
    archiveBlockedReason: null,
    settleNeedsCascadeConfirm: false,
    activeChildCount: 0,
  },
  trackedPrs: null,
  ...overrides,
});

const t0 = 1_700_000_000_000;

// A0. Cross-language Golden Contract: protocol/session_transitions.golden.json -> pending_intent_cases
{
  const golden = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "protocol", "session_transitions.golden.json"), "utf8")
  );
  assert.ok(Array.isArray(golden.pending_intent_cases) && golden.pending_intent_cases.length >= 10);
  for (const tc of golden.pending_intent_cases) {
    const init = mkSessionView(tc.initial_view);
    const actual = core.applySessionIntentToView(init, tc.intent, 50_000);
    assert.equal(actual.shelf, tc.expected.shelf, `${tc.id}: shelf`);
    assert.equal(actual.wake != null, tc.expected.wakePresent, `${tc.id}: wakePresent`);
    assert.equal(Boolean(actual.unread), tc.expected.unread, `${tc.id}: unread`);
    assert.equal(
      actual.primaryAttention?.kind ?? null,
      tc.expected.primaryAttentionKind,
      `${tc.id}: primaryAttentionKind`
    );
    if (tc.expected.title !== undefined) {
      assert.equal(actual.title, tc.expected.title, `${tc.id}: title`);
    }
  }
}

// 1. active -> working (0ms, exact "Working" badge with no duration seconds)
{
  const res = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({
      ownActivity: "working",
      effectiveActivity: "working",
      isWorkingEffective: true,
      hasBusyPane: true,
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", "working")],
    mkTermMap("t1", "working"),
    mkAgentMap("t1", "working")
  );
  assert.equal(res.isWorkingNow, true);
  assert.equal(res.sidebarShelf, "working");
  assert.equal(res.badge?.id, "working");
  assert.equal(res.badge?.label, "Working");
}

// 1b. AgentInfo.since (herdr-app 0.1.19+) dates the badge's state; older hosts omit it.
{
  const agentsOf = (...rows) => new Map(rows.map(([address, status, since]) => [address, { address, status, since }]));
  const termsOf = (...rows) =>
    new Map(rows.map(([address, status, extra]) => [address, { address, status, ...extra }]));
  const pane = (terminal, status) => ({ pane: `p-${terminal}`, tab: "tb1", terminal, status, cwd: "/tmp/repo" });

  // The blocked pane decides, so its time is the tab's, even next to an older working sibling.
  const mixed = core.pickHighestStatus(
    [pane("w", "working"), pane("b", "blocked")],
    termsOf(["w", "working"], ["b", "blocked"]),
    agentsOf(["w", "working", t0 - 600_000], ["b", "blocked", t0 - 90_000]),
    { id: "tb1", status: "blocked" }
  );
  assert.equal(mixed.status, "pending_approval");
  assert.equal(mixed.since, t0 - 90_000, "since follows the pane that decides the status");

  // Two panes waiting on the same thing: the tab has waited since the earlier one.
  const tied = core.pickHighestStatus(
    [pane("a", "blocked"), pane("b", "blocked")],
    termsOf(["a", "blocked"], ["b", "blocked"]),
    agentsOf(["a", "blocked", t0 - 30_000], ["b", "blocked", t0 - 300_000])
  );
  assert.equal(tied.since, t0 - 300_000, "ties keep the earliest start");

  // herdr-app 0.1.17/0.1.18: agents carry no since, so nothing is dated.
  const legacy = core.pickHighestStatus(
    [pane("a", "blocked")],
    termsOf(["a", "blocked"]),
    new Map([["a", { address: "a", status: "blocked" }]])
  );
  assert.equal(legacy.status, "pending_approval");
  assert.equal(legacy.since, null, "a host without AgentInfo.since dates nothing");

  // Only the tab reports the status: no agent time belongs to it.
  const tabOnly = core.pickHighestStatus([pane("a", "idle")], termsOf(["a", "idle"]), agentsOf(["a", "idle", t0]), {
    id: "tb1",
    status: "working",
  });
  assert.equal(tabOnly.status, "working");
  assert.equal(tabOnly.since, null, "a tab-level status has no agent start time");

  // A nonzero exit fails the pane; the agent's last report is not when it exited.
  const exited = core.pickHighestStatus(
    [pane("a", "idle")],
    termsOf(["a", "idle", { state: "finished", exit_code: 2 }]),
    agentsOf(["a", "idle", t0 - 5_000])
  );
  assert.equal(exited.status, "failed");
  assert.equal(exited.since, null, "an exit-code failure is not dated by the agent report");

  // resolveSessionView: offline fallback & server SessionView both expose statusSince; threadStateSince & formatSessionClock use it.
  const waiting = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    null,
    baseSettings,
    baseSt,
    [pane("a", "blocked")],
    termsOf(["a", "blocked"]),
    agentsOf(["a", "blocked", t0 - 240_000])
  );
  assert.equal(waiting.badge?.id, "pending_approval");
  assert.equal(waiting.statusSince, t0 - 240_000);
  assert.equal(core.threadStateSince(waiting), t0 - 240_000);
  assert.equal(core.formatSessionClock(waiting, "relative", t0).waitAge, "4m");

  // Working: server workingSince leads; tab working_since and AgentInfo.since fill in offline gaps.
  const workingWith = (sessOverrides, tab) =>
    core.resolveSessionView(
      mkTab(tab),
      mkSpace(),
      sessOverrides
        ? mkSessionView({ effectiveActivity: "working", isWorkingEffective: true, ...sessOverrides })
        : null,
      baseSettings,
      baseSt,
      [pane("a", "working")],
      termsOf(["a", "working"]),
      agentsOf(["a", "working", t0 - 50_000])
    );
  assert.equal(workingWith({ workingSince: t0 - 900_000 }, {}).workingSince, t0 - 900_000, "daemon run start wins");
  assert.equal(workingWith(null, { working_since: t0 - 700_000 }).workingSince, t0 - 700_000, "tab working_since next");
  const agentOnly = workingWith(null, {});
  assert.equal(agentOnly.workingSince, t0 - 50_000, "AgentInfo.since fills a missing run start");
  assert.equal(core.threadStateSince(agentOnly), t0 - 50_000, "a working badge is dated by its run start");

  // Sidebar wait age: nothing without a time, and one form under a minute.
  assert.equal(core.formatStatusAge(null, t0), "");
  assert.equal(core.formatStatusAge(t0 - 59_000, t0), "<1m");
  assert.equal(core.formatStatusAge(t0 - 240_000, t0), "4m");
  assert.equal(core.formatStatusAge(t0 - 2 * 3_600_000, t0), "2h");

  // Core keeps since when a blocked report only switches kind, so the switched status reads as undated.
  const blockedAs = (tabId, kind, since) =>
    core.resolveSessionView(
      mkTab({ id: tabId }),
      mkSpace(),
      null,
      baseSettings,
      baseSt,
      [{ ...pane("a", "blocked"), tab: tabId }],
      termsOf(["a", "blocked", { report: { app: "claude", state: "blocked", kind } }]),
      agentsOf(["a", "blocked", since])
    );
  assert.equal(blockedAs("tb-kind", "permission", t0 - 600_000).statusSince, t0 - 600_000);
  const switched = blockedAs("tb-kind", "question", t0 - 600_000);
  assert.equal(switched.badge?.id, "awaiting_input");
  assert.equal(switched.statusSince, null, "a kind switch under the same since is not dated by the old wait");
  assert.equal(blockedAs("tb-kind", "question", t0 - 600_000).statusSince, null, "and stays undated");
  assert.equal(
    blockedAs("tb-kind", "permission", t0 - 600_000).statusSince,
    null,
    "switching back does not revive the first subtype's age"
  );
  assert.equal(
    blockedAs("tb-kind", "question", t0 - 30_000).statusSince,
    t0 - 30_000,
    "a new raw state dates the thread again"
  );

  // Another pane winning for a while must not erase pane A's observed switch.
  const twoPane = (aKind, bStatus, bSince) =>
    core.pickHighestStatus(
      [pane("ka", "blocked"), pane("kb", bStatus)],
      termsOf(
        ["ka", "blocked", { report: { app: "claude", state: "blocked", kind: aKind } }],
        ["kb", bStatus, { report: { app: "codex", state: bStatus, kind: "permission" } }]
      ),
      agentsOf(["ka", "blocked", t0 - 600_000], ["kb", bStatus, bSince])
    );
  assert.equal(twoPane("permission", "idle", t0 - 900_000).since, t0 - 600_000);
  assert.equal(twoPane("question", "idle", t0 - 900_000).since, null, "pane A switched kind: undated");
  const bWins = twoPane("question", "blocked", t0 - 5_000);
  assert.equal(bWins.status, "pending_approval");
  assert.equal(bWins.since, t0 - 5_000, "pane B dates its own approval");
  assert.equal(
    twoPane("question", "idle", t0 - 1_000).since,
    null,
    "after B resolves, A's switched time stays undated"
  );

  // daemon SessionView carries primaryAttention.sinceMs = null when daemon refined subtype without agent since
  const daemonFirst = core.resolveSessionView(
    mkTab({ id: "tb-daemon" }),
    mkSpace(),
    mkSessionView({
      id: "tb-daemon",
      ownActivity: "awaiting_input",
      effectiveActivity: "awaiting_input",
      statusKind: "question",
      primaryAttention: {
        kind: "awaiting_input",
        source: "self",
        urgencyRank: 5,
        elevatesInActive: true,
        sinceMs: null,
      },
    }),
    baseSettings,
    baseSt,
    [{ ...pane("dq", "blocked"), tab: "tb-daemon" }],
    termsOf(["dq", "blocked", { report: { app: "claude", state: "blocked", kind: "permission" } }]),
    agentsOf(["dq", "blocked", t0 - 600_000])
  );
  assert.equal(daemonFirst.badge?.id, "awaiting_input");
  assert.equal(
    daemonFirst.statusSince,
    t0 - 600_000,
    "resolves fallback statusSince from pane if primaryAttention.sinceMs is null"
  );

  // An unread mark over an idle agent shows Completed; the idle time is not when it completed.
  const unreadIdle = core.resolveSessionView(
    mkTab({ id: "tb-unread", active: false }),
    mkSpace(),
    mkSessionView({ id: "tb-unread", effectiveActivity: "idle", unread: true }),
    baseSettings,
    baseSt,
    [{ ...pane("u", "idle"), tab: "tb-unread" }],
    termsOf(["u", "idle"]),
    agentsOf(["u", "idle", t0 - 120_000])
  );
  assert.equal(unreadIdle.badge?.id, "completed");
  assert.equal(core.threadStateSince(unreadIdle), null, "a synthetic Completed badge is undated");
  const done = core.resolveSessionView(
    mkTab({ id: "tb-done", active: false }),
    mkSpace(),
    mkSessionView({
      id: "tb-done",
      ownActivity: "completed",
      effectiveActivity: "completed",
      primaryAttention: {
        kind: "completed",
        source: "self",
        urgencyRank: 1,
        elevatesInActive: false,
        sinceMs: t0 - 120_000,
      },
    }),
    baseSettings,
    baseSt,
    [{ ...pane("d", "done"), tab: "tb-done" }],
    termsOf(["d", "done"]),
    agentsOf(["d", "done", t0 - 120_000])
  );
  assert.equal(done.badge?.id, "completed");
  assert.equal(core.threadStateSince(done), t0 - 120_000, "a live Completed state keeps its time");
}

// 2. settled thread trusts server shelf state even when live pane status reports working
{
  const res = core.resolveSessionView(
    mkTab({ settled: true, working_since: t0 }),
    mkSpace(),
    mkSessionView({
      shelf: "settled",
      settledAt: t0 - 5000,
      settledWhileWorking: false,
      ownActivity: "working",
      effectiveActivity: "working",
      isWorkingEffective: true,
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", "working")],
    mkTermMap("t1", "working"),
    mkAgentMap("t1", "working")
  );
  assert.equal(res.settled, true);
  assert.equal(res.isWorkingNow, true);
  assert.equal(res.shelf, "settled");
  assert.equal(res.sidebarShelf, "settled");
}

// 3. snoozed thread trusts server shelf state across working / blocked / failed live statuses
for (const liveSt of ["working", "blocked", "failed"]) {
  const effAct = liveSt === "blocked" ? "awaiting_input" : liveSt;
  const res = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({
      shelf: "snoozed",
      ownActivity: effAct,
      effectiveActivity: effAct,
      isWorkingEffective: liveSt === "working",
      snoozedUntil: t0 + 60_000,
      snoozedAt: t0 - 5000,
      wake: null,
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", liveSt)],
    mkTermMap("t1", liveSt),
    mkAgentMap("t1", liveSt)
  );
  assert.equal(res.snoozedActive, true, `snoozedActive stays true for ${liveSt} until server wakes`);
  assert.equal(res.wake, null, `wake stays null for ${liveSt} until server wakes`);
  assert.equal(res.shelf, "snoozed", `shelf stays snoozed for ${liveSt} until server wakes`);
}

// 4. working -> idle within server hysteresis reports isWorkingEffective=true + workingLeftAt != null (clock-free client)
{
  const res = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({
      ownActivity: "idle",
      effectiveActivity: "idle",
      isWorkingEffective: true,
      workingLeftAt: t0 - 1000,
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", "idle")],
    mkTermMap("t1", "idle"),
    mkAgentMap("t1", "idle")
  );
  assert.equal(res.isWorkingNow, true);
  assert.equal(res.withinHysteresis, true);
  assert.equal(res.sidebarShelf, "working");
}

// 5. server clears isWorkingEffective & workingLeftAt after hysteresis expiry -> active shelf
{
  const res = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({
      ownActivity: "idle",
      effectiveActivity: "idle",
      isWorkingEffective: false,
      workingLeftAt: null,
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", "idle")],
    mkTermMap("t1", "idle"),
    mkAgentMap("t1", "idle")
  );
  assert.equal(res.withinHysteresis, false);
  assert.equal(res.shelf, "active");
  assert.equal(res.sidebarShelf, "active");
}

// 6. working -> blocked ("pending_approval")
{
  const res = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({
      ownActivity: "pending_approval",
      effectiveActivity: "pending_approval",
      isWorkingEffective: false,
      workingLeftAt: null,
      primaryAttention: { kind: "pending_approval", source: "self", urgencyRank: 6, elevatesInActive: true },
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", "blocked")],
    mkTermMap("t1", "blocked"),
    mkAgentMap("t1", "blocked")
  );
  assert.equal(res.withinHysteresis, false);
  assert.equal(res.isBlocked, true);
  assert.equal(res.shelf, "active");
  assert.equal(res.badge?.id, "pending_approval");
}

// 7. settledWhileWorking trusts server settled shelf
{
  const res = core.resolveSessionView(
    mkTab({ settled: true, working_since: t0 }),
    mkSpace(),
    mkSessionView({
      shelf: "settled",
      settledAt: t0 - 1000,
      settledWhileWorking: true,
      ownActivity: "working",
      effectiveActivity: "working",
      isWorkingEffective: true,
    }),
    baseSettings,
    baseSt,
    [mkPane("t1", "working")],
    mkTermMap("t1", "working"),
    mkAgentMap("t1", "working")
  );
  assert.equal(res.settled, true);
  assert.equal(res.shelf, "settled");
}

// 9. Tracked PRs come from SessionView, not the branch: open work first, a push with no PR names its branch.
{
  const trackedPrs = [
    { repo: "github.com/o/web-app", branch: "chore/x", number: 1391, state: "MERGED" },
    { repo: "github.com/o/api", branch: "fix/y" },
    { repo: "github.com/o/keep", branch: "feat/z", number: 9, state: "OPEN" },
  ];
  const res = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({ trackedPrs }),
    baseSettings,
    baseSt,
    [mkPane("t1", "idle")],
    mkTermMap("t1", "idle"),
    mkAgentMap("t1", "idle")
  );
  assert.deepEqual(res.trackedPrs, trackedPrs);
  assert.equal(res.pr, null, "no branch PR when the cache has none");
  assert.equal(
    core
      .sortTrackedPrs(res.trackedPrs)
      .map((p) => p.number ?? p.branch)
      .join(","),
    "9,fix/y,1391"
  );
  const pal = { done: "g", violet: "v", error: "r", dim: "d", muted: "m" };
  assert.equal(core.prVisual(pal, trackedPrs[0]).icon, "git-merge");
  assert.equal(core.prVisual(pal, { ...trackedPrs[2], isDraft: true }).color, "d");
  assert.equal(core.prVisual(pal, trackedPrs[1]).icon, "arrow-up");
  const prStates = [{ state: "OPEN" }, { state: "OPEN", isDraft: true }, { state: "MERGED" }, { state: "CLOSED" }];
  const prIcons = prStates.map((s) => core.prVisual(pal, { number: 1, ...s }).icon);
  assert.equal(new Set(prIcons).size, 4, "each pull request state has its own icon");
  assert.equal(
    core.trackedPrTooltip(pal, trackedPrs),
    "keep #9 · Open\napi fix/y · Pushed, no PR yet\nweb-app #1391 · Merged"
  );
  const resettled = [
    { repo: "github.com/o/r", branch: "a", number: 1, state: "MERGED", causedSettleAt: 100 },
    { repo: "github.com/o/r", branch: "b", number: 2, state: "CLOSED", causedSettleAt: 200 },
  ];
  assert.equal(
    core
      .settledByPrs(resettled)
      .map((p) => p.number)
      .join(","),
    "2,1"
  );
  const noPrs = core.resolveSessionView(
    mkTab(),
    mkSpace(),
    mkSessionView({ trackedPrs: null }),
    baseSettings,
    baseSt,
    [mkPane("t1", "idle")],
    mkTermMap("t1", "idle"),
    mkAgentMap("t1", "idle")
  );
  assert.equal(noPrs.trackedPrs, null);
}

console.log("PASS Part A: resolveSessionView SSOT projection & 12 golden pending_intent_cases verified");

// ---------------------------------------------------------------------------
// Part B: Pure outbox projection, syncHostChrome, banner model & idle timers
// ---------------------------------------------------------------------------
function resetHost({
  tab = mkTab({ active: true }),
  agentStatus = "idle",
  metaOverride = null,
  settingsOverride = null,
  toast = null,
  hasTerminal = true,
} = {}) {
  host.shared.clear();
  host.runs.length = 0;
  host.badges.length = 0;
  host.titles.length = 0;
  host.spaces = [{ id: "sp1", name: "repo", folder: "/tmp/repo", machine: null, tabs: [tab] }];
  host.panes = [
    {
      pane: "p1",
      tab: tab.id,
      terminal: hasTerminal ? "t1" : null,
      status: agentStatus,
      cwd: "/tmp/repo",
    },
  ];
  host.terminals = hasTerminal ? [{ address: "t1", status: agentStatus, turn: 1 }] : [];
  host.agents = hasTerminal ? [{ address: "t1", status: agentStatus }] : [];
  host.focused = { space: "sp1", tab: tab.id, pane: "p1" };

  if (settingsOverride) core.updateSettings(settingsOverride);
  else {
    core.updateSettings({
      workingHysteresisMs: 2000,
      unloadGraceSeconds: 10,
      unloadSettledWhenIdle: false,
      unloadSnoozedWhenIdle: false,
      sidebarAutoSettleAfterDays: null,
    });
  }

  core.mutateState((d) => {
    d.sessions = {};
    if (metaOverride) {
      d.sessions[tab.id] = mkSessionView({
        id: tab.id,
        spaceId: "sp1",
        title: "Thread 1",
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 10_000,
        lastActivityAt: Date.now() - 10_000,
        ...metaOverride,
      });
    }
    d.ui.toast = toast;
  });
}

// B1: Pure outbox projection overlays queued mutations without mutating shared("keep.state")
{
  resetHost({
    agentStatus: "idle",
    metaOverride: { shelf: "active", unread: true, seenTurn: 1, lastTurn: 2 },
  });
  host.shared.set("keep.rpcOutbox", []);
  core.settleThread("tb1", "manual");
  assert.equal(core.getState().sessions.tb1?.shelf, "settled", "getState() projects pending settleThread");
  assert.equal(
    host.shared.get("keep.state")?.sessions?.tb1?.shelf,
    "active",
    "projectWithOutbox never mutates raw keep.state"
  );
  assert.equal(
    host.shared.get("keep.rpcOutbox")?.filter((e) => e.method === "session.settle").length,
    1,
    "settleThread queued one outbox mutation"
  );

  // Dropping outbox entry immediately restores daemon baseline without leftover client corruption
  host.shared.set("keep.rpcOutbox", []);
  assert.equal(core.getState().sessions.tb1?.shelf, "active", "removing outbox item cleanly rolls back projection");
}

// B2: resolveBannerViewModel precedence (unauthorized > incompatible > disconnected > peer_problem > session banner)
{
  resetHost({
    agentStatus: "idle",
    metaOverride: {
      residency: "unloaded",
      wake: { seq: 1, origin: { kind: "timer_expired", snoozedAt: 1000, untilMs: 5000 }, wokeAtMs: 5000 },
      primaryAttention: { kind: "woke", source: "snooze", urgencyRank: 3, elevatesInActive: true },
    },
  });
  host.shared.set("keep.daemonStatus", { status: "error", errorCode: "unauthorized" });
  assert.equal(core.resolveBannerViewModel().kind, "unauthorized");

  host.shared.set("keep.daemonStatus", { status: "incompatible", errorCode: "schema_mismatch" });
  assert.equal(core.resolveBannerViewModel().kind, "incompatible");

  host.shared.set("keep.daemonStatus", { status: "disconnected", errorCode: "daemon_offline" });
  assert.equal(core.resolveBannerViewModel().kind, "disconnected");

  host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
  const badPeer = {
    core_id: "peer-1",
    name: "gpu",
    state: "not_installed",
    error_code: "not_installed",
    protocol_mismatch: false,
  };
  host.shared.set("keep.daemonPeers", [badPeer]);
  const peerModel = core.resolveBannerViewModel();
  assert.equal(peerModel.kind, "peer_problem");
  assert.ok(peerModel.problemPeerAlertKey, "peer_problem carries dismiss alert key");

  // Dismissing peer alert falls through to session woke banner
  core.mutateUi((u) => {
    u.dismissedPeerAlerts = [peerModel.problemPeerAlertKey];
  });
  const afterDismiss = core.resolveBannerViewModel();
  assert.equal(afterDismiss.kind, "woke");
  assert.equal(afterDismiss.sessionBanner?.isUnloaded, true);

  // Dormant pane suppression: settled and snoozed hide banner when keep-dormant is mounted,
  // while woke and daemon/system alerts STILL show above keep-dormant.
  host.panes = [{ pane: "p1", tab: "tb1", mod: "keep-dormant", cwd: "/tmp/repo" }];
  assert.equal(core.resolveBannerViewModel().kind, "woke", "woke banner stays visible over keep-dormant");

  core.mutateState((d) => {
    d.sessions.tb1 = {
      ...d.sessions.tb1,
      wake: null,
      primaryAttention: null,
      shelf: "snoozed",
      snoozedUntil: Date.now() + 600000,
    };
  });
  assert.equal(
    core.resolveBannerViewModel().visible,
    false,
    "snoozed banner suppressed when keep-dormant renders single bar"
  );
  assert.equal(
    core.resolveBannerViewModel(null, null, null, [{ pane: "p1", tab: "tb1", terminal: "t1" }]).kind,
    "snoozed",
    "snoozed banner shows when tab has live terminal"
  );

  core.mutateState((d) => {
    d.sessions.tb1 = { ...d.sessions.tb1, snoozedUntil: null, shelf: "settled", settledAt: Date.now() - 1000 };
  });
  assert.equal(
    core.resolveBannerViewModel().visible,
    false,
    "settled banner suppressed when keep-dormant renders single bar"
  );
  assert.equal(
    core.resolveBannerViewModel(null, null, null, [{ pane: "p1", tab: "tb1", terminal: "t1" }]).kind,
    "settled",
    "settled banner shows when tab has live terminal"
  );

  host.shared.set("keep.daemonStatus", { status: "disconnected", errorCode: "daemon_offline" });
  assert.equal(
    core.resolveBannerViewModel().kind,
    "disconnected",
    "system alert overrides dormant suppression cleanly"
  );

  // Working state suppresses woke banner even if wake metadata is present (awaiting_restore_settle grace)
  resetHost({
    agentStatus: "idle",
    metaOverride: {
      ownActivity: "working",
      effectiveActivity: "working",
      isWorkingEffective: true,
      wake: { seq: 1, origin: { kind: "timer_expired", snoozedAt: 1000, untilMs: 5000 }, wokeAtMs: 5000 },
    },
  });
  assert.equal(core.resolveBannerViewModel().visible, false, "woke banner hides when session isWorkingEffective");

  resetHost({
    agentStatus: "idle",
    metaOverride: {
      ownActivity: "idle",
      effectiveActivity: "idle",
      isWorkingEffective: false,
      wake: { seq: 1, origin: { kind: "timer_expired", snoozedAt: 1000, untilMs: 5000 }, wokeAtMs: 5000 },
      primaryAttention: { kind: "woke", source: "snooze", urgencyRank: 3, elevatesInActive: true },
    },
  });
  assert.equal(core.resolveBannerViewModel().kind, "woke", "woke banner remains visible when idle");
}

// Child await: the host's own "finished" alert waits; Keep announces the parent once its thread is done
{
  const children = (working, attention = 0, failed = 0) => ({
    total: working + attention + failed,
    working,
    attention,
    failed,
    done: 0,
    idle: 0,
    highestStatus: working ? "working" : "idle",
    hasActive: working > 0,
    hasCrossProject: false,
    items: [],
  });
  const live = { shelf: "active", ownActivity: "completed", effectiveActivity: "completed", isWorkingEffective: true };
  resetHost({ agentStatus: "done", metaOverride: { ...live, children: children(1) } });
  assert.equal(core.holdHostDoneAlert("t1"), "tb1", "working sub-agents hold the parent's alert");
  assert.equal(core.holdHostDoneAlert("t9"), null, "an alert for an unknown terminal shows");
  resetHost({ agentStatus: "done", metaOverride: { ...live, children: children(1, 1) } });
  assert.equal(core.holdHostDoneAlert("t1"), null, "a sub-agent needing the person never hides the parent");
  resetHost({ agentStatus: "done", metaOverride: { ...live, isWorkingEffective: false, children: children(0) } });
  assert.equal(core.holdHostDoneAlert("t1"), null, "sub-agents already finished: the alert shows");
  resetHost({
    agentStatus: "done",
    metaOverride: { ...live, children: children(1) },
    settingsOverride: { workingHysteresisMs: 2000, childAwaitMode: "manual" },
  });
  assert.equal(core.holdHostDoneAlert("t1"), null, "manual mode keeps the host alert");
  resetHost({
    agentStatus: "done",
    metaOverride: { ...live, awaitingChildrenSince: 1000, children: children(1) },
    settingsOverride: { workingHysteresisMs: 2000, childAwaitMode: "manual" },
  });
  assert.equal(core.holdHostDoneAlert("t1"), "tb1", "a wait turned on by hand also holds the alert");

  // Every held alert is announced exactly once, and only held alerts are announced.
  const doneNotes = () =>
    host.notifications.filter((n) => n?.keep?.tabId === "tb1" && n?.keep?.status === "done").length;
  const step = (patch) => {
    core.mutateState((d) => {
      d.sessions.tb1 = { ...d.sessions.tb1, ...patch };
    });
    core.syncSessionNotices();
    return doneNotes();
  };
  const start = (patch = {}, { hold = true, ageMs = 0, focus = "other" } = {}) => {
    resetHost({ agentStatus: "done", metaOverride: { ...live, children: children(1), ...patch } });
    host.focused = { space: "sp1", tab: focus, pane: focus === "tb1" ? "p1" : "p9" };
    core.syncSessionNotices();
    if (hold) core.rememberHeldDoneAlert("tb1");
    if (ageMs) host.shared.set("keep.heldDoneAlerts", { tb1: Date.now() - ageMs });
    host.notifications.length = 0;
  };
  const held = () => host.shared.get("keep.heldDoneAlerts")?.tb1;

  start();
  assert.equal(step({}), 0, "parent and sub-agents still working: nothing yet");
  assert.equal(step({ awaitingChildrenSince: 2000, isWorkingEffective: true }), 0, "the daemon's wait: still nothing");
  assert.ok(held(), "and the record waits with it");
  assert.equal(
    step({ awaitingChildrenSince: null }),
    0,
    "parent resumes on the same turn (wait hidden): still nothing"
  );
  assert.equal(step({ children: children(0) }), 0, "sub-agents done while the parent works: still nothing");
  assert.equal(step({ isWorkingEffective: false }), 1, "the parent stops too: announced once");
  assert.equal(step({}), 1, "and only once");
  assert.equal(held(), undefined, "the record is gone");

  start();
  step({ awaitingChildrenSince: 2000 });
  assert.equal(
    step({ awaitingChildrenSince: null, isWorkingEffective: false, children: children(0) }),
    1,
    "the wait releasing announces once"
  );

  start({ isWorkingEffective: false });
  assert.equal(step({}), 0, "parent stopped but sub-agents still inside the daemon's window: wait");
  const recheckAt = core.syncSessionNotices();
  assert.ok(
    typeof recheckAt === "number" && recheckAt > Date.now() && recheckAt <= Date.now() + 6500,
    "and the caller is told when to sync again"
  );
  start({ isWorkingEffective: false }, { ageMs: 60_000 });
  assert.equal(step({}), 1, "no wait after the window: announce rather than stay silent");
  start({}, { ageMs: 60_000 });
  assert.equal(step({ children: children(0) }), 0, "a parent still working past the window is kept");
  assert.ok(held(), "until it stops");

  start({}, { focus: "tb1" });
  assert.equal(
    step({ isWorkingEffective: false, children: children(0) }),
    1,
    "the open tab still gets the replacement"
  );

  start({ awaitingChildrenSince: 1000 }, { hold: false });
  assert.equal(
    step({ awaitingChildrenSince: null, isWorkingEffective: false, children: children(0) }),
    0,
    "a wait whose host toast showed posts nothing more"
  );

  start();
  assert.equal(
    step({ shelf: "settled", isWorkingEffective: false, children: children(0) }),
    0,
    "settling drops the record quietly"
  );
  assert.equal(held(), undefined);
}

// B2b: diffSessionNotices wake.seq deduplication across 1A masking & explicit dismissWoke
{
  const wSeq1 = { seq: 11, origin: { kind: "timer_expired", snoozedAt: 1000, untilMs: 5000 }, wokeAtMs: 5000 };
  const wSeq2 = { seq: 12, origin: { kind: "timer_expired", snoozedAt: 6000, untilMs: 9000 }, wokeAtMs: 9000 };
  const sSnoozed = mkSessionView({ id: "tb1", shelf: "snoozed", snoozedUntil: 5000 });
  const sWoke1 = mkSessionView({
    id: "tb1",
    shelf: "active",
    wake: wSeq1,
    primaryAttention: { kind: "woke", source: "snooze", urgencyRank: 3, elevatesInActive: true },
  });
  const sMasked = mkSessionView({
    id: "tb1",
    shelf: "active",
    effectiveActivity: "awaiting_input",
    wake: wSeq1,
    primaryAttention: { kind: "awaiting_input", source: "self", urgencyRank: 5, elevatesInActive: true },
  });
  const sWoke2 = mkSessionView({
    id: "tb1",
    shelf: "active",
    wake: wSeq2,
    primaryAttention: { kind: "woke", source: "snooze", urgencyRank: 3, elevatesInActive: true },
  });

  const d0 = core.diffSessionNotices(null, { tb1: sSnoozed });
  assert.equal(d0.notices.length, 0);
  const d1 = core.diffSessionNotices(d0.next, { tb1: sWoke1 });
  assert.deepEqual([...d1.notices.map((n) => n.status)], ["woke"], "snoozed -> woke(seq 11) emits woke toast once");
  const dMasked = core.diffSessionNotices(d1.next, { tb1: sMasked });
  assert.equal(dMasked.notices.length, 0, "blocked mask emits no woke toast and preserves woke seq");
  const dUnmasked = core.diffSessionNotices(dMasked.next, { tb1: sWoke1 });
  assert.equal(dUnmasked.notices.length, 0, "unmasking back to same wake.seq=11 emits zero duplicate woke toast");
  const dResnoozed = core.diffSessionNotices(dUnmasked.next, { tb1: sSnoozed });
  const dSecondWake = core.diffSessionNotices(dResnoozed.next, { tb1: sWoke2 });
  assert.deepEqual(
    [...dSecondWake.notices.map((n) => n.status)],
    ["woke"],
    "new snooze expiry wake.seq=12 emits fresh woke toast"
  );

  // Explicit dismissWoke clears wake & enqueues session.dismiss_woke
  resetHost({
    agentStatus: "idle",
    metaOverride: {
      wake: wSeq1,
      primaryAttention: { kind: "woke", source: "snooze", urgencyRank: 3, elevatesInActive: true },
    },
  });
  host.shared.set("keep.rpcOutbox", []);
  core.dismissWoke("tb1");
  assert.equal(core.getState().sessions.tb1?.wake, null, "dismissWoke optimistically clears wake");
  assert.equal(core.getState().sessions.tb1?.primaryAttention, null);
  assert.equal((host.shared.get("keep.rpcOutbox") || []).filter((e) => e.method === "session.dismiss_woke").length, 1);

  // awaitChildrenThread optimistic intent + resolveSessionView canAwaitChildren / isAwaitingChildren / badge
  resetHost({
    agentStatus: "done",
    metaOverride: {
      shelf: "active",
      residency: "live",
      ownActivity: "completed",
      effectiveActivity: "completed",
      isWorkingEffective: false,
      workingLeftAt: null,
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
        items: [],
      },
    },
  });
  host.shared.set("keep.rpcOutbox", []);
  const beforeAwait = core.resolveSessionView(
    { id: "tb1", space: "sp1", active: true },
    { id: "sp1", folder: "/tmp/p1", name: "p1" },
    core.getState().sessions.tb1,
    core.getSettings(),
    core.getState(),
    [],
    new Map(),
    new Map()
  );
  assert.equal(beforeAwait.canAwaitChildren, true, "done parent with working child can await children");
  assert.equal(beforeAwait.isAwaitingChildren, false);

  core.awaitChildrenThread("tb1", true);
  const midOutbox = host.shared.get("keep.rpcOutbox") || [];
  assert.equal(
    midOutbox.filter((e) => e.method === "session.await_children" && e.params?.awaiting === true).length,
    1,
    "awaitChildrenThread(true) enqueues session.await_children"
  );
  const duringAwait = core.resolveSessionView(
    { id: "tb1", space: "sp1", active: true },
    { id: "sp1", folder: "/tmp/p1", name: "p1" },
    core.getState().sessions.tb1,
    core.getSettings(),
    core.getState(),
    [],
    new Map(),
    new Map()
  );
  assert.equal(duringAwait.isAwaitingChildren, true, "optimistic intent marks isAwaitingChildren=true");
  assert.equal(duringAwait.isWorkingNow, true);
  assert.equal(duringAwait.badge?.id, "awaiting_children", "header badge becomes awaiting_children");
  assert.equal(
    core.threadStateSince(duringAwait),
    duringAwait.workingSince,
    "threadStateSince uses workingSince/awaitingChildrenSince for awaiting_children badge"
  );
  assert.equal(duringAwait.canAwaitChildren, false);

  core.awaitChildrenThread("tb1", false);
  const afterCancel = core.resolveSessionView(
    { id: "tb1", space: "sp1", active: true },
    { id: "sp1", folder: "/tmp/p1", name: "p1" },
    core.getState().sessions.tb1,
    core.getSettings(),
    core.getState(),
    [],
    new Map(),
    new Map()
  );
  assert.equal(afterCancel.isAwaitingChildren, false);
  assert.equal(afterCancel.canAwaitChildren, true);
}

// B3: syncHostChrome memoizes dock badge & window title (zero duplicate host calls on repeat calls)
{
  resetHost({
    agentStatus: "idle",
    metaOverride: {
      title: "Memo Task",
      ownActivity: "working",
      effectiveActivity: "working",
      isWorkingEffective: true,
    },
  });
  core.__sandbox.__keepLastBadge = undefined;
  core.__sandbox.__keepLastWinTitle = undefined;
  host.badges.length = 0;
  host.titles.length = 0;

  const s1 = core.syncHostChrome();
  assert.equal(s1.workingCount, 1);
  assert.equal(s1.blockedCount, 0);
  assert.deepEqual([...host.badges], ["1"]);
  assert.deepEqual([...host.titles], ["Memo Task — repo"]);

  // Repeat call emits zero duplicate setBadge/setWindowTitle calls
  core.syncHostChrome();
  assert.equal(host.badges.length, 1);
  assert.equal(host.titles.length, 1);

  // Blocked priority overrides working count cleanly
  core.mutateState((d) => {
    d.sessions.tb1.ownActivity = "pending_approval";
    d.sessions.tb1.effectiveActivity = "pending_approval";
    d.sessions.tb1.isWorkingEffective = false;
    d.sessions.tb1.primaryAttention = {
      kind: "pending_approval",
      source: "self",
      urgencyRank: 6,
      elevatesInActive: true,
    };
    d.sessions.tb1.title = "Needs OK";
  });
  core.syncHostChrome();
  assert.equal(host.badges.at(-1), "1");
  assert.equal(host.titles.at(-1), "Needs OK — repo");
}

// B4: Zero idle polling timers & clean mod timer provider disposal
{
  resetHost({ agentStatus: "idle" });
  const scheduled = [];
  const unbindToast = uiMod.bindModTimerContext({
    timer: {
      after(ms, _cb) {
        scheduled.push(ms);
      },
    },
  });
  try {
    assert.equal(uiMod.hasActiveModTimerEntries(), true, "active view holds timer entry while mounted");
    core.clearToast();
    scheduled.length = 0;
    core.syncHostChrome();
    assert.equal(scheduled.length, 0, "syncHostChrome schedules zero polling timers when idle");
    core.showToast("Saved", null);
    assert.equal(core.getState().ui.toast?.message, "Saved");
    assert.equal(scheduled.length, 1, "showToast schedules single expiry timer");
    core.clearToast();
    assert.equal(core.getState().ui.toast, null);
  } finally {
    unbindToast();
  }
  assert.equal(uiMod.hasActiveModTimerEntries(), false, "unbinding restores zero active mod timer entries");
}

// B5: snoozeThread/archiveThread emit no duplicate unload; unarchiveThread honors autoResumeOnUnsettle
{
  resetHost({
    agentStatus: "idle",
    metaOverride: { shelf: "active", residency: "live" },
    settingsOverride: {
      workingHysteresisMs: 2000,
      unloadGraceSeconds: 10,
      autoResumeOnUnsettle: true,
    },
  });
  core.snoozeThread("tb1", Date.now() + 60_000);
  core.archiveThread("tb1", true);
  assert.equal(core.getState().sessions.tb1?.shelf, "archived");
  assert.equal(
    core.getState().ui.unloadingByTab?.tb1,
    undefined,
    "snooze/archive delegate unload to daemon without duplicate client unload"
  );

  // Unarchive unloaded thread with autoResumeOnUnsettle=true:
  // Offline enqueues outbox + tab.unsettle without client pane.split; online sends compound RPC.
  host.spaces[0].tabs[0].archived = true;
  host.panes = [
    {
      pane: "p-dorm",
      tab: "tb1",
      mod: "keep-dormant",
      props: { snapshot: { agent: "claude", transcriptId: "s-unarch", transcriptFileExists: true, cwd: "/tmp/repo" } },
    },
  ];
  host.terminals = [];
  host.agents = [];
  host.shared.set("keep.rpcOutbox", []);
  core.mutateState((d) => {
    d.sessions.tb1.residency = "unloaded";
    d.sessions.tb1.shelf = "archived";
    d.sessions.tb1.archivedAt = Date.now() - 5000;
    d.sessions.tb1.snapshot = {
      agent: "claude",
      transcriptId: "s-unarch",
      transcriptFileExists: true,
      cwd: "/tmp/repo",
    };
  });
  host.runs.length = 0;
  const offRet = core.unarchiveThread("tb1");
  assert.equal(offRet, false, "unarchiveThread offline returns false while queuing outbox");
  assert.equal(core.getState().sessions.tb1?.shelf, "active");
  assert.ok(
    host.runs.some((r) => r.cmd === "tab.unsettle" && r.args?.id === "tb1"),
    "unarchiveThread runs tab.unsettle offline"
  );
  assert.equal(
    host.runs.filter((r) => r.cmd === "pane.split").length,
    0,
    "server owns terminal materialization (no client pane.split)"
  );

  // Online unarchiveThread calls compound RPC with resume_if_unloaded: true
  host.shared.delete("keep.rpcOutbox");
  const unarchRpc = [];
  const prevWsB5 = host.wsMockActive;
  const prevHandlerB5 = host.rpcHandler;
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    unarchRpc.push({ method, params });
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: {
          "local-1": {
            head_seq: 1,
            projects: {},
            sessions: {
              tb1: mkSessionView({
                id: "tb1",
                spaceId: host.spaces[0]?.id || "sp1",
                residency: "unloaded",
                shelf: "archived",
                archivedAt: Date.now() - 5000,
              }),
            },
            settings: {},
          },
        },
        peers: [],
      };
    }
    if (method === "session.archive")
      return {
        ok: true,
        resumed: true,
        session: mkSessionView({ id: "tb1", residency: "live", shelf: "active", archivedAt: null }),
      };
    return { ok: true };
  };
  core.startDaemonSync();
  await new Promise((r) => setTimeout(r, 45));
  const onRet = core.unarchiveThread("tb1");
  assert.equal(typeof onRet?.then, "function", "online compound unarchiveThread returns promise");
  assert.equal(await onRet, true);
  assert.ok(
    unarchRpc.some(
      (c) => c.method === "session.archive" && c.params?.archived === false && c.params?.resume_if_unloaded === true
    ),
    "online unarchiveThread emits compound session.archive with resume_if_unloaded=true"
  );
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = prevWsB5;
  host.rpcHandler = prevHandlerB5;
}

console.log("PASS Part B: 5/5 pure outbox, chrome/banner, idle-timer & unarchive lifecycle assertions");

// ---------------------------------------------------------------------------
// Part C: cross-machine portability helpers
// ---------------------------------------------------------------------------
{
  host.appHome = "/Users/tester/.config/herdr-app";
  assert.equal(core.getClaudePluginDir(), "/Users/tester/.config/herdr-app/agent-hooks/claude-plugin");
  host.appHome = "/home/alice/custom-herdr/";
  assert.equal(core.getClaudePluginDir(), "/home/alice/custom-herdr/agent-hooks/claude-plugin");
  host.appHome = "/Users/tester/.config/herdr-app";
}

console.log("PASS Part C: 2/2 cross-machine portability assertions");

// ---------------------------------------------------------------------------
// Part D: persistent projects, anchored popups, cross-platform shortcuts,
//         official logos, and fast directory listing benchmark
// ---------------------------------------------------------------------------
{
  // D1: Persistent projects survive closing last terminal/space
  host.shared.clear();
  host.runs.length = 0;
  host.spaces = [];
  host.panes = [];
  host.terminals = [];
  host.agents = [];
  const p = core.registerProject({ name: "my-repo", folder: "/tmp/my-repo/", machine: null });
  assert.equal(p.folder, "/tmp/my-repo");
  const list1 = core.getAllProjects();
  assert.equal(list1.length, 1);
  assert.equal(list1[0].name, "my-repo");
  assert.equal(list1[0].persisted, true);
  assert.deepEqual([...list1[0].spaceIds], []);

  // Open space -> auto-registered once registered cleanly; close space -> still persists in projects!
  host.spaces = [{ id: "sp-auto", name: "auto-proj", folder: "/tmp/auto-proj", machine: "devbox", tabs: [] }];
  core.registerProject({ name: "auto-proj", folder: "/tmp/auto-proj", machine: "devbox" });
  host.spaces = [];
  const list2 = core.getAllProjects();
  assert.equal(list2.length, 2);
  assert.ok(list2.some((x) => x.name === "auto-proj" && x.machine === "devbox"));

  // Explicitly remove persisted project -> gone
  await core.removeProject(p.key);
  const list3 = core.getAllProjects();
  assert.equal(list3.length, 1);
  assert.ok(!list3.some((x) => x.name === "my-repo"));
  assert.equal(await core.removeProject(p.key, { closeSpaces: true }), false, "a retired key cannot confirm removal");

  // D2: Button-anchored popup placement across resolutions (1280, 1920, 3840)
  assert.equal(core.popupAnchor(null, 256, "right"), undefined);
  assert.deepEqual({ ...core.popupAnchor({ x: 1246, y: 7, width: 24, height: 24 }, 256, "right") }, { x: 1014, y: 35 });
  assert.deepEqual({ ...core.popupAnchor({ x: 1886, y: 7, width: 24, height: 24 }, 256, "right") }, { x: 1654, y: 35 });
  assert.deepEqual({ ...core.popupAnchor({ x: 3806, y: 7, width: 24, height: 24 }, 256, "right") }, { x: 3574, y: 35 });
  assert.deepEqual({ ...core.popupAnchor({ x: 180, y: 40, width: 22, height: 22 }, 260, "left") }, { x: 180, y: 66 });
  // Trigger bounds are window pixels and the host draws the popup `width × zoom` wide at `at` as
  // given, so at zoom 1.25 a right-aligned 244px menu ends on the trigger's right edge.
  {
    const savedZoom = host.settings.zoom;
    host.settings.zoom = 1.25;
    try {
      assert.deepEqual(
        { ...core.popupAnchor({ x: 1000, y: 10, width: 30, height: 30 }, 244, "right") },
        { x: 725, y: 45 }
      );
      assert.deepEqual({ ...core.popupAnchor({ x: 2, y: 2, width: 30, height: 30 }, 244, "left") }, { x: 8, y: 37 });
    } finally {
      host.settings.zoom = savedZoom;
    }
  }

  // D3: Cross-platform shortcuts (prefer layout:keep over global)
  host.keys = [
    { section: "global", keys: "cmd-t", action: "tab.new" },
    { section: "layout:keep", keys: "cmd-shift-n", action: "mod.open:keep-new-thread" },
    { section: "layout:keep", keys: "cmd-b", action: "keep-header.toggle_sidebar" },
  ];
  host.window = {
    platform: "macos",
    titlebar: "none",
    buttons: false,
    maximized: false,
    fullscreen: false,
    active: true,
  };
  assert.equal(core.formatShortcut("mod.open:keep-new-thread"), "⇧⌘N");
  assert.equal(core.titlebarLeftPadding(), 76);
  {
    // 76 window px of traffic lights at zoom 1.3 need 59 script px (58 × 1.3 = 75.4 falls short).
    const savedZoom = host.settings.zoom;
    host.settings.zoom = 1.3;
    try {
      assert.equal(core.titlebarLeftPadding(), 59);
    } finally {
      host.settings.zoom = savedZoom;
    }
  }
  host.window = {
    platform: "macos",
    titlebar: "none",
    buttons: false,
    maximized: false,
    fullscreen: true,
    active: true,
  };
  assert.equal(core.titlebarLeftPadding(), 0);

  host.keys = [
    { section: "layout:keep", keys: "alt-shift-n", action: "mod.open:keep-new-thread" },
    { section: "layout:keep", keys: "alt-shift-b", action: "keep-header.toggle_sidebar" },
  ];
  host.window = {
    platform: "linux",
    titlebar: "none",
    buttons: true,
    maximized: false,
    fullscreen: false,
    active: true,
  };
  assert.equal(core.formatShortcut("mod.open:keep-new-thread"), "Alt+Shift+N");
  assert.equal(core.formatShortcut("keep-header.toggle_sidebar"), "Alt+Shift+B");
  assert.equal(core.titlebarLeftPadding(), 0);
  assert.equal(core.primaryEnterHint(), "Ctrl+↵");

  // D3b: window().visible (herdr-app 0.1.18+): only an explicit false pauses work
  const savedWinD3b = host.window;
  assert.equal(core.isWindowVisible(), true, "Host without window().visible (0.1.17) keeps work running");
  host.window = { ...savedWinD3b, visible: false };
  assert.equal(core.isWindowVisible(), false, "visible: false pauses work");
  host.window = { ...savedWinD3b, visible: true };
  assert.equal(core.isWindowVisible(), true, "visible: true keeps work running");
  host.window = null;
  assert.equal(core.isWindowVisible(), true, "No window (herdr-app check) keeps work running");
  host.window = savedWinD3b;

  // D4: Official agent logo definitions & non-terminal UI scale constants
  assert.equal(core.AGENT_DEFS.claude.tint, true);
  assert.equal(core.AGENT_DEFS.claude.icon, "mods/keep-sidebar/icons/harness-claude.svg");
  assert.equal(core.AGENT_DEFS.claude.color, "#d97757");
  assert.equal(core.AGENT_DEFS.codex.tint, true);
  assert.equal(core.AGENT_DEFS.codex.icon, "mods/keep-sidebar/icons/harness-codex.svg");
  assert.equal(core.AGENT_DEFS.agy.tint, false);
  assert.equal(core.AGENT_DEFS.agy.icon, "mods/keep-sidebar/icons/harness-antigravity.png");
  assert.equal(core.AGENT_DEFS.omp.tint, false);
  assert.equal(core.AGENT_DEFS.omp.icon, "mods/keep-sidebar/icons/harness-omp.png");
  assert.equal(core.AGENT_DEFS.omo.icon, "mods/keep-sidebar/icons/omo-native.svg");
  assert.equal(core.AGENT_DEFS.omo.tint, true);
  assert.equal(core.AGENT_DEFS.omo.tile, undefined);
  assert.equal(core.UI.fsDisplay, 17);
  assert.equal(core.UI.fsTitle, 15);
  assert.equal(core.UI.fsBody, 13);
  assert.equal(core.UI.fsControl, 13);
  assert.equal(core.UI.fsSub, 12);
  assert.equal(core.UI.fsMeta, 11);
  assert.equal(core.UI.fsMicro, 10);
  assert.equal(core.UI.barH, 46);
  assert.equal(core.UI.popupMenuW, 240);
  assert.equal(core.UI.popupSnoozeW, 240);
  assert.equal(core.UI.popupFilterW, 240);
  assert.equal(core.UI.dlgHeadH, 32);
  assert.equal(core.UI.dlgFootH, 32);
  const prevHostSettings = { ...host.settings };
  try {
    host.settings = { ...prevHostSettings, ui_font_size: 15, font_size: 16, font_family: "JetBrains Mono" };
    assert.equal(core.UI.fsDisplay, 19);
    assert.equal(core.UI.fsTitle, 17);
    assert.equal(core.UI.fsBody, 15);
    assert.equal(core.UI.fsControl, 15);
    assert.equal(core.UI.fsSub, 14);
    assert.equal(core.UI.fsMeta, 13);
    assert.equal(core.UI.fsMicro, 12);
    const cf = core.hostCodeFont();
    assert.equal(cf.family, "JetBrains Mono");
    assert.equal(cf.size, 16);
    for (const sz of [9, 10, 11]) {
      host.settings = { ...prevHostSettings, ui_font_size: sz };
      const ramp = [
        core.UI.fsDisplay,
        core.UI.fsTitle,
        core.UI.fsBody,
        core.UI.fsControl,
        core.UI.fsSub,
        core.UI.fsMeta,
        core.UI.fsMicro,
      ];
      for (const v of ramp) assert.ok(Number.isInteger(v), `type ramp token must be integer at base=${sz}`);
      for (let i = 1; i < ramp.length; i++) {
        assert.ok(ramp[i - 1] >= ramp[i], `type ramp must be monotonic at base=${sz}: ${ramp.join(",")}`);
      }
      assert.ok(core.UI.fsSub <= core.UI.fsBody);
      assert.ok(core.UI.fsMicro >= 9);
    }
  } finally {
    host.settings = prevHostSettings;
  }
  assert.equal(core.detectAgentKind("oh-my-openagent"), "omo");
  assert.equal(core.detectAgentKind("oh-my-opencode"), "omo");
  assert.equal(core.detectAgentKind("omo"), "omo");
  assert.equal(core.detectAgentKind("opencode"), "opencode");
  assert.equal(core.detectAgentKind("opencode2"), "opencode");
  assert.equal(core.detectAgentKind("/data/gemini/antigravity"), "agy");
  assert.equal(core.detectAgentKind("gemini"), "gemini");
  assert.equal(core.detectAgentKind("/root/.grok/bin/agent"), "grok");
  assert.equal(core.detectAgentKind("C:\\Users\\alice\\.grok\\bin\\agent.exe"), "grok");
  assert.equal(core.detectAgentKind("cursor-agent"), "cursor");
  assert.equal(core.detectAgentKind("opencode.exe"), "opencode");
  assert.equal(core.detectAgentKind("/usr/local/bin/pig"), "pig");
  assert.equal(core.detectAgentKind("C:\\bin\\pig.exe"), "pig");
  assert.equal(core.detectAgentKind("/home/pi/project/zsh"), null);
  assert.equal(core.cleanHarnessTitle("cursor-agent: fix bug"), "fix bug");
  assert.equal(core.cleanHarnessTitle("kiro-cli: fix bug"), "fix bug");
  assert.equal(core.detectAgentKind("oh-my-pi"), "omp");
  assert.equal(core.detectAgentKind("strategy"), null, "command boundary guard must not misclassify strategy as agy");
  assert.equal(
    core.detectAgentKind("promo-tool"),
    null,
    "command boundary guard must not misclassify promo-tool as omo"
  );

  const agentsCatalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "protocol", "agents.json"), "utf8"));
  const programsKeep = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "programs.keep.json"), "utf8"));
  assert.equal(agentsCatalog.agents.length, 20, "protocol/agents.json must define all 20 official agents");
  assert.deepEqual(
    [...core.AGENT_IDS],
    agentsCatalog.agents.map((a) => a.id),
    "core.AGENT_IDS must match protocol/agents.json order"
  );
  assert.deepEqual(
    [...core.AGENT_PICKER_CHOICES],
    [...agentsCatalog.agents.map((a) => a.id), "shell"],
    "core.AGENT_PICKER_CHOICES must match protocol/agents.json + shell"
  );
  assert.equal(
    JSON.stringify(core.AGENT_SETTINGS_ROWS.map((r) => ({ key: r.key, name: r.name }))),
    JSON.stringify(
      [...agentsCatalog.agents]
        .sort((a, b) => a.settingsOrder - b.settingsOrder)
        .map((a) => ({ key: a.id, name: a.name }))
    ),
    "core.AGENT_SETTINGS_ROWS must match protocol/agents.json settingsOrder"
  );
  for (const a of agentsCatalog.agents) {
    assert.ok(core.AGENT_DEFS[a.id], `AGENT_DEFS missing ${a.id}`);
    assert.equal(core.AGENT_DEFS[a.id].name, a.name);
    assert.equal(core.AGENT_DEFS[a.id].tint, a.tint);
    assert.equal(core.AGENT_DEFS[a.id].color, a.color);
    const relIcon = a.icon.includes(".") ? a.icon : `${a.icon}.svg`;
    const iconFile = path.join(REPO_ROOT, "src", "icons", relIcon);
    assert.ok(fs.existsSync(iconFile), `Missing icon asset ${iconFile} for ${a.id}`);
    if (relIcon.endsWith(".svg")) {
      const svgTxt = fs.readFileSync(iconFile, "utf8");
      assert.ok(svgTxt.includes("<svg") && svgTxt.includes("viewBox="), `${relIcon} must be valid SVG with viewBox`);
      assert.ok(!/<script|<foreignObject/i.test(svgTxt), `${relIcon} must not contain script/foreignObject`);
      if (a.tint) {
        assert.ok(svgTxt.includes("currentColor"), `${relIcon} with tint=true must use currentColor`);
      }
    }
    if (a.program) {
      const { key, order: _ord, ...expectedProg } = a.program;
      assert.equal(
        JSON.stringify(programsKeep.programs[key]),
        JSON.stringify(expectedProg),
        `programs.keep.json parity for ${key}`
      );
    }
  }
  assert.equal(Object.keys(programsKeep.programs).length, 5, "programs.keep.json holds only keep's 5 custom overrides");

  // D5: Fast directory listing over daemon WebSocket RPC on 2,500 files + 10 subdirs
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fast-list-"));
  try {
    for (let i = 0; i < 2500; i++) {
      fs.closeSync(fs.openSync(path.join(tmpRoot, `file-${i}.txt`), "w"));
    }
    for (let i = 0; i < 10; i++) {
      fs.mkdirSync(path.join(tmpRoot, `sub-${i}`));
    }
    fs.mkdirSync(path.join(tmpRoot, "sub-0", ".git"));

    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.dirs") {
        const reqPath = params.path;
        if (!fs.existsSync(reqPath)) {
          return {
            cwd: reqPath,
            isGit: false,
            dirs: [],
            total: 0,
            hasMore: false,
            truncated: false,
            partial: false,
            error: "Directory not found",
          };
        }
        const entries = fs
          .readdirSync(reqPath, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => ({ name: e.name, isGit: fs.existsSync(path.join(reqPath, e.name, ".git")) }));
        return {
          cwd: fs.realpathSync(reqPath),
          isGit: fs.existsSync(path.join(reqPath, ".git")),
          dirs: entries,
          total: entries.length,
          hasMore: false,
          truncated: false,
          partial: false,
          error: null,
        };
      }
      return {};
    };

    const tStart = Date.now();
    const listed = await core.listMachineDirectories(tmpRoot, null, false);
    const elapsed = Date.now() - tStart;
    assert.equal(listed.error, null);
    assert.equal(listed.cwd, fs.realpathSync(tmpRoot));
    assert.equal(listed.dirs.length, 10);
    assert.equal(listed.dirs.find((d) => d.name === "sub-0")?.isGit, true);
    assert.ok(elapsed < 1500, `Expected < 1500ms for 2500-file folder via RPC, took ${elapsed}ms`);

    // Missing subdir must still update cwd to the attempted path on error!
    const badSub = path.join(tmpRoot, "does-not-exist");
    const badRes = await core.listMachineDirectories(badSub, null, false);
    assert.ok(badRes.error);
    assert.equal(badRes.cwd, badSub);

    console.log(`PASS Part D: 6/6 UX, portability & fast-dir RPC assertions (2500 files listed in ${elapsed}ms)`);
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Part E: Zero-Python runtime, daemon FS benchmark (15,000+ entries),
//         3-tier dir/file browsing, popup toggle state machine, & perf
// ---------------------------------------------------------------------------
{
  // E1: Zero-Python runtime audit across built src/*.js, mods/*/main.js, bin/*.sh, agent-hooks/**/*.tmpl
  const runtimeFiles = [
    ...fs
      .readdirSync(path.join(JS_ROOT, "src"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join(JS_ROOT, "src", f)),
    ...fs
      .readdirSync(path.join(JS_ROOT, "mods"))
      .map((m) => path.join(JS_ROOT, "mods", m, "main.js"))
      .filter((p) => fs.existsSync(p)),
    ...fs
      .readdirSync(path.join(REPO_ROOT, "bin"))
      .filter((f) => f.endsWith(".sh"))
      .map((f) => path.join(REPO_ROOT, "bin", f)),
    path.join(REPO_ROOT, "agent-hooks", "claude-plugin", "hooks", "hooks.json.tmpl"),
  ];
  for (const rf of runtimeFiles) {
    const content = fs.readFileSync(rf, "utf8");
    assert.equal(/\bpython3?\b/.test(content), false, `Runtime file must not reference python/python3: ${rf}`);
  }
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "bin", "herdr-hook-json.py")),
    false,
    "herdr-hook-json.py must be deleted"
  );
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "mods", "keep-home")), false, "mods/keep-home must not exist");

  // E2-E4: Legacy native helper deleted, daemon WS RPC pagination/target routing, & schema mismatch detection
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "native")), false, "legacy native/ directory must be deleted");
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "server", "src", "main.rs")),
    true,
    "herdr-keepd Rust daemon must exist"
  );
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "protocol", "schema_version.json")),
    true,
    "protocol/schema_version.json must exist"
  );

  try {
    // Offline fallback returns daemon.offline cleanly
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    const offlineDirs = await core.listMachineDirectories("/tmp", null, false);
    assert.ok(Boolean(offlineDirs.error), "Offline listMachineDirectories surfaces daemon error");

    // Connected local & remote ("devbox") RPC forwarding + pagination
    host.wsMockActive = true;
    const rpcLog = [];
    host.rpcHandler = async (method, params) => {
      rpcLog.push({ method, params });
      if (method === "fs.dirs") {
        if (String(params.path).endsWith("/nope")) {
          return {
            cwd: params.path,
            isGit: false,
            dirs: [],
            total: 0,
            hasMore: false,
            truncated: false,
            partial: false,
            error: "Not found",
          };
        }
        const all = Array.from({ length: 150 }, (_, i) => ({
          name: `sub-${String(i).padStart(3, "0")}`,
          isGit: i < 2,
        }));
        const q = String(params.query || "").toLowerCase();
        const filtered = q ? all.filter((d) => d.name.toLowerCase().includes(q)) : all;
        const off = params.offset || 0;
        const lim = params.limit || 50;
        const slice = filtered.slice(off, off + lim);
        return {
          cwd: params.path,
          isGit: false,
          dirs: slice,
          total: filtered.length,
          hasMore: off + slice.length < filtered.length,
          truncated: false,
          partial: false,
          error: null,
        };
      }
      if (method === "fs.files") {
        const q = String(params.query || "");
        const entries = Array.from({ length: 10 }, (_, i) => `sub-00${i}/`).filter((e) => !q || e.includes(q));
        return { cwd: params.path, entries, total: entries.length, hasMore: false, partial: false, error: null };
      }
      return {};
    };

    const t1Dirs = await core.listMachineDirectories("/srv/bench", null, false, { offset: 0, limit: 40, query: "" });
    assert.equal(t1Dirs.error, null);
    assert.equal(t1Dirs.total, 150);
    assert.equal(t1Dirs.hasMore, true);
    assert.equal(t1Dirs.dirs.length, 40);

    const keepDirs = await core.listMachineDirectories("/srv/bench", "devbox", false, {
      offset: 0,
      limit: 50,
      query: "",
    });
    assert.equal(keepDirs.error, null);
    assert.equal(keepDirs.dirs.find((d) => d.name === "sub-000")?.isGit, true);
    assert.equal(rpcLog.at(-1)?.params?.machine, "devbox", "Remote machine routes via target.machine='devbox'");

    const keepFiles = await core.listMachineFiles("/srv/bench", "devbox", { offset: 0, limit: 10, query: "sub-00" });
    assert.equal(keepFiles.error, null);
    assert.equal(keepFiles.entries.length, 10);
    assert.ok(keepFiles.entries.includes("sub-000/"));

    const spacedFiles = await core.listMachineFiles("/srv/dir ", "devbox", { offset: 0, limit: 10, exactPath: true });
    assert.equal(spacedFiles.error, null);
    assert.equal(
      rpcLog.at(-1)?.params?.path,
      "/srv/dir /.",
      "exactPath preserves trailing whitespace via '/.' wire suffix"
    );
    assert.equal(spacedFiles.cwd, "/srv/dir ", "un-strips '/.' wire suffix from cwd");

    const keepMiss = await core.listMachineDirectories("/srv/bench/nope", "devbox", false);
    assert.ok(keepMiss.error);

    // Schema incompatibility sets keep.daemonStatus.status === 'incompatible'
    core.stopDaemonSync({ disconnect: true });
    host.helloOverride = (msg) => ({
      type: "hello_error",
      id: msg.id,
      code: "server_too_old",
      message: "Upgrade daemon",
      server_schema_range: { min: 0, max: 0 },
      server_version: "0.0.1",
    });
    const incompDirs = await core.listMachineDirectories("/tmp", null, false);
    assert.ok(Boolean(incompDirs.error));
    assert.equal(core.getDaemonStatus().status, "incompatible");
    assert.equal(core.getDaemonStatus().errorCode, "server_too_old");

    // Concurrent KeepClient.connect() reuses single handshake and _enqueueWrite recovers after write failure
    {
      let connectCalls = 0;
      let failFirstWrite = true;
      let sockPush = null;
      const client = new clientMod.KeepClient({
        autoReconnect: false,
        readWsConfig: async () => ({ url: "ws://127.0.0.1:4444/ws", token: "tok" }),
        connectSocket: async () => {
          connectCalls += 1;
          const q = [];
          const w = [];
          let closed = false;
          sockPush = (obj) => {
            const s = JSON.stringify(obj);
            if (w.length > 0) w.shift().resolve(s);
            else q.push(s);
          };
          return {
            write: async (raw) => {
              const msg = JSON.parse(String(raw));
              if (msg.type === "hello") {
                setTimeout(() => {
                  sockPush({
                    type: "welcome",
                    id: msg.id,
                    ok: true,
                    negotiated_schema: 3,
                    server_schema_range: { min: 3, max: 3 },
                    server_version: "0.7.1",
                    local_core_id: "c1",
                    session: "default",
                  });
                }, 15);
                return;
              }
              if (failFirstWrite) {
                failFirstWrite = false;
                throw new Error("transient write failure");
              }
              queueMicrotask(() => sockPush({ type: "res", id: msg.id, ok: true, result: { pong: true } }));
            },
            read: () => {
              if (q.length > 0) return Promise.resolve(q.shift());
              if (closed) return Promise.reject(new Error("closed"));
              return new Promise((resolve, reject) => w.push({ resolve, reject }));
            },
            close: async () => {
              closed = true;
              while (w.length > 0) w.shift().reject(new Error("closed"));
            },
          };
        },
      });
      const [s1, s2] = await Promise.all([client.connect(), client.connect()]);
      assert.equal(connectCalls, 1, "Concurrent connect() calls share a single socket handshake");
      assert.equal(s1.status, "connected");
      assert.equal(s2.status, "connected");
      await assert.rejects(() => client.request("state.snapshot", {}), /transient write failure/);
      const okAfterErr = await client.request("state.snapshot", {});
      assert.deepEqual(okAfterErr, { pong: true }, "_writeChain recovers cleanly after a write rejection");
      await client.disconnect();
    }

    // Delivery boundary: the client marks a request that never reached write() as notSent and never resends
    // a mutation on its own (the caller reports it); a request that settles while still queued is never
    // written later.
    {
      const frames = [];
      const releaseHang = [];
      let sockCount = 0;
      let failConnects = 0;
      const client = new clientMod.KeepClient({
        autoReconnect: false,
        readWsConfig: async () => ({ url: "ws://127.0.0.1:4444/ws", token: "tok" }),
        connectSocket: async () => {
          if (failConnects > 0) {
            failConnects--;
            throw new Error("connection reset");
          }
          const sock = ++sockCount;
          const q = [];
          const w = [];
          let closed = false;
          const push = (obj) => {
            const s = JSON.stringify(obj);
            if (w.length > 0) w.shift().resolve(s);
            else q.push(s);
          };
          return {
            write: async (raw) => {
              const msg = JSON.parse(String(raw));
              if (msg.type === "hello") {
                queueMicrotask(() =>
                  push({
                    type: "welcome",
                    id: msg.id,
                    ok: true,
                    negotiated_schema: 3,
                    server_schema_range: { min: 3, max: 3 },
                    server_version: "0.7.1",
                    local_core_id: "c1",
                    session: "default",
                  })
                );
                return;
              }
              frames.push({ sock, method: msg.method, tab: msg.params?.tab_id ?? null });
              if (msg.method === "hang") {
                await new Promise((resolve) => releaseHang.push(resolve));
              } else if (msg.params?.tab_id === "write-fails") {
                throw new Error("socket closed");
              }
              queueMicrotask(() => push({ type: "res", id: msg.id, ok: true, result: { ok: true } }));
            },
            read: () => {
              if (q.length > 0) return Promise.resolve(q.shift());
              if (closed) return Promise.reject(new Error("closed"));
              return new Promise((resolve, reject) => w.push({ resolve, reject }));
            },
            close: async () => {
              closed = true;
              while (w.length > 0) w.shift().reject(new Error("closed"));
            },
          };
        },
      });
      const settles = (tab) => frames.filter((f) => f.method === "session.settle" && f.tab === tab);
      await client.connect();

      // 1. The socket drops while a Settle waits behind an in-flight write.
      const hung = client.request("hang", {}, { timeoutMs: 60000 }).catch((err) => err);
      const queued = client.request("session.settle", { tab_id: "queued" }, { timeoutMs: 60000 }).catch((err) => err);
      await new Promise((r) => setTimeout(r, 5));
      client._invalidateBrokenSocket(client._ws, new Error("connection reset"));
      const queuedErr = await queued;
      assert.equal(queuedErr?.notSent, true, "a Settle still queued behind a write is unsent");
      assert.equal(settles("queued").length, 0, "the client does not resend an unsent Settle on its own");
      const hungErr = await hung;
      assert.equal(hungErr?.notSent, false, "a request already handed to write() is delivery-unknown");
      assert.equal(frames.filter((f) => f.method === "hang").length, 1, "a written request is never resent");

      // 2. write() itself rejects: the bytes may have reached the daemon. A mutation is not resent; a read
      // is sent once more.
      await client.connect();
      const writeErr = await client.request("session.settle", { tab_id: "write-fails" }).catch((err) => err);
      assert.equal(writeErr?.code, "disconnected");
      assert.equal(writeErr?.notSent, false, "a rejected write() is delivery-unknown, not unsent");
      assert.equal(settles("write-fails").length, 1, "a mutation whose write() rejected is not resent");
      await client.connect();
      await client.request("fs.stat", { tab_id: "write-fails" }).catch((err) => err);
      assert.equal(
        frames.filter((f) => f.method === "fs.stat").length,
        2,
        "a read whose write() rejected is sent once more"
      );

      // 3. A Settle times out while still queued behind a stalled write: unsent, and never written later.
      await client.connect();
      const stalled = client.request("hang", {}, { timeoutMs: 60000 });
      const late = await client.request("session.settle", { tab_id: "late" }, { timeoutMs: 30 }).catch((err) => err);
      assert.equal(late?.code, "timeout");
      assert.equal(late?.notSent, true, "a request that timed out before write() is unsent");
      while (releaseHang.length > 0) releaseHang.shift()();
      assert.deepEqual(await stalled, { ok: true });
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(settles("late").length, 0, "a settled request is never written after its timeout");

      // 4. The socket is gone and the first reconnect fails: a Settle is unsent and not tried again, a read
      // gets one more connection.
      client._invalidateBrokenSocket(client._ws, new Error("connection reset"));
      failConnects = 1;
      const reconnectErr = await client.request("session.settle", { tab_id: "reconnect" }).catch((err) => err);
      assert.equal(reconnectErr?.notSent, true, "a Settle whose reconnect failed is unsent");
      assert.equal(settles("reconnect").length, 0, "a Settle is not sent over a second connection attempt");
      client._invalidateBrokenSocket(client._ws, new Error("connection reset"));
      failConnects = 1;
      const statsBefore = frames.filter((f) => f.method === "fs.stat").length;
      await client.request("fs.stat", { tab_id: "reconnect" });
      assert.equal(
        frames.filter((f) => f.method === "fs.stat").length,
        statsBefore + 1,
        "a read is sent once over a second connection attempt"
      );
      await client.disconnect();
    }

    // Closed KeepClient(autoReconnect:true) never resurrects on stale request() or reconnect()
    {
      const closedClient = new clientMod.KeepClient({
        autoReconnect: true,
        readWsConfig: async () => {
          throw new Error("daemon offline");
        },
      });
      await closedClient.disconnect({ keepReconnectFalse: true });
      await assert.rejects(
        () => closedClient.request("state.snapshot", {}),
        (err) => err?.code === "disconnected"
      );
      assert.equal(closedClient._closed, true, "stale request() preserves _closed");
      assert.equal(closedClient._reconnectTimer, null, "stale request() schedules no retry timer");
      await closedClient.reconnect();
      assert.equal(closedClient._closed, true, "reconnect() on permanently closed client stays closed");
      assert.equal(closedClient._reconnectTimer, null, "reconnect() on closed client schedules no retry timer");
    }

    console.log("PASS Part E2-E4: daemon WS RPC dir/file browsing, remote target routing, & schema mismatch status");
  } finally {
    host.helloOverride = null;
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
  }

  // E5: Popup toggle state machine 6 scenarios
  {
    host.shared.clear();
    host.overlays.length = 0;
    host.closedOverlays.length = 0;

    // 1. Open popup via press + toggle
    const p1 = core.capturePopupTriggerPress("hdr-more", { bounds: { x: 800, y: 10, width: 24, height: 24 } });
    assert.equal(p1.suppressOpen, false);
    assert.equal(
      core.toggleAnchoredPopup({ triggerId: "hdr-more", pressState: p1, mod: "keep-context-menu", width: 280 }),
      true
    );
    assert.equal(host.overlays.length, 1);
    assert.equal(host.overlays[0].spec.frame, "none", "toggleAnchoredPopup uses frameless square popup frame");
    assert.equal(
      host.overlays[0].spec.width,
      280,
      "toggleAnchoredPopup uses exact popup width without shadow gutter padding"
    );
    const ov1 = host.overlays[0].id;
    assert.equal(host.shared.get("keep.activePopup")?.open, true);

    // 2. Click while open (on_mouse_down before View.close) -> closes & suppresses reopen
    const p2 = core.capturePopupTriggerPress("hdr-more", { bounds: { x: 800, y: 10, width: 24, height: 24 } });
    assert.equal(p2.suppressOpen, true);
    assert.ok(host.closedOverlays.includes(ov1));
    assert.equal(
      core.toggleAnchoredPopup({ triggerId: "hdr-more", pressState: p2, mod: "keep-context-menu", width: 280 }),
      false
    );
    assert.equal(host.overlays.length, 1);

    // 3. Reopen, then simulate backdrop dismiss (<280ms) before button press/click -> suppressed!
    const p3 = core.capturePopupTriggerPress("hdr-more", { bounds: { x: 800, y: 10, width: 24, height: 24 } });
    assert.equal(
      core.toggleAnchoredPopup({ triggerId: "hdr-more", pressState: p3, mod: "keep-context-menu", width: 280 }),
      true
    );
    const ov2 = host.overlays[1].id;
    core.markPopupClosed("hdr-more", ov2, "dismiss");
    const p3DismissClick = core.capturePopupTriggerPress("hdr-more", {
      bounds: { x: 800, y: 10, width: 24, height: 24 },
    });
    assert.equal(p3DismissClick.suppressOpen, true);
    assert.equal(
      core.toggleAnchoredPopup({
        triggerId: "hdr-more",
        pressState: p3DismissClick,
        mod: "keep-context-menu",
        width: 280,
      }),
      false
    );
    assert.equal(host.overlays.length, 2);

    // 4. Open, menu item invokes closePopupAction (reason: "action"), immediate click reopens!
    const p4 = core.capturePopupTriggerPress("hdr-more", { bounds: { x: 800, y: 10, width: 24, height: 24 } });
    assert.equal(
      core.toggleAnchoredPopup({ triggerId: "hdr-more", pressState: p4, mod: "keep-context-menu", width: 280 }),
      true
    );
    const ov3 = host.overlays[2].id;
    core.closePopupAction({ triggerId: "hdr-more", overlay: ov3 });
    core.markPopupClosed("hdr-more", ov3, "dismiss"); // View.close after action must NOT overwrite "action"
    const p4Reopen = core.capturePopupTriggerPress("hdr-more", { bounds: { x: 800, y: 10, width: 24, height: 24 } });
    assert.equal(p4Reopen.suppressOpen, false);
    assert.equal(
      core.toggleAnchoredPopup({ triggerId: "hdr-more", pressState: p4Reopen, mod: "keep-context-menu", width: 280 }),
      true
    );

    // 5. Escape calls closePopupAction -> immediate reopen works!
    const ov4 = host.overlays[3].id;
    core.closePopupAction({ triggerId: "hdr-more", overlay: ov4 });
    const p5 = core.capturePopupTriggerPress("hdr-more", { bounds: { x: 800, y: 10, width: 24, height: 24 } });
    assert.equal(
      core.toggleAnchoredPopup({ triggerId: "hdr-more", pressState: p5, mod: "keep-context-menu", width: 280 }),
      true
    );

    // 6. Switching to a different trigger closes previous popup and opens the new one
    const ov5 = host.overlays[4].id;
    const p6 = core.capturePopupTriggerPress("hdr-snooze", { bounds: { x: 740, y: 10, width: 24, height: 24 } });
    assert.equal(p6.suppressOpen, false);
    assert.equal(
      core.toggleAnchoredPopup({
        triggerId: "hdr-snooze",
        pressState: p6,
        mod: "keep-snooze",
        width: core.UI.popupSnoozeW,
      }),
      true
    );
    assert.ok(host.closedOverlays.includes(ov5));
    assert.equal(host.overlays.at(-1).spec.frame, "none");
    assert.equal(host.overlays.at(-1).spec.width, core.UI.popupSnoozeW);
    assert.equal(host.shared.get("keep.activePopup")?.triggerId, "hdr-snooze");
    assert.equal(host.shared.get("keep.activePopup")?.open, true);
  }

  // E6: C() memoization, buildShortcutMap(), shallow mutateState immutability, & refreshGitInfo batch
  {
    const c1 = core.C();
    const c2 = core.C();
    assert.equal(c1, c2, "C() must return memoized palette object reference");
    themeMock.background = "#111111";
    const c3 = core.C();
    assert.notEqual(c3, c1, "C() must invalidate when theme colors change");
    themeMock.background = "#888888";

    host.keys = [
      { section: "global", action: "tab.new", keys: "cmd-t" },
      { section: "layout:keep", action: "tab.new", keys: "cmd-shift-n" },
    ];
    host.window = {
      platform: "macos",
      titlebar: "none",
      buttons: false,
      maximized: false,
      fullscreen: false,
      active: true,
    };
    const shortcut = core.buildShortcutMap();
    assert.equal(typeof shortcut, "function");
    assert.equal(shortcut("tab.new"), "⇧⌘N", "buildShortcutMap prefers layout:keep over global");
    host.keys = [
      { section: "layout:keep", action: "mod.open:keep-new-thread", keys: "cmd-n" },
      { section: "layout:keep", action: "mod.open:keep-new-thread", keys: "cmd-shift-n" },
    ];
    assert.equal(
      core.buildShortcutMap()("mod.open:keep-new-thread"),
      "⌘N",
      "an action with several keys shows the shortest one"
    );

    core.mutateState((d) => {
      d.sessions = {
        a: { id: "a", title: "Alpha" },
        b: { id: "b", title: "Beta" },
      };
    });
    const stBefore = core.getState();
    const bBefore = stBefore.sessions.b;
    const stAfter = core.mutateState((d) => {
      d.sessions.a.title = "Alpha-2";
    });
    assert.equal(stBefore.sessions.a.title, "Alpha", "mutateState must not mutate prior snapshot");
    assert.equal(stAfter.sessions.b.id, bBefore.id);
    assert.equal(stAfter.sessions.b.title, bBefore.title);

    const gitCalls = [];
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      gitCalls.push({ method, params });
      if (method === "git.refresh") return { gitCount: 1, prCount: 0 };
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          snapshot: {
            git_cache: {
              "local::/tmp/repo": {
                cwd: "/tmp/repo",
                isGit: true,
                root: "/tmp/repo",
                commonDir: "/tmp/repo/.git",
                branch: "feat/perf",
                dirty: true,
                aheadCount: 2,
                behindCount: 0,
                checkedAt: Date.now(),
              },
            },
          },
        };
      }
      return {};
    };
    try {
      const gi = await core.refreshGitInfo("/tmp/repo", null, { force: true, deferCommit: true });
      assert.equal(
        gitCalls.filter((c) => c.method === "git.refresh").length,
        1,
        "refreshGitInfo should invoke git.refresh RPC"
      );
      assert.equal(gi.branch, "feat/perf");
      assert.equal(gi.dirty, true);
      assert.equal(gi.aheadCount, 2);
      assert.equal(core.getState().gitCache["local::/tmp/repo"], undefined, "deferCommit skips immediate mutateState");
      core.batchMutateCache({ gitUpdates: { "local::/tmp/repo": gi } });
      assert.equal(core.getState().gitCache["local::/tmp/repo"].branch, "feat/perf");
    } finally {
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});
    }

    // Verify all official harness icon assets exist on disk and OmO SVG uses valid currentColor artwork
    for (const rel of [
      "harness-antigravity.png",
      "harness-omp.png",
      "harness-claude.svg",
      "harness-codex.svg",
      "harness-pi.svg",
      "harness-opencode.svg",
      "harness-cursor.svg",
      "harness-copilot.svg",
      "harness-amp.svg",
      "harness-gemini.svg",
      "harness-grok.svg",
      "harness-crush.svg",
      "harness-dsh-tui.svg",
      "harness-goose.svg",
      "harness-hermes.svg",
      "harness-kimi.svg",
      "harness-kiro.svg",
      "harness-pig.svg",
      "harness-qoder.svg",
      "omo-native.svg",
    ]) {
      const fp = path.join(REPO_ROOT, "src/icons", rel);
      assert.ok(fs.existsSync(fp), `Expected icon asset src/icons/${rel}`);
      assert.ok(fs.statSync(fp).size > 200, `src/icons/${rel} must be non-empty`);
    }
    const omoSvg = fs.readFileSync(path.join(REPO_ROOT, "src/icons/omo-native.svg"), "utf8");
    assert.ok(omoSvg.includes('viewBox="0 0 24 24"'), "src/icons/omo-native.svg must use normalized 24x24 viewBox");
    assert.ok(omoSvg.includes('fill-rule="evenodd"'), "src/icons/omo-native.svg must include fill-rule='evenodd'");
    assert.ok(
      omoSvg.includes('fill="currentColor"'),
      "src/icons/omo-native.svg must use currentColor for svg() tinting"
    );
    assert.ok(omoSvg.length > 1500, "src/icons/omo-native.svg must contain detailed oh-my-openagent artwork");
    assert.ok(!omoSvg.includes("<circle"), "src/icons/omo-native.svg must not be a generic monochrome smiley fallback");
  }

  console.log("PASS Part E: runtime zero-python, 15k benchmark, 3-tier dir/file, popup 6/6, memoization & git batch");
}

// ---------------------------------------------------------------------------
// Part F: Real Herdr Keep Parity — Scratch (No project), Monograms, & 3L/2L Auto
// ---------------------------------------------------------------------------
{
  host.shared.clear();
  assert.equal(core.isScratchFolder("/Users/tester/.herdr/scratch/2026-11-25-foo-abc123"), true);
  assert.equal(core.isScratchFolder("/Users/tester/.keep/scratch/quick-1"), true);
  assert.equal(core.isScratchFolder("/tmp/alpha"), false);

  const scratchSpace = {
    id: "sp-scr",
    name: "No project",
    folder: "/Users/tester/.herdr/scratch/2026-11-25-note-11",
    machine: null,
    tabs: [],
  };
  const effScratch = core.resolveEffectiveProject(scratchSpace, null, "repository");
  assert.equal(effScratch.key, core.SCRATCH_PROJECT_KEY);
  assert.equal(effScratch.name, "No project");
  assert.equal(effScratch.isScratch, true);

  // Scratch space must NOT auto-persist into st.projects
  host.spaces = [scratchSpace];
  host.panes = [];
  host.terminals = [];
  host.agents = [];
  host.shared.set("keep.rpcOutbox", []);
  core.mutateState((d) => {
    d.projects = {};
    d.sessions = {};
  });
  assert.equal(core.registerProject({ name: "scratch", folder: scratchSpace.folder, machine: null }), null);
  assert.deepEqual(Object.keys(core.getState().projects || {}), []);

  assert.equal(core.projectMonogram("demo-app").code, "DA");
  assert.equal(core.projectMonogram("herdr-keep").code, "HK");
  const mt = core.middleTruncate("feat/very-long-branch-name-exceeding-limit", 20);
  assert.ok(mt.length <= 20 && mt.includes("…"));

  // Clean P4 preview parity defaults + compact non-modal New Thread Command Launcher dialog
  assert.equal(core.DEFAULT_SETTINGS.uxHighlightNeedsYou, false);
  host.overlays.length = 0;
  host.closedOverlays.length = 0;
  assert.equal(core.isNewThreadDraftOpen(), false);
  const ovId = core.openNewThreadDialog({ isScratch: true });
  assert.equal(host.overlays.length, 1, "openNewThreadDialog opens compact centered dialog");
  assert.equal(host.overlays[0].spec.mod, "keep-new-thread");
  assert.equal(host.overlays[0].spec.kind, "dialog");
  assert.equal(host.overlays[0].spec.modal, undefined, "keep-new-thread is non-modal dialog");
  assert.equal(host.overlays[0].spec.frame, "none");
  assert.equal(host.overlays[0].spec.width, 1);
  assert.equal(host.overlays[0].spec.height, 1);
  assert.equal(host.overlays[0].spec.props?.isScratch, true);
  core.closeNewThreadDraft(ovId);
  assert.ok(host.closedOverlays.includes(ovId));

  // Worktree canonical identity, non-persistence of worktrees, & /private/tmp macOS deduplication
  const wtSpace = {
    id: "sp-wt-q",
    name: "feat-qa-wt",
    folder: "/Users/tester/.keep-worktrees/repo-alpha/feat-qa-wt",
    machine: null,
    tabs: [],
  };
  const wtGit = {
    isGit: true,
    isWorktree: true,
    root: "/Users/tester/.keep-worktrees/repo-alpha/feat-qa-wt",
    commonDir: "/tmp/keep-live-qa/repo-alpha/.git",
    branch: "feat/qa-wt",
  };
  const wtEff = core.resolveEffectiveProject(wtSpace, wtGit, "repository");
  assert.equal(wtEff.name, "repo-alpha", "Worktree resolves canonical parent repo name");
  assert.equal(wtEff.folder, "/tmp/keep-live-qa/repo-alpha", "Worktree resolves canonical parent repo folder");
  const wtEffNoGit = core.resolveEffectiveProject(wtSpace, null, "repository");
  assert.equal(wtEffNoGit.name, "repo-alpha", "Worktree path infers parent repo name before gitCache resolves");

  host.spaces = [
    { id: "sp-priv", name: "repo-alpha", folder: "/private/tmp/keep-live-qa/repo-alpha", machine: null, tabs: [] },
  ];
  core.mutateState((d) => {
    d.projects = {
      "local::/tmp/keep-live-qa/repo-alpha": {
        key: "local::/tmp/keep-live-qa/repo-alpha",
        name: "repo-alpha",
        folder: "/tmp/keep-live-qa/repo-alpha",
        machine: null,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    d.gitCache = {};
    d.sessions = {};
  });
  const privMerged = core.getAllProjects().filter((p) => !p.isScratch);
  assert.equal(
    privMerged.length,
    1,
    "getAllProjects merges /private/tmp onto canonical /tmp project even with empty gitCache"
  );
  assert.equal(privMerged[0].persisted, true);

  // With gitCache commonDir populated, getAllProjects merges both /private/tmp and worktree onto canonical project
  host.spaces.push(wtSpace);
  core.mutateState((d) => {
    d.gitCache = {
      "local::/private/tmp/keep-live-qa/repo-alpha": {
        isGit: true,
        commonDir: "/tmp/keep-live-qa/repo-alpha/.git",
        root: "/tmp/keep-live-qa/repo-alpha",
      },
      "local::/Users/tester/.keep-worktrees/repo-alpha/feat-qa-wt": wtGit,
    };
  });
  const allProjs = core.getAllProjects().filter((p) => !p.isScratch);
  assert.equal(allProjs.length, 1, "getAllProjects merges /private/tmp and worktree onto canonical repo entry");

  const oldFolder = "/tmp/workspace/old";
  const newFolder = "/tmp/workspace/new";
  for (const groupingMode of ["separate", "repository"]) {
    const aliasProjects = core.getAllProjects(
      {
        projects: { [`local::${newFolder}`]: { key: `local::${newFolder}`, folder: newFolder } },
        gitCache: {
          [`local::${oldFolder}`]: {
            root: "/tmp/workspace",
            canonicalCwd: newFolder,
            commonDir: "/tmp/workspace/.git",
            isGit: true,
          },
        },
      },
      [{ id: "alias-space", name: "Nested workspace", folder: oldFolder }],
      { ...core.getSettings(), sidebarProjectGroupingMode: groupingMode }
    );
    assert.equal(aliasProjects.length, 1, groupingMode);
    assert.equal(aliasProjects[0].persistedKey, `local::${newFolder}`);
    assert.deepEqual([...aliasProjects[0].spaceIds], ["alias-space"]);
  }

  // createNewThread in worktree mode keeps parent repo name instead of branch leaf name
  host.runs.length = 0;
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = true;
  host.rpcHandler = async (method, _params) => {
    if (method === "workspace.prepare_thread") {
      return {
        ok: true,
        folder: "/Users/tester/.keep-worktrees/repo-alpha/feat-qa-wt",
        baseProjectFolder: "/tmp/keep-live-qa/repo-alpha",
        isWorktree: true,
        argv: ["claude", "--plugin-dir", "/Users/tester/.config/herdr-app/agent-hooks/claude-plugin"],
        warning: null,
      };
    }
    return {};
  };
  try {
    await core.createNewThread({
      projectSpaceId: "sp-priv",
      projectName: "repo-alpha",
      folder: "/tmp/keep-live-qa/repo-alpha",
      worktreeMode: "worktree",
      branchName: "feat/qa-wt",
      agentKind: "claude",
    });
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
  }
  const spNewCmd = host.runs.find((c) => c.cmd === "space.new");
  assert.equal(spNewCmd?.args?.name, "repo-alpha", "createNewThread names new worktree space after parent repo");
  assert.equal(core.getState().ui?.lastAgent, "claude", "createNewThread stores lastAgent preference");

  console.log("PASS Part F: Scratch (No project), monogram/middleTruncate, automatic 3L/2L, & inline draft");
}

// ---------------------------------------------------------------------------
// Part G: i18n Parity (EN/KO), Locale Auto-Sync Precedence, & Formatters
// ---------------------------------------------------------------------------
{
  const enKeys = Object.keys(i18nMod.MESSAGES.en).sort();
  const koKeys = Object.keys(i18nMod.MESSAGES.ko).sort();
  assert.deepEqual(koKeys, enKeys, "EN and KO dictionaries must have 100% identical key sets");

  const extractPlaceholders = (str) => [...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of enKeys) {
    const enVal = i18nMod.MESSAGES.en[key];
    const koVal = i18nMod.MESSAGES.ko[key];
    assert.equal(typeof enVal, "string");
    assert.equal(typeof koVal, "string");
    assert.ok(enVal.trim().length > 0, `Empty EN translation for ${key}`);
    assert.ok(koVal.trim().length > 0, `Empty KO translation for ${key}`);
    assert.deepEqual(
      extractPlaceholders(koVal),
      extractPlaceholders(enVal),
      `Placeholder mismatch between EN and KO for ${key}`
    );
  }

  assert.equal(core.normalizeLocale("ko-KR"), "ko");
  assert.equal(core.normalizeLocale("ko_KR.UTF-8"), "ko");
  assert.equal(core.normalizeLocale("en_US.UTF-8"), "en");
  assert.equal(core.normalizeLocale("fr-FR"), null);
  assert.equal(core.normalizeLocale(null), null);

  // Clean slate with language === "system" and no OS/Herdr signals -> deterministic "en"
  host.shared.clear();
  const tmpAppHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-i18n-"));
  const origAppHome = host.appHome;
  const origSettings = host.settings;
  const origExecImpl = host.execImpl;
  const origReadTextFileImpl = host.readTextFileImpl;
  try {
    host.appHome = tmpAppHome;
    host.settings = { font_size: 14, ui_font_size: 13, zoom: 1 };
    host.execImpl = async () => ({ code: 1, stdout: "", stderr: "" });
    host.readTextFileImpl = async (p) => fsp.readFile(p, "utf8").catch(() => null);
    assert.equal(core.getLanguageSetting(), "system");
    assert.equal(await core.detectSystemLocale(), "en");
    assert.equal(core.getActiveLocale(), "en");

    // OS AppleLanguages detection (macOS defaults read)
    host.window = {
      platform: "macos",
      titlebar: "none",
      buttons: false,
      maximized: false,
      fullscreen: false,
      active: true,
    };
    host.execImpl = async (cmd, args) => {
      if (cmd === "defaults" && args.includes("AppleLanguages")) {
        return { code: 0, stdout: '(\n    "ko-KR",\n    "en-US"\n)\n', stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    assert.equal(await core.detectSystemLocale(), "ko");
    assert.equal(core.getActiveLocale(), "ko");

    // Herdr settings.json overrides OS when language === "system"
    fs.writeFileSync(path.join(tmpAppHome, "settings.json"), JSON.stringify({ language: "en", theme_mode: "light" }));
    await core.readHerdrAppearance();
    assert.equal(core.getHerdrHostLanguage(), "en");
    assert.equal(core.getActiveLocale(), "en");

    // Live host.settings().language overrides settings.json and OS
    host.settings = { font_size: 14, ui_font_size: 13, zoom: 1, language: "ko-KR" };
    assert.equal(core.getHerdrHostLanguage(), "ko");
    assert.equal(core.getActiveLocale(), "ko");

    // Explicit user override beats system / Herdr
    core.updateSettings({ language: "en" });
    assert.equal(core.getLanguageSetting(), "en");
    assert.equal(core.getActiveLocale(), "en");

    core.updateSettings({ language: "ko" });
    assert.equal(core.getActiveLocale(), "ko");

    // Korean formatters & badges + preserved "No project" sentinel
    const now = Date.now();
    assert.equal(core.formatDurationCompact(45000), "1분 미만");
    assert.equal(core.formatRelativeAge(now - 45000, "relative", now), "1분 미만");
    assert.equal(core.formatDurationCompact(125000), "2분");
    assert.equal(core.formatDurationCompact(3725000), "1시간 2분");
    assert.equal(core.formatRelativeAge(now - 3600000, "relative", now), "1시간");
    assert.equal(core.formatSinceAge(now - 3600000, "relative", now), "1시간 전");
    assert.equal(core.formatSinceAge(now, "relative", now), "방금 전");
    assert.equal(core.formatSinceAge(now, "24h", now), core.formatRelativeAge(now, "24h", now));
    assert.equal(core.formatTimeLeft(120000), "2분");
    assert.equal(core.getLocalHostLabel(), "이 컴퓨터");

    const tmItem = core.formatSnoozePresetItem({ kind: "at", day: "tomorrow", time: "09:00" }, now, "24h");
    assert.equal(tmItem.label, "내일");
    assert.ok(tmItem.sub.includes("09:00"));

    const scrSp = { id: "sp-ko-scr", name: "No project", folder: "/tmp/s", machine: null, tabs: [] };
    const effKo = core.resolveEffectiveProject(scrSp, null, "repository");
    assert.equal(effKo.isScratch, true);
    assert.equal(effKo.name, "No project");

    const termMap = new Map([["tm-w", { address: "tm-w", status: "working", turn: 1 }]]);
    const agentMap = new Map();
    const clsWork = core.resolveSessionView(
      { id: "tb-w", name: "Working", settled: false },
      { id: "sp-w", name: "repo", folder: "/tmp/repo", tabs: [] },
      null,
      core.getSettings(),
      core.getState(),
      [{ pane: "pw", tab: "tb-w", terminal: "tm-w", status: "working" }],
      termMap,
      agentMap,
      core.C()
    );
    assert.equal(clsWork.badge?.label, "작업 중");

    core.resetSettingKey("language");
    assert.equal(core.getLanguageSetting(), "system");
  } finally {
    host.appHome = origAppHome;
    host.settings = origSettings;
    host.execImpl = origExecImpl;
    host.readTextFileImpl = origReadTextFileImpl;
    host.shared.clear();
    fs.rmSync(tmpAppHome, { recursive: true, force: true });
  }

  console.log(`PASS Part G: i18n parity (${enKeys.length} keys), locale sync precedence, Korean formatters & badges`);
}

// ---------------------------------------------------------------------------
// Part H: Storage Locations (SSD/Custom Paths), Git Clone Parsing, & Worktree-Free Repo Discovery
// ---------------------------------------------------------------------------
{
  // parseGitCloneUrl variants
  assert.deepEqual(
    { ...core.parseGitCloneUrl("https://github.com/org/demo-repo.git") },
    {
      url: "https://github.com/org/demo-repo.git",
      repoName: "demo-repo",
    }
  );
  assert.deepEqual(
    { ...core.parseGitCloneUrl("git@github.com:org/my-tool.git") },
    {
      url: "git@github.com:org/my-tool.git",
      repoName: "my-tool",
    }
  );
  assert.deepEqual(
    { ...core.parseGitCloneUrl("ssh://git@example.com/team/app/") },
    {
      url: "ssh://git@example.com/team/app/",
      repoName: "app",
    }
  );
  assert.deepEqual(
    { ...core.parseGitCloneUrl("file:///tmp/bare-demo.git") },
    {
      url: "file:///tmp/bare-demo.git",
      repoName: "bare-demo",
    }
  );
  assert.equal(core.parseGitCloneUrl("demo-drive"), null);
  assert.equal(core.parseGitCloneUrl("/Volumes/SSD/projects/app"), null);

  // Configurable storage locations (including external SSD local paths vs remote hosts)
  const prevHome = host.home;
  host.home = "/Users/tester";
  try {
    core.updateSettings({
      projectsBaseDir: "/Volumes/FastSSD/repos",
      worktreeBaseDir: "/Volumes/FastSSD/worktrees",
      scratchBaseDir: "/Volumes/FastSSD/scratch",
    });

    assert.equal(core.resolveWorktreeBaseDir(null, "/Users/tester"), "/Volumes/FastSSD/worktrees");
    assert.equal(core.resolveScratchBaseDir(null, "/Users/tester"), "/Volumes/FastSSD/scratch");
    assert.equal(await core.resolveProjectsBaseDir(null, "/Users/tester"), "/Volumes/FastSSD/repos");

    // Local macOS absolute SSD path must NOT be pushed to remote Linux SSH hosts
    assert.equal(core.resolveWorktreeBaseDir("vps", "/home/alice"), "/home/alice/.keep-worktrees");
    assert.equal(core.resolveScratchBaseDir("vps", "/home/alice"), "/home/alice/.herdr/scratch");

    // Tilde custom path applies consistently across both local and remote hosts
    assert.equal(
      core.resolveConfiguredBaseDir("~/ssd-wt", ".keep-worktrees", "vps", "/home/alice"),
      "/home/alice/ssd-wt"
    );

    assert.equal(core.isScratchFolder("/Volumes/FastSSD/scratch/2026-11-25-foo"), true);
    assert.equal(core.isScratchFolder("/Volumes/FastSSD/scratch"), true);
    assert.equal(core.isManagedWorktreePath("/Volumes/FastSSD/worktrees"), true);
    assert.equal(core.isManagedWorktreePath("/Volumes/FastSSD/worktrees/app-x/feat-1"), true);
    const customWtEff = core.resolveEffectiveProject(
      { id: "sp-ssd-wt", name: "feat-1", folder: "/Volumes/FastSSD/worktrees/app-x/feat-1", machine: null, tabs: [] },
      null,
      "repository"
    );
    assert.equal(
      customWtEff.name,
      "app-x",
      "extractWorktreeRepoName infers parent repo under custom SSD worktreeBaseDir"
    );

    // createNewThread delegates workspace creation to daemon workspace.prepare_thread RPC
    host.runs.length = 0;
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "workspace.prepare_thread") {
        if (params.is_scratch) {
          return {
            ok: true,
            folder: "/Volumes/FastSSD/scratch/keep-note",
            baseProjectFolder: "",
            isWorktree: false,
            argv: null,
            warning: null,
          };
        }
        return {
          ok: true,
          folder: "/Volumes/FastSSD/worktrees/app-x/feat-ssd",
          baseProjectFolder: "/Volumes/FastSSD/repos/app-x",
          isWorktree: true,
          argv: ["claude", "--plugin-dir", "/Users/tester/.config/herdr-app/agent-hooks/claude-plugin"],
          warning: null,
        };
      }
      return {};
    };
    await core.createNewThread({
      projectName: "app-x",
      folder: "/Volumes/FastSSD/repos/app-x",
      worktreeMode: "worktree",
      branchName: "feat/ssd",
      agentKind: "claude",
    });
    const wtAddCall = host.runs.find((c) => c.cmd === "space.new");
    assert.equal(
      wtAddCall?.args?.folder,
      "/Volumes/FastSSD/worktrees/app-x/feat-ssd",
      "createNewThread places new worktree under worktreeBaseDir"
    );

    host.runs.length = 0;
    await core.createNewThread({ isScratch: true, agentKind: "shell", name: "note" });
    const scrAddCall = host.runs.find((c) => c.cmd === "space.new");
    assert.ok(
      scrAddCall?.args?.folder?.startsWith("/Volumes/FastSSD/scratch/"),
      "createNewThread places scratch folder under scratchBaseDir"
    );

    // A failed preparation launches without it only when the daemon or peer is confirmed unavailable,
    // whatever connection status the launcher had: an unsent request is followed by a read-only
    // probe, and a daemon that answers gets "Not sent"; a request that may have been written gets
    // "Result unknown". A daemon error reply keeps the existing fallback.
    const rpcErr = (code, notSent) =>
      Object.assign(new Error(code), { code, ...(notSent ? { details: { not_sent: true } } : {}) });
    for (const [label, prepareErr, describeErr, expectError] of [
      ["an unsent connector reset", rpcErr("connect_failed", true), null, "Not sent"],
      ["an EOF before welcome", rpcErr("disconnected", true), null, "Not sent"],
      [
        "a written preparation lost with the socket",
        rpcErr("disconnected", false),
        null,
        "No reply. The change may still have gone through.",
      ],
      ["an unreachable target", rpcErr("target_offline", true), null, null],
      ["an unreachable daemon", rpcErr("connect_failed", true), rpcErr("connect_failed", true), null],
      ["a probe that timed out", rpcErr("disconnected", true), rpcErr("timeout", true), "Not sent"],
      ["a probe that was cancelled", rpcErr("disconnected", true), rpcErr("cancelled", true), "Not sent"],
      ["a probe lost after write", rpcErr("disconnected", true), rpcErr("disconnected", false), "Not sent"],
      ["a daemon error reply", rpcErr("rpc_error", false), null, null],
    ]) {
      host.shared.delete?.("keep.daemonStatus");
      host.runs.length = 0;
      host.rpcHandler = async (method) => {
        if (method === "workspace.prepare_thread") throw prepareErr;
        if (method === "protocol.describe" && describeErr) throw describeErr;
        return {};
      };
      const res = await core.createNewThread({ isScratch: true, agentKind: "shell", name: "note" });
      const launched = host.runs.some((c) => c.cmd === "space.new");
      assert.equal(launched, expectError === null, `${label} launches only when nothing reachable failed`);
      assert.equal(res.ok, expectError === null, `${label} returns ok only when it launches`);
      if (expectError) assert.equal(res.error, expectError, `${label} shows ${expectError}`);
    }

    // discoverMachineRepos sends search roots to fs.repos RPC and excludes already-registered repos
    const tmpScan = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-discover-"));
    try {
      const ssdRoot = path.join(tmpScan, "ssd");
      const registeredMain = path.join(ssdRoot, "registered-repo");
      const unregisteredMain = path.join(ssdRoot, "fresh-repo");
      const nestedGroup = path.join(ssdRoot, "org", "nested-repo");
      fs.mkdirSync(ssdRoot, { recursive: true });

      core.updateSettings({ projectsBaseDir: ssdRoot, worktreeBaseDir: "", scratchBaseDir: "" });
      core.mutateState((d) => {
        d.projects = {
          [`local::${registeredMain}`]: {
            key: `local::${registeredMain}`,
            name: "registered-repo",
            folder: registeredMain,
            machine: null,
            createdAt: 1,
            updatedAt: 1,
          },
        };
      });
      host.rpcHandler = async (method, _params) => {
        if (method === "fs.repos") {
          return {
            repos: [
              {
                path: registeredMain,
                displayPath: registeredMain,
                name: "registered-repo",
                branch: "main",
                mtimeMs: 100,
              },
              {
                path: unregisteredMain,
                displayPath: unregisteredMain,
                name: "fresh-repo",
                branch: "main",
                mtimeMs: 90,
              },
              { path: nestedGroup, displayPath: nestedGroup, name: "nested-repo", branch: "main", mtimeMs: 80 },
            ],
          };
        }
        return {};
      };

      const found = await core.discoverMachineRepos(null, { limit: 20 });
      const foundPaths = found.map((r) => core.canonicalComparePath(r.path));
      assert.ok(
        foundPaths.includes(core.canonicalComparePath(unregisteredMain)),
        "discovers unregistered main repo via fs.repos RPC"
      );
      assert.ok(foundPaths.includes(core.canonicalComparePath(nestedGroup)), "discovers nested repo via fs.repos RPC");
      assert.ok(
        !foundPaths.includes(core.canonicalComparePath(registeredMain)),
        "excludes already-registered main repo"
      );

      // Remote resolveMachineHome dedups concurrent fs.stat calls, falls back to "~" on error,
      // does not leak local projectsBaseDir, and propagates warnings/errors via onError
      let statCallsDevbox = 0;
      let lastRemoteRootSpecs = [];
      host.rpcHandler = async (method, params) => {
        if (method === "fs.stat" && params.machine === "devbox") {
          statCallsDevbox += 1;
          await new Promise((r) => setTimeout(r, 10));
          return {
            path: "~",
            expanded: "/home/remote",
            canonical: "/home/remote",
            exists: true,
            isDir: true,
            home: "/home/remote",
          };
        }
        if (method === "fs.stat" && params.machine === "offline-box") {
          throw new Error("target_offline");
        }
        if (method === "fs.repos") {
          lastRemoteRootSpecs = params.root_specs || [];
          if (params.machine === "warn-box") {
            return { repos: [], warnings: ["macOS blocked access to /data (Interrupted system call)"] };
          }
          if (params.machine === "offline-box") {
            throw new Error("Remote peer 'offline-box' is unreachable");
          }
          return { repos: [] };
        }
        return {};
      };
      const [h1, h2] = await Promise.all([core.resolveMachineHome("devbox"), core.resolveMachineHome("devbox")]);
      assert.equal(h1, "/home/remote");
      assert.equal(h2, "/home/remote");
      assert.equal(statCallsDevbox, 1, "Concurrent resolveMachineHome calls share one in-flight fs.stat RPC");
      const localHome = core.getCachedMachineHome(null);
      assert.equal(core.shortFolder(`${localHome}/app`), "~/app");
      assert.equal(core.shortFolder(localHome), "~");
      assert.equal(core.shortFolder(`${localHome}-other/app`), `${localHome}-other/app`);
      assert.equal(
        core.shortFolder("/home/remote/app", "devbox"),
        "~/app",
        "a remote path starts at that machine's home"
      );
      assert.equal(core.shortFolder("/home/remote/app"), "/home/remote/app", "another home stays whole");
      assert.equal(core.shortFolder("/home/x/app", "offline-box"), "/home/x/app", "an unknown home is not guessed");

      assert.equal(
        await core.resolveMachineHome("offline-box"),
        "~",
        "Failed remote resolveMachineHome falls back to '~' instead of '/'"
      );
      assert.equal(
        await core.expandMachinePath("~/my-repo", "offline-box"),
        "~/my-repo",
        "expandMachinePath preserves tilde path when remote home unresolved"
      );

      await core.discoverMachineRepos("devbox", { limit: 20 });
      assert.equal(
        lastRemoteRootSpecs.some((sp) => sp.includes(ssdRoot)),
        false,
        "discoverMachineRepos must not leak local projectsBaseDir onto remote machine without override"
      );

      let capturedWarn = null;
      await core.discoverMachineRepos("warn-box", {
        onError: (msg) => {
          capturedWarn = msg;
        },
      });
      assert.ok(
        String(capturedWarn).includes("macOS blocked access"),
        "discoverMachineRepos passes daemon warnings to onError"
      );

      let capturedOffline = null;
      await core.discoverMachineRepos("offline-box", {
        onError: (msg) => {
          capturedOffline = msg;
        },
      });
      assert.ok(String(capturedOffline).includes("unreachable"), "discoverMachineRepos passes RPC error to onError");
    } finally {
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});
      fs.rmSync(tmpScan, { recursive: true, force: true });
    }
  } finally {
    core.updateSettings({ projectsBaseDir: "", worktreeBaseDir: "", scratchBaseDir: "" });
    host.home = prevHome;
  }

  console.log("PASS Part H: Storage locations (SSD/tilde), Git clone URL parser, & worktree-free repo discovery");
}

// =========================================================================
// Part I: UX v2 Upgrade (Per-Machine Settings, 1x1 Dialogs, Auto-Titles, Remote Dormant, 32-Color OKLCH, No-$HOME)
// =========================================================================
{
  core.mutateState(() => ({
    sessions: {},
    projects: {},
    ui: {},
    cleanup: { lastRun: null, running: false },
    prCache: {},
    gitCache: {},
    machines: [],
  }));
  core.updateSettings({ ...core.DEFAULT_SETTINGS });

  // #01: Per-machine settings isolation + local inheritance + reset
  core.updateSettings({ unloadGraceSeconds: 15, worktreeBaseDir: "" });
  core.updateMachineSettings("devbox", { unloadGraceSeconds: 45, worktreeBaseDir: "/remote/wt" });
  assert.equal(core.getSettings().unloadGraceSeconds, 15, "Local grace setting stays 15");
  assert.equal(core.getMachineSettings("devbox").unloadGraceSeconds, 45, "Remote machine overrides grace to 45");
  assert.equal(core.hasMachineOverride("devbox", "unloadGraceSeconds"), true);
  assert.equal(core.hasMachineOverride(null, "unloadGraceSeconds"), false);
  assert.equal(core.resolveWorktreeBaseDir("devbox", "/home/u"), "/remote/wt");
  assert.equal(core.resolveWorktreeBaseDir(null, "/Users/tester"), "/Users/tester/.keep-worktrees");
  core.resetMachineSettings("devbox");
  assert.equal(core.hasMachineOverride("devbox"), false);
  assert.equal(
    core.getMachineSettings("devbox").unloadGraceSeconds,
    core.DEFAULT_SETTINGS.unloadGraceSeconds,
    "Reset remote falls back to DEFAULT_SETTINGS, isolated from local override"
  );

  // #02: Dialog specs use frame: 'none' + 1x1 and modal: true only on keep-confirm
  host.overlays.length = 0;
  core.openSettingsDialog({ tab: "general" });
  core.openPrsDialog({});
  core.openNewProjectDialog({});
  core.openConfirmDialog({ title: "x" });
  assert.equal(host.overlays[0].spec.frame, "none");
  assert.equal(host.overlays[0].spec.width, 1);
  assert.equal(host.overlays[1].spec.frame, "none");
  assert.equal(host.overlays[2].spec.modal, undefined);
  assert.equal(host.overlays[3].spec.modal, true);
  assert.equal(host.overlays[3].spec.frame, "none");

  // #03: Harness title cleanup, Frame-0 OSC auto-tracking, F2 lock, & resetAutoTitle
  assert.equal(core.cleanHarnessTitle("π > Fix auth bug"), "Fix auth bug");
  assert.equal(core.cleanHarnessTitle("claude: Refactor sidebar"), "Refactor sidebar");
  assert.equal(core.cleanHarnessTitle("⠋ codex · Streaming diffs"), "Streaming diffs");
  assert.equal(core.cleanHarnessTitle("alice@dev:/Users/alice/repo"), "");
  assert.equal(core.cleanHarnessTitle("Thread 1"), "");
  assert.equal(core.cleanHarnessTitle("Claude Code"), "");
  assert.equal(core.cleanHarnessTitle("keep-dormant"), "");
  assert.equal(
    core.cleanHarnessTitle("✓ keep-q7k2m9xd", { cwd: "/Users/tester/.keep-worktrees/web-app/keep-q7k2m9xd" }),
    ""
  );
  assert.equal(
    core.cleanHarnessTitle("π > keep-mwvrcua0", { cwd: "/Users/tester/.keep-worktrees/demo-lb/keep-mwvrcua0" }),
    ""
  );
  assert.equal(
    core.cleanHarnessTitle("✓ Fix login timeout", { cwd: "/Users/tester/.keep-worktrees/web-app/keep-q7k2m9xd" }),
    "Fix login timeout"
  );
  assert.equal(
    core.cleanHarnessTitle("π > demo-drive", {
      cwd: "/Users/tester/dev/demo-drive",
      spaceFolder: "/Users/tester/dev/demo-drive",
    }),
    ""
  );
  assert.equal(
    core.cleanHarnessTitle("⚙ demo-app", { cwd: "/private/workspace/demo-app", spaceFolder: "/workspace/demo-app" }),
    ""
  );
  assert.equal(
    core.cleanHarnessTitle("✓ demo-api", {
      cwd: "/workspace/projects/demo-api",
      spaceFolder: "/workspace/projects/demo-api",
    }),
    ""
  );
  assert.equal(
    core.extractSessionTitleFromPane(
      [{ pane: "p-mod", mod: "keep-dormant", terminal: null, title: "keep-dormant" }],
      new Map()
    ),
    ""
  );
  assert.equal(
    core.cleanHarnessTitle("π > 󰓩 SUBTAB: Fix remote Settle delay", { cwd: "/tmp/app" }),
    "SUBTAB: Fix remote Settle delay"
  );
  assert.equal(
    core.cleanHarnessTitle("⏸ keep-1796809539-a92eed-a92eed", {
      cwd: "/tmp/wt/keep-1796809539-a92eed-a92eed",
    }),
    ""
  );
  assert.equal(core.cleanHarnessTitle("… keep-1796809539-a92eed"), "");
  assert.equal(core.cleanHarnessTitle("!important CSS fix"), "!important CSS fix");
  assert.equal(core.cleanHarnessTitle("keep-project-home"), "keep-project-home");
  assert.equal(
    core.extractSessionTitleFromPane(
      [{ pane: "p-tm", terminal: "term-tm", title: "" }],
      new Map(),
      { cwd: "/tmp/app" },
      new Map([["term-tm", { address: "term-tm", agent_title: "✳ Add OAuth", title: "app" }]])
    ),
    "Add OAuth"
  );
  {
    const prevLang = core.getSettings().language;
    try {
      core.updateSettings({ language: "ko" });
      const spDemo = { id: "sp-u2", name: "demo-app", folder: "/tmp/demo-app" };
      const u2Branch = core.resolveSessionView(
        { id: "tb-u2b", index: 1, name: "" },
        spDemo,
        mkSessionView({ id: "tb-u2b", lastKnownAgent: "claude" }),
        core.getSettings(),
        { sessions: {}, gitCache: { "local::/tmp/demo-app": { branch: "feat/oauth-refresh" } } },
        [{ pane: "p-u2b", tab: "tb-u2b", terminal: "t-u2b" }],
        new Map([["t-u2b", { address: "t-u2b", program: "claude", status: "idle" }]])
      );
      assert.equal(u2Branch.isUntitled, true);
      assert.equal(u2Branch.promotedBranchTitle, true);
      assert.equal(u2Branch.title, "feat/oauth-refresh");
      assert.equal(u2Branch.untitledSubLabel, "제목 없음 · Claude Code");

      const u2AutoSlug = core.resolveSessionView(
        { id: "tb-u2s", index: 2, name: "" },
        spDemo,
        mkSessionView({ id: "tb-u2s", lastKnownAgent: "agy" }),
        core.getSettings(),
        { sessions: {}, gitCache: { "local::/tmp/wt": { branch: "keep/1796809539-a92eed" } } },
        [{ pane: "p-u2s", tab: "tb-u2s", terminal: "t-u2s", cwd: "/tmp/wt" }],
        new Map([["t-u2s", { address: "t-u2s", program: "agy", status: "idle" }]])
      );
      assert.equal(u2AutoSlug.isUntitled, true);
      assert.equal(u2AutoSlug.promotedBranchTitle, false);
      assert.equal(u2AutoSlug.title, "새 Antigravity 세션");

      const u2DormantSnap = core.resolveSessionView(
        { id: "tb-u2d", index: 3, name: "" },
        spDemo,
        mkSessionView({
          id: "tb-u2d",
          residency: "unloaded",
          snapshot: { agent: "omp", title: "π > 󰓩 SUBTAB: Fix unload", cwd: "/tmp/demo-app" },
        }),
        core.getSettings(),
        { sessions: {}, gitCache: {} },
        [{ pane: "p-u2d", tab: "tb-u2d", mod: "keep-dormant" }],
        new Map()
      );
      assert.equal(u2DormantSnap.isUntitled, false);
      assert.equal(u2DormantSnap.title, "SUBTAB: Fix unload");
    } finally {
      core.updateSettings({ language: prevLang || "system" });
    }
  }

  host.spaces = [
    {
      id: "sp-title",
      index: 1,
      name: "alpha",
      folder: "/tmp/alpha",
      machine: null,
      active: true,
      tabs: [{ id: "tb-t1", index: 1, name: "Thread 1", named: true, active: true, settled: false }],
    },
  ];
  // Surrogate-safe cleanHarnessTitle, extractSessionTitleFromPane & resetAutoTitle
  host.panes = [
    {
      pane: "p-t1",
      tab: "tb-t1",
      terminal: "term-t1",
      cwd: "/tmp/alpha",
      program: "claude",
      title: "π > Fix login race",
    },
  ];
  host.terminals = [{ address: "term-t1", status: "idle", turn: 1 }];
  host.agents = [];
  const extractedTitle = core.extractSessionTitleFromPane(host.panes, new Map(), {
    cwd: "/tmp/alpha",
    spaceFolder: "/tmp/alpha",
  });
  assert.equal(extractedTitle, "Fix login race");

  // Long emoji title truncation must never split surrogate pairs
  const emojiTitle = `🚀 ${"😀".repeat(90)}`;
  const truncatedEmojiTitle = core.cleanHarnessTitle(emojiTitle);
  assert.equal([...truncatedEmojiTitle].length, 84);
  assert.equal(
    /[\uD800-\uDBFF]$/.test(truncatedEmojiTitle.slice(0, -1)),
    false,
    "surrogate-safe codePointSlice never leaves lone leading surrogate"
  );

  host.panes[0].title = "claude: Add OAuth PKCE";
  core.mutateState((d) => {
    d.sessions["tb-t1"] = mkSessionView({
      id: "tb-t1",
      spaceId: "sp-t1",
      title: "My Custom Task",
      titleSource: "manual",
      jsonlTitle: "Fallback JSONL",
    });
  });
  core.resetAutoTitle("tb-t1");
  assert.equal(core.getState().sessions["tb-t1"].titleSource, "auto");
  assert.equal(core.getState().sessions["tb-t1"].title, "Add OAuth PKCE", "resetAutoTitle restores live tracking");

  // Daemon WS sync, state.patch event ingestion, dormant pane swap, & local-vs-synced settings split
  const writtenFiles = new Map();
  const prevWriteFile = host.writeTextFileImpl;
  const syncRpcCalls = [];
  host.shared.delete("keep.rpcOutbox");
  core.stopDaemonSync({ disconnect: true });
  await new Promise((r) => setTimeout(r, 10));
  host.wsMockActive = true;
  host.writeTextFileImpl = async (p, c) => {
    writtenFiles.set(p, c);
  };
  host.rpcHandler = async (method, params) => {
    syncRpcCalls.push({ method, params });
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        snapshot: { sessions: {}, projects: {}, git_cache: {}, pr_cache: {}, settings: {} },
        machines: { "local-1": { sessions: {}, projects: {}, git_cache: {}, pr_cache: {}, settings: {} } },
        peers: [],
      };
    }
    return { ok: true };
  };
  try {
    host.spaces = [
      {
        id: "sp-agy-live",
        index: 1,
        name: "web-app",
        folder: "/Users/tester/.keep-worktrees/web-app/keep-q7k2m9xd",
        machine: null,
        active: true,
        tabs: [{ id: "tb-agy-live", index: 1, name: "1", named: false, active: true, settled: false }],
      },
      {
        id: "sp-agy-dorm",
        index: 2,
        name: "infra",
        folder: "/Users/tester/.keep-worktrees/infra/keep-p3h8t5wz",
        machine: null,
        active: false,
        tabs: [{ id: "tb-agy-dorm", index: 1, name: "1", named: false, active: false, settled: true }],
      },
    ];
    host.panes = [
      {
        pane: "p-agy-live",
        tab: "tb-agy-live",
        terminal: "term-agy-live",
        cwd: "/Users/tester/.keep-worktrees/web-app/keep-q7k2m9xd",
        title: "✓ keep-q7k2m9xd",
      },
      {
        pane: "p-agy-dorm",
        tab: "tb-agy-dorm",
        terminal: "term-agy-dorm",
        cwd: "/Users/tester/.keep-worktrees/infra/keep-p3h8t5wz",
        title: "term-dorm",
      },
    ];
    host.terminals = [
      { address: "term-agy-live", status: "idle", turn: 2, labels: {} },
      { address: "term-agy-dorm", status: "idle", turn: 1, labels: {} },
    ];
    host.agents = [{ address: "term-agy-live", app: "antigravity", title: "✓ keep-q7k2m9xd" }];
    host.runs.length = 0;

    const revBeforeStart = core.readStateRev();
    core.startDaemonSync();
    await waitUntil(() => core.getDaemonStatus().status === "connected" && core.readStateRev() > revBeforeStart, {
      label: "startDaemonSync connected & initial snapshot applied",
    });
    assert.equal(core.getDaemonStatus().status, "connected", "startDaemonSync reaches connected status");

    host.pushWsEvent({
      type: "event",
      seq: 1,
      core_id: "local-1",
      event: "session.upserted",
      data: {
        machine: null,
        session: mkSessionView({
          id: "tb-agy-live",
          spaceId: "sp-agy-live",
          title: "Fix login timeout",
          titleSource: "auto",
          snapshot: { agent: "agy", transcriptId: "33333333-4444-4555-8666-777777777777" },
        }),
      },
    });
    host.pushWsEvent({
      type: "event",
      seq: 2,
      core_id: "local-1",
      event: "session.upserted",
      data: {
        machine: null,
        session: mkSessionView({
          id: "tb-agy-dorm",
          spaceId: "sp-agy-dorm",
          title: "Infra apply hangs",
          titleSource: "auto",
          residency: "unloaded",
          shelf: "settled",
          snapshot: {
            agent: "agy",
            transcriptId: "44444444-5555-4666-8777-888888888888",
            cwd: "/Users/tester/.keep-worktrees/infra/keep-p3h8t5wz",
          },
        }),
      },
    });
    await waitUntil(
      () =>
        core.getState().sessions["tb-agy-live"]?.title === "Fix login timeout" &&
        core.getState().sessions["tb-agy-dorm"]?.title === "Infra apply hangs",
      { label: "coalesced session.upserted events applied" }
    );

    assert.equal(core.getState().sessions["tb-agy-live"].title, "Fix login timeout");
    assert.equal(
      core.getState().sessions["tb-agy-live"].snapshot?.transcriptId,
      "33333333-4444-4555-8666-777777777777"
    );
    assert.equal(core.getState().sessions["tb-agy-dorm"].title, "Infra apply hangs");
    assert.equal(
      typeof core.reconcileDormantPanes,
      "undefined",
      "reconcileDormantPanes removed under server-owned dormant architecture"
    );

    // Local view prefs go to keep-local-prefs.json while core settings sync to daemon
    core.updateSettings({ language: "ko", uxCompactRows: true, uxCompactShelfRows: false, unloadGraceSeconds: 45 });
    await waitUntil(
      () =>
        Array.from(writtenFiles.keys()).some((p) => p.endsWith("keep-local-prefs.json")) &&
        syncRpcCalls.some((c) => c.method === "settings.update"),
      { label: "local prefs saved and settings.update synced" }
    );
    const localPrefsEntry = Array.from(writtenFiles.entries()).find(([p]) => p.endsWith("keep-local-prefs.json"));
    assert.ok(localPrefsEntry, "Local view prefs save to keep-local-prefs.json");
    const parsedLocalPrefs = JSON.parse(localPrefsEntry[1]);
    assert.equal(parsedLocalPrefs.language, "ko");
    assert.equal(parsedLocalPrefs.uxCompactRows, true);
    assert.equal(parsedLocalPrefs.uxCompactShelfRows, false);
    assert.ok(
      !syncRpcCalls.some((c) => c.method === "settings.update" && Object.hasOwn(c.params.patch, "uxCompactShelfRows"))
    );
    assert.equal(
      parsedLocalPrefs.unloadGraceSeconds,
      undefined,
      "Core settings must not be persisted into keep-local-prefs.json"
    );
    assert.ok(
      syncRpcCalls.some((c) => c.method === "settings.update"),
      "Core settings sync via settings.update RPC"
    );
  } finally {
    core.updateSettings({ language: "system", uxCompactRows: false, uxCompactShelfRows: true });
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
    host.writeTextFileImpl = prevWriteFile;
  }

  // #04: Remote Dormant tab ID normalization & machine-scoped lookup isolation
  assert.equal(core.normalizeTabId("devbox/tb-r9"), "tb-r9");
  assert.equal(core.normalizeTabId("tb-r9"), "tb-r9");
  assert.equal(
    core.lookupSessionView({ "tb-r9": { id: "tb-r9", machine: null, title: "Local miss" } }, "devbox/tb-r9"),
    null,
    "remote lookup never collides with bare local session"
  );
  assert.equal(
    core.lookupSessionView({ "tb-r9": { id: "tb-r9", machine: "devbox", title: "Remote hit" } }, "devbox/tb-r9")?.title,
    "Remote hit"
  );

  host.runs.length = 0;
  host.spaces = [
    {
      id: "sp-rem",
      index: 1,
      name: "remote-app",
      folder: "/srv/remote-app",
      machine: "devbox",
      active: true,
      tabs: [{ id: "devbox/tb-r9", index: 1, name: "R9", named: true, active: true, settled: false }],
    },
  ];
  host.panes = [{ pane: "devbox/p-r9", tab: "devbox/tb-r9", mod: "keep-dormant", cwd: "/srv/remote-app" }];
  host.terminals = [];
  const offResOk = await core.resumeThread("devbox/tb-r9", {
    cwd: "/srv/remote-app",
    machine: "devbox",
    agent: "codex",
    transcriptId: "cdx-99",
    transcriptFileExists: true,
    secondaryPanes: [{ agent: "shell", cwd: "/srv/remote-app" }],
  });
  assert.equal(offResOk, false, "offline resumeThread fails closed without local pane.split fallback");
  assert.equal(
    host.runs.filter((r) => r.cmd === "pane.split").length,
    0,
    "offline resumeThread emits zero client pane.split commands"
  );

  // Online resumeThread calls session.resume RPC cleanly; server owns pane materialization
  host.runs.length = 0;
  core.stopDaemonSync({ disconnect: true });
  const resumeCalls = [];
  let resumeReplyHistory = null;
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    resumeCalls.push({ method, params });
    if (method === "state.snapshot") {
      return {
        local_core_id: "local-1",
        machines: { "local-1": { head_seq: 1, projects: {}, sessions: {}, settings: {} } },
        peers: [],
      };
    }
    if (method === "session.resume") {
      if (resumeReplyHistory) {
        return {
          resumed: true,
          seq: 2,
          history: resumeReplyHistory,
          session: mkSessionView({ id: "tb-r9", residency: "live" }),
        };
      }
      return {
        resumed: true,
        session: mkSessionView({
          id: "tb-r9",
          spaceId: "sp-rem",
          residency: "live",
          shelf: "active",
          snapshot: { agent: "claude", cwd: "/srv/remote-app" },
        }),
      };
    }
    return { ok: true };
  };
  core.mutateUi((u) => {
    delete u.resumingByTab;
  });
  let snapCalls3465 = 0;
  let notifyCount3465 = 0;
  let notifyAtSnap3465 = 0;
  const origRpc3465 = host.rpcHandler;
  host.rpcHandler = async (method, params) => {
    const res = await origRpc3465(method, params);
    if (method === "state.snapshot") {
      snapCalls3465++;
      notifyAtSnap3465 = notifyCount3465;
    }
    return res;
  };
  core.startDaemonSync({ notify: () => notifyCount3465++ });
  await waitUntil(
    () => core.getDaemonStatus().status === "connected" && snapCalls3465 > 0 && notifyCount3465 > notifyAtSnap3465,
    { label: "online resumeThread daemon connected & initial snapshot synced" }
  );
  const onResOk = await core.resumeThread("devbox/tb-r9", {
    cwd: "/srv/remote-app",
    machine: "devbox",
    agent: "claude",
  });
  assert.equal(onResOk, true, "online resumeThread returns true on daemon session.resume ack");
  assert.ok(
    resumeCalls.some((c) => c.method === "session.resume" && c.params?.machine === "devbox"),
    "online resumeThread dispatches session.resume with machine target"
  );
  assert.equal(
    host.runs.filter((r) => r.cmd === "pane.split").length,
    0,
    "online resumeThread leaves terminal materialization to daemon doc.set CAS"
  );
  // A Resume reply that ran under a peer history the app has since replaced describes a store
  // that is gone. The action stays unknown and the result check decides instead of the reply.
  const notifyBeforeSnap3499 = notifyCount3465;
  host.pushWsEvent({
    type: "event",
    event: "state.snapshot",
    core_id: "dev-core",
    data: {
      snapshot: {
        core_id: "dev-core",
        machine: "devbox",
        head_seq: 5,
        history: "hub-boot:1",
        projects: {},
        sessions: {},
        settings: {},
      },
    },
  });
  await waitUntil(
    () => Boolean(host.shared.get("keep.remoteMachineEffective")?.devbox) || notifyCount3465 > notifyBeforeSnap3499,
    { label: "remote devbox state.snapshot event applied" }
  );
  resumeReplyHistory = "hub-boot:0";
  const staleResOk = await core.resumeThread("devbox/tb-r9", {
    cwd: "/srv/remote-app",
    machine: "devbox",
    agent: "claude",
  });
  assert.equal(staleResOk, false, "a Resume reply from a replaced history is not applied");
  assert.equal(core.getState().ui.checkingResult, true, "the Resume outcome is checked instead");
  resumeReplyHistory = null;
  core.mutateUi((u) => {
    delete u.resumingByTab;
  });
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = false;
  host.rpcHandler = async () => ({});

  // #05: OKLCH 32-color palette non-collision, setProjectColor, & renameProject
  assert.match(core.oklchToHex(0.5, 0.14, 210), /^#[0-9a-f]{6}$/i);
  assert.match(core.oklchToHexSafe(0.62, 0.16, 138), /^#[0-9a-f]{6}$/i);
  assert.equal(core.PROJECT_RING1_COLORS.length, 16);
  assert.equal(core.PROJECT_RING2_COLORS.length, 16);
  assert.equal(core.PROJECT_PALETTE.length, 32);
  assert.equal(core.PROJECT_SIGIL_ICONS.length, 16);
  const pickedSet = [];
  for (let i = 0; i < 32; i++) {
    pickedSet.push(core.pickDistinctProjectColor(pickedSet, `proj-${i}`));
  }
  assert.equal(
    new Set(pickedSet).size,
    32,
    "pickDistinctProjectColor assigns 32 unique OKLCH colors without collision"
  );

  const regA = core.registerProject({ name: "proj-a", folder: "/tmp/proj-a", machine: null });
  core.setProjectColor(regA.key, core.PROJECT_QUICK_SWATCHES[3]);
  assert.equal(core.getState().projects[regA.key].color, core.PROJECT_QUICK_SWATCHES[3]);
  assert.equal(core.getState().projects[regA.key].customColor, true);
  core.renameProject(regA.key, "Proj A Renamed");
  assert.equal(core.getState().projects[regA.key].name, "Proj A Renamed");
  assert.equal(core.getState().projects[regA.key].customName, true);

  // #10: $HOME / Home excluded from Projects -> unified No project & stale $HOME pruned
  assert.equal(core.isHomeFolder("/Users/tester"), true);
  assert.equal(core.isHomeFolder("~"), true);
  assert.equal(core.isHomeFolder("/Users/tester/dev"), false);

  const homeSp = {
    id: "sp-home",
    index: 1,
    name: "tester",
    folder: "/Users/tester",
    machine: null,
    active: true,
    tabs: [{ id: "tb-h1", index: 1, name: "t", named: false, active: true }],
  };
  assert.equal(
    core.resolveEffectiveProject(homeSp, null, "repository").key,
    core.SCRATCH_PROJECT_KEY,
    "Non-git $HOME maps to No project"
  );
  assert.equal(
    core.resolveEffectiveProject(
      homeSp,
      { isGit: true, commonDir: "/Users/tester/.git", root: "/Users/tester" },
      "repository"
    ).isScratch,
    false,
    "Git repo at $HOME remains a project"
  );
  assert.equal(
    core.registerProject({ name: "tester", folder: "/Users/tester", machine: null }),
    null,
    "Refuses auto-registering non-git $HOME"
  );

  // Seed stale local::/Users/tester and verify getAllProjects filters non-git $HOME
  core.mutateState((d) => {
    d.projects["local::/Users/tester"] = {
      key: "local::/Users/tester",
      name: "tester",
      folder: "/Users/tester",
      machine: null,
      createdAt: 1,
      updatedAt: 1,
    };
  });
  host.spaces = [homeSp];
  host.panes = [];
  assert.equal(
    core.getAllProjects().filter((p) => p.folder === "/Users/tester").length,
    0,
    "getAllProjects hides stale non-git $HOME project"
  );

  // Managed worktrees: registerProject rejects them, deleted worktrees merge onto unique parent repo,
  // ambiguous leaf names do not cross-merge, and legacy non-custom worktree rows stay hidden.
  const prevSpacesWt = host.spaces;
  const prevProjectsWt = core.getState().projects;
  const prevGitCacheWt = core.getState().gitCache;
  const prevSettingsWt = core.getSettings().worktreeBaseDir;
  const prevOutboxWt = host.shared.get("keep.rpcOutbox");
  host.shared.delete("keep.rpcOutbox");
  try {
    core.updateSettings({ worktreeBaseDir: "/Volumes/SSD/worktrees" });
    assert.equal(
      core.registerProject({ name: "repo-a", folder: "/Users/tester/.keep-worktrees/repo-a/wt-1", machine: null }),
      null,
      "registerProject rejects default .keep-worktrees path"
    );
    assert.equal(
      core.registerProject({ name: "repo-a", folder: "/Volumes/SSD/worktrees/repo-a/wt-2", machine: null }),
      null,
      "registerProject rejects custom worktreeBaseDir path"
    );
    assert.equal(
      core.registerProject({ name: "worktrees", folder: "/Volumes/SSD/worktrees", machine: null }),
      null,
      "registerProject rejects worktreeBaseDir root itself"
    );
    assert.equal(
      core.isManagedWorktreePath("/data/workspace/cc-lb", { worktreeBaseDir: "/" }),
      false,
      'worktreeBaseDir "/" must not match unrelated workspace paths'
    );
    assert.equal(
      core.isScratchFolder("/private/tmp", { scratchBaseDir: "/private/tmp" }),
      true,
      "isScratchFolder matches exact scratchBaseDir root (/private/tmp)"
    );
    const scratchRootHidden = core.getAllProjects(
      {
        projects: {
          "local::/private/tmp": {
            key: "local::/private/tmp",
            name: "tmp",
            folder: "/private/tmp",
            machine: null,
            createdAt: 1,
            updatedAt: 1,
          },
        },
        gitCache: {},
      },
      [],
      { ...core.getSettings(), scratchBaseDir: "/private/tmp" }
    );
    assert.equal(
      scratchRootHidden.filter((p) => p.folder === "/private/tmp").length,
      0,
      "getAllProjects hides legacy project matching exact scratchBaseDir (/private/tmp)"
    );

    // ~/scratch / ~/worktrees must not false-positive on unrelated subdirectories ending in /scratch or /worktrees
    assert.equal(
      core.isScratchFolder("/Users/alice/dev/app/scratch", { scratchBaseDir: "~/scratch" }),
      false,
      "~/scratch must not match unrelated /Users/alice/dev/app/scratch"
    );
    assert.equal(
      core.isScratchFolder("/Users/alice/scratch", { scratchBaseDir: "~/scratch" }),
      true,
      "~/scratch matches /Users/alice/scratch"
    );
    assert.equal(
      core.isManagedWorktreePath("/Users/alice/dev/app/worktrees/repo/wt-1", { worktreeBaseDir: "~/worktrees" }),
      false,
      "~/worktrees must not match unrelated /Users/alice/dev/app/worktrees/..."
    );

    // Windows drive-root bases ("W:\\", "D:/") preserve trailing "/" and must match descendants
    assert.equal(
      core.isManagedWorktreePath("W:/my-repo/wt-1", { worktreeBaseDir: "W:\\" }),
      true,
      "Windows drive-root worktreeBaseDir matches descendant path"
    );
    assert.equal(
      core.isManagedWorktreePath("W:/", { worktreeBaseDir: "W:\\" }),
      true,
      "Windows drive-root worktreeBaseDir matches root itself"
    );
    assert.equal(
      core.isManagedWorktreePath("D:/my-repo/wt-1", { worktreeBaseDir: "W:\\" }),
      false,
      "Windows drive-root worktreeBaseDir does not match another drive"
    );
    assert.equal(
      core.extractWorktreeRepoName("W:/my-repo/wt-1", { worktreeBaseDir: "W:\\" }),
      "my-repo",
      "extractWorktreeRepoName preserves full repo name under drive-root worktreeBaseDir"
    );
    assert.equal(
      core.isScratchFolder("D:/task-1", { scratchBaseDir: "D:/" }),
      true,
      "Windows drive-root scratchBaseDir matches descendant path"
    );
    assert.equal(
      core.isScratchFolder("C:/task-1", { scratchBaseDir: "D:/" }),
      false,
      "Windows drive-root scratchBaseDir does not match another drive"
    );

    // @peer keep.remoteMachineEffective: getAllProjects/getUnifiedProjects (settings=null) must honor peer bases
    const prevRemoteEff = host.shared.get("keep.remoteMachineEffective");
    const prevMachineHomes = host.shared.get("keep.machineHomes");
    try {
      // Uncached remote peer with /var/home/* tilde base must match & reject unrelated nested paths
      const fedoraSettings = { machineSettings: { fedora: { worktreeBaseDir: "~/worktrees" } } };
      assert.equal(
        core.isManagedWorktreePath("/var/home/alice/worktrees/repo/keep-1", fedoraSettings, "fedora"),
        true,
        "peer ~/worktrees matches /var/home/alice/worktrees/repo/keep-1 even before home is cached"
      );
      assert.equal(
        core.extractWorktreeRepoName("/var/home/alice/worktrees/repo/keep-1", fedoraSettings, "fedora"),
        "repo",
        "peer ~/worktrees extracts repo name under /var/home/*"
      );
      assert.equal(
        core.isManagedWorktreePath("/var/home/alice/dev/app/worktrees/repo/keep-1", fedoraSettings, "fedora"),
        false,
        "peer ~/worktrees rejects unrelated /var/home/alice/dev/app/worktrees/..."
      );

      // Non-standard peer home (/srv/alice) via explicit machineHome or shared keep.machineHomes
      const srvSettings = { machineSettings: { "srv-box": { worktreeBaseDir: "~/worktrees" } } };
      assert.equal(
        core.isManagedWorktreePath("/srv/alice/worktrees/repo/keep-1", srvSettings, "srv-box", "/srv/alice"),
        true,
        "peer ~/worktrees matches /srv/alice when machineHome is provided"
      );
      assert.equal(
        core.extractWorktreeRepoName("/srv/alice/worktrees/repo/keep-1", srvSettings, "srv-box", "/srv/alice"),
        "repo",
        "extractWorktreeRepoName extracts repo name under non-standard /srv/alice home"
      );

      const gpuSettings = { machineSettings: { "gpu-box": { worktreeBaseDir: "~/worktrees" } } };
      host.shared.set("keep.machineHomes", { "gpu-box": "/srv/alice" });
      assert.equal(
        core.isManagedWorktreePath("/Users/tester/worktrees/repo/keep-1", gpuSettings, "gpu-box"),
        false,
        "peer with resolved /srv/alice home must not fall back to local tester home"
      );
      assert.equal(
        core.isManagedWorktreePath("/srv/alice/dev/app/worktrees/repo/keep-1", gpuSettings, "gpu-box"),
        false,
        "peer with resolved /srv/alice home rejects unrelated nested path"
      );

      host.shared.set("keep.remoteMachineEffective", {
        "gpu-box": {
          scratchBaseDir: "/srv/peer-scratch",
          worktreeBaseDir: "~/worktrees",
        },
      });
      host.spaces = [
        { id: "sp-peer-scr", name: "peer-scratch", folder: "/srv/peer-scratch/s1", machine: "gpu-box", tabs: [] },
        { id: "sp-peer-main", name: "peer-repo", folder: "/srv/code/peer-repo", machine: "gpu-box", tabs: [] },
        {
          id: "sp-peer-wt",
          name: "peer-repo",
          folder: "/srv/alice/worktrees/peer-repo/keep-1",
          machine: "gpu-box",
          tabs: [],
        },
      ];
      core.mutateState((d) => {
        d.projects = {};
        d.gitCache = {};
      });
      const peerUnified = core.getUnifiedProjects().filter((p) => !p.isScratch);
      assert.equal(
        peerUnified.length,
        1,
        "@peer scratch is excluded and deleted @peer worktree under ~/worktrees merges onto peer-repo"
      );
      assert.deepEqual([...peerUnified[0].spaceIds].sort(), ["sp-peer-main", "sp-peer-wt"]);

      // Initial startup/snapshot sync with both home caches empty must warm connected peer homes via bounded fs.stat("~") and regroup
      host.shared.delete("keep.machineHomes");
      core.stopDaemonSync({ disconnect: true });
      const prevWsSyncHome = host.wsMockActive;
      const prevRpcHandlerHome = host.rpcHandler;
      const prevSpacesSyncHome = host.spaces;
      const prevSettingsSyncHome = host.shared.get("keep.settings");
      const prevSyncedSettingsSyncHome = host.shared.get("keep.syncedSettings");
      const prevDaemonPeersSyncHome = host.shared.get("keep.daemonPeers");
      const prevDaemonStatusSyncHome = host.shared.get("keep.daemonStatus");
      const prevStateSyncHome = host.shared.get("keep.state");
      const prevStateRevSyncHome = host.shared.get("keep.stateRev");
      const prevOutboxSyncHome = host.shared.get("keep.rpcOutbox");
      const prevActionFlightSyncHome = host.shared.get("keep.rpcActionFlight");
      let resolvePeerHomeRpc = null;
      const fsStatCalls = [];
      let notifyCalls = 0;
      const syncCx = {
        notify: () => {
          notifyCalls += 1;
        },
      };
      try {
        host.shared.delete("keep.remoteMachineEffective");
        host.spaces = [
          { id: "sp-srv-main", name: "peer-repo", folder: "/srv/code/peer-repo", machine: "srv-sync", tabs: [] },
          {
            id: "sp-srv-wt",
            name: "peer-repo",
            folder: "/srv/alice/worktrees/peer-repo/keep-1",
            machine: "srv-sync",
            tabs: [],
          },
        ];
        core.mutateState((d) => {
          d.projects = {};
          d.gitCache = {};
          d.sessions = {};
        });
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "state.snapshot") {
            return {
              local_core_id: "local-1",
              machines: {
                "local-1": { core_id: "local-1", machine: null, head_seq: 1, settings: {} },
                "peer-srv-1": {
                  core_id: "peer-srv-1",
                  machine: "srv-sync",
                  head_seq: 2,
                  settings: { worktreeBaseDir: "~/worktrees" },
                  projects: {
                    "local::/srv/code/peer-repo": {
                      key: "local::/srv/code/peer-repo",
                      name: "peer-repo",
                      folder: "/srv/code/peer-repo",
                      createdAt: 1,
                      updatedAt: 1,
                    },
                  },
                },
              },
              peers: [{ name: "srv-sync", core_id: "peer-srv-1", state: "connected", protocol_mismatch: false }],
            };
          }
          if (method === "fs.stat" && params?.path === "~") {
            fsStatCalls.push({ machine: params?.machine ?? null, path: params?.path });
            return await new Promise((resolve) => {
              resolvePeerHomeRpc = resolve;
            });
          }
          return { ok: true };
        };

        core.startDaemonSync(syncCx);
        await new Promise((r) => setTimeout(r, 45));
        assert.equal(fsStatCalls.length, 1, "initial sync dispatches scoped fs.stat('~') for connected peer");
        assert.deepEqual(fsStatCalls[0], { machine: "srv-sync", path: "~" });
        assert.equal(
          host.shared.get("keep.machineHomes"),
          undefined,
          "machineHomes stays empty until fs.stat resolves"
        );
        assert.equal(
          core.getUnifiedProjects().filter((p) => !p.isScratch).length,
          2,
          "before peer home resolves, uncached /srv/alice worktree stays separate"
        );

        const notifiesBeforeHome = notifyCalls;
        resolvePeerHomeRpc({ home: "/srv/alice", expanded: "/srv/alice", exists: true, isDir: true });
        await new Promise((r) => setTimeout(r, 25));

        assert.equal(
          (host.shared.get("keep.machineHomes") || {})["srv-sync"],
          "/srv/alice",
          "initial sync caches resolved non-standard peer home into shared keep.machineHomes"
        );
        assert.ok(notifyCalls > notifiesBeforeHome, "cx.notify fires after peer home resolves so grouping recomputes");
        const unifiedAfterWarm = core.getUnifiedProjects().filter((p) => !p.isScratch);
        assert.equal(
          unifiedAfterWarm.length,
          1,
          "once peer home /srv/alice resolves, existing peer worktree under ~/worktrees regroups onto peer-repo"
        );
        assert.deepEqual([...unifiedAfterWarm[0].spaceIds].sort(), ["sp-srv-main", "sp-srv-wt"]);
      } finally {
        core.stopDaemonSync({ disconnect: true });
        host.wsMockActive = prevWsSyncHome;
        host.rpcHandler = prevRpcHandlerHome;
        host.spaces = prevSpacesSyncHome;
        for (const [k, v] of [
          ["keep.settings", prevSettingsSyncHome],
          ["keep.syncedSettings", prevSyncedSettingsSyncHome],
          ["keep.daemonPeers", prevDaemonPeersSyncHome],
          ["keep.daemonStatus", prevDaemonStatusSyncHome],
          ["keep.state", prevStateSyncHome],
          ["keep.stateRev", prevStateRevSyncHome],
          ["keep.rpcOutbox", prevOutboxSyncHome],
          ["keep.rpcActionFlight", prevActionFlightSyncHome],
        ]) {
          if (v === undefined) host.shared.delete(k);
          else host.shared.set(k, v);
        }
      }
    } finally {
      if (prevRemoteEff === undefined) host.shared.delete("keep.remoteMachineEffective");
      else host.shared.set("keep.remoteMachineEffective", prevRemoteEff);
      if (prevMachineHomes === undefined) host.shared.delete("keep.machineHomes");
      else host.shared.set("keep.machineHomes", prevMachineHomes);
    }

    const parentFolder = "/data/workspace/cc-lb";
    const deletedWtA = "/Volumes/SSD/worktrees/cc-lb/keep-100";
    const deletedWtB = "/Volumes/SSD/worktrees/cc-lb/keep-200";
    const legacyGhostWt = "/Volumes/SSD/worktrees/cc-lb/keep-legacy";
    host.spaces = [
      { id: "sp-cc-main", name: "cc-lb", folder: parentFolder, machine: null, tabs: [] },
      { id: "sp-cc-wt1", name: "cc-lb", folder: deletedWtA, machine: null, tabs: [] },
      { id: "sp-cc-wt2", name: "cc-lb", folder: deletedWtB, machine: null, tabs: [] },
    ];
    core.mutateState((d) => {
      d.projects = {
        [`local::${parentFolder}`]: {
          key: `local::${parentFolder}`,
          name: "cc-lb",
          folder: parentFolder,
          machine: null,
          createdAt: 1,
          updatedAt: 1,
        },
        [`local::${legacyGhostWt}`]: {
          key: `local::${legacyGhostWt}`,
          name: "cc-lb",
          folder: legacyGhostWt,
          machine: null,
          customName: false,
          customColor: false,
          createdAt: 1,
          updatedAt: 1,
        },
      };
      d.gitCache = {
        [`local::${parentFolder}`]: {
          isGit: true,
          isWorktree: false,
          root: parentFolder,
          commonDir: `${parentFolder}/.git`,
          repoIdentity: "github.com/acme/cc-lb",
        },
        [`local::${deletedWtA}`]: {
          isGit: false,
          isWorktree: false,
          root: deletedWtA,
          commonDir: null,
        },
        [`local::${deletedWtB}`]: {
          isGit: false,
          isWorktree: false,
          root: deletedWtB,
          commonDir: null,
        },
      };
    });

    const mergedWtAll = core.getAllProjects().filter((p) => !p.isScratch);
    assert.equal(mergedWtAll.length, 1, "deleted worktree spaces & legacy ghost merge into unique parent project");
    assert.deepEqual(
      [...mergedWtAll[0].spaceIds].sort(),
      ["sp-cc-main", "sp-cc-wt1", "sp-cc-wt2"],
      "merged parent includes deleted worktree spaceIds"
    );
    const mergedUnified = core.getUnifiedProjects().filter((p) => !p.isScratch);
    assert.equal(mergedUnified.length, 1);
    assert.ok(
      core.findUnifiedProjectByKey("wt:local:cc-lb")?.projectId === mergedUnified[0].projectId,
      "findUnifiedProjectByKey resolves wt: alias to parent unified project"
    );

    // Ambiguous parent leaf names: two different repos both named "dup-repo" stay separate from wt:local:dup-repo
    host.spaces = [
      { id: "sp-dup-1", name: "dup-repo", folder: "/data/a/dup-repo", machine: null, tabs: [] },
      { id: "sp-dup-2", name: "dup-repo", folder: "/data/b/dup-repo", machine: null, tabs: [] },
      { id: "sp-dup-wt1", name: "dup-repo", folder: "/Volumes/SSD/worktrees/dup-repo/keep-1", machine: null, tabs: [] },
      { id: "sp-dup-wt2", name: "dup-repo", folder: "/Volumes/SSD/worktrees/dup-repo/keep-2", machine: null, tabs: [] },
    ];
    core.mutateState((d) => {
      d.projects = {};
      d.gitCache = {};
    });
    const ambigProjs = core.getAllProjects().filter((p) => !p.isScratch);
    assert.equal(
      ambigProjs.length,
      3,
      "ambiguous leaf names group worktrees into single wt: entry without guessing parent"
    );
    const wtOnlyEntry = ambigProjs.find((p) => p.key === "wt:local:dup-repo");
    assert.ok(wtOnlyEntry, "wt:local:dup-repo entry present");
    assert.deepEqual([...wtOnlyEntry.spaceIds].sort(), ["sp-dup-wt1", "sp-dup-wt2"]);

    // createNewThread in local mode from a worktree space must not register the worktree path
    host.runs.length = 0;
    core.mutateState((d) => {
      d.projects = {};
      d.gitCache = {};
    });
    await core.createNewThread({
      projectName: "cc-lb",
      folder: deletedWtA,
      worktreeMode: "local",
    });
    assert.equal(
      Object.keys(core.getState().projects || {}).length,
      0,
      "createNewThread in local mode from managed worktree must not register worktree in st.projects"
    );
  } finally {
    core.updateSettings({ worktreeBaseDir: prevSettingsWt || "" });
    if (prevOutboxWt === undefined) host.shared.delete("keep.rpcOutbox");
    else host.shared.set("keep.rpcOutbox", prevOutboxWt);
    host.spaces = prevSpacesWt;
    core.mutateState((d) => {
      d.projects = prevProjectsWt;
      d.gitCache = prevGitCacheWt;
    });
  }

  // #11: Multi-remote applySingleMachineSnapshot preservation + banner show/hide for not_installed peers
  const prevStripActive = host.layout.children[0].active;
  const prevSpaces11 = host.spaces;
  const prevFocused11 = host.focused;
  try {
    host.shared.delete("keep.rpcOutbox");
    core.stopDaemonSync({ disconnect: true });
    await new Promise((r) => setTimeout(r, 10));
    host.wsMockActive = true;
    host.spaces = [];
    host.panes = [];
    host.terminals = [];
    host.focused = { space: null, tab: null, pane: null };
    host.layout.children[0].active = "sub-tabs";
    const detachCalls = [];
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "session.detach_child") {
        detachCalls.push(params);
        return { detached: true };
      }
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: {
            "local-1": {
              machine: null,
              head_seq: 1,
              projects: {},
              sessions: {
                "tb-local-old": mkSessionView({
                  id: "tb-local-old",
                  spaceId: "sp-l",
                  title: "Old Local",
                  children: { total: 1, items: [{ address: "t-local", machine: "local-hostname" }] },
                  recentFailedChildren: [{ address: "t-failed-local", machine: "local-hostname" }],
                }),
              },
              git_cache: {},
              pr_cache: {},
              settings: {},
            },
            "core-rem-a": {
              machine: "remote-a",
              head_seq: 1,
              projects: {},
              sessions: {
                "tb-ra1": mkSessionView({
                  id: "tb-ra1",
                  spaceId: "sp-ra",
                  machine: "remote-a",
                  title: "Remote A Thread",
                }),
              },
              git_cache: {},
              pr_cache: {},
              settings: {},
            },
            "core-rem-b": {
              machine: "remote-b",
              head_seq: 1,
              projects: {},
              sessions: {
                "tb-rb1": mkSessionView({
                  id: "tb-rb1",
                  spaceId: "sp-rb",
                  machine: "remote-b",
                  title: "Remote B Thread",
                }),
              },
              git_cache: {},
              pr_cache: {},
              settings: {},
            },
          },
          peers: [
            {
              core_id: "core-rem-a",
              name: "remote-a",
              target: "remote-a",
              via: false,
              state: "connected",
              protocol_mismatch: false,
            },
            {
              core_id: "core-rem-b",
              name: "remote-b",
              target: "remote-b",
              via: false,
              state: "connected",
              protocol_mismatch: false,
            },
          ],
        };
      }
      return { ok: true };
    };

    core.startDaemonSync();
    await waitUntil(
      () =>
        core.getState().sessions["tb-local-old"]?.title === "Old Local" &&
        core.getState().sessions["remote-a/tb-ra1"]?.title === "Remote A Thread" &&
        core.getState().sessions["remote-b/tb-rb1"]?.title === "Remote B Thread",
      { label: "multi-remote snapshot loaded" }
    );
    assert.equal(core.getState().sessions["tb-local-old"]?.title, "Old Local");
    assert.equal(core.getState().sessions["remote-a/tb-ra1"]?.title, "Remote A Thread");
    assert.equal(core.getState().sessions["remote-b/tb-rb1"]?.title, "Remote B Thread");
    const localView = core.getSessionView("tb-local-old");
    assert.equal(localView.children.items[0].machine, null);
    assert.equal(localView.recentFailedChildren[0].machine, null);
    assert.equal(core.resolveShownTerminalContext({ tab: "tb-local-old", shown: "t-local" })?.machine, null);

    host.pushWsEvent({
      type: "event",
      core_id: "core-rem-a",
      event: "session.upserted",
      data: {
        machine: "remote-a",
        session: mkSessionView({
          id: "tb-ra1",
          spaceId: "sp-ra",
          machine: "remote-a",
          title: "Remote A Thread",
          children: {
            total: 2,
            items: [{ address: "t5", machine: "remote-hostname", cwd: "/tmp/child" }, { address: "third-core/t6" }],
          },
          recentFailedChildren: [{ address: "t-ended", machine: "remote-hostname" }],
        }),
      },
    });
    await waitUntil(
      () =>
        core.getState().sessions["remote-a/tb-ra1"]?.children?.total === 2 &&
        core.getState().sessions["remote-a/tb-ra1"]?.children?.items?.length === 2,
      {
        label: "remote-a/tb-ra1 initial upsert with 2 children applied",
      }
    );
    // Unsequenced session.upserted with stale lower revision must be ignored (both inside 50ms coalesce burst & across windows)
    host.pushWsEvent({
      type: "event",
      core_id: "core-rem-a",
      event: "session.upserted",
      data: {
        machine: "remote-a",
        session: {
          ...core.getState().sessions["remote-a/tb-ra1"],
          revision: 10,
          shelf: "pinned",
          title: "Rev 10 Title",
        },
      },
    });
    host.pushWsEvent({
      type: "event",
      core_id: "core-rem-a",
      event: "session.upserted",
      data: {
        machine: "remote-a",
        session: {
          ...core.getState().sessions["remote-a/tb-ra1"],
          revision: 8,
          shelf: "active",
          title: "Burst Stale Clobber",
        },
      },
    });
    await waitUntil(() => core.getState().sessions["remote-a/tb-ra1"]?.revision === 10, {
      label: "unsequenced revision 10 applied despite burst rev 8",
    });
    assert.equal(core.getState().sessions["remote-a/tb-ra1"]?.revision, 10);
    assert.equal(core.getState().sessions["remote-a/tb-ra1"]?.shelf, "pinned");
    await new Promise((r) => setTimeout(r, 80));
    host.pushWsEvent({
      type: "event",
      core_id: "core-rem-a",
      event: "session.upserted",
      data: {
        machine: "remote-a",
        session: {
          ...core.getState().sessions["remote-a/tb-ra1"],
          revision: 9,
          shelf: "active",
          title: "Stale Clobber",
        },
      },
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(
      core.getState().sessions["remote-a/tb-ra1"]?.shelf,
      "pinned",
      "unsequenced lower revision must be ignored"
    );
    assert.equal(core.getState().sessions["remote-a/tb-ra1"]?.title, "Rev 10 Title");
    host.pushWsEvent({
      type: "event",
      core_id: "core-rem-a",
      event: "session.upserted",
      data: {
        machine: "remote-a",
        session: {
          ...core.getState().sessions["remote-a/tb-ra1"],
          revision: 11,
          shelf: "active",
          title: "Remote A Thread",
        },
      },
    });
    await waitUntil(() => core.getState().sessions["remote-a/tb-ra1"]?.revision === 11, {
      label: "unsequenced revision 11 applied",
    });
    assert.equal(
      core.getState().sessions["remote-a/tb-ra1"]?.shelf,
      "active",
      "unsequenced higher revision must apply"
    );
    host.panes = [{ tab: "remote-a/tb-ra1", pane: "remote-a/p1", terminal: "remote-a/t1" }];
    host.terminals = [{ address: "t5" }, { address: "remote-a/t5" }];
    const remoteView = core.getSessionView("remote-a/tb-ra1");
    const [remoteChild, thirdCoreChild] = remoteView.children.items;
    assert.equal(remoteChild.machine, "remote-a");
    assert.equal(remoteView.recentFailedChildren[0].machine, "remote-a");
    assert.equal(remoteView.recentFailedChildren[0].address, "remote-a/t-ended");
    core.showSubAgent("remote-a/tb-ra1", remoteChild.address);
    assert.equal(host.runs.at(-1)?.args?.terminal, "remote-a/t5", "remote focus cannot show the colliding local t5");
    assert.equal(remoteChild.wireAddress, "t5");
    assert.equal(thirdCoreChild.machine, core.UNRESOLVED_MACHINE);
    assert.equal(thirdCoreChild.address, "?/remote-a/third-core/t6", "names no terminal of a third-core here");
    assert.equal(core.showSubAgent("remote-a/tb-ra1", thirdCoreChild.address), false);

    const parentSpace = {
      id: "remote-a/sp-ra",
      machine: "remote-a",
      folder: "/tmp/parent",
      tabs: [{ id: "remote-a/tb-ra1" }],
    };
    const localDecoy = { id: "sp-decoy", machine: null, folder: "/tmp/child", tabs: [] };
    host.spaces = [
      parentSpace,
      localDecoy,
      { id: "remote-a/sp-child", machine: "remote-a", folder: "/tmp/child/", tabs: [] },
    ];
    assert.equal(await core.detachChild("remote-a/tb-ra1", remoteChild.address), true);
    assert.equal(detachCalls[0]?.space_id, "remote-a/sp-child");
    assert.equal(detachCalls[0]?.tab_id, "tb-ra1");
    assert.equal(detachCalls[0]?.address, "t5");

    for (const parentFolder of ["/tmp/child", "/tmp/parent"]) {
      host.spaces = [{ ...parentSpace, folder: parentFolder }, localDecoy];
      host.runs.length = 0;
      assert.equal(await core.detachChild("remote-a/tb-ra1", remoteChild.address), true);
      assert.deepEqual(JSON.parse(JSON.stringify(host.runs.at(-1))), {
        cmd: "terminal.keep",
        args: { terminal: "remote-a/t5", place: "tab" },
      });
    }
    assert.equal(detachCalls.length, 1, "same-space and unresolved detach use native Keep as Tab");

    // #23: Re-attach selects the parent before the daemon drops the child tab, so
    // herdr-app never falls back to an unrelated tab; a failed re-attach returns to the child.
    host.pushWsEvent({
      type: "event",
      core_id: "core-rem-a",
      event: "session.upserted",
      data: {
        machine: "remote-a",
        session: mkSessionView({ id: "tb-rchild", machine: "remote-a", detachedFromTab: "tb-ra1" }),
      },
    });
    await waitUntil(() => Boolean(core.getState().sessions["remote-a/tb-rchild"]), {
      label: "detached child session tb-rchild applied",
    });
    const reattachOrder = [];
    const prevRpc = host.rpcHandler;
    const prevFocusedRa = host.focused;
    let reattachFails = false;
    // What the user selects while the RPC is in flight; null keeps herdr-app on the last tab.select.
    let switchTo = null;
    host.spaces = [
      { id: "remote-a/sp-a", machine: "remote-a", tabs: [{ id: "remote-a/tb-ra1" }, { id: "remote-a/tb-rchild" }] },
    ];
    host.rpcHandler = async (method, params) => {
      if (method === "session.reattach_child") {
        const selected = host.runs.filter((r) => r.cmd === "tab.select").at(-1)?.args?.id;
        reattachOrder.push({ rpc: params.tab_id, selected });
        host.focused = { space: "remote-a/sp-a", tab: switchTo || selected || host.focused?.tab, pane: null };
        if (reattachFails) throw new Error("parent closed");
        return { reattached: true };
      }
      return prevRpc(method, params);
    };
    host.runs.length = 0;
    assert.equal(await core.reattachThread("remote-a/tb-rchild"), true);
    assert.deepEqual(
      reattachOrder,
      [{ rpc: "tb-rchild", selected: "remote-a/tb-ra1" }],
      "parent selected before removal"
    );
    reattachFails = true;
    host.runs.length = 0;
    await assert.rejects(core.reattachThread("remote-a/tb-rchild"), /parent closed/);
    assert.deepEqual(
      host.runs.filter((r) => r.cmd === "tab.select").map((r) => r.args.id),
      ["remote-a/tb-ra1", "remote-a/tb-rchild"],
      "failed re-attach goes back to the child tab"
    );
    // The sync owner running a delegated re-attach restores the child too (the caller pre-selected the parent).
    host.runs.length = 0;
    host.focused = { space: "remote-a/sp-a", tab: "remote-a/tb-ra1", pane: null };
    await assert.rejects(core.reattachThread("remote-a/tb-rchild", { _delegatedFromUi: true }), /parent closed/);
    assert.deepEqual(
      host.runs.filter((r) => r.cmd === "tab.select").map((r) => r.args.id),
      ["remote-a/tb-rchild"],
      "delegated runner does not pre-select, but restores the child on failure"
    );
    // A tab the user picked while the RPC was pending wins over the rollback.
    switchTo = "remote-a/tb-other";
    host.runs.length = 0;
    await assert.rejects(core.reattachThread("remote-a/tb-rchild"), /parent closed/);
    assert.deepEqual(
      host.runs.filter((r) => r.cmd === "tab.select").map((r) => r.args.id),
      ["remote-a/tb-ra1"],
      "failed re-attach keeps a newer selection"
    );
    // A child tab that is already gone is not selected again.
    switchTo = null;
    host.spaces = [{ id: "remote-a/sp-a", machine: "remote-a", tabs: [{ id: "remote-a/tb-ra1" }] }];
    host.runs.length = 0;
    await assert.rejects(core.reattachThread("remote-a/tb-rchild"), /parent closed/);
    assert.deepEqual(
      host.runs.filter((r) => r.cmd === "tab.select").map((r) => r.args.id),
      ["remote-a/tb-ra1"],
      "failed re-attach does not select a closed child tab"
    );
    host.focused = prevFocusedRa;
    host.rpcHandler = prevRpc;
    host.spaces = [];
    host.panes = [];
    host.terminals = [];

    // A child runs where its own address says, whatever machine its thread is on.
    {
      const childCases = [
        // [thread machine, child on the wire, machine, address]
        [null, { address: "t1", machine: "local-hostname" }, null, "t1"],
        [null, { address: "remote-a/t7", machine: "remote-a", coreId: "core-rem-a" }, "remote-a", "remote-a/t7"],
        [null, { address: "remote-a/t8", machine: "local-hostname" }, "remote-a", "remote-a/t8"],
        ["remote-a", { address: "t5", machine: "remote-a" }, "remote-a", "remote-a/t5"],
        // remote-a names machines its own way: "gpu" is remote-b here, "desk" is this machine.
        ["remote-a", { address: "gpu/t6", machine: "gpu", coreId: "core-rem-b" }, "remote-b", "remote-b/t6"],
        ["remote-a", { address: "desk/t5", machine: "desk", coreId: "local-1" }, null, "t5"],
        // Core uses the id itself for a machine that dialed in and has no name of its own.
        ["remote-a", { address: "local-1/t9" }, null, "t9"],
        ["remote-a", { address: "core-rem-b/t9" }, "remote-b", "remote-b/t9"],
        // Another Core's name is no name here, also when a machine here has it.
        ["remote-a", { address: "remote-b/t7", machine: "remote-b", coreId: "core-x" }, "?", "?/remote-a/remote-b/t7"],
        ["remote-a", { address: "remote-b/t8", machine: "remote-b" }, "?", "?/remote-a/remote-b/t8"],
        // This machine's own Core gives the name, so it holds without an entry in the peer list.
        [null, { address: "visitor/t9", machine: "visitor", coreId: "core-visitor" }, "visitor", "visitor/t9"],
      ];
      const wireChildren = (machine) =>
        childCases.filter((row) => row[0] === machine).map((row) => ({ termState: "running", ...row[1] }));
      const upsert = (machine, session) =>
        host.pushWsEvent({
          type: "event",
          core_id: machine ? "core-rem-a" : "local-1",
          event: "session.upserted",
          data: { machine, session: mkSessionView(session) },
        });
      const localItems = wireChildren(null);
      const peerItems = wireChildren("remote-a");
      peerItems[2].cwd = "/tmp/on-desk";
      const attention = (childAddress) => ({ kind: "pending_approval", source: "child", urgencyRank: 6, childAddress });
      upsert(null, {
        id: "tb-own",
        children: { total: localItems.length, items: localItems },
        recentFailedChildren: [localItems[1]],
        primaryAttention: attention("remote-a/t7"),
      });
      upsert("remote-a", {
        id: "tb-own",
        children: { total: peerItems.length, items: peerItems },
        recentFailedChildren: [peerItems[1]],
        primaryAttention: attention("desk/t5"),
      });
      await waitUntil(
        () => core.getSessionView("tb-own")?.children?.total && core.getSessionView("remote-a/tb-own")?.children?.total,
        { label: "threads with children on several machines" }
      );
      for (const machine of [null, "remote-a"]) {
        const view = core.getSessionView(machine ? "remote-a/tb-own" : "tb-own");
        assert.deepEqual(
          JSON.parse(JSON.stringify(view.children.items.map((c) => [c.machine, c.address, c.wireAddress]))),
          childCases.filter((row) => row[0] === machine).map((row) => [row[2], row[3], row[1].address])
        );
      }
      const peerView = core.getSessionView("remote-a/tb-own");
      assert.equal(core.getSessionView("tb-own").recentFailedChildren[0].machine, "remote-a");
      assert.equal(core.getSessionView("tb-own").primaryAttention.childAddress, "remote-a/t7");
      assert.equal(peerView.recentFailedChildren[0].address, "remote-b/t6");
      assert.equal(peerView.primaryAttention.childAddress, "t5", "attention names the child as this app does");

      assert.equal(core.resolveShownTerminalContext({ tab: "tb-own", shown: "remote-a/t7" })?.machine, "remote-a");
      assert.equal(core.resolveShownTerminalContext({ tab: "remote-a/tb-own", shown: "t5" })?.machine, null);

      // RPCs go to the thread's daemon, with the address that daemon sent.
      const killCalls = [];
      host.rpcHandler = async (method, params) => {
        if (method === "session.kill_child") killCalls.push([params.machine ?? null, params.tab_id, params.address]);
        return prevRpc(method, params);
      };
      await core.killChild("tb-own", "remote-a/t7");
      await core.killChild("remote-a/tb-own", "remote-b/t6");
      await core.killChild("remote-a/tb-own", "t5");
      await core.killChild("remote-a/tb-own", "remote-a/t5");
      assert.deepEqual(killCalls, [
        [null, "tb-own", "remote-a/t7"],
        ["remote-a", "tb-own", "gpu/t6"],
        ["remote-a", "tb-own", "desk/t5"],
        ["remote-a", "tb-own", "t5"],
      ]);

      host.spaces = [
        { id: "remote-a/sp-a", machine: "remote-a", folder: "/tmp/parent", tabs: [{ id: "remote-a/tb-own" }] },
        { id: "remote-a/sp-decoy", machine: "remote-a", folder: "/tmp/on-desk", tabs: [] },
        { id: "sp-desk", machine: null, folder: "/tmp/on-desk", tabs: [] },
      ];
      host.panes = [{ tab: "remote-a/tb-own", pane: "remote-a/p1", terminal: "remote-a/t1" }];
      host.terminals = [{ address: "t5" }, { address: "remote-a/t5" }];
      core.showSubAgent("remote-a/tb-own", "t5");
      assert.equal(host.runs.at(-1)?.args?.terminal, "t5", "shows the child on this machine, not its namesake");
      detachCalls.length = 0;
      await core.detachChild("remote-a/tb-own", "t5");
      assert.deepEqual(
        detachCalls.map((p) => [p.machine, p.address, p.space_id]),
        [["remote-a", "desk/t5", "sp-desk"]],
        "detach looks for the project on the child's machine"
      );

      // An unresolved child is not shown, but its thread's daemon still stops and detaches it.
      // A machine here can be named like the child's core id, or like the peer's name for it.
      const unresolvedKey = "?/remote-a/remote-b/t7";
      host.terminals.push({ address: "remote-b/t7" }, { address: "core-x/t7" });
      host.runs.length = 0;
      detachCalls.length = 0;
      killCalls.length = 0;
      const unresolvedChild = core.resolveSubtabChildren("remote-a/tb-own").find((c) => c.coreId === "core-x");
      assert.equal(core.showSubAgent("remote-a/tb-own", unresolvedChild.address), false, "shows no namesake");
      assert.equal(unresolvedChild.address, unresolvedKey);
      core.syncAgentOrder(["t1", unresolvedKey]);
      assert.deepEqual([...(host.agentOrders?.at(-1) ?? [])], ["t1"], "the key stays in this app");
      await core.detachChild("remote-a/tb-own", unresolvedKey);
      await core.killChild("remote-a/tb-own", unresolvedKey);
      assert.deepEqual(
        host.runs.filter((r) => r.cmd.startsWith("terminal.")),
        []
      );
      assert.deepEqual(
        detachCalls.map((p) => [p.machine, p.tab_id, p.address]),
        [["remote-a", "tb-own", "remote-b/t7"]]
      );
      assert.deepEqual(killCalls, [["remote-a", "tb-own", "remote-b/t7"]]);

      // The peer list can arrive after the thread: the child resolves without a session update.
      upsert("remote-a", {
        id: "tb-late",
        children: { total: 1, items: [peerItems.find((c) => c.coreId === "core-x")] },
        primaryAttention: attention("remote-b/t7"),
      });
      await waitUntil(() => core.getSessionView("remote-a/tb-late")?.children?.total, { label: "late thread" });
      const where = () => {
        const view = core.getSessionView("remote-a/tb-late");
        return [view.children.items[0].machine, view.children.items[0].address, view.primaryAttention.childAddress];
      };
      assert.deepEqual(where(), ["?", unresolvedKey, unresolvedKey]);
      const seen = core.diffSessionNotices(null, { late: core.getSessionView("remote-a/tb-late") }).next;
      const prevSeen = host.shared.get("keep.sessionNoticeSeen");
      host.spaces[0].tabs.push({ id: "remote-a/tb-late", name: "Late" });
      host.shared.set("keep.sessionNoticeSeen", { "remote-a/tb-late": "" });
      host.notifications.length = 0;
      core.syncSessionNotices();
      const lateNotice = host.notifications.find((n) => n.keep?.tabId === "remote-a/tb-late");
      assert.deepEqual(JSON.parse(JSON.stringify(lateNotice?.action)), {
        name: "tab.select",
        args: { id: "remote-a/tb-late" },
      });
      host.shared.set("keep.sessionNoticeSeen", prevSeen);
      const localBefore = core.getSessionView("tb-own");
      host.pushWsEvent({
        type: "event",
        core_id: "local-1",
        event: "peer.status",
        data: { core_id: "core-x", name: "box-x", target: "box-x", state: "connected" },
      });
      await waitUntil(() => where()[0] !== "?", { label: "late peer names the child's machine" });
      assert.deepEqual(where(), ["box-x", "box-x/t7", "box-x/t7"]);
      const renamed = core.diffSessionNotices(seen, { late: core.getSessionView("remote-a/tb-late") });
      assert.equal(renamed.notices.length, 0, "learning the machine's name raises no second notice");
      // A stop dialog opened before that still stops the child.
      killCalls.length = 0;
      await core.killChild("remote-a/tb-late", unresolvedKey);
      assert.deepEqual(killCalls, [["remote-a", "tb-late", "remote-b/t7"]]);
      assert.deepEqual(core.getSessionView("tb-own"), localBefore);
      host.rpcHandler = prevRpc;
      host.spaces = [];
      host.panes = [];
      host.terminals = [];
    }

    // Local state.snapshot event replaces local sessions WITHOUT wiping remote sessions
    host.pushWsEvent({
      type: "event",
      seq: 2,
      core_id: "local-1",
      event: "state.snapshot",
      data: {
        snapshot: {
          core_id: "local-1",
          machine: null,
          head_seq: 2,
          projects: {},
          sessions: { "tb-local-new": mkSessionView({ id: "tb-local-new", spaceId: "sp-l", title: "New Local" }) },
          settings: {},
          git_cache: {},
          pr_cache: {},
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(core.getState().sessions["tb-local-old"], undefined, "Local snapshot replaces stale local sessions");
    assert.equal(core.getState().sessions["tb-local-new"]?.title, "New Local");
    assert.equal(
      core.getState().sessions["remote-a/tb-ra1"]?.title,
      "Remote A Thread",
      "Local snapshot keeps remote-a sessions"
    );
    assert.equal(
      core.getState().sessions["remote-b/tb-rb1"]?.title,
      "Remote B Thread",
      "Local snapshot keeps remote-b sessions"
    );

    // Reconnecting full snapshot that omits remote-b while peer state is reconnecting preserves remote-b settled sessions
    core.mutateState((d) => {
      if (d.sessions["remote-b/tb-rb1"]) {
        d.sessions["remote-b/tb-rb1"].shelf = "settled";
        d.sessions["remote-b/tb-rb1"].settledAt = 123456;
      }
    });
    host.rpcHandler = async (method) => {
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: {
            "local-1": {
              machine: null,
              head_seq: 3,
              projects: {},
              sessions: { "tb-local-new": mkSessionView({ id: "tb-local-new", spaceId: "sp-l", title: "New Local" }) },
              git_cache: {},
              pr_cache: {},
              settings: {},
            },
            "core-rem-a": {
              machine: "remote-a",
              head_seq: 2,
              projects: {},
              sessions: {
                "tb-ra1": mkSessionView({
                  id: "tb-ra1",
                  spaceId: "sp-ra",
                  machine: "remote-a",
                  title: "Remote A Thread",
                }),
              },
              git_cache: {},
              pr_cache: {},
              settings: {},
            },
          },
          peers: [
            {
              core_id: "core-rem-a",
              name: "remote-a",
              target: "remote-a",
              via: false,
              state: "connected",
              protocol_mismatch: false,
            },
            {
              core_id: "core-rem-b",
              name: "remote-b",
              target: "remote-b",
              via: false,
              state: "reconnecting",
              protocol_mismatch: false,
            },
          ],
        };
      }
      return { ok: true };
    };
    await core.reconnectDaemon();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      core.getState().sessions["remote-b/tb-rb1"]?.shelf,
      "settled",
      "applyServerFullSnapshot preserves settled remote sessions while peer is reconnecting"
    );

    // Once peer disappears (removed or permanently dropped from peers), full snapshot prunes stale remote entries
    host.rpcHandler = async (method) => {
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: {
            "local-1": {
              machine: null,
              head_seq: 4,
              projects: {},
              sessions: { "tb-local-new": mkSessionView({ id: "tb-local-new", spaceId: "sp-l", title: "New Local" }) },
              git_cache: {},
              pr_cache: {},
              settings: {},
            },
          },
          peers: [
            {
              core_id: "core-rem-a",
              name: "remote-a",
              target: "remote-a",
              via: false,
              state: "unreachable",
              protocol_mismatch: false,
            },
          ],
        };
      }
      return { ok: true };
    };
    await core.reconnectDaemon();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      core.getState().sessions["remote-b/tb-rb1"],
      undefined,
      "Removed remote peer sessions are cleaned up on next full snapshot"
    );
    assert.equal(
      core.getState().sessions["remote-a/tb-ra1"],
      undefined,
      "Unreachable peer omitted from machines & not transient is pruned"
    );

    // not_installed peer opens keep-banner frameless overlay without layout.show/hide
    host.runs.length = 0;
    host.pushWsEvent({
      type: "event",
      event: "peer.status",
      data: {
        core_id: "core-rem-miss",
        name: "remote-miss",
        target: "remote-miss",
        via: false,
        state: "not_installed",
        error_code: "not_installed",
        protocol_mismatch: false,
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    core.syncHostChrome();
    assert.ok(
      host.overlays.some((o) => o.spec?.mod === "keep-banner"),
      "syncHostChrome opens keep-banner frameless overlay when peer is not_installed"
    );
    assert.equal(
      host.runs.some((r) => (r.cmd === "layout.show" || r.cmd === "layout.hide") && r.args?.id === "banner"),
      false,
      "syncHostChrome never calls layout.show/hide on banner"
    );

    host.runs.length = 0;
    host.pushWsEvent({
      type: "event",
      event: "peer.status",
      data: {
        core_id: "core-rem-miss",
        name: "remote-miss",
        target: "remote-miss",
        via: false,
        state: "connected",
        error_code: null,
        protocol_mismatch: false,
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    core.syncHostChrome();
    assert.ok(host.closedOverlays.length > 0, "syncHostChrome closes keep-banner overlay once peer is connected");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.rpcHandler = async () => ({});
    host.layout.children[0].active = prevStripActive;
    host.spaces = prevSpaces11;
    host.focused = prevFocused11;
    host.shared.delete("keep.daemonStatus");
    host.shared.delete("keep.daemonPeers");
  }

  console.log("PASS Part I: All 11 UX v2 + multi-remote core requirements verified");
}

// ---------------------------------------------------------------------------
// Part J: Static Parity (Icons, i18n, Zero Hardcoded Font) & Regression Guards
// ---------------------------------------------------------------------------
{
  const sourceFiles = [
    ...fs
      .readdirSync(path.join(JS_ROOT, "src"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join(JS_ROOT, "src", f)),
    ...fs
      .readdirSync(path.join(JS_ROOT, "mods"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(JS_ROOT, "mods", d.name, "main.js"))
      .filter((p) => fs.existsSync(p)),
  ];

  // 1. Every I("name") call has a corresponding asset in src/icons/ (.png/.svg)
  const missingIcons = [];
  for (const fp of sourceFiles) {
    const src = fs.readFileSync(fp, "utf8");
    for (const m of src.matchAll(/\bI\(\s*["']([^"']+)["']\s*\)/g)) {
      const iconName = m[1];
      const fileName = iconName.includes(".") ? iconName : `${iconName}.svg`;
      if (!fs.existsSync(path.join(REPO_ROOT, "src", "icons", fileName))) {
        missingIcons.push(`${path.relative(REPO_ROOT, fp)} -> ${iconName}`);
      }
    }
    assert.equal(
      src.includes("JetBrains Mono"),
      false,
      `Unexpected JetBrains Mono hardcode in ${path.relative(REPO_ROOT, fp)}`
    );
  }
  assert.deepEqual(missingIcons, [], `Missing SVG icons for I(...) calls: ${missingIcons.join(", ")}`);

  // 2. EN/KO keysets match & cover every static t("key") across src/ and mods/
  const enKeys = new Set(Object.keys(i18nMod.MESSAGES.en));
  const koKeys = new Set(Object.keys(i18nMod.MESSAGES.ko));
  assert.deepEqual(
    [...enKeys].filter((k) => !koKeys.has(k)),
    [],
    "EN keys missing from KO"
  );
  assert.deepEqual(
    [...koKeys].filter((k) => !enKeys.has(k)),
    [],
    "KO keys missing from EN"
  );
  const missingI18n = [];
  for (const fp of sourceFiles) {
    const src = fs.readFileSync(fp, "utf8");
    for (const m of src.matchAll(/\bt\(\s*["']([^"']+)["']/g)) {
      const k = m[1];
      if (!enKeys.has(k) || !koKeys.has(k)) {
        missingI18n.push(`${path.relative(REPO_ROOT, fp)} -> ${k}`);
      }
    }
  }
  assert.deepEqual(missingI18n, [], `Missing i18n keys: ${missingI18n.join(", ")}`);

  // 3. resetMachineSettings resets machine-scoped keys while keeping global keys
  const prevSettings = core.getSettings();
  core.updateSettings({
    unloadGraceSeconds: 99,
    worktreeBaseDir: "/tmp/custom-wt",
    language: "ko",
    prPollSeconds: 120,
  });
  core.resetMachineSettings(null, null);
  const afterReset = core.getSettings();
  assert.equal(
    afterReset.unloadGraceSeconds,
    core.DEFAULT_SETTINGS.unloadGraceSeconds,
    "resetMachineSettings resets unloadGraceSeconds"
  );
  assert.equal(
    afterReset.worktreeBaseDir,
    core.DEFAULT_SETTINGS.worktreeBaseDir,
    "resetMachineSettings resets worktreeBaseDir"
  );
  assert.equal(afterReset.language, "ko", "resetMachineSettings keeps global language");
  assert.equal(afterReset.prPollSeconds, 120, "resetMachineSettings keeps global prPollSeconds");
  core.updateSettings({ language: prevSettings.language, prPollSeconds: prevSettings.prPollSeconds });

  // 4. detectAgentKind supports omp & omo
  assert.equal(core.detectAgentKind("omp"), "omp");
  assert.equal(core.detectAgentKind("oh-my-pi"), "omp");
  assert.equal(core.detectAgentKind("omo"), "omo");
  assert.equal(core.detectAgentKind("oh-my-openagent"), "omo");

  // 5. unsettleThread({ skipAutoResume: true }) clears settled without triggering resume
  const spUnsettle = "sp-unsettle-skip";
  const tbUnsettle = "tb-unsettle-skip";
  host.spaces = [
    ...host.spaces,
    {
      id: spUnsettle,
      name: "unsettle-repo",
      folder: "/tmp/unsettle-repo",
      machine: null,
      tabs: [{ id: tbUnsettle, name: "U", named: true, active: true, settled: true }],
    },
  ];
  core.mutateState((d) => {
    d.sessions[tbUnsettle] = mkSessionView({
      id: tbUnsettle,
      spaceId: spUnsettle,
      title: "U",
      shelf: "settled",
      settledAt: Date.now() - 1000,
      snapshot: { tabId: tbUnsettle, title: "U", cwd: "/tmp/unsettle-repo", agent: "claude", transcriptId: "s-u" },
    });
  });
  host.runs.length = 0;
  core.unsettleThread(tbUnsettle, { skipAutoResume: true });
  assert.equal(core.getState().sessions[tbUnsettle]?.shelf, "active");
  assert.equal(
    host.runs.filter((r) => r.cmd === "pane.split" || r.cmd === "tab.new").length,
    0,
    "unsettleThread({ skipAutoResume: true }) emits zero resume commands"
  );
  host.spaces = host.spaces.filter((s) => s.id !== spUnsettle);

  // 6. syncHostChrome opens/closes keep-banner frameless overlay without show/hide geometry mutations
  const prevDaemonStatusJ = host.shared.get("keep.daemonStatus");
  const prevDaemonPeersJ = host.shared.get("keep.daemonPeers");
  const prevFocusedJ = host.focused;
  try {
    host.focused = { space: null, tab: null, pane: null };
    host.shared.set("keep.daemonPeers", []);
    host.shared.set("keep.daemonStatus", { status: "disconnected", errorCode: "daemon_offline" });
    globalThis.__keepLastBannerOverlaySig = "";
    host.runs.length = 0;
    host.overlays.length = 0;
    host.closedOverlays.length = 0;
    core.syncHostChrome();
    assert.ok(
      host.overlays.some((o) => o.spec?.mod === "keep-banner"),
      "syncHostChrome opens keep-banner frameless overlay on daemon_offline"
    );
    assert.equal(
      host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
      false,
      "syncHostChrome emits zero layout.show/hide commands when opening banner overlay"
    );

    host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
    host.runs.length = 0;
    core.syncHostChrome();
    assert.ok(
      host.closedOverlays.length > 0,
      "syncHostChrome closes keep-banner overlay by targeted ID when recovered"
    );
    assert.equal(
      host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
      false,
      "syncHostChrome emits zero layout.show/hide commands when recovering from banner"
    );
  } finally {
    host.focused = prevFocusedJ;
    if (prevDaemonStatusJ === undefined) host.shared.delete("keep.daemonStatus");
    else host.shared.set("keep.daemonStatus", prevDaemonStatusJ);
    if (prevDaemonPeersJ === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", prevDaemonPeersJ);
  }

  // 7. Windows path normalization & drive-root helpers
  assert.equal(core.normalizeFolderPath("C:\\Users\\dev\\repo\\"), "C:/Users/dev/repo");
  assert.equal(core.isWindowsDriveRoot("C:\\"), true);
  assert.equal(core.isWindowsDriveRoot("C:/repo"), false);
  assert.equal(core.parentDir("C:\\repo"), "C:/");
  assert.equal(core.parentDir("C:/"), "C:/");

  // 8. Settled while blocked, settled unread clearing, and silent settle/snooze/archive (no toast)
  {
    const nowJ8 = Date.now();
    // resolveSessionView: server-authoritative settled/active shelf state
    const blkSettled = core.resolveSessionView(
      mkTab({ settled: true }),
      mkSpace(),
      mkSessionView({
        id: "tb1",
        ownActivity: "pending_approval",
        effectiveActivity: "pending_approval",
        shelf: "settled",
        settledAt: nowJ8 - 1000,
        settledWhileWorking: true,
        unread: false,
        seenTurn: 3,
        lastTurn: 3,
      }),
      baseSettings,
      baseSt,
      [mkPane("t1", "blocked")],
      mkTermMap("t1", "blocked", 5)
    );
    assert.equal(blkSettled.settled, true, "resolveSessionView keeps pending_approval thread settled");
    assert.equal(blkSettled.shelf, "settled");
    assert.equal(blkSettled.unread, false, "settled thread never reports unread=true");

    const serverUnsettled = core.resolveSessionView(
      mkTab({ settled: false, working_since: nowJ8 }),
      mkSpace(),
      mkSessionView({
        id: "tb1",
        ownActivity: "working",
        effectiveActivity: "working",
        isWorkingEffective: true,
        shelf: "active",
      }),
      baseSettings,
      baseSt,
      [mkPane("t1", "working")],
      mkTermMap("t1", "working")
    );
    assert.equal(serverUnsettled.settled, false, "resolveSessionView reflects server unsettle on working");
    assert.equal(serverUnsettled.sidebarShelf, "working");

    const serverBlocked = core.resolveSessionView(
      mkTab({ settled: false }),
      mkSpace(),
      mkSessionView({
        id: "tb1",
        ownActivity: "pending_approval",
        effectiveActivity: "pending_approval",
        shelf: "active",
        primaryAttention: { kind: "pending_approval", source: "self", urgencyRank: 6, elevatesInActive: true },
      }),
      baseSettings,
      baseSt,
      [mkPane("t1", "blocked")],
      mkTermMap("t1", "blocked")
    );
    assert.equal(serverBlocked.settled, false, "resolveSessionView reflects server unsettle on pending_approval");
    assert.equal(serverBlocked.isBlocked, true);
    assert.equal(serverBlocked.shelf, "active");

    // settleThread / snoozeThread / archiveThread emit no toast and clear unread
    resetHost({
      tab: mkTab({ settled: true, active: false }),
      agentStatus: "blocked",
      metaOverride: {
        ownActivity: "pending_approval",
        effectiveActivity: "pending_approval",
        shelf: "settled",
        settledAt: nowJ8 - 1000,
        settledWhileWorking: true,
        unread: false,
        seenTurn: 1,
        lastTurn: 1,
      },
    });
    const recAfter = core.getState().sessions.tb1;
    assert.equal(recAfter.shelf, "settled");
    assert.equal(recAfter.unread, false);
    assert.equal(recAfter.seenTurn, 1);

    // settleThread / snoozeThread emit no toast; archiveThread offers Undo; all clear unread
    resetHost({
      tab: mkTab({ active: false }),
      agentStatus: "blocked",
      metaOverride: {
        ownActivity: "pending_approval",
        effectiveActivity: "pending_approval",
        unread: true,
        seenTurn: 1,
        lastTurn: 2,
      },
    });
    host.terminals[0].turn = 4;
    core.clearToast();
    core.settleThread("tb1", "manual");
    assert.equal(core.getState().ui.toast, null, "settleThread emits no toast");
    assert.equal(
      core.getState().sessions.tb1.settledWhileWorking,
      true,
      "settleThread marks pending_approval as settledWhileWorking"
    );
    assert.equal(core.getState().sessions.tb1.effectiveActivity, "pending_approval");
    assert.equal(core.getState().sessions.tb1.unread, false);

    core.unsettleThread("tb1");
    core.snoozeThread("tb1", Date.now() + 60_000);
    assert.equal(core.getState().ui.toast, null, "snoozeThread emits no toast");

    host.panes[0].status = "idle";
    host.terminals[0].status = "idle";
    host.agents[0].status = "idle";
    core.wakeThread("tb1");
    core.markUnread("tb1", true);
    core.archiveThread("tb1", true);
    assert.equal(core.getState().ui.toast, null, "archiveThread waits for the daemon before it offers Undo");
    assert.equal(core.getState().sessions.tb1.unread, false);

    // Sleep regression guards: legacy t3-dormant migration & resolveSessionView isUnloaded rules
    const rpcCalls = [];
    const prevHandler = host.rpcHandler;
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      rpcCalls.push({ method, params });
      return {};
    };
    try {
      host.shared.delete("keep.rpcOutbox");
      core.startDaemonSync();
      await new Promise((r) => setTimeout(r, 40));
      host.runs.length = 0;
      host.spaces = [
        {
          id: "sp-leg",
          index: 1,
          name: "legacy-proj",
          folder: "/tmp/legacy-proj",
          tabs: [{ id: "tb-leg", index: 1, name: "Legacy", named: true, active: false, settled: true }],
        },
      ];
      host.panes = [
        {
          pane: "p-leg",
          tab: "tb-leg",
          mod: "t3-dormant",
          props: { snapshot: { agent: "omp", cwd: "/tmp/legacy-proj", title: "Old Dormant", transcriptId: "s-leg" } },
        },
      ];
      host.terminals = [];
      core.mutateState((d) => {
        d.sessions["tb-leg"] = mkSessionView({
          id: "tb-leg",
          spaceId: "sp-leg",
          shelf: "settled",
          residency: "unloaded",
        });
      });
      // Sleep regression guards: server owns legacy t3-dormant migration & resolveSessionView isUnloaded rules
      assert.equal(typeof core.reconcileDormantPanes, "undefined", "Client does not run reconcileDormantPanes");

      const finInfo = core.resolveSessionView(
        { id: "tb-fin" },
        { id: "sp-fin", name: "fin", folder: "/tmp/fin" },
        mkSessionView({ id: "tb-fin", residency: "unloaded" }),
        core.DEFAULT_SETTINGS,
        core.getState(),
        [{ pane: "p-fin", tab: "tb-fin", terminal: "t-fin" }],
        new Map([["t-fin", { address: "t-fin", state: "finished", status: "idle" }]])
      );
      assert.equal(finInfo.isUnloaded, true, "resolveSessionView reflects residency=unloaded");

      const t3Info = core.resolveSessionView(
        { id: "tb-leg2" },
        { id: "sp-leg2", name: "leg2", folder: "/tmp/leg2" },
        null,
        core.DEFAULT_SETTINGS,
        core.getState(),
        [{ pane: "p-l2", tab: "tb-leg2", mod: "t3-dormant" }],
        new Map()
      );
      assert.equal(t3Info.isUnloaded, true, "offline synthetic fallback treats legacy t3-dormant pane as isUnloaded");

      const liveInfo = core.resolveSessionView(
        { id: "tb-live" },
        { id: "sp-live", name: "live", folder: "/tmp/live" },
        mkSessionView({ id: "tb-live", residency: "live" }),
        core.DEFAULT_SETTINGS,
        core.getState(),
        [{ pane: "p-lv", tab: "tb-live", terminal: "t-lv" }],
        new Map([["t-lv", { address: "t-lv", state: "live", status: "idle" }]])
      );
      assert.equal(liveInfo.isUnloaded, false, "resolveSessionView keeps live session non-sleeping");
    } finally {
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = false;
      host.rpcHandler = prevHandler;
    }
  }

  // Compact native popup anchor + shared rpcOutbox + _syncedMachines gate + managed-by-app auto-start
  {
    assert.deepEqual(
      { ...core.popupAnchor({ x: 300, y: 7, width: 24, height: 24 }, core.UI.popupMenuW, "right") },
      { x: 300 + 24 - core.UI.popupMenuW, y: 35 },
      "popupAnchor clears top bar using 0px outer gutter on compact native popups"
    );

    const prevHandler = host.rpcHandler;
    const prevExec = host.execImpl;
    const prevSpaces = host.spaces;
    const prevPanes = host.panes;
    try {
      host.shared.delete("keep.rpcOutbox");
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = false;

      // 1) Offline mutations enqueue synchronously into shared("keep.rpcOutbox")
      host.spaces = [
        {
          id: "sp-ob",
          index: 1,
          name: "ob",
          folder: "/tmp/ob",
          tabs: [
            { id: "tb-ob1", index: 1, name: "1", named: false, active: true, settled: false },
            { id: "tb-ob2", index: 2, name: "2", named: false, active: false, settled: true },
          ],
        },
      ];
      host.panes = [
        { pane: "p-ob1", tab: "tb-ob1", terminal: "t-ob1", cwd: "/tmp/ob" },
        { pane: "p-ob2", tab: "tb-ob2", mod: "keep-dormant" },
      ];
      core.settleThread("tb-ob1", "manual");
      core.pinThread("tb-ob2");
      core.pinThread("rem-down/tb-rem1");

      const queued = host.shared.get("keep.rpcOutbox");
      assert.equal(
        Array.isArray(queued) ? queued.length : 0,
        3,
        "Offline/popup mutations queue synchronously in keep.rpcOutbox"
      );
      assert.equal(queued[0].method, "session.settle");
      assert.equal(queued[1].method, "session.pin");
      assert.equal(queued[2].params?.machine, "rem-down");

      // 2) Gate snapshot resolves lazily; verify outbox overlay protects optimistic state
      let releaseSnap = null;
      const snapGate = new Promise((res) => {
        releaseSnap = res;
      });
      const sentCalls = [];
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        sentCalls.push({ method, params });
        if (method === "state.snapshot") {
          await snapGate;
          return {
            local_core_id: "local-1",
            machines: {
              "local-1": {
                machine: null,
                head_seq: 10,
                projects: {},
                sessions: {
                  "tb-ob1": mkSessionView({ id: "tb-ob1", spaceId: "sp-ob", shelf: "active" }),
                  "tb-ob2": mkSessionView({ id: "tb-ob2", spaceId: "sp-ob", pinnedAt: null }),
                  "tb-gate": mkSessionView({ id: "tb-gate", spaceId: "sp-ob", residency: "unloaded" }),
                },
                git_cache: {},
                pr_cache: {},
                settings: {},
              },
            },
            peers: [],
          };
        }
        if (params?.machine === "rem-down") {
          const err = new Error("peer offline");
          err.code = "target_offline";
          err.details = { not_sent: true };
          throw err;
        }
        return { ok: true };
      };

      host.spaces.push({
        id: "sp-gate",
        index: 2,
        name: "gate",
        folder: "/tmp/gate",
        tabs: [{ id: "tb-gate", index: 1, name: "G", named: true, active: false, settled: true }],
      });
      host.panes.push({ pane: "p-gate", tab: "tb-gate", terminal: null });
      core.mutateState((d) => {
        d.sessions["tb-gate"] = mkSessionView({ id: "tb-gate", spaceId: "sp-gate", residency: "unloaded" });
      });
      host.runs.length = 0;

      core.startDaemonSync();
      await new Promise((r) => setTimeout(r, 15));
      // Outbox still blocked until snapshot arrives
      assert.equal(
        sentCalls.filter((c) => c.method === "session.settle").length,
        0,
        "Outbox waits until local snapshot sync completes"
      );

      releaseSnap();
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(
        sentCalls.some(
          (c) => c.method === "session.settle" && c.params?.tab_id === "tb-ob1" && c.params?.settled === true
        ),
        "Outbox flushes queued settleThread on connect"
      );
      assert.ok(
        sentCalls.some((c) => c.method === "session.pin" && c.params?.tab_id === "tb-ob2" && c.params?.pinned === true),
        "Outbox flushes queued pinThread on connect"
      );

      const remaining = host.shared.get("keep.rpcOutbox") || [];
      assert.equal(
        remaining.length,
        0,
        "peer_offline after handoff drops the remote entry; local entries still flushed"
      );
      assert.notEqual(
        core.getState().sessions["rem-down/tb-rem1"]?.pinnedAt > 0,
        true,
        "dropped remote entry rolls the optimistic pin back"
      );

      // 3) F-37 Auto-start candidate probing + --managed-by-app + 10s cooldown + transient sendDaemonRpc retry
      const candsMac = core.localDaemonExeCandidates();
      assert.ok(
        candsMac.some((p) => p.includes("/bin/herdr-keepd")),
        "localDaemonExeCandidates probes appHome/bin/herdr-keepd"
      );
      assert.ok(
        candsMac.some((p) => p.includes("/.nix-profile/bin/herdr-keepd")),
        "localDaemonExeCandidates probes .nix-profile/bin/herdr-keepd"
      );
      host.shared.delete("keep.rpcOutbox");
      core.stopDaemonSync({ disconnect: true });
      const execInvocations = [];
      host.wsMockActive = false;
      host.execImpl = async (cmd, args) => {
        execInvocations.push({ cmd, args });
        return cmd.endsWith("herdr-keepd") ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" };
      };
      core.startDaemonSync();
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(execInvocations.length >= 1, "Auto-start spawns local daemon when ws.json missing");
      assert.deepEqual(
        [...execInvocations[0].args],
        ["serve", "--daemon", "--managed-by-app", "--session", "default"],
        "Auto-start passes --daemon --managed-by-app"
      );
      const countAfterFirst = execInvocations.length;
      await core.reconnectDaemon();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        execInvocations.length,
        countAfterFirst,
        "10s auto-start cooldown suppresses duplicate spawns on immediate retry"
      );

      // F-37 transient sendDaemonRpc auto-start retry on daemon_offline / connect_failed + formatDaemonError masking
      core.stopDaemonSync({ disconnect: true });
      host.shared.delete("keep.daemonStatus");
      const offlineAttempts = 0;
      host.execImpl = async (cmd, args) => {
        if (cmd.endsWith("herdr-keepd") && args.includes("--daemon")) {
          host.wsMockActive = true;
          host.rpcHandler = async (method) => {
            if (method === "fs.repos")
              return { repos: [{ name: "recovered-repo", path: "/tmp/recovered-repo", isGit: true }], warnings: [] };
            return { ok: true };
          };
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: -1, stdout: "", stderr: "" };
      };
      host.wsMockActive = false;
      const recRes = await core.discoverMachineRepos(null);
      assert.ok(
        Array.isArray(recRes) && recRes[0]?.name === "recovered-repo",
        "discoverMachineRepos auto-starts local daemon & retries when transient client hits daemon_offline"
      );
      await core.releaseTransientRpcClient().catch(() => {});

      // When auto-start fails cleanly, discoverMachineRepos & cloneGitRepository surface localized formatDaemonError (never raw ws.json ENOENT)
      host.wsMockActive = false;
      host.execImpl = async () => ({ code: 1, stdout: "", stderr: "not found" });
      let offlineErr = null;
      await core.discoverMachineRepos(null, {
        onError: (m) => {
          offlineErr = m;
        },
      });
      assert.ok(
        offlineErr && !offlineErr.includes("ws.json"),
        `discoverMachineRepos must localize daemon_offline instead of leaking ws.json path (got: ${offlineErr})`
      );
      const failClone = await core.cloneGitRepository({
        machine: null,
        url: "https://example.com/a/b.git",
        parentDir: "/tmp",
      });
      assert.ok(
        failClone.error && !failClone.error.includes("ws.json"),
        `cloneGitRepository must localize daemon_offline instead of leaking ws.json path (got: ${failClone.error})`
      );
      await core.releaseTransientRpcClient().catch(() => {});
    } finally {
      core.stopDaemonSync({ disconnect: true });
      host.shared.delete("keep.rpcOutbox");
      host.wsMockActive = false;
      host.rpcHandler = prevHandler;
      host.execImpl = prevExec;
      host.spaces = prevSpaces;
      host.panes = prevPanes;
    }
  }

  console.log(
    "PASS Part J: Static icon/i18n/font parity, machine reset, omp/omo, unsettle skipAutoResume, syncHostChrome & Windows path checks"
  );
}

// ── Part K: QuickJS No-Timer Parity & Daemon Outbox Error Handling ────────────
{
  const omit = ["setTimeout", "clearTimeout", "TextDecoder", "TextEncoder"];
  const loadQuickJsSandboxModules = (customWsMod = null) => {
    const schema = loadEsmInVm(SCHEMA_PATH, {}, { omitGlobals: omit });
    const i18n = loadEsmInVm(I18N_PATH, {}, { omitGlobals: omit });
    const clientExtra = { "./keep_schema_version.js": schema };
    if (customWsMod) clientExtra.websocket = customWsMod;
    const client = loadEsmInVm(CLIENT_PATH, clientExtra, { omitGlobals: omit });
    const ui = loadEsmInVm(UI_PATH, { "./keep_i18n.js": i18n, "./keep_client.js": client }, { omitGlobals: omit });
    const fileStage = loadEsmInVm(FILE_STAGE_PATH, {}, { omitGlobals: omit });
    const coreQjs = loadEsmInVm(
      CORE_PATH,
      {
        "./keep_schema_version.js": schema,
        "./keep_client.js": client,
        "./keep_ui.js": ui,
        "./keep_file_stage.js": fileStage,
        "./keep_i18n.js": i18n,
      },
      { omitGlobals: omit }
    );
    return { schema, i18n, client, ui, coreQjs };
  };

  // 1. KeepClient operates with NO global setTimeout/clearTimeout/TextDecoder and decodes UTF-8 Uint8Array frames
  const rawHangIds = new Set();
  const rawSettleTabs = [];
  const rawWsMod = {
    WebSocket: {
      connect: async () => {
        const queue = [];
        const waiters = [];
        let closed = false;
        const pushFrame = (payload) => {
          if (closed) return;
          if (waiters.length > 0) waiters.shift().resolve(payload);
          else queue.push(payload);
        };
        return {
          write: async (line) => {
            const msg = JSON.parse(String(line));
            if (msg.type === "hello") {
              const w = {
                type: "welcome",
                id: msg.id,
                ok: true,
                negotiated_schema: msg.client?.schema_version ?? 3,
                server_schema_range: { min: 3, max: 3 },
                server_version: "0.7.1",
                local_core_id: "qjs-core",
                session: "default",
              };
              queueMicrotask(() => pushFrame(new Uint8Array(Buffer.from(JSON.stringify(w), "utf8"))));
            } else if (msg.type === "req") {
              if (msg.method === "session.settle") rawSettleTabs.push(msg.params?.tab_id);
              if (rawHangIds.has(msg.method)) return;
              let result = {};
              if (msg.method === "fs.repos") {
                result = { repos: [{ name: "한글-레포 🚀", path: "/srv/한글-레포" }], warnings: [] };
              } else if (msg.method === "fs.dirs") {
                result = {
                  cwd: "/srv",
                  dirs: [{ name: "한글폴더", path: "/srv/한글폴더", isGit: true }],
                  total: 1,
                  hasMore: false,
                  error: null,
                };
              } else if (msg.method === "session.settle") {
                result = { ok: true, settled: true };
              }
              const resObj = { type: "res", id: msg.id, ok: true, result };
              queueMicrotask(() => pushFrame(new Uint8Array(Buffer.from(JSON.stringify(resObj), "utf8"))));
            }
          },
          read: () => {
            if (queue.length > 0) return Promise.resolve(queue.shift());
            if (closed) return Promise.reject(new Error("ws closed"));
            return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
          },
          close: async () => {
            closed = true;
            while (waiters.length > 0) waiters.shift().reject(new Error("ws closed"));
          },
        };
      },
    },
  };

  const { client: qjsClientMod, coreQjs } = loadQuickJsSandboxModules(rawWsMod);
  assert.equal(
    typeof qjsClientMod.__sandbox.setTimeout,
    "undefined",
    "QuickJS client sandbox has no global setTimeout"
  );
  assert.equal(
    typeof qjsClientMod.__sandbox.clearTimeout,
    "undefined",
    "QuickJS client sandbox has no global clearTimeout"
  );
  assert.equal(
    typeof qjsClientMod.__sandbox.TextDecoder,
    "undefined",
    "QuickJS client sandbox has no global TextDecoder"
  );
  assert.equal(typeof coreQjs.__sandbox.setTimeout, "undefined", "QuickJS core sandbox has no global setTimeout");
  assert.equal(typeof coreQjs.__sandbox.TextEncoder, "undefined", "QuickJS core sandbox has no global TextEncoder");

  const qjsClient = new qjsClientMod.KeepClient({
    autoReconnect: false,
    readWsConfig: async () => ({ url: "ws://127.0.0.1:4444/ws", token: "qjs-tok" }),
    timerProvider: {
      sleep: (ms) =>
        new Promise((res) => {
          const delay = Math.max(0, Number(ms) || 0);
          const t = setTimeout(res, delay);
          if (delay >= 500) t.unref?.();
        }),
    },
  });
  await qjsClient.connect();
  const reposRes = await qjsClient.request("fs.repos", { machine: "air" });
  assert.equal(
    reposRes.repos?.[0]?.name,
    "한글-레포 🚀",
    "UTF-8 fallback decodes multibyte & emoji Uint8Array WS frames"
  );
  const dirsRes = await qjsClient.request("fs.dirs", { path: "/srv" });
  assert.equal(dirsRes.dirs?.[0]?.name, "한글폴더");
  const settleRes = await qjsClient.request("session.settle", { tab_id: "tb-qjs", settled: true });
  assert.equal(settleRes.settled, true);

  // Timeout works via timerProvider.sleep without global setTimeout
  rawHangIds.add("fs.stat");
  await assert.rejects(
    () => qjsClient.request("fs.stat", { path: "~" }, { timeoutMs: 25 }),
    (err) => err?.code === "timeout",
    "KeepClient.request triggers KeepClientError('timeout') via timerProvider.sleep"
  );
  rawHangIds.delete("fs.stat");

  // A request whose timer provider is gone ends as "cancelled" at once: it is never written, never hangs
  // without a deadline, and is not mistaken for a lost socket.
  const liveProvider = qjsClient.timerProvider;
  qjsClient.timerProvider = {
    sleep: () => {
      throw new Error("mod closed");
    },
  };
  rawHangIds.add("session.settle");
  const goneErr = await Promise.race([
    qjsClient.request("session.settle", { tab_id: "tb-gone" }).catch((err) => err),
    new Promise((r) => setTimeout(() => r("hung"), 500)),
  ]);
  qjsClient.timerProvider = liveProvider;
  rawHangIds.delete("session.settle");
  assert.equal(goneErr?.code, "cancelled", "a request with no timer left is cancelled, not left hanging");
  assert.equal(goneErr?.notSent, true, "a cancelled request never reached write()");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(rawSettleTabs.filter((tab) => tab === "tb-gone").length, 0, "a cancelled request is never written");
  assert.equal(qjsClient.isBusy(), false, "a cancelled request leaves the client idle");
  await qjsClient.disconnect({ keepReconnectFalse: true });

  // 2. showToast/clearToast & bindModTimerContext auto-expiry in no-timer coreQjs
  const prevSpacesK = host.spaces;
  const prevPanesK = host.panes;
  const prevHandlerK = host.rpcHandler;
  const { coreQjs: coreOutbox } = loadQuickJsSandboxModules();
  let fixedOutboxTime = null;
  coreOutbox.__sandbox.Date = class extends Date {
    static now() {
      return fixedOutboxTime ?? Date.now();
    }
  };
  try {
    host.shared.clear();
    let resolveSleepToast = null;
    const sleepCalls = [];
    const afterCalls = [];
    const unbindPref = coreOutbox.bindModTimerContext({
      spawn(fn) {
        fn({
          sleep: (ms) => {
            sleepCalls.push(ms);
            return new Promise((res) => {
              resolveSleepToast = res;
            });
          },
          timer: {
            after(ms, cb) {
              afterCalls.push({ ms, cb });
            },
          },
        });
      },
      timer: {
        after(ms, cb) {
          afterCalls.push({ ms, cb });
        },
      },
    });

    coreOutbox.showToast("QuickJS toast prefer after");
    assert.ok(
      afterCalls.some((x) => x.ms >= 4800 && x.ms <= 5000),
      "showToast prefers live View timer.after over exited async sleep"
    );
    assert.equal(sleepCalls.length, 0, "sleep is skipped when live View timer.after exists");
    afterCalls.find((x) => x.ms >= 4800 && x.ms <= 5000)?.cb?.();
    assert.equal(coreOutbox.getState().ui.toast, null, "showToast timer.after callback clears toast cleanly");
    unbindPref();

    const unbind = coreOutbox.bindModTimerContext({
      spawn(fn) {
        fn({
          sleep: (ms) => {
            sleepCalls.push(ms);
            return new Promise((res) => {
              resolveSleepToast = res;
            });
          },
        });
      },
    });

    coreOutbox.showToast("QuickJS toast notice");
    const tState = coreOutbox.getState().ui.toast;
    assert.ok(tState && tState.message === "QuickJS toast notice", "showToast works without global setTimeout");
    assert.equal(tState.expiresAt, tState.createdAt + 5000, "showToast stamps 5000ms expiresAt");
    assert.ok(
      sleepCalls.some((ms) => ms >= 4800 && ms <= 5000),
      "showToast arms ~5000ms safe timer through sleep fallback when timer.after is absent"
    );
    resolveSleepToast?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(coreOutbox.getState().ui.toast, null, "showToast safe timer auto-clears toast when sleep resolves");
    coreOutbox.clearToast();
    unbind();

    // 3. Outbox handling: permanent/JS error drops entry + toasts + resyncs; peer_offline/target_offline after handoff is not retried
    host.spaces = [
      {
        id: "sp-k",
        name: "Proj K",
        folder: "/tmp/proj-k",
        tabs: [{ id: "tb-k", index: 1, name: "Tab K", named: true }],
      },
    ];
    host.panes = [{ pane: "p-k", tab: "tb-k", terminal: "t-k" }];
    host.wsMockActive = true;
    const seenMethods = [];
    let failMode = "permanent";
    let settingsAckSeq = 0;
    let settingsReplyHistory = null;
    let releaseHeldSettle;
    let releaseHeldFleet = null;
    const releaseSaturated = [];
    const targetedSnapshots = new Map();
    let fullSnapshotOverride = null;
    let syncSinceOverride = null;
    let autoFetchPeer = null;
    host.rpcHandler = async (method, params) => {
      seenMethods.push({ method, params });
      if (method === "sync.since" && syncSinceOverride) return syncSinceOverride;
      if (method === "state.snapshot") {
        if (targetedSnapshots.has(params.machine)) return targetedSnapshots.get(params.machine);
        if (fullSnapshotOverride) return fullSnapshotOverride;
        return {
          seq: 1,
          local_core_id: "local-1",
          machines: {
            "local-1": {
              core_id: "local-1",
              is_local: true,
              snapshot: { sessions: {}, projects: {}, settings: {} },
            },
          },
          peers: [],
        };
      }
      if (method === "session.settle" && failMode === "permanent") {
        const err = new Error("invalid tab parameter");
        err.code = "invalid_params";
        throw err;
      }
      if (method === "session.pin" && failMode === "js_bare") {
        throw new Error("setTimeout is not defined");
      }
      if (method === "session.settle" && params?.machine === "gpu-remote" && failMode === "peer_offline") {
        const err = new Error("peer offline");
        err.code = "target_offline";
        err.details = { not_sent: true };
        throw err;
      }
      if (
        method === "session.pin" &&
        (failMode === "target_offline" ||
          failMode === "legacy_target_offline" ||
          failMode === "write_outcome_unknown" ||
          failMode === "cancelled")
      ) {
        throw Object.assign(new Error("target offline"), {
          code: failMode === "write_outcome_unknown" || failMode === "cancelled" ? failMode : "target_offline",
          details: failMode === "target_offline" ? { not_sent: true } : undefined,
        });
      }
      if (method === "session.delete" && failMode === "delete_lost") {
        throw Object.assign(new Error("socket closed"), { code: "disconnected" });
      }
      if (method === "settings.update" && params.scope === "fleet" && failMode === "hold_fleet") {
        return new Promise((resolve) => {
          releaseHeldFleet = () => resolve({ ok: true });
        });
      }
      if (method === "settings.update" && failMode === "settings_timeout") {
        throw Object.assign(new Error("Lost settings reply"), { code: "timeout" });
      }
      if (method === "settings.update" && failMode === "settings_legacy") {
        throw Object.assign(new Error("Old hub returned target_offline"), { code: "target_offline" });
      }
      if (method === "settings.update" && params.patch?.unloadSnoozedWhenIdle === false) {
        if (failMode === "settings_unsent") {
          throw Object.assign(new Error("Peer offline before send"), {
            code: "target_offline",
            details: { not_sent: true },
          });
        }
        if (failMode === "settings_rejected") {
          throw Object.assign(new Error("Rejected settings"), { code: "invalid_params" });
        }
      }
      if (method === "settings.update" && failMode === "settings_admission") {
        const settings = { unloadSnoozedWhenIdle: true, unloadGraceSeconds: 10, ...params.patch };
        const history = settingsReplyHistory ? { history: settingsReplyHistory } : {};
        return { seq: settingsAckSeq, settings, settings_overrides: settings, ...history };
      }
      if (autoFetchPeer && params.machine === "gpu-remote") {
        const peer = autoFetchPeer;
        if (method === "settings.update") {
          if (params.patch.gitAutoFetchMinutes !== undefined && !peer.releaseIntervalUpdate) {
            await new Promise((resolve) => {
              peer.releaseIntervalUpdate = resolve;
            });
          }
          Object.assign(peer.settings, params.patch);
        } else if (method === "settings.reset_machine") {
          delete peer.settings[params.key];
        }
        if (method === "settings.update" || method === "settings.reset_machine") {
          return { seq: ++peer.seq, settings: peer.settings, settings_overrides: peer.settings };
        }
      }
      if (method === "settings.update" && failMode === "project_override_admission") {
        return { seq: settingsAckSeq + 2, settings: params.patch, settings_overrides: params.patch };
      }
      if (method === "session.settle" && params.tab_id.startsWith("saturated-")) {
        return new Promise((resolve) => {
          releaseSaturated.push(() => resolve({ ok: true }));
        });
      }
      if (
        method === "session.settle" &&
        params?.machine === "gpu-remote" &&
        params.tab_id === "lane-a" &&
        params.settled
      ) {
        if (failMode === "hold")
          return (
            (await new Promise((resolve) => {
              releaseHeldSettle = resolve;
            })) ?? { ok: true }
          );
        if (failMode === "timeout") await new Promise(() => {});
      }
      return { ok: true };
    };

    const rpcDeadlines = new Set();
    const resultProbes = new Set();
    const unbindSync = coreOutbox.bindModTimerContext({
      timer: {
        after(ms, fn) {
          if (ms === 20000) {
            rpcDeadlines.add(fn);
            return { cancel: () => rpcDeadlines.delete(fn) };
          }
          if (ms === 1500) {
            resultProbes.add(fn);
            return { cancel: () => resultProbes.delete(fn) };
          }
          const timer = setTimeout(fn, ms);
          if (ms >= 500) timer.unref?.();
          return { cancel: () => clearTimeout(timer) };
        },
      },
      spawn(fn) {
        fn({
          sleep: (ms) =>
            new Promise((res) => {
              const delay = Math.max(0, Number(ms) || 0);
              const t = setTimeout(res, delay);
              if (delay >= 500) t.unref?.();
            }),
        });
      },
    });

    coreOutbox.startDaemonSync();
    await new Promise((r) => setTimeout(r, 25));

    // Push initial state.snapshot so _syncedMachines allows outbox/UI checks
    host._activeWsPush?.({
      type: "event",
      event: "state.snapshot",
      core_id: "local-1",
      data: { snapshot: { sessions: {}, projects: {}, settings: {} } },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Permanent RPC error -> dropped + toast + snapshot resync
    seenMethods.length = 0;
    coreOutbox.clearToast();
    failMode = "permanent";
    coreOutbox.settleThread("tb-k", "manual");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).length,
      0,
      "Permanent error drops outbox entry instead of infinite retry"
    );
    assert.ok(
      String(coreOutbox.getState().ui.toast?.message || "").includes("invalid tab parameter"),
      "Dropped permanent error surfaces toast"
    );
    assert.ok(
      seenMethods.some((c) => c.method === "state.snapshot"),
      "Dropped permanent error triggers snapshot resync"
    );

    // Bare JS Error (no code) -> treated as non-transient -> dropped + toast
    coreOutbox.clearToast();
    failMode = "js_bare";
    coreOutbox.pinThread("tb-k");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).length,
      0,
      "Bare JS Error is not retained indefinitely in outbox"
    );
    assert.ok(
      String(coreOutbox.getState().ui.toast?.message || "").includes("setTimeout is not defined"),
      "Bare JS Error surfaces toast"
    );

    // Transient peer_offline after request() is known-unwritten: drop, do not retry on peer.status
    coreOutbox.clearToast();
    failMode = "peer_offline";
    host.shared.set("keep.rpcOutbox", [
      {
        id: "ob-peer-1",
        createdAt: Date.now(),
        method: "session.settle",
        params: { machine: "gpu-remote", tab_id: "tb-rem", settled: true },
        threadKey: "gpu-remote/tb-rem",
        patch: { shelf: "settled" },
        dedupeKey: null,
        projectKey: null,
        projectPatch: null,
        projectRemove: false,
      },
    ]);
    await coreOutbox.flushDaemonRpcOutbox();
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).length,
      0,
      "peer_offline after handoff drops the outbox entry"
    );
    assert.equal(
      coreOutbox.getState().ui.toast?.message,
      "Not sent",
      "peer_offline toasts that the mutation was not sent"
    );

    failMode = "ok";
    seenMethods.length = 0;
    host._activeWsPush?.({
      type: "event",
      event: "peer.status",
      data: { core_id: "rem-gpu", name: "gpu-remote", state: "connected" },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((host.shared.get("keep.rpcOutbox") || []).length, 0, "dropped peer_offline entry is not retried");
    assert.equal(
      seenMethods.some((c) => c.method === "session.settle" && c.params?.tab_id === "tb-rem"),
      false,
      "peer.status connected does not resend a handed-off failure"
    );

    // A mutation whose frame never left the client is reported "Not sent" and never sent again on its own:
    // a replay would carry intent captured at the click (the children a Stop & settle confirmed, a Snooze
    // deadline, settings values, a composed override map) into a state that may have moved on.
    const overrideDelta = { "proj-k": { mode: "off" } };
    for (const [label, method, params, threadKey, projectOverrideDeltas] of [
      ["Settle", "session.settle", { tab_id: "tb-k", settled: true }, "tb-k", null],
      ["Stop & settle", "session.settle", { tab_id: "tb-k", settled: true, cascade: "kill_children" }, "tb-k", null],
      ["Snooze", "session.snooze", { tab_id: "tb-k", until_ms: Date.now() + 60_000 }, "tb-k", null],
      [
        "worktreeCleanup rule",
        "settings.update",
        { patch: { worktreeCleanup: { mode: "custom", days: 14 } } },
        null,
        null,
      ],
      [
        "override map",
        "settings.update",
        { patch: { projectCleanupOverrides: overrideDelta } },
        null,
        { projectCleanupOverrides: overrideDelta },
      ],
    ]) {
      coreOutbox.clearToast();
      const daemon = coreOutbox.getDaemonClient();
      const realRequest = daemon.request;
      let sends = 0;
      daemon.request = function (m, p, opts) {
        if (m === method) {
          sends++;
          const err = new Error("Socket replaced");
          err.code = "disconnected";
          err.notSent = true;
          return Promise.reject(err);
        }
        return realRequest.call(this, m, p, opts);
      };
      try {
        host.shared.set("keep.rpcOutbox", [
          {
            id: "ob-unsent",
            createdAt: Date.now(),
            method,
            params,
            threadKey,
            patch: null,
            dedupeKey: null,
            projectKey: null,
            projectPatch: null,
            projectRemove: false,
            ...(projectOverrideDeltas ? { projectOverrideDeltas } : {}),
          },
        ]);
        await coreOutbox.flushDaemonRpcOutbox();
        await new Promise((r) => setTimeout(r, 30));
      } finally {
        daemon.request = realRequest;
      }
      assert.equal(sends, 1, `an unsent ${label} is not resent automatically`);
      assert.equal((host.shared.get("keep.rpcOutbox") || []).length, 0, `the unsent ${label} leaves the outbox`);
      assert.equal(coreOutbox.getState().ui.toast?.message, "Not sent", `the unsent ${label} shows Not sent`);
    }

    // A Delete whose write may have reached the daemon is not repeated locally: no space or tab is closed.
    {
      coreOutbox.clearToast();
      failMode = "delete_lost";
      host.runs.length = 0;
      const ok = await coreOutbox.deleteThread("tb-k", true);
      failMode = "permanent";
      assert.equal(ok, false, "a possibly delivered Delete is not reported done");
      assert.equal(
        host.runs.filter((r) => r.cmd === "space.close" || r.cmd === "tab.close").length,
        0,
        "a possibly delivered Delete closes nothing locally"
      );
      assert.equal(coreOutbox.getState().ui.toast?.message, coreOutbox.t("toast.resultUnknown"));
      coreOutbox.clearToast();
    }

    coreOutbox.clearToast();
    failMode = "target_offline";
    host.shared.set("keep.rpcOutbox", [
      {
        id: "ob-tgt-1",
        createdAt: Date.now(),
        method: "session.pin",
        params: { machine: "gpu-remote", tab_id: "tb-rem2", pinned: true },
        threadKey: "gpu-remote/tb-rem2",
        patch: { shelf: "pinned", pinnedAt: Date.now() },
        dedupeKey: null,
        projectKey: null,
        projectPatch: null,
        projectRemove: false,
      },
    ]);
    await coreOutbox.flushDaemonRpcOutbox();
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).length,
      0,
      "target_offline after handoff drops the outbox entry"
    );
    assert.equal(coreOutbox.getState().ui.toast?.message, "Not sent");

    failMode = "ok";
    seenMethods.length = 0;
    host._activeWsPush?.({
      type: "event",
      event: "state.snapshot",
      core_id: "local-1",
      data: { snapshot: { sessions: {}, projects: {}, settings: {} } },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).length,
      0,
      "snapshot does not resend a dropped target_offline entry"
    );
    assert.equal(
      seenMethods.some((c) => c.method === "session.pin" && c.params?.tab_id === "tb-rem2"),
      false
    );

    const laneA = "gpu-remote/lane-a";
    const laneB = "gpu-remote/lane-b";
    const remoteSnapshot = (settled) => ({
      type: "event",
      event: "state.snapshot",
      core_id: "rem-gpu",
      data: {
        snapshot: {
          machine: "gpu-remote",
          sessions: {
            "lane-a": mkSessionView({ id: "lane-a", machine: "gpu-remote", shelf: settled ? "settled" : "active" }),
            "lane-b": mkSessionView({ id: "lane-b", machine: "gpu-remote", shelf: "active" }),
          },
          projects: {},
        },
      },
    });
    const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 10));
    const settleCalls = () =>
      seenMethods
        .filter(({ method }) => method === "session.settle")
        .map(({ params }) => [params.machine || "local", params.tab_id, params.settled]);
    host._activeWsPush?.(remoteSnapshot(false));
    await nextTurn();
    failMode = "hold";
    seenMethods.length = 0;
    coreOutbox.settleThread(laneA);
    await nextTurn();
    assert.equal(typeof releaseHeldSettle, "function");
    coreOutbox.unsettleThread(laneA, { skipAutoResume: true });
    coreOutbox.settleThread(laneB);
    coreOutbox.settleThread("lane-local");
    await nextTurn();
    assert.deepEqual(
      settleCalls(),
      [
        ["gpu-remote", "lane-a", true],
        ["gpu-remote", "lane-b", true],
        ["local", "lane-local", true],
      ],
      "late arrivals on other lanes reach the wire while remote A is held"
    );
    releaseHeldSettle();
    await nextTurn();
    assert.deepEqual(settleCalls().at(-1), ["gpu-remote", "lane-a", false], "same-tab Unsettle waits for Settle");
    assert.equal(settleCalls().length, 4);

    seenMethods.length = 0;
    for (let i = 0; i < 4; i++) coreOutbox.settleThread(`gpu-remote/saturated-${i}`);
    await nextTurn();
    coreOutbox.settleThread("lane-local");
    await nextTurn();
    assert.ok(releaseSaturated.length < 4, "one peer does not occupy every WS slot");
    assert.ok(settleCalls().some(([machine, tab]) => machine === "local" && tab === "lane-local"));
    for (let i = 0; i < 4; i++) {
      releaseSaturated.shift()();
      await nextTurn();
    }

    const deliverResultProbes = async () => {
      const probes = [...resultProbes];
      assert.equal(probes.length, 1, "one coalesced snapshot probe");
      resultProbes.clear();
      probes[0]();
      await nextTurn();
    };
    // An unmarked target_offline (older hub) and write_outcome_unknown (a reply from a replaced
    // peer history) both leave delivery unknown: reconcile, never resend.
    for (const [pass, mode] of ["legacy_target_offline", "write_outcome_unknown", "cancelled"].entries()) {
      failMode = mode;
      coreOutbox.clearToast();
      for (const [machine, id, seq] of [
        ["gpu-remote", "rem-gpu", 1000 + pass],
        ["cpu-remote", "rem-cpu", 10 + pass],
      ]) {
        const wireTab = `${mode}-${id}`;
        const tab = `${machine}/${wireTab}`;
        targetedSnapshots.set(machine, {
          local_core_id: id,
          snapshot: {
            core_id: id,
            machine,
            head_seq: seq,
            sessions: { [wireTab]: mkSessionView({ id: wireTab, machine, shelf: "pinned", pinnedAt: 1 }) },
          },
        });
        seenMethods.length = 0;
        coreOutbox.pinThread(tab);
        await nextTurn();
        assert.equal(coreOutbox.getState().ui.checkingResult, true, `${mode} is not proof of non-delivery`);
        assert.equal(coreOutbox.getState().ui.toast, null);
        await deliverResultProbes();
        assert.equal(
          coreOutbox.getState().sessions[tab]?.pinnedAt,
          1,
          `${machine}'s authoritative snapshot replaces the optimistic pin`
        );
        assert.equal(coreOutbox.getState().ui.checkingResult, false, "peer sequence numbers are independent");
        assert.equal(coreOutbox.getState().ui.toast, null);
        assert.equal(seenMethods.filter(({ method }) => method === "session.pin").length, 1);
      }
    }

    failMode = "settings_timeout";
    const settingsSnapshot = targetedSnapshots.get("gpu-remote");
    settingsSnapshot.snapshot.head_seq++;
    settingsSnapshot.snapshot.settings = { unloadSnoozedWhenIdle: true };
    settingsSnapshot.snapshot.sessions["lane-a"] = mkSessionView({
      id: "lane-a",
      machine: "gpu-remote",
      shelf: "active",
    });
    seenMethods.length = 0;
    coreOutbox.updateMachineSettings("gpu-remote", { unloadSnoozedWhenIdle: false });
    coreOutbox.snoozeThread(laneA, Date.now() + 60_000);
    await nextTurn();
    await deliverResultProbes();
    assert.equal(
      seenMethods.filter(({ method }) => method === "session.snooze").length,
      0,
      "an old settings snapshot does not release dependent Snooze"
    );
    host._activeWsPush?.({
      type: "event",
      event: "state.patch",
      core_id: "rem-gpu",
      data: { machine: "gpu-remote", kind: "update_settings", payload: { unloadSnoozedWhenIdle: false } },
    });
    await nextTurn();
    assert.equal(
      seenMethods.filter(({ method }) => method === "session.snooze").length,
      1,
      "confirmed settings release dependent Snooze without resending settings"
    );
    assert.equal(seenMethods.filter(({ method }) => method === "settings.update").length, 1);

    fixedOutboxTime = Date.now();
    failMode = "settings_legacy";
    seenMethods.length = 0;
    coreOutbox.clearToast();
    coreOutbox.updateMachineSettings("gpu-remote", { unloadSnoozedWhenIdle: false });
    coreOutbox.snoozeThread(laneA, Date.now() + 60_000);
    await nextTurn();
    await deliverResultProbes();
    coreOutbox.updateMachineSettings("gpu-remote", { unloadSnoozedWhenIdle: true });
    await nextTurn();
    assert.equal(seenMethods.filter(({ method }) => method === "settings.update").length, 1);
    assert.equal(seenMethods.filter(({ method }) => method === "session.snooze").length, 0);
    assert.ok(coreOutbox.getState().sessions[laneA].snoozedUntil, "dependent Snooze stays visibly pending");
    assert.equal(rpcDeadlines.size, 1, "uncertain settings has a bounded deadline");
    const [expireSettings] = rpcDeadlines;
    rpcDeadlines.delete(expireSettings);
    fixedOutboxTime += 20_001;
    failMode = "ok";
    expireSettings();
    await nextTurn();
    assert.equal(coreOutbox.getState().ui.checkingResult, false);
    assert.equal(
      coreOutbox.getState().sessions[laneA].snoozedUntil ?? null,
      null,
      "cancelled Snooze clears its marker"
    );
    assert.equal(coreOutbox.getState().ui.toast?.message, "Snooze not sent: settings unconfirmed");
    assert.equal(
      seenMethods.filter(({ method }) => method === "session.snooze").length,
      0,
      "never send on the old settings"
    );
    assert.deepEqual(
      seenMethods
        .filter(({ method }) => method === "settings.update")
        .map(({ params }) => params.patch.unloadSnoozedWhenIdle),
      [false, true],
      "later settings correction proceeds without replaying the abandoned write"
    );
    fixedOutboxTime = null;

    const settingsWrites = () =>
      seenMethods
        .filter(({ method }) => method === "settings.update")
        .map(({ params }) => params.patch.unloadSnoozedWhenIdle);
    const assertSnoozeCancelled = () => {
      assert.equal(
        seenMethods.some(({ method }) => method === "session.snooze"),
        false
      );
      assert.equal(coreOutbox.getState().sessions[laneA]?.snoozedUntil ?? null, null);
      assert.equal(coreOutbox.getState().ui.toast?.message, "Snooze not sent: settings unconfirmed");
    };
    failMode = "hold_fleet";
    seenMethods.length = 0;
    coreOutbox.updateFleetSettings({ projectsBaseDir: "/fleet" });
    coreOutbox.updateMachineSettings("gpu-remote", { projectsBaseDir: "/gpu" });
    await nextTurn();
    const folderWrites = () =>
      seenMethods
        .filter(({ method }) => method === "settings.update")
        .map(({ params }) => params.patch.projectsBaseDir);
    assert.deepEqual(folderWrites(), ["/fleet"], "a machine value waits for the shared one it may equal until then");
    failMode = "ok";
    releaseHeldFleet();
    await nextTurn();
    assert.deepEqual(folderWrites(), ["/fleet", "/gpu"]);

    for (const failure of ["settings_unsent", "settings_rejected"]) {
      failMode = failure;
      seenMethods.length = 0;
      coreOutbox.clearToast();
      coreOutbox.updateMachineSettings("gpu-remote", { unloadSnoozedWhenIdle: false });
      coreOutbox.snoozeThread(laneA, Date.now() + 60_000);
      coreOutbox.updateMachineSettings("gpu-remote", { unloadSnoozedWhenIdle: true });
      await nextTurn();
      assertSnoozeCancelled();
      assert.deepEqual(settingsWrites(), [false, true], "terminal failure leaves later settings unblocked");
    }

    failMode = "settings_admission";
    const confirmedPeerSettings = { unloadSnoozedWhenIdle: true, unloadGraceSeconds: 10 };
    settingsAckSeq = settingsSnapshot.snapshot.head_seq + 2;
    host._activeWsPush?.({
      type: "event",
      event: "state.snapshot",
      core_id: "rem-gpu",
      data: {
        snapshot: {
          ...settingsSnapshot.snapshot,
          head_seq: settingsAckSeq - 1,
          settings: confirmedPeerSettings,
          settings_overrides: confirmedPeerSettings,
        },
      },
    });
    await nextTurn();
    assert.equal(coreOutbox.getMachineSettings("gpu-remote").unloadSnoozedWhenIdle, true);
    const stallAdmission = [0, 1].map((i) =>
      coreOutbox
        .getDaemonClient()
        .request("session.settle", { machine: "gpu-remote", tab_id: `saturated-admission-${i}` }, { timeoutMs: 30000 })
    );
    await nextTurn();
    assert.equal(releaseSaturated.length, 2);
    seenMethods.length = 0;
    coreOutbox.clearToast();
    coreOutbox.updateMachineSettings("gpu-remote", { unloadSnoozedWhenIdle: false, unloadGraceSeconds: 21 });
    coreOutbox.snoozeThread(laneA, Date.now() + 60_000);
    coreOutbox.updateMachineSettings("gpu-remote", { unloadGraceSeconds: 45 });
    assert.equal(coreOutbox.getMachineSettings("gpu-remote").unloadSnoozedWhenIdle, false);
    assert.equal(coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds, 45);
    await nextTurn();
    assert.deepEqual(settingsWrites(), [], "settings has not acquired a WS slot");
    assert.equal(rpcDeadlines.size, 1, "only the settings slot-admission timer is pending");
    const [expireAdmission] = rpcDeadlines;
    rpcDeadlines.delete(expireAdmission);
    expireAdmission();
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadSnoozedWhenIdle,
      true,
      "failed setting reverts to confirmed On"
    );
    assert.equal(coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds, 45, "newer edit remains optimistic");
    assert.deepEqual(settingsWrites(), [], "newer settings are still behind the two held WS slots");
    for (const release of releaseSaturated.splice(0)) release();
    await Promise.all(stallAdmission);
    await nextTurn();
    assertSnoozeCancelled();
    assert.deepEqual(settingsWrites(), [undefined], "only the newer grace edit reaches the wire");
    assert.equal(coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds, 45, "ACK preserves the newer edit");
    host._activeWsPush?.({
      type: "event",
      event: "state.patch",
      core_id: "rem-gpu",
      seq: settingsAckSeq - 1,
      data: { machine: "gpu-remote", kind: "update_settings", payload: confirmedPeerSettings },
    });
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      45,
      "an older event cannot undo the ACK"
    );

    failMode = "project_override_admission";
    const customRule = { mode: "custom", worktreeSettledAfterDays: 3 };
    const projectOverrides = { "gpu-remote::/tmp/project-c": customRule };
    host._activeWsPush?.({
      type: "event",
      event: "state.snapshot",
      core_id: "rem-gpu",
      data: {
        snapshot: {
          ...settingsSnapshot.snapshot,
          head_seq: settingsAckSeq + 1,
          settings: { projectCleanupOverrides: projectOverrides },
          settings_overrides: { projectCleanupOverrides: projectOverrides },
        },
      },
    });
    await nextTurn();
    const heldOverrideSlots = [0, 1].map((i) =>
      coreOutbox.getDaemonClient().request(
        "session.settle",
        {
          machine: "gpu-remote",
          tab_id: `saturated-override-${i}`,
        },
        { timeoutMs: 30000 }
      )
    );
    await nextTurn();
    seenMethods.length = 0;
    coreOutbox.updateMachineSettings("gpu-remote", {
      projectCleanupOverrides: { "gpu-remote::/tmp/project-a": customRule },
    });
    coreOutbox.updateMachineSettings("gpu-remote", {
      projectCleanupOverrides: { "gpu-remote::/tmp/project-b": customRule },
    });
    await nextTurn();
    assert.deepEqual(Object.keys(coreOutbox.getMachineSettings("gpu-remote").projectCleanupOverrides).sort(), [
      "gpu-remote::/tmp/project-a",
      "gpu-remote::/tmp/project-b",
      "gpu-remote::/tmp/project-c",
    ]);
    assert.equal(rpcDeadlines.size, 1, "only the first project edit is waiting for admission");
    const [expireOverride] = rpcDeadlines;
    rpcDeadlines.delete(expireOverride);
    expireOverride();
    await nextTurn();
    assert.deepEqual(
      Object.keys(coreOutbox.getMachineSettings("gpu-remote").projectCleanupOverrides).sort(),
      ["gpu-remote::/tmp/project-b", "gpu-remote::/tmp/project-c"],
      "dropping an edit removes it from the projected map"
    );
    for (const release of releaseSaturated.splice(0)) release();
    await Promise.all(heldOverrideSlots);
    await nextTurn();
    assert.deepEqual(
      seenMethods
        .filter(({ method }) => method === "settings.update")
        .map(({ params }) => Object.keys(params.patch.projectCleanupOverrides).sort()),
      [["local::/tmp/project-b", "local::/tmp/project-c"]],
      "the second write replaces the map without resurrecting the first edit"
    );
    // Local project cleanup edits compose the same way: a dropped edit is not carried forward.
    const projectNames = (map) =>
      Object.keys(map || {})
        .map((k) => k.split("/").pop())
        .sort();
    const heldLocalSlots = [0, 1].map((i) =>
      coreOutbox
        .getDaemonClient()
        .request("session.settle", { tab_id: `saturated-local-override-${i}` }, { timeoutMs: 30000 })
    );
    await nextTurn();
    seenMethods.length = 0;
    coreOutbox.updateSettings({ projectCleanupOverrides: { "/tmp/project-d": customRule } });
    coreOutbox.updateSettings({ projectCleanupOverrides: { "/tmp/project-e": customRule } });
    await nextTurn();
    assert.deepEqual(projectNames(coreOutbox.getSettings().projectCleanupOverrides), ["project-d", "project-e"]);
    assert.equal(rpcDeadlines.size, 1, "only the first local project edit is waiting for admission");
    const [expireLocalOverride] = rpcDeadlines;
    rpcDeadlines.delete(expireLocalOverride);
    expireLocalOverride();
    await nextTurn();
    assert.deepEqual(
      projectNames(coreOutbox.getSettings().projectCleanupOverrides),
      ["project-e"],
      "dropping a local edit removes it from the projected map"
    );
    for (const release of releaseSaturated.splice(0)) release();
    await Promise.all(heldLocalSlots);
    await nextTurn();
    assert.deepEqual(
      seenMethods
        .filter(({ method }) => method === "settings.update")
        .map(({ params }) => projectNames(params.patch.projectCleanupOverrides)),
      [["project-e"]],
      "the second local write does not resurrect the dropped edit"
    );
    // Two toggles on one project rule carry only their own field: a Delete toggle that was not
    // sent must not ride along with a later Merge toggle.
    const projectE = Object.keys(coreOutbox.getSettings().projectCleanupOverrides).find((k) =>
      k.endsWith("/project-e")
    );
    const heldFieldSlots = [0, 1].map((i) =>
      coreOutbox
        .getDaemonClient()
        .request("session.settle", { tab_id: `saturated-local-field-${i}` }, { timeoutMs: 30000 })
    );
    await nextTurn();
    seenMethods.length = 0;
    coreOutbox.updateSettings({
      projectCleanupOverrides: {
        [projectE]: coreOutbox.projectCleanupFieldPatch({ worktreeOnDelete: true }),
      },
    });
    coreOutbox.updateSettings({
      projectCleanupOverrides: {
        [projectE]: coreOutbox.projectCleanupFieldPatch({ worktreeOnMerge: true }),
      },
    });
    await nextTurn();
    assert.equal(coreOutbox.getSettings().projectCleanupOverrides[projectE].worktreeOnDelete, true);
    assert.equal(rpcDeadlines.size, 1, "only the Delete toggle is waiting for admission");
    const [expireDeleteToggle] = rpcDeadlines;
    rpcDeadlines.delete(expireDeleteToggle);
    expireDeleteToggle();
    await nextTurn();
    assert.notEqual(
      coreOutbox.getSettings().projectCleanupOverrides[projectE].worktreeOnDelete,
      true,
      "dropping the Delete toggle removes it from the projected rule"
    );
    for (const release of releaseSaturated.splice(0)) release();
    await Promise.all(heldFieldSlots);
    await nextTurn();
    const sentRules = seenMethods
      .filter(({ method }) => method === "settings.update")
      .map(({ params }) => params.patch.projectCleanupOverrides[projectE]);
    assert.equal(sentRules.length, 1);
    assert.equal(sentRules[0].worktreeOnMerge, true);
    assert.notEqual(sentRules[0].worktreeOnDelete, true, "the Merge toggle does not send the unsent Delete toggle");
    assert.equal(sentRules[0].worktreeSettledAfterDays, 3, "the Merge toggle keeps the rest of the rule");
    assert.equal(sentRules[0].$fields, undefined, "field patches never reach the wire");
    // A toggle made while the edit to Custom was still queued does nothing once that edit is
    // dropped: it must not send the unsent Custom rule.
    const heldModeSlots = [0, 1].map((i) =>
      coreOutbox
        .getDaemonClient()
        .request("session.settle", { tab_id: `saturated-local-mode-${i}` }, { timeoutMs: 30000 })
    );
    await nextTurn();
    seenMethods.length = 0;
    coreOutbox.updateSettings({ projectCleanupOverrides: { "/tmp/project-f": customRule } });
    const projectF = Object.keys(coreOutbox.getSettings().projectCleanupOverrides).find((k) =>
      k.endsWith("/project-f")
    );
    coreOutbox.updateSettings({
      projectCleanupOverrides: { [projectF]: coreOutbox.projectCleanupFieldPatch({ worktreeOnMerge: true }) },
    });
    await nextTurn();
    assert.equal(coreOutbox.getSettings().projectCleanupOverrides[projectF].worktreeOnMerge, true);
    const [expireModeEdit] = rpcDeadlines;
    rpcDeadlines.delete(expireModeEdit);
    expireModeEdit();
    await nextTurn();
    assert.equal(
      coreOutbox.getSettings().projectCleanupOverrides[projectF],
      undefined,
      "dropping the Custom edit leaves no rule for the project"
    );
    for (const release of releaseSaturated.splice(0)) release();
    await Promise.all(heldModeSlots);
    await nextTurn();
    assert.equal(
      seenMethods.filter(({ method }) => method === "settings.update").length,
      0,
      "a toggle that changes nothing is dropped instead of sending the captured map"
    );
    // Setting a field to the value the confirmed rule already has is also a no-op: the merge
    // keeps the key where it was, so nothing is sent.
    seenMethods.length = 0;
    coreOutbox.updateSettings({
      projectCleanupOverrides: { [projectE]: coreOutbox.projectCleanupFieldPatch({ worktreeOnMerge: true }) },
    });
    await nextTurn();
    await nextTurn();
    assert.equal(
      seenMethods.filter(({ method }) => method === "settings.update").length,
      0,
      "a toggle to the value already confirmed sends nothing"
    );

    {
      const machine = "gpu-remote";
      const cleanup = "projectCleanupOverrides";
      const fetch = "projectGitAutoFetchOverrides";
      const interval = "gitAutoFetchMinutes";
      const project = (alias, name) => `${alias}::/tmp/fetch-${name}`;
      const localA = project("local", "a");
      const localB = project("local", "b");
      const localC = project("local", "c");
      const remoteA = project(machine, "a");
      const remoteB = project(machine, "b");
      const remoteC = project(machine, "c");
      const off = { mode: "off" };
      const fetchRule = { mode: "custom", minutes: 45 };
      const peer = { seq: settingsAckSeq + 1, settings: {}, releaseIntervalUpdate: null };
      autoFetchPeer = peer;
      const pushPeerSnapshot = (patch) => {
        Object.assign(peer.settings, patch);
        host._activeWsPush?.({
          type: "event",
          event: "state.snapshot",
          core_id: "rem-gpu",
          data: {
            snapshot: {
              ...settingsSnapshot.snapshot,
              head_seq: ++peer.seq,
              settings: peer.settings,
              settings_overrides: peer.settings,
            },
          },
        });
      };
      const remoteMap = (key) => JSON.parse(JSON.stringify(coreOutbox.getMachineSettings(machine)[key]));

      // A fetch-only settings event is aliased to the peer, never installed locally.
      peer.settings[fetch] = { [localA]: fetchRule, [localB]: off };
      host._activeWsPush?.({
        type: "event",
        event: "state.patch",
        core_id: "rem-gpu",
        seq: ++peer.seq,
        data: { machine, kind: "update_settings", payload: peer.settings },
      });
      await nextTurn();
      assert.deepEqual(remoteMap(fetch), { [remoteA]: fetchRule, [remoteB]: off });
      assert.deepEqual(Object.keys(coreOutbox.getSettings()[fetch]), []);
      assert.equal(coreOutbox.getSettings()[interval], 15);

      // Use snapshots for the rebase so it does not depend on the live patch coalescing timer.
      pushPeerSnapshot({ [cleanup]: { [localA]: off, [localB]: customRule } });
      await nextTurn();
      coreOutbox.updateMachineSettings(machine, { [interval]: 25 });
      await nextTurn();
      assert.equal(typeof peer.releaseIntervalUpdate, "function");
      seenMethods.length = 0;
      coreOutbox.updateMachineSettings(machine, { [cleanup]: { [remoteA]: customRule } });
      coreOutbox.updateMachineSettings(machine, { [fetch]: { [remoteA]: off } });
      pushPeerSnapshot({
        [cleanup]: { ...peer.settings[cleanup], [localC]: off },
        [fetch]: { ...peer.settings[fetch], [localC]: fetchRule },
      });
      await nextTurn();
      const expectedCleanup = { [remoteA]: customRule, [remoteB]: customRule, [remoteC]: off };
      const expectedFetch = { [remoteA]: off, [remoteB]: off, [remoteC]: fetchRule };
      assert.deepEqual(remoteMap(cleanup), expectedCleanup, "optimistic cleanup uses the latest cleanup map");
      assert.deepEqual(remoteMap(fetch), expectedFetch, "custom-to-off replaces the entry, including minutes");

      peer.releaseIntervalUpdate();
      await nextTurn();
      const peerWrites = seenMethods.filter(({ method }) => method === "settings.update");
      assert.deepEqual(
        peerWrites.map(({ params }) => params.patch),
        [
          { [cleanup]: { [localA]: customRule, [localB]: customRule, [localC]: off } },
          { [fetch]: { [localA]: off, [localB]: off, [localC]: fetchRule } },
        ],
        "queued cleanup and fetch writes rebase independently and use local:: on the wire"
      );
      assert.deepEqual(remoteMap(cleanup), expectedCleanup);
      assert.deepEqual(remoteMap(fetch), expectedFetch);
      assert.deepEqual(Object.keys(coreOutbox.getSettings()[fetch]), []);
      assert.equal(coreOutbox.getSettings()[interval], 15);

      coreOutbox.updateMachineSettings(machine, { [fetch]: { [remoteA]: null, [remoteB]: { mode: "inherit" } } });
      await nextTurn();
      assert.deepEqual(remoteMap(fetch), { [remoteC]: fetchRule }, "null and inherit remove only their fetch entries");

      coreOutbox.resetMachineSettings(machine, interval);
      assert.equal(coreOutbox.getMachineSettings(machine)[interval], 15);
      await nextTurn();
      assert.equal(coreOutbox.hasMachineOverride(machine, interval), false);
      assert.deepEqual(remoteMap(fetch), { [remoteC]: fetchRule }, "resetting the interval keeps project fetch rules");
      assert.deepEqual(remoteMap(cleanup), expectedCleanup);

      coreOutbox.updateMachineSettings(machine, { [interval]: 25 });
      await nextTurn();
      coreOutbox.resetMachineSettings(machine, fetch);
      assert.deepEqual(remoteMap(fetch), {});
      await nextTurn();
      assert.equal(coreOutbox.hasMachineOverride(machine, fetch), false);
      assert.equal(coreOutbox.getMachineSettings(machine)[interval], 25, "resetting the map keeps the interval");
      assert.deepEqual(remoteMap(cleanup), expectedCleanup, "resetting a fetch key never resets cleanup");
      autoFetchPeer = null;

      for (const key of coreOutbox.PROJECT_OVERRIDE_MAP_KEYS) {
        const defaults = coreOutbox.DEFAULT_SETTINGS[key];
        assert.notStrictEqual(coreOutbox.getSettings()[key], defaults);
        assert.notStrictEqual(coreOutbox.getMachineSettings(null, coreOutbox.DEFAULT_SETTINGS)[key], defaults);
        assert.notStrictEqual(coreOutbox.getMachineSettings("unconfigured-peer")[key], defaults);
        coreOutbox.resetMachineSettings(null, key);
        const reset = coreOutbox.getSettings()[key];
        assert.deepEqual(Object.keys(reset), [], "the optimistic reset exposes an empty override map");
        assert.notStrictEqual(reset, defaults, "a reset never exposes the default map by reference");
      }
      await nextTurn();
    }

    // A restarted peer (store restored) disconnects first, which clears its ACK; the resync
    // snapshot then sets the new baseline below the old ACK.
    host._activeWsPush?.({
      type: "event",
      event: "peer.status",
      data: { name: "gpu-remote", core_id: "rem-gpu", state: "disconnected" },
    });
    host._activeWsPush?.({
      type: "event",
      event: "peer.status",
      data: { name: "gpu-remote", core_id: "rem-gpu", state: "connected" },
    });
    await nextTurn();
    const restoredSettings = { unloadGraceSeconds: 77 };
    fullSnapshotOverride = {
      seq: 1,
      local_core_id: "local-1",
      machines: {
        "local-1": { core_id: "local-1", head_seq: 1, sessions: {}, projects: {}, settings: {} },
        "rem-gpu": {
          ...settingsSnapshot.snapshot,
          core_id: "rem-gpu",
          machine: "gpu-remote",
          head_seq: 1,
          settings: restoredSettings,
          settings_overrides: restoredSettings,
        },
      },
      peers: coreOutbox.getDaemonPeers(),
    };
    host._activeWsPush?.({ type: "event", event: "sync.reset_required", data: {} });
    await nextTurn();
    await nextTurn();
    fullSnapshotOverride = null;
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      77,
      "a snapshot requested after the ACK sets the new baseline"
    );
    failMode = "settings_admission";
    settingsAckSeq = 2;
    coreOutbox.updateMachineSettings("gpu-remote", { unloadGraceSeconds: 78 });
    await nextTurn();
    host._activeWsPush?.({
      type: "event",
      event: "state.patch",
      core_id: "rem-gpu",
      seq: 1,
      data: { machine: "gpu-remote", kind: "update_settings", payload: restoredSettings },
    });
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      78,
      "the new history's ACK applies and still guards against older events"
    );
    // reset_required can be plain event overflow with the peer still connected; the composite
    // snapshot then carries the hub's cached peer state, which must not undo the peer ACK.
    fullSnapshotOverride = {
      seq: 1,
      local_core_id: "local-1",
      machines: {
        "local-1": { core_id: "local-1", head_seq: 1, sessions: {}, projects: {}, settings: {} },
        "rem-gpu": {
          ...settingsSnapshot.snapshot,
          core_id: "rem-gpu",
          machine: "gpu-remote",
          head_seq: 1,
          settings: restoredSettings,
          settings_overrides: restoredSettings,
        },
      },
      peers: coreOutbox.getDaemonPeers(),
    };
    host._activeWsPush?.({ type: "event", event: "sync.reset_required", data: { reason: "ws_pace_overflow" } });
    await nextTurn();
    await nextTurn();
    fullSnapshotOverride = null;
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      78,
      "an overflow reset keeps the peer ACK against a cached peer snapshot"
    );
    // An ordinary reconnect resync is the same history: a stale snapshot must not undo the ACK.
    fullSnapshotOverride = {
      seq: 1,
      local_core_id: "local-1",
      machines: {
        "local-1": { core_id: "local-1", head_seq: 1, sessions: {}, projects: {}, settings: {} },
        "rem-gpu": {
          ...settingsSnapshot.snapshot,
          core_id: "rem-gpu",
          machine: "gpu-remote",
          head_seq: 1,
          settings: restoredSettings,
          settings_overrides: restoredSettings,
        },
      },
      peers: coreOutbox.getDaemonPeers(),
    };
    await coreOutbox.reconnectDaemon();
    await nextTurn();
    await nextTurn();
    fullSnapshotOverride = null;
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      78,
      "an ordinary resync keeps the ACK watermark against an older snapshot"
    );
    // A local sync_since snapshot starts a new history only for the local core; a cached peer
    // snapshot fetched in that same resync must not undo the remote ACK.
    syncSinceOverride = {
      mode: "snapshot",
      core_id: "local-1",
      snapshot: { core_id: "local-1", head_seq: 1, sessions: {}, projects: {}, settings: {} },
    };
    fullSnapshotOverride = {
      local_core_id: "local-1",
      machines: {
        "rem-gpu": {
          ...settingsSnapshot.snapshot,
          core_id: "rem-gpu",
          machine: "gpu-remote",
          head_seq: 1,
          settings: restoredSettings,
          settings_overrides: restoredSettings,
        },
      },
      peers: [],
    };
    seenMethods.length = 0;
    await coreOutbox.reconnectDaemon();
    await nextTurn();
    await nextTurn();
    syncSinceOverride = null;
    fullSnapshotOverride = null;
    assert.ok(
      seenMethods.some(({ method, params }) => method === "state.snapshot" && !params?.machine),
      "the snapshot-mode resync read the hub's copy of the peers"
    );
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      78,
      "a local sync_since snapshot keeps the remote ACK watermark"
    );
    // A snapshot of the same history that was read before the ACK can still arrive after it
    // (the hub runs reads and writes concurrently). It must not undo the ACK.
    const restoredSnapshot = (history) => ({
      type: "event",
      event: "state.snapshot",
      core_id: "rem-gpu",
      data: {
        snapshot: {
          ...settingsSnapshot.snapshot,
          core_id: "rem-gpu",
          machine: "gpu-remote",
          head_seq: 1,
          settings: restoredSettings,
          settings_overrides: restoredSettings,
          ...(history ? { history } : {}),
        },
      },
    });
    host._activeWsPush?.(restoredSnapshot(null));
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      78,
      "a late snapshot of the same history keeps the ACK watermark"
    );
    // A peer that restores its store while its session stays up: the hub sees the fresh read go
    // below what it had observed and names a new history, which replaces the old watermark.
    host._activeWsPush?.(restoredSnapshot("hub-boot:1"));
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      77,
      "a snapshot of a new history replaces the ACK watermark"
    );
    // A reply forwarded straight from the peer (a targeted read) names no history. Once an ACK
    // is held under a known history, such a reply is the same history as far as the app knows:
    // the seq comparison keeps the ACK.
    coreOutbox.updateMachineSettings("gpu-remote", { unloadGraceSeconds: 79 });
    await nextTurn();
    host._activeWsPush?.(restoredSnapshot(null));
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      79,
      "a snapshot without a history keeps an ACK held under a known history"
    );
    host._activeWsPush?.(restoredSnapshot("hub-boot:1"));
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      79,
      "the history is still the one the ACK was recorded under"
    );
    // The hub stamps a relayed reply with the history that ran it. A reply that left before a
    // replacement snapshot can be queued behind it; it is from a store that is gone, so its
    // outcome is unknown until a snapshot of the current history resolves it.
    const currentSettings = { ...restoredSettings, unloadGraceSeconds: 79 };
    targetedSnapshots.set("gpu-remote", {
      local_core_id: "rem-gpu",
      snapshot: {
        ...settingsSnapshot.snapshot,
        core_id: "rem-gpu",
        machine: "gpu-remote",
        head_seq: 1,
        history: "hub-boot:1",
        settings: currentSettings,
        settings_overrides: currentSettings,
      },
    });
    settingsReplyHistory = "hub-boot:0";
    settingsAckSeq = 3;
    seenMethods.length = 0;
    const clockBefore = fixedOutboxTime;
    fixedOutboxTime = Date.now();
    coreOutbox.updateMachineSettings("gpu-remote", { unloadGraceSeconds: 80 });
    await nextTurn();
    await nextTurn();
    assert.ok(
      seenMethods.some(({ method, params }) => method === "state.snapshot" && params?.machine === "gpu-remote"),
      "a reply from a replaced history fetches the current state"
    );
    const staleEntries = (host.shared.get("keep.rpcOutbox") || []).filter((e) => e.method === "settings.update");
    assert.deepEqual(
      staleEntries.map((e) => e.phase),
      ["sent-unknown"],
      "the stale reply leaves the write unknown instead of confirming it"
    );
    // The current history never shows that write, so it expires and the value returns to 79.
    assert.equal(rpcDeadlines.size, 1, "the unknown write waits for its settings deadline");
    const [expireStale] = rpcDeadlines;
    rpcDeadlines.delete(expireStale);
    fixedOutboxTime += 20_001;
    expireStale();
    fixedOutboxTime = clockBefore;
    await nextTurn();
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).filter((e) => e.method === "settings.update").length,
      0,
      "the expired write leaves the queue"
    );
    assert.equal(coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds, 79);
    settingsReplyHistory = "hub-boot:1";
    settingsAckSeq = 4;
    coreOutbox.updateMachineSettings("gpu-remote", { unloadGraceSeconds: 81 });
    await nextTurn();
    assert.equal(
      coreOutbox.getMachineSettings("gpu-remote").unloadGraceSeconds,
      81,
      "a reply from the installed history applies"
    );
    settingsReplyHistory = null;
    coreOutbox.clearToast();
    targetedSnapshots.clear();
    // Restore the two thread fixtures used by the remaining timeout checks.
    host._activeWsPush?.(remoteSnapshot(false));
    await nextTurn();

    for (const settled of [true, false]) {
      coreOutbox.clearToast();
      failMode = "timeout";
      seenMethods.length = 0;
      coreOutbox.settleThread(laneA);
      await nextTurn();
      assert.equal(rpcDeadlines.size, 1, "one 20s mutation deadline");
      for (const expire of [...rpcDeadlines]) {
        rpcDeadlines.delete(expire);
        expire();
      }
      await nextTurn();
      assert.equal(coreOutbox.getState().ui.checkingResult, true, "timeout shows the non-final checking state");
      assert.equal(coreOutbox.getState().ui.toast, null);
      assert.equal(
        coreOutbox.getState().sessions[laneA].shelf,
        "settled",
        "timeout preserves the optimistic projection"
      );
      assert.equal(coreOutbox.getState().sessions[laneB].shelf, "active");
      host._activeWsPush?.({
        type: "event",
        event: "session.upserted",
        core_id: "rem-gpu",
        data: { machine: "gpu-remote", session: mkSessionView({ id: "lane-b", machine: "gpu-remote" }) },
      });
      await nextTurn();
      assert.equal(coreOutbox.getState().ui.checkingResult, true, "an unrelated peer patch cannot settle A");
      host._activeWsPush?.(remoteSnapshot(settled));
      await nextTurn();
      assert.equal(coreOutbox.getState().ui.checkingResult, false);
      assert.equal(coreOutbox.getState().sessions[laneA].shelf, settled ? "settled" : "active");
      assert.equal(
        coreOutbox.getState().ui.toast?.message ?? null,
        settled ? null : "No reply. The change may still have gone through."
      );
      assert.deepEqual(settleCalls(), [["gpu-remote", "lane-a", true]], "the mutation is never resent");
    }

    coreOutbox.clearToast();
    failMode = "hold";
    seenMethods.length = 0;
    coreOutbox.settleThread(laneA);
    await nextTurn();
    assert.deepEqual(settleCalls(), [["gpu-remote", "lane-a", true]]);
    coreOutbox.stopDaemonSync({ disconnect: true });
    await nextTurn();
    assert.equal(coreOutbox.getState().sessions[laneA].shelf, "settled", "owner close preserves projected Settle");
    assert.equal(coreOutbox.getState().ui.checkingResult, true, "teardown delivery loss remains unknown");
    assert.equal(coreOutbox.getState().ui.toast, null, "a handed-off action was not dropped before sending");
    releaseHeldSettle();
    failMode = "ok";
    coreOutbox.startDaemonSync();
    await nextTurn();
    host._activeWsPush?.(remoteSnapshot(true));
    await nextTurn();
    assert.equal(coreOutbox.getState().ui.checkingResult, false);
    assert.equal(coreOutbox.getState().ui.toast, null);
    assert.deepEqual(settleCalls(), [["gpu-remote", "lane-a", true]], "replacement owner does not resend");

    host._activeWsPush?.(remoteSnapshot(false));
    await nextTurn();
    failMode = "hold";
    coreOutbox.settleThread(laneA);
    await nextTurn();
    coreOutbox.stopDaemonSync({ disconnect: false });
    releaseHeldSettle({ session: mkSessionView({ id: "lane-a", machine: "gpu-remote", shelf: "settled" }) });
    await nextTurn();
    assert.equal(
      host.shared.get("keep.state").sessions[laneA].shelf,
      "settled",
      "late ack applies across owner tokens"
    );
    assert.equal(host.shared.get("keep.rpcOutbox").length, 0, "late ack releases the retained flight");
    assert.equal(coreOutbox.getState().ui.toast, null);

    seenMethods.length = 0;
    const evictedSettings = { id: "settings-before-cap", method: "settings.update", params: { machine: "gpu-remote" } };
    host.shared.set("keep.rpcOutbox", [
      evictedSettings,
      ...Array.from({ length: 199 }, (_, i) => ({
        id: `capacity-${i}`,
        method: "session.mark_seen",
        params: { tab_id: `local-${i}` },
        phase: "handed-off",
      })),
    ]);
    coreOutbox.snoozeThread(laneA, Date.now() + 60_000);
    assert.equal(
      host.shared.get("keep.rpcOutbox").length,
      199,
      "capacity eviction retires settings and its new dependent"
    );
    assertSnoozeCancelled();

    unbindSync();
  } finally {
    coreOutbox.stopDaemonSync({ disconnect: true });
    coreOutbox.clearToast();
    host.shared.clear();
    host.wsMockActive = false;
    host.rpcHandler = prevHandlerK;
    host.spaces = prevSpacesK;
    host.panes = prevPanesK;
  }

  console.log(
    "PASS Part K: QuickJS no-timer KeepClient, UTF-8 fallback, toast expiry & outbox transient/permanent error handling"
  );
}

// ── Part L: WebSocket Closed-Write Auto-Recovery, Tombstone Tab Close & Dormant Merge ──
{
  // 1. KeepClient handles ws.read() === null EOF and auto-recovers from "WebSocket connection is closed" write error
  let wsConnSeq = 0;
  let readConfigSeq = 0;
  let closedSocketMode = "normal";
  let socketCloseCalls = 0;
  const eofAndRetryWsMod = {
    WebSocket: {
      connect: async (url) => {
        const mySeq = ++wsConnSeq;
        const queue = [];
        const waiters = [];
        let closed = false;
        const pushFrame = (obj) => {
          if (closed) return;
          const line = JSON.stringify(obj);
          if (waiters.length > 0) waiters.shift().resolve(line);
          else queue.push(line);
        };
        return {
          write: async (line) => {
            const msg = JSON.parse(String(line));
            if (msg.type === "hello") {
              queueMicrotask(() =>
                pushFrame({
                  type: "welcome",
                  id: msg.id,
                  ok: true,
                  negotiated_schema: msg.client?.schema_version ?? 3,
                  server_schema_range: { min: 3, max: 3 },
                  server_version: "0.7.1",
                  local_core_id: "c-rec",
                  session: "default",
                })
              );
            } else if (msg.type === "req") {
              if (closedSocketMode === "fail_write_once" && mySeq === 1) {
                throw new Error("WebSocket connection is closed");
              }
              queueMicrotask(() =>
                pushFrame({
                  type: "res",
                  id: msg.id,
                  ok: true,
                  result: {
                    url,
                    conn: mySeq,
                    method: msg.method,
                    dirs: [{ name: "src", path: "/tmp/src", isGit: true }],
                    total: 1,
                  },
                })
              );
            }
          },
          read: () => {
            if (queue.length > 0) return Promise.resolve(queue.shift());
            if (closed) return Promise.resolve(null);
            return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
          },
          close: async () => {
            socketCloseCalls++;
            closed = true;
            while (waiters.length > 0) waiters.shift().resolve(null);
          },
          triggerEof: () => {
            closed = true;
            while (waiters.length > 0) waiters.shift().resolve(null);
          },
        };
      },
    },
  };

  const schemaL = loadEsmInVm(SCHEMA_PATH);
  const clientLMod = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schemaL, websocket: eofAndRetryWsMod });
  const cL = new clientLMod.KeepClient({
    autoReconnect: false,
    readWsConfig: async () => ({ url: `ws://127.0.0.1:${5000 + ++readConfigSeq}/ws`, token: `tok-${readConfigSeq}` }),
  });

  await cL.connect();
  assert.equal(wsConnSeq, 1);
  // EOF via null resolves read loop cleanly -> status becomes disconnected
  cL._ws.triggerEof();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    cL.getStatus().status,
    "disconnected",
    "ws.read() === null EOF breaks read loop and transitions to disconnected"
  );

  // Simulate an active socket whose underlying actor died mid-write with "WebSocket connection is closed"
  wsConnSeq = 0;
  readConfigSeq = 0;
  socketCloseCalls = 0;
  await cL.connect();
  assert.equal(wsConnSeq, 1);
  closedSocketMode = "fail_write_once";
  const recoveredRes = await cL.request("fs.dirs", { path: "~" });
  assert.equal(wsConnSeq, 2, "Closed-socket write failure invalidates old WS and opens a fresh connection");
  assert.equal(readConfigSeq, 2, "Recovery re-reads fresh ws.json before reconnecting");
  assert.ok(socketCloseCalls >= 1, "Broken socket is closed during invalidation");
  assert.equal(recoveredRes.conn, 2, "Request transparently retries once on reconnected socket");
  assert.equal(recoveredRes.dirs[0]?.name, "src");
  await cL.disconnect({ keepReconnectFalse: true });

  // 2. releaseTransientRpcClient disconnects overlay client when !_daemonSyncOwner, preserves when _daemonSyncOwner=true
  const { client: qjsClientL, coreQjs: coreL } = (() => {
    const schema = loadEsmInVm(SCHEMA_PATH);
    const i18n = loadEsmInVm(I18N_PATH);
    const client = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schema });
    const ui = loadEsmInVm(UI_PATH, { "./keep_i18n.js": i18n, "./keep_client.js": client });
    const fileStage = loadEsmInVm(FILE_STAGE_PATH);
    const coreQjs = loadEsmInVm(CORE_PATH, {
      "./keep_schema_version.js": schema,
      "./keep_client.js": client,
      "./keep_ui.js": ui,
      "./keep_file_stage.js": fileStage,
      "./keep_i18n.js": i18n,
    });
    return { client, coreQjs };
  })();

  const prevWsL = host.wsMockActive;
  const prevSpacesL = host.spaces;
  const prevPanesL = host.panes;
  const prevRunsL = host.runs;
  const prevHandlerL = host.rpcHandler;
  try {
    host.shared.clear();
    host.runs = [];
    host.wsMockActive = true;
    host.rpcHandler = async (method) => {
      if (method === "fs.stat") return { path: "~", expanded: "/tmp", exists: true, isDir: true };
      if (method === "state.snapshot") {
        return {
          seq: 1,
          local_core_id: "local-1",
          machines: {
            "local-1": { core_id: "local-1", is_local: true, snapshot: { projects: {}, sessions: {}, settings: {} } },
          },
          peers: [],
        };
      }
      return {};
    };

    const unbindDlg = coreL.bindModTimerContext({
      spawn(fn) {
        fn({ sleep: async () => {}, timer: { after() {} } });
      },
      timer: { after() {} },
    });
    await coreL.statMachinePath("~");
    const cTransient = coreL.getDaemonClient();
    assert.equal(cTransient.isConnected(), true);
    unbindDlg();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      cTransient.isConnected(),
      false,
      "releaseTransientRpcClient closes socket on overlay close when !_daemonSyncOwner"
    );

    // While _daemonSyncOwner=true (keep-sidebar owns sync), unbinding a dialog must NOT disconnect sidebar's client
    coreL.startDaemonSync();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coreL.getDaemonClient().isConnected(), true);
    const unbindDlg2 = coreL.bindModTimerContext({
      spawn(fn) {
        fn({ sleep: async () => {}, timer: { after() {} } });
      },
      timer: { after() {} },
    });
    unbindDlg2();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      coreL.getDaemonClient().isConnected(),
      true,
      "Closing dialog preserves _daemonSyncOwner keep-sidebar WebSocket"
    );

    // 3. delete_thread patch & snapshot.deleted_tabs close leftover tabs in herdr-core and mark isTabPendingDeletion
    host.spaces = [
      {
        id: "sp-del",
        name: "DelSpace",
        folder: "/tmp/delspace",
        tabs: [
          { id: "tb-del-1", index: 1, name: "web-app", named: true },
          { id: "tb-keep-1", index: 2, name: "keep", named: true },
        ],
      },
      {
        id: "sp-last",
        name: "LastSpace",
        folder: "/tmp/lastspace",
        tabs: [{ id: "tb-del-last", index: 1, name: "last", named: true }],
      },
    ];
    host.panes = [
      { pane: "p-d1", tab: "tb-del-1", mod: "keep-dormant" },
      { pane: "p-k1", tab: "tb-keep-1", mod: "keep-dormant" },
      { pane: "p-dl", tab: "tb-del-last", mod: "keep-dormant" },
    ];
    host._activeWsPush?.({
      type: "event",
      event: "state.snapshot",
      core_id: "local-1",
      data: {
        snapshot: {
          head_seq: 5,
          projects: {},
          sessions: {
            "tb-keep-1": mkSessionView({ id: "tb-keep-1", residency: "unloaded" }),
          },
          deleted_tabs: ["tb-del-last"],
          settings: {},
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coreL.isTabPendingDeletion("tb-del-last"), true, "snapshot.deleted_tabs marks tab pending deletion");

    host.runs.length = 0;
    host._activeWsPush?.({
      type: "event",
      event: "session.removed",
      core_id: "local-1",
      seq: 6,
      data: { machine: null, tab_id: "tb-del-1" },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(coreL.isTabPendingDeletion("tb-del-1"), true, "session.removed marks tab pending deletion");
    assert.equal(
      host.runs.filter((r) => r.cmd === "tab.close" || r.cmd === "space.close").length,
      0,
      "session.removed delegates close to daemon doc.set CAS"
    );

    // 4. resolveCleanupRule OFF_WORKTREE_CLEANUP_DEFAULTS & anyCleanupRuleActive + readProgramMeta
    assert.equal(coreL.DEFAULT_WORKTREE_CLEANUP.worktreeOnClose, true);
    assert.equal(coreL.OFF_WORKTREE_CLEANUP_DEFAULTS.worktreeOnClose, false);
    assert.equal(
      coreL.isCleanupRuleActive({
        mode: "custom",
        worktreeOnDelete: true,
        worktreeOnClose: true,
        worktreeOnMerge: false,
        worktreeSettledAfterDays: null,
        worktreeUnchanged: false,
        worktreeKeepWhen: "uncommitted-changes",
      }),
      false,
      "worktreeOnClose alone does not activate periodic cleanup sweeps"
    );
    const offGlobal = {
      mode: "off",
      worktreeOnDelete: true,
      worktreeOnClose: true,
      worktreeOnMerge: true,
      worktreeSettledAfterDays: 7,
      worktreeUnchanged: true,
      worktreeKeepWhen: "uncommitted-changes",
    };
    assert.equal(coreL.isCleanupRuleActive(offGlobal), false, "global mode=off is inactive even with stale toggles");
    const customWhenOff = coreL.resolveCleanupRule(
      {
        worktreeCleanup: offGlobal,
        projectCleanupOverrides: { "local::/tmp/proj": { mode: "custom", worktreeSettledAfterDays: 3 } },
      },
      "local::/tmp/proj"
    );
    assert.equal(coreL.isCleanupRuleActive(customWhenOff), true);
    assert.equal(
      customWhenOff.worktreeOnDelete,
      false,
      "custom override over mode=off inherits OFF_WORKTREE_CLEANUP_DEFAULTS instead of dirty global flags"
    );
    assert.equal(
      customWhenOff.worktreeOnClose,
      false,
      "custom override over mode=off inherits worktreeOnClose=false instead of dirty global flags"
    );
    assert.equal(coreL.anyCleanupRuleActive({ worktreeCleanup: offGlobal, projectCleanupOverrides: {} }), false);
    assert.equal(
      coreL.anyCleanupRuleActive({
        worktreeCleanup: offGlobal,
        projectCleanupOverrides: { "local::/tmp/proj": { mode: "custom", worktreeSettledAfterDays: 3 } },
      }),
      true
    );
    const metaShell = coreL.readProgramMeta("zsh");
    assert.equal(metaShell.name, "zsh");
    assert.equal(metaShell.shell, true);
    assert.equal(metaShell.agent, false);
    assert.equal(coreL.detectAgentKind(metaShell.name), null, "bare shell name never misclassified as AI harness");
  } finally {
    coreL.stopDaemonSync({ disconnect: true });
    host.shared.clear();
    host.wsMockActive = prevWsL;
    host.spaces = prevSpacesL;
    host.panes = prevPanesL;
    host.runs = prevRunsL;
    host.rpcHandler = prevHandlerL;
  }

  console.log(
    "PASS Part L: WebSocket closed-write auto-recovery, transient client release, tombstone close & dormant merge"
  );
}

// ── Part M: KeepClient Handshake EOF/Timeout, mark_seen No-Op Guard, & Overlay RPC Broker ──
{
  const schemaM = loadEsmInVm(SCHEMA_PATH);
  const hsEofWsMod = {
    WebSocket: {
      connect: async () => ({
        write: async () => {},
        read: async () => null,
        close: async () => {},
      }),
    },
  };
  const cEofMod = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schemaM, websocket: hsEofWsMod });
  const cEof = new cEofMod.KeepClient({
    autoReconnect: false,
    readWsConfig: async () => ({ url: "ws://127.0.0.1:4999/ws", token: "tok" }),
  });
  await assert.rejects(
    () => cEof.connect({ timeoutMs: 200 }),
    (err) => err?.code === "disconnected",
    "ws.read() === null during handshake rejects connect() immediately instead of hanging"
  );

  const hsHangWsMod = {
    WebSocket: {
      connect: async () => ({
        write: async () => {},
        read: () => new Promise(() => {}),
        close: async () => {},
      }),
    },
  };
  const cHangMod = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schemaM, websocket: hsHangWsMod });
  const cHang = new cHangMod.KeepClient({
    autoReconnect: false,
    readWsConfig: async () => ({ url: "ws://127.0.0.1:4998/ws", token: "tok" }),
  });
  await assert.rejects(
    () => cHang.connect({ timeoutMs: 30 }),
    (err) => err?.code === "timeout",
    "connect({ timeoutMs }) rejects cleanly on hung handshake"
  );
  await cHang.disconnect({ keepReconnectFalse: true });

  const makeCoreM = () => {
    const schema = loadEsmInVm(SCHEMA_PATH);
    const i18n = loadEsmInVm(I18N_PATH);
    const client = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schema });
    const ui = loadEsmInVm(UI_PATH, { "./keep_i18n.js": i18n, "./keep_client.js": client });
    const fileStage = loadEsmInVm(FILE_STAGE_PATH);
    return {
      core: loadEsmInVm(CORE_PATH, {
        "./keep_schema_version.js": schema,
        "./keep_client.js": client,
        "./keep_ui.js": ui,
        "./keep_file_stage.js": fileStage,
        "./keep_i18n.js": i18n,
      }),
      ui,
    };
  };

  const prevWsM = host.wsMockActive;
  const prevSpacesM = host.spaces;
  const prevHandlerM = host.rpcHandler;
  const { core: coreSidebar } = makeCoreM();
  const { core: coreOverlay, ui: uiOverlay } = makeCoreM();
  let unbindOverlay = () => {};
  try {
    host.shared.clear();
    host.helloMsgs.length = 0;
    host.spaces = [
      {
        id: "sp-m",
        name: "Proj M",
        folder: "/tmp/proj-m",
        tabs: [
          { id: "tb-read", index: 1, name: "Read Tab", named: true },
          { id: "tb-unread", index: 2, name: "Unread Tab", named: true },
        ],
      },
    ];
    coreSidebar.mutateState((d) => {
      d.sessions["tb-read"] = mkSessionView({
        id: "tb-read",
        spaceId: "sp-m",
        title: "Read Tab",
        unread: false,
        seenTurn: 3,
        lastTurn: 3,
      });
      d.sessions["tb-unread"] = mkSessionView({
        id: "tb-unread",
        spaceId: "sp-m",
        title: "Unread Tab",
        unread: true,
        seenTurn: 1,
        lastTurn: 4,
      });
    });
    host.shared.set("keep.rpcOutbox", []);
    coreSidebar.selectThread("tb-read");
    assert.equal(
      (host.shared.get("keep.rpcOutbox") || []).length,
      0,
      "selectThread does NOT enqueue session.mark_seen when already read"
    );
    coreSidebar.selectThread("tb-unread");
    const mSeenBox = host.shared.get("keep.rpcOutbox") || [];
    assert.equal(mSeenBox.length, 1, "selectThread enqueues session.mark_seen when unread is true");
    assert.equal(mSeenBox[0].method, "session.mark_seen");
    host.shared.set("keep.rpcOutbox", []);
    coreSidebar.mutateState((d) => {
      d.sessions["tb-read"] = mkSessionView({
        ...d.sessions["tb-read"],
        children: { total: 0, working: 0, attention: 0, failed: 1, done: 0, idle: 0, items: [] },
        recentFailedChildren: [{ address: "c1", status: "failed" }],
      });
    });
    coreSidebar.selectThread("tb-read");
    assert.equal(host.shared.get("keep.rpcOutbox")[0]?.method, "session.mark_seen");
    assert.equal(host.shared.get("keep.rpcOutbox")[0]?.params?.seen_turn, 3);
    host.shared.set("keep.rpcOutbox", []);
    coreSidebar.mutateState((d) => {
      d.sessions["tb-read"] = mkSessionView({
        ...d.sessions["tb-read"],
        children: { total: 0, working: 0, attention: 0, failed: 0, done: 0, idle: 0, items: [] },
        recentFailedChildren: [],
      });
    });

    host.wsMockActive = true;
    let releaseSlowDir;
    host.rpcHandler = async (method, params) => {
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: { "local-1": { snapshot: { projects: {}, sessions: {}, settings: {} } } },
          peers: [],
        };
      }
      if (method === "fs.dirs") {
        await new Promise((res) => {
          releaseSlowDir = res;
        });
        return {
          cwd: "/home/gpu",
          isGit: false,
          dirs: [{ name: `rpc-${params.machine || "local"}`, path: "/home/gpu/repo", isGit: true }],
          total: 1,
          hasMore: false,
          error: null,
        };
      }
      return {};
    };

    // Option 4A: Sync owner sends subscribe_events: true and never creates RPC_BROKER keys
    coreSidebar.startDaemonSync();
    await new Promise((r) => setTimeout(r, 30));
    const syncHello = host.helloMsgs.at(-1);
    assert.equal(syncHello?.client?.subscribe_events, true, "Persistent sync owner sets client.subscribe_events: true");
    assert.equal(host.shared.get("keep.rpcBrokerOwner"), undefined, "Deleted RPC_BROKER shared keys are never written");

    // Non-sync overlay uses lightweight herdr-mod-rpc (subscribe_events: false) and drains pending RPC before close
    unbindOverlay = uiOverlay.bindModTimerContext({
      timer: {
        after(ms, cb) {
          const t = setTimeout(cb, ms);
          t.unref?.();
        },
      },
    });
    const dirPromise = coreOverlay.listMachineDirectories("~", "gpu-box");
    await new Promise((r) => setTimeout(r, 20));
    const rpcHello = host.helloMsgs.at(-1);
    assert.equal(rpcHello?.client?.kind, "herdr-mod-rpc", "Transient overlay uses herdr-mod-rpc client kind");
    assert.equal(rpcHello?.client?.subscribe_events, false, "Transient overlay disables client.subscribe_events");

    // releaseTransientRpcClient waits for pending RPCs via waitForIdle instead of tearing down in-flight request
    unbindOverlay();
    const releasePromise = coreOverlay.releaseTransientRpcClient();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      coreOverlay.getDaemonClient()?.pendingCount?.() >= 1,
      true,
      "In-flight overlay RPC stays alive until settled"
    );
    releaseSlowDir?.();
    const dirRes = await dirPromise;
    await releasePromise;
    assert.equal(dirRes.dirs?.[0]?.name, "rpc-gpu-box", "In-flight overlay RPC resolves cleanly before disconnect");
  } finally {
    unbindOverlay();
    coreSidebar.stopDaemonSync({ disconnect: true });
    await coreOverlay.releaseTransientRpcClient().catch(() => {});
    host.shared.clear();
    host.wsMockActive = prevWsM;
    host.spaces = prevSpacesM;
    host.rpcHandler = prevHandlerM;
  }

  console.log("PASS Part M: KeepClient handshake guards, mark_seen no-op guard & Option 4A transport");
}

// ── Part N: v0.1.11 Audit Regressions (WCAG, Assets, URL Validation, Fail-Closed & Truncation) ─
{
  const parseHexRgb = (hex) => {
    const clean = String(hex || "")
      .trim()
      .replace(/^#/, "");
    return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
  };
  const relLuminance = (hex) => {
    const [r, g, b] = parseHexRgb(hex).map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatio = (fg, bg) => {
    const l1 = relLuminance(fg);
    const l2 = relLuminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const keepManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
  const keepLayout = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "layouts", "keep.json"), "utf8"));
  const themeIds = keepManifest.themes || [];
  assert.ok(
    Array.isArray(themeIds) && themeIds.length >= 2,
    "manifest.json must declare at least dark and light themes"
  );
  assert.equal(new Set(themeIds).size, themeIds.length, "manifest.json themes entries must be distinct");
  for (const id of themeIds) {
    assert.ok(
      typeof id === "string" && id.length > 0 && !id.endsWith(".json"),
      `theme ID "${id}" must omit .json suffix`
    );
  }
  assert.ok(
    themeIds.includes(keepLayout.theme?.dark) && themeIds.includes(keepLayout.theme?.light),
    "manifest.json themes must register layouts/keep.json configured dark and light theme IDs"
  );

  for (const themeId of themeIds) {
    const themeName = `${themeId}.json`;
    const themeObj = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "themes", themeName), "utf8"));
    const cols = themeObj.colors;
    const isDark = relLuminance(themeObj.colors?.surface || themeObj.background) < 0.25;
    assert.ok(typeof cols.ring === "string" && cols.ring.startsWith("#"), `${themeName}: defines ring token`);
    for (const bgKey of ["surface", "chrome", "popover", "raised"]) {
      for (const fgKey of ["foreground", "muted", "text_muted", "dim"]) {
        const cr = contrastRatio(cols[fgKey], cols[bgKey]);
        assert.ok(
          cr >= 4.5,
          `${themeName}: ${fgKey} (${cols[fgKey]}) on ${bgKey} (${cols[bgKey]}) contrast=${cr.toFixed(2)} < 4.5`
        );
      }
    }
    assert.ok(contrastRatio(cols.accent_foreground, cols.accent) >= 4.5, `${themeName}: accent button contrast >= 4.5`);

    // Also test C() semantic surface/text pairs for every registered theme (fallback + real theme tokens)
    for (const [modeLabel, tMock] of [
      [`${themeId}-fallback`, {}],
      [`${themeId}-theme`, cols],
    ]) {
      const semUi = loadEsmInVm(UI_PATH, {
        "./keep_i18n.js": i18nMod,
        "./keep_client.js": clientMod,
        herdr: {
          ...mockModules.herdr,
          settings: () => ({ ...host.settings, dark: isDark }),
          theme: () => tMock,
        },
      });
      const pal = semUi.C();
      assert.equal(pal.isDark, isDark, `${modeLabel}: C().isDark matches`);
      for (const [fgKey, bgKeys] of [
        ["fg", ["surface", "chrome", "popover", "raised", "selected"]],
        ["muted", ["surface", "chrome", "popover", "raised", "selected"]],
        ["dim", ["surface", "chrome", "popover", "raised", "selected"]],
        ["accentText", ["surface", "chrome", "popover", "raised", "selected", "accentSurface"]],
        ["fg", ["segOn", "chosen"]],
        ["muted", ["segTrack", "segHover"]],
        ["working", ["workingSurface", "popover", "chrome", "selected"]],
        ["blocked", ["blockedSurface", "popover", "chrome", "selected"]],
        ["done", ["doneSurface", "popover", "chrome", "selected"]],
        ["error", ["errorSurface", "popover", "chrome", "selected"]],
        ["indigo", ["indigoSurface", "popover", "chrome", "selected"]],
        ["violet", ["violetSurface", "popover", "chrome", "selected"]],
      ]) {
        for (const bgKey of bgKeys) {
          const cr = contrastRatio(pal[fgKey], pal[bgKey]);
          assert.ok(
            cr >= 4.5,
            `C(${modeLabel}): ${fgKey} (${pal[fgKey]}) on ${bgKey} (${pal[bgKey]}) contrast=${cr.toFixed(2)} < 4.5`
          );
        }
      }
    }
  }

  // Keep Light with overridden colors.surface=#c0c0c0 preserves WCAG AA contrast on raised surface pill pairs
  {
    const keepLightCols = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "themes", "keep-light.json"), "utf8")).colors;
    const overriddenUi = loadEsmInVm(UI_PATH, {
      "./keep_i18n.js": i18nMod,
      "./keep_client.js": clientMod,
      herdr: {
        ...mockModules.herdr,
        settings: () => ({ ...host.settings, dark: false }),
        theme: () => ({ ...keepLightCols, surface: "#c0c0c0" }),
      },
    });
    const ovPal = overriddenUi.C();
    assert.ok(
      contrastRatio(ovPal.done, ovPal.raised) >= 4.5,
      `keep-light surface=#c0c0c0: done (${ovPal.done}) on raised (${ovPal.raised}) must stay >= 4.5`
    );
  }
  const builtInThemes = [
    [
      "moss",
      true,
      {
        canvas: "#121815",
        chrome: "#0e1311",
        surface: "#151c19",
        background: "#151c19",
        popover: "#222926",
        raised: "#29302d",
        hover: "#ffffff0f",
        selected: "#ffffff1c",
        border: "#ffffff1a",
        input: "#29302d",
        foreground: "#eeeeef",
        muted: "#9aa69d",
        dim: "#6f7c73",
        accent: "#99b9cd",
        accent_text: "#99b9cd",
        accent_foreground: "#151c19",
        solid: "#eeeeef",
        solid_foreground: "#101513",
        working: "#e5c07b",
        blocked: "#f0705f",
        done: "#76a8ff",
      },
      ["#1a202d", "#2563eb", "#132035", "#3b82f6", "#0c2231", "#291e08", "#0b261d"],
    ],
    [
      "paper",
      false,
      {
        canvas: "#f8f8f5",
        chrome: "#f1f1ec",
        surface: "#ffffff",
        background: "#ffffff",
        popover: "#ffffff",
        raised: "#f2f2f2",
        hover: "#0000000d",
        selected: "#00000014",
        border: "#00000017",
        input: "#ededec",
        foreground: "#1b1b1e",
        muted: "#65666c",
        dim: "#686a70",
        accent: "#1f62d0",
        accent_text: "#1f62d0",
        accent_foreground: "#ffffff",
        solid: "#1b1b1e",
        solid_foreground: "#ffffff",
        working: "#9a6700",
        blocked: "#c93c2c",
        done: "#2f6fe4",
      },
      ["#e6eaf1", "#1d4ed8", "#dbeafe", "#cbdcf7", "#e0f2fe", "#fef3c7", "#dcfce7"],
    ],
  ];
  for (const [themeLabel, isDark, tMock, forbiddenKeepHexes] of builtInThemes) {
    const dynUi = loadEsmInVm(UI_PATH, {
      "./keep_i18n.js": i18nMod,
      "./keep_client.js": clientMod,
      herdr: {
        ...mockModules.herdr,
        settings: () => ({ ...host.settings, dark: isDark }),
        theme: () => tMock,
      },
    });
    const pal = dynUi.C();
    assert.equal(pal.isDark, isDark, `${themeLabel}: C().isDark matches`);
    for (const key of [
      "btnBg",
      "inputBg",
      "borderSubtle",
      "borderStrong",
      "focusBorder",
      "selRail",
      "accentSurface",
      "workingSurface",
      "blockedSurface",
      "doneSurface",
    ]) {
      assert.ok(
        !forbiddenKeepHexes.includes(String(pal[key]).toLowerCase()),
        `C(${themeLabel}).${key} (${pal[key]}) must not leak hardcoded Keep palette hex`
      );
    }
    for (const [fgKey, bgKeys] of [
      ["fg", ["surface", "chrome", "popover", "raised", "selected"]],
      ["muted", ["surface", "chrome", "popover", "raised", "selected"]],
      ["accentText", ["surface", "chrome", "popover", "raised", "accentSurface"]],
      ["working", ["workingSurface", "popover", "chrome"]],
      ["blocked", ["blockedSurface", "popover", "chrome"]],
      ["done", ["doneSurface", "popover", "chrome"]],
      ["error", ["errorSurface", "popover", "chrome"]],
      ["indigo", ["indigoSurface", "popover", "chrome"]],
      ["violet", ["violetSurface", "popover", "chrome"]],
    ]) {
      for (const bgKey of bgKeys) {
        const cr = contrastRatio(pal[fgKey], pal[bgKey]);
        assert.ok(
          cr >= 4.5,
          `C(${themeLabel}): ${fgKey} (${pal[fgKey]}) on ${bgKey} (${pal[bgKey]}) contrast=${cr.toFixed(2)} < 4.5`
        );
      }
    }
  }

  // Project icon OKLCH Tinted Plate contrast >= 4.5:1 across all 32 palette colors in dark & light themes
  for (const isDark of [true, false]) {
    for (let i = 0; i < core.PROJECT_PALETTE.length; i++) {
      const plate = core.deriveProjectPlateColors(core.PROJECT_PALETTE[i], i, isDark);
      const cr = contrastRatio(plate.ink, plate.plateBg);
      assert.ok(
        cr >= 4.5,
        `Project plate (${isDark ? "dark" : "light"}) #${i} ink ${plate.ink} on ${plate.plateBg} contrast=${cr.toFixed(2)} < 4.5`
      );
    }
  }

  // Static WCAG guard: zero foreground text_color/valColor uses raw c.accent (must use c.accentText)
  for (const fp of [
    ...fs
      .readdirSync(path.join(JS_ROOT, "src"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join(JS_ROOT, "src", f)),
    ...fs
      .readdirSync(path.join(JS_ROOT, "mods"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(JS_ROOT, "mods", d.name, "main.js")),
  ]) {
    const txt = fs.readFileSync(fp, "utf8");
    assert.equal(
      /\btext_color\([^)]*\bc\.accent\b/.test(txt),
      false,
      `Raw c.accent text_color in ${path.relative(JS_ROOT, fp)}`
    );
    assert.equal(
      /\bvalColor:\s*[^,\n]*\bc\.accent\b/.test(txt),
      false,
      `Raw c.accent valColor in ${path.relative(JS_ROOT, fp)}`
    );
  }

  // Zero unused SVGs in src/icons/ & zero unused i18n keys in src/keep_i18n.ts
  const allCodeTexts = [
    ...fs
      .readdirSync(path.join(JS_ROOT, "src"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => fs.readFileSync(path.join(JS_ROOT, "src", f), "utf8")),
    ...fs
      .readdirSync(path.join(JS_ROOT, "mods"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => fs.readFileSync(path.join(JS_ROOT, "mods", d.name, "main.js"), "utf8")),
    fs.readFileSync(path.join(REPO_ROOT, "config", "programs.keep.json"), "utf8"),
  ].join("\n");
  for (const iconFile of fs.readdirSync(path.join(REPO_ROOT, "src", "icons"))) {
    const base = iconFile.replace(/\.svg$/, "");
    assert.ok(
      allCodeTexts.includes(base) || allCodeTexts.includes(iconFile),
      `Unused icon asset in src/icons/: ${iconFile}`
    );
  }
  for (const k of Object.keys(i18nMod.MESSAGES.en)) {
    assert.ok(allCodeTexts.includes(k), `Unused i18n key in src/keep_i18n.js: ${k}`);
  }

  // parseGitCloneUrl rejects flags/invalid inputs and accepts valid git clone URLs
  assert.equal(core.parseGitCloneUrl("--upload-pack=evil")?.url ?? null, null, "Reject leading hyphen git URL");
  assert.equal(
    core.parseGitCloneUrl("ssh://-oProxyCommand=id/repo")?.url ?? null,
    null,
    "Reject SSH option injection host"
  );
  assert.equal(
    core.parseGitCloneUrl("git@-oProxyCommand=id:org/repo.git")?.url ?? null,
    null,
    "Reject SCP host starting with hyphen"
  );
  assert.equal(core.parseGitCloneUrl("not-a-url")?.url ?? null, null, "Reject non-URL string");
  assert.equal(core.parseGitCloneUrl("https://github.com/org/repo.git")?.repoName, "repo");
  assert.equal(core.parseGitCloneUrl("git@github.com:org/custom.git")?.repoName, "custom");

  // createNewThread fails closed on workspace.prepare_thread failure instead of creating local fallback space
  const prevWsN = host.wsMockActive;
  const prevHandlerN = host.rpcHandler;
  const prevSpacesN = host.spaces;
  const prevRunsN = host.runs.length;
  try {
    host.wsMockActive = true;
    host.rpcHandler = async (method) => {
      if (method === "workspace.prepare_thread") {
        return { ok: false, error: "Worktree branch conflict" };
      }
      return {};
    };
    const resErr = await core.createNewThread({
      projectName: "alpha",
      folder: "/tmp/alpha",
      worktreeMode: "worktree",
      branchName: "feat/x",
      agentKind: "claude",
    });
    assert.equal(resErr.ok, false, "createNewThread fails closed when prepare_thread returns ok: false");
    assert.equal(resErr.error, "Worktree branch conflict");
    assert.equal(host.runs.length, prevRunsN, "Failed createNewThread creates zero spaces/tabs");

    // fetchGitDiff, readMachineFile, & listMachinePrs preserve truncated & error metadata
    host.rpcHandler = async (method) => {
      if (method === "fs.stat")
        return {
          path: "/tmp/slow-handshake",
          expanded: "/tmp/slow-handshake",
          canonical: "/tmp/slow-handshake",
          exists: true,
          isDir: true,
          home: "/tmp",
        };
      if (method === "fs.diff")
        return {
          cwd: "/tmp/a",
          repoRoot: "/tmp/a",
          statusLines: ["M f.rs"],
          diffLines: ["+a"],
          truncated: true,
          error: null,
        };
      if (method === "fs.read")
        return { path: "/tmp/a/big.log", ok: true, text: "hi", truncated: true, binary: false, error: null };
      if (method === "pr.list") return { prs: [], errors: ["gh auth expired"] };
      return {};
    };
    const dRes = await core.fetchGitDiff("/tmp/a");
    assert.equal(dRes.truncated, true, "fetchGitDiff preserves truncated flag");
    const fRes = await core.readMachineFile("/tmp/a/big.log");
    assert.equal(fRes.truncated, true, "readMachineFile preserves truncated flag");
    assert.equal(fRes.text, "hi", "readMachineFile returns text field matching daemon");
    const pRes = await core.listMachinePrs([{ machine: "mbp", dir: "/tmp/a" }]);
    assert.equal(pRes.errors?.length, 1, "listMachinePrs preserves errors array");
    assert.ok(pRes.errors[0].message.includes("gh auth expired"));

    // 0ms releaseTransientRpcClient while sendDaemonRpc microtask & slow handshake are in-flight MUST wait cleanly
    await core.releaseTransientRpcClient();
    let releaseConnect;
    const origConnect = mockModules.websocket.WebSocket.connect;
    mockModules.websocket.WebSocket.connect = async (url) => {
      await new Promise((r) => setTimeout(r, 15));
      releaseConnect?.();
      return origConnect(url);
    };
    try {
      const slowStatP = core.statMachinePath("/tmp/slow-handshake");
      const immediateRelP = core.releaseTransientRpcClient(); // called at 0ms before microtask or WS connect finishes!
      const [statRes] = await Promise.all([slowStatP, immediateRelP]);
      assert.equal(statRes.exists, true, "0ms releaseTransientRpcClient does not abort in-flight connect+RPC");
    } finally {
      mockModules.websocket.WebSocket.connect = origConnect;
    }

    // Server-owned resumeThread requires connected daemon and fails cleanly offline
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;
    host.spaces = [
      {
        id: "sp-off-res",
        name: "off-res",
        folder: "/tmp/off-res",
        tabs: [{ id: "tb-off-res", name: "OffRes", named: true, active: true, settled: false }],
      },
    ];
    host.panes = [
      {
        pane: "p-off-dorm",
        tab: "tb-off-res",
        mod: "keep-dormant",
        props: { snapshot: { agent: "claude", cwd: "/tmp/off-res" } },
      },
    ];
    host.terminals = [];
    core.mutateState((d) => {
      d.sessions["tb-off-res"] = mkSessionView({
        id: "tb-off-res",
        spaceId: "sp-off-res",
        residency: "unloaded",
        snapshot: { agent: "claude", cwd: "/tmp/off-res" },
      });
    });
    core.mutateUi((u) => {
      delete u.resumingByTab;
    });
    host.runs.length = 0;
    const okOffRes = await core.resumeThread("tb-off-res");
    assert.equal(okOffRes, false, "offline resumeThread fails closed without local pane.split");
    assert.equal(host.runs.filter((r) => r.cmd === "pane.split").length, 0);

    // pinThread offline fails closed on compound resume while enqueuing thread.pin in outbox
    host.spaces = [
      {
        id: "sp-pin-res",
        name: "pin-res",
        folder: "/tmp/pin-res",
        tabs: [{ id: "tb-pin-res", name: "PinRes", named: true, active: true, settled: true }],
      },
    ];
    host.panes = [
      {
        pane: "p-pin-dorm",
        tab: "tb-pin-res",
        mod: "keep-dormant",
        props: { snapshot: { agent: "claude", cwd: "/tmp/pin-res" } },
      },
    ];
    host.terminals = [];
    core.updateSettings({ autoResumeOnUnsettle: true });
    core.mutateState((d) => {
      d.sessions["tb-pin-res"] = mkSessionView({
        id: "tb-pin-res",
        spaceId: "sp-pin-res",
        shelf: "settled",
        residency: "unloaded",
        snapshot: { agent: "claude", cwd: "/tmp/pin-res" },
      });
    });
    const pinOffRet = core.pinThread("tb-pin-res");
    assert.equal(pinOffRet, false, "pinThread offline returns false while queuing outbox");
    assert.ok(
      (host.shared.get("keep.rpcOutbox") || []).some((e) => e.method === "session.pin" && e.params?.pinned === true)
    );

    // Online pinThread sends compound session.pin with resume_if_unloaded: true
    host.shared.delete("keep.rpcOutbox");
    host.wsMockActive = true;
    const pinOnlineCalls = [];
    host.rpcHandler = async (method, params) => {
      pinOnlineCalls.push({ method, params });
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: {
            "local-1": {
              head_seq: 1,
              projects: {},
              sessions: {
                "tb-pin-res": mkSessionView({
                  id: "tb-pin-res",
                  spaceId: "sp-pin-res",
                  shelf: "settled",
                  residency: "unloaded",
                  snapshot: { agent: "claude", cwd: "/tmp/pin-res" },
                }),
              },
              settings: {},
            },
          },
          peers: [],
        };
      }
      if (method === "session.pin")
        return {
          ok: true,
          resumed: true,
          session: mkSessionView({ id: "tb-pin-res", residency: "live", shelf: "pinned", pinnedAt: Date.now() }),
        };
      return { ok: true };
    };
    core.startDaemonSync();
    await new Promise((r) => setTimeout(r, 45));
    const pinRet = core.pinThread("tb-pin-res");
    assert.equal(typeof pinRet?.then, "function", "online compound pinThread returns promise");
    assert.equal(await pinRet, true);
    assert.ok(
      pinOnlineCalls.some(
        (c) => c.method === "session.pin" && c.params?.pinned === true && c.params?.resume_if_unloaded === true
      )
    );
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = false;

    // Offline remote createNewThread expands $HOME via sh -lc and sets "~" for remote scratch
    host.runs.length = 0;
    await core.createNewThread({ isScratch: true, machine: "gpu-box", agentKind: "claude" });
    const remScrCmd = host.runs.find((r) => r.cmd === "space.new");
    assert.equal(remScrCmd?.args?.folder, "~", "offline remote scratch sets ~ folder instead of empty string");
    assert.equal(remScrCmd?.args?.argv?.[0], "sh", "offline remote claude wraps command with sh -lc $HOME expansion");
    assert.ok(remScrCmd?.args?.argv?.[2]?.includes("$HOME/.config/herdr-app/agent-hooks/claude-plugin"));

    // Bidirectional < 960px mutual collapse between left sidebar and right panel
    const prevLayoutSave = JSON.parse(JSON.stringify(host.layout));
    try {
      host.shared.set("keep.hdrW", 560);
      host.shared.set("keep.sideW", 300); // logicalWindowWidth = 860 < 960
      host.layout.children = [
        { id: "sidebar", hidden: true, px: 300 },
        {
          id: "work",
          children: [
            { id: "banner", hidden: true },
            { id: "panel", hidden: false, children: [{ id: "panel-body", active: "diff", children: [] }] },
          ],
        },
      ];
      assert.equal(core.logicalWindowWidth(), 560, "logicalWindowWidth reads hdrW when sidebar hidden");
      host.runs.length = 0;
      core.toggleLeftSidebar();
      assert.ok(
        host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "panel"),
        "opening sidebar at < 960px closes right panel"
      );
      assert.ok(
        host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "sidebar"),
        "opening sidebar at < 960px shows sidebar"
      );

      // Conversely opening right panel when sidebar is open at < 960px hides sidebar
      host.layout.children[0].hidden = false;
      host.layout.children[1].children[1].hidden = true;
      host.runs.length = 0;
      core.openRightPanel("files");
      assert.ok(
        host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "sidebar"),
        "opening right panel at < 960px hides sidebar"
      );
      assert.ok(
        host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "panel"),
        "opening right panel shows panel"
      );

      // Closing the panel brings back a sidebar it hid, once, and not one the user hid.
      const sidebarShows = () => host.runs.filter((r) => r.cmd === "layout.show" && r.args?.id === "sidebar").length;
      host.layout.children[0].hidden = true;
      host.layout.children[1].children[1].hidden = false;
      host.runs.length = 0;
      core.closeRightPanel();
      assert.equal(sidebarShows(), 1, "closing the panel restores the sidebar it hid");
      core.closeRightPanel();
      assert.equal(sidebarShows(), 1, "a sidebar hidden otherwise stays hidden");
    } finally {
      host.layout = prevLayoutSave;
      host.shared.delete("keep.hdrW");
      host.shared.delete("keep.sideW");
    }
  } finally {
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient().catch(() => {});
    host.wsMockActive = prevWsN;
    host.rpcHandler = prevHandlerN;
    host.spaces = prevSpacesN;
  }

  console.log(
    "PASS Part N: WCAG AA contrast, zero unused assets/keys, parseGitCloneUrl hardening, fail-closed createNewThread & truncation propagation"
  );
}

// ---------------------------------------------------------------------------
// Part O: Sidebar row motion planner (status changes that move a row)
// ---------------------------------------------------------------------------
{
  const slot = (container, sec, y, absY, extra = {}) => ({ container, sec, y, h: 62, absY, hidden: false, ...extra });
  const now = 1_000_000;
  const prev = new Map([
    ["w1", slot("shelf:working", "working", 0, 600)],
    ["a1", slot("top", "active", 62, 108)],
    ["x1", slot("top", "attn", 0, 46)],
    ["s1", slot("shelf:settled", "settled", 0, 760, { hidden: true })],
  ]);

  // The planner runs inside the vm realm; spread its arrays before deepEqual.
  const plan = (...args) => [...core.planSidebarMotion(...args)];
  assert.deepEqual(plan(null, prev, null, now), [], "First frame or context change plans nothing");

  const working = new Map([...prev, ["a1", slot("shelf:working", "working", 62, 662)]]);
  assert.equal(plan(prev, working, null, now)[0].kind, "glide", "A visible thread moves down to Working");
  assert.equal(plan(working, prev, null, now)[0].kind, "glide", "It moves back up when idle");
  const clipped = new Map([...prev, ["a1", slot("top", "active", 62, -80, { offscreen: true })]]);
  assert.equal(plan(working, clipped, null, now)[0].kind, "land", "An offscreen return does not fly through the list");
  const bulk = new Map([...working, ["w1", slot("top", "active", 0, 46)]]);
  assert.deepEqual(
    plan(prev, bulk, null, now).map((p) => p.kind),
    ["glide", "glide"],
    "Two visible threads can move in opposite directions"
  );

  const attention = new Map([...prev, ["w1", slot("top", "attn", 62, 108)]]);
  assert.equal(plan(prev, attention, null, now)[0].kind, "glide", "Working can return via Needs attention");

  // A wake follows the same route whether it comes from the timer or an explicit action.
  const mark = (at, secs = ["attn"]) => ({ at, secs });
  for (const sec of ["snoozed", "settled", "working"]) {
    const shelf = new Map([...prev, ["w1", slot(`shelf:${sec}`, sec, 0, 600, { status: "idle" })]]);
    const target = new Map([...prev, ["w1", slot("top", "attn", 62, 108, { status: "pending_approval" })]]);
    for (const marks of [null, { w1: mark(now) }, { w1: mark(now - 5000) }, { w1: mark(now, ["pinned"]) }]) {
      const up = plan(shelf, target, marks, now)[0];
      const down = plan(target, shelf, marks, now)[0];
      assert.deepEqual([up.kind, up.dir, down.kind, down.dir], ["glide", -1, "glide", 1]);
    }
  }
  const unmeasuredTo = new Map([...prev, ["w1", slot("top", "attn", 62, 108, { unmeasured: true })]]);
  assert.equal(
    plan(prev, unmeasuredTo, { w1: mark(now - 500) }, now)[0].kind,
    "land",
    "A user move to a position that cannot be measured lands instead of flying"
  );

  // A pin or attention change that changes position uses the same overlay as a shelf crossing.
  for (const sec of ["pinned", "attn"]) {
    const moved = new Map([...prev, ["a1", slot("top", sec, 0, 46)]]);
    assert.equal(plan(prev, moved, null, now)[0].kind, "glide");
    assert.equal(plan(moved, prev, null, now)[0].kind, "glide");
  }
  // A section change at the same position needs no travel.
  const toAttn = new Map([...prev, ["a1", slot("top", "attn", 62, 108)]]);
  assert.deepEqual(
    plan(prev, toAttn, null, now).map((p) => p.kind),
    ["tint"]
  );

  // Moving into or out of a collapsed section in the same container is a move, not a tint.
  const toCollapsedAttn = new Map([...prev, ["a1", slot("top", "attn", 0, 46, { hidden: true })]]);
  assert.deepEqual(
    plan(prev, toCollapsedAttn, { a1: mark(now) }, now).map((p) => p.kind),
    ["glide"]
  );
  assert.deepEqual(
    plan(prev, toCollapsedAttn, null, now).map((p) => p.kind),
    ["land"]
  );

  // Hidden -> hidden is invisible; a hidden destination still plans a move that ends on landing.
  const hiddenMove = new Map([...prev, ["s1", slot("shelf:snoozed", "snoozed", 0, 700, { hidden: true })]]);
  assert.deepEqual(plan(prev, hiddenMove, null, now), []);
  const toCollapsed = new Map([...prev, ["a1", slot("shelf:settled", "settled", 0, 760, { hidden: true })]]);
  const collapsedPlan = plan(prev, toCollapsed, { a1: mark(now, ["settled"]) }, now)[0];
  assert.deepEqual([collapsedPlan.kind, collapsedPlan.dir], ["glide", 1]);
  const M = core.SIDEBAR_MOTION;
  assert.deepEqual(
    [...core.sidebarMoveMarks(collapsedPlan)],
    [M.armMs, M.armMs + M.flightMs - M.flightFadeMs, M.armMs + M.flightMs],
    "Flight into a collapsed shelf fades over its last flightFadeMs and ends when it lands"
  );

  // New and removed rows.
  const enterExit = new Map(prev);
  enterExit.delete("a1");
  enterExit.set("n1", slot("top", "active", 62, 108));
  assert.deepEqual(
    plan(prev, enterExit, null, now)
      .map((p) => `${p.kind}:${p.tabId}`)
      .sort(),
    ["enter:n1", "exit:a1"]
  );

  // A burst (reconnect, bulk sync) plans nothing instead of animating everything at once;
  // exactly maxMovesPerFrame changes still animate.
  const atLimit = new Map(prev);
  for (let i = 0; i < core.SIDEBAR_MOTION.maxMovesPerFrame; i++) atLimit.set(`b${i}`, slot("top", "active", 200, 300));
  assert.equal(plan(prev, atLimit, null, now).length, core.SIDEBAR_MOTION.maxMovesPerFrame);
  const burst = new Map(atLimit);
  burst.set("b-over", slot("top", "active", 200, 300));
  assert.deepEqual(plan(prev, burst, null, now), []);

  // Step boundaries always move forward in time.
  for (const kind of ["glide", "land", "tint", "enter", "exit"]) {
    const marks = core.sidebarMoveMarks({
      tabId: "t",
      kind,
      from: slot("top", "active", 0, 46),
      to: slot("top", "attn", 0, 46),
      dir: 1,
    });
    assert.ok(
      marks.every((m, i) => i === 0 || m > marks[i - 1]),
      `${kind} step boundaries increase`
    );
  }

  // User actions record which thread moved and where it can go; old marks expire.
  host.shared.set("keep.userShelfMoves", { stale: { at: Date.now() - 60_000, secs: ["settled"] } });
  core.noteUserShelfMove("tb-motion", ["settled"]);
  core.noteUserShelfMove("tb-other", ["pinned"]);
  const recorded = host.shared.get("keep.userShelfMoves");
  assert.deepEqual(Object.keys(recorded).sort(), ["tb-motion", "tb-other"]);
  assert.deepEqual([...recorded["tb-motion"].secs], ["settled"]);
  host.shared.delete("keep.userShelfMoves");

  console.log("PASS Part O: sidebar row motion planner and user-move marks");
}

// ---------------------------------------------------------------------------
// Part P: Hierarchical sub-agent SessionView, terminal.show, Cascade Settle & setAgentOrder
// ---------------------------------------------------------------------------
{
  resetHost({ agentStatus: "idle", metaOverride: { title: "Parent Thread" } });
  assert.equal(typeof core.buildResumeCommand, "undefined", "Dead buildResumeCommand removed from keep_core.js");

  host.terminals = [
    { address: "t1", cwd: "/tmp/repo", branch: "main" },
    { address: "sub-1", cwd: "/tmp/other-proj", branch: "feat/sub", machine: "devbox" },
  ];
  host.focused = { space: "sp1", tab: "tb1", pane: "p1", terminal: "t1", shown: "sub-1" };
  core.mutateState((d) => {
    d.sessions.tb1 = mkSessionView({
      id: "tb1",
      ownActivity: "idle",
      effectiveActivity: "pending_approval",
      shelf: "active",
      primaryAttention: { kind: "pending_approval", source: "child", urgencyRank: 6, elevatesInActive: true },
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
            address: "sub-1",
            rootTabId: "tb1",
            name: "worker-a",
            agent: "claude",
            cwd: "/tmp/other-proj",
            branch: "feat/sub",
            status: "pending_approval",
            termState: "running",
            isCrossProject: true,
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
        archiveBlockedReason: "children_active",
        settleNeedsCascadeConfirm: true,
        activeChildCount: 2,
      },
    });
  });

  const view = core.getSessionView("tb1");
  assert.equal(view?.primaryAttention?.source, "child");
  assert.equal(core.getSessionView("devbox/tb1"), null, "remote tabId does not collide with local tb1");
  const shown = core.resolveShownTerminalContext();
  assert.equal(shown?.address, "sub-1");
  assert.equal(shown?.cwd, "/tmp/other-proj");
  assert.equal(shown?.branch, "feat/sub");

  host.runs.length = 0;
  core.showSubAgent("tb1", "sub-1");
  assert.deepEqual(JSON.parse(JSON.stringify(host.runs.at(-1))), {
    cmd: "terminal.show",
    args: { terminal: "sub-1", pane: "p1" },
  });
  core.showSubAgent("tb1", null);
  assert.deepEqual(JSON.parse(JSON.stringify(host.runs.at(-1))), {
    cmd: "terminal.show",
    args: { pane: "p1" },
  });

  // requestSettleThread opens 3-button Cascade confirm dialog when active children exist
  host.overlays.length = 0;
  core.requestSettleThread("tb1", true, "manual");
  assert.equal(host.overlays.at(-1)?.spec?.mod, "keep-confirm");
  assert.equal(host.overlays.at(-1)?.spec?.props?.secondaryAction?.cascade, "keep_children");
  assert.equal(host.overlays.at(-1)?.spec?.props?.action?.cascade, "kill_children");

  // archiveThread blocked when guards.canArchive === false
  host.notifications.length = 0;
  core.archiveThread("tb1", true);
  assert.equal(host.notifications.at(-1)?.level, "warning");

  // syncHostChrome never calls layout.show/hide when children appear and updates dock badge
  host.layout.children = [
    { id: "sidebar", hidden: false, px: 300 },
    {
      id: "work",
      children: [
        { id: "active-tab", children: [] },
        { id: "statusbar", hidden: false },
        { id: "panel", hidden: true },
      ],
    },
  ];
  host.runs.length = 0;
  core.__sandbox.__keepLastBadge = undefined;
  host.badges.length = 0;
  const chromeRes = core.syncHostChrome();
  assert.equal(chromeRes.blockedCount, 1, "Child attention increments dock badge count");
  assert.equal(host.badges.at(-1), "1");
  assert.equal(
    host.runs.some(
      (r) =>
        (r.cmd === "layout.show" || r.cmd === "layout.hide") && (r.args?.id === "sub-tabs" || r.args?.id === "banner")
    ),
    false,
    "syncHostChrome never calls layout.show/hide on sub-tabs or banner when thread has children"
  );

  // syncAgentOrder passes ordered addresses and deduplicates identical order
  host.agentOrders.length = 0;
  core.__sandbox.__keepLastAgentOrder = undefined;
  core.syncAgentOrder(["t1", "sub-1"]);
  core.syncAgentOrder(["t1", "sub-1"]);
  assert.equal(host.agentOrders.length, 1);
  assert.deepEqual([...host.agentOrders[0]], ["t1", "sub-1"]);

  console.log(
    "PASS Part P: SessionView, terminal.show, Cascade Settle, archive guard, sub-tabs layout sync & setAgentOrder"
  );
}

// ---------------------------------------------------------------------------
// Part Q: TCP NDJSON framing/EINTR/hb/replace_slot, WS RPC cap, keep.stateRev,
//         _syncBuffering early-return, sync.reset_required queue & slim state
// ---------------------------------------------------------------------------
{
  // 1. connectTcp: chunked 0x0A UTF-8 split across boundaries, EINTR retry, hb skip & replace_slot rules
  const tcpHellos = [];
  const tcpWrites = [];
  const recvEvents = [];
  const mkTcpClient = (opts = {}) => {
    let curPushRaw = () => {};
    let curSock = null;
    let curClosed = false;
    const mkSock = () => {
      curClosed = false;
      const rawChunks = [];
      let nextWaiter = null;
      const push = (item) => {
        if (nextWaiter) {
          const w = nextWaiter;
          nextWaiter = null;
          if (item instanceof Error) w.reject(item);
          else w.resolve(item);
        } else {
          rawChunks.push(item);
        }
      };
      curPushRaw = push;
      curSock = {
        async read() {
          if (rawChunks.length > 0) {
            const v = rawChunks.shift();
            if (v instanceof Error) throw v;
            return v;
          }
          return new Promise((resolve, reject) => {
            nextWaiter = { resolve, reject };
          });
        },
        async write(data) {
          tcpWrites.push(data);
          const parsed = JSON.parse(String(data).trim());
          if (parsed.type === "hello") {
            tcpHellos.push(parsed);
            push(
              Buffer.from(
                `${JSON.stringify({
                  type: "welcome",
                  id: parsed.id,
                  ok: true,
                  negotiated_schema: clientMod.CLIENT_SCHEMA_VERSION,
                  server_schema_range: { min: 3, max: 3 },
                  server_version: "0.7.1",
                  local_core_id: "c-tcp",
                })}\n`,
                "utf8"
              )
            );
          }
        },
        close() {
          curClosed = true;
          push(null);
        },
      };
      return curSock;
    };
    const c = new clientMod.KeepClient({
      readWsConfig: async () => ({ url: "ws://127.0.0.1:41001/ws", token: "t" }),
      connectTcp: async () => mkSock(),
      autoReconnect: false,
      ...opts,
    });
    return {
      c,
      pushRaw: (item) => curPushRaw(item),
      get sock() {
        return curSock;
      },
      isClosed: () => curClosed,
    };
  };

  const { c: appTcp, pushRaw } = mkTcpClient({ clientKind: "herdr-app", subscribeEvents: true, replaceSlot: true });
  appTcp.onEvent((ev) => recvEvents.push(ev));
  await appTcp.connect({ timeoutMs: 2000 });
  assert.equal(tcpHellos.at(-1)?.replace_slot, true, "explicit replaceSlot requests replace_slot");
  const slot1 = tcpHellos.at(-1)?.slot_id;
  assert.ok(typeof slot1 === "string" && slot1.length > 0, "replaceSlot sends per-instance slot_id");
  assert.ok(tcpWrites.at(-1)?.endsWith("\n"), "TCP NDJSON writes append newline");
  await appTcp.disconnect();

  // Reconnecting the same instance reuses the same slot_id; a distinct instance sends a different slot_id
  await appTcp.connect({ timeoutMs: 2000 });
  assert.equal(tcpHellos.at(-1)?.slot_id, slot1, "reconnect of same KeepClient reuses identical slot_id");
  const { c: appTcp2 } = mkTcpClient({ clientKind: "herdr-app", subscribeEvents: true, replaceSlot: true });
  await appTcp2.connect({ timeoutMs: 2000 });
  assert.notEqual(tcpHellos.at(-1)?.slot_id, slot1, "separate KeepClient instance generates a distinct slot_id");
  await appTcp2.disconnect();

  // Push EINTR error (must retry without closing), hb frame, and UTF-8 multibyte frame split mid-codepoint!
  const utf8Msg = Buffer.from(
    `${JSON.stringify({ type: "event", event: "state.patch", data: { text: "한국어⠸⠋⣠⡆" } })}\n`,
    "utf8"
  );
  const hbLine = Buffer.from('{"type":"hb"}\n', "utf8");
  const eintrErr = Object.assign(new Error("Interrupted system call"), { code: "EINTR" });
  pushRaw(hbLine);
  pushRaw(eintrErr);
  // Split right inside multi-byte UTF-8 sequence
  const cut = utf8Msg.indexOf(0xed) + 1;
  pushRaw(utf8Msg.subarray(0, cut));
  pushRaw(utf8Msg.subarray(cut));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(appTcp.isConnected(), true, "EINTR on TCP read does not disconnect socket");
  assert.equal(recvEvents.length, 1, "hb consumed silently and split UTF-8 frame assembled once");
  assert.equal(recvEvents[0].data.text, "한국어⠸⠋⣠⡆", "split multibyte UTF-8 decoded cleanly without U+FFFD");
  await appTcp.disconnect();

  // Default KeepClient and transient herdr-mod-rpc must NOT request replace_slot
  const { c: defTcp } = mkTcpClient({ clientKind: "herdr-app", subscribeEvents: true });
  await defTcp.connect({ timeoutMs: 2000 });
  assert.equal(tcpHellos.at(-1)?.replace_slot, false, "default KeepClient never evicts sibling clients");
  await defTcp.disconnect();
  const { c: modTcp } = mkTcpClient({ clientKind: "herdr-mod-rpc", subscribeEvents: false, replaceSlot: true });
  await modTcp.connect({ timeoutMs: 2000 });
  assert.equal(tcpHellos.at(-1)?.replace_slot, false, "transient mod RPC never sends replace_slot");
  await modTcp.disconnect();

  // 2. WebSocket fallback caps in-flight RPCs at <= 4
  let maxObservedInflight = 0;
  let curInflight = 0;
  const wsQueue = [];
  let wsWaiter = null;
  const wsPush = (obj) => {
    const raw = JSON.stringify(obj);
    if (wsWaiter) {
      const w = wsWaiter;
      wsWaiter = null;
      w(raw);
    } else {
      wsQueue.push(raw);
    }
  };
  const wsCapClient = new clientMod.KeepClient({
    readWsConfig: async () => ({ url: "ws://127.0.0.1:41002/ws", token: "t" }),
    connectSocket: async () => ({
      read: async () => (wsQueue.length ? wsQueue.shift() : new Promise((r) => (wsWaiter = r))),
      write: async (data) => {
        const parsed = JSON.parse(data);
        if (parsed.type === "hello") {
          wsPush({
            type: "welcome",
            id: parsed.id,
            ok: true,
            negotiated_schema: clientMod.CLIENT_SCHEMA_VERSION,
            server_schema_range: { min: 3, max: 3 },
            server_version: "0.7.1",
            local_core_id: "c-ws",
          });
        } else if (parsed.type === "req") {
          curInflight++;
          maxObservedInflight = Math.max(maxObservedInflight, curInflight);
          setTimeout(() => {
            curInflight--;
            wsPush({ type: "res", id: parsed.id, ok: true, result: { id: parsed.id } });
          }, 15);
        }
      },
      close: async () => wsPush(null),
    }),
    autoReconnect: false,
  });
  await wsCapClient.connect({ timeoutMs: 2000 });
  await Promise.all(Array.from({ length: 8 }, (_, i) => wsCapClient.request("protocol.describe", { i })));
  assert.ok(maxObservedInflight <= 4, `WS fallback caps concurrent in-flight RPCs <= 4 (saw ${maxObservedInflight})`);
  // The host drops a write started in another mod's turn when that mod closes, so an idle client
  // writes before `request` returns.
  curInflight = 0;
  const idleWrite = wsCapClient.request("protocol.describe", {});
  assert.strictEqual(curInflight, 1, "an idle client writes in the caller's turn");
  await idleWrite;
  await wsCapClient.disconnect();

  // 3. startup keep.daemonReconnectReq seed, secondaryPanes/paneLayout stripping + previewLines preserved + keep.stateRev
  resetHost();
  host.shared.set("keep.daemonReconnectReq", { ts: Date.now() - 5000 });
  let snapDelayCalls = 0;
  let snapDelayCompleted = 0;
  let notifyCount = 0;
  let notifyCountAtLastSnapReturn = 0;
  let syncedBeforeForceFull = 0;
  let markFirstSnapStarted = null;
  const firstSnapStarted = new Promise((r) => {
    markFirstSnapStarted = r;
  });
  let releaseFirstSnap = null;
  const firstSnapGate = new Promise((r) => {
    releaseFirstSnap = r;
  });
  const origWsConnect = host.wsMockActive;
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "state.snapshot") {
      const callIdx = ++snapDelayCalls;
      if (callIdx === 1) {
        markFirstSnapStarted?.();
        await firstSnapGate;
      } else {
        await new Promise((r) => setTimeout(r, 10));
      }
      snapDelayCompleted++;
      notifyCountAtLastSnapReturn = notifyCount;
      return {
        local_core_id: "local-1",
        peers: [],
        machines: {
          "local-1": {
            core_id: "local-1",
            head_seq: snapDelayCalls,
            projects: {},
            sessions: {
              "tb-q": mkSessionView({
                id: "tb-q",
                spaceId: "sp1",
                title: "Q Thread",
                snapshot: {
                  title: "Q Thread",
                  previewLines: ["line-1"],
                  secondaryPanes: [{ agent: "shell" }],
                  paneLayout: { root: {} },
                },
              }),
              "tb-idle": mkSessionView({
                id: "tb-idle",
                ownActivity: "idle",
                effectiveActivity: "idle",
                shelf: "active",
              }),
              "tb-active": mkSessionView({
                id: "tb-active",
                ownActivity: "working",
                effectiveActivity: "working",
                isWorkingEffective: true,
                shelf: "active",
                children: { total: 1, items: [] },
              }),
            },
            settings: {},
          },
        },
      };
    }
    if (method === "session.preview") {
      return { tabId: params?.tabId || "tb-q", lines: ["line-1", "line-2"], capturedAt: 1700000001000 };
    }
    return {};
  };
  core.startDaemonSync({ notify: () => notifyCount++ });
  await Promise.race([
    firstSnapStarted,
    new Promise((_, rej) => setTimeout(() => rej(new Error("initial state.snapshot did not start within 5s")), 5000)),
  ]);
  // Calling checkPendingDaemonReconnect right after startup must NOT reconnect for stale persisted ts!
  const beforeReconnectClient = core.getDaemonClient();
  core.checkPendingDaemonReconnect();
  assert.equal(core.getDaemonClient(), beforeReconnectClient, "stale daemonReconnectReq ts seeded cleanly on boot");

  // Push buffered events during syncSnapshotFromDaemon in-flight: must NOT trigger early notify, AND sync.reset_required must queue!
  const midNotifyBefore = notifyCount;
  host.pushWsEvent({ type: "event", event: "cleanup.status", data: { cleanup: { running: true } } });
  assert.equal(notifyCount, midNotifyBefore, "_syncBuffering suppresses early notify for buffered events");
  syncedBeforeForceFull = snapDelayCalls;
  const notifyAtSnapStart = notifyCount;
  host.pushWsEvent({ type: "event", event: "sync.reset_required", data: { reason: "lag" } });
  releaseFirstSnap?.();
  await waitUntil(
    () =>
      snapDelayCompleted > syncedBeforeForceFull &&
      notifyCount > notifyAtSnapStart &&
      notifyCount > notifyCountAtLastSnapReturn,
    { timeoutMs: 5000, label: "in-flight sync.reset_required queues follow-up full snapshot" }
  );
  assert.ok(snapDelayCalls > syncedBeforeForceFull, "in-flight sync.reset_required queues follow-up full snapshot");

  // Sequenced batch commit/mid-batch failure rolls back _lastSeqByCore and forces full resync instead of skipping lost seqs
  {
    await new Promise((r) => setTimeout(r, 80));
    const seqBase = snapDelayCalls;
    // Event 1 opens coalesce window cleanly and advances _lastSeqByCore to seqBase + 1
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqBase + 1,
      data: {
        machine: null,
        session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Committed Pre-Abort" }),
      },
    });
    await waitUntil(() => core.getState().sessions["tb-q"]?.title === "Committed Pre-Abort", {
      intervalMs: 1,
      timeoutMs: 2000,
      label: "Case A opener applied",
    });
    assert.equal(core.getState().sessions["tb-q"]?.title, "Committed Pre-Abort");

    // Case A: exception thrown inside withStateBatch after seqBase + 2 was applied discards draft, rolls back cursor, and resyncs
    const snapsBeforeMidAbort = snapDelayCalls;
    const origSpacesDescA = Object.getOwnPropertyDescriptor(host, "spaces");
    const savedSpacesA = host.spaces;
    let midBatchThrew = false;
    Object.defineProperty(host, "spaces", {
      configurable: true,
      enumerable: true,
      get() {
        if (!midBatchThrew) {
          midBatchThrew = true;
          throw new Error("mid-batch boom");
        }
        return savedSpacesA;
      },
    });
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqBase + 2,
      data: { machine: null, session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Aborted Mid-Batch" }) },
    });
    await waitUntil(
      () =>
        midBatchThrew &&
        snapDelayCompleted > snapsBeforeMidAbort &&
        core.getState().sessions["tb-q"]?.title === "Q Thread",
      { timeoutMs: 5000, label: "Case A mid-batch abort resync restored tb-q" }
    );
    if (origSpacesDescA) Object.defineProperty(host, "spaces", origSpacesDescA);
    assert.ok(midBatchThrew, "mid-batch exception triggered inside withStateBatch");
    assert.ok(
      snapDelayCalls > snapsBeforeMidAbort,
      "mid-batch abort after sequenced event triggers full snapshot resync"
    );
    assert.equal(
      core.getState().sessions["tb-q"]?.title,
      "Q Thread",
      "full resync restores authoritative title after mid-batch abort"
    );

    // Case B: throw during shared.set commit after seq advances rolls back _lastSeqByCore and resyncs
    await new Promise((r) => setTimeout(r, 80));
    const seqAfterA = snapDelayCalls;
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqAfterA + 1,
      data: { machine: null, session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Coalesce Opener" }) },
    });
    await waitUntil(() => core.getState().sessions["tb-q"]?.title === "Coalesce Opener", {
      intervalMs: 1,
      timeoutMs: 2000,
      label: "Case B opener applied",
    });
    const snapsBeforeCommitErr = snapDelayCalls;
    const prevSetForCommitErr = host.shared.set.bind(host.shared);
    let threwOnce = false;
    host.shared.set = (k, v) => {
      if (k === "keep.state" && !threwOnce) {
        threwOnce = true;
        throw new Error("simulated keep.state write error");
      }
      return prevSetForCommitErr(k, v);
    };
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqAfterA + 2,
      data: {
        machine: null,
        session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Uncommitted Next Seq" }),
      },
    });
    await waitUntil(
      () =>
        threwOnce &&
        snapDelayCompleted > snapsBeforeCommitErr &&
        core.getState().sessions["tb-q"]?.title === "Q Thread",
      { timeoutMs: 5000, label: "Case B commit error resync restored tb-q" }
    );
    host.shared.set = prevSetForCommitErr;
    assert.ok(threwOnce, "simulated commit error fired during coalesce batch");
    assert.ok(
      snapDelayCalls > snapsBeforeCommitErr,
      "commit failure after sequenced event forces full snapshot resync"
    );
    assert.equal(
      core.getState().sessions["tb-q"]?.title,
      "Q Thread",
      "post-commit-failure resync keeps state consistent"
    );

    // Case C: pre-dirty throw (before mutateState marks _stateBatchDirty) after seq advances still triggers full resync
    await new Promise((r) => setTimeout(r, 80));
    const seqAfterB = snapDelayCalls;
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqAfterB + 1,
      data: { machine: null, session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Pre-Dirty Opener" }) },
    });
    await waitUntil(() => core.getState().sessions["tb-q"]?.title === "Pre-Dirty Opener", {
      intervalMs: 1,
      timeoutMs: 2000,
      label: "Case C opener applied",
    });
    const snapsBeforePreDirtyErr = snapDelayCalls;
    if (!host.shared.has("keep.ui")) host.shared.set("keep.ui", {});
    const prevGetForPreDirtyErr = host.shared.get.bind(host.shared);
    let preDirtyThrew = false;
    host.shared.get = (k) => {
      if (k === "keep.ui" && !preDirtyThrew) {
        preDirtyThrew = true;
        throw new Error("simulated pre-dirty shared.get error");
      }
      return prevGetForPreDirtyErr(k);
    };
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqAfterB + 2,
      data: {
        machine: null,
        session: mkSessionView({ id: "tb-pre-dirty-fail", spaceId: "sp1", title: "Pre-Dirty Lost Event" }),
      },
    });
    await waitUntil(
      () =>
        preDirtyThrew &&
        snapDelayCompleted > snapsBeforePreDirtyErr &&
        core.getState().sessions["tb-q"]?.title === "Q Thread",
      { timeoutMs: 5000, label: "Case C pre-dirty failure resync restored tb-q" }
    );
    host.shared.get = prevGetForPreDirtyErr;
    assert.ok(preDirtyThrew, "pre-dirty exception triggered inside withStateBatch before mutateState");
    assert.ok(
      snapDelayCalls > snapsBeforePreDirtyErr,
      "pre-dirty failure after sequenced event still triggers full snapshot resync"
    );

    // Case D: failure during withStateBatch initialization (rawDomainState reading keep.state) triggers full resync
    await new Promise((r) => setTimeout(r, 80));
    const seqAfterC = snapDelayCalls;
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqAfterC + 1,
      data: { machine: null, session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Init-Fail Opener" }) },
    });
    await waitUntil(() => core.getState().sessions["tb-q"]?.title === "Init-Fail Opener", {
      intervalMs: 1,
      timeoutMs: 2000,
      label: "Case D opener applied",
    });
    const snapsBeforeInitErr = snapDelayCalls;
    const prevGetForInitErr = host.shared.get.bind(host.shared);
    let initThrew = false;
    host.shared.get = (k) => {
      if (k === "keep.stateRev" && !initThrew) {
        initThrew = true;
        throw new Error("simulated keep.state init read error");
      }
      return prevGetForInitErr(k);
    };
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "local-1",
      seq: seqAfterC + 2,
      data: { machine: null, session: mkSessionView({ id: "tb-q", spaceId: "sp1", title: "Init-Fail Lost Event" }) },
    });
    await waitUntil(
      () =>
        initThrew && snapDelayCompleted > snapsBeforeInitErr && core.getState().sessions["tb-q"]?.title === "Q Thread",
      { timeoutMs: 5000, label: "Case D init failure resync restored tb-q" }
    );
    host.shared.get = prevGetForInitErr;
    assert.ok(initThrew, "batch initialization exception triggered inside withStateBatch try block");
    assert.ok(
      snapDelayCalls > snapsBeforeInitErr,
      "withStateBatch initialization failure triggers full snapshot resync"
    );
  }

  const storedRaw = host.shared.get("keep.state");
  assert.ok(Number(storedRaw?._rev) > 0, "keep.state embeds monotonic _rev");
  assert.equal(core.readStateRev(), Number(storedRaw._rev), "readStateRev returns embedded _rev");
  assert.equal(host.shared.get("keep.stateRev"), storedRaw._rev, "keep.stateRev publishes the same revision");
  {
    // Rendering with an unchanged revision must not copy the document again; a new revision must.
    const prevGet = host.shared.get;
    let reads = 0;
    host.shared.get = (k) => {
      if (k === "keep.state") reads += 1;
      return prevGet.call(host.shared, k);
    };
    const prevRev = storedRaw._rev;
    try {
      core.getState();
      core.readStateRev();
      assert.equal(reads, 0, "an unchanged keep.stateRev serves the cached state");
      const sessions = { ...storedRaw.sessions, "tb-q": { ...storedRaw.sessions["tb-q"], title: "Other writer" } };
      host.shared.set("keep.stateRev", prevRev + 1);
      host.shared.set("keep.state", { ...storedRaw, sessions, _rev: prevRev + 1 });
      assert.equal(core.getState().sessions["tb-q"].title, "Other writer", "a new revision is read");
      // An interrupted commit leaves the key ahead of the document; a header that writes no key leaves it null.
      for (const key of [prevRev + 9, null]) {
        host.shared.set("keep.stateRev", key);
        host.shared.set("keep.state", { ...storedRaw, _rev: prevRev + 2 });
        assert.equal(core.getState().sessions["tb-q"].title, "Q Thread", `keep.stateRev=${key} reads the document`);
        host.shared.set("keep.state", { ...storedRaw, sessions, _rev: prevRev + 3 });
        assert.equal(core.getState().sessions["tb-q"].title, "Other writer", `keep.stateRev=${key} never goes stale`);
      }
    } finally {
      host.shared.get = prevGet;
      host.shared.set("keep.stateRev", prevRev);
      host.shared.set("keep.state", storedRaw);
      core.getState();
    }
  }
  assert.equal(host.shared.get("keep.previews"), undefined, "legacy keep.previews shard is not written");
  assert.equal("previewLines" in storedRaw.sessions["tb-q"].snapshot, false, "previewLines stripped from keep.state");
  assert.equal(
    "secondaryPanes" in storedRaw.sessions["tb-q"].snapshot,
    false,
    "secondaryPanes stripped from keep.state"
  );
  assert.equal("paneLayout" in storedRaw.sessions["tb-q"].snapshot, false, "paneLayout stripped from keep.state");

  // Verify on-demand session.preview RPC fetches preview lines cleanly without shared.json bloat
  const previewRes = await core.fetchSessionPreview("tb-q", null, 14);
  assert.deepEqual(previewRes.lines, ["line-1", "line-2"], "fetchSessionPreview returns on-demand RPC lines");
  assert.equal(previewRes.capturedAt, 1700000001000, "fetchSessionPreview returns capturedAt");

  // Verify batchMutateCache performs exactly 1 atomic setShared("keep.state") write and bumps _rev
  const origSharedSetQ = host.shared.set.bind(host.shared);
  let stateWritesQ = 0;
  host.shared.set = (k, v) => {
    if (k === "keep.state") stateWritesQ++;
    return origSharedSetQ(k, v);
  };
  const revBeforeCache = core.readStateRev();
  core.batchMutateCache({
    gitUpdates: { "local::/tmp/repo": { cwd: "/tmp/repo", branch: "main", isGit: true } },
    prUpdates: { "local::/tmp/repo::main": { number: 42, state: "OPEN" } },
  });
  // Identical no-op mutation must perform 0 setShared writes
  core.batchMutateCache({
    gitUpdates: { "local::/tmp/repo": { cwd: "/tmp/repo", branch: "main", isGit: true } },
    prUpdates: { "local::/tmp/repo::main": { number: 42, state: "OPEN" } },
  });
  host.shared.set = origSharedSetQ;
  assert.equal(stateWritesQ, 1, "batchMutateCache writes keep.state exactly once and deduplicates no-op writes");
  assert.equal(core.readStateRev(), revBeforeCache + 1, "embedded _rev increments atomically on single write");
  assert.equal(
    core.getState().gitCache["local::/tmp/repo"]?.branch,
    "main",
    "gitCache readable from single keep.state"
  );
  assert.equal(
    core.getState().prCache["local::/tmp/repo::main"]?.number,
    42,
    "prCache readable from single keep.state"
  );

  // Verify wire compaction preserves trackedPrs[] ownership on non-archived sessions,
  // strips unreferenced MERGED/CLOSED/none PRs & non-git entries, omits archived trackedPrs, and round-trips cleanly
  const compactWriteKeys = [];
  const origSetCompact = host.shared.set.bind(host.shared);
  host.shared.set = (k, v) => {
    compactWriteKeys.push(k);
    return origSetCompact(k, v);
  };
  core.mutateState((d) => {
    d.sessions["compact-active"] = {
      id: "compact-active",
      spaceId: "sp-c",
      title: "Compact Active",
      titleSource: "auto",
      shelf: "active",
      residency: "live",
      ownActivity: "idle",
      effectiveActivity: "idle",
      trackedPrs: [],
      snapshot: {
        cwd: "/tmp/compact-active",
        branch: "feat/keep-me",
        previewLines: ["secret"],
        secondaryPanes: [],
        paneLayout: {},
      },
    };
    d.sessions["compact-arch"] = {
      id: "compact-arch",
      spaceId: "sp-a",
      title: "Compact Archived",
      titleSource: "auto",
      shelf: "archived",
      archivedAt: 1700000000000,
      residency: "unloaded",
      ownActivity: "idle",
      effectiveActivity: "idle",
      trackedPrs: [{ repo: "o/r", branch: "old-pr", number: 9, state: "MERGED" }],
      snapshot: { cwd: "/tmp/compact-arch", branch: "old-branch" },
    };
    d.gitCache["local::/tmp/leaked-remote-nongit"] = { cwd: "/tmp/leaked-remote-nongit", isGit: false };
    d.gitCache["local::/tmp/compact-active"] = {
      cwd: "/tmp/compact-active",
      isGit: false,
      dirty: false,
      isWorktree: false,
      aheadCount: 0,
    };
    d.prCache["local::/tmp/repo::old-merged"] = { root: "/tmp/repo", branch: "old-merged", state: "MERGED", number: 5 };
    d.prCache["local::/tmp/repo::feat/keep-me"] = { root: "/tmp/repo", branch: "feat/keep-me", none: true };
  });
  host.shared.set = origSetCompact;
  assert.deepEqual(
    compactWriteKeys,
    ["keep.stateRev", "keep.state"],
    "compacted commit writes the revision key, then the single document"
  );
  const wireCompact = host.shared.get("keep.state");
  assert.ok(
    Array.isArray(wireCompact.sessions["compact-active"]?.trackedPrs),
    "wire preserves empty trackedPrs[] on active session"
  );
  assert.equal(
    "trackedPrs" in wireCompact.sessions["compact-arch"],
    false,
    "wire omits trackedPrs on archived session"
  );
  assert.equal("children" in wireCompact.sessions["compact-active"], false, "wire omits default children rollup");
  assert.equal("guards" in wireCompact.sessions["compact-active"], false, "wire omits default session guards");
  assert.equal("previewLines" in wireCompact.sessions["compact-active"].snapshot, false, "wire strips previewLines");
  assert.equal(
    wireCompact.gitCache["local::/tmp/leaked-remote-nongit"],
    undefined,
    "wire drops unreferenced isGit:false entry"
  );
  assert.ok(wireCompact.gitCache["local::/tmp/compact-active"], "wire keeps active session cwd non-git entry");
  assert.equal(
    wireCompact.prCache["local::/tmp/repo::old-merged"],
    undefined,
    "wire drops unreferenced MERGED PR entry"
  );
  assert.ok(
    wireCompact.prCache["local::/tmp/repo::feat/keep-me"],
    "wire keeps none:true PR entry for active session branch"
  );
  const rehydratedCompact = core.getState();
  assert.deepEqual(
    rehydratedCompact.sessions["compact-active"].trackedPrs,
    [],
    "rehydrated active trackedPrs[] stays array"
  );
  assert.equal(
    rehydratedCompact.sessions["compact-active"].guards.canArchive,
    true,
    "rehydrated default guards restored"
  );
  assert.equal(rehydratedCompact.sessions["compact-active"].children.total, 0, "rehydrated default children restored");
  core.mutateState((d) => {
    delete d.sessions["compact-active"];
    delete d.sessions["compact-arch"];
    delete d.gitCache["local::/tmp/leaked-remote-nongit"];
    delete d.gitCache["local::/tmp/compact-active"];
    delete d.prCache["local::/tmp/repo::old-merged"];
    delete d.prCache["local::/tmp/repo::feat/keep-me"];
  });

  // Verify per-agent SSOT title/spinner normalization across omp configurable spinners, claude, cursor-agent, and agy
  assert.equal(core.normalizeTitleForCacheSig("π ⠇ RENDER: Fix stalls", "omp"), "RENDER: Fix stalls");
  assert.equal(core.normalizeTitleForCacheSig("π / RENDER: Fix stalls", "omp"), "RENDER: Fix stalls");
  assert.equal(core.normalizeTitleForCacheSig("π | RENDER: Fix stalls", "omp"), "RENDER: Fix stalls");
  assert.equal(core.normalizeTitleForCacheSig("π | 🚀 Deploy", "omp"), "🚀 Deploy");
  assert.equal(core.normalizeTitleForCacheSig("π / 🚀 Deploy", "omp"), "🚀 Deploy");
  assert.equal(core.normalizeTitleForCacheSig("π 🚀 RENDER: Fix stalls", "omp"), "RENDER: Fix stalls");
  assert.equal(core.normalizeTitleForCacheSig("π ⠋ RENDER: Fix stalls", "omp"), "RENDER: Fix stalls");
  assert.equal(core.normalizeTitleForCacheSig("πr^2", "omp"), "πr^2", "non-mark π prefix preserved");
  assert.equal(core.normalizeTitleForCacheSig("✳ Fix auth", "claude"), "Fix auth");
  assert.equal(core.normalizeTitleForCacheSig("✻ Fix auth", "claude"), "Fix auth");
  assert.equal(core.normalizeTitleForCacheSig("cursor-agent: Fix auth", "cursor"), "Fix auth");
  assert.equal(core.normalizeTitleForCacheSig("kiro-cli: Fix auth", "kiro"), "Fix auth");
  assert.equal(core.normalizeTitleForCacheSig("qodercli: Fix auth", "qoder"), "Fix auth");
  assert.equal(core.getAgentTitlePriority("agy"), "transcript-over-osc");
  assert.equal(core.getAgentTitlePriority("omp"), "osc-over-transcript");
  assert.notEqual(
    core.normalizeTitleForCacheSig("π ⠇ RENDER: Fix stalls", "omp"),
    core.normalizeTitleForCacheSig("π ⠋ RENDER: Different title", "omp"),
    "semantic title changes still invalidate cache signature"
  );

  // Verify rawDomainState cache hit via embedded _rev without re-sanitizing keep.state
  const realShared = host.shared.get("keep.state");
  host.shared.set("keep.state", { ...realShared, sessions: {} });
  assert.equal(core.getState().sessions["tb-q"].title, "Q Thread", "embedded _rev serves cached domain state");
  core.stopDaemonSync({ disconnect: true });
  host.wsMockActive = origWsConnect;

  // Verify WS slot-admission timeout does not invalidate a healthy socket holding 4 slow RPCs
  {
    const slotWsQueue = [];
    const heldPeerFrames = [];
    const targetWireFrames = [];
    let slotWsWaiter = null;
    const slotWsPush = (obj) => {
      const raw = JSON.stringify(obj);
      if (slotWsWaiter) {
        const w = slotWsWaiter;
        slotWsWaiter = null;
        w(raw);
      } else {
        slotWsQueue.push(raw);
      }
    };
    let holdSlowOps = true;
    const pendingSlowResolvers = [];
    const releaseSlowOps = () => {
      holdSlowOps = false;
      while (pendingSlowResolvers.length > 0) {
        pendingSlowResolvers.shift()();
      }
    };
    const slotClient = new clientMod.KeepClient({
      readWsConfig: async () => ({ url: "ws://127.0.0.1:41008/ws", token: "t" }),
      connectSocket: async () => ({
        read: async () => (slotWsQueue.length ? slotWsQueue.shift() : new Promise((r) => (slotWsWaiter = r))),
        write: async (data) => {
          const parsed = JSON.parse(data);
          if (parsed.type === "hello") {
            slotWsPush({
              type: "welcome",
              id: parsed.id,
              ok: true,
              negotiated_schema: clientMod.CLIENT_SCHEMA_VERSION,
              server_schema_range: { min: 3, max: 3 },
              server_version: "0.7.1",
              local_core_id: "c-slot",
            });
          } else if (parsed.type === "req") {
            if (parsed.method === "session.pin" || parsed.method === "settings.update") targetWireFrames.push(parsed);
            const core = parsed.params.target_core === undefined ? parsed.params.targetCore : parsed.params.target_core;
            const machine = parsed.params.machine === undefined ? parsed.params.on : parsed.params.machine;
            const target = core ?? machine;
            if (typeof target === "string" && ["slow-peer", "slow-core"].includes(target.trim())) {
              heldPeerFrames.push(parsed);
              return;
            }
            if (parsed.method === "slow.op" && holdSlowOps) {
              pendingSlowResolvers.push(() =>
                slotWsPush({ type: "res", id: parsed.id, ok: true, result: { ok: true } })
              );
              return;
            }
            setTimeout(() => slotWsPush({ type: "res", id: parsed.id, ok: true, result: { ok: true } }), 5);
          }
        },
        close: async () => slotWsPush(null),
      }),
      autoReconnect: false,
    });
    await slotClient.connect({ timeoutMs: 2000 });
    const slowReqs = Array.from({ length: 4 }, (_, i) =>
      slotClient.request("slow.op", { i, machine: i < 2 ? "slot-a" : "slot-b" }, { timeoutMs: 5000 })
    );
    const queuedShort = slotClient.request("queued.op", {}, { timeoutMs: 25 }).catch((e) => e);
    const shortErr = await queuedShort;
    assert.equal(shortErr?.code, "timeout");
    assert.equal(shortErr?.isSlotAdmissionTimeout, true);
    assert.equal(slotClient.isConnected(), true, "slot admission timeout never drops healthy socket");
    releaseSlowOps();
    await Promise.all(slowReqs);

    // Also exercise the health ping itself hitting a WS slot admission timeout after an in-flight RPC expires
    holdSlowOps = true;
    let healthPingErr = null;
    const origPing = slotClient.ping.bind(slotClient);
    slotClient.ping = (ms) =>
      origPing(Math.min(ms, 40)).catch((err) => {
        healthPingErr = err;
        throw err;
      });
    const holdThree = Array.from({ length: 3 }, (_, i) =>
      slotClient.request("slow.op", { i, machine: i < 2 ? "slot-a" : "slot-b" }, { timeoutMs: 5000 })
    );
    const shortInflight = slotClient.request("slow.op", { machine: "slot-b" }, { timeoutMs: 25 }).catch((e) => e);
    const queuedFifth = slotClient.request("slow.op", { machine: "slot-b" }, { timeoutMs: 5000 });
    const inflightTimeoutErr = await shortInflight;
    assert.equal(inflightTimeoutErr?.code, "timeout");
    assert.notEqual(inflightTimeoutErr?.isSlotAdmissionTimeout, true);
    await waitUntil(() => healthPingErr !== null, {
      timeoutMs: 5000,
      label: "health ping slot admission timeout observed",
    });
    assert.equal(healthPingErr?.code, "timeout", "health ping times out in saturated WS queue");
    assert.equal(healthPingErr?.isSlotAdmissionTimeout, true, "health ping carries isSlotAdmissionTimeout");
    assert.equal(slotClient.isConnected(), true, "health ping slot timeout never invalidates healthy socket");
    releaseSlowOps();
    await Promise.all([...holdThree, queuedFifth]);

    let peerStatusSeen = false;
    const unsubPeerStatus = slotClient.onEvent((ev) => {
      if (ev?.event === "peer.status" && ev?.core_id === "slow-core") peerStatusSeen = true;
    });
    slotWsPush({
      type: "event",
      event: "peer.status",
      core_id: "slow-core",
      data: { name: "slow-peer", core_id: "slow-core" },
    });
    await waitUntil(() => peerStatusSeen, { timeoutMs: 2000, label: "slow-peer peer.status processed" });
    unsubPeerStatus();
    const stalled = [
      slotClient.resumeSession("slow-a", null, "slow-peer"),
      slotClient.unloadSession("slow-b", false, { targetCore: "slow-core" }),
      slotClient.request("fs.stat", { on: " slow-peer ", path: "/" }),
      slotClient.request("cleanup.run", { targetCore: " slow-core " }),
    ];
    await waitUntil(() => heldPeerFrames.length >= 2, { timeoutMs: 2000, label: "slow-peer first 2 RPCs held" });
    assert.deepEqual(
      heldPeerFrames.map(({ method }) => method),
      ["session.resume", "session.unload"]
    );
    await slotClient.request(
      "session.settle",
      {
        tab_id: "slow-peer/local",
        settled: true,
        target_core: null,
        targetCore: "slow-core",
      },
      { timeoutMs: 1000 }
    );
    await slotClient.request("fs.stat", { machine: "quick-peer", path: "/" }, { timeoutMs: 1000 });
    for (const frame of heldPeerFrames.slice()) slotWsPush({ type: "res", id: frame.id, ok: true, result: {} });
    await waitUntil(() => heldPeerFrames.length >= 4, { timeoutMs: 2000, label: "slow-peer remaining 2 RPCs held" });
    assert.deepEqual(
      heldPeerFrames.slice(2).map(({ method }) => method),
      ["fs.stat", "cleanup.run"]
    );
    for (const frame of heldPeerFrames.slice(2)) slotWsPush({ type: "res", id: frame.id, ok: true, result: {} });
    await Promise.all(stalled);

    const aliasFallback = { target_core: null, targetCore: "peer-core" };
    await Promise.all([
      slotClient.pinSession("pin-remote", true, aliasFallback),
      slotClient.updateMachineSettings({ unloadSnoozedWhenIdle: false }, aliasFallback),
    ]);
    assert.deepEqual(
      targetWireFrames.map(({ method, params }) => [method, params.target_core]),
      [
        ["session.pin", "peer-core"],
        ["settings.update", "peer-core"],
      ]
    );
    await slotClient.disconnect();
  }

  // Verify commitDomainStateToShared binds _lastWrittenStateJson to its revision across external writes
  {
    resetHost();
    core.mutateState((d) => {
      d.sessions["tb-rev"] = mkSessionView({ id: "tb-rev", title: "State A" });
    });
    assert.equal(core.getState().sessions["tb-rev"].title, "State A");
    const extRev = core.readStateRev() + 1;
    const stB = JSON.parse(JSON.stringify(host.shared.get("keep.state")));
    stB.sessions["tb-rev"].title = "State B";
    stB._rev = extRev;
    host.shared.set("keep.stateRev", extRev);
    host.shared.set("keep.state", stB);
    assert.equal(core.getState().sessions["tb-rev"].title, "State B", "reads external mod write State B");
    core.mutateState((d) => {
      d.sessions["tb-rev"] = mkSessionView({ id: "tb-rev", title: "State A" });
    });
    assert.equal(
      host.shared.get("keep.state").sessions["tb-rev"].title,
      "State A",
      "reverting back to earlier State A writes through when another mod bumped stateRev"
    );

    // A commit stopped between its two writes must not make the retry of the same state look already written.
    const prevSet = host.shared.set;
    let stopped = false;
    host.shared.set = (k, v) => {
      if (k === "keep.state" && !stopped) {
        stopped = true;
        throw new Error("simulated interruption before the document write");
      }
      return prevSet.call(host.shared, k, v);
    };
    const commitC = () =>
      core.mutateState((d) => {
        d.sessions["tb-rev"] = mkSessionView({ id: "tb-rev", title: "State C" });
      });
    try {
      try {
        commitC();
      } catch {}
      assert.equal(stopped, true, "the first commit stops after writing keep.stateRev");
      assert.equal(core.getState().sessions["tb-rev"].title, "State A", "the unfinished commit is not served as state");
      commitC();
    } finally {
      host.shared.set = prevSet;
    }
    const recovered = host.shared.get("keep.state");
    assert.equal(recovered.sessions["tb-rev"].title, "State C", "retrying the same state writes the document");
    assert.equal(host.shared.get("keep.stateRev"), recovered._rev, "the retry leaves both keys on one revision");
  }

  // Verify pre-welcome TCP EOF falls back cleanly to WebSocket and scopes unsupported cache to (url, token)
  {
    let tcpCalled = 0;
    let wsCalled = 0;
    let curToken = "tok-v1";
    const fbClient = new clientMod.KeepClient({
      readWsConfig: async () => ({ url: "ws://127.0.0.1:41009/ws", token: curToken }),
      connectTcp: async () => {
        tcpCalled++;
        let eofPending = false;
        let eofWait = null;
        const triggerEof = () => {
          eofPending = true;
          if (eofWait) {
            const w = eofWait;
            eofWait = null;
            w(null);
          }
        };
        return {
          read: async () => {
            if (eofPending) return null;
            return new Promise((r) => (eofWait = r));
          },
          write: async () => triggerEof(),
          close: async () => triggerEof(),
        };
      },
      connectSocket: async () => {
        wsCalled++;
        const q = [];
        let w = null;
        const push = (o) => {
          const s = JSON.stringify(o);
          if (w) {
            const r = w;
            w = null;
            r(s);
          } else q.push(s);
        };
        return {
          read: async () => (q.length ? q.shift() : new Promise((r) => (w = r))),
          write: async (d) => {
            const m = JSON.parse(d);
            if (m.type === "hello") {
              push({
                type: "welcome",
                id: m.id,
                ok: true,
                negotiated_schema: clientMod.CLIENT_SCHEMA_VERSION,
                server_schema_range: { min: 3, max: 3 },
                server_version: "0.7.1",
                local_core_id: "c-fb",
              });
            }
          },
          close: async () => push(null),
        };
      },
      autoReconnect: false,
    });
    const stFb1 = await fbClient.connect({ timeoutMs: 2000 });
    assert.equal(stFb1.status, "connected");
    assert.equal(tcpCalled, 1, "initial connect attempts TCP before WS fallback");
    assert.equal(wsCalled, 1, "pre-welcome TCP EOF falls back to WS");
    await fbClient.disconnect();

    // Same (url, token) skips TCP within TTL and goes straight to WS
    const stFb2 = await fbClient.connect({ timeoutMs: 2000 });
    assert.equal(stFb2.status, "connected");
    assert.equal(tcpCalled, 1, "cached TCP-unsupported (url, token) skips TCP retry within TTL");
    assert.equal(wsCalled, 2);
    await fbClient.disconnect();

    // New daemon boot token on same URL invalidates cache key and re-probes TCP
    curToken = "tok-v2";
    const stFb3 = await fbClient.connect({ timeoutMs: 2000 });
    assert.equal(stFb3.status, "connected");
    assert.equal(tcpCalled, 2, "token rotation on same URL retries TCP discovery");
    assert.equal(wsCalled, 3);
    await fbClient.disconnect();
  }

  // Verify late pre-welcome fallback rejection never clears a newer generation's active socket
  {
    let rejectSlowWs = null;
    let wsAttempt = 0;
    let sock2Closed = false;
    const sock2Queue = [];
    let sock2Waiter = null;
    const sock2Push = (obj) => {
      const s = obj === null ? null : JSON.stringify(obj);
      if (sock2Waiter) {
        const w = sock2Waiter;
        sock2Waiter = null;
        w(s);
      } else {
        sock2Queue.push(s);
      }
    };
    const sock2 = {
      read: async () => (sock2Queue.length ? sock2Queue.shift() : new Promise((r) => (sock2Waiter = r))),
      write: async (d) => {
        const m = JSON.parse(d);
        if (m.type === "hello") {
          setTimeout(() => {
            sock2Push({
              type: "welcome",
              id: m.id,
              ok: true,
              negotiated_schema: clientMod.CLIENT_SCHEMA_VERSION,
              server_schema_range: { min: 3, max: 3 },
              server_version: "0.7.1",
              local_core_id: "c-new",
            });
          }, 5);
        }
      },
      close: async () => {
        sock2Closed = true;
        sock2Push(null);
      },
    };
    const raceClient = new clientMod.KeepClient({
      readWsConfig: async () => ({ url: "ws://127.0.0.1:41010/ws", token: "t" }),
      connectTcp: async () => ({
        read: async () => null,
        write: async () => {
          throw new Error("tcp write failed");
        },
        close() {},
      }),
      connectSocket: async () => {
        wsAttempt++;
        if (wsAttempt === 1) {
          return new Promise((_, rej) => {
            rejectSlowWs = rej;
          });
        }
        return sock2;
      },
      autoReconnect: false,
    });
    const p1 = raceClient.connect({ timeoutMs: 2000 }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 15));
    const st2 = await raceClient.reconnect();
    assert.equal(st2.status, "connected");
    assert.equal(raceClient._ws, sock2);
    rejectSlowWs?.(new Error("late fallback connectSocket rejection"));
    await p1;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(raceClient.isConnected(), true, "late fallback failure from superseded gen keeps client connected");
    assert.equal(raceClient._ws, sock2, "late fallback failure does not null newer _ws");
    assert.equal(sock2Closed, false, "late fallback failure never closes newer socket");
    await raceClient.disconnect();
  }

  // Verify pre-welcome TCP read error falls back within the same connect() attempt (even with autoReconnect: false),
  // whereas explicit hello_error (unauthorized) does NOT fall back to WS.
  {
    let tcpReadErrCalled = 0;
    let wsReadErrCalled = 0;
    let failedTcpClosed = false;
    const errClient = new clientMod.KeepClient({
      readWsConfig: async () => ({ url: "ws://127.0.0.1:41011/ws", token: "t" }),
      connectTcp: async () => {
        tcpReadErrCalled++;
        let helloSent = false;
        let readWait = null;
        return {
          read: async () => {
            if (helloSent) throw new Error("ECONNRESET");
            return new Promise((_, rej) => (readWait = rej));
          },
          write: async () => {
            helloSent = true;
            readWait?.(new Error("ECONNRESET"));
            readWait = null;
          },
          close: () => {
            failedTcpClosed = true;
            readWait?.(new Error("closed"));
          },
        };
      },
      connectSocket: async () => {
        wsReadErrCalled++;
        const q = [];
        let w = null;
        const push = (o) => {
          const s = JSON.stringify(o);
          if (w) {
            const r = w;
            w = null;
            r(s);
          } else q.push(s);
        };
        return {
          read: async () => (q.length ? q.shift() : new Promise((r) => (w = r))),
          write: async (d) => {
            const m = JSON.parse(d);
            if (m.type === "hello") {
              push({
                type: "welcome",
                id: m.id,
                ok: true,
                negotiated_schema: clientMod.CLIENT_SCHEMA_VERSION,
                server_schema_range: { min: 3, max: 3 },
                server_version: "0.7.1",
                local_core_id: "c-readerr-ws",
              });
            }
          },
          close: async () => push(null),
        };
      },
      autoReconnect: false,
    });
    const stReadErr = await errClient.connect({ timeoutMs: 2000 });
    assert.equal(stReadErr.status, "connected", "pre-welcome TCP read error falls back inside the same connect()");
    assert.equal(tcpReadErrCalled, 1);
    assert.equal(wsReadErrCalled, 1);
    assert.equal(failedTcpClosed, true, "failed TCP socket is closed before WS fallback");
    await errClient.disconnect();

    let wsAuthCalls = 0;
    const authErrClient = new clientMod.KeepClient({
      readWsConfig: async () => ({ url: "ws://127.0.0.1:41012/ws", token: "bad" }),
      connectTcp: async () => {
        let waiter = null;
        let pendingFrame = null;
        return {
          read: async () => {
            if (pendingFrame) {
              const f = pendingFrame;
              pendingFrame = null;
              return f;
            }
            return new Promise((r) => (waiter = r));
          },
          write: async (d) => {
            const m = JSON.parse(String(d).trim());
            const frame = Buffer.from(
              `${JSON.stringify({
                type: "hello_error",
                id: m.id,
                ok: false,
                code: "unauthorized",
                message: "bad token",
                server_schema_range: { min: 3, max: 3 },
              })}\n`,
              "utf8"
            );
            if (waiter) {
              const r = waiter;
              waiter = null;
              r(frame);
            } else pendingFrame = frame;
          },
          close: () => waiter?.(null),
        };
      },
      connectSocket: async () => {
        wsAuthCalls++;
        throw new Error("should not reach WS on unauthorized hello_error");
      },
      autoReconnect: false,
    });
    const authFail = await authErrClient.connect({ timeoutMs: 2000 }).catch((e) => e);
    assert.equal(authFail?.code, "unauthorized");
    assert.equal(wsAuthCalls, 0, "explicit hello_error does not fall back to WS");
    await authErrClient.disconnect();
  }

  // Verify scheduleSafeTimer cancels underlying after() Task handle, createViewScope cancels spawned tasks, and startDaemonSync uses deterministic slotId
  {
    let afterTaskCanceled = false;
    const cancelTimer = clientMod.scheduleSafeTimer(5000, () => {}, {
      after: () => ({
        cancel() {
          afterTaskCanceled = true;
        },
      }),
    });
    cancelTimer();
    assert.equal(afterTaskCanceled, true, "scheduleSafeTimer invokes cancel() on provider.after task handle");

    // The host shell defines a global setTimeout that only throws; with no live view it must cancel, not throw.
    {
      const freshClient = loadEsmInVm(CLIENT_PATH, { "./keep_schema_version.js": schemaMod });
      let cancelled = 0;
      freshClient.__sandbox.setTimeout = () => {
        throw new Error("`setTimeout` is not available in the shell");
      };
      freshClient.scheduleSafeTimer(10, () => {}, {
        provider: { after: () => null, isDisposed: () => true },
        onCancel: () => cancelled++,
      });
      assert.equal(cancelled, 1, "scheduleSafeTimer cancels when the host's setTimeout throws");

      // No timer can bound the wait for a connection, so it ends instead of hanging.
      const stuck = new freshClient.KeepClient({
        wsFactory: () => new Promise(() => {}),
        autoReconnect: false,
        timerProvider: { after: () => null, isDisposed: () => true },
      });
      stuck._startLifecycle = () => {};
      await assert.rejects(stuck.connect({ timeoutMs: 10 }), (err) => err.code === "cancelled");
      assert.equal(stuck._connectWaiters.length, 0, "a cancelled wait leaves the queue");
      assert.equal(stuck._connectingGen, null, "and the next connect starts over instead of joining it");
      await stuck.disconnect();
    }

    let spawnTaskCanceled = false;
    const view = {};
    const scope = core.createViewScope(view, {
      spawn: () => ({
        cancel() {
          spawnTaskCanceled = true;
        },
      }),
      timer: { after: () => ({ cancel() {} }) },
    });
    scope.spawn(async () => {});
    scope.close();
    assert.equal(spawnTaskCanceled, true, "createViewScope.close() cancels active spawned Task handles");

    resetHost();
    const timerStub = {
      timer: { after: (_ms, _fn) => ({ cancel() {} }) },
      spawn: () => ({ cancel() {} }),
      notify: () => {},
    };
    core.startDaemonSync(timerStub);
    const syncClient1 = core.getDaemonClient();
    const firstSlotId = syncClient1?._slotId;
    assert.equal(syncClient1?._replaceSlot, true, "startDaemonSync requests slot replacement");
    assert.ok(
      typeof firstSlotId === "string" &&
        firstSlotId.startsWith("herdr-keep-header-") &&
        firstSlotId !== "herdr-keep-header-main",
      `startDaemonSync generates process-local slotId (got ${firstSlotId})`
    );
    assert.equal(
      host.shared.get("keep.headerSlotId"),
      undefined,
      "header slotId must stay process-local rather than persisting into shared()"
    );
    core.stopDaemonSync({ disconnect: true });

    // Reconnecting/restarting in the same app process reuses the process-local slotId.
    core.startDaemonSync(timerStub);
    assert.equal(
      core.getDaemonClient()?._slotId,
      firstSlotId,
      "same process preserves slotId across startDaemonSync restarts"
    );
    core.stopDaemonSync({ disconnect: true });

    // Separate KeepClient instances without an explicit slotId receive distinct per-client defaults.
    const anon1 = new clientMod.KeepClient({ autoReconnect: false });
    const anon2 = new clientMod.KeepClient({ autoReconnect: false });
    assert.notEqual(anon1._slotId, anon2._slotId, "separate default KeepClients do not share a slotId");
    await anon1.disconnect();
    await anon2.disconnect();
  }

  // QA-05 (session.upserted woken preservation) & QA-06 (50ms coalesce split on session.upserted)
  {
    resetHost();
    host.spaces = [
      {
        id: "sp1",
        name: "alpha",
        folder: "/tmp/alpha",
        tabs: [
          { id: "tb-snz", name: "Snoozed Parent", active: false },
          { id: "tb-other", name: "Other Tab", active: true },
        ],
      },
    ];
    host.focused = { space: "sp1", tab: "tb-other", pane: "p-other" };
    host.panes = [
      { pane: "p-snz", tab: "tb-snz", terminal: "t-snz", cwd: "/tmp/alpha" },
      { pane: "p-other", tab: "tb-other", terminal: "t-other", cwd: "/tmp/alpha" },
    ];
    host.terminals = [
      { address: "t-snz", status: "idle", state: "live" },
      { address: "t-other", status: "idle", state: "live" },
      {
        address: "t-child",
        parent: "t-snz",
        status: "blocked",
        report: { app: "codex", state: "blocked", kind: "question" },
      },
    ];
    host.shared.set("keep.sessionNoticeSeen", null);
    host.notifications.length = 0;

    const origWs = host.wsMockActive;
    const origRpcHandler = host.rpcHandler;
    host.wsMockActive = true;
    host.rpcHandler = async (method) => {
      if (method === "state.snapshot") {
        return {
          local_core_id: "c-qa06",
          peers: [],
          machines: {
            "c-qa06": {
              core_id: "c-qa06",
              head_seq: 1,
              projects: {},
              sessions: {
                "tb-snz": mkSessionView({
                  id: "tb-snz",
                  spaceId: "sp1",
                  title: "Snoozed Parent",
                  shelf: "snoozed",
                  snoozedUntil: Date.now() + 3600_000,
                }),
                "tb-woke-sparse": mkSessionView({
                  id: "tb-woke-sparse",
                  spaceId: "sp1",
                  title: "Woke Sparse",
                  shelf: "active",
                  wake: { seq: 1, origin: { kind: "timer_expired", snoozedAt: 1000, untilMs: 2000 }, wokeAtMs: 2000 },
                  primaryAttention: { kind: "woke", source: "snooze", urgencyRank: 3, elevatesInActive: true },
                }),
              },
              settings: {},
            },
          },
        };
      }
      return {};
    };

    const syncCx = {
      timer: {
        after: (ms, fn) => {
          const id = setTimeout(fn, ms);
          return { cancel: () => clearTimeout(id) };
        },
      },
      spawn: () => ({ cancel: () => {} }),
      notify: () => {
        core.syncSessionNotices();
      },
    };
    core.startDaemonSync(syncCx);
    await waitUntil(
      () =>
        core.getDaemonStatus().status === "connected" &&
        host.shared.get("keep.state")?.sessions?.["tb-woke-sparse"]?.primaryAttention?.kind === "woke",
      { label: "QA-05 initial woke snapshot synced" }
    );

    // QA-05: session carrying primaryAttention.kind="woke" is retained
    assert.equal(
      host.shared.get("keep.state")?.sessions?.["tb-woke-sparse"]?.primaryAttention?.kind,
      "woke",
      "QA-05: snapshot preserves session with primaryAttention=woke"
    );

    // Take baseline notice snapshot
    core.syncSessionNotices();
    assert.equal(host.notifications.length, 0);

    // Atomic session.upserted arrives coalesced -> flushed after >50ms -> emits 1 child alert!
    host.pushWsEvent({
      type: "event",
      event: "session.upserted",
      core_id: "c-qa06",
      seq: 2,
      data: {
        machine: null,
        session: mkSessionView({
          id: "tb-snz",
          spaceId: "sp1",
          title: "Snoozed Parent",
          ownActivity: "idle",
          effectiveActivity: "pending_approval",
          shelf: "active",
          wake: { seq: 1, origin: { kind: "escalated", reason: "child_blocked" }, wokeAtMs: Date.now() },
          primaryAttention: {
            kind: "pending_approval",
            source: "child",
            childAddress: "t-child",
            urgencyRank: 6,
            elevatesInActive: true,
          },
          children: {
            total: 1,
            working: 0,
            attention: 1,
            failed: 0,
            items: [{ address: "t-child", status: "pending_approval" }],
          },
          guards: { canArchive: false, canAutoUnload: false, canAutoSettle: false, activeChildCount: 1 },
        }),
      },
    });
    await waitUntil(() => host.notifications.length >= 1, {
      label: "QA-06 coalesce flush emitted sub-agent toast",
    });
    assert.equal(host.notifications.length, 1, "QA-06: coalesce flush emits exactly one sub-agent toast");
    assert.equal(host.notifications[0].keep?.subAgent, true);
    assert.equal(host.notifications[0].keep?.status, "input");

    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = origWs;
    host.rpcHandler = origRpcHandler;
  }

  console.log(
    "PASS Part Q: TCP NDJSON chunk UTF-8/EINTR/hb/slot_id/fallback, WS<=4 RPC slot timeout, stateRev & buffering fixes"
  );
}

// ---------------------------------------------------------------------------
// Part R: Settle & archive guards fall back to Core panes()/terminals() when Keep state is empty/stale
// ---------------------------------------------------------------------------
{
  // R-1: Empty keepState.sessions with live working/blocked/grandchild children
  resetHost({ agentStatus: "idle", metaOverride: { title: "ColdParent" } });
  core.mutateState((d) => {
    d.sessions = {};
  });
  host.spaces = [
    {
      id: "sp1",
      name: "Cold",
      folder: "/tmp/repo",
      machine: null,
      tabs: [{ id: "tb1", name: "ColdParent", active: true }],
    },
    {
      id: "sp-remote",
      name: "Remote",
      folder: "/tmp/repo",
      machine: "qa-peer",
      tabs: [{ id: "qa-peer/tb1", name: "RemoteParent", active: false }],
    },
  ];
  host.panes = [
    { pane: "p1", tab: "tb1", terminal: "t1", cwd: "/tmp/repo", status: "idle" },
    { pane: "p-promo", tab: "tb-other", terminal: "t-promoted", cwd: "/tmp/repo", status: "working" },
    { pane: "qa-peer/p1", tab: "qa-peer/tb1", terminal: "qa-peer/t1", cwd: "/tmp/repo", status: "idle" },
  ];
  host.terminals = [
    { address: "t1", parent: null, state: "live", status: "idle", labels: { "herdr.tab": "tb1" } },
    { address: "t-work", parent: "t1", state: "live", status: { app: "codex", state: "working" } },
    {
      address: "t-grand",
      parent: "t-work",
      state: "live",
      status: { app: "codex", state: "blocked", kind: "question" },
    },
    { address: "t-idle", parent: "t1", state: "live", status: { app: "codex", state: "idle" } },
    { address: "t-done", parent: "t1", state: "finished", status: "idle" },
    { address: "t-killed", parent: "t1", state: "live", reason: "killed", status: "working" },
    { address: "t-plan", parent: "t1", state: "live", status: { app: "codex", state: "blocked", kind: "plan" } },
    { address: "t-promoted", parent: "t1", state: "live", status: "working" },
    { address: "qa-peer/t1", parent: null, state: "live", status: "idle", labels: { "herdr.tab": "qa-peer/tb1" } },
    { address: "qa-peer/t2", parent: "qa-peer/t1", state: "live", status: "working" },
  ];

  // Even with empty sessions, requestSettleThread opens 3-button confirm for active local children (t-work + t-grand = 2)
  host.overlays.length = 0;
  core.requestSettleThread("tb1", true, "manual");
  assert.equal(host.overlays.at(-1)?.spec?.mod, "keep-confirm", "empty sessions + working child opens keep-confirm");
  assert.equal(host.overlays.at(-1)?.spec?.props?.secondaryAction?.cascade, "keep_children");
  assert.equal(host.overlays.at(-1)?.spec?.props?.action?.cascade, "kill_children");
  assert.ok(
    String(host.overlays.at(-1)?.spec?.props?.message || "").includes("2"),
    `expected active child count 2, got: ${host.overlays.at(-1)?.spec?.props?.message}`
  );

  // Stale SessionView (sessions[tb1] exists with activeChildCount: 0) still opens confirm from Core terminals()
  core.mutateState((d) => {
    d.sessions = {
      tb1: mkSessionView({
        id: "tb1",
        guards: { canArchive: true, settleNeedsCascadeConfirm: false, activeChildCount: 0 },
      }),
    };
  });
  host.overlays.length = 0;
  core.requestSettleThread("tb1", true, "manual");
  assert.equal(host.overlays.at(-1)?.spec?.mod, "keep-confirm", "stale SessionView + working child opens keep-confirm");

  // Remote @peer tab with empty sessions opens confirm for qa-peer/t2
  host.overlays.length = 0;
  core.requestSettleThread("qa-peer/tb1", true, "manual");
  assert.equal(
    host.overlays.at(-1)?.spec?.mod,
    "keep-confirm",
    "@peer tab with empty sessions and working child opens keep-confirm"
  );

  // Cycle in parent chain must terminate without infinite loop, and errored child rolled up to
  // "blocked" in host.agents() must NOT trigger busy-child settle confirm.
  host.terminals = [
    { address: "t1", parent: null, state: "live", status: "idle" },
    { address: "t-idle", parent: "t1", state: "live", status: "idle" },
    { address: "t-done", parent: "t1", state: "finished", status: "working" },
    { address: "t-killed", parent: "t1", state: "live", reason: "killed", status: "working" },
    { address: "t-plan", parent: "t1", state: "live", status: { state: "blocked", kind: "plan" } },
    { address: "t-err", parent: "t1", state: "live", status: "error" },
    { address: "t-promoted", parent: "t1", state: "live", status: "working" },
    { address: "t-cyc-a", parent: "t-cyc-b", state: "live", status: "working" },
    { address: "t-cyc-b", parent: "t-cyc-a", state: "live", status: "working" },
  ];
  host.agents = [{ address: "t-err", status: "blocked" }];
  core.mutateState((d) => {
    d.sessions = {};
  });
  host.overlays.length = 0;
  core.requestSettleThread("tb1", true, "manual");
  assert.equal(
    host.overlays.length,
    0,
    "idle/finished/killed/plan/error/promoted/cycle children settle without confirm"
  );

  // Sibling archiveThread blocks when sessions is empty/stale and an idle live child exists
  host.notifications.length = 0;
  core.archiveThread("tb1", true);
  assert.equal(host.notifications.at(-1)?.level, "warning", "archiveThread blocks when live child exists in Core");

  // When only finished/killed/promoted children remain, archiveThread is not blocked by live child check
  host.terminals = [
    { address: "t1", parent: null, state: "live", status: "idle" },
    { address: "t-done", parent: "t1", state: "finished", status: "idle" },
    { address: "t-killed", parent: "t1", state: "live", reason: "killed", status: "idle" },
    { address: "t-promoted", parent: "t1", state: "live", status: "working" },
  ];
  host.notifications.length = 0;
  core.archiveThread("tb1", true);
  assert.equal(host.notifications.length, 0, "archiveThread allows archiving when no live pane-less child exists");

  console.log("PASS Part R: requestSettleThread & archiveThread Core fallback when sessions is empty or stale");
}

// ---------------------------------------------------------------------------
// Part S: Subtabs remote qualification, core_id live.updated fallback,
//         herdr.terminals() fallback, showSubAgent & syncHostChrome parity
// ---------------------------------------------------------------------------
{
  const origWs = host.wsMockActive;
  const origRpcHandler = host.rpcHandler;
  const savedSpaces = host.spaces;
  const savedPanes = host.panes;
  const savedTerminals = host.terminals;
  const savedFocused = host.focused;
  const savedLayout = host.layout;

  try {
    const partSRpcCalls = [];
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      partSRpcCalls.push({ method, params });
      if (method === "state.snapshot") {
        return {
          local_core_id: "core-local",
          machines: {
            "core-local": {
              core_id: "core-local",
              machine: null,
              head_seq: 1,
              projects: {},
              sessions: {},
              settings: {},
              git_cache: {},
              pr_cache: {},
              machines: [],
            },
            "core-mbp": {
              core_id: "core-mbp",
              machine: "mbp",
              head_seq: 1,
              projects: {},
              sessions: {
                "tb-rem": mkSessionView({
                  id: "tb-rem",
                  spaceId: "sp-rem",
                  machine: "mbp",
                  title: "Remote Parent",
                  shelf: "active",
                }),
              },
              settings: {},
              git_cache: {},
              pr_cache: {},
              machines: [],
            },
          },
          peers: [
            {
              core_id: "core-mbp",
              name: "mbp",
              target: "mbp",
              via: false,
              state: "connected",
              protocol_mismatch: false,
            },
          ],
        };
      }
      return { ok: true };
    };

    core.startDaemonSync();
    await new Promise((r) => setTimeout(r, 40));

    // 1) session.upserted with data.machine === null resolves alias from getDaemonPeers() via ev.core_id
    const wtNames = ["issue-173", "issue-231", "issue-244", "issue-245", "issue-246", "issue-247"];
    host.pushWsEvent({
      type: "event",
      core_id: "core-mbp",
      event: "session.upserted",
      data: {
        machine: null,
        session: mkSessionView({
          id: "tb-rem",
          spaceId: "sp-rem",
          title: "Remote Parent",
          ownActivity: "idle",
          effectiveActivity: "working",
          isWorkingEffective: true,
          shelf: "active",
          children: {
            total: 6,
            working: 6,
            attention: 0,
            failed: 0,
            items: wtNames.map((name, i) => ({
              address: `t-sub-${i + 1}`,
              name,
              agent: "agy",
              cwd: `/work/repo/.worktrees/${name}`,
              branch: name,
              status: "working",
              termState: "running",
              isCrossWorktree: true,
            })),
          },
        }),
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(core.getSessionView("tb-rem"), null, "remote session.upserted must not pollute local sessions");
    const remView = core.getSessionView("mbp/tb-rem");
    assert.ok(remView, "remote session.upserted resolves mbp alias from core_id peer table");
    assert.equal(remView.children.items.length, 6);
    assert.equal(remView.children.items[0].address, "mbp/t-sub-1");
    assert.equal(remView.children.items[0].wireAddress, "t-sub-1");

    const resolvedFromLive = core.resolveSubtabChildren("mbp/tb-rem");
    assert.equal(resolvedFromLive.length, 6);
    assert.deepEqual([...resolvedFromLive.map((c) => c.name)], wtNames);
    assert.equal(resolvedFromLive[5].address, "mbp/t-sub-6");

    // 2) Fallback from herdr.terminals() & herdr.panes() when SessionView omits/delays children
    core.mutateState((d) => {
      d.sessions = {};
    });
    host.spaces = [
      {
        id: "mbp/sp-rem",
        name: "repo",
        folder: "/work/repo",
        machine: "mbp",
        active: true,
        tabs: [
          { id: "mbp/tb-rem", name: "Main", active: true },
          { id: "mbp/tb-other", name: "Other", active: false },
        ],
      },
    ];
    host.panes = [
      { tab: "mbp/tb-rem", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true },
      { tab: "mbp/tb-other", pane: "mbp/p2", terminal: "mbp/t-other", cwd: "/work/repo" },
    ];
    host.terminals = [
      { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
      { address: "mbp/t-other", state: "running", status: "idle", cwd: "/work/repo" },
      ...wtNames.map((name, i) => ({
        address: `mbp/t-sub-${i + 1}`,
        parent: i === 0 ? "t-lead" : "mbp/t-lead", // tests both bare unmapped parent and prefixed parent
        name,
        title: name,
        cwd: `/work/repo/.worktrees/${name}`,
        branch: name,
        state: "running",
        status: "working",
        program: { key: "agy", name: "Antigravity", shell: false, agent: true },
      })),
      {
        address: "mbp/t-sub-ended",
        parent: "mbp/t-lead",
        name: "ended-one",
        state: "finished",
        cwd: "/work/repo/.worktrees/ended",
      },
      {
        address: "t-local-decoy",
        parent: "t-lead",
        name: "local-decoy",
        state: "running",
        cwd: "/tmp/local",
      },
    ];

    const fallbackChildren = core.resolveSubtabChildren("mbp/tb-rem");
    assert.equal(fallbackChildren.length, 6, "fallback discovers all 6 live remote worktree children");
    assert.deepEqual(
      [...fallbackChildren.map((c) => c.name)],
      wtNames,
      "fallback preserves explicit terminal names even when matching cwd leaf"
    );
    assert.deepEqual(
      [...fallbackChildren.map((c) => c.address)],
      wtNames.map((_, i) => `mbp/t-sub-${i + 1}`)
    );
    assert.equal(fallbackChildren[0].wireAddress, "t-sub-1");
    assert.equal(fallbackChildren[0].isCrossWorktree, true);

    // 3) showSubAgent qualifies bare remote child address & resolves pane even if focused().tab lacks prefix
    host.focused = { space: "mbp/sp-rem", tab: "tb-rem", pane: "mbp/p1", shown: null };
    host.runs.length = 0;
    assert.equal(core.showSubAgent("mbp/tb-rem", "t-sub-5"), true);
    assert.deepEqual(JSON.parse(JSON.stringify(host.runs.at(-1))), {
      cmd: "terminal.show",
      args: { terminal: "mbp/t-sub-5", pane: "mbp/p1" },
    });

    // 4) syncHostChrome falls back to active space's active tab when focused().tab is missing and never calls layout.show/hide
    host.focused = { space: "mbp/sp-rem", tab: null, pane: null, shown: null };
    host.layout = {
      id: "root",
      children: [
        { id: "sidebar", hidden: false, px: 300 },
        { id: "active-tab", children: [] },
        { id: "statusbar", hidden: false },
        { id: "panel", hidden: true },
      ],
    };
    assert.equal(core.resolveFocusedTab(host.focused, host.spaces).tabId, "mbp/tb-rem");
    assert.ok(core.resolveSubtabChildren("mbp/tb-rem").length > 0);
    host.runs.length = 0;
    core.syncHostChrome();
    assert.equal(
      host.runs.some((r) => r.cmd === "mod.open" && r.args?.name === "keep-banner"),
      false,
      "syncHostChrome does not open keep-banner when no blocking issue exists"
    );
    assert.equal(
      host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
      false,
      "syncHostChrome never emits layout.show/hide on active-space fallback"
    );

    // 5) resolveFocusedTab maps bare focused().tab against active remote space ("tb-rem" -> "mbp/tb-rem")
    // even when another local space ALSO owns a bare tab named "tb-rem"
    host.spaces = [
      ...host.spaces,
      {
        id: "sp-local-collision",
        name: "local",
        folder: "/tmp/local",
        machine: null,
        active: false,
        tabs: [{ id: "tb-rem", name: "Local Tab", active: true }],
      },
    ];
    host.focused = { space: "mbp/sp-rem", tab: "tb-rem", pane: "mbp/p1", shown: null };
    assert.equal(
      core.resolveFocusedTab(host.focused, host.spaces).tabId,
      "mbp/tb-rem",
      "resolveFocusedTab maps bare focused().tab to scoped peer tab ID over colliding local tab"
    );
    host.layout.children[1].active = "sub-tabs";
    host.runs.length = 0;
    core.syncHostChrome();
    assert.equal(
      host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
      false,
      "syncHostChrome never emits layout.show/hide when bare focused().tab resolves to remote peer tab"
    );

    // 6) resolveSubtabChildren("mbp/tb-rem") never adopts a bare local pane or local ancestor
    // Remove exact "mbp/tb-rem" pane so only the bare local pane "tb-rem" remains
    host.panes = [
      { tab: "tb-rem", pane: "p-local-decoy", terminal: "t-local-parent", cwd: "/tmp/local" },
      { tab: "mbp/tb-other", pane: "mbp/p2", terminal: "mbp/t-other", cwd: "/work/repo" },
    ];
    host.terminals.push(
      { address: "t-local-parent", state: "running", status: "idle", cwd: "/tmp/local" },
      { address: "mbp/t-foreign-child", parent: "t-local-parent", name: "foreign", state: "running", cwd: "/tmp" }
    );
    const strictChildren = core.resolveSubtabChildren("mbp/tb-rem");
    assert.equal(
      strictChildren.length,
      0,
      "remote tab with missing peer pane never falls back to bare local pane or local ancestor"
    );

    // 6b) showSubAgent refuses colliding bare local pane even while peer SessionView keeps strip visible
    core.mutateState((d) => {
      d.sessions["mbp/tb-rem"] = mkSessionView({
        id: "mbp/tb-rem",
        machine: "mbp",
        ownActivity: "idle",
        effectiveActivity: "working",
        isWorkingEffective: true,
        shelf: "active",
        children: {
          total: 1,
          working: 1,
          attention: 0,
          failed: 0,
          items: [
            {
              address: "mbp/t-sub-1",
              wireAddress: "t-sub-1",
              name: "issue-173",
              agent: "agy",
              cwd: "/work/repo/.worktrees/issue-173",
              branch: "issue-173",
              status: "working",
              termState: "running",
              isCrossWorktree: true,
            },
          ],
        },
      });
    });
    host.focused = { space: "sp-local-collision", tab: "tb-rem", pane: "p-local-decoy", shown: "t-local-child" };
    host.runs.length = 0;
    assert.equal(core.showSubAgent("mbp/tb-rem", null), false, "showSubAgent(Main) ignores colliding local pane");
    assert.equal(
      core.showSubAgent("mbp/tb-rem", "mbp/t-sub-1"),
      false,
      "showSubAgent(child) ignores colliding local pane"
    );
    assert.equal(host.runs.length, 0, "showSubAgent emits zero terminal.show calls without peer pane ownership");
    core.mutateState((d) => {
      d.sessions = {};
    });

    // 7) killChild / detachChild stay scoped to explicit remote tabId when peer metadata is absent,
    // remote space disappears, AND both bare local + another peer suffix-matching session exist
    core.mutateState((d) => {
      if (d.machines["core-mbp"]?.sessions) delete d.machines["core-mbp"].sessions["tb-rem"];
      delete d.sessions["mbp/tb-rem"];
      d.sessions["tb-rem"] = mkSessionView({
        id: "tb-rem",
        spaceId: "sp-local-collision",
        title: "Local Collision",
        shelf: "active",
      });
      d.sessions["other/tb-rem"] = mkSessionView({
        id: "other/tb-rem",
        spaceId: "other/sp",
        machine: "other",
        title: "Other Peer Collision",
        shelf: "active",
        snapshot: { machine: "other" },
      });
    });
    host.spaces = [
      { id: "sp-local-collision", name: "local", folder: "/tmp/local", machine: null, tabs: [{ id: "tb-rem" }] },
      { id: "mbp/sp-other", name: "wt-space", folder: "/work/repo/.worktrees/issue-173", machine: "mbp", tabs: [] },
    ];
    partSRpcCalls.length = 0;
    assert.equal(await core.killChild("mbp/tb-rem", "mbp/t-sub-1"), true);
    const killCall = partSRpcCalls.find((c) => c.method === "session.kill_child");
    assert.equal(
      killCall?.params?.machine || killCall?.params?.target_core,
      "mbp",
      "killChild keeps explicit remote machine despite missing peer meta & colliding local/other threads"
    );
    assert.equal(killCall?.params?.tab_id, "tb-rem");
    assert.equal(killCall?.params?.address, "t-sub-1");

    partSRpcCalls.length = 0;
    assert.equal(await core.detachChild("mbp/tb-rem", "mbp/t-sub-1", "mbp/sp-other"), true);
    const detachCall = partSRpcCalls.find((c) => c.method === "session.detach_child");
    assert.equal(
      detachCall?.params?.machine || detachCall?.params?.target_core,
      "mbp",
      "detachChild keeps explicit remote machine despite missing peer meta & colliding local/other threads"
    );
    assert.equal(detachCall?.params?.tab_id, "tb-rem");
    assert.equal(detachCall?.params?.address, "t-sub-1");
    assert.equal(detachCall?.params?.space_id, "mbp/sp-other");

    // Queued kill_child / detach_child via keep-header retain scoped child address until dispatch
    core.stopDaemonSync({ disconnect: true });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.shared.set("keep.daemonStatus", { status: "connected" });
    host.shared.set("keep.rpcActions", []);
    host.layout = { id: "root", children: [{ id: "header", hidden: false }] };
    assert.equal(await core.killChild("mbp/tb-rem", "t-sub-1"), true);
    assert.equal(await core.detachChild("mbp/tb-rem", "t-sub-1", "mbp/sp-other"), true);
    const queued = host.shared.get("keep.rpcActions");
    assert.equal(queued[0]?.kind, "kill_child");
    assert.equal(queued[0]?.address, "mbp/t-sub-1", "queued kill_child retains scoped child address");
    assert.equal(queued[1]?.kind, "detach_child");
    assert.equal(queued[1]?.address, "mbp/t-sub-1", "queued detach_child retains scoped child address");
    host.shared.set("keep.rpcActions", []);
    host.shared.delete("keep.headerOwnerAlive");
    host.shared.delete("keep.daemonStatus");

    console.log(
      "PASS Part S: remote live.updated peer fallback, resolveSubtabChildren fallback, showSubAgent qualification & syncHostChrome"
    );
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = origWs;
    host.rpcHandler = origRpcHandler;
    host.spaces = savedSpaces;
    host.panes = savedPanes;
    host.terminals = savedTerminals;
    host.focused = savedFocused;
    host.layout = savedLayout;
  }
}

// ---------------------------------------------------------------------------
// Part T: Local-only prefs (items 1,2,3,5,6,7 + project/machine/worktree prefs),
//         custom relative snooze guard, & multi-machine getUnifiedProjects
// ---------------------------------------------------------------------------
{
  const origWs = host.wsMockActive;
  const origRpcHandler = host.rpcHandler;
  const origWrite = host.writeTextFileImpl;
  const origRead = host.readTextFileImpl;
  const savedSpaces = host.spaces;

  const files = new Map();
  const rpcCalls = [];
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    rpcCalls.push({ method, params });
    if (method === "settings.update") return { ok: true };
    if (method === "state.snapshot") {
      return { local_core_id: "core-local", machines: {}, peers: [] };
    }
    return {};
  };
  host.writeTextFileImpl = async (p, content) => {
    files.set(p, content);
  };
  host.readTextFileImpl = async (p) => {
    if (files.has(p)) return files.get(p);
    throw new Error(`ENOENT: ${p}`);
  };

  try {
    core.setRememberedProjectMachine("proj:acme", "gpu-box::/srv/acme");
    core.setRememberedWorktreeMode("gpu-box", "/srv/acme", "worktree");
    core.updateSettings({
      lastAddProjectMachine: "gpu-box",
      addProjectOpenHome: false,
      lastAgent: "codex",
      rightPanelTab: "files",
    });
    core.toggleCollapsedProjectKey("proj:acme");
    core.toggleShelfCollapsedLocal("settled");
    core.setFileViewerSoftWrap(false);
    core.setRememberedScratchMachine("devbox");
    core.setRememberedBrowsePath("gpu-box", "/srv/acme");
    core.setRememberedCustomSnooze("2h");
    core.setRememberedCustomSnooze("09:30"); // clock string must be ignored
    assert.equal(core.getRememberedCustomSnooze(), "2h", "Relative snooze duration is kept while HH:MM is ignored");

    await new Promise((r) => setTimeout(r, 40));

    const localEntry = Array.from(files.entries()).find(([p]) => p.endsWith("keep-local-prefs.json"));
    assert.ok(localEntry, "All local-only prefs flush to keep-local-prefs.json");
    const parsed = JSON.parse(localEntry[1]);
    assert.equal(parsed.lastMachineByProject["proj:acme"], "gpu-box::/srv/acme");
    assert.equal(parsed.worktreeModeByBinding["gpu-box::/srv/acme"], "worktree");
    assert.equal(parsed.lastAddProjectMachine, "gpu-box");
    assert.equal(parsed.addProjectOpenHome, false);
    assert.equal(parsed.lastAgent, "codex");
    assert.deepEqual(parsed.collapsedProjectKeys, ["proj:acme"]);
    assert.deepEqual(parsed.collapsedShelves, { snoozed: true, settled: false });
    assert.equal(parsed.rightPanelTab, "files");
    assert.equal(parsed.fileViewerSoftWrap, false);
    assert.equal(parsed.lastScratchMachine, "devbox");
    assert.equal(parsed.lastBrowsePathByMachine["gpu-box"], "/srv/acme");
    assert.equal(parsed.lastCustomSnooze, "2h");

    // Local prefs must never sync via settings.update RPC
    const leakedToSync = rpcCalls
      .filter((c) => c.method === "settings.update")
      .some((c) => {
        const patchKeys = Object.keys(c.params?.patch || {});
        return patchKeys.some((k) =>
          [
            "lastMachineByProject",
            "worktreeModeByBinding",
            "lastAddProjectMachine",
            "addProjectOpenHome",
            "lastAgent",
            "collapsedProjectKeys",
            "collapsedShelves",
            "rightPanelTab",
            "fileViewerSoftWrap",
            "lastScratchMachine",
            "lastBrowsePathByMachine",
            "lastCustomSnooze",
            "pinnedAgentsByMachine",
            "seenInstalledAgentsByMachine",
          ].includes(k)
        );
      });
    assert.equal(leakedToSync, false, "LOCAL_ONLY_PREF_KEYS never leak into settings.update RPC");

    // Multi-machine getUnifiedProjects + getDefaultOnlineBinding fallback when remembered host is offline
    const savedState = core.getState();
    core.mutateState((d) => {
      d.machines = {
        ...d.machines,
        "core-local": { core_id: "core-local", machine: null, head_seq: 1 },
        "core-gpu": { core_id: "core-gpu", machine: "gpu-box", head_seq: 1 },
      };
      d.peers = [{ name: "gpu-box", core_id: "core-gpu", connected: false }];
      d.gitCache = {
        "local::/Users/tester/acme": {
          isGit: true,
          branch: "main",
          repoIdentity: "github.com/acme/api",
          remoteUrl: "https://github.com/acme/api.git",
          remoteForge: "github",
          remoteSlug: "acme/api",
          defaultBranch: "upstream/main",
        },
        "gpu-box::/srv/acme": {
          isGit: true,
          branch: "feat/x",
          repoIdentity: "github.com/acme/api",
          remoteUrl: "https://github.com/acme/api.git",
          remoteForge: "github",
          remoteSlug: "acme/api",
          defaultBranch: "upstream/main",
        },
      };
    });
    const fakeSpaces = [
      { id: "sp-loc-acme", name: "acme", folder: "/Users/tester/acme", machine: null, tabs: [] },
      { id: "gpu/sp-gpu-acme", name: "acme", folder: "/srv/acme", machine: "gpu-box", tabs: [] },
    ];
    const unified = core.getUnifiedProjects(core.getState(), fakeSpaces, core.getSettings());
    const acmeUnified = unified.find((u) => u.repoIdentity === "github.com/acme/api");
    assert.ok(acmeUnified, "getUnifiedProjects groups machines by repoIdentity");
    assert.equal(acmeUnified.bindings.length, 2, "Unified acme project exposes 2 machine bindings");
    core.setRememberedProjectMachine(acmeUnified.projectId, "gpu-box::/srv/acme");
    const pickedDefault = core.getDefaultOnlineBinding(acmeUnified);
    assert.equal(
      pickedDefault?.bindingKey,
      "local::/Users/tester/acme",
      "getDefaultOnlineBinding skips offline remembered binding and chooses online local binding"
    );

    // Concurrent local-pref saves serialize cleanly (latest update always wins)
    core.updateSettings({ lastAgent: "claude" });
    core.updateSettings({ lastAgent: "codex", lastScratchMachine: "prod-box" });
    await new Promise((r) => setTimeout(r, 50));
    const latestLocalEntry = Array.from(files.entries()).find(([p]) => p.endsWith("keep-local-prefs.json"));
    const latestLocal = JSON.parse(latestLocalEntry[1]);
    assert.equal(latestLocal.lastAgent, "codex");
    assert.equal(latestLocal.lastScratchMachine, "prod-box");

    // openExternalUrl validates http(s) and prefers cx.open_url
    const openedUrls = [];
    core.openExternalUrl("javascript:alert(1)", { open_url: (u) => openedUrls.push(u) });
    core.openExternalUrl("https://github.com/acme/api", { open_url: (u) => openedUrls.push(u) });
    assert.deepEqual(openedUrls, ["https://github.com/acme/api"]);

    // Old daemon (v0.3.0 missing git.fetch in protocol.describe) rejects explicit baseRef fail-closed
    core.stopDaemonSync({ disconnect: true });
    let prepCalledOnOldDaemon = false;
    host.rpcHandler = async (method) => {
      if (method === "protocol.describe") {
        return { schema_version: 2, methods: ["state.snapshot", "fs.branches", "workspace.prepare_thread"] };
      }
      if (method === "workspace.prepare_thread") {
        prepCalledOnOldDaemon = true;
        return { ok: true };
      }
      return { ok: true };
    };
    const oldDaemonRes = await core.createNewThread({
      folder: "/Users/tester/acme",
      machine: null,
      worktreeMode: "worktree",
      baseRef: "refs/remotes/origin/main",
      agentKind: "codex",
    });
    assert.equal(oldDaemonRes.ok, false, "Explicit baseRef on v0.3.0 daemon fails closed");
    assert.equal(prepCalledOnOldDaemon, false, "Does not call workspace.prepare_thread on unsupported daemon");

    void savedState;

    console.log(
      "PASS Part T: local-only prefs (12 keys), custom snooze relative filter, & unified multi-machine projects"
    );
  } finally {
    core.updateSettings({
      addProjectOpenHome: true,
      collapsedProjectKeys: [],
      collapsedShelves: { snoozed: true, settled: true },
      rightPanelTab: "diff",
      fileViewerSoftWrap: true,
      lastScratchMachine: null,
      lastAddProjectMachine: null,
      lastAgent: null,
      lastCustomSnooze: "45m",
      lastMachineByProject: {},
      worktreeModeByBinding: {},
      lastBrowsePathByMachine: {},
    });
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = origWs;
    host.rpcHandler = origRpcHandler;
    host.writeTextFileImpl = origWrite;
    host.readTextFileImpl = origRead;
    host.spaces = savedSpaces;
  }
}

// ---------------------------------------------------------------------------
// Part S (palette): Command palette entries (mod.json "palette", herdr-app 0.1.18+) and isKeepLayoutActive().
// ---------------------------------------------------------------------------
{
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
  const modsByName = new Map(manifest.mods.map((m) => [m.name, m]));
  const en = i18nMod.MESSAGES.en;
  const ko = i18nMod.MESSAGES.ko;
  const paletteKeys = Object.keys(en).filter((k) => k.startsWith("palette."));
  const seenIds = new Set();
  const usedKeys = new Set();
  const paletteCommands = new Set();
  let entryCount = 0;
  const expectedAction = {
    "palette.newThread": "mod.open:keep-new-thread",
    "palette.newProject": "mod.open:keep-new-project",
    "palette.settings": "mod.open:keep-settings",
    "palette.pullRequests": "mod.open:keep-prs",
    "palette.archivedThreads": "mod.open:keep-archive",
    "palette.handoffSession": "mod.open:keep-handoff",
  };
  assert.deepEqual(Object.keys(expectedAction).sort(), [...paletteKeys].sort(), "every palette.* key has an action");

  for (const mod of manifest.mods) {
    const list = mod.manifest.palette;
    if (list === undefined) continue;
    assert.ok(Array.isArray(list), `${mod.name}: palette must be an array`);
    for (const p of list) {
      entryCount++;
      const label = `${mod.name} palette "${p.title}"`;
      assert.equal(typeof p.title, "string", `${label}: title must be a string`);
      assert.ok(p.title.trim(), `${label}: title must not be blank`);
      assert.equal(p.command, "mod.open", `${label}: palette entries must be layout-independent mod.open actions`);
      assert.equal(p.group, "Keep", `${label}: entries share the "Keep" group`);
      assert.equal(typeof p.words, "string", `${label}: words must be a string`);
      const args = p.args ?? {};
      assert.ok(args && typeof args === "object" && !Array.isArray(args), `${label}: args must be an object`);
      assert.deepEqual(Object.keys(args), ["name"], `${label}: mod.open takes only {name}`);
      const target = modsByName.get(args.name);
      assert.ok(target, `${label}: mod.open target ${args.name} is not a manifest mod`);
      assert.ok(target.manifest.overlay, `${label}: ${args.name} needs an overlay spec for mod.open`);
      assert.ok(
        fs.existsSync(path.join(REPO_ROOT, "mods", args.name, "main.ts")),
        `${label}: ${args.name} has no main.ts`
      );
      paletteCommands.add(`mod.open:${args.name}`);

      const id = `${p.command}:${JSON.stringify(args)}`;
      assert.ok(!seenIds.has(id), `${label}: duplicate command/args pair is dropped by herdr`);
      seenIds.add(id);

      const key = paletteKeys.find((k) => en[k] === p.title);
      assert.ok(key, `${label}: title must equal an EN palette.* message`);
      assert.ok(!usedKeys.has(key), `${label}: ${key} reused by two entries`);
      usedKeys.add(key);
      const action = `mod.open:${args.name}`;
      assert.equal(action, expectedAction[key], `${label}: runs ${action}, expected ${expectedAction[key]}`);
      const koWords = ko[key].replace(/^Keep:\s*/, "");
      assert.notEqual(ko[key], en[key], `${key}: KO message is untranslated`);
      assert.ok(p.words.includes(koWords), `${label}: words must include the KO title "${koWords}"`);
    }
  }
  assert.equal(entryCount, 6, "manifest.json declares the 6 layout-independent palette entries");
  assert.deepEqual([...usedKeys].sort(), [...paletteKeys].sort(), "every palette.* message backs exactly one entry");
  assert.ok(!paletteCommands.has("keep-header.toggle_sidebar"), "keep-header commands stay out of global palette");

  // isKeepLayoutActive checks
  const savedLayout = host.layout;
  const savedLayoutOptions = host.layoutOptions;
  const savedUnavailLayoutOptions = host.unavailableLayoutOptions;
  const savedHeaderOwner = host.shared.get("keep.headerOwnerAlive");
  try {
    host.layoutOptions = {};
    host.unavailableLayoutOptions = {};
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    host.layout = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "layouts", "keep.json"), "utf8"));
    assert.equal(
      core.isKeepLayoutActive(),
      true,
      "layouts/keep.json with running keep-header owner counts as Keep layout"
    );

    host.shared.set("keep.headerOwnerAlive", null);
    assert.equal(
      core.isKeepLayoutActive(),
      false,
      "raw visible keep-header without running owner (e.g. option-hidden) is not active"
    );
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });

    host.layout = { name: "custom", id: "root", children: [{ id: "work", content: { mod: "keep-header" } }] };
    assert.equal(core.isKeepLayoutActive(), true, "layout containing visible keep-header mod counts as Keep layout");

    host.layout = {
      name: "keep",
      id: "root",
      children: [{ id: "header", hidden: true, content: { mod: "keep-header" } }],
    };
    assert.equal(core.isKeepLayoutActive(), false, "hidden keep-header does not count as active Keep layout");

    host.layout = {
      id: "root",
      children: [
        {
          id: "chrome",
          hidden: true,
          children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }],
        },
      ],
    };
    assert.equal(core.isKeepLayoutActive(), false, "keep-header under hidden ancestor does not count as active");

    host.layout = {
      id: "root",
      type: "stack",
      active: "other",
      children: [
        { id: "keep-tab", children: [{ id: "header", content: { mod: "keep-header" } }] },
        { id: "other", children: [{ id: "active-tab", children: [] }] },
      ],
    };
    assert.equal(core.isKeepLayoutActive(), false, "keep-header inside inactive stack child does not count as active");

    host.layout = {
      id: "root",
      type: "stack",
      active: "keep-tab",
      children: [
        { id: "keep-tab", children: [{ id: "header", content: { mod: "keep-header" } }] },
        { id: "other", children: [{ id: "active-tab", children: [] }] },
      ],
    };
    assert.equal(core.isKeepLayoutActive(), true, "keep-header inside active stack child counts as Keep layout");

    host.layout = {
      id: "root",
      type: "stack",
      active: "other",
      children: [
        { id: "other", hidden: true, children: [{ id: "active-tab", children: [] }] },
        { id: "keep-tab", children: [{ id: "header", content: { mod: "keep-header" } }] },
      ],
    };
    assert.equal(
      core.isKeepLayoutActive(),
      true,
      "keep-header in first visible stack child when active child is hidden counts as active"
    );

    host.layout = { name: "keep", id: "root", children: [{ id: "active-tab", children: [] }] };
    assert.equal(core.isKeepLayoutActive(), false, "named keep layout without visible keep-header is not active");

    host.layout = {
      id: "root",
      children: [{ id: "header" }, { id: "sidebar" }, { id: "banner" }, { id: "panel-body" }],
    };
    assert.equal(
      core.isKeepLayoutActive(),
      false,
      "generic header/keep node IDs without keep-header mod are not active"
    );

    host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
    assert.equal(core.isKeepLayoutActive(), false, "named stock main layout is not Keep layout");

    host.layout = { id: "root", children: [{ id: "header", mod: "other-header" }, { id: "active-tab" }] };
    assert.equal(core.isKeepLayoutActive(), false, "header with non-keep mod is not Keep layout");

    host.layout = { id: "root", children: [{ id: "active-tab", children: [] }] };
    assert.equal(core.isKeepLayoutActive(), false, "bare stock layout without keep blocks is not Keep layout");

    host.layout = {
      id: "root",
      options: {
        show_header: {
          kind: "switch",
          default: false,
          set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
        },
      },
      children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }, { id: "active-tab" }],
    };
    host.layoutOptions = {};
    assert.equal(
      core.isKeepLayoutActive(),
      false,
      "option default hiding keep-header blocks even with retained headerOwnerAlive"
    );
    host.layoutOptions = { show_header: true };
    assert.equal(core.isKeepLayoutActive(), true, "option override showing keep-header enables Keep layout");

    host.layout = {
      id: "root",
      options: {
        chrome_vis: {
          kind: "choice",
          default: "hide",
          choices: [{ value: "hide" }, { value: "show" }],
          set: { hide: { chrome: { hidden: true } } },
        },
      },
      children: [{ id: "chrome", children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }] }],
    };
    host.layoutOptions = {};
    assert.equal(core.isKeepLayoutActive(), false, "option hiding ancestor of keep-header blocks Keep layout");
    host.layoutOptions = { chrome_vis: "show" };
    assert.equal(core.isKeepLayoutActive(), true, "option showing ancestor enables Keep layout");

    host.layout = {
      id: "root",
      options: {
        show_bar: {
          kind: "switch",
          default: false,
          set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
        },
      },
      children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }, { id: "active-tab" }],
    };
    host.layoutOptions = { show_bar: true };
    host.unavailableLayoutOptions = { show_bar: { blocked: { on: ["meter"] }, active: "off" } };
    assert.equal(
      core.isKeepLayoutActive(),
      false,
      "unavailableLayoutOptions active fallback hiding keep-header overrides requested layoutOptions"
    );

    host.unavailableLayoutOptions = {};
    host.layout = {
      id: "root",
      options: {
        show_header: {
          kind: "switch",
          default: true,
          set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
        },
        future_widget: {
          kind: "future",
          default: "show",
          set: { show: { header: { hidden: false } } },
        },
      },
      children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }, { id: "active-tab" }],
    };
    host.layoutOptions = { show_header: false, future_widget: "show" };
    assert.equal(
      core.isKeepLayoutActive(),
      false,
      "unsupported option kinds (kind !== switch|choice) are ignored and cannot unhide keep-header"
    );

    host.layout = {
      id: "root",
      options: {
        show_bar: {
          kind: "switch",
          default: false,
          set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
        },
      },
      children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }, { id: "active-tab" }],
    };
    host.layoutOptions = {};
    host.unavailableLayoutOptions = { show_bar: { blocked: { on: ["mod_a"], off: ["mod_b"] }, active: null } };
    assert.equal(
      core.isKeepLayoutActive(),
      true,
      "unavailableLayoutOptions active:null applies no patches rather than falling back to switch default"
    );

    // Top-level { root, options } shape (`l.options` instead of `root.options`)
    host.unavailableLayoutOptions = {};
    host.layout = {
      options: {
        show_bar: {
          kind: "switch",
          default: false,
          set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
        },
      },
      root: {
        id: "root",
        children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }, { id: "active-tab" }],
      },
    };
    host.layoutOptions = {};
    assert.equal(core.isKeepLayoutActive(), false, "top-level layout.options default hiding header blocks Keep layout");
    host.layoutOptions = { show_bar: true };
    assert.equal(core.isKeepLayoutActive(), true, "top-level layout.options override showing header activates Keep");

    // markKeepHeaderMounted sets headerOwnerAlive before sync starts, and stopDaemonSync clears it cleanly
    host.shared.delete("keep.headerOwnerAlive");
    core.markKeepHeaderMounted();
    assert.equal(core.isKeepLayoutActive(), true, "markKeepHeaderMounted activates Keep check before daemon sync");
    core.stopDaemonSync({ disconnect: true });
    assert.equal(
      host.shared.get("keep.headerOwnerAlive") ?? null,
      null,
      "stopDaemonSync clears headerOwnerAlive even if sync had not started"
    );
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });

    host.unavailableLayoutOptions = {};
    host.layoutOptions = {};
    host.layout = null;
    assert.equal(core.isKeepLayoutActive(), false, "null layout is not Keep layout");
  } finally {
    host.layout = savedLayout;
    host.layoutOptions = savedLayoutOptions;
    host.unavailableLayoutOptions = savedUnavailLayoutOptions;
    if (savedHeaderOwner === undefined) host.shared.delete("keep.headerOwnerAlive");
    else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner);
  }

  console.log(
    `PASS Part S: ${entryCount} command palette entries & isKeepLayoutActive match herdr rules, handlers & EN/KO i18n`
  );
}

// ---------------------------------------------------------------------------
// Part U: UnifiedProject 3-layer metrics, machine health, cleanupByMachine,
// listUnifiedRepoPrs, project Home banner/panel & local-pref cleanup.
// ---------------------------------------------------------------------------
{
  const origWs = host.wsMockActive;
  const origRpc = host.rpcHandler;
  const savedSpaces = host.spaces;
  const savedFocused = host.focused;
  const savedLayout = host.layout;
  const savedSettings = { ...core.getSettings() };
  const savedState = core.getState();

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
          children: [{ id: "panel-body", type: "stack", active: "diff", children: [{ id: "diff" }] }],
        },
      ],
    };

    // 1. UnifiedProject 3-layer metrics + precedence (customName/customColor/local faviconPath)
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "core-gpu", state: "connected", protocol_mismatch: false },
      { name: "ml-box", core_id: "core-ml", state: "needs_login", protocol_mismatch: false },
      { name: "old-box", core_id: "core-old", state: "connected", protocol_mismatch: true, error_code: "old_proto" },
      { name: "bare-box", core_id: "core-bare", state: "not_installed", protocol_mismatch: false },
    ]);
    core.mutateState((d) => {
      d.machines = [
        { name: "gpu-box", target: "gpu-box" },
        { name: "offline-listed", target: "offline-listed" },
      ];
      d.projects = {
        "local::/Users/tester/mono-a": {
          key: "local::/Users/tester/mono-a",
          name: "Local Mono",
          folder: "/Users/tester/mono-a",
          machine: null,
          persisted: true,
          persistedKey: "local::/Users/tester/mono-a",
          color: "#111111",
          faviconPath: "/Users/tester/mono-a/favicon.png",
        },
        "local::/Users/tester/mono-b": {
          key: "local::/Users/tester/mono-b",
          name: "Second Local",
          folder: "/Users/tester/mono-b",
          machine: null,
          persisted: true,
          persistedKey: "local::/Users/tester/mono-b",
        },
        "gpu-box::/srv/mono": {
          key: "gpu-box::/srv/mono",
          name: "Unified Mono",
          folder: "/srv/mono",
          machine: "gpu-box",
          persisted: true,
          persistedKey: "gpu-box::/srv/mono",
          customName: true,
          color: "#22AA66",
          customColor: true,
          faviconPath: "/srv/mono/favicon.png",
        },
        "local::/Users/tester/dual-a": {
          key: "local::/Users/tester/dual-a",
          name: "Dual Local A",
          folder: "/Users/tester/dual-a",
          machine: null,
          persisted: true,
        },
        "local::/Users/tester/dual-b": {
          key: "local::/Users/tester/dual-b",
          name: "Dual Local B",
          folder: "/Users/tester/dual-b",
          machine: null,
          persisted: true,
        },
      };
      d.gitCache = {
        "local::/Users/tester/mono-a": { isGit: true, repoIdentity: "github.com/acme/mono", branch: "main" },
        "local::/Users/tester/mono-b": { isGit: true, repoIdentity: "github.com/acme/mono", branch: "dev" },
        "gpu-box::/srv/mono": { isGit: true, repoIdentity: "github.com/acme/mono", branch: "gpu" },
        "local::/Users/tester/dual-a": { isGit: true, repoIdentity: "github.com/acme/dual", branch: "a" },
        "local::/Users/tester/dual-b": { isGit: true, repoIdentity: "github.com/acme/dual", branch: "b" },
      };
      d.cleanup = {
        lastRun: { finishedAt: 111, counts: { removed: 1, kept: 0, failed: 0 }, entries: [] },
        running: false,
      };
    });
    host.spaces = [];
    const unifiedU = core.getUnifiedProjects();
    const monoU = unifiedU.find((u) => u.repoIdentity === "github.com/acme/mono");
    const dualU = unifiedU.find((u) => u.repoIdentity === "github.com/acme/dual");
    assert.ok(monoU && dualU, "Unified projects created for both multi-host and multi-local repos");
    assert.equal(monoU.hostCount, 2, "monoU has 2 distinct hosts");
    assert.equal(monoU.bindingCount, 3, "monoU has 3 distinct checkouts/bindings");
    assert.equal(monoU.isMultiHost, true);
    assert.equal(monoU.isMultiBinding, true);
    assert.equal(monoU.name, "Unified Mono", "customName wins over plain project names");
    assert.equal(monoU.color, "#22AA66", "customColor wins over default color");
    assert.equal(monoU.faviconPath, "/Users/tester/mono-a/favicon.png", "local faviconPath wins over remote");
    assert.equal(dualU.hostCount, 1, "dualU has 1 host (same machine)");
    assert.equal(dualU.bindingCount, 2, "dualU has 2 local checkouts");
    assert.equal(dualU.isMultiHost, false, "2 local checkouts do not mark isMultiHost");
    assert.equal(dualU.isMultiBinding, true, "2 local checkouts mark isMultiBinding");

    // 2. getMachineHealth states + known flag
    assert.deepEqual(
      {
        online: core.getMachineHealth(null).online,
        known: core.getMachineHealth(null).known,
        state: core.getMachineHealth(null).state,
      },
      { online: true, known: true, state: "connected" }
    );
    assert.equal(core.getMachineHealth("ml-box").state, "needs_login");
    assert.equal(core.getMachineHealth("old-box").state, "mismatch");
    assert.equal(core.getMachineHealth("bare-box").state, "not_installed");
    assert.equal(
      core.getMachineHealth("offline-listed").known,
      true,
      "Listed machine without active peer is known offline"
    );
    assert.equal(core.getMachineHealth("offline-listed").online, false);
    assert.equal(core.getMachineHealth("phantom-host").known, false, "Unlisted host has known=false");
    assert.equal(core.getMachineHealth("phantom-host").online, false);

    // 3. cleanupByMachine isolated from local st.cleanup
    host.rpcHandler = async (method, params) => {
      if (method === "cleanup.run") {
        return {
          lastRun: { finishedAt: 222, counts: { removed: 3, kept: 1, failed: 0 }, entries: [] },
          machine: params?.machine,
        };
      }
      if (method === "pr.list") {
        return {
          prs: [
            {
              number: 42,
              title: "Shared PR",
              state: "OPEN",
              url: "https://github.com/acme/mono/pull/42",
              headRefName: "feat/x",
              updatedAt: new Date().toISOString(),
            },
          ],
        };
      }
      return { ok: true };
    };
    await core.runStorageCleanup({ force: true, machine: "gpu-box" });
    assert.equal(core.getState().cleanup?.lastRun?.finishedAt, 111, "Remote cleanup preserves local cleanup.lastRun");
    assert.equal(
      core.getState().cleanupByMachine?.["gpu-box"]?.lastRun?.finishedAt,
      222,
      "Remote cleanup stored in cleanupByMachine"
    );

    // 4. listUnifiedRepoPrs deduplicates same-repo bindings (1 RPC + repoIdentity populated)
    const prList = await core.listUnifiedRepoPrs([monoU]);
    assert.equal(prList.length, 1, "listUnifiedRepoPrs dedupes across multi-host bindings");
    assert.equal(prList[0].repoIdentity, "github.com/acme/mono");

    // 5. renameUnifiedProject + setUnifiedProjectColor fan out across member projects
    core.renameUnifiedProject(monoU.projectId, "Renamed Mono");
    core.setUnifiedProjectColor(monoU.projectId, "#3344FF");
    assert.equal(core.getState().projects["local::/Users/tester/mono-a"]?.name, "Renamed Mono");
    assert.equal(core.getState().projects["local::/Users/tester/mono-a"]?.customName, true);
    assert.equal(core.getState().projects["gpu-box::/srv/mono"]?.name, "Renamed Mono");
    assert.equal(core.getState().projects["gpu-box::/srv/mono"]?.customName, true);
    assert.equal(core.getState().projects["gpu-box::/srv/mono"]?.color, "#3344FF");
    assert.equal(core.getState().projects["gpu-box::/srv/mono"]?.customColor, true);

    // 6. cleanupRemovedMachineLocalPrefs + resetRememberedLocalPrefs
    core.updateSettings({
      lastAddProjectMachine: "gpu-box",
      lastScratchMachine: "gpu-box",
      lastBrowsePathByMachine: { "gpu-box": "/srv", local: "/Users/tester" },
      worktreeModeByBinding: { "gpu-box::/srv/mono": "worktree", "local::/Users/tester/mono-a": "local" },
      lastMachineByProject: {
        [monoU.projectId]: "gpu-box::/srv/mono",
        [dualU.projectId]: "local::/Users/tester/dual-a",
      },
    });
    core.cleanupRemovedMachineLocalPrefs("gpu-box");
    const afterRm = core.getSettings();
    assert.equal(afterRm.lastAddProjectMachine, null);
    assert.equal(afterRm.lastScratchMachine, null);
    assert.equal(afterRm.lastBrowsePathByMachine?.["gpu-box"], undefined);
    assert.equal(
      afterRm.lastBrowsePathByMachine?.local,
      "/Users/tester",
      "cleanupRemovedMachineLocalPrefs preserves other hosts"
    );
    assert.equal(afterRm.worktreeModeByBinding?.["gpu-box::/srv/mono"], undefined);
    assert.equal(afterRm.worktreeModeByBinding?.["local::/Users/tester/mono-a"], "local");
    assert.equal(afterRm.lastMachineByProject?.[monoU.projectId], undefined);
    assert.equal(afterRm.lastMachineByProject?.[dualU.projectId], "local::/Users/tester/dual-a");

    core.resetRememberedLocalPrefs();
    const afterReset = core.getSettings();
    assert.equal(Object.keys(afterReset.lastMachineByProject || {}).length, 0);
    assert.equal(Object.keys(afterReset.worktreeModeByBinding || {}).length, 0);
    assert.equal(afterReset.lastCustomSnooze, "45m");

    // 7. openProjectHome auto-hides panel, closeProjectHome restores panel, resolveBannerViewModel + syncSessionNotices
    host.spaces = [
      {
        id: "sp-local",
        name: "Local",
        folder: "/Users/tester/mono-a",
        machine: null,
        active: true,
        tabs: [{ id: "tb-1", active: true }],
      },
    ];
    host.focused = { space: "sp-local", tab: "tb-1", pane: "p-1" };
    core.setUi({ projectHomeKey: null, projectHomeBindingKey: null, projectHomePrevTabId: null });
    assert.equal(core.openProjectHome(monoU.projectId, { bindingKey: "gpu-box::/srv/mono" }), true);
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "panel"),
      "openProjectHome hides open right panel"
    );
    // Panel now hidden in mock layout
    host.layout.children.find((ch) => ch.id === "panel").hidden = true;
    // resolveBannerViewModel still reports another broken peer (ml-box needs_login) when Home is viewing gpu-box
    const otherPeerBanner = core.resolveBannerViewModel(core.getState(), {
      spaces: host.spaces,
      focused: host.focused,
    });
    assert.equal(otherPeerBanner.kind, "peer_problem");
    assert.equal(otherPeerBanner.problemPeer?.name, "ml-box");
    // When only gpu-box has needs_login and Home is actively viewing gpu-box, duplicate banner is suppressed
    host.shared.set("keep.daemonPeers", [
      { name: "gpu-box", core_id: "core-gpu", state: "needs_login", protocol_mismatch: false },
    ]);
    const suppressedHomeBanner = core.resolveBannerViewModel(core.getState(), {
      spaces: host.spaces,
      focused: host.focused,
    });
    assert.equal(
      suppressedHomeBanner.visible,
      false,
      "resolveBannerViewModel suppresses duplicate peer_problem when Home already displays active host notice"
    );
    assert.equal(core.closeProjectHome({ restorePrev: false }), true);
    assert.ok(
      host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "panel"),
      "closeProjectHome restores auto-hidden right panel"
    );

    console.log(
      "PASS Part U: UnifiedProject metrics, machine health/known, cleanupByMachine, listUnifiedRepoPrs, local-pref cleanup & Project Home panel lifecycle"
    );

    // Real herdr-app populates pane.title / agent.title / term.title with terminal address (e.g. "t2", "qa-peer/t1") when term.title is empty
    assert.equal(core.extractSessionTitleFromPane([{ pane: "p1", terminal: "t2", title: "t2" }]), "");
    assert.equal(core.extractSessionTitleFromPane([{ pane: "p1", terminal: "qa-peer/t1", title: "qa-peer/t1" }]), "");
    assert.equal(
      core.extractSessionTitleFromPane(
        [{ pane: "p1", terminal: "t4", title: "" }],
        new Map([["t4", { terminal: "t4", title: "t4" }]])
      ),
      ""
    );
    assert.equal(
      core.extractSessionTitleFromPane(
        [{ pane: "p1", terminal: "qa-peer/t1", title: "" }],
        null,
        {},
        new Map([["qa-peer/t1", { address: "qa-peer/t1", title: "t1" }]])
      ),
      ""
    );
    assert.equal(
      core.extractSessionTitleFromPane([{ pane: "p1", terminal: "t2", title: "Fix auth flow" }]),
      "Fix auth flow"
    );

    // 8. 2B helpers: normalizeRepoRemoteIdentity, resolveVerifiedFaviconPath (local exists + fallback), setProjectIcon & setUnifiedProjectIcon
    assert.equal(core.normalizeRepoRemoteIdentity("git@github.com:Acme/My-Repo.git"), "github.com/acme/my-repo");
    assert.equal(
      core.normalizeRepoRemoteIdentity("ssh://git@ssh.github.com:443/Acme/My-Repo.git"),
      "github.com/acme/my-repo"
    );
    assert.equal(core.normalizeRepoRemoteIdentity("https://github.com/Acme/My-Repo"), "github.com/acme/my-repo");

    core.clearFaviconCache();
    assert.equal(
      core.resolveVerifiedFaviconPath("keep-favicons/nonexistent.svg", null),
      null,
      "unverified local favicon returns null on initial pass (never renders blank image box)"
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      core.resolveVerifiedFaviconPath("keep-favicons/nonexistent.svg", null),
      null,
      "missing local favicon stays null after fs.exists check"
    );

    // Existing local favicon becomes ready after async fs.exists verification
    const tmpFavApp = fs.mkdtempSync(path.join(os.tmpdir(), "keep-fav-core-"));
    const prevFavHome = host.appHome;
    try {
      host.appHome = tmpFavApp;
      fs.mkdirSync(path.join(tmpFavApp, "keep-favicons"), { recursive: true });
      fs.writeFileSync(path.join(tmpFavApp, "keep-favicons", "1234.svg"), "<svg/>");
      core.clearFaviconCache();
      assert.equal(core.resolveVerifiedFaviconPath("keep-favicons/1234.svg", null), null);
      await waitUntil(
        () => core.resolveVerifiedFaviconPath("keep-favicons/1234.svg", null) === "keep-favicons/1234.svg",
        { timeoutMs: 2000, label: "verified local favicon resolves after async exists check" }
      );
      assert.equal(
        core.resolveVerifiedFaviconPath("keep-favicons/1234.svg", null),
        "keep-favicons/1234.svg",
        "Verified local favicon resolves after async exists check"
      );
    } finally {
      host.appHome = prevFavHome;
      core.clearFaviconCache();
      fs.rmSync(tmpFavApp, { recursive: true, force: true });
    }

    // setProjectIcon & setUnifiedProjectIcon persist icon on state and enqueue project.set_icon
    core.setUnifiedProjectIcon(monoU.projectId, "cpu");
    assert.equal(core.getState().projects["local::/Users/tester/mono-a"]?.icon, "cpu");
    assert.equal(core.getState().projects["gpu-box::/srv/mono"]?.icon, "cpu");
    assert.equal(core.findUnifiedProjectByKey(monoU.projectId)?.icon, "cpu");
    core.setUnifiedProjectIcon(monoU.projectId, null);
    assert.equal(core.getState().projects["local::/Users/tester/mono-a"]?.icon, null);
    // registerProject preserves existing icon when updating metadata
    core.setProjectIcon("local::/Users/tester/mono-a", "cpu");
    const reRegistered = core.registerProject({ folder: "/Users/tester/mono-a", name: "mono-a-renamed" });
    assert.equal(reRegistered?.icon, "cpu");
    core.setProjectIcon("local::/Users/tester/mono-a", null);
    // Unsupported custom icon slug falls back cleanly without crashing
    assert.ok(core.renderProjectIcon("mono-a", { icon: "unknown-slug" }));

    // 9. Fleet Sync & Proposal B Scope API (1A + 2A)
    assert.equal(core.FLEET_SYNCED_KEYS.length, 19, "FLEET_SYNCED_KEYS has exact 19 daemon keys");
    assert.ok(core.FLEET_SYNCED_KEYS.includes("sessionHandoff"), "sessionHandoff belongs to FLEET_SYNCED_KEYS");
    assert.equal(core.DEFAULT_SETTINGS.snoozeWakePolicy, "never", "default snoozeWakePolicy is never");
    assert.ok(
      core.FLEET_SYNCED_KEYS.includes("snoozeWakePolicy") && core.MACHINE_OVERRIDE_KEYS.includes("snoozeWakePolicy"),
      "snoozeWakePolicy belongs to FLEET_SYNCED_KEYS and MACHINE_OVERRIDE_KEYS"
    );
    assert.ok(
      core.FLEET_SYNCED_KEYS.includes("projectsBaseDir") &&
        core.FLEET_SYNCED_KEYS.includes("worktreeBaseDir") &&
        core.FLEET_SYNCED_KEYS.includes("scratchBaseDir"),
      "1A: path keys belong to FLEET_SYNCED_KEYS"
    );
    assert.ok(
      !core.FLEET_SYNCED_KEYS.includes("language") && !core.FLEET_SYNCED_KEYS.includes("uxCompactRows"),
      "2A: UI/local display preferences never belong to FLEET_SYNCED_KEYS"
    );
    assert.equal(
      core.hasMachineOverride(null, "unloadGraceSeconds"),
      false,
      "Legacy hasMachineOverride(null) stays false"
    );

    host.shared.set("keep.rpcOutbox", []);
    host.shared.delete("keep.fleetSettings");
    host.shared.delete("keep.localSettingsOverrides");

    core.updateFleetSettings({
      unloadGraceSeconds: 30,
      projectsBaseDir: "/fleet/repos",
      language: "ko",
      worktreeCleanup: { worktreeSettledAfterDays: 14 },
    });
    const fleetAfter = core.getFleetSettings();
    assert.equal(fleetAfter.unloadGraceSeconds, 30, "updateFleetSettings updates fleet value");
    assert.equal(fleetAfter.projectsBaseDir, "/fleet/repos", "1A: updateFleetSettings updates fleet path key");
    assert.equal(fleetAfter.worktreeCleanup.worktreeSettledAfterDays, 14, "worktreeCleanup merges cleanly on fleet");
    const lastFleetEntry = (host.shared.get("keep.rpcOutbox") || []).at(-1);
    assert.equal(lastFleetEntry?.params?.scope, "fleet", "updateFleetSettings emits scope: 'fleet'");
    assert.equal(Object.hasOwn(lastFleetEntry?.params?.patch || {}, "language"), false, "2A: ignores non-fleet keys");

    // Local effective settings inherit Fleet Common when no local machine override exists
    assert.equal(core.getSettings().unloadGraceSeconds, 30, "Local settings inherit fleet unloadGraceSeconds");
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "unloadGraceSeconds"), false);

    // Local machine override takes precedence cleanly and countScopeOverrides counts it + subkeys
    core.updateScopeSettings(core.LOCAL_SCOPE_ID, {
      unloadGraceSeconds: 90,
      worktreeCleanup: { worktreeOnMerge: true },
    });
    assert.equal(core.getScopeSettings(core.LOCAL_SCOPE_ID).unloadGraceSeconds, 90);
    assert.equal(core.getFleetSettings().unloadGraceSeconds, 30, "Local override does not mutate Fleet Common");
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "unloadGraceSeconds"), true);
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "worktreeCleanup.worktreeOnMerge"), true);
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "worktreeCleanup.worktreeOnDelete"), false);
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "worktreeCleanup.worktreeOnClose"), false);
    assert.equal(core.countScopeOverrides(core.LOCAL_SCOPE_ID), 2);
    assert.equal(
      core.getKeyScopeOverrides("unloadGraceSeconds").some((x) => x.scope === core.LOCAL_SCOPE_ID && x.value === 90),
      true
    );

    // Reverting local worktreeCleanup subkey back to fleet removes the worktreeCleanup override completely
    core.resetScopeSettings(core.LOCAL_SCOPE_ID, "worktreeCleanup.worktreeOnMerge");
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "worktreeCleanup.worktreeOnMerge"), false);
    assert.equal(core.countScopeOverrides(core.LOCAL_SCOPE_ID), 1);

    // Reverting local scalar override falls back to Fleet Common (30), NOT factory default (10)
    core.resetScopeSettings(core.LOCAL_SCOPE_ID, "unloadGraceSeconds");
    assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "unloadGraceSeconds"), false);
    assert.equal(core.getScopeSettings(core.LOCAL_SCOPE_ID).unloadGraceSeconds, 30);

    core.resetFleetSettingKey("unloadGraceSeconds");
    assert.equal(core.getFleetSettings().unloadGraceSeconds, core.DEFAULT_SETTINGS.unloadGraceSeconds);

    // A sparse local worktreeCleanup override keeps its field while other fields follow a Fleet edit
    const savedLayers = ["keep.rpcOutbox", "keep.fleetSettings", "keep.localSettingsOverrides"].map((k) => [
      k,
      host.shared.get(k),
    ]);
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", { worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP } });
    host.shared.set("keep.localSettingsOverrides", { worktreeCleanup: { worktreeOnMerge: false } });
    core.updateFleetSettings({ worktreeCleanup: { worktreeSettledAfterDays: 21 } });
    const sparseLocalWc = core.getSettings().worktreeCleanup;
    assert.equal(
      sparseLocalWc.worktreeSettledAfterDays,
      21,
      "Fleet edit reaches fields the local override does not set"
    );
    assert.equal(sparseLocalWc.worktreeOnMerge, false, "local override field still wins");
    for (const [k, v] of savedLayers) {
      if (v === undefined) host.shared.delete(k);
      else host.shared.set(k, v);
    }

    // 10. Review regressions: remote fleet isolation, empty snapshot reset, v2 peerEff clearing & full optimistic fleet reset
    core.updateFleetSettings({
      unloadGraceSeconds: 42,
      prPollSeconds: 180,
      workingHysteresisMs: 2500,
      snoozePresets: [10],
    });
    assert.equal(core.getSettings().prPollSeconds, 180);
    core.resetFleetSettingKey(null);
    const optAfterAllReset = core.getSettings();
    assert.equal(optAfterAllReset.prPollSeconds, core.DEFAULT_SETTINGS.prPollSeconds);
    assert.equal(optAfterAllReset.workingHysteresisMs, core.DEFAULT_SETTINGS.workingHysteresisMs);
    assert.deepEqual(optAfterAllReset.snoozePresets, core.DEFAULT_SETTINGS.snoozePresets);

    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", { unloadGraceSeconds: 55 });
    host.shared.set("keep.remoteMachineEffective", {
      "gpu-box": { unloadGraceSeconds: 55 },
      "legacy-v1": { unloadGraceSeconds: 88 },
    });
    // Remote peer snapshot/event must never overwrite local hub keep.fleetSettings,
    // and legacy v1 peer snapshots (even if hub reserializes empty fleet_settings) keep v1 values.
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = true;
    host.rpcHandler = async (method) => {
      if (method === "state.snapshot") {
        return {
          local_core_id: "core-local",
          machines: {
            "core-local": {
              core_id: "core-local",
              machine: null,
              head_seq: 10,
              settings: { unloadGraceSeconds: 10 },
              settings_overrides: {},
              fleet_settings: {},
              projects: {},
              sessions: {},
              git_cache: {},
              pr_cache: {},
              machines: [],
              cleanup: {},
            },
            "core-gpu": {
              core_id: "core-gpu",
              machine: "gpu-box",
              head_seq: 9,
              settings: { unloadGraceSeconds: 99 },
              settings_overrides: {},
              fleet_settings: { unloadGraceSeconds: 99 },
              projects: {},
              sessions: {},
              git_cache: {},
              pr_cache: {},
              machines: [],
              cleanup: {},
            },
            "core-legacy": {
              core_id: "core-legacy",
              machine: "legacy-v1",
              head_seq: 7,
              settings: { unloadGraceSeconds: 88, projectsBaseDir: "/legacy/repos" },
              settings_overrides: { unloadGraceSeconds: 88, projectsBaseDir: "/legacy/repos" },
              fleet_settings: {},
              projects: {},
              sessions: {},
              git_cache: {},
              pr_cache: {},
              machines: [],
              cleanup: {},
            },
          },
          peers: [
            { name: "gpu-box", core_id: "core-gpu", state: "connected", protocol_version: 2 },
            { name: "legacy-v1", core_id: "core-legacy", state: "connected", protocol_version: 1 },
          ],
        };
      }
      return { ok: true };
    };
    core.startDaemonSync();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(
      Object.keys(host.shared.get("keep.fleetSettings") || {}).length,
      0,
      "empty local fleet_settings clears stale cache and ignores lagging remote fleet_settings"
    );
    const gpuAfterSnap = core.getMachineSettings("gpu-box");
    assert.equal(
      gpuAfterSnap.unloadGraceSeconds,
      core.DEFAULT_SETTINGS.unloadGraceSeconds,
      "v2 peer clears stale peerEff when Fleet Common resets"
    );
    assert.equal(
      gpuAfterSnap.prPollSeconds,
      core.DEFAULT_SETTINGS.prPollSeconds,
      "v2 peer retains default prPollSeconds when absent from Fleet Common"
    );
    assert.equal(
      gpuAfterSnap.workingHysteresisMs,
      core.DEFAULT_SETTINGS.workingHysteresisMs,
      "v2 peer retains default workingHysteresisMs when absent from Fleet Common"
    );
    const legacyV1Snap = core.getMachineSettings("legacy-v1");
    assert.equal(
      legacyV1Snap.unloadGraceSeconds,
      88,
      "legacy v1 peer retains its configured settings even when snapshot includes empty fleet_settings"
    );
    assert.equal(legacyV1Snap.projectsBaseDir, "/legacy/repos", "legacy v1 peer retains configured paths");

    // Reconnecting a peer from v2 down to v1 updates remoteV2Peers via peer.status and preserves v1 values on targeted snapshot
    host._activeWsPush?.({
      type: "event",
      event: "peer.status",
      data: { name: "gpu-box", core_id: "core-gpu", state: "connected", protocol_version: 1 },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(host.shared.get("keep.remoteV2Peers")?.["gpu-box"], false, "peer.status clears stale v2 flag");
    host._activeWsPush?.({
      type: "event",
      event: "state.snapshot",
      core_id: "core-gpu",
      data: {
        snapshot: {
          core_id: "core-gpu",
          machine: "gpu-box",
          head_seq: 15,
          settings: { unloadGraceSeconds: 77, projectsBaseDir: "/gpu/v1-repos" },
          settings_overrides: {},
          projects: {},
          sessions: {},
          git_cache: {},
          pr_cache: {},
        },
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    const gpuDowngraded = core.getMachineSettings("gpu-box");
    assert.equal(
      gpuDowngraded.unloadGraceSeconds,
      77,
      "targeted snapshot after v2->v1 peer.status keeps downgraded v1 settings"
    );
    assert.equal(gpuDowngraded.projectsBaseDir, "/gpu/v1-repos");
    core.stopDaemonSync({ disconnect: true });

    host.shared.set("keep.rpcOutbox", []);
    host.shared.delete("keep.fleetSettings");
    host.shared.delete("keep.localSettingsOverrides");
    host.shared.delete("keep.remoteV2Peers");
    host.shared.delete("keep.remoteMachineEffective");

    // Verify getKeyScopeOverridesMap, resolveScratchBaseDir, and resolveProjectsBaseDir honor fleet & peer layers
    host.shared.set("keep.fleetSettings", {
      scratchBaseDir: "~/fleet-scratch",
      worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, mode: "custom", worktreeSettledAfterDays: 14 },
    });
    host.shared.set("keep.localSettingsOverrides", { scratchBaseDir: "~/local-only-scratch" });
    core.updateSettings({ scratchBaseDir: "~/local-only-scratch" });
    host.shared.set("keep.remoteV2Peers", { "gpu-box": true, "v1-peer-test": false });
    host.shared.set("keep.remoteMachineEffective", {
      "v1-peer-test": {
        projectsBaseDir: "~/v1-repos",
        scratchBaseDir: "~/v1-scratch",
      },
      "gpu-box": {
        worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, mode: "custom", worktreeSettledAfterDays: 7 },
      },
    });
    const prevRawRemote = host.shared.get("keep.settings") || {};
    host.shared.set("keep.settings", {
      ...prevRawRemote,
      machineSettings: {
        ...(prevRawRemote.machineSettings || {}),
        "gpu-box": {
          worktreeCleanup: { worktreeOnMerge: true },
        },
      },
    });
    assert.equal(
      core.resolveScratchBaseDir("gpu-box", "/home/gpu"),
      "/home/gpu/fleet-scratch",
      "resolveScratchBaseDir applies fleetSettings over local override on remote v2 peer"
    );
    const ovMap = core.getKeyScopeOverridesMap(["worktreeCleanup", "worktreeCleanup.worktreeOnMerge"]);
    assert.equal(
      ovMap["worktreeCleanup.worktreeOnMerge"]?.find((e) => e.scope === "gpu-box")?.value,
      true,
      "getKeyScopeOverridesMap includes explicit remote worktreeOnMerge override"
    );
    assert.equal(
      ovMap.worktreeCleanup?.find((e) => e.scope === "gpu-box")?.value?.worktreeOnMerge,
      true,
      "getKeyScopeOverridesMap returns remote worktreeCleanup override"
    );
    // Without an explicit fleet path override, remoteMachineEffective is honored for legacy peers
    host.shared.set("keep.fleetSettings", {});
    assert.equal(
      core.resolveScratchBaseDir("v1-peer-test", "/home/v1"),
      "/home/v1/v1-scratch",
      "resolveScratchBaseDir reads remoteMachineEffective for legacy v1 peer"
    );
    assert.equal(
      await core.resolveProjectsBaseDir("v1-peer-test", "/home/v1"),
      "/home/v1/v1-repos",
      "resolveProjectsBaseDir reads remoteMachineEffective projectsBaseDir"
    );
    host.shared.set("keep.settings", prevRawRemote);

    host.shared.set("keep.rpcOutbox", []);
    host.shared.delete("keep.fleetSettings");
    host.shared.delete("keep.localSettingsOverrides");
    host.shared.delete("keep.remoteV2Peers");
    host.shared.delete("keep.remoteMachineEffective");

    // Original Lucide 24x24 icon parity & snooze preset ID verification
    assert.ok(core.DEFAULT_SNOOZE_PRESETS.every((p) => typeof p.id === "string" && p.id.length > 0));
    const triSvg = fs.readFileSync(path.join(REPO_ROOT, "src/icons/alert-triangle.svg"), "utf8");
    const circSvg = fs.readFileSync(path.join(REPO_ROOT, "src/icons/alert-circle.svg"), "utf8");
    const spinSvg = fs.readFileSync(path.join(REPO_ROOT, "src/icons/spinner.svg"), "utf8");
    assert.ok(
      triSvg.includes('viewBox="0 0 24 24"') && !triSvg.includes('viewBox="0 0 32 32"'),
      "alert-triangle restored to original Lucide 24x24"
    );
    assert.ok(
      circSvg.includes('viewBox="0 0 24 24"') && !circSvg.includes('viewBox="0 0 32 32"'),
      "alert-circle restored to original Lucide 24x24"
    );
    assert.ok(
      spinSvg.includes('viewBox="0 0 24 24"') && !spinSvg.includes('viewBox="0 0 32 32"'),
      "spinner restored to original Lucide 24x24"
    );

    // Part V: Frame snapshot FFI deduplication, read-after-write invalidation, plate color memoization & O(P+S) getAllProjects
    {
      const savedSpacesV = host.spaces;
      const savedStateV = core.getState();
      const origSharedGet = host.shared.get.bind(host.shared);
      const origWinDesc = Object.getOwnPropertyDescriptor(host, "window");
      const origSetDesc = Object.getOwnPropertyDescriptor(host, "settings");
      const origSpacesDesc = Object.getOwnPropertyDescriptor(host, "spaces");
      const origHomeDesc = Object.getOwnPropertyDescriptor(host, "home");

      const wtRepo = "/Users/tester/dev/core-repo";
      const wtDir = "/Users/tester/dev/core-repo-wt";
      const wtAlias = "/Users/tester/dev/core-repo-alias";
      const persistedOnlyA = "/Users/tester/dev/persisted-only";
      const persistedOnlySub = "/Users/tester/dev/persisted-only-sub";
      const managedWtDir = `${host.home}/.keep-worktrees/solo-repo/wt-1`;
      const soloRepo = "/Users/tester/dev/solo-repo";
      host.spaces = [
        { id: "sp-core-wt", name: "core-repo-wt", folder: wtDir, machine: null, tabs: [] },
        { id: "sp-solo", name: "solo-repo", folder: soloRepo, machine: null, tabs: [] },
        { id: "sp-managed-wt", name: "wt-1", folder: managedWtDir, machine: null, tabs: [] },
      ];
      core.mutateState((d) => {
        d.gitCache = {
          ...(d.gitCache || {}),
          [`local::${wtDir}`]: {
            isGit: true,
            isWorktree: true,
            root: wtDir,
            commonDir: `${wtRepo}/.git`,
            canonicalCwd: wtAlias,
            repoIdentity: "github.com/acme/core-repo",
          },
          [`local::${wtRepo}`]: {
            isGit: true,
            isWorktree: false,
            root: wtRepo,
            commonDir: `${wtRepo}/.git`,
            repoIdentity: "github.com/acme/core-repo",
          },
          [`local::${persistedOnlySub}`]: {
            isGit: true,
            isWorktree: true,
            root: persistedOnlySub,
            commonDir: `${persistedOnlyA}/.git`,
          },
          [`local::${persistedOnlyA}`]: {
            isGit: true,
            isWorktree: false,
            root: persistedOnlyA,
            commonDir: `${persistedOnlyA}/.git`,
          },
          [`local::${soloRepo}`]: { isGit: true, isWorktree: false, root: soloRepo },
        };
        d.projects = {
          ...(d.projects || {}),
          [`local::${wtRepo}`]: {
            key: `local::${wtRepo}`,
            machine: null,
            name: "Core Custom",
            folder: wtRepo,
            customName: true,
          },
          [`local::${persistedOnlyA}`]: {
            key: `local::${persistedOnlyA}`,
            machine: null,
            name: "Persisted Main",
            folder: persistedOnlyA,
            customName: true,
            color: "#3b82f6",
          },
          [`local::${persistedOnlySub}`]: {
            key: `local::${persistedOnlySub}`,
            machine: null,
            name: "Sub",
            folder: persistedOnlySub,
          },
        };
      });

      // O(P+S) getAllProjects & getUnifiedProjects correctness
      const projsV = core.getAllProjects();
      const coreProj = projsV.find((p) => p.spaceIds?.includes("sp-core-wt"));
      assert.equal(coreProj?.name, "Core Custom", "getAllProjects matches persisted repo via commonDir index");
      const persistedHit = projsV.find((p) => p.folder === persistedOnlyA);
      assert.equal(
        projsV.some((p) => p.folder === persistedOnlySub),
        false,
        "getAllProjects excludes worktree persisted entry already merged into persistedOnlyA"
      );
      assert.ok(persistedHit?.persisted, "persisted-to-persisted commonDir match retains primary entry");
      const soloProj = projsV.find((p) => p.spaceIds?.includes("sp-solo") && p.spaceIds?.includes("sp-managed-wt"));
      assert.ok(soloProj, "getAllProjects merges isManagedWorktree space into unique parent repo");
      const unifiedSolo = core.getUnifiedProjects().find((u) => u.spaceIds.includes("sp-solo"));
      assert.ok(
        unifiedSolo?.memberKeys.includes("wt:local:solo-repo"),
        "getUnifiedProjects preserves collapsed worktree aliasKeys across cached getAllProjects"
      );

      // Frame snapshot FFI deduplication + read-after-write + nested/exception cleanup
      const counts = { shared: 0, window: 0, settings: 0, spaces: 0, home: 0 };
      const wrapGetter = (prop, origDesc) => {
        const val = origDesc && "value" in origDesc ? origDesc.value : host[prop];
        Object.defineProperty(host, prop, {
          configurable: true,
          enumerable: true,
          get() {
            counts[prop]++;
            return val;
          },
        });
      };
      host.shared.get = (k) => {
        counts.shared++;
        return origSharedGet(k);
      };
      wrapGetter("window", origWinDesc);
      wrapGetter("settings", origSetDesc);
      wrapGetter("spaces", origSpacesDesc);
      wrapGetter("home", origHomeDesc);
      try {
        core.withFrameSnapshot(() => {
          for (let i = 0; i < 10; i++) {
            core.getSettings();
            core.getState();
            core.getAllProjects();
            core.getUnifiedProjects();
            core.findUnifiedProjectByKey(`local::${wtRepo}`);
            core.getLocalHostLabel();
            core.isTabPendingDeletion("tab-v-none");
            core.C();
            core.getActiveLocale();
          }
          assert.ok(counts.shared <= 14, `Part V: 10x core queries read shared() <= 14 times (got ${counts.shared})`);
          assert.equal(counts.window, 1, "Part V: host.window() read once per frame");
          assert.equal(counts.settings, 1, "Part V: host.settings() read once per frame");
          assert.equal(counts.spaces, 1, "Part V: host.spaces() read once per frame");
          assert.equal(counts.home, 1, "Part V: host.home() read once per frame");

          // Nested re-entrant withFrameSnapshot keeps outer cache until outer exits, and setShared invalidates immediately
          let thrown = false;
          try {
            core.withFrameSnapshot(() => {
              core.mutateUi((u) => {
                u.settledVisibleCount = 27;
              });
              assert.equal(core.getUi().settledVisibleCount, 27, "Part V: read-after-write sees mutateUi inside frame");
              assert.equal(
                core.getState().ui.settledVisibleCount,
                27,
                "Part V: getState() reflects mutateUi inside frame"
              );
              throw new Error("nested boom");
            });
          } catch (e) {
            thrown = e?.message === "nested boom";
          }
          assert.ok(thrown, "Part V: rethrows exception from nested frame");
          // Outer snapshot still intact until outer returns:
          const beforeOutShared = counts.shared;
          core.getSettings();
          assert.equal(counts.shared, beforeOutShared, "Part V: outer snapshot survives inner unwind");
        });

        // After outer exit, next read hits host again (no leaked snapshot)
        const afterExitShared = counts.shared;
        core.getSettings();
        assert.ok(counts.shared > afterExitShared, "Part V: frame snapshot cleared cleanly on exit");

        // Scoped withFrameSnapshot always starts a fresh FrameSnapshot (cannot be poisoned by orphaned _frameSnap)
        const testScope = { modName: "test-poison-guard", closed: false };
        let sawFreshSnap = false;
        let sawFreshHostRead = false;
        core.withFrameSnapshot(() => {
          const orphanSnap = core.getActiveFrameSnapshot();
          core.getSettings();
          const beforeScopedShared = counts.shared;
          core.withFrameSnapshot(() => {
            const scopedSnap = core.getActiveFrameSnapshot();
            sawFreshSnap = scopedSnap !== null && scopedSnap !== orphanSnap;
            core.getSettings();
            sawFreshHostRead = counts.shared > beforeScopedShared;
          }, testScope);
        });
        assert.ok(
          sawFreshSnap,
          "Part V: scoped withFrameSnapshot creates a fresh FrameSnapshot instead of reusing orphaned _frameSnap"
        );
        assert.ok(
          sawFreshHostRead,
          "Part V: scoped withFrameSnapshot re-reads host instead of serving stale poisoned snapshot"
        );
        assert.equal(core.getActiveFrameSnapshot(), null, "Part V: _frameSnap is null after scoped frame exit");
      } finally {
        host.shared.get = origSharedGet;
        if (origWinDesc) Object.defineProperty(host, "window", origWinDesc);
        if (origSetDesc) Object.defineProperty(host, "settings", origSetDesc);
        if (origSpacesDesc) Object.defineProperty(host, "spaces", origSpacesDesc);
        if (origHomeDesc) Object.defineProperty(host, "home", origHomeDesc);
      }

      // deriveProjectPlateColors memoization equivalence
      const pDarkA = core.deriveProjectPlateColors(null, 42, true);
      const pDarkB = core.deriveProjectPlateColors(null, 42 + 16, true);
      const pHex1 = core.deriveProjectPlateColors("#4C8BF5", 1, false);
      const pHex2 = core.deriveProjectPlateColors("  #4c8bf5 ", 99, false);
      assert.deepEqual(pDarkA, pDarkB, "Part V: deriveProjectPlateColors memoizes identically across curated index");
      assert.deepEqual(pHex1, pHex2, "Part V: deriveProjectPlateColors memoizes normalized custom hex");
      assert.ok(pDarkA.plateBg && pDarkA.ink, "Part V: plate colors populated");

      // Review regression: resolveSessionView statusSince preserves hostStatusSince when primaryAttention comes from child/wake
      const tabStatusSince = { id: "tb-since", space: "sp-since", active: true };
      const termStatusSince = { address: "t-since", status: { state: "blocked", kind: "plan" }, state: "live" };
      const agentStatusSince = { address: "t-since", status: "blocked", kind: "plan", since: 4200 };
      const paneStatusSince = { id: "p-since", tab: "tb-since", terminal: "t-since" };
      const sessChildAttn = mkSessionView({
        id: "tb-since",
        spaceId: "sp-since",
        ownActivity: "plan_ready",
        effectiveActivity: "pending_approval",
        primaryAttention: { kind: "pending_approval", source: "child", urgencyRank: 6, sinceMs: 9999 },
      });
      const resolvedSince = core.resolveSessionView(
        tabStatusSince,
        { id: "sp-since", folder: "/tmp/since", name: "since" },
        sessChildAttn,
        core.getSettings(),
        core.getState(),
        [paneStatusSince],
        new Map([["t-since", termStatusSince]]),
        new Map([["t-since", agentStatusSince]])
      );
      assert.equal(
        core.threadStateSince(resolvedSince),
        4200,
        "parent badge statusSince must not use child primaryAttention.sinceMs"
      );

      // Part W: Live WS seq <= prevSeq ignored and seq > prevSeq + 1 triggers full resync in both immediate & coalesced paths
      {
        const origWsW = host.wsMockActive;
        const origRpcW = host.rpcHandler;
        let snapCallsW = 0;
        let serverHeadW = 10;
        let serverTitleW = "Initial Title";
        host.wsMockActive = true;
        host.rpcHandler = async (method) => {
          if (method === "state.snapshot") {
            snapCallsW++;
            return {
              local_core_id: "c-gap",
              peers: [],
              machines: {
                "c-gap": {
                  core_id: "c-gap",
                  head_seq: serverHeadW,
                  projects: {},
                  sessions: {
                    "tb-gap": mkSessionView({
                      id: "tb-gap",
                      spaceId: "sp-since",
                      title: serverTitleW,
                      revision: serverHeadW,
                    }),
                  },
                  settings: {},
                },
              },
            };
          }
          return {};
        };
        const syncCxW = {
          timer: {
            after: (ms, fn) => {
              const id = setTimeout(fn, ms);
              return { cancel: () => clearTimeout(id) };
            },
          },
          spawn: () => ({ cancel: () => {} }),
          notify: () => {},
        };
        core.startDaemonSync(syncCxW);
        await waitUntil(() => snapCallsW >= 1 && core.getState().sessions?.["tb-gap"]?.title === "Initial Title", {
          label: "Part W initial snapshot loaded",
        });
        assert.equal(snapCallsW, 1, "Part W: initial snapshot loaded");
        assert.equal(core.getState().sessions?.["tb-gap"]?.title, "Initial Title");

        // Wait past initial burst window so next push takes the immediate path
        await new Promise((r) => setTimeout(r, 70));

        // 1. Stale seq <= prevSeq must be skipped cleanly without resync
        host.pushWsEvent({
          type: "event",
          event: "session.upserted",
          core_id: "c-gap",
          seq: 10,
          data: {
            machine: null,
            session: mkSessionView({ id: "tb-gap", spaceId: "sp-since", title: "Stale 10", revision: 99 }),
          },
        });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(snapCallsW, 1, "Part W: stale seq does not trigger resync");
        assert.equal(core.getState().sessions?.["tb-gap"]?.title, "Initial Title", "Part W: stale seq ignored");

        // 2. Immediate path gap (prevSeq=10 -> seq=12) triggers forceFull state.snapshot
        serverHeadW = 12;
        serverTitleW = "Resynced At 12";
        host.pushWsEvent({
          type: "event",
          event: "session.upserted",
          core_id: "c-gap",
          seq: 12,
          data: {
            machine: null,
            session: mkSessionView({ id: "tb-gap", spaceId: "sp-since", title: "Skipped 11", revision: 12 }),
          },
        });
        await waitUntil(() => snapCallsW >= 2 && core.getState().sessions?.["tb-gap"]?.title === "Resynced At 12", {
          label: "Part W immediate live seq gap resynced",
        });
        assert.equal(snapCallsW, 2, "Part W: immediate live seq gap triggers full resync");
        assert.equal(core.getState().sessions?.["tb-gap"]?.title, "Resynced At 12");

        // 3. Coalesced path gap (prevSeq=12 -> seq=13 opens window -> seq=15 inside window triggers resync on flush)
        await new Promise((r) => setTimeout(r, 70));
        serverHeadW = 15;
        serverTitleW = "Resynced At 15";
        host.pushWsEvent({
          type: "event",
          event: "session.upserted",
          core_id: "c-gap",
          seq: 13,
          data: {
            machine: null,
            session: mkSessionView({ id: "tb-gap", spaceId: "sp-since", title: "Seq 13", revision: 13 }),
          },
        });
        host.pushWsEvent({
          type: "event",
          event: "session.upserted",
          core_id: "c-gap",
          seq: 15,
          data: {
            machine: null,
            session: mkSessionView({ id: "tb-gap", spaceId: "sp-since", title: "Coalesced Gap 15", revision: 15 }),
          },
        });
        await waitUntil(() => snapCallsW >= 3 && core.getState().sessions?.["tb-gap"]?.title === "Resynced At 15", {
          label: "Part W coalesced live seq gap resynced",
        });
        assert.equal(snapCallsW, 3, "Part W: coalesced live seq gap triggers full resync");
        assert.equal(core.getState().sessions?.["tb-gap"]?.title, "Resynced At 15");

        core.stopDaemonSync({ disconnect: true });
        host.wsMockActive = origWsW;
        host.rpcHandler = origRpcW;
      }

      host.spaces = savedSpacesV;
      core.mutateState((d) => {
        Object.assign(d, savedStateV);
      });
      console.log(
        "PASS Part V-W: withFrameSnapshot deduplication/invalidation, deriveProjectPlateColors memo, O(P+S) getAllProjects & live seq gap resync"
      );
    }

    // Part X: Cross-machine Session Handoff SDK contracts
    {
      assert.equal(core.DEFAULT_SESSION_HANDOFF.mode, "auto");
      assert.equal(core.DEFAULT_SESSION_HANDOFF.sourceDisposition, "settle_unload");
      assert.equal(core.DEFAULT_SESSION_HANDOFF.codeScope, "working_tree");
      assert.equal(core.DEFAULT_SESSION_HANDOFF.crossAgentFallback, true);
      assert.equal(core.DEFAULT_SESSION_HANDOFF.gitignoredPolicy, "prompt");

      const savedSpacesX = host.spaces;
      const savedFocusedX = host.focused;
      const savedPanesX = host.panes;
      const savedStateX = JSON.parse(JSON.stringify(core.getState()));

      host.spaces = [
        { id: "sp-ho", folder: "/tmp/ho", name: "ho", machine: "gpu-box", tabs: [{ id: "tb-ho", name: "Handoff" }] },
      ];
      host.focused = { tab: "tb-ho", space: "sp-ho", pane: "p-ho" };
      host.panes = [{ pane: "p-ho", tab: "tb-ho", terminal: "term-ho" }];
      core.mutateState((d) => {
        d.activeHandoffs = {
          "ho-1": {
            id: "ho-1",
            srcTabId: "tb-ho",
            srcSpaceId: "sp-ho",
            srcMachine: "local",
            targetMachine: "gpu-box",
            agent: "claude",
            targetAgent: "codex",
            title: "Handoff",
            mode: "auto",
            method: "handoff_md",
            status: "running",
            stageIdx: 1,
            stagePct: 45,
            usedFallback: true,
            commitLocked: false,
            bytesSent: 1024,
            bytesTotal: 2048,
            startedAtMs: Date.now() - 1000,
            updatedAtMs: Date.now(),
            logs: [],
          },
        };
        d.sessions["tb-ho"] = mkSessionView({
          id: "tb-ho",
          spaceId: "sp-ho",
          machine: "gpu-box",
          title: "Handoff",
          shelf: "active",
          residency: "live",
          handoffBanner: {
            tone: "info",
            method: "handoff_md",
            fromMachine: "macbook",
            toMachine: "gpu-box",
            fallbackReason: "cross_agent",
            dismissed: false,
          },
        });
      });

      assert.equal(core.getActiveHandoffForTab("tb-ho")?.id, "ho-1", "Part X: finds active handoff by srcTabId");
      assert.equal(core.getHandoffTransfer("ho-1")?.targetMachine, "gpu-box", "Part X: lookup transfer by id");

      // Normal terminal pane + Option A info handoffBanner -> kind === "handoff_info"
      const mInfo = core.resolveBannerViewModel();
      assert.equal(mInfo.kind, "handoff_info", "Part X: resolveBannerViewModel exposes Option A handoff_info banner");

      // Frozen Viewport active -> single dormant action bar suppresses handoff banner over dormant pane
      host.panes = [{ pane: "p-ho", tab: "tb-ho", mod: "keep-dormant" }];
      const mFrozen = core.resolveBannerViewModel();
      assert.equal(mFrozen.visible, false, "Part X: active handoff over dormant pane suppresses banner");

      // Native handoff -> handoff_done banner
      host.panes = [{ pane: "p-ho", tab: "tb-ho", terminal: "term-ho" }];
      core.mutateState((d) => {
        d.sessions["tb-ho"] = mkSessionView({
          ...d.sessions["tb-ho"],
          handoffBanner: {
            tone: "done",
            method: "native",
            fromMachine: "macbook",
            toMachine: "gpu-box",
            dismissed: false,
          },
        });
      });
      const mDone = core.resolveBannerViewModel();
      assert.equal(mDone.kind, "handoff_done", "Part X: native handoff resolves to handoff_done");

      host.spaces = savedSpacesX;
      host.focused = savedFocusedX;
      host.panes = savedPanesX;
      core.mutateState((d) => {
        Object.assign(d, savedStateX);
      });
      console.log("PASS Part X: Cross-machine Session Handoff SDK & banner resolution contracts");
    }

    // -------------------------------------------------------------------------
    // Part Y: Attention SSOT presentation helpers & resume focus restoration
    // -------------------------------------------------------------------------
    {
      const baseAttn = {
        settled: false,
        snoozedActive: false,
        archived: false,
        isWorkingNow: false,
        unread: false,
        primaryAttention: null,
      };
      assert.equal(core.isSessionInAttentionGroup(baseAttn), false, "read completed/idle stays out of Attention");
      assert.equal(core.resolveSessionAttentionTone(baseAttn), null, "read completed/idle has no attention highlight");
      assert.equal(core.canShowUnreadSettlePill(baseAttn, false), false);
      assert.equal(core.canShowUnreadSettlePill(baseAttn, true), false, "read session never gets unread Settle pill");

      const unreadOnly = { ...baseAttn, unread: true };
      assert.equal(core.isSessionInAttentionGroup(unreadOnly), true);
      assert.equal(core.resolveSessionAttentionTone(unreadOnly), "done");
      assert.equal(core.resolveSessionAttentionTone(unreadOnly, { includeUnread: false }), null);
      assert.equal(core.canShowUnreadSettlePill(unreadOnly, true), true);

      const failedAttn = {
        ...baseAttn,
        primaryAttention: { kind: "failed", source: "self", urgencyRank: 4, elevatesInActive: true },
      };
      assert.equal(core.isSessionInAttentionGroup(failedAttn), true, "failed elevates into Attention");
      assert.equal(core.resolveSessionAttentionTone(failedAttn), "error");
      assert.equal(core.canShowUnreadSettlePill(failedAttn, true), false);

      const planAttn = {
        ...baseAttn,
        primaryAttention: { kind: "plan_ready", source: "self", urgencyRank: 2, elevatesInActive: true },
      };
      assert.equal(core.isSessionInAttentionGroup(planAttn), true, "plan_ready elevates into Attention");
      assert.equal(core.resolveSessionAttentionTone(planAttn), "violet");

      const settledUnread = { ...unreadOnly, settled: true };
      assert.equal(core.isSessionInAttentionGroup(settledUnread), false);
      assert.equal(core.resolveSessionAttentionTone(settledUnread), null, "settled never gets highlight");
      assert.equal(core.canShowUnreadSettlePill(settledUnread, true), false);

      const snoozedBlocked = { ...failedAttn, snoozedActive: true };
      assert.equal(core.resolveSessionAttentionTone(snoozedBlocked), null, "snoozed never gets highlight");

      assert.equal(core.normalizeRawHostStatus("blocked", "plan"), "plan_ready");

      // Resume focus restoration: even when activeFocused.tab already matches retain.tabId after
      // keep-dormant -> live terminal swap, reconcileFocusRetain invokes pane.focus on livePane.
      const savedRunsY = [...host.runs];
      const savedFocusedY = host.focused;
      const savedSpacesY = host.spaces;
      const savedPanesY = host.panes;
      const savedTermsY = host.terminals;
      try {
        host.runs.length = 0;
        host.shared.set("keep.focusRetain", null);
        host.shared.set("keep.focusTrack", null);
        host.spaces = [{ id: "sp-y", name: "alpha", folder: "/tmp/alpha", tabs: [{ id: "tb-y", active: true }] }];
        host.panes = [{ pane: "p-dorm-y", tab: "tb-y", mod: "keep-dormant" }];
        host.terminals = [];
        host.focused = { space: "sp-y", tab: "tb-y", pane: "p-dorm-y" };
        core.reconcileFocusRetain(core.getState(), host.focused, host.spaces, host.panes, host.terminals);

        core.armFocusRetain("tb-y", "resume");
        host.panes = [{ pane: "p-live-y", tab: "tb-y", terminal: "term-y" }];
        host.terminals = [{ address: "term-y", state: "live", status: "idle", turn: 1 }];
        // Simulated swap where tab & even pane id stay on tb-y, while GPUI dropped handle focus
        host.focused = { space: "sp-y", tab: "tb-y", pane: "p-dorm-y" };
        core.reconcileFocusRetain(core.getState(), host.focused, host.spaces, host.panes, host.terminals);
        assert.ok(
          host.runs.some((r) => r.cmd === "pane.focus" && r.args?.pane === "p-live-y"),
          "reconcileFocusRetain focuses resumed live terminal pane even when tab matches"
        );
        assert.equal(host.shared.get("keep.focusRetain"), null, "focusRetain clears after resume pane.focus");
      } finally {
        host.shared.set("keep.focusRetain", null);
        host.shared.set("keep.focusTrack", null);
        host.spaces = savedSpacesY;
        host.panes = savedPanesY;
        host.terminals = savedTermsY;
        host.focused = savedFocusedY;
        host.runs.length = 0;
        host.runs.push(...savedRunsY);
      }
      console.log("PASS Part Y: Attention SSOT helpers & resume terminal pane.focus restoration");
    }

    // --- Machine Agent Catalog, Auto-Pin (< 5), Pin Toggle & Custom Agent Union ---
    {
      const savedPins = core.getSettings().pinnedAgentsByMachine;
      const savedSeen = core.getSettings().seenInstalledAgentsByMachine;
      try {
        core.updateSettings({ pinnedAgentsByMachine: {}, seenInstalledAgentsByMachine: {} });

        // 1. Offline / read-only resolve ({ reconcile: false }) leaves persisted pins untouched
        core.updateSettings({
          pinnedAgentsByMachine: { "gpu-ro": ["claude"] },
          seenInstalledAgentsByMachine: { "gpu-ro": ["claude"] },
        });
        const norm = (v) => JSON.parse(JSON.stringify(v));
        const roList = core.resolveMachineAgentCatalog("gpu-ro", [], [], { reconcile: false });
        assert.equal(roList.length, 20, "Catalog includes all 20 manifest agents by default");
        const resolvedBinsList = core.resolveMachineAgentCatalog("gpu-ro", [], ["opencode", "grok"], {
          reconcile: false,
          agentBins: { opencode: "opencode2", grok: "/home/u/.grok/bin/agent" },
        });
        assert.deepEqual(
          norm(resolvedBinsList.find((e) => e.id === "opencode")?.run),
          ["opencode2"],
          "resolveMachineAgentCatalog uses resolved probe agentBins when present"
        );
        assert.deepEqual(norm(resolvedBinsList.find((e) => e.id === "grok")?.run), ["/home/u/.grok/bin/agent"]);
        assert.deepEqual(
          norm(core.getSettings().pinnedAgentsByMachine["gpu-ro"]),
          ["claude"],
          "reconcile=false preserves persisted pinnedAgentsByMachine"
        );
        assert.deepEqual(
          norm(core.getSettings().seenInstalledAgentsByMachine["gpu-ro"]),
          ["claude"],
          "reconcile=false preserves persisted seenInstalledAgentsByMachine"
        );

        // 2. First discovery with < 5 installed auto-pins in catalog order (claude, codex, omo)
        const cat1 = core.resolveMachineAgentCatalog(
          "m-ag",
          [{ name: "my-custom-cli", installed: true, run: ["my-custom-cli", "acp"], icon: "invalid-non-svg" }],
          ["claude", "codex", "omo"]
        );
        const customAgent = cat1.find((e) => e.id === "my-custom-cli");
        assert.ok(customAgent, "Custom knownAgents() entry merges into resolved catalog");
        assert.equal(customAgent.icon, core.I("terminal"), "Non-.svg custom icon falls back to terminal icon");
        assert.deepEqual(norm(customAgent.run), ["my-custom-cli", "acp"]);
        assert.deepEqual(
          norm(core.getSettings().pinnedAgentsByMachine["m-ag"]),
          ["claude", "codex", "omo", "my-custom-cli"],
          "Newly discovered installed agents (< 5) auto-pin immediately"
        );

        // 3. Adding 5th & 6th installed agents: 5th auto-pins, 6th stays unpinned (seen)
        const cat2 = core.resolveMachineAgentCatalog(
          "m-ag",
          [
            { name: "my-custom-cli", installed: true, run: ["my-custom-cli"] },
            { name: "aider", installed: true, run: ["aider"] },
          ],
          ["claude", "codex", "agy", "omo"]
        );
        const buckets2 = core.partitionMachineLauncherAgents(cat2);
        assert.deepEqual(
          norm(buckets2.pinned.map((e) => e.id)),
          ["claude", "codex", "omo", "my-custom-cli", "agy"],
          "Auto-pin preserves prior order and caps at MAX_PINNED_AGENTS=5"
        );
        assert.deepEqual(
          norm(buckets2.more.map((e) => e.id)),
          ["aider"],
          "6th installed agent overflows into More bucket"
        );

        // 4. Empty installed list rejects pin toggle; at-cap rejects 6th pin with limitReached=true
        const emptyToggle = core.toggleMachineAgentPin("m-ag", "claude", []);
        assert.equal(emptyToggle.ok, false, "toggleMachineAgentPin rejects when installedIds is empty");
        const limitToggle = core.toggleMachineAgentPin("m-ag", "aider");
        assert.equal(limitToggle.ok, false);
        assert.equal(limitToggle.limitReached, true, "toggleMachineAgentPin reports limitReached at 5 pins");

        // 5. Explicit unpin preserves seen entry so re-probing does NOT re-pin even when < 5
        const unpinRes = core.toggleMachineAgentPin("m-ag", "agy");
        assert.equal(unpinRes.ok, true);
        assert.equal(unpinRes.pinned, false);
        core.resolveMachineAgentCatalog(
          "m-ag",
          [
            { name: "my-custom-cli", installed: true, run: ["my-custom-cli"] },
            { name: "aider", installed: true, run: ["aider"] },
          ],
          ["claude", "codex", "agy", "omo"]
        );
        assert.ok(
          !core.getSettings().pinnedAgentsByMachine["m-ag"].includes("agy"),
          "Unpinned agent stays unpinned across re-probes (< 5) while installed"
        );

        // 6. Uninstalling removes agent from seen+pinned; reinstalling triggers fresh auto-pin
        core.resolveMachineAgentCatalog(
          "m-ag",
          [
            { name: "my-custom-cli", installed: true, run: ["my-custom-cli"] },
            { name: "aider", installed: false, run: ["aider"] },
          ],
          ["claude", "codex", "omo"]
        );
        assert.ok(
          !core.getSettings().seenInstalledAgentsByMachine["m-ag"].includes("agy"),
          "Uninstalling agent clears seen entry"
        );
        core.resolveMachineAgentCatalog(
          "m-ag",
          [
            { name: "my-custom-cli", installed: true, run: ["my-custom-cli"] },
            { name: "aider", installed: false, run: ["aider"] },
          ],
          ["claude", "codex", "agy", "omo"]
        );
        assert.ok(
          core.getSettings().pinnedAgentsByMachine["m-ag"].includes("agy"),
          "Reinstalled agent auto-pins again when pinned count < 5"
        );

        // 6b. reconcile="additive" keeps prior pins/seen AND previously cached installed entries when one discovery source fails
        core.updateSettings({
          pinnedAgentsByMachine: {},
          seenInstalledAgentsByMachine: {},
        });
        core.resolveMachineAgentCatalog(
          "m-part",
          [{ name: "cached-custom", installed: true, run: ["cached-custom", "--flag"] }],
          ["claude", "codex"]
        );
        const additiveResolved = core.resolveMachineAgentCatalog("m-part", [{ name: "omo", installed: true }], [], {
          reconcile: "additive",
        });
        assert.deepEqual(
          norm(core.getSettings().pinnedAgentsByMachine["m-part"]),
          ["claude", "codex", "cached-custom", "omo"],
          'reconcile="additive" preserves existing pins while auto-pinning newly discovered agent'
        );
        assert.deepEqual(
          norm(core.getSettings().seenInstalledAgentsByMachine["m-part"]),
          ["claude", "codex", "cached-custom", "omo"],
          'reconcile="additive" preserves existing seen entries'
        );
        assert.equal(
          additiveResolved.find((e) => e.id === "claude")?.installed,
          true,
          'reconcile="additive" preserves cached built-in installed entry when daemon probe fails'
        );
        assert.deepEqual(
          norm(additiveResolved.find((e) => e.id === "cached-custom")?.run),
          ["cached-custom", "--flag"],
          'reconcile="additive" preserves cached custom entry when knownAgents fails'
        );
        assert.equal(
          core.getCachedMachineAgents("m-part")?.find((e) => e.id === "codex")?.installed,
          true,
          "Written cache preserves previously discovered installed entries across additive merges"
        );
        core.cleanupRemovedMachineLocalPrefs("m-part");

        // 6c. Custom knownAgents() entry mentioning built-in names ("Claude Wrapper" or args) stays distinct custom
        const catCustom = core.resolveMachineAgentCatalog(
          "m-custom",
          [
            {
              name: "my-wrapper",
              installed: true,
              run: ["my-wrapper", "--backend", "claude", "--fallback", "/usr/local/bin/omp"],
              notes: "wraps claude and omo",
            },
            {
              name: "Claude Wrapper",
              installed: true,
              run: ["claude-wrapper", "--fast"],
            },
          ],
          []
        );
        const myWrap = catCustom.find((e) => e.id === "my-wrapper");
        const claudeWrap = catCustom.find((e) => e.id === "claude-wrapper");
        assert.ok(myWrap, "Custom agent mentioning built-in names in args/notes is not misclassified");
        assert.ok(claudeWrap, '"Claude Wrapper" stays a distinct custom agent instead of folding into claude');
        assert.deepEqual(norm(claudeWrap.run), ["claude-wrapper", "--fast"]);
        assert.equal(catCustom.find((e) => e.id === "claude")?.installed, false);
        core.cleanupRemovedMachineLocalPrefs("m-custom");

        // 7. Machine removal cleanup & resetRememberedLocalPrefs clear agent prefs
        core.cleanupRemovedMachineLocalPrefs("m-ag");
        assert.equal(
          core.getSettings().pinnedAgentsByMachine?.["m-ag"],
          undefined,
          "cleanupRemovedMachineLocalPrefs deletes pinnedAgentsByMachine entry"
        );
        assert.equal(
          core.getSettings().seenInstalledAgentsByMachine?.["m-ag"],
          undefined,
          "cleanupRemovedMachineLocalPrefs deletes seenInstalledAgentsByMachine entry"
        );
        core.updateSettings({
          pinnedAgentsByMachine: { local: ["claude"] },
          seenInstalledAgentsByMachine: { local: ["claude"] },
        });
        core.resetRememberedLocalPrefs();
        assert.deepEqual(norm(core.getSettings().pinnedAgentsByMachine), {});
        assert.deepEqual(norm(core.getSettings().seenInstalledAgentsByMachine), {});

        console.log("PASS Machine Agent Catalog, Auto-Pin, Toggle & Cleanup contracts");
      } finally {
        core.updateSettings({
          pinnedAgentsByMachine: savedPins || {},
          seenInstalledAgentsByMachine: savedSeen || {},
        });
      }
    }
  } finally {
    core.closeProjectHome();
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = origWs;
    host.rpcHandler = origRpc;
    host.spaces = savedSpaces;
    host.focused = savedFocused;
    host.layout = savedLayout;
    core.updateSettings(savedSettings);
    core.mutateState((d) => {
      Object.assign(d, savedState);
    });
  }
}

// ---------------------------------------------------------------------------
// Part Z: Release v0.11.1 QA contracts (QA-F1-01/02/04, QA-F2-01..07, QA-F2-04b)
// ---------------------------------------------------------------------------
{
  // QA-F1-01: waitUntil positive + timeout contract
  let polls = 0;
  await waitUntil(
    () => {
      polls++;
      return polls >= 3;
    },
    { timeoutMs: 200, intervalMs: 2, label: "qa-f1-01-positive" }
  );
  assert.equal(polls, 3, "QA-F1-01: waitUntil resolves when predicate becomes truthy");

  await assert.rejects(
    () => waitUntil(() => false, { timeoutMs: 20, intervalMs: 5, label: "qa-f1-01-timeout" }),
    (err) => err instanceof Error && err.message.includes("qa-f1-01-timeout") && err.message.includes("20ms"),
    "QA-F1-01: waitUntil rejects with label and timeoutMs on timeout"
  );

  // QA-F1-02: waitUntil rethrows predicate exception immediately (never swallows)
  const tStartErr = Date.now();
  await assert.rejects(
    () =>
      waitUntil(
        () => {
          throw new Error("qa-f1-02-sentinel");
        },
        { timeoutMs: 1500, intervalMs: 5, label: "qa-f1-02-rethrow" }
      ),
    (err) => err instanceof Error && err.message === "qa-f1-02-sentinel",
    "QA-F1-02: waitUntil rethrows predicate exceptions immediately"
  );
  assert.ok(Date.now() - tStartErr < 200, "QA-F1-02: exception rethrown without waiting for timeoutMs");

  // QA-F1-04: Coalesce timer +40ms jitter on clientMod.__sandbox.setTimeout (40..55ms) still passes with waitUntil
  {
    const origSandboxSetTimeout = clientMod.__sandbox.setTimeout;
    const origWsF1 = host.wsMockActive;
    const origRpcF1 = host.rpcHandler;
    const savedStateF1 = JSON.parse(JSON.stringify(core.getState()));
    try {
      clientMod.__sandbox.setTimeout = (fn, ms, ...args) => {
        const d = Number(ms) || 0;
        const jittered = d >= 40 && d <= 55 ? d + 40 : d;
        return origSandboxSetTimeout(fn, jittered, ...args);
      };
      host.wsMockActive = true;
      host.rpcHandler = async (method) => {
        if (method === "state.snapshot") {
          return {
            local_core_id: "local-f1",
            machines: {
              "local-f1": { head_seq: 1, sessions: {}, projects: {}, git_cache: {}, pr_cache: {}, settings: {} },
            },
            peers: [],
          };
        }
        return { ok: true };
      };
      const rev0 = core.readStateRev();
      core.mutateState((d) => {
        d.sessions["tb-f1-seed"] = mkSessionView({ id: "tb-f1-seed", spaceId: "sp-f1", title: "Seed" });
      });
      const revBeforeSync = core.readStateRev();
      assert.ok(revBeforeSync >= rev0);
      core.startDaemonSync();
      await waitUntil(() => core.getDaemonStatus().status === "connected" && core.readStateRev() > revBeforeSync, {
        label: "QA-F1-04 daemon connected",
      });
      host.pushWsEvent({
        type: "event",
        seq: 2,
        core_id: "local-f1",
        event: "session.upserted",
        data: {
          machine: null,
          session: mkSessionView({ id: "tb-f1-live", spaceId: "sp-f1", title: "First Burst" }),
        },
      });
      host.pushWsEvent({
        type: "event",
        seq: 3,
        core_id: "local-f1",
        event: "session.upserted",
        data: {
          machine: null,
          session: mkSessionView({ id: "tb-f1-coalesced", spaceId: "sp-f1", title: "Coalesced Under Jitter" }),
        },
      });
      await waitUntil(() => core.getState().sessions["tb-f1-coalesced"]?.title === "Coalesced Under Jitter", {
        timeoutMs: 1500,
        label: "QA-F1-04 coalesced event flushed under +40ms jitter",
      });
      assert.equal(core.getState().sessions["tb-f1-live"]?.title, "First Burst");
      assert.equal(core.getState().sessions["tb-f1-coalesced"]?.title, "Coalesced Under Jitter");
    } finally {
      clientMod.__sandbox.setTimeout = origSandboxSetTimeout;
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = origWsF1;
      host.rpcHandler = origRpcF1;
      core.mutateState((d) => {
        Object.assign(d, savedStateF1);
      });
    }
  }

  // QA-F2-01..07 & QA-F2-04b: Wire compaction & rehydration integrity contracts
  {
    const savedStateF2 = JSON.parse(JSON.stringify(core.getState()));
    const savedSpacesF2 = [...host.spaces];
    const savedPanesF2 = [...host.panes];
    const savedTermsF2 = [...host.terminals];
    const origWsF2 = host.wsMockActive;
    const origRpcF2 = host.rpcHandler;
    try {
      // QA-F2-01: PrInfoRecord must not carry foreign key/folder/name in wire keep.state or rehydrated state
      core.mutateState((d) => {
        d.sessions["s-f2-active"] = mkSessionView({
          id: "s-f2-active",
          spaceId: "sp-f2",
          shelf: "active",
          snapshot: { cwd: "/tmp/f2-repo", branch: "feat/draft-false", agent: "claude", title: "F2 Active" },
        });
        d.prCache["local::/tmp/f2-repo::feat/draft-false"] = {
          root: "/tmp/f2-repo",
          branch: "feat/draft-false",
          machine: null,
          checkedAt: 0,
          none: false,
          state: "OPEN",
          number: 101,
          isDraft: false,
        };
        d.prCache["local::/tmp/f2-repo::feat/foreign"] = {
          key: "foreign-key",
          folder: "/tmp/foreign",
          name: "foreign-name",
          root: "/tmp/f2-repo",
          branch: "feat/foreign",
          state: "OPEN",
          checkedAt: 123,
          none: false,
        };
      });
      const wireF2_01 = host.shared.get("keep.state");
      const stateF2_01 = core.getState();
      for (const pk of ["local::/tmp/f2-repo::feat/draft-false", "local::/tmp/f2-repo::feat/foreign"]) {
        const wEntry = wireF2_01.prCache[pk];
        const sEntry = stateF2_01.prCache[pk];
        assert.ok(wEntry && sEntry, `QA-F2-01: ${pk} exists in wire and state`);
        for (const badKey of ["key", "folder", "name"]) {
          assert.equal(badKey in wEntry, false, `QA-F2-01: wire prCache[${pk}] omits foreign ${badKey}`);
          assert.equal(badKey in sEntry, false, `QA-F2-01: state prCache[${pk}] omits foreign ${badKey}`);
        }
      }

      // QA-F2-02: PrInfoRecord preserves isDraft:false, root, branch, checkedAt and never injects isDraft on none:true or isDraft:null
      core.mutateState((d) => {
        d.sessions["s-f2-none"] = mkSessionView({
          id: "s-f2-none",
          spaceId: "sp-f2",
          shelf: "active",
          snapshot: { cwd: "/tmp/f2-repo", branch: "feat/none-pr" },
        });
        d.prCache["local::/tmp/f2-repo::feat/none-pr"] = {
          root: "/tmp/f2-repo",
          branch: "feat/none-pr",
          none: true,
          checkedAt: 0,
        };
        d.prCache["local::/tmp/f2-repo::feat/draft-null"] = {
          root: "/tmp/f2-repo",
          branch: "feat/draft-null",
          state: "OPEN",
          isDraft: null,
          checkedAt: 50,
          none: false,
        };
        d.prCache["local::/tmp/f2-repo::feat/partial"] = {
          number: 202,
          state: "OPEN",
        };
      });
      const stateF2_02 = core.getState();
      const wireF2_02 = host.shared.get("keep.state");
      const draftFalse = stateF2_02.prCache["local::/tmp/f2-repo::feat/draft-false"];
      assert.strictEqual(draftFalse.isDraft, false, "QA-F2-02: isDraft: false preserved after compaction/rehydrate");
      assert.strictEqual(wireF2_02.prCache["local::/tmp/f2-repo::feat/draft-false"].isDraft, false);
      assert.strictEqual(draftFalse.root, "/tmp/f2-repo");
      assert.strictEqual(draftFalse.branch, "feat/draft-false");
      assert.strictEqual(draftFalse.checkedAt, 0);
      assert.strictEqual(draftFalse.none, false);

      const nonePr = stateF2_02.prCache["local::/tmp/f2-repo::feat/none-pr"];
      assert.strictEqual(nonePr.none, true);
      assert.equal("isDraft" in nonePr, false, "QA-F2-02: none:true entry must not inject isDraft");

      const draftNull = stateF2_02.prCache["local::/tmp/f2-repo::feat/draft-null"];
      assert.equal("isDraft" in draftNull, false, "QA-F2-02: isDraft:null must not inject isDraft:false");
      assert.equal("isDraft" in wireF2_02.prCache["local::/tmp/f2-repo::feat/draft-null"], false);

      const partialPr = stateF2_02.prCache["local::/tmp/f2-repo::feat/partial"];
      assert.strictEqual(partialPr.root, "", "QA-F2-02: partial prCache normalizes root to ''");
      assert.strictEqual(partialPr.branch, "", "QA-F2-02: partial prCache normalizes branch to ''");
      assert.strictEqual(partialPr.checkedAt, 0, "QA-F2-02: partial prCache normalizes checkedAt to 0");
      assert.equal("isDraft" in partialPr, false, "QA-F2-02: partial prCache does not inject isDraft");

      // QA-F2-03: prCache drops unreferenced state:null and state:"" (matches hub.rs:260-265)
      core.mutateState((d) => {
        d.prCache["local::/tmp/f2-repo::unreferenced-null"] = {
          root: "/tmp/f2-repo",
          branch: "unreferenced-null",
          state: null,
          none: false,
          checkedAt: 1,
        };
        d.prCache["local::/tmp/f2-repo::unreferenced-empty"] = {
          root: "/tmp/f2-repo",
          branch: "unreferenced-empty",
          state: "",
          none: false,
          checkedAt: 1,
        };
      });
      const wireF2_03 = host.shared.get("keep.state");
      assert.equal(
        wireF2_03.prCache["local::/tmp/f2-repo::unreferenced-null"],
        undefined,
        "QA-F2-03: unreferenced prCache entry with state:null is dropped"
      );
      assert.equal(
        wireF2_03.prCache["local::/tmp/f2-repo::unreferenced-empty"],
        undefined,
        "QA-F2-03: unreferenced prCache entry with state:'' is dropped"
      );

      // QA-F2-04: SessionSnapshot omits foreign dirty/isWorktree/aheadCount and preserves all falsy 12 fields
      core.mutateState((d) => {
        d.sessions["s-f2-snap"] = mkSessionView({
          id: "s-f2-snap",
          spaceId: "sp-f2",
          snapshot: {
            agent: "",
            machine: null,
            transcriptId: "",
            pendingTranscriptId: null,
            transcriptFile: "",
            transcriptFileExists: false,
            cwd: "",
            branch: null,
            isScratch: false,
            title: "",
            capturedAt: 0,
            dirty: true,
            isWorktree: true,
            aheadCount: 3,
          },
        });
      });
      const snapF2_04 = core.getState().sessions["s-f2-snap"].snapshot;
      assert.equal("dirty" in snapF2_04, false, "QA-F2-04: snapshot omits foreign dirty");
      assert.equal("isWorktree" in snapF2_04, false, "QA-F2-04: snapshot omits foreign isWorktree");
      assert.equal("aheadCount" in snapF2_04, false, "QA-F2-04: snapshot omits foreign aheadCount");
      assert.equal("tabId" in snapF2_04, false, "QA-F2-04: omitted tabId stays omitted");
      assert.strictEqual(snapF2_04.agent, "");
      assert.strictEqual(snapF2_04.machine, null);
      assert.strictEqual(snapF2_04.transcriptId, "");
      assert.strictEqual(snapF2_04.pendingTranscriptId, null);
      assert.strictEqual(snapF2_04.transcriptFile, "");
      assert.strictEqual(snapF2_04.transcriptFileExists, false);
      assert.strictEqual(snapF2_04.cwd, "");
      assert.strictEqual(snapF2_04.branch, null);
      assert.strictEqual(snapF2_04.isScratch, false);
      assert.strictEqual(snapF2_04.title, "");
      assert.strictEqual(snapF2_04.capturedAt, 0);

      // QA-F2-04b: resumeThread preserves fallbackSnapshot 8 fields over rehydrated defaults on sess.snapshot
      const resumeRpcPayloads = [];
      host.spaces = [
        {
          id: "sp-f2-res",
          index: 1,
          name: "f2-res",
          folder: "/tmp/f2-res",
          machine: null,
          active: true,
          tabs: [{ id: "tb-f2-res", index: 1, name: "F2 Resume", named: true, active: true, settled: false }],
        },
      ];
      host.panes = [{ pane: "p-f2-res", tab: "tb-f2-res", mod: "keep-dormant", cwd: "/tmp/f2-res" }];
      host.terminals = [];
      core.mutateState((d) => {
        d.sessions["tb-f2-res"] = mkSessionView({
          id: "tb-f2-res",
          spaceId: "sp-f2-res",
          residency: "unloaded",
          shelf: "settled",
          title: "",
          snapshot: {
            tabId: "",
            agent: "",
            cwd: "/tmp/f2-res",
            machine: null,
            branch: null,
            transcriptId: "",
            pendingTranscriptId: null,
            transcriptFile: "",
            transcriptFileExists: false,
            isScratch: false,
            title: "",
            capturedAt: 0,
          },
        });
      });
      let snapCallsF2 = 0;
      let notifyCountF2 = 0;
      let notifyAtSnapF2 = 0;
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "state.snapshot") {
          snapCallsF2++;
          notifyAtSnapF2 = notifyCountF2;
          return {
            local_core_id: "local-f2",
            machines: {
              "local-f2": {
                head_seq: 1,
                projects: {},
                sessions: {
                  "tb-f2-res": core.getState().sessions["tb-f2-res"],
                },
                settings: {},
              },
            },
            peers: [],
          };
        }
        if (method === "session.resume") {
          resumeRpcPayloads.push(params);
          return { resumed: true, session: mkSessionView({ id: "tb-f2-res", residency: "live" }) };
        }
        return { ok: true };
      };
      core.startDaemonSync({ notify: () => notifyCountF2++ });
      await waitUntil(
        () => core.getDaemonStatus().status === "connected" && snapCallsF2 > 0 && notifyCountF2 > notifyAtSnapF2,
        { label: "QA-F2-04b daemon connected & snapshot synced" }
      );
      const resOkF2 = await core.resumeThread("tb-f2-res", {
        tabId: "tb-f2-res",
        agent: "claude",
        cwd: "/tmp/fb-ignored",
        branch: "feat/fb",
        title: "Fallback Title",
        transcriptId: "tx-f2-1",
        pendingTranscriptId: "ptx-f2-2",
        transcriptFile: "/tmp/tx-f2-1.jsonl",
        transcriptFileExists: true,
        isScratch: true,
        capturedAt: 1700000123456,
      });
      assert.equal(resOkF2, true, "QA-F2-04b: resumeThread succeeds");
      const sentFb = resumeRpcPayloads.at(-1)?.fallback_snapshot;
      assert.ok(sentFb, "QA-F2-04b: fallback_snapshot sent");
      assert.strictEqual(sentFb.cwd, "/tmp/f2-res", "QA-F2-04b: existing snapshot.cwd wins over fallbackSnapshot");
      assert.strictEqual(sentFb.agent, "claude", "QA-F2-04b: fallback agent preserved over rehydrated default");
      assert.strictEqual(sentFb.transcriptId, "tx-f2-1", "QA-F2-04b: fallback transcriptId preserved");
      assert.strictEqual(sentFb.pendingTranscriptId, "ptx-f2-2", "QA-F2-04b: fallback pendingTranscriptId preserved");
      assert.strictEqual(sentFb.transcriptFile, "/tmp/tx-f2-1.jsonl", "QA-F2-04b: fallback transcriptFile preserved");
      assert.strictEqual(sentFb.transcriptFileExists, true, "QA-F2-04b: fallback transcriptFileExists preserved");
      assert.strictEqual(sentFb.isScratch, true, "QA-F2-04b: fallback isScratch preserved");
      assert.strictEqual(sentFb.branch, "feat/fb", "QA-F2-04b: fallback branch preserved");
      assert.strictEqual(sentFb.title, "Fallback Title", "QA-F2-04b: fallback title preserved");
      assert.strictEqual(sentFb.capturedAt, 1700000123456, "QA-F2-04b: fallback capturedAt preserved");
      core.stopDaemonSync({ disconnect: true });

      // QA-F2-05: SessionView revision:0/liveEpoch:0 omitted on wire & restored, highestStatusKind/Msg preserved, children/guards not shared
      core.mutateState((d) => {
        d.sessions["s-f2-zero-1"] = {
          spaceId: "sp-f2",
          title: "Zero 1",
          titleSource: "auto",
          shelf: "active",
          residency: "live",
          ownActivity: "idle",
          effectiveActivity: "idle",
          revision: 0,
          liveEpoch: 0,
        };
        d.sessions["s-f2-zero-2"] = {
          spaceId: "sp-f2",
          title: "Zero 2",
          titleSource: "auto",
          shelf: "active",
          residency: "live",
          ownActivity: "idle",
          effectiveActivity: "idle",
          revision: 0,
          liveEpoch: 0,
        };
        d.sessions["s-f2-rollup-msg"] = mkSessionView({
          id: "s-f2-rollup-msg",
          spaceId: "sp-f2",
          children: {
            total: 0,
            working: 0,
            attention: 0,
            failed: 0,
            done: 0,
            idle: 0,
            highestStatus: "idle",
            highestStatusKind: "progress",
            highestStatusMsg: "Indexing workspace",
            hasActive: false,
            hasCrossProject: false,
            items: [],
          },
        });
      });
      const wireF2_05 = host.shared.get("keep.state");
      const stateF2_05 = core.getState();
      assert.equal("revision" in wireF2_05.sessions["s-f2-zero-1"], false, "QA-F2-05: wire omits revision:0");
      assert.equal("liveEpoch" in wireF2_05.sessions["s-f2-zero-1"], false, "QA-F2-05: wire omits liveEpoch:0");
      assert.strictEqual(stateF2_05.sessions["s-f2-zero-1"].id, "s-f2-zero-1", "QA-F2-05: id restored from map key");
      assert.strictEqual(stateF2_05.sessions["s-f2-zero-1"].revision, 0, "QA-F2-05: revision:0 restored");
      assert.strictEqual(stateF2_05.sessions["s-f2-zero-1"].liveEpoch, 0, "QA-F2-05: liveEpoch:0 restored");
      assert.notStrictEqual(
        stateF2_05.sessions["s-f2-zero-1"].children,
        stateF2_05.sessions["s-f2-zero-2"].children,
        "QA-F2-05: default children objects are not shared across sessions"
      );
      assert.notStrictEqual(
        stateF2_05.sessions["s-f2-zero-1"].children.items,
        stateF2_05.sessions["s-f2-zero-2"].children.items,
        "QA-F2-05: default children.items arrays are not shared across sessions"
      );
      assert.notStrictEqual(
        stateF2_05.sessions["s-f2-zero-1"].guards,
        stateF2_05.sessions["s-f2-zero-2"].guards,
        "QA-F2-05: default guards objects are not shared across sessions"
      );
      assert.ok(
        "children" in wireF2_05.sessions["s-f2-rollup-msg"],
        "QA-F2-05: children with highestStatusKind/highestStatusMsg is not dropped as default"
      );
      assert.strictEqual(stateF2_05.sessions["s-f2-rollup-msg"].children.highestStatusKind, "progress");
      assert.strictEqual(stateF2_05.sessions["s-f2-rollup-msg"].children.highestStatusMsg, "Indexing workspace");

      // QA-F2-06: GitInfoRecord preserves root:"", cwd:"", checkedAt:0, isGit:false, and omits isGit on partial fixtures
      core.mutateState((d) => {
        d.sessions["s-f2-git-cwd"] = mkSessionView({
          id: "s-f2-git-cwd",
          spaceId: "sp-f2",
          shelf: "active",
          snapshot: { cwd: "/tmp/f2-nongit" },
        });
        d.gitCache["local::/tmp/f2-nongit"] = {
          cwd: "/tmp/f2-nongit",
          root: "",
          checkedAt: 0,
          isGit: false,
        };
        d.gitCache["local::/tmp/f2-empty-cwd"] = {
          cwd: "",
          root: "",
          checkedAt: 0,
          isGit: true,
        };
        d.gitCache["local::/tmp/f2-partial-git"] = {
          cwd: "/tmp/f2-partial-git",
          branch: "main",
          isGit: true,
        };
        d.gitCache["local::/tmp/f2-partial-no-isgit"] = {
          cwd: "/tmp/f2-nongit",
          branch: "dev",
        };
      });
      const stateF2_06 = core.getState();
      const nonGit = stateF2_06.gitCache["local::/tmp/f2-nongit"];
      assert.strictEqual(nonGit.root, "");
      assert.strictEqual(nonGit.checkedAt, 0);
      assert.strictEqual(nonGit.isGit, false);
      const emptyCwd = stateF2_06.gitCache["local::/tmp/f2-empty-cwd"];
      assert.strictEqual(emptyCwd.cwd, "");
      assert.strictEqual(emptyCwd.root, "");
      assert.strictEqual(emptyCwd.checkedAt, 0);
      assert.strictEqual(emptyCwd.isGit, true);
      const partialNoIsGit = stateF2_06.gitCache["local::/tmp/f2-partial-no-isgit"];
      assert.equal("isGit" in partialNoIsGit, false, "QA-F2-06: partial fixture without isGit does not inject isGit");

      // QA-F2-07 (healthy control): ProjectMeta, TrackedPr, trackedPrs:[], and no-op 0-write
      core.mutateState((d) => {
        d.projects["local::/tmp/f2-proj"] = {
          key: "local::/tmp/f2-proj",
          folder: "/tmp/f2-proj",
          name: "f2-proj",
          customName: false,
          sortOrder: 0,
          createdAt: 0,
          updatedAt: 0,
          archivedAt: null,
        };
        d.sessions["s-f2-tpr"] = mkSessionView({
          id: "s-f2-tpr",
          spaceId: "sp-f2",
          shelf: "active",
          trackedPrs: [
            {
              repo: "github.com/o/r",
              branch: "feat/tpr",
              number: 77,
              state: "OPEN",
              title: "TPR Title",
              isDraft: false,
              additions: 10,
              deletions: 2,
              lastPushedAt: 1700000009000,
              causedSettleAt: null,
            },
          ],
        });
        d.sessions["s-f2-tpr-empty"] = mkSessionView({
          id: "s-f2-tpr-empty",
          spaceId: "sp-f2",
          shelf: "active",
          trackedPrs: [],
        });
      });
      const stateF2_07 = core.getState();
      assert.strictEqual(stateF2_07.projects["local::/tmp/f2-proj"].name, "f2-proj");
      assert.strictEqual(stateF2_07.projects["local::/tmp/f2-proj"].sortOrder, 0);
      assert.strictEqual(stateF2_07.sessions["s-f2-tpr"].trackedPrs[0].lastPushedAt, 1700000009000);
      assert.deepEqual(stateF2_07.sessions["s-f2-tpr-empty"].trackedPrs, []);

      core.batchMutateCache({
        gitUpdates: { "local::/tmp/f2-noop": { cwd: "/tmp/f2-noop", root: "", checkedAt: 0, isGit: true } },
      });
      let writesF2_07 = 0;
      const origSetF2_07 = host.shared.set.bind(host.shared);
      host.shared.set = (k, v) => {
        if (k === "keep.state") writesF2_07++;
        return origSetF2_07(k, v);
      };
      core.batchMutateCache({
        gitUpdates: { "local::/tmp/f2-noop": { cwd: "/tmp/f2-noop", root: "", checkedAt: 0, isGit: true } },
      });
      host.shared.set = origSetF2_07;
      assert.equal(writesF2_07, 0, "QA-F2-07: no-op batchMutateCache performs 0 keep.state writes");
    } finally {
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = origWsF2;
      host.rpcHandler = origRpcF2;
      host.spaces = savedSpacesF2;
      host.panes = savedPanesF2;
      host.terminals = savedTermsF2;
      core.mutateState((d) => {
        Object.assign(d, savedStateF2);
      });
    }
  }
  console.log("PASS Part Z: Release v0.11.1 QA contracts (QA-F1-01..04, QA-F2-01..07)");
}

// ---------------------------------------------------------------------------
// Part AA: order of session views from events, state reads and RPC replies
// ---------------------------------------------------------------------------
{
  const saved = { ws: host.wsMockActive, rpc: host.rpcHandler, spaces: host.spaces, panes: host.panes };
  const savedPeers = host.shared.get("keep.daemonPeers");
  const CLOCK = 1_800_000_000_000;
  const view = (id, title, epoch, overrides = {}) =>
    mkSessionView({ id, spaceId: "sp1", title, revision: 5, liveEpoch: epoch, ...overrides });
  const push = (event, data, seq, coreId = "local-1") =>
    host.pushWsEvent({ type: "event", event, core_id: coreId, ...(seq == null ? {} : { seq }), data });
  const upsert = (session, seq) => push("session.upserted", { machine: null, session }, seq);
  const peerUpsert = (session) => push("session.upserted", { machine: "mbp", session }, null, "core-p");
  const remove = (tab_id, seq) => push("session.removed", { machine: null, tab_id }, seq);
  const title = (id) => core.getState().sessions[id]?.title;
  const settled = () => new Promise((r) => setTimeout(r, 120));

  const machine = (core_id, alias, head_seq, views) => ({
    core_id,
    machine: alias,
    head_seq,
    projects: {},
    settings: {},
    sessions: Object.fromEntries(views.map((v) => [v.id, v])),
  });
  let localHead = 5;
  let localViews = [];
  let peerViews = [];
  const fullRead = () => ({
    local_core_id: "local-1",
    machines: {
      "local-1": machine("local-1", null, localHead, localViews),
      "core-p": machine("core-p", "mbp", 1, peerViews),
    },
    peers: [{ name: "mbp", core_id: "core-p", state: "connected" }],
  });
  // Each held read waits until the test answers it.
  let heldReads = null;
  const heldRead = async () => {
    await waitUntil(() => heldReads.length > 0, { label: "held state read" });
    return heldReads.shift();
  };
  let delta = null;
  let holdSettle = null;
  let loseSettle = false;
  let resultRead = null;
  host.spaces = [];
  host.panes = [];
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "sync.since" && delta) {
      if (heldReads) await new Promise((resolve) => heldReads.push(resolve));
      return delta;
    }
    if (method === "state.snapshot") {
      if (params.machine === "local") return new Promise((resolve) => (resultRead = resolve));
      if (params.machine === "mbp") return { local_core_id: "core-p", snapshot: fullRead().machines["core-p"] };
      if (heldReads) await new Promise((resolve) => heldReads.push(resolve));
      return fullRead();
    }
    if (method === "session.settle" && loseSettle) throw Object.assign(new Error("no reply"), { code: "timeout" });
    if (method === "session.settle" && holdSettle) return new Promise((resolve) => holdSettle.push(resolve));
    return {};
  };
  try {
    core.stopDaemonSync({ disconnect: true });
    localViews = [
      view("tb-old", "first", CLOCK),
      view("tb-new", "first", CLOCK),
      view("tb-again", "first", CLOCK),
      view("tb-seq", "first", CLOCK),
    ];
    peerViews = [view("tb-p", "first", CLOCK)];
    core.startDaemonSync();
    await waitUntil(() => title("tb-old") === "first" && title("mbp/tb-p") === "first", { label: "first read" });

    // 1. A state read against the events around it, all of one revision.
    heldReads = [];
    push("sync.reset_required", { reason: "test" });
    let answer = await heldRead();
    upsert(view("tb-old", "older", CLOCK + 9));
    remove("tb-again");
    upsert(view("tb-new", "newer", CLOCK + 11));
    upsert(view("tb-seq", "older", CLOCK + 9), 6);
    peerUpsert(view("tb-p", "older", CLOCK + 9));
    localViews = ["tb-old", "tb-new", "tb-again", "tb-seq"].map((id) => view(id, "read", CLOCK + 10));
    peerViews = [view("tb-p", "read", CLOCK + 10)];
    heldReads = null;
    answer();
    await waitUntil(() => title("tb-old") !== "first", { label: "second read" });
    await settled();
    assert.equal(title("tb-old"), "read", "an event older than the read does not replace it");
    assert.equal(title("tb-new"), "newer", "an event newer than the read wins");
    assert.equal(title("tb-again"), "read", "an older removal does not remove a session that the read has");
    assert.equal(title("tb-seq"), "read", "an older view with a seq does not replace the read");
    assert.equal(title("mbp/tb-p"), "read", "a peer's older event does not replace the read");

    // 2. The same outside a sync: the daemon can also write the answer first.
    upsert(view("tb-old", "older", CLOCK + 9));
    upsert(view("tb-new", "newest", CLOCK + 13));
    upsert(view("tb-new", "older", CLOCK + 12));
    remove("tb-again");
    upsert(view("tb-seq", "next", CLOCK + 13), 7);
    await waitUntil(() => title("tb-seq") === "next", { label: "seq 7 applied after the skipped view of seq 6" });
    await settled();
    assert.equal(title("tb-old"), "read");
    assert.equal(title("tb-new"), "newest");
    assert.equal(title("tb-again"), "read");

    // 3. An RPC reply that events have overtaken.
    holdSettle = [];
    core.settleThread("tb-old");
    await waitUntil(() => holdSettle.length > 0, { label: "settle sent" });
    upsert(view("tb-old", "settled, then changed", CLOCK + 21, { revision: 6, shelf: "settled" }), 8);
    await waitUntil(() => title("tb-old") === "settled, then changed", { label: "seq 8" });
    holdSettle.shift()({ seq: 8, session: view("tb-old", "reply", CLOCK + 20, { revision: 6, shelf: "settled" }) });
    holdSettle = null;
    await settled();
    assert.equal(title("tb-old"), "settled, then changed", "an older reply does not replace a newer event");

    // The reply is lost, so the client reads the state; an event overtakes that answer too.
    loseSettle = true;
    core.settleThread("tb-new");
    await waitUntil(() => Boolean(resultRead), { timeoutMs: 8000, label: "state read for a lost reply" });
    upsert(view("tb-new", "newer than the result", CLOCK + 23));
    await waitUntil(() => title("tb-new") === "newer than the result", { label: "event during the result read" });
    localHead = 8;
    localViews = [view("tb-new", "result", CLOCK + 22), view("tb-again", "result", CLOCK + 22)];
    resultRead({ local_core_id: "local-1", snapshot: fullRead().machines["local-1"] });
    await waitUntil(() => title("tb-again") === "result", { label: "result read applied" });
    assert.equal(title("tb-new"), "newer than the result", "a result read does not replace a newer event");

    // 4. A deleted session: a view without a seq does not bring it back, a new one with a lower revision does.
    remove("tb-again", 9);
    upsert(view("tb-again", "older", CLOCK + 14));
    await settled();
    assert.equal(title("tb-again"), undefined, "an older view does not bring a deleted session back");
    upsert(view("tb-again", "created again", CLOCK + 30, { revision: 1 }), 10);
    await waitUntil(() => title("tb-again") === "created again", { label: "recreated with a lower revision" });

    // 5. A gap found after the read makes one more read; events are held back during it too.
    localHead = 10;
    localViews = [view("tb-old", "read", CLOCK + 40, { revision: 6 }), view("tb-new", "read", CLOCK + 40)];
    heldReads = [];
    push("sync.reset_required", { reason: "test" });
    answer = await heldRead();
    upsert(view("tb-new", "after a gap", CLOCK + 41), 12);
    answer();
    answer = await heldRead();
    upsert(view("tb-old", "newer", CLOCK + 43, { revision: 6 }));
    await settled();
    localHead = 12;
    localViews = [view("tb-old", "gap read", CLOCK + 42, { revision: 6 }), view("tb-new", "gap read", CLOCK + 42)];
    heldReads = null;
    answer();
    await waitUntil(() => title("tb-new") === "gap read", { label: "gap read" });
    await settled();
    assert.equal(title("tb-old"), "newer", "an event newer than the second read wins");

    // 6. A peer lost one session and got another back, without an event for either: the hub sends its whole state.
    const peerState = (head_seq, views) =>
      push("state.snapshot", { snapshot: machine("core-p", "mbp", head_seq, views) }, null, "core-p");
    peerState(1, [
      view("tb-p", "read", CLOCK + 50),
      view("tb-lost", "held", CLOCK + 50),
      view("tb-back", "held", CLOCK),
    ]);
    push("session.removed", { machine: "mbp", tab_id: "tb-back" }, 2, "core-p");
    await waitUntil(() => title("mbp/tb-lost") === "held" && !title("mbp/tb-back"), { label: "peer sessions held" });
    peerState(2, [view("tb-p", "read", CLOCK + 60), view("tb-back", "back", CLOCK + 60)]);
    await waitUntil(() => title("mbp/tb-back") === "back", { label: "session that came back" });
    assert.equal(title("mbp/tb-lost"), undefined, "a session that the peer lost disappears");

    // A restarted peer: the hub sends only the views that differ.
    peerUpsert(view("tb-p", "restarted", CLOCK + 5_000));
    await waitUntil(() => title("mbp/tb-p") === "restarted", { label: "restarted peer" });
    peerUpsert(view("tb-p", "older daemon", 900));
    await waitUntil(() => title("mbp/tb-p") === "older daemon", { label: "peer that counts epochs from zero" });
    peerUpsert(view("tb-p", "older daemon, restarted", 1));
    await waitUntil(() => title("mbp/tb-p") === "older daemon, restarted", { label: "it restarted" });

    // 7. The own daemon restarted with its clock set back. The delta read also deletes a session.
    host.shared.set("keep.daemonPeers", []);
    delta = {
      mode: "delta",
      core_id: "local-1",
      head_seq: 13,
      events: [{ seq: 13, kind: "remove_session", entity_id: "tb-new", payload: { id: "tb-new" }, created_at: 0 }],
      machines: [],
      sessions: { "tb-old": view("tb-old", "restarted", CLOCK - 100, { revision: 6 }) },
    };
    heldReads = [];
    const reconnected = core.reconnectDaemon();
    answer = await heldRead();
    upsert(view("tb-new", "older", CLOCK - 101));
    heldReads = null;
    answer();
    await reconnected;
    await waitUntil(() => title("tb-old") === "restarted", { label: "delta read after a restart" });
    upsert(view("tb-old", "live again", CLOCK - 99, { revision: 6 }));
    await waitUntil(() => title("tb-old") === "live again", { label: "events after a restart" });
    assert.equal(title("tb-new"), undefined, "an older event does not undo a deletion in the delta");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = saved.ws;
    host.rpcHandler = saved.rpc;
    host.spaces = saved.spaces;
    host.panes = saved.panes;
    if (savedPeers === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", savedPeers);
  }
  console.log("PASS Part AA: session view order");
}

// ---------------------------------------------------------------------------
// Part AB: peers after a delta catch-up with the own daemon
// ---------------------------------------------------------------------------
{
  const saved = { ws: host.wsMockActive, rpc: host.rpcHandler, spaces: host.spaces, panes: host.panes };
  const savedPeers = host.shared.get("keep.daemonPeers");
  const CLOCK = 1_800_000_000_000;
  const view = (id, title, epoch, overrides = {}) =>
    mkSessionView({ id, spaceId: "sp1", title, revision: 5, liveEpoch: CLOCK + epoch, ...overrides });
  const title = (id) => core.getState().sessions[`mbp/${id}`]?.title;
  const lastCleanup = () => core.getState().cleanupByMachine?.mbp?.lastRun?.finishedAt;
  const cleanup = (finishedAt) => ({ running: false, lastRun: { finishedAt, counts: {}, entries: [] } });
  const machine = (core_id, alias, head_seq, views, extra = {}) => ({
    core_id,
    machine: alias,
    head_seq,
    projects: {},
    settings: {},
    sessions: Object.fromEntries(views.map((v) => [v.id, v])),
    ...extra,
  });
  const peer = (head_seq, views, extra = {}) => machine("core-p", "mbp", head_seq, views, { history: "h1", ...extra });
  const peerEvent = (event, data, seq) =>
    host.pushWsEvent({
      type: "event",
      event,
      core_id: "core-p",
      ...(seq ? { seq } : {}),
      data: { machine: "mbp", ...data },
    });
  let hubPeer = null; // The hub's copy; null when it has none.
  let state = "connected";
  let fail = 0;
  let direct = null;
  let reads = [];
  host.spaces = [];
  host.panes = [];
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    const peers = [{ name: "mbp", core_id: "core-p", state }];
    if (method === "peer.refresh") return { peers };
    if (method === "sync.since") {
      return { mode: "delta", core_id: "local-1", head_seq: 5, events: [], machines: [], sessions: {} };
    }
    if (method === "session.delete") return { deleted: true };
    if (method !== "state.snapshot") return {};
    reads.push(params.machine ?? "all");
    if (params.machine) {
      if (!direct) throw Object.assign(new Error("offline"), { code: "target_offline" });
      return { local_core_id: "core-p", snapshot: direct };
    }
    if (fail > 0) {
      fail--;
      throw Object.assign(new Error("read failed"), { code: "internal_error" });
    }
    const machines = { "local-1": machine("local-1", null, 5, []) };
    if (hubPeer) machines["core-p"] = hubPeer;
    return { local_core_id: "local-1", machines, peers };
  };
  const reconnect = async () => {
    reads = [];
    await core.reconnectDaemon();
    await waitUntil(() => reads.length > 0, { label: "peer read after the delta" }).catch(() => {});
    await new Promise((r) => setTimeout(r, 60));
  };
  try {
    core.stopDaemonSync({ disconnect: true });
    hubPeer = peer(3, [view("tb-a", "first", 0), view("tb-b", "first", 0)], { cleanup: cleanup(100) });
    core.startDaemonSync();
    await waitUntil(() => title("tb-a") === "first", { label: "first read" });

    // 1. The peer went offline before the app lost its daemon, and changed meanwhile.
    peerEvent("peer.status", { name: "mbp", core_id: "core-p", state: "reconnecting" });
    await waitUntil(() => core.getDaemonPeers()[0]?.state === "reconnecting", { label: "peer shown as offline" });
    hubPeer = peer(3, [view("tb-a", "missed", 10), view("tb-b", "first", 10)], {
      cleanup: cleanup(100),
      active_handoffs: [{ id: "tr-1", status: "queued_busy", updatedAtMs: 10 }],
    });
    direct = peer(3, [], {
      cleanup: cleanup(300),
      active_handoffs: [{ id: "tr-1", status: "running", updatedAtMs: 20 }],
    });
    await reconnect();
    assert.equal(title("tb-a"), "missed", "a change of a peer listed as offline arrives with the reconnect");
    assert.equal(core.getDaemonPeers()[0]?.state, "connected");
    assert.equal(lastCleanup(), 300, "the peer itself has its last cleanup");
    assert.equal(core.getHandoffTransfer("tr-1")?.status, "running", "and its handoffs");
    assert.equal(title("tb-b"), "first", "that read changes nothing else");

    // 2. The hub's copy is older than what the app has from the peer itself.
    direct = null;
    host.spaces = [{ id: "mbp/sp1", machine: "mbp", name: "repo", folder: "/r", tabs: [{ id: "mbp/tb-b" }] }];
    await core.deleteThread("mbp/tb-b", true);
    host.spaces = [];
    core.sweepUiFlightHints();
    peerEvent("session.upserted", { session: view("tb-a", "newer", 30) });
    await waitUntil(() => title("tb-a") === "newer" && !title("tb-b"), { label: "events" });
    hubPeer = peer(3, [view("tb-a", "older", 20), view("tb-b", "deleted", 20)], { cleanup: cleanup(100) });
    await reconnect();
    assert.equal(title("tb-a"), "newer", "an older view does not replace a newer one");
    assert.equal(title("tb-b"), undefined, "a deleted thread does not come back");
    assert.equal(lastCleanup(), 300, "an older cleanup result does not replace a newer one");
    peerEvent("session.removed", { tab_id: "tb-b" }, 4);
    peerEvent("session.upserted", { session: view("tb-a", "newer still", 35) });
    await waitUntil(() => title("tb-a") === "newer still", { label: "the deletion's event" });
    hubPeer = peer(3, []);
    await reconnect();
    assert.equal(title("tb-a"), "newer still", "a copy from before the last event is not applied");
    // Created again: that has a seq, so the copy reaches further.
    hubPeer = peer(5, [view("tb-a", "newer still", 40), view("tb-b", "created again", 40, { revision: 1 })]);
    await reconnect();
    assert.equal(title("tb-b"), "created again");

    // 3. The hub restarted and has not reached the peer yet.
    state = "unreachable";
    hubPeer = null;
    await reconnect();
    assert.equal(title("tb-a"), "newer still", "threads of a peer that the answer does not have stay");
    hubPeer = { core_id: "core-p", machine: "mbp", head_seq: 0 };
    await reconnect();
    assert.equal(title("tb-a"), "newer still", "threads of a peer without a loaded state stay");

    // 4. A peer whose store was restored starts a new history, with lower numbers.
    state = "connected";
    hubPeer = peer(1, [view("tb-a", "restored", 50, { revision: 2 })], { history: "h2" });
    await reconnect();
    assert.equal(title("tb-a"), "restored");

    // 5. An older hub does not name histories.
    hubPeer = peer(1, [view("tb-a", "older hub", 60, { revision: 2 })], { history: undefined });
    await reconnect();
    assert.equal(title("tb-a"), "older hub");

    // 6. The read fails: it is repeated, a limited number of times.
    hubPeer = peer(1, [view("tb-a", "after a retry", 70, { revision: 2 })], { history: "h2" });
    fail = 1;
    await reconnect();
    assert.equal(title("tb-a"), "older hub");
    await waitUntil(() => title("tb-a") === "after a retry", { timeoutMs: 3000, label: "retry after a failed read" });
    assert.deepEqual(reads.filter((m) => m === "all").length, 2);
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(reads.filter((m) => m === "all").length, 2, "no read follows a good one");

    // With every read failing, the retries end. The test's timer runs them without the wait.
    core.stopDaemonSync({ disconnect: true });
    const delays = [];
    core.startDaemonSync({
      timer: {
        after: (ms, fn) => {
          if ([1000, 5000, 30000].includes(ms)) delays.push(ms);
          const t = setTimeout(fn, [1000, 5000, 30000].includes(ms) ? 5 : ms);
          return { cancel: () => clearTimeout(t) };
        },
      },
    });
    await waitUntil(() => title("tb-a") === "after a retry" && core.getDaemonStatus().status === "connected", {
      label: "connected again",
    });
    fail = Number.POSITIVE_INFINITY;
    await reconnect();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(delays, [1000, 5000, 30000]);
    assert.equal(reads.length, 4, "one read and three retries");
    fail = 0;
    hubPeer = peer(1, [view("tb-a", "next connection", 80, { revision: 2 })], { history: "h2" });
    await reconnect();
    assert.equal(title("tb-a"), "next connection", "the next connection reads again");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = saved.ws;
    host.rpcHandler = saved.rpc;
    host.spaces = saved.spaces;
    host.panes = saved.panes;
    if (savedPeers === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", savedPeers);
  }
  console.log("PASS Part AB: peers after a delta catch-up");
}

// ---------------------------------------------------------------------------
// Part AC: the local Core comes back with another id; the daemon ends the connection
// ---------------------------------------------------------------------------
{
  const saved = { ws: host.wsMockActive, rpc: host.rpcHandler, hello: host.helloOverride };
  const CLOCK = 1_800_000_000_000;
  const view = (id, title, epoch, overrides = {}) =>
    mkSessionView({ id, spaceId: "sp1", title, revision: 5, liveEpoch: CLOCK + epoch, ...overrides });
  const title = (id) => core.getState().sessions[id]?.title;
  let coreId = "core-old";
  let headSeq = 8;
  let views = [view("tb-kept", "kept", 0), view("tb-gone", "gone", 0), view("tb-reused", "old thread", 0)];
  let pins = 0;
  const reads = [];
  host.wsMockActive = true;
  host.helloOverride = (msg) => ({
    type: "welcome",
    id: msg.id,
    ok: true,
    negotiated_schema: msg.client?.schema_version ?? 3,
    server_schema_range: { min: 3, max: 3 },
    server_version: "0.7.1",
    local_core_id: coreId,
    session: "default",
  });
  host.rpcHandler = async (method) => {
    if (method === "session.pin") {
      pins++;
      return new Promise(() => {}); // The connection ends before the reply.
    }
    if (method === "sync.since") {
      reads.push(method);
      return { mode: "delta", core_id: coreId, head_seq: headSeq, events: [], machines: [], sessions: {} };
    }
    if (method !== "state.snapshot") return {};
    reads.push(method);
    const machine = {
      core_id: coreId,
      machine: null,
      head_seq: headSeq,
      projects: {},
      settings: {},
      sessions: Object.fromEntries(views.map((v) => [v.id, v])),
      deleted_tabs: [],
    };
    return { local_core_id: coreId, machines: { [coreId]: machine }, peers: [] };
  };
  const event = (name, data, seq) =>
    host.pushWsEvent({ type: "event", event: name, core_id: coreId, ...(seq ? { seq } : {}), data });
  try {
    core.stopDaemonSync({ disconnect: true });
    core.startDaemonSync();
    await waitUntil(() => title("tb-gone") === "gone", { label: "state of the old Core" });
    event("session.removed", { tab_id: "tb-reused" }, 9);
    await waitUntil(() => !title("tb-reused"), { label: "deletion" });
    core.pinThread("tb-kept", true);
    await waitUntil(() => pins === 1, { label: "pin sent" });

    coreId = "core-new";
    headSeq = 12;
    views = [
      view("tb-kept", "kept, renamed", 10, { shelf: "pinned", revision: 6 }),
      view("tb-reused", "new thread", 10),
    ];
    reads.length = 0;
    await host.dropWs();
    await waitUntil(() => title("tb-kept") === "kept, renamed", { label: "state after the new welcome" });
    assert.deepEqual(reads, ["state.snapshot"], "a full read, no delta against the old Core");
    assert.equal(title("tb-gone"), undefined, "a thread that the daemon no longer has is gone");
    assert.equal(title("tb-reused"), "new thread", "a deletion under the old Core does not hide a new thread");
    await waitUntil(() => (host.shared.get("keep.rpcOutbox") || []).length === 0, { label: "pin settled" });
    assert.equal(pins, 1, "the pin whose reply was lost is not sent again");

    event("session.upserted", { session: view("tb-kept", "changed later", 20, { shelf: "pinned", revision: 7 }) }, 13);
    await waitUntil(() => title("tb-kept") === "changed later", { label: "events of the new Core" });

    // The same id again: an ordinary reconnect stays a delta.
    reads.length = 0;
    headSeq = 13;
    await host.dropWs();
    await waitUntil(() => reads.length > 0, { label: "read after an ordinary reconnect" });
    assert.equal(reads[0], "sync.since");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    host.wsMockActive = saved.ws;
    host.rpcHandler = saved.rpc;
    host.helloOverride = saved.hello;
  }
  console.log("PASS Part AC: another local Core id");
}

// ---------------------------------------------------------------------------
// Part AD: Retry of a handoff that the daemon refuses
// ---------------------------------------------------------------------------
{
  const saved = { ws: host.wsMockActive, rpc: host.rpcHandler };
  host.wsMockActive = true;
  host.rpcHandler = async (method) => {
    if (method !== "session.handoff.retry") return {};
    throw Object.assign(new Error("This thread has already moved to bee."), { code: "already_moved" });
  };
  try {
    core.stopDaemonSync({ disconnect: true });
    core.startDaemonSync();
    await waitUntil(() => core.isDaemonConnected(), { label: "connected" });
    core.mutateState((d) => {
      d.activeHandoffs = {
        "ho-r": { id: "ho-r", srcTabId: "tb-r", srcMachine: "local", targetMachine: "bee", status: "failed" },
      };
    });
    const before = host.notifications.length;
    await assert.rejects(core.handoffRetry("ho-r"));
    assert.equal(host.notifications.length, before + 1, "the refusal is shown");
    assert.match(host.notifications.at(-1).body, /already moved to bee/);
  } finally {
    core.stopDaemonSync({ disconnect: true });
    core.mutateState((d) => {
      d.activeHandoffs = {};
    });
    host.wsMockActive = saved.ws;
    host.rpcHandler = saved.rpc;
  }
  console.log("PASS Part AD: a refused Retry");
}

// ---------------------------------------------------------------------------
// Part AE: the end of a handoff that this app missed
// ---------------------------------------------------------------------------
{
  const saved = { ws: host.wsMockActive, rpc: host.rpcHandler, hello: host.helloOverride, spaces: host.spaces };
  const savedPeers = host.shared.get("keep.daemonPeers");
  const tr = (id, tab, status, updatedAtMs, more = {}) => ({
    id,
    srcTabId: tab,
    srcMachine: "local",
    targetMachine: "bee",
    title: id,
    agent: "claude",
    status,
    updatedAtMs,
    ...more,
  });
  const shown = (tab) => core.getActiveHandoffForTab(tab)?.status ?? null;
  let own = [];
  let hubPeer = null; // The hub's list of the peer's handoffs; null when it has not loaded the peer.
  let direct = null; // The peer's own answer; null when it is offline.
  let ends = {};
  let directGate = null;
  let caps = [];
  let reads = [];
  const calls = [];
  const machine = (core_id, alias, handoffs) => ({
    core_id,
    machine: alias,
    head_seq: 5,
    projects: {},
    settings: {},
    sessions: {},
    // As the daemon does, an empty list is left out.
    ...(handoffs.length ? { active_handoffs: handoffs } : {}),
  });
  host.spaces = [];
  host.wsMockActive = true;
  host.helloOverride = (msg) => ({
    type: "welcome",
    id: msg.id,
    ok: true,
    negotiated_schema: msg.client?.schema_version ?? 3,
    server_schema_range: { min: 3, max: 3 },
    server_version: "0.7.1",
    local_core_id: "local-1",
    session: "default",
    capabilities: caps,
  });
  host.rpcHandler = async (method, params) => {
    calls.push({ method, params });
    const peers = [{ name: "mbp", core_id: "core-p", state: direct ? "connected" : "unreachable" }];
    if (method === "peer.refresh") return { peers };
    if (method === "session.handoff.status") return { transfer: ends[params.transfer_id] };
    if (method === "session.handoff.cancel") return { transfer: tr(params.transfer_id, "tb-x", "cancelled", 99) };
    if (method === "sync.since") {
      return { mode: "delta", core_id: "local-1", head_seq: 5, events: [], machines: [], sessions: {} };
    }
    if (method !== "state.snapshot") return {};
    if (params.machine) {
      const answer = direct;
      await directGate;
      reads.push("mbp");
      if (!answer) throw Object.assign(new Error("offline"), { code: "target_offline" });
      return { local_core_id: "core-p", snapshot: machine("core-p", null, answer) };
    }
    reads.push("all");
    const machines = { "local-1": machine("local-1", null, own) };
    if (hubPeer) machines["core-p"] = machine("core-p", "mbp", hubPeer);
    return { local_core_id: "local-1", machines, peers };
  };
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const reconnect = async () => {
    reads = [];
    await core.reconnectDaemon();
    await waitUntil(() => reads.includes("all"), { label: "read after a reconnect" });
    await settle();
  };
  const event = async (transfer, peer = false) => {
    host.pushWsEvent({
      type: "event",
      event: "handoff.updated",
      core_id: peer ? "core-p" : "local-1",
      data: { ...(peer ? { machine: "mbp" } : {}), transfer },
    });
    await settle();
  };
  const notices = () => host.notifications.filter((n) => n.keep?.handoffStatus).map((n) => n.keep.handoffStatus);
  try {
    core.stopDaemonSync({ disconnect: true });
    host.notifications.length = 0;
    core.startDaemonSync();
    await waitUntil(() => reads.includes("all"), { label: "first read" });
    await settle();

    // 1. Handoffs of the own daemon that end while the app is away.
    await event(tr("done", "tb-1", "running", 10));
    await event(tr("fail", "tb-2", "running", 10));
    await event(tr("stop", "tb-3", "running", 10));
    assert.deepEqual(["tb-1", "tb-2", "tb-3"].map(shown), ["running", "running", "running"]);
    own = [tr("fail", "tb-2", "failed", 20, { failReason: "No route" })];
    ends = { done: tr("done", "tb-1", "completed", 20), stop: tr("stop", "tb-3", "cancelled", 20) };
    await reconnect();
    assert.deepEqual(["tb-1", "tb-2", "tb-3"].map(shown), [null, "failed", null]);
    assert.deepEqual(notices().sort(), ["handoff_done", "handoff_failed"]);
    await reconnect();
    assert.equal(notices().length, 2, "a second reconnect tells nothing again");
    assert.equal(shown("tb-2"), "failed", "a failure keeps its Retry");
    own = [];
    await reconnect();
    assert.equal(shown("tb-2"), null, "the failure was settled meanwhile");
    assert.equal(notices().length, 2);

    // 2. An older hub: only the peer itself knows its handoffs.
    host.notifications.length = 0;
    const running = tr("p", "tb-p", "running", 10);
    hubPeer = [];
    direct = [running];
    await reconnect();
    assert.equal(shown("mbp/tb-p"), "running", "started after the hub had read the peer");
    host.spaces = [{ id: "sp", machine: null, tabs: [{ id: "tb-p" }] }];
    assert.equal(shown("tb-p"), null, "not the local tab with the same id");
    direct = null;
    await reconnect();
    assert.equal(shown("mbp/tb-p"), "running", "the hub's copy does not tell that it ended");
    hubPeer = [running];
    direct = [];
    await reconnect();
    assert.equal(shown("mbp/tb-p"), null, "the peer tells");
    core.stopDaemonSync({ disconnect: true });
    reads = [];
    core.startDaemonSync();
    await waitUntil(() => reads.includes("mbp"), { label: "the peer is asked also after a full read" });
    await settle();
    assert.equal(shown("mbp/tb-p"), null, "a new window does not trust the hub's copy");

    // 3. An event that comes while the peer's answer is on its way.
    hubPeer = [];
    let open;
    directGate = new Promise((r) => {
      open = r;
    });
    direct = [tr("q", "tb-q", "running", 10)];
    await reconnect();
    await event(tr("q", "tb-q", "completed", 20), true);
    await event(tr("new", "tb-n", "running", 20), true);
    open();
    directGate = null;
    await settle();
    assert.deepEqual([shown("mbp/tb-q"), shown("mbp/tb-n")], [null, "running"], "it is not undone");
    await event(tr("new", "tb-n", "queued_busy", 15), true);
    assert.equal(shown("mbp/tb-n"), "running", "an older change does not replace a newer one");

    // 4. A hub that follows its peers.
    caps = ["peer-handoffs"];
    direct = null;
    hubPeer = [tr("new", "tb-n", "running", 20)];
    await reconnect();
    assert.equal(shown("mbp/tb-n"), "running");
    hubPeer = null;
    await reconnect();
    assert.equal(shown("mbp/tb-n"), "running", "the hub has not loaded the peer yet");
    hubPeer = [];
    await reconnect();
    assert.equal(shown("mbp/tb-n"), null, "its copy tells, also while the peer is offline");
    await event(tr("live", "tb-l", "running", 30), true);
    assert.equal(shown("mbp/tb-l"), "running");
    await core.handoffCancel("live");
    assert.equal(calls.findLast((c) => c.method === "session.handoff.cancel").params.machine, "mbp");
    await event(tr("live2", "tb-l", "running", 40), true);
    await event(tr("live2", "tb-l", "completed", 50), true);
    assert.equal(shown("mbp/tb-l"), null);
    assert.deepEqual(notices(), [], "the app of the peer tells how its handoffs end");

    // 5. The peer hands off a thread of a third machine, and every machine has a thread with that id.
    const peers = [
      { name: "mbp", core_id: "core-p", state: "connected" },
      { name: "nas", core_id: "core-n", state: "connected" },
    ];
    host.shared.set("keep.daemonPeers", peers);
    const everywhere = (id) => [id, `mbp/${id}`, `nas/${id}`].map(shown);
    const pulled = async (id, srcMachine, srcCoreId) => {
      host.spaces = [{ id: "sp", machine: null, tabs: [{ id }] }];
      await event(tr(`pull-${id}-${srcCoreId}`, id, "running", 60, { srcMachine, srcCoreId }), true);
      const seen = everywhere(id);
      await event(tr(`pull-${id}-${srcCoreId}`, id, "cancelled", 70, { srcMachine, srcCoreId }), true);
      return seen;
    };
    const t3 = "adopt:tb:t3";
    assert.deepEqual(await pulled(t3, "its-name-there", "core-n"), [null, null, "running"]);
    assert.deepEqual(await pulled(t3, "its-name-there", "local-1"), ["running", null, null]);
    assert.deepEqual(await pulled(t3, "its-name-there", "core-unknown"), [null, null, null]);
    assert.deepEqual(await pulled(t3, "nas"), [null, null, null], "an older daemon does not tell whose it is");
    assert.equal((await pulled("tb-random", "nas"))[2], "running", "other ids are unique");

    // 6. The daemon that runs it cannot be asked.
    await event(tr("far", "tb-far", "running", 80), true);
    const answer = host.rpcHandler;
    host.rpcHandler = async (method, params) => {
      if (method !== "session.handoff.cancel") return answer(method, params);
      throw Object.assign(new Error("Remote peer 'mbp' is unreachable"), { code: "target_offline" });
    };
    const told = host.notifications.length;
    await assert.rejects(core.handoffCancel("far"));
    assert.match(host.notifications.at(-1).body, /unreachable/);
    assert.equal(host.notifications.length, told + 1);
    assert.equal(shown("mbp/tb-far"), "running", "it goes on");
  } finally {
    core.stopDaemonSync({ disconnect: true });
    core.mutateState((d) => {
      d.activeHandoffs = {};
    });
    host.wsMockActive = saved.ws;
    host.rpcHandler = saved.rpc;
    host.helloOverride = saved.hello;
    host.spaces = saved.spaces;
    if (savedPeers === undefined) host.shared.delete("keep.daemonPeers");
    else host.shared.set("keep.daemonPeers", savedPeers);
  }
  console.log("PASS Part AE: the missed end of a handoff");
}

// ---------------------------------------------------------------------------
// Part AF: names of machines in handoffs that another daemon ran
// ---------------------------------------------------------------------------
{
  const saved = ["keep.daemonPeers", "keep.daemonStatus", "keep.localHostLabel"].map((k) => [k, host.shared.get(k)]);
  const peers = (bee) => [
    { name: bee, core_id: "core-b", state: "connected" },
    { name: "cee", core_id: "core-c", state: "connected" },
  ];
  host.shared.set("keep.daemonPeers", peers("bee"));
  host.shared.set("keep.daemonStatus", { ...core.getDaemonStatus(), localCoreId: "core-a" });
  host.shared.set("keep.localHostLabel", "ant");
  const moved = (toMachine, toCoreId) => ({
    ...core.movedTo({ id: "tb-old", handoffLineage: { toMachine, toCoreId, toTabId: "tb-new" } }),
  });
  try {
    core.mutateState((d) => {
      d.sessions = {};
    });
    assert.equal(core.movedTo({ id: "tb-old" }), null);
    assert.deepEqual(moved("its-name", "core-b"), { machine: "@bee", tabKey: "bee/tb-new" });
    assert.deepEqual(moved("its-name", "core-a"), { machine: "@ant", tabKey: "tb-new" });
    host.shared.set("keep.daemonPeers", peers("hive"));
    assert.deepEqual(moved("bee", "core-b"), { machine: "@hive", tabKey: "hive/tb-new" }, "renamed since");
    const unknown = { machine: "another machine", tabKey: null };
    assert.deepEqual(moved("bee", "core-x"), unknown, "not a machine of this app");

    // Stored by an older daemon: the machine that has the thread is the target.
    assert.deepEqual(moved("local"), unknown);
    for (const [key, machine] of [
      ["cee/tb-new", "@cee"],
      ["tb-new", "@ant"],
    ]) {
      core.mutateState((d) => {
        d.sessions = { [key]: mkSessionView({ id: key }) };
      });
      assert.deepEqual(moved("local"), { machine, tabKey: key });
    }

    const from = (fromMachine, fromCoreId) =>
      core.movedFrom({ id: "bee/tb-new", handoffBanner: { fromMachine, fromCoreId } });
    assert.equal(from("local", "core-c"), "@cee");
    assert.equal(from("local"), "another machine");
    core.mutateState((d) => {
      const handoffLineage = { toMachine: "local", toTabId: "tb-new" };
      d.sessions = { "cee/tb-old": mkSessionView({ id: "cee/tb-old", machine: "cee", handoffLineage }) };
    });
    assert.equal(from("local"), "@cee");

    // While it runs. `owner` is the machine whose daemon runs it.
    const target = (owner, targetMachine, targetCoreId) =>
      core.handoffTargetMention({ owner, targetMachine, targetCoreId });
    assert.equal(target("cee", "local"), "@cee");
    assert.equal(target(null, "local"), "@ant");
    assert.equal(target("cee", "its-name", "core-a"), "@ant");
    assert.equal(target("cee", "its-name"), "another machine", "an older daemon");
    assert.equal(target(null, "bee"), "@bee");
  } finally {
    for (const [key, value] of saved) value === undefined ? host.shared.delete(key) : host.shared.set(key, value);
    core.mutateState((d) => {
      d.sessions = {};
    });
  }
  console.log("PASS Part AF: machine names in handoffs");
}
