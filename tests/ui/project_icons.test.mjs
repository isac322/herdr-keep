import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { collectText, createUiDriver, findById, nodeHandler } from "./driver.mjs";

const GPU = "gpu-box";
const LOCAL_KEY = "local::/work/acme";
const GPU_KEY = `${GPU}::/srv/tools`;

let drv = null;
let view = null;

afterEach(() => {
  view?.close();
  view = null;
  drv?.dispose({ checkLeaks: true });
  drv = null;
});

/** Mounts `mod` with a project here and one on gpu-box; `answer(machine)` replies to a refresh. */
function mount(mod, props, answer) {
  drv = createUiDriver();
  drv.seedWorkspace();
  const { host, core } = drv;
  const calls = [];
  host.wsMockActive = true;
  host.machines = [
    { name: null, status: "connected" },
    { name: GPU, status: "connected" },
  ];
  host.shared.set("keep.remoteV2Peers", { [GPU]: true });
  host.shared.set("keep.daemonPeers", [{ name: GPU, core_id: "core-gpu", state: "connected" }]);
  const project = (key, machine, folder, name) => ({
    key,
    machine,
    folder,
    name,
    faviconPath: "",
    faviconCheckedAt: 1,
  });
  core.mutateState((d) => {
    d.projects = {
      [LOCAL_KEY]: project(LOCAL_KEY, null, "/work/acme", "acme"),
      [GPU_KEY]: project(GPU_KEY, GPU, "/srv/tools", "tools"),
    };
  });
  host.rpcHandler = async (method, params) => {
    if (method !== "project.refresh_favicons") return {};
    calls.push({ machine: params.machine ?? null, keys: params.keys });
    return answer(params.machine ?? null);
  };
  const mounted = drv.mountView(mod, props);
  view = mounted.view;
  const tree = () => view.render(mounted.cx);
  return {
    core,
    calls,
    has: (id) => Boolean(findById(tree(), id).node),
    enabled: (id) => typeof nodeHandler(findById(tree(), id).node, "click") === "function",
    text: (id) => collectText(findById(tree(), id).node).join(" "),
    click: (id) => drv.clickElement(tree(), id),
    draws: (icon) => JSON.stringify(tree()).includes(icon),
    async settle() {
      for (let i = 0; i < 200 && (view._iconsRefreshing || view._iconRefreshing); i++) await Bun.sleep(5);
      assert.ok(!view._iconsRefreshing && !view._iconRefreshing, "the refresh ends");
    },
  };
}

const menuProps = { mode: "project", projectKey: LOCAL_KEY, projectName: "acme", folder: "/work/acme", machine: null };

describe("Project icon refresh", () => {
  test("Settings checks every machine once and adds up what changed", async () => {
    const m = mount("keep-settings", { tab: "display" }, () => ({ checked: 1, found: 1, changed: 1 }));
    m.click("set-fav-refresh-now");
    assert.ok(m.text("set-fav-refresh-row").includes(m.core.t("settings.agentChecking")));
    await m.settle();
    assert.deepEqual(
      m.calls.toSorted((a, b) => String(a.machine).localeCompare(String(b.machine))),
      [
        { machine: GPU, keys: null },
        { machine: null, keys: null },
      ]
    );
    assert.ok(m.text("set-fav-refresh-row").includes(m.core.t("icons.updated", { n: 2 })));
  });

  test("Settings names a machine that could not be checked and still reports the others", async () => {
    const m = mount("keep-settings", { tab: "display" }, (machine) => {
      if (machine) throw Object.assign(new Error("unknown method"), { code: "unknown_method" });
      return { checked: 1, found: 1, changed: 0 };
    });
    m.click("set-fav-refresh-now");
    await m.settle();
    const row = m.text("set-fav-refresh-row");
    assert.ok(row.includes(m.core.t("icons.upToDate", { n: 1 })) && row.includes(GPU), row);
  });

  test("Settings names an offline machine whose projects are not known yet", async () => {
    const m = mount("keep-settings", { tab: "display" }, () => ({ checked: 1, found: 1, changed: 0 }));
    drv.host.shared.set("keep.daemonPeers", [
      { name: "laptop", core_id: "core-laptop", state: "unreachable" },
      { name: "bare", core_id: "core-bare", state: "not_installed" },
    ]);
    m.core.mutateState((d) => {
      delete d.projects[GPU_KEY];
    });
    m.click("set-fav-refresh-now");
    await m.settle();
    const row = m.text("set-fav-refresh-row");
    assert.ok(row.includes("laptop") && !row.includes("bare"), row);
  });

  test("Settings does not call icons up to date when no project could be checked", async () => {
    const m = mount("keep-settings", { tab: "display" }, () => ({ checked: 0, found: 0, changed: 0 }));
    m.click("set-fav-refresh-now");
    await m.settle();
    assert.ok(m.text("set-fav-refresh-row").includes(m.core.t("icons.notChecked")));
  });

  test("Settings says how many projects could not be checked", async () => {
    const m = mount("keep-settings", { tab: "display" }, () => ({ checked: 1, found: 1, changed: 0, skipped: 1 }));
    m.click("set-fav-refresh-now");
    await m.settle();
    const row = m.text("set-fav-refresh-row");
    assert.ok(row.includes(m.core.t("icons.upToDate", { n: 2 })), row);
    assert.ok(row.includes(m.core.t("icons.skipped", { n: 2 })), row);
  });

  test("Settings turns the button off while repository icons are not shown", () => {
    const m = mount("keep-settings", { tab: "display" }, () => ({}));
    assert.ok(m.enabled("set-fav-refresh-now"));
    m.click("set-fav");
    assert.ok(!m.enabled("set-fav-refresh-now"));
  });

  test("the project menu drops the icon it was opened with once the repository has none", async () => {
    const opened = "keep-favicons/opened.svg";
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "keep-icons-"));
    try {
      fs.mkdirSync(path.join(appHome, "keep-favicons"));
      fs.writeFileSync(path.join(appHome, opened), "<svg/>");
      const m = mount("keep-context-menu", { ...menuProps, faviconPath: opened }, () => ({}));
      drv.host.appHome = appHome;
      m.core.clearFaviconCache();
      const drawn = () => JSON.stringify(m.core.renderProjectIcon("acme", { faviconPath: opened })).includes(opened);
      for (let i = 0; i < 200 && !drawn(); i++) await Bun.sleep(5);
      assert.ok(drawn(), "the old file can still be drawn");
      assert.ok(!m.draws(opened));
      m.core.mutateState((d) => {
        d.projects[LOCAL_KEY].faviconPath = opened;
      });
      assert.ok(m.draws(opened), "the menu draws the icon of the live project");
    } finally {
      fs.rmSync(appHome, { recursive: true, force: true });
    }
  });

  test("the project menu checks its own project and says when there is no icon", async () => {
    const m = mount("keep-context-menu", menuProps, () => ({ checked: 1, found: 0, changed: 0 }));
    m.click("cm-proj-icon-refresh");
    await m.settle();
    assert.deepEqual(m.calls, [{ machine: null, keys: [LOCAL_KEY] }]);
    assert.equal(m.text("cm-proj-icon-result"), m.core.t("icons.notFound"));
  });

  test("the project menu offers no check while a chosen symbol hides the repository icon", () => {
    const m = mount("keep-context-menu", menuProps, () => ({}));
    assert.ok(m.has("cm-proj-icon-refresh"));
    m.click("cm-proj-icon-cpu");
    assert.ok(!m.has("cm-proj-icon-refresh"));
  });
});
