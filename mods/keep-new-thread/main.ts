import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, type InputState, Popup, ScrollHandle } from "gpui-base";
import { agents, spaces, focused, knownAgents, home, checking, panes, terminals } from "herdr";
import type { PaneInfo, SpaceInfo } from "herdr";
import {
  C,
  I,
  UI,
  AGENT_DEFS,
  MAX_PINNED_AGENTS,
  SCRATCH_PROJECT_KEY,
  machineIcon,
  shortFolder,
  zedNotice,
  getCachedMachineAgents,
  partitionMachineLauncherAgents,
  resolveMachineAgentCatalog,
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
  shellAgentDef,
  agentMenuKeys,
  splitLaunchAgents,
  renderLaunchBar,
  sharedChangesNote,
  checkoutBranchMark,
  LAUNCH_BAR_H,
  renderAgentMenu,
  launchDialogHeight,
  viewportHeight,
  listCursorIndex,
  measureHeight,
  measuredHeight,
  isMacPlatform,
  formatStroke,
  zedIconBtn,
  zedBtn,
  zedSearchBar,
  zedInputBar,
  zedVRule,
  zedInputField,
  zedMenuRow,
  zedMenuList,
  zedEmpty,
  zedPill,
  zedFloatCard,
  zedDialogFrame,
  createViewScope,
  bindPopupEscapeKey,
  normalizeKey,
  onInputChange,
  newTextInput,
  setInputFocusTracked,
  isInputFocused,
  anyInputFocused,
  flexTruncateText,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  t,
  zedInteractive,
  zedListRow,
  activeRowLook,
  zedScrollRegion,
  setQaScopeMeta,
  safeCloseOverlay,
  withFrameSnapshot,
  type UnifiedBinding,
  type UnifiedProject,
  overlayProps,
  lookupSessionView,
  resolveSessionView,
  isTabPendingDeletion,
  formatRelativeAge,
  renderThreadStatus,
  renderThreadRowStatus,
  renderAgentIcon,
  agentMeta,
  zedSectionHead,
  selectThread,
} from "../../src/keep_core.ts";
import type {
  AgentDef,
  KeepCx,
  NormalizedKey,
  ProjectMeta,
  ResolvedMachineAgent,
  ResolvedSession,
  SessionView,
  ThemePalette,
  ViewScope,
} from "../../src/keep_types.ts";

/** Width of the launch bar: the card less its border. */
const LAUNCH_BAR_W = UI.dialogW - 2;
/** The launch bar's surface under the list, with its top line. */
const CONTROLS_H = 1 + LAUNCH_BAR_H;
/** "Add project" under the list, with its top line: always in view, however long the list is. */
const ADD_ROW_H = 1 + UI.modalRowH;
/** Everything around the project rows: card border, search bar with its line, list padding, the add row, controls. */
const LAUNCH_CHROME_H = 2 + UI.modalBarH + 1 + UI.menuPadY + UI.listEndPad + ADD_ROW_H + CONTROLS_H;
/** The project list beside the preview of the selected project. */
const LIST_W = 236;
/** The preview's head: a large icon with the name and folder. */
const PREVIEW_HEAD_H = 62;
/** Threads the preview draws at first, and how many "Show more" adds: resolving one costs about 0.15 ms per frame. */
const PREVIEW_ROWS = 30;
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

/** The threads of a project, and how many of them wait for the user or work. */
/** A thread as stored: enough to count and order it. Only the rows on screen are resolved. */
type ThreadRef = {
  tab: any;
  space: SpaceInfo;
  session: SessionView | null;
  dormant: boolean;
  urgency: number;
  working: boolean;
  at: number;
};
type ProjectThreads = { rows: ThreadRef[]; waiting: number; working: number };

const isDormant = (v: ResolvedSession): boolean => Boolean(v.settled || v.snoozedActive);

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
  /** Set when a picker consumed Enter; blocks a duplicate submit for the same key press until next render. */
  private enterCommitted = false;
  private sizes: Record<string, number> = {};
  showMachines!: boolean;
  showBasePicker!: boolean;
  _agentProbeGen!: number;
  agentEntries!: ResolvedMachineAgent[];
  agentsProbed!: boolean;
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
  previewScroll!: ScrollHandle | null;
  previewLimit!: number;
  agentPopScroll!: ScrollHandle | null;
  /** Row count frozen at first render so filtering never resizes; the window cap is live. */
  private launchNeed = 0;
  private launchHeight = 0;
  basePopScroll!: ScrollHandle | null;
  hostPopScroll!: ScrollHandle | null;
  handle!: FocusHandle;

  private liveProps(initial?: Record<string, any> | null): Record<string, any> {
    return overlayProps(this, initial);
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
      this.previewScroll = null;
      this.agentPopScroll = null;
      this.basePopScroll = null;
      this.hostPopScroll = null;
      this._agentProbeGen = 0;
      this.agentEntries = [];
      this.agentsProbed = false;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this._scope.onCommand((cmd, c2) => {
      const pick = /^quick_agent_([1-9])$/.exec(cmd);
      const def = pick && this.getAgentSlots(this.getLauncherAgentBuckets())[Number(pick[1]) - 1];
      if (def) this.pickAgent(String(def.id), c2);
    });
    this.listScroll = ScrollHandle.new();
    this.previewScroll = ScrollHandle.new();
    this.previewLimit = PREVIEW_ROWS;
    this.agentPopScroll = ScrollHandle.new();
    this.basePopScroll = ScrollHandle.new();
    this.hostPopScroll = ScrollHandle.new();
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

    this.searchInput = newTextInput({ placeholder: t("newThread.searchPlaceholder") });
    onInputChange(this.searchInput, (_e, c2) => {
      this.query = this.searchInput.value();
      this.error = null;
      this.ensureValidSelection(c2);
      this.revealSelected();
      c2.notify();
    });
    this.searchInput.on("submit", (_e, c2) => this.triggerSubmit(c2));

    this.branchInput = newTextInput({ placeholder: t("newThread.branchPlaceholder") });
    onInputChange(this.branchInput, (_e, c2) => {
      this.error = null;
      c2?.notify?.();
    });
    this.branchInput.on("submit", (_e, c2) => this.triggerSubmit(c2));

    this.baseInput = newTextInput({ placeholder: t("newThread.baseFilterPlaceholder") });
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

    this.hostInput = newTextInput({ placeholder: t("newThread.hostFilterPlaceholder") });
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

  close(): void | Promise<void> {
    this._closed = true;
    const closing = this._scope?.close();
    this._scope = null;
    this.searchInput?.release();
    this.branchInput?.release();
    this.baseInput?.release();
    this.hostInput?.release();
    this.listScroll?.release();
    this.listScroll = null;
    this.previewScroll?.release();
    this.previewScroll = null;
    this.agentPopScroll?.release();
    this.agentPopScroll = null;
    this.basePopScroll?.release();
    this.basePopScroll = null;
    this.hostPopScroll?.release();
    this.hostPopScroll = null;
    this.handle?.release();
    return closing;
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
    const all = getUnifiedProjects();
    const isScratch = (up: UnifiedProject) => up.isScratch || up.projectId === SCRATCH_PROJECT_KEY;
    const unified = all.filter((up) => !isScratch(up));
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
      {
        key: SCRATCH_PROJECT_KEY,
        name: "No project",
        isScratch: true,
        machine: null,
        folder: "",
        spaceIds: all.filter(isScratch).flatMap((up) => up.spaceIds),
      },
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

  /** Scrolls the list just far enough to show the selected project. */
  private revealSelected(): void {
    const at = this.getTargetItems().findIndex((it) => it.key === this.selectedProjKey);
    if (at >= 0) this.listScroll?.scroll_to_item(at);
  }

  selectItem(
    item: NewThreadTargetItem | null | undefined,
    cx: KeepCx | null,
    { skipNotify = false }: { skipNotify?: boolean } = {}
  ): void {
    if (!item || item.key === this.selectedProjKey) return;
    this.previewScroll?.scroll_to_item(0);
    this.previewLimit = PREVIEW_ROWS;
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
   * Agents by shortcut number: the pinned ones in the order Settings shows. Before the first probe
   * the static catalog stands in, so the footer never renders empty.
   */
  getAgentSlots({ pinned, installed } = this.getLauncherAgentBuckets()): AgentDef[] {
    if (installed.length === 0 && !this.agentsProbed) return [AGENT_DEFS.claude, AGENT_DEFS.codex];
    return pinned;
  }

  /** What the launch bar shows as chips and what only its menu lists. */
  launchAgents(buckets = this.getLauncherAgentBuckets()): ReturnType<typeof splitLaunchAgents> {
    return splitLaunchAgents([...this.getAgentSlots(buckets), ...buckets.more], this.agent, LAUNCH_BAR_W);
  }

  /**
   * Index of the agent slot a key press targets, else -1. Exactly one of Ctrl (any platform) or
   * ⌘ (macOS) plus a bare digit; every other chord, including IME/editing Ctrl keys, falls through.
   */
  private agentSlotIndex(nk: NormalizedKey): number {
    const cmd = isMacPlatform() && nk.platform;
    if (cmd === nk.control || nk.alt || nk.shift || (nk.platform && !cmd)) return -1;
    if (!/^[1-9]$/.test(nk.key)) return -1;
    const n = Number(nk.key);
    return n <= MAX_PINNED_AGENTS ? n - 1 : -1;
  }

  /** Worktree mode moves the caret to the branch name, the current checkout back to the search. */
  private setMode(mode: "local" | "worktree", cx: Context): void {
    this.closeOtherPopups();
    this.worktreeMode = mode;
    if (this.folder) setRememberedWorktreeMode(this.machine, this.folder, mode);
    const worktree = mode === "worktree";
    setInputFocusTracked(this.branchInput, worktree);
    setInputFocusTracked(this.searchInput, !worktree);
    (worktree ? this.branchInput : this.searchInput).focus();
    cx.notify();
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
  private closeOtherPopups(keep?: "agents" | "base" | "host"): void {
    if (keep !== "base") this.dismissBasePicker();
    if (keep !== "host") this.dismissHostPicker();
    if (keep !== "agents" && this.showAgents) {
      this.cancelPickerReveal?.();
      this.cancelPickerReveal = undefined;
      this.showAgents = false;
    }
  }

  /**
   * Rows a band picker can show above the band before it must scroll: the measured launch body
   * minus the footer, the band and the picker's own filter row.
   */
  private pickRows(): number {
    const bodyH = measuredHeight(this.sizes, "body", this.launchHeight);
    const room = bodyH - CONTROLS_H - UI.inputH - 2 * UI.menuPadY;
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
    const next = listCursorIndex(key, p.cursor, p.count);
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
      return h_flex().px(UI.inset).h(UI.listRowH).items_center().text_size(UI.fsSub).text_color(c.muted).child(empty);
    }
    if (rows.length <= maxRows) return v_flex().w_full().children(rows);
    const list = zedScrollRegion(
      v_flex()
        .w_full()
        .h((maxRows - (more ? 1 : 0)) * UI.listRowH),
      scrollId,
      scroll,
      { trackScroll: true, bar: "fit", children: rows }
    );
    if (!more) return list;
    return v_flex()
      .w_full()
      .child(list)
      .child(
        h_flex()
          .h(UI.listRowH)
          .px(UI.inset)
          .items_center()
          .text_size(UI.fsSub)
          .text_color(c.muted)
          .child(t("newThread.narrowBranches", { n: BRANCH_RESULTS }))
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

  private pickAgent(id: string, cx: Context | AsyncContext): void {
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

  /** `ref` also names the row, for a base stored under its other name. `tag` stands beside the label. */
  getBaseOptions(): Array<{ id: string; value: string; label: string; ref: string; tag: string | null }> {
    const nameCounts = new Map<string, number>();
    for (const b of this.branches) {
      const n = String(b?.name || "");
      if (n) nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    }
    const defRef = this.baseDefaultRef();
    const head = this.branches.find((b) => b?.isCurrent);
    const all = [
      ...(this.defaultBranch && defRef
        ? [{ id: this.defaultBranch, value: defRef, label: this.defaultBranch, ref: this.defaultBranch, tag: null }]
        : []),
      {
        id: "HEAD",
        value: "HEAD",
        label: String(head?.name || "HEAD"),
        ref: String(head?.ref || "HEAD"),
        tag: head ? "HEAD" : null,
      },
      ...this.branches
        .filter((b) => {
          const n = String(b?.name || "");
          if (!n || n === "HEAD" || b.isCurrent) return false;
          return !(this.defaultBranch && n === this.defaultBranch && b.kind === "remote");
        })
        .map((b) => {
          const n = String(b?.name || "");
          const collides = (nameCounts.get(n) || 0) > 1;
          const label = collides ? `${n} (${b.kind === "local" ? "local" : "remote"})` : n;
          return {
            id: collides ? `${b.kind === "local" ? "local:" : "remote:"}${n}` : n,
            value: String(b?.ref || n),
            label,
            ref: label,
            tag: null,
          };
        }),
    ];
    const q = (this.baseInput?.value() || "").trim().toLowerCase();
    return q ? all.filter((o) => `${o.label} ${o.tag ?? ""}`.toLowerCase().includes(q)) : all;
  }

  private openBasePicker(cx: Context): void {
    this.closeOtherPopups("base");
    this.showBasePicker = true;
    this.baseQuery = "";
    this.baseInput.set_value("");
    const active = this.activeBaseValue();
    const opts = this.getBaseOptions();
    const current = opts.findIndex((o) => o.value === active || o.ref === active);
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
    this.revealSelected();
    this.searchInput.focus();
    cx.notify();
  }

  private openAgents(cx: Context): void {
    this.closeOtherPopups("agents");
    this.showAgents = true;
    const rows = agentMenuKeys(this.launchAgents().menu);
    this.agentCursor = rows.includes(this.agent) ? this.agent : rows[0];
    // Keep Enter and arrows out of the text field while the picker owns the keyboard.
    this.handle.focus();
    this.startPickerReveal();
    cx.notify();
  }

  private closeAgents(cx: Context, choice?: string): void {
    this.cancelPickerReveal?.();
    this.cancelPickerReveal = undefined;
    this.showAgents = false;
    if (choice) this.agent = choice;
    this.searchInput.focus();
    cx.notify();
  }

  private agentKey(key: string, shift: boolean, cx: Context): void {
    const rows = agentMenuKeys(this.launchAgents().menu);
    const current = Math.max(0, rows.indexOf(this.agentCursor));
    if (key === "escape") {
      this.closeAgents(cx);
      return;
    }
    if (key === "enter" || key === "space" || key === " ") {
      this.closeAgents(cx, rows[current]);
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
        // Local and scratch use the existing checkout: a name left in the hidden field is never sent.
        branchName: !isScr && this.isGit && this.worktreeMode === "worktree" ? this.branchInput.value().trim() : "",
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

  /** Threads by project: what waits for the user first, then the working ones, the recent, and the dormant. */
  private threadsByProject(items: NewThreadTargetItem[]): Map<string, ProjectThreads> {
    const owner = new Map<string, string>();
    for (const it of items) for (const id of it.spaceIds || []) owner.set(id, it.key);
    const { sessions } = getState();
    const out = new Map<string, ProjectThreads>();
    for (const space of spaces()) {
      const key = owner.get(space.id);
      if (!key) continue;
      let threads = out.get(key);
      if (!threads) {
        threads = { rows: [], waiting: 0, working: 0 };
        out.set(key, threads);
      }
      for (const tab of space.tabs || []) {
        const id = space.machine && !tab.id.includes("/") ? `${space.machine}/${tab.id}` : tab.id;
        if (isTabPendingDeletion(id)) continue;
        const session = lookupSessionView(sessions, id);
        const shelf = session?.shelf ?? (tab.settled ? "settled" : "active");
        if (shelf === "archived") continue;
        const dormant = shelf === "settled" || shelf === "snoozed";
        const attention = dormant ? null : session?.primaryAttention;
        const urgency = attention?.elevatesInActive ? attention.urgencyRank : 0;
        const working = !dormant && Boolean(session?.isWorkingEffective);
        threads.rows.push({ tab, space, session, dormant, urgency, working, at: session?.lastActivityAt || 0 });
        if (urgency > 0) threads.waiting++;
        else if (working) threads.working++;
      }
    }
    for (const { rows } of out.values()) {
      rows.sort(
        (a, b) =>
          Number(a.dormant) - Number(b.dormant) ||
          b.urgency - a.urgency ||
          Number(b.working) - Number(a.working) ||
          b.at - a.at
      );
    }
    return out;
  }

  private resolveThreads(c: ThemePalette, rows: ThreadRef[]): ResolvedSession[] {
    const st = getState();
    const settings = getSettings();
    const termMap = new Map(terminals().map((x) => [x.address, x]));
    const agentMap = new Map(agents().map((x) => [x.address, x]));
    const panesByTab = new Map<string, PaneInfo[]>();
    for (const p of panes()) {
      if (!p?.tab) continue;
      const list = panesByTab.get(p.tab);
      if (list) list.push(p);
      else panesByTab.set(p.tab, [p]);
    }
    return rows.map(({ tab, space, session }) =>
      resolveSessionView(tab, space, session, settings, st, panesByTab.get(tab.id) || [], termMap, agentMap, c)
    );
  }

  private itemIcon(c: ThemePalette, item: NewThreadTargetItem, size: number): Element {
    return renderProjectIcon(item.name, {
      isScratch: item.isScratch,
      size,
      c,
      showFavicons: getSettings().showRepoFavicons !== false,
      color: item.color,
      faviconPath: item.faviconPath,
      faviconMachine: item.faviconMachine ?? null,
      icon: item.icon || null,
      seed: item.repoIdentity || item.key || item.name,
    });
  }

  /** The checkout the launcher would use for this project. */
  private itemBinding(item: NewThreadTargetItem): UnifiedBinding | null {
    if (item.isScratch || !item.bindings) return null;
    const selected =
      item.key === this.selectedProjKey ? item.bindings.find((b) => b.bindingKey === this.selectedBindingKey) : null;
    return (
      selected ||
      getDefaultOnlineBinding({ projectId: item.key, bindings: item.bindings } as any) ||
      item.bindings[0] ||
      null
    );
  }

  /** The machines of a project; nothing when it is only on this computer. */
  private itemHost(item: NewThreadTargetItem): string | null {
    if (item.isScratch) return null;
    const bindings = item.bindings || [];
    if (bindings.length > 1) {
      return formatBindingCountLabel(new Set(bindings.map((b) => b.machine || "__local__")).size, bindings.length);
    }
    const machine = this.itemBinding(item)?.machine ?? item.machine;
    return machine ? formatHostLabel(machine, { namedLocal: false }) : null;
  }

  private renderProjectRow(c: ThemePalette, item: NewThreadTargetItem, threads: ProjectThreads | undefined): Element {
    const on = this.selectedProjKey === item.key;
    const label = item.isScratch ? t("common.noProject") : item.name;
    const host = this.itemHost(item);
    return zedListRow(
      h_flex()
        .w_full()
        .flex_none()
        .h(UI.modalRowH)
        .px(UI.inset)
        .gap(8)
        .items_center()
        .when(on, (el) => activeRowLook(c, el))
        .hover((sh) => {
          if (!on) sh.bg(c.hover);
        })
        .child(this.itemIcon(c, item, 14))
        .child(flexTruncateText(label, { size: UI.fsControl, color: c.fg }))
        .when(Boolean(host), (el) =>
          el.child(flexTruncateText(host, { size: UI.fsMeta, color: c.dim, flex: false, maxW: 72 }))
        )
        .when(Boolean(threads?.waiting), (el) =>
          el.child(zedPill(c, { label: String(threads!.waiting), icon: "alert-circle", tone: "blocked", size: "xs" }))
        )
        .when(Boolean(threads?.working), (el) =>
          el.child(renderThreadStatus(c, { icon: "spinner", color: c.working, label: String(threads!.working) }))
        ),
      {
        id: item.isScratch ? "nt-no-project" : `nt-pr-${item.key}`,
        label,
        selected: on,
        onClick: (_e, c2) => this.selectItem(item, c2),
        onDoubleClick: (_e, c2) => {
          this.selectItem(item, c2);
          this.triggerSubmit(c2);
        },
      }
    );
  }

  /** The selected project and its threads: an existing one opens from here instead of starting another. */
  private renderPreview(c: ThemePalette, item: NewThreadTargetItem, threads: ProjectThreads | undefined): Element {
    const rows = threads?.rows ?? [];
    const hidden = rows.length - this.previewLimit;
    const binding = this.itemBinding(item);
    const where = item.isScratch
      ? t("newThread.scratchPill")
      : [
          shortFolder(binding?.folder || item.folder || item.root || "", binding?.machine ?? item.machine ?? null),
          this.itemHost(item),
        ]
          .filter(Boolean)
          .join(" · ");
    return v_flex()
      .id("nt-preview")
      .flex_1()
      .min_w(0)
      .h_full()
      .child(
        h_flex()
          .flex_none()
          .h(PREVIEW_HEAD_H)
          .px(UI.inset)
          .gap(12)
          .items_center()
          .child(this.itemIcon(c, item, 32))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(
                flexTruncateText(item.isScratch ? t("common.noProject") : item.name, {
                  size: 15,
                  weight: "semibold",
                  color: c.fg,
                  flex: false,
                })
              )
              .child(flexTruncateText(where, { size: UI.fsSub, color: c.muted, flex: false }))
          )
      )
      .when(rows.length === 0, (el) =>
        el.child(zedEmpty(c, { title: t("projectHome.emptyThreads"), hint: t("projectHome.emptyThreadsHint") }))
      )
      .when(rows.length > 0, (el) =>
        el.child(zedSectionHead(c, { label: t("projectHome.threads"), count: rows.length })).child(
          zedScrollRegion(v_flex(), "nt-threads", this.previewScroll, {
            trackScroll: true,
            bar: "fill",
            padY: [0, UI.listEndPad],
            children: [
              ...this.resolveThreads(c, rows.slice(0, this.previewLimit)).map((v) => this.renderThreadRow(c, v)),
              ...(hidden > 0 ? [this.renderMoreRow(c, Math.min(PREVIEW_ROWS, hidden))] : []),
            ],
          })
        )
      );
  }

  private renderMoreRow(c: ThemePalette, n: number): Element {
    const label = t("sidebar.showMore", { n });
    return zedInteractive(
      h_flex()
        .w_full()
        .flex_none()
        .h(UI.listRowH)
        .pl(UI.inset + UI.icon + 8)
        .pr(UI.inset)
        .items_center()
        .text_size(UI.fsSub)
        .text_color(c.muted)
        .hover((sh) => sh.bg(c.hover))
        .child(label),
      {
        id: "nt-threads-more",
        role: "button",
        label,
        onClick: (_e, c2) => {
          this.previewLimit += PREVIEW_ROWS;
          c2?.notify?.();
        },
      }
    );
  }

  private renderThreadRow(c: ThemePalette, v: ResolvedSession): Element {
    const kind = String(v.agentKind || "shell");
    const title = v.title || t("thread.untitled");
    return zedListRow(
      h_flex()
        .w_full()
        .flex_none()
        .h(UI.listRowH)
        .px(UI.inset)
        .gap(8)
        .items_center()
        .hover((sh) => sh.bg(c.hover))
        .child(renderAgentIcon(AGENT_DEFS[kind] ? agentMeta(kind, c) : shellAgentDef(c), UI.icon, { c }))
        .child(flexTruncateText(title, { size: UI.fsControl, color: isDormant(v) ? c.muted : c.fg }))
        .child(
          renderThreadRowStatus(c, v, { now: Date.now(), age: formatRelativeAge(v.lastActivityAt), grouped: false })
        ),
      {
        id: `nt-thread-${v.tabId}`,
        label: title,
        onClick: () => {
          safeCloseOverlay(this.liveProps().overlay);
          selectThread(v.tabId);
        },
      }
    );
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      this.liveProps();
      const c = C();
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
      // Content need (every project row) is frozen per opening so filtering never moves Start. The window
      // cap is re-read each frame: at least UI.dialogMinH, at most 75% of the window, never past its edge,
      // so a resize with the launcher open refits it.
      if (!this.launchNeed) {
        this.launchNeed = LAUNCH_CHROME_H + filtered.length * UI.modalRowH;
        // The project of the open thread may be far down the list.
        this.revealSelected();
      }
      this.launchHeight = launchDialogHeight(this.launchNeed, UI.dialogMinH, UI.dialogH);
      const noMatches = filtered.length === 0;
      const threads = this.threadsByProject(filtered);
      const previewed = filtered.find((it) => it.key === this.selectedProjKey) || filtered[0];
      const machineOpts = getMachineOptions();
      const agentBuckets = this.getLauncherAgentBuckets();
      const agentSlots = this.getAgentSlots(agentBuckets);
      const slotKeyById = new Map(agentSlots.map((a, i) => [a.id, formatStroke(`secondary-${i + 1}`)]));
      const bodyH = measuredHeight(this.sizes, "body", this.launchHeight);
      const { chips, menu: menuAgents, complete } = this.launchAgents(agentBuckets);
      if (complete) this.showAgents = false;
      // The menu opens below the card, clear of the first row, unless the window leaves too little room.
      // The card hangs from the shared dialog top and its border is all there is under the button; 12 is the
      // menu's gap and a margin.
      const winH = viewportHeight();
      const cardTop = (winH - Math.min(UI.dialogH, 0.92 * (winH - 48))) / 2;
      const roomBelow = winH > 0 ? winH - cardTop - this.launchHeight + 1 - 12 : 300;
      const menuBelow = roomBelow >= (Math.min(menuAgents.length, 3) + 1) * UI.listRowH + 2 * UI.menuPadY + 7;
      const selectedAgentEntry = agentBuckets.installed.find((e) => e.id === this.agent) || null;
      const shellFallback = shellAgentDef(c);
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
      const modeHint = worktreeAllowed
        ? t("newThread.modeTip", { key: formatStroke("alt-w") })
        : t(isScratch ? "newThread.scratchHint" : "newThread.notGitHint");
      const targetPath = !isScratch ? this.folder || selectedItem?.folder || selectedItem?.root || "" : "";
      const curGi =
        !isScratch && targetPath
          ? st.gitCache?.[locKey(this.machine ?? null, targetPath)] || st.gitCache?.[targetPath] || null
          : null;

      return zedDialogFrame(c, {
        id: "keep-new-thread-card",
        width: UI.dialogW,
        captureEscape: Boolean(this.query || this.showAgents || baseActive || hostActive),
        height: this.launchHeight,
        // Tab cycles the agent here instead of moving between controls.
        claimTab: true,
        // The agent menu reaches past the card: a press out there closes the menu first.
        onClose: (c2) => {
          if (this.showAgents) this.closeAgents(c2);
          else safeCloseOverlay(this.liveProps().overlay);
        },
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          const slotIdx = this.agentSlotIndex(nk);
          if (slotIdx >= 0 && agentSlots[slotIdx]) {
            c2.stop_propagation();
            this.pickAgent(agentSlots[slotIdx].id, c2);
            return;
          }
          if (nk.key === "w" && nk.alt && !nk.control && !nk.platform && worktreeAllowed) {
            c2.stop_propagation();
            this.setMode(activeWorktreeMode === "worktree" ? "local" : "worktree", c2);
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
          const inBranchField = activeWorktreeMode === "worktree" && anyInputFocused([this.branchInput], c2);
          if (nk.key === "escape" && nk.unmodified) {
            c2?.stop_propagation?.();
            if (this.query.length > 0) {
              this.clearSearch(c2);
            } else {
              safeCloseOverlay(this.liveProps().overlay);
            }
          } else if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified && filtered.length > 0) {
            // Arrows inside the branch name stay with the text field; they never switch the project.
            if (inBranchField) return;
            c2?.stop_propagation?.();
            const idx = Math.max(
              0,
              filtered.findIndex((it) => it.key === this.selectedProjKey)
            );
            const next = (idx + 1) % filtered.length;
            this.selectItem(filtered[next], c2);
            this.revealSelected();
          } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified && filtered.length > 0) {
            if (inBranchField) return;
            c2?.stop_propagation?.();
            const idx = Math.max(
              0,
              filtered.findIndex((it) => it.key === this.selectedProjKey)
            );
            const prev = (idx - 1 + filtered.length) % filtered.length;
            this.selectItem(filtered[prev], c2);
            this.revealSelected();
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
                zedInputBar(c, {
                  id: "nt-search-bar",
                  input: this.searchInput,
                  cx,
                  h: UI.modalBarH,
                  flush: true,
                  inputPadX: UI.inset,
                  placeholderIcon: "search",
                  trailing: [
                    this.query
                      ? zedIconBtn(c, {
                          id: "nt-search-bar-clear",
                          icon: "x",
                          flush: true,
                          size: UI.modalBarH,
                          tip: t("common.clearSearch"),
                          onClick: (_e, c2) => this.clearSearch(c2),
                        })
                      : null,
                    this.query ? zedVRule(c, { mx: 0 }) : null,
                    zedIconBtn(c, {
                      id: "nt-close",
                      icon: "x",
                      tip: t("common.close"),
                      flush: true,
                      size: UI.modalBarH,
                      onClick: () => safeCloseOverlay(this.liveProps().overlay),
                    }),
                  ],
                })
              )
              .child(div().w_full().flex_none().border_b(1).border_color(c.ruleOnPopover))
              .child(
                h_flex()
                  .flex_1()
                  .min_h(0)
                  .w_full()
                  .items_stretch()
                  .child(
                    v_flex()
                      .h_full()
                      .min_h(0)
                      .when(noMatches, (el) => el.flex_1())
                      .when(!noMatches, (el) => el.w(LIST_W).flex_none().border_r(1).border_color(c.ruleOnPopover))
                      .child(
                        zedScrollRegion(v_flex().bg(c.popover), "nt-list", this.listScroll, {
                          trackScroll: true,
                          bar: "fill",
                          padY: noMatches ? 0 : [UI.menuPadY, UI.listEndPad],
                          children: noMatches
                            ? [zedEmpty(c, { title: t("newThread.noMatches", { q: this.query }) })]
                            : filtered.map((item) => this.renderProjectRow(c, item, threads.get(item.key))),
                        })
                      )
                      .child(
                        zedInteractive(
                          h_flex()
                            .w_full()
                            .flex_none()
                            .h(ADD_ROW_H)
                            .px(UI.inset)
                            .border_t(1)
                            .border_color(c.ruleOnPopover)
                            .items_center()
                            .gap(8)
                            .hover((sh) => sh.bg(c.hover))
                            .child(svg(I("plus")).size(UI.icon).flex_none().text_color(c.muted))
                            .child(
                              div().text_size(UI.fsControl).text_color(c.muted).child(t("newThread.addProjectRow"))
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
                      )
                  )
                  .when(!noMatches, (el) => el.child(this.renderPreview(c, previewed, threads.get(previewed.key))))
              )
              .when(Boolean(this.error), (el) =>
                el.child(zedNotice(c, { id: "nt-error", tone: "error", text: this.error! }))
              )
              .child(
                v_flex()
                  .relative()
                  .flex_none()
                  .w_full()
                  .pt(1)
                  .bg(c.chrome)
                  // A border would be painted over the menus that open upwards from here.
                  .child(div().absolute().top(0).left(0).w_full().h(1).bg(c.ruleOnPopover))
                  // Under the controls and over the rest: a press outside the agent menu closes it.
                  .when(this.showAgents, (el) =>
                    el.child(
                      zedInteractive(div().absolute().bottom(0).left(0).w_full().h(bodyH), {
                        id: "nt-agent-backdrop",
                        role: "button",
                        label: t("common.close"),
                        cursorPointer: false,
                        onClick: (_e, c2) => this.closeAgents(c2),
                      })
                    )
                  )
                  // The right side of the first row switches between host, base + branch, scratch machines,
                  // the shared changes or the path.
                  .child(
                    renderLaunchBar(c, {
                      id: "nt",
                      mode: activeWorktreeMode,
                      modeEnabled: worktreeAllowed,
                      modeHint,
                      onMode: (mode, c2) => this.setMode(mode, c2),
                      where: [
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .h_full()
                          .items_center()
                          .when(noMatches, (el) =>
                            el.child(div().flex_1()).child(
                              zedBtn(c, {
                                id: "nt-reset-search",
                                label: t("common.clearSearch"),
                                size: "xs",
                                variant: "ghost",
                                flush: true,
                                onClick: (_e, c2) => this.clearSearch(c2),
                              })
                            )
                          )
                          // Host picker: project bindings or scratch machines, searchable and scrolling.
                          .when(hasHosts, (el) => {
                            const hostOnline = getMachineHealth(this.machine).online;
                            const hostLabel = formatHostLabel(this.machine);
                            return el.child(
                              Popup.new(
                                "nt-machine-pop",
                                zedInteractive(
                                  h_flex()
                                    .w(isScratch ? 172 : 124)
                                    .h_full()
                                    .px(UI.inset)
                                    .border_l(1)
                                    .border_color(c.border)
                                    .gap(4)
                                    .items_center()
                                    .bg(hostActive ? c.hover : c.raised)
                                    .hover((sh) => {
                                      if (!hostActive) sh.bg(c.hover);
                                    })
                                    .child(
                                      svg(I(machineIcon(this.machine)))
                                        .size(UI.iconSm)
                                        .flex_none()
                                        .text_color(c.muted)
                                    )
                                    .child(
                                      flexTruncateText(hostLabel, {
                                        size: UI.fsSub,
                                        weight: "medium",
                                        color: hostOnline ? c.fg : c.blocked,
                                      })
                                    )
                                    .child(
                                      svg(I(hostActive ? "chevron-up" : "chevron-down"))
                                        .size(UI.iconXs)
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
                                .flex_none()
                                .h_full()
                                .anchor("bottom_left")
                                .when(hostActive, (e2) => {
                                  const opts = this.getHostOptions(selectedItem);
                                  const cursor = Math.min(this.hostCursor, opts.length - 1);
                                  const rows = opts.map((o, i) =>
                                    zedMenuRow(c, {
                                      id: o.id,
                                      label: o.label,
                                      cursor: i === cursor,
                                      selectable: true,
                                      current: o.selected,
                                      trailing: o.online
                                        ? null
                                        : div()
                                            .flex_none()
                                            .text_size(UI.fsMeta)
                                            .text_color(c.blocked)
                                            .child(t("projectHome.offline")),
                                      onClick: (_ev, c3) => this.pickHost(i, c3),
                                    })
                                  );
                                  return e2.content(
                                    div()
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
                                            .child(
                                              zedSearchBar(c, { id: "nt-machine-filter", input: this.hostInput, cx })
                                            )
                                            .child(
                                              zedMenuList([
                                                this.pickListBody(c, rows, {
                                                  maxRows: this.pickRows(),
                                                  scrollId: "nt-machine-pop-scroll",
                                                  scroll: this.hostPopScroll,
                                                  empty: t("newThread.hostNoMatches"),
                                                }),
                                              ])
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
                                  Popup.new(
                                    "nt-base-pop",
                                    zedInteractive(
                                      h_flex()
                                        .h_full()
                                        .px(UI.inset)
                                        .border_l(1)
                                        .border_color(c.border)
                                        .gap(4)
                                        .items_center()
                                        .bg(this.showBasePicker ? c.hover : c.raised)
                                        .hover((sh) => {
                                          if (!this.showBasePicker) sh.bg(c.hover);
                                        })
                                        .child(
                                          div().text_size(UI.fsSub).text_color(c.muted).child(t("newThread.baseFrom"))
                                        )
                                        .child(
                                          flexTruncateText(baseLabel, {
                                            size: UI.fsSub,
                                            weight: "medium",
                                            color: c.fg,
                                            flex: false,
                                            maxW: 180,
                                          })
                                        )
                                        .child(
                                          svg(I(this.showBasePicker ? "chevron-up" : "chevron-down"))
                                            .size(UI.iconXs)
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
                                    .flex_none()
                                    .h_full()
                                    .anchor("bottom_left")
                                    .when(baseActive, (e2) => {
                                      const opts = this.getBaseOptions();
                                      const activeVal = this.activeBaseValue();
                                      const cursor = Math.min(this.baseCursor, Math.max(0, opts.length - 1));
                                      const rows = opts.slice(0, BRANCH_RESULTS).map((optR, rIdx) =>
                                        zedMenuRow(c, {
                                          id: `nt-br-${optR.id}`,
                                          label: optR.label,
                                          cursor: rIdx === cursor,
                                          selectable: true,
                                          trailing: optR.tag,
                                          current: activeVal === optR.value || activeVal === optR.ref,
                                          onClick: (_ev, c2) => this.pickBase(rIdx, c2),
                                        })
                                      );
                                      return e2.content(
                                        div()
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
                                                .child(
                                                  zedSearchBar(c, { id: "nt-base-filter", input: this.baseInput, cx })
                                                )
                                                .child(
                                                  zedMenuList([
                                                    this.pickListBody(c, rows, {
                                                      maxRows: this.pickRows(),
                                                      scrollId: "nt-base-pop-scroll",
                                                      scroll: this.basePopScroll,
                                                      empty: t("newThread.baseNoMatches"),
                                                      more: opts.length > BRANCH_RESULTS,
                                                    }),
                                                  ])
                                                ),
                                            })
                                          )
                                      );
                                    })
                                )
                                // Branch name: plain text, no completion from local or remote refs.
                                .child(
                                  div()
                                    .flex_1()
                                    .min_w(0)
                                    .h_full()
                                    .child(
                                      zedInputField(c, this.branchInput, cx, {
                                        id: "nt-branch-input",
                                        flex: true,
                                        hFull: true,
                                        px: UI.inset,
                                        textSize: UI.fsSub,
                                        onChrome: true,
                                      })
                                    )
                                )
                            );
                          })
                          .when(!noMatches && !worktreeVisible, (el) => {
                            const branch = isScratch ? null : curGi?.branch || null;
                            const place = isScratch
                              ? t("newThread.badgeScratch")
                              : shortFolder(targetPath, this.machine) || selectedItem?.name || "";
                            // Uncommitted changes matter more than the path, which stays in the branch's tooltip.
                            const shares = Boolean(branch && curGi?.dirty);
                            return el
                              .pr(UI.inset)
                              .when(branch !== null, (row) =>
                                row.child(
                                  checkoutBranchMark(c, {
                                    id: "nt-checkout-branch",
                                    branch: branch!,
                                    tooltip: `${branch} · ${targetPath}`,
                                    maxW: hasHosts ? 120 : 200,
                                  })
                                )
                              )
                              .when(shares, (row) => row.child(sharedChangesNote(c, "nt-shares-changes")))
                              .when(!shares, (row) =>
                                row.child(
                                  h_flex()
                                    .flex_initial()
                                    .min_w(0)
                                    .pl(UI.inset)
                                    .gap(6)
                                    .items_center()
                                    .child(
                                      svg(I(isScratch ? "message-square-dashed" : "folder"))
                                        .size(UI.iconSm)
                                        .flex_none()
                                        .text_color(c.dim)
                                    )
                                    .child(flexTruncateText(place, { size: UI.fsSub, color: c.muted, flex: false }))
                                )
                              );
                          }),
                      ],
                      chips,
                      complete,
                      agent: curDef,
                      shortcut: (id) => slotKeyById.get(id) || null,
                      nextHint: t("newThread.nextAgent", { key: formatStroke("tab") }),
                      menuHint: t("common.withKey", { name: t("newThread.chooseAgent"), key: formatStroke("tab") }),
                      menuOpen: this.showAgents,
                      onMenu: (c2) => {
                        if (this.showAgents) this.closeAgents(c2);
                        else this.openAgents(c2);
                      },
                      menuAnchor: menuBelow ? "top_right" : "bottom_right",
                      menu: this.showAgents
                        ? div()
                            .id("nt-agent-reveal")
                            .py(4)
                            .opacity(this.pickerOpening ? 0.4 : 1)
                            .transition("opacity", { duration: 120, easing: "ease-out" })
                            .child(
                              zedFloatCard(c, {
                                id: "nt-agent-popover",
                                width: 212,
                                radius: 0,
                                bg: c.popover,
                                elevation: "popup",
                                child: renderAgentMenu(c, {
                                  idPrefix: "nt-ag",
                                  agents: menuAgents,
                                  current: this.agent,
                                  cursor: this.agentCursor,
                                  shortcut: (id) => slotKeyById.get(id) || null,
                                  scrollId: "nt-agent-pop-scroll",
                                  scroll: this.agentPopScroll,
                                  maxH: Math.min(300, menuBelow ? roomBelow : bodyH - UI.modalBarH - 12),
                                  onPick: (id, c2) => this.closeAgents(c2, id),
                                }),
                              })
                            )
                        : null,
                      onAgent: (id, c2) => this.pickAgent(id, c2),
                      startLabel: !this._submitting
                        ? t("newThread.start")
                        : t(worktreeVisible ? "newThread.creatingWorktree" : "newThread.starting"),
                      busy: this._submitting,
                      canStart: !noMatches && getMachineHealth(this.machine).online,
                      onStart: (c2) => {
                        // Start uses the committed machine and base, never the highlighted menu row.
                        this.closeOtherPopups();
                        this.triggerSubmit(c2);
                      },
                    })
                  )
              )
          ),
      });
    }, this._scope);
  }
}
