import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildAuthV3SignPayload,
  buildDomainControlSignPayload,
  canonicalJsonString,
  compareDomainTopologyVersion,
  decodeArrayAccessPassA1,
  decodeOperatorCompact116,
  decodePairingQrV3,
  decodeRelaysBinV3,
  decryptTenantEnvelopeV3,
  deriveDomainId,
  deriveDomainSafetyCode,
  deriveLanAuthKeyV3,
  deriveTenantRootKey,
  encodeArrayAccessPassA1,
  encodeOperatorCompact116,
  encodePairingQrV3,
  encodeRelaysBinV3,
  encryptTenantEnvelopeV3,
  permissionsToMask,
  sealWebhookEnvelopeV3,
  signAuthV3,
  signDelegationCert,
  signDomainControl,
  signDomainTopology,
  signTenantGrantCert,
  signTenantKickNotice,
  unsealWebhookEnvelopeV3,
  verifyAuthV3,
  verifyDelegationCert,
  verifyDomainControl,
  verifyDomainTopology,
  verifyTenantGrantCert,
  verifyTenantKickNotice,
} from "../src/domain/domain-crypto.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = path.resolve(__dirname, "../docs/catlink-v3-golden-vectors.json");

test("v3.0 Phase 1 golden vectors byte-exact verification & red-team negative guards in Node 24", () => {
  const vec = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));
  const s = vec.seeds;

  // 1. JCS-Lite integer key ordering ("10" < "2" < "a", immune to V8 object key hoisting)
  assert.equal(canonicalJsonString(vec.jcs_lite.input), vec.jcs_lite.canonical_utf8);
  assert.ok(vec.jcs_lite.canonical_utf8.startsWith('{"10":"ten","2":"two","a":'));
  assert.throws(() => canonicalJsonString({ bad: 1.5 }), /Non-integer/);
  assert.throws(() => canonicalJsonString({ "非ASCII": 1 }), /Non-ASCII/);
  assert.throws(() => canonicalJsonString({ a: { b: { c: { d: { e: { f: { g: { h: { i: { j: 1 } } } } } } } } } }), /max depth/);

  // 2. Domain identity & safety code
  assert.equal(deriveDomainId(s.domain_root_pk_hex), vec.domain_identity.domain_id);
  assert.equal(deriveDomainSafetyCode(s.domain_root_pk_hex), vec.domain_identity.domain_safety_code);
  assert.throws(() => permissionsToMask(["manage_delegations"], { kind: "domain_operator" }), /manage_delegations/);

  // 3. AdminDelegationCert + 116B compact block unified signature
  const reSignedOp = signDelegationCert({
    domainRootSeed: Buffer.from(s.domain_root_seed_hex, "hex"),
    delegationId: vec.delegation_cert.cert.delegation_id,
    delegateePkHex: s.operator_device_pk_hex,
    kind: "domain_operator",
    label: vec.delegation_cert.cert.label,
    scopeNodes: ["*"],
    permissions: vec.delegation_cert.cert.permissions,
    issuedAtSec: vec.delegation_cert.cert.issued_at_sec,
    expSec: vec.delegation_cert.cert.exp_sec,
  });
  assert.deepEqual(reSignedOp, vec.delegation_cert.cert);
  const compact116 = encodeOperatorCompact116(reSignedOp);
  assert.equal(compact116.length, 116);
  assert.equal(compact116.toString("hex"), vec.delegation_cert.compact_116_hex);
  const decodedCompact = decodeOperatorCompact116(compact116, s.domain_root_pk_hex);
  assert.equal(verifyDelegationCert(decodedCompact, s.domain_root_pk_hex, { requiredPerm: "issue_pass" }).ok, true);
  assert.equal(verifyDelegationCert(decodedCompact, "00".repeat(32)).ok, false);

  // 4. Relays bin v3 (IPv4 + IPv6 + Host + default SNI normalization)
  const relHex = encodeRelaysBinV3(vec.relays_bin_v3.relays).toString("hex");
  assert.equal(relHex, vec.relays_bin_v3.encoded_hex);
  const { relays: decRelays, nextOffset } = decodeRelaysBinV3(Buffer.from(relHex, "hex"), 0);
  assert.equal(nextOffset, relHex.length / 2);
  assert.deepEqual(decRelays, vec.relays_bin_v3.relays);

  // 5 & 6. Array Access Pass `catlink://a1#` (root-signed bound + operator-signed 116B open)
  const decRoot = decodeArrayAccessPassA1(vec.array_access_pass_a1.root_signed_bound.uri);
  assert.deepEqual(decRoot, vec.array_access_pass_a1.root_signed_bound.expected);
  assert.ok(vec.array_access_pass_a1.root_signed_bound.char_length < 460);

  const decOp = decodeArrayAccessPassA1(vec.array_access_pass_a1.operator_signed_open.uri);
  assert.deepEqual(decOp, vec.array_access_pass_a1.operator_signed_open.expected);
  assert.equal(decOp.signed_by_operator, true);
  assert.equal(decOp.operator_cert.delegation_id, vec.delegation_cert.cert.delegation_id);
  assert.ok(vec.array_access_pass_a1.operator_signed_open.char_length < 560);

  // Negative a1# guards: reserved flags, exp_sec=0, open TTL > 24h, trailing bytes, tampered sig
  assert.throws(
    () =>
      encodeArrayAccessPassA1({
        signerSeed: Buffer.from(s.domain_root_seed_hex, "hex"),
        issuedAtSec: 1797336000,
        expSec: 0,
        bootstrapNodes: vec.relays_bin_v3.relays.slice(0, 1),
      }),
    /exp_sec/
  );
  assert.throws(
    () =>
      encodeArrayAccessPassA1({
        signerSeed: Buffer.from(s.domain_root_seed_hex, "hex"),
        issuedAtSec: 1797336000,
        expSec: 1797336000 + 90_000,
        boundUid: null,
        bootstrapNodes: vec.relays_bin_v3.relays.slice(0, 1),
      }),
    /24 hours/
  );
  const rawRootBuf = Buffer.from(vec.array_access_pass_a1.root_signed_bound.uri.slice("catlink://a1#".length), "base64url");
  const tamperedFlag = Buffer.from(rawRootBuf);
  tamperedFlag[1] |= 0x80;
  assert.throws(() => decodeArrayAccessPassA1(`catlink://a1#${tamperedFlag.toString("base64url")}`), /UNSUPPORTED_A1_FLAGS|reserved/);
  const trailing = Buffer.concat([rawRootBuf.subarray(0, rawRootBuf.length - 64), Buffer.from([0x00]), rawRootBuf.subarray(rawRootBuf.length - 64)]);
  assert.throws(() => decodeArrayAccessPassA1(`catlink://a1#${trailing.toString("base64url")}`), /Trailing|verification failed/);

  // 7. DomainTopology & deterministic Tie-Breaker
  assert.equal(verifyDomainTopology(vec.domain_topology, s.domain_root_pk_hex), true);
  const topoSameEpochNewer = signDomainTopology(Buffer.from(s.domain_root_seed_hex, "hex"), {
    ...vec.domain_topology,
    updated_at_ms: vec.domain_topology.updated_at_ms + 500,
  });
  assert.equal(compareDomainTopologyVersion(topoSameEpochNewer, vec.domain_topology), 1);
  assert.equal(compareDomainTopologyVersion(vec.domain_topology, topoSameEpochNewer), -1);

  // 8 & 9. TenantGrantCert & TenantKickNotice
  const reGrant = signTenantGrantCert(Buffer.from(s.node_ed25519_seed_hex, "hex"), vec.tenant_grant_cert);
  assert.deepEqual(reGrant, vec.tenant_grant_cert);
  assert.equal(verifyTenantGrantCert(reGrant, [s.node_ed25519_pk_hex]), true);
  assert.equal(verifyTenantGrantCert(reGrant, ["ff".repeat(32)]), false);

  const reKick = signTenantKickNotice(Buffer.from(s.operator_device_seed_hex, "hex"), vec.tenant_kick_notice);
  assert.deepEqual(reKick, vec.tenant_kick_notice);
  assert.equal(verifyTenantKickNotice(reKick, s.domain_root_pk_hex), true);
  assert.equal(verifyTenantKickNotice(reKick, "00".repeat(32)), false);

  // 10. v3_tenant_aead + layered root key + LAN v3 key
  const tVec = vec.tenant_e2ee_v3;
  assert.equal(deriveTenantRootKey(Buffer.from(s.tenant_master_seed_hex, "hex")).toString("hex"), tVec.tenant_root_key_hex);
  assert.equal(deriveLanAuthKeyV3(Buffer.from(s.tenant_master_seed_hex, "hex"), s.tenant_uid).toString("hex"), tVec.lan_auth_key_v3_hex);
  const reEnc = encryptTenantEnvelopeV3({
    accountMasterSeed: Buffer.from(s.tenant_master_seed_hex, "hex"),
    deviceEd25519Seed: Buffer.from(s.tenant_device_seed_hex, "hex"),
    domainId: tVec.domain_id,
    tenantUid: tVec.tenant_uid,
    targetEntity: tVec.target_entity,
    msgId: tVec.msg_id,
    fromPeer: tVec.from_peer,
    originKind: tVec.origin_kind,
    compression: tVec.compression,
    createdAtMs: tVec.created_at_ms,
    plaintextBytes: Buffer.from(tVec.plaintext_utf8, "utf8"),
    msgSaltHex: tVec.encrypted.msg_salt_hex,
    nonceHex: tVec.encrypted.nonce_hex,
  });
  assert.deepEqual(reEnc, tVec.encrypted);
  const decPt = decryptTenantEnvelopeV3({
    accountMasterSeed: Buffer.from(s.tenant_master_seed_hex, "hex"),
    senderDeviceEd25519PkHex: s.tenant_device_pk_hex,
    domainId: tVec.domain_id,
    tenantUid: tVec.tenant_uid,
    targetEntity: tVec.target_entity,
    msgId: tVec.msg_id,
    fromPeer: tVec.from_peer,
    originKind: tVec.origin_kind,
    compression: tVec.compression,
    createdAtMs: tVec.created_at_ms,
    msgSaltHex: tVec.encrypted.msg_salt_hex,
    nonceHex: tVec.encrypted.nonce_hex,
    ciphertextB64: tVec.encrypted.ciphertext_b64,
    plainSha256: tVec.encrypted.plain_sha256,
    senderSigHex: tVec.encrypted.sender_sig_hex,
  });
  assert.equal(decPt.toString("utf8"), tVec.plaintext_utf8);
  // Pipe injection guard
  assert.throws(
    () =>
      encryptTenantEnvelopeV3({
        accountMasterSeed: Buffer.from(s.tenant_master_seed_hex, "hex"),
        deviceEd25519Seed: Buffer.from(s.tenant_device_seed_hex, "hex"),
        domainId: tVec.domain_id,
        tenantUid: tVec.tenant_uid,
        targetEntity: "P_owner|evil",
        msgId: tVec.msg_id,
        fromPeer: tVec.from_peer,
        originKind: tVec.origin_kind,
        createdAtMs: tVec.created_at_ms,
        plaintextBytes: Buffer.from("x"),
      }),
    /must not contain '\|'/
  );

  // 11. v3_webhook_sealed
  const wVec = vec.webhook_sealed_v3;
  const reSealed = sealWebhookEnvelopeV3({
    recipientAccountX25519PkHex: s.tenant_account_x25519_pk_hex,
    domainId: wVec.domain_id,
    tenantUid: wVec.tenant_uid,
    targetEntity: wVec.target_entity,
    msgId: wVec.msg_id,
    createdAtMs: wVec.created_at_ms,
    plaintextBytes: Buffer.from(wVec.plaintext_utf8, "utf8"),
    ephX25519SkRaw: Buffer.from(s.webhook_eph_x25519_sk_hex, "hex"),
    msgSaltHex: wVec.sealed.msg_salt_hex,
    nonceHex: wVec.sealed.nonce_hex,
  });
  assert.deepEqual(reSealed, wVec.sealed);
  const unsealed = unsealWebhookEnvelopeV3({
    recipientAccountX25519SkRaw: Buffer.from(s.tenant_account_x25519_sk_hex, "hex"),
    domainId: wVec.domain_id,
    tenantUid: wVec.tenant_uid,
    targetEntity: wVec.target_entity,
    msgId: wVec.msg_id,
    ephX25519PkHex: wVec.sealed.eph_x25519_pk,
    createdAtMs: wVec.created_at_ms,
    msgSaltHex: wVec.sealed.msg_salt_hex,
    nonceHex: wVec.sealed.nonce_hex,
    ciphertextB64: wVec.sealed.ciphertext_b64,
    plainSha256: wVec.sealed.plain_sha256,
  });
  assert.equal(unsealed.toString("utf8"), wVec.plaintext_utf8);

  // 12. CAT-AUTH-V3, CAT-DOMAIN-CTL-V3 & Pairing QR v3
  assert.equal(buildAuthV3SignPayload(vec.auth_v3.params).toString("utf8"), vec.auth_v3.sign_payload_utf8);
  assert.equal(signAuthV3(Buffer.from(s.tenant_device_seed_hex, "hex"), vec.auth_v3.params), vec.auth_v3.device_sig_hex);
  assert.equal(verifyAuthV3(s.tenant_device_pk_hex, vec.auth_v3.params, vec.auth_v3.device_sig_hex), true);

  assert.equal(
    verifyDomainControl(
      vec.domain_control_v3.domain_id,
      vec.domain_control_v3.target_node_id,
      vec.domain_control_v3.action,
      vec.domain_control_v3.signed_params
    ),
    true
  );
  assert.throws(
    () =>
      buildDomainControlSignPayload({
        domainId: vec.domain_control_v3.domain_id,
        targetNodeId: "*",
        action: "kick_tenant",
        nonceHex: "fe".repeat(16),
        timestampMs: 1797336500000,
        paramsWithoutAuthSig: {},
      }),
    /never '\*'/
  );

  assert.deepEqual(decodePairingQrV3(vec.pairing_qr_v3.uri), vec.pairing_qr_v3.decoded);
  assert.equal("s" in vec.pairing_qr_v3.decoded, false);
});

test("CBIN-V2 streaming file encrypt/decrypt is bit-exact with buffer codec and rejects tampering", async () => {
  const os = await import("node:os");
  const cryptoMod = await import("node:crypto");
  const { encryptFileToCbinV2, decryptCbinV2ToFile, decryptCbinV1ToFile } = await import("../src/catlink-bin-crypto.mjs");
  const { encryptCbinV2Buffer, decryptCbinV2Buffer } = await import("../src/social/identity-crypto.mjs");

  const fsp = fs.promises;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "catlink-cbinv2-test-"));
  try {
    const plain = cryptoMod.randomBytes(8329); // 3 chunks at 4096B
    const fileKey32 = cryptoMod.randomBytes(32);
    const baseNonce = cryptoMod.randomBytes(12);
    const bundleId = "bnd_v3_cbin_stream_01";

    const inPath = path.join(tmpDir, "in.bin");
    const encPath = path.join(tmpDir, "out.cbin2");
    const decPath = path.join(tmpDir, "out.plain");
    await fsp.writeFile(inPath, plain);

    const streamEnc = await encryptFileToCbinV2({
      inputPath: inPath,
      outputPath: encPath,
      fileKey32,
      bundleId,
      chunkPlainSize: 4096,
      baseNonce,
    });
    const bufEnc = encryptCbinV2Buffer({
      plainBytes: plain,
      fileKey32,
      bundleId,
      chunkPlainSize: 4096,
      baseNonce12: baseNonce,
    });

    const streamBytes = await fsp.readFile(encPath);
    assert.equal(streamBytes.equals(bufEnc.cbinBytes), true);
    assert.equal(streamEnc.bundleSha256, bufEnc.bundleSha256);
    assert.equal(streamEnc.plainSha256, bufEnc.plainSha256);
    assert.equal(decryptCbinV2Buffer({ cbinBytes: streamBytes, fileKey32, bundleId }).equals(plain), true);

    const streamDec = await decryptCbinV2ToFile({
      inputPath: encPath,
      outputPath: decPath,
      fileKeyHex: streamEnc.fileKeyHex,
      bundleId,
      expectedBaseNonceHex: streamEnc.baseNonceHex,
      expectedBundleSha256: streamEnc.bundleSha256,
      expectedPlainSha256: streamEnc.plainSha256,
    });
    assert.equal(streamDec.plainBytes, plain.length);
    assert.equal((await fsp.readFile(decPath)).equals(plain), true);

    await assert.rejects(
      () => decryptCbinV2ToFile({ inputPath: encPath, outputPath: `${decPath}.bad`, fileKey32, bundleId: "wrong" }),
      { code: "CBIN_DECRYPT_FAILED" }
    );
    await assert.rejects(
      () => decryptCbinV1ToFile({ inputPath: encPath, outputPath: `${decPath}.v1`, key32: fileKey32, bundleId }),
      { code: "CBIN_FORMAT_INVALID" }
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("EnvelopeCryptoProvider dual-reads v1/v3/webhook and enforces revoked-device historical read-only boundary", async () => {
  const cryptoMod = await import("node:crypto");
  const { createEnvelopeCryptoProvider } = await import("../src/domain/envelope-crypto-provider.mjs");
  const { deriveAccountIdentity, generateDeviceKeypair, signDeviceCert } = await import(
    "../src/social/identity-crypto.mjs"
  );

  const masterSeed = cryptoMod.randomBytes(32);
  const acct = deriveAccountIdentity(masterSeed);
  const dev = generateDeviceKeypair();
  const devCert = signDeviceCert(acct, {
    device_id: dev.deviceId,
    device_ed25519_pk: dev.publicKeyHex,
    label: "DevPC",
    platform: "windows_bridge",
    issued_at_ms: 1797336000000,
  });

  const revokedMap = new Map();
  const provider = createEnvelopeCryptoProvider({
    getClusterSecret: () => "cluster-sec-dual-read-test",
    getDomainId: () => "dom_0123456789abcdef",
    getAccountIdentity: () => ({
      uid: acct.uid,
      accountMasterSeed: masterSeed,
      accountEd25519Pk: acct.ed25519PkHex,
      accountX25519SkRaw: acct.x25519Sk,
      deviceId: dev.deviceId,
      deviceEd25519Seed: dev.privateKeyRaw,
      deviceCert: devCert,
    }),
    getWriteScheme: () => "v3_tenant_aead",
    getDeviceRevocation: (did) => revokedMap.get(did) || null,
  });

  const bigBody = { op: "message", text: "hello logical array v3! ".repeat(120) };
  const encV3 = provider.encryptPayload({
    msg_id: "msg_v3_1",
    from_peer: "ignored",
    target_entity: "P_owner",
    origin_kind: "agent_peer",
    created_at_ms: 1797336000000,
    payload: bigBody,
  });
  assert.equal(encV3.enc_scheme, "v3_tenant_aead");
  assert.equal(encV3.compression, "lz4");
  assert.equal(encV3.from_peer, `${acct.uid}:${dev.deviceId}`);
  const envV3 = {
    msg_id: "msg_v3_1",
    target_entity: "P_owner",
    origin_kind: "agent_peer",
    created_at_ms: 1797336000000,
    ...encV3,
  };
  const decV3 = provider.decryptEnvelope({ envelope: envV3 });
  assert.deepEqual(decV3.payload, bigBody);
  assert.equal(decV3.historicalReadOnly, false);

  // Dual-read v1 legacy envelope seamlessly
  const encV1 = provider.encryptPayload({
    msg_id: "msg_v1_1",
    from_peer: "dev:bridge",
    target_entity: "P_owner",
    origin_kind: "agent_peer",
    created_at_ms: 1797336001000,
    payload: { hello: "v1" },
    forceScheme: "v1",
  });
  const decV1 = provider.decryptEnvelope({
    envelope: {
      msg_id: "msg_v1_1",
      target_entity: "P_owner",
      origin_kind: "agent_peer",
      created_at_ms: 1797336001000,
      ...encV1,
    },
  });
  assert.deepEqual(decV1.payload, { hello: "v1" });
  assert.equal(decV1.encScheme, "v1");

  // Revoked device: historical (< revoked_at_ms - 60s) readable read-only; within 60s skew rejected
  revokedMap.set(dev.deviceId, { revoked: true, revoked_at_ms: 1797336100000 });
  const decHist = provider.decryptEnvelope({ envelope: envV3 });
  assert.equal(decHist.historicalReadOnly, true);
  assert.equal(decHist.senderDeviceRevoked, true);

  revokedMap.set(dev.deviceId, { revoked: true, revoked_at_ms: 1797336050000 });
  assert.throws(() => provider.decryptEnvelope({ envelope: envV3 }), { code: "SENDER_DEVICE_REVOKED" });
  revokedMap.clear();

  // v3_webhook_sealed
  const sealed = sealWebhookEnvelopeV3({
    recipientAccountX25519PkHex: acct.x25519PkHex,
    domainId: "dom_0123456789abcdef",
    tenantUid: acct.uid,
    targetEntity: "P_owner",
    msgId: "msg_wh_1",
    createdAtMs: 1797336200000,
    plaintextBytes: Buffer.from(JSON.stringify({ op: "external_event", body: "ci green" }), "utf8"),
  });
  const decWh = provider.decryptEnvelope({
    envelope: {
      msg_id: "msg_wh_1",
      target_entity: "P_owner",
      origin_kind: "external_event",
      created_at_ms: 1797336200000,
      ...sealed,
    },
  });
  assert.deepEqual(decWh.payload, { op: "external_event", body: "ci green" });
  assert.equal(decWh.externalUntrusted, true);
  assert.equal(decWh.historicalReadOnly, true);
});
