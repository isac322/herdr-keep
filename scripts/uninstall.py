#!/usr/bin/env python3
"""Uninstall herdr-keep from Herdr and restore prior keys/programs configuration."""

import argparse
import json
import os
import shutil
import subprocess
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


def load_json(path: Path, fallback):
    if not path.is_file():
        return fallback
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".tmp-{os.getpid()}-{path.name}"
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_json(path: Path, data) -> None:
    write_text_atomic(path, json.dumps(data, indent=2) + "\n")


def restore_sections(file_path: Path, backups: list, existed_flag) -> None:
    if not file_path.is_file():
        return
    has_any = any(bool(b) for _, b in backups)
    if not has_any:
        return
    data = load_json(file_path, {})
    if not isinstance(data, dict):
        return

    for section, backup in backups:
        if not backup:
            continue
        cur = data.get(section)
        if not isinstance(cur, dict):
            cur = {}
        for k, old_val in backup.items():
            if old_val == ABSENT:
                cur.pop(k, None)
            else:
                cur[k] = old_val
        if cur:
            data[section] = cur
        else:
            data.pop(section, None)

    if existed_flag is False and not data:
        file_path.unlink(missing_ok=True)
    else:
        write_json(file_path, data)


def main() -> int:
    parser = argparse.ArgumentParser(description="Uninstall herdr-keep from Herdr.")
    parser.add_argument("--app-home", type=Path, default=None, help="Target Herdr config folder (default: $HERDR_APP_HOME or ~/.config/herdr-app)")
    args = parser.parse_args()

    root = repo_root()
    app_home = Path(os.path.expanduser(str(args.app_home))).resolve() if args.app_home else default_app_home()
    ledger_path = app_home / LEDGER_NAME
    manifest = load_json(root / "manifest.json", {})
    ledger = load_json(ledger_path, {})
    if not isinstance(ledger, dict):
        ledger = {}

    mod_names = ledger.get("mods") or [m["name"] for m in manifest.get("mods", [])]
    layout_name = ledger.get("layout") or manifest.get("layout", "keep")
    theme_names = ledger.get("themes") or manifest.get("themes", ["keep", "keep-light"])

    for mod_name in mod_names:
        shutil.rmtree(app_home / "mods" / mod_name, ignore_errors=True)

    (app_home / "layouts" / f"{layout_name}.json").unlink(missing_ok=True)
    for theme_name in theme_names:
        (app_home / "themes" / f"{theme_name}.json").unlink(missing_ok=True)

    shutil.rmtree(app_home / "agent-hooks" / "claude-plugin", ignore_errors=True)
    hooks_dir = app_home / "agent-hooks"
    if hooks_dir.is_dir() and not any(hooks_dir.iterdir()):
        hooks_dir.rmdir()

    stopped_bins: set[Path] = set()
    for candidate in (
        ledger.get("daemonBin"),
        app_home / "bin" / "herdr-keepd",
        app_home / "bin" / "herdr-keepd.exe",
    ):
        if not candidate:
            continue
        bin_path = Path(str(candidate))
        if bin_path.is_file():
            resolved = bin_path.resolve()
            if resolved not in stopped_bins:
                stopped_bins.add(resolved)
                subprocess.run([str(bin_path), "stop"], capture_output=True)

    for script_name in ("herdr-keepd", "herdr-keepd.exe", "herdr-hook-json.sh", "herdr-hook-json.py", "herdr-record-session.sh"):
        (app_home / "bin" / script_name).unlink(missing_ok=True)

    if args.app_home is None and "geminiHooksBackup" in ledger:
        gemini_hooks_path = Path.home() / ".gemini" / "config" / "hooks.json"
        if gemini_hooks_path.is_file():
            gemini_hooks = load_json(gemini_hooks_path, None)
            if isinstance(gemini_hooks, dict):
                backup_val = ledger.get("geminiHooksBackup", ABSENT)
                if backup_val == ABSENT:
                    gemini_hooks.pop("herdr-session", None)
                else:
                    gemini_hooks["herdr-session"] = backup_val
                if ledger.get("geminiHooksExisted") is False and not gemini_hooks:
                    gemini_hooks_path.unlink(missing_ok=True)
                else:
                    write_json(gemini_hooks_path, gemini_hooks)

    restore_sections(
        app_home / "keys.json",
        [
            (ledger.get("keysSection") or "layout:keep", ledger.get("layoutKeysBackup", {})),
            ("global", ledger.get("keysBackup", {})),
        ],
        ledger.get("keysExisted"),
    )
    restore_sections(
        app_home / "programs.json",
        [("programs", ledger.get("programsBackup", {}))],
        ledger.get("programsExisted"),
    )

    ledger_path.unlink(missing_ok=True)
    print(f"Uninstalled herdr-keep from {app_home} (preserved settings, shared.json, view.json, and other mods).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
