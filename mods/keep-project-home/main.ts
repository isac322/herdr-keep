import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle, Popup } from "gpui-base";
import { agents, checking, knownAgents, nextCommand, panes, settings as hostSettings, spaces, terminals } from "herdr";
import type { AgentDef, Color, KeepCx, KeepUiState, ResolvedMachineAgent, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  ACTION_ICON,
  t,
  withFrameSnapshot,
  frameShared as shared,
  AGENT_DEFS,
  MAX_PINNED_AGENTS,
  agentMeta,
  shellAgentDef,
  agentMenuKeys,
  renderAgentMenu,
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
  createPlaceholderSync,
  keepKeyboardAfterPress,
  isInputFocused,
  anyInputFocused,
  flexTruncateText,
  zedInteractive,
  zedTab,
  zedSeg,
  zedMenuRow,
  zedMenuList,
  zedMenuSep,
  zedSectionHead,
  zedEmpty,
  machineTone,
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

/** Widest the launch panel gets. */
const PANEL_W = 640;
/** Last row of a picker with its separator and padding, below the scrolling rows. */
const POP_FOOT_H = UI.listRowH + 2 * UI.menuPadY + 5;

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
  private _syncPlaceholders!: () => void;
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

    this.branchInput = this.makeInput("projectHome.branchPlaceholder");
    this.titleInput = this.makeInput("projectHome.localNamePlaceholder");
    this._syncPlaceholders = createPlaceholderSync(this._scope, [
      {
        get: () => this.branchInput,
        set: (next) => {
          this.branchInput = next;
        },
        make: (value, focused) => this.makeInput("projectHome.branchPlaceholder", value, focused),
      },
      {
        get: () => this.titleInput,
        set: (next) => {
          this.titleInput = next;
        },
        make: (value, focused) => this.makeInput("projectHome.localNamePlaceholder", value, focused),
      },
    ]);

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

  private makeInput(placeholderKey: string, value = "", focused = false): InputState {
    const input = trackInputFocus(InputState.new({ placeholder: t(placeholderKey), value }), {
      initialFocused: focused,
    });
    onInputChange(input, (_e, c2) => c2.notify());
    input.on("submit", (_e, c2) => this.launch(c2));
    return input;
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
    shellDef: AgentDef;
  } {
    const c = C();
    const entries = this.getAgentEntries(binding);
    const { pinned, more, installed } = partitionMachineLauncherAgents(entries);
    return { entries, pinned, more, installed, shellDef: shellAgentDef(c) };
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
      { id: "attn" as const, label: t("projectHome.threadsAttn"), rows: attn },
      { id: "working" as const, label: t("badge.working"), rows: working },
      { id: "active" as const, label: t("projectHome.threadsActive"), rows: active },
      { id: "dormant" as const, label: t("projectHome.threadsDormant"), rows: dormant },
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
      return agentMenuKeys(this.getAgentBuckets(binding), this.showMoreAgents).map((key) => (c2: KeepCx) => {
        if (key === "more") this.showMoreAgents = !this.showMoreAgents;
        else this.pickAgent(key);
        c2.notify();
      });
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

  private pickAgent(id: string): void {
    this.agent = id;
    this.popover = null;
    this.popIdx = -1;
    this.showMoreAgents = false;
  }

  /** The pointer moves the same cursor as the arrow keys. */
  private hoverRow(idx: number, hovered: boolean, cx: Context): void {
    if (hovered === (this.popIdx === idx)) return;
    this.popIdx = hovered ? idx : -1;
    cx.notify();
  }

  renderMachinePopover(proj: UnifiedProject, activeBinding: UnifiedBinding, wEff: number, maxH: number): Element {
    const c = C();
    const scrollMaxH = Math.min(260, Math.max(96, maxH - UI.sectionHeadH - POP_FOOT_H));
    const addIdx = proj.bindings.length;
    this._popScrollIndexMap = proj.bindings.map((_, idx) => idx);
    const rows = proj.bindings.map((bd, idx) =>
      zedMenuRow(c, {
        id: `ph-m-${bd.bindingKey}`,
        label: formatBindingLabel(bd, proj.bindings),
        icon: bd.machine ? "server" : "monitor",
        tooltip: bd.folder,
        trailing: h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .child(
            flexTruncateText(this.shortFolder(bd.folder), { size: UI.fsMeta, color: c.dim, flex: false, maxW: 120 })
          )
          .when(!bd.online, (el) =>
            el.child(div().text_size(UI.fsMeta).text_color(c.blocked).child(t("projectHome.offline")))
          )
          .child(
            div()
              .size(6)
              .flex_none()
              .rounded_full()
              .bg(bd.online ? c.done : c.blocked)
          ),
        cursor: this.popIdx === idx,
        current: bd.bindingKey === activeBinding.bindingKey,
        onHover: (hov, c2) => this.hoverRow(idx, hov, c2),
        onClick: (_e, c2) => {
          setUi({ projectHomeBindingKey: bd.bindingKey });
          if (bd.online) setRememberedProjectMachine(proj.projectId, bd.bindingKey);
          this.popover = null;
          this.popIdx = -1;
          this.ensureBranchesLoaded(bd, c2);
          c2.notify();
        },
      })
    );

    return zedFloatCard(c, {
      id: "ph-pop-machine",
      width: Math.min(344, Math.max(248, wEff - 40)),
      elevation: "popup",
      child: v_flex()
        .w_full()
        .child(zedSectionHead(c, { label: t("projectHome.grpMachines"), count: proj.bindings.length }))
        .child(
          zedScrollRegion(
            zedMenuList(rows).when(rows.length * UI.listRowH + 2 * UI.menuPadY > scrollMaxH, (el) =>
              el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar()
            ),
            "ph-pop-machine-scroll",
            this.popScroll,
            { trackScroll: true }
          )
        )
        .child(zedMenuSep(c))
        .child(
          zedMenuList([
            zedMenuRow(c, {
              id: "ph-m-add-host",
              label: t("projectHome.addMachine"),
              icon: "plus",
              tooltip: t("projectHome.addAnotherMachine"),
              cursor: this.popIdx === addIdx,
              onHover: (hov, c2) => this.hoverRow(addIdx, hov, c2),
              onClick: (_e, c2) => {
                this.popover = null;
                this.popIdx = -1;
                openNewProjectDialog({ linkProjectKey: proj.projectId });
                c2.notify();
              },
            }),
          ])
        ),
    });
  }

  renderAgentPopover(binding: UnifiedBinding, maxH: number): Element {
    const c = C();
    const { pinned, more } = this.getAgentBuckets(binding);
    const keys = agentMenuKeys({ pinned, more }, this.showMoreAgents);
    // Shell is below the scrolling rows, so its slot scrolls to the last of them.
    this._popScrollIndexMap = keys.map((_, idx) => Math.max(0, Math.min(idx, keys.length - 2)));
    return zedFloatCard(c, {
      id: "ph-pop-agent",
      width: 212,
      elevation: "popup",
      child: renderAgentMenu(c, {
        idPrefix: "ph-ag",
        pinned,
        more,
        showMore: this.showMoreAgents,
        current: this.agent,
        cursor: keys[this.popIdx] ?? null,
        shortcut: (id) => {
          const slot = pinned.findIndex((a) => a.id === id);
          return slot >= 0 ? String(slot + 1) : null;
        },
        scrollId: "ph-pop-agent-scroll",
        scroll: this.popScroll,
        maxH: Math.min(300, maxH),
        onPick: (id, c2) => {
          this.pickAgent(id);
          c2.notify();
        },
        onToggleMore: (c2) => {
          this.showMoreAgents = !this.showMoreAgents;
          c2.notify();
        },
        onHover: (key, hov, c2) => this.hoverRow(keys.indexOf(key), hov, c2),
      }),
    });
  }

  renderBasePopover(binding: UnifiedBinding, currentBaseDisplay: string, wEff: number, maxH: number): Element {
    const c = C();
    const cached = this.branchCache[binding.bindingKey];
    const { groups, flatRows, moreOtherCount, activeVal } = this.buildBaseGroups(binding, currentBaseDisplay);
    const scrollMaxH = Math.min(300, Math.max(96, maxH - POP_FOOT_H));
    const fetchIdx = flatRows.length;
    const scrollMap: number[] = [];
    const items: Element[] = [];
    for (const g of groups) {
      items.push(zedSectionHead(c, { label: g.label, bg: null }));
      for (const row of g.rows) {
        const rowIdx = scrollMap.length;
        scrollMap.push(items.length);
        items.push(
          zedMenuRow(c, {
            id: `ph-base-${row.id}`,
            label: row.label,
            icon: "git-branch",
            tooltip: row.label,
            trailing: row.age,
            cursor: this.popIdx === rowIdx,
            current: activeVal === row.value || activeVal === row.label,
            onHover: (hov, c2) => this.hoverRow(rowIdx, hov, c2),
            onClick: (_e, c2) => {
              this.baseByBinding[binding.bindingKey] = row.value;
              this.popover = null;
              this.popIdx = -1;
              c2.notify();
            },
          })
        );
      }
    }
    if (moreOtherCount > 0) {
      items.push(
        h_flex()
          .flex_none()
          .h(UI.listRowH)
          .px(UI.inset)
          .items_center()
          .text_size(UI.fsSub)
          .text_color(c.muted)
          .child(t("projectHome.moreBranches", { n: moreOtherCount }))
      );
    }
    this._popScrollIndexMap = scrollMap;

    return zedFloatCard(c, {
      id: "ph-pop-base",
      width: Math.min(344, Math.max(248, wEff - 40)),
      elevation: "popup",
      child: v_flex()
        .w_full()
        .child(
          zedScrollRegion(
            zedMenuList(items).when(items.length * UI.listRowH + 2 * UI.menuPadY > scrollMaxH, (el) =>
              el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar()
            ),
            "ph-pop-base-scroll",
            this.popScroll,
            { trackScroll: true }
          )
        )
        .child(zedMenuSep(c))
        .child(
          zedMenuList([
            zedMenuRow(c, {
              id: "ph-base-fetch",
              label: t(this._fetching ? "projectHome.fetchingBranches" : "projectHome.fetchRemoteBranches"),
              icon: this._fetching
                ? svg(I("refresh-cw")).size(UI.icon).flex_none().text_color(c.muted).spin(900)
                : "refresh-cw",
              trailing: cached?.lastFetchedAt && !this._fetching ? formatRelativeAge(cached.lastFetchedAt) : null,
              cursor: this.popIdx === fetchIdx,
              onHover: (hov, c2) => this.hoverRow(fetchIdx, hov, c2),
              onClick: (_e, c2) => this.triggerFetch(binding, c2),
            }),
          ])
        ),
    });
  }

  renderWorktreesPopover(
    proj: UnifiedProject,
    binding: UnifiedBinding,
    buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>,
    wEff: number,
    hEff: number
  ): Element {
    const c = C();
    const wts = this.branchCache[binding.bindingKey]?.worktrees || [];
    const scrollMaxH = Math.min(280, Math.max(160, hEff - 130));
    this._popScrollIndexMap = wts.map((_, idx) => idx);
    const rows = wts.map((wt, idx) => {
      const wtCanon = canonicalComparePath(wt.path, binding.machine);
      const live = buckets.all.find((r) => r.folder && canonicalComparePath(r.folder, r.machine) === wtCanon);
      const label = wt.branch || wt.path.split("/").filter(Boolean).pop() || "(detached)";
      let status: { text: string; color: Color } | null = null;
      if (live?.snoozed) status = { text: t("details.snoozed"), color: c.dim };
      else if (live?.settled) status = { text: t("details.settled"), color: c.dim };
      else if (live?.urgent) {
        status = { text: live.attentionReason || t("projectHome.threadsAttn"), color: c[live.attentionTone] };
      } else if (live?.status === "working") status = { text: t("badge.working"), color: c.working };
      else if (live) status = { text: t("projectHome.threadsActive"), color: c.muted };

      return zedMenuRow(c, {
        id: `ph-wt-${wt.branch || idx}`,
        label,
        icon: wt.detached ? "folder-git" : "git-branch",
        tooltip: `${label} - ${this.shortFolder(wt.path)}`,
        trailing: h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .when(Boolean(status), (el) =>
            el
              .child(div().size(6).flex_none().rounded_full().bg(status!.color))
              .child(div().text_size(UI.fsMeta).text_color(c.muted).child(status!.text))
          )
          .when(Boolean(wt.detached), (el) =>
            el.child(zedPill(c, { label: t("projectHome.linkedWtBadge"), tone: "neutral", size: "xs" }))
          ),
        cursor: this.popIdx === idx,
        onHover: (hov, c2) => this.hoverRow(idx, hov, c2),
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
      });
    });

    return zedFloatCard(c, {
      id: "ph-pop-worktrees",
      width: Math.min(340, Math.max(252, wEff - 40)),
      elevation: "popup",
      child: v_flex()
        .w_full()
        .child(
          zedSectionHead(c, {
            label: `${t("projectHome.worktreesCount", { n: wts.length })} · ${formatBindingLabel(binding, proj.bindings)}`,
            trailing: zedKbd(c, "↑↓ · ↵"),
          })
        )
        .child(
          zedScrollRegion(
            zedMenuList(rows).when(rows.length * UI.listRowH + 2 * UI.menuPadY > scrollMaxH, (el) =>
              el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar()
            ),
            "ph-pop-wt-scroll",
            this.popScroll,
            { trackScroll: true }
          )
        ),
    });
  }

  renderThreadsPopover(
    proj: UnifiedProject,
    buckets: ReturnType<KeepProjectHome["projectThreadBuckets"]>,
    wEff: number,
    hEff: number
  ): Element {
    const c = C();
    const filtered = this.filteredThreadRows(proj, buckets);
    const scrollMaxH = Math.min(460, Math.max(180, hEff - (buckets.hasMultiHostThreads ? 170 : 135)));
    let estH = 2 * UI.menuPadY;
    const scrollMap: number[] = [];
    const items: Element[] = [];
    for (const g of this.groupThreadRows(filtered)) {
      items.push(zedSectionHead(c, { label: g.label, count: g.rows.length, bg: null }));
      estH += UI.sectionHeadH;
      for (const row of g.rows) {
        const rowIdx = scrollMap.length;
        scrollMap.push(items.length);
        const def = AGENT_DEFS[row.agent] ? agentMeta(row.agent, c) : shellAgentDef(c);
        const rowBinding = proj.bindings.find((b) => b.bindingKey === row.bindingKey) || null;
        const rowHostLabel = rowBinding ? formatBindingLabel(rowBinding, proj.bindings) : formatHostLabel(row.machine);
        const isDormant = row.settled || row.snoozed;
        const isUntitledRegular = row.isUntitled && !row.promotedBranchTitle;
        const subText = row.promotedBranchTitle ? row.untitledSubLabel : row.branch;
        const hasSubLine = Boolean(subText || buckets.hasMultiHostThreads);
        estH += hasSubLine ? 54 : 34;

        items.push(
          zedRailRow(c, {
            id: `ph-th-${row.tabId}`,
            bg: this.popIdx === rowIdx ? c.hover : "#00000000",
            hoverBg: c.hover,
            px: UI.inset,
            py: hasSubLine ? 8 : 7,
            tooltip: subText ? `${row.title} - ${subText}` : row.title,
            onHover: (hov, c2) => this.hoverRow(rowIdx, hov, c2),
            onClick: (_e, c2) => {
              this.popover = null;
              this.popIdx = -1;
              selectThread(row.tabId);
              c2.notify();
            },
            child: h_flex()
              .w_full()
              .min_w(0)
              .gap(8)
              .when(hasSubLine, (el) => el.items_start())
              .when(!hasSubLine, (el) => el.items_center())
              .child(
                h_flex()
                  .size(18)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .when(isDormant, (el) => el.opacity(0.65))
                  .child(renderAgentIcon(def, UI.icon, { c }))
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
                        })
                      )
                      .child(
                        h_flex()
                          .flex_none()
                          .items_center()
                          .gap(6)
                          .when(!isDormant && row.urgent && Boolean(row.attentionReason), (el) =>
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
                            el.child(svg(I("spinner")).size(UI.iconSm).flex_none().text_color(c.working).spin(900))
                          )
                          .when(isDormant, (el) =>
                            el.child(
                              svg(I(row.snoozed ? ACTION_ICON.snooze : ACTION_ICON.settle))
                                .size(UI.iconSm)
                                .flex_none()
                                .text_color(c.dim)
                            )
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
                              e3.child(svg(I("git-branch")).size(11).flex_none().text_color(c.dim))
                            )
                            .child(flexTruncateText(subText!, { size: UI.fsMeta, color: c.dim }))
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
    if (items.length === 0) items.push(zedEmpty(c, { title: t("projectHome.emptyThreadsForHost") }));

    const hostFilters = buckets.hasMultiHostThreads
      ? [
          { key: "all", label: t("projectHome.allHosts") },
          ...proj.bindings.map((bd) => ({ key: bd.bindingKey, label: formatBindingLabel(bd, proj.bindings) })),
        ]
      : [];

    return zedFloatCard(c, {
      id: "ph-pop-threads",
      width: Math.min(436, Math.max(272, wEff - 24)),
      elevation: "popup",
      child: v_flex()
        .w_full()
        .child(
          zedSectionHead(c, {
            label: t("projectHome.grpThreads"),
            count: filtered.length,
            trailing: zedKbd(c, "↑↓ · ↵"),
          })
        )
        .when(hostFilters.length > 0, (el) =>
          el.child(
            h_flex()
              .flex_none()
              .w_full()
              .px(4)
              .flex_wrap()
              .border_b(1)
              .border_color(c.border)
              .children(
                hostFilters.map((f) =>
                  zedTab(h_flex().relative().h(UI.ctlH).px(8).items_center().text_size(UI.fsSub).child(f.label), {
                    variant: "section",
                    id: `ph-th-filter-${f.key}`,
                    label: f.label,
                    selected: this.threadHostFilter === f.key,
                    onClick: (_e, c2) => {
                      this.threadHostFilter = f.key;
                      this.popIdx = -1;
                      this.popScroll?.scroll_to_item?.(0);
                      this.handle?.focus?.();
                      c2?.notify?.();
                    },
                  })
                )
              )
          )
        )
        .child(
          zedScrollRegion(
            zedMenuList(items).when(estH > scrollMaxH, (el) =>
              el.h(scrollMaxH).overflow_hidden().overflow_y_scrollbar()
            ),
            "ph-pop-threads-scroll",
            this.popScroll,
            { qaId: "ph-pop-scroll", trackScroll: true }
          )
        ),
    });
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      this._syncPlaceholders();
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
      // Space under the launch row's triggers: the panel is centered above the 32px foot, and a
      // stacked launch row puts the base trigger 21px lower. 16 leaves the popup's gap and a margin.
      const popMaxH = Math.floor(hEff / 2) + (stackLaunch ? -10 : 11) - 16;
      const baseSelectable = effIsGit && isWt && !existingWt && !existingLocalRef;
      const machinePopOpen = isMultiMachine && this.popover === "machine";
      const agentPopOpen = isOnline && this.popover === "agent";
      const basePopOpen = isOnline && baseSelectable && this.popover === "base";
      const wtPopOpen = effIsGit && worktreeList.length > 0 && this.popover === "worktrees";
      const thPopOpen = buckets.all.length > 0 && this.popover === "threads";

      const currentBranch = binding.currentBranch || cachedInfo?.current || "HEAD";
      const dirtyDot = (id: string): Element =>
        div().id(id).size(6).flex_none().rounded_full().bg(c.muted).tooltip(t("projectHome.dirtyFiles"));

      const slotBaseEl = (): Element => {
        if (!baseSelectable) {
          const [icon, text] = !effIsGit
            ? ["folder", t("projectHome.localFolder")]
            : !isWt
              ? ["git-branch", currentBranch]
              : existingWt
                ? ["folder-git", t("projectHome.existingWorktreeReadout")]
                : ["git-branch", t("projectHome.existingBranchReadout")];
          return h_flex()
            .id("ph-slot-branch")
            .flex_1()
            .min_w(0)
            .overflow_hidden()
            .h_full()
            .px(10)
            .gap(8)
            .items_center()
            .tooltip(text)
            .child(svg(I(icon)).size(UI.icon).flex_none().text_color(c.dim))
            .child(flexTruncateText(text, { size: UI.fsControl, color: isOnline ? c.muted : c.dim, flex: false }))
            .when(effIsGit && !isWt && binding.dirty, (el) => el.child(dirtyDot("ph-dirty-dot")));
        }

        const baseTrigger = zedInteractive(
          h_flex()
            .size_full()
            .min_w(0)
            .px(10)
            .gap(8)
            .items_center()
            .bg(!isOnline ? "#00000000" : basePopOpen ? c.selected : c.raised)
            .when(isOnline, (el) =>
              el.hover((sh) => {
                if (!basePopOpen) sh.bg(c.hover);
              })
            )
            .tooltip(resolvedBase)
            .child(svg(I("git-branch")).size(UI.icon).flex_none().text_color(c.dim))
            .child(
              flexTruncateText(resolvedBase, {
                size: UI.fsControl,
                weight: "medium",
                color: isOnline ? c.fg : c.dim,
              })
            )
            .child(
              svg(I(basePopOpen ? "chevron-up" : "chevron-down"))
                .size(UI.iconSm)
                .flex_none()
                .text_color(c.dim)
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
          .h_full()
          .anchor(narrowHome ? "top_right" : "top_left")
          .when(basePopOpen, (p) =>
            p.content(
              this.wrapPopoverContent("base", false, this.renderBasePopover(binding, resolvedBase, wEff, popMaxH))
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
            .px(UI.inset)
            .gap(8)
            .items_center()
            .justify_between()
            .bg(c.blockedSurface)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(8)
                .items_center()
                .child(svg(I("alert-circle")).size(UI.icon).flex_none().text_color(c.blocked))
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
            .px(UI.inset)
            .gap(8)
            .items_center()
            .child(svg(I("refresh-cw")).size(UI.icon).flex_none().text_color(c.muted).spin(900))
            .child(flexTruncateText(t("projectHome.fetchingBranches"), { size: UI.fsSub, color: c.muted }));
        }
        if (this._fetchError || this._launchError) {
          const msg = this._launchError || t("projectHome.fetchFailed", { err: this._fetchError! });
          return h_flex()
            .id("ph-feedback-error")
            .w_full()
            .h(32)
            .px(UI.inset)
            .gap(8)
            .items_center()
            .justify_between()
            .bg(c.errorSurface)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(8)
                .items_center()
                .child(svg(I("alert-circle")).size(UI.icon).flex_none().text_color(c.error))
                .child(flexTruncateText(msg, { size: UI.fsSub, color: c.error }))
            )
            .child(
              zedIconBtn(c, {
                id: "ph-feedback-dismiss",
                icon: "x",
                tip: t("common.dismiss"),
                size: "sm",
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

      const notice = feedbackSlot();

      const masthead = (): Element => {
        const machineLabel = formatBindingLabel(binding, proj.bindings);
        return h_flex()
          .w_full()
          .min_w(0)
          .h(48)
          .gap(12)
          .items_center()
          .child(
            renderProjectIcon(proj.name, {
              size: 32,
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
            v_flex()
              .flex_1()
              .min_w(0)
              .child(
                h_flex()
                  .w_full()
                  .min_w(0)
                  .gap(8)
                  .items_center()
                  .child(
                    flexTruncateText(proj.name, {
                      size: UI.fsDisplay,
                      weight: "semibold",
                      color: c.fg,
                      flex: false,
                    })
                  )
                  .when(isSingleRemote, (el) =>
                    el.child(
                      renderHostPill(c, {
                        id: "ph-single-host-pill",
                        machine: binding.machine,
                        online: isOnline,
                        health: isOnline ? null : health,
                        size: "sm",
                      }).flex_none()
                    )
                  )
                  .when(!isMultiMachine, (el) =>
                    el.child(
                      zedBtn(c, {
                        id: "ph-link-machine",
                        icon: "server",
                        label: t("projectHome.addMachine"),
                        tooltip: t("projectHome.addAnotherMachine"),
                        variant: "ghost",
                        size: "xs",
                        onClick: () => openNewProjectDialog({ linkProjectKey: proj.projectId }),
                      })
                    )
                  )
              )
              .child(
                h_flex()
                  .w_full()
                  .min_w(0)
                  .child(
                    zedInteractive(
                      div()
                        .min_w(0)
                        .overflow_hidden()
                        .hover((sh) => sh.text_color(c.fg))
                        .text_size(UI.fsSub)
                        .text_color(c.muted)
                        .tooltip(binding.folder)
                        .child(div().truncate().child(this.shortFolder(binding.folder))),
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
              )
          )
          .when(isMultiMachine, (el) => {
            const machineTrigger = zedInteractive(
              h_flex()
                .size_full()
                .px(10)
                .gap(8)
                .items_center()
                .bg(machinePopOpen ? c.selected : c.raised)
                .hover((sh) => {
                  if (!machinePopOpen) sh.bg(c.hover);
                })
                .child(
                  svg(I(binding.machine ? "server" : "monitor"))
                    .size(UI.icon)
                    .flex_none()
                    .text_color(c.muted)
                )
                .child(flexTruncateText(machineLabel, { size: UI.fsControl, weight: "medium", color: c.fg }))
                .child(
                  div()
                    .size(6)
                    .flex_none()
                    .rounded_full()
                    .bg(isOnline ? c.done : c[machineTone(health)])
                )
                .child(
                  svg(I(machinePopOpen ? "chevron-up" : "chevron-down"))
                    .size(UI.iconSm)
                    .flex_none()
                    .text_color(c.dim)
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
                .flex_none()
                .w(stackLaunch ? 120 : narrowHome ? 156 : 212)
                .h(UI.ctlH)
                .anchor("top_right")
                .when(machinePopOpen, (p) =>
                  p.content(
                    this.wrapPopoverContent("machine", false, this.renderMachinePopover(proj, binding, wEff, popMaxH))
                  )
                )
            );
          });
      };

      const agentSlot = (): Element => {
        const agentTrigger = zedInteractive(
          h_flex()
            .size_full()
            .px(10)
            .gap(8)
            .items_center()
            .bg(!isOnline ? "#00000000" : agentPopOpen ? c.selected : c.raised)
            .when(isOnline, (el) =>
              el.hover((sh) => {
                if (!agentPopOpen) sh.bg(c.hover);
              })
            )
            .child(renderAgentIcon(curAgent, UI.icon, { c }))
            .child(
              flexTruncateText(curAgent.name, {
                size: UI.fsControl,
                weight: "medium",
                color: isOnline ? c.fg : c.dim,
              })
            )
            .child(
              svg(I(agentPopOpen ? "chevron-up" : "chevron-down"))
                .size(UI.iconSm)
                .flex_none()
                .text_color(c.dim)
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
          .when(!stackLaunch, (el) => el.flex_none().w(narrowHome ? 124 : 148))
          .h_full()
          .anchor("top_left")
          .when(agentPopOpen, (p) =>
            p.content(this.wrapPopoverContent("agent", false, this.renderAgentPopover(binding, popMaxH)))
          );
      };

      const inputRow = (): Element =>
        h_flex()
          .id("ph-input-row")
          .relative()
          .w_full()
          .h(34)
          .items_center()
          .bg(isOnline ? c.inputBg : "#00000000")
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
            })
          )
          .child(
            // Always reserved, so typing never changes the field's width.
            h_flex()
              .w(30)
              .h_full()
              .flex_none()
              .items_center()
              .justify_center()
              .when(hasTyped && isOnline, (el) =>
                el.child(
                  zedIconBtn(c, {
                    id: "ph-input-clear",
                    icon: "x",
                    tip: t("projectHome.clearInput"),
                    size: "xs",
                    onClick: (_e, c2) => {
                      activeInput.set_value("");
                      activeInput.focus();
                      c2.notify();
                    },
                  })
                )
              )
          )
          .when(isOnline && isInputFocused(activeInput, cx), (el) =>
            el.child(div().absolute().left(0).right(0).bottom(0).border_b(2).border_color(c.focusBorder))
          );

      const launchPanel = (): Element =>
        v_flex()
          .id("ph-hero-box")
          .flex_none()
          .w_full()
          .min_w(0)
          .max_w(PANEL_W)
          .p(stackLaunch ? 12 : 20)
          .gap(12)
          .bg(c.chrome)
          .child(masthead())
          .child(
            (stackLaunch ? v_flex() : h_flex())
              .id("ph-launch")
              .w_full()
              .min_w(0)
              .gap(6)
              .items_stretch()
              .child(
                h_flex()
                  .h(36)
                  .gap(6)
                  .items_stretch()
                  .when(stackLaunch, (row) => row.w_full())
                  .when(!stackLaunch, (row) => row.flex_none())
                  .child(agentSlot())
                  .when(effIsGit, (el) =>
                    el.child(
                      zedSeg(
                        c,
                        "ph-mode",
                        [
                          { value: "local", label: t("newThread.modeLocalShort") },
                          { value: "worktree", label: t("newThread.modeWorktreeShort") },
                        ],
                        mode,
                        (next, c2) => {
                          setRememberedWorktreeMode(binding.machine, binding.folder, next);
                          this.popover = null;
                          this.popIdx = -1;
                          c2.notify();
                        },
                        { flush: true, enabled: isOnline }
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
                  .items_stretch()
                  .when(stackLaunch, (row) => row.w_full())
                  .when(!stackLaunch, (row) => row.flex_1())
                  .child(slotBaseEl())
                  .child(
                    zedBtn(c, {
                      id: "ph-cta-start",
                      label: !this._submitting
                        ? t("newThread.start")
                        : t(isWt && !existingWt ? "newThread.creatingWorktree" : "newThread.starting"),
                      icon: "play",
                      kbd: "↵",
                      variant: "primary",
                      flush: true,
                      minW: narrowHome ? 88 : 104,
                      busy: this._submitting,
                      disabled: !isOnline,
                      onClick: (_e, c2) => this.launch(c2),
                    })
                  )
              )
          )
          .child(inputRow());

      const footTrigger = (kind: "worktrees" | "threads", label: string, open: boolean, content: Element[]): Element =>
        zedInteractive(
          h_flex()
            .h(UI.btnSmH)
            .px(6)
            .gap(12)
            .items_center()
            .bg(open ? c.selected : "#00000000")
            .hover((sh) => {
              if (!open) sh.bg(c.hover);
            })
            .children(content)
            .child(
              svg(I(open ? "chevron-down" : "chevron-up"))
                .size(UI.iconSm)
                .flex_none()
                .text_color(c.dim)
            ),
          {
            id: `ph-trigger-${kind}`,
            role: "button",
            label,
            onClick: (_e, c2) => this.togglePopover(kind, c2),
          }
        );

      const footText = (text: string, dot: Color | null = null): Element =>
        h_flex()
          .flex_none()
          .gap(5)
          .items_center()
          .when(Boolean(dot), (el) => el.child(div().size(6).flex_none().rounded_full().bg(dot!)))
          .child(div().text_size(UI.fsSub).text_color(c.muted).child(text));

      const foot = (): Element => {
        const threadsTotal = t("projectHome.threadsTotal", { n: buckets.all.length });
        const threadTexts: Element[] = [];
        if (narrowHome) {
          threadTexts.push(footText(threadsTotal, buckets.attn > 0 ? c.blocked : null));
        } else {
          if (buckets.attn > 0)
            threadTexts.push(footText(`${t("projectHome.threadsAttn")} ${buckets.attn}`, c.blocked));
          if (buckets.working > 0) threadTexts.push(footText(`${t("badge.working")} ${buckets.working}`, c.working));
          if (buckets.active > 0) threadTexts.push(footText(`${t("projectHome.threadsActive")} ${buckets.active}`));
          if (buckets.dormant > 0) threadTexts.push(footText(`${t("projectHome.threadsDormant")} ${buckets.dormant}`));
        }
        const wtLabel = t("projectHome.worktreesCount", { n: worktreeList.length });

        return h_flex()
          .flex_none()
          .w_full()
          .min_w(0)
          .h(UI.statusH)
          .px(UI.inset)
          .gap(12)
          .items_center()
          .justify_between()
          .bg(c.chrome)
          .border_t(1)
          .border_color(c.border)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(8)
              .items_center()
              .when(effIsGit, (el) =>
                el.child(
                  h_flex()
                    .id("ph-foot-branch")
                    .flex_initial()
                    .min_w(0)
                    .overflow_hidden()
                    .gap(6)
                    .items_center()
                    .tooltip(currentBranch)
                    .child(svg(I("git-branch")).size(UI.iconSm).flex_none().text_color(c.dim))
                    .child(flexTruncateText(currentBranch, { size: UI.fsSub, color: c.muted, flex: false }))
                    .when(binding.dirty, (e2) => e2.child(dirtyDot("ph-foot-dirty-dot")))
                    .when(Number(binding.aheadCount) > 0, (e2) =>
                      e2.child(
                        zedPill(c, {
                          id: "ph-foot-ahead",
                          label: t("projectHome.aheadCount", { n: binding.aheadCount }),
                          tone: "neutral",
                          size: "xs",
                        }).flex_none()
                      )
                    )
                )
              )
              .when(effIsGit && worktreeList.length > 0, (el) =>
                el.child(
                  Popup.new("ph-pop-wrap-worktrees", footTrigger("worktrees", wtLabel, wtPopOpen, [footText(wtLabel)]))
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
                )
              )
          )
          .child(
            buckets.all.length > 0
              ? Popup.new("ph-pop-wrap-threads", footTrigger("threads", threadsTotal, thPopOpen, threadTexts))
                  .flex_none()
                  .anchor("bottom_right")
                  .when(thPopOpen, (p) =>
                    p.content(
                      this.wrapPopoverContent("threads", true, this.renderThreadsPopover(proj, buckets, wEff, hEff))
                    )
                  )
              : zedKbd(c, effIsGit ? "Enter · Alt+W" : "Enter")
          );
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
                  this.pickAgent(nextAg);
                  c2?.notify?.();
                }
              }
            }
          },
        }
      ).child(
        v_flex()
          .size_full()
          .child(
            v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .px(stackLaunch ? 12 : 20)
              .items_center()
              .justify_center()
              .gap(8)
              .child(launchPanel())
              // Always reserved, so a notice never moves the panel.
              .child(
                h_flex()
                  .w_full()
                  .max_w(PANEL_W)
                  .h(32)
                  .flex_none()
                  .when(Boolean(notice), (el) => el.child(notice!))
              )
          )
          .child(foot())
      );
    }, this._scope);
  }
}
