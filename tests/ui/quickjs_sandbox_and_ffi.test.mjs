import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeProps } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("QuickJS no-timer parity & Frame snapshot FFI budget", () => {
  test("3-(10b): QuickJS no-timer parity & compact dialog scale", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      makeCx,
      mkSessionView,
      mountView,
      core,
      modClasses,
      findById,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (10b) QuickJS No-Timer Parity (Toast Auto-Dismiss, RPC Dialogs & Compact Dialog Scale) ---
    {
      const findCardProps = (tree, id) => nodeProps(findById(tree, id)?.node) || null;

      // Assert host.wsMockActive RPC dialogs succeed without global setTimeout/clearTimeout and use compact card sizes
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "fs.repos") {
          return { repos: [{ name: "alpha-repo", path: "/Users/tester/workspace/alpha-repo" }], warnings: [] };
        }
        if (method === "fs.dirs") {
          return {
            cwd: params.path === "~" ? "/home/remote" : params.path || "/home/remote",
            isGit: false,
            dirs: [{ name: "remote-dir", path: "/home/remote/remote-dir", isGit: true }],
            total: 1,
            hasMore: false,
            truncated: false,
            partial: false,
            error: null,
          };
        }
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
        if (method === "pr.list") {
          return { prs: [] };
        }
        return {};
      };

      try {
        // 1. keep-new-project: compact card (520x320) & browser (600x440), remote fs.repos + fs.dirs work without setTimeout
        const { view: npCompactView, cx: npCompactCx } = mountView("keep-new-project", { machine: "gpu-box" });
        await flushAsync();
        await flushAsync();
        await flushAsync();
        assert.equal(
          npCompactView.discoveredRepos.length,
          1,
          "keep-new-project discovers remote repos without global setTimeout"
        );
        const npCard = findCardProps(npCompactView.render(npCompactCx), "keep-new-project-card");
        assert.equal(npCard?.w, 520, "keep-new-project compact width === 520");
        assert.equal(npCard?.h, 320, "keep-new-project with one repository opens at its minimum height");
        assert.equal(npCard?.rounded, 0, "keep-new-project card uses square corners (rounded 0)");

        clickElement(npCompactView.render(npCompactCx), "np-browse");
        await flushAsync();
        assert.equal(npCompactView.browsing, true, "keep-new-project opens remote folder browser");
        assert.equal(
          npCompactView.browser.dirs.length,
          1,
          "FolderBrowserController loads remote dirs without global setTimeout"
        );
        const npBrowserTree = npCompactView.render(npCompactCx);
        const npBrowserCard = findCardProps(npBrowserTree, "keep-new-project-card");
        assert.equal(npBrowserCard?.w, 600, "keep-new-project folder browser width === 600");
        assert.equal(npBrowserCard?.h, 440, "keep-new-project folder browser height === 440");
        const remHostHeader = findById(npBrowserTree, "fb-host-header")?.node;
        assert.ok(remHostHeader, "Remote FolderBrowser renders fb-host-header bar");
        const remHeaderTexts = collectText(remHostHeader).join(" ");
        assert.ok(
          remHeaderTexts.includes("gpu-box"),
          `Remote FolderBrowser header names the host, got: ${remHeaderTexts}`
        );
        const remHostTextNode = nodeChildren(nodeChildren(remHostHeader)?.[0])?.[1];
        assert.ok(
          remHostTextNode && "flex_1" in nodeProps(remHostTextNode) && "min_w" in nodeProps(remHostTextNode),
          "FolderBrowser host label uses flex_1 + min_w(0) so GPUI never collapses it to 0px"
        );
        const remBrowserTexts = collectText(npBrowserTree).join("\n");
        assert.ok(
          !remBrowserTexts.includes("Remote · @") && !remBrowserTexts.includes("원격 · @"),
          "Remote FolderBrowser omits duplicate footer host label"
        );
        clickElement(npBrowserTree, "fb-close");
        npCompactView.close?.();

        const { view: npLocalBrowserView, cx: npLocalBrowserCx } = mountView("keep-new-project", {
          machine: null,
          openBrowser: true,
        });
        await flushAsync();
        const locBrowserTree = npLocalBrowserView.render(npLocalBrowserCx);
        const locHeaderTexts = collectText(findById(locBrowserTree, "fb-host-header")?.node).join(" ");
        assert.ok(
          locHeaderTexts.includes("This computer") || locHeaderTexts.includes("이 컴퓨터"),
          `Local FolderBrowser header says This computer, got: ${locHeaderTexts}`
        );
        const locBrowserTexts = collectText(locBrowserTree).join("\n");
        assert.ok(
          !locBrowserTexts.includes("Local filesystem") && !locBrowserTexts.includes("로컬 파일 시스템"),
          "Local FolderBrowser omits duplicate footer host label"
        );
        clickElement(locBrowserTree, "fb-close");
        npLocalBrowserView.close?.();

        // 2. Short project lists leave room for the picker, with no jump when the user filters.
        const { view: ntCompactView, cx: ntCompactCx } = mountView("keep-new-thread", {});
        await flushAsync();
        const ntCard = findCardProps(ntCompactView.render(ntCompactCx), "keep-new-thread-card");
        assert.equal(ntCard?.w, 520, "keep-new-thread compact width === 520");
        assert.ok(ntCard.h >= 320 && ntCard.h <= 640, "Launcher opens at least 320px tall, at most 640px");
        ntCompactView.searchInput.set_value("not-a-project");
        ntCompactView.searchInput.emit("change", {}, ntCompactCx);
        assert.equal(findCardProps(ntCompactView.render(ntCompactCx), "keep-new-thread-card").h, ntCard.h);
        ntCompactView.searchInput.set_value("");
        ntCompactView.searchInput.emit("change", {}, ntCompactCx);
        assert.equal(ntCard?.rounded, 0, "keep-new-thread card uses square corners (rounded 0)");
        ntCompactView.showAgents = true;
        const ntPopoverCard = findCardProps(ntCompactView.render(ntCompactCx), "nt-agent-popover");
        assert.equal(ntPopoverCard?.rounded, 0, "nt-agent-popover uses square corners (rounded 0)");
        ntCompactView.close?.();

        // 3. keep-confirm compact card: 420 wide, as tall as its content
        const { view: cfCompactView, cx: cfCompactCx } = mountView("keep-confirm", {
          title: "Confirm",
          message: "Proceed?",
          action: { type: "unpin", tabId: "tb1" },
        });
        const cfCard = findCardProps(cfCompactView.render(cfCompactCx), "keep-confirm-card");
        assert.equal(cfCard?.w, 420, "keep-confirm compact width === 420");
        assert.equal(cfCard?.h ?? null, null, "keep-confirm has no fixed height (body is top-aligned, no filler)");
        assert.equal(cfCard?.rounded, 0, "keep-confirm card uses square corners (rounded 0)");
        cfCompactView.close?.();

        // 4. keep-prs compact card: 660 wide, as tall as its rows between 240 and 470
        const { view: prCompactView, cx: prCompactCx } = mountView("keep-prs", {});
        await flushAsync();
        const prCard = findCardProps(prCompactView.render(prCompactCx), "keep-prs-card");
        assert.equal(prCard?.w, 660, "keep-prs compact width === 660");
        assert.ok(prCard?.h >= 240 && prCard?.h <= 470, "keep-prs height stays between 240 and 470");
        assert.equal(prCard?.rounded, 0, "keep-prs card uses square corners (rounded 0)");
        prCompactView.close?.();

        // 5. keep-settings Bento card: 940 wide, grows past 640 so the lifecycle edge pane gets room
        const { view: stCompactView, cx: stCompactCx } = mountView("keep-settings", {});
        await flushAsync();
        const stCard = findCardProps(stCompactView.render(stCompactCx), "keep-settings-card");
        assert.equal(stCard?.w, 940, "keep-settings Bento width === 940");
        assert.ok(stCard?.h >= 640, "keep-settings Bento height never drops below 640");
        stCompactView._lcH = { ...stCompactView._lcH, top: 471 };
        const stTall = findCardProps(stCompactView.render(stCompactCx), "keep-settings-card");
        assert.ok(stTall?.h > 640, "measured lifecycle block grows the dialog past 640");
        assert.equal(stCard?.rounded, 0, "keep-settings card uses square corners (rounded 0)");
        stCompactView.close?.();

        // 6. keep-banner mount & close() cleanup + sidebar toast auto-dismiss without global setTimeout
        const { view: bnTimerView, cx: bnTimerCx } = mountView("keep-banner");
        bnTimerView.render(bnTimerCx);
        bnTimerView.close?.();

        const scheduledToastTimers = [];
        let toastNotifyCount = 0;
        const hdrToastCx = Object.assign(makeCx(), {
          notify() {
            toastNotifyCount++;
          },
          timer: {
            after(ms, fn) {
              scheduledToastTimers.push({ ms, fn });
            },
          },
        });
        const hdrToastView = new modClasses["keep-header"]();
        hdrToastView.init({}, hdrToastCx);
        await flushAsync();
        const { view: sbToastView, cx: sbToastCx } = mountView("keep-sidebar");

        core.clearToast();
        scheduledToastTimers.length = 0;
        toastNotifyCount = 0;
        core.showToast("Toast without setTimeout");
        const toastObj = core.getState().ui.toast;
        assert.ok(toastObj, "showToast sets toast even without global setTimeout");
        assert.ok(toastObj.expiresAt >= toastObj.createdAt + 4900, "showToast stamps ~5000ms expiresAt");

        sbToastView.render(sbToastCx);
        const expiryTimer = scheduledToastTimers.find((t) => t.ms >= 4800 && t.ms <= 5200);
        assert.ok(
          expiryTimer,
          `Expected ~5s toast expiry timer via keep-header timer provider, got ${JSON.stringify(scheduledToastTimers.map((t) => t.ms))}`
        );
        assert.ok(core.getState().ui.toast, "Toast remains visible until timer fires");
        expiryTimer.fn();
        assert.equal(core.getState().ui.toast, null, "syncToastTimer clears toast when 5s timer fires");

        // Already-expired toast clears immediately during syncToastTimer without leaking extra timers
        scheduledToastTimers.length = 0;
        toastNotifyCount = 0;
        core.showToast("Expired toast");
        core.mutateUi((d) => {
          if (d.toast) d.toast.expiresAt = Date.now() - 10;
        });
        hdrToastView.render(hdrToastCx);
        assert.equal(core.getState().ui.toast, null, "Expired toast clears immediately on syncToastTimer");
        assert.ok(toastNotifyCount >= 1, "Clearing expired toast notifies keep-header");
        hdrToastView.close?.();

        // Unsettled sleeping active card displays moon/sleeping status in inbox, and deleted tombstone tabs stay hidden
        const prevSpacesUi = host.spaces;
        const prevPanesUi = host.panes;
        const prevTermsUi = host.terminals;
        const prevAgentsUi = host.agents;
        const prevActUi = core.getState().ui.viewingSettledTab;
        try {
          host.spaces = [
            {
              id: "sp-sleep-ui",
              name: "SleepProj",
              folder: "/tmp/sleep-proj",
              tabs: [
                { id: "tb-inbox-sleep", index: 1, name: "Sleepy Active", named: true, active: false },
                { id: "tb-deleted-ui", index: 2, name: "Deleted Ghost", named: true, active: false },
              ],
            },
          ];
          host.panes = [
            {
              pane: "p-is",
              tab: "tb-inbox-sleep",
              mod: "keep-dormant",
              props: { snapshot: { agent: "claude", title: "Sleepy Active", cwd: "/tmp/sleep-proj" } },
            },
            { pane: "p-du", tab: "tb-deleted-ui", mod: "keep-dormant" },
          ];
          host.terminals = [];
          host.agents = [];
          core.startDaemonSync();
          await flushAsync();
          await flushAsync();
          host._activeWsPush?.({
            type: "event",
            event: "state.snapshot",
            core_id: "local-1",
            data: {
              snapshot: {
                head_seq: 10,
                projects: {},
                sessions: {
                  "tb-inbox-sleep": mkSessionView({
                    id: "tb-inbox-sleep",
                    spaceId: "sp-sleep-ui",
                    title: "Sleepy Active",
                    shelf: "active",
                    residency: "unloaded",
                    ownActivity: "idle",
                  }),
                },
                deleted_tabs: ["tb-deleted-ui"],
                settings: {},
              },
            },
          });
          await flushAsync();
          await flushAsync();
          sbToastView._modelCache = null;
          const sbSleepTree = sbToastView.render(sbToastCx);
          const inboxRow = findById(sbSleepTree, "th-item-tb-inbox-sleep")?.node;
          assert.ok(inboxRow, "Active inbox renders unsettled unloaded row");
          const inboxRowTexts = collectText(inboxRow).join(" ");
          assert.ok(
            inboxRowTexts.includes("Sleeping") || inboxRowTexts.includes("절전 중"),
            `Expected sleeping label on unsettled sleeping inbox card, got: ${inboxRowTexts}`
          );
          assert.equal(
            findById(sbSleepTree, "th-item-tb-deleted-ui")?.node ?? null,
            null,
            "Deleted tombstone tab is hidden from keep-sidebar"
          );
        } finally {
          core.closeProjectHome();
          core.stopDaemonSync({ disconnect: true });
          host.spaces = prevSpacesUi;
          host.panes = prevPanesUi;
          host.terminals = prevTermsUi;
          host.agents = prevAgentsUi;
          core.mutateState((d) => {
            delete d.sessions["tb-inbox-sleep"];
            d.ui.viewingSettledTab = prevActUi;
          });
        }

        sbToastView.close?.();
      } finally {
        core.stopDaemonSync({ disconnect: true });
        core.clearToast();
        host.wsMockActive = false;
        host.rpcHandler = async () => ({});
      }
    }
  });
  test("25: warm-frame FFI budget (<50), 15s cache fix & 16px resize deadband", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mkSessionView, patchSessionView, mountView, core, findById } = drv;
    drv.seedWorkspace();
    // ---------------------------------------------------------------------------
    // 25. Frame Snapshot FFI Budget, 15s Cache Fix & Resize 16px Deadband Regression Gate
    // ---------------------------------------------------------------------------
    {
      const savedSpaces25 = host.spaces;
      const savedPanes25 = host.panes;
      const savedTerms25 = host.terminals;
      const savedAgents25 = host.agents;
      const savedMachines25 = host.machines;
      const savedFocused25 = host.focused;
      const savedLayout25 = host.layout;
      const savedProps25 = host.props;
      const savedSettings25 = core.getSettings();
      const savedState25 = core.getState();
      const savedHdrW25 = host.shared.get("keep.hdrW");
      const savedSideW25 = host.shared.get("keep.sideW");
      const savedStateRev25 = host.shared.get("keep.stateRev");
      const savedNotice25 = host.shared.get("keep.sessionNoticeSeen");
      const savedFocusTrack25 = host.shared.get("keep.focusTrack");
      const origDateNow25 = Date.now;
      const origSharedGet25 = host.shared.get.bind(host.shared);
      const origSharedSet25 = host.shared.set.bind(host.shared);
      const origWinDesc25 = Object.getOwnPropertyDescriptor(host, "window");
      const origSetDesc25 = Object.getOwnPropertyDescriptor(host, "settings");
      const origHomeDesc25 = Object.getOwnPropertyDescriptor(host, "home");

      const ffiCounts = { sharedGet: 0, sharedSet: 0, window: 0, settings: 0, home: 0 };
      const resetCounts = () => {
        ffiCounts.sharedGet = 0;
        ffiCounts.sharedSet = 0;
        ffiCounts.window = 0;
        ffiCounts.settings = 0;
        ffiCounts.home = 0;
      };
      const wrapProp = (prop, origDesc) => {
        const val = origDesc && "value" in origDesc ? origDesc.value : host[prop];
        Object.defineProperty(host, prop, {
          configurable: true,
          enumerable: true,
          get() {
            ffiCounts[prop]++;
            return val;
          },
        });
      };

      let sbPerf = null;
      let hdPerf = null;
      let pfPerf = null;
      let sbSnooze = null;
      let hdResize = null;
      let sbResize = null;

      try {
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "connected", layout: "ready" },
        ];
        host.shared.set("keep.daemonStatus", { status: "connected" });
        host.shared.set("keep.daemonPeers", [
          { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
        ]);
        host.shared.set("keep.machineHomes", { "gpu-box": "/home/tester" });
        host.shared.set("keep.rpcOutbox", []);
        host.shared.set("keep.rpcActionFlight", {});

        const spaces60 = [];
        const panes100 = [];
        const terms100 = [];
        const agents100 = [];
        const sessions100 = {};
        const projects60 = {};
        const gitCache60 = {};
        const prCache60 = {};
        const now25 = origDateNow25();

        for (let p = 0; p < 60; p++) {
          const machine = p < 20 ? null : "gpu-box";
          const folder = machine ? `/data/repos/r-${p}` : `/Users/tester/dev/r-${p}`;
          const pKey = `${machine || "local"}::${folder}`;
          projects60[pKey] = { key: pKey, machine, name: `r-${p}`, folder };
          gitCache60[pKey] = {
            cwd: folder,
            root: folder,
            branch: `feat/work-${p}`,
            isGit: true,
            isWorktree: p % 3 === 0,
            dirty: p % 2 === 0,
            aheadCount: p % 4,
            repoIdentity: `github.com/org/r-${p}`,
          };
          prCache60[`${machine || "local"}::${folder}:feat/work-${p}`] = {
            number: 100 + p,
            state: "OPEN",
            title: `PR ${p}`,
            url: `https://github.com/org/r-${p}/pull/${100 + p}`,
            additions: 12,
            deletions: 4,
            root: folder,
            machine,
          };
          const spId = `sp-25-${p}`;
          const spTabs = [];
          const tCount = p < 40 ? 2 : 1;
          for (let ti = 0; ti < tCount; ti++) {
            const idx = p * 2 + ti;
            const tabId = `tab-25-${idx}`;
            const termAddr = `${machine ? `${machine}/` : ""}t-25-${idx}`;
            const status =
              idx % 10 === 0 ? "pending_approval" : idx % 7 === 0 ? "working" : idx % 5 === 0 ? "completed" : "idle";
            const settled = idx >= 70 && idx < 85;
            const snoozedUntil = idx >= 85 ? now25 + 3600000 : null;
            spTabs.push({ id: tabId, name: `Thread ${idx}`, named: true, active: idx === 0, status, settled });
            panes100.push({
              pane: `pane-25-${idx}`,
              tab: tabId,
              terminal: termAddr,
              cwd: folder,
              branch: `feat/work-${p}`,
              status,
            });
            terms100.push({ address: termAddr, state: "running", status: { state: status }, turn: 2 });
            agents100.push({ address: termAddr, status, title: `Agent ${idx}`, since: now25 - 5000 });
            sessions100[tabId] = mkSessionView({
              now: now25,
              id: tabId,
              spaceId: spId,
              title: `Task ${idx}`,
              ownActivity: status,
              effectiveActivity: status,
              shelf: settled ? "settled" : snoozedUntil ? "snoozed" : idx < 3 ? "pinned" : "active",
              settledAt: settled ? now25 - 60000 : null,
              snoozedUntil,
              wake: idx === 1 ? { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: now25 - 1000 } : null,
              pinnedAt: idx < 3 ? now25 - 1000 : null,
              unread: idx % 5 === 0,
              lastTurn: 2,
              seenTurn: idx % 5 === 0 ? 1 : 2,
              lastActivityAt: now25 - idx * 5000,
              updatedAt: now25 - idx * 5000,
              createdAt: now25 - idx * 10000,
              trackedPrs: idx % 3 === 0 ? [{ number: 100 + p, state: "OPEN", additions: 12, deletions: 4 }] : [],
            });
          }
          spaces60.push({ id: spId, name: `r-${p}`, folder, machine, active: p === 0, tabs: spTabs });
        }

        host.spaces = spaces60;
        host.panes = panes100;
        host.terminals = terms100;
        host.agents = agents100;
        host.focused = { space: "sp-25-0", tab: "tab-25-0", pane: "pane-25-0" };
        host.layout = {
          id: "root",
          children: [
            { id: "sidebar", hidden: false, px: 312 },
            { id: "panel", hidden: true, px: 436 },
            { id: "banner", hidden: true },
            { id: "sub-tabs", hidden: true },
            {
              id: "work-content",
              active: "work-stage",
              children: [
                {
                  id: "work-stage",
                  children: [
                    { id: "terminal-col", hidden: false },
                    { id: "file-stage", hidden: true },
                    { id: "file-stage-bottom", hidden: true },
                  ],
                },
              ],
            },
            { id: "panel-body", active: "diff" },
          ],
        };
        core.updateSettings({ sidebarWorkingShelfEnabled: true, uxGroupAttention: true, showRepoFavicons: true });
        core.mutateState((d) => {
          d.sessions = sessions100;
          d.projects = projects60;
          d.gitCache = gitCache60;
          d.prCache = prCache60;
          d.machines = host.machines;
        });

        const sbM = mountView("keep-sidebar");
        sbPerf = sbM.view;
        const hdM = mountView("keep-header");
        hdPerf = hdM.view;

        host.shared.get = (k) => {
          ffiCounts.sharedGet++;
          return origSharedGet25(k);
        };
        host.shared.set = (k, v) => {
          ffiCounts.sharedSet++;
          return origSharedSet25(k, v);
        };
        wrapProp("window", origWinDesc25);
        wrapProp("settings", origSetDesc25);
        wrapProp("home", origHomeDesc25);

        host.modelSync = false;
        resetCounts();
        sbPerf.render(sbM.cx);
        assert.ok(ffiCounts.sharedGet < 50, `25: KeepSidebar COLD sharedGet=${ffiCounts.sharedGet} < 50`);
        assert.ok(ffiCounts.window <= 3, `25: KeepSidebar COLD window=${ffiCounts.window} <= 3`);
        assert.ok(ffiCounts.settings <= 3, `25: KeepSidebar COLD settings=${ffiCounts.settings} <= 3`);
        assert.ok(ffiCounts.home <= 2, `25: KeepSidebar COLD home=${ffiCounts.home} <= 2`);

        resetCounts();
        sbPerf.render(sbM.cx);
        assert.ok(ffiCounts.sharedGet < 30, `25: KeepSidebar WARM sharedGet=${ffiCounts.sharedGet} < 30`);
        assert.ok(ffiCounts.window <= 2, `25: KeepSidebar WARM window=${ffiCounts.window} <= 2`);
        assert.ok(ffiCounts.settings <= 2, `25: KeepSidebar WARM settings=${ffiCounts.settings} <= 2`);
        assert.ok(ffiCounts.home <= 2, `25: KeepSidebar WARM home=${ffiCounts.home} <= 2`);
        assert.equal(ffiCounts.sharedSet, 0, "25: KeepSidebar WARM render emits 0 setShared calls");
        host.modelSync = true;

        resetCounts();
        hdPerf.render(hdM.cx);
        assert.ok(ffiCounts.sharedGet < 50, `25: KeepHeader COLD sharedGet=${ffiCounts.sharedGet} < 50`);
        assert.ok(ffiCounts.window <= 3, `25: KeepHeader COLD window=${ffiCounts.window} <= 3`);
        assert.ok(ffiCounts.settings <= 3, `25: KeepHeader COLD settings=${ffiCounts.settings} <= 3`);
        assert.ok(ffiCounts.home <= 2, `25: KeepHeader COLD home=${ffiCounts.home} <= 2`);

        resetCounts();
        hdPerf.render(hdM.cx);
        assert.ok(ffiCounts.sharedGet < 50, `25: KeepHeader WARM sharedGet=${ffiCounts.sharedGet} < 50`);
        assert.ok(ffiCounts.window <= 3, `25: KeepHeader WARM window=${ffiCounts.window} <= 3`);
        assert.ok(ffiCounts.settings <= 3, `25: KeepHeader WARM settings=${ffiCounts.settings} <= 3`);
        assert.ok(ffiCounts.home <= 2, `25: KeepHeader WARM home=${ffiCounts.home} <= 2`);
        assert.equal(ffiCounts.sharedSet, 0, "25: KeepHeader WARM render emits 0 setShared calls");

        const pfM = mountView("keep-project-filter", { projects: Object.values(projects60) });
        pfPerf = pfM.view;
        resetCounts();
        pfPerf.render(pfM.cx);
        assert.ok(ffiCounts.sharedGet < 40, `25: KeepProjectFilter (60 proj) sharedGet=${ffiCounts.sharedGet} < 40`);
        assert.ok(ffiCounts.window <= 3, `25: KeepProjectFilter (60 proj) window=${ffiCounts.window} <= 3`);

        // 15s wipe removal & exact snoozedUntil invalidation
        let fakeNow = origDateNow25();
        Date.now = () => fakeNow;
        host.spaces = [
          {
            id: "sp-snz",
            name: "snz-proj",
            folder: "/Users/tester/dev/snz-proj",
            machine: null,
            active: true,
            tabs: [{ id: "tab-snz", name: "Snoozed", named: true, active: true, status: "idle" }],
          },
        ];
        host.panes = [{ pane: "pane-snz", tab: "tab-snz", terminal: "t-snz", cwd: "/Users/tester/dev/snz-proj" }];
        host.terminals = [{ address: "t-snz", state: "running", status: { state: "idle" } }];
        host.agents = [];
        host.focused = { space: "sp-snz", tab: "tab-snz", pane: "pane-snz" };
        core.mutateState((d) => {
          d.projects = {
            "local::/Users/tester/dev/snz-proj": {
              key: "local::/Users/tester/dev/snz-proj",
              machine: null,
              name: "snz-proj",
              folder: "/Users/tester/dev/snz-proj",
            },
          };
          d.sessions = {
            "tab-snz": mkSessionView({
              now: fakeNow,
              id: "tab-snz",
              spaceId: "sp-snz",
              title: "Snoozed Task",
              shelf: "snoozed",
              snoozedUntil: fakeNow + 60000,
              wake: null,
              lastActivityAt: fakeNow,
            }),
          };
          d.gitCache = {};
          d.prCache = {};
        });
        const sbSnzM = mountView("keep-sidebar");
        sbSnooze = sbSnzM.view;
        sbSnooze.render(sbSnzM.cx);
        const cacheT0 = sbSnooze._modelCache;
        assert.equal(cacheT0.snoozedRows.length, 1, "25: active snoozed thread placed in snoozedRows at t0");
        assert.equal(
          cacheT0.nextTimeTransitionAt,
          fakeNow + 60000,
          "25: nextTimeTransitionAt pinned to exact snoozedUntil"
        );

        fakeNow += 30000;
        sbSnooze.render(sbSnzM.cx);
        assert.equal(sbSnooze._modelCache, cacheT0, "25: _modelCache preserved past 15s/30s before snoozedUntil");

        fakeNow += 30000;
        sbSnooze.render(sbSnzM.cx);
        assert.notEqual(sbSnooze._modelCache, cacheT0, "25: _modelCache rebuilds once now reaches snoozedUntil");
        core.mutateState((d) => {
          d.sessions["tab-snz"] = patchSessionView(d.sessions["tab-snz"], {
            shelf: "active",
            snoozedUntil: null,
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: fakeNow },
          });
        });
        sbSnooze.render(sbSnzM.cx);
        assert.equal(
          sbSnooze._modelCache.snoozedRows.length,
          0,
          "25: woke session leaves snoozedRows immediately on server SSOT shelf transition"
        );

        // Host-field changes (pane.branch / pane.program) invalidate _modelCache without a stateRev bump
        const cacheBeforeHostField = sbSnooze._modelCache;
        host.panes[0].branch = "feat/host-branch";
        sbSnooze.render(sbSnzM.cx);
        assert.notEqual(sbSnooze._modelCache, cacheBeforeHostField, "25: pane.branch change invalidates _modelCache");
        const cacheBeforeProg = sbSnooze._modelCache;
        host.panes[0].program = { key: "claude", name: "claude", shell: false, agent: true };
        sbSnooze.render(sbSnzM.cx);
        assert.notEqual(sbSnooze._modelCache, cacheBeforeProg, "25: pane.program change invalidates _modelCache");
        const cacheBeforeAgentApp = sbSnooze._modelCache;
        host.agents = [{ address: "t-snz", status: "working", app: "codex", program: { key: "codex" } }];
        sbSnooze.render(sbSnzM.cx);
        assert.notEqual(sbSnooze._modelCache, cacheBeforeAgentApp, "25: agent seeded in cache");
        const cacheBeforeAppOnly = sbSnooze._modelCache;
        host.agents[0].app = "claude";
        sbSnooze.render(sbSnzM.cx);
        assert.notEqual(sbSnooze._modelCache, cacheBeforeAppOnly, "25: agent.app change invalidates _modelCache");
        const cacheBeforeAgentProgKey = sbSnooze._modelCache;
        host.agents[0].program = { key: "omp" };
        sbSnooze.render(sbSnzM.cx);
        assert.notEqual(
          sbSnooze._modelCache,
          cacheBeforeAgentProgKey,
          "25: agent.program.key change invalidates _modelCache"
        );
        Date.now = origDateNow25;

        // 16px resize setShared deadband for keep.hdrW & keep.sideW
        host.shared.delete("keep.hdrW");
        host.shared.delete("keep.sideW");
        const hdrWrites = [];
        const sideWrites = [];
        host.shared.set = (k, v) => {
          if (k === "keep.hdrW") hdrWrites.push(v);
          if (k === "keep.sideW") sideWrites.push(v);
          return origSharedSet25(k, v);
        };
        const hdRM = mountView("keep-header");
        hdResize = hdRM.view;
        const hdrNodeR = findById(hdResize.render(hdRM.cx), "keep-header-root").node;
        nodeHandler(hdrNodeR, "size_change")({ width: 700, height: 42 }, hdRM.cx);
        for (let w = 701; w <= 710; w++) {
          nodeHandler(hdrNodeR, "size_change")({ width: w, height: 42 }, hdRM.cx);
        }
        assert.deepEqual(hdrWrites, [700], "25: keep.hdrW ignores 1px resize jitter inside 16px deadband");
        nodeHandler(hdrNodeR, "size_change")({ width: 720, height: 42 }, hdRM.cx);
        assert.deepEqual(hdrWrites, [700, 720], "25: keep.hdrW updates once resize delta >= 16px");

        const sbRM = mountView("keep-sidebar");
        sbResize = sbRM.view;
        const sbNodeR = findById(sbResize.render(sbRM.cx), "keep-sidebar-root").node;
        nodeHandler(sbNodeR, "size_change")({ width: 300, height: 700 }, sbRM.cx);
        for (let w = 301; w <= 310; w++) {
          nodeHandler(sbNodeR, "size_change")({ width: w, height: 700 }, sbRM.cx);
        }
        assert.deepEqual(sideWrites, [300], "25: keep.sideW ignores 1px resize jitter inside 16px deadband");
        nodeHandler(sbNodeR, "size_change")({ width: 320, height: 700 }, sbRM.cx);
        assert.deepEqual(sideWrites, [300, 320], "25: keep.sideW updates once resize delta >= 16px");

        // 25e: Braille spinner title ticks (omp 8-30Hz) must hit KeepSidebar._modelCache with 0 rebuilds
        host.spaces = [
          { id: "sp-spin", name: "proj", folder: "/tmp/proj", tabs: [{ id: "tb-spin", name: "Task", active: true }] },
        ];
        host.panes = [
          {
            pane: "p-spin",
            tab: "tb-spin",
            terminal: "t-spin",
            app: "omp",
            title: "π ⠇ Fix render stalls",
            cwd: "/tmp/proj",
            active: true,
          },
        ];
        host.terminals = [
          { address: "t-spin", agent: "omp", title: "π ⠇ Fix render stalls", state: "running", status: "working" },
        ];
        host.agents = [
          { address: "t-spin", terminal: "t-spin", app: "omp", status: "working", title: "π ⠇ Fix render stalls" },
        ];
        host.focused = { space: "sp-spin", tab: "tb-spin", pane: "p-spin" };
        sbResize.render(sbRM.cx);
        const cachedModelBeforeSpinner = sbResize._modelCache;
        assert.ok(cachedModelBeforeSpinner, "25e: sidebar populates _modelCache");
        for (const glyph of ["⠋", "⠙", "⠸", "⠴", "⠦", "|", "/", "-", "🚀"]) {
          const nextTitle = `π ${glyph} Fix render stalls`;
          host.panes = [{ ...host.panes[0], app: "omp", title: nextTitle }];
          host.terminals = [{ ...host.terminals[0], agent: "omp", title: nextTitle }];
          host.agents = [{ ...host.agents[0], app: "omp", title: nextTitle }];
          sbResize.render(sbRM.cx);
          assert.equal(
            sbResize._modelCache,
            cachedModelBeforeSpinner,
            `25e: omp configurable spinner tick '${glyph}' must reuse KeepSidebar._modelCache without rebuilding`
          );
        }
        host.panes = [{ ...host.panes[0], title: "π ⠙ New semantic title" }];
        host.terminals = [{ ...host.terminals[0], title: "π ⠙ New semantic title" }];
        host.agents = [{ ...host.agents[0], title: "π ⠙ New semantic title" }];
        sbResize.render(sbRM.cx);
        assert.notEqual(
          sbResize._modelCache,
          cachedModelBeforeSpinner,
          "25e: semantic title change invalidates KeepSidebar._modelCache"
        );

        console.log(
          "PASS (25): Frame snapshot FFI budget (<50), 15s cache fix, 16px resize deadband & spinner cache hit"
        );
      } finally {
        Date.now = origDateNow25;
        sbPerf?.close?.();
        hdPerf?.close?.();
        pfPerf?.close?.();
        sbSnooze?.close?.();
        hdResize?.close?.();
        sbResize?.close?.();
        host.shared.get = origSharedGet25;
        host.shared.set = origSharedSet25;
        if (origWinDesc25) Object.defineProperty(host, "window", origWinDesc25);
        if (origSetDesc25) Object.defineProperty(host, "settings", origSetDesc25);
        if (origHomeDesc25) Object.defineProperty(host, "home", origHomeDesc25);
        host.spaces = savedSpaces25;
        host.panes = savedPanes25;
        host.terminals = savedTerms25;
        host.agents = savedAgents25;
        host.machines = savedMachines25;
        host.focused = savedFocused25;
        host.layout = savedLayout25;
        host.props = savedProps25;
        if (savedHdrW25 === undefined) host.shared.delete("keep.hdrW");
        else host.shared.set("keep.hdrW", savedHdrW25);
        if (savedSideW25 === undefined) host.shared.delete("keep.sideW");
        else host.shared.set("keep.sideW", savedSideW25);
        if (savedNotice25 === undefined) host.shared.delete("keep.sessionNoticeSeen");
        else host.shared.set("keep.sessionNoticeSeen", savedNotice25);
        if (savedFocusTrack25 === undefined) host.shared.delete("keep.focusTrack");
        else host.shared.set("keep.focusTrack", savedFocusTrack25);
        if (savedStateRev25 === undefined) host.shared.delete("keep.stateRev");
        else host.shared.set("keep.stateRev", savedStateRev25);
        core.updateSettings(savedSettings25);
        core.mutateState((d) => {
          Object.assign(d, savedState25);
        });
      }
    }

    // 26. Scale & Spinner Storm Stress Test (100 sessions, 200 spinner ticks, single atomic setShared)
    {
      const savedSpaces26 = host.spaces;
      const savedPanes26 = host.panes;
      const savedTerms26 = host.terminals;
      const savedAgents26 = host.agents;
      const savedFocused26 = host.focused;
      const savedProps26 = host.props;
      const savedState26 = core.getState();
      const origSharedSet26 = host.shared.set.bind(host.shared);
      let sbStress = null;
      let dmStress = null;
      try {
        const stressSpaces = [];
        const stressPanes = [];
        const stressTerms = [];
        const stressAgents = [];
        const stressSessions = {};
        const stressGit = {};
        const stressPr = {};
        for (let i = 0; i < 100; i++) {
          const spId = `sp-st-${i % 10}`;
          const tbId = `tb-st-${i}`;
          if (i < 10) {
            stressSpaces.push({
              id: spId,
              name: `proj-${i}`,
              folder: `/tmp/stress-proj-${i}`,
              active: i === 0,
              tabs: [],
            });
            stressGit[`local::/tmp/stress-proj-${i}`] = {
              cwd: `/tmp/stress-proj-${i}`,
              branch: `feat/s-${i}`,
              isGit: true,
              dirty: i % 2 === 0,
            };
            stressPr[`local::/tmp/stress-proj-${i}::feat/s-${i}`] = {
              number: 100 + i,
              state: "OPEN",
              title: `Stress PR ${i}`,
            };
          }
          stressSpaces[i % 10].tabs.push({ id: tbId, name: `Session ${i}`, active: i === 0 });
          const isUnloaded = i >= 20;
          stressSessions[tbId] = {
            id: tbId,
            spaceId: spId,
            title: `Session ${i}`,
            shelf: i % 5 === 0 ? "settled" : "active",
            residency: isUnloaded ? "unloaded" : "live",
            snapshot: isUnloaded
              ? {
                  cwd: `/tmp/stress-proj-${i % 10}`,
                  title: `Session ${i}`,
                  previewLines: Array.from({ length: 40 }, (_, l) => `heavy-line-${i}-${l}-${"z".repeat(120)}`),
                  secondaryPanes: [{ cwd: `/tmp/stress-proj-${i % 10}` }],
                  paneLayout: { type: "pane" },
                }
              : null,
          };
          if (!isUnloaded) {
            stressPanes.push({
              pane: `pn-st-${i}`,
              tab: tbId,
              terminal: `tm-st-${i}`,
              app: "omp",
              title: `π ⠇ Session ${i}`,
              active: i === 0,
            });
            stressTerms.push({
              address: `tm-st-${i}`,
              state: "running",
              status: "working",
              agent: "omp",
              title: `π ⠇ Session ${i}`,
            });
            stressAgents.push({
              address: `ag-st-${i}`,
              terminal: `tm-st-${i}`,
              app: "omp",
              status: "working",
              title: `π ⠇ Session ${i}`,
            });
          }
        }

        let sharedWriteCount = 0;
        const writtenKeys = [];
        host.shared.set = (k, v) => {
          sharedWriteCount++;
          writtenKeys.push(k);
          return origSharedSet26(k, v);
        };

        core.mutateState((d) => {
          d.sessions = stressSessions;
          d.gitCache = stressGit;
          d.prCache = stressPr;
        });
        assert.equal(sharedWriteCount, 1, "26: 100-session state commit performs exactly 1 setShared call");
        assert.deepEqual(writtenKeys, ["keep.state"], "26: only single keep.state key written (no shards)");

        const storedStress = host.shared.get("keep.state");
        const storedBytes = JSON.stringify(storedStress).length;
        assert.ok(storedBytes < 45_000, `26: 100-session keep.state stayed compact (${storedBytes} bytes)`);
        for (let i = 20; i < 100; i++) {
          const snap = storedStress.sessions[`tb-st-${i}`]?.snapshot;
          assert.equal("previewLines" in snap, false, `26: previewLines stripped for tb-st-${i}`);
        }

        // Identical mutation must trigger 0 writes
        sharedWriteCount = 0;
        core.mutateState(() => {});
        assert.equal(sharedWriteCount, 0, "26: no-op mutation triggers 0 setShared writes");

        // 200 omp spinner ticks across 20 live agents in a 100-session sidebar must reuse _modelCache 100%
        host.spaces = stressSpaces;
        host.panes = stressPanes;
        host.terminals = stressTerms;
        host.agents = stressAgents;
        host.focused = { space: "sp-st-0", tab: "tb-st-0", pane: "pn-st-0" };

        const sbSM = mountView("keep-sidebar");
        sbStress = sbSM.view;
        sbStress.render(sbSM.cx);
        const baselineModel = sbStress._modelCache;
        assert.ok(baselineModel, "26: 100-session sidebar built initial _modelCache");

        const glyphs = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏", "|", "/", "-", "🚀"];
        const t0 = performance.now();
        for (let tick = 0; tick < 200; tick++) {
          const g = glyphs[tick % glyphs.length];
          host.panes = stressPanes.map((p, idx) => ({ ...p, title: `π ${g} Session ${idx}` }));
          host.terminals = stressTerms.map((t, idx) => ({ ...t, title: `π ${g} Session ${idx}` }));
          host.agents = stressAgents.map((a, idx) => ({ ...a, title: `π ${g} Session ${idx}` }));
          sbStress.render(sbSM.cx);
          assert.equal(sbStress._modelCache, baselineModel, `26: spinner tick ${tick} reused _modelCache`);
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(
          elapsedMs < 2000,
          `26: 200 spinner ticks across 100 sessions stayed fast (${elapsedMs.toFixed(1)}ms)`
        );

        // Verify KeepSidebar uses frame-pinned FFI getters (<= 1 host getter invocation per render frame)
        const rawGetterCounts = { spaces: 0, panes: 0, terminals: 0, agents: 0 };
        const getterDescs = {};
        for (const prop of ["spaces", "panes", "terminals", "agents"]) {
          const curVal = host[prop];
          getterDescs[prop] = Object.getOwnPropertyDescriptor(host, prop);
          Object.defineProperty(host, prop, {
            configurable: true,
            enumerable: true,
            get() {
              rawGetterCounts[prop]++;
              return curVal;
            },
          });
        }
        try {
          host.modelSync = false;
          sbStress.render(sbSM.cx);
          assert.ok(rawGetterCounts.spaces <= 1, `26: frameSpaces FFI calls <= 1 (got ${rawGetterCounts.spaces})`);
          assert.ok(rawGetterCounts.panes <= 1, `26: framePanes FFI calls <= 1 (got ${rawGetterCounts.panes})`);
          assert.ok(
            rawGetterCounts.terminals <= 1,
            `26: frameTerminals FFI calls <= 1 (got ${rawGetterCounts.terminals})`
          );
          assert.ok(rawGetterCounts.agents <= 1, `26: frameAgents FFI calls <= 1 (got ${rawGetterCounts.agents})`);
        } finally {
          host.modelSync = true;
          for (const prop of ["spaces", "panes", "terminals", "agents"]) {
            if (getterDescs[prop]) Object.defineProperty(host, prop, getterDescs[prop]);
          }
        }

        // KeepDormant renders unloaded tab cleanly with props fallback and closes with 0 leaks
        const dmSM = mountView("keep-dormant", {
          tabId: "tb-st-25",
          snapshot: { cwd: "/tmp/stress-proj-5", previewLines: ["fallback-line"] },
        });
        dmStress = dmSM.view;
        dmStress.render(dmSM.cx);
        assert.equal(dmStress._previewTabId, "tb-st-25", "26: keep-dormant initiated on-demand preview for active tab");

        console.log(
          `PASS (26): Stress test (100 sessions, ${storedBytes}B keep.state, 1 setShared, 200 spinner ticks in ${elapsedMs.toFixed(1)}ms)`
        );
      } finally {
        sbStress?.close?.();
        dmStress?.close?.();
        host.shared.set = origSharedSet26;
        host.spaces = savedSpaces26;
        host.panes = savedPanes26;
        host.terminals = savedTerms26;
        host.agents = savedAgents26;
        host.focused = savedFocused26;
        host.props = savedProps26;
        core.mutateState((d) => {
          Object.assign(d, savedState26);
        });
      }
    }
  });
});
