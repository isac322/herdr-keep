#!/usr/bin/env python3
"""Install the herdr-keep skin, themes, layout, hooks, and mods into Herdr."""

import argparse
import hashlib
import json
import os
import platform as py_platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

ABSENT = "__ABSENT__"
LEDGER_NAME = ".herdr-keep-install.json"


def repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def default_app_home() -> Path:
    env_home = os.environ.get("HERDR_APP_HOME")
    if env_home:
        return Path(os.path.expanduser(env_home)).resolve()
    return (Path.home() / ".config" / "herdr-app").resolve()


def resolve_platform(arg: str) -> str:
    if arg != "auto":
        return arg
    if sys.platform == "darwin":
        return "macos"
    if sys.platform.startswith("win"):
        return "windows"
    return "linux"


def load_json(path: Path, fallback):
    if not path.is_file():
        return fallback
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def ensure_owner_writable(path: Path) -> None:
    mode = path.stat().st_mode
    if not (mode & stat.S_IWUSR):
        path.chmod(mode | stat.S_IWUSR)


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".tmp-{os.getpid()}-{path.name}"
    try:
        tmp.write_text(text, encoding="utf-8")
        if path.exists() and not path.is_symlink():
            ensure_owner_writable(path)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_json(path: Path, data) -> None:
    write_text_atomic(path, json.dumps(data, indent=2) + "\n")


def copy_file_atomic(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.parent / f".tmp-{os.getpid()}-{dest.name}"
    try:
        shutil.copy2(src, tmp)
        ensure_owner_writable(tmp)
        if dest.exists() and not dest.is_symlink():
            ensure_owner_writable(dest)
        os.replace(tmp, dest)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def collect_mod_counts(node, counts=None) -> dict:
    if counts is None:
        counts = {}
    if isinstance(node, dict):
        content = node.get("content")
        if isinstance(content, dict) and isinstance(content.get("mod"), str):
            m = content["mod"]
            counts[m] = counts.get(m, 0) + 1
        for child in node.get("children") or []:
            collect_mod_counts(child, counts)
    return counts


def collect_node_ids(node, ids=None) -> set:
    if ids is None:
        ids = set()
    if isinstance(node, dict):
        nid = node.get("id")
        if isinstance(nid, str):
            ids.add(nid)
        for child in node.get("children") or []:
            collect_node_ids(child, ids)
    return ids


def validate_or_clean_layout_state(app_home: Path, layout_name: str, expected_mods: set, force_reset: bool = False) -> bool:
    state_path = app_home / "layouts" / ".state" / f"{layout_name}.json"
    if not state_path.is_file():
        return False
    if force_reset:
        state_path.unlink(missing_ok=True)
        print(f"Reset cached layout state: {state_path}")
        return True
    reason = None
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        root = data.get("root", data) if isinstance(data, dict) else None
        if not isinstance(root, dict):
            reason = "invalid layout state root"
        else:
            ids = collect_node_ids(root)
            required_ids = {"sidebar", "work", "header", "active-tab"}
            if not required_ids.issubset(ids):
                reason = f"missing required nodes {sorted(required_ids - ids)}"
            else:
                dups = {m: c for m, c in collect_mod_counts(root).items() if m in expected_mods and c > 1}
                if dups:
                    reason = f"duplicated mod nodes detected ({dups})"
    except Exception as exc:
        reason = f"corrupt JSON ({exc})"

    if reason:
        state_path.unlink(missing_ok=True)
        print(f"Cleared corrupted layout state {state_path}: {reason}")
        return True
    return False


def render_placeholders(obj, app_home_str: str):
    if isinstance(obj, str):
        return obj.replace("{{APP_HOME}}", app_home_str)
    if isinstance(obj, list):
        return [render_placeholders(x, app_home_str) for x in obj]
    if isinstance(obj, dict):
        return {k: render_placeholders(v, app_home_str) for k, v in obj.items()}
    return obj


def set_exec_bit(path: Path) -> None:
    mode = path.stat().st_mode
    path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def detect_linux_libc() -> str:
    try:
        libc_name, _ = py_platform.libc_ver()
    except OSError:
        libc_name = ""
    if libc_name.lower() == "glibc":
        return "gnu"
    try:
        proc = subprocess.run(["ldd", "--version"], capture_output=True, text=True, timeout=3)
        out = ((proc.stdout or "") + "\n" + (proc.stderr or "")).lower()
        if "musl" in out:
            return "musl"
        if "gnu libc" in out or "glibc" in out:
            return "gnu"
    except (OSError, subprocess.TimeoutExpired):
        pass
    return "musl"


def detect_release_assets(target_platform: str) -> list[str]:
    machine = py_platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        arch = "aarch64"
    elif machine in ("x86_64", "amd64", "x64"):
        arch = "x86_64"
    else:
        return []
    if target_platform == "linux":
        if detect_linux_libc() == "gnu":
            return [f"herdr-keepd-linux-{arch}-gnu.tar.gz", f"herdr-keepd-linux-{arch}.tar.gz"]
        return [f"herdr-keepd-linux-{arch}.tar.gz"]
    mapping = {
        ("macos", "aarch64"): ["herdr-keepd-macos-aarch64.tar.gz"],
        ("macos", "x86_64"): ["herdr-keepd-macos-x86_64.tar.gz"],
        ("windows", "x86_64"): ["herdr-keepd-windows-x86_64.tar.gz"],
    }
    return mapping.get((target_platform, arch), [])


def detect_release_asset(target_platform: str) -> str | None:
    candidates = detect_release_assets(target_platform)
    return candidates[0] if candidates else None


def format_hook_cmd(exe: str, args: str) -> str:
    quoted = f'"{exe}"' if " " in exe and not (exe.startswith('"') and exe.endswith('"')) else exe
    return f"{quoted} {args}"


def verify_daemon_binary(bin_path: Path) -> tuple[bool, str]:
    try:
        proc = subprocess.run(
            [str(bin_path), "version", "--json"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, str(exc)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        return False, f"exit {proc.returncode}: {err}"
    try:
        data = json.loads(proc.stdout)
    except ValueError as exc:
        return False, f"invalid version JSON ({exc})"
    if not isinstance(data, dict) or not isinstance(data.get("schema_range"), dict):
        return False, "version JSON missing schema_range"
    return True, "ok"


def is_daemon_running(bin_path: Path | None, env: dict | None = None) -> bool:
    if bin_path is None or not bin_path.is_file():
        return False
    try:
        proc = subprocess.run(
            [str(bin_path), "status", "--json"],
            env=env,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    if proc.returncode != 0 or not proc.stdout.strip():
        return False
    try:
        return bool(json.loads(proc.stdout).get("running"))
    except ValueError:
        return False


def _http_fetch_bytes(url: str, timeout: int) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "herdr-keep-installer"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def try_download_prebuilt_daemon(
    base_url: str,
    asset_name: str,
    daemon_name: str,
    daemon_dest: Path,
    target_platform: str,
    daemon_env: dict | None = None,
    stop_existing: bool = True,
) -> tuple[bool, str]:
    base = base_url.rstrip("/")
    sums_url = f"{base}/SHA256SUMS.txt"
    asset_url = f"{base}/{asset_name}"
    try:
        sums_text = _http_fetch_bytes(sums_url, timeout=15).decode("utf-8", errors="replace")
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return False, f"failed to fetch {sums_url}: {exc}"

    expected_sha: str | None = None
    for raw_line in sums_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, fname = parts[0].strip(), parts[1].strip().lstrip("*")
        if fname.startswith("./"):
            fname = fname[2:]
        if fname == asset_name:
            if len(digest) != 64 or not all(c in "0123456789abcdefABCDEF" for c in digest):
                return False, f"invalid SHA256 digest format for {asset_name}"
            expected_sha = digest.lower()
            break

    if not expected_sha:
        return False, f"SHA256SUMS.txt missing entry for {asset_name}"

    with tempfile.TemporaryDirectory(prefix="herdr-keep-dl-") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        archive_path = tmp_dir / asset_name
        hasher = hashlib.sha256()
        try:
            req = urllib.request.Request(asset_url, headers={"User-Agent": "herdr-keep-installer"})
            with urllib.request.urlopen(req, timeout=30) as resp, archive_path.open("wb") as out_f:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    hasher.update(chunk)
                    out_f.write(chunk)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            return False, f"failed to download {asset_url}: {exc}"

        actual_sha = hasher.hexdigest().lower()
        if actual_sha != expected_sha:
            return False, f"SHA256 mismatch for {asset_name} (expected {expected_sha}, got {actual_sha})"

        tmp_bin = tmp_dir / daemon_name
        try:
            with tarfile.open(archive_path, "r:gz") as tf:
                member = None
                for m in tf.getmembers():
                    parts = Path(m.name).parts
                    if ".." in parts:
                        continue
                    if m.isreg() and Path(m.name).name == daemon_name:
                        member = m
                        break
                if member is None:
                    return False, f"archive {asset_name} missing {daemon_name}"
                extracted = tf.extractfile(member)
                if extracted is None:
                    return False, f"could not read {daemon_name} from {asset_name}"
                with extracted, tmp_bin.open("wb") as bin_f:
                    shutil.copyfileobj(extracted, bin_f)
        except (tarfile.TarError, OSError) as exc:
            return False, f"failed to extract {asset_name}: {exc}"

        if target_platform != "windows":
            set_exec_bit(tmp_bin)
        ok, reason = verify_daemon_binary(tmp_bin)
        if not ok:
            return False, f"downloaded binary failed smoke check ({reason})"

        if stop_existing and daemon_dest.is_file():
            subprocess.run([str(daemon_dest), "stop"], env=daemon_env, capture_output=True)
        copy_file_atomic(tmp_bin, daemon_dest)
        if target_platform != "windows":
            set_exec_bit(daemon_dest)

    return True, asset_url


def restore_backup_keys(data: dict, section: str, backup: dict) -> None:
    if not backup:
        return
    cur = data.get(section)
    if not isinstance(cur, dict):
        return
    for k, old_val in backup.items():
        if old_val == ABSENT:
            cur.pop(k, None)
        else:
            cur[k] = old_val
    if cur:
        data[section] = cur
    else:
        data.pop(section, None)


def merge_keys(app_home: Path, root: Path, platform: str, ledger: dict) -> None:
    keys_file = "keys.macos.json" if platform == "macos" else "keys.windows.json" if platform == "windows" else "keys.linux.json"
    src = load_json(root / "config" / keys_file, {})
    section = "layout:keep"
    keep_bindings = src.get(section, {})
    keys_path = app_home / "keys.json"
    existed = keys_path.is_file()
    if "keysExisted" not in ledger:
        ledger["keysExisted"] = existed

    current = load_json(keys_path, {}) if existed else {}
    if not isinstance(current, dict):
        current = {}

    # Clean up legacy global-section bindings recorded in the ledger so Herdr defaults stay intact
    legacy_global = ledger.pop("keysBackup", None)
    if isinstance(legacy_global, dict) and legacy_global:
        restore_backup_keys(current, "global", legacy_global)

    cur_sec = current.get(section)
    if not isinstance(cur_sec, dict):
        cur_sec = {}

    backup = ledger.setdefault("layoutKeysBackup", {})
    # Also restore any key in layout:keep that was previously installed by us if the map changed
    for old_k in list(backup.keys()):
        if old_k not in keep_bindings:
            old_val = backup.pop(old_k)
            if old_val == ABSENT:
                cur_sec.pop(old_k, None)
            else:
                cur_sec[old_k] = old_val

    for k, v in keep_bindings.items():
        if k not in backup:
            backup[k] = cur_sec[k] if k in cur_sec else ABSENT
        cur_sec[k] = v

    current[section] = cur_sec
    ledger["keysSection"] = section
    ledger["platform"] = platform
    write_json(keys_path, current)


def merge_programs(app_home: Path, root: Path, ledger: dict) -> None:
    raw = load_json(root / "config" / "programs.keep.json", {})
    src = render_placeholders(raw, str(app_home))
    keep_programs = src.get("programs", {})
    prog_path = app_home / "programs.json"
    existed = prog_path.is_file()
    if "programsExisted" not in ledger:
        ledger["programsExisted"] = existed

    current = load_json(prog_path, {}) if existed else {}
    if not isinstance(current, dict):
        current = {}
    cur_programs = current.get("programs")
    if not isinstance(cur_programs, dict):
        cur_programs = {}

    backup = ledger.setdefault("programsBackup", {})
    # Heal any previously overwritten builtin entries (e.g., agy/codex/omp) that we no longer override
    for old_k in list(backup.keys()):
        if old_k not in keep_programs:
            old_val = backup.pop(old_k)
            if old_val == ABSENT:
                cur_programs.pop(old_k, None)
            else:
                cur_programs[old_k] = old_val

    for k, v in keep_programs.items():
        if k not in backup:
            backup[k] = cur_programs[k] if k in cur_programs else ABSENT
        cur_programs[k] = v

    current["programs"] = cur_programs
    write_json(prog_path, current)


def sync_client_schema_version(root: Path, schema_cfg: dict) -> None:
    target = root / "src" / "keep_schema_version.js"
    if not os.access(target.parent, os.W_OK):
        return
    client_cfg = schema_cfg.get("client") or {}
    schema_v = int(client_cfg.get("schema_version", 1))
    rel_v = str(client_cfg.get("release_version") or "0.1.10")
    content = (
        "// Auto-synced from protocol/schema_version.json by scripts/install.py.\n"
        "// Clients pin a SINGLE schema version and contain zero backwards-compatibility code.\n\n"
        f"export const CLIENT_SCHEMA_VERSION = {schema_v};\n"
        f'export const CLIENT_RELEASE_VERSION = "{rel_v}";\n'
    )
    target = root / "src" / "keep_schema_version.js"
    if not target.is_file() or target.read_text(encoding="utf-8") != content:
        write_text_atomic(target, content)


def main() -> int:
    parser = argparse.ArgumentParser(description="Install herdr-keep skin and mods into Herdr.")
    parser.add_argument("--app-home", type=Path, default=None, help="Target Herdr config folder (default: $HERDR_APP_HOME or ~/.config/herdr-app)")
    parser.add_argument("--platform", choices=("auto", "macos", "linux", "windows"), default="auto", help="Keymap target platform (default: auto-detect)")
    parser.add_argument("--no-keys", action="store_true", help="Do not merge keys.json")
    parser.add_argument("--no-programs", action="store_true", help="Do not merge programs.json")
    parser.add_argument("--no-native", action="store_true", help="Skip downloading and compiling native Rust daemon binary (herdr-keepd)")
    parser.add_argument("--prebuilt-bin", type=Path, default=None, help="Install a prebuilt herdr-keepd binary instead of downloading or compiling")
    parser.add_argument("--no-download", action="store_true", help="Skip downloading prebuilt herdr-keepd from GitHub Releases and fall back directly to local cargo build")
    parser.add_argument("--release-repo", default="isac322/herdr-keep", help="GitHub owner/repo for prebuilt herdr-keepd downloads (default: isac322/herdr-keep)")
    parser.add_argument("--release-tag", default=None, help="GitHub Release tag for prebuilt downloads (default: v<server.release_version>)")
    parser.add_argument("--release-base-url", default=None, help="Override base URL for prebuilt release downloads and SHA256SUMS.txt")
    parser.add_argument("--use-path-daemon", action="store_true", help="Use herdr-keepd resolved from PATH (e.g. Nix profile) instead of copying into <app-home>/bin")
    parser.add_argument("--daemon-only", action="store_true", help="Install/configure only herdr-keepd daemon and agent hooks (skip GUI mods, themes, layout, keys, programs)")
    parser.add_argument("--start-daemon", action="store_true", help="Restart herdr-keepd daemon in background after installing")
    parser.add_argument("--no-restart-daemon", action="store_true", help="Do not auto-restart an already-running daemon after installing (use when managed by launchd/systemd)")
    parser.add_argument("--no-check", action="store_true", help="Do not run herdr-app check on installed mods")
    parser.add_argument("--reset-layout-state", action="store_true", help="Clear cached layouts/.state/<layout>.json before activating")
    parser.add_argument("--activate", action="store_true", help="Switch the running Herdr window to the keep layout")
    args = parser.parse_args()

    root = repo_root()
    app_home = Path(os.path.expanduser(str(args.app_home))).resolve() if args.app_home else default_app_home()
    app_home.mkdir(parents=True, exist_ok=True)
    platform = resolve_platform(args.platform)

    schema_cfg = load_json(root / "protocol" / "schema_version.json", {})
    if isinstance(schema_cfg, dict) and schema_cfg:
        sync_client_schema_version(root, schema_cfg)

    manifest = load_json(root / "manifest.json", {})
    ledger_path = app_home / LEDGER_NAME
    ledger = load_json(ledger_path, {})
    if not isinstance(ledger, dict):
        ledger = {}

    ledger["name"] = manifest.get("name", "herdr-keep")
    ledger["version"] = manifest.get("version", "0.1.10")
    layout_name = manifest.get("layout", "keep")
    mods_dir = app_home / "mods"

    if not args.daemon_only:
        ledger["layout"] = layout_name
        ledger["themes"] = list(manifest.get("themes", []))
        ledger["mods"] = [m["name"] for m in manifest.get("mods", [])]

        # 1. Icons into keep-sidebar/icons FIRST (atomic copies)
        icons_src = root / "src" / "icons"
        icons_dest = app_home / "mods" / "keep-sidebar" / "icons"
        icons_dest.mkdir(parents=True, exist_ok=True)
        (icons_dest / "omo.svg").unlink(missing_ok=True)
        (icons_dest / "omo-native.png").unlink(missing_ok=True)
        for pat in ("*.svg", "*.png"):
            for icon_file in icons_src.glob(pat):
                copy_file_atomic(icon_file, icons_dest / icon_file.name)

        # 2. All 17 mods: write mod.json ("place": "none") FIRST atomically, then SDK/helpers, then main.js LAST
        #    so a running Herdr watcher never observes a mod folder before mod.json is on disk.
        schema_src = root / "src" / "keep_schema_version.js"
        client_src = root / "src" / "keep_client.js"
        core_src = root / "src" / "keep_core.js"
        i18n_src = root / "src" / "keep_i18n.js"
        browser_src = root / "src" / "keep_folder_browser.js"
        mods_dir.mkdir(parents=True, exist_ok=True)

        for entry in manifest.get("mods", []):
            mod_name = entry["name"]
            mod_dest = mods_dir / mod_name
            mod_dest.mkdir(parents=True, exist_ok=True)
            (mod_dest / "qa_shim.js").unlink(missing_ok=True)
            write_json(mod_dest / "mod.json", entry["manifest"])
            if schema_src.is_file():
                copy_file_atomic(schema_src, mod_dest / "keep_schema_version.js")
            if client_src.is_file():
                copy_file_atomic(client_src, mod_dest / "keep_client.js")
            copy_file_atomic(core_src, mod_dest / "keep_core.js")
            if i18n_src.is_file():
                copy_file_atomic(i18n_src, mod_dest / "keep_i18n.js")
            if entry.get("folderBrowser") and browser_src.is_file():
                copy_file_atomic(browser_src, mod_dest / "keep_folder_browser.js")
            copy_file_atomic(root / "mods" / mod_name / "main.js", mod_dest / "main.js")

        # 3. Themes, layout, and cached layout state validation AFTER all 17 mods are installed
        themes_dir = app_home / "themes"
        themes_dir.mkdir(parents=True, exist_ok=True)
        for theme_name in manifest.get("themes", []):
            copy_file_atomic(root / "themes" / f"{theme_name}.json", themes_dir / f"{theme_name}.json")

        layouts_dir = app_home / "layouts"
        layouts_dir.mkdir(parents=True, exist_ok=True)
        copy_file_atomic(root / "layouts" / f"{layout_name}.json", layouts_dir / f"{layout_name}.json")
        expected_mods = set(ledger["mods"])
        validate_or_clean_layout_state(app_home, layout_name, expected_mods, force_reset=args.reset_layout_state)

    # 4. Native Rust herdr-keepd daemon binary, POSIX fallback hook scripts & Claude session plugin
    bin_dest = app_home / "bin"
    bin_dest.mkdir(parents=True, exist_ok=True)
    (bin_dest / "herdr-hook-json.py").unlink(missing_ok=True)
    for script_name in ("herdr-hook-json.sh", "herdr-record-session.sh"):
        dst = bin_dest / script_name
        if (root / "bin" / script_name).is_file():
            copy_file_atomic(root / "bin" / script_name, dst)
            set_exec_bit(dst)

    daemon_name = "herdr-keepd.exe" if platform == "windows" else "herdr-keepd"
    daemon_dest = bin_dest / daemon_name
    run_daemon_bin: Path | None = daemon_dest if daemon_dest.is_file() else None
    hook_daemon_cmd = str(daemon_dest)
    daemon_installed = False
    daemon_source = "script-fallback"
    daemon_env = {**os.environ, "HERDR_APP_HOME": str(app_home)}
    daemon_was_running = is_daemon_running(daemon_dest, daemon_env)
    skip_restart = args.no_restart_daemon or os.environ.get("HERDR_KEEP_NO_RESTART_DAEMON") == "1"

    if args.use_path_daemon:
        if daemon_dest.is_file() or daemon_dest.is_symlink():
            if not skip_restart:
                subprocess.run([str(daemon_dest), "stop"], env=daemon_env, capture_output=True)
            daemon_dest.unlink(missing_ok=True)
        resolved = shutil.which(daemon_name)
        stable_libexec_bin = Path.home() / ".local" / "libexec" / "herdr-keepd" / daemon_name
        nix_profile_bin = Path.home() / ".nix-profile" / "bin" / daemon_name
        user_profile_bin = Path(f"/etc/profiles/per-user/{os.environ.get('USER', '')}/bin") / daemon_name
        if stable_libexec_bin.is_file():
            run_daemon_bin = stable_libexec_bin
            hook_daemon_cmd = str(stable_libexec_bin)
        elif nix_profile_bin.is_file():
            run_daemon_bin = nix_profile_bin
            hook_daemon_cmd = str(nix_profile_bin)
        elif user_profile_bin.is_file():
            run_daemon_bin = user_profile_bin
            hook_daemon_cmd = str(user_profile_bin)
        elif resolved:
            run_daemon_bin = Path(resolved)
            hook_daemon_cmd = resolved if not resolved.startswith("/nix/store/") else daemon_name
        else:
            print(f"ERROR: --use-path-daemon requested, but '{daemon_name}' was not found on PATH.", file=sys.stderr)
            return 1
        if not daemon_was_running:
            daemon_was_running = is_daemon_running(run_daemon_bin, daemon_env)
        daemon_installed = True
        daemon_source = "path"
    elif args.prebuilt_bin:
        pb = Path(os.path.expanduser(str(args.prebuilt_bin))).resolve()
        if not pb.is_file():
            print(f"ERROR: --prebuilt-bin not found: {pb}", file=sys.stderr)
            return 1
        if not skip_restart and daemon_dest.is_file():
            subprocess.run([str(daemon_dest), "stop"], env=daemon_env, capture_output=True)
        copy_file_atomic(pb, daemon_dest)
        if platform != "windows":
            set_exec_bit(daemon_dest)
        run_daemon_bin = daemon_dest
        hook_daemon_cmd = str(daemon_dest)
        daemon_installed = True
        daemon_source = "prebuilt-arg"
    elif not args.no_native:
        # Tier 1: Download verified prebuilt binary from GitHub Releases
        if not args.no_download:
            candidates = detect_release_assets(platform)
            if not candidates:
                print(
                    f"WARN: prebuilt download unavailable for platform={platform} arch={py_platform.machine()}; falling back to local cargo build.",
                    file=sys.stderr,
                )
            else:
                server_cfg = schema_cfg.get("server") if isinstance(schema_cfg, dict) else None
                server_rel = str((server_cfg or {}).get("release_version") or "0.1.10")
                tag = args.release_tag or f"v{server_rel}"
                base_url = args.release_base_url or f"https://github.com/{args.release_repo}/releases/download/{tag}"
                failures = []
                for asset_name in candidates:
                    ok, info = try_download_prebuilt_daemon(
                        base_url,
                        asset_name,
                        daemon_name,
                        daemon_dest,
                        platform,
                        daemon_env,
                        stop_existing=not skip_restart,
                    )
                    if ok:
                        run_daemon_bin = daemon_dest
                        hook_daemon_cmd = str(daemon_dest)
                        daemon_installed = True
                        daemon_source = "github-release"
                        break
                    failures.append(f"{asset_name}: {info}")
                if not daemon_installed:
                    print(
                        f"WARN: prebuilt download failed ({'; '.join(failures)}); falling back to local cargo build.",
                        file=sys.stderr,
                    )

        # Tier 2: Fall back to local `cargo build --release` when source checkout & toolchain exist
        if not daemon_installed:
            cargo_bin = shutil.which("cargo")
            manifest_toml = root / "server" / "Cargo.toml"
            if cargo_bin and manifest_toml.is_file():
                cargo_cmd = (
                    [os.environ.get("COMSPEC", "cmd.exe"), "/c", cargo_bin]
                    if platform == "windows" and cargo_bin.lower().endswith((".cmd", ".bat"))
                    else [cargo_bin]
                )
                try:
                    build_proc = subprocess.run(
                        [*cargo_cmd, "build", "--release", "--manifest-path", str(manifest_toml)],
                        capture_output=True,
                        text=True,
                    )
                except OSError as exc:
                    build_proc = subprocess.CompletedProcess(cargo_cmd, 1, "", str(exc))
                built_bin = root / "server" / "target" / "release" / daemon_name
                if build_proc.returncode == 0 and built_bin.is_file():
                    ok, reason = verify_daemon_binary(built_bin)
                    if ok:
                        if not skip_restart and daemon_dest.is_file():
                            subprocess.run([str(daemon_dest), "stop"], env=daemon_env, capture_output=True)
                        copy_file_atomic(built_bin, daemon_dest)
                        if platform != "windows":
                            set_exec_bit(daemon_dest)
                        run_daemon_bin = daemon_dest
                        hook_daemon_cmd = str(daemon_dest)
                        daemon_installed = True
                        daemon_source = "cargo-local"
                    else:
                        print(
                            f"WARN: locally built herdr-keepd failed verification ({reason}); falling back to POSIX shell hook script (herdr-hook-json.sh).",
                            file=sys.stderr,
                        )
                else:
                    print(
                        f"WARN: cargo build of herdr-keepd failed ({build_proc.stderr.strip()}); falling back to POSIX shell hook script (herdr-hook-json.sh).",
                        file=sys.stderr,
                    )
            else:
                print(
                    "WARN: cargo not found or source tree absent; falling back to POSIX shell hook script (herdr-hook-json.sh).",
                    file=sys.stderr,
                )

    ledger.pop("nativeHelper", None)
    ledger["daemonBin"] = str(run_daemon_bin) if daemon_installed and run_daemon_bin else None
    ledger["daemonSource"] = daemon_source
    has_daemon = daemon_installed or (run_daemon_bin is not None and run_daemon_bin.is_file())
    hook_exe = str(hook_daemon_cmd) if has_daemon else str(bin_dest / "herdr-hook-json.sh")
    hook_command = format_hook_cmd(hook_exe, "hook claude" if has_daemon else "claude")

    plugin_src = root / "agent-hooks" / "claude-plugin"
    plugin_dest = app_home / "agent-hooks" / "claude-plugin"
    (plugin_dest / ".claude-plugin").mkdir(parents=True, exist_ok=True)
    (plugin_dest / "hooks").mkdir(parents=True, exist_ok=True)
    copy_file_atomic(
        plugin_src / ".claude-plugin" / "plugin.json",
        plugin_dest / ".claude-plugin" / "plugin.json",
    )
    hooks_tmpl_text = (plugin_src / "hooks" / "hooks.json.tmpl").read_text(encoding="utf-8")
    try:
        hooks_obj = json.loads(hooks_tmpl_text)
        def _subst(v):
            if isinstance(v, str):
                return v.replace("{{HOOK_COMMAND}}", hook_command).replace("{{APP_HOME}}", str(app_home))
            if isinstance(v, list):
                return [_subst(x) for x in v]
            if isinstance(v, dict):
                return {k: _subst(val) for k, val in v.items()}
            return v
        write_json(plugin_dest / "hooks" / "hooks.json", _subst(hooks_obj))
    except ValueError:
        write_text_atomic(
            plugin_dest / "hooks" / "hooks.json",
            hooks_tmpl_text.replace("{{HOOK_COMMAND}}", hook_command).replace("{{APP_HOME}}", str(app_home)),
        )

    if args.app_home is None:
        gemini_dir = Path.home() / ".gemini"
        gemini_hooks_path = gemini_dir / "config" / "hooks.json"
        if gemini_hooks_path.is_file() or gemini_dir.exists() or shutil.which("agy"):
            existed = gemini_hooks_path.is_file()
            gemini_hooks = load_json(gemini_hooks_path, {}) if existed else {}
            if isinstance(gemini_hooks, dict):
                agy_hook_command = format_hook_cmd(hook_exe, "hook agy" if has_daemon else "agy")
                desired_herdr_session = {
                    "SessionStart": [{"type": "command", "command": agy_hook_command, "timeout": 5}],
                    "PreInvocation": [{"type": "command", "command": agy_hook_command, "timeout": 5}],
                }
                if "geminiHooksExisted" not in ledger:
                    ledger["geminiHooksExisted"] = existed
                if "geminiHooksBackup" not in ledger:
                    ledger["geminiHooksBackup"] = gemini_hooks.get("herdr-session", ABSENT)
                if gemini_hooks.get("herdr-session") != desired_herdr_session:
                    gemini_hooks["herdr-session"] = desired_herdr_session
                    write_json(gemini_hooks_path, gemini_hooks)

    # 5. Merge keys.json (layout:keep only) and programs.json non-destructively
    if not args.daemon_only:
        if not args.no_keys:
            merge_keys(app_home, root, platform, ledger)
        if not args.no_programs:
            merge_programs(app_home, root, ledger)

    write_json(ledger_path, ledger)
    if args.daemon_only:
        print(f"Configured herdr-keepd daemon ({hook_daemon_cmd}) and agent hooks at {app_home}")
    else:
        print(f"Installed {len(manifest.get('mods', []))} keep-* mods, layout '{layout_name}', and {len(manifest.get('themes', []))} themes ({platform}) to {app_home}")

    # 6. Check with herdr-app if available
    herdr_bin = shutil.which("herdr-app")
    if not args.daemon_only and not args.no_check:
        if not herdr_bin:
            print("WARN: 'herdr-app' not found in PATH; skipping 'herdr-app check'.", file=sys.stderr)
        else:
            env = dict(os.environ)
            env["HERDR_APP_HOME"] = str(app_home)
            for entry in manifest.get("mods", []):
                mod_path = mods_dir / entry["name"]
                proc = subprocess.run([herdr_bin, "check", str(mod_path)], env=env)
                if proc.returncode != 0:
                    print(f"ERROR: herdr-app check failed for {mod_path}", file=sys.stderr)
                    return proc.returncode
            print(f"herdr-app check passed for all {len(manifest.get('mods', []))} mods.")

    # 7. Start/restart herdr-keepd daemon when requested or when replacing a running daemon
    if args.start_daemon or (daemon_was_running and not skip_restart):
        if run_daemon_bin is None or not run_daemon_bin.is_file():
            print("WARN: herdr-keepd binary not installed; cannot start daemon.", file=sys.stderr)
        else:
            subprocess.run([str(run_daemon_bin), "stop"], env=daemon_env, capture_output=True)
            start_proc = subprocess.run([str(run_daemon_bin), "serve", "--daemon"], env=daemon_env, capture_output=True, text=True)
            if start_proc.returncode != 0:
                print(f"ERROR: herdr-keepd serve --daemon failed: {start_proc.stderr.strip()}", file=sys.stderr)
                return start_proc.returncode
            st_proc = subprocess.run([str(run_daemon_bin), "status", "--json"], env=daemon_env, capture_output=True, text=True)
            if st_proc.stdout.strip():
                print(f"herdr-keepd status: {st_proc.stdout.strip()}")

    # 8. Optionally activate layout
    if not args.daemon_only and args.activate:
        if not herdr_bin:
            print("WARN: 'herdr-app' not found in PATH; cannot activate layout.", file=sys.stderr)
        else:
            env = dict(os.environ)
            env["HERDR_APP_HOME"] = str(app_home)
            proc = subprocess.run([herdr_bin, "do", "layout.switch", "--name", layout_name], env=env, capture_output=True, text=True)
            if proc.stdout.strip():
                print(proc.stdout.strip())
            if proc.returncode != 0:
                err_txt = (proc.stderr or "").strip()
                if any(tok in err_txt.lower() for tok in ("socket", "not running", "connection refused", "connect", "no such file")):
                    print(
                        f"WARN: Herdr window is not currently running; files are installed. Launch Herdr and re-run with --activate or press Ctrl+Shift+L -> '{layout_name}'.",
                        file=sys.stderr,
                    )
                else:
                    if err_txt:
                        print(err_txt, file=sys.stderr)
                    return proc.returncode

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
