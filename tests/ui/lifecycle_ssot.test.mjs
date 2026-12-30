import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeId, nodeProps, nodeTag, nodeTooltip } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Session SSOT v3, Toasts, Focus Retention, Lifecycle Delegation & Await-Children", () => {
  test("3b: Pillars 4-7, F-10..F-36, Toasts QA-01..09, Focus Retain 1A..1B-7 & Delegation 1E-ab", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      REPO_ROOT,
      host,
      makeCx,
      resetLayout,
      seedWorkspace,
      mkSessionView,
      patchSessionView,
      mountView,
      MockInputState,
      core,
      modClasses,
      walkTree,
      collectIds,
      findById,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // ---------------------------------------------------------------------------
    // 3b. Pillars 4–7 & Decisions #1A–#5A Verification (F-10..F-36)
    // ---------------------------------------------------------------------------
    {
      seedWorkspace();

      // F-10: Settled banner displays live status suffix
      core.mutateState((d) => {
        d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
          shelf: "settled",
          settledAt: Date.now() - 120_000,
          ownActivity: "pending_approval",
        });
      });
      host.panes[0].status = "blocked";
      host.terminals[0].status = "blocked";
      if (host.agents[0]) host.agents[0].status = "blocked";
      const { view: sbView, cx: sbCx } = mountView("keep-statusbar");
      const sbTxt = collectText(sbView.render(sbCx)).join(" ");
      assert.ok(
        sbTxt.includes(core.t("badge.pendingApproval")),
        `F-10: Settled statusbar notice renders live status suffix (got: ${sbTxt})`
      );
      sbView.close?.();
      core.mutateState((d) => {
        d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
          shelf: "active",
          settledAt: null,
          ownActivity: "idle",
        });
      });
      host.panes[0].status = "idle";
      host.terminals[0].status = "idle";
      if (host.agents[0]) host.agents[0].status = "idle";

      // F-19 (#3A), F-21, F-22: per-project cleanup overrides, read-only "never", set-delete-now disabled, & @peer baseline isolation
      const { view: setView, cx: setCx } = mountView("keep-settings", { tab: "automation", machine: "local" });
      core.updateSettings({
        unloadGraceSeconds: 33,
        worktreeCleanup: {
          mode: "off",
          worktreeOnDelete: false,
          worktreeOnMerge: false,
          worktreeSettledAfterDays: null,
          worktreeUnchanged: false,
          worktreeKeepWhen: "never",
        },
      });
      setView._lcSel = "cleanup";
      const setOffTree = setView.render(setCx);
      assert.equal(
        nodeHandler(findById(setOffTree, "set-delete-now")?.node, "click"),
        undefined,
        "F-21: set-delete-now disabled (no click handler) when global=off and no overrides active"
      );
      core.updateSettings({
        worktreeCleanup: {
          mode: "custom",
          worktreeOnDelete: false,
          worktreeOnMerge: false,
          worktreeSettledAfterDays: 7,
          worktreeUnchanged: false,
          worktreeKeepWhen: "never",
        },
      });
      setView._lcSel = "worktree";
      const setStIds = collectIds(setView.render(setCx));
      assert.ok(
        setStIds.includes("set-wc-keep-never") && setStIds.includes("set-wc-keep-uncommitted-changes"),
        "#3A (F-19): worktreeKeepWhen='never' shows the protection list with a safe level one click away"
      );
      setView.tab = "storage";
      const setStTxt = collectText(setView.render(setCx)).join(" ");
      assert.ok(
        setStTxt.includes(core.t("settings.cardProjectRulesTitle")),
        "#3A (F-19): Settings -> Storage renders per-project exceptions card"
      );

      // @peer settings baseline compares against DEFAULT_SETTINGS (10), never local (33)
      setView.targetMachine = "gpu-box";
      setView.tab = "memory";
      setView._lcSel = "sleep";
      const setRemMemTree = setView.render(setCx);
      assert.ok(
        collectIds(setRemMemTree).includes("set-mem-unload"),
        "F-22: settings switched to memory/automation tab for @peer"
      );
      assert.equal(
        findById(setRemMemTree, "set-mem-grace-reset")?.node ?? null,
        null,
        "F-22: unmodified @peer does NOT mark set-mem-grace modified when only local changed"
      );
      setView.close?.();
      core.updateSettings({ ...core.DEFAULT_SETTINGS });

      // F-26: Archived count excludes pending deletion tombstones across isolates (sidebar & settings)
      const prevWsArch = host.wsMockActive;
      const prevHandlerArch = host.rpcHandler;
      host.spaces[0].tabs.push({
        id: "tb-arch-del",
        index: 9,
        name: "Deleted Arch",
        named: true,
        archived: true,
        active: false,
        settled: true,
      });
      host.wsMockActive = true;
      host.rpcHandler = async (method) => {
        if (method === "state.snapshot") {
          return {
            local_core_id: "local-1",
            machines: {
              "local-1": {
                head_seq: 99,
                projects: {},
                sessions: {
                  "tb-arch-keep": mkSessionView({
                    id: "tb-arch-keep",
                    spaceId: "sp-x",
                    title: "Kept Arch",
                    shelf: "archived",
                    archivedAt: Date.now() - 1000,
                  }),
                },
                deleted_tabs: ["tb-arch-del"],
                settings: {},
              },
            },
            peers: [],
          };
        }
        return {};
      };
      core.startDaemonSync(makeCx());
      for (let i = 0; i < 20 && !core.getState().sessions["tb-arch-keep"]; i++) {
        await flushAsync();
        await flushAsync();
      }
      assert.equal(
        Boolean(host.shared.get("keep.pendingDeletedTabs")?.["tb-arch-del"]),
        true,
        "F-26: deleted_tabs mirrored into shared keep.pendingDeletedTabs across isolates"
      );
      core.mutateState((d) => {
        d.sessions["tb-arch-del"] = mkSessionView({
          id: "tb-arch-del",
          spaceId: "sp-x",
          title: "Deleted Arch",
          shelf: "archived",
          archivedAt: Date.now() - 1000,
        });
      });
      const { view: setArchView, cx: setArchCx } = mountView("keep-archive", {});
      const setArchTree = setArchView.render(setArchCx);
      const setArchIds = collectIds(setArchTree);
      const setArchTxt = collectText(setArchTree).join(" ");
      assert.ok(
        setArchIds.includes("archive-restore-tb-arch-keep") && !setArchIds.includes("archive-restore-tb-arch-del"),
        "F-26: archive dialog hides pending deletion tombstone"
      );
      assert.ok(
        setArchTxt.includes("Kept Arch") && !setArchTxt.includes("Deleted Arch"),
        "F-26: archive dialog renders only Kept Arch"
      );
      const { view: sbArchView, cx: sbArchCx } = mountView("keep-sidebar");
      sbArchView._modelCache = null;
      const sbArchTree = sbArchView.render(sbArchCx);
      const sbArchTip = drv.collectTooltips(sbArchTree).get("sb-footer-arch");
      assert.equal(
        sbArchTip,
        `${core.t("sidebar.archivedThreads")} · 1`,
        `F-26: keep-sidebar archived badge excludes pending deletion tombstone (got: ${sbArchTip})`
      );
      sbArchView.close?.();
      setArchView.close?.();
      core.mutateState((d) => {
        delete d.sessions["tb-arch-keep"];
        delete d.sessions["tb-arch-del"];
      });
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = prevWsArch;
      host.rpcHandler = prevHandlerArch;
      seedWorkspace();

      // F-29: keep-diff shows loading state and never drops refresh while loading
      const pendingDiffs = [];
      host.rpcHandler = async (method) => {
        if (method === "fs.diff") {
          return await new Promise((r) => {
            pendingDiffs.push(r);
          });
        }
        return {};
      };
      host.wsMockActive = true;
      const { view: dfView, cx: dfCx } = mountView("keep-diff");
      dfView.render(dfCx);
      await flushAsync();
      assert.equal(pendingDiffs.length, 1);
      const dfLoadingTxt = collectText(dfView.render(dfCx)).join(" ");
      assert.ok(
        dfLoadingTxt.includes(core.t("diff.loading")),
        "F-29: keep-diff shows diff.loading while initial RPC is in flight"
      );
      clickElement(dfView.render(dfCx), "diff-refresh"); // must re-issue without dropping!
      await flushAsync();
      assert.equal(pendingDiffs.length, 2, "F-29: refresh reaches the daemon while an earlier diff is in flight");
      for (const resolve of pendingDiffs) {
        resolve({
          cwd: "/tmp/alpha",
          repoRoot: null,
          statusLines: [" M a.js"],
          diffLines: [{ kind: "+", text: "+a" }],
          truncated: false,
        });
      }
      await flushAsync();
      dfView.close?.();
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});

      // F-31 & F-36: keys.linux/windows/macos.json + np-open-tab + context menu inline rename
      const keysLinux = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "keys.linux.json"), "utf8"));
      const keysMac = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "keys.macos.json"), "utf8"));
      assert.equal(
        keysLinux["layout:keep"]["alt-,"],
        "mod.open:keep-settings",
        "#2A (F-31): Linux binds alt-, to keep-settings"
      );
      assert.equal(
        keysLinux["layout:keep"]["f2"],
        "keep-header.rename_thread",
        "#2A (F-34): Linux binds F2 to keep-header.rename_thread"
      );
      assert.equal(
        keysMac["layout:keep"]["cmd-shift-r"],
        "keep-header.rename_thread",
        "#2A (F-34): macOS binds cmd-shift-r to keep-header.rename_thread"
      );
      // Keys agents rely on must reach the terminal instead of Herdr's own pane and agent commands.
      for (const key of ["alt-l", "alt-up", "alt-down"]) assert.equal(keysLinux["layout:keep"][key], "terminal");
      const keysWindows = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config", "keys.windows.json"), "utf8"));
      assert.deepEqual(keysWindows, keysLinux, "Windows and Linux share one keymap");

      // F-33: typing a branch prefix only edits the name, never the base.
      host.wsMockActive = true;
      host.rpcHandler = async (method) => {
        if (method === "fs.stat")
          return {
            path: "/tmp/alpha",
            expanded: "/tmp/alpha",
            canonical: "/tmp/alpha",
            exists: true,
            isDir: true,
            home: "/Users/tester",
          };
        if (method === "git.refresh")
          return { git: [{ cwd: "/tmp/alpha", isGit: true, branch: "main", root: "/tmp/alpha" }] };
        if (method === "fs.branches")
          return {
            ok: true,
            isGit: true,
            current: "main",
            defaultBranch: "main",
            branches: [
              { name: "main", kind: "local", isCurrent: true },
              { name: "upstream/feature", kind: "remote", remote: "upstream" },
            ],
          };
        return {};
      };
      core.registerProject({ name: "alpha", folder: "/tmp/alpha", machine: null });
      core.mutateState((d) => {
        d.gitCache = {
          ...(d.gitCache || {}),
          "local::/tmp/alpha": { cwd: "/tmp/alpha", isGit: true, branch: "main", checkedAt: Date.now() },
        };
      });
      const { view: ntView, cx: ntCx } = mountView("keep-new-thread", { projectSpaceId: "sp1", folder: "/tmp/alpha" });
      ntView.isScratch = false;
      ntView.folder = "/tmp/alpha";
      ntView.isGit = true;
      await ntView.checkFolderGit();
      await flushAsync();
      clickElement(ntView.render(ntCx), "nt-mode-worktree");
      const priorBase = ntView.baseRef;
      const priorLaunches = host.runs.length;
      ntView.branchInput.set_value("feat");
      ntView.branchInput.emit("change", {}, ntCx);
      const editing = ntView.render(ntCx);
      assert.ok(!collectText(editing).some((label) => label.includes("upstream/feature")));
      assert.equal(ntView.baseRef, priorBase);
      assert.equal(host.runs.length, priorLaunches);
      assert.equal(ntView.branchInput.value(), "feat");
      clickElement(editing, "nt-base-toggle");
      assert.ok(collectText(ntView.render(ntCx)).some((label) => label.includes("feature")));
      ntView.close?.();
      host.wsMockActive = false;
      host.rpcHandler = async () => ({});

      // F-34: keep-context-menu inline rename for both active and inactive threads (releases FocusHandle/InputState cleanly)
      const { view: cmRenView, cx: cmRenCx } = mountView("keep-context-menu", {
        overlay: "ov-cm-ren",
        tabId: "tb3",
        spaceId: "sp1",
        triggerId: "hdr-more",
      });
      const cmRenTree1 = cmRenView.render(cmRenCx);
      const cmRenBtnId = collectIds(cmRenTree1).find((id) => id.startsWith("cm-rename-"));
      assert.ok(cmRenBtnId, "F-34: keep-context-menu includes rename button for inactive tab tb3");
      clickElement(cmRenTree1, cmRenBtnId);
      assert.equal(
        host.closedOverlays.includes("ov-cm-ren"),
        false,
        "F-34: keepOpen inline rename keeps context menu open"
      );
      assert.ok(
        collectIds(cmRenView.render(cmRenCx)).includes("cm-thread-rename-ok"),
        "F-34: keep-context-menu shows inline cm-thread-rename-ok control"
      );
      assert.ok(cmRenView.renameInput, "F-34: startThreadRename creates renameInput");
      cmRenView.renameInput.set_value("Inactive Renamed Title");
      cmRenView.renameInput.emit("submit", {}, cmRenCx);
      assert.equal(
        core.getState().sessions.tb3?.title,
        "Inactive Renamed Title",
        "F-34: context menu inline rename updates inactive thread title"
      );
      cmRenView.close?.();

      // F-36: keep-new-project unchecked 14x14 open-after-add square
      const { view: npChkView, cx: npChkCx } = mountView("keep-new-project");
      const npChkNode = findById(npChkView.render(npChkCx), "np-open-tab")?.node;
      assert.ok(npChkNode, "F-36: keep-new-project renders np-open-tab toggle");
      npChkView.close?.();

      // F-33 + Outbox Wakeup + Hidden-Sidebar Global Commands (Re-QA Round 2 Fixes)
      {
        core.setUi({ searchQuery: "codex" });
        host.runs.length = 0;
        core.closePopupAction({ triggerId: "sb-filter-proj", overlay: "ov-f33-a" }, "escape");
        assert.ok(
          host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
          "F-33: Escape from sidebar popup restores focus to keep-sidebar.focus_search when searchQuery is non-empty"
        );
        host.runs.length = 0;
        core.closePopupAction({ triggerId: "hdr-more", overlay: "ov-f33-b" }, "escape");
        assert.equal(
          host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
          false,
          "F-33: Escape from header popup does not hijack sidebar search"
        );
        core.setUi({ searchQuery: "" });

        // Non-owner isolate enqueueDaemonMutation wakes keep-header.flush_outbox when connected
        core.stopDaemonSync({ disconnect: false });
        host.shared.set("keep.daemonStatus", { status: "connected" });
        host.runs.length = 0;
        core.settleThread("tb1", "manual");
        assert.ok(
          host.runs.some((r) => r.cmd === "keep-header.flush_outbox"),
          "Non-owner enqueueDaemonMutation triggers keep-header.flush_outbox wakeup"
        );

        // keep-header handles toggle_panel / toggle_settle / toggle_pin / open_snooze even when sidebar is hidden
        resetLayout({ sideHidden: true, panelHidden: true });
        const { view: khCmdView, cx: khCmdCx } = mountView("keep-header");
        host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
        host.runs.length = 0;
        host.commandQueue.push("toggle_panel", "toggle_pin", "toggle_settle", "open_snooze");
        await flushAsync();
        assert.ok(
          host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "panel"),
          "keep-header handles toggle_panel while sidebar is hidden"
        );
        khCmdView.render(khCmdCx);
        khCmdView.close?.();
        resetLayout();

        // Round 3 Fixes: keep-toast doc-write suppression vs genuine toast + F-33 keep_popup_escape action
        host.shared.set("keep.lastDocWrite", null);
        core.markKeepDocWrite({ machine: null, version: 12 });
        const { view: ktSupView, cx: ktSupCx } = mountView("keep-toast", {
          overlay: "ov-toast-sup",
          title: "Layout changed elsewhere",
          body: "The other screen's layout is shown.",
        });
        assert.ok(
          host.closedOverlays.includes("ov-toast-sup"),
          "keep-toast immediately closes Keep-authored 'Layout changed elsewhere' toast"
        );
        assert.equal(
          collectIds(ktSupView.render(ktSupCx)).includes("keep-toast"),
          false,
          "suppressed keep-toast renders empty"
        );
        ktSupView.close?.();

        const { view: ktNormView, cx: ktNormCx } = mountView("keep-toast", {
          overlay: "ov-toast-norm",
          title: "Updated to 0.1.18",
          body: "What changed",
        });
        const ktNormTree = ktNormView.render(ktNormCx);
        assert.ok(
          collectText(ktNormTree).join(" ").includes("Updated to 0.1.18"),
          "keep-toast renders non-suppressed toast title"
        );
        assert.ok(!collectIds(ktNormTree).includes("toast-open"), "a toast without an action has no Open button");
        clickElement(ktNormTree, "keep-toast");
        assert.ok(host.closedOverlays.includes("ov-toast-norm"), "clicking keep-toast closes overlay");
        ktNormView.close?.();

        // A toast with an action shows it as a flush "Open ↵" at the right edge that runs the action.
        const { view: ktActView, cx: ktActCx } = mountView("keep-toast", {
          overlay: "ov-toast-act",
          title: "Build finished",
          action: { name: "tab.select", args: { id: "tb1" } },
        });
        const ktActTree = ktActView.render(ktActCx);
        assert.ok(
          "h_full" in (nodeProps(findById(ktActTree, "toast-open")?.node) || {}),
          "toast Open is flush: it fills the toast height"
        );
        host.runs.length = 0;
        clickElement(ktActTree, "toast-open");
        assert.ok(
          host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "tb1"),
          "toast Open runs the toast action"
        );
        assert.ok(host.closedOverlays.includes("ov-toast-act"), "toast Open closes the toast");
        ktActView.close?.();

        const { view: ktLoginView, cx: ktLoginCx } = mountView("keep-toast", {
          overlay: "ov-toast-login",
          title: "Login",
          body: "gpu-box needs login; run hc machine login gpu-box",
        });
        const ktLoginTree = ktLoginView.render(ktLoginCx);
        clickElement(ktLoginTree, "toast-login-copy");
        assert.ok(
          host.clipboard.includes("hc machine login gpu-box"),
          "keep-toast login copy button copies hc machine login cmd"
        );
        ktLoginView.close?.();

        // Child await: the host's "finished" alert for a parent whose sub-agents still run closes unseen
        // and is remembered, so Keep can announce the parent later.
        {
          const savedTb1 = core.getState().sessions.tb1;
          const kids = (working) => ({
            total: working,
            working,
            attention: 0,
            failed: 0,
            done: 0,
            idle: 0,
            highestStatus: working ? "working" : "idle",
            hasActive: working > 0,
            hasCrossProject: false,
            items: [],
          });
          core.mutateState((d) => {
            d.sessions.tb1 = patchSessionView(savedTb1, { shelf: "active", children: kids(1) });
          });
          const doneAlert = (overlay, level = "info") => ({
            overlay,
            title: "alpha",
            body: "alpha / 1",
            level,
            action: { name: "agent.focus", args: { terminal: "term1" } },
          });
          host.shared.set("keep.heldDoneAlerts", null);
          const { view: heldView, cx: heldCx } = mountView("keep-toast", doneAlert("ov-held"));
          assert.ok(host.closedOverlays.includes("ov-held"), "the parent's finished alert closes at once");
          assert.equal(collectIds(heldView.render(heldCx)).includes("keep-toast"), false, "without a blank frame");
          assert.ok(host.shared.get("keep.heldDoneAlerts")?.tb1, "and Keep remembers it");
          heldView.close?.();
          const { view: blockedView } = mountView("keep-toast", doneAlert("ov-blocked", "error"));
          assert.equal(host.closedOverlays.includes("ov-blocked"), false, "a blocked parent's alert still shows");
          blockedView.close?.();
          host.shared.set("keep.heldDoneAlerts", null);
          core.mutateState((d) => {
            d.sessions.tb1 = savedTb1;
          });
        }

        // Session toasts: host agent alerts name the session and the status it changed to
        {
          const savedTerms = host.terminals;
          const toastText = (props) => {
            const { view, cx } = mountView("keep-toast", props);
            const read = () => collectText(view.render(cx)).join(" ");
            return { view, read };
          };
          const alert = (terminal, level, title) => ({
            overlay: `ov-alert-${terminal}-${level}`,
            title,
            body: "alpha / 1",
            level,
            action: { name: "agent.focus", args: { terminal } },
          });

          // herdr-app flattens `status` to a word and keeps the agent's report (kind) under `report`.
          const asked = { status: "blocked", report: { app: "claude", state: "blocked", kind: "question" } };
          host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, ...asked } : tm));

          // Sidebar and header badges: the host rolls questions, plans and errors up to "blocked" in agents()
          // and tab status, so the pane's own record has to decide which one it is (#16).
          const badgeStatus = (record, agentStatus = "blocked", tabStatus = "blocked") =>
            core.pickHighestStatus(
              [{ pane: "p1", tab: "tb1", terminal: "term1", status: agentStatus }],
              new Map([["term1", { address: "term1", ...record }]]),
              new Map([["term1", { address: "term1", status: agentStatus }]]),
              { id: "tb1", status: tabStatus }
            ).status;
          assert.equal(badgeStatus(asked), "awaiting_input", "a question reads as input, not approval");
          assert.equal(
            badgeStatus({ status: "blocked", report: { app: "claude", state: "blocked", kind: "plan" } }),
            "plan_ready",
            "a plan reads as plan ready"
          );
          assert.equal(
            badgeStatus({ status: "blocked", report: { app: "claude", state: "blocked", kind: "permission" } }),
            "pending_approval",
            "a permission request still reads as approval"
          );
          assert.equal(
            badgeStatus({ status: "error", report: { app: "codex", state: "error" } }),
            "failed",
            "an errored agent reads as failed, not approval"
          );
          assert.equal(
            badgeStatus({ status: "working", report: { app: "claude", state: "working" } }, "working", "blocked"),
            "pending_approval",
            "a blocked tab with no pane saying why still reads as approval"
          );
          // A working sibling pane must not hand the badge back to the tab's generic "blocked".
          const twoPanes = (record) =>
            core.pickHighestStatus(
              [
                { pane: "p1", tab: "tb1", terminal: "term1", status: "working" },
                { pane: "p2", tab: "tb1", terminal: "term2", status: "blocked" },
              ],
              new Map([
                ["term1", { address: "term1", status: "working", report: { app: "claude", state: "working" } }],
                ["term2", { address: "term2", ...record }],
              ]),
              new Map([
                ["term1", { address: "term1", status: "working" }],
                ["term2", { address: "term2", status: "blocked" }],
              ]),
              { id: "tb1", status: "blocked" }
            ).status;
          assert.equal(
            twoPanes({ status: "blocked", report: { app: "codex", state: "blocked", kind: "plan" } }),
            "plan_ready",
            "a plan beside a working pane reads as plan ready"
          );
          assert.equal(
            twoPanes({ status: "error", report: { app: "codex", state: "error" } }),
            "failed",
            "an error beside a working pane reads as failed"
          );
          const question = toastText(alert("term1", "error", "Claude Code needs you"));
          let txt = question.read();
          assert.ok(txt.includes("Active Thread"), `question toast names the session: ${txt}`);
          assert.ok(
            txt.includes("Needs input") && txt.includes("alpha"),
            `question toast shows status and project: ${txt}`
          );
          assert.ok(!txt.includes("needs you"), "question toast drops the program-name title");
          host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, status: "working" } : tm));
          assert.ok(
            question.read().includes("Needs input"),
            "a settled alert keeps its status after the agent moves on"
          );
          question.view.close?.();

          // The host opens the toast before publishing the new terminal record: re-read until it agrees.
          host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, status: "working" } : tm));
          const early = toastText(alert("term1", "error", "Claude Code needs you"));
          assert.ok(early.read().includes("Needs approval"), "an unconfirmed blocked alert reads as approval");
          host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, ...asked } : tm));
          assert.ok(early.read().includes("Needs input"), "the toast picks up the question once the record arrives");
          early.view.close?.();

          host.terminals = savedTerms.map((tm) => (tm.address === "term1" ? { ...tm, status: "error" } : tm));
          const failed = toastText(alert("term1", "error", "Claude Code needs you"));
          assert.ok(failed.read().includes("Failed"), "an agent in error state reads as failed, not needs you");
          failed.view.close?.();

          host.terminals = savedTerms;
          const done = toastText(alert("term1", "info", "Claude Code finished"));
          txt = done.read();
          assert.ok(
            txt.includes("Completed") && txt.includes("Active Thread"),
            `finished alert names the session: ${txt}`
          );
          done.view.close?.();

          const unknown = toastText(alert("term-gone", "error", "Claude Code needs you"));
          assert.ok(
            unknown.read().includes("Claude Code needs you"),
            "an alert outside Keep's sessions keeps the host text"
          );
          unknown.view.close?.();

          const ended = toastText({
            overlay: "ov-ended",
            title: "agent.focus failed",
            body: 'no running terminal "t7"',
            level: "error",
          });
          txt = ended.read();
          assert.ok(txt.includes("That session already ended"), `stale agent click explains itself: ${txt}`);
          assert.ok(!txt.includes("agent.focus"), "stale agent click hides the command name");
          ended.view.close?.();

          const sub = toastText({
            overlay: "ov-sub",
            title: "Active Thread",
            body: "Sub-agent needs approval · alpha",
            level: "warning",
            action: { name: "terminal.show", args: { terminal: "child-1" } },
            keep: { tabId: "tb1", status: "approve", subAgent: true },
          });
          txt = sub.read();
          assert.ok(
            txt.includes("Sub-agent needs approval") && txt.includes("Active Thread"),
            `sub-agent toast: ${txt}`
          );
          // child-1 has no host record yet; once it arrives with a question, the toast follows it.
          host.terminals = [
            ...savedTerms,
            { address: "child-1", status: "blocked", report: { app: "codex", state: "blocked", kind: "question" } },
          ];
          assert.ok(sub.read().includes("Sub-agent needs input"), "a sub-agent toast picks up the reported question");
          host.terminals = savedTerms;
          sub.view.close?.();

          const savedPanes = host.panes;
          host.panes = [...savedPanes, { tab: "peer/tb-child-owner", pane: "peer/p-owner", terminal: "peer/t-owner" }];
          host.terminals = [...savedTerms, { address: "child-live" }, { address: "peer/child-live", state: "running" }];
          const peerToast = mountView("keep-toast", {
            action: { name: "terminal.show", args: { terminal: "peer/child-live" } },
            keep: { tabId: "peer/tb-child-owner", status: "approve", subAgent: true },
          });
          const beforeClick = host.runs.length;
          clickElement(peerToast.view.render(peerToast.cx), "keep-toast");
          assert.deepEqual(JSON.parse(JSON.stringify(host.runs.slice(beforeClick))), [
            { cmd: "tab.select", args: { id: "peer/tb-child-owner" } },
            { cmd: "terminal.show", args: { terminal: "peer/child-live", pane: "peer/p-owner" } },
          ]);
          host.terminals.pop();
          const beforeStaleClick = host.runs.length;
          clickElement(peerToast.view.render(peerToast.cx), "keep-toast");
          assert.equal(
            host.runs.length,
            beforeStaleClick,
            "a stale peer toast cannot fall back to the colliding local child"
          );
          assert.equal(host.notifications.at(-1)?.title, core.t("toast.sessionEnded"));
          peerToast.view.close?.();
          host.panes = savedPanes;
          host.terminals = savedTerms;
        }

        // Session notices the host never posts: sub-agents needing the person, snoozes running out
        {
          const childView = (status, address = "child-1", extra = {}) =>
            mkSessionView({
              id: "tb2",
              ownActivity: "idle",
              effectiveActivity: status,
              isWorkingEffective: false,
              primaryAttention: {
                kind: status,
                source: "child",
                urgencyRank: 6,
                elevatesInActive: true,
                childAddress: address,
                sinceMs: null,
              },
              children: {
                total: 1,
                working: 0,
                attention: 1,
                failed: status === "failed" ? 1 : 0,
                done: 0,
                idle: 0,
                hasActive: true,
                hasCrossProject: false,
                items: [{ address, status, termState: "running" }],
              },
              ...extra,
            });
          const quiet = mkSessionView({
            id: "tb2",
            ownActivity: "working",
            effectiveActivity: "working",
            isWorkingEffective: true,
            primaryAttention: null,
          });
          const snoozedView = mkSessionView({
            id: "tb2",
            shelf: "snoozed",
            snoozedUntil: Date.now() + 3600000,
            ownActivity: "idle",
            effectiveActivity: "idle",
            primaryAttention: null,
          });
          const wokeView = (seq = 1) =>
            mkSessionView({
              id: "tb2",
              shelf: "active",
              snoozedUntil: null,
              ownActivity: "idle",
              effectiveActivity: "idle",
              wake: { seq, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
              primaryAttention: {
                kind: "woke",
                source: "system",
                urgencyRank: 3,
                elevatesInActive: true,
                childAddress: null,
                sinceMs: null,
              },
            });
          // Results come from the module's VM realm: compare as plain JSON.
          const diffSessionNotices = (...args) => JSON.parse(JSON.stringify(core.diffSessionNotices(...args)));
          let r = diffSessionNotices(null, { tb2: childView("pending_approval") });
          assert.deepEqual(r.notices, [], "the first look only sets a baseline");
          r = diffSessionNotices({ tb2: "" }, { tb2: childView("pending_approval") });
          assert.deepEqual(
            r.notices,
            [{ tabId: "tb2", status: "approve", subAgent: true, terminal: "child-1" }],
            "a sub-agent becoming blocked is news"
          );
          assert.deepEqual(diffSessionNotices(r.next, { tb2: childView("pending_approval") }).notices, []);
          assert.equal(
            diffSessionNotices(r.next, { tb2: childView("awaiting_input") }).notices[0]?.status,
            "input",
            "a sub-agent switching to a question is news again"
          );
          assert.deepEqual(
            diffSessionNotices({}, { tb2: childView("failed") }).notices,
            [],
            "a tab seen for the first time (new machine, new thread) only sets a baseline"
          );
          assert.deepEqual(
            diffSessionNotices(
              { tb2: "" },
              { tb2: childView("failed", "child-1", { shelf: "archived", archivedAt: 1 }) }
            ).notices,
            [],
            "archived threads stay quiet"
          );
          assert.deepEqual(
            diffSessionNotices({ tb2: "snoozed" }, { tb2: wokeView(1) }).notices,
            [{ tabId: "tb2", status: "woke", subAgent: false, terminal: null }],
            "a snooze running out is news once SessionView carries TimerExpired wake"
          );
          assert.deepEqual(
            diffSessionNotices(
              { tb2: "snoozed" },
              {
                tb2: mkSessionView({
                  id: "tb2",
                  shelf: "active",
                  snoozedUntil: null,
                  ownActivity: "pending_approval",
                  effectiveActivity: "pending_approval",
                  wake: { seq: 1, origin: { kind: "escalated" }, wokeAtMs: 100 },
                  primaryAttention: {
                    kind: "pending_approval",
                    source: "self",
                    urgencyRank: 6,
                    elevatesInActive: true,
                    childAddress: null,
                    sinceMs: null,
                  },
                }),
              }
            ).notices,
            [],
            "a wake caused by the agent itself needing you is left to the host's own toast"
          );

          // Child masking TimerExpired wake (1A) for question & crash
          {
            const base = diffSessionNotices(null, { tb2: snoozedView });
            const arrivedQ = diffSessionNotices(base.next, {
              tb2: childView("awaiting_input", "child-q", {
                wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
              }),
            });
            assert.deepEqual(
              arrivedQ.notices,
              [{ tabId: "tb2", status: "input", subAgent: true, terminal: "child-q" }],
              "QA-01: sub-agent question while woken emits child notice and remembers timer_expired wake"
            );
            assert.equal(arrivedQ.next.tb2, "woke:1|child:awaiting_input:child-q");

            const failedView = mkSessionView({
              id: "tb2",
              ownActivity: "idle",
              effectiveActivity: "failed",
              wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
              primaryAttention: {
                kind: "failed",
                source: "child",
                urgencyRank: 4,
                elevatesInActive: true,
                childAddress: "child-f",
                sinceMs: null,
              },
              children: {
                total: 0,
                working: 0,
                attention: 0,
                failed: 0,
                done: 0,
                idle: 0,
                hasActive: false,
                hasCrossProject: false,
                items: [],
              },
              recentFailedChildren: [{ address: "child-f", status: "failed", termState: "finished" }],
            });
            const arrivedF = diffSessionNotices(base.next, { tb2: failedView });
            assert.deepEqual(
              arrivedF.notices,
              [{ tabId: "tb2", status: "fail", subAgent: true, terminal: null }],
              "QA-01: ended failed child (recentFailedChildren) emits one child fail notice"
            );
            assert.equal(arrivedF.next.tb2, "woke:1|child:failed:child-f");

            // QA-02: child clears back to idle while TimerExpired remains -> no delayed woke toast
            const cleared = diffSessionNotices(arrivedQ.next, { tb2: wokeView(1) });
            assert.deepEqual(
              cleared.notices,
              [],
              "QA-02: clearing sub-agent alert back to idle must not emit a delayed woke toast"
            );

            // QA-02: startup baseline when already woken with blocked child -> clearing emits no delayed woke
            const startupBase = diffSessionNotices(null, {
              tb2: childView("awaiting_input", "child-q", {
                wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
              }),
            });
            assert.deepEqual(startupBase.notices, []);
            assert.deepEqual(
              diffSessionNotices(startupBase.next, { tb2: wokeView(1) }).notices,
              [],
              "QA-02: startup baseline with blocked woken child remembers wake across clear"
            );

            // QA-03: self attention while TimerExpired active -> clears to idle -> zero Keep toasts throughout
            const selfLive = diffSessionNotices(base.next, {
              tb2: mkSessionView({
                id: "tb2",
                ownActivity: "pending_approval",
                effectiveActivity: "pending_approval",
                wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
                primaryAttention: {
                  kind: "pending_approval",
                  source: "self",
                  urgencyRank: 6,
                  elevatesInActive: true,
                  childAddress: null,
                  sinceMs: null,
                },
              }),
            });
            assert.deepEqual(selfLive.notices, [], "QA-03: self-wake live view emits 0 Keep toasts");
            const selfCleared = diffSessionNotices(selfLive.next, { tb2: wokeView(1) });
            assert.deepEqual(selfCleared.notices, [], "QA-03: self-attention clearing emits 0 delayed woke toasts");

            // QA-04: dismiss_woke while child stays blocked does NOT re-emit duplicate child toast
            const dismissedWhileBlocked = diffSessionNotices(arrivedQ.next, {
              tb2: childView("awaiting_input", "child-q", { wake: null }),
            });
            assert.deepEqual(
              dismissedWhileBlocked.notices,
              [],
              "QA-04: clearing wake while child remains blocked must not duplicate child toast"
            );

            // Pure wake -> re-snooze -> second timer expiry emits woke both times via wake.seq bump
            const wake1 = diffSessionNotices(base.next, { tb2: wokeView(1) });
            assert.deepEqual(wake1.notices, [{ tabId: "tb2", status: "woke", subAgent: false, terminal: null }]);
            const reSnoozed = diffSessionNotices(wake1.next, { tb2: snoozedView });
            assert.deepEqual(reSnoozed.notices, []);
            const wake2 = diffSessionNotices(reSnoozed.next, { tb2: wokeView(2) });
            assert.deepEqual(
              wake2.notices,
              [{ tabId: "tb2", status: "woke", subAgent: false, terminal: null }],
              "QA-04: second snooze expiry after re-snooze emits woke again"
            );

            // Brief working pulse during restore -> returning to idle with same wake.seq must not re-emit
            const restoringWorking = diffSessionNotices(wake2.next, {
              tb2: mkSessionView({
                id: "tb2",
                shelf: "active",
                ownActivity: "working",
                effectiveActivity: "working",
                isWorkingEffective: true,
                wake: { seq: 2, origin: { kind: "timer_expired" }, wokeAtMs: 100 },
                primaryAttention: null,
              }),
            });
            assert.deepEqual(restoringWorking.notices, []);
            assert.equal(restoringWorking.next.tb2, "woke:2");
            const backToIdle = diffSessionNotices(restoringWorking.next, { tb2: wokeView(2) });
            assert.deepEqual(backToIdle.notices, [], "woke toast does not fire twice after brief working restore");
          }

          const savedFocused = host.focused;
          const savedSessionsForNotices = JSON.parse(JSON.stringify(core.getState().sessions));
          const setViews = (views) =>
            core.mutateState((d) => {
              d.sessions = views;
            });
          host.shared.set("keep.sessionNoticeSeen", null);
          host.notifications.length = 0;
          setViews({ tb2: quiet });
          core.syncSessionNotices();
          assert.equal(host.notifications.length, 0, "sync starts with a baseline");
          setViews({ tb2: childView("pending_approval") });
          core.syncSessionNotices();
          assert.equal(host.notifications.length, 1, "sync posts a sub-agent notice");
          const note = host.notifications[0];
          assert.equal(note.title, "Working Thread");
          assert.ok(note.body.startsWith("Sub-agent needs approval · "), `notice body: ${note.body}`);
          assert.deepEqual(JSON.parse(JSON.stringify(note.action)), {
            name: "terminal.show",
            args: { terminal: "child-1" },
          });
          assert.deepEqual(JSON.parse(JSON.stringify(note.keep)), { tabId: "tb2", status: "approve", subAgent: true });
          core.syncSessionNotices();
          assert.equal(host.notifications.length, 1, "the same state is not announced twice");

          // The daemon rolls any blocked child up as pending_approval; the host record says it asked a question.
          const savedTermsForChild = host.terminals;
          host.terminals = [
            ...savedTermsForChild,
            { address: "child-2", status: "blocked", report: { app: "codex", state: "blocked", kind: "question" } },
          ];
          setViews({ tb2: childView("pending_approval", "child-2") });
          core.syncSessionNotices();
          host.terminals = savedTermsForChild;
          assert.equal(host.notifications.length, 2, "a different blocked child is news");
          assert.ok(
            host.notifications[1].body.startsWith("Sub-agent needs input · "),
            `child question notice: ${host.notifications[1].body}`
          );
          assert.equal(host.notifications[1].keep.status, "input");

          host.focused = { space: "sp1", tab: "tb2", pane: "p2" };
          setViews({ tb2: childView("failed") });
          core.syncSessionNotices();
          assert.equal(host.notifications.length, 2, "the session on screen is not announced");
          host.focused = savedFocused;
          setViews({
            tb2: patchSessionView(childView("failed"), {
              primaryAttention: {
                kind: "failed",
                source: "child",
                urgencyRank: 4,
                elevatesInActive: true,
                childAddress: "child-ended",
                sinceMs: null,
              },
              children: {
                total: 0,
                working: 0,
                attention: 0,
                failed: 0,
                done: 0,
                idle: 0,
                hasActive: false,
                hasCrossProject: false,
                items: [],
              },
              recentFailedChildren: [{ address: "child-ended", status: "failed", termState: "finished" }],
            }),
          });
          core.syncSessionNotices();
          assert.equal(host.notifications.length, 3);
          assert.deepEqual(JSON.parse(JSON.stringify(host.notifications[2].action)), {
            name: "tab.select",
            args: { id: "tb2" },
          });
          setViews({});
          host.shared.set("keep.sessionNoticeSeen", null);
          host.notifications.length = 0;

          // Sub-agent toast identity regression suite (issue #22: QA-01..QA-09)
          const collectIconSrcs = (tree) => {
            const acc = [];
            walkTree(tree, (node) => {
              const tag = nodeTag(node);
              if ((tag === "svg" || tag === "image") && nodeProps(node)?.src) {
                acc.push(String(nodeProps(node).src));
              }
            });
            return acc;
          };

          const savedSpacesForSub = host.spaces;
          const savedPanesForSub = host.panes;
          const savedTermsForSub = host.terminals;
          const savedAgentsForSub = host.agents;
          const savedFocusedForSub = host.focused;
          try {
            host.spaces = [
              {
                id: "sp-parent",
                name: "alpha",
                folder: "/tmp/alpha",
                active: true,
                tabs: [{ id: "tb-parent", name: "Parent Alpha", active: true }],
              },
              {
                id: "sp-peer",
                name: "alpha",
                folder: "/tmp/alpha",
                machine: "peer",
                active: false,
                tabs: [{ id: "peer/tb-peer", name: "Peer Parent", active: false }],
              },
              {
                id: "sp-other",
                name: "beta-app",
                folder: "/tmp/beta-app",
                active: false,
                tabs: [{ id: "tb-other", name: "Focused Beta", active: false }],
              },
            ];
            host.panes = [
              { pane: "p-parent", tab: "tb-parent", terminal: "t-parent", active: true },
              { pane: "peer/p-peer", tab: "peer/tb-peer", terminal: "peer/t-peer", active: true },
              { pane: "p-other", tab: "tb-other", terminal: "t-other", active: true },
            ];
            host.terminals = [
              {
                address: "t-parent",
                cwd: "/tmp/alpha",
                state: "live",
                status: "done",
                program: { key: "claude", name: "Claude Code", shell: false, agent: true },
              },
              {
                address: "t-child-codex",
                parent: "t-parent",
                cwd: "/tmp/alpha",
                state: "live",
                status: "blocked",
                name: "worker-codex",
                report: { app: "codex", state: "blocked", kind: "question" },
                program: { key: "codex", name: "Codex", shell: false, agent: true },
              },
              {
                address: "peer/t-peer",
                cwd: "/tmp/alpha",
                state: "live",
                status: "done",
                program: { key: "claude", name: "Claude Code", shell: false, agent: true },
              },
              {
                address: "peer/t-peer-codex",
                parent: "peer/t-peer",
                cwd: "/tmp/alpha",
                state: "live",
                status: "blocked",
                name: "peer-worker",
                report: { app: "codex", state: "blocked", kind: "question" },
                program: { key: "codex", name: "Codex", shell: false, agent: true },
              },
              {
                address: "t-other",
                cwd: "/tmp/beta-app",
                state: "live",
                status: "idle",
              },
            ];
            host.agents = [
              { address: "t-parent", app: "claude", status: "done" },
              { address: "peer/t-peer", app: "claude", status: "done" },
            ];
            host.focused = { space: "sp-other", tab: "tb-other", pane: "p-other" };
            const baseSessionsSub = {
              "tb-parent": mkSessionView({
                id: "tb-parent",
                spaceId: "sp-parent",
                title: "Parent Alpha",
                lastKnownAgent: "claude",
                ownActivity: "working",
                effectiveActivity: "working",
                isWorkingEffective: true,
              }),
              "peer/tb-peer": mkSessionView({
                id: "peer/tb-peer",
                spaceId: "sp-peer",
                machine: "peer",
                title: "Peer Parent",
                lastKnownAgent: "claude",
                ownActivity: "working",
                effectiveActivity: "working",
                isWorkingEffective: true,
              }),
              "tb-other": mkSessionView({
                id: "tb-other",
                spaceId: "sp-other",
                title: "Focused Beta",
                lastKnownAgent: "shell",
              }),
            };

            // Baseline sync
            host.shared.set("keep.sessionNoticeSeen", null);
            host.notifications.length = 0;
            setViews(baseSessionsSub);
            core.syncSessionNotices();
            assert.equal(host.notifications.length, 0);

            // QA-01: Local live sub-agent shows sub-agent name + parent title + sub-agent icon
            setViews({
              ...baseSessionsSub,
              "tb-parent": mkSessionView({
                ...baseSessionsSub["tb-parent"],
                ownActivity: "idle",
                effectiveActivity: "pending_approval",
                isWorkingEffective: false,
                primaryAttention: {
                  kind: "pending_approval",
                  source: "child",
                  urgencyRank: 6,
                  elevatesInActive: true,
                  childAddress: "t-child-codex",
                  sinceMs: null,
                },
                children: {
                  total: 1,
                  working: 0,
                  attention: 1,
                  failed: 0,
                  done: 0,
                  idle: 0,
                  hasActive: true,
                  hasCrossProject: false,
                  items: [
                    {
                      address: "t-child-codex",
                      name: "worker-codex",
                      agent: "codex",
                      status: "pending_approval",
                      termState: "running",
                      projectName: "alpha",
                      machine: null,
                    },
                  ],
                },
              }),
            });
            core.syncSessionNotices();
            assert.equal(host.notifications.length, 1);
            const localNote = host.notifications[0];
            assert.equal(
              localNote.title,
              "worker-codex · Parent Alpha",
              "QA-01: notification title names sub-agent and parent"
            );
            assert.equal(localNote.body, "Sub-agent needs input · alpha");
            assert.equal(localNote.keep.childName, "worker-codex");
            assert.equal(localNote.keep.childAgent, "codex");

            const localView = mountView("keep-toast", { overlay: "ov-qa01", ...JSON.parse(JSON.stringify(localNote)) });
            const localTree = localView.view.render(localView.cx);
            const localTxt = collectText(localTree).join(" ");
            const localIcons = collectIconSrcs(localTree);
            assert.ok(
              localTxt.includes("worker-codex") && localTxt.includes("Parent Alpha"),
              `QA-01 text: ${localTxt}`
            );
            assert.ok(
              localTxt.includes("Sub-agent needs input") && localTxt.includes("alpha"),
              `QA-01 body: ${localTxt}`
            );
            assert.ok(
              localIcons.some((s) => s.includes("harness-codex")),
              `QA-01 must show codex icon, got ${JSON.stringify(localIcons)}`
            );
            assert.ok(
              !localIcons.some((s) => s.includes("harness-claude")),
              `QA-01 must NOT show parent claude icon, got ${JSON.stringify(localIcons)}`
            );
            localView.view.close?.();

            // QA-02: SSH-peer live sub-agent + cross-project place + click focus
            setViews({
              ...baseSessionsSub,
              "tb-parent": mkSessionView({
                ...baseSessionsSub["tb-parent"],
                ownActivity: "idle",
                effectiveActivity: "pending_approval",
                isWorkingEffective: false,
                primaryAttention: {
                  kind: "pending_approval",
                  source: "child",
                  urgencyRank: 6,
                  elevatesInActive: true,
                  childAddress: "t-child-codex",
                  sinceMs: null,
                },
                children: {
                  total: 1,
                  working: 0,
                  attention: 1,
                  failed: 0,
                  done: 0,
                  idle: 0,
                  hasActive: true,
                  hasCrossProject: false,
                  items: [
                    {
                      address: "t-child-codex",
                      name: "worker-codex",
                      agent: "codex",
                      status: "pending_approval",
                      termState: "running",
                    },
                  ],
                },
              }),
              "peer/tb-peer": mkSessionView({
                ...baseSessionsSub["peer/tb-peer"],
                ownActivity: "idle",
                effectiveActivity: "awaiting_input",
                isWorkingEffective: false,
                primaryAttention: {
                  kind: "awaiting_input",
                  source: "child",
                  urgencyRank: 5,
                  elevatesInActive: true,
                  childAddress: "peer/t-peer-codex",
                  sinceMs: null,
                },
                children: {
                  total: 1,
                  working: 0,
                  attention: 1,
                  failed: 0,
                  done: 0,
                  idle: 0,
                  hasActive: true,
                  hasCrossProject: false,
                  items: [
                    {
                      address: "peer/t-peer-codex",
                      name: "peer-worker",
                      agent: "codex",
                      status: "awaiting_input",
                      termState: "running",
                      projectName: "alpha",
                      machine: "peer",
                    },
                  ],
                },
              }),
            });
            core.syncSessionNotices();
            assert.equal(host.notifications.length, 2);
            const peerNote = host.notifications[1];
            assert.equal(peerNote.title, "peer-worker · Peer Parent");
            assert.equal(peerNote.body, "Sub-agent needs input · alpha · peer");
            const peerQa = mountView("keep-toast", { overlay: "ov-qa02", ...JSON.parse(JSON.stringify(peerNote)) });
            const peerTree = peerQa.view.render(peerQa.cx);
            assert.ok(collectIconSrcs(peerTree).some((s) => s.includes("harness-codex")));
            const runsBeforePeer = host.runs.length;
            clickElement(peerTree, "keep-toast");
            assert.deepEqual(JSON.parse(JSON.stringify(host.runs.slice(runsBeforePeer))), [
              { cmd: "tab.select", args: { id: "peer/tb-peer" } },
              { cmd: "terminal.show", args: { terminal: "peer/t-peer-codex", pane: "peer/p-peer" } },
            ]);
            peerQa.view.close?.();

            // QA-03: Ended failed child preserves tab.select action AND names the failed sub-agent
            setViews({
              ...baseSessionsSub,
              "tb-parent": mkSessionView({
                ...baseSessionsSub["tb-parent"],
                ownActivity: "idle",
                effectiveActivity: "failed",
                isWorkingEffective: false,
                primaryAttention: {
                  kind: "failed",
                  source: "child",
                  urgencyRank: 4,
                  elevatesInActive: true,
                  childAddress: "t-child-ended-omp",
                  sinceMs: null,
                },
                recentFailedChildren: [
                  {
                    address: "t-child-ended-omp",
                    name: "worker-omp",
                    agent: "omp",
                    status: "failed",
                    termState: "finished",
                  },
                ],
              }),
            });
            core.syncSessionNotices();
            assert.equal(host.notifications.length, 3);
            const endedNote = host.notifications[2];
            assert.equal(endedNote.title, "worker-omp · Parent Alpha");
            assert.equal(endedNote.body, "Sub-agent failed · alpha");
            assert.deepEqual(JSON.parse(JSON.stringify(endedNote.action)), {
              name: "tab.select",
              args: { id: "tb-parent" },
            });
            assert.equal(endedNote.keep.terminal, "t-child-ended-omp");
            assert.equal(endedNote.keep.childName, "worker-omp");
            assert.equal(endedNote.keep.childAgent, "omp");
            const endedQa = mountView("keep-toast", { overlay: "ov-qa03", ...JSON.parse(JSON.stringify(endedNote)) });
            const endedTree = endedQa.view.render(endedQa.cx);
            assert.ok(collectIconSrcs(endedTree).some((s) => s.includes("harness-omp.png")));
            const runsBeforeEndedClick = host.runs.length;
            clickElement(endedTree, "keep-toast");
            assert.deepEqual(JSON.parse(JSON.stringify(host.runs.slice(runsBeforeEndedClick))), [
              { cmd: "tab.select", args: { id: "tb-parent" } },
            ]);
            endedQa.view.close?.();

            // QA-04 + QA-05: Delayed host terminal arrival upgrades icon/name, then disappearing state keeps cached identity
            setViews({
              ...baseSessionsSub,
              "tb-parent": mkSessionView({
                ...baseSessionsSub["tb-parent"],
                ownActivity: "idle",
                effectiveActivity: "pending_approval",
                isWorkingEffective: false,
                primaryAttention: {
                  kind: "pending_approval",
                  source: "child",
                  urgencyRank: 6,
                  elevatesInActive: true,
                  childAddress: "t-delayed",
                  sinceMs: null,
                },
                children: {
                  total: 1,
                  working: 0,
                  attention: 1,
                  failed: 0,
                  done: 0,
                  idle: 0,
                  hasActive: true,
                  hasCrossProject: false,
                  items: [{ address: "t-delayed", status: "pending_approval", termState: "running" }],
                },
              }),
            });
            const delayedView = mountView("keep-toast", {
              overlay: "ov-qa05",
              action: { name: "terminal.show", args: { terminal: "t-delayed" } },
              keep: { tabId: "tb-parent", status: "approve", subAgent: true },
            });
            assert.ok(
              collectText(delayedView.view.render(delayedView.cx)).join(" ").includes("Sub-agent needs approval")
            );
            host.terminals = [
              ...host.terminals,
              {
                address: "t-delayed",
                parent: "t-parent",
                status: "blocked",
                report: { app: "omp", state: "blocked", kind: "question" },
              },
            ];
            const upgradedTree = delayedView.view.render(delayedView.cx);
            const upgradedTxt = collectText(upgradedTree).join(" ");
            assert.ok(
              upgradedTxt.includes("oh-my-pi") &&
                upgradedTxt.includes("Parent Alpha") &&
                upgradedTxt.includes("Sub-agent needs input"),
              `QA-05 upgraded toast: ${upgradedTxt}`
            );
            assert.ok(collectIconSrcs(upgradedTree).some((s) => s.includes("harness-omp.png")));
            // Now clear both sessions and terminals while toast stays open (QA-04)
            setViews({});
            host.terminals = [];
            const survivedTree = delayedView.view.render(delayedView.cx);
            const survivedTxt = collectText(survivedTree).join(" ");
            assert.ok(
              survivedTxt.includes("oh-my-pi") && survivedTxt.includes("Parent Alpha"),
              `QA-04 survived disappearance: ${survivedTxt}`
            );
            assert.ok(collectIconSrcs(survivedTree).some((s) => s.includes("harness-omp.png")));
            delayedView.view.close?.();

            // QA-06: Unnamed harness, bare shell (not lowercase "shell", no parent icon leak), same name, and line-1 truncation
            setViews({
              ...baseSessionsSub,
              "tb-parent": mkSessionView({
                ...baseSessionsSub["tb-parent"],
                ownActivity: "idle",
                effectiveActivity: "plan_ready",
                isWorkingEffective: false,
                primaryAttention: {
                  kind: "plan_ready",
                  source: "child",
                  urgencyRank: 2,
                  elevatesInActive: true,
                  childAddress: "t-unnamed-codex",
                  sinceMs: null,
                },
                children: {
                  total: 4,
                  working: 0,
                  attention: 4,
                  failed: 1,
                  done: 0,
                  idle: 0,
                  hasActive: true,
                  hasCrossProject: true,
                  items: [
                    { address: "t-unnamed-codex", name: "codex", agent: "codex", status: "plan_ready" },
                    { address: "t-bare-shell", name: "shell", agent: "shell", status: "failed" },
                    { address: "t-same-name", name: "Parent Alpha", agent: "claude", status: "awaiting_input" },
                    {
                      address: "t-long-name",
                      name: "Very Long Subagent Worker Name For Truncation Check",
                      agent: "codex",
                      status: "pending_approval",
                      isCrossProject: true,
                      projectName: "beta-app",
                    },
                  ],
                },
              }),
            });
            const unnamedDesc = core.describeSessionToast({
              tabId: "tb-parent",
              terminal: "t-unnamed-codex",
              status: "plan",
              subAgent: true,
            });
            assert.equal(unnamedDesc?.title, "Codex");
            assert.equal(unnamedDesc?.parentTitle, "Parent Alpha");
            assert.equal(unnamedDesc?.agent?.id, "codex");

            const bareShellDesc = core.describeSessionToast({
              tabId: "tb-parent",
              terminal: "t-bare-shell",
              status: "fail",
              subAgent: true,
            });
            assert.equal(bareShellDesc?.title, "Terminal", "QA-06: bare shell must not display lowercase 'shell'");
            assert.equal(bareShellDesc?.agent?.id, "shell");
            assert.ok(
              String(bareShellDesc?.agent?.icon || "").includes("terminal"),
              "QA-06: bare shell uses terminal icon"
            );

            const sameNameDesc = core.describeSessionToast({
              tabId: "tb-parent",
              terminal: "t-same-name",
              status: "input",
              subAgent: true,
            });
            assert.equal(sameNameDesc?.title, "Parent Alpha");
            assert.equal(sameNameDesc?.parentTitle, null, "QA-06: omits duplicate parentTitle");

            // QA-07: Cross-project child place
            const crossProjDesc = core.describeSessionToast({
              tabId: "tb-parent",
              terminal: "t-long-name",
              status: "approve",
              subAgent: true,
            });
            assert.equal(crossProjDesc?.place, "beta-app", "QA-07: cross-project child uses its own projectName");

            // QA-08: Host agent.focus toast targeting a child terminal
            const hostFocusView = mountView("keep-toast", {
              overlay: "ov-qa08",
              level: "error",
              title: "Codex needs you",
              body: "alpha / 1",
              action: { name: "agent.focus", args: { terminal: "t-unnamed-codex" } },
            });
            const hostFocusTree = hostFocusView.view.render(hostFocusView.cx);
            const hostFocusTxt = collectText(hostFocusTree).join(" ");
            assert.ok(
              hostFocusTxt.includes("Codex") &&
                hostFocusTxt.includes("Parent Alpha") &&
                hostFocusTxt.includes("Sub-agent"),
              `QA-08 host focus child: ${hostFocusTxt}`
            );
            assert.ok(collectIconSrcs(hostFocusTree).some((s) => s.includes("harness-codex")));
            hostFocusView.view.close?.();

            // QA-09: fitHeight + max_w(180) only applied when parentTitle is set
            const fitView = mountView("keep-toast", {
              overlay: "ov-qa09",
              fitHeight: true,
              action: { name: "terminal.show", args: { terminal: "t-long-name" } },
              keep: { tabId: "tb-parent", status: "approve", subAgent: true },
            });
            const fitTree = fitView.view.render(fitView.cx);
            assert.ok(
              findById(fitTree, "toast-subagent-name").node,
              "Line 1 splits subagent name when parentTitle is set"
            );
            assert.ok(
              findById(fitTree, "toast-parent-title").node,
              "Line 1 renders parent title when parentTitle is set"
            );
            fitView.view.close?.();
          } finally {
            host.spaces = savedSpacesForSub;
            host.panes = savedPanesForSub;
            host.terminals = savedTermsForSub;
            host.agents = savedAgentsForSub;
            host.focused = savedFocusedForSub;
            setViews(savedSessionsForNotices);
            host.shared.set("keep.sessionNoticeSeen", null);
            host.notifications.length = 0;
          }
        }

        host.shared.set("keep.lastDocWrite", null);
        const { view: ktGenView, cx: ktGenCx } = mountView("keep-toast", {
          overlay: "ov-toast-gen",
          title: "Layout changed elsewhere",
          body: "The other screen's layout is shown.",
        });
        assert.equal(
          collectIds(ktGenView.render(ktGenCx)).includes("keep-toast"),
          false,
          "keep-toast waits quietly during 180ms grace check"
        );
        const ktGraceDeadline = Date.now() + 1500;
        while (Date.now() < ktGraceDeadline) {
          await new Promise((r) => setTimeout(r, 20));
          await flushAsync();
          if (collectIds(ktGenView.render(ktGenCx)).includes("keep-toast")) break;
        }
        assert.equal(
          host.closedOverlays.includes("ov-toast-gen"),
          false,
          "genuine 'Layout changed elsewhere' toast is NOT suppressed after grace"
        );
        assert.ok(
          collectIds(ktGenView.render(ktGenCx)).includes("keep-toast"),
          "genuine 'Layout changed elsewhere' toast renders after grace"
        );
        ktGenView.close?.();

        // F-33 keep_popup_escape action across keep-project-filter, keep-snooze, keep-context-menu
        core.setUi({ searchQuery: "codex" });
        host.boundKeys.length = 0;
        host.runs.length = 0;
        const { view: pfEscView, cx: pfEscCx } = mountView("keep-project-filter", {
          overlay: "ov-pf-esc",
          triggerId: "sb-filter-proj",
        });
        assert.ok(
          host.boundKeys.some(
            (k) => k.keystroke === "escape" && k.action === "keep_popup_escape" && k.context === "KeepPopup"
          ),
          "F-33: popup binds escape -> keep_popup_escape in KeepPopup context"
        );
        const pfEscTree = pfEscView.render(pfEscCx);
        assert.equal(nodeProps(pfEscTree)?.keyContext, "KeepPopup");
        nodeHandler(pfEscTree, "action_keep_popup_escape")({}, pfEscCx);
        assert.ok(host.closedOverlays.includes("ov-pf-esc"), "F-33: keep_popup_escape closes keep-project-filter");
        assert.ok(
          host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
          "F-33: keep_popup_escape on project-filter restores search focus"
        );
        pfEscView.close?.();

        host.runs.length = 0;
        const { view: snzEscView, cx: snzEscCx } = mountView("keep-snooze", {
          overlay: "ov-snz-esc",
          triggerId: "sb-snooze-btn",
          tabId: "tb1",
        });
        nodeHandler(snzEscView.render(snzEscCx), "action_keep_popup_escape")({}, snzEscCx);
        assert.ok(host.closedOverlays.includes("ov-snz-esc"), "F-33: keep_popup_escape closes keep-snooze");
        assert.ok(
          host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
          "F-33: keep_popup_escape on keep-snooze restores search focus"
        );
        snzEscView.close?.();

        host.runs.length = 0;
        const { view: cmProjEscView, cx: cmProjEscCx } = mountView("keep-context-menu", {
          overlay: "ov-cm-proj-esc",
          triggerId: "sb-proj-menu",
          mode: "project",
          projectKey: "local::/tmp/alpha",
          projectName: "alpha",
          folder: "/tmp/alpha",
        });
        nodeHandler(cmProjEscView.render(cmProjEscCx), "action_keep_popup_escape")({}, cmProjEscCx);
        assert.ok(
          host.closedOverlays.includes("ov-cm-proj-esc"),
          "F-33: keep_popup_escape closes project context menu"
        );
        assert.ok(
          host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
          "F-33: keep_popup_escape on project menu restores search focus"
        );
        cmProjEscView.close?.();

        core.setUi({ searchQuery: "beta" });
        host.runs.length = 0;
        const { view: cmThreadEscView, cx: cmThreadEscCx } = mountView("keep-context-menu", {
          overlay: "ov-cm-thread-esc",
          triggerId: "row-cm-tb1",
          tabId: "tb1",
          spaceId: "sp1",
        });
        const cmRenIdEsc = collectIds(cmThreadEscView.render(cmThreadEscCx)).find((id) => id.startsWith("cm-rename-"));
        clickElement(cmThreadEscView.render(cmThreadEscCx), cmRenIdEsc);
        assert.ok(
          cmThreadEscView._threadRenameActive && cmThreadEscView.renameInput,
          "inline rename active before Escape #1"
        );
        assert.equal(
          typeof cmThreadEscView.renameInput.is_focused,
          "undefined",
          "MockInputState matches gpui-kit.d.ts without is_focused()"
        );
        nodeHandler(cmThreadEscView.render(cmThreadEscCx), "keydown")({ key: "down", modifiers: {} }, cmThreadEscCx);
        assert.equal(
          cmThreadEscView.at,
          0,
          "ArrowDown while inline rename InputState focused does not move menu cursor"
        );
        nodeHandler(cmThreadEscView.render(cmThreadEscCx), "action_keep_popup_escape")({}, cmThreadEscCx);
        assert.equal(cmThreadEscView._threadRenameActive, false, "Escape during inline rename cancels rename cleanly");
        assert.equal(
          host.closedOverlays.includes("ov-cm-thread-esc"),
          false,
          "Escape cancelling inline rename keeps context menu open"
        );
        nodeHandler(cmThreadEscView.render(cmThreadEscCx), "action_keep_popup_escape")({}, cmThreadEscCx);
        assert.ok(host.closedOverlays.includes("ov-cm-thread-esc"), "F-33: second Escape closes thread context menu");
        assert.ok(
          host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"),
          "F-33: closing thread context menu restores search focus"
        );
        cmThreadEscView.close?.();
        core.setUi({ searchQuery: "" });

        // Round 4 Fix 2: project context menu renameInput blocks arrow nav when focused & unblocks on blur()
        host.runs.length = 0;
        const { view: cmProjNavView, cx: cmProjNavCx } = mountView("keep-context-menu", {
          overlay: "ov-cm-proj-nav",
          triggerId: "sb-proj-nav",
          mode: "project",
          projectKey: "local::/tmp/alpha",
          projectName: "alpha",
          folder: "/tmp/alpha",
        });
        cmProjNavView.renameInput.focus();
        const cmProjNavTree = cmProjNavView.render(cmProjNavCx);
        nodeHandler(cmProjNavTree, "keydown")({ key: "down", modifiers: {} }, cmProjNavCx);
        assert.equal(cmProjNavView.at, 0, "ArrowDown ignored while project renameInput has focus");
        cmProjNavView.renameInput.blur();
        nodeHandler(cmProjNavTree, "keydown")({ key: "down", modifiers: {} }, cmProjNavCx);
        assert.equal(cmProjNavView.at, 1, "ArrowDown navigates project menu once renameInput blurs");
        cmProjNavView.close?.();

        // Round 4 Fix 1: Peer & Local 2-Space Focus Retention across Unload (Explicit + Auto Ordering 2A/2B + Delete/User Cancel)
        const savedSpaces = host.spaces;
        const savedPanes = host.panes;
        const savedTerms = host.terminals;
        const savedFocused = host.focused;
        const savedWsActive = host.wsMockActive;
        const savedRpcHandler = host.rpcHandler;
        const savedOutbox = host.shared.get("keep.rpcOutbox");
        try {
          host.shared.set("keep.rpcOutbox", []);
          const peerSpace = {
            id: "qa-peer/sp-rem",
            name: "beta-app",
            folder: "/home/qa/work/beta-app",
            machine: "qa-peer",
            tabs: [{ id: "qa-peer/tb-r", index: 1, name: "1", settled: false }],
          };
          const localAlphaUnread = {
            id: "sp-alpha-unr",
            name: "alpha",
            folder: "/tmp/alpha",
            machine: null,
            tabs: [{ id: "tb-alpha-unr", index: 1, name: "1", settled: false }],
          };
          const livePeerPane = { pane: "qa-peer/p-r", tab: "qa-peer/tb-r", terminal: "qa-peer/t1" };
          const dormantPeerPane = { pane: "qa-peer/p-r", tab: "qa-peer/tb-r", terminal: null, mod: "keep-dormant" };
          const liveAlphaPane = { pane: "p-alpha-unr", tab: "tb-alpha-unr", terminal: "t-alpha-unr" };
          const livePeerTerm = { address: "qa-peer/t1", status: "done", state: "live" };
          const liveAlphaTerm = { address: "t-alpha-unr", status: "done", state: "live" };

          core.mutateState((d) => {
            d.sessions["tb-alpha-unr"] = mkSessionView({
              id: "tb-alpha-unr",
              spaceId: "sp-alpha-unr",
              title: "Alpha Unread",
              ownActivity: "completed",
              lastTurn: 1,
              seenTurn: 0,
              unread: true,
              residency: "live",
            });
            d.sessions["qa-peer/tb-r"] = mkSessionView({
              id: "qa-peer/tb-r",
              spaceId: "qa-peer/sp-rem",
              machine: "qa-peer",
              revision: 1,
              title: "Beta Peer",
              ownActivity: "completed",
              lastTurn: 1,
              seenTurn: 1,
              unread: false,
              residency: "live",
              transcriptId: "sid-peer-1",
              snapshot: {
                agent: "codex",
                machine: "qa-peer",
                cwd: "/home/qa/work/beta-app",
                transcriptId: "sid-peer-1",
              },
            });
          });

          // 1A. Explicit unloadThread retains peer focus & keep-header suppresses markTabSeen during bounce to alpha
          let curPeerUnloaded = false;
          let curPeerHeadSeq = 5;
          const peerSnap = {
            agent: "codex",
            machine: "qa-peer",
            cwd: "/home/qa/work/beta-app",
            transcriptId: "sid-peer-1",
          };
          const buildSnapRes = () => ({
            local_core_id: "local-1",
            machines: {
              "local-1": {
                head_seq: 10,
                projects: {},
                sessions: {
                  "tb-alpha-unr": mkSessionView({
                    id: "tb-alpha-unr",
                    spaceId: "sp-alpha-unr",
                    title: "Alpha Unread",
                    ownActivity: "completed",
                    lastTurn: 1,
                    seenTurn: 0,
                    unread: true,
                    residency: "live",
                  }),
                },
                deleted_tabs: [],
                settings: {},
              },
              "peer-1": {
                machine: "qa-peer",
                head_seq: curPeerHeadSeq,
                projects: {},
                sessions: {
                  "tb-r": mkSessionView({
                    id: "tb-r",
                    spaceId: "sp-rem",
                    machine: "qa-peer",
                    revision: 5,
                    title: "Beta Peer",
                    ownActivity: "completed",
                    lastTurn: 1,
                    seenTurn: 1,
                    unread: false,
                    residency: curPeerUnloaded ? "unloaded" : "live",
                    transcriptId: "sid-peer-1",
                    snapshot: peerSnap,
                  }),
                },
                deleted_tabs: [],
                settings: {},
              },
            },
            peers: [{ core_id: "peer-1", name: "qa-peer", state: "connected" }],
          });

          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, livePeerPane];
          host.terminals = [liveAlphaTerm, livePeerTerm];
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          host.shared.set("keep.daemonStatus", { status: "disconnected" });
          host.wsMockActive = true;
          host.rpcHandler = async (method) => {
            if (method === "state.snapshot") return buildSnapRes();
            if (method === "peers.list") return { peers: [{ core_id: "peer-1", name: "qa-peer", state: "connected" }] };
            if (method === "session.unload") {
              curPeerUnloaded = true;
              return {
                unloaded: true,
                session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
              };
            }
            if (method === "session.delete") return { deleted: true };
            return {};
          };
          core.stopDaemonSync({ disconnect: true });
          const { view: khRetView, cx: khRetCx } = mountView("keep-header");
          for (
            let i = 0;
            i < 40 && (!core.isDaemonConnected() || core.getState().sessions["qa-peer/tb-r"]?.revision !== 5);
            i++
          ) {
            await flushAsync();
            await flushAsync();
          }
          assert.equal(core.isDaemonConnected(), true, "KeepHeader daemon sync connected cleanly");
          khRetView.render(khRetCx);

          const unloadRes = await core.unloadThread("qa-peer/tb-r", true);
          assert.equal(unloadRes, true, "explicit unloadThread succeeds cleanly");
          assert.equal(
            host.shared.get("keep.focusRetain")?.tabId,
            "qa-peer/tb-r",
            "explicit unload arms cross-isolate focusRetain"
          );

          // Simulate herdr-app terminal_ended bounce to local unread alpha BEFORE mirror_sync pulls keep-dormant
          host.spaces = [localAlphaUnread];
          host.panes = [liveAlphaPane];
          host.terminals = [liveAlphaTerm];
          host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
          host.runs.length = 0;
          khRetView.render(khRetCx);
          await flushAsync();
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "keep-header preserves alpha unread during transient unload bounce"
          );

          // Simulate mirror_sync restoring qa-peer/tb-r with keep-dormant -> keep-header syncHostChrome restores focus
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, dormantPeerPane];
          khRetView.render(khRetCx);
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "keep-header syncHostChrome restores tab.select to qa-peer/tb-r once keep-dormant appears"
          );
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          khRetView.render(khRetCx);
          assert.equal(host.shared.get("keep.focusRetain"), null, "focusRetain clears once keep-dormant is focused");

          // 1B-1. Auto-unload Ordering 2A: session.upserted arrives BEFORE terminal_ended bounce
          curPeerUnloaded = false;
          core.mutateState((d) => {
            d.sessions["qa-peer/tb-r"] = { ...d.sessions["qa-peer/tb-r"], residency: "live" };
          });
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, livePeerPane];
          host.terminals = [liveAlphaTerm, livePeerTerm];
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          khRetView.render(khRetCx);
          host._activeWsPush?.({
            type: "event",
            event: "session.upserted",
            core_id: "peer-1",
            seq: ++curPeerHeadSeq,
            data: {
              machine: "qa-peer",
              session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
            },
          });
          await flushAsync();
          assert.equal(
            host.shared.get("keep.focusRetain")?.tabId,
            "qa-peer/tb-r",
            "Ordering 2A: session.upserted arms focusRetain while tab focused"
          );
          host.spaces = [localAlphaUnread];
          host.panes = [liveAlphaPane];
          host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
          khRetView.render(khRetCx);
          await flushAsync();
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "Ordering 2A preserves alpha unread during bounce"
          );
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, dormantPeerPane];
          host.runs.length = 0;
          khRetView.render(khRetCx);
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "Ordering 2A restores qa-peer/tb-r once keep-dormant appears"
          );
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          khRetView.render(khRetCx);

          // 1B-2. Auto-unload Ordering 2B: bounce to alpha arrives BEFORE session.upserted (residency: unloaded)
          curPeerUnloaded = false;
          core.mutateState((d) => {
            d.sessions["qa-peer/tb-r"] = { ...d.sessions["qa-peer/tb-r"], residency: "live" };
          });
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, livePeerPane];
          host.terminals = [liveAlphaTerm, livePeerTerm];
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          khRetView.render(khRetCx);

          // Step 1: terminal_ended kills peer pane & jumps focus to alpha FIRST
          host.spaces = [localAlphaUnread];
          host.panes = [liveAlphaPane];
          host.terminals = [liveAlphaTerm];
          host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
          khRetView.render(khRetCx);
          assert.equal(
            host.shared.get("keep.focusTrack")?.prevTabVanished,
            true,
            "Ordering 2B tracks vanished prevTab"
          );

          // Step 2: mirror_sync restores keep-dormant, then session.upserted (residency: unloaded) arrives via daemon event bus
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, dormantPeerPane];
          host.runs.length = 0;
          host._activeWsPush?.({
            type: "event",
            event: "session.upserted",
            core_id: "peer-1",
            seq: ++curPeerHeadSeq,
            data: {
              machine: "qa-peer",
              session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
            },
          });
          await flushAsync();
          khRetView.render(khRetCx);
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "Ordering 2B: session.upserted after bounce arms focusRetain and restores qa-peer/tb-r"
          );
          khRetView.close?.();

          // 1B-3. Retry Timer Recovery: KeepHeader retries tab.select after 100ms when 1st attempt is dropped/overwritten
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, dormantPeerPane];
          host.terminals = [liveAlphaTerm];
          host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          const { view: khRetryView, cx: khRetryCx } = mountView("keep-header");
          for (
            let i = 0;
            i < 40 && (!core.isDaemonConnected() || core.getState().sessions["qa-peer/tb-r"]?.revision !== 5);
            i++
          ) {
            await flushAsync();
            await flushAsync();
          }
          core.armFocusRetain("qa-peer/tb-r", "unload");
          host.runs.length = 0;
          khRetryView.render(khRetryCx);
          assert.equal(
            host.runs.filter((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r").length,
            1,
            "Retry Timer Recovery: initial render fires attempt 1 tab.select"
          );
          assert.ok(
            khRetryView._cancelFocusRetainTimer,
            "Retry Timer Recovery: KeepHeader schedules 100ms retry timer"
          );
          const retryDeadline = Date.now() + 1500;
          while (Date.now() < retryDeadline) {
            await new Promise((r) => setTimeout(r, 15));
            await flushAsync();
            khRetryView.render(khRetryCx);
            if (host.runs.filter((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r").length >= 2) break;
          }
          assert.equal(
            host.runs.filter((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r").length,
            2,
            "Retry Timer Recovery: attempt 2 tab.select fires after 100ms retry timer"
          );
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          khRetryView.render(khRetryCx);
          assert.equal(
            host.shared.get("keep.focusRetain"),
            null,
            "Retry Timer Recovery: clears focusRetain once focused"
          );
          assert.equal(
            khRetryView._cancelFocusRetainTimer,
            null,
            "Retry Timer Recovery: clears retry timer once focused"
          );
          khRetryView.close?.();

          // 1B-4. Same-Frame CAS Bounce (prevTabHasDormant): single-step jump to alpha while dormant peer pane already present
          curPeerUnloaded = false;
          core.mutateState((d) => {
            d.sessions["qa-peer/tb-r"] = { ...d.sessions["qa-peer/tb-r"], residency: "live" };
          });
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, livePeerPane];
          host.terminals = [liveAlphaTerm, livePeerTerm];
          host.focused = { space: "qa-peer/sp-rem", tab: "qa-peer/tb-r", pane: "qa-peer/p-r" };
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          core.stopDaemonSync({ disconnect: true });
          const { view: khCasView, cx: khCasCx } = mountView("keep-header");
          for (
            let i = 0;
            i < 40 && (!core.isDaemonConnected() || core.getState().sessions["qa-peer/tb-r"]?.revision !== 5);
            i++
          ) {
            await flushAsync();
            await flushAsync();
          }
          khCasView.render(khCasCx);

          // Single frame jump: alpha focused WHILE peer space already shows keep-dormant pane
          host.spaces = [localAlphaUnread, peerSpace];
          host.panes = [liveAlphaPane, dormantPeerPane];
          host.terminals = [liveAlphaTerm];
          host.focused = { space: "sp-alpha-unr", tab: "tb-alpha-unr", pane: "p-alpha-unr" };
          khCasView.render(khCasCx);
          assert.equal(
            host.shared.get("keep.focusTrack")?.prevTabVanished,
            true,
            "Same-Frame CAS Bounce: prevTabVanished detected via prevTabHasDormant"
          );
          host.runs.length = 0;
          host._activeWsPush?.({
            type: "event",
            event: "session.upserted",
            core_id: "peer-1",
            seq: ++curPeerHeadSeq,
            data: {
              machine: "qa-peer",
              session: { ...core.getState().sessions["qa-peer/tb-r"], id: "tb-r", residency: "unloaded" },
            },
          });
          await flushAsync();
          khCasView.render(khCasCx);
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "Same-Frame CAS Bounce: restores qa-peer/tb-r cleanly"
          );
          khCasView.close?.();

          // 1C. Explicit user selectThread cancels focusRetain immediately
          core.armFocusRetain("qa-peer/tb-r", "unload");
          core.selectThread("tb-alpha-unr");
          assert.equal(host.shared.get("keep.focusRetain"), null, "user selectThread cancels active focusRetain");

          // 1D. deleteThread cancels focusRetain immediately
          core.armFocusRetain("qa-peer/tb-r", "unload");
          host.rpcHandler = async () => ({ deleted: true });
          await core.deleteThread("qa-peer/tb-r", true);
          assert.equal(host.shared.get("keep.focusRetain"), null, "deleteThread cancels active focusRetain");
        } finally {
          core.closeProjectHome();
          core.stopDaemonSync({ disconnect: true });
          host.wsMockActive = savedWsActive;
          host.rpcHandler = savedRpcHandler;
          host.spaces = savedSpaces;
          host.panes = savedPanes;
          host.terminals = savedTerms;
          host.focused = savedFocused;
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          host.shared.set("keep.rpcOutbox", savedOutbox ?? []);
          core.mutateState((d) => {
            delete d.sessions["qa-peer/tb-r"];
            delete d.sessions["tb-alpha-unr"];
          });
        }
      }

      // 1B-4 .. 1B-7: Round 6 cross-tunnel focus retention, alpha.unread preservation, vanish hold, manual switch, snapshot transition
      {
        const savedWsActive = host.wsMockActive;
        const savedRpcHandler = host.rpcHandler;
        const savedSpaces = host.spaces;
        const savedPanes = host.panes;
        const savedTerms = host.terminals;
        const savedFocused = host.focused;
        const savedOutbox = host.shared.get("keep.rpcOutbox");
        const savedLayout = host.layout;

        const makeRemoteSnap = ({ peerUnloaded = false, alphaUnread = true } = {}) => ({
          local_core_id: "local-1",
          machines: {
            "local-1": {
              machine: null,
              projects: {},
              sessions: {
                "tb-alpha-unr": mkSessionView({
                  id: "tb-alpha-unr",
                  spaceId: "sp-alpha",
                  title: "Alpha Unread",
                  unread: alphaUnread,
                  lastTurn: 1,
                  seenTurn: alphaUnread ? 0 : 1,
                  residency: "live",
                }),
              },
              settings: {},
            },
            "peer-qa": {
              machine: "qa-peer",
              projects: {},
              sessions: {
                "tb-r": mkSessionView({
                  id: "tb-r",
                  spaceId: "sp-peer",
                  machine: "qa-peer",
                  title: "Remote Peer",
                  residency: peerUnloaded ? "unloaded" : "live",
                  shelf: "active",
                  snapshot: { machine: "qa-peer", agent: "claude", title: "Remote Peer" },
                }),
              },
              settings: {},
            },
          },
          peers: [{ core_id: "peer-qa", name: "qa-peer", state: "connected" }],
        });

        const seedDualFocusSpaces = ({ peerDormant = false, peerPresent = true } = {}) => {
          host.spaces = [
            {
              id: "sp-alpha",
              name: "Alpha",
              active: false,
              tabs: [{ id: "tb-alpha-unr", active: false, title: "Alpha Unread" }],
            },
            {
              id: "sp-peer",
              name: "qa-peer",
              machine: "qa-peer",
              active: true,
              tabs: peerPresent ? [{ id: "qa-peer/tb-r", active: true, title: "Remote Peer" }] : [],
            },
          ];
          host.panes = [
            { pane: "p-a", tab: "tb-alpha-unr", terminal: "term-a" },
            ...(peerPresent
              ? [
                  peerDormant
                    ? { pane: "p-dorm-r", tab: "qa-peer/tb-r", mod: "keep-dormant" }
                    : { pane: "p-r", tab: "qa-peer/tb-r", terminal: "term-r" },
                ]
              : []),
          ];
          host.terminals = [
            { address: "term-a", state: "running" },
            ...(peerPresent && !peerDormant ? [{ address: "term-r", state: "running" }] : []),
          ];
        };

        let markSeenCalls1b = [];
        let mockPeerUnloaded1b = false;
        let mockAlphaUnread1b = true;
        const rpcFor1b = async (method, params) => {
          if (method === "state.snapshot") {
            return makeRemoteSnap({ peerUnloaded: mockPeerUnloaded1b, alphaUnread: mockAlphaUnread1b });
          }
          if (method === "session.mark_seen") {
            markSeenCalls1b.push(params);
            if (params?.tab_id === "tb-alpha-unr") {
              mockAlphaUnread1b = false;
              host.pushWsEvent({
                type: "event",
                event: "session.upserted",
                core_id: "local-1",
                data: {
                  core_id: "local-1",
                  machine: null,
                  session: mkSessionView({
                    id: "tb-alpha-unr",
                    spaceId: "sp-alpha",
                    title: "Alpha Unread",
                    unread: false,
                    lastTurn: 1,
                    seenTurn: params.seen_turn || 1,
                    residency: "live",
                  }),
                },
              });
            }
          }
          return {};
        };

        try {
          // 1B-4: Remote unload focus bounce preserves sibling alpha.unread === true and restores qa-peer/tb-r
          core.stopDaemonSync({ disconnect: true });
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          seedDualFocusSpaces({ peerDormant: false });
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
          host.wsMockActive = true;
          markSeenCalls1b = [];
          mockPeerUnloaded1b = false;
          mockAlphaUnread1b = true;
          host.rpcHandler = rpcFor1b;

          const { view: kh4, cx: cx4 } = mountView("keep-header", { overlay: "self-kh-1b4" });
          await flushAsync();
          await flushAsync();
          assert.equal(core.isDaemonConnected(), true, "1B-4: daemon connected");
          kh4.render(cx4);
          await flushAsync();
          assert.equal(host.shared.get("keep.focusTrack")?.currentTab, "qa-peer/tb-r");
          assert.equal(core.getState().sessions["tb-alpha-unr"]?.unread, true);

          host.runs.length = 0;
          seedDualFocusSpaces({ peerDormant: true });
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          host.pushWsEvent({
            type: "event",
            event: "session.upserted",
            core_id: "peer-qa",
            data: {
              core_id: "peer-qa",
              machine: "qa-peer",
              session: mkSessionView({
                id: "tb-r",
                spaceId: "sp-peer",
                machine: "qa-peer",
                title: "Remote Peer",
                residency: "unloaded",
                shelf: "active",
                snapshot: { machine: "qa-peer", agent: "claude", title: "Remote Peer" },
              }),
            },
          });
          await flushAsync();
          kh4.render(cx4);
          await flushAsync();
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "1B-4: focus restored to qa-peer/tb-r"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "1B-4: alpha.unread stays true across focus bounce"
          );
          kh4.close?.();

          // 1B-5: Cycle 2 race — bounce + session.upserted(unloaded) arrive BEFORE KeepHeader.render()
          core.stopDaemonSync({ disconnect: true });
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          seedDualFocusSpaces({ peerDormant: false });
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
          const { view: kh5, cx: cx5 } = mountView("keep-header", { overlay: "self-kh-1b5" });
          await flushAsync();
          await flushAsync();
          assert.equal(core.isDaemonConnected(), true, "1B-5: daemon connected");
          kh5.render(cx5);
          await flushAsync();

          host.runs.length = 0;
          seedDualFocusSpaces({ peerDormant: true });
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          // Emit session.upserted BEFORE render runs: shouldRetainFocusForTransition must trackObservedFocus first!
          host.pushWsEvent({
            type: "event",
            event: "session.upserted",
            core_id: "peer-qa",
            data: {
              core_id: "peer-qa",
              machine: "qa-peer",
              session: mkSessionView({
                id: "tb-r",
                spaceId: "sp-peer",
                machine: "qa-peer",
                title: "Remote Peer",
                residency: "unloaded",
                shelf: "active",
                snapshot: { machine: "qa-peer", agent: "claude", title: "Remote Peer" },
              }),
            },
          });
          await flushAsync();
          assert.equal(
            host.shared.get("keep.focusRetain")?.tabId,
            "qa-peer/tb-r",
            "1B-5: applySessionUpsertedEvent arms focusRetain even when bounce happened before render"
          );
          kh5.render(cx5);
          await flushAsync();
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "1B-5: Cycle 2 race restores qa-peer/tb-r"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "1B-5: Cycle 2 race preserves alpha.unread"
          );
          kh5.close?.();

          // 1B-6A: Pre-session.upserted bounce with keep-dormant visible -> auto-arm & preserve alpha.unread
          core.stopDaemonSync({ disconnect: true });
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          seedDualFocusSpaces({ peerDormant: false });
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
          const { view: kh6a, cx: cx6a } = mountView("keep-header", { overlay: "self-kh-1b6a" });
          await flushAsync();
          await flushAsync();
          kh6a.render(cx6a);
          await flushAsync();

          host.runs.length = 0;
          seedDualFocusSpaces({ peerDormant: true });
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          // NOTE: sessions["qa-peer/tb-r"].residency is STILL live (session.upserted hasn't arrived yet)
          kh6a.render(cx6a);
          await flushAsync();
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "1B-6A: pre-patch keep-dormant bounce auto-arms and restores focus"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "1B-6A: pre-patch bounce protects alpha.unread"
          );
          kh6a.close?.();

          // 1B-6B: Temporary vanish hold + 100ms retry timer preserved across identical syncSig + notify() fires
          core.stopDaemonSync({ disconnect: true });
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          seedDualFocusSpaces({ peerDormant: false });
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
          const vanishTimers = [];
          let notifyCount6b = 0;
          const cx6b = Object.assign(makeCx(), {
            notify() {
              notifyCount6b++;
            },
            timer: {
              after(ms, fn) {
                vanishTimers.push({ ms, fn });
              },
            },
          });
          const kh6b = new modClasses["keep-header"]();
          host.props = { overlay: "self-kh-1b6b" };
          kh6b.init?.(host.props, cx6b);
          await flushAsync();
          await flushAsync();
          kh6b.render(cx6b);
          await flushAsync();

          host.runs.length = 0;
          vanishTimers.length = 0;
          seedDualFocusSpaces({ peerPresent: false }); // briefly absent from spaces before keep-dormant appears
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          kh6b.render(cx6b);
          await flushAsync();
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "1B-6B: vanish hold suppresses markTabSeen on alpha"
          );
          assert.equal(kh6b._focusHoldActive, true, "1B-6B: _focusHoldActive set during vanish hold");
          assert.ok(
            kh6b._cancelFocusRetainTimer && vanishTimers.length === 1 && vanishTimers[0].ms === 100,
            "1B-6B: 100ms retry timer scheduled"
          );
          // Second render with identical syncSig must NOT cancel the hold timer
          kh6b.render(cx6b);
          await flushAsync();
          assert.ok(
            kh6b._cancelFocusRetainTimer,
            "1B-6B: identical syncSig preserves _cancelFocusRetainTimer while _focusHoldActive"
          );
          const prevNotify6b = notifyCount6b;
          vanishTimers.pop().fn();
          assert.equal(kh6b._cancelFocusRetainTimer, null, "1B-6B: firing 100ms timer clears handle");
          assert.equal(kh6b._lastSyncSig, "", "1B-6B: firing 100ms timer clears _lastSyncSig for re-check");
          assert.ok(notifyCount6b > prevNotify6b, "1B-6B: firing 100ms timer invokes notify()");
          kh6b.close?.();

          // 1B-6C: Manual switch away from dormant tab -> 0 snap-back, alpha.unread clears
          core.stopDaemonSync({ disconnect: true });
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          markSeenCalls1b = [];
          mockPeerUnloaded1b = true;
          mockAlphaUnread1b = true;
          host.rpcHandler = rpcFor1b;
          seedDualFocusSpaces({ peerDormant: true });
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-dorm-r" };
          const { view: kh6c, cx: cx6c } = mountView("keep-header", { overlay: "self-kh-1b6c" });
          await flushAsync();
          await flushAsync();
          kh6c.render(cx6c);
          await flushAsync();

          // Part 1: Sidebar click immediately after tab became dormant (tests USER_SELECT_GRACE_MS)
          host.runs.length = 0;
          core.selectThread("tb-alpha-unr");
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          kh6c.render(cx6c);
          await flushAsync();
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6C Part 1: manual selectThread never snaps back to dormant peer"
          );
          assert.ok(
            markSeenCalls1b.some((c) => c.tab_id === "tb-alpha-unr"),
            "1B-6C Part 1: manual switch sent mark_seen RPC"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            false,
            "1B-6C Part 1: manual switch clears alpha.unread"
          );

          // Part 2: Native pane switch without lastUserSelect once already settled on dormant tab
          mockAlphaUnread1b = true;
          markSeenCalls1b = [];
          core.mutateState((d) => {
            if (d.sessions["tb-alpha-unr"]) {
              d.sessions["tb-alpha-unr"].unread = true;
              d.sessions["tb-alpha-unr"].seenTurn = 0;
            }
          });
          host.shared.set("keep.lastUserSelect", null);
          host.shared.set("keep.focusRetain", null);
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-dorm-r" };
          kh6c.render(cx6c);
          await flushAsync();
          // Age currentTabDormantSince past FOCUS_VANISH_HOLD_MS
          const trk = host.shared.get("keep.focusTrack");
          host.shared.set("keep.focusTrack", { ...trk, currentTabDormantSince: 0 });
          host.runs.length = 0;
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          kh6c.render(cx6c);
          await flushAsync();
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6C Part 2: native switch from dormant tab does not snap back"
          );
          assert.ok(
            markSeenCalls1b.some((c) => c.tab_id === "tb-alpha-unr"),
            "1B-6C Part 2: native switch sent mark_seen RPC"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            false,
            "1B-6C Part 2: native switch clears alpha.unread"
          );
          kh6c.close?.();

          // 1B-6D (#47): Already dormant+unloaded tab within 1.2s must not pull focus back.
          // Drives real peerDormant: false -> true transitions without mutating currentTabDormantSince.
          const transitionPeerToDormantUnloaded = async (view, cx) => {
            host.shared.set("keep.focusRetain", null);
            host.shared.set("keep.focusTrack", null);
            host.shared.set("keep.lastUserSelect", null);
            seedDualFocusSpaces({ peerDormant: false });
            host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
            view.render(cx);
            await flushAsync();
            seedDualFocusSpaces({ peerDormant: true });
            host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-dorm-r" };
            view.render(cx);
            await flushAsync();
          };
          const addCliTab = (id) => {
            host.spaces = [
              ...host.spaces,
              { id: `sp-${id}`, name: id, folder: `/tmp/${id}`, tabs: [{ id, title: id }] },
            ];
            host.panes = [...host.panes, { pane: `p-${id}`, tab: id, terminal: `t-${id}`, cwd: `/tmp/${id}` }];
            host.terminals = [
              ...host.terminals,
              { address: `t-${id}`, state: "running", cwd: `/tmp/${id}`, command: "zsh" },
            ];
          };
          core.stopDaemonSync({ disconnect: true });
          markSeenCalls1b = [];
          mockPeerUnloaded1b = true;
          mockAlphaUnread1b = true;
          host.rpcHandler = rpcFor1b;
          const { view: kh6d, cx: cx6d } = mountView("keep-header", { overlay: "self-kh-1b6d" });
          await flushAsync();
          await flushAsync();

          // Case 1A: CLI tab.new added + focused in the same frame within 1.2s
          await transitionPeerToDormantUnloaded(kh6d, cx6d);
          addCliTab("tb-cli-1a");
          host.runs.length = 0;
          host.focused = { space: "sp-tb-cli-1a", tab: "tb-cli-1a", pane: "p-tb-cli-1a" };
          kh6d.render(cx6d);
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6D Case 1A: CLI tab.new within 1.2s never pulls focus back to archived dormant tab"
          );
          assert.equal(host.shared.get("keep.focusRetain"), null, "1B-6D Case 1A: focusRetain stays null");

          // Case 1B: CLI tab.new appears in allSpaces one render BEFORE focus moves to it
          await transitionPeerToDormantUnloaded(kh6d, cx6d);
          addCliTab("tb-cli-1b");
          kh6d.render(cx6d); // pre-focus render absorbs tb-cli-1b into seenTabs while marking it in recentNewTabs
          await flushAsync();
          host.runs.length = 0;
          host.focused = { space: "sp-tb-cli-1b", tab: "tb-cli-1b", pane: "p-tb-cli-1b" };
          kh6d.render(cx6d);
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6D Case 1B: pre-focus allSpaces render still recognizes newly created tab"
          );
          assert.equal(host.shared.get("keep.focusRetain"), null, "1B-6D Case 1B: focusRetain stays null");

          // Case 2: Existing unread tab native focus switch within 1.2s from already dormant+unloaded tab
          mockAlphaUnread1b = true;
          markSeenCalls1b = [];
          core.mutateState((d) => {
            if (d.sessions["tb-alpha-unr"]) {
              d.sessions["tb-alpha-unr"].unread = true;
              d.sessions["tb-alpha-unr"].seenTurn = 0;
            }
          });
          await transitionPeerToDormantUnloaded(kh6d, cx6d);
          host.runs.length = 0;
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          kh6d.render(cx6d);
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6D Case 2: native switch to existing tab within 1.2s never snaps back to unloaded dormant tab"
          );
          assert.ok(
            markSeenCalls1b.some((c) => c.tab_id === "tb-alpha-unr"),
            "1B-6D Case 2: native switch sends mark_seen RPC"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            false,
            "1B-6D Case 2: native switch clears alpha.unread"
          );

          // Case 3: Real unload bounce — live term coexists with keep-dormant, exits without manual timestamp
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          seedDualFocusSpaces({ peerDormant: true });
          host.panes = [
            ...host.panes,
            { pane: "p-r-live-tmp", tab: "qa-peer/tb-r", terminal: "qa-peer/t-r", cwd: "/tmp/peer" },
          ];
          host.terminals = [
            ...host.terminals,
            { address: "qa-peer/t-r", state: "running", cwd: "/tmp/peer", command: "claude" },
          ];
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-dorm-r" };
          kh6d.render(cx6d);
          await flushAsync();
          seedDualFocusSpaces({ peerDormant: true });
          host.runs.length = 0;
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          kh6d.render(cx6d);
          await flushAsync();
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "1B-6D Case 3: real unload bounce (live term lost while dormant) still restores focus"
          );

          // Case 4: Existing focusRetain cleared on new tab even after pre-focus render + intermediate same-tab update
          await transitionPeerToDormantUnloaded(kh6d, cx6d);
          core.armFocusRetain("qa-peer/tb-r", "unload");
          addCliTab("tb-cli-4");
          host.panes = host.panes.filter((p) => p.tab !== "tb-cli-4");
          kh6d.render(cx6d); // pre-focus render sees tb-cli-4 before focus moves
          await flushAsync();
          host.focused = { space: "sp-tb-cli-4", tab: "tb-cli-4", pane: "p-tb-cli-4" };
          core.trackObservedFocus(host.focused, host.spaces, host.panes, host.terminals);
          // Simulate shell pane spawning in tb-cli-4 before reconcileFocusRetain runs
          host.panes = [
            ...host.panes,
            { pane: "p-tb-cli-4", tab: "tb-cli-4", terminal: "t-tb-cli-4", cwd: "/tmp/tb-cli-4" },
          ];
          host.runs.length = 0;
          kh6d.render(cx6d);
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6D Case 4: existing focusRetain clears on new tab even after pre-focus and same-tab updates"
          );
          assert.equal(host.shared.get("keep.focusRetain"), null, "1B-6D Case 4: focusRetain cleared on new tab");

          // Case 5: Transient null focus between dormant tab and CLI tab.new
          await transitionPeerToDormantUnloaded(kh6d, cx6d);
          host.focused = null;
          kh6d.render(cx6d);
          await flushAsync();
          addCliTab("tb-cli-5");
          host.runs.length = 0;
          host.focused = { space: "sp-tb-cli-5", tab: "tb-cli-5", pane: "p-tb-cli-5" };
          kh6d.render(cx6d);
          await flushAsync();
          assert.equal(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            false,
            "1B-6D Case 5: transient null focus before tab.new never pulls focus back"
          );

          // Case 6: Existing peer tab disappearing for one frame and reappearing is not classified as new
          await transitionPeerToDormantUnloaded(kh6d, cx6d);
          const fullSpaces6 = [...host.spaces];
          host.spaces = fullSpaces6.filter((sp) => sp.id !== "sp-alpha");
          kh6d.render(cx6d);
          await flushAsync();
          host.spaces = fullSpaces6;
          kh6d.render(cx6d);
          await flushAsync();
          const trk6 = host.shared.get("keep.focusTrack");
          assert.equal(
            Boolean(trk6?.recentNewTabs?.["tb-alpha-unr"]),
            false,
            "1B-6D Case 6: reappearing existing tab is not misclassified as recently created"
          );
          kh6d.close?.();

          // 1B-7: state.snapshot transition unloaded false -> true retains focus & protects alpha.unread
          core.stopDaemonSync({ disconnect: true });
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          markSeenCalls1b = [];
          mockPeerUnloaded1b = false;
          mockAlphaUnread1b = true;
          host.rpcHandler = rpcFor1b;
          seedDualFocusSpaces({ peerDormant: false });
          host.focused = { space: "sp-peer", tab: "qa-peer/tb-r", pane: "p-r" };
          const { view: kh7, cx: cx7 } = mountView("keep-header", { overlay: "self-kh-1b7" });
          await flushAsync();
          await flushAsync();
          kh7.render(cx7);
          await flushAsync();

          host.runs.length = 0;
          seedDualFocusSpaces({ peerDormant: true });
          host.focused = { space: "sp-alpha", tab: "tb-alpha-unr", pane: "p-a" };
          host.pushWsEvent({
            type: "event",
            event: "state.snapshot",
            core_id: "peer-qa",
            data: {
              core_id: "peer-qa",
              snapshot: makeRemoteSnap({ peerUnloaded: true, alphaUnread: true }).machines["peer-qa"],
            },
          });
          await flushAsync();
          assert.equal(
            host.shared.get("keep.focusRetain")?.tabId,
            "qa-peer/tb-r",
            "1B-7: applySingleMachineSnapshot arms focusRetain on state.snapshot unload"
          );
          kh7.render(cx7);
          await flushAsync();
          assert.ok(
            host.runs.some((r) => r.cmd === "tab.select" && r.args?.id === "qa-peer/tb-r"),
            "1B-7: state.snapshot unload restores focus to qa-peer/tb-r"
          );
          assert.equal(
            core.getState().sessions["tb-alpha-unr"]?.unread,
            true,
            "1B-7: state.snapshot unload preserves alpha.unread"
          );
          assert.equal(markSeenCalls1b.length, 0, "1B-7: zero mark_seen RPCs on snapshot unload bounce");
          kh7.close?.();

          console.log(
            "PASS 1B-4..1B-7: alpha.unread protection, Cycle 2 race, pre-patch/vanish hold, manual switch, state.snapshot unload focus retention"
          );
        } finally {
          core.closeProjectHome();
          core.stopDaemonSync({ disconnect: true });
          host.wsMockActive = savedWsActive;
          host.rpcHandler = savedRpcHandler;
          host.spaces = savedSpaces;
          host.panes = savedPanes;
          host.terminals = savedTerms;
          host.focused = savedFocused;
          host.layout = savedLayout;
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          host.shared.set("keep.rpcOutbox", savedOutbox ?? []);
          core.mutateState((d) => {
            delete d.sessions["qa-peer/tb-r"];
            delete d.sessions["tb-alpha-unr"];
          });
        }
      }

      // 1E: Lifecycle RPC delegation to keep-header + rawDomainState shouldResume + error rollback + stranded transient recovery
      {
        const savedWsActive = host.wsMockActive;
        const savedRpcHandler = host.rpcHandler;
        const savedSpaces = host.spaces;
        const savedPanes = host.panes;
        const savedTerms = host.terminals;
        const savedFocused = host.focused;
        const savedLayout = host.layout;
        const savedOutbox = host.shared.get("keep.rpcOutbox");

        const seed1eSessions = () => ({
          "tb-1e-dorm": mkSessionView({
            id: "tb-1e-dorm",
            spaceId: "sp-1e",
            title: "Dormant",
            shelf: "active",
            residency: "unloaded",
            snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Dormant" },
          }),
          "tb-1e-stl": mkSessionView({
            id: "tb-1e-stl",
            spaceId: "sp-1e",
            title: "Settled Unloaded",
            shelf: "settled",
            residency: "unloaded",
            snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Settled Unloaded" },
          }),
          "tb-1e-live": mkSessionView({
            id: "tb-1e-live",
            spaceId: "sp-1e",
            title: "Live Idle",
            shelf: "active",
            residency: "live",
          }),
          "tb-1e-del": mkSessionView({
            id: "tb-1e-del",
            spaceId: "sp-1e",
            title: "To Delete",
            shelf: "active",
            residency: "unloaded",
          }),
          "tb-1e-err": mkSessionView({
            id: "tb-1e-err",
            spaceId: "sp-1e",
            title: "Error Rollback",
            shelf: "settled",
            residency: "unloaded",
            snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Error Rollback" },
          }),
        });

        const reset1eWorkspace = () => {
          host.spaces = [
            {
              id: "sp-1e",
              name: "Alpha",
              active: true,
              folder: "/tmp/alpha",
              tabs: [
                { id: "tb-1e-dorm", active: true, title: "Dormant" },
                { id: "tb-1e-stl", active: false, title: "Settled Unloaded" },
                { id: "tb-1e-live", active: false, title: "Live Idle" },
                { id: "tb-1e-del", active: false, title: "To Delete" },
                { id: "tb-1e-err", active: false, title: "Error Rollback" },
              ],
            },
          ];
          host.panes = [
            { pane: "p-1e-dorm", tab: "tb-1e-dorm", mod: "keep-dormant" },
            { pane: "p-1e-stl", tab: "tb-1e-stl", mod: "keep-dormant" },
            { pane: "p-1e-live", tab: "tb-1e-live", terminal: "term-1e-live" },
            { pane: "p-1e-del", tab: "tb-1e-del", mod: "keep-dormant" },
            { pane: "p-1e-err", tab: "tb-1e-err", mod: "keep-dormant" },
          ];
          host.terminals = [{ address: "term-1e-live", state: "idle" }];
          host.focused = { space: "sp-1e", tab: "tb-1e-dorm", pane: "p-1e-dorm" };
          resetLayout();
          host.layout.children = [{ id: "header", hidden: false }, ...(host.layout.children || [])];
        };

        try {
          // 1E-a: Non-owner transient calls queue to keep.rpcActions with zero direct RPC calls
          core.stopDaemonSync({ disconnect: true });
          await core.releaseTransientRpcClient().catch(() => {});
          reset1eWorkspace();
          host.wsMockActive = true;
          const directRpcs = [];
          host.rpcHandler = async (method, params) => {
            directRpcs.push({ method, params });
            return {};
          };
          core.mutateState((d) => {
            d.sessions = { ...d.sessions, ...seed1eSessions() };
            d.settings = { ...core.getSettings(), autoResumeOnUnsettle: true };
          });
          host.shared.set("keep.daemonStatus", { status: "connected" });
          host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
          host.shared.set("keep.rpcActions", []);
          host.shared.set("keep.rpcOutbox", []);
          host.runs.length = 0;

          const r1 = await core.resumeThread("tb-1e-dorm", null, { unsettle: true });
          const u1 = core.unsettleThread("tb-1e-stl");
          const un1 = await core.unloadThread("tb-1e-live", true);
          const del1 = await core.deleteThread("tb-1e-del", true);
          assert.equal(r1, true);
          assert.equal(u1, true);
          assert.equal(un1, true);
          assert.equal(del1, true);
          assert.equal(
            directRpcs.length,
            0,
            "1E-a: transient caller executes ZERO direct daemon RPCs when keep-header owns daemon sync"
          );
          assert.ok(
            host.runs.filter((r) => r.cmd === "keep-header.flush_actions").length >= 4,
            "1E-a: wakes keep-header.flush_actions"
          );
          assert.equal(
            core.getState().sessions["tb-1e-stl"]?.residency,
            "unloaded",
            "1E-a: in-flight resume does not flip residency"
          );
          assert.ok(core.getState().sessions["tb-1e-stl"]?.resuming, "1E-a: queued compound resume is in flight");
          assert.equal(
            host.shared.get("keep.state")?.sessions["tb-1e-stl"]?.residency,
            "unloaded",
            "1E-a: rawDomainState retains residency=unloaded"
          );

          const queuedActions = [...(host.shared.get("keep.rpcActions") || [])];
          assert.equal(queuedActions.length, 4, "1E-a: all 4 lifecycle actions queued in keep.rpcActions");
          assert.equal(
            "_delegatedFromUi" in (queuedActions.find((a) => a.kind === "resume")?.opts || {}),
            false,
            "1E-a: queued resume opts exclude _delegatedFromUi"
          );

          // 1E-b: Owner KeepHeader flushes delegated actions, strips _delegatedFromUi, honors rawDomainState, and rolls back errors
          const ownerRpcs = [];
          let rejectSettle;
          let holdUnload = false;
          let finishUnload;
          let failUnload;
          host.rpcHandler = async (method, params) => {
            ownerRpcs.push({ method, params });
            if (method === "state.snapshot") {
              return {
                local_core_id: "local-1",
                machines: {
                  "local-1": {
                    machine: null,
                    projects: {},
                    sessions: seed1eSessions(),
                    settings: { autoResumeOnUnsettle: true },
                  },
                },
                peers: [],
              };
            }
            if (method === "session.resume") {
              return { resumed: true, session: { ...seed1eSessions()["tb-1e-dorm"], residency: "live" } };
            }
            if (method === "session.settle") {
              if (params?.tab_id === "tb-1e-err") {
                return new Promise((_, reject) => {
                  rejectSettle = reject;
                });
              }
              if (params?.tab_id === "tb-1e-stl") {
                return {
                  ok: true,
                  resumed: true,
                  session: { ...seed1eSessions()["tb-1e-stl"], shelf: "active", residency: "live" },
                };
              }
              return {};
            }
            if (method === "session.unload") {
              if (holdUnload)
                return new Promise((resolve, reject) => {
                  finishUnload = resolve;
                  failUnload = reject;
                });
              return { unloaded: true, session: { ...seed1eSessions()["tb-1e-live"], residency: "unloaded" } };
            }
            if (method === "session.delete") {
              return { ok: true, deleted: true };
            }
            return {};
          };

          const { view: kh1e, cx: cx1e } = mountView("keep-header", { overlay: "self-kh-1e" });
          await flushAsync();
          await flushAsync();
          // Restore delegated queue + optimistic states as written by transient context, then flush via KeepHeader.render()
          assert.equal(
            Boolean(core.getState().sessions["tb-1e-live"]?.unloading),
            false,
            "owner restart clears queued unload"
          );
          assert.equal(core.getState().ui.toast?.message, core.t("toast.notSent"));
          host.shared.set("keep.rpcActions", queuedActions);
          kh1e.render(cx1e);
          await flushAsync();
          await flushAsync();

          const resumeCall = ownerRpcs.find((c) => c.method === "session.resume");
          assert.ok(resumeCall, "1E-b: KeepHeader executed delegated session.resume");
          assert.equal(
            "_delegatedFromUi" in (resumeCall.params || {}),
            false,
            "1E-b: _delegatedFromUi stripped from wire session.resume params"
          );
          assert.equal(resumeCall.params?.unsettle, true, "1E-b: real opts preserved");
          const stlCall = ownerRpcs.find((c) => c.method === "session.settle" && c.params?.tab_id === "tb-1e-stl");
          assert.ok(
            stlCall && stlCall.params?.resume_if_unloaded === true,
            "1E-b: KeepHeader read rawDomainState so compound unsettle kept resume_if_unloaded=true"
          );
          assert.ok(
            ownerRpcs.some((c) => c.method === "session.unload" && c.params?.tab_id === "tb-1e-live"),
            "1E-b: KeepHeader executed delegated session.unload"
          );
          assert.ok(
            ownerRpcs.some((c) => c.method === "session.delete" && c.params?.tab_id === "tb-1e-del"),
            "1E-b: KeepHeader executed delegated session.delete"
          );
          assert.equal(host.shared.get("keep.rpcActions").length, 0, "1E-b: queue drained");

          // Command wakeup path (keep-header.flush_actions) + RPC failure rollback
          const snapshotsBeforeFailure = ownerRpcs.filter((rpc) => rpc.method === "state.snapshot").length;
          host.shared.set("keep.rpcActions", [
            {
              kind: "compound_shelf",
              action: "unsettle",
              dedupeKey: "shelf:unsettle:tb-1e-err",
              tabId: "tb-1e-err",
              createdAt: Date.now(),
              id: "act-err",
            },
          ]);
          const settling = core.flushDaemonRpcActions(cx1e);
          await flushAsync();
          assert.equal(core.getState().sessions["tb-1e-err"].shelf, "active", "pending unsettle is optimistic");
          assert.equal(
            host.shared.get("keep.state").sessions["tb-1e-err"].shelf,
            "settled",
            "pending unsettle leaves raw state alone"
          );
          rejectSettle(Object.assign(new Error("Busy"), { code: "thread_busy" }));
          await settling;
          await flushAsync();
          await flushAsync();
          assert.ok(ownerRpcs.filter((rpc) => rpc.method === "state.snapshot").length > snapshotsBeforeFailure);
          assert.equal(
            core.getState().sessions["tb-1e-err"].shelf,
            "settled",
            "rejected unsettle rolls back the projection"
          );
          assert.equal(
            Boolean(core.getState().ui?.resumingByTab?.["tb-1e-err"]),
            false,
            "1E-b: error clears resumingByTab"
          );
          assert.equal(
            host.shared.get("keep.state")?.sessions?.["tb-1e-err"]?.shelf,
            "settled",
            "1E-b: owner error triggers syncSnapshotFromDaemon rolling back shelf:settled"
          );

          core.mutateState((d) => {
            d.sessions["tb-1e-live"] = seed1eSessions()["tb-1e-live"];
          });
          const unloadCalls = () => ownerRpcs.filter((rpc) => rpc.method === "session.unload").length;
          const unloadCount = unloadCalls();
          const queuedUnload = queuedActions.find((entry) => entry.kind === "unload");
          host.shared.set("keep.rpcActions", [{ ...queuedUnload, createdAt: Date.now() - 15001 }]);
          assert.equal(core.getState().sessions["tb-1e-live"].unloading, true);
          await core.flushDaemonRpcActions(cx1e);
          assert.equal(
            Boolean(core.getState().sessions["tb-1e-live"].unloading),
            false,
            "expired action clears marker"
          );
          assert.equal(core.getState().ui.toast?.message, core.t("toast.notSent"));
          assert.equal(unloadCalls(), unloadCount, "expired action is never sent");

          const openMemMenu = () => mountView("keep-context-menu", { tabId: "tb-1e-live" });
          const memRow = (tree) => {
            let row;
            walkTree(tree, (node) => {
              if (nodeId(node)?.startsWith("cm-mem-")) row = node;
            });
            return row;
          };
          const firstMenu = openMemMenu();
          const firstTree = firstMenu.view.render(firstMenu.cx);
          holdUnload = true;
          clickElement(firstTree, nodeId(memRow(firstTree)));
          await flushAsync();
          assert.equal(unloadCalls(), unloadCount + 1, "one click sends one request after expiry");

          const pendingMenu = openMemMenu();
          const pendingTree = pendingMenu.view.render(pendingMenu.cx);
          const pendingRow = memRow(pendingTree);
          assert.ok(collectText(pendingRow).includes(core.t("ctx.memUnloading")));
          const closes = host.closedOverlays.length;
          clickElement(pendingTree, nodeId(pendingRow));
          await flushAsync();
          assert.equal(unloadCalls(), unloadCount + 1, "in-flight menu does not send another request");
          assert.equal(host.closedOverlays.length, closes, "disabled menu item stays open");
          finishUnload({ unloaded: false });
          await flushAsync();

          holdUnload = false;
          const retryTree = pendingMenu.view.render(pendingMenu.cx);
          clickElement(retryTree, nodeId(memRow(retryTree)));
          await flushAsync();
          assert.equal(unloadCalls(), unloadCount + 2, "one click after rejection sends exactly one request");
          assert.equal(core.getState().sessions["tb-1e-live"].residency, "unloaded");

          core.clearToast();
          core.mutateState((d) => {
            d.sessions["tb-1e-live"] = seed1eSessions()["tb-1e-live"];
          });
          holdUnload = true;
          const lostReply = core.unloadThread("tb-1e-live");
          await flushAsync();
          failUnload(Object.assign(new Error("Remote peer request timed out"), { code: "timeout" }));
          await lostReply;
          const checkingTree = pendingMenu.view.render(pendingMenu.cx);
          const checkingRow = memRow(checkingTree);
          assert.ok(collectText(checkingRow).includes(core.t("toast.checkingResult")));
          assert.equal(core.getState().ui.toast, null);
          clickElement(checkingTree, nodeId(checkingRow));
          assert.equal(unloadCalls(), unloadCount + 3, "checking the result keeps the action disabled");
          host.pushWsEvent({
            type: "event",
            event: "state.snapshot",
            core_id: "local-1",
            data: {
              snapshot: { sessions: { "tb-1e-live": { ...seed1eSessions()["tb-1e-live"], residency: "unloaded" } } },
            },
          });
          await flushAsync();
          assert.equal(Boolean(core.getState().sessions["tb-1e-live"].unloading), false);
          assert.equal(core.getState().ui.toast, null, "matching unload snapshot clears checking without an error");
          assert.equal(unloadCalls(), unloadCount + 3);
          firstMenu.view.close();
          pendingMenu.view.close();
          kh1e.close?.();

          console.log(
            "PASS 1E-ab: lifecycle RPC delegation to keep-header, rawDomainState projection check, error rollback"
          );
        } finally {
          core.closeProjectHome();
          core.stopDaemonSync({ disconnect: true });
          await core.releaseTransientRpcClient().catch(() => {});
          host.wsMockActive = savedWsActive;
          host.rpcHandler = savedRpcHandler;
          host.spaces = savedSpaces;
          host.panes = savedPanes;
          host.terminals = savedTerms;
          host.focused = savedFocused;
          host.layout = savedLayout;
          host.shared.set("keep.focusRetain", null);
          host.shared.set("keep.focusTrack", null);
          host.shared.set("keep.lastUserSelect", null);
          host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
          host.shared.set("keep.rpcActions", []);
          host.shared.set("keep.rpcOutbox", savedOutbox ?? []);
          core.mutateState((d) => {
            delete d.sessions["tb-1e-dorm"];
            delete d.sessions["tb-1e-stl"];
            delete d.sessions["tb-1e-live"];
            delete d.sessions["tb-1e-del"];
            delete d.sessions["tb-1e-err"];
          });
        }
      }
    }
  });
  test("1E-c: stranded transient ViewScope close + remount does not clear handed-off resume", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, makeCx, mkSessionView, uiMod, core, flushAsync } = drv;
    drv.seedWorkspace();
    // 1E-c: After all Section 3 views close (timer pool empty), test stranded transient ViewScope close + remount recovery
    {
      const savedWsActive = host.wsMockActive;
      const savedRpcHandler = host.rpcHandler;
      const savedSpaces = host.spaces;
      const savedPanes = host.panes;
      const savedTerms = host.terminals;
      const savedFocused = host.focused;
      try {
        core.stopDaemonSync({ disconnect: true });
        await core.releaseTransientRpcClient().catch(() => {});
        host.spaces = [
          {
            id: "sp-1e",
            name: "Alpha",
            active: true,
            folder: "/tmp/alpha",
            tabs: [{ id: "tb-1e-dorm", active: true, title: "Dormant" }],
          },
        ];
        host.panes = [{ pane: "p-1e-dorm", tab: "tb-1e-dorm", mod: "keep-dormant" }];
        host.terminals = [];
        host.focused = { space: "sp-1e", tab: "tb-1e-dorm", pane: "p-1e-dorm" };
        core.mutateState((d) => {
          d.sessions["tb-1e-dorm"] = mkSessionView({
            id: "tb-1e-dorm",
            spaceId: "sp-1e",
            title: "Dormant",
            shelf: "active",
            residency: "unloaded",
            snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Dormant" },
          });
        });
        host.shared.set("keep.headerOwnerAlive", null);
        host.shared.set("keep.daemonStatus", { status: "connected" });
        core.mutateUi((u) => {
          if (u.resumingByTab) delete u.resumingByTab["tb-1e-dorm"];
        });
        host.wsMockActive = true;
        let resolveStalledResume;
        let stalledMode = true;
        let failResume = false;
        let snapshotAvailable = false;
        let snapshotAttempts = 0;
        let resumeCalls = 0;
        host.rpcHandler = (method, params) => {
          if (method === "state.snapshot") {
            snapshotAttempts++;
            if (!snapshotAvailable) throw Object.assign(new Error("Snapshot unavailable"), { code: "target_offline" });
            const snapshot = {
              core_id: "local-1",
              machine: null,
              sessions: { "tb-1e-dorm": mkSessionView({ id: "tb-1e-dorm", spaceId: "sp-1e", residency: "live" }) },
            };
            return params.machine === "local"
              ? { local_core_id: "local-1", snapshot }
              : { local_core_id: "local-1", machines: { "local-1": snapshot } };
          }
          if (method === "session.resume") {
            resumeCalls++;
            if (failResume) throw Object.assign(new Error("Reply lost"), { code: "timeout" });
            const dormSession = mkSessionView({
              id: "tb-1e-dorm",
              spaceId: "sp-1e",
              title: "Dormant",
              shelf: "active",
              residency: "live",
              snapshot: { agent: "claude", cwd: "/tmp/alpha", title: "Dormant" },
            });
            if (stalledMode) {
              return new Promise((res) => {
                resolveStalledResume = () => res({ resumed: true, session: dormSession });
              });
            }
            return Promise.resolve({ resumed: true, session: dormSession });
          }
          return Promise.resolve({});
        };
        const transientCx1 = makeCx();
        const scope1 = uiMod.createViewScope({ _closed: false }, transientCx1);
        const pendingP = core.resumeThread("tb-1e-dorm", null, null);
        await flushAsync();
        assert.equal(
          await core.resumeThread("tb-1e-dorm", null, null),
          false,
          "1E-c: duplicate resume blocked while in-flight"
        );
        scope1.close();
        stalledMode = false;
        const transientCx2 = makeCx();
        const scope2 = uiMod.createViewScope({ _closed: false }, transientCx2);
        assert.equal(
          await core.resumeThread("tb-1e-dorm", null, null),
          false,
          "1E-c: handed-off resume stays in flight across a transient remount"
        );
        resolveStalledResume?.();
        assert.equal(await pendingP, false, "the old socket was closed before its reply could arrive");
        await flushAsync();
        assert.equal(core.getState().sessions["tb-1e-dorm"].checkingResult, true);
        assert.equal(resumeCalls, 1, "remount sends no replacement frame");
        const beforeRemountRead = snapshotAttempts;
        snapshotAvailable = true;
        scope2.close();
        const scope3 = uiMod.createViewScope({ _closed: false }, makeCx());
        await flushAsync();
        assert.equal(snapshotAttempts, beforeRemountRead + 1, "headerless remount performs one read");
        assert.equal(
          Boolean(core.getState().sessions["tb-1e-dorm"].resuming),
          false,
          "matching snapshot releases the action"
        );
        assert.equal(resumeCalls, 1, "headerless remount sends only the read-only recheck");
        host.shared.set("keep.daemonStatus", { status: "connected" });
        core.mutateState((d) => {
          d.sessions["tb-1e-dorm"].residency = "unloaded";
        });
        assert.equal(await core.resumeThread("tb-1e-dorm"), true, "a new explicit resume works after reconciliation");

        core.clearToast();
        core.mutateState((d) => {
          d.sessions["tb-1e-dorm"].residency = "unloaded";
        });
        snapshotAvailable = false;
        failResume = true;
        const beforeFailure = resumeCalls;
        const beforeSnapshotAttempts = snapshotAttempts;
        assert.equal(await core.resumeThread("tb-1e-dorm"), false);
        await flushAsync();
        assert.equal(snapshotAttempts, beforeSnapshotAttempts + 1, "transient reconcile attempted to read a snapshot");
        assert.equal(core.getState().sessions["tb-1e-dorm"].checkingResult, true, "failed read preserves the marker");
        assert.equal(core.getState().ui.toast, null, "failed read is not a result disagreement");
        assert.equal(await core.resumeThread("tb-1e-dorm"), false, "pending transient result cannot be resent");
        assert.equal(resumeCalls, beforeFailure + 1);
        snapshotAvailable = true;
        scope3.close();
        const scope4 = uiMod.createViewScope({ _closed: false }, makeCx());
        await flushAsync();
        assert.equal(Boolean(core.getState().sessions["tb-1e-dorm"].resuming), false);
        assert.equal(core.getState().sessions["tb-1e-dorm"].residency, "live");
        assert.equal(core.getState().ui.toast, null, "the matching snapshot clears the marker without a toast");
        assert.equal(resumeCalls, beforeFailure + 1);
        scope4.close();
        console.log("PASS 1E-c: transient remount does not clear a handed-off resume");
      } finally {
        core.stopDaemonSync({ disconnect: true });
        await core.releaseTransientRpcClient().catch(() => {});
        host.wsMockActive = savedWsActive;
        host.rpcHandler = savedRpcHandler;
        host.spaces = savedSpaces;
        host.panes = savedPanes;
        host.terminals = savedTerms;
        host.focused = savedFocused;
        host.shared.set("keep.focusRetain", null);
        host.shared.set("keep.focusTrack", null);
        host.shared.set("keep.lastUserSelect", null);
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.shared.set("keep.rpcActions", []);
        core.mutateState((d) => {
          delete d.sessions["tb-1e-dorm"];
        });
      }
    }
  });
  test("1E-d: a dialog whose init was interrupted does not leave later ones on a dead connection", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, makeCx, uiMod, core, flushAsync } = drv;
    drv.seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    await core.releaseTransientRpcClient();
    let connections = 0;
    host.helloOverride = (msg) => {
      connections++;
      return {
        type: "welcome",
        id: msg.id,
        ok: true,
        negotiated_schema: msg.client?.schema_version ?? 3,
        server_schema_range: { min: 3, max: 3 },
        server_version: "0.7.1",
        local_core_id: "local-1",
        session: "default",
      };
    };
    host.rpcHandler = async () => ({ lines: ["ok"], capturedAt: 1 });
    host.wsMockActive = true;
    const open = (overlay) =>
      uiMod.createViewScope({ _closed: false }, makeCx(), { modName: "keep-new-thread", overlay });
    const request = async () => assert.deepEqual([...(await core.fetchSessionPreview("tb1")).lines], ["ok"]);

    // The host stops this one inside init and never calls close().
    const interrupted = open("ov-interrupted");
    try {
      const second = open("ov-second");
      await request();
      assert.equal(connections, 1);
      second.close();
      await flushAsync();
      // The host drops a closed dialog's socket reads, so the next dialog needs its own connection.
      const third = open("ov-third");
      await request();
      assert.equal(connections, 2, "the next dialog opens a new connection");
      third.close();
      await flushAsync();
    } finally {
      interrupted.close();
      await core.releaseTransientRpcClient();
      host.wsMockActive = false;
      host.helloOverride = null;
    }
  });
  test("27: 4-Surface Session SSOT v3 UI/UX contract (header, dormant, details, context-menu, banner, sidebar)", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      resetLayout,
      seedWorkspace,
      mkSessionView,
      patchSessionView,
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
    // --- (27) 4-Surface UI/UX Contract Verification for Session SSOT v3 ---
    {
      seedWorkspace();
      const savedWs27 = host.wsMockActive;
      const savedRpc27 = host.rpcHandler;
      const savedLayout27 = host.layout;
      const views27 = [];
      try {
        core.updateSettings({ uxGroupAttention: true });
        resetLayout({ sideHidden: false, panelHidden: false, panelTab: "details", bannerHidden: false });
        host.focused = { space: "sp1", tab: "tb1", pane: "p1" };

        // 1. Seed tb1 as active + unloaded with TimerExpired wake + transcriptId/transcriptFile
        const wokeAt = Date.now() - 10_000;
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            id: "tb1",
            spaceId: "sp1",
            title: "Woken Dormant",
            shelf: "active",
            residency: "unloaded",
            ownActivity: "idle",
            effectiveActivity: "idle",
            snoozedUntil: null,
            wake: { seq: 3, origin: { kind: "timer_expired" }, wokeAtMs: wokeAt },
            transcriptId: "tx-v3-abc",
            transcriptFile: "/tmp/alpha/.transcripts/tx-v3-abc.jsonl",
            snapshot: {
              agent: "claude",
              title: "Woken Dormant",
              cwd: "/tmp/alpha",
              transcriptId: "tx-v3-abc",
              transcriptFile: "/tmp/alpha/.transcripts/tx-v3-abc.jsonl",
              previewLines: ["waiting on you"],
            },
          });
        });

        // 27a) keep-header: #hdr-status-pill stays process/agent-status-only (ignores wake) & preserves #hdr-primary-act + #hdr-snooze
        const hd27 = mountView("keep-header");
        views27.push(hd27.view);
        const hdTreeDormantWoke = hd27.view.render(hd27.cx);
        const threadTabTip = (tree) => nodeTooltip(findById(tree, "hdr-thread-title-btn").node);
        assert.equal(findById(hdTreeDormantWoke, "hdr-status-pill").node, null, "27a: Sleeping needs no pill");
        assert.ok(
          threadTabTip(hdTreeDormantWoke).startsWith(core.t("badge.sleeping")),
          "27a: the thread tab's tooltip names Sleeping (never Woke) when unloaded+woke"
        );
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, { residency: "live" });
        });
        assert.equal(
          findById(hd27.view.render(hd27.cx), "hdr-status-pill")?.node ?? null,
          null,
          "27a: keep-header omits #hdr-status-pill when live+idle+woke (process/agent-status-only)"
        );
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, { ownActivity: "working", isWorkingEffective: true });
        });
        const hdTreeWorking = hd27.view.render(hd27.cx);
        assert.equal(findById(hdTreeWorking, "hdr-status-pill").node, null, "27a: Working needs no pill");
        assert.ok(
          threadTabTip(hdTreeWorking).startsWith(core.t("badge.working")),
          "27a: the thread tab's tooltip names Working (ignoring wake) while working"
        );
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
            residency: "unloaded",
            ownActivity: "idle",
            isWorkingEffective: false,
          });
        });
        const hdIds = collectIds(hd27.view.render(hd27.cx));
        assert.ok(hdIds.includes("hdr-primary-act"), "27a: #hdr-primary-act remains intact");
        assert.ok(hdIds.includes("hdr-snooze"), "27a: #hdr-snooze remains intact");

        // 27b) keep-dormant: one surface with the tab, bell icon (c.blocked), statusWoke/stripWoke, [Resume Session], NO Dismiss/Resume here, transcriptId/transcriptFile
        const dm27 = mountView("keep-dormant", { tabId: "tb1" });
        views27.push(dm27.view);
        const dmTree = dm27.view.render(dm27.cx);
        const dmIds = collectIds(dmTree);
        const dmTxt = collectText(dmTree).join(" ");
        const dmStrip = findById(dmTree, "dormant-status-strip")?.node;
        assert.equal(nodeProps(dmStrip)?.bg, undefined, "27b: keep-dormant strip shares the surface of its page");
        assert.equal(nodeProps(dmTree)?.bg, core.C().canvas, "27b: keep-dormant page has the active tab's color");
        let foundBlockedBell = false;
        walkTree(dmStrip, (n) => {
          if (nodeTag(n) === "svg" && String(nodeProps(n)?.src || "").includes("bell")) {
            if (nodeProps(n)?.text_color === core.C().blocked) foundBlockedBell = true;
          }
        });
        assert.ok(foundBlockedBell, "27b: keep-dormant strip renders bell icon with c.blocked");
        assert.ok(dmTxt.includes(core.t("dormant.statusWoke")), "27b: keep-dormant renders dormant.statusWoke");
        const dmPrimaryTxt = collectText(findById(dmTree, "dormant-resume-primary")?.node).join(" ");
        assert.ok(
          dmPrimaryTxt.includes(core.t("common.resume")),
          "27b: keep-dormant primary button shows Resume Session"
        );
        assert.ok(!dmIds.includes("dormant-resume-keep"), "27b: keep-dormant omits Resume here when woke");
        assert.ok(
          !dmTxt.includes(core.t("ctx.dismissWoke")) && !dmIds.some((id) => id.includes("dismiss")),
          "27b: keep-dormant omits Dismiss button"
        );
        assert.ok(
          dmIds.includes("dormant-copy-sid") && dmTxt.includes("tx-v3-abc"),
          "27b: keep-dormant displays transcriptId copy button & the transcriptId"
        );
        clickElement(dmTree, "dormant-copy-sid");
        assert.equal(host.clipboard.at(-1), "tx-v3-abc", "27b: clicking dormant-copy-sid copies full transcriptId");

        // 27c) keep-details: read-only details.woke / details.wokeTimerExpired KV row (c.blocked, 0 buttons) & transcriptId
        const dt27 = mountView("keep-details");
        views27.push(dt27.view);
        const dtTree = dt27.view.render(dt27.cx);
        const dtTxt = collectText(dtTree).join(" ");
        assert.ok(
          dtTxt.includes(core.t("details.woke")) && dtTxt.includes(core.t("details.wokeTimerExpired")),
          "27c: keep-details renders read-only woke / wokeTimerExpired KV row"
        );
        assert.ok(dtTxt.includes("tx-v3-abc"), "27c: keep-details displays transcriptId");
        let foundBlockedWokeVal = false;
        walkTree(dtTree, (n) => {
          const txt = collectText(n).join(" ");
          if (txt === core.t("details.wokeTimerExpired") && nodeProps(n)?.text_color === core.C().blocked) {
            foundBlockedWokeVal = true;
          }
        });
        assert.ok(foundBlockedWokeVal, "27c: keep-details styles details.wokeTimerExpired with c.blocked");
        const dtAllIds = collectIds(dtTree);
        assert.ok(!dtAllIds.some((id) => id.includes("woke")), "27c: keep-details woke row adds zero inline buttons");

        // 27d) keep-context-menu: 2x2 TRIAGE_IDS untouched; dismiss-woke first in utilityItems when wake!=null; dispatches session.dismiss_woke
        const dismissRpcs = [];
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          dismissRpcs.push({ method, params });
          if (method === "state.snapshot") {
            return {
              local_core_id: "local-1",
              machines: {
                "local-1": {
                  head_seq: 1,
                  projects: {},
                  sessions: core.getState().sessions,
                  settings: core.getSettings(),
                },
              },
              peers: [],
            };
          }
          if (method === "session.dismiss_woke") {
            return { ok: true, session: patchSessionView(core.getState().sessions.tb1, { wake: null }) };
          }
          return { ok: true };
        };
        const cm27Woke = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-woke-27" });
        views27.push(cm27Woke.view);
        const cmWokeTree = cm27Woke.view.render(cm27Woke.cx);
        const cmWokeIds = collectIds(cmWokeTree);
        for (const tid of ["cm-pin-0", "cm-snooze-1", "cm-settle-2", "cm-mem-3"]) {
          assert.ok(cmWokeIds.includes(tid), `27d: triage button ${tid} preserved`);
        }
        const dismissIdx = cmWokeIds.findIndex((id) => id.startsWith("cm-dismiss-woke-"));
        const unreadIdx = cmWokeIds.findIndex((id) => id.startsWith("cm-unread-"));
        assert.ok(dismissIdx >= 0, "27d: context menu renders cm-dismiss-woke-* when wake!=null");
        assert.ok(unreadIdx > dismissIdx, "27d: dismiss-woke sits at top of utilityItems before unread");
        clickElement(cmWokeTree, cmWokeIds[dismissIdx]);
        await flushAsync();
        await flushAsync();
        assert.ok(
          dismissRpcs.some((r) => r.method === "session.dismiss_woke" && r.params?.tab_id === "tb1") ||
            core.getState().sessions.tb1?.wake == null,
          "27d: clicking cm-dismiss-woke-* clears wake / dispatches dismissWoke"
        );

        // Clear wake and confirm context menu hides cm-dismiss-woke-* and details hides details.woke
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({ ...d.sessions.tb1, wake: null, primaryAttention: null });
        });
        const cm27Quiet = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-quiet-27" });
        views27.push(cm27Quiet.view);
        assert.ok(
          !collectIds(cm27Quiet.view.render(cm27Quiet.cx)).some((id) => id.startsWith("cm-dismiss-woke-")),
          "27d: context menu hides cm-dismiss-woke-* when wake == null"
        );
        assert.ok(
          !collectText(dt27.view.render(dt27.cx)).join(" ").includes(core.t("details.wokeTimerExpired")),
          "27c: keep-details hides details.woke row when wake == null"
        );

        // Regression checks for Escalated wake (not timer_expired), banner SessionView activity, and slimRow indigo dot
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            ...d.sessions.tb1,
            shelf: "active",
            residency: "unloaded",
            wake: { seq: 8, origin: { kind: "escalated" }, wokeAtMs: 5000 },
            primaryAttention: { kind: "pending_approval", source: "child", urgencyRank: 6, sinceMs: 5000 },
            snapshot: { tabId: "tb1", agent: "codex", transcriptId: "sid-esc", cwd: "/tmp/p1", previewLines: [] },
          });
        });
        const dm27Esc = mountView("keep-dormant", { tabId: "tb1", spaceId: "sp1" });
        views27.push(dm27Esc.view);
        const dm27EscText = collectText(dm27Esc.view.render(dm27Esc.cx)).join(" ");
        assert.ok(
          !dm27EscText.includes(core.t("dormant.statusWoke")),
          "27b: escalated wake never shows dormant.statusWoke"
        );
        const cm27Esc = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-esc-27" });
        views27.push(cm27Esc.view);
        assert.ok(
          !collectIds(cm27Esc.view.render(cm27Esc.cx)).some((id) => id.startsWith("cm-dismiss-woke-")),
          "27d: context menu hides cm-dismiss-woke-* for escalated wake"
        );
        assert.ok(
          !collectText(dt27.view.render(dt27.cx)).join(" ").includes(core.t("details.wokeTimerExpired")),
          "27c: keep-details hides details.wokeTimerExpired for escalated wake"
        );

        // keep-banner reads sess.effectiveActivity directly (not masked by idle host pane)
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            ...d.sessions.tb1,
            shelf: "settled",
            residency: "live",
            settledAt: Date.now() - 1000,
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            wake: null,
            primaryAttention: { kind: "pending_approval", source: "child", urgencyRank: 6, sinceMs: Date.now() },
          });
        });
        const sb27Settled = mountView("keep-statusbar");
        views27.push(sb27Settled.view);
        const sb27Text = collectText(sb27Settled.view.render(sb27Settled.cx)).join(" ");
        assert.ok(
          sb27Text.includes(core.t("banner.settledSuffixApproval")),
          `27e: keep-statusbar uses SessionView effectiveActivity instead of idle pane mask (got: ${sb27Text})`
        );

        // keep-sidebar slimRow (mode="folder") renders the indigo pill on effectiveActivity="awaiting_input"
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            ...d.sessions.tb1,
            shelf: "active",
            residency: "live",
            ownActivity: "awaiting_input",
            effectiveActivity: "awaiting_input",
            primaryAttention: { kind: "awaiting_input", source: "self", urgencyRank: 5, sinceMs: Date.now() },
          });
        });
        const sb27Slim = mountView("keep-sidebar");
        views27.push(sb27Slim.view);
        const slimResolved = core.resolveSessionView(
          { id: "tb1", space: "sp1", active: true },
          { id: "sp1", folder: "/tmp/p1", name: "p1" },
          core.getState().sessions.tb1,
          core.getSettings(),
          core.getState(),
          [],
          new Map(),
          new Map()
        );
        const slimPills = [];
        (function walk(node) {
          if (!node || typeof node !== "object") return;
          if ((nodeProps(node)?.bg ?? node?.props?.bg) === core.C().indigoSurface) slimPills.push(node);
          const chList = nodeChildren(node).length ? nodeChildren(node) : node?.children;
          if (Array.isArray(chList)) chList.forEach(walk);
        })(sb27Slim.view.slimRow(core.C(), slimResolved, core.getSettings(), "tb1", "folder", Date.now(), false));
        assert.ok(slimPills.length > 0, "27f: slimRow awaiting_input pill uses the indigo tone");

        console.log(
          "PASS (27): 4-Surface Session SSOT UI/UX contract (keep-header, keep-dormant, keep-details, keep-context-menu)"
        );
      } finally {
        for (const v of views27) v?.close?.();
        core.stopDaemonSync({ disconnect: true });
        host.wsMockActive = savedWs27;
        host.rpcHandler = savedRpc27;
        host.layout = savedLayout27;
        core.updateSettings({ uxGroupAttention: false });
      }
    }
  });
  test("28: Option A Await-Children UI placement, badge, and dispatch contract + zero-leak", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      stats,
      host,
      resetLayout,
      seedWorkspace,
      mkSessionView,
      patchSessionView,
      mountView,
      core,
      collectIds,
      findById,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (28) Option A Await-Children UI Placement & Dispatch Contract ---
    {
      seedWorkspace();
      const savedWs28 = host.wsMockActive;
      const savedRpc28 = host.rpcHandler;
      const savedLayout28 = host.layout;
      const views28 = [];
      try {
        const awaitRpcs = [];
        core.updateSettings({ uxGroupAttention: true });
        await flushAsync();
        await flushAsync();
        resetLayout({ sideHidden: false, panelHidden: true, panelTab: "details", bannerHidden: true });
        host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          awaitRpcs.push({ method, params });
          if (method === "state.snapshot") {
            return {
              local_core_id: "local-1",
              machines: {
                "local-1": {
                  head_seq: 1,
                  projects: {},
                  sessions: core.getState().sessions,
                  settings: core.getSettings(),
                  settings_overrides: {},
                },
              },
              peers: [],
            };
          }
          if (method === "session.await_children") {
            const cur = core.getState().sessions.tb1;
            return {
              ok: true,
              session: patchSessionView(cur, {
                awaitingChildrenSince: params?.awaiting ? Date.now() : null,
                isWorkingEffective: Boolean(params?.awaiting),
                effectiveActivity: params?.awaiting ? "working" : "completed",
              }),
            };
          }
          return { ok: true };
        };

        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            id: "tb1",
            spaceId: "sp1",
            title: "Await Parent",
            shelf: "active",
            residency: "live",
            ownActivity: "completed",
            effectiveActivity: "completed",
            isWorkingEffective: false,
            awaitingChildrenSince: null,
            children: {
              total: 1,
              working: 1,
              attention: 0,
              failed: 0,
              done: 0,
              idle: 0,
              highestStatus: "working",
              hasActive: true,
              hasCrossProject: false,
              items: [{ address: "t-sub-1", label: "build-worker", agent: "codex", status: "working" }],
            },
          });
        });

        // 28a) keep-header places hdr-await-children outside left of hdr-state-track and preserves Settle/Pin/Snooze inside track
        const hd28 = mountView("keep-header");
        views28.push(hd28.view);
        await flushAsync();
        core.updateSettings({ uxGroupAttention: true });
        const hdTreeBefore = hd28.view.render(hd28.cx);
        const hdIdsBefore = collectIds(hdTreeBefore);
        const awaitBtnIdx = hdIdsBefore.indexOf("hdr-await-children");
        const trackIdx = hdIdsBefore.indexOf("hdr-state-track");
        const trackNode = findById(hdTreeBefore, "hdr-state-track")?.node;
        const trackChildIds = collectIds(trackNode);
        assert.ok(awaitBtnIdx >= 0, "28a: hdr-await-children renders when done parent has working child");
        assert.ok(trackIdx > awaitBtnIdx, "28a: hdr-await-children sits outside left of hdr-state-track");
        assert.ok(!trackChildIds.includes("hdr-await-children"), "28a: hdr-await-children is outside hdr-state-track");
        for (const tid of ["hdr-pin", "hdr-snooze", "hdr-primary-act"]) {
          assert.ok(trackChildIds.includes(tid), `28a: hdr-state-track preserves triage button ${tid}`);
        }

        // 28b) keep-sidebar hover cardRow places ra-await-tb1 left of ra-pin-tb1
        const sb28 = mountView("keep-sidebar");
        views28.push(sb28.view);
        const resolvedBefore = core.resolveSessionView(
          { id: "tb1", space: "sp1", active: true },
          { id: "sp1", folder: "/tmp/p1", name: "p1" },
          core.getState().sessions.tb1,
          core.getSettings(),
          core.getState(),
          [],
          new Map(),
          new Map()
        );
        sb28.view.hoveredRow = "tb1";
        const cardIdsBefore = collectIds(
          sb28.view.cardRow(core.C(), resolvedBefore, core.getSettings(), "tb1", false, Date.now(), false)
        );
        const sbAwaitIdx = cardIdsBefore.indexOf("ra-await-tb1");
        const sbPinIdx = cardIdsBefore.indexOf("ra-pin-tb1");
        assert.ok(sbAwaitIdx >= 0 && sbPinIdx > sbAwaitIdx, "28b: hover ra-await-tb1 sits left of ra-pin-tb1");

        // Clicking hdr-await-children updates state to awaiting_children + Awaiting Sub pill
        clickElement(hdTreeBefore, "hdr-await-children");
        await flushAsync();
        await flushAsync();
        assert.ok(
          awaitRpcs.some(
            (r) => r.method === "session.await_children" && r.params?.tab_id === "tb1" && r.params?.awaiting === true
          ),
          "28a: clicking hdr-await-children dispatches session.await_children(true)"
        );
        const hdTreeAfter = hd28.view.render(hd28.cx);
        assert.equal(
          collectText(findById(hdTreeAfter, "hdr-status-pill")?.node).join(" "),
          core.t("badge.awaitingSub"),
          "28a: awaiting state renders badge.awaitingSub pill in header"
        );

        // 28c) keep-context-menu keeps 2x2 TRIAGE_IDS untouched and includes cm-await-children-* in utilityItems
        const cm28 = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1", overlay: "ov-cm-await-28" });
        views28.push(cm28.view);
        const cmTree = cm28.view.render(cm28.cx);
        const cmIds = collectIds(cmTree);
        for (const tid of ["cm-pin-0", "cm-snooze-1", "cm-settle-2", "cm-mem-3"]) {
          assert.ok(cmIds.includes(tid), `28c: triage button ${tid} preserved`);
        }
        const cmAwaitIdx = cmIds.findIndex((id) => id.startsWith("cm-await-children-"));
        const cmUnreadIdx = cmIds.findIndex((id) => id.startsWith("cm-unread-"));
        assert.ok(cmAwaitIdx >= 0 && cmUnreadIdx > cmAwaitIdx, "28c: await-children sits at top of utilityItems");
        clickElement(cmTree, cmIds[cmAwaitIdx]);
        await flushAsync();
        await flushAsync();
        assert.ok(
          awaitRpcs.some(
            (r) => r.method === "session.await_children" && r.params?.tab_id === "tb1" && r.params?.awaiting === false
          ),
          "28c: clicking cm-await-children-* while awaiting dispatches session.await_children(false)"
        );

        console.log("PASS (28): Option A Await-Children placement, badge, and dispatch contract");
      } finally {
        for (const v of views28) v?.close?.();
        core.stopDaemonSync({ disconnect: true });
        host.wsMockActive = savedWs28;
        host.rpcHandler = savedRpc28;
        host.layout = savedLayout28;
        core.updateSettings({ uxGroupAttention: false });
      }
    }

    assert.equal(
      stats.inputReleased,
      stats.inputCreated,
      `Leaked InputState after (22): created=${stats.inputCreated} released=${stats.inputReleased}`
    );
    assert.equal(
      stats.editorReleased,
      stats.editorCreated,
      `Leaked EditorState after (22): created=${stats.editorCreated} released=${stats.editorReleased}`
    );
    assert.equal(
      stats.focusReleased,
      stats.focusCreated,
      `Leaked FocusHandle after (22): created=${stats.focusCreated} released=${stats.focusReleased}`
    );
    assert.equal(
      stats.watchCanceled,
      stats.watchCreated,
      `Leaked watchFolder after (22): created=${stats.watchCreated} canceled=${stats.watchCanceled}`
    );
    assert.equal(
      stats.scrollReleased,
      stats.scrollCreated,
      `Leaked ScrollHandle after (22): created=${stats.scrollCreated} released=${stats.scrollReleased}`
    );
  });

  for (const [agent, mode] of [
    ["shell", "Shell"],
    ["claude", "Keeps conversation"],
    ["pi", "HANDOFF.md"],
  ]) {
    test(`handoff source mode for ${agent}`, async () => {
      const drv = createUiDriver({ qaBridge: true });
      activeDrv = drv;
      const { core, host, collectText } = drv;
      drv.seedWorkspace();
      core.mutateState((d) => {
        d.sessions.tb1 = drv.patchSessionView(d.sessions.tb1, { liveAgent: agent });
        d.machines = [{ name: "server-b", state: "connected", target: "qa@server-b" }];
      });
      host.shared.set("keep.daemonPeers", [{ name: "server-b", core_id: "c-b", state: "connected" }]);
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "state.snapshot") {
          return {
            local_core_id: "local-1",
            machines: { "local-1": { head_seq: 1, projects: {}, sessions: core.getState().sessions, settings: {} } },
            peers: [{ name: "server-b", core_id: "c-b", state: "connected" }],
          };
        }
        if (method === "session.handoff.preflight") {
          const targetAgent = params.target_agent ?? agent;
          return {
            agent,
            targetAgent,
            targetMachine: "server-b",
            canMove: true,
            willFallback: targetAgent !== agent || agent === "pi" || params.mode === "handoff_only",
            issues: [],
          };
        }
        return {};
      };
      core.startDaemonSync(drv.makeCx());
      await drv.flushAsync();

      const handoff = await drv.mountReady("keep-handoff", { tabId: "tb1" });
      const toggle = "ho-harness-toggle";
      const source = "ho-harness-opt-source";
      const assertMode = (id, expected) => {
        assert.equal(collectText(handoff.render().find(id)).at(-1), expected, `${agent}: ${id}`);
      };
      assertMode(toggle, mode);
      handoff.render().click(toggle);
      const menu = handoff.render();
      menu.assertParity(await handoff.snapshot());
      assertMode(source, mode);

      if (agent === "shell") {
        handoff.render().click("ho-opt-toggle");
        const options = handoff.render();
        assert.ok(options.hasHandler("ho-opt-clean", "click"), "Shell clean handoff is selectable");
        options.click("ho-opt-clean");
        assertMode(toggle, "HANDOFF.md");
        assertMode(source, "HANDOFF.md");
      } else if (agent === "claude") {
        assertMode("ho-harness-opt-shell", "HANDOFF.md");
        handoff.render().click("ho-harness-opt-shell");
        assertMode(toggle, "HANDOFF.md");
        handoff.render().click(toggle);
        assertMode(source, "Keeps conversation");
      }
    });
  }

  test("29: Cross-Machine Session Handoff UI/UX Contracts & 0-leak ScrollHandle", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      stats,
      host,
      makeCx,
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

    const savedSpaces29 = host.spaces;
    const savedFocused29 = host.focused;
    const savedPanes29 = host.panes;
    const savedState29 = JSON.parse(JSON.stringify(core.getState()));
    const savedRpc29 = host.rpcHandler;
    const savedWs29 = host.wsMockActive;
    const savedPeers29 = host.shared.get("keep.daemonPeers");
    const views29 = [];
    const hoRpcCalls = [];

    try {
      host.spaces = [
        { id: "sp1", folder: "/tmp/p1", name: "p1", tabs: [{ id: "tb1", name: "Work Tab", active: true }] },
      ];
      host.focused = { tab: "tb1", space: "sp1", pane: "p1" };
      host.panes = [{ pane: "p1", tab: "tb1", terminal: "term-1" }];
      core.mutateState((d) => {
        d.machines = [{ name: "server-b", state: "connected", target: "qa@server-b" }];
      });
      host.shared.set("keep.daemonPeers", [
        { name: "server-b", core_id: "c-b", state: "connected", os: "linux", arch: "aarch64" },
      ]);
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        hoRpcCalls.push({ method, params });
        if (method === "state.snapshot") {
          return {
            local_core_id: "local-1",
            machines: { "local-1": { head_seq: 1, projects: {}, sessions: core.getState().sessions, settings: {} } },
            peers: [{ name: "server-b", core_id: "c-b", state: "connected", os: "linux", arch: "aarch64" }],
          };
        }
        if (method === "session.handoff.preflight") {
          const requestedAgent = params?.target_agent || params?.targetAgent || null;
          const effAgent = requestedAgent || "claude";
          return {
            srcTabId: "tb1",
            srcMachine: "local",
            targetMachine: "server-b",
            targetOnline: true,
            agent: "claude",
            targetAgent: effAgent,
            isBusy: true,
            busyChildren: 0,
            canMove: true,
            willFallback: effAgent !== "claude",
            estimatedBytes: 4096,
            mode: "auto",
            sourceDisposition: "settle_unload",
            codeScope: "working_tree",
            targetCwdPreview: "/srv/p1",
            reuseWorktree: true,
            issues: [
              {
                severity: "warn",
                code: "session_busy",
                title: "Agent turn currently running",
                detail: "Waiting avoids torn JSONL state.",
              },
            ],
            gitignoredCandidates: [{ path: ".env.local", sizeBytes: 120, sensitive: true, selected: false }],
            targetInstalledAgents: [
              { agent: "claude", installed: true, providers: [], mcpServers: [] },
              { agent: "codex", installed: true, providers: [], mcpServers: [] },
              { agent: "omp", installed: false, providers: [], mcpServers: [] },
            ],
          };
        }
        if (
          method === "session.handoff.start" ||
          method === "session.handoff.cancel" ||
          method === "session.handoff.retry"
        ) {
          return {
            transfer: {
              id: "tr-28",
              srcTabId: "tb1",
              srcSpaceId: "sp1",
              srcMachine: "local",
              targetMachine: "server-b",
              agent: "claude",
              targetAgent: "claude",
              title: "Work Tab",
              mode: "auto",
              method: "native",
              status: method === "session.handoff.cancel" ? "cancelled" : "running",
              stageIdx: 1,
              stagePct: 40,
              usedFallback: false,
              commitLocked: false,
              bytesSent: 512,
              bytesTotal: 4096,
              startedAtMs: Date.now() - 500,
              updatedAtMs: Date.now(),
              logs: [],
            },
          };
        }
        return { ok: true };
      };
      core.startDaemonSync(makeCx());
      for (let i = 0; i < 100 && !core.isDaemonConnected(); i++) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 15));
      }
      core.mutateState((d) => {
        d.machines = [{ name: "server-b", state: "connected", target: "qa@server-b" }];
      });
      host.shared.set("keep.daemonPeers", [
        { name: "server-b", core_id: "c-b", state: "connected", os: "linux", arch: "aarch64" },
      ]);

      // 28a) keep-handoff popup renders all machines (self disabled), harness picker, slim Busy strip, deduplicated Options, binds ScrollHandle
      const preHoScrollCreated = stats.scrollCreated;
      const kh28 = mountView("keep-handoff", { tabId: "tb1", triggerId: "hdr-handoff-btn", overlay: "ov-ho-28" });
      views29.push(kh28.view);
      for (let i = 0; i < 100 && !hoRpcCalls.some((c) => c.method === "session.handoff.preflight"); i++) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 15));
      }
      const khTree1 = kh28.view.render(kh28.cx);
      const khIds1 = collectIds(khTree1);
      assert.ok(khIds1.includes("ho-peer-local"), "28a: includes current machine row");
      assert.equal(kh28.view.buildMachines(core.getState()).find((m) => m.key === "local")?.isCurrent, true);
      assert.ok(khIds1.includes("ho-peer-server-b"), "28a: lists remote peer server-b");
      assert.ok(khIds1.includes("ho-harness-toggle"), "28a: renders harness picker toggle");
      assert.ok(khIds1.includes("ho-busy-wait"), "28a: renders Busy wait selector");
      assert.ok(khIds1.includes("ho-busy-now"), "28a: renders Busy snapshot-now selector");
      const khText1 = collectText(khTree1).join(" ");
      assert.ok(khText1.includes(core.t("handoff.sourceSettle")), "28a: says what happens to this thread");
      assert.ok(
        !khText1.includes("Agent turn currently running"),
        "28a: deduplicates session_busy issue banner when Busy strip is shown"
      );
      assert.ok(khText1.includes("Queue switch"), "28a: default busy CTA is Queue switch");

      // Caveats fold into one line; a problem that stops the switch stays open
      const issuesBefore = kh28.view.preflight.issues;
      const issue = (severity, code) => ({ severity, code, title: code, detail: "" });
      const khTextWith = (issues) => {
        kh28.view.preflight.issues = issues;
        return collectText(kh28.view.render(kh28.cx)).join(" ");
      };
      const setUp = [issue("warn", "linux_linger_disabled"), issue("warn", "gh_auth_missing")];
      const folded = khTextWith(setUp);
      assert.ok(
        folded.includes("You can switch now · 2 optional setup steps") && !folded.includes("gh auth login"),
        "28a: caveats fold"
      );
      clickElement(kh28.view.render(kh28.cx), "ho-caveats");
      assert.ok(khTextWith(setUp).includes("gh auth login"), "28a: the line opens to the commands");
      clickElement(kh28.view.render(kh28.cx), "ho-caveats");
      const mixed = khTextWith([issue("warn", "claude_cross_os_strip"), issue("block", "git_in_progress")]);
      assert.ok(
        mixed.includes("1 note") && !mixed.includes("You can switch now"),
        "28a: nothing to set up for this one"
      );
      assert.ok(mixed.includes(core.t("handoff.issue.git_in_progress")), "28a: a blocking problem shows open");
      kh28.view.preflight.issues = issuesBefore;
      clickElement(khTree1, "ho-busy-now");
      const khTreeNow = kh28.view.render(kh28.cx);
      assert.ok(
        collectText(khTreeNow).join(" ").includes("Switch now"),
        "28a: switching to Now updates CTA to Switch now"
      );
      clickElement(khTreeNow, "ho-busy-wait");

      // Expand harness picker -> select Codex explicitly -> verify target_agent passed -> reset to source
      clickElement(kh28.view.render(kh28.cx), "ho-harness-toggle");
      const khTreeMenu = kh28.view.render(kh28.cx);
      assert.ok(collectIds(khTreeMenu).includes("ho-harness-opt-source"), "28a: source option present");
      assert.ok(collectIds(khTreeMenu).includes("ho-harness-opt-codex"), "28a: installed codex option present");
      const pfCalls = () => hoRpcCalls.filter((c) => c.method === "session.handoff.preflight");
      const pfBeforeCodex = pfCalls().length;
      clickElement(khTreeMenu, "ho-harness-opt-codex");
      for (let i = 0; i < 100 && pfCalls().length <= pfBeforeCodex; i++) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(
        pfCalls().at(-1)?.params?.target_agent,
        "codex",
        "28a: explicit harness selection forwards target_agent to preflight"
      );
      const pfBeforeSource = pfCalls().length;
      clickElement(kh28.view.render(kh28.cx), "ho-harness-toggle");
      clickElement(kh28.view.render(kh28.cx), "ho-harness-opt-source");
      for (let i = 0; i < 100 && pfCalls().length <= pfBeforeSource; i++) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(
        pfCalls().at(-1)?.params?.target_agent,
        undefined,
        "28a: selecting source omits target_agent (keeps source harness)"
      );

      assert.ok(
        !collectIds(kh28.view.render(kh28.cx)).includes("ho-opt-clean"),
        "28a: Options drawer starts collapsed"
      );
      clickElement(kh28.view.render(kh28.cx), "ho-opt-toggle");
      const khTree2 = kh28.view.render(kh28.cx);
      assert.ok(collectIds(khTree2).includes("ho-opt-clean"), "28a: clicking ho-opt-toggle reveals options");
      assert.ok(collectIds(khTree2).includes("ho-gi-0"), "28a: shows opt-in .env.local checkbox");
      assert.equal(
        collectText(khTree2).join(" ").split("4 KB").length - 1,
        1,
        "28a: estimated transfer size appears exactly once"
      );

      // Child-only busy state still shows the Busy strip, Queue switch CTA, and sends wait_for_idle: true
      kh28.view.preflight = {
        ...kh28.view.preflight,
        isBusy: false,
        busyChildren: 2,
      };
      kh28.view.waitForIdle = true;
      const khChildBusy = kh28.view.render(kh28.cx);
      assert.ok(collectIds(khChildBusy).includes("ho-busy-wait"), "28a: busyChildren>0 shows Busy wait selector");
      assert.ok(
        collectText(khChildBusy).join(" ").includes("Queue switch"),
        "28a: busyChildren>0 uses Queue switch CTA"
      );
      clickElement(khChildBusy, "ho-start");
      for (let i = 0; i < 100 && !hoRpcCalls.some((c) => c.method === "session.handoff.start"); i++) {
        await flushAsync();
        await new Promise((r) => setTimeout(r, 15));
      }
      const startCall = hoRpcCalls.filter((c) => c.method === "session.handoff.start").at(-1);
      assert.equal(startCall?.params?.wait_for_idle, true, "28a: busyChildren>0 sends wait_for_idle: true");
      assert.equal(stats.scrollCreated, preHoScrollCreated + 2, "28a: keep-handoff owns 2 ScrollHandles");
      kh28.view.close();
      assert.equal(
        stats.scrollReleased,
        stats.scrollCreated,
        "28a: closing keep-handoff releases ScrollHandle cleanly"
      );

      // 28b) idle machine switcher lives in keep-statusbar; active handoff renders hdr-handoff-btn in keep-header
      const hd28 = mountView("keep-header");
      views29.push(hd28.view);
      const sbHo28 = mountView("keep-statusbar");
      views29.push(sbHo28.view);
      assert.ok(
        collectIds(sbHo28.view.render(sbHo28.cx)).includes("sb-machine-btn"),
        "28b: keep-statusbar renders sb-machine-btn"
      );

      core.mutateState((d) => {
        d.activeHandoffs = {
          "tr-28": {
            id: "tr-28",
            srcTabId: "tb1",
            srcSpaceId: "sp1",
            srcMachine: "local",
            targetMachine: "server-b",
            agent: "claude",
            targetAgent: "claude",
            title: "Work Tab",
            mode: "auto",
            method: "handoff_md",
            status: "running",
            stageIdx: 1,
            stagePct: 48,
            usedFallback: true,
            commitLocked: false,
            bytesSent: 1024,
            bytesTotal: 2048,
            startedAtMs: Date.now() - 3000,
            updatedAtMs: Date.now(),
            logs: [
              { atMs: Date.now() - 2000, level: "info", text: "Creating git bundle" },
              { atMs: Date.now() - 1000, level: "info", text: "Streaming payload" },
            ],
          },
        };
      });
      assert.ok(
        collectIds(hd28.view.render(hd28.cx)).includes("hdr-handoff-cancel"),
        "28b: cancel button visible before stage 4"
      );
      core.mutateState((d) => {
        d.activeHandoffs["tr-28"].stageIdx = 3;
        d.activeHandoffs["tr-28"].commitLocked = true;
      });
      assert.ok(
        !collectIds(hd28.view.render(hd28.cx)).includes("hdr-handoff-cancel"),
        "28b: Stage 4 commitLocked hides hdr-handoff-cancel"
      );

      // 28c) keep-dormant Frozen Viewport (>2.5s auto-expands log drawer, scroll_to_item, Stage 4 lock, Failed Retry, Settled backup)
      core.mutateState((d) => {
        d.activeHandoffs["tr-28"].stageIdx = 1;
        d.activeHandoffs["tr-28"].commitLocked = false;
      });
      // keep-header, still open here, owns ScrollHandles of its own.
      const scrollsOpenBefore = stats.scrollCreated - stats.scrollReleased;
      const dm28 = mountView("keep-dormant", { tabId: "tb1" });
      views29.push(dm28.view);
      const dmTreeFrozen = dm28.view.render(dm28.cx);
      assert.ok(
        collectIds(dmTreeFrozen).includes("dormant-frozen-strip"),
        "28c: keep-dormant renders Frozen Viewport strip"
      );
      assert.ok(collectIds(dmTreeFrozen).includes("handoff-log-scroll"), "28c: >2.5s elapsed auto-expands log drawer");
      assert.ok(collectIds(dmTreeFrozen).includes("dormant-handoff-cancel"), "28c: Stage < 4 shows cancel button");

      core.mutateState((d) => {
        d.activeHandoffs["tr-28"].commitLocked = true;
        d.activeHandoffs["tr-28"].stageIdx = 3;
      });
      const dmTreeLocked = dm28.view.render(dm28.cx);
      assert.ok(
        !collectIds(dmTreeLocked).includes("dormant-handoff-cancel"),
        "28c: Stage 4 hides dormant-handoff-cancel"
      );
      assert.ok(
        collectIds(dmTreeLocked).includes("dormant-commit-locked"),
        "28c: Stage 4 renders dormant-commit-locked pill"
      );

      core.mutateState((d) => {
        d.activeHandoffs["tr-28"].status = "failed";
        d.activeHandoffs["tr-28"].failReason = "SSH EOF";
      });
      assert.ok(
        collectIds(dm28.view.render(dm28.cx)).includes("dormant-handoff-retry"),
        "28c: failed handoff offers Retry"
      );

      core.mutateState((d) => {
        d.activeHandoffs = {};
        d.sessions.tb1 = mkSessionView({
          ...d.sessions.tb1,
          shelf: "settled",
          residency: "unloaded",
          handoffLineage: {
            fromMachine: "local",
            fromTabId: "tb1",
            fromWorktree: "/tmp/p1",
            toMachine: "server-b",
            toCoreId: "core-b",
            toTabId: "tb-remote-1",
            method: "native",
            movedAtMs: Date.now(),
          },
        });
      });
      assert.ok(
        !collectIds(dm28.view.render(dm28.cx)).includes("dormant-open-target"),
        "28c: no button for a machine that is not known here"
      );
      host.shared.set("keep.daemonPeers", [{ name: "server-b", core_id: "core-b", state: "connected" }]);
      const dmTreeBackup = dm28.view.render(dm28.cx);
      assert.ok(
        collectIds(dmTreeBackup).includes("dormant-open-target"),
        "28c: settled backup renders Open on @server-b"
      );
      assert.ok(
        collectIds(dmTreeBackup).includes("dormant-resume-primary"),
        "28c: settled backup renders Resume local copy"
      );
      const dmStaleProp = mountView("keep-dormant", {
        tabId: "tb1",
        handoff: {
          id: "tr-28",
          srcTabId: "tb1",
          targetMachine: "server-b",
          agent: "claude",
          targetAgent: "claude",
          title: "UI Thread",
          mode: "auto",
          method: "native",
          status: "running",
          stageIdx: 3,
          stagePct: 95,
          commitLocked: true,
        },
      });
      core.mutateState((d) => {
        d.activeHandoffs = {
          "tr-28": {
            id: "tr-28",
            srcTabId: "tb1",
            srcSpaceId: "sp1",
            srcMachine: "local",
            targetMachine: "server-b",
            agent: "claude",
            targetAgent: "claude",
            title: "UI Thread",
            mode: "auto",
            method: "native",
            status: "completed",
            stageIdx: 4,
            stagePct: 100,
            usedFallback: false,
            commitLocked: true,
            startedAtMs: Date.now() - 4000,
            updatedAtMs: Date.now(),
            logs: [],
          },
        };
      });
      const dmStaleIds = collectIds(dmStaleProp.view.render(dmStaleProp.cx));
      assert.ok(
        !dmStaleIds.includes("dormant-frozen-strip"),
        "28c: completed live transfer overrides stale props.handoff"
      );
      assert.ok(
        dmStaleIds.includes("dormant-open-target"),
        "28c: stale props.handoff transitions immediately to settled backup card"
      );
      dmStaleProp.view.close();
      dm28.view.close();
      assert.equal(
        stats.scrollCreated - stats.scrollReleased,
        scrollsOpenBefore,
        "28c: closing keep-dormant releases log ScrollHandle cleanly"
      );

      // 28d) keep-banner Option A blue handoff_info + neutral HANDOFF.md pill vs green handoff_done
      core.mutateState((d) => {
        d.sessions.tb1 = mkSessionView({
          ...d.sessions.tb1,
          shelf: "active",
          residency: "live",
          handoffBanner: {
            tone: "info",
            method: "handoff_md",
            fromMachine: "macbook",
            toMachine: "server-b",
            dismissed: false,
          },
        });
      });
      const stBar28 = mountView("keep-statusbar");
      views29.push(stBar28.view);
      const sbInfoTree = stBar28.view.render(stBar28.cx);
      const sbInfoNode = findById(sbInfoTree, "sb-notice")?.node;
      assert.equal(
        nodeProps(sbInfoNode)?.bg,
        core.C().accentSurface,
        "28d: Option A handoff_info uses blue accentSurface in keep-statusbar"
      );
      assert.ok(
        collectIds(sbInfoTree).includes("sb-notice-dismiss"),
        "28d: handoff_info renders × close icon in keep-statusbar"
      );

      // 28e) keep-sidebar renders 2px progress hairline during handoff; keep-settings renders set-card-handoff & pc-handoff-mode-0
      core.mutateState((d) => {
        d.activeHandoffs = {
          "tr-28": {
            id: "tr-28",
            srcTabId: "tb1",
            srcSpaceId: "sp1",
            srcMachine: "local",
            targetMachine: "server-b",
            agent: "claude",
            targetAgent: "claude",
            title: "Work Tab",
            mode: "auto",
            method: "native",
            status: "running",
            stageIdx: 2,
            stagePct: 68,
            usedFallback: false,
            commitLocked: false,
            bytesSent: 100,
            bytesTotal: 100,
            startedAtMs: Date.now(),
            updatedAtMs: Date.now(),
            logs: [],
          },
        };
      });
      const sb28 = mountView("keep-sidebar");
      views29.push(sb28.view);
      assert.ok(
        collectIds(sb28.view.render(sb28.cx)).includes("th-item-ho-bar-tb1"),
        "28e: sidebar renders in-place 2px hairline"
      );

      const st28 = mountView("keep-settings");
      views29.push(st28.view);
      assert.ok(
        collectIds(st28.view.renderSystemTab(core.C())).includes("set-card-handoff"),
        "28e: keep-settings System renders set-card-handoff"
      );
      const storage28 = () => st28.view.renderStorageTab(core.C(), core.getSettings(), st28.cx);
      assert.ok(
        collectIds(storage28()).includes("pc-handoff-mode-0-inherit"),
        "28e: keep-settings Storage Project Rules renders per-project handoff override"
      );

      // 28f) keep-toast handoff_info uses c.accent dot (Option A) and handoff_done uses c.done dot
      const originalProps = host.props;
      const tst28 = mountView("keep-toast");
      views29.push(tst28.view);
      host.props = {
        title: "Continued",
        body: "macbook -> server-b",
        level: "warning",
        keep: { handoffStatus: "handoff_info" },
      };
      const tstInfoDots = [];
      walkTree(tst28.view.render(tst28.cx), (n) => {
        if ("rounded_full" in (nodeProps(n) || {}) && nodeProps(n)?.bg) tstInfoDots.push(nodeProps(n).bg);
      });
      assert.ok(tstInfoDots.includes(core.C().accent), "28f: handoff_info toast renders Option A blue c.accent dot");
      assert.equal(
        core.resolveHandoffTabKey("server-b", "tb-remote-1"),
        "server-b/tb-remote-1",
        "28f: remote handoff target scopes tab ID with machine prefix"
      );
      assert.equal(
        core.resolveHandoffTabKey("local", "tb-local-1"),
        "tb-local-1",
        "28f: local handoff target keeps bare tab ID"
      );
      host.props = originalProps;

      console.log("PASS (29): Cross-Machine Session Handoff UI/UX & 0-leak ScrollHandle contracts");
    } finally {
      for (const v of views29) v?.close?.();
      core.stopDaemonSync({ disconnect: true });
      host.wsMockActive = savedWs29;
      host.rpcHandler = savedRpc29;
      host.spaces = savedSpaces29;
      host.focused = savedFocused29;
      host.panes = savedPanes29;
      if (savedPeers29 === undefined) host.shared.delete("keep.daemonPeers");
      else host.shared.set("keep.daemonPeers", savedPeers29);
      core.mutateState((d) => {
        Object.assign(d, savedState29);
      });
    }
  });
});
