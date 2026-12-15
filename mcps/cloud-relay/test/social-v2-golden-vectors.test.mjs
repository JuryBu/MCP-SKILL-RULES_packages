import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  deriveAccountIdentity,
  deriveClusterAuthorityKeys,
  encodeRecoveryCode,
  decodeRecoveryCode,
  verifyDeviceCert,
  verifyDeviceRevocationNotice,
  computeAuthV2ClusterHmac,
  verifyAuthV2User,
  canonicalDmId,
  deriveDmRootKey,
  computeKeyId,
  decryptSocialEnvelope,
  unwrapEpochKeyV2,
  decryptCbinV2Buffer,
  decodeFriendCardF1,
  decodeDeviceMigrationD1,
  encodeRelaysBin,
  decodeRelaysBin,
} from "../src/social/identity-crypto.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = path.resolve(__dirname, "../docs/catlink-v2-golden-vectors.json");

test("v2.0.0 golden vectors byte-exact verification in Node 24", () => {
  const v = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));
  assert.equal(v.schema, "catlink-relay-v2-golden-v1");

  // 1. Account derivation + Crockford Base32 56-char recovery code (with I/L/O tolerance)
  for (const key of ["account_owner", "account_friend"]) {
    const a = v[key];
    const seed = Buffer.from(a.master_seed_hex, "hex");
    assert.equal(encodeRecoveryCode(seed), a.expected_recovery_code);
    assert.equal(a.expected_recovery_code.replace(/-/g, "").length, 56);
    assert.deepEqual(decodeRecoveryCode(a.expected_recovery_code), seed);
    assert.deepEqual(
      decodeRecoveryCode(a.expected_recovery_code.toLowerCase().replace(/1/g, "l").replace(/0/g, "o")),
      seed
    );
    const id = deriveAccountIdentity(seed);
    assert.equal(id.uid, a.expected_uid);
    assert.equal(id.safetyCode, a.expected_safety_code);
    assert.equal(id.ed25519PkHex, a.expected_ed25519_pk_hex);
    assert.equal(id.x25519PkHex, a.expected_x25519_pk_hex);
    assert.equal(id.accountSyncKey.toString("hex"), a.expected_account_sync_key_hex);
    assert.equal(id.localStoreKey.toString("hex"), a.expected_local_store_key_hex);
  }

  // 2. Cluster authority keys
  const ca = deriveClusterAuthorityKeys(v.cluster_authority.cluster_secret);
  assert.equal(ca.topologyEdPkHex, v.cluster_authority.expected_topology_ed25519_pk_hex);
  assert.equal(ca.issuerEdPkHex, v.cluster_authority.expected_issuer_ed25519_pk_hex);

  // 3. DeviceCert & DeviceRevocationNotice
  assert.equal(verifyDeviceCert(v.device_cert), true);
  assert.equal(verifyDeviceRevocationNotice(v.device_revocation, v.account_owner.expected_ed25519_pk_hex), true);

  // 4. Auth v2
  const hs = v.auth_v2;
  assert.equal(computeAuthV2ClusterHmac(v.cluster_authority.cluster_secret, hs), hs.expected_cluster_hmac_hex);
  assert.equal(
    verifyAuthV2User(
      v.device_cert.device_ed25519_pk,
      { challenge: hs.challenge, uid: v.device_cert.uid, device_id: v.device_cert.device_id, timestamp_ms: hs.timestamp_ms },
      hs.expected_device_sig_hex
    ),
    true
  );

  // 5. DM E2EE v2 & account_sync_v2
  const owner = deriveAccountIdentity(Buffer.from(v.account_owner.master_seed_hex, "hex"));
  const friend = deriveAccountIdentity(Buffer.from(v.account_friend.master_seed_hex, "hex"));
  assert.equal(canonicalDmId(owner.uid, friend.uid), v.dm_e2ee_v2.expected_dm_id);
  const rootA = deriveDmRootKey(owner.x25519Sk, friend.x25519Pk, owner.uid, friend.uid, owner.x25519Pk);
  const rootB = deriveDmRootKey(friend.x25519Sk, owner.x25519Pk, friend.uid, owner.uid, friend.x25519Pk);
  assert.deepEqual(rootA, rootB);
  assert.equal(rootA.toString("hex"), v.dm_e2ee_v2.expected_dm_root_key_hex);
  assert.equal(computeKeyId(rootA), v.dm_e2ee_v2.expected_key_id);
  const dmPlain = decryptSocialEnvelope(v.dm_e2ee_v2.expected_envelope, {
    epochKey32: rootB,
    senderDeviceEd25519PkHex: v.device_cert.device_ed25519_pk,
  });
  assert.deepEqual(dmPlain, JSON.parse(v.dm_e2ee_v2.plaintext_json));

  const syncPlain = decryptSocialEnvelope(v.account_sync_v2.expected_envelope, {
    epochKey32: owner.accountSyncKey,
    senderDeviceEd25519PkHex: v.device_cert.device_ed25519_pk,
  });
  assert.deepEqual(syncPlain, JSON.parse(v.account_sync_v2.plaintext_json));

  // 6. key_wrap_v2
  const unwrapped = unwrapEpochKeyV2(v.key_wrap_v2.expected_wrapped, {
    recipientX25519Sk: friend.x25519Sk,
    recipientX25519PkHex: friend.x25519PkHex,
    senderDeviceEd25519PkHex: v.device_cert.device_ed25519_pk,
  });
  assert.equal(unwrapped.toString("hex"), v.key_wrap_v2.epoch_key_hex);

  // 7. CBIN-V2
  const cbinPlain = decryptCbinV2Buffer({
    cbinBytes: Buffer.from(v.cbin_v2.expected_cbin_b64, "base64"),
    fileKey32: Buffer.from(v.cbin_v2.file_key_hex, "hex"),
    bundleId: v.cbin_v2.bundle_id,
    expectedBaseNonceHex: v.cbin_v2.base_nonce_hex,
    expectedBundleSha256: v.cbin_v2.expected_bundle_sha256,
  });
  assert.equal(cbinPlain.toString("utf8"), v.cbin_v2.plain_pattern_utf8.repeat(v.cbin_v2.plain_pattern_repeat));

  // 8. Shared relays bin + f1# + d1#
  const relaysBin = encodeRelaysBin(v.relays_bin_shared.home_relays);
  assert.equal(relaysBin.toString("hex"), v.relays_bin_shared.expected_relays_bin_hex);
  assert.deepEqual(decodeRelaysBin(relaysBin, 0).relays, v.relays_bin_shared.home_relays);

  const f1 = decodeFriendCardF1(v.friend_card_f1.expected_uri, { ownerEd25519PkHex: owner.ed25519PkHex });
  assert.equal(f1.admission.adm_sig_verified, true);
  delete f1.admission.adm_sig_verified;
  assert.deepEqual(f1, v.friend_card_f1.expected_decoded);
  assert.ok(v.friend_card_f1.uri_len < 480, `f1 URI should stay compact (<480 chars), got ${v.friend_card_f1.uri_len}`);

  const d1 = decodeDeviceMigrationD1(v.device_migration_d1.expected_uri);
  assert.deepEqual(d1, v.device_migration_d1.expected_decoded);
  assert.equal(d1.confirm_6, v.device_migration_d1.expected_confirm_6);
});
