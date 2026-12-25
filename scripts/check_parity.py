#!/usr/bin/env python3
"""
Cross-layer parity checks (versions, schema, manifests, settings keys, flake filesets, and Android guards) for herdr-keep.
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
    assert install_py.count(f'"{rel}"') >= 2, "scripts/install.py fallback version mismatch"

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
    store_fn_m = re.search(r"pub fn default_synced_settings_map\b.*?\n\}", rs_store, re.S)
    if not store_fn_m:
        fail("Could not locate pub fn default_synced_settings_map in server/src/store.rs")
    store_body = store_fn_m.group(0)
    default_ts_m = re.search(r"export const DEFAULT_SETTINGS\b.*?\n\};", ts_core, re.S)
    if not default_ts_m:
        fail("Could not locate DEFAULT_SETTINGS in src/keep_core.ts")
    default_ts_body = default_ts_m.group(0)
    keep_settings_m = re.search(r"export type KeepSettings\b.*?\n\};", ts_types, re.S)
    if not keep_settings_m:
        fail("Could not locate KeepSettings type in src/keep_types.ts")
    keep_settings_body = keep_settings_m.group(0)

    for k in r_synced:
        if f'"{k}"' not in store_body:
            fail(f"Synced setting '{k}' missing from server/src/store.rs default_synced_settings_map()")
        if not re.search(rf"\b{re.escape(k)}\s*:", default_ts_body):
            fail(f"Synced setting '{k}' missing from DEFAULT_SETTINGS in src/keep_core.ts")
        if not re.search(rf"\b{re.escape(k)}\??\s*:", keep_settings_body):
            fail(f"Synced setting '{k}' missing from KeepSettings type in src/keep_types.ts")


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


# Guards: C4
def check_android_version_line() -> None:
    gradle = (ROOT / "android/app/build.gradle.kts").read_text()
    for field, value in (("versionName", r'"\d+\.\d+\.\d+"'), ("versionCode", r"\d+")):
        if len(re.findall(rf"(?m)^\s*{field} = {value}$", gradle)) != 1 or len(re.findall(rf"\b{field}\b", gradle)) != 1:
            fail(f"android/app/build.gradle.kts must set {field} exactly once, as a literal of its own")
    for workflow, pattern in (("android-release.yml", "android-v*"), ("release.yml", "v*")):
        text = (ROOT / ".github/workflows" / workflow).read_text()
        m = re.search(r"(?m)^    tags:\n((?:      - .*\n)+)", text)
        tags = re.findall(r'- "?([^"\n]+)"?', m.group(1)) if m else []
        if tags != [pattern]:
            fail(f"{workflow} must release tags {pattern} only, found {tags}")


def check_rerun_workflow_names() -> None:
    """GitHub ignores an unknown name here, so a renamed workflow would silently lose its reruns."""
    workflows = ROOT / ".github/workflows"
    listed = re.search(r"(?m)^    workflows: \[(.+)\]$", (workflows / "rerun-unacquired.yml").read_text())
    names = [n.strip().strip('"') for n in listed.group(1).split(",")] if listed else []
    for workflow in ("ci.yml", "release.yml"):
        name = re.search(r"(?m)^name: (.+)$", (workflows / workflow).read_text()).group(1)
        if name not in names:
            fail(f"rerun-unacquired.yml must list {workflow} as {name!r}, found {names}")


def check_readme_installer_flags() -> None:
    readme = (ROOT / "README.md").read_text()
    for flag in re.findall(r'add_argument\(\s*"(--[a-z-]+)"', (ROOT / "scripts/install.py").read_text()):
        if not re.search(rf"(?m)^- `{flag}[ `]", readme):
            fail(f"README.md: Installer Flags must list {flag}")


IGNORED_CLASS = re.compile(r"(?m)^\s*@Ignore\b.*\n(?:\s*@.*\n)*\s*(?:\w+ )*class ")
GUARD_TAG = re.compile(r"(?m)^[ \t]*(?://|#) Guards:(.*)\n((?:[ \t]*(?://|@|#).*\n)*)([^\n]*)")


def guard_tags() -> dict[str, set[str]]:
    """ID -> files with a test directly below a `Guards:` tag. Tests that CI does not run do not count."""
    files = [pathlib.Path(__file__).resolve()]
    for top in ("android/app/src/test", "android/core/src", "tests"):
        files += [p for p in sorted((ROOT / top).rglob("*")) if p.suffix in {".kt", ".rs", ".mjs"}]
    tags: dict[str, set[str]] = {}
    for path in files:
        rel = path.relative_to(ROOT).as_posix()
        for ids, notes, line in GUARD_TAG.findall(path.read_text()):
            is_test = {
                ".kt": re.search(r"(?m)^\s*@Test\b", notes + line) and not IGNORED_CLASS.search(path.read_text()),
                ".rs": re.search(r"#\[(tokio::)?test\]", notes + line),
                ".mjs": re.match(r"\s*test\(", line),
                ".py": line.startswith("def check_"),
            }[path.suffix]
            if not is_test or re.search(r"@Ignore|#\[ignore", notes):
                fail(f"{rel}: 'Guards:{ids}' must be directly above a test that runs")
            for guard in ids.split(","):
                tags.setdefault(guard.strip(), set()).add(rel)
    return tags


def check_android_guards() -> None:
    rule_name = ".agents/rules/android-invariants.md"
    prd = (ROOT / "docs/ANDROID_PRD.md").read_text()
    rule = (ROOT / rule_name).read_text()
    decisions: dict[str, str] = {}
    defaults: set[str] = set()  # Working defaults have no Guard column: tags may name them, but nothing requires it.
    guarded = False
    for line in prd.splitlines():
        cells = [c.strip() for c in line.strip("|").split("|")] if line.startswith("|") else []
        if cells and cells[0] == "ID":
            guarded = cells[-1] == "Guard"
        elif cells and re.fullmatch(r"[A-Z]\d+", cells[0]):
            if guarded:
                decisions[cells[0]] = cells[-1]
            else:
                defaults.add(cells[0])
    intro, _, enforcement = rule.partition("## Enforcement")
    invariants = {f"I{n}" for n in re.findall(r"(?m)^\| (\d+) \|", intro)}
    rows = {f"I{n}": tests for n, tests in re.findall(r"(?m)^\| (\d+) \| ([^|]*) \|", enforcement)}
    if "Test" not in decisions.values() or not invariants or set(rows) != invariants:
        fail(f"Cannot read the decisions in docs/ANDROID_PRD.md or the invariants in {rule_name}")

    tags = guard_tags()
    unknown = sorted(set(tags) - set(decisions) - defaults - invariants)
    if unknown:
        fail(f"'Guards:' tags name unknown IDs {unknown}: {sorted(set().union(*(tags[i] for i in unknown)))}")
    for guard in [i for i, how in decisions.items() if "Test" in how] + [i for i, tests in rows.items() if tests.strip()]:
        if guard not in tags:
            fail(f"{guard} has no test tagged 'Guards: {guard}'. Restore the test, or ask the owner to change the decision")

    def test_file(name: str) -> str:
        """The file of a test that the rule names as a class, a path, or a Rust function."""
        if "/" in name:
            found = [name] if (ROOT / name).is_file() else []
        elif name.islower():
            found = [p.relative_to(ROOT).as_posix() for p in (ROOT / "android/core/src").glob("*.rs") if f"fn {name}(" in p.read_text()]
        else:
            found = [p.relative_to(ROOT).as_posix() for p in (ROOT / "android/app/src").glob(f"*est/**/{name}.kt")]
        if len(found) != 1:
            fail(f"{rule_name} names `{name}`, which does not exist")
        return found[0]

    names = r"`(\w+/[\w./-]+\.\w+|[A-Z]\w+(?:Test|Harness)|[a-z]+(?:_[a-z]+){2,})`"
    for name in re.findall(names, enforcement):
        test_file(name)
    for guard, tests in rows.items():
        for name in re.findall(names, tests):
            path = test_file(name)
            if path not in tags[guard] and not path.endswith(".json"):
                fail(f"{path} is listed for {guard} but has no test tagged 'Guards: {guard}'")


# Kotlin that may handle JSON: files the app itself writes or bundles.
APP_JSON = {"data/Json.kt", "data/Store.kt", "ui/LicenseNotices.kt", "ui/keybar/KeyBarConfig.kt", "ui/keybar/KeyBarEditorScreen.kt"}


def check_android_shared_core() -> None:
    """What machines send is read in android/core, so that every platform shares it."""
    root = ROOT / "android/app/src/main/kotlin/io/github/isac322/keep"
    json_use = re.compile(r"kotlinx\.serialization\.json|org\.json|android\.util\.Json|keep\.data\.json\b|parseToJsonElement")
    found = {p.relative_to(root).as_posix() for p in root.rglob("*.kt") if json_use.search(p.read_text())}
    if extra := sorted(found - APP_JSON):
        fail(f"{extra} handle JSON in Kotlin. Read it in android/core; see 'Shared core' in .agents/rules/android-invariants.md")


def main() -> None:
    check_versions_and_mods()
    check_settings_parity()
    check_flake_fileset()
    check_rerun_workflow_names()
    check_readme_installer_flags()
    check_android_version_line()
    check_android_guards()
    check_android_shared_core()
    print("All herdr-keep parity checks PASSED.")


if __name__ == "__main__":
    main()
