import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle, Popup } from "gpui-base";
import { agents, checking, knownAgents, nextCommand, panes, spaces, terminals } from "herdr";
import type {
  AgentDef,
  AttentionKind,
  Color,
  KeepCx,
  KeepUiState,
  ResolvedMachineAgent,
  ResolvedSession,
  ThemePalette,
  ViewScope,
} from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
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
  formatStatusAge,
  copyToClipboard,
  showToast,
  getState,
  setUi,
  formatStroke,
  shortFolder,
  modifiedPill,
  renderThreadStatus,
  workingLabel,
  formatTimeLeft,
  isWindowVisible,
  ACTION_ICON,
  activeUrgency,
  attentionPill,
  machineIcon,
  zedNotice,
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

type PopoverKind = "machine" | "agent" | "base" | "worktrees" | null;

type ThreadBuckets = { all: ThreadRow[]; hasMultiHostThreads: boolean };

type ThreadRow = {
  tabId: string;
  view: ResolvedSession;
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
  /** Order inside its group, highest first. */
  sortAt: number;
  urgency: number;
  attentionKind: AttentionKind | null;
  attentionReason: string | null;
  attentionTone: "blocked" | "indigo" | "error" | "violet";
  status: string;
};

/** Widest the page column gets: the launcher and the threads below it. */
const PAGE_W = 720;
const MASTHEAD_H = 48;
/** Rows a group shows, and how many each "Show more" adds: an old project can hold hundreds. */
const GROUP_ROWS = 8;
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
  pageScroll!: ScrollHandle;
  /** Thread under the arrow keys; null while the keyboard is on the launcher. */
  threadCursor!: string | null;
  private _groupLimits!: Record<string, number>;
  private _tickPending = false;
  private _revealPopCursor = false;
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
    this.pageScroll = ScrollHandle.new();
    this.threadCursor = null;
    this._groupLimits = {};
    this.baseByBinding = {};
    this.branchCache = {};

    this.agent = getRememberedLastAgent() || "claude";

    this.branchInput = this.makeInput("newThread.branchPlaceholder");
    this.titleInput = this.makeInput("projectHome.localNamePlaceholder");
    this._syncPlaceholders = createPlaceholderSync(this._scope, [
      {
        get: () => this.branchInput,
        set: (next) => {
          this.branchInput = next;
        },
        make: (value, focused) => this.makeInput("newThread.branchPlaceholder", value, focused),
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
    this.pageScroll?.release();
  }

  private makeInput(placeholderKey: string, value = "", focused = false): InputState {
    const input = trackInputFocus(InputState.new({ placeholder: t(placeholderKey), value }), {
      initialFocused: focused,
    });
    onInputChange(input, (_e, c2) => {
      this.threadCursor = null;
      c2.notify();
    });
    input.on("submit", (_e, c2) => this.commit(c2));
    return input;
  }

  /** Enter opens the thread the arrow keys picked, otherwise it starts a new one. */
  private commit(cx: KeepCx): void {
    if (this.threadCursor) this.openThread(this.threadCursor, cx);
    else this.launch(cx);
  }

  private openThread(tabId: string, cx: KeepCx): void {
    this.threadCursor = null;
    selectThread(tabId);
    cx.notify();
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

  projectThreadBuckets(proj: UnifiedProject): ThreadBuckets {
    const st = getState();
    const s = getSettings();
    const grouping = s.sidebarProjectGroupingMode || "repository";
    const sortBy = s.sidebarThreadSortOrder === "created_at" ? "createdAt" : "lastActivityAt";
    const rows: ThreadRow[] = [];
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
        const urgency = activeUrgency(cls);
        const attentionTone = resolveSessionAttentionTone(cls, { includeUnread: false }) || "blocked";
        rows.push({
          tabId: tab.id,
          view: cls,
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
          // The sidebar's shelves: the last settled first, the next to wake first.
          sortAt: Number(
            cls.settled ? cls.settledAt || 0 : cls.snoozedActive ? -(cls.snoozedUntil || 0) : cls[sortBy] || 0
          ),
          urgency,
          attentionKind: urgency > 0 ? cls.primaryAttention!.kind : null,
          attentionReason: cls.badge?.label || cls.statusMsg || (cls.isWokeAttention ? t("badge.shortWoke") : null),
          attentionTone,
          status: cls.isWorkingNow ? "working" : cls.effectiveActivity || "idle",
        });
      }
    }

    const dormant = (r: ThreadRow) => Number(r.settled || r.snoozed);
    rows.sort((a, b) => b.urgency - a.urgency || dormant(a) - dormant(b) || b.sortAt - a.sortAt);
    return { all: rows, hasMultiHostThreads: hostSet.size > 1 };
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

  filteredThreadRows(buckets: ThreadBuckets): ThreadRow[] {
    return this.threadHostFilter === "all" || !buckets.hasMultiHostThreads
      ? buckets.all
      : buckets.all.filter((r) => r.bindingKey === this.threadHostFilter);
  }

  togglePopover(kind: Exclude<PopoverKind, null>, c2: KeepCx): void {
    const justClosedSame = this._closedOutKind === kind && Date.now() - this._closedOutAt < 300;
    this._closedOutKind = null;
    if (justClosedSame) return;
    this.popover = this.popover === kind ? null : kind;
    this.showMoreAgents = false;
    this.popIdx = this.popover ? this.currentPopIdx(kind) : -1;
    if (this.popover) {
      this._popScrollIndexMap = [];
      this._revealPopCursor = true;
      this.handle?.focus?.();
    }
    c2.notify();
  }

  /** Row of the value in use, where the cursor starts. The worktree list has none. */
  private currentPopIdx(kind: Exclude<PopoverKind, null>): number {
    const { proj, binding } = this.resolveContext();
    if (!proj || !binding) return -1;
    if (kind === "machine") return proj.bindings.indexOf(binding);
    if (kind === "agent") {
      const buckets = this.getAgentBuckets(binding);
      this.showMoreAgents = buckets.more.some((a) => a.id === this.agent);
      return agentMenuKeys(buckets, this.showMoreAgents).indexOf(this.agent);
    }
    if (kind === "base") {
      const { flatRows, activeVal } = this.buildBaseGroups(binding, this.resolvedBase(binding));
      return flatRows.findIndex((r) => r.value === activeVal || r.label === activeVal);
    }
    return -1;
  }

  /** Scrolls a list that has just opened to its cursor, once its rows are known. */
  private revealPopCursor(): void {
    if (!this._revealPopCursor) return;
    this._revealPopCursor = false;
    this.popScroll.scroll_to_item(this._popScrollIndexMap[this.popIdx] ?? 0);
  }

  wrapPopoverContent(kind: Exclude<PopoverKind, null>, card: Element): Element {
    return zedInteractive(div().pt(4).child(card), {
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
    });
  }

  groupThreadRows(rows: ThreadRow[]) {
    const attn: ThreadRow[] = [];
    const threads: ThreadRow[] = [];
    const snoozed: ThreadRow[] = [];
    const settled: ThreadRow[] = [];
    for (const r of rows) {
      if (r.settled) settled.push(r);
      else if (r.snoozed) snoozed.push(r);
      else if (r.urgency > 0) attn.push(r);
      else threads.push(r);
    }
    return [
      { id: "attn" as const, label: t("projectHome.threadsAttn"), rows: attn },
      { id: "threads" as const, label: t("projectHome.threads"), rows: threads },
      { id: "snoozed" as const, label: t("shelf.titleSnoozed"), rows: snoozed },
      { id: "settled" as const, label: t("shelf.titleSettled"), rows: settled },
    ].filter((g) => g.rows.length > 0);
  }

  getPopoverActions(
    proj: UnifiedProject,
    binding: UnifiedBinding,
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
    return [];
  }

  private pickAgent(id: string): void {
    this.agent = id;
    this.popover = null;
    this.popIdx = -1;
    this.showMoreAgents = false;
  }

  /** The pointer moves the same cursor as the arrow keys, and leaves it where it was last. */
  private hoverRow(idx: number, hovered: boolean, cx: Context): void {
    if (!hovered || this.popIdx === idx) return;
    this.popIdx = idx;
    cx.notify();
  }

  renderMachinePopover(proj: UnifiedProject, activeBinding: UnifiedBinding, wEff: number, maxH: number): Element {
    const c = C();
    const scrollMaxH = Math.min(260, Math.max(96, maxH - UI.sectionHeadH - POP_FOOT_H));
    const addIdx = proj.bindings.length;
    this._popScrollIndexMap = proj.bindings.map((_, idx) => idx);
    this.revealPopCursor();
    const rows = proj.bindings.map((bd, idx) =>
      zedMenuRow(c, {
        id: `ph-m-${bd.bindingKey}`,
        label: formatBindingLabel(bd, proj.bindings),
        icon: machineIcon(bd.machine),
        tooltip: bd.folder,
        trailing: h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .child(flexTruncateText(shortFolder(bd.folder), { size: UI.fsMeta, color: c.dim, flex: false, maxW: 120 }))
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
        selectable: true,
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
            v_flex()
              .w_full()
              .when(rows.length * UI.listRowH + 2 * UI.menuPadY > scrollMaxH, (el) => el.h(scrollMaxH)),
            "ph-pop-machine-scroll",
            this.popScroll,
            { trackScroll: true, bar: "fit", padY: UI.menuPadY, children: rows }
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
    this.revealPopCursor();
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
            selectable: true,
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
    this.revealPopCursor();

    return zedFloatCard(c, {
      id: "ph-pop-base",
      width: Math.min(344, Math.max(248, wEff - 40)),
      elevation: "popup",
      child: v_flex()
        .w_full()
        .child(
          zedScrollRegion(
            v_flex()
              .w_full()
              .when(items.length * UI.listRowH + 2 * UI.menuPadY > scrollMaxH, (el) => el.h(scrollMaxH)),
            "ph-pop-base-scroll",
            this.popScroll,
            { trackScroll: true, bar: "fit", padY: UI.menuPadY, children: items }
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
    buckets: ThreadBuckets,
    wEff: number,
    hEff: number
  ): Element {
    const c = C();
    const wts = this.branchCache[binding.bindingKey]?.worktrees || [];
    const scrollMaxH = Math.min(280, Math.max(160, hEff - 130));
    this._popScrollIndexMap = wts.map((_, idx) => idx);
    this.revealPopCursor();
    const rows = wts.map((wt, idx) => {
      const wtCanon = canonicalComparePath(wt.path, binding.machine);
      const live = buckets.all.find((r) => r.folder && canonicalComparePath(r.folder, r.machine) === wtCanon);
      const label = wt.branch || wt.path.split("/").filter(Boolean).pop() || "(detached)";
      let status: { text: string; color: Color } | null = null;
      if (live?.snoozed) status = { text: t("details.snoozed"), color: c.dim };
      else if (live?.settled) status = { text: t("details.settled"), color: c.dim };
      else if (live?.urgency) {
        status = { text: live.attentionReason || t("projectHome.threadsAttn"), color: c[live.attentionTone] };
      } else if (live?.status === "working") status = { text: t("badge.working"), color: c.working };
      else if (live) status = { text: t("projectHome.threadsActive"), color: c.muted };

      return zedMenuRow(c, {
        id: `ph-wt-${wt.branch || idx}`,
        label,
        icon: wt.detached ? "folder-git" : "git-branch",
        tooltip: `${label} - ${shortFolder(wt.path)}`,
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
            v_flex()
              .w_full()
              .when(rows.length * UI.listRowH + 2 * UI.menuPadY > scrollMaxH, (el) => el.h(scrollMaxH)),
            "ph-pop-wt-scroll",
            this.popScroll,
            { trackScroll: true, bar: "fit", padY: UI.menuPadY, children: rows }
          )
        ),
    });
  }

  /** Redraws once a minute while times are on screen. */
  private keepTimesCurrent(cx: Context): void {
    if (this._tickPending || checking()) return;
    this._tickPending = true;
    this._scope?.after(
      60000 - (Date.now() % 60000),
      () => {
        this._tickPending = false;
        if (!this._closed && isWindowVisible()) this._scope?.notify();
      },
      cx
    );
  }

  /** What the thread is doing and since when, with the sidebar's signals. */
  private threadStatus(c: ThemePalette, { view, updatedAt, attentionKind }: ThreadRow): Element {
    const quiet = (text: string) => div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(text);
    // The pill names the state, so only its age is left to say.
    if (attentionKind) return quiet(formatStatusAge(view.statusSince) || "");
    const now = Date.now();
    const age = formatRelativeAge(updatedAt);
    if (view.snoozedActive && view.snoozedUntil) {
      return renderThreadStatus(c, {
        icon: ACTION_ICON.snooze,
        color: c.dim,
        label: formatTimeLeft(view.snoozedUntil - now),
      });
    }
    if (!view.settled) {
      if (!view.isOwnBlocked && view.children?.attention) {
        return renderThreadStatus(c, { icon: "alert-circle", color: c.blocked, label: t("sidebar.childWaitingBadge") });
      }
      if (view.children?.failed || view.recentFailedChildren?.length) {
        return renderThreadStatus(c, { icon: "x", color: c.error, label: t("sidebar.childFailedBadge") });
      }
      if (view.badge?.id === "working") {
        return renderThreadStatus(c, {
          icon: "spinner",
          color: c.working,
          label: workingLabel(view.workingSince, now),
        });
      }
      if (view.children?.working) {
        const label = t("sidebar.childWorkingBadge", { n: view.children.working });
        return renderThreadStatus(c, { icon: "spinner", color: c.working, label });
      }
      if (view.badge?.id === "completed") {
        return renderThreadStatus(c, {
          icon: "check",
          color: view.unread ? c.done : c.dim,
          label: age,
          labelColor: view.unread ? c.done : c.dim,
        });
      }
      if (view.isUnloaded) {
        return renderThreadStatus(c, { icon: ACTION_ICON.sleep, color: c.dim, label: t("badge.sleeping") });
      }
    }
    return quiet(age);
  }

  /**
   * One line, and a second one only for what differs from the page: another branch or another machine.
   * What a thread waits for leads the second line, or follows the title when there is none.
   */
  private renderThreadRow(
    c: ThemePalette,
    proj: UnifiedProject,
    row: ThreadRow,
    pageBinding: string,
    pageBranch: string
  ): Element {
    const titleH = UI.fsControl + 5;
    const metaH = 18;
    const def = AGENT_DEFS[row.agent] ? agentMeta(row.agent, c) : shellAgentDef(c);
    const dormant = row.settled || row.snoozed;
    const elsewhere = row.bindingKey !== pageBinding;
    const branchLabel = row.promotedBranchTitle ? row.untitledSubLabel : row.branch;
    const subText = elsewhere || row.branch !== pageBranch ? branchLabel : null;
    const twoLines = Boolean(subText) || elsewhere;
    const unnamed = row.isUntitled && !row.promotedBranchTitle;
    const live = !dormant && (row.view.unread || row.status === "working" || row.attentionKind !== null);
    let pill: Element | null = null;
    if (row.attentionKind === "woke") {
      pill = zedPill(c, {
        label: t("badge.shortWoke"),
        icon: "bell",
        tone: "blocked",
        size: "xs",
        fontWeight: "semibold",
      });
    } else if (row.attentionKind) {
      pill = attentionPill(c, row.attentionKind);
    }
    const titleLine = h_flex()
      .w_full()
      .min_w(0)
      .h(titleH)
      .line_height(`${titleH}px`)
      .gap(8)
      .items_center()
      .child(renderAgentIcon(def, UI.icon, { c, opacity: dormant ? 0.65 : 1 }))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(8)
          .items_center()
          .child(
            flexTruncateText(row.title, {
              size: UI.fsControl,
              weight: "medium",
              color: unnamed ? c.muted : live ? c.fg : c.dim,
              flex: false,
            })
          )
          .when(!twoLines && pill !== null, (el) => el.child(pill!))
      )
      .child(this.threadStatus(c, row));
    let lines = v_flex().w_full().min_w(0).child(titleLine);
    if (twoLines) {
      let subLine = h_flex()
        .w_full()
        .min_w(0)
        .h(metaH)
        .pl(UI.icon + 8)
        .gap(6)
        .items_center();
      if (pill) subLine = subLine.child(pill);
      if (subText) {
        if (!row.promotedBranchTitle) {
          subLine = subLine.child(svg(I("git-branch")).size(UI.iconXs).flex_none().text_color(c.dim));
        }
        subLine = subLine.child(flexTruncateText(subText, { size: UI.fsMeta, color: c.dim, flex: false }));
      }
      if (elsewhere) {
        const binding = proj.bindings.find((b) => b.bindingKey === row.bindingKey);
        subLine = subLine.child(
          zedPill(c, {
            label: binding ? formatBindingLabel(binding, proj.bindings) : formatHostLabel(row.machine),
            tone: "neutral",
            surface: "raised",
            size: "xs",
            maxW: 132,
          })
        );
      }
      lines = lines.child(subLine);
    }
    return zedRailRow(c, {
      id: `ph-th-${row.tabId}`,
      h: twoLines ? titleH + metaH + 10 : UI.listRowH,
      px: UI.inset,
      bg: this.threadCursor === row.tabId ? c.hover : "#00000000",
      hoverBg: c.hover,
      tooltip: branchLabel ? `${row.title} - ${branchLabel}` : row.title,
      onClick: (_e, c2) => this.openThread(row.tabId, c2),
      child: lines,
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
          this.threadCursor = null;
          this._groupLimits = {};
          this.pageScroll.scroll_to_item(0);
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
      const padTop = hEff < 700 ? 24 : 48;
      // Space under the launch row's triggers at the top scroll position: masthead, name field and
      // one or two control rows are above. 16 leaves the popup's gap and a margin.
      const launchRows = stackLaunch ? 3 : 2;
      const popMaxH = hEff - (padTop + MASTHEAD_H + 16 + UI.inset + launchRows * UI.inputH + (launchRows - 1) * 8) - 16;
      const baseSelectable = effIsGit && isWt && !existingWt && !existingLocalRef;
      const machinePopOpen = isMultiMachine && this.popover === "machine";
      const agentPopOpen = isOnline && this.popover === "agent";
      const basePopOpen = isOnline && baseSelectable && this.popover === "base";
      const wtPopOpen = effIsGit && worktreeList.length > 0 && this.popover === "worktrees";

      const currentBranch = binding.currentBranch || cachedInfo?.current || "HEAD";
      const slotBaseEl = (): Element => {
        // A Local thread runs in the checkout named beside the folder above.
        if (!isWt) return div().flex_1();
        if (!baseSelectable) {
          const [icon, text] = existingWt
            ? ["folder-git", t("projectHome.existingWorktreeReadout")]
            : ["git-branch", t("projectHome.existingBranchReadout")];
          return h_flex()
            .id("ph-slot-branch")
            .flex_1()
            .min_w(0)
            .overflow_hidden()
            .h_full()
            .pl(10)
            .gap(8)
            .items_center()
            .tooltip(text)
            .child(svg(I(icon)).size(UI.icon).flex_none().text_color(c.dim))
            .child(flexTruncateText(text, { size: UI.fsControl, color: isOnline ? c.muted : c.disabled, flex: false }));
        }

        const baseTrigger = zedInteractive(
          h_flex()
            .size_full()
            .min_w(0)
            .px(10)
            .gap(8)
            .items_center()
            .bg(!isOnline ? "#00000000" : basePopOpen ? c.hover : c.raised)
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
                color: isOnline ? c.fg : c.disabled,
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
            p.content(this.wrapPopoverContent("base", this.renderBasePopover(binding, resolvedBase, wEff, popMaxH)))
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
          return zedNotice(c, {
            id: "ph-feedback-offline",
            text: offlineNoticeText,
            action: zedBtn(c, {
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
            }),
          });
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
          return zedNotice(c, {
            id: "ph-feedback-error",
            tone: "error",
            text: msg,
            action: zedIconBtn(c, {
              id: "ph-feedback-dismiss",
              icon: "x",
              tip: t("common.dismiss"),
              size: "sm",
              onClick: (_e, c2) => {
                this._fetchError = null;
                this._launchError = null;
                c2.notify();
              },
            }),
          });
        }
        return null;
      };

      const notice = feedbackSlot();

      const worktreesTrigger = (): Element => {
        const label = t("projectHome.worktreesCount", { n: worktreeList.length });
        const trigger = zedInteractive(
          h_flex()
            .gap(4)
            .items_center()
            .text_size(UI.fsSub)
            .text_color(wtPopOpen ? c.fg : c.muted)
            .hover((sh) => sh.text_color(c.fg))
            .child(svg(I("folder-git")).size(UI.iconXs).flex_none().text_color(c.dim))
            .child(label)
            .child(
              svg(I(wtPopOpen ? "chevron-up" : "chevron-down"))
                .size(UI.iconXs)
                .flex_none()
                .text_color(c.dim)
            ),
          {
            id: "ph-trigger-worktrees",
            role: "button",
            label,
            onClick: (_e, c2) => this.togglePopover("worktrees", c2),
          }
        );
        return Popup.new("ph-pop-wrap-worktrees", trigger)
          .flex_none()
          .anchor("top_left")
          .when(wtPopOpen, (p) =>
            p.content(
              this.wrapPopoverContent(
                "worktrees",
                this.renderWorktreesPopover(proj, binding, buckets, wEff, hEff - padTop)
              )
            )
          );
      };

      const masthead = (): Element => {
        const machineLabel = formatBindingLabel(binding, proj.bindings);
        return h_flex()
          .w_full()
          .min_w(0)
          .h(MASTHEAD_H)
          .px(UI.inset)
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
              .gap(2)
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
              )
              .child(
                h_flex()
                  .w_full()
                  .min_w(0)
                  .gap(12)
                  .items_center()
                  .child(
                    zedInteractive(
                      div()
                        .min_w(0)
                        .overflow_hidden()
                        .hover((sh) => sh.text_color(c.fg))
                        .text_size(UI.fsSub)
                        .text_color(c.muted)
                        .tooltip(binding.folder)
                        .child(div().truncate().child(shortFolder(binding.folder))),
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
                    el.child(
                      h_flex()
                        .id("ph-checkout-branch")
                        .flex_initial()
                        .min_w(0)
                        .overflow_hidden()
                        .gap(4)
                        .items_center()
                        .tooltip(currentBranch)
                        .child(svg(I("git-branch")).size(UI.iconXs).flex_none().text_color(c.dim))
                        .child(flexTruncateText(currentBranch, { size: UI.fsSub, color: c.muted, flex: false }))
                        .when(binding.dirty, (e2) => e2.child(modifiedPill(c, "ph-modified")))
                    )
                  )
                  .when(effIsGit && Number(binding.aheadCount) > 0, (el) =>
                    el.child(
                      zedPill(c, {
                        id: "ph-ahead",
                        label: t("projectHome.aheadCount", { n: binding.aheadCount }),
                        tone: "neutral",
                        size: "xs",
                      }).flex_none()
                    )
                  )
                  .when(effIsGit && worktreeList.length > 0, (el) => el.child(worktreesTrigger()))
              )
          )
          .when(!isMultiMachine, (el) =>
            el.child(
              zedBtn(c, {
                id: "ph-link-machine",
                icon: "server",
                label: t("projectHome.addMachine"),
                tooltip: t("projectHome.addAnotherMachine"),
                onClick: () => openNewProjectDialog({ linkProjectKey: proj.projectId }),
              })
            )
          )
          .when(isMultiMachine, (el) => {
            const machineTrigger = zedInteractive(
              h_flex()
                .size_full()
                .px(10)
                .gap(8)
                .items_center()
                .bg(machinePopOpen ? c.hover : c.raised)
                .hover((sh) => {
                  if (!machinePopOpen) sh.bg(c.hover);
                })
                .child(
                  svg(I(machineIcon(binding.machine)))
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
                  p.content(this.wrapPopoverContent("machine", this.renderMachinePopover(proj, binding, wEff, popMaxH)))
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
            .bg(!isOnline ? "#00000000" : agentPopOpen ? c.hover : c.raised)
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
                color: isOnline ? c.fg : c.disabled,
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
          .when(!stackLaunch, (el) => el.flex_none().w(144))
          .h_full()
          .anchor("top_left")
          .when(agentPopOpen, (p) =>
            p.content(this.wrapPopoverContent("agent", this.renderAgentPopover(binding, popMaxH)))
          );
      };

      const inputRow = (): Element =>
        h_flex()
          .id("ph-input-row")
          .w_full()
          .h(UI.inputH)
          .items_center()
          .child(
            div()
              .w(56)
              .flex_none()
              .text_size(UI.fsSub)
              .font_medium()
              .text_color(isOnline ? c.muted : c.disabled)
              .child(t(isWt ? "projectHome.inputBranchLabel" : "projectHome.inputNameLabel"))
          )
          .child(
            h_flex()
              .relative()
              .flex_1()
              .min_w(0)
              .h_full()
              .items_center()
              .bg(isOnline ? c.inputBg : "#00000000")
              .child(
                zedInputField(c, activeInput, cx, {
                  id: "ph-active-input",
                  quiet: true,
                  noFocusBorder: true,
                  enabled: isOnline,
                  flex: true,
                  hFull: true,
                  px: 10,
                  textSize: UI.fsControl,
                  textColor: isOnline ? c.fg : c.disabled,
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
              )
          );

      const modeKey = formatStroke("alt-w");
      const modeTip = t("newThread.modeTip", { key: modeKey });
      const setMode = (next: "local" | "worktree", c2: KeepCx): void => {
        setRememberedWorktreeMode(binding.machine, binding.folder, next);
        this.popover = null;
        this.popIdx = -1;
        // A press on the control has already moved focus to the page, so what is typed next needs the field.
        (next === "worktree" ? this.branchInput : this.titleInput).focus();
        c2.notify();
      };

      const launchPanel = (): Element =>
        v_flex()
          .id("ph-hero-box")
          .flex_none()
          .w_full()
          .min_w(0)
          .p(UI.inset)
          .gap(8)
          .bg(c.chrome)
          .child(inputRow())
          .child(
            (stackLaunch ? v_flex() : h_flex())
              .id("ph-launch")
              .w_full()
              .min_w(0)
              .gap(8)
              .items_stretch()
              .child(
                h_flex()
                  .h(UI.inputH)
                  .gap(8)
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
                          {
                            value: "local",
                            label: t("newThread.modeLocalShort"),
                            tooltip: modeTip,
                          },
                          {
                            value: "worktree",
                            label: t("newThread.modeWorktreeShort"),
                            tooltip: modeTip,
                          },
                        ],
                        mode,
                        setMode,
                        { flush: true, enabled: isOnline }
                      )
                    )
                  )
              )
              .child(
                h_flex()
                  .id("ph-launch-target")
                  .h(UI.inputH)
                  .gap(8)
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
          );

      // Every part is a direct child of the scroll region, which scrolls to children by index.
      // The space above the masthead is part of it: scrolling to the first child shows all of it.
      const page: Element[] = [];
      const addToPage = (el: Element, gapAbove = 0): void => {
        page.push(div().flex_none().w_full().max_w(PAGE_W).pt(gapAbove).child(el));
      };
      addToPage(masthead(), padTop);
      addToPage(launchPanel(), 16);
      if (notice) addToPage(notice, 8);

      const multiMachine = buckets.hasMultiHostThreads;
      if (multiMachine) {
        const filters = [
          { key: "all", label: t("projectHome.allHosts") },
          ...proj.bindings.map((bd) => ({ key: bd.bindingKey, label: formatBindingLabel(bd, proj.bindings) })),
        ];
        addToPage(
          h_flex()
            .w_full()
            .px(4)
            .flex_wrap()
            .border_b(1)
            .border_color(c.border)
            .children(
              filters.map((f) =>
                zedTab(h_flex().relative().h(UI.ctlH).px(8).items_center().text_size(UI.fsSub).child(f.label), {
                  variant: "section",
                  id: `ph-th-filter-${f.key}`,
                  label: f.label,
                  selected: this.threadHostFilter === f.key,
                  onClick: (_e, c2) => {
                    this.threadHostFilter = f.key;
                    this.threadCursor = null;
                    c2.notify();
                  },
                })
              )
            ),
          16
        );
      }

      const threadOrder: string[] = [];
      const threadPageIndex: number[] = [];
      for (const g of this.groupThreadRows(this.filteredThreadRows(buckets))) {
        addToPage(zedSectionHead(c, { id: `ph-th-group-${g.id}`, label: g.label, count: g.rows.length, bg: null }), 16);
        const limit = this._groupLimits[g.id] ?? GROUP_ROWS;
        for (const row of g.rows.slice(0, limit)) {
          threadOrder.push(row.tabId);
          threadPageIndex.push(page.length);
          addToPage(this.renderThreadRow(c, proj, row, binding.bindingKey, currentBranch));
        }
        if (g.rows.length > limit) {
          const label = t("sidebar.showMore", { n: Math.min(GROUP_ROWS, g.rows.length - limit) });
          addToPage(
            zedInteractive(
              h_flex()
                .w_full()
                .h(UI.listRowH)
                .pl(UI.inset + UI.icon + 8)
                .pr(UI.inset)
                .items_center()
                .text_size(UI.fsSub)
                .text_color(c.muted)
                .hover((sh) => sh.bg(c.hover))
                .child(label),
              {
                id: `ph-th-more-${g.id}`,
                role: "button",
                label,
                onClick: (_e, c2) => {
                  this._groupLimits[g.id] = limit + GROUP_ROWS;
                  c2.notify();
                },
              }
            )
          );
        }
      }
      if (threadOrder.length > 0) this.keepTimesCurrent(cx);
      if (this.threadCursor && !threadOrder.includes(this.threadCursor)) this.threadCursor = null;
      if (threadOrder.length === 0) {
        const hint = !isOnline
          ? null
          : effIsGit
            ? t("projectHome.emptyThreadsGitHint", { key: modeKey })
            : t("projectHome.emptyThreadsHint");
        addToPage(
          v_flex()
            .w_full()
            .h(160)
            .child(
              buckets.all.length > 0
                ? zedEmpty(c, { title: t("projectHome.emptyThreadsForHost") })
                : zedEmpty(c, { id: "ph-empty", title: t("projectHome.emptyThreads"), hint })
            )
        );
      }

      // A child, not padding: the host lets a short page scroll by its padding.
      page.push(div().h(24));

      /** Moves the arrow-key cursor over the threads; above the first one is the launcher. */
      const moveThreadCursor = (dir: 1 | -1, c2: KeepCx): void => {
        const at = this.threadCursor ? threadOrder.indexOf(this.threadCursor) : -1;
        const next = Math.max(-1, Math.min(threadOrder.length - 1, at + dir));
        this.threadCursor = next < 0 ? null : threadOrder[next];
        this.pageScroll.scroll_to_item(next < 0 ? 0 : threadPageIndex[next]);
        c2.notify();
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

            if (nk.alt && !nk.control && !nk.platform && nk.key === "w" && effIsGit && isOnline) {
              c2?.stop_propagation?.();
              setMode(mode === "worktree" ? "local" : "worktree", c2);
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
              if (this.threadCursor) {
                this.threadCursor = null;
                this.pageScroll.scroll_to_item(0);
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
              const actions = this.getPopoverActions(proj, binding, resolvedBase);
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
                actions[this.popIdx]?.(c2);
                return;
              }
            }
            if (!this.popover && nk.unmodified && threadOrder.length > 0) {
              const down = nk.key === "down" || nk.key === "arrowdown";
              if (down || nk.key === "up" || nk.key === "arrowup") {
                c2?.stop_propagation?.();
                moveThreadCursor(down ? 1 : -1, c2);
                return;
              }
            }
            if (!typing && nk.unmodified && (!this.popover || this.popover === "agent")) {
              if (!this.popover && nk.key === "enter") {
                c2?.stop_propagation?.();
                this.commit(c2);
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
        zedScrollRegion(
          v_flex()
            .px(stackLaunch ? 12 : 20)
            .items_center(),
          "ph-page",
          this.pageScroll,
          { trackScroll: true, bar: "fill", children: page }
        )
      );
    }, this._scope);
  }
}
