import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, spaces, focused, nextCommand } from "herdr";
import { C, I, UI, hostCodeFont, t, bindModTimerContext, agentMeta, renderAgentIcon, getState, getSettings, formatRelativeAge, unsettleThread, resumeThread, deleteThread, copyToClipboard, lookupThreadMeta, normalizeTabId, zedBtn, zedPill, zedColHead, zedDlgFoot, zedFloatCard } from "./keep_core.js";

export default class KeepDormant extends View {
  init(_props, cx) {
    this._unbindTimer = bindModTimerContext(cx);
    this.handle = cx.focus_handle();
    this.copied = false;
    cx.spawn(async (cx) => {
      while (true) {
        const cmd = await nextCommand().catch(() => null);
        if (!cmd) break;
        if (cmd === "focus") {
          this.handle.focus();
          cx.notify();
        }
      }
    });
  }

  close() {
    this._unbindTimer?.();
    this._unbindTimer = null;
    this.handle?.release();
  }

  resolveTabId() {
    const p = props();
    if (p?.tabId) return p.tabId;
    const f = focused();
    if (f?.tab) return f.tab;
    return spaces().flatMap((sp) => sp.tabs || []).find((t) => t.active)?.id || null;
  }

  render(_cx) {
    const c = C();
    const s = getSettings();
    const st = getState();
    const p = props() || {};
    const tabId = this.resolveTabId();
    const meta = tabId ? lookupThreadMeta(st.threads, tabId) : null;
    const normId = tabId ? normalizeTabId(tabId) : "";
    const allSpaces = spaces();
    const sp = allSpaces.find((x) => x.tabs?.some((tb) => tb.id === tabId || normalizeTabId(tb.id) === normId)) || null;
    const tabObj = sp?.tabs?.find((tb) => tb.id === tabId || normalizeTabId(tb.id) === normId) || null;
    const propSnap = p.snapshot && typeof p.snapshot === "object" ? p.snapshot : {};
    const metaSnap = meta?.snapshot && typeof meta.snapshot === "object" ? meta.snapshot : {};
    const effMachine = metaSnap.machine ?? propSnap.machine ?? sp?.machine ?? null;
    const effCwd = metaSnap.cwd || propSnap.cwd || sp?.folder || "";
    const spGit = effCwd ? st.gitCache?.[`${effMachine || "local"}::${effCwd}`] || st.gitCache?.[effCwd] || null : null;
    const isPlaceholderTitle = (v) => {
      if (typeof v !== "string" || !v.trim()) return true;
      const trimmed = v.trim();
      return /^Thread(\s+\d+)?$/i.test(trimmed) || trimmed === "No project" || (sp?.name && trimmed === sp.name.trim());
    };
    const pickTitle = (...candidates) =>
      candidates.find((v) => !isPlaceholderTitle(v)) ||
      candidates.find((v) => typeof v === "string" && v.trim()) ||
      t("common.thread");
    const snap = {
      ...propSnap,
      ...metaSnap,
      machine: effMachine,
      cwd: effCwd,
      branch: metaSnap.branch || propSnap.branch || sp?.branch || spGit?.branch || null,
      title: pickTitle(metaSnap.title, meta?.title, propSnap.title, tabObj?.named && tabObj?.name ? tabObj.name : sp?.name),
      agent: (metaSnap.agent && metaSnap.agent !== "shell" ? metaSnap.agent : null) || (propSnap.agent && propSnap.agent !== "shell" ? propSnap.agent : null) || metaSnap.agent || propSnap.agent || "shell",
      sessionId: metaSnap.sessionId || propSnap.sessionId || "",
      sessionFile: metaSnap.sessionFile || propSnap.sessionFile || "",
      previewLines: Array.isArray(metaSnap.previewLines) && metaSnap.previewLines.length > 0
        ? metaSnap.previewLines
        : Array.isArray(propSnap.previewLines)
          ? propSnap.previewLines
          : [],
    };
    const am = agentMeta(snap.agent);
    const settled = Boolean(meta?.settled ?? tabObj?.settled);
    const snoozed = meta?.snoozedUntil != null && meta.snoozedUntil > Date.now() && !meta?.wokeFromSnooze;
    const unloadedAge = meta?.unloadedAt ? formatRelativeAge(meta.unloadedAt, s.timestampFormat) : snap.capturedAt ? formatRelativeAge(snap.capturedAt, s.timestampFormat) : t("common.justNow");
    const lines = snap.previewLines.slice(-8);
    const statusLabel = settled ? t("dormant.statusSettled") : snoozed ? t("dormant.statusSnoozed") : t("dormant.statusSleeping");

    return v_flex()
      .size_full()
      .bg(c.background)
      .items_center()
      .justify_center()
      .p(24)
      .track_focus(this.handle)
      .on_key_down((ev, _cx) => {
        if ((ev.key === "enter" || ev.key === "r") && tabId) {
          if (settled) {
            unsettleThread(tabId, { skipAutoResume: true });
            resumeThread(tabId, snap);
          } else {
            resumeThread(tabId, snap);
          }
        }
      })
      .child(
        zedFloatCard(c, {
          id: "keep-dormant-card",
          width: 600,
          maxW: "95%",
          radius: 8,
          bg: c.popover,
          stopProp: false,
          child: v_flex()
            .w_full()
            // Header band (Variation C stepped chrome)
            .child(
              h_flex()
                .h(46)
                .px(16)
                .bg(c.chrome)
                .items_center()
                .justify_between()
                .gap(10)
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(10)
                    .items_center()
                    .child(renderAgentIcon(am, 18, { c }))
                    .child(div().text_size(UI.fsTitle).font_semibold().text_color(c.fg).truncate().child(snap.title || meta?.title || t("common.thread")))
                )
                .child(zedPill(c, { label: statusLabel, tone: snoozed ? "blocked" : "neutral" }))
            )
            // Snapshot band
            .when(lines.length > 0, (el) =>
              el
                .child(zedColHead(c, t("dormant.lastSnapshot"), `${am.name} · ${unloadedAge}`))
                .child(
                  v_flex()
                    .px(16)
                    .py(12)
                    .bg(c.codeBg)
                    .gap(4)
                    .children((() => {
                      const cf = hostCodeFont();
                      return lines.map((line) =>
                        div()
                          .when(Boolean(cf.family), (el2) => el2.font_family(cf.family))
                          .text_size(Math.min(cf.size, UI.fsBody))
                          .text_color(c.muted)
                          .truncate()
                          .child(line)
                      );
                    })())
                )
            )
            // Borderless zebra workspace & session metadata rows
            .child(
              v_flex()
                .bg(c.popover)
                .child(
                  h_flex()
                    .px(16)
                    .py(11)
                    .items_center()
                    .justify_between()
                    .gap(10)
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(8)
                        .items_center()
                        .when(Boolean(snap.machine), (e2) => e2.child(zedPill(c, { label: `@${snap.machine}`, tone: "accent" })))
                        .child(svg(I("folder")).w(15).h(15).text_color(c.dim))
                        .child(div().text_size(UI.fsControl).text_color(c.muted).truncate().child(snap.cwd || "—"))
                    )
                    .when(Boolean(snap.branch), (e2) => e2.child(zedPill(c, { label: snap.branch, icon: "git-branch" })))
                )
                .child(
                  h_flex()
                    .px(16)
                    .py(11)
                    .bg(c.rowAlt)
                    .items_center()
                    .justify_between()
                    .gap(10)
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(8)
                        .items_center()
                        .child(svg(I("cpu")).w(15).h(15).text_color(c.dim))
                        .child(
                          div()
                            .text_size(UI.fsControl)
                            .text_color(snap.sessionId || snap.sessionFile ? c.fg : c.dim)
                            .truncate()
                            .child(
                              snap.sessionId
                                ? `${snap.sessionId}`
                                : snap.sessionFile
                                  ? `${snap.sessionFile}`
                                  : t("dormant.fallbackResume")
                            )
                        )
                    )
                    .when(Boolean(snap.sessionId), (e2) =>
                      e2.child(
                        zedBtn(c, {
                          id: "dormant-copy-sid",
                          label: this.copied ? t("common.copied") : t("dormant.copyId"),
                          size: "xs",
                          minW: 78,
                          onClick: (_e, cx) => {
                            copyToClipboard(snap.sessionId, cx);
                            this.copied = true;
                            cx.notify();
                          },
                        })
                      )
                    )
                )
            )
            // Flush footer (Option C: left = keyboard hint, right = edge-flush actions)
            .child(
              zedDlgFoot(c, {
                leftEl: div()
                  .text_size(UI.fsMeta)
                  .text_color(c.dim)
                  .truncate()
                  .child(settled ? t("dormant.footerHintSettled") : t("dormant.footerHint")),
                rightEl: h_flex()
                  .h_full()
                  .items_stretch()
                  .gap(0)
                  .child(
                    zedBtn(c, {
                      id: "dormant-delete",
                      label: t("common.delete"),
                      icon: "trash",
                      variant: "dangerGhost",
                      flush: true,
                      minW: 88,
                      onClick: () => {
                        if (tabId) deleteThread(tabId);
                      },
                    })
                  )
                  .when(settled, (el) =>
                    el.child(
                      zedBtn(c, {
                        id: "dormant-resume-keep",
                        label: t("dormant.resumeHere"),
                        variant: "default",
                        flush: true,
                        minW: 96,
                        onClick: () => {
                          if (tabId) resumeThread(tabId, snap);
                        },
                      })
                    )
                  )
                  .child(
                    zedBtn(c, {
                      id: "dormant-resume-primary",
                      label: settled ? t("dormant.unsettleAndResume") : t("dormant.resumeSession"),
                      icon: "play",
                      variant: "primary",
                      flush: true,
                      minW: 124,
                      onClick: () => {
                        if (!tabId) return;
                        if (settled) {
                          unsettleThread(tabId, { skipAutoResume: true });
                          resumeThread(tabId, snap);
                        } else {
                          resumeThread(tabId, snap);
                        }
                      },
                    })
                  ),
              })
            ),
        })
      );
  }
}
