import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { collectIds, collectText, createUiDriver, findById, nodeChildren, nodeHandler, nodeProps } from "./driver.mjs";

let drv = null;

afterEach(() => {
  drv?.dispose({ checkLeaks: true });
  drv = null;
});

const GPU = "gpu-box";
const GPU_PROJECT = `${GPU}::/r/p`;
const LOCAL_PROJECT = "local::/r/api";
const OFF = {
  mode: "off",
  worktreeOnDelete: false,
  worktreeOnClose: false,
  worktreeOnMerge: false,
  worktreeSettledAfterDays: null,
  worktreeUnchanged: false,
  worktreeKeepWhen: "uncommitted-changes",
};
const ON = { ...OFF, mode: "custom" };

/** The graph edge whose pane holds a lifecycle control. */
function edgeOf(id) {
  if (/^set-wc-(del|close|keep)/.test(id)) return "worktree";
  return /^(set-wc|wcact-)/.test(id) ? "cleanup" : null;
}

/** The mods run in their own realm, so their objects have another prototype. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** Settings as the daemon publishes them: Fleet values, each machine's own values, this computer's projects. */
function seed(core, host, { rule = ON, action = "delete_thread", gpu = {}, projects = {} } = {}) {
  host.shared.set("keep.rpcOutbox", []);
  host.shared.set("keep.fleetSettings", { worktreeCleanup: rule, settledThreadCleanupAction: action });
  host.shared.set("keep.settings", {
    ...core.DEFAULT_SETTINGS,
    worktreeCleanup: rule,
    settledThreadCleanupAction: action,
    projectCleanupOverrides: projects,
    machineSettings: { [GPU]: gpu },
  });
}

function mount(state) {
  drv = createUiDriver();
  drv.seedWorkspace();
  const { host, core } = drv;
  host.shared.set("keep.remoteV2Peers", { [GPU]: true });
  seed(core, host, state);
  const { view, cx } = drv.mountView("keep-settings", { tab: "automation" });
  const tree = () => view.render(cx);
  /** The tab with the pane of `id` open, reached by its chip. */
  const at = (id) => {
    const edge = view.tab === "automation" ? edgeOf(id) : null;
    if (edge && view._lcSel !== edge) drv.clickElement(tree(), `set-lc-chip-${edge}`);
    return tree();
  };
  return {
    host,
    core,
    view,
    cx,
    tree,
    at,
    click: (id) => drv.clickElement(at(id), id),
    enabled: (id) => typeof nodeHandler(findById(at(id), id).node, "click") === "function",
    fleet: () => core.getFleetSettings(),
    wc: () => core.getFleetSettings().worktreeCleanup,
    /** The question on screen, or null. Answering it runs the real dialog's action. */
    question: () => (host.overlays.at(-1)?.spec.mod === "keep-confirm" ? host.overlays.at(-1).spec.props : null),
    async confirm() {
      const { props } = host.overlays.pop().spec;
      const dialog = drv.mountView("keep-confirm", props);
      await dialog.view.runAction(props.action, dialog.cx);
      dialog.view.close();
    },
  };
}

/* The daemon's rule resolution, line for line: server/src/domain/settings.rs, compute_effective_settings,
   normalize_worktree_cleanup_map, resolve_project_cleanup_rule, merge_custom_rule and rule_is_active. */
const daemon = {
  effective: (fleet, machine) => ({ ...fleet, ...machine, rule: { ...fleet.rule, ...machine.rule } }),
  project(global, ov) {
    if (!ov || ov.mode === undefined || ov.mode === "inherit") return global;
    if (ov.mode !== "custom") return OFF;
    return { ...(global.mode === "custom" ? global : OFF), ...ov, mode: "custom" };
  },
  active: (rule) =>
    rule.mode === "custom" &&
    (rule.worktreeOnMerge || rule.worktreeSettledAfterDays !== null || rule.worktreeUnchanged),
};

describe("Automatic cleanup settings", () => {
  test("finding 1: a machine's waiting rule never starts without a question that names the machine", async () => {
    const m = mount({ rule: OFF, gpu: { worktreeCleanup: { worktreeOnMerge: true } } });
    try {
      assert.equal(m.enabled("set-wc-close"), false, "no rule can be edited past the switch");
      m.click("set-wcmode");
      assert.ok(m.question(), "the switch would start the machine's Delete rule");
      assert.ok(m.question().note.text.includes(`@${GPU}`));
      assert.equal(m.wc().mode, "off", "nothing is written before the answer");
      await m.confirm();
      assert.deepEqual(plain(m.wc()), { ...OFF, mode: "custom" }, "one field changes");
    } finally {
      m.view.close();
    }
  });

  test("finding 2: turning the last trigger off keeps a project's protection", () => {
    const own = { mode: "custom", worktreeSettledAfterDays: 7 };
    const m = mount({
      rule: { ...ON, worktreeOnClose: true, worktreeKeepWhen: "any-local-files" },
      projects: { [LOCAL_PROJECT]: own },
    });
    try {
      m.click("set-wc-close");
      assert.equal(m.wc().worktreeOnClose, false);
      assert.equal(m.wc().mode, "custom", "the switch only moves by hand");
      const rule = m.core.resolveCleanupRule(
        { worktreeCleanup: m.wc(), projectCleanupOverrides: { [LOCAL_PROJECT]: own } },
        LOCAL_PROJECT
      );
      assert.equal(rule.worktreeKeepWhen, "any-local-files");
    } finally {
      m.view.close();
    }
  });

  test("finding 3: the action a project rule uses is shown, and changing it to Delete asks", async () => {
    const m = mount({
      action: "archive_thread",
      projects: { [LOCAL_PROJECT]: { mode: "custom", worktreeSettledAfterDays: 0 } },
    });
    try {
      assert.equal(nodeProps(findById(m.at("wcact-archive_thread"), "wcact-archive_thread").node).aria_selected, true);
      m.click("wcact-delete_thread");
      assert.ok(m.question().note.text.includes("api"), "names the project");
      assert.equal(m.fleet().settledThreadCleanupAction, "archive_thread");
      await m.confirm();
      assert.equal(m.fleet().settledThreadCleanupAction, "delete_thread");

      // With the switch off that project still runs, and the tab says so.
      seed(m.core, m.host, {
        rule: OFF,
        projects: {
          [LOCAL_PROJECT]: { mode: "custom", worktreeSettledAfterDays: 0 },
          "local::/r/idle": { mode: "custom" },
          "local::/r/off": { mode: "off", worktreeOnMerge: true },
        },
      });
      const line = findById(m.at("set-wc-go-projects"), "set-wc-go-projects").node;
      assert.ok(collectText(line).includes(m.core.t("settings.lcProjectRules", { count: 1 })));
      m.click("set-wc-go-projects");
      assert.equal(m.view.tab, "storage");
    } finally {
      m.view.close();
    }
  });

  test("finding 4: every reset that ends protection asks", async () => {
    const state = {
      rule: { ...ON, worktreeOnDelete: true, worktreeOnClose: true, worktreeKeepWhen: "never" },
      gpu: { worktreeCleanup: { worktreeKeepWhen: "uncommitted-changes" } },
    };
    const m = mount(state);
    const keep = () => m.core.getScopeSettings(GPU).worktreeCleanup.worktreeKeepWhen;
    try {
      m.view.targetMachine = GPU;
      for (const reset of ["set-wc-keep-reset", "set-scope-reset"]) {
        m.click(reset);
        assert.equal(m.question()?.title, m.core.t("settings.lcNeverConfirmTitle"), reset);
        assert.equal(keep(), "uncommitted-changes", `${reset} waits`);
        await m.confirm();
        assert.equal(keep(), "never", `${reset} after the answer`);
        seed(m.core, m.host, state);
      }
    } finally {
      m.view.close();
    }
  });

  test("finding 5: Undo brings back neither old conditions under a new rule, nor Delete without asking", async () => {
    const m = mount({ rule: { ...OFF, worktreeSettledAfterDays: 0 } });
    try {
      m.click("set-preset-policy-safe");
      m.click("set-wcmode");
      m.click("set-wc-close");
      m.click("set-lc-toast-undo");
      assert.deepEqual(plain(m.wc()), { ...ON, worktreeOnClose: true }, "the rule edited since stays as it is");
      assert.equal(m.fleet().settledThreadCleanupAction, "archive_thread");
      assert.equal(m.question(), null);

      const before = { ...ON, worktreeSettledAfterDays: 0 };
      seed(m.core, m.host, { rule: before });
      m.click("set-preset-policy-safe");
      m.click("set-lc-toast-undo");
      assert.ok(m.question(), "Archive back to an active Delete");
      assert.equal(m.wc().mode, "off");
      await m.confirm();
      assert.deepEqual(plain(m.wc()), before);
      assert.equal(m.fleet().settledThreadCleanupAction, "delete_thread");
    } finally {
      m.view.close();
    }
  });

  test("finding 6: a condition turned off stays off through the switch and the action", () => {
    const m = mount({ rule: { ...ON, worktreeSettledAfterDays: 0 } });
    try {
      m.click("set-wc-stld-minus");
      for (const id of ["set-wcmode", "set-wcmode", "wcact-archive_thread", "wcact-delete_thread"]) m.click(id);
      assert.equal(m.fleet().settledThreadCleanupAction, "delete_thread");
      assert.deepEqual(plain(m.wc()), ON);
      assert.equal(m.question(), null, "no rule is active, so Delete has nothing to act on");
    } finally {
      m.view.close();
    }
  });

  test("a control writes the one setting it shows", () => {
    const m = mount({ rule: ON, action: "archive_thread" });
    const leaves = () => ({ ...m.wc(), action: m.fleet().settledThreadCleanupAction });
    try {
      for (const [id, key] of [
        ["set-wc-mrg", "worktreeOnMerge"],
        ["set-wc-unch", "worktreeUnchanged"],
        ["set-wc-stld-plus", "worktreeSettledAfterDays"],
        ["set-wc-del", "worktreeOnDelete"],
        ["set-wc-close", "worktreeOnClose"],
        ["set-wc-keep-any-local-files", "worktreeKeepWhen"],
        ["wcact-worktree_only", "action"],
        ["set-wcmode", "mode"],
      ]) {
        const before = leaves();
        m.click(id);
        const after = leaves();
        assert.deepEqual(
          Object.keys(after).filter((k) => after[k] !== before[k]),
          [key],
          id
        );
      }
    } finally {
      m.view.close();
    }
  });

  test("a preset that lets a project rule delete asks, and leaves no Undo behind", async () => {
    const m = mount({
      rule: OFF,
      action: "archive_thread",
      projects: { [LOCAL_PROJECT]: { mode: "custom", worktreeOnMerge: true } },
    });
    try {
      m.click("set-preset-policy-balanced");
      assert.ok(m.question());
      assert.ok(!collectIds(m.tree()).includes("set-lc-toast"), "nothing was applied yet");
      await m.confirm();
      assert.equal(m.fleet().settledThreadCleanupAction, "delete_thread");
      assert.equal(m.fleet().sidebarAutoSettleAfterDays, 7);
    } finally {
      m.view.close();
    }
  });

  test("a new project rule starts from the values in force, not from those behind the switch", () => {
    const m = mount({ rule: { ...OFF, worktreeOnMerge: true, worktreeSettledAfterDays: 0 } });
    try {
      m.view.tab = "storage";
      m.click("pcmode-0-custom");
      const [rule] = Object.values(m.core.getSettings().projectCleanupOverrides);
      assert.deepEqual(plain(rule), ON);
    } finally {
      m.view.close();
    }
  });

  test("re-review 1: clearing a machine that only switched cleanup off asks, as the shared rule deletes", async () => {
    const m = mount({ rule: { ...ON, worktreeSettledAfterDays: 0 }, gpu: { worktreeCleanup: { mode: "off" } } });
    const mode = () => m.core.getScopeSettings(GPU).worktreeCleanup.mode;
    try {
      m.host.machines.push({ name: GPU, status: "connected" });
      m.view.tab = "system";
      m.click(`set-m-scope-reset-${GPU}`);
      assert.equal(m.question()?.title, m.core.t("settings.lcDeleteConfirmTitle"));
      assert.ok(m.question().note.text.includes(`@${GPU}`));
      assert.equal(mode(), "off");
      await m.confirm();
      assert.equal(mode(), "custom");
    } finally {
      m.view.close();
    }
  });

  test("a machine value equal to a queued shared value no longer protects that machine", () => {
    const m = mount({
      action: "archive_thread",
      gpu: { settledThreadCleanupAction: "archive_thread", worktreeCleanup: { worktreeSettledAfterDays: 0 } },
    });
    try {
      const asked = m.core.widenedCleanup(null, { patch: { settledThreadCleanupAction: "delete_thread" } });
      assert.deepEqual(
        Array.from(asked, (w) => [w.place, w.threads]),
        [[`@${GPU}`, true]]
      );
    } finally {
      m.view.close();
    }
  });

  test("re-review 2: the project editor shows what its conditions lead to, and only then acts at once", () => {
    const m = mount({ rule: OFF });
    try {
      m.view.tab = "storage";
      m.click("pcmode-0-custom");
      const outcome = collectText(findById(m.tree(), "pc-act-0-row").node);
      assert.ok(outcome.includes(m.core.t("settings.wcActDel")));
      assert.ok(outcome.includes(m.core.t("settings.lcOutcomeDelete")));
      assert.ok(collectIds(m.tree()).includes("pc-keep-0-row"));
      m.click("pc-stld-0-plus");
      assert.equal(m.question(), null);
      m.click("pc-keep-0-tracked-changes");
      assert.equal(m.question()?.title, m.core.t("settings.lcDeleteConfirmTitle"), "weaker protection is no condition");
    } finally {
      m.view.close();
    }
  });

  test("re-review 3: a new condition asks when a machine that already deletes follows it", () => {
    const m = mount({
      action: "archive_thread",
      gpu: { worktreeCleanup: { worktreeSettledAfterDays: 30 }, settledThreadCleanupAction: "delete_thread" },
    });
    try {
      m.click("set-wc-mrg");
      assert.ok(m.question()?.note.text.includes(`@${GPU}`));
      assert.equal(m.wc().worktreeOnMerge, false);
    } finally {
      m.view.close();
    }
  });

  test("re-review 4: resetting a project is one edit, written whole or not at all", async () => {
    const m = mount({ rule: { ...ON, worktreeSettledAfterDays: 0 } });
    const own = () =>
      ["projectCleanupOverrides", "projectGitAutoFetchOverrides", "projectHandoffOverrides"].map(
        (key) => Object.keys(m.core.getSettings()[key] || {}).length
      );
    try {
      m.view.tab = "storage";
      m.click("pcmode-0-off");
      m.click("pc-fetch-mode-0-off");
      m.click("pc-handoff-mode-0-custom");
      assert.deepEqual(own(), [1, 1, 1]);
      m.click("pc-reset-0");
      assert.ok(m.question());
      assert.deepEqual(own(), [1, 1, 1], "nothing is reset while the question is open, or after Cancel");
      await m.confirm();
      assert.deepEqual(own(), [0, 0, 0]);
    } finally {
      m.view.close();
    }
  });

  test("third review: a rule that goes asks when another project's rule can take over", async () => {
    const state = {
      rule: OFF,
      projects: {
        [LOCAL_PROJECT]: { mode: "custom", worktreeSettledAfterDays: 0 },
        "local::/worktrees/feature": { mode: "off" },
      },
    };
    const m = mount(state);
    const rules = () => Object.keys(m.core.getSettings().projectCleanupOverrides).sort();
    try {
      m.view.tab = "storage";
      const row = collectIds(m.tree()).find(
        (id) => /^pc-proj-\d+$/.test(id) && collectText(findById(m.tree(), id).node).includes("/worktrees/feature")
      );
      m.click(row.replace("proj", "reset"));
      assert.equal(m.question()?.title, m.core.t("settings.lcDeleteConfirmTitle"));
      assert.ok(m.question().note.text.includes("feature"));
      assert.equal(rules().length, 2);
      await m.confirm();
      assert.deepEqual(rules(), [LOCAL_PROJECT]);

      // The project menu's Default is the same edit.
      seed(m.core, m.host, state);
      const inherit = { patch: { projectCleanupOverrides: { "local::/worktrees/feature": { mode: "inherit" } } } };
      assert.equal(m.core.changeScopeSettings(m.core.LOCAL_SCOPE_ID, inherit), false);
      // Clear all takes both rules away, so nothing is left to take over.
      assert.equal(m.core.changeScopeSettings(m.core.LOCAL_SCOPE_ID, { reset: null }), true);
    } finally {
      m.host.overlays.length = 0;
      m.view.close();
    }
  });

  test("third review: a new rule asks when it takes over from a project that keeps everything", () => {
    const m = mount({ rule: { ...ON, worktreeOnMerge: true }, projects: { [LOCAL_PROJECT]: { mode: "off" } } });
    try {
      const own = { mode: "custom" };
      const edit = { patch: { projectCleanupOverrides: { "local::/worktrees/feature": own } } };
      assert.equal(m.core.changeScopeSettings(m.core.LOCAL_SCOPE_ID, edit), false);
    } finally {
      m.host.overlays.length = 0;
      m.view.close();
    }
  });

  test("a condition acts at once only while the rows with its outcome are shown", () => {
    const m = mount({ gpu: { worktreeCleanup: { worktreeOnClose: true } } });
    try {
      m.view.targetMachine = GPU;
      m.click("set-wc-mrg");
      assert.equal(m.question(), null);
      assert.equal(m.core.getScopeSettings(GPU).worktreeCleanup.worktreeOnMerge, true);
      m.click("set-wc-mrg");
      m.click("set-scope-only-ov");
      m.click("set-wc-close");
      assert.equal(m.question(), null, "turning a condition off removes nothing more");
      m.view.scopeOnlyOverrides = false;
      seed(m.core, m.host, { gpu: { worktreeCleanup: { worktreeSettledAfterDays: 30 } } });
      m.view.scopeOnlyOverrides = true;
      m.click("set-wc-stld-minus");
      assert.ok(m.question(), "‘Overrides only’ hides Delete and the protection");
    } finally {
      m.view.close();
    }
  });

  test("picking ‘always remove’ asks even when no rule would use it", () => {
    const m = mount();
    try {
      m.click("set-wc-keep-never");
      assert.equal(m.question()?.title, m.core.t("settings.lcNeverConfirmTitle"));
      assert.equal(m.question().note, null, "it reaches nothing yet");
      assert.equal(m.wc().worktreeKeepWhen, "uncommitted-changes");
    } finally {
      m.view.close();
    }
  });

  test("a preset that asked still offers Undo, and a cancelled one never does", async () => {
    const m = mount({ rule: OFF, action: "archive_thread" });
    const undo = () => collectIds(m.tree()).includes("set-lc-toast-undo");
    try {
      m.click("set-preset-policy-lean");
      assert.equal(undo(), false);
      await m.confirm();
      assert.equal(undo(), true);
      m.click("set-lc-toast-undo");
      assert.deepEqual(plain(m.wc()), OFF);
      assert.equal(undo(), false);
    } finally {
      m.view.close();
    }
  });

  test("settling idle threads sooner asks when settled threads are then deleted", async () => {
    const m = mount({ rule: { ...ON, worktreeSettledAfterDays: 0 } });
    try {
      m.core.updateScopeSettings(null, { sidebarAutoSettleAfterDays: null, sidebarAutoSettleOnMerge: false });
      const days = () => m.core.getFleetSettings().sidebarAutoSettleAfterDays;
      const settle = (id) => {
        if (m.view._lcSel !== "settle") drv.clickElement(m.tree(), "set-lc-chip-settle");
        drv.clickElement(m.tree(), id);
      };
      settle("set-as-days-plus");
      assert.equal(m.question()?.title, m.core.t("settings.lcDeleteConfirmTitle"));
      assert.equal(days(), null, "nothing is written before the answer");
      await m.confirm();
      assert.equal(days(), 1);
      settle("set-as-days-plus");
      assert.equal(m.question(), null, "a longer wait keeps more");
      assert.equal(days(), 3);
      settle("set-as-merge");
      assert.equal(m.question()?.title, m.core.t("settings.lcDeleteConfirmTitle"));
      m.host.overlays.pop();
      assert.equal(m.core.getFleetSettings().sidebarAutoSettleOnMerge, false);
    } finally {
      m.view.close();
    }
  });

  test("settling sooner asks although cleanup then waits longer", () => {
    const m = mount({
      rule: { ...ON, worktreeSettledAfterDays: 7 },
      gpu: { sidebarAutoSettleAfterDays: 7, worktreeCleanup: { worktreeSettledAfterDays: 1 } },
    });
    try {
      m.core.updateScopeSettings(null, { sidebarAutoSettleAfterDays: 1 });
      assert.equal(m.core.widenedCleanup(GPU, { reset: null }).length, 1);
    } finally {
      m.view.close();
    }
  });

  test("without automatic cleanup, settling and folders change at once", () => {
    const m = mount();
    try {
      for (const patch of [
        { sidebarAutoSettleAfterDays: 1 },
        { sidebarAutoSettleOnMerge: true },
        { worktreeBaseDir: "/data/wt" },
      ]) {
        assert.ok(m.core.changeScopeSettings(null, { patch }), JSON.stringify(patch));
      }
      assert.equal(m.question(), null);
    } finally {
      m.view.close();
    }
  });

  test("a worktree folder asks unless it is the one in use", () => {
    const m = mount({ rule: { ...ON, worktreeOnClose: true } });
    try {
      const asks = (from, to) => {
        m.core.updateScopeSettings(null, { worktreeBaseDir: from });
        return m.core.widenedCleanup(null, { patch: { worktreeBaseDir: to } }).length > 0;
      };
      for (const [from, to, expected] of [
        ["", "/data/wt", true],
        ["/data/wt", "", false],
        ["/data/wt", " /data/wt ", false],
        ["~//", "~", true],
        ["/data/wt", "/data/wt/link", true],
        ["/data/wt", "/data/wt/../src", true],
        ["~/wt", "/home/bob/wt", true],
        ["/home/alice/wt", "~/wt", true],
        ["", "/", false],
      ]) {
        assert.equal(asks(from, to), expected, `${from} -> ${to}`);
      }
    } finally {
      m.view.close();
    }
  });

  test("the folder field asks once, after typing, and shows what is in force", async () => {
    drv = createUiDriver({ virtualClock: true });
    drv.seedWorkspace();
    const { host, core } = drv;
    seed(core, host, { rule: { ...ON, worktreeOnClose: true } });
    const { view, cx } = drv.mountView("keep-settings", { tab: "storage" });
    try {
      const input = () => view.worktreeDirInput;
      const stored = () => core.getFleetSettings().worktreeBaseDir;
      const type = async (text) => {
        input().set_value(text);
        input().emit("change", {}, cx);
        await drv.clock.advance(400);
      };
      input().emit("focus", {}, cx);
      await type("/da");
      await type("/data/wt");
      assert.equal(host.overlays.length, 0, "no question while typing");
      assert.equal(stored(), "", "and nothing half-typed is written");

      input().emit("blur", {}, cx);
      await drv.clock.advance(250);
      assert.equal(host.overlays.length, 1);
      assert.equal(stored(), "");
      assert.equal(input().value(), "", "the field shows the folder in force until the answer");
      const { action, title, message } = host.overlays.pop().spec.props;
      assert.equal(title, core.t("settings.locConfirmTitle"));
      assert.ok(message.includes("/data/wt"), "the question names the folder");
      core.applyScopeEdit(action.scope, action.edit);
      view.render(cx);
      await drv.clock.advance(10);
      assert.equal(input().value(), "/data/wt");

      input().emit("focus", {}, cx);
      await type("/other");
      input().emit("submit", {}, cx);
      assert.equal(host.overlays.length, 1, "Enter asks at once");
      host.overlays.pop();
      input().emit("blur", {}, cx);
      await drv.clock.advance(250);
      assert.equal(host.overlays.length, 0, "and leaving the field does not ask again");
      assert.equal(input().value(), "/data/wt");
      assert.equal(stored(), "/data/wt");

      input().emit("focus", {}, cx);
      await type("/half");
      host.pickFolderResult = null;
      drv.clickElement(view.render(cx), "set-loc-worktrees-pick");
      input().emit("blur", {}, cx);
      await drv.clock.advance(400);
      assert.equal(host.overlays.length, 0, "Browse drops what was typed instead of asking about it");
      assert.equal(stored(), "/data/wt");

      input().emit("focus", {}, cx);
      await type("/fleet");
      view.selectTargetScope(core.LOCAL_SCOPE_ID, cx);
      const fleet = host.overlays.pop().spec.props.action;
      core.applyScopeEdit(fleet.scope, fleet.edit);
      view.render(cx);
      await drv.clock.advance(10);
      assert.equal(input().value(), "/fleet", "a machine that follows shows the confirmed folder");
      view.selectTargetScope(null, cx);

      for (const [leave, how] of [
        [() => view.selectTab("display", cx), "Another tab"],
        [() => view.close(), "Closing Settings"],
      ]) {
        view.selectTab("storage", cx);
        input().emit("focus", {}, cx);
        await type("/last");
        leave();
        assert.equal(host.overlays.length, 1, `${how} asks about what was typed`);
        host.overlays.pop();
      }
    } finally {
      if (!view._closed) view.close();
    }
  });

  test("an edit asks exactly when a thread or worktree the daemon keeps today could go", () => {
    const m = mount();
    // Deterministic, so a failure names the same case again.
    let state = 20261224;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
    const pick = (list) => list[Math.floor(random() * list.length)];
    const VALUES = {
      mode: ["off", "custom", "custom"],
      worktreeOnDelete: [false, true],
      worktreeOnClose: [false, true],
      worktreeOnMerge: [false, true],
      worktreeSettledAfterDays: [null, 0, 1, 3, 7, 14, 30],
      worktreeUnchanged: [false, true],
      worktreeKeepWhen: ["any-local-files", "uncommitted-changes", "tracked-changes", "never"],
    };
    const FIELDS = Object.keys(VALUES);
    const ACTIONS = ["archive_thread", "delete_thread", "worktree_only"];
    // Besides the rule and the action: when idle threads settle, and which folders are Keep's own.
    const FLAT = {
      sidebarAutoSettleAfterDays: [null, 1, 3, 7, 14, 30],
      sidebarAutoSettleOnMerge: [false, true],
      sidebarAutoSettleKeepPullRequests: [false, true],
      worktreeBaseDir: ["", "/data/wt", "/data/wt/a", "~/wt"],
    };
    const FLAT_KEYS = Object.keys(FLAT);
    const flat = (chance) =>
      Object.fromEntries(FLAT_KEYS.filter(() => random() < chance).map((key) => [key, pick(FLAT[key])]));
    const DEFAULTS = {
      rule: { ...ON, worktreeOnDelete: true, worktreeOnClose: true },
      action: "delete_thread",
      flat: {
        sidebarAutoSettleAfterDays: 7,
        sidebarAutoSettleOnMerge: true,
        sidebarAutoSettleKeepPullRequests: false,
        worktreeBaseDir: "",
      },
    };
    const fields = (chance) =>
      Object.fromEntries(FIELDS.filter(() => random() < chance).map((key) => [key, pick(VALUES[key])]));
    const projectRule = () =>
      pick([
        null,
        { mode: "off" },
        { ...fields(0.4), mode: "custom" },
        { ...fields(0.4), mode: "custom" },
        { mode: "inherit", worktreeOnMerge: true },
      ]);
    const projectRules = () => {
      const rules = Object.fromEntries(FOLDERS.map((folder) => [folder, projectRule()]));
      for (const folder of FOLDERS) if (!rules[folder]) delete rules[folder];
      return rules;
    };
    const LOCAL = m.core.LOCAL_SCOPE_ID;
    // A worktree, its main repository and the folder of a space around them.
    const FOLDERS = ["/r/wt", "/r/repo", "/r/space"];
    const keyOf = (scope, folder) => `${scope === LOCAL ? "local" : GPU}::${folder}`;

    /* The daemon's cleanup, from server/src/workers/scheduler.rs (run_cleanup, check_worktree_clean,
       cleanup_closed_session_worktrees) and server/src/hub.rs (session delete). What one sample loses. */
    const guardKeeps = (keepWhen, files) => {
      if (keepWhen === "never") return false;
      if (keepWhen === "tracked-changes") return files === "tracked";
      return files === "tracked" || files === "untracked" || (keepWhen === "any-local-files" && files === "ignored");
    };
    /** Days until the daemon settles an idle thread (evaluate_deadlines, pr_settle_reason_of); null: never. */
    const settlesAfter = (own, pr) => {
      if (pr === "finished" && own.sidebarAutoSettleOnMerge) return 0;
      return pr === "open" && own.sidebarAutoSettleKeepPullRequests ? null : own.sidebarAutoSettleAfterDays;
    };
    // Any folder can be a link, so the worktrees it leads to are its own alone. The default one always counts.
    const DEFAULT_FOLDER = "/home/qa/.keep-worktrees";
    const managed = (own, folder) => folder === DEFAULT_FOLDER || own.worktreeBaseDir === folder;
    const loses = ({ rule, action, flat: own }, sample) => {
      let s = sample;
      const nothing = { thread: false, worktree: false };
      if (rule.mode !== "custom") return nothing;
      const removable = s.worktree && !guardKeeps(rule.worktreeKeepWhen, s.files);
      if (s.event === "delete") return { thread: false, worktree: rule.worktreeOnDelete && removable };
      if (s.event === "close")
        return { thread: false, worktree: rule.worktreeOnClose && removable && managed(own, s.folder) };
      if (s.event === "idle") {
        const due = settlesAfter(own, s.pr);
        if (due === null || s.idle < due) return nothing;
        // A thread due while the daemon was off settles when it is back.
        s = { ...s, age: (due <= s.offAt ? s.idle - due : 0) + s.skew };
      }
      const days = rule.worktreeSettledAfterDays;
      const waited = days === null || days <= 0 || s.age >= days || s.archived;
      const matches =
        (days !== null && s.age >= days) ||
        (rule.worktreeOnMerge && s.merged) ||
        (rule.worktreeUnchanged && waited && s.worktree && s.scannedUnchanged);
      if (!matches || (s.worktree && !removable)) return nothing;
      return { thread: action === "delete_thread", worktree: s.worktree };
    };
    const samples = [];
    // Days idle when the daemon went off and when it swept: always on for every sum of waits, or off for long.
    const WAITS = [0, 1, 3, 7, 14, 30];
    const IDLE = [
      ...new Set(WAITS.flatMap((a) => WAITS.map((b) => a + b))).values().map((days) => [days, days]),
      ...WAITS.map((days) => [days, 61]),
    ];
    // The last Git scan can be older than the files, so a worktree it found unchanged may hold any of them.
    const contents = [{ worktree: false }];
    for (const files of ["none", "ignored", "untracked", "tracked"])
      for (const scannedUnchanged of [false, true]) contents.push({ worktree: true, files, scannedUnchanged });
    for (const content of contents) {
      samples.push({ ...content, event: "delete" });
      for (const folder of [DEFAULT_FOLDER, ...FLAT.worktreeBaseDir.filter(Boolean)])
        samples.push({ ...content, event: "close", folder });
      for (const pr of ["none", "open", "finished"])
        for (const [offAt, idle] of IDLE)
          for (const skew of [-0.1, 0])
            for (const merged of [false, true])
              samples.push({ ...content, event: "idle", pr, offAt, idle, skew, merged });
      // -0.1: settled just before the clock was set back; it matches no number of days.
      for (const age of [-0.1, 0, 1, 3, 7, 14, 30])
        for (const archived of [false, true])
          for (const merged of [false, true]) samples.push({ ...content, event: "sweep", age, archived, merged });
    }

    /* Settings as the daemon stores and resolves them. */
    const prune = (s) => {
      for (const own of Object.values(s.machines)) {
        for (const key of Object.keys(own.rule)) if (own.rule[key] === s.rule[key]) delete own.rule[key];
        if (own.action === s.action) delete own.action;
        for (const key of Object.keys(own.flat)) if (own.flat[key] === s.flat[key]) delete own.flat[key];
      }
      return s;
    };
    const effective = (s, machine) => {
      const own = s.machines[machine] || { rule: {}, flat: {} };
      return { rule: { ...s.rule, ...own.rule }, action: own.action ?? s.action, flat: { ...s.flat, ...own.flat } };
    };
    /** The folder whose rule the daemon finds first (find_project_override). A rule set to Default counts. */
    const firstRule = (s, { machine, chain }) => chain.find((folder) => s.machines[machine]?.projects[folder]) ?? null;
    const inForce = (s, thread) => {
      const eff = effective(s, thread.machine);
      const folder = firstRule(s, thread);
      return folder ? { ...eff, rule: daemon.project(eff.rule, s.machines[thread.machine].projects[folder]) } : eff;
    };
    const hasOwn = (own) =>
      Object.keys(own.rule).length > 0 || own.action !== undefined || Object.keys(own.flat).length > 0;
    const names = { [LOCAL]: m.core.formatLocalMachineScope(), [GPU]: `@${GPU}` };
    const projectName = (machine, folder) => folder.slice(3) + (machine === GPU ? ` (@${GPU})` : "");
    // Thread folder, worktree, main repository, space: a thread meets any of the folders in any order.
    const chains = [[]];
    for (const chain of chains)
      for (const folder of FOLDERS) if (!chain.includes(folder)) chains.push([...chain, folder]);
    const threads = [
      { machine: "a machine added later", chain: [] },
      ...[LOCAL, GPU].flatMap((machine) => chains.map((chain) => ({ machine, chain }))),
    ];
    const compared = new Map();
    const losesMore = (was, now) => {
      const at = JSON.stringify([was, now]);
      if (!compared.has(at)) {
        compared.set(
          at,
          samples.some((sample) => {
            const [old, next] = [loses(was, sample), loses(now, sample)];
            return (next.thread && !old.thread) || (next.worktree && !old.worktree);
          })
        );
      }
      return compared.get(at);
    };

    const publish = (s) => {
      const settings = (own) => ({
        ...(Object.keys(own.rule).length > 0 && { worktreeCleanup: own.rule }),
        ...(own.action && { settledThreadCleanupAction: own.action }),
        ...own.flat,
      });
      const local = effective(s, LOCAL);
      m.host.shared.set("keep.rpcOutbox", []);
      m.host.shared.set("keep.fleetSettings", {
        worktreeCleanup: s.rule,
        settledThreadCleanupAction: s.action,
        ...s.flat,
      });
      m.host.shared.set("keep.localSettingsOverrides", settings(s.machines[LOCAL]));
      const projects = (scope) =>
        Object.fromEntries(
          Object.entries(s.machines[scope].projects).map(([folder, rule]) => [keyOf(scope, folder), rule])
        );
      m.host.shared.set("keep.settings", {
        ...m.core.DEFAULT_SETTINGS,
        worktreeCleanup: local.rule,
        settledThreadCleanupAction: local.action,
        ...local.flat,
        projectCleanupOverrides: projects(LOCAL),
        machineSettings: { [GPU]: { ...settings(s.machines[GPU]), projectCleanupOverrides: projects(GPU) } },
      });
    };

    /** A random edit, as the control sends it and as the daemon stores it. */
    const randomEdit = (before) => {
      const after = structuredClone(before);
      const scope = pick([null, LOCAL, GPU]);
      const own = scope ? after.machines[scope] : after;
      const kind = pick([
        "condition",
        "condition",
        "patch",
        "flat",
        "flat",
        "flatReset",
        "reset",
        ...(scope ? ["project", "projectField", "clear"] : []),
      ]);
      const condition = () => {
        const key = pick(FIELDS.filter((k) => k !== "worktreeKeepWhen"));
        return { [key]: pick(VALUES[key]) };
      };
      if (kind === "condition") {
        const rule = condition();
        Object.assign(own.rule, rule);
        return { scope, after, edit: { patch: { worktreeCleanup: rule } }, direct: true };
      }
      if (kind === "patch") {
        const rule = fields(0.5);
        const action = pick(ACTIONS);
        const rest = flat(0.3);
        Object.assign(own.rule, rule);
        Object.assign(own.flat, rest);
        own.action = action;
        return {
          scope,
          after,
          edit: { patch: { worktreeCleanup: rule, settledThreadCleanupAction: action, ...rest } },
        };
      }
      if (kind === "flat") {
        const key = pick(FLAT_KEYS);
        own.flat[key] = pick(FLAT[key]);
        return { scope, after, edit: { patch: { [key]: own.flat[key] } } };
      }
      if (kind === "flatReset") {
        const key = pick(FLAT_KEYS);
        if (scope) delete own.flat[key];
        else own.flat[key] = DEFAULTS.flat[key];
        return { scope, after, edit: { reset: key } };
      }
      if (kind === "reset") {
        const key = pick([...FIELDS, "action"]);
        if (key === "action") {
          if (scope) delete own.action;
          else own.action = DEFAULTS.action;
          return { scope, after, edit: { reset: "settledThreadCleanupAction" } };
        }
        if (scope) delete own.rule[key];
        else own.rule[key] = DEFAULTS.rule[key];
        return { scope, after, edit: { reset: `worktreeCleanup.${key}` } };
      }
      if (kind === "clear") {
        after.machines[scope] = { rule: {}, flat: {}, projects: {} };
        return { scope, after, edit: { reset: null } };
      }
      const folder = pick(FOLDERS);
      const project = (value) => ({ patch: { projectCleanupOverrides: { [keyOf(scope, folder)]: value } } });
      if (kind === "projectField" && own.projects[folder]?.mode === "custom") {
        const { mode: _mode, ...rule } = condition();
        Object.assign(own.projects[folder], rule);
        return { scope, after, edit: project({ $fields: rule }), direct: true, edited: folder };
      }
      const rule = projectRule();
      if (rule) own.projects[folder] = rule;
      else delete own.projects[folder];
      return { scope, after, edit: project(rule), edited: folder };
    };

    try {
      const seen = { asked: 0, exempt: 0, quiet: 0 };
      for (let n = 0; n < 8000; n++) {
        const before = prune({
          rule: { ...OFF, ...fields(1) },
          action: pick(ACTIONS),
          flat: flat(1),
          machines: Object.fromEntries(
            [LOCAL, GPU].map((scope) => [
              scope,
              {
                rule: random() < 0.5 ? fields(0.3) : {},
                ...(random() < 0.3 && { action: pick(ACTIONS) }),
                flat: random() < 0.5 ? flat(0.3) : {},
                projects: projectRules(),
              },
            ])
          ),
        });
        const { scope, after, edit, direct = false, edited = null } = randomEdit(before);
        prune(after);

        const widened = new Map();
        for (const thread of threads) {
          if (!losesMore(inForce(before, thread), inForce(after, thread))) continue;
          const { machine } = thread;
          const [old, next] = [firstRule(before, thread), firstRule(after, thread)];
          // The project whose rule came, went or changed; a rule set to Default leaves it to the machine.
          const came = next && !before.machines[machine].projects[next];
          const folder = old === next ? old : came && (!old || after.machines[machine].projects[old]) ? next : old;
          const defaults = (s) => s.machines[machine].projects[folder]?.mode === "inherit";
          const ownMachine = before.machines[machine] && hasOwn(before.machines[machine]);
          if (folder && !(defaults(before) && defaults(after)))
            widened.set(projectName(machine, folder), folder === edited);
          else if (scope || ownMachine) widened.set(names[machine], scope !== null);
          else widened.set(m.core.t("settings.scopeAll"), true);
        }
        const exempt = direct && [...widened.values()].every(Boolean);
        const at = JSON.stringify({ n, before, scope, edit, direct, widened: [...widened.keys()] });

        publish(before);
        const found = m.core.widenedCleanup(scope, edit).map((w) => w.place);
        assert.equal(found.sort().join(), [...widened.keys()].sort().join(), at);
        m.host.overlays.length = 0;
        const written = m.core.changeScopeSettings(scope, edit, { direct });
        assert.equal(written, widened.size === 0 || exempt, at);
        assert.equal(m.host.overlays.length, written ? 0 : 1, at);
        if (!written) assert.equal(m.host.shared.get("keep.rpcOutbox").length, 0, at);
        seen[!written ? "asked" : widened.size > 0 ? "exempt" : "quiet"] += 1;
      }
      for (const [outcome, count] of Object.entries(seen)) assert.ok(count > 100, `${outcome}: ${count}`);
    } finally {
      m.host.overlays.length = 0;
      m.view.close();
    }
  }, 60_000);

  test("the tab shows what the daemon resolves, for every rule, action, protection and scope", () => {
    const m = mount();
    const bool = [false, true];
    const actions = ["archive_thread", "delete_thread", "worktree_only"];
    const levels = ["any-local-files", "uncommitted-changes", "tracked-changes", "never"];
    const machines = [
      null,
      {},
      { rule: { mode: "custom" } },
      { rule: { mode: "off", worktreeKeepWhen: "never" }, action: "archive_thread" },
      { rule: { worktreeOnMerge: true, worktreeKeepWhen: "any-local-files" }, action: "delete_thread" },
    ];
    const projects = [
      { mode: "inherit" },
      { mode: "off", worktreeOnMerge: true },
      { mode: "custom" },
      { mode: "custom", worktreeSettledAfterDays: 0 },
      { mode: "custom", worktreeOnClose: true, worktreeKeepWhen: "never" },
      { worktreeOnMerge: true },
    ];
    const rules = [];
    for (const mode of ["off", "custom"])
      for (const worktreeSettledAfterDays of [null, 0, 7])
        for (const worktreeOnMerge of bool)
          for (const worktreeUnchanged of bool)
            for (const worktreeOnDelete of bool)
              for (const worktreeOnClose of bool)
                for (const worktreeKeepWhen of levels)
                  rules.push({
                    mode,
                    worktreeOnDelete,
                    worktreeOnClose,
                    worktreeOnMerge,
                    worktreeSettledAfterDays,
                    worktreeUnchanged,
                    worktreeKeepWhen,
                  });

    const on = (node) => nodeProps(node).aria_selected;
    const usable = (node) => typeof nodeHandler(node, "click") === "function";
    const picked = (node) => nodeChildren(node).some((child) => nodeProps(child)?.w === 6 || picked(child));
    const dayText = (n) =>
      n === null
        ? m.core.t("settings.lcDayOff")
        : n === 0
          ? m.core.t("settings.lcDayNow")
          : m.core.t("time.daysCount", { n });

    try {
      let compared = 0;
      for (const [ri, rule] of rules.entries()) {
        for (const [ai, action] of actions.entries()) {
          for (const [mi, machine] of machines.entries()) {
            const ov = projects[(ri + ai + mi) % projects.length];
            const gpu = {
              ...(machine?.rule && { worktreeCleanup: machine.rule }),
              ...(machine?.action && { settledThreadCleanupAction: machine.action }),
              projectCleanupOverrides: { [GPU_PROJECT]: ov },
            };
            seed(m.core, m.host, { rule, action, gpu });
            m.view._targetScope = machine ? GPU : null;
            const want = daemon.effective({ rule, action }, machine || {});
            const at = JSON.stringify({ rule, action, machine, ov });

            // The resolved rule of every kind of project, for this scope.
            const shown = m.core.getScopeSettings(machine ? GPU : null);
            for (const project of projects) {
              const settings = { ...shown, projectCleanupOverrides: { [GPU_PROJECT]: project } };
              const got = m.core.resolveCleanupRule(settings, GPU_PROJECT);
              const resolved = daemon.project(want.rule, project);
              assert.deepEqual(plain(got), resolved, at);
              assert.equal(m.core.isCleanupRuleActive(got), daemon.active(resolved), at);
              assert.equal(
                m.core.anyCleanupRuleActive(settings),
                Boolean(daemon.active(want.rule) || (project.mode === "custom" && daemon.active(resolved))),
                at
              );
            }

            const panes = Object.fromEntries(
              ["cleanup", "worktree"].map((edge) => {
                m.view._lcSel = edge;
                return [edge, findById(m.tree(), `set-lc-detail-${edge}`).node];
              })
            );
            const get = (id) => findById(panes[edgeOf(id)], id)?.node;
            const live = want.rule.mode === "custom";
            assert.equal(on(get("set-wcmode")), live, at);
            assert.ok(usable(get("set-wcmode")), at);
            for (const [id, key] of [
              ["set-wc-mrg", "worktreeOnMerge"],
              ["set-wc-unch", "worktreeUnchanged"],
              ["set-wc-del", "worktreeOnDelete"],
              ["set-wc-close", "worktreeOnClose"],
            ]) {
              assert.equal(on(get(id)), want.rule[key], `${id} ${at}`);
              assert.equal(usable(get(id)), live, `${id} ${at}`);
            }
            assert.ok(collectText(get("set-wc-stld-row")).includes(dayText(want.rule.worktreeSettledAfterDays)), at);
            for (const id of actions) assert.equal(on(get(`wcact-${id}`)), id === want.action, `${id} ${at}`);
            for (const id of levels) {
              const node = get(`set-wc-keep-${id}`);
              assert.equal(picked(node), id === want.rule.worktreeKeepWhen, `${id} ${at}`);
              assert.equal(usable(node), live, `${id} ${at}`);
            }

            // A project that still removes something while the switch is off is announced.
            const own = daemon.project(daemon.effective({ rule, action }, machine || { rule: {} }).rule, ov);
            const acts = daemon.active(own) || own.worktreeOnDelete || own.worktreeOnClose;
            assert.equal(Boolean(get("set-wc-go-projects")), !live && ov.mode === "custom" && acts, at);
            compared += 1;
          }
        }
      }
      assert.equal(compared, rules.length * actions.length * machines.length);
    } finally {
      m.view.close();
    }
  }, 60_000);
});
