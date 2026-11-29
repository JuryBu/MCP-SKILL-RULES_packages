import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import {
  BUCKET_MS,
  BUNDLE_CHUNK_BYTES,
  DELIVERY_STAGES,
  FRAME_TYPES,
  NODE_STATES,
  ORIGIN_KINDS,
  PROTOCOL_VERSION,
  PURE_DATA_MAGIC_V1,
  WIRE_PREFACE,
  ZERO_XOR_HEX,
  WireFrameDecoder,
  decodeHybridFramePayload,
  decodeJsonFramePayload,
  encodeHybridFrame,
  encodeJsonFrame,
  encodeWireFrame,
  shouldAdvanceStateTrack,
} from "../src/protocol.mjs";
import {
  canonicalManifestBody,
  computeAuthHmac,
  computeHealthAuthToken,
  computeItemDigestBytes,
  computeManifestHmac,
  computeStateDigestBytes,
  decryptRelayPayload,
  deriveAccessPinToken,
  deriveEntityAeadKey,
  derivePinVerifierHash,
  encryptRelayPayload,
  lz4CompressPrependSize,
  lz4DecompressSizePrepended,
  sha256Hex,
  signClusterManifest,
  verifyAccessToken,
  verifyAuthHmac,
  verifyClusterManifest,
  xorDigestInto,
} from "../src/crypto.mjs";
import {
  checkSafeBundleFileName,
  extractPureDataBundle,
  packPureDataBundle,
  sameFile,
} from "../src/pure-data-bundle.mjs";
import { RelayRingStore, computeBucketId } from "../src/ring-store.mjs";
import { CloudNodeConnection } from "../src/node-connection.mjs";
import { CloudRelayPool } from "../src/relay-pool.mjs";
import { LocalAppGateway, decodeWsFrames } from "../src/app-gateway.mjs";
import { runCli } from "../src/cli.mjs";

// ---------------------------------------------------------------------------
// Zero-dependency pure-Node P-256 ECDSA self-signed X.509 v3 cert generator
// ---------------------------------------------------------------------------
function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derInteger(buf) {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  let trimmed = buf.subarray(start);
  if (trimmed[0] & 0x80) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  }
  return derTag(0x02, trimmed);
}

function generateSelfSignedCert(commonName = "127.0.0.1") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  // OID 1.2.840.10045.4.3.2 = ecdsa-with-SHA256
  const ecdsaSha256Alg = derTag(0x30, [
    Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]),
  ]);
  // Name: CN=<commonName>
  const cnOid = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
  const nameDer = derTag(0x30, [
    derTag(0x31, [
      derTag(0x30, [cnOid, derTag(0x0c, Buffer.from(commonName, "utf8"))]),
    ]),
  ]);
  const versionV3 = derTag(0xa0, [derTag(0x02, Buffer.from([0x02]))]);
  const serial = derInteger(crypto.randomBytes(8));
  const validity = derTag(0x30, [
    derTag(0x17, Buffer.from("250101000000Z", "ascii")),
    derTag(0x17, Buffer.from("350101000000Z", "ascii")),
  ]);

  const tbs = derTag(0x30, [
    versionV3,
    serial,
    ecdsaSha256Alg,
    nameDer,
    validity,
    nameDer,
    spkiDer,
  ]);

  const sig = crypto.sign("sha256", tbs, privateKey);
  const sigBitString = derTag(0x03, [Buffer.from([0x00]), sig]);
  const certDer = derTag(0x30, [tbs, ecdsaSha256Alg, sigBitString]);
  const b64 = certDer.toString("base64").match(/.{1,64}/g).join("\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return {
    keyPem,
    certPem,
    certDer,
    certSha256: sha256Hex(certDer),
  };
}

// ---------------------------------------------------------------------------
// WIRE_CONTRACT.md compliant in-process TLS mock cloud relay node
// ---------------------------------------------------------------------------
class MockCloudNode {
  constructor({
    nodeId,
    clusterSecret,
    highBandwidth = false,
    priority = 100,
    freeBytes = 10 * 1024 * 1024 * 1024,
    artificialDelayMs = 0,
    state = NODE_STATES.ACTIVE,
  }) {
    this.nodeId = nodeId;
    this.clusterSecret = clusterSecret;
    this.highBandwidth = highBandwidth;
    this.priority = priority;
    this.freeBytes = freeBytes;
    this.artificialDelayMs = artificialDelayMs;
    this.state = state;
    this.cert = generateSelfSignedCert(nodeId);
    this.manifest = null;
    this.port = 0;

    this.envelopes = new Map(); // msg_id -> env
    this.dedupeIndex = new Map(); // `${from_peer}|${dedupe_key}` -> msg_id
    this.states = new Map(); // `${msg_id}|${reporter_peer}` -> state
    this.tombstones = new Map(); // `${kind}|${target_id}` -> record
    this.bundles = new Map(); // bundle_id -> { sha256, totalBytes, data, expectedReceivers: Set, releasedBy: Set }
    this.pendingUploads = new Map(); // bundle_id -> { chunks: Map, ... }
    this.webhooks = new Map();

    this.nodeSeq = 0;
    this.receivedBackfills = [];
    this.adminHistory = [];
    this.rejectNextEnvelopeCode = null;
    this.dropConnectionOnNextEnvelope = false;

    this.server = null;
    this.clients = new Set();
    this.sockets = new Set();
    this.timers = new Set();
  }

  get descriptor() {
    return {
      node_id: this.nodeId,
      endpoints: [{ host: "127.0.0.1", port: this.port, high_bandwidth: this.highBandwidth }],
      cert_sha256: this.cert.certSha256,
      state: this.state,
      priority: this.priority,
    };
  }

  async start() {
    this.server = tls.createServer(
      {
        key: this.cert.keyPem,
        cert: this.cert.certPem,
      },
      (socket) => this.#onTlsConnection(socket)
    );
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        this.port = this.server.address().port;
        resolve();
      });
    });
    return this.port;
  }

  setManifest(manifest) {
    this.manifest = manifest;
  }

  broadcastTopology(manifest) {
    this.manifest = manifest;
    const nodeEntry = manifest.nodes?.find((n) => n.node_id === this.nodeId);
    if (nodeEntry) this.state = nodeEntry.state;
    const frame = encodeJsonFrame(FRAME_TYPES.TOPOLOGY_UPDATE, manifest);
    for (const c of this.clients) {
      if (c.authenticated && !c.socket.destroyed) c.socket.write(frame);
    }
  }

  broadcastDrain(notice) {
    this.state = notice.node_state ?? NODE_STATES.DRAINING;
    const frame = encodeJsonFrame(FRAME_TYPES.DRAIN_NOTICE, notice);
    for (const c of this.clients) {
      if (c.authenticated && !c.socket.destroyed) c.socket.write(frame);
    }
  }

  seedEnvelope(env) {
    this.envelopes.set(env.msg_id, { ...env, node_id: this.nodeId, node_seq: ++this.nodeSeq });
    this.dedupeIndex.set(`${env.from_peer}|${env.dedupe_key}`, env.msg_id);
  }

  seedState(st) {
    this.states.set(`${st.msg_id}|${st.reporter_peer}`, st);
  }

  wipeStorage() {
    this.envelopes.clear();
    this.dedupeIndex.clear();
    this.states.clear();
    this.tombstones.clear();
    this.receivedBackfills = [];
  }

  #schedule(fn, delayMs) {
    if (delayMs <= 0) {
      fn();
      return;
    }
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, delayMs);
    this.timers.add(t);
  }

  #onTlsConnection(socket) {
    this.sockets.add(socket);
    const client = {
      socket,
      prefaceBuf: Buffer.alloc(0),
      prefaceOk: false,
      challenge: crypto.randomBytes(16).toString("hex"),
      authenticated: false,
      peerId: null,
      subscribedEntities: new Set(),
      accessTokens: {},
      decoder: new WireFrameDecoder(),
    };
    this.clients.add(client);

    socket.once("close", () => {
      this.sockets.delete(socket);
      this.clients.delete(client);
    });
    socket.on("error", () => {});

    socket.on("data", (chunk) => {
      if (!client.prefaceOk) {
        client.prefaceBuf = Buffer.concat([client.prefaceBuf, chunk]);
        if (client.prefaceBuf.length < 5) return;
        const head = client.prefaceBuf.subarray(0, 5);
        const rest = client.prefaceBuf.subarray(5);
        if (!head.equals(WIRE_PREFACE)) {
          socket.destroy();
          return;
        }
        client.prefaceOk = true;
        client.prefaceBuf = Buffer.alloc(0);
        socket.write(
          encodeJsonFrame(FRAME_TYPES.SERVER_HELLO, {
            protocol: PROTOCOL_VERSION,
            node_id: this.nodeId,
            node_state: this.state,
            cert_sha256: this.cert.certSha256,
            epoch: this.manifest?.epoch ?? 1,
            server_time_ms: Date.now(),
            challenge: client.challenge,
          })
        );
        if (rest.length > 0) this.#processFrames(client, rest);
        return;
      }
      this.#processFrames(client, chunk);
    });
  }

  #processFrames(client, chunk) {
    const frames = client.decoder.push(chunk);
    for (const frame of frames) {
      this.#handleFrame(client, frame);
    }
  }

  #isTombstoned(msgId, targetEntity) {
    return (
      this.tombstones.has(`message|${msgId}`) ||
      this.tombstones.has(`entity|${targetEntity}`)
    );
  }

  #mergeTombstones(list) {
    for (const t of list ?? []) {
      if (!t?.kind || !t?.target_id) continue;
      this.tombstones.set(`${t.kind}|${t.target_id}`, t);
      if (t.kind === "message") {
        this.envelopes.delete(t.target_id);
      } else if (t.kind === "entity") {
        for (const [id, env] of [...this.envelopes.entries()]) {
          if (env.target_entity === t.target_id) this.envelopes.delete(id);
        }
      }
    }
  }

  #handleFrame(client, { frameType, payload }) {
    const sock = client.socket;
    if (frameType === FRAME_TYPES.BUNDLE_CHUNK) {
      const { header, data } = decodeHybridFramePayload(payload);
      const up = this.pendingUploads.get(header.bundle_id);
      if (up) up.chunks.set(header.offset, Buffer.from(data));
      return;
    }

    const msg = decodeJsonFramePayload(payload);

    if (!client.authenticated) {
      if (frameType !== FRAME_TYPES.CLIENT_AUTH) {
        sock.destroy();
        return;
      }
      const okHmac = verifyAuthHmac(
        this.clusterSecret,
        {
          challenge: client.challenge,
          peer_id: msg.peer_id,
          machine_id: msg.machine_id,
          role: msg.role,
          timestamp_ms: msg.timestamp_ms,
        },
        msg.hmac
      );
      if (!okHmac || Math.abs(Date.now() - Number(msg.timestamp_ms)) > 300_000) {
        sock.write(encodeJsonFrame(FRAME_TYPES.ERROR_FRAME, { code: "AUTH_FAILED", message: "Bad HMAC" }));
        sock.destroy();
        return;
      }
      client.authenticated = true;
      client.peerId = msg.peer_id;
      client.subscribedEntities = new Set(msg.subscribed_entities ?? []);
      client.accessTokens = msg.access_tokens ?? {};
      sock.write(
        encodeJsonFrame(FRAME_TYPES.AUTH_OK, {
          ok: true,
          node_id: this.nodeId,
          node_state: this.state,
          epoch: this.manifest?.epoch ?? 1,
          manifest: this.manifest,
          server_time_ms: Date.now(),
        })
      );
      return;
    }

    const respond = (fn) => this.#schedule(() => {
      if (!sock.destroyed) fn();
    }, this.artificialDelayMs);

    switch (frameType) {
      case FRAME_TYPES.PING: {
        respond(() => {
          sock.write(
            encodeJsonFrame(FRAME_TYPES.PONG, {
              seq: msg.seq,
              client_ts_ms: msg.client_ts_ms,
              server_ts_ms: Date.now(),
              node_state: this.state,
              free_bytes: this.freeBytes,
            })
          );
        });
        break;
      }
      case FRAME_TYPES.RELAY_ENVELOPE: {
        if (this.dropConnectionOnNextEnvelope) {
          this.dropConnectionOnNextEnvelope = false;
          sock.destroy();
          return;
        }
        respond(() => {
          if (this.rejectNextEnvelopeCode && !msg.backfill && !msg.drain_handoff) {
            const code = this.rejectNextEnvelopeCode;
            this.rejectNextEnvelopeCode = null;
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
                req_id: msg.req_id,
                msg_id: msg.msg_id,
                dedupe_key: msg.dedupe_key,
                status: "REJECTED",
                node_id: this.nodeId,
                stored_at_ms: Date.now(),
                error_code: code,
                error_message: `Rejected: ${code}`,
              })
            );
            return;
          }

          if (this.state !== NODE_STATES.ACTIVE && !msg.backfill && !msg.drain_handoff) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
                req_id: msg.req_id,
                msg_id: msg.msg_id,
                dedupe_key: msg.dedupe_key,
                status: "REJECTED",
                node_id: this.nodeId,
                stored_at_ms: Date.now(),
                error_code: "NODE_DRAINING",
                error_message: "Node is draining",
              })
            );
            return;
          }

          const entityMeta = this.manifest?.entities?.[msg.target_entity];
          if (entityMeta?.pin_verifier_hash) {
            const token = msg.access_token ?? client.accessTokens[msg.target_entity];
            if (!verifyAccessToken(token, entityMeta.pin_verifier_hash)) {
              sock.write(
                encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
                  req_id: msg.req_id,
                  msg_id: msg.msg_id,
                  dedupe_key: msg.dedupe_key,
                  status: "REJECTED",
                  node_id: this.nodeId,
                  stored_at_ms: Date.now(),
                  error_code: "ACCESS_PIN_REQUIRED",
                  error_message: "Invalid access token",
                })
              );
              return;
            }
          }

          if (this.#isTombstoned(msg.msg_id, msg.target_entity)) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
                req_id: msg.req_id,
                msg_id: msg.msg_id,
                dedupe_key: msg.dedupe_key,
                status: "DUPLICATE",
                node_id: this.nodeId,
                stored_at_ms: Date.now(),
              })
            );
            return;
          }

          const dKey = `${msg.from_peer}|${msg.dedupe_key}`;
          if (this.envelopes.has(msg.msg_id) || this.dedupeIndex.has(dKey)) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
                req_id: msg.req_id,
                msg_id: msg.msg_id,
                dedupe_key: msg.dedupe_key,
                status: "DUPLICATE",
                node_id: this.nodeId,
                node_seq: this.envelopes.get(msg.msg_id)?.node_seq ?? 0,
                stored_at_ms: Date.now(),
              })
            );
            return;
          }

          const stored = { ...msg, node_id: this.nodeId, node_seq: ++this.nodeSeq };
          this.envelopes.set(stored.msg_id, stored);
          this.dedupeIndex.set(dKey, stored.msg_id);
          if (stored.backfill) this.receivedBackfills.push(stored.msg_id);

          sock.write(
            encodeJsonFrame(FRAME_TYPES.ENVELOPE_ACK, {
              req_id: msg.req_id,
              msg_id: stored.msg_id,
              dedupe_key: stored.dedupe_key,
              status: "CLOUD_STORED",
              node_id: this.nodeId,
              node_seq: stored.node_seq,
              stored_at_ms: Date.now(),
            })
          );

          // Fan out to subscribed peers (skip backfill fanout to sender).
          const pushFrame = encodeJsonFrame(FRAME_TYPES.RELAY_ENVELOPE, stored);
          for (const peer of this.clients) {
            if (!peer.authenticated || peer.socket.destroyed) continue;
            if (peer === client) continue;
            if (peer.subscribedEntities.has(stored.target_entity) || peer.peerId === stored.target_entity) {
              peer.socket.write(pushFrame);
            }
          }
        });
        break;
      }
      case FRAME_TYPES.STATE_TRACK_UPDATE: {
        const key = `${msg.msg_id}|${msg.reporter_peer}`;
        const cur = this.states.get(key) ?? null;
        if (shouldAdvanceStateTrack(cur, msg)) {
          this.states.set(key, msg);
          const pushFrame = encodeJsonFrame(FRAME_TYPES.STATE_TRACK_UPDATE, msg);
          for (const peer of this.clients) {
            if (!peer.authenticated || peer.socket.destroyed || peer === client) continue;
            if (
              peer.peerId === msg.from_peer ||
              peer.peerId === msg.target_entity ||
              peer.subscribedEntities.has(msg.target_entity) ||
              peer.subscribedEntities.has(msg.from_peer)
            ) {
              peer.socket.write(pushFrame);
            }
          }
        }
        break;
      }
      case FRAME_TYPES.RANGE_SYNC_REQ: {
        respond(() => {
          if (msg.phase === "summary") {
            this.#mergeTombstones(msg.tombstones ?? []);
            const entities = Array.isArray(msg.entities) && msg.entities.length > 0 ? new Set(msg.entities) : null;

            const serverBuckets = new Map(); // bucketId -> { ids: [], xorBuf }
            const totalXor = Buffer.alloc(32, 0);
            const stateXor = Buffer.alloc(32, 0);
            const matchedMsgIds = new Set();
            let totalCount = 0;

            for (const env of this.envelopes.values()) {
              if (this.#isTombstoned(env.msg_id, env.target_entity)) continue;
              if (entities && !entities.has(env.target_entity)) continue;
              matchedMsgIds.add(env.msg_id);
              const bid = computeBucketId(env.created_at_ms);
              let b = serverBuckets.get(bid);
              if (!b) {
                b = { ids: [], xorBuf: Buffer.alloc(32, 0) };
                serverBuckets.set(bid, b);
              }
              const dig = computeItemDigestBytes(env.msg_id, env.plain_sha256);
              b.ids.push(env.msg_id);
              xorDigestInto(b.xorBuf, dig);
              xorDigestInto(totalXor, dig);
              totalCount += 1;
            }

            const matchedStates = [];
            for (const st of this.states.values()) {
              if (matchedMsgIds.has(st.msg_id)) {
                matchedStates.push(st);
                xorDigestInto(stateXor, computeStateDigestBytes(st));
              }
            }

            const totalXorHex = totalCount > 0 ? totalXor.toString("hex") : ZERO_XOR_HEX;
            const serverStateXorHex = matchedStates.length > 0 ? stateXor.toString("hex") : ZERO_XOR_HEX;
            const clientStateXorHex = msg.state_xor_hex ?? ZERO_XOR_HEX;
            const stateInSync = serverStateXorHex === clientStateXorHex;
            const serverTombstones = [...this.tombstones.values()];

            if (totalCount === msg.total_count && totalXorHex === msg.total_xor_hex) {
              sock.write(
                encodeJsonFrame(FRAME_TYPES.RANGE_SYNC_RES, {
                  req_id: msg.req_id,
                  phase: "done",
                  in_sync: true,
                  state_in_sync: stateInSync,
                  server_state_xor_hex: serverStateXorHex,
                  tombstones: serverTombstones,
                  envelopes: [],
                  state_updates: stateInSync ? [] : matchedStates,
                  need_msg_ids: [],
                })
              );
              return;
            }

            const clientBuckets = new Map((msg.buckets ?? []).map((b) => [Number(b.bucket_id), b]));
            const allBucketIds = new Set([...serverBuckets.keys(), ...clientBuckets.keys()]);
            const diffBuckets = {};
            for (const bid of allBucketIds) {
              const sb = serverBuckets.get(bid);
              const cb = clientBuckets.get(bid);
              const sCount = sb ? sb.ids.length : 0;
              const sXor = sb && sCount > 0 ? sb.xorBuf.toString("hex") : ZERO_XOR_HEX;
              const cCount = cb ? cb.count : 0;
              const cXor = cb ? cb.xor_hex : ZERO_XOR_HEX;
              if (sCount !== cCount || sXor !== cXor) {
                diffBuckets[String(bid)] = sb ? [...sb.ids] : [];
              }
            }

            sock.write(
              encodeJsonFrame(FRAME_TYPES.RANGE_SYNC_RES, {
                req_id: msg.req_id,
                phase: "diff",
                in_sync: false,
                state_in_sync: stateInSync,
                server_state_xor_hex: serverStateXorHex,
                tombstones: serverTombstones,
                state_updates: stateInSync ? [] : matchedStates,
                diff_buckets: diffBuckets,
              })
            );
          } else if (msg.phase === "fetch") {
            const envelopes = (msg.want_msg_ids ?? [])
              .map((id) => this.envelopes.get(id))
              .filter(Boolean);
            const wantedStates = new Set(msg.want_states_for ?? msg.want_msg_ids ?? []);
            const stateUpdates = [...this.states.values()].filter((s) => wantedStates.has(s.msg_id));
            sock.write(
              encodeJsonFrame(FRAME_TYPES.RANGE_SYNC_RES, {
                req_id: msg.req_id,
                phase: "fetch",
                in_sync: false,
                envelopes,
                state_updates: stateUpdates,
              })
            );
          }
        });
        break;
      }
      case FRAME_TYPES.BUNDLE_UPLOAD_INIT: {
        respond(() => {
          if (this.bundles.has(msg.bundle_id)) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
                req_id: msg.req_id,
                bundle_id: msg.bundle_id,
                status: "ALREADY_EXISTS",
              })
            );
            return;
          }
          this.pendingUploads.set(msg.bundle_id, {
            bundleId: msg.bundle_id,
            bundleSha256: msg.bundle_sha256,
            totalBytes: msg.total_bytes,
            expectedReceivers: new Set(msg.expected_receivers ?? []),
            chunks: new Map(),
          });
          sock.write(
            encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
              req_id: msg.req_id,
              bundle_id: msg.bundle_id,
              status: "READY_TO_STREAM",
            })
          );
        });
        break;
      }
      case FRAME_TYPES.BUNDLE_COMPLETE: {
        respond(() => {
          const up = this.pendingUploads.get(msg.bundle_id);
          if (!up) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ERROR_FRAME, {
                req_id: msg.req_id,
                code: "BUNDLE_NOT_FOUND",
                message: "No pending upload",
              })
            );
            return;
          }
          const offsets = [...up.chunks.keys()].sort((a, b) => a - b);
          const assembled = Buffer.concat(offsets.map((o) => up.chunks.get(o)));
          this.pendingUploads.delete(msg.bundle_id);
          const actualSha = sha256Hex(assembled);
          if (assembled.length !== up.totalBytes || actualSha !== up.bundleSha256) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ERROR_FRAME, {
                req_id: msg.req_id,
                code: "BUNDLE_HASH_MISMATCH",
                message: "Uploaded bundle checksum mismatch",
              })
            );
            return;
          }
          this.bundles.set(msg.bundle_id, {
            sha256: actualSha,
            totalBytes: assembled.length,
            data: assembled,
            expectedReceivers: up.expectedReceivers,
            releasedBy: new Set(),
          });
          sock.write(
            encodeJsonFrame(FRAME_TYPES.BUNDLE_COMPLETE, {
              req_id: msg.req_id,
              bundle_id: msg.bundle_id,
              status: "STORED",
              bundle_sha256: actualSha,
            })
          );
        });
        break;
      }
      case FRAME_TYPES.BUNDLE_DOWNLOAD_REQ: {
        respond(() => {
          const b = this.bundles.get(msg.bundle_id);
          if (!b) {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ERROR_FRAME, {
                req_id: msg.req_id,
                code: "BUNDLE_NOT_FOUND",
                message: `Bundle ${msg.bundle_id} not found`,
              })
            );
            return;
          }
          let off = Number(msg.offset ?? 0);
          while (off < b.totalBytes) {
            const end = Math.min(off + BUNDLE_CHUNK_BYTES, b.totalBytes);
            const slice = b.data.subarray(off, end);
            const eof = end >= b.totalBytes;
            sock.write(
              encodeHybridFrame(
                FRAME_TYPES.BUNDLE_DOWNLOAD_RES,
                {
                  req_id: msg.req_id,
                  bundle_id: msg.bundle_id,
                  offset: off,
                  total_bytes: b.totalBytes,
                  eof,
                },
                slice
              )
            );
            off = end;
          }
        });
        break;
      }
      case FRAME_TYPES.BUNDLE_RELEASE_ACK: {
        const b = this.bundles.get(msg.bundle_id);
        if (b) {
          b.releasedBy.add(msg.receiver_peer);
          const allDone = b.expectedReceivers.size === 0 ||
            [...b.expectedReceivers].every((r) => b.releasedBy.has(r));
          if (allDone) {
            this.bundles.delete(msg.bundle_id);
          }
        }
        break;
      }
      case FRAME_TYPES.ADMIN_CONTROL: {
        this.adminHistory.push(msg);
        respond(() => {
          const action = msg.action;
          if (action === "inspect_status") {
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: {
                  node_id: this.nodeId,
                  state: this.state,
                  epoch: this.manifest?.epoch ?? 1,
                  stored_messages: this.envelopes.size,
                  stored_bundles: this.bundles.size,
                  connected_peers: [...this.clients].filter((c) => c.authenticated).map((c) => c.peerId),
                },
              })
            );
            return;
          }
          if (action === "add_node") {
            const newNode = msg.node ?? msg.params?.node;
            const nextNodes = [
              ...(this.manifest?.nodes ?? []).filter((n) => n.node_id !== newNode.node_id),
              newNode,
            ];
            const nextManifest = signClusterManifest(this.clusterSecret, {
              ...this.manifest,
              epoch: (this.manifest?.epoch ?? 1) + 1,
              updated_at_ms: Date.now(),
              nodes: nextNodes,
            });
            this.broadcastTopology(nextManifest);
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: { epoch: nextManifest.epoch, added: newNode.node_id },
                manifest: nextManifest,
              })
            );
            return;
          }
          if (action === "replace_node") {
            const oldId = msg.old_node_id ?? msg.params?.old_node_id;
            const newNode = msg.new_node ?? msg.params?.new_node;
            const nextNodes = [
              ...(this.manifest?.nodes ?? []).map((n) =>
                n.node_id === oldId ? { ...n, state: NODE_STATES.IDLE } : n
              ).filter((n) => n.node_id !== newNode.node_id),
              { ...newNode, state: NODE_STATES.ACTIVE },
            ];
            const nextManifest = signClusterManifest(this.clusterSecret, {
              ...this.manifest,
              epoch: (this.manifest?.epoch ?? 1) + 2,
              updated_at_ms: Date.now(),
              nodes: nextNodes,
            });
            this.broadcastTopology(nextManifest);
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: { old_node_id: oldId, new_node_id: newNode.node_id, epoch: nextManifest.epoch },
                manifest: nextManifest,
              })
            );
            return;
          }
          if (action === "drain_node") {
            const oldId = msg.old_node_id ?? msg.params?.old_node_id;
            const nextNodes = (this.manifest?.nodes ?? []).map((n) =>
              n.node_id === oldId ? { ...n, state: NODE_STATES.IDLE } : n
            );
            const nextManifest = signClusterManifest(this.clusterSecret, {
              ...this.manifest,
              epoch: (this.manifest?.epoch ?? 1) + 2,
              updated_at_ms: Date.now(),
              nodes: nextNodes,
            });
            this.broadcastTopology(nextManifest);
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: { old_node_id: oldId, epoch: nextManifest.epoch },
                manifest: nextManifest,
              })
            );
            return;
          }
          if (action === "sync_manifest") {
            const incoming = msg.manifest ?? msg.params?.manifest;
            if (incoming && verifyClusterManifest(this.clusterSecret, incoming) && incoming.epoch > (this.manifest?.epoch ?? 0)) {
              this.broadcastTopology(incoming);
            }
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: { epoch: this.manifest?.epoch ?? 0 },
              })
            );
            return;
          }
          if (action === "register_webhook") {
            const hookToken = msg.hook_token ?? msg.params?.hook_token;
            const targetEntity = msg.target_entity ?? msg.params?.target_entity;
            this.webhooks.set(hookToken, { targetEntity, githubSecret: msg.github_secret ?? null });
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: { hook_token: hookToken, target_entity: targetEntity },
              })
            );
            return;
          }
          if (action === "add_tombstone") {
            const kind = msg.kind ?? msg.params?.kind;
            const targetId = msg.target_id ?? msg.params?.target_id;
            this.#mergeTombstones([{ kind, target_id: targetId, deleted_at_ms: Date.now() }]);
            sock.write(
              encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
                req_id: msg.req_id,
                ok: true,
                action,
                result: { kind, target_id: targetId },
              })
            );
            return;
          }
          sock.write(
            encodeJsonFrame(FRAME_TYPES.ADMIN_RESULT, {
              req_id: msg.req_id,
              ok: false,
              action,
              error_code: "UNKNOWN_ACTION",
              error_message: `Unsupported action: ${action}`,
            })
          );
        });
        break;
      }
      default:
        break;
    }
  }

  async close() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    const waitSockets = [...this.sockets].map((s) => {
      if (s.destroyed) return Promise.resolve();
      return new Promise((resolve) => {
        const fb = setTimeout(resolve, 150);
        s.once("close", () => {
          clearTimeout(fb);
          resolve();
        });
        s.destroy();
      });
    });
    await Promise.allSettled(waitSockets);
    this.sockets.clear();
    this.clients.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency RFC 6455 WebSocket test client
// ---------------------------------------------------------------------------
function encodeMaskedClientWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

async function connectTestWebSocket({ host, port, pathWithQuery }) {
  return await new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString("base64");
    const socket = net.connect({ host, port });
    let handshakeDone = false;
    let headerBuf = Buffer.alloc(0);
    const decoderState = { buffer: Buffer.alloc(0) };
    const queue = [];
    const waiters = [];

    const pushFrame = (frame) => {
      if (waiters.length > 0) {
        const w = waiters.shift();
        w.resolve(frame);
      } else {
        queue.push(frame);
      }
    };

    const failAll = (err) => {
      while (waiters.length > 0) {
        waiters.shift().reject(err);
      }
    };

    socket.once("error", (err) => {
      if (!handshakeDone) reject(err);
      else failAll(err);
    });

    socket.once("connect", () => {
      socket.write(
        `GET ${pathWithQuery} HTTP/1.1\r\n` +
        `Host: ${host}:${port}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n"
      );
    });

    socket.on("data", (chunk) => {
      if (!handshakeDone) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = headerBuf.subarray(0, idx).toString("utf8");
        const rest = headerBuf.subarray(idx + 4);
        if (!headerText.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          reject(new Error(`WS handshake rejected: ${headerText.split("\r\n")[0]}`));
          return;
        }
        handshakeDone = true;
        if (rest.length > 0) {
          for (const f of decodeWsFrames(decoderState, rest)) pushFrame(f);
        }
        resolve({
          sendJson(obj) {
            socket.write(encodeMaskedClientWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
          },
          sendPing(buf) {
            socket.write(encodeMaskedClientWsFrame(0x9, buf));
          },
          nextFrame(timeoutMs = 3_000) {
            if (queue.length > 0) return Promise.resolve(queue.shift());
            return new Promise((res, rej) => {
              const t = setTimeout(() => {
                const i = waiters.findIndex((w) => w.resolve === wrappedResolve);
                if (i !== -1) waiters.splice(i, 1);
                rej(new Error("Timed out waiting for WS frame"));
              }, timeoutMs);
              const wrappedResolve = (v) => {
                clearTimeout(t);
                res(v);
              };
              const wrappedReject = (e) => {
                clearTimeout(t);
                rej(e);
              };
              waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
            });
          },
          async close() {
            if (socket.destroyed) return;
            try {
              socket.write(encodeMaskedClientWsFrame(0x8, Buffer.alloc(0)));
            } catch {
              // ignore
            }
            await new Promise((res) => {
              const t = setTimeout(res, 150);
              socket.once("close", () => {
                clearTimeout(t);
                res();
              });
              socket.destroy();
            });
          },
        });
        return;
      }
      for (const f of decodeWsFrames(decoderState, chunk)) pushFrame(f);
    });
  });
}

async function waitForCondition(predicate, timeoutMs = 4_000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

// ===========================================================================
// TEST 1: Wire framing, hybrid payloads, and 5-stage monotonic state rules
// ===========================================================================
test("protocol: wire framing fragmentation, hybrid payload, and 5-stage partial order", () => {
  const f1 = encodeJsonFrame(FRAME_TYPES.PING, { seq: 1, client_ts_ms: 100 });
  const rawBin = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const f2 = encodeHybridFrame(FRAME_TYPES.BUNDLE_CHUNK, { bundle_id: "b1", offset: 64 }, rawBin);
  const combined = Buffer.concat([f1, f2]);

  const decoder = new WireFrameDecoder();
  const decoded = [];
  for (let i = 0; i < combined.length; i++) {
    decoded.push(...decoder.push(combined.subarray(i, i + 1)));
  }
  assert.equal(decoded.length, 2);
  assert.equal(decoder.bufferedBytes, 0);
  assert.deepEqual(decodeJsonFramePayload(decoded[0].payload), { seq: 1, client_ts_ms: 100 });
  const hybrid = decodeHybridFramePayload(decoded[1].payload);
  assert.deepEqual(hybrid.header, { bundle_id: "b1", offset: 64 });
  assert.ok(hybrid.data.equals(rawBin));

  // Monotonic 5-stage state order rules
  assert.equal(shouldAdvanceStateTrack(null, { stage: 1, ack_seq: 1 }), true);
  assert.equal(shouldAdvanceStateTrack({ stage: 2, ack_seq: 1 }, { stage: 1, ack_seq: 9 }), false);
  assert.equal(shouldAdvanceStateTrack({ stage: 2, ack_seq: 1 }, { stage: 2, ack_seq: 1 }), false);
  assert.equal(shouldAdvanceStateTrack({ stage: 2, ack_seq: 1 }, { stage: 2, ack_seq: 2 }), true);
  assert.equal(
    shouldAdvanceStateTrack({ stage: 5, ack_seq: 1, result: "done" }, { stage: 5, ack_seq: 2, result: "processing" }),
    false
  );
  assert.equal(
    shouldAdvanceStateTrack({ stage: 5, ack_seq: 1, result: "processing" }, { stage: 5, ack_seq: 2, result: "done" }),
    true
  );

  // Oversized frame rejection
  const fakeBad = Buffer.alloc(5);
  fakeBad.writeUInt8(FRAME_TYPES.PING, 0);
  fakeBad.writeUInt32BE(32 * 1024 * 1024, 1);
  assert.throws(() => new WireFrameDecoder().push(fakeBad), RangeError);
  assert.ok(encodeWireFrame(FRAME_TYPES.PING, Buffer.from("{}")).length === 7);
});

// ===========================================================================
// TEST 2: Crypto primitives, HMACs, Manifest canonicalization, AEAD & LZ4
// ===========================================================================
test("crypto: AUTH HMAC, PIN verifier, canonical Manifest HMAC, ChaCha20-Poly1305 AEAD, LZ4 & deflate", () => {
  const secret = "cat-cluster-secret-2026-test";

  // Auth HMAC
  const authParams = {
    challenge: "ch_abc123",
    peer_id: "M_dev",
    machine_id: "development",
    role: "machine",
    timestamp_ms: 1795934400000,
  };
  const authHmac = computeAuthHmac(secret, authParams);
  assert.equal(authHmac.length, 64);
  assert.equal(verifyAuthHmac(secret, authParams, authHmac), true);
  assert.equal(verifyAuthHmac(secret, { ...authParams, role: "admin" }, authHmac), false);
  assert.equal(computeHealthAuthToken(secret).length, 64);

  // PIN token & verifier
  const token = deriveAccessPinToken("L_secret_room", "my-pin-999");
  const verifier = derivePinVerifierHash(token);
  assert.equal(verifyAccessToken(token, verifier), true);
  assert.equal(verifyAccessToken(deriveAccessPinToken("L_secret_room", "wrong"), verifier), false);

  // Canonical Manifest HMAC invariance under node/tombstone/key ordering
  const manifestA = {
    epoch: 7,
    updated_at_ms: 1795934400000,
    nodes: [
      { priority: 100, node_id: "n2", state: "ACTIVE", cert_sha256: "b".repeat(64), endpoints: [] },
      { node_id: "n1", priority: 200, state: "DRAINING", cert_sha256: "a".repeat(64), endpoints: [] },
    ],
    entities: { L_b: { pin_verifier_hash: null }, L_a: { pin_verifier_hash: verifier } },
    tombstones: [
      { kind: "message", target_id: "m2", deleted_at_ms: 200 },
      { kind: "entity", target_id: "e1", deleted_at_ms: 100 },
    ],
  };
  const manifestB = {
    epoch: 7,
    updated_at_ms: 1795934499999,
    nodes: [manifestA.nodes[1], manifestA.nodes[0]],
    entities: { L_a: { pin_verifier_hash: verifier }, L_b: { pin_verifier_hash: null } },
    tombstones: [manifestA.tombstones[1], manifestA.tombstones[0]],
  };
  assert.equal(canonicalManifestBody(manifestA), canonicalManifestBody(manifestB));
  const signed = signClusterManifest(secret, manifestA);
  assert.equal(verifyClusterManifest(secret, signed), true);
  assert.equal(computeManifestHmac(secret, 7, manifestB), signed.signature_hmac);
  assert.equal(verifyClusterManifest(secret, { ...signed, epoch: 8 }), false);

  // Pure-JS LZ4 round-trip covering empty, short, RLE overlap, long matches, random, and >64KiB
  const emptyLz4 = lz4CompressPrependSize(Buffer.alloc(0));
  assert.ok(emptyLz4.equals(Buffer.from([0, 0, 0, 0])));
  assert.equal(lz4DecompressSizePrepended(emptyLz4).length, 0);

  const lz4Cases = [
    Buffer.from("a"),
    Buffer.from("hello world"),
    Buffer.from("A".repeat(4096)), // offset = 1 RLE overlap + extended match len > 255
    Buffer.from("AB".repeat(2000)), // offset = 2 RLE overlap
    Buffer.from("CAT1234".repeat(1500)), // offset = 7 overlap
    crypto.randomBytes(4096), // incompressible random literals > 255
    Buffer.concat([
      Buffer.from("header-prefix-0123456789".repeat(400)),
      crypto.randomBytes(70_000),
      Buffer.from("header-prefix-0123456789".repeat(400)),
    ]),
  ];
  for (const sample of lz4Cases) {
    const compressed = lz4CompressPrependSize(sample);
    assert.equal(compressed.readUInt32LE(0), sample.length);
    const restored = lz4DecompressSizePrepended(compressed);
    assert.ok(restored.equals(sample), `LZ4 roundtrip mismatch for length ${sample.length}`);
  }
  // Confirm high compression ratio on repetitive payload
  assert.ok(lz4CompressPrependSize(Buffer.from("CAT-RELAY-".repeat(1000))).length < 100);
  // Bomb protection & corruption rejection
  const bomb = Buffer.alloc(8);
  bomb.writeUInt32LE(500 * 1024 * 1024, 0);
  assert.throws(() => lz4DecompressSizePrepended(bomb, 1024), { code: "LZ4_OUTPUT_TOO_LARGE" });
  assert.throws(() => lz4DecompressSizePrepended(Buffer.from([5, 0, 0, 0, 0x50, 1, 2])), { code: "LZ4_TRUNCATED" });

  // ChaCha20-Poly1305 AEAD roundtrip across none / lz4 / deflate / auto
  assert.equal(deriveEntityAeadKey(secret, "L_room").length, 32);
  const bigBody = "纯净正文测试——无识别头！".repeat(200);
  for (const comp of ["none", "lz4", "deflate", "auto"]) {
    const meta = {
      msg_id: `msg_${comp}`,
      from_peer: "M_dev",
      target_entity: "L_room",
      origin_kind: ORIGIN_KINDS.AGENT_PEER,
      created_at_ms: 1795934400000,
    };
    const enc = encryptRelayPayload({
      clusterSecret: secret,
      ...meta,
      payload: { op: "message", body: bigBody },
      compression: comp,
    });
    if (comp === "auto") assert.equal(enc.compression, "lz4");
    const dec = decryptRelayPayload({ clusterSecret: secret, envelope: { ...meta, ...enc } });
    assert.equal(dec.payload.body, bigBody);

    // Tampered AAD must fail Poly1305 tag check
    assert.throws(
      () => decryptRelayPayload({ clusterSecret: secret, envelope: { ...meta, ...enc, from_peer: "M_evil" } }),
      { code: "AEAD_AUTH_FAILED" }
    );
    // Tampered plain_sha256 must fail hash check
    assert.throws(
      () => decryptRelayPayload({ clusterSecret: secret, envelope: { ...meta, ...enc, plain_sha256: "0".repeat(64) } }),
      { code: "PLAIN_SHA256_MISMATCH" }
    );
  }
});

// ===========================================================================
// TEST 3: PURE-DATA-V2 streaming bundle + V1 compat + security checks
// ===========================================================================
test("pure-data-bundle: V2 streaming compress/store, V1 backwards compatibility, and security guards", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catrelay-bundle-test-"));
  try {
    const srcDir = path.join(tmpRoot, "src");
    const workDir = path.join(tmpRoot, "work");
    const outDir = path.join(tmpRoot, "out");
    await fs.mkdir(srcDir, { recursive: true });

    // Create 1 MiB repetitive text file + incompressible PNG + small JSON
    const textPath = path.join(srcDir, "large-log.txt");
    const textContent = Buffer.from("2026-11-29 INFO cloud-relay streaming test line\n".repeat(25_000), "utf8");
    const pngPath = path.join(srcDir, "pic.png");
    const pngContent = crypto.randomBytes(128 * 1024);
    await fs.writeFile(textPath, textContent);
    await fs.writeFile(pngPath, pngContent);

    const packed = await packPureDataBundle({
      workDir,
      files: [
        { name: "large-log.txt", filePath: textPath },
        { name: "pic.png", filePath: pngPath },
      ],
      compress: true,
    });

    assert.equal(packed.version, 2);
    assert.equal(packed.entries.length, 2);
    assert.equal(packed.entries[0].compression, "deflate");
    assert.ok(packed.entries[0].stored_bytes < packed.entries[0].raw_bytes / 10);
    assert.equal(packed.entries[1].compression, "none");
    assert.equal(packed.entries[1].stored_bytes, pngContent.length);

    const extracted = await extractPureDataBundle({
      bundlePath: packed.bundlePath,
      outDir,
      expected: { sha256: packed.bundleSha256, bytes: packed.totalBytes },
    });
    assert.equal(extracted.version, 2);
    assert.equal(extracted.files.length, 2);
    assert.ok((await fs.readFile(extracted.files[0].filePath)).equals(textContent));
    assert.ok((await fs.readFile(extracted.files[1].filePath)).equals(pngContent));

    // Also test explicit LZ4 compression mode in V2 bundle
    const lz4Out = path.join(tmpRoot, "out-lz4");
    const packedLz4 = await packPureDataBundle({
      workDir,
      files: [{ name: "large-log.txt", filePath: textPath }],
      compress: "lz4",
    });
    assert.equal(packedLz4.entries[0].compression, "lz4");
    const extractedLz4 = await extractPureDataBundle({
      bundlePath: packedLz4.bundlePath,
      outDir: lz4Out,
      expected: { sha256: packedLz4.bundleSha256, bytes: packedLz4.totalBytes },
    });
    assert.ok((await fs.readFile(extractedLz4.files[0].filePath)).equals(textContent));

    // Backwards compatibility with legacy NAPCAT-PURE-DATA-V1 format
    const v1Data = Buffer.from("legacy pure data v1 payload", "utf8");
    const v1Manifest = Buffer.from(
      JSON.stringify({ entries: [{ name: "legacy.txt", bytes: v1Data.length, sha256: sha256Hex(v1Data) }] }),
      "utf8"
    );
    const v1Trailer = Buffer.alloc(4);
    v1Trailer.writeUInt32BE(v1Manifest.length, 0);
    const v1BundleBuf = Buffer.concat([Buffer.from(PURE_DATA_MAGIC_V1, "ascii"), v1Data, v1Manifest, v1Trailer]);
    const v1Path = path.join(tmpRoot, "legacy.v1.data");
    await fs.writeFile(v1Path, v1BundleBuf);
    const v1Out = path.join(tmpRoot, "out-v1");
    const extractedV1 = await extractPureDataBundle({
      bundlePath: v1Path,
      outDir: v1Out,
      expected: { sha256: sha256Hex(v1BundleBuf), bytes: v1BundleBuf.length },
    });
    assert.equal(extractedV1.version, 1);
    assert.ok((await fs.readFile(extractedV1.files[0].filePath)).equals(v1Data));

    // Security checks: traversal, control chars, Windows reserved device names, case-insensitive duplicates
    for (const bad of ["../escape.txt", "a/b.txt", "a\\b.txt", "CON", "con.txt", "NUL.log", "COM1.dat", "bad\x00name", "trail."]) {
      assert.throws(() => checkSafeBundleFileName(bad), { code: "RELAY_BUNDLE_NAME_INVALID" });
    }
    await assert.rejects(
      () => packPureDataBundle({
        workDir,
        files: [
          { name: "Report.txt", filePath: textPath },
          { name: "report.txt", filePath: textPath },
        ],
      }),
      { code: "RELAY_BUNDLE_DUPLICATE_NAME" }
    );

    // Tampered bundle byte must fail checksum verification and roll back partial extracted files
    const tamperedPath = path.join(tmpRoot, "tampered.data");
    const rawBundle = await fs.readFile(packed.bundlePath);
    rawBundle[30] ^= 0xff;
    await fs.writeFile(tamperedPath, rawBundle);
    const badOut = path.join(tmpRoot, "out-bad");
    await assert.rejects(
      () => extractPureDataBundle({
        bundlePath: tamperedPath,
        outDir: badOut,
        expected: { sha256: packed.bundleSha256, bytes: packed.totalBytes },
      })
    );
    const leftover = await fs.readdir(badOut).catch(() => []);
    assert.equal(leftover.length, 0);

    // sameFile guard & AbortSignal rollback
    const stat1 = await fs.stat(textPath);
    assert.equal(sameFile(stat1, stat1), true);
    assert.equal(sameFile(stat1, { isFile: () => true, dev: stat1.dev, ino: stat1.ino, size: stat1.size + 1, mtimeMs: stat1.mtimeMs, ctimeMs: stat1.ctimeMs }), false);
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await assert.rejects(() => packPureDataBundle({
      workDir,
      files: [{ name: "large-log.txt", filePath: textPath }],
      signal: ac.signal,
    }));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// TEST 4: RelayRingStore bounded eviction, tombstones, & manifest persistence
// ===========================================================================
test("ring-store: SQLite WAL bounded eviction, tombstone anti-resurrection, and manifest reload", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catrelay-ring-test-"));
  const dbPath = path.join(tmpRoot, "relay-ring.sqlite");
  try {
    const store = new RelayRingStore({ dbPath, maxEntries: 5, ttlMs: 7 * 24 * 3600 * 1000 });
    const now = Date.now();

    for (let i = 1; i <= 7; i++) {
      store.putEnvelope(
        {
          msg_id: `msg_${i}`,
          dedupe_key: `dk_${i}`,
          from_peer: "M_dev",
          target_entity: i === 6 ? "L_dead" : "L_live",
          origin_kind: ORIGIN_KINDS.AGENT_PEER,
          created_at_ms: now + i * 1000,
          plain_sha256: sha256Hex(`body_${i}`),
          nonce_hex: "0".repeat(24),
          ciphertext_b64: "AAAA",
        },
        now + i * 1000
      );
    }

    // Bounded to maxEntries = 5 (msg_1 and msg_2 evicted)
    assert.equal(store.getStats().envelopes, 5);
    assert.equal(store.getEnvelope("msg_1"), null);
    assert.notEqual(store.getEnvelope("msg_7"), null);

    // Tombstone purges existing entity messages & prevents resurrection
    const purge = store.addTombstone({ kind: "entity", target_id: "L_dead", deleted_at_ms: now + 9000 });
    assert.equal(purge.purgedEnvelopes, 1);
    const resurrect = store.putEnvelope({
      msg_id: "msg_dead_new",
      dedupe_key: "dk_dead_new",
      from_peer: "M_dev",
      target_entity: "L_dead",
      created_at_ms: now + 10_000,
      plain_sha256: sha256Hex("ghost"),
    });
    assert.equal(resurrect.status, "TOMBSTONED");
    assert.equal(resurrect.inserted, false);

    // State tracks monotonic partial order
    assert.equal(
      store.upsertStateTrack({
        msg_id: "msg_7",
        reporter_peer: "M_trn",
        target_entity: "L_live",
        from_peer: "M_dev",
        stage: DELIVERY_STAGES.PROCESSED,
        ack_seq: 1,
        result: "done",
      }).updated,
      true
    );
    assert.equal(
      store.upsertStateTrack({
        msg_id: "msg_7",
        reporter_peer: "M_trn",
        target_entity: "L_live",
        from_peer: "M_dev",
        stage: DELIVERY_STAGES.PROCESSED,
        ack_seq: 2,
        result: "processing",
      }).updated,
      false
    );

    // Manifest persistence & anti-rollback
    store.saveManifest({ epoch: 5, nodes: [{ node_id: "n1" }], entities: {}, tombstones: [] });
    assert.equal(store.saveManifest({ epoch: 4, nodes: [], entities: {}, tombstones: [] }).saved, false);
    store.close();

    // Reload from disk
    const reopened = new RelayRingStore({ dbPath });
    assert.equal(reopened.loadManifest().epoch, 5);
    assert.equal(reopened.getEnvelope("msg_7").envelope.msg_id, "msg_7");
    assert.equal(reopened.isTombstoned("any", "L_dead"), true);
    // TTL expiration rolling prune (advance clock > 7 days)
    const pruned = reopened.prune(now + 8 * 24 * 3600 * 1000);
    assert.ok(pruned.removed >= 1);
    assert.equal(reopened.getStats().envelopes, 0);
    reopened.close();

    // Byte-cap eviction test
    const byteStore = new RelayRingStore({ dbPath: ":memory:", maxEntries: 100, maxBytes: 700 });
    for (let i = 1; i <= 5; i++) {
      byteStore.putEnvelope({
        msg_id: `b_${i}`,
        dedupe_key: `bdk_${i}`,
        from_peer: "M_dev",
        target_entity: "L_cap",
        origin_kind: ORIGIN_KINDS.AGENT_PEER,
        created_at_ms: now + i * 1000,
        plain_sha256: "a".repeat(64),
        nonce_hex: "0".repeat(24),
        ciphertext_b64: "X".repeat(120),
      }, now + i * 1000);
    }
    assert.ok(byteStore.getStats().totalBytes <= 700);
    assert.ok(byteStore.getStats().envelopes < 5);
    byteStore.close();
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// TEST 5: TLS certificate SHA-256 pinning enforcement (CERT_PIN_MISMATCH)
// ===========================================================================
test("node-connection: rejects mismatched leaf certificate SHA-256 with CERT_PIN_MISMATCH", async () => {
  const secret = "pin-test-secret";
  const node = new MockCloudNode({ nodeId: "cloud-pin-1", clusterSecret: secret });
  await node.start();
  node.setManifest(
    signClusterManifest(secret, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [node.descriptor],
      entities: {},
      tombstones: [],
    })
  );

  const badConn = new CloudNodeConnection({
    nodeId: "cloud-pin-1",
    host: "127.0.0.1",
    port: node.port,
    expectedCertSha256: "f".repeat(64),
    clusterSecret: secret,
    peerId: "M_dev",
    machineId: "development",
    autoRangeSync: false,
    pingIntervalMs: 0,
  });

  try {
    await assert.rejects(() => badConn.connect(), (err) => {
      assert.equal(err.code, "CERT_PIN_MISMATCH");
      assert.equal(err.actual, node.cert.certSha256);
      return true;
    });
  } finally {
    await badConn.close();
    await node.close();
  }
});

// ===========================================================================
// TEST 6: Multi-cloud pool smart routing, failover, dedupe, and bundle stream
// ===========================================================================
test("relay-pool: smart RTT routing, DRAINING failover with same msg_id/dedupe_key, multi-cloud dedupe, and high-bw bundle stream", async () => {
  const secret = "pool-routing-secret";
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catrelay-pool-test-"));
  const nodeSlow = new MockCloudNode({
    nodeId: "cloud-slow-1",
    clusterSecret: secret,
    highBandwidth: false,
    artificialDelayMs: 65,
  });
  const nodeFast = new MockCloudNode({
    nodeId: "cloud-fast-2",
    clusterSecret: secret,
    highBandwidth: true,
    artificialDelayMs: 1,
  });

  let senderPool;
  let receiverPool;

  try {
    await nodeSlow.start();
    await nodeFast.start();
    const manifest = signClusterManifest(secret, {
      epoch: 1,
      updated_at_ms: Date.now(),
      nodes: [nodeSlow.descriptor, nodeFast.descriptor],
      entities: {},
      tombstones: [],
    });
    nodeSlow.setManifest(manifest);
    nodeFast.setManifest(manifest);

    senderPool = new CloudRelayPool({
      clusterSecret: secret,
      peerId: "M_dev",
      machineId: "development",
      subscribedEntities: ["L_chat", "M_dev"],
      initialManifest: manifest,
      autoRangeSync: false,
      pingIntervalMs: 0,
    });
    receiverPool = new CloudRelayPool({
      clusterSecret: secret,
      peerId: "M_trn",
      machineId: "training",
      subscribedEntities: ["L_chat", "M_trn"],
      initialManifest: manifest,
      autoRangeSync: false,
      pingIntervalMs: 0,
    });

    await senderPool.start({ waitForAny: true });
    await receiverPool.start({ waitForAny: true });
    await waitForCondition(() => senderPool.getAuthenticatedNodeIds().length === 2);
    await waitForCondition(() => receiverPool.getAuthenticatedNodeIds().length === 2);

    // Measure RTT via ping so EWMA reflects fast vs slow
    await Promise.all([
      senderPool.getConnection("cloud-slow-1").ping(),
      senderPool.getConnection("cloud-fast-2").ping(),
    ]);

    const received = [];
    receiverPool.on("message", (m) => received.push(m));
    const senderStates = [];
    senderPool.on("state_update", (s) => senderStates.push(s));

    // Normal send chooses low-RTT nodeFast
    const sent1 = await senderPool.sendMessage({
      targetEntity: "L_chat",
      payload: { op: "message", body: "走最快节点发信" },
    });
    assert.equal(sent1.node_id, "cloud-fast-2");
    await waitForCondition(() => received.length === 1);
    assert.equal(received[0].payload.body, "走最快节点发信");
    // Receiver automatically reported stage 2 MACHINE_RECEIVED back to sender
    await waitForCondition(() => senderStates.some((s) => s.msg_id === sent1.msg_id && s.stage === 2));

    // Failover test: force nodeFast to reject with NODE_DRAINING -> pool retries with SAME msg_id & dedupe_key on nodeSlow!
    nodeFast.rejectNextEnvelopeCode = "NODE_DRAINING";
    const sent2 = await senderPool.sendMessage({
      targetEntity: "L_chat",
      msgId: "msg_failover_fixed",
      dedupeKey: "dk_failover_fixed",
      payload: { op: "message", body: "故障毫秒切路不丢信" },
    });
    assert.equal(sent2.node_id, "cloud-slow-1");
    assert.equal(sent2.msg_id, "msg_failover_fixed");
    assert.equal(sent2.dedupe_key, "dk_failover_fixed");
    assert.equal(nodeSlow.envelopes.get("msg_failover_fixed").dedupe_key, "dk_failover_fixed");

    // Multi-cloud duplicate delivery suppression: push the same envelope from BOTH clouds -> receiver emits once
    await waitForCondition(() => received.some((m) => m.msg_id === "msg_failover_fixed"));
    const countBefore = received.length;
    const dupEnv = nodeSlow.envelopes.get("msg_failover_fixed");
    for (const c of nodeFast.clients) {
      if (c.peerId === "M_trn") c.socket.write(encodeJsonFrame(FRAME_TYPES.RELAY_ENVELOPE, dupEnv));
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(received.length, countBefore);

    // Mid-flight socket drop failover: drop connection on fast node -> pool fails over to nodeSlow seamlessly
    nodeFast.state = NODE_STATES.ACTIVE;
    senderPool.getConnection("cloud-fast-2").setNodeMetadata({ state: NODE_STATES.ACTIVE });
    nodeFast.dropConnectionOnNextEnvelope = true;
    const sentDrop = await senderPool.sendMessage({
      targetEntity: "L_chat",
      msgId: "msg_drop_failover",
      dedupeKey: "dk_drop_failover",
      payload: { op: "message", body: "断连秒切备用云" },
    });
    assert.equal(sentDrop.node_id, "cloud-slow-1");
    assert.equal(sentDrop.msg_id, "msg_drop_failover");
    await waitForCondition(() => senderPool.getAuthenticatedNodeIds().includes("cloud-fast-2"));

    // High-bandwidth bundle upload + streaming download + release ack deletes cloud buffer
    const sampleFile = path.join(tmpRoot, "dataset.json");
    const sampleData = Buffer.from(JSON.stringify({ rows: Array.from({ length: 4000 }, (_, i) => ({ i, tag: "relay" })) }));
    await fs.writeFile(sampleFile, sampleData);

    const uploaded = await senderPool.uploadBundle({
      workDir: tmpRoot,
      files: [{ name: "dataset.json", filePath: sampleFile }],
      targetEntity: "L_chat",
      expectedReceivers: ["M_trn"],
    });
    assert.equal(uploaded.node_id, "cloud-fast-2");
    assert.equal(nodeFast.bundles.has(uploaded.bundle_id), true);

    const downloadedBundlePath = path.join(tmpRoot, "downloaded.v2.data");
    const dlRes = await receiverPool.downloadBundle({
      bundleId: uploaded.bundle_id,
      preferredNodeId: uploaded.node_id,
      outFilePath: downloadedBundlePath,
      expectedSha256: uploaded.bundle_sha256,
      releaseAfterDownload: true,
    });
    assert.equal(dlRes.sha256, uploaded.bundle_sha256);
    // Cloud deletes bundle immediately after sole expected receiver sends BUNDLE_RELEASE_ACK
    await waitForCondition(() => !nodeFast.bundles.has(uploaded.bundle_id));

    const extractDir = path.join(tmpRoot, "extracted");
    const unpacked = await extractPureDataBundle({
      bundlePath: downloadedBundlePath,
      outDir: extractDir,
      expected: { sha256: uploaded.bundle_sha256, bytes: uploaded.total_bytes },
    });
    assert.ok((await fs.readFile(unpacked.files[0].filePath)).equals(sampleData));
  } finally {
    if (senderPool) await senderPool.close();
    if (receiverPool) await receiverPool.close();
    await nodeSlow.close();
    await nodeFast.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

// ===========================================================================
// TEST 7: XOR Range Fingerprint reconciliation, cloud-wipe backfill & tombstones
// ===========================================================================
test("range-sync: 6h bucket XOR reconciliation backfills wiped cloud and fetches client-missing envelopes while respecting tombstones", async () => {
  const secret = "range-sync-secret";
  const cloud = new MockCloudNode({ nodeId: "cloud-sync-1", clusterSecret: secret });
  await cloud.start();

  const manifest = signClusterManifest(secret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [cloud.descriptor],
    entities: {},
    tombstones: [],
  });
  cloud.setManifest(manifest);

  const ringStore = new RelayRingStore({ dbPath: ":memory:" });
  const now = Date.now();

  const makeEnv = (msgId, targetEntity, createdAtMs, text) => {
    const enc = encryptRelayPayload({
      clusterSecret: secret,
      msg_id: msgId,
      from_peer: "M_dev",
      target_entity: targetEntity,
      origin_kind: ORIGIN_KINDS.AGENT_PEER,
      created_at_ms: createdAtMs,
      payload: { op: "message", body: text },
    });
    return {
      msg_id: msgId,
      dedupe_key: `dk_${msgId}`,
      from_peer: "M_dev",
      from_machine: "development",
      target_entity: targetEntity,
      origin_kind: ORIGIN_KINDS.AGENT_PEER,
      created_at_ms: createdAtMs,
      ttl_sec: 604800,
      ...enc,
      backfill: false,
      drain_handoff: false,
    };
  };

  // Client holds 3 local messages across 2 different 6-hour buckets + 1 tombstoned message
  const localEnv1 = makeEnv("msg_local_1", "L_sync", now - 2 * BUCKET_MS, "local history bucket A");
  const localEnv2 = makeEnv("msg_local_2", "L_sync", now - BUCKET_MS, "local history bucket B");
  const deadEnv = makeEnv("msg_dead_3", "L_sync", now - BUCKET_MS + 1000, "should stay dead");
  ringStore.putEnvelope(localEnv1, now);
  ringStore.putEnvelope(localEnv2, now);
  ringStore.putEnvelope(deadEnv, now);
  ringStore.upsertStateTrack({
    msg_id: "msg_local_1",
    target_entity: "L_sync",
    from_peer: "M_dev",
    reporter_peer: "M_trn",
    stage: DELIVERY_STAGES.HOST_DELIVERED,
    ack_seq: 1,
  });

  // Cloud was wiped except it has 2 newer envelopes the offline client missed, plus tombstone for msg_dead_3!
  const cloudOnly1 = makeEnv("msg_cloud_1", "L_sync", now - 5000, "cloud missed 1");
  const cloudOnly2 = makeEnv("msg_cloud_2", "L_sync", now - 2000, "cloud missed 2");
  cloud.seedEnvelope(cloudOnly1);
  cloud.seedEnvelope(cloudOnly2);
  cloud.seedState({
    msg_id: "msg_cloud_1",
    target_entity: "L_sync",
    from_peer: "M_dev",
    reporter_peer: "M_trn",
    stage: DELIVERY_STAGES.PROCESSED,
    ack_seq: 1,
    result: "done",
    updated_at_ms: now,
  });
  cloud.tombstones.set("message|msg_dead_3", { kind: "message", target_id: "msg_dead_3", deleted_at_ms: now });

  const pool = new CloudRelayPool({
    clusterSecret: secret,
    peerId: "M_dev",
    machineId: "development",
    subscribedEntities: ["L_sync"],
    initialManifest: manifest,
    ringStore,
    ownsRingStore: false,
    autoRangeSync: true,
    pingIntervalMs: 0,
  });

  try {
    const syncDone = new Promise((resolve) => pool.once("range_sync_complete", resolve));
    await pool.start({ waitForAny: true });
    const summary = await syncDone;

    assert.equal(summary.inSync, false);
    assert.equal(summary.fetchedEnvelopes, 2);
    assert.equal(summary.backfilledEnvelopes, 2);
    assert.equal(summary.tombstonesMerged, 1);

    // Cloud received backfilled local envelopes and NEVER resurrected msg_dead_3
    assert.equal(cloud.envelopes.has("msg_local_1"), true);
    assert.equal(cloud.envelopes.has("msg_local_2"), true);
    assert.equal(cloud.envelopes.has("msg_dead_3"), false);
    assert.deepEqual(cloud.receivedBackfills.sort(), ["msg_local_1", "msg_local_2"]);
    await waitForCondition(() => cloud.states.has("msg_local_1|M_trn"));
    assert.equal(cloud.states.get("msg_local_1|M_trn").stage, DELIVERY_STAGES.HOST_DELIVERED);

    // Client received cloud-only messages + states, and purged msg_dead_3 locally
    assert.notEqual(ringStore.getEnvelope("msg_cloud_1"), null);
    assert.notEqual(ringStore.getEnvelope("msg_cloud_2"), null);
    assert.equal(ringStore.getEnvelope("msg_dead_3"), null);
    assert.equal(ringStore.getStatesForMessage("msg_cloud_1")[0].result, "done");

    // Second reconciliation must report instant inSync=true with 0 transfers
    const secondRun = await pool.triggerRangeSyncAll();
    assert.equal(secondRun[0].ok, true);
    assert.equal(secondRun[0].inSync, true);
    assert.equal(secondRun[0].fetchedEnvelopes, 0);
    assert.equal(secondRun[0].backfilledEnvelopes, 0);
  } finally {
    await pool.close({ closeRingStore: true });
    await cloud.close();
  }
});

// ===========================================================================
// TEST 8: Zero-touch hot-swap topology following & anti-tamper manifest check
// ===========================================================================
test("relay-pool: automatic hot-swap follows signed epoch updates and rejects forged/stale manifests", async () => {
  const secret = "hotswap-secret";
  const nodeA = new MockCloudNode({ nodeId: "cloud-a", clusterSecret: secret });
  const nodeB = new MockCloudNode({ nodeId: "cloud-b", clusterSecret: secret });
  await nodeA.start();
  await nodeB.start();

  const manifest1 = signClusterManifest(secret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [nodeA.descriptor],
    entities: {},
    tombstones: [],
  });
  nodeA.setManifest(manifest1);

  const pool = new CloudRelayPool({
    clusterSecret: secret,
    peerId: "M_dev",
    machineId: "development",
    subscribedEntities: ["L_swap"],
    initialManifest: manifest1,
    autoRangeSync: false,
    pingIntervalMs: 0,
  });

  try {
    await pool.start({ waitForAny: true });
    await waitForCondition(() => pool.getAuthenticatedNodeIds().includes("cloud-a"));

    // Forged manifest signature must be rejected
    const warnings = [];
    pool.on("security_warning", (w) => warnings.push(w));
    const forged = {
      ...manifest1,
      epoch: 99,
      signature_hmac: "0".repeat(64),
    };
    const forgedRes = await pool.applyManifest(forged);
    assert.equal(forgedRes.applied, false);
    assert.equal(forgedRes.reason, "MANIFEST_SIGNATURE_INVALID");
    assert.equal(warnings.length, 1);

    // Step 1: Cloud pushes epoch 2 -> nodeB ACTIVE, nodeA DRAINING
    const manifest2 = signClusterManifest(secret, {
      epoch: 2,
      updated_at_ms: Date.now(),
      nodes: [
        { ...nodeA.descriptor, state: NODE_STATES.DRAINING },
        { ...nodeB.descriptor, state: NODE_STATES.ACTIVE },
      ],
      entities: {},
      tombstones: [],
    });
    nodeB.setManifest(manifest2);
    nodeA.broadcastTopology(manifest2);
    nodeA.broadcastDrain({
      node_id: "cloud-a",
      node_state: NODE_STATES.DRAINING,
      epoch: 2,
      replacement_nodes: [nodeB.descriptor],
      reconnect_jitter_ms: 0,
    });

    await waitForCondition(() => pool.getAuthenticatedNodeIds().includes("cloud-b"));
    assert.equal(pool.epoch, 2);

    // New writes must route exclusively to ACTIVE nodeB (skipping DRAINING nodeA)
    const sent = await pool.sendMessage({
      targetEntity: "L_swap",
      payload: { op: "message", body: "热插拔切流到新云B" },
    });
    assert.equal(sent.node_id, "cloud-b");

    // Step 2: Cloud pushes epoch 3 -> nodeA IDLE -> pool automatically disconnects and removes nodeA
    const manifest3 = signClusterManifest(secret, {
      epoch: 3,
      updated_at_ms: Date.now(),
      nodes: [
        { ...nodeA.descriptor, state: NODE_STATES.IDLE },
        { ...nodeB.descriptor, state: NODE_STATES.ACTIVE },
      ],
      entities: {},
      tombstones: [],
    });
    nodeB.broadcastTopology(manifest3);
    await waitForCondition(() => pool.getConnection("cloud-a") === null && pool.epoch === 3);
    assert.deepEqual(pool.getAuthenticatedNodeIds(), ["cloud-b"]);
  } finally {
    await pool.close();
    await nodeA.close();
    await nodeB.close();
  }
});

// ===========================================================================
// TEST 9: LocalAppGateway HTTP + RFC 6455 WebSocket + CLI + Zero Resource Leak
// ===========================================================================
test("app-gateway + cli + resource-hygiene: HTTP/WS auth, clean messages, hot-swap API, CLI, and 0 leaked handles after close()", async () => {
  // Capture baseline active resources before instantiating any test objects.
  const countResources = () => {
    const map = new Map();
    for (const name of process.getActiveResourcesInfo()) {
      map.set(name, (map.get(name) ?? 0) + 1);
    }
    return map;
  };
  await new Promise((r) => setImmediate(r));
  const beforeResources = countResources();

  const secret = "gateway-test-secret";
  const token = "local-bearer-token-2026-secure";
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catrelay-gw-test-"));

  const node1 = new MockCloudNode({ nodeId: "cloud-gw-1", clusterSecret: secret, highBandwidth: true });
  const node2 = new MockCloudNode({ nodeId: "cloud-gw-2", clusterSecret: secret, highBandwidth: true });
  await node1.start();
  await node2.start();

  const manifest1 = signClusterManifest(secret, {
    epoch: 1,
    updated_at_ms: Date.now(),
    nodes: [node1.descriptor],
    entities: {},
    tombstones: [],
  });
  node1.setManifest(manifest1);
  node2.setManifest(manifest1);

  const pool = new CloudRelayPool({
    clusterSecret: secret,
    peerId: "P_owner",
    machineId: "development",
    role: "owner_app",
    subscribedEntities: ["L_board_ui", "P_owner"],
    initialManifest: manifest1,
    ringStorePath: path.join(tmpRoot, "gw-ring.sqlite"),
    autoRangeSync: false,
    pingIntervalMs: 100, // deliberately fast heartbeat timer to verify strict cleanup on close()
  });

  // Non-loopback bind must be rejected
  assert.throws(
    () => new LocalAppGateway({ pool, authToken: token, host: "0.0.0.0", port: 0 }),
    { code: "GATEWAY_NON_LOOPBACK_FORBIDDEN" }
  );

  const gateway = new LocalAppGateway({
    pool,
    authToken: token,
    host: "127.0.0.1",
    port: 0,
    bundleWorkDir: tmpRoot,
  });

  let ws = null;
  try {
    await pool.start({ waitForAny: true });
    await waitForCondition(() => pool.getAuthenticatedNodeIds().includes("cloud-gw-1"));
    const addr = await gateway.start();
    const base = gateway.baseUrl;

    // Unauthenticated health passes; protected endpoints return 401
    const healthRes = await fetch(`${base}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    const unauthRes = await fetch(`${base}/api/v1/status`);
    assert.equal(unauthRes.status, 401);

    // Strict hostname CORS check: legitimate localhost allowed, evil prefix-spoof blocked!
    const goodCors = await fetch(`${base}/api/v1/health`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(goodCors.headers.get("access-control-allow-origin"), "http://localhost:5173");
    const evilCors = await fetch(`${base}/api/v1/health`, {
      headers: { Origin: "http://localhost.evil.com" },
    });
    assert.equal(evilCors.headers.get("access-control-allow-origin"), null);
    const evilIpCors = await fetch(`${base}/api/v1/health`, {
      headers: { Origin: "http://127.0.0.1.evil.com" },
    });
    assert.equal(evilIpCors.headers.get("access-control-allow-origin"), null);

    // Unauthenticated WebSocket rejected with 401
    await assert.rejects(
      () => connectTestWebSocket({ host: "127.0.0.1", port: addr.port, pathWithQuery: "/api/v1/ws?token=wrong" }),
      /401/
    );

    // Connect valid RFC 6455 WebSocket
    ws = await connectTestWebSocket({
      host: "127.0.0.1",
      port: addr.port,
      pathWithQuery: `/api/v1/ws?token=${encodeURIComponent(token)}`,
    });
    const helloFrame = await ws.nextFrame();
    const hello = JSON.parse(helloFrame.payload.toString("utf8"));
    assert.equal(hello.type, "hello");
    assert.equal(hello.data.epoch, 1);

    // Test RFC 6455 control Ping -> Pong
    const pingPayload = Buffer.from("cat-ping");
    ws.sendPing(pingPayload);
    const pongFrame = await ws.nextFrame();
    assert.equal(pongFrame.opcode, 0xA);
    assert.ok(pongFrame.payload.equals(pingPayload));

    // Test JSON subscribe command
    ws.sendJson({ type: "subscribe", entities: ["L_board_ui"] });
    const subAck = JSON.parse((await ws.nextFrame()).payload.toString("utf8"));
    assert.equal(subAck.type, "subscribed");

    // Contacts CRUD
    const saveContactsRes = await fetch(`${base}/api/v1/contacts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        peers: [{ peer_id: "M_training", label: "训练机" }],
        entities: [{ entity_id: "L_board_ui", title: "清爽交流板" }],
      }),
    });
    assert.equal(saveContactsRes.status, 200);
    const getContactsRes = await (await fetch(`${base}/api/v1/contacts`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    assert.equal(getContactsRes.data.entities[0].title, "清爽交流板");

    // Send clean message WITH real file attachment through gateway
    const attachPath = path.join(tmpRoot, "readme.md");
    await fs.writeFile(attachPath, "# 清爽附件测试\n零识别头直达\n", "utf8");

    const postMsgRes = await (await fetch(`${base}/api/v1/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        target_entity: "L_board_ui",
        body: "你好，这是纯净无识别头正文！",
        files: [{ name: "readme.md", filePath: attachPath }],
      }),
    })).json();
    assert.equal(postMsgRes.ok, true);
    assert.equal(postMsgRes.data.message.body, "你好，这是纯净无识别头正文！");
    assert.equal(typeof postMsgRes.data.message.local_cursor_seq, "number");
    assert.ok(postMsgRes.data.message.local_cursor_seq >= 1);
    assert.ok(!postMsgRes.data.message.body.includes("COMMUNICATION_CORE"));
    assert.ok(postMsgRes.data.message.bundle_ref.bundle_id);

    // WS receives real-time state_update + message events
    const seenTypes = new Set();
    for (let i = 0; i < 2; i++) {
      const ev = JSON.parse((await ws.nextFrame()).payload.toString("utf8"));
      seenTypes.add(ev.type);
    }
    assert.equal(seenTypes.has("message"), true);

    // Query clean messages back via HTTP
    const listRes = await (await fetch(`${base}/api/v1/messages?target_entity=L_board_ui`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    assert.equal(listRes.ok, true);
    assert.equal(listRes.data.messages.length, 1);
    assert.equal(listRes.data.messages[0].states[0].stage_name, "CLOUD_STORED");

    // Update 5-stage state via gateway API + validate 400 on bad stage
    const badStageRes = await fetch(`${base}/api/v1/messages/${postMsgRes.data.message.msg_id}/state`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ stage: 99 }),
    });
    assert.equal(badStageRes.status, 400);

    const okStageRes = await (await fetch(`${base}/api/v1/messages/${postMsgRes.data.message.msg_id}/state`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ stage: 5, ack_seq: 1, result: "done", note: "verified" }),
    })).json();
    assert.equal(okStageRes.ok, true);
    assert.equal(okStageRes.data.current.stage, 5);

    // Trigger hot-swap add_node via gateway API -> pool connects node2 automatically
    const addNodeRes = await (await fetch(`${base}/api/v1/nodes/add`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ node: node2.descriptor }),
    })).json();
    assert.equal(addNodeRes.ok, true);
    await waitForCondition(() => pool.getAuthenticatedNodeIds().includes("cloud-gw-2"));
    assert.equal(pool.epoch, 2);

    // CLI verification: status, inspect-node, register-webhook, replace-node, pack-bundle, extract-bundle
    let cliOut = "";
    const fakeIo = {
      stdout: { write: (s) => { cliOut += s; } },
      stderr: { write: () => {} },
    };
    await runCli(["status", "--gateway", base, "--token", token], fakeIo);
    const cliStatus = JSON.parse(cliOut);
    assert.equal(cliStatus.ok, true);
    assert.equal(cliStatus.data.epoch, 2);

    cliOut = "";
    await runCli([
      "inspect-node",
      "--endpoint", `127.0.0.1:${node1.port}:high`,
      "--cert-sha256", node1.cert.certSha256,
      "--secret", secret,
    ], fakeIo);
    const cliInspect = JSON.parse(cliOut);
    assert.equal(cliInspect.ok, true);
    assert.equal(cliInspect.data.node_id, "cloud-gw-1");

    cliOut = "";
    await runCli([
      "register-webhook",
      "--gateway", base,
      "--token", token,
      "--hook-token", "gh_ci_001",
      "--target-entity", "L_event_ci",
    ], fakeIo);
    const cliHook = JSON.parse(cliOut);
    assert.equal(cliHook.ok, true);

    cliOut = "";
    await runCli([
      "replace-node",
      "--gateway", base,
      "--token", token,
      "--old-node-id", "cloud-gw-1",
      "--new-node-json", JSON.stringify(node2.descriptor),
    ], fakeIo);
    const cliReplace = JSON.parse(cliOut);
    assert.equal(cliReplace.ok, true);
    await waitForCondition(() => pool.getConnection("cloud-gw-1") === null && pool.epoch >= 4);

    cliOut = "";
    await runCli(["pack-bundle", "--work-dir", tmpRoot, "--file", attachPath], fakeIo);
    const packedCli = JSON.parse(cliOut);
    assert.equal(packedCli.version, 2);

    const cliExtractDir = path.join(tmpRoot, "cli-extract");
    cliOut = "";
    await runCli(
      ["extract-bundle", "--bundle", packedCli.bundlePath, "--out-dir", cliExtractDir, "--expected-sha256", packedCli.bundleSha256],
      fakeIo
    );
    const extractedCli = JSON.parse(cliOut);
    assert.equal(extractedCli.files[0].name, "readme.md");
  } finally {
    if (ws) await ws.close();
    await gateway.close();
    await pool.close({ closeRingStore: true });
    await node1.close();
    await node2.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }

  // Allow socket close callbacks & microtasks to drain cleanly.
  await new Promise((r) => setTimeout(r, 80));
  const afterResources = countResources();

  // Verify ZERO leaked handles/timers/sockets after close().
  const leaked = {};
  for (const [name, afterCount] of afterResources.entries()) {
    const beforeCount = beforeResources.get(name) ?? 0;
    if (afterCount > beforeCount) {
      leaked[name] = afterCount - beforeCount;
    }
  }
  assert.deepEqual(
    leaked,
    {},
    `Active resources leaked after close(): ${JSON.stringify(leaked)} (before=${JSON.stringify([...beforeResources])}, after=${JSON.stringify([...afterResources])})`
  );
});

// ===========================================================================
// TEST 10: Optional entity access PIN enforcement + persisted manifest reboot
// ===========================================================================
test("security + persistence: entity PIN rejection/pass and reboot manifest reload from SQLite", async () => {
  const secret = "pin-entity-secret";
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catrelay-pin-test-"));
  const dbPath = path.join(tmpRoot, "reboot-ring.sqlite");
  const node = new MockCloudNode({ nodeId: "cloud-pin-entity", clusterSecret: secret });
  await node.start();

  const goodToken = deriveAccessPinToken("L_private_room", "cat-999");
  const verifierHash = derivePinVerifierHash(goodToken);
  const manifest = signClusterManifest(secret, {
    epoch: 3,
    updated_at_ms: Date.now(),
    nodes: [node.descriptor],
    entities: {
      L_private_room: { pin_verifier_hash: verifierHash },
    },
    tombstones: [],
  });
  node.setManifest(manifest);

  const poolNoPin = new CloudRelayPool({
    clusterSecret: secret,
    peerId: "M_dev",
    machineId: "development",
    subscribedEntities: ["L_private_room"],
    initialManifest: manifest,
    ringStorePath: dbPath,
    autoRangeSync: false,
    pingIntervalMs: 0,
  });

  try {
    await poolNoPin.start({ waitForAny: true });
    await waitForCondition(() => poolNoPin.getAuthenticatedNodeIds().includes("cloud-pin-entity"));

    // Without PIN token -> deterministic ACCESS_PIN_REQUIRED rejection and local ring cache cleanup
    await assert.rejects(
      () => poolNoPin.sendMessage({
        targetEntity: "L_private_room",
        payload: { op: "message", body: "unauthorized attempt" },
      }),
      { code: "ACCESS_PIN_REQUIRED" }
    );
    assert.equal(poolNoPin.ringStore.getStats().envelopes, 0, "Rejected unauthorized envelope must be evicted from local ringStore");
    await poolNoPin.close({ closeRingStore: true });

    // Reboot pool WITHOUT passing initialManifest: must reload epoch 3 manifest from SQLite & succeed with goodToken
    const poolWithPin = new CloudRelayPool({
      clusterSecret: secret,
      peerId: "M_dev",
      machineId: "development",
      subscribedEntities: ["L_private_room"],
      accessTokens: { L_private_room: goodToken },
      ringStorePath: dbPath,
      autoRangeSync: false,
      pingIntervalMs: 0,
    });
    try {
      assert.equal(poolWithPin.epoch, 3);
      await poolWithPin.start({ waitForAny: true });
      await waitForCondition(() => poolWithPin.getAuthenticatedNodeIds().includes("cloud-pin-entity"));
      const sent = await poolWithPin.sendMessage({
        targetEntity: "L_private_room",
        payload: { op: "message", body: "authorized with entity PIN" },
      });
      assert.equal(sent.ack.status, "CLOUD_STORED");
    } finally {
      await poolWithPin.close({ closeRingStore: true });
    }
  } finally {
    await poolNoPin.close({ closeRingStore: true });
    await node.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
