import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces } from "herdr";
import type { SpaceInfo } from "herdr";
import type { KeepCx, KeepState, SessionView, ThemePalette, TrackedPr, ViewScope } from "../../src/keep_types.ts";
import {
  ACTION_ICON,
  C,
  I,
  UI,
  createViewScope,
  AsyncLoader,
  normalizeKey,
  flexTruncateText,
  getState,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  listUnifiedRepoPrs,
  projectStorageKey,
  requestSettleThread,
  formatRelativeAge,
  openExternalUrl,
  formatHostLabel,
  listCursorIndex,
  estimateTextW,
  prRepoName,
  prVisual,
  selectThread,
  agentMeta,
  lookupSessionView,
  locKey,
  type MachinePrListResult,
  type UnifiedProject,
  zedBtn,
  zedIconBtn,
  zedDlgHead,
  zedDlgFoot,
  zedDialogFrame,
  zedEmpty,
  zedInertRegion,
  zedListRow,
  zedParentScope,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  getSettings,
  t,
  zedSeg,
  zedScrollRegion,
  setQaScopeMeta,
  safeCloseOverlay,
  withFrameSnapshot,
  overlayProps,
} from "../../src/keep_core.ts";

type PrFilter = "OPEN" | "MERGED" | "CLOSED" | "ALL";

/** Unsettled threads and spaces by branch, so each row looks up its own few. */
type BranchIndex = Map<string, { sessions: SessionView[]; spaces: SpaceInfo[] }>;

/** Room for the message of an empty list. */
const EMPTY_H = 72;
const ERROR_STRIP_H = 80;

interface PullRequestItem {
  number: number;
  title: string;
  state: string;
  url: string;
  headRefName?: string;
  updatedAt: string;
  machine?: string | null;
  [key: string]: any;
}

interface PrErrorItem {
  machine: string | null;
  message: string;
}

const FILTERS: PrFilter[] = ["OPEN", "MERGED", "CLOSED", "ALL"];
const FILTER_LABEL_KEYS: Record<PrFilter, string> = {
  OPEN: "prs.filterOpen",
  MERGED: "prs.filterMerged",
  CLOSED: "prs.filterClosed",
  ALL: "prs.filterAll",
};

export default class KeepPullRequests extends View {
  _scope!: ViewScope | null;
  _loader!: AsyncLoader;
  _closed!: boolean;
  _keepLayoutRequired!: boolean;
  _props!: Record<string, any>;
  filter!: PrFilter;
  loading!: boolean;
  prs!: PullRequestItem[];
  prErrors!: PrErrorItem[];
  listScroll!: ScrollHandle | null;
  handle!: FocusHandle;
  /** Row under the arrow keys; -1 before the first press. */
  private at = -1;
  private hovered: string | null = null;

  private liveProps(initial?: Record<string, any> | null): Record<string, any> {
    return overlayProps(this, initial);
  }

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._closed = false;
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-prs",
      overlay: p.overlay as string | undefined,
      autoReconnect: false,
    });
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this.listScroll = null;
      return;
    }
    this._keepLayoutRequired = false;
    this._loader = new AsyncLoader({ view: this });
    this.listScroll = ScrollHandle.new();
    this.filter = "OPEN";
    this.loading = true;
    this.prs = [];
    this.prErrors = [];
    this._scope.spawn((c2) => this.loadPrs(c2));
  }

  close(): void {
    this._closed = true;
    this._loader?.cancel();
    this._scope?.close();
    this._scope = null;
    this.listScroll?.release();
    this.listScroll = null;
    this.handle?.release();
  }

  /** The project the dialog was opened for; null lists every project. */
  private scopeProject(st: KeepState, allSpaces: SpaceInfo[]): UnifiedProject | null {
    const id = this.liveProps().projectId as string | undefined;
    return id ? findUnifiedProjectByKey(id, st, allSpaces) : null;
  }

  async loadPrs(cx: KeepCx | null = null): Promise<void> {
    if (!isKeepLayoutActive()) {
      this._keepLayoutRequired = true;
      this._scope?.notify?.();
      return;
    }
    await this._loader.run(
      async (isStale) => {
        if (!isKeepLayoutActive()) {
          this._keepLayoutRequired = true;
          return null;
        }
        const st = getState();
        const s = getSettings();
        const targetProj = this.scopeProject(st, spaces());
        const projectsToQuery = targetProj
          ? [targetProj]
          : getUnifiedProjects(st, spaces(), s).filter((up) => !up.isScratch);
        if (!isKeepLayoutActive()) {
          this._keepLayoutRequired = true;
          return null;
        }
        const res: MachinePrListResult =
          projectsToQuery.length > 0
            ? await listUnifiedRepoPrs(projectsToQuery)
            : Object.assign([] as PullRequestItem[], { errors: [] as PrErrorItem[] });
        if (isStale() || this._closed || !isKeepLayoutActive()) {
          if (!this._closed && !isKeepLayoutActive()) this._keepLayoutRequired = true;
          return null;
        }
        this.prs = this.sortPrs(Array.isArray(res) ? res : []);
        this.at = -1;
        this.prErrors = Array.isArray(res?.errors) ? res.errors : [];
        return null;
      },
      { cx, showLoadingDelayMs: 0 }
    );
  }

  private indexBranches(st: KeepState, allSpaces: SpaceInfo[]): BranchIndex {
    const index: BranchIndex = new Map();
    const at = (branch: string) => {
      let entry = index.get(branch);
      if (!entry) {
        entry = { sessions: [], spaces: [] };
        index.set(branch, entry);
      }
      return entry;
    };
    for (const m of Object.values(st.sessions || {})) {
      if (m.shelf === "settled" || m.shelf === "archived") continue;
      const snap = m.snapshot?.branch;
      if (snap) at(snap).sessions.push(m);
      if (m.branch && m.branch !== snap) at(m.branch).sessions.push(m);
    }
    for (const sp of allSpaces) {
      const gi = st.gitCache?.[locKey(sp.machine ?? null, sp.folder)] || st.gitCache?.[sp.folder];
      const branch = gi?.branch || sp.branch;
      if (branch) at(branch).spaces.push(sp);
    }
    return index;
  }

  /** The live thread on this pull request's branch, if one is open. */
  private matchThread(
    pr: PullRequestItem,
    st: KeepState,
    allSpaces: SpaceInfo[],
    branches: BranchIndex
  ): string | null {
    const onBranch = pr.headRefName ? branches.get(pr.headRefName) : null;
    if (!onBranch) return null;
    const prRepoId = typeof pr.repoIdentity === "string" && pr.repoIdentity ? pr.repoIdentity : null;
    const matchesRepo = (m: string | null, dir: string | null | undefined): boolean => {
      if (!prRepoId) return true;
      const gi = dir ? st.gitCache?.[locKey(m, dir)] || st.gitCache?.[dir] : null;
      if (gi?.repoIdentity) return gi.repoIdentity === prRepoId;
      const up = dir ? findUnifiedProjectByKey(projectStorageKey(m, dir), st, allSpaces) : null;
      if (up?.repoIdentity) return up.repoIdentity === prRepoId;
      if (pr.repoRoot && dir) return (m ?? null) === (pr.machine ?? null) && dir === pr.repoRoot;
      return true;
    };
    const bySnap = onBranch.sessions.find((m) =>
      matchesRepo(m.machine ?? m.snapshot?.machine ?? null, m.snapshot?.cwd)
    );
    if (bySnap?.id) return bySnap.id;
    for (const sp of onBranch.spaces) {
      const m = sp.machine ?? null;
      const gi = st.gitCache?.[locKey(m, sp.folder)] || st.gitCache?.[sp.folder] || null;
      if (!matchesRepo(m, gi?.root || sp.folder)) continue;
      const liveTab = (sp.tabs || []).find((tb) => {
        const sObj = st.sessions?.[tb.id];
        return sObj?.shelf !== "settled" && sObj?.shelf !== "archived";
      });
      if (liveTab?.id) return liveTab.id;
    }
    return null;
  }

  /** Pull requests of open threads first, then the latest. Settled at load, so no row moves on Settle. */
  private sortPrs(prs: PullRequestItem[]): PullRequestItem[] {
    const st = getState();
    const allSpaces = spaces();
    const branches = this.indexBranches(st, allSpaces);
    return prs
      .map((pr) => ({
        pr,
        linked: this.matchThread(pr, st, allSpaces, branches) != null,
        at: Date.parse(pr.updatedAt),
      }))
      .sort((a, b) => Number(b.linked) - Number(a.linked) || (b.at || 0) - (a.at || 0))
      .map(({ pr }) => pr);
  }

  private threadBtn(c: ThemePalette, id: string, threadId: string, st: KeepState): Element {
    const m = lookupSessionView(st.sessions, threadId);
    const agent = m?.liveAgent || m?.lastKnownAgent || m?.snapshot?.agent;
    return zedIconBtn(c, {
      id,
      icon: "arrow-right",
      tip: [t("prs.openThread"), m?.title, agent && agentMeta(agent, c).name].filter(Boolean).join(" · "),
      size: "sm",
      onClick: (_e, c2) => {
        if (this.needsKeepLayout(c2)) return;
        safeCloseOverlay(this.liveProps().overlay);
        selectThread(threadId);
      },
    });
  }

  /** Thread actions work only in the Keep layout; outside it the dialog says so instead. */
  private needsKeepLayout(cx: Context): boolean {
    if (isKeepLayoutActive()) return false;
    this._keepLayoutRequired = true;
    cx?.notify?.();
    return true;
  }

  private renderErrors(c: ThemePalette, failed: boolean): Element {
    return v_flex()
      .flex_none()
      .w_full()
      .px(UI.inset)
      .py(8)
      .gap(4)
      .bg(c.errorSurface)
      .child(
        div()
          .font_semibold()
          .text_size(UI.fsControl)
          .text_color(c.error)
          .child(t(failed ? "prs.failed" : "prs.partial"))
      )
      .child(div().text_size(UI.fsSub).text_color(c.fg).child(t("prs.recovery")))
      .child(
        flexTruncateText(
          this.prErrors.map((e) => (e.machine ? `@${e.machine}: ${e.message}` : e.message)).join(" · "),
          { size: UI.fsSub, color: c.error, flex: false }
        )
      );
  }

  /** State, number, title, repository and branch, age, actions (thread, link): each column keeps its place on every row. */
  private renderRows(c: ThemePalette, shown: PullRequestItem[], st: KeepState, allSpaces: SpaceInfo[]): Element[] {
    const numberCounts = new Map<number, number>();
    let digits = 0;
    for (const pr of shown) {
      numberCounts.set(pr.number, (numberCounts.get(pr.number) || 0) + 1);
      digits = Math.max(digits, String(pr.number).length);
    }
    const numberW = Math.max(28, digits * 7 + 8);
    const branches = this.indexBranches(st, allSpaces);
    // Columns are sized from every loaded row, so they stay in place under each filter too.
    const threadIds = new Map(this.prs.map((pr) => [pr, this.matchThread(pr, st, allSpaces, branches)] as const));
    const hasThreads = [...threadIds.values()].some((id) => id != null);
    const places = new Map(
      this.prs.map((pr) => {
        const repo = prRepoName({ repo: pr.repoIdentity || pr.repoRoot });
        const where = [repo, pr.machine ? formatHostLabel(pr.machine) : ""].filter(Boolean).join(" ");
        return [pr, [where, pr.headRefName].filter(Boolean).join(" · ")] as const;
      })
    );
    const placeW = Math.min(200, Math.ceil(Math.max(0, ...[...places.values()].map((p) => estimateTextW(p)))) + 8);
    return shown.map((pr, idx) => {
      const idSuffix = (numberCounts.get(pr.number) || 0) > 1 ? `${idx}-${pr.number}` : `${pr.number}`;
      const rowId = `pr-row-${idSuffix}`;
      const vis = prVisual(c, pr as Partial<TrackedPr>);
      const threadId = threadIds.get(pr) ?? null;
      const showSettle = threadId != null && (this.hovered === rowId || idx === this.at);
      const place = places.get(pr) ?? "";
      const draft = pr.state === "OPEN" && Boolean(pr.isDraft);
      // The other filters already name the state of their rows.
      const showState = draft || (this.filter === "ALL" && pr.state !== "OPEN");
      const age = formatRelativeAge(Date.parse(pr.updatedAt));
      const updated = age && t(age === t("time.now") ? "time.updatedNow" : "time.updatedAgo", { age });
      const row = zedListRow(
        h_flex()
          .flex_none()
          .w_full()
          .h(UI.listRowH)
          .pl(UI.inset)
          // Open sits under Close in the head.
          .pr(4)
          .gap(8)
          .items_center()
          .bg(idx === this.at ? c.hover : "#00000000")
          .hover((sh) => sh.bg(c.hover))
          .tooltip([`${vis.label} · ${vis.state}`, pr.title, place, updated].filter(Boolean).join("\n")),
        {
          id: rowId,
          label: pr.title,
          focused: idx === this.at,
          // The open button is the Tab stop of the same action.
          tabStop: false,
          onHover: (hovered, c2) => {
            const next = hovered ? rowId : this.hovered === rowId ? null : this.hovered;
            if (next === this.hovered) return;
            this.hovered = next;
            c2?.notify?.();
          },
          onClick: (_e, c2) => openExternalUrl(pr.url, c2),
        }
      );
      return zedParentScope(rowId, () =>
        row
          .child(svg(I(vis.icon)).size(UI.icon).flex_none().text_color(vis.color))
          .child(div().w(numberW).flex_none().text_size(UI.fsMeta).text_color(c.muted).child(vis.label))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(8)
              .items_center()
              .child(
                flexTruncateText(pr.title, {
                  size: UI.fsControl,
                  color: pr.state === "OPEN" && !draft ? c.fg : c.muted,
                  flex: false,
                })
              )
              .when(showState, (el) =>
                el.child(div().flex_none().text_size(UI.fsMeta).text_color(c.dim).child(vis.state))
              )
          )
          .child(
            div()
              .w(placeW)
              .flex_none()
              .child(flexTruncateText(place, { size: UI.fsMeta, color: c.dim, flex: false }))
          )
          .child(
            h_flex()
              .relative()
              .w(32)
              .h_full()
              .flex_none()
              .items_center()
              .justify_end()
              .text_size(UI.fsMeta)
              .text_color(c.dim)
              .child(
                div()
                  .when(showSettle, (el) => el.invisible())
                  .child(age)
              )
              // Under the pointer or the cursor, Settle takes the place of the age.
              .when(threadId != null, (el) =>
                el.child(
                  zedInertRegion(!showSettle, () =>
                    h_flex()
                      .absolute()
                      .top(0)
                      .bottom(0)
                      .right(0)
                      .items_center()
                      .when(!showSettle, (x) => x.invisible())
                      .child(
                        zedIconBtn(c, {
                          id: `pr-stl-${idSuffix}`,
                          icon: ACTION_ICON.settle,
                          tip: t("sidebar.settleThread"),
                          size: "sm",
                          onClick: (_e, c2) => {
                            if (this.needsKeepLayout(c2)) return;
                            requestSettleThread(threadId!, true, "pr_dialog");
                          },
                        })
                      )
                  )
                )
              )
          )
          .child(
            h_flex()
              .flex_none()
              .items_center()
              .when(hasThreads, (el) =>
                el.child(
                  threadId != null
                    ? this.threadBtn(c, `pr-thread-${idSuffix}`, threadId, st)
                    : div().size(UI.btnSmH).flex_none()
                )
              )
              .child(
                zedIconBtn(c, {
                  id: `pr-open-${idSuffix}`,
                  icon: "external-link",
                  tip: t("common.open"),
                  size: "sm",
                  onClick: (_e, c2) => openExternalUrl(pr.url, c2),
                })
              )
          )
      );
    });
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      this.liveProps();
      const c = C();
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "prs-keep-required",
          title: t("palette.pullRequests"),
          focusHandle: this.handle,
          onClose: () => safeCloseOverlay(this.liveProps().overlay),
        });
      }
      setQaScopeMeta(this._scope, { busy: Boolean(this.loading) });
      const st = getState();
      const allSpaces = spaces();
      const shown = this.prs.filter((p) => this.filter === "ALL" || p.state === this.filter);
      const counts: Record<PrFilter, number> = { OPEN: 0, MERGED: 0, CLOSED: 0, ALL: this.prs.length };
      for (const p of this.prs) if (p.state in counts) counts[p.state as PrFilter]++;
      const failed = this.prErrors.length > 0 && this.prs.length === 0;
      const showErrors = !this.loading && this.prErrors.length > 0;
      const barH = UI.ctlH + 12 + 1;
      const wantH =
        UI.dlgHeadH +
        barH +
        (showErrors ? ERROR_STRIP_H : 0) +
        (shown.length ? shown.length * UI.listRowH + UI.menuPadY * 2 : failed && !this.loading ? 0 : EMPTY_H) +
        (failed && !this.loading ? UI.dlgActionH : 0) +
        2;
      const refresh = (_e: unknown, c2: Context) => {
        if (!isKeepLayoutActive()) {
          this._keepLayoutRequired = true;
          c2?.notify?.();
          return;
        }
        this._scope?.spawn((c3) => this.loadPrs(c3));
      };

      return zedDialogFrame(c, {
        id: "keep-prs-card",
        width: 660,
        height: Math.min(UI.dialogH, wantH),
        onClose: () => safeCloseOverlay(this.liveProps().overlay),
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (!nk.unmodified) return;
          if (nk.key === "escape") return void safeCloseOverlay(this.liveProps().overlay);
          const next = listCursorIndex(nk.key, this.at, shown.length);
          if (next !== null) {
            this.at = next;
            this.listScroll?.scroll_to_item(next);
            c2.notify();
          } else if (nk.key === "enter" && shown[this.at]) openExternalUrl(shown[this.at].url, c2);
        },
        child: v_flex()
          .size_full()
          .bg(c.popover)
          .overflow_hidden()
          .child(
            zedDlgHead(c, {
              icon: "git-pull-request",
              title: `${t("prs.title")} · ${this.scopeProject(st, allSpaces)?.name || t("filter.allProjects")}`,
              rightEl: zedIconBtn(c, {
                id: "prs-refresh",
                icon: "refresh-cw",
                tip: t("prs.refreshTip"),
                flush: true,
                size: UI.dlgHeadH,
                disabled: this.loading,
                onClick: refresh,
              }),
              onClose: () => safeCloseOverlay(this.liveProps().overlay),
              closeId: "prs-close",
            })
          )
          .child(
            h_flex()
              .flex_none()
              .w_full()
              .py(6)
              .px(UI.inset)
              .bg(c.chrome)
              .border_b(1)
              .border_color(c.borderSubtle)
              .child(
                zedSeg(
                  c,
                  "prs-flt",
                  FILTERS.map((f) => ({
                    value: f,
                    label: this.prs.length ? `${t(FILTER_LABEL_KEYS[f])} ${counts[f]}` : t(FILTER_LABEL_KEYS[f]),
                  })),
                  this.filter,
                  (filter, c2) => {
                    this.filter = filter;
                    this.at = -1;
                    c2?.notify?.();
                  }
                )
              )
          )
          .when(showErrors, (el) => el.child(this.renderErrors(c, failed)))
          .when(shown.length > 0, (el) =>
            el.child(
              zedScrollRegion(v_flex(), "prs-list", this.listScroll, {
                trackScroll: true,
                bar: "fill",
                padY: UI.menuPadY,
                children: this.renderRows(c, shown, st, allSpaces),
              })
            )
          )
          .when(shown.length === 0, (el) =>
            el.child(
              failed && !this.loading
                ? div().flex_1()
                : zedEmpty(c, {
                    title: t(this.loading ? "prs.loading" : this.prs.length > 0 ? "prs.emptyFilter" : "prs.empty"),
                  })
            )
          )
          .when(failed && !this.loading, (el) =>
            el.child(
              zedDlgFoot(c, {
                rightEl: zedBtn(c, {
                  id: "prs-retry",
                  label: t("common.refresh"),
                  icon: "refresh-cw",
                  onClick: refresh,
                }),
              })
            )
          ),
      });
    }, this._scope);
  }
}
