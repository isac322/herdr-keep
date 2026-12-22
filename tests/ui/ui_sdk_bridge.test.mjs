import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { JS_ROOT, assertTreeBridgeParity, createUiDriver } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("UI SDK primitives & QA bridge", () => {
  test("26a: default-disabled UI bridge stays completely inert", async () => {
    const drv = createUiDriver({ qaBridge: false, enableUiBridge: false });
    activeDrv = drv;
    drv.host.checking = false;
    drv.host.shared.delete("keep.ui_bridge.enabled");

    const uiBridgeMod = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
      "./keep_client.js": drv.clientMod,
    });
    const uiWithBridge = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
      "./keep_i18n.js": drv.i18nMod,
      "./keep_client.js": drv.clientMod,
      "./keep_ui_sdk.js": drv.uiSdkMod,
      "./keep_ui_bridge.js": uiBridgeMod,
    });

    let defaultNotifies = 0;
    const offScope = uiWithBridge.createViewScope(
      { _modName: "test-off" },
      {
        notify() {
          defaultNotifies++;
        },
      }
    );
    const offRes = uiWithBridge.withFrameSnapshot(() => {
      assert.equal(uiWithBridge.getQaFrameCollector(), null, "26a: _qaFrame is null when disabled");
      return "ok-off";
    }, offScope);
    assert.equal(offRes, "ok-off");
    await drv.flushMicrotasks();
    assert.equal(defaultNotifies, 0, "26a: disabled bridge emits 0 notifications");
    offScope.close();
  });

  test("26b: InMemoryQaTransport covers actionability gates, stale refs, notify fallback & allow parity", async () => {
    const drv = createUiDriver({ qaBridge: false, enableUiBridge: false });
    activeDrv = drv;
    drv.host.checking = false;
    drv.host.shared.delete("keep.ui_bridge.enabled");

    const uiBridgeMod = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
      "./keep_client.js": drv.clientMod,
    });
    const uiWithBridge = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
      "./keep_i18n.js": drv.i18nMod,
      "./keep_client.js": drv.clientMod,
      "./keep_ui_sdk.js": drv.uiSdkMod,
      "./keep_ui_bridge.js": uiBridgeMod,
    });

    const transport = new uiBridgeMod.InMemoryQaTransport();
    let bridgeNotifies = 0;
    let btnClicks = 0;
    let switchState = false;
    let segVal = "a";
    let stepVal = 10;
    let keyPressed = null;
    let btnLabel = "Save";
    let hoverRevealedClicks = 0;
    const inp = new drv.MockInputState({ value: "" });
    const mockCx = {
      notify() {
        bridgeNotifies++;
      },
      spawn() {
        return null;
      },
    };
    const brScope = uiWithBridge.createViewScope({ _modName: "test-bridge" }, mockCx, {
      modName: "test-bridge",
      instanceId: "test-bridge",
      slot: "sidebar",
      qaTransport: transport,
    });

    try {
      await drv.flushAsync();
      assert.ok(bridgeNotifies >= 1, "26b: session attachment triggers initial notify");

      const divFactory = () => new drv.MockElement("div");
      const renderBridgeFrame = () =>
        uiWithBridge.withFrameSnapshot(() => {
          const pal = uiWithBridge.C();
          assert.ok(uiWithBridge.getQaFrameCollector(), "26b: collector active during render");
          uiWithBridge.zedBtn(pal, {
            id: "br-save",
            label: btnLabel,
            onClick: () => {
              btnClicks++;
            },
          });
          uiWithBridge.zedBtn(pal, {
            id: "br-disabled",
            label: "Disabled",
            disabled: true,
            onClick: () => {
              btnClicks += 100;
            },
          });
          uiWithBridge.zedInputBar(pal, {
            id: "br-input",
            input: inp,
            cx: mockCx,
            onKeyDown: (ev) => {
              keyPressed = ev?.key ?? null;
            },
          });
          uiWithBridge.zedSwitch(
            pal,
            "br-switch",
            switchState,
            () => {
              switchState = !switchState;
            },
            { label: "Bridge switch" }
          );
          uiWithBridge.zedSeg(
            pal,
            "br-seg",
            [
              { value: "a", label: "Alpha" },
              { value: "b", label: "Beta" },
            ],
            segVal,
            (v) => {
              segVal = v;
            }
          );
          uiWithBridge.zedStepper(
            pal,
            "br-step",
            String(stepVal),
            () => {
              stepVal--;
            },
            () => {
              stepVal++;
            }
          );
          uiWithBridge.zedInertRegion(true, () => {
            uiWithBridge.zedBtn(pal, { id: "br-inert", label: "Inert", onClick: () => {} });
          });
          uiWithBridge.zedDisclosureBody(false, () => {
            uiWithBridge.zedBtn(pal, { id: "br-collapsed", label: "Collapsed", onClick: () => {} });
          });
          uiWithBridge.zedRailRow(pal, {
            id: "br-row-1",
            onClick: () => {},
          });
          uiWithBridge.zedHoverGroup("br-row-1", () => {
            uiWithBridge.zedInteractive(divFactory(), {
              id: "br-row-action",
              role: "button",
              label: "More",
              requiresHover: true,
              onClick: () => {
                hoverRevealedClicks++;
              },
            });
          });
          uiWithBridge.zedInteractive(divFactory(), {
            id: "br-hidden",
            label: "Hidden",
            visible: false,
            onClick: () => {},
          });
          return true;
        }, brScope);

      renderBridgeFrame();
      const snap1 = await transport.snapshot();
      assert.equal(snap1.treeVersion, 1, "26b: first populated render sets treeVersion=1");
      assert.equal(snap1.renderEpoch, 1, "26b: renderEpoch=1");
      const saveNode = snap1.nodes.find((n) => n.id === "br-save");
      assert.equal(saveNode?.ref, "test-bridge@v1:br-save");
      assert.equal(saveNode?.component, "action", "26b: primitive component metadata exposed");
      const hoverActionNode = snap1.nodes.find((n) => n.id === "br-row-action");
      assert.equal(hoverActionNode?.parentId, "br-row-1", "26b: hover group sets parentId");

      // Unchanged re-render must increment renderEpoch without bumping treeVersion
      renderBridgeFrame();
      const snap1b = await transport.snapshot();
      assert.equal(snap1b.treeVersion, 1, "26b: unchanged frame keeps treeVersion=1");
      assert.equal(snap1b.renderEpoch, 2, "26b: unchanged frame bumps renderEpoch");

      // Query filters
      const qDisabled = await transport.query({ state: "disabled" });
      assert.equal(qDisabled.matches.length, 1);
      assert.equal(qDisabled.matches[0].id, "br-disabled");
      const qInput = await transport.query({ role: "input" });
      assert.equal(qInput.matches[0]?.id, "br-input");

      // Actionability gates + previously untested error codes
      const resInvalidEmpty = await transport.act({ action: "click" });
      assert.equal(resInvalidEmpty.ok, false);
      assert.equal(resInvalidEmpty.error?.code, "INVALID_PARAMS");

      const resInvalidRef = await transport.act({ ref: "malformed", action: "click" });
      assert.equal(resInvalidRef.ok, false);
      assert.equal(resInvalidRef.error?.code, "INVALID_PARAMS");

      const resNotFound = await transport.act({ id: "br-missing-node", action: "click" });
      assert.equal(resNotFound.ok, false);
      assert.equal(resNotFound.error?.code, "NODE_NOT_FOUND");

      const resNotVisible = await transport.act({ id: "br-hidden", action: "click" });
      assert.equal(resNotVisible.ok, false);
      assert.equal(resNotVisible.error?.code, "NODE_NOT_VISIBLE");

      const resUnsupported = await transport.act({ id: "br-save", action: "reorder" });
      assert.equal(resUnsupported.ok, false);
      assert.equal(resUnsupported.error?.code, "UNSUPPORTED_ACTION");

      const resDis = await transport.act({ ref: "test-bridge@v1:br-disabled", action: "click" });
      assert.equal(resDis.ok, false);
      assert.equal(resDis.error?.code, "NODE_DISABLED");

      const resInert = await transport.act({ ref: "test-bridge@v1:br-inert", action: "click" });
      assert.equal(resInert.ok, false);
      assert.equal(resInert.error?.code, "NODE_INERT");

      const resCol = await transport.act({ ref: "test-bridge@v1:br-collapsed", action: "click" });
      assert.equal(resCol.ok, false);
      assert.equal(resCol.error?.code, "NODE_COLLAPSED");

      const resHoverBlocked = await transport.act({ ref: "test-bridge@v1:br-row-action", action: "click" });
      assert.equal(resHoverBlocked.ok, false);
      assert.equal(resHoverBlocked.error?.code, "NOT_VISIBLE_UNTIL_HOVERED");

      const resHover = await transport.act({ ref: "test-bridge@v1:br-row-1", action: "hover" });
      assert.equal(resHover.ok, true);
      const resAfterHover = await transport.act({ ref: "test-bridge@v1:br-row-action", action: "click" });
      assert.equal(resAfterHover.ok, true);
      assert.equal(hoverRevealedClicks, 1);

      // Valid actions on primitives notify view
      const notifiesBeforeClick = bridgeNotifies;
      const resClick = await transport.act({ ref: "test-bridge@v1:br-save", action: "click" });
      assert.equal(resClick.ok, true);
      assert.equal(btnClicks, 1);
      assert.ok(bridgeNotifies > notifiesBeforeClick, "26b: primitive act invokes _notify()");

      const resType = await transport.act({ id: "br-input", action: "type", text: "hello" });
      assert.equal(resType.ok, true);
      assert.equal(inp.value(), "hello");
      await transport.act({ id: "br-input", action: "key", key: "enter" });
      assert.equal(keyPressed, "enter");
      await transport.act({ id: "br-input", action: "clear" });
      assert.equal(inp.value(), "");

      await transport.act({ id: "br-switch", action: "toggle" });
      assert.equal(switchState, true);
      await transport.act({ id: "br-seg-b", action: "select", value: "b" });
      assert.equal(segVal, "b");
      await transport.act({ id: "br-step-plus", action: "click" });
      assert.equal(stepVal, 11);

      // Mutation bumps treeVersion -> old v1 ref rejected unless forceStale=true
      btnLabel = "Save Now";
      renderBridgeFrame();
      const snap2 = await transport.snapshot();
      assert.equal(snap2.treeVersion, 2, "26b: mutated label bumps treeVersion=2");
      const resStale = await transport.act({ ref: "test-bridge@v1:br-save", action: "click" });
      assert.equal(resStale.ok, false);
      assert.equal(resStale.error?.code, "STALE_REF");
      const resForce = await transport.act({
        ref: "test-bridge@v1:br-save",
        action: "click",
        forceStale: true,
      });
      assert.equal(resForce.ok, true);
      assert.equal(btnClicks, 2);

      // Duplicate QA ID detection
      uiWithBridge.withFrameSnapshot(() => {
        const pal = uiWithBridge.C();
        uiWithBridge.zedBtn(pal, { id: "dup-btn", label: "First", onClick: () => {} });
        uiWithBridge.zedBtn(pal, { id: "dup-btn", label: "Second", onClick: () => {} });
        return true;
      }, brScope);
      const dupSnap = await transport.snapshot();
      assert.deepEqual([...(dupSnap.duplicateIds || [])], ["dup-btn"], "26b: duplicate node IDs flagged in snapshot");
      assert.ok(
        transport.events.some((e) => e.kind === "duplicate_id" && e.data?.id === "dup-btn"),
        "26b: duplicate node ID emits duplicate_id telemetry event"
      );

      // Socket-microtask act where cx.notify/cx.spawn throw falls back to timer.after(0, cb, { owner })
      let timerNotifyCount = 0;
      let timerSchedules = 0;
      let pendingTimerCb = null;
      let lastTimerOpts = null;
      const timerView = {};
      const throwingCx = {
        notify() {
          throw new Error("outside host call");
        },
        spawn() {
          throw new Error("outside host call");
        },
        timer: {
          after(ms, cb, opts) {
            assert.equal(ms, 0, "26b: coalesced notify fallback uses 0ms timer");
            timerSchedules++;
            pendingTimerCb = cb;
            lastTimerOpts = opts;
            return { cancel() {} };
          },
        },
      };
      const timerTransport = new uiBridgeMod.InMemoryQaTransport();
      const timerScope = uiWithBridge.createViewScope(timerView, throwingCx, {
        modName: "test-timer-notify",
        instanceId: "test-timer-notify",
        qaTransport: timerTransport,
      });
      try {
        await drv.flushAsync();
        let toggled = false;
        uiWithBridge.withFrameSnapshot(() => {
          uiWithBridge.zedDisclosureHeader(divFactory(), {
            id: "tn-disc",
            label: "State",
            expanded: !toggled,
            onToggle: (c2) => {
              toggled = !toggled;
              c2?.notify?.();
            },
          });
        }, timerScope);
        if (pendingTimerCb) {
          pendingTimerCb({
            notify() {
              timerNotifyCount++;
            },
          });
          pendingTimerCb = null;
        }
        const beforeTimers = timerSchedules;
        const beforeNotifies = timerNotifyCount;
        lastTimerOpts = null;
        await timerTransport.act({ id: "tn-disc", action: "collapse" });
        await timerTransport.act({ id: "tn-disc", action: "expand" });
        assert.equal(timerSchedules, beforeTimers + 1, "26b: coalesce multiple notifies before timer tick");
        assert.strictEqual(lastTimerOpts?.owner, timerView, "26b: timer.after fallback receives { owner: slot.view }");
        assert.ok(typeof pendingTimerCb === "function", "26b: scheduled timer.after(0) notify callback");
        pendingTimerCb({
          notify() {
            timerNotifyCount++;
          },
        });
        assert.equal(timerNotifyCount, beforeNotifies + 1, "26b: cTimer.notify() runs inside GPUI timer callback");
      } finally {
        timerScope.close();
      }

      // Verify GUI callbacks and QA bridge actions dispatch through the same primitive & allow guards (OFF and ON)
      let allowGate = false;
      let parStepVal = 10;
      const counts = { inter: 0, btn: 0, disc: 0, sw: 0, seg: 0, step: 0, confirmHuman: 0, escOnly: 0, keyDown: 0 };
      const pal = uiWithBridge.C();
      const renderParTree = (inBridge = false) =>
        uiWithBridge.withFrameSnapshot(
          () => {
            assert.equal(Boolean(uiWithBridge.getQaFrameCollector()), inBridge);
            const root = divFactory();
            const children = [
              uiWithBridge.zedInteractive(divFactory(), {
                id: "par-inter",
                label: "Par Inter",
                allow: () => allowGate,
                onClick: () => counts.inter++,
              }),
              uiWithBridge.zedBtn(pal, {
                id: "par-btn",
                label: "Par Btn",
                allow: () => allowGate,
                onClick: () => counts.btn++,
              }),
              uiWithBridge.zedDisclosureHeader(divFactory(), {
                id: "par-disc",
                label: "Par Disc",
                expanded: false,
                allow: () => allowGate,
                onToggle: () => counts.disc++,
              }),
              uiWithBridge.zedSwitch(pal, "par-sw", false, () => counts.sw++, {
                label: "Par Switch",
                allow: () => allowGate,
              }),
              uiWithBridge.zedSeg(
                pal,
                "par-seg",
                [
                  { value: "x", label: "X" },
                  { value: "y", label: "Y" },
                ],
                "x",
                () => counts.seg++,
                { allow: (act, p) => allowGate && !(act === "select" && p?.value === "z") }
              ),
              uiWithBridge.zedStepper(
                pal,
                "par-step",
                String(parStepVal),
                () => {
                  throw new Error("should not bypass createStepper onMinus when stepperOpts.onChange is present");
                },
                () => {
                  throw new Error("should not bypass createStepper onPlus when stepperOpts.onChange is present");
                },
                84,
                {
                  value: parStepVal,
                  min: 0,
                  max: 20,
                  step: 2,
                  allow: (act, p, st) => {
                    if (!allowGate) return false;
                    if (act === "step" && Number(p?.delta) > 0 && st.value === 10) return false;
                    return true;
                  },
                  onChange: (nextVal) => {
                    parStepVal = nextVal;
                    counts.step++;
                  },
                }
              ),
              uiWithBridge.zedBtn(pal, {
                id: "par-danger",
                label: "Danger",
                variant: "danger",
                onClick: () => counts.confirmHuman++,
              }),
              uiWithBridge.zedPopupFrame(pal, {
                id: "par-popup",
                onEscape: () => counts.escOnly++,
                onKeyDown: (ev) => {
                  counts.keyDown++;
                  if (ev?.key === "Escape") counts.escOnly++;
                },
                child: divFactory().child("body"),
              }),
            ];
            return children.reduce((acc, ch) => acc.child(ch), root);
          },
          inBridge ? brScope : null
        );

      const offTreeDenied = renderParTree(false);
      drv.clickElement(offTreeDenied, "par-inter");
      drv.clickElement(offTreeDenied, "par-btn");
      drv.clickElement(offTreeDenied, "par-disc");
      drv.clickElement(offTreeDenied, "par-sw");
      drv.clickElement(offTreeDenied, "par-seg-y");
      drv.clickElement(offTreeDenied, "par-step-plus");
      drv.clickElement(offTreeDenied, "par-step-minus");
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg, counts.step],
        [0, 0, 0, 0, 0, 0],
        "26b parity (off): allow=false blocks GPUI clicks on all shared primitive adapters including stepper"
      );

      drv.clickElement(offTreeDenied, "par-danger");
      assert.equal(counts.confirmHuman, 1, "26b parity (off): human click executes confirmRequired button");

      drv.pressKey(offTreeDenied, "par-popup", "Escape");
      assert.equal(counts.keyDown, 1, "26b parity (off): zedPopupFrame keydown invokes onKeyDown once");
      assert.equal(counts.escOnly, 1, "26b parity (off): zedPopupFrame keydown Escape does not double-fire onEscape");

      allowGate = false;
      const onTreeDenied = renderParTree(true);
      drv.clickElement(onTreeDenied, "par-inter");
      drv.clickElement(onTreeDenied, "par-btn");
      drv.clickElement(onTreeDenied, "par-disc");
      drv.clickElement(onTreeDenied, "par-sw");
      drv.clickElement(onTreeDenied, "par-seg-y");
      drv.clickElement(onTreeDenied, "par-step-plus");
      drv.clickElement(onTreeDenied, "par-step-minus");
      for (const actReq of [
        { id: "par-inter", action: "click" },
        { id: "par-btn", action: "click" },
        { id: "par-disc", action: "toggle" },
        { id: "par-sw", action: "toggle" },
        { id: "par-seg", action: "select", value: "y" },
        { id: "par-seg-y", action: "click" },
        { id: "par-step", action: "step", delta: 2 },
        { id: "par-step-plus", action: "click" },
        { id: "par-step-minus", action: "click" },
      ]) {
        const res = await transport.act(actReq);
        assert.equal(res.ok, false, `26b parity (on): bridge denies ${actReq.id} when allow=false`);
        assert.equal(res.error?.code, "ACTION_CANCELLED");
      }
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg, counts.step],
        [0, 0, 0, 0, 0, 0],
        "26b parity (on): allow=false blocks both GPUI and bridge invocations including seg cell & stepper"
      );

      const resConfirmDeny = await transport.act({ id: "par-danger", action: "click" });
      assert.equal(resConfirmDeny.ok, false);
      assert.equal(resConfirmDeny.error?.code, "CONFIRM_REQUIRED");
      drv.clickElement(onTreeDenied, "par-danger");
      assert.equal(counts.confirmHuman, 2, "26b parity (on): human GPUI click bypasses agent-only confirmRequired");

      const resEscBridge = await transport.act({ id: "par-popup", action: "key", key: "Escape" });
      assert.equal(resEscBridge.ok, true);
      assert.equal(counts.escOnly, 3, "26b parity (on): bridge key=Escape triggers onEscape (+onKeyDown)");

      allowGate = true;
      const onTreeAllowed = renderParTree(true);
      drv.clickElement(onTreeAllowed, "par-inter");
      drv.clickElement(onTreeAllowed, "par-btn");
      drv.clickElement(onTreeAllowed, "par-disc");
      drv.clickElement(onTreeAllowed, "par-sw");
      drv.clickElement(onTreeAllowed, "par-seg-y");
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg],
        [1, 1, 1, 1, 1],
        "26b parity: allow=true permits GPUI clicks"
      );
      for (const actReq of [
        { id: "par-inter", action: "click" },
        { id: "par-btn", action: "click" },
        { id: "par-disc", action: "toggle" },
        { id: "par-sw", action: "toggle" },
        { id: "par-seg", action: "select", value: "y" },
      ]) {
        const res = await transport.act(actReq);
        assert.equal(res.ok, true, `26b parity: bridge permits ${actReq.id} when allow=true`);
      }
      assert.deepEqual(
        [counts.inter, counts.btn, counts.disc, counts.sw, counts.seg],
        [2, 2, 2, 2, 2],
        "26b parity: allow=true permits bridge actions"
      );

      parStepVal = 10;
      const onStepTree = renderParTree(true);
      drv.clickElement(onStepTree, "par-step-plus");
      assert.equal(parStepVal, 10, "26b stepper parity: GUI +click honors step allow guard");
      const resStepPlus = await transport.act({ id: "par-step-plus", action: "click" });
      assert.equal(resStepPlus.ok, false);
      assert.equal(resStepPlus.error?.code, "ACTION_CANCELLED");
      const resStepUp = await transport.act({ id: "par-step", action: "step", delta: 2 });
      assert.equal(resStepUp.ok, false);
      assert.equal(resStepUp.error?.code, "ACTION_CANCELLED");
      assert.equal(parStepVal, 10);

      drv.clickElement(onStepTree, "par-step-minus");
      assert.equal(parStepVal, 8, "26b stepper parity: GUI -click steps via createStepper (10 -> 8)");
      const resStepMinus = await transport.act({ id: "par-step-minus", action: "click" });
      assert.equal(resStepMinus.ok, true);
      assert.equal(parStepVal, 6, "26b stepper parity: bridge -click steps via createStepper (8 -> 6)");
      const resStepDown = await transport.act({ id: "par-step", action: "step", delta: -2 });
      assert.equal(resStepDown.ok, true);
      assert.equal(parStepVal, 4, "26b stepper parity: bridge step(-2) steps via createStepper (6 -> 4)");

      drv.clickElement(onStepTree, "par-step-plus");
      assert.equal(parStepVal, 6, "26b stepper parity: GUI +click allowed once value != 10");
    } finally {
      brScope.close();
      inp.release();
    }
  });

  test("KeepClientQaTransport handles ui_register, ui_req/ui_res, UI_BRIDGE_ERROR, ui_state, ui_event & disable", async () => {
    const drv = createUiDriver({ qaBridge: false, enableUiBridge: false });
    activeDrv = drv;
    drv.host.wsMockActive = true;
    const sentFrames = [];
    const clientInstances = [];
    class FakeKeepClient {
      constructor(clientOpts) {
        this.opts = clientOpts;
        this._statusCbs = [];
        this._connected = false;
        this._disconnectedArgs = null;
        clientInstances.push(this);
      }
      onStatus(cb) {
        this._statusCbs.push(cb);
        return () => {
          this._statusCbs = this._statusCbs.filter((fn) => fn !== cb);
        };
      }
      async connect() {
        this._connected = true;
        for (const cb of [...this._statusCbs]) cb({ status: "connected" });
      }
      isConnected() {
        return this._connected;
      }
      async sendFrame(frame) {
        sentFrames.push(frame);
        return true;
      }
      async disconnect(arg) {
        this._disconnectedArgs = arg;
        this._connected = false;
      }
      triggerStatus(st) {
        for (const cb of [...this._statusCbs]) cb(st);
      }
      async triggerServerRequest(msg) {
        await this.opts.onServerRequest(msg);
      }
    }
    const uiBridgeMod = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
      "./keep_client.js": {
        ...drv.clientMod,
        KeepClient: FakeKeepClient,
        getDefaultTimerProvider: () => null,
      },
    });

    const tr = new uiBridgeMod.KeepClientQaTransport({
      session: "sess-1",
      autoReconnect: false,
    });
    const fakeClient = clientInstances[0];
    assert.ok(fakeClient, "KeepClientQaTransport constructs KeepClient");
    const session = new uiBridgeMod.UiBridgeSession({
      instanceId: "inst-ws",
      modName: "keep-sidebar",
      transport: tr,
    });
    await drv.flushMicrotasks();
    assert.ok(
      sentFrames.some((f) => f.type === "ui_register" && f.instanceId === "inst-ws"),
      "KeepClientQaTransport emits ui_register on connect"
    );

    session.beginFrame();
    session.collector.register({
      id: "ws-btn",
      role: "button",
      label: "WS Button",
      actions: ["click"],
      handlers: { onClick: () => {} },
    });
    session.endFrame(1.5);
    assert.ok(
      sentFrames.some((f) => f.type === "ui_state" && f.instanceId === "inst-ws" && f.treeVersion === 1),
      "KeepClientQaTransport emits ui_state on state change"
    );

    session.emitEvent("custom_ping", { ok: true });
    assert.ok(
      sentFrames.some((f) => f.type === "ui_event" && f.kind === "custom_ping"),
      "KeepClientQaTransport emits ui_event"
    );

    // Incoming ui_req -> ui_res (ok)
    await fakeClient.triggerServerRequest({
      id: "req-1",
      method: "ui.instance.snapshot",
      params: {},
    });
    const okRes = sentFrames.find((f) => f.type === "ui_res" && f.id === "req-1");
    assert.equal(okRes?.ok, true);
    assert.equal(okRes?.result?.nodes?.length, 1);

    // Incoming unknown ui_req method -> UI_BRIDGE_ERROR response
    await fakeClient.triggerServerRequest({
      id: "req-err",
      method: "ui.instance.unknown_method",
      params: {},
    });
    const errRes = sentFrames.find((f) => f.type === "ui_res" && f.id === "req-err");
    assert.equal(errRes?.ok, false);
    assert.equal(errRes?.error?.code, "UI_BRIDGE_ERROR");

    // Server ui_bridge_disabled triggers permanent disconnect & disposes further events
    fakeClient.triggerStatus({ status: "error", errorCode: "ui_bridge_disabled" });
    assert.equal(fakeClient._disconnectedArgs?.keepReconnectFalse, true);
    const countBefore = sentFrames.length;
    tr.sendEvent("after_disabled", {});
    assert.equal(sentFrames.length, countBefore, "KeepClientQaTransport stops sending when disconnected");

    session.dispose();
    assert.equal(fakeClient._connected, false);
  });

  test("26c: headless UI SDK primitives & all 13 behaviors unit tests", () => {
    const drv = createUiDriver({ qaBridge: false });
    activeDrv = drv;
    const { uiSdkMod } = drv;
    const userMeta = { source: "user", cx: { notify() {} } };
    const agentMeta = { source: "agent", cx: { notify() {} } };

    // 1. definePrimitive + createAction + confirmRequired + custom allow guard
    let actClicks = 0;
    let allowReject = false;
    const actInst = uiSdkMod.createAction("sdk-act", {
      label: "Run",
      confirmRequired: true,
      allow: (action) => (allowReject && action === "click" ? "Custom blocked" : true),
      onClick: () => {
        actClicks++;
      },
    });
    assert.equal(actInst.component, "action");
    assert.equal(actInst.invoke("click", null, agentMeta).error?.code, "CONFIRM_REQUIRED");
    assert.equal(actInst.invoke("click", null, userMeta).ok, true);
    assert.equal(actInst.invoke("click", null, { ...agentMeta, allowConfirm: true }).ok, true);
    assert.equal(actClicks, 2);
    allowReject = true;
    assert.equal(actInst.invoke("click", null, userMeta).error?.code, "ACTION_CANCELLED");

    // 2. createToggle (toggle / set_checked)
    let togVal = false;
    const togInst = uiSdkMod.createToggle("sdk-tog", {
      checked: togVal,
      onToggle: (next) => {
        togVal = next;
      },
    });
    assert.equal(togInst.invoke("set_checked", { checked: true }, agentMeta).ok, true);
    assert.equal(togVal, true);
    assert.equal(togInst.invoke("toggle", null, userMeta).ok, true);
    assert.equal(togVal, false);

    // 3. createSelection (select + roving key navigation)
    let selVal = "a";
    const selInst = uiSdkMod.createSelection("sdk-sel", {
      options: [
        { key: "a", label: "Alpha" },
        { key: "b", label: "Beta", disabled: true },
        { key: "c", label: "Gamma" },
      ],
      value: selVal,
      onSelect: (v) => {
        selVal = v;
      },
    });
    assert.equal(selInst.api.selectNext(userMeta), true, "26c: roving focus skips disabled item");
    assert.equal(selVal, "c");
    assert.equal(selInst.invoke("select", { value: "a" }, agentMeta).ok, true);
    assert.equal(selVal, "a");
    assert.equal(selInst.invoke("select", { value: "b" }, agentMeta).error?.code, "ITEM_DISABLED");

    // 4. createDisclosure (expand / collapse / toggle / hover)
    let openState = false;
    let discHovered = false;
    const discInst = uiSdkMod.createDisclosure("sdk-disc", {
      label: "Details",
      expanded: openState,
      onHover: (hov) => {
        discHovered = hov;
      },
      onToggle: (next) => {
        openState = next;
      },
    });
    assert.equal(discInst.invoke("expand", null, agentMeta).ok, true);
    assert.equal(openState, true);
    assert.equal(discInst.invoke("collapse", null, agentMeta).ok, true);
    assert.equal(openState, false);
    assert.equal(discInst.invoke("hover", { value: true }, agentMeta).ok, true);
    assert.equal(discHovered, true);

    // 5. createTextField
    let tfVal = "init";
    let tfFocused = false;
    let tfKey = "";
    const tfInst = uiSdkMod.createTextField("sdk-tf", {
      value: tfVal,
      onSetValue: (text, opts) => {
        tfVal = opts.replace ? text : tfVal + text;
      },
      onClear: () => {
        tfVal = "";
      },
      onFocus: () => {
        tfFocused = true;
      },
      onBlur: () => {
        tfFocused = false;
      },
      onKey: (k) => {
        tfKey = k;
      },
    });
    assert.equal(tfInst.invoke("set_value", { value: "abc" }, agentMeta).ok, true);
    assert.equal(tfVal, "abc");
    assert.equal(tfInst.invoke("type", { text: "!" }, agentMeta).ok, true);
    assert.equal(tfVal, "abc!");
    assert.equal(tfInst.invoke("focus", null, agentMeta).ok, true);
    assert.equal(tfFocused, true);
    assert.equal(tfInst.invoke("blur", null, agentMeta).ok, true);
    assert.equal(tfFocused, false);
    assert.equal(tfInst.invoke("key", { key: "enter" }, agentMeta).ok, true);
    assert.equal(tfKey, "enter");

    // 6. createOverlay
    let ovOpen = false;
    const ovInst = uiSdkMod.createOverlay("sdk-ov", {
      open: ovOpen,
      onOpen: () => {
        ovOpen = true;
      },
      onClose: () => {
        ovOpen = false;
      },
      onEscape: () => {
        ovOpen = false;
      },
    });
    assert.equal(ovInst.invoke("open", null, agentMeta).ok, true);
    assert.equal(ovOpen, true);
    assert.equal(ovInst.invoke("dismiss", null, agentMeta).ok, true);
    assert.equal(ovOpen, false);

    // 7. createHoverReveal
    let hovOpen = false;
    const hrInst = uiSdkMod.createHoverReveal("sdk-hr", {
      hovered: hovOpen,
      onHover: (next) => {
        hovOpen = next;
      },
    });
    assert.equal(hrInst.state.hovered, false);
    assert.equal(hrInst.invoke("hover", { value: true }, agentMeta).ok, true);
    assert.equal(hovOpen, true);
    assert.equal(hrInst.state.hovered, true);

    // 8. createVirtualList
    let vlSel = "";
    let vlScrolled = -1;
    const vlInst = uiSdkMod.createVirtualList("sdk-vl", {
      items: [
        { id: "k1", key: "k1", label: "One" },
        { id: "k2", key: "k2", label: "Two" },
      ],
      onSelect: (k) => {
        vlSel = k;
      },
      onScrollTo: (off) => {
        vlScrolled = off;
      },
    });
    assert.equal(vlInst.invoke("select", { value: "k2" }, agentMeta).ok, true);
    assert.equal(vlSel, "k2");
    assert.equal(vlInst.invoke("scroll_to", { value: 1 }, agentMeta).ok, true);
    assert.equal(vlScrolled, 1);

    // 9. createReorder
    let reordered = null;
    const roInst = uiSdkMod.createReorder("sdk-ro", {
      items: [
        { key: "t1", label: "Tab 1" },
        { key: "t2", label: "Tab 2" },
      ],
      onReorder: (fromKey, toKey, after) => {
        reordered = { fromKey, toKey, after };
      },
    });
    assert.equal(roInst.invoke("reorder", { fromKey: "t1", toKey: "t2", after: true }, agentMeta).ok, true);
    assert.deepEqual(reordered, { fromKey: "t1", toKey: "t2", after: true });
    assert.equal(
      roInst.invoke("reorder", { fromKey: "missing", toKey: "t2" }, agentMeta).error?.code,
      "ITEM_NOT_FOUND"
    );

    // 10. createContextMenu
    let cmClosed = 0;
    let cmOpened = 0;
    const cmInst = uiSdkMod.createContextMenu("sdk-cm", {
      open: false,
      onOpen: () => {
        cmOpened++;
      },
      onDismiss: () => {
        cmClosed++;
      },
    });
    assert.equal(cmInst.invoke("open", null, agentMeta).ok, true);
    assert.equal(cmOpened, 1);
    assert.equal(cmInst.invoke("dismiss", null, agentMeta).ok, true);
    assert.equal(cmClosed, 1);

    // 11. createInlineEdit
    let ieVal = "title";
    let ieEditing = false;
    let ieCommitted = false;
    const ieInst = uiSdkMod.createInlineEdit("sdk-ie", {
      value: ieVal,
      editing: ieEditing,
      onBegin: () => {
        ieEditing = true;
      },
      onSetValue: (next) => {
        ieVal = next;
      },
      onCommit: () => {
        ieCommitted = true;
        ieEditing = false;
      },
      onCancel: () => {
        ieEditing = false;
      },
    });
    assert.equal(ieInst.invoke("begin_edit", null, agentMeta).ok, true);
    assert.equal(ieEditing, true);
    assert.equal(ieInst.invoke("set_value", { value: "new title" }, agentMeta).ok, true);
    assert.equal(ieInst.invoke("commit_edit", null, agentMeta).ok, true);
    assert.equal(ieCommitted, true);
    assert.equal(ieVal, "new title");

    // 12. createCodeEditor
    let ceVal = "const x = 1;";
    const ceInst = uiSdkMod.createCodeEditor("sdk-ce", {
      value: ceVal,
      onSetValue: (next) => {
        ceVal = next;
      },
      onClear: () => {
        ceVal = "";
      },
    });
    assert.equal(ceInst.invoke("set_value", { value: "const y = 2;" }, agentMeta).ok, true);
    assert.equal(ceVal, "const y = 2;");

    // 13. createStepper
    let stepN = 5;
    const stInst = uiSdkMod.createStepper("sdk-st", {
      value: stepN,
      min: 0,
      max: 10,
      step: 1,
      onChange: (next) => {
        stepN = next;
      },
    });
    assert.equal(stInst.invoke("step", { delta: -2 }, agentMeta).ok, true);
    assert.equal(stepN, 3);
  });

  test("27b: all 26 mods QA bridge matrix, confirmRequired, revealHover primitive parent & parity", async () => {
    const drv = createUiDriver({ qaBridge: true, enableUiBridge: true });
    activeDrv = drv;
    drv.host.checking = false;
    drv.seedWorkspace();

    const mountQaMod = async (modName, propsObj = {}) => {
      const m = drv.mount(modName, propsObj);
      await drv.flushMicrotasks();
      assert.ok(m.bridge, `27b (${modName}): InMemoryQaTransport connected`);
      return m;
    };
    const assertSnap = async (m, expectedMod, minNodes = 0, checkParity = true) => {
      const frame = m.render();
      const snap = await m.snapshot();
      assert.equal(snap.mod, expectedMod, `27b: snapshot.mod === ${expectedMod}`);
      assert.ok(snap.nodes.length >= minNodes, `27b (${expectedMod}): nodes=${snap.nodes.length} >= ${minNodes}`);
      if (checkParity) assertTreeBridgeParity(frame, snap);
      return snap;
    };

    const mountedMods = new Set();
    const track = async (modName, propsObj = {}) => {
      mountedMods.add(modName);
      return await mountQaMod(modName, propsObj);
    };

    // 1. keep-side-head
    drv.resetLayout({ sideHidden: false, panelHidden: false, panelTab: "diff", bannerHidden: false });
    {
      const m = await track("keep-side-head");
      await assertSnap(m, "keep-side-head", 1);
      assert.equal((await m.act({ id: "side-toggle-btn", action: "click" })).ok, true);
    }

    // 2. keep-panel-head
    {
      const m = await track("keep-panel-head");
      await assertSnap(m, "keep-panel-head", 3);
      assert.equal((await m.act({ id: "ph-tab-files", action: "click" })).ok, true);
    }

    // 3. keep-pane + confirmRequired/revealHover on ph-x-p1
    {
      const m = await track("keep-pane", { pane: "p1" });
      const snap = await assertSnap(m, "keep-pane", 2);
      const closeBtn = snap.nodes.find((n) => n.id === "ph-x-p1");
      assert.ok(closeBtn?.confirmRequired, "27b (keep-pane): ph-x-p1 has confirmRequired");
      assert.ok(closeBtn?.requiresHover, "27b (keep-pane): ph-x-p1 inherits requiresHover");
      const rNoHover = await m.act({ id: "ph-x-p1", action: "click" });
      assert.equal(rNoHover.error?.code, "NOT_VISIBLE_UNTIL_HOVERED");
      const rNoConfirm = await m.act({ id: "ph-x-p1", action: "click", revealHover: true });
      assert.equal(rNoConfirm.error?.code, "CONFIRM_REQUIRED");
      const rAllowed = await m.act({ id: "ph-x-p1", action: "click", revealHover: true, allowConfirm: true });
      assert.equal(rAllowed.ok, true);
    }

    // 4. keep-banner (blocking daemon alert as frameless overlay)
    {
      const prevDs = drv.host.shared.get("keep.daemonStatus");
      drv.host.shared.set("keep.daemonStatus", { status: "disconnected", errorCode: "daemon_offline" });
      const m = await track("keep-banner");
      const snap = await assertSnap(m, "keep-banner", 1);
      const recAct = snap.nodes.find((n) => n.actions.includes("click"));
      assert.ok(recAct, "27b (keep-banner): must expose a clickable blocking banner action");
      assert.equal((await m.act({ id: recAct.id, action: "click" })).ok, true);
      drv.host.shared.set("keep.daemonStatus", prevDs);
    }

    // 4b. keep-statusbar (permanent 26px bottom bar with machine switch, PRs & non-blocking woke × notice)
    {
      drv.core.mutateState((d) => {
        d.sessions.tb1.wake = { seq: 1, origin: { kind: "timer_expired" }, wokeAtMs: drv.now() };
      });
      const m = await track("keep-statusbar");
      const snap = await assertSnap(m, "keep-statusbar", 2);
      const dismissAct = snap.nodes.find((n) => n.id === "sb-notice-dismiss");
      assert.ok(dismissAct, "27b (keep-statusbar): must expose sb-notice-dismiss × icon button");
      assert.equal((await m.act({ id: dismissAct.id, action: "click" })).ok, true);
      drv.core.mutateState((d) => {
        d.sessions.tb1.wake = null;
      });
    }

    // 5. keep-toast
    {
      const m = await track("keep-toast", {
        overlay: "qa-toast-1",
        toast: { id: "qa-t1", title: "Ready", agent: "claude", status: "done" },
      });
      await assertSnap(m, "keep-toast", 1);
      assert.equal((await m.act({ id: "keep-toast", action: "click" })).ok, true);
    }

    // 6. keep-dormant + confirmRequired on dormant-delete
    {
      drv.host.focused = { space: "sp1", tab: "tb3", pane: "p3" };
      const m = await track("keep-dormant");
      const snap = await assertSnap(m, "keep-dormant", 1);
      assert.ok(snap.nodes.some((n) => n.id === "dormant-resume-primary" || n.id === "dormant-resume-keep"));
      assert.equal((await m.act({ id: "dormant-delete", action: "click" })).error?.code, "CONFIRM_REQUIRED");
      assert.equal((await m.act({ id: "dormant-delete", action: "click", allowConfirm: true })).ok, true);
      drv.host.focused = { space: "sp1", tab: "tb1", pane: "p1" };
    }

    // 7. keep-details (disclosure + confirmRequired on live dt-mem)
    {
      drv.resetLayout({ sideHidden: false, panelHidden: false, panelTab: "details", bannerHidden: false });
      const m = await track("keep-details");
      const snap = await assertSnap(m, "keep-details", 2);
      const hdrNode = snap.nodes.find((n) => n.id === "dt-hdr-state");
      assert.equal(hdrNode?.component, "disclosure");
      assert.equal((await m.act({ id: "dt-hdr-state", action: "collapse" })).ok, true);
      assert.equal(m.view.collapsed.state, true);
      m.render();
      assert.equal((await m.act({ id: "dt-hdr-state", action: "expand" })).ok, true);
      assert.equal(m.view.collapsed.state, false);
      m.render();
      const memNode = snap.nodes.find((n) => n.id === "dt-mem");
      assert.ok(memNode?.confirmRequired, "27b (keep-details): dt-mem on live thread requires confirm");
      assert.equal((await m.act({ id: "dt-mem", action: "click" })).error?.code, "CONFIRM_REQUIRED");
      assert.equal((await m.act({ id: "dt-mem", action: "click", allowConfirm: true })).ok, true);
    }

    // 8. keep-subtabs + revealHover primitive parent fix + confirmRequired + 15. keep-file-viewer
    {
      drv.core.mutateState((d) => {
        d.sessions.tb1.children = {
          total: 1,
          working: 1,
          attention: 0,
          failed: 0,
          done: 0,
          idle: 0,
          hasActive: true,
          hasCrossProject: false,
          items: [
            {
              address: "sub-qa-1",
              rootTabId: "tb1",
              name: "Sub A",
              agent: "claude",
              cwd: "/tmp/alpha",
              status: "working",
              termState: "live",
              isUnloaded: false,
            },
          ],
        };
      });
      drv.core.openFileInStage("tb1", {
        path: "/tmp/alpha/README.md",
        name: "README.md",
        machine: null,
        preview: false,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      drv.core.openFileInStage("tb1", {
        path: "/tmp/alpha/index.ts",
        name: "index.ts",
        machine: null,
        preview: false,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      const subM = await track("keep-subtabs");
      const subSnap = await assertSnap(subM, "keep-subtabs", 1, false);
      assert.ok(subSnap.nodes.some((n) => n.id === "subtabs-scroll" && n.component === "reorder-strip"));
      // revealHover on primitive-backed parent row (zedTab) unlocks _hoveredChildAddr & executes detach/kill
      assert.equal(
        (await subM.act({ id: "subtab-detach-0", action: "click" })).error?.code,
        "NOT_VISIBLE_UNTIL_HOVERED"
      );
      drv.host.runs.length = 0;
      const detachOk = await subM.act({ id: "subtab-detach-0", action: "click", revealHover: true });
      assert.equal(detachOk.ok, true);
      assert.ok(
        drv.host.runs.some((r) => r.cmd === "terminal.keep" && r.args?.terminal === "sub-qa-1"),
        "27b (keep-subtabs): revealHover invokes primitive parent hover so _hoveredChildAddr permits detach"
      );
      const killNoConfirm = await subM.act({ id: "subtab-kill-0", action: "click", revealHover: true });
      assert.equal(killNoConfirm.error?.code, "CONFIRM_REQUIRED");
      const killRpcs = [];
      const prevWsSub = drv.host.wsMockActive;
      const prevRpcSub = drv.host.rpcHandler;
      drv.host.wsMockActive = true;
      drv.host.rpcHandler = async (method, params) => {
        killRpcs.push({ method, params });
        return { killed: true };
      };
      try {
        assert.equal(
          (await subM.act({ id: "subtab-kill-0", action: "click", revealHover: true, allowConfirm: true })).ok,
          true
        );
        await drv.flushAsync();
        const stopAsk = drv.host.overlays.at(-1).spec;
        assert.equal(stopAsk.mod, "keep-confirm", "a running sub-agent is stopped only after a question");
        assert.equal(killRpcs.length, 0);
        const { view: stopView, cx: stopCx } = drv.mountView("keep-confirm", { ...stopAsk.props, overlay: "ov-stop" });
        await stopView.confirm(stopCx);
        stopView.close();
        await drv.flushAsync();
        assert.ok(
          killRpcs.some((r) => r.params?.address === "sub-qa-1"),
          "27b (keep-subtabs): confirming the stop sends the kill RPC"
        );
      } finally {
        await drv.core.stopDaemonSync?.({ disconnect: true });
        drv.host.shared.set("keep.headerOwnerAlive", { at: drv.now() });
        drv.host.shared.set("keep.ui_bridge.enabled", true);
        drv.host.rpcHandler = prevRpcSub;
        drv.host.wsMockActive = prevWsSub;
      }
      assert.equal((await subM.act({ id: "subtab-main", action: "click" })).ok, true);

      const fvRight = await track("keep-file-viewer", { slot: "right" });
      const fvBottom = await track("keep-file-viewer", { slot: "bottom" });
      drv.host.props = { slot: "right" };
      const snapR = await assertSnap(fvRight, "keep-file-viewer", 3, false);
      drv.host.props = { slot: "bottom" };
      const snapB = await assertSnap(fvBottom, "keep-file-viewer", 0, false);
      assert.equal(snapR.instanceId, "keep-file-viewer:right");
      assert.equal(snapB.instanceId, "keep-file-viewer:bottom");
      assert.equal(snapR.visible, true);
      assert.equal(snapB.visible, false);
      assert.ok(snapR.nodes.some((n) => n.id === "fv-tabs-strip-right" && n.component === "reorder-strip"));
      drv.host.props = { slot: "right" };
      const reordRes = await fvRight.act({
        id: "fv-tabs-strip-right",
        action: "reorder",
        fromKey: drv.core.fileTabKey("/tmp/alpha/README.md", null),
        toKey: drv.core.fileTabKey("/tmp/alpha/index.ts", null),
        after: true,
      });
      assert.equal(reordRes.ok, true);
      fvRight.render();
      assert.equal((await fvRight.act({ id: "fv-mode-full-right", action: "click" })).ok, true);
      assert.equal(drv.core.getThreadFileStage("tb1").mode, "file_full");
      drv.core.closeAllFileTabs("tb1");
      drv.core.mutateState((d) => {
        d.sessions.tb1.children = {
          total: 0,
          working: 0,
          attention: 0,
          failed: 0,
          done: 0,
          idle: 0,
          hasActive: false,
          hasCrossProject: false,
          items: [],
        };
      });
    }

    // 9. keep-header (+ confirmRequired on hdr-win-close)
    {
      const m = await track("keep-header");
      await assertSnap(m, "keep-header", 2);
      assert.equal((await m.act({ id: "hdr-pin", action: "click" })).ok, true);
      assert.equal((await m.act({ id: "hdr-win-close", action: "click" })).error?.code, "CONFIRM_REQUIRED");
      assert.equal((await m.act({ id: "hdr-win-close", action: "click", allowConfirm: true })).ok, true);
      m.close();
      drv.host.shared.set("keep.headerOwnerAlive", { at: drv.now() });
      drv.host.shared.set("keep.ui_bridge.enabled", true);
    }

    // 10. keep-sidebar + type search query filtering + revealHover on ra-pin-tb1
    {
      const m = await track("keep-sidebar");
      await assertSnap(m, "keep-sidebar", 3, false);
      const pinNoHover = await m.act({ id: "ra-pin-tb1", action: "click" });
      assert.equal(
        pinNoHover.error?.code,
        "NOT_VISIBLE_UNTIL_HOVERED",
        "27b (keep-sidebar): unhovered ra-pin-tb1 gated"
      );
      const pinReveal = await m.act({ id: "ra-pin-tb1", action: "click", revealHover: true });
      assert.equal(pinReveal.ok, true, "27b (keep-sidebar): revealHover executes ra-pin-tb1");
      // Unpin back so tb1 stays in Active shelf for search test below
      m.render();
      assert.equal((await m.act({ id: "ra-pin-tb1", action: "click", revealHover: true })).ok, true);
      const typeRes = await m.act({ id: "sb-search-wrap", action: "type", text: "Active" });
      assert.equal(typeRes.ok, true);
      assert.equal(m.view.search.value(), "Active");
      assert.equal(
        m.view.searchQuery,
        "Active",
        "27b (keep-sidebar): MockInputState set_value fires change so searchQuery updates"
      );
      m.render();
      const filteredSnap = await m.snapshot();
      const visibleRowIds = filteredSnap.nodes.filter((n) => n.id.startsWith("th-")).map((n) => n.id);
      assert.ok(visibleRowIds.includes("th-item-tb1") && !visibleRowIds.includes("th-item-tb2"));
      await m.act({ id: "sb-search-wrap", action: "clear" });
      assert.equal(m.view.search.value(), "");
      assert.equal(m.view.searchQuery, "");
    }

    // 11. keep-project-home
    {
      drv.core.openProjectHome("local::/tmp/alpha");
      const m = await track("keep-project-home");
      const snap = await assertSnap(m, "keep-project-home", 3);
      assert.equal((await m.act({ id: "ph-active-input", action: "type", text: "feat-branch" })).ok, true);
      assert.ok(snap.nodes.some((n) => n.id === "ph-cta-start"));
      drv.core.closeProjectHome();
    }

    // 12. keep-diff
    {
      drv.resetLayout({ sideHidden: false, panelHidden: false, panelTab: "diff", bannerHidden: false });
      const m = await track("keep-diff");
      const loc = m.view.activeLoc();
      m.view.cwd = loc.cwd;
      m.view.machine = loc.on ?? null;
      m.view.statusLines = ["M  src/keep_ui.ts"];
      m.view.files = [
        { path: "", code: "M", adds: 1, dels: 0, maxNo: 1, lines: [{ kind: "+", no: 1, text: "added line" }] },
      ];
      m.view.loadedLocKey = m.view.diffLocKey(loc.cwd, loc.on);
      const snap = await assertSnap(m, "keep-diff", 2, false);
      assert.ok(snap.nodes.some((n) => n.id === "keep-diff-patch"));
      assert.equal((await m.act({ id: "diff-hdr-files", action: "click" })).ok, true);
      assert.equal(m.view.filesFolded, true);
    }

    // 13. keep-files (async spawn controls: files-up, files-refresh, and directory navigation)
    {
      const drvFiles = createUiDriver({ qaBridge: true, enableUiBridge: true });
      mountedMods.add("keep-files");
      const fileRpcCalls = [];
      drvFiles.seedWorkspace();
      drvFiles.resetLayout({ sideHidden: false, panelHidden: false, panelTab: "files", bannerHidden: false });
      drvFiles.host.wsMockActive = true;
      drvFiles.host.rpcHandler = async (method, params) => {
        if (method === "fs.file") {
          return { path: params.path, content: "# README\n", size: 9, isBinary: false, truncated: false, error: null };
        }
        if (method === "fs.files") {
          fileRpcCalls.push(params.path);
          if (params.path === "/tmp") {
            return { cwd: "/tmp", entries: ["alpha/"], total: 1, hasMore: false, partial: false, error: null };
          }
          return {
            cwd: params.path,
            entries: ["README.md", "src/"],
            total: 2,
            hasMore: false,
            partial: false,
            error: null,
          };
        }
        return {};
      };
      try {
        const m = drvFiles.mount("keep-files");
        await drvFiles.flushMicrotasks();
        const loc = m.view.activeLoc();
        m.view.wasVisible = true;
        m.view.cwd = loc.cwd;
        m.view.machine = loc.on ?? null;
        m.view.rootKey = loc.cwd ? `${loc.on || "local"}::${loc.cwd}` : "";
        m.view.entries = ["README.md", "src/"];
        const snap = await assertSnap(m, "keep-files", 1, false);
        assert.ok(snap.nodes.some((n) => n.id === "keep-files-list"));
        assert.equal((await m.act({ id: "keep-files-list", action: "select", value: "README.md" })).ok, true);
        assert.equal((await m.act({ id: "files-up", action: "click" })).ok, true);
        await drvFiles.flushAsync();
        assert.equal(m.view.cwd, "/tmp");
        m.render();
        assert.equal((await m.act({ id: "keep-files-list", action: "select", value: "alpha/" })).ok, true);
        await drvFiles.flushAsync();
        assert.equal(m.view.cwd, "/tmp/alpha");
        m.render();
        const callsBeforeRefresh = fileRpcCalls.length;
        assert.equal((await m.act({ id: "files-refresh", action: "click" })).ok, true);
        await drvFiles.flushAsync();
        assert.ok(fileRpcCalls.length > callsBeforeRefresh);
      } finally {
        await drvFiles.flushAsync();
        drvFiles.dispose({ checkLeaks: true });
      }
    }

    // 14. keep-file-picker
    {
      drv.core.openFileInStage("tb1", {
        path: "/tmp/alpha/a.ts",
        name: "a.ts",
        machine: null,
        preview: true,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      drv.core.openFileInStage("tb1", {
        path: "/tmp/alpha/b.ts",
        name: "b.ts",
        machine: null,
        preview: false,
        switchMode: "split_if_terminal",
        focusFiles: true,
      });
      const m = await track("keep-file-picker", { tabId: "tb1", mode: "stage" });
      await assertSnap(m, "keep-file-picker", 2);
      assert.equal((await m.act({ id: "fp-close-all", action: "click" })).ok, true);
    }

    // 15. keep-handoff
    {
      const m = await track("keep-handoff", { tabId: "tb1" });
      m.render();
      const snap = await assertSnap(m, "keep-handoff", 1);
      if (snap.nodes.some((n) => n.id === "ho-opt-toggle")) {
        const optRes = await m.act({ id: "ho-opt-toggle", action: "click" });
        assert.equal(optRes.ok, true, "27b (keep-handoff): toggle options disclosure");
        assert.equal(m.view.showOptions, true);
      } else {
        const machRes = await m.act({ id: "ho-open-machines", action: "click" });
        assert.equal(machRes.ok, true, "27b (keep-handoff): click ho-open-machines in empty peer state");
      }
    }

    // 16. keep-confirm
    {
      const m = await track("keep-confirm", {
        overlay: "qa-confirm-1",
        destructive: true,
        title: "Delete thread?",
        action: { type: "archive", tabId: "tb4" },
      });
      const snap = await assertSnap(m, "keep-confirm", 3);
      assert.equal(snap.modal, true);
      assert.equal((await m.act({ id: "confirm-ok", action: "click" })).error?.code, "CONFIRM_REQUIRED");
      assert.equal((await m.act({ id: "confirm-ok", action: "click", allowConfirm: true })).ok, true);
    }

    // 17. keep-snooze
    {
      const m = await track("keep-snooze", { tabId: "tb1" });
      await assertSnap(m, "keep-snooze", 2);
      assert.equal((await m.act({ id: "snz-custom-bar", action: "type", text: "20m", replace: true })).ok, true);
      assert.equal(m.view.input.value(), "20m");
    }

    // 18. keep-project-filter
    {
      const m = await track("keep-project-filter");
      await assertSnap(m, "keep-project-filter", 2);
      assert.equal((await m.act({ id: "pf-all", action: "click" })).ok, true);
    }

    // 19. keep-prs
    {
      const m = await track("keep-prs");
      await assertSnap(m, "keep-prs", 4);
      assert.equal((await m.act({ id: "prs-flt-MERGED", action: "click" })).ok, true);
      assert.equal(m.view.filter, "MERGED");
    }

    // 20. keep-context-menu (thread + project confirmRequired + hard nonDanger assert)
    {
      const m = await track("keep-context-menu", { tabId: "tb1", mode: "thread" });
      const snap = await assertSnap(m, "keep-context-menu", 3);
      const delRow = snap.nodes.find((n) => n.id.startsWith("cm-delete-"));
      assert.ok(delRow?.confirmRequired, "27b (keep-context-menu): delete item marks confirmRequired");
      assert.equal((await m.act({ id: delRow.id, action: "click" })).error?.code, "CONFIRM_REQUIRED");
      const nonDanger = snap.nodes.find((n) => n.id.startsWith("cm-pin-"));
      assert.ok(nonDanger, "27b (keep-context-menu): thread menu exposes pin action");
      assert.equal((await m.act({ id: nonDanger.id, action: "click" })).ok, true);

      const mProj = await track("keep-context-menu", {
        mode: "project",
        projectKey: "local::/tmp/alpha",
        overlay: "qa-cm-proj",
      });
      const projSnap = await assertSnap(mProj, "keep-context-menu", 2);
      const projDel = projSnap.nodes.find((n) => n.id.startsWith("cm-remove") || n.confirmRequired);
      assert.ok(projDel?.confirmRequired, "27b (keep-context-menu project): danger item requires confirm");
      assert.equal((await mProj.act({ id: projDel.id, action: "click" })).error?.code, "CONFIRM_REQUIRED");
    }

    // 21. keep-new-project
    {
      const m = await track("keep-new-project");
      await assertSnap(m, "keep-new-project", 3);
      const beforeOpenTab = m.view.openTabNow;
      assert.equal((await m.act({ id: "np-open-tab", action: "click" })).ok, true);
      assert.equal(m.view.openTabNow, !beforeOpenTab);
    }

    // 22. keep-new-thread
    {
      const m = await track("keep-new-thread");
      await assertSnap(m, "keep-new-thread", 3);
      assert.equal((await m.act({ id: "nt-agent-toggle", action: "click" })).ok, true);
      assert.equal(m.view.showAgents, true);
    }

    // 23. keep-settings (switch + stepper + tabs + confirmRequired + keep-required fallback safety)
    {
      const m = await track("keep-settings", { tab: "display" });
      const displaySnap = await assertSnap(m, "keep-settings", 4);
      const swNode = displaySnap.nodes.find((n) => n.id === "set-boring");
      assert.ok(swNode?.label, "27b (keep-settings): zedSwitch carries non-null label");
      assert.equal((await m.act({ id: "set-boring", action: "toggle" })).ok, true);
      assert.equal(drv.core.getSettings().boringSidebarEnabled, true);

      assert.equal((await m.act({ id: "set-nav-automation", action: "click" })).ok, true);
      m.render();
      assert.equal((await m.act({ id: "set-lc-chip-settle", action: "click" })).ok, true);
      m.render();
      assert.equal((await m.act({ id: "set-as-days-plus", action: "click" })).ok, true);

      // set-delete-now lives in the cleanup edge pane; turn on a cleanup rule so it is enabled and test CONFIRM_REQUIRED
      assert.equal((await m.act({ id: "set-lc-chip-cleanup", action: "click" })).ok, true);
      drv.core.updateSettings({
        settledThreadCleanupAction: "delete",
        worktreeCleanup: { mode: "custom", worktreeOnDelete: true },
      });
      m.render();
      const snapStorage = await m.snapshot();
      assert.ok(
        snapStorage.nodes.some((n) => n.id === "set-delete-now"),
        "27b (keep-settings): set-delete-now present"
      );
      const delBlocked = await m.act({ id: "set-delete-now", action: "click" });
      assert.equal(delBlocked.error?.code, "CONFIRM_REQUIRED");

      const savedLayoutRoot = drv.host.layout.root;
      drv.host.layout.root = { type: "pane", children: [] };
      const reqFallback = await track("keep-settings", { overlay: "qa-settings-req" });
      const reqSnap = await assertSnap(reqFallback, "keep-settings", 1);
      assert.ok(reqSnap.nodes.some((n) => n.id.includes("settings-keep-required")));
      drv.host.layout.root = savedLayoutRoot;
    }

    // 26. keep-archive
    {
      const m = await track("keep-archive");
      await assertSnap(m, "keep-archive", 5);
      assert.equal((await m.act({ id: "archive-sort-project", action: "click" })).ok, true);
    }

    assert.equal(mountedMods.size, 26, `27b: covered ${mountedMods.size}/26 mods`);

    // 120-thread warm FFI OFF (<30 gets, 0 sets) & ON snapshot/query perf (<1500ms)
    drv.host.spaces = Array.from({ length: 30 }, (_, pi) => ({
      id: `perf30-sp-${pi}`,
      name: `proj-${pi}`,
      folder: `/tmp/perf30-${pi}`,
      machine: null,
      active: pi === 0,
      tabs: Array.from({ length: 4 }, (_, ti) => ({
        id: `perf30-tb-${pi}-${ti}`,
        index: ti + 1,
        name: `Thread ${pi}-${ti}`,
        named: true,
        active: pi === 0 && ti === 0,
        settled: false,
      })),
    }));
    drv.host.panes = drv.host.spaces.flatMap((sp, pi) =>
      sp.tabs.map((tb, ti) => ({
        pane: `perf30-p-${pi}-${ti}`,
        tab: tb.id,
        terminal: `perf30-term-${pi}-${ti}`,
        status: ti === 1 ? "working" : "idle",
        cwd: sp.folder,
        program: "claude",
      }))
    );
    drv.host.focused = { space: "perf30-sp-0", tab: "perf30-tb-0-0", pane: "perf30-p-0-0" };

    const drvOff = createUiDriver({ qaBridge: false, enableUiBridge: false });
    try {
      drvOff.host.spaces = drv.host.spaces;
      drvOff.host.panes = drv.host.panes;
      drvOff.host.focused = drv.host.focused;
      const sbOffM = drvOff.mount("keep-sidebar");
      sbOffM.render();
      drvOff.host.modelSync = false;
      let getCallsOff = 0;
      let setCallsOff = 0;
      const origGet = drvOff.host.shared.get.bind(drvOff.host.shared);
      const origSet = drvOff.host.shared.set.bind(drvOff.host.shared);
      drvOff.host.shared.get = (k) => {
        getCallsOff++;
        return origGet(k);
      };
      drvOff.host.shared.set = (k, v) => {
        setCallsOff++;
        return origSet(k, v);
      };
      try {
        sbOffM.render();
      } finally {
        drvOff.host.shared.get = origGet;
        drvOff.host.shared.set = origSet;
      }
      assert.ok(getCallsOff < 30, `27b (120-thread OFF): sharedGet=${getCallsOff} < 30`);
      assert.equal(setCallsOff, 0, "27b (120-thread OFF): sharedSet === 0");
    } finally {
      drvOff.dispose({ checkLeaks: true });
    }

    const sbOnM = await track("keep-sidebar");
    const t0 = performance.now();
    sbOnM.render();
    const largeSnap = await sbOnM.snapshot();
    const rowMatches = await sbOnM.query({ role: "row" });
    const elapsedMs = performance.now() - t0;
    assert.equal(largeSnap.mod, "keep-sidebar");
    assert.ok(
      rowMatches.matches.length >= 8 && rowMatches.matches.length < 60,
      `27b (120-thread ON): only rows near the viewport are drawn, rows=${rowMatches.matches.length}`
    );
    assert.ok(elapsedMs < 1500, `27b (120-thread ON): snapshot+query took ${elapsedMs.toFixed(1)}ms < 1500ms`);
  });

  test("28: driver mountReady, seedWorkspace bridge preservation & unwrapTree helpers", async () => {
    const drv = createUiDriver({ qaBridge: true });
    activeDrv = drv;
    drv.seedWorkspace();
    assert.equal(
      drv.host.shared.get("keep.ui_bridge.enabled"),
      true,
      "28: seedWorkspace preserves keep.ui_bridge.enabled when qaBridge/enableUiBridge is true"
    );

    // Unconnected transport / pre-attach snapshot fails loudly with an actionable hint
    const premature = drv.mount("keep-side-head");
    premature.render();
    await assert.rejects(
      () => premature.snapshot(),
      /Call await drv\.mountReady/,
      "28: snapshot() fails loudly when rendered before mountReady/flushMicrotasks"
    );

    const ready = await drv.mountReady("keep-side-head");
    const frame = ready.render();
    const snap = await ready.snapshot();
    assert.ok(snap.renderEpoch >= 1, `28: mountReady snapshot renderEpoch=${snap.renderEpoch} >= 1`);
    assertTreeBridgeParity(frame, snap);

    // Dual-channel helpers unwrap { tree, ... } frames seamlessly
    assert.ok(drv.findById(frame, "side-toggle-btn").node, "28: findById accepts wrapFrame object");
    assert.ok(drv.collectIds(frame).includes("side-toggle-btn"), "28: collectIds accepts wrapFrame object");
    const clickRes = drv.clickElement(frame, "side-toggle-btn");
    assert.ok(clickRes.node, "28: clickElement accepts wrapFrame object");
  });

  test("29: onInputChange non-firing InputState dispatch & UiBridgeSession act spawn context", async () => {
    const drv = createUiDriver({ qaBridge: false, enableUiBridge: false, nonFiringInputs: true });
    activeDrv = drv;
    drv.host.checking = false;

    const uiBridgeMod = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui_bridge.js"), {
      "./keep_client.js": drv.clientMod,
    });
    const uiWithBridge = drv.loadModuleFile(path.join(JS_ROOT, "src", "keep_ui.js"), {
      "./keep_i18n.js": drv.i18nMod,
      "./keep_client.js": drv.clientMod,
      "./keep_ui_sdk.js": drv.uiSdkMod,
      "./keep_ui_bridge.js": uiBridgeMod,
    });

    // 1. Non-firing MockInputState: onInputChange fires once when value changes, skips when next === cur
    const nfInput = new drv.MockInputState({ value: "", emitChangeOnSetValue: false });
    let nfCalls = 0;
    let nfLatest = "";
    assert.equal(
      uiWithBridge.onInputChange(nfInput, (_ev, c2) => {
        nfCalls++;
        nfLatest = nfInput.value();
        c2?.notify?.();
      }),
      true
    );
    // Firing MockInputState: onInputChange does not double-fire
    const fInput = new drv.MockInputState({ value: "", emitChangeOnSetValue: true });
    let fCalls = 0;
    uiWithBridge.onInputChange(fInput, () => {
      fCalls++;
    });

    // Non-extensible native-like InputState: WeakMap tracking does not mutate object
    const sealedInput = Object.preventExtensions(new drv.MockInputState({ value: "", emitChangeOnSetValue: false }));
    let sealedCalls = 0;
    assert.equal(
      uiWithBridge.onInputChange(sealedInput, () => {
        sealedCalls++;
      }),
      true
    );

    const transport = new uiBridgeMod.InMemoryQaTransport();
    let hostNotifyCount = 0;
    let hostTimerCount = 0;
    let hostSleepCount = 0;
    let spawnReturnedUndefinedCalls = 0;
    const mockCx = {
      notify() {},
      spawn(fn) {
        spawnReturnedUndefinedCalls++;
        const hostAsyncCx = {
          notify() {
            hostNotifyCount++;
          },
          timer: {
            after(ms, cb) {
              hostTimerCount++;
              return drv.makeCx().timer.after(ms, cb);
            },
          },
          sleep(ms = 0) {
            hostSleepCount++;
            return Promise.resolve();
          },
        };
        Promise.resolve()
          .then(() => fn(hostAsyncCx))
          .catch(() => {});
        // Return undefined intentionally (matches tests/ui driver cx.spawn)
      },
    };
    let handlerSawTimer = false;
    let handlerSawSleep = false;
    const scope = uiWithBridge.createViewScope({ _modName: "test-act-ctx" }, mockCx, {
      modName: "test-act-ctx",
      instanceId: "test-act-ctx",
      qaTransport: transport,
    });

    try {
      await drv.flushMicrotasks();
      uiWithBridge.withFrameSnapshot(() => {
        const pal = uiWithBridge.C();
        uiWithBridge.zedInputBar(pal, { id: "nf-bar", input: nfInput, cx: mockCx });
        uiWithBridge.zedInputField(pal, fInput, mockCx, { id: "f-field" });
        uiWithBridge.zedInputBar(pal, { id: "sealed-bar", input: sealedInput, cx: mockCx });
        uiWithBridge.zedBtn(pal, {
          id: "ctx-btn",
          label: "Check Host Cx",
          onClick: (_ev, c2) => {
            handlerSawTimer = typeof c2?.timer?.after === "function";
            handlerSawSleep = typeof c2?.sleep === "function";
            c2?.timer?.after?.(0, () => {});
            void c2?.sleep?.(0);
            c2?.notify?.();
          },
        });
        return true;
      }, scope);

      // type -> clear -> clear (no-op) on non-firing InputState
      assert.equal((await transport.act({ id: "nf-bar", action: "type", text: "alpha" })).ok, true);
      assert.equal(nfCalls, 1);
      assert.equal(nfLatest, "alpha");
      // replace with same value -> next === cur -> skipped
      assert.equal((await transport.act({ id: "nf-bar", action: "type", text: "alpha", replace: true })).ok, true);
      assert.equal(nfCalls, 1);
      assert.equal((await transport.act({ id: "nf-bar", action: "clear" })).ok, true);
      assert.equal(nfCalls, 2);
      assert.equal(nfLatest, "");
      // clear when already empty -> next === cur -> skipped
      assert.equal((await transport.act({ id: "nf-bar", action: "clear" })).ok, true);
      assert.equal(nfCalls, 2);

      // firing InputState fires exactly once per change
      assert.equal((await transport.act({ id: "f-field", action: "type", text: "beta" })).ok, true);
      assert.equal(fCalls, 1);
      assert.equal((await transport.act({ id: "f-field", action: "clear" })).ok, true);
      assert.equal(fCalls, 2);

      // frozen InputState fires without mutating object
      assert.equal((await transport.act({ id: "sealed-bar", action: "type", text: "gamma" })).ok, true);
      assert.equal(sealedCalls, 1);

      // UiBridgeSession._handleRequest executes act inside this._spawn and forwards hostCx timer/sleep/notify
      const spawnBefore = spawnReturnedUndefinedCalls;
      assert.equal((await transport.act({ id: "ctx-btn", action: "click" })).ok, true);
      assert.equal(spawnReturnedUndefinedCalls, spawnBefore + 1);
      assert.equal(handlerSawTimer, true);
      assert.equal(handlerSawSleep, true);
      assert.ok(hostTimerCount >= 1);
      assert.ok(hostSleepCount >= 1);
      assert.ok(hostNotifyCount >= 1);
    } finally {
      scope.close();
      nfInput.release();
      fInput.release();
      sealedInput.release();
    }

    // UiBridgeSession with spawn returning null (e.g. closed QaScopeSlot) -> act rejects with VIEW_CLOSED
    const closedSpawnTransport = new uiBridgeMod.InMemoryQaTransport();
    const closedSpawnSession = new uiBridgeMod.UiBridgeSession({
      instanceId: "closed-spawn-test",
      modName: "closed-spawn-test",
      transport: closedSpawnTransport,
      spawn: () => null,
    });
    closedSpawnSession.beginFrame();
    closedSpawnSession.collector.register({
      id: "btn",
      role: "button",
      handlers: { onClick: () => {} },
    });
    closedSpawnSession.endFrame(1);
    await assert.rejects(
      () => closedSpawnTransport.act({ id: "btn", action: "click" }),
      (err) => err?.code === "VIEW_CLOSED"
    );
    closedSpawnSession.dispose();

    // Pending spawned act rejected with VIEW_CLOSED when session disposes before callback runs
    let pendingCallback = null;
    const pendingTransport = new uiBridgeMod.InMemoryQaTransport();
    const pendingSession = new uiBridgeMod.UiBridgeSession({
      instanceId: "pending-dispose-test",
      modName: "pending-dispose-test",
      transport: pendingTransport,
      spawn: (fn) => {
        pendingCallback = fn;
        return { cancel() {} };
      },
    });
    pendingSession.beginFrame();
    pendingSession.collector.register({
      id: "btn",
      role: "button",
      handlers: { onClick: () => {} },
    });
    pendingSession.endFrame(1);
    const pendingAct = pendingTransport.act({ id: "btn", action: "click" });
    pendingSession.dispose();
    await assert.rejects(
      () => pendingAct,
      (err) => err?.code === "VIEW_CLOSED"
    );
    assert.equal(typeof pendingCallback, "function");
  });

  test("30: nullPropsDuringAct & nonFiringInputs mod bridge actions (settings, confirm, context-menu, new-project, snooze)", async () => {
    const drv = createUiDriver({
      qaBridge: true,
      enableUiBridge: true,
      nullPropsDuringAct: true,
      nonFiringInputs: true,
    });
    activeDrv = drv;
    drv.seedWorkspace();

    const setM = await drv.mountReady("keep-settings", { overlay: "br-set-null", tab: "display" });
    setM.render();
    assert.equal((await setM.act({ id: "set-close-btn", action: "click" })).ok, true);
    assert.ok(drv.host.closedOverlays.includes("br-set-null"));

    const cfgM = await drv.mountReady("keep-confirm", {
      overlay: "br-cfg-null",
      destructive: true,
      title: "Delete thread?",
      action: { type: "archive", tabId: "tb4" },
    });
    cfgM.render();
    assert.equal((await cfgM.act({ id: "confirm-ok", action: "click", allowConfirm: true })).ok, true);
    assert.ok(drv.host.closedOverlays.includes("br-cfg-null"));

    const cmM = await drv.mountReady("keep-context-menu", { overlay: "br-cm-null", tabId: "tb1", spaceId: "sp1" });
    cmM.render();
    const cmSnap = await cmM.snapshot();
    const renameNode = cmSnap.nodes.find((n) => n.id.startsWith("cm-rename-"));
    assert.ok(renameNode);
    assert.equal((await cmM.act({ id: renameNode.id, action: "click" })).ok, true);
    assert.equal(cmM.view._threadRenameActive, true);

    const npM = await drv.mountReady("keep-new-project", { overlay: "br-np-nf" });
    npM.render();
    assert.equal((await npM.act({ id: "np-query-bar", action: "type", text: "repo" })).ok, true);
    assert.equal(npM.view.query, "repo");

    const snzM = await drv.mountReady("keep-snooze", { overlay: "br-snz-nf", tabId: "tb1" });
    snzM.render();
    assert.equal((await snzM.act({ id: "snz-custom-bar", action: "type", text: "15m", replace: true })).ok, true);
    assert.equal(snzM.view.customText, "15m");
  });
});
