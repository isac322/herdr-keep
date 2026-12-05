import { View, div, svg } from "gpui-kit";
import type { AsyncContext, ClickEvent, Context, Element, FocusHandle, MouseButtonEvent } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, spaces } from "herdr";
import {
  C,
  I,
  UI,
  t,
  renderProjectIcon,
  SCRATCH_PROJECT_KEY,
  getState,
  getSettings,
  setUi,
  getAllProjects,
  getUnifiedProjects,
  findUnifiedProjectByKey,
  openProjectHome,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  zedRailRow,
  zedIconBtn,
  zedPopupFrame,
  bindPopupEscapeKey,
  captureAnchorBounds,
  toggleAnchoredPopup,
  createViewScope,
  normalizeKey,
  flexTruncateText,
} from "../../src/keep_core.ts";
import type { ProjectMeta, ViewScope } from "../../src/keep_types.ts";

type AnchorBounds = { x: number; y: number; width: number; height: number };

export default class KeepProjectFilter extends View {
  _scope!: ViewScope | null;
  at!: number;
  handle!: FocusHandle | null;
  _menuBounds!: AnchorBounds | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    this._scope = createViewScope(this, cx);
    bindPopupEscapeKey(cx);
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);
  }

  close() {
    this._scope?.close();
    this._scope = null;
    const p = props();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.handle?.release();
  }

  render(_cx: Context): Element {
    const c = C();
    const s = getSettings();
    const st = getState();
    const rawActive: string | null = st.ui.projectFilter || null;
    const list = props()?.projects as ProjectMeta[] | undefined;

    const projMap = new Map<string, ProjectMeta>();
    const sourceList: ProjectMeta[] = Array.isArray(list)
      ? list
      : getUnifiedProjects(st, spaces(), s).map((up) => {
          const defB = up.bindings[0] || null;
          return {
            key: up.projectId,
            persistedKey: defB?.persistedKey || null,
            persisted: up.bindings.some((b) => b.persisted),
            machine: up.bindings.length === 1 ? (defB?.machine ?? null) : null,
            name: up.name,
            folder: defB?.folder || "",
            root: defB?.root || "",
            commonDir: defB?.commonDir || null,
            color: up.color,
            customColor: up.customColor,
            faviconPath: up.faviconPath,
            isScratch: up.isScratch,
            spaceIds: up.spaceIds,
            updatedAt: up.updatedAt,
            createdAt: up.createdAt,
          } as ProjectMeta;
        });
    const unifiedHit =
      rawActive && rawActive !== SCRATCH_PROJECT_KEY ? findUnifiedProjectByKey(rawActive, st, spaces(), s) : null;
    const active: string | null =
      rawActive && rawActive !== SCRATCH_PROJECT_KEY ? unifiedHit?.projectId || rawActive : rawActive;
    for (const p of sourceList) {
      if (!projMap.has(p.key)) projMap.set(p.key, p);
    }
    const projects = Array.from(projMap.values());
    projects.sort((a, b) => {
      const aS = Boolean(a.isScratch || a.key === SCRATCH_PROJECT_KEY);
      const bS = Boolean(b.isScratch || b.key === SCRATCH_PROJECT_KEY);
      return aS === bS ? 0 : aS ? 1 : -1;
    });
    const entries: Array<string | null> = [null, ...projects.map((p) => p.key)];
    if (this.at < 0 || this.at >= entries.length) {
      const idx = entries.indexOf(active);
      this.at = idx >= 0 ? idx : 0;
    }

    const selectFilter = (keyVal: string | null) => {
      setUi({ projectFilter: keyVal });
      closePopupAction(props());
    };

    const pfContentH = entries.length * 28 + 6;
    const pfMaxH = 340;
    const pfNeedsScroll = pfContentH > pfMaxH;

    return zedPopupFrame(c, {
      id: "keep-project-filter-popup",
      width: UI.popupFilterW,
      focusHandle: this.handle,
      onEscape: () => closePopupAction(props(), "escape"),
      onKeyDown: (ev, c2) => {
        const nk = normalizeKey(ev);
        if (nk.key === "escape" && nk.unmodified) return closePopupAction(props(), "escape");
        if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified) {
          this.at = (this.at + 1) % entries.length;
          c2.notify();
        } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified) {
          this.at = (this.at - 1 + entries.length) % entries.length;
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
            .h(26)
            .px(9)
            .bg(c.chrome)
            .items_center()
            .justify_between()
            .gap(6)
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
          v_flex()
            .id("pf-list")
            .w_full()
            .when(pfNeedsScroll, (el) => el.h(pfMaxH).overflow_hidden().overflow_y_scrollbar())
            .py(3)
            .gap(0)
            .child(
              zedRailRow(c, {
                id: "pf-all",
                h: 28,
                px: 9,
                railColor: !active ? c.selRail : "#00000000",
                bg: !active ? c.selected : this.at === 0 ? c.hover : "#00000000",
                hoverBg: !active ? c.selected : c.hover,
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
              projects.map((p, i) => {
                const isSel = active === p.key;
                const isKey = this.at === i + 1;
                const isScratchProj = Boolean(p.isScratch || p.key === SCRATCH_PROJECT_KEY);
                const dispName = isScratchProj ? t("common.noProject") : p.name;
                const menuTriggerId = `pf-menu-${p.key}`;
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
                      projectKey: p.persistedKey || p.key,
                      projectName: dispName,
                      folder: p.folder || "",
                      machine: p.machine ?? null,
                      spaceId: p.spaceIds?.[0] || null,
                      color: p.color || null,
                      faviconPath: p.faviconPath || "",
                    },
                  });
                };
                return zedRailRow(c, {
                  id: `pf-${p.key}`,
                  h: 28,
                  px: 9,
                  railColor: isSel ? c.selRail : "#00000000",
                  bg: isSel ? c.selected : isKey ? c.hover : i % 2 === 1 ? c.rowAlt : "#00000000",
                  hoverBg: isSel ? c.selected : c.hover,
                  onClick: () => selectFilter(p.key),
                  onRightClick: !isScratchProj ? (ev) => openProjMenu(ev) : null,
                  child: h_flex()
                    .w_full()
                    .items_center()
                    .justify_between()
                    .gap(6)
                    .child(
                      h_flex()
                        .flex_1()
                        .gap(6)
                        .items_center()
                        .min_w(0)
                        .child(
                          renderProjectIcon(dispName, {
                            isScratch: isScratchProj,
                            size: 14,
                            c,
                            color: p.color,
                            faviconPath: p.faviconPath,
                          })
                        )
                        .child(
                          flexTruncateText(p.machine ? `${dispName} @${p.machine}` : dispName, {
                            size: UI.fsControl,
                            weight: "medium",
                            color: isSel ? c.fg : c.muted,
                          })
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
                                id: `pf-home-${p.key}`,
                                icon: "home",
                                tip: t("projectHome.openTip"),
                                size: 22,
                                iconSize: 12,
                                quiet: true,
                                onClick: () => {
                                  openProjectHome(p.persistedKey || p.key);
                                  closePopupAction(props());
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
            )
        ),
    });
  }
}
