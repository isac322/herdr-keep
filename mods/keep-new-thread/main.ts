import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle } from "gpui-base";
import { props, spaces, focused, knownAgents, home, checking } from "herdr";
import type { SpaceInfo } from "herdr";
import {
  C,
  I,
  UI,
  AGENT_DEFS,
  SCRATCH_PROJECT_KEY,
  getCachedMachineAgents,
  partitionMachineLauncherAgents,
  resolveMachineAgentCatalog,
  renderAgentIcon,
  renderProjectIcon,
  getState,
  getAllProjects,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  getDefaultOnlineBinding,
  getSettings,
  getMachineHealth,
  formatHostLabel,
  formatBindingLabel,
  formatBindingCountLabel,
  backfillGitCacheFromBranches,
  getRememberedLastAgent,
  getRememberedWorktreeMode,
  setRememberedWorktreeMode,
  setRememberedProjectMachine,
  getRememberedScratchMachine,
  setRememberedScratchMachine,
  createNewThread,
  refreshGitInfo,
  listMachineBranches,
  refreshMachinesList,
  probeMachineAgents,
  getMachineOptions,
  expandMachinePath,
  openNewProjectDialog,
  locKey,
  hostZoom,
  measureHeight,
  measuredHeight,
  isMacPlatform,
  formatStroke,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedInputField,
  zedPill,
  zedKbd,
  zedFloatCard,
  zedDialogFrame,
  createViewScope,
  bindPopupEscapeKey,
  normalizeKey,
  onInputChange,
  trackInputFocus,
  setInputFocusTracked,
  isInputFocused,
  anyInputFocused,
  flexTruncateText,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  t,
  zedInteractive,
  zedTab,
  zedSeg,
  zedListRow,
  zedScrollRegion,
  setQaScopeMeta,
  safeCloseOverlay,
  withFrameSnapshot,
  type UnifiedBinding,
  type UnifiedProject,
} from "../../src/keep_core.ts";
import type {
  AgentDef,
  Color,
  KeepCx,
  NormalizedKey,
  ProjectMeta,
  ResolvedMachineAgent,
  ThemePalette,
  ViewScope,
} from "../../src/keep_types.ts";

/** One-click agent chips in the footer; Ctrl+1..3 everywhere, plus ⌘1..3 on macOS. */
const QUICK_AGENT_LIMIT = 3;
/** Chip floor = 8px padding + 14px icon + 8px padding: the icon never clips. */
const QUICK_CHIP_MIN_W = 30;
const QUICK_CHIP_MAX_W = 132;
/** Launch card height bounds; the card sizes to the project count once per opening. */
const LAUNCH_MIN_H = 400;
const LAUNCH_MAX_H = 640;
/** Band pickers never show fewer rows than this before scrolling, nor more than the max. */
const PICK_MIN_ROWS = 3;
const PICK_MAX_ROWS = 10;
// Bound native nodes when a repository advertises thousands of branches. Filtering
// still searches every ref, including those beyond this first page.
const BRANCH_RESULTS = 60;

type HostOption = {
  id: string;
  label: string;
  online: boolean;
  selected: boolean;
  pick: (cx: KeepCx) => void;
};

/** Next cursor index for a list navigation key, or null when `key` does not navigate. */
function navIndex(key: string, cur: number, len: number): number | null {
  if (key === "home") return 0;
  if (key === "end") return len - 1;
  const dir = key === "down" || key === "arrowdown" ? 1 : key === "up" || key === "arrowup" ? -1 : 0;
  if (!dir) return null;
  if (cur < 0 || cur >= len) return dir > 0 ? 0 : len - 1;
  return (cur + dir + len) % len;
}

type NewThreadTargetItem = ProjectMeta & {
  key: string;
  projectId?: string;
  name: string;
  isScratch: boolean;
  machine?: string | null;
  folder?: string;
  bindings?: UnifiedBinding[];
  memberKeys?: string[];
  remote?: { forge: string; slug: string; url: string } | null;
};

export default class KeepNewThread extends View {
  _closed!: boolean;
  _keepLayoutRequired!: boolean;
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  _submitting!: boolean;
  _seedGen!: number;
  _branchGen!: number;
  branches!: Array<Record<string, any>>;
  branchesLoading!: boolean;
  error!: string | null;
  query!: string;
  showAgents!: boolean;
  private agentCursor = "";
  private pickerOpening = false;
  private cancelPickerReveal?: () => void;
  private baseCursor = 0;
  private baseQuery = "";
  private hostCursor = 0;
  private hostQuery = "";
  private branchSuggestOpen = false;
  private branchCursor = -1;
  private lastBranchCommit: string | null = null;
  /** Set when a picker consumed Enter; blocks a duplicate submit for the same key press until next render. */
  private enterCommitted = false;
  private sizes: Record<string, number> = {};
  showMachines!: boolean;
  showBasePicker!: boolean;
  _agentProbeGen!: number;
  agentEntries!: ResolvedMachineAgent[];
  agentsProbed!: boolean;
  showMoreAgents!: boolean;
  agent!: string;
  worktreeMode!: "local" | "worktree";
  baseRef!: string | null;
  defaultBranch!: string | null;
  isScratch!: boolean;
  selectedProjKey!: string;
  selectedBindingKey!: string | null;
  spaceId!: string | null;
  machine!: string | null;
  folder!: string;
  isGit!: boolean;
  searchInput!: InputState;
  branchInput!: InputState;
  baseInput!: InputState;
  hostInput!: InputState;
  listScroll!: ScrollHandle | null;
  agentPopScroll!: ScrollHandle | null;
  /** Row count frozen at first render so filtering never resizes; the window cap is live. */
  private launchNeed = 0;
  private launchHeight = 0;
  basePopScroll!: ScrollHandle | null;
  hostPopScroll!: ScrollHandle | null;
  branchPopScroll!: ScrollHandle | null;
  handle!: FocusHandle;

  private liveProps(fallback?: Record<string, any> | null): Record<string, any> {
    const live = props();
    if (live && typeof live === "object") {
      this._props =
        fallback && typeof fallback === "object" && fallback.overlay && !live.overlay
          ? { ...live, overlay: fallback.overlay }
          : live;
      return this._props;
    }
    if (fallback && typeof fallback === "object") {
      this._props = { ...fallback };
      return this._props;
    }
    return this._props || {};
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    bindPopupEscapeKey(cx);
    this._closed = false;
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-new-thread",
      overlay: p.overlay as string | undefined,
      autoReconnect: false,
    });
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this.listScroll = null;
      this.agentPopScroll = null;
      this.basePopScroll = null;
      this.hostPopScroll = null;
      this.branchPopScroll = null;
      this._agentProbeGen = 0;
      this.agentEntries = [];
      this.agentsProbed = false;
      this.showMoreAgents = false;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this.listScroll = ScrollHandle.new();
    this.agentPopScroll = ScrollHandle.new();
    this.basePopScroll = ScrollHandle.new();
    this.hostPopScroll = ScrollHandle.new();
    this.branchPopScroll = ScrollHandle.new();
    this._submitting = false;
    this._seedGen = 0;
    this._branchGen = 0;
    this._agentProbeGen = 0;
    this.branches = [];
    this.branchesLoading = false;
    this.error = null;
    this.query = "";
    this.showAgents = false;
    this.showMachines = false;
    this.showBasePicker = false;
    this.baseRef = null;
    this.defaultBranch = null;
    this.selectedBindingKey = null;
    this.agentEntries = [];
    this.agentsProbed = false;
    this.showMoreAgents = false;

    const savedAgent = String(p.agent || getRememberedLastAgent() || "claude").trim();
    this.agent = savedAgent || "claude";
    this.worktreeMode = "local";

    const unified = getUnifiedProjects().filter((up) => !up.isScratch && up.projectId !== SCRATCH_PROJECT_KEY);
    const curFocus = focused();
    const curSpace =
      spaces().find((s) => s.id === (p.projectSpaceId || curFocus?.space)) || spaces().find((s) => s.active) || null;
    const matchedUnified = p.isScratch
      ? null
      : (p.projectKey ? findUnifiedProjectByKey(p.projectKey) : null) ||
        (p.projectSpaceId ? unified.find((up) => up.spaceIds.includes(p.projectSpaceId)) : null) ||
        (curSpace ? unified.find((up) => up.spaceIds.includes(curSpace.id)) : null) ||
        unified[0] ||
        null;

    this.applyTarget(matchedUnified, {
      forceScratch: Boolean(p.isScratch) || !matchedUnified,
      spaceId: p.projectSpaceId,
      machine: p.machine,
      folder: p.folder,
      curSpace,
    });
    this.syncAgentStateForMachine(this.machine);

    this.searchInput = trackInputFocus(InputState.new({ placeholder: t("newThread.searchPlaceholder") }));
    onInputChange(this.searchInput, (_e, c2) => {
      this.query = this.searchInput.value();
      this.error = null;
      this.ensureValidSelection(c2);
      c2.notify();
    });
    this.searchInput.on("submit", (_e, c2) => this.triggerSubmit(c2));

    this.branchInput = trackInputFocus(InputState.new({ placeholder: t("newThread.branchPlaceholder") }));
    onInputChange(this.branchInput, (_e, c2) => {
      this.error = null;
      const next = this.branchInput.value();
      // Typing opens the suggestions; the echo of a picked name (set_value) does not reopen them.
      if (next !== this.lastBranchCommit) {
        this.lastBranchCommit = null;
        if (!this.branchSuggestOpen) this.startPickerReveal();
        this.branchSuggestOpen = true;
        this.branchCursor = -1;
        this.branchPopScroll?.scroll_to_item(0);
      }
      c2?.notify?.();
    });
    this.branchInput.on("submit", (_e, c2) => {
      if (this.enterCommitted) return;
      if (this.branchSuggestActive()) this.branchKey("enter", c2);
      else this.triggerSubmit(c2);
    });

    this.baseInput = trackInputFocus(InputState.new({ placeholder: t("newThread.baseFilterPlaceholder") }));
    onInputChange(this.baseInput, (_e, c2) => {
      const next = this.baseInput.value();
      if (next === this.baseQuery) return;
      this.baseQuery = next;
      this.baseCursor = 0;
      this.basePopScroll?.scroll_to_item(0);
      c2?.notify?.();
    });
    // Enter inside the filter picks the highlighted base; it never launches.
    this.baseInput.on("submit", (_e, c2) => {
      if (!this.enterCommitted && this.basePickerActive()) this.baseKey("enter", c2);
    });

    this.hostInput = trackInputFocus(InputState.new({ placeholder: t("newThread.hostFilterPlaceholder") }));
    onInputChange(this.hostInput, (_e, c2) => {
      const next = this.hostInput.value();
      if (next === this.hostQuery) return;
      this.hostQuery = next;
      this.hostCursor = 0;
      this.hostPopScroll?.scroll_to_item(0);
      c2?.notify?.();
    });
    this.hostInput.on("submit", (_e, c2) => {
      if (!this.enterCommitted && this.hostPickerActive()) this.hostKey("enter", c2);
    });

    this.handle = cx.focus_handle();
    setInputFocusTracked(this.searchInput, true);
    this.searchInput.focus();

    if (!checking()) {
      this._scope.after(40, () => {
        if (
          !this._closed &&
          !this.showAgents &&
          !this.showBasePicker &&
          !this.showMachines &&
          !isInputFocused(this.branchInput)
        ) {
          setInputFocusTracked(this.searchInput, true);
          this.searchInput?.focus();
        }
      });
      this.refreshAsync(cx);
    }
  }

  close(): void {
    this._closed = true;
    this._scope?.close();
    this._scope = null;
    this.searchInput?.release();
    this.branchInput?.release();
    this.baseInput?.release();
    this.hostInput?.release();
    this.listScroll?.release();
    this.listScroll = null;
    this.agentPopScroll?.release();
    this.agentPopScroll = null;
    this.basePopScroll?.release();
    this.basePopScroll = null;
    this.hostPopScroll?.release();
    this.hostPopScroll = null;
    this.branchPopScroll?.release();
    this.branchPopScroll = null;
    this.handle?.release();
  }

  applyTarget(
    target: UnifiedProject | NewThreadTargetItem | ProjectMeta | null,
    {
      forceScratch = false,
      spaceId = undefined,
      machine = undefined,
      folder = undefined,
      curSpace = null,
    }: {
      forceScratch?: boolean;
      spaceId?: string | null;
      machine?: string | null;
      folder?: string;
      curSpace?: SpaceInfo | null;
    } = {}
  ): void {
    this._branchGen++;
    const uProj: UnifiedProject | null =
      target && !forceScratch
        ? findUnifiedProjectByKey((target as any).projectId || (target as any).key) ||
          ("bindings" in target && Array.isArray(target.bindings)
            ? ({
                ...(target as any),
                projectId: (target as any).projectId || (target as any).key,
              } as UnifiedProject)
            : null)
        : null;
    const isScr = Boolean(
      forceScratch ||
        !target ||
        target.isScratch ||
        (uProj && (uProj.isScratch || uProj.projectId === SCRATCH_PROJECT_KEY)) ||
        (target as any).key === SCRATCH_PROJECT_KEY
    );
    this.isScratch = isScr;
    this.showMachines = false;
    this.showBasePicker = false;
    this.branchSuggestOpen = false;
    this.branches = [];
    this.branchesLoading = false;

    if (isScr || !target) {
      this.selectedProjKey = SCRATCH_PROJECT_KEY;
      this.selectedBindingKey = null;
      this.spaceId = null;
      this.machine = machine !== undefined ? machine || null : getRememberedScratchMachine();
      this.folder = "";
      this.worktreeMode = "local";
      this.baseRef = null;
      this.defaultBranch = null;
      this.isGit = false;
      return;
    }

    const explicitBinding =
      uProj && (machine !== undefined || folder !== undefined)
        ? uProj.bindings.find(
            (b) =>
              (machine === undefined || (b.machine ?? null) === (machine || null)) && (!folder || b.folder === folder)
          ) || null
        : null;
    const activeBinding = explicitBinding || (uProj ? getDefaultOnlineBinding(uProj) : null);

    this.selectedProjKey = uProj?.projectId || (target as any).key;
    this.selectedBindingKey = activeBinding?.bindingKey || null;
    this.spaceId = spaceId || activeBinding?.spaceIds?.[0] || target.spaceIds?.[0] || null;
    this.machine =
      machine !== undefined
        ? machine || null
        : activeBinding
          ? activeBinding.machine
          : ((target as any).machine ?? curSpace?.machine ?? null);
    this.folder =
      folder || activeBinding?.folder || (target as any).folder || curSpace?.folder || (this.machine ? "~" : home());

    const st = getState();
    const cachedGit = this.folder
      ? st.gitCache?.[locKey(this.machine, this.folder)] ||
        st.gitCache?.[this.folder] ||
        (activeBinding?.root || (target as any).root
          ? st.gitCache?.[locKey(this.machine, activeBinding?.root || (target as any).root)] ||
            st.gitCache?.[activeBinding?.root || (target as any).root]
          : null) ||
        null
      : null;
    this.isGit = Boolean(activeBinding?.isGit || cachedGit?.isGit || (target as any).commonDir);
    this.defaultBranch = cachedGit?.defaultBranch || activeBinding?.defaultBranch || null;
    this.baseRef = null;
    this.worktreeMode = this.isGit ? getRememberedWorktreeMode(this.machine, this.folder) : "local";
  }

  applyBindingForProject(projKey: string, binding: UnifiedBinding, cx: KeepCx | null = null): void {
    const prevMachine = this.machine ?? null;
    this.selectedBindingKey = binding.bindingKey;
    this.machine = binding.machine ?? null;
    this.folder = binding.folder;
    this.spaceId = binding.spaceIds?.[0] || null;
    this.isGit = Boolean(binding.isGit);
    this.defaultBranch = binding.defaultBranch || null;
    this.baseRef = null;
    this.worktreeMode = this.isGit ? getRememberedWorktreeMode(this.machine, this.folder) : "local";
    this.branches = [];
    this.branchesLoading = false;
    this.showMachines = false;
    this.showBasePicker = false;
    this.branchSuggestOpen = false;
    if ((this.machine ?? null) !== prevMachine) {
      this.syncAgentStateForMachine(this.machine);
    }
    if (binding.online) {
      setRememberedProjectMachine(projKey, binding.bindingKey);
    }
    cx?.notify?.();
    this.refreshAsync(cx);
  }

  refreshAsync(_cx: KeepCx | null): void {
    if (checking() || !isKeepLayoutActive()) return;
    const gen = ++this._seedGen;
    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      if (!this.isScratch) {
        await this.checkFolderGit();
        if (isClosed() || gen !== this._seedGen || !isKeepLayoutActive()) {
          if (!isClosed() && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return;
        }
        c2.notify();
      }
      if (!isKeepLayoutActive()) {
        if (!isClosed()) this._keepLayoutRequired = true;
        return;
      }
      const st = getState();
      const uncachedRepos = getAllProjects(st).filter(
        (pr) =>
          !pr.isScratch &&
          pr.key !== SCRATCH_PROJECT_KEY &&
          pr.folder &&
          !st.gitCache?.[locKey(pr.machine ?? null, pr.folder)] &&
          !st.gitCache?.[pr.folder]
      );
      await Promise.all([
        refreshMachinesList(),
        this.refreshAgents(),
        ...uncachedRepos.slice(0, 8).map((pr) => refreshGitInfo(pr.folder, pr.machine ?? null).catch(() => null)),
      ]);
      if (isClosed() || gen !== this._seedGen || !isKeepLayoutActive()) {
        if (!isClosed() && !isKeepLayoutActive()) this._keepLayoutRequired = true;
        return;
      }
      c2.notify();
    });
  }

  syncAgentStateForMachine(machine: string | null | undefined): void {
    this.showMoreAgents = false;
    const cached = getCachedMachineAgents(machine);
    this.agentEntries = cached || [];
    this.agentsProbed = Boolean(cached && cached.length > 0);
    if (this.agentsProbed) {
      const { pinned, more } = partitionMachineLauncherAgents(this.agentEntries);
      const availableIds = [...pinned.map((e) => e.id), ...more.map((e) => e.id), "shell"];
      if (!availableIds.includes(this.agent)) {
        this.agent = availableIds[0] || "shell";
      }
    }
  }

  async refreshAgents(): Promise<void> {
    const reqMachine = this.machine ?? null;
    if (reqMachine && !getMachineHealth(reqMachine).online) {
      this.syncAgentStateForMachine(reqMachine);
      return;
    }
    const gen = ++this._agentProbeGen;
    const [kaRes, probeRes] = await Promise.all([
      knownAgents({ on: reqMachine })
        .then((r) => ({ ok: true, list: Array.isArray(r) ? r : [] }))
        .catch(() => ({ ok: false, list: [] as any[] })),
      probeMachineAgents(reqMachine),
    ]);
    if (this._closed || gen !== this._agentProbeGen || (this.machine ?? null) !== reqMachine) return;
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
  }

  async checkFolderGit(): Promise<void> {
    const bGen = ++this._branchGen;
    const startFolder = (this.folder || "").trim();
    const startMachine = this.machine ?? null;
    const startBindingKey = this.selectedBindingKey;
    const stale = () =>
      this._closed ||
      bGen !== this._branchGen ||
      (this.folder || "").trim() !== startFolder ||
      (this.machine ?? null) !== startMachine ||
      this.selectedBindingKey !== startBindingKey ||
      !isKeepLayoutActive();

    if (this.isScratch) {
      this._branchGen++;
      this.isGit = false;
      this.branches = [];
      this.branchesLoading = false;
      return;
    }
    if (!startFolder) {
      this._branchGen++;
      this.isGit = false;
      this.branches = [];
      this.branchesLoading = false;
      return;
    }
    if (stale()) return;
    const expanded = await expandMachinePath(startFolder, startMachine).catch(() => startFolder);
    if (stale()) return;
    const gi = await refreshGitInfo(expanded, startMachine).catch(() => null);
    if (stale()) return;
    this.isGit = Boolean(gi?.isGit);
    if (!this.isGit) {
      this.dismissBasePicker();
      this.worktreeMode = "local";
      this.branches = [];
      this.branchesLoading = false;
      return;
    }
    this.branchesLoading = true;
    const brRes = await listMachineBranches(expanded, startMachine).catch(() => null);
    if (stale()) return;
    this.branchesLoading = false;
    this.branches = Array.isArray(brRes?.branches) ? brRes.branches : [];
    backfillGitCacheFromBranches(expanded, startMachine, this.branches);
    const upDef = brRes?.upstreamDefault || brRes?.defaultBranch || null;
    if (upDef) {
      this.defaultBranch = upDef;
    }
  }

  getTargetItems(): NewThreadTargetItem[] {
    const unified = getUnifiedProjects().filter((up) => !up.isScratch && up.projectId !== SCRATCH_PROJECT_KEY);
    const items: NewThreadTargetItem[] = [
      ...unified.map((up): NewThreadTargetItem => {
        const defB = getDefaultOnlineBinding(up) || up.bindings[0];
        return {
          key: up.projectId,
          projectId: up.projectId,
          persistedKey: defB?.persistedKey || null,
          persisted: up.bindings.some((b) => b.persisted),
          name: up.name,
          isScratch: false,
          machine: defB?.machine ?? null,
          folder: defB?.folder || "",
          root: defB?.root || "",
          commonDir: defB?.commonDir || null,
          color: up.color,
          customColor: up.customColor,
          faviconPath: up.faviconPath,
          faviconMachine: up.faviconMachine ?? null,
          icon: up.icon || null,
          repoIdentity: up.repoIdentity || null,
          spaceIds: up.spaceIds,
          updatedAt: up.updatedAt,
          createdAt: up.createdAt,
          bindings: up.bindings,
          memberKeys: up.memberKeys,
          remote: up.remote,
        };
      }),
      { key: SCRATCH_PROJECT_KEY, name: "No project", isScratch: true, machine: null, folder: "" },
    ];
    const q = this.query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      if (item.isScratch) {
        const koName = t("common.noProject").toLowerCase();
        return koName.includes(q) || "no project".includes(q) || "scratch".includes(q) || "임시".includes(q);
      }
      return (
        item.name.toLowerCase().includes(q) ||
        (item.machine || "").toLowerCase().includes(q) ||
        (item.folder || "").toLowerCase().includes(q) ||
        (item.bindings || []).some(
          (b) => (b.machine || "").toLowerCase().includes(q) || (b.folder || "").toLowerCase().includes(q)
        )
      );
    });
  }

  ensureValidSelection(cx: KeepCx | null = null): void {
    const filtered = this.getTargetItems();
    if (filtered.length > 0 && !filtered.some((it) => it.key === this.selectedProjKey)) {
      this.selectItem(filtered[0], cx, { skipNotify: true });
    }
  }

  selectItem(
    item: NewThreadTargetItem | null | undefined,
    cx: KeepCx | null,
    { skipNotify = false }: { skipNotify?: boolean } = {}
  ): void {
    if (!item || item.key === this.selectedProjKey) return;
    const prevMachine = this.machine ?? null;
    this.dismissBasePicker();
    this.dismissHostPicker();
    if (item.isScratch) {
      this.applyTarget(null, { forceScratch: true });
    } else {
      this.applyTarget(item, { forceScratch: false });
    }
    if ((this.machine ?? null) !== prevMachine) {
      this.syncAgentStateForMachine(this.machine);
    }
    if (!skipNotify) cx?.notify?.();
    this.refreshAsync(cx);
  }

  selectMachine(name: string | null, cx: KeepCx): void {
    const prevMachine = this.machine ?? null;
    this._branchGen++;
    this.machine = name || null;
    this.isScratch = true;
    this.selectedProjKey = SCRATCH_PROJECT_KEY;
    this.selectedBindingKey = null;
    this.spaceId = null;
    this.folder = "";
    this.isGit = false;
    this.worktreeMode = "local";
    this.baseRef = null;
    this.branches = [];
    this.branchesLoading = false;
    if ((this.machine ?? null) !== prevMachine) {
      this.syncAgentStateForMachine(this.machine);
    }
    setRememberedScratchMachine(this.machine);
    cx.notify();
    this.refreshAsync(cx);
  }

  getLauncherAgentBuckets(): {
    pinned: ResolvedMachineAgent[];
    more: ResolvedMachineAgent[];
    installed: ResolvedMachineAgent[];
    allAvailable: string[];
  } {
    const entries = getCachedMachineAgents(this.machine) || this.agentEntries;
    const { pinned, more, installed } = partitionMachineLauncherAgents(entries);
    return {
      pinned,
      more,
      installed,
      allAvailable: [...pinned.map((e) => e.id), ...more.map((e) => e.id), "shell"],
    };
  }

  /**
   * Footer chips: the last launched agent first, then Claude and Codex, then the
   * machine's pinned agents. Before the first probe, fall back to the static catalog so
   * the row never renders empty; every other agent stays reachable via "All agents".
   */
  getQuickAgents({ pinned, installed } = this.getLauncherAgentBuckets()): AgentDef[] {
    const useCatalog = installed.length === 0 && !this.agentsProbed;
    const recent = String(getRememberedLastAgent() || "").trim();
    const out: AgentDef[] = [];
    const seen = new Set<string>();
    for (const id of [recent, "claude", "codex", ...pinned.map((e) => e.id)]) {
      if (out.length >= QUICK_AGENT_LIMIT) break;
      if (!id || id === "shell" || seen.has(id)) continue;
      seen.add(id);
      const def = useCatalog ? AGENT_DEFS[id] || null : installed.find((e) => e.id === id) || null;
      if (def) out.push(def);
    }
    return out;
  }

  /**
   * Index of the quick chip a key press targets, else -1. Exactly one of Ctrl (any platform) or
   * ⌘ (macOS) plus a bare digit 1..3; every other chord, including IME/editing Ctrl keys, falls through.
   */
  private quickAgentIndex(nk: NormalizedKey): number {
    const cmd = isMacPlatform() && nk.platform;
    if (cmd === nk.control || nk.alt || nk.shift || (nk.platform && !cmd)) return -1;
    if (!/^[1-9]$/.test(nk.key)) return -1;
    const n = Number(nk.key);
    return n <= QUICK_AGENT_LIMIT ? n - 1 : -1;
  }

  /**
   * Close an open base picker whose toggle went away (async non-git result, project switch, empty
   * search). Without this Enter/arrows would keep routing into a picker nobody can see.
   */
  private dismissBasePicker(): void {
    if (!this.showBasePicker) return;
    this.showBasePicker = false;
    setInputFocusTracked(this.baseInput, false);
    setInputFocusTracked(this.searchInput, true);
    this.searchInput?.focus();
  }

  /** Base toggle and branch field exist only in worktree mode on a git project. */
  private worktreeControlsVisible(): boolean {
    return !this.isScratch && this.isGit && this.worktreeMode === "worktree" && this.getTargetItems().length > 0;
  }

  /** The picker only counts while its worktree base toggle is on screen; otherwise it is dropped. */
  private basePickerActive(visible?: boolean): boolean {
    if (!this.showBasePicker) return false;
    if (!(visible ?? this.worktreeControlsVisible())) this.dismissBasePicker();
    return this.showBasePicker;
  }

  /** Close any band popup or the agent menu so only one layer owns the keyboard. */
  private closeOtherPopups(keep?: "agents" | "base" | "host" | "branch"): void {
    if (keep !== "base") this.dismissBasePicker();
    if (keep !== "host") this.dismissHostPicker();
    if (keep !== "branch") this.branchSuggestOpen = false;
    if (keep !== "agents" && this.showAgents) {
      this.cancelPickerReveal?.();
      this.cancelPickerReveal = undefined;
      this.showAgents = this.showMoreAgents = false;
    }
  }

  /**
   * Rows a band picker can show above the band before it must scroll: the measured launch body
   * minus the footer, the band and the picker's own filter row.
   */
  private pickRows(withFilter: boolean): number {
    const bodyH = measuredHeight(this.sizes, "body", this.launchHeight);
    const room = bodyH - UI.dlgHeadH - 2 * UI.dlgFootH - (withFilter ? UI.listRowH : 0) - 16;
    return Math.max(PICK_MIN_ROWS, Math.min(PICK_MAX_ROWS, Math.floor(room / UI.listRowH)));
  }

  /**
   * Shared keyboard for list pickers: Esc closes only the picker, Enter commits the highlighted row
   * (never launches), arrows/Home/End move. Returns true when the key was consumed.
   */
  private listKey(
    key: string,
    cx: KeepCx | Context | null,
    p: {
      count: number;
      cursor: number;
      scroll: ScrollHandle | null;
      move: (idx: number) => void;
      pick: (idx: number) => void;
      close: () => void;
    }
  ): boolean {
    if (key === "escape") {
      p.close();
      cx?.notify?.();
      return true;
    }
    if (key === "enter") {
      this.enterCommitted = true;
      if (p.count > 0 && p.cursor >= 0) p.pick(Math.min(p.cursor, p.count - 1));
      else p.close();
      cx?.notify?.();
      return true;
    }
    if (key === "tab") return true;
    const next = p.count > 0 ? navIndex(key, p.cursor, p.count) : null;
    if (next == null) return key === "down" || key === "arrowdown" || key === "up" || key === "arrowup";
    p.move(next);
    p.scroll?.scroll_to_item(next);
    cx?.notify?.();
    return true;
  }

  /** Picker body: rows in flow, scrolling once they exceed `maxRows`; an empty note otherwise. */
  private pickListBody(
    c: ThemePalette,
    rows: Element[],
    {
      maxRows,
      scrollId,
      scroll,
      empty,
      more = false,
    }: { maxRows: number; scrollId: string; scroll: ScrollHandle | null; empty: string; more?: boolean }
  ): Element {
    if (rows.length === 0) {
      return div().px(8).h(UI.listRowH).flex().items_center().text_size(UI.fsMeta).text_color(c.dim).child(empty);
    }
    if (rows.length <= maxRows) return v_flex().w_full().children(rows);
    const list = zedScrollRegion(
      v_flex()
        .w_full()
        .h((maxRows - (more ? 1 : 0)) * UI.listRowH)
        .overflow_hidden()
        .overflow_y_scrollbar()
        .children(rows),
      scrollId,
      scroll,
      { trackScroll: true }
    );
    if (!more) return list;
    return v_flex()
      .w_full()
      .child(list)
      .child(
        h_flex()
          .h(UI.listRowH)
          .px(8)
          .items_center()
          .text_size(UI.fsMeta)
          .text_color(c.muted)
          .child(t("newThread.narrowBranches", { n: BRANCH_RESULTS }))
      );
  }

  /** One picker row: highlighted cursor, check on the current value, optional trailing note. */
  private pickRow(
    c: ThemePalette,
    {
      id,
      label,
      hot,
      selected,
      color = null,
      note = null,
      onClick,
    }: {
      id: string;
      label: string;
      hot: boolean;
      selected: boolean;
      color?: Color | null;
      note?: string | null;
      onClick: (ev: any, cx: Context) => void;
    }
  ): Element {
    return zedListRow(
      h_flex()
        .w_full()
        .flex_none()
        .h(UI.listRowH)
        .px(8)
        .gap(6)
        .bg(hot ? c.selected : "#00000000")
        .items_center()
        .justify_between()
        .hover((sh) => {
          if (!hot) sh.bg(c.hover);
        })
        .child(
          flexTruncateText(label, {
            size: UI.fsControl,
            weight: selected ? "medium" : null,
            color: color || (hot || selected ? c.fg : c.muted),
          })
        )
        .when(Boolean(note), (e3) =>
          e3.child(div().flex_none().text_size(UI.fsMeta).text_color(c.blocked).child(note!))
        )
        .when(selected, (e3) => e3.child(svg(I("check")).w(12).h(12).flex_none().text_color(c.accentText))),
      { id, label, selected, onClick }
    );
  }

  /** Filter header shared by the host and base pickers. */
  private pickFilter(c: ThemePalette, cx: Context, input: InputState, id: string): Element {
    return h_flex()
      .w_full()
      .flex_none()
      .h(UI.listRowH)
      .pl(8)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(c.borderSubtle)
      .child(svg(I("search")).w(12).h(12).flex_none().text_color(c.dim))
      .child(
        zedInputField(c, input, cx, { id, flex: true, quiet: true, h: UI.listRowH, px: 0, textSize: UI.fsControl })
      );
  }

  private currentItem(): NewThreadTargetItem | null {
    const filtered = this.getTargetItems();
    return filtered.find((it) => it.key === this.selectedProjKey) || filtered[0] || null;
  }

  /**
   * Hosts the launch can target: the selected project's bindings when it lives on more than one
   * machine, or every known machine for a scratch thread. Empty when there is nothing to choose.
   */
  getHostOptions(item = this.currentItem()): HostOption[] {
    if (!item) return [];
    let all: HostOption[] = [];
    if (!(this.isScratch || item.isScratch)) {
      const bindings = item.bindings || [];
      if (bindings.length < 2) return [];
      all = bindings.map((bd) => ({
        id: `nt-bd-${bd.bindingKey}`,
        label: formatBindingLabel(bd, bindings),
        online: getMachineHealth(bd.machine).online,
        selected: bd.bindingKey === this.selectedBindingKey,
        pick: (cx: KeepCx) => this.applyBindingForProject(item.key, bd, cx),
      }));
    } else {
      const opts = getMachineOptions();
      if (opts.length < 2) return [];
      all = opts.map((m) => ({
        id: `nt-m-${m.name || "local"}`,
        label: formatHostLabel(m.name),
        online: getMachineHealth(m.name).online,
        selected: (this.machine ?? null) === (m.name ?? null),
        pick: (cx: KeepCx) => this.selectMachine(m.name, cx),
      }));
    }
    const q = this.hostQuery.trim().toLowerCase();
    return q ? all.filter((o) => o.label.toLowerCase().includes(q) || o.id.toLowerCase().includes(q)) : all;
  }

  private dismissHostPicker(): void {
    if (!this.showMachines) return;
    this.showMachines = false;
    setInputFocusTracked(this.hostInput, false);
    setInputFocusTracked(this.searchInput, true);
    this.searchInput?.focus();
  }

  private hostPickerActive(available?: boolean): boolean {
    if (!this.showMachines) return false;
    if (available === undefined) {
      const item = this.currentItem();
      available = Boolean(
        item && (this.isScratch || item.isScratch ? getMachineOptions().length > 1 : (item.bindings?.length ?? 0) > 1)
      );
    }
    if (!available) this.dismissHostPicker();
    return this.showMachines;
  }

  private openHostPicker(cx: Context): void {
    this.closeOtherPopups("host");
    this.showMachines = true;
    this.hostQuery = "";
    this.hostInput.set_value("");
    this.hostCursor = Math.max(
      0,
      this.getHostOptions().findIndex((o) => o.selected)
    );
    this.hostPopScroll?.scroll_to_item(this.hostCursor);
    setInputFocusTracked(this.searchInput, false);
    setInputFocusTracked(this.branchInput, false);
    setInputFocusTracked(this.hostInput, true);
    this.hostInput.focus();
    this.startPickerReveal();
    cx.notify();
  }

  private pickHost(idx: number, cx: KeepCx | Context | null): void {
    const opt = this.getHostOptions()[idx];
    if (!opt) return;
    this.dismissHostPicker();
    this.error = null;
    opt.pick((cx || this._scope) as KeepCx);
  }

  hostKey(key: string, cx: KeepCx | Context | null): boolean {
    return this.listKey(key, cx, {
      count: this.getHostOptions().length,
      cursor: this.hostCursor,
      scroll: this.hostPopScroll,
      move: (i) => {
        this.hostCursor = i;
      },
      pick: (i) => this.pickHost(i, cx),
      close: () => this.dismissHostPicker(),
    });
  }

  /** Branch names matching the branch field, deduped (local before remote), for the inline suggestions. */
  getBranchSuggestions(): Array<{ name: string; remote: boolean }> {
    const q = (this.branchInput?.value() || "").trim().toLowerCase();
    const seen = new Set<string>();
    const out: Array<{ name: string; remote: boolean }> = [];
    for (const b of Array.isArray(this.branches) ? this.branches : []) {
      const name = String(b?.name || "").trim();
      if (!name || name === "HEAD" || seen.has(name)) continue;
      if (q && !name.toLowerCase().includes(q)) continue;
      seen.add(name);
      out.push({ name, remote: b?.kind === "remote" || Boolean(b?.remote) });
      if (out.length > BRANCH_RESULTS) break;
    }
    return out;
  }

  /** Suggestions show only while the branch field is being edited and something matches. */
  private branchSuggestActive(visible?: boolean): boolean {
    if (!this.branchSuggestOpen) return false;
    if (!(visible ?? this.worktreeControlsVisible()) || !isInputFocused(this.branchInput)) {
      this.branchSuggestOpen = false;
      return false;
    }
    return this.getBranchSuggestions().length > 0;
  }

  private pickBranch(idx: number, cx: KeepCx | Context | null): void {
    const sg = this.getBranchSuggestions()[idx];
    if (!sg) return;
    this.lastBranchCommit = sg.name;
    this.branchSuggestOpen = false;
    this.branchCursor = -1;
    this.error = null;
    this.branchInput.set_value(sg.name);
    setInputFocusTracked(this.searchInput, false);
    setInputFocusTracked(this.branchInput, true);
    this.branchInput.focus();
    cx?.notify?.();
  }

  /** Enter with no highlighted row only closes the list: a half-typed name never launches by accident. */
  branchKey(key: string, cx: KeepCx | Context | null): boolean {
    return this.listKey(key, cx, {
      count: Math.min(BRANCH_RESULTS, this.getBranchSuggestions().length),
      cursor: this.branchCursor,
      scroll: this.branchPopScroll,
      move: (i) => {
        this.branchCursor = i;
      },
      pick: (i) => this.pickBranch(i, cx),
      close: () => {
        this.branchSuggestOpen = false;
        this.branchCursor = -1;
      },
    });
  }

  private pickAgent(id: string, cx: Context): void {
    if (this.showAgents) {
      this.closeAgents(cx, id);
      return;
    }
    this.agent = id;
    cx.notify();
  }

  /** Fade a freshly opened picker in; skipped under `herdr-app check` where no frame follows. */
  private startPickerReveal(): void {
    this.cancelPickerReveal?.();
    this.cancelPickerReveal = undefined;
    this.pickerOpening = !checking();
    if (this.pickerOpening) {
      this.cancelPickerReveal = this._scope?.after(16, () => {
        this.pickerOpening = false;
        this.cancelPickerReveal = undefined;
        this._scope?.notify();
      });
    }
  }

  private baseDefaultRef(): string | null {
    if (!this.defaultBranch) return null;
    return (
      this.branches.find((b) => b.kind === "remote" && b.name === this.defaultBranch)?.ref ||
      `refs/remotes/${this.defaultBranch}`
    );
  }

  activeBaseValue(): string {
    return this.baseRef || this.baseDefaultRef() || this.defaultBranch || "HEAD";
  }

  getBaseOptions(): Array<{ id: string; value: string; label: string }> {
    const nameCounts = new Map<string, number>();
    for (const b of this.branches) {
      const n = String(b?.name || "");
      if (n) nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    }
    const defRef = this.baseDefaultRef();
    const all = [
      ...(this.defaultBranch && defRef ? [{ id: this.defaultBranch, value: defRef, label: this.defaultBranch }] : []),
      { id: "HEAD", value: "HEAD", label: "HEAD" },
      ...this.branches
        .filter((b) => {
          const n = String(b?.name || "");
          if (!n || n === "HEAD") return false;
          return !(this.defaultBranch && n === this.defaultBranch && b.kind === "remote");
        })
        .map((b) => {
          const n = String(b?.name || "");
          const collides = (nameCounts.get(n) || 0) > 1;
          return {
            id: collides ? `${b.kind === "local" ? "local:" : "remote:"}${n}` : n,
            value: String(b?.ref || n),
            label: collides ? `${n} (${b.kind === "local" ? "local" : "remote"})` : n,
          };
        }),
    ];
    const q = (this.baseInput?.value() || "").trim().toLowerCase();
    return q ? all.filter((o) => o.label.toLowerCase().includes(q)) : all;
  }

  private openBasePicker(cx: Context): void {
    this.closeOtherPopups("base");
    this.showBasePicker = true;
    this.baseQuery = "";
    this.baseInput.set_value("");
    const active = this.activeBaseValue();
    const opts = this.getBaseOptions();
    const current = opts.findIndex((o) => o.value === active || o.label === active);
    this.baseCursor = current >= 0 && current < BRANCH_RESULTS ? current : 0;
    this.basePopScroll?.scroll_to_item(this.baseCursor);
    setInputFocusTracked(this.searchInput, false);
    setInputFocusTracked(this.branchInput, false);
    setInputFocusTracked(this.baseInput, true);
    this.baseInput.focus();
    this.startPickerReveal();
    cx.notify();
  }

  private closeBasePicker(cx: KeepCx | Context | null): void {
    this.showBasePicker = false;
    setInputFocusTracked(this.baseInput, false);
    setInputFocusTracked(this.branchInput, true);
    this.branchInput.focus();
    cx?.notify?.();
  }

  private pickBase(idx: number, cx: KeepCx | Context | null): void {
    const opt = this.getBaseOptions()[idx];
    if (!opt) return;
    this.baseRef = opt.value;
    this.error = null;
    this.closeBasePicker(cx);
  }

  /** Keyboard while the base picker owns focus. Enter with no match keeps the picker open. */
  baseKey(key: string, cx: KeepCx | Context | null): boolean {
    const count = Math.min(BRANCH_RESULTS, this.getBaseOptions().length);
    if (key === "enter" && count === 0) {
      this.enterCommitted = true;
      return true;
    }
    return this.listKey(key, cx, {
      count,
      cursor: this.baseCursor,
      scroll: this.basePopScroll,
      move: (i) => {
        this.baseCursor = i;
      },
      pick: (i) => this.pickBase(i, cx),
      close: () => this.closeBasePicker(null),
    });
  }

  cycleAgent(dir = 1): void {
    const { allAvailable } = this.getLauncherAgentBuckets();
    if (allAvailable.length === 0) return;
    const idx = allAvailable.indexOf(this.agent);
    const cur = idx === -1 ? 0 : idx;
    const next = (cur + dir + allAvailable.length) % allAvailable.length;
    this.agent = allAvailable[next];
  }

  private clearSearch(cx: Context): void {
    this.query = "";
    this.error = null;
    this.searchInput.set_value("");
    this.ensureValidSelection(cx);
    this.searchInput.focus();
    cx.notify();
  }

  private openAgents(cx: Context): void {
    this.closeOtherPopups("agents");
    this.showAgents = true;
    this.agentCursor = this.agent;
    this.showMoreAgents = this.getLauncherAgentBuckets().more.some((entry) => entry.id === this.agent);
    // Keep Enter and arrows out of the text field while the picker owns the keyboard.
    this.handle.focus();
    this.startPickerReveal();
    cx.notify();
  }

  private closeAgents(cx: Context, choice?: string): void {
    this.cancelPickerReveal?.();
    this.cancelPickerReveal = undefined;
    this.showAgents = this.showMoreAgents = false;
    if (choice) this.agent = choice;
    this.searchInput.focus();
    cx.notify();
  }

  private agentKey(key: string, shift: boolean, cx: Context): void {
    const { pinned, more } = this.getLauncherAgentBuckets();
    const rows = pinned.map((a) => a.id);
    if (more.length) {
      rows.push("more");
      if (this.showMoreAgents) rows.push(...more.map((a) => a.id));
    }
    rows.push("shell");
    const current = Math.max(0, rows.indexOf(this.agentCursor));
    if (key === "escape") {
      this.closeAgents(cx);
      return;
    }
    if (key === "enter" || key === "space" || key === " ") {
      if (rows[current] === "more") {
        this.showMoreAgents = !this.showMoreAgents;
        cx.notify();
      } else this.closeAgents(cx, rows[current]);
      return;
    }
    const direction =
      key === "tab"
        ? shift
          ? -1
          : 1
        : key === "down" || key === "arrowdown"
          ? 1
          : key === "up" || key === "arrowup"
            ? -1
            : 0;
    if (!direction && key !== "home" && key !== "end") return;
    const next =
      key === "home" ? 0 : key === "end" ? rows.length - 1 : (current + direction + rows.length) % rows.length;
    this.agentCursor = rows[next];
    if (this.agentCursor !== "shell") this.agentPopScroll?.scroll_to_item(next);
    cx.notify();
  }

  triggerSubmit(cx: KeepCx | null = null): void {
    if (
      this.enterCommitted ||
      this.showAgents ||
      this.basePickerActive() ||
      this.hostPickerActive() ||
      this.branchSuggestActive() ||
      this._submitting ||
      this._closed
    )
      return;
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      cx?.notify?.();
      return;
    }
    if (this._scope) {
      this._scope.spawn((c2) => this.submit(c2));
    } else {
      this.submit(cx);
    }
  }

  async submit(cx: KeepCx | null = null): Promise<void> {
    if (this._submitting || !isKeepLayoutActive()) {
      if (!isKeepLayoutActive()) {
        this._keepLayoutRequired = true;
        cx?.notify?.();
      }
      return;
    }
    const filtered = this.getTargetItems();
    if (filtered.length === 0) return;
    const matched = filtered.find((it) => it.key === this.selectedProjKey) || filtered[0];
    this._submitting = true;
    this.error = null;
    cx?.notify?.();

    const isScr = Boolean(matched?.isScratch);
    const activeBinding =
      !isScr && matched?.bindings
        ? matched.bindings.find((b) => b.bindingKey === this.selectedBindingKey) ||
          getDefaultOnlineBinding({ projectId: matched.key, bindings: matched.bindings } as any)
        : null;
    const effMachine = isScr
      ? this.machine
      : activeBinding
        ? activeBinding.machine
        : (matched?.machine ?? this.machine);
    const effFolder = isScr ? "" : activeBinding?.folder || matched?.folder || this.folder;
    const effSpaceId = isScr ? null : this.spaceId || activeBinding?.spaceIds?.[0] || matched?.spaceIds?.[0] || null;
    const targetHealth = getMachineHealth(effMachine);
    if (!targetHealth.online) {
      this._submitting = false;
      this.error =
        targetHealth.state === "needs_login"
          ? t("projectHome.needsLoginNotice", { host: formatHostLabel(effMachine) })
          : targetHealth.state === "not_installed"
            ? t("projectHome.notInstalledNotice", { host: formatHostLabel(effMachine) })
            : targetHealth.state === "mismatch"
              ? t("projectHome.mismatchNotice", { host: formatHostLabel(effMachine) })
              : t("projectHome.offlineMachineNotice", { host: formatHostLabel(effMachine) });
      cx?.notify?.();
      return;
    }
    const ov = this.liveProps().overlay;
    try {
      const buckets = this.getLauncherAgentBuckets();
      const selectedEntry = buckets.installed.find((e) => e.id === this.agent) || null;
      const launchAgentKind =
        this.agent === "shell" || selectedEntry
          ? this.agent
          : !this.agentsProbed
            ? this.agent
            : buckets.pinned[0]?.id || buckets.installed[0]?.id || "shell";
      const launchAgentEntry = buckets.installed.find((e) => e.id === launchAgentKind) || null;
      const res = await createNewThread({
        projectSpaceId: effSpaceId,
        projectName: isScr ? "No project" : matched?.name || null,
        machine: effMachine,
        folder: effFolder,
        name: "",
        worktreeMode: !isScr && this.isGit ? this.worktreeMode : "local",
        branchName: this.branchInput.value().trim(),
        baseRef: !isScr && this.isGit && this.worktreeMode === "worktree" ? this.baseRef : null,
        agentKind: launchAgentKind,
        customArgv: launchAgentEntry?.run || null,
        isScratch: isScr,
        shouldDispatch: () => !this._closed && isKeepLayoutActive(),
      });
      if (res?.aborted) {
        if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
        return;
      }
      if (res && res.ok === false) {
        this.error = res.error || t("daemon.offline");
        return;
      }
      safeCloseOverlay(ov ?? this.liveProps().overlay);
    } catch (err: any) {
      this.error = err?.message || t("daemon.offline");
    } finally {
      this._submitting = false;
      if (!this._closed) cx?.notify?.();
    }
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      this.liveProps();
      const c = C();
      const showFavicons = getSettings().showRepoFavicons !== false;
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "nt-keep-required",
          title: t("palette.newThread"),
          focusHandle: this.handle,
          onClose: () => safeCloseOverlay(this.liveProps().overlay),
        });
      }
      setQaScopeMeta(this._scope, { busy: Boolean(this._submitting || this.branchesLoading) });
      const st = getState();
      this.enterCommitted = false;
      const filtered = this.getTargetItems();
      // Content need (every project row plus "Add project") is frozen per opening so filtering never
      // moves Start. The window cap is re-read each frame: at least LAUNCH_MIN_H, at most 75% of the
      // window, never past its edge, so a resize with the launcher open refits it.
      this.launchNeed ||= UI.dlgHeadH + 1 + 2 * UI.dlgFootH + 8 + (filtered.length + 1) * UI.btnSmH;
      {
        // Window viewport in window pixels (same source as keep-settings' settingsViewport).
        const host = globalThis as { window?: { viewport_size?: () => { width: number; height: number } } };
        const winH = Number(host.window?.viewport_size?.()?.height || 0) / hostZoom();
        const need = this.launchNeed;
        const h =
          winH > 0
            ? Math.min(Math.max(LAUNCH_MIN_H, Math.min(need, winH * 0.75)), winH - 48)
            : Math.min(LAUNCH_MAX_H, Math.max(LAUNCH_MIN_H, need));
        this.launchHeight = Math.max(200, Math.floor(h));
      }
      const noMatches = filtered.length === 0;
      const machineOpts = getMachineOptions();
      const agentBuckets = this.getLauncherAgentBuckets();
      const quickAgents = this.getQuickAgents(agentBuckets);
      const quickKbdById = new Map(quickAgents.map((a, i) => [String(a.id), formatStroke(`secondary-${i + 1}`)]));
      const agentInQuick = quickKbdById.has(this.agent);
      const selectedAgentEntry = agentBuckets.installed.find((e) => e.id === this.agent) || null;
      const shellFallback = {
        id: "shell",
        name: t("newThread.shell"),
        icon: I("terminal"),
        tint: true,
        color: c.muted,
      };
      const curDef =
        this.agent === "shell"
          ? shellFallback
          : selectedAgentEntry ||
            (this.agentsProbed
              ? agentBuckets.pinned[0] || agentBuckets.installed[0] || shellFallback
              : AGENT_DEFS[this.agent] || shellFallback);
      const selectedItem = !noMatches ? filtered.find((it) => it.key === this.selectedProjKey) || filtered[0] : null;
      const isScratch = Boolean(this.isScratch || selectedItem?.isScratch);
      const worktreeAllowed = Boolean(!noMatches && !isScratch && this.isGit);
      const activeWorktreeMode = worktreeAllowed ? this.worktreeMode : "local";
      const worktreeVisible = !noMatches && worktreeAllowed && activeWorktreeMode === "worktree";
      const hasHosts = Boolean(
        selectedItem && (isScratch ? machineOpts.length > 1 : (selectedItem.bindings?.length ?? 0) > 1)
      );
      const hostActive = this.hostPickerActive(hasHosts);
      const baseActive = this.basePickerActive(worktreeVisible);
      const branchSuggest = this.branchSuggestActive(worktreeVisible);
      const worktreeDisabledReason = isScratch ? t("newThread.scratchHint") : t("newThread.modeLocal");
      const targetPath = !isScratch ? this.folder || selectedItem?.folder || selectedItem?.root || "" : "";
      const curGi =
        !isScratch && targetPath
          ? st.gitCache?.[locKey(this.machine ?? null, targetPath)] || st.gitCache?.[targetPath] || null
          : null;

      return zedDialogFrame(c, {
        id: "keep-new-thread-card",
        width: 520,
        captureEscape: Boolean(this.query || this.showAgents || baseActive || hostActive || branchSuggest),
        height: this.launchHeight,
        onClose: () => safeCloseOverlay(this.liveProps().overlay),
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          const quickIdx = this.quickAgentIndex(nk);
          if (quickIdx >= 0 && quickAgents[quickIdx]) {
            c2.stop_propagation();
            this.pickAgent(String(quickAgents[quickIdx].id), c2);
            return;
          }
          if (this.showAgents && nk.unmodified) {
            c2.stop_propagation();
            this.agentKey(nk.key, nk.shift, c2);
            return;
          }
          if (nk.unmodified && this.basePickerActive()) {
            if (this.baseKey(nk.key, c2)) c2.stop_propagation();
            return;
          }
          if (nk.unmodified && this.hostPickerActive()) {
            if (this.hostKey(nk.key, c2)) c2.stop_propagation();
            return;
          }
          if (nk.unmodified && this.branchSuggestActive()) {
            if (this.branchKey(nk.key, c2)) c2.stop_propagation();
            return;
          }
          const inBranchField = activeWorktreeMode === "worktree" && anyInputFocused([this.branchInput], c2);
          if (inBranchField && nk.unmodified && (nk.key === "down" || nk.key === "arrowdown")) {
            // ↓ in the branch field opens its suggestions on the first row instead of moving projects.
            c2.stop_propagation();
            if (this.getBranchSuggestions().length > 0) {
              this.closeOtherPopups("branch");
              this.branchSuggestOpen = true;
              this.branchCursor = 0;
              this.branchPopScroll?.scroll_to_item(0);
              this.startPickerReveal();
              c2.notify();
            }
            return;
          }
          if (nk.key === "escape" && nk.unmodified) {
            c2?.stop_propagation?.();
            if (this.query.length > 0) {
              this.clearSearch(c2);
            } else {
              safeCloseOverlay(this.liveProps().overlay);
            }
          } else if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified && filtered.length > 0) {
            c2?.stop_propagation?.();
            const idx = Math.max(
              0,
              filtered.findIndex((it) => it.key === this.selectedProjKey)
            );
            const next = (idx + 1) % filtered.length;
            this.selectItem(filtered[next], c2);
          } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified && filtered.length > 0) {
            if (inBranchField) return;
            c2?.stop_propagation?.();
            const idx = Math.max(
              0,
              filtered.findIndex((it) => it.key === this.selectedProjKey)
            );
            const prev = (idx - 1 + filtered.length) % filtered.length;
            this.selectItem(filtered[prev], c2);
          } else if (nk.key === "tab" && !nk.hasModifier) {
            c2?.stop_propagation?.();
            this.cycleAgent(nk.shift ? -1 : 1);
            c2.notify();
          } else if (nk.key === "enter" && nk.unmodified) {
            c2?.stop_propagation?.();
            this.triggerSubmit(c2);
          }
        },
        // Measured so band pickers size to the real body after maxH or a window resize shrinks the card.
        child: measureHeight(div().id("nt-body"), this.sizes, "body", () => this._closed)
          .relative()
          .size_full()
          .bg(c.popover)
          .overflow_hidden()
          .child(
            v_flex()
              .size_full()
              .child(
                h_flex()
                  .w_full()
                  .h(UI.dlgHeadH)
                  .flex_none()
                  .items_stretch()
                  .child(
                    zedInputBar(c, {
                      id: "nt-search-bar",
                      input: this.searchInput,
                      cx,
                      h: UI.dlgHeadH,
                      flex: true,
                      flush: true,
                      textSize: UI.fsBody,
                      leading: h_flex()
                        .flex_none()
                        .w(UI.dlgHeadH)
                        .h_full()
                        .items_center()
                        .justify_center()
                        .child(svg(I("search")).w(UI.icon).h(UI.icon).text_color(c.muted)),
                    })
                  )
                  .when(this.query.length > 0, (el) =>
                    el.child(
                      zedIconBtn(c, {
                        id: "nt-search-clear",
                        icon: "x",
                        tip: t("browser.clearFilterTip"),
                        flush: true,
                        size: UI.dlgHeadH,
                        iconSize: 12,
                        onClick: (_e, c2) => this.clearSearch(c2),
                      })
                    )
                  )
                  .child(
                    zedIconBtn(c, {
                      id: "nt-close",
                      icon: "x",
                      tip: t("common.close"),
                      flush: true,
                      size: UI.dlgHeadH,
                      iconSize: 14,
                      onClick: () => safeCloseOverlay(this.liveProps().overlay),
                    })
                  )
              )
              .child(div().w_full().flex_none().border_b(1).border_color(c.border))
              .child(
                zedScrollRegion(
                  v_flex()
                    .flex_1()
                    .min_h(0)
                    .overflow_y_scrollbar()
                    .bg(c.popover)
                    .when(filtered.length === 0, (el) =>
                      el.child(
                        div()
                          .px(12)
                          .py(14)
                          .text_size(UI.fsControl)
                          .text_color(c.dim)
                          .child(t("newThread.noMatches", { q: this.query }))
                      )
                    )
                    .children(
                      filtered.map((item) => {
                        const on = this.selectedProjKey === item.key;
                        const rowId = item.isScratch ? "nt-no-project" : `nt-pr-${item.key}`;
                        const activeItemBinding =
                          !item.isScratch && item.bindings
                            ? (on ? item.bindings.find((b) => b.bindingKey === this.selectedBindingKey) : null) ||
                              getDefaultOnlineBinding({ projectId: item.key, bindings: item.bindings } as any) ||
                              item.bindings[0]
                            : null;
                        const rowMachine = activeItemBinding ? activeItemBinding.machine : item.machine;
                        const rowFolder = activeItemBinding?.folder || item.folder;
                        const rowRoot = activeItemBinding?.root || item.root;
                        const gi =
                          !item.isScratch && rowFolder
                            ? st.gitCache?.[locKey(rowMachine ?? null, rowFolder)] ||
                              st.gitCache?.[rowFolder] ||
                              (rowRoot
                                ? st.gitCache?.[locKey(rowMachine ?? null, rowRoot)] || st.gitCache?.[rowRoot]
                                : null) ||
                              null
                            : null;
                        const branchTxt = gi?.isGit && gi?.branch ? gi.branch : null;
                        const multiHostEnv = machineOpts.length > 1;
                        const isMultiBindingRow = Boolean(!item.isScratch && item.bindings && item.bindings.length > 1);
                        const bindingHostsCount = isMultiBindingRow
                          ? new Set((item.bindings || []).map((b) => b.machine || "__local__")).size
                          : 1;
                        const hostLabel = isMultiBindingRow
                          ? formatBindingCountLabel(bindingHostsCount, item.bindings!.length)
                          : multiHostEnv && !item.isScratch
                            ? formatHostLabel(rowMachine, { namedLocal: false })
                            : null;
                        const label = item.isScratch ? t("common.noProject") : item.name;

                        return zedListRow(
                          h_flex()
                            .w_full()
                            .flex_none()
                            .h(UI.btnSmH)
                            .px(8)
                            .bg(on ? c.selected : "#00000000")
                            .items_center()
                            .justify_between()
                            .gap(8)
                            .hover((sh) => {
                              if (!on) sh.bg(c.hover);
                            })
                            .child(
                              h_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(8)
                                .items_center()
                                .child(
                                  renderProjectIcon(item.name, {
                                    isScratch: item.isScratch,
                                    size: 14,
                                    c,
                                    showFavicons,
                                    color: item.color,
                                    faviconPath: item.faviconPath,
                                    faviconMachine: item.faviconMachine ?? null,
                                    icon: item.icon || null,
                                    seed: item.repoIdentity || item.key || item.name,
                                  })
                                )
                                .child(
                                  flexTruncateText(label, {
                                    size: UI.fsControl,
                                    weight: "medium",
                                    color: c.fg,
                                  })
                                )
                            )
                            .child(
                              h_flex()
                                .flex_none()
                                .gap(6)
                                .items_center()
                                .when(Boolean(branchTxt), (e2) =>
                                  e2.child(
                                    flexTruncateText(branchTxt, {
                                      size: UI.fsMeta,
                                      color: c.dim,
                                      flex: false,
                                      maxW: 120,
                                    })
                                  )
                                )
                                .when(Boolean(hostLabel), (e2) =>
                                  e2.child(
                                    flexTruncateText(hostLabel, {
                                      size: UI.fsMeta,
                                      color: c.dim,
                                      flex: false,
                                      maxW: 96,
                                    })
                                  )
                                )
                                .when(item.isScratch, (e2) =>
                                  e2.child(zedPill(c, { label: t("newThread.scratchPill"), size: "xs" }))
                                )
                                // Permanent return-key slot keeps branch & machine tags aligned across active/inactive rows
                                .child(
                                  h_flex()
                                    .w(18)
                                    .flex_none()
                                    .items_center()
                                    .justify_center()
                                    .when(on, (e2) => e2.child(zedKbd(c, "↵")))
                                )
                            ),
                          {
                            id: rowId,
                            label,
                            selected: on,
                            onClick: (_e, c2) => this.selectItem(item, c2),
                            onDoubleClick: (_e, c2) => {
                              this.selectItem(item, c2);
                              this.triggerSubmit(c2);
                            },
                          }
                        );
                      })
                    )
                    .child(
                      zedInteractive(
                        h_flex()
                          .w_full()
                          .flex_none()
                          .h(UI.btnSmH)
                          .px(8)
                          .items_center()
                          .gap(8)
                          .hover((sh) => sh.bg(c.hover))
                          .child(svg(I("plus")).w(14).h(14).text_color(c.dim))
                          .child(
                            div()
                              .text_size(UI.fsControl)
                              .font_medium()
                              .text_color(c.muted)
                              .child(t("newThread.addProjectRow"))
                          ),
                        {
                          id: "nt-add-proj-link",
                          role: "button",
                          label: t("newThread.addProjectRow"),
                          onClick: () => {
                            safeCloseOverlay(this.liveProps().overlay);
                            openNewProjectDialog({});
                          },
                        }
                      )
                    ),
                  "nt-list",
                  this.listScroll,
                  { trackScroll: true }
                )
              )
              .child(
                v_flex()
                  .flex_none()
                  .w_full()
                  // Context band: where the thread runs. Mode stays mounted in every state (zero shift);
                  // the right side switches between host, base + branch, scratch machines, or path.
                  .child(
                    h_flex()
                      .id("nt-context-band")
                      .flex_none()
                      .w_full()
                      .h(UI.dlgFootH)
                      .px(8)
                      .gap(8)
                      .bg(c.raised)
                      .items_center()
                      .justify_between()
                      .child(
                        h_flex()
                          .id("nt-mode-slot")
                          .flex_none()
                          .when(!worktreeAllowed, (el) => el.tooltip(worktreeDisabledReason))
                          .child(
                            zedSeg(
                              c,
                              "nt-mode",
                              [
                                { value: "local", label: t("newThread.modeLocalShort") },
                                { value: "worktree", label: t("newThread.modeWorktreeShort") },
                              ],
                              activeWorktreeMode,
                              (mode, c2) => {
                                this.worktreeMode = mode;
                                if (!isScratch && this.folder) {
                                  setRememberedWorktreeMode(this.machine, this.folder, mode);
                                }
                                if (mode === "worktree") {
                                  setInputFocusTracked(this.branchInput, true);
                                  setInputFocusTracked(this.searchInput, false);
                                  this.branchInput.focus();
                                } else {
                                  this.dismissBasePicker();
                                  setInputFocusTracked(this.searchInput, true);
                                  setInputFocusTracked(this.branchInput, false);
                                  this.searchInput.focus();
                                }
                                c2.notify();
                              },
                              { enabled: worktreeAllowed, h: UI.btnSmH }
                            )
                          )
                      )
                      .when(noMatches, (el) =>
                        el.child(
                          zedBtn(c, {
                            id: "nt-reset-search",
                            label: t("common.clearSearch"),
                            size: "xs",
                            variant: "ghost",
                            onClick: (_e, c2) => this.clearSearch(c2),
                          })
                        )
                      )
                      // Host picker: project bindings or scratch machines, searchable and scrolling.
                      .when(hasHosts, (el) => {
                        const hostOnline = getMachineHealth(this.machine).online;
                        const hostLabel = formatHostLabel(this.machine);
                        return el.child(
                          div()
                            .relative()
                            .flex_none()
                            .child(
                              zedInteractive(
                                h_flex()
                                  .w(isScratch ? 160 : 112)
                                  .h(UI.btnSmH)
                                  .px(6)
                                  .gap(4)
                                  .items_center()
                                  .bg(hostActive ? c.selected : c.chrome)
                                  .hover((sh) => {
                                    if (!hostActive) sh.bg(c.hover);
                                  })
                                  .child(
                                    svg(I(this.machine ? "server" : "monitor"))
                                      .w(12)
                                      .h(12)
                                      .flex_none()
                                      .text_color(c.muted)
                                  )
                                  .child(
                                    flexTruncateText(hostLabel, {
                                      size: UI.fsMeta,
                                      weight: "medium",
                                      color: hostOnline ? c.fg : c.blocked,
                                    })
                                  )
                                  .child(
                                    svg(I(hostActive ? "chevron-up" : "chevron-down"))
                                      .w(10)
                                      .h(10)
                                      .flex_none()
                                      .text_color(c.dim)
                                  ),
                                {
                                  id: "nt-machine-toggle",
                                  role: "button",
                                  label: hostLabel,
                                  meta: { expanded: hostActive },
                                  onClick: (_e, c2) => {
                                    if (hostActive) this.dismissHostPicker();
                                    else this.openHostPicker(c2);
                                    c2.notify();
                                  },
                                }
                              )
                            )
                            .when(hostActive, (e2) => {
                              const opts = this.getHostOptions(selectedItem);
                              const cursor = Math.min(this.hostCursor, opts.length - 1);
                              const rows = opts.map((o, i) =>
                                this.pickRow(c, {
                                  id: o.id,
                                  label: o.label,
                                  hot: i === cursor,
                                  selected: o.selected,
                                  color: o.online ? null : c.dim,
                                  note: o.online ? null : t("projectHome.offline"),
                                  onClick: (_ev, c3) => this.pickHost(i, c3),
                                })
                              );
                              // Anchored to the toggle (bottom 100%); width keeps it inside the 520 card.
                              return e2.child(
                                div()
                                  .absolute()
                                  .left(0)
                                  .bottom("100%")
                                  .pb(4)
                                  .id("nt-machine-reveal")
                                  .opacity(this.pickerOpening ? 0.4 : 1)
                                  .transition("opacity", { duration: 120, easing: "ease-out" })
                                  .child(
                                    zedFloatCard(c, {
                                      id: "nt-machine-popover",
                                      width: 240,
                                      radius: 0,
                                      bg: c.popover,
                                      elevation: "popup",
                                      child: v_flex()
                                        .w_full()
                                        .child(this.pickFilter(c, cx, this.hostInput, "nt-machine-filter"))
                                        .child(
                                          v_flex()
                                            .w_full()
                                            .py(4)
                                            .child(
                                              this.pickListBody(c, rows, {
                                                maxRows: this.pickRows(true),
                                                scrollId: "nt-machine-pop-scroll",
                                                scroll: this.hostPopScroll,
                                                empty: t("newThread.hostNoMatches"),
                                              })
                                            )
                                        ),
                                    })
                                  )
                              );
                            })
                        );
                      })
                      .when(worktreeVisible, (el) => {
                        const baseLabel = this.baseRef
                          ? this.baseRef.replace(/^refs\/(?:remotes|heads)\//, "")
                          : this.defaultBranch || "HEAD";
                        return (
                          el
                            .child(
                              div()
                                .relative()
                                .flex_none()
                                .child(
                                  zedInteractive(
                                    h_flex()
                                      .h(UI.btnSmH)
                                      .px(6)
                                      .gap(4)
                                      .items_center()
                                      .bg(this.showBasePicker ? c.selected : c.chrome)
                                      .hover((sh) => {
                                        if (!this.showBasePicker) sh.bg(c.hover);
                                      })
                                      .child(
                                        div().text_size(UI.fsMeta).text_color(c.dim).child(t("newThread.baseFrom"))
                                      )
                                      .child(
                                        flexTruncateText(baseLabel, {
                                          size: UI.fsMeta,
                                          weight: "medium",
                                          color: c.fg,
                                          flex: false,
                                          maxW: 96,
                                        })
                                      )
                                      .child(
                                        svg(I(this.showBasePicker ? "chevron-up" : "chevron-down"))
                                          .w(10)
                                          .h(10)
                                          .flex_none()
                                          .text_color(c.dim)
                                      ),
                                    {
                                      id: "nt-base-toggle",
                                      role: "button",
                                      label: baseLabel,
                                      meta: { expanded: this.showBasePicker },
                                      onClick: (_e, c2) => {
                                        if (this.showBasePicker) this.closeBasePicker(c2);
                                        else this.openBasePicker(c2);
                                      },
                                    }
                                  )
                                )
                                .when(baseActive, (e2) => {
                                  const opts = this.getBaseOptions();
                                  const activeVal = this.activeBaseValue();
                                  const cursor = Math.min(this.baseCursor, Math.max(0, opts.length - 1));
                                  const rows = opts.slice(0, BRANCH_RESULTS).map((optR, rIdx) =>
                                    this.pickRow(c, {
                                      id: `nt-br-${optR.id}`,
                                      label: optR.label,
                                      hot: rIdx === cursor,
                                      selected: activeVal === optR.value || activeVal === optR.label,
                                      onClick: (_ev, c2) => this.pickBase(rIdx, c2),
                                    })
                                  );
                                  return e2.child(
                                    div()
                                      .absolute()
                                      .left(0)
                                      .bottom("100%")
                                      .pb(4)
                                      .id("nt-base-reveal")
                                      .opacity(this.pickerOpening ? 0.4 : 1)
                                      .transition("opacity", { duration: 120, easing: "ease-out" })
                                      .child(
                                        zedFloatCard(c, {
                                          id: "nt-base-popover",
                                          width: 240,
                                          radius: 0,
                                          bg: c.popover,
                                          elevation: "popup",
                                          child: v_flex()
                                            .w_full()
                                            .child(this.pickFilter(c, cx, this.baseInput, "nt-base-filter"))
                                            .child(
                                              v_flex()
                                                .w_full()
                                                .py(4)
                                                .child(
                                                  this.pickListBody(c, rows, {
                                                    maxRows: this.pickRows(true),
                                                    scrollId: "nt-base-pop-scroll",
                                                    scroll: this.basePopScroll,
                                                    empty: t("newThread.baseNoMatches"),
                                                    more: opts.length > BRANCH_RESULTS,
                                                  })
                                                )
                                            ),
                                        })
                                      )
                                  );
                                })
                            )
                            // Branch name field; its suggestions open above it only while it is being edited.
                            .child(
                              div()
                                .relative()
                                .flex_1()
                                .min_w(0)
                                .child(
                                  zedInputField(c, this.branchInput, cx, {
                                    id: "nt-branch-input",
                                    flex: true,
                                    h: UI.btnSmH,
                                    px: 6,
                                    textSize: UI.fsSub,
                                  })
                                )
                                .when(branchSuggest, (e2) => {
                                  const sgs = this.getBranchSuggestions();
                                  const typed = this.branchInput.value().trim();
                                  const rows = sgs.slice(0, BRANCH_RESULTS).map((sg, i) =>
                                    this.pickRow(c, {
                                      id: `nt-branch-sg-${i}`,
                                      label: sg.name,
                                      hot: i === this.branchCursor,
                                      selected: sg.name === typed,
                                      color: sg.remote && i !== this.branchCursor ? c.accentText : null,
                                      onClick: (_ev, c2) => this.pickBranch(i, c2),
                                    })
                                  );
                                  // Right-anchored so it grows left and stays inside the card.
                                  return e2.child(
                                    div()
                                      .absolute()
                                      .right(0)
                                      .bottom("100%")
                                      .pb(4)
                                      .id("nt-branch-reveal")
                                      .opacity(this.pickerOpening ? 0.4 : 1)
                                      .transition("opacity", { duration: 120, easing: "ease-out" })
                                      .child(
                                        zedFloatCard(c, {
                                          id: "nt-branch-suggest",
                                          width: 240,
                                          radius: 0,
                                          bg: c.popover,
                                          elevation: "popup",
                                          child: v_flex()
                                            .w_full()
                                            .py(4)
                                            .child(
                                              this.pickListBody(c, rows, {
                                                maxRows: this.pickRows(false),
                                                scrollId: "nt-branch-pop-scroll",
                                                more: sgs.length > BRANCH_RESULTS,
                                                scroll: this.branchPopScroll,
                                                empty: "",
                                              })
                                            ),
                                        })
                                      )
                                  );
                                })
                            )
                        );
                      })
                      .when(!noMatches && !worktreeVisible, (el) =>
                        el
                          .child(
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .gap(6)
                              .items_center()
                              .child(
                                svg(I(isScratch ? "terminal" : worktreeAllowed ? "git-branch" : "folder"))
                                  .w(12)
                                  .h(12)
                                  .flex_none()
                                  .text_color(c.dim)
                              )
                              .child(
                                flexTruncateText(
                                  isScratch ? t("newThread.badgeScratch") : targetPath || selectedItem?.name || "",
                                  { size: UI.fsMeta, color: c.dim }
                                )
                              )
                          )
                          .when(!isScratch, (row) =>
                            row.child(
                              flexTruncateText(curGi?.branch || t("newThread.modeLocal"), {
                                size: UI.fsMeta,
                                color: c.dim,
                                flex: false,
                                maxW: 120,
                              })
                            )
                          )
                      )
                  )
                  .when(Boolean(this.error), (el) =>
                    el.child(
                      h_flex()
                        .flex_none()
                        .w_full()
                        .px(11)
                        .py(6)
                        .gap(6)
                        .bg(c.errorSurface)
                        .items_center()
                        .child(svg(I("alert-circle")).w(13).h(13).flex_none().text_color(c.error))
                        .child(div().flex_1().min_w(0).text_size(UI.fsSub).text_color(c.error).child(this.error!))
                    )
                  )
                  // Footer: one-click agent chips (⌘/Ctrl+1..3), "All agents" picker, primary Start.
                  .child(
                    h_flex()
                      .id("nt-footer")
                      .flex_none()
                      .w_full()
                      .h(UI.dlgFootH)
                      .border_t(1)
                      .border_color(c.border)
                      .pl(4)
                      .gap(8)
                      .items_center()
                      .child(
                        h_flex()
                          .id("nt-quick-agents")
                          .flex_1()
                          .min_w(0)
                          .h_full()
                          .gap(4)
                          .items_center()
                          .overflow_hidden()
                          .children(
                            quickAgents.map((def) => {
                              const id = String(def.id);
                              const on = this.agent === id;
                              // Equal-share chips: each grows to QUICK_CHIP_MAX_W, shrinks evenly, and bottoms
                              // out at icon-only (name truncates to nothing) so all chips stay clickable.
                              return zedTab(
                                h_flex()
                                  .flex_1()
                                  .min_w(QUICK_CHIP_MIN_W)
                                  .max_w(QUICK_CHIP_MAX_W)
                                  .h(UI.btnSmH)
                                  .px(8)
                                  .gap(6)
                                  .items_center()
                                  .overflow_hidden()
                                  .bg(on ? c.selected : "#00000000")
                                  .hover((sh) => {
                                    if (!on) sh.bg(c.hover);
                                  })
                                  .tooltip(t("newThread.quickAgentTip", { name: def.name, key: quickKbdById.get(id) }))
                                  .child(
                                    div()
                                      .flex_none()
                                      .child(renderAgentIcon(def, 14, { c }))
                                  )
                                  .child(
                                    flexTruncateText(def.name, {
                                      size: UI.fsControl,
                                      weight: on ? "semibold" : "medium",
                                      color: on ? c.fg : c.muted,
                                    })
                                  ),
                                {
                                  id: `nt-qk-${id}`,
                                  label: def.name,
                                  selected: on,
                                  onClick: (_e, c2) => this.pickAgent(id, c2),
                                }
                              );
                            })
                          )
                      )
                      // Overflow stays outside the shrinking chip row so it is always in view.
                      .child(
                        zedInteractive(
                          h_flex()
                            .flex_none()
                            .h(UI.btnSmH)
                            .px(6)
                            .gap(5)
                            .items_center()
                            .bg(this.showAgents || !agentInQuick ? c.selected : "#00000000")
                            .hover((sh) => {
                              if (!this.showAgents && agentInQuick) sh.bg(c.hover);
                            })
                            .tooltip(t("newThread.allAgents"))
                            .when(!agentInQuick, (e2) =>
                              e2
                                .child(
                                  div()
                                    .flex_none()
                                    .child(renderAgentIcon(curDef, 14, { c }))
                                )
                                .child(
                                  flexTruncateText(curDef.name, {
                                    size: UI.fsControl,
                                    weight: "semibold",
                                    color: c.fg,
                                    flex: false,
                                    maxW: 96,
                                  })
                                )
                            )
                            .when(agentInQuick, (e2) =>
                              e2.child(svg(I("more-horizontal")).w(UI.icon).h(UI.icon).text_color(c.muted))
                            )
                            .child(
                              svg(I(this.showAgents ? "chevron-up" : "chevron-down"))
                                .w(10)
                                .h(10)
                                .flex_none()
                                .text_color(c.dim)
                            ),
                          {
                            id: "nt-agent-toggle",
                            role: "button",
                            label: `${t("newThread.chooseAgent")} · ${curDef.name}`,
                            meta: { expanded: this.showAgents },
                            onClick: (_e, c2) => {
                              if (this.showAgents) this.closeAgents(c2);
                              else this.openAgents(c2);
                            },
                          }
                        )
                      )
                      .child(
                        zedBtn(c, {
                          id: "nt-start",
                          label: t("newThread.start"),
                          icon: "play",
                          kbd: "↵",
                          variant: "primary",
                          flush: true,
                          minW: 88,
                          disabled: noMatches || this._submitting || !getMachineHealth(this.machine).online,
                          onClick: (_e, c2) => {
                            // Start uses committed choices. Merely highlighting a suggestion never selects it.
                            this.closeOtherPopups();
                            this.triggerSubmit(c2);
                          },
                        })
                      )
                  )
              )
          )
          // Floating Agent Menu Popover (zero shift on parent layout, installed-only)
          .when(this.showAgents, (el) => {
            const { pinned: pinnedAgents, more: moreAgents } = agentBuckets;
            const shellDef = {
              id: "shell",
              name: t("newThread.shell"),
              icon: I("terminal"),
              tint: true,
              color: c.muted,
            };
            const renderAgentOption = (def: Record<string, any>, idx: number, kbdHint = "") => {
              const k = String(def.id);
              const on = this.agent === k;
              const focused = this.agentCursor === k;
              return zedListRow(
                h_flex()
                  .w_full()
                  .h(28)
                  .px(9)
                  .gap(7)
                  .items_center()
                  .justify_between()
                  .border_l(3)
                  .border_color(focused ? c.accent : "#00000000")
                  .bg(focused ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000")
                  .hover((sh) => {
                    if (!focused) sh.bg(c.hover);
                  })
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(6)
                      .items_center()
                      .child(renderAgentIcon(def, 14, { c }))
                      .child(
                        flexTruncateText(def.name, {
                          size: UI.fsControl,
                          weight: "medium",
                          color: on ? c.fg : c.muted,
                        })
                      )
                  )
                  .when(on, (e2) => e2.child(svg(I("check")).w(13).h(13).flex_none().text_color(c.accentText)))
                  .when(!on && Boolean(kbdHint), (e2) =>
                    e2.child(div().text_size(UI.fsMeta).text_color(c.dim).child(kbdHint))
                  ),
                {
                  id: `nt-ag-${k}`,
                  label: def.name,
                  selected: on,
                  onClick: (_e, c2) => this.closeAgents(c2, k),
                }
              );
            };
            const listRows: Element[] = [
              ...pinnedAgents.map((ag, idx) => renderAgentOption(ag, idx, quickKbdById.get(ag.id) || "")),
              ...(moreAgents.length > 0
                ? [
                    zedInteractive(
                      h_flex()
                        .w_full()
                        .h(UI.listRowH)
                        .px(9)
                        .bg(this.agentCursor === "more" ? c.selected : c.chrome)
                        .border_t(1)
                        .border_color(c.borderSubtle)
                        .items_center()
                        .justify_between()
                        .hover((sh) => sh.bg(c.hover))
                        .child(
                          div()
                            .text_size(UI.fsMeta)
                            .font_medium()
                            .text_color(c.muted)
                            .child(t("agents.moreCount", { count: moreAgents.length }))
                        )
                        .child(
                          svg(I(this.showMoreAgents ? "chevron-up" : "chevron-down"))
                            .w(11)
                            .h(11)
                            .flex_none()
                            .text_color(c.dim)
                        ),
                      {
                        id: "nt-ag-more-toggle",
                        role: "button",
                        label: t("agents.moreCount", { count: moreAgents.length }),
                        meta: { expanded: this.showMoreAgents },
                        onClick: (_e, c2) => {
                          this.agentCursor = "more";
                          this.showMoreAgents = !this.showMoreAgents;
                          c2.notify();
                        },
                      }
                    ),
                    ...(this.showMoreAgents
                      ? moreAgents.map((ag, idx) => renderAgentOption(ag, idx, quickKbdById.get(ag.id) || ""))
                      : []),
                  ]
                : []),
            ];
            const estRowCount =
              pinnedAgents.length + (moreAgents.length > 0 ? 1 + (this.showMoreAgents ? moreAgents.length : 0) : 0);
            const menuHeight = Math.min(
              260,
              measuredHeight(this.sizes, "body", this.launchHeight) - UI.dlgFootH - UI.listRowH - 24
            );
            const listBody =
              estRowCount * UI.listRowH > menuHeight
                ? zedScrollRegion(
                    v_flex().w_full().h(menuHeight).overflow_hidden().overflow_y_scrollbar().children(listRows),
                    "nt-agent-pop-scroll",
                    this.agentPopScroll,
                    { trackScroll: true }
                  )
                : v_flex().w_full().gap(0).children(listRows);

            return el
              .child(
                zedInteractive(div().absolute().top(0).left(0).size_full(), {
                  id: "nt-agent-backdrop",
                  role: "button",
                  label: t("common.close"),
                  cursorPointer: false,
                  onClick: (_e, c2) => this.closeAgents(c2),
                })
              )
              .child(
                div()
                  .absolute()
                  .right(10)
                  .id("nt-agent-reveal")
                  .bottom(UI.dlgFootH + 6)
                  .opacity(this.pickerOpening ? 0.4 : 1)
                  .transition("opacity", { duration: 120, easing: "ease-out" })
                  .child(
                    zedFloatCard(c, {
                      id: "nt-agent-popover",
                      width: 212,
                      radius: 0,
                      bg: c.popover,
                      elevation: "popup",
                      child: v_flex()
                        .w_full()
                        .py(3)
                        .gap(0)
                        .child(listBody)
                        .child(
                          div()
                            .w_full()
                            .when(listRows.length > 0, (el2) => el2.border_t(1).border_color(c.borderSubtle))
                            .child(renderAgentOption(shellDef, 0))
                        ),
                    })
                  )
              );
          }),
      });
    }, this._scope);
  }
}
