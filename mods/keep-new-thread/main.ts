import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle } from "gpui-base";
import { props, closeOverlay, spaces, focused, knownAgents, home, checking } from "herdr";
import type { SpaceInfo } from "herdr";
import {
  C,
  I,
  UI,
  AGENT_DEFS,
  SCRATCH_PROJECT_KEY,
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
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedInputField,
  zedPill,
  zedKbd,
  zedFloatCard,
  zedDialogFrame,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  setInputFocusTracked,
  isInputFocused,
  anyInputFocused,
  flexTruncateText,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  t,
  qaNode,
  qaScroll,
  setQaScopeMeta,
  withFrameSnapshot,
  type UnifiedBinding,
  type UnifiedProject,
} from "../../src/keep_core.ts";
import type { KeepCx, ProjectMeta, ViewScope } from "../../src/keep_types.ts";

const AGENT_CHOICES = ["claude", "codex", "omp", "omo", "agy", "shell"];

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
  _submitting!: boolean;
  _seedGen!: number;
  _branchGen!: number;
  branches!: Array<Record<string, any>>;
  branchesLoading!: boolean;
  error!: string | null;
  query!: string;
  showAgents!: boolean;
  showMachines!: boolean;
  showBasePicker!: boolean;
  installedMap!: Record<string, boolean>;
  agent!: string;
  worktreeMode!: string;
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
  listScroll!: ScrollHandle | null;
  handle!: FocusHandle;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._scope = createViewScope(this, cx, {
      modName: "keep-new-thread",
      overlay: (_props?.overlay ?? props()?.overlay) as string | undefined,
      autoReconnect: false,
    });
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this.listScroll = ScrollHandle.new();
    this._submitting = false;
    this._seedGen = 0;
    this._branchGen = 0;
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
    this.installedMap = {};

    const p = props() || {};
    const savedAgent = p.agent || getRememberedLastAgent() || "claude";
    this.agent = AGENT_CHOICES.includes(savedAgent) ? savedAgent : "claude";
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

    this.searchInput = trackInputFocus(InputState.new({ placeholder: t("newThread.searchPlaceholder") }));
    this.searchInput.on("change", (_e, c2) => {
      this.query = this.searchInput.value();
      this.error = null;
      this.ensureValidSelection(c2);
      c2.notify();
    });
    this.searchInput.on("submit", (_e, c2) => this.triggerSubmit(c2));

    this.branchInput = trackInputFocus(InputState.new({ placeholder: t("newThread.branchPlaceholder") }));
    this.branchInput.on("change", (_e, c2) => {
      this.error = null;
      c2?.notify?.();
    });
    this.branchInput.on("submit", (_e, c2) => this.triggerSubmit(c2));

    this.handle = cx.focus_handle();
    setInputFocusTracked(this.searchInput, true);
    this.searchInput.focus();

    if (!checking()) {
      this._scope.after(40, () => {
        if (!this._closed && !isInputFocused(this.branchInput)) {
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
    this.listScroll?.release();
    this.listScroll = null;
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

  async refreshAgents(): Promise<void> {
    const nextMap: Record<string, boolean> = {};
    const [ka, probeRes] = await Promise.all([
      knownAgents({ on: this.machine }).catch(() => []),
      probeMachineAgents(this.machine).catch(() => null),
    ]);
    for (const a of ka) {
      const raw = JSON.stringify(a).toLowerCase();
      for (const k of AGENT_CHOICES) {
        if (k === "shell") continue;
        if (raw.includes(k)) nextMap[k] = a.installed;
      }
    }
    for (const k of probeRes?.agents || []) {
      const clean = String(k || "")
        .trim()
        .toLowerCase();
      if (clean && AGENT_CHOICES.includes(clean)) {
        nextMap[clean] = true;
      }
    }
    this.installedMap = nextMap;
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
    if (item.isScratch) {
      this.applyTarget(null, { forceScratch: true });
    } else {
      this.applyTarget(item, { forceScratch: false });
    }
    if (!skipNotify) cx?.notify?.();
    this.refreshAsync(cx);
  }

  selectMachine(name: string | null, cx: KeepCx): void {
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
    setRememberedScratchMachine(this.machine);
    cx.notify();
    this.refreshAsync(cx);
  }

  cycleAgent(dir = 1): void {
    const idx = AGENT_CHOICES.indexOf(this.agent);
    const cur = idx === -1 ? 0 : idx;
    const next = (cur + dir + AGENT_CHOICES.length) % AGENT_CHOICES.length;
    this.agent = AGENT_CHOICES[next];
  }

  triggerSubmit(cx: KeepCx | null = null): void {
    if (this._submitting || this._closed) return;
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
    const ov = props()?.overlay;
    try {
      const res = await createNewThread({
        projectSpaceId: effSpaceId,
        projectName: isScr ? "No project" : matched?.name || null,
        machine: effMachine,
        folder: effFolder,
        name: "",
        worktreeMode: !isScr && this.isGit ? this.worktreeMode : "local",
        branchName: this.branchInput.value().trim(),
        baseRef: !isScr && this.isGit && this.worktreeMode === "worktree" ? this.baseRef : null,
        agentKind: this.agent,
        isScratch: isScr,
        shouldDispatch: () => !this._closed && isKeepLayoutActive(),
      });
      if (res && res.aborted) {
        if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
        return;
      }
      if (res && res.ok === false) {
        this.error = res.error || t("daemon.offline");
        return;
      }
      closeOverlay(ov);
    } catch (err: any) {
      this.error = err?.message || t("daemon.offline");
    } finally {
      this._submitting = false;
      if (!this._closed) cx?.notify?.();
    }
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const showFavicons = getSettings().showRepoFavicons !== false;
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "nt-keep-required",
          title: t("palette.newThread"),
          focusHandle: this.handle,
          onClose: () => closeOverlay(props()?.overlay),
        });
      }
      setQaScopeMeta(this._scope, { busy: Boolean(this._submitting || this.branchesLoading) });
      qaScroll("nt-list", this.listScroll);
      const st = getState();
      const filtered = this.getTargetItems();
      const noMatches = filtered.length === 0;
      const machineOpts = getMachineOptions();
      const curDef = AGENT_DEFS[this.agent] || {
        id: this.agent,
        name: t("newThread.shell"),
        icon: I("terminal"),
        tint: true,
        color: c.muted,
      };
      const selectedItem = !noMatches ? filtered.find((it) => it.key === this.selectedProjKey) || filtered[0] : null;
      const isScratch = Boolean(this.isScratch || selectedItem?.isScratch);
      const worktreeAllowed = Boolean(!noMatches && !isScratch && this.isGit);
      const activeWorktreeMode = worktreeAllowed ? this.worktreeMode : "local";
      const branchQ = this.branchInput.value().trim().toLowerCase();
      const branchPicks =
        !noMatches && worktreeAllowed && activeWorktreeMode === "worktree" && Array.isArray(this.branches)
          ? this.branches
              .filter((b) => {
                const name = String(b?.name || "").trim();
                return name && (!branchQ || name.toLowerCase().includes(branchQ));
              })
              .slice(0, 5)
          : [];
      const worktreeDisabledReason = isScratch ? t("newThread.scratchHint") : t("newThread.modeLocal");
      const targetPath = !isScratch ? this.folder || selectedItem?.folder || selectedItem?.root || "" : "";
      const curGi =
        !isScratch && targetPath
          ? st.gitCache?.[locKey(this.machine ?? null, targetPath)] || st.gitCache?.[targetPath] || null
          : null;

      return zedDialogFrame(c, {
        id: "keep-new-thread-card",
        width: 520,
        height: 412,
        onClose: () => closeOverlay(props()?.overlay),
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) {
            c2?.stop_propagation?.();
            if (this.showAgents) {
              this.showAgents = false;
              this.searchInput.focus();
              c2.notify();
            } else if (this.query.length > 0) {
              this.query = "";
              this.error = null;
              this.searchInput.set_value("");
              this.ensureValidSelection(c2);
              this.searchInput.focus();
              c2.notify();
            } else {
              closeOverlay(props()?.overlay);
            }
          } else if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified && filtered.length > 0) {
            if (activeWorktreeMode === "worktree" && anyInputFocused([this.branchInput], c2)) return;
            c2?.stop_propagation?.();
            const idx = Math.max(
              0,
              filtered.findIndex((it) => it.key === this.selectedProjKey)
            );
            const next = (idx + 1) % filtered.length;
            this.selectItem(filtered[next], c2);
          } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified && filtered.length > 0) {
            if (activeWorktreeMode === "worktree" && anyInputFocused([this.branchInput], c2)) return;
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
        child: div()
          .relative()
          .size_full()
          .bg(c.popover)
          .overflow_hidden()
          .child(
            v_flex()
              .size_full()
              // 1. Flush Command Search Header (Monotone Step Bleed)
              .child(
                zedInputBar(c, {
                  id: "nt-search-bar",
                  input: this.searchInput,
                  cx,
                  h: 36,
                  flush: true,
                  textSize: UI.fsBody,
                  leading: h_flex()
                    .flex_none()
                    .w(36)
                    .h_full()
                    .items_center()
                    .justify_center()
                    .child(svg(I("search")).w(UI.icon).h(UI.icon).text_color(c.muted)),
                  trailing: [
                    this.query.length > 0 &&
                      zedIconBtn(c, {
                        id: "nt-search-clear",
                        icon: "x",
                        tip: t("browser.clearFilterTip"),
                        flush: true,
                        size: 32,
                        iconSize: 12,
                        onClick: (_e, c2) => {
                          this.query = "";
                          this.searchInput.set_value("");
                          this.ensureValidSelection(c2);
                          this.searchInput.focus();
                          c2.notify();
                        },
                      }),
                    zedIconBtn(c, {
                      id: "nt-close",
                      icon: "x",
                      tip: t("common.close"),
                      flush: true,
                      bg: c.raised,
                      size: 36,
                      iconSize: 14,
                      onClick: () => closeOverlay(props()?.overlay),
                    }),
                  ],
                })
              )
              // 2. Borderless Project List + Flush Add Project Row
              .child(
                v_flex()
                  .id("nt-list")
                  .flex_1()
                  .min_h(0)
                  .overflow_y_scrollbar()
                  .track_scroll(this.listScroll!)
                  .p(0)
                  .gap(0)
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
                    filtered.map((item, idx) => {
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
                      const hostPillLabel = isMultiBindingRow
                        ? formatBindingCountLabel(bindingHostsCount, item.bindings!.length)
                        : multiHostEnv && !item.isScratch
                          ? formatHostLabel(rowMachine, { namedLocal: false })
                          : null;
                      const label = item.isScratch ? t("common.noProject") : item.name;
                      const rowBg = on ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000";
                      qaNode({
                        id: rowId,
                        role: "row",
                        label,
                        selected: on,
                        handlers: {
                          onClick: (_act, c2) => this.selectItem(item, c2),
                          onDoubleClick: (_act, c2) => {
                            this.selectItem(item, c2);
                            this.triggerSubmit(c2);
                          },
                        },
                      });

                      return h_flex()
                        .id(rowId)
                        .w_full()
                        .flex_none()
                        .h(34)
                        .px(11)
                        .border_l(on ? 3 : 0)
                        .border_color(c.accent)
                        .bg(rowBg)
                        .items_center()
                        .justify_between()
                        .gap(8)
                        .cursor_pointer()
                        .hover((sh) => {
                          if (!on) sh.bg(c.hover);
                        })
                        .on_click((ev, c2) => {
                          this.selectItem(item, c2);
                          if (ev?.click_count >= 2) this.triggerSubmit(c2);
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
                                size: 16,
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
                              flexTruncateText(label, { size: UI.fsBody, weight: "medium", color: on ? c.fg : c.muted })
                            )
                        )
                        .child(
                          h_flex()
                            .flex_none()
                            .gap(6)
                            .items_center()
                            .when(Boolean(branchTxt), (e2) => e2.child(zedPill(c, { label: branchTxt!, size: "xs" })))
                            .when(Boolean(hostPillLabel), (e2) =>
                              e2.child(
                                zedPill(c, {
                                  label: hostPillLabel!,
                                  size: "xs",
                                  tone: rowMachine && !isMultiBindingRow ? "accent" : "neutral",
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
                        );
                    })
                  )
                  .child(
                    (() => {
                      qaNode({
                        id: "nt-add-proj-link",
                        role: "button",
                        label: t("newThread.addProjectRow"),
                        handlers: {
                          onClick: () => {
                            closeOverlay(props()?.overlay);
                            openNewProjectDialog({});
                          },
                        },
                      });
                      return h_flex()
                        .id("nt-add-proj-link")
                        .w_full()
                        .flex_none()
                        .h(32)
                        .px(11)
                        .bg(filtered.length % 2 === 1 ? c.rowAlt : "#00000000")
                        .items_center()
                        .gap(8)
                        .cursor_pointer()
                        .hover((sh) => sh.bg(c.hover))
                        .on_click(() => {
                          closeOverlay(props()?.overlay);
                          openNewProjectDialog({});
                        })
                        .child(svg(I("plus")).w(14).h(14).text_color(c.dim))
                        .child(
                          div()
                            .text_size(UI.fsControl)
                            .font_medium()
                            .text_color(c.muted)
                            .child(t("newThread.addProjectRow"))
                        );
                    })()
                  )
              )
              // 3. Zero-Shift Locked 2-Band Bottom Dock (Fixed 32px Band 1 + Fixed 36px Band 2)
              .child(
                v_flex()
                  .flex_none()
                  .w_full()
                  .p(0)
                  .gap(0)
                  .when(branchPicks.length > 0, (el) =>
                    el.child(
                      h_flex()
                        .id("nt-branch-picks")
                        .flex_none()
                        .w_full()
                        .h(26)
                        .px(10)
                        .gap(4)
                        .bg(c.chrome)
                        .items_center()
                        .overflow_hidden()
                        .children(
                          branchPicks.map((b, bIdx) => {
                            const bName = String(b?.name || "").trim();
                            const activePick = this.branchInput.value().trim() === bName;
                            const isRemote = b?.kind === "remote" || Boolean(b?.remote);
                            qaNode({
                              id: `nt-branch-opt-${bIdx}`,
                              role: "button",
                              label: bName,
                              selected: activePick,
                              handlers: {
                                onClick: (_act, c2) => {
                                  this.branchInput.set_value(bName);
                                  setInputFocusTracked(this.branchInput, true);
                                  setInputFocusTracked(this.searchInput, false);
                                  this.branchInput.focus();
                                  this.error = null;
                                  c2?.notify?.();
                                },
                              },
                            });
                            return h_flex()
                              .id(`nt-branch-opt-${bIdx}`)
                              .flex_none()
                              .h(18)
                              .px(6)
                              .gap(3)
                              .items_center()
                              .bg(activePick ? c.selected : c.raised)
                              .cursor_pointer()
                              .hover((sh) => {
                                if (!activePick) sh.bg(c.hover);
                              })
                              .on_click((_e, c2) => {
                                this.branchInput.set_value(bName);
                                setInputFocusTracked(this.branchInput, true);
                                setInputFocusTracked(this.searchInput, false);
                                this.branchInput.focus();
                                this.error = null;
                                c2?.notify?.();
                              })
                              .child(
                                div()
                                  .text_size(UI.fsMeta)
                                  .text_color(activePick ? c.fg : isRemote ? c.accentText : c.muted)
                                  .child(bName)
                              );
                          })
                        )
                    )
                  )
                  // Band 1: Fixed 32px context strip (branch input / scratch machines / path preview)
                  .child(
                    h_flex()
                      .id("nt-context-band")
                      .flex_none()
                      .w_full()
                      .h(32)
                      .px(10)
                      .gap(6)
                      .bg(c.raised)
                      .items_center()
                      .justify_between()
                      .when(noMatches, (el) =>
                        el.child(
                          h_flex()
                            .flex_1()
                            .min_w(0)
                            .gap(6)
                            .items_center()
                            .child(svg(I("search")).w(12).h(12).flex_none().text_color(c.dim))
                            .child(
                              flexTruncateText(t("newThread.noMatches", { q: this.query }), {
                                size: UI.fsSub,
                                color: c.dim,
                              })
                            )
                        )
                      )
                      .when(
                        !noMatches && !isScratch && Boolean(selectedItem?.bindings && selectedItem.bindings.length > 1),
                        (el) =>
                          el.child(
                            div()
                              .relative()
                              .flex_none()
                              .child(
                                (() => {
                                  qaNode({
                                    id: "nt-machine-toggle",
                                    role: "button",
                                    label: formatHostLabel(this.machine),
                                    meta: { expanded: this.showMachines },
                                    handlers: {
                                      onClick: (_act, c2) => {
                                        this.showMachines = !this.showMachines;
                                        this.showBasePicker = false;
                                        this.showAgents = false;
                                        c2.notify();
                                      },
                                    },
                                  });
                                  return h_flex()
                                    .id("nt-machine-toggle")
                                    .w(120)
                                    .h(22)
                                    .px(6)
                                    .gap(5)
                                    .items_center()
                                    .justify_between()
                                    .bg(c.chrome)
                                    .cursor_pointer()
                                    .hover((sh) => sh.bg(c.hover))
                                    .on_click((_e, c2) => {
                                      this.showMachines = !this.showMachines;
                                      this.showBasePicker = false;
                                      this.showAgents = false;
                                      c2.notify();
                                    })
                                    .child(
                                      h_flex()
                                        .flex_1()
                                        .min_w(0)
                                        .gap(4)
                                        .items_center()
                                        .child(
                                          svg(I(this.machine ? "server" : "monitor"))
                                            .w(11)
                                            .h(11)
                                            .flex_none()
                                            .text_color(c.muted)
                                        )
                                        .child(
                                          flexTruncateText(formatHostLabel(this.machine), {
                                            size: UI.fsMeta,
                                            color: getMachineHealth(this.machine).online ? c.fg : c.blocked,
                                          })
                                        )
                                    )
                                    .child(svg(I("chevron-down")).w(10).h(10).flex_none().text_color(c.dim));
                                })()
                              )
                              .when(this.showMachines && Boolean(selectedItem?.bindings?.length), (e2) =>
                                e2.child(
                                  div()
                                    .absolute()
                                    .left(0)
                                    .bottom(26)
                                    .child(
                                      zedFloatCard(c, {
                                        id: "nt-machine-popover",
                                        width: 210,
                                        radius: 0,
                                        bg: c.popover,
                                        elevation: "popup",
                                        child: v_flex()
                                          .w_full()
                                          .py(3)
                                          .children(
                                            (selectedItem!.bindings || []).map((bd) => {
                                              const onB = bd.bindingKey === this.selectedBindingKey;
                                              const bdOnline = getMachineHealth(bd.machine).online;
                                              const bdLabel = formatBindingLabel(bd, selectedItem!.bindings || []);
                                              qaNode({
                                                id: `nt-bd-${bd.bindingKey}`,
                                                role: "row",
                                                label: bdLabel,
                                                selected: onB,
                                                handlers: {
                                                  onClick: (_act, c2) =>
                                                    this.applyBindingForProject(selectedItem!.key, bd, c2),
                                                },
                                              });
                                              return h_flex()
                                                .id(`nt-bd-${bd.bindingKey}`)
                                                .w_full()
                                                .h(28)
                                                .px(9)
                                                .gap(6)
                                                .items_center()
                                                .justify_between()
                                                .bg(onB ? c.selected : "#00000000")
                                                .cursor_pointer()
                                                .hover((sh) => {
                                                  if (!onB) sh.bg(c.hover);
                                                })
                                                .on_click((_ev, c2) =>
                                                  this.applyBindingForProject(selectedItem!.key, bd, c2)
                                                )
                                                .child(
                                                  flexTruncateText(
                                                    formatBindingLabel(bd, selectedItem!.bindings || []),
                                                    {
                                                      size: UI.fsSub,
                                                      color: bdOnline ? c.fg : c.dim,
                                                    }
                                                  )
                                                )
                                                .when(!bdOnline, (e3) =>
                                                  e3.child(
                                                    div()
                                                      .text_size(UI.fsMeta)
                                                      .text_color(c.blocked)
                                                      .child(t("projectHome.offline"))
                                                  )
                                                );
                                            })
                                          ),
                                      })
                                    )
                                )
                              )
                          )
                      )
                      .when(!noMatches && worktreeAllowed && activeWorktreeMode === "worktree", (el) =>
                        el
                          .child(
                            div()
                              .relative()
                              .flex_none()
                              .child(
                                (() => {
                                  qaNode({
                                    id: "nt-base-toggle",
                                    role: "button",
                                    label: this.baseRef
                                      ? this.baseRef.replace(/^refs\/(?:remotes|heads)\//, "")
                                      : this.defaultBranch || "HEAD",
                                    meta: { expanded: this.showBasePicker },
                                    handlers: {
                                      onClick: (_act, c2) => {
                                        this.showBasePicker = !this.showBasePicker;
                                        this.showMachines = false;
                                        this.showAgents = false;
                                        c2.notify();
                                      },
                                    },
                                  });
                                  return h_flex()
                                    .id("nt-base-toggle")
                                    .h(22)
                                    .px(6)
                                    .gap(4)
                                    .items_center()
                                    .bg(c.chrome)
                                    .cursor_pointer()
                                    .hover((sh) => sh.bg(c.hover))
                                    .on_click((_e, c2) => {
                                      this.showBasePicker = !this.showBasePicker;
                                      this.showMachines = false;
                                      this.showAgents = false;
                                      c2.notify();
                                    })
                                    .child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("newThread.baseFrom")))
                                    .child(
                                      flexTruncateText(
                                        this.baseRef
                                          ? this.baseRef.replace(/^refs\/(?:remotes|heads)\//, "")
                                          : this.defaultBranch || "HEAD",
                                        {
                                          size: UI.fsMeta,
                                          color: c.fg,
                                          maxW: 110,
                                        }
                                      )
                                    )
                                    .child(svg(I("chevron-down")).w(10).h(10).flex_none().text_color(c.dim));
                                })()
                              )
                              .when(this.showBasePicker, (e2) => {
                                const nameCounts = new Map<string, number>();
                                for (const b of this.branches) {
                                  const n = String(b?.name || "");
                                  if (n) nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
                                }
                                const defRef = this.defaultBranch
                                  ? this.branches.find((b) => b.kind === "remote" && b.name === this.defaultBranch)
                                      ?.ref || `refs/remotes/${this.defaultBranch}`
                                  : null;
                                const opts: Array<{ id: string; value: string; label: string }> = [
                                  ...(this.defaultBranch && defRef
                                    ? [{ id: this.defaultBranch, value: defRef, label: this.defaultBranch }]
                                    : []),
                                  { id: "HEAD", value: "HEAD", label: "HEAD" },
                                  ...this.branches
                                    .filter((b) => {
                                      const n = String(b?.name || "");
                                      if (!n || n === "HEAD") return false;
                                      if (this.defaultBranch && n === this.defaultBranch && b.kind === "remote")
                                        return false;
                                      return true;
                                    })
                                    .slice(0, 8)
                                    .map((b) => {
                                      const n = String(b?.name || "");
                                      const val = String(b?.ref || n);
                                      const collides = (nameCounts.get(n) || 0) > 1;
                                      return {
                                        id: collides ? `${b.kind === "local" ? "local:" : "remote:"}${n}` : n,
                                        value: val,
                                        label: collides ? `${n} (${b.kind === "local" ? "local" : "remote"})` : n,
                                      };
                                    }),
                                ];
                                const activeVal = this.baseRef || defRef || this.defaultBranch || "HEAD";
                                return e2.child(
                                  div()
                                    .absolute()
                                    .left(0)
                                    .bottom(26)
                                    .child(
                                      zedFloatCard(c, {
                                        id: "nt-base-popover",
                                        width: 220,
                                        radius: 0,
                                        bg: c.popover,
                                        elevation: "popup",
                                        child: v_flex()
                                          .w_full()
                                          .py(3)
                                          .children(
                                            opts.map((optR) => {
                                              const onR = activeVal === optR.value || activeVal === optR.label;
                                              qaNode({
                                                id: `nt-br-${optR.id}`,
                                                role: "row",
                                                label: optR.label,
                                                selected: onR,
                                                handlers: {
                                                  onClick: (_act, c2) => {
                                                    this.baseRef = optR.value;
                                                    this.showBasePicker = false;
                                                    c2.notify();
                                                  },
                                                },
                                              });
                                              return h_flex()
                                                .id(`nt-br-${optR.id}`)
                                                .w_full()
                                                .h(26)
                                                .px(9)
                                                .bg(onR ? c.selected : "#00000000")
                                                .items_center()
                                                .justify_between()
                                                .cursor_pointer()
                                                .hover((sh) => {
                                                  if (!onR) sh.bg(c.hover);
                                                })
                                                .on_click((_ev, c2) => {
                                                  this.baseRef = optR.value;
                                                  this.showBasePicker = false;
                                                  c2.notify();
                                                })
                                                .child(flexTruncateText(optR.label, { size: UI.fsMeta, color: c.fg }));
                                            })
                                          ),
                                      })
                                    )
                                );
                              })
                          )
                          .child(
                            zedInputField(c, this.branchInput, cx, {
                              id: "nt-branch-input",
                              flex: true,
                              h: 22,
                              px: 6,
                              textSize: UI.fsSub,
                            })
                          )
                      )
                      .when(!noMatches && isScratch && machineOpts.length > 1, (el) =>
                        el
                          .child(
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .h_full()
                              .gap(2)
                              .items_center()
                              .children(
                                machineOpts.map((m) => {
                                  const on = (this.machine ?? null) === m.name;
                                  const icon = m.name ? "server" : "monitor";
                                  const mId = `nt-m-${m.name || "local"}`;
                                  qaNode({
                                    id: mId,
                                    role: "tab",
                                    label: formatHostLabel(m.name),
                                    selected: on,
                                    handlers: {
                                      onClick: (_act, c2) => {
                                        this.selectMachine(m.name, c2);
                                        this.searchInput.focus();
                                      },
                                    },
                                  });
                                  return h_flex()
                                    .id(mId)
                                    .h(22)
                                    .px(7)
                                    .gap(4)
                                    .items_center()
                                    .bg(on ? c.selected : c.popover)
                                    .cursor_pointer()
                                    .hover((sh) => {
                                      if (!on) sh.bg(c.hover);
                                    })
                                    .on_click((_e, c2) => {
                                      this.selectMachine(m.name, c2);
                                      this.searchInput.focus();
                                    })
                                    .child(
                                      svg(I(icon))
                                        .w(11)
                                        .h(11)
                                        .text_color(on ? c.accentText : c.muted)
                                    )
                                    .child(
                                      div()
                                        .text_size(UI.fsMeta)
                                        .font_medium()
                                        .text_color(!getMachineHealth(m.name).online ? c.dim : on ? c.fg : c.muted)
                                        .child(formatHostLabel(m.name))
                                    )
                                    .when(!getMachineHealth(m.name).online, (e3) =>
                                      e3.child(div().w(5).h(5).rounded_full().bg(c.blocked))
                                    );
                                })
                              )
                          )
                          .child(
                            div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(t("newThread.scratchHint"))
                          )
                      )
                      .when(
                        !noMatches &&
                          !(worktreeAllowed && activeWorktreeMode === "worktree") &&
                          !(isScratch && machineOpts.length > 1),
                        (el) =>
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
                                    isScratch
                                      ? `${formatHostLabel(this.machine)} · ${t("newThread.badgeScratch")}`
                                      : targetPath || selectedItem?.name || "",
                                    { size: UI.fsMeta, color: c.dim }
                                  )
                                )
                            )
                            .child(
                              div()
                                .text_size(UI.fsMeta)
                                .text_color(c.dim)
                                .flex_none()
                                .child(
                                  curGi?.branch || (isScratch ? t("newThread.scratchHint") : t("newThread.modeLocal"))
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
                  // Band 2: Fixed 36px flush action bar with locked horizontal slot widths
                  .child(
                    h_flex()
                      .flex_none()
                      .w_full()
                      .h(36)
                      .p(0)
                      .gap(0)
                      .bg(c.chrome)
                      .items_center()
                      // Slot 1: Fixed 140px Agent Dropdown Trigger
                      .child(
                        (() => {
                          qaNode({
                            id: "nt-agent-toggle",
                            role: "button",
                            label: curDef.name,
                            meta: { expanded: this.showAgents },
                            handlers: {
                              onClick: (_act, c2) => {
                                this.showAgents = !this.showAgents;
                                if (!this.showAgents) this.searchInput.focus();
                                c2.notify();
                              },
                            },
                          });
                          return h_flex()
                            .id("nt-agent-toggle")
                            .flex_none()
                            .w(140)
                            .h_full()
                            .px(10)
                            .gap(6)
                            .items_center()
                            .justify_between()
                            .bg(this.showAgents ? c.selected : c.raised)
                            .cursor_pointer()
                            .hover((sh) => {
                              if (!this.showAgents) sh.bg(c.hover);
                            })
                            .on_click((_e, c2) => {
                              this.showAgents = !this.showAgents;
                              if (!this.showAgents) this.searchInput.focus();
                              c2.notify();
                            })
                            .child(
                              h_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(6)
                                .items_center()
                                .child(renderAgentIcon(curDef, 14, { c }))
                                .child(
                                  flexTruncateText(curDef.name, { size: UI.fsControl, weight: "medium", color: c.fg })
                                )
                            )
                            .child(
                              svg(I(this.showAgents ? "chevron-up" : "chevron-down"))
                                .w(11)
                                .h(11)
                                .flex_none()
                                .text_color(c.dim)
                            );
                        })()
                      )
                      // Slot 2: Fixed 136px Local | Worktree Toggle (always mounted, disabled in place when !worktreeAllowed)
                      .child(
                        h_flex()
                          .id("nt-mode-slot")
                          .flex_none()
                          .w(136)
                          .h_full()
                          .p(0)
                          .gap(0)
                          .items_center()
                          .opacity(worktreeAllowed ? 1 : 0.35)
                          .when(!worktreeAllowed, (el) => el.tooltip(worktreeDisabledReason))
                          .children(
                            [
                              { value: "local", label: t("newThread.modeLocalShort") },
                              { value: "worktree", label: t("newThread.modeWorktreeShort") },
                            ].map((opt) => {
                              const on = activeWorktreeMode === opt.value;
                              qaNode({
                                id: `nt-mode-${opt.value}`,
                                role: "tab",
                                label: opt.label,
                                selected: on && worktreeAllowed,
                                enabled: Boolean(worktreeAllowed),
                                handlers: {
                                  onClick: (_act, c2) => {
                                    if (!worktreeAllowed) return;
                                    this.worktreeMode = opt.value;
                                    if (
                                      !isScratch &&
                                      this.folder &&
                                      (opt.value === "local" || opt.value === "worktree")
                                    ) {
                                      setRememberedWorktreeMode(this.machine, this.folder, opt.value);
                                    }
                                    if (opt.value === "worktree") {
                                      setInputFocusTracked(this.branchInput, true);
                                      setInputFocusTracked(this.searchInput, false);
                                      this.branchInput.focus();
                                    } else {
                                      setInputFocusTracked(this.searchInput, true);
                                      setInputFocusTracked(this.branchInput, false);
                                      this.searchInput.focus();
                                    }
                                    c2.notify();
                                  },
                                },
                              });
                              return h_flex()
                                .id(`nt-mode-${opt.value}`)
                                .w(68)
                                .h_full()
                                .items_center()
                                .justify_center()
                                .bg(on ? c.selected : c.popover)
                                .when(worktreeAllowed, (el) =>
                                  el
                                    .cursor_pointer()
                                    .hover((sh) => {
                                      if (!on) sh.bg(c.hover);
                                    })
                                    .on_click((_e, c2) => {
                                      this.worktreeMode = opt.value;
                                      if (
                                        !isScratch &&
                                        this.folder &&
                                        (opt.value === "local" || opt.value === "worktree")
                                      ) {
                                        setRememberedWorktreeMode(this.machine, this.folder, opt.value);
                                      }
                                      if (opt.value === "worktree") {
                                        setInputFocusTracked(this.branchInput, true);
                                        setInputFocusTracked(this.searchInput, false);
                                        this.branchInput.focus();
                                      } else {
                                        setInputFocusTracked(this.searchInput, true);
                                        setInputFocusTracked(this.branchInput, false);
                                        this.searchInput.focus();
                                      }
                                      c2.notify();
                                    })
                                )
                                .child(
                                  div()
                                    .text_size(UI.fsSub)
                                    .font_medium()
                                    .text_color(on && worktreeAllowed ? c.fg : c.muted)
                                    .child(opt.label)
                                );
                            })
                          )
                      )
                      .child(div().flex_1().h_full().bg(c.chrome))
                      // Slot 3: Fixed 100px Full-Bleed Primary Start CTA
                      .child(
                        zedBtn(c, {
                          id: "nt-start",
                          label: t("newThread.start"),
                          icon: "play",
                          kbd: "↵",
                          variant: "primary",
                          flush: true,
                          minW: 100,
                          disabled: noMatches || this._submitting || !getMachineHealth(this.machine).online,
                          onClick: (_e, c2) => this.triggerSubmit(c2),
                        })
                      )
                  )
              )
          )
          // Floating Agent Menu Popover (zero shift on parent layout)
          .when(this.showAgents, (el) =>
            el
              .child(
                (() => {
                  qaNode({
                    id: "nt-agent-backdrop",
                    role: "button",
                    label: "Close agent menu",
                    handlers: {
                      onClick: (_act, c2) => {
                        this.showAgents = false;
                        this.searchInput.focus();
                        c2.notify();
                      },
                    },
                  });
                  return div()
                    .id("nt-agent-backdrop")
                    .absolute()
                    .top(0)
                    .left(0)
                    .size_full()
                    .on_click((_e, c2) => {
                      this.showAgents = false;
                      this.searchInput.focus();
                      c2.notify();
                    });
                })()
              )
              .child(
                div()
                  .absolute()
                  .left(10)
                  .bottom(42)
                  .child(
                    zedFloatCard(c, {
                      id: "nt-agent-popover",
                      width: 204,
                      radius: 0,
                      bg: c.popover,
                      elevation: "popup",
                      child: v_flex()
                        .w_full()
                        .py(3)
                        .gap(0)
                        .children(
                          AGENT_CHOICES.map((k, idx) => {
                            const on = this.agent === k;
                            const notInstalled = this.installedMap[k] === false;
                            const def = AGENT_DEFS[k] || {
                              id: k,
                              name: t("newThread.shell"),
                              icon: I("terminal"),
                              tint: true,
                              color: c.muted,
                            };
                            qaNode({
                              id: `nt-ag-${k}`,
                              role: "row",
                              label: def.name,
                              selected: on,
                              handlers: {
                                onClick: (_act, c2) => {
                                  this.agent = k;
                                  this.showAgents = false;
                                  this.searchInput.focus();
                                  c2.notify();
                                },
                              },
                            });
                            return h_flex()
                              .id(`nt-ag-${k}`)
                              .w_full()
                              .h(28)
                              .px(9)
                              .gap(7)
                              .items_center()
                              .justify_between()
                              .border_l(on ? 3 : 0)
                              .border_color(c.accent)
                              .bg(on ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000")
                              .opacity(notInstalled && !on ? 0.5 : 1)
                              .cursor_pointer()
                              .tooltip(
                                notInstalled
                                  ? t("newThread.notDetectedOn", { host: formatHostLabel(this.machine) })
                                  : def.name
                              )
                              .hover((sh) => {
                                if (!on) sh.bg(c.hover);
                              })
                              .on_click((_e, c2) => {
                                this.agent = k;
                                this.showAgents = false;
                                this.searchInput.focus();
                                c2.notify();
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
                              .when(on, (e2) =>
                                e2.child(svg(I("check")).w(13).h(13).flex_none().text_color(c.accentText))
                              );
                          })
                        ),
                    })
                  )
              )
          ),
      });
    }, this._scope);
  }
}
