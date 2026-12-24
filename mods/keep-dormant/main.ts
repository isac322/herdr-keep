import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle, Size } from "gpui-kit";
import { v_flex, h_flex, Popup, ScrollHandle } from "gpui-base";
import { checking, focused, nextCommand, props, spaces } from "herdr";
import type { HandoffTransferView, ThemePalette, ViewScope } from "../../src/keep_types.ts";
import {
  C,
  I,
  UI,
  hostCodeFont,
  hostTerminalLook,
  mixHex,
  t,
  createViewScope,
  normalizeKey,
  flexTruncateText,
  agentMeta,
  renderAgentIcon,
  getState,
  getSettings,
  formatSinceAge,
  formatTimeLeft,
  formatTimeClock,
  resumeThread,
  unarchiveThread,
  selectThread,
  resolveHandoffTabKey,
  getActiveHandoffForTab,
  getHandoffTransfer,
  handoffCancel,
  handoffRetry,
  copyToClipboard,
  getSessionView,
  fetchSessionPreview,
  normalizeTabId,
  ACTION_ICON,
  hostZoom,
  shortFolder,
  getMachineHealth,
  formatHostLabel,
  localHostTooltip,
  renderHostPill,
  zedBtn,
  zedIconBtn,
  zedPill,
  zedInteractive,
  zedFloatCard,
  zedMenuList,
  zedMenuRow,
  withFrameSnapshot,
} from "../../src/keep_core.ts";

/** Characters that a terminal draws over two cells. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\u{1f300}-\u{1faff}]/u;
const ZERO_WIDTH = /[\p{Mn}\p{Me}\p{Cf}]/u;
const DIFF_LINE = /^\s*\d+\s+([+-])(?:\s|$)/;

/** Cells a character takes on a terminal's grid. */
function cellSpan(chr: string): number {
  return ZERO_WIDTH.test(chr) ? 0 : WIDE.test(chr) ? 2 : 1;
}

/** The last stored lines that fit in `fit` rows of `cols` cells, from the first one that begins a step. */
function snapshotLines(stored: string[], fit: number, cols: number): string[] {
  let from = stored.length;
  for (let rows = 0; from > 0; from--) {
    let width = 0;
    for (const chr of stored[from - 1]) width += cellSpan(chr);
    rows += Math.max(1, Math.ceil(width / cols));
    if (rows > fit && from < stored.length) break;
  }
  let last = stored.slice(from);
  if (last[0]?.trim() === "") last = last.slice(1);
  const start = last.findIndex((line) => /^\S/.test(line));
  return start > 0 && start * 2 <= last.length ? last.slice(start) : last;
}

/** The last lines of a terminal on its own grid, one cell per character, so that nothing moves on resume. */
function renderSnapshot(c: ThemePalette, lines: string[], cellW: number, cols: number): Element {
  const { family, size, weight, lineH } = hostTerminalLook();
  const added = mixHex(c.muted, c.diffAdd, 0.7);
  const removed = mixHex(c.muted, c.diffDel, 0.7);
  return v_flex()
    .id("dormant-snapshot")
    .w_full()
    .min_w(0)
    .overflow_hidden()
    .text_size(size)
    .line_height(`${lineH}px`)
    .font_weight(weight)
    .text_color(c.muted)
    .when(Boolean(family), (el) => el.font_family(family!))
    .children(
      lines.flatMap((line) => {
        const sign = DIFF_LINE.exec(line)?.[1];
        const row = (cells: Element[]): Element =>
          h_flex()
            .h(lineH)
            .flex_none()
            .when(Boolean(sign), (el) => el.text_color(sign === "+" ? added : removed))
            .children(cells);
        const rows: Element[] = [];
        let cells: Element[] = [];
        let col = 0;
        let blank = 0;
        for (const chr of line) {
          const span = cellSpan(chr);
          if (!span) continue;
          if (col + span > cols) {
            rows.push(row(cells));
            cells = [];
            col = 0;
            blank = 0;
          }
          col += span;
          if (chr === " ") {
            blank++;
            continue;
          }
          if (blank)
            cells.push(
              div()
                .w(blank * cellW)
                .flex_none()
            );
          blank = 0;
          cells.push(
            div()
              .w(span * cellW)
              .flex_none()
              .child(chr)
          );
        }
        rows.push(row(cells));
        return rows;
      })
    );
}

export default class KeepDormant extends View {
  _scope!: ViewScope | null;
  handle!: FocusHandle;
  logScroll!: ScrollHandle | null;
  copied!: boolean;
  /** The menu on the arrow of the Resume button is open. */
  resumeMenu!: boolean;
  /** When a press outside closed that menu: a press on the arrow does so too, and must not open it again. */
  _menuClosedAt!: number;
  _pressClosedMenu!: boolean;
  _copiedContext!: boolean;
  showLogDrawer!: boolean;
  _lastLogCount!: number;
  _lastTransferId!: string | null;
  _autoExpandedTransferId!: string | null;
  _previewKey!: string | null;
  _previewTabId!: string | null;
  _previewLines!: string[];
  _previewReqSeq!: number;
  _closed!: boolean;
  /** Logical width; 0 until the first layout. */
  _paneW!: number;
  /** Logical height, for how many snapshot lines fit; 0 until the first layout. */
  _paneH!: number;
  /** Width of one character of the terminal's font, by family and size; the host tells it only by layout. */
  _advance!: { key: string; w: number } | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-dormant" });
    this.handle = cx.focus_handle();
    this.resumeMenu = false;
    this._menuClosedAt = 0;
    this._pressClosedMenu = false;
    this.logScroll = ScrollHandle.new();
    this.copied = false;
    this._copiedContext = false;
    this.showLogDrawer = false;
    this._lastLogCount = 0;
    this._lastTransferId = null;
    this._autoExpandedTransferId = null;
    this._previewKey = null;
    this._previewTabId = null;
    this._previewLines = [];
    this._previewReqSeq = 0;
    this._closed = false;
    this._paneW = 0;
    this._paneH = 0;
    this._advance = null;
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
    this._closed = true;
    this._scope?.close();
    this._scope = null;
    this.logScroll?.release?.();
    this.logScroll = null;
    this.handle?.release();
  }

  ensurePreviewLoaded(
    wireTabId: string | null,
    machine: string | null,
    capturedAt: number,
    unloadedAt: number
  ): string | null {
    const id = wireTabId ? String(wireTabId) : null;
    if (!id) return null;
    const key = `${machine || "local"}::${id}::${capturedAt || 0}::${unloadedAt || 0}`;
    if (key === this._previewKey) return key;
    this._previewKey = key;
    this._previewTabId = id;
    this._previewLines = [];
    const seq = ++this._previewReqSeq;
    if (checking()) return key;
    this._scope?.spawn(async (c2: AsyncContext, isClosed: () => boolean) => {
      let failed = false;
      const res = await fetchSessionPreview(id, machine).catch(() => {
        failed = true;
        return null;
      });
      if (isClosed() || this._closed || seq !== this._previewReqSeq) return;
      if (failed || !res) {
        // Allow retry on a future render/reconnect after transient failure.
        if (this._previewKey === key) this._previewKey = null;
        return;
      }
      if (capturedAt > 0 && typeof res.capturedAt === "number" && res.capturedAt < capturedAt) {
        // SQLite snapshot commit may still lag behind the dormant pane layout; allow retry.
        if (this._previewKey === key) this._previewKey = null;
        return;
      }
      if (res.lines.length > 0) {
        this._previewLines = res.lines;
        c2.notify();
      }
    });
    return key;
  }

  resolveTabId(): string | null {
    const p = props();
    if (p?.tabId) {
      const rawId = String(p.tabId);
      const norm = normalizeTabId(rawId);
      const all = spaces();
      const hintMachine = p?.snapshot?.machine ?? null;
      if (hintMachine) {
        const machineSpaces = all.filter((sp) => (sp.machine ?? null) === hintMachine);
        const exactByMachine = machineSpaces.flatMap((sp) => sp.tabs || []).find((tb) => tb.id === rawId);
        if (exactByMachine) return exactByMachine.id;
        const normByMachine = machineSpaces.flatMap((sp) => sp.tabs || []).find((tb) => normalizeTabId(tb.id) === norm);
        if (normByMachine) return normByMachine.id;
      }
      if (rawId.includes("/")) {
        const exactQualified = all.flatMap((sp) => sp.tabs || []).find((tb) => tb.id === rawId);
        return exactQualified ? exactQualified.id : rawId;
      }
      const focusedSpaceId = focused()?.space || null;
      const inFocused = focusedSpaceId
        ? all
            .find((sp) => sp.id === focusedSpaceId)
            ?.tabs?.find((tb) => tb.id === rawId || normalizeTabId(tb.id) === norm)
        : null;
      if (inFocused) return inFocused.id;
      const exact = all.flatMap((sp) => sp.tabs || []).find((tb) => tb.id === rawId);
      if (exact) return exact.id;
      const anyMatched = all.flatMap((sp) => sp.tabs || []).find((tb) => normalizeTabId(tb.id) === norm);
      if (anyMatched) return anyMatched.id;
      return rawId;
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
      const isQualifiedTabId = Boolean(tabId?.includes("/"));
      const sp =
        allSpaces.find((x) => x.tabs?.some((tb) => tb.id === tabId)) ||
        (!isQualifiedTabId ? allSpaces.find((x) => x.tabs?.some((tb) => normalizeTabId(tb.id) === normId)) : null) ||
        null;
      const tabObj =
        sp?.tabs?.find((tb) => tb.id === tabId) ||
        (!isQualifiedTabId ? sp?.tabs?.find((tb) => normalizeTabId(tb.id) === normId) : null) ||
        null;
      const propSnap: Record<string, any> = p.snapshot && typeof p.snapshot === "object" ? p.snapshot : {};
      const metaSnap: Record<string, any> = sess?.snapshot && typeof sess.snapshot === "object" ? sess.snapshot : {};
      const qualifiedMachine = isQualifiedTabId && tabId ? tabId.slice(0, tabId.indexOf("/")) : null;
      const effMachine = sp
        ? (sp.machine ?? null)
        : (qualifiedMachine ?? sess?.machine ?? metaSnap.machine ?? propSnap.machine ?? null);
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
        previewLines: (() => {
          const wireTabId = normId || tabId || null;
          const expectedCapturedAt = Math.max(Number(metaSnap.capturedAt) || 0, Number(propSnap.capturedAt) || 0);
          const reqKey = this.ensurePreviewLoaded(
            wireTabId,
            effMachine,
            expectedCapturedAt,
            Number(sess?.unloadedAt || 0)
          );
          if (reqKey && this._previewKey === reqKey && this._previewLines.length > 0) {
            return this._previewLines;
          }
          if (Array.isArray(metaSnap.previewLines) && metaSnap.previewLines.length > 0) {
            return metaSnap.previewLines;
          }
          return Array.isArray(propSnap.previewLines) ? propSnap.previewLines : [];
        })(),
      };
      const am = agentMeta(snap.agent);
      const now = Date.now();
      const shelf = sess ? sess.shelf : tabObj?.settled ? "settled" : "active";
      const settled = shelf === "settled";
      const snoozed = shelf === "snoozed";
      const archived = shelf === "archived";
      const woke = Boolean(sess?.wake?.origin?.kind === "timer_expired" && shelf === "active");
      const isResuming = Boolean(
        sess?.resuming || (tabId && st.ui?.resumingByTab?.[tabId]) || (normId && st.ui?.resumingByTab?.[normId])
      );
      const unloadedAge = sess?.unloadedAt
        ? formatSinceAge(sess.unloadedAt, s.timestampFormat, now)
        : snap.capturedAt
          ? formatSinceAge(snap.capturedAt, s.timestampFormat, now)
          : t("common.justNow");
      const look = hostTerminalLook();
      const fontKey = `${look.family}/${look.size}/${look.weight}`;
      const advance = this._advance?.key === fontKey ? this._advance.w : look.size * 0.6;
      // The terminal's cells are whole pixels.
      const cellW = (Math.max(1, Math.round(advance * hostZoom())) / hostZoom()) * look.cellScale;
      const cols = this._paneW > 0 ? Math.max(20, Math.floor((this._paneW - 2 * look.padX) / cellW)) : 200;
      const snapRoom = this._paneH - UI.dlgHeadH - 2 * look.padY;
      const lines = snapshotLines(
        snap.previewLines,
        this._paneH > 0 ? Math.max(1, Math.floor(snapRoom / look.lineH)) : Number.POSITIVE_INFINITY,
        cols
      );
      const snoozedDetail =
        snoozed && sess?.snoozedUntil && sess.snoozedUntil > now
          ? t("dormant.stripSnoozedUntil", {
              left: formatTimeLeft(sess.snoozedUntil - now),
              until: formatTimeClock(sess.snoozedUntil, s.timestampFormat),
            })
          : null;
      const backup = sess?.handoffLineage?.toMachine ? sess.handoffLineage : null;
      const narrow = this._paneW > 0 && this._paneW < 520;
      const statusLabel = backup
        ? t("handoff.backupTitle", { target: backup.toMachine })
        : settled
          ? sess?.settledAt
            ? t("banner.settled", {
                age: formatSinceAge(sess.settledAt, s.timestampFormat, now),
                // The moon beside it says that it sleeps.
                suffix: t("banner.settledSuffixUnloaded"),
              })
            : t("dormant.statusSettled")
          : snoozed
            ? t("dormant.statusSnoozed")
            : woke
              ? t("dormant.statusWoke")
              : archived
                ? t("dormant.statusArchived")
                : t("dormant.statusSleeping");
      const stripDetail = backup
        ? t("handoff.backupSub", { machine: backup.toMachine, method: backup.method || "auto" })
        : snoozed
          ? snoozedDetail
          : settled || woke || archived
            ? null
            : t("dormant.stripSuspended");
      // A settled thread's label already says when.
      const stripAge =
        archived && sess?.archivedAt ? formatSinceAge(sess.archivedAt, s.timestampFormat, now) : unloadedAge;
      const stripText = [
        stripDetail,
        // A settled label says when it settled, a snoozed one when it wakes.
        (settled && !backup && sess?.settledAt) || snoozedDetail ? null : stripAge,
        // Beside the buttons it has room from about 600px.
        lines.length > 0 && !(this._paneW > 0 && this._paneW < 600)
          ? t("dormant.lastOutput", { agent: am.name })
          : null,
      ]
        .filter(Boolean)
        .map((part) => `· ${part}`)
        .join(" ");
      const resumeHint =
        settled || snoozed
          ? t("dormant.promptHintActive")
          : archived
            ? t("dormant.promptHintArchived")
            : t("dormant.promptHint");
      const onPaneSize = (sz: Size, c2: Context) => {
        const w = Math.round((sz?.width || 0) / hostZoom());
        const h = Math.round((sz?.height || 0) / hostZoom());
        if (w <= 0 || h <= 0) return;
        if (Math.abs(w - this._paneW) < 16 && Math.abs(h - this._paneH) < 8) return;
        this._paneW = w;
        this._paneH = h;
        c2.notify();
      };
      const cwd = String(snap.cwd || "—");
      const displayTitle = snap.title || sess?.title || t("common.thread");
      const propHandoff = (p?.handoff as HandoffTransferView | undefined) || null;
      const liveFromProp = propHandoff?.id ? getHandoffTransfer(propHandoff.id, st) : null;
      const liveForTab = tabId ? getActiveHandoffForTab(tabId, st) : null;
      const activeHandoff: HandoffTransferView | null =
        liveForTab || liveFromProp || (settled && backup ? null : propHandoff);
      const isFrozen = Boolean(activeHandoff && !["completed", "cancelled"].includes(activeHandoff.status));
      if (activeHandoff && isFrozen) {
        if (this._lastTransferId !== activeHandoff.id) {
          this._lastTransferId = activeHandoff.id;
          this._lastLogCount = 0;
        }
        const elapsedMs = Math.max(0, now - (activeHandoff.startedAtMs || now));
        if (elapsedMs >= 2500 && this._autoExpandedTransferId !== activeHandoff.id) {
          this.showLogDrawer = true;
          this._autoExpandedTransferId = activeHandoff.id;
        }
      }
      const cf = hostCodeFont();
      const withMonoFont = (el: Element): Element =>
        el.when(Boolean(cf.family), (e2: Element) => e2.font_family(cf.family!));
      const triggerResume = (keepShelf = false): void => {
        if (!tabId || isResuming || isFrozen) return;
        if (archived && !backup) {
          void unarchiveThread(tabId);
          return;
        }
        const leaveShelf = settled
          ? { unsettle: true }
          : archived
            ? { unarchive: true }
            : snoozed || woke
              ? { wake: true }
              : null;
        this.resumeMenu = false;
        resumeThread(tabId, snap, keepShelf ? null : leaveShelf);
      };
      // Resuming moves the thread to Active; from a shelf the arrow offers to leave it there.
      const canKeepShelf = !backup && (settled || snoozed);
      const menuOpen = this.resumeMenu && canKeepShelf && !isResuming;
      const resumeMenu = (): Element =>
        zedInteractive(
          div()
            .pt(4)
            .child(
              zedFloatCard(c, {
                id: "dormant-resume-menu",
                width: 280,
                elevation: "popup",
                child: zedMenuList([
                  zedMenuRow(c, {
                    id: "dormant-resume-keep",
                    label: t(settled ? "dormant.resumeKeepSettled" : "dormant.resumeKeepSnoozed"),
                    icon: settled ? ACTION_ICON.settle : ACTION_ICON.snooze,
                    cursor: true,
                    command: true,
                    onClick: () => triggerResume(true),
                  }),
                  div()
                    .pl(UI.inset + UI.icon + 8)
                    .pr(UI.inset)
                    .pb(6)
                    .text_size(UI.fsSub)
                    .text_color(c.dim)
                    .child(t(settled ? "dormant.resumeKeepSettledTip" : "dormant.resumeKeepSnoozedTip")),
                ]),
              })
            ),
          {
            id: "dormant-resume-pop",
            role: "region",
            label: t("dormant.resumeMore"),
            cursorPointer: false,
            onMouseDownOut: (_ev, cx) => {
              this.resumeMenu = false;
              this._menuClosedAt = Date.now();
              cx.notify();
            },
          }
        );
      const renderSpecRow = (label: string, valueEl: Element): Element =>
        h_flex()
          .w_full()
          .items_center()
          .gap(12)
          .child(div().w(72).flex_none().text_size(UI.fsSub).text_color(c.dim).child(label))
          .child(div().flex_1().min_w(0).overflow_hidden().child(valueEl));

      const onPaneKey = (ev: any, cx: Context): void => {
        const nk = normalizeKey(ev);
        if (!nk.unmodified) return;
        if (menuOpen ? nk.key === "escape" || nk.key === "up" : canKeepShelf && nk.key === "down") {
          this.resumeMenu = !menuOpen;
          cx.notify();
        } else if (menuOpen && nk.key === "enter") triggerResume(true);
        else if (nk.key === "enter" || nk.key === "r") triggerResume(false);
      };

      if (isFrozen && activeHandoff) {
        const logs = Array.isArray(activeHandoff.logs) ? activeHandoff.logs : [];
        if (this.showLogDrawer && logs.length > this._lastLogCount && logs.length > 0) {
          this.logScroll?.scroll_to_item?.(logs.length - 1);
          this._lastLogCount = logs.length;
        }
        const stageNames = [t("handoff.stage0"), t("handoff.stage1"), t("handoff.stage2"), t("handoff.stage3")];
        const stageIdx = Math.max(0, Math.min(3, Number(activeHandoff.stageIdx || 0)));
        const pct = Math.max(4, Math.min(100, Math.round(activeHandoff.stagePct || 0)));
        const isFailed = activeHandoff.status === "failed";
        const canCancel = !isFailed && stageIdx < 3 && !activeHandoff.commitLocked;

        return zedInteractive(v_flex().size_full().min_w(0).overflow_hidden().bg(c.canvas).on_size_change(onPaneSize), {
          id: "keep-dormant-pane",
          role: "region",
          label: displayTitle,
          focusHandle: this.handle,
          cx: _cx,
          cursorPointer: false,
          onKeyDown: onPaneKey,
        })
          .child(
            v_flex()
              .id("dormant-frozen-strip")
              .flex_none()
              .w_full()
              .border_b(1)
              .border_color(c.borderSubtle)
              .child(
                h_flex()
                  .id("dormant-status-strip")
                  .w_full()
                  .h(UI.dlgHeadH)
                  .pl(UI.inset)
                  .items_center()
                  .gap(8)
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .overflow_hidden()
                      .items_center()
                      .gap(8)
                      .child(
                        svg(I(isFailed ? "alert-circle" : "spinner"))
                          .size(UI.iconSm)
                          .flex_none()
                          .text_color(isFailed ? c.error : c.accentText)
                          .when(!isFailed, (x) => x.spin(900))
                      )
                      .child(
                        flexTruncateText(
                          activeHandoff.status === "queued_busy"
                            ? t("handoff.frozenQueuedBusy")
                            : isFailed
                              ? t("toast.handoffFailed", { target: activeHandoff.targetMachine })
                              : t("handoff.frozenBannerTitle", { target: activeHandoff.targetMachine }),
                          { size: UI.fsSub, weight: "semibold", color: isFailed ? c.error : c.fg, flex: false }
                        )
                      )
                      .child(
                        h_flex()
                          .flex_none()
                          .gap(6)
                          .items_center()
                          .children(
                            stageNames.map((lbl, idx) => {
                              const done = idx < stageIdx;
                              const cur = idx === stageIdx && !isFailed;
                              return h_flex()
                                .id(`dormant-stage-${idx}`)
                                .gap(4)
                                .items_center()
                                .child(
                                  div()
                                    .size(6)
                                    .rounded_full()
                                    .bg(
                                      done ? c.done : cur ? c.accent : isFailed && idx === stageIdx ? c.error : c.border
                                    )
                                )
                                .when(!narrow || cur, (el) =>
                                  el.child(
                                    div()
                                      .text_size(UI.fsMeta)
                                      .font_medium()
                                      .text_color(done || cur ? c.fg : c.dim)
                                      .child(lbl)
                                  )
                                );
                            })
                          )
                      )
                  )
                  .child(
                    h_flex()
                      .flex_none()
                      .h_full()
                      .items_center()
                      .when(logs.length > 0, (x) =>
                        x.child(
                          zedBtn(c, {
                            id: "dormant-log-toggle",
                            label: this.showLogDrawer
                              ? t("handoff.logToggleHide")
                              : t("handoff.logToggleShow", { n: logs.length }),
                            size: "xs",
                            flush: true,
                            onClick: (_e, cx) => {
                              this.showLogDrawer = !this.showLogDrawer;
                              if (this.showLogDrawer) this._lastLogCount = 0;
                              cx.notify();
                            },
                          })
                        )
                      )
                      .when(isFailed, (x) =>
                        x.child(
                          zedBtn(c, {
                            id: "dormant-handoff-retry",
                            label: t("handoff.retryBtn"),
                            icon: "rotate-ccw",
                            variant: "primary",
                            size: "xs",
                            flush: true,
                            onClick: () => {
                              void handoffRetry(activeHandoff.id);
                            },
                          })
                        )
                      )
                      .when(!isFailed && !canCancel, (x) =>
                        x.child(
                          div()
                            .px(UI.inset)
                            .child(
                              zedPill(c, {
                                id: "dormant-commit-locked",
                                label: t("handoff.commitLockedBadge", { target: activeHandoff.targetMachine }),
                                tone: "accent",
                                size: "xs",
                              })
                            )
                        )
                      )
                      .when(canCancel, (x) =>
                        x.child(
                          zedBtn(c, {
                            id: "dormant-handoff-cancel",
                            label: t("handoff.cancelBtn"),
                            variant: "dangerGhost",
                            size: "xs",
                            flush: true,
                            onClick: () => {
                              void handoffCancel(activeHandoff.id);
                            },
                          })
                        )
                      )
                  )
              )
              .child(
                div()
                  .w_full()
                  .h(2)
                  .bg(c.borderSubtle)
                  .child(
                    div()
                      .h_full()
                      .w(`${pct}%`)
                      .bg(isFailed ? c.error : c.accent)
                  )
              )
          )
          .when(Boolean(isFailed && activeHandoff.failReason), (el) =>
            el.child(
              h_flex()
                .flex_none()
                .w_full()
                .px(UI.inset)
                .py(8)
                .bg(c.errorSurface)
                .border_b(1)
                .border_color(c.borderSubtle)
                .child(div().text_size(UI.fsSub).text_color(c.error).child(activeHandoff.failReason!))
            )
          )
          .when(this.showLogDrawer, (el) =>
            el.child(
              v_flex()
                .id("handoff-log-scroll")
                .track_scroll(this.logScroll!)
                .flex_none()
                .w_full()
                .max_h(160)
                .overflow_y_scroll()
                .bg(c.surface)
                .border_b(1)
                .border_color(c.borderSubtle)
                .px(UI.inset)
                .py(8)
                .gap(3)
                .children(
                  logs.map((entry, idx) =>
                    h_flex()
                      .id(`ho-log-${idx}`)
                      .w_full()
                      .gap(8)
                      .items_center()
                      .child(
                        withMonoFont(div())
                          .flex_none()
                          .text_size(UI.fsMeta)
                          .text_color(c.dim)
                          .child(formatTimeClock(entry.atMs, s.timestampFormat))
                      )
                      .child(
                        withMonoFont(div())
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(UI.fsMeta)
                          .text_color(entry.level === "error" ? c.error : entry.level === "warn" ? c.blocked : c.muted)
                          .child(entry.text)
                      )
                  )
                )
            )
          )
          .child(
            v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .px(UI.inset)
              .py(18)
              .gap(10)
              .overflow_hidden()
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .child(div().text_size(UI.fsSub).text_color(c.dim).child(t("handoff.frozenSubtitle")))
                  .when(lines.length > 0, (x) =>
                    x.child(
                      zedBtn(c, {
                        id: "dormant-copy-context",
                        label: this._copiedContext ? t("common.copied") : t("common.copy"),
                        size: "xs",
                        onClick: (_e, cx) => {
                          copyToClipboard(lines.join("\n"), cx);
                          this._copiedContext = true;
                          cx.notify();
                        },
                      })
                    )
                  )
              )
              .when(lines.length > 0, (x) => x.child(renderSnapshot(c, lines, cellW, cols)))
          );
      }
      // In the bar over a snapshot, else in the row that names the session.
      const copyIdBtn = snap.transcriptId
        ? zedIconBtn(c, {
            id: "dormant-copy-sid",
            icon: this.copied ? "check" : "copy",
            tip: this.copied ? t("common.copied") : `${t("dormant.copyId")} · ${snap.transcriptId.slice(0, 8)}…`,
            ...(lines.length > 0 ? { flush: true } : { size: "sm" as const }),
            onClick: (_e, cx) => {
              copyToClipboard(snap.transcriptId, cx);
              this.copied = true;
              cx.notify();
            },
          })
        : null;
      return (
        zedInteractive(v_flex().size_full().min_w(0).overflow_hidden().bg(c.canvas).on_size_change(onPaneSize), {
          id: "keep-dormant-pane",
          role: "region",
          label: displayTitle,
          focusHandle: this.handle,
          cx: _cx,
          cursorPointer: false,
          onKeyDown: onPaneKey,
        })
          .when(this._advance?.key !== fontKey, (el) =>
            el.child(
              div()
                .absolute()
                .opacity(0)
                .whitespace_nowrap()
                .text_size(look.size)
                .font_weight(look.weight)
                .when(Boolean(look.family), (x) => x.font_family(look.family!))
                .on_size_change((sz: Size, c2: Context) => {
                  const w = (Number(sz?.width) || 0) / hostZoom() / 100;
                  if (w <= 0) return;
                  this._advance = { key: fontKey, w };
                  c2.notify();
                })
                .child("0".repeat(100))
            )
          )
          // The status bar joins the tab above it, on the terminal's own surface.
          .child(
            h_flex()
              .id("dormant-status-strip")
              .flex_none()
              .w_full()
              .min_w(0)
              .h(UI.dlgHeadH)
              .pl(UI.inset)
              .border_b(1)
              .border_color(c.borderSubtle)
              .items_center()
              .gap(8)
              .child(
                h_flex()
                  .id("dormant-status")
                  .tooltip(cwd)
                  .flex_1()
                  .min_w(0)
                  .overflow_hidden()
                  .items_center()
                  .gap(8)
                  .child(
                    svg(
                      I(
                        snoozed
                          ? ACTION_ICON.snooze
                          : woke
                            ? "bell"
                            : archived
                              ? ACTION_ICON.archive
                              : settled
                                ? ACTION_ICON.settle
                                : ACTION_ICON.sleep
                      )
                    )
                      .size(UI.iconSm)
                      .flex_none()
                      .text_color(woke ? c.blocked : c.dim)
                  )
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(4)
                      .child(
                        flexTruncateText(statusLabel, { size: UI.fsSub, weight: "semibold", color: c.fg, flex: false })
                      )
                      .when(Boolean(stripText), (el) =>
                        el.child(flexTruncateText(stripText, { size: UI.fsSub, color: c.dim }))
                      )
                  )
              )
              .child(
                h_flex()
                  .flex_none()
                  .h_full()
                  .when(lines.length > 0 && Boolean(copyIdBtn), (el) => el.child(copyIdBtn!))
                  .when(Boolean(backup), (el) =>
                    el
                      .child(
                        zedBtn(c, {
                          id: "dormant-resume-primary",
                          label: t("handoff.resumeLocalCopyBtn"),
                          icon: "play",
                          size: "xs",
                          flush: true,
                          busy: isResuming,
                          onClick: () => triggerResume(false),
                        })
                      )
                      .when(Boolean(backup?.toTabId), (el2) =>
                        el2.child(
                          zedBtn(c, {
                            id: "dormant-open-target",
                            label: t("handoff.openOnTargetBtn", { target: backup!.toMachine! }),
                            icon: "arrow-up-right",
                            variant: "primary",
                            size: "xs",
                            flush: true,
                            onClick: () => {
                              if (backup?.toTabId) {
                                selectThread(resolveHandoffTabKey(backup.toMachine, backup.toTabId));
                              }
                            },
                          })
                        )
                      )
                  )
                  .when(!backup, (el) =>
                    el.child(
                      h_flex()
                        .flex_none()
                        .h_full()
                        .child(
                          zedBtn(c, {
                            id: "dormant-resume-primary",
                            label: archived ? t("common.restore") : t("common.resume"),
                            tooltip: resumeHint,
                            kbd: "↵",
                            icon: archived ? ACTION_ICON.restore : "play",
                            variant: "primary",
                            size: "xs",
                            flush: true,
                            busy: isResuming,
                            onClick: () => triggerResume(false),
                          })
                        )
                        .when(canKeepShelf, (split) =>
                          split.child(
                            Popup.new(
                              "dormant-resume-dd",
                              zedBtn(c, {
                                id: "dormant-resume-more",
                                icon: menuOpen ? "chevron-up" : "chevron-down",
                                tooltip: t("common.withKey", { name: t("dormant.resumeMore"), key: "↓" }),
                                variant: "primary",
                                size: "xs",
                                flush: true,
                                open: menuOpen,
                                disabled: isResuming,
                                onMouseDown: () => {
                                  this._pressClosedMenu = Date.now() - this._menuClosedAt < 100;
                                },
                                onClick: (_e, cx) => {
                                  this.resumeMenu = !menuOpen && !this._pressClosedMenu;
                                  this._pressClosedMenu = false;
                                  this.handle.focus();
                                  cx.notify();
                                },
                              })
                                .border_l(1)
                                .border_color(c.canvas)
                            )
                              .flex_none()
                              .h_full()
                              .anchor("top_right")
                              .when(menuOpen, (p) => p.content(resumeMenu()))
                          )
                        )
                    )
                  )
              )
          )
          .child(
            v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .px(lines.length > 0 ? look.padX : UI.inset)
              .py(lines.length > 0 ? look.padY : 16)
              .overflow_hidden()
              .when(lines.length > 0, (el) => el.child(renderSnapshot(c, lines, cellW, cols)))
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
                            .child(svg(I("moon")).size(UI.iconSm).flex_none().text_color(c.dim))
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
                            size: UI.fsTitle,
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
                              ? h_flex().child(
                                  renderHostPill(c, { machine: snap.machine, health: getMachineHealth(snap.machine) })
                                )
                              : div()
                                  .id("dormant-spec-host")
                                  .text_size(UI.fsControl)
                                  .text_color(c.fg)
                                  .when(Boolean(localHostTooltip()), (el) => el.tooltip(localHostTooltip()!))
                                  .child(formatHostLabel(null))
                          )
                        )
                        .child(
                          renderSpecRow(
                            t("dormant.specPath"),
                            div()
                              .id("dormant-spec-path")
                              .tooltip(cwd)
                              .child(
                                flexTruncateText(shortFolder(snap.cwd, snap.machine) || "—", {
                                  size: UI.fsControl,
                                  color: c.fg,
                                  flex: false,
                                })
                              )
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
                                .child(svg(I("git-branch")).size(UI.iconSm).flex_none().text_color(c.dim))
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
                              .when(Boolean(copyIdBtn), (x) => x.child(copyIdBtn!))
                          )
                        )
                    )
                    .child(div().text_size(UI.fsSub).text_color(c.dim).child(resumeHint))
                )
              )
          )
      );
    }, this._scope);
  }
}
