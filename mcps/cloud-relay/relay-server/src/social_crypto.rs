use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

use crate::crypto::{ct_eq, hmac_sha256_hex};

pub const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
pub const DEFAULT_RELAY_SNI: &str = "catrelay-v1.internal";
pub const CBIN_V2_MAGIC: &[u8; 5] = b"CBIN\x02";
pub const CBIN_V2_HEADER_BYTES: usize = 30;
pub const CBIN_V2_MAX_PLAIN_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct CardRelayEndpoint {
    pub node_id: String,
    pub host: String,
    pub port: u16,
    pub cert_sha256: String,
    pub sni: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedAdmissionTicket {
    pub v: u8,
    pub tid: String,
    pub issuer_node_id: String,
    pub exp_sec: u32,
    pub max_uses: u16,
    pub adm_sig_hex: String,
    pub raw_adm_body_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedFriendCardF1 {
    pub v: u8,
    pub flags: u8,
    pub reusable: bool,
    pub uid: String,
    pub safety_code: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub card_ver: u32,
    pub cid: String,
    pub card_exp_sec: u32,
    pub display_name: String,
    pub home_relays: Vec<CardRelayEndpoint>,
    pub admission: Option<DecodedAdmissionTicket>,
    pub card_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DecodedMigrationD1 {
    pub v: u8,
    pub flags: u8,
    pub uid: String,
    pub account_ed25519_pk: String,
    pub transfer_key_hex: String,
    pub nonce_hex: String,
    pub exp_sec: u32,
    pub device_enroll_token: String,
    pub confirm_6: String,
    pub account_master_seed_hex: String,
    pub home_relays: Vec<CardRelayEndpoint>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DeviceCert {
    pub v: u8,
    pub uid: String,
    pub device_id: String,
    pub device_ed25519_pk: String,
    pub account_ed25519_pk: String,
    pub account_x25519_pk: String,
    pub label: String,
    pub platform: String,
    pub issued_at_ms: i64,
    pub sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DeviceRevocationNotice {
    pub v: u8,
    pub uid: String,
    pub device_id: String,
    pub revoked_at_ms: i64,
    pub owner_sig_hex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct KeyWrapV2 {
    pub v: u8,
    pub room_id: String,
    pub new_epoch: u64,
    pub sender_uid: String,
    pub recipient_uid: String,
    pub eph_x25519_pk: String,
    pub nonce_hex: String,
    pub wrapped_key_b64: String,
    pub wrap_sig_hex: String,
}

pub fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = [0u8; 32];
    hk.expand(info, &mut okm).expect("HKDF-SHA256 32B expand");
    okm
}

pub fn clamp_x25519(mut raw: [u8; 32]) -> [u8; 32] {
    raw[0] &= 248;
    raw[31] &= 127;
    raw[31] |= 64;
    raw
}

pub fn hex_to_array<const N: usize>(s: &str, field: &str) -> Result<[u8; N], String> {
    let bytes = hex::decode(s).map_err(|_| format!("invalid hex for {field}"))?;
    if bytes.len() != N {
        return Err(format!("{field} must be {N} bytes, got {}", bytes.len()));
    }
    let mut arr = [0u8; N];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

pub fn assert_no_pipe(s: &str, field: &str) -> Result<(), String> {
    if s.contains('|') {
        return Err(format!("{field} must not contain '|'"));
    }
    Ok(())
}

pub fn canonicalize_json(val: &serde_json::Value) -> serde_json::Value {
    match val {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = serde_json::Map::new();
            for k in keys {
                out.insert(k.clone(), canonicalize_json(&map[k]));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json).collect())
        }
        other => other.clone(),
    }
}

pub fn ed25519_sign(seed: &[u8; 32], msg: &[u8]) -> [u8; 64] {
    let sk = SigningKey::from_bytes(seed);
    sk.sign(msg).to_bytes()
}

pub fn ed25519_verify(pub_bytes: &[u8; 32], msg: &[u8], sig_bytes: &[u8; 64]) -> bool {
    let Ok(vk) = VerifyingKey::from_bytes(pub_bytes) else {
        return false;
    };
    let sig = Signature::from_bytes(sig_bytes);
    vk.verify_strict(msg, &sig).is_ok()
}

pub fn x25519_shared_secret(priv_raw: [u8; 32], peer_pub: [u8; 32]) -> Result<[u8; 32], String> {
    let sk = X25519StaticSecret::from(clamp_x25519(priv_raw));
    let pk = X25519PublicKey::from(peer_pub);
    let ss = sk.diffie_hellman(&pk).to_bytes();
    if ct_eq(&ss, &[0u8; 32]) {
        return Err("X25519_LOW_ORDER_POINT".to_string());
    }
    Ok(ss)
}

pub fn derive_uid_from_ed25519_pk(ed_pk: &[u8; 32]) -> String {
    let digest = Sha256::digest(ed_pk);
    format!("u_{}", &hex::encode(digest)[..20])
}

pub fn derive_safety_code(ed_pk: &[u8; 32], x_pk: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(ed_pk);
    h.update(x_pk);
    let hex_str = hex::encode(h.finalize()).to_ascii_uppercase();
    format!("{}-{}-{}", &hex_str[0..4], &hex_str[4..8], &hex_str[8..12])
}

pub struct DerivedAccountIdentity {
    pub uid: String,
    pub safety_code: String,
    pub ed25519_seed: [u8; 32],
    pub ed25519_pk: [u8; 32],
    pub x25519_sk: [u8; 32],
    pub x25519_pk: [u8; 32],
    pub account_sync_key: [u8; 32],
    pub local_store_key: [u8; 32],
}

pub fn derive_account_identity(master_seed: &[u8; 32]) -> DerivedAccountIdentity {
    let salt = b"CATLINK-ID-SALT-V2";
    let ed25519_seed = hkdf_sha256_32(master_seed, salt, b"CATLINK-ED25519-ID-V2");
    let ed25519_pk = SigningKey::from_bytes(&ed25519_seed)
        .verifying_key()
        .to_bytes();
    let x25519_sk = clamp_x25519(hkdf_sha256_32(master_seed, salt, b"CATLINK-X25519-ID-V2"));
    let x25519_pk = X25519PublicKey::from(&X25519StaticSecret::from(x25519_sk)).to_bytes();
    let account_sync_key = hkdf_sha256_32(master_seed, salt, b"CATLINK-ACCOUNT-SYNC-V2");
    let local_store_key = hkdf_sha256_32(master_seed, salt, b"CATLINK-LOCAL-STORE-V2");
    let uid = derive_uid_from_ed25519_pk(&ed25519_pk);
    let safety_code = derive_safety_code(&ed25519_pk, &x25519_pk);
    DerivedAccountIdentity {
        uid,
        safety_code,
        ed25519_seed,
        ed25519_pk,
        x25519_sk,
        x25519_pk,
        account_sync_key,
        local_store_key,
    }
}

pub struct ClusterAuthorityKeys {
    pub topology_ed_seed: [u8; 32],
    pub topology_ed_pk: [u8; 32],
    pub issuer_ed_seed: [u8; 32],
    pub issuer_ed_pk: [u8; 32],
}

pub fn derive_cluster_authority_keys(cluster_secret: &str) -> ClusterAuthorityKeys {
    let salt = b"CATLINK-CLUSTER-SALT-V2";
    let ikm = cluster_secret.as_bytes();
    let topology_ed_seed = hkdf_sha256_32(ikm, salt, b"CATLINK-TOPOLOGY-ED25519-V2");
    let topology_ed_pk = SigningKey::from_bytes(&topology_ed_seed)
        .verifying_key()
        .to_bytes();
    let issuer_ed_seed = hkdf_sha256_32(ikm, salt, b"CATLINK-ISSUER-ED25519-V2");
    let issuer_ed_pk = SigningKey::from_bytes(&issuer_ed_seed)
        .verifying_key()
        .to_bytes();
    ClusterAuthorityKeys {
        topology_ed_seed,
        topology_ed_pk,
        issuer_ed_seed,
        issuer_ed_pk,
    }
}

pub fn canonical_dm_id(uid_a: &str, uid_b: &str) -> Result<String, String> {
    let a = uid_a.trim();
    let b = uid_b.trim();
    assert_no_pipe(a, "uid_a")?;
    assert_no_pipe(b, "uid_b")?;
    if !a.starts_with("u_") || !b.starts_with("u_") || a == b {
        return Err(format!("invalid dm pair: {a}, {b}"));
    }
    if a < b {
        Ok(format!("dm:{a}:{b}"))
    } else {
        Ok(format!("dm:{b}:{a}"))
    }
}

pub fn encode_crockford_base32(bytes: &[u8]) -> String {
    let mut bits: u32 = 0;
    let mut value: u32 = 0;
    let mut out = String::new();
    for &b in bytes {
        value = (value << 8) | (b as u32);
        bits += 8;
        while bits >= 5 {
            let idx = ((value >> (bits - 5)) & 31) as usize;
            out.push(CROCKFORD_ALPHABET[idx] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        let idx = ((value << (5 - bits)) & 31) as usize;
        out.push(CROCKFORD_ALPHABET[idx] as char);
    }
    out
}

pub fn decode_crockford_base32(input: &str) -> Result<Vec<u8>, String> {
    let mut bits: u32 = 0;
    let mut value: u32 = 0;
    let mut out = Vec::new();
    let mut any = false;
    for raw_ch in input.chars() {
        if raw_ch.is_ascii_whitespace() || raw_ch == '-' {
            continue;
        }
        any = true;
        let ch = match raw_ch.to_ascii_uppercase() {
            'I' | 'L' => '1',
            'O' => '0',
            c => c,
        };
        let pos = CROCKFORD_ALPHABET
            .iter()
            .position(|&b| b as char == ch)
            .ok_or_else(|| format!("invalid Crockford char '{raw_ch}'"))? as u32;
        value = (value << 5) | pos;
        bits += 5;
        if bits >= 8 {
            out.push(((value >> (bits - 8)) & 0xff) as u8);
            bits -= 8;
        }
    }
    if !any {
        return Err("empty Crockford Base32 input".to_string());
    }
    if bits > 0 && (value & ((1u32 << bits) - 1)) != 0 {
        return Err("non-zero trailing Crockford bits".to_string());
    }
    Ok(out)
}

pub fn encode_recovery_code(seed: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"CATLINK-REC-V2");
    h.update(seed);
    let chk = h.finalize();
    let mut raw35 = [0u8; 35];
    raw35[0..32].copy_from_slice(seed);
    raw35[32..35].copy_from_slice(&chk[0..3]);
    let b32 = encode_crockford_base32(&raw35);
    b32.as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect::<Vec<_>>()
        .join("-")
}

pub fn decode_recovery_code(code: &str) -> Result<[u8; 32], String> {
    let raw = decode_crockford_base32(code)?;
    if raw.len() != 35 {
        return Err(format!("expected 35 bytes, got {}", raw.len()));
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&raw[0..32]);
    let mut h = Sha256::new();
    h.update(b"CATLINK-REC-V2");
    h.update(&seed);
    let expected = h.finalize();
    if !ct_eq(&raw[32..35], &expected[0..3]) {
        return Err("RECOVERY_CODE_CHECKSUM_MISMATCH".to_string());
    }
    Ok(seed)
}

pub fn random_or_verify_device_cert_match(
    cert: &DeviceCert,
    expected_uid: &str,
    expected_device_id: &str,
) -> bool {
    cert.uid == expected_uid && cert.device_id == expected_device_id
}

pub fn verify_device_cert(cert: &DeviceCert) -> bool {
    if cert.v != 2
        || cert.device_id.trim().is_empty()
        || cert.device_id.len() > 64
        || cert.device_id.contains('|')
        || cert.device_id.chars().any(|c| c.is_control())
        || cert.platform.len() > 32
        || cert.platform.chars().any(|c| c.is_control())
        || cert.label.len() > 64
        || cert.label.chars().any(|c| c.is_control())
    {
        return false;
    }
    let Ok(acct_ed) = hex_to_array::<32>(&cert.account_ed25519_pk, "account_ed25519_pk") else {
        return false;
    };
    if cert.uid != derive_uid_from_ed25519_pk(&acct_ed) {
        return false;
    }
    if hex_to_array::<32>(&cert.device_ed25519_pk, "device_ed25519_pk").is_err()
        || hex_to_array::<32>(&cert.account_x25519_pk, "account_x25519_pk").is_err()
    {
        return false;
    }
    let Ok(sig) = hex_to_array::<64>(&cert.sig_hex, "sig_hex") else {
        return false;
    };
    let mut val = match serde_json::to_value(cert) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if let Some(obj) = val.as_object_mut() {
        obj.remove("sig_hex");
    }
    let canonical = serde_json::to_string(&canonicalize_json(&val)).unwrap_or_default();
    let msg = format!("CAT-DEVCERT-V2|{canonical}");
    ed25519_verify(&acct_ed, msg.as_bytes(), &sig)
}

pub fn verify_device_revocation_notice(
    notice: &DeviceRevocationNotice,
    account_ed25519_pk_hex: &str,
) -> bool {
    if notice.v != 2 {
        return false;
    }
    let Ok(acct_ed) = hex_to_array::<32>(account_ed25519_pk_hex, "account_ed25519_pk") else {
        return false;
    };
    if notice.uid != derive_uid_from_ed25519_pk(&acct_ed) {
        return false;
    }
    let Ok(sig) = hex_to_array::<64>(&notice.owner_sig_hex, "owner_sig_hex") else {
        return false;
    };
    let mut val = match serde_json::to_value(notice) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if let Some(obj) = val.as_object_mut() {
        obj.remove("owner_sig_hex");
    }
    let canonical = serde_json::to_string(&canonicalize_json(&val)).unwrap_or_default();
    let msg = format!("CAT-DEVREV-V2|{canonical}");
    ed25519_verify(&acct_ed, msg.as_bytes(), &sig)
}

pub fn verify_auth_v2_cluster_hmac(
    cluster_secret: &str,
    challenge: &str,
    peer_id: &str,
    machine_id: &str,
    role: &str,
    timestamp_ms: i64,
    provided_hex: &str,
) -> bool {
    if challenge.contains('|')
        || peer_id.contains('|')
        || machine_id.contains('|')
        || role.contains('|')
    {
        return false;
    }
    let payload =
        format!("CAT-AUTH-V2-CLUSTER|{challenge}|{peer_id}|{machine_id}|{role}|{timestamp_ms}");
    let expected = hmac_sha256_hex(cluster_secret.as_bytes(), payload.as_bytes());
    ct_eq(
        expected.as_bytes(),
        provided_hex.trim().to_ascii_lowercase().as_bytes(),
    )
}

pub fn verify_auth_v2_user_sig(
    device_ed25519_pk_hex: &str,
    challenge: &str,
    uid: &str,
    device_id: &str,
    timestamp_ms: i64,
    sig_hex: &str,
) -> bool {
    if challenge.contains('|') || uid.contains('|') || device_id.contains('|') {
        return false;
    }
    let Ok(pk) = hex_to_array::<32>(device_ed25519_pk_hex, "device_ed25519_pk") else {
        return false;
    };
    let Ok(sig) = hex_to_array::<64>(sig_hex, "device_sig_hex") else {
        return false;
    };
    let payload = format!("CAT-AUTH-V2-USER|{challenge}|{uid}|{device_id}|{timestamp_ms}");
    ed25519_verify(&pk, payload.as_bytes(), &sig)
}

pub fn verify_recovery_enroll_sig(
    account_ed25519_pk_hex: &str,
    challenge: &str,
    uid: &str,
    device_id: &str,
    timestamp_ms: i64,
    sig_hex: &str,
) -> bool {
    if challenge.contains('|') || uid.contains('|') || device_id.contains('|') {
        return false;
    }
    let Ok(pk) = hex_to_array::<32>(account_ed25519_pk_hex, "account_ed25519_pk") else {
        return false;
    };
    let Ok(sig) = hex_to_array::<64>(sig_hex, "recovery_sig_hex") else {
        return false;
    };
    let payload = format!("CAT-RECOVERY-ENROLL-V2|{challenge}|{uid}|{device_id}|{timestamp_ms}");
    ed25519_verify(&pk, payload.as_bytes(), &sig)
}

pub fn compute_key_id(epoch_key: &[u8; 32]) -> String {
    hex::encode(Sha256::digest(epoch_key))[..16].to_string()
}

pub fn derive_dm_root_key(
    self_x_sk: [u8; 32],
    peer_x_pk: [u8; 32],
    self_uid: &str,
    peer_uid: &str,
    self_x_pk: [u8; 32],
) -> Result<[u8; 32], String> {
    let dm_id = canonical_dm_id(self_uid, peer_uid)?;
    let ss = x25519_shared_secret(self_x_sk, peer_x_pk)?;
    let self_hex = hex::encode(self_x_pk);
    let peer_hex = hex::encode(peer_x_pk);
    let info = if self_uid < peer_uid {
        format!("{self_hex}|{peer_hex}")
    } else {
        format!("{peer_hex}|{self_hex}")
    };
    Ok(hkdf_sha256_32(
        &ss,
        format!("CAT-DM-ROOT-V2|{dm_id}").as_bytes(),
        info.as_bytes(),
    ))
}

pub fn derive_dm_message_key(
    dm_epoch_key: &[u8; 32],
    msg_salt: &[u8; 16],
    dm_id: &str,
    msg_id: &str,
    key_epoch: u64,
) -> [u8; 32] {
    let info = format!("CAT-DM-MSG-V2|{dm_id}|{msg_id}|{key_epoch}");
    hkdf_sha256_32(dm_epoch_key, msg_salt, info.as_bytes())
}

pub fn derive_account_sync_message_key(
    account_sync_key: &[u8; 32],
    msg_salt: &[u8; 16],
    uid: &str,
    msg_id: &str,
) -> [u8; 32] {
    let info = format!("CAT-ACCT-SYNC-V2|{uid}|{msg_id}");
    hkdf_sha256_32(account_sync_key, msg_salt, info.as_bytes())
}

pub fn derive_room_message_key(
    room_epoch_key: &[u8; 32],
    msg_salt: &[u8; 16],
    room_id: &str,
    msg_id: &str,
    key_epoch: u64,
) -> [u8; 32] {
    let info = format!("CAT-ROOM-MSG-V2|{room_id}|{msg_id}|{key_epoch}");
    hkdf_sha256_32(room_epoch_key, msg_salt, info.as_bytes())
}

#[allow(clippy::too_many_arguments)]
pub fn build_envelope_v2_aad(
    enc_scheme: &str,
    key_epoch: u64,
    key_id: &str,
    msg_id: &str,
    from_uid: &str,
    from_peer: &str,
    target_entity: &str,
    origin_kind: &str,
    compression: &str,
    created_at_ms: i64,
    msg_salt_hex: &str,
) -> Result<Vec<u8>, String> {
    for (name, val) in [
        ("enc_scheme", enc_scheme),
        ("key_id", key_id),
        ("msg_id", msg_id),
        ("from_uid", from_uid),
        ("from_peer", from_peer),
        ("target_entity", target_entity),
        ("origin_kind", origin_kind),
        ("compression", compression),
        ("msg_salt_hex", msg_salt_hex),
    ] {
        assert_no_pipe(val, name)?;
    }
    Ok(format!(
        "CAT-ENV-V2|{enc_scheme}|{key_epoch}|{key_id}|{msg_id}|{from_uid}|{from_peer}|{target_entity}|{origin_kind}|{compression}|{created_at_ms}|{msg_salt_hex}"
    )
    .into_bytes())
}

pub fn build_envelope_v2_sign_digest(aad: &[u8], nonce12: &[u8; 12], ciphertext: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"CAT-SIG-V2|");
    h.update((aad.len() as u32).to_be_bytes());
    h.update(aad);
    h.update(nonce12);
    h.update(ciphertext);
    let d = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&d);
    out
}

pub fn verify_key_wrap_v2_sig(wrapped: &KeyWrapV2, sender_device_ed_pk: &[u8; 32]) -> Result<(), String> {
    if wrapped.v != 2 {
        return Err("KEY_WRAP_VERSION_INVALID".to_string());
    }
    assert_no_pipe(&wrapped.room_id, "room_id")?;
    assert_no_pipe(&wrapped.sender_uid, "sender_uid")?;
    assert_no_pipe(&wrapped.recipient_uid, "recipient_uid")?;
    let _eph_pk = hex_to_array::<32>(&wrapped.eph_x25519_pk, "eph_x25519_pk")?;
    let nonce_bytes = hex_to_array::<12>(&wrapped.nonce_hex, "nonce_hex")?;
    let sig_bytes = hex_to_array::<64>(&wrapped.wrap_sig_hex, "wrap_sig_hex")?;
    let ct = B64_STD
        .decode(&wrapped.wrapped_key_b64)
        .map_err(|_| "invalid wrapped_key_b64")?;
    if ct.len() != 48 {
        return Err("KEY_WRAP_CT_LEN_INVALID".to_string());
    }
    let aad = format!(
        "CAT-KEY-WRAP-AAD-V2|{}|{}|{}|{}|{}",
        wrapped.room_id,
        wrapped.new_epoch,
        wrapped.sender_uid,
        wrapped.recipient_uid,
        wrapped.eph_x25519_pk.to_ascii_lowercase()
    );
    let mut sig_h = Sha256::new();
    sig_h.update(b"CAT-KEY-WRAP-SIG-V2|");
    sig_h.update(aad.as_bytes());
    sig_h.update(&nonce_bytes);
    sig_h.update(&ct);
    let sig_digest = sig_h.finalize();
    if !ed25519_verify(sender_device_ed_pk, &sig_digest, &sig_bytes) {
        return Err("KEY_WRAP_SIG_INVALID".to_string());
    }
    Ok(())
}

pub fn unwrap_epoch_key_v2(
    wrapped: &KeyWrapV2,
    recipient_x_sk: [u8; 32],
    recipient_x_pk: [u8; 32],
    sender_device_ed_pk: &[u8; 32],
) -> Result<[u8; 32], String> {
    verify_key_wrap_v2_sig(wrapped, sender_device_ed_pk)?;
    let eph_pk = hex_to_array::<32>(&wrapped.eph_x25519_pk, "eph_x25519_pk")?;
    let nonce_bytes = hex_to_array::<12>(&wrapped.nonce_hex, "nonce_hex")?;
    let ct = B64_STD
        .decode(&wrapped.wrapped_key_b64)
        .map_err(|_| "invalid wrapped_key_b64")?;
    let aad = format!(
        "CAT-KEY-WRAP-AAD-V2|{}|{}|{}|{}|{}",
        wrapped.room_id,
        wrapped.new_epoch,
        wrapped.sender_uid,
        wrapped.recipient_uid,
        wrapped.eph_x25519_pk.to_ascii_lowercase()
    );
    let ss = x25519_shared_secret(recipient_x_sk, eph_pk)?;
    let mut salt = [0u8; 64];
    salt[0..32].copy_from_slice(&eph_pk);
    salt[32..64].copy_from_slice(&recipient_x_pk);
    let info = format!(
        "CAT-KEY-WRAP-V2|{}|{}|{}|{}",
        wrapped.room_id, wrapped.new_epoch, wrapped.sender_uid, wrapped.recipient_uid
    );
    let wrap_key = hkdf_sha256_32(&ss, &salt, info.as_bytes());
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&wrap_key));
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ct,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "KEY_WRAP_AEAD_FAILED".to_string())?;
    if plain.len() != 32 {
        return Err("unwrapped key not 32 bytes".to_string());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&plain);
    Ok(out)
}

pub fn decrypt_cbin_v2(
    cbin: &[u8],
    file_key: &[u8; 32],
    bundle_id: &str,
    expected_base_nonce: Option<&[u8; 12]>,
) -> Result<Vec<u8>, String> {
    assert_no_pipe(bundle_id, "bundle_id")?;
    if cbin.len() < CBIN_V2_HEADER_BYTES || &cbin[0..5] != CBIN_V2_MAGIC {
        return Err("CBIN_V2_MAGIC_INVALID".to_string());
    }
    if cbin[5] != 0x00 {
        return Err("CBIN_V2_FLAGS_INVALID".to_string());
    }
    let chunk_plain_size = u32::from_be_bytes(cbin[6..10].try_into().unwrap()) as usize;
    let plain_total = u64::from_be_bytes(cbin[10..18].try_into().unwrap());
    if chunk_plain_size < 1024
        || chunk_plain_size > 1024 * 1024
        || plain_total == 0
        || plain_total > CBIN_V2_MAX_PLAIN_BYTES
    {
        return Err("CBIN_V2_HEADER_INVALID".to_string());
    }
    let total_chunks = (plain_total as usize).div_ceil(chunk_plain_size);
    let expected_wire_bytes = (CBIN_V2_HEADER_BYTES as u64)
        .checked_add(plain_total)
        .and_then(|v| v.checked_add((total_chunks as u64).saturating_mul(20)))
        .ok_or_else(|| "CBIN_V2_LENGTH_OVERFLOW".to_string())?;
    if cbin.len() as u64 != expected_wire_bytes {
        return Err("CBIN_V2_TRUNCATED".to_string());
    }
    let mut base_nonce = [0u8; 12];
    base_nonce.copy_from_slice(&cbin[18..30]);
    if let Some(exp) = expected_base_nonce {
        if !ct_eq(&base_nonce, exp) {
            return Err("CBIN_V2_NONCE_MISMATCH".to_string());
        }
    }
    let cipher = ChaCha20Poly1305::new(Key::from_slice(file_key));
    let mut pos = CBIN_V2_HEADER_BYTES;
    let mut out = Vec::with_capacity(plain_total as usize);
    for i in 0..total_chunks {
        let len_end = pos.checked_add(4).ok_or("CBIN_V2_TRUNCATED")?;
        if len_end > cbin.len() {
            return Err("CBIN_V2_TRUNCATED".to_string());
        }
        let ct_len = u32::from_be_bytes(cbin[pos..len_end].try_into().unwrap()) as usize;
        pos = len_end;
        let ct_end = pos.checked_add(ct_len).ok_or("CBIN_V2_TRUNCATED")?;
        if ct_end > cbin.len() {
            return Err("CBIN_V2_TRUNCATED".to_string());
        }
        let ct = &cbin[pos..ct_end];
        pos = ct_end;
        let is_last = if i + 1 == total_chunks { "1" } else { "0" };
        let mut nonce = base_nonce;
        let tail = u32::from_be_bytes(nonce[8..12].try_into().unwrap()) ^ (i as u32);
        nonce[8..12].copy_from_slice(&tail.to_be_bytes());
        let aad = format!("catlink-bin-v2|{bundle_id}|{i}|{is_last}");
        let pt = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: ct,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "CBIN_V2_AEAD_FAILED".to_string())?;
        let expected_chunk_pt = if i + 1 == total_chunks {
            (plain_total as usize) - i * chunk_plain_size
        } else {
            chunk_plain_size
        };
        if pt.len() != expected_chunk_pt {
            return Err("CBIN_V2_CHUNK_LEN_MISMATCH".to_string());
        }
        out.extend_from_slice(&pt);
    }
    if pos != cbin.len() || out.len() as u64 != plain_total {
        return Err("CBIN_V2_LENGTH_MISMATCH".to_string());
    }
    Ok(out)
}

pub fn decode_relays_bin(buf: &[u8], start: usize) -> Result<(Vec<CardRelayEndpoint>, usize), String> {
    let mut pos = start;
    if pos >= buf.len() {
        return Err("CARD_TRUNCATED".to_string());
    }
    let cnt = buf[pos] as usize;
    pos += 1;
    if cnt == 0 || cnt > 8 {
        return Err(format!("CARD_RELAYS_INVALID: {cnt}"));
    }
    let mut relays = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        if pos >= buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let id_len = buf[pos] as usize;
        pos += 1;
        if pos + id_len >= buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let node_id = std::str::from_utf8(&buf[pos..pos + id_len])
            .map_err(|_| "CARD_UTF8_INVALID")?
            .to_string();
        pos += id_len;
        let addr_type = buf[pos];
        pos += 1;
        let host = match addr_type {
            4 => {
                if pos + 4 > buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let h = format!(
                    "{}.{}.{}.{}",
                    buf[pos],
                    buf[pos + 1],
                    buf[pos + 2],
                    buf[pos + 3]
                );
                pos += 4;
                h
            }
            6 => {
                if pos + 16 > buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let mut segs = Vec::with_capacity(8);
                for j in 0..8 {
                    let v = u16::from_be_bytes([buf[pos + j * 2], buf[pos + j * 2 + 1]]);
                    segs.push(format!("{v:x}"));
                }
                pos += 16;
                segs.join(":")
            }
            1 => {
                if pos >= buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let h_len = buf[pos] as usize;
                pos += 1;
                if pos + h_len > buf.len() {
                    return Err("CARD_TRUNCATED".to_string());
                }
                let h = std::str::from_utf8(&buf[pos..pos + h_len])
                    .map_err(|_| "CARD_UTF8_INVALID")?
                    .to_string();
                pos += h_len;
                h
            }
            other => return Err(format!("CARD_ADDR_TYPE_INVALID: {other}")),
        };
        if pos + 2 + 32 + 1 > buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let port = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        pos += 2;
        let cert_sha256 = hex::encode(&buf[pos..pos + 32]);
        pos += 32;
        let sni_len = buf[pos] as usize;
        pos += 1;
        if pos + sni_len > buf.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let sni = if sni_len == 0 {
            DEFAULT_RELAY_SNI.to_string()
        } else {
            std::str::from_utf8(&buf[pos..pos + sni_len])
                .map_err(|_| "CARD_UTF8_INVALID")?
                .to_string()
        };
        pos += sni_len;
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

pub fn decode_friend_card_f1_bytes(
    buf: &[u8],
    owner_ed25519_pk: Option<&[u8; 32]>,
) -> Result<DecodedFriendCardF1, String> {
    if buf.len() < 83 + 64 {
        return Err("CARD_TRUNCATED".to_string());
    }
    let body = &buf[..buf.len() - 64];
    let mut card_sig = [0u8; 64];
    card_sig.copy_from_slice(&buf[buf.len() - 64..]);
    if body[0] != 1 {
        return Err(format!("CARD_VERSION_UNSUPPORTED: {}", body[0]));
    }
    let flags = body[1];
    let has_adm = (flags & 0x01) != 0;
    let reusable = (flags & 0x02) != 0;
    let mut ed_pk = [0u8; 32];
    ed_pk.copy_from_slice(&body[2..34]);
    let mut x_pk = [0u8; 32];
    x_pk.copy_from_slice(&body[34..66]);

    let mut verify_msg = Vec::with_capacity(12 + body.len());
    verify_msg.extend_from_slice(b"CAT-CARD-V1|");
    verify_msg.extend_from_slice(body);
    if !ed25519_verify(&ed_pk, &verify_msg, &card_sig) {
        return Err("CARD_SIG_INVALID".to_string());
    }

    let card_ver = u32::from_be_bytes(body[66..70].try_into().unwrap());
    let cid = format!("cp_{}", hex::encode(&body[70..78]));
    let card_exp_sec = u32::from_be_bytes(body[78..82].try_into().unwrap());
    let name_len = body[82] as usize;
    let mut pos = 83;
    if pos + name_len > body.len() {
        return Err("CARD_TRUNCATED".to_string());
    }
    let display_name = std::str::from_utf8(&body[pos..pos + name_len])
        .map_err(|_| "CARD_UTF8_INVALID")?
        .to_string();
    pos += name_len;

    let (home_relays, next_pos) = decode_relays_bin(body, pos)?;
    pos = next_pos;

    let mut admission = None;
    if has_adm {
        let adm_start = pos;
        if pos + 1 + 8 + 1 > body.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let adm_ver = body[pos];
        pos += 1;
        if adm_ver != 1 {
            return Err(format!("ADM_VERSION_UNSUPPORTED: {adm_ver}"));
        }
        let tid = format!("adm_{}", hex::encode(&body[pos..pos + 8]));
        pos += 8;
        let issuer_len = body[pos] as usize;
        pos += 1;
        if pos + issuer_len + 4 + 2 + 64 > body.len() {
            return Err("CARD_TRUNCATED".to_string());
        }
        let issuer_node_id = std::str::from_utf8(&body[pos..pos + issuer_len])
            .map_err(|_| "ADM_UTF8_INVALID")?
            .to_string();
        pos += issuer_len;
        let exp_sec = u32::from_be_bytes(body[pos..pos + 4].try_into().unwrap());
        pos += 4;
        let max_uses = u16::from_be_bytes(body[pos..pos + 2].try_into().unwrap());
        pos += 2;
        let adm_body = &body[adm_start..pos];
        let mut adm_sig = [0u8; 64];
        adm_sig.copy_from_slice(&body[pos..pos + 64]);
        pos += 64;

        if let Some(owner_pk) = owner_ed25519_pk {
            let mut adm_msg = Vec::with_capacity(11 + adm_body.len());
            adm_msg.extend_from_slice(b"CAT-ADM-V2|");
            adm_msg.extend_from_slice(adm_body);
            if !ed25519_verify(owner_pk, &adm_msg, &adm_sig) {
                return Err("ADM_SIG_INVALID".to_string());
            }
        }
        admission = Some(DecodedAdmissionTicket {
            v: adm_ver,
            tid,
            issuer_node_id,
            exp_sec,
            max_uses,
            adm_sig_hex: hex::encode(adm_sig),
            raw_adm_body_hex: hex::encode(adm_body),
        });
    }
    if pos != body.len() {
        return Err("CARD_TRAILING_BYTES".to_string());
    }

    Ok(DecodedFriendCardF1 {
        v: 1,
        flags,
        reusable,
        uid: derive_uid_from_ed25519_pk(&ed_pk),
        safety_code: derive_safety_code(&ed_pk, &x_pk),
        account_ed25519_pk: hex::encode(ed_pk),
        account_x25519_pk: hex::encode(x_pk),
        card_ver,
        cid,
        card_exp_sec,
        display_name,
        home_relays,
        admission,
        card_sig_hex: hex::encode(card_sig),
    })
}

pub fn decode_friend_card_f1_uri(
    uri: &str,
    owner_ed25519_pk: Option<&[u8; 32]>,
) -> Result<DecodedFriendCardF1, String> {
    let payload = uri
        .trim()
        .strip_prefix("catlink://f1#")
        .ok_or_else(|| "CARD_URI_INVALID".to_string())?;
    let bytes = B64_URL
        .decode(payload)
        .map_err(|_| "CARD_BASE64_INVALID".to_string())?;
    decode_friend_card_f1_bytes(&bytes, owner_ed25519_pk)
}

pub fn compute_migration_confirm6(transfer_key: &[u8; 16], enroll_token: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"CATLINK-D1-CONFIRM-V1|");
    h.update(transfer_key);
    h.update(enroll_token.as_bytes());
    let d = h.finalize();
    let num = u32::from_be_bytes([d[0], d[1], d[2], d[3]]) % 1_000_000;
    format!("{num:06}")
}

pub fn decode_device_migration_d1_uri(uri: &str) -> Result<DecodedMigrationD1, String> {
    let payload = uri
        .trim()
        .strip_prefix("catlink://d1#")
        .ok_or_else(|| "D1_URI_INVALID".to_string())?;
    let buf = B64_URL
        .decode(payload)
        .map_err(|_| "D1_BASE64_INVALID".to_string())?;
    if buf.len() < 67 + 2 + 48 {
        return Err("D1_TRUNCATED".to_string());
    }
    if buf[0] != 1 {
        return Err("D1_VERSION_UNSUPPORTED".to_string());
    }
    let flags = buf[1];
    let mut ed_pk = [0u8; 32];
    ed_pk.copy_from_slice(&buf[2..34]);
    let mut transfer_key = [0u8; 16];
    transfer_key.copy_from_slice(&buf[34..50]);
    let mut nonce12 = [0u8; 12];
    nonce12.copy_from_slice(&buf[50..62]);
    let exp_sec = u32::from_be_bytes(buf[62..66].try_into().unwrap());
    let tok_len = buf[66] as usize;
    let prefix_end = 67 + tok_len;
    if prefix_end + 2 > buf.len() {
        return Err("D1_TRUNCATED".to_string());
    }
    let prefix = &buf[0..prefix_end];
    let enroll_token = std::str::from_utf8(&buf[67..prefix_end])
        .map_err(|_| "D1_UTF8_INVALID")?
        .to_string();
    let ct_len = u16::from_be_bytes([buf[prefix_end], buf[prefix_end + 1]]) as usize;
    let ct_start = prefix_end + 2;
    if ct_start + ct_len != buf.len() {
        return Err("D1_LENGTH_MISMATCH".to_string());
    }
    let ct = &buf[ct_start..ct_start + ct_len];

    let mut key_h = Sha256::new();
    key_h.update(b"CATLINK-D1-KEY-V1|");
    key_h.update(&transfer_key);
    let d1_key = key_h.finalize();

    let mut aad = Vec::with_capacity(21 + prefix.len());
    aad.extend_from_slice(b"CATLINK-D1-MIGRATE-V1");
    aad.extend_from_slice(prefix);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(&d1_key));
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce12),
            Payload { msg: ct, aad: &aad },
        )
        .map_err(|_| "D1_AEAD_FAILED".to_string())?;
    if plain.len() < 33 {
        return Err("D1_PLAIN_TRUNCATED".to_string());
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&plain[0..32]);
    let (home_relays, next_pos) = decode_relays_bin(&plain, 32)?;
    if next_pos != plain.len() {
        return Err("D1_PLAIN_TRAILING".to_string());
    }
    let derived = derive_account_identity(&seed);
    if derived.ed25519_pk != ed_pk {
        return Err("D1_IDENTITY_MISMATCH".to_string());
    }
    Ok(DecodedMigrationD1 {
        v: 1,
        flags,
        uid: derived.uid,
        account_ed25519_pk: hex::encode(ed_pk),
        transfer_key_hex: hex::encode(transfer_key),
        nonce_hex: hex::encode(nonce12),
        exp_sec,
        device_enroll_token: enroll_token.clone(),
        confirm_6: compute_migration_confirm6(&transfer_key, &enroll_token),
        account_master_seed_hex: hex::encode(seed),
        home_relays,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn verify_v2_golden_vectors_byte_exact() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("docs")
            .join("catlink-v2-golden-vectors.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        let v: serde_json::Value = serde_json::from_str(&text).expect("valid golden json");

        // 1. Account A & B identity + recovery code
        for key in ["account_owner", "account_friend"] {
            let acct = &v[key];
            let seed = hex_to_array::<32>(acct["master_seed_hex"].as_str().unwrap(), "seed").unwrap();
            let rec = encode_recovery_code(&seed);
            assert_eq!(rec, acct["expected_recovery_code"].as_str().unwrap());
            assert_eq!(decode_recovery_code(&rec).unwrap(), seed);
            let id = derive_account_identity(&seed);
            assert_eq!(id.uid, acct["expected_uid"].as_str().unwrap());
            assert_eq!(id.safety_code, acct["expected_safety_code"].as_str().unwrap());
            assert_eq!(hex::encode(id.ed25519_pk), acct["expected_ed25519_pk_hex"].as_str().unwrap());
            assert_eq!(hex::encode(id.x25519_pk), acct["expected_x25519_pk_hex"].as_str().unwrap());
            assert_eq!(hex::encode(id.account_sync_key), acct["expected_account_sync_key_hex"].as_str().unwrap());
            assert_eq!(hex::encode(id.local_store_key), acct["expected_local_store_key_hex"].as_str().unwrap());
        }

        // 2. Cluster authority keys
        let cl = &v["cluster_authority"];
        let ckeys = derive_cluster_authority_keys(cl["cluster_secret"].as_str().unwrap());
        assert_eq!(hex::encode(ckeys.topology_ed_pk), cl["expected_topology_ed25519_pk_hex"].as_str().unwrap());
        assert_eq!(hex::encode(ckeys.issuer_ed_pk), cl["expected_issuer_ed25519_pk_hex"].as_str().unwrap());

        // 3. DeviceCert & DeviceRevocationNotice
        let cert: DeviceCert = serde_json::from_value(v["device_cert"].clone()).unwrap();
        assert!(verify_device_cert(&cert));
        let rev: DeviceRevocationNotice = serde_json::from_value(v["device_revocation"].clone()).unwrap();
        assert!(verify_device_revocation_notice(
            &rev,
            v["account_owner"]["expected_ed25519_pk_hex"].as_str().unwrap()
        ));

        // 4. Handshake CAT-AUTH-V2-CLUSTER & CAT-AUTH-V2-USER
        let hs = &v["auth_v2"];
        assert!(verify_auth_v2_cluster_hmac(
            cl["cluster_secret"].as_str().unwrap(),
            hs["challenge"].as_str().unwrap(),
            hs["peer_id"].as_str().unwrap(),
            hs["machine_id"].as_str().unwrap(),
            hs["role"].as_str().unwrap(),
            hs["timestamp_ms"].as_i64().unwrap(),
            hs["expected_cluster_hmac_hex"].as_str().unwrap()
        ));
        assert!(verify_auth_v2_user_sig(
            &cert.device_ed25519_pk,
            hs["challenge"].as_str().unwrap(),
            &cert.uid,
            &cert.device_id,
            hs["timestamp_ms"].as_i64().unwrap(),
            hs["expected_device_sig_hex"].as_str().unwrap()
        ));

        // 5. DM E2EE v2
        let dm = &v["dm_e2ee_v2"];
        let owner_seed = hex_to_array::<32>(v["account_owner"]["master_seed_hex"].as_str().unwrap(), "s").unwrap();
        let friend_seed = hex_to_array::<32>(v["account_friend"]["master_seed_hex"].as_str().unwrap(), "s").unwrap();
        let owner_id = derive_account_identity(&owner_seed);
        let friend_id = derive_account_identity(&friend_seed);
        let dm_id = canonical_dm_id(&owner_id.uid, &friend_id.uid).unwrap();
        assert_eq!(dm_id, dm["expected_dm_id"].as_str().unwrap());
        let root_a = derive_dm_root_key(owner_id.x25519_sk, friend_id.x25519_pk, &owner_id.uid, &friend_id.uid, owner_id.x25519_pk).unwrap();
        let root_b = derive_dm_root_key(friend_id.x25519_sk, owner_id.x25519_pk, &friend_id.uid, &owner_id.uid, friend_id.x25519_pk).unwrap();
        assert_eq!(root_a, root_b);
        assert_eq!(hex::encode(root_a), dm["expected_dm_root_key_hex"].as_str().unwrap());
        assert_eq!(compute_key_id(&root_a), dm["expected_key_id"].as_str().unwrap());

        let env = &dm["expected_envelope"];
        let salt16 = hex_to_array::<16>(env["msg_salt_hex"].as_str().unwrap(), "salt").unwrap();
        let nonce12 = hex_to_array::<12>(env["nonce_hex"].as_str().unwrap(), "nonce").unwrap();
        let msg_key = derive_dm_message_key(&root_a, &salt16, &dm_id, env["msg_id"].as_str().unwrap(), 1);
        assert_eq!(hex::encode(msg_key), dm["expected_msg_key_hex"].as_str().unwrap());
        let aad = build_envelope_v2_aad(
            env["enc_scheme"].as_str().unwrap(),
            env["key_epoch"].as_u64().unwrap(),
            env["key_id"].as_str().unwrap(),
            env["msg_id"].as_str().unwrap(),
            env["from_uid"].as_str().unwrap(),
            env["from_peer"].as_str().unwrap(),
            env["target_entity"].as_str().unwrap(),
            env["origin_kind"].as_str().unwrap(),
            env["compression"].as_str().unwrap(),
            env["created_at_ms"].as_i64().unwrap(),
            env["msg_salt_hex"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(std::str::from_utf8(&aad).unwrap(), dm["expected_aad_utf8"].as_str().unwrap());
        let ct = B64_STD.decode(env["ciphertext_b64"].as_str().unwrap()).unwrap();
        let sig_digest = build_envelope_v2_sign_digest(&aad, &nonce12, &ct);
        let dev_pk = hex_to_array::<32>(&cert.device_ed25519_pk, "dpk").unwrap();
        let sig64 = hex_to_array::<64>(env["sender_sig_hex"].as_str().unwrap(), "sig").unwrap();
        assert!(ed25519_verify(&dev_pk, &sig_digest, &sig64));
        let cipher = ChaCha20Poly1305::new(Key::from_slice(&msg_key));
        let pt = cipher.decrypt(Nonce::from_slice(&nonce12), Payload { msg: &ct, aad: &aad }).unwrap();
        assert_eq!(std::str::from_utf8(&pt).unwrap(), dm["plaintext_json"].as_str().unwrap());

        // 5b. account_sync_v2 (strict canonical target_entity = "u:<uid>")
        let sync = &v["account_sync_v2"];
        let senv = &sync["expected_envelope"];
        assert_eq!(senv["target_entity"].as_str().unwrap(), format!("u:{}", owner_id.uid));
        let ssalt16 = hex_to_array::<16>(senv["msg_salt_hex"].as_str().unwrap(), "ssalt").unwrap();
        let snonce12 = hex_to_array::<12>(senv["nonce_hex"].as_str().unwrap(), "snonce").unwrap();
        let smsg_key = derive_account_sync_message_key(
            &owner_id.account_sync_key,
            &ssalt16,
            &owner_id.uid,
            senv["msg_id"].as_str().unwrap(),
        );
        assert_eq!(hex::encode(smsg_key), sync["expected_msg_key_hex"].as_str().unwrap());
        let saad = build_envelope_v2_aad(
            senv["enc_scheme"].as_str().unwrap(),
            senv["key_epoch"].as_u64().unwrap(),
            senv["key_id"].as_str().unwrap(),
            senv["msg_id"].as_str().unwrap(),
            senv["from_uid"].as_str().unwrap(),
            senv["from_peer"].as_str().unwrap(),
            senv["target_entity"].as_str().unwrap(),
            senv["origin_kind"].as_str().unwrap(),
            senv["compression"].as_str().unwrap(),
            senv["created_at_ms"].as_i64().unwrap(),
            senv["msg_salt_hex"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(std::str::from_utf8(&saad).unwrap(), sync["expected_aad_utf8"].as_str().unwrap());
        let sct = B64_STD.decode(senv["ciphertext_b64"].as_str().unwrap()).unwrap();
        let ssig_digest = build_envelope_v2_sign_digest(&saad, &snonce12, &sct);
        let ssig64 = hex_to_array::<64>(senv["sender_sig_hex"].as_str().unwrap(), "ssig").unwrap();
        assert!(ed25519_verify(&dev_pk, &ssig_digest, &ssig64));
        let scipher = ChaCha20Poly1305::new(Key::from_slice(&smsg_key));
        let spt = scipher
            .decrypt(Nonce::from_slice(&snonce12), Payload { msg: &sct, aad: &saad })
            .unwrap();
        assert_eq!(std::str::from_utf8(&spt).unwrap(), sync["plaintext_json"].as_str().unwrap());

        // 6. key_wrap_v2
        let kw = &v["key_wrap_v2"];
        let wrapped: KeyWrapV2 = serde_json::from_value(kw["expected_wrapped"].clone()).unwrap();
        let unwrapped = unwrap_epoch_key_v2(&wrapped, friend_id.x25519_sk, friend_id.x25519_pk, &dev_pk).unwrap();
        assert_eq!(hex::encode(unwrapped), kw["epoch_key_hex"].as_str().unwrap());

        // 7. CBIN-V2
        let cbin = &v["cbin_v2"];
        let cbin_bytes = B64_STD.decode(cbin["expected_cbin_b64"].as_str().unwrap()).unwrap();
        let fkey = hex_to_array::<32>(cbin["file_key_hex"].as_str().unwrap(), "fkey").unwrap();
        let bnonce = hex_to_array::<12>(cbin["base_nonce_hex"].as_str().unwrap(), "bnonce").unwrap();
        let dec_plain = decrypt_cbin_v2(&cbin_bytes, &fkey, cbin["bundle_id"].as_str().unwrap(), Some(&bnonce)).unwrap();
        assert_eq!(hex::encode(Sha256::digest(&dec_plain)), cbin["expected_plain_sha256"].as_str().unwrap());

        // 8. Friend card catlink://f1#
        let f1 = &v["friend_card_f1"];
        let decoded_f1 = decode_friend_card_f1_uri(
            f1["expected_uri"].as_str().unwrap(),
            Some(&owner_id.ed25519_pk),
        )
        .unwrap();
        let expected_f1: DecodedFriendCardF1 = serde_json::from_value(f1["expected_decoded"].clone()).unwrap();
        assert_eq!(decoded_f1, expected_f1);

        // 9. Device migration catlink://d1#
        let d1 = &v["device_migration_d1"];
        let decoded_d1 = decode_device_migration_d1_uri(d1["expected_uri"].as_str().unwrap()).unwrap();
        let expected_d1: DecodedMigrationD1 = serde_json::from_value(d1["expected_decoded"].clone()).unwrap();
        assert_eq!(decoded_d1, expected_d1);

        // 10. Negative crypto guards: X25519 low-order, malformed CBIN-V2 header, bad checksum recovery code, pipe injection
        assert!(x25519_shared_secret([7u8; 32], [0u8; 32]).is_err());
        let mut fake_cbin = vec![0u8; 30];
        fake_cbin[0..5].copy_from_slice(b"CBIN\x02");
        fake_cbin[6..10].copy_from_slice(&(4096u32).to_be_bytes());
        fake_cbin[10..18].copy_from_slice(&(33_554_432u64).to_be_bytes()); // claims 32 MiB in 30 bytes!
        assert!(decrypt_cbin_v2(&fake_cbin, &[1u8; 32], "bnd_x", None).is_err());
        assert!(decrypt_cbin_v2(&cbin_bytes, &fkey, "bnd|pipe", Some(&bnonce)).is_err());
        let mut bad_rec = v["account_owner"]["expected_recovery_code"].as_str().unwrap().to_string();
        bad_rec.replace_range(0..1, if bad_rec.starts_with('A') { "B" } else { "A" });
        assert!(decode_recovery_code(&bad_rec).is_err());
        assert!(build_envelope_v2_aad("dm_e2ee_v2", 1, "k", "m|bad", "u", "p", "t", "h", "none", 1, "s").is_err());
    }
}
