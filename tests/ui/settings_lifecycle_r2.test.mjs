import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import {
  collectIds,
  collectText,
  collectTooltips,
  createUiDriver,
  findById,
  nodeChildren,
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

const nodeBox = (drv, tree, id) => {
  const p = nodeProps(findById(tree, id).node) || {};
  return { left: p.left, top: p.top, w: p.w };
};

describe("Settings thread lifecycle (round 2)", () => {
  test("graph layout does not depend on setting values", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      const keys = ["act", "snz", "set", "slp", "arc", "del", "wt"];
      const boxes = (tree) => Object.fromEntries(keys.map((k) => [k, nodeBox(drv, tree, `set-lc-node-${k}`)]));
      const before = boxes(view.render(cx));
      for (const k of keys) assert.ok(before[k].w >= 140, `node ${k} has a width`);
      for (const action of ["worktree_only", "archive_thread", "delete_thread"]) {
        core.updateFleetSettings({
          settledThreadCleanupAction: action,
          sidebarAutoSettleAfterDays: 30,
          sidebarAutoSettleOnMerge: true,
          worktreeCleanup: { ...core.getFleetSettings().worktreeCleanup, mode: "custom", worktreeSettledAfterDays: 30 },
        });
        assert.deepEqual(boxes(view.render(cx)), before, `nodes keep their place and size for ${action}`);
      }
      // Icon pinned left, text centred: every node has the same inset on both sides.
      const node = nodeProps(findById(view.render(cx), "set-lc-node-arc").node);
      assert.equal(node.px, 34, "node keeps the icon inset on both sides so its text centres");
    } finally {
      view.close?.();
    }
  });

  test("a narrow dialog stacks the cleanup column instead of scrolling the graph sideways", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      for (const [width, stacked] of [
        [1440, false],
        [800, true],
      ]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width, height: 900 }) };
        const tree = view.render(cx);
        const graph = nodeProps(findById(tree, "set-lc-graph").node);
        assert.ok(graph.w <= Math.min(940, (width - 48) * 0.96) - 40, `graph fits a ${width}px window`);
        for (const key of ["act", "snz", "set", "slp", "arc", "del", "wt"]) {
          const box = nodeBox(drv, tree, `set-lc-node-${key}`);
          assert.ok(box.left >= 0 && box.left + box.w <= graph.w, `${key} stays inside the graph`);
        }
        const below = nodeBox(drv, tree, "set-lc-node-arc").top > nodeBox(drv, tree, "set-lc-node-slp").top;
        assert.equal(below, stacked, `cleanup results ${stacked ? "under" : "beside"} the list at ${width}px`);
      }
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

  test("child work mode lives in the Active → Settled pane and writes childAwaitMode", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      assert.equal(core.getFleetSettings().childAwaitMode, "auto", "default is auto");
      view._lcSel = "settle";
      const tree = view.render(cx);
      assert.ok(collectIds(tree).includes("set-child-await-row"), "child row in the settle pane");
      drv.clickElement(tree, "set-child-await-manual");
      assert.equal(core.getFleetSettings().childAwaitMode, "manual");
      view._lcSel = "sleep";
      assert.ok(!collectIds(view.render(cx)).includes("set-child-await-row"), "only in the settle pane");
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

  test("preset buttons reserve one value line across presets and custom values", () => {
    const { drv, view, cx, core } = mountLifecycle();
    try {
      for (const choice of ["safe", "balanced", "lean", "custom"]) {
        if (choice === "custom") core.updateFleetSettings({ unloadGraceSeconds: 3600 });
        else drv.clickElement(view.render(cx), `set-preset-policy-${choice}`);
        const tree = view.render(cx);
        for (const id of ["safe", "balanced", "lean", "custom"]) {
          const card = findById(tree, `set-preset-policy-${id}`).node;
          const [title, values] = nodeChildren(card);
          assert.equal(nodeProps(values).h, nodeProps(title).h, `${id} uses one line below the title`);
        }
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
    const { drv, view, cx, core } = mountLifecycle();
    try {
      core.updateFleetSettings({ unloadGraceSeconds: 86400, unloadSettledWhenIdle: true });
      for (const [width, font, stacked] of [
        [1440, 13, false],
        [640, 13, true],
        [1440, 24, true],
      ]) {
        drv.host.gpuiWindow = { viewport_size: () => ({ width, height: 820 }) };
        drv.host.settings.ui_font_size = font;
        const tree = view.render(cx);
        const path = findById(tree, "set-preset-policy-custom").path;
        assert.equal(Object.hasOwn(nodeProps(path.at(-2)), "w_full"), stacked, `width ${width}, font ${font}`);
        assert.ok(collectText(path.at(-1)).some((text) => text.includes("86400")));
      }
    } finally {
      view.close();
    }
  });

  test("dialog height follows the window only, the same on every tab", () => {
    const { drv, view, cx } = mountLifecycle();
    try {
      const height = () => nodeProps(findById(view.render(cx), "keep-settings-card").node)?.h;
      drv.host.gpuiWindow = { viewport_size: () => ({ width: 1440, height: 820 }) };
      const h820 = height();
      assert.equal(h820, Math.floor(820 * 0.92));
      drv.host.shared.set("keep.localSettingsOverrides", { unloadGraceSeconds: 77 });
      const tabHeight = nodeProps(findById(view.render(cx), "set-nav-display").node).h;
      for (const tab of ["display", "storage", "system", "automation"]) {
        drv.clickElement(view.render(cx), `set-nav-${tab}`);
        const tree = view.render(cx);
        assert.equal(nodeProps(findById(tree, "keep-settings-card").node).h, h820, `${tab} keeps the height`);
        if (tab === "storage" || tab === "automation") {
          assert.equal(nodeProps(findById(tree, "set-scope-bar").node).h, tabHeight, "scope bar fits the tab strip");
        }
      }
      view._targetScope = "__local__";
      assert.equal(height(), h820, "a machine banner does not resize the dialog");
      drv.host.gpuiWindow = { viewport_size: () => ({ width: 640, height: 680 }) };
      const small = view.render(cx);
      assert.ok(!findById(small, "set-scope-bar").node);
      drv.clickElement(small, "set-scope-dd-btn");
      assert.ok(findById(view.render(cx), "set-scope-dd-all").node);
      drv.host.gpuiWindow = { viewport_size: () => ({ width: 1920, height: 1400 }) };
      assert.equal(height(), 1000, "capped at 1000px");
    } finally {
      drv.host.gpuiWindow = undefined;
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
