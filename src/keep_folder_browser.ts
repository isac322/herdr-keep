import { div, svg } from "gpui-kit";
import type { Element } from "gpui-kit";
import { v_flex, h_flex, InputState, Scrollbar, v_virtual_list } from "gpui-base";
import type { KeepCx, ThemePalette, ViewScope } from "./keep_types.ts";
import {
  I,
  UI,
  t,
  parentDir,
  listMachineDirectories,
  type MachineDirsResult,
  zedIconBtn,
  zedBtn,
  zedInputField,
  zedInputBar,
  zedDlgFoot,
  AsyncLoader,
  normalizeKey,
  trackInputFocus,
  flexTruncateText,
  qaVirtualList,
  setQaScopeMeta,
  scheduleSafeTimer,
  setRememberedBrowsePath,
} from "./keep_core.ts";

const PAGE_LIMIT = 100;
const DIR_CACHE_TTL_MS = 30_000;
const DIR_REVALIDATE_AFTER_MS = 10_000;
const DIR_CACHE_MAX_ENTRIES = 128;

export interface FolderBrowserDirItem {
  name: string;
  path: string;
  isGit?: boolean;
  __loadMore?: boolean;
}

interface DirCacheEntry {
  result: MachineDirsResult;
  fetchedAt: number;
  prefetchedChildren: boolean;
}

function normalizeCachePath(raw: string | null | undefined): string {
  const s = String(raw || "").trim();
  if (!s) return "~";
  if (s === "/") return "/";
  if (/^[a-zA-Z]:[\\/]?$/.test(s)) return `${s[0]}:/`;
  return s.replace(/\/+$/, "");
}

function sameDirItems(a: FolderBrowserDirItem[], b: FolderBrowserDirItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].path !== b[i].path || Boolean(a[i].isGit) !== Boolean(b[i].isGit)) {
      return false;
    }
  }
  return true;
}

function sameDirsResult(a: MachineDirsResult, b: MachineDirsResult): boolean {
  return (
    a.cwd === b.cwd &&
    Boolean(a.isGit) === Boolean(b.isGit) &&
    a.total === b.total &&
    Boolean(a.hasMore) === Boolean(b.hasMore) &&
    Boolean(a.partial) === Boolean(b.partial) &&
    (a.error || null) === (b.error || null) &&
    sameDirItems(a.dirs || [], b.dirs || [])
  );
}

/**
 * Shared GPUI remote/local folder browser controller with lookahead prefetch cache,
 * instant in-memory filtering, and deferred remembered-path persistence.
 */
export class FolderBrowserController {
  _scope: ViewScope | null;
  _closed: boolean;
  machine: string | null;
  cwd: string;
  cwdValid: boolean;
  prevCwd: string | null;
  isGit: boolean;
  dirs: FolderBrowserDirItem[];
  _allDirs: FolderBrowserDirItem[];
  _unfilteredComplete: boolean;
  _unfilteredKey: string | null;
  total: number;
  hasMore: boolean;
  partial: boolean;
  loading: boolean;
  loadingMore: boolean;
  showLoading: boolean;
  filterGen: number;
  filterQuery: string;
  _settingFilter: boolean;
  _cancelFilterTimer: (() => void) | null;
  error: string | null;
  showHidden: boolean;
  _loader: AsyncLoader;
  _navGen: number;
  _dirCache: Map<string, DirCacheEntry>;
  _homeByMachine: Map<string, string>;
  _pendingRemembered: { machine: string | null; cwd: string } | null;
  pathInput: InputState;
  filterInput: InputState;

  constructor({ scope = null }: { scope?: ViewScope | null } = {}) {
    this._scope = scope;
    this._closed = false;
    this.machine = null;
    this.cwd = "~";
    this.cwdValid = true;
    this.prevCwd = null;
    this.isGit = false;
    this.dirs = [];
    this._allDirs = [];
    this._unfilteredComplete = false;
    this._unfilteredKey = null;
    this.total = 0;
    this.hasMore = false;
    this.partial = false;
    this.loading = false;
    this.loadingMore = false;
    this.showLoading = false;
    this.filterGen = 0;
    this.filterQuery = "";
    this._settingFilter = false;
    this._cancelFilterTimer = null;
    this.error = null;
    this.showHidden = false;
    this._loader = new AsyncLoader({ view: this as unknown as { notify?: () => void } & Record<string, any> });
    this._navGen = 0;
    this._dirCache = new Map();
    this._homeByMachine = new Map();
    this._pendingRemembered = null;
    this.pathInput = trackInputFocus(InputState.new({ placeholder: t("browser.pathPlaceholder") }));
    this.filterInput = trackInputFocus(InputState.new({ placeholder: t("browser.filterPlaceholder") }));
    this.filterInput.on("change", (_e, c2) => {
      if (this._settingFilter || this._closed) return;
      this.filterQuery = this.filterInput.value();
      const fg = ++this.filterGen;
      if (this._cancelFilterTimer) {
        this._cancelFilterTimer();
        this._cancelFilterTimer = null;
      }
      if (this._canFilterLocally()) {
        this._applyLocalFilter(this.filterQuery);
        c2?.notify?.();
        return;
      }
      c2?.notify?.();
      const runFilterNav = () => {
        this._cancelFilterTimer = null;
        if (this._closed || this.filterGen !== fg) return;
        this._spawnTask(c2, async (c3) => this.navigate(this.cwd, c3, { resetFilter: false }));
      };
      if (this._scope && typeof this._scope.after === "function") {
        this._cancelFilterTimer = this._scope.after(120, runFilterNav, c2);
      } else {
        this._cancelFilterTimer = scheduleSafeTimer(120, runFilterNav);
      }
    });
  }

  _spawnTask(cx: KeepCx | Record<string, any> | null | undefined, fn: (c: any) => Promise<void>): void {
    if (this._scope && typeof this._scope.spawn === "function") {
      this._scope.spawn(async (c3) => fn(c3));
    } else if (cx && typeof cx.spawn === "function") {
      cx.spawn(async (c3: any) => fn(c3));
    } else {
      void fn(cx ?? null);
    }
  }

  _homeKey(machine: string | null): string {
    return machine || "__local__";
  }

  _cacheKey(machine: string | null, showHidden: boolean, pathStr: string): string {
    return `${machine || "__local__"}|${showHidden ? "1" : "0"}|${normalizeCachePath(pathStr)}`;
  }

  _setCacheEntry(key: string, entry: DirCacheEntry): void {
    if (this._dirCache.has(key)) this._dirCache.delete(key);
    this._dirCache.set(key, entry);
    while (this._dirCache.size > DIR_CACHE_MAX_ENTRIES) {
      const oldest = this._dirCache.keys().next().value;
      if (oldest === undefined) break;
      this._dirCache.delete(oldest);
    }
  }

  _getCachedEntry(machine: string | null, showHidden: boolean, rawTarget: string): DirCacheEntry | null {
    let norm = normalizeCachePath(rawTarget);
    if (norm === "~") {
      const resolvedHome = this._homeByMachine.get(this._homeKey(machine));
      if (!resolvedHome) return null;
      norm = normalizeCachePath(resolvedHome);
    }
    const key = this._cacheKey(machine, showHidden, norm);
    const entry = this._dirCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > DIR_CACHE_TTL_MS) {
      this._dirCache.delete(key);
      return null;
    }
    this._dirCache.delete(key);
    this._dirCache.set(key, entry);
    return entry;
  }

  _storeCacheFromResult(
    machine: string | null,
    showHidden: boolean,
    requestedTarget: string,
    res: MachineDirsResult,
    prefetchedChildren: boolean
  ): void {
    if (res.error || !res.cwd) return;
    const now = Date.now();
    const { prefetched, ...rest } = res;
    const baseResult: MachineDirsResult = { ...rest, prefetched: null };
    const markChildrenPrefetched = prefetchedChildren || (baseResult.dirs?.length || 0) === 0;
    this._setCacheEntry(this._cacheKey(machine, showHidden, baseResult.cwd), {
      result: baseResult,
      fetchedAt: now,
      prefetchedChildren: markChildrenPrefetched,
    });
    if (normalizeCachePath(requestedTarget) === "~") {
      this._homeByMachine.set(this._homeKey(machine), baseResult.cwd);
    }
    if (prefetched && typeof prefetched === "object") {
      for (const [childPath, childRes] of Object.entries(prefetched)) {
        if (!childRes || childRes.error) continue;
        const cleanChild: MachineDirsResult = { ...childRes, cwd: childRes.cwd || childPath, prefetched: null };
        this._setCacheEntry(this._cacheKey(machine, showHidden, cleanChild.cwd), {
          result: cleanChild,
          fetchedAt: now,
          prefetchedChildren: false,
        });
      }
    }
  }

  _canFilterLocally(): boolean {
    return (
      this._unfilteredComplete &&
      !this.error &&
      this._unfilteredKey === this._cacheKey(this.machine, this.showHidden, this.cwd)
    );
  }

  _applyLocalFilter(query: string): void {
    const q = query.trim().toLowerCase();
    const filtered = q ? this._allDirs.filter((d) => d.name.toLowerCase().includes(q)) : this._allDirs;
    this.dirs = filtered;
    this.total = filtered.length;
    this.hasMore = false;
    this.partial = false;
    this.error = null;
  }

  _applyResultState(
    res: MachineDirsResult,
    prev: string | null,
    { isUnfiltered = false }: { isUnfiltered?: boolean } = {}
  ): void {
    const resolvedCwd = res.cwd || this.cwd;
    if (prev && prev !== resolvedCwd) {
      this.prevCwd = prev;
    }
    this.cwd = resolvedCwd;
    this.cwdValid = Boolean((res as Record<string, any>).ok !== false && !res.error && resolvedCwd.trim());
    this.isGit = Boolean(res.isGit);
    if (this.cwdValid) {
      this._pendingRemembered = { machine: this.machine, cwd: this.cwd };
    }
    this.dirs = res.dirs || [];
    this.total = Number.isFinite(res.total) ? res.total : this.dirs.length;
    this.hasMore = Boolean(res.hasMore);
    this.partial = Boolean(res.partial);
    this.error = res.error ? String(res.error) : null;
    if (isUnfiltered && !res.error && !this.hasMore && !this.partial) {
      this._allDirs = this.dirs;
      this._unfilteredComplete = true;
      this._unfilteredKey = this._cacheKey(this.machine, this.showHidden, this.cwd);
    } else if (isUnfiltered) {
      this._allDirs = [];
      this._unfilteredComplete = false;
      this._unfilteredKey = null;
    }
    if (this.pathInput.value() !== this.cwd) {
      this.pathInput.set_value(this.cwd);
    }
  }

  commitRememberedPath(): void {
    const pending = this._pendingRemembered;
    this._pendingRemembered = null;
    if (pending?.cwd.trim()) {
      setRememberedBrowsePath(pending.machine, pending.cwd);
    }
  }

  release(): void {
    this.commitRememberedPath();
    this._closed = true;
    this._navGen++;
    this._loader?.cancel();
    if (this._cancelFilterTimer) {
      this._cancelFilterTimer();
      this._cancelFilterTimer = null;
    }
    this.pathInput?.release();
    this.filterInput?.release();
  }

  clearFilter(cx: KeepCx | Record<string, any> | null): void {
    if (!this.filterQuery && !this.filterInput.value()) return;
    this.filterQuery = "";
    this.filterGen++;
    if (this._cancelFilterTimer) {
      this._cancelFilterTimer();
      this._cancelFilterTimer = null;
    }
    this._settingFilter = true;
    this.filterInput.set_value("");
    this._settingFilter = false;
    if (this._canFilterLocally()) {
      this._applyLocalFilter("");
      cx?.notify?.();
      return;
    }
    cx?.notify?.();
    this._spawnTask(cx, async (c2) => this.navigate(this.cwd, c2, { resetFilter: false }));
  }

  open(machine: string | null, initialPath: string | null | undefined, cx: KeepCx): void {
    this.commitRememberedPath();
    this._closed = false;
    this._navGen++;
    this._loader?.cancel();
    this.machine = machine || null;
    this.error = null;
    this.prevCwd = null;
    this.dirs = [];
    this._allDirs = [];
    this._unfilteredComplete = false;
    this._unfilteredKey = null;
    this.total = 0;
    this.hasMore = false;
    this.partial = false;
    this.loadingMore = false;
    this.filterQuery = "";
    if (this._cancelFilterTimer) {
      this._cancelFilterTimer();
      this._cancelFilterTimer = null;
    }
    this._settingFilter = true;
    this.filterInput.set_value("");
    this._settingFilter = false;
    const start = initialPath && String(initialPath).trim() ? String(initialPath).trim() : "~";
    this.cwd = start;
    this.cwdValid = true;
    this.pathInput.set_value(start);
    this._spawnTask(cx, async (c2) => this.navigate(start, c2, { resetFilter: false, fallbackToHome: start !== "~" }));
  }

  _revalidateInBackground(
    targetCwd: string,
    targetMachine: string | null,
    targetShowHidden: boolean,
    navGen: number,
    prevEntry: DirCacheEntry,
    cx: KeepCx | Record<string, any> | null
  ): void {
    this._spawnTask(cx, async (c2) => {
      const res = await listMachineDirectories(targetCwd, targetMachine, targetShowHidden, {
        offset: 0,
        limit: PAGE_LIMIT,
        query: "",
        prefetchChildren: true,
      });
      if (this._closed || res.error) return;
      if ((this.machine ?? null) !== (targetMachine ?? null) || this.showHidden !== targetShowHidden) return;
      this._storeCacheFromResult(targetMachine, targetShowHidden, targetCwd, res, true);
      if (this._navGen !== navGen || this.filterQuery) return;
      if (normalizeCachePath(this.cwd) !== normalizeCachePath(res.cwd || targetCwd)) return;
      if (sameDirsResult(prevEntry.result, res)) return;
      this._applyResultState(res, null, { isUnfiltered: true });
      (c2 || cx)?.notify?.();
    });
  }

  _prepareNavigation(
    targetPath: string | null | undefined,
    cx: KeepCx | Record<string, any> | null,
    { resetFilter = true, forceRefresh = false }: { resetFilter?: boolean; forceRefresh?: boolean } = {}
  ): { nextTarget: string; prev: string; navGen: number } | null {
    if (this._closed) return null;
    const prev = this.cwd;
    const navGen = ++this._navGen;
    const nextTarget = targetPath && String(targetPath).trim() ? String(targetPath).trim() : "~";
    if (resetFilter && this.filterQuery) {
      this.filterQuery = "";
      this.filterGen++;
      if (this._cancelFilterTimer) {
        this._cancelFilterTimer();
        this._cancelFilterTimer = null;
      }
      this._settingFilter = true;
      this.filterInput.set_value("");
      this._settingFilter = false;
    }

    if (forceRefresh) {
      this._dirCache.delete(this._cacheKey(this.machine, this.showHidden, nextTarget));
      this._dirCache.delete(this._cacheKey(this.machine, this.showHidden, this.cwd));
      this._allDirs = [];
      this._unfilteredComplete = false;
      this._unfilteredKey = null;
    } else if (!this.filterQuery) {
      const resolvedTarget =
        normalizeCachePath(nextTarget) === "~"
          ? this._homeByMachine.get(this._homeKey(this.machine)) || null
          : nextTarget;
      const isSameCwd = Boolean(resolvedTarget && normalizeCachePath(resolvedTarget) === normalizeCachePath(this.cwd));
      const hit = !isSameCwd ? this._getCachedEntry(this.machine, this.showHidden, nextTarget) : null;
      if (hit) {
        this._loader.cancel();
        this._applyResultState(hit.result, prev, { isUnfiltered: true });
        cx?.notify?.();
        const age = Date.now() - hit.fetchedAt;
        if (!hit.prefetchedChildren || age >= DIR_REVALIDATE_AFTER_MS || hit.result.partial) {
          this._revalidateInBackground(hit.result.cwd, this.machine, this.showHidden, navGen, hit, cx);
        }
        return null;
      }
    }
    return { nextTarget, prev, navGen };
  }

  async _fetchDirectory(
    nextTarget: string,
    prev: string,
    navGen: number,
    cx: KeepCx | Record<string, any> | null,
    fallbackToHome = false
  ): Promise<void> {
    if (this._closed || this._navGen !== navGen) return;
    const activeFilter = this.filterQuery;
    const targetMachine = this.machine;
    const targetShowHidden = this.showHidden;
    await this._loader.run(
      async (isStale) => {
        let res = await listMachineDirectories(nextTarget, targetMachine, targetShowHidden, {
          offset: 0,
          limit: PAGE_LIMIT,
          query: activeFilter,
          prefetchChildren: !activeFilter,
          fallbackToHome,
        });
        if (isStale() || this._closed || this._navGen !== navGen) return null;
        if (fallbackToHome && nextTarget !== "~" && res.error && /^Not a directory:/i.test(String(res.error))) {
          res = await listMachineDirectories("~", targetMachine, targetShowHidden, {
            offset: 0,
            limit: PAGE_LIMIT,
            query: activeFilter,
            prefetchChildren: !activeFilter,
          });
          if (isStale() || this._closed || this._navGen !== navGen) return null;
        }
        if (!activeFilter) {
          this._storeCacheFromResult(targetMachine, targetShowHidden, nextTarget, res, true);
        }
        this._applyResultState(res, prev, { isUnfiltered: !activeFilter });
        return res;
      },
      { cx: cx as KeepCx | null, showLoadingDelayMs: 180, notifyOnStart: false }
    );
  }

  _triggerNavigate(
    targetPath: string | null | undefined,
    cx: KeepCx | Record<string, any> | null,
    opts: { resetFilter?: boolean; fallbackToHome?: boolean; forceRefresh?: boolean } = {}
  ): void {
    const pending = this._prepareNavigation(targetPath, cx, opts);
    if (!pending) return;
    this._spawnTask(cx, async (c3) =>
      this._fetchDirectory(pending.nextTarget, pending.prev, pending.navGen, c3, Boolean(opts.fallbackToHome))
    );
  }

  async navigate(
    targetPath: string | null | undefined,
    cx: KeepCx | Record<string, any> | null,
    opts: { resetFilter?: boolean; fallbackToHome?: boolean; forceRefresh?: boolean } = {}
  ): Promise<void> {
    const pending = this._prepareNavigation(targetPath, cx, opts);
    if (!pending) return;
    await this._fetchDirectory(pending.nextTarget, pending.prev, pending.navGen, cx, Boolean(opts.fallbackToHome));
  }

  async loadMore(cx: KeepCx | Record<string, any> | null): Promise<void> {
    if (this._closed || !this.hasMore) return;
    const targetMachine = this.machine;
    const targetShowHidden = this.showHidden;
    const activeFilter = this.filterQuery;
    const targetCwd = this.cwd;
    await this._loader.runAppend(
      async (isStale) => {
        const res = await listMachineDirectories(targetCwd, targetMachine, targetShowHidden, {
          offset: this.dirs.length,
          limit: PAGE_LIMIT,
          query: activeFilter,
        });
        if (isStale() || this._closed) return null;
        if (!res.error && Array.isArray(res.dirs) && res.dirs.length > 0) {
          const seen = new Set(this.dirs.map((d) => d.path));
          const merged = [...this.dirs];
          for (const d of res.dirs) {
            if (!seen.has(d.path)) {
              seen.add(d.path);
              merged.push(d);
            }
          }
          this.dirs = merged;
          this.total = Number.isFinite(res.total) ? Math.max(this.total, res.total) : merged.length;
          this.hasMore = Boolean(res.hasMore);
          this.partial = Boolean(res.partial);
          if (!activeFilter && !this.hasMore && !this.partial) {
            this._allDirs = merged;
            this._unfilteredComplete = true;
            this._unfilteredKey = this._cacheKey(targetMachine, targetShowHidden, targetCwd);
            this._storeCacheFromResult(
              targetMachine,
              targetShowHidden,
              targetCwd,
              {
                cwd: targetCwd,
                isGit: this.isGit,
                dirs: merged,
                total: this.total,
                hasMore: false,
                truncated: false,
                partial: false,
                error: null,
              },
              true
            );
          }
        } else if (!res.error) {
          this.hasMore = false;
        }
        return res;
      },
      { cx: cx as KeepCx | null }
    );
  }

  render(
    c: ThemePalette,
    {
      onCancel,
      onSelect,
    }: {
      onCancel?: (cx: KeepCx) => void;
      onSelect?: (cwd: string, cx: KeepCx) => void;
    },
    cx: KeepCx
  ): Element {
    const loadingHostLabel = this.machine || t("browser.localShort");
    const totalTxt = this.partial ? `${this.total}+` : String(this.total);
    const rightCount =
      this.showLoading || this.loadingMore
        ? t("browser.countLoading")
        : this.hasMore
          ? t("browser.countOf", { shown: this.dirs.length, total: totalTxt })
          : t("browser.countTotal", { total: this.dirs.length });

    const displayItems: FolderBrowserDirItem[] = this.hasMore
      ? [
          ...this.dirs,
          {
            __loadMore: true,
            path: "__LOAD_MORE__",
            name: this.loadingMore ? t("browser.loadingMoreRow") : t("browser.loadMoreRow"),
          },
        ]
      : this.dirs;
    const showList = this.dirs.length > 0;

    return (
      v_flex()
        .size_full()
        .min_h(0)
        .bg(c.popover)
        // Single unified top path bar (flush Monotone Step Bleed)
        .child(
          h_flex()
            .flex_none()
            .h(36)
            .p(0)
            .gap(0)
            .bg(c.chrome)
            .items_center()
            .child(
              zedIconBtn(c, {
                id: "fb-home",
                icon: "home",
                tip: t("browser.homeTip"),
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => this._triggerNavigate("~", c2),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-up",
                icon: "arrow-up",
                tip: t("browser.upTip"),
                flush: true,
                size: 32,
                iconSize: 14,
                disabled: this.cwd === "/",
                onClick: (_e, c2) => {
                  const up = parentDir(this.cwd);
                  if (!up || up === this.cwd) return;
                  this._triggerNavigate(up, c2);
                },
              })
            )
            .child(
              zedInputField(c, this.pathInput, cx, {
                id: "fb-path-input",
                quiet: true,
                flex: true,
                px: 8,
              })
            )
            .child(
              zedBtn(c, {
                id: "fb-go",
                label: t("browser.go"),
                size: "sm",
                flush: true,
                minW: 44,
                onClick: (_e, c2) => {
                  const target = this.pathInput.value().trim() || "~";
                  this._triggerNavigate(target, c2);
                },
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-hidden",
                icon: this.showHidden ? "eye" : "eye-off",
                tip: this.showHidden ? t("browser.hideHiddenTip") : t("browser.showHiddenTip"),
                active: this.showHidden,
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => {
                  this.showHidden = !this.showHidden;
                  this._triggerNavigate(this.cwd, c2, { resetFilter: false });
                },
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-refresh",
                icon: "refresh-cw",
                tip: t("common.refresh"),
                flush: true,
                size: 32,
                iconSize: 14,
                onClick: (_e, c2) => this._triggerNavigate(this.cwd, c2, { resetFilter: false, forceRefresh: true }),
              })
            )
            .child(
              zedIconBtn(c, {
                id: "fb-close",
                icon: "x",
                tip: t("browser.closeTip"),
                flush: true,
                bg: c.raised,
                size: 36,
                iconSize: 14,
                onClick: (_e, c2) => {
                  this.commitRememberedPath();
                  onCancel?.(c2);
                },
              })
            )
        )
        // Live filter bar (monotone step contrast)
        .child(
          zedInputBar(c, {
            id: "fb-filter-wrap",
            input: this.filterInput,
            cx,
            h: 32,
            px: 10,
            gap: 6,
            leading: svg(I("search")).w(13).h(13).flex_none().text_color(c.dim),
            trailing: this.filterQuery
              ? zedIconBtn(c, {
                  id: "fb-filter-clear",
                  icon: "x",
                  tip: t("browser.clearFilterTip"),
                  flush: true,
                  size: 30,
                  iconSize: 12,
                  onClick: (_e, c2) => this.clearFilter(c2),
                })
              : null,
            onKeyDown: (ev, c2) => {
              const nk = normalizeKey(ev);
              if (nk.key === "escape" && nk.unmodified && this.filterQuery) {
                c2.stop_propagation();
                this.clearFilter(c2);
              }
            },
          })
        )
        .child(
          h_flex()
            .id("fb-host-header")
            .flex_none()
            .w_full()
            .h(UI.colHeadH)
            .px(12)
            .bg(c.chrome)
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .items_center()
                .gap(5)
                .child(
                  div()
                    .flex_none()
                    .text_size(UI.fsMeta)
                    .child(this.machine ? "🌐" : "💻")
                )
                .child(
                  flexTruncateText(this.machine ? this.machine : t("browser.localShort"), {
                    size: UI.fsMeta,
                    weight: "semibold",
                    color: c.dim,
                  })
                )
            )
            .child(div().text_size(UI.fsMeta).text_color(c.dim).flex_none().child(rightCount))
        )
        // Error banner sits above virtual-list flex container so retry buttons are never overlapped by Scrollbar
        .when(!this.loading && Boolean(this.error), (el) =>
          el.child(
            h_flex()
              .flex_none()
              .w_full()
              .px(12)
              .py(10)
              .gap(8)
              .bg(c.errorSurface)
              .items_center()
              .justify_between()
              .child(flexTruncateText(this.error || "", { size: UI.fsControl, color: c.error }))
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .gap(6)
                  .when(Boolean(this.prevCwd && this.prevCwd !== this.cwd), (e2) =>
                    e2.child(
                      zedBtn(c, {
                        id: "fb-err-back",
                        label: t("browser.back"),
                        icon: "chevron-left",
                        size: "xs",
                        onClick: (_e, c2) => this._triggerNavigate(this.prevCwd, c2),
                      })
                    )
                  )
                  .child(
                    zedBtn(c, {
                      id: "fb-retry",
                      label: t("common.refresh"),
                      icon: "refresh-cw",
                      size: "xs",
                      onClick: (_e, c2) =>
                        c2.spawn(async (c3) => {
                          if (this.dirs.length > 0 && this.hasMore) await this.loadMore(c3);
                          else await this.navigate(this.cwd, c3, { resetFilter: false, forceRefresh: true });
                        }),
                    })
                  )
              )
          )
        )
        // Virtualized dynamic directory list
        .child(
          div()
            .relative()
            .flex_1()
            .min_h(0)
            .w_full()
            .bg(c.popover)
            .when(this.showLoading && this.dirs.length === 0, (el) =>
              el.child(
                div()
                  .px(12)
                  .py(10)
                  .text_size(UI.fsControl)
                  .text_color(c.dim)
                  .child(t("browser.loadingOn", { host: loadingHostLabel }))
              )
            )
            .when(!this.loading && !this.error && this.dirs.length === 0, (el) =>
              el.child(
                div()
                  .px(12)
                  .py(10)
                  .text_size(UI.fsControl)
                  .text_color(c.dim)
                  .child(this.filterQuery ? t("browser.emptyFilter", { q: this.filterQuery }) : t("browser.emptyDir"))
              )
            )
            .when(showList, (el) => {
              const onDirSelect = (key: string, c2: any) => {
                if (key === "__LOAD_MORE__") {
                  c2?.spawn?.(async (c3: any) => this.loadMore(c3));
                } else if (key) {
                  this._triggerNavigate(key, c2);
                }
              };
              qaVirtualList(
                "fb-dir-list",
                displayItems.map((d, i) => ({ key: d.path || String(i), id: d.path, label: d.name })),
                {
                  onSelect: (val, c2) => onDirSelect(String(val ?? ""), c2),
                }
              );
              setQaScopeMeta(this._scope, { busy: Boolean(this.showLoading) });
              return el
                .child(
                  v_virtual_list(
                    "fb-dir-list",
                    displayItems.length,
                    UI.rowH,
                    (i) => displayItems[i]?.path || String(i),
                    (range) =>
                      displayItems.slice(range.start, range.end).map((d, offset) => {
                        const idx = range.start + offset;
                        if (d.__loadMore) {
                          return h_flex()
                            .w_full()
                            .h(UI.rowH)
                            .px(11)
                            .bg(c.chrome)
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover((sh) => sh.bg(c.hover))
                            .child(div().text_size(UI.fsControl).font_medium().text_color(c.accentText).child(d.name));
                        }
                        return h_flex()
                          .w_full()
                          .h(UI.rowH)
                          .px(11)
                          .bg(idx % 2 === 1 ? c.rowAlt : "#00000000")
                          .items_center()
                          .justify_between()
                          .gap(8)
                          .cursor_pointer()
                          .hover((sh) => sh.bg(c.hover))
                          .child(
                            h_flex()
                              .flex_1()
                              .min_w(0)
                              .gap(8)
                              .items_center()
                              .child(
                                svg(I("folder"))
                                  .w(14)
                                  .h(14)
                                  .flex_none()
                                  .text_color(d.isGit ? c.accentText : c.muted)
                              )
                              .child(flexTruncateText(d.name, { size: UI.fsBody, color: c.fg }))
                          )
                          .child(
                            h_flex()
                              .flex_none()
                              .gap(6)
                              .items_center()
                              .when(Boolean(d.isGit), (e2) =>
                                e2.child(
                                  div()
                                    .px(6)
                                    .h(18)
                                    .bg(c.raised)
                                    .flex()
                                    .items_center()
                                    .text_size(UI.fsMeta)
                                    .text_color(c.done)
                                    .child(t("browser.gitPill"))
                                )
                              )
                              .child(svg(I("chevron-right")).w(13).h(13).text_color(c.dim))
                          );
                      })
                  )
                    .size_full()
                    .opacity(this.showLoading ? 0.55 : 1)
                    .on_item_click(onDirSelect)
                )
                .child(Scrollbar.vertical("fb-dir-list").viewport_from_layout().absolute().inset_0());
            })
        )
        // Clean Flush Footer
        .child(
          zedDlgFoot(c, {
            leftEl: h_flex()
              .gap(6)
              .items_center()
              .min_w(0)
              .when(this.isGit, (el) =>
                el.child(
                  div()
                    .px(6)
                    .h(19)
                    .bg(c.raised)
                    .flex()
                    .items_center()
                    .text_size(UI.fsMeta)
                    .text_color(c.done)
                    .child(t("browser.gitRepoPill"))
                )
              )
              .when(this.hasMore, (el) =>
                el.child(
                  zedBtn(c, {
                    id: "fb-load-more",
                    label: this.loadingMore ? t("common.loading") : t("browser.loadMore"),
                    size: "xs",
                    disabled: this.loadingMore,
                    onClick: (_e, c2) => c2.spawn(async (c3) => this.loadMore(c3)),
                  })
                )
              ),
            rightEl: h_flex()
              .h_full()
              .p(0)
              .gap(0)
              .items_center()
              .child(
                zedBtn(c, {
                  id: "fb-cancel",
                  label: t("common.cancel"),
                  flush: true,
                  minW: 72,
                  onClick: (_e, c2) => {
                    this.commitRememberedPath();
                    onCancel?.(c2);
                  },
                })
              )
              .child(
                zedBtn(c, {
                  id: "fb-select",
                  label: t("browser.selectFolder"),
                  variant: "primary",
                  flush: true,
                  minW: 96,
                  disabled: !this.cwdValid || Boolean(this.error) || this.showLoading,
                  onClick: (_e, c2) => {
                    if (!this.cwdValid || this.error || this.loading) return;
                    this.commitRememberedPath();
                    onSelect?.(this.cwd, c2);
                  },
                })
              ),
          })
        )
    );
  }
}
