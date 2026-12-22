import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle, Popup } from "gpui-base";
import { agents, checking, knownAgents, nextCommand, panes, settings as hostSettings, spaces, terminals } from "herdr";
import type { Color, KeepCx, KeepUiState, ResolvedMachineAgent, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  hostCodeFont,
  t,
  withFrameSnapshot,
  frameShared as shared,
  AGENT_DEFS,
  MAX_PINNED_AGENTS,
  agentMeta,
  renderAgentIcon,
  renderProjectIcon,
  renderHostPill,
  formatHostLabel,
  formatBindingLabel,
  resolveSessionView,
  createViewScope,
  normalizeKey,
  onInputChange,
  trackInputFocus,
  keepKeyboardAfterPress,
  isInputFocused,
  anyInputFocused,
  flexTruncateText,
  zedInteractive,
  zedTab,
  zedScrollRegion,
  zedInputField,
  setQaScopeMeta,
  zedBtn,
  zedIconBtn,
  zedFloatCard,
  zedPill,
  zedRailRow,
  zedKbd,
  formatRelativeAge,
  copyToClipboard,
  showToast,
  getState,
  setUi,
  getMachineHealth,
  backfillGitCacheFromBranches,
  findUnifiedProjectByKey,
  getDefaultOnlineBinding,
  getRememberedLastAgent,
  getRememberedWorktreeMode,
  setRememberedWorktreeMode,
  setRememberedProjectMachine,
  probeMachineAgents,
  getCachedMachineAgents,
  resolveMachineAgentCatalog,
  partitionMachineLauncherAgents,
  listMachineBranches,
  gitFetchMachine,
  createNewThread,
  selectThread,
  closeProjectHome,
  openNewProjectDialog,
  openSettingsDialog,
  resolveEffectiveProject,
  resolveSessionAttentionTone,
  getSettings,
  lookupSessionView,
  normalizeFolderPath,
  canonicalComparePath,
  locKey,
  type UnifiedBinding,
  type UnifiedProject,
  hostZoom,
} from "../../src/keep_core.ts";

type PopoverKind = "machine" | "agent" | "base" | "worktrees" | "threads" | null;

export default class KeepProjectHome extends View {
  _closed!: boolean;
  _scope!: ViewScope | null;
  _branchGenByKey!: Record<string, number>;
  _agentProbeGen!: number;
  _agentProbeMachine!: string | null;
  _lastKey!: string | null;
  _lastBindingTrack!: string | null;
  _submitting!: boolean;
  _fetching!: boolean;
  _fetchError!: string | null;
  _launchError!: string | null;
  _viewW!: number;
  _viewH!: number;
  _closedOutKind!: PopoverKind;
  _closedOutAt!: number;
  _popScrollIndexMap!: number[];

  handle!: FocusHandle;
  branchInput!: InputState;
  titleInput!: InputState;
  popScroll!: ScrollHandle;

  agent!: string;
  agentEntries!: ResolvedMachineAgent[];
  agentsProbed!: boolean;
  showMoreAgents!: boolean;
  popover!: PopoverKind;
  popIdx!: number;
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
      remote: { forge: string; slug: string; url: string } | null;
      branches: Array<Record<string, any>>;
      worktrees: Array<{ path: string; branch: string | null; detached?: boolean }>;
      lastFetchedAt: number | null;
    }
  >;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._scope = createViewScope(this, cx, { modName: "keep-project-home" });
    this._branchGenByKey = {};
    this._agentProbeGen = 0;
    this._agentProbeMachine = null;
    this._lastKey = null;
    this._lastBindingTrack = null;
    this._submitting = false;
    this._fetching = false;
    this._fetchError = null;
    this._launchError = null;
    this._viewW = 0;
    this._viewH = 0;
    this._closedOutKind = null;
    this._closedOutAt = 0;
    this._popScrollIndexMap = [];

    this.handle = cx.focus_handle();
    this.popScroll = ScrollHandle.new();
    this.agentEntries = [];
    this.agentsProbed = false;
    this.showMoreAgents = false;
    this.popover = null;
    this.popIdx = -1;
    this.threadHostFilter = "all";
    this.baseByBinding = {};
    this.branchCache = {};

    this.agent = getRememberedLastAgent() || "claude";

    this.branchInput = trackInputFocus(InputState.new({ placeholder: t("projectHome.branchPlaceholder") }), {
      onFocus: (_e, c2) => c2?.notify?.(),
      onBlur: (_e, c2) => c2?.notify?.(),
    });
    onInputChange(this.branchInput, (_e, c2) => c2.notify());
    this.branchInput.on("submit", (_e, c2) => this.launch(c2));

    this.titleInput = trackInputFocus(InputState.new({ placeholder: t("projectHome.localNamePlaceholder") }), {
      onFocus: (_e, c2) => c2?.notify?.(),
      onBlur: (_e, c2) => c2?.notify?.(),
    });
    onInputChange(this.titleInput, (_e, c2) => c2.notify());
    this.titleInput.on("submit", (_e, c2) => this.launch(c2));

    this._scope?.spawn(async (cCmd, isClosed) => {
      while (!isClosed()) {
        const cmd = await nextCommand().catch(() => null);
        if (!cmd || isClosed()) break;
        if (cmd === "focus") {
          const { binding } = this.resolveContext();
          if (binding?.online) {
            const effIsGit = this.effectiveIsGit(binding);
            const isWt = effIsGit && getRememberedWorktreeMode(binding.machine, binding.folder) === "worktree";
            const targetInp = isWt ? this.branchInput : this.titleInput;
            targetInp?.focus();
          } else {
            this.handle?.focus();
          }
          cCmd.notify();
        }
      }
    });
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

  machineLabel(machine: string | null | undefined, allBindings?: UnifiedBinding[]): string {
    if (allBindings && allBindings.length > 0) {
      const m = machine ?? null;
      const hit = allBindings.find((b) => (b.machine ?? null) === m);
      if (hit) return formatBindingLabel(hit, allBindings);
    }
    return formatHostLabel(machine ?? null);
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
      remote: existing?.remote || null,
      branches: existing?.branches || [],
      worktrees: existing?.worktrees || [],
      lastFetchedAt: existing?.lastFetchedAt || null,
    };
    const gen = (this._branchGenByKey[key] || 0) + 1;
    this._branchGenByKey[key] = gen;
    const folder = binding.folder;
    const machine = binding.machine;
    const bindingRoot = binding.root || binding.folder;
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
            remote: existing?.remote || null,
            branches: existing?.branches || [],
            worktrees: existing?.worktrees || [],
            lastFetchedAt: existing?.lastFetchedAt || null,
          };
        } else {
          backfillGitCacheFromBranches(machine, folder, res);
          const rootCanon = canonicalComparePath(res.repoRoot || bindingRoot, machine);
          const linkedWts = (Array.isArray(res.worktrees) ? res.worktrees : []).filter(
            (w: any) => w?.path && canonicalComparePath(w.path, machine) !== rootCanon
          );
          this.branchCache[key] = {
            loading: false,
            isGit: res.isGit,
            current: res.current || binding.currentBranch || null,
            upstreamDefault: res.upstreamDefault || res.defaultBranch || binding.defaultBranch || null,
            upstreamDefaultRef: res.upstreamDefaultRef || null,
            remote: res.remote || existing?.remote || null,
            branches: Array.isArray(res.branches) ? res.branches : [],
            worktrees: linkedWts,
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

  ensureAgentsLoaded(binding: UnifiedBinding | null, _cx: KeepCx | null = null, force = false): void {
    if (!binding?.online || (typeof checking === "function" && checking())) {
      return;
    }
    const reqMachine = binding.machine ?? null;
    if ((this._agentProbeMachine ?? null) !== reqMachine) {
      this.agentEntries = [];
    }
    const cached = getCachedMachineAgents(reqMachine);
    if (cached && cached.length > 0) {
      this.agentEntries = cached;
    }
    if (!force && this.agentsProbed && (this._agentProbeMachine ?? null) === reqMachine) {
      return;
    }
    const gen = ++this._agentProbeGen;
    this._agentProbeMachine = reqMachine;
    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      const [kaRes, probeRes] = await Promise.all([
        knownAgents({ on: reqMachine })
          .then((r) => ({ ok: true, list: Array.isArray(r) ? r : [] }))
          .catch(() => ({ ok: false, list: [] as any[] })),
        probeMachineAgents(reqMachine),
      ]);
      if (isClosed() || gen !== this._agentProbeGen) return;
      const reconcileMode = kaRes.ok && probeRes.ok ? true : kaRes.ok || probeRes.ok ? "additive" : false;
      const resolved = resolveMachineAgentCatalog(reqMachine, kaRes.list, probeRes.agents, {
        reconcile: reconcileMode,
        agentBins: probeRes.agentBins,
      });
      this.agentEntries = resolved;
      this.agentsProbed = true;
      const { pinned, more } = partitionMachineLauncherAgents(resolved);
      const availableIds = [...pinned.map((e) => e.id), ...more.map((e) => e.id), "shell"];
      if (!availableIds.includes(this.agent)) {
        this.agent = availableIds[0] || "shell";
      }
      c2.notify();
    });
  }

  getAgentEntries(binding: UnifiedBinding | null): ResolvedMachineAgent[] {
    const reqMachine = binding?.machine ?? null;
    const cached = getCachedMachineAgents(reqMachine);
    if (cached && cached.length > 0) return cached;
    if ((this._agentProbeMachine ?? null) === reqMachine && this.agentEntries.length > 0) {
      return this.agentEntries;
    }
    return [];
  }

  getAgentBuckets(binding: UnifiedBinding | null): {
    entries: ResolvedMachineAgent[];
    pinned: ResolvedMachineAgent[];
    more: ResolvedMachineAgent[];
    installed: ResolvedMachineAgent[];
    shellDef: { id: string; name: string; icon: string; tint: boolean; color: Color | null };
  } {
    const c = C();
    const entries = this.getAgentEntries(binding);
    const { pinned, more, installed } = partitionMachineLauncherAgents(entries);
    const shellDef = {
      id: "shell",
      name: t("newThread.shell"),
      icon: I("terminal"),
      tint: true,
      color: c.muted,
    };
    return { entries, pinned, more, installed, shellDef };
  }

  triggerFetch(binding: UnifiedBinding | null, cx: KeepCx): void {
    if (!binding?.online || this._fetching || (typeof checking === "function" && checking())) {
      return;
    }
    this._fetching = true;
    this._fetchError = null;
    cx.notify();
    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      const res = await gitFetchMachine(binding.folder, binding.machine);
      if (isClosed()) return;
      this._fetching = false;
      if (res.ok) {
        this._fetchError = null;
        const entry = this.branchCache[binding.bindingKey];
        if (entry) entry.lastFetchedAt = Date.now();
        this.ensureBranchesLoaded(binding, c2, true);
      } else if (res.error) {
        this._fetchError = res.error;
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
  ): {
    existingWt: boolean;
    existingWtPath: string | null;
    existingLocalRef: boolean;
    existingRemoteRef: boolean;
    matchedRemoteRef: string | null;
    matchedRemoteName: string | null;
    typed: string;
  } {
    const empty = {
      existingWt: false,
      existingWtPath: null,
      existingLocalRef: false,
      existingRemoteRef: false,
      matchedRemoteRef: null,
      matchedRemoteName: null,
      typed: "",
    };
    if (!binding || !isWt) return empty;
    const typed = this.branchInput.value().trim();
    if (!typed) return empty;
    const cached = this.branchCache[binding.bindingKey];
    const worktrees = cached?.worktrees || [];
    const branches = cached?.branches || [];
    const matchedWt = worktrees.find((w) => w.branch === typed) || null;
    const matchedLocalBr =
      branches.find((b) => b.kind === "local" && (b.shortName === typed || b.name === typed)) || null;
    const existingWtPath = matchedWt?.path || matchedLocalBr?.checkedOutIn || null;
    const existingWt = Boolean(matchedWt || matchedLocalBr?.checkedOutIn);
    const existingLocalRef =
      !existingWt && branches.some((b) => b.kind === "local" && (b.name === typed || b.shortName === typed));
    const matchedRemoteBr =
      !existingWt && !existingLocalRef
        ? branches.find((b) => b.kind === "remote" && (b.shortName === typed || b.name === typed)) || null
        : null;
    return {
      existingWt,
      existingWtPath,
      existingLocalRef,
      existingRemoteRef: Boolean(matchedRemoteBr),
      matchedRemoteRef: matchedRemoteBr?.ref ? String(matchedRemoteBr.ref) : null,
      matchedRemoteName: matchedRemoteBr?.name ? String(matchedRemoteBr.name) : null,
      typed,
    };
  }

  launch(cx: KeepCx): void {
    const { proj, binding } = this.resolveContext();
    if (!proj || !binding?.online || this._submitting) return;
    const effIsGit = this.effectiveIsGit(binding);
    const isWt = effIsGit && getRememberedWorktreeMode(binding.machine, binding.folder) === "worktree";
    const rawVal = (isWt ? this.branchInput.value() : this.titleInput.value()).trim();
    const { existingWt, existingWtPath, matchedRemoteRef } = this.matchInputBranchState(binding, isWt);
    const explicitBase = isWt ? this.resolvedBaseValue(binding) || matchedRemoteRef : null;

    const attachPath = existingWt && existingWtPath ? existingWtPath : null;
    const targetSpaceId = attachPath
      ? spaces().find(
          (sp) =>
            (sp.machine ?? null) === binding.machine &&
            normalizeFolderPath(sp.folder) === normalizeFolderPath(attachPath)
        )?.id || null
      : binding.spaceIds?.[0] || null;

    const agentBuckets = this.getAgentBuckets(binding);
    const selectedAgentEntry = agentBuckets.installed.find((e) => e.id === this.agent) || null;
    const launchAgentKind =
      this.agent === "shell" || selectedAgentEntry
        ? this.agent
        : !this.agentsProbed && agentBuckets.entries.length === 0
          ? this.agent
          : agentBuckets.pinned[0]?.id || agentBuckets.installed[0]?.id || "shell";
    const launchAgentEntry = agentBuckets.installed.find((e) => e.id === launchAgentKind) || null;
    this._submitting = true;
    this._launchError = null;
    this.popover = null;
    this.popIdx = -1;
    this.showMoreAgents = false;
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
        agentKind: launchAgentKind,
        customArgv: launchAgentEntry?.run || null,
        isScratch: false,
      });
      if (isClosed()) return;
      this._submitting = false;
      if (res.ok) {
        this._launchError = null;
        this.branchInput.set_value("");
        this.titleInput.set_value("");
      } else if (res.error) {
        this._launchError = res.error;
      }
      c2.notify();
    });
  }

  projectThreadBuckets(proj: UnifiedProject): {
    all: Array<{
      tabId: string;
      title: string;
      isUntitled: boolean;
      promotedBranchTitle: boolean;
      untitledSubLabel: string | null;
      agent: string;
      machine: string | null;
      bindingKey: string;
      folder: string | null;
      branch: string | null;
      settled: boolean;
      snoozed: boolean;
      updatedAt: number;
      urgent: boolean;
      attentionReason: string | null;
      attentionTone: "blocked" | "indigo" | "error" | "violet";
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
      isUntitled: boolean;
      promotedBranchTitle: boolean;
      untitledSubLabel: string | null;
      agent: string;
      machine: string | null;
      bindingKey: string;
      folder: string | null;
      branch: string | null;
      settled: boolean;
      snoozed: boolean;
      updatedAt: number;
      urgent: boolean;
      attentionReason: string | null;
      attentionTone: "blocked" | "indigo" | "error" | "violet";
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
        const sess = lookupSessionView(
          st.sessions,
          spMachine && !tab.id.includes("/") ? `${spMachine}/${tab.id}` : tab.id
        );
        const tabPanes = panesByTab.get(tab.id) || [];
        const cls = resolveSessionView(tab, sp, sess, s, st, tabPanes, termMap, agentMap, pal);
        if (cls.archived) continue;
        hostSet.add(owningBKey);
        const urgent = Boolean(cls.primaryAttention?.elevatesInActive);
        const attentionTone = resolveSessionAttentionTone(cls, { includeUnread: false }) || "blocked";
        rows.push({
          tabId: tab.id,
          title: cls.title || sess?.title || tab.name || t("thread.untitled"),
          isUntitled: Boolean(cls.isUntitled),
          promotedBranchTitle: Boolean(cls.promotedBranchTitle),
          untitledSubLabel: cls.untitledSubLabel || null,
          agent: cls.agentKind || sess?.snapshot?.agent || sess?.lastKnownAgent || "shell",
          machine: spMachine,
          bindingKey: owningBKey,
          folder: cls.cwd || sp.folder || null,
          branch: cls.branch || sess?.snapshot?.branch || gi?.branch || null,
          settled: Boolean(cls.settled),
          snoozed: Boolean(cls.snoozedActive),
          updatedAt: Number(cls.lastActivityAt || cls.updatedAt || sess?.lastActivityAt || sess?.updatedAt || 0),
          urgent,
          attentionReason: cls.badge?.label || cls.statusMsg || (cls.isWokeAttention ? t("badge.shortWoke") : null),
          attentionTone,
          status: cls.isWorkingNow ? "working" : cls.effectiveActivity || "idle",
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

  buildBaseGroups(
    binding: UnifiedBinding,
    currentBaseDisplay: string
  ): {
    groups: Array<{
      id: string;
      label: string;
      rows: Array<{ id: string; value: string; label: string; age: string }>;
    }>;
    flatRows: Array<{ id: string; value: string; label: string; age: string }>;
    moreOtherCount: number;
    activeVal: string;
  } {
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
    const typedQ = this.branchInput.value().trim().toLowerCase();
    const otherAll: BaseRow[] = [];
    for (const br of branches) {
      const name = String(br.name || "");
      if (!name) continue;
      if (upstreamRows.some((u) => u.value === br.ref || (u.label === name && br.kind === "remote"))) continue;
      if (br.kind === "local" || br.kind === "remote") {
        if (
          typedQ &&
          !name.toLowerCase().includes(typedQ) &&
          !String(br.shortName || "")
            .toLowerCase()
            .includes(typedQ)
        ) {
          continue;
        }
        const ts = Number(br.committerDate) ? Number(br.committerDate) * 1000 : 0;
        otherAll.push(formatRow(br, name, ts ? formatRelativeAge(ts) : ""));
      }
    }
    if (upstreamRows.length === 0 && !branches.length && currentBaseDisplay && currentBaseDisplay !== "HEAD") {
      upstreamRows.push({ id: currentBaseDisplay, value: currentBaseDisplay, label: currentBaseDisplay, age: "" });
    }

    const shownOther = otherAll.slice(0, 24);
    const moreOtherCount = Math.max(0, otherAll.length - shownOther.length);
    const groups = [
      { id: "up", label: t("projectHome.grpUpstream"), rows: upstreamRows },
      { id: "head", label: t("projectHome.grpHead"), rows: headRows },
      { id: "other", label: t("projectHome.grpOther"), rows: shownOther },
    ].filter((g) => g.rows.length > 0);
    const flatRows = groups.flatMap((g) => g.rows);
    return { groups, flatRows, moreOtherCount, activeVal };
  }

  filteredThreadRows(proj: UnifiedProject, buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>) {
    void proj;
    return this.threadHostFilter === "all" || !buckets.hasMultiHostThreads
      ? buckets.all
      : buckets.all.filter((r) => r.bindingKey === this.threadHostFilter);
  }

  togglePopover(kind: Exclude<PopoverKind, null>, c2: KeepCx): void {
    const justClosedSame = this._closedOutKind === kind && Date.now() - this._closedOutAt < 300;
    this._closedOutKind = null;
    if (justClosedSame) return;
    this.popover = this.popover === kind ? null : kind;
    this.popIdx = -1;
    if (kind === "agent" && this.popover !== "agent") {
      this.showMoreAgents = false;
    }
    if (this.popover) {
      this._popScrollIndexMap = [];
      this.popScroll?.scroll_to_item?.(0);
      this.handle?.focus?.();
    }
    c2.notify();
  }

  wrapPopoverContent(kind: Exclude<PopoverKind, null>, opensUp: boolean, card: Element): Element {
    return zedInteractive(
      div()
        .when(opensUp, (el) => el.pb(4))
        .when(!opensUp, (el) => el.pt(4))
        .child(card),
      {
        id: `ph-pop-wrap-inner-${kind}`,
        role: "region",
        label: kind,
        cursorPointer: false,
        onMouseDownOut: (_ev, c2) => {
          if (this.popover !== kind) return;
          this._closedOutKind = kind;
          this._closedOutAt = Date.now();
          this.popover = null;
          this.popIdx = -1;
          if (kind === "agent") this.showMoreAgents = false;
          c2?.notify?.();
        },
      }
    );
  }

  groupThreadRows(rows: ReturnType<KeepProjectHome["projectThreadBuckets"]>["all"]) {
    type Row = (typeof rows)[number];
    const attn: Row[] = [];
    const working: Row[] = [];
    const active: Row[] = [];
    const dormant: Row[] = [];
    for (const r of rows) {
      if (r.settled || r.snoozed) dormant.push(r);
      else if (r.urgent) attn.push(r);
      else if (r.status === "working") working.push(r);
      else active.push(r);
    }
    return [
      { id: "attn" as const, label: t("projectHome.threadsAttn"), dotColorKey: "blocked" as const, rows: attn },
      { id: "working" as const, label: t("badge.working"), dotColorKey: "working" as const, rows: working },
      { id: "active" as const, label: t("projectHome.threadsActive"), dotColorKey: null, rows: active },
      { id: "dormant" as const, label: t("projectHome.threadsDormant"), dotColorKey: null, rows: dormant },
    ].filter((g) => g.rows.length > 0);
  }

  getPopoverActions(
    proj: UnifiedProject,
    binding: UnifiedBinding,
    buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>,
    resolvedBaseDisplay: string
  ): Array<(c2: KeepCx) => void> {
    if (this.popover === "machine") {
      return [
        ...proj.bindings.map((bd) => (c2: KeepCx) => {
          setUi({ projectHomeBindingKey: bd.bindingKey });
          if (bd.online) setRememberedProjectMachine(proj.projectId, bd.bindingKey);
          this.popover = null;
          this.popIdx = -1;
          this.ensureBranchesLoaded(bd, c2);
          c2.notify();
        }),
        (c2: KeepCx) => {
          this.popover = null;
          this.popIdx = -1;
          openNewProjectDialog({ linkProjectKey: proj.projectId });
          c2.notify();
        },
      ];
    }
    if (this.popover === "agent") {
      const { pinned, more } = this.getAgentBuckets(binding);
      const selectAgent = (agId: string) => (c2: KeepCx) => {
        this.agent = agId;
        this.popover = null;
        this.popIdx = -1;
        this.showMoreAgents = false;
        c2.notify();
      };
      return [
        ...pinned.map((e) => selectAgent(e.id)),
        ...(more.length > 0
          ? [
              (c2: KeepCx) => {
                this.showMoreAgents = !this.showMoreAgents;
                c2.notify();
              },
              ...(this.showMoreAgents ? more.map((e) => selectAgent(e.id)) : []),
            ]
          : []),
        selectAgent("shell"),
      ];
    }
    if (this.popover === "base") {
      const { flatRows } = this.buildBaseGroups(binding, resolvedBaseDisplay);
      return [
        ...flatRows.map((row) => (c2: KeepCx) => {
          this.baseByBinding[binding.bindingKey] = row.value;
          this.popover = null;
          this.popIdx = -1;
          c2.notify();
        }),
        (c2: KeepCx) => {
          this.triggerFetch(binding, c2);
        },
      ];
    }
    if (this.popover === "worktrees") {
      const wts = this.branchCache[binding.bindingKey]?.worktrees || [];
      return wts.map((wt) => (c2: KeepCx) => {
        if (this.effectiveIsGit(binding)) {
          setRememberedWorktreeMode(binding.machine, binding.folder, "worktree");
        }
        this.branchInput.set_value(wt.branch || "");
        this.popover = null;
        this.popIdx = -1;
        this.branchInput.focus();
        c2.notify();
      });
    }
    if (this.popover === "threads") {
      const filtered = this.filteredThreadRows(proj, buckets);
      const rows = this.groupThreadRows(filtered).flatMap((g) => g.rows);
      return rows.map((row) => (c2: KeepCx) => {
        this.popover = null;
        this.popIdx = -1;
        selectThread(row.tabId);
        c2.notify();
      });
    }
    return [];
  }

  renderMachinePopover(proj: UnifiedProject, activeBinding: UnifiedBinding, wEff = 900, hEff = 700): Element {
    const c = C();
    const popW = Math.min(312, Math.max(248, wEff - 40));
    const scrollMaxH = Math.min(260, Math.max(96, Math.floor(hEff * 0.5) - 52));
    const estH = proj.bindings.length * 52 + 8;
    this._popScrollIndexMap = proj.bindings.map((_, idx) => idx);

    return zedFloatCard(c, {
      id: "ph-pop-machine",
      width: popW,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .children([
          h_flex()
            .flex_none()
            .w_full()
            .h(28)
            .px(12)
            .bg(c.chrome)
            .border_b(1)
            .border_color(c.floatEdge)
            .items_center()
            .justify_between()
            .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.muted).child(t("projectHome.grpMachines")))
            .child(div().text_size(UI.fsMeta).text_color(c.dim).child(`${proj.bindings.length}`)),
          v_flex()
            .id("ph-pop-machine-scroll")
            .track_scroll(this.popScroll)
            .w_full()
            .when(estH > scrollMaxH, (el) => el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar())
            .py(4)
            .children(
              proj.bindings.map((bd, idx) => {
                const on = bd.bindingKey === activeBinding.bindingKey;
                const kbdHi = this.popover === "machine" && this.popIdx === idx;
                const folderText = this.shortFolder(bd.folder);
                return zedRailRow(c, {
                  id: `ph-m-${bd.bindingKey}`,
                  railW: 3,
                  railColor: on ? c.selRail : kbdHi ? c.borderStrong : "#00000000",
                  bg: on ? c.selected : kbdHi ? c.hover : "#00000000",
                  hoverBg: on ? null : c.hover,
                  px: 12,
                  py: 8,
                  gap: 8,
                  tooltip: `${formatBindingLabel(bd, proj.bindings)} — ${bd.folder}`,
                  onHover: (hov, c2) => {
                    if (hov && this.popIdx !== idx) {
                      this.popIdx = idx;
                      c2.notify();
                    } else if (!hov && this.popIdx === idx) {
                      this.popIdx = -1;
                      c2.notify();
                    }
                  },
                  onClick: (_e, c2) => {
                    setUi({ projectHomeBindingKey: bd.bindingKey });
                    if (bd.online) setRememberedProjectMachine(proj.projectId, bd.bindingKey);
                    this.popover = null;
                    this.popIdx = -1;
                    this.ensureBranchesLoaded(bd, c2);
                    c2.notify();
                  },
                  child: h_flex()
                    .w_full()
                    .items_start()
                    .justify_between()
                    .gap(8)
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(8)
                        .items_start()
                        .child(
                          div()
                            .pt(2)
                            .flex_none()
                            .child(
                              svg(I(bd.machine ? "server" : "monitor"))
                                .w(13)
                                .h(13)
                                .text_color(bd.online ? c.fg : c.dim)
                            )
                        )
                        .child(
                          v_flex()
                            .flex_1()
                            .min_w(0)
                            .gap(3)
                            .child(
                              h_flex()
                                .w_full()
                                .min_w(0)
                                .gap(6)
                                .items_center()
                                .child(
                                  flexTruncateText(formatBindingLabel(bd, proj.bindings), {
                                    size: UI.fsControl,
                                    weight: on ? "semibold" : "medium",
                                    color: bd.online ? c.fg : c.dim,
                                  })
                                )
                                .child(
                                  div()
                                    .w(6)
                                    .h(6)
                                    .rounded_full()
                                    .flex_none()
                                    .bg(bd.online ? c.done : c.blocked)
                                )
                            )
                            .child(
                              h_flex()
                                .w_full()
                                .min_w(0)
                                .items_center()
                                .child(
                                  flexTruncateText(folderText, {
                                    size: UI.fsMeta,
                                    color: c.dim,
                                    fontFamily: hostCodeFont().family,
                                  })
                                )
                            )
                        )
                    )
                    .child(
                      h_flex()
                        .flex_none()
                        .pt(2)
                        .child(
                          !bd.online
                            ? zedPill(c, { label: t("projectHome.offline"), tone: "blocked", size: "xs" })
                            : on
                              ? svg(I("check")).w(12).h(12).flex_none().text_color(c.accentText)
                              : div()
                        )
                    ),
                });
              })
            ),
          zedRailRow(c, {
            id: "ph-m-add-host",
            bg: this.popover === "machine" && this.popIdx === proj.bindings.length ? c.hover : c.chrome,
            hoverBg: c.hover,
            borderTopColor: c.floatEdge,
            h: 34,
            px: 12,
            gap: 7,
            onHover: (hov, c2) => {
              const addIdx = proj.bindings.length;
              if (hov && this.popIdx !== addIdx) {
                this.popIdx = addIdx;
                c2.notify();
              } else if (!hov && this.popIdx === addIdx) {
                this.popIdx = -1;
                c2.notify();
              }
            },
            onClick: (_e, c2) => {
              this.popover = null;
              this.popIdx = -1;
              openNewProjectDialog({ linkProjectKey: proj.projectId });
              c2.notify();
            },
            child: h_flex()
              .w_full()
              .gap(7)
              .items_center()
              .child(svg(I("plus")).w(12).h(12).flex_none().text_color(c.muted))
              .child(
                div().text_size(UI.fsSub).font_medium().text_color(c.muted).child(t("projectHome.addAnotherMachine"))
              ),
          }),
        ]),
    });
  }

  renderAgentPopover(binding: UnifiedBinding, hEff = 700, flipUp = false): Element {
    const c = C();
    const { pinned, more, shellDef } = this.getAgentBuckets(binding);
    const listRows: Element[] = [];
    const scrollMap: number[] = [];
    let actionIdx = 0;

    const pushAgentRow = (
      ag: { id: string; name: string; icon: string; tint: boolean; color: Color | null },
      kbdHint?: string,
      borderTopColor?: Color | null
    ) => {
      const idx = actionIdx++;
      scrollMap.push(listRows.length);
      const on = this.agent === ag.id;
      const kbdHi = this.popover === "agent" && this.popIdx === idx;
      listRows.push(
        zedRailRow(c, {
          id: `ph-ag-${ag.id}`,
          railW: 3,
          railColor: on ? c.selRail : kbdHi ? c.borderStrong : "#00000000",
          bg: on ? c.selected : kbdHi ? c.hover : "#00000000",
          hoverBg: on ? null : c.hover,
          borderTopColor: borderTopColor || null,
          h: 32,
          px: 10,
          gap: 8,
          onHover: (hov, c2) => {
            if (hov && this.popIdx !== idx) {
              this.popIdx = idx;
              c2.notify();
            } else if (!hov && this.popIdx === idx) {
              this.popIdx = -1;
              c2.notify();
            }
          },
          onClick: (_e, c2) => {
            this.agent = ag.id;
            this.popover = null;
            this.popIdx = -1;
            this.showMoreAgents = false;
            c2.notify();
          },
          child: h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(8)
                .items_center()
                .child(renderAgentIcon(ag, 15, { c }))
                .child(
                  flexTruncateText(ag.name, {
                    size: UI.fsControl,
                    weight: on ? "semibold" : "medium",
                    color: c.fg,
                  })
                )
            )
            .when(on || Boolean(kbdHint), (e2) =>
              e2.child(
                h_flex()
                  .w(16)
                  .flex_none()
                  .justify_end()
                  .items_center()
                  .child(
                    on
                      ? svg(I("check")).w(12).h(12).flex_none().text_color(c.accentText)
                      : div()
                          .text_size(UI.fsMeta)
                          .text_color(c.dim)
                          .child(kbdHint || "")
                  )
              )
            ),
        })
      );
    };

    pinned.forEach((ag, i) => {
      pushAgentRow(ag, String(i + 1));
    });

    if (more.length > 0) {
      const toggleIdx = actionIdx++;
      scrollMap.push(listRows.length);
      const toggleHi = this.popover === "agent" && this.popIdx === toggleIdx;
      listRows.push(
        zedRailRow(c, {
          id: "ph-ag-more-toggle",
          railW: 3,
          railColor: toggleHi ? c.borderStrong : "#00000000",
          bg: toggleHi ? c.hover : c.chrome,
          hoverBg: c.hover,
          borderTopColor: c.floatEdge,
          h: 28,
          px: 10,
          gap: 8,
          onHover: (hov, c2) => {
            if (hov && this.popIdx !== toggleIdx) {
              this.popIdx = toggleIdx;
              c2.notify();
            } else if (!hov && this.popIdx === toggleIdx) {
              this.popIdx = -1;
              c2.notify();
            }
          },
          onClick: (_e, c2) => {
            this.showMoreAgents = !this.showMoreAgents;
            c2.notify();
          },
          child: h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              div()
                .text_size(UI.fsMeta)
                .font_medium()
                .text_color(c.muted)
                .child(t("agents.moreCount", { count: more.length }))
            )
            .child(
              svg(I(this.showMoreAgents ? "chevron-up" : "chevron-down"))
                .w(11)
                .h(11)
                .flex_none()
                .text_color(c.dim)
            ),
        })
      );
      if (this.showMoreAgents) {
        more.forEach((ag) => {
          pushAgentRow(ag);
        });
      }
    }

    pushAgentRow(shellDef, undefined, listRows.length > 0 ? c.floatEdge : null);

    const estH = listRows.length * 32 + 8;
    const availH = flipUp ? Math.floor(hEff * 0.5) + 12 : Math.floor(hEff * 0.5) - 28;
    const scrollMaxH = Math.min(260, Math.max(96, availH - 16));
    this._popScrollIndexMap = scrollMap;

    return zedFloatCard(c, {
      id: "ph-pop-agent",
      width: 196,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .py(4)
        .child(
          zedScrollRegion(
            v_flex()
              .w_full()
              .when(estH > scrollMaxH, (el) => el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar())
              .children(listRows),
            "ph-pop-agent-scroll",
            this.popScroll,
            { trackScroll: true }
          )
        ),
    });
  }

  renderBasePopover(
    binding: UnifiedBinding,
    currentBaseDisplay: string,
    wEff = 900,
    hEff = 700,
    flipUp = false
  ): Element {
    const c = C();
    const cached = this.branchCache[binding.bindingKey];
    const { groups, moreOtherCount, activeVal } = this.buildBaseGroups(binding, currentBaseDisplay);
    const popW = Math.min(344, Math.max(268, wEff - 40));
    const availH = flipUp ? Math.floor(hEff * 0.5) + 12 : Math.floor(hEff * 0.5) - 28;
    const scrollMaxH = Math.min(300, Math.max(96, availH - 48));
    const estH =
      groups.reduce((acc, g, idx) => acc + (idx > 0 ? 5 : 0) + (idx === 0 ? 26 : 28) + g.rows.length * 32, 0) +
      (moreOtherCount > 0 ? 26 : 0) +
      4;
    let flatIdx = 0;
    let childIdx = 0;
    const scrollMap: number[] = [];

    const scrollChildren: Element[] = [];
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const g = groups[gIdx];
      if (gIdx > 0) {
        scrollChildren.push(div().w_full().mt(4).border_t(1).border_color(c.borderSubtle));
        childIdx++;
      }
      scrollChildren.push(
        div()
          .px(12)
          .pt(gIdx === 0 ? 8 : 10)
          .pb(4)
          .text_size(UI.fsMeta)
          .font_semibold()
          .text_color(c.muted)
          .child(g.label)
      );
      childIdx++;
      for (const row of g.rows) {
        const rowIdx = flatIdx++;
        scrollMap[rowIdx] = childIdx++;
        const on = activeVal === row.value || activeVal === row.label;
        const kbdHi = this.popover === "base" && this.popIdx === rowIdx;
        scrollChildren.push(
          zedRailRow(c, {
            id: `ph-base-${row.id}`,
            railW: 3,
            railColor: on ? c.selRail : kbdHi ? c.borderStrong : "#00000000",
            bg: on ? c.selected : kbdHi ? c.hover : "#00000000",
            hoverBg: on ? null : c.hover,
            h: 32,
            px: 12,
            gap: 8,
            tooltip: row.label,
            onHover: (hov, c2) => {
              if (hov && this.popIdx !== rowIdx) {
                this.popIdx = rowIdx;
                c2.notify();
              } else if (!hov && this.popIdx === rowIdx) {
                this.popIdx = -1;
                c2.notify();
              }
            },
            onClick: (_e, c2) => {
              this.baseByBinding[binding.bindingKey] = row.value;
              this.popover = null;
              this.popIdx = -1;
              c2.notify();
            },
            child: h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .gap(8)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(7)
                  .items_center()
                  .child(
                    div()
                      .w(14)
                      .flex_none()
                      .child(on ? svg(I("check")).w(12).h(12).text_color(c.accentText) : div())
                  )
                  .child(
                    flexTruncateText(row.label, {
                      size: UI.fsControl,
                      weight: on ? "semibold" : "normal",
                      color: c.fg,
                      fontFamily: hostCodeFont().family,
                    })
                  )
              )
              .when(Boolean(row.age), (el) =>
                el.child(div().flex_none().text_size(UI.fsMeta).text_color(c.muted).child(row.age))
              ),
          })
        );
      }
    }
    if (moreOtherCount > 0) {
      scrollChildren.push(
        div()
          .px(12)
          .py(6)
          .text_size(UI.fsMeta)
          .text_color(c.dim)
          .child(t("projectHome.moreBranches", { n: moreOtherCount }))
      );
    }
    this._popScrollIndexMap = scrollMap;

    return zedFloatCard(c, {
      id: "ph-pop-base",
      width: popW,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .children([
          v_flex()
            .id("ph-pop-base-scroll")
            .track_scroll(this.popScroll)
            .w_full()
            .when(estH > scrollMaxH, (el) => el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar())
            .pb(4)
            .children(scrollChildren),
          zedRailRow(c, {
            id: "ph-base-fetch",
            bg: this.popover === "base" && this.popIdx === flatIdx ? c.hover : c.chrome,
            hoverBg: c.hover,
            borderTopColor: c.floatEdge,
            h: 34,
            px: 12,
            gap: 7,
            onHover: (hov, c2) => {
              if (hov && this.popIdx !== flatIdx) {
                this.popIdx = flatIdx;
                c2.notify();
              } else if (!hov && this.popIdx === flatIdx) {
                this.popIdx = -1;
                c2.notify();
              }
            },
            onClick: (_e, c2) => this.triggerFetch(binding, c2),
            child: h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(7)
                  .items_center()
                  .child(
                    (() => {
                      const ic = svg(I("refresh-cw")).w(12).h(12).flex_none().text_color(c.muted);
                      return this._fetching ? ic.spin(900) : ic;
                    })()
                  )
                  .child(
                    div()
                      .text_size(UI.fsSub)
                      .font_medium()
                      .text_color(c.muted)
                      .child(this._fetching ? t("projectHome.fetchingBranches") : t("projectHome.fetchRemoteBranches"))
                  )
              )
              .when(Boolean(cached?.lastFetchedAt) && !this._fetching, (el) =>
                el.child(div().text_size(UI.fsMeta).text_color(c.dim).child(formatRelativeAge(cached!.lastFetchedAt!)))
              ),
          }),
        ]),
    });
  }

  renderWorktreesPopover(
    proj: UnifiedProject,
    binding: UnifiedBinding,
    buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>,
    wEff = 900,
    hEff = 700
  ): Element {
    const c = C();
    const wts = this.branchCache[binding.bindingKey]?.worktrees || [];
    const hostLbl = formatBindingLabel(binding, proj.bindings);
    const popW = Math.min(340, Math.max(252, wEff - 40));
    const scrollMaxH = Math.min(280, Math.max(160, hEff - 130));
    const estH = wts.length * 34 + 4;
    this._popScrollIndexMap = wts.map((_, idx) => idx);

    return zedFloatCard(c, {
      id: "ph-pop-worktrees",
      width: popW,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pb(4)
        .children([
          h_flex()
            .flex_none()
            .w_full()
            .h(28)
            .px(12)
            .bg(c.chrome)
            .border_b(1)
            .border_color(c.floatEdge)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              flexTruncateText(`${t("projectHome.worktreesCount", { n: wts.length })} · ${hostLbl}`, {
                size: UI.fsMeta,
                weight: "semibold",
                color: c.muted,
              })
            )
            .child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child("↑↓ · ↵")),
          v_flex()
            .id("ph-pop-wt-scroll")
            .track_scroll(this.popScroll)
            .w_full()
            .when(estH > scrollMaxH, (el) => el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar())
            .pt(4)
            .children(
              wts.map((wt, idx) => {
                const wtCanon = canonicalComparePath(wt.path, binding.machine);
                const liveThread = buckets.all.find(
                  (r) => r.folder && canonicalComparePath(r.folder, r.machine) === wtCanon
                );
                const label = wt.branch || wt.path.split("/").filter(Boolean).pop() || "(detached)";
                const kbdHi = this.popover === "worktrees" && this.popIdx === idx;
                const wtStatusLabel = liveThread
                  ? liveThread.settled || liveThread.snoozed
                    ? t("projectHome.threadsDormant")
                    : liveThread.urgent
                      ? liveThread.attentionReason || t("projectHome.threadsAttn")
                      : liveThread.status === "working"
                        ? t("badge.working")
                        : t("projectHome.threadsActive")
                  : null;
                return zedRailRow(c, {
                  id: `ph-wt-${wt.branch || idx}`,
                  railW: 3,
                  railColor: kbdHi ? c.selRail : "#00000000",
                  bg: kbdHi ? c.hover : "#00000000",
                  hoverBg: c.hover,
                  minH: 32,
                  px: 12,
                  py: 7,
                  gap: 8,
                  tooltip: `${label} — ${this.shortFolder(wt.path)}`,
                  onHover: (hov, c2) => {
                    if (hov && this.popIdx !== idx) {
                      this.popIdx = idx;
                      c2.notify();
                    } else if (!hov && this.popIdx === idx) {
                      this.popIdx = -1;
                      c2.notify();
                    }
                  },
                  onClick: (_e, c2) => {
                    if (this.effectiveIsGit(binding)) {
                      setRememberedWorktreeMode(binding.machine, binding.folder, "worktree");
                    }
                    this.branchInput.set_value(wt.branch || "");
                    this.popover = null;
                    this.popIdx = -1;
                    this.branchInput.focus();
                    c2.notify();
                  },
                  child: h_flex()
                    .w_full()
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(7)
                        .items_center()
                        .child(
                          svg(I(wt.detached ? "folder-git" : "git-branch"))
                            .w(13)
                            .h(13)
                            .flex_none()
                            .text_color(c.dim)
                        )
                        .child(
                          flexTruncateText(label, {
                            size: UI.fsControl,
                            weight: "medium",
                            color: wt.branch ? c.fg : c.muted,
                            fontFamily: hostCodeFont().family,
                          })
                        )
                    )
                    .child(
                      h_flex()
                        .flex_none()
                        .gap(6)
                        .items_center()
                        .when(Boolean(liveThread), (el) =>
                          el.child(
                            h_flex()
                              .gap(4)
                              .items_center()
                              .child(
                                div()
                                  .w(6)
                                  .h(6)
                                  .rounded_full()
                                  .flex_none()
                                  .bg(
                                    liveThread!.settled || liveThread!.snoozed
                                      ? c.dim
                                      : liveThread!.urgent
                                        ? c.blocked
                                        : liveThread!.status === "working"
                                          ? c.working
                                          : c.done
                                  )
                              )
                              .when(Boolean(wtStatusLabel), (e2) =>
                                e2.child(div().text_size(UI.fsMeta).text_color(c.muted).child(wtStatusLabel!))
                              )
                          )
                        )
                        .when(Boolean(wt.detached), (el) =>
                          el.child(zedPill(c, { label: t("projectHome.linkedWtBadge"), tone: "neutral", size: "xs" }))
                        )
                    ),
                });
              })
            ),
        ]),
    });
  }

  renderThreadsPopover(
    proj: UnifiedProject,
    buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>,
    wEff = 900,
    hEff = 700
  ): Element {
    const c = C();
    const filtered = this.filteredThreadRows(proj, buckets);
    const groups = this.groupThreadRows(filtered);
    const popW = Math.min(436, Math.max(320, wEff - 40));
    const scrollMaxH = Math.min(460, Math.max(180, hEff - (buckets.hasMultiHostThreads ? 170 : 135)));

    let flatIdx = 0;
    let childIdx = 0;
    let estH = 8;
    const scrollMap: number[] = [];
    const scrollChildren: Element[] = [];

    if (filtered.length === 0) {
      this._popScrollIndexMap = [];
      scrollChildren.push(
        div().px(14).py(18).text_size(UI.fsSub).text_color(c.muted).child(t("projectHome.emptyThreadsForHost"))
      );
    } else {
      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const g = groups[gIdx];
        if (gIdx > 0) {
          scrollChildren.push(div().w_full().mt(4).border_t(1).border_color(c.borderSubtle));
          childIdx++;
          estH += 5;
        }
        const dotColor = g.dotColorKey === "blocked" ? c.blocked : g.dotColorKey === "working" ? c.working : null;
        scrollChildren.push(
          h_flex()
            .w_full()
            .px(12)
            .pt(gIdx === 0 ? 8 : 10)
            .pb(4)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .when(Boolean(dotColor), (el) => el.child(div().w(6).h(6).rounded_full().flex_none().bg(dotColor!)))
                .child(div().text_size(UI.fsMeta).font_semibold().text_color(c.muted).child(g.label))
            )
            .child(div().text_size(UI.fsMeta).text_color(c.dim).child(`${g.rows.length}`))
        );
        childIdx++;
        estH += gIdx === 0 ? 26 : 28;

        for (const row of g.rows) {
          const rowIdx = flatIdx++;
          scrollMap[rowIdx] = childIdx++;
          const def = AGENT_DEFS[row.agent]
            ? agentMeta(row.agent, c)
            : {
                id: row.agent,
                name: t("newThread.shell"),
                icon: I("terminal"),
                tint: true,
                color: c.muted,
              };
          const rowBinding = proj.bindings.find((b) => b.bindingKey === row.bindingKey) || null;
          const rowHostLabel = rowBinding
            ? formatBindingLabel(rowBinding, proj.bindings)
            : formatHostLabel(row.machine);
          const kbdHi = this.popover === "threads" && this.popIdx === rowIdx;
          const isDormant = row.settled || row.snoozed;
          const isUntitledRegular = row.isUntitled && !row.promotedBranchTitle;
          const subText = row.promotedBranchTitle ? row.untitledSubLabel : row.branch;
          const hasSubLine = Boolean(subText || buckets.hasMultiHostThreads);
          const tip = subText ? `${row.title} — ${subText}` : row.title;
          estH += hasSubLine ? 54 : 34;

          scrollChildren.push(
            zedRailRow(c, {
              id: `ph-th-${row.tabId}`,
              railW: 3,
              railColor: kbdHi ? c.selRail : "#00000000",
              bg: kbdHi ? c.hover : "#00000000",
              hoverBg: c.hover,
              px: 12,
              py: hasSubLine ? 8 : 7,
              gap: 0,
              tooltip: tip,
              onHover: (hov, c2) => {
                if (hov && this.popIdx !== rowIdx) {
                  this.popIdx = rowIdx;
                  c2.notify();
                } else if (!hov && this.popIdx === rowIdx) {
                  this.popIdx = -1;
                  c2.notify();
                }
              },
              onClick: (_e, c2) => {
                this.popover = null;
                this.popIdx = -1;
                selectThread(row.tabId);
                c2.notify();
              },
              child: h_flex()
                .w_full()
                .min_w(0)
                .gap(9)
                .when(hasSubLine, (el) => el.items_start())
                .when(!hasSubLine, (el) => el.items_center())
                .child(
                  h_flex()
                    .w(18)
                    .h(18)
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .when(hasSubLine, (el) => el.mt(1))
                    .when(isDormant, (el) => el.opacity(0.65))
                    .child(renderAgentIcon(def, 15, { c }))
                )
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(3)
                    .child(
                      h_flex()
                        .w_full()
                        .min_w(0)
                        .items_center()
                        .justify_between()
                        .gap(8)
                        .child(
                          flexTruncateText(row.title, {
                            size: UI.fsControl,
                            weight: isDormant ? "normal" : "medium",
                            color: isDormant || isUntitledRegular ? c.muted : c.fg,
                            fontFamily: row.promotedBranchTitle ? hostCodeFont().family : null,
                          })
                        )
                        .child(
                          h_flex()
                            .flex_none()
                            .items_center()
                            .gap(6)
                            .when(!isDormant && row.urgent && row.attentionReason, (el) =>
                              el.child(
                                zedPill(c, {
                                  label: row.attentionReason!,
                                  tone: row.attentionTone,
                                  size: "xs",
                                  maxW: 124,
                                })
                              )
                            )
                            .when(!isDormant && !row.urgent && row.status === "working", (el) =>
                              el.child(svg(I("spinner")).w(11).h(11).flex_none().text_color(c.working).spin(900))
                            )
                            .when(row.snoozed, (el) =>
                              el.child(svg(I("alarm-clock")).w(11).h(11).flex_none().text_color(c.dim))
                            )
                            .when(!row.snoozed && row.settled, (el) =>
                              el.child(svg(I("circle-check")).w(11).h(11).flex_none().text_color(c.dim))
                            )
                            .when(Boolean(row.updatedAt), (el) =>
                              el.child(
                                div().text_size(UI.fsMeta).text_color(c.dim).child(formatRelativeAge(row.updatedAt))
                              )
                            )
                        )
                    )
                    .when(hasSubLine, (el) =>
                      el.child(
                        h_flex()
                          .w_full()
                          .min_w(0)
                          .items_center()
                          .gap(6)
                          .when(Boolean(subText), (e2) =>
                            e2
                              .when(!row.promotedBranchTitle && Boolean(row.branch), (e3) =>
                                e3.child(svg(I("git-branch")).w(11).h(11).flex_none().text_color(c.dim))
                              )
                              .child(
                                flexTruncateText(subText!, {
                                  size: UI.fsMeta,
                                  color: c.dim,
                                  fontFamily: row.promotedBranchTitle ? null : hostCodeFont().family,
                                })
                              )
                          )
                          .when(buckets.hasMultiHostThreads, (e2) =>
                            e2.child(
                              zedPill(c, {
                                label: rowHostLabel,
                                tone: "neutral",
                                surface: "raised",
                                size: "xs",
                                maxW: 132,
                              })
                            )
                          )
                      )
                    )
                ),
            })
          );
        }
      }
      this._popScrollIndexMap = scrollMap;
    }

    return zedFloatCard(c, {
      id: "ph-pop-threads",
      width: popW,
      radius: 0,
      bg: c.popover,
      elevation: "popup",
      stopProp: true,
      child: v_flex()
        .w_full()
        .pb(4)
        .children([
          h_flex()
            .flex_none()
            .w_full()
            .h(32)
            .px(12)
            .bg(c.chrome)
            .border_b(1)
            .border_color(c.floatEdge)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(
                  div().text_size(UI.fsMeta).font_semibold().text_color(c.muted).child(t("projectHome.grpThreads"))
                )
                .child(zedPill(c, { label: `${filtered.length}`, tone: "neutral", surface: "raised", size: "xs" }))
            )
            .child(div().text_size(UI.fsMeta).text_color(c.dim).child("↑↓ · ↵")),
          ...(buckets.hasMultiHostThreads
            ? [
                h_flex()
                  .flex_none()
                  .px(10)
                  .py(5)
                  .gap(4)
                  .bg(c.chrome)
                  .border_b(1)
                  .border_color(c.floatEdge)
                  .items_center()
                  .flex_wrap()
                  .children([
                    zedInteractive(
                      h_flex()
                        .h(24)
                        .px(8)
                        .items_center()
                        .bg(this.threadHostFilter === "all" ? c.selected : "#00000000")
                        .when(this.threadHostFilter === "all", (el) => el.border_b(2).border_color(c.accent))
                        .hover((sh) => {
                          if (this.threadHostFilter !== "all") sh.bg(c.hover);
                        })
                        .child(
                          div()
                            .text_size(UI.fsMeta)
                            .when(this.threadHostFilter === "all", (el) => el.font_medium())
                            .text_color(this.threadHostFilter === "all" ? c.fg : c.muted)
                            .child(t("projectHome.allHosts"))
                        ),
                      {
                        id: "ph-th-filter-all",
                        role: "button",
                        label: t("projectHome.allHosts"),
                        selected: this.threadHostFilter === "all",
                        onClick: (_e, c2) => {
                          this.threadHostFilter = "all";
                          this.popIdx = -1;
                          this.popScroll?.scroll_to_item?.(0);
                          this.handle?.focus?.();
                          c2?.notify?.();
                        },
                      }
                    ),
                    ...proj.bindings.map((bd) => {
                      const on = this.threadHostFilter === bd.bindingKey;
                      const lbl = formatBindingLabel(bd, proj.bindings);
                      return zedInteractive(
                        h_flex()
                          .h(24)
                          .px(8)
                          .items_center()
                          .bg(on ? c.selected : "#00000000")
                          .when(on, (el) => el.border_b(2).border_color(c.accent))
                          .hover((sh) => {
                            if (!on) sh.bg(c.hover);
                          })
                          .child(
                            div()
                              .text_size(UI.fsMeta)
                              .when(on, (el) => el.font_medium())
                              .text_color(on ? c.fg : c.muted)
                              .child(lbl)
                          ),
                        {
                          id: `ph-th-filter-${bd.bindingKey}`,
                          role: "button",
                          label: lbl,
                          selected: on,
                          onClick: (_e, c2) => {
                            this.threadHostFilter = bd.bindingKey;
                            this.popIdx = -1;
                            this.popScroll?.scroll_to_item?.(0);
                            this.handle?.focus?.();
                            c2?.notify?.();
                          },
                        }
                      );
                    }),
                  ]),
              ]
            : []),
          zedScrollRegion(
            v_flex()
              .w_full()
              .when(estH > scrollMaxH, (el) => el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar())
              .children(scrollChildren),
            "ph-pop-threads-scroll",
            this.popScroll,
            { qaId: "ph-pop-scroll", trackScroll: true }
          ),
        ]),
    });
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const showFavicons = getSettings().showRepoFavicons !== false;
      const { proj, binding } = this.resolveContext();

      if (!proj || !binding) {
        setQaScopeMeta(this._scope, { visible: false });
        return v_flex().size_full().bg(c.canvas).track_focus(this.handle);
      }
      setQaScopeMeta(this._scope, { visible: true, busy: Boolean(this._submitting || this._fetching) });

      const bindingTrack = `${proj.projectId}::${binding.bindingKey}`;
      const stateTrack = `${bindingTrack}::${binding.online ? 1 : 0}`;
      if (this._lastKey !== stateTrack) {
        const switchedBinding = this._lastBindingTrack !== bindingTrack;
        this._lastKey = stateTrack;
        this._lastBindingTrack = bindingTrack;
        if (switchedBinding) {
          this.popover = null;
          this.popIdx = -1;
          this.showMoreAgents = false;
          this.agentsProbed = false;
          this.threadHostFilter = "all";
          this._fetchError = null;
          this._launchError = null;
        }
        this.ensureBranchesLoaded(binding, cx);
        this.ensureAgentsLoaded(binding, cx);
      }

      const health = getMachineHealth(binding.machine);
      const isOnline = Boolean(binding.online && health.online);
      const effIsGit = this.effectiveIsGit(binding);
      const isMultiMachine = proj.bindings.length > 1;
      const isSingleRemote = !isMultiMachine && Boolean(binding.machine);
      const mode = effIsGit ? getRememberedWorktreeMode(binding.machine, binding.folder) : "local";
      const isWt = Boolean(effIsGit && mode === "worktree");
      const branchInputState = this.matchInputBranchState(binding, isWt);
      const { existingWt, existingLocalRef, existingRemoteRef, matchedRemoteName } = branchInputState;
      const resolvedBase =
        !this.resolvedBaseValue(binding) && existingRemoteRef && matchedRemoteName
          ? matchedRemoteName
          : this.resolvedBase(binding);
      const agentBuckets = this.getAgentBuckets(binding);
      const installedMatch = agentBuckets.installed.find((e) => e.id === this.agent) || null;
      const curAgent =
        this.agent === "shell"
          ? agentBuckets.shellDef
          : installedMatch ||
            (this.agentsProbed || agentBuckets.entries.length > 0
              ? agentBuckets.pinned[0] || agentBuckets.installed[0] || agentBuckets.shellDef
              : AGENT_DEFS[this.agent] || agentBuckets.shellDef);
      const activeInput = isWt ? this.branchInput : this.titleInput;
      const hasTyped = Boolean(activeInput.value().trim());
      const onlineFallback = proj.bindings.find((bd) => bd.online) || null;
      const buckets = this.projectThreadBuckets(proj);
      const cachedInfo = this.branchCache[binding.bindingKey];
      const worktreeList = cachedInfo?.worktrees || [];
      const wEff = this._viewW > 0 ? this._viewW : Number(shared("keep.hdrW")) || 900;
      const hEff = this._viewH > 0 ? this._viewH : 700;
      const narrowHome = wEff < 700;
      // The launcher lives beside the sidebar, so size it from its own pane.
      const stackLaunch = wEff < 520;
      const flipHeroPopUp = hEff < 440;
      const baseSelectable = effIsGit && isWt && !existingWt && !existingLocalRef;
      const machinePopOpen = isMultiMachine && this.popover === "machine";
      const agentPopOpen = isOnline && this.popover === "agent";
      const basePopOpen = isOnline && baseSelectable && this.popover === "base";
      const wtPopOpen = effIsGit && worktreeList.length > 0 && this.popover === "worktrees";
      const thPopOpen = buckets.all.length > 0 && this.popover === "threads";

      const slotBaseEl = (): Element => {
        if (!effIsGit) {
          return h_flex()
            .flex_1()
            .h(36)
            .px(10)
            .gap(7)
            .items_center()
            .bg(c.chrome)
            .child(svg(I("folder")).w(13).h(13).flex_none().text_color(c.dim))
            .child(
              flexTruncateText(t("projectHome.localFolder"), { size: UI.fsControl, color: isOnline ? c.muted : c.dim })
            );
        }
        if (!isWt) {
          return h_flex()
            .flex_1()
            .h(36)
            .px(10)
            .gap(7)
            .items_center()
            .bg(c.chrome)
            .child(svg(I("git-branch")).w(13).h(13).flex_none().text_color(c.dim))
            .child(
              flexTruncateText(binding.currentBranch || cachedInfo?.current || "HEAD", {
                size: UI.fsControl,
                color: isOnline ? c.muted : c.dim,
                fontFamily: hostCodeFont().family,
              })
            )
            .when(binding.dirty, (el) =>
              el.child(
                div().id("ph-dirty-dot").w(6).h(6).rounded_full().bg(c.blocked).tooltip(t("projectHome.dirtyFiles"))
              )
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
                { size: UI.fsControl, color: isOnline ? c.muted : c.dim }
              )
            );
        }
        const baseOpen = basePopOpen;
        const baseTrigger = zedInteractive(
          h_flex()
            .size_full()
            .px(10)
            .gap(7)
            .items_center()
            .justify_between()
            .bg(!isOnline ? c.chrome : baseOpen ? c.selected : c.raised)
            .when(baseOpen && !flipHeroPopUp, (el) => el.border_b(2).border_color(c.focusBorder))
            .when(baseOpen && flipHeroPopUp, (el) => el.border_t(2).border_color(c.focusBorder))
            .when(isOnline, (el) =>
              el.hover((sh) => {
                if (!baseOpen) sh.bg(c.hover);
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
                    size: UI.fsControl,
                    weight: "medium",
                    color: isOnline ? c.fg : c.dim,
                    fontFamily: hostCodeFont().family,
                  })
                )
            )
            .child(
              svg(I(baseOpen !== flipHeroPopUp ? "chevron-up" : "chevron-down"))
                .w(11)
                .h(11)
                .flex_none()
                .text_color(baseOpen ? c.fg : c.dim)
            ),
          {
            id: "ph-trigger-base",
            role: "button",
            label: resolvedBase,
            enabled: isOnline,
            cursorPointer: isOnline,
            onClick: (_e, c2) => this.togglePopover("base", c2),
          }
        );
        return Popup.new("ph-pop-wrap-base", baseTrigger)
          .flex_1()
          .min_w(0)
          .h(36)
          .anchor(flipHeroPopUp ? (narrowHome ? "bottom_right" : "bottom_left") : narrowHome ? "top_right" : "top_left")
          .when(basePopOpen, (p) =>
            p.content(
              this.wrapPopoverContent(
                "base",
                flipHeroPopUp,
                this.renderBasePopover(binding, resolvedBase, wEff, hEff, flipHeroPopUp)
              )
            )
          );
      };

      const offlineNoticeText = !isOnline
        ? health.state === "needs_login"
          ? t("projectHome.needsLoginNotice", { host: this.machineLabel(binding.machine, proj.bindings) })
          : health.state === "not_installed"
            ? t("projectHome.notInstalledNotice", { host: this.machineLabel(binding.machine, proj.bindings) })
            : health.state === "mismatch"
              ? t("projectHome.mismatchNotice", { host: this.machineLabel(binding.machine, proj.bindings) })
              : t("projectHome.offlineMachineNotice", { host: this.machineLabel(binding.machine, proj.bindings) })
        : null;

      const feedbackSlot = (): Element | null => {
        if (!isOnline && offlineNoticeText) {
          const useSwitchCta = Boolean(
            onlineFallback &&
              health.state !== "needs_login" &&
              health.state !== "not_installed" &&
              health.state !== "mismatch"
          );
          return h_flex()
            .id("ph-feedback-offline")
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
                .child(flexTruncateText(offlineNoticeText, { size: UI.fsSub, color: c.blocked }))
            )
            .child(
              zedBtn(c, {
                id: useSwitchCta ? "ph-offline-switch" : "ph-offline-machines",
                label: useSwitchCta
                  ? t("projectHome.switchToHost", { host: formatBindingLabel(onlineFallback!, proj.bindings) })
                  : t("projectHome.openMachines"),
                variant: "ghost",
                size: "xs",
                onClick: (_e, c2) => {
                  if (useSwitchCta && onlineFallback) {
                    setUi({ projectHomeBindingKey: onlineFallback.bindingKey });
                    if (proj.bindings.length > 1) {
                      setRememberedProjectMachine(proj.projectId, onlineFallback.bindingKey);
                    }
                    this.ensureBranchesLoaded(onlineFallback, c2);
                    c2.notify();
                  } else {
                    openSettingsDialog({ tab: "machines" });
                  }
                },
              })
            );
        }
        if (this._fetching) {
          return h_flex()
            .id("ph-feedback-fetching")
            .w_full()
            .h(32)
            .px(10)
            .gap(7)
            .items_center()
            .bg(c.chrome)
            .child(svg(I("refresh-cw")).w(12).h(12).flex_none().text_color(c.muted).spin(900))
            .child(flexTruncateText(t("projectHome.fetchingBranches"), { size: UI.fsSub, color: c.muted }));
        }
        if (this._fetchError || this._launchError) {
          const msg = this._launchError || t("projectHome.fetchFailed", { err: this._fetchError! });
          return h_flex()
            .id("ph-feedback-error")
            .w_full()
            .h(32)
            .px(10)
            .gap(8)
            .items_center()
            .justify_between()
            .bg(c.errorSurface)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(6)
                .items_center()
                .child(svg(I("alert-circle")).w(13).h(13).flex_none().text_color(c.error))
                .child(flexTruncateText(msg, { size: UI.fsSub, color: c.error }))
            )
            .child(
              zedIconBtn(c, {
                id: "ph-feedback-dismiss",
                icon: "x",
                tip: t("common.dismiss"),
                size: 22,
                iconSize: 12,
                onClick: (_e, c2) => {
                  this._fetchError = null;
                  this._launchError = null;
                  c2.notify();
                },
              })
            );
        }
        return null;
      };

      const canEscapeClose = Boolean(
        getState().ui.projectHomePrevTabId || spaces().some((sp) => Array.isArray(sp?.tabs) && sp.tabs.length > 0)
      );

      return zedInteractive(
        v_flex()
          .size_full()
          .bg(c.canvas)
          .relative()
          .on_size_change((sz, c2) => {
            const zoom = hostZoom();
            const w = Math.round((Number(sz?.width) || 0) / zoom);
            const h = Math.round((Number(sz?.height) || 0) / zoom);
            if (w > 0 && h > 0 && (w !== this._viewW || h !== this._viewH)) {
              this._viewW = w;
              this._viewH = h;
              c2?.notify?.();
            }
          }),
        {
          id: "keep-project-home-root",
          role: "region",
          label: proj.name,
          focusHandle: this.handle,
          cx,
          cursorPointer: false,
          onMouseDownOut: (ev) =>
            keepKeyboardAfterPress(
              this._scope,
              this.handle,
              ev,
              () => Boolean(this.resolveContext().binding) && !anyInputFocused([this.branchInput, this.titleInput])
            ),
          onKeyDown: (e, c2) => {
            const nk = normalizeKey(e);
            const typing = anyInputFocused([this.branchInput, this.titleInput], c2);

            if (nk.alt && !typing && nk.key === "w" && effIsGit && isOnline) {
              c2?.stop_propagation?.();
              const nextMode = mode === "worktree" ? "local" : "worktree";
              setRememberedWorktreeMode(binding.machine, binding.folder, nextMode);
              this.popover = null;
              this.popIdx = -1;
              c2?.notify?.();
              return;
            }
            if (nk.key === "escape") {
              c2?.stop_propagation?.();
              if (this.popover) {
                this.popover = null;
                this.popIdx = -1;
                this.showMoreAgents = false;
                c2?.notify?.();
                return;
              }
              if (activeInput.value()) {
                activeInput.set_value("");
                c2?.notify?.();
                return;
              }
              if (canEscapeClose) {
                closeProjectHome();
                c2?.notify?.();
              }
              return;
            }
            if (this.popover) {
              const actions = this.getPopoverActions(proj, binding, buckets, resolvedBase);
              if (nk.key === "down" || nk.key === "arrowdown") {
                c2?.stop_propagation?.();
                if (actions.length > 0) {
                  this.popIdx = this.popIdx < 0 ? 0 : (this.popIdx + 1) % actions.length;
                  const scrollIdx = this._popScrollIndexMap[this.popIdx] ?? this.popIdx;
                  this.popScroll?.scroll_to_item?.(scrollIdx);
                  c2?.notify?.();
                }
                return;
              }
              if (nk.key === "up" || nk.key === "arrowup") {
                c2?.stop_propagation?.();
                if (actions.length > 0) {
                  this.popIdx = this.popIdx <= 0 ? actions.length - 1 : (this.popIdx - 1) % actions.length;
                  const scrollIdx = this._popScrollIndexMap[this.popIdx] ?? this.popIdx;
                  this.popScroll?.scroll_to_item?.(scrollIdx);
                  c2?.notify?.();
                }
                return;
              }
              if (nk.key === "enter" && !typing) {
                c2?.stop_propagation?.();
                const act = (this.popIdx >= 0 ? actions[this.popIdx] : actions[0]) || actions[0];
                if (act) act(c2);
                return;
              }
            }
            if (!typing && nk.unmodified && (!this.popover || this.popover === "agent")) {
              if (!this.popover && nk.key === "enter") {
                c2?.stop_propagation?.();
                this.launch(c2);
                return;
              }
              if (nk.key >= "1" && nk.key <= String(MAX_PINNED_AGENTS) && isOnline) {
                const nextAg = agentBuckets.pinned[Number(nk.key) - 1]?.id;
                if (nextAg) {
                  c2?.stop_propagation?.();
                  this.agent = nextAg;
                  if (this.popover === "agent") {
                    this.popover = null;
                    this.popIdx = -1;
                    this.showMoreAgents = false;
                  }
                  c2?.notify?.();
                }
              }
            }
          },
        }
      ).child(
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
                              showFavicons,
                              color: (proj.color as Color | null) || null,
                              faviconPath: proj.faviconPath,
                              faviconMachine: proj.faviconMachine ?? null,
                              icon: proj.icon || null,
                              seed: proj.repoIdentity || proj.projectId || proj.name,
                              isScratch: false,
                            })
                          )
                          .child(
                            flexTruncateText(proj.name, {
                              size: UI.fsDisplay,
                              weight: "semibold",
                              color: c.fg,
                            })
                          )
                          .when(isSingleRemote, (el) =>
                            el.child(
                              renderHostPill(c, {
                                id: "ph-single-host-pill",
                                machine: binding.machine,
                                online: isOnline,
                                size: "sm",
                              })
                            )
                          )
                      )
                      .when(!isMultiMachine, (el) =>
                        el.child(
                          zedIconBtn(c, {
                            id: "ph-link-machine",
                            icon: "plus",
                            tip: t("projectHome.addAnotherMachine"),
                            quiet: true,
                            size: 26,
                            iconSize: 13,
                            onClick: () => openNewProjectDialog({ linkProjectKey: proj.projectId }),
                          })
                        )
                      )
                      .when(isMultiMachine, (el) => {
                        const mOpen = machinePopOpen;
                        const machineLabel = formatBindingLabel(binding, proj.bindings);
                        const machineTrigger = zedInteractive(
                          h_flex()
                            .size_full()
                            .px(9)
                            .gap(6)
                            .items_center()
                            .justify_between()
                            .bg(mOpen ? c.selected : c.chrome)
                            .when(mOpen, (e2) => e2.border_b(2).border_color(c.focusBorder))
                            .hover((sh) => {
                              if (!mOpen) sh.bg(c.hover);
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
                                  flexTruncateText(machineLabel, {
                                    size: UI.fsControl,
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
                                .text_color(mOpen ? c.fg : c.dim)
                            ),
                          {
                            id: "ph-trigger-machine",
                            role: "button",
                            label: machineLabel,
                            onClick: (_e, c2) => this.togglePopover("machine", c2),
                          }
                        );
                        return el.child(
                          Popup.new("ph-pop-wrap-machine", machineTrigger)
                            .w(narrowHome ? 156 : 212)
                            .h(30)
                            .anchor("top_right")
                            .when(machinePopOpen, (p) =>
                              p.content(
                                this.wrapPopoverContent(
                                  "machine",
                                  false,
                                  this.renderMachinePopover(proj, binding, wEff, hEff)
                                )
                              )
                            )
                        );
                      })
                  )
                  .child(
                    (stackLaunch ? v_flex() : h_flex())
                      .id("ph-launch")
                      .w_full()
                      .gap(6)
                      .items_stretch()
                      .child(
                        h_flex()
                          .h(36)
                          .gap(6)
                          .when(stackLaunch, (row) => row.w_full())
                          .when(!stackLaunch, (row) => row.flex_none())
                          // Slot 1: Agent Trigger
                          .child(
                            (() => {
                              const agOpen = agentPopOpen;
                              const agentTrigger = zedInteractive(
                                h_flex()
                                  .size_full()
                                  .px(10)
                                  .gap(7)
                                  .items_center()
                                  .justify_between()
                                  .bg(!isOnline ? c.chrome : agOpen ? c.selected : c.raised)
                                  .when(agOpen && !flipHeroPopUp, (el) => el.border_b(2).border_color(c.focusBorder))
                                  .when(agOpen && flipHeroPopUp, (el) => el.border_t(2).border_color(c.focusBorder))
                                  .when(isOnline, (el) =>
                                    el.hover((sh) => {
                                      if (!agOpen) sh.bg(c.hover);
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
                                          size: UI.fsControl,
                                          weight: "medium",
                                          color: isOnline ? c.fg : c.dim,
                                        })
                                      )
                                  )
                                  .child(
                                    svg(I(agOpen !== flipHeroPopUp ? "chevron-up" : "chevron-down"))
                                      .w(11)
                                      .h(11)
                                      .flex_none()
                                      .text_color(agOpen ? c.fg : c.dim)
                                  ),
                                {
                                  id: "ph-trigger-agent",
                                  role: "button",
                                  label: curAgent.name,
                                  enabled: isOnline,
                                  cursorPointer: isOnline,
                                  onClick: (_e, c2) => this.togglePopover("agent", c2),
                                }
                              );
                              return Popup.new("ph-pop-wrap-agent", agentTrigger)
                                .when(stackLaunch, (el) => el.flex_1().min_w(0))
                                .when(!stackLaunch, (el) => el.w(narrowHome ? 124 : 148))
                                .h(36)
                                .anchor(flipHeroPopUp ? "bottom_left" : "top_left")
                                .when(agentPopOpen, (p) =>
                                  p.content(
                                    this.wrapPopoverContent(
                                      "agent",
                                      flipHeroPopUp,
                                      this.renderAgentPopover(binding, hEff, flipHeroPopUp)
                                    )
                                  )
                                );
                            })()
                          )
                          // Slot 2: Local | Worktree Segment
                          .when(effIsGit, (el) =>
                            el.child(
                              h_flex()
                                .id("ph-slot-mode")
                                .w(narrowHome ? 128 : 156)
                                .h(36)
                                .bg(isOnline ? c.raised : c.chrome)
                                .children(
                                  [
                                    { val: "local" as const, label: t("newThread.modeLocalShort") },
                                    { val: "worktree" as const, label: t("newThread.modeWorktreeShort") },
                                  ].map((opt) => {
                                    const on = mode === opt.val;
                                    return zedTab(
                                      h_flex()
                                        .w(narrowHome ? 64 : 78)
                                        .h_full()
                                        .items_center()
                                        .justify_center()
                                        .bg(isOnline && on ? c.selected : "#00000000")
                                        .when(isOnline && on, (e2) => e2.border_b(2).border_color(c.accent))
                                        .when(isOnline, (e2) =>
                                          e2.hover((sh) => {
                                            if (!on) sh.bg(c.hover);
                                          })
                                        )
                                        .child(
                                          div()
                                            .text_size(UI.fsControl)
                                            .font_medium()
                                            .text_color(!isOnline ? c.dim : on ? c.fg : c.muted)
                                            .child(opt.label)
                                        ),
                                      {
                                        id: `ph-mode-${opt.val}`,
                                        label: opt.label,
                                        selected: on,
                                        enabled: isOnline,
                                        cursorPointer: isOnline,
                                        onClick: (_e, c2) => {
                                          setRememberedWorktreeMode(binding.machine, binding.folder, opt.val);
                                          this.popover = null;
                                          this.popIdx = -1;
                                          c2?.notify?.();
                                        },
                                      }
                                    );
                                  })
                                )
                            )
                          )
                      )
                      .child(
                        h_flex()
                          .id("ph-launch-target")
                          .h(36)
                          .gap(6)
                          .min_w(0)
                          .when(stackLaunch, (row) => row.w_full())
                          .when(!stackLaunch, (row) => row.flex_1())
                          .child(slotBaseEl())
                          // Slot 4: Start CTA
                          .child(
                            zedBtn(c, {
                              id: "ph-cta-start",
                              label: t("newThread.start"),
                              icon: "play",
                              kbd: "↵",
                              variant: "primary",
                              flush: true,
                              minW: narrowHome ? 88 : 104,
                              disabled: !isOnline || this._submitting,
                              onClick: (_e, c2) => this.launch(c2),
                            })
                          )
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
                      .when(isInputFocused(activeInput, cx) && isOnline, (el) =>
                        el.border_b(2).border_color(c.focusBorder)
                      )
                      .child(
                        div()
                          .w(68)
                          .pl(10)
                          .flex_none()
                          .text_size(UI.fsSub)
                          .font_medium()
                          .text_color(isOnline ? c.muted : c.dim)
                          .child(t(isWt ? "projectHome.inputBranchLabel" : "projectHome.inputNameLabel"))
                      )
                      .child(
                        zedInputField(c, activeInput, cx, {
                          id: "ph-active-input",
                          quiet: true,
                          noFocusBorder: true,
                          enabled: isOnline,
                          flex: true,
                          hFull: true,
                          textSize: UI.fsControl,
                          textColor: isOnline ? c.fg : c.dim,
                          fontFamily: isWt && hasTyped ? hostCodeFont().family : null,
                        })
                      )
                      .child(
                        h_flex()
                          .id("ph-input-clear")
                          .w(30)
                          .h_full()
                          .flex_none()
                          .items_center()
                          .justify_center()
                          .when(hasTyped && isOnline, () =>
                            zedInteractive(
                              h_flex()
                                .size_full()
                                .items_center()
                                .justify_center()
                                .tooltip(t("projectHome.clearInput"))
                                .hover((sh) => sh.bg(c.hover))
                                .child(svg(I("x")).w(12).h(12).text_color(c.dim)),
                              {
                                id: "ph-input-clear",
                                role: "button",
                                label: t("projectHome.clearInput"),
                                onClick: (_e, c2) => {
                                  activeInput.set_value("");
                                  activeInput.focus();
                                  c2?.notify?.();
                                },
                              }
                            )
                          )
                      )
                  )
                  // Permanently reserved 32px feedback slot (0.0px shift)
                  .child(
                    (() => {
                      const slotEl = feedbackSlot();
                      return h_flex()
                        .w_full()
                        .h(32)
                        .items_center()
                        .when(Boolean(slotEl), (el) => el.child(slotEl!));
                    })()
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
                    zedInteractive(
                      h_flex()
                        .h(26)
                        .px(6)
                        .max_w(240)
                        .items_center()
                        .hover((sh) => sh.bg(c.hover))
                        .tooltip(binding.folder)
                        .child(
                          flexTruncateText(
                            binding.machine
                              ? `${binding.machine}:${this.shortFolder(binding.folder)}`
                              : this.shortFolder(binding.folder),
                            { size: UI.fsMeta, color: c.dim, fontFamily: hostCodeFont().family }
                          )
                        ),
                      {
                        id: "ph-copy-path",
                        role: "button",
                        label: binding.folder,
                        onClick: (_e, c2) => {
                          copyToClipboard(binding.folder, c2);
                          showToast(t("projectHome.pathCopied"));
                        },
                      }
                    )
                  )
                  .when(effIsGit, (el) =>
                    el.child(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·")).child(
                      h_flex()
                        .h(26)
                        .px(4)
                        .gap(5)
                        .items_center()
                        .child(svg(I("git-branch")).w(11).h(11).flex_none().text_color(c.dim))
                        .child(
                          flexTruncateText(binding.currentBranch || cachedInfo?.current || "HEAD", {
                            size: UI.fsMeta,
                            color: c.dim,
                            fontFamily: hostCodeFont().family,
                          })
                        )
                        .when(binding.dirty, (e2) =>
                          e2.child(
                            div()
                              .id("ph-footer-dirty-dot")
                              .w(6)
                              .h(6)
                              .rounded_full()
                              .bg(c.blocked)
                              .tooltip(t("projectHome.dirtyFiles"))
                          )
                        )
                        .when(Number(binding.aheadCount) > 0, (e2) =>
                          e2.child(
                            zedPill(c, {
                              id: "ph-footer-ahead",
                              label: t("projectHome.aheadCount", { n: binding.aheadCount }),
                              tone: "done",
                              size: "xs",
                            })
                          )
                        )
                    )
                  )
                  .when(effIsGit && worktreeList.length > 0, (el) => {
                    const wtLabel = t("projectHome.worktreesCount", { n: worktreeList.length });
                    const wtTrigger = zedInteractive(
                      h_flex()
                        .h(26)
                        .px(6)
                        .gap(4)
                        .items_center()
                        .bg(wtPopOpen ? c.selected : "#00000000")
                        .when(wtPopOpen, (e2) => e2.border_t(2).border_color(c.focusBorder))
                        .hover((sh) => {
                          if (!wtPopOpen) sh.bg(c.hover);
                        })
                        .child(
                          div()
                            .text_size(UI.fsMeta)
                            .when(wtPopOpen, (e2) => e2.font_medium())
                            .text_color(wtPopOpen ? c.fg : c.dim)
                            .child(wtLabel)
                        )
                        .child(
                          svg(I(wtPopOpen ? "chevron-down" : "chevron-up"))
                            .w(10)
                            .h(10)
                            .flex_none()
                            .text_color(wtPopOpen ? c.fg : c.dim)
                        ),
                      {
                        id: "ph-trigger-worktrees",
                        role: "button",
                        label: wtLabel,
                        onClick: (_e, c2) => this.togglePopover("worktrees", c2),
                      }
                    );
                    return el.child(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·")).child(
                      Popup.new("ph-pop-wrap-worktrees", wtTrigger)
                        .flex_none()
                        .anchor("bottom_left")
                        .when(wtPopOpen, (p) =>
                          p.content(
                            this.wrapPopoverContent(
                              "worktrees",
                              true,
                              this.renderWorktreesPopover(proj, binding, buckets, wEff, hEff)
                            )
                          )
                        )
                    );
                  })
              )
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .when(buckets.all.length > 0, (el) => {
                    const tokens: Element[] = [];
                    if (narrowHome) {
                      tokens.push(
                        div()
                          .text_size(UI.fsMeta)
                          .text_color(thPopOpen || buckets.attn > 0 ? c.fg : c.dim)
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
                                .text_size(UI.fsMeta)
                                .font_medium()
                                .text_color(c.fg)
                                .child(`${t("projectHome.threadsAttn")} ${buckets.attn}`)
                            )
                        );
                      }
                      if (buckets.working > 0) {
                        if (tokens.length > 0) {
                          tokens.push(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·"));
                        }
                        tokens.push(
                          h_flex()
                            .gap(5)
                            .items_center()
                            .child(div().w(6).h(6).rounded_full().bg(c.working))
                            .child(
                              div()
                                .text_size(UI.fsMeta)
                                .text_color(thPopOpen ? c.fg : c.muted)
                                .child(`${t("badge.working")} ${buckets.working}`)
                            )
                        );
                      }
                      if (buckets.active > 0) {
                        if (tokens.length > 0) {
                          tokens.push(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·"));
                        }
                        tokens.push(
                          div()
                            .text_size(UI.fsMeta)
                            .text_color(thPopOpen ? c.fg : c.muted)
                            .child(`${t("projectHome.threadsActive")} ${buckets.active}`)
                        );
                      }
                      if (buckets.dormant > 0) {
                        if (tokens.length > 0) {
                          tokens.push(div().text_size(UI.fsMeta).text_color(c.borderStrong).child("·"));
                        }
                        tokens.push(
                          div()
                            .text_size(UI.fsMeta)
                            .text_color(thPopOpen ? c.fg : c.dim)
                            .child(`${t("projectHome.threadsDormant")} ${buckets.dormant}`)
                        );
                      }
                    }
                    const thTrigger = zedInteractive(
                      h_flex()
                        .h(26)
                        .px(6)
                        .gap(5)
                        .items_center()
                        .bg(thPopOpen ? c.selected : "#00000000")
                        .when(thPopOpen, (e2) => e2.border_t(2).border_color(c.focusBorder))
                        .hover((sh) => {
                          if (!thPopOpen) sh.bg(c.hover);
                        })
                        .children(tokens)
                        .child(
                          svg(I(thPopOpen ? "chevron-down" : "chevron-up"))
                            .w(10)
                            .h(10)
                            .flex_none()
                            .text_color(thPopOpen ? c.fg : c.dim)
                        ),
                      {
                        id: "ph-trigger-threads",
                        role: "button",
                        label: t("projectHome.threadsTotal", { n: buckets.all.length }),
                        onClick: (_e, c2) => this.togglePopover("threads", c2),
                      }
                    );
                    return el.child(
                      Popup.new("ph-pop-wrap-threads", thTrigger)
                        .flex_none()
                        .anchor("bottom_right")
                        .when(thPopOpen, (p) =>
                          p.content(
                            this.wrapPopoverContent(
                              "threads",
                              true,
                              this.renderThreadsPopover(proj, buckets, wEff, hEff)
                            )
                          )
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
    }, this._scope);
  }
}
