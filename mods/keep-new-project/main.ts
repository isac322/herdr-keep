import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState, ScrollHandle } from "gpui-base";
import { props, closeOverlay, pickFolder, run, notify, home, checking } from "herdr";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  getSettings,
  updateSettings,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  openProjectHome,
  bindingPrefKey,
  getMachineHealth,
  getCachedMachineHome,
  isMachineOnline,
  refreshGitInfo,
  formatHostLabel,
  getRememberedBrowsePath,
  getMachineSettings,
  hasMachineOverride,
  isMacPlatform,
  renderProjectIcon,
  refreshMachinesList,
  getMachineOptions,
  expandMachinePath,
  statMachinePath,
  normalizeFolderPath,
  canonicalComparePath,
  normalizeRepoRemoteIdentity,
  isWindowsDrivePath,
  resolveProjectsBaseDir,
  parseGitCloneUrl,
  cloneGitRepository,
  discoverMachineRepos,
  registerProject,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedPill,
  zedKbd,
  zedDialogFrame,
  createViewScope,
  AsyncLoader,
  normalizeKey,
  trackInputFocus,
  flexTruncateText,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  t,
  qaNode,
  qaScroll,
  setQaScopeMeta,
  withFrameSnapshot,
  type UnifiedProject,
} from "../../src/keep_core.ts";
import { FolderBrowserController } from "../../src/keep_folder_browser.ts";

type NewProjectItem =
  | {
      kind: "clone";
      id: string;
      url: string;
      repoName: string;
      name: string;
      displayPath: string;
      destPath: string;
      badge: string;
      icon: string;
      isClone: boolean;
    }
  | {
      kind: "path";
      id: string;
      name: string;
      path: string;
      displayPath: string;
      badge: string;
      icon: string;
      isPath: boolean;
    }
  | ({
      kind: "repo";
      id: string;
      icon: null;
      name: string;
      path: string;
      displayPath?: string;
      branch?: string | null;
    } & Record<string, any>);

export default class KeepNewProject extends View {
  _closed!: boolean;
  _keepLayoutRequired!: boolean;
  _scope!: ViewScope | null;
  _loader!: AsyncLoader;
  _submitting!: boolean;
  machine!: string | null;
  openTabNow!: boolean;
  browsing!: boolean;
  query!: string;
  selectedIdx!: number;
  discoveredRepos!: Array<Record<string, any>>;
  scanning!: boolean;
  error!: string | null;
  cloneBase!: string;
  fallbackNotice!: string | null;
  linkProjectId!: string | null;
  browser!: FolderBrowserController;
  queryInput!: InputState;
  listScroll!: ScrollHandle | null;
  handle!: FocusHandle;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._closed = false;
    const p = props() || {};
    this._scope = createViewScope(this, cx, {
      modName: "keep-new-project",
      overlay: (_props?.overlay ?? p?.overlay) as string | undefined,
      autoReconnect: false,
    });
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this._loader = new AsyncLoader({
      view: this,
      fields: { loading: "scanning", loadingMore: null, showLoading: null, error: "error" } as unknown as NonNullable<
        ConstructorParameters<typeof AsyncLoader>[0]
      >["fields"],
    });
    this._submitting = false;
    const s = getSettings();
    if (p.machine !== undefined) {
      this.machine = p.machine || null;
      this.fallbackNotice = null;
    } else {
      const remHost = s.lastAddProjectMachine ?? null;
      if (remHost && !isMachineOnline(remHost)) {
        this.machine = null;
        this.fallbackNotice = t("newProject.offlineHostFallback");
      } else {
        this.machine = remHost;
        this.fallbackNotice = null;
      }
    }
    this.openTabNow = p.openTabNow !== undefined ? Boolean(p.openTabNow) : s.addProjectOpenHome !== false;
    this.browsing = Boolean(p.openBrowser);
    this.query = "";
    this.selectedIdx = 0;
    this.discoveredRepos = [];
    this.scanning = false;
    this.error = null;
    this.cloneBase = "";
    const linkedUProj = p.linkProjectKey ? findUnifiedProjectByKey(String(p.linkProjectKey)) : null;
    this.linkProjectId = linkedUProj?.projectId || null;

    this.browser = new FolderBrowserController({ scope: this._scope });
    this.browser.pathInput.on("submit", (_e, c2) => {
      const target = this.browser.pathInput.value().trim() || "~";
      const runNav = (c3: AsyncContext) => this.browser.navigate(target, c3);
      if (this._scope?.spawn) this._scope.spawn(runNav);
      else c2.spawn(runNav);
    });

    const initialQ = linkedUProj?.remote?.url || "";
    this.queryInput = trackInputFocus(
      InputState.new({ placeholder: t("newProject.searchPlaceholder"), value: initialQ }),
      { initialFocused: !this.browsing }
    );
    if (initialQ) this.query = initialQ;
    this.listScroll = ScrollHandle.new();
    this.queryInput.on("change", (_e, c2) => {
      this.query = this.queryInput.value();
      this.selectedIdx = 0;
      this.error = null;
      c2.notify();
    });
    this.queryInput.on("submit", (_e, c2) => this.triggerSubmit(c2));

    this.handle = cx.focus_handle();
    if (this.browsing) {
      this.browser.filterInput.focus();
    } else {
      this.queryInput.focus();
    }

    if (!checking()) {
      this._scope.after(40, () => {
        if (!this._closed && !this.browsing) {
          this.queryInput?.focus();
        }
      });
      this._scope.spawn(async (c2, isClosed) => {
        if (this.browsing) {
          this.browser.open(this.machine, this.getBrowserStartDir(p.folder), c2);
          this.browser.filterInput.focus();
          c2.notify();
          await refreshMachinesList();
          if (isClosed()) return;
          const cfg = getMachineSettings(this.machine)?.projectsBaseDir?.trim() || "";
          if (!this.machine && cfg) {
            this.cloneBase = await resolveProjectsBaseDir(this.machine).catch(() => "");
          }
          if (!isClosed()) c2.notify();
        } else {
          await refreshMachinesList();
          if (isClosed()) return;
          c2.notify();
          await this.loadHostData(c2);
        }
      });
    }
  }

  close(): void {
    this._closed = true;
    this._loader?.cancel();
    this._scope?.close();
    this._scope = null;
    this.queryInput?.release();
    this.listScroll?.release();
    this.listScroll = null;
    this.browser?.release();
    this.handle?.release();
  }

  async loadHostData(cx: KeepCx): Promise<void> {
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      return;
    }
    const targetMachine = this.machine;
    await this._loader.run(
      async (isStale) => {
        let scanError: string | null = null;
        const [cb, repos] = await Promise.all([
          resolveProjectsBaseDir(targetMachine).catch(() => ""),
          discoverMachineRepos(targetMachine, {
            onError: (msg) => {
              if (!scanError && msg) scanError = msg;
            },
          }).catch((e: any) => {
            if (!scanError) scanError = e?.message || t("daemon.offline");
            return [];
          }),
        ]);
        if (isStale() || this._closed || !isKeepLayoutActive() || (this.machine ?? null) !== (targetMachine ?? null)) {
          if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return null;
        }
        this.cloneBase = cb || "";
        this.discoveredRepos = Array.isArray(repos) ? repos : [];
        if (this.selectedIdx >= this.getItems().length) this.selectedIdx = 0;
        if (this.discoveredRepos.length === 0 && scanError) return { error: scanError };
        return null;
      },
      { cx, showLoadingDelayMs: 0 }
    );
  }

  selectMachine(name: string | null, cx: KeepCx): void {
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      cx.notify();
      return;
    }
    const next = name || null;
    if ((this.machine ?? null) === next) {
      this.queryInput.focus();
      return;
    }
    this._loader?.cancel();
    this.machine = next;
    this.error = null;
    this.selectedIdx = 0;
    this.discoveredRepos = [];
    this.cloneBase = "";
    this.fallbackNotice = null;
    if (getMachineHealth(next).online) {
      updateSettings({ lastAddProjectMachine: next });
    }
    this.queryInput.focus();
    cx.notify();
    if (!checking()) {
      this._scope?.spawn(async (c2) => this.loadHostData(c2));
    }
  }

  async finishAdd({
    folder,
    name = null,
    machine = this.machine,
  }: {
    folder?: string | null;
    name?: string | null;
    machine?: string | null;
  }): Promise<void> {
    if (!folder || !isKeepLayoutActive()) return;
    const saved = registerProject({ name: name ?? undefined, folder, machine: machine ?? null });
    if (this.openTabNow && !checking() && getMachineHealth(machine ?? null).online) {
      await refreshGitInfo(folder, machine ?? null).catch(() => null);
      if (this._closed || !isKeepLayoutActive()) return;
    }
    if (this.openTabNow) {
      const bKey = bindingPrefKey(machine ?? null, folder);
      const uProj = findUnifiedProjectByKey(bKey);
      const opened = openProjectHome(uProj?.projectId || saved?.key || bKey, { bindingKey: bKey });
      if (!opened) {
        run("space.new", {
          name: saved?.name || name || undefined,
          folder,
          machine: machine ?? "",
          focus: true,
        });
      }
    }
    closeOverlay(props()?.overlay);
  }

  getBrowserStartDir(explicitFolder: string | null = null): string {
    if (explicitFolder && String(explicitFolder).trim()) return String(explicitFolder).trim();
    const remBrowse = getRememberedBrowsePath(this.machine);
    if (remBrowse) return remBrowse;
    const cfg = getMachineSettings(this.machine)?.projectsBaseDir?.trim() || "";
    if (!this.machine) {
      return cfg ? this.cloneBase || home() : home();
    }
    if (cfg && (cfg.startsWith("~") || hasMachineOverride(this.machine, "projectsBaseDir"))) {
      return cfg;
    }
    return "~";
  }

  async browse(cx: KeepCx): Promise<void> {
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      cx?.notify?.();
      return;
    }
    if (!this.machine) {
      const picked = await pickFolder({ prompt: t("newProject.pickPrompt") }).catch(() => null);
      if (this._closed || !picked) return;
      if (!isKeepLayoutActive()) {
        this._keepLayoutRequired = true;
        this._scope?.notify?.();
        return;
      }
      await this.finishAdd({ folder: picked, machine: null });
      return;
    }
    this._loader?.cancel();
    this.browsing = true;
    this.error = null;
    this.browser.open(this.machine, this.getBrowserStartDir(), cx);
    this.browser.filterInput.focus();
    cx.notify();
  }

  getItems(): NewProjectItem[] {
    const raw = this.query.trim();
    const parsedClone = parseGitCloneUrl(raw);
    if (parsedClone) {
      const base = normalizeFolderPath(this.cloneBase || "~/workspace").replace(/\/+$/, "");
      const destPath = `${base === "/" ? "" : base}/${parsedClone.repoName}`;
      return [
        {
          kind: "clone",
          id: "np-item-clone",
          url: parsedClone.url,
          repoName: parsedClone.repoName,
          name: t("newProject.cloneRowTitle", { name: parsedClone.repoName }),
          displayPath: destPath,
          destPath,
          badge: "git clone",
          icon: "download",
          isClone: true,
        },
      ];
    }
    if (raw.startsWith("/") || raw.startsWith("~") || isWindowsDrivePath(raw)) {
      const norm = normalizeFolderPath(raw);
      const leaf = norm === "/" ? "/" : norm.split("/").filter(Boolean).pop() || "folder";
      return [
        {
          kind: "path",
          id: "np-item-path",
          name: leaf,
          path: norm,
          displayPath: norm,
          badge: t("newProject.pathPill"),
          icon: "folder",
          isPath: true,
        },
      ];
    }
    const qLower = raw.toLowerCase();
    return this.discoveredRepos
      .filter(
        (r) =>
          !qLower ||
          r.name.toLowerCase().includes(qLower) ||
          (r.displayPath || r.path || "").toLowerCase().includes(qLower) ||
          (r.branch || "").toLowerCase().includes(qLower)
      )
      .map((r, i) => ({
        ...r,
        kind: "repo" as const,
        id: `np-repo-${i}`,
        name: String(r.name || ""),
        path: String(r.path || ""),
        icon: null,
      }));
  }

  getMatchedItemInfo(
    item: NewProjectItem,
    targetMachine: string | null,
    existingUnified: UnifiedProject[]
  ): {
    rawPath: string;
    canonPath: string;
    boundProj: UnifiedProject | null;
    alreadyBound: boolean;
    matchedUnified: UnifiedProject[];
    willMerge: boolean;
    itemIdentity: string | null;
    branchBadge: string | null;
    displayProj: UnifiedProject | null;
    provenance: { text: string; icon: string; kind: "added" | "merged" | "separate" } | null;
  } {
    const expandPath = (rawP: string | null | undefined): string => {
      const norm = normalizeFolderPath(rawP || "");
      if (!norm) return "";
      if (norm === "~" || norm.startsWith("~/")) {
        const baseH = normalizeFolderPath(targetMachine ? getCachedMachineHome(targetMachine) : home());
        if (baseH && baseH !== "~" && !baseH.startsWith("~/")) {
          const joined = norm === "~" ? baseH : `${baseH === "/" ? "" : baseH}${norm.slice(1)}`;
          return canonicalComparePath(joined, targetMachine);
        }
      }
      return canonicalComparePath(norm, targetMachine);
    };

    const rawPath = item.kind === "clone" ? item.destPath : item.path;
    const canonPath = expandPath(rawPath);
    const matchedDiscovered =
      item.kind === "path" && canonPath
        ? this.discoveredRepos.find((r) => expandPath(r.path) === canonPath) || null
        : null;
    const boundProj = canonPath
      ? existingUnified.find((up) =>
          up.bindings.some((b) => (b.machine ?? null) === (targetMachine ?? null) && expandPath(b.folder) === canonPath)
        ) || null
      : null;
    const alreadyBound = Boolean(boundProj);
    const itemIdentity =
      (matchedDiscovered?.repoIdentity as string | null) ||
      (item.kind === "repo" ? (item.repoIdentity as string | null) || null : null) ||
      (item.kind === "clone" ? normalizeRepoRemoteIdentity(item.url) : null);

    const matchedUnified =
      !alreadyBound && itemIdentity
        ? existingUnified.filter(
            (up) =>
              (up.repoIdentity && up.repoIdentity === itemIdentity) ||
              (up.remote?.url && normalizeRepoRemoteIdentity(up.remote.url) === itemIdentity)
          )
        : [];

    const allMatchedBindings = matchedUnified.flatMap((up) => up.bindings || []);
    const otherHostBindings = allMatchedBindings.filter((b) => (b.machine ?? null) !== (targetMachine ?? null));
    const sameHostOtherFolderBindings = allMatchedBindings.filter(
      (b) => (b.machine ?? null) === (targetMachine ?? null) && expandPath(b.folder) !== canonPath
    );
    const uniqueOtherHosts: string[] = [];
    for (const b of otherHostBindings) {
      const lbl = formatHostLabel(b.machine ?? null);
      if (!uniqueOtherHosts.includes(lbl)) uniqueOtherHosts.push(lbl);
    }

    const groupingMode = getSettings().sidebarProjectGroupingMode || "repository";
    const isGrouped = groupingMode !== "separate";
    const willMerge =
      !alreadyBound && isGrouped && (otherHostBindings.length > 0 || sameHostOtherFolderBindings.length > 0);

    let provenance: { text: string; icon: string; kind: "added" | "merged" | "separate" } | null = null;
    if (alreadyBound) {
      provenance = { text: t("newProject.addedLabel"), icon: "check", kind: "added" };
    } else if (otherHostBindings.length > 0) {
      const firstMachine = otherHostBindings[0].machine ?? null;
      const firstHost = formatHostLabel(firstMachine);
      const hostIcon = firstMachine ? "server" : "monitor";
      if (!isGrouped) {
        provenance = { text: t("newProject.onHostSeparate", { host: firstHost }), icon: hostIcon, kind: "separate" };
      } else if (uniqueOtherHosts.length > 1) {
        provenance = {
          text: t("newProject.onHostsMerged", { host: firstHost, n: uniqueOtherHosts.length - 1 }),
          icon: hostIcon,
          kind: "merged",
        };
      } else {
        const primaryMatch = matchedUnified[0] || null;
        const itemDispName =
          item.kind === "clone" ? item.repoName : (matchedDiscovered?.name as string | undefined) || item.name;
        if (primaryMatch?.name && itemDispName && primaryMatch.name !== itemDispName) {
          provenance = {
            text: t("newProject.onHostMergedNamed", { host: firstHost, name: primaryMatch.name }),
            icon: hostIcon,
            kind: "merged",
          };
        } else {
          provenance = { text: t("newProject.onHostMerged", { host: firstHost }), icon: hostIcon, kind: "merged" };
        }
      }
    } else if (sameHostOtherFolderBindings.length > 0) {
      if (!isGrouped) {
        provenance = {
          text: t("newProject.onHostSeparate", { host: formatHostLabel(targetMachine) }),
          icon: "folder-git",
          kind: "separate",
        };
      } else {
        provenance = { text: t("newProject.onOtherFolderMerged"), icon: "folder-git", kind: "merged" };
      }
    }

    const branchBadge =
      item.kind === "repo"
        ? (item.branch as string | null) || null
        : matchedDiscovered?.branch
          ? String(matchedDiscovered.branch)
          : item.kind === "clone" || item.kind === "path"
            ? item.badge
            : null;
    const displayProj = boundProj || matchedUnified[0] || null;
    return {
      rawPath,
      canonPath,
      boundProj,
      alreadyBound,
      matchedUnified,
      willMerge,
      itemIdentity,
      branchBadge,
      displayProj,
      provenance,
    };
  }

  triggerSubmit(cx: KeepCx | null = null): void {
    if (this._submitting || this._closed) return;
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      cx?.notify?.();
      return;
    }
    if (this._scope?.spawn) {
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
    const items = this.getItems();
    if (items.length === 0) return;
    const idx = Math.max(0, Math.min(this.selectedIdx, items.length - 1));
    const item = items[idx];
    const targetMachine = this.machine;
    const existingUnified = getUnifiedProjects().filter((up) => !up.isScratch);
    const matchInfo = this.getMatchedItemInfo(item, targetMachine, existingUnified);
    if (matchInfo.boundProj) {
      const bKey = bindingPrefKey(targetMachine ?? null, matchInfo.canonPath || matchInfo.rawPath);
      openProjectHome(matchInfo.boundProj.projectId, { bindingKey: bKey });
      closeOverlay(props()?.overlay);
      return;
    }
    this._submitting = true;
    this.error = null;
    cx?.notify?.();

    try {
      if (item.kind === "repo") {
        await this.finishAdd({ folder: item.path, name: item.name, machine: targetMachine });
        return;
      }
      if (item.kind === "path") {
        const expanded = await expandMachinePath(item.path, targetMachine);
        if (this._closed || !isKeepLayoutActive()) {
          if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return;
        }
        const chk = await statMachinePath(expanded, targetMachine).catch(() => null);
        if (this._closed || !isKeepLayoutActive()) {
          if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return;
        }
        if (!chk?.isDir) {
          this.error = t("newProject.pathNotFound", { path: expanded || item.path });
          return;
        }
        await this.finishAdd({ folder: chk.canonical || chk.expanded || expanded, machine: targetMachine });
        return;
      }
      if (item.kind === "clone") {
        const destExpanded = await expandMachinePath(item.destPath, targetMachine);
        if (this._closed || !isKeepLayoutActive()) {
          if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return;
        }
        const res = await cloneGitRepository({
          url: item.url,
          destFolder: destExpanded,
          machine: targetMachine,
          shouldDispatch: () => !this._closed && isKeepLayoutActive(),
        });
        if (res.aborted) {
          if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return;
        }
        if (!res.ok) {
          if (!this._closed) this.error = res.error || t("newProject.cloneFailed");
          return;
        }
        if (this._closed || !isKeepLayoutActive()) {
          if (!isKeepLayoutActive()) {
            this._keepLayoutRequired = true;
            notify({
              title: t("palette.newProject"),
              body: t("newProject.clonedPendingNotify", { path: res.folder || item.destPath }),
              level: "info",
            });
          }
          return;
        }
        await this.finishAdd({ folder: res.folder, name: item.repoName, machine: targetMachine });
      }
    } finally {
      this._submitting = false;
      if (!this._closed) cx?.notify?.();
    }
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "np-keep-required",
          title: t("palette.newProject"),
          focusHandle: this.handle,
          onClose: () => closeOverlay(props()?.overlay),
        });
      }

      if (this.browsing) {
        setQaScopeMeta(this._scope, { busy: Boolean(this.browser?.loading) });
        return zedDialogFrame(c, {
          id: "keep-new-project-card",
          width: 600,
          height: 440,
          onClose: () => {
            this.browser.commitRememberedPath();
            this.browsing = false;
            this.queryInput.focus();
            cx.notify();
          },
          focusHandle: this.handle,
          onKeyDown: (ev, c2) => {
            const nk = normalizeKey(ev);
            if (nk.key === "escape" && nk.unmodified) {
              c2?.stop_propagation?.();
              this.browser.commitRememberedPath();
              this.browsing = false;
              this.queryInput.focus();
              (c2 || cx).notify();
            }
          },
          child: this.browser.render(
            c,
            {
              onCancel: (c2) => {
                this.browser.commitRememberedPath();
                this.browsing = false;
                this.queryInput.focus();
                (c2 || cx).notify();
              },
              onSelect: (chosen, c2) => {
                this.browser.commitRememberedPath();
                if (!isKeepLayoutActive()) {
                  this._keepLayoutRequired = true;
                  (c2 || cx).notify();
                  return;
                }
                this.browsing = false;
                this.finishAdd({ folder: chosen, machine: this.machine });
              },
            },
            cx
          ),
        });
      }

      const showFavicons = getSettings().showRepoFavicons !== false;
      const machineOpts = getMachineOptions();

      const items = this.getItems();
      const safeIdx = items.length > 0 ? Math.max(0, Math.min(this.selectedIdx, items.length - 1)) : -1;
      const noMatches = items.length === 0;
      const existingUnified = getUnifiedProjects().filter((up) => !up.isScratch);
      const activeItem = safeIdx >= 0 ? items[safeIdx] : null;
      const activeMatch = activeItem
        ? this.getMatchedItemInfo(activeItem, this.machine ?? null, existingUnified)
        : null;
      const selectedAlreadyBound = Boolean(activeMatch?.alreadyBound);
      const selectedWillMerge = Boolean(activeMatch?.willMerge);
      const curHealth = getMachineHealth(this.machine);
      const machineNotice = !curHealth.online
        ? t("projectHome.offlineMachineNotice", { host: formatHostLabel(this.machine) })
        : this.fallbackNotice;
      const pickLabel =
        !this.machine && isMacPlatform()
          ? t("newProject.finderBtn")
          : this.machine
            ? t("newProject.browseRemoteBtn")
            : t("newProject.browse");

      return zedDialogFrame(c, {
        id: "keep-new-project-card",
        width: 520,
        height: 400,
        onClose: () => closeOverlay(props()?.overlay),
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) {
            c2?.stop_propagation?.();
            if (this.query.length > 0) {
              this.query = "";
              this.error = null;
              this.selectedIdx = 0;
              this.queryInput.set_value("");
              this.queryInput.focus();
              c2.notify();
            } else {
              closeOverlay(props()?.overlay);
            }
          } else if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified && items.length > 0) {
            c2?.stop_propagation?.();
            this.selectedIdx = (safeIdx + 1) % items.length;
            this.listScroll?.scroll_to_item?.(this.selectedIdx);
            c2.notify();
          } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified && items.length > 0) {
            c2?.stop_propagation?.();
            this.selectedIdx = (safeIdx - 1 + items.length) % items.length;
            this.listScroll?.scroll_to_item?.(this.selectedIdx);
            c2.notify();
          } else if (nk.key === "enter" && nk.unmodified) {
            c2?.stop_propagation?.();
            this.triggerSubmit(c2);
          }
        },
        child: v_flex()
          .size_full()
          .bg(c.popover)
          .overflow_hidden()
          // 1. Flush Top Host Selector Bar + Full-Bleed Close Key
          .child(
            h_flex()
              .flex_none()
              .h(36)
              .p(0)
              .gap(0)
              .bg(c.chrome)
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .h_full()
                  .p(0)
                  .gap(0)
                  .items_center()
                  .children(
                    machineOpts.map((m) => {
                      const on = (this.machine ?? null) === m.name;
                      const h = getMachineHealth(m.name);
                      const dotColor = h.online
                        ? c.done
                        : h.state === "not_installed" || h.state === "mismatch"
                          ? c.error
                          : c.blocked;
                      const icon = m.name ? "server" : "monitor";
                      const mId = `np-m-${m.name || "local"}`;
                      qaNode({
                        id: mId,
                        role: "tab",
                        label: formatHostLabel(m.name),
                        selected: on,
                        handlers: {
                          onClick: (_act, c2) => this.selectMachine(m.name, c2),
                        },
                      });
                      return h_flex()
                        .id(mId)
                        .h_full()
                        .px(10)
                        .gap(5)
                        .items_center()
                        .bg(on ? c.selected : c.chrome)
                        .border_b(on ? 2 : 0)
                        .border_color(c.accent)
                        .cursor_pointer()
                        .hover((sh) => {
                          if (!on) sh.bg(c.hover);
                        })
                        .on_click((_e, c2) => this.selectMachine(m.name, c2))
                        .child(
                          svg(I(icon))
                            .w(12)
                            .h(12)
                            .text_color(on ? c.accentText : c.muted)
                        )
                        .child(
                          div()
                            .text_size(UI.fsControl)
                            .font_medium()
                            .text_color(on ? c.fg : c.muted)
                            .child(formatHostLabel(m.name))
                        )
                        .when(Boolean(m.name), (el) => el.child(div().w(5).h(5).rounded_full().bg(dotColor)));
                    })
                  )
                  .child(
                    (() => {
                      qaNode({
                        id: "np-m-add",
                        role: "button",
                        label: t("newProject.hostShort"),
                        handlers: {
                          onClick: () => {
                            closeOverlay(props()?.overlay);
                            run("mod.open", { name: "machine-add" });
                          },
                        },
                      });
                      return h_flex()
                        .id("np-m-add")
                        .h_full()
                        .px(8)
                        .gap(4)
                        .items_center()
                        .cursor_pointer()
                        .hover((sh) => sh.bg(c.hover))
                        .on_click(() => {
                          closeOverlay(props()?.overlay);
                          run("mod.open", { name: "machine-add" });
                        })
                        .child(svg(I("plus")).w(12).h(12).text_color(c.muted))
                        .child(
                          div().text_size(UI.fsSub).font_medium().text_color(c.muted).child(t("newProject.hostShort"))
                        );
                    })()
                  )
              )
              .child(
                zedIconBtn(c, {
                  id: "np-close",
                  icon: "x",
                  tip: t("common.close"),
                  flush: true,
                  bg: c.raised,
                  size: 36,
                  iconSize: 14,
                  onClick: () => closeOverlay(props()?.overlay),
                })
              )
          )
          // 2. Stepped Search / Path / Git URL Input + Flush Browse Button
          .child(
            zedInputBar(c, {
              id: "np-query-bar",
              input: this.queryInput,
              cx,
              h: 36,
              flush: true,
              textSize: UI.fsBody,
              leading: h_flex()
                .flex_none()
                .w(34)
                .h_full()
                .items_center()
                .justify_center()
                .child(svg(I("search")).w(14).h(14).text_color(c.muted)),
              trailing: [
                this.query.length > 0 &&
                  zedIconBtn(c, {
                    id: "np-query-clear",
                    icon: "x",
                    tip: t("browser.clearFilterTip"),
                    flush: true,
                    size: 32,
                    iconSize: 12,
                    onClick: (_e, c2) => {
                      this.query = "";
                      this.error = null;
                      this.selectedIdx = 0;
                      this.queryInput.set_value("");
                      this.queryInput.focus();
                      c2.notify();
                    },
                  }),
                zedBtn(c, {
                  id: "np-browse",
                  label: pickLabel,
                  icon: "folder",
                  flush: true,
                  minW: 88,
                  onClick: (_e, c2) => {
                    const runBrowse = (c3: AsyncContext) => this.browse(c3);
                    if (this._scope?.spawn) this._scope.spawn(runBrowse);
                    else c2.spawn(runBrowse);
                  },
                }),
              ],
            })
          )
          // 3. Borderless Zebra Repo / Action List
          .when(Boolean(machineNotice), (el) =>
            el.child(
              h_flex()
                .id("np-offline-fallback")
                .flex_none()
                .w_full()
                .px(11)
                .py(5)
                .gap(6)
                .bg(c.blockedSurface)
                .items_center()
                .child(svg(I("alert-circle")).w(12).h(12).flex_none().text_color(c.blocked))
                .child(flexTruncateText(machineNotice!, { size: UI.fsMeta, color: c.blocked }))
            )
          )
          .child(
            (() => {
              setQaScopeMeta(this._scope, { busy: Boolean(this._submitting || this.scanning) });
              qaScroll("np-list", this.listScroll);
              return v_flex()
                .id("np-list")
                .track_scroll(this.listScroll!)
                .flex_1()
                .min_h(0)
                .overflow_y_scrollbar()
                .p(0)
                .gap(0)
                .bg(c.popover)
                .when(this.scanning && items.length === 0 && !this.query.trim(), (el) =>
                  el.child(
                    div().px(12).py(14).text_size(UI.fsControl).text_color(c.dim).child(t("newProject.scanning"))
                  )
                )
                .when(!this.scanning && items.length === 0, (el) =>
                  el.child(
                    div().px(12).py(14).text_size(UI.fsControl).text_color(c.dim).child(t("newProject.noMatches"))
                  )
                )
                .children(
                  items.map((item, i) => {
                    const on = i === safeIdx;
                    const match = this.getMatchedItemInfo(item, this.machine ?? null, existingUnified);
                    const badgeTxt = match.branchBadge;
                    const prov = match.provenance;
                    const provColor =
                      prov?.kind === "merged" ? c.accentText : prov?.kind === "separate" ? c.muted : c.dim;
                    const displayPath = item.displayPath || (item.kind !== "clone" ? item.path : "") || "";
                    qaNode({
                      id: item.id,
                      role: "row",
                      label: item.name,
                      selected: on,
                      handlers: {
                        onClick: (_act, c2) => {
                          this.selectedIdx = i;
                          this.error = null;
                          this.queryInput.focus();
                          c2?.notify?.();
                        },
                        onDoubleClick: (_act, c2) => {
                          this.selectedIdx = i;
                          this.error = null;
                          this.queryInput.focus();
                          this.triggerSubmit(c2);
                        },
                      },
                    });
                    return (
                      v_flex()
                        .id(item.id)
                        .w_full()
                        .flex_none()
                        .h(46)
                        .px(11)
                        .border_l(on ? 3 : 0)
                        .border_color(c.accent)
                        .bg(on ? c.selected : i % 2 === 1 ? c.rowAlt : "#00000000")
                        .justify_center()
                        .gap(2)
                        .cursor_pointer()
                        .hover((sh) => {
                          if (!on) sh.bg(c.hover);
                        })
                        .on_click((ev, c2) => {
                          this.selectedIdx = i;
                          this.error = null;
                          this.queryInput.focus();
                          c2.notify();
                          if (ev?.click_count >= 2) this.triggerSubmit(c2);
                        })
                        // Line 1: [16px icon] name ... [branch zedPill maxW:154] [↵]
                        .child(
                          h_flex()
                            .w_full()
                            .min_w(0)
                            .items_center()
                            .justify_between()
                            .gap(8)
                            .child(
                              h_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(8)
                                .items_center()
                                .child(
                                  item.icon
                                    ? div()
                                        .w(16)
                                        .h(16)
                                        .bg(c.raised)
                                        .flex_none()
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .child(svg(I(item.icon)).w(11).h(11).text_color(c.accentText))
                                    : renderProjectIcon(item.name, {
                                        size: 16,
                                        c,
                                        showFavicons,
                                        color: (match.displayProj?.color as `#${string}` | null) || null,
                                        faviconPath: match.displayProj?.faviconPath || null,
                                        faviconMachine: match.displayProj?.faviconMachine ?? null,
                                        icon: match.displayProj?.icon || null,
                                        seed:
                                          match.itemIdentity ||
                                          match.displayProj?.repoIdentity ||
                                          match.canonPath ||
                                          item.name,
                                      })
                                )
                                .child(
                                  flexTruncateText(item.name, {
                                    size: UI.fsBody,
                                    weight: "medium",
                                    color: on ? c.fg : c.muted,
                                    flex: false,
                                  })
                                )
                            )
                            .child(
                              h_flex()
                                .flex_none()
                                .gap(6)
                                .items_center()
                                .when(Boolean(badgeTxt), (e2) =>
                                  e2.child(
                                    zedPill(c, {
                                      label: badgeTxt!,
                                      tone:
                                        item.kind === "repo" || match.branchBadge !== item.badge ? "done" : "neutral",
                                      surface: "raised",
                                      size: "xs",
                                      maxW: 154,
                                    })
                                  )
                                )
                                .child(
                                  h_flex()
                                    .w(18)
                                    .flex_none()
                                    .items_center()
                                    .justify_center()
                                    .when(on, (e2) => e2.child(zedKbd(c, "↵")))
                                )
                            )
                        )
                        // Line 2 (pl 24): displayPath ... [icon + quiet provenance]
                        .child(
                          h_flex()
                            .w_full()
                            .min_w(0)
                            .pl(24)
                            .items_center()
                            .justify_between()
                            .gap(8)
                            .child(
                              flexTruncateText(displayPath, {
                                size: UI.fsMeta,
                                color: c.dim,
                              })
                            )
                            .when(Boolean(prov), (e2) =>
                              e2.child(
                                h_flex()
                                  .max_w(260)
                                  .min_w(0)
                                  .overflow_hidden()
                                  .gap(4)
                                  .items_center()
                                  .child(svg(I(prov!.icon)).w(11).h(11).flex_none().text_color(provColor))
                                  .child(
                                    div()
                                      .min_w(0)
                                      .truncate()
                                      .text_size(UI.fsMeta)
                                      .text_color(provColor)
                                      .child(prov!.text)
                                  )
                              )
                            )
                        )
                    );
                  })
                );
            })()
          )
          // Inline validation / clone error banner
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
                .child(flexTruncateText(this.error, { size: UI.fsSub, color: c.error }))
            )
          )
          // 4. Full-Bleed Footer Bar
          .child(
            h_flex()
              .flex_none()
              .w_full()
              .h(36)
              .p(0)
              .gap(0)
              .bg(c.chrome)
              .items_center()
              .justify_between()
              .child(
                (() => {
                  qaNode({
                    id: "np-open-tab",
                    role: "toggle",
                    label: t("newProject.openHomeAfterAdd"),
                    checked: this.openTabNow,
                    handlers: {
                      onClick: (_act, c2) => {
                        this.openTabNow = !this.openTabNow;
                        updateSettings({ addProjectOpenHome: this.openTabNow });
                        this.queryInput.focus();
                        c2?.notify();
                      },
                    },
                  });
                  return h_flex()
                    .id("np-open-tab")
                    .h_full()
                    .px(11)
                    .gap(6)
                    .items_center()
                    .bg(this.openTabNow ? c.selected : c.chrome)
                    .cursor_pointer()
                    .hover((sh) => sh.bg(c.hover))
                    .on_click((_e, c2) => {
                      this.openTabNow = !this.openTabNow;
                      updateSettings({ addProjectOpenHome: this.openTabNow });
                      this.queryInput.focus();
                      c2.notify();
                    })
                    .child(
                      div()
                        .w(14)
                        .h(14)
                        .rounded(0)
                        .border_1()
                        .border_color(this.openTabNow ? c.accent : c.borderStrong)
                        .bg(this.openTabNow ? c.accent : "#00000000")
                        .flex()
                        .items_center()
                        .justify_center()
                        .when(this.openTabNow, (e2) => e2.child(svg(I("check")).w(10).h(10).text_color(c.accentFg)))
                    )
                    .child(
                      div()
                        .text_size(UI.fsControl)
                        .font_medium()
                        .text_color(this.openTabNow ? c.fg : c.muted)
                        .child(t("newProject.openHomeAfterAdd"))
                    );
                })()
              )
              .child(
                zedBtn(c, {
                  id: "np-submit",
                  label: selectedAlreadyBound
                    ? t("projectHome.openTip")
                    : this._submitting
                      ? t("newProject.cloning")
                      : selectedWillMerge
                        ? t("newProject.ctaLinkAdd")
                        : `+ ${t("newProject.addBtn")}`,
                  kbd: this._submitting ? null : "↵",
                  variant: "primary",
                  flush: true,
                  minW: 108,
                  disabled: noMatches || this._submitting,
                  onClick: (_e, c2) => this.triggerSubmit(c2),
                })
              )
          ),
      });
    }, this._scope);
  }
}
