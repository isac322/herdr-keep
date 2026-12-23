#!/usr/bin/env python3
"""Install the herdr-keep skin, themes, layout, hooks, and mods into Herdr."""

from __future__ import annotations

import argparse
import base64
import filecmp
import hashlib
import json
import os
import platform as py_platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath, PureWindowsPath

ABSENT = "__ABSENT__"
LEDGER_NAME = ".herdr-keep-install.json"
PREVIEW_BACKUP_DIR_NAME = ".herdr-keep-backups"
PREVIEW_BACKUP_FILE_NAME = "layout-preview-backup.json"
PREVIEW_RECOVERY_CANDIDATE_FILE_NAME = "layout-preview-recovery-candidate.json"
PREVIEW_BACKUP_REL = f"{PREVIEW_BACKUP_DIR_NAME}/{PREVIEW_BACKUP_FILE_NAME}"


def repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def default_app_home() -> Path:
    env_home = os.environ.get("HERDR_APP_HOME")
    if env_home:
        return Path(os.path.expanduser(env_home)).resolve()
    return (Path.home() / ".config" / "herdr-app").resolve()


def is_default_user_app_home(app_home: Path) -> bool:
    return app_home.resolve() == (Path.home() / ".config" / "herdr-app").resolve()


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


# The heavier faces of Herdr's interface font, with their license.
UI_FONT_FILES = ("Geist-Medium.ttf", "Geist-SemiBold.ttf", "OFL.txt")


def ensure_owner_writable(path: Path) -> None:
    mode = path.stat().st_mode
    if not (mode & stat.S_IWUSR):
        path.chmod(mode | stat.S_IWUSR)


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
        if path.exists() and not path.is_symlink():
            ensure_owner_writable(path)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_json(path: Path, data, *, mode: int | None = None) -> None:
    write_text_atomic(path, json.dumps(data, indent=2) + "\n", mode=mode)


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


def collect_layout_constraints(node, out=None) -> dict:
    if out is None:
        out = {}
    if isinstance(node, dict):
        nid = node.get("id")
        if nid in ("sidebar", "panel"):
            out[nid] = (node.get("min"), node.get("max"))
        for child in node.get("children") or []:
            collect_layout_constraints(child, out)
    return out


def resolve_layout_preview_rel(layout_data: dict) -> Path | None:
    raw = layout_data.get("preview")
    if raw is None:
        return None
    posix_rel = is_canonical_rel_posix(raw)
    if posix_rel is None:
        raise ValueError(f"layout 'preview' must be a canonical relative POSIX/native-safe path: {raw!r}")
    return Path(*posix_rel.parts)


def is_canonical_rel_posix(raw: object) -> PurePosixPath | None:
    """Validate that raw is a canonical relative POSIX path safe on both POSIX and Windows."""
    if not isinstance(raw, str) or not raw or raw != raw.strip():
        return None
    if "\\" in raw or ":" in raw or "\x00" in raw or raw.startswith("/") or raw.endswith("/"):
        return None
    posix_rel = PurePosixPath(raw)
    if (
        posix_rel.is_absolute()
        or posix_rel.as_posix() != raw
        or ".." in posix_rel.parts
        or "." in posix_rel.parts
        or posix_rel.parts in ((), (".",))
    ):
        return None
    win_rel = PureWindowsPath(raw)
    if win_rel.is_absolute() or win_rel.drive or win_rel.root:
        return None
    return posix_rel


def durable_preview_backup_path(app_home: Path) -> Path:
    return app_home / PREVIEW_BACKUP_DIR_NAME / PREVIEW_BACKUP_FILE_NAME


def preview_recovery_candidate_path(app_home: Path) -> Path:
    return app_home / PREVIEW_BACKUP_DIR_NAME / PREVIEW_RECOVERY_CANDIDATE_FILE_NAME


def build_preview_backup_payload(
    preview_rel_str: str,
    src: Path,
    installed_hashes: list[str],
    gen: str | None = None,
) -> dict | None:
    backup_gen = gen if isinstance(gen, str) and gen else os.urandom(8).hex()
    if src.is_symlink():
        return {
            "path": preview_rel_str,
            "symlink": os.readlink(src),
            "installedSha256s": installed_hashes,
            "gen": backup_gen,
        }
    if src.is_file():
        return {
            "path": preview_rel_str,
            "b64": base64.b64encode(src.read_bytes()).decode("ascii"),
            "mode": stat.S_IMODE(src.stat().st_mode),
            "installedSha256s": installed_hashes,
            "gen": backup_gen,
        }
    return None


def ensure_preview_recovery_guard(
    app_home: Path,
    preview_rel_str: str,
    backup: object,
    extra_hashes: object = None,
    rollback: "RollbackManager | None" = None,
) -> tuple[dict | None, bool]:
    """Ensure a legacy backup carries a recovery digest guard and preserves unverified bytes before first restore."""
    if not isinstance(backup, dict) or backup.get("path") != preview_rel_str or backup.get("released") is True:
        return None, False
    existing = backup.get("installedSha256s")
    if isinstance(existing, list) and existing:
        return backup, False
    guard = _merged_hashes(extra_hashes)
    if not guard:
        posix_rel = is_canonical_rel_posix(preview_rel_str)
        if posix_rel is not None:
            target = app_home / Path(*posix_rel.parts)
            if target.is_file() and not target.is_symlink():
                preserve_legacy_recovery_candidate(
                    app_home,
                    preview_rel_str,
                    target,
                    backup,
                    "",
                    rollback=rollback,
                    reason="unverified-legacy-pre-restore",
                    committed=True,
                )
                guard = [sha256_bytes(target.read_bytes())]
    if not guard:
        guard = ["__legacy-restored__"]
    return {**backup, "installedSha256s": guard}, True


def load_preview_recovery_candidate(app_home: Path) -> dict | None:
    candidate_path = preview_recovery_candidate_path(app_home)
    if not candidate_path.is_file() or candidate_path.is_symlink():
        return None
    try:
        data = json.loads(candidate_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def mark_legacy_recovery_candidate_committed(
    app_home: Path,
    preview_rel_str: str,
    rollback: "RollbackManager | None" = None,
) -> None:
    candidate_path = preview_recovery_candidate_path(app_home)
    existing = load_preview_recovery_candidate(app_home)
    if not isinstance(existing, dict) or existing.get("path") != preview_rel_str or existing.get("committed") is True:
        return
    updated = {**existing, "committed": True}
    if rollback is not None:
        rollback.track_dir(candidate_path.parent)
        rollback.snapshot_file(candidate_path)
    write_owner_only_json_atomic(candidate_path, updated)


def _candidate_matches_payload(candidate: dict, payload: dict) -> bool:
    if isinstance(candidate.get("symlink"), str) and isinstance(payload.get("symlink"), str):
        return candidate["symlink"] == payload["symlink"]
    if isinstance(candidate.get("b64"), str) and isinstance(payload.get("b64"), str):
        return candidate["b64"] == payload["b64"]
    return False


def preserve_legacy_recovery_candidate(
    app_home: Path,
    preview_rel_str: str,
    dst_preview: Path,
    src_backup: dict,
    bundled_sha: str,
    rollback: "RollbackManager | None" = None,
    reason: str = "unverified-legacy-pre-upgrade",
    committed: bool = False,
) -> None:
    """Save unverified legacy on-disk preview bytes before overwriting during upgrade or restore without clobbering uncommitted candidates."""
    candidate_path = preview_recovery_candidate_path(app_home)
    existing = load_preview_recovery_candidate(app_home)

    current_payload: dict | None = None
    if dst_preview.is_symlink() or dst_preview.is_file():
        matches_src = False
        if dst_preview.is_symlink():
            matches_src = isinstance(src_backup.get("symlink"), str) and os.readlink(dst_preview) == src_backup["symlink"]
        else:
            on_disk_bytes = dst_preview.read_bytes()
            matches_src = (bool(bundled_sha) and sha256_bytes(on_disk_bytes) == bundled_sha) or (
                isinstance(src_backup.get("b64"), str) and on_disk_bytes == base64.b64decode(src_backup["b64"])
            )
        if not matches_src:
            built = build_preview_backup_payload(preview_rel_str, dst_preview, [])
            if built is not None:
                built.pop("installedSha256s", None)
                built.pop("gen", None)
                built["reason"] = reason
                current_payload = built

    if isinstance(existing, dict) and existing.get("path") == preview_rel_str and existing.get("committed") is not True:
        pending_shas = _merged_hashes(existing.get("pendingBundledSha256s"), [bundled_sha])
        updated = {**existing, "pendingBundledSha256s": pending_shas}
        if committed:
            updated["committed"] = True
        if current_payload is not None:
            on_disk_is_pending_bundle = (
                dst_preview.is_file()
                and not dst_preview.is_symlink()
                and sha256_bytes(dst_preview.read_bytes()) in _merged_hashes(existing.get("pendingBundledSha256s"))
            )
            if not on_disk_is_pending_bundle and not _candidate_matches_payload(existing, current_payload):
                extras = [
                    item
                    for item in (existing.get("additionalCandidates") or [])
                    if isinstance(item, dict)
                ]
                if not any(_candidate_matches_payload(item, current_payload) for item in extras):
                    extras.append(current_payload)
                updated["additionalCandidates"] = extras
        if rollback is not None:
            rollback.track_dir(candidate_path.parent)
            rollback.snapshot_file(candidate_path)
        write_owner_only_json_atomic(candidate_path, updated)
        return

    if current_payload is None:
        return

    candidate = {
        **current_payload,
        "pendingBundledSha256s": _merged_hashes([bundled_sha]),
        "committed": committed,
    }
    if isinstance(existing, dict):
        prev_entries = [item for item in (existing.get("previousCandidates") or []) if isinstance(item, dict)]
        prev_snapshot = {
            k: v
            for k, v in existing.items()
            if k not in ("previousCandidates", "additionalCandidates")
        }
        prev_entries.append(prev_snapshot)
        for item in existing.get("additionalCandidates") or []:
            if isinstance(item, dict) and not any(_candidate_matches_payload(p, item) for p in prev_entries):
                prev_entries.append(item)
        candidate["previousCandidates"] = prev_entries

    if rollback is not None:
        rollback.track_dir(candidate_path.parent)
        rollback.snapshot_file(candidate_path)
    write_owner_only_json_atomic(candidate_path, candidate)


def write_owner_only_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    tmp = path.parent / f".tmp-{os.getpid()}-{path.name}"
    text = json.dumps(data, indent=2) + "\n"
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.chmod(tmp, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def load_durable_preview_backup(app_home: Path) -> dict | None:
    backup_path = durable_preview_backup_path(app_home)
    if not backup_path.is_file() or backup_path.is_symlink():
        return None
    try:
        data = json.loads(backup_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def remove_durable_preview_backup(app_home: Path, rollback: "RollbackManager | None" = None) -> None:
    backup_path = durable_preview_backup_path(app_home)
    if backup_path.is_file() or backup_path.is_symlink():
        if rollback is not None:
            rollback.snapshot_file(backup_path)
        backup_path.unlink(missing_ok=True)
    backup_dir = backup_path.parent
    if backup_dir.is_dir() and not backup_dir.is_symlink() and not any(backup_dir.iterdir()):
        try:
            backup_dir.rmdir()
        except OSError:
            pass


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def is_installer_owned_preview(target: Path, hashes: object) -> bool:
    """Return True when target still matches one of the bundled preview digests (or legacy untracked hashes)."""
    if not isinstance(hashes, list) or not hashes:
        return True
    if target.is_symlink() or not target.is_file():
        return False
    return sha256_bytes(target.read_bytes()) in hashes


def _merged_hashes(*sources: object) -> list[str]:
    out: list[str] = []
    for src in sources:
        if isinstance(src, list):
            for item in src:
                if isinstance(item, str) and item and item not in out:
                    out.append(item)
    return out


def restore_layout_preview_backup(
    app_home: Path,
    preview_rel_str: str,
    backup: object,
    rollback: "RollbackManager | None" = None,
) -> bool:
    if not isinstance(backup, dict) or backup.get("path") != preview_rel_str or backup.get("released") is True:
        return False
    posix_rel = is_canonical_rel_posix(preview_rel_str)
    if posix_rel is None:
        return False
    if "symlink" not in backup and "b64" not in backup:
        return False
    target = app_home / Path(*posix_rel.parts)
    if (
        (target.exists() or target.is_symlink())
        and isinstance(backup.get("installedSha256s"), list)
        and backup["installedSha256s"]
    ):
        if not is_installer_owned_preview(target, backup["installedSha256s"]):
            # Target already holds the user's restored or subsequently edited asset; do not overwrite it.
            return True
    if isinstance(backup.get("symlink"), str):
        if rollback is not None:
            rollback.snapshot_file(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_link = target.parent / f".tmp-{os.getpid()}-link-{target.name}"
        try:
            tmp_link.unlink(missing_ok=True)
            os.symlink(backup["symlink"], tmp_link)
            os.replace(tmp_link, target)
        except OSError:
            tmp_link.unlink(missing_ok=True)
            raise
        return True
    if isinstance(backup.get("b64"), str):
        raw_bytes = base64.b64decode(backup["b64"].encode("ascii"))
        raw_mode = backup.get("mode")
        mode = int(raw_mode) & 0o7777 if isinstance(raw_mode, int) and not isinstance(raw_mode, bool) else 0o644
        if rollback is not None:
            rollback.snapshot_file(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.parent / f".tmp-{os.getpid()}-{target.name}"
        try:
            fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(raw_bytes)
            except BaseException:
                try:
                    os.close(fd)
                except OSError:
                    pass
                raise
            os.chmod(tmp, mode)
            if target.exists() and not target.is_symlink():
                ensure_owner_writable(target)
            os.replace(tmp, target)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        return True
    return False


def validate_or_clean_layout_state(
    app_home: Path,
    layout_name: str,
    expected_mods: set,
    force_reset: bool = False,
    rollback: "RollbackManager | None" = None,
    expected_layout: dict | None = None,
) -> bool:
    state_path = app_home / "layouts" / ".state" / f"{layout_name}.json"
    if not state_path.is_file():
        return False
    if force_reset:
        if rollback is not None:
            rollback.snapshot_file(state_path)
        state_path.unlink(missing_ok=True)
        print(f"Reset cached layout state: {state_path}")
        return True
    reason = None
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        # Real herdr-app persists .state/<layout>.json as {"nodes": {...}, "file": <layout_doc>}.
        layout_doc = data.get("file") if isinstance(data, dict) and isinstance(data.get("file"), dict) else data
        root = layout_doc.get("root", layout_doc) if isinstance(layout_doc, dict) else None
        if not isinstance(root, dict):
            reason = "invalid layout state root"
        else:
            ids = collect_node_ids(root)
            required_ids = {
                "sidebar",
                "work",
                "header",
                "statusbar",
                "work-content",
                "work-stage",
                "work-stage-row",
                "terminal-col",
                "active-tab",
                "file-stage",
                "file-stage-bottom",
                "project-home",
            }
            if not required_ids.issubset(ids):
                reason = f"missing required nodes {sorted(required_ids - ids)}"
            else:
                exp_root = expected_layout.get("root", expected_layout) if isinstance(expected_layout, dict) else None
                exp_counts = collect_mod_counts(exp_root) if isinstance(exp_root, dict) else {}
                dups = {
                    m: c
                    for m, c in collect_mod_counts(root).items()
                    if m in expected_mods and c > max(1, exp_counts.get(m, 1))
                }
                if dups:
                    reason = f"duplicated mod nodes detected ({dups})"
                elif isinstance(expected_layout, dict):
                    exp_root = expected_layout.get("root", expected_layout)
                    exp_c = collect_layout_constraints(exp_root)
                    cur_c = collect_layout_constraints(root)
                    drifted = [nid for nid, bounds in exp_c.items() if cur_c.get(nid) != bounds]
                    if drifted:
                        reason = f"stale layout constraints for {drifted}"
                    elif exp_root.get("toast") != root.get("toast"):
                        reason = f"toast mod changed ({root.get('toast')!r} != {exp_root.get('toast')!r})"
    except Exception as exc:
        reason = f"corrupt JSON ({exc})"

    if reason:
        if rollback is not None:
            rollback.snapshot_file(state_path)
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


_GEMINI_CLI_HOOK_EVENTS: tuple[tuple[str, str], ...] = (
    ("SessionStart", "session_start"),
    ("BeforeAgent", "before_agent"),
    ("BeforeTool", "before_tool"),
    ("AfterAgent", "after_agent"),
    ("Notification", "notification"),
    ("SessionEnd", "session_end"),
)

_CURSOR_HOOK_EVENTS: tuple[tuple[str, str], ...] = (
    ("sessionStart", "session_start"),
    ("beforeSubmitPrompt", "before_submit_prompt"),
    ("preToolUse", "pre_tool_use"),
    ("stop", "stop"),
    ("sessionEnd", "session_end"),
)

_COPILOT_HOOK_EVENTS: tuple[tuple[str, str], ...] = (
    ("sessionStart", "session_start"),
    ("userPromptSubmitted", "working"),
    ("preToolUse", "working"),
    ("agentStop", "done"),
    ("sessionEnd", "idle"),
)


def _is_herdr_keep_hook_cmd(command: object, agent: str) -> bool:
    if not isinstance(command, str):
        return False
    pat = rf'(?:herdr-keepd(?:\.exe)?"?\s+hook|herdr-hook-json\.(?:sh|py)"?)\s+{re.escape(agent)}(?:\s|$)'
    return bool(re.search(pat, command))


def _agent_hook_cmd(hook_exe: str, has_daemon: bool, agent: str, event: str | None = None) -> str:
    parts: list[str] = ["hook", agent] if has_daemon else [agent]
    if event:
        parts.extend(["--event", event])
    return format_hook_cmd(hook_exe, " ".join(parts))


def _strip_gemini_cli_herdr_hooks(hooks_obj: dict) -> dict:
    cleaned: dict = {}
    for ev, entries in hooks_obj.items():
        if not isinstance(entries, list):
            cleaned[ev] = entries
            continue
        kept = []
        for entry in entries:
            if not isinstance(entry, dict) or not isinstance(entry.get("hooks"), list):
                kept.append(entry)
                continue
            rem = [
                h
                for h in entry["hooks"]
                if not (
                    isinstance(h, dict)
                    and (h.get("name") == "herdr-keep" or _is_herdr_keep_hook_cmd(h.get("command"), "gemini"))
                )
            ]
            if rem:
                kept.append({**entry, "hooks": rem})
        if kept:
            cleaned[ev] = kept
    return cleaned


def _strip_cursor_herdr_hooks(hooks_obj: dict) -> dict:
    cleaned: dict = {}
    for ev, entries in hooks_obj.items():
        if not isinstance(entries, list):
            cleaned[ev] = entries
            continue
        kept = [
            entry
            for entry in entries
            if not (isinstance(entry, dict) and _is_herdr_keep_hook_cmd(entry.get("command"), "cursor"))
        ]
        if kept:
            cleaned[ev] = kept
    return cleaned


def uninstall_agent_hooks(
    ledger: dict,
    rollback: RollbackManager | None = None,
    *,
    remove_gemini_cli: bool = True,
    remove_cursor: bool = True,
    remove_copilot: bool = True,
    remove_grok: bool = True,
) -> None:
    meta = ledger.get("agentHooks")
    if not isinstance(meta, dict):
        return
    home = Path.home()

    if remove_copilot and meta.get("copilotHookFile"):
        p = Path(str(meta["copilotHookFile"]))
        if rollback is not None:
            rollback.snapshot_file(p)
        if "copilotHookBackup" in meta:
            backup_val = meta["copilotHookBackup"]
            if backup_val == ABSENT:
                p.unlink(missing_ok=True)
            else:
                write_text_atomic(p, str(backup_val))
        else:
            p.unlink(missing_ok=True)
        meta.pop("copilotHookFile", None)
        meta.pop("copilotHookBackup", None)

    if remove_grok and meta.get("grokHookFile"):
        p = Path(str(meta["grokHookFile"]))
        if rollback is not None:
            rollback.snapshot_file(p)
        if "grokHookBackup" in meta:
            backup_val = meta["grokHookBackup"]
            if backup_val == ABSENT:
                p.unlink(missing_ok=True)
            else:
                write_text_atomic(p, str(backup_val))
        else:
            p.unlink(missing_ok=True)
        meta.pop("grokHookFile", None)
        meta.pop("grokHookBackup", None)

    if remove_gemini_cli and "geminiSettingsExisted" in meta:
        settings_path = Path(str(meta.get("geminiSettingsFile") or (home / ".gemini" / "settings.json")))
        if settings_path.is_file():
            try:
                settings = load_json(settings_path, None)
            except ValueError:
                settings = None
            if isinstance(settings, dict) and isinstance(settings.get("hooks"), dict):
                if rollback is not None:
                    rollback.snapshot_file(settings_path)
                cleaned = _strip_gemini_cli_herdr_hooks(settings["hooks"])
                if cleaned:
                    settings["hooks"] = cleaned
                elif not meta.get("geminiSettingsHadHooks", True):
                    settings.pop("hooks", None)
                else:
                    settings["hooks"] = {}
                if meta.get("geminiSettingsExisted") is False and not settings:
                    settings_path.unlink(missing_ok=True)
                else:
                    if rollback is not None:
                        write_json_tracked(settings_path, settings, rollback)
                    else:
                        write_json(settings_path, settings)
        meta.pop("geminiSettingsExisted", None)
        meta.pop("geminiSettingsHadHooks", None)
        meta.pop("geminiSettingsFile", None)

    if remove_cursor and "cursorHooksExisted" in meta:
        cursor_path = Path(str(meta.get("cursorHooksFile") or (home / ".cursor" / "hooks.json")))
        if cursor_path.is_file():
            try:
                data = load_json(cursor_path, None)
            except ValueError:
                data = None
            if isinstance(data, dict) and isinstance(data.get("hooks"), dict):
                if rollback is not None:
                    rollback.snapshot_file(cursor_path)
                cleaned = _strip_cursor_herdr_hooks(data["hooks"])
                if cleaned:
                    data["hooks"] = cleaned
                else:
                    data.pop("hooks", None)
                if not meta.get("cursorHooksHadVersion", True) and data == {"version": 1}:
                    data.pop("version", None)
                if meta.get("cursorHooksExisted") is False and not data:
                    cursor_path.unlink(missing_ok=True)
                else:
                    if rollback is not None:
                        write_json_tracked(cursor_path, data, rollback)
                    else:
                        write_json(cursor_path, data)
        meta.pop("cursorHooksExisted", None)
        meta.pop("cursorHooksHadVersion", None)
        meta.pop("cursorHooksFile", None)

    if not meta:
        ledger.pop("agentHooks", None)


def install_agent_hooks(
    hook_exe: str,
    has_daemon: bool,
    mode: str,
    app_home: Path,
    ledger: dict,
    rollback: RollbackManager,
) -> None:
    if mode == "off":
        uninstall_agent_hooks(ledger, rollback)
        return

    auto_allowed = mode == "on" or (mode == "auto" and is_default_user_app_home(app_home))
    if not auto_allowed:
        return

    home = Path.home()
    meta = ledger.setdefault("agentHooks", {})
    if not isinstance(meta, dict):
        meta = {}
        ledger["agentHooks"] = meta

    # 1. GitHub Copilot CLI (~/.copilot/hooks/herdr-keep.json)
    if mode == "on" or (home / ".copilot").exists() or bool(shutil.which("copilot")):
        copilot_path = home / ".copilot" / "hooks" / "herdr-keep.json"
        rollback.track_dir(home / ".copilot")
        rollback.track_dir(copilot_path.parent)
        rollback.snapshot_file(copilot_path)
        if "copilotHookBackup" not in meta:
            meta["copilotHookBackup"] = (
                copilot_path.read_text(encoding="utf-8") if copilot_path.is_file() else ABSENT
            )
        desired_copilot = {
            "version": 1,
            "hooks": {
                ev: [
                    {
                        "type": "command",
                        "command": _agent_hook_cmd(hook_exe, has_daemon, "copilot", arg_ev),
                        "timeoutSec": 5,
                    }
                ]
                for ev, arg_ev in _COPILOT_HOOK_EVENTS
            },
        }
        cur_copilot = None
        if copilot_path.is_file():
            try:
                cur_copilot = load_json(copilot_path, None)
            except ValueError:
                cur_copilot = None
        if cur_copilot != desired_copilot:
            write_json_tracked(copilot_path, desired_copilot, rollback)
        meta["copilotHookFile"] = str(copilot_path)

    # 2. Grok CLI (~/.grok/hooks/herdr-keep.json — Grok has native OSC 7501; hook captures session ID)
    if (
        mode == "on"
        or (home / ".grok").exists()
        or bool(shutil.which("grok"))
        or (home / ".grok" / "bin" / "grok").is_file()
    ):
        grok_path = home / ".grok" / "hooks" / "herdr-keep.json"
        rollback.track_dir(home / ".grok")
        rollback.track_dir(grok_path.parent)
        rollback.snapshot_file(grok_path)
        if "grokHookBackup" not in meta:
            meta["grokHookBackup"] = (
                grok_path.read_text(encoding="utf-8") if grok_path.is_file() else ABSENT
            )
        desired_grok = {
            "hooks": {
                "SessionStart": [
                    {
                        "hooks": [
                            {
                                "type": "command",
                                "command": _agent_hook_cmd(hook_exe, has_daemon, "grok"),
                            }
                        ]
                    }
                ]
            }
        }
        cur_grok = None
        if grok_path.is_file():
            try:
                cur_grok = load_json(grok_path, None)
            except ValueError:
                cur_grok = None
        if cur_grok != desired_grok:
            write_json_tracked(grok_path, desired_grok, rollback)
        meta["grokHookFile"] = str(grok_path)

    # 3. Gemini CLI (~/.gemini/settings.json — distinct from agy's ~/.gemini/config/hooks.json)
    gemini_settings_path = home / ".gemini" / "settings.json"
    if mode == "on" or gemini_settings_path.is_file() or bool(shutil.which("gemini")):
        existed = gemini_settings_path.is_file()
        try:
            settings = load_json(gemini_settings_path, {}) if existed else {}
        except ValueError:
            settings = None
        if isinstance(settings, dict):
            rollback.track_dir(gemini_settings_path.parent)
            rollback.snapshot_file(gemini_settings_path)
            if "geminiSettingsExisted" not in meta:
                meta["geminiSettingsExisted"] = existed
            if "geminiSettingsHadHooks" not in meta:
                meta["geminiSettingsHadHooks"] = "hooks" in settings
            meta["geminiSettingsFile"] = str(gemini_settings_path)
            raw_hooks = settings.get("hooks") if isinstance(settings.get("hooks"), dict) else {}
            next_hooks = _strip_gemini_cli_herdr_hooks(dict(raw_hooks))
            for ev, arg_ev in _GEMINI_CLI_HOOK_EVENTS:
                arr = list(next_hooks.get(ev, [])) if isinstance(next_hooks.get(ev), list) else []
                arr.append(
                    {
                        "hooks": [
                            {
                                "name": "herdr-keep",
                                "type": "command",
                                "command": _agent_hook_cmd(hook_exe, has_daemon, "gemini", arg_ev),
                                "timeout": 5000,
                            }
                        ]
                    }
                )
                next_hooks[ev] = arr
            if settings.get("hooks") != next_hooks:
                settings["hooks"] = next_hooks
                write_json_tracked(gemini_settings_path, settings, rollback)

    # 4. Cursor CLI (~/.cursor/hooks.json)
    cursor_path = home / ".cursor" / "hooks.json"
    if mode == "on" or cursor_path.is_file() or (home / ".cursor").exists() or bool(shutil.which("cursor-agent")):
        existed = cursor_path.is_file()
        try:
            data = load_json(cursor_path, {}) if existed else {}
        except ValueError:
            data = None
        if isinstance(data, dict):
            rollback.track_dir(cursor_path.parent)
            rollback.snapshot_file(cursor_path)
            if "cursorHooksExisted" not in meta:
                meta["cursorHooksExisted"] = existed
            if "cursorHooksHadVersion" not in meta:
                meta["cursorHooksHadVersion"] = "version" in data
            meta["cursorHooksFile"] = str(cursor_path)
            had_version = "version" in data
            raw_hooks = data.get("hooks") if isinstance(data.get("hooks"), dict) else {}
            next_hooks = _strip_cursor_herdr_hooks(dict(raw_hooks))
            for ev, arg_ev in _CURSOR_HOOK_EVENTS:
                arr = list(next_hooks.get(ev, [])) if isinstance(next_hooks.get(ev), list) else []
                arr.append(
                    {
                        "command": _agent_hook_cmd(hook_exe, has_daemon, "cursor", arg_ev),
                        "timeout": 5,
                    }
                )
                next_hooks[ev] = arr
            next_data = dict(data)
            if not had_version:
                next_data["version"] = 1
            next_data["hooks"] = next_hooks
            if next_data != data:
                write_json_tracked(cursor_path, next_data, rollback)

    if not meta:
        ledger.pop("agentHooks", None)


GIT_HOOK_NAME = "herdr-keep-pending-pr"
GIT_HOOK_REL = Path("git") / "herdr-keep.gitconfig"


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


def render_git_hook_config(hook_exe: str) -> str:
    """Config-based pre-push hook (git 2.54+). Git runs `<command> "$@"` through sh, so the command ends in a
    function call that receives the hook arguments. It always exits 0 and is a no-op outside Herdr terminals
    (no HC_TERMINAL_ID) or when the daemon binary is gone, so it can never block a push."""
    exe = hook_exe.replace("\\", "/")
    quoted = "'" + exe.replace("'", "'\\''") + "'"
    command = (
        f'_herdr_keep_pre_push() {{ [ -z "$HC_TERMINAL_ID" ] || ! command -v {quoted} >/dev/null 2>&1 '
        f'|| {quoted} git-hook pre-push "$@" || :; }}; _herdr_keep_pre_push'
    )
    escaped = command.replace("\\", "\\\\").replace('"', '\\"')
    return (
        "# Managed by herdr-keep: records branches pushed by agents Herdr launches (Claude Code, Codex), which\n"
        "# include this file through GIT_CONFIG_* in their own environment. Nothing includes it globally.\n"
        f'[hook "{GIT_HOOK_NAME}"]\n'
        "\tevent = pre-push\n"
        f'\tcommand = "{escaped}"\n'
    )


def git_global_include_paths(git_bin: str) -> list[str] | None:
    """Global `include.path` values; `None` when git could not read the config (exit 1 only means none set)."""
    proc = subprocess.run(
        [git_bin, "config", "--global", "--get-all", "include.path"],
        capture_output=True,
        text=True,
    )
    if proc.returncode == 0:
        return proc.stdout.splitlines()
    return [] if proc.returncode == 1 else None


def remove_git_hook_include(git_bin: str | None, include_file: str, created_config: str | None = None) -> str:
    """Removes exactly the `include.path = <include_file>` entry from the global git config. A config file the
    installer itself created is deleted again once that entry was its only content. Returns "ok" (gone),
    "symlink" (config managed elsewhere, left untouched) or "failed" (worth retrying, e.g. a held config lock)."""
    if not git_bin:
        return "failed"  # git is gone, not the line: keep the record until git can remove it
    paths = git_global_include_paths(git_bin)
    if paths is None:
        return "failed"
    if include_file not in paths:
        return "ok"
    target = git_global_config_target()
    if target.is_symlink():
        return "symlink"
    proc = subprocess.run(
        [git_bin, "config", "--global", "--fixed-value", "--unset-all", "include.path", include_file],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return "failed"
    if created_config == str(target) and target.is_file() and not target.read_text(encoding="utf-8").strip():
        target.unlink()
    return "ok"


def install_git_hook(
    app_home: Path,
    hook_exe: str,
    ledger: dict,
    rollback: RollbackManager | None = None,
) -> str | None:
    """Writes <app-home>/git/herdr-keep.gitconfig, which only agents Herdr launches include (through GIT_CONFIG_*
    in their environment). The user's git config is not touched; an include an earlier version added to the
    global config is removed again. Returns a warning when that old include could not be removed."""
    include_file = app_home / GIT_HOOK_REL
    if rollback:
        rollback.track_dir(include_file.parent)
    include_file.parent.mkdir(parents=True, exist_ok=True)
    write_text_tracked(include_file, render_git_hook_config(hook_exe), rollback)
    warning = remove_legacy_git_hook_include(ledger, rollback)
    ledger["gitHookFile"] = str(include_file)
    return warning


def remove_legacy_git_hook_include(ledger: dict, rollback: RollbackManager | None = None) -> str | None:
    """Removes the global `include.path` line v0.1.15 added (recorded as `gitHookInclude` in the ledger). The
    ledger keeps the record when removal failed, so the next install or uninstall tries again."""
    include_file = ledger.get("gitHookInclude")
    if not include_file:
        return None
    if rollback:
        rollback.snapshot_file(git_global_config_target())
    result = remove_git_hook_include(shutil.which("git"), include_file, ledger.get("gitConfigCreated"))
    if result == "failed":
        return f"could not remove `[include] path = {include_file}` from your global git config; will retry next install"
    ledger.pop("gitHookInclude", None)
    ledger.pop("gitConfigCreated", None)
    if result == "symlink":
        return f"remove `[include] path = {include_file}` from your global git config; it is no longer needed"
    return None


def uninstall_git_hook(app_home: Path, ledger: dict, rollback: RollbackManager | None = None) -> str | None:
    warning = remove_legacy_git_hook_include(ledger, rollback)
    path = Path(ledger.get("gitHookFile") or app_home / GIT_HOOK_REL)
    if path.is_file():
        if rollback:
            rollback.snapshot_file(path)
        path.unlink()
    ledger.pop("gitHookFile", None)
    return warning


def verify_daemon_binary(
    bin_path: Path,
    expected_client_schema: int | None = None,
    verify_schema: bool = True,
) -> tuple[bool, str]:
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
    sr = data.get("schema_range") if isinstance(data, dict) else None
    if not isinstance(sr, dict):
        return False, "version JSON missing schema_range"
    if verify_schema and expected_client_schema is not None:
        try:
            s_min = int(sr.get("min"))
            s_max = int(sr.get("max"))
        except (TypeError, ValueError):
            return False, "invalid schema_range bounds in version JSON"
        if not (s_min <= int(expected_client_schema) <= s_max):
            return False, (
                f"incompatible daemon schema range v{s_min}..v{s_max} "
                f"(client requires v{expected_client_schema})"
            )
    return True, "ok"


class RollbackManager:
    """Snapshots touched target files and restores prior disk state on install error."""

    def __init__(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory(prefix="herdr-keep-rollback-")
        self._backup_root = Path(self._tmp_ctx.name)
        self._seq = 0
        self._records: list[tuple[Path, str, object]] = []
        self._seen: set[Path] = set()
        self._created_dirs: list[Path] = []

    def track_dir(self, dir_path: Path) -> None:
        resolved = dir_path.parent.resolve() / dir_path.name if dir_path.parent.exists() else dir_path.resolve()
        missing_chain: list[Path] = []
        cur = resolved
        while cur != cur.parent and not cur.exists():
            missing_chain.append(cur)
            cur = cur.parent
        for d in reversed(missing_chain):
            if d not in self._created_dirs:
                self._created_dirs.append(d)

    def snapshot_file(self, target: Path) -> None:
        key = target.parent.resolve() / target.name
        if key in self._seen:
            return
        self._seen.add(key)
        if key.is_symlink():
            self._records.append((key, "symlink", os.readlink(key)))
        elif key.is_file():
            backup_path = self._backup_root / f"bak-{self._seq}"
            self._seq += 1
            shutil.copy2(key, backup_path)
            self._records.append((key, "file", backup_path))
        elif not key.exists():
            self._records.append((key, "absent", None))

    def snapshot_tree(self, dir_path: Path) -> None:
        if not dir_path.is_dir():
            return
        for p in sorted(dir_path.rglob("*")):
            if p.is_symlink() or p.is_file():
                self.snapshot_file(p)

    def rollback(self) -> None:
        rev = list(reversed(self._records))
        # Restore/remove manifests and layouts before deleting companion handler scripts they reference.
        first_pass = [r for r in rev if r[0].name == "mod.json" or r[0].parent.name == "layouts"]
        second_pass = [r for r in rev if not (r[0].name == "mod.json" or r[0].parent.name == "layouts")]
        failed_mod_dirs: set[Path] = set()
        failed_layout_rollback = False
        for key, kind, payload in [*first_pass, *second_pass]:
            is_manifest = key.name == "mod.json" or key.parent.name == "layouts"
            if not is_manifest and (
                key.parent in failed_mod_dirs
                or (failed_layout_rollback and key.parent.name == "keep-files")
            ):
                continue
            try:
                if kind == "absent":
                    if key.is_symlink() or key.exists():
                        key.unlink(missing_ok=True)
                elif kind == "symlink":
                    key.parent.mkdir(parents=True, exist_ok=True)
                    tmp_link = key.parent / f".tmp-{os.getpid()}-link-{key.name}"
                    try:
                        tmp_link.unlink(missing_ok=True)
                        os.symlink(str(payload), tmp_link)
                        os.replace(tmp_link, key)
                    except OSError:
                        tmp_link.unlink(missing_ok=True)
                        raise
                elif kind == "file" and isinstance(payload, Path):
                    copy_file_atomic(payload, key)
            except OSError:
                if key.name == "mod.json":
                    failed_mod_dirs.add(key.parent)
                elif key.parent.name == "layouts":
                    failed_layout_rollback = True
        for d in reversed(self._created_dirs):
            try:
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
            except OSError:
                pass

    def close(self) -> None:
        self._tmp_ctx.cleanup()


def copy_file_tracked(src: Path, dest: Path, rollback: RollbackManager | None = None) -> None:
    if rollback is not None:
        rollback.snapshot_file(dest)
    copy_file_atomic(src, dest)


def write_json_tracked(path: Path, data, rollback: RollbackManager | None = None) -> None:
    if rollback is not None:
        rollback.snapshot_file(path)
    write_json(path, data)


def write_text_tracked(path: Path, text: str, rollback: RollbackManager | None = None) -> None:
    if rollback is not None:
        rollback.snapshot_file(path)
    write_text_atomic(path, text)


def resolve_js_root(root: Path) -> Path:
    if (root / "src" / "keep_core.js").is_file():
        return root
    dist_root = root / "dist"
    if (dist_root / "src" / "keep_core.js").is_file():
        return dist_root
    return root


def preflight_install(
    root: Path,
    app_home: Path,
    manifest: dict,
    platform: str,
    args,
) -> list[str]:
    """Phase 1 read-only validation of source tree and existing target JSON before writing."""
    errors: list[str] = []
    if not isinstance(manifest, dict):
        return ["manifest.json must be a JSON object"]

    mods = manifest.get("mods")
    js_root = resolve_js_root(root)
    if not args.daemon_only:
        if not isinstance(mods, list) or len(mods) == 0:
            errors.append("manifest.json missing non-empty 'mods' list")
        elif (root / "src" / "keep_core.ts").is_file() and not (js_root / "src" / "keep_core.js").is_file():
            errors.append("built JS modules not found; run 'bun run build' first")
        else:
            needs_fb = any(isinstance(m, dict) and m.get("folderBrowser") for m in mods)
            req_sources = [
                js_root / "src" / "keep_schema_version.js",
                js_root / "src" / "keep_session_semantics.js",
                js_root / "src" / "keep_agents.js",
                js_root / "src" / "keep_client.js",
                js_root / "src" / "keep_ui_sdk.js",
                js_root / "src" / "keep_ui.js",
                js_root / "src" / "keep_file_stage.js",
                js_root / "src" / "keep_core.js",
                js_root / "src" / "keep_i18n.js",
            ]
            if needs_fb:
                req_sources.append(js_root / "src" / "keep_folder_browser.js")
            if getattr(args, "qa_bridge", False):
                req_sources.append(js_root / "src" / "keep_ui_bridge.js")
            for src_f in req_sources:
                if not src_f.is_file():
                    errors.append(f"missing required helper file: {src_f}")
            if not (root / "src" / "icons").is_dir():
                errors.append(f"missing icons directory: {root / 'src' / 'icons'}")
            for font_name in UI_FONT_FILES:
                if not (root / "src" / "fonts" / font_name).is_file():
                    errors.append(f"missing font file: {root / 'src' / 'fonts' / font_name}")
            for entry in mods:
                if not isinstance(entry, dict) or not entry.get("name") or not isinstance(entry.get("manifest"), dict):
                    errors.append(f"invalid mod entry in manifest.json: {entry!r}")
                    continue
                main_js = js_root / "mods" / entry["name"] / "main.js"
                if not main_js.is_file():
                    errors.append(f"missing mod entrypoint: {main_js}")
                if entry.get("linkHandler"):
                    for link_req in (js_root / "mods" / entry["name"] / "link.js", js_root / "src" / "keep_links.js"):
                        if not link_req.is_file():
                            errors.append(f"missing link handler file: {link_req}")

        for theme_name in manifest.get("themes", []):
            tf = root / "themes" / f"{theme_name}.json"
            if not tf.is_file():
                errors.append(f"missing theme file: {tf}")
            else:
                try:
                    data = json.loads(tf.read_text(encoding="utf-8"))
                    if not isinstance(data, dict):
                        errors.append(f"theme must be a JSON object: {tf}")
                except ValueError as exc:
                    errors.append(f"invalid theme JSON {tf}: {exc}")

        layout_name = manifest.get("layout", "keep")
        lf = root / "layouts" / f"{layout_name}.json"
        if not lf.is_file():
            errors.append(f"missing layout file: {lf}")
        else:
            try:
                data = json.loads(lf.read_text(encoding="utf-8"))
                if not isinstance(data, dict):
                    errors.append(f"layout must be a JSON object: {lf}")
                else:
                    preview_rel = resolve_layout_preview_rel(data)
                    if preview_rel is not None and not (root / preview_rel).is_file():
                        errors.append(f"missing layout preview file: {root / preview_rel}")
            except ValueError as exc:
                errors.append(f"invalid layout JSON {lf}: {exc}")

        if not args.no_keys:
            keys_file = "keys.macos.json" if platform == "macos" else "keys.windows.json" if platform == "windows" else "keys.linux.json"
            kf = root / "config" / keys_file
            if kf.is_file():
                try:
                    load_json(kf, {})
                except ValueError as exc:
                    errors.append(f"invalid keymap JSON {kf}: {exc}")

        if not args.no_programs:
            pf = root / "config" / "programs.keep.json"
            if pf.is_file():
                try:
                    load_json(pf, {})
                except ValueError as exc:
                    errors.append(f"invalid programs JSON {pf}: {exc}")

    for plugin_rel in (
        Path("agent-hooks") / "claude-plugin" / ".claude-plugin" / "plugin.json",
        Path("agent-hooks") / "claude-plugin" / "hooks" / "hooks.json.tmpl",
    ):
        pf = root / plugin_rel
        if not pf.is_file():
            errors.append(f"missing Claude plugin template file: {pf}")

    json_targets = [app_home / LEDGER_NAME]
    if not args.daemon_only:
        if not args.no_keys:
            json_targets.append(app_home / "keys.json")
        if not args.no_programs:
            json_targets.append(app_home / "programs.json")
    for tgt in json_targets:
        if tgt.is_file():
            try:
                parsed = json.loads(tgt.read_text(encoding="utf-8"))
                if not isinstance(parsed, dict):
                    errors.append(f"existing target JSON is not an object: {tgt}")
            except ValueError as exc:
                errors.append(f"existing target JSON is corrupted ({tgt}): {exc}")

    if args.prebuilt_bin:
        pb = Path(os.path.expanduser(str(args.prebuilt_bin))).resolve()
        if not pb.is_file():
            errors.append(f"--prebuilt-bin not found: {pb}")

    return errors


def stop_daemon_best_effort(bin_path: Path | None, env: dict | None = None) -> None:
    if bin_path is None or not bin_path.is_file():
        return
    try:
        subprocess.run([str(bin_path), "stop"], env=env, capture_output=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        pass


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
    expected_client_schema: int | None = None,
    verify_schema: bool = True,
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
        ok, reason = verify_daemon_binary(
            tmp_bin,
            expected_client_schema=expected_client_schema,
            verify_schema=verify_schema,
        )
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


def merge_keys(app_home: Path, root: Path, platform: str, ledger: dict, rollback: RollbackManager | None = None) -> None:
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
    if rollback is not None:
        rollback.snapshot_file(keys_path)
    write_json(keys_path, current)


def codex_git_hook_args(app_home: Path) -> list[str]:
    """`-c` overrides that give Codex's shell tool the pre-push hook include. The path is a TOML basic string
    with every character kept literal (JSON escaping without ASCII escapes is valid TOML), so apostrophes,
    backslashes and non-BMP characters in the app home survive."""
    path = json.dumps(str(app_home / GIT_HOOK_REL), ensure_ascii=False)
    prefix = "shell_environment_policy.set.GIT_CONFIG_"
    return [
        "-c", f'{prefix}COUNT="1"',
        "-c", f'{prefix}KEY_0="include.path"',
        "-c", f"{prefix}VALUE_0={path}",
    ]


def merge_programs(
    app_home: Path,
    root: Path,
    ledger: dict,
    rollback: RollbackManager | None = None,
    git_hooks: bool = False,
) -> None:
    raw = load_json(root / "config" / "programs.keep.json", {})
    src = render_placeholders(raw, str(app_home))
    keep_programs = src.get("programs", {})
    if git_hooks and isinstance(keep_programs.get("codex"), dict):
        keep_programs["codex"]["run"] = ["codex", "--no-daemon", *codex_git_hook_args(app_home)]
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
    if rollback is not None:
        rollback.snapshot_file(prog_path)
    write_json(prog_path, current)


def sync_client_schema_version(root: Path, schema_cfg: dict) -> None:
    client_cfg = schema_cfg.get("client") or {}
    schema_v = int(client_cfg.get("schema_version", 1))
    rel_v = str(client_cfg.get("release_version") or "0.19.0")
    content = (
        "// Auto-synced from protocol/schema_version.json by scripts/install.py.\n"
        "// Clients pin a SINGLE schema version and contain zero backwards-compatibility code.\n\n"
        f"export const CLIENT_SCHEMA_VERSION = {schema_v};\n"
        f'export const CLIENT_RELEASE_VERSION = "{rel_v}";\n'
    )
    targets: list[Path] = []
    ts_target = root / "src" / "keep_schema_version.ts"
    js_target = root / "src" / "keep_schema_version.js"
    dist_js_target = root / "dist" / "src" / "keep_schema_version.js"
    if ts_target.is_file():
        targets.append(ts_target)
    if js_target.is_file() or not ts_target.is_file():
        targets.append(js_target)
    if dist_js_target.parent.is_dir():
        targets.append(dist_js_target)
    for target in targets:
        if os.access(target.parent, os.W_OK) and (not target.is_file() or target.read_text(encoding="utf-8") != content):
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
    parser.add_argument("--verify-daemon-bin", action="store_true", help="Verify installed/resolved herdr-keepd version & schema compatibility and fail on mismatch")
    parser.add_argument("--skip-daemon-schema-check", action="store_true", help="Skip daemon client-schema compatibility range verification")
    parser.add_argument(
        "--gemini-hooks",
        choices=("auto", "on", "off"),
        default="auto",
        help="Install ~/.gemini/config/hooks.json integration for agy: auto (default, only default app-home when agy/Gemini dir detected), on, or off",
    )
    parser.add_argument(
        "--agent-hooks",
        choices=("auto", "on", "off"),
        default="auto",
        help="Install non-invasive global hook configs for detected Copilot, Grok, Gemini CLI, and Cursor CLIs: auto (default, only default app-home), on, or off",
    )
    parser.add_argument(
        "--git-hooks",
        choices=("on", "off"),
        default="on",
        help="pre-push hook (<app-home>/git/herdr-keep.gitconfig) that Claude Code and Codex started from Herdr include "
        "through their own environment to record pushed PRs exactly: on (default) writes it and adds Codex's -c "
        "override to programs.json; off removes both. Your git config is never changed; upgrading removes the global "
        "include.path line v0.1.15 added",
    )
    parser.add_argument("--daemon-only", action="store_true", help="Install/configure only herdr-keepd daemon and agent hooks (skip GUI mods, themes, layout, keys, programs)")
    parser.add_argument("--start-daemon", action="store_true", help="Restart herdr-keepd daemon in background after installing")
    parser.add_argument("--no-restart-daemon", action="store_true", help="Do not auto-restart an already-running daemon after installing (use when managed by launchd/systemd)")
    parser.add_argument("--no-check", action="store_true", help="Do not run herdr-app check on installed mods")
    parser.add_argument("--reset-layout-state", action="store_true", help="Clear cached layouts/.state/<layout>.json before activating")
    parser.add_argument("--activate", action="store_true", help="Switch the running Herdr window to the keep layout")
    parser.add_argument("--qa-bridge", action="store_true", help="Install optional QA/test UI bridge helper (keep_ui_bridge.js) alongside mods")
    args = parser.parse_args()

    root = repo_root()
    app_home = Path(os.path.expanduser(str(args.app_home))).resolve() if args.app_home else default_app_home()
    platform = resolve_platform(args.platform)

    try:
        schema_cfg = load_json(root / "protocol" / "schema_version.json", {})
    except ValueError as exc:
        print(f"ERROR: invalid protocol/schema_version.json: {exc}", file=sys.stderr)
        return 1
    try:
        manifest = load_json(root / "manifest.json", {})
    except ValueError as exc:
        print(f"ERROR: invalid manifest.json: {exc}", file=sys.stderr)
        return 1

    # Phase 1: Preflight checks before creating/mutating any target path
    preflight_errors = preflight_install(root, app_home, manifest, platform, args)
    if preflight_errors:
        for err in preflight_errors:
            print(f"ERROR: preflight failed: {err}", file=sys.stderr)
        return 1

    expected_client_schema: int | None = None
    if isinstance(schema_cfg, dict) and isinstance(schema_cfg.get("client"), dict):
        try:
            expected_client_schema = int(schema_cfg["client"].get("schema_version", 1))
        except (TypeError, ValueError):
            expected_client_schema = 1
    elif isinstance(manifest, dict) and manifest.get("clientSchemaVersion") is not None:
        expected_client_schema = int(manifest["clientSchemaVersion"])
    verify_schema = not args.skip_daemon_schema_check

    if isinstance(schema_cfg, dict) and schema_cfg:
        sync_client_schema_version(root, schema_cfg)

    ledger_path = app_home / LEDGER_NAME
    prev_ledger = load_json(ledger_path, {})
    if not isinstance(prev_ledger, dict):
        prev_ledger = {}
    ledger = dict(prev_ledger)

    ledger["name"] = manifest.get("name", "herdr-keep")
    ledger["version"] = manifest.get("version", "0.19.0")
    layout_name = manifest.get("layout", "keep")
    mods_dir = app_home / "mods"
    daemon_name = "herdr-keepd.exe" if platform == "windows" else "herdr-keepd"
    daemon_dest = app_home / "bin" / daemon_name
    run_daemon_bin: Path | None = None
    hook_daemon_cmd = str(daemon_dest)
    daemon_env = {**os.environ, "HERDR_APP_HOME": str(app_home)}
    daemon_was_running = is_daemon_running(daemon_dest, daemon_env)
    skip_restart = args.no_restart_daemon or os.environ.get("HERDR_KEEP_NO_RESTART_DAEMON") == "1"

    pending_durable_retire = False
    rollback = RollbackManager()
    try:
        rollback.track_dir(app_home)
        app_home.mkdir(parents=True, exist_ok=True)
        rollback.snapshot_file(ledger_path)

        if not args.daemon_only:
            prev_mods = set(prev_ledger.get("mods") or [])
            prev_themes = set(prev_ledger.get("themes") or [])
            new_mod_names = [m["name"] for m in manifest.get("mods", [])]
            new_mod_set = set(new_mod_names)
            new_theme_list = list(manifest.get("themes", []))
            new_theme_set = set(new_theme_list)

            ledger["layout"] = layout_name
            ledger["themes"] = new_theme_list
            ledger["mods"] = new_mod_names

            # Prune mods removed from manifest.json
            for dead_mod in sorted(prev_mods - new_mod_set):
                dead_dir = mods_dir / dead_mod
                if dead_dir.is_dir():
                    rollback.snapshot_tree(dead_dir)
                    shutil.rmtree(dead_dir, ignore_errors=True)

            # Prune removed themes
            themes_dir = app_home / "themes"
            for dead_theme in sorted(prev_themes - new_theme_set):
                dead_theme_path = themes_dir / f"{dead_theme}.json"
                if dead_theme_path.is_file():
                    rollback.snapshot_file(dead_theme_path)
                    dead_theme_path.unlink(missing_ok=True)

            # 1. Icons into keep-sidebar/icons FIRST (atomic copies + set-diff prune stale icons)
            icons_src = root / "src" / "icons"
            icons_dest = mods_dir / "keep-sidebar" / "icons"
            rollback.track_dir(icons_dest)
            icons_dest.mkdir(parents=True, exist_ok=True)
            desired_icons: set[str] = set()
            for pat in ("*.svg", "*.png"):
                for icon_file in icons_src.glob(pat):
                    desired_icons.add(icon_file.name)
                    dst_icon = icons_dest / icon_file.name
                    copy_file_tracked(icon_file, dst_icon, rollback)
            for pat in ("*.svg", "*.png"):
                for existing_icon in icons_dest.glob(pat):
                    if existing_icon.name not in desired_icons:
                        rollback.snapshot_file(existing_icon)
                        existing_icon.unlink(missing_ok=True)

            # Herdr loads a mod's fonts/ folder. Its own Geist has only the regular face.
            fonts_dest = mods_dir / "keep-sidebar" / "fonts"
            rollback.track_dir(fonts_dest)
            fonts_dest.mkdir(parents=True, exist_ok=True)
            for font_name in UI_FONT_FILES:
                copy_file_tracked(root / "src" / "fonts" / font_name, fonts_dest / font_name, rollback)

            # 2. All mods: link handler files (link.js, keep_links.js) before mod.json publishes their rules, then mod.json, then SDK/helpers (incl keep_ui.js), main.js LAST, plus set-diff prune stale *.js
            js_root = resolve_js_root(root)
            schema_src = js_root / "src" / "keep_schema_version.js"
            semantics_src = js_root / "src" / "keep_session_semantics.js"
            agents_src = js_root / "src" / "keep_agents.js"
            client_src = js_root / "src" / "keep_client.js"
            ui_sdk_src = js_root / "src" / "keep_ui_sdk.js"
            ui_src = js_root / "src" / "keep_ui.js"
            file_stage_src = js_root / "src" / "keep_file_stage.js"
            core_src = js_root / "src" / "keep_core.js"
            i18n_src = js_root / "src" / "keep_i18n.js"
            browser_src = js_root / "src" / "keep_folder_browser.js"
            links_src = js_root / "src" / "keep_links.js"
            ui_bridge_src = js_root / "src" / "keep_ui_bridge.js"
            install_qa_bridge = bool(getattr(args, "qa_bridge", False))
            rollback.track_dir(mods_dir)
            mods_dir.mkdir(parents=True, exist_ok=True)

            for entry in manifest.get("mods", []):
                mod_name = entry["name"]
                mod_dest = mods_dir / mod_name
                rollback.track_dir(mod_dest)
                mod_dest.mkdir(parents=True, exist_ok=True)
                rollback.snapshot_tree(mod_dest)

                expected_js = {
                    "main.js",
                    "keep_schema_version.js",
                    "keep_session_semantics.js",
                    "keep_agents.js",
                    "keep_client.js",
                    "keep_ui_sdk.js",
                    "keep_ui.js",
                    "keep_file_stage.js",
                    "keep_links.js",
                    "keep_core.js",
                    "keep_i18n.js",
                }
                if entry.get("folderBrowser"):
                    expected_js.add("keep_folder_browser.js")
                if entry.get("linkHandler"):
                    expected_js.add("link.js")
                if install_qa_bridge:
                    expected_js.add("keep_ui_bridge.js")
                for existing_js in mod_dest.glob("*.js"):
                    if existing_js.name not in expected_js:
                        existing_js.unlink(missing_ok=True)

                if entry.get("linkHandler"):
                    if file_stage_src.is_file():
                        copy_file_tracked(file_stage_src, mod_dest / "keep_file_stage.js", rollback)
                    copy_file_tracked(links_src, mod_dest / "keep_links.js", rollback)
                    copy_file_tracked(js_root / "mods" / mod_name / "link.js", mod_dest / "link.js", rollback)
                else:
                    write_json_tracked(mod_dest / "mod.json", entry["manifest"], rollback)
                    if links_src.is_file():
                        copy_file_tracked(links_src, mod_dest / "keep_links.js", rollback)
                if schema_src.is_file():
                    copy_file_tracked(schema_src, mod_dest / "keep_schema_version.js", rollback)
                if semantics_src.is_file():
                    copy_file_tracked(semantics_src, mod_dest / "keep_session_semantics.js", rollback)
                if agents_src.is_file():
                    copy_file_tracked(agents_src, mod_dest / "keep_agents.js", rollback)
                if client_src.is_file():
                    copy_file_tracked(client_src, mod_dest / "keep_client.js", rollback)
                if ui_sdk_src.is_file():
                    copy_file_tracked(ui_sdk_src, mod_dest / "keep_ui_sdk.js", rollback)
                if ui_src.is_file():
                    copy_file_tracked(ui_src, mod_dest / "keep_ui.js", rollback)
                if file_stage_src.is_file():
                    copy_file_tracked(file_stage_src, mod_dest / "keep_file_stage.js", rollback)
                copy_file_tracked(core_src, mod_dest / "keep_core.js", rollback)
                if i18n_src.is_file():
                    copy_file_tracked(i18n_src, mod_dest / "keep_i18n.js", rollback)
                if entry.get("folderBrowser") and browser_src.is_file():
                    copy_file_tracked(browser_src, mod_dest / "keep_folder_browser.js", rollback)
                if install_qa_bridge and ui_bridge_src.is_file():
                    copy_file_tracked(ui_bridge_src, mod_dest / "keep_ui_bridge.js", rollback)
                copy_file_tracked(js_root / "mods" / mod_name / "main.js", mod_dest / "main.js", rollback)
                if entry.get("linkHandler"):
                    # Publish link_handlers only after link.js, helpers, and consuming main.js are all in place.
                    write_json_tracked(mod_dest / "mod.json", entry["manifest"], rollback)

            # 3. Themes, layout, and cached layout state validation AFTER all mods are installed
            rollback.track_dir(themes_dir)
            themes_dir.mkdir(parents=True, exist_ok=True)
            for theme_name in new_theme_list:
                dst_theme = themes_dir / f"{theme_name}.json"
                copy_file_tracked(root / "themes" / f"{theme_name}.json", dst_theme, rollback)

            layouts_dir = app_home / "layouts"
            rollback.track_dir(layouts_dir)
            layouts_dir.mkdir(parents=True, exist_ok=True)
            dst_layout = layouts_dir / f"{layout_name}.json"
            copy_file_tracked(root / "layouts" / f"{layout_name}.json", dst_layout, rollback)
            expected_mods = set(ledger["mods"])
            expected_layout = json.loads((root / "layouts" / f"{layout_name}.json").read_text(encoding="utf-8"))
            preview_rel = resolve_layout_preview_rel(expected_layout)
            preview_rel_str = preview_rel.as_posix() if preview_rel is not None else None
            prev_preview = prev_ledger.get("layoutPreview")
            prev_inline_backup = prev_ledger.get("layoutPreviewBackup")
            if (
                isinstance(prev_inline_backup, dict)
                and prev_inline_backup.get("released") is True
                and isinstance(prev_preview, str)
                and prev_inline_backup.get("path") == prev_preview
            ):
                # Never replay or unlink an inline backup whose ownership was already released.
                prev_preview = None
                prev_inline_backup = None
            raw_durable = load_durable_preview_backup(app_home)
            if isinstance(raw_durable, dict) and raw_durable.get("released") is True:
                # Never replay a durable backup whose preview ownership was already released.
                pending_durable_retire = True
                released_path = raw_durable.get("path") if isinstance(raw_durable.get("path"), str) else None
                released_gen = raw_durable.get("gen") if isinstance(raw_durable.get("gen"), str) else None
                existing_durable = None
                if isinstance(prev_preview, str) and (
                    prev_preview == released_path
                    or (released_gen and prev_ledger.get("layoutPreviewBackupGen") == released_gen)
                ):
                    prev_preview = None
            else:
                existing_durable = raw_durable
            durable_path = existing_durable.get("path") if isinstance(existing_durable, dict) else None
            backup_path = durable_preview_backup_path(app_home)
            retired_durable_payload = dict(existing_durable) if isinstance(existing_durable, dict) else None

            # Reconcile any pending durable backup on its recorded path before applying a different preview declaration.
            if isinstance(durable_path, str) and is_canonical_rel_posix(durable_path) is not None and durable_path != preview_rel_str:
                guarded_durable, guard_changed = ensure_preview_recovery_guard(
                    app_home,
                    durable_path,
                    existing_durable,
                    prev_ledger.get("layoutPreviewSha256s") if prev_preview == durable_path else None,
                    rollback=rollback,
                )
                if guard_changed and guarded_durable is not None:
                    existing_durable = guarded_durable
                    rollback.track_dir(backup_path.parent)
                    rollback.snapshot_file(backup_path)
                    write_owner_only_json_atomic(backup_path, existing_durable)
                restored_durable = restore_layout_preview_backup(app_home, durable_path, existing_durable, rollback)
                if restored_durable:
                    pending_durable_retire = True
                if prev_preview == durable_path:
                    if preview_rel_str is not None and ledger_path.is_file():
                        cleared = dict(prev_ledger)
                        cleared.pop("layoutPreview", None)
                        cleared.pop("layoutPreviewSha256s", None)
                        cleared.pop("layoutPreviewBackupFile", None)
                        cleared.pop("layoutPreviewBackup", None)
                        cleared.pop("layoutPreviewBackupGen", None)
                        write_json_tracked(ledger_path, cleared, rollback)
                    if restored_durable:
                        prev_preview = None
                existing_durable = None

            prev_backup = existing_durable if existing_durable is not None else prev_inline_backup
            if isinstance(prev_preview, str) and prev_preview and prev_preview != preview_rel_str:
                prev_posix = is_canonical_rel_posix(prev_preview)
                if prev_posix is not None:
                    guarded_prev, prev_guard_changed = ensure_preview_recovery_guard(
                        app_home,
                        prev_preview,
                        prev_backup,
                        prev_ledger.get("layoutPreviewSha256s"),
                        rollback=rollback,
                    )
                    if prev_guard_changed and guarded_prev is not None:
                        prev_backup = guarded_prev
                        if existing_durable is not None and durable_path == prev_preview:
                            rollback.track_dir(backup_path.parent)
                            rollback.snapshot_file(backup_path)
                            write_owner_only_json_atomic(backup_path, prev_backup)
                        elif ledger_path.is_file():
                            updated_prev_ledger = dict(prev_ledger)
                            updated_prev_ledger["layoutPreviewBackup"] = prev_backup
                            rollback.snapshot_file(ledger_path)
                            write_json(ledger_path, updated_prev_ledger, mode=0o600)
                            prev_ledger = updated_prev_ledger
                    if restore_layout_preview_backup(app_home, prev_preview, prev_backup, rollback):
                        if existing_durable is not None and durable_path == prev_preview:
                            pending_durable_retire = True
                        elif (
                            isinstance(prev_backup, dict)
                            and prev_backup.get("path") == prev_preview
                            and ledger_path.is_file()
                        ):
                            released_inline = {**prev_backup, "released": True}
                            updated_prev_ledger = dict(prev_ledger)
                            updated_prev_ledger["layoutPreviewBackup"] = released_inline
                            rollback.snapshot_file(ledger_path)
                            write_json(ledger_path, updated_prev_ledger, mode=0o600)
                            prev_ledger = updated_prev_ledger
                            prev_backup = released_inline
                    else:
                        old_preview_path = app_home / Path(*prev_posix.parts)
                        if (old_preview_path.is_file() or old_preview_path.is_symlink()) and is_installer_owned_preview(
                            old_preview_path, prev_ledger.get("layoutPreviewSha256s")
                        ):
                            if not prev_ledger.get("layoutPreviewSha256s"):
                                preserve_legacy_recovery_candidate(
                                    app_home,
                                    prev_preview,
                                    old_preview_path,
                                    {},
                                    "",
                                    rollback=rollback,
                                    reason="unverified-legacy-pre-unlink",
                                    committed=True,
                                )
                            rollback.snapshot_file(old_preview_path)
                            old_preview_path.unlink(missing_ok=True)
            if preview_rel is not None:
                dst_preview = app_home / preview_rel
                bundled_sha = sha256_bytes((root / preview_rel).read_bytes())
                known_durable_hashes = (
                    existing_durable.get("installedSha256s")
                    if isinstance(existing_durable, dict) and existing_durable.get("path") == preview_rel_str
                    else None
                )
                known_inline_hashes = (
                    prev_backup.get("installedSha256s")
                    if prev_preview == preview_rel_str
                    and isinstance(prev_backup, dict)
                    and prev_backup.get("path") == preview_rel_str
                    else None
                )
                known_ledger_hashes = prev_ledger.get("layoutPreviewSha256s") if prev_preview == preview_rel_str else None
                known_hashes = _merged_hashes(known_durable_hashes, known_inline_hashes, known_ledger_hashes)
                tracked_hashes = _merged_hashes(known_ledger_hashes, [bundled_sha])
                deferred_legacy_backup: dict | None = None

                if (
                    known_hashes
                    and (dst_preview.is_file() or dst_preview.is_symlink())
                    and not is_installer_owned_preview(dst_preview, known_hashes)
                ):
                    # Back up user edits made to a tracked preview before replacing it.
                    backup_payload = build_preview_backup_payload(preview_rel_str, dst_preview, [bundled_sha])
                    assert backup_payload is not None
                    rollback.track_dir(backup_path.parent)
                    rollback.snapshot_file(backup_path)
                    write_owner_only_json_atomic(backup_path, backup_payload)
                    pending_durable_retire = False
                    tracked_hashes = [bundled_sha]
                    ledger["layoutPreviewBackupFile"] = PREVIEW_BACKUP_REL
                    ledger["layoutPreviewBackupGen"] = backup_payload["gen"]
                    ledger.pop("layoutPreviewBackup", None)
                elif isinstance(existing_durable, dict) and existing_durable.get("path") == preview_rel_str:
                    pending_durable_retire = False
                    backup_gen = (
                        existing_durable["gen"]
                        if isinstance(existing_durable.get("gen"), str) and existing_durable.get("gen")
                        else os.urandom(8).hex()
                    )
                    if known_hashes:
                        merged = _merged_hashes(existing_durable.get("installedSha256s"), known_hashes, [bundled_sha])
                        if merged != existing_durable.get("installedSha256s") or backup_gen != existing_durable.get("gen"):
                            updated_backup = {**existing_durable, "installedSha256s": merged, "gen": backup_gen}
                            rollback.track_dir(backup_path.parent)
                            rollback.snapshot_file(backup_path)
                            write_owner_only_json_atomic(backup_path, updated_backup)
                    else:
                        preserve_legacy_recovery_candidate(
                            app_home,
                            preview_rel_str,
                            dst_preview,
                            existing_durable,
                            bundled_sha,
                            rollback,
                        )
                        deferred_legacy_backup = {
                            **existing_durable,
                            "installedSha256s": [bundled_sha],
                            "gen": backup_gen,
                        }
                    ledger["layoutPreviewBackupFile"] = PREVIEW_BACKUP_REL
                    ledger["layoutPreviewBackupGen"] = backup_gen
                    ledger.pop("layoutPreviewBackup", None)
                elif prev_preview == preview_rel_str:
                    if isinstance(prev_backup, dict) and prev_backup.get("path") == preview_rel_str:
                        backup_gen = (
                            prev_backup["gen"]
                            if isinstance(prev_backup.get("gen"), str) and prev_backup.get("gen")
                            else os.urandom(8).hex()
                        )
                        pending_durable_retire = False
                        if known_hashes:
                            merged = _merged_hashes(prev_backup.get("installedSha256s"), known_hashes, [bundled_sha])
                            migrated_backup = {**prev_backup, "installedSha256s": merged, "gen": backup_gen}
                            rollback.track_dir(backup_path.parent)
                            rollback.snapshot_file(backup_path)
                            write_owner_only_json_atomic(backup_path, migrated_backup)
                        else:
                            preserve_legacy_recovery_candidate(
                                app_home,
                                preview_rel_str,
                                dst_preview,
                                prev_backup,
                                bundled_sha,
                                rollback,
                            )
                            deferred_legacy_backup = {
                                **prev_backup,
                                "installedSha256s": [bundled_sha],
                                "gen": backup_gen,
                            }
                        ledger["layoutPreviewBackupFile"] = PREVIEW_BACKUP_REL
                        ledger["layoutPreviewBackupGen"] = backup_gen
                        ledger.pop("layoutPreviewBackup", None)
                    elif not known_hashes and (dst_preview.is_symlink() or dst_preview.is_file()):
                        # Legacy install had layoutPreview without digests or backup; back up before overwriting.
                        backup_payload = build_preview_backup_payload(preview_rel_str, dst_preview, [bundled_sha])
                        assert backup_payload is not None
                        rollback.track_dir(backup_path.parent)
                        rollback.snapshot_file(backup_path)
                        write_owner_only_json_atomic(backup_path, backup_payload)
                        pending_durable_retire = False
                        ledger["layoutPreviewBackupFile"] = PREVIEW_BACKUP_REL
                        ledger["layoutPreviewBackupGen"] = backup_payload["gen"]
                        ledger.pop("layoutPreviewBackup", None)
                    else:
                        ledger.pop("layoutPreviewBackupFile", None)
                        ledger.pop("layoutPreviewBackup", None)
                        ledger.pop("layoutPreviewBackupGen", None)
                elif dst_preview.is_symlink() or dst_preview.is_file():
                    backup_payload = build_preview_backup_payload(preview_rel_str, dst_preview, [bundled_sha])
                    assert backup_payload is not None
                    rollback.track_dir(backup_path.parent)
                    rollback.snapshot_file(backup_path)
                    write_owner_only_json_atomic(backup_path, backup_payload)
                    pending_durable_retire = False
                    ledger["layoutPreviewBackupFile"] = PREVIEW_BACKUP_REL
                    ledger["layoutPreviewBackupGen"] = backup_payload["gen"]
                    ledger.pop("layoutPreviewBackup", None)
                else:
                    ledger.pop("layoutPreviewBackupFile", None)
                    ledger.pop("layoutPreviewBackup", None)
                    ledger.pop("layoutPreviewBackupGen", None)
                rollback.track_dir(dst_preview.parent)
                dst_preview.parent.mkdir(parents=True, exist_ok=True)
                copy_file_tracked(root / preview_rel, dst_preview, rollback)
                if deferred_legacy_backup is not None:
                    rollback.track_dir(backup_path.parent)
                    rollback.snapshot_file(backup_path)
                    write_owner_only_json_atomic(backup_path, deferred_legacy_backup)
                    mark_legacy_recovery_candidate_committed(app_home, preview_rel_str, rollback)
                ledger["layoutPreview"] = preview_rel_str
                ledger["layoutPreviewSha256s"] = tracked_hashes
            else:
                if existing_durable is not None:
                    pending_durable_retire = True
                ledger.pop("layoutPreview", None)
                ledger.pop("layoutPreviewSha256s", None)
                ledger.pop("layoutPreviewBackupFile", None)
                ledger.pop("layoutPreviewBackup", None)
                ledger.pop("layoutPreviewBackupGen", None)
            validate_or_clean_layout_state(
                app_home,
                layout_name,
                expected_mods,
                force_reset=args.reset_layout_state,
                rollback=rollback,
                expected_layout=expected_layout,
            )

        # 4. Native Rust herdr-keepd daemon binary, POSIX fallback hook scripts & Claude session plugin
        bin_dest = app_home / "bin"
        rollback.track_dir(bin_dest)
        bin_dest.mkdir(parents=True, exist_ok=True)
        legacy_py_hook = bin_dest / "herdr-hook-json.py"
        if legacy_py_hook.is_file():
            rollback.snapshot_file(legacy_py_hook)
            legacy_py_hook.unlink(missing_ok=True)
        for script_name in ("herdr-hook-json.sh", "herdr-record-session.sh"):
            dst = bin_dest / script_name
            if (root / "bin" / script_name).is_file():
                copy_file_tracked(root / "bin" / script_name, dst, rollback)
                set_exec_bit(dst)

        daemon_installed = False
        daemon_source = "script-fallback"

        if args.use_path_daemon:
            rollback.snapshot_file(daemon_dest)
            if daemon_dest.is_file() or daemon_dest.is_symlink():
                if not skip_restart:
                    stop_daemon_best_effort(daemon_dest, daemon_env)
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
                raise RuntimeError(f"--use-path-daemon requested, but '{daemon_name}' was not found on PATH.")
            if not daemon_was_running:
                daemon_was_running = is_daemon_running(run_daemon_bin, daemon_env)
            daemon_installed = True
            daemon_source = "path"
        elif args.prebuilt_bin:
            pb = Path(os.path.expanduser(str(args.prebuilt_bin))).resolve()
            if not pb.is_file():
                raise RuntimeError(f"--prebuilt-bin not found: {pb}")
            ok, reason = verify_daemon_binary(
                pb,
                expected_client_schema=expected_client_schema,
                verify_schema=verify_schema,
            )
            if not ok:
                raise RuntimeError(f"--prebuilt-bin failed verification: {reason}")
            # Windows cannot replace a running executable, even with identical bytes.
            same_windows_binary = (
                platform == "windows"
                and daemon_dest.is_file()
                and not daemon_dest.is_symlink()
                and filecmp.cmp(pb, daemon_dest, shallow=False)
            )
            if not same_windows_binary:
                rollback.snapshot_file(daemon_dest)
            if not skip_restart and daemon_dest.is_file():
                stop_daemon_best_effort(daemon_dest, daemon_env)
            if not same_windows_binary:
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
                    server_rel = str((server_cfg or {}).get("release_version") or "0.19.0")
                    tag = args.release_tag or f"v{server_rel}"
                    base_url = args.release_base_url or f"https://github.com/{args.release_repo}/releases/download/{tag}"
                    failures = []
                    rollback.snapshot_file(daemon_dest)
                    for asset_name in candidates:
                        ok, info = try_download_prebuilt_daemon(
                            base_url,
                            asset_name,
                            daemon_name,
                            daemon_dest,
                            platform,
                            daemon_env,
                            stop_existing=not skip_restart,
                            expected_client_schema=expected_client_schema,
                            verify_schema=verify_schema,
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
                        ok, reason = verify_daemon_binary(
                            built_bin,
                            expected_client_schema=expected_client_schema,
                            verify_schema=verify_schema,
                        )
                        if ok:
                            rollback.snapshot_file(daemon_dest)
                            if not skip_restart and daemon_dest.is_file():
                                stop_daemon_best_effort(daemon_dest, daemon_env)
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

        if not daemon_installed and not args.use_path_daemon:
            if daemon_dest.is_file() or daemon_dest.is_symlink():
                rollback.snapshot_file(daemon_dest)
                if not skip_restart and daemon_dest.is_file():
                    stop_daemon_best_effort(daemon_dest, daemon_env)
                daemon_dest.unlink(missing_ok=True)
            run_daemon_bin = None

        if args.verify_daemon_bin:
            if run_daemon_bin is None or not run_daemon_bin.is_file():
                raise RuntimeError("--verify-daemon-bin requested, but no herdr-keepd binary is available.")
            ok, reason = verify_daemon_binary(
                run_daemon_bin,
                expected_client_schema=expected_client_schema,
                verify_schema=verify_schema,
            )
            if not ok:
                raise RuntimeError(f"herdr-keepd binary failed verification: {reason}")

        ledger.pop("nativeHelper", None)
        ledger["daemonBin"] = str(run_daemon_bin) if daemon_installed and run_daemon_bin else None
        ledger["daemonSource"] = daemon_source
        has_daemon = daemon_installed and run_daemon_bin is not None
        hook_exe = str(hook_daemon_cmd) if has_daemon else str(bin_dest / "herdr-hook-json.sh")
        hook_command = format_hook_cmd(hook_exe, "hook claude" if has_daemon else "claude")

        plugin_src = root / "agent-hooks" / "claude-plugin"
        plugin_dest = app_home / "agent-hooks" / "claude-plugin"
        rollback.snapshot_tree(plugin_dest)
        rollback.track_dir(plugin_dest / ".claude-plugin")
        rollback.track_dir(plugin_dest / "hooks")
        (plugin_dest / ".claude-plugin").mkdir(parents=True, exist_ok=True)
        (plugin_dest / "hooks").mkdir(parents=True, exist_ok=True)
        copy_file_tracked(
            plugin_src / ".claude-plugin" / "plugin.json",
            plugin_dest / ".claude-plugin" / "plugin.json",
            rollback,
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
            write_json_tracked(plugin_dest / "hooks" / "hooks.json", _subst(hooks_obj), rollback)
        except ValueError:
            write_text_tracked(
                plugin_dest / "hooks" / "hooks.json",
                hooks_tmpl_text.replace("{{HOOK_COMMAND}}", hook_command).replace("{{APP_HOME}}", str(app_home)),
                rollback,
            )

        # Clean legacy codexHooksBackup ONLY if recorded in ledger (never touch unrelated ~/.codex/hooks.json)
        if is_default_user_app_home(app_home) and "codexHooksBackup" in ledger:
            codex_hooks_path = Path.home() / ".codex" / "hooks.json"
            rollback.snapshot_file(codex_hooks_path)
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
                        write_json_tracked(codex_hooks_path, codex_hooks, rollback)
            ledger.pop("codexHooksBackup", None)
            ledger.pop("codexHooksExisted", None)

        install_gemini = False
        if args.gemini_hooks == "on":
            install_gemini = True
        elif args.gemini_hooks == "auto" and is_default_user_app_home(app_home):
            gemini_dir = Path.home() / ".gemini"
            gemini_hooks_path = gemini_dir / "config" / "hooks.json"
            install_gemini = gemini_hooks_path.is_file() or gemini_dir.exists() or bool(shutil.which("agy"))

        if install_gemini:
            gemini_dir = Path.home() / ".gemini"
            gemini_hooks_path = gemini_dir / "config" / "hooks.json"
            existed = gemini_hooks_path.is_file()
            gemini_hooks = load_json(gemini_hooks_path, {}) if existed else {}
            if isinstance(gemini_hooks, dict):
                rollback.track_dir(gemini_hooks_path.parent)
                rollback.snapshot_file(gemini_hooks_path)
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
                    write_json_tracked(gemini_hooks_path, gemini_hooks, rollback)

        install_agent_hooks(hook_exe, has_daemon, args.agent_hooks, app_home, ledger, rollback)

        # 4b. pre-push hook file that Herdr-launched agents include through GIT_CONFIG_* (never the global config)
        git_hook_warning = None
        if args.git_hooks == "on" and has_daemon:
            git_hook_warning = install_git_hook(app_home, str(hook_daemon_cmd), ledger, rollback)
        elif args.git_hooks == "off" or "gitHookFile" in ledger or "gitHookInclude" in ledger:
            git_hook_warning = uninstall_git_hook(app_home, ledger, rollback)
        if git_hook_warning:
            print(f"WARN: git push tracking: {git_hook_warning}", file=sys.stderr)

        # 5. Merge keys.json (layout:keep only) and programs.json non-destructively
        if not args.daemon_only:
            if not args.no_keys:
                merge_keys(app_home, root, platform, ledger, rollback=rollback)
            if not args.no_programs:
                # Not on Windows: like Claude's env line the hook is unix-only, and a Windows path in a launch
                # Herdr forwards to a Unix peer would be a relative include there, which git rejects.
                merge_programs(
                    app_home,
                    root,
                    ledger,
                    rollback=rollback,
                    git_hooks=args.git_hooks == "on" and has_daemon and platform != "windows",
                )

        if not args.daemon_only and pending_durable_retire:
            retired_payload = retired_durable_payload or load_durable_preview_backup(app_home)
            if isinstance(retired_payload, dict) and retired_payload.get("released") is not True:
                rollback.snapshot_file(backup_path)
                write_owner_only_json_atomic(backup_path, {**retired_payload, "released": True})

        write_json_tracked(ledger_path, ledger, rollback)
    except BaseException as exc:
        rollback.rollback()
        print(f"ERROR: install failed and rolled back cleanly: {exc}", file=sys.stderr)
        return 1
    finally:
        rollback.close()

    if pending_durable_retire:
        try:
            remove_durable_preview_backup(app_home)
        except OSError as exc:
            print(f"WARN: could not remove retired preview backup: {exc}", file=sys.stderr)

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
            stop_daemon_best_effort(run_daemon_bin, daemon_env)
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
