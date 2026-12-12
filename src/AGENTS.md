# src/ Client SDK Scope
Read `../AGENTS.md`, `../RECIPE.md`, `../docs/PROTOCOL.md`, `../docs/UI_FRAMEWORK.md`, and `../.agents/rules/gpui-quickjs-mods.md` before editing shared SDK/types (`keep_core.ts`, `keep_types.ts`, `keep_i18n.ts`, `keep_ui*.ts`).
After your final edit, rebuild (`bun run build`) and pass `bun run check:biome`, `bun check`, `python3 scripts/check_parity.py`, `bun test tests/ui`, and `HERDR_KEEPD_BIN=server/target/debug/herdr-keepd bun tests/test_keep_core.mjs`.
