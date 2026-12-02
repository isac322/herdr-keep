import { View, div, image } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, checking } from "herdr";
import { C, UI, createViewScope, isRecentKeepDocWrite } from "../../src/keep_core.ts";
import type { ViewScope } from "../../src/keep_types.ts";

const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" } as const;
type ToastLevel = keyof typeof DOT;
type DotColorKey = (typeof DOT)[ToastLevel];

export default class KeepToast extends View {
  _scope!: ViewScope | null;
  _suppressed!: boolean;
  _pendingCheck!: boolean;
  copied!: boolean;

  init(_props: Record<string, any> | undefined, cx: Context) {
    this._scope = createViewScope(this, cx);
    this._suppressed = false;
    this._pendingCheck = false;
    this.copied = false;
    const p = (props() ?? {}) as Record<string, any>;
    if (p.title === "Layout changed elsewhere") {
      if (isRecentKeepDocWrite(4500)) {
        this._suppressed = true;
        if (!checking() && p?.overlay) closeOverlay(p.overlay);
      } else if (!checking()) {
        this._pendingCheck = true;
        this._scope.spawn(async (cAsync, isClosed) => {
          for (let i = 0; i < 4; i++) {
            await cAsync.sleep?.(45);
            if (isClosed()) return;
            if (isRecentKeepDocWrite(4500)) {
              this._suppressed = true;
              this._pendingCheck = false;
              const ov = props()?.overlay ?? p?.overlay;
              if (ov) closeOverlay(ov);
              return;
            }
          }
          if (!isClosed()) {
            this._pendingCheck = false;
            cAsync.notify();
          }
        });
      }
    }
  }

  close() {
    this._scope?.close();
    this._scope = null;
  }

  render(_cx: Context): Element {
    if (this._suppressed || this._pendingCheck) return div();
    const c = C();
    const p = (props() ?? {}) as Record<string, any>;
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    const text = (value: string | number | boolean) =>
      p.fitHeight
        ? div().child(value)
        : div()
            .truncate()
            .child(typeof value === "string" ? value.split("\n", 1)[0] : value);
    const dotKey: DotColorKey = DOT[p.level as ToastLevel] ?? "accent";
    return h_flex()
      .id("keep-toast")
      .when(p.fitHeight, (el) => el.w_full().min_h(70).flex_none().py(12))
      .when(!p.fitHeight, (el) => el.size_full())
      .px(18)
      .gap(12)
      .items_center()
      .bg(c.popover)
      .border_1()
      .border_color(c.border)
      .cursor_pointer()
      .hover((s) => s.bg(c.hover))
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        if (p?.overlay) closeOverlay(p.overlay);
      })
      .child(
        p.icon
          ? image(p.icon).w(18).h(18).flex_none()
          : div()
              .size(8)
              .rounded(4)
              .flex_none()
              .bg(c[dotKey] ?? c.accent)
      )
      .child(
        v_flex()
          .flex_1()
          .overflow_hidden()
          .child(
            text(login ? `${login[1]} needs a login: run` : (p.title ?? ""))
              .font_semibold()
              .text_size(UI.fsBody)
              .text_color(c.fg)
          )
          .when(!login && Boolean(p.body), (el) => el.child(text(p.body).text_size(UI.fsSub).text_color(c.muted)))
          .when(Boolean(login), (el) =>
            el.child(
              h_flex()
                .gap(8)
                .items_center()
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .tooltip(command!)
                    .text_size(UI.fsSub)
                    .text_color(c.muted)
                    .child(command!)
                )
                .child(
                  div()
                    .id("toast-login-copy")
                    .flex_none()
                    .px(6)
                    .py(3)
                    .rounded(4)
                    .bg(c.raised)
                    .text_size(UI.fsSub)
                    .text_color(c.fg)
                    .cursor_pointer()
                    .hover((s) => s.bg(c.hover))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      cx.write_to_clipboard(command!);
                      this.copied = true;
                      cx.notify();
                    })
                    .child(this.copied ? "Copied" : "Copy")
                )
            )
          )
      );
  }
}
