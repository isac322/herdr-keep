import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeId, nodeProps, walkTree } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Sidebar row motion physics, dock sash, shadows & _moveTimers", () => {
  test("3-(4b): keep-sidebar row motion physics (land, fly, ghost clip & search static)", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mkSessionView, patchSessionView, mountView, core, collectIds, findById } = drv;
    drv.seedWorkspace();
    core.clearToast();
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

        // The active terminal can acknowledge completion while the row is returning from Working.
        core.updateSettings({ uxGroupAttention: true });
        getTree();
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
            ownActivity: "working",
            effectiveActivity: "working",
            isWorkingEffective: true,
          });
        });
        getTree();
        fireUpTo(2000);
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
            ownActivity: "idle",
            effectiveActivity: "idle",
            isWorkingEffective: false,
            unread: true,
          });
        });
        const [returning] = idsWith(getTree(), "sb-fly-tb1-");
        assert.ok(returning);
        assert.equal(view._moves.get("tb1").to.sec, "attn");
        fireUpTo(core.SIDEBAR_MOTION.armMs);
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, { unread: false, primaryAttention: null });
        });
        const acknowledged = getTree();
        assert.equal(view._moves.get("tb1").to.sec, "active");
        assert.deepEqual(idsWith(acknowledged, "sb-fly-tb1-"), [returning]);
        assert.equal(nodeProps(findById(acknowledged, "sb-pos-tb1").node).opacity, 0);
        fireUpTo(2000);
        core.updateSettings({ uxGroupAttention: false });
        getTree();
        pending.length = 0;

        // An automatic wake travels from the shelf header to the same landing point as a manual wake.
        core.mutateState((d) => {
          d.sessions.tb4 = patchSessionView(d.sessions.tb4, {
            shelf: "active",
            snoozedUntil: null,
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
          });
        });
        let tree = getTree();
        const landingStart = findById(tree, "sb-pos-tb4").node;
        assert.equal(nodeProps(landingStart)?.opacity, 0, "Woken row starts transparent");
        const [wakeId] = idsWith(tree, "sb-fly-tb4-");
        const wakeStart = nodeProps(findById(tree, wakeId).node).top;
        const M = core.SIDEBAR_MOTION;
        fireUpTo(M.armMs);
        tree = getTree();
        assert.equal(
          nodeProps(findById(tree, "sb-pos-tb4").node)?.opacity,
          0,
          "The actual row stays hidden until the overlay lands"
        );
        assert.equal(
          nodeHandler(findById(tree, "th-item-tb4").node, "click"),
          undefined,
          "Arriving row stays inert until its fade starts"
        );
        const waking = nodeProps(findById(tree, wakeId).node);
        assert.ok(waking.top < wakeStart);
        const travel = waking.transitions.find(([name]) => name === "top")[1];
        fireUpTo(M.flightMs);
        tree = getTree();
        assert.equal(nodeProps(findById(tree, "sb-pos-tb4").node).opacity, 1);
        assert.equal(typeof nodeHandler(findById(tree, "th-item-tb4").node, "click"), "function");
        fireUpTo(2000);
        pending.length = 0;

        // A collapsed destination is still a real target at its shelf header. The open
        // thread would keep a row there, so another one is open.
        host.focused = { space: "sp1", tab: "tb2", pane: "p2" };
        getTree();
        core.settleThread("tb1", "manual");
        assert.deepEqual(
          [...(host.shared.get("keep.userShelfMoves")?.tb1?.secs || [])],
          ["settled"],
          "Settle records a user move toward Settled"
        );
        tree = getTree();
        const [outId] = idsWith(tree, "sb-fly-tb1-");
        const outStart = nodeProps(findById(tree, outId).node).top;
        fireUpTo(M.armMs);
        const descending = nodeProps(findById(getTree(), outId).node);
        assert.ok(descending.top > outStart);
        assert.equal(descending.opacity, 1);
        assert.deepEqual(descending.transitions.find(([name]) => name === "top")[1], travel);
        fireUpTo(M.flightMs - M.flightFadeMs);
        assert.equal(
          nodeProps(findById(getTree(), outId).node).opacity,
          0,
          "Fade only as the card reaches the collapsed header"
        );
        fireUpTo(2000);
        assert.deepEqual(idsWith(getTree(), "sb-fly-"), []);

        core.unsettleThread("tb1");
        getTree();
        fireUpTo(M.armMs);
        tree = getTree();
        const [returnId] = idsWith(tree, "sb-fly-tb1-");
        const returningRow = nodeProps(findById(tree, returnId).node);
        const returnTop = returningRow.top;
        assert.equal(descending.h, 42, "Default bottom rows use Compact");
        assert.equal(returningRow.h, 73, "The return flight grows to the upper card height");
        assert.deepEqual(returningRow.transitions.find(([key]) => key === "height")[1], travel);
        core.settleThread("tb1", "manual");
        tree = getTree();
        assert.deepEqual(idsWith(tree, "sb-fly-tb1-"), [returnId], "Reversal retargets the same moving layer");
        assert.ok(nodeProps(findById(tree, returnId).node).top > returnTop, "Reversal immediately targets the shelf");
        assert.equal(
          nodeProps(findById(tree, returnId).node).h,
          descending.h,
          "Reversal retargets the compact shelf height"
        );
        fireUpTo(2000);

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
        assert.equal(nodeProps(ghost)?.opacity, 1, "Copy starts where the row was, fully visible");
        const removedFrom = view._moves.get("tb4").from;
        assert.equal(
          nodeProps(ghost)?.top,
          removedFrom.absY - removedFrom.viewLo,
          "Top-list copy animates in its old viewport's coordinates, independent of its clip"
        );
        assert.equal(findById(ghost, "th-item-tb4").node, null, "Ghost copy must not collide with live th-item-tb4 id");
        assert.equal(nodeHandler(findById(ghost, "th-ghost-tb4").node, "click"), undefined, "Copy is not clickable");
        fireUpTo(40);
        assert.equal(nodeProps(findById(getTree(), ghostIds[0]).node)?.opacity, 0, "Copy fades out");
        fireUpTo(2000);
        assert.deepEqual(idsWith(getTree(), "sb-ghost-"), [], "Copy is removed after fading");

        // Travel between shelves does not depend on a pending user action.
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
        assert.equal(view._moves.get("tb2").kind, "glide");
        fireUpTo(M.armMs);
        getTree();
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
        const [crossing] = idsWith(findById(tree, "sb-motion-layer").node, "sb-fly-tb2-");
        const startY = nodeProps(findById(tree, crossing).node).top;
        fireUpTo(M.armMs);
        assert.ok(
          nodeProps(findById(getTree(), crossing).node).top < startY,
          "Settled to Working crosses the shelf boundary"
        );
        fireUpTo(2000);

        // The last row leaves a scrolled shelf. Its copy keeps the old viewport crop.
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
        // Fit exactly two full cards so deleting the third removes the scrollbar.
        core.updateSettings({ uxCompactShelfRows: false });
        view.viewH = 273;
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
            d.sessions[bottomId] = mkSessionView({
              ...d.sessions[bottomId],
              shelf: "archived",
              archivedAt: Date.now(),
            });
          });
          tree = getTree();
          assert.equal(
            view._motionGeom.get("shelf:settled")?.scrolls,
            false,
            "Two rows fit, so the shelf stops scrolling"
          );
          const scrolledGhosts = findById(tree, "sb-shelf-ghosts-settled").node;
          const [ghostId] = idsWith(scrolledGhosts, `sb-ghost-${bottomId}-`);
          assert.ok(ghostId, "Bottom row of the scrolled shelf leaves a fading copy");
          assert.equal(
            nodeProps(findById(scrolledGhosts, ghostId).node)?.top,
            bottomSlot.y - 32,
            "Copy starts at the row's viewport offset, not its content position"
          );
          const [cropId] = idsWith(scrolledGhosts, `sb-ghost-clip-${bottomId}-`);
          const leavingBottom = view._moves.get(bottomId);
          assert.equal(
            nodeProps(findById(scrolledGhosts, cropId).node)?.h,
            leavingBottom.from.viewHi - leavingBottom.from.viewLo,
            "Copy keeps the old viewport's crop while the body resizes"
          );
          fireUpTo(2000);
        } finally {
          delete view.shelfScrolls.settled.offset;
          view.viewH = 720;
          core.resetSettingKey("uxCompactShelfRows");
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
          assert.equal("spring" in nodeProps(findById(byProject, id).node), false, `${id} has no spring in By Project`);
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
      console.log("PASS (4b): keep-sidebar bidirectional travel, reversal, and static search");
    }
  });
  test("Changing either density updates the corresponding rendered rows and measured shelf slots", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, findById } = drv;
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      core.mutateState((d) => {
        d.ui.collapsedSections = { working: false, snoozed: false, settled: false };
        for (const [id, shelf] of [
          ["tb1", "active"],
          ["tb2", "active"],
          ["tb3", "settled"],
          ["tb4", "snoozed"],
        ]) {
          d.sessions[id] = drv.patchSessionView(d.sessions[id], {
            shelf,
            pinnedAt: null,
            isWorkingEffective: id === "tb2",
            ownActivity: id === "tb2" ? "working" : "idle",
            effectiveActivity: id === "tb2" ? "working" : "idle",
            snoozedUntil: id === "tb4" ? Date.now() + 3600000 : null,
          });
        }
      });
      for (const [top, bottom] of [
        [false, true],
        [false, false],
        [true, false],
        [true, true],
        [false, true],
      ]) {
        core.updateSettings({ uxCompactRows: top, uxCompactShelfRows: bottom });
        const tree = view.render(cx);
        assert.equal(nodeProps(findById(tree, "th-item-tb1").node).h, top ? 42 : 73);
        for (const [id, sec] of [
          ["tb2", "working"],
          ["tb3", "settled"],
          ["tb4", "snoozed"],
        ]) {
          const expected = bottom ? 42 : 73;
          assert.equal(nodeProps(findById(tree, `th-item-${id}`).node).h, expected);
          assert.equal(view._motionPrev.get(id).h, expected);
          assert.equal(nodeProps(findById(tree, `sb-shelf-body-${sec}`).node).h, expected);
          nodeHandler(findById(tree, `sb-shelf-content-${sec}`).node, "size_change")(
            { width: 312, height: expected },
            cx
          );
        }
        assert.equal(view._moves.size, 0);
      }
    } finally {
      view.close();
    }
  });

  test("Pinned Compact rows reserve a full card until they depart for Settled", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, patchSessionView, findById } = drv;
    const { view, cx } = drv.mountView("keep-sidebar");
    try {
      core.updateSettings({ uxCompactRows: true, boringSidebarEnabled: false, uxGroupAttention: false });
      core.mutateState((d) => {
        d.ui.collapsedSections = { settled: false };
        for (const id of ["tb1", "tb2"]) {
          d.sessions[id] = patchSessionView(d.sessions[id], {
            shelf: id === "tb1" ? "pinned" : "active",
            pinnedAt: id === "tb1" ? Date.now() : null,
            ownActivity: "idle",
            effectiveActivity: "idle",
            isWorkingEffective: false,
            lastActivityAt: Date.now(),
          });
        }
      });
      const tree = view.render(cx);
      const pinned = view._motionPrev.get("tb1");
      assert.equal(pinned.h, 73);
      assert.equal(nodeProps(findById(tree, "th-item-tb1").node).h, 73);
      assert.ok(view._motionPrev.get("tb2").y >= pinned.y + 73);
      core.mutateState((d) => {
        d.sessions.tb1 = patchSessionView(d.sessions.tb1, { shelf: "settled", settledAt: Date.now(), pinnedAt: null });
      });
      const start = view.render(cx);
      assert.equal(view._motionPrev.get("tb1").h, 42);
      assert.equal(nodeProps(findById(start, "th-item-tb1").node).h, 42);
      const flight = drv.collectIds(start).find((id) => id.startsWith("sb-fly-tb1-"));
      assert.ok(flight);
      assert.equal(nodeProps(findById(start, flight).node).h, 73);
    } finally {
      view.close();
    }
  });

  for (const destination of ["working", "settled", "snoozed"]) {
    test(`Departing to ${destination} releases the last follower on the same frame`, async () => {
      const drv = createUiDriver({ virtualClock: true });
      activeDrv = drv;
      drv.seedWorkspace();
      const { core, patchSessionView, findById } = drv;
      const { view, cx } = drv.mountView("keep-sidebar");
      try {
        core.mutateState((d) => {
          d.ui.collapsedSections = { working: false, settled: true };
          for (const id of ["tb1", "tb2"]) {
            d.sessions[id] = patchSessionView(d.sessions[id], {
              shelf: "active",
              pinnedAt: null,
              ownActivity: "idle",
              effectiveActivity: "idle",
              isWorkingEffective: false,
              lastActivityAt: Date.now() - (id === "tb1" ? 0 : 60000),
            });
          }
        });
        view.render(cx);
        const startY = view._motionPrev.get("tb2").y;
        assert.ok(startY > 0);
        let starts = 0;
        const motionCx = {
          ...cx,
          timer: {
            after(ms, fn) {
              if (ms === core.SIDEBAR_MOTION.armMs) starts++;
              return cx.timer.after(ms, fn);
            },
          },
        };
        if (destination === "settled") core.settleThread("tb1", "manual");
        else if (destination === "snoozed") core.snoozeThread("tb1", Date.now() + 3600000);
        else {
          core.mutateState((d) => {
            d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
              ownActivity: "working",
              effectiveActivity: "working",
              isWorkingEffective: true,
            });
          });
        }
        const start = view.render(motionCx);
        const path = findById(start, "sb-pos-tb2").path;
        assert.equal("overflow_hidden" in nodeProps(path.at(-2)), false, "List can paint below its new content height");
        const flight = drv.collectIds(start).find((id) => id.startsWith("sb-fly-tb1-"));
        const origin = nodeProps(findById(start, flight).node);
        assert.equal(origin.opacity, 1);
        const position = (frame) => nodeProps(nodeChildren(findById(frame, "sb-pos-tb2").node)[0]).top;
        const offset = startY - view._motionPrev.get("tb2").y;
        assert.ok(offset > 0);
        assert.equal(position(start), offset);
        assert.equal(starts, 1, "One frame starts both the flight and the follower");
        await drv.clock.advance(core.SIDEBAR_MOTION.armMs - 1);
        assert.equal(position(view.render(cx)), offset, "A second render before lift retains the old position");
        await drv.clock.advance(1);
        const lifted = view.render(cx);
        assert.equal(position(lifted), 0);
        assert.equal(origin.h, offset);
        const departing = nodeProps(findById(lifted, flight).node);
        assert.ok(departing.top > origin.top && departing.h > 0);
        assert.equal(departing.opacity, 1);
        if (destination === "settled") {
          core.unsettleThread("tb1");
          const reversed = view.render(cx);
          assert.equal(nodeProps(findById(reversed, flight).node).top, origin.top, "Undo sends the same card back");
        }
      } finally {
        view.close();
      }
    });
  }

  for (const count of [1, 2]) {
    test(`Removing the attention header with ${count} departing row(s) keeps each above the list`, () => {
      const drv = createUiDriver({ virtualClock: true });
      activeDrv = drv;
      drv.seedWorkspace();
      const { core, patchSessionView, findById } = drv;
      core.updateSettings({ uxGroupAttention: true });
      const { view, cx } = drv.mountView("keep-sidebar");
      try {
        const outgoing = ["tb1", "tb2"].slice(0, count);
        core.mutateState((d) => {
          d.ui.collapsedSections = { attn: false, settled: true };
          for (const id of ["tb1", "tb2", "tb3", "tb4"]) {
            d.sessions[id] = patchSessionView(d.sessions[id], {
              shelf: "active",
              pinnedAt: null,
              settledAt: null,
              snoozedUntil: null,
              wake: null,
              ownActivity: "idle",
              effectiveActivity: "idle",
              isWorkingEffective: false,
              primaryAttention: null,
              unread: outgoing.includes(id),
            });
          }
        });
        assert.ok(findById(view.render(cx), "sec-hdr-attn").node);
        for (const id of outgoing) core.settleThread(id, "manual");
        const frame = view.render(cx);
        assert.equal(findById(frame, "sec-hdr-attn").node, null);
        const layer = findById(frame, "sb-motion-layer").node;
        for (const id of outgoing) {
          assert.equal(drv.collectIds(layer).filter((child) => child.startsWith(`sb-fly-${id}-`)).length, 1);
        }
      } finally {
        view.close();
      }
    });
  }

  test("3-(4d): Inbox rows flow edge to edge and a reorder springs from the old place (FLIP)", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { patchSessionView, mountView, core, findById } = drv;
    drv.seedWorkspace();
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
    const prevSessions = JSON.parse(JSON.stringify(core.getState().sessions));
    // Top-list rows in layout order, with their laid-out place from the motion slots.
    const topRows = () =>
      [...view._motionPrev]
        .filter(([, slot]) => slot.container === "top" && !slot.hidden)
        .sort((a, b) => a[1].y - b[1].y)
        .map(([tabId, slot]) => ({ tabId, y: slot.y }));
    try {
      core.mutateState((d) => {
        for (const id of ["tb1", "tb2", "tb3", "tb4"]) {
          d.sessions[id] = patchSessionView(d.sessions[id], {
            shelf: "active",
            settledAt: null,
            snoozedUntil: null,
            pinnedAt: null,
            archivedAt: null,
            wake: null,
            primaryAttention: null,
            ownActivity: "idle",
            effectiveActivity: "idle",
            isWorkingEffective: false,
            lastActivityAt: Date.now() - 60_000 * Number(id.slice(2)),
          });
        }
      });
      let tree = getTree();
      getTree();
      const before = topRows();
      assert.ok(before.length >= 3, "Several threads sit in the top list");

      // Rows stack in flow: each slot holds its place without an absolute top, so adjacent rows
      // share their edge whatever device-pixel rounding a zoom brings.
      tree = getTree();
      const firstPath = findById(tree, `sb-pos-${before[0].tabId}`).path;
      const list = firstPath[firstPath.length - 2];
      const slotIds = nodeChildren(list).map(nodeId);
      assert.deepEqual(
        slotIds.filter((id) => id.startsWith("sb-pos-")),
        before.map((r) => `sb-pos-${r.tabId}`),
        "Top-list rows are consecutive flow children in layout order"
      );
      for (const r of before) {
        const slot = findById(tree, `sb-pos-${r.tabId}`).node;
        assert.equal("absolute" in nodeProps(slot), false, `${r.tabId} slot is in flow`);
        assert.equal("top" in nodeProps(slot), false, `${r.tabId} slot has no authored top`);
        const layer = nodeChildren(slot)[0];
        assert.equal(nodeId(layer), `sb-pos-${r.tabId}-l0`, `${r.tabId} draws in its first layer`);
        assert.equal(nodeProps(layer).top, 0, `${r.tabId} rests on its place`);
      }

      // The bottom row becomes the newest: it moves to the top, the rest move down one place.
      const moved = before[before.length - 1];
      core.mutateState((d) => {
        d.sessions[moved.tabId] = patchSessionView(d.sessions[moved.tabId], { lastActivityAt: Date.now() });
      });
      tree = getTree();
      const after = topRows();
      assert.equal(after[0].tabId, moved.tabId, "The newest thread now leads the top list");
      for (const r of after) {
        const old = before.find((b) => b.tabId === r.tabId);
        const layer = nodeChildren(findById(tree, `sb-pos-${r.tabId}`).node)[0];
        assert.equal(nodeId(layer), `sb-pos-${r.tabId}-l1`, `${r.tabId} starts a new spring`);
        assert.equal(nodeProps(layer).top, old.y - r.y, `${r.tabId} is first drawn where it was`);
        assert.equal(nodeProps(layer).spring?.[0], "top", `${r.tabId} layer springs its top`);
      }
      fireUpTo(core.SIDEBAR_MOTION.armMs);
      tree = getTree();
      for (const r of after) {
        const layer = nodeChildren(findById(tree, `sb-pos-${r.tabId}`).node)[0];
        assert.equal(nodeId(layer), `sb-pos-${r.tabId}-l1`, `${r.tabId} keeps its spring`);
        assert.equal(nodeProps(layer).top, 0, `${r.tabId} springs to its new place`);
      }
      assert.equal(pending.length, 0, "No flip waits once every moved row is armed");

      // A second move before the first one's timer fires: the newly moved layers are drawn at
      // their old place for a full `armMs` before they spring, rather than on the first deadline.
      const order = topRows();
      const second = order[order.length - 1];
      core.mutateState((d) => {
        d.sessions[second.tabId] = patchSessionView(d.sessions[second.tabId], { lastActivityAt: Date.now() + 1000 });
      });
      getTree();
      const third = topRows();
      const late = third[third.length - 1];
      core.mutateState((d) => {
        d.sessions[late.tabId] = patchSessionView(d.sessions[late.tabId], { lastActivityAt: Date.now() + 2000 });
      });
      tree = getTree();
      const lateLayer = () => nodeChildren(findById(getTree(), `sb-pos-${late.tabId}`).node)[0];
      const heldTop = nodeProps(lateLayer()).top;
      assert.notEqual(heldTop, 0, "Re-moved row is first drawn away from its new place");
      fireUpTo(core.SIDEBAR_MOTION.armMs);
      assert.equal(
        nodeProps(lateLayer()).top,
        heldTop,
        "The first move's timer leaves the re-moved layer at its start"
      );
      fireUpTo(core.SIDEBAR_MOTION.armMs);
      assert.equal(nodeProps(lateLayer()).top, 0, "Its own timer then springs it home");
      assert.equal(pending.length, 0, "No flip waits once the second move is armed");

      // A move interrupting a spring starts from where the row is drawn, not where it was laid out.
      const flip = core.placeSidebarFlip({ y: 84, gen: 1, from: 168, armedAt: 1000 }, 0, 1000 + 60);
      assert.equal(flip.gen, 2, "Interrupting move takes a new layer");
      assert.equal(
        flip.from,
        core.sidebarSpringOffset(168, 60) + 84,
        "Start offset adds what is left of the running spring"
      );
      assert.ok(
        core.sidebarSpringOffset(168, 60) > 0 && core.sidebarSpringOffset(168, 60) < 168,
        "A running spring is between its start and its target"
      );
      assert.equal(core.sidebarSpringOffset(168, 2000), 0, "A spring long past its response rests on 0");
      assert.equal(
        core.placeSidebarFlip({ y: 84, gen: 1, from: 0, armedAt: null }, 84, 5000).gen,
        1,
        "A row that keeps its place keeps its layer"
      );

      view.close();
      assert.equal(view._flipTimer, null, "Closing the sidebar drops its flip timer");
      assert.equal(view._flips.size, 0, "Closing the sidebar drops its flips");
    } finally {
      pending.length = 0;
      core.mutateState((d) => {
        d.sessions = prevSessions;
      });
    }
  });

  test("3-(4c): keep-sidebar 1-A Sash, P2-A Physical Ledge shadows, M4 close-linger & zero-leak", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mkSessionView, mountView, core, findById, clickElement } = drv;
    drv.seedWorkspace();
    core.updateSettings({ uxCompactShelfRows: false });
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
        nodeHandler(sbRoot, "size_change")({ width: 312, height: 600 }, timedCx);
        let tree = getTree();

        // 1. Shared section head + inset 1px horizontal rule
        const chevron = () => {
          let src = null;
          walkTree(findById(getTree(), "sec-hdr-working").node, (n) => {
            src ??= nodeProps(n).src ?? null;
          });
          return src;
        };
        const hdrWork = findById(tree, "sec-hdr-working").node;
        assert.equal(nodeProps(hdrWork)?.h, core.UI.sectionHeadH, "Shelf heads use the shared section head");
        assert.match(chevron(), /chevron-down/, "An open shelf points down");
        assert.equal(
          nodeProps(findById(tree, "sec-hdr-rule-working").node)?.opacity,
          1,
          "Open header shows 12px inset 1px horizontal rule"
        );

        // 2. Recessive working row uses c.muted + restores to c.fg on hover or selection
        const cPal = core.C();
        const bgWorkRow = findById(tree, "th-item-tb-4c-work-2").node;
        const findTextColor = (node, text) => {
          if (!node || typeof node !== "object") return null;
          if (nodeChildren(node)?.includes(text)) return nodeProps(node)?.text_color || null;
          for (const ch of nodeChildren(node) || []) {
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
        nodeHandler(bgWorkRow, "hover")(true, timedCx);
        assert.equal(
          findTextColor(findById(getTree(), "th-item-tb-4c-work-2").node, "BG Worker 2"),
          cPal.fg,
          "Hovering working card restores full c.fg title contrast"
        );
        nodeHandler(bgWorkRow, "hover")(false, timedCx);

        // 3. M4 close-linger keeps inert rows during 200ms close animation, then clears
        clickElement(getTree(), "sec-hdr-working");
        tree = getTree();
        assert.equal(
          nodeProps(findById(tree, "sec-hdr-rule-working").node)?.opacity,
          0,
          "Collapsed header hides inset horizontal rule"
        );
        assert.match(chevron(), /chevron-right/, "A folded shelf points right");
        const closedWorkBody = findById(tree, "sb-shelf-body-working").node;
        assert.equal(nodeProps(closedWorkBody)?.h, 0, "Collapsing sets sb-shelf-body-working target h=0");
        assert.equal(
          nodeProps(closedWorkBody)?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
          core.SIDEBAR_MOTION.shelfCloseMs,
          "Collapsing uses M4 200ms close duration"
        );
        const closingRow = findById(tree, "sb-closing-tb-4c-work-2").node;
        assert.ok(closingRow, "Close-linger keeps inert closing row mounted during fade-out");
        assert.equal(nodeHandler(closingRow, "click"), undefined, "Close-linger row is non-clickable");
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
          nodeProps(openWorkBody)?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
          core.SIDEBAR_MOTION.shelfOpenMs,
          "Expanding uses M4 260ms open duration"
        );

        // 4. P1-1 Sash z-order, hover reset, missing position guard, drag & double-click auto reset
        const beforeDragH = nodeProps(openWorkBody)?.h || 0;
        const dockNode = findById(tree, "sb-bottom-shelves").node;
        const sash = findById(tree, "sb-dock-sash").node;
        assert.ok(sash, "sb-dock-sash renders when bottom shelf is expanded");
        assert.equal(
          nodeId(nodeChildren(dockNode)?.at(-1)),
          "sb-dock-sash",
          "sb-dock-sash mounts as last child so it paints and hit-tests above first shelf header"
        );
        nodeHandler(sash, "hover")(true, timedCx);
        assert.equal(view._sashHovered, true, "Hovering sb-dock-sash lights accent bar");
        nodeHandler(sash, "mousedown_left")({ click_count: 1 }, timedCx);
        assert.equal(view._sashDrag, null, "Missing ev.position is safely ignored on Sash mousedown");
        nodeHandler(sash, "mousedown_left")({ position: { x: 100, y: 300 }, click_count: 1 }, timedCx);
        const rootNode = findById(getTree(), "keep-sidebar-root").node;
        nodeHandler(rootNode, "window_mouse_move")({ pressed_button: "left" }, timedCx);
        assert.equal(view._dragPreviewRatio, null, "Missing ev.position is safely ignored on Sash mousemove");
        nodeHandler(rootNode, "window_mouse_move")({ position: { x: 100, y: 210 }, pressed_button: "left" }, timedCx);
        tree = getTree();
        const draggingWorkBody = findById(tree, "sb-shelf-body-working").node;
        assert.ok(nodeProps(draggingWorkBody)?.h > beforeDragH, "Dragging Sash upward expands bottom dock immediately");
        assert.equal(
          nodeProps(draggingWorkBody)?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
          0,
          "Active Sash drag snaps height at 0ms for zero lag"
        );
        assert.ok(findById(tree, "sb-dock-sash-pill").node, "Active Sash drag shows % feedback pill");
        nodeHandler(findById(tree, "keep-sidebar-root").node, "window_mouseup_left")(
          { position: { x: 100, y: 210 } },
          timedCx
        );
        tree = getTree();
        const pinnedAfterDragH = nodeProps(findById(tree, "sb-shelf-body-working").node)?.h;
        assert.ok(pinnedAfterDragH > beforeDragH, "Releasing Sash persists user dock height ratio");
        assert.equal(findById(tree, "sb-dock-sash-pill").node, null, "Releasing Sash hides % feedback pill");

        // Double-click Sash resets back to default 60% auto-budget with M4 open animation
        nodeHandler(findById(tree, "sb-dock-sash").node, "mousedown_left")(
          { position: { x: 100, y: 210 }, click_count: 2 },
          timedCx
        );
        tree = getTree();
        const resetWorkBody = findById(tree, "sb-shelf-body-working").node;
        assert.equal(
          nodeProps(resetWorkBody)?.h,
          beforeDragH,
          "Double-clicking Sash resets height back to default 60% budget"
        );
        assert.equal(
          nodeProps(resetWorkBody)?.transitions?.find((tr) => tr[0] === "height")?.[1]?.duration,
          core.SIDEBAR_MOTION.shelfOpenMs,
          "Double-click Sash reset animates with M4 open duration"
        );

        // 5. P2-A Physical Ledge scroll-edge shadows respond dynamically to scroll offset + wheel event
        view.topScroll._mockContentSize = { width: 312, height: 600 };
        view.topScroll._mockViewportSize = { width: 312, height: 220 };
        view.topScroll._mockOffset = { x: 0, y: 120 };
        nodeHandler(findById(getTree(), "sb-top-scroll").node, "scroll_wheel")({ delta: { x: 0, y: -12 } }, timedCx);
        fireUpTo(200);
        tree = getTree();
        assert.equal(
          nodeProps(findById(tree, "sb-top-shadow-top").node)?.opacity,
          1,
          "Mid-scroll shows top Physical Ledge shadow"
        );
        assert.equal(
          nodeProps(findById(tree, "sb-top-shadow-bottom").node)?.opacity,
          1,
          "Mid-scroll shows bottom Physical Ledge shadow"
        );

        view.topScroll._mockOffset = { x: 0, y: 380 };
        nodeHandler(findById(tree, "sb-top-scroll").node, "scroll_wheel")({ delta: { x: 0, y: -12 } }, timedCx);
        fireUpTo(200);
        tree = getTree();
        assert.equal(
          nodeProps(findById(tree, "sb-top-shadow-top").node)?.opacity,
          1,
          "Bottom-of-list keeps top scroll shadow"
        );
        assert.equal(
          nodeProps(findById(tree, "sb-top-shadow-bottom").node)?.opacity,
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
  });
  test("19b: keep-sidebar move abandon/clear cancels & deletes all _moveTimers", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { makeCx, mountView } = drv;
    drv.seedWorkspace();
    {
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
    }
  });
});
