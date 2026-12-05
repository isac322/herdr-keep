import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { props, closeOverlay, spaces, focused, knownAgents, home, checking } from "herdr";
import type { SpaceInfo } from "herdr";
import type { KeepCx, ProjectMeta, ViewScope } from "../../src/keep_types.ts";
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
} from "../../src/keep_core.ts";

const AGENT_CHOICES = ["claude", "codex", "omp", "omo", "agy", "shell"];

type NewThreadTargetItem = ProjectMeta & {
  key: string;
  name: string;
  isScratch: boolean;
  machine?: string | null;
  folder?: string;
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
  installedMap!: Record<string, boolean>;
  agent!: string;
  worktreeMode!: string;
  isScratch!: boolean;
  selectedProjKey!: string;
  spaceId!: string | null;
  machine!: string | null;
  folder!: string;
  isGit!: boolean;
  searchInput!: InputState;
  branchInput!: InputState;
  handle!: FocusHandle;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._closed = false;
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this._scope = null;
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }
    this._keepLayoutRequired = false;
    this._scope = createViewScope(this, cx);
    this._submitting = false;
    this._seedGen = 0;
    this._branchGen = 0;
    this.branches = [];
    this.branchesLoading = false;
    this.error = null;
    this.query = "";
    this.showAgents = false;
    this.installedMap = {};

    const st = getState();
    const p = props() || {};
    const savedAgent = p.agent || st.ui?.lastAgent || "claude";
    this.agent = AGENT_CHOICES.includes(savedAgent) ? savedAgent : "claude";
    this.worktreeMode = "local";

    const projects = getAllProjects().filter((pr) => !pr.isScratch && pr.key !== SCRATCH_PROJECT_KEY);
    const curFocus = focused();
    const curSpace =
      spaces().find((s) => s.id === (p.projectSpaceId || curFocus?.space)) || spaces().find((s) => s.active) || null;
    const matchedProj = p.isScratch
      ? null
      : (p.projectKey ? projects.find((pr) => pr.key === p.projectKey) : null) ||
        (p.projectSpaceId ? projects.find((pr) => (pr.spaceIds || []).includes(p.projectSpaceId)) : null) ||
        (curSpace ? projects.find((pr) => (pr.spaceIds || []).includes(curSpace.id)) : null) ||
        projects[0] ||
        null;

    this.applyTarget(matchedProj, {
      forceScratch: Boolean(p.isScratch) || !matchedProj,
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
    this.handle?.release();
  }

  applyTarget(
    proj: ProjectMeta | null,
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
    const isScr = Boolean(forceScratch || !proj || proj.isScratch || proj.key === SCRATCH_PROJECT_KEY);
    this.isScratch = isScr;
    this.selectedProjKey = isScr || !proj ? SCRATCH_PROJECT_KEY : proj.key;
    this.spaceId = isScr || !proj ? null : spaceId || proj.spaceIds?.[0] || null;
    this.machine =
      machine !== undefined ? machine || null : isScr || !proj ? null : (proj.machine ?? curSpace?.machine ?? null);
    this.folder = isScr || !proj ? "" : folder || proj.folder || curSpace?.folder || (this.machine ? "~" : home());
    this.worktreeMode = "local";
    this.branches = [];
    this.branchesLoading = false;

    const st = getState();
    const cachedGit =
      !isScr && this.folder
        ? st.gitCache?.[locKey(this.machine, this.folder)] ||
          st.gitCache?.[this.folder] ||
          (proj?.root ? st.gitCache?.[locKey(this.machine, proj.root)] || st.gitCache?.[proj.root] : null) ||
          null
        : null;
    this.isGit = Boolean(cachedGit?.isGit || proj?.commonDir);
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
    if (this.isScratch) {
      this._branchGen++;
      this.isGit = false;
      this.branches = [];
      this.branchesLoading = false;
      return;
    }
    const raw = (this.folder || "").trim();
    if (!raw) {
      this._branchGen++;
      this.isGit = false;
      this.branches = [];
      this.branchesLoading = false;
      return;
    }
    const bGen = ++this._branchGen;
    const targetMachine = this.machine ?? null;
    const isStale = () =>
      this._closed ||
      bGen !== this._branchGen ||
      (this.machine ?? null) !== targetMachine ||
      (this.folder || "").trim() !== raw ||
      !isKeepLayoutActive();
    if (isStale()) return;
    const expanded = await expandMachinePath(raw, targetMachine).catch(() => raw);
    if (isStale()) return;
    const gi = await refreshGitInfo(expanded, targetMachine).catch(() => null);
    if (isStale()) return;
    this.isGit = Boolean(gi?.isGit);
    if (!this.isGit) {
      this.worktreeMode = "local";
      this.branches = [];
      this.branchesLoading = false;
      return;
    }
    this.branchesLoading = true;
    const brRes = await listMachineBranches(expanded, targetMachine).catch(() => null);
    if (isStale()) return;
    this.branchesLoading = false;
    this.branches = Array.isArray(brRes?.branches) ? brRes.branches : [];
  }

  getTargetItems(): NewThreadTargetItem[] {
    const all = getAllProjects();
    const repos = all.filter((pr) => !pr.isScratch && pr.key !== SCRATCH_PROJECT_KEY);
    const items: NewThreadTargetItem[] = [
      ...repos.map((pr) => ({ ...pr, key: String(pr.key), name: String(pr.name || ""), isScratch: false })),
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
        (item.folder || "").toLowerCase().includes(q)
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
      this._branchGen++;
      this.isScratch = true;
      this.selectedProjKey = SCRATCH_PROJECT_KEY;
      this.spaceId = null;
      this.folder = "";
      this.isGit = false;
      this.worktreeMode = "local";
      this.branches = [];
      this.branchesLoading = false;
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
    this.spaceId = null;
    this.folder = "";
    this.isGit = false;
    this.worktreeMode = "local";
    this.branches = [];
    this.branchesLoading = false;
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
    const ov = props()?.overlay;
    try {
      const res = await createNewThread({
        projectSpaceId: isScr ? null : this.spaceId || matched?.spaceIds?.[0] || null,
        projectName: isScr ? "No project" : matched?.name || null,
        machine: isScr ? this.machine : (matched?.machine ?? this.machine),
        folder: isScr ? "" : matched?.folder || this.folder,
        name: "",
        worktreeMode: !isScr && this.isGit ? this.worktreeMode : "local",
        branchName: this.branchInput.value().trim(),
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
    const c = C();
    if (this._keepLayoutRequired || !isKeepLayoutActive()) {
      return renderKeepLayoutRequiredDialog(c, {
        id: "nt-keep-required",
        title: t("palette.newThread"),
        focusHandle: this.handle,
        onClose: () => closeOverlay(props()?.overlay),
      });
    }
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
                .flex_1()
                .min_h(0)
                .overflow_y_scrollbar()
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
                    const gi =
                      !item.isScratch && item.folder
                        ? st.gitCache?.[locKey(item.machine ?? null, item.folder)] ||
                          st.gitCache?.[item.folder] ||
                          (item.root
                            ? st.gitCache?.[locKey(item.machine ?? null, item.root)] || st.gitCache?.[item.root]
                            : null) ||
                          null
                        : null;
                    const branchTxt = gi?.isGit && gi?.branch ? gi.branch : null;
                    const label = item.isScratch ? t("common.noProject") : item.name;
                    const rowBg = on ? c.selected : idx % 2 === 1 ? c.rowAlt : "#00000000";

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
                              color: item.color,
                              faviconPath: item.faviconPath,
                            })
                          )
                          .child(
                            flexTruncateText(label, { size: UI.fsBody, weight: "medium", color: on ? c.fg : c.muted })
                          )
                          .when(Boolean(item.machine), (e2) =>
                            e2.child(
                              div().text_size(UI.fsMeta).text_color(c.accentText).flex_none().child(`@${item.machine}`)
                            )
                          )
                      )
                      .child(
                        h_flex()
                          .flex_none()
                          .gap(6)
                          .items_center()
                          .when(Boolean(branchTxt), (e2) => e2.child(zedPill(c, { label: branchTxt!, size: "xs" })))
                          .when(item.isScratch, (e2) =>
                            e2.child(zedPill(c, { label: t("newThread.scratchPill"), size: "xs" }))
                          )
                          // Permanent return-key slot keeps branch/scratch tags aligned across active/inactive rows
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
                  h_flex()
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
                    )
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
                    .when(!noMatches && worktreeAllowed && activeWorktreeMode === "worktree", (el) =>
                      el
                        .child(svg(I("git-branch")).w(13).h(13).flex_none().text_color(c.accentText))
                        .child(
                          div()
                            .text_size(UI.fsMeta)
                            .font_medium()
                            .text_color(c.muted)
                            .flex_none()
                            .child(t("details.branch"))
                        )
                        .child(
                          zedInputField(c, this.branchInput, cx, {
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
                                return h_flex()
                                  .id(`nt-m-${m.name || "local"}`)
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
                                      .text_color(on ? c.fg : c.muted)
                                      .child(m.name ? `@${m.name}` : t("common.thisComputer"))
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
                                    ? `${this.machine ? `@${this.machine}` : t("common.thisComputer")} · ${t("newThread.badgeScratch")}`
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
                      h_flex()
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
                            .child(flexTruncateText(curDef.name, { size: UI.fsControl, weight: "medium", color: c.fg }))
                        )
                        .child(
                          svg(I(this.showAgents ? "chevron-up" : "chevron-down"))
                            .w(11)
                            .h(11)
                            .flex_none()
                            .text_color(c.dim)
                        )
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
                        disabled: noMatches || this._submitting,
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
              div()
                .id("nt-agent-backdrop")
                .absolute()
                .top(0)
                .left(0)
                .size_full()
                .on_click((_e, c2) => {
                  this.showAgents = false;
                  this.searchInput.focus();
                  c2.notify();
                })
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
                                ? t("newThread.notDetectedOn", { host: this.machine || t("common.thisComputer") })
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
  }
}
