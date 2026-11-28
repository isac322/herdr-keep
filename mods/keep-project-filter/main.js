import { View, div, svg } from "gpui-kit";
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
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  zedRailRow,
  zedColHead,
  zedIconBtn,
  zedPopupFrame,
  captureAnchorBounds,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
} from "./keep_core.js";

export default class KeepProjectFilter extends View {
  init(_props, cx) {
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);
  }

  close() {
    const p = props();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.handle?.release();
  }

  render(_cx) {
    const c = C();
    const s = getSettings();
    const st = getState();
    const active = st.ui.projectFilter || null;
    const list = props()?.projects;

    const projMap = new Map();
    const sourceList = Array.isArray(list) ? list : getAllProjects(st, spaces(), s);
    for (const p of sourceList) {
      if (!projMap.has(p.key)) projMap.set(p.key, p);
    }
    const projects = Array.from(projMap.values());
    projects.sort((a, b) => {
      const aS = Boolean(a.isScratch || a.key === SCRATCH_PROJECT_KEY);
      const bS = Boolean(b.isScratch || b.key === SCRATCH_PROJECT_KEY);
      return aS === bS ? 0 : aS ? 1 : -1;
    });
    const entries = [null, ...projects.map((p) => p.key)];
    if (this.at < 0 || this.at >= entries.length) {
      const idx = entries.indexOf(active);
      this.at = idx >= 0 ? idx : 0;
    }

    const selectFilter = (keyVal) => {
      setUi({ projectFilter: keyVal });
      closePopupAction(props());
    };

    const pfContentH = entries.length * 36 + 8;
    const pfMaxH = 380;
    const pfNeedsScroll = pfContentH > pfMaxH;

    return zedPopupFrame(c, {
      id: "keep-project-filter-popup",
      width: 296,
      onDismiss: () => closePopupAction(props()),
      focusHandle: this.handle,
      onKeyDown: (ev, c2) => {
        if (ev.key === "escape" || ev.key === "Escape") return closePopupAction(props());
        if (ev.key === "down") {
          this.at = (this.at + 1) % entries.length;
          c2.notify();
        } else if (ev.key === "up") {
          this.at = (this.at - 1 + entries.length) % entries.length;
          c2.notify();
        } else if (ev.key === "enter") {
          selectFilter(entries[this.at] ?? null);
        }
      },
      child: v_flex()
        .w_full()
        .bg(c.popover)
        .child(zedColHead(c, t("filter.title"), `${projects.length}`))
        .child(
          v_flex()
            .id("pf-list")
            .w_full()
            .when(pfNeedsScroll, (el) => el.h(pfMaxH).overflow_hidden().overflow_y_scrollbar())
            .py(4)
            .gap(0)
            .child(
              zedRailRow(c, {
                id: "pf-all",
                h: 36,
                px: 12,
                railColor: !active ? c.selRail : "#00000000",
                bg: !active ? c.selected : this.at === 0 ? c.hover : "#00000000",
                hoverBg: !active ? c.selected : c.hover,
                onClick: () => selectFilter(null),
                child: h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .child(div().text_size(UI.fsControl).font_medium().text_color(!active ? c.fg : c.muted).child(t("filter.allProjects")))
                  .when(!active, (el) => el.child(svg(I("check")).w(14).h(14).text_color(c.done))),
              })
            )
            .children(
              projects.map((p, i) => {
                const isSel = active === p.key;
                const isKey = this.at === i + 1;
                const isScratchProj = Boolean(p.isScratch || p.key === SCRATCH_PROJECT_KEY);
                const dispName = isScratchProj ? t("common.noProject") : p.name;
                const menuTriggerId = `pf-menu-${p.key}`;
                const openProjMenu = (ev) => {
                  const press = capturePopupTriggerPress(menuTriggerId, ev);
                  toggleAnchoredPopup({
                    triggerId: menuTriggerId,
                    pressState: press,
                    bounds: captureAnchorBounds(ev),
                    mod: "keep-context-menu",
                    width: 308,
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
                  h: 36,
                  px: 12,
                  railColor: isSel ? c.selRail : "#00000000",
                  bg: isSel ? c.selected : isKey ? c.hover : i % 2 === 1 ? c.rowAlt : "#00000000",
                  hoverBg: isSel ? c.selected : c.hover,
                  onClick: () => selectFilter(p.key),
                  onRightClick: !isScratchProj ? openProjMenu : null,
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
                        .child(renderProjectIcon(dispName, { isScratch: isScratchProj, size: 16, c, color: p.color, faviconPath: p.faviconPath }))
                        .child(div().text_size(UI.fsControl).font_medium().text_color(isSel ? c.fg : c.muted).truncate().child(p.machine ? `${dispName} @${p.machine}` : dispName))
                    )
                    .child(
                      h_flex()
                        .flex_none()
                        .items_center()
                        .gap(4)
                        .when(isSel, (el) => el.child(svg(I("check")).w(14).h(14).text_color(c.done)))
                        .when(!isScratchProj, (el) =>
                          el.child(
                            zedIconBtn(c, {
                              id: menuTriggerId,
                              icon: "more-vertical",
                              tip: t("sidebar.projectMenuTip"),
                              size: 26,
                              iconSize: 14,
                              quiet: true,
                              onMouseDown: (ev) => {
                                this._menuPress = capturePopupTriggerPress(menuTriggerId, ev);
                              },
                              onClick: (ev) => {
                                toggleAnchoredPopup({
                                  triggerId: menuTriggerId,
                                  pressState: this._menuPress,
                                  bounds: captureAnchorBounds(ev),
                                  mod: "keep-context-menu",
                                  width: 308,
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
                                this._menuPress = null;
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
