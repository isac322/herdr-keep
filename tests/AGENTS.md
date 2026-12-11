# tests/ Test Suite Scope
Read `../AGENTS.md` and `../.agents/rules/gpui-quickjs-mods.md` before adding or editing tests (rebuild with `bun run build` before `test_keep_core.mjs` or `tests/ui`, and dispose UI drivers with `checkLeaks: true`).
Verify with `bun run check:biome -- --diagnostic-level=error`, `bun test tests/ui`, `HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs`, and `./scripts/verify.sh`.
