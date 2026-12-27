import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import {
  collectIds,
  collectText,
  collectTooltips,
  createUiDriver,
  findById,
  nodeHandler,
  walkTree,
} from "./driver.mjs";

let drv = null;
let view = null;

afterEach(() => {
  view?.close();
  view = null;
  drv?.dispose({ checkLeaks: true });
  drv = null;
});

const GPU = "gpu-box";
const plain = (value) => JSON.parse(JSON.stringify(value));

function mount({ tab = "display", virtualClock = false, fleet = {}, local = {}, gpu = {} } = {}) {
  drv = createUiDriver({ virtualClock });
  drv.seedWorkspace();
  const { host, core } = drv;
  host.shared.set("keep.remoteV2Peers", { [GPU]: true });
  host.shared.set("keep.rpcOutbox", []);
  host.shared.set("keep.fleetSettings", fleet);
  host.shared.set("keep.localSettingsOverrides", local);
  host.shared.set("keep.settings", { ...core.DEFAULT_SETTINGS, ...fleet, machineSettings: { [GPU]: gpu } });
  const mounted = drv.mountView("keep-settings", { tab });
  view = mounted.view;
  const { cx } = mounted;
  const tree = () => view.render(cx);
  const click = (id) => drv.clickElement(tree(), id);
  return {
    host,
    core,
    cx,
    tree,
    click,
    key(key, modifiers) {
      let handler = null;
      walkTree(tree(), (node) => {
        handler ??= nodeHandler(node, "keydown");
      });
      handler({ key, modifiers }, cx);
    },
    enabled: (id) => typeof nodeHandler(findById(tree(), id).node, "click") === "function",
    toast() {
      const { node } = findById(tree(), "set-toast");
      return node ? collectText(node).join(" ") : null;
    },
    question: () => (host.overlays.at(-1)?.spec.mod === "keep-confirm" ? host.overlays.at(-1).spec.props : null),
    async confirm() {
      const { props } = host.overlays.pop().spec;
      const dialog = drv.mountView("keep-confirm", props);
      await dialog.view.runAction(props.action, dialog.cx);
      dialog.view.close();
    },
  };
}

describe("Settings undo and redo", () => {
  test("changes on different tabs are undone in reverse and redone in order, each with a toast", () => {
    const m = mount();
    const { core } = m;
    const read = () => [core.getSettings().showRepoFavicons, core.getFleetSettings().gitAutoFetchMinutes];
    const start = read();
    assert.deepEqual([m.enabled("set-undo"), m.enabled("set-redo"), m.toast()], [false, false, null]);
    m.click("set-fav");
    view.tab = "storage";
    m.click("git-auto-fetch-0");
    const end = read();
    assert.notDeepEqual(end, start);
    assert.equal(m.toast(), null, "an ordinary change needs no toast");

    m.click("set-undo");
    assert.deepEqual(read(), [end[0], start[1]]);
    assert.ok(m.toast().includes(core.t("settings.historyUndone", { name: core.t("settings.gitAutoFetchTitle") })));
    m.click("set-undo");
    assert.deepEqual(read(), start);
    assert.ok(m.toast().includes(core.t("settings.favTitle")), "says what changed on the tab that is not shown");
    assert.deepEqual([m.enabled("set-undo"), m.enabled("set-redo")], [false, true]);

    m.click("set-toast-redo");
    assert.deepEqual(read(), [end[0], start[1]]);
    assert.ok(m.toast().includes(core.t("settings.historyRedone", { name: core.t("settings.favTitle") })));
    m.click("set-redo");
    assert.deepEqual(read(), end);
    m.click("set-toast-undo");
    assert.deepEqual(read(), [end[0], start[1]]);
  });

  test("a new change after an undo drops what could be redone, and its toast", () => {
    const m = mount();
    m.click("set-fav");
    m.click("set-undo");
    assert.ok(m.toast());
    m.click("set-cunpin");
    assert.deepEqual([m.enabled("set-redo"), m.toast()], [false, null]);
  });

  test("the toast leaves by itself", async () => {
    const m = mount({ virtualClock: true });
    m.click("set-fav");
    m.click("set-undo");
    await drv.flushMicrotasks();
    await drv.clock.advance(7001);
    await drv.flushMicrotasks();
    assert.equal(m.toast(), null);
    assert.equal(m.enabled("set-redo"), true, "the history stays");
  });

  test("a sidebar preset is one step and is named", () => {
    const m = mount();
    const before = plain(m.core.getSettings());
    m.click("set-preset-sidebar-compact");
    const tip = collectTooltips(m.tree()).get("set-undo");
    assert.ok(tip.includes(m.core.t("settings.presetSidebarCompactTitle")));
    m.click("set-undo");
    assert.deepEqual(plain(m.core.getSettings()), before);
    assert.equal(m.enabled("set-undo"), false);
  });

  test("keys undo and redo, but leave a focused text field alone", () => {
    const m = mount();
    const was = m.core.getSettings().showRepoFavicons;
    const now = () => m.core.getSettings().showRepoFavicons;
    m.click("set-fav");
    view.searchInput.focus();
    m.key("z", { platform: true });
    assert.equal(now(), !was, "the field has its own undo");
    view.handle.focus();
    view.searchInput.blur();
    m.key("z", { platform: true });
    assert.equal(now(), was);
    m.key("z", { platform: true, shift: true });
    assert.equal(now(), !was);
    m.key("z", { control: true });
    assert.equal(now(), !was, "Ctrl+Z is not the Mac shortcut");
    m.host.window.platform = "linux";
    m.key("z", { control: true });
    assert.equal(now(), was);
    m.key("y", { control: true });
    assert.equal(now(), !was);
  });

  test("a machine follows the shared value again after its own value is undone", () => {
    const m = mount({ tab: "storage" });
    const { core } = m;
    view.selectTargetScope(GPU, m.cx);
    m.click("git-auto-fetch-0");
    assert.equal(core.hasScopeOverride(GPU, "gitAutoFetchMinutes"), true);
    m.click("set-undo");
    assert.equal(core.hasScopeOverride(GPU, "gitAutoFetchMinutes"), false);
    assert.ok(m.toast().includes(`@${GPU}`) || m.toast().includes(GPU), "names the machine");
    m.click("set-redo");
    assert.equal(core.getScopeSettings(GPU).gitAutoFetchMinutes, 0);
  });

  test("clearing all of a machine's values comes back whole", async () => {
    const m = mount({
      tab: "automation",
      gpu: { unloadGraceSeconds: 30, worktreeCleanup: { worktreeOnClose: false }, projectsBaseDir: "/data/p" },
    });
    const { core } = m;
    const own = () => {
      const s = core.getScopeSettings(GPU);
      return [s.unloadGraceSeconds, s.worktreeCleanup.worktreeOnClose, s.projectsBaseDir];
    };
    const before = own();
    view.selectTargetScope(GPU, m.cx);
    m.click("set-scope-reset");
    await m.confirm();
    m.tree();
    assert.notDeepEqual(own(), before);
    m.click("set-undo");
    assert.deepEqual(own(), before);
  });

  test("undoing a shared value gives back the machine value it had replaced", () => {
    const m = mount({ tab: "storage", fleet: { gitAutoFetchMinutes: 5 }, local: { gitAutoFetchMinutes: 0 } });
    const { core, host } = m;
    m.click("git-auto-fetch-0");
    // The daemon drops an override that equals the shared value.
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", { gitAutoFetchMinutes: 0 });
    host.shared.set("keep.localSettingsOverrides", {});
    m.click("set-undo");
    // At once, so that closing the dialog now loses nothing.
    assert.equal(core.getFleetSettings().gitAutoFetchMinutes, 5);
    assert.equal(core.getScopeSettings(core.LOCAL_SCOPE_ID).gitAutoFetchMinutes, 0);
  });

  test("an undo that lets Keep remove more asks; the step moves only with a yes", async () => {
    const m = mount({ tab: "automation", fleet: { settledThreadCleanupAction: "archive_thread" } });
    const keep = () => m.core.getFleetSettings().worktreeCleanup.worktreeKeepWhen;
    view._lcSel = "worktree";
    const before = keep();
    m.click("set-wc-keep-never");
    assert.equal(m.enabled("set-undo"), false, "nothing changed yet");
    await m.confirm();
    assert.equal(keep(), "never");
    m.click("set-undo");
    assert.equal(m.question(), null, "more protection needs no question");
    assert.equal(keep(), before);
    m.click("set-redo");
    assert.ok(m.question());
    assert.deepEqual([keep(), m.enabled("set-redo")], [before, true]);
    m.host.overlays.pop();
    m.click("set-redo");
    await m.confirm();
    assert.equal(m.enabled("set-redo"), false);
    assert.equal(keep(), "never");
    assert.ok(m.toast().includes(m.core.t("settings.lcProtectTitle")));
  });

  test("undoing part of a preset asks before it brings ‘always remove’ back", async () => {
    const off = { mode: "off", worktreeOnDelete: false, worktreeOnClose: false, worktreeOnMerge: false };
    const rule = { ...off, worktreeSettledAfterDays: null, worktreeUnchanged: false, worktreeKeepWhen: "never" };
    const m = mount({ tab: "automation", fleet: { worktreeCleanup: rule } });
    const keep = () => m.core.getFleetSettings().worktreeCleanup.worktreeKeepWhen;
    m.click("set-preset-policy-safe");
    assert.equal(keep(), "uncommitted-changes");
    view.tab = "display";
    m.click("set-fav");
    m.click("set-toast-undo");
    assert.ok(m.question());
    assert.equal(keep(), "uncommitted-changes");
    await m.confirm();
    assert.equal(keep(), "never");
  });

  test("typing past a machine's folder leaves that machine its folder", async () => {
    const m = mount({ tab: "storage", fleet: { projectsBaseDir: "/a" }, local: { projectsBaseDir: "/b" } });
    const { core, host } = m;
    const type = (text) => {
      view.projectsDirInput.set_value(text);
      view.flushPendingLocEdits();
    };
    m.tree();
    view.projectsDirInput.focus();
    type("/b");
    host.shared.set("keep.rpcOutbox", []);
    host.shared.set("keep.fleetSettings", { projectsBaseDir: "/b" });
    host.shared.set("keep.localSettingsOverrides", {});
    const values = () =>
      [core.getFleetSettings(), core.getScopeSettings(core.LOCAL_SCOPE_ID)].map((s) => s.projectsBaseDir);
    type("/bc");
    assert.deepEqual(values(), ["/bc", "/b"]);
    type("/a");
    assert.deepEqual(values(), ["/a", "/b"]);
    assert.equal(m.enabled("set-undo"), false, "back at the start there is nothing to undo");
  });

  test("redo leaves alone what the change had not changed", () => {
    const m = mount();
    const { core } = m;
    view.tab = "automation";
    const fleet = () => core.getFleetSettings();
    m.click("set-preset-policy-safe");
    m.click("set-undo");
    const same = fleet().worktreeCleanup.worktreeOnMerge;
    core.updateFleetSettings({ worktreeCleanup: { worktreeOnMerge: !same } });
    m.click("set-redo");
    assert.equal(fleet().worktreeCleanup.mode, "off");
    assert.equal(fleet().worktreeCleanup.worktreeOnMerge, !same, "changed on another device since");
  });

  test("a folder typed in pieces is one step, and its field follows undo", async () => {
    const m = mount({ tab: "storage" });
    const input = view.projectsDirInput;
    const saved = () => m.core.getFleetSettings().projectsBaseDir;
    const before = saved();
    m.tree();
    input.focus();
    for (const text of ["/da", "/data", "/data/p"]) {
      input.set_value(text);
      view.flushPendingLocEdits();
      assert.equal(saved(), text);
    }
    input.blur();
    m.click("set-undo");
    await drv.flushMicrotasks();
    assert.deepEqual([saved(), input.value()], [before, before || ""]);
    assert.equal(m.enabled("set-undo"), false);
    m.click("set-redo");
    await drv.flushMicrotasks();
    assert.deepEqual([saved(), input.value()], ["/data/p", "/data/p"]);
    input.focus();
    input.set_value("/data/q");
    view.flushPendingLocEdits();
    m.click("set-undo");
    assert.equal(saved(), "/data/p", "typing after a redo is a step of its own");
  });

  test("the color theme and pinned agents are undone too", async () => {
    const m = mount();
    const { core, host } = m;
    const theme = core.getHerdrAppearance();
    m.click("appearance-dark");
    await drv.flushMicrotasks();
    assert.equal(core.getHerdrAppearance(), "dark");
    m.click("set-undo");
    assert.equal(core.getHerdrAppearance(), theme);

    const agents = ["claude", "codex"].map((id) => ({ id, name: id, installed: true }));
    core.updateSettings({
      pinnedAgentsByMachine: { local: ["claude"], [GPU]: ["codex"] },
      seenInstalledAgentsByMachine: { local: ["claude", "codex"] },
    });
    view.agentEntries = core.reconcileMachineAgentPins(null, agents);
    view.agentsLoaded = true;
    view.tab = "system";
    const pins = () => plain(core.getSettings().pinnedAgentsByMachine);
    m.click("set-ag-tile-codex");
    assert.deepEqual(pins().local, ["claude", "codex"]);
    // Another machine's pins change on their own meanwhile.
    core.updateSettings({ pinnedAgentsByMachine: { ...core.getSettings().pinnedAgentsByMachine, [GPU]: [] } });
    const other = pins()[GPU];
    m.click("set-undo");
    await drv.flushMicrotasks();
    assert.deepEqual(pins().local, ["claude"]);
    assert.deepEqual(pins()[GPU], other, "other machines keep theirs");
    assert.equal(core.getCachedMachineAgents(null).find((a) => a.id === "codex").pinned, false);
    assert.equal(view.agentEntries.find((a) => a.id === "codex").pinned, false);
    assert.ok(host.shared.get("keep.settings"));
  });

  test("a project's rule is undone to what it was, and the change names the project", async () => {
    const m = mount({ tab: "storage" });
    const rules = () => {
      const s = m.core.getSettings();
      return plain([s.projectCleanupOverrides, s.projectGitAutoFetchOverrides, s.projectHandoffOverrides]);
    };
    const before = rules();
    const id = collectIds(m.tree()).find((x) => /^pcmode-\d+-off$/.test(x));
    assert.ok(id);
    m.click(id);
    assert.notDeepEqual(rules(), before);
    m.click("set-undo");
    await m.confirm(); // following the shared rule removes more than ‘off’
    assert.ok(m.toast().includes(m.core.t("settings.cardProjectRulesTitle")));
    assert.ok(m.toast().includes("alpha"));
    assert.deepEqual(rules(), before);
  });

  test("undoing a shared value leaves alone what a machine was given since", async () => {
    const rule = (worktreeKeepWhen) => ({ worktreeCleanup: { worktreeKeepWhen } });
    const m = mount({ tab: "automation", fleet: rule("uncommitted-changes"), gpu: rule("never") });
    const { core, host } = m;
    const keep = (scope) => core.getScopeSettings(scope).worktreeCleanup.worktreeKeepWhen;
    view._lcSel = "worktree";
    m.click("set-wc-keep-never");
    await m.confirm();
    m.tree();
    /** The daemon answers: every write is in force, and a machine value equal to the shared one is gone. */
    const publish = (fleet) => {
      host.shared.set("keep.rpcOutbox", []);
      host.shared.set("keep.fleetSettings", rule(fleet));
      host.shared.set("keep.settings", { ...core.DEFAULT_SETTINGS, ...rule(fleet), machineSettings: { [GPU]: {} } });
      assert.deepEqual([keep(null), keep(GPU)], [fleet, fleet]);
    };
    publish("never");
    core.updateScopeSettings(GPU, rule("uncommitted-changes"));
    for (let round = 0; round < 2; round++) {
      m.click("set-undo");
      await drv.flushMicrotasks();
      assert.deepEqual([keep(null), keep(GPU)], ["uncommitted-changes", "uncommitted-changes"]);
      publish("uncommitted-changes");
      m.click("set-redo");
      await m.confirm();
      m.tree();
      await drv.flushMicrotasks();
      assert.deepEqual([keep(null), keep(GPU)], ["never", "uncommitted-changes"]);
    }
  });

  test("clearing a machine's values again leaves alone what it was given since", async () => {
    const m = mount({
      tab: "automation",
      gpu: { unloadGraceSeconds: 30, worktreeCleanup: { worktreeOnClose: false }, projectsBaseDir: "/data/p" },
    });
    const { core } = m;
    const own = () => {
      const s = core.getScopeSettings(GPU);
      return [s.unloadGraceSeconds, s.worktreeCleanup.worktreeOnClose, s.projectsBaseDir];
    };
    view.selectTargetScope(GPU, m.cx);
    m.click("set-scope-reset");
    await m.confirm();
    m.tree();
    const cleared = own();
    m.click("set-undo");
    core.updateScopeSettings(GPU, { gitAutoFetchMinutes: 9 });
    m.click("set-redo");
    await m.confirm();
    m.tree();
    assert.deepEqual(own(), cleared);
    assert.equal(core.getScopeSettings(GPU).gitAutoFetchMinutes, 9);
  });

  test("Undo in a preset's toast keeps a value changed on another device since", async () => {
    const m = mount({ tab: "automation" });
    const fleet = () => m.core.getFleetSettings();
    const { unloadGraceSeconds, sidebarAutoSettleAfterDays } = fleet();
    m.click("set-preset-policy-safe");
    assert.notEqual(fleet().unloadGraceSeconds, unloadGraceSeconds);
    m.core.updateFleetSettings({ unloadGraceSeconds: 99 });
    m.click("set-toast-undo");
    if (m.question()) await m.confirm();
    assert.equal(fleet().unloadGraceSeconds, 99);
    assert.equal(fleet().sidebarAutoSettleAfterDays, sidebarAutoSettleAfterDays);
  });

  test("Undo in a preset's toast gives a machine its own value back, whatever else changed", async () => {
    const rule = (worktreeOnClose) => ({ worktreeCleanup: { mode: "custom", worktreeOnClose } });
    const m = mount({ tab: "automation", fleet: rule(true), gpu: rule(false) });
    const { core, host } = m;
    const onClose = (scope) => core.getScopeSettings(scope).worktreeCleanup.worktreeOnClose;
    m.click("set-preset-policy-safe");
    // The daemon drops the machine's value, and another device changes something else.
    host.shared.set("keep.settings", { ...host.shared.get("keep.settings"), machineSettings: { [GPU]: {} } });
    core.updateFleetSettings({ unloadGraceSeconds: 99 });
    assert.deepEqual([onClose(null), onClose(GPU)], [false, false]);
    m.click("set-toast-undo");
    await m.confirm();
    m.tree();
    await drv.flushMicrotasks();
    assert.deepEqual([onClose(null), onClose(GPU)], [true, false]);
    assert.equal(core.getFleetSettings().unloadGraceSeconds, 99);
  });

  test("undo goes back to what another device wrote while the question was open", async () => {
    const m = mount({ tab: "automation" });
    const grace = () => m.core.getFleetSettings().unloadGraceSeconds;
    m.click("set-preset-policy-lean");
    m.core.updateFleetSettings({ unloadGraceSeconds: 77 });
    m.tree();
    await m.confirm();
    assert.notEqual(grace(), 77);
    m.click("set-undo");
    assert.equal(grace(), 77);
  });

  test("a cancelled preset is not taken for applied when another device changes one of its values", () => {
    const m = mount({ tab: "automation" });
    m.click("set-preset-policy-lean");
    assert.ok(m.question());
    m.host.overlays.pop();
    m.core.updateFleetSettings({ unloadGraceSeconds: 77 });
    assert.deepEqual([m.toast(), m.enabled("set-undo")], [null, false]);
  });
});
