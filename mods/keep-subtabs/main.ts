import { View, div } from "gpui-kit";
import type { AsyncContext, Color, Context, Element } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, focused } from "herdr";
import {
  C,
  UI,
  t,
  createViewScope,
  zedIconBtn,
  flexTruncateText,
  getState,
  getEffectiveThreadView,
  resolveSubtabChildren,
  showSubAgent,
  detachChild,
  killChild,
} from "../../src/keep_core.ts";
import type { ThemePalette, ViewScope } from "../../src/keep_types.ts";

type SubtabChild = {
  address: string;
  agent?: string;
  branch?: string;
  isCrossProject?: boolean;
  isCrossWorktree?: boolean;
  name?: string;
  projectName?: string;
  status?: string;
  termState?: string;
};

function childStatusColor(c: ThemePalette, child: { status?: string } | null | undefined): Color {
  const st = child?.status || "idle";
  if (st === "pending_approval") return c.blocked;
  if (st === "awaiting_input") return c.indigo;
  if (st === "working") return c.working;
  if (st === "failed") return c.error;
  if (st === "completed") return c.done;
  return c.dim;
}

export default class KeepSubtabs extends View {
  _scope!: ViewScope | null;
  scroll!: ScrollHandle | null;
  _lastActiveKey!: string;
  _wheelIdx!: number;
  _lastWheelOffsetX!: number;
  _lastWheelDir!: number;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx);
    this.scroll = ScrollHandle.new();
    this._lastActiveKey = "";
    this._wheelIdx = 0;
    this._lastWheelOffsetX = -1;
    this._lastWheelDir = 0;
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    this.scroll?.release();
  }

  render(_cx: Context): Element {
    const c = C();
    const st = getState();
    const f = focused();
    const allSpaces = spaces();
    const sp =
      allSpaces.find((x) => x.id === f?.space) ||
      allSpaces.find((x) => x.tabs?.some((tb) => tb.id === f?.tab)) ||
      allSpaces.find((x) => x.active);
    const tab = sp?.tabs?.find((x) => x.id === f?.tab) || sp?.tabs?.find((x) => x.active);
    if (!tab) {
      return div().id("keep-subtabs-empty").w_full().h(0);
    }

    const view = getEffectiveThreadView(tab.id, st);
    const children: SubtabChild[] = resolveSubtabChildren(tab.id, st);
    const shownAddr = typeof f?.shown === "string" && f.shown ? f.shown : null;
    if (children.length === 0 && !shownAddr) {
      return div().id("keep-subtabs-empty").w_full().h(0);
    }

    const activeChildIdx = shownAddr ? children.findIndex((child) => child.address === shownAddr) : -1;
    const activeItemIdx = activeChildIdx >= 0 ? activeChildIdx + 1 : 0;
    const activeKey = `${tab.id}::${shownAddr || ""}:${activeItemIdx}`;
    if (activeKey !== this._lastActiveKey) {
      this._lastActiveKey = activeKey;
      this._wheelIdx = activeItemIdx;
      this._lastWheelOffsetX = -1;
      this._lastWheelDir = 0;
      this.scroll?.scroll_to_item(activeItemIdx);
    }
    const totalItems = 1 + children.length;

    const mainActive = !shownAddr;
    const ownStatus = view?.ownStatus || "idle";
    const mainDotColor = childStatusColor(c, { status: ownStatus });

    const tabItem = (
      id: string,
      {
        active,
        dotColor,
        label,
        contextChip,
        onSelect,
        onDetach,
        onKill,
        idx,
      }: {
        active: boolean;
        dotColor: Color;
        label: string;
        contextChip: string | null;
        onSelect: () => void;
        onDetach: (() => void) | null;
        onKill: (() => void) | null;
        idx: string | number;
      }
    ): Element =>
      h_flex()
        .id(id)
        .h(26)
        .px(8)
        .gap(5)
        .flex_none()
        .items_center()
        .rounded(5)
        .bg(active ? c.selected : c.raised)
        .border_1()
        .border_color(active ? c.focusBorder : c.border)
        .cursor_pointer()
        .hover((sh) => sh.bg(active ? c.selected : c.hover))
        .on_click(() => onSelect?.())
        .child(div().w(6).h(6).rounded_full().flex_none().bg(dotColor))
        .child(
          flexTruncateText(label, {
            size: UI.fsMeta,
            weight: active ? "semibold" : "medium",
            color: active ? c.fg : c.muted,
            flex: false,
            maxW: 160,
          })
        )
        .when(Boolean(contextChip), (el) =>
          el.child(
            div()
              .px(4)
              .h(16)
              .flex()
              .items_center()
              .bg(c.surface)
              .border_1()
              .border_color(c.border)
              .rounded(3)
              .text_size(10)
              .text_color(c.dim)
              .child(contextChip!)
          )
        )
        .when(Boolean(onDetach), (el) =>
          el.child(
            zedIconBtn(c, {
              id: `subtab-detach-${idx}`,
              icon: "arrow-up-right",
              tip: t("subtabs.detachTip"),
              size: 18,
              iconSize: 11,
              onClick: () => onDetach?.(),
            })
          )
        )
        .when(Boolean(onKill), (el) =>
          el.child(
            zedIconBtn(c, {
              id: `subtab-kill-${idx}`,
              icon: "x",
              tip: t("subtabs.killTip"),
              size: 18,
              iconSize: 11,
              onClick: () => onKill?.(),
            })
          )
        );

    return h_flex()
      .id("keep-subtabs-bar")
      .size_full()
      .px(12)
      .items_center()
      .bg(c.chrome)
      .border_b(1)
      .border_color(c.border)
      .child(
        h_flex()
          .id("keep-subtabs-strip")
          .flex_1()
          .min_w(0)
          .h_full()
          .gap(6)
          .items_center()
          .overflow_x_scrollbar()
          .track_scroll(this.scroll!)
          .on_scroll_wheel((ev, c2) => {
            if (!this.scroll || totalItems <= 1) return;
            const dx = Number(ev?.delta?.x) || 0;
            const dy = Number(ev?.delta?.y) || 0;
            const ldx = Number(ev?.delta_lines?.x) || 0;
            const ldy = Number(ev?.delta_lines?.y) || 0;
            const primary = Math.abs(dy) >= Math.abs(dx) ? (dy !== 0 ? dy : ldy) : dx !== 0 ? dx : ldx;
            if (!primary) return;
            const contW = Number(this.scroll.content_size().width) || 0;
            const viewW = Number(this.scroll.viewport_size().width) || 0;
            if (Math.abs(dx) > Math.abs(dy) && contW > 0) return;
            if (contW > 0 && contW <= viewW + 1) return;
            const offX = Number(this.scroll.offset().x) || 0;
            const dir = primary < 0 ? 1 : -1;
            let nextIdx: number;
            if (contW > viewW + 1 && viewW > 0) {
              if (dir > 0) {
                const estRight = Math.min(totalItems - 1, Math.max(1, Math.ceil(((offX + viewW) / contW) * totalItems)));
                nextIdx =
                  this._lastWheelDir === 1 && offX === this._lastWheelOffsetX
                    ? Math.min(totalItems - 1, this._wheelIdx + 1)
                    : Math.max(estRight, Math.min(totalItems - 1, (this._wheelIdx || 0) + 1));
              } else {
                const estLeft = Math.max(0, Math.floor((offX / contW) * totalItems) - 1);
                nextIdx =
                  this._lastWheelDir === -1 && offX === this._lastWheelOffsetX
                    ? Math.max(0, this._wheelIdx - 1)
                    : Math.min(estLeft, Math.max(0, (this._wheelIdx || 0) - 1));
              }
            } else {
              nextIdx = Math.max(0, Math.min(totalItems - 1, (this._wheelIdx ?? activeItemIdx) + dir));
            }
            this._lastWheelOffsetX = offX;
            this._lastWheelDir = dir;
            this._wheelIdx = nextIdx;
            this.scroll.scroll_to_item(nextIdx);
            c2?.notify?.();
          })
          .child(
            tabItem("subtab-main", {
              active: mainActive,
              dotColor: mainDotColor,
              label: t("subtabs.parentTab"),
              contextChip: null,
              onSelect: () => showSubAgent(tab.id, null),
              onDetach: null,
              onKill: null,
              idx: "main",
            })
          )
          .children(
            children.map((child, idx) => {
              const isCrossProj = Boolean(child.isCrossProject);
              const isCrossWt = Boolean(child.isCrossWorktree);
              const chip = isCrossProj
                ? child.projectName || t("subtabs.crossProjectTag")
                : isCrossWt
                  ? child.branch || t("subtabs.crossWorktreeTag")
                  : null;
              const label = child.name || child.agent || child.address;
              return tabItem(`subtab-child-${idx}`, {
                active: shownAddr === child.address,
                dotColor: childStatusColor(c, child),
                label,
                contextChip: chip,
                onSelect: () => showSubAgent(tab.id, child.address),
                onDetach: () => detachChild(tab.id, child.address),
                onKill: () => killChild(tab.id, child.address),
                idx,
              });
            })
          )
      );
  }
}
