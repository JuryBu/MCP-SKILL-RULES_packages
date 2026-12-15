use std::collections::BTreeSet;
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::Path;

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use ed25519_dalek::SigningKey;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

use crate::crypto::ct_eq;
use crate::social_crypto::{
    clamp_x25519, ed25519_sign, ed25519_verify, hex_to_array, hkdf_sha256_32,
    x25519_shared_secret, CardRelayEndpoint, CBIN_V2_HEADER_BYTES, CBIN_V2_MAGIC,
    DEFAULT_RELAY_SNI,
};

#[derive(Clone, Debug)]
pub struct NodeEd25519Key {
    pub seed: [u8; 32],
    pub pk_hex: String,
    pub key_path: std::path::PathBuf,
}

/// Loads or generates the persistent per-node Ed25519 signing key at `<data_dir>/node_ed25519.key` (0600 on Unix).
pub fn ensure_node_ed25519_key(data_dir: &Path) -> Result<NodeEd25519Key, String> {
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("failed to create data_dir '{}': {e}", data_dir.display()))?;
    let key_path = data_dir.join("node_ed25519.key");
    let seed: [u8; 32] = if key_path.exists() {
        let raw = fs::read_to_string(&key_path)
            .map_err(|e| format!("failed to read '{}': {e}", key_path.display()))?;
        hex_to_array(raw.trim(), "node_ed25519.key")?
    } else {
        let mut s = [0u8; 32];
        OsRng.fill_bytes(&mut s);
        let hex_str = hex::encode(s);
        let tmp_path = data_dir.join("node_ed25519.key.tmp");
        fs::write(&tmp_path, format!("{hex_str}\n"))
            .map_err(|e| format!("failed to write '{}': {e}", tmp_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp_path, &key_path)
            .map_err(|e| format!("failed to persist '{}': {e}", key_path.display()))?;
        s
    };
    let sk = SigningKey::from_bytes(&seed);
    let pk_hex = hex::encode(sk.verifying_key().to_bytes());
    Ok(NodeEd25519Key {
        seed,
        pk_hex,
        key_path,
    })
}

pub const DOMAIN_MAX_JSON_DEPTH: usize = 8;
pub const JCS_MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
pub const JCS_MIN_SAFE_INT: i64 = -9_007_199_254_740_991;

pub const PERM_ISSUE_PASS: u16 = 0x0001;
pub const PERM_REVOKE_PASS: u16 = 0x0002;
pub const PERM_SET_QUOTA: u16 = 0x0004;
pub const PERM_KICK_TENANT: u16 = 0x0008;
pub const PERM_MANAGE_NODES: u16 = 0x0010;
pub const PERM_MANAGE_FEDERATION: u16 = 0x0020;
pub const PERM_MANAGE_DELEGATIONS: u16 = 0x0040;
pub const PERM_VALID_MASK: u16 = 0x007f;

pub const A1_FLAG_HAS_BOUND_UID: u8 = 0x01;
pub const A1_FLAG_ALLOW_FULL_TENANT: u8 = 0x02;
pub const A1_FLAG_ALLOW_REMOTE_RELAY: u8 = 0x04;
pub const A1_FLAG_HAS_LABEL: u8 = 0x08;
pub const A1_FLAG_SIGNED_BY_OPERATOR: u8 = 0x10;
pub const A1_FLAG_HAS_DOMAIN_NAME: u8 = 0x20;
pub const A1_FLAG_RESERVED_MASK: u8 = 0xc0;

pub const A1_OPEN_MAX_TTL_SEC: u32 = 86_400;
pub const A1_BOUND_MAX_TTL_SEC: u32 = 365 * 86_400;
pub const DELEGATION_KIND_OPERATOR: u8 = 1;
pub const DELEGATION_KIND_CROSS_DOMAIN: u8 = 2;
pub const OPERATOR_COMPACT_BYTES: usize = 116;

pub const CBIN_V2_MIN_CHUNK_PLAIN_BYTES: u32 = 4096;
pub const CBIN_V2_MAX_CHUNK_PLAIN_BYTES: u32 = 1024 * 1024;
pub const CBIN_V2_CHUNK_FRAMING_BYTES: u64 = 4 + 16;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AdminDelegationCert {
    pub v: u8,
    pub delegation_id: String,
    pub domain_id: String,
    pub delegator_root_pk: String,
    pub delegatee_pk: String,
    pub kind: String,
    #[serde(default)]
    pub label: String,
    pub scope_nodes: Vec<String>,
    pub perm_mask: u16,
    pub permissions: Vec<String>,
    pub issued_at_sec: u32,
    pub exp_sec: u32,
    pub root_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedArrayAccessPassA1 {
    pub v: u8,
    pub flags: u8,
    pub domain_id: String,
    pub domain_root_pk: String,
    pub domain_safety_code: String,
    pub pass_id: String,
    pub issued_at_sec: u32,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub quota_mb: u32,
    pub scope: String,
    pub allow_full_tenant: bool,
    pub allow_remote_relay: bool,
    pub bound_uid: Option<String>,
    pub label: String,
    pub domain_name: String,
    pub signed_by_operator: bool,
    pub operator_cert: Option<AdminDelegationCert>,
    pub bootstrap_nodes: Vec<CardRelayEndpoint>,
    pub pass_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SealedWebhookEnvelopeV3 {
    pub enc_scheme: String,
    pub eph_x25519_pk: String,
    pub msg_salt_hex: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TenantEncryptedEnvelopeV3 {
    pub enc_scheme: String,
    pub msg_salt_hex: String,
    pub nonce_hex: String,
    pub ciphertext_b64: String,
    pub plain_sha256: String,
    pub sender_sig_hex: String,
}

pub fn assert_no_pipe_or_null(val: &str, field: &str) -> Result<(), String> {
    if val.contains('|') || val.contains('\0') {
        return Err(format!("DOMAIN_FIELD_INVALID: {field} must not contain '|' or NUL"));
    }
    Ok(())
}

pub fn is_valid_uid_strict(uid: &str) -> bool {
    uid.len() == 22
        && uid.starts_with("u_")
        && uid[2..].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_delegation_id_strict(id: &str) -> bool {
    id.len() == 20
        && id.starts_with("dlg_")
        && id[4..].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_lowercase_hex(s: &str, expected_len: usize) -> bool {
    s.len() == expected_len
        && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn decode_strict_base64url(s: &str, field: &str) -> Result<Vec<u8>, String> {
    if s.is_empty()
        || s.len() % 4 == 1
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("A1_INVALID: invalid strict base64url for {field}"));
    }
    let decoded = B64_URL
        .decode(s)
        .map_err(|_| format!("A1_INVALID: base64url decode failed for {field}"))?;
    if B64_URL.encode(&decoded) != s {
        return Err(format!("A1_INVALID: non-canonical base64url encoding for {field}"));
    }
    Ok(decoded)
}

// ---- Strict JCS-Lite Canonical JSON ----

pub fn canonical_json_string(val: &serde_json::Value) -> Result<String, String> {
    let mut out = String::new();
    write_canonical_json(val, 0, &mut out)?;
    Ok(out)
}

pub fn canonical_json_bytes(val: &serde_json::Value) -> Result<Vec<u8>, String> {
    Ok(canonical_json_string(val)?.into_bytes())
}

fn write_canonical_json(
    val: &serde_json::Value,
    depth: usize,
    out: &mut String,
) -> Result<(), String> {
    if depth > DOMAIN_MAX_JSON_DEPTH {
        return Err(format!(
            "DOMAIN_FIELD_INVALID: JSON nesting exceeds max depth {DOMAIN_MAX_JSON_DEPTH}"
        ));
    }
    match val {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if !(JCS_MIN_SAFE_INT..=JCS_MAX_SAFE_INT).contains(&i) {
                    return Err(format!("DOMAIN_FIELD_INVALID: integer out of safe JS range: {i}"));
                }
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                if u > JCS_MAX_SAFE_INT as u64 {
                    return Err(format!("DOMAIN_FIELD_INVALID: unsigned integer out of safe JS range: {u}"));
                }
                out.push_str(&u.to_string());
            } else {
                return Err(format!("DOMAIN_FIELD_INVALID: floats are forbidden in JCS-Lite: {n}"));
            }
        }
        serde_json::Value::String(s) => {
            let escaped = serde_json::to_string(s)
                .map_err(|e| format!("DOMAIN_FIELD_INVALID: string encode error: {e}"))?;
            out.push_str(&escaped);
        }
        serde_json::Value::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, depth + 1, out)?;
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            for k in &keys {
                if !k.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
                    return Err(format!(
                        "DOMAIN_FIELD_INVALID: non-ASCII JSON key forbidden in JCS-Lite: {k}"
                    ));
                }
            }
            keys.sort_unstable_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                let k_escaped = serde_json::to_string(k)
                    .map_err(|e| format!("DOMAIN_FIELD_INVALID: key encode error: {e}"))?;
                out.push_str(&k_escaped);
                out.push(':');
                write_canonical_json(&map[*k], depth + 1, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Parses raw JSON while rejecting duplicate object keys, floats, non-ASCII keys, and depth > 8.
pub fn parse_jcs_lite_strict(raw: &str) -> Result<serde_json::Value, String> {
    struct NoDupVisitor(usize);
    impl<'de> serde::de::Visitor<'de> for NoDupVisitor {
        type Value = serde_json::Value;

        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("strict JCS-Lite JSON value")
        }
        fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
            Ok(serde_json::Value::Bool(v))
        }
        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            if !(JCS_MIN_SAFE_INT..=JCS_MAX_SAFE_INT).contains(&v) {
                return Err(E::custom("integer out of safe range"));
            }
            Ok(serde_json::Value::Number(v.into()))
        }
        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            if v > JCS_MAX_SAFE_INT as u64 {
                return Err(E::custom("unsigned integer out of safe range"));
            }
            Ok(serde_json::Value::Number(v.into()))
        }
        fn visit_f64<E: serde::de::Error>(self, _v: f64) -> Result<Self::Value, E> {
            Err(E::custom("floats are forbidden in JCS-Lite"))
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            Ok(serde_json::Value::String(v.to_string()))
        }
        fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
            Ok(serde_json::Value::String(v))
        }
        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok(serde_json::Value::Null)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(serde_json::Value::Null)
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            if self.0 >= DOMAIN_MAX_JSON_DEPTH {
                return Err(serde::de::Error::custom("JSON max depth exceeded"));
            }
            let mut vec = Vec::new();
            while let Some(elem) = seq.next_element_seed(NoDupSeed(self.0 + 1))? {
                vec.push(elem);
            }
            Ok(serde_json::Value::Array(vec))
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            if self.0 >= DOMAIN_MAX_JSON_DEPTH {
                return Err(serde::de::Error::custom("JSON max depth exceeded"));
            }
            let mut out = serde_json::Map::new();
            while let Some(key) = map.next_key::<String>()? {
                if !key.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
                    return Err(serde::de::Error::custom("non-ASCII object key"));
                }
                let val = map.next_value_seed(NoDupSeed(self.0 + 1))?;
                if out.insert(key, val).is_some() {
                    return Err(serde::de::Error::custom("duplicate JSON object key"));
                }
            }
            Ok(serde_json::Value::Object(out))
        }
    }
    struct NoDupSeed(usize);
    impl<'de> serde::de::DeserializeSeed<'de> for NoDupSeed {
        type Value = serde_json::Value;
        fn deserialize<D: serde::Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
            de.deserialize_any(NoDupVisitor(self.0))
        }
    }

    let mut de = serde_json::Deserializer::from_str(raw);
    let val = serde::de::DeserializeSeed::deserialize(NoDupSeed(0), &mut de)
        .map_err(|e| format!("DOMAIN_FIELD_INVALID: strict JSON parse failed: {e}"))?;
    de.end()
        .map_err(|e| format!("DOMAIN_FIELD_INVALID: trailing JSON tokens: {e}"))?;
    Ok(val)
}

pub fn omit_json_key(val: &serde_json::Value, key: &str) -> Result<serde_json::Value, String> {
    let Some(map) = val.as_object() else {
        return Err("DOMAIN_FIELD_INVALID: expected JSON object".to_string());
    };
    let mut out = serde_json::Map::with_capacity(map.len());
    for (k, v) in map {
        if k != key {
            out.insert(k.clone(), v.clone());
        }
    }
    Ok(serde_json::Value::Object(out))
}

// ---- Relays Binary Codec V3 (IPv4=4, IPv6=6, Host=1) ----

pub fn encode_relays_bin_v3(relays: &[CardRelayEndpoint]) -> Result<Vec<u8>, String> {
    if relays.is_empty() || relays.len() > 8 {
        return Err("A1_INVALID: relays_bin requires 1..=8 entries".to_string());
    }
    let mut out = Vec::with_capacity(relays.len() * 64);
    out.push(relays.len() as u8);
    for r in relays {
        let id_bytes = r.node_id.as_bytes();
        if id_bytes.is_empty() || id_bytes.len() > 64 {
            return Err("A1_INVALID: relay node_id length must be 1..=64".to_string());
        }
        if r.port == 0 {
            return Err("A1_INVALID: relay port cannot be 0".to_string());
        }
        let cert_raw: [u8; 32] = hex_to_array(&r.cert_sha256.to_ascii_lowercase(), "relay.cert_sha256")?;
        let sni_trimmed = r.sni.trim();
        let sni_bytes: &[u8] = if sni_trimmed.is_empty() || sni_trimmed == DEFAULT_RELAY_SNI {
            &[]
        } else {
            sni_trimmed.as_bytes()
        };
        if sni_bytes.len() > 128 {
            return Err("A1_INVALID: relay sni exceeds 128 bytes".to_string());
        }

        out.push(id_bytes.len() as u8);
        out.extend_from_slice(id_bytes);

        let host_trimmed = r.host.trim();
        if let Ok(v4) = host_trimmed.parse::<Ipv4Addr>() {
            out.push(4);
            out.extend_from_slice(&v4.octets());
        } else if let Ok(v6) = host_trimmed.parse::<Ipv6Addr>() {
            out.push(6);
            out.extend_from_slice(&v6.octets());
        } else {
            let hb = host_trimmed.as_bytes();
            if hb.is_empty() || hb.len() > 128 {
                return Err("A1_INVALID: relay host length must be 1..=128".to_string());
            }
            out.push(1);
            out.push(hb.len() as u8);
            out.extend_from_slice(hb);
        }

        out.extend_from_slice(&r.port.to_be_bytes());
        out.extend_from_slice(&cert_raw);
        out.push(sni_bytes.len() as u8);
        out.extend_from_slice(sni_bytes);
    }
    Ok(out)
}

pub fn decode_relays_bin_v3(buf: &[u8], offset: usize) -> Result<(Vec<CardRelayEndpoint>, usize), String> {
    let mut pos = offset;
    let take = |pos: &mut usize, n: usize| -> Result<&[u8], String> {
        if *pos + n > buf.len() {
            return Err("A1_INVALID: truncated relays_bin".to_string());
        }
        let s = &buf[*pos..*pos + n];
        *pos += n;
        Ok(s)
    };

    let count = take(&mut pos, 1)?[0] as usize;
    if !(1..=8).contains(&count) {
        return Err(format!("A1_INVALID: invalid relay count {count}"));
    }
    let mut relays = Vec::with_capacity(count);
    for _ in 0..count {
        let id_len = take(&mut pos, 1)?[0] as usize;
        if !(1..=64).contains(&id_len) {
            return Err(format!("A1_INVALID: invalid relay id_len {id_len}"));
        }
        let node_id = std::str::from_utf8(take(&mut pos, id_len)?)
            .map_err(|_| "A1_INVALID: non-UTF8 relay node_id")?
            .to_string();

        let addr_type = take(&mut pos, 1)?[0];
        let host = match addr_type {
            4 => {
                let b = take(&mut pos, 4)?;
                Ipv4Addr::new(b[0], b[1], b[2], b[3]).to_string()
            }
            6 => {
                let b = take(&mut pos, 16)?;
                let mut arr = [0u8; 16];
                arr.copy_from_slice(b);
                Ipv6Addr::from(arr).to_string()
            }
            1 => {
                let hlen = take(&mut pos, 1)?[0] as usize;
                if !(1..=128).contains(&hlen) {
                    return Err(format!("A1_INVALID: invalid relay host_len {hlen}"));
                }
                std::str::from_utf8(take(&mut pos, hlen)?)
                    .map_err(|_| "A1_INVALID: non-UTF8 relay host")?
                    .to_string()
            }
            other => return Err(format!("A1_INVALID: unsupported relay addr_type {other}")),
        };

        let pb = take(&mut pos, 2)?;
        let port = u16::from_be_bytes([pb[0], pb[1]]);
        if port == 0 {
            return Err("A1_INVALID: relay port 0 is invalid".to_string());
        }
        let cert_sha256 = hex::encode(take(&mut pos, 32)?);
        let sni_len = take(&mut pos, 1)?[0] as usize;
        if sni_len > 128 {
            return Err(format!("A1_INVALID: invalid relay sni_len {sni_len}"));
        }
        let sni = if sni_len == 0 {
            DEFAULT_RELAY_SNI.to_string()
        } else {
            std::str::from_utf8(take(&mut pos, sni_len)?)
                .map_err(|_| "A1_INVALID: non-UTF8 relay sni")?
                .to_string()
        };
        relays.push(CardRelayEndpoint {
            node_id,
            host,
            port,
            cert_sha256,
            sni,
        });
    }
    Ok((relays, pos))
}

// ---- Domain ID, Safety Code & Permissions ----

pub fn derive_domain_id(domain_root_pk: &[u8; 32]) -> String {
    let hash = Sha256::digest(domain_root_pk);
    format!("dom_{}", &hex::encode(hash)[..16])
}

pub fn derive_domain_safety_code(domain_root_pk: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"CAT-DOMAIN-SAFETY-V3|");
    h.update(domain_root_pk);
    let digest = h.finalize();
    let hex12 = hex::encode(&digest[..6]).to_ascii_uppercase();
    format!("{}-{}-{}", &hex12[0..4], &hex12[4..8], &hex12[8..12])
}

pub fn mask_to_permissions(mask: u16, kind: &str) -> Result<Vec<String>, String> {
    if mask == 0 || (mask & !PERM_VALID_MASK) != 0 {
        return Err(format!("INVALID_PERMISSION_MASK: 0x{mask:04x}"));
    }
    if kind == "domain_operator" && (mask & PERM_MANAGE_DELEGATIONS) != 0 {
        return Err("INVALID_PERMISSION_MASK: domain_operator cannot hold manage_delegations".to_string());
    }
    let mut out = Vec::new();
    let pairs: &[(&str, u16)] = &[
        ("issue_pass", PERM_ISSUE_PASS),
        ("kick_tenant", PERM_KICK_TENANT),
        ("manage_delegations", PERM_MANAGE_DELEGATIONS),
        ("manage_federation", PERM_MANAGE_FEDERATION),
        ("manage_nodes", PERM_MANAGE_NODES),
        ("revoke_pass", PERM_REVOKE_PASS),
        ("set_quota", PERM_SET_QUOTA),
    ];
    for &(name, bit) in pairs {
        if (mask & bit) != 0 {
            out.push(name.to_string());
        }
    }
    Ok(out)
}

pub fn permissions_to_mask(perms: &[String], kind: &str) -> Result<u16, String> {
    if perms.is_empty() {
        return Err("INVALID_PERMISSION_MASK: empty permissions".to_string());
    }
    let mut mask: u16 = 0;
    for p in perms {
        let bit = match p.as_str() {
            "issue_pass" => PERM_ISSUE_PASS,
            "revoke_pass" => PERM_REVOKE_PASS,
            "set_quota" => PERM_SET_QUOTA,
            "kick_tenant" => PERM_KICK_TENANT,
            "manage_nodes" => PERM_MANAGE_NODES,
            "manage_federation" => PERM_MANAGE_FEDERATION,
            "manage_delegations" => PERM_MANAGE_DELEGATIONS,
            other => return Err(format!("INVALID_PERMISSION_MASK: unknown permission {other}")),
        };
        mask |= bit;
    }
    if kind == "domain_operator" && (mask & PERM_MANAGE_DELEGATIONS) != 0 {
        return Err("INVALID_PERMISSION_MASK: domain_operator cannot hold manage_delegations".to_string());
    }
    Ok(mask)
}

// ---- AdminDelegationCert + 116B Compact Operator Block ----

fn normalize_scope_nodes(scope_nodes: &[String]) -> Result<Vec<String>, String> {
    let mut set = BTreeSet::new();
    for s in scope_nodes {
        let t = s.trim();
        if !t.is_empty() {
            set.insert(t.to_string());
        }
    }
    if set.is_empty() {
        return Err("DOMAIN_FIELD_INVALID: empty scope_nodes".to_string());
    }
    if set.contains("*") {
        return Ok(vec!["*".to_string()]);
    }
    Ok(set.into_iter().collect())
}

fn parse_delegation_id_raw8(delegation_id: &str) -> Result<[u8; 8], String> {
    let Some(hex_part) = delegation_id.strip_prefix("dlg_") else {
        return Err(format!("DOMAIN_FIELD_INVALID: invalid delegation_id {delegation_id}"));
    };
    if !is_lowercase_hex(hex_part, 16) {
        return Err(format!("DOMAIN_FIELD_INVALID: invalid delegation_id hex {delegation_id}"));
    }
    hex_to_array(hex_part, "delegation_id")
}

fn build_operator_core52(
    kind_code: u8,
    delegation_id_raw8: &[u8; 8],
    delegatee_pk: &[u8; 32],
    perm_mask: u16,
    issued_at_sec: u32,
    exp_sec: u32,
) -> [u8; 52] {
    let mut core = [0u8; 52];
    core[0] = 1;
    core[1] = kind_code;
    core[2..10].copy_from_slice(delegation_id_raw8);
    core[10..42].copy_from_slice(delegatee_pk);
    core[42..44].copy_from_slice(&perm_mask.to_be_bytes());
    core[44..48].copy_from_slice(&issued_at_sec.to_be_bytes());
    core[48..52].copy_from_slice(&exp_sec.to_be_bytes());
    core
}

fn build_delegation_sign_msg(
    domain_root_pk: &[u8; 32],
    core52: &[u8; 52],
    scope_nodes: &[String],
) -> Result<Vec<u8>, String> {
    let norm = normalize_scope_nodes(scope_nodes)?;
    let scope_val = serde_json::Value::Array(
        norm.into_iter().map(serde_json::Value::String).collect(),
    );
    let scope_hash = Sha256::digest(canonical_json_bytes(&scope_val)?);
    let mut msg = Vec::with_capacity(18 + 32 + 52 + 32);
    msg.extend_from_slice(b"CAT-DELEGATION-V3|");
    msg.extend_from_slice(domain_root_pk);
    msg.extend_from_slice(core52);
    msg.extend_from_slice(&scope_hash);
    Ok(msg)
}

pub fn encode_operator_compact_116(cert: &AdminDelegationCert) -> Result<[u8; OPERATOR_COMPACT_BYTES], String> {
    if cert.v != 1 || cert.kind != "domain_operator" {
        return Err("DOMAIN_FIELD_INVALID: compact operator block requires v=1 domain_operator".to_string());
    }
    let norm = normalize_scope_nodes(&cert.scope_nodes)?;
    if norm.len() != 1 || norm[0] != "*" {
        return Err("DOMAIN_FIELD_INVALID: compact operator block requires scope_nodes=['*']".to_string());
    }
    let id_raw8 = parse_delegation_id_raw8(&cert.delegation_id)?;
    let del_pk: [u8; 32] = hex_to_array(&cert.delegatee_pk, "delegatee_pk")?;
    let sig64: [u8; 64] = hex_to_array(&cert.root_sig_hex, "root_sig_hex")?;
    let core52 = build_operator_core52(
        DELEGATION_KIND_OPERATOR,
        &id_raw8,
        &del_pk,
        cert.perm_mask,
        cert.issued_at_sec,
        cert.exp_sec,
    );
    let mut out = [0u8; OPERATOR_COMPACT_BYTES];
    out[0..52].copy_from_slice(&core52);
    out[52..116].copy_from_slice(&sig64);
    Ok(out)
}

pub fn decode_operator_compact_116(
    buf: &[u8],
    domain_root_pk: &[u8; 32],
) -> Result<AdminDelegationCert, String> {
    if buf.len() != OPERATOR_COMPACT_BYTES {
        return Err("A1_INVALID: operator compact block must be 116 bytes".to_string());
    }
    if buf[0] != 1 || buf[1] != DELEGATION_KIND_OPERATOR {
        return Err(format!("A1_INVALID: invalid compact operator header v={} kind={}", buf[0], buf[1]));
    }
    let id_hex = hex::encode(&buf[2..10]);
    let delegatee_pk = hex::encode(&buf[10..42]);
    let perm_mask = u16::from_be_bytes([buf[42], buf[43]]);
    let issued_at_sec = u32::from_be_bytes([buf[44], buf[45], buf[46], buf[47]]);
    let exp_sec = u32::from_be_bytes([buf[48], buf[49], buf[50], buf[51]]);
    let root_sig_hex = hex::encode(&buf[52..116]);
    let permissions = mask_to_permissions(perm_mask, "domain_operator")?;
    Ok(AdminDelegationCert {
        v: 1,
        delegation_id: format!("dlg_{id_hex}"),
        domain_id: derive_domain_id(domain_root_pk),
        delegator_root_pk: hex::encode(domain_root_pk),
        delegatee_pk,
        kind: "domain_operator".to_string(),
        label: String::new(),
        scope_nodes: vec!["*".to_string()],
        perm_mask,
        permissions,
        issued_at_sec,
        exp_sec,
        root_sig_hex,
    })
}

pub fn verify_delegation_cert(
    cert: &AdminDelegationCert,
    expected_root_pk_hex: &str,
    now_sec: Option<u32>,
    required_perm: Option<&str>,
    target_node_id: Option<&str>,
) -> Result<(), String> {
    if cert.v != 1 {
        return Err("DOMAIN_FIELD_INVALID: unsupported delegation version".to_string());
    }
    let expected_norm = expected_root_pk_hex.to_ascii_lowercase();
    if !is_lowercase_hex(&expected_norm, 64)
        || cert.delegator_root_pk.to_ascii_lowercase() != expected_norm
    {
        return Err("ADMIN_SIGNATURE_REQUIRED: delegator_root_pk mismatch".to_string());
    }
    let root_pk: [u8; 32] = hex_to_array(&expected_norm, "domain_root_pk")?;
    if cert.domain_id != derive_domain_id(&root_pk) {
        return Err("DOMAIN_FIELD_INVALID: delegation domain_id mismatch".to_string());
    }
    let kind_code = match cert.kind.as_str() {
        "domain_operator" => DELEGATION_KIND_OPERATOR,
        "cross_domain_delegate" => DELEGATION_KIND_CROSS_DOMAIN,
        _ => return Err("DOMAIN_FIELD_INVALID: invalid delegation kind".to_string()),
    };
    if cert.issued_at_sec == 0 || cert.exp_sec <= cert.issued_at_sec {
        return Err("DOMAIN_FIELD_INVALID: invalid delegation validity window".to_string());
    }
    if let Some(now) = now_sec {
        if now > cert.exp_sec || cert.issued_at_sec > now.saturating_add(300) {
            return Err("DELEGATION_REVOKED: delegation expired or not yet valid".to_string());
        }
    }
    let norm_perms = mask_to_permissions(cert.perm_mask, &cert.kind)?;
    let mut provided = cert.permissions.clone();
    provided.sort();
    if provided != norm_perms {
        return Err("INVALID_PERMISSION_MASK: permissions array does not match perm_mask".to_string());
    }
    if let Some(req) = required_perm {
        if !norm_perms.iter().any(|p| p == req) {
            return Err(format!("DELEGATION_PERMISSION_DENIED: missing permission {req}"));
        }
    }
    let norm_scope = normalize_scope_nodes(&cert.scope_nodes)?;
    if let Some(node_id) = target_node_id {
        if !norm_scope.iter().any(|s| s == "*" || s == node_id) {
            return Err("DELEGATION_PERMISSION_DENIED: node out of scope_nodes".to_string());
        }
    }
    let id_raw8 = parse_delegation_id_raw8(&cert.delegation_id)?;
    let del_pk: [u8; 32] = hex_to_array(&cert.delegatee_pk, "delegatee_pk")?;
    let sig64: [u8; 64] = hex_to_array(&cert.root_sig_hex, "root_sig_hex")?;
    let core52 = build_operator_core52(
        kind_code,
        &id_raw8,
        &del_pk,
        cert.perm_mask,
        cert.issued_at_sec,
        cert.exp_sec,
    );
    let sign_msg = build_delegation_sign_msg(&root_pk, &core52, &norm_scope)?;
    if !ed25519_verify(&root_pk, &sign_msg, &sig64) {
        return Err("ADMIN_SIGNATURE_REQUIRED: delegation root_sig invalid".to_string());
    }
    Ok(())
}

// ---- Array Access Pass `catlink://a1#` Decode & Verify ----

pub fn decode_array_access_pass_a1(uri_or_b64: &str) -> Result<DecodedArrayAccessPassA1, String> {
    let trimmed = uri_or_b64.trim();
    let b64 = trimmed.strip_prefix("catlink://a1#").unwrap_or(trimmed);
    let buf = decode_strict_base64url(b64, "catlink://a1#")?;
    if buf.len() < 2 + 32 + 16 + 14 + 1 + 64 {
        return Err("A1_INVALID: truncated a1# pass".to_string());
    }
    let body_end = buf.len() - 64;
    let body = &buf[..body_end];
    let pass_sig_slice = &buf[body_end..];
    let mut pass_sig = [0u8; 64];
    pass_sig.copy_from_slice(pass_sig_slice);

    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize| -> Result<&[u8], String> {
        if *pos + n > body.len() {
            return Err("A1_INVALID: truncated a1# body".to_string());
        }
        let s = &body[*pos..*pos + n];
        *pos += n;
        Ok(s)
    };

    let v = take(&mut pos, 1)?[0];
    if v != 1 {
        return Err(format!("A1_INVALID: unsupported a1# version {v}"));
    }
    let flags = take(&mut pos, 1)?[0];
    if (flags & A1_FLAG_RESERVED_MASK) != 0 {
        return Err(format!("UNSUPPORTED_A1_FLAGS: 0x{flags:02x}"));
    }

    let mut root_pk = [0u8; 32];
    root_pk.copy_from_slice(take(&mut pos, 32)?);
    let root_pk_hex = hex::encode(root_pk);
    let pass_id_hex = hex::encode(take(&mut pos, 16)?);
    let issued_at_sec = u32::from_be_bytes(take(&mut pos, 4)?.try_into().unwrap());
    let exp_sec = u32::from_be_bytes(take(&mut pos, 4)?.try_into().unwrap());
    let max_uses = u16::from_be_bytes(take(&mut pos, 2)?.try_into().unwrap());
    let quota_mb = u32::from_be_bytes(take(&mut pos, 4)?.try_into().unwrap());

    if issued_at_sec == 0 || exp_sec <= issued_at_sec {
        return Err("A1_INVALID: invalid issued_at_sec/exp_sec".to_string());
    }
    if max_uses == 0 {
        return Err("A1_INVALID: max_uses must be >= 1".to_string());
    }
    if quota_mb != 0 && !(32..=8192).contains(&quota_mb) {
        return Err(format!("A1_INVALID: quota_mb out of range: {quota_mb}"));
    }

    let bound_uid = if (flags & A1_FLAG_HAS_BOUND_UID) != 0 {
        let ulen = take(&mut pos, 1)?[0] as usize;
        if ulen != 22 {
            return Err(format!("A1_INVALID: bound_uid len must be 22, got {ulen}"));
        }
        let u = std::str::from_utf8(take(&mut pos, ulen)?)
            .map_err(|_| "A1_INVALID: non-UTF8 bound_uid")?
            .to_string();
        if !is_valid_uid_strict(&u) {
            return Err("A1_INVALID: invalid bound_uid format".to_string());
        }
        Some(u)
    } else {
        None
    };

    let ttl = exp_sec - issued_at_sec;
    if bound_uid.is_some() {
        if ttl > A1_BOUND_MAX_TTL_SEC {
            return Err("A1_INVALID: bound pass TTL exceeds 365 days".to_string());
        }
    } else if ttl > A1_OPEN_MAX_TTL_SEC {
        return Err("A1_INVALID: open pass TTL exceeds 24 hours".to_string());
    }

    let label = if (flags & A1_FLAG_HAS_LABEL) != 0 {
        let len = take(&mut pos, 1)?[0] as usize;
        if !(1..=64).contains(&len) {
            return Err("A1_INVALID: label len out of bounds".to_string());
        }
        std::str::from_utf8(take(&mut pos, len)?)
            .map_err(|_| "A1_INVALID: non-UTF8 label")?
            .to_string()
    } else {
        String::new()
    };

    let domain_name = if (flags & A1_FLAG_HAS_DOMAIN_NAME) != 0 {
        let len = take(&mut pos, 1)?[0] as usize;
        if !(1..=64).contains(&len) {
            return Err("A1_INVALID: domain_name len out of bounds".to_string());
        }
        std::str::from_utf8(take(&mut pos, len)?)
            .map_err(|_| "A1_INVALID: non-UTF8 domain_name")?
            .to_string()
    } else {
        String::new()
    };

    let operator_cert = if (flags & A1_FLAG_SIGNED_BY_OPERATOR) != 0 {
        let op_bytes = take(&mut pos, OPERATOR_COMPACT_BYTES)?;
        Some(decode_operator_compact_116(op_bytes, &root_pk)?)
    } else {
        None
    };

    let (bootstrap_nodes, next_pos) = decode_relays_bin_v3(body, pos)?;
    if next_pos != body.len() {
        return Err(format!(
            "A1_INVALID: trailing {} bytes in a1# body",
            body.len() - next_pos
        ));
    }

    let mut sig_msg = Vec::with_capacity(18 + body.len());
    sig_msg.extend_from_slice(b"CAT-ARRAY-PASS-V3|");
    sig_msg.extend_from_slice(body);

    let sig_ok = if let Some(ref op) = operator_cert {
        if verify_delegation_cert(op, &root_pk_hex, None, Some("issue_pass"), None).is_ok()
            && op.issued_at_sec <= issued_at_sec
            && issued_at_sec <= op.exp_sec
        {
            let op_pk: [u8; 32] = hex_to_array(&op.delegatee_pk, "delegatee_pk")?;
            ed25519_verify(&op_pk, &sig_msg, &pass_sig)
        } else {
            false
        }
    } else {
        ed25519_verify(&root_pk, &sig_msg, &pass_sig)
    };
    if !sig_ok {
        return Err("A1_INVALID: cryptographic signature verification failed".to_string());
    }

    let allow_full_tenant = (flags & A1_FLAG_ALLOW_FULL_TENANT) != 0;
    Ok(DecodedArrayAccessPassA1 {
        v: 1,
        flags,
        domain_id: derive_domain_id(&root_pk),
        domain_root_pk: root_pk_hex,
        domain_safety_code: derive_domain_safety_code(&root_pk),
        pass_id: format!("ap_{pass_id_hex}"),
        issued_at_sec,
        exp_sec,
        max_uses,
        quota_mb,
        scope: if allow_full_tenant {
            "full_tenant".to_string()
        } else {
            "chat_only".to_string()
        },
        allow_full_tenant,
        allow_remote_relay: (flags & A1_FLAG_ALLOW_REMOTE_RELAY) != 0,
        bound_uid,
        label,
        domain_name,
        signed_by_operator: operator_cert.is_some(),
        operator_cert,
        bootstrap_nodes,
        pass_sig_hex: hex::encode(pass_sig),
    })
}

// ---- DomainTopology, TenantGrantCert, TenantKickNotice Raw-Value Verification ----

pub fn verify_domain_topology_raw(
    raw_val: &serde_json::Value,
    expected_root_pk_hex: Option<&str>,
) -> Result<(String, String, u64, i64, String), String> {
    let obj = raw_val
        .as_object()
        .ok_or("DOMAIN_FIELD_INVALID: topology must be JSON object")?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err("DOMAIN_FIELD_INVALID: topology v must be 1".to_string());
    }
    let root_pk_hex = obj
        .get("domain_root_pk")
        .and_then(|v| v.as_str())
        .ok_or("DOMAIN_FIELD_INVALID: missing domain_root_pk")?
        .to_ascii_lowercase();
    if !is_lowercase_hex(&root_pk_hex, 64) {
        return Err("DOMAIN_FIELD_INVALID: invalid domain_root_pk".to_string());
    }
    if let Some(exp) = expected_root_pk_hex {
        if root_pk_hex != exp.to_ascii_lowercase() {
            return Err("ADMIN_SIGNATURE_REQUIRED: domain_root_pk mismatch".to_string());
        }
    }
    let root_pk: [u8; 32] = hex_to_array(&root_pk_hex, "domain_root_pk")?;
    let expected_did = derive_domain_id(&root_pk);
    let domain_id = obj
        .get("domain_id")
        .and_then(|v| v.as_str())
        .ok_or("DOMAIN_FIELD_INVALID: missing domain_id")?;
    if domain_id != expected_did {
        return Err("DOMAIN_FIELD_INVALID: topology domain_id mismatch".to_string());
    }
    let epoch = obj
        .get("epoch")
        .and_then(|v| v.as_u64())
        .ok_or("DOMAIN_FIELD_INVALID: missing epoch")?;
    let updated_at_ms = obj
        .get("updated_at_ms")
        .and_then(|v| v.as_i64())
        .ok_or("DOMAIN_FIELD_INVALID: missing updated_at_ms")?;
    let sig_hex = obj
        .get("root_sig_hex")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing root_sig_hex")?;
    let sig64: [u8; 64] = hex_to_array(sig_hex, "root_sig_hex")?;

    let unsigned = omit_json_key(raw_val, "root_sig_hex")?;
    let canonical = canonical_json_bytes(&unsigned)?;
    let body_hash_hex = hex::encode(Sha256::digest(&canonical));
    let mut msg = Vec::with_capacity(19 + canonical.len());
    msg.extend_from_slice(b"CAT-DOMAIN-TOPO-V3|");
    msg.extend_from_slice(&canonical);
    if !ed25519_verify(&root_pk, &msg, &sig64) {
        return Err("ADMIN_SIGNATURE_REQUIRED: topology signature invalid".to_string());
    }
    Ok((domain_id.to_string(), root_pk_hex, epoch, updated_at_ms, body_hash_hex))
}

pub fn sign_tenant_grant_cert_raw(
    node_ed25519_seed: &[u8; 32],
    mut grant_without_sig: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let sk = SigningKey::from_bytes(node_ed25519_seed);
    let node_pk_hex = hex::encode(sk.verifying_key().to_bytes());
    let obj = grant_without_sig
        .as_object_mut()
        .ok_or("DOMAIN_FIELD_INVALID: grant must be JSON object")?;
    obj.remove("issuer_sig_hex");
    obj.insert("v".to_string(), serde_json::Value::Number(1u64.into()));
    obj.insert("issuer_node_pk".to_string(), serde_json::Value::String(node_pk_hex));

    let canonical = canonical_json_bytes(&grant_without_sig)?;
    let mut msg = Vec::with_capacity(20 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-GRANT-V3|");
    msg.extend_from_slice(&canonical);
    let sig = ed25519_sign(node_ed25519_seed, &msg);
    grant_without_sig
        .as_object_mut()
        .unwrap()
        .insert("issuer_sig_hex".to_string(), serde_json::Value::String(hex::encode(sig)));
    Ok(grant_without_sig)
}

pub fn verify_tenant_grant_cert_raw(
    raw_val: &serde_json::Value,
    allowed_node_pks: Option<&[String]>,
) -> Result<(), String> {
    let obj = raw_val
        .as_object()
        .ok_or("DOMAIN_FIELD_INVALID: grant must be JSON object")?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err("DOMAIN_FIELD_INVALID: grant v must be 1".to_string());
    }
    let pk_hex = obj
        .get("issuer_node_pk")
        .and_then(|v| v.as_str())
        .ok_or("DOMAIN_FIELD_INVALID: missing issuer_node_pk")?
        .to_ascii_lowercase();
    if !is_lowercase_hex(&pk_hex, 64) {
        return Err("DOMAIN_FIELD_INVALID: invalid issuer_node_pk".to_string());
    }
    if let Some(allowed) = allowed_node_pks {
        if !allowed.iter().any(|p| p.eq_ignore_ascii_case(&pk_hex)) {
            return Err("ADMIN_SIGNATURE_REQUIRED: issuer_node_pk not in active topology".to_string());
        }
    }
    let pk: [u8; 32] = hex_to_array(&pk_hex, "issuer_node_pk")?;
    let sig_hex = obj
        .get("issuer_sig_hex")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing issuer_sig_hex")?;
    let sig64: [u8; 64] = hex_to_array(sig_hex, "issuer_sig_hex")?;
    let unsigned = omit_json_key(raw_val, "issuer_sig_hex")?;
    let canonical = canonical_json_bytes(&unsigned)?;
    let mut msg = Vec::with_capacity(20 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-GRANT-V3|");
    msg.extend_from_slice(&canonical);
    if !ed25519_verify(&pk, &msg, &sig64) {
        return Err("ADMIN_SIGNATURE_REQUIRED: grant signature invalid".to_string());
    }
    Ok(())
}

pub fn verify_tenant_kick_notice_raw(
    raw_val: &serde_json::Value,
    domain_root_pk_hex: &str,
    now_sec: Option<u32>,
    revoked_delegations: &[String],
) -> Result<(), String> {
    let obj = raw_val
        .as_object()
        .ok_or("DOMAIN_FIELD_INVALID: kick notice must be JSON object")?;
    if obj.get("v").and_then(|v| v.as_u64()) != Some(1) {
        return Err("DOMAIN_FIELD_INVALID: kick notice v must be 1".to_string());
    }
    let root_norm = domain_root_pk_hex.to_ascii_lowercase();
    let root_pk: [u8; 32] = hex_to_array(&root_norm, "domain_root_pk")?;
    let expected_did = derive_domain_id(&root_pk);
    if obj.get("domain_id").and_then(|v| v.as_str()) != Some(expected_did.as_str()) {
        return Err("DOMAIN_FIELD_INVALID: kick notice domain_id mismatch".to_string());
    }
    let Some(t_uid) = obj.get("target_uid").and_then(|v| v.as_str()) else {
        return Err("DOMAIN_FIELD_INVALID: kick notice missing target_uid".to_string());
    };
    if !is_valid_uid_strict(t_uid) {
        return Err("DOMAIN_FIELD_INVALID: kick notice invalid target_uid".to_string());
    }
    if obj.get("rejoin_epoch").and_then(|v| v.as_u64()).is_none() {
        return Err("DOMAIN_FIELD_INVALID: kick notice missing rejoin_epoch".to_string());
    }
    if obj.get("kicked_at_ms").and_then(|v| v.as_i64()).is_none() {
        return Err("DOMAIN_FIELD_INVALID: kick notice missing kicked_at_ms".to_string());
    }
    if obj.get("purge_cloud_data").and_then(|v| v.as_bool()).is_none() {
        return Err("DOMAIN_FIELD_INVALID: kick notice missing purge_cloud_data".to_string());
    }
    let signer_pk_hex = obj
        .get("signer_pk")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing signer_pk")?
        .to_ascii_lowercase();
    if signer_pk_hex != root_norm {
        let cert_val = obj
            .get("delegation_cert")
            .ok_or("ADMIN_SIGNATURE_REQUIRED: operator kick requires delegation_cert")?;
        let cert: AdminDelegationCert = serde_json::from_value(cert_val.clone())
            .map_err(|_| "DOMAIN_FIELD_INVALID: malformed delegation_cert in kick notice")?;
        if revoked_delegations.iter().any(|r| r == &cert.delegation_id) {
            return Err("DELEGATION_REVOKED: kick notice operator delegation revoked".to_string());
        }
        if cert.delegatee_pk.to_ascii_lowercase() != signer_pk_hex {
            return Err("ADMIN_SIGNATURE_REQUIRED: signer_pk does not match delegation_cert".to_string());
        }
        verify_delegation_cert(&cert, &root_norm, now_sec, Some("kick_tenant"), None)?;
    }
    let signer_pk: [u8; 32] = hex_to_array(&signer_pk_hex, "signer_pk")?;
    let sig_hex = obj
        .get("sig_hex")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing sig_hex")?;
    let sig64: [u8; 64] = hex_to_array(sig_hex, "sig_hex")?;
    let unsigned = omit_json_key(raw_val, "sig_hex")?;
    let canonical = canonical_json_bytes(&unsigned)?;
    let mut msg = Vec::with_capacity(19 + canonical.len());
    msg.extend_from_slice(b"CAT-TENANT-KICK-V3|");
    msg.extend_from_slice(&canonical);
    if !ed25519_verify(&signer_pk, &msg, &sig64) {
        return Err("ADMIN_SIGNATURE_REQUIRED: kick notice signature invalid".to_string());
    }
    Ok(())
}

// ---- Multi-Tenant E2EE (`v3_tenant_aead`) & Sealed Webhook (`v3_webhook_sealed`) ----

pub fn derive_tenant_root_key(account_master_seed: &[u8; 32]) -> [u8; 32] {
    hkdf_sha256_32(
        account_master_seed,
        b"CATLINK-ID-SALT-V2",
        b"CATLINK-TENANT-ROOT-V3",
    )
}

pub fn derive_lan_auth_key_v3(account_master_seed: &[u8; 32], uid: &str) -> Result<[u8; 32], String> {
    assert_no_pipe_or_null(uid, "uid")?;
    let root_key = derive_tenant_root_key(account_master_seed);
    let info = format!("CAT-LAN-AUTH-V3|{uid}");
    Ok(hkdf_sha256_32(&root_key, b"CAT-LAN-SALT-V3", info.as_bytes()))
}

#[allow(clippy::too_many_arguments)]
pub fn build_tenant_envelope_v3_aad(
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    from_peer: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
) -> Result<Vec<u8>, String> {
    assert_no_pipe_or_null(domain_id, "domain_id")?;
    assert_no_pipe_or_null(tenant_uid, "tenant_uid")?;
    assert_no_pipe_or_null(target_entity, "target_entity")?;
    assert_no_pipe_or_null(msg_id, "msg_id")?;
    assert_no_pipe_or_null(from_peer, "from_peer")?;
    assert_no_pipe_or_null(origin_kind, "origin_kind")?;
    assert_no_pipe_or_null(compression, "compression")?;
    assert_no_pipe_or_null(msg_salt_hex, "msg_salt_hex")?;
    Ok(format!(
        "CAT-TENANT-ENV-V3|v3_tenant_aead|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}|{from_peer}|{origin_kind}|{compression}|{created_at_ms}|{msg_salt_hex}"
    )
    .into_bytes())
}

pub fn build_tenant_envelope_v3_sign_digest(
    aad: &[u8],
    nonce12: &[u8; 12],
    ciphertext_raw: &[u8],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"CAT-TENANT-SIG-V3|");
    h.update((aad.len() as u32).to_be_bytes());
    h.update(aad);
    h.update(nonce12);
    h.update(ciphertext_raw);
    let d = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&d);
    out
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_tenant_envelope_v3(
    account_master_seed: &[u8; 32],
    device_ed25519_seed: &[u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    from_peer: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    plaintext: &[u8],
    msg_salt16: &[u8; 16],
    nonce12: &[u8; 12],
) -> Result<TenantEncryptedEnvelopeV3, String> {
    let msg_salt_hex = hex::encode(msg_salt16);
    let aad = build_tenant_envelope_v3_aad(
        domain_id,
        tenant_uid,
        target_entity,
        msg_id,
        from_peer,
        origin_kind,
        compression,
        created_at_ms,
        &msg_salt_hex,
    )?;
    let root_key = derive_tenant_root_key(account_master_seed);
    let info = format!("CAT-TENANT-AEAD-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let msg_key = hkdf_sha256_32(&root_key, msg_salt16, info.as_bytes());
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
    let ct_raw = cipher
        .encrypt(
            Nonce::from_slice(nonce12),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| "AEAD_ENCRYPT_FAILED".to_string())?;

    let mut sha = Sha256::new();
    sha.update(nonce12);
    sha.update(&ct_raw);
    let plain_sha256 = hex::encode(sha.finalize());

    let sig_digest = build_tenant_envelope_v3_sign_digest(&aad, nonce12, &ct_raw);
    let sig64 = ed25519_sign(device_ed25519_seed, &sig_digest);

    Ok(TenantEncryptedEnvelopeV3 {
        enc_scheme: "v3_tenant_aead".to_string(),
        msg_salt_hex,
        nonce_hex: hex::encode(nonce12),
        ciphertext_b64: B64_STD.encode(&ct_raw),
        plain_sha256,
        sender_sig_hex: hex::encode(sig64),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn decrypt_tenant_envelope_v3(
    account_master_seed: &[u8; 32],
    sender_device_pk: &[u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    from_peer: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
    nonce_hex: &str,
    ciphertext_b64: &str,
    plain_sha256: &str,
    sender_sig_hex: &str,
) -> Result<Vec<u8>, String> {
    let salt16: [u8; 16] = hex_to_array(msg_salt_hex, "msg_salt_hex")?;
    let nonce12: [u8; 12] = hex_to_array(nonce_hex, "nonce_hex")?;
    let ct_raw = B64_STD
        .decode(ciphertext_b64)
        .map_err(|_| "AEAD_CIPHERTEXT_INVALID".to_string())?;
    let mut sha = Sha256::new();
    sha.update(nonce12);
    sha.update(&ct_raw);
    let expected_sha = hex::encode(sha.finalize());
    if !ct_eq(expected_sha.as_bytes(), plain_sha256.to_ascii_lowercase().as_bytes()) {
        return Err("AEAD_AUTH_FAILED: plain_sha256 mismatch".to_string());
    }
    let aad = build_tenant_envelope_v3_aad(
        domain_id,
        tenant_uid,
        target_entity,
        msg_id,
        from_peer,
        origin_kind,
        compression,
        created_at_ms,
        msg_salt_hex,
    )?;
    let sig_digest = build_tenant_envelope_v3_sign_digest(&aad, &nonce12, &ct_raw);
    let sig64: [u8; 64] = hex_to_array(sender_sig_hex, "sender_sig_hex")?;
    if !ed25519_verify(sender_device_pk, &sig_digest, &sig64) {
        return Err("SIGNATURE_INVALID".to_string());
    }
    let root_key = derive_tenant_root_key(account_master_seed);
    let info = format!("CAT-TENANT-AEAD-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let msg_key = hkdf_sha256_32(&root_key, &salt16, info.as_bytes());
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
    cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: &ct_raw,
                aad: &aad,
            },
        )
        .map_err(|_| "AEAD_AUTH_FAILED".to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn seal_webhook_envelope_v3(
    recipient_account_x25519_pk: &[u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    created_at_ms: i64,
    plaintext: &[u8],
    eph_x25519_sk_raw: [u8; 32],
    msg_salt16: &[u8; 16],
    nonce12: &[u8; 12],
) -> Result<SealedWebhookEnvelopeV3, String> {
    assert_no_pipe_or_null(domain_id, "domain_id")?;
    assert_no_pipe_or_null(tenant_uid, "tenant_uid")?;
    assert_no_pipe_or_null(target_entity, "target_entity")?;
    assert_no_pipe_or_null(msg_id, "msg_id")?;

    let eph_sk = X25519StaticSecret::from(clamp_x25519(eph_x25519_sk_raw));
    let eph_pk = X25519PublicKey::from(&eph_sk).to_bytes();
    let eph_pk_hex = hex::encode(eph_pk);
    let shared = x25519_shared_secret(eph_x25519_sk_raw, *recipient_account_x25519_pk)?;

    let mut seal_salt = Vec::with_capacity(16 + 32 + 32);
    seal_salt.extend_from_slice(msg_salt16);
    seal_salt.extend_from_slice(&eph_pk);
    seal_salt.extend_from_slice(recipient_account_x25519_pk);

    let info = format!("CAT-WEBHOOK-SEAL-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let seal_key = hkdf_sha256_32(&shared, &seal_salt, info.as_bytes());
    let msg_salt_hex = hex::encode(msg_salt16);
    let aad = format!(
        "CAT-WEBHOOK-ENV-V3|v3_webhook_sealed|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}|{eph_pk_hex}|{created_at_ms}|{msg_salt_hex}"
    );
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&seal_key));
    let ct_raw = cipher
        .encrypt(
            Nonce::from_slice(nonce12),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "WEBHOOK_SEAL_FAILED".to_string())?;

    let mut sha = Sha256::new();
    sha.update(nonce12);
    sha.update(&ct_raw);
    let plain_sha256 = hex::encode(sha.finalize());

    Ok(SealedWebhookEnvelopeV3 {
        enc_scheme: "v3_webhook_sealed".to_string(),
        eph_x25519_pk: eph_pk_hex,
        msg_salt_hex,
        nonce_hex: hex::encode(nonce12),
        ciphertext_b64: B64_STD.encode(&ct_raw),
        plain_sha256,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn unseal_webhook_envelope_v3(
    recipient_account_x25519_sk_raw: [u8; 32],
    domain_id: &str,
    tenant_uid: &str,
    target_entity: &str,
    msg_id: &str,
    eph_x25519_pk_hex: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
    nonce_hex: &str,
    ciphertext_b64: &str,
    plain_sha256: &str,
) -> Result<Vec<u8>, String> {
    let eph_pk: [u8; 32] = hex_to_array(eph_x25519_pk_hex, "eph_x25519_pk")?;
    let salt16: [u8; 16] = hex_to_array(msg_salt_hex, "msg_salt_hex")?;
    let nonce12: [u8; 12] = hex_to_array(nonce_hex, "nonce_hex")?;
    let ct_raw = B64_STD
        .decode(ciphertext_b64)
        .map_err(|_| "AEAD_CIPHERTEXT_INVALID".to_string())?;

    let mut sha = Sha256::new();
    sha.update(nonce12);
    sha.update(&ct_raw);
    let expected_sha = hex::encode(sha.finalize());
    if !ct_eq(expected_sha.as_bytes(), plain_sha256.to_ascii_lowercase().as_bytes()) {
        return Err("AEAD_AUTH_FAILED: webhook plain_sha256 mismatch".to_string());
    }

    let acct_sk = X25519StaticSecret::from(clamp_x25519(recipient_account_x25519_sk_raw));
    let acct_pk = X25519PublicKey::from(&acct_sk).to_bytes();
    let shared = x25519_shared_secret(recipient_account_x25519_sk_raw, eph_pk)?;
    let mut seal_salt = Vec::with_capacity(16 + 32 + 32);
    seal_salt.extend_from_slice(&salt16);
    seal_salt.extend_from_slice(&eph_pk);
    seal_salt.extend_from_slice(&acct_pk);

    let info = format!("CAT-WEBHOOK-SEAL-V3|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}");
    let seal_key = hkdf_sha256_32(&shared, &seal_salt, info.as_bytes());
    let aad = format!(
        "CAT-WEBHOOK-ENV-V3|v3_webhook_sealed|{domain_id}|{tenant_uid}|{target_entity}|{msg_id}|{}|{created_at_ms}|{msg_salt_hex}",
        hex::encode(eph_pk)
    );
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&seal_key));
    cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload {
                msg: &ct_raw,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "AEAD_AUTH_FAILED".to_string())
}

// ---- CAT-AUTH-V3 & CAT-DOMAIN-CTL-V3 ----

#[allow(clippy::too_many_arguments)]
pub fn build_auth_v3_sign_payload(
    challenge: &str,
    node_id: &str,
    cert_sha256: &str,
    domain_id: &str,
    uid: &str,
    device_id: &str,
    auth_mode: &str,
    pass_or_grant_id: &str,
    enroll_token_sha256: &str,
    timestamp_ms: i64,
) -> Result<Vec<u8>, String> {
    let cert_norm = cert_sha256.to_ascii_lowercase();
    if !is_lowercase_hex(&cert_norm, 64) {
        return Err("DOMAIN_FIELD_INVALID: cert_sha256 must be 64-char hex".to_string());
    }
    assert_no_pipe_or_null(challenge, "challenge")?;
    assert_no_pipe_or_null(node_id, "node_id")?;
    assert_no_pipe_or_null(domain_id, "domain_id")?;
    assert_no_pipe_or_null(uid, "uid")?;
    assert_no_pipe_or_null(device_id, "device_id")?;
    assert_no_pipe_or_null(auth_mode, "auth_mode")?;
    assert_no_pipe_or_null(pass_or_grant_id, "pass_or_grant_id")?;
    assert_no_pipe_or_null(enroll_token_sha256, "enroll_token_sha256")?;
    Ok(format!(
        "CAT-AUTH-V3|{challenge}|{node_id}|{cert_norm}|{domain_id}|{uid}|{device_id}|{auth_mode}|{pass_or_grant_id}|{enroll_token_sha256}|{timestamp_ms}"
    )
    .into_bytes())
}

#[allow(clippy::too_many_arguments)]
pub fn verify_auth_v3_sig(
    device_ed25519_pk_hex: &str,
    challenge: &str,
    node_id: &str,
    cert_sha256: &str,
    domain_id: &str,
    uid: &str,
    device_id: &str,
    auth_mode: &str,
    pass_or_grant_id: &str,
    enroll_token_sha256: &str,
    timestamp_ms: i64,
    sig_hex: &str,
) -> bool {
    let Ok(pk) = hex_to_array::<32>(device_ed25519_pk_hex, "device_ed25519_pk") else {
        return false;
    };
    let Ok(sig) = hex_to_array::<64>(sig_hex, "device_sig_hex") else {
        return false;
    };
    let Ok(msg) = build_auth_v3_sign_payload(
        challenge,
        node_id,
        cert_sha256,
        domain_id,
        uid,
        device_id,
        auth_mode,
        pass_or_grant_id,
        enroll_token_sha256,
        timestamp_ms,
    ) else {
        return false;
    };
    ed25519_verify(&pk, &msg, &sig)
}

pub fn build_domain_control_sign_payload(
    domain_id: &str,
    target_node_id: &str,
    action: &str,
    nonce_hex: &str,
    timestamp_ms: i64,
    params_without_auth_sig: &serde_json::Value,
) -> Result<Vec<u8>, String> {
    assert_no_pipe_or_null(domain_id, "domain_id")?;
    assert_no_pipe_or_null(target_node_id, "target_node_id")?;
    assert_no_pipe_or_null(action, "action")?;
    if target_node_id.is_empty() || target_node_id == "*" {
        return Err("DOMAIN_FIELD_INVALID: target_node_id must be concrete (never '*')".to_string());
    }
    if !is_lowercase_hex(nonce_hex, 32) {
        return Err("DOMAIN_FIELD_INVALID: nonce_hex must be 32 lowercase hex chars".to_string());
    }
    let clean = omit_json_key(params_without_auth_sig, "auth_sig")?;
    let canon = canonical_json_bytes(&clean)?;
    let prefix = format!("CAT-DOMAIN-CTL-V3|{domain_id}|{target_node_id}|{action}|{nonce_hex}|{timestamp_ms}|");
    let mut out = Vec::with_capacity(prefix.len() + canon.len());
    out.extend_from_slice(prefix.as_bytes());
    out.extend_from_slice(&canon);
    Ok(out)
}

pub fn verify_domain_control_raw(
    domain_id: &str,
    expected_target_node_id: &str,
    action: &str,
    params_with_auth_sig: &serde_json::Value,
) -> Result<(String, String, i64, Option<AdminDelegationCert>), String> {
    let auth_sig = params_with_auth_sig
        .get("auth_sig")
        .and_then(|v| v.as_object())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing auth_sig")?;
    let target_node_id = auth_sig
        .get("target_node_id")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing target_node_id")?;
    if target_node_id != expected_target_node_id {
        return Err("ADMIN_SIGNATURE_REQUIRED: target_node_id mismatch".to_string());
    }
    let signer_pk_hex = auth_sig
        .get("signer_pk")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing signer_pk")?
        .to_ascii_lowercase();
    let nonce_hex = auth_sig
        .get("nonce_hex")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing nonce_hex")?;
    let timestamp_ms = auth_sig
        .get("timestamp_ms")
        .and_then(|v| v.as_i64())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing timestamp_ms")?;
    let sig_hex = auth_sig
        .get("sig_hex")
        .and_then(|v| v.as_str())
        .ok_or("ADMIN_SIGNATURE_REQUIRED: missing sig_hex")?;

    let signer_pk: [u8; 32] = hex_to_array(&signer_pk_hex, "signer_pk")?;
    let sig64: [u8; 64] = hex_to_array(sig_hex, "sig_hex")?;
    let msg = build_domain_control_sign_payload(
        domain_id,
        target_node_id,
        action,
        nonce_hex,
        timestamp_ms,
        params_with_auth_sig,
    )?;
    if !ed25519_verify(&signer_pk, &msg, &sig64) {
        return Err("ADMIN_SIGNATURE_REQUIRED: auth_sig Ed25519 verification failed".to_string());
    }
    let delegation = if let Some(dc) = auth_sig.get("delegation_cert") {
        if dc.is_null() {
            None
        } else {
            let parsed: AdminDelegationCert = serde_json::from_value(dc.clone())
                .map_err(|_| "DOMAIN_FIELD_INVALID: invalid delegation_cert in auth_sig")?;
            Some(parsed)
        }
    } else {
        None
    };
    Ok((signer_pk_hex, nonce_hex.to_string(), timestamp_ms, delegation))
}

/// Validates complete 30-byte CBIN-V2 header and exact wire stream byte length for tenant bundles.
pub fn validate_cbin_v2_header_and_size(
    header30: &[u8],
    actual_wire_bytes: u64,
    max_plain_bytes: u64,
) -> Result<u64, String> {
    if header30.len() < CBIN_V2_HEADER_BYTES {
        return Err("TENANT_BUNDLE_MUST_BE_CBIN_V2: file shorter than 30-byte CBIN\\x02 header".to_string());
    }
    if &header30[0..5] != CBIN_V2_MAGIC {
        return Err("TENANT_BUNDLE_MUST_BE_CBIN_V2: invalid CBIN\\x02 magic header".to_string());
    }
    if header30[5] != 0x00 {
        return Err(format!("TENANT_BUNDLE_MUST_BE_CBIN_V2: unsupported flags 0x{:02x}", header30[5]));
    }
    let chunk_plain_size = u32::from_be_bytes([header30[6], header30[7], header30[8], header30[9]]);
    if !(CBIN_V2_MIN_CHUNK_PLAIN_BYTES..=CBIN_V2_MAX_CHUNK_PLAIN_BYTES).contains(&chunk_plain_size) {
        return Err(format!(
            "TENANT_BUNDLE_MUST_BE_CBIN_V2: chunk_plain_size out of bounds: {chunk_plain_size}"
        ));
    }
    let plain_total_bytes = u64::from_be_bytes([
        header30[10],
        header30[11],
        header30[12],
        header30[13],
        header30[14],
        header30[15],
        header30[16],
        header30[17],
    ]);
    if plain_total_bytes == 0 || plain_total_bytes > max_plain_bytes {
        return Err(format!(
            "TENANT_BUNDLE_MUST_BE_CBIN_V2: plain_total_bytes out of bounds: {plain_total_bytes}"
        ));
    }
    let chunk_u64 = chunk_plain_size as u64;
    let num_chunks = plain_total_bytes
        .checked_add(chunk_u64 - 1)
        .ok_or("TENANT_BUNDLE_MUST_BE_CBIN_V2: size overflow")?
        / chunk_u64;
    let expected_wire = (CBIN_V2_HEADER_BYTES as u64)
        .checked_add(plain_total_bytes)
        .and_then(|v| v.checked_add(num_chunks.saturating_mul(CBIN_V2_CHUNK_FRAMING_BYTES)))
        .ok_or("TENANT_BUNDLE_MUST_BE_CBIN_V2: wire size overflow")?;
    if actual_wire_bytes != expected_wire {
        return Err(format!(
            "TENANT_BUNDLE_MUST_BE_CBIN_V2: wire length mismatch (actual={actual_wire_bytes}, expected={expected_wire})"
        ));
    }
    Ok(plain_total_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load_v3_golden_vectors() -> serde_json::Value {
        let raw = include_str!("../../docs/catlink-v3-golden-vectors.json");
        parse_jcs_lite_strict(raw).expect("golden vectors json must pass strict JCS-Lite parser")
    }

    #[test]
    fn verifies_all_v3_golden_vectors_bit_for_bit() {
        let vec = load_v3_golden_vectors();
        let seeds = &vec["seeds"];

        // 1. JCS-Lite canonicalization ("10" before "2") & negative guards
        let canon = canonical_json_string(&vec["jcs_lite"]["input"]).unwrap();
        assert_eq!(canon, vec["jcs_lite"]["canonical_utf8"].as_str().unwrap());
        assert!(parse_jcs_lite_strict(r#"{"a":1,"a":2}"#).is_err());
        assert!(parse_jcs_lite_strict(r#"{"a":1.5}"#).is_err());
        assert!(parse_jcs_lite_strict(r#"{"中文":1}"#).is_err());
        assert!(parse_jcs_lite_strict("[[[[[[[[[1]]]]]]]]]").is_err());

        // 2. Domain ID & safety code
        let root_pk: [u8; 32] = hex_to_array(seeds["domain_root_pk_hex"].as_str().unwrap(), "root_pk").unwrap();
        assert_eq!(derive_domain_id(&root_pk), vec["domain_identity"]["domain_id"].as_str().unwrap());
        assert_eq!(
            derive_domain_safety_code(&root_pk),
            vec["domain_identity"]["domain_safety_code"].as_str().unwrap()
        );

        // 3. Delegation cert + 116B compact block
        let del_cert: AdminDelegationCert = serde_json::from_value(vec["delegation_cert"]["cert"].clone()).unwrap();
        verify_delegation_cert(
            &del_cert,
            seeds["domain_root_pk_hex"].as_str().unwrap(),
            Some(1797336100),
            Some("issue_pass"),
            Some("node-sh-1"),
        )
        .unwrap();
        let compact = encode_operator_compact_116(&del_cert).unwrap();
        assert_eq!(hex::encode(compact), vec["delegation_cert"]["compact_116_hex"].as_str().unwrap());
        let dec_op = decode_operator_compact_116(&compact, &root_pk).unwrap();
        assert_eq!(dec_op.delegation_id, del_cert.delegation_id);
        assert_eq!(dec_op.delegatee_pk, del_cert.delegatee_pk);
        assert_eq!(dec_op.perm_mask, del_cert.perm_mask);
        verify_delegation_cert(&dec_op, seeds["domain_root_pk_hex"].as_str().unwrap(), Some(1797336100), Some("kick_tenant"), None).unwrap();

        // 4. relays_bin_v3 (IPv4 + IPv6 + Host + default SNI reduction)
        let relays: Vec<CardRelayEndpoint> = serde_json::from_value(vec["relays_bin_v3"]["relays"].clone()).unwrap();
        let enc_relays = encode_relays_bin_v3(&relays).unwrap();
        assert_eq!(hex::encode(&enc_relays), vec["relays_bin_v3"]["encoded_hex"].as_str().unwrap());
        let (dec_relays, next_off) = decode_relays_bin_v3(&enc_relays, 0).unwrap();
        assert_eq!(next_off, enc_relays.len());
        assert_eq!(dec_relays, relays);

        // 5. catlink://a1# root-signed bound & operator-signed 116B open
        let a1_root_uri = vec["array_access_pass_a1"]["root_signed_bound"]["uri"].as_str().unwrap();
        let dec_root = decode_array_access_pass_a1(a1_root_uri).unwrap();
        let exp_root: DecodedArrayAccessPassA1 =
            serde_json::from_value(vec["array_access_pass_a1"]["root_signed_bound"]["expected"].clone()).unwrap();
        assert_eq!(dec_root, exp_root);

        let a1_op_uri = vec["array_access_pass_a1"]["operator_signed_open"]["uri"].as_str().unwrap();
        let dec_op_pass = decode_array_access_pass_a1(a1_op_uri).unwrap();
        let exp_op_pass: DecodedArrayAccessPassA1 =
            serde_json::from_value(vec["array_access_pass_a1"]["operator_signed_open"]["expected"].clone()).unwrap();
        assert_eq!(dec_op_pass, exp_op_pass);

        // Negative: tampered signature / reserved flags / trailing padding rejected
        let mut tampered_bytes = decode_strict_base64url(&a1_op_uri["catlink://a1#".len()..], "a1").unwrap();
        tampered_bytes[1] |= 0x40;
        assert!(decode_array_access_pass_a1(&format!("catlink://a1#{}", B64_URL.encode(&tampered_bytes))).unwrap_err().contains("UNSUPPORTED_A1_FLAGS"));
        assert!(decode_array_access_pass_a1(&format!("{a1_root_uri}==")).is_err());

        // 6. DomainTopology
        let (did, rpk, epoch, _, _) = verify_domain_topology_raw(
            &vec["domain_topology"],
            Some(seeds["domain_root_pk_hex"].as_str().unwrap()),
        )
        .unwrap();
        assert_eq!(did, vec["domain_identity"]["domain_id"].as_str().unwrap());
        assert_eq!(rpk, seeds["domain_root_pk_hex"].as_str().unwrap());
        assert_eq!(epoch, 1);

        // 7. TenantGrantCert (verify + deterministic re-sign)
        let node_pk_hex = seeds["node_ed25519_pk_hex"].as_str().unwrap().to_string();
        verify_tenant_grant_cert_raw(&vec["tenant_grant_cert"], Some(&[node_pk_hex.clone()])).unwrap();
        let node_seed: [u8; 32] = hex_to_array(seeds["node_ed25519_seed_hex"].as_str().unwrap(), "node_seed").unwrap();
        let resigned_grant = sign_tenant_grant_cert_raw(&node_seed, vec["tenant_grant_cert"].clone()).unwrap();
        assert_eq!(
            resigned_grant["issuer_sig_hex"].as_str().unwrap(),
            vec["tenant_grant_cert"]["issuer_sig_hex"].as_str().unwrap()
        );

        // 8. TenantKickNotice (operator-signed + revocation check)
        verify_tenant_kick_notice_raw(
            &vec["tenant_kick_notice"],
            seeds["domain_root_pk_hex"].as_str().unwrap(),
            Some(1797337000),
            &[],
        )
        .unwrap();
        assert!(verify_tenant_kick_notice_raw(
            &vec["tenant_kick_notice"],
            seeds["domain_root_pk_hex"].as_str().unwrap(),
            Some(1797337000),
            &[del_cert.delegation_id.clone()],
        )
        .unwrap_err()
        .contains("DELEGATION_REVOKED"));

        // 9. Multi-tenant E2EE (`v3_tenant_aead`) + HKDF key derivation
        let t_seed: [u8; 32] = hex_to_array(seeds["tenant_master_seed_hex"].as_str().unwrap(), "t_seed").unwrap();
        let t_dev_seed: [u8; 32] = hex_to_array(seeds["tenant_device_seed_hex"].as_str().unwrap(), "t_dev_seed").unwrap();
        let t_dev_pk: [u8; 32] = hex_to_array(seeds["tenant_device_pk_hex"].as_str().unwrap(), "t_dev_pk").unwrap();
        let t_vec = &vec["tenant_e2ee_v3"];
        assert_eq!(hex::encode(derive_tenant_root_key(&t_seed)), t_vec["tenant_root_key_hex"].as_str().unwrap());
        assert_eq!(
            hex::encode(derive_lan_auth_key_v3(&t_seed, seeds["tenant_uid"].as_str().unwrap()).unwrap()),
            t_vec["lan_auth_key_v3_hex"].as_str().unwrap()
        );
        let msg_salt: [u8; 16] = hex_to_array(t_vec["encrypted"]["msg_salt_hex"].as_str().unwrap(), "salt").unwrap();
        let nonce12: [u8; 12] = hex_to_array(t_vec["encrypted"]["nonce_hex"].as_str().unwrap(), "nonce").unwrap();
        let re_enc = encrypt_tenant_envelope_v3(
            &t_seed,
            &t_dev_seed,
            t_vec["domain_id"].as_str().unwrap(),
            t_vec["tenant_uid"].as_str().unwrap(),
            t_vec["target_entity"].as_str().unwrap(),
            t_vec["msg_id"].as_str().unwrap(),
            t_vec["from_peer"].as_str().unwrap(),
            t_vec["origin_kind"].as_str().unwrap(),
            t_vec["compression"].as_str().unwrap(),
            t_vec["created_at_ms"].as_i64().unwrap(),
            t_vec["plaintext_utf8"].as_str().unwrap().as_bytes(),
            &msg_salt,
            &nonce12,
        )
        .unwrap();
        let exp_enc: TenantEncryptedEnvelopeV3 = serde_json::from_value(t_vec["encrypted"].clone()).unwrap();
        assert_eq!(re_enc, exp_enc);
        let dec_pt = decrypt_tenant_envelope_v3(
            &t_seed,
            &t_dev_pk,
            t_vec["domain_id"].as_str().unwrap(),
            t_vec["tenant_uid"].as_str().unwrap(),
            t_vec["target_entity"].as_str().unwrap(),
            t_vec["msg_id"].as_str().unwrap(),
            t_vec["from_peer"].as_str().unwrap(),
            t_vec["origin_kind"].as_str().unwrap(),
            t_vec["compression"].as_str().unwrap(),
            t_vec["created_at_ms"].as_i64().unwrap(),
            &re_enc.msg_salt_hex,
            &re_enc.nonce_hex,
            &re_enc.ciphertext_b64,
            &re_enc.plain_sha256,
            &re_enc.sender_sig_hex,
        )
        .unwrap();
        assert_eq!(dec_pt, t_vec["plaintext_utf8"].as_str().unwrap().as_bytes());

        // 10. Sealed Webhook (`v3_webhook_sealed`)
        let w_vec = &vec["webhook_sealed_v3"];
        let acct_x_pk: [u8; 32] = hex_to_array(seeds["tenant_account_x25519_pk_hex"].as_str().unwrap(), "xpk").unwrap();
        let acct_x_sk: [u8; 32] = hex_to_array(seeds["tenant_account_x25519_sk_hex"].as_str().unwrap(), "xsk").unwrap();
        let eph_sk: [u8; 32] = hex_to_array(seeds["webhook_eph_x25519_sk_hex"].as_str().unwrap(), "eph").unwrap();
        let w_salt: [u8; 16] = hex_to_array(w_vec["sealed"]["msg_salt_hex"].as_str().unwrap(), "wsalt").unwrap();
        let w_nonce: [u8; 12] = hex_to_array(w_vec["sealed"]["nonce_hex"].as_str().unwrap(), "wnonce").unwrap();
        let sealed = seal_webhook_envelope_v3(
            &acct_x_pk,
            w_vec["domain_id"].as_str().unwrap(),
            w_vec["tenant_uid"].as_str().unwrap(),
            w_vec["target_entity"].as_str().unwrap(),
            w_vec["msg_id"].as_str().unwrap(),
            w_vec["created_at_ms"].as_i64().unwrap(),
            w_vec["plaintext_utf8"].as_str().unwrap().as_bytes(),
            eph_sk,
            &w_salt,
            &w_nonce,
        )
        .unwrap();
        let exp_sealed: SealedWebhookEnvelopeV3 = serde_json::from_value(w_vec["sealed"].clone()).unwrap();
        assert_eq!(sealed, exp_sealed);
        let unsealed = unseal_webhook_envelope_v3(
            acct_x_sk,
            w_vec["domain_id"].as_str().unwrap(),
            w_vec["tenant_uid"].as_str().unwrap(),
            w_vec["target_entity"].as_str().unwrap(),
            w_vec["msg_id"].as_str().unwrap(),
            &sealed.eph_x25519_pk,
            w_vec["created_at_ms"].as_i64().unwrap(),
            &sealed.msg_salt_hex,
            &sealed.nonce_hex,
            &sealed.ciphertext_b64,
            &sealed.plain_sha256,
        )
        .unwrap();
        assert_eq!(unsealed, w_vec["plaintext_utf8"].as_str().unwrap().as_bytes());

        // 11. CAT-AUTH-V3 & CAT-DOMAIN-CTL-V3
        let ap = &vec["auth_v3"]["params"];
        let auth_payload = build_auth_v3_sign_payload(
            ap["challenge"].as_str().unwrap(),
            ap["nodeId"].as_str().unwrap(),
            ap["certSha256"].as_str().unwrap(),
            ap["domainId"].as_str().unwrap(),
            ap["uid"].as_str().unwrap(),
            ap["deviceId"].as_str().unwrap(),
            ap["authMode"].as_str().unwrap(),
            ap["passOrGrantId"].as_str().unwrap(),
            ap["enrollTokenSha256"].as_str().unwrap(),
            ap["timestampMs"].as_i64().unwrap(),
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(auth_payload).unwrap(),
            vec["auth_v3"]["sign_payload_utf8"].as_str().unwrap()
        );
        assert!(verify_auth_v3_sig(
            seeds["tenant_device_pk_hex"].as_str().unwrap(),
            ap["challenge"].as_str().unwrap(),
            ap["nodeId"].as_str().unwrap(),
            ap["certSha256"].as_str().unwrap(),
            ap["domainId"].as_str().unwrap(),
            ap["uid"].as_str().unwrap(),
            ap["deviceId"].as_str().unwrap(),
            ap["authMode"].as_str().unwrap(),
            ap["passOrGrantId"].as_str().unwrap(),
            ap["enrollTokenSha256"].as_str().unwrap(),
            ap["timestampMs"].as_i64().unwrap(),
            vec["auth_v3"]["device_sig_hex"].as_str().unwrap(),
        ));

        let ctl = &vec["domain_control_v3"];
        let (spk, nonce, ts, dc) = verify_domain_control_raw(
            ctl["domain_id"].as_str().unwrap(),
            ctl["target_node_id"].as_str().unwrap(),
            ctl["action"].as_str().unwrap(),
            &ctl["signed_params"],
        )
        .unwrap();
        assert_eq!(spk, seeds["operator_device_pk_hex"].as_str().unwrap());
        assert_eq!(nonce, "fefefefefefefefefefefefefefefefe");
        assert_eq!(ts, 1797336500000);
        assert!(dc.is_some());
        assert!(verify_domain_control_raw(
            ctl["domain_id"].as_str().unwrap(),
            "wrong-node",
            ctl["action"].as_str().unwrap(),
            &ctl["signed_params"],
        )
        .is_err());

        // 12. CBIN-V2 30B header validation
        let mut hdr = [0u8; 30];
        hdr[0..5].copy_from_slice(CBIN_V2_MAGIC);
        hdr[5] = 0;
        hdr[6..10].copy_from_slice(&4096u32.to_be_bytes());
        hdr[10..18].copy_from_slice(&8329u64.to_be_bytes()); // 3 chunks -> 30 + 8329 + 3*20 = 8419
        assert_eq!(validate_cbin_v2_header_and_size(&hdr, 8419, 32 * 1024 * 1024).unwrap(), 8329);
        assert!(validate_cbin_v2_header_and_size(&hdr, 8418, 32 * 1024 * 1024).is_err());
        hdr[4] = 1; // CBIN\x01 rejected for tenant
        assert!(validate_cbin_v2_header_and_size(&hdr, 8419, 32 * 1024 * 1024).is_err());
    }
}
