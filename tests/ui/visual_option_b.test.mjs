import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, invokeHandler, nodeChildren, nodeHandler, nodeId, nodeProps } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Option B Carbon-style corners, shadows & By-Project normal flow", () => {
  test("3-(13): normal-flow By-Project sidebar & universal unclipped elevation shadows", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { mountView, core, walkTree, collectIds } = drv;
    drv.seedWorkspace();
    // --- (13) Regression Guards: Normal-Flow By-Project Sidebar & Universal Unclipped Elevation Shadows ---
    {
      const prevBoring = core.getSettings().boringSidebarEnabled;
      core.updateSettings({ boringSidebarEnabled: true });
      const { view: sbBpView, cx: sbBpCx } = mountView("keep-sidebar");
      const bpTree = sbBpView.render(sbBpCx);
      const bpIds = collectIds(bpTree);
      assert.ok(
        bpIds.some((id) => id.startsWith("pg-grp-")),
        "By-Project sidebar wraps each project group in normal-flow pg-grp-*"
      );
      assert.ok(
        bpIds.some((id) => id.startsWith("pg-hdr-")),
        "By-Project sidebar renders project group headers"
      );
      assert.ok(
        !bpIds.some((id) => id.startsWith("sb-hdr-proj-")),
        "By-Project sidebar eliminates absolute sb-hdr-proj-* collision wrappers"
      );
      assert.ok(
        !bpIds.some((id) => id.startsWith("sb-pos-")),
        "By-Project sidebar renders rows in sequential flow without sb-pos-* absolute nodes"
      );
      core.updateSettings({ boringSidebarEnabled: Boolean(prevBoring) });

      const assertUnclippedShadows = (tree, label, expectedElevation = "dialog") => {
        let shadow2xlCount = 0;
        let shadowCount = 0;
        walkTree(tree, (n) => {
          const p = nodeProps(n) || {};
          const hasShadow =
            "shadow_2xl" in p || "shadow_xl" in p || "shadow_lg" in p || "shadow_md" in p || "shadow_sm" in p;
          if ("shadow_2xl" in p) shadow2xlCount++;
          if (hasShadow) shadowCount++;
          assert.ok(
            !(hasShadow && "overflow_hidden" in p),
            `${label}: shadow_* must never share a div with overflow_hidden`
          );
        });
        if (expectedElevation === "popup") {
          assert.equal(shadowCount, 0, `${label}: the host cuts a popup's shadow at its surface, so it has none`);
          let rootId = null;
          walkTree(tree, (n) => {
            if (!rootId && typeof nodeId(n) === "string") {
              rootId = nodeId(n);
            }
          });
          assert.equal(rootId, `${label}-popup`, `${label}: expected native popup root id`);
        } else {
          assert.ok(shadow2xlCount >= 1, `${label}: expected multi-layer shadow_2xl wrapper`);
        }
      };

      for (const [mod, p, elev] of [
        ["keep-new-thread", { agent: "claude" }, "dialog"],
        ["keep-new-project", {}, "dialog"],
        ["keep-settings", { tab: "agents" }, "dialog"],
        ["keep-prs", {}, "dialog"],
        ["keep-confirm", { title: "Delete", message: "Sure?" }, "dialog"],
        ["keep-snooze", { tabId: "tb1" }, "popup"],
        ["keep-project-filter", { projects: core.getAllProjects() }, "popup"],
        ["keep-context-menu", { tabId: "tb1", spaceId: "sp1" }, "popup"],
      ]) {
        const { view: v, cx: c2 } = mountView(mod, p);
        assertUnclippedShadows(v.render(c2), mod, elev);
      }
    }
  });
  test("A scroll area marks its bottom edge only while content remains below", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { core, gpuiBaseMock } = drv;
    const handle = gpuiBaseMock.ScrollHandle.new();
    handle._mockViewportSize = { width: 100, height: 100 };
    handle._mockContentSize = { width: 100, height: 300 };
    const draw = () =>
      core.zedScrollRegion(gpuiBaseMock.v_flex(), "cue", handle, {
        trackScroll: true,
        bar: "fill",
        padY: 10,
        children: [gpuiBaseMock.v_flex()],
      });
    const marked = (tree) => nodeChildren(tree).some((n) => nodeProps(n)?.border_color === core.C().borderStrong);
    const overflowing = draw();
    assert.ok(marked(overflowing), "200px remain below");
    let notified = 0;
    const cx = { notify: () => notified++ };
    invokeHandler(overflowing, "size_change", { width: 100, height: 100 }, cx);
    assert.equal(notified, 0, "no redraw while the cue stays right");
    handle._mockOffset = { x: 0, y: 200 };
    const atEnd = draw();
    assert.ok(!marked(atEnd), "the end was reached");
    assert.equal(nodeChildren(atEnd).length, 2, "the thumb stays while the content overflows");
    const area = drv.findById(atEnd, "cue").node;
    assert.equal(nodeProps(area).pt, undefined, "its own padding would let a list that fits scroll");
    handle._mockOffset = { x: 0, y: 0 };
    handle._mockContentSize = { width: 100, height: 100 };
    invokeHandler(atEnd, "size_change", { width: 100, height: 100 }, cx);
    assert.equal(notified, 1, "a region that starts to fit is drawn again");
    assert.equal(nodeChildren(draw()).length, 1, "a list that fits has no thumb");
    handle.release();
  });

  test("A tab's status glyph is the sidebar's mark for that state", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { core } = drv;
    const c = core.C();
    const look = (status, unread) => {
      const inner = nodeChildren(core.activityGlyph(c, status, { unread }))[0];
      return [nodeProps(inner).src?.split("/").pop(), nodeProps(inner).text_color];
    };
    assert.deepEqual(look("working", false), ["spinner.svg", c.working]);
    assert.deepEqual(look("completed", true), ["circle-check-filled.svg", c.done], "unseen");
    assert.deepEqual(look("completed", false), ["check.svg", c.dim], "seen");
    for (const kind of Object.keys(core.ATTENTION_PILL)) {
      const { icon, tone } = core.ATTENTION_PILL[kind];
      assert.deepEqual(look(kind, false), [`${icon}.svg`, c[tone]], kind);
    }
  });

  test("Sub-agent names share the room that is left", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { fairTextWidth } = drv.core;
    assert.equal(fairTextWidth([100, 200, 300], 700, 132, 240), 240, "names that fit stay whole, up to the limit");
    assert.equal(fairTextWidth([100, 230, 230], 460, 132, 240), 180, "a short name leaves its room to the long ones");
    assert.equal(fairTextWidth([230, 230, 230], 300, 132, 240), 132, "a full strip scrolls instead of shrinking on");
  });

  test("21: Option B 0px structure, 2px zedPill, input focus border & keep-pane", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      makeCx,
      seedWorkspace,
      patchSessionView,
      mountView,
      gpuiKitMock,
      gpuiBaseMock,
      core,
      walkTree,
      findById,
      collectText,
      clickElement,
    } = drv;
    drv.seedWorkspace();
    // --- (21) Option B Carbon-Style UI consistency & keep-pane mod ---
    {
      const savedSpaces = host.spaces;
      const savedPanes = host.panes;
      const savedFocused = { ...host.focused };
      try {
        const c = core.C();

        // 1. zedPill uses 2px micro-rounding (sm & xs), optional maxW truncation, stop_propagation; zedSwitch preserves full pill
        const pillEl = core.zedPill(c, { id: "optb-pill", label: "PR #1", tone: "done" });
        assert.equal(nodeProps(pillEl).rounded, 2, "Option B: zedPill uses rounded(2)");
        let pillClicked = false;
        const xsPill = core.zedPill(c, {
          id: "optb-pill-xs",
          label: "feature/very-long-branch",
          tone: "accent",
          size: "xs",
          maxW: 96,
          fontWeight: "semibold",
          onClick: () => {
            pillClicked = true;
          },
        });
        assert.equal(nodeProps(xsPill).rounded, 2, "Option B: zedPill size=xs uses rounded(2)");
        assert.equal(nodeProps(xsPill).h, 18, "Option B: zedPill size=xs uses h(18)");
        assert.equal(
          nodeProps(nodeChildren(xsPill)[0])?.max_w,
          96,
          "Option B: zedPill forwards maxW to child max_w(96)"
        );
        assert.ok(
          "overflow_hidden" in (nodeProps(nodeChildren(xsPill)[0]) || {}),
          "Option B: zedPill maxW child truncates overflow"
        );
        const xsClickCx = makeCx();
        nodeHandler(xsPill, "click")({}, xsClickCx);
        assert.equal(pillClicked, true, "zedPill onClick fires");
        assert.equal(xsClickCx._stopped, true, "zedPill onClick calls cx.stop_propagation()");
        const raisedDonePill = core.zedPill(c, { label: "main", tone: "done", surface: "raised", size: "xs" });
        assert.equal(nodeProps(raisedDonePill).bg, c.raised, "Option B: zedPill surface=raised uses c.raised fill");
        const swEl = core.zedSwitch(c, "optb-sw", true, () => {}, { label: "Option B switch" });
        assert.ok("rounded_full" in nodeProps(swEl), "Option B: zedSwitch preserves rounded_full");

        // 1b. zedInputBar, zedInputField & newTextInput Option B invariants
        const barCx = makeCx();
        const barInput = core.newTextInput(
          { placeholder: "p" },
          {
            onFocus: () => {},
          }
        );
        assert.equal(core.isInputFocused(barInput), false);
        const barUnfocused = core.zedInputBar(c, {
          id: "optb-bar",
          input: barInput,
          cx: barCx,
          leading: gpuiKitMock.div().id("optb-lead"),
          trailing: [null, false, gpuiKitMock.div().id("optb-trail")],
        });
        assert.equal(nodeProps(barUnfocused).rounded, 0, "zedInputBar uses 0px square corners");
        assert.equal(nodeProps(barUnfocused).bg, c.inputBg, "zedInputBar is a tonal field");
        const focusLine = (bar) => nodeChildren(bar).find((n) => nodeProps(n)?.border_b === 2);
        assert.equal(focusLine(barUnfocused), undefined, "unfocused zedInputBar has no focus line");
        assert.ok(
          nodeChildren(barUnfocused).some(
            (n) => nodeProps(n).border_b === 1 && nodeProps(n).border_color === c.fieldLine
          ),
          "a field at rest keeps a 1px bottom line, which a button never has"
        );
        assert.ok(findById(barUnfocused, "optb-lead"), "zedInputBar renders leading slot");
        assert.ok(findById(barUnfocused, "optb-trail"), "zedInputBar renders truthy trailing items");

        // The search icon stays while typing, so the text never jumps sideways.
        const searchBar = () =>
          core.zedInputBar(c, { id: "optb-search", input: barInput, cx: barCx, placeholderIcon: "search" });
        const [emptyIcon, ...emptyRest] = nodeChildren(searchBar());
        assert.equal(emptyRest.length, 2, "an empty search bar holds the icon, the input and the bottom line");
        let focusCalls = 0;
        let stopped = 0;
        const realFocus = barInput.focus;
        barInput.focus = () => focusCalls++;
        invokeHandler(emptyIcon, "mousedown_left", {}, { ...barCx, stop_propagation: () => stopped++ });
        barInput.focus = realFocus;
        assert.equal(focusCalls, 1, "pressing the search icon focuses the input");
        assert.equal(stopped, 1, "the press does not reach an ancestor that would take the focus");
        barInput.set_value("x");
        assert.equal(nodeChildren(searchBar()).length, 3, "a search bar with text keeps its icon");
        barInput.set_value("");

        let notifyCount = 0;
        const focusCx = { ...makeCx(), notify: () => notifyCount++ };
        barInput.emit("focus", {}, focusCx);
        assert.equal(core.isInputFocused(barInput), true, "newTextInput flips focused true on focus");
        assert.equal(notifyCount, 1, "newTextInput notifies by default on focus");
        const barFocused = core.zedInputBar(c, {
          id: "optb-bar",
          input: barInput,
          cx: focusCx,
          focused: core.isInputFocused(barInput),
        });
        assert.equal(
          nodeProps(focusLine(barFocused)).border_color,
          c.focusBorder,
          "focused zedInputBar draws the focus line"
        );
        barInput.emit("blur", {}, focusCx);
        assert.equal(core.isInputFocused(barInput), false, "newTextInput flips focused false on blur");
        assert.equal(notifyCount, 2, "newTextInput notifies by default on blur");
        const barInvalid = core.zedInputBar(c, {
          id: "optb-bar-err",
          input: barInput,
          cx: barCx,
          invalid: true,
        });
        assert.equal(nodeProps(barInvalid).bg, c.errorSurface, "invalid zedInputBar uses errorSurface bg");
        assert.equal(
          nodeProps(focusLine(barInvalid)).border_color,
          c.error,
          "invalid zedInputBar draws the line in c.error"
        );
        barInput.release();

        const silentInput = core.newTextInput({ placeholder: "p" }, { notify: false });
        let silentNotified = 0;
        const silentCx = { ...makeCx(), notify: () => silentNotified++ };
        silentInput.emit("focus", {}, silentCx);
        assert.equal(silentNotified, 0, "newTextInput({ notify: false }) suppresses cx.notify()");
        const fieldDefault = core.zedInputField(c, silentInput, silentCx, {
          focused: core.isInputFocused(silentInput),
        });
        assert.equal(nodeProps(fieldDefault).rounded, 0, "zedInputField uses rounded(0)");
        assert.equal(nodeProps(fieldDefault).bg, c.inputBg, "zedInputField is a tonal field");
        assert.equal(
          nodeProps(focusLine(fieldDefault)).border_color,
          c.focusBorder,
          "focused zedInputField draws the focus line"
        );
        const fieldQuietFocused = core.zedInputField(c, silentInput, silentCx, { quiet: true, focused: true });
        assert.ok(focusLine(fieldQuietFocused), "focused quiet zedInputField keeps the 2px bottom line");
        // Z: dialog bars sit on the overlay rung of the size ladder with no fill; the foot is separated
        // by a 1px top border and holds standard buttons inside the dialog's inset.
        const head = core.zedDlgHead(c, { title: "Z", onClose: () => {} });
        assert.equal(nodeProps(head).h, core.UI.dlgHeadH, "zedDlgHead uses the overlay bar height");
        assert.equal("bg" in nodeProps(head), false, "zedDlgHead has no fill");
        const footBtn = core.zedBtn(c, { id: "z-foot-ok", label: "OK" });
        const foot = core.zedDlgFoot(c, { rightEl: footBtn });
        assert.equal(nodeProps(foot).h, core.UI.dlgActionH, "zedDlgFoot uses the action bar height");
        assert.equal("bg" in nodeProps(foot), false, "zedDlgFoot has no fill");
        assert.equal(nodeProps(foot).border_t, 1, "zedDlgFoot draws a 1px top border");
        assert.equal(nodeProps(foot).px, core.UI.inset, "foot buttons keep the dialog inset");
        assert.equal(
          nodeProps(core.zedBtn(c, { id: "z-xs", label: "x", size: "xs" })).h,
          core.UI.btnSmH,
          "xs button uses the small rung"
        );
        const zSwitch = core.zedSwitch(c, "z-switch", true, () => {}, { label: "Z" });
        assert.equal(nodeProps(zSwitch).w, core.UI.switchW, "switch track width comes from the ladder");
        assert.equal(nodeProps(zSwitch).h, core.UI.switchH, "switch track height comes from the ladder");
        assert.ok(core.UI.dlgHeadH > core.UI.ctlH, "overlay bars stay taller than the controls inside them");
        const fieldQuiet = core.zedInputField(c, silentInput, silentCx, { quiet: true, focused: false });
        assert.equal(nodeProps(fieldQuiet).bg, "#00000000", "quiet unfocused zedInputField uses transparent bg");
        assert.equal(nodeChildren(fieldQuiet).length, 1, "an unfocused quiet zedInputField has no line");
        silentInput.release();

        // 2. zedPopupFrame uses 0px corners, border_1, and top rim highlight (in all popup mods)
        for (const [modName, frameId, viewProps] of [
          ["keep-project-filter", "keep-project-filter-popup", {}],
          ["keep-snooze", "keep-snooze-popup", { tabId: "t1" }],
          ["keep-handoff", "keep-handoff-popup", { tabId: "t1" }],
          ["keep-context-menu", "keep-context-menu-popup", { tabId: "t1" }],
        ]) {
          const { view, cx } = mountView(modName, viewProps);
          const tree = view.render(cx);
          const frame = findById(tree, frameId)?.node;
          assert.ok(frame, `Option B: ${modName} renders ${frameId}`);
          assert.equal(nodeProps(frame).rounded, 0, `Option B: ${modName} renders ${frameId} with 0px corners`);
          assert.ok("border_1" in nodeProps(frame), `Option B: ${frameId} draws crisp 1px outer float border`);
          view.close?.();
        }

        // 3. keep-new-project checkbox uses 0px corners; scratch pill in keep-new-thread uses rounded(2)
        const { view: npOptBView, cx: npOptBCx } = mountView("keep-new-project", {});
        const npOptBTree = npOptBView.render(npOptBCx);
        const chkRow = findById(npOptBTree, "np-open-tab")?.node;
        const chkBox = nodeChildren(chkRow)?.[0];
        assert.equal(nodeProps(chkBox)?.rounded, 0, "Option B: np-open-tab checkbox uses rounded(0)");
        npOptBView.close?.();

        const { view: ntOptBView, cx: ntOptBCx } = mountView("keep-new-thread", {});
        const ntOptBTree = ntOptBView.render(ntOptBCx);
        let scratchPillRounded = null;
        walkTree(ntOptBTree, (n) => {
          const txt = collectText(n).join("");
          if (txt === core.t("newThread.scratchPill") && nodeProps(n)?.rounded === 2) {
            scratchPillRounded = nodeProps(n).rounded;
          }
        });
        assert.equal(scratchPillRounded, 2, "Option B: keep-new-thread scratch tag uses zedPill rounded(2)");
        ntOptBView.close?.();

        // 4. keep-header state track & winControls use 0px; startRename focuses hdr-rename-wrap with border_b(2)
        const savedWin = host.window;
        host.window = { ...host.window, platform: "linux", buttons: true, maximized: false };
        const { view: hdrOptBView, cx: hdrOptBCx } = mountView("keep-header", {});
        const hdrOptBTree = hdrOptBView.render(hdrOptBCx);
        const stateTrack = findById(hdrOptBTree, "hdr-state-track")?.node;
        assert.equal(nodeProps(stateTrack)?.rounded, 0, "Option B: hdr-state-track uses rounded(0)");
        assert.equal("border_1" in (nodeProps(stateTrack) || {}), false, "Option B: hdr-state-track omits border_1");
        assert.equal(
          nodeProps(findById(hdrOptBTree, "hdr-win-min")?.node)?.rounded,
          0,
          "Option B: hdr-win-min rounded(0)"
        );
        assert.equal(
          nodeProps(findById(hdrOptBTree, "hdr-win-max")?.node)?.rounded,
          0,
          "Option B: hdr-win-max rounded(0)"
        );
        hdrOptBView.startRename(savedFocused.tab || "tb1", hdrOptBCx);
        const renameLine = () => {
          const wrap = findById(hdrOptBView.render(hdrOptBCx), "hdr-rename-wrap")?.node;
          return nodeChildren(wrap).find((n) => nodeProps(n)?.border_b === 2);
        };
        assert.equal(nodeProps(renameLine())?.border_color, c.focusBorder, "the title field opens with the focus line");
        hdrOptBView._renameInput.emit("blur", {}, hdrOptBCx);
        assert.equal(renameLine(), undefined, "blurring the title field removes its focus line");
        hdrOptBView._renameInput.emit("focus", {}, hdrOptBCx);
        assert.ok(renameLine(), "refocusing the title field brings the focus line back");
        hdrOptBView.close?.();
        host.window = savedWin;

        // 5. keep-toast omits redundant inner border_1, uses rounded(0) Copy button & rounded_full avatar dot
        const { view: ktOptBView, cx: ktOptBCx } = mountView("keep-toast", {
          overlay: "ov-toast-optb",
          title: "Login",
          body: "gpu-box needs login; run hc machine login gpu-box",
        });
        const ktOptBTree = ktOptBView.render(ktOptBCx);
        const ktRoot = findById(ktOptBTree, "keep-toast")?.node;
        assert.equal("border_1" in (nodeProps(ktRoot) || {}), false, "Option B: keep-toast removes inner border_1");
        const copyBtn = findById(ktOptBTree, "toast-login-copy")?.node;
        assert.equal(nodeProps(copyBtn)?.rounded, 0, "Option B: toast-login-copy uses zedBtn rounded(0)");
        ktOptBView.close?.();

        const { view: ktDotView, cx: ktDotCx } = mountView("keep-toast", {
          overlay: "ov-toast-dot",
          title: "Alpha",
          body: "alpha / 1",
          level: "done",
          action: { name: "agent.focus", args: { terminal: "term1" } },
        });
        const ktDotIcon = findById(ktDotView.render(ktDotCx), "toast-agent-icon")?.node;
        const ktStatusDot = nodeChildren(ktDotIcon)?.[1];
        assert.ok(
          "rounded_full" in (nodeProps(ktStatusDot) || {}),
          "Option B: keep-toast session avatar status dot uses rounded_full"
        );
        ktDotView.close?.();

        // 5b. keep-sidebar Needs Attention settles preserve 0px square action button while woke pill uses rounded(2)
        seedWorkspace();
        host.panes = host.panes.map((p) => (p.tab === "tb1" || p.tab === "tb2" ? { ...p, status: "idle" } : p));
        host.terminals = host.terminals.map((tm) =>
          tm.address === "term1" || tm.address === "term2" ? { ...tm, status: "idle" } : tm
        );
        host.agents = host.agents.map((ag) =>
          ag.address === "term1" || ag.address === "term2" ? { ...ag, status: "idle" } : ag
        );
        core.updateSettings({ uxGroupAttention: true, uxGroupBy: "project" });
        core.mutateState((d) => {
          d.ui.projectFilter = null;
          d.ui.collapsedSections = {};
          d.sessions.tb1 = patchSessionView(d.sessions.tb1 || { id: "tb1", spaceId: "sp1" }, {
            ownActivity: "idle",
            shelf: "active",
            snoozedUntil: null,
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
          });
          d.sessions.tb2 = patchSessionView(d.sessions.tb2 || { id: "tb2", spaceId: "sp1" }, {
            ownActivity: "completed",
            unread: true,
            shelf: "active",
            snoozedUntil: null,
            wake: null,
          });
        });
        const { view: sbOptBView, cx: sbOptBCx } = mountView("keep-sidebar");
        sbOptBView._modelCache = null;
        const sbOptBTree = sbOptBView.render(sbOptBCx);
        const wokePill = findById(sbOptBTree, "ra-woke-tb1")?.node;
        assert.equal(nodeProps(wokePill)?.rounded, 2, "Option B: woke badge uses zedPill rounded(2)");
        const attnSettleBtn = findById(sbOptBTree, "ra-attn-stl-tb2")?.node;
        assert.ok(attnSettleBtn, "Needs Attention renders ra-attn-stl-tb2");
        assert.equal(nodeProps(attnSettleBtn)?.rounded, 2, "Option B: Needs Attention Settle action is a zedPill");
        sbOptBView.close?.();

        // 5c. Working / urgent threads with preserved TimerExpired wake mask woke pill & blocked highlight (1A)
        const savedFocused5c = host.focused;
        host.focused = { ...savedFocused5c, tab: "tb-other" };
        host.panes = host.panes.map((p) => {
          if (p.tab === "tb1") return { ...p, status: "working" };
          if (p.tab === "tb2") return { ...p, status: "blocked" };
          return p;
        });
        host.terminals = host.terminals.map((tm) => {
          if (tm.address === "term1") return { ...tm, status: "working" };
          if (tm.address === "term2") return { ...tm, status: "blocked", status_kind: "permission" };
          return tm;
        });
        host.agents = host.agents.map((ag) => {
          if (ag.address === "term1") return { ...ag, status: "working" };
          if (ag.address === "term2") return { ...ag, status: "blocked" };
          return ag;
        });
        core.mutateState((d) => {
          d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
            ownActivity: "working",
            isWorkingEffective: true,
            workingSince: Date.now() - 5000,
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
            primaryAttention: null,
          });
          d.sessions.tb2 = patchSessionView(d.sessions.tb2, {
            ownActivity: "pending_approval",
            isWorkingEffective: false,
            unread: false,
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
          });
        });
        const { view: sbPriorityView, cx: sbPriorityCx } = mountView("keep-sidebar");
        sbPriorityView._modelCache = null;
        const sbPriorityTree = sbPriorityView.render(sbPriorityCx);
        assert.equal(
          findById(sbPriorityTree, "ra-woke-tb1")?.node ?? null,
          null,
          "working thread with wake does not show woke pill"
        );
        assert.equal(
          findById(sbPriorityTree, "ra-woke-tb2")?.node ?? null,
          null,
          "pending_approval thread with wake shows Approve instead of woke pill"
        );
        const tb1Row = findById(sbPriorityTree, "th-item-tb1")?.node;
        assert.equal(
          nodeProps(tb1Row)?.bg,
          "#00000000",
          "working thread with wake does not paint blockedSurface highlight"
        );
        assert.ok(
          collectText(findById(sbPriorityTree, "th-item-tb2")?.node).some((v) => v.startsWith("Needs approval")),
          "pending_approval thread with wake renders the approval badge"
        );
        sbPriorityView.close?.();

        // Also verify failed thread with preserved TimerExpired wake renders Fail instead of woke pill
        host.panes = host.panes.map((p) => (p.tab === "tb2" ? { ...p, status: "error" } : p));
        host.terminals = host.terminals.map((tm) =>
          tm.address === "term2" ? { ...tm, status: "error", status_kind: null } : tm
        );
        host.agents = host.agents.map((ag) => (ag.address === "term2" ? { ...ag, status: "error" } : ag));
        core.mutateState((d) => {
          d.sessions.tb2 = patchSessionView(d.sessions.tb2, {
            ownActivity: "failed",
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
          });
        });
        const { view: sbFailView, cx: sbFailCx } = mountView("keep-sidebar");
        sbFailView._modelCache = null;
        const sbFailTree = sbFailView.render(sbFailCx);
        assert.equal(
          findById(sbFailTree, "ra-woke-tb2")?.node ?? null,
          null,
          "failed thread with wake shows Fail instead of woke pill"
        );
        assert.ok(
          collectText(findById(sbFailTree, "th-item-tb2")?.node).some((v) => v.startsWith("Failed")),
          "failed thread with wake renders Failed badge"
        );
        sbFailView.close?.();
        host.focused = savedFocused5c;

        // 6. keep-context-menu cleanup policy segments omit border_1 and thread rename uses border_b(2)
        const { view: cmProjView, cx: cmProjCx } = mountView("keep-context-menu", {
          mode: "project",
          projectKey: "/tmp/proj-a",
          projectName: "proj-a",
          folder: "/tmp/proj-a",
        });
        const cmProjTree = cmProjView.render(cmProjCx);
        for (const optId of ["inherit", "off", "custom"]) {
          const segNode = findById(cmProjTree, `cm-proj-cl-${optId}`)?.node;
          assert.ok(segNode, `cm-proj-cl-${optId} renders`);
          assert.equal("border_1" in nodeProps(segNode), false, `Option B: cm-proj-cl-${optId} omits border_1`);
        }
        cmProjView.close?.();

        const { view: cmThView, cx: cmThCx } = mountView("keep-context-menu", { tabId: "t1" });
        cmThView.startThreadRename(cmThCx);
        const renameBar = findById(cmThView.render(cmThCx), "cm-thread-rename-bar")?.node;
        assert.ok(
          nodeChildren(renameBar).some((n) => nodeProps(n)?.border_b === 2 && "absolute" in nodeProps(n)),
          "Option B: cm-thread-rename-bar draws its 2px focus line as an overlay"
        );
        assert.equal(
          "border_1" in (nodeProps(renameBar) || {}),
          false,
          "Option B: cm-thread-rename-bar omits border_1"
        );
        cmThView.close?.();

        // 7. keep-pane renders 0px pane header buttons, 2px Needs you pill, & routes pane actions
        host.panes = [
          {
            pane: "pane-optb",
            terminal: "term1",
            tab: "t1",
            title: "shell",
            name: "Claude",
            cwd: "/tmp/proj-a",
            branch: "main",
            status: "blocked",
            app: "claude",
            program: { name: "Claude", icon: "mods/keep-sidebar/icons/harness-claude.svg", tint: true },
            focused: true,
            zoomed: false,
          },
        ];
        host.runs.length = 0;
        const { view: paneView, cx: paneCx } = mountView("keep-pane", { pane: "pane-optb", terminal: "term1" });
        const paneHeadInitial = paneView.render(paneCx);
        assert.ok(findById(paneHeadInitial, "pane-head-pane-optb"), "keep-pane renders pane header");
        const blockedBadge = findById(paneHeadInitial, "pane-blocked-pane-optb")?.node;
        assert.equal(nodeProps(blockedBadge)?.rounded, 2, "Option B: keep-pane blocked badge uses rounded(2)");
        nodeHandler(paneHeadInitial, "hover")?.(true, paneCx);
        const paneHeadHovered = paneView.render(paneCx);
        for (const btnId of ["ph-r-pane-optb", "ph-d-pane-optb", "ph-z-pane-optb", "ph-x-pane-optb"]) {
          const btn = findById(paneHeadHovered, btnId)?.node;
          assert.ok(btn, `keep-pane hovered shows ${btnId}`);
          assert.equal(nodeProps(btn).rounded, 0, `Option B: ${btnId} uses rounded(0)`);
        }
        clickElement(paneHeadHovered, "ph-r-pane-optb");
        clickElement(paneHeadHovered, "ph-z-pane-optb");
        clickElement(paneHeadHovered, "ph-x-pane-optb");
        assert.ok(host.runs.some((r) => r.cmd === "pane.split" && r.args?.pane === "pane-optb"));
        assert.ok(host.runs.some((r) => r.cmd === "pane.zoom" && r.args?.pane === "pane-optb"));
        assert.ok(host.runs.some((r) => r.cmd === "pane.close" && r.args?.pane === "pane-optb"));
        paneView.close?.();

        console.log(
          "PASS (21): Option B 0px structure, 2px zedPill, input primitives, toast/menu cleanup, and keep-pane"
        );
      } finally {
        host.spaces = savedSpaces;
        host.panes = savedPanes;
        host.focused = savedFocused;
      }
    }
  });
});
