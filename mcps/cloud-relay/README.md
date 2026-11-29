# `@codex-toolkit/cloud-relay`

Multi-cloud hot-swappable persistent relay channel for cross-machine agent collaboration (`communication-core`) and clean P2L (Peer-to-Logical-Entity) messaging.

## Core Architecture

1. **Unified P2L Addressing & Clean Payloads**:
   - Every machine (`M_*`), conversation, logical group/board (`L_*`), external webhook stream, and human client (`P_*`) is addressed by a permanent identifier ("phone number") with optional per-entity PIN verification.
   - Routing, sender identity, recipient fan-out, and reply references travel in structured binary frames—keeping message bodies 100% clean plain text with zero legacy chat headers or `[CQ:...]` escaping limits.
2. **Zero-Chat-Sync Multi-Cloud Array & Automatic Hot-Swap**:
   - Cloud nodes (`cat-relay-server`, pure-Rust static binary, `< 10 MiB` idle RSS) store a bounded 7-day `ChaCha20-Poly1305` AEAD-encrypted envelope sliding window (`redb`) with zero plaintext chat bodies on disk.
   - Nodes do **not** replicate chat history to each other; clients connect to all `ACTIVE` nodes simultaneously, score RTT/bandwidth via EWMA, route short frames to the lowest-RTT node and large bundles to high-bandwidth nodes, and fail over across clouds with the original `msg_id` / `dedupe_key` on socket drop.
   - Only the signed `< 50 KiB` `ClusterManifest` (monotonic `epoch` + tombstones) gossips across nodes and clients. Issuing `replace-node` or `drain-node` transitions the retiring node through `ACTIVE -> DRAINING -> IDLE`, automatically handing off unsettled encrypted envelopes/states/bundles to remaining active nodes before marking itself `IDLE` for safe power-off.
3. **Client-Side 7-Day Ring Store & Bidirectional Anti-Entropy Backfill**:
   - Each machine maintains a bounded local `node:sqlite` ring buffer (`relay-ring.sqlite`).
   - On connect or reconnect, 6-hour bucket 32-byte XOR fingerprints (plus state-track XOR digests and outbound peer catch-up) reconcile differences in both directions—healing wiped or newly added cloud nodes from connected machines while enforcing tombstone-first purge so deleted messages or dissolved boards never resurrect.
4. **Native 5-Stage Delivery State Track (`0x12 STATE_TRACK_UPDATE`)**:
   - Monotonic state progression (`1: CLOUD_STORED -> 2: MACHINE_RECEIVED -> 3: CORE_INGESTED -> 4: HOST_DELIVERED -> 5: PROCESSED(processing|done|failed)`) replaces receipt chat messages and heals slow host injection races (`> 150ms`).
5. **Streaming `PURE-DATA-V2` File Bundles & Public Webhook Ingress**:
   - Multi-file attachments stream over certificate-pinned TLS 1.3 in `64 KiB` adaptive `LZ4`/raw chunks (`0x20..0x25`) into transient cloud spools with resume offsets, end-to-end SHA-256 verification, and immediate physical spool deletion upon receiver ACK (bounded by TTL fallback).
   - Single-port TLS 1.3 demultiplexes native `CRLY\x01` binary streams alongside HMAC-authenticated `GET /healthz` and `POST /hook/<token>` (`origin_kind = "external_event"`), silently dropping unauthenticated or plaintext scanners.

---

## Directory Layout

- `relay-server/` — Pure-Rust (`rustls` + `redb` + `chacha20poly1305` + `lz4_flex`) static server (`cat-relay-server`).
- `src/protocol.mjs` & `src/crypto.mjs` — Binary wire framing, AEAD encryption, PIN/HMAC derivation, and canonical manifest signing.
- `src/pure-data-bundle.mjs` — Streaming `PURE-DATA-V2` packer/extractor (with `V1` compatibility).
- `src/ring-store.mjs` & `src/range-sync.mjs` — Bounded `node:sqlite` WAL ring store and 6-hour XOR range reconciliation.
- `src/node-connection.mjs` & `src/relay-pool.mjs` — Proxy-bypassing certificate-pinned TLS 1.3 client and multi-cloud smart pool.
- `src/core-relay-transport.mjs` — Zero-intrusion `RelayTransport` adapter for `communication-core` (`RemoteCoreDispatcher` & `BoardSyncCoordinator`).
- `src/app-gateway.mjs` — Local localhost-only HTTP + WebSocket gateway for desktop/mobile companion apps (`docs/APP_GATEWAY_CONTRACT.md`).
- `src/cli.mjs` — Zero-`.ps1` pure Node 24 operational CLI.
- `docs/WIRE_CONTRACT.md` & `docs/APP_GATEWAY_CONTRACT.md` — Normative wire and gateway specifications.

---

## Building `cat-relay-server`

```bash
cd relay-server

# Native release build
cargo build --release

# Zero-dependency static Linux x86_64 binary (cross-compiled via rust-lld)
cargo build --release --target x86_64-unknown-linux-musl
```

### Deploying a Cloud Node (`systemd`)

```bash
# Print or initialize P-256 ECDSA self-signed TLS certificate SHA-256 fingerprint
/opt/cloud-relay/cat-relay-server \
  --node-id cloud-node-1 \
  --data-dir /var/lib/cloud-relay \
  --public-endpoint <PUBLIC_IP>:<PORT>:high \
  --print-fingerprint

# Run service
/opt/cloud-relay/cat-relay-server \
  --node-id cloud-node-1 \
  --listen 0.0.0.0:<PORT> \
  --public-endpoint <PUBLIC_IP>:<PORT>:high \
  --data-dir /var/lib/cloud-relay \
  --cluster-secret-file /etc/cloud-relay/secret.key \
  --priority 120 \
  --max-disk-mb 2048 \
  --ttl-days 7
```

---

## Wiring into `communication-core` (Cross-Machine Setup)

```js
import { CloudRelayPool, CloudRelayTransport } from "@codex-toolkit/cloud-relay";

const pool = new CloudRelayPool({
  clusterSecret: profile.cluster_secret,
  peerId: `M_${localMachineId}`,
  machineId: localMachineId,
  subscribedEntities: [`M_${localMachineId}`],
  ringStorePath: "/path/to/private/relay-ring.sqlite",
  initialManifest: profile.manifest,
});
await pool.start();

const transport = new CloudRelayTransport({
  pool,
  ownsPool: true,
  localMachineId,
  peers: [
    {
      machine_id: remoteMachineId,
      peer_id: `M_${remoteMachineId}`,
      sender_account: `M_${remoteMachineId}`,
      relay_key: "cloud-array-v1",
      group_id: "L_pair_machines",
      route_generation: 1,
    },
  ],
});

// After starting `startLiveFromConfig({ ..., relay: { transport, peers } })`:
transport.bindLiveService(liveService);
```

---

## CLI Operations (Hot-Swap & Inspection)

```bash
# Inspect cluster nodes, epoch, and storage metrics
node src/cli.mjs status --config /path/to/private/cluster-connection.json

# Add a new cloud server into the active array
node src/cli.mjs add-node \
  --config /path/to/private/cluster-connection.json \
  --node-id cloud-node-3 \
  --endpoint <NEW_PUBLIC_IP>:<PORT>:high \
  --cert-sha256 <64_HEX_SHA256>

# Automatic hot-swap: drain unread items from old node to new node and transition old node to IDLE
node src/cli.mjs replace-node \
  --config /path/to/private/cluster-connection.json \
  --old-node-id cloud-node-1 \
  --node-id cloud-node-3 \
  --endpoint <NEW_PUBLIC_IP>:<PORT>:high \
  --cert-sha256 <64_HEX_SHA256>

# Standalone scale-down: drain unread items to remaining active nodes and retire old node to IDLE
node src/cli.mjs drain-node \
  --config /path/to/private/cluster-connection.json \
  --old-node-id cloud-node-2
```

### Windows Restricted ExecutionPolicy Compatibility

All client, transport, and CLI entrypoints are pure Node.js 24+ native ESM (`node:sqlite`, `node:tls`, `node:crypto`) with zero npm runtime dependencies and zero `.ps1` wrapper requirements—invoke directly via `node.exe src/cli.mjs ...` on hosts with `ExecutionPolicy = Restricted`.

---

## Verification

```bash
npm run check
npm test
cd relay-server && cargo test -j 1
```
