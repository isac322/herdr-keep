import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Color, Context, Element, Size } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, settings as hostSettings } from "herdr";
import {
  C,
  I,
  UI,
  t,
  createViewScope,
  zedIconBtn,
  zedBtn,
  zedPill,
  flexTruncateText,
  getState,
  isProjectHomeOpen,
  getSessionView,
  resolveFocusedTab,
  resolveSubtabChildren,
  showSubAgent,
  detachChild,
  killChild,
  capturePopupTriggerPress,
  toggleAnchoredPopup,
  getThreadFileStage,
  applySubtabOrder,
  reorderSubtabs,
  activateFileTab,
  pinFileTab,
  closeFileTab,
  setFileStageMode,
  setFileStageFocus,
  fileTabKey,
  fileExtensionOf,
  fileExtensionColor,
  zedInteractive,
  zedTab,
  zedHoverGroup,
  zedScrollRegion,
  zedReorderStrip,
  setQaScopeMeta,
  withFrameSnapshot,
} from "../../src/keep_core.ts";
import type { ThemePalette, ViewScope } from "../../src/keep_types.ts";

type SubtabChild = {
  address: string;
  agent?: string;
  branch?: string;
  isCrossProject?: boolean;
  isCrossWorktree?: boolean;
  name?: string;
  projectName?: string;
  status?: string;
  termState?: string;
};

const TRANSPARENT: Color = "#00000000";

function childStatusColor(c: ThemePalette, child: { status?: string } | null | undefined): Color {
  const st = child?.status || "idle";
  if (st === "pending_approval") return c.blocked;
  if (st === "awaiting_input") return c.indigo;
  if (st === "working") return c.working;
  if (st === "failed") return c.error;
  if (st === "completed") return c.done;
  return c.dim;
}

function statusDot(c: ThemePalette, status: string | undefined): Element {
  const st = status || "idle";
  const dotColor = childStatusColor(c, { status: st });
  const isPulsing = st === "working" || st === "pending_approval" || st === "awaiting_input";
  return div()
    .w(10)
    .h(10)
    .flex_none()
    .relative()
    .flex()
    .items_center()
    .justify_center()
    .when(isPulsing, (el) =>
      el.child(div().absolute().inset_0().rounded_full().border_1().border_color(dotColor).opacity(0.45))
    )
    .child(div().w(6).h(6).rounded_full().bg(dotColor));
}

export default class KeepSubtabs extends View {
  _scope!: ViewScope | null;
  scroll!: ScrollHandle | null;
  fileScroll!: ScrollHandle | null;
  _lastTabId!: string;
  _lastActiveKey!: string;
  _hoveredChildAddr!: string | null;
  _childWidths!: Record<string, number>;
  _fileTabWidths!: Record<string, number>;
  _barWidth!: number;
  _mainAnchorWidth!: number;
  _fileViewCtrlsWidth!: number;
  _compactFiles!: boolean;
  _pickerPress!: { bounds: any; suppressOpen: boolean } | null;
  _dragCandidate!: { key: string; startX: number } | null;
  _dragActive!: { key: string; targetKey: string | null; after: boolean } | null;
  _lastDragCommitAt!: number;
  _wheelIdx!: number;
  _lastWheelOffsetX!: number;
  _lastWheelDir!: number;
  _lastStepTargetIdx!: number;
  _lastStripWidth!: number;
  _availSlotWidth!: number;
  _lastOverflowSig!: string;
  _cancelWheelRefresh!: (() => void) | null;
  _computeOverflowMetrics!:
    | (() => {
        contW: number;
        viewW: number;
        availW: number;
        boundViewW: number;
        offX: number;
        bounds: Array<{ left: number; right: number }>;
        overflowing: boolean;
        showStepCtrls: boolean;
        showScrollbar: boolean;
        canScrollLeft: boolean;
        canScrollRight: boolean;
        estHidden: number;
        sig: string;
      })
    | null;

  init(_props: Record<string, any> | undefined, cx: AsyncContext): void {
    this._scope = createViewScope(this, cx, { modName: "keep-subtabs" });
    this.scroll = ScrollHandle.new();
    this.fileScroll = ScrollHandle.new();
    this._lastTabId = "";
    this._lastActiveKey = "";
    this._hoveredChildAddr = null;
    this._childWidths = {};
    this._fileTabWidths = {};
    this._barWidth = -1;
    this._mainAnchorWidth = 68;
    this._fileViewCtrlsWidth = 108;
    this._compactFiles = false;
    this._pickerPress = null;
    this._dragCandidate = null;
    this._dragActive = null;
    this._lastDragCommitAt = 0;
    this._wheelIdx = 0;
    this._lastWheelOffsetX = -1;
    this._lastWheelDir = 0;
    this._lastStepTargetIdx = -1;
    this._lastStripWidth = -1;
    this._availSlotWidth = -1;
    this._lastOverflowSig = "";
    this._cancelWheelRefresh = null;
    this._computeOverflowMetrics = null;
  }

  close(): void {
    this._cancelWheelRefresh?.();
    this._cancelWheelRefresh = null;
    this._computeOverflowMetrics = null;
    this._scope?.close();
    this._scope = null;
    this.scroll?.release();
    this.scroll = null;
    this.fileScroll?.release();
    this.fileScroll = null;
    this._hoveredChildAddr = null;
    this._childWidths = {};
    this._fileTabWidths = {};
    this._availSlotWidth = -1;
    this._pickerPress = null;
    this._dragCandidate = null;
    this._dragActive = null;
  }

  render(_cx: Context): Element {
    return withFrameSnapshot(() => {
      const c = C();
      const st = getState();
      if (isProjectHomeOpen(st)) {
        this._hoveredChildAddr = null;
        this._childWidths = {};
        setQaScopeMeta(this._scope, { visible: false });
        return div().id("keep-subtabs-empty").w_full().h(0);
      }
      const f = focused();
      const allSpaces = spaces();
      const { tab } = resolveFocusedTab(f, allSpaces);
      if (!tab) {
        this._hoveredChildAddr = null;
        this._childWidths = {};
        setQaScopeMeta(this._scope, { visible: false });
        return div().id("keep-subtabs-empty").w_full().h(0);
      }

      const view = getSessionView(tab.id, st);
      const children: SubtabChild[] = applySubtabOrder(tab.id, resolveSubtabChildren(tab.id, st));
      const shownAddr = typeof f?.shown === "string" && f.shown ? f.shown : null;
      const fileStage = getThreadFileStage(tab.id);
      const openFiles = fileStage.files;
      const hasFiles = openFiles.length > 0;
      const effStageMode = hasFiles ? fileStage.mode : "terminal_full";
      const effAxis = fileStage.splitAxis === "col" ? "col" : "row";
      const showRightFileZone = effStageMode === "terminal_full" && hasFiles;
      const needsSubtabs =
        effStageMode !== "file_full" &&
        (children.length > 0 ||
          Boolean(shownAddr) ||
          (effModeNeedsRow(effStageMode, effAxis) && hasFiles) ||
          showRightFileZone);
      if (!needsSubtabs) {
        this._hoveredChildAddr = null;
        this._childWidths = {};
        this._fileTabWidths = {};
        this._dragCandidate = null;
        this._dragActive = null;
        setQaScopeMeta(this._scope, { visible: false });
        return div().id("keep-subtabs-empty").w_full().h(0);
      }
      setQaScopeMeta(this._scope, { visible: true });

      function effModeNeedsRow(m: string, ax: string): boolean {
        return m === "split" && ax === "row";
      }

      if (tab.id !== this._lastTabId) {
        this._lastTabId = tab.id;
        this._hoveredChildAddr = null;
        this._childWidths = {};
        this._fileTabWidths = {};
        this._dragCandidate = null;
        this._dragActive = null;
      } else {
        const liveSet = new Set(children.map((ch) => ch.address));
        if (this._hoveredChildAddr && !liveSet.has(this._hoveredChildAddr)) {
          this._hoveredChildAddr = null;
        }
        for (const addr of Object.keys(this._childWidths)) {
          if (!liveSet.has(addr)) delete this._childWidths[addr];
        }
        const liveFiles = new Set(openFiles.map((ft) => fileTabKey(ft.path, ft.machine)));
        for (const fk of Object.keys(this._fileTabWidths)) {
          if (!liveFiles.has(fk)) delete this._fileTabWidths[fk];
        }
      }

      const focusIsTerminal = !(hasFiles && effStageMode !== "terminal_full" && fileStage.focus === "files");

      const activeChildIdx = shownAddr ? children.findIndex((child) => child.address === shownAddr) : -1;
      const activeKey = `${tab.id}::${shownAddr || ""}:${activeChildIdx}`;
      let pendingAutoScrollOffX: number | null = null;
      if (activeKey !== this._lastActiveKey) {
        this._lastActiveKey = activeKey;
        this._wheelIdx = Math.max(activeChildIdx, 0);
        this._lastWheelOffsetX = -1;
        this._lastWheelDir = 0;
        this._lastStepTargetIdx = -1;
        if (activeChildIdx >= 0) {
          pendingAutoScrollOffX = Number(this.scroll?.offset()?.x) || 0;
          this.scroll?.scroll_to_item(activeChildIdx);
        }
      }
      const totalItems = children.length;

      const mainActive = !shownAddr;
      const ownStatus = view?.ownStatus || "idle";
      const allPanes = typeof panes === "function" ? panes() : [];
      const parentPane =
        allPanes.find((p) => p?.tab === tab.id && p.terminal && p.branch) ||
        allPanes.find((p) => p?.tab === tab.id && p.branch) ||
        null;
      const parentBranch =
        parentPane?.branch ||
        (view as Record<string, any> | null)?.branch ||
        (view as Record<string, any> | null)?.git?.branch ||
        (tab as Record<string, any> | null)?.branch ||
        null;

      const computeOverflowMetrics = (overrideContW?: number) => {
        const rawContW = Number(this.scroll?.content_size()?.width) || 0;
        const viewW = Number(this.scroll?.viewport_size()?.width) || 0;
        const availW = this._availSlotWidth > 0 ? this._availSlotWidth : viewW;
        const boundViewW = viewW > 0 ? viewW : availW;
        const offX = Number(this.scroll?.offset()?.x) || 0;
        let measuredTotalW = 0;
        let allMeasured = totalItems > 0;
        for (const ch of children) {
          const w = this._childWidths[ch.address];
          if (typeof w === "number" && w > 0) {
            measuredTotalW += w;
          } else {
            allMeasured = false;
          }
        }
        const contW = allMeasured ? measuredTotalW : Math.max(rawContW, overrideContW || 0);
        const fallbackAvgW = totalItems > 0 && contW > 0 ? contW / totalItems : 0;
        const bounds: Array<{ left: number; right: number }> = [];
        let cursorX = 0;
        for (const ch of children) {
          const w = this._childWidths[ch.address] > 0 ? this._childWidths[ch.address] : fallbackAvgW;
          bounds.push({ left: cursorX, right: cursorX + w });
          cursorX += w;
        }
        const showStepCtrls = contW > availW + 1 && availW > 0 && totalItems > 1;
        const showScrollbar = !showStepCtrls && contW > availW + 1 && availW > 0 && totalItems === 1;
        const overflowing = showStepCtrls || showScrollbar;
        const canScrollLeft = overflowing && offX > 1;
        const canScrollRight = overflowing && offX + boundViewW < contW - 1;
        let estHidden = 0;
        if (overflowing) {
          if (allMeasured) {
            estHidden = bounds.filter((b) => b.right > offX + boundViewW + 2 || b.left < offX - 2).length;
            if (estHidden === 0) estHidden = 1;
          } else if (boundViewW > 0 && contW > 0) {
            estHidden = Math.max(1, totalItems - Math.max(1, Math.floor((boundViewW / contW) * totalItems)));
          }
        }
        const sig = `${showStepCtrls ? 1 : 0}:${showScrollbar ? 1 : 0}:${estHidden}:${canScrollLeft ? 1 : 0}:${canScrollRight ? 1 : 0}`;
        return {
          contW,
          viewW,
          availW,
          boundViewW,
          offX,
          bounds,
          overflowing,
          showStepCtrls,
          showScrollbar,
          canScrollLeft,
          canScrollRight,
          estHidden,
          sig,
        };
      };

      this._computeOverflowMetrics = computeOverflowMetrics;
      const ov = computeOverflowMetrics();
      this._lastOverflowSig = ov.sig;
      if (!ov.overflowing && ov.offX > 1 && totalItems > 0) {
        this.scroll?.scroll_to_item(0);
      }

      const POST_SCROLL_DELAYS_MS = [16, 32, 64, 128, 256, 512] as const;
      const schedulePostScrollRefresh = (
        baselineOffX: number,
        attemptIdx = 0,
        settleOnStop = false,
        seenMovement = false
      ): void => {
        if (!this._scope || attemptIdx >= POST_SCROLL_DELAYS_MS.length) return;
        this._cancelWheelRefresh?.();
        this._cancelWheelRefresh = this._scope.after(POST_SCROLL_DELAYS_MS[attemptIdx], () => {
          this._cancelWheelRefresh = null;
          const nextM = this._computeOverflowMetrics?.();
          if (!nextM) return;
          const sigChanged = nextM.sig !== this._lastOverflowSig;
          if (sigChanged) {
            this._lastOverflowSig = nextM.sig;
            this._scope?.notify();
          }
          const offsetMoved = Math.abs(nextM.offX - baselineOffX) > 0.5;
          const hasMoved = seenMovement || offsetMoved;
          const shouldContinue = settleOnStop ? !hasMoved || offsetMoved : !offsetMoved;
          if (shouldContinue && attemptIdx + 1 < POST_SCROLL_DELAYS_MS.length) {
            schedulePostScrollRefresh(nextM.offX, attemptIdx + 1, settleOnStop, hasMoved);
          }
        });
      };

      if (pendingAutoScrollOffX !== null && (ov.overflowing || totalItems > 1)) {
        schedulePostScrollRefresh(pendingAutoScrollOffX);
      }

      const stepScroll = (dir: number, cxNotify?: Context | null): void => {
        if (!this.scroll || totalItems <= 1) return;
        const m = computeOverflowMetrics();
        if (m.contW > 0 && m.contW <= m.availW + 1) return;
        let nextIdx: number;
        if (m.contW > m.boundViewW + 1 && m.boundViewW > 0) {
          if (dir > 0) {
            let firstClipped = m.bounds.findIndex((b) => b.right > m.offX + m.boundViewW + 2);
            if (firstClipped < 0) firstClipped = totalItems - 1;
            nextIdx =
              this._lastWheelDir === 1 && m.offX === this._lastWheelOffsetX && this._lastStepTargetIdx >= 0
                ? Math.min(totalItems - 1, Math.max(firstClipped, this._lastStepTargetIdx + 1))
                : firstClipped;
          } else {
            let lastClipped = -1;
            for (let i = totalItems - 1; i >= 0; i--) {
              if (m.bounds[i].left < m.offX - 2) {
                lastClipped = i;
                break;
              }
            }
            if (lastClipped < 0) lastClipped = 0;
            nextIdx =
              this._lastWheelDir === -1 && m.offX === this._lastWheelOffsetX && this._lastStepTargetIdx >= 0
                ? Math.max(0, Math.min(lastClipped, this._lastStepTargetIdx - 1))
                : lastClipped;
          }
        } else {
          nextIdx = Math.max(0, Math.min(totalItems - 1, (this._wheelIdx ?? Math.max(0, activeChildIdx)) + dir));
        }
        this._lastWheelOffsetX = m.offX;
        this._lastWheelDir = dir;
        this._lastStepTargetIdx = nextIdx;
        this._wheelIdx = nextIdx;
        this.scroll.scroll_to_item(nextIdx);
        cxNotify?.notify?.();
        schedulePostScrollRefresh(m.offX);
      };

      const notifyIfOverflowChanged = (szWidth: number | null, c2: Context): void => {
        const zoom = Number(hostSettings?.()?.zoom) || 1;
        const nextM = computeOverflowMetrics();
        const widthChanged = szWidth != null && Math.abs(szWidth / zoom - this._lastStripWidth) > 0.5;
        if (szWidth != null && widthChanged) {
          this._lastStripWidth = szWidth / zoom;
        }
        if (widthChanged || nextM.sig !== this._lastOverflowSig) {
          this._lastOverflowSig = nextM.sig;
          c2?.notify?.();
        }
      };

      const onSlotSize = (sz: Size, c2: Context): void => {
        if (!sz || sz.width <= 0) return;
        const zoom = Number(hostSettings?.()?.zoom) || 1;
        const slotLogW = sz.width / zoom;
        const slotChanged = Math.abs(slotLogW - this._availSlotWidth) > 0.5;
        if (slotChanged) {
          this._availSlotWidth = slotLogW;
        }
        const nextM = computeOverflowMetrics();
        if (slotChanged || nextM.sig !== this._lastOverflowSig) {
          this._lastOverflowSig = nextM.sig;
          c2?.notify?.();
        }
      };

      const onStripSize = (sz: Size, c2: Context): void => {
        if (!sz || sz.width <= 0) return;
        notifyIfOverflowChanged(sz.width, c2);
      };

      const shouldCompactFiles = (): boolean => {
        if (!showRightFileZone || this._barWidth <= 0) return false;
        let sessChildrenW = 0;
        for (const ch of children) sessChildrenW += this._childWidths[ch.address] || 110;
        const sessNaturalW = this._mainAnchorWidth + (children.length > 0 ? 13 + sessChildrenW : 0) + 16;
        let filesNaturalW = 0;
        for (const ft of openFiles) {
          filesNaturalW += this._fileTabWidths[fileTabKey(ft.path, ft.machine)] || 124;
        }
        const fileZoneNaturalW = 17 + filesNaturalW + Math.max(96, this._fileViewCtrlsWidth) + 12;
        const total = sessNaturalW + fileZoneNaturalW;
        return this._compactFiles ? total > this._barWidth - 28 : total > this._barWidth - 8;
      };
      const compactFiles = shouldCompactFiles();
      this._compactFiles = compactFiles;

      const onMainClick = () => {
        if (hasFiles) setFileStageFocus(tab.id, "terminal");
        showSubAgent(tab.id, null);
      };
      const mainAnchor = zedTab(
        h_flex()
          .h_full()
          .px(9)
          .gap(6)
          .flex_none()
          .items_center()
          .bg(mainActive ? c.raised : c.chrome)
          .border_b(2)
          .border_color(mainActive ? (focusIsTerminal ? c.accent : c.borderStrong) : TRANSPARENT)
          .hover((sh) => {
            if (!mainActive) sh.bg(c.hover);
          })
          .on_size_change((sz: Size) => {
            if (!sz || sz.width <= 0) return;
            const zoom = Number(hostSettings?.()?.zoom) || 1;
            this._mainAnchorWidth = sz.width / zoom;
          })
          .child(statusDot(c, ownStatus))
          .child(
            flexTruncateText(t("subtabs.parentTab"), {
              size: UI.fsMeta,
              weight: mainActive ? "semibold" : "medium",
              color: mainActive ? c.fg : c.muted,
              flex: false,
              maxW: 120,
            })
          ),
        {
          id: "subtab-main",
          label: t("subtabs.parentTab"),
          selected: mainActive,
          onClick: onMainClick,
        }
      );

      const activeFileEntry =
        openFiles.find(
          (ft) => ft.path === fileStage.activePath && (ft.machine ?? null) === (fileStage.activeMachine ?? null)
        ) ||
        openFiles[0] ||
        null;

      const rightFileZoneEl =
        showRightFileZone && activeFileEntry
          ? h_flex()
              .id("subtabs-file-zone")
              .flex_none()
              .h_full()
              .items_center()
              .gap(4)
              .child(div().id("subtabs-file-zone-divider").flex_none().w(1).h(18).mx(4).bg(c.borderStrong))
              .when(compactFiles, (el) => {
                const ext = fileExtensionOf(activeFileEntry.name);
                const ec = fileExtensionColor(c, ext);
                const extra = openFiles.length > 1 ? ` (+${openFiles.length - 1})` : "";
                const onCompactPicker = (_ev: any, c2: any) => {
                  const press = this._pickerPress || { bounds: null, suppressOpen: false };
                  this._pickerPress = null;
                  if (press.suppressOpen) return;
                  toggleAnchoredPopup({
                    triggerId: "st-compact-file-picker",
                    pressState: press,
                    mod: "keep-file-picker",
                    props: { tabId: tab.id, mode: "stage" },
                    width: 280,
                    align: "right",
                  });
                  c2?.notify?.();
                };
                return el.child(
                  zedInteractive(
                    h_flex()
                      .h(24)
                      .px(8)
                      .gap(5)
                      .flex_none()
                      .items_center()
                      .bg(c.raised)
                      .tooltip(t("files.openFilesSwitch"))
                      .hover((sh) => sh.bg(c.hover))
                      .child(
                        div()
                          .flex_none()
                          .text_size(Math.max(8.5, UI.fsMeta - 1))
                          .font_semibold()
                          .text_color(ec)
                          .child(ext)
                      )
                      .child(
                        div()
                          .flex_none()
                          .text_size(UI.fsMeta)
                          .font_medium()
                          .text_color(c.fg)
                          .child(`${activeFileEntry.name}${extra}`)
                      )
                      .child(svg(I("chevron-down")).w(11).h(11).flex_none().text_color(c.dim)),
                    {
                      id: "st-compact-file-picker",
                      role: "button",
                      label: `${activeFileEntry.name}${extra}`,
                      onMouseDownLeft: (ev) => {
                        this._pickerPress = capturePopupTriggerPress("st-compact-file-picker", ev);
                      },
                      onClick: onCompactPicker,
                    }
                  )
                );
              })
              .when(!compactFiles, (el) =>
                el.child(
                  zedScrollRegion(
                    h_flex()
                      .flex_none()
                      .h_full()
                      .gap(1)
                      .items_center()
                      .children(
                        openFiles.map((ft, fIdx) => {
                          const fk = fileTabKey(ft.path, ft.machine);
                          const ext = fileExtensionOf(ft.name);
                          const ec = fileExtensionColor(c, ext);
                          const ftId = `st-filetab-${fIdx}`;
                          const onFtMiddle = (_ev: any, c2: any) => {
                            closeFileTab(tab.id, ft.path, ft.machine);
                            c2?.notify?.();
                          };
                          const onFtClick = (ev: any, c2: any) => {
                            if (ev?.click_count >= 2 && ft.preview) {
                              pinFileTab(tab.id, ft.path, ft.machine);
                            } else {
                              activateFileTab(tab.id, ft.path, ft.machine, { ensureVisible: true, focusFiles: true });
                            }
                            c2?.notify?.();
                          };
                          return zedTab(
                            h_flex()
                              .h_full()
                              .flex_none()
                              .pl(8)
                              .pr(5)
                              .gap(5)
                              .items_center()
                              .bg(c.chrome)
                              .hover((sh) => sh.bg(c.hover))
                              .on_size_change((sz: Size, c2: Context) => {
                                if (!sz || sz.width <= 0) return;
                                const zoom = Number(hostSettings?.()?.zoom) || 1;
                                const wLog = sz.width / zoom;
                                if (Math.abs(wLog - (this._fileTabWidths[fk] ?? -1)) > 0.5) {
                                  this._fileTabWidths[fk] = wLog;
                                  if (shouldCompactFiles() !== this._compactFiles) c2.notify();
                                }
                              })
                              .child(
                                div()
                                  .flex_none()
                                  .text_size(Math.max(8.5, UI.fsMeta - 1))
                                  .font_semibold()
                                  .text_color(ec)
                                  .child(ext)
                              )
                              .child(
                                flexTruncateText(ft.name, {
                                  size: UI.fsMeta,
                                  weight: "medium",
                                  color: c.muted,
                                  flex: false,
                                  maxW: 136,
                                  childEl: div()
                                    .when(ft.preview, (el2) => el2.italic())
                                    .text_size(UI.fsMeta)
                                    .font_medium()
                                    .text_color(c.muted)
                                    .truncate()
                                    .child(ft.name),
                                })
                              )
                              .child(
                                zedIconBtn(c, {
                                  id: `st-filetab-close-${fIdx}`,
                                  icon: "x",
                                  tip: t("common.close"),
                                  size: 16,
                                  iconSize: 10,
                                  quiet: true,
                                  onMouseDown: (_e, c2) => c2.stop_propagation(),
                                  onClick: (_e, c2) => {
                                    c2.stop_propagation();
                                    closeFileTab(tab.id, ft.path, ft.machine);
                                    c2.notify();
                                  },
                                })
                              ),
                            {
                              id: ftId,
                              label: ft.name,
                              onClick: onFtClick,
                              onDoubleClick: (_ev, c2) => onFtClick({ click_count: 2 }, c2),
                              onMiddleClick: onFtMiddle,
                            }
                          );
                        })
                      ),
                    "st-filetabs-strip",
                    this.fileScroll,
                    { qaId: "subtabs-file-scroll", trackScroll: true }
                  )
                )
              )
              .child(
                h_flex()
                  .id("st-file-view-ctrls")
                  .flex_none()
                  .gap(2)
                  .items_center()
                  .on_size_change((sz: Size) => {
                    if (!sz || sz.width <= 0 || this._compactFiles) return;
                    const zoom = Number(hostSettings?.()?.zoom) || 1;
                    this._fileViewCtrlsWidth = sz.width / zoom;
                  })
                  .child(
                    zedBtn(c, {
                      id: "st-file-mode-split",
                      icon: effAxis === "col" ? "panel-bottom" : "panel-right",
                      label: compactFiles ? undefined : t("files.splitView"),
                      tooltip: t("files.splitView"),
                      size: "xs",
                      variant: "ghost",
                      onClick: (_ev, c2) => {
                        setFileStageMode(tab.id, "split");
                        c2.notify();
                      },
                    })
                  )
                  .child(
                    zedBtn(c, {
                      id: "st-file-mode-full",
                      icon: "arrow-up-right",
                      label: compactFiles ? undefined : t("files.fullView"),
                      tooltip: t("files.fullView"),
                      size: "xs",
                      variant: "ghost",
                      onClick: (_ev, c2) => {
                        setFileStageMode(tab.id, "file_full");
                        c2.notify();
                      },
                    })
                  )
              )
          : null;

      return h_flex()
        .id("keep-subtabs-bar")
        .size_full()
        .px(8)
        .gap(0)
        .items_center()
        .bg(c.chrome)
        .on_size_change((sz: Size, c2: Context) => {
          if (!sz || sz.width <= 0) return;
          const zoom = Number(hostSettings?.()?.zoom) || 1;
          const nextW = sz.width / zoom;
          if (Math.abs(nextW - this._barWidth) > 1) {
            this._barWidth = nextW;
            c2.notify();
          }
        })
        .child(mainAnchor)
        .when(children.length > 0, (el) =>
          el.child(div().id("subtabs-anchor-divider").flex_none().w(1).h(16).mx(6).bg(c.borderStrong))
        )
        .child(
          zedInteractive(h_flex().flex_1().min_w(0).h_full().items_center().on_size_change(onSlotSize), {
            id: "keep-subtabs-strip-slot",
            role: "region",
            label: "Subtabs strip",
            cursorPointer: false,
            onHover: (isOver, c2) => {
              if (isOver) notifyIfOverflowChanged(null, c2);
            },
          })
            .child(
              zedReorderStrip(
                (ov.showScrollbar ? h_flex().overflow_x_scrollbar() : h_flex().overflow_x_scroll())
                  .flex_1()
                  .min_w(0)
                  .h_full()
                  .gap(0)
                  .items_center()
                  .on_size_change(onStripSize),
                {
                  id: "keep-subtabs-strip",
                  qaId: "subtabs-scroll",
                  items: children.map((ch) => ({ key: ch.address, label: String(ch.name || ch.agent || ch.address) })),
                  scrollHandle: this.scroll,
                  trackScroll: true,
                  onReorder: (fromKey, toKey, after, c2) => {
                    reorderSubtabs(
                      tab.id,
                      children.map((ch) => ch.address),
                      fromKey,
                      toKey,
                      after
                    );
                    c2?.notify?.();
                  },
                  onWindowMouseMove: (ev, c2) => {
                    if (!this._dragCandidate && !this._dragActive) return;
                    if (ev.pressed_button !== "left") {
                      this._dragCandidate = null;
                      if (this._dragActive) {
                        this._dragActive = null;
                        c2.notify();
                      }
                      return;
                    }
                    if (this._dragCandidate && !this._dragActive) {
                      if (Math.abs(ev.position.x - this._dragCandidate.startX) < 6) return;
                      this._dragActive = { key: this._dragCandidate.key, targetKey: null, after: false };
                    }
                    if (this._dragActive && children.length > 1) {
                      const offX = Number(this.scroll?.offset()?.x) || 0;
                      const relX = ev.local_position.x + offX;
                      const dragIdx = children.findIndex((ch) => ch.address === this._dragActive!.key);
                      let cursor = 0;
                      let nextTarget: string | null = null;
                      let nextAfter = false;
                      for (let idx = 0; idx < children.length; idx++) {
                        const ch = children[idx];
                        const w = this._childWidths[ch.address] || 110;
                        if (relX <= cursor + w || idx === children.length - 1) {
                          if (ch.address !== this._dragActive.key) {
                            nextTarget = ch.address;
                            if (dragIdx >= 0 && idx === dragIdx + 1) {
                              nextAfter = relX > cursor + Math.min(w * 0.35, 36);
                            } else if (dragIdx >= 0 && idx === dragIdx - 1) {
                              nextAfter = relX >= cursor + w - Math.min(w * 0.35, 36);
                            } else {
                              nextAfter = relX > cursor + w / 2;
                            }
                          }
                          break;
                        }
                        cursor += w;
                      }
                      if (this._dragActive.targetKey !== nextTarget || this._dragActive.after !== nextAfter) {
                        this._dragActive = { ...this._dragActive, targetKey: nextTarget, after: nextAfter };
                        c2.notify();
                      }
                    }
                  },
                  onWindowMouseUp: (_ev, c2) => {
                    const active = this._dragActive;
                    this._dragCandidate = null;
                    this._dragActive = null;
                    if (active) {
                      this._lastDragCommitAt = Date.now();
                      if (active.targetKey && active.targetKey !== active.key) {
                        reorderSubtabs(
                          tab.id,
                          children.map((ch) => ch.address),
                          active.key,
                          active.targetKey,
                          active.after
                        );
                      }
                    }
                    c2.notify();
                  },
                  onScrollWheel: (ev, c2) => {
                    if (!this.scroll || totalItems <= 0) return;
                    const dx = Number(ev?.delta?.x) || 0;
                    const dy = Number(ev?.delta?.y) || 0;
                    const ldx = Number(ev?.delta_lines?.x) || 0;
                    const ldy = Number(ev?.delta_lines?.y) || 0;
                    const primary = Math.abs(dy) >= Math.abs(dx) ? (dy !== 0 ? dy : ldy) : dx !== 0 ? dx : ldx;
                    if (!primary) return;
                    const m = computeOverflowMetrics();
                    if (Math.abs(dx) > Math.abs(dy) && m.contW > 0) {
                      if (m.overflowing) schedulePostScrollRefresh(m.offX, 0, true);
                      return;
                    }
                    if (totalItems <= 1) return;
                    stepScroll(primary < 0 ? 1 : -1, c2);
                  },
                }
              ).children(
                children.map((child, idx) => {
                  const isCrossProj = Boolean(child.isCrossProject);
                  const isCrossWt = Boolean(child.isCrossWorktree);
                  const rawCtx = isCrossProj
                    ? child.projectName || t("subtabs.crossProjectTag")
                    : isCrossWt
                      ? child.branch || t("subtabs.crossWorktreeTag")
                      : child.branch && child.branch !== parentBranch
                        ? child.branch
                        : null;
                  const label = child.name || child.agent || child.address;
                  const contextText = rawCtx && rawCtx !== label ? rawCtx : null;
                  const active = shownAddr === child.address;
                  const hovered = this._hoveredChildAddr === child.address;
                  const dragLeft = this._dragActive?.targetKey === child.address && !this._dragActive.after;
                  const dragRight = this._dragActive?.targetKey === child.address && this._dragActive.after;
                  const draggingSelf = this._dragActive?.key === child.address;

                  return div()
                    .id(`subtab-slot-${tab.id}::${child.address}`)
                    .flex_none()
                    .h_full()
                    .on_size_change((sz, c2) => {
                      if (!sz || sz.width <= 0) return;
                      const zoom = Number(hostSettings?.()?.zoom) || 1;
                      const wLog = sz.width / zoom;
                      if (Math.abs(wLog - (this._childWidths[child.address] ?? -1)) > 0.5) {
                        this._childWidths[child.address] = wLog;
                        notifyIfOverflowChanged(null, c2);
                      }
                    })
                    .child(
                      (() => {
                        const childTabId = `subtab-child-${idx}`;
                        const onChildHover = (isOver: boolean, c2: any) => {
                          if (isOver) {
                            if (this._hoveredChildAddr !== child.address) {
                              this._hoveredChildAddr = child.address;
                              c2?.notify?.();
                            }
                          } else if (this._hoveredChildAddr === child.address) {
                            this._hoveredChildAddr = null;
                            c2?.notify?.();
                          }
                        };
                        const onChildClick = () => {
                          if (Date.now() - this._lastDragCommitAt < 120) return;
                          if (hasFiles) setFileStageFocus(tab.id, "terminal");
                          showSubAgent(tab.id, child.address);
                        };
                        return zedTab(
                          h_flex()
                            .h_full()
                            .px(10)
                            .gap(0)
                            .flex_none()
                            .items_center()
                            .bg(active ? c.raised : c.chrome)
                            .when(draggingSelf, (el) => el.opacity(0.5))
                            .border_b(2)
                            .border_color(active ? (focusIsTerminal ? c.accent : c.borderStrong) : TRANSPARENT)
                            .when(dragLeft, (el) => el.border_l(2).border_color(c.accent))
                            .when(dragRight, (el) => el.border_r(2).border_color(c.accent))
                            .hover((sh) => {
                              if (!active) sh.bg(c.hover);
                            })
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .flex_none()
                                .child(statusDot(c, child.status))
                                .child(
                                  flexTruncateText(label, {
                                    size: UI.fsMeta,
                                    weight: active ? "semibold" : "medium",
                                    color: active ? c.fg : c.muted,
                                    flex: false,
                                    maxW: 138,
                                  })
                                )
                                .when(Boolean(contextText), (el) =>
                                  el.child(
                                    h_flex()
                                      .gap(3)
                                      .items_center()
                                      .flex_none()
                                      .child(
                                        svg(I("git-branch"))
                                          .w(11)
                                          .h(11)
                                          .flex_none()
                                          .text_color(active ? c.muted : c.dim)
                                      )
                                      .child(
                                        flexTruncateText(contextText!, {
                                          size: UI.fsMeta,
                                          weight: "normal",
                                          color: active ? c.muted : c.dim,
                                          flex: false,
                                          maxW: 96,
                                        })
                                      )
                                  )
                                )
                            )
                            .child(
                              zedInteractive(
                                div()
                                  .flex_none()
                                  .min_w(0)
                                  .h(18)
                                  .w(hovered ? 44 : 0)
                                  .opacity(hovered ? 1 : 0)
                                  .overflow_hidden()
                                  .spring("width", { response: 150, damping: 1 })
                                  .transition("opacity", { duration: 110, easing: "ease-out" })
                                  .child(
                                    h_flex()
                                      .id(`subtab-actions-${idx}`)
                                      .w(44)
                                      .h(18)
                                      .pl(6)
                                      .flex_none()
                                      .items_center()
                                      .justify_end()
                                      .gap(2)
                                      .child(
                                        zedHoverGroup(`subtab-child-${idx}`, () =>
                                          zedIconBtn(c, {
                                            id: `subtab-detach-${idx}`,
                                            icon: "arrow-up-right",
                                            tip: t("subtabs.detachTip"),
                                            size: 18,
                                            iconSize: 11,
                                            onClick: () => {
                                              if (this._hoveredChildAddr === child.address) {
                                                detachChild(tab.id, child.address);
                                              }
                                            },
                                          })
                                        )
                                      )
                                      .child(
                                        zedHoverGroup(`subtab-child-${idx}`, () =>
                                          zedIconBtn(c, {
                                            id: `subtab-kill-${idx}`,
                                            icon: "x",
                                            tip: t("subtabs.killTip"),
                                            size: 18,
                                            iconSize: 11,
                                            confirmRequired: true,
                                            onClick: () => {
                                              if (this._hoveredChildAddr === child.address) {
                                                killChild(tab.id, child.address);
                                              }
                                            },
                                          })
                                        )
                                      )
                                  ),
                                {
                                  id: `subtab-actions-reveal-${child.address}`,
                                  role: "region",
                                  label: "Subtab actions",
                                  cursorPointer: false,
                                  stopProp: true,
                                }
                              )
                            ),
                          {
                            id: childTabId,
                            label,
                            selected: active,
                            onHover: onChildHover,
                            onMouseDownLeft: (ev) => {
                              this._dragCandidate = { key: child.address, startX: ev.position.x };
                            },
                            onClick: onChildClick,
                          }
                        );
                      })()
                    );
                })
              )
            )
            .when(ov.showStepCtrls, (el) =>
              el.child(
                h_flex()
                  .id("subtabs-overflow-ctrls")
                  .flex_none()
                  .h_full()
                  .items_center()
                  .gap(2)
                  .child(div().id("subtabs-overflow-divider").flex_none().w(1).h(18).mx(4).bg(c.border))
                  .when(ov.estHidden > 0, (e2) =>
                    e2.child(
                      zedPill(c, {
                        id: "subtabs-overflow-count",
                        label: `+${ov.estHidden}`,
                        size: "xs",
                        fontWeight: "semibold",
                      })
                    )
                  )
                  .child(
                    zedIconBtn(c, {
                      id: "subtabs-scroll-left",
                      icon: "chevron-left",
                      tip: t("subtabs.scrollLeftTip"),
                      size: 20,
                      iconSize: 12,
                      quiet: !ov.canScrollLeft,
                      disabled: !ov.canScrollLeft,
                      onClick: (_ev, c2) => {
                        if (computeOverflowMetrics().canScrollLeft) stepScroll(-1, c2);
                        else notifyIfOverflowChanged(null, c2);
                      },
                    })
                  )
                  .child(
                    zedIconBtn(c, {
                      id: "subtabs-scroll-right",
                      icon: "chevron-right",
                      tip: t("subtabs.scrollRightTip"),
                      size: 20,
                      iconSize: 12,
                      quiet: !ov.canScrollRight,
                      disabled: !ov.canScrollRight,
                      onClick: (_ev, c2) => {
                        if (computeOverflowMetrics().canScrollRight) stepScroll(1, c2);
                        else notifyIfOverflowChanged(null, c2);
                      },
                    })
                  )
              )
            )
        )
        .when(Boolean(rightFileZoneEl), (el) => el.child(rightFileZoneEl!));
    }, this._scope);
  }
}
