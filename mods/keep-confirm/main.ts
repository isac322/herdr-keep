import { View } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { props } from "herdr";
import type { KeepCx, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  t,
  createViewScope,
  normalizeKey,
  unpinThread,
  settleThread,
  archiveThread,
  deleteThread,
  killChild,
  removeProject,
  removeUnifiedProject,
  getScopeSettings,
  updateScopeSettings,
  DEFAULT_WORKTREE_CLEANUP,
  zedConfirm,
  zedDialogFrame,
  safeCloseOverlay,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepConfirm extends View {
  _scope!: ViewScope | null;
  _submitting!: boolean;
  _props!: Record<string, any>;
  handle!: FocusHandle;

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

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    const p = this.liveProps(_props);
    this._scope = createViewScope(this, cx, {
      modName: "keep-confirm",
      overlay: p.overlay as string | undefined,
      modal: true,
      autoReconnect: false,
    });
    this._submitting = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    this.handle?.release();
  }

  async runAction(act: Record<string, any> | null | undefined, cx: KeepCx | null = null): Promise<void> {
    if (this._submitting) return;
    const action = act || {};
    if (action.type === "settleCascade" && action.tabId) {
      safeCloseOverlay(this.liveProps().overlay);
      settleThread(action.tabId, action.reason || "manual", { cascade: action.cascade });
      return;
    }
    if (action.type === "delete" && action.tabId) {
      this._submitting = true;
      cx?.notify?.();
      try {
        await deleteThread(action.tabId, true);
      } finally {
        this._submitting = false;
        safeCloseOverlay(this.liveProps().overlay);
      }
      return;
    }
    if ((action.type === "removeProject" || action.type === "remove_project") && action.projectKey) {
      this._submitting = true;
      cx?.notify?.();
      try {
        await removeProject(action.projectKey, { closeSpaces: Boolean(action.closeSpaces) });
      } finally {
        this._submitting = false;
        safeCloseOverlay(this.liveProps().overlay);
      }
      return;
    }
    if (action.type === "removeUnifiedProject" && action.projectKey) {
      this._submitting = true;
      cx?.notify?.();
      try {
        await removeUnifiedProject(action.projectKey, { closeSpaces: Boolean(action.closeSpaces) });
      } finally {
        this._submitting = false;
        safeCloseOverlay(this.liveProps().overlay);
      }
      return;
    }
    safeCloseOverlay(this.liveProps().overlay);
    if (action.type === "stopChild" && action.tabId && action.address) {
      void killChild(action.tabId, action.address);
      return;
    }
    if (action.type === "worktreeKeepNever") {
      // Settings asked before turning worktree protection off: write it to the scope it was edited in.
      const scope = typeof action.scope === "string" ? action.scope : null;
      const wc = getScopeSettings(scope).worktreeCleanup || DEFAULT_WORKTREE_CLEANUP;
      updateScopeSettings(scope, { worktreeCleanup: { ...wc, worktreeKeepWhen: "never" } });
      return;
    }
    if (action.type === "unpin" && action.tabId) unpinThread(action.tabId, true);
    else if (action.type === "archive" && action.tabId) archiveThread(action.tabId, true);
  }

  async confirm(cx: KeepCx | null = null): Promise<void> {
    const p = this.liveProps();
    return this.runAction(p.action, cx);
  }

  async confirmSecondary(cx: KeepCx | null = null): Promise<void> {
    const p = this.liveProps();
    return this.runAction(p.secondaryAction, cx);
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const p = this.liveProps();
      const hasSecondary = Boolean(p.secondaryLabel && p.secondaryAction);
      const triggerConfirm = (c2: Context): void => {
        if (this._submitting) return;
        if (c2?.spawn) c2.spawn((c3: AsyncContext) => this.confirm(c3));
        else this.confirm(c2);
      };
      const triggerSecondary = (c2: Context): void => {
        if (this._submitting) return;
        if (c2?.spawn) c2.spawn((c3: AsyncContext) => this.confirmSecondary(c3));
        else this.confirmSecondary(c2);
      };
      return zedDialogFrame(c, {
        id: "keep-confirm-card",
        width: hasSecondary ? 480 : 420,
        modal: true,
        centered: true,
        onClose: () => {
          if (!this._submitting) safeCloseOverlay(this.liveProps().overlay);
        },
        focusHandle: this.handle,
        onKeyDown: (ev, c2) => {
          const nk = normalizeKey(ev);
          if (nk.key === "escape" && nk.unmodified && !this._submitting) safeCloseOverlay(this.liveProps().overlay);
          // A held Enter that opened this dialog must not also answer it.
          else if (nk.key === "enter" && nk.unmodified && !ev.is_held) triggerConfirm(c2);
        },
        child: zedConfirm(c, {
          title: p.title || t("confirm.defaultTitle"),
          subject: p.subject,
          message: p.message || t("confirm.defaultMsg"),
          note: p.note,
          confirmLabel: p.confirmLabel || t("common.confirm"),
          cancelLabel: p.cancelLabel,
          destructive: Boolean(p.destructive),
          busy: this._submitting,
          secondary: hasSecondary
            ? { label: p.secondaryLabel, variant: p.secondaryVariant, onClick: triggerSecondary }
            : null,
          onConfirm: triggerConfirm,
          onCancel: () => safeCloseOverlay(this.liveProps().overlay),
        }),
      });
    }, this._scope);
  }
}
