#!/usr/bin/env python3
"""
Cross-layer parity, UI mod static hygiene, and lean harness budget checks for herdr-keep.
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def fail(msg: str) -> None:
    print(f"PARITY ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def extract_rust_slice(src: str, const_name: str) -> list[str]:
    m = re.search(rf"const\s+{re.escape(const_name)}\s*:\s*&\[&str\]\s*=\s*&\[(.*?)\];", src, re.S)
    if not m:
        fail(f"Could not locate Rust slice const {const_name}")
    return re.findall(r'"([^"]+)"', m.group(1))


def extract_ts_array(src: str, ident: str, env: dict[str, list[str]]) -> list[str]:
    patterns = [
        rf"(?:export\s+)?const\s+{re.escape(ident)}\s*=\s*new\s+Set\s*\(\s*\[(.*?)\]\s*\)",
        rf"(?:export\s+)?const\s+{re.escape(ident)}\s*=\s*\[(.*?)\](?:\s*as\s+const)?\s*;",
    ]
    body = None
    for pat in patterns:
        m = re.search(pat, src, re.S)
        if m:
            body = m.group(1)
            break
    if body is None:
        fail(f"Could not locate TS key list {ident} in src/keep_core.ts")
    items: list[str] = []
    for tok in re.finditer(r'"([^"]+)"|\.\.\.([A-Z0-9_]+)', body):
        if tok.group(1) is not None:
            items.append(tok.group(1))
        else:
            ref = tok.group(2)
            if ref not in env:
                fail(f"TS key list {ident} spreads unknown constant {ref}")
            items.extend(env[ref])
    return items


def check_versions_and_mods() -> None:
    schema = json.loads((ROOT / "protocol/schema_version.json").read_text())
    manifest = json.loads((ROOT / "manifest.json").read_text())
    v3_schema = json.loads((ROOT / "protocol/v3.schema.json").read_text())
    cargo = (ROOT / "server/Cargo.toml").read_text()
    ts_ver = (ROOT / "src/keep_schema_version.ts").read_text()
    install_py = (ROOT / "scripts/install.py").read_text()

    rel = schema["client"]["release_version"]
    client_schema = schema["client"]["schema_version"]
    assert rel == schema["server"]["release_version"], "client/server release_version mismatch"
    assert manifest["version"] == rel, "manifest version mismatch"
    assert manifest["clientSchemaVersion"] == client_schema, "manifest clientSchemaVersion mismatch"
    m = re.search(r'^version\s*=\s*"([^"]+)"', cargo, re.M)
    assert m and m.group(1) == rel, "server/Cargo.toml version mismatch"
    assert v3_schema.get("$schema"), "protocol/v3.schema.json missing $schema"
    assert install_py.count(f'"{rel}"') >= 3, "scripts/install.py fallback version mismatch"

    to_check = [("src/keep_schema_version.ts", ts_ver)]
    js_ver_path = ROOT / "dist/src/keep_schema_version.js"
    if not js_ver_path.is_file():
        fail("dist/src/keep_schema_version.js missing — run `bun run build` first")
    to_check.append(("dist/src/keep_schema_version.js", js_ver_path.read_text()))

    for rel_path, content in to_check:
        assert f"CLIENT_SCHEMA_VERSION = {client_schema}" in content, f"{rel_path} schema mismatch"
        assert f'CLIENT_RELEASE_VERSION = "{rel}"' in content, f"{rel_path} release version mismatch"

    manifest_mods = [item["name"] for item in manifest.get("mods", [])]
    disk_mods = sorted(p.name for p in (ROOT / "mods").iterdir() if p.is_dir() and p.name.startswith("keep-"))
    if sorted(manifest_mods) != disk_mods:
        fail(f"manifest.json mods {sorted(manifest_mods)} != mods/ dirs {disk_mods}")


def check_settings_parity() -> None:
    rs_settings = (ROOT / "server/src/domain/settings.rs").read_text()
    rs_hub = (ROOT / "server/src/hub.rs").read_text()
    rs_store = (ROOT / "server/src/store.rs").read_text()
    ts_core = (ROOT / "src/keep_core.ts").read_text()
    ts_types = (ROOT / "src/keep_types.ts").read_text()

    r_synced = extract_rust_slice(rs_settings, "SYNCED_SETTINGS_KEYS")
    r_fleet = extract_rust_slice(rs_settings, "FLEET_SYNCED_KEYS")
    r_mscoped = extract_rust_slice(rs_hub, "MACHINE_SCOPED_KEYS")
    r_mreset = extract_rust_slice(rs_hub, "MACHINE_AND_FLEET_RESET_KEYS")

    ts_env: dict[str, list[str]] = {}
    ts_env["PROJECT_OVERRIDE_MAP_KEYS"] = extract_ts_array(ts_core, "PROJECT_OVERRIDE_MAP_KEYS", ts_env)
    ts_synced = extract_ts_array(ts_core, "SYNCED_SETTINGS_KEYS", ts_env)
    ts_fleet = extract_ts_array(ts_core, "FLEET_SYNCED_KEYS", ts_env)
    ts_mscoped = extract_ts_array(ts_core, "MACHINE_SCOPED_KEYS", ts_env)
    ts_env["MACHINE_SCOPED_KEYS"] = ts_mscoped
    ts_moverride = extract_ts_array(ts_core, "MACHINE_OVERRIDE_KEYS", ts_env)

    pairs = [
        ("SYNCED_SETTINGS_KEYS", r_synced, ts_synced),
        ("FLEET_SYNCED_KEYS", r_fleet, ts_fleet),
        ("MACHINE_SCOPED_KEYS", r_mscoped, ts_mscoped),
        ("MACHINE_RESET/OVERRIDE_KEYS", r_mreset, ts_moverride),
    ]
    for label, rust_keys, ts_keys in pairs:
        rset, tset = set(rust_keys), set(ts_keys)
        if rset != tset:
            fail(f"{label} drift: rust_only={sorted(rset - tset)}, ts_only={sorted(tset - rset)}")

    # Check store.rs defaults, TS DEFAULT_SETTINGS, and KeepSettings type coverage
    store_fn_m = re.search(r"pub fn default_settings\b.*?\n\}", rs_store, re.S)
    store_body = store_fn_m.group(0) if store_fn_m else rs_store
    default_ts_m = re.search(r"export const DEFAULT_SETTINGS\b.*?\n\};", ts_core, re.S)
    default_ts_body = default_ts_m.group(0) if default_ts_m else ""
    keep_settings_m = re.search(r"export type KeepSettings\b.*?\n\};", ts_types, re.S)
    keep_settings_body = keep_settings_m.group(0) if keep_settings_m else ""

    for k in r_synced:
        if f'"{k}"' not in store_body:
            fail(f"Synced setting '{k}' missing from server/src/store.rs default_settings()")
        if not re.search(rf"\b{re.escape(k)}\s*:", default_ts_body):
            fail(f"Synced setting '{k}' missing from DEFAULT_SETTINGS in src/keep_core.ts")
        if not re.search(rf"\b{re.escape(k)}\??\s*:", keep_settings_body):
            fail(f"Synced setting '{k}' missing from KeepSettings type in src/keep_types.ts")


def check_mod_hygiene() -> None:
    raw_handler_re = re.compile(
        r"\.on_(click|mouse_down|key_down|hover|item_click|window_mouse|mouse_down_out|scroll_wheel|action)\s*\("
    )
    timer_re = re.compile(r"\b(setTimeout|clearTimeout|setInterval|clearInterval)\b")
    bad_corner_re = re.compile(r"\.rounded\s*\(\s*([4-9]|[1-9]\d+)\s*\)|\.rounded_(sm|md|lg|xl|2xl)\s*\(")

    for ts_file in sorted((ROOT / "mods").glob("keep-*/*.ts")):
        rel = ts_file.relative_to(ROOT)
        text = ts_file.read_text()
        for idx, line in enumerate(text.splitlines(), start=1):
            if timer_re.search(line):
                fail(f"{rel}:{idx}: global JS timer call forbidden in QuickJS mods (use createViewScope/cx.sleep)")
            if raw_handler_re.search(line):
                fail(f"{rel}:{idx}: raw GPUI event handler forbidden in mods (use zed* SDK adapters)")
            if bad_corner_re.search(line):
                fail(f"{rel}:{idx}: non-zero Option B corner radius forbidden in mods")


def check_harness_markdown() -> None:
    md_files = [
        ROOT / "AGENTS.md",
        ROOT / "server/AGENTS.md",
        ROOT / "mods/AGENTS.md",
        ROOT / "src/AGENTS.md",
        ROOT / "tests/AGENTS.md",
        *sorted((ROOT / ".agents/rules").glob("*.md")),
        *sorted((ROOT / ".agents/skills").glob("*/SKILL.md")),
    ]
    total_lines = 0
    forbidden_re = re.compile(r"\b(B[1-5]|B4-Live|H1|harness-bench|autoCollapseEmptyProjects|verify_ui_bridge)\b")
    for p in md_files:
        if not p.is_file():
            fail(f"Missing expected harness file: {p.relative_to(ROOT)}")
        lines = p.read_text().splitlines()
        total_lines += len(lines)
        for idx, line in enumerate(lines, start=1):
            if forbidden_re.search(line):
                fail(f"{p.relative_to(ROOT)}:{idx}: benchmark identifier leaked into committed harness markdown")
    if total_lines > 270:
        fail(f"Total unique harness markdown lines ({total_lines}) exceeds lean ceiling of 270")
    print(f"Harness markdown budget OK: {total_lines}/270 lines across {len(md_files)} files")


def check_flake_fileset() -> None:
    flake_path = ROOT / "flake.nix"
    if not flake_path.is_file():
        return
    flake_text = flake_path.read_text()
    m_block = re.search(r"mkHerdrKeepd\s*=.*?(?=mkClientBundle\s*=|\Z)", flake_text, re.S)
    assert m_block, "Could not locate mkHerdrKeepd block in flake.nix"
    m_pkg = re.search(r"fileset\s*=\s*lib\.fileset\.unions\s*\[(.*?)\];", m_block.group(0), re.S)
    assert m_pkg, "Could not locate mkHerdrKeepd fileset in flake.nix"
    fileset_entries: list[str] = []
    for raw_line in m_pkg.group(1).splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        assert line.startswith("./"), f"Unexpected non-relative fileset entry in mkHerdrKeepd: {line!r}"
        fileset_entries.append(line[2:].rstrip("/"))
    assert fileset_entries, "mkHerdrKeepd fileset is empty"

    include_macro_re = re.compile(r"\b(?:include_str|include_bytes|include)!\s*\(([^)]+)\)")
    single_str_re = re.compile(r'^\s*"([^"]+)"\s*$')
    build_rel_re = re.compile(r'"(\.\./[^"]+)"')
    required_paths: set[tuple[str, str]] = set()
    for rs_path in sorted((ROOT / "server").rglob("*.rs")):
        rs_text = rs_path.read_text()
        for im in include_macro_re.finditer(rs_text):
            arg = im.group(1)
            if "OUT_DIR" in arg:
                continue
            sm = single_str_re.match(arg)
            if sm:
                resolved = (rs_path.parent / sm.group(1)).resolve()
                assert resolved.is_relative_to(ROOT), f"{rs_path}: include escapes repo root: {sm.group(1)}"
                assert resolved.exists(), f"{rs_path}: include target missing: {sm.group(1)}"
                required_paths.add((rs_path.relative_to(ROOT).as_posix(), resolved.relative_to(ROOT).as_posix()))
        if rs_path.relative_to(ROOT).as_posix() == "server/build.rs":
            for bm in build_rel_re.finditer(rs_text):
                resolved = (rs_path.parent / bm.group(1)).resolve()
                assert resolved.is_relative_to(ROOT), f"{rs_path}: path escapes repo root: {bm.group(1)}"
                assert resolved.exists(), f"{rs_path}: path target missing: {bm.group(1)}"
                required_paths.add((rs_path.relative_to(ROOT).as_posix(), resolved.relative_to(ROOT).as_posix()))
    for src_rs, req_rel in sorted(required_paths):
        covered = any(req_rel == entry or req_rel.startswith(entry + "/") for entry in fileset_entries)
        assert covered, f"{src_rs} references {req_rel!r}, missing from flake.nix mkHerdrKeepd fileset {fileset_entries}"


def main() -> None:
    check_versions_and_mods()
    check_settings_parity()
    check_mod_hygiene()
    check_harness_markdown()
    check_flake_fileset()
    print("All herdr-keep parity & hygiene checks PASSED.")


if __name__ == "__main__":
    main()
