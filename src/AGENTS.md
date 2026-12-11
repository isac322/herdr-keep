# src/ Client SDK Scope
Read `../AGENTS.md`, `../RECIPE.md`, `../docs/PROTOCOL.md`, and `../.agents/rules/gpui-quickjs-mods.md` before editing shared SDK/types (`keep_core.ts`, `keep_types.ts`, `keep_i18n.ts`, `keep_ui*.ts`).
Rebuild before testing (`bun run build`) and run `bun check`, `bun run check:biome -- --diagnostic-level=error`, `python3 scripts/check_parity.py`, `bun test tests/ui`, and `tests/test_keep_core.mjs`.
