import { View, div, svg, type AsyncContext, type Color, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, spaces, panes } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  t,
  createViewScope,
  flexTruncateText,
  getState,
  mutateUi,
  resolveBannerViewModel,
  isBlockingBannerKind,
  formatLocalMachineScope,
  reconnectDaemon,
  refreshDaemonPeers,
  openSettingsDialog,
  CLIENT_SCHEMA_VERSION,
  zedBtn,
  setQaScopeMeta,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepBanner extends View {
  _scope!: ViewScope | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-banner" });
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const st = getState();
      const allSpaces = spaces();
      const f = focused();
      const model = resolveBannerViewModel(st, f, allSpaces, panes());
      if (!model.visible || !isBlockingBannerKind(model.kind)) {
        setQaScopeMeta(this._scope, { visible: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });

      const localHost = formatLocalMachineScope();
      const dStatus = model.daemonStatus || {};
      let bg: Color = c.chrome;
      let iconName = "info";
      let iconColor: Color = c.muted;
      let textColor: Color = c.fg;
      let msg = "";
      let primaryBtn: Element | null = null;
      let secondaryBtn: Element | null = null;

      if (model.kind === "unauthorized") {
        bg = c.errorSurface || c.blockedSurface;
        iconName = "alert-triangle";
        iconColor = c.error || c.blocked;
        textColor = c.error || c.blocked;
        msg = t("daemon.unauthorizedOn", { host: localHost });
        primaryBtn = zedBtn(c, {
          id: "banner-daemon-reconnect",
          label: t("daemon.reconnect"),
          variant: "warn",
          flush: true,
          minW: 84,
          onClick: () => reconnectDaemon(),
        });
      } else if (model.kind === "incompatible") {
        bg = c.errorSurface || c.blockedSurface;
        iconName = "alert-triangle";
        iconColor = c.error || c.blocked;
        textColor = c.error || c.blocked;
        const rng = dStatus.serverSchemaRange || { min: "?", max: "?" };
        const vars = {
          host: localHost,
          min: rng.min,
          max: rng.max,
          client: dStatus.clientSchema || CLIENT_SCHEMA_VERSION,
        };
        msg =
          dStatus.errorCode === "client_too_old" ? t("daemon.clientTooOldOn", vars) : t("daemon.serverTooOldOn", vars);
        primaryBtn = zedBtn(c, {
          id: "banner-daemon-reconnect",
          label: t("daemon.reconnect"),
          variant: "default",
          flush: true,
          minW: 84,
          onClick: () => reconnectDaemon(),
        });
      } else if (model.kind === "disconnected") {
        bg = c.blockedSurface;
        iconName = "plug-zap";
        iconColor = c.blocked;
        textColor = c.blocked;
        msg = t("daemon.offlineOn", { host: localHost });
        primaryBtn = zedBtn(c, {
          id: "banner-daemon-reconnect",
          label: t("daemon.reconnect"),
          variant: "warn",
          flush: true,
          minW: 84,
          onClick: () => reconnectDaemon(),
        });
      } else if (model.kind === "peer_problem" && model.problemPeer) {
        const peer = model.problemPeer;
        bg = c.blockedSurface;
        iconName =
          peer.protocol_mismatch || peer.state === "not_installed" || peer.error_code === "not_installed"
            ? "server"
            : "plug-zap";
        iconColor = c.blocked;
        textColor = c.blocked;
        if (peer.protocol_mismatch) {
          msg = t("daemon.peerIncompatible", {
            name: peer.name || peer.target || "remote",
            code: peer.error_code || "incompatible",
          });
        } else if (peer.state === "not_installed" || peer.error_code === "not_installed") {
          msg = t("daemon.peerNotInstalled", {
            name: peer.name || peer.target || "remote",
          });
        } else {
          msg = t("daemon.peerDisconnected", {
            name: peer.name || peer.target || "remote",
            state: peer.error_code || peer.state || "offline",
          });
        }
        secondaryBtn = h_flex()
          .flex_none()
          .h_full()
          .child(
            zedBtn(c, {
              id: "banner-refresh-peers",
              label: t("common.refresh"),
              variant: "default",
              flush: true,
              minW: 72,
              onClick: (_e, cx) => {
                refreshDaemonPeers()
                  .then(() => cx?.notify?.())
                  .catch(() => {});
              },
            })
          )
          .when(Boolean(model.problemPeerAlertKey), (el) =>
            el.child(
              zedBtn(c, {
                id: "banner-dismiss-peer",
                label: t("common.dismiss"),
                variant: "default",
                flush: true,
                minW: 68,
                onClick: () => {
                  mutateUi((u) => {
                    const list = u.dismissedPeerAlerts || [];
                    if (!list.includes(model.problemPeerAlertKey)) {
                      u.dismissedPeerAlerts = [...list, model.problemPeerAlertKey];
                    }
                  });
                },
              })
            )
          );
        primaryBtn = zedBtn(c, {
          id: "banner-open-machines",
          label: t("daemon.openMachines"),
          variant: "warn",
          flush: true,
          minW: 84,
          onClick: () => openSettingsDialog({ tab: "machines" }),
        });
      }

      return h_flex()
        .id("banner-anim")
        .w_full()
        .h(UI.dlgFootH)
        .pl(UI.inset)
        .items_center()
        .gap(8)
        .bg(bg)
        .transition("opacity", { duration: 150, easing: "ease-out" })
        .child(
          h_flex()
            .flex_1()
            .gap(8)
            .items_center()
            .min_w(0)
            .child(svg(I(iconName)).size(13).flex_none().text_color(iconColor))
            .child(flexTruncateText(msg, { size: UI.fsSub, weight: "medium", color: textColor, flex: false }))
        )
        .child(
          h_flex()
            .flex_none()
            .h_full()
            .when(Boolean(secondaryBtn), (el) => el.child(secondaryBtn!))
            .when(Boolean(primaryBtn), (el) => el.child(primaryBtn!))
        );
    }, this._scope);
  }
}
