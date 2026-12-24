import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeHandler, nodeProps } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Settings Bento, Scope B, i18n, debounced edits & FolderBrowser prefetch", () => {
  test("Storage draws a project with the same generated icon as the sidebar", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    drv.seedWorkspace();
    const { folder } = drv.host.spaces[0];
    drv.core.mutateState((d) => {
      for (const [key, git] of Object.entries(d.gitCache)) {
        if (key.endsWith(folder)) d.gitCache[key] = { ...git, repoIdentity: "github.com/acme/orders" };
      }
    });
    const sigils = (node) => new Set(JSON.stringify(node).match(/sigil-\d+/g));
    const sidebar = drv.mountView("keep-sidebar");
    const settings = drv.mountView("keep-settings", { tab: "storage" });
    try {
      await drv.flushAsync();
      const row = drv.findById(settings.view.render(settings.cx), "pc-proj-0").node;
      assert.ok(drv.collectText(row).includes(drv.core.shortFolder(folder)), "the first row is the seeded project");
      const [shown] = sigils(row);
      assert.ok(shown, "the project has a generated icon");
      assert.ok(sigils(sidebar.view.render(sidebar.cx)).has(shown), "the sidebar draws the same symbol");
    } finally {
      settings.view.close?.();
      sidebar.view.close?.();
    }
  });

  test("3-(11): live multi-mod i18n ko <-> en <-> system switching", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      resetLayout,
      seedWorkspace,
      mountView,
      core,
      collectIds,
      collectTooltips,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (11) i18n Live Multi-Mod Switching (ko <-> en <-> system + Herdr host sync, 0 input leaks) ---
    {
      host.execImpl = async () => ({ code: 1, stdout: "", stderr: "" });
      host.settings = { font_size: 14, ui_font_size: 13, zoom: 1, dark: true, font_family: "JetBrains Mono" };
      seedWorkspace();
      core.settleThread("tb3", "manual");

      const setM = mountView("keep-settings");
      const sbM = mountView("keep-sidebar");
      sbM.view.viewW = 420; // wide enough for the footer's mode names
      const hdM = mountView("keep-header");
      const shM = mountView("keep-side-head");
      const phM = mountView("keep-panel-head");
      const dtM = mountView("keep-details");
      const dfM = mountView("keep-diff");
      const flM = mountView("keep-files");
      const bnM = mountView("keep-banner");
      const snM = mountView("keep-snooze", { tabId: "tb1", title: "Active Thread" });
      const pfM = mountView("keep-project-filter", { projects: core.getAllProjects() });
      const cmM = mountView("keep-context-menu", { tabId: "tb1", spaceId: "sp1" });
      const cfM = mountView("keep-confirm", {
        title: "확인",
        message: "테스트",
        action: { type: "unpin", tabId: "tb1" },
      });
      const prM = mountView("keep-prs");
      const npM = mountView("keep-new-project");
      const dmM = mountView("keep-dormant", { tabId: "tb3" });
      await flushAsync();
      core.stopDaemonSync({ disconnect: true });
      host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
      core.clearToast();

      const textStr = (m) => {
        host.props = m.props;
        return collectText(m.view.render(m.cx)).join("\n");
      };

      // Switch to Korean via Settings segmented button -> all mods re-render in Korean
      host.props = setM.props;
      clickElement(setM.view.render(setM.cx), "lang-ko");
      assert.equal(core.getLanguageSetting(), "ko");
      assert.equal(core.getActiveLocale(), "ko");

      assert.ok(textStr(setM).includes("화면 · 사이드바"));
      assert.ok(textStr(setM).includes("언어"));
      assert.ok(collectIds(setM.view.render(setM.cx)).includes("set-language-reset"));

      const sbKo = textStr(sbM);
      assert.ok(sbKo.includes("받은함"), "keep-sidebar footer mode shows Korean 받은함");

      const ntKoM = mountView("keep-new-thread", { isScratch: true });
      const ntKo = textStr(ntKoM);
      assert.ok(
        ntKo.includes("프로젝트 없음") && ntKo.includes("새 프로젝트 추가…") && ntKo.includes("시작"),
        "keep-new-thread launcher renders Korean"
      );
      assert.equal(ntKoM.view.searchInput.placeholder.trim(), "프로젝트 검색");
      await flushAsync();
      assert.equal(
        sbM.view.search.placeholder.trim(),
        "검색",
        "keep-sidebar search InputState placeholder switches to Korean"
      );
      assert.ok(textStr(sbM).includes("받은함"), "keep-sidebar renders cleanly after search InputState sync");

      assert.ok(
        textStr(phM).includes("변경 사항") && textStr(phM).includes("세부 정보"),
        "keep-panel-head renders Korean"
      );
      resetLayout({ panelTab: "details" });
      const dtKoTxt = textStr(dtM);
      assert.ok(
        dtKoTxt.includes("에이전트 및 작업 공간") &&
          !dtKoTxt.includes("상태 머신") &&
          !dtKoTxt.includes("상단 헤더에서 바로 제어"),
        "keep-details renders clean Korean without jargon or hint"
      );
      resetLayout({ panelTab: "diff" });
      const prevWsKoDiff = host.wsMockActive;
      const prevRpcKoDiff = host.rpcHandler;
      host.wsMockActive = true;
      host.rpcHandler = async (method) =>
        method === "fs.diff" ? { cwd: "/tmp/alpha", repoRoot: null, statusLines: [], diffLines: [] } : {};
      try {
        assert.ok(textStr(dfM).includes("Diff 불러오는 중…"), "keep-diff renders Korean loading on Frame 0");
        await flushAsync();
        assert.ok(textStr(dfM).includes("작업 트리가 깨끗합니다"), "keep-diff renders Korean");
      } finally {
        core.stopDaemonSync({ disconnect: true });
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.wsMockActive = prevWsKoDiff;
        host.rpcHandler = prevRpcKoDiff;
      }
      resetLayout({ panelTab: "files" });
      host.props = flM.props;
      const flTreeKo = flM.view.render(flM.cx);
      const flTxtKo = collectText(flTreeKo).join("\n");
      assert.ok(
        flTxtKo.includes("작업 공간 없음") || flTxtKo.includes("파일") || flTxtKo.includes("폴더"),
        "keep-files renders Korean"
      );
      assert.equal(collectTooltips(flTreeKo).get("files-refresh"), "새로고침");
      resetLayout({ panelTab: "diff" });

      host.focused = { space: "sp1", tab: "tb3", pane: "p3" };
      assert.ok(textStr(bnM).includes("데몬"), "keep-banner renders Korean daemon offline alert");
      host.shared.set("keep.daemonStatus", { status: "connected", errorCode: null });
      host.shared.set("keep.daemonPeers", [
        {
          core_id: "c-ko-miss",
          name: "vps1",
          target: "vps1",
          via: false,
          state: "not_installed",
          error_code: "not_installed",
          protocol_mismatch: false,
        },
      ]);
      assert.ok(
        textStr(bnM).includes("원격 머신 vps1에 herdr-keepd가 설치되어 있지 않습니다"),
        "keep-banner renders Korean not_installed peer alert"
      );
      host.shared.delete("keep.daemonPeers");
      assert.equal(textStr(bnM), "", "keep-banner hides settled duplicate over keep-dormant pane");
      const prevPanesKo = host.panes;
      host.panes = host.panes.map((p) => (p.tab === "tb3" ? { pane: "p3", tab: "tb3", cwd: "/tmp/alpha" } : p));
      const stBarM = mountView("keep-statusbar");
      assert.ok(
        textStr(stBarM).includes("정리됨"),
        "keep-statusbar renders Korean settled thread notice when connected"
      );
      stBarM.view.close?.();
      host.panes = prevPanesKo;
      host.focused = { space: "sp1", tab: "tb1", pane: "p1" };

      const snKo = textStr(snM);
      assert.ok(snKo.includes("다시 알림 옵션 편집…") && snKo.includes("설정"), "keep-snooze renders Korean");
      assert.ok(
        textStr(pfM).includes("프로젝트 필터") && textStr(pfM).includes("모든 프로젝트"),
        "keep-project-filter renders Korean"
      );
      assert.ok(
        textStr(cmM).includes("고정") && textStr(cmM).includes("이름 변경") && textStr(cmM).includes("삭제"),
        "keep-context-menu renders Korean"
      );
      assert.ok(textStr(cfM).includes("취소"), "keep-confirm renders Korean");
      assert.ok(
        textStr(prM).includes("Pull Request") && textStr(prM).includes("열림"),
        "keep-prs renders Korean filters even while loading"
      );
      host.props = prM.props;
      assert.equal(
        collectTooltips(prM.view.render(prM.cx)).get("prs-close"),
        "닫기",
        "zedDlgHead close tooltip renders Korean '닫기'"
      );
      const npKoTxt = textStr(npM);
      assert.ok(
        npKoTxt.includes("추가 후 프로젝트 홈 열기") && npKoTxt.includes("머신") && !npKoTxt.includes("newProject."),
        "keep-new-project A2 renders Korean without raw i18n keys"
      );
      const dmKo = textStr(dmM);
      assert.ok(dmKo.includes("절전 중") && dmKo.includes("재개"), "keep-dormant renders Korean");
      host.props = shM.props;
      assert.ok(
        collectTooltips(shM.view.render(shM.cx)).get("side-toggle-btn")?.includes("사이드바 토글"),
        "keep-side-head tooltip renders Korean"
      );

      // Switch back to English via Settings segmented button
      host.props = setM.props;
      clickElement(setM.view.render(setM.cx), "lang-en");
      assert.equal(core.getActiveLocale(), "en");
      assert.ok(textStr(setM).includes("Display"));
      assert.ok(textStr(sbM).includes("Inbox"));
      const ntEnM = mountView("keep-new-thread", {});
      const ntEn = textStr(ntEnM);
      await flushAsync();
      assert.equal(sbM.view.search.placeholder.trim(), "Search");
      assert.equal(ntEnM.view.searchInput.placeholder.trim(), "Search projects");
      assert.ok(
        ntEn.includes("No project") && ntEn.includes("Add new project…") && ntEn.includes("Start"),
        "keep-new-thread launcher renders English"
      );
      assert.ok(textStr(sbM).includes("Inbox"), "keep-sidebar renders cleanly after English InputState sync");
      assert.ok(textStr(phM).includes("Changes") && textStr(phM).includes("Details"));

      // Reset to System & verify sync with host.settings().language
      host.props = setM.props;
      clickElement(setM.view.render(setM.cx), "set-language-reset");
      assert.equal(core.getLanguageSetting(), "system");
      host.settings = { ...host.settings, language: "ko" };
      assert.equal(core.getActiveLocale(), "ko");
      assert.ok(textStr(sbM).includes("받은함"), "language: system follows Herdr host settings language=ko");
      host.settings = { font_size: 14, ui_font_size: 13, zoom: 1, dark: true, font_family: "JetBrains Mono" };
    }
  });
  test("3-(17b): keep-settings per-tab ScrollHandle & animatedReveal transitions", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { mountView, core, collectIds, findById, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    {
      // Settings: stable ScrollHandle & IDs across mutations + animatedReveal transitions + per-row reset slot opacity
      const { view: stAView, cx: stACx } = mountView("keep-settings", { tab: "display" });
      try {
        await flushAsync();
        const genTree1 = stAView.render(stACx);
        assert.ok(
          collectIds(genTree1).includes("set-nav-display") && collectIds(genTree1).includes("set-nav-system"),
          "Bento settings top bar renders tabs"
        );

        const genScrollNode1 = findById(genTree1, "set-body-scroll-display").node;
        const genHandle = stAView.tabScrolls.display;
        assert.ok(
          genScrollNode1 && nodeProps(genScrollNode1).track_scroll === genHandle,
          "set-body-scroll-display attaches dedicated ScrollHandle"
        );
        assert.equal("overflow_y_scroll" in nodeProps(genScrollNode1), true);

        const resetSlotOff = findById(genTree1, "set-ux-attn-reset-slot").node;
        assert.equal(nodeProps(resetSlotOff)?.opacity, 0, "Unmodified row reset-slot renders opacity 0");
        assert.equal(
          nodeProps(resetSlotOff)?.transitions?.some((tr) => tr[0] === "opacity"),
          true,
          "Row reset-slot carries opacity transition"
        );
        assert.equal(
          collectIds(genTree1).includes("set-ux-attn-reset"),
          false,
          "Unmodified row mounts no clickable *-reset id"
        );

        clickElement(genTree1, "set-ux-attn");
        clickElement(genTree1, "set-cunpin");
        const genTree2 = stAView.render(stACx);
        assert.equal(
          nodeProps(findById(genTree2, "set-body-scroll-display").node)?.track_scroll,
          genHandle,
          "Toggling Display settings keeps same set-body-scroll-display ScrollHandle (no jump)"
        );
        const resetSlotOn = findById(genTree2, "set-ux-attn-reset-slot").node;
        assert.equal(nodeProps(resetSlotOn)?.opacity, 1, "Modified row reset-slot animates to opacity 1");
        assert.equal(
          collectIds(genTree2).includes("set-ux-attn-reset"),
          true,
          "Modified row renders clickable set-ux-attn-reset"
        );

        // Storage tab: per-tab ScrollHandle, per-project custom<->inherit animation
        clickElement(genTree2, "set-nav-storage");
        const stTree2 = stAView.render(stACx);
        const stHandle = stAView.tabScrolls.storage;
        assert.ok(stHandle && stHandle !== genHandle, "Storage tab uses its own dedicated ScrollHandle");
        assert.equal(nodeProps(findById(stTree2, "set-body-scroll-storage").node)?.track_scroll, stHandle);

        // Measure & toggle first per-project cleanup override while open->inherit->custom
        assert.ok(!collectIds(stTree2).includes("pcmode-0-custom"), "A closed project row builds no controls");
        clickElement(stTree2, "pc-proj-0-toggle");
        const stTreeOpen = stAView.render(stACx);
        const pcRevId = collectIds(stTreeOpen).find((id) => id.startsWith("set-pc-reveal-") && !id.endsWith("-inner"));
        assert.ok(pcRevId, "Storage tab mounts per-project animatedReveal");
        nodeHandler(findById(stTreeOpen, `${pcRevId}-inner`).node, "size_change")({ width: 560, height: 270 }, stACx);
        const stTree3 = stAView.render(stACx);
        assert.equal(
          nodeProps(findById(stTree3, pcRevId).node)?.h,
          0,
          "Inherited project override starts collapsed (h=0)"
        );
        clickElement(stTree3, "pcmode-0-custom");
        const stTree4 = stAView.render(stACx);
        assert.equal(
          nodeProps(findById(stTree4, pcRevId).node)?.h,
          270,
          "Switching project override to custom reveals to measured height"
        );
        assert.equal(nodeProps(findById(stTree4, pcRevId).node)?.opacity, 1);
        assert.equal(
          nodeProps(findById(stTree4, "set-body-scroll-storage").node)?.track_scroll,
          stHandle,
          "Toggling project override keeps Storage ScrollHandle"
        );

        clickElement(stTree4, "set-nav-automation");
        // Presets and graph stay put and only the pane scrolls; a short window scrolls the whole tab.
        clickElement(stAView.render(stACx), "set-lc-chip-snztimes");
        assert.equal(
          nodeProps(findById(stAView.render(stACx), "set-lc-detail-scroll").node)?.track_scroll,
          stAView.lcDetailScroll,
          "Tall window: only the lifecycle edge pane scrolls"
        );
        stAView._lcH = { ...stAView._lcH, top: 410 };
        drv.host.gpuiWindow = { viewport_size: () => ({ width: 1440, height: 900 }) };
        try {
          assert.ok(findById(stAView.render(stACx), "set-lc-detail-scroll").node, "900px still pins the graph");
          drv.host.gpuiWindow = { viewport_size: () => ({ width: 1440, height: 700 }) };
          const short = stAView.render(stACx);
          assert.equal(findById(short, "set-lc-detail-scroll").node ?? null, null);
          assert.equal(
            nodeProps(findById(short, "set-body-scroll-automation").node)?.track_scroll,
            stAView.tabScrolls.automation,
            "Short window: the whole lifecycle tab scrolls with its own ScrollHandle"
          );
        } finally {
          drv.host.gpuiWindow = undefined;
        }

        console.log("PASS (17): keep-header title shrink & keep-settings ScrollHandle + animatedReveal transitions");
      } finally {
        stAView.close?.();
        core.updateSettings({ ...core.DEFAULT_SETTINGS });
      }
    }
  });
  test("19a: settings debounced location edits flush/cancel & machine isolation", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { makeCx, mountView, core, clickElement } = drv;
    drv.seedWorkspace();
    {
      const savedSettings = JSON.parse(JSON.stringify(core.getSettings()));
      const savedOverrides = JSON.parse(JSON.stringify(core.getMachineOverrides?.() || {}));
      try {
        const settingsScheduled = [];
        let settingsCanceled = 0;
        const setCx = Object.assign(makeCx(), {
          timer: {
            after(_ms, fn) {
              const rec = { fn, canceled: false };
              settingsScheduled.push(rec);
              return {
                cancel() {
                  if (!rec.canceled) {
                    rec.canceled = true;
                    settingsCanceled++;
                  }
                },
              };
            },
          },
        });
        const { view: setView } = mountView("keep-settings", { machine: "local" }, setCx);

        // 1. Typing on default machine and switching within 300ms flushes captured edit to default, not target machine.
        setView.projectsDirInput.set_value("/tmp/local-before-switch");
        assert.equal(settingsScheduled.length, 1);
        assert.equal(setView._pendingLocEdits.size, 1);
        setView.selectTargetMachine("remote-m19", setCx);
        assert.equal(settingsCanceled, 1, "switching targetMachine cancels pending 300ms timer");
        assert.equal(setView._pendingLocEdits.size, 0);
        assert.equal(
          core.getMachineSettings(null).projectsBaseDir,
          "/tmp/local-before-switch",
          "captured local edit must flush to default machine on switch"
        );
        assert.equal(
          core.getMachineSettings("remote-m19").projectsBaseDir,
          "",
          "remote machine must keep isolated default without receiving local machine's pending edit"
        );
        assert.equal(setView.projectsDirInput.value(), "");
        assert.equal(
          core.hasMachineOverride("remote-m19", "projectsBaseDir"),
          false,
          "switching machines must not attribute previous machine edit as remote override"
        );

        // 2. Explicit reset of one remote field cancels ONLY that field and preserves other pending inputs.
        core.updateMachineSettings("remote-m19", {
          projectsBaseDir: "/tmp/remote-custom-dir",
          worktreeBaseDir: "/tmp/remote-wt-override",
        });
        setView.syncLocationInputsForMachine();
        setView.projectsDirInput.set_value("/tmp/remote-pending-proj");
        setView.worktreeDirInput.set_value("/tmp/remote-wt-pending");
        setView.tab = "storage";
        clickElement(setView.render(setCx), "set-loc-worktrees-reset");
        assert.equal(setView.worktreeDirInput.value(), "", "resetting worktreeBaseDir clears its input");
        assert.equal(
          setView.projectsDirInput.value(),
          "/tmp/remote-pending-proj",
          "resetting worktreeBaseDir must not overwrite unrelated pending projectsBaseDir input"
        );
        assert.equal(
          setView._pendingLocEdits.get("projectsBaseDir")?.value,
          "/tmp/remote-pending-proj",
          "unrelated pending projectsBaseDir edit remains scheduled"
        );
        assert.equal(setView._pendingLocEdits.has("worktreeBaseDir"), false);

        // 2b. Machine-wide reset cancels pending debounce and keeps override removed even if old callback executes.
        const canceledRec = settingsScheduled.at(-2);
        clickElement(setView.render(setCx), "set-scope-reset");
        assert.equal(canceledRec.canceled, true, "machine reset must cancel pending location debounce");
        assert.equal(core.hasMachineOverride("remote-m19", "projectsBaseDir"), false);

        // 3. Closing keep-settings within 300ms flushes pending edit for active machine before teardown.
        setView.projectsDirInput.set_value("/tmp/remote-flushed-on-close");
        const closePendingRec = settingsScheduled.at(-1);
        setView.close();
        assert.equal(closePendingRec.canceled, true, "close() cancels raw debounce timer");
        assert.equal(
          core.getMachineSettings("remote-m19").projectsBaseDir,
          "/tmp/remote-flushed-on-close",
          "close() flushes captured pending location edit"
        );
      } finally {
        core.updateSettings?.(savedSettings);
        for (const m of Object.keys(core.getMachineOverrides?.() || {})) {
          if (!(m in savedOverrides)) core.resetMachineSettings?.(m);
        }
        for (const [m, ov] of Object.entries(savedOverrides)) {
          core.updateMachineSettings?.(m, ov);
        }
      }
    }
  });
  test("24: Bento Proposal 2 presets, Scope B switcher, overrides-only & v0.7.1 fixes", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, findById, collectText, clickElement, pressKey, flushAsync } = drv;
    drv.seedWorkspace();
    // --- (24) Bento Proposal 2 Settings (1-click presets, Scope B 1/2-3/4+ hosts, jump badge, overrides only, Clear all) ---
    {
      const savedMachines24 = host.machines;
      const savedSpaces24 = host.spaces;
      const savedLayout24 = host.layout;
      const savedHeaderOwner24 = host.shared.get("keep.headerOwnerAlive");
      const savedPeers24 = host.shared.get("keep.daemonPeers");
      const savedDaemonStatus24 = host.shared.get("keep.daemonStatus");
      const savedReconnectReq24 = host.shared.get("keep.daemonReconnectReq");
      const savedState24 = JSON.parse(JSON.stringify(core.getState()));
      const savedSettings24 = core.getSettings();
      const savedRawSettings24 = host.shared.get("keep.settings");
      try {
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.layout = {
          id: "root",
          children: [{ id: "header", hidden: false, content: { mod: "keep-header" } }],
        };
        host.shared.set("keep.rpcOutbox", []);
        host.shared.delete("keep.fleetSettings");
        host.shared.delete("keep.localSettingsOverrides");
        host.shared.delete("keep.daemonPeers");
        host.machines = [{ name: null, status: "connected" }];
        host.spaces = host.spaces.map((sp) => ({ ...sp, machine: null }));
        core.mutateState((d) => {
          d.machines = [];
        });

        // 1. 1-host hides scope bar/dropdown & renders Display 1-click presets
        const { view: b1View, cx: b1Cx } = mountView("keep-settings", { tab: "display" });
        await flushAsync();
        core.updateSettings({ uxCompactShelfRows: false });
        clickElement(b1View.render(b1Cx), "set-preset-sidebar-projects");
        assert.equal(core.getSettings().boringSidebarEnabled, true, "24: sidebar preset 'projects' enables grouping");
        assert.equal(
          core.getSettings().boringSidebarMultilineRows,
          true,
          "24: sidebar preset 'projects' enables 2-line rows"
        );
        clickElement(b1View.render(b1Cx), "set-preset-sidebar-compact");
        assert.equal(core.getSettings().uxCompactRows, true, "24: sidebar preset 'compact' enables compact rows");
        assert.equal(core.getSettings().uxCompactShelfRows, true);
        clickElement(b1View.render(b1Cx), "set-preset-sidebar-inbox");
        assert.equal(core.getSettings().uxCompactRows, false);
        assert.equal(core.getSettings().uxCompactShelfRows, true);

        clickElement(b1View.render(b1Cx), "set-nav-automation");
        const auto1HostIds = collectIds(b1View.render(b1Cx));
        assert.equal(auto1HostIds.includes("set-scope-dd-btn"), false, "24: single host hides scope dropdown");
        clickElement(b1View.render(b1Cx), "set-preset-policy-lean");
        // Lean cleans up settled threads, so it asks first.
        core.applyScopeEdit(null, host.overlays.pop().spec.props.action.edit);
        assert.equal(
          core.getFleetSettings().unloadGraceSeconds,
          3,
          "24: policy preset 'lean' updates Fleet Common grace=3s"
        );
        b1View.close?.();

        // 1b. 1-host upgrade with pre-existing local machine override exposes scope switcher & Clear all, then hides once cleared
        host.shared.set("keep.localSettingsOverrides", { unloadGraceSeconds: 77 });
        const { view: b1OvView, cx: b1OvCx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        b1OvView._lcSel = "sleep";
        const t1Ov = b1OvView.render(b1OvCx);
        assert.ok(
          collectIds(t1Ov).includes("set-scope-dd-btn"),
          "24 (R1-1): 1-host with local override exposes scope switcher"
        );
        assert.ok(
          collectIds(t1Ov).includes("set-jump-ov-unloadGraceSeconds"),
          "24 (R1-1): 1-host with local override shows Custom · This computer jump pill"
        );
        clickElement(t1Ov, "set-jump-ov-unloadGraceSeconds");
        assert.equal(b1OvView._targetScope, core.LOCAL_SCOPE_ID, "24 (R1-1): jump pill selects This computer");
        const t1Local = b1OvView.render(b1OvCx);
        assert.ok(collectIds(t1Local).includes("set-scope-reset"), "24 (R1-1): This computer banner offers Clear all");
        clickElement(t1Local, "set-scope-reset");
        const t1Cleared = b1OvView.render(b1OvCx);
        assert.equal(core.countScopeOverrides(core.LOCAL_SCOPE_ID), 0, "24 (R1-1): Clear all removes local overrides");
        assert.equal(b1OvView._targetScope, null, "24 (R1-1): clearing last 1-host override returns to unified scope");
        assert.equal(
          collectIds(t1Cleared).includes("set-scope-dd-btn"),
          false,
          "24 (R1-1): scope switcher hides once overrides cleared"
        );
        b1OvView.close?.();

        // 1d. Persisted local snoozePresets override alone still exposes switcher, filters to snoozeCard, and clears via Clear all
        host.shared.set("keep.rpcOutbox", []);
        host.shared.set("keep.fleetSettings", {
          snoozePresets: [{ id: "f1", kind: "after", minutes: 30 }],
        });
        host.shared.set("keep.localSettingsOverrides", {
          snoozePresets: [{ id: "l1", kind: "after", minutes: 15 }],
        });
        assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID), true);
        const { view: b1SnzView, cx: b1SnzCx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        b1SnzView._lcSel = "snztimes";
        assert.ok(
          collectIds(b1SnzView.render(b1SnzCx)).includes("set-scope-dd-btn"),
          "24 (R3-1): persisted snoozePresets override alone exposes scope switcher"
        );
        assert.ok(
          collectIds(b1SnzView.render(b1SnzCx)).includes("set-jump-ov-snoozePresets"),
          "24 (R3-1): All scope shows jump pill on snoozeCard"
        );
        b1SnzView.selectTargetScope("__local__", b1SnzCx);
        clickElement(b1SnzView.render(b1SnzCx), "set-scope-only-ov");
        assert.ok(
          collectIds(b1SnzView.render(b1SnzCx)).includes("set-lc-snooze-times"),
          "24 (R3-1): Overrides only keeps the snooze-times pane visible when snoozePresets is overridden"
        );
        clickElement(b1SnzView.render(b1SnzCx), "set-scope-reset");
        assert.equal(host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope, "machine");
        assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID), false);
        assert.equal(collectIds(b1SnzView.render(b1SnzCx)).includes("set-scope-dd-btn"), false);
        b1SnzView.close?.();

        // 1e. snoozeWakePolicy control inside Snooze card (Fleet edit + machine override + Overrides only)
        host.shared.set("keep.rpcOutbox", []);
        host.shared.delete("keep.fleetSettings");
        host.shared.delete("keep.localSettingsOverrides");
        const { view: snzPolView, cx: snzPolCx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        snzPolView._lcSel = "wake";
        const snzPolTree = snzPolView.render(snzPolCx);
        const snzPolIds = collectIds(snzPolTree);
        assert.ok(
          snzPolIds.includes("set-snooze-wake-policy-never") &&
            snzPolIds.includes("set-snooze-wake-policy-on_escalation"),
          "snoozeWakePolicy segmented control renders inside set-card-snooze"
        );
        clickElement(snzPolTree, "set-snooze-wake-policy-on_escalation");
        assert.equal(
          core.getFleetSettings().snoozeWakePolicy,
          "on_escalation",
          "clicking On new alert updates Fleet Common snoozeWakePolicy"
        );
        assert.equal(host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope, "fleet");
        snzPolView.close?.();

        // Lifecycle tab review fixes: off-list grace steps from 10s, Overrides only hides an
        // un-overridden snooze-times pane, and System lists machine handoff overrides with a reset.
        host.shared.set("keep.rpcOutbox", []);
        host.shared.set("keep.fleetSettings", { unloadGraceSeconds: 33 });
        host.shared.set("keep.localSettingsOverrides", {
          unloadSettledWhenIdle: true,
          sessionHandoff: { ...core.DEFAULT_SESSION_HANDOFF, mode: "handoff_only" },
        });
        const { view: lcFixView, cx: lcFixCx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        lcFixView._lcSel = "sleep";
        clickElement(lcFixView.render(lcFixCx), "set-mem-grace-plus");
        assert.equal(core.getFleetSettings().unloadGraceSeconds, 30, "grace 33s (off-list) steps up from 10s to 30s");
        // Undo keeps an edit made after applying the preset and restores the rest.
        const settleDaysBefore = core.getFleetSettings().sidebarAutoSettleAfterDays;
        clickElement(lcFixView.render(lcFixCx), "set-preset-policy-lean");
        core.applyScopeEdit(null, host.overlays.pop().spec.props.action.edit);
        assert.equal(core.getFleetSettings().unloadGraceSeconds, 3);
        clickElement(lcFixView.render(lcFixCx), "set-mem-grace-plus");
        clickElement(lcFixView.render(lcFixCx), "set-lc-toast-undo");
        assert.equal(core.getFleetSettings().unloadGraceSeconds, 5, "undo keeps the grace edited after the preset");
        assert.equal(
          core.getFleetSettings().sidebarAutoSettleAfterDays,
          settleDaysBefore,
          "undo restores preset values that were not edited afterwards"
        );
        lcFixView.selectTargetScope("__local__", lcFixCx);
        clickElement(lcFixView.render(lcFixCx), "set-scope-only-ov");
        lcFixView._lcSel = "snztimes";
        assert.equal(
          collectIds(lcFixView.render(lcFixCx)).includes("set-lc-snooze-times"),
          false,
          "Overrides only hides the snooze-times pane when snoozePresets is not overridden"
        );
        lcFixView.tab = "system";
        lcFixView.selectTargetScope(null, lcFixCx);
        const hoJumpId = collectIds(lcFixView.render(lcFixCx)).find((id) => id.startsWith("set-ho-ov-jump-"));
        assert.ok(hoJumpId, "Fleet Common lists the machine that overrides sessionHandoff");
        clickElement(lcFixView.render(lcFixCx), hoJumpId);
        const hoMachineTree = lcFixView.render(lcFixCx);
        assert.ok(
          collectIds(hoMachineTree).includes("set-ho-scope-banner"),
          "jump opens that machine's handoff values"
        );
        clickElement(hoMachineTree, "set-ho-mode-native_only");
        assert.equal(
          core.getScopeSettings(core.LOCAL_SCOPE_ID).sessionHandoff.mode,
          "native_only",
          "editing in machine scope updates the machine override"
        );
        assert.notEqual(core.getFleetSettings().sessionHandoff?.mode, "native_only", "Fleet Common is untouched");
        // Resetting the only differing field drops the machine override so fleet changes apply again.
        clickElement(lcFixView.render(lcFixCx), "set-ho-mode-reset");
        assert.equal(
          core.hasScopeOverride(core.LOCAL_SCOPE_ID, "sessionHandoff"),
          false,
          "per-field revert drops the override once nothing differs from Fleet Common"
        );
        core.updateScopeSettings(core.LOCAL_SCOPE_ID, {
          sessionHandoff: { ...core.DEFAULT_SESSION_HANDOFF, mode: "handoff_only" },
        });
        lcFixView.selectTargetScope(null, lcFixCx);
        const hoTree = lcFixView.render(lcFixCx);
        const hoResetId = collectIds(hoTree).find((id) => id.startsWith("set-ho-ov-reset-"));
        assert.ok(hoResetId, "System lists a machine that overrides sessionHandoff");
        clickElement(hoTree, hoResetId);
        assert.equal(
          core.hasScopeOverride(core.LOCAL_SCOPE_ID, "sessionHandoff"),
          false,
          "Revert to common clears only the machine sessionHandoff override"
        );
        assert.equal(core.hasScopeOverride(core.LOCAL_SCOPE_ID, "unloadSettledWhenIdle"), true);
        lcFixView.close?.();
        host.shared.delete("keep.localSettingsOverrides");
        host.shared.delete("keep.fleetSettings");

        // 2. 2-3 hosts show inline chips + Fleet edit + Machine override + All jump badge + Overrides only + Clear all
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "connected", layout: "ready" },
        ];
        const { view: b2View, cx: b2Cx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        b2View._lcSel = "sleep";
        clickElement(b2View.render(b2Cx), "set-scope-dd-btn");
        const ids2A = collectIds(b2View.render(b2Cx));
        assert.ok(
          ids2A.includes("set-scope-dd-all") &&
            ids2A.includes("set-scope-dd-local") &&
            ids2A.includes("set-scope-dd-gpu-box"),
          "24: the scope menu lists All | Local | @gpu-box"
        );
        b2View.scopeMenu = null;
        const t2A = b2View.render(b2Cx);
        clickElement(t2A, "set-mem-grace-plus");
        assert.equal(host.shared.get("keep.rpcOutbox").at(-1)?.params?.scope, "fleet", "24: All scope edit uses fleet");

        b2View.selectTargetScope("gpu-box", b2Cx);
        clickElement(b2View.render(b2Cx), "set-mem-grace-plus");
        assert.equal(core.hasScopeOverride("gpu-box", "unloadGraceSeconds"), true);

        b2View.selectTargetScope(null, b2Cx);
        const allJumpTree = b2View.render(b2Cx);
        assert.ok(
          collectIds(allJumpTree).includes("set-jump-ov-unloadGraceSeconds"),
          "24: Fleet Common view shows clickable Custom · @gpu-box jump pill"
        );
        clickElement(allJumpTree, "set-jump-ov-unloadGraceSeconds");
        assert.equal(b2View.targetMachine, "gpu-box", "24: clicking jump pill switches scope to @gpu-box");

        clickElement(b2View.render(b2Cx), "set-scope-only-ov");
        const ovOnlyIds = collectIds(b2View.render(b2Cx));
        assert.ok(ovOnlyIds.includes("set-mem-grace-row"), "24: Overrides only keeps overridden grace row");
        assert.equal(ovOnlyIds.includes("set-mem-unload-row"), false, "24: Overrides only hides an inherited row");

        clickElement(b2View.render(b2Cx), "set-scope-reset");
        const afterResetIds = collectIds(b2View.render(b2Cx));
        assert.equal(core.hasScopeOverride("gpu-box"), false, "24: Clear all reverts @gpu-box overrides");
        assert.ok(afterResetIds.includes("set-scope-empty-show-all"), "24: empty override view offers Show all");
        clickElement(b2View.render(b2Cx), "set-scope-empty-show-all");
        assert.equal(b2View.scopeOnlyOverrides, false);
        b2View.close?.();

        // 3. 4+ hosts render dropdown menu with Escape dismiss (keeping Settings open)
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "connected", layout: "ready" },
          { name: "arm-node", state: "connected", layout: "ready" },
          { name: "ml-box", state: "connected", layout: "ready" },
        ];
        const { view: b4View, cx: b4Cx } = mountView("keep-settings", { tab: "storage" });
        await flushAsync();
        const t4A = b4View.render(b4Cx);
        assert.ok(collectIds(t4A).includes("set-scope-dd-btn"), "24: 4+ hosts keep the scope menu");
        clickElement(t4A, "set-scope-dd-btn");
        const ddTree = b4View.render(b4Cx);
        assert.ok(collectIds(ddTree).includes("set-scope-dd-menu"), "24: clicking dropdown button opens host menu");
        pressKey(ddTree, "keep-settings-card-wrap", "escape");
        assert.equal(b4View.scopeMenu, null, "24: Escape closes scope dropdown cleanly");
        clickElement(b4View.render(b4Cx), "set-scope-dd-btn");
        clickElement(b4View.render(b4Cx), "set-scope-dd-ml-box");
        assert.equal(b4View.targetMachine, "ml-box", "24: selecting host from dropdown switches active scope");

        // E2: System tab CLI agents includes 4th host without slice(0, 3) truncation & resets agentsLoaded on scope change
        b4View._tab = "system";
        clickElement(b4View.render(b4Cx), "set-ag-host-dd-btn");
        const sys4Ids = collectIds(b4View.render(b4Cx));
        assert.ok(
          sys4Ids.includes("set-ag-host-dd-ml-box"),
          "24 (E2): 4+ hosts keep 4th host selectable in Agents card"
        );
        b4View.agentsLoaded = true;
        b4View.selectTargetScope("arm-node", b4Cx);
        assert.equal(b4View.agentsLoaded, false, "24 (E2): changing target scope invalidates stale agent probe cache");
        b4View.close?.();

        // B1 / B2 / B3 / E1 / E3 / Performance regression test suite (v0.7.1)
        // Performance: 60 projects x 2 hosts on All-scope Storage tab stays bounded in FFI shared reads
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "connected", layout: "ready" },
        ];
        host.shared.set("keep.daemonStatus", { status: "connected" });
        host.shared.set("keep.daemonPeers", [
          { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
        ]);
        host.shared.set("keep.remoteV2Peers", { "gpu-box": true });
        host.shared.set("keep.remoteMachineEffective", {});
        host.shared.set("keep.localSettingsOverrides", {});
        host.shared.set("keep.rpcOutbox", []);
        host.shared.set("keep.fleetSettings", {
          worktreeCleanup: { ...core.OFF_WORKTREE_CLEANUP_DEFAULTS, mode: "off" },
        });
        host.shared.set("keep.settings", {
          ...core.DEFAULT_SETTINGS,
          worktreeCleanup: { ...core.OFF_WORKTREE_CLEANUP_DEFAULTS, mode: "off" },
          projectCleanupOverrides: {},
          machineSettings: {},
        });
        const perfProjs = {};
        for (let i = 0; i < 5; i++) {
          const k = `local::/Users/tester/perf-loc-${i}`;
          perfProjs[k] = { key: k, machine: null, name: `perf-loc-${i}`, folder: `/Users/tester/perf-loc-${i}` };
        }
        for (let i = 0; i < 55; i++) {
          const k = `gpu-box::/data/repos/perf-gpu-${i}`;
          perfProjs[k] = { key: k, machine: "gpu-box", name: `perf-gpu-${i}`, folder: `/data/repos/perf-gpu-${i}` };
        }
        core.mutateState((d) => {
          d.projects = perfProjs;
        });
        const { view: perfView, cx: perfCx } = mountView("keep-settings", { tab: "storage" });
        await flushAsync();
        const origSharedGet = host.shared.get.bind(host.shared);
        let perfSharedReads = 0;
        host.shared.get = (k) => {
          perfSharedReads += 1;
          return origSharedGet(k);
        };
        let allIds = [];
        try {
          allIds = collectIds(perfView.render(perfCx));
        } finally {
          host.shared.get = origSharedGet;
        }
        assert.ok(
          perfSharedReads < 150,
          `24 (Perf): 60-project All storage render sharedReads=${perfSharedReads} < 150`
        );
        assert.ok(allIds.includes("pc-proj-59"), "24 (Perf): renders all 60 project exception headers cleanly");

        // Verify getAllProjectsCached honors fleet & peer-effective scratchBaseDir exclusion for remote projects
        const prevFleetPerf = host.shared.get("keep.fleetSettings");
        host.shared.set("keep.fleetSettings", {
          ...prevFleetPerf,
          scratchBaseDir: "/data/repos/perf-gpu-0",
        });
        const filteredText = collectText(perfView.render(perfCx)).join(" ");
        assert.equal(
          filteredText.includes("perf-gpu-0"),
          false,
          "24 (Review): Storage project exceptions honor fleet scratchBaseDir on remote hosts"
        );
        host.shared.set("keep.fleetSettings", prevFleetPerf);

        // E1: All-scope Run cleanup button (lifecycle cleanup pane) enabled when a project custom rule or machine cleanup is active while fleet=off
        const lcTree = (edge) => {
          perfView._tab = "automation";
          perfView._lcSel = edge;
          const tree = perfView.render(perfCx);
          perfView._tab = "storage";
          return tree;
        };
        assert.equal(
          nodeHandler(findById(lcTree("cleanup"), "set-delete-now").node, "click"),
          undefined,
          "24 (E1): Run cleanup disabled when all rules are off"
        );
        clickElement(perfView.render(perfCx), "pc-proj-0-toggle");
        clickElement(perfView.render(perfCx), "pcmode-0-custom");
        clickElement(perfView.render(perfCx), "pc-mrg-0");
        assert.equal(
          typeof nodeHandler(findById(lcTree("cleanup"), "set-delete-now").node, "click"),
          "function",
          "24 (E1): active project custom rule enables All-scope Run cleanup"
        );
        // B2: pc-close-0 (worktreeOnClose) in Custom project override + lifecycle set-wc-close; the retired
        // inactive rule (worktreeAfterDays) is gone from project overrides too
        const afterCustomTree = perfView.render(perfCx);
        const afterCustomIds = collectIds(afterCustomTree);
        assert.ok(!afterCustomIds.includes("pc-inact-0-row"), "24 (B2): project override has no inactive-days rule");
        assert.ok(
          afterCustomIds.includes("pc-close-0"),
          "Custom project override includes worktreeOnClose switch (pc-close-0)"
        );
        clickElement(afterCustomTree, "pc-close-0");
        const closeOutbox = host.shared.get("keep.rpcOutbox").at(-1);
        const closeDeltaEntries = Object.values(closeOutbox?.projectOverrideDeltas?.projectCleanupOverrides || {});
        const closePatchEntries = Object.values(closeOutbox?.params?.patch?.projectCleanupOverrides || {});
        assert.equal(
          closeDeltaEntries[0]?.$fields?.worktreeOnClose,
          true,
          "toggling pc-close-0 from off records worktreeOnClose=true field delta"
        );
        assert.ok(
          closePatchEntries.some((r) => r?.mode === "custom" && r?.worktreeOnClose === true),
          "toggling pc-close-0 from off sets project override worktreeOnClose=true"
        );
        host.shared.set("keep.fleetSettings", { worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP } });
        const customGlobalTree = lcTree("worktree");
        assert.ok(
          collectIds(customGlobalTree).includes("set-wc-close"),
          "Lifecycle worktree pane renders set-wc-close"
        );
        clickElement(customGlobalTree, "set-wc-close");
        assert.equal(
          core.getFleetSettings().worktreeCleanup.worktreeOnClose,
          false,
          "set-wc-close toggles worktreeOnClose"
        );
        clickElement(lcTree("worktree"), "set-wc-close");
        assert.equal(core.getFleetSettings().worktreeCleanup.worktreeOnClose, true, "set-wc-close restores true");

        // Policy presets (safe/balanced/lean) set worktreeOnClose appropriately
        perfView._tab = "automation";
        const presetsTree = perfView.render(perfCx);
        clickElement(presetsTree, "set-preset-policy-safe");
        assert.equal(core.getFleetSettings().worktreeCleanup.worktreeOnClose, false);
        clickElement(perfView.render(perfCx), "set-preset-policy-balanced");
        // The project rule above is active, so the preset's Delete asks first.
        core.applyScopeEdit(null, host.overlays.at(-1).spec.props.action.edit);
        assert.equal(core.getFleetSettings().worktreeCleanup.worktreeOnClose, true);
        perfView._tab = "storage";

        // A worktreeKeepWhen="never" choice is made (and confirmed) in the worktree pane, so the
        // storage tab shows no separate warning banner for it, in the All scope or a machine scope.
        const fleetBeforeNever = host.shared.get("keep.fleetSettings");
        host.shared.set("keep.fleetSettings", {
          worktreeCleanup: { ...core.DEFAULT_WORKTREE_CLEANUP, worktreeKeepWhen: "never" },
        });
        assert.ok(!collectIds(perfView.render(perfCx)).some((id) => id.startsWith("set-ext-never")));
        perfView.selectTargetScope("gpu-box", perfCx);
        assert.ok(!collectIds(perfView.render(perfCx)).some((id) => id.startsWith("set-ext-never")));
        perfView.selectTargetScope(null, perfCx);
        host.shared.set("keep.fleetSettings", fleetBeforeNever);

        // E1-agg: All scope aggregates remote cleanupByMachine running & lastRun when local cleanup is idle
        core.mutateState((d) => {
          d.cleanup = {};
          d.cleanupByMachine = {
            "gpu-box": {
              running: true,
              lastRun: {
                finishedAt: Date.now() - 5000,
                counts: { removed: 2, kept: 1, failed: 0 },
                entries: [{ tabId: "t-rem", title: "remote-task", outcome: "deleted", reason: "merged" }],
              },
            },
          };
        });
        const aggTree = lcTree("cleanup");
        const aggText = collectText(aggTree).join(" ");
        assert.ok(
          aggText.includes(core.t("settings.cleanupRunning")),
          "24 (E1-agg): All scope reflects remote running"
        );
        assert.ok(aggText.includes("@gpu-box · remote-task"), "24 (E1-agg): All scope includes remote lastRun entries");

        // E2-local & E2-race: Switching back to local resets agentInspectScope & ignores stale in-flight remote probe
        perfView.selectTargetScope("gpu-box", perfCx);
        const inFlightRemote = perfView.refreshAgentsCheck("gpu-box");
        perfView.selectTargetScope(core.LOCAL_SCOPE_ID, perfCx);
        assert.equal(
          perfView.agentInspectScope,
          core.LOCAL_SCOPE_ID,
          "24 (E2-local): agentInspectScope resets to local"
        );
        assert.equal(perfView.agentsLoaded, false, "24 (E2-local): agentsLoaded invalidates on return to local");
        await inFlightRemote;
        assert.equal(
          perfView.agentsLoaded,
          false,
          "24 (E2-race): stale in-flight remote probe does not overwrite newly selected local scope"
        );
        perfView.selectTargetScope(null, perfCx);

        // 1A-browse: All-scope Browse contracts $HOME paths to ~/, while local scope preserves exact picked path
        const prevPick24 = host.pickFolderResult;
        try {
          host.shared.set("keep.rpcOutbox", []);
          host.pickFolderResult = `${host.home}/fleet-repos`;
          clickElement(perfView.render(perfCx), "set-loc-projects-pick");
          await flushAsync();
          assert.equal(
            host.shared.get("keep.rpcOutbox").at(-1)?.params?.patch?.projectsBaseDir,
            "~/fleet-repos",
            "24 (1A-browse): All scope contracts $HOME subdir to ~/..."
          );
          host.shared.set("keep.rpcOutbox", []);
          perfView.selectTargetScope(core.LOCAL_SCOPE_ID, perfCx);
          host.pickFolderResult = `${host.home}/local-repos`;
          clickElement(perfView.render(perfCx), "set-loc-projects-pick");
          await flushAsync();
          assert.equal(
            host.shared.get("keep.rpcOutbox").at(-1)?.params?.patch?.projectsBaseDir,
            `${host.home}/local-repos`,
            "24 (1A-browse): Local scope preserves absolute picked path"
          );
        } finally {
          host.pickFolderResult = prevPick24;
        }
        perfView.close?.();

        // B1: Snooze quick-add buttons emit id and semantically deduplicate against daemon p-tom preset
        host.shared.set("keep.rpcOutbox", []);
        host.shared.set("keep.fleetSettings", { snoozePresets: [...core.DEFAULT_SNOOZE_PRESETS] });
        const { view: snzView, cx: snzCx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        snzView._lcSel = "snztimes";
        assert.equal(
          findById(snzView.render(snzCx), "snz-add-q-tom-09").node ?? null,
          null,
          "24 (B1): Tomorrow 09:00 quick-add is hidden because it matches the p-tom preset"
        );
        clickElement(snzView.render(snzCx), "snz-add-q-15m"); // +15m
        const snzOut = host.shared.get("keep.rpcOutbox").at(-1)?.params?.patch?.snoozePresets;
        assert.equal(snzOut?.at(-1)?.id, "q-15m", "24 (B1): quick-add snooze preset includes non-empty id");
        snzView.close?.();

        // B3: Local daemon offline shows Reconnect button in System tab
        const prevReqTs = host.shared.get("keep.daemonReconnectReq")?.ts || 0;
        host.shared.set("keep.daemonStatus", { status: "disconnected" });
        const { view: offView, cx: offCx } = mountView("keep-settings", { tab: "system" });
        await flushAsync();
        const offTree = offView.render(offCx);
        assert.ok(
          collectIds(offTree).includes("set-daemon-reconnect"),
          "24 (B3): disconnected daemon exposes Reconnect btn"
        );
        clickElement(offTree, "set-daemon-reconnect");
        await flushAsync();
        assert.ok(
          (host.shared.get("keep.daemonReconnectReq")?.ts || 0) > prevReqTs,
          "24 (B3): clicking set-daemon-reconnect triggers reconnectDaemon"
        );
        offView.close?.();

        // All-scope cleanup lastRun entries interleave hosts round-robin so one host with 8+ entries does not hide peers
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "connected", layout: "ready" },
        ];
        host.shared.set("keep.daemonStatus", { status: "connected" });
        host.shared.set("keep.daemonPeers", [
          { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
        ]);
        core.mutateState((d) => {
          const now = Date.now();
          d.cleanup = {
            running: false,
            lastRun: {
              finishedAt: now - 1000,
              counts: { removed: 10, kept: 0, failed: 0 },
              entries: Array.from({ length: 10 }, (_, i) => ({
                tabId: `t-loc-${i}`,
                title: `local-task-${i}`,
                outcome: "deleted",
                reason: "merged",
              })),
            },
          };
          d.cleanupByMachine = {
            "gpu-box": {
              running: false,
              lastRun: {
                finishedAt: now - 5000,
                counts: { removed: 2, kept: 0, failed: 0 },
                entries: [
                  { tabId: "t-rem-0", title: "peer-task-0", outcome: "deleted", reason: "merged" },
                  { tabId: "t-rem-1", title: "peer-task-1", outcome: "kept", reason: "dirty" },
                ],
              },
            },
          };
        });
        const { view: rrView, cx: rrCx } = mountView("keep-settings", { tab: "automation" });
        await flushAsync();
        rrView._lcSel = "cleanup";
        const rrText = collectText(rrView.render(rrCx)).join(" ");
        assert.ok(rrText.includes("local-task-0"), "24 (All-lastRun-fairness): keeps newest local entries");
        assert.ok(
          rrText.includes("@gpu-box · peer-task-0"),
          "24 (All-lastRun-fairness): includes remote entries even when local has 10 entries"
        );
        rrView.close?.();

        // Remote offline -> online transition re-probes CLI agents instead of getting stuck on Not found
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "disconnected", layout: "ready" },
        ];
        host.shared.set("keep.daemonPeers", [
          { name: "gpu-box", core_id: "c-gpu", state: "disconnected", protocol_version: 2 },
        ]);
        const { view: reView, cx: reCx } = mountView("keep-settings", { tab: "system", machine: "gpu-box" });
        await flushAsync();
        assert.equal(reView.agentsLoaded, false, "24 (Agent-online-reprobe): offline remote keeps agentsLoaded=false");
        const offlineSysText = collectText(reView.render(reCx)).join(" ");
        assert.ok(
          offlineSysText.includes(core.t("settings.machineStateOffline")),
          "24 (Agent-online-reprobe): offline remote displays Offline pill"
        );
        host.machines = [
          { name: null, status: "connected" },
          { name: "gpu-box", state: "connected", layout: "ready" },
        ];
        host.shared.set("keep.daemonPeers", [
          { name: "gpu-box", core_id: "c-gpu", state: "connected", protocol_version: 2 },
        ]);
        reView.render(reCx);
        await flushAsync();
        const reOnlineTree = reView.render(reCx);
        const reOnlineText = collectText(reOnlineTree).join(" ");
        const reOnlineIds = collectIds(reOnlineTree);
        assert.equal(reView.agentsLoaded, true, "24 (Agent-online-reprobe): online recovery completes agent probe");
        assert.ok(
          !reOnlineText.includes(core.t("settings.machineStateOffline")),
          "24 (Agent-online-reprobe): re-probed online host clears Offline pill"
        );
        assert.ok(
          reOnlineText.includes(core.t("agents.pinnedCount", { count: 3, max: 5 })) &&
            reOnlineIds.includes("set-ag-tile-claude"),
          "24 (Agent-online-reprobe): re-probed online host displays the pin count and tiles"
        );
        reView.close?.();

        console.log(
          "PASS (24): Bento Proposal 2 presets, Scope B switcher (1/2-3/4+ hosts), jump pill, overrides-only, reset & v0.7.1 fixes"
        );
      } finally {
        host.machines = savedMachines24;
        host.spaces = savedSpaces24;
        host.layout = savedLayout24;
        if (savedHeaderOwner24 === undefined) host.shared.delete("keep.headerOwnerAlive");
        else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner24);
        if (savedPeers24 === undefined) host.shared.delete("keep.daemonPeers");
        else host.shared.set("keep.daemonPeers", savedPeers24);
        if (savedDaemonStatus24 === undefined) host.shared.delete("keep.daemonStatus");
        else host.shared.set("keep.daemonStatus", savedDaemonStatus24);
        if (savedReconnectReq24 === undefined) host.shared.delete("keep.daemonReconnectReq");
        else host.shared.set("keep.daemonReconnectReq", savedReconnectReq24);
        host.shared.set("keep.rpcOutbox", []);
        host.shared.delete("keep.fleetSettings");
        host.shared.delete("keep.localSettingsOverrides");
        if (savedRawSettings24 === undefined) host.shared.delete("keep.settings");
        else host.shared.set("keep.settings", savedRawSettings24);
        core.updateSettings(savedSettings24);
        core.mutateState((d) => {
          Object.assign(d, savedState24);
        });
      }
    }
  });
  test("26: remote FolderBrowser lookahead prefetch cache, 0-RPC filter & render isolation", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { layoutJson, host, mountView, core, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    // 26. Remote FolderBrowser: lookahead prefetch cache hit (0-RPC child/parent nav), 0-RPC local filter,
    // deferred remembered-path persistence, and host modal render isolation from keep.state
    {
      const savedLayout26 = host.layout;
      const savedMachines26 = [...host.machines];
      const savedProps26 = host.props;
      const savedSettings26 = core.getSettings();
      const savedHeaderOwner26 = host.shared.get("keep.headerOwnerAlive");
      const origSharedGet26 = host.shared.get.bind(host.shared);
      const origSharedSet26 = host.shared.set.bind(host.shared);
      const origRpc26 = host.rpcHandler;
      const origWsMock26 = host.wsMockActive;
      let fbSetView = null;
      let fbNpView = null;
      try {
        host.layout = JSON.parse(JSON.stringify(layoutJson));
        host.shared.set("keep.headerOwnerAlive", { at: Date.now() });
        host.machines = [
          { name: null, status: "connected" },
          { name: "mbp", target: "dev@mbp", state: "connected", layout: "ready" },
        ];
        host.wsMockActive = true;
        const dirCalls = [];
        const tree = {
          "/": {
            cwd: "/",
            isGit: false,
            dirs: [{ name: "data", path: "/data", isGit: false }],
            prefetched: {
              "/data": {
                cwd: "/data",
                isGit: false,
                dirs: [{ name: "workspace", path: "/data/workspace", isGit: false }],
                total: 1,
                hasMore: false,
                truncated: false,
                partial: false,
                error: null,
              },
            },
          },
          "/data": {
            cwd: "/data",
            isGit: false,
            dirs: [{ name: "workspace", path: "/data/workspace", isGit: false }],
            prefetched: {
              "/data/workspace": {
                cwd: "/data/workspace",
                isGit: false,
                dirs: [
                  { name: "projects", path: "/data/workspace/projects", isGit: false },
                  { name: "rust", path: "/data/workspace/rust", isGit: true },
                ],
                total: 2,
                hasMore: false,
                truncated: false,
                partial: false,
                error: null,
              },
            },
          },
          "/data/workspace": {
            cwd: "/data/workspace",
            isGit: false,
            dirs: [
              { name: "projects", path: "/data/workspace/projects", isGit: false },
              { name: "rust", path: "/data/workspace/rust", isGit: true },
            ],
            prefetched: {
              "/data/workspace/projects": {
                cwd: "/data/workspace/projects",
                isGit: false,
                dirs: [{ name: "herdr-keep", path: "/data/workspace/projects/herdr-keep", isGit: true }],
                total: 1,
                hasMore: false,
                truncated: false,
                partial: false,
                error: null,
              },
            },
          },
        };
        host.rpcHandler = async (method, params) => {
          if (method === "fs.dirs") {
            dirCalls.push({
              path: params.path,
              query: params.query || "",
              prefetchChildren: Boolean(params.prefetch_children ?? params.prefetchChildren),
            });
            const entry = tree[params.path] || { cwd: params.path, isGit: false, dirs: [], prefetched: null };
            const q = String(params.query || "").toLowerCase();
            const filtered = q ? entry.dirs.filter((d) => d.name.toLowerCase().includes(q)) : entry.dirs;
            return {
              cwd: entry.cwd,
              isGit: entry.isGit,
              dirs: filtered,
              total: filtered.length,
              hasMore: false,
              truncated: false,
              partial: false,
              error: null,
              prefetched: params.prefetch_children && !q ? entry.prefetched || null : null,
            };
          }
          if (method === "env.probe_agents") return { agents: [], home: "/home/dev" };
          return {};
        };

        const settingsWrites = [];
        let stateReadsDuringRender = 0;
        let countingStateReads = false;
        host.shared.get = (k) => {
          if (countingStateReads && k === "keep.state") stateReadsDuringRender++;
          return origSharedGet26(k);
        };
        host.shared.set = (k, v) => {
          if (k === "keep.settings") settingsWrites.push(v);
          return origSharedSet26(k, v);
        };

        const { view: setV, cx: setCx } = mountView("keep-settings");
        fbSetView = setV;
        await flushAsync();
        setV.browsingLoc = { key: "projectsBaseDir", inputRef: setV.projectsDirInput, title: "Projects" };
        setV.browser.open("mbp", "/", setCx);
        await flushAsync();

        // 1. Render isolation while keep-settings browser is active
        countingStateReads = true;
        setV.render(setCx);
        countingStateReads = false;
        assert.equal(
          stateReadsDuringRender,
          0,
          "26: KeepSettings.render skips shared('keep.state') completely while folder browser is open"
        );

        assert.equal(dirCalls.length, 1, "26: initial open issues exactly 1 fs.dirs RPC with prefetch_children");
        assert.equal(dirCalls[0].prefetchChildren, true);
        settingsWrites.length = 0;

        // 2. Navigate to prefetched child /data -> immediate synchronous update (0 blocking wait)
        const navDataP = setV.browser.navigate("/data", setCx);
        assert.equal(setV.browser.cwd, "/data", "26: prefetched child /data displays synchronously");
        assert.equal(setV.browser.dirs[0]?.name, "workspace");
        assert.equal(settingsWrites.length, 0, "26: intermediate navigate does not write keep.settings");
        await navDataP;
        await flushAsync();

        // Background revalidation fetched /data with prefetch_children -> /data/workspace is now cached too
        const navWsP = setV.browser.navigate("/data/workspace", setCx);
        assert.equal(
          setV.browser.cwd,
          "/data/workspace",
          "26: lookahead-prefetched /data/workspace displays synchronously"
        );
        assert.equal(setV.browser.dirs.length, 2);
        assert.equal(settingsWrites.length, 0, "26: still zero keep.settings writes during drilldown");
        await navWsP;
        await flushAsync();

        // 3. Local instant filtering on complete directory issues 0 RPCs
        const callsBeforeFilter = dirCalls.length;
        setV.browser.filterInput.set_value("rust");
        setV.browser.filterInput.emit("change", {}, setCx);
        assert.equal(setV.browser.dirs.length, 1, "26: local instant filter narrows dirs synchronously");
        assert.equal(setV.browser.dirs[0]?.name, "rust");
        nodeHandler(setV.render(setCx), "action_keep_popup_escape")({}, setCx);
        assert.ok(setV.browsingLoc, "Clearing the current filter keeps the folder browser open");
        assert.equal(setV.browser.dirs.length, 2, "26: local clearFilter restores dirs synchronously");
        await flushAsync();
        assert.equal(dirCalls.length, callsBeforeFilter, "26: complete-dir filter & clear issue 0 remote RPCs");

        // 4. Parent navigation (fb-up -> /data) hits cache immediately with 0 extra RPC when recent
        const callsBeforeUp = dirCalls.length;
        clickElement(setV.render(setCx), "fb-up");
        assert.equal(setV.browser.cwd, "/data", "26: fb-up switches synchronously via cache");
        await flushAsync();
        assert.equal(dirCalls.length, callsBeforeUp, "26: recent parent directory fb-up issues 0 extra RPCs");

        // 5. Commit remembered path only once on select
        clickElement(setV.render(setCx), "fb-select");
        await flushAsync();
        assert.equal(
          core.getRememberedBrowsePath("mbp"),
          "/data",
          "26: fb-select commits final remembered browse path once"
        );

        // 6. KeepNewProject browser mode also skips shared('keep.state') during render
        const { view: npB, cx: npBCx } = mountView("keep-new-project", { machine: "mbp", openBrowser: true });
        fbNpView = npB;
        await flushAsync();
        countingStateReads = true;
        npB.render(npBCx);
        countingStateReads = false;
        assert.equal(
          stateReadsDuringRender,
          0,
          "26: KeepNewProject.render skips shared('keep.state') completely while folder browser is open"
        );
        clickElement(npB.render(npBCx), "fb-close");
        await flushAsync();

        console.log(
          "PASS (26): Remote FolderBrowser lookahead prefetch cache, 0-RPC local filter, deferred settings commit & render isolation"
        );
      } finally {
        fbSetView?.close?.();
        fbNpView?.close?.();
        host.shared.get = origSharedGet26;
        host.shared.set = origSharedSet26;
        host.rpcHandler = origRpc26;
        host.wsMockActive = origWsMock26;
        host.layout = savedLayout26;
        host.machines = savedMachines26;
        host.props = savedProps26;
        if (savedHeaderOwner26 === undefined) host.shared.delete("keep.headerOwnerAlive");
        else host.shared.set("keep.headerOwnerAlive", savedHeaderOwner26);
        core.updateSettings(savedSettings26);
      }
    }
  });

  test("27: settings search across tabs (EN/KO), result navigation, folds, keyboard & 640px", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, mountView, core, collectIds, collectText, findById, clickElement, pressKey, flushAsync } = drv;
    drv.seedWorkspace();
    core.updateSettings({ ...core.DEFAULT_SETTINGS });
    const { view, cx } = mountView("keep-settings", { tab: "display" });
    const overlayId = host.props.overlay;
    const render = () => view.render(cx);
    const search = (q) => {
      view.searchInput.set_value(q);
      return render();
    };
    const text = (tree) => collectText(tree).join("\n");
    try {
      await flushAsync();

      // The field is in the dialog head on every tab.
      for (const tab of ["display", "automation", "storage", "system"]) {
        clickElement(render(), `set-nav-${tab}`);
        assert.ok(collectIds(render()).includes("set-search"), `27: ${tab} tab shows the search field`);
      }
      clickElement(render(), "set-nav-display");

      // Advanced cards fold to a summary while every value is default; the fold is reversible.
      let tree = render();
      assert.equal(nodeProps(findById(tree, "set-card-visual-density-body").node)?.h, 0, "27: density folded");
      assert.equal(nodeProps(findById(tree, "set-card-terminal-safety-body").node)?.h, 0, "27: safety folded");
      assert.ok(text(tree).includes(core.t("settings.sumAllDefault")), "27: folded card summarises its values");
      assert.ok(collectIds(tree).includes("set-boring"), "27: common sidebar rows stay open");
      clickElement(tree, "set-card-visual-density-toggle");
      assert.notEqual(nodeProps(findById(render(), "set-card-visual-density-body").node)?.h, 0, "27: fold opens");
      const density = () => [core.getSettings().uxCompactRows, core.getSettings().uxCompactShelfRows];
      assert.deepEqual(density(), [false, true]);
      clickElement(render(), "set-ux-cmp-shelf");
      assert.deepEqual(density(), [false, false]);
      clickElement(render(), "set-ux-cmp");
      assert.deepEqual(density(), [true, false]);
      clickElement(render(), "set-ux-cmp-shelf-reset");
      assert.deepEqual(density(), [true, true]);
      clickElement(render(), "set-ux-cmp-reset");
      assert.deepEqual(density(), [false, true]);
      clickElement(render(), "set-card-visual-density-toggle");
      assert.equal(nodeProps(findById(render(), "set-card-visual-density-body").node)?.h, 0, "27: fold closes again");

      // English alias, and a Korean word whatever the UI locale is.
      const matches = text(search("compact"));
      assert.ok(matches.includes(core.t("settings.cmpTitle")));
      assert.ok(matches.includes(core.t("settings.cmpShelfTitle")));
      tree = search("dark");
      assert.ok(collectIds(tree).includes("set-search-result-0"), "27: alias ‘dark’ finds a setting");
      assert.ok(text(tree).includes(core.t("settings.appearanceTitle")), "27: ‘dark’ lists the color theme");
      assert.equal(collectIds(tree).includes("set-body-scroll-display"), false, "27: results replace the tab body");

      tree = search("메모리");
      assert.ok(text(tree).includes(core.t("settings.lcSleepTitle")), "27: Korean query finds a lifecycle setting");
      clickElement(tree, "set-search-result-0");
      assert.equal(view.searchInput.value(), "", "27: opening a result clears the query");
      assert.equal(view.tab, "automation", "27: result opens its tab");
      assert.equal(view._flash, "set-mem-unload", "27: the opened row is marked");
      tree = render();
      assert.ok(collectIds(tree).includes("set-mem-unload-row"), "27: the setting row is on screen");
      // The lifecycle tab edits the Fleet Common scope here (no machine picked), as in test 24.
      const unloadBefore = Boolean(core.getFleetSettings().unloadSettledWhenIdle);
      clickElement(tree, "set-mem-unload");
      assert.equal(Boolean(core.getFleetSettings().unloadSettledWhenIdle), !unloadBefore, "27: the real control works");

      // A setting inside a folded card: Enter opens it, unfolds the card and scrolls it in.
      tree = search("before deleting");
      pressKey(tree, "set-search", "enter");
      assert.equal(view.tab, "display", "27: Enter opens the first result");
      assert.equal(view._flash, "set-cdel", "27: Enter lands on ‘Before deleting’");
      tree = render();
      assert.notEqual(nodeProps(findById(tree, "set-card-terminal-safety-body").node)?.h, 0, "27: its card unfolds");
      assert.ok(view.tabScrolls.display.scrollToCalls.includes(4), "27: the card is scrolled into view");
      const delBefore = core.getSettings().confirmThreadDelete !== false;
      clickElement(tree, "set-cdel");
      assert.equal(core.getSettings().confirmThreadDelete !== false, !delBefore, "27: the unfolded control works");

      // Inner fold on the system tab.
      tree = search("gitignored");
      clickElement(tree, "set-search-result-0");
      assert.equal(view.tab, "system", "27: handoff result opens the system tab");
      assert.equal(view._open["set-ho-adv"], true, "27: the advanced handoff options unfold");
      assert.ok(collectIds(render()).includes("set-ho-gitignored-row"), "27: the gitignored row renders");

      // Keyboard: arrows move and wrap, Esc clears before it closes.
      tree = search("sidebar");
      assert.ok(collectIds(tree).includes("set-search-result-1"), "27: broad query lists several results");
      pressKey(tree, "set-search", "down");
      assert.equal(view._searchSel, 1, "27: ↓ moves down");
      pressKey(render(), "set-search", "up");
      pressKey(render(), "set-search", "up");
      assert.ok(view._searchSel > 1, "27: ↑ from the first result wraps to the last");
      assert.equal(view.searchScroll.scrollToCalls.at(-1), view._searchSel, "27: the selection scrolls into view");
      assert.ok(text(render()).includes(core.t("settings.searchKeys")), "27: wide dialog shows the key hint");
      pressKey(render(), "set-search", "escape");
      assert.equal(view.searchInput.value(), "", "27: Esc in the field clears the query");
      search("sidebar");
      pressKey(render(), "keep-settings-card-wrap", "escape");
      assert.equal(view.searchInput.value(), "", "27: dialog Esc clears a query first");
      assert.equal(host.closedOverlays.includes(overlayId), false, "27: …and keeps the dialog open");

      // Empty state.
      tree = search("zzqx");
      assert.ok(collectIds(tree).includes("set-search-empty"), "27: no match shows the empty state");
      assert.ok(text(tree).includes(core.t("settings.searchEmpty", { q: "zzqx" })), "27: empty state names the query");

      // Picking a tab while searching shows that tab.
      tree = search("sidebar");
      clickElement(tree, "set-nav-storage");
      assert.equal(view.searchInput.value(), "", "27: tab click clears the query");
      assert.ok(collectIds(render()).includes("set-body-scroll-storage"), "27: storage tab is back");

      // 640px window: the field stays, the key hint goes.
      host.gpuiWindow = { viewport_size: () => ({ width: 640, height: 700 }) };
      try {
        tree = search("sidebar");
        assert.ok(collectIds(tree).includes("set-search"), "27: 640px keeps the search field");
        assert.ok(collectIds(tree).includes("set-search-result-0"), "27: 640px lists results");
        assert.equal(text(tree).includes(core.t("settings.searchKeys")), false, "27: 640px drops the key hint");
      } finally {
        host.gpuiWindow = undefined;
      }
      view.searchInput.set_value("");
      console.log("PASS (27): settings search, folds, keyboard & narrow layout");
    } finally {
      view.close?.();
      core.updateSettings({ ...core.DEFAULT_SETTINGS });
    }
  });
});
