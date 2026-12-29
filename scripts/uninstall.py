#!/usr/bin/env python3
"""Uninstall herdr-keep from Herdr and restore prior keys/programs configuration."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from install import (  # noqa: E402
    durable_preview_backup_path,
    ensure_preview_recovery_guard,
    is_canonical_rel_posix,
    is_installer_owned_preview,
    load_durable_preview_backup,
    preserve_legacy_recovery_candidate,
    remove_durable_preview_backup,
    restore_layout_preview_backup,
    uninstall_agent_hooks,
    write_owner_only_json_atomic,
)

ABSENT = "__ABSENT__"
LEDGER_NAME = ".herdr-keep-install.json"


def repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def default_app_home() -> Path:
    env_home = os.environ.get("HERDR_APP_HOME")
    if env_home:
        return Path(os.path.expanduser(env_home)).resolve()
    return (Path.home() / ".config" / "herdr-app").resolve()


def is_default_user_app_home(app_home: Path) -> bool:
    return app_home.resolve() == (Path.home() / ".config" / "herdr-app").resolve()


def load_json(path: Path, fallback):
    if not path.is_file():
        return fallback
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def write_text_atomic(path: Path, text: str, *, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    existing_mode = stat.S_IMODE(path.stat().st_mode) if path.exists() and not path.is_symlink() else None
    target_mode = mode if mode is not None else existing_mode
    tmp = path.parent / f".tmp-{os.getpid()}-{path.name}"
    try:
        if target_mode is not None:
            fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.chmod(tmp, target_mode)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(text)
            except BaseException:
                try:
                    os.close(fd)
                except OSError:
                    pass
                raise
        else:
            tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_json(path: Path, data, *, mode: int | None = None) -> None:
    write_text_atomic(path, json.dumps(data, indent=2) + "\n", mode=mode)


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


def git_global_config_target() -> Path:
    """File `git config --global` writes to (GIT_CONFIG_GLOBAL, else ~/.gitconfig, else existing XDG config)."""
    env_path = os.environ.get("GIT_CONFIG_GLOBAL")
    if env_path:
        return Path(os.path.expanduser(env_path))
    home_cfg = Path.home() / ".gitconfig"
    if home_cfg.exists() or home_cfg.is_symlink():
        return home_cfg
    xdg_root = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    xdg_cfg = xdg_root / "git" / "config"
    if xdg_cfg.exists() or xdg_cfg.is_symlink():
        return xdg_cfg
    return home_cfg


def remove_git_hook_include(git_bin: str | None, include_file: str, created_config: str | None = None) -> bool:
    """Removes exactly the `include.path = <include_file>` entry v0.1.15 added to the global git config. A config
    file that version itself created is deleted again once that entry was its only content."""
    if not git_bin:
        return False  # git is gone, not the line: tell the user rather than assume it was removed
    listed = subprocess.run(
        [git_bin, "config", "--global", "--get-all", "include.path"],
        capture_output=True,
        text=True,
    )
    if listed.returncode not in (0, 1):
        return False  # could not read the config: tell the user rather than assume the line is gone
    if include_file not in listed.stdout.splitlines():
        return True
    target = git_global_config_target()
    if target.is_symlink():
        return False
    proc = subprocess.run(
        [git_bin, "config", "--global", "--fixed-value", "--unset-all", "include.path", include_file],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return False
    if created_config == str(target) and target.is_file() and not target.read_text(encoding="utf-8").strip():
        target.unlink()
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description="Uninstall herdr-keep from Herdr.")
    parser.add_argument("--app-home", type=Path, default=None, help="Target Herdr config folder (default: $HERDR_APP_HOME or ~/.config/herdr-app)")
    parser.add_argument("--daemon-only", action="store_true", help="Remove only herdr-keepd daemon and agent hooks (preserve GUI mods, themes, layout, keys, programs)")
    parser.add_argument("--no-restart-daemon", action="store_true", help="Do not stop/restart herdr-keepd during uninstall (use when managed externally)")
    args = parser.parse_args()

    root = repo_root()
    app_home = Path(os.path.expanduser(str(args.app_home))).resolve() if args.app_home else default_app_home()
    ledger_path = app_home / LEDGER_NAME
    manifest = load_json(root / "manifest.json", {})
    ledger = load_json(ledger_path, {})
    if not isinstance(ledger, dict):
        ledger = {}

    layout_name = ledger.get("layout") or manifest.get("layout", "keep")
    skip_daemon_stop = args.no_restart_daemon or os.environ.get("HERDR_KEEP_NO_RESTART_DAEMON") == "1"

    if not args.daemon_only:
        mod_names = ledger.get("mods") or [m["name"] for m in manifest.get("mods", [])]
        theme_names = ledger.get("themes") or manifest.get("themes", ["keep", "keep-light"])

        for mod_name in mod_names:
            shutil.rmtree(app_home / "mods" / mod_name, ignore_errors=True)

        (app_home / "layouts" / f"{layout_name}.json").unlink(missing_ok=True)
        (app_home / "layouts" / ".state" / f"{layout_name}.json").unlink(missing_ok=True)
        durable_backup = load_durable_preview_backup(app_home)
        durable_released = isinstance(durable_backup, dict) and durable_backup.get("released") is True
        durable_raw_path = (
            durable_backup.get("path")
            if isinstance(durable_backup, dict) and isinstance(durable_backup.get("path"), str)
            else None
        )
        durable_path = durable_raw_path if (durable_raw_path is not None and not durable_released) else None
        durable_gen = (
            durable_backup.get("gen")
            if isinstance(durable_backup, dict) and isinstance(durable_backup.get("gen"), str)
            else None
        )
        ledger_preview = ledger.get("layoutPreview")
        ledger_preview = ledger_preview if isinstance(ledger_preview, str) and ledger_preview else None
        ledger_gen = ledger.get("layoutPreviewBackupGen")
        ledger_gen = ledger_gen if isinstance(ledger_gen, str) and ledger_gen else None

        retire_durable = durable_released
        reconciled_ledger_preview = False

        if durable_released and (
            (durable_gen is not None and ledger_gen is not None and durable_gen == ledger_gen)
            or (ledger_preview is not None and durable_raw_path == ledger_preview)
        ):
            # Interrupted post-commit release already restored or relinquished the preview; keep target intact.
            reconciled_ledger_preview = True

        if isinstance(durable_path, str) and is_canonical_rel_posix(durable_path) is not None:
            guarded_durable, guard_changed = ensure_preview_recovery_guard(
                app_home,
                durable_path,
                durable_backup,
                ledger.get("layoutPreviewSha256s") if ledger_preview == durable_path else None,
            )
            if guard_changed and guarded_durable is not None:
                durable_backup = guarded_durable
                write_owner_only_json_atomic(durable_preview_backup_path(app_home), durable_backup)
            if restore_layout_preview_backup(app_home, durable_path, durable_backup):
                retire_durable = True
                durable_backup = {**durable_backup, "released": True}
                write_owner_only_json_atomic(durable_preview_backup_path(app_home), durable_backup)
                durable_released = True
                if ledger_preview == durable_path:
                    reconciled_ledger_preview = True

        if ledger_preview is not None and not reconciled_ledger_preview:
            posix_rel = is_canonical_rel_posix(ledger_preview)
            if posix_rel is not None:
                target_preview = app_home / Path(*posix_rel.parts)
                inline_backup = ledger.get("layoutPreviewBackup")
                inline_released = (
                    isinstance(inline_backup, dict)
                    and inline_backup.get("released") is True
                    and inline_backup.get("path") == ledger_preview
                )
                if not inline_released:
                    guarded_inline, inline_guard_changed = ensure_preview_recovery_guard(
                        app_home,
                        ledger_preview,
                        inline_backup,
                        ledger.get("layoutPreviewSha256s"),
                    )
                    if inline_guard_changed and guarded_inline is not None:
                        inline_backup = guarded_inline
                        ledger["layoutPreviewBackup"] = inline_backup
                        if ledger_path.is_file():
                            write_json(ledger_path, ledger, mode=0o600)
                    if restore_layout_preview_backup(app_home, ledger_preview, inline_backup):
                        if isinstance(inline_backup, dict) and inline_backup.get("path") == ledger_preview:
                            ledger["layoutPreviewBackup"] = {**inline_backup, "released": True}
                            if ledger_path.is_file():
                                write_json(ledger_path, ledger, mode=0o600)
                    elif is_installer_owned_preview(target_preview, ledger.get("layoutPreviewSha256s")):
                        if not ledger.get("layoutPreviewSha256s") and (
                            target_preview.is_file() or target_preview.is_symlink()
                        ):
                            preserve_legacy_recovery_candidate(
                                app_home,
                                ledger_preview,
                                target_preview,
                                {},
                                "",
                                reason="unverified-legacy-pre-unlink",
                                committed=True,
                            )
                        target_preview.unlink(missing_ok=True)
                reconciled_ledger_preview = True

        for theme_name in theme_names:
            (app_home / "themes" / f"{theme_name}.json").unlink(missing_ok=True)

        if reconciled_ledger_preview or retire_durable:
            # Mark durable backup released first, clear ledger preview fields, then remove the backup file.
            if retire_durable and isinstance(durable_backup, dict) and not durable_released:
                write_owner_only_json_atomic(durable_preview_backup_path(app_home), {**durable_backup, "released": True})
            for k in (
                "layoutPreview",
                "layoutPreviewSha256s",
                "layoutPreviewBackup",
                "layoutPreviewBackupFile",
                "layoutPreviewBackupGen",
            ):
                ledger.pop(k, None)
            if ledger_path.is_file():
                write_json(ledger_path, ledger)
            if retire_durable:
                remove_durable_preview_backup(app_home)

    shutil.rmtree(app_home / "agent-hooks" / "claude-plugin", ignore_errors=True)
    hooks_dir = app_home / "agent-hooks"
    if hooks_dir.is_dir() and not any(hooks_dir.iterdir()):
        hooks_dir.rmdir()

    if not skip_daemon_stop:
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
                    try:
                        subprocess.run(
                            [str(bin_path), "stop"],
                            env={**os.environ, "HERDR_APP_HOME": str(app_home)},
                            capture_output=True,
                            timeout=5,
                        )
                    except (OSError, subprocess.SubprocessError):
                        pass

    for script_name in ("herdr-keepd", "herdr-keepd.exe", "herdr-hook-json.sh", "herdr-hook-json.py", "herdr-record-session.sh"):
        (app_home / "bin" / script_name).unlink(missing_ok=True)

    legacy_include = ledger.get("gitHookInclude")
    if legacy_include and not remove_git_hook_include(shutil.which("git"), legacy_include, ledger.get("gitConfigCreated")):
        print(
            f"WARN: remove `[include] path = {legacy_include}` from your global git config manually.",
            file=sys.stderr,
        )
    git_hook_file = ledger.get("gitHookFile") or legacy_include or str(app_home / "git" / "herdr-keep.gitconfig")
    Path(git_hook_file).unlink(missing_ok=True)
    (app_home / "git" / "herdr-keep-omp.ts").unlink(missing_ok=True)
    git_hook_dir = app_home / "git"
    if git_hook_dir.is_dir() and not any(git_hook_dir.iterdir()):
        git_hook_dir.rmdir()

    if "geminiHooksBackup" in ledger:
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

    if is_default_user_app_home(app_home) and "codexHooksBackup" in ledger:
        codex_hooks_path = Path.home() / ".codex" / "hooks.json"
        if codex_hooks_path.is_file():
            codex_hooks = load_json(codex_hooks_path, None)
            if isinstance(codex_hooks, dict):
                backup_val = ledger.get("codexHooksBackup", ABSENT)
                if isinstance(backup_val, dict):
                    for k, old_val in backup_val.items():
                        if old_val == ABSENT:
                            codex_hooks.pop(k, None)
                        else:
                            codex_hooks[k] = old_val
                elif backup_val == ABSENT:
                    codex_hooks.pop("herdr-session", None)
                else:
                    codex_hooks["herdr-session"] = backup_val
                if ledger.get("codexHooksExisted") is False and not codex_hooks:
                    codex_hooks_path.unlink(missing_ok=True)
                else:
                    write_json(codex_hooks_path, codex_hooks)

    uninstall_agent_hooks(ledger)

    if args.daemon_only:
        for k in ("daemonBin", "daemonSource", "geminiHooksBackup", "geminiHooksExisted", "codexHooksBackup", "codexHooksExisted", "agentHooks", "gitHookFile", "gitHookInclude", "gitConfigCreated"):
            ledger.pop(k, None)
        if ledger.get("mods"):
            write_json(ledger_path, ledger)
        else:
            ledger_path.unlink(missing_ok=True)
        print(f"Uninstalled herdr-keepd daemon and agent hooks from {app_home} (preserved GUI mods, layout, themes, keys, programs).")
        return 0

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
