import { View, div, type AsyncContext, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  UI,
  t,
  getSettings,
  stepThread,
  toggleLeftSidebar,
  getSideAnim,
  isSidebarHidden,
  titlebarLeftPadding,
  buildShortcutMap,
  zedIconBtn,
  createViewScope,
  frameShared,
  renderNextWaitingPill,
  setQaScopeMeta,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepSideHead extends View {
  _scope!: ViewScope | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-side-head" });
  }

  close(): void | Promise<void> {
    const closing = this._scope?.close();
    this._scope = null;
    return closing;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      if (isSidebarHidden()) {
        setQaScopeMeta(this._scope, { visible: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });

      const c = C();
      const quiet = Boolean(getSettings().uxQuietChrome);
      const sideOut = getSideAnim() !== "open";
      const padL = titlebarLeftPadding();
      const shortcut = buildShortcutMap();
      const toggleKey = shortcut("keep-header.toggle_sidebar");
      const prevKey = shortcut("keep-header.prev_thread");
      const nextKey = shortcut("keep-header.next_thread");
      const toggleTip = toggleKey ? `${t("sideHead.toggleSidebar")} (${toggleKey})` : t("sideHead.toggleSidebar");
      const prevTip = prevKey ? `${t("sideHead.prevThread")} (${prevKey})` : t("sideHead.prevThread");
      const nextTip = nextKey ? `${t("sideHead.nextThread")} (${nextKey})` : t("sideHead.nextThread");
      // The three buttons, the least space after them and the pill's own icon and padding.
      const waitingRoom =
        (Number(frameShared("keep.sideW")) || 312) -
        padL -
        UI.inset -
        ((UI.icon + UI.inset * 2) * 3 + 4) -
        (UI.iconSm + 18);
      const waitingPill = sideOut ? null : renderNextWaitingPill(c, { id: "side-next-waiting", room: waitingRoom });

      return h_flex()
        .size_full()
        .pl(padL)
        .pr(UI.inset)
        .items_center()
        .justify_start()
        .bg(c.chrome)
        .overflow_hidden()
        .child(
          zedIconBtn(c, {
            id: "side-toggle-btn",
            icon: "sidebar",
            tip: toggleTip,
            flush: true,
            quiet,
            onClick: (_e, cx) => toggleLeftSidebar(cx),
          })
        )
        .child(
          h_flex()
            .id("side-head-anim")
            .relative()
            .h_full()
            .left(sideOut ? -14 : 0)
            .opacity(sideOut ? 0 : 1)
            .spring("left", { response: 200, damping: 0.92 })
            .transition("opacity", { duration: 140, easing: "ease-out" })
            .child(
              zedIconBtn(c, {
                id: "side-nav-back",
                icon: "chevron-left",
                tip: prevTip,
                flush: true,
                quiet,
                onClick: () => stepThread(-1),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "side-nav-fwd",
                icon: "chevron-right",
                tip: nextTip,
                flush: true,
                quiet,
                onClick: () => stepThread(1),
              })
            )
        )
        .when(waitingPill !== null, (el) => el.child(div().flex_1().min_w(4)).child(waitingPill!));
    }, this._scope);
  }
}
