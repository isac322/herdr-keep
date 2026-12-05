import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { agents, checking, notify, panes, shared, spaces, terminals } from "herdr";
import type { Color, KeepCx, KeepUiState, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  hostCodeFont,
  t,
  AGENT_DEFS,
  renderAgentIcon,
  renderProjectIcon,
  classifyThread,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  isInputFocused,
  anyInputFocused,
  flexTruncateText,
  zedBtn,
  zedFloatCard,
  zedKbd,
  formatRelativeAge,
  copyToClipboard,
  getState,
  setUi,
  findUnifiedProjectByKey,
  getDefaultOnlineBinding,
  getRememberedLastAgent,
  getRememberedWorktreeMode,
  setRememberedWorktreeMode,
  setRememberedProjectMachine,
  listMachineBranches,
  gitFetchMachine,
  createNewThread,
  selectThread,
  closeProjectHome,
  openNewProjectDialog,
  resolveEffectiveProject,
  getSettings,
  lookupThreadMeta,
  normalizeTabId,
  normalizeFolderPath,
  locKey,
  type UnifiedBinding,
  type UnifiedProject,
} from "../../src/keep_core.ts";

const AGENT_CHOICES = ["claude", "codex", "omp", "omo", "agy", "shell"];

type PopoverKind = "machine" | "agent" | "base" | "worktrees" | "threads" | null;

export default class KeepProjectHome extends View {
  _closed!: boolean;
  _scope!: ViewScope | null;
  _branchGenByKey!: Record<string, number>;
  _lastKey!: string | null;
  _submitting!: boolean;
  _fetching!: boolean;

  handle!: FocusHandle;
  branchInput!: InputState;
  titleInput!: InputState;
  popScroll!: ScrollHandle;

  agent!: string;
  popover!: PopoverKind;
  threadHostFilter!: string;
  baseByBinding!: Record<string, string>;
  branchCache!: Record<
    string,
    {
      loading: boolean;
      isGit: boolean;
      current: string | null;
      upstreamDefault: string | null;
      upstreamDefaultRef: string | null;
      branches: Array<Record<string, any>>;
      worktrees: Array<{ path: string; branch: string }>;
      lastFetchedAt: number | null;
    }
  >;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._scope = createViewScope(this, cx);
    this._branchGenByKey = {};
    this._lastKey = null;
    this._submitting = false;
    this._fetching = false;

    this.handle = cx.focus_handle();
    this.popScroll = ScrollHandle.new();
    this.popover = null;
    this.threadHostFilter = "all";
    this.baseByBinding = {};
    this.branchCache = {};

    const savedAgent = getRememberedLastAgent() || "claude";
    this.agent = AGENT_CHOICES.includes(savedAgent) ? savedAgent : "claude";

    this.branchInput = trackInputFocus(InputState.new({ placeholder: t("projectHome.branchPlaceholder") }), {
      onFocus: (_e, c2) => c2?.notify?.(),
      onBlur: (_e, c2) => c2?.notify?.(),
    });
    this.branchInput.on("change", (_e, c2) => c2.notify());
    this.branchInput.on("submit", (_e, c2) => this.launch(c2));

    this.titleInput = trackInputFocus(InputState.new({ placeholder: t("projectHome.localNamePlaceholder") }), {
      onFocus: (_e, c2) => c2?.notify?.(),
      onBlur: (_e, c2) => c2?.notify?.(),
    });
    this.titleInput.on("change", (_e, c2) => c2.notify());
    this.titleInput.on("submit", (_e, c2) => this.launch(c2));
  }

  close(): void {
    this._closed = true;
    for (const k of Object.keys(this._branchGenByKey)) {
      this._branchGenByKey[k] = (this._branchGenByKey[k] || 0) + 1;
    }
    this._scope?.close();
    this._scope = null;
    this.handle?.release();
    this.branchInput?.release();
    this.titleInput?.release();
    this.popScroll?.release();
  }

  shortFolder(folder: string): string {
    return String(folder || "").replace(/^\/(?:Users|home)\/[^/]+/, "~");
  }

  machineLabel(machine: string | null | undefined): string {
    return machine ? `@${machine}` : t("common.thisComputer");
  }

  ensureBranchesLoaded(binding: UnifiedBinding | null, cx: KeepCx | null = null, force = false): void {
    if (!binding?.folder || !binding.online || (typeof checking === "function" && checking())) {
      return;
    }
    const key = binding.bindingKey;
    const existing = this.branchCache[key];
    if (!force && existing && (existing.loading || existing.branches.length > 0 || existing.isGit === false)) {
      return;
    }
    this.branchCache[key] = {
      loading: true,
      isGit: Boolean(binding.isGit || existing?.isGit),
      current: binding.currentBranch || existing?.current || null,
      upstreamDefault: binding.defaultBranch || existing?.upstreamDefault || null,
      upstreamDefaultRef: existing?.upstreamDefaultRef || null,
      branches: existing?.branches || [],
      worktrees: existing?.worktrees || [],
      lastFetchedAt: existing?.lastFetchedAt || null,
    };
    const gen = (this._branchGenByKey[key] || 0) + 1;
    this._branchGenByKey[key] = gen;
    const folder = binding.folder;
    const machine = binding.machine;
    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      try {
        const res = await listMachineBranches(folder, machine);
        if (isClosed() || gen !== this._branchGenByKey[key]) {
          if (this.branchCache[key] && gen === this._branchGenByKey[key]) {
            this.branchCache[key].loading = false;
          }
          return;
        }
        if (!res.ok && res.error) {
          this.branchCache[key] = {
            ...(this.branchCache[key] || existing),
            loading: false,
            isGit: Boolean(binding.isGit || existing?.isGit),
            current: binding.currentBranch || existing?.current || null,
            upstreamDefault: binding.defaultBranch || existing?.upstreamDefault || null,
            upstreamDefaultRef: existing?.upstreamDefaultRef || null,
            branches: existing?.branches || [],
            worktrees: existing?.worktrees || [],
            lastFetchedAt: existing?.lastFetchedAt || null,
          };
        } else {
          this.branchCache[key] = {
            loading: false,
            isGit: res.isGit,
            current: res.current || binding.currentBranch || null,
            upstreamDefault: res.upstreamDefault || res.defaultBranch || binding.defaultBranch || null,
            upstreamDefaultRef: res.upstreamDefaultRef || null,
            branches: Array.isArray(res.branches) ? res.branches : [],
            worktrees: Array.isArray(res.worktrees) ? res.worktrees : [],
            lastFetchedAt: this.branchCache[key]?.lastFetchedAt || null,
          };
        }
        c2.notify();
      } catch {
        if (this.branchCache[key] && gen === this._branchGenByKey[key]) {
          this.branchCache[key].loading = false;
        }
        if (!isClosed()) c2.notify();
      }
    });
    void cx;
  }

  triggerFetch(binding: UnifiedBinding | null, cx: KeepCx): void {
    if (!binding?.online || this._fetching || (typeof checking === "function" && checking())) {
      return;
    }
    this._fetching = true;
    cx.notify();
    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      const res = await gitFetchMachine(binding.folder, binding.machine);
      if (isClosed()) return;
      this._fetching = false;
      if (res.ok) {
        const entry = this.branchCache[binding.bindingKey];
        if (entry) entry.lastFetchedAt = Date.now();
        this.ensureBranchesLoaded(binding, c2, true);
      } else if (res.error) {
        notify({ title: "Git fetch", body: res.error, level: "warning" });
      }
      c2.notify();
    });
  }

  resolveContext(): {
    proj: UnifiedProject | null;
    binding: UnifiedBinding | null;
    ui: KeepUiState;
  } {
    const st = getState();
    const ui = st.ui;
    const proj = ui.projectHomeKey ? findUnifiedProjectByKey(ui.projectHomeKey, st) : null;
    if (!proj) return { proj: null, binding: null, ui };
    const binding =
      (ui.projectHomeBindingKey ? proj.bindings.find((b) => b.bindingKey === ui.projectHomeBindingKey) : null) ||
      getDefaultOnlineBinding(proj) ||
      proj.bindings[0] ||
      null;
    return { proj, binding, ui };
  }

  resolvedBase(binding: UnifiedBinding | null): string {
    if (!binding) return "HEAD";
    const picked = this.baseByBinding[binding.bindingKey];
    if (picked) return picked.replace(/^refs\/(?:remotes|heads)\//, "");
    const cached = this.branchCache[binding.bindingKey];
    return cached?.upstreamDefault || binding.defaultBranch || "HEAD";
  }

  resolvedBaseValue(binding: UnifiedBinding | null): string | null {
    if (!binding) return null;
    const picked = this.baseByBinding[binding.bindingKey];
    return picked || null;
  }

  effectiveIsGit(binding: UnifiedBinding | null): boolean {
    if (!binding) return false;
    return Boolean(binding.isGit || this.branchCache[binding.bindingKey]?.isGit);
  }

  matchInputBranchState(
    binding: UnifiedBinding | null,
    isWt: boolean
  ): { existingWt: boolean; existingWtPath: string | null; existingLocalRef: boolean; typed: string } {
    if (!binding || !isWt) return { existingWt: false, existingWtPath: null, existingLocalRef: false, typed: "" };
    const typed = this.branchInput.value().trim();
    if (!typed) return { existingWt: false, existingWtPath: null, existingLocalRef: false, typed: "" };
    const cached = this.branchCache[binding.bindingKey];
    const worktrees = cached?.worktrees || [];
    const branches = cached?.branches || [];
    const matchedWt = worktrees.find((w) => w.branch === typed) || null;
    const matchedLocalBr = branches.find((b) => b.kind === "local" && b.shortName === typed) || null;
    const existingWtPath = matchedWt?.path || matchedLocalBr?.checkedOutIn || null;
    const existingWt = Boolean(matchedWt || matchedLocalBr?.checkedOutIn);
    const existingLocalRef =
      !existingWt && branches.some((b) => b.kind === "local" && (b.name === typed || b.shortName === typed));
    return { existingWt, existingWtPath, existingLocalRef, typed };
  }

  launch(cx: KeepCx): void {
    const { proj, binding } = this.resolveContext();
    if (!proj || !binding?.online || this._submitting) return;
    const effIsGit = this.effectiveIsGit(binding);
    const isWt = effIsGit && getRememberedWorktreeMode(binding.machine, binding.folder) === "worktree";
    const rawVal = (isWt ? this.branchInput.value() : this.titleInput.value()).trim();
    const { existingWt, existingWtPath } = this.matchInputBranchState(binding, isWt);
    const explicitBase = isWt ? this.resolvedBaseValue(binding) : null;

    const attachPath = existingWt && existingWtPath ? existingWtPath : null;
    const targetSpaceId = attachPath
      ? spaces().find(
          (sp) =>
            (sp.machine ?? null) === binding.machine &&
            normalizeFolderPath(sp.folder) === normalizeFolderPath(attachPath)
        )?.id || null
      : binding.spaceIds?.[0] || null;

    this._submitting = true;
    this.popover = null;
    cx.notify();

    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      const res = await createNewThread({
        projectSpaceId: targetSpaceId,
        projectName: proj.name,
        machine: binding.machine,
        folder: attachPath || binding.folder,
        name: attachPath ? null : rawVal || null,
        worktreeMode: attachPath ? "local" : isWt ? "worktree" : "local",
        branchName: attachPath ? null : isWt ? rawVal || null : null,
        baseRef: attachPath ? null : isWt ? explicitBase : null,
        skipWorktreeModeMemory: Boolean(attachPath),
        agentKind: this.agent,
        isScratch: false,
      });
      if (isClosed()) return;
      this._submitting = false;
      if (res.ok) {
        this.branchInput.set_value("");
        this.titleInput.set_value("");
      } else if (res.error) {
        notify({ title: t("notify.wtFailedTitle"), body: res.error, level: "error" });
      }
      c2.notify();
    });
  }

  projectThreadBuckets(proj: UnifiedProject): {
    all: Array<{
      tabId: string;
      title: string;
      agent: string;
      machine: string | null;
      bindingKey: string;
      branch: string | null;
      settled: boolean;
      snoozed: boolean;
      updatedAt: number;
      urgent: boolean;
      attentionReason: string | null;
      status: string;
    }>;
    attn: number;
    working: number;
    active: number;
    dormant: number;
    hasMultiHostThreads: boolean;
  } {
    const st = getState();
    const s = getSettings();
    const grouping = s.sidebarProjectGroupingMode || "repository";
    const rows: Array<{
      tabId: string;
      title: string;
      agent: string;
      machine: string | null;
      bindingKey: string;
      branch: string | null;
      settled: boolean;
      snoozed: boolean;
      updatedAt: number;
      urgent: boolean;
      attentionReason: string | null;
      status: string;
    }> = [];
    const seenIds = new Set<string>();
    const allSpaces = spaces();
    const allPanes = panes();
    const termMap = new Map<string, any>();
    for (const tm of terminals()) {
      if (tm?.address) termMap.set(tm.address, tm);
    }
    const agentMap = new Map<string, any>();
    for (const ag of agents()) {
      if (ag?.address) agentMap.set(ag.address, ag);
    }
    const panesByTab = new Map<string, any[]>();
    for (const p of allPanes) {
      if (!p?.tab) continue;
      let list = panesByTab.get(p.tab);
      if (!list) {
        list = [];
        panesByTab.set(p.tab, list);
      }
      list.push(p);
    }
    const resolveOwningBindingKey = (sp: any, gi: any): string => {
      const spMachine = (sp as any).machine ?? null;
      const spFolderNorm = normalizeFolderPath(sp.folder);
      const giRootNorm = normalizeFolderPath(gi?.root || gi?.repoRoot || sp.folder);
      const matched =
        proj.bindings.find((bd) => bd.spaceIds.includes(sp.id)) ||
        proj.bindings.find(
          (bd) =>
            (bd.machine ?? null) === spMachine &&
            (normalizeFolderPath(bd.folder) === spFolderNorm || normalizeFolderPath(bd.folder) === giRootNorm)
        ) ||
        proj.bindings.find((bd) => (bd.machine ?? null) === spMachine) ||
        null;
      return matched?.bindingKey || locKey(spMachine, giRootNorm || sp.folder || "");
    };
    const hostSet = new Set<string>();
    const now = Date.now();
    const pal = C();

    for (const sp of allSpaces) {
      const spMachine = (sp as any).machine ?? null;
      const gi = st.gitCache?.[`${spMachine || "local"}::${sp.folder}`] || st.gitCache?.[sp.folder] || null;
      const eff = resolveEffectiveProject(sp, gi, grouping);
      const belongs =
        proj.memberKeys.includes(eff.key) ||
        proj.spaceIds.includes(sp.id) ||
        (proj.repoIdentity && gi?.repoIdentity === proj.repoIdentity);
      if (!belongs) continue;

      const owningBKey = resolveOwningBindingKey(sp, gi);
      for (const tab of sp.tabs || []) {
        if (!tab?.id || seenIds.has(tab.id)) continue;
        seenIds.add(tab.id);
        const meta = lookupThreadMeta(st.threads, tab.id) || lookupThreadMeta(st.threads, normalizeTabId(tab.id));
        const tabPanes = panesByTab.get(tab.id) || [];
        const cls = classifyThread(tab, sp, meta, s, st, tabPanes, termMap, now, agentMap, pal);
        if (cls.archived) continue;
        hostSet.add(owningBKey);
        const urgent = Boolean(
          cls.isBlocked ||
            cls.liveStatus === "pending_approval" ||
            cls.liveStatus === "awaiting_input" ||
            cls.liveStatus === "failed" ||
            cls.liveStatus === "plan_ready" ||
            cls.wokeFromSnooze
        );
        rows.push({
          tabId: tab.id,
          title: cls.title || meta?.title || tab.name || "Thread",
          agent: cls.agent || meta?.snapshot?.agent || meta?.lastKnownAgent || "shell",
          machine: spMachine,
          bindingKey: owningBKey,
          branch: cls.branch || meta?.snapshot?.branch || gi?.branch || null,
          settled: Boolean(cls.settled),
          snoozed: Boolean(cls.snoozedActive),
          updatedAt: Number(cls.lastActivityAt || cls.updatedAt || meta?.lastActivityAt || meta?.updatedAt || 0),
          urgent,
          attentionReason: cls.badge?.label || cls.statusMsg || null,
          status: cls.isWorkingNow ? "working" : cls.liveStatus || "idle",
        });
      }
    }

    rows.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.updatedAt - a.updatedAt);
    let attnCount = 0;
    let workingCount = 0;
    let activeCount = 0;
    let dormantCount = 0;
    for (const r of rows) {
      if (r.settled || r.snoozed) dormantCount++;
      else if (r.urgent) attnCount++;
      else if (r.status === "working") workingCount++;
      else activeCount++;
    }
    return {
      all: rows,
      attn: attnCount,
      working: workingCount,
      active: activeCount,
      dormant: dormantCount,
      hasMultiHostThreads: hostSet.size > 1,
    };
  }

  renderMachinePopover(proj: UnifiedProject, activeBinding: UnifiedBinding): Element {
    const c = C();
    return zedFloatCard(c, {
      id: "ph-pop-machine",
      width: 264,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pt(4)
        .children([
          div()
            .px(12)
            .pt(4)
            .pb(4)
            .text_size(10.5)
            .font_semibold()
            .text_color(c.muted)
            .child(t("projectHome.grpMachines")),
          v_flex()
            .id("ph-pop-machine-scroll")
            .track_scroll(this.popScroll)
            .max_h(224)
            .overflow_y_scrollbar()
            .children(
              proj.bindings.map((bd) => {
                const on = bd.bindingKey === activeBinding.bindingKey;
                return h_flex()
                  .id(`ph-m-${bd.bindingKey}`)
                  .w_full()
                  .min_h(34)
                  .pr(10)
                  .gap(8)
                  .items_center()
                  .justify_between()
                  .border_l(3)
                  .border_color(on ? c.selRail : "#00000000")
                  .bg(on ? c.selected : "#00000000")
                  .cursor_pointer()
                  .hover((sh) => {
                    if (!on) sh.bg(c.hover);
                  })
                  .on_click((_e, c2) => {
                    setUi({ projectHomeBindingKey: bd.bindingKey });
                    if (bd.online) setRememberedProjectMachine(proj.projectId, bd.bindingKey);
                    this.popover = null;
                    this.ensureBranchesLoaded(bd, c2);
                    c2.notify();
                  })
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .pl(8)
                      .gap(7)
                      .items_center()
                      .child(
                        svg(I(bd.machine ? "server" : "monitor"))
                          .w(13)
                          .h(13)
                          .flex_none()
                          .text_color(bd.online ? c.fg : c.dim)
                      )
                      .child(
                        v_flex()
                          .flex_1()
                          .min_w(0)
                          .py(4)
                          .gap(1)
                          .child(
                            h_flex()
                              .gap(6)
                              .items_center()
                              .child(
                                flexTruncateText(this.machineLabel(bd.machine), {
                                  size: UI.fsSub,
                                  weight: on ? "semibold" : "medium",
                                  color: bd.online ? c.fg : c.dim,
                                })
                              )
                              .child(
                                div()
                                  .w(6)
                                  .h(6)
                                  .rounded_full()
                                  .bg(bd.online ? c.done : c.blocked)
                              )
                          )
                          .child(
                            flexTruncateText(this.shortFolder(bd.folder), {
                              size: 10.5,
                              color: c.dim,
                            })
                          )
                      )
                  )
                  .child(
                    !bd.online
                      ? div().text_size(UI.fsMeta).text_color(c.blocked).child(t("projectHome.offline"))
                      : on
                        ? svg(I("check")).w(12).h(12).flex_none().text_color(c.accentText)
                        : div()
                  );
              })
            ),
          h_flex()
            .id("ph-m-add-host")
            .w_full()
            .h(32)
            .px(12)
            .gap(7)
            .items_center()
            .bg(c.chrome)
            .border_t(1)
            .border_color(c.floatEdge)
            .cursor_pointer()
            .hover((sh) => sh.bg(c.hover))
            .on_click((_e, c2) => {
              this.popover = null;
              openNewProjectDialog({});
              c2.notify();
            })
            .child(svg(I("plus")).w(12).h(12).flex_none().text_color(c.muted))
            .child(div().text_size(UI.fsSub).text_color(c.muted).child(t("projectHome.addAnotherMachine"))),
        ]),
    });
  }

  renderAgentPopover(): Element {
    const c = C();
    return zedFloatCard(c, {
      id: "ph-pop-agent",
      width: 148,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pt(4)
        .pb(4)
        .children([
          div()
            .px(12)
            .pt(4)
            .pb(4)
            .text_size(10.5)
            .font_semibold()
            .text_color(c.muted)
            .child(t("projectHome.grpAgents")),
          ...AGENT_CHOICES.map((ag, idx) => {
            const on = this.agent === ag;
            const def = AGENT_DEFS[ag] || {
              id: ag,
              name: t("newThread.shell"),
              icon: I("terminal"),
              tint: true,
              color: c.muted,
            };
            return h_flex()
              .id(`ph-ag-${ag}`)
              .w_full()
              .h(30)
              .pr(10)
              .gap(6)
              .items_center()
              .justify_between()
              .border_l(3)
              .border_color(on ? c.selRail : "#00000000")
              .bg(on ? c.selected : "#00000000")
              .cursor_pointer()
              .hover((sh) => {
                if (!on) sh.bg(c.hover);
              })
              .on_click((_e, c2) => {
                this.agent = ag;
                this.popover = null;
                c2.notify();
              })
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .pl(8)
                  .gap(7)
                  .items_center()
                  .child(renderAgentIcon(def, 14, { c }))
                  .child(
                    flexTruncateText(def.name, {
                      size: UI.fsSub,
                      weight: on ? "semibold" : "normal",
                      color: c.fg,
                    })
                  )
              )
              .child(
                on
                  ? svg(I("check")).w(12).h(12).flex_none().text_color(c.accentText)
                  : div()
                      .text_size(11)
                      .text_color(c.dim)
                      .child(`${idx + 1}`)
              );
          }),
        ]),
    });
  }

  renderBasePopover(binding: UnifiedBinding, currentBaseDisplay: string): Element {
    const c = C();
    const cached = this.branchCache[binding.bindingKey];
    const branches = cached?.branches || [];
    const upstreamDef = cached?.upstreamDefault || binding.defaultBranch || null;
    const upstreamDefRef = cached?.upstreamDefaultRef || null;
    const activeVal = this.resolvedBaseValue(binding) || upstreamDefRef || upstreamDef || "HEAD";

    type BaseRow = { id: string; value: string; label: string; age: string };
    const nameCounts = new Map<string, number>();
    for (const br of branches) {
      const n = String(br.name || "");
      if (n) nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    }
    const formatRow = (br: Record<string, any>, fallbackName: string, age: string): BaseRow => {
      const name = String(br.name || fallbackName);
      const refVal = String(br.ref || name);
      const collides = (nameCounts.get(name) || 0) > 1;
      const label = collides ? `${name} (${br.kind === "local" ? "local" : "remote"})` : name;
      const id = collides ? `${br.kind === "local" ? "local:" : "remote:"}${name}` : name;
      return { id, value: refVal, label, age };
    };

    const upstreamRows: BaseRow[] = [];
    if (upstreamDef) {
      const matchedDef = branches.find(
        (b) => (upstreamDefRef && b.ref === upstreamDefRef) || (b.kind === "remote" && b.name === upstreamDef)
      );
      upstreamRows.push({
        id: upstreamDef,
        value: upstreamDefRef || matchedDef?.ref || `refs/remotes/${upstreamDef}`,
        label: upstreamDef,
        age: "",
      });
    }
    for (const br of branches) {
      if (
        br.kind === "remote" &&
        (br.remote === "upstream" || br.remote === "origin") &&
        (br.shortName === "main" || br.shortName === "master") &&
        br.name !== upstreamDef &&
        !upstreamRows.some((r) => r.label === br.name)
      ) {
        const ts = Number(br.committerDate) ? Number(br.committerDate) * 1000 : 0;
        upstreamRows.push(formatRow(br, String(br.name || ""), ts ? formatRelativeAge(ts) : ""));
      }
    }

    const headRows: BaseRow[] = [{ id: "HEAD", value: "HEAD", label: "HEAD", age: t("time.now") }];
    const otherRows: BaseRow[] = [];
    for (const br of branches) {
      const name = String(br.name || "");
      if (!name) continue;
      if (upstreamRows.some((u) => u.value === br.ref || (u.label === name && br.kind === "remote"))) continue;
      if (br.kind === "local" || br.kind === "remote") {
        const ts = Number(br.committerDate) ? Number(br.committerDate) * 1000 : 0;
        otherRows.push(formatRow(br, name, ts ? formatRelativeAge(ts) : ""));
      }
    }
    if (upstreamRows.length === 0 && !branches.length && currentBaseDisplay && currentBaseDisplay !== "HEAD") {
      upstreamRows.push({ id: currentBaseDisplay, value: currentBaseDisplay, label: currentBaseDisplay, age: "" });
    }

    const groups = [
      { id: "up", label: t("projectHome.grpUpstream"), rows: upstreamRows },
      { id: "head", label: t("projectHome.grpHead"), rows: headRows },
      { id: "other", label: t("projectHome.grpOther"), rows: otherRows.slice(0, 24) },
    ].filter((g) => g.rows.length > 0);

    return zedFloatCard(c, {
      id: "ph-pop-base",
      width: 292,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pt(4)
        .children([
          v_flex()
            .id("ph-pop-base-scroll")
            .track_scroll(this.popScroll)
            .max_h(224)
            .overflow_y_scrollbar()
            .pb(4)
            .children(
              groups.flatMap((g, gIdx) => {
                const items: Element[] = [];
                if (gIdx > 0) {
                  items.push(div().w_full().h(1).my(4).bg(c.floatEdge));
                }
                items.push(div().px(12).pt(6).pb(4).text_size(10.5).font_semibold().text_color(c.muted).child(g.label));
                for (const row of g.rows) {
                  const on = activeVal === row.value || activeVal === row.label;
                  items.push(
                    h_flex()
                      .id(`ph-base-${row.id}`)
                      .w_full()
                      .h(30)
                      .pr(11)
                      .gap(8)
                      .items_center()
                      .justify_between()
                      .border_l(3)
                      .border_color(on ? c.selRail : "#00000000")
                      .bg(on ? c.selected : "#00000000")
                      .cursor_pointer()
                      .hover((sh) => {
                        if (!on) sh.bg(c.hover);
                      })
                      .on_click((_e, c2) => {
                        this.baseByBinding[binding.bindingKey] = row.value;
                        this.popover = null;
                        c2.notify();
                      })
                      .child(
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .pl(8)
                          .gap(6)
                          .items_center()
                          .child(
                            div()
                              .w(14)
                              .flex_none()
                              .child(on ? svg(I("check")).w(12).h(12).text_color(c.accentText) : div())
                          )
                          .child(
                            flexTruncateText(row.label, {
                              size: UI.fsSub,
                              weight: on ? "semibold" : "normal",
                              color: c.fg,
                              fontFamily: hostCodeFont().family,
                            })
                          )
                      )
                      .when(Boolean(row.age), (el) => el.child(div().text_size(11).text_color(c.muted).child(row.age)))
                  );
                }
                return items;
              })
            ),
          h_flex()
            .id("ph-base-fetch")
            .w_full()
            .h(32)
            .px(12)
            .items_center()
            .justify_between()
            .bg(c.chrome)
            .border_t(1)
            .border_color(c.floatEdge)
            .cursor_pointer()
            .hover((sh) => sh.bg(c.hover))
            .on_click((_e, c2) => this.triggerFetch(binding, c2))
            .child(
              h_flex()
                .gap(7)
                .items_center()
                .child(svg(I("refresh-cw")).w(12).h(12).flex_none().text_color(c.muted))
                .child(div().text_size(UI.fsSub).text_color(c.muted).child(t("projectHome.fetchRemoteBranches")))
            )
            .when(Boolean(cached?.lastFetchedAt), (el) =>
              el.child(div().text_size(11).text_color(c.dim).child(formatRelativeAge(cached!.lastFetchedAt!)))
            ),
        ]),
    });
  }

  renderWorktreesPopover(binding: UnifiedBinding): Element {
    const c = C();
    const wts = this.branchCache[binding.bindingKey]?.worktrees || [];
    return zedFloatCard(c, {
      id: "ph-pop-worktrees",
      width: 280,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pt(4)
        .pb(4)
        .children([
          div()
            .px(12)
            .pt(4)
            .pb(4)
            .text_size(10.5)
            .font_semibold()
            .text_color(c.muted)
            .child(`${t("projectHome.worktreesCount", { n: wts.length })} · ${this.machineLabel(binding.machine)}`),
          v_flex()
            .id("ph-pop-wt-scroll")
            .track_scroll(this.popScroll)
            .max_h(216)
            .overflow_y_scrollbar()
            .children(
              wts.map((wt) =>
                h_flex()
                  .id(`ph-wt-${wt.branch}`)
                  .w_full()
                  .h(30)
                  .px(12)
                  .items_center()
                  .justify_between()
                  .cursor_pointer()
                  .hover((sh) => sh.bg(c.hover))
                  .on_click((_e, c2) => {
                    if (this.effectiveIsGit(binding)) {
                      setRememberedWorktreeMode(binding.machine, binding.folder, "worktree");
                    }
                    this.branchInput.set_value(wt.branch);
                    this.popover = null;
                    this.branchInput.focus();
                    c2.notify();
                  })
                  .child(
                    flexTruncateText(wt.branch, {
                      size: UI.fsSub,
                      color: c.fg,
                      fontFamily: hostCodeFont().family,
                    })
                  )
              )
            ),
        ]),
    });
  }

  renderThreadsPopover(proj: UnifiedProject, buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>): Element {
    const c = C();
    const filtered =
      this.threadHostFilter === "all" || !buckets.hasMultiHostThreads
        ? buckets.all
        : buckets.all.filter((r) => r.bindingKey === this.threadHostFilter);

    return zedFloatCard(c, {
      id: "ph-pop-threads",
      width: 344,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pt(4)
        .pb(4)
        .children([
          ...(buckets.hasMultiHostThreads
            ? [
                h_flex()
                  .px(10)
                  .py(5)
                  .gap(4)
                  .bg(c.chrome)
                  .border_b(1)
                  .border_color(c.floatEdge)
                  .items_center()
                  .children([
                    h_flex()
                      .id("ph-th-filter-all")
                      .h(24)
                      .px(8)
                      .items_center()
                      .bg(this.threadHostFilter === "all" ? c.selected : "#00000000")
                      .cursor_pointer()
                      .hover((sh) => {
                        if (this.threadHostFilter !== "all") sh.bg(c.hover);
                      })
                      .on_click((_e, c2) => {
                        this.threadHostFilter = "all";
                        c2.notify();
                      })
                      .child(div().text_size(11).text_color(c.fg).child(t("projectHome.allHosts"))),
                    ...proj.bindings.map((bd) => {
                      const on = this.threadHostFilter === bd.bindingKey;
                      return h_flex()
                        .id(`ph-th-filter-${bd.bindingKey}`)
                        .h(24)
                        .px(8)
                        .items_center()
                        .bg(on ? c.selected : "#00000000")
                        .cursor_pointer()
                        .hover((sh) => {
                          if (!on) sh.bg(c.hover);
                        })
                        .on_click((_e, c2) => {
                          this.threadHostFilter = bd.bindingKey;
                          c2.notify();
                        })
                        .child(div().text_size(11).text_color(c.fg).child(this.machineLabel(bd.machine)));
                    }),
                  ]),
              ]
            : []),
          v_flex()
            .id("ph-pop-threads-scroll")
            .track_scroll(this.popScroll)
            .max_h(224)
            .overflow_y_scrollbar()
            .children(
              filtered.map((row) => {
                const def = AGENT_DEFS[row.agent] || {
                  id: row.agent,
                  name: t("newThread.shell"),
                  icon: I("terminal"),
                  tint: true,
                  color: c.muted,
                };
                const dotColor = row.urgent ? c.blocked : row.status === "working" ? c.working : c.dim;
                return h_flex()
                  .id(`ph-th-${row.tabId}`)
                  .w_full()
                  .h(30)
                  .px(11)
                  .gap(8)
                  .items_center()
                  .justify_between()
                  .cursor_pointer()
                  .hover((sh) => sh.bg(c.hover))
                  .on_click((_e, c2) => {
                    this.popover = null;
                    selectThread(row.tabId);
                    c2.notify();
                  })
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(7)
                      .items_center()
                      .child(div().w(6).h(6).rounded_full().bg(dotColor))
                      .child(renderAgentIcon(def, 13, { c }))
                      .child(
                        flexTruncateText(row.title, {
                          size: 12,
                          color: row.settled ? c.dim : c.fg,
                        })
                      )
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .gap(6)
                      .items_center()
                      .when(buckets.hasMultiHostThreads && Boolean(row.machine), (el) =>
                        el.child(
                          div()
                            .h(17)
                            .px(4)
                            .rounded(2)
                            .bg(c.raised)
                            .text_size(10)
                            .text_color(c.muted)
                            .child(`@${row.machine}`)
                        )
                      )
                      .when(Boolean(row.updatedAt), (el) =>
                        el.child(div().text_size(11).text_color(c.muted).child(formatRelativeAge(row.updatedAt)))
                      )
                  );
              })
            ),
        ]),
    });
  }

  render(cx: Context): Element {
    const c = C();
    const { proj, binding } = this.resolveContext();

    if (!proj || !binding) {
      return v_flex().size_full().bg(c.canvas).track_focus(this.handle);
    }

    if (this._lastKey !== `${proj.projectId}::${binding.bindingKey}`) {
      this._lastKey = `${proj.projectId}::${binding.bindingKey}`;
      this.popover = null;
      this.threadHostFilter = "all";
      this.ensureBranchesLoaded(binding, cx);
    }

    const isOnline = Boolean(binding.online);
    const effIsGit = this.effectiveIsGit(binding);
    const isMultiMachine = proj.bindings.length > 1;
    const isSingleRemote = !isMultiMachine && Boolean(binding.machine);
    const mode = effIsGit ? getRememberedWorktreeMode(binding.machine, binding.folder) : "local";
    const isWt = Boolean(effIsGit && mode === "worktree");
    const resolvedBase = this.resolvedBase(binding);
    const curAgent = AGENT_DEFS[this.agent] || {
      id: this.agent,
      name: t("newThread.shell"),
      icon: I("terminal"),
      tint: true,
      color: c.muted,
    };
    const { existingWt, existingLocalRef } = this.matchInputBranchState(binding, isWt);
    const activeInput = isWt ? this.branchInput : this.titleInput;
    const hasTyped = Boolean(activeInput.value().trim());
    const onlineFallback = proj.bindings.find((bd) => bd.online) || null;
    const buckets = this.projectThreadBuckets(proj);
    const cachedInfo = this.branchCache[binding.bindingKey];
    const worktreeList = cachedInfo?.worktrees || [];
    const narrowHome = Number(shared("keep.hdrW")) > 0 && Number(shared("keep.hdrW")) < 700;
    const baseSelectable = effIsGit && isWt && !existingWt && !existingLocalRef;
    const machinePopOpen = isMultiMachine && this.popover === "machine";
    const agentPopOpen = isOnline && this.popover === "agent";
    const basePopOpen = isOnline && baseSelectable && this.popover === "base";

    const slotBaseEl = (): Element => {
      if (!effIsGit) {
        return h_flex()
          .flex_1()
          .h(36)
          .px(10)
          .gap(7)
          .items_center()
          .bg(c.chrome)
          .border_b(1)
          .border_color(c.border)
          .child(svg(I("folder")).w(13).h(13).flex_none().text_color(c.dim))
          .child(flexTruncateText(t("projectHome.localFolder"), { size: 12.5, color: isOnline ? c.muted : c.dim }));
      }
      if (!isWt) {
        return h_flex()
          .flex_1()
          .h(36)
          .px(10)
          .gap(7)
          .items_center()
          .bg(c.chrome)
          .border_b(1)
          .border_color(c.border)
          .child(svg(I("git-branch")).w(13).h(13).flex_none().text_color(c.dim))
          .child(
            flexTruncateText(binding.currentBranch || cachedInfo?.current || "HEAD", {
              size: 12.5,
              color: isOnline ? c.muted : c.dim,
              fontFamily: hostCodeFont().family,
            })
          )
          .when(binding.dirty, (el) =>
            el.child(div().w(6).h(6).rounded_full().bg(c.blocked).tooltip(t("projectHome.dirtyFiles")))
          );
      }
      if (existingWt || existingLocalRef) {
        return h_flex()
          .flex_1()
          .h(36)
          .px(10)
          .gap(7)
          .items_center()
          .bg(c.chrome)
          .border_b(1)
          .border_color(c.border)
          .child(
            svg(I(existingWt ? "folder-git" : "git-branch"))
              .w(13)
              .h(13)
              .flex_none()
              .text_color(c.dim)
          )
          .child(
            flexTruncateText(
              t(existingWt ? "projectHome.existingWorktreeReadout" : "projectHome.existingBranchReadout"),
              { size: 12.5, color: isOnline ? c.muted : c.dim }
            )
          );
      }
      const baseOpen = isOnline && this.popover === "base";
      return div()
        .relative()
        .flex_1()
        .min_w(0)
        .h(36)
        .child(
          h_flex()
            .id("ph-trigger-base")
            .size_full()
            .px(10)
            .gap(7)
            .items_center()
            .justify_between()
            .bg(!isOnline ? c.chrome : baseOpen ? c.selected : c.raised)
            .border_b(baseOpen ? 2 : 1)
            .border_color(!isOnline ? c.border : baseOpen ? c.focusBorder : c.borderStrong)
            .when(isOnline, (el) =>
              el
                .cursor_pointer()
                .hover((sh) => {
                  if (!baseOpen) sh.bg(c.hover);
                })
                .on_click((_e, c2) => {
                  this.popover = this.popover === "base" ? null : "base";
                  c2.notify();
                })
            )
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(7)
                .items_center()
                .child(svg(I("git-branch")).w(13).h(13).flex_none().text_color(c.dim))
                .child(
                  flexTruncateText(resolvedBase, {
                    size: 12.5,
                    weight: "medium",
                    color: isOnline ? c.fg : c.dim,
                    fontFamily: hostCodeFont().family,
                  })
                )
            )
            .child(
              svg(I(baseOpen ? "chevron-up" : "chevron-down"))
                .w(11)
                .h(11)
                .flex_none()
                .text_color(c.dim)
            )
        );
    };

    return v_flex()
      .id("keep-project-home-root")
      .size_full()
      .bg(c.canvas)
      .relative()
      .track_focus(this.handle)
      .on_key_down((e, c2) => {
        const nk = normalizeKey(e);
        const typing = anyInputFocused([this.branchInput, this.titleInput], c2);

        if (nk.alt && nk.key === "w" && effIsGit && isOnline) {
          const nextMode = mode === "worktree" ? "local" : "worktree";
          setRememberedWorktreeMode(binding.machine, binding.folder, nextMode);
          this.popover = null;
          c2.notify();
          return;
        }
        if (nk.key === "escape") {
          if (this.popover) {
            this.popover = null;
            c2.notify();
            return;
          }
          if (activeInput.value()) {
            activeInput.set_value("");
            c2.notify();
            return;
          }
          closeProjectHome();
          c2.notify();
          return;
        }
        if (!typing && !this.popover && nk.unmodified) {
          if (nk.key === "enter") {
            this.launch(c2);
            return;
          }
          if (nk.key >= "1" && nk.key <= "6" && isOnline) {
            const nextAg = AGENT_CHOICES[Number(nk.key) - 1];
            if (nextAg) {
              this.agent = nextAg;
              c2.notify();
            }
          }
        }
      })
      .when(this.popover !== null, (el) =>
        el.child(
          div()
            .id("ph-popover-backdrop")
            .absolute()
            .top(0)
            .left(0)
            .size_full()
            .on_click((_e, c2) => {
              this.popover = null;
              c2.notify();
            })
        )
      )
      .child(
        v_flex()
          .size_full()
          .px(20)
          .pt(20)
          .pb(14)
          .justify_between()
          .items_center()
          // Top balancing spacer so the hero stage sits at true vertical center
          .child(div().h(28).w_full())
          // Vertically centered 620px Creation Hero Stage (CLS=0)
          .child(
            v_flex()
              .flex_1()
              .w_full()
              .max_w(620)
              .justify_center()
              .items_center()
              .child(
                v_flex()
                  .id("ph-hero-box")
                  .relative()
                  .w_full()
                  .gap(12)
                  // Masthead Row (32px fixed height)
                  .child(
                    h_flex()
                      .w_full()
                      .h(32)
                      .items_center()
                      .justify_between()
                      .gap(12)
                      .child(
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .gap(9)
                          .items_center()
                          .child(
                            renderProjectIcon(proj.name, {
                              size: 20,
                              c,
                              color: (proj.color as Color | null) || null,
                              faviconPath: proj.faviconPath,
                              isScratch: false,
                            })
                          )
                          .child(
                            flexTruncateText(proj.name, {
                              size: 19,
                              weight: "semibold",
                              color: c.fg,
                            })
                          )
                          .when(isSingleRemote, (el) =>
                            el.child(
                              h_flex()
                                .h(22)
                                .px(7)
                                .rounded(2)
                                .bg(c.raised)
                                .gap(5)
                                .items_center()
                                .child(
                                  div()
                                    .w(6)
                                    .h(6)
                                    .rounded_full()
                                    .bg(isOnline ? c.done : c.blocked)
                                )
                                .child(div().text_size(11.5).text_color(c.muted).child(`@${binding.machine}`))
                            )
                          )
                      )
                      .when(isMultiMachine, (el) => {
                        const mOpen = this.popover === "machine";
                        return el.child(
                          div()
                            .relative()
                            .w(166)
                            .h(30)
                            .child(
                              h_flex()
                                .id("ph-trigger-machine")
                                .size_full()
                                .px(9)
                                .gap(6)
                                .items_center()
                                .justify_between()
                                .bg(mOpen ? c.selected : c.chrome)
                                .border_b(mOpen ? 2 : 1)
                                .border_color(mOpen ? c.focusBorder : c.borderStrong)
                                .cursor_pointer()
                                .hover((sh) => {
                                  if (!mOpen) sh.bg(c.hover);
                                })
                                .on_click((_e, c2) => {
                                  this.popover = this.popover === "machine" ? null : "machine";
                                  c2.notify();
                                })
                                .child(
                                  h_flex()
                                    .flex_1()
                                    .min_w(0)
                                    .gap(6)
                                    .items_center()
                                    .child(
                                      svg(I(binding.machine ? "server" : "monitor"))
                                        .w(13)
                                        .h(13)
                                        .flex_none()
                                        .text_color(isOnline ? c.muted : c.blocked)
                                    )
                                    .child(
                                      flexTruncateText(this.machineLabel(binding.machine), {
                                        size: 12,
                                        weight: "medium",
                                        color: c.fg,
                                      })
                                    )
                                    .child(
                                      div()
                                        .w(6)
                                        .h(6)
                                        .rounded_full()
                                        .bg(isOnline ? c.done : c.blocked)
                                    )
                                )
                                .child(
                                  svg(I(mOpen ? "chevron-up" : "chevron-down"))
                                    .w(11)
                                    .h(11)
                                    .flex_none()
                                    .text_color(c.dim)
                                )
                            )
                        );
                      })
                  )
                  // Row 1: Fixed-Slot Carbon Action Bar (h=36)
                  .child(
                    h_flex()
                      .w_full()
                      .h(36)
                      .gap(6)
                      .items_stretch()
                      // Slot 1: Fixed 148px Agent Trigger
                      .child(
                        (() => {
                          const agOpen = isOnline && this.popover === "agent";
                          return div()
                            .relative()
                            .w(148)
                            .h(36)
                            .child(
                              h_flex()
                                .id("ph-trigger-agent")
                                .size_full()
                                .px(10)
                                .gap(7)
                                .items_center()
                                .justify_between()
                                .bg(!isOnline ? c.chrome : agOpen ? c.selected : c.raised)
                                .border_b(agOpen ? 2 : 1)
                                .border_color(!isOnline ? c.border : agOpen ? c.focusBorder : c.borderStrong)
                                .when(isOnline, (el) =>
                                  el
                                    .cursor_pointer()
                                    .hover((sh) => {
                                      if (!agOpen) sh.bg(c.hover);
                                    })
                                    .on_click((_e, c2) => {
                                      this.popover = this.popover === "agent" ? null : "agent";
                                      c2.notify();
                                    })
                                )
                                .child(
                                  h_flex()
                                    .flex_1()
                                    .min_w(0)
                                    .gap(7)
                                    .items_center()
                                    .child(renderAgentIcon(curAgent, 15, { c }))
                                    .child(
                                      flexTruncateText(curAgent.name, {
                                        size: 12.5,
                                        weight: "medium",
                                        color: isOnline ? c.fg : c.dim,
                                      })
                                    )
                                )
                                .child(
                                  svg(I(agOpen ? "chevron-up" : "chevron-down"))
                                    .w(11)
                                    .h(11)
                                    .flex_none()
                                    .text_color(c.dim)
                                )
                            );
                        })()
                      )
                      // Slot 2: Fixed 156px Local | Worktree Segment
                      .when(effIsGit, (el) =>
                        el.child(
                          h_flex()
                            .id("ph-slot-mode")
                            .w(156)
                            .h(36)
                            .bg(isOnline ? c.raised : c.chrome)
                            .border_b(1)
                            .border_color(isOnline ? c.borderStrong : c.border)
                            .children(
                              [
                                { val: "local" as const, label: t("newThread.modeLocalShort") },
                                { val: "worktree" as const, label: t("newThread.modeWorktreeShort") },
                              ].map((opt) => {
                                const on = mode === opt.val;
                                return h_flex()
                                  .id(`ph-mode-${opt.val}`)
                                  .w(78)
                                  .h_full()
                                  .items_center()
                                  .justify_center()
                                  .bg(isOnline && on ? c.selected : "#00000000")
                                  .when(isOnline, (e2) =>
                                    e2
                                      .cursor_pointer()
                                      .hover((sh) => {
                                        if (!on) sh.bg(c.hover);
                                      })
                                      .on_click((_e, c2) => {
                                        setRememberedWorktreeMode(binding.machine, binding.folder, opt.val);
                                        this.popover = null;
                                        c2.notify();
                                      })
                                  )
                                  .child(
                                    div()
                                      .text_size(12)
                                      .font_medium()
                                      .text_color(!isOnline ? c.dim : on ? c.fg : c.muted)
                                      .child(opt.label)
                                  );
                              })
                            )
                        )
                      )
                      // Slot 3: Constant flex-1 Base/Checkout Slot
                      .child(slotBaseEl())
                      // Slot 4: Fixed 104px Start CTA
                      .child(
                        zedBtn(c, {
                          id: "ph-cta-start",
                          label: t("newThread.start"),
                          icon: "play",
                          kbd: "↵",
                          variant: "primary",
                          flush: true,
                          minW: 104,
                          disabled: !isOnline || this._submitting,
                          onClick: (_e, c2) => this.launch(c2),
                        })
                      )
                  )
                  // Row 2: Carbon Left-Aligned Input Row (h=34) with permanently mounted 30px clear slot
                  .child(
                    h_flex()
                      .id("ph-input-row")
                      .w_full()
                      .h(34)
                      .items_center()
                      .bg(isOnline ? c.inputBg : c.chrome)
                      .border_b(isInputFocused(activeInput, cx) && isOnline ? 2 : 1)
                      .border_color(
                        !isOnline ? c.border : isInputFocused(activeInput, cx) ? c.focusBorder : c.borderStrong
                      )
                      .child(
                        div()
                          .w(68)
                          .pl(10)
                          .flex_none()
                          .text_size(12)
                          .font_medium()
                          .text_color(isOnline ? c.muted : c.dim)
                          .child(t(isWt ? "projectHome.inputBranchLabel" : "projectHome.inputNameLabel"))
                      )
                      .child(
                        Input.new(activeInput)
                          .flex_1()
                          .min_w(0)
                          .h_full()
                          .text_size(12.5)
                          .text_color(isOnline ? c.fg : c.dim)
                          .when(isWt && hasTyped && Boolean(hostCodeFont().family), (el) =>
                            el.font_family(hostCodeFont().family as string)
                          )
                      )
                      .child(
                        h_flex()
                          .id("ph-input-clear")
                          .w(30)
                          .h_full()
                          .flex_none()
                          .items_center()
                          .justify_center()
                          .when(hasTyped && isOnline, (el) =>
                            el
                              .cursor_pointer()
                              .tooltip(t("projectHome.clearInput"))
                              .hover((sh) => sh.bg(c.hover))
                              .on_click((_e, c2) => {
                                activeInput.set_value("");
                                activeInput.focus();
                                c2.notify();
                              })
                              .child(svg(I("x")).w(12).h(12).text_color(c.dim))
                          )
                      )
                  )
                  // Permanently reserved 32px feedback slot (0.0px shift when switching online/offline)
                  .child(
                    h_flex()
                      .w_full()
                      .h(32)
                      .items_center()
                      .when(!isOnline, (el) =>
                        el.child(
                          h_flex()
                            .w_full()
                            .h(32)
                            .px(10)
                            .gap(10)
                            .items_center()
                            .justify_between()
                            .bg(c.blockedSurface)
                            .child(
                              h_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(6)
                                .items_center()
                                .child(svg(I("alert-circle")).w(13).h(13).flex_none().text_color(c.blocked))
                                .child(
                                  flexTruncateText(
                                    t("projectHome.offlineMachineNotice", {
                                      host: this.machineLabel(binding.machine),
                                    }),
                                    { size: 12, color: c.blocked }
                                  )
                                )
                            )
                            .when(Boolean(onlineFallback), (e2) =>
                              e2.child(
                                h_flex()
                                  .id("ph-offline-switch")
                                  .h(24)
                                  .px(8)
                                  .flex_none()
                                  .items_center()
                                  .cursor_pointer()
                                  .hover((sh) => sh.bg(c.hover))
                                  .on_click((_e, c2) => {
                                    if (!onlineFallback) return;
                                    setUi({ projectHomeBindingKey: onlineFallback.bindingKey });
                                    if (proj.bindings.length > 1) {
                                      setRememberedProjectMachine(proj.projectId, onlineFallback.bindingKey);
                                    }
                                    this.ensureBranchesLoaded(onlineFallback, c2);
                                    c2.notify();
                                  })
                                  .child(
                                    div()
                                      .text_size(12)
                                      .font_semibold()
                                      .text_color(c.fg)
                                      .child(
                                        t("projectHome.switchToHost", {
                                          host: this.machineLabel(onlineFallback!.machine),
                                        })
                                      )
                                  )
                              )
                            )
                        )
                      )
                  )
                  // Overlay hero popovers rendered after Row 0..3 so GPUI paints them above inputs and controls
                  .when(machinePopOpen, (el) =>
                    el.child(div().absolute().top(36).right(0).child(this.renderMachinePopover(proj, binding)))
                  )
                  .when(agentPopOpen, (el) =>
                    el.child(div().absolute().top(84).left(0).child(this.renderAgentPopover()))
                  )
                  .when(basePopOpen, (el) =>
                    el.child(
                      div()
                        .absolute()
                        .top(84)
                        .when(narrowHome, (p) => p.right(0))
                        .when(!narrowHome, (p) => p.left(316))
                        .child(this.renderBasePopover(binding, resolvedBase))
                    )
                  )
              )
          )
          // Bottom Corners (28px single-line height)
          .child(
            h_flex()
              .w_full()
              .max_w(1120)
              .h(28)
              .items_center()
              .justify_between()
              .gap(12)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(4)
                  .items_center()
                  .child(
                    h_flex()
                      .id("ph-copy-path")
                      .h(26)
                      .px(6)
                      .max_w(240)
                      .items_center()
                      .cursor_pointer()
                      .hover((sh) => sh.bg(c.hover))
                      .tooltip(binding.folder)
                      .on_click((_e, c2) => {
                        copyToClipboard(binding.folder, { label: t("common.copied"), cx: c2 });
                      })
                      .child(
                        flexTruncateText(
                          binding.machine
                            ? `${binding.machine}:${this.shortFolder(binding.folder)}`
                            : this.shortFolder(binding.folder),
                          { size: 11.5, color: c.dim, fontFamily: hostCodeFont().family }
                        )
                      )
                  )
                  .when(effIsGit, (el) =>
                    el.child(div().text_size(11.5).text_color(c.borderStrong).child("·")).child(
                      h_flex()
                        .h(26)
                        .px(4)
                        .gap(5)
                        .items_center()
                        .child(svg(I("git-branch")).w(11).h(11).flex_none().text_color(c.dim))
                        .child(
                          flexTruncateText(binding.currentBranch || cachedInfo?.current || "HEAD", {
                            size: 11.5,
                            color: c.dim,
                            fontFamily: hostCodeFont().family,
                          })
                        )
                        .when(binding.dirty, (e2) =>
                          e2.child(div().w(6).h(6).rounded_full().bg(c.blocked).tooltip(t("projectHome.dirtyFiles")))
                        )
                    )
                  )
                  .when(effIsGit && worktreeList.length > 0, (el) => {
                    const wtOpen = this.popover === "worktrees";
                    return el.child(div().text_size(11.5).text_color(c.borderStrong).child("·")).child(
                      div()
                        .relative()
                        .child(
                          h_flex()
                            .id("ph-trigger-worktrees")
                            .h(26)
                            .px(6)
                            .gap(4)
                            .items_center()
                            .bg(wtOpen ? c.hover : "#00000000")
                            .cursor_pointer()
                            .hover((sh) => sh.bg(c.hover))
                            .on_click((_e, c2) => {
                              this.popover = this.popover === "worktrees" ? null : "worktrees";
                              c2.notify();
                            })
                            .child(
                              div()
                                .text_size(11.5)
                                .text_color(wtOpen ? c.fg : c.dim)
                                .child(t("projectHome.worktreesCount", { n: worktreeList.length }))
                            )
                            .child(svg(I("chevron-up")).w(10).h(10).flex_none().text_color(c.dim))
                        )
                        .when(wtOpen, (e2) =>
                          e2.child(div().absolute().bottom(32).left(0).child(this.renderWorktreesPopover(binding)))
                        )
                    );
                  })
              )
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .when(buckets.all.length > 0, (el) => {
                    const thOpen = this.popover === "threads";
                    const tokens: Element[] = [];
                    if (narrowHome) {
                      tokens.push(
                        div()
                          .text_size(11.5)
                          .text_color(buckets.attn > 0 ? c.fg : c.dim)
                          .child(t("projectHome.threadsTotal", { n: buckets.all.length }))
                      );
                    } else {
                      if (buckets.attn > 0) {
                        tokens.push(
                          h_flex()
                            .gap(5)
                            .items_center()
                            .child(div().w(6).h(6).rounded_full().bg(c.blocked))
                            .child(
                              div()
                                .text_size(11.5)
                                .font_medium()
                                .text_color(c.fg)
                                .child(`${t("projectHome.threadsAttn")} ${buckets.attn}`)
                            )
                        );
                      }
                      if (buckets.working > 0) {
                        if (tokens.length > 0) tokens.push(div().text_size(11.5).text_color(c.borderStrong).child("·"));
                        tokens.push(
                          div()
                            .text_size(11.5)
                            .text_color(c.dim)
                            .child(`${t("badge.working")} ${buckets.working}`)
                        );
                      }
                      if (buckets.active > 0) {
                        if (tokens.length > 0) tokens.push(div().text_size(11.5).text_color(c.borderStrong).child("·"));
                        tokens.push(
                          div()
                            .text_size(11.5)
                            .text_color(c.dim)
                            .child(`${t("projectHome.threadsActive")} ${buckets.active}`)
                        );
                      }
                      if (buckets.dormant > 0) {
                        if (tokens.length > 0) tokens.push(div().text_size(11.5).text_color(c.borderStrong).child("·"));
                        tokens.push(
                          div()
                            .text_size(11.5)
                            .text_color(c.dim)
                            .child(`${t("projectHome.threadsDormant")} ${buckets.dormant}`)
                        );
                      }
                    }
                    return el.child(
                      div()
                        .relative()
                        .child(
                          h_flex()
                            .id("ph-trigger-threads")
                            .h(26)
                            .px(6)
                            .gap(5)
                            .items_center()
                            .bg(thOpen ? c.hover : "#00000000")
                            .cursor_pointer()
                            .hover((sh) => sh.bg(c.hover))
                            .on_click((_e, c2) => {
                              this.popover = this.popover === "threads" ? null : "threads";
                              c2.notify();
                            })
                            .children(tokens)
                            .child(svg(I("chevron-up")).w(10).h(10).flex_none().text_color(c.dim))
                        )
                        .when(thOpen, (e2) =>
                          e2.child(div().absolute().bottom(32).right(0).child(this.renderThreadsPopover(proj, buckets)))
                        )
                    );
                  })
                  .when(buckets.all.length === 0, (el) =>
                    el.child(
                      h_flex()
                        .gap(4)
                        .items_center()
                        .child(zedKbd(c, effIsGit ? "Enter · Alt+W" : "Enter"))
                    )
                  )
              )
          )
      );
  }
}
