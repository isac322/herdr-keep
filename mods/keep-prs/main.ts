import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces } from "herdr";
import type { SpaceInfo } from "herdr";
import type { KeepCx, KeepState, ThemePalette, TrackedPr, ViewScope } from "../../src/keep_types.ts";
import {
  ACTION_ICON,
  activeRowLook,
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
  requestSettleThread,
  formatRelativeAge,
  openExternalUrl,
  formatHostLabel,
  listCursorIndex,
  mixHex,
  estimateTextW,
  prRepoName,
  prVisual,
  selectThread,
  agentMeta,
  renderAgentIcon,
  threadPrMatcher,
  lookupSessionView,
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
  zedInteractive,
  formatStroke,
  zedPill,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  getSettings,
  t,
  zedSeg,
  zedScrollRegion,
  zedSectionHead,
  setQaScopeMeta,
  safeCloseOverlay,
  withFrameSnapshot,
  overlayProps,
} from "../../src/keep_core.ts";

/** `YOURS`: the open ones on the branches of your threads, which the sidebar badge counts. */
type PrFilter = "YOURS" | "OPEN" | "MERGED" | "CLOSED" | "ALL";

/** A pull request with a thread behind it has a second line that names the thread. */
const LINKED_ROW_H = 44;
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

const FILTERS: PrFilter[] = ["YOURS", "OPEN", "MERGED", "CLOSED", "ALL"];
const FILTER_LABEL_KEYS: Record<PrFilter, string> = {
  YOURS: "prs.threadBranches",
  OPEN: "prs.filterOpen",
  MERGED: "prs.filterMerged",
  CLOSED: "prs.filterClosed",
  ALL: "prs.filterAll",
};

interface LinkedPr {
  pr: PullRequestItem;
  threadId: string;
}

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
    this.filter = p.filter === "yours" ? "YOURS" : "OPEN";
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
        this.prs = (Array.isArray(res) ? res : []).sort(
          (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
        );
        this.at = -1;
        this.prErrors = Array.isArray(res?.errors) ? res.errors : [];
        return null;
      },
      { cx, showLoadingDelayMs: 0 }
    );
  }

  /** The rows of the filter: those with a thread behind them apart from the rest. */
  private groups(threads: Map<PullRequestItem, string | null>): { linked: LinkedPr[]; others: PullRequestItem[] } {
    const linked: LinkedPr[] = [];
    const others: PullRequestItem[] = [];
    const state = this.filter === "YOURS" ? "OPEN" : this.filter;
    for (const [pr, threadId] of threads) {
      if (state !== "ALL" && pr.state !== state) continue;
      if (threadId != null) linked.push({ pr, threadId });
      else if (this.filter !== "YOURS") others.push(pr);
    }
    return { linked, others };
  }

  private openThread(threadId: string, cx: Context): void {
    if (this.needsKeepLayout(cx)) return;
    safeCloseOverlay(this.liveProps().overlay);
    selectThread(threadId);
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

  /**
   * State, number, title, repository and branch, age or actions: each column keeps its place on every row.
   * A press opens the pull request; the second line of the first rows opens their thread.
   */
  private renderRows(
    c: ThemePalette,
    shown: PullRequestItem[],
    linked: LinkedPr[],
    st: KeepState,
    allSpaces: SpaceInfo[]
  ): Element[] {
    const numberCounts = new Map<number, number>();
    let digits = 0;
    for (const pr of shown) {
      numberCounts.set(pr.number, (numberCounts.get(pr.number) || 0) + 1);
      digits = Math.max(digits, String(pr.number).length);
    }
    const numberW = Math.max(28, digits * 7 + 8);
    // Columns are sized from every loaded row, so they stay in place under each filter too.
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
      const threadId = linked[idx]?.threadId ?? null;
      const thread = threadId != null ? lookupSessionView(st.sessions, threadId) : null;
      const threadTitle =
        threadId != null
          ? thread?.title || allSpaces.flatMap((sp) => sp.tabs || []).find((tab) => tab.id === threadId)?.name || ""
          : "";
      const agentId = thread?.liveAgent || thread?.lastKnownAgent || thread?.snapshot?.agent;
      const agent = agentId ? agentMeta(agentId, c) : null;
      const canSettle = threadId != null && thread?.shelf !== "settled";
      const inUse = this.hovered === rowId || idx === this.at;
      const place = places.get(pr) ?? "";
      const draft = pr.state === "OPEN" && Boolean(pr.isDraft);
      // The other filters already name the state of their rows.
      const showState = draft || (this.filter === "ALL" && pr.state !== "OPEN");
      const age = formatRelativeAge(Date.parse(pr.updatedAt));
      const updated = age && t(age === t("time.underMin") ? "time.updatedNow" : "time.updatedAgo", { age });
      const row = zedListRow(
        v_flex()
          .flex_none()
          .w_full()
          .h(threadId != null ? LINKED_ROW_H : UI.listRowH)
          .pl(UI.inset)
          // Open sits under Close in the head.
          .pr(4)
          .justify_center()
          .relative()
          .when(idx === this.at, (el) => activeRowLook(c, el))
          .when(idx !== this.at, (el) => el.hover((sh) => sh.bg(c.hover)))
          .tooltip(
            [
              `${vis.label} · ${vis.state}`,
              pr.title,
              place,
              updated,
              // What a press on the row does.
              t("prs.openPr"),
            ]
              .filter(Boolean)
              .join("\n")
          ),
        {
          id: rowId,
          label: pr.title,
          focused: idx === this.at,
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
          .child(
            h_flex()
              .w_full()
              .h(UI.btnSmH)
              .gap(8)
              .items_center()
              .child(svg(I(vis.icon)).size(UI.icon).flex_none().text_color(vis.color))
              .child(div().w(numberW).flex_none().text_size(UI.fsMeta).text_color(c.muted).child(vis.label))
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  // With the gap of the row, 12px before the project column.
                  .pr(4)
                  .gap(8)
                  .items_center()
                  .child(
                    flexTruncateText(pr.title, {
                      size: UI.fsControl,
                      color: pr.state === "OPEN" && !draft ? c.fg : c.muted,
                      flex: false,
                    })
                  )
                  .when(showState, (el) => el.child(zedPill(c, { label: vis.state, size: "xs" })))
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
                  .w(UI.btnSmH * 2)
                  .h_full()
                  .flex_none()
                  .items_center()
                  .justify_end()
                  // The row ends short of the content edge for its buttons; the age ends on it.
                  .pr(UI.inset - 4)
                  .text_size(UI.fsMeta)
                  .text_color(c.dim)
                  .child(
                    div()
                      .when(inUse, (el) => el.invisible())
                      .child(age)
                  )
                  // Under the pointer or the cursor, the actions take the place of the age.
                  .child(
                    zedInertRegion(!inUse, () =>
                      h_flex()
                        .absolute()
                        .top(0)
                        .bottom(0)
                        .right(0)
                        .items_center()
                        .when(!inUse, (x) => x.invisible())
                        .when(canSettle, (x) =>
                          x.child(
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
                        .child(
                          zedIconBtn(c, {
                            id: `pr-open-${idSuffix}`,
                            icon: "external-link",
                            tip: t("prs.openPr"),
                            size: "sm",
                            onClick: (_e, c2) => openExternalUrl(pr.url, c2),
                          })
                        )
                    )
                  )
              )
          )
          .when(threadId != null, (el) =>
            el.child(
              h_flex()
                .w_full()
                .min_w(0)
                .h(18)
                .pl(UI.icon + 8 + numberW + 4)
                .child(
                  zedInteractive(
                    h_flex()
                      .min_w(0)
                      .h_full()
                      .px(4)
                      .gap(6)
                      .items_center()
                      .hover((sh) => sh.bg(mixHex(c.hover, c.fg, 0.08)))
                      .tooltip(
                        [t("prs.openThread"), threadTitle, agent?.name, formatStroke("shift-enter")]
                          .filter(Boolean)
                          .join(" · ")
                      )
                      .when(agent != null, (x) => x.child(renderAgentIcon(agent, 12, { c })))
                      .child(flexTruncateText(threadTitle, { size: UI.fsMeta, color: c.muted, flex: false })),
                    {
                      id: `pr-thread-${idSuffix}`,
                      role: "button",
                      label: `${t("prs.openThread")}: ${threadTitle}`,
                      stopProp: true,
                      onClick: (_e, c2) => this.openThread(threadId!, c2),
                    }
                  )
                )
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
      const match = threadPrMatcher(st, allSpaces);
      const threads = new Map(
        this.prs.map((pr) => [pr, match({ ...pr, branch: pr.headRefName, root: pr.repoRoot })] as const)
      );
      const { linked, others } = this.groups(threads);
      const shown = [...linked.map(({ pr }) => pr), ...others];
      const counts: Record<PrFilter, number> = { YOURS: 0, OPEN: 0, MERGED: 0, CLOSED: 0, ALL: this.prs.length };
      for (const [pr, threadId] of threads) {
        if (pr.state in counts) counts[pr.state as PrFilter]++;
        if (threadId != null && pr.state === "OPEN") counts.YOURS++;
      }
      const failed = this.prErrors.length > 0 && this.prs.length === 0;
      const showErrors = !this.loading && this.prErrors.length > 0;
      const barH = UI.ctlH + 12 + 1;
      const wantH =
        UI.dlgHeadH +
        barH +
        (showErrors ? ERROR_STRIP_H : 0) +
        (shown.length
          ? linked.length * LINKED_ROW_H +
            others.length * UI.listRowH +
            (linked.length ? UI.sectionHeadH : 0) +
            (linked.length && others.length ? UI.groupGap + UI.sectionHeadH : 0) +
            UI.menuPadY +
            UI.listEndPad
          : failed && !this.loading
            ? 0
            : EMPTY_H) +
        (failed && !this.loading ? UI.dlgActionH : 0) +
        2;
      const rows = this.renderRows(c, shown, linked, st, allSpaces);
      const items =
        linked.length === 0
          ? rows
          : [
              zedSectionHead(c, { label: t("prs.threadBranches"), count: linked.length }),
              ...rows.slice(0, linked.length),
              ...(others.length
                ? [zedSectionHead(c, { label: t("prs.others"), count: others.length, spaced: true })]
                : []),
              ...rows.slice(linked.length),
            ];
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
        width: UI.dialogW,
        height: Math.min(UI.dialogH, wantH),
        onClose: () => safeCloseOverlay(this.liveProps().overlay),
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          const shiftOnly = nk.shift && !nk.control && !nk.alt && !nk.platform;
          if (nk.key === "enter" && shiftOnly && linked[this.at]) {
            return this.openThread(linked[this.at].threadId, c2);
          }
          if (!nk.unmodified) return;
          if (nk.key === "escape") return void safeCloseOverlay(this.liveProps().overlay);
          const next = listCursorIndex(nk.key, this.at, shown.length);
          if (next !== null) {
            this.at = next;
            // The group heads are items of the list too.
            this.listScroll?.scroll_to_item(next + (linked.length === 0 ? 0 : next < linked.length ? 1 : 2));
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
                padY: [UI.menuPadY, UI.listEndPad],
                children: items,
              })
            )
          )
          .when(shown.length === 0, (el) =>
            el.child(
              failed && !this.loading
                ? div().flex_1()
                : zedEmpty(c, {
                    title: t(
                      this.loading
                        ? "prs.loading"
                        : this.prs.length === 0
                          ? "prs.empty"
                          : this.filter === "YOURS"
                            ? "prs.emptyYours"
                            : "prs.emptyFilter"
                    ),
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
