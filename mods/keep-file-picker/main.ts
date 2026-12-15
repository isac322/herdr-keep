import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props } from "herdr";
import {
  C,
  UI,
  t,
  createViewScope,
  flexTruncateText,
  zedPopupFrame,
  zedRailRow,
  zedIconBtn,
  zedBtn,
  bindPopupEscapeKey,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  focusActiveTerminalPane,
  normalizeKey,
  getThreadFileStage,
  activateFileTab,
  closeFileTab,
  closeAllFileTabs,
  setSecondaryFileTab,
  fileTabKey,
  fileExtensionOf,
  fileExtensionColor,
  zedScrollRegion,
  withFrameSnapshot,
} from "../../src/keep_core.ts";
import type { ViewScope } from "../../src/keep_types.ts";

export default class KeepFilePicker extends View {
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  handle!: FocusHandle | null;
  scroll!: ScrollHandle | null;
  at!: number;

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

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-file-picker",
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

  close(): void {
    this._scope?.close();
    this._scope = null;
    const p = this.liveProps();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.scroll?.release();
    this.scroll = null;
    this.handle?.release();
    this.handle = null;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const p = this.liveProps();
      const tabId = typeof p.tabId === "string" ? p.tabId : "";
      const mode = p.mode === "secondary" ? "secondary" : "stage";
      const stage = getThreadFileStage(tabId);
      const files = stage.files;

      const currentPath = mode === "secondary" ? stage.secondaryPath : stage.activePath;
      const currentMachine = mode === "secondary" ? stage.secondaryMachine : stage.activeMachine;
      if (this.at < 0 || this.at >= files.length) {
        const idx = files.findIndex((f) => f.path === currentPath && (f.machine ?? null) === (currentMachine ?? null));
        this.at = Math.max(idx, 0);
      }

      const selectIdx = (idx: number): void => {
        const ft = files[idx];
        if (!ft || !tabId) return;
        if (mode === "secondary") {
          setSecondaryFileTab(tabId, ft.path, ft.machine);
        } else {
          activateFileTab(tabId, ft.path, ft.machine, { ensureVisible: true, focusFiles: true });
        }
        closePopupAction(this.liveProps(), "action");
      };

      const listH = Math.min(260, Math.max(60, files.length * 30 + 6));
      const needsScroll = files.length * 30 + 6 > 260;

      return zedPopupFrame(c, {
        id: "keep-file-picker-popup",
        width: 280,
        focusHandle: this.handle,
        onEscape: () => closePopupAction(this.liveProps(), "escape"),
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) {
            closePopupAction(this.liveProps(), "escape");
            return;
          }
          if (files.length === 0) return;
          if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified) {
            this.at = (this.at + 1) % files.length;
            this.scroll?.scroll_to_item?.(this.at);
            c2.notify();
          } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified) {
            this.at = (this.at - 1 + files.length) % files.length;
            this.scroll?.scroll_to_item?.(this.at);
            c2.notify();
          } else if (nk.key === "enter" && nk.unmodified) {
            selectIdx(this.at);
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
                flexTruncateText(mode === "secondary" ? t("files.pickerCompareTitle") : t("files.pickerTitle"), {
                  size: UI.fsMeta,
                  weight: "semibold",
                  color: c.dim,
                })
              )
              .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(`${files.length}`))
          )
          .when(files.length === 0, (el) =>
            el.child(div().p(12).text_size(UI.fsSub).text_color(c.dim).child(t("files.pickerEmpty")))
          )
          .when(files.length > 0, (el) =>
            el.child(
              zedScrollRegion(
                v_flex()
                  .w_full()
                  .when(needsScroll, (x) => x.h(listH).overflow_hidden().overflow_y_scrollbar())
                  .py(3)
                  .children(
                    files.map((ft, idx) => {
                      const isActive = ft.path === currentPath && (ft.machine ?? null) === (currentMachine ?? null);
                      const ext = fileExtensionOf(ft.name);
                      const ec = fileExtensionColor(c, ext);
                      const key = fileTabKey(ft.path, ft.machine);
                      return zedRailRow(c, {
                        id: `fp-row-${idx}-${key}`,
                        h: 30,
                        px: 9,
                        railColor: isActive ? c.selRail : "#00000000",
                        bg: isActive ? c.selected : this.at === idx ? c.hover : "#00000000",
                        hoverBg: isActive ? c.selected : c.hover,
                        onClick: () => selectIdx(idx),
                        child: h_flex()
                          .w_full()
                          .items_center()
                          .justify_between()
                          .gap(6)
                          .child(
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .gap(6)
                              .items_center()
                              .child(
                                div()
                                  .flex_none()
                                  .text_size(Math.max(8.5, UI.fsMeta - 1))
                                  .font_semibold()
                                  .text_color(ec)
                                  .child(ext)
                              )
                              .child(
                                flexTruncateText(ft.name, {
                                  size: UI.fsSub,
                                  weight: isActive ? "semibold" : "medium",
                                  color: isActive ? c.fg : c.muted,
                                  childEl: div()
                                    .when(ft.preview, (el2) => el2.italic())
                                    .text_size(UI.fsSub)
                                    .when(isActive, (el2) => el2.font_semibold())
                                    .when(!isActive, (el2) => el2.font_medium())
                                    .text_color(isActive ? c.fg : c.muted)
                                    .truncate()
                                    .child(ft.name),
                                })
                              )
                          )
                          .when(mode !== "secondary", (el2) =>
                            el2.child(
                              zedIconBtn(c, {
                                id: `fp-close-${idx}`,
                                icon: "x",
                                tip: t("common.close"),
                                size: 18,
                                iconSize: 11,
                                quiet: true,
                                onMouseDown: (_ev, c2) => c2.stop_propagation(),
                                onClick: (_ev, c2) => {
                                  c2.stop_propagation();
                                  const remaining = closeFileTab(tabId, ft.path, ft.machine).files.length;
                                  if (remaining === 0) {
                                    focusActiveTerminalPane(tabId);
                                    closePopupAction(this.liveProps(), "action");
                                  } else c2.notify();
                                },
                              })
                            )
                          ),
                      });
                    })
                  ),
                "fp-list",
                this.scroll,
                { trackScroll: true }
              )
            )
          )
          .when(mode !== "secondary" && files.length > 1, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .w_full()
                .h(30)
                .px(8)
                .bg(c.chrome)
                .border_t(1)
                .border_color(c.borderSubtle)
                .items_center()
                .justify_end()
                .child(
                  zedBtn(c, {
                    id: "fp-close-all",
                    label: t("files.pickerCloseAll"),
                    size: "xs",
                    variant: "ghost",
                    onClick: () => {
                      if (tabId) {
                        closeAllFileTabs(tabId);
                        focusActiveTerminalPane(tabId);
                      }
                      closePopupAction(this.liveProps(), "action");
                    },
                  })
                )
            )
          ),
      });
    }, this._scope);
  }
}
