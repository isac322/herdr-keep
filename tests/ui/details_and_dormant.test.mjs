import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeProps } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Banner, details & AgentInfo.since timing", () => {
  test("a sleeping thread wraps its last output on the terminal grid and loses no text", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { mountView, findById, collectText } = drv;
    drv.seedWorkspace();
    const long = `Done. ${"x".repeat(40)} 한글 end`;
    const { view, cx } = mountView("keep-dormant", {
      overlay: "self-keep-dormant-wrap",
      tabId: "tb-none",
      snapshot: { agent: "codex", title: "Wrapped", cwd: "/tmp/alpha", previewLines: ["Older step", "Read", long] },
    });
    const rows = () => nodeChildren(findById(view.render(cx), "dormant-snapshot").node);
    const text = () => rows().map((row) => collectText(row).join(""));
    view._paneW = 600;
    assert.deepEqual(text(), ["Olderstep", "Read", long.replaceAll(" ", "")]);
    view._paneW = 20;
    const wrapped = text();
    assert.ok(wrapped.length > 4, "the long line takes several rows");
    assert.equal(wrapped.slice(2).join(""), long.replaceAll(" ", ""), "no character is cut");
  });

  test("the arrow of the Resume button opens a menu that works by mouse and by keyboard", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { mountView, core, collectIds, clickElement, pressKey, findById } = drv;
    drv.seedWorkspace();
    core.settleThread("tb3", "manual");
    const { view, cx } = mountView("keep-dormant", { tabId: "tb3" });
    const tree = () => view.render(cx);
    const open = () => collectIds(tree()).includes("dormant-resume-keep");
    const press = (key) => pressKey(tree(), "keep-dormant-pane", key);

    clickElement(tree(), "dormant-resume-more");
    assert.ok(open(), "a click on the arrow opens the menu");
    // A press on the arrow is outside the menu: it closes the menu, and the click that follows keeps it closed.
    nodeHandler(findById(tree(), "dormant-resume-pop").node, "mousedown_out")({}, cx);
    nodeHandler(findById(tree(), "dormant-resume-more").node, "mousedown_left")({}, cx);
    clickElement(tree(), "dormant-resume-more");
    assert.ok(!open(), "a second click closes it");

    press("down");
    assert.ok(open(), "Down opens it");
    press("escape");
    assert.ok(!open(), "Escape closes it");
  });

  test("3-(5): keep-banner single-bar suppression, system alerts & snooze countdown", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mkSessionView, mountView, core, collectIds, findById, collectText, clickElement } = drv;
    drv.seedWorkspace();
    // --- (5) keep-banner: single-bar dormant suppression, snoozed/settled/woke fallback & system alerts ---
    {
      const { view, cx } = mountView("keep-banner");
      const savedPanes5 = [...host.panes];
      const savedDaemonSt5 = host.shared.get("keep.daemonStatus");
      try {
        // 5a) settled + unloaded with keep-dormant mounted suppresses keep-banner (single top bar only)
        host.focused = { space: "sp1", tab: "tb3", pane: "p3" };
        assert.equal(
          core.resolveBannerViewModel().visible,
          false,
          "keep-banner suppressed when keep-dormant renders settled thread"
        );
        assert.deepEqual(
          collectIds(view.render(cx)),
          [],
          "keep-banner renders empty div when keep-dormant is active on settled tab"
        );

        // 5b) system/daemon alert STILL shows over dormant pane
        host.shared.set("keep.daemonStatus", { status: "disconnected", errorCode: "daemon_offline" });
        assert.ok(
          collectIds(view.render(cx)).includes("banner-daemon-reconnect"),
          "System disconnected alert stays visible over keep-dormant"
        );
        host.shared.set("keep.daemonStatus", savedDaemonSt5);

        // 5c) non-blocking settled notice lives in keep-statusbar (not blocking keep-banner)
        host.panes = host.panes.map((p) => (p.tab === "tb3" ? { pane: "p3", tab: "tb3", cwd: "/tmp/alpha" } : p));
        assert.equal(
          collectIds(view.render(cx)).includes("banner-primary-act"),
          false,
          "non-blocking settled does not open keep-banner"
        );
        const { view: sb5View, cx: sb5Cx } = mountView("keep-statusbar");
        const undo = findById(sb5View.render(sb5Cx), "sb-notice-unsettle").node;
        assert.ok(collectText(undo).includes(core.t("common.undo")), "The settled notice offers Undo");
        clickElement(sb5View.render(sb5Cx), "sb-notice-unsettle");
        host.panes = [...savedPanes5];

        // 5d) live snoozed thread shows wake notice in keep-statusbar
        host.focused = { space: "sp1", tab: "tb4", pane: "p4" };
        clickElement(sb5View.render(sb5Cx), "sb-notice-wake");
        sb5View.close?.();

        // Reset tb4 snooze for dormant snooze check (clear outbox wake patch first)
        host.shared.set("keep.rpcOutbox", []);
        core.mutateState((d) => {
          if (d.sessions.tb4) {
            d.sessions.tb4 = mkSessionView({
              ...d.sessions.tb4,
              shelf: "snoozed",
              snoozedUntil: Date.now() + 3600000,
              wake: null,
              primaryAttention: null,
              settledAt: null,
            });
          }
        });
        host.panes = host.panes.map((p) =>
          p.tab === "tb4" ? { pane: "p4", tab: "tb4", mod: "keep-dormant", cwd: "/tmp/alpha" } : p
        );
        assert.equal(core.resolveBannerViewModel().visible, false, "keep-banner suppressed on dormant snoozed thread");
        assert.deepEqual(collectIds(view.render(cx)), [], "keep-banner hides while keep-dormant handles snoozed state");
        const { view: dmSnzView, cx: dmSnzCx } = mountView("keep-dormant", {
          overlay: "self-keep-dormant-snoozed",
          tabId: "tb4",
          snapshot: { agent: "codex", title: "Snoozed Thread", cwd: "/tmp/alpha" },
        });
        const dmSnzTree = dmSnzView.render(dmSnzCx);
        const dmSnzIds = collectIds(dmSnzTree);
        const dmSnzTxt = collectText(dmSnzTree).join(" ");
        assert.ok(dmSnzIds.includes("dormant-resume-more"), "Dormant snoozed bar offers other ways to resume");
        assert.ok(!dmSnzIds.includes("dormant-resume-keep"), "They stay in the closed menu");
        assert.ok(
          collectText(findById(dmSnzTree, "dormant-resume-primary").node).join(" ").includes(core.t("common.resume")),
          "Dormant snoozed primary button resumes"
        );
        assert.ok(
          dmSnzTxt.includes(core.t("dormant.statusSnoozed")),
          "Dormant snoozed bar renders Snoozed status label"
        );
        assert.ok(dmSnzTxt.includes(core.t("dormant.promptHintActive")), "Dormant snoozed footer shows the shortcut");
        core.mutateState((d) => {
          d.sessions.tb4 = mkSessionView({
            ...d.sessions.tb4,
            shelf: "archived",
            snoozedUntil: null,
            settledAt: Date.now() - 7200000,
            archivedAt: Date.now() - 7200000,
          });
        });
        const dmArcTree = dmSnzView.render(dmSnzCx);
        const dmArcTxt = collectText(findById(dmArcTree, "dormant-status-strip").node).join(" ");
        assert.ok(dmArcTxt.includes(core.t("dormant.statusArchived")), "An archived thread says so");
        assert.ok(dmArcTxt.includes(core.t("common.restore")), "Its main action is Restore");
        assert.ok(!collectIds(dmArcTree).includes("dormant-resume-keep"), "It offers no resume that stays archived");
        clickElement(dmArcTree, "dormant-resume-primary");
        assert.ok(
          host.shared
            .get("keep.rpcOutbox")
            .some((m) => m.method === "session.archive" && m.params.tab_id === "tb4" && m.params.archived === false),
          "Restore takes the thread out of the archive"
        );
        dmSnzView.close?.();
      } finally {
        host.panes = savedPanes5;
        host.shared.set("keep.daemonStatus", savedDaemonSt5);
        host.shared.set("keep.rpcOutbox", []);
        resetLayout({ bannerHidden: true });
        assert.deepEqual(collectIds(view.render(cx)), [], "keep-banner hidden fast-path");
        host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
        resetLayout({ bannerHidden: false });
      }
    }
  });
  test("3-(6): keep-details section collapsibles & inline row actions", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, collectTooltips, collectIds, collectText, clickElement } =
      drv;
    drv.seedWorkspace();
    // --- (6) keep-details: section collapsibles & inline row actions (#09 Option A) ---
    {
      const { view, cx } = mountView("keep-details");
      resetLayout({ panelTab: "details" });
      const getTree = () => view.render(cx);
      const dtTree = getTree();
      const dtIds = collectIds(dtTree);
      assert.ok(
        !dtIds.includes("dt-status-band") && !dtIds.includes("dt-primary"),
        "keep-details removes top status header band"
      );
      assert.ok(
        !dtIds.includes("dt-pin") && !dtIds.includes("dt-snz") && !dtIds.includes("dt-cln"),
        "keep-details removes bottom triage footer and global storage cleanup"
      );
      assert.ok(
        dtIds.includes("dt-mem") &&
          dtIds.includes("dt-copy-ws") &&
          dtIds.includes("dt-open-ws") &&
          dtIds.includes("dt-copy-br"),
        "keep-details renders inline memory & copy/open buttons"
      );
      assert.ok(
        !collectText(dtTree).some((s) => s.includes("상단 헤더에서 바로 제어")),
        "keep-details must not render preview hint copy"
      );
      assert.ok(collectText(dtTree).includes(core.t("details.wtLinked")), "Details shows the parent's linked checkout");
      const previousFocus = host.focused;
      const previousTb1Children = core.getState().sessions.tb1?.children;
      core.mutateState((d) => {
        if (d.sessions.tb1) {
          d.sessions.tb1 = {
            ...d.sessions.tb1,
            children: {
              ...d.sessions.tb1.children,
              items: [{ address: "detail-child", cwd: "/tmp/details-child", machine: null }],
            },
          };
        }
        d.gitCache["local::/tmp/details-child"] = { isGit: true, isWorktree: false };
      });
      host.focused = { ...previousFocus, shown: "detail-child" };
      const childDetails = getTree();
      assert.ok(
        collectText(childDetails).includes(core.t("details.wtMain")),
        "Details shows the child's main checkout"
      );
      assert.ok(
        !collectText(childDetails).includes(core.t("details.wtLinked")),
        "Details does not show the parent's worktree"
      );
      assert.ok(collectIds(childDetails).includes("dt-open-ws"), "Details can open a local child's folder");
      host.focused = previousFocus;
      core.mutateState((d) => {
        if (d.sessions.tb1 && previousTb1Children) d.sessions.tb1.children = previousTb1Children;
        delete d.gitCache["local::/tmp/details-child"];
      });
      for (const id of ["dt-hdr-state", "dt-hdr-workspace", "dt-mem", "dt-copy-ws"]) {
        clickElement(getTree(), id);
      }

      // Shared location bar: the thread this panel describes, above the sections.
      const headTree = getTree();
      assert.ok(collectIds(headTree).includes("dt-head"), "Details renders the shared 40px location bar");
      assert.ok(collectText(headTree).includes("Active Thread"), "Details location bar names the focused thread");

      // The status keeps the value color; its glyph is the lists' mark, filled and green until seen.
      const prevSession = core.getState().sessions.tb1;
      const completedLook = (unread) => {
        core.mutateState((d) => {
          d.sessions.tb1 = { ...prevSession, ownActivity: "completed", effectiveActivity: "completed", unread };
        });
        const nodes = [];
        const walk = (node) => {
          nodes.push(node);
          for (const kid of nodeChildren(node)) walk(kid);
        };
        walk(findById(getTree(), `dt-row-${core.t("details.badge")}`).node);
        const icon = nodes.map(nodeProps).find((p) => p.src);
        const value = nodes.find((n) => nodeChildren(n).includes(core.t("badge.completed")));
        return [icon.src.split("/").pop(), icon.text_color, nodeProps(value).text_color];
      };
      const { done, dim, fg } = core.C();
      assert.deepEqual(completedLook(true), ["circle-check-filled.svg", done, fg]);
      assert.deepEqual(completedLook(false), ["check.svg", dim, fg]);
      core.mutateState((d) => {
        d.sessions.tb1 = prevSession;
      });

      // Missing thread: an explicit empty state instead of blank sections.
      const savedSpaces = host.spaces;
      host.spaces = [];
      try {
        const emptyTree = getTree();
        assert.ok(collectIds(emptyTree).includes("dt-empty"), "Details shows its empty state without a thread");
        assert.ok(collectText(emptyTree).includes(core.t("details.empty")));
        assert.ok(!collectIds(emptyTree).includes("dt-hdr-state"), "empty state renders no section headers");
      } finally {
        host.spaces = savedSpaces;
      }

      // A branch PR this thread did not open says so; the workspace shows from home and keeps its path in the tooltip.
      const prevHome = host.home;
      const prevPrs = core.getState().sessions.tb1.trackedPrs;
      const branchPrText = (trackedPrs) => {
        core.mutateState((d) => {
          d.sessions.tb1 = { ...d.sessions.tb1, trackedPrs };
        });
        return collectText(getTree());
      };
      host.home = "/tmp";
      const elsewhere = `· ${core.t("details.notOpenedHere")}`;
      const placed = branchPrText([]);
      assert.ok(placed.includes(elsewhere) && placed.includes("~/alpha"), placed.join("|"));
      assert.equal(collectTooltips(getTree()).get(`dt-row-${core.t("details.workspace")}`), "/tmp/alpha");
      assert.ok(!branchPrText(null).includes(elsewhere), "an older daemon does not say who opened it");
      branchPrText(prevPrs);
      host.home = prevHome;

      // The PR number is a link, and the row's icon goes to the same page.
      host.openedUrls.length = 0;
      clickElement(getTree(), "dt-pr-link-0");
      clickElement(getTree(), "dt-open-pr-0");
      assert.deepEqual(host.openedUrls, Array(2).fill("https://github.com/org/repo/pull/42"));

      // Routes: the branch row opens Changes; the workspace row opens Files at the workspace folder.
      host.runs.length = 0;
      clickElement(getTree(), "dt-view-changes");
      assert.ok(
        host.runs.some((r) => r.cmd === "layout.select" && r.args?.child === "diff"),
        "Branch row View changes selects the Changes tab"
      );
      resetLayout({ panelTab: "details" });
      host.runs.length = 0;
      clickElement(getTree(), "dt-browse-files");
      const browseReq = host.shared.get("keep.fileLinkRequest");
      assert.equal(browseReq?.path, "/tmp/alpha", "Browse in Files targets the workspace folder");
      assert.equal(browseReq?.dir, true, "Browse in Files asks for a folder, never opens a file");
      assert.equal(browseReq?.machine, null, "Browse in Files keeps the workspace machine");
      assert.ok(
        host.runs.some((r) => r.cmd === "layout.select" && r.args?.child === "files"),
        "Browse in Files selects the Files tab"
      );
      host.shared.delete("keep.fileLinkRequest");

      resetLayout({ panelTab: "diff", panelHidden: true });
      assert.deepEqual(collectIds(view.render(cx)), [], "keep-details hidden fast-path");
      resetLayout({ panelHidden: false });
    }
  });
  test("Put to sleep and Stop keep an agent that waits for a plan review, like a question", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, clickElement } = drv;
    drv.seedWorkspace();
    resetLayout({ panelTab: "details" });
    host.wsMockActive = true;
    host.rpcHandler = async () => ({});
    host.shared.set("keep.daemonStatus", { status: "connected" });
    host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    const seededTerminals = host.terminals;
    const seededPanes = host.panes;
    const { view, cx } = mountView("keep-details");

    const sleepRequests = (state, kind) => {
      host.terminals = seededTerminals.map((tm) =>
        tm.address === "term1" ? { ...tm, status: state, report: { app: "claude", state, kind } } : tm
      );
      host.panes = seededPanes.map((p) => (p.tab === "tb1" ? { ...p, status: state } : p));
      host.shared.set("keep.rpcActions", []);
      clickElement(view.render(cx), "dt-mem");
      if (findById(view.render(cx), "dt-mem")) clickElement(view.render(cx), "dt-mem");
      return host.shared.get("keep.rpcActions").filter((a) => a.kind === "unload").length;
    };
    assert.equal(sleepRequests("blocked", "plan"), 0, "a plan-waiting pane is not put to sleep");
    assert.equal(sleepRequests("blocked", "question"), 0, "a question-waiting pane is not put to sleep");
    assert.equal(sleepRequests("idle", ""), 1, "an idle pane is put to sleep");

    for (const status of ["plan_ready", "awaiting_input"]) {
      host.overlays.length = 0;
      core.stopSubAgent("tb1", { address: "t-child", name: "helper", status });
      assert.equal(host.overlays.at(-1)?.spec?.mod, "keep-confirm", `${status}: stopping the sub-agent asks first`);
    }
  });

  test("3-(6b): AgentInfo.since minute ticks & legacy fallback", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, clock, resetLayout, patchSessionView, mountView, core, findById, collectTooltips, collectText } = drv;
    drv.seedWorkspace();
    // --- (6b) AgentInfo.since (herdr-app 0.1.19+): sidebar wait age, details status age, header pill tooltip ---
    {
      const prev = {
        panes: host.panes,
        terminals: host.terminals,
        agents: host.agents,
        sessions: JSON.parse(JSON.stringify(core.getState().sessions)),
      };
      const blockedSince = Date.now() - 5 * 60_000 - 5_000;
      // term1 blocks; with othersIdle the working fixture thread (term2) goes idle so only the wait age ticks.
      const block = (since, { othersIdle = false } = {}) => {
        const st = (addr, s) => (addr === "term1" ? "blocked" : othersIdle && addr === "term2" ? "idle" : s);
        host.panes = prev.panes.map((p) => (p.terminal ? { ...p, status: st(p.terminal, p.status) } : p));
        host.terminals = prev.terminals.map((tm) => ({ ...tm, status: st(tm.address, tm.status) }));
        host.agents = prev.agents.map((a) => ({
          ...a,
          status: st(a.address, a.status),
          ...(a.address === "term1" ? { since } : {}),
        }));
        core.mutateState((d) => {
          if (d.sessions.tb1) {
            d.sessions.tb1 = patchSessionView(prev.sessions.tb1, {
              ownActivity: "pending_approval",
              isWorkingEffective: false,
              sinceMs: since ?? null,
            });
          }
          if (d.sessions.tb2) {
            d.sessions.tb2 = patchSessionView(prev.sessions.tb2, {
              ownActivity: othersIdle ? "idle" : "working",
              isWorkingEffective: !othersIdle,
              workingSince: othersIdle ? null : (prev.sessions.tb2?.workingSince ?? Date.now() - 2000),
            });
          }
        });
      };
      try {
        resetLayout({ panelTab: "details", panelHidden: false });
        const sb = mountView("keep-sidebar");
        const dt = mountView("keep-details");
        const hd = mountView("keep-header");
        const statusRow = `dt-row-${core.t("details.badge")}`;
        // The status row's text and tooltip.
        const status = () => {
          const tree = dt.view.render(dt.cx);
          return [collectText(findById(tree, statusRow).node).at(-1), collectTooltips(tree).get(statusRow)];
        };

        // Only waiting rows: one tick at the next whole minute of the wait age.
        block(blockedSince, { othersIdle: true });
        const rowText = collectText(findById(sb.view.render(sb.cx), "th-item-tb1").node);
        assert.ok(
          rowText.includes(`${core.t("badge.pendingApproval")} · 5m`),
          `blocked row shows what it needs and how long it has waited: ${rowText}`
        );
        assert.equal(sb.view.workTickScheduled, true, "a dated needs-you badge keeps the row timer running");
        assert.ok(sb.view._workTickAt - Date.now() > 30_000, "a wait age alone ticks at the minute, not every second");
        // A row that starts working must not wait behind a later tick: the next one lands by its next whole minute.
        block(blockedSince);
        sb.view.render(sb.cx);
        const workingSince = core.getState().sessions.tb2.workingSince;
        const nextMinute = (since) => since + (Math.floor((Date.now() - since) / 60_000) + 1) * 60_000 + 25;
        assert.ok(
          sb.view._workTickAt <= Math.min(nextMinute(workingSince), nextMinute(blockedSince)) + 50,
          "a working row ticks by its next whole minute"
        );

        const [waiting, exact] = status();
        assert.equal(
          waiting,
          `${core.t("badge.pendingApproval")} · 5m`,
          "a waiting state shows how long it has waited"
        );
        assert.match(exact, /^Since \d/, "the exact start is in the tooltip");
        assert.notEqual(dt.view._cancelSinceTick, null, "a visible status age ticks");
        assert.equal((dt.view._sinceTickAt - 25 - blockedSince) % 60_000, 0, "the tick lands on the age's next minute");
        const pendingTick = dt.view._cancelSinceTick;
        dt.view.render(dt.cx);
        assert.equal(dt.view._cancelSinceTick, pendingTick, "a re-render for the same minute keeps the pending tick");
        // A peer clock ahead of ours: the deadline is anchored on since, so renders keep one timer.
        const aheadSince = Date.now() + 30_000;
        block(aheadSince);
        dt.view.render(dt.cx);
        const aheadTick = dt.view._cancelSinceTick;
        assert.equal(dt.view._sinceTickAt, aheadSince + 60_025, "a future since ticks one minute after it");
        dt.view.render(dt.cx);
        assert.equal(dt.view._cancelSinceTick, aheadTick, "a future since keeps the pending tick across renders");
        // The same time on a finished turn is a past moment.
        block(blockedSince);
        core.mutateState((d) => {
          const { primaryAttention: _wait, ...session } = d.sessions.tb1;
          d.sessions.tb1 = { ...session, ownActivity: "completed", effectiveActivity: "completed" };
        });
        host.agents = host.agents.map((a) => (a.address === "term1" ? { ...a, status: "done" } : a));
        assert.equal(status()[0], `${core.t("badge.completed")} · 5m ago`);
        block(blockedSince);
        const tip = collectTooltips(hd.view.render(hd.cx)).get("hdr-status-pill");
        assert.ok(
          typeof tip === "string" && tip.startsWith("Since "),
          `header status pill tooltip dates the state: ${tip}`
        );

        // herdr-app 0.1.17/0.1.18 send no since: the badge, details and header fall back to undated.
        block(undefined);
        const legacyText = collectText(findById(sb.view.render(sb.cx), "th-item-tb1").node);
        assert.ok(
          legacyText.includes(core.t("badge.pendingApproval")),
          `legacy host shows the badge without a wait age: ${legacyText}`
        );
        assert.deepEqual(status(), [core.t("badge.pendingApproval"), undefined], "legacy host shows an undated status");
        assert.equal(dt.view._cancelSinceTick, null, "no age, no details tick");
        assert.equal(
          collectTooltips(hd.view.render(hd.cx)).get("hdr-status-pill"),
          undefined,
          "legacy host leaves the status pill without a tooltip"
        );
      } finally {
        host.panes = prev.panes;
        host.terminals = prev.terminals;
        host.agents = prev.agents;
        core.mutateState((d) => {
          d.sessions = prev.sessions;
        });
        resetLayout({ panelTab: "diff", panelHidden: false });
      }
    }
  });
});
