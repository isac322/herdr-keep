import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, focused, nextCommand, props, spaces } from "herdr";
import type { ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  hostCodeFont,
  t,
  createViewScope,
  normalizeKey,
  flexTruncateText,
  agentMeta,
  renderAgentIcon,
  getState,
  getSettings,
  formatRelativeAge,
  formatTimeLeft,
  formatTimeClock,
  resumeThread,
  deleteThread,
  copyToClipboard,
  getSessionView,
  normalizeTabId,
  zedBtn,
  zedPill,
  zedInteractive,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

export default class KeepDormant extends View {
  _scope!: ViewScope | null;
  handle!: FocusHandle;
  copied!: boolean;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-dormant" });
    this.handle = cx.focus_handle();
    this.copied = false;
    if (!checking()) {
      this._scope.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
        while (!isClosed()) {
          const cmd = await nextCommand().catch(() => null);
          if (!cmd || isClosed()) break;
          if (cmd === "focus") {
            this.handle.focus();
            c2.notify();
          }
        }
      });
    }
  }

  close(): void {
    this._scope?.close();
    this._scope = null;
    this.handle?.release();
  }

  resolveTabId(): string | null {
    const p = props();
    if (p?.tabId) {
      const norm = normalizeTabId(p.tabId);
      const all = spaces();
      const exact = all.flatMap((sp) => sp.tabs || []).find((tb) => tb.id === p.tabId);
      if (exact) return exact.id;
      const hintMachine = p?.snapshot?.machine ?? null;
      if (hintMachine) {
        const byMachine = all
          .filter((sp) => (sp.machine ?? null) === hintMachine)
          .flatMap((sp) => sp.tabs || [])
          .find((tb) => normalizeTabId(tb.id) === norm);
        if (byMachine) return byMachine.id;
      }
      const focusedSpaceId = focused()?.space || null;
      const inFocused = focusedSpaceId
        ? all.find((sp) => sp.id === focusedSpaceId)?.tabs?.find((tb) => normalizeTabId(tb.id) === norm)
        : null;
      if (inFocused) return inFocused.id;
      const anyMatched = all.flatMap((sp) => sp.tabs || []).find((tb) => normalizeTabId(tb.id) === norm);
      if (anyMatched) return anyMatched.id;
      return p.tabId;
    }
    const f = focused();
    if (f?.tab) return f.tab;
    return (
      spaces()
        .flatMap((sp) => sp.tabs || [])
        .find((t) => t.active)?.id || null
    );
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const s = getSettings();
      const st = getState();
      const p = props() || {};
      const tabId = this.resolveTabId();
      const sess = tabId ? getSessionView(tabId, st) : null;
      const normId = tabId ? normalizeTabId(tabId) : "";
      const allSpaces = spaces();
      const sp =
        allSpaces.find((x) => x.tabs?.some((tb) => tb.id === tabId || normalizeTabId(tb.id) === normId)) || null;
      const tabObj = sp?.tabs?.find((tb) => tb.id === tabId || normalizeTabId(tb.id) === normId) || null;
      const propSnap: Record<string, any> = p.snapshot && typeof p.snapshot === "object" ? p.snapshot : {};
      const metaSnap: Record<string, any> = sess?.snapshot && typeof sess.snapshot === "object" ? sess.snapshot : {};
      const effMachine = sp ? (sp.machine ?? null) : (sess?.machine ?? metaSnap.machine ?? propSnap.machine ?? null);
      const effCwd = metaSnap.cwd || propSnap.cwd || sp?.folder || "";
      const spGit = effCwd
        ? st.gitCache?.[`${effMachine || "local"}::${effCwd}`] || st.gitCache?.[effCwd] || null
        : null;
      const isPlaceholderTitle = (v: unknown): boolean => {
        if (typeof v !== "string" || !v.trim()) return true;
        const trimmed = v.trim();
        if (
          /^\d+$/.test(trimmed) ||
          /^(?:tab\s+\d+|Thread(?:\s+\d+)?|New thread|keep-dormant|No project)$/i.test(trimmed)
        )
          return true;
        // biome-ignore lint/suspicious/noMisleadingCharacterClass: matches spinner/harness prefixes individually
        if (/^(?:π(?:\s+|[>:|·-]|$)|[\u2800-\u28ff✓✔✕✖✗✘⚙\uFE0F●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~]\s*)/.test(trimmed)) return true;
        if (sp?.name && trimmed === sp.name.trim()) return true;
        return false;
      };
      const pickTitle = (...candidates: unknown[]): string =>
        candidates.find((v): v is string => !isPlaceholderTitle(v)) ||
        candidates.find((v): v is string => typeof v === "string" && Boolean(v.trim())) ||
        t("common.thread");
      const manualMetaTitle =
        sess?.titleSource === "manual" && typeof sess?.title === "string" && sess.title.trim()
          ? sess.title.trim()
          : null;
      const snap: Record<string, any> = {
        ...propSnap,
        ...metaSnap,
        machine: effMachine,
        cwd: effCwd,
        branch: metaSnap.branch || propSnap.branch || sp?.branch || spGit?.branch || null,
        title: manualMetaTitle || pickTitle(metaSnap.title, sess?.title, propSnap.title, tabObj?.name, sp?.name),
        agent:
          (metaSnap.agent && metaSnap.agent !== "shell" ? metaSnap.agent : null) ||
          (propSnap.agent && propSnap.agent !== "shell" ? propSnap.agent : null) ||
          metaSnap.agent ||
          propSnap.agent ||
          "shell",
        transcriptId: metaSnap.transcriptId || sess?.transcriptId || propSnap.transcriptId || "",
        transcriptFile: metaSnap.transcriptFile || sess?.transcriptFile || propSnap.transcriptFile || "",
        capturedAt: metaSnap.capturedAt || propSnap.capturedAt || 0,
        previewLines:
          Array.isArray(metaSnap.previewLines) && metaSnap.previewLines.length > 0
            ? metaSnap.previewLines
            : Array.isArray(propSnap.previewLines)
              ? propSnap.previewLines
              : [],
      };
      const am = agentMeta(snap.agent);
      const now = Date.now();
      const shelf = sess ? sess.shelf : tabObj?.settled ? "settled" : "active";
      const settled = shelf === "settled";
      const snoozed = shelf === "snoozed";
      const woke = Boolean(sess?.wake?.origin?.kind === "timer_expired" && shelf === "active");
      const isResuming = Boolean(
        sess?.resuming || (tabId && st.ui?.resumingByTab?.[tabId]) || (normId && st.ui?.resumingByTab?.[normId])
      );
      const unloadedAge = sess?.unloadedAt
        ? formatRelativeAge(sess.unloadedAt, s.timestampFormat, now)
        : snap.capturedAt
          ? formatRelativeAge(snap.capturedAt, s.timestampFormat, now)
          : t("common.justNow");
      const lines = snap.previewLines.slice(-14);
      const snoozedDetail =
        snoozed && sess?.snoozedUntil && sess.snoozedUntil > now
          ? t("dormant.stripSnoozedUntil", {
              left: formatTimeLeft(sess.snoozedUntil - now),
              until: formatTimeClock(sess.snoozedUntil, s.timestampFormat),
            })
          : t("dormant.stripSnoozed");
      const statusLabel = settled
        ? t("dormant.statusSettled")
        : snoozed
          ? t("dormant.statusSnoozed")
          : woke
            ? t("dormant.statusWoke")
            : t("dormant.statusSleeping");
      const stripDetail = settled
        ? t("dormant.stripSettled")
        : snoozed
          ? snoozedDetail
          : woke
            ? t("dormant.stripWoke")
            : t("dormant.stripSuspended");
      const displayTitle = snap.title || sess?.title || t("common.thread");
      const cf = hostCodeFont();
      const withMonoFont = (el: Element): Element =>
        el.when(Boolean(cf.family), (e2: Element) => e2.font_family(cf.family!));
      const triggerResume = (keepShelf = false): void => {
        if (!tabId || isResuming) return;
        const opts = !keepShelf ? (settled ? { unsettle: true } : snoozed || woke ? { wake: true } : null) : null;
        resumeThread(tabId, snap, opts);
      };
      const renderSpecRow = (label: string, valueEl: Element): Element =>
        h_flex()
          .w_full()
          .items_center()
          .gap(12)
          .child(div().w(72).flex_none().text_size(UI.fsSub).text_color(c.dim).child(label))
          .child(div().flex_1().min_w(0).overflow_hidden().child(valueEl));

      const onPaneKey = (ev: any): void => {
        const nk = normalizeKey(ev);
        if (nk.unmodified && (nk.key === "enter" || nk.key === "r") && tabId && !isResuming) {
          triggerResume(false);
        }
      };
      return (
        zedInteractive(v_flex().size_full().min_w(0).overflow_hidden().bg(c.codeBg), {
          id: "keep-dormant-pane",
          role: "region",
          label: displayTitle,
          focusHandle: this.handle,
          cx: _cx,
          cursorPointer: false,
          onKeyDown: (ev) => onPaneKey(ev),
        })
          // 1) Top full-width 40px status strip
          .child(
            h_flex()
              .id("dormant-status-strip")
              .flex_none()
              .w_full()
              .min_w(0)
              .min_h(40)
              .px(12)
              .py(4)
              .bg(c.chrome)
              .items_center()
              .justify_between()
              .flex_wrap()
              .gap(8)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .overflow_hidden()
                  .items_center()
                  .gap(8)
                  .child(
                    svg(I(snoozed ? "alarm-clock" : woke ? "bell" : "moon"))
                      .w(14)
                      .h(14)
                      .flex_none()
                      .text_color(snoozed || woke ? c.blocked : c.dim)
                  )
                  .child(div().flex_none().text_size(UI.fsControl).font_semibold().text_color(c.fg).child(statusLabel))
                  .child(flexTruncateText(`· ${stripDetail} · ${unloadedAge}`, { size: UI.fsSub, color: c.dim }))
              )
              .child(
                h_flex()
                  .flex_none()
                  .flex_wrap()
                  .items_center()
                  .gap(6)
                  .child(
                    zedBtn(c, {
                      id: "dormant-delete",
                      label: t("common.delete"),
                      icon: "trash",
                      variant: "dangerGhost",
                      size: "sm",
                      disabled: isResuming,
                      onClick: () => {
                        if (tabId) deleteThread(tabId);
                      },
                    })
                  )
                  .when(settled || snoozed, (el) =>
                    el.child(
                      zedBtn(c, {
                        id: "dormant-resume-keep",
                        label: t("dormant.resumeHere"),
                        variant: "default",
                        size: "sm",
                        disabled: isResuming,
                        onClick: () => triggerResume(true),
                      })
                    )
                  )
                  .child(
                    zedBtn(c, {
                      id: "dormant-resume-primary",
                      label: isResuming
                        ? t("common.loading")
                        : settled
                          ? t("dormant.unsettleAndResume")
                          : snoozed
                            ? t("dormant.wakeAndResume")
                            : t("dormant.resumeSession"),
                      icon: "play",
                      variant: snoozed ? "warn" : "primary",
                      size: "sm",
                      disabled: isResuming,
                      onClick: () => triggerResume(false),
                    })
                  )
              )
          )
          // 2) Full-bleed terminal viewport canvas
          .child(
            v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .bg(c.codeBg)
              .px(24)
              .py(20)
              .overflow_hidden()
              .when(lines.length > 0, (el) =>
                el
                  .child(
                    h_flex()
                      .items_center()
                      .min_w(0)
                      .gap(8)
                      .mb(10)
                      .child(renderAgentIcon(am, 14, { c }))
                      .child(
                        div()
                          .flex_none()
                          .text_size(UI.fsSub)
                          .font_medium()
                          .text_color(c.dim)
                          .child(`${t("dormant.lastSnapshot")} · ${am.name} · ${unloadedAge}`)
                      )
                      .child(flexTruncateText(`· ${displayTitle}`, { size: UI.fsSub, color: c.dim }))
                  )
                  .child(
                    v_flex()
                      .w_full()
                      .min_w(0)
                      .overflow_hidden()
                      .gap(3)
                      .children(
                        lines.map((line: string) =>
                          flexTruncateText(line, {
                            flex: false,
                            childEl: withMonoFont(div())
                              .text_size(Math.min(cf.size, UI.fsBody))
                              .text_color(c.muted)
                              .truncate()
                              .child(line),
                          })
                        )
                      )
                  )
                  .child(
                    h_flex()
                      .mt(16)
                      .pt(12)
                      .items_center()
                      .justify_between()
                      .gap(10)
                      .child(
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .overflow_hidden()
                          .items_center()
                          .gap(8)
                          .child(
                            withMonoFont(div())
                              .flex_none()
                              .text_size(UI.fsControl)
                              .font_bold()
                              .text_color(c.accentText)
                              .child("›")
                          )
                          .child(
                            flexTruncateText(
                              settled
                                ? t("dormant.promptHintSettled")
                                : snoozed
                                  ? t("dormant.promptHintSnoozed")
                                  : t("dormant.promptHint"),
                              { size: UI.fsSub, color: c.dim }
                            )
                          )
                      )
                      .child(
                        div()
                          .flex_none()
                          .text_size(UI.fsMeta)
                          .text_color(c.dim)
                          .child(
                            settled
                              ? t("dormant.footerHintSettled")
                              : snoozed
                                ? t("dormant.footerHintSnoozed")
                                : t("dormant.footerHint")
                          )
                      )
                  )
              )
              .when(lines.length === 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .max_w(540)
                    .min_w(0)
                    .gap(16)
                    .child(
                      v_flex()
                        .min_w(0)
                        .overflow_hidden()
                        .gap(5)
                        .child(
                          h_flex()
                            .items_center()
                            .gap(6)
                            .child(svg(I("moon")).w(13).h(13).flex_none().text_color(c.dim))
                            .child(
                              div()
                                .text_size(UI.fsMeta)
                                .font_semibold()
                                .text_color(c.dim)
                                .child(t("dormant.emptyKicker"))
                            )
                        )
                        .child(
                          flexTruncateText(displayTitle, {
                            size: UI.fsTitle + 2,
                            weight: "semibold",
                            color: c.fg,
                            flex: false,
                          })
                        )
                        .child(div().text_size(UI.fsBody).text_color(c.muted).child(t("dormant.emptyDesc")))
                    )
                    .child(
                      v_flex()
                        .w_full()
                        .py(12)
                        .border_t(1)
                        .border_b(1)
                        .border_color(c.borderSubtle)
                        .gap(8)
                        .child(
                          renderSpecRow(
                            t("dormant.specHost"),
                            snap.machine
                              ? h_flex().child(zedPill(c, { label: `@${snap.machine}`, tone: "accent" }))
                              : div().text_size(UI.fsControl).text_color(c.fg).child(t("dormant.localHost"))
                          )
                        )
                        .child(
                          renderSpecRow(
                            t("dormant.specPath"),
                            flexTruncateText(snap.cwd || "—", {
                              flex: false,
                              childEl: withMonoFont(div())
                                .text_size(UI.fsControl)
                                .text_color(c.fg)
                                .truncate()
                                .child(snap.cwd || "—"),
                            })
                          )
                        )
                        .when(Boolean(snap.branch), (e2) =>
                          e2.child(
                            renderSpecRow(
                              t("dormant.specBranch"),
                              h_flex()
                                .min_w(0)
                                .overflow_hidden()
                                .items_center()
                                .gap(6)
                                .child(svg(I("git-branch")).w(13).h(13).flex_none().text_color(c.dim))
                                .child(flexTruncateText(snap.branch, { size: UI.fsControl, color: c.fg }))
                            )
                          )
                        )
                        .child(
                          renderSpecRow(
                            t("dormant.specResume"),
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .overflow_hidden()
                              .items_center()
                              .gap(6)
                              .child(renderAgentIcon(am, 14, { c }))
                              .child(
                                flexTruncateText(
                                  snap.transcriptId
                                    ? `${am.name} · ${snap.transcriptId}`
                                    : snap.transcriptFile
                                      ? `${am.name} · ${snap.transcriptFile}`
                                      : `${t("dormant.fallbackResume")} (${am.name})`,
                                  {
                                    childEl: withMonoFont(div())
                                      .text_size(UI.fsControl)
                                      .text_color(snap.transcriptId || snap.transcriptFile ? c.fg : c.dim)
                                      .truncate()
                                      .child(
                                        snap.transcriptId
                                          ? `${am.name} · ${snap.transcriptId}`
                                          : snap.transcriptFile
                                            ? `${am.name} · ${snap.transcriptFile}`
                                            : `${t("dormant.fallbackResume")} (${am.name})`
                                      ),
                                  }
                                )
                              )
                          )
                        )
                    )
                    .child(
                      div()
                        .text_size(UI.fsMeta)
                        .text_color(c.dim)
                        .child(
                          settled
                            ? t("dormant.footerHintSettled")
                            : snoozed
                              ? t("dormant.footerHintSnoozed")
                              : t("dormant.footerHint")
                        )
                    )
                )
              )
          )
          // 3) Bottom full-width 28px terminal statusline
          .child(
            h_flex()
              .id("dormant-statusline")
              .flex_none()
              .w_full()
              .h(28)
              .px(14)
              .bg(c.chrome)
              .border_t(1)
              .border_color(c.borderSubtle)
              .items_center()
              .justify_between()
              .gap(10)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .items_center()
                  .gap(8)
                  .when(Boolean(snap.machine), (e2) =>
                    e2.child(zedPill(c, { label: `@${snap.machine}`, tone: "accent" }))
                  )
                  .child(svg(I("folder")).w(13).h(13).flex_none().text_color(c.dim))
                  .child(
                    flexTruncateText(snap.cwd || "—", {
                      childEl: withMonoFont(div())
                        .text_size(UI.fsMeta)
                        .text_color(c.muted)
                        .truncate()
                        .child(snap.cwd || "—"),
                    })
                  )
                  .when(Boolean(snap.branch), (e2) => e2.child(zedPill(c, { label: snap.branch, icon: "git-branch" })))
              )
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .gap(8)
                  .child(
                    div()
                      .flex_none()
                      .text_size(UI.fsMeta)
                      .text_color(c.dim)
                      .child(
                        snap.transcriptId
                          ? `${am.name} · ${snap.transcriptId.slice(0, 8)}…`
                          : snap.transcriptFile
                            ? am.name
                            : t("dormant.fallbackResume")
                      )
                  )
                  .when(Boolean(snap.transcriptId), (e2) =>
                    e2.child(
                      zedBtn(c, {
                        id: "dormant-copy-sid",
                        label: this.copied ? t("common.copied") : t("dormant.copyId"),
                        size: "xs",
                        minW: 66,
                        onClick: (_e, cx) => {
                          copyToClipboard(snap.transcriptId, cx);
                          this.copied = true;
                          cx.notify();
                        },
                      })
                    )
                  )
              )
          )
      );
    }, this._scope);
  }
}
