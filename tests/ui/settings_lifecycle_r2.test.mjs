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
  nodeId,
  nodeProps,
  walkTree,
} from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

function mountLifecycle(opts = {}) {
  const drv = createUiDriver();
  activeDrv = drv;
  drv.seedWorkspace();
  const { view, cx } = drv.mountView("keep-settings", { tab: "automation", ...opts });
  return { drv, view, cx, core: drv.core };
}

/** Every lifecycle control, by the graph edge whose pane holds it. */
const PANES = {
  snztimes: ["set-lc-snooze-times"],
  wake: ["set-snooze-wake-policy-row"],
  snzsleep: ["set-mem-snz-row"],
  sleep: ["set-mem-unload-row", "set-mem-grace-row"],
  resume: ["set-mem-res-row"],
  settle: ["set-as-days-row", "set-as-merge-row", "set-as-keeppr-row", "set-child-await-row"],
  cleanup: [
    "set-wcmode-row",
    "set-wc-act-row",
    "set-wc-stld-row",
    "set-wc-mrg-row",
    "set-wc-unch-row",
    "set-wc-go-protect",
    "set-wc-go-archive",
    "set-delete-now",
  ],
  worktree: ["set-wc-del-row", "set-wc-close-row", "set-wc-keep-row"],
};
const NODES = ["act", "snz", "set", "slp", "arc", "del", "wt"];

const box = (tree, id) => {
  const { left, top, w, h } = nodeProps(findById(tree, id).node);
  return { left, top, w, h };
};
const chipText = (tree, edge) => collectText(findById(tree, `set-lc-chip-${edge}`).node);

describe("Settings thread lifecycle (round 2)", () => {
  test("three sidebar layouts have a card; the head names the default and a mix of values", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "display" });
    try {
      const selected = () => {
        const tree = view.render(cx);
        const cards = ["inbox", "projects", "compact"].filter((id) =>
          /icons\/check\b/.test(JSON.stringify(findById(tree, `set-preset-sidebar-${id}`).node))
        );
        const state = findById(tree, "set-preset-sidebar-state")?.node;
        return {
          cards,
          state: state ? collectText(state).join("") : null,
          reset: collectIds(tree).includes("set-preset-sidebar-default"),
        };
      };
      const byDefault = { cards: [], state: core.t("settings.presetSidebarDefaultTitle"), reset: false };
      assert.deepEqual(selected(), byDefault);
      drv.clickElement(view.render(cx), "set-preset-sidebar-projects");
      assert.deepEqual(selected(), { cards: ["projects"], state: null, reset: true });
      core.updateSettings({ uxQuietChrome: true });
      assert.deepEqual(selected(), { cards: [], state: core.t("settings.presetSidebarCustom"), reset: true });
      drv.clickElement(view.render(cx), "set-preset-sidebar-default");
      assert.deepEqual(selected(), byDefault);
      assert.equal(core.getSettings().boringSidebarEnabled, core.DEFAULT_SETTINGS.boringSidebarEnabled);
    } finally {
      view.close?.();
    }
  });

  test("a control does nothing while the setting it depends on is off", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "display" });
    try {
      core.updateSettings({ boringSidebarEnabled: false });
      assert.equal(nodeHandler(findById(view.render(cx), "set-boring-ml").node, "click"), undefined);
      core.updateSettings({ boringSidebarEnabled: true });
      assert.equal(typeof nodeHandler(findById(view.render(cx), "set-boring-ml").node, "click"), "function");
      view.tab = "automation";
      view._lcSel = "settle";
      core.updateFleetSettings({ sidebarAutoSettleAfterDays: null });
      assert.equal(nodeHandler(findById(view.render(cx), "set-as-keeppr").node, "click"), undefined);
    } finally {
      view.close?.();
    }
  });

  test("a click on a chip or its line opens the pane with that condition's settings", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      core.updateFleetSettings({
        settledThreadCleanupAction: "archive_thread",
        worktreeCleanup: { ...core.getFleetSettings().worktreeCleanup, worktreeSettledAfterDays: 7 },
      });
      const all = Object.values(PANES).flat();
      const empty = view.render(cx);
      assert.ok(findById(empty, "set-lc-detail-empty").node);
      assert.ok(collectText(empty).includes(core.t("settings.lcDetailEmpty")));
      for (const id of all) assert.ok(!findById(empty, id).node, `${id} needs a pane`);
      for (const [edge, controls] of Object.entries(PANES)) {
        drv.clickElement(view.render(cx), `set-lc-chip-${edge}`);
        const tree = view.render(cx);
        const pane = collectIds(findById(tree, `set-lc-detail-${edge}`).node);
        assert.deepEqual(
          all.filter((id) => pane.includes(id)),
          controls,
          edge
        );
        assert.ok(findById(tree, "set-lc-graph").node, "the graph stays");
        // The chosen chip again closes the pane; its line opens it too.
        drv.clickElement(tree, `set-lc-chip-${edge}`);
        const closed = view.render(cx);
        assert.ok(findById(closed, "set-lc-detail-empty").node);
        drv.clickElement(
          closed,
          collectIds(closed).find((id) => id.startsWith(`set-lc-hit-${edge}-`))
        );
        assert.ok(findById(view.render(cx), `set-lc-detail-${edge}`).node, `${edge} line`);
      }
      drv.clickElement(view.render(cx), "set-lc-detail-close");
      assert.equal(view._lcSel, null);
    } finally {
      view.close?.();
    }
  });

  test("graph layout does not depend on setting values and stays inside its frame", () => {
    const { view, cx, core } = mountLifecycle();
    try {
      const boxes = (tree) => NODES.map((k) => box(tree, `set-lc-node-${k}`));
      const before = boxes(view.render(cx));
      for (const action of ["worktree_only", "archive_thread", "delete_thread"]) {
        core.updateFleetSettings({
          settledThreadCleanupAction: action,
          sidebarAutoSettleAfterDays: 30,
          worktreeCleanup: {
            ...core.getFleetSettings().worktreeCleanup,
            mode: "custom",
            worktreeSettledAfterDays: 30,
          },
        });
        assert.deepEqual(boxes(view.render(cx)), before, `nodes keep their place for ${action}`);
      }
      // Anything past the right edge would make the graph scroll and cut its last column.
      const graph = findById(view.render(cx), "set-lc-graph").node;
      const { w } = nodeProps(graph);
      for (const child of nodeChildren(graph)) {
        const p = nodeProps(child);
        if (p?.w != null && p.left != null) assert.ok(p.left >= 0 && p.left + p.w <= w + 0.5, JSON.stringify(p));
      }
    } finally {
      view.close?.();
    }
  });

  test("a hovered preset previews its values on the graph and changes nothing", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      drv.clickElement(view.render(cx), "set-preset-policy-balanced");
      const hover = (on) => nodeHandler(findById(view.render(cx), "set-preset-policy-lean").node, "hover")(on, cx);
      const before = view.render(cx);
      const settings = JSON.stringify(core.getFleetSettings());
      hover(true);
      const peek = view.render(cx);
      assert.notDeepEqual(chipText(peek, "settle"), chipText(before, "settle"));
      assert.ok(chipText(peek, "cleanup").includes(core.t("settings.lcChipCleanupArchive")));
      const name = core.t("settings.presetPolicyLeanTitle");
      const hint = core.t("settings.lcPeekChanges", { name, n: "#" }).split("#")[0];
      assert.ok(collectText(peek).some((text) => text.startsWith(hint)));
      hover(false);
      const after = view.render(cx);
      assert.deepEqual(chipText(after, "settle"), chipText(before, "settle"));
      assert.ok(collectText(after).includes(core.t("settings.lcPeekHint")));
      assert.equal(JSON.stringify(core.getFleetSettings()), settings);
    } finally {
      view.close?.();
    }
  });

  test("the cleanup and worktree panes lead to each other", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      view._lcSel = "cleanup";
      drv.clickElement(view.render(cx), "set-wc-go-protect");
      assert.equal(view._lcSel, "worktree");
      assert.ok(!collectIds(view.render(cx)).includes("set-wc-go-cleanup"));
      core.updateFleetSettings({ worktreeCleanup: { ...core.getFleetSettings().worktreeCleanup, mode: "off" } });
      drv.clickElement(view.render(cx), "set-wc-go-cleanup");
      assert.equal(view._lcSel, "cleanup", "the switch that stops the worktree rules");
    } finally {
      view.close?.();
    }
  });

  test("search finds every lifecycle row and lands on its edge and pane", () => {
    const { drv, view, cx } = mountLifecycle({ tab: "display" });
    try {
      const rows = Object.entries(PANES).flatMap(([edge, ids]) =>
        ids.filter((id) => id.endsWith("-row")).map((id) => [edge, id.slice(0, -4)])
      );
      view.searchInput.set_value("thread lifecycle");
      const count = collectIds(view.render(cx)).filter((id) => /^set-search-result-\d+$/.test(id)).length;
      const landed = new Map();
      for (let i = 0; i < count; i++) {
        view._lcSel = null;
        view.searchInput.set_value("thread lifecycle");
        drv.clickElement(view.render(cx), `set-search-result-${i}`);
        if (view.tab !== "automation" || !view._lcSel) continue;
        landed.set(view._flash ?? `edge:${view._lcSel}`, view._lcSel);
        const pane = collectIds(findById(view.render(cx), `set-lc-detail-${view._lcSel}`).node);
        if (view._flash) assert.ok(pane.includes(`${view._flash}-row`), view._flash);
      }
      for (const [edge, id] of rows) assert.equal(landed.get(id), edge, id);
      assert.ok(landed.has("edge:snztimes"), "snooze times");
    } finally {
      view.close?.();
    }
  });

  test("the sub-agent row writes childAwaitMode", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      view._lcSel = "settle";
      assert.equal(core.getFleetSettings().childAwaitMode, "auto", "default is auto");
      drv.clickElement(view.render(cx), "set-child-await-manual");
      assert.equal(core.getFleetSettings().childAwaitMode, "manual");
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
      assert.equal(spec.props.action.type, "scopeEdit");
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

  test("four preset cards show their values as pills, Custom only while no preset applies", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      for (const choice of ["safe", "balanced", "lean", "custom"]) {
        if (choice === "custom") core.updateFleetSettings({ unloadGraceSeconds: 3600 });
        else drv.clickElement(view.render(cx), `set-preset-policy-${choice}`);
        const asked = drv.host.overlays.pop();
        if (asked) core.applyScopeEdit(null, asked.spec.props.action.edit);
        const tree = view.render(cx);
        const ids = collectIds(tree);
        for (const id of ["safe", "balanced", "lean", "custom"]) {
          const [title, values] = nodeChildren(findById(tree, `set-preset-policy-${id}`).node);
          assert.equal(nodeProps(values).h, nodeProps(title).h, `${id} uses one line below the title`);
          const pills = ids.filter((x) => new RegExp(`^set-preset-${id}-\\d$`).test(x)).length;
          assert.equal(pills, id !== "custom" || choice === "custom" ? 3 : 0, `${id} with ${choice} on`);
        }
        assert.equal(ids.includes("set-preset-policy-revert"), choice === "custom", `${choice}: revert`);
        if (choice === "custom") {
          assert.equal(
            collectTooltips(tree).get("set-preset-custom-1"),
            core.t("settings.lcPillSleepSecs", { n: 3600 })
          );
        }
      }
    } finally {
      view.close();
    }
  });

  test("preset pairs share a row only when four cards fit at the current font size", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      for (const [width, font, stacked] of [
        [1440, 13, false],
        [640, 13, true],
        [1440, 24, true],
      ]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width, height: 820 }) };
        drv.host.settings.ui_font_size = font;
        const { path } = findById(view.render(cx), "set-preset-policy-custom");
        assert.equal(Object.hasOwn(nodeProps(path.at(-2)), "w_full"), stacked, `width ${width}, font ${font}`);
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
        [1400, 1000],
        [820, Math.floor((820 - 48) * 0.92)],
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
        ["automation", "set-lc-main"],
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
      drv.host.machines.push({ name: "gpu-box", status: "connected" });
      const marked = () =>
        /icons\/monitor\b/.test(JSON.stringify(findById(view.render(cx), "set-ag-host-dd-btn").node));
      assert.ok(marked(), "agents are per machine while the other choice is All machines");
      drv.clickElement(view.render(cx), "set-scope-dd-btn");
      drv.clickElement(view.render(cx), "set-scope-dd-local");
      assert.ok(!marked(), "both choices name the same machine");
      const tree = view.render(cx);
      assert.equal(view._targetScope, core.LOCAL_SCOPE_ID);
      assert.ok(!collectIds(tree).includes("set-scope-dd-menu"), "picking a machine closes the menu");
    } finally {
      view.close?.();
    }
  });

  test("another machine starts from the default snooze times, and adding one keeps them", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      view._lcSel = "snztimes";
      const defaults = core.DEFAULT_SETTINGS.snoozePresets.length;
      drv.host.shared.set("keep.remoteV2Peers", { "gpu-box": true });
      view.selectTargetScope("gpu-box", cx);
      const times = () => core.getScopeSettings("gpu-box").snoozePresets?.length;
      assert.equal(times(), defaults);
      assert.equal(collectIds(view.render(cx)).filter((id) => /^snz-del-\d+$/.test(id)).length, defaults);
      drv.clickElement(view.render(cx), "snz-add-q-15m");
      assert.equal(times(), defaults + 1);
      core.updateFleetSettings({ snoozePresets: [{ id: "f1", kind: "after", minutes: 30 }] });
      core.resetScopeSettings("gpu-box", "snoozePresets");
      assert.equal(times(), 1, "without its own times it follows the shared ones");
    } finally {
      view.close?.();
    }
  });

  test("every project row edits its three rules in place and says what Default stands for", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "storage" });
    try {
      core.mutateState((d) => {
        for (const name of ["one", "two"]) {
          const key = `local::/r/${name}`;
          d.projects[key] = { key, machine: null, name, folder: `/r/${name}` };
        }
      });
      core.updateFleetSettings({ gitAutoFetchMinutes: 0 });
      const ids = () => collectIds(view.render(cx));
      const projects = ids().filter((id) => /^pc-proj-\d+$/.test(id)).length;
      assert.ok(projects >= 2);
      for (let i = 0; i < projects; i++) {
        for (const id of [`pcmode-${i}-off`, `pc-fetch-mode-${i}-off`, `pc-handoff-mode-${i}-custom`]) {
          assert.ok(ids().includes(id), id);
        }
      }
      const tips = collectTooltips(view.render(cx));
      const inherited = (value) => `${core.t("settings.pcInherit")}: ${value}`;
      assert.equal(tips.get("pc-cleanup-0"), inherited(core.t("settings.lcOn")));
      assert.equal(tips.get("pc-fetch-0"), inherited(core.t("settings.lcOff")));
      assert.equal(tips.get("pc-handoff-0"), inherited(core.t("settings.handoffModeAutoShort")));

      assert.ok(!ids().includes("pc-reset-0"));
      drv.clickElement(view.render(cx), "pc-fetch-mode-0-custom");
      assert.ok(ids().includes("pc-reset-0"));
      assert.ok(ids().includes("pc-fetch-interval-0-15"), "a custom rule opens its editor under the row");
      assert.ok(!ids().includes("pc-fetch-interval-1-15"));
    } finally {
      view.close?.();
    }
  });

  test("Tab goes through Display and System from top to bottom", () => {
    const { drv, view, cx } = mountLifecycle({ tab: "display" });
    try {
      drv.host.machines.push({ name: "gpu-box", status: "connected" });
      const walk = () => {
        const seen = [];
        for (let i = 0; i < 120; i++) {
          drv.pressKey(view.render(cx), null, "tab");
          walkTree(view.render(cx), (node) => {
            if ("aria_active_descendant" in (nodeProps(node) ?? {}) && !seen.includes(nodeId(node))) {
              seen.push(nodeId(node));
            }
          });
        }
        return seen;
      };
      const inOrder = (...wanted) => {
        const stops = walk();
        assert.deepEqual(
          stops.filter((id) => wanted.includes(id)),
          wanted
        );
      };
      view.render(cx);
      inOrder("set-preset-sidebar-inbox", "set-fav", "set-boring", "set-card-visual-density-toggle");
      view.tab = "system";
      view.render(cx);
      inOrder(
        "set-m-refresh",
        "set-m-rm-gpu-box",
        "set-m-add",
        "set-scope-dd-btn",
        "set-ho-adv-toggle",
        "set-host-look"
      );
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
