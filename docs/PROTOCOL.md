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
   - `welcome.local_core_id` holds for the whole connection. When the local Core comes back with another id (for example after its state was removed), the daemon closes the `herdr-app` connections that receive events, as it does for peers. The client reconnects, sees the new id and reads the full `state.snapshot`, not a delta. A Core restart that keeps the id closes nothing.
2. **Local CLI / Hooks <-> Local Daemon**: `~/.local/state/herdr-keepd/<session>/daemon.sock` (`0600` Unix domain socket) on macOS and Linux, or Windows Named Pipe (`\\.\pipe\herdr-keepd-<user>-<session>`, generic `\\.\pipe\herdr-keepd-<session>`) on Windows, speaking the same NDJSON `hello`/`req`/`res`/`event` protocol (trusted local UID, no token needed).
3. **Local Hub <-> Remote Daemon**: `ssh -T -o BatchMode=yes <target> herdr-keepd connect` speaking NDJSON over stdin/stdout (0 open remote ports).
4. **QA-Only UI Bridge (`#[cfg(any(debug_assertions, feature = "ui-bridge"))]`, included in debug builds or with `--features ui-bridge` and excluded from `--release`)**: When enabled via `--ui-bridge` or `HERDR_KEEP_UI_BRIDGE=1`, dev/QA mods installed with `--qa-bridge` connect through `KeepClient` (loopback TCP NDJSON with WebSocket fallback) using `client.kind: "ui-bridge"`, register per-instance trees (`ui_register`/`ui_state`/`ui_event`), and serve `ui.instances`, `ui.snapshot`, `ui.query`, `ui.act`, `ui.wait_settle`, and `ui.events` RPCs (SSH `peer` connections are rejected from `ui.*` calls).

## 4. Schema v3: First-Class Session State SSOT

`v3` (`server.min_schema_version = 3`, `server.max_schema_version = 3`, `client.schema_version = 3`) performs a clean cutover replacing `v1`/`v2` codecs, `ThreadRecord`/`LiveUpdated`/`liveViews`, and `thread.*` RPCs with the unified **`Session`** aggregate:

1. **Unified Session Aggregate (`SessionAggregate` / `SessionView`)**:
   - Server-owned projection `sessions: Record<tabId, SessionView>` on `MachineStateSnapshot`, updated atomically via `session.upserted` / `session.removed` push events and `sync.since` deltas (`upsert_session` / `remove_session`).
   - Live-only view changes (for example a child's status) are pushed without a `seq` and never appear in the `sync.since` event list. The delta therefore also carries every current view in `sessions`, which replaces what the reader held. After an SSH peer catch-up the hub publishes the differences to its own clients as `session.upserted` without a `seq`. If a session appeared or disappeared without an event in that list, it publishes the peer's whole state as one `state.snapshot` instead. A client's own `sync.since` delta covers its own daemon only: the client then reads `state.snapshot` for all machines, because it missed what the hub published about the peers meanwhile. A peer that this answer does not contain has not been loaded by the hub yet, and the client keeps what it holds.
   - A state read and the live events around it arrive in no fixed order. `(revision, liveEpoch)` orders the views of a session: the hub and the clients ignore an event or RPC reply whose view is lower than the one they hold. `liveEpoch` starts from the daemon's clock in milliseconds, so it keeps rising across restarts. A value below `1e12` is from an older daemon, which counts from zero at every start: clients then compare `revision` only, and the hub compares it only within one connection. Creating and deleting a session always has a `seq`, so a `session.removed` without one is not applied, and a view without one cannot bring a deleted session back.
   - First-class lifecycle & attention state: orthogonal `shelf` (`active | pinned | snoozed | settled | archived`), `residency` (`live | unloaded`), `activity`, `wake` (`WakeOrigin::TimerExpired | WakeOrigin::Escalated`, preserving `TimerExpired` across `blocked`/`failed` masks), `primaryAttention`, `children`, and `guards`.
   - A sub-agent in `children.items` / `recentFailedChildren` can run on another machine than its thread. Its `address` tells: bare on the thread's machine, `machine/id` elsewhere, in the names of the thread's own Core. Only such a child has a `coreId`, which identifies the machine on every Core, and a `machine` that repeats the name. A daemon that relays a peer's view sets its own name for the peer on the other children only. `session.kill_child` and `session.detach_child` go to the thread's daemon and take the `address` that it sent. A client maps a peer's child to one of its own machines only by `coreId`; without a match the machine is unknown there, as another Core's name can belong to a different machine.
   - Agent CLI log identifiers are named **`AgentTranscript`** (`transcriptId`, `transcriptFile`, `transcriptFileExists`, `pendingTranscriptId`) on `SessionSnapshot`, reserving `Session` exclusively for the workspace tab/thread aggregate.
2. **Session, Handoff & Peer RPCs**:
   - Session lifecycle: `session.pin`, `session.settle` (`keep_children` / `kill_children`), `session.kill_child`, `session.detach_child`, `session.reattach_child`, `session.snooze`, `session.wake`, `session.dismiss_woke`, `session.await_children`, `session.mark_unread`, `session.mark_seen`, `session.rename`, `session.archive`, `session.delete`, `session.unload`, `session.ack_dormant_pane`, `session.in_front`, `session.resume`.
   - `session.in_front { tab_id }` says that the user has the thread in front of an active window. The app sends it when that begins, when a terminal is added to the tab, and then every 15 minutes. The daemon that owns the thread decides: only an active thread with a live shell pane starts its idle window (`sidebarAutoSettleAfterDays`) again, at most every 30 minutes. `lastActivityAt`, `updatedAt` and the unread state stay. The answer is `{ renewed }`. A daemon that knows the request lists the capability `session-in-front`, and the app sends it to no other. A peer without it answers `unknown_method`, which the app ignores: its threads settle as before.
   - `session.reattach_child { tab_id }` moves one terminal, the detached child the tab shows (`detachedTerminal`), back under its parent. Other panes keep the tab and its session, without the title, transcript and activity that came from the child (a title set by the user stays); without any, both are removed (`session.removed`), and a later detach that opens the same tab id starts a new session.
   - Client handoff RPCs: `session.handoff.preflight`, `session.handoff.start`, `session.handoff.cancel`, `session.handoff.retry`, `session.handoff.status`, `session.handoff.dismiss_banner`.
   - `active_handoffs` lists the handoffs that the machine's own daemon runs, and the failed ones that are still open. A failed handoff ends (`cancelled`, sent as `handoff.updated`) when a later handoff of the same thread starts, or when the thread moved, was archived or was deleted. Until then it stays, so that clients can offer `session.handoff.retry`. The state of a peer source counts only while that peer is connected, and a failure that has, or may have, left a copy on its target ends only by a `retry` that settles the copy. `retry` refuses with `already_moved` when the thread has moved since. `start` refuses with `already_activated` or `target_rollback_unconfirmed` while a failed handoff has, or may have, left a copy on its target. A target that is only offline keeps `target_rollback_unconfirmed`. When the user has removed it from Core's machines, `start` and `retry` go on: Keep cannot reach that copy any more. A failure of an older daemon has only the names of its machines, and names can change. There every listed machine except the source must first confirm that it has no copy, and a peer source is known only once a connected peer shows the thread. If the machine is added again, a copy there is a thread of its own, which nobody removes.
   - `session.handoff.cancel`, `session.handoff.retry` and `session.handoff.status` go to the daemon that runs the handoff: name it with `machine` or `target_core`, or leave both out for the connected daemon. Machine names in a transfer (`srcMachine`, `targetMachine`) are those of the daemon that runs it, and tab ids of adopted terminals (`adopt:tb:`) repeat across machines, so find the source thread by `srcCoreId`. It is missing for a thread of that daemon's own machine, and in transfers of older daemons. The hub refuses a `retry` for a peer whose `peer_welcome` does not list the capability `peer-handoffs` (`peer_version_incompatible`): such a daemon keeps the failure open after its retry, and a second one would copy the thread again.
   - A moved thread names the other machine by Core id: `handoffLineage.toCoreId` (with `toTabId`) on the source, `handoffBanner.fromCoreId` on the target. Show your own name for that Core. `toMachine` and `fromMachine` are names of the machine that has the thread, and older daemons stored names of the daemon that ran the handoff (`local`), without a Core id. The id of a moved thread is random, so then the machine that has `toTabId` is the target.
   - `handoff.updated` has no `seq`, so `sync.since` does not replay it. A full snapshot of a machine lists all its open handoffs, and leaves `active_handoffs` out when there is none: one that is missing has ended. The `sync.since` delta always carries the list, for daemons that catch up over SSH. The hub relays a peer's `handoff.updated` with `machine` and keeps its copy of the list current; it announces this with the capability `peer-handoffs`. Without it, only the peer's own answer (`state.snapshot { machine }`) tells that a peer's handoff has ended.
   - Peer-internal handoff & peer sync RPCs: `handoff.peer.probe`, `handoff.peer.capture`, `handoff.peer.prepare_stream`, `handoff.peer.stage_chunk`, `handoff.peer.materialize`, `handoff.peer.activate`, `handoff.peer.finalize_source`, `handoff.peer.rollback`, `peer.refresh`.
   - `workspace.prepare_thread` accepts optional `expected_branch` and `expected_repo` when a client attaches to a checkout it picked from an earlier `fs.branches` answer. The daemon then checks, under the worktree lock, that `folder` is the root of a checkout, belongs to the same repository as the folder `expected_repo` (skipped when that folder is no repository any more), and has `expected_branch` (a short local name) checked out now. Otherwise it fails with `worktree_changed` and prepares nothing. A successful answer repeats the branch as `verifiedBranch`. A daemon or relaying hub without these fields ignores them and omits `verifiedBranch`, so a client that sent `expected_branch` must not start the thread without it.
3. **Fleet Common Settings (`uhlc` LWW + Per-Machine Layering)**:
   - `settings.update` and `settings.reset_machine` accept an optional `scope` (`"fleet"` or `"machine"`). Fleet-scoped writes/tombstones replicate `FLEET_SYNCED_KEYS` (18 automation, storage, base path, snooze, and handoff keys out of the 22 `SYNCED_SETTINGS_KEYS`) via `settings.sync_fleet { entries }` using `uhlc` HLC timestamps (`(NTP64, ID)`) and reject peer drift exceeding 1 hour.
   - `MachineStateSnapshot` includes optional `fleet_settings` and sparse `settings_overrides` maps; effective per-machine settings layer `defaults -> fleet_settings -> machine_settings`.
   - A machine override of a Fleet key exists only while it differs from what the machine inherits (Fleet Common, else the default). The daemon drops overrides that equal the inherited value after every machine write, Fleet write, Fleet reset, and peer merge, and once at startup. A `worktreeCleanup` override holds only the fields that differ and layers over the inherited rule field by field.
4. `server/src/protocol/v3.rs` implements `WireCodec` for schema `3` (`protocol/v3.schema.json`), `protocol/session_semantics.json` defines shared semantics, and `protocol/session_transitions.golden.json` holds cross-language golden cases. `protocol/session_list.golden.json` holds the thread and project order that the desktop sidebar and the Android app share.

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
