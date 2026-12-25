#!/usr/bin/env bun
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN_NAME = process.platform === "win32" ? "herdr-keepd.exe" : "herdr-keepd";
const DAEMON_BIN = process.env.HERDR_KEEPD_BIN || path.join(REPO_ROOT, "server", "target", "release", BIN_NAME);

function parseArgs(argv) {
  const out = { label: "run", out: null, md: null, scenarios: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--label") out.label = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--md") out.md = argv[++i];
    else if (a === "--scenarios")
      out.scenarios = new Set(
        String(argv[++i])
          .split(",")
          .map((s) => s.trim().toLowerCase())
      );
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeNumbers(arr) {
  if (!arr.length) return { count: 0, sum: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...arr].sort((a, b) => a - b);
  let sum = 0;
  for (const x of s) sum += x;
  return {
    count: s.length,
    sum: Number(sum.toFixed(3)),
    mean: Number((sum / s.length).toFixed(3)),
    p50: Number(percentile(s, 50).toFixed(3)),
    p95: Number(percentile(s, 95).toFixed(3)),
    p99: Number(percentile(s, 99).toFixed(3)),
    max: Number(s[s.length - 1].toFixed(3)),
  };
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const txt = fs.readFileSync(filePath, "utf8").trim();
      if (txt) return txt;
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopDaemonAndWait(daemonEnv, wsJsonPath, pidPath) {
  let pid = null;
  try {
    const ws = JSON.parse(fs.readFileSync(wsJsonPath, "utf8"));
    pid = Number(ws.pid) || null;
  } catch {}
  if (!pid) {
    try {
      pid = Number(fs.readFileSync(pidPath, "utf8").trim()) || null;
    } catch {}
  }
  try {
    await execFileAsync(DAEMON_BIN, ["stop"], { env: daemonEnv });
  } catch {}
  if (pid) {
    const deadline = Date.now() + 8000;
    while (isPidAlive(pid) && Date.now() < deadline) {
      await sleep(25);
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
      await sleep(100);
    }
  } else {
    await sleep(200);
  }
}

function startMockCore(sockPath, initState = {}) {
  const state = {
    coreId: initState.coreId || "core-bench-local",
    coreName: initState.coreName || "bench-host",
    machines: initState.machines || [],
    terminals: new Map(), // address -> object
    spaces: initState.spaces || [],
    panes: initState.panes || [],
    docVersion: 1,
  };
  for (const t of initState.terminals || []) {
    state.terminals.set(t.address, t);
  }

  const allSockets = new Set();
  const terminalSubs = new Set();
  const docSubs = new Set();
  let seqCounter = 0;

  const server = net.createServer((sock) => {
    allSockets.add(sock);
    sock.on("close", () => {
      allSockets.delete(sock);
      terminalSubs.delete(sock);
      docSubs.delete(sock);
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
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const id = msg.id ?? null;
        let result = { ok: true };
        if (msg.method === "hello") {
          result = { core: { id: state.coreId, name: state.coreName, version: "0.1.22" } };
        } else if (msg.method === "machine.list") {
          result = { machines: state.machines };
        } else if (msg.method === "terminal.list") {
          result = { terminals: Array.from(state.terminals.values()) };
        } else if (msg.method === "doc.get") {
          result = { version: state.docVersion, value: { spaces: state.spaces, panes: state.panes, layout: {} } };
        } else if (msg.method === "doc.set") {
          const val = msg.params?.value;
          if (val && typeof val === "object") {
            if (Array.isArray(val.spaces)) state.spaces = val.spaces;
            if (Array.isArray(val.panes)) state.panes = val.panes;
          }
          state.docVersion++;
          result = { ok: true, version: state.docVersion };
        } else if (msg.method === "events.subscribe") {
          const docs = msg.params?.docs;
          if (Array.isArray(docs) && docs.includes("herdr-app")) {
            docSubs.add(sock);
            result = { channel: "doc", seq: seqCounter };
          } else {
            terminalSubs.add(sock);
            result = { channel: "term", seq: seqCounter, terminals: Array.from(state.terminals.values()) };
          }
        } else if (msg.method === "terminal.read") {
          result = { text: "bench line 1\nbench line 2\n" };
        } else if (msg.method === "terminal.get") {
          const addr = msg.params?.terminal;
          const found = addr ? state.terminals.get(addr) : null;
          result = found || { cwd: "/tmp", labels: {} };
        }
        if (id !== null && id !== undefined) {
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
        }
      }
    });
  });

  function pushTerminalEvent(evParams) {
    seqCounter++;
    const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: seqCounter, ...evParams } })}\n`;
    for (const s of terminalSubs) {
      if (!s.destroyed) s.write(frame);
    }
  }

  function pushDocValue(spaces, panes) {
    state.spaces = spaces;
    state.panes = panes;
    state.docVersion++;
    seqCounter++;
    const frame = `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { kind: "doc", seq: seqCounter, value: { spaces, panes, layout: {} } },
    })}\n`;
    for (const s of docSubs) {
      if (!s.destroyed) s.write(frame);
    }
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      resolve({
        state,
        pushTerminalEvent,
        pushDocValue,
        close: () =>
          new Promise((res) => {
            for (const s of allSockets) s.destroy();
            server.close(() => res());
          }),
      });
    });
  });
}

class BenchWsClient {
  constructor(url, token, name = "bench-ws") {
    this.url = url;
    this.token = token;
    this.name = name;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.reqLatencies = [];
  }

  async connect() {
    this.ws = new globalThis.WebSocket(this.url);
    return new Promise((resolve, reject) => {
      let settled = false;
      this.ws.addEventListener("open", () => {
        this.ws.send(
          JSON.stringify({
            type: "hello",
            id: "hello-1",
            token: this.token,
            client: { kind: "bench", name: this.name, version: "0.1.0", schema_version: 3 },
          })
        );
      });
      this.ws.addEventListener("message", (ev) => {
        const recvAt = performance.now();
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!settled) {
          if (msg.type === "welcome") {
            settled = true;
            resolve(msg);
          } else if (msg.type === "hello_error") {
            settled = true;
            reject(new Error(`hello_error: ${msg.code} ${msg.message}`));
          }
          return;
        }
        if (msg.type === "res" && msg.id != null) {
          const p = this.pending.get(String(msg.id));
          if (p) {
            this.pending.delete(String(msg.id));
            const dt = recvAt - p.sentAt;
            this.reqLatencies.push(dt);
            p.resolve({
              ok: Boolean(msg.ok),
              result: msg.result,
              error: msg.error,
              dtMs: dt,
              bytes: String(ev.data).length,
            });
          }
        } else if (msg.type === "event") {
          this.events.push({ recvAt, msg });
        }
      });
      this.ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          reject(new Error("ws error"));
        }
      });
      this.ws.addEventListener("close", () => {
        for (const [, p] of this.pending) p.reject(new Error("ws closed"));
        this.pending.clear();
      });
    });
  }

  request(method, params = {}) {
    const id = `r-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { sentAt: performance.now(), resolve, reject });
      this.ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

class BenchUnixPeer {
  constructor(sockPath, peerId = "peer-bench") {
    this.sockPath = sockPath;
    this.peerId = peerId;
    this.sock = null;
    this.events = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.sockPath);
      this.sock = sock;
      let buf = "";
      let welcomed = false;
      sock.on("connect", () => {
        sock.write(
          `${JSON.stringify({
            type: "peer_hello",
            id: "ph-1",
            peer_core_id: this.peerId,
            peer_version: "0.1.0",
            schema_range: { min: 3, max: 3 },
          })}\n`
        );
      });
      sock.on("data", (chunk) => {
        const recvAt = performance.now();
        buf += chunk.toString("utf8");
        for (;;) {
          const i = buf.indexOf("\n");
          if (i < 0) break;
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!welcomed) {
            welcomed = true;
            if (msg.type === "peer_welcome" && msg.ok) resolve(msg);
            else reject(new Error(`peer_welcome failed: ${JSON.stringify(msg)}`));
          } else if (msg.type === "event") {
            this.events.push({ recvAt, msg });
          }
        }
      });
      sock.on("error", (e) => {
        if (!welcomed) reject(e);
      });
    });
  }

  close() {
    try {
      this.sock?.destroy();
    } catch {}
  }
}

function createFakeGh(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const ghPath = path.join(binDir, "gh");
  fs.writeFileSync(
    ghPath,
    `#!/bin/sh
/bin/sleep 0.012
cmd="$1"
sub="$2"
if [ "$cmd" = "pr" ] && [ "$sub" = "view" ]; then
  br="$3"
  printf '{"number":42,"title":"Mock PR for %s","url":"https://github.com/example/repo/pull/42","state":"OPEN","isDraft":false,"headRefName":"%s","baseRefName":"main","additions":18,"deletions":5}\n' "$br" "$br"
  exit 0
fi
if [ "$cmd" = "pr" ] && [ "$sub" = "list" ]; then
  printf '[{"number":42,"title":"Mock PR","url":"https://github.com/example/repo/pull/42","state":"OPEN","isDraft":false,"headRefName":"feat/work","updatedAt":"2026-11-28T00:00:00Z"}]\n'
  exit 0
fi
exit 0
`,
    { mode: 0o755 }
  );
}

function createGitRepos(baseDir, count, { branch = "feat/work", dirtyHalf = true } = {}) {
  const repos = [];
  for (let i = 0; i < count; i++) {
    const dir = path.join(baseDir, `repo-${String(i).padStart(2, "0")}`);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "bench@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Bench"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "README.md"), `# repo ${i}\n`);
    execFileSync("git", ["add", "README.md"], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd: dir });
    if (branch && branch !== "main") {
      execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: dir });
    }
    if (dirtyHalf && i % 2 === 0) {
      fs.writeFileSync(path.join(dir, "README.md"), `# repo ${i}\nmodified\n`);
    }
    repos.push(dir);
  }
  return repos;
}

function createLargeFsFixture(dir, fileCount = 1500, subdirCount = 120) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < subdirCount; i++) {
    const sub = path.join(dir, `dir-${String(i).padStart(3, "0")}`);
    fs.mkdirSync(sub, { recursive: true });
    if (i < 10) fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
  }
  for (let i = 0; i < fileCount; i++) {
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(4, "0")}.txt`), `data ${i}\n`);
  }
}

function inspectSqlite(dbPath) {
  const walPath = `${dbPath}-wal`;
  const dbBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      `import sqlite3, json, sys
con = sqlite3.connect(sys.argv[1])
cur = con.cursor()
head_seq = cur.execute("SELECT COALESCE(MAX(seq), 0) FROM event_log").fetchone()[0]
min_seq = cur.execute("SELECT COALESCE(MIN(seq), 0) FROM event_log").fetchone()[0]
cnt_ev = cur.execute("SELECT COUNT(*) FROM event_log").fetchone()[0]
by_kind = dict(cur.execute("SELECT kind, COUNT(*) FROM event_log GROUP BY kind").fetchall())
counts = {
  "sessions": cur.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],
  "snapshots": cur.execute("SELECT COUNT(*) FROM session_snapshots").fetchone()[0],
  "projects": cur.execute("SELECT COUNT(*) FROM projects").fetchone()[0],
  "git_cache": cur.execute("SELECT COUNT(*) FROM git_cache").fetchone()[0],
  "pr_cache": cur.execute("SELECT COUNT(*) FROM pr_cache").fetchone()[0],
}
print(json.dumps({"head_seq": head_seq, "min_seq": min_seq, "event_log_rows": cnt_ev, "event_by_kind": by_kind, "table_counts": counts}))
`,
      dbPath,
    ],
    { encoding: "utf8" }
  );
  return { db_bytes: dbBytes, wal_bytes: walBytes, ...JSON.parse(pyOut) };
}

function analyzeSpansJsonl(jsonlPath) {
  if (!fs.existsSync(jsonlPath)) {
    return {
      total_spans: 0,
      total_span_ms: 0,
      spans: {},
      lock_wait_us: summarizeNumbers([]),
      append_event_by_kind: {},
      lagged_events: 0,
    };
  }
  const raw = fs.readFileSync(jsonlPath, "utf8");
  const byName = new Map();
  const lockWaits = [];
  const appendByKind = {};
  let totalSpans = 0;
  let totalDurUs = 0;
  let laggedEvents = 0;

  for (const line of raw.split("\n")) {
    const tr = line.trim();
    if (!tr) continue;
    let obj;
    try {
      obj = JSON.parse(tr);
    } catch {
      continue;
    }
    totalSpans++;
    const name = String(obj.name || "unknown");
    const durUs = Number(obj.duration_us) || 0;
    totalDurUs += durUs;
    let arr = byName.get(name);
    if (!arr) {
      arr = [];
      byName.set(name, arr);
    }
    arr.push(durUs);

    const attrs = obj.attributes || {};
    if (typeof attrs["db.lock_wait_us"] === "number") {
      lockWaits.push(attrs["db.lock_wait_us"]);
    }
    if (name === "store.append_event" && typeof attrs["event.kind"] === "string") {
      const k = attrs["event.kind"];
      appendByKind[k] = (appendByKind[k] || 0) + 1;
    }
    if (name === "ws.broadcast_lagged" || name === "unix.broadcast_lagged") {
      laggedEvents += Number(attrs.lagged) || 1;
    }
  }

  const spans = {};
  const sortedEntries = Array.from(byName.entries())
    .map(([name, durs]) => {
      const st = summarizeNumbers(durs);
      return [
        name,
        {
          count: st.count,
          total_ms: Number((st.sum / 1000).toFixed(3)),
          mean_us: st.mean,
          p50_us: st.p50,
          p95_us: st.p95,
          p99_us: st.p99,
          max_us: st.max,
          pct_span_time: totalDurUs > 0 ? Number(((st.sum / totalDurUs) * 100).toFixed(2)) : 0,
        },
      ];
    })
    .sort((a, b) => b[1].total_ms - a[1].total_ms);

  for (const [k, v] of sortedEntries) spans[k] = v;

  return {
    total_spans: totalSpans,
    total_span_ms: Number((totalDurUs / 1000).toFixed(3)),
    spans,
    lock_wait_us: summarizeNumbers(lockWaits),
    append_event_by_kind: appendByKind,
    lagged_events: laggedEvents,
  };
}

/** One tab as herdr-core stores it: the tab, its only pane and that pane's terminal. */
function coreTab({ tabId, spaceId, folder, title, agent, termId, active }) {
  const paneId = `pane-${tabId}`;
  return {
    tab: {
      id: tabId,
      name: "",
      named: false,
      active,
      settled: false,
      root: { id: paneId, type: "block", content: { terminal: termId } },
    },
    pane: {
      id: paneId,
      type: "pane",
      tab: tabId,
      space: spaceId,
      terminal: termId,
      cwd: folder,
      program: agent,
      title,
      status: "idle",
    },
    terminal: { address: termId, status: "idle", turn: 1, title, program: agent, cwd: folder, agent, labels: {} },
  };
}

/** Seeds the stopped daemon's database and the same tabs in the core: the daemon deletes sessions without a tab. */
async function seedPreloadedState(
  mockCore,
  dbPath,
  {
    numThreads = 60,
    numProjects = 20,
    numGit = 12,
    numPr = 12,
    withSnapshots = false,
    numEvents = 0,
    repoDirs = [],
  } = {}
) {
  const payload = JSON.stringify({ numThreads, numProjects, numGit, numPr, withSnapshots, numEvents, repoDirs });
  execFileSync("python3", [
    "-c",
    `import sqlite3, json, time, sys
db_path, cfg_json = sys.argv[1], sys.argv[2]
cfg = json.loads(cfg_json)
con = sqlite3.connect(db_path)
now = int(time.time() * 1000)
cur = con.cursor()
repos = cfg["repoDirs"]
for i in range(cfg["numProjects"]):
    folder = repos[i % len(repos)] if repos else f"/tmp/proj-{i}"
    if i >= len(repos):
        folder = f"/tmp/proj-{i}"
    key = f"local::{folder}"
    cur.execute("""INSERT OR REPLACE INTO projects(key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, sort_order, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, 1, '#3B82F6', 0, '', ?, ?, ?, ?, NULL)""", (key, folder, f"Project {i}", now, i, now, now))

preview = json.dumps([f"output line {j}: running task step {j}" for j in range(14)])
for i in range(cfg["numThreads"]):
    tid = f"tab-seed-{i:03d}"
    sp = f"sp-{i % len(repos)}"
    folder = repos[i % len(repos)]
    unloaded = 1 if (cfg["withSnapshots"] and i % 2 == 0) else 0
    unloaded_at = now if unloaded else None
    cur.execute("""INSERT OR REPLACE INTO sessions(
        tab_id, space_id, workspace_folder, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
        session_discovery_checked_at, created_at, updated_at, last_activity_at,
        shelf_state, pinned_at, settled_at, settled_reason, settled_active_anchor, snoozed_at, snoozed_until, archived_at, child_baseline_json,
        dormant, unloaded_at, last_status, working_since, working_left_at, awaiting_children_since, status_kind, status_msg, status_progress,
        wake_seq, wake_origin_json, wake_at_ms, wake_awaiting_restore_settle, wake_restore_grace_until_ms, next_wake_seq,
        unread, seen_turn, last_turn, turn_starts, revision
    ) VALUES (?, ?, ?, ?, 'auto', '', '', ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, 'idle', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, 1, 0, 1, 1, 0, 1)""",
        (tid, sp, folder, f"Seeded Thread {i}", now, now, now, now, now, unloaded, unloaded_at))
    if cfg["withSnapshots"]:
        cur.execute("""INSERT OR REPLACE INTO session_snapshots(tab_id, agent, transcript_id, transcript_file, transcript_file_exists, cwd, branch, is_scratch, title, preview_lines_json, captured_at)
            VALUES (?, 'claude', ?, ?, 0, ?, 'feat/work', 0, ?, ?, ?)""",
            (tid, f"sess-{i}", f"/tmp/sess-{i}.jsonl", folder, f"Seeded Thread {i}", preview, now))

for i in range(cfg["numGit"]):
    folder = repos[i % len(repos)] if repos else f"/tmp/git-{i}"
    cur.execute("""INSERT OR REPLACE INTO git_cache(cwd, checked_at, is_git, root, common_dir, branch, is_worktree, dirty, ahead_count)
        VALUES (?, ?, 1, ?, ?, 'feat/work', 0, ?, ?)""", (folder, now, folder, f"{folder}/.git", i % 2, i % 3))

for i in range(cfg["numPr"]):
    folder = repos[i % len(repos)] if repos else f"/tmp/git-{i}"
    cur.execute("""INSERT OR REPLACE INTO pr_cache(root, branch, checked_at, none, number, title, url, state, is_draft, head_ref_name, base_ref_name, additions, deletions)
        VALUES (?, 'feat/work', ?, 0, ?, ?, ?, 'OPEN', 0, 'feat/work', 'main', 20, 5)""",
        (folder, now, 100 + i, f"PR {i}", f"https://github.com/example/r/pull/{100+i}"))

for i in range(cfg["numEvents"]):
    idx = i % max(1, cfg["numThreads"])
    tid = f"tab-seed-{idx:03d}"
    sp = f"sp-{idx % len(repos)}"
    folder = repos[idx % len(repos)]
    row = {
        "id": tid,
        "spaceId": sp,
        "workspaceFolder": folder,
        "title": f"Seeded Thread {idx}",
        "titleSource": "auto",
        "lastSeenTabName": "",
        "jsonlTitle": "",
        "jsonlTitleCheckedAt": now,
        "sessionDiscoveryCheckedAt": now,
        "createdAt": now,
        "updatedAt": now,
        "lastActivityAt": now,
        "shelfState": "active",
        "pinnedAt": None,
        "settledAt": None,
        "settledReason": None,
        "settledActiveAnchor": None,
        "snoozedAt": None,
        "snoozedUntil": None,
        "archivedAt": None,
        "childBaseline": None,
        "dormant": False,
        "unloadedAt": None,
        "lastStatus": "idle",
        "workingSince": None,
        "workingLeftAt": None,
        "awaitingChildrenSince": None,
        "statusKind": None,
        "statusMsg": None,
        "statusProgress": None,
        "wake": None,
        "nextWakeSeq": 1,
        "unread": False,
        "seenTurn": 1,
        "lastTurn": 1,
        "turnStarts": 0,
        "snapshot": None,
        "lastKnownAgent": None,
        "liveAgent": None,
        "transcriptId": None,
        "transcriptFile": None,
        "agentStartedAtMs": None,
        "revision": 1,
    }
    cur.execute("INSERT INTO event_log(kind, entity_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
        ("upsert_session", tid, json.dumps({"row": row, "trackedPrs": []}), now))

con.commit()
con.close()
`,
    dbPath,
    payload,
  ]);

  const spaces = repoDirs.map((folder, i) => ({
    id: `sp-${i}`,
    name: path.basename(folder),
    folder,
    active: i === 0,
    tabs: [],
  }));
  const panes = [];
  for (let i = 0; i < numThreads; i++) {
    const space = spaces[i % spaces.length];
    const { tab, pane, terminal } = coreTab({
      tabId: `tab-seed-${String(i).padStart(3, "0")}`,
      spaceId: space.id,
      folder: space.folder,
      title: `Seeded Thread ${i}`,
      agent: "claude",
      termId: `term://seed-${i}`,
      active: i === 0,
    });
    space.tabs.push(tab);
    if (withSnapshots && i % 2 === 0) {
      // An unloaded thread shows the dormant card; any other content makes the daemon rewrite the document.
      tab.root.content = { mod: "keep-dormant", props: { tabId: tab.id } };
    } else {
      panes.push(pane);
      mockCore.state.terminals.set(terminal.address, terminal);
    }
  }
  mockCore.pushDocValue(spaces, panes);
}

async function runWithIsolatedDaemon(name, fn) {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), `herdr-keepd-bench-${name}-`));
  const fakeHome = path.join(rootTmp, "home");
  const stateDir = path.join(rootTmp, "state");
  const appHome = path.join(rootTmp, "app-home");
  const coreSock = path.join(rootTmp, "core.sock");
  const binDir = path.join(rootTmp, "fake-bin");
  const reposDir = path.join(rootTmp, "repos");
  const largeDir = path.join(rootTmp, "large-dir");
  const otelJsonl = path.join(rootTmp, "otel-spans.jsonl");

  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(appHome, { recursive: true });
  createFakeGh(binDir);

  const daemonEnv = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${binDir}:${process.env.PATH || ""}`,
    HERDR_KEEPD_STATE_DIR: stateDir,
    HERDR_CORE_SOCK: coreSock,
    HERDR_APP_HOME: appHome,
  };

  let mockCore = null;
  try {
    return await fn({
      rootTmp,
      stateDir,
      appHome,
      coreSock,
      reposDir,
      largeDir,
      otelJsonl,
      daemonEnv,
      startCore: async (opts) => {
        mockCore = await startMockCore(coreSock, opts);
        return mockCore;
      },
      startDaemon: async ({ enableOtel = false } = {}) => {
        const env = enableOtel
          ? { ...daemonEnv, HERDR_KEEPD_OTEL_JSONL: otelJsonl, HERDR_KEEPD_OTEL_FILTER: "herdr_keepd=debug" }
          : daemonEnv;
        await execFileAsync(DAEMON_BIN, ["serve", "--daemon"], { env });
        const wsPath = path.join(stateDir, "ws.json");
        const wsCfg = JSON.parse(await waitForFile(wsPath));
        return {
          wsCfg,
          wsPath,
          sockPath: path.join(stateDir, "daemon.sock"),
          pidPath: path.join(stateDir, "daemon.pid"),
          dbPath: path.join(stateDir, "state.db"),
        };
      },
      stopDaemon: async () => {
        await stopDaemonAndWait(daemonEnv, path.join(stateDir, "ws.json"), path.join(stateDir, "daemon.pid"));
      },
    });
  } finally {
    await stopDaemonAndWait(daemonEnv, path.join(stateDir, "ws.json"), path.join(stateDir, "daemon.pid"));
    try {
      await mockCore?.close();
    } catch {}
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

async function scenarioS1() {
  return runWithIsolatedDaemon("s1", async (ctx) => {
    const repos = createGitRepos(ctx.reposDir, 12, { dirtyHalf: true });
    const mockCore = await ctx.startCore({ coreId: "core-bench-s1", machines: [] });

    // First boot to create schema & seed DB, then restart with clean OTel log
    const boot1 = await ctx.startDaemon({ enableOtel: false });
    await ctx.stopDaemon();
    await seedPreloadedState(mockCore, boot1.dbPath, {
      numThreads: 40,
      numProjects: 12,
      numGit: 12,
      numPr: 12,
      repoDirs: repos,
    });

    const { wsCfg, sockPath, dbPath } = await ctx.startDaemon({ enableOtel: true });

    const wsClients = [];
    for (let i = 0; i < 20; i++) {
      const c = new BenchWsClient(wsCfg.url, wsCfg.token, `ws-${i}`);
      await c.connect();
      wsClients.push(c);
    }
    const unixPeers = [];
    for (let i = 0; i < 2; i++) {
      const p = new BenchUnixPeer(sockPath, `unix-peer-${i}`);
      await p.connect();
      unixPeers.push(p);
    }

    const totalStart = performance.now();
    const mutLatencies = [];

    // 5 concurrent writer clients send 150 mutations (30 each), 6 in flight each
    const writerPromises = [];
    for (let w = 0; w < 5; w++) {
      const client = wsClients[w];
      writerPromises.push(
        (async () => {
          for (let batch = 0; batch < 5; batch++) {
            const batchReqs = [];
            for (let j = 0; j < 6; j++) {
              const idx = w * 30 + batch * 6 + j;
              const tabId = `tab-seed-${String(idx % 40).padStart(3, "0")}`;
              const method = idx % 3 === 0 ? "session.pin" : idx % 3 === 1 ? "session.mark_seen" : "session.rename";
              const params =
                idx % 3 === 0
                  ? { tab_id: tabId, pinned: idx % 2 === 0 }
                  : idx % 3 === 1
                    ? { tab_id: tabId, seen_turn: idx + 1 }
                    : { tab_id: tabId, title: `Renamed-${idx}` };
              const p = client.request(method, params);
              batchReqs.push(
                p.then((r) => {
                  assert.equal(r.ok, true, `RPC ${method} failed: ${JSON.stringify(r.error)}`);
                  mutLatencies.push(r.dtMs);
                })
              );
            }
            await Promise.all(batchReqs);
          }
        })()
      );
    }

    // Wait for writers AND measure broadcast receipt on listener client #19 & unix peer #0
    await Promise.all(writerPromises);
    await sleep(300);
    const totalMs = performance.now() - totalStart;

    const wsEventCounts = wsClients.map((c) => c.events.length);
    const minWsEvents = Math.min(...wsEventCounts);
    const maxWsEvents = Math.max(...wsEventCounts);
    const unixEventCounts = unixPeers.map((p) => p.events.length);

    for (const c of wsClients) c.close();
    for (const p of unixPeers) p.close();
    await ctx.stopDaemon();

    const otel = analyzeSpansJsonl(ctx.otelJsonl);
    const sqlite = inspectSqlite(dbPath);
    return {
      name: "S1: Many Concurrent Connections + Fan-out (20 WS + 2 Unix peers, 150 mutations)",
      metrics: {
        total_wall_ms: Number(totalMs.toFixed(2)),
        throughput_rps: Number(((150 / totalMs) * 1000).toFixed(2)),
        mutation_latency_ms: summarizeNumbers(mutLatencies),
        ws_events_min: minWsEvents,
        ws_events_max: maxWsEvents,
        unix_events_counts: unixEventCounts,
        expected_min_events: 150,
      },
      sqlite,
      otel,
    };
  });
}

async function scenarioS2() {
  return runWithIsolatedDaemon("s2", async (ctx) => {
    const repos = createGitRepos(ctx.reposDir, 12, { dirtyHalf: true });
    createLargeFsFixture(ctx.largeDir, 1500, 120);
    const mockCore = await ctx.startCore({ coreId: "core-bench-s2", machines: [] });

    const boot1 = await ctx.startDaemon({ enableOtel: false });
    await ctx.stopDaemon();
    await seedPreloadedState(mockCore, boot1.dbPath, {
      numThreads: 60,
      numProjects: 20,
      numGit: 12,
      numPr: 12,
      withSnapshots: true,
      repoDirs: repos,
    });

    const { wsCfg, dbPath } = await ctx.startDaemon({ enableOtel: true });
    const client = new BenchWsClient(wsCfg.url, wsCfg.token, "single-burst");
    await client.connect();

    // Build 240 mixed realistic RPCs
    const jobs = [];
    for (let i = 0; i < 80; i++)
      jobs.push(["session.mark_seen", { tab_id: `tab-seed-${String(i % 60).padStart(3, "0")}`, seen_turn: 2 + i }]);
    for (let i = 0; i < 60; i++)
      jobs.push(["session.pin", { tab_id: `tab-seed-${String(i % 60).padStart(3, "0")}`, pinned: i % 2 === 0 }]);
    for (let i = 0; i < 30; i++)
      jobs.push(["session.rename", { tab_id: `tab-seed-${String(i % 60).padStart(3, "0")}`, title: `Burst-${i}` }]);
    for (let i = 0; i < 20; i++) jobs.push(["state.snapshot", {}]);
    for (let i = 0; i < 20; i++) jobs.push(["sync.since", { after_seq: Math.max(0, i * 3) }]);
    for (let i = 0; i < 15; i++)
      jobs.push(["fs.dirs", { path: ctx.largeDir, show_hidden: false, offset: 0, limit: 100, query: "" }]);
    for (let i = 0; i < 15; i++) jobs.push(["fs.diff", { cwd: repos[i % repos.length] }]);

    // Deterministic interleave
    const ordered = [];
    const buckets = [
      jobs.slice(0, 80),
      jobs.slice(80, 140),
      jobs.slice(140, 170),
      jobs.slice(170, 190),
      jobs.slice(190, 210),
      jobs.slice(210, 225),
      jobs.slice(225, 240),
    ];
    let idx = 0;
    while (ordered.length < jobs.length) {
      for (const b of buckets) {
        if (idx < b.length) ordered.push(b[idx]);
      }
      idx++;
    }

    const byMethod = {};
    const allLat = [];
    const totalStart = performance.now();
    // Bursty concurrency of 16 over single WS connection
    const conc = 16;
    let cursor = 0;
    async function worker() {
      while (cursor < ordered.length) {
        const [m, p] = ordered[cursor++];
        const r = await client.request(m, p);
        assert.equal(r.ok, true, `RPC ${m} failed: ${JSON.stringify(r.error)}`);
        allLat.push(r.dtMs);
        if (!byMethod[m]) byMethod[m] = [];
        byMethod[m].push(r.dtMs);
      }
    }
    await Promise.all(Array.from({ length: conc }, () => worker()));
    const totalMs = performance.now() - totalStart;

    client.close();
    await ctx.stopDaemon();

    const perMethodSummary = {};
    for (const [m, arr] of Object.entries(byMethod)) perMethodSummary[m] = summarizeNumbers(arr);

    return {
      name: "S2: Single Connection High Request Burst (240 mixed RPCs, concurrency 16)",
      metrics: {
        total_wall_ms: Number(totalMs.toFixed(2)),
        throughput_rps: Number(((ordered.length / totalMs) * 1000).toFixed(2)),
        overall_latency_ms: summarizeNumbers(allLat),
        by_method_ms: perMethodSummary,
      },
      sqlite: inspectSqlite(dbPath),
      otel: analyzeSpansJsonl(ctx.otelJsonl),
    };
  });
}

async function scenarioS3() {
  return runWithIsolatedDaemon("s3", async (ctx) => {
    const repos = createGitRepos(ctx.reposDir, 12, { branch: "feat/work", dirtyHalf: true });
    const spaces = [];
    const panes = [];
    const terminals = [];

    for (let r = 0; r < repos.length; r++) {
      const spId = `sp-s3-${r}`;
      const tabs = [];
      for (let t = 0; t < 5; t++) {
        const tabId = `tab-s3-${r}-${t}`;
        const { tab, pane, terminal } = coreTab({
          tabId,
          spaceId: spId,
          folder: repos[r],
          title: `Work ${r}-${t}`,
          agent: t % 2 === 0 ? "claude" : "codex",
          termId: `term://s3-${r}-${t}`,
          active: r === 0 && t === 0,
        });
        tabs.push(tab);
        panes.push(pane);
        terminals.push(terminal);
      }
      spaces.push({ id: spId, name: `Repo ${r}`, folder: repos[r], active: r === 0, tabs });
    }

    const mockCore = await ctx.startCore({ coreId: "core-bench-s3", spaces, panes, terminals });
    const { wsCfg, dbPath } = await ctx.startDaemon({ enableOtel: true });

    const clients = [];
    for (let i = 0; i < 5; i++) {
      const c = new BenchWsClient(wsCfg.url, wsCfg.token, `s3-ui-${i}`);
      await c.connect();
      clients.push(c);
    }

    // Wait for initial reconciler to populate all 60 tab-s3-* sessions in snapshot
    const readyDeadline = Date.now() + 10000;
    let s3Ready = false;
    while (Date.now() < readyDeadline) {
      const snapRes = await clients[0].request("state.snapshot", {});
      assert.equal(snapRes.ok, true, `state.snapshot failed: ${JSON.stringify(snapRes.error)}`);
      const localCoreId = snapRes.result?.local_core_id;
      const sessions =
        (localCoreId ? snapRes.result?.machines?.[localCoreId]?.sessions : null) || snapRes.result?.sessions || {};
      let loadedCount = 0;
      for (let r = 0; r < 12; r++) {
        for (let t = 0; t < 5; t++) {
          if (sessions[`tab-s3-${r}-${t}`]) loadedCount++;
        }
      }
      if (loadedCount === 60) {
        s3Ready = true;
        break;
      }
      await sleep(50);
    }
    assert.equal(s3Ready, true, "S3: timed out waiting for 60 seeded sessions in state.snapshot");

    const interactiveLat = [];
    const refreshLat = [];
    let stopLoad = false;

    const totalStart = performance.now();

    // Task A: 5 WS clients firing interactive RPCs every 25ms
    const uiLoop = Promise.all(
      clients.map(async (c, ci) => {
        let step = 0;
        while (!stopLoad) {
          const tid = `tab-s3-${(step + ci) % 12}-${step % 5}`;
          const method = step % 3 === 0 ? "session.mark_seen" : step % 3 === 1 ? "session.pin" : "sync.since";
          const params =
            method === "sync.since"
              ? { after_seq: 0 }
              : method === "session.pin"
                ? { tab_id: tid, pinned: step % 2 === 0 }
                : { tab_id: tid, seen_turn: step + 2 };
          const res = await c.request(method, params);
          assert.equal(res.ok, true, `S3 RPC ${method} failed: ${JSON.stringify(res.error)}`);
          interactiveLat.push(res.dtMs);
          step++;
          await sleep(25);
        }
      })
    );

    // Task B: Mock herdr-core emits 90 rapid terminal updates over ~3.6s
    const coreChurn = (async () => {
      for (let i = 0; i < 90; i++) {
        const r = i % 12;
        const t = Math.floor(i / 12) % 5;
        const addr = `term://s3-${r}-${t}`;
        const st = i % 3 === 0 ? "working" : "idle";
        mockCore.pushTerminalEvent({
          kind: "terminal",
          terminal: addr,
          status: st,
          turn: 2 + Math.floor(i / 12),
          title: `Work ${r}-${t} step ${i}`,
        });
        await sleep(38);
      }
    })();

    // Task C: 3 git.refresh passes on the 12 unchanged git repos (1st force=true, 2nd force=true, 3rd force=true simulating unchanged periodic/manual refreshes!)
    const gitChurn = (async () => {
      for (let pass = 0; pass < 3; pass++) {
        const r = await clients[0].request("git.refresh", { folders: repos, force: true });
        assert.equal(r.ok, true);
        refreshLat.push(r.dtMs);
        await sleep(250);
      }
    })();

    await Promise.all([coreChurn, gitChurn]);
    await sleep(300);
    stopLoad = true;
    await uiLoop;
    const totalMs = performance.now() - totalStart;

    for (const c of clients) c.close();
    await ctx.stopDaemon();

    return {
      name: "S3: Frequent State + Background Churn (12 git repos, 60 tabs, 90 core events, 3 git.refresh, 5 UI clients)",
      metrics: {
        total_wall_ms: Number(totalMs.toFixed(2)),
        interactive_rpc_count: interactiveLat.length,
        interactive_latency_ms: summarizeNumbers(interactiveLat),
        git_refresh_latency_ms: summarizeNumbers(refreshLat),
      },
      sqlite: inspectSqlite(dbPath),
      otel: analyzeSpansJsonl(ctx.otelJsonl),
    };
  });
}

async function scenarioS4() {
  return runWithIsolatedDaemon("s4", async (ctx) => {
    const repos = createGitRepos(ctx.reposDir, 15, { dirtyHalf: true });
    const mockCore = await ctx.startCore({ coreId: "core-bench-s4", machines: [] });

    const boot1 = await ctx.startDaemon({ enableOtel: false });
    await ctx.stopDaemon();
    await seedPreloadedState(mockCore, boot1.dbPath, {
      numThreads: 120,
      numProjects: 30,
      numGit: 30,
      numPr: 30,
      withSnapshots: true,
      numEvents: 250,
      repoDirs: repos,
    });

    const { wsCfg, dbPath } = await ctx.startDaemon({ enableOtel: true });
    const client = new BenchWsClient(wsCfg.url, wsCfg.token, "s4-snap");
    await client.connect();

    const seqSnapLat = [];
    let snapPayloadBytes = 0;
    for (let i = 0; i < 20; i++) {
      const r = await client.request("state.snapshot", {});
      assert.equal(r.ok, true);
      seqSnapLat.push(r.dtMs);
      snapPayloadBytes = r.bytes;
    }

    const concSnapLat = [];
    await Promise.all(
      Array.from({ length: 10 }, () =>
        client.request("state.snapshot", {}).then((r) => {
          assert.equal(r.ok, true);
          concSnapLat.push(r.dtMs);
        })
      )
    );

    const syncLat = [];
    for (let i = 0; i < 30; i++) {
      const r = await client.request("sync.since", { after_seq: i * 5 });
      assert.equal(r.ok, true);
      syncLat.push(r.dtMs);
    }

    client.close();
    await ctx.stopDaemon();

    return {
      name: "S4: Large Workspace Snapshot & Delta Catch-up (120 threads + snapshots, 30 projects, 250 events)",
      metrics: {
        snapshot_payload_bytes: snapPayloadBytes,
        snapshot_seq_ms: summarizeNumbers(seqSnapLat),
        snapshot_conc_10_ms: summarizeNumbers(concSnapLat),
        sync_since_ms: summarizeNumbers(syncLat),
      },
      sqlite: inspectSqlite(dbPath),
      otel: analyzeSpansJsonl(ctx.otelJsonl),
    };
  });
}

function renderMarkdownReport(report) {
  const lines = [];
  lines.push(`# herdr-keepd OpenTelemetry Performance Benchmark (${report.label})`);
  lines.push(`- Timestamp: ${report.timestamp}`);
  lines.push(`- Binary: \`${report.binary}\``);
  lines.push("");

  for (const sc of report.scenarios) {
    lines.push(`## ${sc.name}`);
    lines.push("### Workload & Client Metrics");
    lines.push("```json");
    lines.push(JSON.stringify(sc.metrics, null, 2));
    lines.push("```");
    lines.push("### SQLite & WAL Stats");
    lines.push("```json");
    lines.push(JSON.stringify(sc.sqlite, null, 2));
    lines.push("```");
    lines.push(
      `### OTel Span Breakdown (total_spans=${sc.otel.total_spans}, lock_wait_us p95=${sc.otel.lock_wait_us.p95}, max=${sc.otel.lock_wait_us.max}, lagged=${sc.otel.lagged_events})`
    );
    lines.push("");
    lines.push("| Span Name | Count | Total (ms) | Mean (us) | P95 (us) | P99 (us) | Max (us) | % Time |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    const entries = Object.entries(sc.otel.spans).slice(0, 20);
    for (const [k, s] of entries) {
      lines.push(
        `| \`${k}\` | ${s.count} | ${s.total_ms} | ${s.mean_us} | ${s.p95_us} | ${s.p99_us} | ${s.max_us} | ${s.pct_span_time}% |`
      );
    }
    if (Object.keys(sc.otel.append_event_by_kind).length > 0) {
      lines.push("");
      lines.push(`- \`store.append_event\` by kind: \`${JSON.stringify(sc.otel.append_event_by_kind)}\``);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  assert.ok(fs.existsSync(DAEMON_BIN), `Missing daemon binary: ${DAEMON_BIN}`);

  const runners = [
    ["s1", scenarioS1],
    ["s2", scenarioS2],
    ["s3", scenarioS3],
    ["s4", scenarioS4],
  ];

  const results = [];
  for (const [key, fn] of runners) {
    if (args.scenarios && !args.scenarios.has(key)) continue;
    console.error(`[bench:${args.label}] Running ${key}...`);
    const res = await fn();
    results.push(res);
    console.error(`[bench:${args.label}] Finished ${key}: total_spans=${res.otel.total_spans}`);
  }

  const report = {
    label: args.label,
    timestamp: new Date().toISOString(),
    binary: DAEMON_BIN,
    scenarios: results,
  };

  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  const md = renderMarkdownReport(report);
  if (args.md) {
    fs.mkdirSync(path.dirname(args.md), { recursive: true });
    fs.writeFileSync(args.md, `${md}\n`);
  }
  if (!args.out && !args.md) {
    console.log(md);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
