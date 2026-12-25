/**
 * Multi-cloud union tracker for online CatLink RPC Bridges.
 *
 * Maintains per-cloud-node peer snapshots seeded from `0x03 AUTH_OK.online_peers`,
 * incrementally updated via `0x08 PEER_PRESENCE`, and cleared per node on disconnect.
 *
 * Computes the cross-cloud union so a single-cloud flap never falsely marks a remote
 * machine offline while another cloud node still sees it online, and always includes
 * the local machine when it subscribes to `L_catlink_rpc*`.
 */

export function extractRpcEntities(entities) {
  if (!Array.isArray(entities) || entities.length === 0) return [];
  const out = new Set();
  for (const raw of entities) {
    if (typeof raw !== "string") continue;
    const e = raw.trim();
    if (e === "L_catlink_rpc") {
      out.add(e);
    } else if (e.startsWith("L_catlink_rpc:")) {
      const suffix = e.slice("L_catlink_rpc:".length).trim();
      if (suffix) out.add(`L_catlink_rpc:${suffix}`);
    }
  }
  return [...out].sort();
}

function normalizePeerRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const peerId = typeof raw.peer_id === "string" ? raw.peer_id.trim() : "";
  if (!peerId) return null;
  const role = typeof raw.role === "string" ? raw.role.trim() : "";
  if (role === "cloud_peer") return null;
  const rpcEntities = extractRpcEntities(raw.rpc_entities);
  let machineId = typeof raw.machine_id === "string" ? raw.machine_id.trim() : "";
  if (!machineId) {
    for (const ent of rpcEntities) {
      if (ent.startsWith("L_catlink_rpc:")) {
        const inferred = ent.slice("L_catlink_rpc:".length).trim();
        if (inferred) {
          machineId = inferred;
          break;
        }
      }
    }
  }
  return {
    peer_id: peerId,
    machine_id: machineId,
    role,
    rpc_entities: rpcEntities,
  };
}

export class CloudPresenceTracker {
  #selfPeerId;
  #selfMachineId;
  #selfRole;
  #selfRpcEntities;
  #nodePeers = new Map(); // nodeId -> Map<peerId, NormalizedPeer>
  #lastKnownRpcByPeer = new Map(); // peerId -> string[] (bounded cache for v3.1/v3.0 mixed rolling upgrade)
  #lastMachineMap = new Map(); // machineId -> Array<NormalizedPeer>

  constructor({
    selfPeerId = "",
    selfMachineId = "",
    selfRole = "machine",
    selfSubscribedEntities = [],
  } = {}) {
    this.#selfPeerId = String(selfPeerId || "").trim();
    this.#selfMachineId = String(selfMachineId || "").trim();
    this.#selfRole = String(selfRole || "machine").trim();
    this.#selfRpcEntities = extractRpcEntities(selfSubscribedEntities);
    this.#lastMachineMap = this.#computeMachineMap();
  }

  setSelfIdentity({ peerId, machineId, role, subscribedEntities } = {}) {
    if (typeof peerId === "string" && peerId.trim()) {
      this.#selfPeerId = peerId.trim();
    }
    if (typeof machineId === "string" && machineId.trim()) {
      this.#selfMachineId = machineId.trim();
    }
    if (typeof role === "string" && role.trim()) {
      this.#selfRole = role.trim();
    }
    if (Array.isArray(subscribedEntities)) {
      this.#selfRpcEntities = extractRpcEntities(subscribedEntities);
    }
    return this.#diffAndCommit(Date.now());
  }

  /**
   * Replaces the per-cloud snapshot for `nodeId` from `0x03 AUTH_OK.online_peers`.
   * Returns any `machine_presence` change events produced by the cross-cloud union diff.
   */
  seedNode(nodeId, onlinePeers, { replaceWhenEmpty = false, observedAtMs = Date.now() } = {}) {
    if (!nodeId) return [];
    if (!Array.isArray(onlinePeers) && !replaceWhenEmpty) {
      return [];
    }
    const bucket = new Map();
    if (Array.isArray(onlinePeers)) {
      for (const raw of onlinePeers) {
        const norm = normalizePeerRecord(raw);
        if (!norm) continue;
        bucket.set(norm.peer_id, norm);
        this.#rememberPeerRpc(norm.peer_id, norm.rpc_entities, Array.isArray(raw?.rpc_entities));
      }
    }
    this.#nodePeers.set(String(nodeId), bucket);
    return this.#diffAndCommit(observedAtMs);
  }

  #rememberPeerRpc(peerId, rpcEntities, explicitArray) {
    if (!peerId || !explicitArray) return;
    if (rpcEntities.length > 0) {
      this.#lastKnownRpcByPeer.set(peerId, [...rpcEntities]);
      if (this.#lastKnownRpcByPeer.size > 256) {
        const oldest = this.#lastKnownRpcByPeer.keys().next().value;
        if (oldest !== undefined) this.#lastKnownRpcByPeer.delete(oldest);
      }
    } else {
      this.#lastKnownRpcByPeer.delete(peerId);
    }
  }

  #lookupCrossCloudRpc(peerId) {
    const merged = new Set();
    for (const b of this.#nodePeers.values()) {
      const rec = b.get(peerId);
      if (rec?.rpc_entities?.length) {
        for (const ent of rec.rpc_entities) merged.add(ent);
      }
    }
    if (merged.size > 0) return [...merged].sort();
    const cached = this.#lastKnownRpcByPeer.get(peerId);
    return cached?.length ? [...cached] : [];
  }

  /**
   * Applies an incremental `0x08 PEER_PRESENCE` frame from a single cloud node.
   * Returns any `machine_presence` change events produced by the cross-cloud union diff.
   */
  applyPresence(nodeId, presence) {
    if (!nodeId || !presence || typeof presence !== "object") return [];
    const key = String(nodeId);
    let bucket = this.#nodePeers.get(key);
    if (!bucket) {
      bucket = new Map();
      this.#nodePeers.set(key, bucket);
    }
    const peerId = typeof presence.peer_id === "string" ? presence.peer_id.trim() : "";
    if (!peerId) return [];
    const observedAtMs = Number(presence.observed_at_ms) || Date.now();
    if (presence.online === false) {
      bucket.delete(peerId);
    } else if (presence.online === true) {
      const norm = normalizePeerRecord(presence);
      if (norm) {
        if (!norm.role && typeof presence.role !== "string") {
          for (const b of this.#nodePeers.values()) {
            const existing = b.get(peerId);
            if (existing?.role) {
              norm.role = existing.role;
              break;
            }
          }
        }
        const hasExplicitRpcArray = Array.isArray(presence.rpc_entities);
        if (hasExplicitRpcArray) {
          this.#rememberPeerRpc(peerId, norm.rpc_entities, true);
        } else if (norm.rpc_entities.length === 0) {
          // Legacy v3.0 server omits rpc_entities in 0x08 (v3.1+ always serializes an explicit array,
          // including `[]`). Reuse known rpc_entities across all cloud buckets so mixed v3.1/v3.0
          // rolling upgrades stay resilient to single-cloud flaps, and conservatively infer legacy
          // bridge peers (`P_<machine>_catlink_bridge`) while excluding external social `u_*:*` peers.
          const known = this.#lookupCrossCloudRpc(peerId);
          if (known.length > 0) {
            norm.rpc_entities = known;
          } else if (
            norm.machine_id &&
            !peerId.startsWith("u_") &&
            (peerId.endsWith("_catlink_bridge") || peerId.endsWith("_catlink_bridge_prelogon")) &&
            norm.role !== "owner_app" &&
            norm.role !== "mobile" &&
            norm.role !== "cloud_peer"
          ) {
            norm.rpc_entities = [`L_catlink_rpc:${norm.machine_id}`];
          }
        }
        bucket.set(peerId, norm);
      }
    } else {
      return [];
    }
    return this.#diffAndCommit(observedAtMs);
  }

  /**
   * Clears the snapshot for a disconnected/removed cloud node and emits offline events
   * only for machines no longer visible on any remaining connected cloud node.
   */
  clearNode(nodeId, { observedAtMs = Date.now() } = {}) {
    if (!nodeId) return [];
    if (!this.#nodePeers.delete(String(nodeId))) return [];
    return this.#diffAndCommit(observedAtMs);
  }

  clearAll({ observedAtMs = Date.now() } = {}) {
    if (this.#nodePeers.size === 0) return [];
    this.#nodePeers.clear();
    return this.#diffAndCommit(observedAtMs);
  }

  getSnapshot() {
    const machineMap = this.#lastMachineMap;
    const onlineMachines = [...machineMap.keys()].sort();
    const onlinePeers = [];
    for (const m of onlineMachines) {
      for (const p of machineMap.get(m) ?? []) {
        onlinePeers.push({
          peer_id: p.peer_id,
          machine_id: p.machine_id,
          role: p.role,
          rpc_entities: [...p.rpc_entities],
        });
      }
    }
    return {
      online_machines: onlineMachines,
      online_peers: onlinePeers,
    };
  }

  #computeMachineMap() {
    // Merge per peer_id across all clouds FIRST, then filter to RPC-capable machines so
    // complementary fields across mixed v3.1/v3.0 clouds never get dropped prematurely.
    const byPeer = new Map(); // peer_id -> { peer_id, machine_id, role, rpcSet }
    for (const bucket of this.#nodePeers.values()) {
      for (const rec of bucket.values()) {
        let agg = byPeer.get(rec.peer_id);
        if (!agg) {
          agg = {
            peer_id: rec.peer_id,
            machine_id: rec.machine_id,
            role: rec.role,
            rpcSet: new Set(),
          };
          byPeer.set(rec.peer_id, agg);
        } else {
          if (!agg.machine_id && rec.machine_id) agg.machine_id = rec.machine_id;
          if (!agg.role && rec.role) agg.role = rec.role;
        }
        for (const ent of rec.rpc_entities) {
          agg.rpcSet.add(ent);
        }
      }
    }

    // Group aggregated RPC-capable peers by machine_id
    const machineMap = new Map();
    for (const agg of byPeer.values()) {
      if (agg.rpcSet.size === 0 || !agg.machine_id) continue;
      const peerObj = {
        peer_id: agg.peer_id,
        machine_id: agg.machine_id,
        role: agg.role,
        rpc_entities: [...agg.rpcSet].sort(),
      };
      let list = machineMap.get(agg.machine_id);
      if (!list) {
        list = [];
        machineMap.set(agg.machine_id, list);
      }
      list.push(peerObj);
    }

    // Always include local machine if it serves RPC, without duplicating an already-present cloud entry.
    if (this.#selfMachineId && this.#selfRpcEntities.length > 0) {
      const existing = machineMap.get(this.#selfMachineId);
      if (!existing || existing.length === 0) {
        machineMap.set(this.#selfMachineId, [
          {
            peer_id: this.#selfPeerId || `P_${this.#selfMachineId}_catlink_bridge`,
            machine_id: this.#selfMachineId,
            role: this.#selfRole,
            rpc_entities: [...this.#selfRpcEntities],
          },
        ]);
      } else {
        // Merge any local rpc_entities strictly onto our matching self peer; NEVER fold into a sibling
        // peer (such as an outgoing `*_prelogon` rescue peer during Session 1 handoff).
        const target = existing.find((p) => p.peer_id === this.#selfPeerId);
        if (target) {
          const merged = new Set([...target.rpc_entities, ...this.#selfRpcEntities]);
          target.rpc_entities = [...merged].sort();
          if (!target.role && this.#selfRole) target.role = this.#selfRole;
        } else {
          existing.push({
            peer_id: this.#selfPeerId || `P_${this.#selfMachineId}_catlink_bridge`,
            machine_id: this.#selfMachineId,
            role: this.#selfRole,
            rpc_entities: [...this.#selfRpcEntities],
          });
        }
      }
    }

    for (const list of machineMap.values()) {
      list.sort((a, b) => a.peer_id.localeCompare(b.peer_id));
    }
    return machineMap;
  }

  #diffAndCommit(observedAtMs) {
    const prev = this.#lastMachineMap;
    const next = this.#computeMachineMap();
    this.#lastMachineMap = next;

    const onlineMachines = [...next.keys()].sort();
    const events = [];

    const serializePeers = (list) =>
      (list ?? []).map((p) => `${p.peer_id}|${p.role}|${p.rpc_entities.join(",")}`).join(";");

    for (const [machineId, peers] of next.entries()) {
      const prevPeers = prev.get(machineId);
      if (!prevPeers || serializePeers(prevPeers) !== serializePeers(peers)) {
        events.push({
          machine_id: machineId,
          online: true,
          peers: peers.map((p) => ({
            peer_id: p.peer_id,
            machine_id: p.machine_id,
            role: p.role,
            rpc_entities: [...p.rpc_entities],
          })),
          online_machines: [...onlineMachines],
          observed_at_ms: observedAtMs,
        });
      }
    }
    for (const machineId of prev.keys()) {
      if (!next.has(machineId)) {
        events.push({
          machine_id: machineId,
          online: false,
          peers: [],
          online_machines: [...onlineMachines],
          observed_at_ms: observedAtMs,
        });
      }
    }

    events.sort((a, b) => a.machine_id.localeCompare(b.machine_id));
    return events;
  }
}
