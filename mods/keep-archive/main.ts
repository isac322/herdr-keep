import { View, div, svg } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import { h_flex, InputState, ScrollHandle, v_flex } from "gpui-base";
import { props, spaces } from "herdr";
import {
  archiveThread,
  bindPopupEscapeKey,
  C,
  createViewScope,
  deleteThread,
  flexTruncateText,
  formatHostLabel,
  formatRelativeAge,
  getMachineHealth,
  getSettings,
  getState,
  getUnifiedProjects,
  I,
  isKeepLayoutActive,
  isTabPendingDeletion,
  locKey,
  normalizeKey,
  onInputChange,
  renderKeepLayoutRequiredDialog,
  resolveEffectiveProject,
  safeCloseOverlay,
  setQaScopeMeta,
  statMachinePath,
  t,
  trackInputFocus,
  UI,
  unarchiveThread,
  withFrameSnapshot,
  zedBtn,
  zedDialogFrame,
  zedDlgFoot,
  zedDlgHead,
  zedInputBar,
  zedIconBtn,
  zedInteractive,
  zedListRow,
  zedParentScope,
  zedPill,
  zedScrollRegion,
  zedSeg,
} from "../../src/keep_core.ts";
import type { SessionView, ThemePalette, ViewScope } from "../../src/keep_types.ts";

type SortMode = "recent" | "project";
type ArchiveRow = {
  id: string;
  title: string;
  project: string;
  projectKey: string;
  machine: string | null;
  archivedAt: number | null | undefined;
  worktree: { key: string; path: string; machine: string | null } | null;
};

function isArchived(session: SessionView): boolean {
  return (session.shelf === "archived" || session.archivedAt != null) && !isTabPendingDeletion(session.id);
}

function archiveRows(): ArchiveRow[] {
  const st = getState();
  const sessions = Object.values(st.sessions).filter(isArchived);
  if (!sessions.length) return [];

  const allSpaces = spaces();
  const settings = getSettings();
  const projects = getUnifiedProjects(st, allSpaces, settings);
  const bySpace = new Map(allSpaces.map((space) => [space.id, space]));
  const projectBySpace = new Map(projects.flatMap((p) => p.spaceIds.map((id) => [id, p] as const)));
  const projectByPath = new Map(
    projects.flatMap((p) => p.bindings.map((b) => [locKey(b.machine, b.folder), p] as const))
  );
  return sessions.map((m) => {
    const space = bySpace.get(m.spaceId);
    const slash = m.id.indexOf("/");
    const machine = m.snapshot?.machine ?? m.machine ?? space?.machine ?? (slash > 0 ? m.id.slice(0, slash) : null);
    const cwd = m.snapshot?.cwd || space?.folder || "";
    const git = st.gitCache[locKey(machine, cwd)] ?? (machine == null ? st.gitCache[cwd] : null);
    const fallback =
      cwd || space
        ? resolveEffectiveProject(
            space ?? { id: m.spaceId, machine, folder: cwd },
            git,
            settings.sidebarProjectGroupingMode
          )
        : null;
    const project =
      projectBySpace.get(m.spaceId) ??
      projectByPath.get(locKey(machine, fallback?.folder)) ??
      projectByPath.get(locKey(machine, cwd));
    const worktree = git?.isWorktree && git.root ? { key: locKey(machine, git.root), path: git.root, machine } : null;
    return {
      id: m.id,
      title: m.title || m.id,
      project: project?.name || (fallback && !fallback.isScratch ? fallback.name : t("archive.noProject")),
      projectKey: project?.projectId || fallback?.key || "",
      machine,
      archivedAt: m.archivedAt,
      worktree,
    };
  });
}

export default class KeepArchive extends View {
  _scope!: ViewScope | null;
  _props!: Record<string, any>;
  private overlay?: string;
  private focus!: FocusHandle;
  private search!: InputState;
  private scroll!: ScrollHandle;
  private confirmScroll: ScrollHandle | null = null;
  private sort: SortMode = "recent";
  private hoveredRow: string | null = null;
  private focusedRow: string | null = null;
  private selected = new Set<string>();
  private confirming: ArchiveRow[] | null = null;
  private busy = false;
  private toast: { text: string; ids: string[] } | null = null;
  private cancelToast: (() => void) | null = null;
  private worktrees = new Map<string, boolean | null>();
  private checkingWorktrees = false;

  private liveProps(fallback?: Record<string, unknown> | null): Record<string, any> {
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

  init(input: { overlay?: string } | undefined, cx: AsyncContext): void {
    bindPopupEscapeKey(cx);
    const p = this.liveProps(input);
    this.overlay = p.overlay;
    this._scope = createViewScope(this, cx, { modName: "keep-archive", overlay: this.overlay, autoReconnect: false });
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.search = trackInputFocus(InputState.new({ placeholder: t("archive.search") }), {
      onFocus: () => {
        this.focusedRow = null;
      },
    });
    this.scroll = ScrollHandle.new();
    onInputChange(this.search, (_ev, c2) => this.resetScroll(c2));
  }

  close(): void | Promise<void> {
    const closing = this._scope?.close();
    this._scope = null;
    this.cancelToast = null;
    this.search.release();
    this.scroll.release();
    this.confirmScroll?.release();
    this.focus.release();
    return closing;
  }

  private clearSearch(cx: Context): void {
    this.search.set_value("");
    this.search.focus();
    this.resetScroll(cx);
  }

  private resetScroll(cx: Context): void {
    this.focusedRow = null;
    this.hoveredRow = null;
    this.scroll.scroll_to_item(0);
    cx?.notify?.();
  }

  private checkWorktrees(rows: ArchiveRow[]): void {
    if (this.checkingWorktrees) return;
    const paths = new Map<string, NonNullable<ArchiveRow["worktree"]>>();
    for (const { worktree } of rows) {
      if (worktree && !this.worktrees.has(worktree.key)) paths.set(worktree.key, worktree);
    }
    if (!paths.size) return;
    this.checkingWorktrees = true;
    this._scope?.spawn(async (_cx, isClosed) => {
      try {
        for (const { key, path, machine } of paths.values()) {
          if (isClosed()) return;
          const stat = await statMachinePath(path, machine);
          if (isClosed()) return;
          // The SDK's offline fallback has no home; it is not proof the worktree was removed.
          this.worktrees.set(key, stat.home && stat.expanded && typeof stat.exists === "boolean" ? stat.exists : null);
        }
      } finally {
        this.checkingWorktrees = false;
      }
    });
  }

  private restore(rows: ArchiveRow[], cx: Context): void {
    if (this.busy) return;
    this.busy = true;
    cx?.notify?.();
    this._scope?.spawn(async (_cx, isClosed) => {
      const sessions = getState().sessions;
      const pending = rows.filter(({ id }) => sessions[id] && isArchived(sessions[id]));
      await Promise.allSettled(pending.map(async ({ id }) => unarchiveThread(id)));
      if (!isClosed()) this.finishRestore(pending, Date.now() + 15000);
    });
  }

  private finishRestore(rows: ArchiveRow[], deadline: number): void {
    const scope = this._scope;
    if (!scope) return;
    const sessions = getState().sessions;
    // Header-owned resumes project the active shelf immediately. Undo must wait
    // until that transition finishes or the resume may overwrite the re-archive.
    if (Date.now() < deadline && rows.some(({ id }) => sessions[id]?.resuming)) {
      scope.after(125, () => this.finishRestore(rows, deadline));
      return;
    }

    this.busy = false;
    const restored = rows.filter(({ id }) => {
      const session = sessions[id];
      return session && !session.resuming && !isTabPendingDeletion(id) && !isArchived(session);
    });
    if (restored.length) {
      for (const { id } of restored) this.selected.delete(id);
      this.cancelToast?.();
      this.toast = {
        ids: restored.map(({ id }) => id),
        text:
          restored.length === 1
            ? t("archive.restoredOne", { title: restored[0].title })
            : t("archive.restoredMany", { n: restored.length }),
      };
      this.cancelToast = scope.after(7000, () => {
        this.cancelToast = null;
        this.toast = null;
        scope.notify();
      });
    }
    scope.notify();
  }

  private undo(cx: Context): void {
    if (!this.toast) return;
    const sessions = getState().sessions;
    for (const id of this.toast.ids) {
      const session = sessions[id];
      if (session && !session.resuming && !isArchived(session) && !isTabPendingDeletion(id)) archiveThread(id, true);
    }
    this.cancelToast?.();
    this.cancelToast = null;
    this.toast = null;
    cx?.notify?.();
  }

  private confirmDelete(rows: ArchiveRow[], cx: Context): void {
    this.hoveredRow = null;
    this.confirming = rows;
    this.confirmScroll ??= ScrollHandle.new();
    this.confirmScroll.scroll_to_item(0);
    this.focus.focus();
    cx?.notify?.();
  }

  private deleteConfirmed(cx: Context): void {
    const rows = this.confirming;
    if (!rows || this.busy) return;
    this.busy = true;
    cx?.notify?.();
    this._scope?.spawn(async (_cx, isClosed) => {
      try {
        for (const { id } of rows) {
          if (isClosed()) return;
          const session = getState().sessions[id];
          if (session && isArchived(session) && (await deleteThread(id, true))) this.selected.delete(id);
        }
      } finally {
        this.confirming = null;
        this.busy = false;
      }
    });
  }

  private dismiss(cx?: Context): void {
    if (this.confirming) {
      if (!this.busy) {
        this.confirming = null;
        cx?.notify?.();
      }
    } else {
      safeCloseOverlay(this.liveProps().overlay ?? this.overlay);
    }
  }

  private toggleSelected(id: string, cx: Context): void {
    if (this.busy) return;
    if (!this.selected.delete(id)) this.selected.add(id);
    cx?.notify?.();
  }

  private rowButton(
    c: ThemePalette,
    id: string,
    label: string,
    tip: string,
    icon: string,
    onClick: (cx: Context) => void
  ): Element {
    const color = icon === "trash" ? c.error : c.muted;
    return zedInteractive(
      div()
        .flex_none()
        .size(UI.btnSmH)
        .flex()
        .items_center()
        .justify_center()
        .role("button")
        .accessibility_label(label)
        .tooltip(tip)
        .when(!this.busy, (el) => el.hover((sh) => sh.bg(c.raised)))
        .when(this.busy, (el) => el.opacity(0.42))
        .child(
          svg(I(icon))
            .size(12)
            .text_color(this.busy ? c.dim : color)
        ),
      { id, label, enabled: !this.busy, stopProp: true, onClick: (_ev, cx) => onClick(cx) }
    );
  }

  private renderRow(c: ThemePalette, row: ArchiveRow): Element {
    const checked = this.selected.has(row.id);
    const focused = this.focusedRow === row.id;
    const highlighted = checked || focused;
    const showActions = highlighted || this.hoveredRow === row.id;
    const select = t("archive.selectThread", { title: row.title });
    const worktree = row.worktree ? this.worktrees.get(row.worktree.key) : null;
    const age = formatRelativeAge(row.archivedAt);
    const remote = row.machine && row.machine !== "local" ? row.machine : null;
    const offline = remote != null && !getMachineHealth(remote).online;
    const meta = [
      row.project,
      remote ? formatHostLabel(remote) : null,
      age ? t(age === t("time.now") ? "archive.ageNow" : "archive.age", { age }) : null,
      worktree != null ? t(worktree ? "archive.worktreePresent" : "archive.worktreeRemoved") : null,
    ]
      .filter(Boolean)
      .join(" · ");

    const id = `archive-row-${row.id}`;
    const item = zedListRow(
      h_flex()
        .flex_none()
        .w_full()
        .h(UI.listRowH)
        .px(8)
        .gap(8)
        .items_center()
        .role("row")
        .accessibility_label(row.title)
        .when(focused, (el) => el.aria_active_descendant())
        .when(highlighted, (el) => el.bg(c.selected))
        .when(!highlighted, (el) => el.hover((sh) => sh.bg(c.hover))),
      {
        id,
        label: row.title,
        selected: checked,
        focused,
        cursorPointer: false,
        onHover: (hovered, cx) => {
          const next = hovered ? row.id : this.hoveredRow === row.id ? null : this.hoveredRow;
          if (next === this.hoveredRow) return;
          this.hoveredRow = next;
          cx?.notify?.();
        },
      }
    );
    return zedParentScope(id, () =>
      item
        .child(
          zedInteractive(
            div()
              .flex_none()
              .size(14)
              .flex()
              .items_center()
              .justify_center()
              .border_1()
              .border_color(checked ? c.accent : c.borderStrong)
              .when(checked, (el) => el.bg(c.accent).child(svg(I("check")).size(12).text_color(c.accentFg)))
              .role("check_box")
              .aria_selected(checked)
              .accessibility_label(select)
              .tooltip(select),
            {
              id: `archive-select-${row.id}`,
              role: "toggle",
              label: select,
              checked,
              enabled: !this.busy,
              onClick: (_ev, cx) => this.toggleSelected(row.id, cx),
            }
          )
        )
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .items_center()
            .gap(6)
            .child(flexTruncateText(row.title, { size: UI.fsControl, color: c.fg, flex: false }))
            .child(flexTruncateText(meta, { size: UI.fsMeta, color: c.dim }))
        )
        .when(offline, (el) => el.child(zedPill(c, { label: t("projectHome.offline"), size: "xs", tone: "blocked" })))
        .child(
          h_flex()
            .flex_none()
            .items_center()
            .when(!showActions, (el) => el.invisible())
            .child(
              this.rowButton(
                c,
                `archive-restore-${row.id}`,
                t("common.restore"),
                t("archive.restoreThread", { title: row.title }),
                "archive-restore",
                (cx) => this.restore([row], cx)
              )
            )
            .child(
              this.rowButton(
                c,
                `archive-delete-${row.id}`,
                t("common.delete"),
                t("archive.deleteThread", { title: row.title }),
                "trash",
                (cx) => this.confirmDelete([row], cx)
              )
            )
        )
    );
  }

  /** A text action in the footer; a disabled one stays in place, dimmed, so the row never shifts. */
  private footerLink(
    c: ThemePalette,
    id: string,
    label: string,
    enabled: boolean,
    onClick: (cx: Context) => void
  ): Element {
    return zedInteractive(
      div()
        .flex_none()
        .py(3)
        .text_size(UI.fsMeta)
        .text_color(enabled ? c.accentText : c.dim)
        .when(enabled, (el) => el.underline())
        .tooltip(label)
        .child(label),
      {
        id,
        label,
        enabled,
        onClick: (_ev, cx) => {
          onClick(cx);
          cx?.notify?.();
        },
      }
    );
  }

  /** Select all / deselect all. "All" means the rows the search shows; clearing drops every pick. */
  private renderSelectLinks(c: ThemePalette, visible: ArchiveRow[]): Element {
    const canSelect = !this.busy && visible.some(({ id }) => !this.selected.has(id));
    const canClear = !this.busy && this.selected.size > 0;
    return h_flex()
      .flex_none()
      .gap(10)
      .items_center()
      .child(
        this.footerLink(c, "archive-select-all", t("archive.selectAll"), canSelect, () => {
          for (const { id } of visible) this.selected.add(id);
        })
      )
      .child(
        this.footerLink(c, "archive-deselect-all", t("archive.deselectAll"), canClear, () => this.selected.clear())
      );
  }

  private renderFooter(c: ThemePalette, picked: ArchiveRow[], visible: ArchiveRow[]): Element {
    const n = picked.length;
    return zedDlgFoot(c, {
      leftEl: h_flex()
        .w_full()
        .min_w(0)
        .gap(8)
        .items_center()
        .child(
          div().flex_none().text_size(UI.fsMeta).font_semibold().text_color(c.muted).child(t("archive.selected", { n }))
        )
        .when(n > 0 || visible.length > 0, (el) => el.child(this.renderSelectLinks(c, visible)))
        .when(n === 0, (el) =>
          el
            .pr(8)
            .child(svg(I("info")).size(13).flex_none().text_color(c.muted))
            .child(flexTruncateText(t("archive.hint"), { size: UI.fsMeta, color: c.muted }))
        ),
      rightEl: n
        ? h_flex()
            .h_full()
            .child(
              zedBtn(c, {
                id: "archive-bulk-restore",
                label: t("archive.restoreSelected", { n }),
                tooltip: t("archive.restoreSelected", { n }),
                icon: "archive-restore",
                flush: true,
                minW: 64,
                disabled: this.busy,
                onClick: (_ev, cx) => this.restore(picked, cx),
              })
            )
            .child(
              zedBtn(c, {
                id: "archive-bulk-delete",
                label: t("archive.deleteSelected", { n }),
                tooltip: t("archive.deleteSelected", { n }),
                icon: "trash",
                variant: "danger",
                flush: true,
                minW: 64,
                confirmRequired: false,
                disabled: this.busy,
                onClick: (_ev, cx) => this.confirmDelete(picked, cx),
              })
            )
        : null,
    });
  }

  private renderDelete(c: ThemePalette, rows: ArchiveRow[]): Element {
    const title = rows.length === 1 ? t("confirm.deleteTitle") : t("archive.deleteManyTitle", { n: rows.length });
    const message =
      rows.length === 1 ? t("archive.deleteOneMessage", { title: rows[0].title }) : t("archive.deleteManyMessage");
    return v_flex()
      .w_full()
      .bg(c.popover)
      .child(zedDlgHead(c, { title, icon: "trash", iconColor: c.error }))
      .child(
        zedScrollRegion(
          v_flex()
            .min_h(0)
            .max_h(128)
            .overflow_y_scroll()
            .px(12)
            .pt(8)
            .pb(16)
            .text_size(UI.fsBody)
            .text_color(c.muted)
            .child(message),
          "archive-delete-message",
          this.confirmScroll,
          { trackScroll: true, label: title }
        )
      )
      .child(
        zedDlgFoot(c, {
          rightEl: h_flex()
            .h_full()
            .child(
              zedBtn(c, {
                id: "archive-cancel-delete",
                label: t("common.cancel"),
                tooltip: t("common.cancel"),
                variant: "ghost",
                flush: true,
                minW: 64,
                disabled: this.busy,
                onClick: (_ev, cx) => this.dismiss(cx),
              })
            )
            .child(
              zedBtn(c, {
                id: "archive-confirm-delete",
                label: t("common.delete"),
                tooltip: t("common.delete"),
                variant: "danger",
                flush: true,
                minW: 64,
                disabled: this.busy,
                onClick: (_ev, cx) => this.deleteConfirmed(cx),
              })
            ),
        })
      );
  }

  private renderArchive(c: ThemePalette, cx: Context): Element {
    const rows = archiveRows();
    this.checkWorktrees(rows);
    const q = this.search.value().trim();
    const query = q.toLowerCase();
    const visible = query
      ? rows.filter((row) => row.title.toLowerCase().includes(query) || row.project.toLowerCase().includes(query))
      : rows;
    const byProject = this.sort === "project";
    visible.sort(
      (a, b) =>
        (byProject ? a.project.localeCompare(b.project) || a.projectKey.localeCompare(b.projectKey) : 0) ||
        (b.archivedAt ?? 0) - (a.archivedAt ?? 0) ||
        a.id.localeCompare(b.id)
    );
    let lastGroup: string | null = null;
    const items: Element[] = [];
    for (const row of visible) {
      const item = this.renderRow(c, row);
      if (byProject && lastGroup !== row.projectKey) {
        lastGroup = row.projectKey;
        // Keep the section heading with its first row for scroll_to_item.
        items.push(
          v_flex()
            .flex_none()
            .child(
              h_flex()
                .id(`archive-group-${row.projectKey}`)
                .flex_none()
                .items_center()
                .gap(6)
                .px(8)
                .pt(6)
                .pb(2)
                .child(svg(I("folder-git")).size(12).flex_none().text_color(c.dim))
                .child(flexTruncateText(row.project, { size: UI.fsMeta, weight: "semibold", color: c.dim }))
            )
            .child(item)
        );
      } else items.push(item);
    }
    const picked = this.selected.size ? rows.filter(({ id }) => this.selected.has(id)) : [];
    const toast = this.toast;
    const undo = t("common.undo");
    const search = t("archive.search");

    const child = v_flex()
      .relative()
      .size_full()
      .bg(c.popover)
      .overflow_hidden()
      .child(
        zedDlgHead(c, {
          icon: "archive",
          title: t("archive.title"),
          titleAccessory: zedPill(c, { label: String(rows.length), tone: "neutral", size: "xs" }),
          closeId: "archive-close",
          onClose: (_ev, c2) => this.dismiss(c2),
        })
      )
      .child(
        h_flex()
          .flex_none()
          .w_full()
          .flex_wrap()
          .p(8)
          .gap(6)
          .bg(c.chrome)
          .border_b(1)
          .border_color(c.borderSubtle)
          .items_center()
          .child(
            zedInputBar(c, {
              id: "archive-search",
              input: this.search,
              label: search,
              placeholder: search,
              cx,
              flex: true,
              minW: 172,
              placeholderIcon: "search",
              trailing: this.search.value()
                ? zedIconBtn(c, {
                    id: "archive-search-clear",
                    icon: "x",
                    tip: t("common.clearSearch"),
                    size: 24,
                    iconSize: 12,
                    onClick: (_e, c2) => this.clearSearch(c2),
                  })
                : null,
            }).tooltip(search)
          )
          .child(
            zedSeg(
              c,
              "archive-sort",
              [
                { value: "recent", label: t("archive.sortRecent") },
                { value: "project", label: t("archive.sortProject") },
              ],
              this.sort,
              (mode, c2) => {
                this.sort = mode;
                this.resetScroll(c2);
              }
            ).tooltip(t("archive.sort"))
          )
      )
      .child(
        zedScrollRegion(
          v_flex()
            .flex_1()
            .min_h(0)
            .w_full()
            .overflow_y_scroll()
            .py(6)
            .when(items.length > 0, (el) => el.children(items))
            .when(!items.length, (el) =>
              el.child(
                v_flex()
                  .flex_1()
                  .min_h(0)
                  .px(24)
                  .gap(8)
                  .justify_center()
                  .items_center()
                  .text_center()
                  .text_size(UI.fsControl)
                  .when(!rows.length, (empty) => empty.child(svg(I("archive")).size(22).flex_none().text_color(c.dim)))
                  .child(
                    div()
                      .font_semibold()
                      .text_color(c.fg)
                      .child(rows.length ? t("archive.noMatches", { q }) : t("archive.empty"))
                  )
                  .when(!rows.length, (empty) => empty.child(div().text_color(c.dim).child(t("archive.emptyHint"))))
              )
            ),
          "archive-list",
          this.scroll,
          { trackScroll: true, label: t("archive.title") }
        )
      )
      .child(this.renderFooter(c, picked, visible))
      .when(toast != null, (el) =>
        el.child(
          div()
            .absolute()
            .left(0)
            .right(0)
            .bottom(UI.dlgFootH + 8)
            .px(8)
            .flex()
            .justify_center()
            .child(
              h_flex()
                .id("archive-toast")
                .max_w_full()
                .h(UI.dlgFootH)
                .pl(10)
                .gap(8)
                .items_center()
                .bg(c.popover)
                .border_1()
                .border_color(c.border)
                .child(svg(I("check")).size(13).flex_none().text_color(c.done))
                .child(flexTruncateText(toast!.text, { size: UI.fsSub, color: c.fg }))
                .child(
                  zedBtn(c, {
                    id: "archive-undo",
                    label: undo,
                    tooltip: undo,
                    flush: true,
                    disabled: this.busy,
                    onClick: (_ev, c2) => this.undo(c2),
                  })
                )
            )
        )
      );

    return this.renderFrame(c, child, (key, cx) => {
      if (!visible.length) return;
      const direction = key === "down" || key === "arrowdown" ? 1 : key === "up" || key === "arrowup" ? -1 : 0;
      if (!direction && key !== "space" && key !== " ") return;
      const current = visible.findIndex(({ id }) => id === this.focusedRow);
      if (!direction) {
        if (current < 0) return;
        cx?.stop_propagation?.();
        this.toggleSelected(visible[current].id, cx);
        return;
      }

      cx?.stop_propagation?.();
      const next = current < 0 ? (direction > 0 ? 0 : visible.length - 1) : current + direction;
      if (next < 0 || next >= visible.length) return;
      this.focusedRow = visible[next].id;
      this.focus.focus();
      this.scroll.scroll_to_item(next);
      cx?.notify?.();
    });
  }

  private renderFrame(c: ThemePalette, child: Element, onKey?: (key: string, cx: Context) => void): Element {
    return zedDialogFrame(c, {
      id: "keep-archive-card",
      width: this.confirming ? 420 : 720,
      captureEscape: Boolean(this.confirming || this.search.value()),
      height: this.confirming ? null : 720,
      focusHandle: this.focus,
      onClose: (cx) => this.dismiss(cx),
      onKeyDown: (ev, cx) => {
        const key = normalizeKey(ev);
        if (!key.unmodified) return;
        if (key.key === "escape") {
          cx.stop_propagation();
          if (!this.confirming && this.search.value()) this.clearSearch(cx);
          else this.dismiss(cx);
        } else onKey?.(key.key, cx);
      },
      child,
    });
  }

  render(cx: Context): Element {
    return withFrameSnapshot(() => {
      const p = this.liveProps();
      if (typeof p.overlay === "string" && p.overlay) this.overlay = p.overlay;
      const c = C();
      const title = t("archive.title");
      if (!isKeepLayoutActive())
        return renderKeepLayoutRequiredDialog(c, {
          id: "archive-keep-required",
          title,
          focusHandle: this.focus,
          onClose: () => this.dismiss(),
        });
      setQaScopeMeta(this._scope, { busy: this.busy });
      return this.confirming ? this.renderFrame(c, this.renderDelete(c, this.confirming)) : this.renderArchive(c, cx);
    }, this._scope);
  }
}
