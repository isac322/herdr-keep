from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
INSTALL_PY = REPO_ROOT / "scripts" / "install.py"
UNINSTALL_PY = REPO_ROOT / "scripts" / "uninstall.py"
MANIFEST = json.loads((REPO_ROOT / "manifest.json").read_text(encoding="utf-8"))
EXPECTED_MODS = [m["name"] for m in MANIFEST["mods"]]


def run_script(script: Path, args: list[str], *, home_dir: Path | None = None, extra_env: dict[str, str] | None = None):
    env = dict(os.environ)
    if home_dir is not None:
        env["HOME"] = str(home_dir)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [sys.executable, str(script), *args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
    )


class TestInstallerAndUninstaller(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="herdr-keep-install-py-")
        self.root = Path(self._tmp.name)
        self.app_home = self.root / "app-home"
        self.fake_home = self.root / "fake-home"
        self.fake_home.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_preflight_rejects_corrupt_target_json_with_zero_mutation(self):
        self.app_home.mkdir(parents=True, exist_ok=True)
        corrupt_keys = self.app_home / "keys.json"
        corrupt_keys.write_text("{corrupt-json", encoding="utf-8")

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("preflight failed", proc.stderr)
        self.assertEqual(corrupt_keys.read_text(encoding="utf-8"), "{corrupt-json")
        self.assertFalse((self.app_home / "mods").exists())
        self.assertFalse((self.app_home / ".herdr-keep-install.json").exists())

    def test_phase2_rollback_cleans_fresh_app_home_on_verify_failure(self):
        proc = run_script(
            INSTALL_PY,
            [
                "--app-home",
                str(self.app_home),
                "--no-native",
                "--verify-daemon-bin",
                "--no-check",
                "--gemini-hooks=off",
            ],
            home_dir=self.fake_home,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("rolled back cleanly", proc.stderr)
        self.assertFalse(self.app_home.exists(), f"Expected clean rollback, remaining: {list(self.app_home.rglob('*')) if self.app_home.exists() else []}")

    def test_full_isolated_install_prunes_stale_and_excludes_herdr_toml(self):
        # Seed unrelated herdr.toml + stale JS & icon assets before install
        self.app_home.mkdir(parents=True, exist_ok=True)
        herdr_toml = self.app_home / "herdr.toml"
        herdr_toml.write_text("theme = 'user-custom'\n", encoding="utf-8")
        stale_js = self.app_home / "mods" / "keep-sidebar" / "legacy_stale.js"
        stale_js.parent.mkdir(parents=True, exist_ok=True)
        stale_js.write_text("// stale\n", encoding="utf-8")
        stale_svg = self.app_home / "mods" / "keep-sidebar" / "icons" / "legacy_stale.svg"
        stale_svg.parent.mkdir(parents=True, exist_ok=True)
        stale_svg.write_text("<svg></svg>\n", encoding="utf-8")

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        # Every mod receives keep_ui.js, keep_core.js, keep_client.js, mod.json, main.js
        for mod_name in EXPECTED_MODS:
            mod_dir = self.app_home / "mods" / mod_name
            for req in ("mod.json", "keep_ui.js", "keep_core.js", "keep_client.js", "keep_i18n.js", "keep_schema_version.js", "main.js"):
                self.assertTrue((mod_dir / req).is_file(), f"Missing {req} in {mod_name}")

        # Set-diff pruning removed stale JS and SVG files
        self.assertFalse(stale_js.exists())
        self.assertFalse(stale_svg.exists())

        # Shell helpers installed with executable bits on POSIX
        for script_name in ("herdr-hook-json.sh", "herdr-record-session.sh"):
            bin_f = self.app_home / "bin" / script_name
            self.assertTrue(bin_f.is_file())
            if os.name == "posix":
                self.assertTrue(bool(bin_f.stat().st_mode & stat.S_IXUSR))

        # herdr.toml untouched during both install and uninstall; ~/.gemini untouched with --gemini-hooks=off
        self.assertEqual(herdr_toml.read_text(encoding="utf-8"), "theme = 'user-custom'\n")
        self.assertFalse((self.fake_home / ".gemini").exists())

        # Uninstall cleans mods, themes, layout, cached layout state, claude-plugin & preserves herdr.toml
        state_file = self.app_home / "layouts" / ".state" / "keep.json"
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text("{}", encoding="utf-8")
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertFalse((self.app_home / "mods" / "keep-sidebar").exists())
        self.assertFalse((self.app_home / "layouts" / "keep.json").exists())
        self.assertFalse(state_file.exists())
        self.assertFalse((self.app_home / "agent-hooks" / "claude-plugin").exists())
        self.assertEqual(herdr_toml.read_text(encoding="utf-8"), "theme = 'user-custom'\n")

    def test_explicit_default_user_app_home_enables_gemini_and_legacy_codex_cleanup(self):
        default_app_home = self.fake_home / ".config" / "herdr-app"
        default_app_home.mkdir(parents=True, exist_ok=True)

        # Simulate existing ~/.gemini + legacy ledger codexHooksBackup while preserving unrelated codex hook keys
        gemini_hooks_dir = self.fake_home / ".gemini" / "config"
        gemini_hooks_dir.mkdir(parents=True, exist_ok=True)
        (gemini_hooks_dir / "hooks.json").write_text(json.dumps({"other-plugin": {"enabled": True}}), encoding="utf-8")

        codex_hooks_path = self.fake_home / ".codex" / "hooks.json"
        codex_hooks_path.parent.mkdir(parents=True, exist_ok=True)
        codex_hooks_path.write_text(
            json.dumps({"herdr-session": {"legacy": True}, "user-custom": {"keepMe": 1}}),
            encoding="utf-8",
        )
        (default_app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"codexHooksBackup": "__ABSENT__", "codexHooksExisted": True}),
            encoding="utf-8",
        )

        # Passing --app-home explicitly (Nix home.activation pattern) MUST still detect default user app-home
        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(default_app_home), "--no-native", "--no-check", "--gemini-hooks=auto"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        codex_after = json.loads(codex_hooks_path.read_text(encoding="utf-8"))
        self.assertNotIn("herdr-session", codex_after)
        self.assertEqual(codex_after.get("user-custom"), {"keepMe": 1})

        gemini_after = json.loads((gemini_hooks_dir / "hooks.json").read_text(encoding="utf-8"))
        self.assertIn("herdr-session", gemini_after)
        self.assertEqual(gemini_after.get("other-plugin"), {"enabled": True})

        # Non-default --app-home must NOT touch fake_home ~/.gemini even with --gemini-hooks=auto
        other_app_home = self.root / "other-app-home"
        proc_other = run_script(
            INSTALL_PY,
            ["--app-home", str(other_app_home), "--no-native", "--no-check", "--gemini-hooks=auto"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_other.returncode, 0, proc_other.stderr)
        self.assertEqual(json.loads((gemini_hooks_dir / "hooks.json").read_text(encoding="utf-8")), gemini_after)

        # Uninstalling default user app-home restores ~/.gemini/config/hooks.json cleanly
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(default_app_home)],
            home_dir=self.fake_home,
            extra_env={"HERDR_KEEP_NO_RESTART_DAEMON": "1"},
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        gemini_restored = json.loads((gemini_hooks_dir / "hooks.json").read_text(encoding="utf-8"))
        self.assertNotIn("herdr-session", gemini_restored)
        self.assertEqual(gemini_restored.get("other-plugin"), {"enabled": True})

    def test_daemon_only_uninstall_preserves_gui_mods(self):
        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        un_daemon = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--daemon-only", "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_daemon.returncode, 0, un_daemon.stderr)
        self.assertTrue((self.app_home / "mods" / "keep-sidebar" / "main.js").is_file())
        self.assertFalse((self.app_home / "agent-hooks" / "claude-plugin").exists())
        self.assertFalse((self.app_home / "bin" / "herdr-hook-json.sh").exists())

    def test_symlink_rollback_and_stale_daemon_fallback_and_explicit_gemini_hooks(self):
        # 1) Symlinked target file inside app_home must be restored as an intact symlink on Phase 2 rollback
        if os.name == "posix":
            sym_target = self.root / "external-readonly-keys.json"
            sym_target.write_text(json.dumps({"global": {"k": "keep"}}), encoding="utf-8")
            self.app_home.mkdir(parents=True, exist_ok=True)
            keys_link = self.app_home / "keys.json"
            os.symlink(sym_target, keys_link)

            proc_rb = run_script(
                INSTALL_PY,
                ["--app-home", str(self.app_home), "--no-native", "--verify-daemon-bin", "--no-check", "--gemini-hooks=off"],
                home_dir=self.fake_home,
            )
            self.assertNotEqual(proc_rb.returncode, 0)
            self.assertTrue(keys_link.is_symlink(), "Rollback must restore keys.json as symlink")
            self.assertEqual(os.readlink(keys_link), str(sym_target))
            self.assertEqual(json.loads(sym_target.read_text(encoding="utf-8")), {"global": {"k": "keep"}})

        # 2) Pre-existing stale daemon binary must be unlinked and hooks reverted to herdr-hook-json.sh on --no-native fallback
        daemon_name = "herdr-keepd.exe" if os.name == "nt" else "herdr-keepd"
        stale_bin = self.app_home / "bin" / daemon_name
        stale_bin.parent.mkdir(parents=True, exist_ok=True)
        stale_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")

        gemini_dir = self.fake_home / ".gemini" / "config"
        gemini_dir.mkdir(parents=True, exist_ok=True)
        (gemini_dir / "hooks.json").write_text(json.dumps({"other": 1}), encoding="utf-8")

        proc_fb = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=on"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_fb.returncode, 0, proc_fb.stderr)
        self.assertFalse(stale_bin.exists(), "Stale daemon binary removed on script-fallback")
        ledger = json.loads((self.app_home / ".herdr-keep-install.json").read_text(encoding="utf-8"))
        self.assertEqual(ledger["daemonSource"], "script-fallback")
        self.assertIsNone(ledger["daemonBin"])
        hooks_json = json.loads((self.app_home / "agent-hooks" / "claude-plugin" / "hooks" / "hooks.json").read_text(encoding="utf-8"))
        self.assertIn("herdr-hook-json.sh", json.dumps(hooks_json))

        # 3) Custom --app-home + --gemini-hooks=on round-trip reverts ~/.gemini/config/hooks.json on uninstall
        un_custom = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_custom.returncode, 0, un_custom.stderr)
        self.assertEqual(json.loads((gemini_dir / "hooks.json").read_text(encoding="utf-8")), {"other": 1})

    def test_validate_or_clean_layout_state_handles_real_herdr_file_wrapper(self):
        # First install cleanly to materialize layouts/keep.json
        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        layout_doc = json.loads((REPO_ROOT / "layouts" / "keep.json").read_text(encoding="utf-8"))
        state_file = self.app_home / "layouts" / ".state" / "keep.json"
        state_file.parent.mkdir(parents=True, exist_ok=True)

        # 1) Valid real herdr-app schema {"nodes": ..., "file": <keep.json>} MUST be preserved
        valid_payload = {"nodes": {"banner": {"hidden": False}}, "file": layout_doc}
        state_file.write_text(json.dumps(valid_payload), encoding="utf-8")
        proc_keep = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_keep.returncode, 0, proc_keep.stderr)
        self.assertTrue(state_file.is_file(), "Valid herdr-app .state/keep.json must be preserved")
        self.assertEqual(json.loads(state_file.read_text(encoding="utf-8")), valid_payload)

        # 2) Stale constraints (sidebar.min=252, panel.min=300) inside "file" wrapper MUST be cleared
        stale_doc = json.loads(json.dumps(layout_doc))
        def bump_mins(node):
            if isinstance(node, dict):
                if node.get("id") == "sidebar":
                    node["min"] = 252
                elif node.get("id") == "panel":
                    node["min"] = 300
                for ch in node.get("children") or []:
                    bump_mins(ch)
        bump_mins(stale_doc)
        state_file.write_text(json.dumps({"nodes": {"banner": {"hidden": False}}, "file": stale_doc}), encoding="utf-8")
        proc_stale = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_stale.returncode, 0, proc_stale.stderr)
        self.assertFalse(state_file.is_file(), "Stale constraints inside 'file' wrapper must be cleared")
        self.assertIn("stale layout constraints", proc_stale.stdout)

        # 3) Missing/drifted root "toast" field inside "file" wrapper MUST be cleared
        no_toast_doc = json.loads(json.dumps(layout_doc))
        no_toast_doc.pop("toast", None)
        state_file.write_text(json.dumps({"nodes": {"banner": {"hidden": False}}, "file": no_toast_doc}), encoding="utf-8")
        proc_toast = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_toast.returncode, 0, proc_toast.stderr)
        self.assertFalse(state_file.is_file(), "Stale layout state missing root toast must be cleared")
        self.assertIn("toast mod changed", proc_toast.stdout)

        # 4) Missing required nodes or corrupt JSON MUST be cleared
        state_file.write_text(json.dumps({"nodes": {}, "file": {"id": "root", "children": []}}), encoding="utf-8")
        proc_missing = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_missing.returncode, 0, proc_missing.stderr)
        self.assertFalse(state_file.is_file())
        self.assertIn("missing required nodes", proc_missing.stdout)


if __name__ == "__main__":
    unittest.main()
