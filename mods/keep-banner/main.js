import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, spaces, layout } from "herdr";
import { C, I, UI, t, bindModTimerContext, getState, getSettings, findLayoutNode, formatTimeLeft, formatTimeClock, formatRelativeAge, wakeThread, unsettleThread, dismissWoke, resumeThread, getDaemonStatus, getDaemonPeers, formatLocalMachineScope, reconnectDaemon, refreshDaemonPeers, openSettingsDialog, CLIENT_SCHEMA_VERSION, zedBtn } from "./keep_core.js";

export default class KeepBanner extends View {
  init(_props, cx) {
    this._unbindTimer = bindModTimerContext(cx);
  }

  close() {
    this._unbindTimer?.();
    this._unbindTimer = null;
  }

  render(_cx) {
    const lTree = layout();
    const bannerNode = findLayoutNode(lTree?.root || lTree, "banner");
    if (bannerNode?.hidden) return div();

    const c = C();
    const s = getSettings();
    const st = getState();
    const dStatus = getDaemonStatus();
    const dPeers = getDaemonPeers();
    const localHost = formatLocalMachineScope();
    const allSpaces = spaces();
    const f = focused();
    const tabId = f?.tab || allSpaces.flatMap((sp) => sp.tabs || []).find((tb) => tb.active)?.id || null;
    const activeSpace = tabId ? allSpaces.find((sp) => sp.tabs?.some((tb) => tb.id === tabId)) : null;
    const activeMeta = tabId ? st.threads[tabId] : null;
    const activeMachine = activeSpace?.machine ?? activeMeta?.snapshot?.machine ?? null;
    const mismatchPeer = dPeers.find((p) => p?.protocol_mismatch);
    const notInstalledPeers = dPeers.filter((p) => p?.state === "not_installed" || p?.error_code === "not_installed");
    const activeDisconnectedPeer = activeMachine
      ? dPeers.find(
          (p) =>
            p?.name === activeMachine &&
            !p?.protocol_mismatch &&
            p?.state !== "not_installed" &&
            p?.error_code !== "not_installed" &&
            (p?.state === "unreachable" || p?.state === "reconnecting" || p?.state === "offline")
        )
      : null;

    let bg = c.chrome;
    let iconName = "moon";
    let iconColor = c.muted;
    let textColor = c.fg;
    let msg = "";
    let primaryBtn = null;
    let secondaryBtn = null;

    if (dStatus.status === "incompatible") {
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
      msg = dStatus.errorCode === "client_too_old" ? t("daemon.clientTooOldOn", vars) : t("daemon.serverTooOldOn", vars);
      primaryBtn = zedBtn(c, { id: "banner-daemon-reconnect", label: t("daemon.reconnect"), variant: "default", size: "sm", minW: 84, onClick: () => reconnectDaemon() });
    } else if (dStatus.status === "disconnected" && (dStatus.errorCode === "daemon_offline" || dStatus.errorCode === "connect_failed")) {
      bg = c.blockedSurface;
      iconName = "plug-zap";
      iconColor = c.blocked;
      textColor = c.blocked;
      msg = t("daemon.offlineOn", { host: localHost });
      primaryBtn = zedBtn(c, { id: "banner-daemon-reconnect", label: t("daemon.reconnect"), variant: "warn", size: "sm", minW: 84, onClick: () => reconnectDaemon() });
    } else if (mismatchPeer) {
      bg = c.blockedSurface;
      iconName = "server";
      iconColor = c.blocked;
      textColor = c.blocked;
      msg = t("daemon.peerIncompatible", {
        name: mismatchPeer.name || mismatchPeer.target || "remote",
        code: mismatchPeer.error_code || "incompatible",
      });
    } else if (notInstalledPeers.length > 0) {
      bg = c.blockedSurface;
      iconName = "server";
      iconColor = c.blocked;
      textColor = c.blocked;
      if (notInstalledPeers.length === 1) {
        const np = notInstalledPeers[0];
        msg = t("daemon.peerNotInstalled", {
          name: np.name || np.target || "remote",
        });
      } else {
        msg = t("daemon.peersNotInstalled", {
          names: notInstalledPeers.map((p) => p.name || p.target || "remote").join(", "),
        });
      }
      secondaryBtn = zedBtn(c, {
        id: "banner-refresh-peers",
        label: t("common.refresh"),
        variant: "default",
        size: "sm",
        minW: 72,
        onClick: (_e, cx) => {
          refreshDaemonPeers().then(() => cx?.notify?.()).catch(() => {});
        },
      });
      primaryBtn = zedBtn(c, {
        id: "banner-open-machines",
        label: t("daemon.openMachines"),
        variant: "warn",
        size: "sm",
        minW: 84,
        onClick: () => openSettingsDialog({ tab: "machines" }),
      });
    } else if (activeDisconnectedPeer) {
      bg = c.blockedSurface;
      iconName = "plug-zap";
      iconColor = c.blocked;
      textColor = c.blocked;
      msg = t("daemon.peerDisconnected", {
        name: activeDisconnectedPeer.name || activeMachine,
        state: activeDisconnectedPeer.error_code || activeDisconnectedPeer.state || "offline",
      });
      secondaryBtn = zedBtn(c, {
        id: "banner-refresh-peers",
        label: t("common.refresh"),
        variant: "default",
        size: "sm",
        minW: 72,
        onClick: (_e, cx) => {
          refreshDaemonPeers().then(() => cx?.notify?.()).catch(() => {});
        },
      });
      primaryBtn = zedBtn(c, {
        id: "banner-open-machines",
        label: t("daemon.openMachines"),
        variant: "warn",
        size: "sm",
        minW: 84,
        onClick: () => openSettingsDialog({ tab: "machines" }),
      });
    } else {
      const meta = activeMeta;
      const now = Date.now();
      if (!meta) return div();

      const isSnoozed = meta.snoozedUntil != null && meta.snoozedUntil > now && !meta.wokeFromSnooze;
      const isSettled = Boolean(meta.settled);
      const isWoke = Boolean(meta.wokeFromSnooze);
      const fmt = s.timestampFormat;

      if (!isSnoozed && !isSettled && !isWoke) return div();

      if (isSnoozed) {
        bg = c.blockedSurface;
        iconName = "alarm-clock";
        iconColor = c.blocked;
        textColor = c.blocked;
        msg = t("banner.snoozed", { left: formatTimeLeft(meta.snoozedUntil - now), until: formatTimeClock(meta.snoozedUntil, fmt) });
        primaryBtn = zedBtn(c, { id: "banner-primary-act", label: t("common.wakeNow"), variant: "warn", size: "sm", minW: 78, onClick: () => wakeThread(tabId) });
      } else if (isSettled) {
        bg = c.workingSurface;
        iconName = "moon";
        iconColor = c.muted;
        const settledAgo = meta.settledAt ? formatRelativeAge(meta.settledAt, fmt, now) : "";
        const suffix = meta.unloaded ? t("banner.settledSuffixUnloaded") : t("banner.settledSuffixIdle");
        msg = t("banner.settled", { age: settledAgo, suffix });
        primaryBtn = zedBtn(c, { id: "banner-primary-act", label: t("common.unsettle"), variant: "primary", size: "sm", minW: 78, onClick: () => unsettleThread(tabId) });
        if (meta.unloaded) {
          secondaryBtn = zedBtn(c, { id: "banner-resume-keep", label: t("common.resume"), variant: "default", size: "sm", minW: 72, onClick: () => resumeThread(tabId) });
        }
      } else if (isWoke) {
        bg = c.blockedSurface;
        iconName = "bell";
        iconColor = c.blocked;
        textColor = c.blocked;
        msg = t("banner.woke");
        primaryBtn = zedBtn(c, { id: "banner-primary-act", label: t("common.dismiss"), variant: "default", size: "sm", minW: 72, onClick: () => dismissWoke(tabId) });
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
          .gap(8)
          .items_center()
          .min_w(0)
          .child(svg(I(iconName)).w(16).h(16).text_color(iconColor))
          .child(div().text_size(UI.fsControl).font_medium().text_color(textColor).truncate().child(msg))
      )
      .child(
        h_flex()
          .flex_none()
          .gap(6)
          .items_center()
          .when(Boolean(secondaryBtn), (el) => el.child(secondaryBtn))
          .when(Boolean(primaryBtn), (el) => el.child(primaryBtn))
      );
  }
}
