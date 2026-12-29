import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { createUiDriver, nodeChildren, nodeHandler, nodeProps, nodeTag } from "./driver.mjs";

let activeDrv = null;
afterEach(() => {
  activeDrv?.dispose({ checkLeaks: true });
  activeDrv = null;
});

describe("Files, Diff, Terminal Links, File Viewer & Window Visibility", () => {
  test("Files, Changes and Details follow a sub-agent to its own machine", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, core, mountView, flushAsync, collectIds, collectText, makeCx } = drv;
    drv.seedWorkspace();
    const calls = [];
    const child = (address, extra) => ({ address, cwd: "/srv/x", name: address, termState: "running", ...extra });
    const session = drv.mkSessionView({
      ...core.getState().sessions.tb1,
      children: {
        total: 2,
        items: [child("t2", { machine: "host" }), child("devbox/t7", { machine: "devbox", coreId: "core-dev" })],
      },
    });
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: { "local-1": { machine: null, head_seq: 1, sessions: { tb1: session } } },
          peers: [{ core_id: "core-dev", name: "devbox", target: "devbox", state: "connected" }],
        };
      }
      if (method === "fs.files" || method === "fs.diff") {
        calls.push([method, params.machine ?? null, params.path ?? params.cwd]);
        return method === "fs.files"
          ? { cwd: params.path, entries: ["a.txt"], total: 1, hasMore: false, partial: false }
          : { cwd: params.cwd, repoRoot: params.cwd, statusLines: [], diffLines: [] };
      }
      return {};
    };
    core.startDaemonSync(makeCx());
    for (let i = 0; i < 20 && core.getSessionView("tb1")?.children?.items?.length !== 2; i++) await flushAsync();
    assert.equal(core.getSessionView("tb1")?.children?.items?.length, 2);

    const focus = host.focused;
    for (const [shown, machine] of [
      ["devbox/t7", "devbox"],
      ["t2", null],
    ]) {
      host.focused = { ...focus, shown };
      calls.length = 0;
      for (const panelTab of ["files", "diff"]) {
        drv.resetLayout({ panelHidden: false, panelTab });
        const { view, cx } = mountView(`keep-${panelTab}`);
        view.render(cx);
        await flushAsync();
        view.close();
      }
      assert.deepEqual(calls, [
        ["fs.files", machine, "/srv/x"],
        ["fs.diff", machine, "/srv/x"],
      ]);
    }

    host.focused = { ...focus, shown: "devbox/t7" };
    core.mutateState((d) => {
      d.gitCache[core.locKey("devbox", "/srv/x")] = { isGit: true, isWorktree: false, branch: "on-devbox" };
    });
    host.shared.set("keep.daemonPeers", [{ core_id: "core-dev", name: "devbox", state: "unreachable" }]);
    drv.resetLayout({ panelHidden: false, panelTab: "details" });
    const details = mountView("keep-details");
    const tree = details.view.render(details.cx);
    assert.ok(!collectIds(tree).includes("dt-open-ws"), "a folder on another machine does not open here");
    assert.ok(collectText(tree).some((s) => s.includes("on-devbox")));
    assert.ok(nodeHandler(drv.findById(tree, "dt-mem").node, "click"), "the thread still unloads while devbox is away");
    details.view.close();
    core.stopDaemonSync({ disconnect: true });
  });

  test("Files and Changes never query a namesake of a sub-agent's machine that is unknown here", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, core, mountView, flushAsync, makeCx } = drv;
    drv.seedWorkspace();
    // The peer calls the child's machine "devbox", which is another machine here.
    const child = { address: "devbox/t7", machine: "devbox", coreId: "core-x", cwd: "/srv/x", termState: "running" };
    const session = drv.mkSessionView({ id: "tb1", children: { total: 1, items: [child] } });
    const calls = [];
    const peers = [
      { core_id: "core-p", name: "peer", state: "connected" },
      { core_id: "core-dev", name: "devbox", state: "connected" },
    ];
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "peer.refresh") return { peers: [...peers] };
      if (method === "state.snapshot") {
        return {
          local_core_id: "local-1",
          machines: { "core-p": { machine: "peer", head_seq: 1, sessions: { tb1: session } } },
          peers,
        };
      }
      const path = params.path ?? params.cwd;
      // Every connected peer is asked for its home folder once.
      if (method.startsWith("fs.") && path !== "~") calls.push([method, params.machine ?? null, path]);
      if (method === "fs.files") return { cwd: params.path, entries: ["a.txt"], total: 1 };
      return { cwd: params.cwd, repoRoot: params.cwd, statusLines: [], diffLines: [] };
    };
    core.startDaemonSync(makeCx());
    for (let i = 0; i < 20 && !core.getSessionView("peer/tb1")?.children?.items?.length; i++) await flushAsync();
    host.spaces = [
      {
        id: "peer/sp",
        name: "p",
        machine: "peer",
        folder: "/srv/p",
        active: true,
        tabs: [{ id: "peer/tb1", name: "T", active: true }],
      },
    ];
    host.panes = [{ tab: "peer/tb1", pane: "peer/p1", terminal: "peer/t1", cwd: "/srv/p" }];
    host.focused = { space: "peer/sp", tab: "peer/tb1", pane: "peer/p1" };

    const show = async (panelTab) => {
      drv.resetLayout({ panelHidden: false, panelTab });
      const { view, cx } = mountView(`keep-${panelTab}`);
      view.render(cx);
      await flushAsync();
      const tree = view.render(cx);
      view.close();
      return tree;
    };
    const queried = async () => {
      calls.length = 0;
      for (const panelTab of ["files", "diff"]) await show(panelTab);
      return calls;
    };
    const at = (machine, path) => [
      ["fs.files", machine, path],
      ["fs.diff", machine, path],
    ];
    const [unresolved] = core.resolveSubtabChildren("peer/tb1");
    assert.equal(core.showSubAgent("peer/tb1", unresolved.address), false);
    assert.equal(core.getUi().toast?.message, core.t("common.unresolvedMachineHint"));
    assert.ok(!host.runs.some((r) => r.cmd === "terminal.show"));
    assert.deepEqual(await queried(), at("peer", "/srv/p"), "the panels stay on the thread");

    peers.push({ core_id: "core-x", name: "box-x", state: "connected" });
    await core.refreshDaemonPeers();
    const [resolved] = core.resolveSubtabChildren("peer/tb1");
    assert.equal(core.showSubAgent("peer/tb1", resolved.address), true);
    host.focused = { ...host.focused, shown: host.runs.at(-1).args.terminal };
    assert.deepEqual(await queried(), at("box-x", "/srv/x"));

    // The machine leaves while its sub-agent is on screen.
    peers.pop();
    await core.refreshDaemonPeers();
    assert.equal(core.resolveSubtabChildren("peer/tb1")[0].machine, core.UNRESOLVED_MACHINE);
    host.terminals = [{ address: "box-x/t7", machine: "box-x", cwd: "/srv/x" }];
    assert.deepEqual(await queried(), at("box-x", "/srv/x"), "the host still names the shown terminal's machine");
    host.terminals = [];
    assert.deepEqual(await queried(), at("peer", "/srv/p"), "without its record the panels return to the thread");
    core.stopDaemonSync({ disconnect: true });
  });

  test("3-(7): keep-diff & #24 QA-01..QA-08 async state/race invariants", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      stats,
      host,
      resetLayout,
      mountView,
      core,
      collectIds,
      collectText,
      collectTooltips,
      clickElement,
      flushAsync,
    } = drv;
    // The Changes header shows the folder name; its full path is the location tooltip.
    const withLoc = (tree) => [...collectText(tree), collectTooltips(tree).get("diff-loc") ?? ""].join("\n");
    drv.seedWorkspace();
    // --- (7) keep-diff: async daemon RPC refresh, section toggle, virtual list, stopWatch on hidden ---
    {
      const diffCalls = [];
      core.stopDaemonSync({ disconnect: true });
      core.clearToast();
      await flushAsync();
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "fs.diff") {
          diffCalls.push(params);
          return {
            cwd: params.cwd,
            repoRoot: "/tmp/alpha",
            statusLines: [" M src/app.js", "A  src/staged.js"],
            diffLines: [
              { kind: "meta", text: "diff --git a/x b/x" },
              { kind: "hunk", text: "@@ -1 +1 @@" },
              { kind: "del", text: "-old" },
              { kind: "add", text: "+new" },
            ],
          };
        }
        return {};
      };
      try {
        const { view, cx } = mountView("keep-diff");
        let tree = view.render(cx);
        await flushAsync();
        assert.ok(
          diffCalls.some((p) => p.cwd === "/tmp/alpha"),
          "keep-diff queries fs.diff RPC via herdr-keepd"
        );
        tree = view.render(cx);
        assert.ok(collectIds(tree).includes("diff-hdr-files"));
        clickElement(tree, "diff-hdr-files");
        clickElement(tree, "diff-refresh");
        await flushAsync();
        resetLayout({ panelHidden: true });
        assert.deepEqual(collectIds(view.render(cx)), [], "keep-diff hidden fast-path stops watcher");
        resetLayout({ panelHidden: false });

        // Unborn HEAD / combined staged + unstaged response returned from fs.diff RPC
        host.rpcHandler = async (method, params) => {
          if (method === "fs.diff") {
            return {
              cwd: params.cwd,
              repoRoot: "/tmp/alpha",
              statusLines: ["A  staged.ts", " M unstaged.ts"],
              diffLines: [
                { kind: "meta", text: "diff --git a/staged.ts b/staged.ts" },
                { kind: "add", text: "+const s = 1;" },
                { kind: "meta", text: "diff --git a/unstaged.ts b/unstaged.ts" },
                { kind: "add", text: "+const u = 2;" },
              ],
            };
          }
          return {};
        };
        const { view: dfFbView, cx: dfFbCx } = mountView("keep-diff");
        dfFbView.render(dfFbCx);
        await flushAsync();
        const dfFbText = collectText(dfFbView.render(dfFbCx)).join("\n");
        assert.ok(
          dfFbText.includes("staged.ts") && dfFbText.includes("unstaged.ts"),
          "keep-diff renders staged + unstaged diffs from fs.diff RPC"
        );
        view.close?.();
        dfFbView.close?.();

        // Regression suite for #24: path/machine/null switches clear previous rows & show loading immediately
        {
          const savedSpaces24 = host.spaces;
          const savedPanes24 = host.panes;
          const savedTerms24 = host.terminals;
          const savedAgents24 = host.agents;
          const savedFocused24 = host.focused;
          const savedChecking24 = host.checking;
          const pendingByCwd = new Map();
          const setDeferred = (cwdKey) => {
            let resFn;
            const p = new Promise((r) => {
              resFn = r;
            });
            pendingByCwd.set(cwdKey, { promise: p, resolve: resFn });
            return resFn;
          };
          host.rpcHandler = async (method, params) => {
            if (method === "fs.diff") {
              const k = `${params.machine || params.target_core || "local"}::${params.cwd}`;
              if (pendingByCwd.has(k)) {
                const entry = pendingByCwd.get(k);
                pendingByCwd.delete(k);
                return await entry.promise;
              }
              if (params.cwd === "/tmp/alpha") {
                return {
                  cwd: "/tmp/alpha",
                  repoRoot: "/tmp/alpha",
                  statusLines: [" M alpha-only.txt"],
                  diffLines: [{ kind: "+", text: "+ALPHA_SENTINEL" }],
                  truncated: true,
                };
              }
              if (params.cwd === "/tmp/alpha-wt") {
                return {
                  cwd: "/tmp/alpha-wt",
                  repoRoot: "/tmp/alpha-wt",
                  statusLines: [" M wt-only.txt"],
                  diffLines: [{ kind: "+", text: "+WT_SENTINEL" }],
                  truncated: false,
                };
              }
              return { cwd: params.cwd, repoRoot: params.cwd, statusLines: [], diffLines: [], truncated: false };
            }
            return {};
          };

          const { view: v24, cx: cx24 } = mountView("keep-diff");
          try {
            // QA-02a: initial mount Frame 0 shows loading and never flashes diff.clean
            const resolveAlphaInit = setDeferred("local::/tmp/alpha");
            const frame0Txt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              frame0Txt.includes(core.t("diff.loading")),
              "QA-02: Frame 0 shows diff.loading before refresh runs"
            );
            assert.ok(!frame0Txt.includes(core.t("diff.clean")), "QA-02: Frame 0 must not flash diff.clean");
            await flushAsync();
            const midInitTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              midInitTxt.includes(core.t("diff.loading")),
              "QA-02: still loading while initial fs.diff is pending"
            );
            resolveAlphaInit({
              cwd: "/tmp/alpha",
              repoRoot: "/tmp/alpha",
              statusLines: [" M alpha-only.txt"],
              diffLines: [{ kind: "+", text: "+ALPHA_SENTINEL" }],
              truncated: true,
            });
            await flushAsync();
            const loadedATxt = withLoc(v24.render(cx24));
            assert.ok(
              loadedATxt.includes("/tmp/alpha") &&
                loadedATxt.includes("alpha-only.txt") &&
                loadedATxt.includes("ALPHA_SENTINEL") &&
                loadedATxt.includes(core.t("diff.truncatedNotice")),
              "QA-01 setup: Path A diff + truncated notice loaded"
            );

            // QA-01: Path A -> Path B clears old rows/truncated immediately on Frame 0 and mid-flight
            host.spaces = [
              ...savedSpaces24,
              {
                id: "sp-wt",
                name: "alpha-wt",
                folder: "/tmp/alpha-wt",
                machine: null,
                active: true,
                tabs: [{ id: "tb-wt", index: 1, name: "WT", named: true, active: true, settled: false }],
              },
            ];
            host.panes = [
              ...savedPanes24,
              {
                pane: "p-wt",
                tab: "tb-wt",
                terminal: "term-wt",
                status: "idle",
                cwd: "/tmp/alpha-wt",
                program: "claude",
              },
            ];
            host.terminals = [...savedTerms24, { address: "term-wt", status: "idle", turn: 1 }];
            host.agents = [...savedAgents24, { address: "term-wt", status: "idle" }];
            host.focused = { space: "sp-wt", tab: "tb-wt", pane: "p-wt" };

            const resolveWt = setDeferred("local::/tmp/alpha-wt");
            const bFrame0Tree = v24.render(cx24);
            const bFrame0Txt = withLoc(bFrame0Tree);
            assert.ok(bFrame0Txt.includes("/tmp/alpha-wt"), "QA-01: Frame 0 header switches to Path B");
            assert.ok(bFrame0Txt.includes(core.t("diff.loading")), "QA-01: Frame 0 shows diff.loading on path switch");
            assert.ok(
              !bFrame0Txt.includes("alpha-only.txt") &&
                !bFrame0Txt.includes("ALPHA_SENTINEL") &&
                !bFrame0Txt.includes(core.t("diff.truncatedNotice")) &&
                !bFrame0Txt.includes(core.t("diff.clean")) &&
                !collectIds(bFrame0Tree).includes("diff-hdr-files"),
              "QA-01: Frame 0 must not render previous path rows or truncated banner"
            );
            await flushAsync();
            const bInFlightTree = v24.render(cx24);
            const bInFlightTxt = withLoc(bInFlightTree);
            assert.ok(
              bInFlightTxt.includes("/tmp/alpha-wt") &&
                bInFlightTxt.includes(core.t("diff.loading")) &&
                !bInFlightTxt.includes("alpha-only.txt") &&
                !bInFlightTxt.includes("ALPHA_SENTINEL") &&
                !bInFlightTxt.includes(core.t("diff.truncatedNotice")) &&
                !bInFlightTxt.includes(core.t("diff.clean")),
              "QA-01: In-flight Path B shows diff.loading and zero Path A rows"
            );
            resolveWt({
              cwd: "/tmp/alpha-wt",
              repoRoot: "/tmp/alpha-wt",
              statusLines: [" M wt-only.txt"],
              diffLines: [{ kind: "+", text: "+WT_SENTINEL" }],
              truncated: false,
            });
            await flushAsync();
            const bLoadedTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              bLoadedTxt.includes("wt-only.txt") &&
                bLoadedTxt.includes("WT_SENTINEL") &&
                !bLoadedTxt.includes("alpha-only.txt") &&
                !bLoadedTxt.includes(core.t("diff.loading")),
              "QA-01: Path B diff renders cleanly after resolve"
            );

            // QA-08 (Healthy control): same-location refresh keeps existing rows visible (no loading flash)
            const resolveWtRefresh = setDeferred("local::/tmp/alpha-wt");
            clickElement(v24.render(cx24), "diff-refresh");
            await flushAsync();
            const sameLocInFlightTree = v24.render(cx24);
            const sameLocInFlightTxt = collectText(sameLocInFlightTree).join("\n");
            assert.ok(
              sameLocInFlightTxt.includes("wt-only.txt") &&
                sameLocInFlightTxt.includes("WT_SENTINEL") &&
                !sameLocInFlightTxt.includes(core.t("diff.loading")) &&
                collectIds(sameLocInFlightTree).includes("keep-diff-patch"),
              "QA-08: same-location refresh preserves existing rows without diff.loading flash"
            );
            resolveWtRefresh({
              cwd: "/tmp/alpha-wt",
              repoRoot: "/tmp/alpha-wt",
              statusLines: [" M wt-v2.txt"],
              diffLines: [{ kind: "+", text: "+WT_V2" }],
              truncated: false,
            });
            await flushAsync();
            const sameLocDoneTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              sameLocDoneTxt.includes("wt-v2.txt") && sameLocDoneTxt.includes("WT_V2"),
              "QA-08: same-location refresh updates diff on resolve"
            );

            // QA-03: cwd -> null clears rows, error, truncated, and stops watcher without diff.loading or diff.clean
            const preNullCancel = stats.watchCanceled;
            host.spaces = [
              {
                id: "sp-empty",
                name: "No project",
                folder: "",
                machine: null,
                active: true,
                tabs: [{ id: "tb-empty", index: 1, name: "Scratch", named: true, active: true, settled: false }],
              },
            ];
            host.panes = [{ pane: "p-empty", tab: "tb-empty", terminal: "term-empty", status: "idle", cwd: "" }];
            host.terminals = [{ address: "term-empty", status: "idle", turn: 1 }];
            host.agents = [{ address: "term-empty", status: "idle" }];
            host.focused = { space: "sp-empty", tab: "tb-empty", pane: "p-empty" };
            const nullFrame0Txt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              nullFrame0Txt.includes(core.t("diff.noWorkspace")) &&
                !nullFrame0Txt.includes("wt-v2.txt") &&
                !nullFrame0Txt.includes(core.t("diff.loading")) &&
                !nullFrame0Txt.includes(core.t("diff.clean")),
              "QA-03: cwd -> null clears rows immediately on Frame 0"
            );
            assert.ok(stats.watchCanceled > preNullCancel, "QA-03: cwd -> null stops previous watcher");
            await flushAsync();
            const nullPostTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              nullPostTxt.includes(core.t("diff.noWorkspace")) &&
                !nullPostTxt.includes(core.t("diff.loading")) &&
                !nullPostTxt.includes(core.t("diff.clean")),
              "QA-03: cwd -> null does not show diff.loading or diff.clean after refresh"
            );

            // QA-04: Error on Path A -> switch to Path B clears error; Error -> Retry on Path A shows diff.loading
            host.spaces = [
              {
                id: "sp-err",
                name: "err",
                folder: "/tmp/err-repo",
                machine: null,
                active: true,
                tabs: [{ id: "tb-err", index: 1, name: "Err", named: true, active: true, settled: false }],
              },
              {
                id: "sp-ok",
                name: "ok",
                folder: "/tmp/ok-repo",
                machine: null,
                active: false,
                tabs: [{ id: "tb-ok", index: 1, name: "Ok", named: true, active: true, settled: false }],
              },
            ];
            host.panes = [
              { pane: "p-err", tab: "tb-err", terminal: "term-err", status: "idle", cwd: "/tmp/err-repo" },
              { pane: "p-ok", tab: "tb-ok", terminal: "term-ok", status: "idle", cwd: "/tmp/ok-repo" },
            ];
            host.terminals = [
              { address: "term-err", status: "idle", turn: 1 },
              { address: "term-ok", status: "idle", turn: 1 },
            ];
            host.agents = [
              { address: "term-err", status: "idle" },
              { address: "term-ok", status: "idle" },
            ];
            host.focused = { space: "sp-err", tab: "tb-err", pane: "p-err" };
            const resolveErrA = setDeferred("local::/tmp/err-repo");
            v24.render(cx24);
            await flushAsync();
            resolveErrA({
              cwd: "/tmp/err-repo",
              repoRoot: null,
              statusLines: [],
              diffLines: [],
              error: "git failed on A",
            });
            await flushAsync();
            const errATxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(errATxt.includes("git failed on A"), "QA-04: error banner shown for errored repo");

            // Retry on errored Path A shows diff.loading (not error, not diff.clean) while in flight
            const resolveRetryA = setDeferred("local::/tmp/err-repo");
            clickElement(v24.render(cx24), "diff-retry");
            await flushAsync();
            const retryInFlightTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              retryInFlightTxt.includes(core.t("diff.loading")) &&
                !retryInFlightTxt.includes("git failed on A") &&
                !retryInFlightTxt.includes(core.t("diff.clean")),
              "QA-04: retrying errored location shows diff.loading while pending"
            );
            resolveRetryA({
              cwd: "/tmp/err-repo",
              repoRoot: null,
              statusLines: [],
              diffLines: [],
              error: "git failed on A",
            });
            await flushAsync();
            assert.ok(collectText(v24.render(cx24)).join("\n").includes("git failed on A"));

            // Switch from errored A -> pending B clears error immediately
            host.focused = { space: "sp-ok", tab: "tb-ok", pane: "p-ok" };
            const resolveOkB = setDeferred("local::/tmp/ok-repo");
            const okFrame0Txt = withLoc(v24.render(cx24));
            assert.ok(
              okFrame0Txt.includes("/tmp/ok-repo") &&
                okFrame0Txt.includes(core.t("diff.loading")) &&
                !okFrame0Txt.includes("git failed on A") &&
                !okFrame0Txt.includes(core.t("diff.clean")),
              "QA-04: switching away from errored path clears error immediately"
            );
            resolveOkB({
              cwd: "/tmp/ok-repo",
              repoRoot: "/tmp/ok-repo",
              statusLines: [" M ok.ts"],
              diffLines: [{ kind: "+", text: "+OK_LINE" }],
              truncated: false,
            });
            await flushAsync();

            // QA-04b: Loaded rows on Path A -> refresh fails with error -> rows stay under the error until a retry succeeds
            const resolveAForErr = setDeferred("local::/tmp/ok-repo");
            clickElement(v24.render(cx24), "diff-refresh");
            await flushAsync();
            resolveAForErr({
              cwd: "/tmp/ok-repo",
              repoRoot: null,
              statusLines: [],
              diffLines: [],
              error: "refresh boom",
            });
            await flushAsync();
            const errAfterLoadTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              errAfterLoadTxt.includes("refresh boom") &&
                errAfterLoadTxt.includes("ok.ts") &&
                errAfterLoadTxt.includes("OK_LINE") &&
                !errAfterLoadTxt.includes(core.t("diff.clean")),
              "QA-04b: refresh error keeps prior loaded rows under the error banner"
            );
            const resolveRetryAfterLoad = setDeferred("local::/tmp/ok-repo");
            clickElement(v24.render(cx24), "diff-retry");
            await flushAsync();
            const retryAfterLoadTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              !retryAfterLoadTxt.includes(core.t("diff.loading")) &&
                retryAfterLoadTxt.includes("refresh boom") &&
                retryAfterLoadTxt.includes("ok.ts"),
              "QA-04b: a retry keeps the rows and the error until it settles"
            );
            resolveRetryAfterLoad({
              cwd: "/tmp/ok-repo",
              repoRoot: "/tmp/ok-repo",
              statusLines: [" M ok.ts"],
              diffLines: [{ kind: "+", text: "+OK_LINE" }],
              truncated: false,
            });
            await flushAsync();
            assert.ok(
              !collectText(v24.render(cx24)).join("\n").includes("refresh boom"),
              "QA-04b: a successful retry clears the error"
            );

            // QA-05: Out-of-order slow B -> fast C does not overwrite C or cancel C's watcher
            host.spaces = [
              {
                id: "sp-b",
                name: "b",
                folder: "/tmp/beta",
                machine: null,
                active: false,
                tabs: [{ id: "tb-b", index: 1, name: "B", named: true, active: true, settled: false }],
              },
              {
                id: "sp-c",
                name: "c",
                folder: "/tmp/gamma",
                machine: null,
                active: true,
                tabs: [{ id: "tb-c", index: 1, name: "C", named: true, active: true, settled: false }],
              },
            ];
            host.panes = [
              { pane: "p-b", tab: "tb-b", terminal: "term-b", status: "idle", cwd: "/tmp/beta" },
              { pane: "p-c", tab: "tb-c", terminal: "term-c", status: "idle", cwd: "/tmp/gamma" },
            ];
            host.terminals = [
              { address: "term-b", status: "idle", turn: 1 },
              { address: "term-c", status: "idle", turn: 1 },
            ];
            host.agents = [
              { address: "term-b", status: "idle" },
              { address: "term-c", status: "idle" },
            ];
            host.focused = { space: "sp-b", tab: "tb-b", pane: "p-b" };
            const resolveSlowB = setDeferred("local::/tmp/beta");
            v24.render(cx24);
            await flushAsync(); // starts fs.diff for /tmp/beta

            // Now switch to /tmp/gamma and resolve fast
            host.focused = { space: "sp-c", tab: "tb-c", pane: "p-c" };
            const resolveFastC = setDeferred("local::/tmp/gamma");
            v24.render(cx24);
            await flushAsync();
            const preWatcherCreatedC = stats.watchCreated;
            resolveFastC({
              cwd: "/tmp/gamma",
              repoRoot: "/tmp/gamma",
              statusLines: [" M gamma.ts"],
              diffLines: [{ kind: "+", text: "+GAMMA_LINE" }],
              truncated: false,
            });
            await flushAsync();
            assert.ok(stats.watchCreated > preWatcherCreatedC, "QA-05: Path C started its watchFolder watcher");
            const preStaleBCancel = stats.watchCanceled;

            // Resolve stale B late with different repoRoot
            resolveSlowB({
              cwd: "/tmp/beta",
              repoRoot: "/tmp/beta",
              statusLines: [" M beta.ts"],
              diffLines: [{ kind: "+", text: "+BETA_LINE" }],
              truncated: false,
            });
            await flushAsync();
            const afterStaleBTxt = withLoc(v24.render(cx24));
            assert.ok(
              afterStaleBTxt.includes("/tmp/gamma") &&
                afterStaleBTxt.includes("gamma.ts") &&
                afterStaleBTxt.includes("GAMMA_LINE") &&
                !afterStaleBTxt.includes("beta.ts"),
              "QA-05: stale B resolution does not overwrite C rows"
            );
            assert.equal(
              stats.watchCanceled,
              preStaleBCancel,
              "QA-05: stale B finishing must NOT cancel Path C's active watcher"
            );

            // QA-05b: C -> B (pending) -> back to C ignores late B resolution
            host.focused = { space: "sp-b", tab: "tb-b", pane: "p-b" };
            const resolvePendingB2 = setDeferred("local::/tmp/beta");
            v24.render(cx24);
            await flushAsync();
            host.focused = { space: "sp-c", tab: "tb-c", pane: "p-c" };
            const resolveBackC = setDeferred("local::/tmp/gamma");
            const backCFrame0 = withLoc(v24.render(cx24));
            assert.ok(backCFrame0.includes("/tmp/gamma") && backCFrame0.includes(core.t("diff.loading")));
            await flushAsync();
            resolveBackC({
              cwd: "/tmp/gamma",
              repoRoot: "/tmp/gamma",
              statusLines: [" M gamma-back.ts"],
              diffLines: [{ kind: "+", text: "+GAMMA_BACK" }],
              truncated: false,
            });
            await flushAsync();
            resolvePendingB2({
              cwd: "/tmp/beta",
              repoRoot: "/tmp/beta",
              statusLines: [" M beta-late.ts"],
              diffLines: [{ kind: "+", text: "+BETA_LATE" }],
              truncated: false,
            });
            await flushAsync();
            const backCTxt = collectText(v24.render(cx24)).join("\n");
            assert.ok(
              backCTxt.includes("gamma-back.ts") && !backCTxt.includes("beta-late.ts"),
              "QA-05b: returning to C ignores late B response"
            );

            // QA-05c: activeLoc() changes mid-flight BEFORE next render() runs
            const resolveMidC = setDeferred("local::/tmp/gamma");
            clickElement(v24.render(cx24), "diff-refresh");
            await flushAsync();
            host.focused = { space: "sp-b", tab: "tb-b", pane: "p-b" };
            const resolveMidB = setDeferred("local::/tmp/beta");
            resolveMidC({
              cwd: "/tmp/gamma",
              repoRoot: "/tmp/gamma",
              statusLines: [" M gamma-stale-mid.ts"],
              diffLines: [{ kind: "+", text: "+GAMMA_STALE_MID" }],
              truncated: false,
            });
            await flushAsync();
            const midBFrame0 = withLoc(v24.render(cx24));
            assert.ok(
              midBFrame0.includes("/tmp/beta") &&
                midBFrame0.includes(core.t("diff.loading")) &&
                !midBFrame0.includes("gamma-stale-mid.ts"),
              "QA-05c: mid-flight location change before render() discards stale response"
            );
            resolveMidB({
              cwd: "/tmp/beta",
              repoRoot: "/tmp/beta",
              statusLines: [" M beta-clean.ts"],
              diffLines: [{ kind: "+", text: "+BETA_CLEAN" }],
              truncated: false,
            });
            await flushAsync();

            // QA-06: Same cwd, machine switch (local:/srv/app -> gpu-box:/srv/app -> peer-b:/srv/app)
            host.spaces = [
              {
                id: "sp-loc",
                name: "app",
                folder: "/srv/app",
                machine: null,
                active: true,
                tabs: [{ id: "tb-loc", index: 1, name: "Loc", named: true, active: true, settled: false }],
              },
              {
                id: "sp-rem",
                name: "app",
                folder: "/srv/app",
                machine: "gpu-box",
                active: false,
                tabs: [{ id: "tb-rem", index: 1, name: "Rem", named: true, active: true, settled: false }],
              },
            ];
            host.panes = [
              { pane: "p-loc", tab: "tb-loc", terminal: "term-loc", status: "idle", cwd: "/srv/app" },
              { pane: "p-rem", tab: "tb-rem", terminal: "term-rem", status: "idle", cwd: "/srv/app" },
            ];
            host.terminals = [
              { address: "term-loc", status: "idle", turn: 1 },
              { address: "term-rem", status: "idle", turn: 1, machine: "gpu-box" },
            ];
            host.agents = [
              { address: "term-loc", status: "idle" },
              { address: "term-rem", status: "idle" },
            ];
            host.focused = { space: "sp-loc", tab: "tb-loc", pane: "p-loc" };
            const resolveLocApp = setDeferred("local::/srv/app");
            v24.render(cx24);
            await flushAsync();
            resolveLocApp({
              cwd: "/srv/app",
              repoRoot: "/srv/app",
              statusLines: [" M local-app.ts"],
              diffLines: [{ kind: "+", text: "+LOCAL_APP" }],
              truncated: false,
            });
            await flushAsync();
            assert.ok(collectText(v24.render(cx24)).join("\n").includes("local-app.ts"));

            const preRemoteSwitchCancel = stats.watchCanceled;
            host.focused = { space: "sp-rem", tab: "tb-rem", pane: "p-rem" };
            const resolveRemApp = setDeferred("gpu-box::/srv/app");
            const remFrame0Txt = withLoc(v24.render(cx24));
            assert.ok(
              remFrame0Txt.includes("@gpu-box") &&
                remFrame0Txt.includes("/srv/app") &&
                remFrame0Txt.includes(core.t("diff.loading")) &&
                !remFrame0Txt.includes("local-app.ts") &&
                !remFrame0Txt.includes("LOCAL_APP"),
              "QA-06: same-cwd machine switch clears previous machine rows on Frame 0"
            );
            assert.ok(stats.watchCanceled > preRemoteSwitchCancel, "QA-06: switching to remote stops local watcher");
            resolveRemApp({
              cwd: "/srv/app",
              repoRoot: "/srv/app",
              statusLines: [" M remote-app.ts"],
              diffLines: [{ kind: "+", text: "+REMOTE_APP" }],
              truncated: false,
            });
            await flushAsync();
            assert.ok(collectText(v24.render(cx24)).join("\n").includes("remote-app.ts"));

            // QA-07: Hidden panel -> switch path -> reopen shows loading (no stale rows) + checking() safety
            resetLayout({ panelHidden: true });
            assert.deepEqual(collectIds(v24.render(cx24)), []);
            host.focused = { space: "sp-loc", tab: "tb-loc", pane: "p-loc" };
            const resolveReopen = setDeferred("local::/srv/app");
            resetLayout({ panelHidden: false });
            const reopenFrame0Txt = withLoc(v24.render(cx24));
            assert.ok(
              reopenFrame0Txt.includes("/srv/app") &&
                reopenFrame0Txt.includes(core.t("diff.loading")) &&
                !reopenFrame0Txt.includes("remote-app.ts"),
              "QA-07: reopening panel on a new location shows loading with zero stale rows"
            );
            resolveReopen({ cwd: "/srv/app", repoRoot: null, statusLines: [], diffLines: [] });
            await flushAsync();

            // QA-02b: checking() === true does not call RPC or crash or start watcher
            const { view: chkView, cx: chkCx } = mountView("keep-diff");
            const preChkWatches = stats.watchCreated;
            host.checking = true;
            const chkIds = collectIds(chkView.render(chkCx));
            assert.ok(chkIds.includes("panel-diff-anim"), "QA-02b: checking() renders keep-diff structure cleanly");
            assert.equal(stats.watchCreated, preChkWatches, "QA-02b: checking() creates zero watchers");
            chkView.close?.();
          } finally {
            v24.close?.();
            host.spaces = savedSpaces24;
            host.panes = savedPanes24;
            host.terminals = savedTerms24;
            host.agents = savedAgents24;
            host.focused = savedFocused24;
            host.checking = savedChecking24;
            resetLayout();
          }
        }
      } finally {
        core.stopDaemonSync({ disconnect: true });
        core.clearToast();
        host.wsMockActive = false;
        host.rpcHandler = async () => ({});
      }
    }
  });
  test("3-(8): keep-files pagination/filter & keep-file-viewer preview/release", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { stats, host, resetLayout, mountView, core, findById, collectText, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    // --- (8) keep-files explorer & keep-file-viewer: pagination, filter, main-stage open, race & _closed zero-leak guards ---
    {
      const tmpFilesDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-files-"));
      fs.mkdirSync(path.join(tmpFilesDir, "subdir"));
      fs.writeFileSync(path.join(tmpFilesDir, "subdir", "nested.txt"), "nested");
      for (let i = 0; i < 130; i++)
        fs.writeFileSync(path.join(tmpFilesDir, `file-${String(i).padStart(3, "0")}.js`), `const x = ${i};\n`);
      const savedFilesLayout = host.layout;
      try {
        host.spaces[0].folder = tmpFilesDir;
        host.panes[0].cwd = tmpFilesDir;
        host.home = path.dirname(tmpFilesDir);
        host.readTextFileImpl = async (p) => (p.endsWith(".js") ? "const hello = 1;" : null);
        core.stopDaemonSync({ disconnect: true });
        core.clearToast();
        host.shared.delete("keep.fileStage");
        await flushAsync();
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.files") {
            const dir = params.path === "~" ? host.home : params.path;
            if (!fs.existsSync(dir))
              return { cwd: dir, entries: [], total: 0, hasMore: false, partial: false, error: "Not found" };
            const ents = fs.readdirSync(dir, { withFileTypes: true });
            const dirs = ents
              .filter((e) => e.isDirectory())
              .map((e) => `${e.name}/`)
              .sort();
            const files = ents
              .filter((e) => !e.isDirectory())
              .map((e) => e.name)
              .sort();
            const all = [...dirs, ...files].filter(
              (name) => !params.query || name.toLowerCase().includes(String(params.query).toLowerCase())
            );
            const off = params.offset || 0;
            const lim = params.limit || 120;
            const slice = all.slice(off, off + lim);
            return {
              cwd: fs.realpathSync(dir),
              entries: slice,
              total: all.length,
              hasMore: off + slice.length < all.length,
              partial: false,
              error: null,
            };
          }
          return {};
        };

        resetLayout({ panelTab: "files" });
        const { view, cx } = mountView("keep-files");
        const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
        view.render(cx);
        await flushAsync();
        let tree = view.render(cx);
        assert.equal(view.hasMore, true, "keep-files paginates > 120 files");
        await view.loadMore(cx);
        tree = view.render(cx);
        assert.equal(view.entries.length, 131);

        // Filter narrows entries live & Clear resets
        view.filterInput.set_value("file-042");
        view.filterInput.emit("change", {}, cx);
        tree = view.render(cx);
        assert.equal(nodeProps(findById(tree, "keep-files-list").node).count, 1, "filter narrows virtual list");
        clickElement(tree, "files-filter-bar-clear");
        assert.equal(view.filterQuery, "", "clear resets file filter");
        view.filterInput.set_value("zzznomatch");
        view.filterInput.emit("change", {}, cx);
        tree = view.render(cx);
        assert.ok(collectText(tree).includes(core.t("files.noMatches")));
        assert.ok(!collectText(tree).includes(core.t("files.emptyFolder")));
        assert.ok(drv.pressKey(tree, "files-filter-bar", "escape")._stopped);
        assert.equal(nodeProps(findById(view.render(cx), "keep-files-list").node).count, 131);

        // Clicking a file opens it in main file stage as a full-screen preview tab by default (fileOpenMode="full", 0 SIGWINCH)
        const listNode = findById(view.render(cx), "keep-files-list").node;
        assert.ok(nodeHandler(listNode, "item_click"), "v_virtual_list item_click wired");
        nodeHandler(listNode, "item_click")("file-000.js", cx);
        const stageAfterOpen = core.getThreadFileStage("tb1");
        assert.equal(stageAfterOpen.mode, "file_full", "default fileOpenMode='full' opens in full tab");
        assert.equal(stageAfterOpen.splitFiles.length, 0, "full open keeps file in unified left rail");
        assert.equal(stageAfterOpen.files.length, 1);
        assert.equal(stageAfterOpen.files[0].preview, true, "single click opens as preview tab");
        // Switching file_full -> split promotes active file into splitFiles (right header rail), and split -> file_full merges back
        core.setFileStageMode("tb1", "split");
        assert.equal(
          core.getThreadFileStage("tb1").splitFiles.length,
          1,
          "setFileStageMode('split') promotes active file to right rail"
        );
        core.setFileStageMode("tb1", "file_full");
        assert.equal(
          core.getThreadFileStage("tb1").splitFiles.length,
          0,
          "setFileStageMode('file_full') merges split file back to left rail"
        );
        fv.render(fvCx);
        await flushAsync();
        assert.ok(fv.editorState, "keep-file-viewer creates EditorState for opened file");
        const fvTexts = collectText(fv.render(fvCx));
        assert.ok(fvTexts.includes("file-000.js"), "keep-file-viewer renders exact filename case");
        const second = `${tmpFilesDir}/file-001.js`;
        core.openFileInStage("tb1", { path: second, name: "file-001.js", machine: null, preview: false });
        const switching = fv.render(fvCx);
        assert.ok(collectText(switching).includes("file-001.js"));
        assert.ok(
          collectText(switching).includes(core.t("files.loadingFile")),
          "The previous file is hidden in the very first frame"
        );
        await flushAsync();
        assert.equal(fv.primaryDoc.path, second);
        assert.ok(!collectText(fv.render(fvCx)).includes(core.t("files.loadingFile")));
        core.closeFileTab("tb1", second, null);

        core.closeFileTab("tb1", stageAfterOpen.files[0].path, null);
        assert.equal(core.getThreadFileStage("tb1").files.length, 0);
        fv.render(fvCx);
        await flushAsync();
        assert.equal(fv.editorState, null, "Closing last tab returns viewer inactive and releases EditorState");

        clickElement(view.render(cx), "files-up");
        clickElement(view.render(cx), "files-refresh");
        await flushAsync();
        view.close();
        fv.close();

        // Closing keep-file-viewer while loadDoc read is in flight must not create/leak EditorState
        let resolveLateRead;
        host.readTextFileImpl = () =>
          new Promise((res) => {
            resolveLateRead = res;
          });
        core.openFileInStage("tb1", {
          path: `${tmpFilesDir}/file-000.js`,
          name: "file-000.js",
          machine: null,
          preview: true,
        });
        const { view: fvClosed, cx: fvClosedCx } = mountView("keep-file-viewer", { slot: "right" });
        const preEditorCreated = stats.editorCreated;
        fvClosed.render(fvClosedCx);
        fvClosed.close();
        assert.equal(fvClosed._closed, true, "keep-file-viewer close() marks _closed=true");
        resolveLateRead?.("const late = 1;");
        await flushAsync();
        assert.equal(
          stats.editorCreated,
          preEditorCreated,
          "Closed keep-file-viewer ignores late loadDoc resolution without creating EditorState"
        );
        assert.equal(fvClosed.editorState, null);

        // Late remote loadDoc resolution after switching to another file must not overwrite/leak EditorState
        let resolveFallback;
        let fallbackCall = 0;
        host.readTextFileImpl = (fpath) => {
          fallbackCall++;
          if (fallbackCall === 1) {
            return new Promise((res) => {
              resolveFallback = res;
            });
          }
          return Promise.resolve(`new content for ${fpath}`);
        };
        const { view: raceFv, cx: raceFvCx } = mountView("keep-file-viewer", { slot: "right" });
        const firstPromise = raceFv.loadDoc("primary", {
          path: "/srv/a/same.ts",
          name: "same.ts",
          machine: "peer-a",
          line: null,
          column: null,
          revealNonce: 0,
          preview: false,
        });
        await flushAsync();
        await raceFv.loadDoc("primary", {
          path: `${tmpFilesDir}/same.ts`,
          name: "same.ts",
          machine: null,
          line: null,
          column: null,
          revealNonce: 0,
          preview: false,
        });
        assert.ok(raceFv.editorState, "new loadDoc EditorState created");
        const preStaleCreated = stats.editorCreated;
        resolveFallback?.("STALE PEER CONTENT");
        await firstPromise;
        await flushAsync();
        assert.equal(stats.editorCreated, preStaleCreated, "stale loadDoc fallback creates zero extra EditorState");
        raceFv.close();
      } finally {
        core.stopDaemonSync({ disconnect: true });
        core.clearToast();
        host.shared.delete("keep.fileStage");
        host.wsMockActive = false;
        host.rpcHandler = async () => ({});
        host.spaces[0].folder = "/tmp/alpha";
        host.panes[0].cwd = "/tmp/alpha";
        host.home = "/Users/tester";
        host.readTextFileImpl = async () => "line 1\nline 2";
        host.layout = savedFilesLayout;
        fs.rmSync(tmpFilesDir, { recursive: true, force: true });
      }
    }
  });
  test("#153: a view covering the terminal keeps the keyboard after a press elsewhere", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, flushAsync } = drv;
    drv.seedWorkspace();
    const repo = "/srv/repo";
    host.spaces[0].folder = repo;
    host.panes[0].cwd = repo;
    host.readTextFileImpl = async () => "text\n";
    host.shared.delete("keep.fileStage");
    resetLayout({ panelTab: "files" });
    const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
    core.openFileInStage("tb1", { path: `${repo}/a.txt`, name: "a.txt", machine: null, switchMode: "file_full" });
    fv.render(fvCx);
    await flushAsync();

    const outside = {
      button: "left",
      click_count: 1,
      local_position: { x: 900, y: 10 },
      bounds: { width: 500, height: 600 },
    };
    const pressOutside = async (ev = outside) => {
      const before = fv.focusHandle.focusCalls;
      nodeHandler(findById(fv.render(fvCx), "keep-file-viewer-right").node, "mousedown_out")(ev, fvCx);
      await flushAsync();
      return fv.focusHandle.focusCalls - before;
    };
    assert.equal(await pressOutside(), 1, "full-screen viewer takes the keyboard back");
    assert.equal(core.getThreadFileStage("tb1").focus, "files", "the open file stays the current top tab");
    assert.equal(
      await pressOutside({ ...outside, local_position: { x: 20, y: 20 } }),
      0,
      "a press on something drawn over the viewer is left alone"
    );

    // Real inputs in other mods keep the cursor.
    const { view: files } = mountView("keep-files");
    files.filterInput.focus();
    assert.equal(await pressOutside(), 0, "the Files filter keeps the cursor");
    files.filterInput.blur();
    assert.equal(await pressOutside(), 1);
    files.filterInput.focus();
    files.close();
    assert.equal(await pressOutside(), 1, "an input closed while focused does not block the viewer");

    host.shared.set("keep.openDialogs", { "keep-settings": "o1" });
    assert.equal(await pressOutside(), 0, "an open dialog keeps the keyboard");
    host.shared.set("keep.openDialogs", {});

    // Renaming returns the keyboard to the viewer, not to the hidden terminal.
    const { view: hdr, cx: hdrCx } = mountView("keep-header", {});
    for (const finish of ["commitRename", "cancelRename"]) {
      hdr.startRename("tb1", hdrCx);
      assert.equal(await pressOutside(), 0, "the rename field keeps the cursor");
      const runsAt = host.runs.length;
      hdr[finish](hdrCx);
      const cmds = host.runs.slice(runsAt).map((r) => r.cmd);
      assert.ok(cmds.includes("keep-file-viewer.focus") && !cmds.includes("pane.focus"), `${finish}: ${cmds}`);
      assert.equal(await pressOutside(), 1);
    }
    hdr.close();

    // Beside a visible terminal the press hands the keyboard over as before.
    core.setFileStageMode("tb1", "split");
    assert.equal(await pressOutside(), 0);
    assert.equal(core.getThreadFileStage("tb1").focus, "terminal");
    fv.close();
  });

  test("#153: double-clicking a file pins it instead of opening the row that moves under the pointer", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, flushAsync } = drv;
    drv.seedWorkspace();
    const repo = "/srv/repo";
    host.spaces[0].folder = repo;
    host.panes[0].cwd = repo;
    host.shared.delete("keep.fileStage");
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    host.wsMockActive = true;
    host.rpcHandler = async (method) =>
      method === "fs.files"
        ? { cwd: repo, entries: ["src/", "a.txt"], total: 2, hasMore: false, partial: false, error: null }
        : {};
    resetLayout({ panelTab: "files" });
    const { view, cx } = mountView("keep-files");
    view.render(cx);
    await flushAsync();
    const click = () => nodeHandler(findById(view.render(cx), "keep-files-list").node, "item_click")("a.txt", cx);
    click();
    assert.equal(findById(view.render(cx), "files-active").node, null, "nothing covers the list between the clicks");
    click();
    assert.equal(core.getThreadFileStage("tb1").files[0].preview, false, "the second click pins the file");
    await flushAsync();
    assert.ok(findById(view.render(cx), "files-active").node, "the open-file row follows");
    view.close();
  });

  test("3-(8b): keep-files drag_paths & keep-file-viewer Find/Escape/legacy EditorState", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      host,
      makeCx,
      resetLayout,
      mountView,
      MockEditorState,
      core,
      findById,
      collectText,
      clickElement,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (8b) keep-files drag_paths & keep-file-viewer: indent detection, soft wrap, Markdown, Find, Escape ---
    {
      const repo = "/srv/repo";
      const files = {
        [`${repo}/a b.py`]: "def f():\n    if x:\n        return 1\n    return 2\n",
        [`${repo}/tabs.go`]: "func f() {\n\tif x {\n\t\treturn\n\t}\n}\n",
        [`${repo}/plain.txt`]: "no indentation here\n",
        [`${repo}/deref.c`]:
          '/*\n * Doc.\n *\n * More.\n */\nint g; /* inline\n * a\n * b\n */ // see /* not a block\nchar *u = "http://x"; /* real\n * c\n * d\n */\nvoid f(int *ptr) {\n    * ptr = 0;\n}\n',
        [`${repo}/tmpl.js`]: "const s = `\n/* not a comment\n`;\nfunction f() {\n    return 1;\n}\n",
        [`${repo}/README.md`]: "# Title\n\n![badge](https://example.com/b.svg)\n",
        [`${repo}/huge.md`]: `# Big\n\n${"x".repeat(200001)}`,
        [`${repo}/hangul.md`]: `# 한글\n\n${"가".repeat(70000)}`,
      };
      const savedFolder = host.spaces[0].folder;
      const savedPaneCwd = host.panes[0].cwd;
      host.spaces[0].folder = repo;
      host.panes[0].cwd = repo;
      host.readTextFileImpl = async (p) => files[p] ?? null;
      core.stopDaemonSync({ disconnect: true });
      host.shared.delete("keep.fileStage");
      await flushAsync();
      host.wsMockActive = true;
      host.rpcHandler = async (method) => {
        if (method === "fs.files") {
          return { cwd: repo, entries: ["docs/", "a b.py", "README.md"], total: 3, hasMore: false, partial: false };
        }
        return { error: "daemon read unavailable" };
      };
      const keyCx = () => makeCx();
      const plain = (v) => JSON.parse(JSON.stringify(v));
      const openInStageAndRender = async (fv, fvCx, name) => {
        core.openFileInStage("tb1", { path: `${repo}/${name}`, name, machine: null, preview: false });
        fv.render(fvCx);
        await flushAsync();
        return fv.render(fvCx);
      };
      const pressEscapeViewer = (fv, fvCx) => {
        const root = findById(fv.render(fvCx), "keep-file-viewer-right").node;
        assert.ok(nodeHandler(root, "keydown"), "viewer root handles keys");
        const kcx = keyCx();
        nodeHandler(root, "keydown")({ key: "escape", keystroke: "escape", modifiers: {} }, kcx);
        return kcx;
      };
      try {
        resetLayout({ panelTab: "files" });
        const { view, cx } = mountView("keep-files");
        const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
        view.render(cx);
        await flushAsync();
        let tree = view.render(cx);

        // File and folder rows in explorer remain native drag sources carrying absolute paths and machine.
        assert.deepEqual(plain(nodeProps(findById(tree, `files-row-:${repo}/a b.py`).node).drag_paths), [
          [`${repo}/a b.py`],
          { on: null },
        ]);
        assert.deepEqual(plain(nodeProps(findById(tree, `files-row-:${repo}/docs/`).node).drag_paths), [
          [`${repo}/docs`],
          { on: null },
        ]);
        view.machine = "peer-a";
        tree = view.render(cx);
        assert.deepEqual(plain(nodeProps(findById(tree, `files-row-peer-a:${repo}/README.md`).node).drag_paths), [
          [`${repo}/README.md`],
          { on: "peer-a" },
        ]);
        view.machine = null;
        const savedMachines = host.machines;
        for (const alias of ["local", "all"]) {
          host.machines = [...savedMachines, { name: alias, status: "connected", layout: "ready" }];
          tree = view.render(cx);
          assert.equal(nodeProps(findById(tree, `files-row-:${repo}/README.md`).node).drag_paths, undefined);
        }
        host.machines = savedMachines;
        const savedTerminals = host.terminals;
        host.terminals = [...savedTerminals, { address: "local/t9", status: "idle" }];
        tree = view.render(cx);
        assert.equal(nodeProps(findById(tree, `files-row-:${repo}/README.md`).node).drag_paths, undefined);
        host.terminals = savedTerminals;

        // Defer machine switch until listing commits
        let releaseListing;
        host.rpcHandler = async (method) => {
          if (method !== "fs.files") return { error: "daemon read unavailable" };
          await new Promise((res) => {
            releaseListing = res;
          });
          return { cwd: "/srv/peer", entries: ["remote.txt"], total: 1, hasMore: false, partial: false };
        };
        const savedActiveLoc = view.activeLoc;
        view.activeLoc = () => ({ cwd: "/srv/peer", on: "peer-b" });
        const switching = view.loadFiles(null, cx);
        await flushAsync();
        tree = view.render(cx);
        assert.deepEqual(plain(nodeProps(findById(tree, `files-row-:${repo}/a b.py`).node).drag_paths), [
          [`${repo}/a b.py`],
          { on: null },
        ]);
        releaseListing();
        await switching;
        view.activeLoc = savedActiveLoc;
        view.close();

        // Indent unit follows file in keep-file-viewer
        await openInStageAndRender(fv, fvCx, "a b.py");
        const pyEditor = fv.editorState;
        assert.equal(pyEditor.opts.soft_wrap, true);
        assert.equal("tab_size" in pyEditor.opts, false);
        assert.deepEqual(pyEditor.calls, [["set_tab_size", 4, false]]);
        await openInStageAndRender(fv, fvCx, "tabs.go");
        assert.equal(pyEditor.released, true, "switching files releases the previous editor");
        assert.deepEqual(fv.editorState.calls, [["set_tab_size", 4, true]], "tab-indented files use hard tabs");
        await openInStageAndRender(fv, fvCx, "plain.txt");
        assert.deepEqual(fv.editorState.calls, [["set_tab_size", 2, false]], "no indentation keeps editor default");
        await openInStageAndRender(fv, fvCx, "deref.c");
        assert.deepEqual(fv.editorState.calls, [["set_tab_size", 4, false]]);
        await openInStageAndRender(fv, fvCx, "tmpl.js");
        assert.deepEqual(fv.editorState.calls, [["set_tab_size", 4, false]]);
        await openInStageAndRender(fv, fvCx, "plain.txt");

        // Soft wrap toggles live & persists
        let fvTree = fv.render(fvCx);
        assert.equal(findById(fvTree, "fv-md-toggle-right").node, null, "non-Markdown files have no render toggle");
        const plainEditor = fv.editorState;
        clickElement(fvTree, "fv-wrap-toggle-right");
        assert.equal(fv.editorState, plainEditor);
        assert.deepEqual(plainEditor.calls.at(-1), ["set_soft_wrap", false]);
        await openInStageAndRender(fv, fvCx, "a b.py");
        assert.equal(fv.editorState.opts.soft_wrap, false);

        // Inline Find searches text and jumps across matches, Esc closes Find first then returns focus
        clickElement(fv.render(fvCx), "fv-find-toggle-right");
        assert.equal(fv.findOpen, true);
        fv.findInput.set_value("return");
        fv.findInput.emit("change", {}, fvCx);
        fvTree = fv.render(fvCx);
        assert.ok(collectText(fvTree).includes("1/2"), "Find displays match counter 1/2");
        clickElement(fvTree, "fv-find-next-right");
        assert.ok(collectText(fv.render(fvCx)).includes("2/2"), "Find next steps to 2/2");
        pressEscapeViewer(fv, fvCx);
        assert.equal(fv.findOpen, false, "First Escape closes find bar without closing file");
        clickElement(fv.render(fvCx), "fv-wrap-toggle-right");
        assert.deepEqual(fv.editorState.calls.at(-1), ["set_soft_wrap", true]);

        // Escape returns focus to focused terminal
        const savedFocused = host.focused;
        host.focused = { space: "sp1", tab: "tb1", pane: "p4", terminal: "term4", shown: "term9" };
        const runsAt = host.runs.length;
        pressEscapeViewer(fv, fvCx);
        assert.deepEqual(plain(host.runs.slice(runsAt)), [
          { cmd: "terminal.show", args: { terminal: "term9", pane: "p4" } },
        ]);
        assert.equal(core.getThreadFileStage("tb1").focus, "terminal");
        assert.equal(core.getThreadFileStage("tb1").mode, "terminal_full", "Escape uncovers the terminal");
        host.focused = savedFocused;

        // Markdown opens as source until user toggles preview
        await openInStageAndRender(fv, fvCx, "README.md");
        fvTree = fv.render(fvCx);
        assert.equal(fv.primaryDoc.previewMarkdown, true);
        assert.equal(findById(fvTree, `fv-md-fv-body-primary-right-${fv._primaryGen}`).node, null);
        clickElement(fvTree, "fv-md-toggle-right");
        fvTree = fv.render(fvCx);
        const md = findById(fvTree, `fv-md-fv-body-primary-right-${fv._primaryGen}`).node;
        assert.equal(nodeTag(md), "TextView");
        assert.equal(nodeProps(md).markdown, files[`${repo}/README.md`]);
        assert.equal(findById(fvTree, "fv-wrap-toggle-right").node, null);

        await openInStageAndRender(fv, fvCx, "huge.md");
        assert.equal(fv.primaryDoc.previewMarkdown, false);
        await openInStageAndRender(fv, fvCx, "hangul.md");
        assert.equal(fv.primaryDoc.previewMarkdown, false);
        fv.close();

        // herdr-app 0.1.17 legacy EditorState
        MockEditorState.legacy = true;
        const { view: oldFv, cx: oldFvCx } = mountView("keep-file-viewer", { slot: "right" });
        await openInStageAndRender(oldFv, oldFvCx, "a b.py");
        const oldEditor = oldFv.editorState;
        assert.ok(oldEditor);
        clickElement(oldFv.render(oldFvCx), "fv-wrap-toggle-right");
        assert.equal(oldEditor.released, true, "0.1.17 soft-wrap toggle rebuilds editor");
        assert.equal(oldFv.editorState.opts.soft_wrap, false);
        clickElement(oldFv.render(oldFvCx), "fv-wrap-toggle-right");
        oldFv.close();
      } finally {
        MockEditorState.legacy = false;
        core.stopDaemonSync({ disconnect: true });
        host.shared.delete("keep.fileStage");
        host.wsMockActive = false;
        host.rpcHandler = async () => ({});
        host.spaces[0].folder = savedFolder;
        host.panes[0].cwd = savedPaneCwd;
        host.readTextFileImpl = async () => "line 1\nline 2";
      }
    }
  });
  test("3-(8c): terminal file links routing (keep_links + link.js) & POSIX line reveal", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const {
      JS_ROOT,
      layoutJson,
      host,
      resetLayout,
      mountView,
      loadModuleFile,
      fileStageMod,
      core,
      linksMod,
      collectText,
      flushAsync,
    } = drv;
    drv.seedWorkspace();
    // --- (8c) terminal file links: keep_links parsing, link.js routes to file-stage on keep layout and panel fallback elsewhere ---
    {
      const plain = (v) => (v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v);
      const L = new Proxy(linksMod, {
        get: (mod, key) => (typeof mod[key] === "function" ? (...args) => plain(mod[key](...args)) : mod[key]),
      });
      assert.equal(L.stripLinkSuffix("src/main.rs:12:5"), "src/main.rs");
      assert.equal(L.stripLinkSuffix("src/main.rs:12"), "src/main.rs");
      assert.equal(L.stripLinkSuffix("lib.ts#L5-L12"), "lib.ts");
      assert.equal(L.stripLinkSuffix("lib.ts#L5"), "lib.ts");
      assert.equal(L.stripLinkSuffix("lib.ts:5-12"), "lib.ts");
      assert.equal(L.stripLinkSuffix("notes.md."), "notes.md");
      assert.equal(L.stripLinkSuffix("/srv/app/a.ts"), "/srv/app/a.ts");
      assert.equal(L.stripLinkSuffix("a.ts#Lx"), "a.ts#Lx", "an invalid anchor stays part of the name");
      assert.equal(L.fileUriPath("file:///srv/my%20app/a.ts"), "/srv/my app/a.ts");
      assert.equal(L.fileUriPath("file://box/srv/a.ts"), "/srv/a.ts");
      assert.equal(L.fileUriPath("src/a.ts"), null);

      const local = (link) => ({
        link: { kind: "file", raw: link.path || "", ...link },
        source: { machine: null, cwd: "/w" },
      });
      assert.deepEqual(L.resolveFileLink(local({ path: "/w/src/a.rs", line: 12, column: 5 })), {
        path: "/w/src/a.rs",
        machine: null,
        line: 12,
        column: 5,
        dir: false,
      });
      assert.equal(
        L.resolveFileLink(local({ path: null, raw: "missing.rs:3", line: 3 })),
        null,
        "unresolved local passes"
      );
      assert.equal(L.resolveFileLink(local({ path: "/w/logo.png" })), null, "local image passes to the opener");
      assert.equal(L.resolveFileLink(local({ path: "/w/logo.PNG", line: 2 }))?.line, 2, "a line number means text");
      assert.equal(L.resolveFileLink({ link: { kind: "url", raw: "https://x", url: "https://x" }, source: {} }), null);
      assert.deepEqual(
        L.resolveFileLink(local({ path: "/w/a.ts", line: 0, column: 4 })),
        { path: "/w/a.ts", machine: null, line: null, column: null, dir: false },
        "invalid line drops the column too"
      );
      assert.deepEqual(L.resolveFileLink(local({ path: "/w/src/" })), {
        path: "/w/src",
        machine: null,
        line: null,
        column: null,
        dir: true,
      });
      const remote = (raw, cwd = "/srv/app", extra = {}) => ({
        link: { kind: "file", raw, path: null, ...extra },
        source: { machine: "peer-a", cwd },
      });
      assert.deepEqual(L.resolveFileLink(remote("../lib/x.ts:3:9", "/srv/app", { line: 3, column: 9 })), {
        path: "/srv/app/../lib/x.ts",
        machine: "peer-a",
        line: 3,
        column: 9,
        dir: false,
      });
      assert.equal(L.resolveFileLink(remote("src/a.ts", null)), null, "relative remote link without cwd passes");
      assert.equal(L.resolveFileLink(remote("~/notes.md:4", null, { line: 4 }))?.path, "~/notes.md");
      assert.equal(L.resolveFileLink(remote("file://peer-a/srv/a%20b.ts"))?.path, "/srv/a b.ts");
      assert.equal(
        L.resolveFileLink(remote("file://other-host/srv/a.ts")),
        null,
        "remote file:// URI naming a different host passes"
      );
      assert.equal(
        L.resolveFileLink(local({ kind: "file", raw: "file://other-host/w/a.ts", path: "/w/a.ts" })),
        null,
        "local file:// URI naming a foreign host passes"
      );
      assert.equal(
        L.resolveFileLink(local({ kind: "file", raw: "file://localhost/w/a.ts", path: "/w/a.ts" }))?.path,
        "/w/a.ts"
      );
      assert.deepEqual(L.splitLinkParentAndName("/work/report\\draft.txt"), {
        parent: "/work",
        name: "report\\draft.txt",
      });
      assert.equal(
        L.resolveFileLink(remote("./draft.txt", "/tmp/work\\", {}))?.path,
        "/tmp/work\\/draft.txt",
        "POSIX terminal cwd preserves trailing literal backslash"
      );
      assert.equal(
        L.resolveFileLink({
          link: { kind: "file", raw: "C:\\work\\a.ts:2", path: "C:\\work\\a.ts", line: 2 },
          source: { machine: "win-box", cwd: "C:\\work\\" },
        })?.path,
        "C:\\work\\a.ts"
      );
      assert.deepEqual(L.splitLinkParentAndName("C:\\work\\draft.txt"), {
        parent: "C:\\work",
        name: "draft.txt",
      });
      assert.equal(
        L.resolveFileLink(remote("assets/logo.png"))?.path,
        "/srv/app/assets/logo.png",
        "remote has no opener"
      );
      assert.equal(L.resolveFileLink(remote("./src/a.ts"))?.path, "/srv/app/src/a.ts");
      assert.equal(L.resolveFileLink(remote("etc/hosts", "/"))?.path, "/etc/hosts", "root cwd joins without //");

      const now = Date.now();
      assert.equal(L.readFileLinkRequest({ id: "a", path: "/x", at: now - L.FILE_LINK_REQUEST_TTL_MS - 1 }, now), null);
      assert.equal(L.readFileLinkRequest({ id: "", path: "/x", at: now }, now), null);
      assert.equal(L.readFileLinkRequest(null, now), null);
      assert.equal(L.readFileLinkRequest({ id: "a", path: "/x", at: now, line: 2, column: 3 }, now)?.column, 3);

      const text = "one\r\ntwo\nthree\n";
      assert.deepEqual(L.lineRevealRanges(text, 2, 1), { lead: { start: 9, end: 9 }, line: { start: 5, end: 8 } });
      assert.deepEqual(L.lineRevealRanges(text, 99), { lead: { start: 9, end: 9 }, line: { start: 9, end: 14 } });
      assert.deepEqual(L.lineRevealRanges("", 3), { lead: { start: 0, end: 0 }, line: { start: 0, end: 0 } });
      assert.equal(L.formatLinkPlace(12, 5), ":12:5");
      assert.equal(L.formatLinkPlace(12, null), ":12");
      assert.equal(L.formatLinkPlace(null, 5), "");

      // link.js: passes outside keep/panel layouts, routes files to file-stage when present, falls back to panel for custom layouts
      const linkJs = loadModuleFile(path.join(JS_ROOT, "mods", "keep-files", "link.js"), {
        "./keep_links.js": linksMod,
        "./keep_file_stage.js": fileStageMod,
      });
      assert.equal(typeof linkJs.handleLink, "function", "keep-files/link.js exports handleLink");
      const click = {
        link: { kind: "file", raw: "src/a.ts:3:2", path: null, line: 3, column: 2 },
        source: { terminal: "t1", machine: null, cwd: "/w", pane: "p1", tab: "tb1", space: "sp1" },
      };
      const withPath = (p) => ({ ...click, link: { ...click.link, path: p } });
      const savedLayout = host.layout;
      const savedPanelAnim = host.shared.get("keep.panelAnim");
      const savedPanelTab = core.getState().ui.rightPanelTab;
      try {
        host.shared.delete("keep.fileLinkRequest");
        host.shared.delete("keep.fileStage");
        host.layout = { id: "root", children: [{ id: "active-tab" }] };
        assert.equal(
          await linkJs.handleLink(withPath("/w/src/a.ts")),
          "pass",
          "layouts without Files panel or file-stage pass"
        );

        // Layout with keep file-stage opens files directly in main stage (default full, split when fileOpenMode='split')
        host.layout = JSON.parse(JSON.stringify(layoutJson));
        host.runs.length = 0;
        assert.equal(await linkJs.handleLink(withPath("/w/src/a.ts")), "handled", "file-stage handles terminal link");
        const linkStage = core.getThreadFileStage("tb1");
        assert.equal(linkStage.mode, "file_full");
        assert.equal(linkStage.activePath, "/w/src/a.ts");
        assert.equal(linkStage.files[0].line, 3);
        assert.equal(linkStage.files[0].column, 2);
        const stageChanges = () =>
          host.runs
            .filter((r) => ["terminal-col", "file-stage", "file-stage-bottom"].includes(r.args?.id))
            .map((r) => [r.cmd, r.args.id]);
        assert.deepEqual(stageChanges(), [], "the link must not split the terminal before the header renders");
        core.syncHostChrome();
        assert.deepEqual(stageChanges(), [
          ["layout.hide", "terminal-col"],
          ["layout.show", "file-stage"],
        ]);
        // Setting fileOpenMode='split' opens terminal links in split mode
        host.shared.set("keep.settings", { fileOpenMode: "split" });
        for (const [axis, slot] of [
          ["row", "file-stage"],
          ["col", "file-stage-bottom"],
        ]) {
          host.runs.length = 0;
          host.shared.delete("keep.fileStage");
          core.setFileSplitAxis("tb1", axis);
          assert.equal(await linkJs.handleLink(withPath("/w/src/a.ts")), "handled");
          assert.equal(core.getThreadFileStage("tb1").mode, "split");
          assert.equal(core.getThreadFileStage("tb1").splitFiles.length, 1);
          core.syncHostChrome();
          assert.deepEqual(stageChanges(), [["layout.show", slot]]);
        }
        host.shared.delete("keep.settings");

        // A standalone viewer has no header to reconcile its visibility.
        host.layout = { id: "root", children: [{ id: "file-stage", hidden: true }] };
        host.shared.delete("keep.fileStage");
        host.runs.length = 0;
        assert.equal(await linkJs.handleLink(withPath("/w/src/a.ts")), "handled");
        assert.deepEqual(stageChanges(), [["layout.show", "file-stage"]]);
        host.layout = JSON.parse(JSON.stringify(layoutJson));
        // Setting off disables link handling even on file-stage layout
        host.shared.set("keep.settings", { openFileLinksInPanel: false });
        assert.equal(await linkJs.handleLink(withPath("/w/src/b.ts")), "pass", "openFileLinksInPanel=false passes");
        host.shared.delete("keep.settings");
        host.shared.delete("keep.fileStage");

        // Directory link in keep layout falls back to panel -> files cleanly without mutating keep.fileStage
        host.runs.length = 0;
        host.shared.delete("keep.fileStage");
        host.shared.delete("keep.fileLinkRequest");
        assert.equal(
          await linkJs.handleLink({ ...click, link: { kind: "file", raw: "src/", path: "/w/src/", is_dir: true } }),
          "handled",
          "keep layout routes directory link to Files panel"
        );
        assert.equal(host.shared.get("keep.fileLinkRequest")?.dir, true);
        assert.equal(host.shared.has("keep.fileStage"), false, "directory link does not open main file stage");
        host.shared.delete("keep.fileLinkRequest");

        // Legacy / custom layout without file-stage passes non-dir file links, and falls back to panel -> files for directory links
        resetLayout({ panelHidden: true });
        const dirClick = { ...click, link: { kind: "file", raw: "src/", path: null } };
        const dirWithPath = (p) => ({ ...dirClick, link: { ...dirClick.link, path: p } });
        const filesSlot = { id: "files", content: { mod: "keep-files" } };
        const panelBody = host.layout.children[3].children[0];
        panelBody.children = [{ id: "diff" }, filesSlot, { id: "details" }];
        panelBody.type = "row";
        assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "non-stack panel-body passes");
        panelBody.type = "stack";
        filesSlot.hidden = true;
        assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "hidden files slot passes");
        delete filesSlot.hidden;
        panelBody.hidden = true;
        assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "hidden panel-body passes");
        delete panelBody.hidden;
        filesSlot.content.mod = "my-files";
        assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "pass", "a Files slot without keep-files passes");
        filesSlot.content.mod = "keep-files";
        assert.equal(
          await linkJs.handleLink(withPath("/w/src/a.ts")),
          "pass",
          "custom layout without file-stage passes file links"
        );
        assert.equal(await linkJs.handleLink(dirClick), "pass", "unresolved local link passes");
        assert.equal(host.shared.has("keep.fileLinkRequest"), false);

        host.runs.length = 0;
        assert.equal(await linkJs.handleLink(dirWithPath("/w/src/")), "handled");
        const req = host.shared.get("keep.fileLinkRequest");
        assert.equal(req.path, "/w/src");
        assert.equal(req.dir, true);
        assert.equal(req.openedPanel, true);
        assert.ok(host.runs.some((r) => r.cmd === "layout.select" && r.args?.child === "files"));
        assert.ok(host.runs.some((r) => r.cmd === "layout.show" && r.args?.id === "panel"));

        host.layout.children[3].hidden = false;
        host.shared.set("keep.panelAnim", "closing");
        host.runs.length = 0;
        assert.equal(await linkJs.handleLink(dirWithPath("/w/src/sub/")), "handled");
        assert.equal(host.shared.get("keep.panelAnim"), "open", "a pending close animation is cancelled");
        assert.equal(host.shared.get("keep.fileLinkRequest").openedPanel, false);
        assert.ok(!host.runs.some((r) => r.cmd === "layout.show"));
      } finally {
        host.layout = savedLayout;
        host.shared.delete("keep.fileLinkRequest");
        host.shared.delete("keep.fileStage");
        host.shared.set("keep.panelAnim", savedPanelAnim);
      }

      // Folder links, special POSIX paths & line reveal in main keep-file-viewer
      const tmpLinkDir = fs
        .realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-links-")))
        .replace(/\\/g, "/");
      fs.mkdirSync(`${tmpLinkDir}/src/nested`, { recursive: true });
      fs.writeFileSync(`${tmpLinkDir}/src/a.ts`, "l1\nl2\nl3\nl4\n");
      try {
        host.spaces[0].folder = tmpLinkDir;
        host.panes[0].cwd = tmpLinkDir;
        core.stopDaemonSync({ disconnect: true });
        await flushAsync();
        host.wsMockActive = true;
        host.rpcHandler = async (method, params) => {
          if (method === "fs.files") {
            if (!fs.existsSync(params.path)) return { cwd: params.path, entries: [], total: 0, error: "Not found" };
            const ents = fs.readdirSync(params.path, { withFileTypes: true });
            const entries = ents.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
            return { cwd: params.path, entries, total: entries.length, hasMore: false, partial: false, error: null };
          }
          if (method === "fs.read") {
            if (fs.statSync(params.path).isDirectory()) return { ok: false, error: "Path is a directory" };
            return { ok: true, text: fs.readFileSync(params.path, "utf8"), binary: false, truncated: false };
          }
          return {};
        };
        resetLayout({ panelTab: "files" });
        const { view, cx } = mountView("keep-files");
        const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
        view.render(cx);
        await flushAsync();
        assert.equal(view.cwd, tmpLinkDir);

        const filePath = `${tmpLinkDir}/src/a.ts`;
        host.shared.set("keep.fileLinkRequest", {
          id: "req-1",
          at: Date.now(),
          path: filePath,
          machine: null,
          line: 3,
          column: 2,
          dir: false,
          openedPanel: false,
        });
        view.render(cx);
        await flushAsync();
        await flushAsync();
        fv.render(fvCx);
        await flushAsync();
        assert.equal(view.cwd, `${tmpLinkDir}/src`, "lists the link's folder");
        assert.ok(fv.editorState, "main viewer opens EditorState for file link");
        assert.deepEqual(
          plain(fv.editorState.selections.slice(-2)),
          [
            { start: 9, end: 9 },
            { start: 6, end: 8 },
          ],
          "reveal moves past the line, then selects line 3"
        );
        assert.ok(
          collectText(fv.render(fvCx)).join("").includes("src/a.ts:3:2"),
          "viewer header shows workspace-relative path:line:column"
        );

        if (process.platform !== "win32") {
          const bsPath = `${tmpLinkDir}/report\\draft.txt`;
          fs.writeFileSync(bsPath, "backslash ok\n");
          const savedReadImpl = host.readTextFileImpl;
          host.readTextFileImpl = async (p) => fs.readFileSync(p, "utf8");
          try {
            core.openFileInStage("tb1", { path: bsPath, machine: null, line: 1, preview: false });
            fv.render(fvCx);
            await flushAsync();
            assert.equal(fv.editorState?.opts?.value, "backslash ok\n");

            const spacePath = `${tmpLinkDir}/note.txt `;
            fs.writeFileSync(spacePath, "trailing-space-file\n");
            const rpcReads = [];
            const realRpc = host.rpcHandler;
            host.rpcHandler = async (method, params) => {
              if (method === "fs.read") rpcReads.push(params.path);
              return realRpc(method, params);
            };
            core.openFileInStage("tb1", { path: spacePath, machine: null, line: 1, preview: false });
            fv.render(fvCx);
            await flushAsync();
            assert.deepEqual(rpcReads, [], "trailing-space filename bypasses trimming readMachineFile RPC");
            assert.equal(fv.editorState?.opts?.value, "trailing-space-file\n");
            host.rpcHandler = realRpc;
          } finally {
            host.readTextFileImpl = savedReadImpl;
          }
        }

        const lastEditor = fv.editorState;
        view.close();
        fv.close();
        await flushAsync();
        assert.equal(lastEditor?.released ?? true, true, "close releases viewer editor");
      } finally {
        core.stopDaemonSync({ disconnect: true });
        host.wsMockActive = false;
        host.rpcHandler = async () => ({});
        host.spaces[0].folder = "/tmp/alpha";
        host.panes[0].cwd = "/tmp/alpha";
        host.shared.delete("keep.fileLinkRequest");
        host.shared.delete("keep.fileStage");
        host.layout = savedLayout;
        core.setUi({ rightPanelTab: savedPanelTab });
        fs.rmSync(tmpLinkDir, { recursive: true, force: true });
      }
      console.log("PASS (8c): terminal file links route to file-stage, parse POSIX paths, and reveal target lines");
    }
  });
  test("3-(8d): multi-tab, split axis, compare split, subtabs file zone & pruneDeadFileStages", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { layoutJson, host, resetLayout, mountView, core, findById, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    // --- (8d) Option 1 Multi-Tab, Split Axis (row/col), Compare Split, Subtabs File Zone & Compact Picker ---
    {
      const savedLayout = host.layout;
      const savedFocused = host.focused;
      const savedTerminals = host.terminals;
      try {
        host.layout = JSON.parse(JSON.stringify(layoutJson));
        host.readTextFileImpl = async (p) => `// ${p}\nline 1\nline 2\n`;
        host.focused = { space: "sp1", tab: "tb1", pane: "p1", terminal: "t1", shown: null };
        host.shared.delete("keep.fileStage");
        host.shared.delete("keep.subtabOrder");

        // 1) Inactive slot returns 0-height & releases any editors
        const fvRightM = mountView("keep-file-viewer", { slot: "right" });
        const fvBottomM = mountView("keep-file-viewer", { slot: "bottom" });
        const fvRight = fvRightM.view;
        const fvBottom = fvBottomM.view;
        const findNode = (n, id) =>
          n?.id === id
            ? n
            : Array.isArray(n?.children)
              ? n.children.map((c) => findNode(c, id)).find(Boolean) || null
              : null;
        const syncChromeAndNodes = () => {
          core.syncHostChrome();
          const st = core.getThreadFileStage("tb1");
          const hasF = st.files.length > 0;
          const rightNode = findNode(host.layout, "file-stage");
          const botNode = findNode(host.layout, "file-stage-bottom");
          if (rightNode)
            rightNode.hidden = !(hasF && (st.mode === "file_full" || (st.mode === "split" && st.splitAxis === "row")));
          if (botNode) botNode.hidden = !(hasF && st.mode === "split" && st.splitAxis === "col");
        };
        const renderRight = () => {
          host.props = fvRightM.props;
          return fvRight.render(fvRightM.cx);
        };
        const renderBottom = () => {
          host.props = fvBottomM.props;
          return fvBottom.render(fvBottomM.cx);
        };
        core.openFileInStage("tb1", { path: "/w/alpha.ts", name: "alpha.ts", preview: false, switchMode: "split" });
        core.openFileInStage("tb1", { path: "/w/beta.ts", name: "beta.ts", preview: false, switchMode: "split" });
        syncChromeAndNodes();
        const rightTree1 = renderRight();
        assert.ok(findById(rightTree1, "keep-file-viewer-right")?.node);
        assert.ok(
          findById(findById(rightTree1, "fv-tabbar-right")?.node, "fv-minimize-right")?.node,
          "minimize button sits cleanly on Row 1 tab bar"
        );
        assert.equal(
          findById(rightTree1, "fv-host-pill-right")?.node,
          null,
          "local-only workspace omits redundant host pill in toolbar"
        );
        assert.equal(fvRight.scroll.scrollToCalls.at(-1), 1, "active tab opens and auto-reveals via scroll_to_item");
        assert.equal(
          findById(renderBottom(), "keep-file-viewer-bottom")?.node,
          null,
          "bottom slot inactive in row split"
        );
        await flushAsync();
        assert.ok(fvRight.editorState);
        assert.equal(fvBottom.editorState, null);

        // 1b) Find open/close refocuses viewer so second Escape returns focus cleanly to terminal
        fvRight.openFind(fvRightM.cx);
        assert.equal(fvRight.findOpen, true);
        fvRight.closeFind(fvRightM.cx);
        assert.equal(fvRight.findOpen, false);
        const fvRoot = findById(renderRight(), "keep-file-viewer-right").node;
        nodeHandler(fvRoot, "keydown")({ key: "escape", keystroke: "escape", modifiers: {} }, fvRightM.cx);
        assert.equal(core.getThreadFileStage("tb1").focus, "terminal", "Escape returns focus to terminal pane");
        assert.equal(core.getThreadFileStage("tb1").mode, "split", "Escape keeps a split open");

        // 2) Drag reorder file tabs in viewer
        core.reorderFileTabs("tb1", core.fileTabKey("/w/beta.ts", null), core.fileTabKey("/w/alpha.ts", null), false);
        assert.deepEqual(
          Array.from(core.getThreadFileStage("tb1").files, (f) => f.name),
          ["beta.ts", "alpha.ts"]
        );
        // 2b) The drag hit-test reads the pointer in window pixels and tab widths in script pixels:
        // at zoom 1.25 a pointer 85 script px into the strip is over beta (100 wide), not past it.
        {
          const betaKey = core.fileTabKey("/w/beta.ts", null);
          const alphaKey = core.fileTabKey("/w/alpha.ts", null);
          const savedZoom = host.settings.zoom;
          host.settings.zoom = 1.25;
          try {
            fvRight._tabWidths = { [betaKey]: 100, [alphaKey]: 100 };
            fvRight._dragActive = { key: alphaKey, targetKey: null, after: false };
            const strip = findById(renderRight(), "fv-tabs-strip-right").node;
            nodeHandler(strip, "window_mouse_move")(
              { pressed_button: "left", position: { x: 200, y: 10 }, local_position: { x: 85 * 1.25, y: 10 } },
              fvRightM.cx
            );
            assert.equal(fvRight._dragActive.targetKey, betaKey, "zoomed pointer lands on the tab under it");
            assert.equal(fvRight._dragActive.after, true);
          } finally {
            host.settings.zoom = savedZoom;
            fvRight._dragActive = null;
          }
        }

        // 3) Internal 2-file compare split + keep-file-picker secondary & stage selection
        clickElement(renderRight(), "fv-compare-toggle-right");
        assert.equal(core.getThreadFileStage("tb1").splitCompare, true);
        renderRight();
        await flushAsync();
        assert.ok(fvRight.secondaryEditorState, "2-file compare allocates secondary EditorState");
        const pickerSecM = mountView("keep-file-picker", { tabId: "tb1", mode: "secondary" });
        host.props = pickerSecM.props;
        clickElement(pickerSecM.view.render(pickerSecM.cx), "fp-row-0-::/w/beta.ts");
        pickerSecM.view.close();
        assert.equal(core.getThreadFileStage("tb1").secondaryPath, "/w/beta.ts");

        // 4) Switch row -> col split axis moves active viewer from right slot to bottom slot without leaking handles
        clickElement(renderRight(), "fv-axis-toggle-right");
        syncChromeAndNodes();
        assert.equal(core.getThreadFileStage("tb1").splitAxis, "col");
        assert.equal(findById(renderRight(), "keep-file-viewer-right")?.node, null);
        await flushAsync();
        assert.equal(fvRight.editorState, null, "inactive right slot releases primary editor");
        assert.equal(fvRight.secondaryEditorState, null, "inactive right slot releases secondary editor");
        assert.ok(findById(renderBottom(), "keep-file-viewer-bottom")?.node, "bottom slot activates");
        await flushAsync();

        // 5) Full mode -> [<- Main] back anchor -> terminal_full shows right-anchored file zone & bidirectional compact picker in keep-subtabs
        clickElement(renderBottom(), "fv-mode-full-bottom");
        syncChromeAndNodes();
        renderBottom();
        renderRight();
        assert.ok(findById(renderRight(), "fv-back-to-term")?.node, "Full mode shows [<- Main] anchor");
        clickElement(renderRight(), "fv-back-to-term");
        syncChromeAndNodes();
        assert.equal(core.getThreadFileStage("tb1").mode, "terminal_full");

        // 5b) Machine-keyed compare deduplication, pruneDeadFileStages, hysteresis, and thread isolation
        core.openFileInStage("tb1", { path: "/w/shared.ts", name: "shared.ts", machine: "peer-a", preview: false });
        core.openFileInStage("tb1", { path: "/w/shared.ts", name: "shared.ts", machine: null, preview: false });
        core.setSecondaryFileTab("tb1", "/w/shared.ts", "peer-a");
        core.closeFileTab("tb1", "/w/shared.ts", "peer-a");
        const afterSecClose = core.getThreadFileStage("tb1");
        assert.equal(
          afterSecClose.secondaryPath !== "/w/shared.ts" || (afterSecClose.secondaryMachine ?? null) !== null,
          true,
          "closing remote duplicate re-picks secondary without duplicating active local tab"
        );
        // Prune dead file stages skips empty list at startup and removes closed tabs
        core.openFileInStage("tb_dead", { path: "/w/dead.ts", name: "dead.ts", preview: false });
        core.pruneDeadFileStages([]);
        assert.equal(
          core.getThreadFileStage("tb_dead").files.length,
          1,
          "empty live tab list does not wipe stages at startup"
        );
        core.pruneDeadFileStages(["tb1"]);
        assert.equal(core.getThreadFileStage("tb_dead").files.length, 0, "prunes dead thread file stage");
        core.setFileStageMode("tb1", "terminal_full");

        host.terminals = [
          { address: "s1", parent: "t1", name: "agent-1", status: "working" },
          { address: "s2", parent: "t1", name: "agent-2", status: "idle" },
        ];
        const subM = mountView("keep-subtabs");
        const sub = subM.view;
        sub._barWidth = 1100;
        host.props = subM.props;
        const subWideTree = sub.render(subM.cx);
        assert.ok(
          findById(subWideTree, "st-filetabs-strip")?.node,
          "wide terminal_full shows unfolded file tabs in keep-subtabs"
        );
        const ft0 = findById(subWideTree, "st-filetab-0")?.node;
        assert.equal(typeof nodeHandler(ft0, "mousedown_middle"), "function", "st-filetab-0 binds middle-click close");
        assert.equal(nodeHandler(ft0, "mousedown_right"), undefined, "st-filetab-0 must not bind right-click close");
        assert.equal(findById(subWideTree, "st-compact-file-picker")?.node, null);
        // Simulate st-file-view-ctrls size_change while unfolded vs folded (width guard + hysteresis)
        sub._fileViewCtrlsWidth = 130;
        sub._barWidth = 340;
        const subNarrowTree = sub.render(subM.cx);
        assert.ok(
          findById(subNarrowTree, "st-compact-file-picker")?.node,
          "narrow terminal_full folds files into compact picker (session-first)"
        );
        assert.equal(findById(subNarrowTree, "st-filetabs-strip")?.node, null);
        const ctrlsFolded = findById(subNarrowTree, "st-file-view-ctrls")?.node;
        nodeHandler(ctrlsFolded, "size_change")?.({ width: 52, height: 24 }, subM.cx);
        assert.equal(sub._fileViewCtrlsWidth, 130, "unfolded control width is preserved while folded");
        sub._barWidth = 1100;
        assert.ok(
          findById(sub.render(subM.cx), "st-filetabs-strip")?.node,
          "widening past hysteresis deadband restores unfolded file tabs automatically"
        );

        // 6) Subtab order reorder + drag-reorder pointer handlers + watchFolder consecutive reload & dir redirect
        core.reorderSubtabs("tb1", ["s1", "s2"], "s2", "s1", false);
        assert.deepEqual(
          Array.from(core.applySubtabOrder("tb1", host.terminals), (x) => x.address),
          ["s2", "s1"]
        );

        const savedRpc = host.rpcHandler;
        const savedReadImpl = host.readTextFileImpl;
        try {
          const baseWatches = host.watches.length;
          let reloads = 0;
          const origQueueReload = fvRight.queueReload.bind(fvRight);
          fvRight.queueReload = (tabArg) => {
            reloads++;
            return origQueueReload(tabArg);
          };
          const wTab = {
            path: "/w/watch_test.ts",
            name: "watch_test.ts",
            machine: null,
            line: null,
            column: null,
            revealNonce: 0,
            preview: false,
          };
          fvRight.ensureWatch(wTab);
          await flushAsync();
          assert.equal(host.watches.length, baseWatches + 1);
          host.watches.at(-1).fire(["/w/watch_test.ts"]);
          await flushAsync();
          assert.equal(
            reloads,
            1,
            "first watchFolder resolution triggers reload instead of breaking on watchGen === gen"
          );
          assert.equal(host.watches.length, baseWatches + 2, "watch loop continues for second filesystem event");
          host.watches.at(-1).fire([]);
          await flushAsync();
          assert.equal(fvRight.watcher, null, "empty watch resolution clears watcher handle");
          fvRight.stopWatch();

          // Directory target routed to loadDoc redirects to Files panel and drops stage tab
          resetLayout({ panelHidden: true });
          core.openFileInStage("tb1", { path: "/w/unsuffixed_dir", name: "unsuffixed_dir", preview: false });
          host.readTextFileImpl = async () => {
            throw new Error("EISDIR: illegal operation on a directory");
          };
          host.shared.delete("keep.fileLinkRequest");
          await fvRight.loadDoc(
            "primary",
            {
              path: "/w/unsuffixed_dir",
              name: "unsuffixed_dir",
              machine: null,
              line: null,
              column: null,
              revealNonce: 0,
              preview: false,
            },
            { force: true }
          );
          const reqDir = host.shared.get("keep.fileLinkRequest");
          assert.equal(reqDir?.dir, true, "directory error redirects to keep-files link handler");
          assert.equal(reqDir?.path, "/w/unsuffixed_dir");
          assert.equal(
            core.getThreadFileStage("tb1").files.some((f) => f.path === "/w/unsuffixed_dir"),
            false,
            "directory tab removed from stage after redirect"
          );
          host.shared.delete("keep.fileLinkRequest");
        } finally {
          host.rpcHandler = savedRpc;
          host.readTextFileImpl = savedReadImpl;
        }

        const pickerStageM = mountView("keep-file-picker", { tabId: "tb1", mode: "stage" });
        host.props = pickerStageM.props;
        host.runs.length = 0;
        clickElement(pickerStageM.view.render(pickerStageM.cx), "fp-close-all");
        pickerStageM.view.close();
        assert.equal(core.getThreadFileStage("tb1").files.length, 0);
        assert.ok(
          host.runs.some((r) => r.cmd === "pane.focus" || r.cmd === "terminal.show"),
          "Close all restores terminal focus"
        );

        sub.close();
        fvRight.close();
        fvBottom.close();
        console.log("PASS (8d): Option 1 keep-file-viewer, keep-file-picker & keep-subtabs integration verified");
      } finally {
        host.layout = savedLayout;
        host.focused = savedFocused;
        host.terminals = savedTerminals;
        host.readTextFileImpl = async () => "line 1\nline 2";
        host.shared.delete("keep.fileStage");
        host.shared.delete("keep.subtabOrder");
      }
    }
  });
  test("window-visibility: hidden keep-diff & keep-files pause watch reloads and resume on show", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { host, clock, resetLayout, seedWorkspace, mountView, collectText, flushAsync } = drv;
    drv.seedWorkspace();
    // Window visibility pause (herdr-app 0.1.18+ window().visible): a hidden window's diff/files panel
    // drops its watcher on the next change instead of reloading, and render reloads and re-arms it
    // once the window shows again.
    {
      const savedWinVis = host.window;
      const savedRpcVis = host.rpcHandler;
      const savedWsVis = host.wsMockActive;
      const calls = { diff: 0, files: 0 };
      const settle = async () => {
        await flushAsync();
        await clock.advance(300);
        await flushAsync();
      };
      seedWorkspace();
      host.wsMockActive = true;
      host.rpcHandler = async (method, params) => {
        if (method === "fs.diff") {
          calls.diff++;
          if (calls.deferDiff) {
            const pending = calls.deferDiff;
            calls.deferDiff = null;
            await pending;
          }
          return {
            cwd: params.cwd,
            repoRoot: params.cwd,
            statusLines: [" M vis.ts"],
            diffLines: [{ kind: "+", text: "+VIS_LINE" }],
            truncated: false,
          };
        }
        if (method === "fs.files") {
          calls.files++;
          calls.filesCwd = params.path;
          if (calls.defer?.path === params.path) {
            const { promise } = calls.defer;
            calls.defer = null;
            await promise;
          }
          return { cwd: params.path, entries: ["vis.ts"], total: 1, hasMore: false, partial: false, error: null };
        }
        return {};
      };
      const checkPanel = async (name, panelTab, key) => {
        resetLayout({ panelTab });
        host.window = { ...savedWinVis, visible: true };
        const { view, cx } = mountView(name);
        try {
          view.render(cx);
          await settle();
          if (key === "files") {
            // Browse into a subfolder: resuming must reload it, not jump back to the root.
            await view.loadFiles("/tmp/alpha/src", cx);
            await settle();
          }
          const base = calls[key];
          const first = host.watches.at(-1);
          assert.ok(first && !first.settled, `${name}: shown panel arms a folder watch`);

          first.fire(["vis.ts"]);
          await settle();
          assert.equal(calls[key], base + 1, `${name}: change while the window is visible reloads`);
          const rearmed = host.watches.at(-1);
          assert.ok(rearmed !== first && !rearmed.settled, `${name}: visible reload re-arms the watch`);

          // Hidden: changes keep draining from the folder (so none queue up for later) but reload nothing.
          host.window = { ...savedWinVis, visible: false };
          rearmed.fire(["vis.ts"]);
          await settle();
          const hiddenWatch = host.watches.at(-1);
          assert.ok(
            hiddenWatch !== rearmed && !hiddenWatch.settled,
            `${name}: hidden window keeps waiting on the folder`
          );
          hiddenWatch.fire(["vis2.ts"]);
          await settle();
          assert.equal(calls[key], base + 1, `${name}: changes while the window is hidden run no reload`);
          view.render(cx);
          await settle();
          assert.equal(calls[key], base + 1, `${name}: a render while still hidden runs no reload`);

          // A change that lands while hidden and the window showing inside its debounce still adds no reload.
          host.watches.at(-1).fire(["vis3.ts"]);
          await flushAsync();

          // Shown: herdr-app re-renders the mod, which reloads exactly once. A hidden-time batch that
          // herdr delivers just after the restore joins that reload.
          host.window = { ...savedWinVis, visible: true };
          view.render(cx);
          host.watches.at(-1).fire(["vis4.ts"]);
          await settle();
          assert.equal(calls[key], base + 2, `${name}: showing the window reloads once`);
          if (key === "files")
            assert.equal(calls.filesCwd, "/tmp/alpha/src", `${name}: resume reloads the browsed folder`);
          view.render(cx);
          await settle();
          assert.equal(calls[key], base + 2, `${name}: later renders do not reload again`);
          assert.ok(collectText(view.render(cx)).join("\n").includes("vis.ts"), `${name}: rows survive the pause`);

          const live = host.watches.at(-1);
          assert.ok(!live.settled, `${name}: the watch stays armed after showing`);
          live.fire(["vis.ts"]);
          await settle();
          assert.equal(calls[key], base + 3, `${name}: changes after showing reload again`);

          // A visible change's debounce that wakes after the window shows, before the restored render,
          // also covers a change delivered while hidden: one request.
          host.watches.at(-1).fire(["vis.ts"]);
          await flushAsync();
          host.window = { ...savedWinVis, visible: false };
          host.watches.at(-1).fire(["vis5.ts"]);
          await flushAsync();
          host.window = { ...savedWinVis, visible: true };
          await settle();
          view.render(cx);
          await settle();
          assert.equal(calls[key], base + 4, `${name}: debounce waking after show consumes the hidden change`);

          // A change delivered while hidden survives the watch failing afterwards.
          host.window = { ...savedWinVis, visible: false };
          host.watches.at(-1).fire(["vis6.ts"]);
          await flushAsync();
          host.watches.at(-1).fail(new Error("watch limit"));
          await settle();
          assert.equal(view.watcher, null, `${name}: a failed watch is dropped`);
          host.window = { ...savedWinVis, visible: true };
          view.render(cx);
          await settle();
          assert.equal(calls[key], base + 5, `${name}: restore reloads a change from before the watch failed`);
          assert.ok(view.watcher && !host.watches.at(-1).settled, `${name}: that reload re-arms the watch`);

          if (key === "files") {
            // The old folder's watch firing while hidden must not undo a navigation still loading on restore.
            host.window = { ...savedWinVis, visible: false };
            host.watches.at(-1).fire(["vis.ts"]);
            await settle();
            let release = null;
            calls.defer = { path: "/tmp/alpha/other", promise: new Promise((r) => (release = r)) };
            const nav = view.loadFiles("/tmp/alpha/other", cx);
            await flushAsync();
            host.window = { ...savedWinVis, visible: true };
            view.render(cx);
            await settle();
            const beforeNav = calls.files;
            release();
            await nav;
            await settle();
            assert.equal(view.cwd, "/tmp/alpha/other", `${name}: restore keeps the navigation`);
            assert.equal(calls.files, beforeNav, `${name}: restore does not relist the folder left behind`);
            assert.equal(calls.filesCwd, "/tmp/alpha/other", `${name}: last listing is the new folder`);
          }

          if (key === "files") {
            // A debounce still pending for one folder must not swallow the next folder's change.
            host.watches.at(-1).fire(["vis.ts"]);
            await flushAsync();
            const beforeThird = calls.files;
            await view.loadFiles("/tmp/alpha/third", cx);
            host.watches.at(-1).fire(["third.ts"]);
            await settle();
            assert.equal(calls.files, beforeThird + 2, `${name}: the new folder's change still relists`);
            assert.equal(calls.filesCwd, "/tmp/alpha/third", `${name}: the relist targets the new folder`);

            // Leaving a folder and coming back drops the debounce queued on the first visit.
            host.watches.at(-1).fire(["third.ts"]);
            await flushAsync();
            const beforeRevisit = calls.files;
            await view.loadFiles("/tmp/alpha/other", cx);
            await view.loadFiles("/tmp/alpha/third", cx);
            await settle();
            assert.equal(calls.files, beforeRevisit + 2, `${name}: a left visit's debounce sends nothing`);

            // Focus moving to another workspace before the restore relist runs lists the new root instead.
            host.window = { ...savedWinVis, visible: false };
            host.watches.at(-1).fire(["third.ts"]);
            await settle();
            host.window = { ...savedWinVis, visible: true };
            view.render(cx);
            const beforeFocus = calls.files;
            const savedPanesFocus = host.panes;
            host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
            try {
              await settle();
              view.render(cx);
              await settle();
              assert.equal(view.cwd, "/tmp/beta", `${name}: focus on another root shows that root`);
              assert.equal(calls.files, beforeFocus + 1, `${name}: only the new root is listed`);
              assert.equal(calls.filesCwd, "/tmp/beta", `${name}: no relist of the folder left behind`);

              // A change queued just before hiding survives a brief focus change while hidden.
              const onBeta = host.panes;
              host.watches.at(-1).fire(["beta.ts"]);
              await flushAsync();
              host.window = { ...savedWinVis, visible: false };
              host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/gamma" } : p));
              await settle();
              host.panes = onBeta;
              host.window = { ...savedWinVis, visible: true };
              const beforeBack = calls.files;
              view.render(cx);
              await settle();
              assert.equal(calls.files, beforeBack + 1, `${name}: returning focus relists the held change`);
              assert.equal(calls.filesCwd, "/tmp/beta", `${name}: the held relist targets the folder on screen`);

              // A local watch firing after the panel moved to the same path on a peer is ignored.
              view.machine = "gpu-box";
              const beforePeer = calls.files;
              host.watches.at(-1).fire(["beta.ts"]);
              await settle();
              view.machine = null;
              assert.equal(calls.files, beforePeer, `${name}: a local watch does not relist a peer folder`);
            } finally {
              host.panes = savedPanesFocus;
            }
          } else {
            // A restore refresh dropped because focus left mid-fetch is still owed when focus returns.
            const savedPanesOwed = host.panes;
            host.window = { ...savedWinVis, visible: false };
            host.watches.at(-1).fire(["owed.ts"]);
            await settle();
            let releaseDiff = null;
            calls.deferDiff = new Promise((r) => (releaseDiff = r));
            host.window = { ...savedWinVis, visible: true };
            view.render(cx);
            await settle();
            const beforeOwed = calls.diff;
            host.window = { ...savedWinVis, visible: false };
            host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
            releaseDiff();
            await settle();
            host.panes = savedPanesOwed;
            host.window = { ...savedWinVis, visible: true };
            view.render(cx);
            await settle();
            assert.equal(calls.diff, beforeOwed + 1, `${name}: rows dropped mid-fetch are fetched again on return`);

            // Focus moving before the debounce wakes: the new location's render makes the only request.
            const savedPanesDiff = host.panes;
            host.watches.at(-1).fire(["vis.ts"]);
            await flushAsync();
            const beforeMove = calls.diff;
            host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
            try {
              await settle();
              view.render(cx);
              await settle();
              assert.equal(calls.diff, beforeMove + 1, `${name}: one request for the new location`);
            } finally {
              host.panes = savedPanesDiff;
            }
          }
        } finally {
          view.close();
        }
      };
      try {
        await checkPanel("keep-diff", "diff", "diff");
        await checkPanel("keep-files", "files", "files");
        console.log("PASS window-visibility: hidden diff/files panels pause watch reloads and resume on show");
      } finally {
        host.window = savedWinVis;
        host.rpcHandler = savedRpcVis;
        host.wsMockActive = savedWsVis;
        resetLayout();
      }
    }
  });

  const mountDiffWithAnswers = async (first) => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { host, clock, core, mountView, collectText, flushAsync, resetLayout, seedWorkspace } = drv;
    seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    const calls = [];
    const state = { answer: first };
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method !== "fs.diff") return {};
      calls.push(params.cwd);
      const answer = await state.answer;
      if (answer instanceof Error) throw answer;
      return { cwd: params.cwd, repoRoot: null, statusLines: [], diffLines: [], truncated: false, ...answer };
    };
    resetLayout({ panelTab: "diff" });
    const { view, cx } = mountView("keep-diff");
    const settle = async () => {
      await flushAsync();
      await clock.advance(300);
      await flushAsync();
    };
    const text = () => collectText(view.render(cx)).join("\n");
    const setCwd = (cwd) => {
      host.spaces = host.spaces.map((s) => ({ ...s, folder: cwd }));
      host.panes = host.panes.map((p) => ({ ...p, cwd }));
    };
    view.render(cx);
    await settle();
    return { drv, host, core, view, cx, calls, state, flushAsync, settle, text, setCwd };
  };
  const patchAnswer = (name, line, extra = {}) => ({
    repoRoot: "/tmp/alpha",
    repoPrefix: "",
    statusLines: [` M ${name}`],
    diffLines: [`diff --git a/${name} b/${name}`, "@@ -1 +1 @@", `+${line}`].map((text) => ({ kind: " ", text })),
    ...extra,
  });

  test("keep-diff: an error beside a known repository draws the patch and keeps watching", async () => {
    const { host, core, view, calls, state, flushAsync, settle, text } = await mountDiffWithAnswers(
      patchAnswer("part.ts", "PARTIAL_LINE", { statusLines: [], error: "status timed out" })
    );
    const partial = text();
    assert.ok(partial.includes("status timed out"), "the error is shown");
    assert.ok(partial.includes("PARTIAL_LINE"), "with the patch that arrived");
    const watch = host.watches.at(-1);
    assert.ok(watch && !watch.settled, "the repository is watched");

    watch.fire(["/tmp/alpha/a"]);
    await settle();
    assert.equal(calls.length, 2, "a change asks again");
    for (const p of ["b", "c", "d"]) {
      host.watches.at(-1).fire([`/tmp/alpha/${p}`]);
      await flushAsync();
    }
    await settle();
    assert.equal(calls.length, 3, "changes during a lasting failure share one debounced request");
    await settle();
    assert.equal(calls.length, 3, "a failure alone never asks again");

    state.answer = { repoRoot: "/tmp/alpha", error: "all timed out" };
    host.watches.at(-1).fire(["/tmp/alpha/a"]);
    await settle();
    const kept = text();
    assert.ok(kept.includes("all timed out") && kept.includes("PARTIAL_LINE"), "an empty failure keeps the rows");

    state.answer = patchAnswer("part.ts", "FRESH_LINE");
    host.watches.at(-1).fire(["/tmp/alpha/a"]);
    await settle();
    const fresh = text();
    assert.ok(fresh.includes("FRESH_LINE") && !fresh.includes("timed out"), "success replaces rows and error");
    assert.ok(!fresh.includes(core.t("diff.loading")));
    view.close();
  });

  test("keep-diff: a repository known only by an error never reads as clean", async () => {
    const { core, view, cx, state, settle, text, drv } = await mountDiffWithAnswers({
      repoRoot: "/tmp/alpha",
      error: "all timed out",
    });
    const first = text();
    assert.ok(first.includes("all timed out") && !first.includes(core.t("diff.clean")));
    drv.resetLayout({ panelHidden: true });
    view.render(cx);
    drv.resetLayout({ panelTab: "diff" });
    state.answer = new Promise(() => {});
    const reopened = text();
    assert.ok(reopened.includes("all timed out") && !reopened.includes(core.t("diff.clean")), "nor after reopening");
    await settle();
    assert.ok(!text().includes(core.t("diff.clean")), "nor while the next request runs");
    view.close();
  });

  test("keep-diff: a failed refresh keeps the loaded rows and the watch, then recovers", async () => {
    const { drv, host, view, cx, calls, state, settle, text } = await mountDiffWithAnswers(
      patchAnswer("ok.ts", "LOADED_LINE")
    );
    assert.ok(text().includes("LOADED_LINE"));
    state.answer = new Error("rpc timeout");
    host.watches.at(-1).fire(["/tmp/alpha/a"]);
    await settle();
    assert.equal(calls.length, 2);
    assert.ok(view.error, "the failure is reported");
    const failed = text();
    assert.ok(failed.includes(view.error) && failed.includes("LOADED_LINE"), "above the last rows");
    assert.ok(!host.watches.at(-1).settled, "the watch survives");

    drv.resetLayout({ panelHidden: true });
    view.render(cx);
    drv.resetLayout({ panelTab: "diff" });
    assert.ok(text().includes("LOADED_LINE"), "reopening keeps the rows");
    await settle();
    assert.ok(text().includes("LOADED_LINE"), "also when that refresh fails too");
    assert.ok(!host.watches.at(-1).settled, "and watches again");

    state.answer = patchAnswer("ok.ts", "RECOVERED_LINE");
    host.watches.at(-1).fire(["/tmp/alpha/a"]);
    await settle();
    assert.ok(text().includes("RECOVERED_LINE"));
    assert.equal(view.error, null, "the next success clears the error");
    view.close();
  });

  test("keep-diff: a location that never loaded shows only its error and retries on a change", async () => {
    const { host, view, state, settle, text } = await mountDiffWithAnswers({
      ...patchAnswer("x.ts", "UNPLACED"),
      repoRoot: null,
      error: "rev-parse timed out",
    });
    const failed = text();
    assert.ok(failed.includes("rev-parse timed out") && !failed.includes("UNPLACED") && !failed.includes("+1"));
    state.answer = patchAnswer("ok.ts", "FIRST_LINE");
    host.watches.at(-1).fire(["/tmp/alpha/a"]);
    await settle();
    const loaded = text();
    assert.ok(loaded.includes("FIRST_LINE") && !loaded.includes("timed out"));
    view.close();
  });

  test("keep-diff: an error leaves with its location, and a late answer cannot bring it or its rows back", async () => {
    const { drv, host, core, view, cx, state, settle, text, setCwd } = await mountDiffWithAnswers({
      error: "git failed on A",
    });
    assert.ok(text().includes("git failed on A"));
    setCwd("");
    assert.ok(text().includes(core.t("diff.noWorkspace")));
    await settle();
    drv.resetLayout({ panelHidden: true });
    view.render(cx);
    drv.resetLayout({ panelTab: "diff" });
    const reopened = text();
    assert.ok(
      reopened.includes(core.t("diff.noWorkspace")) && !reopened.includes("git failed on A"),
      "reopening without a workspace shows no old error"
    );
    await settle();

    let answerA = null;
    state.answer = new Promise((r) => (answerA = r));
    setCwd("/tmp/alpha");
    view.render(cx);
    await settle();
    state.answer = patchAnswer("b.ts", "B_LINE", { repoRoot: "/tmp/beta" });
    setCwd("/tmp/beta");
    view.render(cx);
    await settle();
    const watch = host.watches.at(-1);
    answerA(patchAnswer("a.ts", "A_LATE", { error: "late failure" }));
    await settle();
    assert.equal(view.repoRoot, "/tmp/beta");
    assert.ok(!watch.settled && host.watches.at(-1) === watch, "B's watch is untouched");
    const onB = text();
    assert.ok(onB.includes("B_LINE") && !onB.includes("A_LATE") && !onB.includes("late failure"));
    view.close();
  });

  test("keep-files: a folder whose first listing failed is watched and lists again on a change", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const { host, clock, core, mountView, flushAsync } = drv;
    drv.seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    let error = "listing timed out";
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) =>
      method === "fs.files"
        ? { cwd: params.path, entries: error ? [] : ["back.ts"], total: error ? 0 : 1, hasMore: false, error }
        : {};
    drv.resetLayout({ panelTab: "files" });
    const { view, cx } = mountView("keep-files");
    view.render(cx);
    await flushAsync();
    assert.equal(view.loadError, "listing timed out");
    error = null;
    const watch = host.watches.at(-1);
    assert.ok(watch && !watch.settled, "the folder is watched despite the error");
    watch.fire(["/tmp/alpha/back.ts"]);
    await flushAsync();
    await clock.advance(300);
    await flushAsync();
    assert.deepEqual(view.entries, ["back.ts"]);
    assert.equal(view.loadError, null);
    view.close();
  });

  test("right panel: file diff focus, Show in Files, active-file routes, loading feedback & narrow head", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, collectIds, collectText, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    core.clearToast();
    await flushAsync();
    const listings = {
      "/tmp/alpha": ["notes/", "src/", "README.md"],
      "/tmp/alpha/src": ["lib/", "app.js", "my file.ts"],
    };
    let holdFiles = null;
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) => {
      if (method === "fs.diff") {
        return {
          cwd: params.cwd,
          repoRoot: "/tmp/alpha",
          repoPrefix: "",
          statusLines: [" M src/app.js", "R  old.ts -> src/my file.ts", " D gone.ts", "?? todo.md", "?? notes/"],
          diffLines: [
            { kind: "d", text: "diff --git a/src/app.js b/src/app.js" },
            { kind: " ", text: "index 1111111..2222222 100644" },
            { kind: " ", text: "--- a/src/app.js" },
            { kind: " ", text: "+++ b/src/app.js" },
            { kind: "@", text: "@@ -1 +1 @@" },
            { kind: "-", text: "-APP_OLD" },
            { kind: "+", text: "+APP_NEW" },
            { kind: "d", text: "diff --git a/old.ts b/src/my file.ts" },
            { kind: "+", text: "+RENAMED_LINE" },
            { kind: "d", text: "diff --git a/gone.ts b/gone.ts" },
            { kind: " ", text: "deleted file mode 100644" },
            { kind: "@", text: "@@ -1,2 +0,0 @@" },
            { kind: "-", text: "-GONE_LINE" },
            { kind: " ", text: "--- REMOVED_COMMENT" },
          ],
          truncated: false,
        };
      }
      if (method === "fs.files") {
        if (holdFiles) await holdFiles.promise;
        const entries = listings[params.path];
        return entries
          ? { cwd: params.path, entries, total: entries.length, hasMore: false, partial: false, error: null }
          : { cwd: params.path, entries: [], total: 0, hasMore: false, partial: false, error: "Not found" };
      }
      return {};
    };
    const lastSelect = () => host.runs.filter((r) => r.cmd === "layout.select").at(-1)?.args?.child;

    // --- Changes: rows resolve git status paths; a row narrows the diff to that file ---
    resetLayout({ panelTab: "diff" });
    const dm = mountView("keep-diff");
    dm.view.render(dm.cx);
    await flushAsync();
    let dTree = dm.view.render(dm.cx);
    const dIds = collectIds(dTree);
    for (const p of ["/tmp/alpha/src/app.js", "/tmp/alpha/src/my file.ts", "/tmp/alpha/gone.ts", "/tmp/alpha/notes"]) {
      assert.ok(dIds.includes(`diff-file-${p}`), `Changes lists ${p} (renames resolve to the new path)`);
    }
    assert.ok(dIds.includes("diff-file-/tmp/alpha/src/app.js-open"), "a modified file can open in the main view");
    assert.ok(!dIds.includes("diff-file-/tmp/alpha/gone.ts-open"), "a deleted file offers no Open");
    assert.ok(!dIds.includes("diff-file-/tmp/alpha/notes-open"), "an untracked folder offers no Open");
    assert.equal(nodeProps(findById(dTree, "keep-diff-patch").node).count, 8, "git header lines take no row");
    const patchTxt = collectText(findById(dTree, "keep-diff-patch").node);
    assert.ok(!patchTxt.some((s) => /^(index |deleted file mode |@@|.*[ab]\/src\/app\.js)/.test(s)));
    assert.ok(patchTxt.includes("my file.ts"), "a file row names the file");
    assert.ok(patchTxt.includes("-- REMOVED_COMMENT"), "a removed line that starts with -- is not a header");

    clickElement(dTree, "diff-file-/tmp/alpha/src/app.js");
    dTree = dm.view.render(dm.cx);
    let dTxt = collectText(dTree).join("\n");
    assert.ok(dTxt.includes("APP_NEW") && !dTxt.includes("RENAMED_LINE"), "focus shows only that file's diff");
    const originalRoot = dm.view.repoRoot;
    const originalCwd = dm.view.cwd;
    try {
      dm.view.repoRoot = "/private/tmp/alpha";
      dm.view.cwd = "/tmp/alias/src";
      dm.view.repoPrefix = "src/";
      dm.view._filesByPath = null;
      assert.ok(
        dm.view.patchFilesAt("/tmp/alias/src/app.js")[0]?.lines.some((line) => line.text === "APP_NEW"),
        "Symlinked working folder resolves hunks"
      );
      assert.ok(
        dm.view.patchFilesAt("/tmp/alias/gone.ts")[0]?.lines.some((line) => line.text === "GONE_LINE"),
        "A sibling above the working folder resolves too"
      );
    } finally {
      dm.view.repoRoot = originalRoot;
      dm.view.cwd = originalCwd;
      dm.view.repoPrefix = "";
      dm.view._filesByPath = null;
    }
    assert.equal(nodeProps(findById(dTree, "keep-diff-patch:/tmp/alpha/src/app.js").node).count, 3);
    assert.ok(collectIds(dTree).includes("diff-all-changes"), "focus offers a way back to all changes");
    assert.equal(nodeProps(findById(dTree, "diff-file-/tmp/alpha/src/app.js").node).bg, core.C().selected);

    clickElement(dTree, "diff-file-/tmp/alpha/src/my file.ts");
    dTxt = collectText(dm.view.render(dm.cx)).join("\n");
    assert.ok(dTxt.includes("RENAMED_LINE") && !dTxt.includes("APP_NEW"), "a renamed file maps to its b/ path");

    clickElement(dm.view.render(dm.cx), "diff-file-/tmp/alpha/todo.md");
    dTree = dm.view.render(dm.cx);
    assert.ok(collectIds(dTree).includes("diff-focus-empty"), "a file with no diff says so");
    assert.ok(collectText(dTree).includes(core.t("diff.noFileDiff")));

    clickElement(dTree, "diff-all-changes");
    dTree = dm.view.render(dm.cx);
    assert.equal(dm.view.focusPath, null, "All changes clears the focus");
    assert.equal(nodeProps(findById(dTree, "keep-diff-patch").node).count, 8);

    // Clicking the focused row again also returns to all changes.
    clickElement(dTree, "diff-file-/tmp/alpha/src/app.js");
    clickElement(dm.view.render(dm.cx), "diff-file-/tmp/alpha/src/app.js");
    assert.equal(dm.view.focusPath, null, "the focused row toggles back to all changes");

    // --- Changes -> Files: Show in Files lands on the row without opening it ---
    host.shared.delete("keep.fileStage");
    clickElement(dm.view.render(dm.cx), "diff-file-/tmp/alpha/src/app.js-reveal");
    const revealReq = host.shared.get("keep.fileLinkRequest");
    assert.equal(revealReq?.reveal, true);
    assert.equal(revealReq?.path, "/tmp/alpha/src/app.js");
    assert.equal(lastSelect(), "files", "Show in Files switches to the Files tab");
    const fm = mountView("keep-files");
    fm.view.render(fm.cx);
    await flushAsync();
    let fTree = fm.view.render(fm.cx);
    assert.equal(fm.view.cwd, "/tmp/alpha/src", "Files opens the folder holding the file");
    assert.equal(fm.view.revealName, "app.js", "Files highlights the revealed entry");
    assert.equal(core.getThreadFileStage("tb1").files.length, 0, "Show in Files does not open the file");
    assert.equal(nodeProps(findById(fTree, "files-row-:/tmp/alpha/src/app.js").node).bg, core.C().selected);
    const fTxt = collectText(fTree).join("\n");
    assert.ok(fTxt.includes("alpha/") && fTxt.includes("src"), "crumb shows the path from the workspace root");
    assert.ok(collectIds(fTree).includes("files-root"), "below the root, Files offers a way back to it");

    // Clicking another row drops the reveal highlight.
    nodeHandler(findById(fTree, "keep-files-list").node, "item_click")("my file.ts", fm.cx);
    assert.equal(fm.view.revealName, null, "a row click replaces the reveal highlight");

    // --- Loading feedback: old rows stay, dimmed only after a delay (no flicker on fast loads) ---
    let release;
    holdFiles = { promise: new Promise((r) => (release = r)) };
    clickElement(fm.view.render(fm.cx), "files-root");
    await flushAsync();
    fTree = fm.view.render(fm.cx);
    const wrap = nodeProps(findById(fTree, "files-list-wrap").node);
    assert.equal(wrap.opacity, 0.55, "rows dim while a folder switch is in flight");
    assert.ok(wrap.transition?.[1]?.delay > 0, "the dim waits, so quick loads never flash");
    assert.equal(nodeProps(findById(fTree, "files-busy").node).opacity, 1, "header busy bar shows during the load");
    assert.equal(
      nodeProps(findById(fTree, "keep-files-list").node).count,
      3,
      "the previous folder's rows stay on screen while loading"
    );
    holdFiles = null;
    release();
    await flushAsync();
    fTree = fm.view.render(fm.cx);
    assert.equal(fm.view.cwd, "/tmp/alpha");
    assert.equal(nodeProps(findById(fTree, "files-list-wrap").node).opacity, 1);
    assert.equal(nodeProps(findById(fTree, "files-busy").node).opacity, 0);
    assert.ok(!collectIds(fTree).includes("files-root"), "at the root there is no Back to root");

    // --- Files active-file strip: locate in tree and jump to its diff ---
    core.openFileInStage("tb1", { path: "/tmp/alpha/src/app.js", machine: null, preview: true, switchMode: "keep" });
    fTree = fm.view.render(fm.cx);
    assert.ok(collectIds(fTree).includes("files-active"), "Files shows the file open in the main view");
    assert.equal(
      collectText(findById(fTree, "files-active").node)[0],
      core.t("files.openTag"),
      "the strip says why first"
    );
    const order = collectIds(fTree);
    assert.ok(order.indexOf("files-active") > order.indexOf("files-list-wrap"), "the strip stands under the tree");
    clickElement(fTree, "files-reveal-active");
    await flushAsync();
    assert.equal(fm.view.cwd, "/tmp/alpha/src", "Show current file walks the tree to it");
    assert.equal(fm.view.revealName, "app.js");

    host.runs.length = 0;
    clickElement(fm.view.render(fm.cx), "files-view-diff");
    assert.equal(host.shared.get("keep.diffFocusRequest")?.path, "/tmp/alpha/src/app.js");
    assert.equal(lastSelect(), "diff", "View this file's changes switches to Changes");
    dTxt = collectText(dm.view.render(dm.cx)).join("\n");
    assert.equal(dm.view.focusPath, "/tmp/alpha/src/app.js", "Changes opens narrowed to the file");
    assert.ok(dTxt.includes("APP_NEW") && !dTxt.includes("GONE_LINE"));
    await flushAsync();
    assert.equal(host.shared.get("keep.diffFocusRequest") ?? null, null, "the focus request is consumed once");

    // A request for another machine is ignored; moving to another workspace drops the focus.
    dm.view.setFocus(null, dm.cx);
    host.shared.set("keep.diffFocusRequest", {
      id: "other-machine",
      tabId: "tb1",
      at: Date.now(),
      path: "/tmp/alpha/src/app.js",
      machine: "gpu-box",
      line: null,
      column: null,
      dir: false,
      openedPanel: false,
    });
    dm.view.render(dm.cx);
    assert.equal(dm.view.focusPath, null, "a focus request from another machine never applies here");
    host.shared.set("keep.diffFocusRequest", {
      id: "other-thread",
      tabId: "tb2",
      at: Date.now(),
      machine: null,
      path: "/tmp/alpha/src/app.js",
    });
    dm.view.render(dm.cx);
    assert.equal(dm.view.focusPath, null, "a stale cross-panel request from a prior thread is ignored");
    dm.view.setFocus("/tmp/alpha/src/app.js", dm.cx);
    const savedPanes = host.panes;
    host.panes = host.panes.map((p) => (p.pane === "p1" ? { ...p, cwd: "/tmp/beta" } : p));
    try {
      dm.view.render(dm.cx);
      assert.equal(dm.view.focusPath, null, "a new workspace never keeps another project's focused file");
      await flushAsync();
    } finally {
      host.panes = savedPanes;
    }

    // Revealing a file that is no longer listed lands on its folder and says so.
    resetLayout({ panelTab: "diff" });
    dm.view.render(dm.cx);
    await flushAsync();
    clickElement(dm.view.render(dm.cx), "diff-file-/tmp/alpha/gone.ts-reveal");
    fm.view.render(fm.cx);
    await flushAsync();
    assert.equal(fm.view.cwd, "/tmp/alpha");
    assert.equal(fm.view.revealName, null, "a missing entry is not highlighted");
    assert.equal(core.getUi().toast?.message, core.t("files.revealMissing", { name: "gone.ts" }));
    core.clearToast();

    // --- Narrow panel: headers keep their actions; the tab bar goes icon-only ---
    const ph = mountView("keep-panel-head");
    let phTree = ph.view.render(ph.cx);
    nodeHandler(phTree, "size_change")({ width: 220, height: 42 }, ph.cx);
    phTree = ph.view.render(ph.cx);
    assert.equal(ph.view.compact, true);
    assert.ok(!collectText(phTree).includes(core.t("panelHead.files")), "a narrow tab bar shows icons only");
    clickElement(phTree, "ph-tab-diff");
    assert.equal(lastSelect(), "diff", "an icon-only tab still switches");
    resetLayout({ panelTab: "files" });
    fTree = fm.view.render(fm.cx);
    for (const id of ["files-refresh", "files-up"]) {
      assert.ok(collectIds(fTree).includes(id), `Files header keeps ${id} beside a long crumb`);
    }

    ph.view.close();
    fm.view.close();
    dm.view.close();
  });

  test("keep-diff: a short file list starts folded unless it alone names a file, and the user's choice wins", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, collectIds, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    const names = ["a.ts", "b.ts", "c.ts", "d.ts"];
    let statusLines = [];
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) =>
      method === "fs.diff"
        ? {
            cwd: params.cwd,
            repoRoot: "/tmp/alpha",
            repoPrefix: "",
            statusLines,
            diffLines: names.flatMap((n) =>
              [`diff --git a/${n} b/${n}`, "@@ -1 +1 @@", "-x", "+y"].map((text) => ({ kind: " ", text }))
            ),
            truncated: false,
          }
        : {};
    resetLayout({ panelTab: "diff" });
    const load = async (lines) => {
      const { view, cx } = mountView("keep-diff");
      statusLines = lines;
      view.render(cx);
      await flushAsync();
      const listed = () => collectIds(view.render(cx)).includes("diff-file-/tmp/alpha/a.ts");
      return { view, cx, listed };
    };
    const modified = names.map((n) => ` M ${n}`);
    const four = await load(modified);
    assert.equal(four.listed(), true, "four files are listed");
    four.view.close();
    const untracked = await load([modified[0], "?? todo.md"]);
    assert.equal(untracked.listed(), true, "a file without a patch keeps the list open");
    untracked.view.close();

    const three = await load(modified.slice(0, 3));
    assert.equal(three.listed(), false, "three files start folded");
    statusLines = modified;
    await three.view.refresh(three.cx);
    assert.equal(three.listed(), false, "a reload does not move the list");
    clickElement(three.view.render(three.cx), "diff-files-toggle");
    assert.equal(three.listed(), true, "the list button unfolds");
    clickElement(three.view.render(three.cx), "diff-hdr-files");
    assert.equal(three.listed(), false, "so does the row, once per click");
    clickElement(three.view.render(three.cx), "diff-hdr-files");
    for (const lines of [[], modified.slice(0, 1)]) {
      statusLines = lines;
      await three.view.refresh(three.cx);
    }
    assert.equal(three.listed(), true, "the user's choice outlives a clean tree");
    three.view.close();
  });

  test("keep-diff: every listed language colors its own keywords and leaves member names plain", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, collectText, flushAsync } = drv;
    drv.seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    const cases = {
      "a.ts": [
        "export async function run() { return [...new Set(await load.new())]; }",
        "export async function return new await",
      ],
      "a.java": ["final var x = new Foo().record;", "final var new"],
      "a.kt": ["suspend fun go() = when (x) {", "suspend fun when"],
      "a.swift": ["guard let x = try await load() else { return }", "guard let try await else return"],
      "a.dart": ["await new Foo();", "await new"],
      "a.cpp": ["constexpr auto p = new Foo();", "constexpr auto new"],
      "a.cs": ["foreach (var x in await Load()) new Foo();", "foreach var in await new"],
      "a.php": ["foreach ($xs as $x) { echo new Foo; }", "foreach as echo new"],
      "a.scala": ["given x = new Foo", "given new"],
      "a.rs": ["pub async fn go() { dyn_call().await; Foo::new() }", "pub async fn await"],
      "a.go": ["for i := range match { defer end() }", "for range defer"],
      "a.py": ["async with end as module: await then", "async with as await"],
      "a.rb": ["rescue unless async then end", "rescue unless then end"],
      "a.sh": ["while true; do continue; done", "while do continue done"],
    };
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) =>
      method === "fs.diff"
        ? {
            cwd: params.cwd,
            repoRoot: "/tmp/alpha",
            repoPrefix: "",
            statusLines: [" M a.ts"],
            diffLines: Object.entries(cases).flatMap(([name, [code]]) =>
              [`diff --git a/${name} b/${name}`, "@@ -0,0 +1 @@", `+${code}`].map((text) => ({ kind: " ", text }))
            ),
            truncated: false,
          }
        : {};
    core.setFileViewerSoftWrap(false);
    resetLayout({ panelTab: "diff" });
    const { view, cx } = mountView("keep-diff");
    view.render(cx);
    await flushAsync();
    const keyword = core.editorSyntaxColors([core.C().canvas, core.C().doneSurface, core.C().errorSurface]).keyword;
    for (const [name, [, expected]] of Object.entries(cases)) {
      view.setFocus(`/tmp/alpha/${name}`, cx);
      const row = nodeChildren(findById(view.render(cx), `keep-diff-patch:/tmp/alpha/${name}`).node)[1];
      const words = nodeChildren(nodeChildren(row)[2])
        .filter((p) => nodeProps(p).text_color === keyword)
        .map((p) => collectText(p)[0]);
      assert.equal(words.join(" "), expected, name);
    }
    view.close();
  });

  test("keep-diff: file heads, notes and line numbers for every kind of change, and shared wrapping", async () => {
    const drv = createUiDriver();
    activeDrv = drv;
    const { host, resetLayout, mountView, core, findById, collectText, clickElement, flushAsync } = drv;
    drv.seedWorkspace();
    core.stopDaemonSync({ disconnect: true });
    await flushAsync();
    const long = `  const total = ${"value + ".repeat(20)}0;`;
    const patch = [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+++two",
      "\\ No newline at end of file",
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "index 1111111..0000000",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-last",
      "diff --git a/src/old name.ts b/src/new name.ts",
      "similarity index 90%",
      "rename from src/old name.ts",
      "rename to src/new name.ts",
      "index 1111111..2222222 100644",
      "--- a/src/old name.ts\t",
      "+++ b/src/new name.ts\t",
      "@@ -9,3 +9,4 @@ function load() {",
      " keep",
      "-old",
      "+new",
      "+more",
      " after",
      "@@ -140,2 +141,1 @@",
      " tail",
      "-cut",
      "diff --git a/run.sh b/run.sh",
      "old mode 100644",
      "new mode 100755",
      "diff --git a/logo.png b/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/logo.png and b/logo.png differ",
      "diff --git a/empty.txt b/empty.txt",
      "new file mode 100644",
      "index 0000000..e69de29",
      "diff --git a/long.ts b/long.ts",
      "--- a/long.ts",
      "+++ b/long.ts",
      "@@ -1 +1,3 @@",
      `+${long}`,
      "+  cache.delete(id); // don't return \"x",
    ];
    host.wsMockActive = true;
    host.rpcHandler = async (method, params) =>
      method === "fs.diff"
        ? {
            cwd: params.cwd,
            repoRoot: "/tmp/alpha",
            repoPrefix: "",
            statusLines: [" M long.ts"],
            diffLines: patch.map((text) => ({ kind: " ", text })),
            truncated: false,
          }
        : {};
    resetLayout({ panelTab: "diff" });
    const { view, cx } = mountView("keep-diff");
    view.render(cx);
    await flushAsync();
    const list = (path) => findById(view.render(cx), `keep-diff-patch:/tmp/alpha/${path}`).node;
    const rowsOf = (path) => {
      view.setFocus(`/tmp/alpha/${path}`, cx);
      return nodeChildren(list(path)).map((row) => {
        const cells = nodeChildren(row);
        // The number cell holds the old and the new number side by side.
        // A code row is number, sign and code; the code is cut where its color changes.
        return (cells.length === 3 ? cells.map((cell) => collectText(cell).join("")) : collectText(row)).filter(
          Boolean
        );
      });
    };

    assert.deepEqual(rowsOf("new.ts"), [
      ["A", "new.ts", core.t("diff.tagNew"), "+2"],
      ["1", "+", "one"],
      ["2", "+", "++two"],
      [core.t("diff.noNewline")],
    ]);
    assert.deepEqual(rowsOf("gone.ts"), [
      ["D", "gone.ts", core.t("diff.tagDeleted"), "-1"],
      ["1", "-", "last"],
    ]);
    assert.deepEqual(rowsOf("src/new name.ts"), [
      ["R", "new name.ts", "src", core.t("diff.tagRenamed"), "+2", "-2"],
      [core.t("diff.fromPath", { path: "src/old name.ts" })],
      ["…", "function load() {"],
      ["99", "keep"],
      ["10", "-", "old"],
      ["10", "+", "new"],
      ["11", "+", "more"],
      ["1112", "after"],
      ["…"],
      ["140141", "tail"],
      ["141", "-", "cut"],
    ]);
    assert.deepEqual(rowsOf("run.sh"), [
      ["M", "run.sh"],
      [core.t("diff.modeChange", { from: "100644", to: "100755" })],
    ]);
    assert.deepEqual(rowsOf("logo.png"), [["M", "logo.png"], [core.t("diff.binary")]]);
    assert.deepEqual(rowsOf("empty.txt"), [["A", "empty.txt", core.t("diff.tagNew")], [core.t("diff.emptyFile")]]);

    // Wrapping splits a long line into numbered-once rows that lose no text; the toggle is the viewer's setting.
    rowsOf("long.ts");
    nodeHandler(findById(view.render(cx), "diff-patch-area").node, "size_change")({ width: 400, height: 400 }, cx);
    const rows = rowsOf("long.ts").slice(1);
    const wrapped = rows.slice(
      0,
      rows.findIndex((r) => r[0] === "2")
    );
    assert.ok(wrapped.length > 2, "a line wider than the panel wraps");
    assert.deepEqual(wrapped[0].slice(0, 2), ["1", "+"]);
    assert.ok(
      wrapped.slice(1).every((r) => r.length === 1 && r[0].startsWith("    ")),
      "the rest hangs under the indent"
    );
    assert.equal(wrapped.map((r) => r.at(-1).trimStart()).join(""), long.trimStart());
    assert.equal(nodeProps(list("long.ts")).rowH.length, nodeProps(list("long.ts")).count);
    clickElement(view.render(cx), "diff-wrap-toggle");
    assert.equal(core.getFileViewerSoftWrap(), false);
    assert.deepEqual(rowsOf("long.ts")[1], ["1", "+", long]);
    const pieces = nodeChildren(nodeChildren(nodeChildren(list("long.ts"))[1])[2]);
    const colored = pieces.filter((p) => nodeProps(p).text_color).map((p) => collectText(p)[0]);
    assert.deepEqual(colored, ["const", "0"], "keywords and numbers are colored, names stay plain");
    const second = nodeChildren(nodeChildren(nodeChildren(list("long.ts"))[2])[2]);
    assert.deepEqual(
      second.filter((p) => nodeProps(p).text_color).map((p) => collectText(p)[0]),
      ["// don't return \"x"],
      "a method named like a keyword stays plain and a comment hides what is in it"
    );

    // Scrolled sideways, the head and notes move back by the same distance; the code does not.
    view._patchScrolls.get("/tmp/alpha/long.ts")._mockOffset = { x: 120, y: 0 };
    const [head, code] = nodeChildren(list("long.ts"));
    assert.equal(nodeProps(nodeChildren(head)[0]).left, 120, "the file head stays in view");
    assert.ok(nodeChildren(code).every((cell) => nodeProps(cell).left === undefined));
    rowsOf("new.ts");
    assert.equal(nodeProps(nodeChildren(nodeChildren(list("new.ts"))[0])[0]).left, 0, "each file has its own scroll");
    view.close();
  });

  test("#128: opening a file link full screen focuses the viewer for immediate Ctrl+F", async () => {
    const drv = createUiDriver({ virtualClock: true });
    activeDrv = drv;
    const {
      host,
      core,
      mountView,
      loadModuleFile,
      JS_ROOT,
      layoutJson,
      linksMod,
      fileStageMod,
      findById,
      flushAsync,
      makeCx,
    } = drv;
    drv.seedWorkspace();

    const files = {
      "/w/src/a.ts": "export const alpha = 1;\nexport const beta = 2;\n",
      "/w/src/b.ts": "export const gamma = 3;\n",
    };
    host.readTextFileImpl = async (p) => files[p] ?? null;
    host.layout = JSON.parse(JSON.stringify(layoutJson));
    host.shared.delete("keep.fileStage");
    host.shared.delete("keep.activePopup");
    host.wsMockActive = true;
    host.rpcHandler = async () => ({ error: "daemon read unavailable" });

    const linkJs = loadModuleFile(path.join(JS_ROOT, "mods", "keep-files", "link.js"), {
      "./keep_links.js": linksMod,
      "./keep_file_stage.js": fileStageMod,
    });
    const applyLayoutRuns = () => {
      for (const r of host.runs) {
        if (r.cmd !== "layout.show" && r.cmd !== "layout.hide") continue;
        const node = core.findLayoutNode(host.layout, r.args?.id);
        if (node) node.hidden = r.cmd === "layout.hide";
      }
      host.runs.length = 0;
    };

    const { view: fv, cx: fvCx } = mountView("keep-file-viewer", { slot: "right" });
    fv.render(fvCx);
    await flushAsync();
    assert.equal(fv.focusHandle.focusCalls, 0, "hidden viewer does not claim focus on mount");

    // 1. Ctrl-clicking a terminal file link opens full screen and focuses viewer without an extra click.
    assert.equal(
      await linkJs.handleLink({
        link: { kind: "file", raw: "src/a.ts", path: "/w/src/a.ts", line: null, column: null },
        source: { terminal: "t1", machine: null, cwd: "/w", pane: "p1", tab: "tb1", space: "sp1" },
      }),
      "handled"
    );
    core.syncHostChrome();
    applyLayoutRuns();
    let tree = fv.render(fvCx);
    await flushAsync();
    assert.ok(fv.focusHandle.focusCalls >= 1, "viewer focuses its focusHandle when opened from a link");

    // Pressing Ctrl+F right away opens the find bar with no click on the document.
    tree = fv.render(fvCx);
    const root = findById(tree, "keep-file-viewer-right").node;
    nodeHandler(root, "keydown")({ key: "f", keystroke: "ctrl-f", modifiers: { control: true } }, makeCx());
    assert.equal(fv.findOpen, true, "Ctrl+F opens find bar immediately after link open");
    const callsWhileFindOpen = fv.focusHandle.focusCalls;
    drv.clock.advance(50);
    await flushAsync();
    assert.equal(fv.focusHandle.focusCalls, callsWhileFindOpen, "delayed focus never steals focus from open find bar");
    fv.closeFind(fvCx);

    // 2. Opening a second link while already visible re-focuses via focusNonce.
    const callsBeforeSecond = fv.focusHandle.focusCalls;
    assert.equal(
      await linkJs.handleLink({
        link: { kind: "file", raw: "src/b.ts", path: "/w/src/b.ts", line: null, column: null },
        source: { terminal: "t1", machine: null, cwd: "/w", pane: "p1", tab: "tb1", space: "sp1" },
      }),
      "handled"
    );
    core.syncHostChrome();
    applyLayoutRuns();
    fv.render(fvCx);
    await flushAsync();
    assert.ok(fv.focusHandle.focusCalls > callsBeforeSecond, "focusNonce re-focuses an already visible viewer");
    drv.clock.advance(50);
    await flushAsync();

    // 3. focusFiles: false keeps focus out of the viewer.
    const callsBeforeNoFocus = fv.focusHandle.focusCalls;
    core.openFileInStage("tb1", {
      path: "/w/src/a.ts",
      name: "a.ts",
      machine: null,
      preview: false,
      switchMode: "file_full",
      focusFiles: false,
    });
    fv.render(fvCx);
    await flushAsync();
    drv.clock.advance(50);
    await flushAsync();
    assert.equal(fv.focusHandle.focusCalls, callsBeforeNoFocus, "focusFiles: false does not steal focus");

    // 4. Active popup guard prevents delayed focus from stealing keyboard input.
    const callsBeforePopup = fv.focusHandle.focusCalls;
    host.shared.set("keep.activePopup", { open: true });
    core.openFileInStage("tb1", {
      path: "/w/src/b.ts",
      name: "b.ts",
      machine: null,
      preview: false,
      switchMode: "file_full",
      focusFiles: true,
    });
    fv.render(fvCx);
    await flushAsync();
    drv.clock.advance(50);
    await flushAsync();
    assert.equal(fv.focusHandle.focusCalls, callsBeforePopup, "active popup blocks viewer auto-focus");
    host.shared.delete("keep.activePopup");

    fv.close();
  });
});
