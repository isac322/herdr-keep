import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props, closeOverlay, spaces } from "herdr";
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
  zedTab,
  zedScrollRegion,
  setQaScopeMeta,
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
  filter!: PrFilter;
  loading!: boolean;
  prs!: PullRequestItem[];
  prErrors!: PrErrorItem[];
  listScroll!: ScrollHandle | null;
  handle!: FocusHandle;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._closed = false;
    this._scope = createViewScope(this, cx, {
      modName: "keep-prs",
      overlay: (_props?.overlay ?? props()?.overlay) as string | undefined,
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
        const pId = props()?.projectId as string | undefined;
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
      const c = C();
      if (this._keepLayoutRequired || !isKeepLayoutActive()) {
        setQaScopeMeta(this._scope, { busy: false });
        return renderKeepLayoutRequiredDialog(c, {
          id: "prs-keep-required",
          title: t("palette.pullRequests"),
          focusHandle: this.handle,
          onClose: () => closeOverlay(props()?.overlay),
        });
      }
      setQaScopeMeta(this._scope, { busy: Boolean(this.loading) });
      const st = getState();
      const allSpaces = spaces();
      const shown = this.prs.filter((p) => this.filter === "ALL" || p.state === this.filter);

      return zedDialogFrame(c, {
        id: "keep-prs-card",
        width: 660,
        height: 470,
        onClose: () => closeOverlay(props()?.overlay),
        focusHandle: this.handle,
        onKeyDown: (ev) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) closeOverlay(props()?.overlay);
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
                    .child(t("prs.shownCount", { n: shown.length }))
                )
                .child(
                  zedIconBtn(c, {
                    id: "prs-refresh",
                    icon: "refresh-cw",
                    tip: t("prs.refreshTip"),
                    flush: true,
                    size: UI.dlgHeadH,
                    iconSize: UI.icon,
                    onClick: (_e, c2) => {
                      if (!isKeepLayoutActive()) {
                        this._keepLayoutRequired = true;
                        c2?.notify?.();
                        return;
                      }
                      this._scope?.spawn((c3) => this.loadPrs(c3));
                    },
                  })
                ),
              onClose: () => closeOverlay(props()?.overlay),
              closeId: "prs-close",
            })
          )
          // Flush Sub-Tabbar (Monotone Step Bleed)
          .child(
            h_flex()
              .flex_none()
              .w_full()
              .h(32)
              .p(0)
              .gap(0)
              .bg(c.chrome)
              .items_stretch()
              .children(
                FILTERS.map((f) => {
                  const on = this.filter === f;
                  const fltLabel = t(FILTER_LABEL_KEYS[f] || "prs.filterAll");
                  return zedTab(
                    div()
                      .flex_1()
                      .h_full()
                      .bg(on ? c.popover : c.chrome)
                      .border_b(on ? 2 : 0)
                      .border_color(c.accent)
                      .flex()
                      .items_center()
                      .justify_center()
                      .text_size(UI.fsControl)
                      .font_medium()
                      .text_color(on ? c.fg : c.muted)
                      .hover((sh) => {
                        if (!on) sh.bg(c.hover).text_color(c.fg);
                      })
                      .child(fltLabel),
                    {
                      id: `prs-flt-${f}`,
                      label: fltLabel,
                      selected: on,
                      checked: on,
                      onClick: (_e, c2) => {
                        this.filter = f;
                        c2?.notify?.();
                      },
                    }
                  );
                })
              )
          )
          // Borderless zebra list body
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
                    h_flex()
                      .w_full()
                      .px(12)
                      .py(8)
                      .gap(8)
                      .bg(c.errorSurface)
                      .items_center()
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
                        .opacity(dimRow ? 0.72 : 1)
                        .child(
                          h_flex()
                            .w_full()
                            .px(12)
                            .py(9)
                            .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                            .items_center()
                            .justify_between()
                            .gap(10)
                            .hover((sh) => sh.bg(c.hover))
                            .child(
                              v_flex()
                                .flex_1()
                                .min_w(0)
                                .gap(4)
                                .child(
                                  h_flex()
                                    .gap(8)
                                    .items_center()
                                    .child(
                                      div()
                                        .text_size(UI.fsSub)
                                        .font_semibold()
                                        .text_color(col)
                                        .flex_none()
                                        .child(`#${pr.number}`)
                                    )
                                    .child(
                                      flexTruncateText(pr.title, { size: UI.fsBody, weight: "medium", color: c.fg })
                                    )
                                )
                                .child(flexTruncateText(subMeta, { size: UI.fsSub, color: c.dim, flex: false }))
                            )
                            .child(
                              h_flex()
                                .flex_none()
                                .gap(6)
                                .items_center()
                                .when(Boolean(matchTabId), (el) =>
                                  el.child(
                                    zedBtn(c, {
                                      id: `pr-stl-${idSuffix}`,
                                      label: t("common.settle"),
                                      variant: "primary",
                                      size: "sm",
                                      minW: 64,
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
                                  zedBtn(c, {
                                    id: `pr-open-${idSuffix}`,
                                    label: t("common.open"),
                                    size: "sm",
                                    minW: 60,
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
                .child(t("prs.totalCount", { n: shown.length })),
              rightEl: zedBtn(c, {
                id: "prs-done",
                label: t("common.close"),
                flush: true,
                minW: 72,
                onClick: () => closeOverlay(props()?.overlay),
              }),
            })
          ),
      });
    }, this._scope);
  }
}
