import crypto from "node:crypto";
import { CATLINK_PEER_SYNC_ENTITY, DEFAULT_RING_TTL_MS, ORIGIN_KINDS, resolveOwnerLogicalEntity, shouldAdvanceStateTrack } from "./protocol.mjs";
import { decryptRelayPayload } from "./crypto.mjs";

// Bounded fetch batch keeps cloud-node peak serialization RAM tiny even on cold-start sync of large messages
const FETCH_BATCH_SIZE = 32;
const BACKFILL_CONCURRENCY = 8;

export function isEphemeralControlEntity(entity) {
  if (typeof entity !== "string") return false;
  return entity === "L_catlink_rpc" || entity.startsWith("L_catlink_rpc:");
}

export function isEphemeralControlEnvelope(env) {
  if (!env || typeof env !== "object") return false;
  return env.origin_kind === ORIGIN_KINDS.SYSTEM_CONTROL || isEphemeralControlEntity(env.target_entity);
}

function makeReqId(prefix = "rsync") {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
}

export function computeBucketDiff({ localBucketIdsMap, serverDiffBuckets, ringStore }) {
  const clientMissingSet = new Set();
  const cloudMissingSet = new Set();

  const inspectedBuckets = new Set();
  const entries = serverDiffBuckets && typeof serverDiffBuckets === "object"
    ? Object.entries(serverDiffBuckets)
    : [];

  for (const [bucketKey, rawServerIds] of entries) {
    const bucketId = Number(bucketKey);
    inspectedBuckets.add(bucketId);
    const serverIds = new Set(Array.isArray(rawServerIds) ? rawServerIds : []);
    const localIds = new Set(localBucketIdsMap.get(bucketId) ?? []);

    for (const id of serverIds) {
      if (!localIds.has(id) && !ringStore.isTombstoned(id, "") && !ringStore.isIgnoredEphemeral?.(id)) {
        clientMissingSet.add(id);
      }
    }
    for (const id of localIds) {
      if (!serverIds.has(id) && !ringStore.isTombstoned(id, "")) {
        cloudMissingSet.add(id);
      }
    }
  }

  return {
    clientMissingIds: [...clientMissingSet],
    cloudMissingIds: [...cloudMissingSet],
    diffBucketCount: inspectedBuckets.size,
  };
}

async function runWithConcurrency(items, limit, worker, signal) {
  let index = 0;
  const results = [];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      signal?.throwIfAborted();
      const current = items[index++];
      results.push(await worker(current));
    }
  });
  await Promise.all(workers);
  return results;
}

function inspectInboundEnvelopeBeforeStore(clusterSecret, env, envelopeCryptoProvider = null) {
  if (!env || typeof env !== "object" || !env.msg_id) return { ok: false, logicalEntity: null, isDurableThumbSync: false };
  if (envelopeCryptoProvider && typeof envelopeCryptoProvider.decryptEnvelope === "function") {
    try {
      const dec = envelopeCryptoProvider.decryptEnvelope({ envelope: env, parseJson: true });
      const isThumbOp = dec.payload?.op === "catlink_thumb_sync";
      if (isThumbOp && (dec.historicalReadOnly || dec.externalUntrusted)) {
        return { ok: false, logicalEntity: null, isDurableThumbSync: false };
      }
      const isDurableThumbSync = isThumbOp && env.target_entity === CATLINK_PEER_SYNC_ENTITY;
      const logicalEntity = resolveOwnerLogicalEntity(dec.payload);
      return { ok: true, logicalEntity, isDurableThumbSync };
    } catch {
      return { ok: false, logicalEntity: null, isDurableThumbSync: false };
    }
  }
  if (!clusterSecret) return { ok: false, logicalEntity: null, isDurableThumbSync: false };
  try {
    const dec = decryptRelayPayload({
      clusterSecret,
      envelope: env,
      parseJson: true,
    });
    const isDurableThumbSync =
      dec.payload?.op === "catlink_thumb_sync" && env.target_entity === CATLINK_PEER_SYNC_ENTITY;
    const logicalEntity = resolveOwnerLogicalEntity(dec.payload);
    return { ok: true, logicalEntity, isDurableThumbSync };
  } catch {
    return { ok: false, logicalEntity: null, isDurableThumbSync: false };
  }
}

/**
 * Executes WIRE_CONTRACT.md §5 bidirectional range-fingerprint reconciliation:
 * 1. Exchange 6-hour bucket XOR summary + state_xor_hex + tombstones.
 * 2. Merge server tombstones locally (physically purging dead items first).
 * 3. Verify AEAD & fetch client-missing envelopes + state tracks from cloud, and push local state tracks newer than cloud.
 * 4. Backfill cloud-missing envelopes (`backfill: true`) & state tracks from local 7-day ring store,
 *    including outbound messages addressed to offline non-subscribed peer entities!
 */
export async function runRangeSync({
  connection,
  ringStore,
  entities = [],
  selfPeerId = null,
  clusterSecret = null,
  envelopeCryptoProvider = null,
  namespace = null,
  includeOutboundBackfill = true,
  windowMs = DEFAULT_RING_TTL_MS,
  nowMs = Date.now(),
  timeoutMs = 15_000,
  signal,
  onEnvelopeFetched,
  onStateFetched,
}) {
  signal?.throwIfAborted();
  const minCreatedAtMs = Math.max(0, nowMs - windowMs);
  const syncEntities = Array.isArray(entities) ? entities.filter((e) => !isEphemeralControlEntity(e)) : [];
  const summary = ringStore.getRangeSummary({ entities: syncEntities, minCreatedAtMs });

  const summaryReq = {
    req_id: makeReqId("rsync_sum"),
    phase: "summary",
    ...(namespace ? { namespace } : {}),
    entities: syncEntities,
    tombstones: summary.tombstones,
    total_count: summary.total_count,
    total_xor_hex: summary.total_xor_hex,
    state_xor_hex: summary.state_xor_hex,
    buckets: summary.buckets,
  };

  const summaryRes = await connection.sendRangeSyncReq(summaryReq, { timeoutMs, signal });
  signal?.throwIfAborted();

  let tombstonesMerged = 0;
  if (Array.isArray(summaryRes?.tombstones) && summaryRes.tombstones.length > 0) {
    const merged = ringStore.mergeTombstones(summaryRes.tombstones);
    tombstonesMerged = merged.merged;
  }

  let fetchedEnvelopes = 0;
  let fetchedStates = 0;
  let backfilledEnvelopes = 0;
  let backfilledStates = 0;

  if (Array.isArray(summaryRes?.envelopes)) {
    const ignoredBatch = [];
    for (const env of summaryRes.envelopes) {
      if (isEphemeralControlEnvelope(env)) {
        if (env.msg_id) ignoredBatch.push(env.msg_id);
        continue;
      }
      const inspected = inspectInboundEnvelopeBeforeStore(clusterSecret, env, envelopeCryptoProvider);
      if (!inspected.ok) continue;
      if (inspected.isDurableThumbSync) {
        // Defer marking `ignored_ephemeral_ids` until downstream `ingestTransferThumb` finishes
        // persisting to disk (or deterministically rejects), so crashes/transient I/O never lose thumbs.
        if (!ringStore.isIgnoredEphemeral?.(env.msg_id)) {
          fetchedEnvelopes += 1;
          if (onEnvelopeFetched) {
            await onEnvelopeFetched(env, { inserted: true, localCursorSeq: 0, fromRangeSync: true, ephemeralThumbSync: true });
          }
        }
        continue;
      }
      const stored = ringStore.putEnvelope(env, nowMs, { logicalEntity: inspected.logicalEntity });
      if (stored.inserted) {
        fetchedEnvelopes += 1;
        if (onEnvelopeFetched) await onEnvelopeFetched(env, { ...stored, fromRangeSync: true });
      }
    }
    if (ignoredBatch.length > 0) {
      ringStore.markIgnoredEphemeralBatch?.(ignoredBatch, nowMs);
    }
  }

  const serverStateMap = new Map();
  if (Array.isArray(summaryRes?.state_updates)) {
    for (const st of summaryRes.state_updates) {
      if (st?.msg_id && st?.reporter_peer) {
        serverStateMap.set(`${st.msg_id}|${st.reporter_peer}`, st);
      }
      const res = ringStore.upsertStateTrack(st);
      if (res.updated) {
        fetchedStates += 1;
        if (onStateFetched) await onStateFetched(res.current, res);
      }
    }
  }

  // If state_xor_hex differed, push any local state tracks that outrank or are missing on cloud.
  if (
    summaryRes?.server_state_xor_hex &&
    summaryRes.server_state_xor_hex !== summary.state_xor_hex &&
    Array.isArray(summary.states)
  ) {
    for (const localSt of summary.states) {
      signal?.throwIfAborted();
      if (ringStore.isTombstoned(localSt.msg_id, localSt.target_entity)) continue;
      const srvSt = serverStateMap.get(`${localSt.msg_id}|${localSt.reporter_peer}`) ?? null;
      if (shouldAdvanceStateTrack(srvSt, localSt)) {
        try {
          connection.sendStateUpdate(localSt);
          backfilledStates += 1;
        } catch {
          // Best-effort state backfill.
        }
      }
    }
  }

  let diffBucketCount = 0;
  const envelopesInSync = summaryRes?.in_sync === true || summaryRes?.phase === "done";

  if (!envelopesInSync) {
    const refreshedSummary = tombstonesMerged > 0
      ? ringStore.getRangeSummary({ entities: syncEntities, minCreatedAtMs })
      : summary;

    const diff = computeBucketDiff({
      localBucketIdsMap: refreshedSummary.bucketIdsMap,
      serverDiffBuckets: summaryRes?.diff_buckets,
      ringStore,
    });
    diffBucketCount = diff.diffBucketCount;

    // Step B.1: Pull client-missing envelopes and latest state tracks in bounded batches.
    for (let i = 0; i < diff.clientMissingIds.length; i += FETCH_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = diff.clientMissingIds.slice(i, i + FETCH_BATCH_SIZE);
      const fetchRes = await connection.sendRangeSyncReq(
        {
          req_id: makeReqId("rsync_fetch"),
          phase: "fetch",
          ...(namespace ? { namespace } : {}),
          want_msg_ids: batch,
          want_states_for: batch,
        },
        { timeoutMs, signal }
      );
      if (Array.isArray(fetchRes?.envelopes)) {
        const ignoredBatch = [];
        for (const env of fetchRes.envelopes) {
          if (isEphemeralControlEnvelope(env)) {
            if (env.msg_id) ignoredBatch.push(env.msg_id);
            continue;
          }
          const inspected = inspectInboundEnvelopeBeforeStore(clusterSecret, env, envelopeCryptoProvider);
          if (!inspected.ok) continue;
          if (inspected.isDurableThumbSync) {
            if (env.msg_id) ignoredBatch.push(env.msg_id);
            if (!ringStore.isIgnoredEphemeral?.(env.msg_id)) {
              fetchedEnvelopes += 1;
              if (onEnvelopeFetched) {
                await onEnvelopeFetched(env, { inserted: true, localCursorSeq: 0, fromRangeSync: true, ephemeralThumbSync: true });
              }
            }
            continue;
          }
          const stored = ringStore.putEnvelope(env, nowMs, { logicalEntity: inspected.logicalEntity });
          if (stored.inserted) {
            fetchedEnvelopes += 1;
            if (onEnvelopeFetched) await onEnvelopeFetched(env, { ...stored, fromRangeSync: true });
          }
        }
        if (ignoredBatch.length > 0) {
          ringStore.markIgnoredEphemeralBatch?.(ignoredBatch, nowMs);
        }
      }
      if (Array.isArray(fetchRes?.state_updates)) {
        for (const st of fetchRes.state_updates) {
          const res = ringStore.upsertStateTrack(st);
          if (res.updated) {
            fetchedStates += 1;
            if (onStateFetched) await onStateFetched(res.current, res);
          }
        }
      }
    }

    // Step B.2: Push cloud-missing envelopes (`backfill: true`) + state tracks from local 7-day ring store.
    if (diff.cloudMissingIds.length > 0) {
      const envelopesToBackfill = ringStore.getEnvelopesByIds(diff.cloudMissingIds);
      await runWithConcurrency(
        envelopesToBackfill,
        BACKFILL_CONCURRENCY,
        async (env) => {
          if (
            isEphemeralControlEnvelope(env) ||
            (env.target_entity === CATLINK_PEER_SYNC_ENTITY && typeof env.msg_id === "string" && env.msg_id.startsWith("msg_thumb_")) ||
            ringStore.isTombstoned(env.msg_id, env.target_entity)
          ) return;
          try {
            const ack = await connection.sendEnvelope(
              {
                ...env,
                req_id: makeReqId("bf"),
                backfill: true,
              },
              { timeoutMs, signal }
            );
            if (ack && (ack.status === "CLOUD_STORED" || ack.status === "DUPLICATE")) {
              backfilledEnvelopes += 1;
            }
          } catch {
            // Isolate individual rejected/tombstoned/draining item so remaining backfill items still complete.
          }
        },
        signal
      );

      const statesToBackfill = ringStore.getStatesForMessages(diff.cloudMissingIds);
      for (const st of statesToBackfill) {
        signal?.throwIfAborted();
        try {
          connection.sendStateUpdate(st);
          backfilledStates += 1;
        } catch {}
      }
    }
  }

  // Step C: One-way automatic backfill for outbound messages sent by `selfPeerId` to non-subscribed
  // target entities (e.g. messages addressed to an offline training machine when a cloud node is wiped),
  // PLUS pulling any updated delivery/processing state tracks for those outbound messages!
  if (
    includeOutboundBackfill &&
    selfPeerId &&
    typeof ringStore.listOutboundTargetEntities === "function"
  ) {
    const subscribedSet = new Set(entities);
    const extraOutboundEntities = ringStore
      .listOutboundTargetEntities(selfPeerId, minCreatedAtMs)
      .filter((ent) => ent && ent !== "*" && !subscribedSet.has(ent) && !isEphemeralControlEntity(ent));

    if (extraOutboundEntities.length > 0) {
      const outSummary = ringStore.getRangeSummary({
        entities: extraOutboundEntities,
        minCreatedAtMs,
      });
      try {
        const outRes = await connection.sendRangeSyncReq(
          {
            req_id: makeReqId("rsync_out"),
            phase: "summary",
            ...(namespace ? { namespace } : {}),
            entities: extraOutboundEntities,
            tombstones: outSummary.tombstones,
            total_count: outSummary.total_count,
            total_xor_hex: outSummary.total_xor_hex,
            state_xor_hex: outSummary.state_xor_hex,
            buckets: outSummary.buckets,
          },
          { timeoutMs, signal }
        );
        if (Array.isArray(outRes?.tombstones) && outRes.tombstones.length > 0) {
          ringStore.mergeTombstones(outRes.tombstones);
        }
        // Ingest updated delivery/processing state tracks from cloud for our outbound messages!
        if (Array.isArray(outRes?.state_updates)) {
          for (const st of outRes.state_updates) {
            const res = ringStore.upsertStateTrack(st);
            if (res.updated) {
              fetchedStates += 1;
              if (onStateFetched) await onStateFetched(res.current, res);
            }
          }
        }
        if (outRes && outRes.in_sync !== true && outRes.phase !== "done") {
          const outDiff = computeBucketDiff({
            localBucketIdsMap: outSummary.bucketIdsMap,
            serverDiffBuckets: outRes.diff_buckets,
            ringStore,
          });
          // Only push outbound envelopes authored by selfPeerId (do not pull unsubscribed peer inbound traffic).
          const candidateEnvs = ringStore
            .getEnvelopesByIds(outDiff.cloudMissingIds)
            .filter((env) => env.from_peer === selfPeerId);
          if (candidateEnvs.length > 0) {
            await runWithConcurrency(
              candidateEnvs,
              BACKFILL_CONCURRENCY,
              async (env) => {
                if (
            isEphemeralControlEnvelope(env) ||
            (env.target_entity === CATLINK_PEER_SYNC_ENTITY && typeof env.msg_id === "string" && env.msg_id.startsWith("msg_thumb_")) ||
            ringStore.isTombstoned(env.msg_id, env.target_entity)
          ) return;
                try {
                  const ack = await connection.sendEnvelope(
                    {
                      ...env,
                      req_id: makeReqId("bf_out"),
                      backfill: true,
                    },
                    { timeoutMs, signal }
                  );
                  if (ack && (ack.status === "CLOUD_STORED" || ack.status === "DUPLICATE")) {
                    backfilledEnvelopes += 1;
                  }
                } catch {}
              },
              signal
            );
            const outStates = ringStore.getStatesForMessages(candidateEnvs.map((e) => e.msg_id));
            for (const st of outStates) {
              signal?.throwIfAborted();
              try {
                connection.sendStateUpdate(st);
                backfilledStates += 1;
              } catch {}
            }
          }
        }
      } catch {
        // Non-subscribed entity might require a PIN we don't hold; ignore gracefully.
      }
    }
  }

  return {
    inSync: envelopesInSync && fetchedStates === 0 && backfilledEnvelopes === 0 && backfilledStates === 0,
    diffBucketCount,
    fetchedEnvelopes,
    fetchedStates,
    backfilledEnvelopes,
    backfilledStates,
    tombstonesMerged,
  };
}
