import { View } from "gpui-kit";
import type { AsyncContext, ClickEvent, Context, Element, FocusHandle, MouseButtonEvent } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces } from "herdr";
import {
  C,
  UI,
  t,
  withFrameSnapshot,
  renderProjectIcon,
  renderHostPill,
  machineTone,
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
  zedFocusOrder,
  zedInertRegion,
  zedIconBtn,
  zedMenuRow,
  zedSectionHead,
  listCursorIndex,
  zedPill,
  zedPopupFrame,
  bindPopupEscapeKey,
  captureAnchorBounds,
  toggleAnchoredPopup,
  createViewScope,
  normalizeKey,
  zedScrollRegion,
  type UnifiedProject,
  overlayProps,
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

  private hovered: string | null = null;

  private liveProps(initial?: Record<string, any> | null): Record<string, any> {
    return overlayProps(this, initial);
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

  close() {
    this._scope?.close();
    this._scope = null;
    const p = this.liveProps();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.scroll?.release();
    this.scroll = null;
    this.handle?.release();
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

      const pfMaxH = 340;
      const pfNeedsScroll = entries.length * UI.listRowH + UI.menuPadY * 2 > pfMaxH;

      return zedPopupFrame(c, {
        id: "keep-project-filter-popup",
        width: UI.popupFilterW,
        focusHandle: this.handle,
        onEscape: () => closePopupAction(this.liveProps(), "escape"),
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) return closePopupAction(this.liveProps(), "escape");
          if (!nk.unmodified) return;
          const next = listCursorIndex(nk.key, this.at, entries.length);
          if (next !== null) {
            this.at = next;
            this.scroll?.scroll_to_item?.(next);
            c2.notify();
          } else if (nk.key === "enter") {
            selectFilter(entries[this.at] ?? null);
          }
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .child(zedSectionHead(c, { label: t("filter.title"), count: projects.length }))
          .child(
            zedScrollRegion(
              v_flex()
                .w_full()
                .when(pfNeedsScroll, (el) => el.h(pfMaxH)),
              "pf-list",
              this.scroll,
              {
                trackScroll: true,
                bar: "fit",
                padY: UI.menuPadY,
                children: [
                  zedMenuRow(c, {
                    id: "pf-all",
                    label: t("filter.allProjects"),
                    icon: "layers",
                    cursor: this.at === 0,
                    current: !active,
                    selectable: true,
                    onClick: () => selectFilter(null),
                  }),
                  ...projects.map((up, i) => {
                    const pid = projIdOf(up);
                    const defB = up.bindings?.[0] || null;
                    const isSel = active === pid;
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
                    const inUse = this.hovered === pid || this.at === i + 1;
                    const trailing = () =>
                      h_flex()
                        .flex_none()
                        .items_center()
                        .gap(2)
                        .when(Boolean(countTxt), (el) =>
                          el.child(
                            zedPill(c, {
                              label: countTxt,
                              tone: allOffline ? machineTone("offline") : "neutral",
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
                        // Their places stay, so nothing moves when they show.
                        .when(!isScratchProj, (el) =>
                          el.child(
                            zedInertRegion(!inUse, () =>
                              h_flex()
                                .gap(2)
                                .when(!inUse, (x) => x.invisible())
                                .child(
                                  zedIconBtn(c, {
                                    id: `pf-home-${pid}`,
                                    icon: "home",
                                    tip: t("projectHome.openTip"),
                                    size: "sm",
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
                                    size: "sm",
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
                          )
                        );
                    // Tab reaches a row before the buttons on it.
                    return zedFocusOrder(i * 2 + 1, () =>
                      zedMenuRow(c, {
                        id: `pf-${pid}`,
                        label: dispName,
                        icon: renderProjectIcon(dispName, {
                          isScratch: isScratchProj,
                          size: UI.icon,
                          c,
                          showFavicons: s.showRepoFavicons !== false,
                          color: up.color as `#${string}` | null,
                          faviconPath: up.faviconPath,
                          faviconMachine: up.faviconMachine ?? null,
                          icon: up.icon || null,
                          seed: up.repoIdentity || up.projectId || dispName,
                        }),
                        trailing: zedFocusOrder(i * 2 + 2, trailing),
                        cursor: this.at === i + 1,
                        current: isSel,
                        selectable: true,
                        onHover: (hovered, c2) => {
                          const next = hovered ? pid : this.hovered === pid ? null : this.hovered;
                          if (next === this.hovered) return;
                          this.hovered = next;
                          c2.notify();
                        },
                        onClick: () => selectFilter(pid),
                        onRightClick: !isScratchProj ? (ev) => openProjMenu(ev) : null,
                      })
                    );
                  }),
                ],
              }
            )
          ),
      });
    }, this._scope);
  }
}
