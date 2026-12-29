import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const IS_WIN = process.platform === "win32";
const PYTHON = IS_WIN ? "python" : "python3";
const BIN_NAME = IS_WIN ? "herdr-keepd.exe" : "herdr-keepd";
const DAEMON_BIN = path.resolve(
  REPO_ROOT,
  process.env.HERDR_KEEPD_BIN || path.join("server", "target", "release", BIN_NAME)
);

assert.ok(fs.existsSync(DAEMON_BIN), `Missing herdr-keepd binary: ${DAEMON_BIN}`);

function detectAssetName() {
  const osPart =
    process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : IS_WIN ? "windows" : null;
  const archPart = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
  if (!osPart || !archPart) return null;
  return `herdr-keepd-${osPart}-${archPart}.tar.gz`;
}

const ASSET_NAME = detectAssetName();
assert.ok(ASSET_NAME, `Unsupported test host platform=${process.platform} arch=${process.arch}`);

function buildTarGzWithBinary(tmpDir, name, binarySourceOrBytes) {
  const stage = path.join(tmpDir, `stage-${name}`);
  fs.mkdirSync(stage, { recursive: true });
  const binPath = path.join(stage, BIN_NAME);
  if (typeof binarySourceOrBytes === "string") {
    fs.copyFileSync(binarySourceOrBytes, binPath);
  } else {
    fs.writeFileSync(binPath, binarySourceOrBytes);
  }
  if (!IS_WIN) fs.chmodSync(binPath, 0o755);
  const archive = path.join(tmpDir, `${name}.tar.gz`);
  execFileSync(PYTHON, [
    "-c",
    "import sys, tarfile; tf = tarfile.open(sys.argv[1], 'w:gz'); tf.add(sys.argv[2], arcname=sys.argv[3]); tf.close()",
    archive,
    binPath,
    BIN_NAME,
  ]);
  const buf = fs.readFileSync(archive);
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  return { buf, sha };
}

function buildPathWithoutCargo(tmpDir) {
  const cleanDir = path.join(tmpDir, "no-cargo-path");
  fs.mkdirSync(cleanDir, { recursive: true });
  const outEntries = [];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir || !fs.existsSync(dir)) continue;
    const hasCargo =
      fs.existsSync(path.join(dir, "cargo")) ||
      fs.existsSync(path.join(dir, "cargo.exe")) ||
      (IS_WIN && (fs.existsSync(path.join(dir, "cargo.cmd")) || fs.existsSync(path.join(dir, "cargo.bat"))));
    if (!hasCargo) {
      outEntries.push(dir);
      continue;
    }
    if (IS_WIN) {
      // Symlinks often require elevated privileges on Windows; omitting the dir keeps python/bun if separate,
      // and cargo check explicitly tests absence of cargo.
      continue;
    }
    const mirror = path.join(cleanDir, `m-${outEntries.length}`);
    fs.mkdirSync(mirror, { recursive: true });
    for (const ent of fs.readdirSync(dir)) {
      if (ent === "cargo" || ent === "cargo.exe") continue;
      const src = path.join(dir, ent);
      const dst = path.join(mirror, ent);
      if (!fs.existsSync(dst)) {
        try {
          fs.symlinkSync(src, dst);
        } catch {
          // ignore duplicate/unreadable entries
        }
      }
    }
    outEntries.push(mirror);
  }
  return outEntries.join(path.delimiter);
}

function readLedger(appHome) {
  return JSON.parse(fs.readFileSync(path.join(appHome, ".herdr-keep-install.json"), "utf8"));
}

function readClaudeHookCommand(appHome) {
  const hooks = JSON.parse(
    fs.readFileSync(path.join(appHome, "agent-hooks", "claude-plugin", "hooks", "hooks.json"), "utf8")
  );
  return hooks.hooks.SessionStart[0].hooks[0].command;
}

function expectedHookCmd(exe, args) {
  const q = exe.includes(" ") ? `"${exe}"` : exe;
  return `${q} ${args}`;
}

function setTreeWritable(rootDir, writable) {
  if (!fs.existsSync(rootDir)) return;
  const walk = (entryPath) => {
    const lst = fs.lstatSync(entryPath);
    if (lst.isSymbolicLink()) return;
    if (lst.isDirectory()) {
      if (writable) {
        fs.chmodSync(entryPath, lst.mode | 0o200);
      }
      for (const name of fs.readdirSync(entryPath)) {
        walk(path.join(entryPath, name));
      }
      if (!writable && !IS_WIN) {
        fs.chmodSync(entryPath, lst.mode & ~0o222);
      }
    } else {
      fs.chmodSync(entryPath, writable ? lst.mode | 0o200 : lst.mode & ~0o222);
    }
  };
  walk(rootDir);
}

const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-keep-install-fb-")));
let server;
let sharedIsoRoot;

try {
  const goodPkg = buildTarGzWithBinary(tmpRoot, "good", DAEMON_BIN);
  const badPkg = buildTarGzWithBinary(tmpRoot, "corrupt", Buffer.from("#!/bin/sh\necho bad >&2\nexit 2\n"));
  const noCargoPath = buildPathWithoutCargo(tmpRoot);
  const shortTmpBase = fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  sharedIsoRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(shortTmpBase, "hkfb-")));
  const baseTestEnv = {
    ...process.env,
    PATH: noCargoPath,
    HERDR_KEEPD_STATE_DIR: path.join(sharedIsoRoot, "state"),
    HERDR_CORE_SOCK: path.join(sharedIsoRoot, "core.sock"),
    // Point git's global config at a scratch file, so the check below proves the installer never writes it.
    GIT_CONFIG_GLOBAL: path.join(sharedIsoRoot, "gitconfig"),
  };

  let mode = "ok";
  server = http.createServer((req, res) => {
    if (mode === "not-found") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      if (mode === "bad-sha") {
        res.end(`${"0".repeat(64)}  ${ASSET_NAME}\n`);
      } else if (mode === "corrupt-bin") {
        res.end(`${badPkg.sha}  ${ASSET_NAME}\n`);
      } else {
        res.end(`${goodPkg.sha}  ${ASSET_NAME}\n`);
      }
      return;
    }
    if (req.url === `/${ASSET_NAME}`) {
      const data = mode === "corrupt-bin" ? badPkg.buf : goodPkg.buf;
      res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": String(data.length) });
      res.end(data);
      return;
    }
    res.writeHead(404);
    res.end("unknown");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const installScript = path.join(REPO_ROOT, "scripts", "install.py");

  // 1. Tier 1: Valid prebuilt release download + SHA256 verify + version --json check
  {
    mode = "ok";
    const appHome = path.join(tmpRoot, "app-tier1");
    await execFileAsync(
      PYTHON,
      [installScript, "--app-home", appHome, "--release-base-url", baseUrl, "--no-check", "--no-keys", "--no-programs"],
      { cwd: REPO_ROOT, env: baseTestEnv }
    );
    const ledger = readLedger(appHome);
    assert.equal(ledger.daemonSource, "github-release", "Tier 1 records daemonSource=github-release");
    const installedBin = path.join(appHome, "bin", BIN_NAME);
    assert.equal(fs.existsSync(installedBin), true, "Tier 1 installs herdr-keepd binary");
    const verJson = JSON.parse(execFileSync(installedBin, ["version", "--json"], { encoding: "utf8" }));
    assert.ok(
      verJson.schema_range && typeof verJson.schema_range.min === "number",
      "Downloaded herdr-keepd executes version --json"
    );
    assert.equal(readClaudeHookCommand(appHome), expectedHookCmd(installedBin, "hook claude"));
    assert.ok(
      fs.existsSync(path.join(appHome, "git", "herdr-keep.gitconfig")),
      "Default install writes the pre-push hook file that Herdr-launched agents include"
    );
    // The omp extension appends the include after existing ones, and only once however often omp reloads it.
    const ompExtension = path.join(appHome, "git", "herdr-keep-omp.ts");
    const loadTwice = (count) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "-e",
            `const { default: load } = await import(${JSON.stringify(ompExtension)}); load(); load();
             console.log(JSON.stringify(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_") && k !== "GIT_CONFIG_GLOBAL").sort()));`,
          ],
          {
            encoding: "utf8",
            env: { PATH: process.env.PATH, ...(count ? { GIT_CONFIG_COUNT: count } : {}) },
          }
        )
      );
    const hookFile = path.join(appHome, "git", "herdr-keep.gitconfig");
    for (const [count, index] of [
      [undefined, 0],
      ["2", 2],
      ["+01", 1],
    ]) {
      assert.deepEqual(loadTwice(count), [
        ["GIT_CONFIG_COUNT", String(index + 1)],
        [`GIT_CONFIG_KEY_${index}`, "include.path"],
        [`GIT_CONFIG_VALUE_${index}`, hookFile],
      ]);
    }
    assert.deepEqual(loadTwice("x"), [["GIT_CONFIG_COUNT", "x"]], "a count git rejects is left alone");
    assert.equal(
      fs.existsSync(baseTestEnv.GIT_CONFIG_GLOBAL),
      false,
      "Default install leaves the global git config untouched"
    );
    console.log("PASS Install-1: Tier 1 GitHub Release prebuilt download + SHA256 + binary verification");
  }

  // 2. Tier 1 checksum mismatch + no cargo -> Tier 3 POSIX shell hook fallback
  {
    mode = "bad-sha";
    const appHome = path.join(tmpRoot, "app-tier3-sha");
    await execFileAsync(
      PYTHON,
      [installScript, "--app-home", appHome, "--daemon-only", "--release-base-url", baseUrl],
      { cwd: REPO_ROOT, env: baseTestEnv }
    );
    const ledger = readLedger(appHome);
    assert.equal(ledger.daemonSource, "script-fallback", "Bad checksum without cargo falls back to script-fallback");
    assert.equal(
      fs.existsSync(path.join(appHome, "bin", BIN_NAME)),
      false,
      "Corrupt/failed download must not install daemon binary"
    );
    assert.equal(
      readClaudeHookCommand(appHome),
      expectedHookCmd(path.join(appHome, "bin", "herdr-hook-json.sh"), "claude")
    );
    console.log("PASS Install-2: Tier 1 checksum mismatch cleanly falls back to POSIX herdr-hook-json.sh");
  }

  // 3. Tier 1 404 + cargo present -> Tier 2 local cargo build fallback
  {
    mode = "not-found";
    const fakeRepo = path.join(tmpRoot, "fake-repo");
    fs.mkdirSync(fakeRepo, { recursive: true });
    for (const item of [
      "manifest.json",
      "protocol",
      "layouts",
      "themes",
      "mods",
      "src",
      "config",
      "agent-hooks",
      "bin",
      ...(fs.existsSync(path.join(REPO_ROOT, "dist")) ? ["dist"] : []),
    ]) {
      const srcItem = path.join(REPO_ROOT, item);
      const dstItem = path.join(fakeRepo, item);
      if (IS_WIN) {
        fs.cpSync(srcItem, dstItem, { recursive: true });
      } else {
        fs.symlinkSync(srcItem, dstItem);
      }
    }
    fs.mkdirSync(path.join(fakeRepo, "scripts"), { recursive: true });
    fs.copyFileSync(installScript, path.join(fakeRepo, "scripts", "install.py"));
    fs.mkdirSync(path.join(fakeRepo, "server"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, "server", "Cargo.toml"),
      '[package]\nname = "herdr-keepd"\nversion = "0.1.0"\n'
    );

    const fakeCargoDir = path.join(tmpRoot, "fake-cargo-bin");
    fs.mkdirSync(fakeCargoDir, { recursive: true });
    const targetReleaseDir = path.join(fakeRepo, "server", "target", "release");
    if (IS_WIN) {
      const fakeCargo = path.join(fakeCargoDir, "cargo.cmd");
      fs.writeFileSync(
        fakeCargo,
        `@echo off\r\nmkdir "${targetReleaseDir}" 2>nul\r\ncopy /Y "${DAEMON_BIN}" "${path.join(targetReleaseDir, BIN_NAME)}" >nul\r\n`
      );
    } else {
      const fakeCargo = path.join(fakeCargoDir, "cargo");
      fs.writeFileSync(
        fakeCargo,
        `#!/bin/sh
set -eu
mkdir -p "${targetReleaseDir}"
cp "${DAEMON_BIN}" "${path.join(targetReleaseDir, BIN_NAME)}"
chmod 755 "${path.join(targetReleaseDir, BIN_NAME)}"
`
      );
      fs.chmodSync(fakeCargo, 0o755);
    }

    const appHome = path.join(tmpRoot, "app-tier2-cargo");
    await execFileAsync(
      PYTHON,
      [
        path.join(fakeRepo, "scripts", "install.py"),
        "--app-home",
        appHome,
        "--daemon-only",
        "--release-base-url",
        baseUrl,
      ],
      { cwd: fakeRepo, env: { ...baseTestEnv, PATH: `${fakeCargoDir}${path.delimiter}${noCargoPath}` } }
    );
    const ledger = readLedger(appHome);
    assert.equal(ledger.daemonSource, "cargo-local", "Tier 1 failure with cargo present falls back to cargo-local");
    const installedBin = path.join(appHome, "bin", BIN_NAME);
    assert.equal(fs.existsSync(installedBin), true, "Tier 2 installs locally built herdr-keepd");
    assert.equal(readClaudeHookCommand(appHome), expectedHookCmd(installedBin, "hook claude"));
    console.log("PASS Install-3: Tier 1 404 falls back to Tier 2 local cargo build");
  }

  // 4. Corrupt binary inside valid-checksum tarball + no cargo -> Tier 3 script-fallback
  {
    mode = "corrupt-bin";
    const appHome = path.join(tmpRoot, "app-tier3-corrupt");
    await execFileAsync(
      PYTHON,
      [installScript, "--app-home", appHome, "--daemon-only", "--release-base-url", baseUrl],
      { cwd: REPO_ROOT, env: baseTestEnv }
    );
    const ledger = readLedger(appHome);
    assert.equal(
      ledger.daemonSource,
      "script-fallback",
      "Incompatible/corrupt binary rejected by smoke check falls back to script-fallback"
    );
    assert.equal(
      fs.existsSync(path.join(appHome, "bin", BIN_NAME)),
      false,
      "Rejected binary must not be copied to <app-home>/bin"
    );
    assert.equal(
      readClaudeHookCommand(appHome),
      expectedHookCmd(path.join(appHome, "bin", "herdr-hook-json.sh"), "claude")
    );
    console.log("PASS Install-4: Corrupt prebuilt binary fails smoke check -> Tier 3 POSIX script fallback");
  }

  // 5. Read-only source tree (e.g. /nix/store) reinstall is idempotent
  {
    const roRepo = path.join(tmpRoot, "ro-repo");
    fs.mkdirSync(roRepo, { recursive: true });
    for (const item of [
      "manifest.json",
      "protocol",
      "layouts",
      "themes",
      "mods",
      "src",
      "config",
      "agent-hooks",
      "bin",
      "scripts",
      ...(fs.existsSync(path.join(REPO_ROOT, "dist")) ? ["dist"] : []),
    ]) {
      fs.cpSync(path.join(REPO_ROOT, item), path.join(roRepo, item), { recursive: true });
    }
    setTreeWritable(roRepo, false);

    const roInstallScript = path.join(roRepo, "scripts", "install.py");
    const roUninstallScript = path.join(roRepo, "scripts", "uninstall.py");
    const appHome = path.join(tmpRoot, "app-ro-full");

    for (const pass of [1, 2]) {
      await execFileAsync(
        PYTHON,
        [
          roInstallScript,
          "--app-home",
          appHome,
          "--prebuilt-bin",
          DAEMON_BIN,
          "--no-check",
          "--no-keys",
          "--no-programs",
        ],
        { cwd: roRepo, env: baseTestEnv }
      );
      for (const rel of [
        path.join("bin", "herdr-hook-json.sh"),
        path.join("bin", "herdr-record-session.sh"),
        path.join("agent-hooks", "claude-plugin", ".claude-plugin", "plugin.json"),
        path.join("layouts", "keep.json"),
        path.join("themes", "keep.json"),
      ]) {
        const destPath = path.join(appHome, rel);
        assert.equal(fs.existsSync(destPath), true, `Pass ${pass}: expected ${rel} to exist`);
        const st = fs.statSync(destPath);
        assert.notEqual(st.mode & 0o200, 0, `Pass ${pass}: expected ${rel} to remain owner-writable`);
        if (!IS_WIN && rel.startsWith(`bin${path.sep}`)) {
          assert.notEqual(st.mode & 0o111, 0, `Pass ${pass}: expected ${rel} to keep executable bit`);
        }
      }
    }

    const daemonOnlyHome = path.join(tmpRoot, "app-ro-daemon-only");
    for (const pass of [1, 2]) {
      await execFileAsync(
        PYTHON,
        [roInstallScript, "--app-home", daemonOnlyHome, "--daemon-only", "--prebuilt-bin", DAEMON_BIN, "--no-check"],
        { cwd: roRepo, env: baseTestEnv }
      );
      assert.equal(
        fs.existsSync(path.join(daemonOnlyHome, "bin", "herdr-hook-json.sh")),
        true,
        `Daemon-only pass ${pass}: expected herdr-hook-json.sh to exist`
      );
    }

    await execFileAsync(PYTHON, [roUninstallScript, "--app-home", appHome], {
      cwd: roRepo,
      env: baseTestEnv,
    });
    console.log("PASS Install-5: Read-only source tree reinstall and uninstall succeed idempotently");
  }

  // 6. Reinstalling over an already-running daemon automatically restarts it (even without --start-daemon)
  {
    const shortTmpBase = fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
    const isoRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(shortTmpBase, "hkifb-")));
    const appHome = path.join(isoRoot, "app");
    const stateDir = path.join(isoRoot, "state");
    const coreSock = path.join(isoRoot, "core.sock");
    const isoEnv = {
      ...process.env,
      PATH: noCargoPath,
      HERDR_APP_HOME: appHome,
      HERDR_KEEPD_STATE_DIR: stateDir,
      HERDR_CORE_SOCK: coreSock,
      GIT_CONFIG_GLOBAL: path.join(sharedIsoRoot, "gitconfig"),
    };
    const installedBin = path.join(appHome, "bin", BIN_NAME);
    try {
      await execFileAsync(
        PYTHON,
        [
          installScript,
          "--app-home",
          appHome,
          "--prebuilt-bin",
          DAEMON_BIN,
          "--no-check",
          "--no-keys",
          "--no-programs",
          "--start-daemon",
        ],
        { cwd: REPO_ROOT, env: isoEnv }
      );
      const stBefore = JSON.parse(execFileSync(installedBin, ["status", "--json"], { env: isoEnv, encoding: "utf8" }));
      assert.equal(stBefore.running, true, "Initial --start-daemon starts isolated daemon");

      // Reinstall WITHOUT --start-daemon while daemon is running
      await execFileAsync(
        PYTHON,
        [
          installScript,
          "--app-home",
          appHome,
          "--prebuilt-bin",
          DAEMON_BIN,
          "--no-check",
          "--no-keys",
          "--no-programs",
        ],
        { cwd: REPO_ROOT, env: isoEnv }
      );
      const stAfter = JSON.parse(execFileSync(installedBin, ["status", "--json"], { env: isoEnv, encoding: "utf8" }));
      assert.equal(
        stAfter.running,
        true,
        "Reinstall automatically restarts previously running daemon even without --start-daemon"
      );
      assert.notEqual(stAfter.pid, stBefore.pid, "Daemon was replaced and restarted under a fresh PID");

      // Reinstall with HERDR_KEEP_NO_RESTART_DAEMON=1 leaves service-managed daemon PID untouched
      await execFileAsync(
        PYTHON,
        [
          installScript,
          "--app-home",
          appHome,
          "--prebuilt-bin",
          DAEMON_BIN,
          "--no-check",
          "--no-keys",
          "--no-programs",
        ],
        { cwd: REPO_ROOT, env: { ...isoEnv, HERDR_KEEP_NO_RESTART_DAEMON: "1" } }
      );
      const stNoRestart = JSON.parse(
        execFileSync(installedBin, ["status", "--json"], { env: isoEnv, encoding: "utf8" })
      );
      assert.equal(stNoRestart.running, true);
      assert.equal(
        stNoRestart.pid,
        stAfter.pid,
        "HERDR_KEEP_NO_RESTART_DAEMON=1 keeps service-managed daemon running without restart"
      );
      console.log(
        "PASS Install-6: Reinstall auto-restarts standalone daemon and honors HERDR_KEEP_NO_RESTART_DAEMON=1"
      );
    } finally {
      if (fs.existsSync(installedBin)) {
        try {
          execFileSync(installedBin, ["stop"], { env: isoEnv, stdio: "ignore", timeout: 5000 });
        } catch {}
      }
      fs.rmSync(isoRoot, { recursive: true, force: true });
    }
  }

  console.log("\nALL 6 INSTALL FALLBACK TESTS PASSED!");
} finally {
  if (server) server.close();
  setTreeWritable(tmpRoot, true);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (sharedIsoRoot) {
    fs.rmSync(sharedIsoRoot, { recursive: true, force: true });
  }
}
