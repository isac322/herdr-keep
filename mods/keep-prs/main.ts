import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props, spaces } from "herdr";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";
import {
  C,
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
  locKey,
  type MachinePrListResult,
  zedBtn,
  zedIconBtn,
  zedDlgHead,
  zedDlgFoot,
  zedDialogFrame,
  isKeepLayoutActive,
  renderKeepLayoutRequiredDialog,
  getSettings,
  t,
  zedSeg,
  zedScrollRegion,
  setQaScopeMeta,
  safeCloseOverlay,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

type PrFilter = "OPEN" | "MERGED" | "CLOSED" | "ALL";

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

  private liveProps(fallback?: Record<string, unknown> | null): Record<string, any> {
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

  close(): void | Promise<void> {
    this._closed = true;
    this._loader?.cancel();
    const closing = this._scope?.close();
    this._scope = null;
    this.listScroll?.release();
    this.listScroll = null;
    this.handle?.release();
    return closing;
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
        const pId = this.liveProps().projectId as string | undefined;
        const targetProj = pId ? findUnifiedProjectByKey(pId, st, spaces(), s) : null;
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
        this.prs = Array.isArray(res) ? res : [];
        this.prErrors = Array.isArray(res?.errors) ? res.errors : [];
        return null;
      },
      { cx, showLoadingDelayMs: 0 }
    );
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
      const failed = this.prErrors.length > 0 && this.prs.length === 0;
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
        height: 470,
        onClose: () => safeCloseOverlay(this.liveProps().overlay),
        focusHandle: this.handle,
        onKeyDown: (ev) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) safeCloseOverlay(this.liveProps().overlay);
        },
        child: v_flex()
          .size_full()
          .bg(c.popover)
          .overflow_hidden()
          .child(
            zedDlgHead(c, {
              icon: "git-pull-request",
              title: t("prs.title"),
              rightEl: h_flex()
                .h_full()
                .p(0)
                .gap(0)
                .items_center()
                .child(
                  div()
                    .px(10)
                    .text_size(UI.fsMeta)
                    .text_color(c.dim)
                    .child(failed || this.loading ? "" : t("prs.shownCount", { n: shown.length }))
                )
                .child(
                  zedIconBtn(c, {
                    id: "prs-refresh",
                    icon: "refresh-cw",
                    tip: t("prs.refreshTip"),
                    flush: true,
                    size: UI.dlgHeadH,
                    iconSize: UI.icon,
                    onClick: refresh,
                  })
                ),
              onClose: () => safeCloseOverlay(this.liveProps().overlay),
              closeId: "prs-close",
            })
          )
          .child(
            h_flex()
              .flex_none()
              .w_full()
              .py(6)
              .px(8)
              .bg(c.chrome)
              .border_b(1)
              .border_color(c.borderSubtle)
              .child(
                zedSeg(
                  c,
                  "prs-flt",
                  FILTERS.map((f) => ({ value: f, label: t(FILTER_LABEL_KEYS[f]) })),
                  this.filter,
                  (filter, c2) => {
                    this.filter = filter;
                    c2?.notify?.();
                  }
                )
              )
          )
          .child(
            zedScrollRegion(
              v_flex()
                .flex_1()
                .min_h(0)
                .bg(c.popover)
                .overflow_y_scrollbar()
                .gap(0)
                .when(this.loading, (el) =>
                  el.child(div().px(12).py(14).text_size(UI.fsBody).text_color(c.dim).child(t("prs.loading")))
                )
                .when(!this.loading && this.prErrors.length > 0, (el) =>
                  el.child(
                    v_flex()
                      .w_full()
                      .px(12)
                      .py(12)
                      .gap(6)
                      .bg(c.errorSurface)
                      .child(
                        div()
                          .font_semibold()
                          .text_size(UI.fsControl)
                          .text_color(c.error)
                          .child(t(failed ? "prs.failed" : "prs.partial"))
                      )
                      .child(div().text_size(UI.fsControl).text_color(c.fg).child(t("prs.recovery")))
                      .child(
                        flexTruncateText(
                          this.prErrors.map((e) => (e.machine ? `@${e.machine}: ${e.message}` : e.message)).join(" · "),
                          { size: UI.fsSub, color: c.error }
                        )
                      )
                  )
                )
                .when(!this.loading && this.prErrors.length === 0 && shown.length === 0, (el) =>
                  el.child(div().px(12).py(14).text_size(UI.fsBody).text_color(c.dim).child(t("prs.empty")))
                )
                .children(
                  (() => {
                    const prNumCounts = new Map<number, number>();
                    for (const p of shown) {
                      prNumCounts.set(p.number, (prNumCounts.get(p.number) || 0) + 1);
                    }
                    return shown.map((pr, idx) => {
                      const idSuffix = (prNumCounts.get(pr.number) || 0) > 1 ? `${idx}-${pr.number}` : `${pr.number}`;
                      const col = pr.state === "MERGED" ? c.violet : pr.state === "CLOSED" ? c.error : c.done;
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
                      let matchTabId: string | null = null;
                      const bySnap = Object.values(st.sessions || {}).find(
                        (m) =>
                          m.shelf !== "settled" &&
                          m.shelf !== "archived" &&
                          (m.snapshot?.branch === pr.headRefName || m.branch === pr.headRefName) &&
                          matchesRepo(m.machine ?? m.snapshot?.machine ?? null, m.snapshot?.cwd)
                      );
                      if (bySnap?.id) {
                        matchTabId = bySnap.id;
                      } else if (pr.headRefName) {
                        for (const sp of allSpaces) {
                          const m = sp.machine ?? null;
                          const gi = st.gitCache?.[locKey(m, sp.folder)] || st.gitCache?.[sp.folder] || null;
                          const branch = gi?.branch || sp.branch || null;
                          if (branch !== pr.headRefName) continue;
                          if (!matchesRepo(m, gi?.root || sp.folder)) continue;
                          const liveTab = (sp.tabs || []).find((tb) => {
                            const sObj = st.sessions?.[tb.id];
                            return sObj?.shelf !== "settled" && sObj?.shelf !== "archived";
                          });
                          if (liveTab?.id) {
                            matchTabId = liveTab.id;
                            break;
                          }
                        }
                      }
                      const subMeta = [
                        pr.machine ? `@${pr.machine}` : null,
                        pr.headRefName,
                        t("time.updatedAgo", { age: formatRelativeAge(Date.parse(pr.updatedAt)) }),
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      const dimRow = pr.state !== "OPEN";
                      return div()
                        .flex_none()
                        .opacity(dimRow ? 0.72 : 1)
                        .child(
                          h_flex()
                            .w_full()
                            .h(UI.listRowH)
                            .px(8)
                            .items_center()
                            .gap(8)
                            .hover((sh) => sh.bg(c.hover))
                            .child(
                              div()
                                .text_size(UI.fsMeta)
                                .font_semibold()
                                .text_color(col)
                                .flex_none()
                                .child(`#${pr.number}`)
                            )
                            .child(
                              flexTruncateText(pr.title, {
                                size: UI.fsControl,
                                weight: "medium",
                                color: c.fg,
                                flex: false,
                              })
                            )
                            .child(flexTruncateText(subMeta, { size: UI.fsMeta, color: c.dim }))
                            .child(
                              h_flex()
                                .flex_none()
                                .gap(6)
                                .items_center()
                                .when(Boolean(matchTabId), (el) =>
                                  el.child(
                                    zedIconBtn(c, {
                                      id: `pr-stl-${idSuffix}`,
                                      icon: "circle-check",
                                      tip: t("common.settle"),
                                      color: c.accentText,
                                      size: UI.btnSmH,
                                      iconSize: 12,
                                      onClick: (_e, c2) => {
                                        if (!isKeepLayoutActive()) {
                                          this._keepLayoutRequired = true;
                                          c2?.notify?.();
                                          return;
                                        }
                                        if (matchTabId) requestSettleThread(matchTabId, true, "pr_dialog");
                                      },
                                    })
                                  )
                                )
                                .child(
                                  zedIconBtn(c, {
                                    id: `pr-open-${idSuffix}`,
                                    icon: "external-link",
                                    tip: t("common.open"),
                                    size: UI.btnSmH,
                                    iconSize: 12,
                                    onClick: (_e, c2) => openExternalUrl(pr.url, c2),
                                  })
                                )
                            )
                        );
                    });
                  })()
                ),
              "prs-list",
              this.listScroll,
              { trackScroll: true }
            )
          )
          .child(
            zedDlgFoot(c, {
              leftEl: div()
                .text_size(UI.fsSub)
                .text_color(c.dim)
                .child(failed || this.loading ? "" : t("prs.totalCount", { n: shown.length })),
              rightEl:
                failed && !this.loading
                  ? zedBtn(c, { id: "prs-retry", label: t("common.refresh"), icon: "refresh-cw", onClick: refresh })
                  : null,
            })
          ),
      });
    }, this._scope);
  }
}
