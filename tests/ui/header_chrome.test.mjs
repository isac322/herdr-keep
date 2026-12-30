import assert from "node:assert/strict";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeId, nodeProps, walkTree } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Header, side/panel head, subtabs & cascade settle", () => {
  test("Review jumps to a waiting thread and excludes read-only completions and archives", () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { view, cx } = drv.mountView("keep-side-head");
    try {
      drv.core.mutateState((d) => {
        for (const [id, shelf, kind] of [
          ["tb2", "active", "completed"],
          ["tb3", "archived", "failed"],
          ["tb4", "active", "awaiting_input"],
        ]) {
          d.sessions[id] = drv.patchSessionView(d.sessions[id], {
            shelf,
            snoozedUntil: null,
            primaryAttention: { kind, source: "self", urgencyRank: 1, elevatesInActive: kind !== "completed" },
          });
        }
      });
      drv.core.setUi({ projectFilter: "local::/tmp/elsewhere" });
      drv.clickElement(view.render(cx), "side-next-waiting");
      assert.equal(drv.core.getState().ui.projectFilter, null, "A filter that hides the waiting thread is dropped");
      assert.ok(drv.host.runs.some((r) => r.cmd === "tab.select" && r.args.id === "tb4"));

      const header = drv.mountView("keep-header");
      const headerIds = () => drv.collectIds(header.view.render(header.cx));
      assert.ok(!headerIds().includes("hdr-next-waiting"), "The sidebar already shows the button");
      drv.resetLayout({ sideHidden: true });
      drv.host.runs.length = 0;
      drv.clickElement(header.view.render(header.cx), "hdr-next-waiting");
      assert.ok(drv.host.runs.some((r) => r.cmd === "tab.select" && r.args.id === "tb4"));
      drv.resetLayout({ sideHidden: false });
      header.view.close();
      drv.core.mutateState((d) => {
        d.sessions.tb4 = drv.patchSessionView(d.sessions.tb4, { primaryAttention: null });
      });
      assert.ok(!drv.collectIds(view.render(cx)).includes("side-next-waiting"));
    } finally {
      view.close();
    }
  });

  test("3-(1): keep-panel-head active bar suppression, tab switching & hidden fast path", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, collectIds, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    // --- (1) keep-panel-head: no #ph-active-bar green flash + tab switching + close + hidden fast path ---
    {
      const { view, cx } = mountView("keep-panel-head");
      const tree = view.render(cx);
      const ids = collectIds(tree);
      assert.ok(!ids.includes("ph-active-bar"), "keep-panel-head must NOT render #ph-active-bar");
      for (const tid of ["ph-tab-diff", "ph-tab-files", "ph-tab-details"]) clickElement(tree, tid);
      clickElement(tree, "ph-close");
      await flushAsync();
      assert.ok(host.runs.some((r) => r.cmd === "layout.hide" && r.args?.id === "panel"));

      resetLayout({ panelHidden: true });
      assert.deepEqual(collectIds(view.render(cx)), [], "keep-panel-head hidden fast-path returns empty div");
      resetLayout({ panelHidden: false });
    }
  });
  test("3-(2): keep-side-head shortcut tooltip, justify_start lock & toggle", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, walkTree, collectIds, findById, collectTooltips, clickElement } = drv;
    drv.seedWorkspace();
    // --- (2) keep-side-head: toggle sidebar (with shortcut tooltip), prev/next thread, hidden fast path ---
    {
      const { view, cx } = mountView("keep-side-head");
      const tree = view.render(cx);
      const tips = collectTooltips(tree);
      assert.ok(tips.get("side-toggle-btn")?.includes("⌘B"), "side-head uses buildShortcutMap() shortcut");
      let hasJustifyStart = false;
      walkTree(tree, (n) => {
        if ("justify_start" in (nodeProps(n) || {})) hasJustifyStart = true;
      });
      assert.ok(hasJustifyStart, "keep-side-head left-aligns toggle button for 0.0px lock");
      const navOrder = collectIds(tree).filter((id) =>
        ["side-toggle-btn", "side-nav-back", "side-nav-fwd"].includes(id)
      );
      assert.deepEqual(
        navOrder,
        ["side-toggle-btn", "side-nav-back", "side-nav-fwd"],
        "keep-side-head places toggle at left edge before back/fwd"
      );
      const animNode = findById(tree, "side-head-anim").node;
      assert.ok(
        !collectIds(animNode).includes("side-toggle-btn"),
        "side-toggle-btn stays outside side-head-anim slide container"
      );
      clickElement(tree, "side-toggle-btn");

      resetLayout({ sideHidden: true });
      assert.deepEqual(collectIds(view.render(cx)), [], "keep-side-head hidden fast-path returns empty div");
      resetLayout({ sideHidden: false });
    }
  });
  test("thread keys and arrows follow the sidebar order across projects", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, core, resetLayout, mountView, collectIds, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    resetLayout();
    const spaceOf = (id) => host.spaces.find((sp) => sp.tabs.some((tab) => tab.id === id)).id;
    const draw = () => {
      const { view, cx } = mountView("keep-sidebar");
      const ids = collectIds(view.render(cx));
      view.close?.();
      return ids;
    };
    draw();
    const order = core.navigableThreadIds();
    assert.ok(order.length >= 2, "the seeded sidebar draws several threads");

    const selected = () => host.runs.filter((r) => r.cmd === "tab.select").at(-1)?.args?.id;
    const press = async (cmd) => {
      const { view } = mountView("keep-header");
      host.runs.length = 0;
      host.commandQueue.push(cmd);
      await flushAsync();
      view.close?.();
      return selected();
    };
    const focus = (id) => {
      host.focused = { space: spaceOf(id), tab: id };
    };

    focus(order[0]);
    assert.equal(await press("next_thread"), order[1]);
    assert.equal(await press("prev_thread"), order.at(-1), "wraps from the first thread to the last");
    assert.equal(await press("select_thread_2"), order[1]);
    assert.equal(await press("select_thread_9"), order[8], "a number past the end selects nothing");

    const { view: head, cx: headCx } = mountView("keep-side-head");
    host.runs.length = 0;
    clickElement(head.render(headCx), "side-nav-fwd");
    assert.equal(selected(), order[1], "the arrow button follows the same order");
    head.close?.();

    // With the sidebar hidden the last order holds, minus closed threads.
    resetLayout({ sideHidden: true });
    draw();
    assert.equal(core.navigableThreadIds().slice(0, order.length).join(), order.join());
    assert.equal(await press("search_threads"), undefined);
    assert.ok(host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "sidebar"));
    assert.ok(host.runs.some((r) => r.cmd === "keep-sidebar.focus_search"));
    resetLayout();

    // An open dialog keeps the threads behind it; number keys pick its agent instead.
    const { view: header } = mountView("keep-header");
    const { view: dialog } = mountView("keep-new-thread", { folder: "/tmp/alpha", overlay: "ov-nt" });
    const pressBehind = async (cmd) => {
      host.runs.length = 0;
      core.runNavigationCommand(cmd);
      return host.runs.map((r) => r.cmd);
    };
    assert.deepEqual(await pressBehind("next_thread"), []);
    assert.deepEqual(await pressBehind("select_thread_2"), ["keep-new-thread.quick_agent_2"]);
    const { view: stacked } = mountView("keep-new-project", { overlay: "ov-np" });
    assert.deepEqual(await pressBehind("select_thread_2"), [], "a dialog on top keeps the one below it");
    stacked.close?.();
    dialog.close?.();
    assert.deepEqual(await pressBehind("select_thread_2"), ["tab.select"], "keys work again once it closes");
    header.close?.();
  });
  test("thread keys reach threads inside collapsed groups and shelves", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, core, resetLayout, mountView } = drv;
    drv.seedWorkspace();
    resetLayout();
    const draw = () => {
      const { view, cx } = mountView("keep-sidebar");
      view.render(cx);
      view.close?.();
    };
    const focus = (id) => {
      host.focused = { space: host.spaces.find((sp) => sp.tabs.some((tab) => tab.id === id)).id, tab: id };
    };
    const press = (cmd) => {
      host.runs.length = 0;
      core.runNavigationCommand(cmd);
      return host.runs.filter((r) => r.cmd === "tab.select").at(-1)?.args?.id;
    };
    const collapse = (value) =>
      core.mutateState((d) => {
        const keys = [
          "attn",
          "working",
          "snoozed",
          "settled",
          ...Object.values(d.projects).map((p) => `proj:${p.key}`),
        ];
        d.ui.collapsedSections = Object.fromEntries(keys.map((key) => [key, value]));
      });
    core.mutateState((d) => {
      d.sessions.tb2 = drv.patchSessionView(d.sessions.tb2, { shelf: "snoozed", snoozedUntil: Date.now() + 3600000 });
    });
    for (const boringSidebarEnabled of [false, true]) {
      core.updateSettings({ boringSidebarEnabled });
      collapse(false);
      draw();
      const open = core.navigableThreadIds();
      assert.ok(open.length >= 3 && open.includes("tb2"));
      assert.deepEqual(core.navigableThreadIds("shown"), open);
      collapse(true);
      draw();
      assert.deepEqual(core.navigableThreadIds(), open, "collapsing keeps every thread and its place");
      const shown = core.navigableThreadIds("shown");
      assert.ok(!shown.includes("tb2"));
      const at = open.indexOf("tb2");
      focus("tb2");
      assert.equal(press("next_thread"), open[(at + 1) % open.length], "steps to the neighbor of a collapsed thread");
      assert.equal(press("prev_thread"), open.at(at - 1));
      focus(open.at(at - 1));
      assert.equal(press("next_thread"), "tb2", "steps into a collapsed shelf");
      assert.equal(press(`select_thread_${shown.length + 1}`), undefined, "number keys count the rows on screen");
    }
  });

  test("top tab keys step through the main terminal and open files", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, core, resetLayout, mountView, flushAsync } = drv;
    drv.seedWorkspace();
    resetLayout();
    host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
    for (const name of ["a.ts", "b.ts"]) {
      core.openFileInStage("tb1", { path: `/tmp/alpha/${name}`, name, machine: null, preview: false });
    }
    core.setFileStageMode("tb1", "terminal_full");
    const files = core.getThreadFileStage("tb1").files.map((file) => file.path);
    const press = async (cmd) => {
      const { view } = mountView("keep-header");
      host.commandQueue.push(cmd);
      await flushAsync();
      view.close?.();
      const stage = core.getThreadFileStage("tb1");
      return stage.mode === "terminal_full" ? "terminal" : stage.activePath;
    };
    const children = core.resolveSubtabChildren("tb1").length;
    assert.equal(await press(`select_tab_${children + 2}`), files[0]);
    assert.equal(await press("next_tab"), files[1]);
    assert.equal(await press("next_tab"), "terminal", "wraps back to the main terminal");
    assert.equal(await press("prev_tab"), files.at(-1));
    assert.equal(await press("select_tab_1"), "terminal");

    // Leaving split view keeps the split list, but the header draws files in plain order again.
    core.splitFileTab("tb1", files[0], null, "row");
    core.setFileStageMode("tb1", "terminal_full");
    core.activateFileTab("tb1", files[1], null);
    assert.equal(await press("next_tab"), "terminal", "the last file in the header wraps to the terminal");
  });
  test("3-(3): keep-header tooltips, breadcrumb, popup toggle both orders & inline rename", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      resetLayout,
      mountView,
      core,
      collectIds,
      findById,
      collectTooltips,
      clickElement,
      assertPopupToggleBothOrders,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (3) keep-header: all buttons, window controls, breadcrumb (regular dialog), popup toggles BOTH orders ---
    {
      const { view, cx } = mountView("keep-header");
      const getTree = () => view.render(cx);
      const tree = getTree();
      const tips = collectTooltips(tree);
      assert.ok(tips.get("hdr-pin")?.includes("⌥⌘P"));
      assert.ok(tips.get("hdr-snooze")?.includes("⌥⌘Z"));
      assert.ok(tips.get("hdr-settle")?.includes("⇧⌘S"));
      assert.ok(tips.get("hdr-panel-toggle")?.includes("⇧⌘B"));

      // Popup toggles on header buttons: hdr-more, hdr-snooze
      assertPopupToggleBothOrders(getTree, "hdr-more", "keep-context-menu");
      assertPopupToggleBothOrders(getTree, "hdr-snooze", "keep-snooze");

      // Shortcut-opened popups have no trigger press: they hang centered under the header bar
      // instead of opening wherever the pointer happens to be.
      // The driver's command loop ends once its queue is empty, so each command gets a fresh header.
      host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
      for (const [cmd, mod] of [
        ["open_snooze", "keep-snooze"],
        ["open_handoff", "keep-handoff"],
      ]) {
        const pre = host.overlays.length;
        host.commandQueue.push(cmd);
        const { view: cmdView } = mountView("keep-header");
        await flushAsync();
        cmdView.close?.();
        const opened = host.overlays
          .slice(pre)
          .filter((o) => o.spec?.mod !== "keep-banner" && o.spec?.mod !== "keep-subtabs");
        assert.equal(opened.length, 1, `${cmd} opens ${mod}`);
        const spec = opened.at(-1).spec;
        assert.equal(spec.mod, mod);
        assert.equal(spec.at, "top", `${cmd} uses the host drop-down placement, not the pointer`);
        assert.equal(spec.offset, core.UI.barH + 4, `${cmd} hangs just below the header bar`);
        core.closeActivePopup("action");
      }
      const preClick = host.overlays.length;
      clickElement(getTree(), "hdr-snooze");
      assert.equal(host.overlays.length, preClick + 1);
      assert.equal(typeof host.overlays.at(-1).spec.at?.x, "number", "a clicked trigger still anchors to its bounds");
      core.closeActivePopup("action");
      // The machine switcher sits at the window's bottom edge: its popup ends 4px above the button,
      // starts at the button's left edge, and grows upward at any zoom.
      const savedZoom = host.settings.zoom;
      try {
        for (const zoom of [1, 1.25]) {
          host.settings.zoom = zoom;
          const button = { x: 320, y: 840, width: 140, height: 20 };
          core.openHandoffPopup({ bounds: button }, { tabId: "tb1" });
          const { spec } = host.overlays.at(-1);
          assert.equal(spec.mod, "keep-handoff");
          assert.equal(spec.at.x, button.x, "the popup starts at the button's left edge");
          const bottom = spec.at.y + spec.height * zoom;
          const gap = button.y - bottom;
          assert.ok(gap >= 4 * zoom && gap < 6 * zoom, `the popup ends just above the button (gap ${gap} at ${zoom})`);
          const { view: hoView, cx: hoCx } = mountView("keep-handoff", { ...spec.props, overlay: "ov-ho-above" });
          const column = hoView.render(hoCx);
          assert.equal(nodeProps(column).h, spec.height, "the column takes the popup's full height");
          assert.deepEqual(
            nodeChildren(column).map((n) => nodeId(n)),
            ["ho-outside", "keep-handoff-popup"],
            "the card sits at the bottom of the column"
          );
          const closed = host.closedOverlays.length;
          clickElement(column, "ho-outside");
          assert.equal(host.closedOverlays.length, closed + 1, "a press above the card closes the popup");
          hoView.close?.();
          core.closeActivePopup("action");
        }
      } finally {
        host.settings.zoom = savedZoom;
      }
      // A click with no trigger bounds (a menu item opening a popup) still opens at the pointer.
      core.toggleAnchoredPopup({ triggerId: "cm-snooze", mod: "keep-snooze", width: core.UI.popupSnoozeW });
      assert.equal(host.overlays.at(-1).spec.at, undefined, "a clicked menu item keeps the host pointer placement");
      core.closeActivePopup("action");

      // Double-click title opens inline rename InputState & commits title into keep.state
      clickElement(getTree(), "hdr-thread-title-btn", { clickCount: 2 });
      const renIds = collectIds(getTree());
      assert.ok(
        renIds.includes("hdr-rename-ok") && renIds.includes("hdr-rename-cancel"),
        "Double-clicking hdr-thread-title-btn opens inline rename controls"
      );
      assert.ok(view._renameInput, "Double-clicking hdr-thread-title-btn creates _renameInput");
      view._renameInput.set_value("Renamed Active Thread");
      view._renameInput.emit("submit", {}, cx);
      assert.equal(
        core.getState().sessions.tb1?.title,
        "Renamed Active Thread",
        "Submitting inline rename updates thread title"
      );
      assert.equal(core.getState().sessions.tb1?.titleSource, "manual");
      assert.equal(view._renameInput, null, "Submitting inline rename releases InputState immediately");

      // Non-scratch breadcrumb opens Project Home view (instead of keep-new-thread dialog)
      const preOv = host.overlays.length;
      clickElement(getTree(), "hdr-project-crumb");
      assert.equal(
        host.overlays.length,
        preOv,
        "hdr-project-crumb opens Project Home without spawning modal/dialog overlay"
      );
      assert.equal(core.isProjectHomeOpen(), true, "hdr-project-crumb opens Project Home");
      assert.ok(
        host.runs.some(
          (r) => r.cmd === "layout.select" && r.args?.stack === "work-content" && r.args?.child === "project-home"
        ),
        "openProjectHome selects project-home inside work-content"
      );
      // Project home keeps the tabs: the project's is current, and each other one leads back to its content.
      const selectedTabs = () =>
        ["hdr-project-crumb", "hdr-thread-title-btn", "hdr-filetab-0"].filter(
          (id) => nodeProps(findById(getTree(), id).node ?? {})?.aria_selected
        );
      core.openFileInStage("tb1", { path: "/tmp/alpha/notes.md", name: "notes.md", machine: null, preview: false });
      const homeKey = core.getUnifiedProjects().find((p) => !p.isScratch).projectId;
      core.openProjectHome(homeKey);
      assert.deepEqual(selectedTabs(), ["hdr-project-crumb"], "only the project tab is current on Project home");
      assert.ok(!collectIds(getTree()).includes("hdr-settle"), "the thread's buttons are gone while it is covered");
      clickElement(getTree(), "hdr-filetab-0");
      assert.equal(core.isProjectHomeOpen(), false, "a file tab leaves Project home");
      assert.deepEqual(selectedTabs(), ["hdr-filetab-0"], "and shows its file");
      clickElement(getTree(), "hdr-project-crumb");
      assert.equal(core.isProjectHomeOpen(), true);
      clickElement(getTree(), "hdr-thread-title-btn");
      assert.equal(core.isProjectHomeOpen(), false, "the thread tab leaves Project home");
      assert.deepEqual(selectedTabs(), ["hdr-thread-title-btn"], "and shows its terminal");
      core.closeFileTab("tb1", "/tmp/alpha/notes.md", null);

      core.updateSettings({ uxGroupAttention: true });
      clickElement(getTree(), "hdr-primary-act");

      // Responsive headerBucket via keep-header-root.on_size_change (xs < 540, sm < 680, md)
      const hdrRoot = findById(getTree(), "keep-header-root").node;
      assert.equal(typeof nodeHandler(hdrRoot, "size_change"), "function", "keep-header-root wires on_size_change");
      nodeHandler(hdrRoot, "size_change")({ width: 500, height: 42 }, cx);
      assert.equal(view.headerBucket, "xs", "width < 540 sets headerBucket='xs'");
      const xsIds = collectIds(getTree());
      assert.ok(!xsIds.includes("hdr-primary-act"), "xs width hides hdr-primary-act");
      assert.ok(xsIds.includes("hdr-settle"), "xs width falls back to hdr-settle icon");
      nodeHandler(hdrRoot, "size_change")({ width: 800, height: 42 }, cx);
      assert.equal(view.headerBucket, "md", "width >= 680 restores headerBucket='md'");
      core.updateSettings({ uxGroupAttention: false });

      for (const id of [
        "hdr-pin",
        "hdr-settle",
        "hdr-split-term",
        "hdr-panel-toggle",
        "hdr-win-min",
        "hdr-win-max",
        "hdr-win-close",
      ]) {
        clickElement(getTree(), id);
      }
      const { view: sbView, cx: sbCx } = mountView("keep-statusbar");
      clickElement(sbView.render(sbCx), "sb-pr-0");
      sbView.close?.();
      assert.ok(host.openedUrls.includes("https://github.com/org/repo/pull/42"), "sb-pr-0 opens the tracked PR");
      resetLayout({ sideHidden: true });
      clickElement(getTree(), "hdr-show-sidebar");
      resetLayout({ sideHidden: false });
      // Restore tb1 back to active shelf after exercising hdr-pin / hdr-settle
      core.unpinThread("tb1", true);
      core.unsettleThread("tb1");
    }
  });
  test("3-(17a): keep-header hug-text shrink & responsive sm/xs buckets", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, seedWorkspace, mountView, core, findById, collectText } = drv;
    drv.seedWorkspace();
    // --- (17) Header hug-text shrink + Settings scroll stability & animated reveals ---
    {
      seedWorkspace();
      core.updateSettings({ ...core.DEFAULT_SETTINGS });

      // Header: hdr-thread-title-btn hugs short title (flex_initial + flex: false wrap) and hdr-project-crumb keeps flex_none
      const { view: hdrWView, cx: hdrWCx } = mountView("keep-header");
      const hdrWTree = hdrWView.render(hdrWCx);
      const titleBtn = findById(hdrWTree, "hdr-thread-title-btn").node;
      assert.ok(titleBtn, "hdr-thread-title-btn exists");
      assert.equal(
        "flex_initial" in nodeProps(titleBtn),
        true,
        "hdr-thread-title-btn uses flex_initial so short title hugs text"
      );
      assert.equal("flex_1" in nodeProps(titleBtn), false, "hdr-thread-title-btn must NOT use flex_1");
      const titleWrap = nodeChildren(titleBtn)[0];
      assert.ok(
        titleWrap && !("flex_1" in nodeProps(titleWrap)),
        "hdr-thread-title-btn inner text wrap must NOT use flex_1"
      );
      const projCrumb = findById(hdrWTree, "hdr-project-crumb").node;
      assert.ok(
        projCrumb && "flex_none" in nodeProps(projCrumb),
        "hdr-project-crumb uses flex_none in md so long titles never collapse it"
      );
      const projTextWrap = nodeChildren(projCrumb).find((ch) => nodeProps(ch)?.max_w != null);
      assert.ok(
        projTextWrap && !("flex_1" in nodeProps(projTextWrap)),
        "hdr-project-crumb inner text wrap sets flex:false"
      );
      const projCrumbJson = JSON.stringify(projCrumb);
      assert.equal(
        projCrumbJson.includes("harness-") ||
          projCrumbJson.includes("omo-native.svg") ||
          projCrumbJson.includes("terminal.svg"),
        false,
        "hdr-project-crumb must NOT render harness/agent icon inside project breadcrumb"
      );
      assert.ok(findById(hdrWTree, "hdr-thread-agent").node, "hdr-thread-agent renders after '/' in md width");
      const { view: sbWView, cx: sbWCx } = mountView("keep-statusbar");
      assert.ok(collectText(sbWView.render(sbWCx)).includes("feat/ui"), "Branch renders in keep-statusbar");
      sbWView.close?.();

      // Narrow sm width (< 680): hdr-project-crumb becomes flex_initial, hdr-thread-agent stays visible, branch pill is omitted
      const hdrRootNode = findById(hdrWTree, "keep-header-root").node;
      nodeHandler(hdrRootNode, "size_change")({ width: 600, height: 42 }, hdrWCx);
      assert.equal(hdrWView.headerBucket, "sm", "width=600 switches headerBucket='sm'");
      const hdrSmTree = hdrWView.render(hdrWCx);
      const projCrumbSm = findById(hdrSmTree, "hdr-project-crumb").node;
      assert.equal("flex_initial" in nodeProps(projCrumbSm), true, "hdr-project-crumb uses flex_initial in sm width");
      assert.equal("flex_none" in nodeProps(projCrumbSm), false, "hdr-project-crumb omits flex_none in sm width");
      assert.ok(findById(hdrSmTree, "hdr-thread-agent").node, "hdr-thread-agent remains visible in sm width");
      assert.equal(
        collectText(hdrSmTree).includes("feat/ui"),
        false,
        "Branch pill is omitted in sm width to preserve thread title"
      );
      // Narrow xs width (< 540): invariant main session tab keeps hdr-thread-agent visible
      nodeHandler(hdrRootNode, "size_change")({ width: 480, height: 42 }, hdrWCx);
      assert.equal(hdrWView.headerBucket, "xs", "width=480 switches headerBucket='xs'");
      const hdrXsTree = hdrWView.render(hdrWCx);
      assert.equal(
        Boolean(findById(hdrXsTree, "hdr-thread-agent").node),
        true,
        "hdr-thread-agent stays visible across widths"
      );
      nodeHandler(hdrRootNode, "size_change")({ width: 328, height: 46 }, hdrWCx);
      const narrow = drv.collectIds(hdrWView.render(hdrWCx));
      for (const id of ["hdr-thread-title-btn", "hdr-settle", "hdr-panel-toggle", "hdr-more"])
        assert.ok(narrow.includes(id));
      assert.ok(!narrow.includes("hdr-pin"), "Pin remains in More when action space is scarce");
      nodeHandler(hdrRootNode, "size_change")({ width: 800, height: 42 }, hdrWCx);
      hdrWView.startRename?.(host.focused?.tabId, hdrWCx);
      const hdrRenameTree = hdrWView.render(hdrWCx);
      assert.ok(
        findById(hdrRenameTree, "hdr-thread-agent").node,
        "hdr-thread-agent stays anchored before rename input during inline rename"
      );
      hdrWView.cancelRename?.(hdrWCx);
      hdrWView.close?.();
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
    }
  });
  test("18: keep-subtabs Option A reveal, 3-button Cascade Settle & Distilled V2", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      mkSessionView,
      patchSessionView,
      mountView,
      core,
      collectIds,
      findById,
      collectText,
      clickElement,
      hoverElement,
    } = drv;
    drv.seedWorkspace();
    // --- (18) keep-subtabs, 3-button Cascade Settle confirm, Distilled V2 sidebar & hdr-reattach ---
    {
      const savedTerminals = host.terminals;
      const savedPanes = host.panes.map((p) => ({ ...p }));
      const savedAgents = Array.isArray(host.agents) ? host.agents.map((a) => ({ ...a })) : host.agents;
      const savedFocused = { ...host.focused };
      const prevTb1Session18 = core.getState().sessions.tb1;
      try {
        host.terminals = [
          { address: "term1", cwd: "/tmp/proj-a", status: "idle", state: "running" },
          { address: "sub-a", cwd: "/tmp/proj-b", branch: "feat/x", state: "running" },
          { address: "sub-b", cwd: "/tmp/proj-a", branch: "wt/fix", state: "finished" },
        ];
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            ...(d.sessions.tb1 || { id: "tb1", spaceId: "sp1" }),
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            isWorkingEffective: false,
            shelf: "active",
            primaryAttention: {
              kind: "pending_approval",
              source: "child",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: "sub-a",
              sinceMs: null,
            },
            detachedFromTab: "tb-parent-0",
            children: {
              total: 2,
              working: 1,
              attention: 1,
              failed: 0,
              done: 0,
              idle: 0,
              hasActive: true,
              hasCrossProject: true,
              items: [
                {
                  address: "sub-a",
                  rootTabId: "tb1",
                  name: "worker-a",
                  agent: "claude",
                  cwd: "/tmp/proj-b",
                  projectName: "proj-b",
                  branch: "feat/x",
                  status: "pending_approval",
                  termState: "running",
                  isCrossProject: true,
                  isCrossWorktree: true,
                  isDetached: false,
                  depth: 1,
                },
                {
                  address: "sub-b",
                  rootTabId: "tb1",
                  name: "helper-b",
                  agent: "codex",
                  cwd: "/tmp/proj-a",
                  branch: "wt/fix",
                  status: "idle",
                  termState: "finished",
                  isCrossProject: false,
                  isCrossWorktree: true,
                  isDetached: false,
                  depth: 1,
                },
              ],
            },
            guards: {
              canArchive: false,
              canAutoUnload: false,
              canAutoSettle: false,
              settleNeedsCascadeConfirm: true,
              activeChildCount: 2,
            },
          });
        });

        // A legacy peer can retain finished rows; only the live row gets a tab.
        // The action row lies over the end of the name and fades in on hover.
        const { view: subView, cx: subCx } = mountView("keep-subtabs");
        let subTree = subView.render(subCx);
        const subIds = collectIds(subTree);
        assert.ok(subIds.includes("subtab-main") && subIds.includes("subtab-child-0"));
        assert.ok(subIds.includes("subtab-actions-reveal-sub-a"));
        const revClosed = findById(subTree, "subtab-actions-reveal-sub-a")?.node;
        assert.equal(nodeProps(revClosed)?.opacity, 0, "unhovered reveal wrapper starts at opacity(0)");
        assert.ok(
          nodeProps(revClosed)?.transitions?.some((tr) => tr[0] === "opacity"),
          "reveal wrapper carries transition('opacity')"
        );
        assert.ok(!subIds.includes("subtab-child-1") && !subIds.includes("subtab-detach-1"));

        host.runs.length = 0;
        clickElement(subTree, "subtab-child-0");
        assert.ok(
          host.runs.some((r) => r.cmd === "terminal.show" && r.args?.terminal === "sub-a"),
          "clicking child subtab calls terminal.show"
        );
        clickElement(subTree, "subtab-detach-0");
        assert.ok(!host.runs.some((r) => r.cmd === "terminal.keep"), "unhovered action button ignores stray clicks");
        clickElement(subTree, "subtab-main");
        assert.ok(
          host.runs.some((r) => r.cmd === "terminal.show" && !r.args?.terminal),
          "clicking Main subtab restores pane"
        );

        // Hover shows the row; leaving hides it
        hoverElement(subTree, "subtab-child-0", true);
        subTree = subView.render(subCx);
        const revOpen = findById(subTree, "subtab-actions-reveal-sub-a")?.node;
        assert.equal(nodeProps(revOpen)?.opacity, 1, "hovered reveal wrapper fades to opacity(1)");
        clickElement(subTree, "subtab-detach-0");
        assert.ok(
          host.runs.some((r) => r.cmd === "terminal.keep" && r.args?.terminal === "sub-a" && r.args?.place === "tab"),
          "clicking Detach without another project Space promotes the child to a native tab"
        );
        hoverElement(subTree, "subtab-child-0", false);
        subTree = subView.render(subCx);
        const revOut = findById(subTree, "subtab-actions-reveal-sub-a")?.node;
        assert.equal(nodeProps(revOut)?.opacity, 0, "hover exit fades reveal wrapper back to opacity(0)");

        // 3-button Cascade Settle confirm modal
        const { view: cfView, cx: cfCx } = mountView("keep-confirm", {
          overlay: "ov-cascade-1",
          title: "Settle with active sub-agents?",
          message: "2 sub-agent(s) running",
          secondaryLabel: "Leave running",
          secondaryAction: { type: "settleCascade", tabId: "tb1", reason: "manual", cascade: "keep_children" },
          confirmLabel: "Stop & settle",
          destructive: true,
          action: { type: "settleCascade", tabId: "tb1", reason: "manual", cascade: "kill_children" },
        });
        const cfTree = cfView.render(cfCx);
        const cfIds = collectIds(cfTree);
        assert.ok(
          cfIds.includes("confirm-cancel") && cfIds.includes("confirm-secondary") && cfIds.includes("confirm-ok"),
          "Cascade confirm renders 3 buttons"
        );
        clickElement(cfTree, "confirm-secondary");

        // Distilled V2 sidebar renders subCount + child badge & preserves working-parent child attention badge and compact height
        core.unsettleThread("tb1");
        host.terminals[0].status = "working";
        for (const p of host.panes) {
          if (p.tab === "tb1") p.status = "working";
        }
        if (Array.isArray(host.agents)) {
          for (const a of host.agents) {
            if (a.address === "term1") a.status = "working";
          }
        }
        core.mutateState((d) => {
          if (d.sessions?.tb1) {
            d.sessions.tb1.ownActivity = "working";
            d.sessions.tb1.isWorkingEffective = true;
          }
        });
        const { view: sbView, cx: sbCx } = mountView("keep-sidebar");
        const sbTree = sbView.render(sbCx);
        const sbTxt = collectText(sbTree).join(" ");
        assert.ok(sbTxt.includes("sub") || sbTxt.includes("하위"), "keep-sidebar renders N sub indicator");
        assert.ok(
          sbTxt.includes("Sub: Input") || sbTxt.includes("하위: 입력"),
          "working parent with child awaiting approval/input shows child attention badge"
        );

        // Ended reporting child keeps Sub: Err badge with zero child rows
        const prevRecentFailTb1 = core.getState().sessions.tb1?.recentFailedChildren;
        const prevChildrenTb1 = core.getState().sessions.tb1?.children;
        core.mutateState((d) => {
          if (d.sessions?.tb1) {
            d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
              ownActivity: "idle",
              effectiveActivity: "failed",
              isWorkingEffective: false,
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
              recentFailedChildren: [{ address: "sub-err", status: "failed", termState: "finished" }],
            });
          }
        });
        const sbSubErrTree = sbView.render(sbCx);
        const sbSubErrTxt = collectText(findById(sbSubErrTree, "th-item-tb1").node).join(" ");
        assert.ok(
          sbSubErrTxt.includes(core.t("sidebar.childFailedBadge")),
          "ended reporting failed child shows Sub: Err badge on parent row"
        );
        assert.ok(
          !/\b\d+\s+sub\b/.test(sbSubErrTxt) && !sbSubErrTxt.includes("하위:"),
          "ended child leaves zero subCount rows"
        );
        core.mutateState((d) => {
          if (d.sessions?.tb1) {
            d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
              ownActivity: "working",
              effectiveActivity: "pending_approval",
              isWorkingEffective: true,
              children: prevChildrenTb1,
              recentFailedChildren: prevRecentFailTb1,
            });
          }
        });
        const compactWithChild = core.resolveSessionView(
          { id: "tb1", name: "Main", active: true },
          host.spaces[0],
          core.getState().sessions.tb1,
          { ...core.getSettings(), uxCompactRows: true },
          core.getState(),
          host.panes.filter((p) => p.tab === "tb1"),
          new Map(host.terminals.map((t) => [t.address, t])),
          new Map((host.agents || []).map((a) => [a.address, a]))
        );
        assert.equal(compactWithChild.isWorkingNow, true);
        for (const [compact, grouped, multiline, height, shelfCompact] of [
          [false, false, false, 73, true],
          [false, false, false, 73, false],
          [true, false, false, 42, true],
          [true, false, false, 42, false],
          [false, true, true, 58, true],
          [true, true, true, 42, false],
          [false, true, false, 32, false],
        ]) {
          const settings = {
            ...core.getSettings(),
            uxCompactRows: compact,
            uxCompactShelfRows: shelfCompact,
            boringSidebarEnabled: grouped,
            boringSidebarMultilineRows: multiline,
          };
          const approval = core.t(compact || grouped ? "badge.shortApprove" : "badge.pendingApproval");
          const waitRow = sbView.rowNodeFor(
            core.C(),
            { ...compactWithChild, badge: { id: "pending_approval" } },
            "attn",
            settings,
            "tb1",
            Date.now()
          );
          assert.ok(
            drv.collectText(waitRow).some((v) => v.startsWith(approval)),
            "Approval remains visible in every layout"
          );
          sbView.hoveredRow = "tb1";
          const savedW = sbView.viewW;
          sbView.viewW = 312;
          const hovering = sbView.rowNodeFor(
            core.C(),
            { ...compactWithChild, canAwaitChildren: true, badge: { id: "pending_approval" } },
            "attn",
            settings,
            "tb1",
            Date.now()
          );
          assert.ok(drv.collectText(hovering).some((v) => v.startsWith(approval)));
          for (const action of ["pin", "snz", "await", "stl"]) assert.ok(findById(hovering, `ra-${action}-tb1`).node);
          if (compact || grouped) {
            sbView.viewW = 220;
            const narrow = sbView.rowNodeFor(
              core.C(),
              {
                ...compactWithChild,
                machine: "long-host-name",
                canAwaitChildren: true,
                badge: { id: "pending_approval" },
              },
              "attn",
              settings,
              "tb1",
              Date.now()
            );
            assert.equal(drv.collectTooltips(narrow).get("ra-status-tb1"), core.t("badge.pendingApproval"));
            assert.ok(findById(narrow, "ra-stl-tb1").node);
            assert.ok(!drv.collectText(narrow).includes("long-host-name"));
          }
          sbView.viewW = savedW;
          sbView.hoveredRow = null;
          for (const section of ["active", "pinned", "attn", "working", "settled", "snoozed"]) {
            for (const item of [
              compactWithChild,
              { ...compactWithChild, children: null, title: "A" },
              {
                ...compactWithChild,
                branch: "feature/" + "long".repeat(20),
                title: "긴 이름 ".repeat(30),
                machine: "peer",
                pr: { number: 7 },
                children: { total: 3, working: 1 },
              },
            ]) {
              const pinned = section === "pinned";
              const row = sbView.rowNodeFor(
                core.C(),
                { ...item, pinned, sidebarShelf: section },
                section,
                settings,
                "tb1",
                Date.now()
              );
              assert.equal(
                nodeProps(findById(row, "th-item-tb1").node).h,
                pinned && !grouped
                  ? 73
                  : ["working", "snoozed", "settled"].includes(section)
                    ? shelfCompact
                      ? 42
                      : 73
                    : height,
                `${section} respects independent list and shelf densities`
              );
            }
          }
        }

        // hdr-reattach shows when detachedFromTab is present
        const { view: hdrView, cx: hdrCx } = mountView("keep-header");
        const hdrIds = collectIds(hdrView.render(hdrCx));
        assert.ok(hdrIds.includes("hdr-reattach"), "keep-header shows hdr-reattach when detachedFromTab is present");
        assert.ok(hdrIds.includes("hdr-panel-toggle"), "keep-header renders unified hdr-panel-toggle");

        // Swapping background attention child from one terminal to another with identical effectiveActivity & counts triggers new child notice
        host.focused = { space: "sp-other", tab: "tb-other", pane: "p-other" };
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            ...d.sessions.tb1,
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "pending_approval",
              source: "child",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: "t-child-a",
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
              items: [{ address: "t-child-a", status: "pending_approval", termState: "running", title: "Child A" }],
            },
          });
        });
        hdrView.render(hdrCx);
        host.shared.set("keep.sessionNoticeSeen", { tb1: "child:pending_approval:t-child-a" });
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            ...d.sessions.tb1,
            ownActivity: "idle",
            effectiveActivity: "pending_approval",
            isWorkingEffective: false,
            primaryAttention: {
              kind: "pending_approval",
              source: "child",
              urgencyRank: 6,
              elevatesInActive: true,
              childAddress: "t-child-b",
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
              items: [{ address: "t-child-b", status: "pending_approval", termState: "running", title: "Child B" }],
            },
          });
        });
        const preNotifyCount = host.notifications.length;
        hdrView.render(hdrCx);
        assert.ok(
          host.notifications.length > preNotifyCount,
          "keep-header re-runs syncSessionNotices when attention child address changes despite identical counts"
        );
        assert.equal(host.notifications.at(-1)?.action?.args?.terminal, "t-child-b");
        assert.equal(host.shared.get("keep.sessionNoticeSeen")?.tb1, "child:pending_approval:t-child-b");

        // QA-05: keep-header syncSig re-runs syncSessionNotices when shelf/wake transitions to woke
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            id: "tb1",
            spaceId: "sp1",
            ownActivity: "idle",
            effectiveActivity: "idle",
            shelf: "snoozed",
            snoozedUntil: Date.now() + 60_000,
            primaryAttention: null,
            wake: null,
          });
        });
        hdrView.render(hdrCx);
        host.shared.set("keep.sessionNoticeSeen", { tb1: "snoozed" });
        core.mutateState((d) => {
          d.sessions.tb1 = mkSessionView({
            id: "tb1",
            spaceId: "sp1",
            ownActivity: "idle",
            effectiveActivity: "idle",
            shelf: "active",
            snoozedUntil: null,
            wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
            primaryAttention: {
              kind: "woke",
              source: "system",
              urgencyRank: 3,
              elevatesInActive: true,
              childAddress: null,
              sinceMs: null,
            },
          });
        });
        const preWokeCount = host.notifications.length;
        hdrView.render(hdrCx);
        assert.ok(
          host.notifications.length > preWokeCount,
          "QA-05: keep-header syncSig changes when shelf/wake transitions to woke"
        );
        assert.equal(host.notifications.at(-1)?.keep?.status, "woke");
        assert.equal(host.shared.get("keep.sessionNoticeSeen")?.tb1, "woke:1");

        subView.close?.();
        cfView.close?.();
        sbView.close?.();
        hdrView.close?.();
        console.log("PASS (18): keep-subtabs, 3-button Cascade Settle confirm, Distilled V2 sidebar & hdr-reattach");
      } finally {
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.terminals = savedTerminals;
        host.panes = savedPanes;
        host.agents = savedAgents;
        host.focused = savedFocused;
        core.mutateState((d) => {
          if (prevTb1Session18) d.sessions.tb1 = prevTb1Session18;
          else delete d.sessions.tb1;
        });
      }
    }
  });
  test("20: remote 6-child subtabs, wheel scroll, scroll_to_item & keep-header syncSig", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mkSessionView, mountView, core, findById, collectText, clickElement, hoverElement, flushAsync } = drv;
    drv.seedWorkspace();
    // ---------------------------------------------------------------------------
    // 20. Remote 6-child subtabs, wheel scroll, scroll_to_item & keep-header syncSig
    // ---------------------------------------------------------------------------
    {
      const savedSpaces = host.spaces;
      const savedPanes = host.panes;
      const savedTerminals = host.terminals;
      const savedFocused = host.focused;
      const savedLayout = host.layout;
      try {
        const wtNames = ["issue-173", "issue-231", "issue-244", "issue-245", "issue-246", "issue-247"];
        host.spaces = [
          {
            id: "mbp/sp1",
            name: "herdr-keep",
            folder: "/work/repo",
            machine: "mbp",
            active: true,
            tabs: [{ id: "mbp/tb-wt", name: "Main", active: true }],
          },
        ];
        host.panes = [{ tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true }];
        host.terminals = [
          { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
          ...wtNames.map((name, i) => ({
            address: `mbp/t-sub-${i + 1}`,
            parent: "mbp/t-lead",
            name,
            title: name,
            cwd: `/work/repo/.worktrees/${name}`,
            branch: i === 0 ? "feat/custom-ctx" : name,
            isCrossWorktree: true,
            state: "running",
            status: "working",
            program: { key: "agy", name: "Antigravity", shell: false, agent: true },
          })),
        ];

        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };
        core.mutateState((d) => {
          d.sessions = {};
        });

        const { view: subView, cx: subCx } = mountView("keep-subtabs");
        const tree0 = subView.render(subCx);
        const subTexts = collectText(tree0);
        for (const name of wtNames) {
          assert.ok(subTexts.includes(name), `keep-subtabs renders worktree child name ${name}`);
        }
        // Option A suppresses redundant branch label when branch === name, and shows distinct branch inline
        assert.ok(subTexts.includes("feat/custom-ctx"), "distinct branch renders inline");
        assert.equal(subTexts.filter((tVal) => tVal === "issue-231").length, 1, "identical branch is suppressed once");

        // subtab-main is pinned anchor outside keep-subtabs-strip; initial Main render does not scroll child strip
        const strip0 = findById(tree0, "keep-subtabs-strip")?.node;
        assert.ok(!findById(strip0, "subtab-main")?.node, "subtab-main lives outside scrollable keep-subtabs-strip");
        assert.ok(
          findById(tree0, "subtab-main")?.node && findById(tree0, "subtabs-branch")?.node,
          "pinned main anchor + branch mark exist"
        );
        assert.deepEqual(subView.scroll.scrollToCalls, [], "initial Main render does not scroll child strip");

        // Only the hovered tab shows its actions, over its name
        const revealed = (tree) =>
          wtNames.map((_, i) => nodeProps(findById(tree, `subtab-actions-reveal-mbp/t-sub-${i + 1}`)?.node)?.opacity);
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: "mbp/t-sub-2" };
        const tActiveB = subView.render(subCx);
        assert.deepEqual(revealed(tActiveB), [0, 0, 0, 0, 0, 0], "the open tab rests without buttons");
        hoverElement(tActiveB, "subtab-child-1", true);
        const tHoverB = subView.render(subCx);
        assert.deepEqual(revealed(tHoverB), [0, 1, 0, 0, 0, 0], "hovering the open tab shows its buttons");
        hoverElement(tHoverB, "subtab-child-2", true);
        const tHoverC = subView.render(subCx);
        assert.deepEqual(revealed(tHoverC), [0, 0, 1, 0, 0, 0], "moving hover B->C switches target cleanly");
        // Late leave from B must NOT clear C's active hover slot
        hoverElement(tHoverB, "subtab-child-1", false);
        assert.deepEqual(
          revealed(subView.render(subCx)),
          [0, 0, 1, 0, 0, 0],
          "stale leave from B preserves C hover state"
        );
        // Leaving C outside hides every button
        hoverElement(tHoverC, "subtab-child-2", false);
        assert.deepEqual(
          revealed(subView.render(subCx)),
          [0, 0, 0, 0, 0, 0],
          "the pointer leaves the strip: no tab shows its buttons"
        );
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };

        // Clicking the 6th child qualifies remote address & updates scroll_to_item(5) (0-based child index)
        host.runs.length = 0;
        clickElement(tree0, "subtab-child-5");
        assert.ok(
          host.runs.some(
            (r) => r.cmd === "terminal.show" && r.args?.terminal === "mbp/t-sub-6" && r.args?.pane === "mbp/p1"
          ),
          "clicking 6th remote subtab calls terminal.show with mbp/t-sub-6"
        );
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: "mbp/t-sub-6" };
        const tree1 = subView.render(subCx);
        assert.equal(
          subView.scroll.scrollToCalls.at(-1),
          5,
          "active shown change calls scroll_to_item(5) on child strip"
        );

        // Vertical mouse wheel & overflow step buttons scroll overflowing horizontal strip
        const strip = findById(tree1, "keep-subtabs-strip")?.node;
        assert.ok(typeof nodeHandler(strip, "scroll_wheel") === "function", "keep-subtabs-strip binds on_scroll_wheel");
        subView.scroll._mockContentSize = { width: 960, height: 34 };
        subView.scroll._mockViewportSize = { width: 420, height: 34 };
        subView.scroll._mockOffset = { x: 0, y: 0 };
        const treeOv = subView.render(subCx);
        assert.ok(findById(treeOv, "subtabs-overflow-ctrls")?.node, "overflow renders right-side scroll controls");
        assert.ok(findById(treeOv, "subtabs-overflow-count")?.node, "overflow renders +N hidden count badge");
        const preCalls = subView.scroll.scrollToCalls.length;
        clickElement(treeOv, "subtabs-scroll-right");
        assert.ok(subView.scroll.scrollToCalls.length > preCalls, "clicking scroll-right button calls scroll_to_item");
        const steppedRightIdx = subView.scroll.scrollToCalls.at(-1);
        nodeHandler(strip, "scroll_wheel")({ delta: { x: 0, y: -40 }, delta_lines: { x: 0, y: -1 } }, subCx);
        const scrolledRightIdx = subView.scroll.scrollToCalls.at(-1);
        assert.ok(
          scrolledRightIdx >= steppedRightIdx && scrolledRightIdx >= 2,
          `wheel down targets overflowing tab index (got ${scrolledRightIdx})`
        );
        subView.scroll._mockOffset = { x: 420, y: 0 };
        const treeOvScrolled = subView.render(subCx);
        clickElement(treeOvScrolled, "subtabs-scroll-left");
        assert.ok(
          subView.scroll.scrollToCalls.at(-1) < scrolledRightIdx,
          "clicking scroll-left scrolls backward cleanly"
        );

        // Bounds-based stepScroll & +N badge with unequal tab widths measured via on_size_change on stable (tab.id, child.address) slot
        const sampleWidths = [44, 44, 44, 44, 44, 216];
        for (let i = 0; i < sampleWidths.length; i++) {
          const slotNode = findById(treeOv, `subtab-slot-mbp/tb-wt::mbp/t-sub-${i + 1}`)?.node;
          assert.equal(
            typeof nodeHandler(slotNode, "size_change"),
            "function",
            `subtab-slot-mbp/tb-wt::mbp/t-sub-${i + 1} wires on_size_change`
          );
          nodeHandler(slotNode, "size_change")({ width: sampleWidths[i], height: 34 }, subCx);
        }
        // Total row = 5*(44+4) + 216 = 456; in 220px viewport at offX=0, first 5 fit (max right=236? wait: 4*48+44=236) -> wait let's check: 0..44, 48..92, 96..140, 144..188, 192..236
        subView.scroll._mockContentSize = { width: 456, height: 34 };
        subView.scroll._mockViewportSize = { width: 240, height: 34 };
        subView.scroll._mockOffset = { x: 0, y: 0 };
        const treeUnequal = subView.render(subCx);
        const badgeNode = findById(treeUnequal, "subtabs-overflow-count")?.node;
        assert.deepEqual(collectText(badgeNode), ["+1"], "unequal widths count only overflowing 6th tab");
        subView.scroll.scrollToCalls.length = 0;
        clickElement(treeUnequal, "subtabs-scroll-right");
        assert.equal(
          subView.scroll.scrollToCalls.at(-1),
          5,
          "stepScroll(1) jumps directly to first clipped tab index 5"
        );

        // Horizontal wheel timer uses retained ViewScope AsyncContext (not expired event c2)
        // and keeps retrying until initial scroll movement is observed (> 48ms)
        let subNotifyCalls = 0;
        const origSubNotify = subCx.notify;
        subCx.notify = () => {
          subNotifyCalls++;
          return origSubNotify?.();
        };
        const expiredWheelCx = {
          ...subCx,
          notify() {
            throw new Error("horizontal wheel refresh must not invoke expired event Context");
          },
        };
        const origScrollOffset = subView.scroll.offset.bind(subView.scroll);
        let wheelOffsetReads = 0;
        subView.scroll.offset = () => {
          wheelOffsetReads++;
          // Reads 1..3 (wheel handler + first 16ms + second 32ms checks) still see pre-layout x=0;
          // 3rd check (64ms+) observes published x=220 and updates overflow controls.
          return wheelOffsetReads <= 3 ? { x: 0, y: 0 } : { x: 220, y: 0 };
        };
        const stripUnequal = findById(treeUnequal, "keep-subtabs-strip")?.node;
        nodeHandler(stripUnequal, "scroll_wheel")(
          { delta: { x: -24, y: 0 }, delta_lines: { x: 0, y: 0 } },
          expiredWheelCx
        );
        await flushAsync();
        subView.scroll.offset = origScrollOffset;
        subView.scroll._mockOffset = { x: 220, y: 0 };
        assert.ok(
          wheelOffsetReads >= 4 && subNotifyCalls >= 1,
          `horizontal wheel keeps polling past 48ms until initial offset arrives (reads=${wheelOffsetReads}, notify=${subNotifyCalls})`
        );
        subCx.notify = origSubNotify;

        // Removing children drops measured extent immediately even while _mockContentSize is still stale from previous layout
        const fullTerminals = [...host.terminals];
        host.terminals = [fullTerminals[0], fullTerminals[1], fullTerminals[2]];
        subView.scroll._mockOffset = { x: 0, y: 0 };
        const treeReduced = subView.render(subCx);
        assert.equal(
          findById(treeReduced, "subtabs-overflow-ctrls")?.node ?? null,
          null,
          "removing children drops overflow controls on the same render despite stale _mockContentSize"
        );

        // Single oversized child hides dead step chevrons and keeps native horizontal scrollbar
        host.terminals = [
          { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
          {
            address: "mbp/t-sub-1",
            parent: "mbp/t-lead",
            name: "very-long-single-child-tab",
            cwd: "/work/repo",
            branch: "shared-parent-branch",
            state: "running",
            status: "working",
          },
        ];
        host.panes = [
          {
            tab: "mbp/tb-wt",
            pane: "mbp/p1",
            terminal: "mbp/t-lead",
            cwd: "/work/repo",
            branch: "shared-parent-branch",
            focused: true,
          },
        ];
        subView.scroll._mockContentSize = { width: 420, height: 34 };
        subView.scroll._mockViewportSize = { width: 200, height: 34 };
        subView.scroll._mockOffset = { x: 0, y: 0 };
        const treeSingleInit = subView.render(subCx);
        nodeHandler(findById(treeSingleInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node, "size_change")(
          { width: 420, height: 34 },
          subCx
        );
        const treeSingle = subView.render(subCx);
        assert.equal(
          findById(treeSingle, "subtabs-overflow-ctrls")?.node ?? null,
          null,
          "single oversized child omits dead step chevrons"
        );
        const singleStripProps = nodeProps(findById(treeSingle, "keep-subtabs-strip")?.node) || {};
        assert.ok(
          "overflow_x_scrollbar" in singleStripProps,
          "single oversized child retains draggable horizontal scrollbar"
        );
        const singleTexts = collectText(treeSingle);
        assert.ok(singleTexts.includes("very-long-single-child-tab"), "single child name renders");
        assert.ok(
          !singleTexts.includes("shared-parent-branch"),
          "PaneInfo.branch suppresses redundant matching child branch label"
        );
        host.panes = [{ tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true }];
        host.terminals = [
          { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
          ...wtNames.map((name, i) => ({
            address: `mbp/t-sub-${i + 1}`,
            parent: "mbp/t-lead",
            name,
            title: name,
            cwd: `/work/repo/.worktrees/${name}`,
            branch: i === 0 ? "feat/custom-ctx" : name,
            isCrossWorktree: true,
            state: "running",
            status: "working",
            program: { key: "agy", name: "Antigravity", shell: false, agent: true },
          })),
        ];

        // Hover-controls hysteresis prevention: full slot width decides control visibility while viewport tracks actual shrunk width
        host.terminals = [host.terminals[0], host.terminals[1], host.terminals[2]];
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };
        subView.scroll._mockViewportSize = { width: 240, height: 34 };
        subView.scroll._mockOffset = { x: 0, y: 0 };
        const treeSlotInit = subView.render(subCx);
        nodeHandler(findById(treeSlotInit, "keep-subtabs-strip-slot")?.node, "size_change")(
          { width: 240, height: 34 },
          subCx
        );
        nodeHandler(findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node, "size_change")(
          { width: 100, height: 34 },
          subCx
        );
        nodeHandler(findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-2")?.node, "size_change")(
          { width: 100, height: 34 },
          subCx
        );
        assert.equal(
          findById(subView.render(subCx), "subtabs-overflow-ctrls")?.node ?? null,
          null,
          "200px total tabs in 240px slot keeps overflow controls hidden"
        );
        nodeHandler(findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node, "size_change")(
          { width: 144, height: 34 },
          subCx
        );
        subView.scroll._mockViewportSize = { width: 176, height: 34 };
        assert.ok(
          findById(subView.render(subCx), "subtabs-overflow-ctrls")?.node,
          "hover expanding total width to 244px (> 240px slot) shows overflow controls"
        );
        nodeHandler(findById(treeSlotInit, "subtab-slot-mbp/tb-wt::mbp/t-sub-1")?.node, "size_change")(
          { width: 100, height: 34 },
          subCx
        );
        assert.equal(
          findById(subView.render(subCx), "subtabs-overflow-ctrls")?.node ?? null,
          null,
          "ending hover collapses overflow controls despite still-narrowed 176px strip viewport"
        );

        // Active-child auto-reveal schedules post-layout offset refresh via retained ViewScope
        host.terminals = [
          { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
          ...wtNames.map((name, i) => ({
            address: `mbp/t-sub-${i + 1}`,
            parent: "mbp/t-lead",
            name,
            title: name,
            cwd: `/work/repo/.worktrees/${name}`,
            branch: i === 0 ? "feat/custom-ctx" : name,
            isCrossWorktree: true,
            state: "running",
            status: "working",
            program: { key: "agy", name: "Antigravity", shell: false, agent: true },
          })),
        ];
        const treeAutoInit = subView.render(subCx);
        for (let i = 0; i < sampleWidths.length; i++) {
          nodeHandler(findById(treeAutoInit, `subtab-slot-mbp/tb-wt::mbp/t-sub-${i + 1}`)?.node, "size_change")(
            { width: sampleWidths[i], height: 34 },
            subCx
          );
        }
        subView.scroll._mockViewportSize = { width: 176, height: 34 };
        subView.scroll._mockOffset = { x: 0, y: 0 };
        subView.render(subCx);
        let autoNotifyCalls = 0;
        const prevAutoNotify = subCx.notify;
        subCx.notify = () => {
          autoNotifyCalls++;
          return prevAutoNotify?.();
        };
        subView.scroll.scrollToCalls.length = 0;
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: "mbp/t-sub-6" };
        subView.render(subCx);
        assert.equal(
          subView.scroll.scrollToCalls.at(-1),
          5,
          "auto-reveal queues scroll_to_item(5) for offscreen active child"
        );
        subView.scroll._mockOffset = { x: 220, y: 0 };
        await flushAsync();
        assert.ok(autoNotifyCalls >= 1, "active-child auto-reveal schedules post-layout ViewScope overflow refresh");
        subCx.notify = prevAutoNotify;

        // Hovering keep-subtabs-strip-slot self-heals overflow state if offset changed after backoff
        let hoverHealCalls = 0;
        const healCx = {
          ...subCx,
          notify() {
            hoverHealCalls++;
          },
        };
        const slotAfterAuto = findById(subView.render(subCx), "keep-subtabs-strip-slot")?.node;
        subView.scroll._mockOffset = { x: 0, y: 0 };
        nodeHandler(slotAfterAuto, "hover")(true, healCx);
        assert.ok(
          hoverHealCalls >= 1,
          "hovering keep-subtabs-strip-slot refreshes overflow controls after late offset change"
        );

        // Switching parent tab uses distinct subtab-slot IDs per (tab.id, child.address)
        host.spaces = [
          {
            id: "mbp/sp1",
            name: "herdr-keep",
            folder: "/work/repo",
            machine: "mbp",
            active: true,
            tabs: [
              { id: "mbp/tb-wt", name: "Main", active: false },
              { id: "mbp/tb-wt-2", name: "Second", active: true },
            ],
          },
        ];
        host.panes = [
          { tab: "mbp/tb-wt-2", pane: "mbp/p2", terminal: "mbp/t-lead-2", cwd: "/work/repo", focused: true },
        ];
        host.terminals = [
          { address: "mbp/t-lead-2", state: "running", status: "idle", cwd: "/work/repo" },
          ...wtNames.map((name, i) => ({
            address: `mbp/t-alt-${i + 1}`,
            parent: "mbp/t-lead-2",
            name,
            title: name,
            cwd: `/work/repo/.worktrees/${name}`,
            branch: name,
            isCrossWorktree: true,
            state: "running",
            status: "working",
          })),
        ];
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt-2", pane: "mbp/p2", shown: null };
        const treeTab2Init = subView.render(subCx);
        nodeHandler(findById(treeTab2Init, "keep-subtabs-strip-slot")?.node, "size_change")(
          { width: 240, height: 34 },
          subCx
        );
        for (let i = 0; i < sampleWidths.length; i++) {
          const altSlot = findById(treeTab2Init, `subtab-slot-mbp/tb-wt-2::mbp/t-alt-${i + 1}`)?.node;
          assert.ok(
            altSlot,
            `new parent tab renders distinct measurement ID subtab-slot-mbp/tb-wt-2::mbp/t-alt-${i + 1}`
          );
          nodeHandler(altSlot, "size_change")({ width: sampleWidths[i], height: 34 }, subCx);
        }
        subView.scroll._mockViewportSize = { width: 240, height: 34 };
        subView.scroll._mockOffset = { x: 0, y: 0 };
        const treeTab2Ov = subView.render(subCx);
        const ovCountNode = findById(treeTab2Ov, "subtabs-overflow-count")?.node;
        assert.deepEqual(
          collectText(ovCountNode),
          ["+1"],
          "new parent tab populates fresh per-child measurements cleanly"
        );
        assert.equal(nodeProps(ovCountNode)?.rounded, 2, "Option B: subtabs-overflow-count uses rounded(2)");
        assert.equal(
          "border_1" in (nodeProps(ovCountNode) || {}),
          false,
          "Option B: subtabs-overflow-count omits border_1"
        );
        subView.scroll.scrollToCalls.length = 0;
        clickElement(treeTab2Ov, "subtabs-scroll-right");
        assert.equal(subView.scroll.scrollToCalls.at(-1), 5, "stepScroll(1) jumps to index 5 on switched parent tab");

        host.spaces = [
          {
            id: "mbp/sp1",
            name: "herdr-keep",
            folder: "/work/repo",
            machine: "mbp",
            active: true,
            tabs: [{ id: "mbp/tb-wt", name: "Main", active: true }],
          },
        ];
        host.panes = [{ tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true }];
        host.terminals = [
          { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
          ...wtNames.map((name, i) => ({
            address: `mbp/t-sub-${i + 1}`,
            parent: "mbp/t-lead",
            name,
            title: name,
            cwd: `/work/repo/.worktrees/${name}`,
            branch: i === 0 ? "feat/custom-ctx" : name,
            isCrossWorktree: true,
            state: "running",
            status: "working",
            program: { key: "agy", name: "Antigravity", shell: false, agent: true },
          })),
        ];
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };

        // keep-header never calls layout.show/hide on sub-tabs or banner
        host.layout = {
          id: "root",
          children: [
            { id: "sidebar", hidden: false, px: 300 },
            { id: "active-tab", children: [] },
            { id: "statusbar", hidden: false },
            { id: "panel", hidden: true },
          ],
        };
        core.mutateState((d) => {
          d.sessions = {
            "mbp/tb-wt": mkSessionView({
              id: "mbp/tb-wt",
              spaceId: "sp1",
              machine: "mbp",
              ownActivity: "idle",
              effectiveActivity: "working",
              isWorkingEffective: false,
              shelf: "active",
              children: {
                total: 1,
                working: 1,
                attention: 0,
                failed: 0,
                done: 0,
                idle: 0,
                hasActive: true,
                hasCrossProject: false,
                items: [{ address: "mbp/t-sub-1", status: "working", termState: "running" }],
              },
            }),
          };
        });
        const { view: hdrView, cx: hdrCx } = mountView("keep-header");
        host.runs.length = 0;
        hdrView.render(hdrCx);
        assert.equal(
          host.runs.some((r) => r.cmd === "mod.open" && r.args?.name === "keep-banner"),
          false,
          "keep-header does not open keep-banner overlay when no blocking issue exists"
        );
        assert.equal(
          host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
          false,
          "keep-header never emits layout.show/hide for sub-tabs or banner"
        );

        // Now mark child termState = "finished": zero layout.show/hide commands are emitted
        host.layout.children[1].active = "sub-tabs";
        host.focused = { space: "mbp/sp1", tab: "mbp/tb-wt", pane: "mbp/p1", shown: null };
        host.terminals = [{ address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" }];
        hdrView.render(hdrCx);
        host.runs.length = 0;
        core.mutateState((d) => {
          d.sessions["mbp/tb-wt"].children.items[0].termState = "finished";
        });
        hdrView.render(hdrCx);
        assert.equal(
          host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
          false,
          "child termState transition to finished never resizes terminal via layout.show/hide"
        );

        // Switching spaces with identical bare focused().tab ("tb-wt") & per-space tb.active triggers keep-header syncSig
        // without emitting layout.show/hide on sub-tabs
        core.mutateState((d) => {
          d.sessions["mbp/tb-wt"].children.items[0].termState = "running";
        });
        host.spaces = [
          {
            id: "sp-local",
            name: "local",
            folder: "/tmp/local",
            machine: null,
            active: true,
            tabs: [{ id: "tb-wt", name: "Local", active: true }],
          },
          {
            id: "mbp/sp1",
            name: "herdr-keep",
            folder: "/work/repo",
            machine: "mbp",
            active: false,
            tabs: [{ id: "mbp/tb-wt", name: "Main", active: true }],
          },
        ];
        host.panes = [
          { tab: "tb-wt", pane: "p-loc", terminal: "t-loc", cwd: "/tmp/local" },
          { tab: "mbp/tb-wt", pane: "mbp/p1", terminal: "mbp/t-lead", cwd: "/work/repo", focused: true },
        ];
        host.terminals = [
          { address: "t-loc", state: "running", status: "idle", cwd: "/tmp/local" },
          { address: "mbp/t-lead", state: "running", status: "idle", cwd: "/work/repo" },
        ];
        host.focused = { space: "sp-local", tab: "tb-wt", pane: "p-loc", shown: null };
        host.runs.length = 0;
        hdrView.render(hdrCx);
        host.spaces[0].active = false;
        host.spaces[1].active = true;
        host.focused = { space: "mbp/sp1", tab: "tb-wt", pane: "mbp/p1", shown: null };
        host.runs.length = 0;
        hdrView.render(hdrCx);
        assert.equal(
          host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
          false,
          "space switch with identical bare focused().tab never emits layout.show/hide"
        );

        subView.close?.();
        hdrView.close?.();
        console.log("PASS (20): remote 6-child subtabs, wheel scroll, scroll_to_item & keep-header syncSig");
      } finally {
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.spaces = savedSpaces;
        host.panes = savedPanes;
        host.terminals = savedTerminals;
        host.focused = savedFocused;
        host.layout = savedLayout;
        core.mutateState((d) => {
          delete d.sessions["mbp/tb-wt"];
        });
      }
    }
  });

  test("the main tab keeps its place and width while the other header tabs scroll", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { seedWorkspace, mountView, core, findById, clickElement, stats } = drv;
    seedWorkspace();
    core.updateSettings({ ...core.DEFAULT_SETTINGS, subtabsPlacement: "auto" });
    const { view, cx } = mountView("keep-header");
    const names = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts"];
    for (const name of names) core.openFileInStage("tb1", { path: `/tmp/alpha/${name}`, name, preview: false });
    const resize = (width) => {
      view.render(cx);
      nodeHandler(findById(view.render(cx), "keep-header-root").node, "size_change")({ width, height: 46 }, cx);
      view.render(cx);
    };
    resize(960);
    assert.equal(core.getHeaderSubtabsMode(), "header", "many tabs scroll in the header instead of moving below it");
    const main = findById(view.render(cx), "hdr-thread-title-btn").node;
    assert.ok("flex_none" in nodeProps(main) && !("flex_initial" in nodeProps(main)), "other tabs cannot squeeze it");
    const strip = () => findById(view.render(cx), "hdr-tabs-scroll").node;
    assert.equal(findById(strip(), "hdr-thread-title-btn").node, null, "it is outside the scrolling part");
    assert.ok(findById(strip(), "hdr-filetab-7").node);
    assert.equal(view._tabScroll.scrollToCalls.at(-1), 7, "the opened file is brought into view");

    // Eight 100px tabs, 252px visible between the arrows, scrolled to 250px: tabs 2 and 5 are cut off.
    for (const slot of nodeChildren(strip())) nodeHandler(slot, "size_change")({ width: 100, height: 46 }, cx);
    nodeHandler(findById(view.render(cx), "hdr-tabs-slot").node, "size_change")({ width: 300, height: 46 }, cx);
    view._tabScroll._mockOffset = { x: 250, y: 0 };
    clickElement(view.render(cx), "hdr-tabs-left");
    assert.equal(view._tabScroll.scrollToCalls.at(-1), 2);
    clickElement(view.render(cx), "hdr-tabs-right");
    assert.equal(view._tabScroll.scrollToCalls.at(-1), 5);
    // A tab wider than the visible part must not trap the right arrow.
    nodeHandler(findById(view.render(cx), "hdr-tabs-slot").node, "size_change")({ width: 120, height: 46 }, cx);
    view._tabScroll._mockOffset = { x: 0, y: 0 };
    clickElement(view.render(cx), "hdr-tabs-right");
    assert.equal(view._tabScroll.scrollToCalls.at(-1), 1);
    nodeHandler(findById(view.render(cx), "hdr-tabs-slot").node, "size_change")({ width: 820, height: 46 }, cx);
    assert.equal(findById(view.render(cx), "hdr-tabs-left").node, null, "no arrows when every tab fits");

    resize(1200);
    for (const name of ["a.ts", "b.ts", "c.ts"]) core.splitFileTab("tb1", `/tmp/alpha/${name}`, null, "row");
    view.render(cx);
    assert.equal(view._splitScroll.scrollToCalls.at(-1), 2, "the split file just opened is brought into view");
    for (const name of ["a.ts", "b.ts", "c.ts"]) core.unsplitFileTab("tb1", `/tmp/alpha/${name}`, null);
    core.activateFileTab("tb1", "/tmp/alpha/h.ts", null);

    resize(700);
    assert.equal(core.getHeaderSubtabsMode(), "overlay", "a narrow header still moves the tabs below it");
    resize(960);
    assert.equal(view._tabScroll.scrollToCalls.at(-1), 7, "back in the header, the active tab is in view again");
    view.close();
    assert.equal(stats.scrollReleased, stats.scrollCreated);
  });

  test("21: unified 46px header tabs, right-stacked split rail, 3-way subtabsPlacement & keep-statusbar", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, seedWorkspace, mountView, core, findById, clickElement, patchSessionView } = drv;
    seedWorkspace();
    core.updateSettings({ ...core.DEFAULT_SETTINGS, subtabsPlacement: "auto" });
    core.mutateState((d) => {
      d.sessions.tb1 = patchSessionView(d.sessions.tb1, {
        children: {
          total: 1,
          working: 1,
          attention: 0,
          failed: 0,
          done: 0,
          idle: 0,
          hasActive: true,
          hasCrossProject: false,
          items: [{ address: "t-sub-a", name: "scout: layout", status: "working", termState: "running" }],
        },
        wake: { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: Date.now() },
      });
    });

    const { view: hdrView, cx: hdrCx } = mountView("keep-header");
    // Wide header -> unified header tabs (left rail: main + sub-agent + open file)
    core.openFileInStage("tb1", { path: "/tmp/alpha/main.ts", name: "main.ts", preview: false });
    const wideTree = hdrView.render(hdrCx);
    assert.ok(findById(wideTree, "hdr-thread-agent")?.node, "main tab keeps agent icon");
    assert.ok(findById(wideTree, "hdr-subtab-0")?.node, "sub-agent tab renders in header left rail");
    assert.ok(findById(wideTree, "hdr-filetab-0")?.node, "unsplit file tab renders in header left rail");
    const tabTextSizes = (id) => {
      const out = [];
      walkTree(findById(wideTree, id).node, (n) => {
        const sz = nodeProps(n)?.text_size;
        if (typeof sz === "number" && nodeChildren(n).some((c) => typeof c === "string")) out.push(sz);
      });
      return out;
    };
    assert.deepEqual(tabTextSizes("hdr-thread-title-btn"), [core.UI.fsSub], "main session tab uses fsSub");
    assert.deepEqual(tabTextSizes("hdr-subtab-0"), [core.UI.fsSub], "sub-agent tab uses fsSub");
    assert.deepEqual(
      tabTextSizes("hdr-filetab-0"),
      [core.UI.fsMicro, core.UI.fsSub],
      "file tab uses fsMicro ext badge and fsSub label"
    );
    assert.equal(core.getHeaderSubtabsMode(), "header");

    // Split file tab -> moves to right-stacked header split rail, unsplit returns to left rail
    core.splitFileTab("tb1", "/tmp/alpha/main.ts", null, "row");
    const splitTree = hdrView.render(hdrCx);
    assert.equal(findById(splitTree, "hdr-filetab-0")?.node, null, "split file leaves left rail");
    assert.ok(findById(splitTree, "hdr-split-filetab-0")?.node, "split file moves to right header rail");
    assert.equal(findById(splitTree, "hdr-split-axis")?.node, null, "no duplicate split axis button in header");
    assert.equal(findById(splitTree, "hdr-split-merge")?.node, null, "no duplicate merge button in header");
    core.unsplitFileTab("tb1", "/tmp/alpha/main.ts", null);
    assert.equal(core.getThreadFileStage("tb1").splitFiles.length, 0, "unsplitFileTab merges split file back");

    // Forced overlay mode -> opens keep-subtabs frameless overlay without layout.show/hide
    host.runs.length = 0;
    host.overlays.length = 0;
    core.updateSettings({ subtabsPlacement: "overlay" });
    hdrView.render(hdrCx);
    assert.equal(core.getHeaderSubtabsMode(), "overlay");
    assert.ok(
      host.overlays.some((o) => o.spec?.mod === "keep-subtabs"),
      "overlay mode opens keep-subtabs frameless overlay"
    );
    assert.equal(
      host.runs.some((r) => r.cmd === "layout.show" || r.cmd === "layout.hide"),
      false,
      "overlay mode emits zero layout.show/hide"
    );

    // keep-statusbar renders machine switch, branch, PR, overlay toggle chip & × dismiss on woke
    const { view: sbView, cx: sbCx } = mountView("keep-statusbar");
    const sbTree = sbView.render(sbCx);
    assert.ok(findById(sbTree, "sb-machine-btn")?.node, "statusbar renders machine switch");
    assert.ok(findById(sbTree, "sb-overlay-toggle")?.node, "statusbar renders overlay toggle chip in overlay mode");
    assert.ok(findById(sbTree, "sb-notice-dismiss")?.node, "statusbar renders × dismiss icon for woke notice");
    clickElement(sbTree, "sb-notice-dismiss");

    sbView.close?.();
    hdrView.close?.();
  });
});

describe("Thread in front", () => {
  const MIN = 60_000;
  const open = async (capabilities) => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    drv.seedWorkspace();
    const { host } = drv;
    const reports = [];
    host.wsMockActive = true;
    host.helloOverride = (msg) => ({
      type: "welcome",
      id: msg.id,
      ok: true,
      negotiated_schema: 3,
      server_schema_range: { min: 3, max: 3 },
      server_version: "0.22.0",
      local_core_id: "local-1",
      session: "default",
      capabilities,
    });
    host.rpcHandler = async (method, params) => {
      if (method === "session.in_front") reports.push(params);
      return {};
    };
    const { view, cx } = drv.mountView("keep-header");
    const render = async () => {
      view.render(cx);
      await drv.flushAsync();
      await drv.flushAsync();
    };
    await drv.flushAsync();
    await render();
    return { drv, host, reports, render, view };
  };

  test("reports at once, for a new terminal, and then every 15 minutes", async () => {
    const { drv, host, reports, render, view } = await open(["session-in-front"]);
    try {
      const tab = host.focused.tab;
      assert.deepEqual(reports, [{ tab_id: tab }]);
      let woken = 0;
      const { notify } = view._scope;
      view._scope.notify = (cx) => {
        woken++;
        notify(cx);
      };
      await drv.clock.advance(14 * MIN);
      await render();
      assert.equal(reports.length, 1, "Not before it is due");
      woken = 0;
      await drv.clock.advance(MIN);
      assert.equal(woken, 1, "Its timer renders the header again");
      await render();
      assert.equal(reports.length, 2);
      host.panes = [...host.panes, { ...host.panes.find((p) => p.tab === tab), pane: "p-new", terminal: "t-new" }];
      await render();
      assert.equal(reports.length, 3, "A split can add a shell");
      host.window = { ...host.window, active: false };
      await render();
      await drv.clock.advance(60 * MIN);
      await render();
      assert.equal(reports.length, 3, "Nobody looks at an inactive window");
      host.window = { ...host.window, active: true };
      await render();
      assert.equal(reports.length, 4);
    } finally {
      view.close();
    }
  });

  test("reports a thread of another machine to its daemon", async () => {
    const { host, reports, render, view } = await open(["session-in-front"]);
    try {
      host.spaces = [
        ...host.spaces,
        {
          id: "sp-peer",
          name: "peer",
          folder: "/srv",
          machine: "mbp",
          active: true,
          tabs: [{ id: "mbp/tb-r", name: "r", active: true }],
        },
      ];
      host.focused = { space: "sp-peer", tab: "mbp/tb-r", pane: "p-r" };
      await render();
      assert.deepEqual(reports.at(-1), { machine: "mbp", tab_id: "tb-r" });
    } finally {
      view.close();
    }
  });

  test("sends nothing to a daemon that does not know the request", async () => {
    const { reports, render, view, drv } = await open([]);
    try {
      await drv.clock.advance(20 * MIN);
      await render();
      assert.deepEqual(reports, []);
    } finally {
      view.close();
    }
  });
});
