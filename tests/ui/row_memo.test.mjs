import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

/** Host records covering object/string programs, object statuses, reports, labels and dormant panes. */
function seedRichHost(drv) {
  drv.seedWorkspace();
  const { host } = drv;
  host.panes = [
    {
      pane: "p1",
      tab: "tb1",
      terminal: "term1",
      status: "idle",
      cwd: "/tmp/alpha",
      program: "claude",
      title: "π ⠇ Fix",
      branch: "feat/ui",
      active: true,
      app: "claude",
      focused: true,
    },
    {
      pane: "p2",
      tab: "tb2",
      terminal: "term2",
      status: "working",
      cwd: "/tmp/alpha",
      program: { key: "omp", name: "oh-my-pi", agent: true, shell: false, icon: "x.png" },
    },
    { pane: "p3", tab: "tb3", mod: "keep-dormant", cwd: "/tmp/alpha" },
    { pane: "p4", tab: "tb4", terminal: "term4", status: "idle", cwd: "/tmp/alpha", program: "codex" },
    { pane: "p5", tab: "tb4", terminal: "term5", status: "blocked", cwd: "/tmp/beta" },
  ];
  host.terminals = [
    {
      address: "term1",
      status: "idle",
      turn: 2,
      labels: { "keep.session_id": "sid-abc", "keep.agent": "claude" },
      title: "Fix",
      agent_title: "Fix it",
    },
    {
      address: "term2",
      status: { state: "working", kind: "tool" },
      turn: 3,
      program: { key: "omp", name: "oh-my-pi", agent: true },
      report: { kind: "question", title: "Ask" },
    },
    { address: "term4", status: "error", state: "finished", exit_code: 2, reason: "failed", turn: 1, agent: "codex" },
    { address: "term5", status: "blocked", status_kind: "plan", turn: 4 },
  ];
  host.agents = [
    { address: "term1", terminal: "term1", status: "idle", title: "Fix it", app: "claude", since: 1700000000000 },
    {
      address: "term2",
      terminal: "term2",
      status: "working",
      status_kind: "tool",
      program: { key: "omp" },
      since: 1700000001000,
    },
    { address: "term5", terminal: "term5", status: "blocked", status_kind: "plan" },
  ];
}

function rowArgs(drv, track = (x) => x) {
  const { host, core } = drv;
  const st = core.getState();
  const s = core.getSettings();
  const termMap = new Map(host.terminals.map((t) => [t.address, track(t, "terminal")]));
  const agentMap = new Map(host.agents.map((a) => [a.address, track(a, "agent")]));
  const rows = [];
  for (const sp of host.spaces) {
    for (const tab of sp.tabs || []) {
      const panes = host.panes.filter((p) => p.tab === tab.id).map((p) => track(p, "pane"));
      rows.push({ tab: track(tab, "tab"), space: track(sp, "space"), panes, st, s, termMap, agentMap });
    }
  }
  return rows;
}

describe("Resolved row memo", () => {
  test("a resolved row reads only the declared ROW_* host fields", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    seedRichHost(drv);
    const { core } = drv;
    const read = { tab: new Set(), space: new Set(), pane: new Set(), terminal: new Set(), agent: new Set() };
    const track = (record, kind) =>
      new Proxy(record, {
        get(target, key, receiver) {
          if (typeof key === "string") read[kind].add(key);
          return Reflect.get(target, key, receiver);
        },
      });
    for (const r of rowArgs(drv, track)) {
      for (const session of [undefined, null]) {
        // `undefined` resolves the stored session view; an empty state synthesizes one from the host.
        const st = session === null ? { ...r.st, sessions: {} } : r.st;
        core.resolveSessionView(r.tab, r.space, session, r.s, st, r.panes, r.termMap, r.agentMap);
      }
    }
    const declared = {
      tab: core.ROW_TAB_FIELDS,
      space: core.ROW_SPACE_FIELDS,
      pane: core.ROW_PANE_FIELDS,
      terminal: core.ROW_TERMINAL_FIELDS,
      agent: core.ROW_AGENT_FIELDS,
    };
    for (const [kind, keys] of Object.entries(read)) {
      const extra = [...keys].filter((k) => !declared[kind].includes(k));
      assert.deepEqual(extra, [], `${kind} fields read by resolveSessionView but missing from the row memo key`);
    }
    assert.ok(read.terminal.size > 0 && read.agent.size > 0, "fixture exercises terminal and agent reads");
  });

  test("the row memo recomputes on an in-place change to a read field and reuses otherwise", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    seedRichHost(drv);
    const { core, host } = drv;
    const memo = core.createSessionRowMemo();
    const resolveAll = () => {
      core.beginSessionRowPass(memo, "epoch");
      const items = new Map();
      for (const r of rowArgs(drv)) {
        items.set(
          r.tab.id,
          core.resolveSessionViewMemo(memo, r.tab, r.space, undefined, r.s, r.st, r.panes, r.termMap, r.agentMap)
        );
      }
      core.endSessionRowPass(memo);
      return items;
    };
    const first = resolveAll();
    const pane = host.panes.find((p) => p.pane === "p1");
    pane.focused = false;
    const second = resolveAll();
    assert.equal(second.get("tb1"), first.get("tb1"), "a field rows do not read leaves the row memoized");

    const agent = host.agents.find((a) => a.address === "term1");
    agent.title = "Renamed by the agent";
    const third = resolveAll();
    assert.notEqual(third.get("tb1"), first.get("tb1"), "an in-place change to a read field recomputes the row");
    assert.equal(third.get("tb1").title, "Renamed by the agent");
    assert.equal(third.get("tb2"), first.get("tb2"), "other rows stay memoized");

    const term = host.terminals.find((t) => t.address === "term2");
    term.status.kind = "question";
    const fourth = resolveAll();
    assert.notEqual(fourth.get("tb2"), first.get("tb2"), "a nested change inside an object-valued field recomputes");

    core.beginSessionRowPass(memo, "other-epoch");
    const r1 = rowArgs(drv).find((r) => r.tab.id === "tb3");
    const afterEpoch = core.resolveSessionViewMemo(
      memo,
      r1.tab,
      r1.space,
      undefined,
      r1.s,
      r1.st,
      r1.panes,
      r1.termMap,
      r1.agentMap
    );
    assert.notEqual(afterEpoch, fourth.get("tb3"), "a new epoch drops every memoized row");
  });

  test("keep.state readers keep unchanged sessions by identity and re-read changed ones", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host } = drv;
    const before = core.getState().sessions;
    core.mutateState((d) => {
      d.sessions.tb2 = { ...d.sessions.tb2, title: "Changed" };
    });
    // Another mod's reader: drop this runtime's cache by re-reading through a fresh revision key.
    const stored = host.shared.get("keep.state");
    assert.equal(host.shared.get("keep.stateRev"), stored._rev, "a commit writes its revision key");
    assert.equal(stored._sv.rev, stored._rev, "stamps belong to the committed revision");
    assert.equal(stored._sv.sessions.tb2, stored._rev, "a changed session is stamped with the new revision");
    assert.ok(stored._sv.sessions.tb1 < stored._rev, "an unchanged session keeps its earlier stamp");
    const after = core.getState().sessions;
    assert.equal(after.tb1, before.tb1, "an unchanged session keeps its object");
    assert.equal(after.tb2.title, "Changed");

    // A writer that leaves stamps from another revision is not trusted.
    const ext = JSON.parse(JSON.stringify(stored));
    ext.sessions.tb1.title = "External";
    ext._rev += 1;
    host.shared.set("keep.state", ext);
    host.shared.set("keep.stateRev", ext._rev);
    assert.equal(core.getState().sessions.tb1.title, "External", "stamps from another revision are ignored");
  });
});
