import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { props } from "herdr";
import {
  C,
  UI,
  t,
  createViewScope,
  listCursorIndex,
  zedEmpty,
  zedMenuList,
  zedMenuRow,
  zedParentScope,
  zedPopupFrame,
  zedSectionHead,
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

      const maxListH = 260;
      const needsScroll = files.length * UI.listRowH + UI.menuPadY * 2 > maxListH;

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
          if (!nk.unmodified) return;
          const next = listCursorIndex(nk.key, this.at, files.length);
          if (next !== null) {
            this.at = next;
            this.scroll?.scroll_to_item?.(next);
            c2.notify();
          } else if (nk.key === "enter") selectIdx(this.at);
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .child(
            zedSectionHead(c, {
              label: mode === "secondary" ? t("files.pickerCompareTitle") : t("files.pickerTitle"),
              count: files.length,
            })
          )
          .when(files.length === 0, (el) =>
            el.child(
              v_flex()
                .h(96)
                .child(zedEmpty(c, { title: t("files.pickerEmpty") }))
            )
          )
          .when(files.length > 0, (el) =>
            el.child(
              zedScrollRegion(
                zedMenuList(
                  files.map((ft, idx) => {
                    const isActive = ft.path === currentPath && (ft.machine ?? null) === (currentMachine ?? null);
                    const ext = fileExtensionOf(ft.name);
                    const rowId = `fp-row-${idx}-${fileTabKey(ft.path, ft.machine)}`;
                    return zedMenuRow(c, {
                      id: rowId,
                      label: ft.name,
                      tooltip: ft.path,
                      cursor: this.at === idx,
                      current: isActive,
                      icon: div()
                        .w(28)
                        .flex_none()
                        .overflow_hidden()
                        .text_size(UI.fsMeta)
                        .font_semibold()
                        .text_color(fileExtensionColor(c, ext))
                        .child(ext),
                      trailing: h_flex()
                        .flex_none()
                        .gap(8)
                        .items_center()
                        .when(Boolean(ft.preview), (el2) =>
                          el2.child(div().text_size(UI.fsMeta).text_color(c.dim).child(t("common.preview")))
                        )
                        .when(mode !== "secondary", (el2) =>
                          el2.child(
                            zedParentScope(rowId, () =>
                              zedIconBtn(c, {
                                id: `fp-close-${idx}`,
                                icon: "x",
                                tip: t("common.close"),
                                size: "xs",
                                onClick: (_ev, c2) => {
                                  const remaining = closeFileTab(tabId, ft.path, ft.machine).files.length;
                                  if (remaining === 0) {
                                    focusActiveTerminalPane(tabId);
                                    closePopupAction(this.liveProps(), "action");
                                  } else c2.notify();
                                },
                              })
                            )
                          )
                        )
                        // The check of the open file sits past the close button, so the others keep its place.
                        .when(!isActive, (el2) => el2.child(div().size(UI.iconSm).flex_none())),
                      onHover: (hovered, c2) => {
                        if (!hovered || this.at === idx) return;
                        this.at = idx;
                        c2.notify();
                      },
                      onClick: () => selectIdx(idx),
                    });
                  })
                ).when(needsScroll, (x) => x.h(maxListH).overflow_hidden().overflow_y_scrollbar()),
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
                .h(UI.dlgFootH)
                .border_t(1)
                .border_color(c.ruleOnPopover)
                .items_stretch()
                .justify_end()
                .child(
                  zedBtn(c, {
                    id: "fp-close-all",
                    label: t("files.pickerCloseAll"),
                    flush: true,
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
