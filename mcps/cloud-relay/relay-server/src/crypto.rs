use std::collections::BTreeMap;
use std::io::{Read, Write};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use hmac::{Hmac, Mac};
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};

use crate::protocol::{ClusterManifest, EntityConfig, NodeDescriptor, TombstoneRecord};

type HmacSha256 = Hmac<Sha256>;

const MAX_DECOMPRESSED_BYTES: usize = 16 * 1024 * 1024;

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

pub fn hmac_sha256_hex(key: &[u8], msg: &[u8]) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(msg);
    hex::encode(mac.finalize().into_bytes())
}

pub fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn compute_auth_hmac(
    cluster_secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
) -> String {
    let msg = format!(
        "CAT-AUTH-V1|{}|{}|{}|{}|{}",
        challenge, peer_id, machine_id, role, timestamp_ms
    );
    hmac_sha256_hex(cluster_secret.as_bytes(), msg.as_bytes())
}

pub fn verify_auth_hmac(
    cluster_secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
    provided_hmac: &str,
) -> bool {
    let expected = compute_auth_hmac(
        cluster_secret,
        challenge,
        peer_id,
        machine_id,
        role,
        timestamp_ms,
    );
    ct_eq(
        expected.as_bytes(),
        provided_hmac.trim().to_ascii_lowercase().as_bytes(),
    )
}

pub fn derive_entity_aead_key(cluster_secret: &str, target_entity: &str) -> [u8; 32] {
    let input = format!("CAT-AEAD-KEY-V1|{}|{}", cluster_secret, target_entity);
    sha256_bytes(input.as_bytes())
}

pub fn derive_access_pin_token(entity_id: &str, access_pin: &str) -> String {
    let input = format!("CAT-PIN-V1|{}|{}", entity_id, access_pin);
    sha256_hex(input.as_bytes())
}

pub fn derive_pin_verifier_hash(access_token: &str) -> String {
    let input = format!("CAT-VERIFY-V1|{}", access_token);
    sha256_hex(input.as_bytes())
}

pub fn verify_access_token(provided_token: &str, expected_pin_verifier_hash: &str) -> bool {
    let actual = derive_pin_verifier_hash(provided_token);
    ct_eq(
        actual.as_bytes(),
        expected_pin_verifier_hash
            .trim()
            .to_ascii_lowercase()
            .as_bytes(),
    )
}

pub fn build_envelope_aad(
    msg_id: &str,
    from_peer: &str,
    target_entity: &str,
    origin_kind: &str,
    created_at_ms: i64,
) -> Vec<u8> {
    format!(
        "CAT-ENV-V1|{}|{}|{}|{}|{}",
        msg_id, from_peer, target_entity, origin_kind, created_at_ms
    )
    .into_bytes()
}

pub fn compress_bytes(compression: &str, raw: &[u8]) -> Result<Vec<u8>, String> {
    match compression {
        "none" | "" => Ok(raw.to_vec()),
        "lz4" => Ok(lz4_flex::block::compress_prepend_size(raw)),
        "deflate" => {
            let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
            encoder
                .write_all(raw)
                .map_err(|e| format!("deflate write error: {e}"))?;
            encoder
                .finish()
                .map_err(|e| format!("deflate finish error: {e}"))
        }
        other => Err(format!("unsupported compression '{other}'")),
    }
}

pub fn decompress_bytes(compression: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    match compression {
        "none" | "" => Ok(data.to_vec()),
        "lz4" => {
            if data.len() < 4 {
                return Err("lz4 payload shorter than 4-byte size prefix".to_string());
            }
            let expected_len = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
            if expected_len > MAX_DECOMPRESSED_BYTES {
                return Err(format!(
                    "lz4 decompressed size {expected_len} exceeds limit {MAX_DECOMPRESSED_BYTES}"
                ));
            }
            lz4_flex::block::decompress_size_prepended(data)
                .map_err(|e| format!("lz4 decompress error: {e}"))
        }
        "deflate" => {
            let mut decoder = DeflateDecoder::new(data).take((MAX_DECOMPRESSED_BYTES + 1) as u64);
            let mut out = Vec::new();
            decoder
                .read_to_end(&mut out)
                .map_err(|e| format!("deflate decompress error: {e}"))?;
            if out.len() > MAX_DECOMPRESSED_BYTES {
                return Err(format!(
                    "deflate decompressed size exceeds limit {MAX_DECOMPRESSED_BYTES}"
                ));
            }
            Ok(out)
        }
        other => Err(format!("unsupported compression '{other}'")),
    }
}

#[derive(Clone, Debug)]
pub struct EncryptedPayload {
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_relay_payload(
    cluster_secret: &str,
    msg_id: &str,
    from_peer: &str,
    target_entity: &str,
    origin_kind: &str,
    created_at_ms: i64,
    compression: &str,
    plain_json_bytes: &[u8],
) -> Result<EncryptedPayload, String> {
    let plain_sha256 = sha256_hex(plain_json_bytes);
    let compressed = compress_bytes(compression, plain_json_bytes)?;
    let key_bytes = derive_entity_aead_key(cluster_secret, target_entity);
    let aad = build_envelope_aad(msg_id, from_peer, target_entity, origin_kind, created_at_ms);

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &compressed,
                aad: &aad,
            },
        )
        .map_err(|e| format!("AEAD encrypt failed: {e}"))?;

    Ok(EncryptedPayload {
        nonce_hex: hex::encode(nonce_bytes),
        ciphertext_b64: B64.encode(&ciphertext),
        plain_sha256,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn decrypt_relay_payload(
    cluster_secret: &str,
    msg_id: &str,
    from_peer: &str,
    target_entity: &str,
    origin_kind: &str,
    created_at_ms: i64,
    compression: &str,
    nonce_hex: &str,
    ciphertext_b64: &str,
    expected_plain_sha256: Option<&str>,
) -> Result<Vec<u8>, String> {
    let nonce_vec = hex::decode(nonce_hex).map_err(|e| format!("invalid nonce_hex: {e}"))?;
    if nonce_vec.len() != 12 {
        return Err(format!("invalid nonce length: {}", nonce_vec.len()));
    }
    let ciphertext = B64
        .decode(ciphertext_b64)
        .map_err(|e| format!("invalid ciphertext_b64: {e}"))?;

    let key_bytes = derive_entity_aead_key(cluster_secret, target_entity);
    let aad = build_envelope_aad(msg_id, from_peer, target_entity, origin_kind, created_at_ms);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));
    let compressed = cipher
        .decrypt(
            Nonce::from_slice(&nonce_vec),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "AEAD decrypt/auth failed".to_string())?;

    let raw = decompress_bytes(compression, &compressed)?;
    if let Some(expected) = expected_plain_sha256 {
        let actual = sha256_hex(&raw);
        if !ct_eq(
            actual.as_bytes(),
            expected.trim().to_ascii_lowercase().as_bytes(),
        ) {
            return Err("plain_sha256 mismatch after decrypt".to_string());
        }
    }
    Ok(raw)
}

pub fn compute_item_digest(msg_id: &str, plain_sha256: &str) -> [u8; 32] {
    let input = format!("{}|{}", msg_id, plain_sha256);
    sha256_bytes(input.as_bytes())
}

pub fn compute_state_digest(
    msg_id: &str,
    reporter_peer: &str,
    stage: u8,
    ack_seq: u64,
    result: Option<&str>,
) -> [u8; 32] {
    let input = format!(
        "CAT-STATE-DIGEST-V1|{}|{}|{}|{}|{}",
        msg_id,
        reporter_peer,
        stage,
        ack_seq,
        result.unwrap_or("")
    );
    sha256_bytes(input.as_bytes())
}

pub fn xor_in_place(acc: &mut [u8; 32], item: &[u8; 32]) {
    for (a, b) in acc.iter_mut().zip(item.iter()) {
        *a ^= *b;
    }
}

pub fn canonical_manifest_body_json(
    nodes: &[NodeDescriptor],
    entities: &BTreeMap<String, EntityConfig>,
    tombstones: &[TombstoneRecord],
) -> String {
    let mut sorted_nodes = nodes.to_vec();
    sorted_nodes.sort_by(|a, b| a.node_id.cmp(&b.node_id));

    let mut sorted_tombstones = tombstones.to_vec();
    sorted_tombstones.sort_by(|a, b| {
        (&a.kind, &a.target_id, a.deleted_at_ms).cmp(&(&b.kind, &b.target_id, b.deleted_at_ms))
    });

    // serde_json::Value objects use BTreeMap internally, so all nested keys
    // are recursively serialized in ASCII lexicographical order with no whitespace.
    let canonical = serde_json::json!({
        "entities": entities,
        "nodes": sorted_nodes,
        "tombstones": sorted_tombstones,
    });
    serde_json::to_string(&canonical).expect("canonical manifest serialization is infallible")
}

pub fn compute_manifest_hmac(
    cluster_secret: &str,
    epoch: u64,
    nodes: &[NodeDescriptor],
    entities: &BTreeMap<String, EntityConfig>,
    tombstones: &[TombstoneRecord],
) -> String {
    let body = canonical_manifest_body_json(nodes, entities, tombstones);
    let msg = format!("CAT-MANIFEST-V1|{}|{}", epoch, body);
    hmac_sha256_hex(cluster_secret.as_bytes(), msg.as_bytes())
}

pub fn sign_manifest(cluster_secret: &str, manifest: &mut ClusterManifest) {
    manifest.sort_canonical();
    manifest.signature_hmac = compute_manifest_hmac(
        cluster_secret,
        manifest.epoch,
        &manifest.nodes,
        &manifest.entities,
        &manifest.tombstones,
    );
}

pub fn verify_manifest_hmac(cluster_secret: &str, manifest: &ClusterManifest) -> bool {
    let expected = compute_manifest_hmac(
        cluster_secret,
        manifest.epoch,
        &manifest.nodes,
        &manifest.entities,
        &manifest.tombstones,
    );
    ct_eq(
        expected.as_bytes(),
        manifest.signature_hmac.trim().to_ascii_lowercase().as_bytes(),
    )
}

pub fn verify_github_signature(github_secret: &str, body: &[u8], header_value: &str) -> bool {
    let Some(sig_hex) = header_value.trim().strip_prefix("sha256=") else {
        return false;
    };
    let expected = hmac_sha256_hex(github_secret.as_bytes(), body);
    ct_eq(
        expected.as_bytes(),
        sig_hex.trim().to_ascii_lowercase().as_bytes(),
    )
}

pub fn compute_health_auth_token(cluster_secret: &str) -> String {
    let input = format!("CAT-HEALTH|{cluster_secret}");
    sha256_hex(input.as_bytes())
}

pub fn verify_health_auth_token(cluster_secret: &str, provided: &str) -> bool {
    let expected = compute_health_auth_token(cluster_secret);
    ct_eq(
        expected.as_bytes(),
        provided.trim().to_ascii_lowercase().as_bytes(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{EndpointDescriptor, NodeState, RemoteRelayDescriptor};

    #[test]
    fn aead_roundtrip_all_compressions() {
        let payload = br#"{"op":"message","body":"hello cloud relay! hello cloud relay! hello cloud relay!"}"#;
        for comp in ["none", "lz4", "deflate"] {
            let enc = encrypt_relay_payload(
                "secret-123",
                "msg_1",
                "M_dev",
                "M_train",
                "agent_peer",
                1_795_934_400_000,
                comp,
                payload,
            )
            .unwrap();
            assert_eq!(enc.nonce_hex.len(), 24);
            assert_eq!(enc.plain_sha256.len(), 64);

            let dec = decrypt_relay_payload(
                "secret-123",
                "msg_1",
                "M_dev",
                "M_train",
                "agent_peer",
                1_795_934_400_000,
                comp,
                &enc.nonce_hex,
                &enc.ciphertext_b64,
                Some(&enc.plain_sha256),
            )
            .unwrap();
            assert_eq!(dec, payload);

            // Tampering AAD (target_entity) must fail auth.
            let bad = decrypt_relay_payload(
                "secret-123",
                "msg_1",
                "M_dev",
                "M_other",
                "agent_peer",
                1_795_934_400_000,
                comp,
                &enc.nonce_hex,
                &enc.ciphertext_b64,
                None,
            );
            assert!(bad.is_err());
        }
    }

    #[test]
    fn xor_digest_is_order_independent_and_self_canceling() {
        let d1 = compute_item_digest("msg_a", "aaaa");
        let d2 = compute_item_digest("msg_b", "bbbb");
        let mut acc1 = [0u8; 32];
        xor_in_place(&mut acc1, &d1);
        xor_in_place(&mut acc1, &d2);

        let mut acc2 = [0u8; 32];
        xor_in_place(&mut acc2, &d2);
        xor_in_place(&mut acc2, &d1);
        assert_eq!(acc1, acc2);

        xor_in_place(&mut acc1, &d1);
        xor_in_place(&mut acc1, &d2);
        assert_eq!(acc1, [0u8; 32]);
    }

    #[test]
    fn manifest_canonical_json_and_hmac() {
        let mut entities = BTreeMap::new();
        entities.insert(
            "L_board".to_string(),
            EntityConfig {
                pin_verifier_hash: None,
            },
        );
        let mut manifest = ClusterManifest {
            epoch: 2,
            updated_at_ms: 1_795_934_400_000,
            nodes: vec![
                NodeDescriptor {
                    node_id: "node-b".to_string(),
                    endpoints: vec![EndpointDescriptor {
                        host: "127.0.0.1".to_string(),
                        port: 19444,
                        high_bandwidth: false,
                        servername: None,
                    }],
                    cert_sha256: "b".repeat(64),
                    state: NodeState::Active,
                    priority: 100,
                    remote_relay: None,
                },
                NodeDescriptor {
                    node_id: "node-a".to_string(),
                    endpoints: vec![EndpointDescriptor {
                        host: "127.0.0.1".to_string(),
                        port: 19443,
                        high_bandwidth: true,
                        servername: None,
                    }],
                    cert_sha256: "a".repeat(64),
                    state: NodeState::Active,
                    priority: 100,
                    remote_relay: None,
                },
            ],
            entities,
            tombstones: vec![],
            signature_hmac: String::new(),
        };
        sign_manifest("cluster-sec", &mut manifest);
        assert_eq!(manifest.nodes[0].node_id, "node-a");
        assert!(verify_manifest_hmac("cluster-sec", &manifest));
        assert!(!verify_manifest_hmac("wrong-sec", &manifest));

        let canonical = canonical_manifest_body_json(
            &manifest.nodes,
            &manifest.entities,
            &manifest.tombstones,
        );
        assert!(canonical.starts_with(r#"{"entities":{"L_board":{"pin_verifier_hash":null}},"nodes":[{"cert_sha256":""#));
    }

    #[test]
    fn manifest_v180_cross_language_golden_hmac_matches_node() {
        let mut entities = BTreeMap::new();
        entities.insert(
            "P_owner".to_string(),
            EntityConfig {
                pin_verifier_hash: None,
            },
        );
        let mut manifest_new = ClusterManifest {
            epoch: 7,
            updated_at_ms: 1_796_500_000_000,
            nodes: vec![NodeDescriptor {
                node_id: "node-dyn".to_string(),
                endpoints: vec![EndpointDescriptor {
                    host: "198.51.100.10".to_string(),
                    port: 443,
                    high_bandwidth: true,
                    servername: Some("catrelay-v1.internal".to_string()),
                }],
                cert_sha256: "a".repeat(64),
                state: NodeState::Active,
                priority: 120,
                remote_relay: Some(RemoteRelayDescriptor {
                    port: 8443,
                    sni: "catremote-v1.internal".to_string(),
                    cert_sha256: "b".repeat(64),
                }),
            }],
            entities,
            tombstones: vec![],
            signature_hmac: String::new(),
        };
        sign_manifest("cluster-sec-v180", &mut manifest_new);
        assert_eq!(
            manifest_new.signature_hmac,
            "8603c26d4af203cf09a06f9fb73281f1e8f9341972017dc57ad42cf904700dcf"
        );

        let mut manifest_legacy = ClusterManifest {
            epoch: 7,
            updated_at_ms: 1_796_500_000_000,
            nodes: vec![NodeDescriptor {
                node_id: "node-legacy".to_string(),
                endpoints: vec![EndpointDescriptor {
                    host: "198.51.100.20".to_string(),
                    port: 80,
                    high_bandwidth: false,
                    servername: None,
                }],
                cert_sha256: "c".repeat(64),
                state: NodeState::Active,
                priority: 100,
                remote_relay: None,
            }],
            entities: BTreeMap::new(),
            tombstones: vec![],
            signature_hmac: String::new(),
        };
        sign_manifest("cluster-sec-v180", &mut manifest_legacy);
        assert_eq!(
            manifest_legacy.signature_hmac,
            "f7e5248dd2157f633ba0c13e760dff1eb5bc3908bebbe794811175ea4a489ff2"
        );
    }

    #[test]
    fn access_pin_and_github_sig() {
        let token = derive_access_pin_token("L_secret", "123456");
        let verifier = derive_pin_verifier_hash(&token);
        assert!(verify_access_token(&token, &verifier));
        assert!(!verify_access_token("wrong", &verifier));

        let body = br#"{"action":"opened"}"#;
        let sig = format!("sha256={}", hmac_sha256_hex(b"gh-secret", body));
        assert!(verify_github_signature("gh-secret", body, &sig));
        assert!(!verify_github_signature("gh-secret", b"tampered", &sig));
    }
}
