import { View, div, type AsyncContext, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  t,
  getSettings,
  getState,
  frameSpaces,
  frameFocused,
  lookupSessionView,
  selectThread,
  zedBtn,
  toggleLeftSidebar,
  closeProjectHome,
  getSideAnim,
  isSidebarHidden,
  titlebarLeftPadding,
  buildShortcutMap,
  zedIconBtn,
  createViewScope,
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
      const state = getState();
      const current = frameFocused()?.tab;
      let waiting = 0;
      let next: string | null = null;
      let first: string | null = null;
      let pastCurrent = !current;
      // Only tasks requiring attention belong in this shortcut. Unread completions
      // remain in the inbox and must not interrupt the next action.
      if (!state.ui.projectFilter && !state.ui.searchQuery) {
        for (const space of frameSpaces()) {
          for (const tab of space.tabs || []) {
            const session = lookupSessionView(state.sessions, tab.id);
            if (session?.shelf !== "archived" && session?.primaryAttention?.elevatesInActive) {
              waiting++;
              if (tab.id !== current) {
                first ??= tab.id;
                if (pastCurrent) next ??= tab.id;
              }
            }
            if (tab.id === current) pastCurrent = true;
          }
        }
      }
      const target = next ?? first;
      const shortcut = buildShortcutMap();
      const toggleKey = shortcut("keep-header.toggle_sidebar");
      const prevKey = shortcut("tab.prev");
      const nextKey = shortcut("tab.next");
      const toggleTip = toggleKey ? `${t("sideHead.toggleSidebar")} (${toggleKey})` : t("sideHead.toggleSidebar");
      const prevTip = prevKey ? `${t("sideHead.prevThread")} (${prevKey})` : t("sideHead.prevThread");
      const nextTip = nextKey ? `${t("sideHead.nextThread")} (${nextKey})` : t("sideHead.nextThread");

      return h_flex()
        .size_full()
        .pl(padL)
        .pr(8)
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
                onClick: () => {
                  closeProjectHome({ restorePrev: false });
                  run("tab.prev");
                },
              })
            )
            .child(
              zedIconBtn(c, {
                id: "side-nav-fwd",
                icon: "chevron-right",
                tip: nextTip,
                quiet,
                onClick: () => {
                  closeProjectHome({ restorePrev: false });
                  run("tab.next");
                },
              })
            )
        )
        .when(Boolean(target) && !sideOut, (el) =>
          el.child(div().flex_1()).child(
            zedBtn(c, {
              id: "side-next-waiting",
              icon: "arrow-down",
              label: t("sideHead.nextWaiting", { n: waiting }),
              tooltip: t("sideHead.nextWaitingTip"),
              size: "xs",
              variant: "ghost",
              onClick: () => selectThread(target!),
            })
          )
        );
    }, this._scope);
  }
}
