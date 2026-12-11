# tests/ Test Suite Scope
Read `../AGENTS.md` and `../.agents/rules/gpui-quickjs-mods.md` before adding or editing tests (rebuild with `bun run build` before `test_keep_core.mjs` or `tests/ui`, and dispose UI drivers with `checkLeaks: true`).
After the final edit (including test-only edits), run `bun run format` if needed, `bun run check:biome`, `python3 scripts/check_parity.py`, `bun test tests/ui`, and `HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs`.
