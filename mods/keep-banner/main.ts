import { View, div, svg, type AsyncContext, type Color, type Context, type Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, spaces, panes, layout } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  t,
  createViewScope,
  flexTruncateText,
  getState,
  getSettings,
  mutateUi,
  findLayoutNode,
  resolveBannerViewModel,
  formatTimeLeft,
  formatTimeClock,
  formatRelativeAge,
  wakeThread,
  unsettleThread,
  dismissWoke,
  resumeThread,
  handoffDismissBanner,
  formatLocalMachineScope,
  reconnectDaemon,
  refreshDaemonPeers,
  openSettingsDialog,
  CLIENT_SCHEMA_VERSION,
  zedBtn,
  zedPill,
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
      const lTree = layout() as Record<string, any> | null;
      const bannerNode = findLayoutNode(lTree?.root || lTree, "banner");
      if (bannerNode?.hidden) {
        setQaScopeMeta(this._scope, { visible: false });
        return div();
      }

      const c = C();
      const s = getSettings();
      const st = getState();
      const allSpaces = spaces();
      const f = focused();
      const model = resolveBannerViewModel(st, f, allSpaces, panes());
      if (!model.visible) {
        setQaScopeMeta(this._scope, { visible: false });
        return div();
      }
      setQaScopeMeta(this._scope, { visible: true });

      const localHost = formatLocalMachineScope();
      const dStatus = model.daemonStatus || {};
      const fmt = s.timestampFormat;
      let bg: Color = c.chrome;
      let iconName = "moon";
      let iconColor: Color = c.muted;
      let textColor: Color = c.fg;
      let msg = "";
      let inlinePill: Element | null = null;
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
          size: "sm",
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
          size: "sm",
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
          size: "sm",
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
          .gap(6)
          .items_center()
          .child(
            zedBtn(c, {
              id: "banner-refresh-peers",
              label: t("common.refresh"),
              variant: "default",
              size: "sm",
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
                size: "sm",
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
          size: "sm",
          minW: 84,
          onClick: () => openSettingsDialog({ tab: "machines" }),
        });
      } else if (model.sessionBanner) {
        const sb = model.sessionBanner;
        const now = Date.now();
        const tabId = sb.tabId;
        const sess = sb.session;
        if (model.kind === "snoozed") {
          bg = c.blockedSurface;
          iconName = "alarm-clock";
          iconColor = c.blocked;
          textColor = c.blocked;
          msg = t("banner.snoozed", {
            left: formatTimeLeft((sb.until || sess.snoozedUntil || 0) - now),
            until: formatTimeClock(sb.until || sess.snoozedUntil || 0, fmt),
          });
          primaryBtn = zedBtn(c, {
            id: "banner-primary-act",
            label: t("common.wakeNow"),
            variant: "warn",
            size: "sm",
            minW: 78,
            onClick: () => wakeThread(tabId),
          });
        } else if (model.kind === "settled") {
          bg = c.workingSurface;
          iconName = "moon";
          iconColor = c.muted;
          const settledAgo = sess.settledAt ? formatRelativeAge(sess.settledAt, fmt, now) : "";
          let suffix = t("banner.settledSuffixIdle");
          if (sess.residency === "unloaded") {
            suffix = t("banner.settledSuffixUnloaded");
          } else {
            const effAct = sess.effectiveActivity;
            if (effAct === "working" || sess.isWorkingEffective) suffix = t("banner.settledSuffixWorking");
            else if (effAct === "pending_approval") suffix = t("banner.settledSuffixApproval");
            else if (effAct === "awaiting_input") suffix = t("banner.settledSuffixInput");
          }
          msg = t("banner.settled", { age: settledAgo, suffix });
          primaryBtn = zedBtn(c, {
            id: "banner-primary-act",
            label: t("common.unsettle"),
            variant: "primary",
            size: "sm",
            minW: 78,
            onClick: () => unsettleThread(tabId),
          });
          if (sess.residency === "unloaded") {
            secondaryBtn = zedBtn(c, {
              id: "banner-resume-keep",
              label: t("common.resume"),
              variant: "default",
              size: "sm",
              minW: 72,
              onClick: () => resumeThread(tabId),
            });
          }
        } else if (model.kind === "woke") {
          bg = c.blockedSurface;
          iconName = "bell";
          iconColor = c.blocked;
          textColor = c.blocked;
          msg = t("banner.woke");
          primaryBtn = zedBtn(c, {
            id: "banner-primary-act",
            label: t("common.dismiss"),
            variant: "default",
            size: "sm",
            minW: 72,
            onClick: () => dismissWoke(tabId),
          });
        } else if (model.kind === "handoff_done" || model.kind === "handoff_info") {
          const hb = sess?.handoffBanner;
          const fromHost = hb?.fromMachine || localHost;
          if (model.kind === "handoff_info") {
            bg = c.accentSurface;
            iconName = "info";
            iconColor = c.accentText;
            textColor = c.accentText;
            msg = t("banner.handoffInfoTitle", { from: fromHost });
            inlinePill = zedPill(c, {
              id: "banner-handoff-pill",
              label: t("banner.handoffInfoPill"),
              tone: "neutral",
              size: "xs",
            });
          } else {
            bg = c.doneSurface;
            iconName = "circle-check";
            iconColor = c.done;
            textColor = c.done;
            msg = t("banner.handoffDoneTitle", { from: fromHost });
          }
          primaryBtn = zedBtn(c, {
            id: "banner-primary-act",
            label: t("common.dismiss"),
            variant: "default",
            size: "sm",
            minW: 72,
            onClick: () => {
              void handoffDismissBanner(tabId);
            },
          });
        }
      }

      return h_flex()
        .id("banner-anim")
        .size_full()
        .px(14)
        .items_center()
        .justify_between()
        .gap(10)
        .bg(bg)
        .transition("opacity", { duration: 150, easing: "ease-out" })
        .child(
          h_flex()
            .flex_1()
            .gap(8)
            .items_center()
            .min_w(0)
            .child(svg(I(iconName)).w(16).h(16).flex_none().text_color(iconColor))
            .child(flexTruncateText(msg, { size: UI.fsControl, weight: "medium", color: textColor, flex: false }))
            .when(Boolean(inlinePill), (el) => el.child(inlinePill!))
        )
        .child(
          h_flex()
            .flex_none()
            .gap(6)
            .items_center()
            .when(Boolean(secondaryBtn), (el) => el.child(secondaryBtn!))
            .when(Boolean(primaryBtn), (el) => el.child(primaryBtn!))
        );
    }, this._scope);
  }
}
