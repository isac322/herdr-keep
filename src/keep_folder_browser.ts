import { div, svg } from "gpui-kit";
import type { Element } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list } from "gpui-base";
import type { KeepCx, ThemePalette, ViewScope } from "./keep_types.ts";
import {
  I,
  UI,
  t,
  parentDir,
  listMachineDirectories,
  zedIconBtn,
  zedBtn,
  zedDlgFoot,
  AsyncLoader,
  normalizeKey,
  trackInputFocus,
  isInputFocused,
  flexTruncateText,
  scheduleSafeTimer,
  setRememberedBrowsePath,
} from "./keep_core.ts";

const PAGE_LIMIT = 100;

export interface FolderBrowserDirItem {
  name: string;
  path: string;
  isGit?: boolean;
  __loadMore?: boolean;
}

/**
 * Shared GPUI remote/local folder browser controller with time-budgeted dynamic pagination and filter.
 */
export class FolderBrowserController {
  _scope: ViewScope | null;
  _closed: boolean;
  machine: string | null;
  cwd: string;
  cwdValid: boolean;
  prevCwd: string | null;
  isGit: boolean;
  dirs: FolderBrowserDirItem[];
  total: number;
  hasMore: boolean;
  partial: boolean;
  loading: boolean;
  loadingMore: boolean;
  showLoading: boolean;
  filterGen: number;
  filterQuery: string;
  _settingFilter: boolean;
  _cancelFilterTimer: (() => void) | null;
  error: string | null;
  showHidden: boolean;
  _loader: AsyncLoader;
  pathInput: InputState;
  filterInput: InputState;

  constructor({ scope = null }: { scope?: ViewScope | null } = {}) {
    this._scope = scope;
    this._closed = false;
    this.machine = null;
    this.cwd = "~";
    this.cwdValid = true;
    this.prevCwd = null;
    this.isGit = false;
    this.dirs = [];
    this.total = 0;
    this.hasMore = false;
    this.partial = false;
    this.loading = false;
    this.loadingMore = false;
    this.showLoading = false;
    this.filterGen = 0;
    this.filterQuery = "";
    this._settingFilter = false;
    this._cancelFilterTimer = null;
    this.error = null;
    this.showHidden = false;
    this._loader = new AsyncLoader({ view: this as unknown as { notify?: () => void } & Record<string, any> });
    this.pathInput = trackInputFocus(InputState.new({ placeholder: t("browser.pathPlaceholder") }), {
      onFocus: (_e, c2) => c2?.notify?.(),
      onBlur: (_e, c2) => c2?.notify?.(),
    });
    this.filterInput = trackInputFocus(InputState.new({ placeholder: t("browser.filterPlaceholder") }), {
      onFocus: (_e, c2) => c2?.notify?.(),
      onBlur: (_e, c2) => c2?.notify?.(),
    });
    this.filterInput.on("change", (_e, c2) => {
      if (this._settingFilter || this._closed) return;
      this.filterQuery = this.filterInput.value();
      const fg = ++this.filterGen;
      if (this._cancelFilterTimer) {
        this._cancelFilterTimer();
        this._cancelFilterTimer = null;
      }
      c2?.notify?.();
      const runFilterNav = () => {
        this._cancelFilterTimer = null;
        if (this._closed || this.filterGen !== fg) return;
        if (this._scope && typeof this._scope.spawn === "function") {
          this._scope.spawn(async (c3) => this.navigate(this.cwd, c3, { resetFilter: false }));
        } else if (c2 && typeof c2.spawn === "function") {
          c2.spawn(async (c3) => this.navigate(this.cwd, c3, { resetFilter: false }));
        } else {
          this.navigate(this.cwd, c2, { resetFilter: false });
        }
      };
      if (this._scope && typeof this._scope.after === "function") {
        this._cancelFilterTimer = this._scope.after(120, runFilterNav, c2);
      } else {
        this._cancelFilterTimer = scheduleSafeTimer(120, runFilterNav);
      }
    });
  }

  release(): void {
    this._closed = true;
    this._loader?.cancel();
    if (this._cancelFilterTimer) {
      this._cancelFilterTimer();
      this._cancelFilterTimer = null;
    }
    this.pathInput?.release();
    this.filterInput?.release();
  }

  clearFilter(cx: KeepCx | Record<string, any> | null): void {
    if (!this.filterQuery && !this.filterInput.value()) return;
    this.filterQuery = "";
    this.filterGen++;
    if (this._cancelFilterTimer) {
      this._cancelFilterTimer();
      this._cancelFilterTimer = null;
    }
    this._settingFilter = true;
    this.filterInput.set_value("");
    this._settingFilter = false;
    cx?.notify?.();
    if (this._scope && typeof this._scope.spawn === "function") {
      this._scope.spawn(async (c2) => this.navigate(this.cwd, c2, { resetFilter: false }));
    } else if (cx && typeof cx.spawn === "function") {
      cx.spawn(async (c2: any) => this.navigate(this.cwd, c2, { resetFilter: false }));
    } else {
      this.navigate(this.cwd, cx, { resetFilter: false });
    }
  }

  open(machine: string | null, initialPath: string | null | undefined, cx: KeepCx): void {
    this._closed = false;
    this._loader?.cancel();
    this.machine = machine || null;
    this.error = null;
    this.prevCwd = null;
    this.dirs = [];
    this.total = 0;
    this.hasMore = false;
    this.partial = false;
    this.loadingMore = false;
    this.filterQuery = "";
    if (this._cancelFilterTimer) {
      this._cancelFilterTimer();
      this._cancelFilterTimer = null;
    }
    this._settingFilter = true;
    this.filterInput.set_value("");
    this._settingFilter = false;
    const start = initialPath && String(initialPath).trim() ? String(initialPath).trim() : "~";
    this.cwd = start;
    this.cwdValid = true;
    this.pathInput.set_value(start);
    const openNav = (c2: KeepCx) => this.navigate(start, c2, { resetFilter: false, fallbackToHome: start !== "~" });
    if (this._scope && typeof this._scope.spawn === "function") {
      this._scope.spawn(async (c2) => openNav(c2));
    } else {
      cx.spawn(async (c2) => openNav(c2));
    }
  }

  async navigate(
    targetPath: string | null | undefined,
    cx: KeepCx | Record<string, any> | null,
    { resetFilter = true, fallbackToHome = false }: { resetFilter?: boolean; fallbackToHome?: boolean } = {}
  ): Promise<void> {
    if (this._closed) return;
    const prev = this.cwd;
    const nextTarget = targetPath && String(targetPath).trim() ? String(targetPath).trim() : "~";
    if (resetFilter && this.filterQuery) {
      this.filterQuery = "";
      this.filterGen++;
      this._settingFilter = true;
      this.filterInput.set_value("");
      this._settingFilter = false;
    }
    await this._loader.run(
      async (isStale) => {
        let res = await listMachineDirectories(nextTarget, this.machine, this.showHidden, {
          offset: 0,
          limit: PAGE_LIMIT,
          query: this.filterQuery,
        });
        if (isStale() || this._closed) return null;
        if (fallbackToHome && nextTarget !== "~" && res.error && /^Not a directory:/i.test(String(res.error))) {
          res = await listMachineDirectories("~", this.machine, this.showHidden, {
            offset: 0,
            limit: PAGE_LIMIT,
            query: this.filterQuery,
          });
          if (isStale() || this._closed) return null;
        }
        const resolvedCwd = res.cwd || nextTarget;
        if (prev && prev !== resolvedCwd) {
          this.prevCwd = prev;
        }
        this.cwd = resolvedCwd;
        this.cwdValid = Boolean((res as Record<string, any>).ok !== false && !res.error && resolvedCwd.trim());
        this.isGit = Boolean(res.isGit);
        if (this.cwdValid) {
          setRememberedBrowsePath(this.machine, this.cwd);
        }
        this.dirs = res.dirs || [];
        this.total = Number.isFinite(res.total) ? res.total : this.dirs.length;
        this.hasMore = Boolean(res.hasMore);
        this.partial = Boolean(res.partial);
        this.pathInput.set_value(this.cwd);
        return res;
      },
      { cx: cx as KeepCx | null, showLoadingDelayMs: 180 } as any
    );
  }

  async loadMore(cx: KeepCx | Record<string, any> | null): Promise<void> {
    if (this._closed || !this.hasMore) return;
    await this._loader.runAppend(
      async (isStale) => {
        const res = await listMachineDirectories(this.cwd, this.machine, this.showHidden, {
          offset: this.dirs.length,
          limit: PAGE_LIMIT,
          query: this.filterQuery,
        });
        if (isStale() || this._closed) return null;
        if (!res.error && Array.isArray(res.dirs) && res.dirs.length > 0) {
          const seen = new Set(this.dirs.map((d) => d.path));
          const merged = [...this.dirs];
          for (const d of res.dirs) {
            if (!seen.has(d.path)) {
              seen.add(d.path);
              merged.push(d);
            }
          }
          this.dirs = merged;
          this.total = Number.isFinite(res.total) ? Math.max(this.total, res.total) : merged.length;
          this.hasMore = Boolean(res.hasMore);
          this.partial = Boolean(res.partial);
        } else if (!res.error) {
          this.hasMore = false;
        }
        return res;
      },
      { cx: cx as KeepCx | null }
    );
  }

  render(
    c: ThemePalette,
    {
      onCancel,
      onSelect,
    }: {
      onCancel?: (cx: KeepCx) => void;
      onSelect?: (cwd: string, cx: KeepCx) => void;
    },
    cx: KeepCx
  ): Element {
    const loadingHostLabel = this.machine || t("browser.localShort");
    const totalTxt = this.partial ? `${this.total}+` : String(this.total);
    const rightCount =
      this.showLoading || this.loadingMore
        ? t("browser.countLoading")
        : this.hasMore
          ? t("browser.countOf", { shown: this.dirs.length, total: totalTxt })
          : t("browser.countTotal", { total: this.dirs.length });

    const displayItems: FolderBrowserDirItem[] = this.hasMore
      ? [
          ...this.dirs,
          {
            __loadMore: true,
            path: "__LOAD_MORE__",
            name: this.loadingMore ? t("browser.loadingMoreRow") : t("browser.loadMoreRow"),
          },
        ]
      : this.dirs;
    const showList = this.dirs.length > 0;

    return (
      v_flex()
        .size_full()
        .min_h(0)
        .bg(c.popover)
        // Single unified top path bar (flush Monotone Step Bleed)
        .child(
          h_flex()
            .flex_none()
            .h(36)
            .p(0)
            .gap(0)
            .bg(c.chrome)
            .items_center()
            .child(
              zedIconBtn(c, {
                id: "fb-home",
                icon: "home",
                tip: t("browser.homeTip"),
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => c2.spawn(async (c3) => this.navigate("~", c3)),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-up",
                icon: "arrow-up",
                tip: t("browser.upTip"),
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => {
                  const up = parentDir(this.cwd);
                  c2.spawn(async (c3) => this.navigate(up, c3));
                },
              })
            )
            .child(
              Input.new(this.pathInput)
                .flex_1()
                .min_w(0)
                .px(8)
                .bg(isInputFocused(this.pathInput, cx) ? c.inputBg : "#00000000")
                .when(isInputFocused(this.pathInput, cx), (el) => el.border_b(2).border_color(c.focusBorder))
                .text_size(UI.fsControl)
                .text_color(c.fg)
            )
            .child(
              zedBtn(c, {
                id: "fb-go",
                label: t("browser.go"),
                size: "sm",
                flush: true,
                minW: 44,
                onClick: (_e, c2) => {
                  const target = this.pathInput.value().trim() || "~";
                  c2.spawn(async (c3) => this.navigate(target, c3));
                },
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-hidden",
                icon: this.showHidden ? "eye" : "eye-off",
                tip: this.showHidden ? t("browser.hideHiddenTip") : t("browser.showHiddenTip"),
                active: this.showHidden,
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => {
                  this.showHidden = !this.showHidden;
                  c2.spawn(async (c3) => this.navigate(this.cwd, c3, { resetFilter: false }));
                },
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-refresh",
                icon: "refresh-cw",
                tip: t("common.refresh"),
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => c2.spawn(async (c3) => this.navigate(this.cwd, c3, { resetFilter: false })),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-close",
                icon: "x",
                tip: t("browser.closeTip"),
                flush: true,
                bg: c.raised,
                size: 36,
                iconSize: 14,
                onClick: (_e, c2) => onCancel?.(c2),
              })
            )
        )
        // Live filter bar (monotone step contrast)
        .child(
          h_flex()
            .id("fb-filter-wrap")
            .flex_none()
            .h(32)
            .px(10)
            .gap(6)
            .bg(c.inputBg)
            .when(isInputFocused(this.filterInput, cx), (el) => el.border_b(2).border_color(c.focusBorder))
            .items_center()
            .on_key_down((ev, c2) => {
              const nk = normalizeKey(ev);
              if (nk.key === "escape" && nk.unmodified && this.filterQuery) {
                c2.stop_propagation();
                this.clearFilter(c2);
              }
            })
            .child(svg(I("search")).w(13).h(13).flex_none().text_color(c.dim))
            .child(Input.new(this.filterInput).flex_1().min_w(0).text_size(UI.fsControl).text_color(c.fg))
            .when(Boolean(this.filterQuery), (el) =>
              el.child(
                zedIconBtn(c, {
                  id: "fb-filter-clear",
                  icon: "x",
                  tip: t("browser.clearFilterTip"),
                  flush: true,
                  size: 30,
                  iconSize: 12,
                  onClick: (_e, c2) => this.clearFilter(c2),
                })
              )
            )
        )
        .child(
          h_flex()
            .id("fb-host-header")
            .flex_none()
            .w_full()
            .h(UI.colHeadH)
            .px(12)
            .bg(c.chrome)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .items_center()
                .gap(5)
                .child(
                  div()
                    .flex_none()
                    .text_size(UI.fsMeta)
                    .child(this.machine ? "🌐" : "💻")
                )
                .child(
                  flexTruncateText(this.machine ? this.machine : t("browser.localShort"), {
                    size: UI.fsMeta,
                    weight: "semibold",
                    color: c.dim,
                  })
                )
            )
            .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(rightCount))
        )
        // Error banner sits above virtual-list flex container so retry buttons are never overlapped by Scrollbar
        .when(!this.loading && Boolean(this.error), (el) =>
          el.child(
            h_flex()
              .flex_none()
              .w_full()
              .px(12)
              .py(10)
              .gap(8)
              .bg(c.errorSurface)
              .items_center()
              .justify_between()
              .child(flexTruncateText(this.error || "", { size: UI.fsControl, color: c.error }))
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .gap(6)
                  .when(Boolean(this.prevCwd && this.prevCwd !== this.cwd), (e2) =>
                    e2.child(
                      zedBtn(c, {
                        id: "fb-err-back",
                        label: t("browser.back"),
                        icon: "chevron-left",
                        size: "xs",
                        onClick: (_e, c2) => c2.spawn(async (c3) => this.navigate(this.prevCwd, c3)),
                      })
                    )
                  )
                  .child(
                    zedBtn(c, {
                      id: "fb-retry",
                      label: t("common.refresh"),
                      icon: "refresh-cw",
                      size: "xs",
                      onClick: (_e, c2) =>
                        c2.spawn(async (c3) => {
                          if (this.dirs.length > 0 && this.hasMore) await this.loadMore(c3);
                          else await this.navigate(this.cwd, c3, { resetFilter: false });
                        }),
                    })
                  )
              )
          )
        )
        // Virtualized dynamic directory list
        .child(
          div()
            .relative()
            .flex_1()
            .min_h(0)
            .w_full()
            .bg(c.popover)
            .when(this.showLoading && this.dirs.length === 0, (el) =>
              el.child(
                div()
                  .px(12)
                  .py(10)
                  .text_size(UI.fsControl)
                  .text_color(c.dim)
                  .child(t("browser.loadingOn", { host: loadingHostLabel }))
              )
            )
            .when(!this.loading && !this.error && this.dirs.length === 0, (el) =>
              el.child(
                div()
                  .px(12)
                  .py(10)
                  .text_size(UI.fsControl)
                  .text_color(c.dim)
                  .child(this.filterQuery ? t("browser.emptyFilter", { q: this.filterQuery }) : t("browser.emptyDir"))
              )
            )
            .when(showList, (el) =>
              el
                .child(
                  v_virtual_list(
                    "fb-dir-list",
                    displayItems.length,
                    UI.rowH,
                    (i) => displayItems[i]?.path || String(i),
                    (range) =>
                      displayItems.slice(range.start, range.end).map((d, offset) => {
                        const idx = range.start + offset;
                        if (d.__loadMore) {
                          return h_flex()
                            .w_full()
                            .h(UI.rowH)
                            .px(11)
                            .bg(c.chrome)
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover((sh) => sh.bg(c.hover))
                            .child(div().text_size(UI.fsControl).font_medium().text_color(c.accentText).child(d.name));
                        }
                        return h_flex()
                          .w_full()
                          .h(UI.rowH)
                          .px(11)
                          .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                          .items_center()
                          .justify_between()
                          .gap(8)
                          .cursor_pointer()
                          .hover((sh) => sh.bg(c.hover))
                          .child(
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .gap(8)
                              .items_center()
                              .child(
                                svg(I("folder"))
                                  .w(14)
                                  .h(14)
                                  .flex_none()
                                  .text_color(d.isGit ? c.accentText : c.muted)
                              )
                              .child(flexTruncateText(d.name, { size: UI.fsBody, color: c.fg }))
                          )
                          .child(
                            h_flex()
                              .flex_none()
                              .gap(6)
                              .items_center()
                              .when(Boolean(d.isGit), (e2) =>
                                e2.child(
                                  div()
                                    .px(6)
                                    .h(18)
                                    .bg(c.raised)
                                    .flex()
                                    .items_center()
                                    .text_size(UI.fsMeta)
                                    .text_color(c.done)
                                    .child(t("browser.gitPill"))
                                )
                              )
                              .child(svg(I("chevron-right")).w(13).h(13).text_color(c.dim))
                          );
                      })
                  )
                    .size_full()
                    .opacity(this.showLoading ? 0.55 : 1)
                    .on_item_click((key, c2) => {
                      if (key === "__LOAD_MORE__") {
                        c2.spawn(async (c3) => this.loadMore(c3));
                      } else if (key) {
                        c2.spawn(async (c3) => this.navigate(key, c3));
                      }
                    })
                )
                .child(Scrollbar.vertical("fb-dir-list").viewport_from_layout().absolute().inset_0())
            )
        )
        // Clean Flush Footer
        .child(
          zedDlgFoot(c, {
            leftEl: h_flex()
              .gap(6)
              .items_center()
              .min_w(0)
              .when(this.isGit, (el) =>
                el.child(
                  div()
                    .px(6)
                    .h(19)
                    .bg(c.raised)
                    .flex()
                    .items_center()
                    .text_size(UI.fsMeta)
                    .text_color(c.done)
                    .child(t("browser.gitRepoPill"))
                )
              )
              .when(this.hasMore, (el) =>
                el.child(
                  zedBtn(c, {
                    id: "fb-load-more",
                    label: this.loadingMore ? t("common.loading") : t("browser.loadMore"),
                    size: "xs",
                    disabled: this.loadingMore,
                    onClick: (_e, c2) => c2.spawn(async (c3) => this.loadMore(c3)),
                  })
                )
              ),
            rightEl: h_flex()
              .h_full()
              .p(0)
              .gap(0)
              .items_center()
              .child(
                zedBtn(c, {
                  id: "fb-cancel",
                  label: t("common.cancel"),
                  flush: true,
                  minW: 72,
                  onClick: (_e, c2) => onCancel?.(c2),
                })
              )
              .child(
                zedBtn(c, {
                  id: "fb-select",
                  label: t("browser.selectFolder"),
                  variant: "primary",
                  flush: true,
                  minW: 96,
                  disabled: !this.cwdValid || Boolean(this.error) || this.loading,
                  onClick: (_e, c2) => onSelect?.(this.cwd, c2),
                })
              ),
          })
        )
    );
  }
}
