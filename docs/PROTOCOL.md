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
   |                                             |-- check token on WS (invalid -> unauthorized / 4403)
   |                                             |-- check client.schema_version vs [min, max]:
   |                                             |     * > max -> hello_error(server_too_old) + close 4400
   |                                             |     * < min -> hello_error(client_too_old) + close 4401
   |<-- welcome { negotiated_schema, range } ----|  (server pins connection to WireCodec(v))
   |                                             |
   |  (client defensively checks range.max >= CLIENT_SCHEMA_VERSION; otherwise closes)
   |                                             |
   |=== Paired RPC (req/res) + Push (event) ====>|
```

For daemon-to-daemon SSH pipes (`ssh <target> herdr-keepd connect`), peers exchange `peer_hello` / `peer_welcome` carrying both sides' `[min, max]` ranges and pick `min(local.max, remote.max)` when `max(local.min, remote.min) <= min(local.max, remote.max)` (`peer_version_incompatible` otherwise, isolated per peer).

## 3. Transports

1. **Herdr App <-> Local Hub**: `ws://127.0.0.1:<port>/ws`. Port and per-boot 256-bit hex token are discovered from `~/.local/state/herdr-keepd/<session>/ws.json` (`0600`). Because Herdr's `WebSocket.connect` blocks `Authorization` headers, the token is sent inside Frame 1 (`hello.token`).
2. **Local CLI / Hooks <-> Local Daemon**: `~/.local/state/herdr-keepd/<session>/daemon.sock` (`0600` Unix domain socket) speaking the same NDJSON `hello`/`req`/`res`/`event` protocol (trusted local UID, no token needed).
3. **Local Hub <-> Remote Daemon**: `ssh -T -o BatchMode=yes <target> herdr-keepd connect` speaking NDJSON over stdin/stdout (0 open remote ports).

## 4. Evolving the Protocol (v1 -> v2)

1. Implement `server/src/protocol/v2.rs` (`impl WireCodec`) mapping v2 frames to `domain::*` while preserving `v1.rs` unchanged.
2. Bump `protocol/schema_version.json`:
   - Set `server.max_schema_version = 2` (keeping `min_schema_version = 1` while older clients remain supported).
   - Set `client.schema_version = 2` for newly built clients.
3. Rebuild `herdr-keepd` and sync `src/keep_schema_version.js` via `scripts/install.py`.
4. To retire v1 later, bump `server.min_schema_version = 2` and drop `v1.rs`.

## 5. Layout-Agnostic SDK (`src/keep_client.js`)

Any Herdr layout, third-party mod, or Node/Bun CLI can talk to `herdr-keepd` using `KeepClient`:

```js
import { KeepClient } from "./keep_client.js";

const client = new KeepClient({ clientKind: "herdr-app", clientName: "custom-layout" });
client.onStatus((st) => console.log(st.status, st.errorCode));
client.onEvent((ev) => { /* state.patch / peer.status / git_pr.updated */ });
await client.connect();
const snap = await client.getSnapshot();
```
