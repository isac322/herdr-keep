# tests/ Test Suite Scope
Read `../AGENTS.md`, `../docs/UI_FRAMEWORK.md`, and `../.agents/rules/ui-testing-and-qa.md` before adding or editing tests.
- Rebuild `dist/` first (`bun run build`) before `test_keep_core.mjs` or `tests/ui/`.
- Under `tests/ui/`: call `await drv.mountReady(...)` before `m.render()` when using `{ qaBridge: true }`, use `virtualClock: true` for timers `> 500ms`, and always run `drv.dispose({ checkLeaks: true })` in `afterEach`.
- After the final edit (including test-only edits), run `bun run format` if needed, `bun run check:biome`, `python3 scripts/check_parity.py`, `bun test tests/ui`, and `HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs`.
