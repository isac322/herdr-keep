import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeId, nodeHandler, nodeProps, nodeTooltip, walkTree } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Sidebar core interactions & sort/regression guards", () => {
  test("Keyboard search keeps the highlighted match visible and submits that thread", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      view.search.focus();
      view.search.set_value("alpha");
      view.search.emit("change", {}, cx);
      const first = view.render(cx);
      const rows = drv.collectIds(first).filter((id) => id.startsWith("th-item-"));
      assert.ok(rows.length >= 2);
      const firstBg = nodeProps(drv.findById(first, rows[0]).node).bg;
      drv.pressKey(first, "sb-search-wrap", "down");
      const next = view.render(cx);
      assert.equal(nodeProps(drv.findById(next, rows[1]).node).bg, firstBg);
      assert.notEqual(nodeProps(drv.findById(next, rows[0]).node).bg, firstBg);
      const list = drv.findById(next, "sb-top-scroll").node;
      const index = view.topScroll.scrollToCalls.at(-1);
      assert.equal(nodeId(nodeChildren(list)[index]), rows[1]);
      assert.ok(
        nodeChildren(list).every((child) => "flex_none" in nodeProps(child)),
        "Scroll targets keep their row heights"
      );
      drv.pressKey(next, "sb-search-wrap", "up");
      drv.pressKey(view.render(cx), "sb-search-wrap", "up");
      assert.equal(
        nodeId(nodeChildren(list)[view.topScroll.scrollToCalls.at(-1)]),
        rows.at(-1),
        "Up from the first result reveals the last result"
      );
      drv.pressKey(view.render(cx), "sb-search-wrap", "down");
      drv.pressKey(view.render(cx), "sb-search-wrap", "down");
      view.search.emit("submit", {}, cx);
      assert.ok(drv.host.runs.some((r) => r.cmd === "tab.select" && r.args.id === rows[1].slice("th-item-".length)));
    } finally {
      view.close();
    }
  });

  test("A long list draws the rows near the viewport, and render leaves the row model alone", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host } = drv;
    const ids = Array.from({ length: 40 }, (_, i) => `far-${i}`);
    const now = drv.now();
    for (const [i, id] of ids.entries()) {
      host.spaces[0].tabs.push({ id, index: 10 + i, name: id, named: true, active: false, settled: false });
    }
    core.mutateState((d) => {
      ids.forEach((id, i) => {
        d.sessions[id] = drv.mkSessionView({
          id,
          spaceId: "sp1",
          title: id,
          shelf: "active",
          ownActivity: "idle",
          lastActivityAt: now - (i + 1) * 3_600_000,
        });
      });
    });
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      nodeHandler(drv.findById(view.render(cx), "keep-sidebar-root").node, "size_change")(
        { width: 312, height: 600 },
        cx
      );
      const top = drv.collectIds(view.render(cx));
      assert.ok(top.includes("th-item-far-0"));
      assert.ok(!top.includes("th-item-far-39"), "A row far below is not drawn");
      assert.ok(top.includes("sb-pos-far-39"), "It still holds its place");
      // The first layout asks for the open thread's row, whose place stays drawn until that scroll lands.
      await drv.clock.advance(60);

      view.topScroll._mockOffset = { x: 0, y: 3000 };
      let notified = 0;
      const wheelCx = { ...cx, notify: () => notified++ };
      nodeHandler(drv.findById(view.render(cx), "sb-top-scroll").node, "scroll_wheel")(
        { delta: { x: 0, y: -400 } },
        wheelCx
      );
      assert.ok(notified > 0, "Scrolling towards undrawn rows asks for a redraw");
      const scrolled = drv.collectIds(view.render(cx));
      assert.ok(scrolled.includes("th-item-far-34"));
      assert.ok(!scrolled.includes("th-item-far-0"));

      host.modelSync = false;
      const model = view._modelCache;
      core.mutateState((d) => {
        d.sessions["far-34"] = drv.patchSessionView(d.sessions["far-34"], { shelf: "archived", archivedAt: now });
      });
      view.render(cx);
      assert.equal(view._modelCache, model, "A render draws the last model");
      assert.equal(view.syncModel(), true);
      assert.ok(!drv.collectIds(view.render(cx)).includes("sb-pos-far-34"));
      assert.equal(view.syncModel(), false, "An unchanged workspace keeps its model");
    } finally {
      view.close();
    }
  });

  /** Seeds an active (tb1) and a settled (tb3) live thread and a host that can drop a tab. */
  const seedUnload = (settings = {}) => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { host, core, patchSessionView } = drv;
    drv.seedWorkspace();
    core.updateSettings({ boringSidebarEnabled: false, uxGroupAttention: false, ...settings });
    core.mutateState((d) => {
      d.ui.collapsedSections = { working: false, snoozed: false, settled: false };
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, { shelf: "active", ownActivity: "idle", unread: false });
      d.sessions.tb3 = patchSessionView(d.sessions.tb3, {
        shelf: "settled",
        settledAt: drv.clock.now() - 60_000,
        residency: "live",
      });
    });
    host.panes = [
      ...host.panes.filter((p) => p.tab !== "tb1" && p.tab !== "tb3"),
      { pane: "pu1", tab: "tb1", terminal: "tu1" },
      { pane: "pu3", tab: "tb3", terminal: "tu3" },
    ];
    host.terminals = [
      ...host.terminals,
      { address: "tu1", status: "idle", state: "live", title: "Unload me" },
      { address: "tu3", status: "idle", state: "live", title: "Settled live" },
    ];
    const { view, cx } = drv.mountView("keep-sidebar");
    const { spaces, panes } = host;
    return {
      drv,
      view,
      core,
      host,
      rows: () => drv.collectIds(view.render(cx)).filter((id) => id.startsWith("th-item-")),
      row: (tabId) => drv.findById(view.render(cx), `th-item-${tabId}`).node,
      drop: (tabId) => {
        host.spaces = spaces
          .map((sp) => ({ ...sp, tabs: sp.tabs.filter((tab) => tab.id !== tabId) }))
          .filter((sp) => sp.tabs.length);
        host.panes = panes.filter((p) => p.tab !== tabId);
      },
      restore: (tabId) => {
        host.spaces = spaces;
        host.panes = panes.map((p) => (p.tab === tabId ? { pane: p.pane, tab: tabId, mod: "keep-dormant" } : p));
      },
      patch: (tabId, patch) =>
        core.mutateState((d) => {
          d.sessions[tabId] = patchSessionView(d.sessions[tabId], patch);
        }),
    };
  };
  const moonOf = (row) => {
    let moon = null;
    walkTree(row, (n) => {
      if (nodeProps(n)?.src?.endsWith("moon.svg")) moon = n;
    });
    return moon;
  };
  const queueUnload = (u, tabId) =>
    u.host.shared.set("keep.rpcActions", [
      {
        kind: "unload",
        dedupeKey: `unload:${tabId}`,
        tabId,
        metaKey: tabId,
        id: "act-u",
        createdAt: u.drv.clock.now(),
      },
    ]);

  for (const [name, tabId, settings] of [
    ["active card", "tb1", {}],
    ["compact active row", "tb1", { uxCompactRows: true }],
    ["compact settled row", "tb3", {}],
    ["full settled card", "tb3", { uxCompactShelfRows: false }],
  ]) {
    test(`Unload blinks the moon at once and keeps the row in place: ${name}`, () => {
      const u = seedUnload(settings);
      try {
        const before = u.rows();
        assert.ok(before.includes(`th-item-${tabId}`));
        const blinks = () => Boolean(nodeProps(moonOf(u.row(tabId)))?.loop);
        assert.equal(blinks(), false);

        queueUnload(u, tabId);
        assert.equal(blinks(), true, "blinks while the request is still queued");
        u.view.hoveredRow = tabId;
        assert.equal(blinks(), true, "stays visible under the pointer");
        const action = tabId === "tb3" ? "ra-unstl-tb3" : "ra-stl-tb1";
        assert.ok(u.drv.findById(u.row(tabId), action).node, "hover actions stay available");
        u.view.hoveredRow = null;

        u.drop(tabId);
        assert.deepEqual(u.rows(), before, "row stays while the host has no tab");
        assert.equal(blinks(), true);

        u.host.shared.set("keep.rpcActions", []);
        u.patch(tabId, { residency: "unloaded" });
        assert.deepEqual(u.rows(), before, "row stays until the dormant tab is back");
        assert.ok(moonOf(u.row(tabId)));
        assert.equal(blinks(), false, "the moon is steady once unloaded");

        u.restore(tabId);
        assert.deepEqual(u.rows(), before);
        assert.equal(u.view._heldTabs.size, 0);
      } finally {
        u.view.close();
      }
    });
  }

  test("A refused unload stops blinking and shows the normal row", () => {
    const u = seedUnload();
    try {
      queueUnload(u, "tb1");
      assert.ok(nodeProps(moonOf(u.row("tb1"))).loop);
      u.host.shared.set("keep.rpcActions", []);
      assert.equal(moonOf(u.row("tb1")), null);
    } finally {
      u.view.close();
    }
  });

  test("Number keys count the row of an unloading thread", () => {
    const u = seedUnload();
    try {
      const before = u.rows().map((id) => id.slice("th-item-".length));
      const at = before.indexOf("tb1");
      assert.ok(at >= 0 && at + 1 < before.length);
      queueUnload(u, "tb1");
      u.drop("tb1");
      u.rows();
      const selected = () => u.host.runs.filter((r) => r.cmd === "tab.select").map((r) => r.args.id);
      u.host.runs.length = 0;
      u.core.runNavigationCommand(`select_thread_${at + 2}`);
      assert.deepEqual(selected(), [before[at + 1]], "the next row keeps its number");
      u.core.runNavigationCommand(`select_thread_${at + 1}`);
      assert.deepEqual(selected(), [before[at + 1]], "a missing tab is not selected");
    } finally {
      u.view.close();
    }
  });

  test("An unloading thread keeps its selection while the host focuses another tab", () => {
    const u = seedUnload();
    try {
      u.host.focused = { space: "sp1", tab: "tb1", pane: "pu1" };
      const selected = nodeProps(u.row("tb1")).bg;
      queueUnload(u, "tb1");
      u.core.armFocusRetain("tb1", "unload");
      u.drop("tb1");
      u.host.focused = { space: "sp1", tab: "tb2", pane: "pn2" };
      assert.equal(nodeProps(u.row("tb1")).bg, selected);
      assert.notEqual(nodeProps(u.row("tb2")).bg, selected);
    } finally {
      u.view.close();
    }
  });

  test("An automatic unload keeps its row when the terminal ends before the session update", async () => {
    const u = seedUnload();
    try {
      const before = u.rows();
      u.drop("tb3");
      assert.deepEqual(u.rows(), before);
      u.patch("tb3", { residency: "unloaded" });
      await u.drv.clock.advance(3000);
      assert.deepEqual(u.rows(), before);
      await u.drv.clock.advance(5001);
      assert.ok(!u.rows().includes("th-item-tb3"), "a tab that never returns is dropped");
    } finally {
      u.view.close();
    }
  });

  test("Closed and deleted threads leave the sidebar without a hold", () => {
    const closed = seedUnload();
    try {
      closed.rows();
      closed.drop("tb1");
      assert.ok(!closed.rows().includes("th-item-tb1"), "closing a live thread");
    } finally {
      closed.view.close();
    }
    activeDrv.dispose({ checkLeaks: true });

    const dormant = seedUnload();
    try {
      dormant.patch("tb3", { residency: "unloaded" });
      dormant.restore("tb3");
      dormant.rows();
      dormant.drop("tb3");
      assert.ok(!dormant.rows().includes("th-item-tb3"), "closing an unloaded thread");
    } finally {
      dormant.view.close();
    }
    activeDrv.dispose({ checkLeaks: true });

    const deleted = seedUnload();
    try {
      deleted.host.shared.set("keep.pendingDeletedTabs", { tb3: true });
      deleted.rows();
      deleted.host.shared.set("keep.pendingDeletedTabs", {});
      deleted.drop("tb3");
      assert.ok(!deleted.rows().includes("th-item-tb3"), "deleting a settled live thread");
    } finally {
      deleted.view.close();
    }
  });

  test("An empty workspace offers project setup and a scratch thread, not an empty search", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      const tree = view.render(cx);
      drv.clickElement(tree, "sb-start-project");
      assert.equal(drv.host.overlays.at(-1).spec.mod, "keep-new-project");
      drv.clickElement(tree, "sb-start-scratch");
      assert.equal(drv.host.overlays.at(-1).spec.mod, "keep-new-thread");
      assert.equal(drv.host.overlays.at(-1).spec.props.isScratch, true);
      view.search.set_value("absent");
      view.search.emit("change", {}, cx);
      assert.ok(!drv.collectIds(view.render(cx)).includes("sb-start"));
    } finally {
      view.close();
    }
  });

  test("Compact overlays the smaller harness on the project and keeps pins full size", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const settings = drv.mountView("keep-settings");
    const sidebar = drv.mountView("keep-sidebar");
    try {
      drv.clickElement(settings.view.render(settings.cx), "set-preset-sidebar-compact");
      const tree = sidebar.view.render(sidebar.cx);
      const row = drv.findById(tree, "th-item-tb1").node;
      const icons = [];
      walkTree(row, (node) => {
        const props = nodeProps(node);
        if (props?.src) icons.push(props);
      });
      assert.ok(icons[0]?.src && !icons[0].src.includes("harness-"), "project glyph leads");
      assert.match(icons[1].src, /harness-claude\.svg$/);
      assert.equal(icons[1].w, 12);
      assert.equal(nodeProps(row).h, 42);
      const pin = (shelf) =>
        drv.core.mutateState((d) => {
          d.sessions.tb1 = drv.patchSessionView(d.sessions.tb1, {
            shelf,
            pinnedAt: shelf === "pinned" ? Date.now() : null,
          });
        });
      pin("pinned");
      assert.equal(
        nodeProps(drv.findById(sidebar.view.render(sidebar.cx), "th-item-tb1").node).h,
        42,
        "By Project keeps a pin as tall as its siblings"
      );
      drv.core.updateSettings({ boringSidebarEnabled: false });
      const pinned = sidebar.view.render(sidebar.cx);
      assert.equal(nodeProps(drv.findById(pinned, "th-item-tb1").node).h, 73);
      assert.ok(drv.findById(pinned, "ra-title-tb1").node);
      pin("active");
      assert.equal(nodeProps(drv.findById(sidebar.view.render(sidebar.cx), "th-item-tb1").node).h, 42);
    } finally {
      settings.view.close();
      sidebar.view.close();
    }
  });

  /** Lists only the idle threads `r0`, `r1`, ... and lays the sidebar out. */
  const mountList = (drv, count, height) => {
    drv.seedWorkspace();
    const { core, host } = drv;
    const now = drv.now();
    const ids = Array.from({ length: count }, (_, i) => `r${i}`);
    host.spaces = [
      {
        ...host.spaces[0],
        tabs: ids.map((id, i) => ({ id, index: 10 + i, name: id, named: true, active: false, settled: false })),
      },
    ];
    core.mutateState((d) => {
      ids.forEach((id, i) => {
        d.sessions[id] = drv.mkSessionView({
          id,
          spaceId: "sp1",
          title: id,
          shelf: "active",
          ownActivity: "idle",
          lastActivityAt: now - (i + 1) * 3_600_000,
        });
      });
    });
    const { view, cx } = drv.mountView("keep-sidebar");
    core.clearToast();
    const open = (tab) => {
      host.focused = { space: "sp1", tab, pane: `p-${tab}` };
      return view.render(cx);
    };
    nodeHandler(drv.findById(open("r0"), "keep-sidebar-root").node, "size_change")({ width: 312, height }, cx);
    view.render(cx);
    return { view, cx, open };
  };

  test("Cards reserve a second title line only while a listed title wraps, and never change under the pointer", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { view, cx } = mountList(drv, 3, 900);
    try {
      const cardHeights = () => ["r0", "r1", "r2"].map((id) => view._motionPrev.get(id).h);
      const rename = (name) => {
        drv.host.spaces[0].tabs.find((tab) => tab.id === "r1").name = name;
        return view.render(cx);
      };
      const hover = (on) => {
        let notified = 0;
        const list = drv.findById(view.render(cx), "sb-top-region").node;
        nodeHandler(list, "hover")(on, { ...cx, notify: () => notified++ });
        return notified;
      };
      rename("Move Terraform state to the shared bucket");
      assert.deepEqual(cardHeights(), [73, 73, 73], "A title of 250px fits the 257px line");
      const tree = rename("Move Terraform state to the shared bucket in us-east-1");
      assert.deepEqual(cardHeights(), [92, 92, 92], "One wrapping title gives every card the line");
      await drv.clock.advance(1000);
      assert.ok("whitespace_normal" in nodeProps(drv.findById(tree, "ra-title-r1").node));

      hover(true);
      const held = rename("Short");
      assert.deepEqual(cardHeights(), [92, 92, 92], "Rows keep their height under the pointer");
      assert.ok(drv.findById(held, "th-item-r1").node);
      assert.equal(hover(false), 1, "The change follows once the pointer leaves");
      const settled = view.render(cx);
      assert.deepEqual(cardHeights(), [73, 73, 73]);
      assert.ok(view._flips.get("top:r2").from > 0, "Rows below travel to their new place");
      assert.ok("truncate" in nodeProps(drv.findById(settled, "ra-title-r1").node));
    } finally {
      view.close();
    }
  });

  test("Revealing the open thread lands on a row boundary and leaves waiting rows on screen", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core } = drv;
    const listH = 400;
    const { view, open } = mountList(drv, 12, listH + core.UI.barH + core.UI.statusH);
    try {
      const target = (tree) => {
        const mark = drv.findById(tree, "sb-reveal-mark").node;
        return mark ? nodeProps(mark).top : null;
      };
      const wait = (ids) =>
        core.mutateState((d) => {
          for (const id of ids) {
            d.sessions[id] = drv.patchSessionView(d.sessions[id], {
              ownActivity: "pending_approval",
              effectiveActivity: "pending_approval",
              isOwnBlocked: true,
              primaryAttention: { kind: "pending_approval", source: "self", urgencyRank: 5, elevatesInActive: true },
            });
          }
        });
      assert.equal(view.topScroll.scrollToCalls.length, 0, "The first row needs no scroll");

      // Rows are 73px: r7 ends at 584, so the list must pass 184 and stops at the next row.
      assert.equal(target(open("r7")), 219);
      assert.equal(view.topScroll.scrollToCalls.at(-1), 1);
      view.topScroll._mockOffset = { x: 0, y: 219 };
      await drv.clock.advance(60);
      assert.equal(target(open("r5")), null, "A visible row stays put");
      assert.equal(target(open("r4")), null);
      assert.equal(target(open("r1")), 0, "Upwards to the top, when the row stays in view there");
      view.topScroll._mockOffset = { x: 0, y: 0 };
      await drv.clock.advance(60);
      assert.equal(target(open("r11")), 12 * 73 - listH, "The last row ends at the bottom edge");
      await drv.clock.advance(60);

      view.topScroll._mockOffset = { x: 0, y: 0 };
      wait(["r0"]);
      open("r1");
      await drv.clock.advance(60);
      assert.equal(target(open("r8")), null, "A waiting row on screen wins over a row with no room beside it");
      await drv.clock.advance(60);
      wait(["r8"]);
      open("r2");
      await drv.clock.advance(60);
      view.topScroll._mockOffset = { x: 0, y: 365 };
      assert.notEqual(target(open("r8")), null, "A thread that waits itself is always revealed");
    } finally {
      view.close();
    }
  });

  test("A list ends at its last row: a reveal leaves no room there, and no line asks to scroll on", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const listH = 400;
    const { view, cx, open } = mountList(drv, 12, listH + core.UI.barH + core.UI.statusH);
    try {
      const contentH = (rows) => rows * 73;
      const archive = (ids) =>
        core.mutateState((d) => {
          for (const id of ids) {
            d.sessions[id] = drv.patchSessionView(d.sessions[id], { shelf: "archived", archivedAt: drv.now() });
          }
        });
      const edges = (tree) => ["top", "bottom"].map((e) => nodeProps(findById(tree, `sb-top-edge-${e}`).node).opacity);
      // The host reports the sizes of the layout before the frame that is drawn.
      view.topScroll._mockViewportSize = { width: 312, height: listH };
      view.topScroll._mockContentSize = { width: 312, height: contentH(12) };
      assert.deepEqual(edges(view.render(cx)), [0, 1]);

      const tree = open("r11");
      const mark = nodeProps(findById(tree, "sb-reveal-mark").node);
      assert.equal(mark.top, contentH(12) - listH);
      assert.equal(mark.top + mark.h, contentH(12), "The mark does not make the list longer");
      assert.deepEqual(edges(tree), [1, 0], "The lines are those of the place the list goes to");
      view.topScroll._mockOffset = { x: 0, y: contentH(12) - listH };
      await drv.clock.advance(400);
      assert.deepEqual(edges(view.render(cx)), [1, 0]);

      // Rows leave: the first frame without them is already right, on the offset and sizes of the old layout.
      archive(["r2", "r3", "r4"]);
      const shorter = view.render(cx);
      assert.deepEqual(edges(shorter), [1, 0]);
      assert.equal(findById(shorter, "sb-reveal-mark").node, null, "The end of the shorter list shows the open row");
      archive(["r5", "r6", "r7", "r8"]);
      assert.deepEqual(edges(view.render(cx)), [0, 0], "The rest fits");
    } finally {
      view.close();
    }
  });

  test("Dragging the scrollbar to the end takes the line there away", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, cx } = mountList(drv, 12, 400 + core.UI.barH + core.UI.statusH);
    try {
      const line = (tree) => nodeProps(findById(tree, "sb-top-edge-bottom").node).opacity;
      const tree = view.render(cx);
      assert.equal(line(tree), 1);
      let notified = 0;
      const release = () =>
        nodeHandler(findById(tree, "keep-sidebar-root").node, "window_mouseup_left")(
          {},
          { ...cx, notify: () => notified++ }
        );
      release();
      assert.equal(notified, 0, "A click elsewhere draws nothing");
      view.topScroll._mockOffset = { x: 0, y: 476 };
      release();
      assert.equal(notified, 1);
      assert.equal(line(view.render(cx)), 0);
    } finally {
      view.close();
    }
  });

  test("The list follows a window height that changes by a few pixels", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const fits = 5 * 73 + core.UI.barH + core.UI.statusH;
    const { view, cx } = mountList(drv, 5, fits - 5);
    try {
      const line = (tree) => nodeProps(findById(tree, "sb-top-edge-bottom").node).opacity;
      assert.equal(line(view.render(cx)), 1);
      nodeHandler(findById(view.render(cx), "keep-sidebar-root").node, "size_change")({ width: 312, height: fits }, cx);
      assert.equal(line(view.render(cx)), 0, "Every row fits now");
    } finally {
      view.close();
    }
  });

  test("A shelf ends at its last row after a reveal and after rows leave", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const ids = Array.from({ length: 14 }, (_, i) => `r${i}`);
    const { view, cx, open } = mountList(drv, 14, 500);
    try {
      core.mutateState((d) => {
        d.ui.collapsedSections = { settled: false };
        ids.forEach((id, i) => {
          d.sessions[id] = drv.patchSessionView(d.sessions[id], { shelf: "settled", settledAt: drv.now() - i * 1000 });
        });
      });
      core.setUi({ expandedOlderSettled: true, settledVisibleCount: 50 });
      open("r0");
      await drv.clock.advance(400);
      const pad = (tree) => nodeProps(findById(tree, "sb-shelf-content-settled").node).pb;
      const line = (tree) => nodeProps(findById(tree, "sb-shelf-edge-bottom-settled").node).opacity;
      const rest = pad(view.render(cx));
      assert.equal(line(view.render(cx)), 1);
      const tree = open("r13");
      assert.equal(pad(tree), rest);
      view.shelfScrolls.settled._mockOffset = { x: 0, y: view._reveal.y };
      await drv.clock.advance(400);
      core.mutateState((d) => {
        for (const id of ["r1", "r2", "r3"]) {
          d.sessions[id] = drv.patchSessionView(d.sessions[id], { shelf: "archived", archivedAt: drv.now() });
        }
      });
      const shorter = view.render(cx);
      assert.ok(view._motionGeom.get("shelf:settled").scrolls, "The shelf still scrolls");
      assert.deepEqual([pad(shorter), line(shorter)], [rest, 0]);
    } finally {
      view.close();
    }
  });

  test("Herdr 0.1.17, which has no scroll offset, is asked for the open row itself", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, open } = mountList(drv, 12, 400 + core.UI.barH + core.UI.statusH);
    try {
      view.topScroll.offset = undefined;
      const mark = nodeProps(findById(open("r11"), "sb-reveal-mark").node);
      assert.deepEqual([mark.top, mark.h], [11 * 73, 73]);
    } finally {
      view.close();
    }
  });

  test("Threads behind Show more do not hide the line of a zoomed shelf", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, host, findById } = drv;
    const { view, cx, open } = mountList(drv, 200, 500);
    try {
      core.mutateState((d) => {
        d.ui.collapsedSections = { settled: false };
        for (let i = 0; i < 200; i++) {
          d.sessions[`r${i}`] = drv.patchSessionView(d.sessions[`r${i}`], {
            shelf: "settled",
            settledAt: drv.now() - i * 1000,
          });
        }
      });
      host.settings.zoom = 1.25;
      open("r0");
      const { contentH, viewH } = view._scrolling.settled;
      const lineAt = (y) => {
        view.shelfScrolls.settled._mockOffset = { x: 0, y };
        return nodeProps(findById(view.render(cx), "sb-shelf-edge-bottom-settled").node).opacity;
      };
      assert.equal(lineAt(contentH - viewH - 40), 1);
      assert.equal(lineAt(contentH - viewH), 0);
    } finally {
      view.close();
    }
  });

  test("The open thread stays in view when the layout changes, but not when the user scrolled it away", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, cx, open } = mountList(drv, 8, 900);
    try {
      const resize = (height) => {
        nodeHandler(findById(view.render(cx), "keep-sidebar-root").node, "size_change")({ width: 312, height }, cx);
        return view.render(cx);
      };
      const mark = (tree) => nodeProps(findById(tree, "sb-reveal-mark").node)?.top ?? null;
      const listH = (rows) => rows * 73 + core.UI.barH + core.UI.statusH;
      assert.equal(mark(open("r5")), null);
      await drv.clock.advance(60);
      assert.equal(mark(resize(listH(4))), 146, "A shorter window scrolls to the row it would cut off");
      view.topScroll._mockOffset = { x: 0, y: 146 };
      await drv.clock.advance(60);
      view.render(cx);

      view.topScroll._mockOffset = { x: 0, y: 0 };
      nodeHandler(findById(view.render(cx), "sb-top-scroll").node, "scroll_wheel")({ delta: { x: 0, y: 40 } }, cx);
      assert.equal(mark(resize(listH(3))), null, "The user scrolled the row away");

      const list = findById(open("r1"), "sb-top-region").node;
      await drv.clock.advance(60);
      nodeHandler(list, "hover")(true, cx);
      assert.equal(mark(resize(listH(1))), null, "Nothing scrolls under the pointer");
      let notified = 0;
      nodeHandler(list, "hover")(false, { ...cx, notify: () => notified++ });
      assert.equal(notified, 1);
      assert.equal(mark(view.render(cx)), 73);
      assert.ok(
        !("overflow_hidden" in nodeProps(findById(view.render(cx), "sb-top-scroll").node)),
        "The host ignores scroll_to_item on an element that also hides overflow"
      );
    } finally {
      view.close();
    }
  });

  test("A reveal follows the list's height while a shelf closes", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, open } = mountList(drv, 9, 600);
    try {
      core.mutateState((d) => {
        if (!d.ui) d.ui = {};
        d.ui.collapsedSections = { settled: true };
        d.sessions.r8 = drv.patchSessionView(d.sessions.r8, { shelf: "settled", settled: true, settledAt: drv.now() });
      });
      view.topScroll._mockViewportSize = { width: 312, height: 380 };
      open("r8");
      await drv.clock.advance(600);
      const mark = (tree) => nodeProps(findById(tree, "sb-reveal-mark").node);
      const first = mark(open("r7"));
      assert.equal(first.h, 380);
      view.topScroll._mockViewportSize = { width: 312, height: 410 };
      const calls = view.topScroll.scrollToCalls.length;
      await drv.clock.advance(60);
      const next = mark(open("r7"));
      assert.deepEqual([next.top, next.h], [first.top, 410]);
      assert.ok(view.topScroll.scrollToCalls.length > calls);
      view.topScroll._mockOffset = { x: 0, y: first.top };
      await drv.clock.advance(600);
      assert.equal(mark(open("r7")).top, undefined, "It ends with the shelf's motion");
    } finally {
      view.close();
    }
  });

  test("The pin stands just before the status in cards and one-line rows", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, open } = mountList(drv, 2, 900);
    try {
      core.mutateState((d) => {
        d.sessions.r1 = drv.patchSessionView(d.sessions.r1, {
          shelf: "pinned",
          pinnedAt: drv.now(),
          ownActivity: "working",
          effectiveActivity: "working",
          isWorkingEffective: true,
          workingSince: drv.now(),
        });
      });
      for (const boringSidebarEnabled of [false, true]) {
        core.updateSettings({ boringSidebarEnabled });
        const marks = [];
        walkTree(findById(open("r0"), "th-item-r1").node, (n) => {
          const icon = path.basename(nodeProps(n)?.src || "");
          const text = nodeChildren(n).find((ch) => typeof ch === "string");
          if (icon === "pin.svg") marks.push("pin");
          else if (icon === "spinner.svg") marks.push("status");
          else if (text === "r1") marks.push("title");
          else if (text === "alpha") marks.push("project");
        });
        assert.deepEqual(
          marks,
          boringSidebarEnabled ? ["title", "pin", "status"] : ["project", "pin", "status", "title"]
        );
      }
    } finally {
      view.close();
    }
  });

  test("Pinned cards scrolled away leave a row that brings them back", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById, collectIds } = drv;
    const { view, cx, open } = mountList(drv, 8, 900);
    try {
      core.mutateState((d) => {
        d.sessions.r0 = drv.patchSessionView(d.sessions.r0, { shelf: "pinned", pinnedAt: drv.now() });
      });
      const resize = (rows) => {
        const height = rows * 73 + core.UI.barH + core.UI.statusH;
        nodeHandler(findById(view.render(cx), "keep-sidebar-root").node, "size_change")({ width: 312, height }, cx);
      };
      const mark = (tree) => nodeProps(findById(tree, "sb-reveal-mark").node)?.top ?? null;
      const row = () => collectIds(view.render(cx)).includes("sb-pinned-row");
      open("r3");
      resize(4);
      await drv.clock.advance(60);
      assert.ok(!row(), "The pinned card and the open one fit");

      const at = mark(open("r5"));
      assert.equal(at, 3 * 73 - 28, "The first card starts below the row");
      view.topScroll._mockOffset = { x: 0, y: at };
      await drv.clock.advance(60);
      assert.ok(row());
      assert.ok(
        drv.collectText(findById(view.render(cx), "sb-pinned-row").node).includes(core.t("sidebar.pinnedRow", { n: 1 }))
      );

      drv.clickElement(view.render(cx), "sb-pinned-row");
      assert.equal(mark(view.render(cx)), 0);
      view.topScroll._mockOffset = { x: 0, y: 0 };
      await drv.clock.advance(60);
      assert.ok(!row());
      assert.equal(mark(view.render(cx)), null, "The open thread does not pull the list back");
    } finally {
      view.close();
    }
  });

  test("The open thread keeps its row under a shut shelf", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { view, open } = mountList(drv, 4, 900);
    try {
      drv.core.mutateState((d) => {
        d.ui.collapsedSections = { settled: true };
        for (const id of ["r1", "r2"]) {
          d.sessions[id] = drv.patchSessionView(d.sessions[id], { shelf: "settled", settledAt: drv.now() });
        }
      });
      const shelfRows = (tree) =>
        drv.collectIds(drv.findById(tree, "sb-shelf-body-settled").node).filter((id) => id.startsWith("th-item-"));
      const bodyH = (tree) => nodeProps(drv.findById(tree, "sb-shelf-body-settled").node).h;
      const shut = open("r0");
      assert.deepEqual([shelfRows(shut), bodyH(shut)], [[], 0]);
      const held = open("r2");
      assert.deepEqual([shelfRows(held), bodyH(held)], [["th-item-r2"], 48], "6px stay free under the last row");
      const heldHead = drv.collectText(drv.findById(held, "sec-hdr-settled").node);
      assert.ok(heldHead.includes("2") && heldHead.includes(drv.core.t("sidebar.showMore", { n: 1 })));
      assert.equal(drv.findById(held, "sb-dock-sash").node, null, "One held row needs no sash");
      drv.clickElement(held, "sb-more-settled");
      const opened = open("r2");
      assert.deepEqual([shelfRows(opened).length, bodyH(opened)], [2, 90]);
      const chevron = (tree) => {
        const srcs = [];
        walkTree(drv.findById(tree, "sec-hdr-settled").node, (n) => {
          if (/chevron/.test(nodeProps(n)?.src || "")) srcs.push(path.basename(nodeProps(n).src));
        });
        return srcs.join();
      };
      assert.deepEqual([shut, held, opened].map(chevron), [
        "chevron-right.svg",
        "chevron-down.svg",
        "chevron-down.svg",
      ]);
      const bg = (tree) => nodeProps(drv.findById(tree, "sec-hdr-settled").node).bg;
      drv.clickElement(opened, "sec-hdr-settled");
      const folded = open("r2");
      assert.deepEqual([shelfRows(folded), chevron(folded)], [[], "chevron-right.svg"], "An open chevron folds all");
      assert.equal(bg(folded), drv.core.C().selected, "The head stands in for the open thread's row");
      drv.clickElement(folded, "sec-hdr-settled");
      assert.equal(shelfRows(open("r2")).length, 2);
      drv.clickElement(open("r2"), "sec-hdr-settled");
      open("r0");
      const again = open("r2");
      assert.deepEqual(shelfRows(again), ["th-item-r2"], "Opening the thread again shows its row");
      drv.clickElement(again, "sec-hdr-settled");
      assert.deepEqual(shelfRows(open("r2")), [], "The held row folds too");
      open("r0");
      assert.equal(bodyH(open("r0")), 0);
    } finally {
      view.close();
    }
  });

  test("A project head counts its threads that wait for the user, open or folded", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core } = drv;
    const { view, cx, open } = mountList(drv, 3, 900);
    try {
      core.updateSettings({ boringSidebarEnabled: true });
      const counts = () => {
        const tree = open("r0");
        return drv
          .collectIds(tree)
          .filter((id) => id.startsWith("pg-attn-"))
          .map((id) => drv.collectText(drv.findById(tree, id).node).join(""));
      };
      assert.deepEqual(counts(), []);
      const wait = (...kinds) =>
        core.mutateState((d) => {
          kinds.forEach((ownActivity, i) => {
            const id = `r${i + 1}`;
            d.sessions[id] = drv.patchSessionView(d.sessions[id], {
              ownActivity,
              effectiveActivity: ownActivity,
              isOwnBlocked: true,
            });
          });
        });
      const badgeIcon = () => {
        const tree = open("r0");
        let src = "";
        walkTree(
          drv.findById(
            tree,
            drv.collectIds(tree).find((id) => id.startsWith("pg-attn-"))
          ).node,
          (n) => {
            src ||= path.basename(nodeProps(n)?.src || "", ".svg");
          }
        );
        return src;
      };
      wait("pending_approval", "pending_approval");
      assert.equal(badgeIcon(), core.ACTION_ICON.needsApproval);
      wait("awaiting_input", "awaiting_input");
      assert.equal(badgeIcon(), core.ACTION_ICON.needsInput);
      wait("pending_approval", "awaiting_input");
      assert.equal(badgeIcon(), "arrow-down", "Mixed waits take the arrow of the Needs attention pill");
      assert.deepEqual(counts(), ["2"]);
      const chevron = drv.collectIds(view.render(cx)).find((id) => id.startsWith("pg-chevron-"));
      drv.clickElement(view.render(cx), chevron);
      assert.deepEqual(counts(), ["2"]);
      drv.clickElement(view.render(cx), chevron);
    } finally {
      core.updateSettings({ boringSidebarEnabled: false });
      view.close();
    }
  });

  test("An unread result has a filled check and a heavier title than a read one", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { view, cx, open } = mountList(drv, 3, 900);
    try {
      open("r0");
      const base = view._motionItems.get("r1");
      const look = (unread, overrides) => {
        const item = { ...base, unread, badge: { id: "completed" } };
        const settings = { ...drv.core.getSettings(), ...overrides };
        const sec = overrides.boringSidebarEnabled ? "folder" : "active";
        const srcs = [];
        const weights = new Set();
        walkTree(view.rowNodeFor(drv.core.C(), item, sec, settings, "r0", drv.now()), (n) => {
          const props = nodeProps(n);
          if (/check/.test(props?.src || "")) srcs.push(path.basename(props.src));
          if (nodeChildren(n)?.includes(item.title)) {
            weights.add(Object.hasOwn(props, "font_medium") ? "medium" : "normal");
          }
        });
        return { srcs, weights: [...weights] };
      };
      for (const overrides of [{ boringSidebarEnabled: false }, { boringSidebarEnabled: true }]) {
        assert.deepEqual(look(true, overrides), { srcs: ["circle-check-filled.svg"], weights: ["medium"] });
        assert.deepEqual(look(false, overrides), { srcs: ["check.svg"], weights: ["normal"] });
      }
    } finally {
      view.close();
    }
  });

  test("On Project home the status bar names the machine, the repository and its open pull requests", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host, findById } = drv;
    const { view, cx } = drv.mountView("keep-statusbar");
    try {
      const proj = core.getUnifiedProjects(core.getState(), host.spaces, core.getSettings()).find((p) => p.bindings[0]);
      const { root, machine } = proj.bindings[0];
      const pr = { state: "OPEN", root, machine: machine ?? null };
      core.mutateState((d) => {
        d.prCache = {
          a: { ...pr, number: 7, url: "https://github.com/acme/app/pull/7" },
          same: { ...pr, number: 7, url: "https://github.com/acme/app/pull/7/" },
          merged: { ...pr, number: 6, state: "MERGED", url: "https://github.com/acme/app/pull/6" },
          other: { ...pr, root: "/elsewhere", number: 8, url: "https://github.com/acme/other/pull/8" },
        };
      });
      core.setUi({ projectHomeKey: proj.projectId });
      const tree = view.render(cx);
      assert.equal(findById(tree, "sb-machine-btn").node, null, "There is no thread to move");
      assert.ok(
        drv.collectText(findById(tree, "sb-home-machine").node).includes(core.formatHostLabel(machine ?? null))
      );
      assert.ok(
        drv.collectText(findById(tree, "sb-home-prs").node).includes(core.t("projectHome.openPrsCount", { n: 1 })),
        "One open pull request of this project, counted once"
      );
    } finally {
      core.setUi({ projectHomeKey: null });
      view.close();
    }
  });

  test("The status bar shows the undo strip while the sidebar is hidden", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { view, cx } = drv.mountView("keep-statusbar");
    try {
      drv.core.showToast("Archived", { type: "restore_thread_meta", tabId: "tb1", prev: { settled: false } });
      assert.equal(drv.findById(view.render(cx), "sb-toast-undo").node, null, "The sidebar has it");
      drv.resetLayout({ sideHidden: true });
      const tree = view.render(cx);
      assert.ok(drv.collectText(drv.findById(tree, "sb-toast").node).includes("Archived"));
      drv.clickElement(tree, "sb-toast-undo");
      assert.equal(drv.findById(view.render(cx), "sb-toast").node, null);
    } finally {
      view.close();
    }
  });

  test("Full cards take fewer lines as the sidebar widens and keep every field", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host } = drv;
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      const branch = "feat/usage-chart-timezone-and-export";
      const base = {
        tabId: "tx",
        spaceId: "sp1",
        space: host.spaces[0],
        title: "Add a timezone picker and CSV export to the usage chart ".repeat(2),
        projectName: "dashboard",
        machine: "gpu-box",
        machineLabel: "gpu-box",
        branch,
        agent: { name: "claude" },
        badge: { id: "idle" },
        pinned: true,
        trackedPrs: [
          { repo: "github.com/org/repo", branch, number: 906, state: "OPEN", additions: 12, deletions: 3 },
          { repo: "github.com/org/repo", branch, number: 899, state: "MERGED" },
        ],
        children: { total: 4, working: 2 },
        lastActivityAt: Date.now() - 60_000,
      };
      const card = (item, over = {}, sec = "active") =>
        view.rowNodeFor(core.C(), item, sec, { ...core.getSettings(), ...over }, "tb1", Date.now());
      const height = (item, over, sec) => nodeProps(drv.findById(card(item, over, sec), "th-item-tx").node).h;
      // A listed title that wraps gives every card its second title line.
      host.spaces[0].tabs.find((tab) => tab.id === "tb1").name = base.title;
      const at = (width) => {
        view.viewW = width;
        view.render(cx);
        return height(base);
      };

      // Boundaries hold for 10px past the width a tier was entered at.
      assert.equal(at(0), 92, "An unmeasured sidebar uses the default layout");
      assert.deepEqual([312, 300, 299, 305, 309, 310].map(at), [92, 92, 110, 110, 110, 92]);
      assert.deepEqual([399, 400, 395, 390, 389, 395].map(at), [92, 73, 73, 73, 92, 92]);
      assert.deepEqual([248, 440, 248].map(at), [110, 73, 110], "A jump skips the layout between");

      // A few pixels too much cut the title; they do not make every card taller.
      const tab1 = host.spaces[0].tabs.find((tab) => tab.id === "tb1");
      tab1.name = "Move Terraform state to the shared bucket";
      assert.equal(at(312), 73);
      tab1.name = `${tab1.name} soon`;
      assert.equal(at(312), 92);
      tab1.name = base.title;

      // A drag reports every pixel; the switch lands on the boundary, not on the next 8px redraw.
      const drag = (width) => {
        const root = drv.findById(view.render(cx), "keep-sidebar-root").node;
        nodeHandler(root, "size_change")({ width, height: 900 }, cx);
        return height(base);
      };
      const switches = (from, to) => {
        const step = Math.sign(to - from);
        const out = [];
        let prev = drag(from);
        for (let w = from; w !== to + step; w += step) {
          const h = drag(w);
          if (h !== prev) out.push([w, h]);
          prev = h;
        }
        return out;
      };
      assert.deepEqual(switches(280, 420), [
        [310, 92],
        [400, 73],
      ]);
      assert.deepEqual(switches(420, 280), [
        [389, 92],
        [299, 110],
      ]);

      const variants = [
        base,
        { ...base, branch: null, machine: null, trackedPrs: [], children: null, title: "x" },
        { ...base, pinned: false, badge: { id: "pending_approval" }, statusSince: Date.now() - 720_000 },
        { ...base, promotedBranchTitle: true, untitledSubLabel: "Claude session" },
        { ...base, branch: null, machine: null, isScratch: true, trackedPrs: null, pr: { number: 7, state: "OPEN" } },
      ];
      for (const [width, expected] of [
        [248, 110],
        [312, 92],
        [440, 73],
      ]) {
        at(width);
        for (const item of variants) assert.equal(height(item), expected, `One height for every card at ${width}px`);
        for (const sec of ["working", "settled", "snoozed"]) {
          assert.equal(height(base, { uxCompactShelfRows: false }, sec), expected);
          assert.equal(height(base, {}, sec), 42, "Compact shelves ignore the width");
        }
        assert.equal(height({ ...base, pinned: false }, { uxCompactRows: true }), 42, "Compact lists ignore the width");
        assert.equal(height({ ...base, pinned: false }, { boringSidebarEnabled: true }), 32);
        assert.equal(height(base, { uxCompactRows: true }), expected, "Pins stay full cards in a compact list");
        assert.equal(height(base, { boringSidebarEnabled: true }), 32, "Pins are one-line rows by project");

        const node = card(base);
        const text = drv.collectText(node);
        const title = drv.findById(node, "ra-title-tx");
        const lines = nodeChildren(title.path.at(-3)).map((line) => drv.collectText(line).join(" "));
        assert.equal(lines.length, width === 248 ? 4 : 3);
        assert.ok(lines[0].includes("dashboard") && lines[1] === base.title);
        assert.equal(lines[0].includes("gpu-box"), width !== 248, "The machine moves to its own line when narrow");
        assert.ok(lines.at(-1).includes("#906"));
        if (width === 248) assert.ok(lines[3].includes("gpu-box") && !lines[2].includes("#906"));
        for (const field of [base.title, "dashboard", "gpu-box", "#906", "+1"]) {
          assert.ok(text.includes(field), `${field} shows at ${width}px`);
        }
        assert.ok(
          text.some((v) => v.startsWith(core.t("sidebar.subCount", { n: 4 }))),
          `Sub-threads show at ${width}px`
        );
        assert.ok(
          text.some((v) => v === branch || (/\w…\w/.test(v) && branch.startsWith(v.split("…")[0]))),
          `The branch shows at ${width}px`
        );
        assert.ok([...drv.collectTooltips(card(base)).values()].length > 0);
        const promoted = drv.collectText(card(variants[3]));
        assert.ok(promoted.includes("Claude session") && !promoted.some((v) => v.startsWith("feat/")));
        const scratch = drv.collectText(card(variants[4]));
        assert.ok(scratch.includes("gpu-box") && scratch.includes("#7"));
      }

      // Line totals give way to the branch name.
      const single = { ...base, children: null, trackedPrs: base.trackedPrs.slice(0, 1) };
      at(440);
      const roomy = drv.collectText(card({ ...single, branch: "fix/a" }));
      assert.ok(roomy.includes("+12") && roomy.includes("−3"));
      at(312);
      assert.ok(!drv.collectText(card(single)).includes("+12"));
      for (const width of [248, 312]) {
        at(width);
        const pill = drv.findById(card({ ...base, machine: "prod-ml-training-worker-us-west-2" }), "ra-host-tx").node;
        const cap = Math.max(...nodeChildren(pill).map((n) => nodeProps(n).max_w || 0));
        assert.ok(cap > 0 && cap < (width - 58) / 2, `A long machine name leaves half the line at ${width}px`);
      }
      const branchScratch = drv.collectText(card({ ...single, isScratch: true, branch: "fix/a" }));
      assert.ok(branchScratch.includes("fix/a") && !branchScratch.includes("gpu-box"));

      // The boundary widths follow the UI font.
      host.settings = { ...host.settings, ui_font_size: 18 };
      assert.deepEqual([400, 440, 554, 540, 538].map(at), [150, 124, 97, 97, 124]);
    } finally {
      view.close();
    }
  });

  test("Compact shelf rows name the branch and only a remote machine, at rest and on hover", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { core } = drv;
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      view.render(cx);
      const base = view._motionItems.get("tb1");
      const settings = core.getSettings();
      for (const section of ["working", "snoozed", "settled"]) {
        for (const machine of [null, "build-linux-02"]) {
          for (const hovered of [null, "tb1"]) {
            view.hoveredRow = hovered;
            const item = {
              ...base,
              pinned: false,
              machine,
              branch: "main",
              settled: section === "settled",
              snoozedActive: section === "snoozed",
              children: null,
            };
            const row = view.rowNodeFor(core.C(), item, section, settings, "tb1", Date.now());
            const harnesses = [];
            walkTree(row, (node) => {
              const src = nodeProps(node)?.src;
              if (src?.includes("harness-")) harnesses.push(src);
            });
            assert.equal(harnesses.length, 1, `${section} has one harness badge over the project`);
            const texts = drv.collectText(row);
            assert.ok(texts.includes("main"), `${section} names the branch`);
            assert.equal(texts.includes("build-linux-02"), machine !== null);
            assert.ok(!texts.includes(core.t("common.thisComputer")), `${section} leaves the local machine out`);
            assert.equal(nodeProps(drv.findById(row, "th-item-tb1").node).h, 42);
          }
        }
      }
    } finally {
      view.close();
    }
  });

  test("3-(4): keep-sidebar search, filter popup, hover rail, collapsible shelves & dock layout", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      resetLayout,
      mkSessionView,
      mountView,
      core,
      collectIds,
      findById,
      collectTooltips,
      clickElement,
      hoverElement,
      pressKey,
      assertPopupToggleBothOrders,
    } = drv;
    drv.seedWorkspace();
    // --- (4) keep-sidebar: search filter + escape + submit, filter popup toggle, add proj/thread (non-modal), hover row, collapsible sections ---
    {
      const { view, cx } = mountView("keep-sidebar");
      // QA-F3-01: mountView("keep-sidebar") initializes all press-state fields to null
      assert.strictEqual(view._filterPress, null, "keep-sidebar initializes _filterPress to null");
      assert.strictEqual(view._snoozePress, null, "keep-sidebar initializes _snoozePress to null");
      assert.strictEqual(view._projMenuPress, null, "keep-sidebar initializes _projMenuPress to null");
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
        initIds.includes("sec-hdr-working") &&
          initIds.includes("sec-hdr-snoozed") &&
          initIds.includes("sec-hdr-settled")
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
        // SSOT highlight check: settled/snoozed completed rows must NOT get done/doneSurface highlights
        const settledVisuals = view.rowSelectionVisuals(
          core.C(),
          {
            settled: true,
            snoozedActive: false,
            archived: false,
            unread: true,
            effectiveActivity: "completed",
            primaryAttention: null,
          },
          core.getSettings(),
          false
        );
        assert.equal(settledVisuals.bg, "#00000000", "Settled completed row never gets attention background highlight");
        const openThreadLine = (uxSelectionStyle) => {
          const v = view.rowSelectionVisuals(
            core.C(),
            { tabId: "open", primaryAttention: null },
            { ...core.getSettings(), ...(uxSelectionStyle ? { uxSelectionStyle } : {}) },
            true
          );
          assert.equal(v.bg, core.C().selected);
          return [v.railColor, v.borderTopColor];
        };
        assert.deepEqual(openThreadLine(), ["#00000000", null], "By default the open thread is marked by fill only");
        assert.deepEqual(openThreadLine("rail"), [core.C().selRail, null], "A stored Bar choice still draws the bar");
        assert.deepEqual(openThreadLine("ring"), [core.C().focusBorder, core.C().focusBorder]);

        // SSOT Defect #1 regression: Read completed rows (active, pinned, child-done rollup) must NEVER enter
        // NEEDS ATTENTION or show ra-attn-stl-*, while failed and plan_ready DO enter NEEDS ATTENTION.
        const savedTab1 = { ...host.spaces[0].tabs[0] };
        const savedTerm1 = { ...host.terminals[0] };
        const savedPane1 = { ...host.panes[0] };
        const savedAg1 = { ...host.agents[0] };
        const savedTb1Sess = core.getState().sessions.tb1 ? { ...core.getState().sessions.tb1 } : null;
        try {
          core.updateSettings({ uxGroupAttention: true, uxHighlightNeedsYou: true });
          host.spaces[0].tabs[0].status = "done";
          host.terminals[0].status = "done";
          host.panes[0].status = "done";
          host.agents[0].status = "done";
          core.mutateState((d) => {
            d.sessions.tb1 = mkSessionView({
              ...(d.sessions.tb1 || { id: "tb1", spaceId: "sp1" }),
              ownActivity: "completed",
              effectiveActivity: "completed",
              unread: false,
              primaryAttention: null,
              shelf: "active",
            });
          });
          const readTree = getTree();
          const readIds = collectIds(readTree);
          assert.ok(!readIds.includes("sec-hdr-attn"), "Read completed active thread does NOT trigger NEEDS ATTENTION");
          assert.ok(
            !readIds.includes("ra-attn-stl-tb1"),
            "Read completed active thread never renders unread Settle pill"
          );

          // Pinned read completed stays off NEEDS ATTENTION
          core.mutateState((d) => {
            d.sessions.tb1 = mkSessionView({
              ...d.sessions.tb1,
              shelf: "pinned",
              pinnedAt: Date.now() - 1000,
              unread: false,
              primaryAttention: null,
            });
          });
          assert.ok(!collectIds(getTree()).includes("sec-hdr-attn"), "Pinned read completed stays in Pinned");

          // Failed & plan_ready DO elevate to NEEDS ATTENTION with proper highlight tones
          core.mutateState((d) => {
            d.sessions.tb1 = mkSessionView({
              ...d.sessions.tb1,
              shelf: "active",
              pinnedAt: null,
              ownActivity: "failed",
              effectiveActivity: "failed",
              primaryAttention: { kind: "failed", source: "self", urgencyRank: 4, elevatesInActive: true },
            });
          });
          const failIds = collectIds(getTree());
          assert.ok(failIds.includes("sec-hdr-attn"), "Failed session enters NEEDS ATTENTION");
          assert.ok(!failIds.includes("ra-attn-stl-tb1"), "Failed session does not render green Settle pill");
        } finally {
          host.spaces[0].tabs[0] = savedTab1;
          host.terminals[0] = savedTerm1;
          host.panes[0] = savedPane1;
          host.agents[0] = savedAg1;
          core.updateSettings({ uxHighlightNeedsYou: false });
          core.mutateState((d) => {
            if (savedTb1Sess) d.sessions.tb1 = savedTb1Sess;
          });
        }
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

      const firstCard = findById(getTree(), "th-item-tb1").node;
      const firstText = drv.collectText(firstCard);
      assert.deepEqual(
        [firstText.indexOf("alpha"), firstText.findIndex((v) => v.includes("Active"))].map((i) => i >= 0),
        [true, true]
      );
      assert.ok(
        firstText.indexOf("alpha") < firstText.findIndex((v) => v.includes("Active")),
        "The project line leads, then the task title"
      );
      const activeH = nodeProps(firstCard).h;
      const title = findById(firstCard, "ra-title-tb1").node;
      assert.equal(nodeProps(title).text_size, core.UI.fsBody, "Full-card title matches the body role");
      assert.ok(nodeProps(title).text_size > core.UI.fsMeta, "The session title is larger than the metadata");
      assert.equal(nodeProps(title).line_height, "19px", "GPUI treats numeric line heights as font multipliers");
      assert.equal(activeH, 73);
      assert.ok(!Object.hasOwn(nodeProps(title), "font_medium"), "Selecting a read thread does not reflow its title");
      // Verify bottom shelf compact row title steps down to fsSub
      const shelfRow = findById(getTree(), "th-item-tb2").node;
      const collectTextSizes = (root) => {
        const out = [];
        walkTree(root, (n) => {
          const sz = nodeProps(n)?.text_size;
          if (typeof sz === "number" && nodeChildren(n).some((c) => typeof c === "string")) {
            out.push(sz);
          }
        });
        return out;
      };
      assert.ok(
        collectTextSizes(shelfRow).includes(core.UI.fsSub),
        "Docked shelf compact row title uses fsSub to recede beneath inbox cards"
      );
      // Verify unselected, non-attention card title uses medium weight and unified fsMeta row
      const unselectedItem = {
        tabId: "tb-unsel",
        spaceId: "sp1",
        space: host.spaces[0],
        title: "Plain task title",
        projectName: "alpha",
        branch: "main",
        agent: { name: "claude" },
        badge: { id: "idle" },
        trackedPrs: [],
        lastActivityAt: Date.now() - 60_000,
        pinned: false,
        settled: false,
      };
      const unselectedCard = view.rowNodeFor(core.C(), unselectedItem, "active", core.getSettings(), "tb1", Date.now());
      const unselTitle = findById(unselectedCard, "ra-title-tb-unsel").node;
      assert.ok(
        !Object.hasOwn(nodeProps(unselTitle), "font_semibold"),
        "Unselected non-attention title avoids semibold"
      );
      // Hover actions end the branch line: the status, the project and the title stay where they are.
      const busyItem = {
        ...unselectedItem,
        machine: "gpu-box",
        pinned: true,
        trackedPrs: [{ repo: "github.com/org/repo", branch: "main", number: 42, state: "OPEN" }],
      };
      const dormantUntil = Date.now() + 3_600_000;
      const cardCases = [
        ["active", busyItem, "ra-pin-tb-unsel", {}],
        ["working", busyItem, "ra-pin-tb-unsel", { uxCompactShelfRows: false }],
        ["settled", { ...busyItem, settled: true }, "ra-unstl-tb-unsel", { uxCompactShelfRows: false }],
        ["snoozed", { ...busyItem, snoozedUntil: dormantUntil }, "ra-wake-tb-unsel", { uxCompactShelfRows: false }],
        ["attn", { ...busyItem, badge: { id: "pending_approval" } }, "ra-pin-tb-unsel", {}],
        ["active", { ...busyItem, children: { total: 2, attention: 1 } }, "ra-pin-tb-unsel", {}],
        ["active", { ...busyItem, children: { total: 2, failed: 1 } }, "ra-pin-tb-unsel", {}],
      ];
      const prevViewW = view.viewW;
      const prevHovered = view.hoveredRow;
      for (const width of [240, 312, 440]) {
        view.viewW = width;
        for (const [sec, item, actionId, overrides] of cardCases) {
          const settings = { ...core.getSettings(), ...overrides };
          const now = Date.now();
          const draw = (hovered) => {
            view.hoveredRow = hovered;
            return view.rowNodeFor(core.C(), item, sec, settings, "tb1", now);
          };
          const rest = draw(null);
          const hovered = draw("tb-unsel");
          const hoveredText = drv.collectText(hovered);
          const lost = drv.collectText(rest).filter((text) => !hoveredText.includes(text));
          assert.deepEqual(
            lost.filter((text) => text !== item.branch && !text.startsWith("2 sub")),
            [],
            `${sec} card at ${width}px gives up only the branch line's room on hover`
          );
          assert.ok(!collectIds(rest).includes(actionId), `${sec} card shows no actions at rest`);
          const { path } = findById(hovered, actionId);
          assert.ok(path.length > 0, `${sec} card shows its own actions`);
          const branchLine = path.findLast((n) => drv.collectText(n).length > 0);
          assert.ok(
            !collectIds(branchLine).includes("ra-title-tb-unsel") && !drv.collectText(branchLine).includes("alpha"),
            `${sec} card actions share neither the title's line nor the project's`
          );
        }
      }
      view.viewW = prevViewW;
      view.hoveredRow = prevHovered;
      const metaSizes = collectTextSizes(unselectedCard).filter((sz) => sz !== core.UI.fsBody);
      assert.ok(
        metaSizes.length > 0 && metaSizes.every((sz) => sz === core.UI.fsMeta),
        "Card metadata row uses fsMeta"
      );
      const tab = host.spaces[0].tabs.find((tab) => tab.id === "tb1");
      const original = tab.name;
      tab.name = "테스트 제목 ".repeat(12);
      assert.ok(nodeProps(findById(getTree(), "th-item-tb1").node).h > activeH, "A title that wraps gets its line");
      tab.name = original;
      view.viewW = 312;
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
        nodeProps(findById(getTree(), "th-item-tb-2l").node).h,
        activeH,
        "Bare non-git and metadata-rich threads have the same height"
      );
      host.spaces = prevSpaces;
      host.panes = prevPanes;
      host.terminals = prevTerms;

      // Grouping mode toggle via footer chip (Inbox <-> By Project) -> pg-hdr-* & pg-new-* & pg-rm-*
      const alphaKey = core.getAllProjects().find((p) => p.name === "alpha").key;
      clickElement(getTree(), "sb-footer-mode-projects");
      assert.equal(core.getSettings().boringSidebarEnabled, true, "sb-footer-mode switches to By Project mode");
      const prePgOv = host.overlays.length;
      assert.ok(!collectIds(getTree()).includes(`pg-new-${alphaKey}`), "Project buttons show under the pointer only");
      nodeHandler(findById(getTree(), `pg-row-${alphaKey}`).node, "hover")(true, cx);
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
      const iconCount = (id) => {
        let svgs = 0;
        walkTree(findById(getTree(), id).node, (n) => {
          if (nodeProps(n)?.src) svgs++;
        });
        return svgs;
      };
      assert.equal(iconCount(`pg-chevron-${alphaKey}`), 1, "Only the arrow folds; the tile belongs to the name");
      clickElement(getTree(), `pg-hdr-${alphaKey}`); // project header opens Project Home
      assert.equal(core.isProjectHomeOpen(), true, "pg-hdr opens Project Home in By Project mode");
      core.closeProjectHome();
      clickElement(getTree(), "sb-footer-mode-inbox");
      assert.equal(core.getSettings().boringSidebarEnabled, false, "sb-footer-mode toggles back to Inbox");

      // Search typing + Escape chain: (1) closes open popup if any -> (2) clears search -> (3) focuses terminal pane
      view.search.set_value("Active");
      view.search.emit("change", {}, cx);
      let sTree = getTree();
      assert.ok(collectIds(sTree).includes("sb-search-wrap-clear"));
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
      const stripTree = getTree();
      assert.equal(
        nodeProps(findById(stripTree, "sb-toast-strip")?.node)?.h,
        core.UI.dlgFootH,
        "undo strip uses the overlay bar height"
      );
      assert.ok(
        "h_full" in (nodeProps(findById(stripTree, "sb-toast-undo")?.node) || {}),
        "undo button is flush: it fills the strip height"
      );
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
      assert.equal(typeof nodeHandler(sbRoot, "size_change"), "function", "keep-sidebar-root wires on_size_change");
      nodeHandler(sbRoot, "size_change")({ width: 230, height: 600 }, cx);
      assert.equal(view.viewH, 600, "keep-sidebar records viewH from size_change");
      const defBotTree = getTree();
      const defBot = findById(defBotTree, "sb-bottom-shelves").node;
      const defWorkBody = findById(defBotTree, "sb-shelf-body-working").node;
      const defSnzBody = findById(defBotTree, "sb-shelf-body-snoozed").node;
      const defSetBody = findById(defBotTree, "sb-shelf-body-settled").node;
      assert.equal(nodeProps(defBot)?.h, undefined, "sb-bottom-shelves auto-sizes for 1:1 lockstep motion");
      const workingH = nodeProps(findById(defWorkBody, "th-item-tb2").node).h;
      assert.equal(nodeProps(defWorkBody)?.h, workingH, "Working shelf hugs its only row");
      assert.equal(nodeProps(defSnzBody)?.h, 0, "Collapsed sb-shelf-body-snoozed stays mounted at h=0");
      assert.equal(nodeProps(defSetBody)?.h, 0, "Collapsed sb-shelf-body-settled stays mounted at h=0");
      assert.equal(
        "overflow_y_scroll" in (nodeProps(defWorkBody) || {}),
        false,
        "Fitting sb-shelf-body-working omits overflow_y_scroll"
      );
      {
        // A fitting shelf follows the measured edge rather than leaving a fractional hairline.
        const physical = Math.round(workingH * 1.1);
        const savedZoom = host.settings.zoom;
        host.settings.zoom = 1.1;
        try {
          const content = findById(defBotTree, "sb-shelf-content-working").node;
          nodeHandler(content, "size_change")({ width: 230, height: physical }, cx);
          const measuredBody = findById(getTree(), "sb-shelf-body-working").node;
          assert.ok(
            Math.abs(nodeProps(measuredBody)?.h - physical / 1.1) < 1e-9,
            "fitting shelf takes its measured height"
          );
        } finally {
          host.settings.zoom = savedZoom;
          nodeHandler(findById(getTree(), "sb-shelf-content-working").node, "size_change")(
            { width: 230, height: workingH },
            cx
          );
        }
      }
      clickElement(getTree(), "sec-hdr-working");
      const snugTree = getTree();
      const snugWorkBody = findById(snugTree, "sb-shelf-body-working").node;
      const snugWorkContent = findById(snugTree, "sb-shelf-content-working").node;
      assert.equal(nodeProps(snugWorkBody)?.h, 0, "Collapsed shelf keeps sb-shelf-body-working mounted at h=0");
      assert.equal(nodeProps(snugWorkContent)?.opacity, 0, "Collapsed shelf fades content to opacity 0");
      // A shut shelf lays out empty; that height is not its rows', so reopening still opens to them.
      nodeHandler(snugWorkContent, "size_change")({ width: 230, height: 0 }, cx);
      clickElement(getTree(), "sec-hdr-working");
      assert.equal(
        nodeProps(findById(getTree(), "sb-shelf-body-working").node)?.h,
        workingH,
        "reopened shelf opens to its rows, not the empty height it had while shut"
      );
      clickElement(getTree(), "sec-hdr-working");

      // Large cards make both shelves overflow even on the tall viewport below.
      core.updateSettings({ uxCompactShelfRows: false });
      // Uncapped (>280px) expansion + water-filling + per-shelf independent scrollbars + top area never shrinks
      const prevSpWork = [...host.spaces[0].tabs];
      const prevPnWork = [...host.panes];
      const prevTmWork = [...host.terminals];
      const prevAgWork = [...host.agents];
      const addedThreadIds = [];
      try {
        const now = Date.now();
        // Add five more Working threads.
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
        // Add eleven more Settled threads to exercise the show-more limit.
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

        nodeHandler(sbRoot, "size_change")({ width: 280, height: 900 }, cx);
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
          (core.UI.sectionHeadH + 4) * 3 +
          (nodeProps(expWorkBody)?.h || 0) +
          (nodeProps(expSnzBody)?.h || 0) +
          (nodeProps(expSetBody)?.h || 0);
        assert.equal(
          expTotalH,
          900 - core.UI.barH - core.UI.statusH - nodeProps(findById(expTree, "th-item-tb1").node).h,
          "Uncapped expanded bottom shelves take the space left under the head, footer and one card at a 900px viewport"
        );
        assert.equal(
          "overflow_y_scroll" in (nodeProps(expBot) || {}),
          false,
          "sb-bottom-shelves outer container has no shared scrollbar"
        );
        assert.equal(
          nodeProps(expSnzBody)?.h,
          nodeProps(findById(expTree, "th-item-tb1").node).h,
          "One snoozed row occupies the same space as a visible active row"
        );
        assert.equal(
          "overflow_y_scroll" in (nodeProps(expSnzBody) || {}),
          false,
          "Fitting sb-shelf-body-snoozed omits overflow_y_scroll"
        );
        assert.ok(
          Math.abs(nodeProps(expWorkBody).h - nodeProps(expSetBody).h) <= 1,
          "Expanded shelves split the remaining space evenly"
        );
        assert.ok(
          "overflow_y_scroll" in (nodeProps(expWorkBody) || {}),
          "sb-shelf-body-working enables independent vertical scrollbar"
        );
        assert.ok(
          "overflow_y_scroll" in (nodeProps(expSetBody) || {}),
          "sb-shelf-body-settled enables independent vertical scrollbar"
        );

        // When top area fills the viewport, Adaptive Dock (1-A) grants bottom shelves up to 60% while protecting top 35%/168px
        nodeHandler(sbRoot, "size_change")({ width: 280, height: 600 }, cx);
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
          host.panes.push({
            pane: pid,
            tab: tid,
            terminal: termId,
            status: "idle",
            cwd: "/tmp/alpha",
            program: "claude",
          });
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
          (core.UI.sectionHeadH + 4) * 3 +
          (nodeProps(fullWorkBody)?.h || 0) +
          (nodeProps(fullSnzBody)?.h || 0) +
          (nodeProps(fullSetBody)?.h || 0);
        const availAt600 = 600 - (core.UI.barH + core.UI.statusH);
        assert.ok(nodeProps(fullWorkBody)?.h > 0, "Expanded Working stays visible instead of 0px when top overflows");
        assert.ok(nodeProps(fullSnzBody)?.h > 0, "Expanded Snoozed stays visible when top overflows");
        assert.ok(nodeProps(fullSetBody)?.h > 0, "Expanded Settled stays visible when top overflows");
        assert.ok(
          fullBotTotal <= Math.floor(availAt600 * 0.6),
          `Bottom dock (${fullBotTotal}px) respects 60% cap (${Math.floor(availAt600 * 0.6)}px)`
        );
        assert.ok(
          availAt600 - fullBotTotal >= Math.max(168, Math.floor(availAt600 * 0.35)),
          "Protected top list viewport retains at least max(168px, 35%)"
        );
        assert.equal(
          nodeProps(findById(fullTopTree, "sb-bottom-shelves").node).border_color,
          core.C().borderStrong,
          "The shelves' line marks the inbox rows hidden below"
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

      // Live working timer: one tick at the next whole minute, ONLY when working threads exist & sidebar visible;
      // cancels when hidden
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
        assert.equal(view.workTickScheduled, true, "keep-sidebar arms a tick when a working thread exists");
        assert.equal(scheduledWorkTimers.length, 1, "keep-sidebar schedules single-shot working tick");
        assert.ok(
          scheduledWorkTimers[0].ms >= 120 && scheduledWorkTimers[0].ms <= 60_025,
          `Expected a working delay up to the next whole minute, got ${scheduledWorkTimers[0].ms}`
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
        typeof nodeHandler(tb1Row, "mousedown_right"),
        "function",
        "Sidebar row wires right-click context menu"
      );
      const preCmOv = host.overlays.length;
      nodeHandler(tb1Row, "mousedown_right")(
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
  });
  test("3-(14): filter menu, dormant unsettle+resume, #1A sort stability & v0.1.11 regressions", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      makeCx,
      resetLayout,
      seedWorkspace,
      mkSessionView,
      patchSessionView,
      mountView,
      uiMod,
      core,
      modClasses,
      walkTree,
      collectIds,
      findById,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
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
            session: params.unsettle
              ? mkSessionView({ id: "tb3", spaceId: "sp1", shelf: "active", residency: "live" })
              : core.getState().sessions.tb3,
          };
        }
        return { ok: true };
      };
      core.startDaemonSync();
      await flushAsync();
      await flushAsync();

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
        dmIds.includes("dormant-status-strip") && !dmIds.includes("dormant-statusline"),
        "keep-dormant has one bar of its own; the window's status bar is the only one at the bottom"
      );
      let dormantShadow2xl = 0;
      walkTree(dmTree, (n) => {
        if ("shadow_2xl" in (nodeProps(n) || {})) dormantShadow2xl++;
      });
      assert.equal(dormantShadow2xl, 0, "keep-dormant Proposal A renders zero dialog shadow layers");
      assert.ok(
        !dmIds.includes("dormant-delete") &&
          dmIds.includes("dormant-resume-primary") &&
          dmIds.includes("dormant-resume-more"),
        "keep-dormant settled status strip renders one split Resume button; Delete is in the thread menu"
      );
      assert.ok(dmTxt.includes(core.t("dormant.promptHintActive")), "keep-dormant renders shortcut resume hint");
      drv.pressKey(dmTree, "keep-dormant-pane", "down");
      drv.pressKey(dmView.render(dmCx), "keep-dormant-pane", "enter");
      await flushAsync();
      await flushAsync();
      const keepCall = dmResumeRpc.find((c) => c.method === "session.resume");
      assert.ok(keepCall && !keepCall.params.unsettle, "Enter in the arrow's menu resumes and leaves it settled");
      assert.ok(!collectIds(dmView.render(dmCx)).includes("dormant-resume-keep"), "the menu closes with its action");
      // The mock starts no agent, so end this resume by hand before the next one.
      host.shared.set("keep.rpcActionFlight", []);
      core.mutateState((d) => {
        delete d.sessions.tb3.resuming;
      });
      clickElement(dmView.render(dmCx), "dormant-resume-primary");
      await flushAsync();
      await flushAsync();
      assert.ok(
        dmResumeRpc.some(
          (c) => c.method === "session.resume" && c.params?.tab_id === "tb3" && c.params?.unsettle === true
        ),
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
          const topNew1 = collectIds(ordTree1).indexOf("sb-pos-tb-newer-act");
          const topOld1 = collectIds(ordTree1).indexOf("sb-pos-tb-older-act");
          assert.ok(topNew1 >= 0 && topNew1 < topOld1, "Sidebar sorts unsettled awake threads by lastActivityAt desc");
          clickElement(ordTree1, "th-item-tb-older-act");
          await flushAsync();
          sbOrdView._modelCache = null;
          const ordTree2 = sbOrdView.render(sbOrdCx);
          const topNew2 = collectIds(ordTree2).indexOf("sb-pos-tb-newer-act");
          const topOld2 = collectIds(ordTree2).indexOf("sb-pos-tb-older-act");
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
          const topNewUnread = collectIds(ordTreeUnread).indexOf("sb-pos-tb-newer-act");
          const topOldUnread = collectIds(ordTreeUnread).indexOf("sb-pos-tb-older-act");
          assert.ok(
            topNewUnread < topOldUnread,
            "#1A (F-25): unread/completed must NOT jump older thread above newer active thread in Inbox"
          );

          // By Project mode must apply the exact same urgency + lastActivityAt sort
          core.updateSettings({ sidebarProjectGroupingMode: "by_project" });
          sbOrdView._modelCache = null;
          const ordTreeProj = sbOrdView.render(sbOrdCx);
          const topNewProj = collectIds(ordTreeProj).indexOf("sb-pos-tb-newer-act");
          const topOldProj = collectIds(ordTreeProj).indexOf("sb-pos-tb-older-act");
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
          const topNewUrg = collectIds(ordTreeUrg).indexOf("sb-pos-tb-newer-act");
          const topOldUrg = collectIds(ordTreeUrg).indexOf("sb-pos-tb-older-act");
          assert.ok(
            topOldUrg >= 0 && topOldUrg < topNewUrg,
            "#1A (F-25): pending_approval stays promoted in By Project"
          );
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
        cmSleepTxt.includes(core.t("common.resume")),
        "Context menu shows Resume action for settled sleeping thread with finished terminal"
      );
      assert.ok(
        !cmSleepTxt.includes(core.t("common.unload")),
        "Context menu hides Unload action when already sleeping"
      );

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
      await flushAsync();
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

      // Narrow footer, project filter, attention grouping and scratch machine context.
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
        nodeHandler(resumeBtn, "click"),
        undefined,
        "keep-dormant disables resume click while resumingByTab is active"
      );
      assert.ok(
        collectText(resumeBtn).join(" ").includes(core.t("common.resume")),
        "keep-dormant keeps the button's label while resuming"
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
      await flushAsync();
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
      assert.ok(host.closedOverlays.includes(cmResProps.overlay), "cm-mem-* never waits for resumeThread to close");
      await ctxResumeStartedP;
      releaseCtxResume?.();
      await flushAsync();
      await flushAsync();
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
      await flushAsync();
      assert.equal(
        typeof uiMod.syncDefaultTimerProvider()?.after,
        "function",
        "startDaemonSync(cAsync) without timer.after preserves sync View timer.after"
      );
      hdrAsyncView.close?.();

      // 9) keep-context-menu closes before a slow item answers, and never closes a newer overlay when it does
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
      await flushAsync();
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
      const closes = () => host.closedOverlays.filter((id) => id === cmPinProps.overlay).length;
      assert.equal(closes(), 1, "cm-pin closes the menu while its request is still out");
      cmPinView.close?.();
      host.props = { overlay: "ov-cm-newer" };
      releasePinResume?.();
      await flushAsync();
      await flushAsync();
      assert.equal(closes(), 1, "the answer does not close it again");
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
            path.every((el) => nodeProps(el).opacity !== 0),
            `${id} is visible`
          );
          assert.equal(nodeProps(node).aria_selected, true, `${id} is selected`);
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
        assert.equal(nodeProps(findById(tree, `set-pc-fetch-reveal-${alphaKey}`).node).h, 0);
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
  });

  test("Slice A regressions: memo keys (remote effective/v2/fleet/settings outbox/theme/deleted), peer sig, frameHome & safeCloseOverlay", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, uiMod, collectIds, findById, nodeProps: _np, mkSessionView } = drv;
    drv.seedWorkspace();

    // 1) KeepSidebar 3-tier memo & cacheSig invalidation for remoteMachineEffective, remoteV2Peers, fleetSettings, settings.* outbox vs session.* outbox
    {
      const savedSpaces = [...host.spaces];
      const savedPanes = [...host.panes];
      const savedTerms = [...host.terminals];
      const savedAgents = [...host.agents];
      const savedMachines = [...host.machines];
      const savedFocused = { ...host.focused };
      const savedSettings = { ...core.getSettings() };
      const savedState = core.getState();
      const { view, cx } = mountView("keep-sidebar");
      try {
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", status: "connected", layout: "ready" },
        ];
        host.spaces = [
          {
            id: "sp-loc",
            name: "alpha",
            folder: "/tmp/alpha",
            machine: null,
            active: true,
            tabs: [{ id: "tb-loc", index: 1, name: "Local Thread", named: true, active: true, settled: false }],
          },
          {
            id: "sp-rem",
            name: "rem-work",
            folder: "/remote/scratch/task-1",
            machine: "gpu-box",
            active: false,
            tabs: [{ id: "tb-rem", index: 2, name: "Remote Thread", named: true, active: false, settled: false }],
          },
        ];
        host.panes = [
          { pane: "p-loc", tab: "tb-loc", terminal: "t-loc", cwd: "/tmp/alpha", program: "claude" },
          { pane: "p-rem", tab: "tb-rem", terminal: "t-rem", cwd: "/remote/scratch/task-1", program: "claude" },
        ];
        host.terminals = [
          { address: "t-loc", status: "idle", state: "running", turn: 1 },
          { address: "t-rem", status: "idle", state: "running", turn: 1 },
        ];
        host.agents = [];
        host.focused = { space: "sp-loc", tab: "tb-loc", pane: "p-loc" };
        core.mutateState((d) => {
          d.sessions = {
            "tb-loc": mkSessionView({ id: "tb-loc", spaceId: "sp-loc", title: "Local Thread" }),
            "tb-rem": mkSessionView({ id: "tb-rem", spaceId: "sp-rem", title: "Remote Thread" }),
          };
          d.gitCache = {};
        });
        host.shared.set("keep.remoteMachineEffective", { "gpu-box": { scratchBaseDir: "/remote/scratch" } });
        host.shared.delete("keep.remoteV2Peers");
        host.shared.delete("keep.fleetSettings");
        host.shared.delete("keep.rpcOutbox");
        host.shared.delete("keep.pendingDeletedTabs");
        host.shared.delete("keep.localSettingsOverrides");
        core.updateSettings({ scratchBaseDir: "/local/scratch", worktreeBaseDir: "" });

        view.render(cx);
        const remRow0 = view._modelCache.activeRows.find((r) => r.tabId === "tb-rem");
        assert.equal(
          remRow0.isScratch,
          true,
          "remote effective scratchBaseDir marks tb-rem as scratch before remoteV2Peers"
        );

        // 1a) keep.remoteV2Peers flip with no fleet value resets v2 peer to isolated defaults -> rowEpoch must rebuild isScratch=false
        const epochBeforeV2 = view._rowMemo.epoch;
        host.shared.set("keep.remoteV2Peers", { "gpu-box": true });
        view.render(cx);
        assert.notEqual(view._rowMemo.epoch, epochBeforeV2, "keep.remoteV2Peers invalidates rowEpoch");
        assert.equal(
          view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch,
          false,
          "v2 remote peer without fleet value drops effective scratchBaseDir and updates isScratch"
        );

        // 1b) keep.remoteMachineEffective change while remoteV2Peers is cleared -> cacheSig + rowEpoch rebuild isScratch=true
        host.shared.delete("keep.remoteV2Peers");
        host.shared.set("keep.remoteMachineEffective", { "gpu-box": { scratchBaseDir: "/other/scratch" } });
        view.render(cx);
        assert.equal(view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch, false);
        const epochBeforeEff = view._rowMemo.epoch;
        host.shared.set("keep.remoteMachineEffective", { "gpu-box": { scratchBaseDir: "/remote/scratch" } });
        view.render(cx);
        assert.notEqual(view._rowMemo.epoch, epochBeforeEff, "keep.remoteMachineEffective invalidates rowEpoch");
        assert.equal(
          view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch,
          true,
          "keep.remoteMachineEffective scratchBaseDir updates remote row isScratch"
        );

        // 1c) keep.fleetSettings change while local has override -> remote still inherits Fleet -> cacheSig + rowEpoch rebuild
        host.shared.set("keep.remoteV2Peers", { "gpu-box": true });
        host.shared.set("keep.remoteMachineEffective", {});
        host.shared.set("keep.localSettingsOverrides", { scratchBaseDir: "/local/only" });
        core.updateSettings({ scratchBaseDir: "/local/only" });
        view.render(cx);
        assert.equal(
          view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch,
          false,
          "v2 remote without fleet scratchBaseDir is not scratch"
        );
        const epochBeforeFleet = view._rowMemo.epoch;
        host.shared.set("keep.fleetSettings", { scratchBaseDir: "/remote/scratch" });
        view.render(cx);
        assert.notEqual(
          view._rowMemo.epoch,
          epochBeforeFleet,
          "keep.fleetSettings invalidates rowEpoch even with local override"
        );
        assert.equal(
          view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch,
          true,
          "keep.fleetSettings scratchBaseDir updates remote row isScratch"
        );

        // 1d) settings.* outbox updates rowEpoch while session.*/project.* outbox preserves rowEpoch & _rowMemo
        host.shared.set("keep.fleetSettings", {});
        host.shared.delete("keep.rpcOutbox");
        view.render(cx);
        assert.equal(view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch, false);

        const epochBeforeSessionOutbox = view._rowMemo.epoch;
        const cachedLocEntryBefore = view._rowMemo.rows.get("tb-loc");
        assert.ok(cachedLocEntryBefore, "_rowMemo populated for tb-loc");
        host.shared.set("keep.rpcOutbox", [
          {
            id: "out-sess-1",
            method: "session.pin",
            params: { tab_id: "tb-rem" },
            phase: "queued",
            createdAt: Date.now(),
          },
        ]);
        // Force cacheSig miss via unrelated query toggle so rowEpoch is actually evaluated
        core.setUi({ projectFilter: null });
        view.searchQuery = "thread";
        view.render(cx);
        assert.equal(
          view._rowMemo.epoch,
          epochBeforeSessionOutbox,
          "session.* outbox entry must NOT invalidate rowEpoch"
        );
        assert.equal(
          view._rowMemo.rows.get("tb-loc"),
          cachedLocEntryBefore,
          "session.* outbox preserves _rowMemo entries for unaffected tabs"
        );
        view.searchQuery = "";
        view.render(cx);

        const epochBeforeSettingsOutbox = view._rowMemo.epoch;
        host.shared.set("keep.rpcOutbox", [
          {
            id: "out-set-1",
            method: "settings.update",
            params: { machine: "gpu-box", patch: { scratchBaseDir: "/remote/scratch" } },
            phase: "queued",
            createdAt: Date.now(),
          },
        ]);
        view.render(cx);
        assert.notEqual(view._rowMemo.epoch, epochBeforeSettingsOutbox, "settings.* outbox invalidates rowEpoch");
        assert.equal(
          view._modelCache.activeRows.find((r) => r.tabId === "tb-rem").isScratch,
          true,
          "optimistic settings.update outbox for remote machine updates remote row isScratch"
        );
        host.shared.delete("keep.rpcOutbox");
        view.render(cx);

        // 1e) worktreeBaseDir / scratchBaseDir / machineSettings in s invalidate cacheSig (even with empty outbox)
        const baseSettings = { ...core.getSettings() };
        host.shared.set("keep.settings", { ...baseSettings, worktreeBaseDir: "/tmp/wt-a" });
        view.render(cx);
        const cacheBeforeWorktreeBase = view._modelCache;
        host.shared.set("keep.settings", { ...baseSettings, worktreeBaseDir: "/tmp/wt-custom" });
        view.render(cx);
        assert.notEqual(view._modelCache, cacheBeforeWorktreeBase, "s.worktreeBaseDir invalidates _modelCache");

        const cacheBeforeScratchBase = view._modelCache;
        host.shared.set("keep.settings", {
          ...baseSettings,
          worktreeBaseDir: "/tmp/wt-custom",
          scratchBaseDir: "/tmp/scratch-custom",
        });
        view.render(cx);
        assert.notEqual(view._modelCache, cacheBeforeScratchBase, "s.scratchBaseDir invalidates _modelCache");

        const cacheBeforeMachineSet = view._modelCache;
        host.shared.set("keep.settings", {
          ...baseSettings,
          worktreeBaseDir: "/tmp/wt-custom",
          scratchBaseDir: "/tmp/scratch-custom",
          machineSettings: { "gpu-box": { scratchBaseDir: "/remote/other" } },
        });
        view.render(cx);
        assert.notEqual(view._modelCache, cacheBeforeMachineSet, "s.machineSettings invalidates _modelCache");

        // 1f) Same-polarity theme switch (isDark stays true, palette reference changes) invalidates _modelCache & rowEpoch
        const themeObj = uiMod.frameTheme();
        const prevAccent = Object.hasOwn(themeObj, "accent") ? themeObj.accent : undefined;
        try {
          themeObj.accent = "#3b82f6";
          view.render(cx);
          const modelThemeA = view._modelCache;
          const epochThemeA = view._rowMemo.epoch;
          assert.ok(modelThemeA.palette, "SidebarModelCache stores palette reference");

          themeObj.accent = "#ef4444";
          view.render(cx);
          assert.notEqual(view._modelCache, modelThemeA, "Same-polarity theme switch invalidates _modelCache");
          assert.notEqual(view._modelCache.palette, modelThemeA.palette, "Palette reference updates on theme switch");
          assert.notEqual(view._rowMemo.epoch, epochThemeA, "Same-polarity theme switch invalidates rowEpoch");
        } finally {
          if (prevAccent === undefined) delete themeObj.accent;
          else themeObj.accent = prevAccent;
        }

        // 1g) keep.pendingDeletedTabs shared change invalidates _modelCache and hides deleted tab
        const treeBeforeDel = view.render(cx);
        assert.ok(collectIds(treeBeforeDel).includes("th-item-tb-rem"), "Remote tab visible before pending deletion");
        const cacheBeforeDel = view._modelCache;
        host.shared.set("keep.pendingDeletedTabs", { "tb-rem": true });
        const treeAfterDel = view.render(cx);
        assert.notEqual(view._modelCache, cacheBeforeDel, "keep.pendingDeletedTabs invalidates _modelCache");
        assert.ok(!collectIds(treeAfterDel).includes("th-item-tb-rem"), "Pending deleted tab disappears immediately");
        host.shared.delete("keep.pendingDeletedTabs");
      } finally {
        view.close?.();
        host.shared.delete("keep.remoteMachineEffective");
        host.shared.delete("keep.remoteV2Peers");
        host.shared.delete("keep.fleetSettings");
        host.shared.delete("keep.rpcOutbox");
        host.shared.delete("keep.pendingDeletedTabs");
        host.shared.delete("keep.localSettingsOverrides");
        host.spaces = savedSpaces;
        host.panes = savedPanes;
        host.terminals = savedTerms;
        host.agents = savedAgents;
        host.machines = savedMachines;
        host.focused = savedFocused;
        core.updateSettings(savedSettings);
        core.mutateState((d) => Object.assign(d, savedState));
      }
    }

    // 2) daemonPeersSignature in KeepSidebar and KeepHeader (name & error_code transitions)
    {
      assert.equal(typeof core.daemonPeersSignature, "function", "core exports daemonPeersSignature");
      const sig1 = core.daemonPeersSignature([
        { core_id: "c1", name: "box-a", state: "offline", error_code: "", protocol_mismatch: false },
      ]);
      const sig2 = core.daemonPeersSignature([
        { core_id: "c1", name: "box-b", state: "offline", error_code: "", protocol_mismatch: false },
      ]);
      const sig3 = core.daemonPeersSignature([
        { core_id: "c1", name: "box-a", state: "offline", error_code: "not_installed", protocol_mismatch: false },
      ]);
      assert.notEqual(sig1, sig2, "daemonPeersSignature includes peer.name");
      assert.notEqual(sig1, sig3, "daemonPeersSignature includes peer.error_code");

      const prevPeers = host.shared.get("keep.daemonPeers");
      const prevBannerId = globalThis.__keepBannerOverlayId;
      const prevBannerSig = globalThis.__keepLastBannerOverlaySig;
      const { view: sbView, cx: sbCx } = mountView("keep-sidebar");
      const { view: hdView, cx: hdCx } = mountView("keep-header");
      try {
        host.shared.set("keep.daemonPeers", [
          { core_id: "c1", name: "box-a", state: "connected", error_code: "", protocol_mismatch: false },
        ]);
        sbView.render(sbCx);
        hdView.render(hdCx);
        const sbCache0 = sbView._modelCache;
        const hdSyncSig0 = hdView._lastSyncSig;
        const ovCount0 = host.overlays.length;

        // Change error_code only (same core_id/state/protocol_mismatch)
        host.shared.set("keep.daemonPeers", [
          { core_id: "c1", name: "box-a", state: "connected", error_code: "not_installed", protocol_mismatch: false },
        ]);
        sbView.render(sbCx);
        hdView.render(hdCx);
        assert.notEqual(
          sbView._modelCache,
          sbCache0,
          "KeepSidebar invalidates _modelCache when peer.error_code changes"
        );
        assert.notEqual(
          hdView._lastSyncSig,
          hdSyncSig0,
          "KeepHeader invalidates _lastSyncSig when peer.error_code changes"
        );
        assert.equal(
          host.overlays.length,
          ovCount0 + 1,
          "KeepHeader opens keep-banner when peer.error_code becomes not_installed"
        );
        assert.equal(host.overlays.at(-1).spec.mod, "keep-banner");

        // Change name only (same core_id/state/error_code/protocol_mismatch)
        const sbCache1 = sbView._modelCache;
        const hdSyncSig1 = hdView._lastSyncSig;
        host.shared.set("keep.daemonPeers", [
          { core_id: "c1", name: "box-b", state: "connected", error_code: "not_installed", protocol_mismatch: false },
        ]);
        sbView.render(sbCx);
        hdView.render(hdCx);
        assert.notEqual(sbView._modelCache, sbCache1, "KeepSidebar invalidates _modelCache when peer.name changes");
        assert.notEqual(hdView._lastSyncSig, hdSyncSig1, "KeepHeader invalidates _lastSyncSig when peer.name changes");
        assert.equal(host.overlays.length, ovCount0 + 2, "KeepHeader updates keep-banner when peer.name changes");
      } finally {
        sbView.close?.();
        hdView.close?.();
        if (prevPeers === undefined) host.shared.delete("keep.daemonPeers");
        else host.shared.set("keep.daemonPeers", prevPeers);
        globalThis.__keepBannerOverlayId = prevBannerId;
        globalThis.__keepLastBannerOverlaySig = prevBannerSig;
      }
    }

    // 3) safeCloseOverlay & frameHome contracts
    {
      assert.equal(typeof core.safeCloseOverlay, "function", "core exports safeCloseOverlay");
      const closedBefore = host.closedOverlays.length;
      assert.equal(core.safeCloseOverlay(null), false, "safeCloseOverlay(null) returns false");
      assert.equal(core.safeCloseOverlay(undefined), false, "safeCloseOverlay(undefined) returns false");
      assert.equal(core.safeCloseOverlay(""), false, "safeCloseOverlay('') returns false");
      assert.equal(core.safeCloseOverlay({ id: "x" }), false, "safeCloseOverlay(object) returns false");
      assert.equal(host.closedOverlays.length, closedBefore, "safeCloseOverlay skips closeOverlay for invalid IDs");

      core.closePopupAction({ overlay: "" }, "action");
      core.closePopupAction({ overlay: null }, "action");
      assert.equal(host.closedOverlays.length, closedBefore, "closePopupAction ignores empty/null overlay IDs");

      assert.equal(core.safeCloseOverlay("ov-safe-1"), true, "safeCloseOverlay(valid) returns true");
      assert.equal(host.closedOverlays.at(-1), "ov-safe-1", "safeCloseOverlay calls closeOverlay with valid ID");

      assert.equal(typeof core.frameHome, "function", "core exports frameHome");
      let homeCalls = 0;
      const origHomeDesc = Object.getOwnPropertyDescriptor(host, "home");
      const origHomeVal = host.home;
      Object.defineProperty(host, "home", {
        configurable: true,
        enumerable: true,
        get() {
          homeCalls++;
          return origHomeVal;
        },
      });
      try {
        core.withFrameSnapshot(() => {
          assert.equal(core.frameHome(), origHomeVal);
          assert.equal(core.frameHome(), origHomeVal);
          assert.equal(core.frameHome(), origHomeVal);
        });
        assert.equal(homeCalls, 1, "frameHome pins host.home to <= 1 FFI read per frame");
      } finally {
        if (origHomeDesc) Object.defineProperty(host, "home", origHomeDesc);
      }
    }
  });

  test("Shelf rows lead with their icon, end at one edge and never repeat it as a dot", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, findById, patchSessionView } = drv;
    const { view, cx } = drv.mountView("keep-sidebar");
    const c = core.C();
    try {
      core.updateSettings({ uxCompactRows: true, boringSidebarEnabled: false, uxGroupAttention: false });
      const now = Date.now();
      const patch = (id, over) =>
        core.mutateState((d) => {
          d.sessions[id] = patchSessionView(d.sessions[id], over);
        });
      core.mutateState((d) => {
        d.ui.collapsedSections = { working: false, snoozed: false, settled: false };
      });
      patch("tb1", {
        shelf: "active",
        ownActivity: "pending_approval",
        effectiveActivity: "pending_approval",
        isOwnBlocked: true,
      });
      patch("tb2", {
        shelf: "working",
        ownActivity: "working",
        effectiveActivity: "working",
        isWorkingEffective: true,
        workingSince: now - 600_000,
      });
      patch("tb3", { shelf: "settled", settledAt: now - 180_000, residency: "live", unloadedAt: null });
      patch("tb4", { shelf: "snoozed", snoozedUntil: now + 3_600_000, residency: "live", unloadedAt: null });

      /** The icons and times of a row in reading order, and whether it carries a status dot. */
      const read = (id) => {
        const marks = [];
        let dot = false;
        let name = "";
        let title = null;
        walkTree(findById(view.render(cx), `th-item-${id}`).node, (n) => {
          const p = nodeProps(n);
          if (p?.w === 6 && p?.h === 6 && "rounded_full" in p) dot = true;
          const icon = /(spinner|moon|tray-down|alarm-clock)\.svg$/.exec(p?.src || "")?.[1];
          const text = nodeChildren(n).find((ch) => typeof ch === "string");
          if (icon) marks.push([icon, p.text_color]);
          else if (p?.text_size === core.UI.fsMeta && /\d/.test(text || "")) marks.push(["time", p.text_color]);
          else if (p?.text_size === core.UI.fsSub && text) [name, title] = [text, p.text_color];
        });
        return { marks, dot, name, title };
      };
      assert.ok(read("tb1").dot, "A compact inbox row marks its state on the icon");
      const working = read("tb2");
      assert.deepEqual(working.marks, [
        ["spinner", c.working],
        ["time", c.working],
      ]);
      assert.equal(working.title, c.muted, "Only the title recedes");
      assert.ok(!working.dot);
      assert.deepEqual(read("tb4").marks, [
        ["alarm-clock", c.dim],
        ["time", c.dim],
      ]);
      patch("tb4", { residency: "unloaded", unloadedAt: now - 30_000 });
      const asleep = read("tb4");
      assert.deepEqual(asleep.marks, [
        ["moon", c.dim],
        ["time", c.dim],
      ]);
      assert.ok(!asleep.dot);
      assert.deepEqual(
        read("tb3").marks.map(([kind]) => kind),
        ["tray-down", "time"],
        "A settled row awake says that it is settled"
      );
      const active = core.formatSinceAge(core.getState().sessions.tb3.lastActivityAt, "relative", now);
      const tips = [];
      walkTree(findById(view.render(cx), "th-item-tb3").node, (n) => {
        if (!nodeProps(n)?.src && nodeTooltip(n)) tips.push(nodeTooltip(n));
      });
      assert.ok(
        tips.some(
          (tip) => tip.startsWith(read("tb3").name) && tip.includes(core.t("sidebar.lastActivity", { age: active }))
        )
      );
      core.updateSettings({ uxCompactShelfRows: false });
      assert.deepEqual(read("tb4").marks, asleep.marks, "Full shelf cards use the same order and tones");
    } finally {
      view.close();
    }
  });

  test("A shelved thread shows its sleep under the shelf's title and the shelf anywhere else", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core } = drv;
    const now = drv.now();
    const icon = (item, grouped) => {
      const status = core.resolveThreadStatus({ tabId: "tx", ...item }, { now, age: "3m", grouped });
      return [status.icon, status.label];
    };
    const { settle, snooze, sleep } = core.ACTION_ICON;
    const settled = { settled: true };
    const snoozed = { snoozedActive: true, snoozedUntil: now + 3_600_000 };
    const asleep = { isUnloaded: true, badge: { id: "sleeping" } };
    const wakes = core.formatWakeIn(3_600_000);
    assert.deepEqual(icon(settled, true), [settle, "3m"]);
    assert.deepEqual(icon({ ...settled, ...asleep }, true), [sleep, "3m"]);
    assert.deepEqual(icon({ ...settled, ...asleep }, false), [settle, core.t("shelf.titleSettled")]);
    assert.deepEqual(icon(snoozed, true), [snooze, wakes]);
    assert.deepEqual(icon({ ...snoozed, ...asleep }, true), [sleep, wakes]);
    assert.deepEqual(icon(asleep, false), [sleep, core.t("badge.sleeping")]);
    const dated = { tabId: "tx", settled: true, settledAt: now - 7_200_000, lastActivityAt: now - 86_400_000 };
    const row = core.resolveThreadStatus(dated, { now, age: "1d", grouped: true });
    assert.equal(row.label, "2h", "The age counts from settling");
    const active = core.t("sidebar.lastActivity", { age: core.formatSinceAge(dated.lastActivityAt, "relative", now) });
    assert.equal(row.tooltip, `${core.t("shelf.titleSettled")} · ${active}`);
  });

  test("Search tells shelved threads, the open thread and the picked result apart and marks the match", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, cx, open } = mountList(drv, 3, 900);
    try {
      core.mutateState((d) => {
        d.sessions.r1 = drv.patchSessionView(d.sessions.r1, {
          shelf: "settled",
          settledAt: drv.now(),
          residency: "unloaded",
          unloadedAt: drv.now(),
        });
      });
      open("r2");
      view.search.focus();
      view.search.set_value("r");
      view.search.emit("change", {}, cx);
      const tree = view.render(cx);
      const row = (id) => findById(tree, `th-item-${id}`).node;
      const c = core.C();
      assert.ok(drv.collectText(row("r1")).includes(core.t("shelf.titleSettled")));
      assert.equal(drv.collectTooltips(row("r1")).get("ra-status-r1"), core.t("badge.sleeping"));
      assert.equal(nodeProps(row("r0")).bg, c.selected);
      assert.equal(nodeProps(row("r0")).border_color, undefined);
      assert.equal(nodeProps(row("r2")).bg, "#00000000", "The fill belongs to the picked result");
      const says = (id) => drv.collectText(row(id)).some((text) => text.includes(core.t("sidebar.openTag")));
      assert.deepEqual(["r0", "r1", "r2"].map(says), [false, false, true]);
      const hits = [];
      walkTree(findById(tree, "ra-title-r0").node, (n) => {
        if (nodeProps(n)?.text_color === c.accentText) hits.push(nodeChildren(n).join(""));
      });
      assert.deepEqual(hits, ["r"]);
    } finally {
      view.close();
    }
  });

  test("By Project shows waits as icon and age, and gives a title its room before the sub-thread count", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host } = drv;
    const { view } = drv.mountView("keep-sidebar");
    try {
      view.viewW = 312;
      const item = (over) => ({
        tabId: "tx",
        space: host.spaces[0],
        projectName: "alpha",
        agent: { name: "claude" },
        trackedPrs: [],
        lastActivityAt: Date.now(),
        ...over,
      });
      const row = (over) =>
        view.cardRow(
          core.C(),
          item(over),
          { ...core.getSettings(), boringSidebarEnabled: true, uxCompactRows: false },
          "tb1",
          false,
          Date.now(),
          false,
          { multiHost: false }
        );
      const waiting = { badge: { id: "pending_approval" }, statusSince: Date.now() - 720_000 };
      const texts = (title) => drv.collectText(row({ ...waiting, title })).filter((text) => text !== title);
      for (const title of ["Fix it", "Move Terraform state to the shared bucket in us-east-1"]) {
        assert.deepEqual(texts(title), ["12m"], "A waiting row shows its wait, not the word");
      }
      const pill = (over) => drv.findById(row({ ...waiting, title: "Fix it", ...over }), "ra-status-tx").node;
      const said = `${core.t("badge.pendingApproval")} · 12m`;
      assert.equal(nodeTooltip(pill()), said);
      assert.equal(nodeProps(pill()).accessibility_label, said);
      const undated = pill({ statusSince: null });
      assert.deepEqual(drv.collectText(undated), [], "Without a start time the icon stands alone");
      assert.equal(nodeProps(undated).accessibility_label, core.t("badge.pendingApproval"));
      view.viewW = 160;
      assert.deepEqual(texts("Add rate limits to the public API"), [], "A narrow row falls back to the icon");
      assert.equal(nodeTooltip(pill({ title: "Add rate limits to the public API" })), said);
      view.viewW = 312;
      const subs = { badge: { id: "idle" }, children: { total: 2 } };
      const count = core.t("sidebar.subCount", { n: 2 });
      const running = { ...subs, badge: { id: "working" }, isWorkingNow: true, workingSince: Date.now() };
      const tipsOf = (item) => {
        const found = [];
        walkTree(row(item), (n) => {
          if (nodeTooltip(n)) found.push(nodeTooltip(n));
        });
        return found.join("\n");
      };
      for (const item of [
        { ...subs, title: "Fix it" },
        { ...running, title: "Fix it" },
      ]) {
        assert.ok(!drv.collectText(row(item)).includes(count), "The title has the room");
        assert.ok(tipsOf(item).includes(count), "The tooltip counts the sub-threads");
      }
      const done = { badge: { id: "completed" }, title: "Fix it", lastActivityAt: Date.now() - 5_400_000 };
      const age = core.formatRelativeAge(done.lastActivityAt);
      assert.deepEqual(drv.collectText(row({ ...done, unread: true })), ["Fix it", age]);
      for (const id of ["completed", "idle"]) {
        const read = { ...done, badge: { id }, unread: false };
        assert.ok(!drv.collectText(row(read)).includes(age), "A read row never shows its age");
        assert.ok(tipsOf(read).includes(age));
      }
    } finally {
      view.close();
    }
  });

  test("A menu keeps its row's fill, hides row actions and leaves the status in place", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, host, findById } = drv;
    const { view, cx, open } = mountList(drv, 3, 900);
    try {
      core.mutateState((d) => {
        d.sessions.r1 = drv.patchSessionView(d.sessions.r1, {
          ownActivity: "awaiting_input",
          effectiveActivity: "awaiting_input",
          isOwnBlocked: true,
          primaryAttention: { kind: "awaiting_input", source: "self", urgencyRank: 5, elevatesInActive: true },
        });
      });
      open("r0");
      nodeHandler(findById(view.render(cx), "th-item-r1").node, "hover")(true, cx);
      const read = (triggerId) => {
        host.shared.set("keep.activePopup", triggerId ? { open: true, triggerId } : null);
        const row = findById(view.render(cx), "th-item-r1").node;
        return {
          bg: nodeProps(row).bg,
          actions: drv.collectIds(row).includes("ra-pin-r1"),
          pill: drv.collectText(row).includes(core.t("badge.awaitingInput")),
        };
      };
      const c = core.C();
      assert.deepEqual(read(null), { bg: "#00000000", actions: true, pill: true });
      assert.deepEqual(read("row-cm-r1"), { bg: c.hover, actions: false, pill: true });
      assert.deepEqual(read("ra-snz-r1"), { bg: c.hover, actions: true, pill: true });
      assert.deepEqual(read("row-cm-r2"), { bg: "#00000000", actions: false, pill: true });
      host.shared.set("keep.activePopup", { open: false, triggerId: "row-cm-r2", reason: "action" });
      const after = findById(view.render(cx), "th-item-r1").node;
      assert.ok(!drv.collectIds(after).includes("ra-pin-r1"), "No actions show behind the dialog a menu item opened");
    } finally {
      view.close();
    }
  });

  test("In a short window the Working shelf keeps one row and the inbox takes the rest", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { core, findById } = drv;
    const { view, cx, open } = mountList(drv, 8, 900);
    try {
      core.mutateState((d) => {
        for (const id of ["r6", "r7"]) {
          d.sessions[id] = drv.patchSessionView(d.sessions[id], {
            shelf: "working",
            ownActivity: "working",
            effectiveActivity: "working",
            isWorkingEffective: true,
            workingSince: drv.now(),
          });
        }
      });
      const body = (height) => {
        nodeHandler(findById(open("r0"), "keep-sidebar-root").node, "size_change")({ width: 312, height }, cx);
        return nodeProps(findById(view.render(cx), "sb-shelf-body-working").node);
      };
      assert.equal(body(900).h, 90);
      core.mutateState((d) => {
        d.sessions.r1 = drv.patchSessionView(d.sessions.r1, {
          shelf: "pinned",
          pinnedAt: drv.now(),
          ownActivity: "working",
          effectiveActivity: "working",
          isWorkingEffective: true,
          workingSince: drv.now(),
        });
      });
      const headText = () => drv.collectText(findById(view.render(cx), "sec-hdr-working").node);
      assert.ok(headText().includes(`3 · ${core.t("sidebar.pinnedAbove", { n: 1 })}`));
      const hover = (on) => nodeHandler(findById(view.render(cx), "sb-top-region").node, "hover")(on, cx);
      hover(true);
      assert.equal(body(560).h, 90, "The shelf does not move under the pointer");
      hover(false);
      assert.equal(body(560).h, 0, "A pinned card that scrolls away leaves a row, which takes the shelf's last one");
      const shown = () => drv.collectIds(view.render(cx)).filter((id) => ["th-item-r6", "th-item-r7"].includes(id));
      const more = (n) => headText().includes(core.t("sidebar.showMore", { n }));
      assert.ok(
        !drv.collectIds(view.render(cx)).includes("sb-more-working"),
        "With no row drawn, the arrow opens the shelf"
      );
      drv.clickElement(view.render(cx), "sec-hdr-working");
      assert.equal(shown().length, 2);
      drv.clickElement(view.render(cx), "sec-hdr-working");
      assert.equal(shown().length, 0);
      drv.clickElement(view.render(cx), "sec-hdr-working");
      assert.equal(body(900).h, 90);
      core.mutateState((d) => {
        d.sessions.r1 = drv.patchSessionView(d.sessions.r1, {
          shelf: "active",
          pinnedAt: null,
          ownActivity: "idle",
          effectiveActivity: "idle",
          isWorkingEffective: false,
          workingSince: null,
        });
      });
      const capped = body(560);
      assert.equal(capped.h, 48);
      assert.ok(!("overflow_y_scroll" in capped), "No scrollbar of its own");
      assert.equal(shown().length, 1);
      assert.ok(more(1));
      drv.clickElement(view.render(cx), "sec-hdr-working");
      assert.equal(shown().length, 0, "The head folds a capped shelf too");
      hover(true);
      drv.clickElement(view.render(cx), "sec-hdr-working");
      assert.equal(shown().length, 2, "Opening it shows every row, also under the pointer");
      assert.ok(!more(1));
      hover(false);
      assert.equal(shown().length, 2, "It stays open");
    } finally {
      view.close();
    }
  });
});
