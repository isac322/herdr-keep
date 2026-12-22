import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { props, focused } from "herdr";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";
import {
  ACTION_ICON,
  C,
  UI,
  t,
  getSettings,
  getState,
  lookupSessionView,
  buildSnoozePresetOptions,
  snoozeThread,
  wakeThread,
  formatSnoozeEnd,
  formatTimeLeft,
  getRememberedCustomSnooze,
  setRememberedCustomSnooze,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  openSettingsDialog,
  zedBtn,
  zedInputBar,
  zedMenuList,
  zedMenuRow,
  zedMenuSep,
  zedPopupFrame,
  anyInputFocused,
  listCursorIndex,
  bindPopupEscapeKey,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  onInputChange,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

interface SnoozeRow {
  id: string;
  label: string;
  icon: string;
  trailing?: string;
  run: () => void;
}

export default class KeepSnooze extends View {
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  customText!: string;
  invalid!: boolean;
  input!: InputState;
  handle!: FocusHandle;
  /** Row under the keyboard; -1 is the time field. */
  private at = -1;
  /** One Enter can arrive both as a key and as the field's submit; the next render clears this. */
  private enterTaken = false;

  private liveProps(fallback?: Record<string, unknown> | null): Record<string, any> {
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

  init(_props: Record<string, unknown> | undefined, cx: AsyncContext): void {
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-snooze",
      overlay: p.overlay as string | undefined,
      autoReconnect: false,
    });
    bindPopupEscapeKey(cx);
    this.customText = getRememberedCustomSnooze();
    this.invalid = false;
    this.input = trackInputFocus(InputState.new({ placeholder: t("snooze.placeholder"), value: this.customText }), {
      initialFocused: true,
    });
    onInputChange(this.input, (_e, c2) => {
      this.customText = this.input.value();
      this.invalid = false;
      this.at = -1;
      c2.notify();
    });
    this.input.on("submit", (_e, c2) => this.pressEnter(c2));
    this.handle = cx.focus_handle();
    this.input.focus();
    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    const p = this.liveProps();
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.input?.release();
    this.handle?.release();
  }

  tabId(): string | null {
    return this.liveProps().tabId || focused()?.tab || null;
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
      closePopupAction(this.liveProps());
    } else if (cx) {
      this.invalid = true;
      cx.notify();
    }
  }

  /** Wake now, the presets and the settings link, top to bottom. */
  private rows(): SnoozeRow[] {
    const s = getSettings();
    const id = this.tabId();
    const sess = id ? lookupSessionView(getState().sessions, id) : null;
    const rows: SnoozeRow[] = [];
    if (sess?.shelf === "snoozed") {
      const until = typeof sess.snoozedUntil === "number" ? sess.snoozedUntil : 0;
      rows.push({
        id: "snz-wake-now",
        label: t("common.wakeNow"),
        icon: "bell",
        trailing: t("time.left", { time: formatTimeLeft(until - Date.now()) }),
        run: () => {
          if (id) wakeThread(id);
          closePopupAction(this.liveProps());
        },
      });
    }
    buildSnoozePresetOptions(s.snoozePresets, Date.now(), s.timestampFormat).forEach((opt, idx) => {
      rows.push({
        id: `snz-opt-${idx}`,
        label: opt.label,
        icon: "clock",
        trailing: opt.sub,
        run: () => {
          if (id) snoozeThread(id, opt.until);
          closePopupAction(this.liveProps());
        },
      });
    });
    rows.push({
      id: "snz-edit-options",
      label: t("snooze.editOptions"),
      icon: "sliders",
      run: () => {
        closePopupAction(this.liveProps());
        openSettingsDialog({ tab: "threads" });
      },
    });
    return rows;
  }

  private pressEnter(cx: KeepCx | Context): void {
    if (this.enterTaken) return;
    const row = this.at >= 0 ? this.rows()[this.at] : null;
    if (row) {
      this.enterTaken = true;
      row.run();
    } else this.applyCustom(cx as KeepCx);
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      this.liveProps();
      this.enterTaken = false;
      const c = C();
      const rows = this.rows();
      const until = this.parseCustomMs(this.customText);
      const renderRow = (row: SnoozeRow, idx: number): Element =>
        zedMenuRow(c, {
          id: row.id,
          label: row.label,
          icon: row.icon,
          trailing: row.trailing,
          cursor: idx === this.at,
          onClick: row.run,
        });

      return zedPopupFrame(c, {
        id: "keep-snooze-popup",
        width: UI.popupSnoozeW,
        focusHandle: this.handle,
        onEscape: () => closePopupAction(this.liveProps(), "escape"),
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (!nk.unmodified) return;
          if (nk.key === "escape") return closePopupAction(this.liveProps(), "escape");
          if (nk.key === "enter") {
            if (this.at >= 0) this.pressEnter(c2);
            return;
          }
          // Home and End move the caret while the field has the keyboard.
          if ((nk.key === "home" || nk.key === "end") && anyInputFocused([this.input], c2)) return;
          // The time field is the stop above the first row.
          const next = listCursorIndex(nk.key, this.at + 1, rows.length + 1);
          if (next === null) return;
          this.at = next - 1;
          if (this.at < 0) this.input.focus();
          c2.notify();
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .child(
            h_flex()
              .w_full()
              .h(UI.dlgHeadH)
              .flex_none()
              .items_stretch()
              .child(
                zedInputBar(c, {
                  id: "snz-custom-bar",
                  input: this.input,
                  cx,
                  flex: true,
                  h: UI.dlgHeadH,
                  flush: true,
                  invalid: this.invalid,
                  label: t("common.snooze"),
                  placeholderIcon: ACTION_ICON.snooze,
                  inputPadX: UI.inset,
                  trailing:
                    until != null
                      ? div()
                          .flex_none()
                          .pr(UI.inset)
                          .text_size(UI.fsMeta)
                          .text_color(c.dim)
                          .child(formatSnoozeEnd(until, Date.now(), getSettings().timestampFormat))
                      : null,
                })
              )
              .child(
                zedBtn(c, {
                  id: "snz-custom-go",
                  label: t("snooze.set"),
                  variant: "primary",
                  flush: true,
                  minW: 46,
                  disabled: until == null,
                  onClick: (_e, c2) => this.applyCustom(c2),
                })
              )
          )
          .when(this.invalid, (el) =>
            el.child(
              div()
                .px(UI.inset)
                .py(6)
                .bg(c.errorSurface)
                .text_size(UI.fsSub)
                .text_color(c.error)
                .child(t("snooze.invalidHint"))
            )
          )
          .child(
            zedMenuList([
              ...rows.slice(0, -1).map(renderRow),
              rows.length > 1 && zedMenuSep(c),
              renderRow(rows[rows.length - 1], rows.length - 1),
            ])
          ),
      });
    }, this._scope);
  }
}
