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

function mountLifecycle(opts = {}) {
  const drv = createUiDriver();
  activeDrv = drv;
  drv.seedWorkspace();
  const { view, cx } = drv.mountView("keep-settings", { tab: "automation", ...opts });
  return { drv, view, cx, core: drv.core };
}

/** Every lifecycle setting, by the card that holds it. */
const GROUPS = {
  "set-lc-settle": ["set-as-days-row", "set-as-merge-row", "set-as-keeppr-row"],
  "set-lc-sleep": ["set-mem-unload-row", "set-mem-snz-row", "set-mem-grace-row", "set-mem-res-row"],
  "set-lc-snooze": ["set-lc-snooze-times", "set-snooze-wake-policy-row"],
  "set-lc-cleanup": [
    "set-wcmode-row",
    "set-wc-act-row",
    "set-wc-stld-row",
    "set-wc-mrg-row",
    "set-wc-unch-row",
    "set-wc-del-row",
    "set-wc-close-row",
    "set-wc-keep-row",
    "set-delete-now",
    "set-wc-go-archive",
  ],
  "set-lc-children": ["set-child-await-row"],
};
describe("Settings thread lifecycle (round 2)", () => {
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

  test("a control does nothing while the setting it depends on is off", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "display" });
    try {
      core.updateSettings({ boringSidebarEnabled: false });
      assert.equal(nodeHandler(findById(view.render(cx), "set-boring-ml").node, "click"), undefined);
      core.updateSettings({ boringSidebarEnabled: true });
      assert.equal(typeof nodeHandler(findById(view.render(cx), "set-boring-ml").node, "click"), "function");
      view.tab = "automation";
      core.updateFleetSettings({ sidebarAutoSettleAfterDays: null });
      assert.equal(nodeHandler(findById(view.render(cx), "set-as-keeppr").node, "click"), undefined);
    } finally {
      view.close?.();
    }
  });

  test("every lifecycle setting is a row in its group, at every width, with nothing to pick first", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      core.updateFleetSettings({
        settledThreadCleanupAction: "archive_thread",
        worktreeCleanup: { ...core.getFleetSettings().worktreeCleanup, worktreeSettledAfterDays: 7 },
      });
      for (const width of [1440, 900, 640]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width, height: 640 }) };
        const tree = view.render(cx);
        for (const [group, controls] of Object.entries(GROUPS)) {
          const ids = collectIds(findById(tree, group).node);
          for (const id of controls) assert.ok(ids.includes(id), `${id} in ${group} at ${width}px`);
        }
      }
    } finally {
      drv.host.gpuiWindow = undefined;
      view.close?.();
    }
  });

  test("search finds every lifecycle row and lands on its group", () => {
    const { drv, view, cx } = mountLifecycle({ tab: "display" });
    try {
      const rows = Object.entries(GROUPS).flatMap(([group, ids]) =>
        ids.filter((id) => id.endsWith("-row")).map((id) => [group, id.slice(0, -4)])
      );
      view.searchInput.set_value("thread lifecycle");
      const count = collectIds(view.render(cx)).filter((id) => /^set-search-result-\d+$/.test(id)).length;
      const landed = new Map();
      for (let i = 0; i < count; i++) {
        view.searchInput.set_value("thread lifecycle");
        drv.clickElement(view.render(cx), `set-search-result-${i}`);
        if (view.tab === "automation") landed.set(view._flash ?? `group:${view._reveal}`, view._reveal);
        view.render(cx);
      }
      for (const [group, id] of rows) {
        assert.equal(landed.get(id), group, id);
      }
      assert.ok(landed.has("group:set-lc-snooze"), "snooze times");
    } finally {
      view.close?.();
    }
  });

  test("the sub-agent row writes childAwaitMode", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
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

  test("preset cards name their values as text, and custom values in full on hover", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      for (const choice of ["safe", "balanced", "lean", "custom"]) {
        if (choice === "custom") core.updateFleetSettings({ unloadGraceSeconds: 3600 });
        else drv.clickElement(view.render(cx), `set-preset-policy-${choice}`);
        const asked = drv.host.overlays.pop();
        if (asked) core.applyScopeEdit(null, asked.spec.props.action.edit);
        const tree = view.render(cx);
        for (const id of ["safe", "balanced", "lean"]) {
          const card = findById(tree, `set-preset-policy-${id}`).node;
          assert.equal(nodeChildren(card).length, 2, `${id} is a title over its values`);
          assert.ok(!collectText(card).some((text) => /undefined|settings\./.test(text)), `${id} names its values`);
          const fields = collectText(card)
            .at(-1)
            .split(" · ")
            .map((field) => field.split(" ")[0]);
          assert.deepEqual(fields, ["Settle", "Sleep", "Cleanup"], `${id} compares with the others`);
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
        ["automation", "set-lc-presets"],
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

  test("the overrides table has one column until a project has an override, then shows every value", () => {
    const { drv, view, cx, core } = mountLifecycle({ tab: "storage" });
    try {
      core.mutateState((d) => {
        for (const name of ["one", "two"]) {
          const key = `local::/r/${name}`;
          d.projects[key] = { key, machine: null, name, folder: `/r/${name}` };
        }
      });
      const card = () => findById(view.render(cx), "set-card-project-rules").node;
      const count = (key) => collectText(card()).filter((text) => text === core.t(key)).length;
      const tooltip = (id) => collectTooltips(view.render(cx)).get(id);
      const shown = (idx) =>
        [0, 1, 2].flatMap((i) => collectText(findById(view.render(cx), `pc-proj-${idx}-value-${i}`).node));
      core.updateFleetSettings({ gitAutoFetchMinutes: 0 });
      const projects = collectIds(card()).filter((id) => /^pc-proj-\d+$/.test(id)).length;
      assert.ok(projects >= 2);
      assert.equal(count("settings.pcOverrides"), 1);
      assert.equal(count("settings.pcCleanup"), 0);
      assert.equal(count("settings.pcNoOverrides"), projects);
      const off = `${core.t("settings.gitAutoFetchTitle")}: ${core.t("settings.lcOff")}`;
      assert.ok(tooltip("pc-proj-0-none").split("\n").includes(off));

      drv.clickElement(view.render(cx), "pc-proj-0-toggle");
      drv.clickElement(view.render(cx), "pc-fetch-mode-0-custom");
      drv.clickElement(view.render(cx), "pc-proj-0-toggle");
      assert.equal(count("settings.pcOverrides"), 0);
      assert.equal(count("settings.pcNoOverrides"), 0);
      assert.equal(count("settings.pcCleanup"), 1);
      const [on, auto] = [core.t("settings.lcOn"), core.t("settings.handoffModeAutoShort")];
      assert.deepEqual(shown(0), [on, core.t("time.min", { n: 15 }), auto]);
      assert.deepEqual(shown(1), [on, core.t("settings.lcOff"), auto], "a project without overrides too");
      assert.equal(tooltip("pc-proj-0-value-0"), `${core.t("settings.pcInherit")}: ${on}`);
      assert.equal(tooltip("pc-proj-0-value-1"), undefined, "an override is not a default");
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
