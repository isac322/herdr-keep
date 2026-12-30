import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const IS_WIN = process.platform === "win32";
const BIN_NAME = IS_WIN ? "herdr-keepd.exe" : "herdr-keepd";
const DAEMON_BIN = path.resolve(
  REPO_ROOT,
  process.env.HERDR_KEEPD_BIN || path.join("server", "target", "release", BIN_NAME)
);

let pipeSeq = 0;
function makeCoreSock(dir, name = "core") {
  if (IS_WIN) {
    return `\\\\.\\pipe\\hke2e-${process.pid}-${++pipeSeq}-${name}`;
  }
  return path.join(dir, `${name}.sock`);
}

assert.ok(fs.existsSync(DAEMON_BIN), `Missing herdr-keepd binary: ${DAEMON_BIN}`);

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

async function waitForFile(filePath, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const txt = fs.readFileSync(filePath, "utf8").trim();
      if (txt) return txt;
    }
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function startMockCore(sockPath, state = {}) {
  const spaces = state.spaces || [];
  const panes = state.panes || [];
  const terminals = state.terminals || [];
  const machines = state.machines || [];
  const rpcCalls = [];
  const sockets = new Set();
  const subscribed = new Set();
  let nextSeq = 1;
  let docVersion = Number(state.docVersion) || 1;
  let docValue = state.docValue === undefined ? { spaces, panes, layout: {} } : state.docValue;
  let nextTermSeq = 1;

  const emit = (method, params = {}) => {
    const seq = ++nextSeq;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", method, params: { seq, ...params } })}\n`;
    for (const s of subscribed) {
      try {
        s.write(payload);
      } catch {}
    }
  };

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => {
      sockets.delete(sock);
      subscribed.delete(sock);
    });
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        if (subscribed.has(sock)) {
          // Match herdr-core 0.1.23: once events.subscribe completes on a socket,
          // that connection is push-only and ignores subsequent RPC requests.
          continue;
        }
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const id = msg.id ?? null;
        rpcCalls.push({ method: msg.method, params: msg.params || {} });
        let result = { ok: true };
        let error = null;
        if (msg.method === "hello") {
          result = { core: { id: state.coreId || "core-e2e-local", name: "e2e-host", version: "0.1.22" } };
        } else if (msg.method === "machine.list") {
          result = { machines };
        } else if (msg.method === "terminal.list") {
          result = {
            terminals: terminals.map((t) => ({
              status: "idle",
              turn: 0,
              foreground: null,
              exit_code: null,
              ...t,
            })),
          };
        } else if (msg.method === "doc.get") {
          if (docValue == null) {
            error = { code: -32004, message: "doc not found" };
          } else {
            result = { version: docVersion, value: docValue };
          }
        } else if (msg.method === "doc.set") {
          const reqVer = msg.params?.version;
          if (reqVer != null && reqVer !== docVersion) {
            error = { code: -32001, message: "version conflict" };
          } else {
            docValue = msg.params?.value || docValue;
            docVersion += 1;
            result = { version: docVersion };
            emit("event", { type: "doc", name: msg.params?.name || "herdr-app", version: docVersion, value: docValue });
          }
        } else if (msg.method === "terminal.run") {
          const addr = `t-spawn-${nextTermSeq++}`;
          const rec = {
            address: addr,
            cwd: msg.params?.cwd || state.cwd || "/tmp",
            labels: msg.params?.labels || {},
            state: "live",
            status: "idle",
            turn: 0,
          };
          terminals.push(rec);
          result = { terminal: addr, record: rec };
        } else if (msg.method === "events.subscribe") {
          subscribed.add(sock);
          result = {
            channel: null,
            seq: nextSeq,
            terminals: terminals.map((t) => ({
              status: "idle",
              turn: 0,
              foreground: null,
              exit_code: null,
              ...t,
            })),
          };
        } else if (msg.method === "terminal.read") {
          result = { text: "line a\nline b\n" };
        } else if (msg.method === "terminal.get") {
          const tObj = terminals.find((t) => t.address === msg.params?.terminal);
          result = {
            cwd: tObj?.cwd || state.cwd || "/tmp",
            labels: tObj?.labels || {},
            status: tObj?.status || "idle",
            turn: tObj?.turn || 0,
            foreground: null,
            exit_code: null,
          };
        } else if (msg.method === "terminal.kill") {
          const tObj = terminals.find((t) => t.address === msg.params?.terminal);
          if (tObj) {
            tObj.state = "finished";
            tObj.status = "idle";
          }
          result = tObj || { ok: true };
        } else if (msg.method === "terminal.rm") {
          const tIdx = terminals.findIndex((t) => t.address === msg.params?.terminal);
          if (tIdx >= 0) terminals.splice(tIdx, 1);
          result = { ok: true };
        } else if (msg.method === "terminal.keep") {
          result = { ok: true };
        } else if (msg.method === "terminal.label") {
          const tObj = terminals.find((t) => t.address === msg.params?.terminal);
          const patch = msg.params?.labels;
          if (tObj && patch && typeof patch === "object") {
            if (!tObj.labels || typeof tObj.labels !== "object") {
              tObj.labels = {};
            }
            for (const [k, v] of Object.entries(patch)) {
              if (v === "" || v === null) {
                delete tObj.labels[k];
              } else {
                tObj.labels[k] = v;
              }
            }
          }
          result = { ok: true };
        }
        if (id !== null && id !== undefined) {
          sock.write(`${JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result })}\n`);
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      resolve({
        rpcCalls,
        getDoc: () => ({ version: docVersion, value: docValue }),
        setMachines: (nextMachines) => {
          machines.length = 0;
          machines.push(...nextMachines);
        },
        setSpaces: (nextSpaces, { inlineValue = true } = {}) => {
          spaces.length = 0;
          spaces.push(...nextSpaces);
          docValue = { ...(docValue || {}), spaces: nextSpaces };
          docVersion += 1;
          const ev = { type: "doc", data: { name: "herdr-app", version: docVersion } };
          if (inlineValue) {
            ev.name = "herdr-app";
            ev.version = docVersion;
            ev.value = docValue;
          }
          emit("event", ev);
        },
        setTerminals: (nextTerms) => {
          terminals.length = 0;
          terminals.push(...nextTerms);
        },
        getTerminals: () => terminals,
        emit,
        close: () =>
          new Promise((res) => {
            for (const s of sockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

function connectHerdrAdapter(url) {
  return new Promise((resolve, reject) => {
    const raw = new globalThis.WebSocket(url);
    const queue = [];
    const waiters = [];
    let closedErr = null;
    let opened = false;

    raw.addEventListener("open", () => {
      opened = true;
      resolve({
        write(data) {
          return new Promise((res, rej) => {
            try {
              raw.send(typeof data === "string" ? data : String(data));
              res();
            } catch (e) {
              rej(e);
            }
          });
        },
        read() {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          if (closedErr) return Promise.reject(closedErr);
          return new Promise((res, rej) => waiters.push({ res, rej }));
        },
        close() {
          try {
            raw.close();
          } catch {}
          return Promise.resolve();
        },
      });
    });

    raw.addEventListener("message", (ev) => {
      const txt = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
      if (waiters.length > 0) {
        waiters.shift().res(txt);
      } else {
        queue.push(txt);
      }
    });

    raw.addEventListener("close", (ev) => {
      closedErr = new Error(`WebSocket closed (${ev.code})`);
      if (!opened) {
        reject(closedErr);
      } else {
        while (waiters.length > 0) waiters.shift().rej(closedErr);
      }
    });

    raw.addEventListener("error", () => {
      const err = new Error("WebSocket error");
      if (!opened) reject(err);
    });
  });
}

function resolveJsRoot() {
  const distRoot = path.join(REPO_ROOT, "dist");
  if (fs.existsSync(path.join(distRoot, "src", "keep_client.js"))) return distRoot;
  if (fs.existsSync(path.join(REPO_ROOT, "src", "keep_client.js"))) return REPO_ROOT;
  throw new Error("Built JS modules not found; run 'bun run build' first.");
}

function loadSdkClient(fakeHome, { noTimers = false } = {}) {
  const jsRoot = resolveJsRoot();
  const schemaSrc = fs.readFileSync(path.join(jsRoot, "src", "keep_schema_version.js"), "utf8");
  const clientSrc = fs.readFileSync(path.join(jsRoot, "src", "keep_client.js"), "utf8");

  const runModule = (src, filePath, mods) => {
    const names = [];
    let code = src
      .replace(
        /^import\s+\*\s+as\s+(\w+)\s+from\s*["']([^"']+)["'];?/gm,
        (_m, n, mod) => `const ${n} = __import(${JSON.stringify(mod)});`
      )
      .replace(/^import\s*\{([\s\S]*?)\}\s*from\s*["']([^"']+)["'];?/gm, (_m, specs, mod) => {
        const mapped = specs
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => s.replace(/\s+as\s+/g, ": "))
          .join(", ");
        return `const { ${mapped} } = __import(${JSON.stringify(mod)});`;
      })
      .replace(/^export\s+\{([^}]+)\};?/gm, (_m, specs) => {
        for (const s of specs
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean))
          names.push(s);
        return "";
      })
      .replace(/^export\s+(async\s+)?function\s+(\w+)/gm, (_m, a, n) => {
        names.push(n);
        return `${a || ""}function ${n}`;
      })
      .replace(/^export\s+class\s+(\w+)/gm, (_m, n) => {
        names.push(n);
        return `class ${n}`;
      })
      .replace(/^export\s+const\s+(\w+)/gm, (_m, n) => {
        names.push(n);
        return `const ${n}`;
      });
    code += `\n;__exports = { ${names.join(", ")} };\n`;
    const sb = {
      __import: (m) => {
        if (!(m in mods)) throw new Error(`Unexpected SDK import ${m}`);
        return mods[m];
      },
      __exports: {},
      Map,
      Set,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      Promise,
      Error,
      RegExp,
      TextDecoder,
      Uint8Array,
      setTimeout,
      clearTimeout,
      console,
    };
    if (noTimers) {
      delete sb.setTimeout;
      delete sb.clearTimeout;
      delete sb.TextDecoder;
    }
    vm.runInNewContext(code, sb, { filename: filePath });
    return sb.__exports;
  };

  const schemaMod = runModule(schemaSrc, "keep_schema_version.js", {});
  return runModule(clientSrc, "keep_client.js", {
    "./keep_schema_version.js": schemaMod,
    "fs/promises": fsp,
    herdr: { home: () => fakeHome },
    websocket: { WebSocket: { connect: connectHerdrAdapter } },
  });
}

async function rawWsProbe(url, firstFrameObj, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(url);
    const frames = [];
    let settled = false;
    const finish = (closeCode, closeReason) => {
      if (settled) return;
      settled = true;
      resolve({ frames, closeCode, closeReason });
    };
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify(firstFrameObj));
    });
    ws.addEventListener("message", (ev) => {
      try {
        frames.push(JSON.parse(String(ev.data)));
      } catch {
        frames.push(String(ev.data));
      }
    });
    ws.addEventListener("close", (ev) => finish(ev.code, ev.reason));
    ws.addEventListener("error", () => {
      if (!settled) reject(new Error("rawWsProbe socket error"));
    });
    setTimeout(() => {
      try {
        ws.close();
      } catch {}
      finish(1006, "timeout");
    }, timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// Execute all 11 isolated E2E tests against compiled release herdr-keepd
// ---------------------------------------------------------------------------
// Keep Unix domain socket paths well below macOS's 104-byte sun_path limit.
const shortTmpBase = fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
const rootTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(shortTmpBase, "hke2e-")));
const fakeHome = path.join(rootTmp, "home");
const stateBase = path.join(rootTmp, "state");
const appHome = path.join(rootTmp, "app-home");
const coreSock = makeCoreSock(rootTmp, "core");
const workRepo = path.join(rootTmp, "sample-repo");

fs.mkdirSync(fakeHome, { recursive: true });
fs.mkdirSync(stateBase, { recursive: true });
fs.mkdirSync(appHome, { recursive: true });
fs.mkdirSync(workRepo, { recursive: true });

// Create a small real git repository with an unstaged edit for fs.diff E2E
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workRepo });
execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: workRepo });
execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workRepo });
execFileSync("git", ["config", "user.name", "Test"], { cwd: workRepo });
fs.writeFileSync(path.join(workRepo, "hello.txt"), "one\n");
execFileSync("git", ["add", "hello.txt"], { cwd: workRepo });
execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd: workRepo });
fs.writeFileSync(path.join(workRepo, "hello.txt"), "one\ntwo\n");

const wtCleanDir = path.join(rootTmp, "wt-clean-delete");
execFileSync("git", ["worktree", "add", "-q", wtCleanDir, "-b", "e2e-wt-del"], { cwd: workRepo });
assert.equal(fs.existsSync(wtCleanDir), true);

const gitTracePath = path.join(rootTmp, "git-trace.jsonl");

const env = {
  ...process.env,
  HOME: fakeHome,
  HERDR_KEEPD_STATE_DIR: stateBase,
  HERDR_CORE_SOCK: coreSock,
  HERDR_APP_HOME: appHome,
  ...(IS_WIN ? { GIT_TRACE2_EVENT: gitTracePath } : {}),
};

let mockCore = null;
let mockCoreLegacy = null;

try {
  // 0. Binary version metadata check
  const verOut = execFileSync(DAEMON_BIN, ["version", "--json"], { env, encoding: "utf8" });
  const verJson = JSON.parse(verOut);
  assert.deepEqual(verJson.schema_range, { min: 3, max: 3 }, "version --json reports server schema range [3..=3]");
  console.log(
    `PASS E2E-0: version --json (${verJson.version}, schema [${verJson.schema_range.min}..=${verJson.schema_range.max}])`
  );

  mockCore = await startMockCore(coreSock, {
    coreId: "core-e2e-local",
    cwd: workRepo,
    spaces: [
      {
        id: "sp-wt-clean",
        name: "sample-repo",
        // Keep background Git probes in the repository. The two test panes use the linked worktree.
        folder: workRepo,
        tabs: [
          { id: "tb-sync-1", name: "Sync 1", root: { type: "pane", id: "p-sync-1", cwd: workRepo } },
          { id: "tb-wt-off", name: "WT Off", root: { type: "pane", id: "p-wt-off", cwd: wtCleanDir } },
          { id: "tb-wt-on", name: "WT On", root: { type: "pane", id: "p-wt-on", cwd: wtCleanDir } },
        ],
      },
    ],
  });

  // Launch isolated daemon with serve --daemon (bounded timeout + async so mockCore stays responsive)
  await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env, timeout: 20000 });
  const wsJsonPath = path.join(stateBase, "ws.json");
  const wsCfg = JSON.parse(await waitForFile(wsJsonPath));
  assert.ok(wsCfg.url && wsCfg.token, "ws.json contains url and token");

  // 1. Rejects non-hello first frame (handshake_required)
  const nonHello = await rawWsProbe(wsCfg.url, { type: "req", id: "x1", method: "state.snapshot", params: {} });
  assert.equal(nonHello.frames[0]?.type, "hello_error");
  assert.equal(nonHello.frames[0]?.code, "handshake_required");
  assert.equal(nonHello.closeCode, 4408);
  console.log("PASS E2E-1: non-hello frame 1 rejected with handshake_required (4408)");

  // 2. Rejects wrong auth token (unauthorized)
  const badTok = await rawWsProbe(wsCfg.url, {
    type: "hello",
    id: "x2",
    token: "invalid-token",
    client: { kind: "test", name: "e2e", version: "0.1.0", schema_version: 3 },
  });
  assert.equal(badTok.frames[0]?.type, "hello_error");
  assert.equal(badTok.frames[0]?.code, "unauthorized");
  assert.equal(badTok.closeCode, 4403);
  console.log("PASS E2E-2: bad token rejected with unauthorized (4403)");

  // 3. Rejects client schema > server max (server_too_old, 4400)
  const tooNew = await rawWsProbe(wsCfg.url, {
    type: "hello",
    id: "x3",
    token: wsCfg.token,
    client: { kind: "test", name: "e2e", version: "0.9.0", schema_version: 4 },
  });
  assert.equal(tooNew.frames[0]?.type, "hello_error");
  assert.equal(tooNew.frames[0]?.code, "server_too_old");
  assert.equal(tooNew.closeCode, 4400);
  console.log("PASS E2E-3: newer client schema rejected with server_too_old (4400)");

  // 4. Rejects client schema < server min (0, 1, 2 -> client_too_old, 4401)
  for (const oldSchemaVer of [0, 1, 2]) {
    const tooOld = await rawWsProbe(wsCfg.url, {
      type: "hello",
      id: `x4-${oldSchemaVer}`,
      token: wsCfg.token,
      client: { kind: "test", name: "e2e", version: "0.0.1", schema_version: oldSchemaVer },
    });
    assert.equal(tooOld.frames[0]?.type, "hello_error", `schema ${oldSchemaVer} rejected`);
    assert.equal(tooOld.frames[0]?.code, "client_too_old");
    assert.equal(tooOld.closeCode, 4401);
  }
  console.log("PASS E2E-4: older client schemas (0, 1, 2) rejected with client_too_old (4401)");

  // 5. SDK KeepClient defensive client-side refusal when spoofed welcome claims lower max
  const { KeepClient, CLIENT_SCHEMA_VERSION } = loadSdkClient(fakeHome);
  const badServerClient = new KeepClient({
    autoReconnect: false,
    readWsConfig: async () => ({ url: "ws://127.0.0.1:9999/ws", port: 9999, token: "t" }),
    connectSocket: async () => {
      let step = 0;
      return {
        write: async () => {},
        read: async () => {
          if (step++ === 0) {
            return JSON.stringify({
              type: "welcome",
              id: "hello-1",
              ok: true,
              negotiated_schema: CLIENT_SCHEMA_VERSION,
              server_schema_range: { min: 1, max: 0 },
              server_version: "0.0.9",
            });
          }
          await sleep(200);
          throw new Error("closed");
        },
        close: async () => {},
      };
    },
  });
  await assert.rejects(
    () => badServerClient.connect(),
    (err) => err?.code === "server_too_old"
  );
  assert.equal(badServerClient.getStatus().status, "incompatible");
  await badServerClient.disconnect();
  console.log("PASS E2E-5: KeepClient defensively refuses welcome with lower server max");

  // 6. Valid KeepClient RPCs (describe, snapshot, fs.dirs/files/stat/diff, probe_agents, prepare_thread)
  const clientA = new KeepClient({
    autoReconnect: false,
    readWsConfig: async () => JSON.parse(await fsp.readFile(wsJsonPath, "utf8")),
  });
  const clientB = new KeepClient({
    autoReconnect: false,
    readWsConfig: async () => JSON.parse(await fsp.readFile(wsJsonPath, "utf8")),
  });

  const statusA = await clientA.connect();
  assert.equal(statusA.status, "connected");
  assert.equal(statusA.negotiatedSchema, 3);
  await clientB.connect();

  const desc = await clientA.describe();
  assert.equal(desc.schema_version, 3);
  assert.ok(
    desc.methods.includes("fs.diff") &&
      desc.methods.includes("pr.list") &&
      desc.methods.includes("fs.read") &&
      desc.methods.includes("session.kill_child") &&
      desc.methods.includes("session.detach_child") &&
      desc.methods.includes("session.reattach_child") &&
      desc.methods.includes("session.dismiss_woke") &&
      desc.methods.includes("session.await_children") &&
      desc.methods.includes("git.fetch")
  );

  const snap0 = await clientA.getSnapshot(null);
  assert.equal(snap0.local_core_id, "core-e2e-local");
  assert.ok(snap0.machines && Array.isArray(snap0.peers));
  const snapAllStr = await clientA.getSnapshot("all");
  assert.ok(snapAllStr.machines && Array.isArray(snapAllStr.peers), 'getSnapshot("all") returns AllSnapshotsResp');
  const snapLocalStr = await clientA.getSnapshot("local");
  assert.ok(snapLocalStr.snapshot && !snapLocalStr.machines, 'getSnapshot("local") returns SingleSnapshotResp');

  const dirsRes = await clientA.fsDirs({ path: rootTmp, showHidden: false, offset: 0, limit: 50, query: "" });
  assert.equal(dirsRes.error, null);
  assert.ok(dirsRes.dirs.some((d) => d.name === "sample-repo" && d.isGit === true));

  const filesRes = await clientA.fsFiles({ path: workRepo, offset: 0, limit: 50, query: "" });
  assert.ok(filesRes.entries.includes("hello.txt"));

  const readRes = await clientA.fsRead(path.join(workRepo, "hello.txt"));
  assert.equal(readRes.ok, true);
  assert.equal(readRes.binary, false);
  assert.equal(readRes.truncated, false);
  assert.equal(readRes.text, "one\ntwo\n");

  const readMissingRes = await clientA.fsRead(path.join(rootTmp, "does-not-exist.txt"));
  assert.equal(readMissingRes.ok, false);

  const statRes = await clientA.fsStat(workRepo);
  assert.equal(statRes.isDir, true);

  const diffRes = await clientA.fsDiff(workRepo);
  const canonPath = (p) => {
    const r = fs.realpathSync.native(p);
    return IS_WIN ? r.toLowerCase() : r;
  };
  assert.equal(canonPath(diffRes.repoRoot), canonPath(workRepo));
  assert.ok(diffRes.statusLines.some((l) => l.includes("hello.txt")));
  assert.ok(diffRes.diffLines.some((l) => l.kind === "+" && l.text.includes("two")));

  const probeRes = await clientA.probeAgents();
  assert.ok(Array.isArray(probeRes.agents) && Boolean(probeRes.home));

  const prepScratch = await clientA.prepareThread({ folder: "", is_scratch: true, agent: "codex", name: "quick test" });
  assert.equal(prepScratch.ok, true);
  assert.deepEqual(prepScratch.argv, ["codex", "--no-daemon"]);
  // F-07: Mutating non-existent tab rejects fail-closed instead of hallucinating phantom row
  await assert.rejects(
    () => clientA.pinSession("tb-missing-404", true),
    (err) =>
      err?.code === "not_found" ||
      String(err?.message || "")
        .toLowerCase()
        .includes("not found"),
    "F-07: pinSession on non-existent tab rejects with not_found"
  );
  console.log("PASS E2E-6: valid handshake + protocol.describe + fs/diff/probe/prepare + F-07 NotFound RPCs");

  // E2E-21: Upstream default branch (--no-track), git.fetch, repoIdentity & base_ref worktree creation
  {
    const e2e21Dir = fs.mkdtempSync(path.join(rootTmp, "e2e21-up-"));
    const bareUp = path.join(e2e21Dir, "upstream.git");
    const seedClone = path.join(e2e21Dir, "seed");
    const devClone = path.join(e2e21Dir, "dev");
    const gitRun = (cwd, args) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bareUp], { stdio: "pipe" });
    execFileSync("git", ["clone", bareUp, seedClone], { stdio: "pipe" });
    gitRun(seedClone, ["config", "user.email", "e2e@example.com"]);
    gitRun(seedClone, ["config", "user.name", "E2E"]);
    gitRun(seedClone, ["config", "commit.gpgsign", "false"]);
    gitRun(seedClone, ["checkout", "-B", "main"]);
    fs.writeFileSync(path.join(seedClone, "up.txt"), "v1\n");
    gitRun(seedClone, ["add", "."]);
    gitRun(seedClone, ["commit", "-m", "v1"]);
    gitRun(seedClone, ["push", "-u", "origin", "main"]);
    execFileSync("git", ["clone", bareUp, devClone], { stdio: "pipe" });
    gitRun(devClone, ["config", "user.email", "e2e@example.com"]);
    gitRun(devClone, ["config", "user.name", "E2E"]);
    gitRun(devClone, ["config", "commit.gpgsign", "false"]);
    gitRun(devClone, ["remote", "add", "upstream", bareUp]);
    gitRun(devClone, ["fetch", "upstream"]);
    gitRun(devClone, ["branch", "local-v1", "HEAD"]);

    // Advance upstream/main with v2
    fs.writeFileSync(path.join(seedClone, "up.txt"), "v2-upstream\n");
    gitRun(seedClone, ["add", "."]);
    gitRun(seedClone, ["commit", "-m", "v2-upstream"]);
    gitRun(seedClone, ["push", "origin", "main"]);

    // Before git.fetch, devClone's upstream/main still points at v1
    const fetchRes = await clientA.gitFetch(devClone);
    assert.equal(fetchRes.ok, true, "E2E-21: git.fetch succeeds on repo with upstream remote");

    // Attach a non-fetched hosted remote URL to verify repoIdentity normalization in E2E
    gitRun(devClone, ["remote", "add", "forge", "https://github.com/e2e-org/up-test.git"]);
    const brRes = await clientA.fsBranches(devClone);
    assert.equal(brRes.isGit, true);
    assert.equal(brRes.upstreamDefault, "upstream/main", "E2E-21: fsBranches detects upstream/main");
    assert.equal(
      brRes.repoIdentity,
      "github.com/e2e-org/up-test",
      "E2E-21: fsBranches includes normalized repoIdentity"
    );

    // prepareThread with worktree_mode=worktree and omitted base_ref uses upstream/main + --no-track
    const prepUp = await clientA.prepareThread({
      folder: devClone,
      is_scratch: false,
      agent: "codex",
      worktree_mode: "worktree",
      name: "feat/e2e-up",
    });
    assert.equal(prepUp.ok, true, `E2E-21: prepareThread worktree failed: ${prepUp.error}`);
    assert.equal(prepUp.isWorktree, true, "E2E-21: prepareThread creates git worktree");
    assert.ok(fs.existsSync(path.join(prepUp.folder, "up.txt")));
    assert.equal(
      fs.readFileSync(path.join(prepUp.folder, "up.txt"), "utf8").trim(),
      "v2-upstream",
      "E2E-21: default worktree branches from fetched upstream/main"
    );
    const trackingOut = gitRun(prepUp.folder, [
      "for-each-ref",
      "--format=%(upstream:short)",
      "refs/heads/feat/e2e-up",
    ]).trim();
    assert.equal(trackingOut, "", "E2E-21: --no-track leaves no upstream tracking config");

    // prepareThread with explicit base_ref="local-v1" branches from v1
    const prepCustom = await clientA.prepareThread({
      folder: devClone,
      is_scratch: false,
      agent: "codex",
      worktree_mode: "worktree",
      name: "feat/e2e-origin",
      base_ref: "local-v1",
    });
    assert.equal(prepCustom.ok, true, `E2E-21: prepareThread custom base_ref failed: ${prepCustom.error}`);
    assert.equal(
      fs.readFileSync(path.join(prepCustom.folder, "up.txt"), "utf8").trim(),
      "v1",
      "E2E-21: explicit base_ref branches from local-v1 instead of upstream/main"
    );
    console.log("PASS E2E-21: git.fetch + upstream/main default --no-track worktree & explicit base_ref");
  }

  // 7. Two-client real-time WebSocket session.upserted & state.patch broadcast
  const receivedEvents = [];
  clientB.onEvent((ev) => receivedEvents.push(ev));

  const t0 = Date.now();
  await clientA.pinSession("tb-sync-1", true);
  await clientA.upsertProject({ folder: workRepo, name: "Sync Repo", custom_name: true });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const hasPin = receivedEvents.some(
      (e) => e.event === "session.upserted" && e.data?.session?.id === "tb-sync-1" && e.data?.session?.pinnedAt != null
    );
    const hasProj = receivedEvents.some(
      (e) => e.event === "state.patch" && e.data?.kind === "upsert_project" && e.data?.payload?.name === "Sync Repo"
    );
    if (hasPin && hasProj) break;
    await sleep(15);
  }
  const syncMs = Date.now() - t0;
  assert.ok(
    receivedEvents.some(
      (e) => e.event === "session.upserted" && e.data?.session?.id === "tb-sync-1" && e.data?.session?.pinnedAt != null
    ),
    "Client B receives session.upserted for session.pin"
  );
  assert.ok(
    receivedEvents.some(
      (e) => e.event === "state.patch" && e.data?.kind === "upsert_project" && e.data?.payload?.name === "Sync Repo"
    ),
    "Client B receives state.patch for project.upsert"
  );
  console.log(`PASS E2E-7: real-time session.upserted & state.patch multi-client broadcast (${syncMs}ms)`);

  // 8. Persistence across daemon stop & restart
  await clientA.disconnect();
  await clientB.disconnect();
  await execFileAsync(DAEMON_BIN, ["stop"], { env, timeout: 20000 });
  await sleep(150);

  await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env, timeout: 20000 });
  await waitForFile(wsJsonPath);

  const clientC = new KeepClient({
    autoReconnect: false,
    readWsConfig: async () => JSON.parse(await fsp.readFile(wsJsonPath, "utf8")),
  });
  await clientC.connect();
  const snapAfterRestart = await clientC.getSnapshot(null);
  const localSnap = snapAfterRestart.machines[snapAfterRestart.local_core_id];
  assert.ok(localSnap.sessions["tb-sync-1"]?.pinnedAt != null, "Pinned session persisted across restart");
  assert.ok(
    Object.values(localSnap.projects).some((p) => p.name === "Sync Repo"),
    "Project persisted across restart"
  );

  // 8b. Sparse settings_overrides + strict 17-key allowlist + reset_machine + thread.delete worktreeOnDelete & mode=off
  const patchEventsC = [];
  clientC.onEvent((ev) => {
    if (ev?.event === "state.patch") patchEventsC.push(ev);
  });
  await assert.rejects(
    () => clientC.updateMachineSettings({ theme: "keep-light" }),
    (err) => err?.code === "invalid_params" || String(err?.message || "").includes("Unknown setting key"),
    "Unknown settings key 'theme' rejected with -32602 invalid_params"
  );
  await clientC.updateMachineSettings({ unloadGraceSeconds: 77, prPollSeconds: 120 });
  const snapWithOverrides = await clientC.getSnapshot(null);
  const ovSnap = snapWithOverrides.machines[snapWithOverrides.local_core_id];
  assert.equal(ovSnap.settings.unloadGraceSeconds, 77);
  assert.equal(ovSnap.settings.prPollSeconds, 120);
  assert.equal(
    ovSnap.settings_overrides?.unloadGraceSeconds,
    77,
    "settings_overrides tracks explicitly customized keys"
  );
  assert.equal(
    ovSnap.settings_overrides?.worktreeBaseDir,
    undefined,
    "settings_overrides stays sparse (omits defaults)"
  );
  assert.ok(
    patchEventsC.some(
      (e) => e.data?.kind === "update_settings" && e.data?.payload?.__settingsOverrides?.unloadGraceSeconds === 77
    ),
    "update_settings patch carries __settingsOverrides delta"
  );

  await clientC.resetMachineSettings();
  const snapAfterReset = await clientC.getSnapshot(null);
  const resetSnap = snapAfterReset.machines[snapAfterReset.local_core_id];
  assert.equal(
    resetSnap.settings_overrides?.unloadGraceSeconds,
    undefined,
    "reset_machine clears machine-scoped override"
  );
  assert.equal(resetSnap.settings.unloadGraceSeconds, 10, "reset_machine restores default unloadGraceSeconds=10");
  assert.equal(
    resetSnap.settings.worktreeCleanup?.worktreeOnClose,
    true,
    "default worktreeCleanup.worktreeOnClose is true"
  );

  await clientC.updateMachineSettings({ worktreeCleanup: { mode: "custom", worktreeOnClose: false } });
  const closeOffSnap = await clientC.getSnapshot(null);
  assert.equal(
    closeOffSnap.machines[closeOffSnap.local_core_id].settings.worktreeCleanup?.worktreeOnClose,
    false,
    "worktreeCleanup.worktreeOnClose=false persists in machine settings"
  );

  await clientC.updateMachineSettings({ worktreeCleanup: { mode: "off", worktreeOnDelete: true } });
  await clientC.pinSession("tb-wt-off", true);
  await clientC.deleteSession("tb-wt-off");
  assert.equal(
    fs.existsSync(wtCleanDir),
    true,
    "mode=off preserves linked git worktree even with worktreeOnDelete=true"
  );

  await clientC.updateMachineSettings({ worktreeCleanup: { mode: "custom", worktreeOnDelete: true } });
  await clientC.pinSession("tb-wt-on", true);
  const delOnRes = await clientC.deleteSession("tb-wt-on");
  if (IS_WIN && fs.existsSync(wtCleanDir) && fs.existsSync(gitTracePath)) {
    const gitErrors = fs
      .readFileSync(gitTracePath, "utf8")
      .split("\n")
      .filter((line) => line.includes('"event":"error"') || line.includes('"worktree","remove"'));
    console.error(gitErrors.slice(-20).join("\n"));
  }
  assert.equal(
    fs.existsSync(wtCleanDir),
    false,
    `worktreeOnDelete=true with mode=custom removes clean linked worktree (delOnRes=${JSON.stringify(delOnRes)})`
  );

  await clientC.disconnect();
  console.log(
    "PASS E2E-8: SQLite WAL persistence, sparse settings_overrides & worktreeOnDelete verified across restart"
  );

  // 9. herdr-keepd connect --no-autostart stdio NDJSON peer tunnel & sync.since replay
  const runPeerDialog = (framesToSend, expectedResponses) =>
    new Promise((resolve, reject) => {
      const child = spawn(DAEMON_BIN, ["connect", "--no-autostart"], { env, stdio: ["pipe", "pipe", "pipe"] });
      const lines = [];
      let buf = "";
      let errText = "";
      let stdinEnded = false;
      const endStdinOnce = () => {
        if (!stdinEnded) {
          stdinEnded = true;
          try {
            child.stdin.end();
          } catch {}
        }
      };
      child.stderr.on("data", (d) => {
        errText += d.toString("utf8");
      });
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        for (;;) {
          const i = buf.indexOf("\n");
          if (i < 0) break;
          const raw = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (raw) {
            try {
              lines.push(JSON.parse(raw));
            } catch {}
          }
        }
        // Live events can arrive between the answers.
        if (lines.filter((l) => l.type !== "event").length >= expectedResponses) endStdinOnce();
      });
      child.once("error", reject);
      const watchdog = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error(`herdr-keepd connect timed out after 15s (stderr=${errText})`));
      }, 15000);
      for (const f of framesToSend) {
        child.stdin.write(`${JSON.stringify(f)}\n`);
      }
      child.once("close", () => {
        clearTimeout(watchdog);
        resolve({ lines, errText });
      });
    });

  const validPeer = await runPeerDialog(
    [
      {
        type: "peer_hello",
        id: "ph-1",
        peer_core_id: "remote-core",
        peer_version: "0.1.0",
        schema_range: { min: 3, max: 3 },
      },
      { type: "req", id: "sync-1", method: "sync.since", params: { after_seq: 0 } },
    ],
    2
  );
  assert.equal(validPeer.lines[0]?.type, "peer_welcome");
  assert.equal(validPeer.lines[0]?.ok, true);
  assert.equal(validPeer.lines[0]?.negotiated_schema, 3);
  const syncResFrame = validPeer.lines.find((l) => l.type === "res" && l.id === "sync-1");
  assert.equal(syncResFrame?.ok, true);
  assert.equal(syncResFrame?.result?.mode, "delta");
  assert.ok(syncResFrame.result.events.some((e) => e.entity_id === "tb-sync-1" || e.session?.id === "tb-sync-1"));

  const badPeer = await runPeerDialog(
    [
      {
        type: "peer_hello",
        id: "ph-2",
        peer_core_id: "future-core",
        peer_version: "0.9.0",
        schema_range: { min: 4, max: 5 },
      },
    ],
    1
  );
  assert.equal(badPeer.lines[0]?.type, "peer_welcome");
  assert.equal(badPeer.lines[0]?.ok, false);
  assert.equal(badPeer.lines[0]?.error?.code, "peer_version_incompatible");
  console.log("PASS E2E-9: herdr-keepd connect stdio NDJSON negotiation + sync.since delta replay");

  await execFileAsync(DAEMON_BIN, ["stop"], { env, timeout: 20000 });

  // 10. One-time legacy shared.json & keep-settings.json import in clean isolated env
  const legRoot = path.join(rootTmp, "legacy");
  const legState = path.join(legRoot, "state");
  const legApp = path.join(legRoot, "app");
  const legSock = makeCoreSock(legRoot, "legacy");
  fs.mkdirSync(legState, { recursive: true });
  fs.mkdirSync(legApp, { recursive: true });
  fs.writeFileSync(
    path.join(legApp, "keep-settings.json"),
    JSON.stringify({ unloadGraceSeconds: 42, prPollSeconds: 95 }, null, 2)
  );
  fs.writeFileSync(
    path.join(legApp, "shared.json"),
    JSON.stringify({
      "keep.state": {
        projects: {
          "local::/tmp/legacy-proj": {
            key: "local::/tmp/legacy-proj",
            folder: "/tmp/legacy-proj",
            name: "Legacy Imported",
            createdAt: 1000,
            updatedAt: 2000,
          },
        },
        threads: {
          "tb-legacy-1": {
            id: "tb-legacy-1",
            spaceId: "sp-legacy",
            title: "Imported Thread",
            pinnedAt: 12345,
          },
        },
      },
    })
  );

  const legEnv = {
    ...process.env,
    HOME: fakeHome,
    HERDR_KEEPD_STATE_DIR: legState,
    HERDR_CORE_SOCK: legSock,
    HERDR_APP_HOME: legApp,
  };
  mockCoreLegacy = await startMockCore(legSock, { coreId: "core-legacy" });
  await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: legEnv, timeout: 20000 });
  const legWsPath = path.join(legState, "ws.json");
  await waitForFile(legWsPath);

  const legClient = new KeepClient({
    autoReconnect: false,
    readWsConfig: async () => JSON.parse(await fsp.readFile(legWsPath, "utf8")),
  });
  await legClient.connect();
  const legSnapAll = await legClient.getSnapshot(null);
  const legSnap = legSnapAll.machines[legSnapAll.local_core_id];
  assert.equal(legSnap.settings.unloadGraceSeconds, 42);
  assert.equal(legSnap.projects["local::/tmp/legacy-proj"]?.name, "Legacy Imported");
  assert.equal(legSnap.sessions["tb-legacy-1"]?.title, "Imported Thread");
  await legClient.disconnect();
  await execFileAsync(DAEMON_BIN, ["stop"], { env: legEnv, timeout: 20000 });
  console.log("PASS E2E-10: one-time legacy shared.json & keep-settings.json SQLite import");

  // 11. Multi-remote hub: 1 local + 2 connected remotes (remote-a, remote-b) + 1 not_installed remote (remote-missing)
  if (IS_WIN) {
    console.log("SKIP E2E-11: POSIX shell SSH/via mock requires POSIX /bin/sh");
  } else {
    const multiRoot = path.join(rootTmp, "multi");
    const remARoot = path.join(multiRoot, "remote-a");
    const remBRoot = path.join(multiRoot, "remote-b");
    const missRoot = path.join(multiRoot, "remote-missing");
    const hubRoot = path.join(multiRoot, "hub");
    const projLocal = path.join(multiRoot, "proj-local");
    const projA = path.join(multiRoot, "proj-a");
    const projB = path.join(multiRoot, "proj-b");
    for (const d of [remARoot, remBRoot, missRoot, hubRoot, projLocal, projA, projB]) {
      fs.mkdirSync(d, { recursive: true });
    }
    // Wide 4:1 wordmark logo.svg must be skipped in favor of square public/icon.svg
    fs.mkdirSync(path.join(projA, "public"), { recursive: true });
    fs.writeFileSync(
      path.join(projA, "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 60"><rect width="240" height="60"/></svg>'
    );
    fs.writeFileSync(
      path.join(projA, "public", "icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14"/></svg>'
    );

    const setupRemoteHost = async (dir, coreId, extraSpaces = []) => {
      const rHome = path.join(dir, "home");
      const rBinDir = path.join(rHome, ".local", "bin");
      const rState = path.join(dir, "state");
      const rApp = path.join(dir, "app");
      const rSock = path.join(dir, "core.sock");
      fs.mkdirSync(rBinDir, { recursive: true });
      fs.mkdirSync(rState, { recursive: true });
      fs.mkdirSync(rApp, { recursive: true });
      fs.symlinkSync(DAEMON_BIN, path.join(rBinDir, BIN_NAME));
      const viaScript = path.join(dir, "via.sh");
      fs.writeFileSync(
        viaScript,
        [
          "#!/bin/sh",
          `export HOME=${JSON.stringify(rHome)}`,
          'export USER="herdr-test-remote"',
          `export HERDR_KEEPD_STATE_DIR=${JSON.stringify(rState)}`,
          `export HERDR_CORE_SOCK=${JSON.stringify(rSock)}`,
          `export HERDR_APP_HOME=${JSON.stringify(rApp)}`,
          `export PATH=${JSON.stringify(`${rBinDir}:/usr/bin:/bin`)}`,
          'eval "exec $1"',
          "",
        ].join("\n"),
        { mode: 0o755 }
      );
      const rEnv = {
        ...process.env,
        HOME: rHome,
        USER: "herdr-test-remote",
        HERDR_KEEPD_STATE_DIR: rState,
        HERDR_CORE_SOCK: rSock,
        HERDR_APP_HOME: rApp,
      };
      const rMock = await startMockCore(rSock, { coreId, spaces: extraSpaces });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: rEnv });
      await waitForFile(path.join(rState, "ws.json"));
      return { rEnv, rMock, viaScript };
    };

    let remA = null;
    let remB = null;
    let mockHub = null;
    let hubEnv = null;
    let hubClient1 = null;
    let hubClient2 = null;

    try {
      remA = await setupRemoteHost(remARoot, "core-remote-a", [
        {
          id: "sp-ra",
          name: "rem-a",
          folder: projA,
          tabs: [{ id: "tb-ra-1", name: "Remote A Thread", root: { id: "p-ra-1", type: "block", content: {} } }],
        },
      ]);
      remB = await setupRemoteHost(remBRoot, "core-remote-b");

      const missHome = path.join(missRoot, "empty-home");
      fs.mkdirSync(missHome, { recursive: true });
      const missViaScript = path.join(missRoot, "via.sh");
      fs.writeFileSync(
        missViaScript,
        [
          "#!/bin/sh",
          `export HOME=${JSON.stringify(missHome)}`,
          'export USER="herdr-test-missing"',
          'export PATH="/usr/bin:/bin"',
          'eval "exec $1"',
          "",
        ].join("\n"),
        { mode: 0o755 }
      );

      const hubState = path.join(hubRoot, "state");
      const hubApp = path.join(hubRoot, "app");
      const hubSock = path.join(hubRoot, "core.sock");
      fs.mkdirSync(hubState, { recursive: true });
      fs.mkdirSync(hubApp, { recursive: true });

      mockHub = await startMockCore(hubSock, {
        coreId: "core-multi-hub",
        machines: [
          { id: "core-remote-a", name: "remote-a", target: `/bin/sh ${remA.viaScript}`, via: true, state: "connected" },
          { id: "core-remote-b", name: "remote-b", target: `/bin/sh ${remB.viaScript}`, via: true, state: "connected" },
          {
            id: "core-remote-missing",
            name: "remote-missing",
            target: `/bin/sh ${missViaScript}`,
            via: true,
            state: "connected",
          },
        ],
      });

      hubEnv = {
        ...process.env,
        HOME: fakeHome,
        HERDR_KEEPD_STATE_DIR: hubState,
        HERDR_CORE_SOCK: hubSock,
        HERDR_APP_HOME: hubApp,
      };
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: hubEnv });
      const hubWsPath = path.join(hubState, "ws.json");
      await waitForFile(hubWsPath);

      hubClient1 = new KeepClient({
        autoReconnect: false,
        readWsConfig: async () => JSON.parse(await fsp.readFile(hubWsPath, "utf8")),
      });
      await hubClient1.connect();

      // Wait for both connected remotes + not_installed detection on remote-missing
      let peers = [];
      const peerDeadline = Date.now() + 8000;
      while (Date.now() < peerDeadline) {
        const snap = await hubClient1.getSnapshot(null);
        peers = snap.peers || [];
        const pA = peers.find((p) => p.name === "remote-a");
        const pB = peers.find((p) => p.name === "remote-b");
        const pM = peers.find((p) => p.name === "remote-missing");
        if (pA?.state === "connected" && pB?.state === "connected" && pM?.state === "not_installed") {
          break;
        }
        await sleep(80);
      }

      const peerA = peers.find((p) => p.name === "remote-a");
      const peerB = peers.find((p) => p.name === "remote-b");
      const peerM = peers.find((p) => p.name === "remote-missing");
      assert.equal(peerA?.state, "connected", "remote-a reaches connected state");
      assert.equal(peerB?.state, "connected", "remote-b reaches connected state");
      assert.equal(peerM?.state, "not_installed", "remote-missing reaches not_installed state");
      assert.equal(peerM?.error_code, "not_installed", "remote-missing sets error_code=not_installed");
      assert.equal(peerM?.protocol_mismatch, false, "remote-missing does not set protocol_mismatch=true");

      await assert.rejects(
        () =>
          hubClient1.upsertProject(
            { folder: projA, name: "Missing", custom_name: true },
            { machine: "remote-missing" }
          ),
        (err) => err?.code === "peer_not_installed" || String(err?.message || "").includes("not_installed"),
        "forwarding to not_installed peer fails fast with peer_not_installed"
      );

      // Listen for live state.patch & session.upserted events across local + multiple remotes
      const multiPatches = [];
      const multiSessionEvents = [];
      hubClient1.onEvent((ev) => {
        if (ev?.event === "state.patch") multiPatches.push(ev);
        if (ev?.event === "session.upserted") multiSessionEvents.push(ev);
      });

      // Issue concurrent RPCs to local, remote-a, and remote-b (verifies collision-free fwd IDs + routing)
      await Promise.all([
        hubClient1.upsertProject({ folder: projLocal, name: "Local Proj", custom_name: true }, null),
        hubClient1.upsertProject({ folder: projA, name: "Remote A Proj", custom_name: true }, { machine: "remote-a" }),
        hubClient1.pinSession("tb-ra-1", true, { machine: "remote-a" }),
        hubClient1.upsertProject({ folder: projB, name: "Remote B Proj", custom_name: true }, { machine: "remote-b" }),
      ]);

      const patchDeadline = Date.now() + 3000;
      while (Date.now() < patchDeadline) {
        const hasLocal = multiPatches.some(
          (e) => (e.data?.machine ?? null) === null && e.data?.kind === "upsert_project"
        );
        const hasRemAProj = multiPatches.some(
          (e) => e.data?.machine === "remote-a" && e.data?.kind === "upsert_project"
        );
        const hasRemAThread = multiSessionEvents.some(
          (e) => e.data?.machine === "remote-a" && e.data?.session?.id === "tb-ra-1"
        );
        const hasRemBProj = multiPatches.some(
          (e) => e.data?.machine === "remote-b" && e.data?.kind === "upsert_project"
        );
        if (hasLocal && hasRemAProj && hasRemAThread && hasRemBProj) break;
        await sleep(25);
      }

      assert.ok(
        multiPatches.some((e) => (e.data?.machine ?? null) === null && e.data?.payload?.name === "Local Proj"),
        "Hub receives state.patch for local machine"
      );
      assert.ok(
        multiPatches.some((e) => e.data?.machine === "remote-a" && e.data?.payload?.name === "Remote A Proj"),
        "Hub receives state.patch stamped with machine='remote-a'"
      );
      assert.ok(
        multiPatches.some((e) => e.data?.machine === "remote-b" && e.data?.payload?.name === "Remote B Proj"),
        "Hub receives state.patch stamped with machine='remote-b'"
      );

      // A fresh client joining later must get ALL 3 machines with updated remote snapshots intact
      hubClient2 = new KeepClient({
        autoReconnect: false,
        readWsConfig: async () => JSON.parse(await fsp.readFile(hubWsPath, "utf8")),
      });
      await hubClient2.connect();
      const freshSnap = await hubClient2.getSnapshot(null);

      const locSnap = freshSnap.machines["core-multi-hub"];
      const remASnap = freshSnap.machines["core-remote-a"];
      const remBSnap = freshSnap.machines["core-remote-b"];
      assert.ok(
        locSnap && remASnap && remBSnap,
        "Fresh getSnapshot returns local + remote-a + remote-b simultaneously"
      );
      assert.ok(
        Object.values(locSnap.projects).some((p) => p.name === "Local Proj"),
        "Local snapshot contains Local Proj"
      );
      assert.ok(
        Object.values(remASnap.projects).some((p) => p.name === "Remote A Proj"),
        "remote-a cached snapshot reflects Remote A Proj patch"
      );
      const remAProjEntry = Object.values(remASnap.projects).find((p) => p.name === "Remote A Proj");
      assert.ok(
        remAProjEntry?.faviconPath?.endsWith(".svg"),
        "remote-a picks square public/icon.svg after rejecting wide logo.svg"
      );
      const iconSetRes = await hubClient1.setProjectIcon(remAProjEntry.key, "server", { machine: "remote-a" });
      assert.equal(iconSetRes?.project?.icon, "server", "project.set_icon updates remote project icon");
      const iconClearedRes = await hubClient1.setProjectIcon(remAProjEntry.key, null, { machine: "remote-a" });
      assert.equal(iconClearedRes?.project?.icon ?? null, null, "project.set_icon clears remote project icon");

      const favSyncRes = await hubClient1.syncProjectFavicon("remote-a", remAProjEntry.faviconPath);
      assert.equal(favSyncRes?.ok, true, "project.sync_favicon succeeds across peer tunnel");
      assert.ok(
        favSyncRes?.localPath?.startsWith("keep-favicons/peer-remote-a-"),
        "synced remote favicon lands under keep-favicons/peer-remote-a-*"
      );
      const syncedDiskPath = path.join(hubApp, favSyncRes.localPath);
      assert.ok(fs.existsSync(syncedDiskPath), "synced remote favicon file exists on local hub app_home");
      assert.ok(
        fs.readFileSync(syncedDiskPath, "utf8").includes('viewBox="0 0 32 32"'),
        "synced remote favicon preserves exact square SVG payload"
      );

      // project.refresh_favicons reaches the peer, for named projects and for all of them
      const remAIcon = path.join(remAProjEntry.folder, "favicon.svg");
      fs.writeFileSync(
        remAIcon,
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#22c55e"/></svg>'
      );
      const remATarget = { machine: "remote-a" };
      const refreshOne = await hubClient1.refreshProjectFavicons([remAProjEntry.key], remATarget);
      assert.deepEqual(
        [refreshOne.checked, refreshOne.found, refreshOne.changed, refreshOne.skipped],
        [1, 1, 1, 0],
        "a changed remote icon is picked up on request"
      );
      const refreshAll = await hubClient1.refreshProjectFavicons(null, remATarget);
      assert.ok(refreshAll.checked >= 1 && refreshAll.changed === 0, "an unchanged icon is not reported as changed");
      const refreshNone = await hubClient1.refreshProjectFavicons(["local::/nowhere"], remATarget);
      assert.equal(refreshNone.checked, 0, "an unknown project is not checked");
      assert.ok(remASnap.sessions["tb-ra-1"]?.pinnedAt != null, "remote-a cached snapshot reflects tb-ra-1 pin patch");
      assert.ok(
        Object.values(remBSnap.projects).some((p) => p.name === "Remote B Proj"),
        "remote-b cached snapshot reflects Remote B Proj patch"
      );

      // Concurrent fs.stat / fs.repos / fs.dirs forwarded over SSH peer tunnels to remote-a & remote-b
      const remARepoDir = path.join(remARoot, "home", "projects", "rem-a-repo");
      const remBRepoDir = path.join(remBRoot, "home", "projects", "rem-b-repo");
      fs.mkdirSync(path.join(remARepoDir, ".git"), { recursive: true });
      fs.writeFileSync(path.join(remARepoDir, ".git", "HEAD"), "ref: refs/heads/feat/remote-scan\n");
      fs.mkdirSync(path.join(remBRepoDir, ".git"), { recursive: true });
      fs.writeFileSync(path.join(remBRepoDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      const [statRemA, reposRemA, dirsRemA, dirsRemAFallback, reposRemB] = await Promise.all([
        hubClient1.fsStat("~", { machine: "remote-a" }),
        hubClient1.fsRepos({ limit: 20, rootSpecs: ["2:~/projects", "1:~"], target: { machine: "remote-a" } }),
        hubClient1.fsDirs({
          path: "~",
          showHidden: false,
          offset: 0,
          limit: 50,
          query: "",
          prefetchChildren: true,
          target: { machine: "remote-a" },
        }),
        hubClient1.fsDirs({
          path: "~/definitely-missing-browse-dir",
          showHidden: false,
          offset: 0,
          limit: 50,
          query: "",
          fallbackToHome: true,
          target: { machine: "remote-a" },
        }),
        hubClient1.fsRepos({ limit: 20, rootSpecs: ["2:~/projects", "1:~"], target: { machine: "remote-b" } }),
      ]);
      assert.equal(
        canonPath(statRemA.home),
        canonPath(path.join(remARoot, "home")),
        "Remote fs.stat '~' returns remote-a home"
      );
      assert.ok(
        reposRemA.repos?.some((r) => r.name === "rem-a-repo" && r.branch === "feat/remote-scan"),
        "Remote fs.repos discovers repo on remote-a"
      );
      assert.ok(
        dirsRemA.dirs?.some((d) => d.name === "projects"),
        "Remote fs.dirs lists directories on remote-a"
      );
      const remAProjPath = dirsRemA.dirs.find((d) => d.name === "projects")?.path;
      assert.ok(
        remAProjPath && dirsRemA.prefetched?.[remAProjPath]?.dirs?.some((d) => d.name === "rem-a-repo" && d.isGit),
        "Remote fs.dirs prefetchChildren includes child directory contents in 1 RTT"
      );
      assert.equal(dirsRemAFallback.error, null, "Remote fs.dirs fallbackToHome recovers from missing dir in 1 RTT");
      assert.equal(
        canonPath(dirsRemAFallback.cwd),
        canonPath(path.join(remARoot, "home")),
        "Remote fs.dirs fallbackToHome resolves to remote-a home"
      );
      assert.ok(
        reposRemB.repos?.some((r) => r.name === "rem-b-repo"),
        "Remote fs.repos discovers repo on remote-b concurrently"
      );

      console.log(
        "PASS E2E-11: multi-remote hub (1 local + 2 remotes + 1 not_installed) concurrent sync, fs RPC forwarding & snapshot verified"
      );
    } finally {
      try {
        await hubClient1?.disconnect();
      } catch {}
      try {
        await hubClient2?.disconnect();
      } catch {}
      if (hubEnv)
        try {
          await execFileAsync(DAEMON_BIN, ["stop"], { env: hubEnv });
        } catch {}
      if (remA?.rEnv)
        try {
          await execFileAsync(DAEMON_BIN, ["stop"], { env: remA.rEnv });
        } catch {}
      if (remB?.rEnv)
        try {
          await execFileAsync(DAEMON_BIN, ["stop"], { env: remB.rEnv });
        } catch {}
      try {
        await mockHub?.close();
      } catch {}
      try {
        await remA?.rMock?.close();
      } catch {}
      try {
        await remB?.rMock?.close();
      } catch {}
    }

    // E2E-12: Unix stop uses daemon_shutdown over daemon.sock even when daemon.pid is missing and ws.json pid is stale
    {
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env, timeout: 20000 });
      await waitForFile(wsJsonPath);
      fs.rmSync(path.join(stateBase, "daemon.pid"), { force: true });
      const staleWs = JSON.parse(fs.readFileSync(wsJsonPath, "utf8"));
      staleWs.pid = 999999999;
      fs.writeFileSync(wsJsonPath, JSON.stringify(staleWs));
      await execFileAsync(DAEMON_BIN, ["stop"], { env, timeout: 20000 });
      const stAfterStop = JSON.parse(execFileSync(DAEMON_BIN, ["status", "--json"], { env, encoding: "utf8" }));
      assert.equal(
        stAfterStop.running,
        false,
        "Unix stop shuts down daemon over daemon.sock even without valid PID files"
      );
      console.log("PASS E2E-12: Unix stop sends daemon_shutdown over daemon.sock cleanly");
    }
  }

  // E2E-13: Single-instance daemon.lock prevents duplicate `herdr-keepd serve` from clobbering active socket
  {
    const lockTmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-lock-"));
    const lockEnv = {
      ...process.env,
      HOME: path.join(lockTmp, "home"),
      HERDR_KEEPD_STATE_DIR: path.join(lockTmp, "state"),
      HERDR_CORE_SOCK: makeCoreSock(lockTmp, "core-lock"),
      HERDR_APP_HOME: path.join(lockTmp, "app"),
      RUST_LOG: "error",
    };
    fs.mkdirSync(lockEnv.HOME, { recursive: true });
    let lockCore;
    let cLock;
    try {
      lockCore = await startMockCore(lockEnv.HERDR_CORE_SOCK, { coreId: "core-lock" });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: lockEnv, timeout: 20000 });
      const lockWsPath = path.join(lockEnv.HERDR_KEEPD_STATE_DIR, "ws.json");
      const wsBefore = await waitForFile(lockWsPath);

      const dupRes = await execFileAsync(DAEMON_BIN, ["serve"], { env: lockEnv, timeout: 10000 });
      assert.equal(
        dupRes.stderr.includes("already running") || dupRes.stderr === "" || dupRes.stdout !== undefined,
        true
      );
      const wsAfter = fs.readFileSync(lockWsPath, "utf8").trim();
      assert.equal(wsAfter, wsBefore, "Duplicate herdr-keepd serve exits cleanly without overwriting ws.json");

      cLock = new KeepClient({
        autoReconnect: false,
        readWsConfig: async () => JSON.parse(await fsp.readFile(lockWsPath, "utf8")),
      });
      await cLock.connect();
      const snap = await cLock.getSnapshot(null);
      assert.equal(snap.local_core_id, "core-lock");
      console.log("PASS E2E-13: Single-instance daemon.lock prevents duplicate serve instances");

      // A Core that comes back with another id: the app's connection ends, and the next one has the new id.
      await cLock.disconnect();
      cLock = new KeepClient({
        clientKind: "herdr-app",
        subscribeEvents: true,
        autoReconnect: true,
        readWsConfig: async () => JSON.parse(await fsp.readFile(lockWsPath, "utf8")),
      });
      const welcomes = [];
      const machineEvents = [];
      cLock.onStatus((st) => {
        if (st.status === "connected") welcomes.push(st.localCoreId);
      });
      cLock.onEvent((ev) => {
        if (ev.event === "machines.updated") machineEvents.push(ev.core_id);
      });
      await cLock.connect();
      const restartCore = async (coreId) => {
        await lockCore.close();
        machineEvents.length = 0;
        lockCore = await startMockCore(lockEnv.HERDR_CORE_SOCK, { coreId });
      };
      const until = async (cond, label) => {
        const deadline = Date.now() + 10000;
        while (!cond()) {
          assert.ok(Date.now() < deadline, `timed out: ${label}`);
          await sleep(25);
        }
      };
      await restartCore("core-lock");
      await until(() => machineEvents.includes("core-lock"), "the daemon is back on the same Core");
      await sleep(300);
      assert.deepEqual(welcomes, ["core-lock"], "a Core restart with the same id keeps the connection");
      await restartCore("core-other");
      await until(() => welcomes.length > 1, "reconnect after the id changed");
      await sleep(1500);
      assert.deepEqual(welcomes, ["core-lock", "core-other"], "one reconnect");
      console.log("PASS E2E-13b: Another local Core id ends the app's connection once");
    } finally {
      try {
        await cLock?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: lockEnv, timeout: 20000 });
      } catch {}
      try {
        await lockCore?.close();
      } catch {}
      try {
        fs.rmSync(lockTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // E2E-14: Server-owned atomic doc.set CAS unload + compound session.resume
  {
    const unlTmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-unl-"));
    const unlEnv = {
      ...process.env,
      HOME: path.join(unlTmp, "home"),
      HERDR_KEEPD_STATE_DIR: path.join(unlTmp, "state"),
      HERDR_CORE_SOCK: makeCoreSock(unlTmp, "core-unl"),
      HERDR_APP_HOME: path.join(unlTmp, "app"),
      RUST_LOG: "error",
    };
    const sleepProj = path.join(unlTmp, "sleep-proj");
    fs.mkdirSync(sleepProj, { recursive: true });
    fs.mkdirSync(unlEnv.HOME, { recursive: true });
    let unlCore;
    let cUnl;
    try {
      unlCore = await startMockCore(unlEnv.HERDR_CORE_SOCK, {
        coreId: "core-sleep",
        cwd: sleepProj,
        spaces: [
          {
            id: "sp-sleep",
            name: "sleep-proj",
            folder: sleepProj,
            tabs: [
              {
                id: "tb-sleep",
                name: "Sleepy Thread",
                named: true,
                root: {
                  type: "row",
                  id: "tb-sleep",
                  children: [{ id: "p-sleep", type: "block", content: { terminal: "t-sleep-1" } }],
                },
              },
            ],
          },
        ],
        terminals: [
          {
            address: "t-sleep-1",
            cwd: sleepProj,
            state: "live",
            status: "idle",
            agent: "claude",
          },
        ],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: unlEnv, timeout: 20000 });
      const unlWsPath = path.join(unlEnv.HERDR_KEEPD_STATE_DIR, "ws.json");
      await waitForFile(unlWsPath);

      cUnl = new KeepClient({
        autoReconnect: false,
        readWsConfig: async () => JSON.parse(await fsp.readFile(unlWsPath, "utf8")),
      });
      await cUnl.connect();
      await cUnl.settleSession("tb-sleep", true, "manual");
      const unlRes = await cUnl.unloadSession("tb-sleep", true);
      assert.equal(unlRes.unloaded, true, "unloadSession returns unloaded=true");
      assert.equal(unlRes.session?.residency, "unloaded");

      const docAfterUnl = unlCore.getDoc();
      const unlTabRoot = docAfterUnl.value?.spaces?.[0]?.tabs?.[0]?.root;
      const unlDormantMod = unlTabRoot?.content?.mod || unlTabRoot?.children?.[0]?.content?.mod;
      assert.equal(unlDormantMod, "keep-dormant", "unload swaps keep-dormant into core doc via doc.set CAS");

      const killsAfterUnload = unlCore.rpcCalls.filter(
        (c) => c.method === "terminal.kill" && c.params?.terminal === "t-sleep-1"
      );
      const rmsAfterUnload = unlCore.rpcCalls.filter(
        (c) => c.method === "terminal.rm" && c.params?.terminal === "t-sleep-1"
      );
      assert.ok(killsAfterUnload.length >= 1, "unload calls terminal.kill");
      assert.ok(rmsAfterUnload.length >= 1, "server-owned unload calls terminal.rm after doc.set CAS");

      // Compound resume ({ unsettle: true }) spawns via terminal.run & swaps terminal pane back in doc
      const resBack = await cUnl.resumeSession("tb-sleep", null, null, { unsettle: true });
      assert.equal(resBack.resumed, true, "compound session.resume unsettle succeeds");
      assert.equal(resBack.session?.shelf, "active");
      assert.equal(resBack.session?.residency, "live");
      assert.ok(
        unlCore.rpcCalls.some((c) => c.method === "terminal.run"),
        "compound resume calls terminal.run"
      );
      console.log("PASS E2E-14: Server-owned atomic doc.set CAS unload + compound session.resume verified");
    } finally {
      try {
        await cUnl?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: unlEnv, timeout: 20000 });
      } catch {}
      try {
        await unlCore?.close();
      } catch {}
      try {
        fs.rmSync(unlTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // E2E-15: --managed-by-app auto-exits after the last herdr-app WebSocket client disconnects
  {
    const { spawn } = await import("node:child_process");
    const appTmp = fs.mkdtempSync(path.join(os.tmpdir(), "keepd-e2e-app-"));
    const appEnv = {
      ...process.env,
      HOME: path.join(appTmp, "home"),
      HERDR_KEEPD_STATE_DIR: path.join(appTmp, "state"),
      HERDR_CORE_SOCK: makeCoreSock(appTmp, "core-app"),
      HERDR_APP_HOME: path.join(appTmp, "app"),
      RUST_LOG: "error",
    };
    fs.mkdirSync(appEnv.HOME, { recursive: true });
    let appCore = null;
    let cManaged = null;
    let child = null;
    try {
      appCore = await startMockCore(appEnv.HERDR_CORE_SOCK, { coreId: "core-app-managed" });
      child = spawn(DAEMON_BIN, ["serve", "--managed-by-app", "--idle-exit-secs", "1"], {
        env: appEnv,
        stdio: "ignore",
      });
      let exitCode = null;
      const exitPromise = new Promise((resolve) => {
        child.once("exit", (code) => {
          exitCode = code;
          resolve(code);
        });
      });

      const appWsPath = path.join(appEnv.HERDR_KEEPD_STATE_DIR, "ws.json");
      await waitForFile(appWsPath);
      const wsMeta = JSON.parse(await fsp.readFile(appWsPath, "utf8"));
      assert.equal(wsMeta.managed_by_app, true, "ws.json advertises managed_by_app=true");

      cManaged = new KeepClient({
        autoReconnect: false,
        clientKind: "herdr-app",
        readWsConfig: async () => JSON.parse(await fsp.readFile(appWsPath, "utf8")),
      });
      await cManaged.connect();
      assert.equal(cManaged.getStatus().managedByApp, true, "welcome advertises managedByApp=true");

      const stOut = await execFileAsync(DAEMON_BIN, ["status", "--json"], { env: appEnv, timeout: 10000 });
      const stJson = JSON.parse(stOut.stdout);
      assert.equal(stJson.running, true);
      assert.equal(stJson.managed_by_app, true, "status --json reports managed_by_app=true");

      // Stay alive while herdr-app client remains connected (longer than idle_exit_secs=1)
      await sleep(1600);
      assert.equal(exitCode, null, "managed daemon stays alive while herdr-app WS is connected");

      // Disconnect last herdr-app client -> should auto-exit after ~1s idle grace
      await cManaged.disconnect();
      const waited = await Promise.race([exitPromise, sleep(6000).then(() => "timeout")]);
      assert.notEqual(waited, "timeout", "managed daemon exits promptly after last herdr-app disconnects");
      console.log(
        "PASS E2E-15: --managed-by-app stays alive while connected and auto-exits on last herdr-app disconnect"
      );
    } finally {
      try {
        await cManaged?.disconnect();
      } catch {}
      try {
        child?.kill("SIGKILL");
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: appEnv, timeout: 10000 });
      } catch {}
      try {
        await appCore?.close();
      } catch {}
      try {
        fs.rmSync(appTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // E2E-16: QuickJS no-timer KeepClient settles thread over RPC, sleeps after grace, & persists across restart
  {
    const qjsTmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-qjs-"));
    const qjsEnv = {
      ...process.env,
      HOME: path.join(qjsTmp, "home"),
      HERDR_KEEPD_STATE_DIR: path.join(qjsTmp, "state"),
      HERDR_CORE_SOCK: makeCoreSock(qjsTmp, "core-qjs"),
      HERDR_APP_HOME: path.join(qjsTmp, "app"),
      RUST_LOG: "error",
    };
    const qjsProj = path.join(qjsTmp, "qjs-proj");
    fs.mkdirSync(qjsProj, { recursive: true });
    fs.mkdirSync(qjsEnv.HOME, { recursive: true });
    fs.mkdirSync(qjsEnv.HERDR_APP_HOME, { recursive: true });
    let qjsCore = null;
    let cQjs = null;
    try {
      qjsCore = await startMockCore(qjsEnv.HERDR_CORE_SOCK, {
        coreId: "core-qjs",
        cwd: qjsProj,
        spaces: [
          {
            id: "sp-qjs",
            name: "qjs-proj",
            folder: qjsProj,
            tabs: [
              {
                id: "tb-qjs-settle",
                name: "QJS Settle Tab",
                named: true,
                root: {
                  type: "row",
                  id: "tb-qjs-settle",
                  children: [{ id: "p-qjs", type: "block", content: { terminal: "t-qjs-1" } }],
                },
              },
            ],
          },
        ],
        terminals: [
          {
            address: "t-qjs-1",
            cwd: qjsProj,
            state: "live",
            status: "idle",
            agent: "claude",
          },
        ],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: qjsEnv, timeout: 20000 });
      const qjsWsPath = path.join(qjsEnv.HERDR_KEEPD_STATE_DIR, "ws.json");
      await waitForFile(qjsWsPath);

      const sdkNoTimer = loadSdkClient(qjsEnv.HOME, { noTimers: true });
      const makeNoTimerClient = () =>
        new sdkNoTimer.KeepClient({
          autoReconnect: false,
          readWsConfig: async () => JSON.parse(await fsp.readFile(qjsWsPath, "utf8")),
          timerProvider: {
            sleep: (ms) =>
              new Promise((resolve) => {
                const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
                t.unref?.();
              }),
          },
        });

      cQjs = makeNoTimerClient();
      await cQjs.connect();
      await cQjs.updateMachineSettings({ unloadGraceSeconds: 1 });
      await cQjs.settleSession("tb-qjs-settle", true, "manual");

      const snapImmediate = await cQjs.getSnapshot(null);
      const localImmediate = snapImmediate.machines[snapImmediate.local_core_id];
      assert.equal(
        localImmediate.sessions["tb-qjs-settle"]?.shelf,
        "settled",
        "settleSession via no-timer KeepClient persists shelf=settled"
      );

      let sleptSnap = localImmediate.sessions["tb-qjs-settle"];
      const dl = Date.now() + 8000;
      while (Date.now() < dl && sleptSnap?.residency !== "unloaded") {
        await sleep(250);
        const s = await cQjs.getSnapshot(null);
        sleptSnap = s.machines[s.local_core_id]?.sessions?.["tb-qjs-settle"];
      }
      assert.equal(
        sleptSnap?.residency,
        "unloaded",
        "Scheduler transitions settled idle session to residency=unloaded within grace"
      );
      assert.ok(
        qjsCore.rpcCalls.some((c) => c.method === "terminal.kill" && c.params?.terminal === "t-qjs-1"),
        "Scheduler calls terminal.kill when sleeping settled thread"
      );

      await cQjs.disconnect();
      cQjs = null;
      await execFileAsync(DAEMON_BIN, ["stop"], { env: qjsEnv, timeout: 20000 });
      await sleep(150);

      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: qjsEnv, timeout: 20000 });
      await waitForFile(qjsWsPath);

      cQjs = makeNoTimerClient();
      await cQjs.connect();
      const snapAfterRestart = await cQjs.getSnapshot(null);
      const persisted = snapAfterRestart.machines[snapAfterRestart.local_core_id]?.sessions?.["tb-qjs-settle"];
      assert.equal(persisted?.shelf, "settled", "shelf=settled persists across daemon restart");
      assert.equal(
        persisted?.residency,
        "unloaded",
        "residency=unloaded persists across daemon restart without popping back up"
      );
      // F-16: machines.changed emits machines.updated event over WS
      const qjsEvents = [];
      cQjs.onEvent((ev) => qjsEvents.push(ev));
      qjsCore.setMachines([{ id: "core-peer-new", name: "peer-new", state: "connected", target: "ssh peer-new" }]);
      qjsCore.emit("event", { type: "machine.changed" });
      const mDl = Date.now() + 2000;
      while (Date.now() < mDl && !qjsEvents.some((e) => e.event === "machines.updated")) {
        await sleep(25);
      }
      assert.ok(
        qjsEvents.some((e) => e.event === "machines.updated"),
        "F-16: machines.changed triggers machines.updated WS broadcast"
      );
      // F-37: ws.json exists and is valid non-empty JSON immediately when daemon serve --daemon returns
      assert.equal(fs.existsSync(qjsWsPath), true, "F-37: ws.json guaranteed ready before serve --daemon exits");
      assert.ok(JSON.parse(fs.readFileSync(qjsWsPath, "utf8")).token, "F-37: ws.json valid non-empty JSON");
      console.log(
        "PASS E2E-16: QuickJS no-timer KeepClient settles session, scheduler sleeps after grace, F-16 machines.updated, F-37 readiness & restart persistence"
      );

      // E2E-17: v3 SessionView, cascade settle, kill_child, detach_child & strict v3 handshake gate
      const pTerm = { address: "t-parent", pid: 101, cwd: qjsProj, status: "idle", state: "live", agent: "claude" };
      const cTerm = {
        address: "t-child-1",
        parent: "t-parent",
        name: "worker-1",
        pid: 102,
        cwd: qjsProj,
        status: "working",
        state: "live",
        agent: "codex",
      };
      qjsCore.setTerminals([pTerm, cTerm]);
      qjsCore.setSpaces([
        {
          id: "sp-qjs-settle",
          name: "qjs-proj",
          folder: qjsProj,
          tabs: [
            {
              id: "tb-parent",
              name: "Parent",
              active: true,
              root: {
                type: "row",
                id: "tb-parent",
                children: [{ id: "p-parent", type: "block", content: { terminal: "t-parent" } }],
              },
            },
          ],
        },
      ]);
      qjsCore.emit("event", { type: "created", terminal: "t-parent", data: { record: pTerm } });
      qjsCore.emit("event", { type: "created", terminal: "t-child-1", data: { record: cTerm } });
      const v3Dl = Date.now() + 3000;
      let v3View = null;
      while (Date.now() < v3Dl) {
        await sleep(50);
        const s = await cQjs.getSnapshot(null);
        v3View = s.machines[s.local_core_id]?.sessions?.["tb-parent"];
        if (v3View?.children?.total === 1) break;
      }
      assert.equal(v3View?.children?.total, 1, "v3 snapshot includes SessionView children rollup");
      assert.equal(
        v3View?.guards?.settleNeedsCascadeConfirm,
        true,
        "v3 guards require cascade confirm when child active"
      );

      await cQjs.settleSession("tb-parent", true, "manual", null, { cascade: "keep_children" });
      const snapAfterKeep = await cQjs.getSnapshot(null);
      assert.equal(snapAfterKeep.machines[snapAfterKeep.local_core_id]?.sessions?.["tb-parent"]?.shelf, "settled");
      await cQjs.settleSession("tb-parent", false, null);

      await cQjs.detachChild("tb-parent", "t-child-1");
      assert.ok(
        qjsCore.rpcCalls.some((c) => c.method === "terminal.keep" && c.params?.terminal === "t-child-1"),
        "session.detach_child invokes terminal.keep"
      );

      await cQjs.killChild("tb-parent", "t-child-1");
      assert.ok(
        qjsCore.rpcCalls.some((c) => c.method === "terminal.kill" && c.params?.terminal === "t-child-1"),
        "session.kill_child invokes terminal.kill"
      );

      // v1/v2 clients are rejected cleanly on clean v3 daemon
      const qjsWsCfg = JSON.parse(fs.readFileSync(qjsWsPath, "utf8"));
      for (const oldVer of [1, 2]) {
        const oldHello = await rawWsProbe(qjsWsCfg.url, {
          type: "hello",
          id: `v${oldVer}-probe`,
          token: qjsWsCfg.token,
          client: { kind: "legacy", name: `e2e-v${oldVer}`, version: "0.1.12", schema_version: oldVer },
        });
        assert.equal(oldHello.frames[0]?.type, "hello_error", `v${oldVer} rejected with hello_error`);
        assert.equal(oldHello.frames[0]?.code, "client_too_old", `v${oldVer} returns client_too_old`);
        assert.equal(oldHello.closeCode, 4401);
      }
      console.log("PASS E2E-17: v3 SessionView, cascade settle, kill_child, detach_child & strict v3 handshake gate");
    } finally {
      try {
        await cQjs?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: qjsEnv, timeout: 20000 });
      } catch {}
      try {
        await qjsCore?.close();
      } catch {}
      try {
        fs.rmSync(qjsTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-18: Multiplexed TCP NDJSON on same port (peek(1), hello/welcome, RPC, hb, replace_slot)
  // -------------------------------------------------------------------------
  {
    const connectRawTcpNdjson = (host, port) =>
      new Promise((resolve, reject) => {
        let buf = Buffer.alloc(0);
        const lines = [];
        const waiters = [];
        let closed = false;
        const deliver = (val) => {
          if (waiters.length > 0) waiters.shift()(val);
          else lines.push(val);
        };
        Bun.connect({
          hostname: host,
          port,
          socket: {
            open(s) {
              const nextLine = (timeoutMs = 5000) => {
                if (lines.length > 0) return Promise.resolve(lines.shift());
                if (closed) return Promise.resolve(null);
                return new Promise((res, rej) => {
                  const t = setTimeout(() => rej(new Error("TCP nextLine timeout")), timeoutMs);
                  waiters.push((v) => {
                    clearTimeout(t);
                    res(v);
                  });
                });
              };
              const nextMatching = async (pred, timeoutMs = 5000, label = "frame") => {
                const deadline = Date.now() + timeoutMs;
                for (;;) {
                  const rem = deadline - Date.now();
                  if (rem <= 0) throw new Error(`TCP nextMatching(${label}) timed out after ${timeoutMs}ms`);
                  const msg = await nextLine(rem);
                  if (msg === null) throw new Error(`TCP nextMatching(${label}) hit unexpected EOF`);
                  if (msg?.type === "event") continue;
                  if (pred(msg)) return msg;
                  throw new Error(`TCP nextMatching(${label}) got unexpected frame: ${JSON.stringify(msg)}`);
                }
              };
              const waitForEof = async (timeoutMs = 5000) => {
                const deadline = Date.now() + timeoutMs;
                for (;;) {
                  const rem = deadline - Date.now();
                  if (rem <= 0) throw new Error(`TCP waitForEof timed out after ${timeoutMs}ms`);
                  const msg = await nextLine(rem);
                  if (msg === null) return null;
                  if (msg?.type === "event") continue;
                  throw new Error(`TCP waitForEof got unexpected non-event frame: ${JSON.stringify(msg)}`);
                }
              };
              resolve({
                send(obj) {
                  s.write(`${JSON.stringify(obj)}\n`);
                },
                nextLine,
                nextMatching,
                waitForEof,
                close() {
                  s.end();
                },
              });
            },
            data(_s, chunk) {
              buf = Buffer.concat([buf, Buffer.from(chunk)]);
              for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a)) {
                const line = buf.subarray(0, nl).toString("utf8").trim();
                buf = buf.subarray(nl + 1);
                if (line) deliver(JSON.parse(line));
              }
            },
            close() {
              closed = true;
              deliver(null);
            },
            error(_s, err) {
              closed = true;
              reject(err);
            },
          },
        }).catch(reject);
      });

    await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env, timeout: 20000 });
    const tcpCfg = JSON.parse(await waitForFile(wsJsonPath));
    const tcpHost = tcpCfg.host || "127.0.0.1";
    const tcpPort = Number(tcpCfg.port);
    const tc1 = await connectRawTcpNdjson(tcpHost, tcpPort);
    try {
      tc1.send({
        type: "hello",
        id: "tcp-h1",
        token: tcpCfg.token,
        replace_slot: true,
        slot_id: "e2e-slot-1",
        client: { kind: "herdr-app", name: "e2e-tcp-1", version: "0.7.1", schema_version: 3, subscribe_events: true },
      });
      const tw1 = await tc1.nextMatching((m) => m?.type === "welcome", 5000, "tc1 welcome");
      assert.equal(tw1?.type, "welcome", "TCP NDJSON peek(1) accepted on same port as WS");
      assert.equal(tw1?.ok, true);

      tc1.send({ type: "hb" });
      tc1.send({ type: "req", id: "tcp-r1", method: "protocol.describe", params: {} });
      const tr1 = await tc1.nextMatching((m) => m?.type === "res" && m?.id === "tcp-r1", 5000, "tc1 tcp-r1");
      assert.equal(tr1?.type, "res");
      assert.equal(tr1?.id, "tcp-r1");
      assert.equal(tr1?.ok, true);

      // Independent instance with distinct slot_id must NOT evict tc1
      const tcOther = await connectRawTcpNdjson(tcpHost, tcpPort);
      tcOther.send({
        type: "hello",
        id: "tcp-h-other",
        token: tcpCfg.token,
        replace_slot: true,
        slot_id: "e2e-slot-other",
        client: {
          kind: "herdr-app",
          name: "e2e-tcp-other",
          version: "0.2.0",
          schema_version: 3,
          subscribe_events: true,
        },
      });
      const twOther = await tcOther.nextMatching((m) => m?.type === "welcome", 5000, "tcOther welcome");
      assert.equal(twOther?.type, "welcome");

      // 2nd connection with matching slot_id evicts tc1 cleanly while tcOther stays intact
      const tc2 = await connectRawTcpNdjson(tcpHost, tcpPort);
      tc2.send({
        type: "hello",
        id: "tcp-h2",
        token: tcpCfg.token,
        replace_slot: true,
        slot_id: "e2e-slot-1",
        client: { kind: "herdr-app", name: "e2e-tcp-2", version: "0.7.1", schema_version: 3, subscribe_events: true },
      });
      const tw2 = await tc2.nextMatching((m) => m?.type === "welcome", 5000, "tc2 welcome");
      assert.equal(tw2?.type, "welcome");
      const evictedEof = await tc1.waitForEof(5000);
      assert.equal(evictedEof, null, "replace_slot with matching slot_id evicts previous connection cleanly");
      tcOther.send({ type: "req", id: "tcp-r-other", method: "protocol.describe", params: {} });
      const trOther = await tcOther.nextMatching(
        (m) => m?.type === "res" && m?.id === "tcp-r-other",
        5000,
        "tcOther tcp-r-other"
      );
      assert.equal(trOther?.id, "tcp-r-other");
      assert.equal(trOther?.ok, true, "distinct slot_id connection stays connected");
      tcOther.close();
      tc2.close();
      console.log("PASS E2E-18: multiplexed TCP NDJSON handshake, hb, RPC round-trip & replace_slot eviction");
    } finally {
      try {
        tc1.close();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env, timeout: 20000 });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-19 (QA-10): Snooze expiry & sub-agent attention live.updated parity + v1 filtering
  // -------------------------------------------------------------------------
  {
    const qaTmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-qa10-"));
    const qaProj = path.join(qaTmp, "proj");
    const qaHome = path.join(qaTmp, "home");
    const qaAppHome = path.join(qaTmp, "app");
    const qaStateDir = path.join(qaTmp, "state");
    const qaSock = makeCoreSock(qaTmp, "core-qa10");
    fs.mkdirSync(qaProj, { recursive: true });
    fs.mkdirSync(qaHome, { recursive: true });
    fs.mkdirSync(qaAppHome, { recursive: true });
    fs.mkdirSync(qaStateDir, { recursive: true });
    const qaWsPath = path.join(qaStateDir, "ws.json");
    const qaEnv = {
      ...process.env,
      HOME: qaHome,
      HERDR_CORE_SOCK: qaSock,
      HERDR_APP_HOME: qaAppHome,
      HERDR_KEEPD_STATE_DIR: qaStateDir,
      RUST_LOG: "error",
    };
    let qaCore = null;
    let cV2 = null;
    try {
      const pTerm = { address: "t-p1", pid: 201, cwd: qaProj, status: "idle", state: "live", agent: "claude" };
      qaCore = await startMockCore(qaSock, {
        coreId: "core-qa10",
        cwd: qaProj,
        spaces: [
          {
            id: "sp-qa10",
            name: "proj",
            folder: qaProj,
            tabs: [
              {
                id: "tb-qa10",
                name: "Snooze Parent",
                active: true,
                root: {
                  type: "row",
                  id: "tb-qa10",
                  children: [{ id: "p-1", type: "block", content: { terminal: "t-p1" } }],
                },
              },
            ],
          },
        ],
        terminals: [pTerm],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: qaEnv, timeout: 20000 });
      await waitForFile(qaWsPath);
      const sdkQa = loadSdkClient(qaHome, { noTimers: true });
      const v2Events = [];
      const makeQaV2Client = () => {
        const cli = new sdkQa.KeepClient({
          subscribeEvents: true,
          autoReconnect: false,
          clientKind: "herdr-app",
          clientName: "qa10-v2",
          readWsConfig: async () => JSON.parse(await fsp.readFile(qaWsPath, "utf8")),
          timerProvider: {
            sleep: (ms) =>
              new Promise((resolve) => {
                const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
                t.unref?.();
              }),
          },
        });
        cli.onEvent((ev) => v2Events.push(ev));
        return cli;
      };
      cV2 = makeQaV2Client();
      await cV2.connect({ timeoutMs: 5000 });
      await cV2.getSnapshot(null);

      // Snooze for 300ms and verify scheduler SnoozeExpired emits session.upserted with wake TimerExpired + primaryAttention="woke"
      await cV2.snoozeSession("tb-qa10", Date.now() + 300);
      const wakeDl = Date.now() + 5000;
      let wokeSessionEv = null;
      while (Date.now() < wakeDl) {
        wokeSessionEv = v2Events.find(
          (ev) =>
            ev.event === "session.upserted" &&
            ev.data?.session?.id === "tb-qa10" &&
            ev.data?.session?.wake?.origin?.kind === "timer_expired" &&
            ev.data?.session?.primaryAttention?.kind === "woke"
        );
        if (wokeSessionEv) break;
        await sleep(50);
      }
      assert.ok(
        wokeSessionEv,
        "QA-10: v3 subscriber receives session.upserted with wake=timer_expired and primaryAttention=woke"
      );

      // Rule 1A: Child blocking while TimerExpired wake is active masks primaryAttention to child pending_approval
      // WITHOUT consuming wake.timer_expired; child clearing restores woke; dismiss_woke clears it!
      const cMask = {
        address: "t-mask-1",
        parent: "t-p1",
        pid: 209,
        cwd: qaProj,
        status: "blocked",
        status_kind: "permission",
        state: "live",
        agent: "codex",
      };
      qaCore.setTerminals([pTerm, cMask]);
      qaCore.emit("event", { type: "created", terminal: "t-mask-1", data: { record: cMask } });
      const maskDl = Date.now() + 4000;
      let maskedSess = null;
      while (Date.now() < maskDl) {
        const snapM = (await cV2.getSnapshot("local")).snapshot;
        const sessM = snapM.sessions?.["tb-qa10"];
        if (sessM?.primaryAttention?.kind === "pending_approval" && sessM?.primaryAttention?.source === "child") {
          maskedSess = sessM;
          break;
        }
        await sleep(50);
      }
      assert.ok(maskedSess, "1A: blocked child masks woke in primaryAttention");
      assert.equal(
        maskedSess.wake?.origin?.kind,
        "timer_expired",
        "1A: TimerExpired wake stays preserved while child blocks"
      );

      // Child finishes -> primaryAttention restores woke automatically!
      qaCore.setTerminals([pTerm]);
      qaCore.emit("event", { type: "removed", terminal: "t-mask-1" });
      const unmaskDl = Date.now() + 4000;
      let unmaskedSess = null;
      while (Date.now() < unmaskDl) {
        const snapU = (await cV2.getSnapshot("local")).snapshot;
        const sessU = snapU.sessions?.["tb-qa10"];
        if (sessU?.primaryAttention?.kind === "woke") {
          unmaskedSess = sessU;
          break;
        }
        await sleep(50);
      }
      assert.ok(unmaskedSess, "1A: clearing child restores primaryAttention=woke");
      assert.equal(unmaskedSess.wake?.origin?.kind, "timer_expired");

      // Explicit session.dismiss_woke consumes TimerExpired wake cleanly
      await cV2.dismissWoke("tb-qa10");
      const snapDismissed = (await cV2.getSnapshot("local")).snapshot;
      assert.equal(snapDismissed.sessions?.["tb-qa10"]?.wake ?? null, null, "1A: dismissWoke clears wake");
      assert.equal(
        snapDismissed.sessions?.["tb-qa10"]?.primaryAttention ?? null,
        null,
        "1A: dismissWoke clears primaryAttention"
      );

      // Rule 1A turn_started/Working consumes TimerExpired wake automatically
      await cV2.snoozeSession("tb-qa10", Date.now() + 250);
      const wake2Dl = Date.now() + 4000;
      while (Date.now() < wake2Dl) {
        const s2 = (await cV2.getSnapshot("local")).snapshot.sessions?.["tb-qa10"];
        if (s2?.wake?.origin?.kind === "timer_expired") break;
        await sleep(50);
      }
      const workingParent = { ...pTerm, status: "working", turn: 2 };
      qaCore.setTerminals([workingParent]);
      qaCore.emit("event", { type: "status", terminal: "t-p1", data: { status: "working", turn: 2 } });
      const workConsumeDl = Date.now() + 4000;
      let consumedSess = null;
      while (Date.now() < workConsumeDl) {
        const sw = (await cV2.getSnapshot("local")).snapshot.sessions?.["tb-qa10"];
        if (sw?.ownActivity === "working" && sw?.wake == null) {
          consumedSess = sw;
          break;
        }
        await sleep(50);
      }
      assert.ok(consumedSess, "1A: real turn_started consumes TimerExpired wake immediately");
      qaCore.setTerminals([pTerm]);
      qaCore.emit("event", { type: "status", terminal: "t-p1", data: { status: "idle", turn: 2 } });

      // QA-11: session.await_children promotes idle parent with working child to Working shelf & clears cleanly
      const cAwaitWork = {
        address: "t-await-1",
        parent: "t-p1",
        pid: 210,
        cwd: qaProj,
        status: "working",
        state: "live",
        agent: "codex",
      };
      qaCore.setTerminals([pTerm, cAwaitWork]);
      qaCore.emit("event", { type: "created", terminal: "t-await-1", data: { record: cAwaitWork } });
      const awaitReadyDl = Date.now() + 5000;
      while (Date.now() < awaitReadyDl) {
        const sr = (await cV2.getSnapshot("local")).snapshot.sessions?.["tb-qa10"];
        if (sr && !sr.isWorkingEffective && sr.workingLeftAt == null && (sr.children?.working || 0) === 1) break;
        await sleep(50);
      }
      const awaitRes = await cV2.awaitChildren("tb-qa10", true);
      assert.ok(awaitRes.session?.awaitingChildrenSince != null, "awaitChildren(true) sets awaitingChildrenSince");
      assert.equal(awaitRes.session?.isWorkingEffective, true, "awaitChildren(true) sets isWorkingEffective=true");
      assert.equal(awaitRes.session?.effectiveActivity, "working");
      assert.notEqual(awaitRes.session?.ownActivity, "working", "ownActivity stays anchored to parent");

      await cV2.awaitChildren("tb-qa10", false);
      const unawaitSnap = (await cV2.getSnapshot("local")).snapshot.sessions["tb-qa10"];
      assert.equal(
        unawaitSnap?.awaitingChildrenSince ?? null,
        null,
        "awaitChildren(false) clears awaitingChildrenSince"
      );
      assert.equal(unawaitSnap?.isWorkingEffective, false);
      qaCore.setTerminals([pTerm]);
      qaCore.emit("event", { type: "closed", terminal: "t-await-1" });
      await sleep(150);

      // Under default snoozeWakePolicy="never", an awaiting_input child never wakes snooze early.
      await cV2.snoozeSession("tb-qa10", Date.now() + 600000);
      const cTermPre = {
        address: "t-c0",
        parent: "t-p1",
        pid: 201,
        cwd: qaProj,
        status: "awaiting_input",
        status_kind: "question",
        state: "live",
        agent: "codex",
      };
      qaCore.setTerminals([pTerm, cTermPre]);
      qaCore.emit("event", { type: "created", terminal: "t-c0", data: { record: cTermPre } });
      await sleep(300);
      const snapNever = (await cV2.getSnapshot("local")).snapshot;
      assert.ok(
        snapNever.sessions["tb-qa10"]?.shelf === "snoozed" &&
          snapNever.sessions["tb-qa10"]?.snoozedUntil > Date.now() &&
          !snapNever.sessions["tb-qa10"]?.wake,
        "snoozeWakePolicy=never keeps parent snoozed despite child awaiting_input"
      );

      // Switch to snoozeWakePolicy="on_escalation"
      await cV2.updateMachineSettings({ snoozeWakePolicy: "on_escalation" });

      // Re-snooze while t-c0 is ALREADY awaiting_input -> stays snoozed (pre-existing escalation does not bounce)
      await cV2.snoozeSession("tb-qa10", Date.now() + 600000);
      await sleep(250);
      const snapHold = (await cV2.getSnapshot("local")).snapshot;
      assert.ok(
        snapHold.sessions["tb-qa10"]?.shelf === "snoozed" &&
          snapHold.sessions["tb-qa10"]?.snoozedUntil > Date.now() &&
          !snapHold.sessions["tb-qa10"]?.wake,
        "snoozeWakePolicy=on_escalation keeps pre-existing awaiting_input child snoozed"
      );

      // Restart daemon while t-c0 is STILL awaiting_input and verify baseline survives restart (haechibot F1)
      await cV2.disconnect();
      cV2 = null;
      await execFileAsync(DAEMON_BIN, ["stop"], { env: qaEnv, timeout: 20000 });
      await sleep(150);
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: qaEnv, timeout: 20000 });
      await waitForFile(qaWsPath);
      cV2 = makeQaV2Client();
      await cV2.connect({ timeoutMs: 5000 });
      await sleep(300);
      const snapRestartHold = (await cV2.getSnapshot("local")).snapshot;
      assert.ok(
        snapRestartHold.sessions["tb-qa10"]?.shelf === "snoozed" &&
          snapRestartHold.sessions["tb-qa10"]?.snoozedUntil > Date.now() &&
          !snapRestartHold.sessions["tb-qa10"]?.wake,
        "F1: restarted daemon preserves snoozed baseline for pre-existing awaiting_input child"
      );

      // New child t-c1 entering awaiting_input wakes snoozed parent early -> session.upserted reports primaryAttention child + Escalated wake
      v2Events.length = 0;
      const cTerm = {
        address: "t-c1",
        parent: "t-p1",
        pid: 202,
        cwd: qaProj,
        status: "awaiting_input",
        status_kind: "question",
        state: "live",
        agent: "codex",
      };
      qaCore.setTerminals([pTerm, cTermPre, cTerm]);
      qaCore.emit("event", { type: "created", terminal: "t-c1", data: { record: cTerm } });
      const childDl = Date.now() + 5000;
      let childSessEv = null;
      while (Date.now() < childDl) {
        childSessEv = v2Events.find(
          (ev) =>
            ev.event === "session.upserted" &&
            ev.data?.session?.id === "tb-qa10" &&
            ev.data?.session?.shelf === "active" &&
            ev.data?.session?.primaryAttention?.source === "child" &&
            ev.data?.session?.effectiveActivity === "awaiting_input"
        );
        if (childSessEv) break;
        await sleep(50);
      }
      assert.ok(
        childSessEv,
        "QA-10: v3 subscriber receives session.upserted with primaryAttention.source=child when sub-agent wakes snoozed parent"
      );
      assert.equal(childSessEv.data?.session?.wake?.origin?.kind, "escalated");

      // Escalated wake auto-clears once the child escalation resolves back to idle
      qaCore.setTerminals([pTerm]);
      qaCore.emit("event", { type: "removed", terminal: "t-c0" });
      qaCore.emit("event", { type: "removed", terminal: "t-c1" });
      const escClearDl = Date.now() + 4000;
      let escClearedSess = null;
      while (Date.now() < escClearDl) {
        const sEsc = (await cV2.getSnapshot("local")).snapshot.sessions?.["tb-qa10"];
        if (sEsc?.effectiveActivity === "idle" && sEsc?.wake == null) {
          escClearedSess = sEsc;
          break;
        }
        await sleep(50);
      }
      assert.ok(escClearedSess, "1A: Escalated wake auto-clears once trigger resolves");
      console.log("PASS E2E-19 (QA-10 + 1A): TimerExpired preservation/masking/consume + Escalated auto-clear");
    } finally {
      try {
        await cV2?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: qaEnv, timeout: 20000 });
      } catch {}
      try {
        await qaCore?.close();
      } catch {}
      try {
        fs.rmSync(qaTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-20 (#31): Cold start with missing herdr-app doc picks up initial spaces & busy-child settle confirm
  // -------------------------------------------------------------------------
  {
    const coldTmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-i31-"));
    const coldProj = path.join(coldTmp, "proj");
    const coldHome = path.join(coldTmp, "home");
    const coldAppHome = path.join(coldTmp, "app");
    const coldStateDir = path.join(coldTmp, "state");
    const coldSock = makeCoreSock(coldTmp, "core-cold");
    fs.mkdirSync(coldProj, { recursive: true });
    fs.mkdirSync(coldHome, { recursive: true });
    fs.mkdirSync(coldAppHome, { recursive: true });
    fs.mkdirSync(coldStateDir, { recursive: true });
    const coldWsPath = path.join(coldStateDir, "ws.json");
    const coldEnv = {
      ...process.env,
      HOME: coldHome,
      HERDR_CORE_SOCK: coldSock,
      HERDR_APP_HOME: coldAppHome,
      HERDR_KEEPD_STATE_DIR: coldStateDir,
      RUST_LOG: "error",
    };
    let coldCore = null;
    let cCold = null;
    try {
      // Core starts with NO herdr-app doc (doc not found) and NO terminals, as on a real cold start.
      coldCore = await startMockCore(coldSock, {
        coreId: "core-i31-cold",
        cwd: coldProj,
        docVersion: 0,
        docValue: null,
        terminals: [],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: coldEnv, timeout: 20000 });
      await waitForFile(coldWsPath);
      const sdkCold = loadSdkClient(coldHome, { noTimers: true });
      cCold = new sdkCold.KeepClient({
        subscribeEvents: true,
        autoReconnect: false,
        clientKind: "herdr-app",
        clientName: "cold-v2",
        readWsConfig: async () => JSON.parse(await fsp.readFile(coldWsPath, "utf8")),
        timerProvider: {
          sleep: (ms) =>
            new Promise((resolve) => {
              const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
              t.unref?.();
            }),
        },
      });
      await cCold.connect({ timeoutMs: 5000 });
      const initSnap = await cCold.getSnapshot(null);
      const initLocal = initSnap.machines[initSnap.local_core_id];
      assert.equal(Object.keys(initLocal?.sessions || {}).length, 0);

      // Simulate herdr-app creating a tab + parent terminal + working child, and Core emitting a valueless doc event.
      const pTerm = { address: "t-cp1", pid: 301, cwd: coldProj, status: "idle", state: "live", agent: "claude" };
      const cTerm = {
        address: "t-cc1",
        parent: "t-cp1",
        pid: 302,
        cwd: coldProj,
        status: "working",
        state: "live",
        agent: "codex",
      };
      coldCore.setTerminals([pTerm, cTerm]);
      coldCore.emit("event", { type: "created", terminal: "t-cp1", data: { record: pTerm } });
      coldCore.emit("event", { type: "created", terminal: "t-cc1", data: { record: cTerm } });
      coldCore.setSpaces(
        [
          {
            id: "sp-cold",
            name: "Cold",
            folder: coldProj,
            tabs: [
              {
                id: "tb-cold",
                name: "ColdParent",
                active: true,
                root: {
                  type: "row",
                  id: "tb-cold",
                  children: [{ id: "p-cold", type: "block", content: { terminal: "t-cp1" } }],
                },
              },
            ],
          },
        ],
        { inlineValue: false }
      );

      // Must populate sessions within 2.5s WITHOUT restarting herdr-keepd.
      const dl = Date.now() + 2500;
      let localCold = null;
      while (Date.now() < dl) {
        const s = await cCold.getSnapshot(null);
        localCold = s.machines[s.local_core_id];
        if (
          localCold?.sessions?.["tb-cold"] &&
          localCold?.sessions?.["tb-cold"]?.guards?.settleNeedsCascadeConfirm === true
        ) {
          break;
        }
        await sleep(50);
      }
      assert.ok(
        localCold?.sessions?.["tb-cold"],
        "E2E-20: cold-start herdr-keepd picks up initial tab without daemon restart"
      );
      assert.equal(
        localCold?.sessions?.["tb-cold"]?.guards?.settleNeedsCascadeConfirm,
        true,
        "E2E-20: SessionView reports settleNeedsCascadeConfirm=true for live working child"
      );
      console.log("PASS E2E-20 (#31): cold-start doc sync picks up initial tabs & busy child without restart");
    } finally {
      try {
        await cCold?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: coldEnv, timeout: 20000 });
      } catch {}
      try {
        await coldCore?.close();
      } catch {}
      try {
        fs.rmSync(coldTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-22 (C4): Stale keep/t3 labels cleared via empty values without ~10Hz merge loop
  // -------------------------------------------------------------------------
  {
    const c4Tmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-c4-"));
    const c4Proj = path.join(c4Tmp, "proj");
    const c4Home = path.join(c4Tmp, "home");
    const c4AppHome = path.join(c4Tmp, "app");
    const c4StateDir = path.join(c4Tmp, "state");
    const c4Sock = makeCoreSock(c4Tmp, "core-c4");
    fs.mkdirSync(c4Proj, { recursive: true });
    fs.mkdirSync(c4Home, { recursive: true });
    fs.mkdirSync(c4AppHome, { recursive: true });
    fs.mkdirSync(c4StateDir, { recursive: true });
    const c4WsPath = path.join(c4StateDir, "ws.json");
    const c4Env = {
      ...process.env,
      HOME: c4Home,
      HERDR_CORE_SOCK: c4Sock,
      HERDR_APP_HOME: c4AppHome,
      HERDR_KEEPD_STATE_DIR: c4StateDir,
      RUST_LOG: "error",
    };
    let c4Core = null;
    let cC4 = null;
    try {
      const agentTerm = {
        address: "t-c4",
        pid: 401,
        cwd: c4Proj,
        state: "live",
        status: "idle",
        app: "codex",
        agent: "codex",
        program: { key: "codex", name: "codex", shell: false, agent: true },
        foreground: { name: "codex", argv: ["codex"], cwd: c4Proj },
        labels: {
          "keep.agent": "codex",
          "keep.session_id": "sid-e2e-c4",
          "keep.session_file": "/tmp/synthetic/e2e-c4.jsonl",
          "herdr.space": "sp-c4",
          "custom.tag": "keep-me",
        },
      };
      c4Core = await startMockCore(c4Sock, {
        coreId: "core-c4",
        cwd: c4Proj,
        spaces: [
          {
            id: "sp-c4",
            name: "C4 Space",
            folder: c4Proj,
            tabs: [
              {
                id: "tb-c4",
                name: "C4Tab",
                active: true,
                root: {
                  type: "block",
                  id: "p-c4",
                  content: { terminal: "t-c4" },
                },
              },
            ],
          },
        ],
        terminals: [agentTerm],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: c4Env, timeout: 20000 });
      await waitForFile(c4WsPath);
      const sdkC4 = loadSdkClient(c4Home, { noTimers: true });
      cC4 = new sdkC4.KeepClient({
        subscribeEvents: true,
        autoReconnect: false,
        clientKind: "herdr-app",
        clientName: "c4-v2",
        readWsConfig: async () => JSON.parse(await fsp.readFile(c4WsPath, "utf8")),
        timerProvider: {
          sleep: (ms) =>
            new Promise((resolve) => {
              const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
              t.unref?.();
            }),
        },
      });
      await cC4.connect({ timeoutMs: 5000 });

      // Wait for daemon to reconcile initial live agent thread so prior_agent_by_term is recorded.
      const dlInit = Date.now() + 3000;
      let seenInit = false;
      while (Date.now() < dlInit) {
        const s = await cC4.getSnapshot(null);
        const m = s.machines[s.local_core_id];
        if (m?.sessions?.["tb-c4"]) {
          seenInit = true;
          break;
        }
        await sleep(50);
      }
      assert.ok(seenInit, "E2E-22: daemon must observe initial live agent tab tb-c4");
      const c4Labels = () => c4Core.getTerminals().find((x) => x.address === "t-c4")?.labels || {};
      const dlRoot = Date.now() + 3000;
      while (!c4Labels()["keep.agent_root"] && Date.now() < dlRoot) await sleep(50);
      const agentLabels = { ...c4Labels() };
      assert.equal(agentLabels["keep.agent_root"], "codex:401", "E2E-22: root process recorded");

      // Agent exits back to interactive zsh while sticky keep.* labels remain on the terminal.
      const shellTerm = {
        address: "t-c4",
        pid: 401,
        cwd: c4Proj,
        state: "live",
        status: null,
        program: { key: "shell", name: "zsh", shell: true, agent: false },
        foreground: { name: "zsh", argv: ["-zsh"], cwd: c4Proj },
        labels: agentLabels,
      };
      c4Core.setTerminals([shellTerm]);
      c4Core.emit("event", { type: "foreground", terminal: shellTerm });

      const dlClear = Date.now() + 3000;
      while (Date.now() < dlClear) {
        const t = c4Core.getTerminals().find((x) => x.address === "t-c4");
        if (
          t &&
          !("keep.agent" in (t.labels || {})) &&
          !("keep.session_id" in (t.labels || {})) &&
          !("keep.session_file" in (t.labels || {}))
        ) {
          break;
        }
        await sleep(50);
      }

      const clearedTerm = c4Core.getTerminals().find((x) => x.address === "t-c4");
      assert.ok(clearedTerm, "E2E-22: terminal t-c4 still present");
      assert.equal("keep.agent" in clearedTerm.labels, false, "E2E-22: keep.agent deleted");
      assert.equal("keep.session_id" in clearedTerm.labels, false, "E2E-22: keep.session_id deleted");
      assert.equal("keep.session_file" in clearedTerm.labels, false, "E2E-22: keep.session_file deleted");
      assert.equal(clearedTerm.labels["herdr.space"], "sp-c4", "E2E-22: herdr.space preserved");
      assert.equal(clearedTerm.labels["custom.tag"], "keep-me", "E2E-22: custom.tag preserved");

      const c4LabelCalls = () =>
        c4Core.rpcCalls
          .filter((c) => c.method === "terminal.label" && c.params?.terminal === "t-c4")
          .map((c) => c.params.labels);
      const expectedLabelCalls = [
        { "keep.agent_root": "codex:401" },
        { "keep.agent_root": "", "keep.agent": "", "keep.session_id": "", "keep.session_file": "" },
      ];
      assert.deepEqual(
        c4LabelCalls(),
        expectedLabelCalls,
        "E2E-22: one record of the root process, then empty-string deletions only for stale keys"
      );

      // Observe for 800ms to prove scheduler+reconciler do NOT spin in a ~10Hz terminal.label loop.
      await sleep(800);
      assert.deepEqual(c4LabelCalls(), expectedLabelCalls, "E2E-22: expected no repeated terminal.label loop");
      console.log("PASS E2E-22 (C4): stale keep labels deleted once via empty values without reconcile loop");
    } finally {
      try {
        await cC4?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: c4Env, timeout: 20000 });
      } catch {}
      try {
        await c4Core?.close();
      } catch {}
      try {
        fs.rmSync(c4Tmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-23: Real 2-daemon uhlc Fleet Sync, Layering, Tombstones & Legacy Peer (1A/2A/3A)
  // -------------------------------------------------------------------------
  if (IS_WIN) {
    console.log("SKIP E2E-23: POSIX SSH/via mock requires /bin/sh");
  } else {
    const fleetRoot = path.join(rootTmp, "e2e-fleet");
    const peerRoot = path.join(fleetRoot, "peer-b");
    const hubRoot = path.join(fleetRoot, "hub-a");
    fs.mkdirSync(peerRoot, { recursive: true });
    fs.mkdirSync(hubRoot, { recursive: true });

    let pMock = null;
    let pEnv = null;
    let aMock = null;
    let aEnv = null;
    let clientA = null;
    let clientB = null;

    try {
      // Seed peer-B with pre-v0.7.0 SQLite DB lacking fleet_settings + having existing machine_settings (3A upgrade test).
      const pHome = path.join(peerRoot, "home");
      const pBinDir = path.join(pHome, ".local", "bin");
      const pState = path.join(peerRoot, "state");
      const pApp = path.join(peerRoot, "app");
      const pSock = makeCoreSock(peerRoot, "core-b");
      fs.mkdirSync(pBinDir, { recursive: true });
      fs.mkdirSync(pState, { recursive: true });
      fs.mkdirSync(pApp, { recursive: true });
      fs.symlinkSync(DAEMON_BIN, path.join(pBinDir, BIN_NAME));
      const peerVia = path.join(peerRoot, "via-b.sh");
      fs.writeFileSync(
        peerVia,
        [
          "#!/bin/sh",
          `export HOME=${JSON.stringify(pHome)}`,
          'export USER="herdr-fleet-peer"',
          `export HERDR_KEEPD_STATE_DIR=${JSON.stringify(pState)}`,
          `export HERDR_CORE_SOCK=${JSON.stringify(pSock)}`,
          `export HERDR_APP_HOME=${JSON.stringify(pApp)}`,
          `export PATH=${JSON.stringify(`${pBinDir}:/usr/bin:/bin`)}`,
          'eval "exec $1"',
          "",
        ].join("\n"),
        { mode: 0o755 }
      );
      pEnv = {
        ...process.env,
        HOME: pHome,
        USER: "herdr-fleet-peer",
        HERDR_KEEPD_STATE_DIR: pState,
        HERDR_CORE_SOCK: pSock,
        HERDR_APP_HOME: pApp,
        RUST_LOG: "error",
      };
      pMock = await startMockCore(pSock, { coreId: "core-fleet-b" });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: pEnv });
      await waitForFile(path.join(pState, "ws.json"));
      const pWsPath = path.join(pState, "ws.json");
      clientB = new KeepClient({
        autoReconnect: false,
        subscribeEvents: true,
        readWsConfig: async () => JSON.parse(fs.readFileSync(pWsPath, "utf8")),
        timerProvider: {
          sleep: (ms) =>
            new Promise((r) => {
              const t = setTimeout(r, Math.max(0, Number(ms) || 0));
              t.unref?.();
            }),
        },
      });
      await clientB.connect({ timeoutMs: 5000 });
      // Existing machine-specific override on Peer B before Fleet Sync starts:
      await clientB.updateMachineSettings({ unloadSnoozedWhenIdle: true });

      // Start Hub A pointing to Peer B via SSH wrapper:
      const aHome = path.join(hubRoot, "home");
      const aState = path.join(hubRoot, "state");
      const aApp = path.join(hubRoot, "app");
      const aSock = makeCoreSock(hubRoot, "core-a");
      fs.mkdirSync(aHome, { recursive: true });
      fs.mkdirSync(aState, { recursive: true });
      fs.mkdirSync(aApp, { recursive: true });
      aEnv = {
        ...process.env,
        HOME: aHome,
        USER: "herdr-fleet-hub",
        HERDR_KEEPD_STATE_DIR: aState,
        HERDR_CORE_SOCK: aSock,
        HERDR_APP_HOME: aApp,
        RUST_LOG: "error",
      };
      aMock = await startMockCore(aSock, {
        coreId: "core-fleet-a",
        machines: [{ id: "core-fleet-b", name: "peer-b", target: `/bin/sh ${peerVia}`, via: true, state: "connected" }],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: aEnv });
      await waitForFile(path.join(aState, "ws.json"));
      const aWsPath = path.join(aState, "ws.json");
      clientA = new KeepClient({
        autoReconnect: false,
        subscribeEvents: true,
        readWsConfig: async () => JSON.parse(fs.readFileSync(aWsPath, "utf8")),
        timerProvider: {
          sleep: (ms) =>
            new Promise((r) => {
              const t = setTimeout(r, Math.max(0, Number(ms) || 0));
              t.unref?.();
            }),
        },
      });
      await clientA.connect({ timeoutMs: 5000 });

      // Wait until Hub A finishes connecting to peer-b
      let peerConnected = false;
      const connDl = Date.now() + 8000;
      while (Date.now() < connDl) {
        const snap = await clientA.getSnapshot(null);
        const peer = (snap.peers || []).find((p) => p.name === "peer-b");
        if (peer?.state === "connected" && snap.machines?.["core-fleet-b"]) {
          peerConnected = true;
          break;
        }
        await sleep(80);
      }
      assert.equal(peerConnected, true, "E2E-23: Hub A must connect to peer-b before fleet sync");

      // 1. Update Fleet Common on Hub A (grace=45s, worktreeBaseDir="/fleet/wt") -> replicates to Peer B via uhlc
      const fRes = await clientA.updateFleetSettings({
        unloadGraceSeconds: 45,
        worktreeBaseDir: "/fleet/wt",
        sidebarAutoSettleAfterDays: null, // 'never' must not keep the rest from the peer
      });
      assert.equal(fRes.fleet_settings?.unloadGraceSeconds, 45);
      assert.equal(fRes.fleet_settings?.worktreeBaseDir, "/fleet/wt");

      let snapB = null;
      const syncDl = Date.now() + 6000;
      while (Date.now() < syncDl) {
        const s = await clientB.getSnapshot(null);
        snapB = s.machines?.["core-fleet-b"];
        if (
          snapB?.fleet_settings?.unloadGraceSeconds === 45 &&
          snapB?.fleet_settings?.worktreeBaseDir === "/fleet/wt"
        ) {
          break;
        }
        await sleep(60);
      }
      assert.equal(snapB?.settings?.unloadGraceSeconds, 45, "E2E-23: Peer B inherits Fleet grace=45");
      assert.equal(snapB?.settings?.worktreeBaseDir, "/fleet/wt", "E2E-23 (1A): Peer B inherits Fleet path");
      assert.equal(snapB?.settings?.sidebarAutoSettleAfterDays, null, "E2E-23: Peer B inherits Fleet 'never'");
      assert.equal(
        snapB?.settings?.unloadSnoozedWhenIdle,
        true,
        "E2E-23 (3A): Peer B keeps pre-existing machine override"
      );

      // 2. Peer B sets a machine override on unloadGraceSeconds=99 -> overrides Fleet without changing Hub A
      await clientB.updateMachineSettings({ unloadGraceSeconds: 99 });
      const bOvSnap = (await clientB.getSnapshot(null)).machines?.["core-fleet-b"];
      assert.equal(bOvSnap?.settings?.unloadGraceSeconds, 99, "E2E-23: Peer B local override wins over Fleet");
      const aStillSnap = (await clientA.getSnapshot(null)).machines?.["core-fleet-a"];
      assert.equal(aStillSnap?.settings?.unloadGraceSeconds, 45, "E2E-23: Hub A keeps Fleet grace=45");

      // 3. Clearing Peer B override reverts back to Fleet Common (45), NOT default (10)
      const bClrRes = await clientB.resetMachineSettings("unloadGraceSeconds");
      assert.equal(bClrRes.settings?.unloadGraceSeconds, 45, "E2E-23: clearing override reverts to Fleet Common 45s");

      // 4. Resetting Fleet Common key propagates tombstone via uhlc -> both Hub A & Peer B revert to factory default (10)
      await clientA.resetFleetSettings("unloadGraceSeconds");
      const tombDl = Date.now() + 6000;
      let bTomb = null;
      while (Date.now() < tombDl) {
        const s = await clientB.getSnapshot(null);
        bTomb = s.machines?.["core-fleet-b"];
        if (bTomb?.settings?.unloadGraceSeconds === 10 && !bTomb?.fleet_settings?.unloadGraceSeconds) break;
        await sleep(60);
      }
      assert.equal(bTomb?.settings?.unloadGraceSeconds, 10, "E2E-23: Fleet tombstone reverts Peer B to default 10s");

      // 5. Bidirectional replication (R1-2): fleet write made directly on inbound-only Peer B propagates live to Hub A
      await clientB.updateFleetSettings({ unloadGraceSeconds: 77 });
      const bToADl = Date.now() + 6000;
      let aFromB = null;
      while (Date.now() < bToADl) {
        const s = await clientA.getSnapshot(null);
        aFromB = s.machines?.["core-fleet-a"];
        if (aFromB?.fleet_settings?.unloadGraceSeconds === 77 && aFromB?.settings?.unloadGraceSeconds === 77) break;
        await sleep(60);
      }
      assert.equal(
        aFromB?.fleet_settings?.unloadGraceSeconds,
        77,
        "E2E-23 (R1-2): Hub A converges on Peer B fleet write"
      );
      assert.equal(aFromB?.settings?.unloadGraceSeconds, 77, "E2E-23 (R1-2): Hub A effective grace=77");

      // Quick-add snooze preset with id succeeds daemon validation and replicates via uhlc fleet sync
      const snzUp = await clientA.updateFleetSettings({
        snoozePresets: [
          { id: "p-1h", kind: "after", minutes: 60 },
          { id: "q-15m", kind: "after", minutes: 15 },
        ],
      });
      assert.equal(
        snzUp.fleet_settings?.snoozePresets?.length,
        2,
        "E2E-23 (B1): snooze preset with id passes validation"
      );
      const snzDl = Date.now() + 5000;
      let bSnz = [];
      while (Date.now() < snzDl) {
        const s = await clientB.getSnapshot(null);
        bSnz = s.machines?.["core-fleet-b"]?.settings?.snoozePresets || [];
        if (bSnz.length === 2) break;
        await sleep(60);
      }
      assert.equal(bSnz[1]?.id, "q-15m", "E2E-23 (B1): Peer B receives quick-add snooze preset q-15m");

      console.log(
        "PASS E2E-23: real 2-daemon uhlc Fleet Sync, inbound peer sync (R1-2), path inheritance (1A), machine layering (3A) & tombstones"
      );
    } finally {
      try {
        await clientA?.disconnect();
      } catch {}
      try {
        await clientB?.disconnect();
      } catch {}
      if (aEnv) {
        try {
          await execFileAsync(DAEMON_BIN, ["stop"], { env: aEnv, timeout: 15000 });
        } catch {}
      }
      if (pEnv) {
        try {
          await execFileAsync(DAEMON_BIN, ["stop"], { env: pEnv, timeout: 15000 });
        } catch {}
      }
      try {
        await aMock?.close();
      } catch {}
      try {
        await pMock?.close();
      } catch {}
    }
  }

  // =========================================================================
  // E2E-25: Opt-in UI Monitoring & Interaction Bridge (default-off vs --ui-bridge / HERDR_KEEP_UI_BRIDGE=1)
  // =========================================================================
  {
    // 24a: Default daemon (no --ui-bridge / no HERDR_KEEP_UI_BRIDGE) rejects both RPCs and ui-bridge WS connections
    await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env, timeout: 20000 });
    const defWsCfg = JSON.parse(await waitForFile(wsJsonPath));
    assert.equal(defWsCfg.ui_bridge, undefined, "E2E-24a: default ws.json omits ui_bridge");

    const defClient = new KeepClient({
      autoReconnect: false,
      readWsConfig: async () => defWsCfg,
    });
    await defClient.connect();
    assert.equal(
      Array.isArray(defClient.statusInfo.capabilities) && defClient.statusInfo.capabilities.includes("ui-bridge"),
      false,
      "E2E-24a: default welcome.capabilities must not include ui-bridge"
    );
    await assert.rejects(
      () => defClient.request("ui.instances", {}),
      (err) => err && err.code === "unknown_method",
      "E2E-24a: default daemon returns unknown_method for ui.instances"
    );
    await defClient.disconnect();

    const disProbe = await rawWsProbe(defWsCfg.url, {
      type: "hello",
      id: "ui-dis-1",
      token: defWsCfg.token,
      client: { kind: "ui-bridge", name: "probe-mod", schema_version: 3, subscribe_events: false },
    });
    assert.equal(
      disProbe.frames[0]?.code,
      "ui_bridge_disabled",
      "E2E-24a: default rejects ui-bridge hello with ui_bridge_disabled"
    );
    assert.equal(disProbe.closeCode, 4403, "E2E-24a: default closes ui-bridge WS with 4403");

    // 24b: Opt-in daemon via HERDR_KEEP_UI_BRIDGE=1 supports full bridge + CLI + peer guard + eviction + AppClientGuard exclusion
    const ubRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(shortTmpBase, "hke2e-ub-")));
    const ubState = path.join(ubRoot, "state");
    const ubHome = path.join(ubRoot, "home");
    const ubApp = path.join(ubRoot, "app");
    const ubSock = makeCoreSock(ubRoot, "core");
    fs.mkdirSync(ubState, { recursive: true });
    fs.mkdirSync(ubHome, { recursive: true });
    fs.mkdirSync(ubApp, { recursive: true });
    const ubEnv = {
      ...process.env,
      HOME: ubHome,
      HERDR_KEEPD_STATE_DIR: ubState,
      HERDR_CORE_SOCK: ubSock,
      HERDR_APP_HOME: ubApp,
      HERDR_KEEP_UI_BRIDGE: "1",
    };

    let ubCore = null;
    let obsClient = null;
    const openSockets = [];
    const openWs = (url) =>
      new Promise((resolve, reject) => {
        const ws = new globalThis.WebSocket(url);
        const queue = [];
        const waiters = [];
        let closed = false;
        ws.addEventListener("open", () => resolve({ ws, nextFrame, isClosed: () => closed, closeEvt: null }));
        ws.addEventListener("message", (ev) => {
          const parsed = JSON.parse(String(ev.data));
          if (waiters.length > 0) waiters.shift()(parsed);
          else queue.push(parsed);
        });
        ws.addEventListener("close", () => {
          closed = true;
          while (waiters.length > 0) waiters.shift()(null);
        });
        ws.addEventListener("error", (e) => reject(e));
        function nextFrame(ms = 4000) {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          if (closed) return Promise.resolve(null);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("ws frame timeout")), ms);
            waiters.push((v) => {
              clearTimeout(t);
              res(v);
            });
          });
        }
        openSockets.push(ws);
      });

    try {
      ubCore = await startMockCore(ubSock, { coreId: "core-uibridge" });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: ubEnv, timeout: 20000 });
      const ubWsPath = path.join(ubState, "ws.json");
      const ubWsCfg = JSON.parse(await waitForFile(ubWsPath));
      assert.equal(ubWsCfg.ui_bridge, true, "E2E-24b: HERDR_KEEP_UI_BRIDGE=1 sets ui_bridge=true in ws.json");

      obsClient = new KeepClient({
        autoReconnect: false,
        readWsConfig: async () => ubWsCfg,
      });
      await obsClient.connect();
      assert.ok(
        obsClient.statusInfo.capabilities?.includes("ui-bridge"),
        "E2E-24b: welcome.capabilities includes ui-bridge"
      );

      // Peer clients must receive forbidden_peer when calling ui.*
      const peerConn = await openWs(ubWsCfg.url);
      peerConn.ws.send(
        JSON.stringify({
          type: "hello",
          id: "p-hello",
          token: ubWsCfg.token,
          client: { kind: "peer", name: "remote-peer", schema_version: 3, subscribe_events: false },
        })
      );
      const pWelcome = await peerConn.nextFrame();
      assert.equal(pWelcome?.ok, true, "E2E-24b: peer handshake succeeds");
      peerConn.ws.send(JSON.stringify({ type: "req", id: "p-ui-1", method: "ui.instances", params: {} }));
      let pRes = await peerConn.nextFrame();
      while (pRes && pRes.type === "event") pRes = await peerConn.nextFrame();
      assert.equal(pRes?.ok, false);
      assert.equal(pRes?.error?.code, "forbidden_peer", "E2E-24b: peer calling ui.instances gets forbidden_peer");
      peerConn.ws.close();

      // herdr-keepd connect (SSH proxy) must enforce peer_hello and reject spoofed non-peer hello frames
      const spoofedConnect = await new Promise((resolve, reject) => {
        const child = spawn(DAEMON_BIN, ["connect", "--no-autostart"], { env: ubEnv, stdio: ["pipe", "pipe", "pipe"] });
        let outText = "";
        let errText = "";
        child.stdout.on("data", (d) => {
          outText += d.toString("utf8");
        });
        child.stderr.on("data", (d) => {
          errText += d.toString("utf8");
        });
        child.once("error", reject);
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          reject(new Error(`E2E-24b connect proxy check timed out (stderr=${errText})`));
        }, 10000);
        child.stdin.write(
          `${JSON.stringify({
            type: "hello",
            id: "spoof-1",
            client: { kind: "ui-cli", name: "spoof", schema_version: 3, subscribe_events: false },
          })}\n${JSON.stringify({ type: "req", id: "spoof-ui", method: "ui.instances", params: {} })}\n`
        );
        child.stdin.end();
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve({ code, outText, errText });
        });
      });
      assert.notEqual(spoofedConnect.code, 0, "E2E-24b: connect proxy rejects non-peer hello with non-zero exit");
      const spoofLines = spoofedConnect.outText
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => JSON.parse(s));
      assert.equal(spoofLines[0]?.type, "peer_welcome");
      assert.equal(spoofLines[0]?.ok, false);
      assert.equal(
        spoofLines[0]?.error?.code,
        "peer_handshake_required",
        "E2E-24b: connect proxy rejects spoofed hello with peer_handshake_required"
      );
      assert.equal(
        spoofLines.some((f) => f.id === "spoof-ui"),
        false,
        "E2E-24b: connect proxy never forwards subsequent ui.* requests after rejected frame 1"
      );

      // Mock ui-bridge peer registers & answers CLI roundtrips
      let treeVer = 1;
      const bridgeConn1 = await openWs(ubWsCfg.url);
      bridgeConn1.ws.send(
        JSON.stringify({
          type: "hello",
          id: "ub-h1",
          token: ubWsCfg.token,
          client: { kind: "ui-bridge", name: "keep-test-mod", schema_version: 3, subscribe_events: false },
        })
      );
      const bWelcome = await bridgeConn1.nextFrame();
      assert.equal(bWelcome?.ok, true, "E2E-24b: ui-bridge welcome ok");
      bridgeConn1.ws.send(
        JSON.stringify({
          type: "ui_register",
          instanceId: "keep-test-mod",
          mod: "keep-test-mod",
          slot: "sidebar",
          modal: false,
          visible: true,
          treeVersion: 1,
          renderEpoch: 1,
          focused: false,
          busy: false,
        })
      );

      // Pump incoming ui_req frames from daemon
      const pumpStop = { done: false };
      const pumpPromise = (async () => {
        while (!pumpStop.done) {
          const msg = await bridgeConn1.nextFrame(500).catch(() => null);
          if (!msg) {
            if (bridgeConn1.isClosed()) break;
            continue;
          }
          if (msg.type === "ui_req") {
            let result = {};
            if (msg.method === "ui.instance.snapshot") {
              result = {
                instanceId: "keep-test-mod",
                mod: "keep-test-mod",
                treeVersion: treeVer,
                modal: false,
                visible: true,
                frameRenderMs: 0.42,
                nodes: [
                  {
                    ref: `keep-test-mod@v${treeVer}:btn-ok`,
                    id: "btn-ok",
                    instanceId: "keep-test-mod",
                    mod: "keep-test-mod",
                    role: "button",
                    label: "Save",
                    enabled: true,
                    visible: true,
                    inert: false,
                    collapsed: false,
                    focused: false,
                    actions: ["click"],
                  },
                ],
              };
            } else if (msg.method === "ui.instance.query") {
              result = {
                matches: [
                  {
                    ref: `keep-test-mod@v${treeVer}:btn-ok`,
                    id: "btn-ok",
                    role: "button",
                    label: "Save",
                  },
                ],
              };
            } else if (msg.method === "ui.instance.act") {
              treeVer += 1;
              result = { ok: true, ref: `keep-test-mod@v${treeVer}:btn-ok`, id: "btn-ok", treeVersion: treeVer };
              bridgeConn1.ws.send(JSON.stringify({ type: "ui_state", treeVersion: treeVer }));
            }
            bridgeConn1.ws.send(JSON.stringify({ type: "ui_res", id: msg.id, ok: true, result }));
          }
        }
      })();

      // Wait for ui_register processing then test all `herdr-keepd ui` subcommands
      let instJson = null;
      const uiRegDeadline = Date.now() + 5000;
      while (Date.now() < uiRegDeadline) {
        const { stdout: instOut } = await execFileAsync(DAEMON_BIN, ["ui", "instances"], {
          env: ubEnv,
          timeout: 10000,
        });
        instJson = JSON.parse(instOut);
        if (instJson.instances?.some((x) => x.instanceId === "keep-test-mod")) break;
        await sleep(50);
      }
      assert.ok(
        instJson?.instances?.some((x) => x.instanceId === "keep-test-mod"),
        "E2E-24b: herdr-keepd ui instances lists registered mod"
      );

      const { stdout: snapOut } = await execFileAsync(DAEMON_BIN, ["ui", "snapshot", "--mod", "keep-test-mod"], {
        env: ubEnv,
        timeout: 10000,
      });
      const snapJson = JSON.parse(snapOut);
      assert.equal(snapJson.nodes?.[0]?.ref, "keep-test-mod@v1:btn-ok");

      const { stdout: qOut } = await execFileAsync(
        DAEMON_BIN,
        ["ui", "query", "--mod", "keep-test-mod", "--id", "btn-ok"],
        { env: ubEnv, timeout: 10000 }
      );
      assert.equal(JSON.parse(qOut).matches?.[0]?.id, "btn-ok");

      const { stdout: actOut } = await execFileAsync(
        DAEMON_BIN,
        ["ui", "act", "--ref", "keep-test-mod@v1:btn-ok", "--action", "click"],
        { env: ubEnv, timeout: 10000 }
      );
      assert.equal(JSON.parse(actOut).treeVersion, 2);

      const { stdout: waitOut } = await execFileAsync(
        DAEMON_BIN,
        ["ui", "wait", "--mod", "keep-test-mod", "--expect-id", "btn-ok", "--quiet-ms", "30", "--timeout-ms", "1500"],
        { env: ubEnv, timeout: 10000 }
      );
      assert.equal(JSON.parse(waitOut).settled, true);

      const { stdout: evOut } = await execFileAsync(DAEMON_BIN, ["ui", "events"], { env: ubEnv, timeout: 10000 });
      const evKinds = JSON.parse(evOut).events?.map((e) => e.kind) || [];
      assert.ok(evKinds.includes("mounted") && evKinds.includes("act_completed"));

      // Duplicate instanceId registration evicts previous connection cleanly
      pumpStop.done = true;
      await pumpPromise;
      const bridgeConn2 = await openWs(ubWsCfg.url);
      bridgeConn2.ws.send(
        JSON.stringify({
          type: "hello",
          id: "ub-h2",
          token: ubWsCfg.token,
          client: { kind: "ui-bridge", name: "keep-test-mod", schema_version: 3, subscribe_events: false },
        })
      );
      await bridgeConn2.nextFrame();
      bridgeConn2.ws.send(
        JSON.stringify({
          type: "ui_register",
          instanceId: "keep-test-mod",
          mod: "keep-test-mod",
          modal: false,
          visible: true,
        })
      );
      const evictDl = Date.now() + 3000;
      while (!bridgeConn1.isClosed() && Date.now() < evictDl) await sleep(30);
      assert.equal(bridgeConn1.isClosed(), true, "E2E-24b: duplicate instanceId evicts prior ui-bridge socket");
      bridgeConn2.ws.close();

      // AppClientGuard exclusion: ui-bridge connection must NOT keep --managed-by-app daemon alive
      const mState = path.join(ubRoot, "managed-state");
      fs.mkdirSync(mState, { recursive: true });
      const mEnv = { ...ubEnv, HERDR_KEEPD_STATE_DIR: mState };
      const managedProc = spawn(DAEMON_BIN, ["serve", "--managed-by-app", "--idle-exit-secs", "1", "--ui-bridge"], {
        env: mEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        const mWsCfg = JSON.parse(await waitForFile(path.join(mState, "ws.json")));
        const mBridge = await openWs(mWsCfg.url);
        mBridge.ws.send(
          JSON.stringify({
            type: "hello",
            id: "m-ub",
            token: mWsCfg.token,
            client: { kind: "ui-bridge", name: "keep-idle-test", schema_version: 3, subscribe_events: false },
          })
        );
        await mBridge.nextFrame();
        mBridge.ws.send(
          JSON.stringify({
            type: "ui_register",
            instanceId: "keep-idle-test",
            mod: "keep-idle-test",
          })
        );

        const mApp = await openWs(mWsCfg.url);
        mApp.ws.send(
          JSON.stringify({
            type: "hello",
            id: "m-app",
            token: mWsCfg.token,
            client: { kind: "herdr-app", name: "app-test", schema_version: 3, subscribe_events: false },
          })
        );
        await mApp.nextFrame();
        mApp.ws.close();

        const exitCode = await new Promise((resolve, reject) => {
          const t = setTimeout(
            () => reject(new Error("managed daemon failed to idle-exit while ui-bridge stayed open")),
            5000
          );
          managedProc.once("exit", (code) => {
            clearTimeout(t);
            resolve(code);
          });
        });
        assert.equal(exitCode, 0, "E2E-24b: managed daemon exits on idle even when ui-bridge connection stays open");
      } finally {
        try {
          managedProc.kill("SIGKILL");
        } catch {}
      }

      console.log(
        "PASS E2E-25: ui-bridge default-off rejection, CLI roundtrip, peer guard, instance eviction & AppClientGuard exclusion"
      );
    } finally {
      for (const s of openSockets) {
        try {
          s.close();
        } catch {}
      }
      try {
        await obsClient?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: ubEnv, timeout: 15000 });
      } catch {}
      try {
        await ubCore?.close();
      } catch {}
      try {
        fs.rmSync(ubRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-24: SQLite v2 -> v3 schema upgrade with 0600 .v2.bak backup & dirty row canonicalization
  // -------------------------------------------------------------------------
  {
    const upgTmp = fs.mkdtempSync(path.join(shortTmpBase, "hk-upg-v2-"));
    const upgHome = path.join(upgTmp, "home");
    const upgApp = path.join(upgTmp, "app");
    const upgState = path.join(upgTmp, "state");
    const upgSock = makeCoreSock(upgTmp, "core-upg");
    const upgDbPath = path.join(upgState, "state.db");
    fs.mkdirSync(upgHome, { recursive: true });
    fs.mkdirSync(upgApp, { recursive: true });
    fs.mkdirSync(upgState, { recursive: true });

    // Seed authentic v2 SQLite DB (user_version = 2) before starting v3 daemon
    const nowUpg = Date.now();
    const db = new Database(upgDbPath);
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE projects (
        key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL,
        custom_name INTEGER NOT NULL DEFAULT 0, color TEXT,
        custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '',
        favicon_checked_at INTEGER NOT NULL DEFAULT 0, icon TEXT, sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
      );
      CREATE TABLE threads (
        tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'auto',
        last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '',
        jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0,
        session_discovery_checked_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
        last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER,
        settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER, settled_reason TEXT,
        settled_while_working INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER, snoozed_at INTEGER,
        woke_from_snooze INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, archived_at INTEGER,
        seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0, unloaded INTEGER NOT NULL DEFAULT 0,
        unloaded_at INTEGER, dormant_pane_synced INTEGER NOT NULL DEFAULT 1,
        pending_close_panes_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE thread_snapshots (
        tab_id TEXT PRIMARY KEY REFERENCES threads(tab_id) ON DELETE CASCADE,
        agent TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
        session_file TEXT NOT NULL DEFAULT '', session_file_exists INTEGER NOT NULL DEFAULT 0,
        cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]',
        captured_at INTEGER NOT NULL
      );
      CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE git_cache (
        cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0,
        root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT,
        is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
        ahead_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE pr_cache (
        root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL,
        none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT,
        is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER,
        PRIMARY KEY (root, branch)
      );
      CREATE TABLE event_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
        entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
      INSERT INTO meta(key, value) VALUES ('local_core_id', 'core-v2-upg'), ('schema_version', '2');
      INSERT INTO threads(
        tab_id, space_id, title, created_at, updated_at, last_activity_at,
        woke_from_snooze, unloaded, unloaded_at
      ) VALUES ('tb-v2-woke', 'sp-v2', 'Woken V2 Session', ${nowUpg - 5000}, ${nowUpg}, ${nowUpg - 1000}, 1, 1, ${nowUpg - 2000});
      INSERT INTO thread_snapshots(
        tab_id, agent, session_id, session_file, session_file_exists, cwd, title, captured_at
      ) VALUES ('tb-v2-woke', 'claude', 'sid-v2-1', '/tmp/v2-1.jsonl', 1, '/tmp/alpha', 'Woken V2 Session', ${nowUpg - 2000});
      INSERT INTO threads(
        tab_id, space_id, title, created_at, updated_at, last_activity_at,
        settled, settled_at, snoozed_until, woke_from_snooze, pinned_at, archived_at
      ) VALUES ('tb-v2-dirty', 'sp-v2', 'Dirty V2 Session', ${nowUpg - 6000}, ${nowUpg}, ${nowUpg}, 1, 100, ${nowUpg + 9999}, 1, 200, ${nowUpg - 100});
      PRAGMA user_version = 2;
    `);
    db.close();

    const upgEnv = {
      ...process.env,
      HOME: upgHome,
      HERDR_CORE_SOCK: upgSock,
      HERDR_APP_HOME: upgApp,
      HERDR_KEEPD_STATE_DIR: upgState,
      RUST_LOG: "error",
    };
    let upgCore = null;
    let cUpg = null;
    try {
      upgCore = await startMockCore(upgSock, { coreId: "core-v2-upg", cwd: upgTmp });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: upgEnv, timeout: 20000 });
      const upgWsPath = path.join(upgState, "ws.json");
      await waitForFile(upgWsPath);

      const sdkUpg = loadSdkClient(upgHome, { noTimers: true });
      cUpg = new sdkUpg.KeepClient({
        autoReconnect: false,
        readWsConfig: async () => JSON.parse(await fsp.readFile(upgWsPath, "utf8")),
        timerProvider: {
          sleep: (ms) =>
            new Promise((resolve) => {
              const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
              t.unref?.();
            }),
        },
      });
      await cUpg.connect({ timeoutMs: 5000 });
      const snapUpg = (await cUpg.getSnapshot("local")).snapshot;
      const wokeSess = snapUpg.sessions?.["tb-v2-woke"];
      const dirtySess = snapUpg.sessions?.["tb-v2-dirty"];
      assert.equal(wokeSess?.shelf, "active", "E2E-24: woken v2 thread migrates to active shelf");
      assert.equal(wokeSess?.residency, "unloaded", "E2E-24: unloaded v2 thread migrates to unloaded residency");
      assert.equal(
        wokeSess?.wake?.origin?.kind,
        "timer_expired",
        "E2E-24: woke_from_snooze=1 migrates to wake.origin.kind=timer_expired"
      );
      assert.equal(wokeSess?.primaryAttention?.kind, "woke");
      assert.equal(wokeSess?.snapshot?.transcriptId, "sid-v2-1", "E2E-24: snapshot session_id maps to transcriptId");
      assert.equal(
        dirtySess?.shelf,
        "archived",
        "E2E-24: dirty archived+settled+pinned+snoozed row resolves to archived"
      );
      assert.equal(dirtySess?.wake ?? null, null, "E2E-24: archived dirty row drops wake");

      await cUpg.disconnect();
      cUpg = null;
      await execFileAsync(DAEMON_BIN, ["stop"], { env: upgEnv, timeout: 20000 });

      const checkDb = new Database(upgDbPath, { readonly: true });
      const uvRow = checkDb.query("PRAGMA user_version").get();
      checkDb.close();
      assert.equal(uvRow?.user_version, 3, "E2E-24: upgraded SQLite DB has PRAGMA user_version = 3");

      const bakPath = `${upgDbPath}.v2.bak`;
      assert.equal(fs.existsSync(bakPath), true, "E2E-24: pre-upgrade .v2.bak backup exists");
      if (!IS_WIN) {
        const bakMode = fs.statSync(bakPath).mode & 0o777;
        assert.equal(bakMode, 0o600, `E2E-24: .v2.bak mode must be 0600, got 0${bakMode.toString(8)}`);
      }
      console.log("PASS E2E-24: SQLite v2->v3 upgrade (PRAGMA user_version=3, 0600 .v2.bak & SessionView mapping)");
    } finally {
      try {
        await cUpg?.disconnect();
      } catch {}
      try {
        await execFileAsync(DAEMON_BIN, ["stop"], { env: upgEnv, timeout: 20000 });
      } catch {}
      try {
        await upgCore?.close();
      } catch {}
      try {
        fs.rmSync(upgTmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // E2E-26: 2-daemon real SSH Cross-Machine Session Handoff (preflight, start, stream, banner dismiss, settings sync)
  // -------------------------------------------------------------------------
  if (IS_WIN) {
    console.log("SKIP E2E-26: POSIX SSH/via mock requires /bin/sh");
  } else {
    const hoRoot = path.join(rootTmp, "e2e-handoff");
    const repoSrc = path.join(hoRoot, "repo-a");
    fs.mkdirSync(repoSrc, { recursive: true });
    let hoPeerCore = null;
    let hoHubCore = null;
    let hoClientB = null;
    let hoClientA = null;
    let bEnv = null;
    let aEnv = null;
    try {
      await execFileAsync("git", ["init", "-b", "main"], { cwd: repoSrc });
      await execFileAsync("git", ["config", "user.email", "qa@example.com"], { cwd: repoSrc });
      await execFileAsync("git", ["config", "user.name", "QA"], { cwd: repoSrc });
      await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: repoSrc });
      fs.writeFileSync(path.join(repoSrc, ".gitignore"), ".env*\n");
      fs.writeFileSync(path.join(repoSrc, "README.md"), "# Base\n");
      await execFileAsync("git", ["add", ".gitignore", "README.md"], { cwd: repoSrc });
      await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoSrc });
      // Dirty tracked + untracked + .env file (default excluded unless opted in)
      fs.writeFileSync(path.join(repoSrc, "README.md"), "# Modified\n");
      fs.writeFileSync(path.join(repoSrc, "notes.txt"), "untracked-ok\n");
      fs.writeFileSync(path.join(repoSrc, ".env.local"), "SECRET=keep-safe\n");

      const bHome = path.join(hoRoot, "b-home");
      const bBin = path.join(bHome, ".local", "bin");
      const bState = path.join(hoRoot, "b-state");
      const bApp = path.join(hoRoot, "b-app");
      const bWorkBase = path.join(hoRoot, "b-projects");
      const bSock = makeCoreSock(hoRoot, "ho-core-b");
      fs.mkdirSync(bBin, { recursive: true });
      fs.mkdirSync(bState, { recursive: true });
      fs.mkdirSync(bApp, { recursive: true });
      fs.mkdirSync(bWorkBase, { recursive: true });
      fs.symlinkSync(DAEMON_BIN, path.join(bBin, BIN_NAME));

      // Mock agent CLIs inside B PATH so peer_welcome discovers claude/shell
      fs.writeFileSync(path.join(bBin, "claude"), "#!/bin/sh\necho ok\n", { mode: 0o755 });

      const peerVia = path.join(hoRoot, "ho-via-b.sh");
      fs.writeFileSync(
        peerVia,
        [
          "#!/bin/sh",
          `export HOME=${JSON.stringify(bHome)}`,
          'export USER="ho-peer"',
          `export HERDR_KEEPD_STATE_DIR=${JSON.stringify(bState)}`,
          `export HERDR_CORE_SOCK=${JSON.stringify(bSock)}`,
          `export HERDR_APP_HOME=${JSON.stringify(bApp)}`,
          `export PATH=${JSON.stringify(`${bBin}:/usr/bin:/bin`)}`,
          'eval "exec $1"',
          "",
        ].join("\n"),
        { mode: 0o755 }
      );
      bEnv = {
        ...process.env,
        HOME: bHome,
        USER: "ho-peer",
        HERDR_KEEPD_STATE_DIR: bState,
        HERDR_CORE_SOCK: bSock,
        HERDR_APP_HOME: bApp,
        PATH: `${bBin}:${process.env.PATH || "/usr/bin:/bin"}`,
        RUST_LOG: "error",
      };
      hoPeerCore = await startMockCore(bSock, {
        coreId: "ho-core-b",
        cwd: bWorkBase,
        spaces: [
          {
            id: "sp-ho-b",
            name: "work-b",
            folder: bWorkBase,
            tabs: [
              {
                id: "tb-ho-b",
                name: "Busy",
                root: { id: "pn-ho-b", type: "block", content: { terminal: "term-ho-b" } },
              },
            ],
          },
        ],
        terminals: [
          { address: "term-ho-b", cwd: bWorkBase, state: "live", agent: "claude", status: "working", turn: 1 },
        ],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: bEnv });
      await waitForFile(path.join(bState, "ws.json"));
      const bWsPath = path.join(bState, "ws.json");
      hoClientB = new KeepClient({
        autoReconnect: false,
        subscribeEvents: true,
        readWsConfig: async () => JSON.parse(fs.readFileSync(bWsPath, "utf8")),
        timerProvider: {
          sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref?.() || undefined),
        },
      });
      await hoClientB.connect({ timeoutMs: 5000 });
      await hoClientB.updateMachineSettings({ projectsBaseDir: bWorkBase });

      const aHome = path.join(hoRoot, "a-home");
      const aBin = path.join(aHome, ".local", "bin");
      const aState = path.join(hoRoot, "a-state");
      const aApp = path.join(hoRoot, "a-app");
      const aSock = makeCoreSock(hoRoot, "ho-core-a");
      fs.mkdirSync(aBin, { recursive: true });
      fs.mkdirSync(aState, { recursive: true });
      fs.mkdirSync(aApp, { recursive: true });
      fs.writeFileSync(path.join(aBin, "claude"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
      aEnv = {
        ...process.env,
        HOME: aHome,
        USER: "ho-hub",
        HERDR_KEEPD_STATE_DIR: aState,
        HERDR_CORE_SOCK: aSock,
        HERDR_APP_HOME: aApp,
        PATH: `${aBin}:${process.env.PATH || "/usr/bin:/bin"}`,
        RUST_LOG: "error",
      };
      hoHubCore = await startMockCore(aSock, {
        coreId: "ho-core-a",
        cwd: repoSrc,
        spaces: [
          {
            id: "sp-ho-a",
            name: "repo-a",
            folder: repoSrc,
            tabs: [{ id: "tb-ho-a", name: "Handoff Work", active: true }],
          },
        ],
        panes: [{ pane: "pn-ho-a", tab: "tb-ho-a", terminal: "term-ho-a", active: true }],
        terminals: [
          {
            address: "term-ho-a",
            space: "sp-ho-a",
            cwd: repoSrc,
            state: "running",
            agent: "shell",
            title: "Handoff Work",
          },
        ],
        machines: [{ id: "ho-core-b", name: "peer-ho-b", target: `/bin/sh ${peerVia}`, via: true, state: "connected" }],
      });
      await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env: aEnv });
      await waitForFile(path.join(aState, "ws.json"));
      const aWsPath = path.join(aState, "ws.json");
      hoClientA = new KeepClient({
        autoReconnect: false,
        subscribeEvents: true,
        readWsConfig: async () => JSON.parse(fs.readFileSync(aWsPath, "utf8")),
        timerProvider: {
          sleep: (ms) => new Promise((r) => setTimeout(r, ms).unref?.() || undefined),
        },
      });
      await hoClientA.connect({ timeoutMs: 5000 });

      // Wait for peer-ho-b handshake
      const connDl = Date.now() + 8000;
      let peerReady = false;
      while (Date.now() < connDl) {
        const snap = await hoClientA.getSnapshot(null);
        const peer = (snap.peers || []).find((p) => p.name === "peer-ho-b");
        if (peer?.state === "connected" && snap.machines?.["ho-core-b"]) {
          peerReady = true;
          break;
        }
        await sleep(80);
      }
      assert.equal(peerReady, true, "E2E-26: Hub A must connect to peer-ho-b");

      // 1) Preflight detects .env.local candidate and target CWD preview
      const pre = await hoClientA.handoffPreflight({
        tab_id: "tb-ho-a",
        target_machine: "peer-ho-b",
      });
      assert.equal(pre.targetOnline, true, "E2E-26: preflight sees targetOnline=true");
      assert.equal(pre.canMove, true, "E2E-26: preflight allows clean handoff");
      assert.ok(
        (pre.gitignoredCandidates || []).some((g) => g.path.includes(".env.local")),
        "E2E-26: preflight detects opt-in .env.local gitignored candidate"
      );

      // 2) Execute full A -> B handoff over Hub/Peer RPC + streaming payload
      const started = await hoClientA.handoffStart({
        tab_id: "tb-ho-a",
        target_machine: "peer-ho-b",
        include_gitignored: [".env.local"],
      });
      const trId = started?.transfer?.id;
      assert.ok(trId, "E2E-26: handoffStart returns transfer id");

      let finalTr = null;
      const hoDl = Date.now() + 12000;
      while (Date.now() < hoDl) {
        const stRes = await hoClientA.handoffStatus(trId);
        finalTr = stRes?.transfer || stRes;
        if (finalTr?.status === "completed" || finalTr?.status === "failed") break;
        await sleep(80);
      }
      assert.equal(finalTr?.status, "completed", `E2E-26: handoff completes cleanly (fail=${finalTr?.failReason})`);
      assert.ok(finalTr?.targetCwd, "E2E-26: targetCwd materialized on peer B");
      assert.equal(fs.readFileSync(path.join(finalTr.targetCwd, "README.md"), "utf8"), "# Modified\n");
      assert.equal(fs.readFileSync(path.join(finalTr.targetCwd, "notes.txt"), "utf8"), "untracked-ok\n");
      assert.equal(fs.readFileSync(path.join(finalTr.targetCwd, ".env.local"), "utf8"), "SECRET=keep-safe\n");

      // Zero-Mutation proof: source repo working tree & .env.local stay completely untouched
      assert.equal(fs.readFileSync(path.join(repoSrc, "README.md"), "utf8"), "# Modified\n");
      assert.equal(fs.readFileSync(path.join(repoSrc, "notes.txt"), "utf8"), "untracked-ok\n");

      // Stage-4/completed transfer cancel rejection check & settings round-trip
      let cancelErr = null;
      try {
        await hoClientA.handoffCancel(trId);
      } catch (err) {
        cancelErr = err;
      }
      assert.ok(cancelErr, "E2E-26: cannot cancel completed transfer");

      // Dismiss banner error mapping & positive/idempotent behavior
      let dismissMissingErr = null;
      try {
        await hoClientA.handoffDismissBanner("nonexistent-tab-id");
      } catch (err) {
        dismissMissingErr = err;
      }
      assert.equal(
        dismissMissingErr?.code,
        "not_found",
        `E2E-26: handoffDismissBanner on nonexistent tab rejects with not_found (got ${dismissMissingErr?.code})`
      );

      assert.ok(finalTr?.targetTabId, "E2E-26: completed transfer reports targetTabId");
      const disTarget1 = await hoClientB.handoffDismissBanner(finalTr.targetTabId);
      assert.equal(disTarget1.changed, true, "E2E-26: dismissing target handoff banner returns changed=true");
      assert.equal(
        disTarget1.session?.handoffBanner?.dismissed,
        true,
        "E2E-26: target handoffBanner.dismissed becomes true"
      );
      const disTarget2 = await hoClientB.handoffDismissBanner(finalTr.targetTabId);
      assert.equal(disTarget2.changed, false, "E2E-26: repeat dismiss on target banner returns changed=false");
      assert.equal(disTarget2.session?.handoffBanner?.dismissed, true);

      const disSource = await hoClientA.handoffDismissBanner("tb-ho-a");
      assert.equal(disSource.changed, false, "E2E-26: dismiss on source tab without banner returns changed=false");

      // 3) The app of A controls a handoff that B runs. The agent works, so the handoff waits.
      const onB = { machine: "peer-ho-b" };
      const statusOnB = async (id) => (await hoClientA.handoffStatus(id, onB)).transfer.status;
      const byB = await hoClientB.handoffStart({
        tab_id: "tb-ho-b",
        target_machine: "only-b-knows",
        wait_for_idle: true,
      });
      const id = byB.transfer.id;
      assert.equal(await statusOnB(id), "queued_busy", "E2E-26: A sees that the handoff on B waits");
      await hoClientA.handoffCancel(id, onB);
      const cancelDl = Date.now() + 5000;
      while ((await statusOnB(id)) !== "cancelled" && Date.now() < cancelDl) await sleep(50);
      assert.equal(await statusOnB(id), "cancelled", "E2E-26: Cancel from A stops the handoff that B runs");
      const again = await hoClientA.handoffRetry(id, onB);
      assert.notEqual(again.transfer.id, id);
      const retriedOnB = await hoClientB.handoffStatus(again.transfer.id);
      assert.equal(retriedOnB.transfer.targetMachine, "only-b-knows", "E2E-26: B runs the retry");
      await assert.rejects(hoClientA.handoffStatus(again.transfer.id), { code: "not_found" });

      console.log(
        "PASS E2E-26: 2-daemon SSH Session Handoff (preflight, Zero-Mutation git bundle, .env* opt-in, E2E cutover)"
      );
    } finally {
      try {
        await hoClientA?.disconnect();
      } catch {}
      try {
        await hoClientB?.disconnect();
      } catch {}
      try {
        if (aEnv) await execFileAsync(DAEMON_BIN, ["stop"], { env: aEnv, timeout: 10000 });
      } catch {}
      try {
        if (bEnv) await execFileAsync(DAEMON_BIN, ["stop"], { env: bEnv, timeout: 10000 });
      } catch {}
      try {
        await hoHubCore?.close();
      } catch {}
      try {
        await hoPeerCore?.close();
      } catch {}
      try {
        fs.rmSync(hoRoot, { recursive: true, force: true });
      } catch {}
    }
  }

  console.log("\nALL E2E HERDR-KEEPD DAEMON TESTS PASSED!");
} finally {
  try {
    await execFileAsync(DAEMON_BIN, ["stop"], { env, timeout: 20000 });
  } catch {}
  try {
    await mockCore?.close();
  } catch {}
  try {
    await mockCoreLegacy?.close();
  } catch {}
  try {
    fs.rmSync(rootTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
}
