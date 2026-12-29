import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeId, nodeProps, nodeTag } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Popups, Core Dialogs, Project Home & Command Palette Guards", () => {
  test("3-(9): keep-context-menu, keep-snooze & keep-project-filter popups", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      resetLayout,
      seedWorkspace,
      mkSessionView,
      mountView,
      core,
      collectIds,
      findById,
      clickElement,
      pressKey,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (9) keep-context-menu, keep-snooze, keep-project-filter popups ---
    {
      // One pick closes the menu, so each pick opens its own.
      const openMenu = () => {
        const { view, cx } = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", triggerId: "hdr-more" });
        return view.render(cx);
      };
      const cmFlatTree = openMenu();
      clickElement(cmFlatTree, "cm-pin-0");
      // Opening right panel from context menu must transition panelAnim straight to 'open' (not stuck 'entering')
      resetLayout({ panelHidden: true });
      const cmFlatChgTree = openMenu();
      const cmChangesId = collectIds(cmFlatChgTree).find((id) => id.startsWith("cm-changes-"));
      assert.ok(cmChangesId, "Flat context menu includes cm-changes-* action");
      clickElement(cmFlatChgTree, cmChangesId);
      assert.equal(
        host.shared.get("keep.panelAnim"),
        "open",
        "Context menu cm-changes sets keep.panelAnim='open' cleanly"
      );

      clickElement(openMenu(), "cm-pin-0");
      assert.equal(host.shared.get("keep.activePopup")?.reason, "action");

      // cm-mem-* closes the popup at once, and still sends the request
      const prevWsCm = host.wsMockActive;
      const prevHandlerCm = host.rpcHandler;
      const cmUnloadRpc = [];
      let refuseUnload = true;
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        cmUnloadRpc.push({ method, params });
        if (method === "state.snapshot") {
          return {
            local_core_id: "local-1",
            machines: {
              "local-1": {
                head_seq: 1,
                projects: {},
                sessions: { tb1: mkSessionView({ id: "tb1", spaceId: "sp1", residency: "live", shelf: "active" }) },
                settings: {},
              },
            },
            peers: [],
          };
        }
        if (method === "session.unload") {
          if (refuseUnload) return { unloaded: false };
          return {
            unloaded: true,
            session: mkSessionView({ id: "tb1", spaceId: "sp1", residency: "unloaded", shelf: "active" }),
          };
        }
        return { ok: true };
      };
      core.startDaemonSync();
      await flushAsync();
      await flushAsync();
      core.mutateState((d) => {
        if (d.sessions.tb1) {
          d.sessions.tb1 = {
            ...d.sessions.tb1,
            children: {
              ...d.sessions.tb1.children,
              items: [{ address: "idle-child", status: "idle", termState: "running" }],
            },
          };
        }
      });
      assert.equal(await core.unloadThread("tb1"), false, "a live idle child can block explicit unload");
      const unloadWarning = host.notifications.at(-1);
      assert.equal(unloadWarning?.level, "warning");
      assert.equal(unloadWarning?.title, core.t("notify.cannotUnloadTitle"));
      assert.equal(unloadWarning?.body, core.t("notify.cannotUnloadChildrenBody"));
      refuseUnload = false;
      const {
        view: cmMemView,
        cx: cmMemCx,
        props: cmMemProps,
      } = mountView("keep-context-menu", {
        overlay: "ov-cm-mem-async",
        tabId: "tb1",
        spaceId: "sp1",
        triggerId: "hdr-more",
      });
      const cmMemTree = cmMemView.render(cmMemCx);
      const cmMemId = collectIds(cmMemTree).find((id) => id.startsWith("cm-mem-"));
      assert.ok(cmMemId, "Context menu includes cm-mem-* action");
      clickElement(cmMemTree, cmMemId);
      assert.ok(host.closedOverlays.includes(cmMemProps.overlay), "cm-mem-* never waits for unloadThread to close");
      await flushAsync();
      await flushAsync();
      assert.ok(
        cmUnloadRpc.some((c) => c.method === "session.unload" && c.params?.tab_id === "tb1"),
        "cm-mem-* dispatches session.unload RPC"
      );
      cmMemView.close?.();
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = prevWsCm;
      host.rpcHandler = prevHandlerCm;
      seedWorkspace();

      pressKey(cmFlatTree, null, "escape");

      const { view: snzView, cx: snzCx } = mountView("keep-snooze", { tabId: "tb1", triggerId: "hdr-snooze" });
      const snzTree = snzView.render(snzCx);
      clickElement(snzTree, "snz-opt-0");
      snzView.input.set_value("invalid!");
      snzView.input.emit("change", {}, snzCx);
      snzView.input.emit("submit", {}, snzCx);
      assert.equal(snzView.invalid, true);
      snzView.input.set_value("30m");
      snzView.input.emit("change", {}, snzCx);
      clickElement(snzView.render(snzCx), "snz-custom-go");
      clickElement(snzView.render(snzCx), "snz-edit-options");

      const { view: pfView, cx: pfCx } = mountView("keep-project-filter", { triggerId: "sb-filter-proj" });
      const pfTree = pfView.render(pfCx);
      const pfListProps = nodeProps(findById(pfTree, "pf-list").node) || {};
      assert.equal(pfListProps.h, undefined, "Small project filter list lets natural content size apply");
      const manyProjects = Array.from({ length: 15 }, (_, idx) => ({
        key: `local::/tmp/p-${idx}`,
        name: `proj-${idx}`,
        folder: `/tmp/p-${idx}`,
        machine: null,
      }));
      const { view: pfBigView, cx: pfBigCx } = mountView("keep-project-filter", {
        triggerId: "sb-filter-proj",
        projects: manyProjects,
      });
      const pfBigProps = nodeProps(findById(pfBigView.render(pfBigCx), "pf-list").node) || {};
      assert.equal(pfBigProps.h, 340, "Large project filter list (>340px) caps height at 340");
      assert.ok("overflow_y_scroll" in pfBigProps, "Large project filter list (>340px) scrolls");
      const initial = core.getState().ui.projectFilter;
      pressKey(pfTree, null, "down");
      const moved = pfView.render(pfCx);
      const selectedBg = nodeProps(findById(pfTree, "pf-all").node).bg;
      assert.notEqual(nodeProps(findById(moved, "pf-all").node).bg, selectedBg);
      assert.equal(core.getState().ui.projectFilter, initial, "Arrow keys only move the cursor");
      pressKey(moved, null, "up");
      assert.equal(nodeProps(findById(pfView.render(pfCx), "pf-all").node).bg, selectedBg);
      clickElement(pfTree, "pf-all");
      const pfAlphaKey = core.getAllProjects().find((p) => p.name === "alpha")?.key || "local::/tmp/alpha";
      clickElement(pfTree, `pf-${pfAlphaKey}`);
      core.setUi({ projectFilter: null });
    }
  });
  test("3-(10): core dialogs (new-thread, new-project, prs, confirm, settings) & dormant", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      mkSessionView,
      mountView,
      core,
      walkTree,
      collectIds,
      findById,
      collectTooltips,
      collectText,
      clickElement,
      pressKey,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (10) keep-new-thread, keep-new-project, FolderBrowserController (pagination + filter + Esc), keep-prs, keep-confirm, keep-settings, keep-dormant ---
    {
      const tmpBrowse = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-browser-"));
      for (let i = 0; i < 120; i++) fs.mkdirSync(path.join(tmpBrowse, `dir-${String(i).padStart(3, "0")}`));
      host.home = tmpBrowse;
      try {
        // Centered Command Launcher Dialog (Proposal A: zero promptInput/titleInput bloat)
        const prevNtGitCache = { ...(core.getState().gitCache || {}) };
        core.mutateState((d) => {
          d.gitCache = {
            ...(d.gitCache || {}),
            [core.locKey(null, "/tmp/alpha")]: {
              checkedAt: Date.now(),
              isGit: true,
              commonDir: "/tmp/alpha/.git",
              branch: "main",
              root: "/tmp/alpha",
            },
          };
        });
        const { view: ntView, cx: ntCx, props: ntProps } = mountView("keep-new-thread", {});
        await flushAsync();
        assert.equal(ntView.promptInput, undefined, "Proposal A removes promptInput completely");
        assert.equal(ntView.titleInput, undefined, "Proposal A removes titleInput completely");
        let ntTree = ntView.render(ntCx);
        const alphaRowId = `nt-pr-${core.getAllProjects().find((p) => !p.isScratch).key}`;
        assert.ok(collectIds(ntTree).includes(alphaRowId));
        assert.ok(collectIds(ntTree).includes("nt-no-project"));
        assert.ok(collectIds(ntTree).includes("nt-start") && collectIds(ntTree).includes("nt-close"));
        assert.deepEqual(
          collectIds(ntTree).filter((id) => /^nt-(ag-|chip-|agent-toggle)/.test(id)),
          ["nt-chip-claude", "nt-chip-codex", "nt-chip-omo", "nt-chip-shell"],
          "With room for every choice Shell is a chip and there is no menu"
        );
        clickElement(ntTree, "nt-chip-shell");
        assert.equal(ntView.agent, "shell");
        clickElement(ntView.render(ntCx), "nt-chip-omo");
        assert.equal(ntView.agent, "omo");

        // Tab cycles installed agents + shell forward and back
        pressKey(ntView.render(ntCx), null, "tab");
        assert.equal(ntView.agent, "shell");
        pressKey(ntView.render(ntCx), null, "tab", { shift: true });
        assert.equal(ntView.agent, "omo");

        // The five default agents and Shell fit the dialog; a menu never opens for Shell alone
        const fiveDefs = ["claude", "codex", "agy", "omp", "omo"].map((id) => core.agentMeta(id));
        const barW = nodeProps(findById(ntView.render(ntCx), "keep-new-thread-card").node).w - 2;
        assert.equal(core.splitLaunchAgents(fiveDefs, "claude", barW).complete, true, "Shell fits beside five agents");
        for (let w = 200; w <= barW; w += 4) {
          const { chips, menu, complete } = core.splitLaunchAgents(fiveDefs, "claude", w);
          assert.ok(complete || menu.length > 0, `At ${w}px the menu holds an agent beside Shell`);
          assert.ok(chips.length !== 1, `At ${w}px one chip gives way to the dropdown`);
        }

        // Beyond five agents the menu lists the others directly
        const prevKaNt = host.knownAgents;
        const prevPinsNt = core.getSettings().pinnedAgentsByMachine;
        const prevSeenNt = core.getSettings().seenInstalledAgentsByMachine;
        try {
          host.knownAgents = [
            { name: "claude", installed: true },
            { name: "codex", installed: true },
            { name: "agy", installed: true },
            { name: "omp", installed: true },
            { name: "omo", installed: true },
            { name: "goose", installed: true, run: ["goose", "session"] },
            { name: "aider", installed: true, run: ["aider"] },
          ];
          const { view: nt6View, cx: nt6Cx } = mountView("keep-new-thread", {});
          await flushAsync();
          try {
            const targetBefore = nt6View.selectedProjKey;
            const originalAgent = nt6View.agent;
            const closedBefore = host.closedOverlays.length;
            clickElement(nt6View.render(nt6Cx), "nt-agent-toggle");
            pressKey(nt6View.render(nt6Cx), null, "down");
            assert.equal(nt6View.selectedProjKey, targetBefore, "The project behind the menu stays put");
            pressKey(nt6View.render(nt6Cx), null, "escape");
            assert.equal(nt6View.agent, originalAgent, "Escape cancels the uncommitted choice");
            assert.equal(nt6View.showAgents, false);
            clickElement(nt6View.render(nt6Cx), "nt-agent-toggle");
            pressKey(nt6View.render(nt6Cx), null, "end");
            assert.equal(pressKey(nt6View.render(nt6Cx), null, "enter")._stopped, true);
            await flushAsync();
            assert.equal(nt6View.agent, "shell", "End + Enter picks Shell, the last row");
            assert.equal(nt6View.showAgents, false);
            assert.equal(host.closedOverlays.length, closedBefore, "Enter picks a harness without launching");
            assert.ok(
              collectText(findById(nt6View.render(nt6Cx), "nt-agent-toggle").node)
                .join(" ")
                .includes("Shell"),
              "The menu button names a choice without a chip"
            );
            clickElement(nt6View.render(nt6Cx), "nt-agent-toggle");
            assert.ok(collectIds(nt6View.render(nt6Cx)).includes("nt-agent-popover"));
            clickElement(nt6View.render(nt6Cx), "nt-chip-claude");
            assert.equal(nt6View.agent, "claude");
            assert.equal(nt6View.showAgents, false, "A chip closes the menu");
            clickElement(nt6View.render(nt6Cx), "nt-agent-toggle");
            const nt6Tree = nt6View.render(nt6Cx);
            const nt6Ids = collectIds(nt6Tree);
            assert.ok(nt6Ids.includes("nt-chip-omo") && !nt6Ids.includes("nt-ag-omo"), "The fifth agent is a chip");
            assert.ok(nt6Ids.includes("nt-ag-goose") && nt6Ids.includes("nt-ag-aider"), "The menu lists the others");
            clickElement(nt6Tree, "nt-ag-goose");
            assert.equal(nt6View.agent, "goose");

            // Switching to an unprobed offline remote clears local custom agents & exposes no uninstalled entries pre-probe
            const savedCacheBeforeSwitch = host.shared.get("keep.machineAgentsCache");
            host.shared.set("keep.machineAgentsCache", {});
            try {
              nt6View.selectMachine("unprobed-box", nt6Cx);
              assert.equal(nt6View.agentsProbed, false, "Machine switch resets agentsProbed when uncached");
              assert.deepEqual(
                Array.from(nt6View.getLauncherAgentBuckets().allAvailable),
                ["shell"],
                "Pre-probe uncached machine never leaks previous machine agents or fake built-ins"
              );
            } finally {
              if (savedCacheBeforeSwitch === undefined) host.shared.delete("keep.machineAgentsCache");
              else host.shared.set("keep.machineAgentsCache", savedCacheBeforeSwitch);
            }
          } finally {
            nt6View.close?.();
          }
        } finally {
          host.knownAgents = prevKaNt;
          host.shared.delete("keep.machineAgentsCache");
          core.updateSettings({
            pinnedAgentsByMachine: prevPinsNt || {},
            seenInstalledAgentsByMachine: prevSeenNt || {},
          });
        }

        // Git mode Local <-> Worktree toggles branchInput cleanly; Scratch disables Worktree in place (Zero-Shift)
        ntView.isGit = true;
        ntTree = ntView.render(ntCx);
        assert.ok(collectIds(ntTree).includes("nt-mode-worktree"));
        clickElement(ntTree, "nt-mode-worktree");
        assert.equal(ntView.worktreeMode, "worktree");
        ntView.branchInput.set_value("feat/launcher");
        clickElement(ntView.render(ntCx), "nt-no-project");
        ntTree = ntView.render(ntCx);
        assert.equal(ntView.isScratch, true);
        assert.equal(ntView.isGit, false);
        assert.ok(
          collectIds(ntTree).includes("nt-mode-local") && collectIds(ntTree).includes("nt-mode-worktree"),
          "Zero-Shift: mode buttons remain mounted in Scratch mode"
        );
        assert.equal(
          nodeProps(findById(ntTree, "nt-mode-worktree")?.node)?.text_color,
          core.C().dim,
          "Scratch mode dims the disabled Worktree segment in place"
        );
        assert.equal(
          nodeHandler(findById(ntTree, "nt-mode-worktree")?.node, "click"),
          undefined,
          "Scratch mode disables nt-mode-worktree click"
        );
        clickElement(ntTree, alphaRowId);

        // Search filtering + no-match guard + clear + Escape clearing query before close
        ntView.searchInput.set_value("scratch");
        ntView.searchInput.emit("change", {}, ntCx);
        ntTree = ntView.render(ntCx);
        assert.equal(ntView.isScratch, true, "Filtering to Scratch selects it automatically");
        assert.ok(collectIds(ntTree).includes("nt-search-bar-clear"));
        clickElement(ntTree, "nt-search-bar-clear");
        assert.equal(ntView.query, "", "nt-search-bar-clear resets query");

        const ovBeforeEmptySubmit = host.closedOverlays.length;
        ntView.searchInput.set_value("no-such-project-xyz");
        ntView.searchInput.emit("change", {}, ntCx);
        ntTree = ntView.render(ntCx);
        assert.ok(
          collectIds(ntTree).includes("nt-mode-worktree"),
          "Zero-Shift: empty search keeps mode controls mounted"
        );
        assert.equal(
          nodeProps(findById(ntTree, "nt-mode-worktree")?.node)?.text_color,
          core.C().dim,
          "Empty search dims the disabled Worktree segment in place"
        );
        assert.equal(
          nodeHandler(findById(ntTree, "nt-mode-worktree")?.node, "click"),
          undefined,
          "Empty search disables worktree click"
        );
        await ntView.submit(ntCx);
        assert.equal(
          host.closedOverlays.length,
          ovBeforeEmptySubmit,
          "submit() is a no-op when search matches 0 targets"
        );

        pressKey(ntView.render(ntCx), null, "escape");
        assert.equal(ntView.query, "", "First Escape clears active search query instead of closing dialog");
        assert.equal(ntView.searchInput.value(), "");

        // Arrow down / up navigation moves target highlight step-by-step
        const targets = ntView.getTargetItems();
        assert.ok(targets.length >= 2);
        clickElement(ntView.render(ntCx), alphaRowId);
        const startIdx = targets.findIndex((x) => x.key === ntView.selectedProjKey);
        pressKey(ntView.render(ntCx), null, "down");
        assert.equal(
          ntView.selectedProjKey,
          targets[(startIdx + 1) % targets.length].key,
          "Arrow Down moves to next target"
        );
        pressKey(ntView.render(ntCx), null, "up");
        assert.equal(ntView.selectedProjKey, targets[startIdx].key, "Arrow Up moves back to previous target");

        // Re-clicking / double-clicking already-selected project preserves worktreeMode
        ntView.isGit = true;
        clickElement(ntView.render(ntCx), "nt-mode-worktree");
        assert.equal(ntView.worktreeMode, "worktree");
        clickElement(ntView.render(ntCx), alphaRowId);
        assert.equal(ntView.worktreeMode, "worktree", "Clicking already-selected project keeps worktreeMode");

        // Worktree-backed project with commonDir (main repo uncached) immediately enables Git toggle on frame 1
        const prevSpaces = host.spaces;
        const prevGitCache = { ...(core.getState().gitCache || {}) };
        host.spaces = [
          ...prevSpaces,
          {
            id: "sp-wt-only",
            name: "wt1",
            folder: "/Users/test/.keep-worktrees/repo-wt-only/wt1",
            machine: null,
            active: false,
            tabs: [],
          },
        ];
        core.mutateState((d) => {
          d.gitCache = {
            ...prevGitCache,
            [core.locKey(null, "/Users/test/.keep-worktrees/repo-wt-only/wt1")]: {
              isGit: true,
              isWorktree: true,
              commonDir: "/tmp/repo-wt-only/.git",
              root: "/Users/test/.keep-worktrees/repo-wt-only/wt1",
              branch: "wt1",
            },
          };
        });
        const {
          view: ntWtView,
          cx: ntWtCx,
          props: ntWtProps,
        } = mountView("keep-new-thread", { projectKey: "repo:local:/tmp/repo-wt-only/.git" });
        assert.equal(ntWtView.isGit, true, "commonDir marks worktree-backed project as isGit immediately on init");
        assert.ok(
          collectIds(ntWtView.render(ntWtCx)).includes("nt-mode-worktree"),
          "nt-mode-worktree renders on frame 1 from commonDir"
        );
        await flushAsync();
        clickElement(ntWtView.render(ntWtCx), "nt-close");
        host.spaces = prevSpaces;
        core.mutateState((d) => {
          d.gitCache = prevGitCache;
        });

        // Add project row & Close button
        clickElement(ntView.render(ntCx), "nt-add-proj-link");
        assert.equal(host.overlays.at(-1).spec.mod, "keep-new-project");
        assert.equal(host.overlays.at(-1).spec.modal, undefined, "nt-add-proj-link opens non-modal dialog");
        clickElement(ntView.render(ntCx), "nt-close");
        assert.ok(host.closedOverlays.includes(ntProps.overlay));

        // Double-submit guard & awaits createNewThread before closeOverlay + lastAgent persistence
        const { view: nt2, cx: nt2Cx } = mountView("keep-new-thread", { isScratch: true, agent: "omo" });
        await flushAsync();
        const runsBeforeNt2 = host.runs.length;
        const p1 = nt2.submit(nt2Cx);
        const p2 = nt2.submit(nt2Cx);
        await Promise.all([p1, p2]);
        await flushAsync();
        const nt2Creates = host.runs.slice(runsBeforeNt2).filter((r) => r.cmd === "space.new" || r.cmd === "tab.new");
        assert.equal(nt2Creates.length, 1, "KeepNewThread.submit guards against double-submit");
        assert.equal(core.getState().ui?.lastAgent, "omo", "Successful launch persists lastAgent");
        core.mutateState((d) => {
          d.gitCache = prevNtGitCache;
        });

        // KeepNewProject A2: FolderBrowserController pagination, filter, Escape, & immediate selection registration
        core.stopDaemonSync({ disconnect: true });
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        core.clearToast();
        await flushAsync();
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.dirs") {
            const raw = params.path || "~";
            const dir = raw === "~" ? host.home : raw;
            if (!fs.existsSync(dir)) {
              return {
                cwd: dir,
                isGit: false,
                dirs: [],
                total: 0,
                hasMore: false,
                truncated: false,
                partial: false,
                error: "Not found",
              };
            }
            const q = String(params.query || "").toLowerCase();
            const showHid = Boolean(params.show_hidden);
            const realDir = fs.realpathSync(dir);
            const all = fs
              .readdirSync(dir, { withFileTypes: true })
              .filter((e) => e.isDirectory() && (showHid || !e.name.startsWith(".")))
              .filter((e) => !q || e.name.toLowerCase().includes(q))
              .map((e) => ({
                name: e.name,
                path: path.join(realDir, e.name),
                isGit: fs.existsSync(path.join(dir, e.name, ".git")),
              }))
              .sort((a, b) => a.name.localeCompare(b.name));
            const off = params.offset || 0;
            const lim = params.limit || 100;
            const slice = all.slice(off, off + lim);
            return {
              cwd: realDir,
              isGit: fs.existsSync(path.join(dir, ".git")),
              dirs: slice,
              total: all.length,
              hasMore: off + slice.length < all.length,
              truncated: false,
              partial: false,
              error: null,
            };
          }
          if (method === "fs.repos") return { repos: [] };
          if (method === "env.probe_agents") return { agents: ["claude", "codex", "omo"], home: host.home };
          if (method === "fs.stat") {
            const p = params.path === "~" ? host.home : params.path;
            return {
              path: params.path,
              expanded: p,
              canonical: p,
              exists: fs.existsSync(p),
              isDir: true,
              home: host.home,
            };
          }
          return {};
        };
        const { view: npBrowseView, cx: npBrowseCx } = mountView("keep-new-project", { openBrowser: true });
        await flushAsync();
        const npTree = npBrowseView.render(npBrowseCx);
        assert.equal(npBrowseView.browser.hasMore, true, "FolderBrowserController paginates > 100 subdirs");
        const fbList = findById(npTree, "fb-dir-list").node;
        assert.ok(nodeHandler(fbList, "item_click"), "fb-dir-list virtual list wired");
        nodeHandler(fbList, "item_click")("__LOAD_MORE__", npBrowseCx);
        await flushAsync();
        assert.equal(npBrowseView.browser.dirs.length, 120);
        npBrowseView.browser.filterInput.set_value("dir-01");
        npBrowseView.browser.filterInput.emit("change", {}, npBrowseCx);
        await flushAsync();
        assert.equal(npBrowseView.browser.dirs.length, 10, "FolderBrowser filter narrows dirs");
        pressKey(npBrowseView.render(npBrowseCx), "fb-filter-wrap", "escape");
        await flushAsync();
        assert.equal(npBrowseView.browser.filterQuery, "", "Escape inside filter clears filter before closing browser");
        npBrowseView.browser.filterInput.set_value("dir-02");
        npBrowseView.browser.filterInput.emit("change", {}, npBrowseCx);
        nodeHandler(npBrowseView.render(npBrowseCx), "action_keep_popup_escape")({}, npBrowseCx);
        assert.equal(npBrowseView.browser.filterQuery, "");
        assert.equal(npBrowseView.browsing, true, "A native escape action clears the inner filter first");
        clickElement(npBrowseView.render(npBrowseCx), "fb-up");
        await flushAsync();
        clickElement(npBrowseView.render(npBrowseCx), "fb-home");
        await flushAsync();
        clickElement(npBrowseView.render(npBrowseCx), "fb-hidden");
        await flushAsync();
        clickElement(npBrowseView.render(npBrowseCx), "fb-refresh");
        await flushAsync();
        const ovClosedBeforePick = host.closedOverlays.length;
        clickElement(npBrowseView.render(npBrowseCx), "fb-select");
        await flushAsync();
        assert.equal(
          host.closedOverlays.length,
          ovClosedBeforePick + 1,
          "Remote FolderBrowser fb-select immediately registers and closes without bouncing to form"
        );

        // KeepNewProject A2 Command Launcher: fixed top host strip, search/path/Git URL clone, zero confirmation Finder pick
        const { view: npView, cx: npCx, props: npProps } = mountView("keep-new-project", {});
        await flushAsync();
        npView.cloneBase = "/Users/tester/workspace";
        npView.discoveredRepos = [];
        assert.ok(collectText(npView.render(npCx)).includes(core.t("newProject.noRepos")));
        npView.queryInput.set_value("zzznomatch");
        npView.queryInput.emit("change", {}, npCx);
        assert.ok(collectText(npView.render(npCx)).includes(core.t("newProject.noMatches")));
        pressKey(npView.render(npCx), null, "escape");
        assert.equal(npView.queryInput.value(), "");
        npView.discoveredRepos = [
          {
            name: "fresh-alpha",
            path: "/Users/tester/workspace/fresh-alpha",
            displayPath: "~/workspace/fresh-alpha",
            branch: "main",
            mtimeMs: 200,
          },
          {
            name: "fresh-beta",
            path: "/Users/tester/workspace/fresh-beta",
            displayPath: "~/workspace/fresh-beta",
            branch: "feat/x",
            mtimeMs: 100,
          },
        ];
        let a2Tree = npView.render(npCx);
        const a2Ids = collectIds(a2Tree);
        assert.ok(
          a2Ids.includes("np-m-local") && a2Ids.includes("np-m-gpu-box") && a2Ids.includes("np-m-add"),
          "A2 renders fixed top host bar"
        );
        assert.ok(
          a2Ids.includes("np-repo-0") &&
            a2Ids.includes("np-repo-1") &&
            a2Ids.includes("np-browse") &&
            a2Ids.includes("np-open-tab") &&
            a2Ids.includes("np-submit")
        );

        // Keyboard nav & search filtering
        pressKey(a2Tree, null, "down");
        assert.equal(npView.selectedIdx, 1, "Arrow Down moves selection in A2 list");
        pressKey(npView.render(npCx), null, "up");
        assert.equal(npView.selectedIdx, 0, "Arrow Up moves back");

        npView.queryInput.set_value("beta");
        npView.queryInput.emit("change", {}, npCx);
        a2Tree = npView.render(npCx);
        assert.equal(npView.getItems().length, 1);
        assert.ok(collectIds(a2Tree).includes("np-query-bar-clear"));
        clickElement(a2Tree, "np-query-bar-clear");
        assert.equal(npView.query, "");

        // Open-after-add defaults to true and remembers local toggle
        assert.equal(npView.openTabNow, true, "Open-after-add defaults to checked (Project Home)");
        clickElement(npView.render(npCx), "np-open-tab");
        assert.equal(npView.openTabNow, false, "Clicking np-open-tab unchecks Open-after-add");
        assert.equal(core.getSettings().addProjectOpenHome, false);
        clickElement(npView.render(npCx), "np-open-tab");
        assert.equal(npView.openTabNow, true, "Clicking np-open-tab re-checks Open-after-add");
        assert.equal(core.getSettings().addProjectOpenHome, true);

        // Local Finder pick registers immediately and navigates to Project Home when openTabNow=true
        const prevPick = host.pickFolderResult;
        host.pickFolderResult = "/Users/tester/picked-immediate";
        const runsPrePick = host.runs.length;
        await npView.browse(npCx);
        const pickedProjKey = core.projectStorageKey(null, "/Users/tester/picked-immediate");
        assert.ok(
          core.getState().projects[pickedProjKey],
          "Local Finder selection registers project immediately without confirm dialog"
        );
        assert.equal(core.isProjectHomeOpen(), true, "Open-after-add navigates to Project Home on Finder pick");
        assert.ok(
          host.runs
            .slice(runsPrePick)
            .some(
              (r) => r.cmd === "layout.select" && r.args?.stack === "work-content" && r.args?.child === "project-home"
            ),
          "Open-after-add selects project-home inside work-content"
        );
        core.closeProjectHome();
        host.pickFolderResult = prevPick;

        // Git URL clone + double-submit guard
        const { view: npCloneView, cx: npCloneCx, props: npCloneProps } = mountView("keep-new-project", {});
        await flushAsync();
        npCloneView.cloneBase = "/Users/tester/workspace";
        npCloneView.queryInput.set_value("https://github.com/org/demo-clone.git");
        npCloneView.queryInput.emit("change", {}, npCloneCx);
        const cloneTree = npCloneView.render(npCloneCx);
        assert.ok(collectIds(cloneTree).includes("np-item-clone"), "Git URL morphs list to clone action row");
        const cloneCmds = [];
        core.stopDaemonSync({ disconnect: true });
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        core.clearToast();
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.stat") {
            if (String(params.path).includes("missing")) {
              return {
                path: params.path,
                expanded: params.path,
                canonical: params.path,
                exists: false,
                isDir: false,
                home: "/Users/tester",
              };
            }
            return {
              path: params.path,
              expanded: params.path,
              canonical: params.path,
              exists: false,
              isDir: false,
              home: "/Users/tester",
            };
          }
          if (method === "fs.clone") {
            cloneCmds.push(params);
            return { ok: true, folder: params.dest_folder };
          }
          if (method === "fs.dirs") {
            return {
              cwd: params.path || "/Users/tester",
              isGit: false,
              dirs: [],
              total: 0,
              hasMore: false,
              truncated: false,
              partial: false,
              error: null,
            };
          }
          return {};
        };
        try {
          await Promise.all([npCloneView.submit(npCloneCx), npCloneView.submit(npCloneCx)]);
          assert.equal(
            cloneCmds.length,
            1,
            "KeepNewProject.submit clones once under double-submit guard via fs.clone RPC"
          );
          const clonedKey = core.projectStorageKey(null, "/Users/tester/workspace/demo-clone");
          assert.ok(core.getState().projects[clonedKey], "Successful git clone registers cloned project");
          assert.ok(host.closedOverlays.includes(npCloneProps.overlay), "Successful clone closes overlay");
          assert.equal(core.isProjectHomeOpen(), true, "Successful git clone navigates to Project Home");
          core.closeProjectHome();

          // Invalid direct path keeps overlay open & renders inline error
          const { view: npErrView, cx: npErrCx } = mountView("keep-new-project", {});
          await flushAsync();
          npErrView.queryInput.set_value("/nonexistent/ssd/missing");
          npErrView.queryInput.emit("change", {}, npErrCx);
          const ovBeforeErr = host.closedOverlays.length;
          await npErrView.submit(npErrCx);
          assert.equal(host.closedOverlays.length, ovBeforeErr, "Missing path keeps dialog open");
          assert.ok(Boolean(npErrView.error), "Missing path shows inline error");
          clickElement(npErrView.render(npErrCx), "np-close");
          clickElement(npView.render(npCx), "np-close");
          assert.ok(host.closedOverlays.includes(npProps.overlay));

          // Remote machine repo discovery error/warnings surface in inline banner, and remote browser
          // automatically falls back to '~' when inherited projectsBaseDir does not exist on remote host
          {
            const prevProjectsBase = core.getSettings().projectsBaseDir;
            core.updateSettings({ projectsBaseDir: "~/missing-workspace" });
            host.rpcHandler = async (method, params) => {
              if (method === "fs.stat") {
                return {
                  path: "~",
                  expanded: "/home/remote",
                  canonical: "/home/remote",
                  exists: true,
                  isDir: true,
                  home: "/home/remote",
                };
              }
              if (method === "fs.repos") {
                return { repos: [], warnings: ["macOS blocked access to /data (Interrupted system call)"] };
              }
              if (method === "fs.dirs") {
                if (params.path === "~/missing-workspace") {
                  return {
                    cwd: "/home/remote/missing-workspace",
                    isGit: false,
                    dirs: [],
                    total: 0,
                    hasMore: false,
                    truncated: false,
                    partial: false,
                    error: "Not a directory: /home/remote/missing-workspace",
                  };
                }
                return {
                  cwd: "/home/remote",
                  isGit: false,
                  dirs: [{ name: "remote-proj", path: "/home/remote/remote-proj", isGit: true }],
                  total: 1,
                  hasMore: false,
                  truncated: false,
                  partial: false,
                  error: null,
                };
              }
              return {};
            };
            const { view: npRemView, cx: npRemCx } = mountView("keep-new-project", { machine: "gpu-box" });
            await flushAsync();
            await flushAsync();
            await flushAsync();
            assert.ok(
              String(npRemView.error).includes("macOS blocked access"),
              "KeepNewProject shows fs.repos warning when no repos found"
            );
            const remErrTexts = collectText(npRemView.render(npRemCx));
            assert.ok(
              remErrTexts.some((txt) => txt.includes("macOS blocked access")),
              "Inline error banner renders discovery error text"
            );

            clickElement(npRemView.render(npRemCx), "np-browse");
            await flushAsync();
            assert.equal(npRemView.browsing, true);
            assert.equal(
              npRemView.browser.error,
              null,
              "Remote FolderBrowser falls back to '~' when inherited ~/missing-workspace does not exist"
            );
            assert.equal(npRemView.browser.cwd, "/home/remote");
            assert.equal(npRemView.browser.dirs[0]?.name, "remote-proj");

            // Real permission error on '~' is NOT swallowed
            host.rpcHandler = async (method) => {
              if (method === "fs.dirs") {
                return {
                  cwd: "/home/remote",
                  isGit: false,
                  dirs: [],
                  total: 0,
                  hasMore: false,
                  truncated: false,
                  partial: false,
                  error: "macOS blocked access to /home/remote",
                };
              }
              return {};
            };
            await npRemView.browser.navigate("~", npRemCx, { resetFilter: false, fallbackToHome: true });
            assert.ok(
              String(npRemView.browser.error).includes("macOS blocked access"),
              "Remote FolderBrowser surfaces non-missing-dir errors"
            );
            clickElement(npRemView.render(npRemCx), "fb-close");
            clickElement(npRemView.render(npRemCx), "np-close");
            core.updateSettings({ projectsBaseDir: prevProjectsBase || "" });
          }
        } finally {
          core.closeProjectHome();
          core.stopDaemonSync({ disconnect: true });
          core.clearToast();
          host.wsMockActive = false;
          host.rpcHandler = async () => ({});
        }
      } finally {
        host.home = "/Users/tester";
        fs.rmSync(tmpBrowse, { recursive: true, force: true });
      }

      // keep-prs (via pr.list RPC)
      const prevPrGitCache = { ...(core.getState().gitCache || {}) };
      core.mutateState((d) => {
        const lk = core.locKey(null, "/tmp/alpha");
        d.gitCache = {
          ...(d.gitCache || {}),
          [lk]: {
            ...(d.gitCache?.[lk] || {}),
            isGit: true,
            root: "/tmp/alpha",
            commonDir: "/tmp/alpha/.git",
            branch: "feat/ui",
          },
        };
      });
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      core.clearToast();
      await flushAsync();
      host.wsMockActive = true;
      host.rpcHandler = async (method, _params) => {
        if (method === "pr.list") {
          return {
            prs: [
              {
                number: 7,
                title: "Fix",
                url: "https://example.com/7",
                state: "OPEN",
                headRefName: "feat/ui",
                updatedAt: new Date().toISOString(),
              },
            ],
          };
        }
        return {};
      };
      const { view: prView, cx: prCx } = mountView("keep-prs");
      await flushAsync();
      const prTree = prView.render(prCx);
      assert.ok(
        collectIds(prTree).includes("pr-stl-7"),
        "keep-prs matches unsettled live space git branch and renders pr-stl-7"
      );
      assert.ok(collectText(prTree).includes(`${core.t("prs.filterOpen")} 1`), "the filter counts its rows");
      const threadOpened = (press) => {
        const before = host.runs.length;
        press();
        return host.runs.slice(before).some((run) => run.cmd === "tab.select");
      };
      const pressPr = (key, mods) => pressKey(prView.render(prCx), null, key, mods);
      assert.equal(
        threadOpened(() => clickElement(prTree, "pr-row-7")),
        false,
        "a press on a row opens its pull request, in every group"
      );
      assert.ok(
        threadOpened(() => clickElement(prTree, "pr-thread-7")),
        "the thread line opens the thread"
      );
      pressPr("down");
      assert.equal(
        threadOpened(() => pressPr("enter")),
        false,
        "Enter opens the pull request"
      );
      assert.ok(
        threadOpened(() => pressPr("enter", { shift: true })),
        "Shift+Enter opens the thread"
      );
      assert.equal(
        collectTooltips(prTree).get("prs-close"),
        "Close",
        "zedDlgHead uses localized t('common.close') tooltip"
      );
      for (const id of ["prs-flt-OPEN", "prs-flt-MERGED", "prs-flt-CLOSED", "prs-flt-ALL", "pr-open-7", "prs-close"]) {
        clickElement(prTree, id);
      }

      clickElement(prTree, "prs-refresh");
      await flushAsync();
      prView.prErrors = [{ machine: null, message: "No such file or directory" }];
      const partial = prView.render(prCx);
      assert.ok(collectIds(partial).includes("pr-open-7"));
      assert.ok(collectText(partial).includes(core.t("prs.partial")));
      prView.prs = [];
      const failed = prView.render(prCx);
      assert.ok(collectText(failed).includes(core.t("prs.failed")));
      assert.ok(collectText(failed).includes(core.t("prs.filterOpen")), "a failed load claims no count");
      clickElement(failed, "prs-retry");
      await flushAsync();
      assert.ok(collectIds(prView.render(prCx)).includes("pr-open-7"));

      let resolvePrRpc;
      host.rpcHandler = (method, _params) =>
        method === "pr.list"
          ? new Promise((res) => {
              resolvePrRpc = res;
            })
          : Promise.resolve({});
      const { view: prClosedView } = mountView("keep-prs");
      prClosedView.close();
      assert.equal(prClosedView._closed, true, "keep-prs close() sets _closed=true");
      resolvePrRpc?.({
        prs: [
          {
            number: 99,
            title: "Late",
            url: "https://example.com/99",
            state: "OPEN",
            headRefName: "feat/ui",
            updatedAt: new Date().toISOString(),
          },
        ],
      });
      await flushAsync();
      assert.equal(prClosedView.prs.length, 0, "Closed keep-prs skips late pr.list RPC results");
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      core.clearToast();
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});
      core.mutateState((d) => {
        d.gitCache = prevPrGitCache;
      });

      // keep-confirm (the ONLY alert dialog)
      const { view: cfView, cx: cfCx } = mountView("keep-confirm", {
        title: "Delete?",
        destructive: true,
        action: { type: "unpin", tabId: "tb1" },
      });
      const cfTree = cfView.render(cfCx);
      clickElement(cfTree, "confirm-cancel");
      clickElement(cfTree, "confirm-ok");
      clickElement(cfTree, "confirm-close");

      // keep-confirm async delete awaits deleteThread before closing overlay
      const prevDelTabs = [...host.spaces[0].tabs];
      const prevDelPanes = [...host.panes];
      const prevDelTerms = [...host.terminals];
      try {
        host.spaces[0].tabs.push({
          id: "tb-del-qa",
          index: 6,
          name: "Delete QA",
          named: true,
          active: false,
          settled: false,
        });
        host.panes.push({
          pane: "p-del-qa",
          tab: "tb-del-qa",
          terminal: "term-del-qa",
          status: "idle",
          cwd: "/tmp/alpha",
          program: "claude",
        });
        host.terminals.push({ address: "term-del-qa", status: "idle", turn: 1 });
        core.mutateState((d) => {
          const now = Date.now();
          d.sessions["tb-del-qa"] = mkSessionView({
            now,
            id: "tb-del-qa",
            spaceId: "sp1",
            title: "Delete QA",
            ownActivity: "idle",
            lastActivityAt: now,
            createdAt: now,
            updatedAt: now,
          });
        });
        const {
          view: cfDelView,
          cx: cfDelCx,
          props: cfDelProps,
        } = mountView("keep-confirm", {
          overlay: "ov-cf-del-async",
          title: "Delete?",
          destructive: true,
          action: { type: "delete", tabId: "tb-del-qa" },
        });
        const cfDelTree = cfDelView.render(cfDelCx);
        clickElement(cfDelTree, "confirm-ok");
        assert.equal(
          host.closedOverlays.includes(cfDelProps.overlay),
          false,
          "keep-confirm awaits deleteThread before closing"
        );
        await flushAsync();
        assert.ok(
          host.closedOverlays.includes(cfDelProps.overlay),
          "keep-confirm closes overlay after deleteThread completes"
        );
        assert.ok(
          host.runs.some((r) => r.cmd === "tab.close" && r.args?.id === "tb-del-qa"),
          "keep-confirm ran tab.close for deleted thread"
        );
      } finally {
        host.spaces[0].tabs = prevDelTabs;
        host.panes = prevDelPanes;
        host.terminals = prevDelTerms;
        core.mutateState((d) => {
          delete d.sessions["tb-del-qa"];
        });
      }

      // keep-settings (all 7 tabs + controls + shortcut badge + daemon RPC agent probe & remote folder browser)
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      core.clearToast();
      await flushAsync();
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "env.probe_agents") {
          return { agents: ["claude", "codex", "omo"], home: params.machine ? "/home/remote" : "/Users/tester" };
        }
        if (method === "fs.dirs") {
          return {
            cwd: params.path && params.path !== "~" ? params.path : "/home/remote",
            isGit: false,
            dirs: [{ name: "wt-dir", isGit: false }],
            total: 1,
            hasMore: false,
            truncated: false,
            partial: false,
            error: null,
          };
        }
        return {};
      };
      const { view: setView, cx: setCx } = mountView("keep-settings");
      await flushAsync();
      for (const navId of ["display", "automation", "storage", "system"]) {
        clickElement(setView.render(setCx), `set-nav-${navId}`);
        await flushAsync();
      }
      // Storage Locations settings controls (SSD/custom project, worktree, scratch paths + reset)
      clickElement(setView.render(setCx), "set-nav-storage");
      const stIds = collectIds(setView.render(setCx));
      assert.ok(
        stIds.includes("set-loc-projects-pick") &&
          stIds.includes("set-loc-worktrees-pick") &&
          stIds.includes("set-loc-scratch-pick"),
        "Storage tab renders pick buttons for projects, worktrees, and scratch locations"
      );
      // Closing a tab removes the worktrees in this folder, so a new one is a question first.
      const confirmFolder = () => {
        const { action } = host.overlays.pop().spec.props;
        assert.equal(action.type, "scopeEdit");
        core.applyConfirmedEdit(action);
      };
      setView.worktreeDirInput.set_value("/Volumes/FastSSD/wt");
      setView.worktreeDirInput.emit("change", {}, setCx);
      await flushAsync();
      assert.equal(core.getSettings().worktreeBaseDir, "");
      confirmFolder();
      assert.equal(core.getSettings().worktreeBaseDir, "/Volumes/FastSSD/wt");
      setView.render(setCx);
      await flushAsync();
      assert.equal(setView.worktreeDirInput.value(), "/Volumes/FastSSD/wt");
      const modifiedLocTree = setView.render(setCx);
      assert.ok(
        collectIds(modifiedLocTree).includes("set-loc-worktrees-reset"),
        "Modified worktree location shows Reset button"
      );
      clickElement(modifiedLocTree, "set-loc-worktrees-reset");
      assert.equal(core.getSettings().worktreeBaseDir, "", "Resetting worktree location clears back to default");
      assert.equal(setView.worktreeDirInput.value(), "");

      clickElement(setView.render(setCx), "set-nav-system");
      await flushAsync();
      const agTabTree = setView.render(setCx);
      const agTexts = collectText(agTabTree);
      assert.ok(
        agTexts.some((t) => t.toLowerCase().includes("omo")),
        "System Agents card lists OmO"
      );
      assert.ok(
        !agTexts.some((t) => t.includes("~/.gemini") || t.includes("--plugin-dir") || t.includes("Strategy A")),
        "System Agents card hides internal hook paths and jargon"
      );
      assert.equal(setView.agentsLoaded, true, "keep-settings marks agentsLoaded after async env.probe_agents RPC");

      // 4-tab Bento topbar + Proposal B machine scope bar & override/reset
      const setIds = collectIds(setView.render(setCx));
      for (const expectedId of [
        "claude",
        "codex",
        "pi",
        "opencode",
        "cursor",
        "copilot",
        "amp",
        "gemini",
        "grok",
        "agy",
        "omp",
        "omo",
        "crush",
        "dsh-tui",
        "goose",
        "hermes",
        "kimi",
        "kiro",
        "pig",
        "qoder",
      ]) {
        assert.ok(setIds.includes(`set-ag-tile-${expectedId}`), `System CLI Agents renders tile for ${expectedId}`);
      }
      assert.ok(
        !setIds.includes("set-ag-grid-scroll"),
        "System CLI Agents renders the built-in agents without a nested scroll region"
      );
      // Click toggles pin on installed agent, keeps 0-leak grid scroll on 25 agents (> 4 rows)
      clickElement(agTabTree, "set-ag-tile-claude");
      assert.equal(
        collectText(setView.render(setCx)).includes(core.t("agents.pinnedCount", { count: 2, max: 5 })),
        true,
        "Unpinning one installed agent drops count from 3 to 2"
      );
      clickElement(setView.render(setCx), "set-ag-tile-claude");
      assert.equal(
        collectText(setView.render(setCx)).includes(core.t("agents.pinnedCount", { count: 3, max: 5 })),
        true,
        "Re-pinning installed agent restores count to 3"
      );

      const prevKaSet = host.knownAgents;
      const prevPinsSet = core.getSettings().pinnedAgentsByMachine;
      const prevSeenSet = core.getSettings().seenInstalledAgentsByMachine;
      try {
        host.knownAgents = [
          { name: "claude", installed: true },
          { name: "codex", installed: true },
          { name: "agy", installed: true },
          { name: "omp", installed: true },
          { name: "omo", installed: true },
          ...Array.from({ length: 20 }, (_, i) => ({
            name: `custom-agent-${i + 1}`,
            installed: true,
            run: [`custom-agent-${i + 1}`],
          })),
        ];
        core.updateSettings({ pinnedAgentsByMachine: {}, seenInstalledAgentsByMachine: {} });
        const { view: sv25, cx: sv25Cx } = mountView("keep-settings", { tab: "system" });
        await flushAsync();
        try {
          const sv25Tree = sv25.render(sv25Cx);
          const sv25Ids = collectIds(sv25Tree);
          assert.ok(sv25Ids.includes("set-ag-tile-custom-agent-20"), "Settings grid includes custom knownAgents()");
          assert.ok(
            sv25Ids.includes("set-ag-grid-scroll"),
            "Settings grid wraps > 20 agents (5 rows > 4) in scrollable region"
          );
          assert.ok(
            collectText(sv25Tree).includes(core.t("agents.pinnedCount", { count: 5, max: 5 })),
            "Auto-pinning caps at 5 pinned agents even when 25 are installed"
          );
          clickElement(sv25Tree, "set-ag-tile-custom-agent-1");
          assert.equal(sv25._agentPinLimitHit, true, "Clicking a 6th installed agent triggers 5/5 pin cap indicator");
        } finally {
          sv25.close?.();
        }
      } finally {
        host.knownAgents = prevKaSet;
        core.updateSettings({
          pinnedAgentsByMachine: prevPinsSet || {},
          seenInstalledAgentsByMachine: prevSeenSet || {},
        });
      }
      assert.ok(
        setIds.includes("set-nav-display") &&
          setIds.includes("set-nav-automation") &&
          setIds.includes("set-nav-storage") &&
          setIds.includes("set-nav-system"),
        "Settings top bar renders all 4 Bento tabs"
      );
      host.machines = [{ name: "devbox", layout: "ready" }];
      clickElement(setView.render(setCx), "set-nav-storage");
      setView.selectTargetScope("devbox", setCx);
      assert.equal(setView.targetMachine, "devbox");
      const remoteStorageIds = collectIds(setView.render(setCx));
      assert.ok(
        remoteStorageIds.includes("set-loc-projects-pick") &&
          remoteStorageIds.includes("set-loc-worktrees-pick") &&
          remoteStorageIds.includes("set-loc-scratch-pick"),
        "Remote machine scope in Storage tab still renders folder browser pick buttons"
      );
      clickElement(setView.render(setCx), "set-loc-worktrees-pick");
      await flushAsync();
      assert.equal(
        setView.browsingLoc?.key,
        "worktreeBaseDir",
        "Clicking remote worktree pick opens remote FolderBrowserController"
      );
      const fbSettingsTree = setView.render(setCx);
      assert.ok(collectIds(fbSettingsTree).includes("fb-select"), "Remote settings folder browser renders fb-select");
      pressKey(fbSettingsTree, "keep-settings-card-wrap", "escape");
      assert.equal(setView.browsingLoc, null, "Escape closes FolderBrowserController back to Settings");
      clickElement(setView.render(setCx), "set-loc-worktrees-pick");
      await flushAsync();
      const pickedRemotePath = setView.browser.cwd;
      assert.ok(Boolean(pickedRemotePath), "Remote folder browser resolves cwd on devbox");
      clickElement(setView.render(setCx), "fb-select");
      assert.equal(setView.browsingLoc, null, "fb-select closes folder browser");
      confirmFolder();
      setView.render(setCx);
      await flushAsync();
      assert.equal(
        core.getMachineSettings("devbox").worktreeBaseDir,
        pickedRemotePath,
        "Remote fb-select saves chosen path to machine settings"
      );
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      core.clearToast();
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});

      // keep-banner: schema incompatibility, daemon_offline & peer not_installed banners + keep-settings/keep-sidebar alerts
      {
        const prevDaemonStatus = host.shared.get("keep.daemonStatus");
        const prevDaemonPeers = host.shared.get("keep.daemonPeers");
        const prevLocalHostLabel = host.shared.get("keep.localHostLabel");
        const prevMachines = host.machines;
        const prevFocusedBn = host.focused;
        host.shared.set("keep.localHostLabel", "test-air");
        const { view: dBnView, cx: dBnCx } = mountView("keep-banner");
        host.shared.set("keep.daemonStatus", {
          status: "incompatible",
          errorCode: "server_too_old",
          clientSchema: 1,
          serverSchemaRange: { min: 0, max: 0 },
        });
        const incompTree = dBnView.render(dBnCx);
        assert.ok(
          collectIds(incompTree).includes("banner-daemon-reconnect"),
          "keep-banner renders reconnect button on incompatible schema"
        );
        assert.ok(
          collectText(incompTree).join(" ").includes("This computer (test-air)"),
          "keep-banner names local host on incompatible schema"
        );

        host.shared.set("keep.daemonStatus", {
          status: "disconnected",
          errorCode: "daemon_offline",
          clientSchema: 1,
          serverSchemaRange: null,
        });
        const offlineTree = dBnView.render(dBnCx);
        assert.ok(
          collectIds(offlineTree).includes("banner-daemon-reconnect"),
          "keep-banner renders reconnect button when daemon is offline"
        );
        assert.ok(
          collectText(offlineTree).join(" ").includes("This computer (test-air)"),
          "keep-banner names local host when local daemon is offline"
        );

        // Settings (machines tab) must reflect local disconnected state cleanly (never hardcoded Online)
        host.machines = [{ name: null, status: "connected" }];
        const { view: setOffView, cx: setOffCx } = mountView("keep-settings", { tab: "machines" });
        const setOffText = collectText(setOffView.render(setOffCx)).join(" ");
        assert.ok(
          setOffText.includes("This computer (test-air)"),
          "keep-settings shows local hostname on local machine row"
        );
        assert.ok(
          setOffText.includes(core.t("settings.machineStateOffline")) &&
            !setOffText.includes(core.t("settings.online")),
          "keep-settings shows offline pill instead of hardcoded Online when daemon is disconnected"
        );
        setOffView.close?.();

        // Remote peer unreachable/reconnecting triggers banner only when focused on a tab of that machine, and flags settings + sidebar
        host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
        host.spaces.push({
          id: "sp-rem-mbp",
          index: 9,
          name: "rem-proj",
          folder: "/repo/rem",
          machine: "mbp",
          tabs: [{ id: "mbp/tb-rem1", index: 1, name: "Rem", named: true, active: false, settled: false }],
        });
        host.machines = [
          { name: null, status: "connected" },
          { name: "mbp", state: "connected", target: "ssh://mbp" },
        ];
        host.focused = { space: "sp-rem-mbp", tab: "mbp/tb-rem1", pane: "p-rem" };
        host.shared.set("keep.daemonPeers", [
          {
            core_id: "c-mbp",
            name: "mbp",
            target: "mbp",
            via: false,
            state: "unreachable",
            error_code: "ssh_failed",
            message: "timed out",
            protocol_mismatch: false,
          },
        ]);
        assert.equal(
          core.syncHostChrome().bannerNeeded,
          true,
          "syncHostChrome unhides banner when focused remote tab peer is unreachable"
        );
        const remDiscText = collectText(dBnView.render(dBnCx)).join(" ");
        assert.ok(
          remDiscText.includes("Remote machine mbp") && remDiscText.includes("ssh_failed"),
          "keep-banner names disconnected remote machine on active remote tab"
        );
        const { view: setRemView, cx: setRemCx } = mountView("keep-settings", { tab: "machines" });
        const setRemText = collectText(setRemView.render(setRemCx)).join(" ");
        assert.ok(
          setRemText.includes(core.t("settings.machineStateUnreachable")),
          "keep-settings shows unreachable pill when remote peer is unreachable"
        );
        assert.ok(setRemText.includes("timed out"), "keep-settings shows remote peer unreachable hint");
        setRemView.close?.();
        host.focused = prevFocusedBn;
        host.spaces = host.spaces.filter((sp) => sp.id !== "sp-rem-mbp");

        host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
        host.shared.set("keep.daemonPeers", [
          {
            core_id: "c-miss1",
            name: "vps1",
            target: "vps1",
            via: false,
            state: "not_installed",
            error_code: "not_installed",
            protocol_mismatch: false,
          },
        ]);
        const notInstSingleTree = dBnView.render(dBnCx);
        const notInstSingleIds = collectIds(notInstSingleTree);
        const notInstSingleText = collectText(notInstSingleTree).join(" ");
        assert.ok(
          notInstSingleIds.includes("banner-open-machines"),
          "keep-banner renders Machines button on not_installed peer"
        );
        assert.ok(
          notInstSingleIds.includes("banner-refresh-peers"),
          "keep-banner renders Refresh button on not_installed peer"
        );
        assert.ok(
          notInstSingleText.includes("vps1") && notInstSingleText.includes("herdr-keepd"),
          "keep-banner names not_installed peer"
        );
        const prevOvLen = host.overlays.length;
        clickElement(notInstSingleTree, "banner-open-machines");
        assert.equal(host.overlays.length, prevOvLen + 1);
        assert.equal(host.overlays.at(-1)?.spec?.mod, "keep-settings");
        assert.equal(host.overlays.at(-1)?.spec?.props?.tab, "machines");

        host.shared.set("keep.daemonPeers", [
          {
            core_id: "c-miss1",
            name: "vps1",
            target: "vps1",
            via: false,
            state: "not_installed",
            error_code: "not_installed",
            protocol_mismatch: false,
          },
          {
            core_id: "c-miss2",
            name: "vps2",
            target: "vps2",
            via: false,
            state: "not_installed",
            error_code: "not_installed",
            protocol_mismatch: false,
          },
        ]);
        const notInstMultiTree = dBnView.render(dBnCx);
        const notInstMultiText = collectText(notInstMultiTree).join(" ");
        assert.ok(notInstMultiText.includes("vps1"), "keep-banner shows first not_installed peer");
        clickElement(notInstMultiTree, "banner-dismiss-peer");
        const afterDismissText = collectText(dBnView.render(dBnCx)).join(" ");
        assert.ok(afterDismissText.includes("vps2"), "dismissing first not_installed peer surfaces next peer vps2");
        core.mutateUi((u) => {
          u.dismissedPeerAlerts = [];
        });

        // keep-settings (tab: machines): not_installed pill + hint + copy-install-prompt button
        host.machines = [
          { name: null, status: "connected" },
          { name: "vps1", state: "connected", target: "ssh://vps1" },
        ];
        const { view: setMissView, cx: setMissCx } = mountView("keep-settings", { tab: "machines" });
        const setMissTree = setMissView.render(setMissCx);
        const setMissText = collectText(setMissTree).join(" ");
        assert.ok(
          setMissText.includes(core.t("settings.machineStateNotInstalled")),
          "keep-settings renders not installed status pill"
        );
        assert.ok(
          setMissText.includes("Install herdr-keepd (--daemon-only) on vps1"),
          "keep-settings renders not_installed hint"
        );
        assert.ok(
          collectIds(setMissTree).includes("set-m-copy-keepd-vps1"),
          "keep-settings renders copy install prompt button"
        );
        clickElement(setMissTree, "set-m-copy-keepd-vps1");
        assert.ok(
          host.clipboard.at(-1)?.includes("--daemon-only") && host.clipboard.at(-1)?.includes("RECIPE.md"),
          "Copy install prompt puts RECIPE.md --daemon-only prompt onto clipboard"
        );
        const setMissCopiedText = collectText(setMissView.render(setMissCx)).join(" ");
        assert.ok(setMissCopiedText.includes("Copied"), "Copy install prompt button transitions to Copied state");

        // keep-sidebar footer: sb-footer-machines shows blocked notif dot when a remote peer is not_installed
        const { view: sbMissView, cx: sbMissCx } = mountView("keep-sidebar");
        const findById = (node, id) => {
          let found = null;
          walkTree(node, (n) => {
            if (!found && (nodeId(n) === id || nodeProps(n)?.id === id)) found = n;
          });
          return found;
        };
        const sbMissTree = sbMissView.render(sbMissCx);
        const badgeWithMiss = findById(sbMissTree, "sb-footer-machines");
        assert.ok(
          nodeChildren(badgeWithMiss)?.some((ch) => "rounded_full" in (nodeProps(ch) || {})),
          "keep-sidebar sb-footer-machines shows attention dot when remote peer is not_installed"
        );
        const sbMissTip = collectTooltips(sbMissTree).get("sb-footer-machines") || "";
        assert.ok(
          sbMissTip.includes("vps1") && sbMissTip.includes("vps2"),
          "sb-footer-machines tooltip names affected remote machines"
        );

        if (prevDaemonStatus === undefined) host.shared.delete("keep.daemonStatus");
        else host.shared.set("keep.daemonStatus", prevDaemonStatus);
        if (prevDaemonPeers === undefined) host.shared.delete("keep.daemonPeers");
        else host.shared.set("keep.daemonPeers", prevDaemonPeers);
        if (prevLocalHostLabel === undefined) host.shared.delete("keep.localHostLabel");
        else host.shared.set("keep.localHostLabel", prevLocalHostLabel);
        host.machines = prevMachines;
        host.focused = prevFocusedBn;

        const badgeClean = findById(sbMissView.render(sbMissCx), "sb-footer-machines");
        assert.ok(
          !nodeChildren(badgeClean)?.some((ch) => "rounded_full" in (nodeProps(ch) || {})),
          "keep-sidebar sb-footer-machines clears attention dot once peers/machines are healthy"
        );
      }
      assert.equal(setView.worktreeDirInput.value(), pickedRemotePath);
      setView.worktreeDirInput.set_value("/srv/devbox-wt");
      setView.worktreeDirInput.emit("change", {}, setCx);
      await flushAsync();
      confirmFolder();
      assert.equal(core.getMachineSettings("devbox").worktreeBaseDir, "/srv/devbox-wt");
      assert.equal(
        core.getSettings().worktreeBaseDir,
        "",
        "Per-machine worktree override leaves local default untouched"
      );
      clickElement(setView.render(setCx), "set-scope-reset");
      assert.equal(core.hasMachineOverride("devbox"), false, "set-scope-reset clears per-machine overrides");
      assert.equal(setView.worktreeDirInput.value(), "");
      setView.selectTargetScope("__local__", setCx);
      host.machines = [{ name: null, status: "connected" }];

      clickElement(setView.render(setCx), "set-nav-display");
      clickElement(setView.render(setCx), "set-fav");
      assert.equal(core.getSettings().showRepoFavicons, false, "set-fav toggles showRepoFavicons");
      clickElement(setView.render(setCx), "set-fav-reset");
      assert.equal(core.getSettings().showRepoFavicons, true, "set-fav-reset restores default true");
      clickElement(setView.render(setCx), "set-filelinks");
      assert.equal(core.getSettings().openFileLinksInPanel, false, "set-filelinks turns terminal file links off");
      clickElement(setView.render(setCx), "set-filelinks-reset");
      assert.equal(core.getSettings().openFileLinksInPanel, true, "set-filelinks-reset restores default true");

      clickElement(setView.render(setCx), "set-ux-attn");
      const modifiedGeneralTree = setView.render(setCx);
      assert.ok(
        collectIds(modifiedGeneralTree).includes("set-ux-attn-reset"),
        "Modified General setting shows Reset button even when uxHighlightNeedsYou=false"
      );

      // zedDialogFrame: scrim closes non-modal dialogs, does NOT close modal keep-confirm
      const preScrimClosed = host.closedOverlays.length;
      clickElement(setView.render(setCx), "keep-settings-card-scrim");
      assert.equal(host.closedOverlays.length, preScrimClosed + 1, "Scrim click closes non-modal zedDialogFrame");
      const cfPreScrim = host.closedOverlays.length;
      clickElement(cfTree, "keep-confirm-card-scrim");
      assert.equal(host.closedOverlays.length, cfPreScrim, "Modal keep-confirm scrim click does NOT dismiss dialog");

      // keep-project-filter renders pf-menu-* only on non-scratch rows
      const { view: pfOnlyView, cx: pfOnlyCx } = mountView("keep-project-filter", { projects: core.getAllProjects() });
      const pfIds = collectIds(pfOnlyView.render(pfOnlyCx));
      assert.ok(
        pfIds.some((id) => id.startsWith("pf-menu-")),
        "keep-project-filter renders single overflow menu button on projects"
      );
      assert.ok(
        !pfIds.includes(`pf-menu-${core.SCRATCH_PROJECT_KEY}`),
        "keep-project-filter omits overflow menu on No project"
      );

      // keep-context-menu mode:'project' (palette swatch, inline rename, open, copy) + cm-reset-title
      const alphaProj = core.getAllProjects().find((p) => p.name === "alpha");
      const { view: cmProjView, cx: cmProjCx } = mountView("keep-context-menu", {
        mode: "project",
        projectKey: alphaProj.persistedKey || alphaProj.key,
        projectName: alphaProj.name,
        folder: alphaProj.folder,
        machine: null,
        spaceId: alphaProj.spaceIds?.[0] || "sp1",
        color: alphaProj.color,
      });
      const cmProjTree = cmProjView.render(cmProjCx);
      assert.ok(collectIds(cmProjTree).includes("cm-proj-col-2"), "Project menu renders 8 OKLCH swatches");
      clickElement(cmProjTree, "cm-proj-col-2");
      assert.equal(
        core.getAllProjects().find((p) => p.folder === alphaProj.folder).color,
        core.PROJECT_QUICK_SWATCHES[2]
      );
      cmProjView.renameInput.set_value("Alpha Renamed");
      clickElement(cmProjTree, "cm-proj-rename-ok");
      assert.equal(core.getAllProjects().find((p) => p.folder === alphaProj.folder).name, "Alpha Renamed");

      // Thread context menu shows cm-reset-title only when titleSource === 'manual'
      core.mutateState((d) => {
        d.sessions.tb1 = mkSessionView({
          ...(d.sessions.tb1 || { id: "tb1" }),
          titleSource: "manual",
          title: "Locked",
        });
      });
      const { view: cmManualView, cx: cmManualCx } = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1" });
      assert.ok(
        collectIds(cmManualView.render(cmManualCx)).some((id) => id.startsWith("cm-reset-title")),
        "Context menu shows Restore auto title when manual"
      );

      // keep-dormant recovers remote cwd/branch/title from props().snapshot & space fallback even when st.sessions lacks prefixed key
      const { view: dmRemView, cx: dmRemCx } = mountView("keep-dormant", {
        tabId: "devbox/tb-remote-missing",
        snapshot: {
          cwd: "/srv/my-remote-repo",
          branch: "feat/remote-dormant",
          title: "Remote Dormant Task",
          machine: "devbox",
          agent: "claude",
        },
      });
      const dmRemText = collectText(dmRemView.render(dmRemCx)).join(" ");
      assert.ok(
        dmRemText.includes("/srv/my-remote-repo") && dmRemText.includes("Remote Dormant Task"),
        "keep-dormant displays embedded snapshot folder and title"
      );

      // keep-dormant preserves explicit manual title starting with "π"
      core.mutateState((d) => {
        d.sessions["tb-pi-manual"] = mkSessionView({
          id: "tb-pi-manual",
          spaceId: "sp1",
          title: "π calculations",
          titleSource: "manual",
        });
      });
      const { view: dmPiView, cx: dmPiCx } = mountView("keep-dormant", {
        tabId: "tb-pi-manual",
        snapshot: { cwd: "/tmp/alpha", title: "Thread 3" },
      });
      const dmPiText = collectText(dmPiView.render(dmPiCx)).join(" ");
      assert.ok(dmPiText.includes("π calculations"), "keep-dormant preserves manual title starting with pi");
      assert.ok(
        !dmPiText.includes("Thread 3"),
        "keep-dormant does not fall back to placeholder when manual title starts with pi"
      );

      // keep-header hides duplicate hdr-settle icon when uxGroupAttention promotes hdr-primary-act (Settle/Un-settle)
      core.wakeThread("tb1");
      core.unsettleThread("tb1");
      core.updateSettings({ uxGroupAttention: true });
      const { view: hdAttnView, cx: hdAttnCx } = mountView("keep-header");
      const hdAttnIds = collectIds(hdAttnView.render(hdAttnCx));
      assert.ok(
        hdAttnIds.includes("hdr-primary-act"),
        "Header renders promoted primary action when uxGroupAttention=true"
      );
      assert.ok(!hdAttnIds.includes("hdr-settle"), "Header omits duplicate hdr-settle when hdr-primary-act is shown");
      core.updateSettings({ uxGroupAttention: false });

      // keep-dormant
      core.settleThread("tb3", "manual");
      const { view: dmView, cx: dmCx } = mountView("keep-dormant", { tabId: "tb3" });
      const dmTree = dmView.render(dmCx);
      for (const id of ["dormant-copy-sid", "dormant-resume-primary", "dormant-resume-more"]) {
        clickElement(dmTree, id);
      }
    }
  });
  test("3-(10b): keep-new-thread one-click agents, searchable base picker & Enter safety", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, collectText, findById, clickElement, pressKey, flushAsync } = drv;
    drv.seedWorkspace();
    const prevGitCache = { ...(core.getState().gitCache || {}) };
    core.mutateState((d) => {
      d.gitCache = {
        ...(d.gitCache || {}),
        [core.locKey(null, "/tmp/alpha")]: {
          checkedAt: Date.now(),
          isGit: true,
          commonDir: "/tmp/alpha/.git",
          branch: "main",
          root: "/tmp/alpha",
        },
      };
    });
    try {
      const { view, cx } = mountView("keep-new-thread", { folder: "/tmp/alpha" });
      await flushAsync();
      const launched = () => host.closedOverlays.length;
      const before = launched();

      // Claude and Codex are one click away without opening any picker.
      let ids = collectIds(view.render(cx));
      assert.ok(ids.includes("nt-chip-claude") && ids.includes("nt-chip-codex"), "Footer shows Claude and Codex chips");
      clickElement(view.render(cx), "nt-chip-codex");
      assert.equal(view.agent, "codex", "Chip click selects the agent");
      assert.equal(view.showAgents, false, "Chip click does not open the picker");
      assert.equal(launched(), before, "Chip click never launches");

      // ⌘1 picks the first chip; the shortcut is not a launch either.
      pressKey(view.render(cx), null, "1", { cmd: true });
      const firstChip = view.launchAgents().chips[0].id;
      assert.equal(view.agent, firstChip, "⌘1 selects the first quick agent");
      assert.equal(launched(), before, "⌘1 never launches");

      // Ctrl+2 works on macOS too; other Ctrl/⌘ chords (IME, editing, ⌘⌃1, ⌘4) fall through untouched.
      const secondChip = view.launchAgents().chips[1].id;
      assert.ok(pressKey(view.render(cx), null, "2", { ctrl: true })._stopped, "Ctrl+2 is consumed");
      assert.equal(view.agent, secondChip, "Ctrl+2 selects the second quick agent");
      for (const [key, mods] of [
        ["a", { ctrl: true }],
        ["space", { ctrl: true }],
        ["1", { ctrl: true, cmd: true }],
        ["1", { ctrl: true, shift: true }],
        ["4", { cmd: true }],
      ]) {
        const kcx = pressKey(view.render(cx), null, key, mods);
        assert.ok(!kcx._stopped, `${JSON.stringify(mods)}+${key} is not swallowed by the launcher`);
        assert.equal(view.agent, secondChip, `${JSON.stringify(mods)}+${key} leaves the agent alone`);
      }

      // Worktree mode lives in the context band; base picker filters, navigates and picks without launching.
      view.isGit = true;
      clickElement(view.render(cx), "nt-mode-worktree");
      view.defaultBranch = "main";
      view.branches = [
        { name: "main", kind: "remote", ref: "refs/remotes/main" },
        { name: "feat/alpha", kind: "local", ref: "refs/heads/feat/alpha" },
        { name: "feat/beta", kind: "local", ref: "refs/heads/feat/beta" },
        { name: "fix/gamma", kind: "local", ref: "refs/heads/fix/gamma" },
      ];
      let tree = view.render(cx);
      assert.ok(collectIds(tree).includes("nt-base-toggle"), "Base toggle renders in worktree mode");
      clickElement(tree, "nt-base-toggle");
      tree = view.render(cx);
      assert.equal(view.showBasePicker, true);
      assert.ok(collectIds(tree).includes("nt-base-filter"), "Base picker opens with a filter field");
      assert.ok(collectIds(tree).includes("nt-br-main"), "Default branch is listed first");
      const branchesBefore = view.branches;
      view.branches = [...branchesBefore, { name: "wip", kind: "local", ref: "refs/heads/wip", isCurrent: true }];
      const baseRows = Array.from(view.getBaseOptions(), (o) => `${o.id}:${o.label}:${o.tag ?? ""}`);
      assert.ok(baseRows.includes("HEAD:wip:HEAD"), "The HEAD row names its branch");
      assert.ok(!baseRows.some((r) => r.startsWith("wip:")), "The current branch is listed once");
      view.branches = branchesBefore;

      view.baseInput.set_value("feat");
      view.baseInput.emit("change", {}, cx);
      tree = view.render(cx);
      assert.ok(collectIds(tree).includes("nt-br-feat/alpha") && collectIds(tree).includes("nt-br-feat/beta"));
      assert.ok(!collectIds(tree).includes("nt-br-fix/gamma"), "Filter hides non-matching branches");
      assert.ok(!collectIds(tree).includes("nt-br-HEAD"), "Filter hides HEAD when it does not match");

      pressKey(tree, null, "down");
      pressKey(view.render(cx), null, "enter");
      assert.equal(view.baseRef, "refs/heads/feat/beta", "↓ then Enter picks the highlighted base");
      assert.equal(view.showBasePicker, false, "Picking closes the base picker");
      assert.equal(launched(), before, "Enter inside the base picker never launches");

      // No matches: Enter keeps the picker open and launches nothing.
      clickElement(view.render(cx), "nt-base-toggle");
      view.baseInput.set_value("zzz-none");
      view.baseInput.emit("change", {}, cx);
      tree = view.render(cx);
      assert.ok(collectIds(tree).includes("nt-base-popover"));
      pressKey(tree, null, "enter");
      assert.equal(view.showBasePicker, true, "Enter with no matching base keeps the picker open");
      assert.equal(view.baseRef, "refs/heads/feat/beta", "Enter with no match keeps the previous base");
      assert.equal(launched(), before);

      // Escape closes only the picker; the dialog stays open.
      pressKey(view.render(cx), null, "escape");
      assert.equal(view.showBasePicker, false, "Escape closes the base picker");
      assert.equal(launched(), before, "Escape in the base picker does not close the dialog");
      assert.ok(findById(view.render(cx), "keep-new-thread-card").node, "Launcher card still mounted");

      // Orphaned picker: an async non-git result drops worktree while the picker is open.
      // Arrows must go back to the project list instead of an invisible picker.
      clickElement(view.render(cx), "nt-base-toggle");
      assert.equal(view.showBasePicker, true);
      view.isGit = false;
      const projBefore = view.selectedProjKey;
      pressKey(view.render(cx), null, "down");
      assert.equal(view.showBasePicker, false, "Orphaned base picker is dismissed");
      assert.notEqual(view.selectedProjKey, projBefore, "↓ moves the project selection again");
      assert.ok(!collectIds(view.render(cx)).includes("nt-base-popover"));
      clickElement(view.render(cx), "nt-pr-" + projBefore);
      view.isGit = true;

      // The caret is in a text field here, and the mode has a key of its own.
      const modeBefore = view.worktreeMode;
      assert.ok(pressKey(view.render(cx), null, "w", { alt: true })._stopped, "Alt+W is consumed");
      assert.notEqual(view.worktreeMode, modeBefore, "Alt+W switches Local and Worktree");
      pressKey(view.render(cx), null, "w", { alt: true });
      assert.equal(view.worktreeMode, modeBefore, "Alt+W switches back");

      // Back to local hides base controls; the mode control never unmounts.
      clickElement(view.render(cx), "nt-mode-local");
      ids = collectIds(view.render(cx));
      assert.ok(!ids.includes("nt-base-toggle") && ids.includes("nt-mode-worktree"));
      view.close();
    } finally {
      core.mutateState((d) => {
        d.gitCache = prevGitCache;
      });
    }
  });
  test("keep-new-thread previews the threads of the selected project and opens them", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, collectText, findById, clickElement, pressKey, flushAsync } = drv;
    drv.seedWorkspace();
    const now = Date.now();
    core.mutateState((d) => {
      d.sessions = {
        tb1: drv.mkSessionView({ id: "tb1", title: "Read one", lastActivityAt: now - 5000 }),
        tb2: drv.mkSessionView({ id: "tb2", title: "Busy one", ownActivity: "working", workingSince: now - 1000 }),
        tb3: drv.mkSessionView({ id: "tb3", title: "Settled one", settled: true, settledAt: now }),
        tb4: drv.mkSessionView({ id: "tb4", title: "Asking one", ownActivity: "pending_approval" }),
      };
    });
    const { view, cx } = mountView("keep-new-thread", { folder: "/tmp/alpha" });
    await flushAsync();
    const tree = () => view.render(cx);
    const threadIds = () => collectIds(tree()).filter((id) => id.startsWith("nt-thread-"));
    const previewText = () => collectText(findById(tree(), "nt-preview").node).join(" | ");
    const alphaKey = view.selectedProjKey;

    assert.deepEqual(
      threadIds(),
      ["nt-thread-tb4", "nt-thread-tb2", "nt-thread-tb1", "nt-thread-tb3"],
      "What waits comes first, then the working, the read and the dormant threads"
    );
    const row = collectText(findById(tree(), `nt-pr-${alphaKey}`).node);
    assert.equal(row.filter((s) => s === "1").length, 2, "The row counts one waiting and one working thread");

    // The preview follows the keyboard; a project without threads says so.
    pressKey(tree(), "keep-new-thread-card-wrap", "down", {}, cx);
    assert.notEqual(view.selectedProjKey, alphaKey);
    assert.deepEqual(threadIds(), []);
    assert.ok(previewText().includes(core.t("projectHome.emptyThreads")));

    // A project whose threads are all dormant is not an empty one.
    view.selectItem(
      view.getTargetItems().find((it) => it.key === alphaKey),
      cx
    );
    core.mutateState((d) => {
      for (const id of ["tb1", "tb2", "tb4"]) {
        d.sessions[id] = drv.mkSessionView({ id, title: id, archivedAt: now });
      }
    });
    assert.deepEqual(threadIds(), ["nt-thread-tb3"]);
    assert.ok(!previewText().includes(core.t("projectHome.emptyThreads")));

    // A search without matches leaves nothing to preview.
    view.searchInput.set_value("zzz");
    view.searchInput.emit("change", {}, cx);
    assert.ok(!collectIds(tree()).includes("nt-preview"));
    view.searchInput.set_value("");
    view.searchInput.emit("change", {}, cx);

    const closed = host.closedOverlays.length;
    clickElement(tree(), "nt-thread-tb3");
    await flushAsync();
    assert.equal(host.closedOverlays.length, closed + 1, "Opening a thread closes the launcher");
    assert.ok(host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "tb3"));
    view.close();
  });

  test("keep-new-thread draws a long thread list in steps and still counts all of it", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, collectText, findById, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    const ids = Array.from({ length: 70 }, (_, i) => `tb-many-${i}`);
    const space = host.spaces.find((s) => s.folder === "/tmp/alpha");
    space.tabs = ids.map((id, index) => ({ id, index, name: id, named: true, active: false, settled: false }));
    core.mutateState((d) => {
      d.sessions = Object.fromEntries(
        ids.map((id, i) => [
          id,
          drv.mkSessionView({ id, title: id, lastActivityAt: 1000 - i, ...(i === 69 && { ownActivity: "working" }) }),
        ])
      );
    });
    const { view, cx } = mountView("keep-new-thread", { folder: "/tmp/alpha" });
    await flushAsync();
    const shown = () => collectIds(view.render(cx)).filter((id) => id.startsWith("nt-thread-"));
    const text = (id) => collectText(findById(view.render(cx), id).node);
    assert.equal(shown().length, 30);
    assert.equal(shown()[0], "nt-thread-tb-many-69", "The order covers threads that are not drawn");
    assert.ok(text("nt-preview").includes("70"));
    clickElement(view.render(cx), "nt-threads-more");
    assert.equal(shown().length, 60);
    assert.ok(text("nt-threads-more").includes(core.t("sidebar.showMore", { n: 10 })));
    clickElement(view.render(cx), "nt-threads-more");
    assert.equal(shown().length, 70);
    assert.ok(!collectIds(view.render(cx)).includes("nt-threads-more"));
    view.close();
  });

  test("keep-new-thread reads a remote thread from its own machine, not from a local one with the same id", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, collectText, findById, flushAsync } = drv;
    drv.seedWorkspace();
    host.spaces.push({
      id: "sp-far",
      name: "far",
      folder: "/srv/far",
      machine: "gpu-box",
      active: false,
      tabs: [{ id: "tb1", index: 0, name: "1", named: false, active: false, settled: false }],
    });
    core.mutateState((d) => {
      d.sessions = {
        tb1: drv.mkSessionView({ id: "tb1", title: "Local one" }),
        "gpu-box/tb1": drv.mkSessionView({
          id: "gpu-box/tb1",
          machine: "gpu-box",
          title: "Remote one",
          ownActivity: "pending_approval",
        }),
      };
    });
    const { view, cx } = mountView("keep-new-thread", { folder: "/srv/far", machine: "gpu-box" });
    await flushAsync();
    const far = view.getTargetItems().find((it) => it.root === "/srv/far" || it.folder === "/srv/far");
    view.selectItem(far, cx);
    const preview = () => collectText(findById(view.render(cx), "nt-preview").node);
    assert.ok(preview().includes("Remote one"));
    assert.ok(!preview().includes("Local one"));
    core.mutateState((d) => {
      d.sessions["gpu-box/tb1"] = drv.mkSessionView({ id: "gpu-box/tb1", machine: "gpu-box", archivedAt: Date.now() });
    });
    assert.ok(!collectIds(view.render(cx)).some((id) => id.startsWith("nt-thread-")), "An archived one is not listed");
    view.close();
  });

  test("3-(10c): keep-new-thread target viewport height, 55-host picker, plain branch field & Enter safety", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, findById, clickElement, pressKey, flushAsync } = drv;
    drv.seedWorkspace();
    const prevWindow = host.gpuiWindow;
    const prevMachines = host.machines;
    const prevGitCache = { ...(core.getState().gitCache || {}) };
    let viewportH = 680;
    host.gpuiWindow = { viewport_size: () => ({ width: 640, height: viewportH }) };
    const cardH = (view, cx) => nodeProps(findById(view.render(cx), "keep-new-thread-card").node).h;
    try {
      for (let i = 1; i <= 14; i++) {
        const n = String(i).padStart(2, "0");
        core.registerProject({ name: `proj-${n}`, folder: `/tmp/proj-${n}`, machine: null });
      }
      core.mutateState((d) => {
        d.gitCache = {
          ...(d.gitCache || {}),
          [core.locKey(null, "/tmp/proj-01")]: {
            checkedAt: Date.now(),
            isGit: true,
            commonDir: "/tmp/proj-01/.git",
            branch: "main",
            root: "/tmp/proj-01",
          },
        };
      });
      const launched = () => host.closedOverlays.length;

      // Target viewport: 14+ projects get a tall card, capped to the 640x680 window, stable while filtering.
      {
        const { view, cx } = mountView("keep-new-thread", { folder: "/tmp/proj-01" });
        await flushAsync();
        const h0 = cardH(view, cx);
        assert.ok(h0 >= 400, `Many projects open at least 400px tall (got ${h0})`);
        assert.ok(h0 <= 680 * 0.75 && h0 <= 680 - 48, `Card fits the 680px window (got ${h0})`);
        view.searchInput.set_value("proj-1");
        view.searchInput.emit("change", {}, cx);
        assert.equal(cardH(view, cx), h0, "Filtering keeps the card height");
        view.searchInput.set_value("");
        view.searchInput.emit("change", {}, cx);
        viewportH = 300;
        assert.ok(cardH(view, cx) <= 300 - 48, "Resizing the window with the launcher open refits the card");
        viewportH = 680;
        assert.equal(cardH(view, cx), h0, "Growing the window back restores the frozen content height");

        // The list follows the arrow keys, and "Add project" stays under it.
        const tree = view.render(cx);
        assert.ok(findById(tree, "nt-add-proj-link").node, "Add project is in the card");
        assert.equal(
          findById(findById(tree, "nt-list").node, "nt-add-proj-link")?.node ?? null,
          null,
          "Add project does not scroll away with the projects"
        );
        const at = () => view.getTargetItems().findIndex((it) => it.key === view.selectedProjKey);
        const start = at();
        for (const [key, step] of [
          ["down", 1],
          ["down", 2],
          ["up", 1],
        ]) {
          pressKey(view.render(cx), "keep-new-thread-card-wrap", key, {}, cx);
          assert.equal(at(), start + step);
          assert.equal(view.listScroll.scrollToCalls.at(-1), at(), `The list scrolls to the project ${key} picked`);
        }
        view.close();
      }

      // 55 scratch hosts: every host reachable by scrolling and keyboard, filter narrows, Enter picks.
      host.machines = Array.from({ length: 55 }, (_, i) => ({ name: `dev-${i + 1}`, layout: "ready" }));
      {
        const { view, cx } = mountView("keep-new-thread", { isScratch: true });
        await flushAsync();
        const before = launched();
        let ids = collectIds(view.render(cx));
        assert.ok(ids.includes("nt-machine-toggle"), "Scratch with many hosts shows the host picker toggle");
        assert.ok(!ids.some((id) => id.startsWith("nt-m-")), "Host rows stay hidden until the picker opens");
        clickElement(view.render(cx), "nt-machine-toggle");
        ids = collectIds(view.render(cx));
        assert.ok(ids.includes("nt-machine-popover") && ids.includes("nt-machine-filter"));
        assert.ok(ids.includes("nt-machine-pop-scroll"), "Long host list scrolls");
        for (let i = 1; i <= 55; i++) assert.ok(ids.includes(`nt-m-dev-${i}`), `Host dev-${i} is listed`);
        const lastHost = view.getHostOptions().at(-1);
        pressKey(view.render(cx), null, "end");
        pressKey(view.render(cx), null, "enter");
        assert.equal(`nt-m-${view.machine || "local"}`, lastHost.id, "End + Enter picks the last host, no filtering");
        assert.equal(view.showMachines, false);
        assert.equal(launched(), before, "Picking a host never launches");

        clickElement(view.render(cx), "nt-machine-toggle");
        view.hostInput.set_value("dev-12");
        view.hostInput.emit("change", {}, cx);
        ids = collectIds(view.render(cx));
        assert.deepEqual(
          ids.filter((id) => id.startsWith("nt-m-")),
          ["nt-m-dev-12"],
          "Filter narrows to dev-12"
        );
        pressKey(view.render(cx), null, "enter");
        assert.equal(view.machine, "dev-12", "Enter picks the filtered host");
        assert.equal(launched(), before);

        clickElement(view.render(cx), "nt-machine-toggle");
        pressKey(view.render(cx), null, "down");
        pressKey(view.render(cx), null, "escape");
        assert.equal(view.showMachines, false, "Escape closes only the host picker");
        assert.equal(view.machine, "dev-12", "Escape keeps the current host");
        assert.equal(launched(), before, "Escape in the host picker keeps the launcher open");
        view.machine = null;
        let starts = 0;
        view.submit = async () => {
          starts++;
        };
        clickElement(view.render(cx), "nt-machine-toggle");
        clickElement(view.render(cx), "nt-start");
        await flushAsync();
        assert.equal(starts, 1, "Explicit Start uses the selected machine even when the menu is open");
        view.close();
      }
      host.machines = prevMachines;

      // Branch name is plain text: nothing predicts, completes or fills it from local/remote refs.
      {
        const { view, cx } = mountView("keep-new-thread", { folder: "/tmp/proj-01" });
        await flushAsync();
        view.isGit = true;
        clickElement(view.render(cx), "nt-mode-worktree");
        view.branches = [
          { name: "main", kind: "local" },
          { name: "feat/auth", kind: "local" },
          { name: "upstream/feature", kind: "remote", remote: "upstream" },
        ];
        let starts = 0;
        view.submit = async () => {
          starts++;
        };
        const noBranchPopup = (ids) => !ids.some((id) => id.startsWith("nt-branch-") && id !== "nt-branch-input");
        view.branchInput.focus();
        view.branchInput.set_value("feat");
        view.branchInput.emit("change", {}, cx);
        let ids = collectIds(view.render(cx));
        assert.ok(ids.includes("nt-branch-input"), "Branch name field stays editable");
        assert.ok(noBranchPopup(ids), "Typing a branch name opens no suggestion list");
        const projBefore = view.selectedProjKey;
        pressKey(view.render(cx), null, "down");
        assert.ok(noBranchPopup(collectIds(view.render(cx))), "Down in the branch field opens nothing");
        assert.equal(view.selectedProjKey, projBefore, "Down in the branch field never switches project");
        assert.equal(view.branchInput.value(), "feat", "The typed name is never completed or replaced");

        // An exact existing name is still accepted as typed; Enter in the field submits it.
        view.branchInput.set_value("upstream/feature");
        view.branchInput.emit("change", {}, cx);
        view.branchInput.emit("submit", {}, cx);
        await flushAsync();
        assert.equal(starts, 1, "Enter in the branch field starts the thread");
        assert.equal(view.branchInput.value(), "upstream/feature");

        // The searchable base picker is unchanged and leaves the branch name alone.
        view.branches = Array.from({ length: 500 }, (_, i) => ({ name: `topic/${i}`, kind: "local" }));
        clickElement(view.render(cx), "nt-base-toggle");
        assert.ok(
          findById(nodeProps(findById(view.render(cx), "nt-base-pop").node).content, "nt-base-popover").node,
          "The base list is in the popup layer, so the projects under it do not react to the pointer"
        );
        view.baseInput.set_value("topic/498");
        view.baseInput.emit("change", {}, cx);
        pressKey(view.render(cx), null, "enter");
        assert.equal(view.baseRef, "topic/498", "Base filter + Enter picks a base");
        assert.equal(starts, 1, "Picking a base never starts");
        assert.equal(view.branchInput.value(), "upstream/feature", "Picking a base never touches the branch name");
        view.close();
      }

      // Local mode uses the existing checkout: a name left in the hidden branch field is never sent.
      {
        const prepCalls = [];
        const prevHandler = host.rpcHandler;
        const prevWs = host.wsMockActive;
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.stat")
            return { path: params.path, expanded: params.path, canonical: params.path, exists: true, isDir: true };
          if (method === "git.refresh")
            return { git: [{ cwd: "/tmp/proj-02", isGit: true, branch: "main", root: "/tmp/proj-02" }] };
          if (method === "fs.branches")
            return { ok: true, isGit: true, current: "main", defaultBranch: "main", branches: [{ name: "main" }] };
          if (method === "workspace.prepare_thread") {
            prepCalls.push(params);
            return { ok: true, cwd: "/tmp/proj-02", argv: ["claude"] };
          }
          return { ok: true };
        };
        try {
          const { view, cx } = mountView("keep-new-thread", { folder: "/tmp/proj-02" });
          view.isScratch = false;
          view.folder = "/tmp/proj-02";
          view.isGit = true;
          await flushAsync();
          clickElement(view.render(cx), "nt-mode-worktree");
          view.branchInput.set_value("leftover/name");
          view.branchInput.emit("change", {}, cx);
          clickElement(view.render(cx), "nt-mode-local");
          assert.ok(!collectIds(view.render(cx)).includes("nt-branch-input"), "Local hides the branch field");
          await view.submit(cx);
          await flushAsync();
          assert.ok(prepCalls.length > 0, "Local start reaches workspace.prepare_thread");
          assert.ok(!prepCalls.at(-1).branch_name, "Local start never sends the hidden branch name");
          view.close();
        } finally {
          host.rpcHandler = prevHandler;
          host.wsMockActive = prevWs;
        }
      }
    } finally {
      host.machines = prevMachines;
      host.gpuiWindow = prevWindow;
      core.mutateState((d) => {
        d.gitCache = prevGitCache;
      });
    }
  });
  test("22a: keep-project-home multi-machine pickers, branch-before-machine & baseRef", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { stats, host, mountView, core, collectIds, findById, collectText, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    // --- (22) keep-project-home, multi-machine pickers, branch-before-machine tags & baseRef launch ---
    {
      const savedSpaces = host.spaces;
      const savedPanes = host.panes;
      const savedTerminals = host.terminals;
      const savedFocused = host.focused;
      const origWs = host.wsMockActive;
      const origRpcHandler = host.rpcHandler;
      const phRpcCalls = [];
      let worktreeBranch = "feat/existing";
      let prepareReply = null;

      try {
        core.stopDaemonSync({ disconnect: true });
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          phRpcCalls.push({ method, params });
          if (method === "fs.branches") {
            return {
              ok: true,
              isGit: true,
              current: "main",
              upstreamDefault: "upstream/main",
              upstreamDefaultRef: "refs/remotes/upstream/main",
              supportsBaseRef: true,
              repoIdentity: "github.com/acme/api",
              branches: [
                {
                  name: "upstream/main",
                  shortName: "main",
                  ref: "refs/remotes/upstream/main",
                  remote: "upstream",
                  kind: "remote",
                  isDefault: true,
                  committerDate: 1700000000,
                },
                {
                  name: "origin/main",
                  shortName: "main",
                  ref: "refs/remotes/origin/main",
                  remote: "origin",
                  kind: "remote",
                  committerDate: 1699999000,
                },
                {
                  name: worktreeBranch,
                  shortName: worktreeBranch,
                  ref: `refs/heads/${worktreeBranch}`,
                  kind: "local",
                  checkedOutIn: "/Users/tester/acme/.worktrees/wt-1",
                  committerDate: 1699998000,
                },
              ],
              worktrees: [{ path: "/Users/tester/acme/.worktrees/wt-1", branch: worktreeBranch }],
            };
          }
          if (method === "protocol.describe") {
            return {
              schema_version: 2,
              methods: ["state.snapshot", "fs.branches", "git.fetch", "workspace.prepare_thread"],
            };
          }
          if (method === "git.fetch") {
            return { ok: true };
          }
          if (method === "workspace.prepare_thread") {
            if (prepareReply) return prepareReply();
            return {
              ok: true,
              cwd: "/Users/tester/acme/.worktrees/ph-test",
              branch: params.name,
              argv: ["claude"],
              verifiedBranch: params.expected_branch,
            };
          }
          if (method === "thread.resume_or_new" || method === "space.new") {
            return { ok: true };
          }
          return {};
        };

        core.mutateState((d) => {
          d.machines = {
            ...d.machines,
            "core-local": { core_id: "core-local", machine: null, head_seq: 1 },
            "core-gpu": { core_id: "core-gpu", machine: "gpu-box", head_seq: 1 },
          };
          d.peers = [{ name: "gpu-box", core_id: "core-gpu", connected: false }];
          d.gitCache = {
            ...(d.gitCache || {}),
            "local::/Users/tester/acme": {
              isGit: true,
              branch: "main",
              dirty: true,
              repoIdentity: "github.com/acme/api",
              remoteUrl: "https://github.com/acme/api.git",
              remoteForge: "github",
              remoteSlug: "acme/api",
              defaultBranch: "upstream/main",
            },
            "gpu-box::/srv/acme": {
              isGit: true,
              branch: "feat/gpu",
              repoIdentity: "github.com/acme/api",
              remoteUrl: "https://github.com/acme/api.git",
              remoteForge: "github",
              remoteSlug: "acme/api",
              defaultBranch: "upstream/main",
            },
          };
        });
        host.spaces = [
          {
            id: "sp-acme-loc",
            name: "acme-api",
            folder: "/Users/tester/acme",
            machine: null,
            tabs: [{ id: "tb-acme-1", name: "API fix" }],
          },
          {
            id: "sp-acme-wt",
            name: "acme-api",
            folder: "/Users/tester/acme/.worktrees/wt-1",
            machine: null,
            tabs: [{ id: "tb-acme-wt", name: "WT thread" }],
          },
          { id: "gpu/sp-acme-rem", name: "acme-api", folder: "/srv/acme", machine: "gpu-box", tabs: [] },
        ];

        const unified = core.getUnifiedProjects(core.getState(), host.spaces, core.getSettings());
        const acmeProj = unified.find((u) => u.repoIdentity === "github.com/acme/api");
        assert.ok(acmeProj && acmeProj.bindings.length === 2, "(22): unified multi-machine project built");

        // keep-project-filter pf-home-* opens Project Home
        const { view: pfView, cx: pfCx, props: pfProps } = mountView("keep-project-filter", {});
        const pfTree = pfView.render(pfCx);
        const homeBtnId = collectIds(pfTree).find((id) => id.startsWith("pf-home-"));
        assert.ok(homeBtnId, "(22): keep-project-filter renders pf-home-* button");
        clickElement(pfTree, homeBtnId);
        assert.equal(core.isProjectHomeOpen(), true, "(22): pf-home-* opens Project Home");
        assert.ok(host.closedOverlays.includes(pfProps.overlay), "(22): pf-home-* closes filter popover");
        pfView.close?.();

        // Mount Project Home pointing to offline gpu-box binding explicitly, verify zero-shift offline notice + switch to online local host
        core.openProjectHome(acmeProj.projectId, { bindingKey: "gpu-box::/srv/acme" });
        const { view: phView, cx: phCx } = mountView("keep-project-home", {});
        let phTree = phView.render(phCx);
        // #153: Home covers the terminal, so it takes the keyboard back after a press elsewhere
        const phFocusBefore = phView.handle.focusCalls;
        nodeHandler(findById(phTree, "keep-project-home-root").node, "mousedown_out")({}, phCx);
        await drv.flushAsync();
        assert.equal(phView.handle.focusCalls, phFocusBefore + 1, "#153: Project Home keeps the keyboard");
        phTree = phView.render(phCx);
        assert.ok(
          collectIds(phTree).includes("ph-offline-switch"),
          "(22): offline binding renders ph-offline-switch without shifting controls"
        );
        clickElement(phTree, "ph-offline-switch");
        assert.equal(
          core.getState().ui.projectHomeBindingKey,
          "local::/Users/tester/acme",
          "(22): ph-offline-switch switches to online local binding"
        );

        await flushAsync();
        phTree = phView.render(phCx);
        phView._viewW = 328;
        const entriesBefore = phView.agentEntries;
        phView.agentEntries = core.resolveMachineAgentCatalog(
          null,
          ["claude", "codex", "omo"].map((name) => ({ name, installed: true })),
          []
        );
        const slimIds = collectIds(phView.render(phCx));
        phView.agentEntries = entriesBefore;
        assert.ok(
          slimIds.includes("ph-start") &&
            slimIds.includes("ph-agent-toggle") &&
            !slimIds.some((id) => id.startsWith("ph-chip-")),
          "Without room for chips the agent control is a dropdown"
        );
        phView._viewW = 820;
        assert.ok(!collectIds(phTree).includes("ph-trigger-base"), "Local mode has no base branch to pick");
        clickElement(phTree, "ph-mode-worktree");
        assert.equal(
          core.getRememberedWorktreeMode(null, "/Users/tester/acme"),
          "worktree",
          "(22): ph-mode-worktree saves per-binding worktree mode"
        );
        assert.ok(phView.branchInput._focused, "Clicking Worktree puts the caret in the branch field");

        clickElement(phView.render(phCx), "ph-trigger-base");
        phTree = phView.render(phCx);
        assert.ok(
          collectIds(phTree).includes("ph-base-fetch"),
          "(22): ph-trigger-base opens base branch popover with fetch button"
        );
        clickElement(phTree, "ph-base-fetch");
        await flushAsync();
        assert.ok(
          phRpcCalls.some((c) => c.method === "git.fetch"),
          "(22): ph-base-fetch invokes git.fetch RPC"
        );

        const { binding: phBinding } = phView.resolveContext();
        const baseCache = phView.branchCache[phBinding.bindingKey];
        const minutesAgo = (n) => Math.floor(Date.now() / 1000) - n * 60 - 5;
        const local = (name, more) => ({ name, shortName: name, kind: "local", ref: `refs/heads/${name}`, ...more });
        const headGroups = (more) => {
          phView.branchCache[phBinding.bindingKey] = {
            ...baseCache,
            branches: [local("wip", { isCurrent: true, ...more }), local("old", { committerDate: minutesAgo(9) })],
          };
          const { groups } = phView.buildBaseGroups(phBinding, "HEAD");
          return Object.fromEntries(groups.map((g) => [g.id, g.rows.map((r) => `${r.label}|${r.note}`).join()]));
        };
        const dated = headGroups({ committerDate: minutesAgo(5) });
        assert.equal(dated.head, "wip|HEAD · 5m", "HEAD names its branch and the age of its commit");
        assert.equal(dated.other, "old|9m", "The current branch is not repeated");
        assert.equal(headGroups({}).head, "wip|HEAD", "An unknown age is left out");
        phView.branchCache[phBinding.bindingKey] = baseCache;

        clickElement(phView.render(phCx), "ph-base-origin/main");
        phView.branchInput.set_value("feat/ph-launch");
        clickElement(phView.render(phCx), "ph-start");
        await flushAsync();
        const prepCall = phRpcCalls.find((c) => c.method === "workspace.prepare_thread");
        assert.ok(prepCall, "(22): ph-start invokes workspace.prepare_thread");
        assert.equal(
          prepCall.params?.base_ref,
          "refs/remotes/origin/main",
          "(22): Project Home passes full ref for explicit pick"
        );

        // Existing checked-out worktree attaches in worktree folder instead of rejecting
        core.openProjectHome(acmeProj.projectId, { bindingKey: "local::/Users/tester/acme" });
        phRpcCalls.length = 0;
        phView.branchInput.set_value("feat/existing");
        clickElement(phView.render(phCx), "ph-start");
        await flushAsync();
        const attachCall = phRpcCalls.find((c) => c.method === "workspace.prepare_thread");
        assert.equal(attachCall?.params?.folder, "/Users/tester/acme/.worktrees/wt-1");
        assert.equal(attachCall?.params?.worktree_mode, "local");
        assert.equal(attachCall?.params?.expected_branch, "feat/existing");
        assert.equal(attachCall?.params?.expected_repo, "/Users/tester/acme");
        assert.equal(phView._launchError, null);
        assert.equal(phView.branchInput.value(), "", "A verified attach starts the thread");

        // The worktree was switched after the list loaded: nothing starts, the list reloads, the input stays
        const startAttach = async (branch, prepare) => {
          core.openProjectHome(acmeProj.projectId, { bindingKey: "local::/Users/tester/acme" });
          phView.render(phCx);
          await flushAsync();
          prepareReply = prepare;
          phRpcCalls.length = 0;
          host.runs.length = 0;
          phView.branchInput.set_value(branch);
          clickElement(phView.render(phCx), "ph-start");
          await flushAsync();
          const call = phRpcCalls.find((c) => c.method === "workspace.prepare_thread");
          assert.equal(call?.params?.expected_branch, branch);
          assert.ok(!host.runs.some((r) => r.cmd === "space.new" || r.cmd === "tab.new"), "Nothing starts");
          assert.equal(phView.branchInput.value(), branch, "The typed branch stays");
        };
        await startAttach("feat/existing", () => {
          worktreeBranch = "feat/other";
          throw Object.assign(new Error("changed"), { code: "worktree_changed" });
        });
        assert.ok(
          collectText(phView.render(phCx))
            .join(" ")
            .includes(core.t("newThread.worktreeChanged", { branch: "feat/existing" })),
          "The page says why nothing started"
        );
        assert.ok(
          phRpcCalls.some((c) => c.method === "fs.branches"),
          "The stale list is reloaded"
        );
        assert.deepEqual(
          phView.branchCache[phBinding.bindingKey].worktrees.map((w) => w.branch),
          ["feat/other"]
        );

        // A daemon that does not know the field answers ok without having checked the branch
        await startAttach("feat/other", () => ({ ok: true, folder: "/Users/tester/acme/.worktrees/wt-1" }));
        assert.equal(phView._launchError, core.t("newThread.attachUnsupportedDaemon"));
        // Without an answer the branch is unverified, so there is no launch without preparation
        await startAttach("feat/other", () => {
          throw Object.assign(new Error("git timed out"), { code: "internal_error" });
        });
        assert.equal(phView._launchError, "git timed out");
        prepareReply = null;
        worktreeBranch = "feat/existing";

        // Linked worktree threads belong to local::/Users/tester/acme binding (no phantom extra host)
        const buckets = phView.projectThreadBuckets(acmeProj);
        assert.equal(
          buckets.hasMultiHostThreads,
          false,
          "(22): worktrees on local machine count as 1 host, not multi-host"
        );

        // Fixed geometry invariants across online/offline/mode switches
        const rowH = nodeProps(findById(phTree, "ph-input-row")?.node)?.h;
        assert.equal(rowH, core.UI.modalBarH, "(22): ph-input-row is as tall as the launch bar's rows");

        phView.close?.();
        core.closeProjectHome();

        // Legacy binding projectFilter normalizes cleanly to unified remote project in sidebar
        const legacyBindingFilter =
          acmeProj.memberKeys?.find((k) => k !== acmeProj.projectId) || acmeProj.bindings?.[0]?.projectKey;
        assert.ok(legacyBindingFilter, "(22): acmeProj has a legacy member key for alias filter test");
        core.setUi({ projectFilter: legacyBindingFilter });
        const { view: sbFiltView, cx: sbFiltCx } = mountView("keep-sidebar", {});
        const sbFiltText = collectText(sbFiltView.render(sbFiltCx)).join(" ");
        assert.ok(sbFiltText.includes("API fix"), "(22): legacy binding filter key still matches unified project rows");
        sbFiltView.close?.();
        core.setUi({ projectFilter: null });

        // toggleRightPanel(null) closes an open Files tab instead of switching to Diff
        host.runs.length = 0;
        host.layout.children.find((c) => c.id === "panel").hidden = false;
        host.layout.children.find((c) => c.id === "panel").children[0].active = "files";
        core.updateSettings({ rightPanelTab: "diff" });
        core.toggleRightPanel(null);
        assert.ok(host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "panel"));
        host.layout.children.find((c) => c.id === "panel").hidden = true;
        host.layout.children.find((c) => c.id === "panel").children[0].active = "diff";

        // keep-new-thread rows name the machines; the branch is only in the location band
        const { view: ntView, cx: ntCx } = mountView("keep-new-thread", {});
        const ntTree = ntView.render(ntCx);
        const acmeRow =
          findById(ntTree, `nt-pr-${acmeProj.projectId}`)?.node ||
          findById(ntTree, `nt-pr-${acmeProj.memberKeys[0]}`)?.node ||
          findById(ntTree, `nt-pr-${acmeProj.bindings[0].projectKey}`)?.node;
        assert.ok(acmeRow, "(22): keep-new-thread renders acme project row");
        const rowTexts = collectText(acmeRow).join(" | ");
        assert.ok(rowTexts.includes("machines") || rowTexts.includes("머신"), "(22): the row counts the machines");
        assert.ok(!rowTexts.includes("main"), "(22): the row leaves the branch to the location band");
        ntView.close?.();

        console.log(
          "PASS (22): keep-project-home (multi-machine, offline recovery, fetch, base_ref, 0 leaks) & keep-new-thread rows"
        );
      } finally {
        core.closeProjectHome();
        core.stopDaemonSync({ disconnect: true });
        host.wsMockActive = origWs;
        host.rpcHandler = origRpcHandler;
        host.spaces = savedSpaces;
        host.panes = savedPanes;
        host.terminals = savedTerminals;
        host.focused = savedFocused;
      }
    }

    assert.equal(
      stats.inputReleased,
      stats.inputCreated,
      `Leaked InputState after (21): created=${stats.inputCreated} released=${stats.inputReleased}`
    );
    assert.equal(
      stats.editorReleased,
      stats.editorCreated,
      `Leaked EditorState after (21): created=${stats.editorCreated} released=${stats.editorReleased}`
    );
    assert.equal(
      stats.focusReleased,
      stats.focusCreated,
      `Leaked FocusHandle after (21): created=${stats.focusCreated} released=${stats.focusReleased}`
    );
    assert.equal(
      stats.watchCanceled,
      stats.watchCreated,
      `Leaked watchFolder after (21): created=${stats.watchCreated} canceled=${stats.watchCanceled}`
    );
    assert.equal(
      stats.scrollReleased,
      stats.scrollCreated,
      `Leaked ScrollHandle after (21): created=${stats.scrollCreated} released=${stats.scrollReleased}`
    );

    assert.equal(
      stats.inputReleased,
      stats.inputCreated,
      `Leaked InputState after (18): created=${stats.inputCreated} released=${stats.inputReleased}`
    );
    assert.equal(
      stats.editorReleased,
      stats.editorCreated,
      `Leaked EditorState after (18): created=${stats.editorCreated} released=${stats.editorReleased}`
    );
    assert.equal(
      stats.focusReleased,
      stats.focusCreated,
      `Leaked FocusHandle after (18): created=${stats.focusCreated} released=${stats.focusReleased}`
    );
    assert.equal(
      stats.watchCanceled,
      stats.watchCreated,
      `Leaked watchFolder after (18): created=${stats.watchCreated} canceled=${stats.watchCanceled}`
    );
    assert.equal(
      stats.scrollReleased,
      stats.scrollCreated,
      `Leaked ScrollHandle after (18): created=${stats.scrollCreated} released=${stats.scrollReleased}`
    );
  });
  test("22b: command palette guards, Keep-layout recovery, pre-write abort & race fixes", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    // ---------------------------------------------------------------------------
    // 22. Command palette entries, Keep-layout guard & recovery, pre-write abort, and race fixes
    // ---------------------------------------------------------------------------
    {
      const savedLayout = host.layout;
      const savedLayoutOptions = host.layoutOptions;
      const savedUnavailOptions = host.unavailableLayoutOptions;
      const savedWsActive = host.wsMockActive;
      const savedRpcHandler = host.rpcHandler;
      const savedSpaces = host.spaces;
      const savedHeaderOwner = host.shared.get("keep.headerOwnerAlive");
      const savedDaemonSt = host.shared.get("keep.daemonStatus");
      const savedSettings22 = JSON.parse(JSON.stringify(core.getSettings()));
      const savedNotifications = [...host.notifications];

      try {
        core.stopDaemonSync({ disconnect: true });
        await core.releaseTransientRpcClient().catch(() => {});
        host.layoutOptions = {};
        host.unavailableLayoutOptions = {};
        host.shared.set("keep.daemonStatus", { status: "connected" });

        // (a) Opening all 4 dialogs outside Keep layout performs ZERO RPCs/timers and renders Keep-layout switch prompt
        host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
        host.shared.delete("keep.headerOwnerAlive");
        host.wsMockActive = true;
        const stockRpcs = [];
        host.rpcHandler = async (method, params) => {
          stockRpcs.push({ method, params });
          return {};
        };
        await flushAsync();
        const runsBeforeStock = host.runs.length;
        const tasksBeforeStock = host.asyncTasks.length;

        const guardSpecs = [
          { mod: "keep-new-thread", treeId: "nt-keep-required", btnId: "nt-keep-required-switch" },
          { mod: "keep-new-project", treeId: "np-keep-required", btnId: "np-keep-required-switch" },
          { mod: "keep-settings", treeId: "settings-keep-required", btnId: "settings-keep-required-switch" },
          { mod: "keep-prs", treeId: "prs-keep-required", btnId: "prs-keep-required-switch" },
        ];
        for (const spec of guardSpecs) {
          const ovId = `ov-stock-${spec.mod}`;
          const { view, cx } = mountView(spec.mod, { overlay: ovId });
          const tree = view.render(cx);
          assert.ok(findById(tree, spec.treeId).node, `${spec.mod} renders ${spec.treeId} on stock layout frame 1`);
          clickElement(tree, spec.btnId);
          assert.ok(
            host.runs.slice(runsBeforeStock).some((c) => c.cmd === "layout.switch" && c.args?.name === "keep"),
            `${spec.mod} primary button switches to Keep layout`
          );
          assert.ok(host.closedOverlays.includes(ovId), `${spec.mod} switch closes overlay`);
          view.close?.();
        }
        assert.equal(
          host.asyncTasks.length,
          tasksBeforeStock,
          "opening all 4 dialogs outside Keep schedules zero timers"
        );
        await flushAsync();
        assert.equal(stockRpcs.length, 0, "opening all 4 dialogs outside Keep issues zero daemon RPCs");

        // (b) Normal opens inside Keep layout render actual dialogs on frame 1 (no verifying flash)
        resetLayout();
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        for (const [mod, id] of [
          ["keep-new-thread", "keep-new-thread-card"],
          ["keep-new-project", "keep-new-project-card"],
          ["keep-settings", "keep-settings-card"],
          ["keep-prs", "keep-prs-card"],
        ]) {
          const { view, cx } = mountView(mod, { overlay: `ov-open-${mod}` });
          const tree = view.render(cx);
          assert.ok(findById(tree, id).node, `${mod} renders ${id} immediately when Keep header is active`);
          view.close?.();
        }
        await flushAsync();

        // (c) Recovery emits layout.show BEFORE layout.select for hidden inactive stack child (Fix 6c)
        host.layout = {
          name: "custom-stacked",
          id: "root",
          type: "stack",
          active: "other",
          children: [
            { id: "other", children: [{ id: "active-tab", children: [] }] },
            {
              id: "keep-tab",
              hidden: true,
              children: [{ id: "hdr-stacked", hidden: true, content: { mod: "keep-header" } }],
            },
          ],
        };
        const { view: stStack, cx: stStackCx } = mountView("keep-prs", { overlay: "ov-stack-rec" });
        const stackTree = stStack.render(stStackCx);
        const runsBeforeStack = host.runs.length;
        clickElement(stackTree, "prs-keep-required-switch");
        const stackCmds = host.runs.slice(runsBeforeStack).map((r) => ({ cmd: r.cmd, args: r.args }));
        const showIdx = stackCmds.findIndex((c) => c.cmd === "layout.show" && c.args?.id === "keep-tab");
        const hdrShowIdx = stackCmds.findIndex((c) => c.cmd === "layout.show" && c.args?.id === "hdr-stacked");
        const selIdx = stackCmds.findIndex((c) => c.cmd === "layout.select" && c.args?.stack === "root");
        assert.ok(
          showIdx >= 0 && hdrShowIdx >= 0 && selIdx >= 0,
          "emits layout.show for hidden nodes and layout.select"
        );
        assert.ok(showIdx < selIdx && hdrShowIdx < selIdx, "all layout.show commands precede layout.select");
        stStack.close?.();

        // (d) Manually hidden header with active hidden:false option keeps "Show Keep header" button (Fix 6b)
        host.shared.delete("keep.headerOwnerAlive");
        host.layout = {
          name: "keep",
          id: "root",
          options: {
            show_header: {
              kind: "switch",
              default: true,
              set: { off: { header: { hidden: true } }, on: { header: { hidden: false } } },
            },
          },
          children: [{ id: "header", hidden: true, content: { mod: "keep-header" } }, { id: "active-tab" }],
        };
        host.layoutOptions = { show_header: true };
        const { view: optManualView, cx: optManualCx } = mountView("keep-settings", { overlay: "ov-opt-manual" });
        const optManualTree = optManualView.render(optManualCx);
        assert.ok(findById(optManualTree, "settings-keep-required-switch").node);
        const runsBeforeManual = host.runs.length;
        clickElement(optManualTree, "settings-keep-required-switch");
        assert.ok(
          host.runs.slice(runsBeforeManual).some((c) => c.cmd === "layout.show" && c.args?.id === "header"),
          "manually hidden header under active hidden:false option triggers layout.show"
        );
        assert.ok(
          findById(optManualTree, "settings-keep-required-look").node,
          "still offers secondary Look settings btn"
        );
        optManualView.close?.();

        // (e) Option-hiding header offers Open Settings -> Look; unrecoverable anonymous hidden node falls back to layout.switch
        host.layoutOptions = { show_header: false };
        const { view: optHiddenView, cx: optHiddenCx } = mountView("keep-prs", { overlay: "ov-opt-hidden" });
        const runsBeforeOptHide = host.runs.length;
        clickElement(optHiddenView.render(optHiddenCx), "prs-keep-required-switch");
        assert.ok(
          host.runs.slice(runsBeforeOptHide).some((c) => c.cmd === "app.settings" && c.args?.section === "look"),
          "option-hidden header opens Look settings"
        );
        optHiddenView.close?.();

        host.layoutOptions = {};
        host.layout = {
          name: "keep",
          id: "root",
          children: [{ hidden: true, children: [{ id: "header", content: { mod: "keep-header" } }] }],
        };
        const { view: anonView, cx: anonCx } = mountView("keep-new-project", { overlay: "ov-anon" });
        const runsBeforeAnon = host.runs.length;
        clickElement(anonView.render(anonCx), "np-keep-required-switch");
        assert.ok(
          host.runs.slice(runsBeforeAnon).some((c) => c.cmd === "layout.switch" && c.args?.name === "keep"),
          "hidden ancestor without id falls back to layout.switch instead of no-op layout.show"
        );
        anonView.close?.();

        // (f) KeepHeader.init sets headerOwnerAlive synchronously before async loadSettingsFromDisk completes (Fix 5e)
        resetLayout();
        host.shared.delete("keep.headerOwnerAlive");
        const hdrStartup = mountView("keep-header", {});
        assert.equal(
          core.isKeepLayoutActive(),
          true,
          "KeepHeader.init marks header mounted synchronously so immediate dialog opens succeed"
        );
        const { view: immView, cx: immCx } = mountView("keep-new-thread", { overlay: "ov-imm" });
        assert.ok(findById(immView.render(immCx), "keep-new-thread-card").node);
        immView.close?.();
        hdrStartup.view.close?.();
        await flushAsync();
        assert.equal(
          host.shared.get("keep.headerOwnerAlive") ?? null,
          null,
          "KeepHeader.close clears headerOwnerAlive"
        );

        // (g) keep-prs Refresh & Settle block RPCs/actions when Keep layout becomes inactive mid-session (Fix 6a)
        resetLayout();
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.spaces = [
          { id: "sp-pr", name: "alpha", folder: "/tmp/alpha", active: true, tabs: [{ id: "tb-pr", active: true }] },
        ];
        core.mutateState((d) => {
          d.gitCache = { "/tmp/alpha": { isGit: true, branch: "feat/x", root: "/tmp/alpha" } };
        });
        const prRpcs = [];
        host.rpcHandler = async (method, params) => {
          prRpcs.push(method);
          if (method === "pr.list") {
            return {
              prs: [
                {
                  number: 1,
                  title: "Fix",
                  state: "OPEN",
                  url: "https://example/1",
                  headRefName: "feat/x",
                  updatedAt: new Date().toISOString(),
                },
              ],
              errors: [],
            };
          }
          return {};
        };
        const { view: prLiveView, cx: prLiveCx } = mountView("keep-prs", { overlay: "ov-pr-live" });
        await flushAsync();
        assert.equal(prRpcs.filter((m) => m === "pr.list").length, 1);
        const prLiveTree = prLiveView.render(prLiveCx);
        host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
        const countBeforeRefresh = prRpcs.length;
        clickElement(prLiveTree, "prs-refresh");
        await flushAsync();
        assert.equal(prRpcs.length, countBeforeRefresh, "prs-refresh issues zero RPCs outside Keep layout");
        assert.ok(findById(prLiveView.render(prLiveCx), "prs-keep-required").node);
        prLiveView.close?.();

        // (h) cloneGitRepository & createNewThread: pre-write shouldSend abort, post-write error preserved (Fix 4), and toast on mid-flight layout leave
        resetLayout();
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        const cloneCalls = [];
        host.rpcHandler = async (method, params) => {
          if (method === "fs.expand") return { path: params?.path || "/tmp/ws/repo" };
          if (method === "fs.clone") {
            cloneCalls.push(params);
            if (params?.dest_folder?.includes("post-err")) {
              // Leave Keep after ws.write, then fail RPC with peer_offline -> real error must NOT become "aborted"
              host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
              const e = new Error("peer offline");
              e.code = "peer_offline";
              throw e;
            }
            host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
            return { ok: true, folder: "/tmp/ws/cloned-away" };
          }
          if (method === "workspace.prepare_thread") {
            cloneCalls.push(params);
            host.layout = { name: "main", id: "root", children: [{ id: "active-tab", children: [] }] };
            return { ok: true, folder: "/tmp/wt-away", baseProjectFolder: "/tmp/alpha", isWorktree: true };
          }
          return {};
        };
        const preAbortClone = await core.cloneGitRepository({
          url: "https://github.com/org/repo.git",
          destFolder: "/tmp/ws/never",
          shouldDispatch: () => false,
        });
        assert.equal(preAbortClone.aborted, true);
        assert.equal(cloneCalls.length, 0, "pre-write shouldSend prevents fs.clone");

        const postErrClone = await core.cloneGitRepository({
          url: "https://github.com/org/post-err.git",
          destFolder: "/tmp/ws/post-err",
          shouldDispatch: () => core.isKeepLayoutActive(),
        });
        assert.equal(postErrClone.aborted, undefined, "post-write RPC failure is not overwritten with aborted");
        assert.equal(postErrClone.ok, false);

        // Clone finishes after leaving Keep -> toast instead of registering / space.new
        resetLayout();
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        const { view: npLeaveView } = mountView("keep-new-project", { overlay: "ov-np-leave" });
        await flushAsync();
        npLeaveView.query = "https://github.com/org/cloned-away.git";
        npLeaveView.cloneBase = "/tmp/ws";
        const runsBeforeCloneLeave = host.runs.length;
        const notifsBeforeClone = host.notifications.length;
        await npLeaveView.submit(npLeaveView._scope);
        assert.equal(host.runs.slice(runsBeforeCloneLeave).filter((c) => c.cmd === "space.new").length, 0);
        assert.equal(
          host.notifications.length,
          notifsBeforeClone + 1,
          "clone after layout switch notifies user with path"
        );
        npLeaveView.close?.();
        await flushAsync();

        // Worktree prepares after leaving Keep -> toast instead of space.new
        resetLayout();
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        const { view: ntLeaveView } = mountView("keep-new-thread", { folder: "/tmp/alpha", overlay: "ov-nt-leave" });
        ntLeaveView.isScratch = false;
        ntLeaveView.isGit = true;
        ntLeaveView.worktreeMode = "worktree";
        ntLeaveView.branchInput.set_value("feat/away");
        const runsBeforeWtLeave = host.runs.length;
        const notifsBeforeWt = host.notifications.length;
        await ntLeaveView.submit(ntLeaveView._scope);
        assert.equal(host.runs.slice(runsBeforeWtLeave).filter((c) => c.cmd === "space.new").length, 0);
        assert.equal(host.notifications.length, notifsBeforeWt + 1);
        assert.ok(
          host.notifications.at(-1)?.body?.includes("/tmp/wt-away"),
          `worktree prepared after leaving Keep notifies user without opening tab/space (got ${JSON.stringify(host.notifications.at(-1))})`
        );
        ntLeaveView.close?.();
        await flushAsync();

        // (i) Stale project switch in KeepNewThread + cleanupNow machine capture & debounced loc close flush in KeepSettings
        resetLayout();
        let resolveBranchesA = null;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.expand") return { path: params?.path || "/tmp/repo-a" };
          if (method === "git.refresh")
            return { folders: [{ path: params?.folders?.[0] || "/tmp/repo-a", isGit: true }] };
          if (method === "fs.branches") {
            return await new Promise((res) => {
              resolveBranchesA = res;
            });
          }
          if (method === "cleanup.run") return { ran: true, entries: [] };
          return {};
        };
        const { view: ntRaceView, cx: ntRaceCx } = mountView("keep-new-thread", {
          folder: "/tmp/repo-a",
          overlay: "ov-nt-race",
        });
        await flushAsync();
        ntRaceView.folder = "/tmp/repo-b";
        ntRaceView.selectMachine("gpu-box", ntRaceCx);
        resolveBranchesA?.({ ok: true, isGit: true, branches: [{ name: "stale-a" }] });
        await flushAsync();
        assert.equal(
          ntRaceView.branches.length,
          0,
          "stale fs.branches for old project does not overwrite switched target"
        );
        ntRaceView.close?.();

        core.updateMachineSettings("gpu-box", {
          worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, worktreeSettledAfterDays: 7 },
        });
        const { view: setCleanView, cx: setCleanCx } = mountView("keep-settings", {
          tab: "automation",
          overlay: "ov-set-clean",
        });
        await flushAsync();
        let cleanupMachineUsed = "unset";
        host.rpcHandler = async (method, params) => {
          if (method === "cleanup.run") {
            cleanupMachineUsed = params?.machine ?? null;
            return { ran: true, entries: [] };
          }
          return {};
        };
        setCleanView.targetMachine = "gpu-box";
        setCleanView._lcSel = "cleanup";
        const setTreeClean = setCleanView.render(setCleanCx);
        clickElement(setTreeClean, "set-delete-now");
        setCleanView.targetMachine = null;
        await flushAsync();
        assert.equal(cleanupMachineUsed, "gpu-box", "cleanupNow captures targetMachine at click time");

        setCleanView.projectsDirInput.set_value("/tmp/custom-projects");
        setCleanView.projectsDirInput.emit("change", {}, setCleanCx);
        setCleanView.close?.();
        assert.equal(
          core.getMachineSettings(null).projectsBaseDir,
          "/tmp/custom-projects",
          "KeepSettings.close flushes debounced location edits synchronously"
        );
        await flushAsync();

        console.log(
          "PASS (22): command palette guards, option/stack recovery, KeepHeader sync mark, pre-write abort, and race fixes"
        );
      } finally {
        core.stopDaemonSync({ disconnect: true });
        await core.releaseTransientRpcClient().catch(() => {});
        host.layout = savedLayout;
        host.layoutOptions = savedLayoutOptions;
        host.unavailableLayoutOptions = savedUnavailOptions;
        host.wsMockActive = savedWsActive;
        host.rpcHandler = savedRpcHandler;
        host.spaces = savedSpaces;
        host.notifications.length = 0;
        host.notifications.push(...savedNotifications);
        if (savedHeaderOwner === undefined) host.shared.delete("keep.headerOwnerAlive");
        else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner);
        if (savedDaemonSt === undefined) host.shared.delete("keep.daemonStatus");
        else host.shared.set("keep.daemonStatus", savedDaemonSt);
        core.updateSettings(savedSettings22);
      }
    }
  });
  test("23: Project Home, Settings, PRs dedupe IDs, ScrollHandle release & Topic A/2B icons", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      mkSessionView,
      mountView,
      core,
      walkTree,
      collectIds,
      findById,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (23) Polish batch: keep-project-home keyboard/health/remote tracking, keep-settings, keep-prs, keep-details/diff/files & 0 leaks ---
    {
      const savedSpaces = host.spaces;
      const savedPanes = host.panes;
      const savedTerminals = host.terminals;
      const savedFocused = host.focused;
      const savedLayout = host.layout;
      const savedPeers = host.shared.get("keep.daemonPeers");
      const savedSettings = { ...core.getSettings() };
      const savedState = core.getState();
      const origWs = host.wsMockActive;
      const origRpc = host.rpcHandler;

      try {
        core.stopDaemonSync({ disconnect: true });
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.wsMockActive = true;
        host.layout = {
          id: "root",
          options: { show_bar: { kind: "switch", default: true } },
          children: [
            { id: "header", hidden: false, content: { mod: "keep-header" } },
            {
              id: "work-content",
              type: "stack",
              active: "active-tab",
              children: [{ id: "active-tab" }, { id: "project-home", content: { mod: "keep-project-home" } }],
            },
            {
              id: "panel",
              hidden: false,
              children: [
                {
                  id: "panel-body",
                  type: "stack",
                  active: "diff",
                  children: [{ id: "diff" }, { id: "files" }, { id: "details" }],
                },
              ],
            },
          ],
        };
        host.shared.set("keep.daemonPeers", [
          { name: "gpu-box", core_id: "core-gpu", state: "needs_login", protocol_mismatch: false },
        ]);
        core.mutateState((d) => {
          d.machines = [{ name: "gpu-box", target: "gpu-box" }];
          d.projects = {
            "local::/Users/tester/app": {
              key: "local::/Users/tester/app",
              name: "App",
              folder: "/Users/tester/app",
              machine: null,
              persisted: true,
            },
            "gpu-box::/srv/app": {
              key: "gpu-box::/srv/app",
              name: "App",
              folder: "/srv/app",
              machine: "gpu-box",
              persisted: true,
            },
          };
          d.gitCache = {
            "local::/Users/tester/app": {
              isGit: true,
              branch: "main",
              root: "/Users/tester/app",
              commonDir: "/Users/tester/app/.git",
              repoIdentity: "github.com/acme/app",
            },
            "gpu-box::/srv/app": {
              isGit: true,
              branch: "gpu-dev",
              root: "/srv/app",
              commonDir: "/srv/app/.git",
              repoIdentity: "github.com/acme/app",
            },
          };
          d.sessions = {
            "gpu-box/tb-arch": mkSessionView({
              id: "gpu-box/tb-arch",
              machine: "gpu-box",
              title: "Archived GPU Thread",
              shelf: "archived",
              archivedAt: Date.now() - 60000,
              snapshot: { machine: "gpu-box", agent: "codex", cwd: "/srv/app" },
            }),
          };
        });
        host.spaces = [
          {
            id: "sp-app",
            name: "App",
            folder: "/Users/tester/app",
            machine: null,
            active: true,
            tabs: [{ id: "tb-app", active: true }],
          },
        ];
        host.panes = [{ pane: "p-app", tab: "tb-app", terminal: "term-app", cwd: "/Users/tester/app" }];
        host.focused = { space: "sp-app", tab: "tb-app", pane: "p-app" };

        // 1. keep-project-home: Alt+W, agent popover + 1..6 shortcut, needs_login notice, >8 matching branches "+N more"
        const appProj = core.findUnifiedProjectByKey("local::/Users/tester/app");
        core.openProjectHome(appProj.projectId, { bindingKey: "gpu-box::/srv/app" });
        const { view: phView, cx: phCx } = mountView("keep-project-home", {});
        let phTree = phView.render(phCx);
        assert.ok(
          collectIds(phTree).includes("ph-offline-machines"),
          "needs_login host shows Open Machines CTA in Project Home"
        );
        assert.equal(
          nodeProps(findById(phTree, "ph-input-row")?.node)?.h,
          core.UI.modalBarH,
          "needs_login notice keeps the input row's height"
        );

        // Switch back to online local binding, open agent popover and press "2" (Codex) and "Alt+W"
        core.openProjectHome(appProj.projectId, { bindingKey: "local::/Users/tester/app" });
        phView.branchCache["local::/Users/tester/app"] = {
          branches: Array.from({ length: 26 }, (_, i) => ({
            kind: "local",
            name: `feat/b${i}`,
            ref: `refs/heads/feat/b${i}`,
          })),
          worktrees: [],
        };
        core.setInputFocusTracked(phView.branchInput, false);
        core.setInputFocusTracked(phView.titleInput, false);
        phView.branchInput.set_value("feat/");
        phView.render(phCx);
        await flushAsync();
        phTree = phView.render(phCx);
        const phAgentPopIds = collectIds(phTree);
        assert.ok(
          phAgentPopIds.includes("ph-chip-claude") &&
            phAgentPopIds.includes("ph-chip-codex") &&
            phAgentPopIds.includes("ph-chip-omo") &&
            phAgentPopIds.includes("ph-chip-shell") &&
            !phAgentPopIds.some((id) => /^ph-(ag-|chip-agy$|agent-)/.test(id)),
          "Every choice is a chip, Shell included, and there is no menu"
        );
        const rootKd = nodeHandler(phTree, "keydown");
        assert.equal(typeof rootKd, "function");
        rootKd({ key: "2" }, phCx);
        assert.equal(phView.agent, "codex", "Number key 2 switches agent");
        const modeBefore = core.getRememberedWorktreeMode(null, "/Users/tester/app");
        rootKd({ key: "w", modifiers: { alt: true } }, phCx);
        assert.notEqual(
          core.getRememberedWorktreeMode(null, "/Users/tester/app"),
          modeBefore,
          "Alt+W toggles worktree/local mode"
        );
        phTree = phView.render(phCx);
        nodeHandler(phTree, "keydown")({ key: "w", modifiers: { alt: true } }, phCx);
        assert.equal(core.getRememberedWorktreeMode(null, "/Users/tester/app"), modeBefore, "Alt+W toggles back");
        core.setRememberedWorktreeMode(null, "/Users/tester/app", "worktree");
        phView.popover = "base";
        const moreBranchesTxt = collectText(phView.render(phCx)).join("\n");
        assert.ok(moreBranchesTxt.includes("+2"), "Branch matcher shows +N more indicator when > 24 branches match");

        // 1b. Native Popup anchoring, zoom-adjusted on_size_change, _popScrollIndexMap, outside-click guard, and non-collapsed v_flex rows
        phView.branchInput.set_value("");
        phView.branchCache["local::/Users/tester/app"].worktrees = [
          { path: "/Users/tester/app/.worktrees/wt-alpha", branch: "feat/wt-alpha" },
        ];
        phView.popover = null;
        phView._viewW = 328; // the agent control is a dropdown
        const baseWrapTree = phView.render(phCx);
        for (const wrapId of ["ph-pop-wrap-machine", "ph-agent-pop", "ph-pop-wrap-base", "ph-pop-wrap-worktrees"]) {
          const wrapNode = findById(baseWrapTree, wrapId).node;
          assert.equal(nodeTag(wrapNode), "Popup", `${wrapId} uses native gpui-base Popup`);
        }
        const allIdsNoLayers = collectIds(baseWrapTree);
        assert.ok(
          !allIdsNoLayers.some((id) => id.startsWith("ph-layer-") || id === "ph-popover-backdrop"),
          "Project Home must not render hardcoded ph-layer-* overlays or manual ph-popover-backdrop"
        );

        const savedZoom = host.settings.zoom;
        try {
          host.settings.zoom = 1.25;
          nodeHandler(baseWrapTree, "size_change")({ width: 1250, height: 1000 }, phCx);
          assert.equal(phView._viewW, 1000, "Project Home on_size_change divides width by settings().zoom");
          assert.equal(phView._viewH, 800, "Project Home on_size_change divides height by settings().zoom");
        } finally {
          host.settings.zoom = savedZoom;
        }

        // _popScrollIndexMap skips group headers and dividers in base popover
        phView.popover = "base";
        phView.popIdx = -1;
        phView.render(phCx);
        assert.ok(
          phView._popScrollIndexMap.length > 1 && phView._popScrollIndexMap[0] >= 1,
          `Base popover _popScrollIndexMap skips section header (got ${JSON.stringify(phView._popScrollIndexMap)})`
        );
        nodeHandler(phView.render(phCx), "keydown")({ key: "arrowdown" }, phCx);
        assert.equal(phView.popIdx, 0, "ArrowDown from -1 highlights index 0");
        assert.equal(
          phView.popScroll.scrollToCalls.at(-1),
          phView._popScrollIndexMap[0],
          "ArrowDown scrolls to mapped child index rather than raw popIdx"
        );

        phView._viewW = 328;
        // on_mouse_down_out closes same trigger without reopening on click, and switches cleanly to another trigger
        clickElement(phView.render(phCx), "ph-agent-toggle");
        assert.equal(phView.popover, "agent", "Clicking agent trigger opens agent popover");
        const agPopTree = phView.render(phCx);
        const agWrap = findById(agPopTree, "ph-agent-pop").node;
        const agContentWrap = nodeProps(agWrap)?.content;
        assert.equal(
          typeof nodeHandler(agContentWrap, "mousedown_out"),
          "function",
          "Popover content wires on_mouse_down_out"
        );
        nodeHandler(agContentWrap, "mousedown_out")({}, phCx);
        assert.equal(phView.popover, null, "on_mouse_down_out closes active popover");
        clickElement(phView.render(phCx), "ph-agent-toggle");
        assert.equal(phView.popover, null, "Clicking same trigger immediately after on_mouse_down_out does not reopen");
        nodeHandler(agContentWrap, "mousedown_out")({}, phCx);
        clickElement(phView.render(phCx), "ph-trigger-base");
        assert.equal(
          phView.popover,
          "base",
          "Clicking a different trigger after on_mouse_down_out opens it immediately"
        );

        // A picker opens on the value in use, so Enter changes nothing by itself.
        phView.popover = null;
        phView.agent = "codex";
        core.setInputFocusTracked(phView.branchInput, false);
        core.setInputFocusTracked(phView.titleInput, false);
        clickElement(phView.render(phCx), "ph-agent-toggle");
        nodeHandler(phView.render(phCx), "keydown")({ key: "enter" }, phCx);
        assert.equal(phView.agent, "codex", "Opening the agent menu and pressing Enter keeps the agent");
        assert.equal(phView.popover, null);

        phView.close?.();
        core.closeProjectHome();

        // 2. keep-settings: scope offline notice + local-prefs reset button
        const { view: setView, cx: setCx } = mountView("keep-settings", { tab: "general", overlay: "ov-set-23" });
        clickElement(setView.render(setCx), "set-reset-remembered-btn");
        setView.tab = "storage";
        setView.targetMachine = "gpu-box";
        const storageTree = setView.render(setCx);
        assert.ok(
          collectIds(storageTree).includes("set-scope-offline-notice"),
          "Settings shows offline scope notice for known offline machine"
        );
        setView.close?.();

        // 3. keep-details, keep-diff, keep-files: Project Home row & offline host indicators on knownOffline peer
        host.spaces[0].machine = "gpu-box";
        host.spaces[0].folder = "/srv/app";
        host.panes[0].cwd = "/srv/app";
        host.panes[0].machine = "gpu-box";
        host.layout.children.find((ch) => ch.id === "panel").hidden = false;

        host.layout.children.find((ch) => ch.id === "panel").children[0].active = "details";
        const { view: dtView, cx: dtCx } = mountView("keep-details", {});
        const dtTree = dtView.render(dtCx);
        assert.ok(collectIds(dtTree).includes("dt-open-ph"), "Details renders Project Home action row");
        assert.ok(collectText(dtTree).join("\n").includes(core.t("details.offlineNote")), "Details notes offline host");
        dtView.close?.();

        host.layout.children.find((ch) => ch.id === "panel").children[0].active = "diff";
        const { view: dfView, cx: dfCx } = mountView("keep-diff", {});
        dfView.machine = "gpu-box";
        dfView.cwd = "/srv/app";
        const dfTree = dfView.render(dfCx);
        assert.ok(
          collectIds(dfTree).includes("diff-offline-notice"),
          "Diff shows offline notice with Machines CTA for known offline host"
        );
        dfView.close?.();

        host.layout.children.find((ch) => ch.id === "panel").children[0].active = "files";
        const { view: flView, cx: flCx } = mountView("keep-files", {});
        flView.machine = "gpu-box";
        flView.cwd = "/srv/app";
        const flTree = flView.render(flCx);
        await flushAsync();
        assert.ok(
          collectIds(flTree).includes("files-offline-notice"),
          "Files shows offline notice banner for known offline host"
        );
        const { view: fvOff } = mountView("keep-file-viewer", { slot: "right" });
        await fvOff.loadDoc("primary", {
          path: "/srv/app/a.ts",
          name: "a.ts",
          machine: "gpu-box",
          line: null,
          column: null,
          revealNonce: 0,
          preview: false,
        });
        assert.ok(
          fvOff.primaryDoc.error && fvOff.editorState === null,
          "keep-file-viewer refuses offline remote reads cleanly"
        );
        fvOff.close?.();
        flView.close?.();

        // 4. keep-prs: unique IDs when two repos share same PR #1 & repo-filtered Settle
        host.spaces[0].machine = null;
        host.spaces[0].folder = "/Users/tester/app";
        host.rpcHandler = async () => ({
          prs: [
            {
              number: 1,
              title: "Repo One PR",
              state: "OPEN",
              url: "https://github.com/acme/one/pull/1",
              headRefName: "feat/1",
              updatedAt: new Date().toISOString(),
              repoIdentity: "github.com/acme/one",
            },
            {
              number: 1,
              title: "Repo Two PR",
              state: "OPEN",
              url: "https://github.com/acme/two/pull/1",
              headRefName: "feat/1",
              updatedAt: new Date().toISOString(),
              repoIdentity: "github.com/acme/two",
            },
          ],
        });
        const { view: prsView, cx: prsCx } = mountView("keep-prs", { projectId: appProj.projectId });
        await flushAsync();
        const prsTree = prsView.render(prsCx);
        assert.ok(
          collectIds(prsTree).includes("pr-open-0-1") && collectIds(prsTree).includes("pr-open-1-1"),
          "Duplicate PR numbers across repos get unique element IDs"
        );
        const prsScope = `${core.t("prs.title")} · ${appProj.name}`;
        assert.ok(collectText(prsTree).includes(prsScope), "the title names the project it lists");
        prsView.close?.();

        // 5. ScrollHandle clean release on keep-project-filter & keep-new-project & keep-new-thread
        for (const modName of ["keep-project-filter", "keep-new-project", "keep-new-thread"]) {
          const { view, cx } = mountView(modName, {});
          view.render(cx);
          view.close?.();
        }

        // 6. The Project Home thread list shows real agent icons (not terminal >_ fallback) + 3U2 untitled branch promotion
        host.spaces = [
          {
            id: "sp-ph-u2",
            name: "app",
            folder: "/Users/tester/app",
            machine: null,
            tabs: [
              { id: "tb-ph-agy", index: 1, name: "", active: true },
              { id: "tb-ph-br", index: 2, name: "", active: false },
            ],
          },
        ];
        host.panes = [
          { pane: "p-ph-1", tab: "tb-ph-agy", terminal: "t-ph-1", cwd: "/Users/tester/app" },
          { pane: "p-ph-2", tab: "tb-ph-br", terminal: "t-ph-2", cwd: "/Users/tester/app-wt" },
        ];
        host.terminals = [
          { address: "t-ph-1", program: "agy", agent: "agy", status: "working", cwd: "/Users/tester/app" },
          { address: "t-ph-2", program: "claude", agent: "claude", status: "idle", cwd: "/Users/tester/app-wt" },
        ];
        core.mutateState((d) => {
          d.projects = {
            "local::/Users/tester/app": {
              key: "local::/Users/tester/app",
              folder: "/Users/tester/app",
              name: "app",
              machine: null,
              persisted: true,
              color: "#2563eb",
            },
          };
          d.gitCache = {
            "local::/Users/tester/app": { isGit: true, branch: "main", root: "/Users/tester/app" },
            "local::/Users/tester/app-wt": {
              isGit: true,
              branch: "feat/oauth-refresh",
              root: "/Users/tester/app",
              isWorktree: true,
            },
          };
          d.sessions = {
            "tb-ph-agy": mkSessionView({
              id: "tb-ph-agy",
              spaceId: "sp-ph-u2",
              jsonlTitle: "Agy Real Session",
              title: "Agy Real Session",
            }),
            "tb-ph-br": mkSessionView({ id: "tb-ph-br", spaceId: "sp-ph-u2", lastKnownAgent: "claude" }),
          };
        });
        const phU2Proj = core.findUnifiedProjectByKey("local::/Users/tester/app");
        core.openProjectHome(phU2Proj.projectId, { bindingKey: "local::/Users/tester/app" });
        const { view: phU2View, cx: phU2Cx } = mountView("keep-project-home", {});
        phU2View.render(phU2Cx);
        const phU2Tree = phU2View.render(phU2Cx);
        const phU2Text = collectText(phU2Tree).join(" | ");
        assert.ok(phU2Text.includes("Agy Real Session"), "Project Home displays agy jsonlTitle");
        assert.ok(phU2Text.includes("feat/oauth-refresh"), "Project Home promotes meaningful branch");
        assert.ok(
          phU2Text.includes("Untitled · Claude Code") || phU2Text.includes("제목 없음 · Claude Code"),
          "Project Home shows untitled agent sublabel for promoted branch"
        );
        const agyRowNode = findById(phU2Tree, "ph-th-tb-ph-agy");
        const agyRowSerialized = JSON.stringify(agyRowNode.node);
        assert.ok(
          agyRowSerialized.includes("harness-antigravity.png"),
          "Project Home uses cls.agentKind to render Antigravity icon instead of terminal.svg"
        );
        assert.ok(
          !agyRowSerialized.includes("terminal.svg"),
          "Project Home agy row must not fall back to generic terminal.svg"
        );

        // Verify Project Home thread grouping order, arrow keys, and zero flex_1 children inside v_flex
        host.spaces = [
          {
            id: "sp-ph-grp",
            name: "app",
            folder: "/Users/tester/app",
            machine: null,
            tabs: [
              { id: "tb-g-dormant", index: 1, name: "Dormant Settled", settled: true, active: false },
              { id: "tb-g-active", index: 2, name: "Active Idle", active: false },
              { id: "tb-g-working", index: 3, name: "Working Agent", active: false },
              { id: "tb-g-attn", index: 4, name: "Needs Approval", active: true },
            ],
          },
        ];
        host.panes = [
          { pane: "p-g-1", tab: "tb-g-dormant", terminal: null, mod: "keep-dormant" },
          { pane: "p-g-2", tab: "tb-g-active", terminal: "t-g-2", cwd: "/Users/tester/app" },
          { pane: "p-g-3", tab: "tb-g-working", terminal: "t-g-3", cwd: "/Users/tester/app" },
          { pane: "p-g-4", tab: "tb-g-attn", terminal: "t-g-4", cwd: "/Users/tester/app" },
        ];
        host.terminals = [
          { address: "t-g-2", program: "claude", agent: "claude", status: "idle", cwd: "/Users/tester/app" },
          { address: "t-g-3", program: "codex", agent: "codex", status: "working", cwd: "/Users/tester/app" },
          { address: "t-g-4", program: "claude", agent: "claude", status: "blocked", cwd: "/Users/tester/app" },
        ];
        core.mutateState((d) => {
          d.sessions = {
            "tb-g-dormant": mkSessionView({
              id: "tb-g-dormant",
              spaceId: "sp-ph-grp",
              settled: true,
              title: "Dormant Settled",
              lastKnownAgent: "claude",
            }),
            "tb-g-active": mkSessionView({
              id: "tb-g-active",
              spaceId: "sp-ph-grp",
              title: "Active Idle",
              lastActivityAt: 1000,
            }),
            "tb-g-working": mkSessionView({
              id: "tb-g-working",
              spaceId: "sp-ph-grp",
              title: "Working Agent",
              ownActivity: "working",
              lastActivityAt: 2000,
            }),
            "tb-g-attn": mkSessionView({
              id: "tb-g-attn",
              spaceId: "sp-ph-grp",
              title: "Needs Approval",
              ownActivity: "pending_approval",
              lastActivityAt: 500,
            }),
          };
        });
        const grpBuckets = phU2View.projectThreadBuckets(phU2Proj);
        const grpOrderIds = [...phU2View.groupThreadRows(grpBuckets.all).map((g) => g.id)];
        assert.deepEqual(grpOrderIds, ["attn", "threads", "settled"], "Threads group in the sidebar's order");
        assert.equal(grpBuckets.all.find((r) => r.tabId === "tb-g-working").view.badge?.id, "working");
        assert.ok(!collectIds(phU2View.render(phU2Cx)).includes("ph-shares-changes"), "A clean checkout has no mark");
        const setDirty = (dirty) =>
          core.mutateState((d) => {
            d.gitCache["local::/Users/tester/app"].dirty = dirty;
          });
        setDirty(true);
        assert.ok(
          collectText(findById(phU2View.render(phU2Cx), "ph-shares-changes").node).includes(
            core.t("newThread.sharesChanges")
          ),
          "The current checkout says its uncommitted changes are shared"
        );
        const threadsAfter = (edit) => {
          core.mutateState((d) => {
            edit(d.sessions["tb-g-active"]);
          });
          const rows = phU2View.projectThreadBuckets(phU2Proj).all;
          return Array.from(rows.filter((r) => !r.settled && r.urgency === 0).map((r) => r.tabId));
        };
        const later = (s) => Object.assign(s, { lastActivityAt: 9000, unread: true });
        assert.deepEqual(threadsAfter(later), ["tb-g-working", "tb-g-active"], "Working comes before a newer result");
        const pin = (s) => Object.assign(s, { shelf: "pinned", pinnedAt: 1 });
        assert.deepEqual(threadsAfter(pin), ["tb-g-active", "tb-g-working"], "Pinned comes first");
        const pinIds = collectIds(phU2View.render(phU2Cx)).filter((id) => id.startsWith("ph-th-pin-"));
        assert.deepEqual(pinIds, ["ph-th-pin-tb-g-active"], "Only the pinned row has the mark");
        threadsAfter((s) => Object.assign(s, { shelf: "active", pinnedAt: null, unread: false, lastActivityAt: 1000 }));
        core.setRememberedWorktreeMode(null, "/Users/tester/app", "worktree");
        assert.ok(!collectIds(phU2View.render(phU2Cx)).includes("ph-shares-changes"), "A worktree shares nothing");
        core.setRememberedWorktreeMode(null, "/Users/tester/app", "local");
        setDirty(false);
        const grpTree = phU2View.render(phU2Cx);
        const thScrollNode = findById(grpTree, "ph-page").node;
        const thRowOrder = [];
        walkTree(thScrollNode, (n) => {
          if (typeof nodeId(n) === "string" && nodeId(n).startsWith("ph-th-tb-g-")) {
            thRowOrder.push(nodeId(n).replace("ph-th-", ""));
          }
          if (nodeTag(n) === "v_flex") {
            for (const ch of nodeChildren(n) || []) {
              if (nodeTag(ch) === "div" && "flex_1" in (nodeProps(ch) || {})) {
                throw new Error(
                  "v_flex must not contain a direct div().flex_1() child (collapses vertical text height)"
                );
              }
            }
          }
        });
        assert.deepEqual(
          thRowOrder,
          ["tb-g-attn", "tb-g-working", "tb-g-active", "tb-g-dormant"],
          "Thread rows render in group order"
        );
        host.runs.length = 0;
        for (const key of ["down", "down", "enter"]) {
          nodeHandler(phU2View.render(phU2Cx), "keydown")({ key }, phU2Cx);
        }
        assert.ok(
          host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "tb-g-working"),
          "Down, Down, Enter opens the second thread instead of starting a new one"
        );
        core.openProjectHome(phU2Proj.projectId, { bindingKey: "local::/Users/tester/app" });

        // 6b. Worktree tab cwd preservation (cls.cwd || sp.folder) matches live status in worktrees popover,
        // and overflowing scrollable popovers apply explicit .h(scrollMaxH) + .overflow_hidden()
        host.spaces[0].tabs.push({ id: "tb-g-wt", index: 5, name: "Worktree Live", active: false });
        host.panes.push({
          pane: "p-g-wt",
          tab: "tb-g-wt",
          terminal: "t-g-wt",
          cwd: "/Users/tester/app/.worktrees/wt-live",
        });
        host.terminals.push({
          address: "t-g-wt",
          program: "codex",
          agent: "codex",
          status: "working",
          cwd: "/Users/tester/app/.worktrees/wt-live",
        });
        core.mutateState((d) => {
          d.sessions["tb-g-wt"] = mkSessionView({
            id: "tb-g-wt",
            spaceId: "sp-ph-grp",
            title: "Worktree Live",
            ownActivity: "working",
            lastActivityAt: 3000,
          });
        });
        const wtBuckets = phU2View.projectThreadBuckets(phU2Proj);
        const wtThreadRow = wtBuckets.all.find((r) => r.tabId === "tb-g-wt");
        assert.equal(
          wtThreadRow?.folder,
          "/Users/tester/app/.worktrees/wt-live",
          "projectThreadBuckets preserves pane cls.cwd as row folder instead of space folder"
        );
        phU2View.branchCache["local::/Users/tester/app"] = {
          isGit: true,
          branches: ["main", "feat/wt-live", "feat/a", "feat/b", "feat/c", "feat/d", "feat/e", "feat/f"].map(
            (name) => ({
              name,
              ref: `refs/heads/${name}`,
              kind: "local",
              shortName: name,
            })
          ),
          worktrees: [{ path: "/Users/tester/app/.worktrees/wt-live", branch: "feat/wt-live" }],
        };
        phU2View.popover = "worktrees";
        const wtPopTree = phU2View.render(phU2Cx);
        const wtPopContent = nodeProps(findById(wtPopTree, "ph-pop-wrap-worktrees").node)?.content;
        const wtLiveNode = findById(wtPopContent, "ph-wt-feat/wt-live").node;
        assert.ok(
          collectText(wtLiveNode).join(" ").includes(core.t("badge.working")),
          "Worktrees popover matches live working status using cls.cwd path"
        );

        // Explicit height .h(scrollMaxH) for short-viewport launcher popovers
        const prevPinsShort = core.getSettings().pinnedAgentsByMachine;
        const prevSeenShort = core.getSettings().seenInstalledAgentsByMachine;
        core.updateSettings({ pinnedAgentsByMachine: {}, seenInstalledAgentsByMachine: {} });
        phU2View.agentEntries = core.resolveMachineAgentCatalog(
          null,
          [
            { name: "claude", installed: true },
            { name: "codex", installed: true },
            { name: "agy", installed: true },
            { name: "omp", installed: true },
            { name: "omo", installed: true },
            { name: "goose", installed: true, run: ["goose"] },
          ],
          []
        );
        phU2View.agentsProbed = true;
        phU2View._viewW = 400; // the agent control is a dropdown
        phU2View._viewH = 353; // 152px are left under the launch bar, less Shell or the fetch row
        phU2View.popover = "agent";
        const shortAgTree = phU2View.render(phU2Cx);
        const shortAgContent = nodeProps(findById(shortAgTree, "ph-agent-pop").node)?.content;
        const shortAgScroll = findById(shortAgContent, "ph-pop-agent-scroll").node;
        assert.equal(nodeProps(shortAgScroll)?.h, 111, "Short-viewport agent popover scrolls inside the pane");
        assert.ok("overflow_y_scroll" in (nodeProps(shortAgScroll) || {}), "Agent menu scrolls");
        core.updateSettings({
          pinnedAgentsByMachine: prevPinsShort || {},
          seenInstalledAgentsByMachine: prevSeenShort || {},
        });

        core.setRememberedWorktreeMode(null, "/Users/tester/app", "worktree");
        phU2View.popover = "base";
        const shortBaseTree = phU2View.render(phU2Cx);
        const shortBaseContent = nodeProps(findById(shortBaseTree, "ph-pop-wrap-base").node)?.content;
        const shortBaseScroll = findById(shortBaseContent, "ph-pop-base-scroll").node;
        assert.ok(shortBaseScroll, "Worktree mode short-viewport renders ph-pop-base-scroll");
        assert.equal(nodeProps(shortBaseScroll)?.h, 111, "Short-viewport base popover scrolls inside the pane");
        assert.ok("overflow_y_scroll" in (nodeProps(shortBaseScroll) || {}), "Base picker scrolls");

        for (let i = 0; i < 20; i++) {
          const tid = `tb-g-extra-${i}`;
          host.spaces[0].tabs.push({ id: tid, index: 10 + i, name: `Extra ${i}`, active: false });
          host.panes.push({ pane: `p-g-extra-${i}`, tab: tid, terminal: `t-g-extra-${i}`, cwd: "/Users/tester/app" });
          host.terminals.push({
            address: `t-g-extra-${i}`,
            program: "claude",
            agent: "claude",
            status: "idle",
            cwd: "/Users/tester/app",
          });
        }
        phU2View.popover = null;
        const extraRows = () =>
          collectIds(phU2View.render(phU2Cx)).filter((id) => id.startsWith("ph-th-tb-g-extra-")).length;
        const firstRows = extraRows();
        assert.ok(firstRows < 20, "A long group starts with its first rows");
        clickElement(phU2View.render(phU2Cx), "ph-th-more-threads");
        assert.ok(extraRows() > firstRows, "Show more adds rows");
        clickElement(phU2View.render(phU2Cx), "ph-th-more-threads");
        assert.equal(extraRows(), 20, "Show more reaches the last row");

        phU2View.close?.();

        // 7. Topic A (1C) cross-machine provenance, separate mode, tilde alreadyBound, no Tier-3 name collision & Context Menu 2B custom icon picker
        core.mutateState((d) => {
          d.projects = {
            "gpu-box::/srv/homelab": {
              key: "gpu-box::/srv/homelab",
              folder: "/srv/homelab",
              machine: "gpu-box",
              name: "homelab",
              color: "#2563eb",
              icon: "server",
              persisted: true,
            },
            "gpu-box::/srv/backend": {
              key: "gpu-box::/srv/backend",
              folder: "/srv/backend",
              machine: "gpu-box",
              name: "acme-api",
              color: "#16a34a",
              persisted: true,
            },
            "local::/Users/tester/other-folder-repo": {
              key: "local::/Users/tester/other-folder-repo",
              folder: "/Users/tester/other-folder-repo",
              machine: null,
              name: "other-copy",
              color: "#9333ea",
              persisted: true,
            },
            "local::/Users/tester/projects/already-added": {
              key: "local::/Users/tester/projects/already-added",
              folder: "/Users/tester/projects/already-added",
              machine: null,
              name: "already-added",
              persisted: true,
            },
            "gpu-box::/srv/same-name-different-repo": {
              key: "gpu-box::/srv/same-name-different-repo",
              folder: "/srv/same-name-different-repo",
              machine: "gpu-box",
              name: "homelab-clone",
              persisted: true,
            },
          };
          d.gitCache = {
            "gpu-box::/srv/homelab": {
              isGit: true,
              branch: "master",
              root: "/srv/homelab",
              repoIdentity: "github.com/acme/homelab",
            },
            "gpu-box::/srv/backend": {
              isGit: true,
              branch: "main",
              root: "/srv/backend",
              repoIdentity: "github.com/acme/backend-svc",
            },
            "local::/Users/tester/other-folder-repo": {
              isGit: true,
              branch: "main",
              root: "/Users/tester/other-folder-repo",
              repoIdentity: "github.com/acme/monorepo",
            },
            "gpu-box::/srv/same-name-different-repo": {
              isGit: true,
              branch: "main",
              root: "/srv/same-name-different-repo",
              repoIdentity: "github.com/other/completely-unrelated",
            },
          };
        });
        core.updateSettings({ sidebarProjectGroupingMode: "repository" });
        const { view: np1cView, cx: np1cCx } = mountView("keep-new-project", { machine: null });
        np1cView.discoveredRepos = [
          {
            name: "homelab",
            path: "/Users/tester/projects/homelab",
            displayPath: "~/projects/homelab",
            branch: "master",
            repoIdentity: "github.com/acme/homelab",
          },
          {
            name: "backend-svc",
            path: "/Users/tester/projects/backend-svc",
            displayPath: "~/projects/backend-svc",
            branch: "feat/v2",
            repoIdentity: "github.com/acme/backend-svc",
          },
          {
            name: "monorepo-2",
            path: "/Users/tester/projects/monorepo-2",
            displayPath: "~/projects/monorepo-2",
            branch: "main",
            repoIdentity: "github.com/acme/monorepo",
          },
          {
            name: "homelab-clone",
            path: "/Users/tester/projects/homelab-clone",
            displayPath: "~/projects/homelab-clone",
            branch: "main",
            repoIdentity: "github.com/acme/homelab-clone-own",
          },
        ];
        np1cView.selectedIdx = 0;
        const np1cTree0 = np1cView.render(np1cCx);
        const np1cTxt0 = collectText(np1cTree0).join(" | ");
        assert.ok(np1cTxt0.includes("gpu-box"), "1C row 0 displays remote host gpu-box");
        assert.ok(
          np1cTxt0.includes("함께 묶임") || np1cTxt0.includes("grouped"),
          "1C row 0 shows quiet grouped provenance"
        );
        assert.ok(
          np1cTxt0.includes("연결 추가") || np1cTxt0.includes("Link & add"),
          "1C contextual footer CTA says Link & add on grouped match"
        );
        assert.ok(np1cTxt0.includes("acme-api"), "1C row 1 shows differing unified project name acme-api");
        assert.ok(
          np1cTxt0.includes(core.t("newProject.onOtherFolderMerged")),
          "1C row 2 shows same-host other-folder grouped provenance"
        );
        // Row 3 ('homelab-clone') has different repoIdentity -> MUST NOT match Tier-3 plain name!
        const npRow3Text = collectText(findById(np1cTree0, "np-repo-3")?.node).join(" | ");
        assert.ok(
          !npRow3Text.includes("gpu-box") && !npRow3Text.includes("묶임") && !npRow3Text.includes("grouped"),
          "Tier-3 plain name fallback is removed; unrelated repo shows no link provenance"
        );
        // Switching grouping mode to separate updates provenance to separate and CTA to + Add
        core.updateSettings({ sidebarProjectGroupingMode: "separate" });
        const np1cSepText = collectText(np1cView.render(np1cCx)).join(" | ");
        assert.ok(
          np1cSepText.includes("개별 추가") || np1cSepText.includes("separate"),
          "1C respects separate grouping mode"
        );
        assert.ok(
          !np1cSepText.includes("연결 추가") && !np1cSepText.includes("Link & add"),
          "Separate mode footer CTA stays + Add instead of Link & add"
        );
        core.updateSettings({ sidebarProjectGroupingMode: "repository" });

        // Tilde path matches alreadyBound & turns CTA into Open project home
        np1cView.query = "~/projects/already-added";
        const npAlreadyText = collectText(np1cView.render(np1cCx)).join(" | ");
        assert.ok(
          npAlreadyText.includes("이미 추가됨") || npAlreadyText.includes("Already added"),
          "Tilde path expands home for alreadyBound detection"
        );
        assert.ok(
          npAlreadyText.includes(core.t("projectHome.openTip")),
          "alreadyBound row switches footer CTA to Open project home"
        );
        np1cView.close?.();

        // Context menu custom Lucide icon picker & reset to Auto
        const { view: cmIconView, cx: cmIconCx } = mountView("keep-context-menu", {
          mode: "project",
          projectKey: "gpu-box::/srv/homelab",
          projectName: "homelab",
          folder: "/srv/homelab",
          machine: "gpu-box",
        });
        const cmIconTree0 = cmIconView.render(cmIconCx);
        clickElement(cmIconTree0, "cm-proj-icon-terminal");
        assert.equal(
          core.getState().projects["gpu-box::/srv/homelab"]?.icon,
          "terminal",
          "keep-context-menu sets custom Lucide icon"
        );
        clickElement(cmIconView.render(cmIconCx), "cm-proj-icon-auto");
        assert.equal(
          core.getState().projects["gpu-box::/srv/homelab"]?.icon,
          null,
          "cm-proj-icon-auto resets custom Lucide icon to null"
        );
        cmIconView.close?.();

        // 2B renderProjectIcon tree tests: custom Lucide plate, deterministic 2x2 Bauhaus sigil, and verified local favicon image()
        core.clearFaviconCache();
        const customSvgNode = core.renderProjectIcon("homelab", {
          size: 16,
          color: "#2563eb",
          icon: "server",
          faviconPath: "keep-favicons/nonexistent.svg",
          seed: "github.com/acme/homelab",
        });
        assert.ok(
          JSON.stringify(customSvgNode).includes("server.svg"),
          "renderProjectIcon renders custom Lucide plate and ignores missing favicon"
        );
        const sig1 = core.renderProjectIcon("alpha", { size: 16, seed: "github.com/acme/alpha" });
        const sig1Dup = core.renderProjectIcon("alpha", { size: 16, seed: "github.com/acme/alpha" });
        const sig2 = core.renderProjectIcon("beta", { size: 16, seed: "github.com/acme/beta" });
        assert.ok(JSON.stringify(sig1).includes("sigil-"), "fallback renders bundled symmetric sigil SVG");
        assert.equal(
          JSON.stringify(sig1),
          JSON.stringify(sig1Dup),
          "Symmetric vector sigil tree is deterministic per seed"
        );
        assert.notEqual(JSON.stringify(sig1), JSON.stringify(sig2), "Symmetric vector sigil differs across seeds");

        assert.equal(
          core.classifySvgPlateMode(
            '<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="#ffffff"/><path d="M0 0"/></svg>'
          ),
          "self"
        );
        assert.equal(
          core.classifySvgPlateMode(
            '<svg viewBox="0 0 16 16"><style>@media (prefers-color-scheme: dark){.ink{fill:#fff}}</style><path class="ink" fill="#18191c"/></svg>'
          ),
          "light-plate"
        );
        assert.equal(
          core.classifySvgPlateMode(
            '<svg viewBox="0 0 16 16"><style>@media (prefers-color-scheme: dark){.a{fill:#fff}.b{stroke:#eee}}</style><path class="a" fill="#18191c"/></svg>'
          ),
          "light-plate"
        );
        assert.equal(
          core.classifySvgPlateMode('<svg viewBox="0 0 16 16"><rect fill="#fafafa" width="16" height="2"/></svg>'),
          "dark-plate"
        );
        assert.equal(
          core.classifySvgPlateMode('<svg viewBox="0 0 16 16"><rect fill="#fafafa" width="10" height="4"/></svg>'),
          "dark-plate"
        );
        assert.equal(
          core.classifySvgPlateMode('<svg viewBox="0 0 16 16"><path fill="#E77B35" d="M0 0"/></svg>'),
          "mid-plate"
        );
        const negPlate = core.deriveProjectPlateColors(null, -5, true);
        assert.ok(negPlate.plateBg.startsWith("#") && negPlate.ink.startsWith("#"));

        const tmpFavUiApp = fs.mkdtempSync(path.join(os.tmpdir(), "keep-fav-ui-"));
        const prevUiAppHome = host.appHome;
        try {
          host.appHome = tmpFavUiApp;
          fs.mkdirSync(path.join(tmpFavUiApp, "keep-favicons"), { recursive: true });
          fs.writeFileSync(path.join(tmpFavUiApp, "keep-favicons", "ui1234.svg"), "<svg/>");
          core.clearFaviconCache();
          const firstPass = core.renderProjectIcon("real-fav", { size: 16, faviconPath: "keep-favicons/ui1234.svg" });
          assert.ok(
            !JSON.stringify(firstPass).includes("ui1234.svg"),
            "Unverified favicon falls back to Bauhaus instead of blank image box"
          );
          await flushAsync();
          for (let i = 0; i < 100; i++) {
            await new Promise((r) => setTimeout(r, 15));
            await flushAsync();
            if (
              JSON.stringify(
                core.renderProjectIcon("real-fav", { size: 16, faviconPath: "keep-favicons/ui1234.svg" })
              ).includes("keep-favicons/ui1234.svg")
            ) {
              break;
            }
          }
          const readyPass = core.renderProjectIcon("real-fav", { size: 16, faviconPath: "keep-favicons/ui1234.svg" });
          assert.ok(
            JSON.stringify(readyPass).includes("keep-favicons/ui1234.svg"),
            "Verified local favicon renders image() element after async exists check"
          );
        } finally {
          host.appHome = prevUiAppHome;
          core.clearFaviconCache();
          fs.rmSync(tmpFavUiApp, { recursive: true, force: true });
        }

        console.log(
          "PASS (23): Project Home keyboard/health/branches, Settings scope/reset, Details/Diff/Files offline notices, PRs dedupe IDs & ScrollHandle release"
        );
      } finally {
        core.closeProjectHome();
        core.stopDaemonSync({ disconnect: true });
        await core.releaseTransientRpcClient().catch(() => {});
        host.wsMockActive = origWs;
        host.rpcHandler = origRpc;
        host.spaces = savedSpaces;
        host.panes = savedPanes;
        host.terminals = savedTerminals;
        host.focused = savedFocused;
        host.layout = savedLayout;
        if (savedPeers === undefined) host.shared.delete("keep.daemonPeers");
        else host.shared.set("keep.daemonPeers", savedPeers);
        core.updateSettings(savedSettings);
        core.mutateState((d) => {
          Object.assign(d, savedState);
        });
      }
    }
  });

  test("24: overlays keep their own props while props() answers for another mod during ui act, non-stale reuse & non-firing inputs", async () => {
    const drv = createUiDriver({
      qaBridge: true,
      enableUiBridge: true,
      foreignPropsDuringAct: true,
      nonFiringInputs: true,
    });
    activeDrv = drv;
    drv.seedWorkspace();

    // 1. keep-settings: set-close-btn closes overlay while props() answers for another mod
    {
      const m = await drv.mountReady("keep-settings", { overlay: "ov-set-null", tab: "display" });
      m.render();
      const closeRes = await m.act({ id: "set-close-btn", action: "click" });
      assert.equal(closeRes.ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-set-null"), "keep-settings closes its own overlay");
    }

    // 2. keep-confirm: confirm-ok executes action and closes overlay, and overlay reuse updates cached props
    {
      const m = await drv.mountReady("keep-confirm", {
        overlay: "ov-confirm-1",
        destructive: false,
        title: "Confirm 1",
        action: { type: "archive", tabId: "tb1" },
      });
      m.render();
      // Simulate overlay reuse with updated props before act (with another mod's props during act)
      drv.setProps({
        overlay: "ov-confirm-2",
        destructive: false,
        title: "Confirm 2",
        action: { type: "archive", tabId: "tb2" },
      });
      m.render();
      const okRes = await m.act({ id: "confirm-ok", action: "click" });
      assert.equal(okRes.ok, true);
      await drv.flushAsync();
      assert.equal(drv.host.closedOverlays.includes("ov-confirm-1"), false, "stale overlay id not closed after reuse");
      assert.ok(drv.host.closedOverlays.includes("ov-confirm-2"), "keep-confirm uses refreshed live props after reuse");
    }

    // 3. keep-context-menu: cm-rename-* works under another mod's props and commits rename
    {
      const m = await drv.mountReady("keep-context-menu", {
        overlay: "ov-cm-null",
        tabId: "tb1",
        spaceId: "sp1",
        triggerId: "hdr-more",
      });
      m.render();
      const snap = await m.snapshot();
      const renameNode = snap.nodes.find((n) => n.id.startsWith("cm-rename-"));
      assert.ok(renameNode, "keep-context-menu snapshot includes cm-rename-* node");
      const renameClick = await m.act({ id: renameNode.id, action: "click" });
      assert.equal(renameClick.ok, true);
      assert.equal(m.view._threadRenameActive, true, "cm-rename-* activates thread rename under another mod's props");
      m.render();
      const renameSnap = await m.snapshot();
      assert.ok(
        renameSnap.nodes.some((n) => n.id === "cm-thread-rename-bar"),
        "cm-thread-rename-bar mounted"
      );
      assert.equal(
        (await m.act({ id: "cm-thread-rename-bar", action: "type", text: "Renamed Thread", replace: true })).ok,
        true
      );
      assert.equal((await m.act({ id: "cm-thread-rename-ok", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-cm-null"), "commitThreadRename closes cached overlay");
    }

    // 4. Non-firing MockInputState: np-query-bar, snz-custom-bar, nt-search-bar update via onInputChange
    {
      const np = await drv.mountReady("keep-new-project", { overlay: "ov-np-nf" });
      np.render();
      assert.equal((await np.act({ id: "np-query-bar", action: "type", text: "alpha" })).ok, true);
      assert.equal(np.view.query, "alpha", "np-query-bar updates query once under non-firing MockInputState");
      assert.equal((await np.act({ id: "np-query-bar", action: "type", text: "alpha", replace: true })).ok, true);
      assert.equal(np.view.query, "alpha");
      assert.equal((await np.act({ id: "np-query-bar", action: "clear" })).ok, true);
      assert.equal(np.view.query, "");
      assert.equal((await np.act({ id: "np-close", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-np-nf"));

      const snz = await drv.mountReady("keep-snooze", { overlay: "ov-snz-nf", tabId: "tb1", triggerId: "hdr-snooze" });
      snz.render();
      assert.equal((await snz.act({ id: "snz-custom-bar", action: "type", text: "25m", replace: true })).ok, true);
      assert.equal(snz.view.customText, "25m", "snz-custom-bar updates customText under non-firing MockInputState");
      assert.equal((await snz.act({ id: "snz-custom-bar", action: "clear" })).ok, true);
      assert.equal(snz.view.customText, "");

      const nt = await drv.mountReady("keep-new-thread", { overlay: "ov-nt-nf" });
      nt.render();
      assert.equal((await nt.act({ id: "nt-search-bar", action: "type", text: "alpha" })).ok, true);
      assert.equal(nt.view.query, "alpha", "nt-search-bar updates query under non-firing MockInputState");
      assert.equal((await nt.act({ id: "nt-close", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-nt-nf"));
    }

    // Delete closes the menu before the confirmation opens, whatever props() says by then
    {
      const { host } = drv;
      const m = await drv.mountReady("keep-context-menu", {
        overlay: "ov-cm-delete",
        tabId: "tb1",
        spaceId: "sp1",
        triggerId: "row-cm-tb1",
      });
      m.render();
      const id = (await m.snapshot()).nodes.find((n) => n.id.startsWith("cm-delete-")).id;
      const opened = host.overlays.length;
      const push = host.overlays.push;
      let closedFirst = false;
      host.overlays.push = function (...specs) {
        closedFirst = host.closedOverlays.includes("ov-cm-delete");
        return push.apply(this, specs);
      };
      assert.equal((await m.act({ id, action: "click", allowConfirm: true })).ok, true);
      delete host.overlays.push;
      assert.equal(host.overlays.length, opened + 1, "the confirmation opens");
      assert.ok(closedFirst, "the menu is closed by then");
    }

    // 5. Remaining overlay mods close cleanly under another mod's props during ui act
    {
      const prs = await drv.mountReady("keep-prs", { overlay: "ov-prs-null" });
      prs.render();
      assert.equal((await prs.act({ id: "prs-close", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-prs-null"));

      const ho = await drv.mountReady("keep-handoff", { overlay: "ov-ho-null", tabId: "tb1" });
      ho.render();
      assert.equal((await ho.act({ id: "ho-close", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-ho-null"));

      const pf = await drv.mountReady("keep-project-filter", { overlay: "ov-pf-null" });
      pf.render();
      assert.equal((await pf.act({ id: "pf-all", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-pf-null"));

      drv.core.openFileInStage("tb1", { path: "/tmp/alpha/a.ts", name: "a.ts", machine: null });
      const fp = await drv.mountReady("keep-file-picker", { overlay: "ov-fp-null", tabId: "tb1", mode: "stage" });
      fp.render();
      assert.equal((await fp.act({ id: "fp-close-0", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-fp-null"));

      const arch = await drv.mountReady("keep-archive", { overlay: "ov-arch-1" });
      arch.render();
      drv.setProps({ overlay: "ov-arch-2" });
      arch.render();
      assert.equal((await arch.act({ id: "archive-close", action: "click" })).ok, true);
      assert.ok(drv.host.closedOverlays.includes("ov-arch-2"), "keep-archive refreshes overlay on reuse");
    }
  });
});
