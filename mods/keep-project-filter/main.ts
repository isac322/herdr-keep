import { View, div, svg } from "gpui-kit";
import type { AsyncContext, ClickEvent, Context, Element, FocusHandle, MouseButtonEvent } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props, spaces } from "herdr";
import {
  C,
  I,
  UI,
  t,
  withFrameSnapshot,
  renderProjectIcon,
  renderHostPill,
  formatBindingCountLabel,
  SCRATCH_PROJECT_KEY,
  getState,
  getSettings,
  setUi,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  openProjectHome,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  zedRailRow,
  zedIconBtn,
  zedPill,
  zedPopupFrame,
  bindPopupEscapeKey,
  captureAnchorBounds,
  toggleAnchoredPopup,
  createViewScope,
  normalizeKey,
  flexTruncateText,
  zedScrollRegion,
  type UnifiedProject,
} from "../../src/keep_core.ts";
import type { ViewScope } from "../../src/keep_types.ts";

type AnchorBounds = { x: number; y: number; width: number; height: number };

export default class KeepProjectFilter extends View {
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  at!: number;
  handle!: FocusHandle | null;
  scroll!: ScrollHandle | null;
  _menuBounds!: AnchorBounds | null;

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

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-project-filter",
      overlay: p.overlay as string | undefined,
      autoReconnect: false,
    });
    bindPopupEscapeKey(cx);
    this.at = -1;
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.handle.focus();
    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);
  }

  close(): void | Promise<void> {
    const closing = this._scope?.close();
    this._scope = null;
    const p = this.liveProps();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.scroll?.release();
    this.scroll = null;
    this.handle?.release();
    return closing;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const p = this.liveProps();
      const c = C();
      const s = getSettings();
      const st = getState();
      const allSpaces = spaces();
      const rawActive: string | null = st.ui.projectFilter || null;
      const list = p.projects as any[] | undefined;

      const unifiedList: UnifiedProject[] = getUnifiedProjects(st, allSpaces);
      const byId = new Map<string, UnifiedProject>();
      for (const up of unifiedList) {
        byId.set(up.projectId, up);
      }
      const projects: UnifiedProject[] = Array.isArray(list)
        ? list
            .map(
              (item) => findUnifiedProjectByKey(item?.projectId || item?.key, st, allSpaces) || (item as UnifiedProject)
            )
            .filter(
              (v, idx, arr) =>
                v && arr.findIndex((x) => (x.projectId || (x as any).key) === (v.projectId || (v as any).key)) === idx
            )
        : Array.from(byId.values());

      const unifiedHit =
        rawActive && rawActive !== SCRATCH_PROJECT_KEY ? findUnifiedProjectByKey(rawActive, st, allSpaces) : null;
      const active: string | null =
        rawActive && rawActive !== SCRATCH_PROJECT_KEY ? unifiedHit?.projectId || rawActive : rawActive;

      projects.sort((a, b) => {
        const aId = a.projectId || (a as any).key;
        const bId = b.projectId || (b as any).key;
        const aS = Boolean(a.isScratch || aId === SCRATCH_PROJECT_KEY);
        const bS = Boolean(b.isScratch || bId === SCRATCH_PROJECT_KEY);
        return aS === bS ? 0 : aS ? 1 : -1;
      });
      const projIdOf = (u: UnifiedProject) => u.projectId || (u as any).key;
      const entries: Array<string | null> = [null, ...projects.map(projIdOf)];
      if (this.at < 0 || this.at >= entries.length) {
        this.at = Math.max(entries.indexOf(active), 0);
      }

      const selectFilter = (keyVal: string | null) => {
        setUi({ projectFilter: keyVal });
        closePopupAction(this.liveProps());
      };

      const rowH = 24;
      const pfMaxH = 340;
      const pfNeedsScroll = entries.length > Math.floor(pfMaxH / rowH);

      return zedPopupFrame(c, {
        id: "keep-project-filter-popup",
        width: UI.popupFilterW,
        focusHandle: this.handle,
        onEscape: () => closePopupAction(this.liveProps(), "escape"),
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) return closePopupAction(this.liveProps(), "escape");
          if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified) {
            this.at = (this.at + 1) % entries.length;
            this.scroll?.scroll_to_item?.(this.at);
            c2.notify();
          } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified) {
            this.at = (this.at - 1 + entries.length) % entries.length;
            this.scroll?.scroll_to_item?.(this.at);
            c2.notify();
          } else if (nk.key === "enter" && nk.unmodified) {
            selectFilter(entries[this.at] ?? null);
          }
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .child(
            h_flex()
              .flex_none()
              .w_full()
              .h(rowH)
              .px(8)
              .items_center()
              .justify_between()
              .gap(8)
              .child(
                flexTruncateText(String(t("filter.title") || "").toUpperCase(), {
                  size: UI.fsMeta,
                  weight: "semibold",
                  color: c.dim,
                })
              )
              .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(`${projects.length}`))
          )
          .child(
            zedScrollRegion(
              v_flex()
                .w_full()
                .when(pfNeedsScroll, (el) => el.h(pfMaxH).overflow_hidden().overflow_y_scrollbar())
                .child(
                  zedRailRow(c, {
                    id: "pf-all",
                    h: rowH,
                    px: 8,
                    bg: this.at === 0 ? c.selected : "#00000000",
                    hoverBg: this.at === 0 ? c.selected : c.hover,
                    onClick: () => selectFilter(null),
                    child: h_flex()
                      .w_full()
                      .items_center()
                      .justify_between()
                      .child(
                        div()
                          .text_size(UI.fsControl)
                          .font_medium()
                          .text_color(!active ? c.fg : c.muted)
                          .child(t("filter.allProjects"))
                      )
                      .when(!active, (el) => el.child(svg(I("check")).w(13).h(13).text_color(c.done))),
                  })
                )
                .children(
                  projects.map((up, i) => {
                    const pid = projIdOf(up);
                    const defB = up.bindings?.[0] || null;
                    const isSel = active === pid;
                    const isKey = this.at === i + 1;
                    const isScratchProj = Boolean(up.isScratch || pid === SCRATCH_PROJECT_KEY);
                    const dispName = isScratchProj ? t("common.noProject") : up.name;
                    const menuTriggerId = `pf-menu-${pid}`;
                    const countTxt = !isScratchProj
                      ? formatBindingCountLabel(up.hostCount || 1, up.bindingCount || 1)
                      : "";
                    const singleMachine =
                      (up.bindingCount || up.bindings?.length || 1) === 1 ? (defB?.machine ?? null) : null;
                    const allOffline =
                      !isScratchProj &&
                      Array.isArray(up.bindings) &&
                      up.bindings.length > 0 &&
                      up.bindings.every((b) => !b.online);
                    const openProjMenu = (
                      ev: MouseButtonEvent | ClickEvent,
                      overrideBounds: AnchorBounds | null = null
                    ) => {
                      const bounds = overrideBounds || captureAnchorBounds(ev);
                      toggleAnchoredPopup({
                        triggerId: menuTriggerId,
                        pressState: { bounds, suppressOpen: false },
                        mod: "keep-context-menu",
                        width: UI.popupMenuW,
                        align: "right",
                        props: {
                          mode: "project",
                          projectId: pid,
                          projectKey: defB?.persistedKey || defB?.projectKey || pid,
                          projectName: dispName,
                          folder: defB?.folder || "",
                          machine: defB?.machine ?? null,
                          spaceId: up.spaceIds?.[0] || null,
                          color: up.color || null,
                          faviconPath: up.faviconPath || "",
                        },
                      });
                    };
                    return zedRailRow(c, {
                      id: `pf-${pid}`,
                      h: rowH,
                      px: 8,
                      bg: isKey ? c.selected : "#00000000",
                      hoverBg: isKey ? c.selected : c.hover,
                      onClick: () => selectFilter(pid),
                      onRightClick: !isScratchProj ? (ev) => openProjMenu(ev) : null,
                      child: h_flex()
                        .w_full()
                        .items_center()
                        .justify_between()
                        .gap(8)
                        .child(
                          h_flex()
                            .flex_1()
                            .gap(8)
                            .items_center()
                            .min_w(0)
                            .child(
                              renderProjectIcon(dispName, {
                                isScratch: isScratchProj,
                                size: 14,
                                c,
                                showFavicons: s.showRepoFavicons !== false,
                                color: up.color as `#${string}` | null,
                                faviconPath: up.faviconPath,
                                faviconMachine: up.faviconMachine ?? null,
                                icon: up.icon || null,
                                seed: up.repoIdentity || up.projectId || dispName,
                              })
                            )
                            .child(
                              flexTruncateText(dispName, {
                                size: UI.fsControl,
                                weight: "medium",
                                color: isSel ? c.fg : c.muted,
                              })
                            )
                            .when(Boolean(countTxt), (el) =>
                              el.child(
                                zedPill(c, {
                                  label: countTxt,
                                  tone: allOffline ? "error" : "neutral",
                                  dot: allOffline,
                                  size: "xs",
                                })
                              )
                            )
                            .when(!countTxt && Boolean(singleMachine), (el) =>
                              el.child(
                                renderHostPill(c, { machine: singleMachine, online: !allOffline, size: "xs", maxW: 84 })
                              )
                            )
                        )
                        .child(
                          h_flex()
                            .flex_none()
                            .items_center()
                            .gap(3)
                            .when(isSel, (el) => el.child(svg(I("check")).w(13).h(13).text_color(c.done)))
                            .when(!isScratchProj, (el) =>
                              el
                                .child(
                                  zedIconBtn(c, {
                                    id: `pf-home-${pid}`,
                                    icon: "home",
                                    tip: t("projectHome.openTip"),
                                    size: 22,
                                    iconSize: 12,
                                    quiet: true,
                                    onClick: () => {
                                      openProjectHome(pid);
                                      closePopupAction(this.liveProps());
                                    },
                                  })
                                )
                                .child(
                                  zedIconBtn(c, {
                                    id: menuTriggerId,
                                    icon: "more-vertical",
                                    tip: t("sidebar.projectMenuTip"),
                                    size: 22,
                                    iconSize: 13,
                                    quiet: true,
                                    onMouseDown: (ev) => {
                                      this._menuBounds = captureAnchorBounds(ev);
                                    },
                                    onClick: (ev) => {
                                      openProjMenu(ev, this._menuBounds);
                                      this._menuBounds = null;
                                    },
                                  })
                                )
                            )
                        ),
                    });
                  })
                ),
              "pf-list",
              this.scroll,
              { trackScroll: true }
            )
          ),
      });
    }, this._scope);
  }
}
