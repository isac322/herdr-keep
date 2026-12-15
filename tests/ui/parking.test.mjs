import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import {
  assertTreeBridgeParity,
  createUiDriver,
  nodeChildren,
  nodeId,
  nodeProps,
  nodeTag,
  nodeTooltip,
} from "./driver.mjs";
import { mkSessionView } from "./fixtures.mjs";

let driver;
afterEach(() => {
  driver?.dispose({ checkLeaks: true });
  driver = null;
});

function parkedInfo(tab, space, at, removed = false) {
  return {
    at,
    tab: {
      name: tab.name,
      named: tab.named,
      index: tab.index,
      settled: tab.settled,
      settledAt: tab.settled_at ?? null,
      changedAt: tab.changed_at ?? null,
    },
    space: {
      id: space.id,
      name: space.name,
      named: true,
      folder: space.folder,
      machine: space.machine,
      index: space.index,
      removed,
    },
  };
}

function visibleTree(node) {
  if (typeof node !== "object" || node == null) return node;
  const props = Object.entries(nodeProps(node)).filter(([, value]) => {
    const scalar = (part) => part == null || ["boolean", "string", "number"].includes(typeof part);
    return scalar(value) || (Array.isArray(value) && value.every(scalar));
  });
  return [nodeTag(node), nodeId(node), nodeTooltip(node), props, nodeChildren(node).map(visibleTree)];
}

async function renderBothChannels(mount) {
  const frame = mount.render();
  const snap = await mount.snapshot();
  assertTreeBridgeParity(frame, snap);
  return JSON.parse(
    JSON.stringify({ tree: visibleTree(frame.tree), nodes: snap.nodes.map(({ ref: _ref, ...node }) => node) })
  );
}

function localSnapshot(sessions, projects = {}) {
  return {
    local_core_id: "local-1",
    machines: { "local-1": { head_seq: 1, sessions, projects, settings: {} } },
    peers: [],
  };
}

test("parking preserves the dormant sidebar, project, header, details, and statusbar trees", async () => {
  const drv = createUiDriver({ qaBridge: true, virtualClock: true });
  driver = drv;
  const { host, core } = drv;
  drv.seedWorkspace();
  drv.resetLayout({ panelTab: "details" });
  const now = drv.now();
  const [active, working, settled, snoozed] = host.spaces[0].tabs;
  const sp1 = { ...host.spaces[0], index: 1, named: true, tabs: [active, working, settled] };
  const archived = { ...settled, id: "tb-archived", name: "Archived thread", index: 2 };
  const sp2 = {
    id: "sp2",
    index: 2,
    name: "beta",
    named: true,
    folder: "/tmp/beta",
    machine: null,
    active: false,
    branch: null,
    status: null,
    tabs: [{ ...snoozed, index: 1 }, archived],
  };
  const sp3 = { ...sp2, id: "sp3", index: 3, name: "gamma", folder: "/tmp/gamma", tabs: [] };
  host.spaces = [sp1, sp2, sp3];
  const dormantPanes = sp1.tabs
    .slice(-1)
    .concat(sp2.tabs)
    .map((tab) => ({ pane: `actual-${tab.id}`, tab: tab.id, terminal: null, mod: "keep-dormant" }));
  const livePanes = host.panes.slice(0, 2);
  host.panes = [...livePanes, ...dormantPanes];
  host.terminals = host.terminals.slice(0, 2);
  host.agents = host.agents.slice(0, 2);
  // The focused-tab consumers are exercised with the same tab id and space on both sides.
  host.focused = { space: sp1.id, tab: settled.id, pane: `actual-${settled.id}` };
  core.mutateState((d) => {
    d.sessions.tb4 = {
      ...d.sessions.tb4,
      spaceId: sp2.id,
      residency: "unloaded",
      snapshot: { cwd: "/tmp/beta", branch: "beta-feature", title: snoozed.name, agent: "codex" },
    };
    d.sessions[archived.id] = mkSessionView({
      id: archived.id,
      spaceId: sp2.id,
      title: archived.name,
      now,
      shelf: "archived",
      residency: "unloaded",
      archivedAt: now - 60000,
    });
  });
  const sidebar = await drv.mountReady("keep-sidebar");
  const header = await drv.mountReady("keep-header");
  const details = await drv.mountReady("keep-details");
  const statusbar = await drv.mountReady("keep-statusbar");
  const archive = await drv.mountReady("keep-archive");
  await drv.flushMicrotasks(40);
  core.updateSettings({ collapsedShelves: { settled: false, snoozed: false } });
  core.setUi({ toast: null });
  const mods = [sidebar, header, details, statusbar, archive];
  const mounted = [];
  for (const m of mods) mounted.push(await renderBothChannels(m));
  assert.ok(sidebar.render().has("th-item-tb3"));
  assert.ok(sidebar.render().has("th-item-tb4"));
  assert.ok(archive.render().has("archive-restore-tb-archived"));
  assert.ok(header.render().has("hdr-thread-title-btn"));
  assert.match(details.render().text(), /Memory Unloaded/);
  const nativeOrder = host.agentOrders.at(-1);
  assert.deepEqual(nativeOrder?.slice().sort(), ["term1", "term2"]);

  assert.equal((await sidebar.act({ id: "sb-search-wrap", action: "type", text: "beta-feature" })).ok, true);
  const matching = await renderBothChannels(sidebar);
  assert.ok(sidebar.render().has("th-item-tb4"));
  await sidebar.act({ id: "sb-search-wrap", action: "clear" });
  sidebar.render();
  assert.ok(core.openProjectHome("local::/tmp/beta"));
  const projectHome = await drv.mountReady("keep-project-home");
  const projectWithTab = await renderBothChannels(projectHome);
  core.closeProjectHome({ restorePrev: false });

  const park = {
    tb3: parkedInfo(settled, sp1, now),
    tb4: parkedInfo(sp2.tabs[0], sp2, now),
    [archived.id]: parkedInfo(archived, sp2, now + 1, true),
  };
  // A park notification can arrive while the host tab still exists. It must not add a second row.
  core.mutateState((d) => {
    for (const [id, info] of Object.entries(park)) d.sessions[id] = { ...d.sessions[id], parked: info, revision: 2 };
  });
  assert.deepEqual(await renderBothChannels(sidebar), mounted[0]);
  host.spaces = [{ ...sp1, tabs: [active, working] }, sp3];
  host.panes = livePanes;
  assert.deepEqual(
    Array.from(core.frameSpaces(), (space) => space.id),
    [sp1.id, sp2.id, sp3.id]
  );
  for (let i = 0; i < mods.length; i++) {
    assert.deepEqual(await renderBothChannels(mods[i]), mounted[i], `${mods[i].view.constructor.name} tree changed`);
  }
  assert.deepEqual(host.agentOrders.at(-1), nativeOrder);
  assert.equal((await sidebar.act({ id: "sb-search-wrap", action: "type", text: "beta-feature" })).ok, true);
  assert.deepEqual(await renderBothChannels(sidebar), matching);
  assert.ok(core.openProjectHome("local::/tmp/beta"));
  host.props = projectHome.props;
  assert.deepEqual(await renderBothChannels(projectHome), projectWithTab);
});

test("a removed local space keeps its slot across host and parked machine aliases", () => {
  const drv = createUiDriver();
  driver = drv;
  const { host, core } = drv;
  drv.seedWorkspace();
  const sp = host.spaces[0];
  const tab = { ...sp.tabs[2], index: 1 };
  host.spaces = [
    { ...sp, machine: undefined, tabs: sp.tabs.slice(0, 2) },
    { ...sp, id: "other-local", machine: "local", tabs: [] },
    { ...sp, id: "empty-alias", machine: "", tabs: [] },
    { ...sp, id: "gpu-box/peer-space", machine: "gpu-box", tabs: [] },
  ];
  const parkedSpace = { ...sp, id: "parked-local", index: 2 };
  for (const machine of [null, "", "local"]) {
    core.mutateState((d) => {
      d.sessions[tab.id] = {
        ...d.sessions[tab.id],
        parked: parkedInfo(tab, { ...parkedSpace, machine }, drv.now(), true),
      };
    });
    const projected = core.frameSpaces();
    assert.deepEqual(
      Array.from(projected, (space) => space.id),
      [sp.id, parkedSpace.id, "other-local", "empty-alias", "gpu-box/peer-space"],
      `parked machine ${JSON.stringify(machine)}`
    );
    assert.equal(projected[1].machine, null);
  }
});

test("click, search Enter, next-thread navigation, and toasts open a parked tab before selecting it", async () => {
  const drv = createUiDriver({ qaBridge: true, virtualClock: true });
  driver = drv;
  const { host, core } = drv;
  drv.seedWorkspace();
  const { sessions, projects } = core.getState();
  const sp = { ...host.spaces[0], index: 1 };
  const parkedTab = sp.tabs[2];
  const parked = parkedInfo(parkedTab, sp, drv.now());
  const session = { ...sessions.tb3, parked };
  const livePane = [...host.panes];
  const liveTab = { ...host.focused };
  const hideTab = () => {
    host.spaces = [{ ...sp, tabs: [sp.tabs[0], sp.tabs[1], { ...sp.tabs[3], index: 3 }] }];
    host.panes = livePane.filter((p) => p.tab !== parkedTab.id);
  };
  const showTab = () => {
    host.spaces = [sp];
    host.panes = livePane;
  };
  hideTab();
  const requests = [];
  let acknowledge;
  host.wsMockActive = true;
  host.rpcHandler = async (method, params) => {
    if (method === "state.snapshot") return localSnapshot({ ...sessions, tb3: session }, projects);
    if (method !== "session.open") return {};
    requests.push({ params, selected: host.runs.some((r) => r.cmd === "tab.select") });
    return new Promise((resolve) => {
      acknowledge = () => resolve({ seq: requests.length + 1, session: { ...session, parked: null }, restored: true });
    });
  };
  const header = await drv.mountReady("keep-header");
  const sidebar = await drv.mountReady("keep-sidebar");
  const sideHead = await drv.mountReady("keep-side-head");
  const toast = await drv.mountReady("keep-toast", {
    title: "Settled Thread",
    action: { name: "tab.select", args: { id: parkedTab.id } },
  });
  await drv.flushMicrotasks(80);
  assert.ok(core.getSessionView(parkedTab.id)?.parked);
  core.updateSettings({ collapsedShelves: { settled: false } });
  const tabSelects = () => host.runs.filter((r) => r.cmd === "tab.select").map((r) => r.args.id);

  for (const entry of ["click", "search", "next", "toast", "canceled"]) {
    acknowledge = null;
    host.runs.length = 0;
    host.focused = { ...liveTab };
    core.mutateState((d) => {
      d.sessions.tb3 = session;
    });
    hideTab();
    if (entry === "search") {
      sidebar.render();
      assert.equal((await sidebar.act({ id: "sb-search-wrap", action: "type", text: "Settled Thread" })).ok, true);
      sidebar.render();
      sidebar.view.search.emit("submit", {}, sidebar.cx);
      await sidebar.act({ id: "sb-search-wrap", action: "clear" });
    } else if (entry === "next") {
      host.focused = { space: sp.id, tab: "tb2", pane: "p2" };
      sideHead.render().click("side-nav-fwd");
    } else if (entry === "toast") {
      host.props = toast.props;
      toast.render().click("toast-open");
    } else {
      sidebar.render().click("th-item-tb3");
    }
    await drv.flushMicrotasks(40);
    assert.equal(typeof acknowledge, "function", entry);
    assert.deepEqual(requests.at(-1), { params: { tab_id: "tb3" }, selected: false });
    if (entry === "canceled") {
      sidebar.render().click("th-item-tb1");
    }
    acknowledge();
    await drv.flushMicrotasks(40);
    header.render();
    const beforeHost = entry === "canceled" ? ["tb1"] : [];
    assert.deepEqual(tabSelects(), beforeHost, entry);
    showTab();
    header.render();
    header.render();
    assert.deepEqual(tabSelects(), entry === "canceled" ? beforeHost : ["tb3"], entry);
    assert.equal(host.shared.get("keep.lastUserSelect")?.tabId, entry === "canceled" ? "tb1" : "tb3");
  }
  assert.equal(requests.length, 5);
});

test("a new thread joins its project’s restored space without selecting the dormant tab", async () => {
  const drv = createUiDriver({ qaBridge: true, virtualClock: true });
  driver = drv;
  const { host, core } = drv;
  drv.seedWorkspace();
  const { sessions, projects } = core.getState();
  const tab = host.spaces[0].tabs[2];
  const space = {
    ...host.spaces[0],
    id: "sp-only-dormant",
    index: 2,
    name: "beta",
    folder: "/tmp/beta",
    active: false,
    tabs: [{ ...tab, index: 1 }],
  };
  host.spaces = [{ ...host.spaces[0], tabs: host.spaces[0].tabs.filter((t) => t.id !== tab.id) }];
  const session = {
    ...sessions.tb3,
    spaceId: space.id,
    parked: parkedInfo(space.tabs[0], space, drv.now(), true),
  };
  host.wsMockActive = true;
  const calls = [];
  host.rpcHandler = async (method, params) => {
    if (method === "state.snapshot") return localSnapshot({ ...sessions, tb3: session }, projects);
    if (method === "workspace.prepare_thread") {
      return { ok: true, folder: params.folder, baseProjectFolder: "", argv: [] };
    }
    if (method === "session.open") {
      calls.push(params);
      return { seq: 2, session: { ...session, parked: null }, restored: true };
    }
    return {};
  };
  await drv.mountReady("keep-header");
  await drv.flushMicrotasks(80);
  const launch = core.createNewThread({
    projectSpaceId: space.id,
    folder: space.folder,
    agentKind: "shell",
    worktreeMode: "local",
  });
  await drv.flushMicrotasks(80);
  assert.deepEqual(calls, [{ tab_id: tab.id }]);
  assert.ok(!host.runs.some((r) => ["tab.new", "tab.select", "space.new"].includes(r.cmd)));

  host.spaces = [...host.spaces, space];
  await drv.clock.advance(50);
  assert.deepEqual(JSON.parse(JSON.stringify(await launch)), { ok: true });
  assert.deepEqual(
    host.runs.filter((r) => ["tab.new", "tab.select", "space.new"].includes(r.cmd)).map((r) => [r.cmd, r.args.space]),
    [["tab.new", space.id]]
  );
});

test("only the header reports local focus, coalesced and cleared on a peer tab", async () => {
  const drv = createUiDriver({ qaBridge: true, virtualClock: true });
  driver = drv;
  const { host, core } = drv;
  drv.seedWorkspace();
  const { sessions, projects } = core.getState();
  host.wsMockActive = true;
  host.helloOverride = (msg) => ({
    type: "welcome",
    id: msg.id,
    ok: true,
    negotiated_schema: msg.client.schema_version,
    server_schema_range: { min: 3, max: 3 },
    local_core_id: "local-1",
    capabilities: ["session.report_focus"],
  });
  const focus = [];
  host.rpcHandler = async (method, params) => {
    if (method === "state.snapshot") return localSnapshot(sessions, projects);
    if (method === "session.report_focus") focus.push(params);
    return {};
  };
  const header = await drv.mountReady("keep-header");
  await drv.flushMicrotasks(80);
  assert.deepEqual(focus, []);
  await drv.clock.advance(250);
  await drv.flushMicrotasks(40);
  assert.deepEqual(focus, [{ tab_id: "tb1", recent_tab_ids: [] }]);
  host.focused = { space: "sp1", tab: "tb2", pane: "p2" };
  header.render();
  await drv.clock.advance(125);
  host.focused = { space: "gpu-box/sp1", tab: "gpu-box/tb1", pane: "gpu-box/p1" };
  header.render();
  await drv.clock.advance(249);
  assert.equal(focus.length, 1);
  await drv.clock.advance(1);
  await drv.flushMicrotasks(40);
  assert.deepEqual(focus.at(-1), { tab_id: null, recent_tab_ids: [] });
  await core.reconnectDaemon();
  await drv.flushMicrotasks(40);
  await drv.clock.advance(250);
  await drv.flushMicrotasks(40);
  assert.deepEqual(focus.slice(1), [
    { tab_id: null, recent_tab_ids: [] },
    { tab_id: null, recent_tab_ids: [] },
  ]);
});
