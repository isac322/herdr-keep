import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { props, focused } from "herdr";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  t,
  getSettings,
  getState,
  lookupThreadMeta,
  buildSnoozePresetOptions,
  snoozeThread,
  wakeThread,
  formatTimeLeft,
  getRememberedCustomSnooze,
  setRememberedCustomSnooze,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  openSettingsDialog,
  zedBtn,
  zedInputBar,
  zedRailRow,
  zedPopupFrame,
  bindPopupEscapeKey,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  flexTruncateText,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepSnooze extends View {
  _scope!: ViewScope | null;
  _closed!: boolean;
  customText!: string;
  invalid!: boolean;
  input!: InputState;
  handle!: FocusHandle;

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, {
      modName: "keep-snooze",
      overlay: (_props?.overlay ?? props()?.overlay) as string | undefined,
      autoReconnect: false,
    });
    bindPopupEscapeKey(cx);
    this.customText = getRememberedCustomSnooze();
    this.invalid = false;
    this.input = trackInputFocus(InputState.new({ placeholder: t("snooze.placeholder"), value: this.customText }), {
      initialFocused: true,
    });
    this.input.on("change", (_e, c2) => {
      this.customText = this.input.value();
      this.invalid = false;
      c2.notify();
    });
    this.input.on("submit", (_e, c2) => this.applyCustom(c2));
    this.handle = cx.focus_handle();
    this.input.focus();
    const p = props();
    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    const p = props();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.input?.release();
    this.handle?.release();
  }

  tabId(): string | null {
    return props()?.tabId || focused()?.tab || null;
  }

  parseCustomMs(raw: string): number | null {
    const str = String(raw || "")
      .trim()
      .toLowerCase();
    if (!str) return null;
    const dur = str.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|분|h|hr|hrs|시간|d|day|days|일)?$/);
    if (dur) {
      const val = Number(dur[1]);
      if (!Number.isFinite(val) || val <= 0) return null;
      const u = dur[2] || "m";
      const mins = u.startsWith("d") || u === "일" ? val * 1440 : u.startsWith("h") || u === "시간" ? val * 60 : val;
      return Date.now() + Math.min(43200, Math.max(1, mins)) * 60000;
    }
    const clk = str.match(/^(\d{1,2}):(\d{2})$/);
    if (clk) {
      const hh = Number(clk[1]);
      const mm = Number(clk[2]);
      if (hh >= 0 && hh < 24 && mm >= 0 && mm < 60) {
        const d = new Date();
        d.setHours(hh, mm, 0, 0);
        if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
        return d.getTime();
      }
    }
    return null;
  }

  applyCustom(cx: KeepCx | null = null): void {
    const id = this.tabId();
    const until = this.parseCustomMs(this.customText);
    if (id && until) {
      setRememberedCustomSnooze(this.customText);
      snoozeThread(id, until);
      closePopupAction(props());
    } else if (cx) {
      this.invalid = true;
      cx.notify();
    }
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const s = getSettings();
      const st = getState();
      const id = this.tabId();
      const meta = id ? lookupThreadMeta(st.threads, id) : null;
      const snoozedUntil = typeof meta?.snoozedUntil === "number" ? meta.snoozedUntil : null;
      const isSnoozed = snoozedUntil != null && snoozedUntil > Date.now() && !meta?.wokeFromSnooze;
      const options = buildSnoozePresetOptions(s.snoozePresets, Date.now(), s.timestampFormat);

      return zedPopupFrame(c, {
        id: "keep-snooze-popup",
        width: UI.popupSnoozeW,
        focusHandle: this.handle,
        onEscape: () => closePopupAction(props(), "escape"),
        onKeyDown: (ev) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified) closePopupAction(props(), "escape");
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          // Flush Picker Input Bar at top
          .child(
            zedInputBar(c, {
              id: "snz-custom-bar",
              input: this.input,
              cx,
              h: 34,
              flush: true,
              invalid: this.invalid,
              leading: h_flex()
                .flex_none()
                .w(30)
                .h_full()
                .items_center()
                .justify_center()
                .child(
                  svg(I("alarm-clock"))
                    .w(14)
                    .h(14)
                    .text_color(this.invalid ? c.error : c.dim)
                ),
              trailing: zedBtn(c, {
                id: "snz-custom-go",
                label: t("snooze.set"),
                variant: "primary",
                flush: true,
                minW: 46,
                onClick: (_e, c2) => this.applyCustom(c2),
              }),
            })
          )
          .when(this.invalid, (el) =>
            el.child(
              div()
                .px(9)
                .py(5)
                .bg(c.errorSurface)
                .text_size(UI.fsMeta)
                .text_color(c.error)
                .child(t("snooze.invalidHint"))
            )
          )
          // Borderless preset rows
          .child(
            v_flex()
              .py(3)
              .gap(0)
              .when(isSnoozed, (el) =>
                el.child(
                  zedRailRow(c, {
                    id: "snz-wake-now",
                    h: 30,
                    px: 9,
                    railColor: c.blocked,
                    bg: c.blockedSurface,
                    hoverBg: c.blockedSurface,
                    onClick: () => {
                      if (id) wakeThread(id);
                      closePopupAction(props());
                    },
                    child: h_flex()
                      .w_full()
                      .items_center()
                      .justify_between()
                      .child(
                        h_flex()
                          .gap(7)
                          .items_center()
                          .child(svg(I("bell")).w(14).h(14).text_color(c.blocked))
                          .child(
                            div().text_size(UI.fsControl).font_medium().text_color(c.blocked).child(t("common.wakeNow"))
                          )
                      )
                      .child(
                        div()
                          .text_size(UI.fsMeta)
                          .text_color(c.blocked)
                          .child(t("time.left", { time: formatTimeLeft((snoozedUntil ?? 0) - Date.now()) }))
                      ),
                  })
                )
              )
              .children(
                options.map((opt, idx) =>
                  zedRailRow(c, {
                    id: `snz-opt-${idx}`,
                    h: 28,
                    px: 9,
                    bg: idx % 2 === 1 ? c.rowAlt : "#00000000",
                    hoverBg: c.hover,
                    onClick: () => {
                      if (id) snoozeThread(id, opt.until);
                      closePopupAction(props());
                    },
                    child: h_flex()
                      .w_full()
                      .items_center()
                      .justify_between()
                      .gap(6)
                      .child(
                        h_flex()
                          .gap(7)
                          .items_center()
                          .flex_1()
                          .min_w(0)
                          .child(svg(I("clock")).w(13).h(13).flex_none().text_color(c.muted))
                          .child(flexTruncateText(opt.label, { size: UI.fsControl, color: c.fg }))
                      )
                      .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(opt.sub)),
                  })
                )
              )
          )
          // Stepped footer row
          .child(
            zedRailRow(c, {
              id: "snz-edit-options",
              h: 28,
              px: 9,
              bg: c.chrome,
              hoverBg: c.hover,
              onClick: () => {
                closePopupAction(props());
                openSettingsDialog({ tab: "threads" });
              },
              child: h_flex()
                .gap(7)
                .items_center()
                .child(svg(I("sliders")).w(14).h(14).text_color(c.muted))
                .child(div().text_size(UI.fsSub).text_color(c.muted).child(t("snooze.editOptions"))),
            })
          ),
      });
    }, this._scope);
  }
}
