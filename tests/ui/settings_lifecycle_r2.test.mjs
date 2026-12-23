import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import {
  collectIds,
  collectText,
  collectTooltips,
  createUiDriver,
  findById,
  nodeChildren,
  nodeHandler,
  nodeProps,
} from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

function mountLifecycle(opts = {}, driverOpts = {}) {
  const drv = createUiDriver(driverOpts);
  activeDrv = drv;
  drv.seedWorkspace();
  const { view, cx } = drv.mountView("keep-settings", { tab: "automation", ...opts });
  return { drv, view, cx, core: drv.core };
}

const nodeBox = (tree, id) => {
  const p = nodeProps(findById(tree, id).node) || {};
  return { left: p.left, top: p.top, w: p.w, h: p.h };
};

const NODES = ["act", "snz", "set", "arc", "del", "wt"];
const IN_BOX = [
  ["child", "act"],
  ["sleep", "set"],
  ["resume", "set"],
  ["snzsleep", "snz"],
  ["snzresume", "snz"],
];
const EDGES = ["child", "settle", "sleep", "resume", "snztimes", "wake", "snzsleep", "cleanup"];

describe("Settings thread lifecycle (round 2)", () => {
  test("graph layout does not depend on setting values", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      const boxes = (tree) =>
        Object.fromEntries(
          [...NODES.map((k) => `set-lc-node-${k}`), ...EDGES.map((k) => `set-lc-slot-${k}`)].map((id) => [
            id,
            nodeBox(tree, id),
          ])
        );
      const before = boxes(view.render(cx));
      for (const [id, box] of Object.entries(before)) assert.ok(box.w > 0, `${id} has a width`);
      for (const action of ["worktree_only", "archive_thread", "delete_thread"]) {
        core.updateFleetSettings({
          settledThreadCleanupAction: action,
          sidebarAutoSettleAfterDays: 30,
          sidebarAutoSettleOnMerge: true,
          worktreeCleanup: { ...core.getFleetSettings().worktreeCleanup, mode: "custom", worktreeSettledAfterDays: 30 },
        });
        assert.deepEqual(boxes(view.render(cx)), before, `nodes keep their place and size for ${action}`);
      }
    } finally {
      view.close?.();
    }
  });

  test("at 940px every chip sits on its own line, clear of other lines and nodes, and sleep rules stand in their box", () => {
    const { drv, view, cx, core } = mountLifecycle();
    const overlaps = (a, b) =>
      a.left < b.left + b.w && b.left < a.left + a.w && a.top < b.top + b.h && b.top < a.top + a.h;
    try {
      drv.host.gpuiWindow = { viewport_size: () => ({ width: 1440, height: 900 }) };
      for (const language of ["en", "ko"]) {
        core.updateSettings({ language });
        for (const action of ["archive_thread", "delete_thread", "worktree_only"]) {
          core.updateFleetSettings({
            settledThreadCleanupAction: action,
            worktreeCleanup: {
              ...core.getFleetSettings().worktreeCleanup,
              mode: "custom",
              worktreeSettledAfterDays: 7,
            },
          });
          const tree = view.render(cx);
          const at = `${language}, ${action}`;
          const graph = nodeProps(findById(tree, "set-lc-graph").node);
          assert.ok(graph, `${at}: the graph fits`);
          const nodes = NODES.map((k) => [k, nodeBox(tree, `set-lc-node-${k}`)]);
          // A click strip is its line segment grown by 7px on every side.
          const segments = collectIds(tree)
            .filter((id) => id.startsWith("set-lc-hit-"))
            .map((id) => {
              const s = nodeBox(tree, id);
              return {
                edge: id.split("-")[3],
                left: s.left + 7,
                top: s.top + 7,
                w: s.w - 14,
                h: s.h - 14,
              };
            });
          for (const k of ["arc", "del", "wt"]) {
            const n = nodeBox(tree, `set-lc-node-${k}`);
            assert.ok(
              segments.some((s) => s.edge === "cleanup" && s.left + s.w === n.left && s.top === n.top + n.h / 2),
              `${at}: the cleanup line reaches ${k}`
            );
          }
          for (const edge of ["snztimes", "wake"]) {
            const chip = nodeBox(tree, `set-lc-slot-${edge}`);
            const [above, below] = ["act", "snz"].map((k) => nodeBox(tree, `set-lc-node-${k}`));
            const lane = chip.left + chip.w / 2;
            assert.ok(
              chip.top - (above.top + above.h) >= 16 && below.top - (chip.top + chip.h) >= 16,
              `${at}: ${edge}`
            );
            for (const n of [above, below])
              assert.ok(lane > n.left && lane < n.left + n.w, `${at}: ${edge} meets both`);
          }
          for (const [edge, from, to] of [
            ["settle", "act", "set"],
            ["cleanup", "set", "arc"],
          ]) {
            const [chip, a, b] = [`slot-${edge}`, `node-${from}`, `node-${to}`].map((id) =>
              nodeBox(tree, `set-lc-${id}`)
            );
            const left = chip.left - (a.left + a.w);
            const right = b.left - (chip.left + chip.w);
            assert.ok(Math.min(left, right) >= 16 && Math.abs(left - right) <= 2, `${at}: ${edge} ${left}/${right}`);
          }
          const edges = (id) => {
            const b = nodeBox(tree, `set-lc-${id}`);
            return [b.left, b.left + b.w];
          };
          const [left, right] = edges("node-act");
          assert.deepEqual(edges("node-snz"), [left, right], `${at}: Snoozed is as wide as Active`);
          assert.deepEqual([edges("slot-snztimes")[0], edges("slot-wake")[1]], [left, right], `${at}: Snooze and Wake`);
          for (const k of ["act", "snz", "set"]) {
            const n = nodeBox(tree, `set-lc-node-${k}`);
            const chips = IN_BOX.filter(([, box]) => box === k).map(([slot]) => nodeBox(tree, `set-lc-slot-${slot}`));
            assert.deepEqual(
              chips.map((chip) => [chip.left - n.left, chip.top - n.top]),
              chips.map((_, i) => [12, 40 + 26 * i]),
              `${at}: the chips of ${k} stack under its title`
            );
          }
          assert.ok(collectText(findById(tree, "set-lc-chip-worktree").node).length === 3, `${at}: worktree row`);
          for (const [slot, k] of IN_BOX) {
            const [chip, n] = [`slot-${slot}`, `node-${k}`].map((id) => nodeBox(tree, `set-lc-${id}`));
            assert.ok(
              chip.left >= n.left + 12 &&
                chip.left + chip.w <= n.left + n.w - 12 &&
                chip.top > n.top &&
                chip.top + chip.h < n.top + n.h,
              `${at}: ${slot} stands inside ${k}`
            );
          }
          for (const edge of EDGES.filter((id) => !IN_BOX.some(([slot]) => slot === id))) {
            const chip = nodeBox(tree, `set-lc-slot-${edge}`);
            assert.ok(chip.left >= 0 && chip.left + chip.w <= graph.w, `${at}: ${edge} stays inside the graph`);
            const cx0 = chip.left + chip.w / 2;
            const cy0 = chip.top + chip.h / 2;
            assert.ok(
              segments.some(
                (s) =>
                  s.edge === edge &&
                  (s.h === 0
                    ? s.top === cy0 && s.left < cx0 && cx0 < s.left + s.w
                    : s.left === cx0 && s.top < cy0 && cy0 < s.top + s.h)
              ),
              `${at}: ${edge} is centered on its own line`
            );
            for (const s of segments) {
              // A line has no thickness here, so the chip is grown by a pixel to count a touch as a hit.
              const grown = { left: chip.left - 1, top: chip.top - 1, w: chip.w + 2, h: chip.h + 2 };
              assert.ok(s.edge === edge || !overlaps(grown, s), `${at}: ${edge} is clear of the ${s.edge} line`);
            }
            for (const [k, n] of nodes) assert.ok(!overlaps(chip, n), `${at}: ${edge} is clear of node ${k}`);
            for (const other of EDGES) {
              assert.ok(
                other === edge || !overlaps(chip, nodeBox(tree, `set-lc-slot-${other}`)),
                `${at}: ${edge} is clear of ${other}`
              );
            }
          }
        }
      }
    } finally {
      drv.host.gpuiWindow = undefined;
      view.close?.();
    }
  });

  test("the default sidebar layout is a choice of its own, and changing a value leaves every card", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "display" });
    try {
      const selected = () => {
        const tree = view.render(cx);
        const cards = ["default", "inbox", "projects", "compact"].filter((id) =>
          /icons\/check\b/.test(JSON.stringify(findById(tree, `set-preset-sidebar-${id}`).node))
        );
        return { cards, custom: collectIds(tree).includes("set-preset-sidebar-state") };
      };
      assert.deepEqual(selected(), { cards: ["default"], custom: false });
      drv.clickElement(view.render(cx), "set-preset-sidebar-projects");
      assert.deepEqual(selected(), { cards: ["projects"], custom: false });
      core.updateSettings({ uxQuietChrome: true });
      assert.deepEqual(selected(), { cards: [], custom: true });
      drv.clickElement(view.render(cx), "set-preset-sidebar-default");
      assert.deepEqual(selected(), { cards: ["default"], custom: false });
      assert.equal(core.getSettings().boringSidebarEnabled, core.DEFAULT_SETTINGS.boringSidebarEnabled);
    } finally {
      view.close?.();
    }
  });

  test("a control does nothing while the rule it depends on is off", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      const wc = () => core.getFleetSettings().worktreeCleanup;
      core.updateFleetSettings({ worktreeCleanup: { ...wc(), mode: "off", worktreeOnDelete: false } });
      view._lcSel = "worktree";
      const off = view.render(cx);
      assert.equal(nodeHandler(findById(off, "set-wc-del").node, "click"), undefined, "switch is off limits");
      assert.equal(nodeHandler(findById(off, "set-wc-keep-tracked-changes").node, "click"), undefined);
      drv.clickElement(off, "set-wc-go-cleanup");
      assert.equal(view._lcSel, "cleanup", "the note leads to the rule that is off");
      core.updateFleetSettings({ worktreeCleanup: { ...wc(), mode: "custom" } });
      view._lcSel = "worktree";
      drv.clickElement(view.render(cx), "set-wc-del");
      assert.equal(wc().worktreeOnDelete, true);
      view.tab = "display";
      core.updateSettings({ boringSidebarEnabled: false });
      assert.equal(nodeHandler(findById(view.render(cx), "set-boring-ml").node, "click"), undefined);
      core.updateSettings({ boringSidebarEnabled: true });
      assert.equal(typeof nodeHandler(findById(view.render(cx), "set-boring-ml").node, "click"), "function");
    } finally {
      view.close?.();
    }
  });

  test("a dialog too narrow for the graph lists the same rules, and a row opens its settings", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      drv.host.gpuiWindow = { viewport_size: () => ({ width: 800, height: 900 }) };
      const tree = view.render(cx);
      const ids = collectIds(tree);
      assert.ok(!ids.includes("set-lc-graph"), "list instead of graph");
      for (const edge of EDGES) assert.ok(ids.includes(`set-lc-chip-${edge}`), `${edge} is listed`);
      assert.ok(!ids.some((id) => id.startsWith("set-lc-detail-")), "every rule starts closed");
      const at = (id) => collectIds(view.render(cx)).indexOf(id);
      drv.clickElement(tree, "set-lc-chip-settle");
      assert.ok(at("set-lc-chip-settle") < at("set-as-days-row") && at("set-as-days-row") < at("set-lc-chip-sleep"));
      drv.clickElement(view.render(cx), "set-lc-chip-worktree");
      assert.ok(at("set-wc-keep-never") >= 0 && at("set-as-days-row") < 0, "one rule is open at a time");
      drv.clickElement(view.render(cx), "set-lc-chip-worktree");
      assert.ok(at("set-wc-keep-never") < 0, "picking the open rule closes it");
    } finally {
      drv.host.gpuiWindow = undefined;
      view.close?.();
    }
  });

  test("the tab opens on the first rule, and picking its chip keeps the pane open", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      const tree = view.render(cx);
      assert.ok(collectIds(tree).includes("set-as-days-row"));
      drv.clickElement(tree, "set-lc-chip-settle");
      assert.ok(collectIds(view.render(cx)).includes("set-as-days-row"));
    } finally {
      view.close?.();
    }
  });

  test("the retired ‘if idle’ rule has no edge, chip or setting", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      const ids = collectIds(view.render(cx));
      assert.ok(!ids.some((id) => id.includes("inactive")), "no inactive chip, line or row");
      assert.ok(ids.includes("set-lc-chip-cleanup"), "cleanup chip still there");
    } finally {
      view.close?.();
    }
  });

  test("the sub-agent rule opens from the Active box and writes childAwaitMode", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      assert.equal(core.getFleetSettings().childAwaitMode, "auto", "default is auto");
      drv.clickElement(view.render(cx), "set-lc-chip-child");
      const tree = view.render(cx);
      drv.clickElement(tree, "set-child-await-manual");
      assert.equal(core.getFleetSettings().childAwaitMode, "manual");
      view._lcSel = "settle";
      assert.ok(!collectIds(view.render(cx)).includes("set-child-await-row"), "not a rule about settling");
    } finally {
      view.close?.();
    }
  });

  test("‘always remove’ asks before it changes protection", async () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      view._lcSel = "worktree";
      const before = drv.host.overlays.length;
      drv.clickElement(view.render(cx), "set-wc-keep-never");
      assert.equal(
        core.getFleetSettings().worktreeCleanup.worktreeKeepWhen,
        "uncommitted-changes",
        "one click changes nothing"
      );
      assert.equal(drv.host.overlays.length, before + 1, "a confirmation opens");
      const spec = drv.host.overlays.at(-1).spec;
      assert.equal(spec.mod, "keep-confirm");
      assert.equal(spec.props.action.type, "worktreeKeepNever");
      assert.equal(spec.props.action.scope, null);
      const { view: cfView, cx: cfCx } = drv.mountView("keep-confirm", spec.props);
      await cfView.runAction(spec.props.action, cfCx);
      assert.equal(core.getFleetSettings().worktreeCleanup.worktreeKeepWhen, "never", "confirming writes never");
      cfView.close?.();
      drv.clickElement(view.render(cx), "set-wc-keep-any-local-files");
      assert.equal(
        core.getFleetSettings().worktreeCleanup.worktreeKeepWhen,
        "any-local-files",
        "safe levels apply at once"
      );
    } finally {
      view.close?.();
    }
  });

  test("custom values name the preset they differ from, and reset goes back to that preset", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      drv.clickElement(view.render(cx), "set-preset-policy-balanced");
      core.updateFleetSettings({ sidebarAutoSettleAfterDays: 14 });
      view._lcSel = "settle";
      const tree = view.render(cx);
      const name = core.t("settings.presetPolicyBalancedTitle");
      const want = core.t("settings.lcInPreset", { name, value: core.t("time.daysCount", { n: 7 }) });
      assert.ok(collectText(tree).join(" ").includes(want), `badge says ${want}`);
      drv.clickElement(tree, "set-as-days-reset");
      assert.equal(core.getFleetSettings().sidebarAutoSettleAfterDays, 7, "reset returns to the preset value");
    } finally {
      view.close?.();
    }
  });

  test("a rule opened in the narrow list scrolls its settings into view", async () => {
    const { drv, view, cx } = mountLifecycle({}, { virtualClock: true });
    try {
      drv.host.gpuiWindow = { viewport_size: () => ({ width: 900, height: 640 }) };
      const calls = view.tabScrolls.automation.scrollToCalls;
      calls.length = 0;
      // A spawned task starts a microtask after the click; only then does its first sleep join the clock.
      const click = async () => {
        drv.clickElement(view.render(cx), "set-lc-chip-worktree");
        await drv.clock.advance(0);
      };
      const row = EDGES.length + 1;
      await click();
      await drv.clock.advance(32);
      assert.deepEqual(calls, [row], "the last row, once its settings are laid out");
      await drv.clock.advance(32);
      assert.deepEqual(calls, [row, row], "and again from its top when it is too tall");
      await click();
      await click();
      await drv.clock.advance(32);
      calls.length = 0;
      await click();
      await drv.clock.advance(200);
      assert.deepEqual(calls, [], "closing a rule scrolls nothing");
    } finally {
      drv.host.gpuiWindow = undefined;
      view.close?.();
    }
  });

  test("the cleanup rule keeps its name in the graph and the list, and its pane names every outcome", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      const name = core.t("settings.lcCleanupTitle");
      const off = core.t("settings.lcValOff");
      for (const [width, want] of [
        [1440, [`${name}:`, off]],
        [900, [name, off]],
      ]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width, height: 900 }) };
        const chip = findById(view.render(cx), "set-lc-chip-cleanup").node;
        assert.deepEqual(collectText(chip), want, `at ${width}px`);
      }
      view._lcSel = "cleanup";
      view._lcListOpen = true;
      const ids = collectIds(view.render(cx));
      for (const action of ["archive_thread", "delete_thread", "worktree_only"])
        assert.ok(ids.includes(`wcact-${action}`), action);
    } finally {
      drv.host.gpuiWindow = undefined;
      view.close?.();
    }
  });

  test("cleanup pane separates what runs the rule from what skips it", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      core.updateFleetSettings({
        worktreeCleanup: { ...core.getFleetSettings().worktreeCleanup, mode: "custom", worktreeSettledAfterDays: 7 },
      });
      view._lcSel = "cleanup";
      const tree = view.render(cx);
      const txt = collectText(tree).join(" ");
      assert.ok(txt.includes(core.t("settings.lcRunsIfAny")) && txt.includes(core.t("settings.lcSkipsIf")));
      assert.ok(txt.includes(core.t("settings.lcUnchangedDescWait", { n: 7 })), "unchanged row says it waits");
      drv.clickElement(tree, "set-wc-go-protect");
      assert.equal(view._lcSel, "worktree", "protection link opens the worktree pane");
    } finally {
      view.close?.();
    }
  });

  test("preset cards name their values as text, and custom values in full on hover", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      for (const choice of ["safe", "balanced", "lean", "custom"]) {
        if (choice === "custom") core.updateFleetSettings({ unloadGraceSeconds: 3600 });
        else drv.clickElement(view.render(cx), `set-preset-policy-${choice}`);
        const tree = view.render(cx);
        for (const id of ["safe", "balanced", "lean"]) {
          const card = findById(tree, `set-preset-policy-${id}`).node;
          assert.equal(nodeChildren(card).length, 2, `${id} is a title over its values`);
          assert.ok(!collectText(card).some((text) => /undefined|settings\./.test(text)), `${id} names its values`);
        }
        assert.equal(collectIds(tree).includes("set-preset-custom"), choice === "custom", `${choice}: custom line`);
        assert.equal(collectIds(tree).includes("set-preset-policy-revert"), choice === "custom", `${choice}: revert`);
        if (choice === "custom") {
          assert.ok(
            collectTooltips(tree)
              .get("set-preset-custom")
              .includes(core.t("settings.lcPillSleepSecs", { n: 3600 }))
          );
        }
      }
    } finally {
      view.close();
    }
  });

  test("preset cards share a row only when three fit at the current font size", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      for (const [width, font, stacked] of [
        [1440, 13, false],
        [640, 13, true],
        [1440, 24, true],
      ]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width, height: 820 }) };
        drv.host.settings.ui_font_size = font;
        const tree = view.render(cx);
        const cards = nodeProps(findById(tree, "set-preset-cards").node);
        assert.equal(Object.hasOwn(cards, "items_stretch"), !stacked, `width ${width}, font ${font}`);
      }
    } finally {
      view.close();
    }
  });

  test("the dialog has one height on every tab, less only in a short window", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      drv.host.shared.set("keep.localSettingsOverrides", { unloadGraceSeconds: 77 });
      for (const [height, expected] of [
        [1400, 640],
        [820, 640],
        [640, Math.floor((640 - 48) * 0.92)],
      ]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width: 1440, height }) };
        for (const tab of ["display", "storage", "system", "automation"]) {
          drv.clickElement(view.render(cx), `set-nav-${tab}`);
          const tree = view.render(cx);
          assert.equal(nodeProps(findById(tree, "keep-settings-card").node).h, expected, `${tab} at ${height}px`);
        }
        view.searchInput.set_value("git");
        assert.equal(nodeProps(findById(view.render(cx), "keep-settings-card").node).h, expected, "search results");
        view.searchInput.set_value("");
      }
    } finally {
      drv.host.gpuiWindow = undefined;
      view.close?.();
    }
  });

  test("the machine choice ends the title of the section it governs, under one label", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      drv.host.shared.set("keep.localSettingsOverrides", { unloadGraceSeconds: 77 });
      for (const [tab, section] of [
        ["automation", "set-lc-top"],
        ["storage", "set-card-paths-git"],
        ["system", "set-card-handoff"],
      ]) {
        drv.clickElement(view.render(cx), `set-nav-${tab}`);
        const tree = view.render(cx);
        const { node, path } = findById(tree, "set-scope-dd-btn");
        assert.ok(collectText(node).includes(`${core.t("settings.appliesTo")}:`), tab);
        assert.ok(path.includes(findById(tree, section).node), `${tab}: inside ${section}`);
      }
    } finally {
      view.close?.();
    }
  });

  test("System chooses machines with the same menu, one per section", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "system" });
    try {
      drv.host.shared.set("keep.localSettingsOverrides", { unloadGraceSeconds: 77 });
      drv.clickElement(view.render(cx), "set-scope-dd-btn");
      drv.clickElement(view.render(cx), "set-scope-dd-local");
      const tree = view.render(cx);
      assert.equal(view._targetScope, core.LOCAL_SCOPE_ID);
      assert.ok(!collectIds(tree).includes("set-scope-dd-menu"), "picking a machine closes the menu");
    } finally {
      view.close?.();
    }
  });

  test("an inherited project cell reads Default and names the value in force on hover", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "storage" });
    try {
      const cells = () => collectText(findById(view.render(cx), "pc-proj-0").node);
      core.updateFleetSettings({ gitAutoFetchMinutes: 0 });
      const inherited = core.t("settings.pcInherit");
      const inForce = () => collectTooltips(view.render(cx)).get("pc-proj-0-value-1");
      assert.equal(cells().filter((text) => text === inherited).length, 3, "nothing is overridden");
      assert.equal(inForce(), `${inherited}: ${core.t("settings.lcOff")}`);
      drv.clickElement(view.render(cx), "pc-proj-0-toggle");
      drv.clickElement(view.render(cx), "pc-fetch-mode-0-custom");
      assert.ok(cells().includes(core.t("time.min", { n: 15 })), "an override shows its value");
      assert.equal(inForce(), undefined);
    } finally {
      view.close?.();
    }
  });

  test("the archive is no longer a settings card", () => {
    const { drv, view, cx } = mountLifecycle({ tab: "system" });
    try {
      const ids = collectIds(view.render(cx));
      assert.ok(!ids.some((id) => id.startsWith("arch-rest-") || id === "set-card-archived"));
    } finally {
      view.close?.();
    }
  });
});
