import {
  compressPayload,
  decompressPayload,
  decryptRelayPayload,
  encryptRelayPayload,
  sha256Hex,
} from "../crypto.mjs";
import { ORIGIN_KINDS, createRelayError } from "../protocol.mjs";
import { verifyDeviceCert } from "../social/identity-crypto.mjs";
import { decryptTenantEnvelopeV3, encryptTenantEnvelopeV3, unsealWebhookEnvelopeV3 } from "./domain-crypto.mjs";

const REVOKED_DEVICE_GRACE_MS = 60_000;

/**
 * Unified envelope encryption/decryption provider supporting:
 * - v1 cluster_secret AEAD (owner legacy mode, zero-regression compatibility)
 * - v3_tenant_aead (per-account zero-knowledge AEAD + Ed25519 device signature)
 * - v3_webhook_sealed (ephemeral X25519 + HKDF + AEAD sealed external webhook events)
 *
 * Supports dual-read during owner migration while strictly enforcing revoked-device
 * historical read-only boundaries and external webhook untrusted boundaries.
 */
export function createEnvelopeCryptoProvider({
  getClusterSecret = () => null,
  getDomainId = () => null,
  getFallbackDomainIds = () => [],
  getAccountIdentity = () => null,
  getWriteScheme = () => null,
  getDeviceRevocation = () => null,
} = {}) {
  function resolveWriteScheme() {
    const explicit = typeof getWriteScheme === "function" ? getWriteScheme() : null;
    if (explicit === "v1" || explicit === "v3_tenant_aead") {
      return explicit;
    }
    const secret = getClusterSecret?.();
    if (typeof secret === "string" && secret.length > 0) {
      return "v1";
    }
    return "v3_tenant_aead";
  }

  function encryptPayload({
    msg_id,
    from_peer,
    target_entity,
    origin_kind = "agent_peer",
    created_at_ms = Date.now(),
    payload,
    compression = "auto",
    compressThresholdBytes = 1024,
    defaultCompression = "lz4",
    forceScheme = null,
  }) {
    const scheme = forceScheme || resolveWriteScheme();
    if (scheme === "v1") {
      const clusterSecret = getClusterSecret?.();
      if (!clusterSecret) {
        throw createRelayError("CLUSTER_SECRET_MISSING", "v1 envelope encryption requires cluster_secret");
      }
      const enc = encryptRelayPayload({
        clusterSecret,
        msg_id,
        from_peer,
        target_entity,
        origin_kind,
        created_at_ms,
        payload,
        compression,
        compressThresholdBytes,
        defaultCompression,
      });
      return {
        ...enc,
        enc_scheme: null,
        from_peer,
        from_uid: null,
        msg_salt_hex: null,
        sender_device_cert: null,
        sender_sig_hex: null,
      };
    }

    if (scheme !== "v3_tenant_aead") {
      throw createRelayError("UNSUPPORTED_ENC_SCHEME", `Unsupported write encryption scheme: ${scheme}`);
    }

    const domainId = getDomainId?.();
    const acct = getAccountIdentity?.();
    if (!domainId) {
      throw createRelayError("DOMAIN_NOT_INITIALIZED", "domain_id is required for v3_tenant_aead encryption");
    }
    if (!acct?.uid || !acct?.accountMasterSeed || !acct?.deviceEd25519Seed || !acct?.deviceCert || !acct?.deviceId) {
      throw createRelayError("IDENTITY_NOT_READY", "Complete account/device identity is required for v3_tenant_aead");
    }

    const rawBytes = Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
    let usedCompression = "none";
    let bodyToEncrypt = rawBytes;
    if (compression === "auto") {
      if (rawBytes.length >= compressThresholdBytes && defaultCompression !== "none") {
        const candidate = compressPayload(rawBytes, defaultCompression);
        if (candidate.length < rawBytes.length) {
          usedCompression = defaultCompression;
          bodyToEncrypt = candidate;
        }
      }
    } else if (compression && compression !== "none") {
      usedCompression = compression;
      bodyToEncrypt = compressPayload(rawBytes, compression);
    }

    const canonicalFromPeer = `${acct.uid}:${acct.deviceId}`;
    const enc = encryptTenantEnvelopeV3({
      accountMasterSeed: acct.accountMasterSeed,
      deviceEd25519Seed: acct.deviceEd25519Seed,
      domainId,
      tenantUid: acct.uid,
      targetEntity: target_entity,
      msgId: msg_id,
      fromPeer: canonicalFromPeer,
      originKind: origin_kind,
      compression: usedCompression,
      createdAtMs: created_at_ms,
      plaintextBytes: bodyToEncrypt,
    });

    return {
      compression: usedCompression,
      nonce_hex: enc.nonce_hex,
      ciphertext_b64: enc.ciphertext_b64,
      plain_sha256: enc.plain_sha256,
      enc_scheme: "v3_tenant_aead",
      msg_salt_hex: enc.msg_salt_hex,
      from_peer: canonicalFromPeer,
      from_uid: acct.uid,
      sender_device_cert: acct.deviceCert,
      sender_sig_hex: enc.sender_sig_hex,
    };
  }

  function decryptEnvelope({
    envelope,
    parseJson = true,
    maxPlainBytes = 16 * 1024 * 1024,
    domainIdOverride = null,
  }) {
    if (!envelope || typeof envelope !== "object") {
      throw createRelayError("ENVELOPE_INVALID", "Envelope object is required");
    }
    const scheme = envelope.enc_scheme || "v1";

    if (scheme === "v1") {
      const clusterSecret = getClusterSecret?.();
      if (!clusterSecret) {
        throw createRelayError("CLUSTER_SECRET_MISSING", "Cannot decrypt v1 envelope without cluster_secret");
      }
      const res = decryptRelayPayload({ clusterSecret, envelope, parseJson, maxPlainBytes });
      return {
        ...res,
        encScheme: "v1",
        historicalReadOnly: false,
        externalUntrusted: envelope.origin_kind === "external_event",
        senderDeviceRevoked: false,
      };
    }

    const rawDomainId = domainIdOverride || envelope.domain_id || getDomainId?.();
    let domainId = rawDomainId;
    if (!domainId) {
      const fallbacks = typeof getFallbackDomainIds === "function" ? getFallbackDomainIds() : [];
      if (Array.isArray(fallbacks) && fallbacks.length > 0) {
        domainId = fallbacks[0];
      }
    }
    const acct = getAccountIdentity?.();
    if (!domainId) {
      throw createRelayError("DOMAIN_NOT_INITIALIZED", `domain_id is required to decrypt ${scheme}`);
    }
    if (!acct?.uid || !acct?.accountMasterSeed) {
      throw createRelayError("IDENTITY_NOT_READY", `Account identity is required to decrypt ${scheme}`);
    }

    if (scheme === "v3_tenant_aead") {
      const cert = envelope.sender_device_cert;
      if (!cert || typeof cert !== "object") {
        throw createRelayError("INVALID_SENDER_DEVICE_CERT", "v3_tenant_aead envelope requires inline sender_device_cert");
      }
      if (cert.uid !== acct.uid || cert.account_ed25519_pk !== acct.accountEd25519Pk) {
        throw createRelayError("INVALID_SENDER_DEVICE_CERT", "sender_device_cert does not belong to current account");
      }
      const expectedFromPeer = `${cert.uid}:${cert.device_id}`;
      if (envelope.from_peer !== expectedFromPeer) {
        throw createRelayError("INVALID_SENDER_DEVICE_CERT", "from_peer does not match inline sender_device_cert");
      }
      if (!verifyDeviceCert(cert)) {
        throw createRelayError("INVALID_SENDER_DEVICE_CERT", "sender_device_cert signature verification failed");
      }

      // Check device revocation status for historical read-only boundary
      const rev = typeof getDeviceRevocation === "function" ? getDeviceRevocation(cert.device_id) : null;
      let historicalReadOnly = false;
      let senderDeviceRevoked = false;
      if (rev && rev.revoked) {
        senderDeviceRevoked = true;
        const revokedAt = Number(rev.revoked_at_ms || 0);
        const createdAt = Number(envelope.created_at_ms || 0);
        if (revokedAt <= 0 || createdAt >= revokedAt - REVOKED_DEVICE_GRACE_MS) {
          throw createRelayError(
            "SENDER_DEVICE_REVOKED",
            `Rejected envelope from revoked device ${cert.device_id} (created=${createdAt}, revoked=${revokedAt})`
          );
        }
        historicalReadOnly = true;
      }

      const compressedBytes = decryptTenantEnvelopeV3({
        accountMasterSeed: acct.accountMasterSeed,
        senderDeviceEd25519PkHex: cert.device_ed25519_pk,
        domainId,
        tenantUid: acct.uid,
        targetEntity: envelope.target_entity,
        msgId: envelope.msg_id,
        fromPeer: envelope.from_peer,
        originKind: envelope.origin_kind || "agent_peer",
        compression: envelope.compression || "none",
        createdAtMs: envelope.created_at_ms,
        msgSaltHex: envelope.msg_salt_hex,
        nonceHex: envelope.nonce_hex,
        ciphertextB64: envelope.ciphertext_b64,
        plainSha256: envelope.plain_sha256,
        senderSigHex: envelope.sender_sig_hex,
      });

      const rawBytes = decompressPayload(compressedBytes, envelope.compression || "none", maxPlainBytes);
      const plainSha256 = sha256Hex(rawBytes);
      if (!parseJson) {
        return {
          rawBytes,
          plainSha256,
          encScheme: "v3_tenant_aead",
          historicalReadOnly,
          externalUntrusted: false,
          senderDeviceRevoked,
          senderDeviceId: cert.device_id,
        };
      }
      let payload;
      try {
        payload = JSON.parse(rawBytes.toString("utf8"));
      } catch (err) {
        throw createRelayError("PLAIN_JSON_INVALID", `Decrypted v3_tenant_aead payload is not valid JSON: ${err.message}`);
      }
      return {
        payload,
        rawBytes,
        plainSha256,
        encScheme: "v3_tenant_aead",
        historicalReadOnly,
        externalUntrusted: false,
        senderDeviceRevoked,
        senderDeviceId: cert.device_id,
      };
    }

    if (scheme === "v3_webhook_sealed") {
      if (envelope.origin_kind !== ORIGIN_KINDS.EXTERNAL_EVENT) {
        throw createRelayError(
          "WEBHOOK_ORIGIN_MISMATCH",
          "v3_webhook_sealed envelopes MUST carry origin_kind=external_event"
        );
      }
      if (!acct.accountX25519SkRaw) {
        throw createRelayError("IDENTITY_NOT_READY", "accountX25519SkRaw is required to unseal v3_webhook_sealed");
      }
      const rawBytes = unsealWebhookEnvelopeV3({
        recipientAccountX25519SkRaw: acct.accountX25519SkRaw,
        domainId,
        tenantUid: acct.uid,
        targetEntity: envelope.target_entity,
        msgId: envelope.msg_id,
        ephX25519PkHex: envelope.eph_x25519_pk,
        createdAtMs: envelope.created_at_ms,
        msgSaltHex: envelope.msg_salt_hex,
        nonceHex: envelope.nonce_hex,
        ciphertextB64: envelope.ciphertext_b64,
        plainSha256: envelope.plain_sha256,
      });
      const plainSha256 = sha256Hex(rawBytes);
      if (!parseJson) {
        return {
          rawBytes,
          plainSha256,
          encScheme: "v3_webhook_sealed",
          historicalReadOnly: true,
          externalUntrusted: true,
          senderDeviceRevoked: false,
        };
      }
      let payload;
      try {
        payload = JSON.parse(rawBytes.toString("utf8"));
      } catch (err) {
        throw createRelayError("PLAIN_JSON_INVALID", `Decrypted v3_webhook_sealed payload is not valid JSON: ${err.message}`);
      }
      return {
        payload,
        rawBytes,
        plainSha256,
        encScheme: "v3_webhook_sealed",
        historicalReadOnly: true,
        externalUntrusted: true,
        senderDeviceRevoked: false,
      };
    }

    throw createRelayError("UNSUPPORTED_ENC_SCHEME", `Unsupported envelope enc_scheme: ${scheme}`);
  }

  return {
    resolveWriteScheme,
    encryptPayload,
    decryptEnvelope,
  };
}
