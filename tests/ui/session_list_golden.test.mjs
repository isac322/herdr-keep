import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver } from "./driver.mjs";
import { mkSessionView } from "./fixtures.mjs";

const golden = JSON.parse(readFileSync(new URL("../../protocol/session_list.golden.json", import.meta.url), "utf8"));
const NOW = 1_800_000_000_000;
const SHELVES = ["pinned", "active", "working", "snoozed", "settled"];

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

/** Renders the real sidebar over the case and returns the lists it draws. */
function sidebarModel({ spaces, threads, settings, query = "" }) {
  const drv = createUiDriver({ virtualClock: true, initialNow: NOW });
  activeDrv = drv;
  const { core, host } = drv;
  drv.seedWorkspace();
  const tabId = (thread, space) => (space.machine ? `${space.machine}/${thread.id}` : thread.id);
  const placed = threads.map((thread) => {
    const space = spaces.find((s) => s.id === thread.space) ?? spaces[0];
    return { thread, space, tab: tabId(thread, space) };
  });
  host.panes = [];
  host.terminals = [];
  host.agents = [];
  host.spaces = spaces.map((space, i) => ({
    id: space.id,
    name: space.folder.split("/").pop(),
    folder: space.folder,
    machine: space.machine ?? null,
    active: i === 0,
    tabs: placed
      .filter((p) => p.space === space)
      .map((p, index) => ({ id: p.tab, index, name: p.thread.id, named: true, active: false, settled: false })),
  }));
  core.updateSettings(settings);
  core.mutateState((d) => {
    d.projects = {};
    d.prCache = {};
    d.gitCache = Object.fromEntries(
      spaces
        .filter((space) => space.git)
        .map((space) => [
          core.locKey(space.machine, space.folder),
          { isGit: true, checkedAt: NOW, canonicalCwd: space.folder, ...space.git },
        ])
    );
    d.sessions = Object.fromEntries(
      placed.map(({ thread, space, tab }) => [
        tab,
        mkSessionView({
          now: NOW,
          createdAt: 0,
          updatedAt: 0,
          lastActivityAt: 0,
          ...thread,
          titleSource: "manual",
          snapshot: { branch: thread.branch },
          title: thread.title ?? thread.id,
          id: tab,
          spaceId: space.id,
          machine: space.machine,
          primaryAttention: thread.attention
            ? {
                kind: thread.attention,
                source: "self",
                urgencyRank: core.ATTENTION_URGENCY_RANKS[thread.attention],
                elevatesInActive: true,
                sinceMs: thread.attentionSince ?? null,
              }
            : null,
        }),
      ])
    );
  });
  const { view, cx } = drv.mountView("keep-sidebar");
  if (query) {
    view.search.set_value(query);
    view.search.emit("change", {}, cx);
  }
  view.render(cx);
  const idOf = new Map(placed.map((p) => [p.tab, p.thread.id]));
  // The mod runs in its own realm: copy its lists so that deepEqual accepts them.
  const ids = (rows) => Array.from(rows, (row) => idOf.get(row.tabId));
  const model = view._modelCache;
  const result = {
    shelves: Object.fromEntries(SHELVES.map((shelf) => [shelf, ids(model[`${shelf}Rows`])])),
    matches: ids(model.searchMatches),
    projects: Array.from(model.projectGroups, (group) => ids(group.rows)),
  };
  view.close();
  return result;
}

describe("Thread list shared with Android (protocol/session_list.golden.json)", () => {
  for (const c of golden.shelves) {
    // Guards: I3
    test(c.name, () => {
      const { shelves } = sidebarModel({
        spaces: [{ id: "sp", folder: "/work/tool" }],
        threads: c.threads,
        settings: { boringSidebarEnabled: false, ...c.settings },
      });
      assert.deepEqual(shelves, { ...Object.fromEntries(SHELVES.map((s) => [s, []])), ...c.expect });
    });
  }
  for (const c of golden.search) {
    test(c.name, () => {
      const { matches } = sidebarModel({
        spaces: [{ id: "sp", folder: "/work/tool" }],
        threads: c.threads,
        settings: {},
        query: c.query,
      });
      assert.deepEqual(matches, c.expect);
    });
  }
  for (const c of golden.projects) {
    test(c.name, () => {
      const { projects } = sidebarModel({
        spaces: c.spaces,
        threads: c.threads,
        settings: { boringSidebarEnabled: true, sidebarProjectGroupingMode: c.mode },
      });
      assert.deepEqual(projects, c.expect);
    });
  }
});
