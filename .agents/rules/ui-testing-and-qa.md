---
description: "Invariants and zero-leak discipline for in-process dual-channel UI tests under tests/ui/"
trigger: glob
globs: "tests/ui/**"
paths:
  - "tests/ui/**"
---

# In-Process UI Test Rules (`tests/ui/`)

See [docs/UI_FRAMEWORK.md](../../docs/UI_FRAMEWORK.md) for the golden test template and pitfalls.

- **Build first**: `driver.mjs` loads compiled JS from `dist/`; run `bun run build` after any `src/` or `mods/` change before running `bun test tests/ui`.
- **Zero handle leaks**: Always call `drv.dispose({ checkLeaks: true })` in `afterEach` (all timers, `InputState`, `EditorState`, `FocusHandle`, `ScrollHandle`, and `watchFolder` handles must release cleanly).
- **Dual-channel & async attach**: Pass `{ qaBridge: true }`, use `await drv.mountReady(...)` (or `flushMicrotasks()`) before `m.render()`, and run `assertTreeBridgeParity(frame, snap)` when testing interactive views.
- **Timers & public API**: Pass `{ virtualClock: true }` + `drv.clock.advance(ms)` for timers `> 500ms`; prefer `frame.*` / driver helpers (`findById`, `clickElement`) over reaching into `._meta`.
