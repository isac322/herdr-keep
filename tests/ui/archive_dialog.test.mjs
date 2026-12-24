import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { assertTreeBridgeParity, createUiDriver, nodeProps } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

const DAY = 86400000;
const archiveRows = (frame) => frame.ids().filter((id) => id.startsWith("archive-row-"));

async function mountArchive({ empty = false, withPendingDelete = false, configure } = {}) {
  const drv = createUiDriver({ qaBridge: true, virtualClock: true });
  activeDrv = drv;
  drv.seedWorkspace();
  drv.core.updateSettings({ autoResumeOnUnsettle: false, confirmThreadDelete: true, confirmThreadArchive: true });
  const { host, core } = drv;
  const now = drv.now();
  if (withPendingDelete) host.shared.set("keep.pendingDeletedTabs", { "arch-hidden": true });
  core.mutateState((d) => {
    if (empty) return;
    const fixtures = [
      { id: "arch-log", title: "Review log", project: "beta", days: 2 },
      { id: "arch-api", title: "API notes", project: "alpha", days: 5 },
      { id: "arch-plan", title: "Release plan", project: "beta", days: 8 },
    ];
    if (withPendingDelete) fixtures.push({ id: "arch-hidden", title: "Deleting thread", project: "alpha", days: 1 });
    for (const { id, title, project, days } of fixtures) {
      d.sessions[id] = drv.mkSessionView({
        id,
        title,
        spaceId: `gone-${project}`,
        archivedAt: now - days * DAY,
        snapshot: { agent: "shell", cwd: `/tmp/${project}`, title },
      });
    }
  });
  configure?.(drv);
  const m = await drv.mountReady("keep-archive");
  assertTreeBridgeParity(m.render(), await m.snapshot());
  return { drv, m };
}

async function click(m, id, options) {
  const result = await m.act({ id, action: "click", ...options });
  assert.equal(result.ok, true, JSON.stringify(result.error));
}

async function clickRowAction(m, action, id) {
  await click(m, `archive-${action}-${id}`);
}

describe("Archived threads", () => {
  test("lists archived threads newest first and opens from the sidebar and palette", async () => {
    const { drv, m } = await mountArchive({ withPendingDelete: true });
    await drv.flushAsync();
    const frame = m.render();
    assert.deepEqual(archiveRows(frame), ["archive-row-arch-log", "archive-row-arch-api", "archive-row-arch-plan"]);
    assert.match(frame.text(), /Archived threads 3/);
    assert.match(frame.text(), /API notes alpha · Archived 5d ago/);
    assert.doesNotMatch(frame.text(), /Active Thread|Deleting thread|Worktree removed|Worktree still exists/);

    const sidebar = await drv.mountReady("keep-sidebar");
    sidebar.render().click("sb-footer-arch");
    const command = drv.host.runs.at(-1);
    assert.equal(command?.cmd, "mod.open");
    assert.equal(command?.args.name, "keep-archive");
    const palette = drv.manifest.mods.find(({ name }) => name === "keep-header").manifest.palette;
    const item = palette.find(({ title }) => title === "Keep: Archived threads");
    assert.equal(item?.command, "mod.open");
    assert.equal(item?.group, "Keep");
    assert.equal(item?.args.name, "keep-archive");
  });

  test("labels a remote thread's host and shows its offline status", async () => {
    const { drv, m } = await mountArchive({
      configure(d) {
        d.host.shared.set("keep.daemonPeers", [{ name: "gpu-box", core_id: "core-gpu", state: "needs_login" }]);
        d.core.mutateState((state) => {
          state.sessions["gpu-box/arch-remote"] = d.mkSessionView({
            id: "gpu-box/arch-remote",
            spaceId: "gpu-box/sp-archive",
            title: "Remote log",
            machine: "gpu-box",
            archivedAt: d.now() - DAY,
            snapshot: { agent: "shell", cwd: "/srv/archive", title: "Remote log", machine: "gpu-box" },
          });
        });
      },
    });
    const frame = m.render();
    const remote = drv.collectText(frame.find("archive-row-gpu-box/arch-remote")).join(" ");
    assert.match(remote, / · @gpu-box · Archived 1d ago/);
    assert.match(remote, /\bOffline\b/);
    const local = drv.collectText(frame.find("archive-row-arch-api")).join(" ");
    assert.doesNotMatch(local, /@gpu-box|\bOffline\b/);

    drv.host.shared.set("keep.daemonPeers", [{ name: "gpu-box", core_id: "core-gpu", state: "connected" }]);
    const connected = drv.collectText(m.render().find("archive-row-gpu-box/arch-remote")).join(" ");
    assert.match(connected, /@gpu-box/);
    assert.doesNotMatch(connected, /\bOffline\b/);
  });

  test("only shows worktree status when the worktree path and its existence are known", async () => {
    const { drv, m } = await mountArchive({
      configure({ host, core }) {
        core.mutateState((d) => {
          d.gitCache["local::/tmp/beta"] = { cwd: "/tmp/beta", root: "/tmp/beta", isGit: true, isWorktree: true };
        });
        host.wsMockActive = true;
        host.rpcHandler = async (method, { path }) =>
          method === "fs.stat" ? { expanded: path, home: "/home/tester", exists: path === "/tmp/alpha" } : {};
      },
    });
    await drv.flushAsync();
    const frame = m.render();
    const apiText = drv.collectText(frame.find("archive-row-arch-api")).join(" ");
    const planText = drv.collectText(frame.find("archive-row-arch-plan")).join(" ");
    assert.match(apiText, /Worktree still exists/);
    assert.match(planText, /Worktree removed/);
  });

  test("Tab reaches the head before the rows", async () => {
    const { drv, m } = await mountArchive();
    drv.pressKey(m.render(), null, "tab");
    m.render();
    drv.pressKey(m.render(), null, "enter");
    assert.equal(drv.host.closedOverlays.length, 1, "the first stop is Close, not a row's checkbox");
  });

  test("searches titles and projects, and sorts into project sections", async () => {
    const { m } = await mountArchive();
    assert.equal((await m.act({ id: "archive-search", action: "type", text: "  API " })).ok, true);
    assert.deepEqual(archiveRows(m.render()), ["archive-row-arch-api"]);
    assert.equal((await m.act({ id: "archive-search", action: "type", text: "BETA", replace: true })).ok, true);
    assert.deepEqual(archiveRows(m.render()), ["archive-row-arch-log", "archive-row-arch-plan"]);
    assert.equal((await m.act({ id: "archive-search", action: "type", text: "missing", replace: true })).ok, true);
    assert.match(m.render().text(), /No threads match “missing”/);
    assert.equal((await m.act({ id: "archive-search", action: "type", text: " ", replace: true })).ok, true);
    m.render();
    await click(m, "archive-sort-project");
    const grouped = m.render();
    assert.deepEqual(archiveRows(grouped), ["archive-row-arch-api", "archive-row-arch-log", "archive-row-arch-plan"]);
    assert.match(grouped.text(), /alpha API notes.* beta Review log.*Release plan/);
    assertTreeBridgeParity(grouped, await m.snapshot());
  });

  test("clearing search with Escape or the inline button keeps existing picks", async () => {
    const { drv, m } = await mountArchive();
    await click(m, "archive-select-all");
    for (const method of ["escape", "button"]) {
      assert.ok((await m.act({ id: "archive-search", action: "type", text: "missing" })).ok);
      const filtered = m.render();
      assert.deepEqual(archiveRows(filtered), []);
      if (method === "escape") assert.ok(drv.pressKey(filtered, null, "escape")._stopped);
      else await click(m, "archive-search-clear");
      assert.match(m.render().text(), /3 selected/);
      assert.equal(archiveRows(m.render()).length, 3);
      assert.equal(drv.host.closedOverlays.length, 0);
    }
  });

  test("restores one thread and undo re-archives it without asking for confirmation", async () => {
    const { drv, m } = await mountArchive();
    await clickRowAction(m, "restore", "arch-api");
    await drv.flushAsync();
    const restored = m.render();
    const cardH = (frame) => nodeProps(drv.findById(frame.tree, "keep-archive-card").node).h;
    const restoredFit = m.view.fitH;
    assert.equal(cardH(restored), drv.core.UI.dialogMinH, "a short list keeps the shortest dialog height");
    assert.equal(drv.core.getState().sessions["arch-api"].shelf, "active");
    assert.equal(restored.has("archive-row-arch-api"), false);
    assert.match(restored.text(), /Restored “API notes” to the sidebar/);
    assertTreeBridgeParity(restored, await m.snapshot());
    await click(m, "archive-undo");
    const undone = m.render();
    assert.equal(drv.core.getState().sessions["arch-api"].shelf, "archived");
    assert.equal(undone.has("archive-row-arch-api"), true);
    assert.equal(undone.has("archive-toast"), false);
    const { UI } = drv.core;
    assert.equal(m.view.fitH - restoredFit, UI.modalRowH - UI.modalBarH, "undo has its own strip, off the rows");
    assert.equal(cardH(undone), UI.dialogMinH);
    assert.equal(drv.host.overlays.length, 0);
  });

  test("clears selections, restores the bulk selection, and expires undo after seven seconds", async () => {
    const { drv, m } = await mountArchive();
    await click(m, "archive-select-arch-api");
    assert.match(m.render().text(), /1 selected/);
    await click(m, "archive-select-arch-api");
    assert.equal(m.render().has("archive-bulk-restore"), false);

    await click(m, "archive-select-arch-api");
    m.render();
    await click(m, "archive-select-arch-plan");
    const picked = m.render();
    assert.match(picked.text(), /2 selected.*Restore 2.*Delete 2/);
    const snap = await m.snapshot();
    assertTreeBridgeParity(picked, snap);
    const checkbox = snap.nodes.find(({ id }) => id === "archive-select-arch-plan");
    assert.equal(checkbox?.checked, true);
    assert.equal(checkbox?.parentId, "archive-row-arch-plan");
    await click(m, "archive-bulk-restore");
    await drv.flushAsync();
    const restored = m.render();
    assert.match(restored.text(), /Restored 2 threads to the sidebar/);
    assert.deepEqual(archiveRows(restored), ["archive-row-arch-log"]);
    assert.equal(restored.has("archive-bulk-restore"), false);
    await drv.clock.advance(6999);
    assert.equal(m.render().has("archive-undo"), true);
    await drv.clock.advance(1);
    assert.equal(m.render().has("archive-undo"), false);
  });

  test("select all picks the rows the search shows, then drops every pick", async () => {
    const { m } = await mountArchive();
    const allChecked = async () => (await m.snapshot()).nodes.find((n) => n.id === "archive-select-all")?.checked;
    m.render();
    assert.equal(await allChecked(), false);
    await click(m, "archive-select-all");
    assert.match(m.render().text(), /3 selected.*Restore 3.*Delete 3/);
    assert.equal(await allChecked(), true);

    await click(m, "archive-select-all");
    assert.equal(m.render().has("archive-bulk-restore"), false);
    assert.equal((await m.act({ id: "archive-search", action: "type", text: "beta" })).ok, true);
    m.render();
    await click(m, "archive-select-all");
    assert.match(m.render().text(), /2 selected/, "only the rows the search shows");
    assert.equal((await m.act({ id: "archive-search", action: "type", text: " ", replace: true })).ok, true);
    m.render();
    assert.equal(await allChecked(), false, "the row the search hid can still be added");
    await click(m, "archive-select-all");
    assert.match(m.render().text(), /3 selected/);
    assert.equal((await m.act({ id: "archive-search", action: "type", text: "beta" })).ok, true);
    m.render();
    await click(m, "archive-select-all");
    assert.equal(m.render().has("archive-bulk-restore"), false, "clearing drops picks the search hid");
    assert.equal((await m.act({ id: "archive-search", action: "type", text: "alpha" })).ok, true);
    assert.equal(m.render().has("archive-select-all"), false, "one row needs no select all");
  });

  test("requires a second action before single or bulk deletion, and cancel does not delete", async () => {
    const deleted = [];
    const { drv, m } = await mountArchive({
      configure({ host }) {
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "session.delete") {
            deleted.push(params.tab_id);
            return { deleted: true };
          }
          return {};
        };
      },
    });
    const confirmDelete = async () => {
      // With no header to drain delegated actions in this fixture, use the direct SDK path.
      const owner = drv.host.shared.get("keep.headerOwnerAlive");
      drv.host.shared.delete("keep.headerOwnerAlive");
      try {
        await click(m, "archive-confirm-ok", { allowConfirm: true });
        await drv.flushAsync();
      } finally {
        drv.host.shared.set("keep.headerOwnerAlive", owner);
      }
    };
    await clickRowAction(m, "delete", "arch-api");
    assert.match(m.render().text(), /API notes alpha.*The thread and its terminal session will be permanently deleted/);
    assert.equal(drv.core.getState().sessions["arch-api"].shelf, "archived");
    assert.deepEqual(deleted, []);
    await click(m, "archive-confirm-cancel");
    assert.equal(m.render().has("archive-row-arch-api"), true);
    assert.deepEqual(deleted, []);

    m.render();
    await clickRowAction(m, "delete", "arch-api");
    m.render();
    const blocked = await m.act({ id: "archive-confirm-ok", action: "click" });
    assert.equal(blocked.error?.code, "CONFIRM_REQUIRED");
    await confirmDelete();
    assert.deepEqual(deleted, ["arch-api"]);
    assert.equal(m.render().has("archive-row-arch-api"), false);

    await click(m, "archive-select-arch-log");
    m.render();
    await click(m, "archive-select-arch-plan");
    m.render();
    await click(m, "archive-bulk-delete");
    const confirm = m.render();
    assert.match(confirm.text(), /Delete 2 threads\?/);
    assertTreeBridgeParity(confirm, await m.snapshot());
    assert.deepEqual(deleted, ["arch-api"]);
    await confirmDelete();
    assert.match(m.render().text(), /No archived threads/);
    assert.deepEqual(deleted, ["arch-api", "arch-log", "arch-plan"]);
  });

  test("shows the empty archive and releases the live undo timer on close", async () => {
    const { drv, m } = await mountArchive({ empty: true });
    const empty = m.render();
    assert.match(empty.text(), /No archived threads/);
    assert.equal(empty.has("archive-bulk-restore"), false);
    drv.core.mutateState((d) => {
      d.sessions.tb1 = drv.mkSessionView({ id: "tb1", title: "New archive", archivedAt: drv.now() });
    });
    m.render();
    await clickRowAction(m, "restore", "tb1");
    await drv.flushAsync();
    assert.equal(m.render().has("archive-undo"), true);
    m.close();
  });
});

describe("delete confirmation", () => {
  test("says what happens to a worktree that only the deleted threads use", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core } = drv;
    const session = (id, cwd) =>
      drv.mkSessionView({ id, title: id, spaceId: `gone-${id}`, snapshot: { agent: "shell", cwd, title: id } });
    core.mutateState((d) => {
      d.sessions.wt = session("wt", "/tmp/wt/one/src");
      d.sessions.main = session("main", "/tmp/repo");
      const repo = { isGit: true, commonDir: "/tmp/repo/.git" };
      d.gitCache["local::/tmp/wt/one/src"] = { ...repo, root: "/tmp/wt/one", isWorktree: true };
      d.gitCache["local::/tmp/repo"] = { ...repo, root: "/tmp/repo", isWorktree: false };
    });
    const rule = (worktreeKeepWhen, extra) =>
      core.updateSettings({
        worktreeCleanup: {
          ...core.getSettings().worktreeCleanup,
          mode: "custom",
          worktreeOnDelete: true,
          worktreeKeepWhen,
        },
        ...extra,
      });

    rule("uncommitted-changes");
    assert.deepEqual(
      { ...core.worktreeDeleteNote(["wt"]) },
      {
        text: "The worktree is removed too, unless it has uncommitted changes.",
        danger: false,
      }
    );
    assert.equal(core.worktreeDeleteNote(["main"]), null, "a local checkout stays");
    core.mutateState((d) => {
      d.sessions.far = drv.patchSessionView(session("far", "/srv/shop"), {
        machine: "build-box",
        snapshot: { agent: "shell", cwd: "/srv/shop", branch: "fix/cart", title: "far" },
      });
    });
    assert.deepEqual({ ...core.deleteSubject("far") }, { title: "far", place: "shop · fix/cart · @build-box" });
    rule("never");
    assert.deepEqual(
      { ...core.worktreeDeleteNote(["wt", "main"]) },
      {
        text: "The worktree is removed too, including uncommitted changes.",
        danger: true,
      }
    );

    core.mutateState((d) => {
      d.sessions.peer = session("peer", "/tmp/wt/one");
    });
    assert.equal(core.worktreeDeleteNote(["wt"]), null, "another thread still uses it");
    assert.equal(core.worktreeDeleteNote(["wt", "peer"])?.danger, true);
    rule("never", { projectCleanupOverrides: { "local::/tmp/repo": { mode: "off" } } });
    assert.equal(core.worktreeDeleteNote(["wt", "peer"]), null, "the project's own rule wins");
  });
});

describe("pull request list", () => {
  test("counts and links only pull requests that a thread is behind", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host } = drv;
    const url = (repo, n) => `https://github.com/acme/${repo}/pull/${n}`;
    const thread = (id, extra) =>
      drv.mkSessionView({ id, title: id, snapshot: { agent: "claude", cwd: "/w/app", branch: "fix/a" }, ...extra });
    core.mutateState((d) => {
      d.gitCache = { "local::/w/app": { isGit: true, root: "/w/app", repoIdentity: "github.com/acme/app" } };
      d.sessions = {
        old: thread("old", { shelf: "settled", lastActivityAt: 9 }),
        live: thread("live", { shelf: "active", lastActivityAt: 1 }),
        pushed: thread("pushed", {
          shelf: "settled",
          snapshot: { agent: "claude", cwd: "/w/app", branch: "main" },
          trackedPrs: [{ repo: "acme/app", branch: "fix/b", number: 2, state: "OPEN", url: url("app", 2) }],
        }),
      };
      const cached = (branch, number, repo) => ({
        state: "OPEN",
        root: "/w/app",
        branch,
        number,
        url: url(repo, number),
      });
      d.prCache = { a: cached("fix/a", 1, "app"), orphan: cached("fix/z", 3, "app"), other: cached("fix/a", 1, "web") };
    });
    host.spaces = [];
    const st = core.getState();
    assert.equal(core.openThreadPrCount(st, []), 2, "neither an orphan branch nor another repository counts");
    const match = core.threadPrMatcher(st, []);
    assert.equal(
      match({ url: url("app", 1), branch: "fix/a" }),
      "live",
      "an unsettled thread comes before a settled one"
    );
    assert.equal(match({ url: url("app", 2), branch: "fix/b" }), "pushed", "the thread that pushed it");
    assert.equal(match({ url: url("web", 1), branch: "fix/a" }), null);
  });

  test("names the open thread on the branch, then the latest unsettled one, then a settled one", () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { core, host } = drv;
    // A live thread has no snapshot: its terminal says which branch it is on.
    const live = (id, lastActivityAt) =>
      drv.mkSessionView({ id, title: id, shelf: "active", lastActivityAt, snapshot: null });
    const pr = { url: "https://github.com/acme/app/pull/1", branch: "fix/a" };
    core.mutateState((d) => {
      d.gitCache = { "local::/w/app": { isGit: true, root: "/w/app", repoIdentity: "github.com/acme/app" } };
      d.sessions = {
        settled: drv.mkSessionView({
          id: "settled",
          shelf: "settled",
          lastActivityAt: 99,
          snapshot: { agent: "claude", cwd: "/w/app", branch: "fix/a" },
          trackedPrs: [{ repo: "acme/app", branch: "fix/a", number: 1, state: "OPEN", url: pr.url }],
        }),
        older: live("older", 1),
        latest: live("latest", 5),
        elsewhere: live("elsewhere", 50),
      };
    });
    const ids = ["older", "latest", "elsewhere"];
    host.spaces = [
      { id: "s", name: "app", folder: "/w/app", machine: null, tabs: ids.map((id) => ({ id, name: id })) },
    ];
    host.panes = ids.map((id) => ({
      pane: `p-${id}`,
      tab: id,
      terminal: `t-${id}`,
      cwd: "/w/app",
      branch: id === "elsewhere" ? "main" : "fix/a",
    }));
    const winner = (tab) => {
      host.focused = { space: "s", tab, pane: `p-${tab}` };
      return core.threadPrMatcher(core.getState(), host.spaces)(pr);
    };
    assert.equal(winner("older"), "older", "the open thread");
    assert.equal(winner("elsewhere"), "latest", "the open thread is on another branch");
    core.mutateState((d) => {
      delete d.sessions.older;
      delete d.sessions.latest;
    });
    assert.equal(winner("elsewhere"), "settled");
  });

  test("lists pull requests of open threads first and fits its height to the filter", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    drv.core.mutateState((d) => {
      d.sessions.tb1 = drv.patchSessionView(d.sessions.tb1, {
        shelf: "active",
        snapshot: { agent: "shell", branch: "fix/mine" },
      });
    });
    const { view } = drv.mountView("keep-prs");
    const pr = (number, state, headRefName, day) => ({
      number,
      state,
      headRefName,
      title: `PR ${number}`,
      url: `https://example.com/${number}`,
      updatedAt: `2026-01-0${day}T00:00:00Z`,
    });
    const list = [pr(1, "MERGED", "a", 2), pr(2, "OPEN", "b", 3), pr(3, "OPEN", "fix/mine", 1)];
    for (let n = 4; n < 10; n++) list.push(pr(n, "CLOSED", `x${n}`, 1));
    const rowNumbers = () =>
      drv
        .collectIds(view.render(drv.makeCx()))
        .filter((id) => id.startsWith("pr-row-"))
        .map((id) => Number(id.split("-").pop()));
    view.loading = false;
    view.filter = "ALL";
    view.prs = [...list].reverse();
    assert.equal(rowNumbers()[0], 3, "the pull request of a thread leads, whatever its age");
    const heads = drv.collectText(view.render(drv.makeCx()));
    assert.ok(heads.includes("Thread branches") && heads.includes("Other pull requests"));
    view.loading = false;
    view.prs = [{ ...list[0], state: "OPEN", isDraft: true }];
    assert.ok(drv.collectText(view.render(drv.makeCx())).includes("Draft"), "a draft says so in its row");
    view.prs = [{ ...list[0], state: "MERGED", isDraft: false }];
    const mergedCount = (filter) => {
      view.filter = filter;
      return drv.collectText(view.render(drv.makeCx())).filter((text) => text === "Merged").length;
    };
    assert.equal(mergedCount("ALL") - mergedCount("MERGED"), 1, "only All names the state in the row");
    view.prs = list;
    const height = (filter) => {
      view.filter = filter;
      return nodeProps(drv.findById(view.render(drv.makeCx()), "keep-prs-card").node)?.h;
    };
    const { UI } = drv.core;
    assert.equal(height("OPEN"), UI.dialogMinH, "a short list keeps the shortest dialog height");
    assert.ok(height("ALL") > UI.dialogMinH && height("ALL") <= UI.dialogH, "a longer one grows the dialog");
    height("OPEN");
    const openTexts = drv.collectText(view.render(drv.makeCx()));
    view.filter = "MERGED";
    assert.ok(!drv.collectText(view.render(drv.makeCx())).includes("Thread branches"), "no head without a thread");
    assert.ok(openTexts.includes("Thread branches"));
    view.close();
    const badge = drv.mountView("keep-prs", { filter: "yours" }).view;
    badge.loading = false;
    badge.prs = list;
    const yours = badge.render(drv.makeCx());
    assert.ok(drv.collectText(yours).includes("Thread branches 1"), "the first segment names the count of the badge");
    assert.deepEqual(
      Array.from(drv.collectIds(yours)).filter((id) => id.startsWith("pr-row-")),
      ["pr-row-3"],
      "only open pull requests with a thread"
    );
    badge.close();
  });
});

describe("archive result message", () => {
  test("says archived only after the daemon confirms, and names a thread it kept", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { host, core } = drv;
    core.stopDaemonSync({ disconnect: true });
    host.panes = [];
    host.terminals = [];
    const session = (shelf) => drv.mkSessionView({ id: "tb1", title: "Fix login", shelf });
    const snapshot = { core_id: "local-1", head_seq: 1, sessions: { tb1: session("active") }, projects: {} };
    let answer;
    host.wsMockActive = true;
    host.rpcHandler = (method) => {
      if (method === "session.archive") return new Promise((ok, fail) => (answer = { ok, fail }));
      if (method === "state.snapshot") return { local_core_id: "local-1", snapshot, machines: { "local-1": snapshot } };
      return {};
    };
    const { view, cx } = drv.mountView("keep-header");
    const turn = async () => {
      for (let i = 0; i < 4; i++) await drv.flushAsync();
      view.render(cx);
    };
    view.render(cx);
    await turn();
    const toast = () => core.getState().ui.toast;
    const shelf = () => core.getState().sessions.tb1?.shelf;
    const archive = async () => {
      core.clearToast();
      answer = null;
      core.archiveThread("tb1", true);
      await turn();
      assert.ok(answer, "the request reached the daemon");
      assert.equal(toast(), null, "no result is claimed before the reply");
    };

    await archive();
    answer.fail(Object.assign(new Error("Busy"), { code: "thread_busy" }));
    await turn();
    assert.match(toast().message, /^“Fix login” was not archived\. Can't change it/);
    assert.equal(toast().undoAction, null);
    assert.equal(shelf(), "active", "a refused archive leaves the thread in place");

    await archive();
    answer.fail(Object.assign(new Error("Timed out"), { code: "timeout" }));
    await turn();
    assert.equal(toast(), null, "a lost reply is not a result yet");
    await drv.clock.advance(1600);
    await turn();
    assert.equal(toast()?.message, "“Fix login” was not archived. The daemon did not reply.");
    assert.equal(shelf(), "active", "a lost archive leaves the thread in place");

    await archive();
    answer.ok({ session: session("archived") });
    await turn();
    assert.equal(toast()?.message, "Archived “Fix login”");
    assert.deepEqual({ ...toast().undoAction }, { type: "unarchive", tabId: "tb1" });

    core.mutateState((d) => {
      d.sessions.tb1 = session("active");
    });
    await archive();
    answer.fail(Object.assign(new Error("Timed out"), { code: "timeout" }));
    snapshot.sessions.tb1 = session("archived");
    await turn();
    await drv.clock.advance(1600);
    await turn();
    assert.equal(toast()?.message, "Archived “Fix login”", "a lost reply is settled by the snapshot");
    view.close();
  });
});

describe("held parent alert", () => {
  test("keep-header re-syncs at a held alert's deadline when nothing else changes", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { host, core } = drv;
    const kids = {
      total: 1,
      working: 1,
      attention: 0,
      failed: 0,
      done: 0,
      idle: 0,
      highestStatus: "working",
      hasActive: true,
      hasCrossProject: false,
      items: [],
    };
    core.mutateState((d) => {
      d.sessions.tb1 = drv.patchSessionView(d.sessions.tb1, {
        shelf: "active",
        isWorkingEffective: false,
        children: kids,
      });
    });
    host.focused = { space: "sp1", tab: "tb2", pane: "p9" };
    const cx = drv.makeCx();
    let asked = 0;
    const baseNotify = cx.notify;
    cx.notify = (...args) => {
      asked++;
      return baseNotify?.apply(cx, args);
    };
    const hdr = drv.mountView("keep-header", {}, cx);
    // Render only when the header asks (a state change or its own timer), like the host does.
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await drv.flushAsync();
        if (!asked) return;
        asked = 0;
        hdr.view.render(cx);
      }
    };
    hdr.view.render(cx);
    await settle();
    core.rememberHeldDoneAlert("tb1");
    hdr.view.render(cx); // setShared re-renders every mod
    await settle();
    const done = () => host.notifications.filter((n) => n?.keep?.tabId === "tb1" && n?.keep?.status === "done").length;
    assert.equal(done(), 0, "inside the daemon's window nothing is posted yet");
    const waitMs = (core.getSettings().workingHysteresisMs || 0) + 4000;
    await drv.clock.advance(waitMs + 100);
    await settle();
    assert.equal(done(), 1, "the deadline posts the parent once with no other change");
    await drv.clock.advance(waitMs);
    await settle();
    assert.equal(done(), 1, "and only once");
  });
});
