# herdr-keepd Wire Protocol & Versioning Contract

`herdr-keepd` separates UI presentation (`herdr-app` mods, layouts, and CLI tools) from persistent workspace state, SQLite storage, and background automation. All non-`herdr-core` client/server communication travels over a single persistent connection using versioned JSON frames.

## 1. Build-Time Schema Versioning

The single source of truth lives in `protocol/schema_version.json`:

- **Client build (`client.schema_version`)**: Every client build compiles in **one exact schema version** (`CLIENT_SCHEMA_VERSION`). Clients contain **zero backwards-compatibility branches**.
- **Server build (`server.min_schema_version ..= server.max_schema_version`)**: `server/build.rs` bakes the supported inclusive range `[SERVER_MIN_SCHEMA_VERSION, SERVER_MAX_SCHEMA_VERSION]` into the `herdr-keepd` binary at compile time (inspectable via `herdr-keepd version --json`).
- Internal server logic (`store.rs`, `hub.rs`, `workers/*`) operates strictly on canonical `domain::*` structs isolated from wire serialization by `trait WireCodec`.

## 2. Version-First Handshake State Machine

Every new connection MUST complete version negotiation before any RPC or event stream:

```text
Client / Peer                           herdr-keepd Server
   |                                             |
   |--- Frame 1: hello { token?, client } ------>|  (any non-hello frame -> handshake_required / 4408)
   |                                             |-- check token on TCP/WS (invalid -> unauthorized / 4403)
   |                                             |-- check client.schema_version vs [min, max]:
   |                                             |     * > max -> hello_error(server_too_old) + close 4400
   |                                             |     * < min -> hello_error(client_too_old) + close 4401
   |<-- welcome { negotiated_schema,             |  (server pins connection to WireCodec(v))
   |      server_schema_range, server_version,   |
   |      local_core_id, session,                |
   |      managed_by_app, capabilities } --------|
   |                                             |
   |  (client defensively checks server_schema_range.max >= CLIENT_SCHEMA_VERSION; otherwise closes)
   |                                             |
   |=== Paired RPC (req/res) + Push (event) ====>|
```

For daemon-to-daemon SSH pipes (`ssh <target> herdr-keepd connect`), peers exchange `peer_hello` / `peer_welcome` carrying both sides' `[min, max]` ranges and pick `min(local.max, remote.max)` when `max(local.min, remote.min) <= min(local.max, remote.max)` (`peer_version_incompatible` otherwise, isolated per peer).

## 3. Transports

1. **Herdr App <-> Local Hub (Preferred: Loopback TCP NDJSON with WebSocket Fallback)**: Both protocols share the same `127.0.0.1:<port>` listener advertised in `~/.local/state/herdr-keepd/<session>/ws.json` (`0600`). On accept, `herdr-keepd` calls `peek(1)` for up to 10s:
   - If the first byte is `{`, the stream is dispatched as **TCP NDJSON** (`handle_tcp_ndjson_conn`), bypassing GPUI's native WebSocket receive queue (`INCOMING_QUEUE_LIMIT = 8`) while reusing Frame 1 `hello.token` constant-time auth and the `hello`/`welcome`/`req`/`res`/`event` framing. TCP NDJSON sends server `{"type":"hb"}\n` keepalives every 12s and accepts client `{"type":"hb"}\n` frames.
   - Otherwise, it upgrades via WebSocket (`ws://127.0.0.1:<port>/ws`), where writes are capped at `WS_MAX_BATCH_FRAMES = 4` frames (or 256 KiB) per flush and bounded to at most 4 frames in any 60ms sliding window via per-frame timestamp accounting. Because GPUI's native `WebSocket` eagerly buffers incoming frames into a fixed 8-frame channel without TCP backpressure, sustained per-frame JS stalls slower than that pacing rate can still overflow its receive queue — which is why loopback TCP NDJSON (`net.connect`) is the primary transport on modern daemons.
   - If a client's TCP pre-welcome `hello` fails or closes before `welcome` (e.g. an older WebSocket-only daemon), `KeepClient` falls back automatically to `WebSocket` and caches TCP-unsupported `(url, token)` pairs for 60s (and caps WebSocket in-flight RPCs at 4).
   - `hello.replace_slot` (`true` on `KeepClient` with `subscribeEvents && clientKind === "herdr-app"` when `slot_id` is supplied) evicts any stale connection carrying the same `(client.kind, local_core_id, slot_id)` tuple on reconnect without disturbing distinct app instances. Because Herdr's `WebSocket.connect` blocks `Authorization` headers, the 256-bit hex token is always sent inside Frame 1 (`hello.token`).
2. **Local CLI / Hooks <-> Local Daemon**: `~/.local/state/herdr-keepd/<session>/daemon.sock` (`0600` Unix domain socket) on macOS and Linux, or Windows Named Pipe (`\\.\pipe\herdr-keepd-<user>-<session>`, generic `\\.\pipe\herdr-keepd-<session>`) on Windows, speaking the same NDJSON `hello`/`req`/`res`/`event` protocol (trusted local UID, no token needed).
3. **Local Hub <-> Remote Daemon**: `ssh -T -o BatchMode=yes <target> herdr-keepd connect` speaking NDJSON over stdin/stdout (0 open remote ports).
4. **QA-Only UI Bridge (`#[cfg(any(debug_assertions, feature = "ui-bridge"))]`, included in debug builds or with `--features ui-bridge` and excluded from `--release`)**: When enabled via `--ui-bridge` or `HERDR_KEEP_UI_BRIDGE=1`, dev/QA mods installed with `--qa-bridge` connect through `KeepClient` (loopback TCP NDJSON with WebSocket fallback) using `client.kind: "ui-bridge"`, register per-instance trees (`ui_register`/`ui_state`/`ui_event`), and serve `ui.instances`, `ui.snapshot`, `ui.query`, `ui.act`, `ui.wait_settle`, and `ui.events` RPCs (SSH `peer` connections are rejected from `ui.*` calls).

## 4. Schema v3: First-Class Session State SSOT

`v3` (`server.min_schema_version = 3`, `server.max_schema_version = 3`, `client.schema_version = 3`) performs a clean cutover replacing `v1`/`v2` codecs, `ThreadRecord`/`LiveUpdated`/`liveViews`, and `thread.*` RPCs with the unified **`Session`** aggregate:

1. **Unified Session Aggregate (`SessionAggregate` / `SessionView`)**:
   - Server-owned projection `sessions: Record<tabId, SessionView>` on `MachineStateSnapshot`, updated atomically via `session.upserted` / `session.removed` push events and `sync.since` deltas (`upsert_session` / `remove_session`).
   - First-class lifecycle & attention state: orthogonal `shelf` (`active | pinned | snoozed | settled | archived`), `residency` (`live | unloaded`), `activity`, `wake` (`WakeOrigin::TimerExpired | WakeOrigin::Escalated`, preserving `TimerExpired` across `blocked`/`failed` masks), `primaryAttention`, `children`, and `guards`.
   - Agent CLI log identifiers are named **`AgentTranscript`** (`transcriptId`, `transcriptFile`, `transcriptFileExists`, `pendingTranscriptId`) on `SessionSnapshot`, reserving `Session` exclusively for the workspace tab/thread aggregate.
   - `SessionView.parked` is optional and nullable. A parked session stays `unloaded` with its shelf unchanged and may have no host tab. Its placement is `{ at, tab: { name, named, index, settled, settledAt, changedAt }, space: { id, name, named, folder, machine, index, removed } }`. Both indices are one-based and include other parked entries. `at`, `settledAt`, and `changedAt` use epoch milliseconds; `settledAt`, `changedAt`, and `machine` may be null. `spaceId` remains `parked.space.id`. `removed` indicates that parking removed the empty space. When the host already shows the tab, use that tab rather than adding another row.
2. **Session, Handoff & Peer RPCs**:
   - Session lifecycle: `session.pin`, `session.settle` (`keep_children` / `kill_children`), `session.kill_child`, `session.detach_child`, `session.reattach_child`, `session.snooze`, `session.wake`, `session.dismiss_woke`, `session.await_children`, `session.mark_unread`, `session.mark_seen`, `session.rename`, `session.archive`, `session.delete`, `session.unload`, `session.ack_dormant_pane`, `session.open`, `session.resume`.
   - `session.open { tab_id, ...target }` restores a parked tab in its original space without starting a terminal or changing its shelf, wake, or unread state. It routes like `session.resume` and returns `{ seq, session, restored }`. If the tab already exists, it clears any parked placement and returns `restored: false`. The RPC uses `session_deleted`, `not_found`, and `core_disconnected` for deleted, missing, and disconnected sessions.
   - `session.report_focus { tab_id, recent_tab_ids }` reports the local focused tab (`null` if none). Herdr has no tab navigation history, so the app sends `recent_tab_ids: []`. The RPC returns `{}` and is advertised as a welcome capability. The daemon waits for the first report and keeps the last report across restarts. It leaves the reported focused tab and any tab listed in the core document's `recent` history open. Other eligible tabs can park after the unload grace passes from both unload and the last time the app reported that focus left the tab.
   - Client handoff RPCs: `session.handoff.preflight`, `session.handoff.start`, `session.handoff.cancel`, `session.handoff.retry`, `session.handoff.status`, `session.handoff.dismiss_banner`.
   - Peer-internal handoff & peer sync RPCs: `handoff.peer.probe`, `handoff.peer.capture`, `handoff.peer.prepare_stream`, `handoff.peer.stage_chunk`, `handoff.peer.materialize`, `handoff.peer.activate`, `handoff.peer.finalize_source`, `handoff.peer.rollback`, `peer.refresh`.
3. **Fleet Common Settings (`uhlc` LWW + Per-Machine Layering)**:
   - `settings.update` and `settings.reset_machine` accept an optional `scope` (`"fleet"` or `"machine"`). Fleet-scoped writes/tombstones replicate `FLEET_SYNCED_KEYS` (18 automation, storage, base path, snooze, and handoff keys out of the 22 `SYNCED_SETTINGS_KEYS`) via `settings.sync_fleet { entries }` using `uhlc` HLC timestamps (`(NTP64, ID)`) and reject peer drift exceeding 1 hour.
   - `MachineStateSnapshot` includes optional `fleet_settings` and sparse `settings_overrides` maps; effective per-machine settings layer `defaults -> fleet_settings -> machine_settings`.
   - A machine override of a Fleet key exists only while it differs from what the machine inherits (Fleet Common, else the default). The daemon drops overrides that equal the inherited value after every machine write, Fleet write, Fleet reset, and peer merge, and once at startup. A `worktreeCleanup` override holds only the fields that differ and layers over the inherited rule field by field.
4. `server/src/protocol/v3.rs` implements `WireCodec` for schema `3` (`protocol/v3.schema.json`), `protocol/session_semantics.json` defines shared semantics, and `protocol/session_transitions.golden.json` holds cross-language golden cases.

## 5. Layout-Agnostic SDK (`src/keep_client.ts`)

Any Herdr layout, third-party mod, or Bun CLI can talk to `herdr-keepd` using `KeepClient`:

```ts
import { KeepClient } from "./keep_client.ts";

const client = new KeepClient({ clientKind: "herdr-app", clientName: "custom-layout" });
client.onStatus((st) => console.log(st.status, st.errorCode));
client.onEvent((ev) => { /* session.upserted / session.removed / state.patch / handoff.updated / peer.status / git_pr.updated */ });
await client.connect();
const snap = await client.getSnapshot();
```
