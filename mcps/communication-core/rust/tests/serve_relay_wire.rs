use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use comm_core::serve::relay::{
    crypto,
    protocol::{self, frame_type, lan_frame_type},
};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

const SECRET: &str = "synthetic-relay-key/校验";
const PLAIN: &[u8] = &[0, 1, 2, 127, 128, 255, 10, 13];
const TIMESTAMP_MS: i64 = 1_795_934_400_123;
const PLAIN_SHA256: &str = "d4070418fee51d09b59ac8e2a4ec2896b9ae5bfb07e4af9c72e8bfb1e88ecfbb";
const AUTH_HMAC: &str = "8d440a465ab00f68460982a273044e2401623e5fbb7dfa46129d1d9678d9b509";

fn envelope_identity() -> Value {
    json!({
        "msg_id": "relay-vector-01",
        "from_peer": "edge:甲",
        "target_entity": "machine:beta",
        "origin_kind": "agent_peer",
        "created_at_ms": TIMESTAMP_MS,
    })
}

fn envelope_with_fields(fields: &Value) -> Value {
    let mut envelope = envelope_identity();
    envelope
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    envelope
}

fn fixed_envelope() -> Value {
    envelope_with_fields(&json!({
        "compression": "none",
        "nonce_hex": "000102030405060708090a0b",
        "ciphertext_b64": "hlAfMxCvT+4jD92wBO+oUj54oi8znd9J",
        "plain_sha256": PLAIN_SHA256,
    }))
}

fn state() -> Value {
    json!({
        "msg_id": "relay-vector-01",
        "reporter_peer": "edge:乙",
        "stage": 5,
        "ack_seq": 7,
        "result": "done",
    })
}

fn manifest() -> Value {
    json!({
        "epoch": 2,
        "nodes": [
            {"node_id":"z","endpoints":["tls://z.invalid:8"],"weight":1},
            {"node_id":"a","endpoints":["tls://a.invalid:7"],"weight":2},
        ],
        "entities": {"test": {"roles": ["test"], "limits": {
            "10": 1e21, "2": 1e-7, "02": -0.0,
            "A": {"z":"ß", "a":"中文", "𐀀":"astral", "\u{e000}":"bmp"}
        }}},
        "tombstones": [
            {"kind":"node", "target_id":"x", "deleted_at_ms":22},
            {"kind":"entity", "target_id":"u", "deleted_at_ms":30},
            {"kind":"node", "target_id":"x", "deleted_at_ms":21},
        ],
    })
}

#[test]
fn fixed_wire_vectors_and_stream_boundaries() {
    assert_eq!(protocol::WIRE_PREFACE, b"CRLY\x01");
    assert_eq!(protocol::LAN_WIRE_PREFACE, b"CRLAN\x01");
    assert_eq!(protocol::BUNDLE_CHUNK_BYTES, 65_536);
    assert_eq!(protocol::BUNDLE_UPLOAD_CHUNK_BYTES, 262_144);
    let ping = protocol::encode_json_frame(protocol::frame_type::PING, &json!({"seq":7})).unwrap();
    let hybrid = protocol::encode_hybrid_frame(
        protocol::lan_frame_type::BUNDLE_CHUNK,
        &json!({"offset":65536}),
        &[0, 255, 58],
    )
    .unwrap();
    assert_eq!(hex::encode(&ping), "06000000097b22736571223a377d");
    assert_eq!(
        hex::encode(&hybrid),
        "470000001500107b226f6666736574223a36353533367d00ff3a"
    );

    let empty = protocol::encode_wire_frame(protocol::frame_type::PONG, &[]).unwrap();
    let combined = [ping.as_slice(), hybrid.as_slice(), empty.as_slice()].concat();
    for split in 0..=combined.len() {
        let mut decoder = protocol::WireFrameDecoder::default();
        let mut frames = decoder.push(&combined[..split]).unwrap();
        frames.extend(decoder.push(&combined[split..]).unwrap());
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0].frame_type, protocol::frame_type::PING);
        assert_eq!(
            protocol::decode_json_frame_payload(&frames[0].payload).unwrap(),
            json!({"seq":7})
        );
        assert_eq!(frames[1].frame_type, protocol::lan_frame_type::BUNDLE_CHUNK);
        let (header, body) = protocol::decode_hybrid_frame_payload(&frames[1].payload).unwrap();
        assert_eq!(header, json!({"offset":65536}));
        assert_eq!(body, &[0, 255, 58]);
        assert_eq!(frames[2].frame_type, protocol::frame_type::PONG);
        assert!(frames[2].payload.is_empty());
        assert_eq!(decoder.buffered_bytes(), 0);
    }

    let mut decoder = protocol::WireFrameDecoder::default();
    assert!(decoder.push(&ping[..7]).unwrap().is_empty());
    assert_eq!(decoder.buffered_bytes(), 7);
    assert_eq!(decoder.drain_remainder(), &ping[..7]);
    assert_eq!(decoder.buffered_bytes(), 0);
    let frame = protocol::WireFrame {
        frame_type: frame_type::RELAY_ENVELOPE,
        payload: b"not-for-diagnostics".to_vec(),
    };
    assert!(!format!("{frame:?}").contains("not-for-diagnostics"));
}

#[tokio::test]
async fn async_reader_preserves_following_frame_and_rejects_truncation() {
    let (mut writer, mut reader) = tokio::io::duplex(3);
    let first = protocol::encode_wire_frame(protocol::frame_type::PING, b"first").unwrap();
    let second = protocol::encode_wire_frame(protocol::frame_type::PONG, b"second").unwrap();
    let write = tokio::spawn(async move {
        writer.write_all(&first).await.unwrap();
        writer.write_all(&second).await.unwrap();
        writer.shutdown().await.unwrap();
    });
    let first = protocol::read_wire_frame(&mut reader).await.unwrap();
    let second = protocol::read_wire_frame(&mut reader).await.unwrap();
    assert_eq!(
        (first.frame_type, first.payload.as_slice()),
        (protocol::frame_type::PING, b"first".as_slice())
    );
    assert_eq!(
        (second.frame_type, second.payload.as_slice()),
        (protocol::frame_type::PONG, b"second".as_slice())
    );
    write.await.unwrap();
    assert_eq!(
        protocol::read_wire_frame(&mut reader)
            .await
            .unwrap_err()
            .code,
        "FRAME_HEADER_TRUNCATED"
    );

    let mut short_header = &[0x06, 0, 0][..];
    assert_eq!(
        protocol::read_wire_frame(&mut short_header)
            .await
            .unwrap_err()
            .code,
        "FRAME_HEADER_TRUNCATED"
    );
    let mut short_body = &[0x06, 0, 0, 0, 3, b'a', b'b'][..];
    assert_eq!(
        protocol::read_wire_frame(&mut short_body)
            .await
            .unwrap_err()
            .code,
        "FRAME_PAYLOAD_TRUNCATED"
    );
    let mut oversized = &[0x06, 1, 0, 0, 1, b'a'][..];
    assert_eq!(
        protocol::read_wire_frame(&mut oversized)
            .await
            .unwrap_err()
            .code,
        "FRAME_PAYLOAD_TOO_LARGE"
    );
    assert_eq!(oversized, b"a");
}

#[test]
fn frame_and_hybrid_length_guards() {
    let payload = vec![0; protocol::MAX_FRAME_PAYLOAD_BYTES + 1];
    assert_eq!(
        protocol::encode_wire_frame(0x06, &payload)
            .unwrap_err()
            .code,
        "FRAME_PAYLOAD_TOO_LARGE"
    );
    assert_eq!(
        protocol::decode_json_frame_payload(&payload)
            .unwrap_err()
            .code,
        "FRAME_PAYLOAD_TOO_LARGE"
    );
    assert_eq!(
        protocol::decode_hybrid_frame_payload(&payload)
            .unwrap_err()
            .code,
        "FRAME_PAYLOAD_TOO_LARGE"
    );
    drop(payload);
    let mut decoder = protocol::WireFrameDecoder::new(256);
    assert_eq!(
        decoder.push(&[0x06, 0, 0, 1, 1]).unwrap_err().code,
        "FRAME_PAYLOAD_TOO_LARGE"
    );
    assert_eq!(decoder.buffered_bytes(), 5);
    decoder.reset();
    assert_eq!(decoder.push(&[0x06, 0, 0, 0, 0]).unwrap().len(), 1);

    assert_eq!(
        protocol::decode_json_frame_payload(&[]).unwrap_err().code,
        "FRAME_PAYLOAD_EMPTY"
    );
    assert_eq!(
        protocol::decode_json_frame_payload(b"{\x00}")
            .unwrap_err()
            .code,
        "FRAME_JSON_INVALID"
    );
    for payload in [&[][..], &[0][..], &[0, 3, b'{', b'}'][..]] {
        assert_eq!(
            protocol::decode_hybrid_frame_payload(payload)
                .unwrap_err()
                .code,
            "HYBRID_FRAME_TRUNCATED"
        );
    }
    assert_eq!(
        protocol::decode_hybrid_frame_payload(&[0, 1, b'x'])
            .unwrap_err()
            .code,
        "HYBRID_HEADER_INVALID"
    );

    let header_at_limit = Value::String("x".repeat(u16::MAX as usize - 2));
    let encoded =
        protocol::encode_hybrid_frame(protocol::frame_type::BUNDLE_CHUNK, &header_at_limit, b"x")
            .unwrap();
    assert_eq!(
        &encoded[protocol::FRAME_HEADER_BYTES..protocol::FRAME_HEADER_BYTES + 2],
        &[0xff, 0xff]
    );
    let oversized_header = Value::String("x".repeat(u16::MAX as usize - 1));
    assert_eq!(
        protocol::encode_hybrid_frame(protocol::frame_type::BUNDLE_CHUNK, &oversized_header, &[])
            .unwrap_err()
            .code,
        "HYBRID_HEADER_TOO_LARGE",
    );
}

#[test]
fn fixed_aead_hmac_manifest_and_ring_digests() {
    let envelope = fixed_envelope();
    assert_eq!(
        crypto::build_envelope_aad(&envelope).unwrap(),
        "CAT-ENV-V1|relay-vector-01|edge:甲|machine:beta|agent_peer|1795934400123".as_bytes()
    );
    assert_eq!(
        crypto::decrypt_relay_payload(SECRET, &envelope, PLAIN.len()).unwrap(),
        PLAIN
    );
    assert_eq!(crypto::sha256_hex(PLAIN), PLAIN_SHA256);
    let auth = crypto::compute_auth_hmac(
        SECRET,
        "fixed-challenge",
        "edge:甲",
        "dev-synthetic",
        "peer",
        TIMESTAMP_MS,
    );
    assert!(crypto::timing_safe_equal_hex(&auth, AUTH_HMAC));
    assert!(crypto::verify_auth_hmac(
        SECRET,
        "fixed-challenge",
        "edge:甲",
        "dev-synthetic",
        "peer",
        TIMESTAMP_MS,
        &AUTH_HMAC.to_ascii_uppercase()
    ));
    assert!(!crypto::verify_auth_hmac(
        SECRET,
        "wrong-challenge",
        "edge:甲",
        "dev-synthetic",
        "peer",
        TIMESTAMP_MS,
        AUTH_HMAC
    ));
    for malformed in ["", "a", "GG", "é", "00ab "] {
        assert!(!crypto::timing_safe_equal_hex(malformed, malformed));
    }

    let item = crypto::compute_item_digest_hex("relay-vector-01", PLAIN_SHA256);
    let track = hex::encode(crypto::compute_state_digest_bytes(&state()));
    assert_eq!(
        item,
        "e392b4a0eaee2327da09aa9e009dd202d04c6fe1a34cbd62bd4fc0301051cd12"
    );
    assert_eq!(
        track,
        "2268ec1e669183cf8232171bf15ea39d3c21f3600b5ad9f85603f55b414be32e"
    );
    assert_eq!(
        crypto::xor_digests_hex(&[&item, &track]).unwrap(),
        "c1fa58be8c7fa0e8583bbd85f1c3719fec6d9c81a816649aeb4c356b511a2e3c"
    );
    assert_eq!(
        crypto::xor_digests_hex(&[]).unwrap(),
        protocol::ZERO_XOR_HEX
    );
    assert!(crypto::xor_digests_hex(&["00"]).is_err());

    let unsigned = manifest();
    let canonical = crypto::canonical_manifest_body(&unsigned);
    assert_eq!(
        canonical,
        r#"{"entities":{"test":{"limits":{"2":1e-7,"10":1e+21,"02":0,"A":{"a":"中文","z":"ß","𐀀":"astral","":"bmp"}},"roles":["test"]}},"nodes":[{"endpoints":["tls://a.invalid:7"],"node_id":"a","weight":2},{"endpoints":["tls://z.invalid:8"],"node_id":"z","weight":1}],"tombstones":[{"deleted_at_ms":30,"kind":"entity","target_id":"u"},{"deleted_at_ms":21,"kind":"node","target_id":"x"},{"deleted_at_ms":22,"kind":"node","target_id":"x"}]}"#
    );
    let mut signed = crypto::sign_cluster_manifest(SECRET, &unsigned).unwrap();
    assert!(crypto::timing_safe_equal_hex(
        signed["signature_hmac"].as_str().unwrap(),
        "34191981840797ef3fe1dc0344f02e62ac8aee76608f68fd58ffafeea8a2aa8c"
    ));
    assert!(crypto::verify_cluster_manifest(SECRET, &signed));
    signed["nodes"].as_array_mut().unwrap().reverse();
    assert!(crypto::verify_cluster_manifest(SECRET, &signed));
    signed["nodes"][0]["weight"] = json!(42);
    assert!(!crypto::verify_cluster_manifest(SECRET, &signed));
    let mut malformed = manifest();
    malformed["epoch"] = json!(9_007_199_254_740_992u64);
    assert!(crypto::sign_cluster_manifest(SECRET, &malformed).is_err());
}

#[test]
fn envelope_tampering_and_decompression_limits_fail_closed() {
    let original = fixed_envelope();
    for (key, changed, code) in [
        (
            "from_peer",
            json!("synthetic-wrong-peer"),
            "AEAD_AUTH_FAILED",
        ),
        ("nonce_hex", json!("not-a-nonce"), "AEAD_NONCE_INVALID"),
        (
            "ciphertext_b64",
            json!("bad/base64#"),
            "AEAD_CIPHERTEXT_INVALID",
        ),
        ("ciphertext_b64", json!("AA=="), "AEAD_CIPHERTEXT_TRUNCATED"),
        (
            "plain_sha256",
            json!("not-a-digest"),
            "PLAIN_SHA256_INVALID",
        ),
        (
            "plain_sha256",
            json!("00".repeat(32)),
            "PLAIN_SHA256_MISMATCH",
        ),
        (
            "compression",
            json!("unknown-synthetic-compression"),
            "UNSUPPORTED_COMPRESSION",
        ),
    ] {
        let mut envelope = original.clone();
        envelope[key] = changed;
        let error = crypto::decrypt_relay_payload(SECRET, &envelope, 32).unwrap_err();
        assert_eq!(error.code, code);
        assert!(!error.to_string().contains(SECRET));
        assert!(!error
            .to_string()
            .contains(original["ciphertext_b64"].as_str().unwrap()));
    }
    let mut changed = original.clone();
    let mut ciphertext = BASE64
        .decode(changed["ciphertext_b64"].as_str().unwrap())
        .unwrap();
    *ciphertext.last_mut().unwrap() ^= 0x40;
    changed["ciphertext_b64"] = json!(BASE64.encode(ciphertext));
    assert_eq!(
        crypto::decrypt_relay_payload(SECRET, &changed, 32)
            .unwrap_err()
            .code,
        "AEAD_AUTH_FAILED"
    );
    let mut unsigned = original.clone();
    unsigned.as_object_mut().unwrap().remove("plain_sha256");
    assert_eq!(
        crypto::decrypt_relay_payload(SECRET, &unsigned, 32)
            .unwrap_err()
            .code,
        "PLAIN_SHA256_INVALID"
    );
    assert_eq!(
        crypto::decrypt_relay_payload(SECRET, &original, PLAIN.len() - 1)
            .unwrap_err()
            .code,
        "PAYLOAD_TOO_LARGE"
    );

    let plain = b"synthetic block boundary".repeat(3_000);
    for (compression, want_code) in [
        ("lz4", "LZ4_OUTPUT_TOO_LARGE"),
        ("deflate", "PAYLOAD_TOO_LARGE"),
    ] {
        let fields =
            crypto::encrypt_relay_payload(SECRET, &envelope_identity(), &plain, compression)
                .unwrap();
        let envelope = envelope_with_fields(&fields);
        assert!(crypto::decrypt_relay_payload(SECRET, &envelope, plain.len()).unwrap() == plain);
        assert_eq!(
            crypto::decrypt_relay_payload(SECRET, &envelope, plain.len() - 1)
                .unwrap_err()
                .code,
            want_code
        );
        let mut compressed = crypto::compress_payload(&plain, compression).unwrap();
        compressed.pop();
        assert!(crypto::decompress_payload(&compressed, compression, plain.len()).is_err());
    }
    assert_eq!(crypto::compress_payload(b"", "lz4").unwrap(), [0, 0, 0, 0]);
    assert!(crypto::decompress_payload(&[0, 0, 0, 0], "lz4", 0)
        .unwrap()
        .is_empty());
    assert_eq!(
        crypto::decompress_payload(&[0, 0, 0, 0, 0], "lz4", 0)
            .unwrap_err()
            .code,
        "LZ4_CORRUPT_DATA"
    );
    assert_eq!(
        crypto::decompress_payload(&[0xff; 4], "lz4", 32)
            .unwrap_err()
            .code,
        "LZ4_OUTPUT_TOO_LARGE"
    );
    assert_eq!(
        crypto::decompress_payload(&[1, 0, 0, 0, 0], "lz4", 32)
            .unwrap_err()
            .code,
        "LZ4_SIZE_MISMATCH"
    );
    let mut deflate_with_trailer = crypto::compress_payload(b"data", "deflate").unwrap();
    deflate_with_trailer.push(0);
    assert_eq!(
        crypto::decompress_payload(&deflate_with_trailer, "deflate", 32)
            .unwrap_err()
            .code,
        "DEFLATE_CORRUPT_DATA"
    );
}

fn state_cases() -> Vec<(Option<Value>, Value, bool)> {
    vec![
        (None, json!({"stage":1}), true),
        (None, json!({"stage":6}), false),
        (None, json!({"stage":1.5}), false),
        (None, json!({"stage":" 0x5 ","ack_seq":"2"}), true),
        (None, json!(null), false),
        (
            Some(json!({"stage":4,"ack_seq":20})),
            json!({"stage":3,"ack_seq":21}),
            false,
        ),
        (
            Some(json!({"stage":4,"ack_seq":20,"result":"done"})),
            json!({"stage":5,"ack_seq":2}),
            true,
        ),
        (
            Some(json!({"stage":5,"ack_seq":20,"result":"done"})),
            json!({"stage":5,"ack_seq":21}),
            false,
        ),
        (
            Some(json!({"stage":5,"ack_seq":20,"result":"processing"})),
            json!({"stage":5,"ack_seq":"20","result":"done"}),
            true,
        ),
        (
            Some(json!({"stage":5,"ack_seq":20,"result":"processing"})),
            json!({"stage":5,"ack_seq":20,"result":"failed"}),
            true,
        ),
        (
            Some(json!({"stage":5,"ack_seq":20,"result":"processing"})),
            json!({"stage":5,"ack_seq":20,"result":"processing"}),
            false,
        ),
        (
            Some(json!({"stage":5})),
            json!({"stage":5,"ack_seq":null,"result":"done"}),
            false,
        ),
        (
            Some(json!({"stage":3,"ack_seq":4})),
            json!({"stage":3,"ack_seq":5}),
            true,
        ),
        (
            Some(json!({"stage":3,"ack_seq":4})),
            json!({"stage":3,"ack_seq":3}),
            false,
        ),
        (
            Some(json!({"stage":3,"ack_seq":4})),
            json!({"stage":3,"ack_seq":"not-a-number"}),
            true,
        ),
    ]
}

#[test]
fn state_track_advance_matches_terminal_and_sequence_rules() {
    for (current, incoming, expected) in state_cases() {
        assert_eq!(
            protocol::should_advance_state_track(current.as_ref(), &incoming),
            expected
        );
    }
}

const NODE_PARITY: &str = r#"
import { readFileSync } from "node:fs";
import * as crypto from "./src/crypto.mjs";
import * as wire from "./src/protocol.mjs";

let step = "stdin";
function check(value) {
  if (!value) throw new Error("parity assertion");
}
try {
  const input = JSON.parse(readFileSync(0, "utf-8"));
  const secret = "synthetic-relay-key/校验";
  step = "wire";
  check(input.preface === wire.WIRE_PREFACE.toString("hex"));
  check(input.lanPreface === wire.LAN_WIRE_PREFACE.toString("hex"));
  check(input.maxFrameBytes === wire.MAX_FRAME_PAYLOAD_BYTES);
  check(input.chunkSizes[0] === wire.BUNDLE_CHUNK_BYTES);
  check(input.chunkSizes[1] === wire.BUNDLE_UPLOAD_CHUNK_BYTES);
  const coreCloudTypes = Object.values(wire.FRAME_TYPES).filter((v) => v < 64 || v === 127);
  check(JSON.stringify(input.cloudTypes) === JSON.stringify(coreCloudTypes));
  check(JSON.stringify(input.lanTypes) === JSON.stringify(Object.values(wire.LAN_FRAME_TYPES)));
  const rustWire = Buffer.from(input.rustWire, "hex");
  const decoder = new wire.WireFrameDecoder();
  const frames = [...decoder.push(rustWire.subarray(0, 2)), ...decoder.push(rustWire.subarray(2))];
  check(frames.length === 2 && decoder.bufferedBytes === 0);
  check(frames[0].frameType === wire.FRAME_TYPES.PING);
  check(wire.decodeJsonFramePayload(frames[0].payload).seq === 7);
  check(frames[1].frameType === wire.LAN_FRAME_TYPES.BUNDLE_CHUNK);
  const hybrid = wire.decodeHybridFramePayload(frames[1].payload);
  check(hybrid.header.offset === 65536 && hybrid.data.equals(Buffer.from([0, 255, 58])));
  const nodeWire = Buffer.concat([
    wire.encodeJsonFrame(wire.FRAME_TYPES.PONG, {seq: 8}),
    wire.encodeHybridFrame(wire.FRAME_TYPES.BUNDLE_CHUNK, {offset: 262144}, Buffer.from([255, 0, 127])),
  ]);
  step = "authenticated-payload";
  const encrypted = input.cases.map(({payloadHex, requested, expected, fields}) => {
    const plain = Buffer.from(payloadHex, "hex");
    check(fields.compression === expected);
    const envelope = {...input.identity, ...fields};
    const decoded = crypto.decryptRelayPayload({
      clusterSecret: secret, envelope, parseJson: false,
    });
    check(decoded.rawBytes.equals(plain));
    return crypto.encryptRelayPayload({
      clusterSecret: secret, ...input.identity, payload: plain, compression: requested,
    });
  });
  step = "digests-manifest-state";
  check(crypto.verifyClusterManifest(secret, input.manifest));
  check(crypto.canonicalManifestBody(input.manifest) === input.canonical);
  check(crypto.computeItemDigestHex(input.identity.msg_id, input.plainDigest) === input.itemDigest);
  check(crypto.computeStateDigestBytes(input.state).toString("hex") === input.stateDigest);
  check(crypto.xorDigestsHex([input.itemDigest, input.stateDigest]) === input.xorDigest);
  for (const [current, incoming, advances] of input.stateCases) {
    check(wire.shouldAdvanceStateTrack(current, incoming) === advances);
  }
  const auth = crypto.computeAuthHmac(secret, {
    challenge: "fixed-challenge", peer_id: input.identity.from_peer,
    machine_id: "dev-synthetic", role: "peer", timestamp_ms: input.identity.created_at_ms,
  });
  process.stdout.write(JSON.stringify({
    encrypted, nodeWire: nodeWire.toString("hex"), auth,
    manifest: crypto.signClusterManifest(secret, input.manifest),
  }));
} catch {
  process.stderr.write("Node relay parity failed at " + step + "\n");
  process.exitCode = 1;
}
"#;

#[test]
fn actual_node_subprocess_roundtrips_wire_crypto_and_manifest_both_directions() {
    let cloud_relay = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cloud-relay");
    let ping = protocol::encode_json_frame(protocol::frame_type::PING, &json!({"seq":7})).unwrap();
    let hybrid = protocol::encode_hybrid_frame(
        protocol::lan_frame_type::BUNDLE_CHUNK,
        &json!({"offset":65536}),
        &[0, 255, 58],
    )
    .unwrap();
    let identity = envelope_identity();
    let plain_cases = [
        ("none", "none", PLAIN.to_vec()),
        ("lz4", "lz4", b"repetitive synthetic bytes".repeat(2_800)),
        (
            "deflate",
            "deflate",
            b"repetitive synthetic bytes".repeat(2_800),
        ),
        ("auto", "lz4", b"auto compression threshold".repeat(100)),
        ("auto", "none", PLAIN.to_vec()),
        ("lz4", "lz4", Vec::new()),
        ("deflate", "deflate", Vec::new()),
    ];
    let cases = plain_cases.iter().map(|(requested, expected, plain)| {
        let fields = crypto::encrypt_relay_payload(SECRET, &identity, plain, requested).unwrap();
        assert_eq!(fields.as_object().unwrap().len(), 4);
        json!({"payloadHex":hex::encode(plain),"requested":requested,"expected":expected,"fields":fields})
    }).collect::<Vec<_>>();
    let item_digest = crypto::compute_item_digest_hex("relay-vector-01", PLAIN_SHA256);
    let state_digest = hex::encode(crypto::compute_state_digest_bytes(&state()));
    let signed_manifest = crypto::sign_cluster_manifest(SECRET, &manifest()).unwrap();
    let input = json!({
        "rustWire": hex::encode([ping, hybrid].concat()),
        "preface": hex::encode(protocol::WIRE_PREFACE),
        "lanPreface": hex::encode(protocol::LAN_WIRE_PREFACE),
        "maxFrameBytes": protocol::MAX_FRAME_PAYLOAD_BYTES,
        "chunkSizes": [protocol::BUNDLE_CHUNK_BYTES, protocol::BUNDLE_UPLOAD_CHUNK_BYTES],
        "cloudTypes": [
            frame_type::SERVER_HELLO, frame_type::CLIENT_AUTH, frame_type::AUTH_OK,
            frame_type::TOPOLOGY_UPDATE, frame_type::DRAIN_NOTICE, frame_type::PING,
            frame_type::PONG, frame_type::PEER_PRESENCE, frame_type::RELAY_ENVELOPE,
            frame_type::ENVELOPE_ACK, frame_type::STATE_TRACK_UPDATE, frame_type::RANGE_SYNC_REQ,
            frame_type::RANGE_SYNC_RES, frame_type::BUNDLE_UPLOAD_INIT, frame_type::BUNDLE_CHUNK,
            frame_type::BUNDLE_COMPLETE, frame_type::BUNDLE_DOWNLOAD_REQ, frame_type::BUNDLE_DOWNLOAD_RES,
            frame_type::BUNDLE_RELEASE_ACK, frame_type::ADMIN_CONTROL, frame_type::ADMIN_RESULT,
            frame_type::ERROR_FRAME,
        ],
        "lanTypes": [
            lan_frame_type::HELLO, lan_frame_type::AUTH, lan_frame_type::AUTH_OK,
            lan_frame_type::PING, lan_frame_type::PONG, lan_frame_type::BUNDLE_INIT,
            lan_frame_type::BUNDLE_READY, lan_frame_type::BUNDLE_CHUNK, lan_frame_type::BUNDLE_FINISH,
            lan_frame_type::BUNDLE_ACK, lan_frame_type::BUNDLE_CANCEL, lan_frame_type::ERROR,
        ],
        "identity": identity,
        "manifest": signed_manifest,
        "canonical": crypto::canonical_manifest_body(&signed_manifest),
        "state": state(),
        "plainDigest": PLAIN_SHA256,
        "itemDigest": item_digest,
        "stateDigest": state_digest,
        "xorDigest": crypto::xor_digests_hex(&[&item_digest, &state_digest]).unwrap(),
        "stateCases": state_cases(),
        "cases": cases,
    });
    let mut node = Command::new("node");
    node.env_clear();
    for name in ["PATH", "SYSTEMROOT", "WINDIR", "PATHEXT"] {
        if let Some(value) = std::env::var_os(name) {
            node.env(name, value);
        }
    }
    let mut child = node
        .current_dir(&cloud_relay)
        .args(["--input-type=module", "--eval", NODE_PARITY])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("Node is required to check the real relay implementation");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&input).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let returned: Value =
        serde_json::from_slice(&output.stdout).expect("Node parity returned invalid JSON");
    assert!(crypto::timing_safe_equal_hex(
        returned["auth"].as_str().unwrap(),
        AUTH_HMAC
    ));
    assert!(crypto::verify_cluster_manifest(
        SECRET,
        &returned["manifest"]
    ));
    let node_encrypted = returned["encrypted"].as_array().unwrap();
    assert_eq!(node_encrypted.len(), plain_cases.len());
    for ((_, expected, plain), fields) in plain_cases.iter().zip(node_encrypted) {
        assert_eq!(fields["compression"].as_str().unwrap(), *expected);
        let decrypted =
            crypto::decrypt_relay_payload(SECRET, &envelope_with_fields(fields), plain.len())
                .unwrap();
        assert!(decrypted == *plain);
    }

    let wire = hex::decode(returned["nodeWire"].as_str().unwrap()).unwrap();
    let mut decoder = protocol::WireFrameDecoder::default();
    let mut frames = Vec::new();
    for chunk in wire.chunks(3) {
        frames.extend(decoder.push(chunk).unwrap());
    }
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].frame_type, protocol::frame_type::PONG);
    assert_eq!(
        protocol::decode_json_frame_payload(&frames[0].payload).unwrap(),
        json!({"seq":8})
    );
    assert_eq!(frames[1].frame_type, protocol::frame_type::BUNDLE_CHUNK);
    let (header, body) = protocol::decode_hybrid_frame_payload(&frames[1].payload).unwrap();
    assert_eq!(header, json!({"offset":262144}));
    assert_eq!(body, &[255, 0, 127]);
    assert_eq!(decoder.buffered_bytes(), 0);
}
