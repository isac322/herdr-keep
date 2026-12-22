import { View, div, type AsyncContext, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  UI,
  t,
  getSettings,
  getState,
  lookupSessionView,
  nextWaitingThread,
  openNextWaitingThread,
  resolveSessionAttentionTone,
  stepThread,
  zedPill,
  toggleLeftSidebar,
  getSideAnim,
  isSidebarHidden,
  titlebarLeftPadding,
  buildShortcutMap,
  zedIconBtn,
  createViewScope,
  estimateTextW,
  frameShared,
  setQaScopeMeta,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepSideHead extends View {
  _scope!: ViewScope | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-side-head" });
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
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
      const { waiting, target } = nextWaitingThread();
      const waitingTone = target
        ? resolveSessionAttentionTone(lookupSessionView(getState().sessions, target), { includeUnread: false })
        : null;
      const shortcut = buildShortcutMap();
      const toggleKey = shortcut("keep-header.toggle_sidebar");
      const prevKey = shortcut("keep-header.prev_thread");
      const nextKey = shortcut("keep-header.next_thread");
      const toggleTip = toggleKey ? `${t("sideHead.toggleSidebar")} (${toggleKey})` : t("sideHead.toggleSidebar");
      const prevTip = prevKey ? `${t("sideHead.prevThread")} (${prevKey})` : t("sideHead.prevThread");
      const nextTip = nextKey ? `${t("sideHead.nextThread")} (${nextKey})` : t("sideHead.nextThread");
      const waitingKey = shortcut("keep-header.next_waiting");
      const waitingLabel = t("sideHead.nextWaiting", { n: waiting });
      const waitingTip = waitingKey ? `${t("sideHead.nextWaitingTip")} (${waitingKey})` : t("sideHead.nextWaitingTip");
      // The three buttons, their gaps and the pill's own icon and padding.
      const waitingRoom =
        (Number(frameShared("keep.sideW")) || 312) - padL - UI.inset - (UI.iconBtn * 3 + 14) - (UI.iconSm + 18);

      return h_flex()
        .size_full()
        .pl(padL)
        .pr(UI.inset)
        .items_center()
        .justify_start()
        .bg(c.chrome)
        .overflow_hidden()
        .gap(4)
        .child(
          zedIconBtn(c, {
            id: "side-toggle-btn",
            icon: "sidebar",
            tip: toggleTip,
            quiet,
            onClick: (_e, cx) => toggleLeftSidebar(cx),
          })
        )
        .child(
          h_flex()
            .id("side-head-anim")
            .relative()
            .left(sideOut ? -14 : 0)
            .opacity(sideOut ? 0 : 1)
            .spring("left", { response: 200, damping: 0.92 })
            .transition("opacity", { duration: 140, easing: "ease-out" })
            .gap(2)
            .items_center()
            .child(
              zedIconBtn(c, {
                id: "side-nav-back",
                icon: "chevron-left",
                tip: prevTip,
                quiet,
                onClick: () => stepThread(-1),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "side-nav-fwd",
                icon: "chevron-right",
                tip: nextTip,
                quiet,
                onClick: () => stepThread(1),
              })
            )
        )
        .when(Boolean(target) && !sideOut, (el) =>
          el.child(div().flex_1()).child(
            zedPill(c, {
              id: "side-next-waiting",
              icon: "arrow-down",
              label: estimateTextW(waitingLabel, UI.fsSub) * 1.03 <= waitingRoom ? waitingLabel : `${waiting}`,
              tone: waitingTone ?? "blocked",
              fontWeight: "semibold",
              tooltip: waitingTip,
              onClick: () => openNextWaitingThread(),
            })
          )
        );
    }, this._scope);
  }
}
