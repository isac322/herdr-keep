from __future__ import annotations

import json
import os
import re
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
UI_BRIDGE_MARKER = "herdr-keep-ui-bridge"  # client name only src/keep_ui_bridge.ts registers with


def run_script(script: Path, args: list[str], *, home_dir: Path | None = None, extra_env: dict[str, str] | None = None):
    env = dict(os.environ)
    if home_dir is not None:
        env["HOME"] = str(home_dir)
        env["USERPROFILE"] = str(home_dir)
        env["XDG_CONFIG_HOME"] = str(home_dir / ".config")
        env.pop("GIT_CONFIG_GLOBAL", None)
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

    def assert_posix_mode(self, path: Path, expected_mode: int, msg: str | None = None) -> None:
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), expected_mode, msg)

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
        stale_bridge = self.app_home / "mods" / "keep-sidebar" / "keep_ui_bridge.js"
        stale_bridge.write_text("// stale bridge\n", encoding="utf-8")

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        # Every mod is self-contained: main.js (plus link.js for keep-files) and nothing it would have to import.
        for mod_name in EXPECTED_MODS:
            mod_dir = self.app_home / "mods" / mod_name
            self.assertTrue((mod_dir / "mod.json").is_file(), f"Missing mod.json in {mod_name}")
            expected_js = {"main.js", "link.js"} if mod_name == "keep-files" else {"main.js"}
            self.assertEqual({p.name for p in mod_dir.glob("*.js")}, expected_js, f"Unexpected JS files in {mod_name}")
            for js_name in expected_js:
                code = (mod_dir / js_name).read_text(encoding="utf-8")
                # The bridge is the one optional file: default installs ship without it and the import fails quietly.
                local_imports = set(re.findall(r"""(?:from|import)\s*\(?\s*["'](\.[^"']+)["']""", code))
                self.assertLessEqual(local_imports, {"./keep_ui_bridge.js"}, f"{mod_name}/{js_name} imports an uninstalled file")
                self.assertNotIn(UI_BRIDGE_MARKER, code, f"Default install must omit the UI bridge in {mod_name}")

        # Herdr embeds only regular Geist; the mods bring the medium and semibold faces.
        fonts = self.app_home / "mods" / "keep-sidebar" / "fonts"
        self.assertEqual(
            sorted(p.name for p in fonts.iterdir()), ["Geist-Medium.ttf", "Geist-SemiBold.ttf", "OFL.txt"]
        )

        # Layout preview SVG is installed and recorded in the ledger
        self.assertTrue((self.app_home / "layouts" / "keep.svg").is_file())
        ledger = json.loads((self.app_home / ".herdr-keep-install.json").read_text(encoding="utf-8"))
        self.assertEqual(ledger.get("layoutPreview"), "layouts/keep.svg")

        # mod.json is the manifest entry verbatim, so the command palette entries reach herdr-app
        for entry in MANIFEST["mods"]:
            installed = json.loads((self.app_home / "mods" / entry["name"] / "mod.json").read_text(encoding="utf-8"))
            self.assertEqual(installed, entry["manifest"], f"mod.json drifted from manifest.json for {entry['name']}")
        header = json.loads((self.app_home / "mods" / "keep-header" / "mod.json").read_text(encoding="utf-8"))
        self.assertTrue(header.get("palette"), "keep-header mod.json lost its palette entries")

        # The terminal link handler ships with keep-files only, and its rules reach mod.json.
        files_dir = self.app_home / "mods" / "keep-files"
        files_manifest = json.loads((files_dir / "mod.json").read_text(encoding="utf-8"))
        self.assertEqual(files_manifest["link_handlers"], [{"kind": "file", "pattern": "."}])
        self.assertFalse((self.app_home / "mods" / "keep-diff" / "link.js").exists())
        layout = json.loads((self.app_home / "layouts" / "keep.json").read_text(encoding="utf-8"))
        self.assertEqual(layout["link_handlers"], ["keep-files"])

        # For linkHandler mods, link.js and main.js are staged BEFORE mod.json publishes rules.
        inst_order: list[str] = []
        import importlib.util

        spec = importlib.util.spec_from_file_location("install_order_probe", INSTALL_PY)
        probe_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(probe_mod)
        orig_copy = probe_mod.copy_file_tracked
        orig_write_json = probe_mod.write_json_tracked
        probe_home = self.root / "probe-order-app"
        keep_files_dir = str((probe_home / "mods" / "keep-files").resolve())

        def rec_copy(src, dst, rollback=None):
            if str(dst.parent.resolve()) == keep_files_dir:
                inst_order.append(dst.name)
            return orig_copy(src, dst, rollback)

        def rec_json(path, data, rollback=None):
            if str(path.parent.resolve()) == keep_files_dir:
                inst_order.append(path.name)
            return orig_write_json(path, data, rollback)

        probe_mod.copy_file_tracked = rec_copy
        probe_mod.write_json_tracked = rec_json
        saved_argv = sys.argv
        saved_home = os.environ.get("HOME")
        saved_userprofile = os.environ.get("USERPROFILE")
        os.environ["HOME"] = str(self.fake_home)
        os.environ["USERPROFILE"] = str(self.fake_home)
        try:
            sys.argv = [
                "install.py",
                "--app-home",
                str(probe_home),
                "--no-native",
                "--no-check",
                "--gemini-hooks=off",
                "--git-hooks=off",
            ]
            probe_mod.main()
        finally:
            sys.argv = saved_argv
            if saved_home is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = saved_home
            if saved_userprofile is None:
                os.environ.pop("USERPROFILE", None)
            else:
                os.environ["USERPROFILE"] = saved_userprofile
        self.assertIn("mod.json", inst_order)
        mod_json_idx = inst_order.index("mod.json")
        for before_name in ("link.js", "main.js"):
            self.assertIn(before_name, inst_order)
            self.assertLess(inst_order.index(before_name), mod_json_idx, f"{before_name} must precede mod.json: {inst_order}")

        # Rollback on an upgrade restores mod.json BEFORE deleting newly added link.js/keep_links.js.
        rb_home = self.root / "rollback-link-app"
        rb_files_dir = rb_home / "mods" / "keep-files"
        rb_files_dir.mkdir(parents=True, exist_ok=True)
        (rb_files_dir / "mod.json").write_text('{"place":"none"}', encoding="utf-8")
        rb = probe_mod.RollbackManager()
        try:
            rb.snapshot_tree(rb_files_dir)
            (rb_files_dir / "keep_links.js").write_text("export {};\n", encoding="utf-8")
            rb.snapshot_file(rb_files_dir / "keep_links.js")
            rb.snapshot_file(rb_files_dir / "link.js")
            rb.snapshot_file(rb_files_dir / "mod.json")
            # Simulate upgraded tree where mod.json already wrote link_handlers before a later copy failed:
            (rb_files_dir / "link.js").write_text("export function handleLink() {}\n", encoding="utf-8")
            (rb_files_dir / "mod.json").write_text('{"place":"none","link_handlers":[{"kind":"file","pattern":"."}]}', encoding="utf-8")
            rb_events: list[str] = []
            orig_copy_atomic = probe_mod.copy_file_atomic
            orig_unlink = Path.unlink

            rb_files_resolved = rb_files_dir.resolve()
            def spy_copy_atomic(src, dst):
                if dst.parent.resolve() == rb_files_resolved:
                    rb_events.append(f"restore:{dst.name}")
                return orig_copy_atomic(src, dst)

            def spy_unlink(p_self, missing_ok=False):
                if p_self.parent.resolve() == rb_files_resolved and p_self.name in ("link.js", "keep_links.js"):
                    rb_events.append(f"unlink:{p_self.name}")
                return orig_unlink(p_self, missing_ok=missing_ok)

            probe_mod.copy_file_atomic = spy_copy_atomic
            Path.unlink = spy_unlink
            try:
                rb.rollback()
            finally:
                probe_mod.copy_file_atomic = orig_copy_atomic
                Path.unlink = orig_unlink
            self.assertIn("restore:mod.json", rb_events)
            self.assertIn("unlink:link.js", rb_events)
            self.assertLess(
                rb_events.index("restore:mod.json"),
                rb_events.index("unlink:link.js"),
                f"mod.json rollback must happen before deleting link.js: {rb_events}",
            )
            self.assertEqual((rb_files_dir / "mod.json").read_text(encoding="utf-8"), '{"place":"none"}')
            self.assertFalse((rb_files_dir / "link.js").exists())
        finally:
            rb.close()

        # If mod.json rollback fails with OSError, keep link.js, keep_links.js, AND updated main.js consistent with mod.json.
        rb_fail_home = self.root / "rollback-fail-app"
        rb_fail_files = rb_fail_home / "mods" / "keep-files"
        rb_fail_files.mkdir(parents=True, exist_ok=True)
        (rb_fail_files / "mod.json").write_text('{"place":"none"}', encoding="utf-8")
        (rb_fail_files / "main.js").write_text("/* old keep-files */\n", encoding="utf-8")
        rb2 = probe_mod.RollbackManager()
        try:
            rb2.snapshot_tree(rb_fail_files)
            (rb_fail_files / "keep_links.js").write_text("export {};\n", encoding="utf-8")
            rb2.snapshot_file(rb_fail_files / "keep_links.js")
            rb2.snapshot_file(rb_fail_files / "link.js")
            rb2.snapshot_file(rb_fail_files / "mod.json")
            (rb_fail_files / "main.js").write_text("/* new keep-files */\n", encoding="utf-8")
            (rb_fail_files / "link.js").write_text("export function handleLink() {}\n", encoding="utf-8")
            (rb_fail_files / "mod.json").write_text('{"place":"none","link_handlers":[{"kind":"file"}]}', encoding="utf-8")
            orig_copy_atomic = probe_mod.copy_file_atomic

            rb_fail_mod_json = (rb_fail_files / "mod.json").resolve()
            def fail_mod_json(src, dst):
                if dst.resolve() == rb_fail_mod_json:
                    raise OSError("simulated mod.json restore failure")
                return orig_copy_atomic(src, dst)

            probe_mod.copy_file_atomic = fail_mod_json
            try:
                rb2.rollback()
            finally:
                probe_mod.copy_file_atomic = orig_copy_atomic
            self.assertTrue((rb_fail_files / "link.js").is_file(), "link.js must remain when mod.json restore fails")
            self.assertTrue((rb_fail_files / "keep_links.js").is_file(), "keep_links.js must remain when mod.json restore fails")
            self.assertEqual(
                (rb_fail_files / "main.js").read_text(encoding="utf-8"),
                "/* new keep-files */\n",
                "main.js must stay on new version when mod.json restore fails",
            )
        finally:
            rb2.close()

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
        self.assertFalse((self.app_home / "layouts" / "keep.svg").exists())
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

        # 4) Missing required nodes (e.g. missing sub-tabs / work-content / project-home) or corrupt JSON MUST be cleared
        state_file.write_text(json.dumps({"nodes": {}, "file": {"id": "root", "children": []}}), encoding="utf-8")
        proc_missing = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_missing.returncode, 0, proc_missing.stderr)
        self.assertFalse(state_file.is_file())
        self.assertIn("missing required nodes", proc_missing.stdout)

        # 5) Layout state missing work-content or project-home MUST also be cleared
        missing_ph_doc = json.loads(json.dumps(layout_doc))
        def strip_ph(node):
            if isinstance(node, dict) and isinstance(node.get("children"), list):
                node["children"] = [c for c in node["children"] if c.get("id") != "project-home"]
                for c in node["children"]:
                    strip_ph(c)
        strip_ph(missing_ph_doc)
        state_file.write_text(json.dumps({"nodes": {"banner": {"hidden": False}}, "file": missing_ph_doc}), encoding="utf-8")
        proc_missing_ph = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_missing_ph.returncode, 0, proc_missing_ph.stderr)
        self.assertFalse(state_file.is_file())
        self.assertIn("missing required nodes", proc_missing_ph.stdout)
        self.assertEqual(len(EXPECTED_MODS), 26)
        self.assertIn("keep-statusbar", EXPECTED_MODS)
        self.assertIn("keep-subtabs", EXPECTED_MODS)
        self.assertIn("keep-handoff", EXPECTED_MODS)
        self.assertIn("keep-project-home", EXPECTED_MODS)
        self.assertIn("keep-file-viewer", EXPECTED_MODS)
        self.assertIn("keep-file-picker", EXPECTED_MODS)

    def test_legacy_existing_preview_is_backed_up_and_restored_on_uninstall(self):
        # Legacy install without layoutPreview ledger entry, but user-authored layouts/keep.svg
        self.app_home.mkdir(parents=True, exist_ok=True)
        user_svg_bytes = b"<svg><!-- user-authored preview --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(user_svg_bytes)
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"]}),
            encoding="utf-8",
        )

        # Upgrade install backs up pre-existing preview and preserves backup across re-install
        for _ in range(2):
            proc = run_script(
                INSTALL_PY,
                ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
                home_dir=self.fake_home,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(preview_path.read_bytes(), (REPO_ROOT / "layouts" / "keep.svg").read_bytes())

        ledger = json.loads((self.app_home / ".herdr-keep-install.json").read_text(encoding="utf-8"))
        self.assertEqual(ledger.get("layoutPreview"), "layouts/keep.svg")
        self.assertEqual(ledger.get("layoutPreviewBackupFile"), ".herdr-keep-backups/layout-preview-backup.json")
        self.assertNotIn("layoutPreviewBackup", ledger)
        backup_file = self.app_home / ".herdr-keep-backups" / "layout-preview-backup.json"
        self.assertTrue(backup_file.is_file())
        self.assertEqual(json.loads(backup_file.read_text(encoding="utf-8")).get("path"), "layouts/keep.svg")

        # Uninstall restores exact pre-existing user bytes instead of deleting
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)
        self.assertFalse(backup_file.exists())

    @unittest.skipIf(os.name == "nt", "POSIX 0700/0600 permissions are not enforced on Windows")
    def test_private_preview_permissions_preserved_across_backup_and_restore(self):
        old_umask = os.umask(0o022)
        try:
            user_svg_bytes = b"<svg><!-- secret 0600 svg --></svg>\n"
            preview_path = self.app_home / "layouts" / "keep.svg"
            preview_path.parent.mkdir(parents=True, exist_ok=True)
            preview_path.write_bytes(user_svg_bytes)
            os.chmod(preview_path, 0o600)

            proc = run_script(
                INSTALL_PY,
                ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
                home_dir=self.fake_home,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

            ledger_text = (self.app_home / ".herdr-keep-install.json").read_text(encoding="utf-8")
            ledger = json.loads(ledger_text)
            self._assert_no_inline_preview_backup(ledger, ledger_text, user_svg_bytes)
            backup_dir = self.app_home / ".herdr-keep-backups"
            backup_file = backup_dir / "layout-preview-backup.json"
            self.assert_posix_mode(backup_dir, 0o700)
            self.assert_posix_mode(backup_file, 0o600)

            un_proc = run_script(
                UNINSTALL_PY,
                ["--app-home", str(self.app_home), "--no-restart-daemon"],
                home_dir=self.fake_home,
            )
            self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
            self.assertEqual(preview_path.read_bytes(), user_svg_bytes)
            self.assert_posix_mode(preview_path, 0o600)
        finally:
            os.umask(old_umask)

    def _assert_no_inline_preview_backup(self, ledger: dict, ledger_text: str, user_svg_bytes: bytes) -> None:
        import base64

        def has_b64_key(obj) -> bool:
            if isinstance(obj, dict):
                return any("b64" in str(k).lower() or has_b64_key(v) for k, v in obj.items())
            if isinstance(obj, list):
                return any(has_b64_key(v) for v in obj)
            return False

        self.assertNotIn("layoutPreviewBackup", ledger)
        self.assertFalse(has_b64_key(ledger), f"Unexpected b64 key in install ledger: {ledger!r}")
        self.assertNotIn(base64.b64encode(user_svg_bytes).decode("ascii"), ledger_text)
        self.assertNotIn("secret 0600 svg", ledger_text)

    def test_no_inline_preview_backup_allows_b64_hex_gen_and_rejects_inline_payload(self):
        import base64

        user_svg_bytes = b"<svg><!-- secret 0600 svg --></svg>\n"
        safe_ledger = {
            "layout": "keep",
            "layoutPreviewBackupFile": ".herdr-keep-backups/layout-preview-backup.json",
            "layoutPreviewBackupGen": "8b64a2531937538a",
        }
        self._assert_no_inline_preview_backup(safe_ledger, json.dumps(safe_ledger), user_svg_bytes)

        bad_key_ledger = {
            "layout": "keep",
            "nested": {"layoutPreviewBackupB64": "eA=="},
        }
        with self.assertRaises(AssertionError):
            self._assert_no_inline_preview_backup(bad_key_ledger, json.dumps(bad_key_ledger), user_svg_bytes)

        bad_bytes_ledger = {
            "layout": "keep",
            "note": base64.b64encode(user_svg_bytes).decode("ascii"),
        }
        with self.assertRaises(AssertionError):
            self._assert_no_inline_preview_backup(bad_bytes_ledger, json.dumps(bad_bytes_ledger), user_svg_bytes)

    def test_interrupted_upgrade_retains_durable_backup_across_retry_and_uninstall(self):
        import base64

        # Simulate SIGTERM interruption after durable backup + SVG overwrite but BEFORE ledger write.
        user_svg_bytes = b"<svg><!-- pre-sigterm user svg --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes((REPO_ROOT / "layouts" / "keep.svg").read_bytes())

        inst = load_install_module()
        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(user_svg_bytes).decode("ascii"),
                "mode": 0o600,
            },
        )
        # Legacy ledger before layoutPreview was recorded
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"]}),
            encoding="utf-8",
        )

        # Retrying install must NOT overwrite durable backup with the bundled SVG
        retry_proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(retry_proc.returncode, 0, retry_proc.stderr)
        saved_backup = json.loads(backup_file.read_text(encoding="utf-8"))
        self.assertEqual(base64.b64decode(saved_backup["b64"]), user_svg_bytes)

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)
        self.assert_posix_mode(preview_path, 0o600)

    def test_windows_drive_and_backslash_preview_paths_are_rejected(self):
        inst = load_install_module()
        for bad_path in ("layouts/C:foo.svg", "C:/layouts/keep.svg", r"layouts\keep.svg", "/layouts/keep.svg", "layouts/../keep.svg"):
            self.assertIsNone(inst.is_canonical_rel_posix(bad_path), bad_path)
            with self.assertRaises(ValueError):
                inst.resolve_layout_preview_rel({"preview": bad_path})

        # Uninstaller must refuse poisoned Windows/drive layoutPreview paths without touching target
        outside_file = self.root / "outside.svg"
        outside_file.write_bytes(b"keep-me")
        self.app_home.mkdir(parents=True, exist_ok=True)
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "layoutPreview": f"{outside_file.as_posix()}"}),
            encoding="utf-8",
        )
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertTrue(outside_file.is_file())
        self.assertEqual(outside_file.read_bytes(), b"keep-me")

        # Also test C:/ poison in ledger directly
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "layoutPreview": "C:/layouts/keep.svg", "layoutPreviewBackup": {"path": "C:/layouts/keep.svg", "b64": "eA=="}}),
            encoding="utf-8",
        )
        un_win = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_win.returncode, 0, un_win.stderr)

    def test_uninstall_retains_backup_across_mid_uninstall_theme_failure(self):
        import shutil as _shutil

        user_svg_bytes = b"<svg><!-- mid-uninstall retry svg --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(user_svg_bytes)
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"]}),
            encoding="utf-8",
        )

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        # Force uninstall to fail right after preview restoration by turning themes/keep.json into a non-empty dir
        theme_file = self.app_home / "themes" / "keep.json"
        theme_file.unlink()
        theme_file.mkdir(parents=True, exist_ok=True)
        (theme_file / "keepalive").write_text("x", encoding="utf-8")

        fail_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertNotEqual(fail_un.returncode, 0)
        # User SVG was restored AND durable backup remains intact until ownership release completes
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)

        # Clear the obstructing directory and retry uninstall
        _shutil.rmtree(theme_file)
        ok_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(ok_un.returncode, 0, ok_un.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)

    def test_bundles_built_for_another_client_version_are_rejected(self):
        staged_repo = self.root / "staged-stale"
        shutil.copytree(
            REPO_ROOT,
            staged_repo,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        schema_path = staged_repo / "protocol" / "schema_version.json"
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        schema["client"]["schema_version"] += 1
        schema_path.write_text(json.dumps(schema), encoding="utf-8")
        proc = run_script(
            staged_repo / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("bun run build", proc.stderr)
        self.assertFalse(self.app_home.exists(), "A rejected install must not touch the app folder")

    def test_interrupted_upgrade_retried_without_preview_restores_pending_backup(self):
        import base64
        import shutil as _shutil

        staged_repo = self.root / "staged-repo"
        _shutil.copytree(
            REPO_ROOT,
            staged_repo,
            ignore=_shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        # Drop `preview` from the layout in the staged repo
        layout_path = staged_repo / "layouts" / "keep.json"
        layout_data = json.loads(layout_path.read_text(encoding="utf-8"))
        layout_data.pop("preview", None)
        layout_path.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        user_svg_bytes = b"<svg><!-- pending backup before no-preview retry --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes((REPO_ROOT / "layouts" / "keep.svg").read_bytes())

        inst = load_install_module()
        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(user_svg_bytes).decode("ascii"),
                "mode": 0o600,
            },
        )
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"]}),
            encoding="utf-8",
        )

        retry_proc = run_script(
            staged_repo / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(retry_proc.returncode, 0, retry_proc.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)
        self.assert_posix_mode(preview_path, 0o600)
        self.assertFalse(backup_file.exists())

    def test_completed_upgrade_to_layout_without_preview_preserves_restored_user_svg(self):
        import shutil as _shutil

        user_svg_bytes = b"<svg><!-- completed install user svg --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(user_svg_bytes)
        os.chmod(preview_path, 0o600)

        first_proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(first_proc.returncode, 0, first_proc.stderr)

        staged_repo = self.root / "staged-no-preview"
        _shutil.copytree(
            REPO_ROOT,
            staged_repo,
            ignore=_shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        layout_path = staged_repo / "layouts" / "keep.json"
        layout_data = json.loads(layout_path.read_text(encoding="utf-8"))
        layout_data.pop("preview", None)
        layout_path.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        up_proc = run_script(
            staged_repo / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(up_proc.returncode, 0, up_proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)
        self.assert_posix_mode(preview_path, 0o600)
        inst = load_install_module()
        self.assertFalse(inst.durable_preview_backup_path(self.app_home).exists())

    def test_uninstall_reconciles_durable_backup_and_inline_ledger_backup_by_own_paths(self):
        import base64

        svg_a = self.app_home / "layouts" / "a.svg"
        svg_b = self.app_home / "layouts" / "b.svg"
        svg_a.parent.mkdir(parents=True, exist_ok=True)
        svg_a.write_bytes(b"bundled-a")
        svg_b.write_bytes(b"bundled-b")

        inst = load_install_module()
        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/b.svg",
                "b64": base64.b64encode(b"user-b").decode("ascii"),
                "mode": 0o600,
            },
        )
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "layoutPreview": "layouts/a.svg",
                    "layoutPreviewBackup": {
                        "path": "layouts/a.svg",
                        "b64": base64.b64encode(b"user-a").decode("ascii"),
                        "mode": 0o640,
                    },
                }
            ),
            encoding="utf-8",
        )

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertEqual(svg_a.read_bytes(), b"user-a")
        self.assertEqual(svg_b.read_bytes(), b"user-b")
        self.assert_posix_mode(svg_b, 0o600)
        self.assertFalse(backup_file.exists())

    def test_released_durable_backup_is_not_replayed_over_later_user_edits(self):
        import base64

        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        newer_user_svg = b"<svg><!-- edited after ownership release --></svg>\n"
        preview_path.write_bytes(newer_user_svg)

        inst = load_install_module()
        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(b"<svg><!-- stale older bytes --></svg>\n").decode("ascii"),
                "mode": 0o600,
                "released": True,
            },
        )
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"]}),
            encoding="utf-8",
        )

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertEqual(preview_path.read_bytes(), newer_user_svg)
        self.assertFalse(backup_file.exists())

    def test_uninstall_retry_after_ledger_clear_and_edit_preserves_edited_svg(self):
        import base64

        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        user_edited_svg = b"<svg><!-- user edited right after uninstall ledger clear --></svg>\n"
        preview_path.write_bytes(user_edited_svg)

        inst = load_install_module()
        bundled_sha = inst.sha256_bytes((REPO_ROOT / "layouts" / "keep.svg").read_bytes())
        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(b"<svg><!-- original pre-install --></svg>\n").decode("ascii"),
                "mode": 0o600,
                "installedSha256s": [bundled_sha],
            },
        )
        # Simulate crash AFTER uninstall cleared preview keys from ledger BEFORE writing released=True
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"]}),
            encoding="utf-8",
        )

        retry_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(retry_un.returncode, 0, retry_un.stderr)
        self.assertEqual(preview_path.read_bytes(), user_edited_svg)
        self.assertFalse(backup_file.exists())

    def test_uninstall_after_install_released_marker_and_stale_ledger_preserves_restored_svg(self):
        import base64

        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        restored_user_svg = b"<svg><!-- restored user svg --></svg>\n"
        preview_path.write_bytes(restored_user_svg)

        inst = load_install_module()
        bundled_sha = inst.sha256_bytes((REPO_ROOT / "layouts" / "keep.svg").read_bytes())
        backup_file = inst.durable_preview_backup_path(self.app_home)
        # Simulate crash AFTER install wrote released=True BEFORE ledger write removed layoutPreview
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(restored_user_svg).decode("ascii"),
                "mode": 0o600,
                "installedSha256s": [bundled_sha],
                "released": True,
            },
        )
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewSha256s": [bundled_sha],
                    "layoutPreviewBackupFile": ".herdr-keep-backups/layout-preview-backup.json",
                }
            ),
            encoding="utf-8",
        )

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), restored_user_svg)
        self.assertFalse(backup_file.exists())

    def test_missing_installed_preview_restores_original_on_uninstall(self) -> None:
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        user_svg = b"<svg><!-- user-original --></svg>\n"
        preview_path.write_bytes(user_svg)

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        preview_path.unlink()

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), user_svg)

    def test_legacy_same_path_upgrade_preserves_candidate_and_finalizes_digest_after_copy(self) -> None:
        import base64

        inst = load_install_module()
        old_unverified_svg = b"<svg><!-- old-unverified-v1 --></svg>\n"
        user_svg = b"<svg><!-- user-original --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(old_unverified_svg)

        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(user_svg).decode("ascii"),
                "mode": 0o644,
            },
        )
        ledger_file = self.app_home / ".herdr-keep-install.json"
        ledger_file.write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewBackupFile": inst.PREVIEW_BACKUP_REL,
                }
            ),
            encoding="utf-8",
        )

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        updated_backup = json.loads(backup_file.read_text(encoding="utf-8"))
        unverified_sha = inst.sha256_bytes(old_unverified_svg)
        bundled_sha = inst.sha256_bytes((REPO_ROOT / "layouts" / "keep.svg").read_bytes())
        # Legacy migration must not treat unverified on-disk bytes as installer-owned; only new bundled digest is trusted.
        self.assertNotIn(unverified_sha, updated_backup.get("installedSha256s", []))
        self.assertEqual(updated_backup.get("installedSha256s"), [bundled_sha])

        # Unverified on-disk bytes were preserved as a 0600 recovery candidate.
        candidate_file = inst.preview_recovery_candidate_path(self.app_home)
        self.assertTrue(candidate_file.is_file())
        self.assert_posix_mode(candidate_file, 0o600)
        candidate = json.loads(candidate_file.read_text(encoding="utf-8"))
        self.assertEqual(base64.b64decode(candidate["b64"]), old_unverified_svg)

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg)
        self.assertTrue(candidate_file.is_file())

    def test_legacy_uninstall_retry_after_theme_failure_preserves_post_restore_edit(self) -> None:
        import base64
        import shutil as _shutil

        inst = load_install_module()
        user_svg = b"<svg><!-- legacy-user-original --></svg>\n"
        old_bundled_svg = b"<svg><!-- legacy-bundled --></svg>\n"
        post_restore_edit = b"<svg><!-- edited-after-first-restore --></svg>\n"

        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(old_bundled_svg)
        theme_file = self.app_home / "themes" / "keep.json"
        theme_file.parent.mkdir(parents=True, exist_ok=True)
        # Obstruct theme cleanup with a non-empty directory so first uninstall fails right after restoring SVG.
        theme_file.mkdir(parents=True, exist_ok=True)
        (theme_file / "keepalive").write_text("x", encoding="utf-8")

        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(user_svg).decode("ascii"),
                "mode": 0o600,
            },
        )
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewBackupFile": inst.PREVIEW_BACKUP_REL,
                }
            ),
            encoding="utf-8",
        )

        fail_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertNotEqual(fail_un.returncode, 0)
        self.assertEqual(preview_path.read_bytes(), user_svg)

        # User edits the restored preview, clears obstruction, and retries uninstall.
        preview_path.write_bytes(post_restore_edit)
        _shutil.rmtree(theme_file)
        ok_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(ok_un.returncode, 0, ok_un.stderr)
        self.assertEqual(preview_path.read_bytes(), post_restore_edit)
        self.assertFalse(backup_file.exists())

    def test_reinstall_over_edited_tracked_preview_preserves_edit_on_uninstall(self) -> None:
        inst = load_install_module()
        initial_user_svg = b"<svg><!-- initial-user --></svg>\n"
        edited_svg = b"<svg><!-- user-edited-tracked --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(initial_user_svg)

        proc1 = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc1.returncode, 0, proc1.stderr)

        # User edits the tracked preview on disk, then reinstalls.
        preview_path.write_bytes(edited_svg)
        os.chmod(preview_path, 0o600)
        proc2 = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc2.returncode, 0, proc2.stderr)

        # Uninstall must restore user's edited preview (with 0600 mode), not overwrite it with older initial_user_svg.
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertEqual(preview_path.read_bytes(), edited_svg)
        self.assert_posix_mode(preview_path, 0o600)

        # Also test fresh tracked install (no initial backup) -> user edits -> reinstall -> uninstall keeps edit.
        preview_path.unlink()
        proc3 = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc3.returncode, 0, proc3.stderr)
        preview_path.write_bytes(edited_svg)
        proc4 = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc4.returncode, 0, proc4.stderr)
        self.assertTrue(inst.durable_preview_backup_path(self.app_home).is_file())
        un_proc2 = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc2.returncode, 0, un_proc2.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), edited_svg)

    def test_released_inline_backup_survives_subsequent_no_preview_install(self) -> None:
        import base64

        user_svg = b"<svg><!-- inline-user-original --></svg>\n"
        bundled_svg = b"<svg><!-- inline-bundled --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(bundled_svg)

        theme_file = self.app_home / "themes" / "keep.json"
        theme_file.mkdir(parents=True, exist_ok=True)
        (theme_file / "obstruct").write_text("x", encoding="utf-8")

        ledger_file = self.app_home / ".herdr-keep-install.json"
        ledger_file.write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewBackup": {
                        "path": "layouts/keep.svg",
                        "b64": base64.b64encode(user_svg).decode("ascii"),
                        "mode": 0o600,
                    },
                }
            ),
            encoding="utf-8",
        )
        os.chmod(ledger_file, 0o600)

        fail_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertNotEqual(fail_un.returncode, 0)
        self.assertEqual(preview_path.read_bytes(), user_svg)
        mid_ledger = json.loads(ledger_file.read_text(encoding="utf-8"))
        self.assertTrue(mid_ledger.get("layoutPreviewBackup", {}).get("released"))

        # Next command installs a layout without a preview declaration; restored SVG must stay intact.
        shutil.rmtree(theme_file)
        src_no_preview = self.root / "src-no-preview-inline"
        shutil.copytree(
            REPO_ROOT,
            src_no_preview,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_no_preview / "layouts" / "keep.svg").unlink()
        layout_json = src_no_preview / "layouts" / "keep.json"
        layout_data = json.loads(layout_json.read_text(encoding="utf-8"))
        layout_data.pop("preview", None)
        layout_json.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        inst_proc = run_script(
            src_no_preview / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(inst_proc.returncode, 0, inst_proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), user_svg)

    @unittest.skipIf(os.name == "nt", "POSIX umask and preexec_fn are not supported on Windows")
    def test_legacy_inline_uninstall_preserves_private_ledger_mode_under_umask_022(self) -> None:
        import base64

        user_svg = b"<svg><!-- private-inline-user --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(b"<svg><!-- legacy-bundled --></svg>\n")

        theme_file = self.app_home / "themes" / "keep.json"
        theme_file.mkdir(parents=True, exist_ok=True)
        (theme_file / "obstruct").write_text("x", encoding="utf-8")

        ledger_file = self.app_home / ".herdr-keep-install.json"
        ledger_file.write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewBackup": {
                        "path": "layouts/keep.svg",
                        "b64": base64.b64encode(user_svg).decode("ascii"),
                        "mode": 0o600,
                    },
                }
            ),
            encoding="utf-8",
        )
        os.chmod(ledger_file, 0o600)

        env = dict(os.environ)
        env["HOME"] = str(self.fake_home)
        env["USERPROFILE"] = str(self.fake_home)
        env["XDG_CONFIG_HOME"] = str(self.fake_home / ".config")
        env.pop("GIT_CONFIG_GLOBAL", None)
        old_umask = os.umask(0o022)
        try:
            fail_un = subprocess.run(
                [sys.executable, str(UNINSTALL_PY), "--app-home", str(self.app_home), "--no-restart-daemon"],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                preexec_fn=lambda: os.umask(0o022),
            )
        finally:
            os.umask(old_umask)
        self.assertNotEqual(fail_un.returncode, 0)
        self.assert_posix_mode(ledger_file, 0o600)
        self.assertTrue(json.loads(ledger_file.read_text(encoding="utf-8"))["layoutPreviewBackup"].get("released"))

        shutil.rmtree(theme_file)
        ok_un = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(ok_un.returncode, 0, ok_un.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg)

    def test_interrupted_legacy_upgrade_retry_with_different_bundle_preserves_candidate(self) -> None:
        import base64

        inst = load_install_module()
        user_svg = b"<svg><!-- user-original-legacy --></svg>\n"
        edited_svg = b"<svg><!-- user-edited-before-upgrade --></svg>\n"
        bundle_a = b"<svg><!-- bundle-a --></svg>\n"
        bundle_b = b"<svg><!-- bundle-b --></svg>\n"

        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(edited_svg)
        os.chmod(preview_path, 0o600)

        legacy_backup = {
            "path": "layouts/keep.svg",
            "b64": base64.b64encode(user_svg).decode("ascii"),
            "mode": 0o600,
        }
        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(backup_file, legacy_backup)
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewBackupFile": inst.PREVIEW_BACKUP_REL,
                }
            ),
            encoding="utf-8",
        )

        # Model interruption after candidate write and bundle A copy, BEFORE backup/ledger digest commit.
        sha_a = inst.sha256_bytes(bundle_a)
        inst.preserve_legacy_recovery_candidate(
            self.app_home,
            "layouts/keep.svg",
            preview_path,
            legacy_backup,
            sha_a,
        )
        preview_path.write_bytes(bundle_a)

        # Retry upgrade with bundle B; existing uncommitted candidate E must NOT be overwritten by bundle A.
        src_b = self.root / "src-bundle-b"
        shutil.copytree(
            REPO_ROOT,
            src_b,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_b / "layouts" / "keep.svg").write_bytes(bundle_b)
        proc_b = run_script(
            src_b / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_b.returncode, 0, proc_b.stderr)

        candidate_file = inst.preview_recovery_candidate_path(self.app_home)
        self.assertTrue(candidate_file.is_file())
        self.assert_posix_mode(candidate_file, 0o600)
        candidate_data = json.loads(candidate_file.read_text(encoding="utf-8"))
        self.assertEqual(base64.b64decode(candidate_data["b64"]), edited_svg)
        self.assertTrue(candidate_data.get("committed"))

        sha_b = inst.sha256_bytes(bundle_b)
        final_backup = json.loads(backup_file.read_text(encoding="utf-8"))
        self.assertEqual(final_backup.get("installedSha256s"), [sha_b])

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg)
        self.assertEqual(base64.b64decode(json.loads(candidate_file.read_text(encoding="utf-8"))["b64"]), edited_svg)

    def test_interrupted_inline_preview_removal_retry_preserves_intervening_edit(self) -> None:
        import base64

        inst = load_install_module()
        user_svg = b"<svg><!-- inline-user-original --></svg>\n"
        old_bundled_svg = b"<svg><!-- inline-old-bundled --></svg>\n"
        intervening_edit = b"<svg><!-- edited-after-installer-restore --></svg>\n"

        src_no_preview = self.root / "src-no-preview-inline-guard"
        shutil.copytree(
            REPO_ROOT,
            src_no_preview,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_no_preview / "layouts" / "keep.svg").unlink()
        layout_json = src_no_preview / "layouts" / "keep.json"
        layout_data = json.loads(layout_json.read_text(encoding="utf-8"))
        layout_data.pop("preview", None)
        layout_json.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        for idx, (retry_cmd, include_released) in enumerate(
            [
                ("install", False),
                ("uninstall", False),
                ("install", True),
                ("uninstall", True),
            ]
        ):
            app_home = self.root / f"app-inline-retry-{idx}"
            preview_path = app_home / "layouts" / "keep.svg"
            preview_path.parent.mkdir(parents=True, exist_ok=True)
            preview_path.write_bytes(old_bundled_svg)

            ledger_file = app_home / ".herdr-keep-install.json"
            legacy_inline = {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(user_svg).decode("ascii"),
                "mode": 0o600,
            }
            ledger_data = {
                "layout": "keep",
                "mods": ["keep-sidebar"],
                "layoutPreview": "layouts/keep.svg",
                "layoutPreviewBackup": legacy_inline,
            }
            ledger_file.write_text(json.dumps(ledger_data), encoding="utf-8")
            os.chmod(ledger_file, 0o600)

            # Model installer persisting the guard before restoring, restoring U, and crashing before final ledger write.
            guarded, changed = inst.ensure_preview_recovery_guard(app_home, "layouts/keep.svg", legacy_inline)
            self.assertTrue(changed)
            assert guarded is not None
            ledger_data["layoutPreviewBackup"] = guarded
            old_umask = os.umask(0o022) if os.name == "posix" else None
            try:
                inst.write_json(ledger_file, ledger_data, mode=0o600)
                self.assert_posix_mode(ledger_file, 0o600)
                self.assertTrue(inst.restore_layout_preview_backup(app_home, "layouts/keep.svg", guarded))
                if include_released:
                    ledger_data["layoutPreviewBackup"] = {**guarded, "released": True}
                    inst.write_json(ledger_file, ledger_data, mode=0o600)
            finally:
                if old_umask is not None:
                    os.umask(old_umask)
            self.assert_posix_mode(ledger_file, 0o600)
            self.assertEqual(preview_path.read_bytes(), user_svg)

            # User edits the restored file before retrying with either install or uninstall.
            preview_path.write_bytes(intervening_edit)
            if retry_cmd == "install":
                proc = run_script(
                    src_no_preview / "scripts" / "install.py",
                    ["--app-home", str(app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
                    home_dir=self.fake_home,
                )
            else:
                proc = run_script(
                    UNINSTALL_PY,
                    ["--app-home", str(app_home), "--no-restart-daemon"],
                    home_dir=self.fake_home,
                )
            self.assertEqual(proc.returncode, 0, f"case={idx} ({retry_cmd}, released={include_released}): {proc.stderr}")
            self.assertTrue(preview_path.is_file(), f"case={idx}")
            self.assertEqual(preview_path.read_bytes(), intervening_edit, f"case={idx}")

        # Verify actual install.py path persists guard + released under umask 022 when interrupted before final ledger commit.
        real_app_home = self.root / "app-inline-real-interrupt"
        real_preview = real_app_home / "layouts" / "keep.svg"
        real_preview.parent.mkdir(parents=True, exist_ok=True)
        real_preview.write_bytes(old_bundled_svg)
        real_ledger = real_app_home / ".herdr-keep-install.json"
        real_ledger.write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewBackup": {
                        "path": "layouts/keep.svg",
                        "b64": base64.b64encode(user_svg).decode("ascii"),
                        "mode": 0o600,
                    },
                }
            ),
            encoding="utf-8",
        )
        os.chmod(real_ledger, 0o600)

        # Simulate hard kill in restore_layout_preview_backup's caller right after restore returns True (before ledger commit)
        probe_code = (
            "import importlib.util, os, sys; "
            + ("os.umask(0o022); " if os.name == "posix" else "") +
            f"spec = importlib.util.spec_from_file_location('staged_inst', {str(src_no_preview / 'scripts' / 'install.py')!r}); "
            "mod = importlib.util.module_from_spec(spec); "
            "spec.loader.exec_module(mod); "
            "orig_validate = mod.validate_or_clean_layout_state; "
            "mod.validate_or_clean_layout_state = lambda *a, **kw: os._exit(99); "
            f"sys.argv = ['install.py', '--app-home', {str(real_app_home)!r}, '--no-native', '--no-check', '--gemini-hooks=off', '--git-hooks=off']; "
            "mod.main()"
        )
        probe_env = dict(os.environ)
        probe_env["HOME"] = str(self.fake_home)
        probe_env["USERPROFILE"] = str(self.fake_home)
        probe_env["XDG_CONFIG_HOME"] = str(self.fake_home / ".config")
        probe_env.pop("GIT_CONFIG_GLOBAL", None)
        probe = subprocess.run([sys.executable, "-c", probe_code], env=probe_env, capture_output=True, text=True)
        self.assertEqual(probe.returncode, 99, probe.stderr)
        self.assert_posix_mode(real_ledger, 0o600)
        self.assertEqual(real_preview.read_bytes(), user_svg)
        interrupted_ledger = json.loads(real_ledger.read_text(encoding="utf-8"))
        self.assertTrue(interrupted_ledger["layoutPreviewBackup"].get("installedSha256s"))
        self.assertTrue(interrupted_ledger["layoutPreviewBackup"].get("released"))

        real_preview.write_bytes(intervening_edit)
        retry_real = run_script(
            src_no_preview / "scripts" / "install.py",
            ["--app-home", str(real_app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(retry_real.returncode, 0, retry_real.stderr)
        self.assertEqual(real_preview.read_bytes(), intervening_edit)

    def test_first_legacy_restore_preserves_preexisting_edit_in_recovery_candidate(self) -> None:
        import base64

        inst = load_install_module()
        user_svg = b"<svg><!-- legacy-original --></svg>\n"
        edited_svg = b"<svg><!-- pre-existing-user-edit --></svg>\n"

        src_no_preview = self.root / "src-no-preview-first-restore"
        shutil.copytree(
            REPO_ROOT,
            src_no_preview,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_no_preview / "layouts" / "keep.svg").unlink()
        layout_json = src_no_preview / "layouts" / "keep.json"
        layout_data = json.loads(layout_json.read_text(encoding="utf-8"))
        layout_data.pop("preview", None)
        layout_json.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        for mode in ("install", "uninstall"):
            app_home = self.root / f"app-legacy-edit-{mode}"
            preview_path = app_home / "layouts" / "keep.svg"
            preview_path.parent.mkdir(parents=True, exist_ok=True)
            preview_path.write_bytes(edited_svg)
            os.chmod(preview_path, 0o600)

            ledger_file = app_home / ".herdr-keep-install.json"
            ledger_file.write_text(
                json.dumps(
                    {
                        "layout": "keep",
                        "mods": ["keep-sidebar"],
                        "layoutPreview": "layouts/keep.svg",
                        "layoutPreviewBackup": {
                            "path": "layouts/keep.svg",
                            "b64": base64.b64encode(user_svg).decode("ascii"),
                            "mode": 0o600,
                        },
                    }
                ),
                encoding="utf-8",
            )
            os.chmod(ledger_file, 0o600)

            if mode == "install":
                proc = run_script(
                    src_no_preview / "scripts" / "install.py",
                    ["--app-home", str(app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
                    home_dir=self.fake_home,
                )
            else:
                proc = run_script(
                    UNINSTALL_PY,
                    ["--app-home", str(app_home), "--no-restart-daemon"],
                    home_dir=self.fake_home,
                )
            self.assertEqual(proc.returncode, 0, f"{mode}: {proc.stderr}")
            self.assertEqual(preview_path.read_bytes(), user_svg, mode)

            candidate_file = inst.preview_recovery_candidate_path(app_home)
            self.assertTrue(candidate_file.is_file(), mode)
            self.assert_posix_mode(candidate_file, 0o600, mode)
            candidate_data = json.loads(candidate_file.read_text(encoding="utf-8"))
            self.assertEqual(base64.b64decode(candidate_data["b64"]), edited_svg, mode)
            if os.name == "posix":
                self.assertEqual(candidate_data.get("mode"), 0o600, mode)
            self.assertTrue(candidate_data.get("committed"), mode)

        # Hashless layoutPreview without any backup also preserves edited SVG before unlinking on uninstall.
        app_unlink = self.root / "app-legacy-edit-no-backup"
        unlink_preview = app_unlink / "layouts" / "keep.svg"
        unlink_preview.parent.mkdir(parents=True, exist_ok=True)
        unlink_preview.write_bytes(edited_svg)
        os.chmod(unlink_preview, 0o600)
        (app_unlink / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep", "mods": ["keep-sidebar"], "layoutPreview": "layouts/keep.svg"}),
            encoding="utf-8",
        )
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(app_unlink), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        candidate_unlink = inst.preview_recovery_candidate_path(app_unlink)
        self.assertTrue(candidate_unlink.is_file())
        self.assert_posix_mode(candidate_unlink, 0o600)
        self.assertEqual(base64.b64decode(json.loads(candidate_unlink.read_text(encoding="utf-8"))["b64"]), edited_svg)

    def test_preview_path_change_does_not_carry_old_sha_into_new_target(self) -> None:
        inst = load_install_module()
        old_preview_bytes = b"<svg><!-- preview-a --></svg>\n"
        new_preview_bytes = b"<svg><!-- preview-b --></svg>\n"

        src_a = self.root / "src-preview-a"
        shutil.copytree(
            REPO_ROOT,
            src_a,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_a / "layouts" / "keep.svg").write_bytes(old_preview_bytes)
        proc_a = run_script(
            src_a / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_a.returncode, 0, proc_a.stderr)

        src_b = self.root / "src-preview-b"
        shutil.copytree(
            REPO_ROOT,
            src_b,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_b / "layouts" / "keep.svg").unlink()
        (src_b / "layouts" / "keep-alt.svg").write_bytes(new_preview_bytes)
        layout_json = src_b / "layouts" / "keep.json"
        layout_data = json.loads(layout_json.read_text(encoding="utf-8"))
        layout_data["preview"] = "layouts/keep-alt.svg"
        layout_json.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        proc_b = run_script(
            src_b / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_b.returncode, 0, proc_b.stderr)

        ledger = json.loads((self.app_home / ".herdr-keep-install.json").read_text(encoding="utf-8"))
        old_sha = inst.sha256_bytes(old_preview_bytes)
        self.assertNotIn(old_sha, ledger.get("layoutPreviewSha256s", []))

        # User replaces keep-alt.svg with content matching old preview-a; uninstall must keep it.
        installed_b = self.app_home / "layouts" / "keep-alt.svg"
        installed_b.write_bytes(old_preview_bytes)
        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertTrue(installed_b.is_file())
        self.assertEqual(installed_b.read_bytes(), old_preview_bytes)

    def test_released_durable_backup_with_stale_ledger_and_equal_bytes_preserves_file(self) -> None:
        import base64

        inst = load_install_module()
        bundled_bytes = (REPO_ROOT / "layouts" / "keep.svg").read_bytes()
        bundled_sha = inst.sha256_bytes(bundled_bytes)

        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(bundled_bytes)
        os.chmod(preview_path, 0o600)

        backup_file = inst.durable_preview_backup_path(self.app_home)
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(bundled_bytes).decode("ascii"),
                "mode": 0o600,
                "installedSha256s": [bundled_sha],
                "gen": "deadbeef12345678",
                "released": True,
            },
        )
        ledger_file = self.app_home / ".herdr-keep-install.json"
        ledger_file.write_text(
            json.dumps(
                {
                    "layout": "keep",
                    "mods": ["keep-sidebar"],
                    "layoutPreview": "layouts/keep.svg",
                    "layoutPreviewSha256s": [bundled_sha],
                    "layoutPreviewBackupFile": inst.PREVIEW_BACKUP_REL,
                    "layoutPreviewBackupGen": "deadbeef12345678",
                }
            ),
            encoding="utf-8",
        )

        # Next upgrade without a preview must not replay stale pre-release ownership.
        src_no_preview = self.root / "src-no-preview"
        shutil.copytree(
            REPO_ROOT,
            src_no_preview,
            ignore=shutil.ignore_patterns("node_modules", ".git", "server", "tests", ".venv"),
        )
        (src_no_preview / "layouts" / "keep.svg").unlink()
        layout_json = src_no_preview / "layouts" / "keep.json"
        layout_data = json.loads(layout_json.read_text(encoding="utf-8"))
        layout_data.pop("preview", None)
        layout_json.write_text(json.dumps(layout_data, indent=2) + "\n", encoding="utf-8")

        proc = run_script(
            src_no_preview / "scripts" / "install.py",
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--git-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), bundled_bytes)
        self.assert_posix_mode(preview_path, 0o600)

        # Also verify uninstall directly when durable released backup + stale ledger exist.
        inst.write_owner_only_json_atomic(
            backup_file,
            {
                "path": "layouts/keep.svg",
                "b64": base64.b64encode(bundled_bytes).decode("ascii"),
                "mode": 0o600,
                "installedSha256s": [bundled_sha],
                "gen": "cafebabe12345678",
                "released": True,
            },
        )
        ledger_data = json.loads(ledger_file.read_text(encoding="utf-8"))
        ledger_data["layoutPreview"] = "layouts/keep.svg"
        ledger_data["layoutPreviewSha256s"] = [bundled_sha]
        ledger_data["layoutPreviewBackupFile"] = inst.PREVIEW_BACKUP_REL
        ledger_data["layoutPreviewBackupGen"] = "cafebabe12345678"
        ledger_file.write_text(json.dumps(ledger_data), encoding="utf-8")

        un_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_proc.returncode, 0, un_proc.stderr)
        self.assertTrue(preview_path.is_file())
        self.assertEqual(preview_path.read_bytes(), bundled_bytes)
        self.assert_posix_mode(preview_path, 0o600)
        self.assertFalse(backup_file.exists())

    def test_untracked_preview_survives_uninstall_with_legacy_or_missing_ledger(self):
        user_svg_bytes = b"<svg><!-- untracked user svg --></svg>\n"
        preview_path = self.app_home / "layouts" / "keep.svg"
        preview_path.parent.mkdir(parents=True, exist_ok=True)

        # Case 1: legacy ledger without layoutPreview
        preview_path.write_bytes(user_svg_bytes)
        (self.app_home / ".herdr-keep-install.json").write_text(
            json.dumps({"layout": "keep"}),
            encoding="utf-8",
        )
        un_legacy = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_legacy.returncode, 0, un_legacy.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)

        # Case 2: missing ledger entirely
        un_missing = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.fake_home,
        )
        self.assertEqual(un_missing.returncode, 0, un_missing.stderr)
        self.assertEqual(preview_path.read_bytes(), user_svg_bytes)

    def test_qa_bridge_opt_in_installs_bridge(self):
        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off", "--qa-bridge"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for mod_name in EXPECTED_MODS:
            mod_dir = self.app_home / "mods" / mod_name
            self.assertIn(UI_BRIDGE_MARKER, (mod_dir / "main.js").read_text(encoding="utf-8"), f"--qa-bridge must install the bridge in {mod_name}")

        # Re-running without --qa-bridge removes the bridge from every mod
        proc2 = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--gemini-hooks=off"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        for mod_name in EXPECTED_MODS:
            mod_dir = self.app_home / "mods" / mod_name
            self.assertNotIn(UI_BRIDGE_MARKER, (mod_dir / "main.js").read_text(encoding="utf-8"), f"Default install after --qa-bridge must remove the bridge in {mod_name}")

    def test_atomic_mod_ordering_qa_shim_cleanup_and_layout_state_reset(self):
        state_dir = self.app_home / "layouts" / ".state"
        state_file = state_dir / "keep.json"
        shim_dir = self.app_home / "mods" / "keep-sidebar"
        stale_shim = shim_dir / "qa_shim.js"
        state_dir.mkdir(parents=True, exist_ok=True)
        shim_dir.mkdir(parents=True, exist_ok=True)
        state_file.write_text(
            json.dumps(
                {
                    "id": "root",
                    "children": [
                        {"id": "dup-1", "content": {"mod": "keep-sidebar"}},
                        {"id": "dup-2", "content": {"mod": "keep-sidebar"}},
                    ],
                }
            ),
            encoding="utf-8",
        )
        stale_shim.write_text("// stale shim", encoding="utf-8")

        proc = run_script(
            INSTALL_PY,
            ["--app-home", str(self.app_home), "--no-native", "--no-check", "--no-keys", "--no-programs"],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(state_file.exists(), "install.py removes corrupted layouts/.state/keep.json with duplicate mods")
        self.assertFalse(stale_shim.exists(), "install.py removes leftover qa_shim.js")
        for mod_name in EXPECTED_MODS:
            mod_json = json.loads((self.app_home / "mods" / mod_name / "mod.json").read_text(encoding="utf-8"))
            self.assertEqual(mod_json["place"], "none", f"{mod_name}/mod.json keeps place='none'")

        state_dir.mkdir(parents=True, exist_ok=True)
        state_file.write_text(json.dumps({"id": "root", "children": []}), encoding="utf-8")
        proc_reset = run_script(
            INSTALL_PY,
            [
                "--app-home",
                str(self.app_home),
                "--no-native",
                "--no-check",
                "--no-keys",
                "--no-programs",
                "--reset-layout-state",
            ],
            home_dir=self.fake_home,
        )
        self.assertEqual(proc_reset.returncode, 0, proc_reset.stderr)
        self.assertFalse(state_file.exists(), "install.py --reset-layout-state removes existing layouts/.state/keep.json")


def load_install_module():
    import importlib.util

    spec = importlib.util.spec_from_file_location("herdr_keep_install", INSTALL_PY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def git_version() -> tuple[int, int]:
    out = subprocess.run(["git", "--version"], capture_output=True, text=True).stdout.split()
    parts = (out[2] if len(out) > 2 else "0.0").split(".")
    return int(parts[0]), int(parts[1])


@unittest.skipIf(shutil.which("git") is None, "git required")
class TestGitPushHook(unittest.TestCase):
    """pre-push hook file: written for Herdr-launched agents to include via GIT_CONFIG_*, never wired into the
    user's git config; the global include an earlier version added is removed exactly."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="herdr-keep-git-hook-")
        self.root = Path(self._tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.app_home = self.root / "app home"
        self.env = {
            "HOME": str(self.home),
            "USERPROFILE": str(self.home),
            "XDG_CONFIG_HOME": str(self.home / ".config"),
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        self._saved = {k: os.environ.get(k) for k in [*self.env, "GIT_CONFIG_GLOBAL", "HC_TERMINAL_ID"]}
        os.environ.update(self.env)
        os.environ.pop("GIT_CONFIG_GLOBAL", None)
        os.environ.pop("HC_TERMINAL_ID", None)
        self.inst = load_install_module()

    def tearDown(self) -> None:
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def git(self, *args: str, cwd: Path | None = None, env: dict | None = None):
        return subprocess.run(
            ["git", *args],
            cwd=str(cwd) if cwd else None,
            env={**os.environ, **(env or {})},
            capture_output=True,
            text=True,
        )

    def include_env(self) -> dict:
        """What Herdr-launched Claude Code and Codex put in their shell environment."""
        return {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "include.path",
            "GIT_CONFIG_VALUE_0": str(self.app_home / "git" / "herdr-keep.gitconfig"),
        }

    def test_install_writes_hook_file_and_leaves_git_config_alone(self):
        gitconfig = self.home / ".gitconfig"
        original = "[user]\n\tname = Someone\n[include]\n\tpath = ~/other.gitconfig\n"
        gitconfig.write_text(original, encoding="utf-8")
        ledger: dict = {}

        self.assertIsNone(self.inst.install_git_hook(self.app_home, "/opt/keep/herdr-keepd", ledger))
        include_file = self.app_home / "git" / "herdr-keep.gitconfig"
        self.assertTrue(include_file.is_file())
        self.assertEqual(gitconfig.read_text(encoding="utf-8"), original)
        self.assertFalse((self.home / ".config" / "git" / "config").exists())
        self.assertEqual(ledger, {"gitHookFile": str(include_file)})

        (self.app_home / ".herdr-keep-install.json").write_text(json.dumps(ledger), encoding="utf-8")
        proc = run_script(UNINSTALL_PY, ["--app-home", str(self.app_home), "--no-restart-daemon"], home_dir=self.home)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(gitconfig.read_text(encoding="utf-8"), original)
        self.assertFalse(include_file.parent.exists(), "uninstall leaves no hook file behind")

    def test_legacy_global_include_is_removed_exactly(self):
        gitconfig = self.home / ".gitconfig"
        original = "[user]\n\tname = Someone\n[alias]\n\tst = status\n"
        gitconfig.write_text(original, encoding="utf-8")
        include_file = str(self.app_home / "git" / "herdr-keep.gitconfig")
        # What v0.1.15 left behind: one global include line, recorded in the ledger.
        self.git("config", "--global", "--add", "include.path", include_file)
        ledger: dict = {"gitHookInclude": include_file}
        self.assertIsNone(self.inst.install_git_hook(self.app_home, "herdr-keepd", ledger))
        self.assertEqual(self.git("config", "--global", "--get-all", "include.path").stdout, "")
        self.assertNotIn("gitHookInclude", ledger)
        self.assertIn("gitHookFile", ledger)

        # A symlinked (Home Manager) config is never edited; the user is told to drop the line.
        if os.name == "posix":
            gitconfig.unlink()
            managed = self.root / "store-config"
            managed.write_text(f"[include]\n\tpath = {include_file}\n", encoding="utf-8")
            xdg = self.home / ".config" / "git"
            xdg.mkdir(parents=True)
            (xdg / "config").symlink_to(managed)
            warn = self.inst.uninstall_git_hook(self.app_home, {"gitHookInclude": include_file})
            self.assertIn("no longer needed", warn or "")
            self.assertEqual(managed.read_text(encoding="utf-8"), f"[include]\n\tpath = {include_file}\n")
            self.assertFalse(Path(include_file).exists())

    @unittest.skipIf(os.name == "nt", "POSIX shell hook")
    def test_hook_records_only_through_agent_env_inside_herdr_and_never_blocks_push(self):
        if git_version() < (2, 54):
            self.skipTest("config-based hooks need git 2.54+")
        log = self.root / "calls.log"
        fake = self.root / "bin dir" / "herdr-keepd"
        fake.parent.mkdir()
        # A crashing daemon (non-zero exit) must still not block the push.
        fake.write_text(f'#!/bin/sh\necho "args:$*" >> "{log}"\ncat >> "{log}"\nexit 3\n', encoding="utf-8")
        fake.chmod(0o755)
        self.assertIsNone(self.inst.install_git_hook(self.app_home, str(fake), {}))

        remote = self.root / "remote.git"
        work = self.root / "work"
        self.git("init", "-q", "--bare", str(remote))
        self.git("init", "-q", str(work))
        ident = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        self.git("commit", "-q", "--allow-empty", "-m", "x", cwd=work, env=ident)
        self.git("remote", "add", "origin", str(remote), cwd=work)

        plain = self.git("push", "-q", "origin", "HEAD:refs/heads/a", cwd=work, env={"HC_TERMINAL_ID": "t7"})
        self.assertEqual(plain.returncode, 0, plain.stderr)
        self.assertFalse(log.exists(), "git without the agent's GIT_CONFIG_* never loads the hook")

        outside = self.git("push", "-q", "origin", "HEAD:refs/heads/o", cwd=work, env=self.include_env())
        self.assertEqual(outside.returncode, 0, outside.stderr)
        self.assertFalse(log.exists(), "no HC_TERMINAL_ID: hook must not call the daemon")

        inside = self.git("push", "-q", "origin", "HEAD:refs/heads/b", cwd=work, env={**self.include_env(), "HC_TERMINAL_ID": "t7"})
        self.assertEqual(inside.returncode, 0, inside.stderr)
        calls = log.read_text(encoding="utf-8")
        self.assertIn(f"args:git-hook pre-push origin {remote}", calls)
        self.assertIn("refs/heads/b", calls)

        fake.unlink()
        missing = self.git("push", "-q", "origin", "HEAD:refs/heads/c", cwd=work, env={**self.include_env(), "HC_TERMINAL_ID": "t7"})
        self.assertEqual(missing.returncode, 0, missing.stderr)

    def test_codex_gets_the_hook_include_only_when_hooks_are_on_with_toml_safe_paths(self):
        import tomllib

        app_home = self.root / "it's app home"
        self.inst.merge_programs(app_home, REPO_ROOT, {}, git_hooks=True)
        run = json.loads((app_home / "programs.json").read_text(encoding="utf-8"))["programs"]["codex"]["run"]
        self.assertEqual(run[:2], ["codex", "--no-daemon"])
        overrides = dict(v.split("=", 1) for v in run[3::2])
        prefix = "shell_environment_policy.set.GIT_CONFIG_"
        # Codex parses each value as TOML; the apostrophe in the path must not break it.
        value = tomllib.loads(f"v = {overrides[prefix + 'VALUE_0']}")["v"]
        self.assertEqual(value, str(app_home / "git" / "herdr-keep.gitconfig"))
        self.assertEqual(tomllib.loads(f"v = {overrides[prefix + 'COUNT']}")["v"], "1")

        # A non-BMP character stays literal: Codex's raw fallback would keep a `\ud83d` escape as text.
        emoji_home = self.root / "home \U0001F600"
        self.inst.merge_programs(emoji_home, REPO_ROOT, {}, git_hooks=True)
        run = json.loads((emoji_home / "programs.json").read_text(encoding="utf-8"))["programs"]["codex"]["run"]
        overrides = dict(v.split("=", 1) for v in run[3::2])
        self.assertNotIn("\\u", overrides[prefix + "VALUE_0"])
        value = tomllib.loads(f"v = {overrides[prefix + 'VALUE_0']}")["v"]
        self.assertEqual(value, str(emoji_home / "git" / "herdr-keep.gitconfig"))

        off_home = self.root / "off"
        self.inst.merge_programs(off_home, REPO_ROOT, {}, git_hooks=False)
        codex = json.loads((off_home / "programs.json").read_text(encoding="utf-8"))["programs"]["codex"]
        self.assertNotIn("run", codex, "hooks off: Herdr's own Codex launch is left as is")

    def test_omp_loads_the_hook_extension_only_when_hooks_are_on(self):
        def omp_entry(app_home: Path, git_hooks: bool) -> dict:
            self.inst.merge_programs(app_home, REPO_ROOT, {}, git_hooks=git_hooks)
            return json.loads((app_home / "programs.json").read_text(encoding="utf-8"))["programs"]["omp"]

        # Herdr starts omp on other machines with this entry too, whose home folder may differ.
        under_home = Path.home() / ".config" / "herdr-app"
        self.assertEqual(self.inst.omp_git_hook_args(under_home), ["-e", "~/.config/herdr-app/git/herdr-keep-omp.ts"])
        outside = self.root / "outside home"
        self.assertEqual(omp_entry(outside, True)["run"], ["omp", "-e", str(outside / "git" / "herdr-keep-omp.ts")])
        self.assertNotIn("run", omp_entry(self.root / "off", False), "hooks off: Herdr's own omp launch is left as is")

        ledger: dict = {}
        extension = self.app_home / "git" / "herdr-keep-omp.ts"
        self.inst.install_git_hook(self.app_home, "herdr-keepd", ledger)
        self.assertTrue(extension.is_file())
        self.inst.uninstall_git_hook(self.app_home, ledger)
        self.assertFalse(extension.exists())

    def test_failed_legacy_include_removal_keeps_the_record_for_a_retry(self):
        gitconfig = self.home / ".gitconfig"
        include_file = str(self.app_home / "git" / "herdr-keep.gitconfig")
        gitconfig.write_text("[user]\n\tname = Someone\n", encoding="utf-8")
        self.git("config", "--global", "--add", "include.path", include_file)
        ledger: dict = {"gitHookInclude": include_file}
        lock = self.home / ".gitconfig.lock"
        lock.write_text("", encoding="utf-8")  # another git holds the config: reading works, writing fails
        warn = self.inst.install_git_hook(self.app_home, "herdr-keepd", ledger)
        self.assertIn("retry", warn or "")
        self.assertEqual(ledger.get("gitHookInclude"), include_file)
        lock.unlink()
        self.assertIsNone(self.inst.install_git_hook(self.app_home, "herdr-keepd", ledger))
        self.assertNotIn("gitHookInclude", ledger)
        self.assertEqual(self.git("config", "--global", "--get-all", "include.path").stdout, "")

    def test_keep_layout_options_and_preview_contract(self):
        layout_doc = json.loads((REPO_ROOT / "layouts" / "keep.json").read_text(encoding="utf-8"))
        self.assertTrue(isinstance(layout_doc.get("title"), str) and layout_doc["title"].strip())
        self.assertEqual(layout_doc.get("preview"), "layouts/keep.svg")
        self.assertTrue((REPO_ROOT / "layouts" / "keep.svg").is_file())

        node_ids: set[str] = set()

        def collect_ids(node):
            if isinstance(node, dict):
                nid = node.get("id")
                if isinstance(nid, str) and nid:
                    node_ids.add(nid)
                for ch in node.get("children") or []:
                    collect_ids(ch)

        collect_ids(layout_doc)

        options = layout_doc.get("options")
        self.assertIsInstance(options, dict)
        self.assertGreater(len(options), 0)

        key_re = re.compile(r"^[a-z_][a-z0-9_]*$")
        protected_nodes = {"sidebar", "panel", "statusbar"}

        for opt_key, opt in options.items():
            self.assertRegex(opt_key, key_re)
            self.assertNotEqual(opt_key, "__proto__")
            self.assertIsInstance(opt.get("label"), str)
            self.assertTrue(opt["label"].strip())
            kind = opt.get("kind")
            self.assertIn(kind, ("switch", "choice"))
            if kind == "switch":
                self.assertIsInstance(opt.get("default"), bool)
                valid_values = {"off", "on"}
            else:
                choices = opt.get("choices")
                self.assertIsInstance(choices, list)
                self.assertGreaterEqual(len(choices), 2)
                self.assertLessEqual(len(choices), 6)
                values = [c["value"] for c in choices]
                self.assertEqual(len(values), len(set(values)))
                self.assertIn(opt.get("default"), values)
                valid_values = set(values)

            set_map = opt.get("set") or {}
            self.assertIsInstance(set_map, dict)
            for val_key, node_patches in set_map.items():
                self.assertIn(val_key, valid_values)
                self.assertIsInstance(node_patches, dict)
                for target_id, patch in node_patches.items():
                    self.assertIn(target_id, node_ids, f"Unknown set target {target_id!r} in option {opt_key!r}")
                    if target_id in protected_nodes and isinstance(patch, dict):
                        self.assertNotIn("hidden", patch)
                        self.assertNotIn("size", patch)

    def test_resolve_layout_preview_rel_rejects_noncanonical_paths(self):
        self.assertEqual(self.inst.resolve_layout_preview_rel({"preview": "layouts/keep.svg"}), Path("layouts/keep.svg"))
        self.assertIsNone(self.inst.resolve_layout_preview_rel({}))
        for bad in (
            "",
            "   ",
            " layouts/keep.svg",
            "layouts/keep.svg ",
            "./layouts/keep.svg",
            "layouts//keep.svg",
            "layouts\\keep.svg",
            "/layouts/keep.svg",
            "../keep.svg",
            "layouts/../keep.svg",
            123,
        ):
            with self.assertRaises(ValueError, msg=f"Expected ValueError for {bad!r}"):
                self.inst.resolve_layout_preview_rel({"preview": bad})

    def test_agent_hooks_install_idempotent_preserve_user_hooks_and_uninstall(self):
        # Seed pre-existing user settings & hooks that must survive install/uninstall intact
        gemini_dir = self.home / ".gemini"
        gemini_dir.mkdir(parents=True, exist_ok=True)
        gemini_settings_path = gemini_dir / "settings.json"
        gemini_settings_path.write_text(
            json.dumps(
                {
                    "selectedAuthType": "oauth-personal",
                    "hooks": {
                        "SessionStart": [
                            {"hooks": [{"name": "user-custom", "type": "command", "command": "echo hi"}]}
                        ]
                    },
                }
            ),
            encoding="utf-8",
        )
        agy_hooks_path = gemini_dir / "config" / "hooks.json"
        agy_hooks_path.parent.mkdir(parents=True, exist_ok=True)
        agy_hooks_path.write_text(json.dumps({"custom": {"SessionStart": []}}), encoding="utf-8")

        cursor_path = self.home / ".cursor" / "hooks.json"
        cursor_path.parent.mkdir(parents=True, exist_ok=True)
        cursor_path.write_text(
            json.dumps({"version": 1, "hooks": {"sessionStart": [{"command": "echo cursor-user"}]}}),
            encoding="utf-8",
        )

        copilot_pre = self.home / ".copilot" / "hooks" / "herdr-keep.json"
        copilot_pre.parent.mkdir(parents=True, exist_ok=True)
        copilot_pre.write_text('{"custom":"keep-user-file"}\n', encoding="utf-8")

        # Install with --agent-hooks=on (and --gemini-hooks=on) twice to verify idempotency
        for _ in range(2):
            proc = run_script(
                INSTALL_PY,
                [
                    "--app-home",
                    str(self.app_home),
                    "--no-native",
                    "--no-check",
                    "--gemini-hooks=on",
                    "--agent-hooks=on",
                ],
                home_dir=self.home,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

        copilot_doc = json.loads((self.home / ".copilot" / "hooks" / "herdr-keep.json").read_text(encoding="utf-8"))
        self.assertEqual(copilot_doc["version"], 1)
        self.assertIn("sessionStart", copilot_doc["hooks"])
        self.assertIn("--event session_start", copilot_doc["hooks"]["sessionStart"][0]["command"])

        grok_doc = json.loads((self.home / ".grok" / "hooks" / "herdr-keep.json").read_text(encoding="utf-8"))
        self.assertIn("SessionStart", grok_doc["hooks"])

        gem_after = json.loads(gemini_settings_path.read_text(encoding="utf-8"))
        self.assertEqual(gem_after["selectedAuthType"], "oauth-personal")
        gem_ss = gem_after["hooks"]["SessionStart"]
        self.assertEqual(len(gem_ss), 2, f"Expected user hook + single idempotent herdr-keep hook, got {gem_ss}")
        self.assertEqual(gem_ss[0]["hooks"][0]["name"], "user-custom")
        self.assertEqual(gem_ss[1]["hooks"][0]["name"], "herdr-keep")
        self.assertIn("AfterAgent", gem_after["hooks"])

        # agy's ~/.gemini/config/hooks.json stays completely separate from Gemini CLI ~/.gemini/settings.json
        agy_after = json.loads(agy_hooks_path.read_text(encoding="utf-8"))
        self.assertIn("herdr-session", agy_after)
        self.assertIn("custom", agy_after)

        cur_after = json.loads(cursor_path.read_text(encoding="utf-8"))
        cur_ss = cur_after["hooks"]["sessionStart"]
        self.assertEqual(len(cur_ss), 2, f"Expected user cursor hook + single herdr-keep hook, got {cur_ss}")
        self.assertEqual(cur_ss[0]["command"], "echo cursor-user")
        self.assertEqual(cur_ss[1]["timeout"], 5)

        # Uninstall restores pre-existing files with zero user hook loss and removes standalone hook files
        u_proc = run_script(
            UNINSTALL_PY,
            ["--app-home", str(self.app_home), "--no-restart-daemon"],
            home_dir=self.home,
        )
        self.assertEqual(u_proc.returncode, 0, u_proc.stderr)
        self.assertEqual(
            copilot_pre.read_text(encoding="utf-8"),
            '{"custom":"keep-user-file"}\n',
            "Pre-existing copilot herdr-keep.json must be restored cleanly on uninstall",
        )
        self.assertFalse((self.home / ".grok" / "hooks" / "herdr-keep.json").exists())
        gem_restored = json.loads(gemini_settings_path.read_text(encoding="utf-8"))
        self.assertEqual(gem_restored["selectedAuthType"], "oauth-personal")
        self.assertEqual(
            gem_restored["hooks"],
            {"SessionStart": [{"hooks": [{"name": "user-custom", "type": "command", "command": "echo hi"}]}]},
        )
        cur_restored = json.loads(cursor_path.read_text(encoding="utf-8"))
        self.assertEqual(cur_restored, {"version": 1, "hooks": {"sessionStart": [{"command": "echo cursor-user"}]}})


if __name__ == "__main__":
    unittest.main()
