# mods/ Workspace Mods Scope
Read `../AGENTS.md`, `../RECIPE.md`, `../docs/UI_FRAMEWORK.md`, and `../.agents/rules/gpui-quickjs-mods.md` before editing any `keep-*` mod (never raw `setTimeout`, raw `.on_*` handlers, or non-zero corners; bind controls via `zed*` SDK adapters with `id` and label/tooltip).
After edits, run `bun run build && bun check && bun run check:biome && python3 scripts/check_parity.py && bun test tests/ui` (format with `bun run format` before finishing).
