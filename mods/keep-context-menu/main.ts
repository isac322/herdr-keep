import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { checking, props, panes, terminals, spaces } from "herdr";
import {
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
  updateMachineSettings,
  projectOverrideKeyForProject,
  spaceMachine,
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
  removeProject,
  removeUnifiedProject,
  findUnifiedProjectByKey,
  openProjectHome,
  formatBindingLabel,
  formatHostLabel,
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
  zedRailRow,
  zedIconBtn,
  zedBtn,
  zedInputBar,
  zedKbd,
  zedPopupFrame,
  bindPopupEscapeKey,
  t,
  zedInteractive,
  zedTab,
  withFrameSnapshot,
  createViewScope,
  normalizeKey,
  trackInputFocus,
  setInputFocusTracked,
  anyInputFocused,
  flexTruncateText,
} from "../../src/keep_core.ts";
import type { KeepCx, ThemePalette, ViewScope } from "../../src/keep_types.ts";

const TRIAGE_IDS = new Set(["pin", "snooze", "settle", "mem"]);

type MenuActionItem = {
  sep?: false;
  id: string;
  label: string;
  shortLabel?: string;
  icon: string;
  shortcut?: string;
  danger?: boolean;
  keepOpen?: boolean;
  opensPopup?: boolean;
  directAsync?: boolean;
  disabled?: boolean;
  run: (cx?: KeepCx | null) => unknown;
};

type MenuItem = { sep: true } | MenuActionItem;

function menuSeparator(c: ThemePalette): Element {
  return div().w_full().flex_none().my(2).border_t(1).border_color(c.border);
}

export default class KeepContextMenu extends View {
  _scope!: ViewScope | null;
  _closed!: boolean;
  at!: number;
  _busy!: boolean;
  _settingRename!: boolean;
  _renameCancelled!: boolean;
  _threadRenameActive!: boolean;
  private opening = false;
  selectedBindingKey!: string | null;
  _props!: Record<string, any>;
  handle!: FocusHandle | null;
  renameInput!: InputState | null;

  private liveProps(fallback?: Record<string, any> | null): Record<string, any> {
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
    this._busy = false;
    this._settingRename = false;
    this._renameCancelled = false;
    this._threadRenameActive = false;
    this.handle = cx.focus_handle();
    this.selectedBindingKey = p.bindingKey || null;
    if (p?.mode === "project") {
      this.renameInput = trackInputFocus(InputState.new({ placeholder: t("ctx.renameProjectPlaceholder") }));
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
      this.renameInput = trackInputFocus(InputState.new({ placeholder: t("header.renamePlaceholder") }));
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

  invokeItem(item: MenuActionItem | undefined, cx: KeepCx | null | undefined) {
    if (!item || this._busy || item.disabled) return;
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
    if (item.directAsync) {
      this._busy = true;
      if (cx?.spawn) {
        cx.spawn(async () => {
          try {
            await item.run(cx);
          } finally {
            this._busy = false;
            if (!this._closed && !this._scope?.closed) {
              closePopupAction(popupProps);
            }
          }
        });
      } else {
        Promise.resolve(item.run(cx)).finally(() => {
          this._busy = false;
          if (!this._closed && !this._scope?.closed) {
            closePopupAction(popupProps);
          }
        });
      }
      return;
    }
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
    const s = getSettings();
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
    const autoResumes = Boolean(isUnloaded && getMachineSettings(spaceMachine(tabId)).autoResumeOnUnsettle);

    return [
      {
        id: "pin",
        label: isPinned ? t("sidebar.unpinThread") : t("sidebar.pinThread"),
        shortLabel: isPinned ? t("common.unpin") : t("common.pin"),
        icon: isPinned ? "pin-off" : "pin",
        shortcut: shortcut("keep-header.toggle_pin"),
        directAsync: !isPinned && autoResumes,
        run: () => (isPinned ? unpinThread(tabId) : pinThread(tabId)),
      },
      {
        id: "snooze",
        label: isSnoozed ? t("common.wakeNow") : `${t("common.snooze")}...`,
        shortLabel: isSnoozed ? t("common.wake") : t("common.snooze"),
        icon: isSnoozed ? "bell" : "alarm-clock",
        shortcut: shortcut("keep-header.open_snooze"),
        opensPopup: !isSnoozed,
        directAsync: isSnoozed && autoResumes,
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
        label: isSettled ? t("sidebar.unsettleThread") : t("sidebar.settleThread"),
        shortLabel: isSettled ? t("common.unsettle") : t("common.settle"),
        icon: isSettled ? "rotate-ccw" : "moon",
        shortcut: shortcut("keep-header.toggle_settle"),
        directAsync: isSettled && autoResumes,
        run: () => requestSettleThread(tabId, !isSettled, "manual"),
      },
      {
        id: "mem",
        label: memBusyLabel ?? (isUnloaded ? t("ctx.memResume") : t("ctx.memUnload")),
        shortLabel: memBusyLabel ?? (isUnloaded ? t("common.resume") : t("common.unload")),
        icon: isUnloaded ? "play" : "cpu",
        disabled: memBusyLabel != null,
        directAsync: true,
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
        icon: "circle-check",
        run: () => markUnread(tabId, !isUnread),
      },
      {
        id: "rename",
        label: t("ctx.renameThread"),
        icon: "edit",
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
        label: t("ctx.threadDetails"),
        icon: "info",
        run: () => openRightPanel("details"),
      },
      { sep: true },
      {
        id: "copy-id",
        label: t("ctx.copyThreadId"),
        icon: "copy",
        run: (c2) => {
          copyToClipboard(String(tabId || ""), c2);
          showToast(t("toast.copiedThreadId"));
        },
      },
      {
        id: "archive",
        label: isArchived ? t("ctx.restoreArchive") : t("ctx.archiveThread"),
        icon: isArchived ? "archive-restore" : "archive",
        directAsync: isArchived && autoResumes,
        run: () => (isArchived ? unarchiveThread(tabId) : archiveThread(tabId)),
      },
      {
        id: "delete",
        label: t("ctx.deleteThread"),
        icon: "trash",
        danger: true,
        directAsync: !s.confirmThreadDelete,
        run: () => deleteThread(tabId),
      },
    ];
  }

  renderMenuRow(c: ThemePalette, item: MenuActionItem, idx: number, actIdx: number, triage = false): Element {
    const sel = !item.disabled && actIdx === this.at;
    const fg = item.disabled ? c.dim : item.danger ? c.error : sel ? c.fg : c.muted;
    const bg = sel ? c.selected : "#00000000";
    const hoverBg = item.disabled ? undefined : sel ? c.selected : c.hover;
    const label = (triage && item.shortLabel) || item.label;
    const onHover = (hovered: boolean, cx: Context) => {
      if (!item.disabled && hovered && this.at !== actIdx) {
        this.at = actIdx;
        cx.notify();
      }
    };
    const onClick = (_e: unknown, cx: Context) => {
      if (!item.disabled) this.invokeItem(item, cx);
    };
    const child = h_flex()
      .w_full()
      .items_center()
      .justify_between()
      .gap(8)
      .child(
        h_flex()
          .flex_1()
          .gap(8)
          .items_center()
          .min_w(0)
          .child(svg(I(item.icon)).w(14).h(14).flex_none().text_color(fg))
          .child(flexTruncateText(label, { size: UI.fsControl, weight: "medium", color: fg }))
      )
      .when(Boolean(item.shortcut), (el) => el.child(zedKbd(c, item.shortcut!)));

    if (triage) {
      return zedInteractive(
        h_flex()
          .w_full()
          .h(UI.listRowH)
          .px(8)
          .bg(bg)
          .items_center()
          .when(Boolean(hoverBg), (el) => el.hover((style) => style.bg(hoverBg!)))
          .child(child),
        {
          id: `cm-grid-${item.id}`,
          role: "button",
          label,
          enabled: !item.disabled,
          selected: sel,
          confirmRequired: Boolean(item.danger),
          cursorPointer: !item.disabled,
          onHover,
          onClick,
        }
      );
    }

    return zedRailRow(c, {
      id: `cm-${item.id}-${idx}`,
      h: UI.listRowH,
      px: 8,
      confirmRequired: Boolean(item.danger),
      bg,
      hoverBg,
      onHover,
      onClick,
      child,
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
    const curFav = uProj?.faviconPath || persisted?.faviconPath || p.faviconPath || "";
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
      updateMachineSettings(targetMachine, { projectCleanupOverrides: { [ovKey]: rule } });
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
        icon: "plus",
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
              icon: "folder-open",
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
              icon: "trash",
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
              icon: "trash",
              danger: true,
              run: () => {
                this._renameCancelled = true;
                removeProject(targetProjectKey, { closeSpaces: false });
              },
            },
            {
              id: "proj-remove-all",
              label: t("ctx.removeAllBindings", { n: uProj!.bindings.length }),
              icon: "trash",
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
              icon: "trash",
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
        if (anyInputFocused([this.renameInput], c2)) return;
        if ((nk.key === "down" || nk.key === "arrowdown") && nk.unmodified) {
          this.at = (this.at + 1) % actionable.length;
          c2.notify();
        } else if ((nk.key === "up" || nk.key === "arrowup") && nk.unmodified) {
          this.at = (this.at - 1 + actionable.length) % actionable.length;
          c2.notify();
        } else if (nk.key === "enter" && nk.unmodified) {
          this.invokeItem(actionable[this.at], c2);
        }
      },
      child: v_flex()
        .w_full()
        .bg(c.popover)
        .child(
          h_flex()
            .h(UI.listRowH)
            .px(8)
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
                    size: 14,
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
                    div()
                      .text_size(UI.fsMeta)
                      .text_color(c.accentText)
                      .flex_none()
                      .child(formatHostLabel(targetMachine))
                  )
                )
            )
            .child(zedKbd(c, t("ctx.projectMenuTag")))
        )
        .when(Boolean(isMultiBinding && uProj), (el) =>
          el.child(
            h_flex()
              .px(9)
              .py(5)
              .gap(4)
              .bg(c.chrome)
              .border_t(1)
              .border_color(c.floatEdge)
              .flex_wrap()
              .children(
                uProj!.bindings.map((bd) => {
                  const sel = activeBinding?.bindingKey === bd.bindingKey;
                  return zedPill(c, {
                    id: `cm-proj-bind-${bd.bindingKey}`,
                    label: formatBindingLabel(bd, uProj!.bindings),
                    tone: sel ? "accent" : !bd.online ? "error" : "neutral",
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
            .px(9)
            .py(7)
            .gap(6)
            .bg(c.raised)
            .child(div().text_size(UI.fsMeta).font_medium().text_color(c.dim).child(t("ctx.projectColor")))
            .child(
              h_flex()
                .w_full()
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
            .px(9)
            .py(7)
            .gap(6)
            .bg(c.raised)
            .border_t(1)
            .border_color(c.floatEdge)
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .child(div().text_size(UI.fsMeta).font_medium().text_color(c.dim).child(t("ctx.projectIcon")))
                .child(
                  zedBtn(c, {
                    id: "cm-proj-icon-auto",
                    label: t("ctx.projectIconAuto"),
                    size: "xs",
                    variant: !curIcon ? "primary" : "default",
                    onClick: (_e, c2) => {
                      if (uProj) setUnifiedProjectIcon(uProj.projectId, null);
                      else setProjectIcon(targetProjectKey, null);
                      c2.notify();
                    },
                  })
                )
            )
            .children(
              [PROJECT_CUSTOM_ICONS.slice(0, 5), PROJECT_CUSTOM_ICONS.slice(5, 10)].map((rowSlugs) =>
                h_flex()
                  .w_full()
                  .gap(4)
                  .children(
                    rowSlugs.map((slug) => {
                      const sel = curIcon === slug;
                      return zedInteractive(
                        div()
                          .flex_1()
                          .h(UI.ctlH)
                          .rounded(0)
                          .bg(sel ? c.selected : c.chrome)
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
                              .w(13)
                              .h(13)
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
              .px(9)
              .py(6)
              .gap(5)
              .bg(c.raised)
              .child(div().text_size(UI.fsMeta).font_medium().text_color(c.dim).child(t("settings.pcSection")))
              .child(
                h_flex()
                  .w_full()
                  .gap(0)
                  .bg(c.chrome)
                  .children(
                    [
                      { id: "inherit", label: t("settings.pcInherit") },
                      { id: "off", label: t("settings.pcOff") },
                      { id: "custom", label: t("settings.pcCustom") },
                    ].map((opt) => {
                      const active = curOvMode === opt.id;
                      return zedTab(
                        div()
                          .flex_1()
                          .h(UI.ctlH)
                          .px(6)
                          .flex()
                          .items_center()
                          .justify_center()
                          .bg(active ? c.selected : "#00000000")
                          .hover((sh) => {
                            if (!active) sh.bg(c.hover).text_color(c.fg);
                          })
                          .child(
                            div()
                              .text_size(UI.fsMeta)
                              .text_color(active ? c.fg : c.muted)
                              .when(active, (l) => l.font_semibold())
                              .when(!active, (l) => l.font_medium())
                              .child(opt.label)
                          ),
                        {
                          id: `cm-proj-cl-${opt.id}`,
                          label: opt.label,
                          selected: active,
                          onClick: (_e, c2) => setProjCleanupMode(opt.id, c2),
                        }
                      );
                    })
                  )
              )
          )
        )
        .when(Boolean(this.renameInput), (el) =>
          el.child(
            v_flex()
              .px(9)
              .py(7)
              .gap(5)
              .bg(c.popover)
              .child(div().text_size(UI.fsMeta).font_medium().text_color(c.dim).child(t("ctx.renameProjectLabel")))
              .child(
                zedInputBar(c, {
                  id: "cm-proj-rename-bar",
                  input: this.renameInput!,
                  cx,
                  h: UI.dlgHeadH,
                  flush: true,
                  trailing: zedIconBtn(c, {
                    id: "cm-proj-rename-ok",
                    icon: "check",
                    tip: t("common.confirm"),
                    flush: true,
                    bg: c.raised,
                    size: UI.dlgHeadH,
                    iconSize: 13,
                    onClick: (_e, c2) => this.commitProjectRename(c2, true),
                  }),
                })
              )
          )
        )
        .children(
          actions.map((item, idx) =>
            item.sep ? menuSeparator(c) : this.renderMenuRow(c, item, idx, actionable.indexOf(item))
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
      const compactTriageLabels = getSettings().uxGroupAttention;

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
          const down = nk.key === "down" || nk.key === "arrowdown";
          const up = nk.key === "up" || nk.key === "arrowup";
          if ((down || up) && nk.unmodified) {
            const n = actionable.length;
            const step = down ? 1 : -1;
            for (let i = 1; i <= n; i++) {
              const idx = (this.at + i * step + n) % n;
              if (!actionable[idx]?.disabled) {
                this.at = idx;
                break;
              }
            }
            c2.notify();
          } else if (nk.key === "enter" && nk.unmodified) {
            this.invokeItem(actionable[this.at], c2);
          }
        },
        child: v_flex()
          .w_full()
          .bg(c.popover)
          .when(this._threadRenameActive && Boolean(this.renameInput), (el) =>
            el.child(
              v_flex()
                .px(9)
                .py(7)
                .gap(5)
                .bg(c.raised)
                .child(div().text_size(UI.fsMeta).font_medium().text_color(c.dim).child(t("header.renameThread")))
                .child(
                  zedInputBar(c, {
                    id: "cm-thread-rename-bar",
                    input: this.renameInput!,
                    cx,
                    h: UI.dlgHeadH,
                    flush: true,
                    trailing: zedIconBtn(c, {
                      id: "cm-thread-rename-ok",
                      icon: "check",
                      tip: t("common.confirm"),
                      flush: true,
                      bg: c.raised,
                      size: UI.dlgHeadH,
                      iconSize: 13,
                      onClick: (_e, c2) => this.commitThreadRename(c2),
                    }),
                  })
                )
            )
          )
          .children(
            items.map((item, idx) => {
              if (item.sep) return menuSeparator(c);
              return this.renderMenuRow(
                c,
                item,
                compactTriageLabels ? idx - TRIAGE_IDS.size : idx,
                actionable.indexOf(item),
                Boolean(compactTriageLabels && TRIAGE_IDS.has(item.id))
              );
            })
          ),
      })
        .opacity(this.opening ? 0.6 : 1)
        .transition("opacity", { duration: 110, easing: "ease-out" });
    }, this._scope);
  }
}
