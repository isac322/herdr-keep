import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, type InputState } from "gpui-base";
import { checking, panes, terminals, spaces } from "herdr";
import {
  ACTION_ICON,
  C,
  I,
  UI,
  DEFAULT_WORKTREE_CLEANUP,
  getState,
  getSettings,
  getMachineSettings,
  lookupSessionView,
  canSessionAwaitChildren,
  isSessionAwaitingChildren,
  changeScopeSettings,
  LOCAL_SCOPE_ID,
  projectOverrideKeyForProject,
  pinThread,
  unpinThread,
  requestSettleThread,
  wakeThread,
  dismissWoke,
  awaitChildrenThread,
  markUnread,
  archiveThread,
  unarchiveThread,
  deleteThread,
  unloadThread,
  resumeThread,
  renameThread,
  resetAutoTitle,
  openNewThreadDialog,
  openLocalFolder,
  renameProject,
  renameUnifiedProject,
  setProjectColor,
  setUnifiedProjectColor,
  setProjectIcon,
  setUnifiedProjectIcon,
  refreshProjectIcons,
  projectIconRefreshText,
  type ProjectIconRefresh,
  removeProject,
  removeUnifiedProject,
  findUnifiedProjectByKey,
  openProjectHome,
  formatBindingLabel,
  formatHostLabel,
  listCursorIndex,
  machineTone,
  zedPill,
  renderProjectIcon,
  PROJECT_QUICK_SWATCHES,
  PROJECT_CUSTOM_ICONS,
  openRightPanel,
  openSettingsDialog,
  showToast,
  buildShortcutMap,
  copyToClipboard,
  markPopupOpened,
  markPopupClosed,
  closePopupAction,
  safeCloseOverlay,
  toggleAnchoredPopup,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedKbd,
  zedMenuList,
  zedMenuRow,
  zedMenuSep,
  zedPopupFrame,
  zedSeg,
  bindPopupEscapeKey,
  t,
  zedInteractive,
  withFrameSnapshot,
  createViewScope,
  normalizeKey,
  newTextInput,
  setInputFocusTracked,
  anyInputFocused,
  flexTruncateText,
  overlayProps,
} from "../../src/keep_core.ts";
import type { KeepCx, ThemePalette, ViewScope } from "../../src/keep_types.ts";

type MenuActionItem = {
  sep?: false;
  id: string;
  label: string;
  /** Accessible name when `label` leaves out what the menu is about. */
  fullLabel?: string;
  icon: string;
  shortcut?: string;
  danger?: boolean;
  keepOpen?: boolean;
  opensPopup?: boolean;
  disabled?: boolean;
  run: (cx?: KeepCx | null) => unknown;
};

type MenuItem = { sep: true } | MenuActionItem;

/** The caption of a group of controls inside the project menu. */
function groupLabel(c: ThemePalette, text: string): Element {
  return div().text_size(UI.fsSub).font_semibold().text_color(c.muted).child(text);
}

export default class KeepContextMenu extends View {
  _scope!: ViewScope | null;
  _closed!: boolean;
  at!: number;
  /** An item was picked: the menu is closing and takes no second one. */
  _done!: boolean;
  _settingRename!: boolean;
  _renameCancelled!: boolean;
  _threadRenameActive!: boolean;
  _iconRefreshing!: boolean;
  /** What the last look for the repository icon came to. */
  _iconResult!: ProjectIconRefresh | null;
  private opening = false;
  selectedBindingKey!: string | null;
  _props!: Record<string, any>;
  handle!: FocusHandle | null;
  renameInput!: InputState | null;

  private liveProps(initial?: Record<string, any> | null): Record<string, any> {
    return overlayProps(this, initial);
  }

  init(_props: Record<string, any> | undefined, cx: AsyncContext) {
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-context-menu",
      overlay: p.overlay as string | undefined,
      autoReconnect: false,
    });
    bindPopupEscapeKey(cx);
    this._closed = false;
    this.opening = !checking();
    if (this.opening) {
      this._scope.after(16, () => {
        this.opening = false;
        this._scope?.notify();
      });
    }
    this.at = 0;
    this._done = false;
    this._settingRename = false;
    this._renameCancelled = false;
    this._threadRenameActive = false;
    this._iconRefreshing = false;
    this._iconResult = null;
    this.handle = cx.focus_handle();
    this.selectedBindingKey = p.bindingKey || null;
    if (p?.mode === "project") {
      this.renameInput = newTextInput({ placeholder: t("ctx.renameProjectPlaceholder") });
      this._settingRename = true;
      this.renameInput.set_value(p.projectName || "");
      this._settingRename = false;
      this.renameInput.on("submit", (_e, c2) => this.commitProjectRename(c2, true));
    } else {
      this.renameInput = null;
    }
    this.handle.focus();
    if (p?.triggerId) markPopupOpened(p.triggerId, p.overlay);
  }

  /** Looks for the repository icon again. The menu stays, and its head shows the icon found. */
  refreshIcon(key: string, cx: KeepCx | null): void {
    if (this._iconRefreshing) return;
    this._iconRefreshing = true;
    this._scope?.spawn(async (c2, isClosed) => {
      const result = await refreshProjectIcons(key);
      if (isClosed()) return;
      this._iconRefreshing = false;
      this._iconResult = result;
      c2.notify();
    });
    cx?.notify?.();
  }

  commitProjectRename(cx: KeepCx | null = null, closeAfter = false): boolean {
    const p = this.liveProps();
    if (p?.mode !== "project" || !this.renameInput || this._renameCancelled) return false;
    const nextVal = String(this.renameInput.value() || "").trim();
    const curVal = String(p.projectName || "").trim();
    if (nextVal && nextVal !== curVal && (p.projectId || p.projectKey)) {
      if (p.projectId) renameUnifiedProject(p.projectId, nextVal);
      else renameProject(p.projectKey, nextVal);
    }
    if (closeAfter) {
      closePopupAction(p);
    } else {
      cx?.notify?.();
    }
    return true;
  }

  startThreadRename(cx: KeepCx | null = null) {
    const p = this.liveProps();
    const tabId = p.tabId;
    if (!tabId) return;
    const sess = lookupSessionView(getState().sessions, tabId);
    const sp = spaces().find((x) => x.tabs?.some((tb) => tb.id === tabId));
    const tb = sp?.tabs?.find((x) => x.id === tabId);
    const curTitle = sess?.title || (tb?.name && tb.name !== String(tb?.index) ? tb.name : "") || "";
    if (!this.renameInput) {
      this.renameInput = newTextInput({ placeholder: t("header.renamePlaceholder") });
      this.renameInput.on("submit", (_e, c2) => this.commitThreadRename(c2));
    }
    this._threadRenameActive = true;
    this._renameCancelled = false;
    this._settingRename = true;
    this.renameInput.set_value(curTitle);
    this._settingRename = false;
    setInputFocusTracked(this.renameInput, true);
    this.renameInput.focus();
    cx?.notify?.();
  }

  cancelThreadRename(cx: KeepCx | null = null) {
    this._threadRenameActive = false;
    this.renameInput?.release?.();
    this.renameInput = null;
    this.handle?.focus?.();
    cx?.notify?.();
  }

  commitThreadRename(cx: KeepCx | null = null): boolean {
    const p = this.liveProps();
    const tabId = p.tabId;
    if (!this._threadRenameActive || !this.renameInput || !tabId) return false;
    const nextVal = String(this.renameInput.value() || "").trim();
    this._threadRenameActive = false;
    this.renameInput?.release?.();
    this.renameInput = null;
    renameThread(tabId, nextVal);
    closePopupAction(p);
    cx?.notify?.();
    return true;
  }

  /** Moves the cursor for an arrow, Home or End over the rows that can be used. False for other keys. */
  private moveCursor(key: string, items: MenuActionItem[], cx: Context): boolean {
    const usable = items.flatMap((item, idx) => (item.disabled ? [] : [idx]));
    const next = listCursorIndex(key, usable.indexOf(this.at), usable.length);
    if (next === null) return false;
    this.at = usable[next];
    cx.notify();
    return true;
  }

  invokeItem(item: MenuActionItem | undefined, cx: KeepCx | null | undefined) {
    if (!item || this._done || item.disabled) return;
    const popupProps = this.liveProps();
    if (item.keepOpen) {
      item.run(cx);
      return;
    }
    if (item.opensPopup) {
      const prevOverlay = popupProps?.overlay;
      item.run(cx);
      safeCloseOverlay(prevOverlay);
      return;
    }
    // First, and whatever the action does: its result must not decide whether the menu closes.
    this._done = true;
    closePopupAction(popupProps);
    item.run(cx);
  }

  close(): void | Promise<void> {
    this._closed = true;
    const closing = this._scope?.close();
    this._scope = null;
    const p = this.liveProps();
    if (p?.mode === "project" && !this._renameCancelled) {
      this.commitProjectRename(null, false);
    }
    this.renameInput?.release?.();
    this.renameInput = null;
    this._threadRenameActive = false;
    markPopupClosed(p?.triggerId, p?.overlay, "dismiss");
    this.handle?.release();
    return closing;
  }

  buildItems(shortcut: (action: string, fallback?: string) => string): MenuItem[] {
    const p = this.liveProps();
    const tabId = p.tabId;
    const st = getState();
    const sess = tabId ? lookupSessionView(st.sessions, tabId) : null;
    const isPinned = sess?.shelf === "pinned" || sess?.pinnedAt != null;
    const isSnoozed = sess?.shelf === "snoozed";
    const isSettled = sess?.shelf === "settled";
    const isArchived = sess?.shelf === "archived" || sess?.archivedAt != null;
    const isWoke = sess?.wake?.origin?.kind === "timer_expired";
    const isAwaitingChildren = isSessionAwaitingChildren(sess);
    const canAwaitChildren = canSessionAwaitChildren(sess);
    const tabPanes = panes().filter((x) => x.tab === tabId);
    const termMap = new Map(terminals().map((t) => [t.address, t]));
    const hasLiveTerm = tabPanes.some((x) => x.terminal && termMap.get(x.terminal)?.state !== "finished");
    const isUnloaded =
      !hasLiveTerm &&
      (sess?.residency === "unloaded" || tabPanes.some((x) => x.mod === "keep-dormant" || x.mod === "t3-dormant"));
    const isUnread = Boolean(sess?.unread);
    const memBusyLabel = sess?.checkingResult
      ? t("toast.checkingResult")
      : sess?.resuming
        ? t("ctx.memResuming")
        : sess?.unloading
          ? t("ctx.memUnloading")
          : null;

    return [
      {
        id: "pin",
        label: isPinned ? t("common.unpin") : t("common.pin"),
        fullLabel: isPinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"),
        icon: isPinned ? ACTION_ICON.unpin : ACTION_ICON.pin,
        shortcut: shortcut("keep-header.toggle_pin"),
        run: () => (isPinned ? unpinThread(tabId) : pinThread(tabId)),
      },
      {
        id: "snooze",
        label: isSnoozed ? t("common.wakeNow") : `${t("common.snooze")}…`,
        icon: isSnoozed ? "bell" : ACTION_ICON.snooze,
        shortcut: shortcut("keep-header.open_snooze"),
        opensPopup: !isSnoozed,
        run: () => {
          if (isSnoozed) return wakeThread(tabId);
          toggleAnchoredPopup({
            triggerId: "cm-snooze",
            mod: "keep-snooze",
            width: UI.popupSnoozeW,
            props: { tabId, title: sess?.title || "" },
          });
        },
      },
      {
        id: "settle",
        label: isSettled ? t("common.unsettle") : t("common.settle"),
        fullLabel: isSettled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"),
        icon: isSettled ? ACTION_ICON.unsettle : ACTION_ICON.settle,
        shortcut: shortcut("keep-header.toggle_settle"),
        run: () => requestSettleThread(tabId, !isSettled, "manual"),
      },
      {
        id: "mem",
        label: memBusyLabel ?? (isUnloaded ? t("common.resume") : t("common.unload")),
        icon: isUnloaded ? ACTION_ICON.resume : ACTION_ICON.sleep,
        disabled: memBusyLabel != null,
        run: () => (isUnloaded ? resumeThread(tabId) : unloadThread(tabId)),
      },
      { sep: true },
      ...(isWoke
        ? [
            {
              id: "dismiss-woke",
              label: t("ctx.dismissWoke"),
              icon: "bell",
              run: () => dismissWoke(tabId),
            },
          ]
        : []),
      ...(canAwaitChildren || isAwaitingChildren
        ? [
            {
              id: "await-children",
              label: isAwaitingChildren ? t("ctx.stopAwaitChildren") : t("ctx.awaitChildren"),
              icon: isAwaitingChildren ? "rotate-ccw" : "hourglass",
              run: () => awaitChildrenThread(tabId, !isAwaitingChildren),
            },
          ]
        : []),
      {
        id: "unread",
        label: isUnread ? t("ctx.markRead") : t("ctx.markUnread"),
        icon: ACTION_ICON.markUnread,
        run: () => markUnread(tabId, !isUnread),
      },
      {
        id: "rename",
        label: t("ctx.rename"),
        fullLabel: t("ctx.renameThread"),
        icon: ACTION_ICON.rename,
        shortcut: shortcut("keep-header.rename_thread", "F2"),
        keepOpen: true,
        run: (c2) => this.startThreadRename(c2),
      },
      ...(sess?.titleSource === "manual"
        ? [
            {
              id: "reset-title",
              label: t("ctx.resetAutoTitle"),
              icon: "rotate-ccw",
              run: () => resetAutoTitle(tabId),
            },
          ]
        : []),
      {
        id: "changes",
        label: t("ctx.viewChanges"),
        icon: "file-diff",
        shortcut: shortcut("keep-header.toggle_panel"),
        run: () => openRightPanel("diff"),
      },
      {
        id: "details",
        label: t("ctx.details"),
        fullLabel: t("ctx.threadDetails"),
        icon: "info",
        run: () => openRightPanel("details"),
      },
      { sep: true },
      {
        id: "copy-id",
        label: t("ctx.copyId"),
        fullLabel: t("ctx.copyThreadId"),
        icon: "copy",
        run: (c2) => {
          copyToClipboard(String(tabId || ""), c2);
          showToast(t("toast.copiedThreadId"));
        },
      },
      {
        id: "archive",
        label: isArchived ? t("common.restore") : t("confirm.archiveBtn"),
        fullLabel: isArchived ? t("ctx.restoreArchive") : t("ctx.archiveThread"),
        icon: isArchived ? ACTION_ICON.restore : ACTION_ICON.archive,
        run: () => (isArchived ? unarchiveThread(tabId) : archiveThread(tabId)),
      },
      {
        id: "delete",
        label: t("common.delete"),
        fullLabel: t("ctx.deleteThread"),
        icon: ACTION_ICON.delete,
        danger: true,
        run: () => deleteThread(tabId),
      },
    ];
  }

  renderMenuRow(c: ThemePalette, item: MenuActionItem, idx: number, actIdx: number): Element {
    return zedMenuRow(c, {
      id: `cm-${item.id}-${idx}`,
      label: item.label,
      fullLabel: item.fullLabel,
      icon: item.icon,
      trailing: item.shortcut,
      cursor: actIdx === this.at,
      command: true,
      disabled: item.disabled,
      danger: item.danger,
      confirmRequired: Boolean(item.danger),
      onHover: (hovered, cx) => {
        if (item.disabled || !hovered || this.at === actIdx) return;
        this.at = actIdx;
        cx.notify();
      },
      onClick: (_ev, cx) => this.invokeItem(item, cx),
    });
  }

  renderProjectMenu(c: ThemePalette, p: Record<string, any>, cx: Context): Element {
    const st = getState();
    const uProj = p.projectId || p.projectKey ? findUnifiedProjectByKey(p.projectId || p.projectKey) : null;
    const isMultiBinding = Boolean(uProj && uProj.bindings.length > 1);
    const activeBinding =
      uProj && uProj.bindings.length > 0
        ? (this.selectedBindingKey ? uProj.bindings.find((b) => b.bindingKey === this.selectedBindingKey) : null) ||
          uProj.bindings.find((b) => b.projectKey === p.projectKey || b.persistedKey === p.projectKey) ||
          uProj.bindings[0]
        : null;
    const targetMachine: string | null = activeBinding ? (activeBinding.machine ?? null) : (p.machine ?? null);
    const targetFolder: string = activeBinding ? activeBinding.folder || "" : p.folder || "";
    const targetProjectKey: string = activeBinding?.persistedKey || activeBinding?.projectKey || p.projectKey;
    const persisted = (targetProjectKey && st.projects?.[targetProjectKey]) || null;
    const curName = uProj?.name || persisted?.name || p.projectName || t("common.project");
    const curColor = uProj?.color || persisted?.color || p.color || null;
    const isCustomColor = Boolean(uProj?.customColor || persisted?.customColor);
    // Empty in the live project means that it has no icon now, whatever the menu was opened with.
    const curFav = uProj?.faviconPath ?? persisted?.faviconPath ?? p.faviconPath ?? "";
    const curFavMachine = uProj?.faviconMachine ?? (curFav ? targetMachine : null);
    const curIcon = uProj?.icon ?? persisted?.icon ?? p.icon ?? null;
    const curSeed = uProj?.repoIdentity || uProj?.projectId || targetProjectKey || curName;
    const ovKey = targetFolder ? projectOverrideKeyForProject({ folder: targetFolder, machine: targetMachine }) : "";
    const ms = getMachineSettings(targetMachine);
    const curOv = ovKey
      ? ms.projectCleanupOverrides?.[ovKey] || ms.projectCleanupOverrides?.[targetProjectKey] || null
      : null;
    const curOvMode = curOv?.mode || "inherit";
    const setProjCleanupMode = (mode: string, c2: KeepCx | null | undefined) => {
      if (!ovKey) return;
      const baseCustom =
        curOv && curOv.mode === "custom"
          ? curOv
          : ms.worktreeCleanup?.mode === "custom"
            ? ms.worktreeCleanup
            : DEFAULT_WORKTREE_CLEANUP;
      const clampedCustom = {
        ...baseCustom,
        worktreeKeepWhen:
          baseCustom?.worktreeKeepWhen === "never"
            ? "uncommitted-changes"
            : baseCustom?.worktreeKeepWhen || "uncommitted-changes",
        mode: "custom",
      };
      const rule = mode === "custom" ? clampedCustom : { mode };
      const edit = { patch: { projectCleanupOverrides: { [ovKey]: rule } } };
      // The menu gives way to the question it raises.
      if (!changeScopeSettings(targetMachine || LOCAL_SCOPE_ID, edit)) safeCloseOverlay(this.liveProps().overlay);
      c2?.notify?.();
    };
    const actions: MenuItem[] = [
      {
        id: "proj-home",
        label: t("ctx.openProjectHome"),
        icon: "home",
        run: () => openProjectHome(uProj?.projectId || p.projectKey),
      },
      {
        id: "proj-new",
        label: t("sidebar.newThread"),
        icon: ACTION_ICON.newThread,
        run: () =>
          openNewThreadDialog({
            projectKey: uProj?.projectId || p.projectKey,
            projectSpaceId: activeBinding?.spaceIds?.[0] || p.spaceId || null,
            folder: targetFolder,
            machine: targetMachine,
          }),
      },
      ...(!targetMachine && targetFolder
        ? [
            {
              id: "proj-open",
              label: t("ctx.openInFinder"),
              icon: ACTION_ICON.openFolder,
              run: () => openLocalFolder(targetFolder, targetMachine),
            },
          ]
        : []),
      ...(targetFolder
        ? [
            {
              id: "proj-copy",
              label: t("ctx.copyPath"),
              icon: "copy",
              run: (c2?: KeepCx | null) => {
                copyToClipboard(targetFolder, c2);
                showToast(t("toast.pathCopied"));
              },
            },
          ]
        : []),
      ...(ovKey
        ? [
            {
              id: "proj-cleanup-settings",
              label: t("ctx.projectCleanup"),
              icon: "hard-drive",
              run: () => openSettingsDialog({ tab: "storage", machine: targetMachine }),
            },
          ]
        : []),
      { sep: true },
      ...(isMultiBinding
        ? [
            {
              id: "proj-remove-binding",
              label: t("ctx.removeBinding", {
                host: formatBindingLabel(activeBinding!, uProj!.bindings),
              }),
              icon: ACTION_ICON.delete,
              danger: true,
              run: () => {
                this._renameCancelled = true;
                removeProject(targetProjectKey, { closeSpaces: false });
              },
            },
            {
              id: "proj-remove-all",
              label: t("ctx.removeAllBindings", { n: uProj!.bindings.length }),
              icon: ACTION_ICON.delete,
              danger: true,
              run: () => {
                this._renameCancelled = true;
                removeUnifiedProject(uProj!.projectId, { closeSpaces: false });
              },
            },
          ]
        : [
            {
              id: "proj-remove",
              label: t("sidebar.removeProj"),
              icon: ACTION_ICON.delete,
              danger: true,
              run: () => {
                this._renameCancelled = true;
                removeProject(targetProjectKey, { closeSpaces: false });
              },
            },
          ]),
    ];
    const actionable = actions.filter((a): a is MenuActionItem => !a.sep);

    return zedPopupFrame(c, {
      id: "keep-context-menu-popup",
      width: UI.popupMenuW,
      focusHandle: this.handle,
      onEscape: () => {
        this._renameCancelled = true;
        closePopupAction(p, "escape");
      },
      onKeyDown: (ev, c2) => {
        const nk = normalizeKey(ev);
        if (nk.key === "escape" && nk.unmodified) {
          this._renameCancelled = true;
          return closePopupAction(p, "escape");
        }
        if (!nk.unmodified || anyInputFocused([this.renameInput], c2)) return;
        if (!this.moveCursor(nk.key, actionable, c2) && nk.key === "enter") {
          this.invokeItem(actionable[this.at], c2);
        }
      },
      child: v_flex()
        .w_full()
        .bg(c.popover)
        .child(
          h_flex()
            .h(UI.dlgHeadH)
            .px(UI.inset)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(8)
                .items_center()
                .child(
                  renderProjectIcon(curName, {
                    size: UI.icon,
                    c,
                    showFavicons: getSettings().showRepoFavicons !== false,
                    color: curColor,
                    faviconPath: curFav,
                    faviconMachine: curFavMachine,
                    icon: curIcon,
                    seed: curSeed,
                  })
                )
                .child(flexTruncateText(curName, { size: UI.fsControl, weight: "semibold", color: c.fg }))
                .when(!isMultiBinding && Boolean(targetMachine), (el) =>
                  el.child(
                    div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(formatHostLabel(targetMachine))
                  )
                )
            )
            .child(zedKbd(c, t("ctx.projectMenuTag")))
        )
        .when(Boolean(isMultiBinding && uProj), (el) =>
          el.child(
            h_flex()
              .px(UI.inset)
              .pb(8)
              .gap(4)
              .flex_wrap()
              .children(
                uProj!.bindings.map((bd) => {
                  const sel = activeBinding?.bindingKey === bd.bindingKey;
                  return zedPill(c, {
                    id: `cm-proj-bind-${bd.bindingKey}`,
                    label: formatBindingLabel(bd, uProj!.bindings),
                    tone: sel ? "accent" : !bd.online ? machineTone("offline") : "neutral",
                    surface: sel ? "tinted" : "raised",
                    size: "xs",
                    dot: !bd.online,
                    onClick: (_e, c2) => {
                      this.selectedBindingKey = bd.bindingKey;
                      c2?.notify?.();
                    },
                  });
                })
              )
          )
        )
        .child(
          v_flex()
            .pl(UI.inset)
            .pt(8)
            .gap(2)
            .border_t(1)
            .border_color(c.ruleOnPopover)
            .child(groupLabel(c, t("ctx.projectColor")))
            .child(
              h_flex()
                .w_full()
                .h(UI.listRowH)
                .items_center()
                .justify_between()
                .gap(4)
                .child(
                  h_flex()
                    .gap(4)
                    .items_center()
                    .children(
                      PROJECT_QUICK_SWATCHES.map((hex, i) => {
                        const sel = isCustomColor && curColor && curColor.toLowerCase() === hex.toLowerCase();
                        return zedInteractive(
                          div()
                            .w(16)
                            .h(16)
                            .rounded_full()
                            .bg(hex)
                            .border_1()
                            .border_color(sel ? c.fg : "#00000000")
                            .hover((sh) => sh.border_color(c.fg)),
                          {
                            id: `cm-proj-col-${i}`,
                            role: "button",
                            label: hex,
                            selected: Boolean(sel),
                            onClick: (_e, c2) => {
                              if (uProj) setUnifiedProjectColor(uProj.projectId, hex);
                              else setProjectColor(p.projectKey, hex);
                              c2.notify();
                            },
                          }
                        );
                      })
                    )
                )
                .child(
                  zedBtn(c, {
                    id: "cm-proj-col-auto",
                    label: t("ctx.colorAuto"),
                    size: "xs",
                    flush: true,
                    variant: !isCustomColor ? "primary" : "default",
                    onClick: (_e, c2) => {
                      if (uProj) setUnifiedProjectColor(uProj.projectId, null);
                      else setProjectColor(p.projectKey, null);
                      c2.notify();
                    },
                  })
                )
            )
        )
        .child(
          v_flex()
            .pb(8)
            .gap(4)
            .border_t(1)
            .border_color(c.ruleOnPopover)
            .child(
              h_flex()
                .w_full()
                .h(UI.listRowH)
                .pl(UI.inset)
                .items_center()
                .justify_between()
                .child(groupLabel(c, t("ctx.projectIcon")))
                .child(
                  h_flex()
                    .h_full()
                    .items_stretch()
                    // A chosen symbol hides the repository icon, so there is nothing to look for.
                    .when(!curIcon && getSettings().showRepoFavicons !== false, (el) =>
                      el.child(
                        zedBtn(c, {
                          id: "cm-proj-icon-refresh",
                          icon: "refresh-cw",
                          tooltip: t("icons.refreshTip"),
                          size: "xs",
                          flush: true,
                          variant: "ghost",
                          busy: this._iconRefreshing,
                          onClick: (_e, c2) => this.refreshIcon(uProj?.projectId || targetProjectKey, c2),
                        })
                      )
                    )
                    .child(
                      zedBtn(c, {
                        id: "cm-proj-icon-auto",
                        label: t("ctx.projectIconAuto"),
                        size: "xs",
                        flush: true,
                        variant: !curIcon ? "primary" : "default",
                        onClick: (_e, c2) => {
                          if (uProj) setUnifiedProjectIcon(uProj.projectId, null);
                          else setProjectIcon(targetProjectKey, null);
                          c2.notify();
                        },
                      })
                    )
                )
            )
            .when(Boolean(this._iconResult) && !curIcon, (el) =>
              el.child(
                div()
                  .id("cm-proj-icon-result")
                  .px(UI.inset)
                  .pb(4)
                  .text_size(UI.fsSub)
                  .text_color(c.muted)
                  .child(projectIconRefreshText(this._iconResult!))
              )
            )
            .children(
              [PROJECT_CUSTOM_ICONS.slice(0, 5), PROJECT_CUSTOM_ICONS.slice(5, 10)].map((rowSlugs) =>
                h_flex()
                  .w_full()
                  .px(UI.inset)
                  .gap(4)
                  .children(
                    rowSlugs.map((slug) => {
                      const sel = curIcon === slug;
                      return zedInteractive(
                        div()
                          .flex_1()
                          .h(UI.ctlH)
                          .rounded(0)
                          .bg(sel ? c.selected : c.raised)
                          .border_1()
                          .border_color(sel ? c.accent : "#00000000")
                          .flex()
                          .items_center()
                          .justify_center()
                          .hover((sh) => {
                            if (!sel) sh.bg(c.hover);
                          })
                          .child(
                            svg(I(slug))
                              .size(UI.icon)
                              .text_color(sel ? c.accentText : c.muted)
                          ),
                        {
                          id: `cm-proj-icon-${slug}`,
                          role: "button",
                          label: slug,
                          selected: sel,
                          onClick: (_e, c2) => {
                            if (uProj) setUnifiedProjectIcon(uProj.projectId, slug);
                            else setProjectIcon(targetProjectKey, slug);
                            c2.notify();
                          },
                        }
                      );
                    })
                  )
              )
            )
        )
        .when(Boolean(ovKey), (el) =>
          el.child(
            v_flex()
              .px(UI.inset)
              .py(8)
              .gap(6)
              .border_t(1)
              .border_color(c.ruleOnPopover)
              .child(groupLabel(c, t("settings.pcCleanup")))
              .child(
                h_flex().child(
                  zedSeg(
                    c,
                    "cm-proj-cl",
                    [
                      { value: "inherit", label: t("settings.pcInherit") },
                      { value: "off", label: t("settings.pcOff") },
                      { value: "custom", label: t("settings.pcCustom") },
                    ],
                    curOvMode,
                    setProjCleanupMode
                  )
                )
              )
          )
        )
        .when(Boolean(this.renameInput), (el) =>
          el.child(
            v_flex()
              .pt(8)
              .gap(6)
              .border_t(1)
              .border_color(c.ruleOnPopover)
              .child(groupLabel(c, t("ctx.renameProjectLabel")).px(UI.inset))
              .child(
                zedInputBar(c, {
                  id: "cm-proj-rename-bar",
                  input: this.renameInput!,
                  cx,
                  h: UI.dlgHeadH,
                  flush: true,
                  inputPadX: UI.inset,
                  trailing: zedIconBtn(c, {
                    id: "cm-proj-rename-ok",
                    icon: "check",
                    tip: t("common.confirm"),
                    flush: true,
                    size: UI.dlgHeadH,
                    onClick: (_e, c2) => this.commitProjectRename(c2, true),
                  }),
                })
              )
          )
        )
        .child(div().w_full().flex_none().border_t(1).border_color(c.ruleOnPopover))
        .child(
          zedMenuList(
            actions.map((item, idx) =>
              item.sep ? zedMenuSep(c) : this.renderMenuRow(c, item, idx, actionable.indexOf(item))
            )
          )
        ),
    });
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const p = this.liveProps();
      const c = C();
      if (p.mode === "project") {
        return this.renderProjectMenu(c, p, cx)
          .opacity(this.opening ? 0.6 : 1)
          .transition("opacity", { duration: 110, easing: "ease-out" });
      }
      const items = this.buildItems(buildShortcutMap());
      const actionable = items.filter((x): x is MenuActionItem => !x.sep);

      return zedPopupFrame(c, {
        id: "keep-context-menu-popup",
        width: UI.popupMenuW,
        focusHandle: this.handle,
        onEscape: (c2) => {
          if (this._threadRenameActive) {
            this.cancelThreadRename(c2);
            return;
          }
          closePopupAction(this.liveProps(), "escape");
        },
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (this._threadRenameActive) {
            if (nk.key === "escape" && nk.unmodified) {
              c2?.stop_propagation?.();
              this.cancelThreadRename(c2);
              return;
            }
            if (anyInputFocused([this.renameInput], c2)) return;
          }
          if (nk.key === "escape" && nk.unmodified) return closePopupAction(this.liveProps(), "escape");
          if (!nk.unmodified) return;
          if (!this.moveCursor(nk.key, actionable, c2) && nk.key === "enter") {
            this.invokeItem(actionable[this.at], c2);
          }
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .when(this._threadRenameActive && Boolean(this.renameInput), (el) =>
            el.child(
              v_flex()
                .pt(8)
                .gap(6)
                .border_b(1)
                .border_color(c.ruleOnPopover)
                .child(groupLabel(c, t("header.renameThread")).px(UI.inset))
                .child(
                  zedInputBar(c, {
                    id: "cm-thread-rename-bar",
                    input: this.renameInput!,
                    cx,
                    h: UI.dlgHeadH,
                    flush: true,
                    inputPadX: UI.inset,
                    trailing: zedIconBtn(c, {
                      id: "cm-thread-rename-ok",
                      icon: "check",
                      tip: t("common.confirm"),
                      flush: true,
                      size: UI.dlgHeadH,
                      onClick: (_e, c2) => this.commitThreadRename(c2),
                    }),
                  })
                )
            )
          )
          .child(
            zedMenuList(
              items.map((item, idx) => {
                if (item.sep) return zedMenuSep(c);
                return this.renderMenuRow(c, item, idx, actionable.indexOf(item));
              })
            )
          ),
      })
        .opacity(this.opening ? 0.6 : 1)
        .transition("opacity", { duration: 110, easing: "ease-out" });
    }, this._scope);
  }
}
