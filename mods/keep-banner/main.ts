import { View, div, type AsyncContext, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, spaces, panes } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  t,
  createViewScope,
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
  zedNotice,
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

      const peer = model.kind === "peer_problem" ? model.problemPeer : null;
      if (peer) {
        const name = peer.name || peer.target || "remote";
        const text = peer.protocol_mismatch
          ? t("daemon.peerIncompatible", { name, code: peer.error_code || "incompatible" })
          : peer.state === "not_installed" || peer.error_code === "not_installed"
            ? t("daemon.peerNotInstalled", { name })
            : t("daemon.peerDisconnected", { name, state: peer.error_code || peer.state || "offline" });
        return zedNotice(c, {
          id: "banner-anim",
          text,
          action: h_flex()
            .flex_none()
            .gap(8)
            .items_center()
            .child(
              zedBtn(c, {
                id: "banner-refresh-peers",
                label: t("common.refresh"),
                variant: "ghost",
                size: "xs",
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
                  variant: "ghost",
                  size: "xs",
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
            )
            .child(
              zedBtn(c, {
                id: "banner-open-machines",
                label: t("daemon.openMachines"),
                size: "xs",
                onClick: () => openSettingsDialog({ tab: "machines" }),
              })
            ),
        });
      }

      const host = formatLocalMachineScope();
      const dStatus = model.daemonStatus || {};
      let text = t("daemon.offlineOn", { host });
      if (model.kind === "unauthorized") {
        text = t("daemon.unauthorizedOn", { host });
      } else if (model.kind === "incompatible") {
        const rng = dStatus.serverSchemaRange || { min: "?", max: "?" };
        text = t(dStatus.errorCode === "client_too_old" ? "daemon.clientTooOldOn" : "daemon.serverTooOldOn", {
          host,
          min: rng.min,
          max: rng.max,
          client: dStatus.clientSchema || CLIENT_SCHEMA_VERSION,
        });
      }
      return zedNotice(c, {
        id: "banner-anim",
        tone: model.kind === "disconnected" ? "blocked" : "error",
        text,
        action: zedBtn(c, {
          id: "banner-daemon-reconnect",
          label: t("daemon.reconnect"),
          size: "xs",
          onClick: () => reconnectDaemon(),
        }),
      });
    }, this._scope);
  }
}
