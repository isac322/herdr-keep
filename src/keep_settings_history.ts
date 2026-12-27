import type { KeepSettings } from "./keep_types.ts";
import {
  DEFAULT_SETTINGS,
  DEFAULT_WORKTREE_CLEANUP,
  MACHINE_OVERRIDE_KEYS,
  PROJECT_OVERRIDE_MAP_KEYS,
  type ScopeEdit,
  changeScopeSettings,
  getFleetSettings,
  getHerdrAppearance,
  getKeyScopeOverridesMap,
  getScopeSettings,
  getSettings,
  hasScopeOverride,
  isEditConfirmed,
  setHerdrAppearance,
  updateScopeSettings,
  updateSettings,
} from "./keep_core.ts";

/** Settings by name, as `ScopeEdit` carries them. */
type Values = Extract<ScopeEdit, { patch: unknown }>["patch"];
type Direction = "edit" | "undo" | "redo";

/** One value an edit writes: a setting, a field of `worktreeCleanup`, or one project's rule. */
interface Leaf {
  key: string;
  sub: string | null;
}

interface LeafState extends Leaf {
  value: unknown;
  /** The machine had no value of its own and followed the shared one. */
  inherits: boolean;
}

/** A machine's own value of a setting. */
interface MachineValue extends Leaf {
  scope: string;
  value: unknown;
}

interface ScopeChange {
  kind: "scope";
  scope: string | null;
  edit: ScopeEdit;
  before: LeafState[];
  /**
   * The daemon drops a machine's own value once it equals the shared one. What the edit made it drop is
   * given back on undo, and what the undo made it drop on redo.
   */
  droppedByEdit: MachineValue[];
  droppedByUndo: MachineValue[];
}

type Change =
  | ScopeChange
  | { kind: "prefs"; before: Values; after: Values }
  | { kind: "appearance"; before: string; after: string };

export interface HistoryMeta {
  /** i18n key that names the change; without one the first changed setting names it. */
  title?: string;
  /** What the change was about, such as an agent or a project. */
  detail?: string;
  /** A cleanup preset, which says so once it is applied. */
  preset?: boolean;
  /** Successive edits with the same mark, such as typing in one field, are one step. */
  merge?: string;
}

export interface HistoryEntry extends HistoryMeta {
  change: Change;
}

const isProjectMap = (key: string): boolean => (PROJECT_OVERRIDE_MAP_KEYS as readonly string[]).includes(key);
const isObject = (v: unknown): v is Values => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const leafName = ({ key, sub }: Leaf): string => (key === "worktreeCleanup" ? `${key}.${sub}` : key);

const sameLeaf = (a: Leaf, b: Leaf): boolean => a.key === b.key && a.sub === b.sub;

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && same((a as Values)[k], (b as Values)[k]))
  );
}

function leavesOf(scope: string | null, edit: ScopeEdit): Leaf[] {
  const expand = (key: string, fields?: Values): Leaf[] => {
    if (key === "worktreeCleanup") return Object.keys(fields || DEFAULT_WORKTREE_CLEANUP).map((sub) => ({ key, sub }));
    if (isProjectMap(key)) {
      return Object.keys(fields || (getScopeSettings(scope) as Values)[key] || {}).map((sub) => ({ key, sub }));
    }
    return [{ key, sub: null }];
  };
  if ("patch" in edit) return Object.entries(edit.patch).flatMap(([key, value]) => expand(key, value));
  if (edit.reset === null) return MACHINE_OVERRIDE_KEYS.flatMap((key) => expand(key));
  const [key, sub] = edit.reset.split(".");
  return sub ? [{ key, sub }] : expand(key);
}

function valueIn(settings: Values, { key, sub }: Leaf): unknown {
  return (sub === null ? settings[key] : settings[key]?.[sub]) ?? null;
}

function readLeaves(scope: string | null, leaves: Leaf[]): LeafState[] {
  const settings = getScopeSettings(scope);
  return leaves.map((leaf) => ({
    key: leaf.key,
    sub: leaf.sub,
    value: valueIn(settings, leaf),
    inherits: scope !== null && !isProjectMap(leaf.key) && !hasScopeOverride(scope, leafName(leaf)),
  }));
}

function patchOf(leaves: Array<Leaf & { value: unknown }>): Values {
  const patch: Values = {};
  for (const { key, sub, value } of leaves) {
    if (sub === null) patch[key] = value;
    else {
      patch[key] ??= {};
      patch[key][sub] = value;
    }
  }
  return patch;
}

/** The edit that puts `before` back. A machine follows the shared value again once it is given that value. */
function restoringEdit(before: LeafState[]): ScopeEdit {
  if (before.length === 1 && before[0].inherits) return { reset: leafName(before[0]) };
  const fleet = getFleetSettings();
  return {
    patch: patchOf(before.map((leaf) => (leaf.inherits ? { ...leaf, value: valueIn(fleet, leaf) } : leaf))),
  };
}

/** The edit again, without the values it did not change: those may have changed elsewhere since. */
function repeatingEdit({ scope, edit, before }: ScopeChange): ScopeEdit {
  if ("patch" in edit) {
    const { patch } = edit;
    return { patch: patchOf(before.map((leaf) => ({ ...leaf, value: valueIn(patch, leaf) }))) };
  }
  const base = scope === null ? DEFAULT_SETTINGS : getFleetSettings();
  const cleared = (leaf: Leaf): unknown => (isProjectMap(leaf.key) ? null : valueIn(base, leaf));
  const reachesOthers = readLeaves(scope, leavesOf(scope, edit)).some(
    (leaf) => !same(leaf.value, cleared(leaf)) && !before.some((b) => sameLeaf(b, leaf))
  );
  if (!reachesOthers) return edit;
  return { patch: patchOf(before.map((leaf) => ({ ...leaf, value: cleared(leaf) }))) };
}

/** The own values that machines have of the shared settings a change writes. */
function ownValues({ scope, before }: ScopeChange): MachineValue[] {
  if (scope !== null) return [];
  const own = getKeyScopeOverridesMap(before.map(leafName));
  return before.flatMap(({ key, sub }) =>
    own[leafName({ key, sub })].map((o) => ({ key, sub, scope: o.scope, value: o.value }))
  );
}

/** ‘Always remove’ is never written without a question, even where no rule uses it yet. */
function removesAlways(edit: ScopeEdit): boolean {
  if (!("patch" in edit)) return false;
  const { worktreeCleanup, projectCleanupOverrides } = edit.patch;
  return [worktreeCleanup, ...Object.values(projectCleanupOverrides || {})].some(
    (rule: Values | null | undefined) => (rule?.$fields ?? rule)?.worktreeKeepWhen === "never"
  );
}

/** Writes local settings back; inside a map only the entries that changed, so later ones stay. */
function restorePrefs(from: Values, to: Values): void {
  const current: Values = getSettings();
  const patch: Values = {};
  for (const key of Object.keys(to)) {
    if (!isObject(from[key]) || !isObject(to[key])) {
      patch[key] = to[key];
      continue;
    }
    const map = { ...current[key] };
    for (const sub of new Set([...Object.keys(from[key]), ...Object.keys(to[key])])) {
      if (same(from[key][sub], to[key][sub])) continue;
      if (to[key][sub] === undefined) delete map[sub];
      else map[sub] = to[key][sub];
    }
    patch[key] = map;
  }
  updateSettings(patch as Partial<KeepSettings>);
}

/**
 * Undo and redo of what one Settings dialog changed. Every write of the dialog goes through `edit`,
 * `prefs` or `appearance`. An edit that asks first is recorded by `settle` once the user confirmed it.
 */
export class SettingsHistory {
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private sealed = false;
  /** Machine values to write once that is possible. */
  private returns: MachineValue[] = [];
  private waits: {
    direction: Direction;
    entry: HistoryEntry & { change: ScopeChange };
    from: LeafState[];
    /** What machines had of their own right before the write. */
    own: MachineValue[];
    /** Machine values that this step gives back. */
    gives: MachineValue[];
    /** Names the question about this change. */
    ask: string;
  } | null = null;

  /** `onDone` runs after each recorded change, undo and redo. */
  constructor(private onDone: (direction: Direction, entry: HistoryEntry) => void) {}

  get undoEntry(): HistoryEntry | null {
    return this.past.at(-1) ?? null;
  }

  get redoEntry(): HistoryEntry | null {
    return this.future.at(-1) ?? null;
  }

  /** A change waits for the user to confirm it. */
  get waiting(): boolean {
    return this.waits !== null;
  }

  /** Ends a run of merged edits: the next one is a step of its own. */
  seal(): void {
    this.sealed = true;
  }

  /** Changes the settings of a scope. False while the change waits for an answer. */
  edit(
    scope: string | null,
    edit: ScopeEdit,
    how?: Parameters<typeof changeScopeSettings>[2],
    meta: HistoryMeta = {}
  ): boolean {
    this.settle();
    // Typing on past a machine's own value gives it back.
    const { undoEntry: last } = this;
    const typedPast = last?.change.kind === "scope" && this.continues(meta) ? last.change.droppedByEdit : [];
    return this.writeEdit(scope, edit, how, meta, typedPast);
  }

  /** Runs `write`, which changes settings of this computer at once. */
  prefs<T>(write: () => T, meta: HistoryMeta = {}): T {
    this.settle();
    this.waits = null;
    const was: Values = getSettings();
    const result = write();
    const now: Values = getSettings();
    const keys = Object.keys(now).filter((key) => !same(was[key], now[key]));
    if (keys.length > 0) {
      const pick = (from: Values) => Object.fromEntries(keys.map((key) => [key, from[key] ?? null]));
      this.record({ ...meta, change: { kind: "prefs", before: pick(was), after: pick(now) } });
    }
    return result;
  }

  async appearance(mode: string): Promise<void> {
    this.settle();
    this.waits = null;
    const before = getHerdrAppearance();
    if (before === mode) return;
    const saved = setHerdrAppearance(mode);
    this.record({ title: "settings.appearanceTitle", change: { kind: "appearance", before, after: mode } });
    await saved;
  }

  undo(): void {
    this.step("undo");
  }

  redo(): void {
    this.step("redo");
  }

  /** Puts back only the settings of an older entry that `include` accepts, as a new change. */
  undoPart(entry: HistoryEntry, include: (key: string) => boolean): void {
    const { change, title } = entry;
    if (change.kind !== "scope") return;
    const before = change.before.filter(({ key }) => include(key));
    if (before.length === 0) return;
    const edit = restoringEdit(before);
    this.settle();
    const gives = change.droppedByEdit.filter(({ key }) => include(key));
    this.writeEdit(change.scope, edit, { always: removesAlways(edit) }, { title }, gives);
  }

  /** Records the change that waited for an answer, once the user confirmed it. */
  settle(): void {
    const { waits } = this;
    if (!waits) return;
    if (isEditConfirmed(waits.ask)) {
      this.finish();
      return;
    }
    // Another device may change these until the answer.
    waits.from = readLeaves(waits.entry.change.scope, waits.from);
    waits.own = ownValues(waits.entry.change);
  }

  /**
   * Gives machines back their own values that the daemon had dropped. Apart from `settle`, which completes
   * a step that asked first: it runs in a render, which must not write.
   */
  updateMachines(): void {
    const { returns } = this;
    this.returns = [];
    for (const scope of new Set(returns.map((v) => v.scope))) {
      updateScopeSettings(scope, patchOf(returns.filter((v) => v.scope === scope)));
    }
  }

  /** Forgets the changes to a machine that was removed. */
  forget(scope: string): void {
    const keep = ({ change }: HistoryEntry) => change.kind !== "scope" || change.scope !== scope;
    this.past = this.past.filter(keep);
    this.future = this.future.filter(keep);
    for (const { change } of [...this.past, ...this.future]) {
      if (change.kind !== "scope") continue;
      change.droppedByEdit = change.droppedByEdit.filter((v) => v.scope !== scope);
      change.droppedByUndo = change.droppedByUndo.filter((v) => v.scope !== scope);
    }
  }

  /** Whether an edit belongs to the same step as the last one. */
  private continues({ merge }: HistoryMeta): boolean {
    return !this.sealed && Boolean(merge) && this.undoEntry?.merge === merge;
  }

  private step(direction: "undo" | "redo"): void {
    this.settle();
    this.waits = null;
    const entry = direction === "undo" ? this.undoEntry : this.redoEntry;
    if (!entry) return;
    const { change } = entry;
    if (change.kind === "scope") {
      const [edit, gives] =
        direction === "undo"
          ? [restoringEdit(change.before), change.droppedByEdit]
          : [repeatingEdit(change), change.droppedByUndo];
      this.write(direction, { ...entry, change }, edit, { always: removesAlways(edit) }, gives);
      return;
    }
    const [from, to] = direction === "undo" ? [change.after, change.before] : [change.before, change.after];
    if (change.kind === "prefs") restorePrefs(from as Values, to as Values);
    else void setHerdrAppearance(to as string);
    this.move(direction, entry);
  }

  private writeEdit(
    scope: string | null,
    edit: ScopeEdit,
    how: Parameters<typeof changeScopeSettings>[2],
    meta: HistoryMeta,
    gives: MachineValue[]
  ): boolean {
    const before = readLeaves(scope, leavesOf(scope, edit));
    const change: ScopeChange = { kind: "scope", scope, edit, before, droppedByEdit: [], droppedByUndo: [] };
    return this.write("edit", { ...meta, change }, edit, how, gives);
  }

  private write(
    direction: Direction,
    entry: HistoryEntry & { change: ScopeChange },
    edit: ScopeEdit,
    how: Parameters<typeof changeScopeSettings>[2],
    gives: MachineValue[]
  ): boolean {
    const { change } = entry;
    const ask = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.waits = {
      direction,
      entry,
      from: readLeaves(change.scope, change.before),
      own: ownValues(change),
      gives,
      ask,
    };
    if (!changeScopeSettings(change.scope, edit, { ...how, ask })) return false;
    this.finish();
    this.updateMachines();
    return true;
  }

  private finish(): void {
    const { direction, entry, from, own, gives } = this.waits!;
    this.waits = null;
    const { change } = entry;
    const now = readLeaves(change.scope, from);
    const isShared = (v: MachineValue): boolean => now.some((leaf) => sameLeaf(leaf, v) && same(leaf.value, v.value));
    // A machine that was given another value of its own since keeps that one.
    const isReplaced = (v: MachineValue): boolean =>
      own.some((o) => o.scope === v.scope && sameLeaf(o, v) && !same(o.value, v.value));
    this.returns.push(...gives.filter((v) => !isShared(v) && !isReplaced(v)));
    const dropped = own.filter(isShared);
    if (direction === "undo") change.droppedByUndo = dropped;
    else change.droppedByEdit = dropped;
    if (direction !== "edit") {
      this.move(direction, entry);
      return;
    }
    change.before = from.filter((leaf, i) => !same(leaf.value, now[i].value));
    if (change.before.length > 0) this.record(entry);
  }

  private move(direction: "undo" | "redo", entry: HistoryEntry): void {
    const [source, target] = direction === "undo" ? [this.past, this.future] : [this.future, this.past];
    source.pop();
    target.push(entry);
    this.sealed = true;
    this.onDone(direction, entry);
  }

  private record(entry: HistoryEntry): void {
    const last = this.undoEntry;
    if (last?.change.kind === "scope" && entry.change.kind === "scope" && this.continues(entry)) {
      const { change } = last;
      change.edit = entry.change.edit;
      change.droppedByEdit = entry.change.droppedByEdit;
      const now = readLeaves(change.scope, change.before);
      // Back at the start there is nothing to undo.
      if (now.every((leaf, i) => same(leaf.value, change.before[i].value))) this.past.pop();
    } else {
      this.past.push(entry);
    }
    this.sealed = false;
    this.future = [];
    this.onDone("edit", entry);
  }
}

/** The first setting a change wrote, with the project when it is a project's rule. */
export function changedSetting({ change }: HistoryEntry): { key: string; project: string | null } {
  if (change.kind === "scope") {
    const [leaf] = change.before;
    return { key: leafName(leaf), project: isProjectMap(leaf.key) ? leaf.sub : null };
  }
  return { key: change.kind === "prefs" ? Object.keys(change.after)[0] : "appearance", project: null };
}
