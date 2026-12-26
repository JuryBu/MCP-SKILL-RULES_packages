import crypto from "node:crypto";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import { extractWorkspaceLabel, normalizeMetadataHost, splitWorkspaceLabels } from "../catlink-metadata-bridge.mjs";
import {
  DEFAULT_DIR_CACHE_FRESH_MS,
  TRANSFER_ENTITY_ID,
  buildFriendlyFallbackTitle,
  cleanConversationTitle,
  looksLikeFriendlyFallbackTitle,
  looksLikeRawConversationId,
} from "./http-utils.mjs";

const PEER_DIR_WAIT_BUDGET_MS = 2_500;

function sourceKindRank(sk) {
  if (sk === "shared_contact") return 3;
  if (sk === "recent_live") return 2;
  return 1;
}

/**
 * Fused conversation & board directory service:
 * - Combines communication-core contacts/live hosts/bindings + local memory-store metadata + local SQLite summaries/prefs.
 * - Serves warm cached snapshots in <5ms while refreshing stale metadata asynchronously.
 * - Handles multi-dimension conversation search (`/api/v1/conversations/search`), board member title enrichment,
 *   and board `@mentions` normalization.
 */
export class CatLinkDirectoryService {
  #pool;
  #coreBridge;
  #metadataBridge;
  #ownerSyncEntity;
  #broadcastWs;
  #dirCacheFreshMs;
  #remoteReadyProvider;
  #peerSync;
  #socialService;
  #localDisplayName;
  #closed = false;
  #closeController = new AbortController();
  #cachedEnrichedDir = null;
  #cachedEnrichedDirAt = 0;
  #cachedEnrichedDirSig = "";
  #cachedEnrichedDirGen = 0;
  #dirBuildGen = 0;
  #cachedDirectDir = null;
  #cachedDirectDirAt = 0;
  #bgDirRefreshPromise = null;
  #bgDirRefreshDirty = false;
  #directoryServedCount = 0;

  constructor({
    pool,
    coreBridge = null,
    metadataBridge = null,
    ownerSyncEntity = null,
    broadcastWs,
    dirCacheFreshMs = DEFAULT_DIR_CACHE_FRESH_MS,
    remoteReadyProvider = null,
    peerSync = null,
    socialService = null,
    localDisplayName = "",
  }) {
    this.#pool = pool;
    this.#coreBridge = coreBridge ?? null;
    this.#metadataBridge = metadataBridge ?? null;
    this.#ownerSyncEntity = ownerSyncEntity ?? null;
    this.#broadcastWs = broadcastWs;
    this.#dirCacheFreshMs = Math.max(500, Number(dirCacheFreshMs) || DEFAULT_DIR_CACHE_FRESH_MS);
    this.#remoteReadyProvider = typeof remoteReadyProvider === "function" ? remoteReadyProvider : null;
    this.#peerSync = peerSync ?? null;
    this.#socialService = socialService ?? null;
    this.#localDisplayName = typeof localDisplayName === "string" ? localDisplayName.trim() : "";
  }

  setSocialService(socialService) {
    this.#socialService = socialService ?? null;
  }

  setPeerSync(peerSync) {
    this.#peerSync = peerSync ?? null;
  }

  resetForStart() {
    this.#closed = false;
    if (this.#closeController.signal.aborted) {
      this.#closeController = new AbortController();
    }
  }

  getCachedDirectory() {
    return this.#cachedEnrichedDir;
  }

  getKnownSurface(entityId, fallback = "desktop") {
    const convs = this.#cachedEnrichedDir?.conversations ?? [];
    const hit = convs.find((c) => c?.entity_id === entityId);
    if (hit && typeof hit.surface === "string" && hit.surface.trim()) {
      return hit.surface.trim();
    }
    return fallback;
  }

  #truncateLastMessagePreview(msg) {
    if (!msg || typeof msg !== "object") return msg ?? null;
    if (typeof msg.body !== "string" || msg.body.length <= 512) return msg;
    return { ...msg, body: `${msg.body.slice(0, 509)}...` };
  }

  #computeDirectorySignature(dir) {
    const convSig = (dir.conversations ?? [])
      .map(
        (c) =>
          `${c.entity_id}|${c.title}|${c.source_kind ?? ""}|${c.alias ?? ""}|${c.group ?? ""}|${c.workspace ?? ""}|${c.online ? 1 : 0}|${c.running ? 1 : 0}`
      )
      .join(";");
    const boardSig = (dir.boards ?? [])
      .map((b) => `${b.entity_id}|${b.title}|${b.latest_floor ?? 0}|${b.member_count ?? 0}|${b.members?.length ?? 0}`)
      .join(";");
    const wsSig = (dir.workspaces ?? []).join(",");
    return crypto.createHash("sha256").update(`${convSig}\n${boardSig}\n${wsSig}`, "utf8").digest("hex").slice(0, 24);
  }

  enrichBoardMemberList(rawMembers, convById = null) {
    if (!Array.isArray(rawMembers)) return [];
    const lookupMap =
      convById ?? new Map((this.#cachedEnrichedDir?.conversations ?? []).map((c) => [c.entity_id, c]));
    return rawMembers.map((m) => {
      const entityId =
        m.entity_id ||
        (m.machine_id && m.host && m.conversation_id ? `conv:${m.machine_id}:${m.host}:${m.conversation_id}` : "");
      const knownConv = entityId ? lookupMap.get(entityId) : null;
      const isLocal = !m.machine_id || m.machine_id === this.#pool.machineId;
      const meta = isLocal && m.conversation_id ? this.#metadataBridge?.lookup(m.host, m.conversation_id) ?? null : null;
      let resolvedTitle = cleanConversationTitle(m.title || m.display_name || "");
      if (looksLikeRawConversationId(resolvedTitle, m.conversation_id)) {
        if (knownConv?.title && !looksLikeRawConversationId(knownConv.title, m.conversation_id)) {
          resolvedTitle = knownConv.title;
        } else if (meta?.title && !looksLikeRawConversationId(meta.title, m.conversation_id)) {
          resolvedTitle = cleanConversationTitle(meta.title);
        } else if (m.conversation_id) {
          resolvedTitle = buildFriendlyFallbackTitle({
            host: m.host,
            workspaceLabel: knownConv?.workspace_label ?? meta?.workspace_label ?? null,
            conversationId: m.conversation_id,
          });
        }
      }
      return {
        ...m,
        member_id: m.member_id || entityId || m.member_key || resolvedTitle,
        entity_id: entityId || m.entity_id,
        alias:
          m.alias && !looksLikeRawConversationId(m.alias, m.conversation_id)
            ? m.alias
            : resolvedTitle || m.title || "成员",
        title: resolvedTitle || m.title || "成员",
        display_name: resolvedTitle || m.display_name || m.title || "成员",
        workspace: knownConv?.workspace ?? meta?.workspace_label ?? m.workspace ?? undefined,
        online: knownConv?.online ?? (knownConv?.running ? true : m.online),
      };
    });
  }

  /**
   * Resolves raw board post `author_key` JSON tuples (e.g. `["development","antigravity","desktop","<uuid>"]`)
   * into human-readable conversation titles / member aliases using cached board members & directory metadata.
   */
  async enrichBoardPosts(posts, { machineId = "", boardId = "" } = {}) {
    if (!Array.isArray(posts) || posts.length === 0) return [];
    const resolvedMachine = machineId || this.#pool.machineId;
    let cachedMembers = boardId ? this.#coreBridge?.getCachedBoardMembers?.(resolvedMachine, boardId) ?? null : null;
    if (!cachedMembers && boardId && this.#coreBridge?.queryBoardMembers && !this.#closed) {
      const queried = await this.#coreBridge
        .queryBoardMembers({ machineId: resolvedMachine, boardId, forceRefresh: false, signal: this.#closeController.signal })
        .catch(() => null);
      if (Array.isArray(queried?.members)) cachedMembers = queried.members;
    }
    const convById = new Map((this.#cachedEnrichedDir?.conversations ?? []).map((c) => [c.entity_id, c]));
    const enrichedMembers = Array.isArray(cachedMembers) ? this.enrichBoardMemberList(cachedMembers, convById) : [];
    const memberByKey = new Map();
    const memberByEntity = new Map();
    for (const m of enrichedMembers) {
      if (m.member_key) memberByKey.set(m.member_key, m);
      if (m.entity_id) memberByEntity.set(m.entity_id, m);
    }

    const parseRawKey = (rawKey, authorObj) => {
      if (authorObj && typeof authorObj === "object" && authorObj.conversation_id) {
        return {
          machine_id: String(authorObj.machine_id || resolvedMachine),
          host: String(authorObj.host || ""),
          surface: String(authorObj.surface || "desktop"),
          conversation_id: String(authorObj.conversation_id || ""),
        };
      }
      if (typeof rawKey === "string" && rawKey.trim().startsWith("[")) {
        try {
          const arr = JSON.parse(rawKey);
          if (Array.isArray(arr) && arr.length >= 4) {
            return {
              machine_id: String(arr[0] || resolvedMachine),
              host: String(arr[1] || ""),
              surface: String(arr[2] || "desktop"),
              conversation_id: String(arr[3] || ""),
            };
          }
        } catch {}
      }
      return null;
    };

    const looksUnresolvedAuthor = (label, rawKey, convId) => {
      const s = String(label ?? "").trim();
      if (!s) return true;
      if (rawKey && s === rawKey) return true;
      if (s.startsWith("[") && s.endsWith("]")) return true;
      if (convId && looksLikeRawConversationId(s, convId)) return true;
      return false;
    };

    return posts.map((p) => {
      if (!p || typeof p !== "object") return p;
      const rawKey = typeof p.author_key === "string" ? p.author_key : "";
      const parsed = parseRawKey(rawKey, p.author);
      const authorEntityId =
        parsed?.machine_id && parsed?.host && parsed?.conversation_id
          ? `conv:${parsed.machine_id}:${parsed.host}:${parsed.conversation_id}`
          : "";
      const memberHit = (rawKey && memberByKey.get(rawKey)) || (authorEntityId && memberByEntity.get(authorEntityId)) || null;
      const convHit = authorEntityId ? convById.get(authorEntityId) ?? null : null;
      const isLocal = !parsed?.machine_id || parsed.machine_id === this.#pool.machineId;
      const metaHit =
        isLocal && parsed?.host && parsed?.conversation_id
          ? this.#metadataBridge?.lookup?.(parsed.host, parsed.conversation_id) ?? null
          : null;

      let resolvedTitle = cleanConversationTitle(p.author_title || p.author_display || "");
      if (looksUnresolvedAuthor(resolvedTitle, rawKey, parsed?.conversation_id)) {
        if (parsed?.conversation_id === "owner-catlink" || parsed?.host === "catlink") {
          resolvedTitle = "主人";
        } else if (memberHit?.title && !looksUnresolvedAuthor(memberHit.title, rawKey, parsed?.conversation_id)) {
          resolvedTitle = memberHit.title;
        } else if (convHit?.title && !looksUnresolvedAuthor(convHit.title, rawKey, parsed?.conversation_id)) {
          resolvedTitle = convHit.title;
        } else if (metaHit?.title && !looksUnresolvedAuthor(metaHit.title, rawKey, parsed?.conversation_id)) {
          resolvedTitle = cleanConversationTitle(metaHit.title);
        } else if (parsed?.conversation_id) {
          resolvedTitle = buildFriendlyFallbackTitle({
            host: parsed.host,
            workspaceLabel: convHit?.workspace_label ?? metaHit?.workspace_label ?? null,
            conversationId: parsed.conversation_id,
          });
        }
      }

      const finalTitle = resolvedTitle || p.author_title || "成员";
      return {
        ...p,
        author_title: finalTitle,
        author_display: finalTitle,
        ...(authorEntityId ? { author_entity_id: authorEntityId } : {}),
        ...(parsed?.host && !p.author_host ? { author_host: parsed.host } : {}),
        ...(parsed?.machine_id && !p.author_machine ? { author_machine: parsed.machine_id } : {}),
      };
    });
  }

  async normalizeBoardMentions({ machineId, boardId, mentions }) {
    if (!Array.isArray(mentions) || mentions.length === 0) return [];
    let boardMembers = this.#coreBridge?.getCachedBoardMembers?.(machineId, boardId) ?? null;
    if (!boardMembers && this.#coreBridge?.queryBoardMembers) {
      const queried = await this.#coreBridge
        .queryBoardMembers({ machineId, boardId, forceRefresh: false, signal: this.#closeController.signal })
        .catch(() => null);
      boardMembers = queried?.members ?? null;
    }
    const enrichedMembers = Array.isArray(boardMembers) ? this.enrichBoardMemberList(boardMembers) : [];

    const out = [];
    const seenKeys = new Set();
    const pushUnique = (val) => {
      const k = typeof val === "string" ? val : JSON.stringify(val);
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      out.push(val);
    };
    for (const rawItem of mentions) {
      if (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)) {
        pushUnique(rawItem);
        continue;
      }
      if (typeof rawItem !== "string") continue;
      const trimmed = rawItem.trim().replace(/^@+/, "").trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (lower === "all" || trimmed === "全体成员" || trimmed === "所有人") {
        for (const m of enrichedMembers) {
          if (m?.member_key && !m.member_key.includes('"owner-catlink"')) {
            pushUnique(m.member_key);
          }
        }
        continue;
      }
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        pushUnique(trimmed);
        continue;
      }
      if (/^[^/\s]+\/[^/\s]+\/[^/\s]+(?:\/[^/\s]+)?$/.test(trimmed)) {
        pushUnique(trimmed);
        continue;
      }

      const matched = enrichedMembers.find(
        (m) =>
          (m.member_key && m.member_key === trimmed) ||
          (m.entity_id && m.entity_id.toLowerCase() === lower) ||
          (m.member_id && m.member_id.toLowerCase() === lower) ||
          (m.title && m.title.toLowerCase() === lower) ||
          (m.display_name && m.display_name.toLowerCase() === lower) ||
          (m.alias && m.alias.toLowerCase() === lower)
      );
      if (matched?.member_key) {
        pushUnique(matched.member_key);
        continue;
      }
      if (trimmed.startsWith("conv:")) {
        const parts = trimmed.split(":");
        if (parts.length >= 4) {
          pushUnique(`${parts[1]}/${parts[2]}/${parts.slice(3).join(":")}`);
          continue;
        }
      }
      pushUnique({ contact: trimmed });
    }
    return out;
  }

  #sanitizeSummaries(rawSummaries, convById, boardById = null) {
    return rawSummaries.map((s) => {
      const enrichedConv = convById.get(s.entity_id);
      if (enrichedConv) {
        return {
          ...s,
          title: enrichedConv.title,
          workspace: enrichedConv.workspace,
          machine_id: enrichedConv.machine_id,
          host: enrichedConv.host,
        };
      }
      if (s.entity_id === "owner:inbox") return { ...s, title: "主人通知收件箱" };
      if (s.entity_id === TRANSFER_ENTITY_ID) return { ...s, title: "文件传输助手" };
      if (typeof s.entity_id === "string" && s.entity_id.startsWith("conv:")) {
        const parts = s.entity_id.split(":");
        const mId = parts[1] || this.#pool.machineId;
        const hName = parts[2] || "antigravity";
        const cId = parts.slice(3).join(":");
        const persisted = this.#peerSync?.getPersistedPeerEntityMeta?.(s.entity_id) ?? null;
        const persistedAlias =
          persisted?.alias && !looksLikeRawConversationId(persisted.alias, cId) ? cleanConversationTitle(persisted.alias) : null;
        const persistedTitle =
          persisted?.title && !looksLikeFriendlyFallbackTitle(persisted.title, cId) ? cleanConversationTitle(persisted.title) : null;
        const persistedWs = persisted?.workspace_label || persisted?.workspace || null;
        const rawSender = s.last_message?.sender_display?.title;
        const senderTitle =
          rawSender && rawSender !== "主人" && !looksLikeRawConversationId(rawSender, cId)
            ? cleanConversationTitle(rawSender)
            : null;
        const friendly =
          persistedAlias ||
          persistedTitle ||
          senderTitle ||
          buildFriendlyFallbackTitle({ host: hName, workspaceLabel: persistedWs, conversationId: cId });
        return {
          ...s,
          title: friendly,
          machine_id: mId,
          host: hName,
          conversation_id: cId,
          ...(persistedWs ? { workspace: persistedWs, workspace_label: persistedWs } : {}),
          ...(Array.isArray(persisted?.related_workspaces) && persisted.related_workspaces.length > 0
            ? { related_workspaces: persisted.related_workspaces }
            : {}),
        };
      }
      if (typeof s.entity_id === "string" && s.entity_id.startsWith("board:")) {
        const parts = s.entity_id.split(":");
        const mId = parts[1] || this.#pool.machineId;
        const bId = parts.slice(2).join(":");
        const liveBoard = boardById?.get?.(s.entity_id) ?? null;
        const persisted = this.#peerSync?.getPersistedPeerEntityMeta?.(s.entity_id) ?? null;
        const boardTitle = liveBoard?.title || persisted?.title || null;
        if (boardTitle) {
          return { ...s, title: boardTitle, machine_id: s.machine_id || mId, board_id: s.board_id || bId };
        }
      }
      return s;
    });
  }

  #selectFairRecent(conversations) {
    const recentAll = conversations.filter((c) => c.source_kind === "recent_live");
    const byMachine = new Map();
    for (const c of recentAll) {
      const m = c.machine_id || this.#pool.machineId;
      let bucket = byMachine.get(m);
      if (!bucket) {
        bucket = [];
        byMachine.set(m, bucket);
      }
      if (bucket.length < 20) bucket.push(c);
    }
    return [...byMachine.values()]
      .flat()
      .sort((a, b) => (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0))
      .slice(0, 50);
  }

  async buildEnrichedDirectory({ forceRefresh = false, directOnly = false } = {}) {
    const buildGen = directOnly ? 0 : ++this.#dirBuildGen;
    const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const rawSummaries = this.#pool.listEntitySummaries({ ownerEntity });
    const summaryById = new Map(rawSummaries.map((s) => [s.entity_id, s]));
    const prefs = this.#pool.listConversationPrefs();
    const prefById = new Map(prefs.map((p) => [p.entity_id, p]));

    const prevFallbackDir = directOnly ? this.#cachedDirectDir : this.#cachedEnrichedDir;
    let coreDir = { conversations: [], boards: [] };
    let coreDirDegraded = false;
    if (this.#coreBridge) {
      try {
        const fetched = await this.#coreBridge.getDirectory({ forceRefresh });
        if (fetched && typeof fetched === "object") {
          coreDir = {
            conversations: Array.isArray(fetched.conversations) ? fetched.conversations : [],
            boards: Array.isArray(fetched.boards) ? fetched.boards : [],
          };
          if (fetched.stale === true || (Array.isArray(fetched.partial_failures) && fetched.partial_failures.length > 0)) {
            coreDirDegraded = true;
          }
        } else {
          coreDirDegraded = true;
        }
      } catch {
        coreDirDegraded = true;
      }
      if (coreDirDegraded && prevFallbackDir && coreDir.conversations.length === 0 && coreDir.boards.length === 0) {
        const localM = this.#pool.machineId;
        coreDir = {
          conversations: (prevFallbackDir.conversations ?? []).filter(
            (c) => !c?.machine_id || c.machine_id === localM
          ),
          boards: (prevFallbackDir.boards ?? []).filter(
            (b) => !(b?.machine_id || b?.host_machine_id) || (b.machine_id || b.host_machine_id) === localM
          ),
        };
      }
    }

    if (this.#metadataBridge) {
      const cached = this.#metadataBridge.getCachedEntries();
      const shouldWaitCold = (cached.length === 0 && !this.#metadataBridge.isInCooldown()) || forceRefresh;
      if (shouldWaitCold) {
        let timer = null;
        try {
          await Promise.race([
            this.#metadataBridge.refresh({ force: forceRefresh }).catch(() => {}),
            new Promise((r) => {
              timer = setTimeout(r, cached.length === 0 ? 1_200 : 400);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    }

    // Aggregate peer Bridges' directories when not serving a direct_only=1 peer query
    if (!directOnly && this.#peerSync?.refreshAllPeerDirectories && this.#peerSync.hasOnlinePeers?.()) {
      const cachedPeerDirs = this.#peerSync.getCachedPeerDirectories();
      const shouldWaitPeers = forceRefresh || cachedPeerDirs.length === 0;
      if (shouldWaitPeers) {
        let timer = null;
        try {
          await Promise.race([
            this.#peerSync.refreshAllPeerDirectories({ force: forceRefresh }).catch(() => {}),
            new Promise((r) => {
              timer = setTimeout(r, PEER_DIR_WAIT_BUDGET_MS);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else if (this.#peerSync.hasStaleOnlinePeerDirectories?.()) {
        void this.#peerSync.refreshAllPeerDirectories({ force: false }).catch(() => {});
      }
    }

    const convById = new Map();
    const enrichConv = (item) => {
      const sum = summaryById.get(item.entity_id);
      const pref = prefById.get(item.entity_id);
      const isLocalMachine = !item.machine_id || item.machine_id === this.#pool.machineId;
      const meta = isLocalMachine ? this.#metadataBridge?.lookup(item.host, item.conversation_id) ?? null : null;

      const persistedPeerMeta =
        !directOnly && item.machine_id && item.machine_id !== this.#pool.machineId
          ? this.#peerSync?.getPersistedPeerEntityMeta?.(item.entity_id) ?? null
          : null;
      const rawWs = item.workspace || meta?.workspace || persistedPeerMeta?.workspace || null;
      const splitFromRaw = splitWorkspaceLabels(rawWs);
      const wsLabel =
        (item.workspace_label ? extractWorkspaceLabel(item.workspace_label) : null) ||
        (meta?.workspace_label ? extractWorkspaceLabel(meta.workspace_label) : null) ||
        (persistedPeerMeta?.workspace_label ? extractWorkspaceLabel(persistedPeerMeta.workspace_label) : null) ||
        splitFromRaw[0] ||
        null;

      const sumSenderTitle =
        sum?.last_message?.sender_display?.title &&
        sum.last_message.sender_display.title !== "主人" &&
        !looksLikeRawConversationId(sum.last_message.sender_display.title, item.conversation_id)
          ? cleanConversationTitle(sum.last_message.sender_display.title)
          : null;

      const metaTitle = meta?.title ? cleanConversationTitle(meta.title) : "";
      const itemTitle = item.title ? cleanConversationTitle(item.title) : "";
      const itemAlias = item.alias ? cleanConversationTitle(item.alias) : "";
      const persistedAlias = persistedPeerMeta?.alias ? cleanConversationTitle(persistedPeerMeta.alias) : "";
      const persistedTitle = persistedPeerMeta?.title ? cleanConversationTitle(persistedPeerMeta.title) : "";

      const itemTitleIsReal = Boolean(itemTitle && !looksLikeFriendlyFallbackTitle(itemTitle, item.conversation_id));
      let resolvedTitle =
        itemAlias && !looksLikeRawConversationId(itemAlias, item.conversation_id) ? itemAlias : null;
      if (!resolvedTitle && metaTitle && !looksLikeRawConversationId(metaTitle, item.conversation_id)) {
        resolvedTitle = metaTitle;
      }
      if (!resolvedTitle && itemTitleIsReal) {
        resolvedTitle = itemTitle;
      }
      if (!resolvedTitle && persistedAlias && !looksLikeRawConversationId(persistedAlias, item.conversation_id)) {
        resolvedTitle = persistedAlias;
      }
      if (!resolvedTitle && persistedTitle && !looksLikeFriendlyFallbackTitle(persistedTitle, item.conversation_id)) {
        resolvedTitle = persistedTitle;
      }
      if (!resolvedTitle && sumSenderTitle && !looksLikeFriendlyFallbackTitle(sumSenderTitle, item.conversation_id)) {
        resolvedTitle = sumSenderTitle;
      }
      if (!resolvedTitle && itemTitle && !looksLikeRawConversationId(itemTitle, item.conversation_id)) {
        resolvedTitle = itemTitle;
      }
      if (!resolvedTitle && sumSenderTitle) resolvedTitle = sumSenderTitle;
      if (!resolvedTitle) {
        resolvedTitle = buildFriendlyFallbackTitle({
          host: item.host,
          workspaceLabel: wsLabel,
          conversationId: item.conversation_id,
        });
      }

      const lastActivityMs =
        Math.max(
          Number(item.last_active_at || item.last_activity_ms || 0),
          Number(meta?.last_active_at || 0),
          Number(sum?.last_created_at_ms || 0)
        ) || null;
      const srcKind = item.source_kind || item.source || (meta ? "recent_live" : "binding");
      const { related_workspaces: rawRelated, ...safeItem } = item;
      const combinedRelated = [
        ...splitFromRaw.slice(1),
        ...(Array.isArray(rawRelated) ? rawRelated : []),
        ...(Array.isArray(meta?.related_workspaces) ? meta.related_workspaces : []),
        ...(Array.isArray(persistedPeerMeta?.related_workspaces) ? persistedPeerMeta.related_workspaces : []),
      ];
      const relatedLabels = [...new Set(combinedRelated.flatMap((w) => splitWorkspaceLabels(w)).filter((w) => w && w !== wsLabel))];

      return {
        ...safeItem,
        title: resolvedTitle,
        workspace: wsLabel || null,
        workspace_label: wsLabel || null,
        ...(relatedLabels.length > 0 ? { related_workspaces: relatedLabels } : {}),
        last_active_at: lastActivityMs,
        last_activity_ms: lastActivityMs,
        source: srcKind,
        source_kind: srcKind,
        unread_count: sum?.unread_count ?? item.unread_count ?? 0,
        read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
        muted: pref?.muted ?? sum?.muted ?? false,
        pinned: pref?.pinned ?? sum?.pinned ?? false,
        last_message: this.#truncateLastMessagePreview(sum?.last_message ?? null),
      };
    };

    for (const c of coreDir.conversations) {
      if (directOnly && c?.machine_id && c.machine_id !== this.#pool.machineId) continue;
      const enriched = enrichConv(c);
      convById.set(enriched.entity_id, enriched);
    }

    if (this.#metadataBridge) {
      const metaEntries = [...this.#metadataBridge.getCachedEntries()].sort(
        (a, b) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0)
      );
      let added = 0;
      for (const m of metaEntries) {
        if (convById.has(m.entity_id)) continue;
        if (added >= 80) break;
        convById.set(m.entity_id, enrichConv({ ...m, kind: "conversation", source: "recent_live" }));
        added += 1;
      }
    }

    const peerDirs = !directOnly && this.#peerSync?.getCachedPeerDirectories ? this.#peerSync.getCachedPeerDirectories() : [];
    for (const pDir of peerDirs) {
      if (!pDir || pDir.machine_id === this.#pool.machineId) continue;
      for (const rc of pDir.conversations ?? []) {
        if (!rc?.entity_id) continue;
        const remoteEnriched = enrichConv({ ...rc, machine_id: pDir.machine_id });
        const prev = convById.get(remoteEnriched.entity_id);
        if (!prev) {
          convById.set(remoteEnriched.entity_id, remoteEnriched);
          continue;
        }
        const prevFallback = looksLikeFriendlyFallbackTitle(prev.title, prev.conversation_id);
        const remoteFallback = looksLikeFriendlyFallbackTitle(remoteEnriched.title, remoteEnriched.conversation_id);
        const prevHasRealAlias = Boolean(prev.alias && !looksLikeFriendlyFallbackTitle(prev.alias, prev.conversation_id));
        const remoteHasRealAlias = Boolean(
          remoteEnriched.alias && !looksLikeFriendlyFallbackTitle(remoteEnriched.alias, remoteEnriched.conversation_id)
        );
        let bestTitle = prev.title;
        if (prevHasRealAlias) {
          bestTitle = prev.title;
        } else if (remoteHasRealAlias) {
          bestTitle = remoteEnriched.title;
        } else if (!remoteFallback && (prevFallback || prev.source_kind === "binding" || pDir.machine_id === remoteEnriched.machine_id)) {
          // Prefer authoritative host machine's real title over stale local caches/fallback titles
          bestTitle = remoteEnriched.title;
        }
        const bestSourceKind =
          sourceKindRank(remoteEnriched.source_kind) > sourceKindRank(prev.source_kind)
            ? remoteEnriched.source_kind
            : prev.source_kind;
        const bestWs = prev.workspace || remoteEnriched.workspace || null;
        const combinedRelated = [
          ...(Array.isArray(prev.related_workspaces) ? prev.related_workspaces : []),
          ...(Array.isArray(remoteEnriched.related_workspaces) ? remoteEnriched.related_workspaces : []),
          ...(prev.workspace && remoteEnriched.workspace && prev.workspace !== remoteEnriched.workspace
            ? [remoteEnriched.workspace]
            : []),
        ];
        const relatedLabels = [...new Set(combinedRelated.filter((w) => w && w !== bestWs))];
        const lastActivityMs =
          Math.max(Number(prev.last_activity_ms || 0), Number(remoteEnriched.last_activity_ms || 0)) || null;
        convById.set(remoteEnriched.entity_id, {
          ...prev,
          title: bestTitle,
          surface: remoteEnriched.surface || prev.surface,
          alias: prev.alias || remoteEnriched.alias || null,
          note: prev.note || remoteEnriched.note || null,
          group: prev.group || remoteEnriched.group || null,
          workspace: bestWs,
          workspace_label: bestWs,
          ...(relatedLabels.length > 0 ? { related_workspaces: relatedLabels } : {}),
          source: bestSourceKind,
          source_kind: bestSourceKind,
          online: remoteEnriched.online ?? prev.online,
          running: remoteEnriched.running ?? prev.running,
          last_active_at: lastActivityMs,
          last_activity_ms: lastActivityMs,
        });
      }
    }

    const conversations = [...convById.values()].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0);
    });

    const boardById = new Map();
    for (const item of coreDir.boards) {
      const itemMachine = item.machine_id || item.host_machine_id || this.#pool.machineId;
      if (directOnly && itemMachine !== this.#pool.machineId) continue;
      const sum = summaryById.get(item.entity_id);
      const pref = prefById.get(item.entity_id);
      const lastActivityMs = Math.max(Number(item.last_active_at || 0), Number(sum?.last_created_at_ms || 0)) || null;
      const rawMembers = this.#coreBridge?.getCachedBoardMembers?.(item.machine_id, item.board_id) ?? null;
      const enrichedMembers = Array.isArray(rawMembers) ? this.enrichBoardMemberList(rawMembers, convById) : undefined;
      const realMemberCount = Math.max(Number(item.member_count ?? 0), enrichedMembers?.length ?? 0);
      boardById.set(item.entity_id, {
        ...item,
        source: "board",
        source_kind: "board",
        member_count: realMemberCount,
        last_active_at: lastActivityMs,
        last_activity_ms: lastActivityMs,
        unread_count: Math.max(Number(item.unread_count ?? 0), Number(sum?.unread_count ?? 0)),
        read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
        muted: pref?.muted ?? sum?.muted ?? false,
        pinned: pref?.pinned ?? sum?.pinned ?? false,
        last_message: sum?.last_message ?? null,
        ...(enrichedMembers ? { members: enrichedMembers } : {}),
      });
    }
    for (const pDir of peerDirs) {
      if (!pDir || pDir.machine_id === this.#pool.machineId) continue;
      for (const rb of pDir.boards ?? []) {
        if (!rb?.entity_id) continue;
        const rbMachine = rb.machine_id || rb.host_machine_id || pDir.machine_id;
        if (rbMachine !== pDir.machine_id) continue;
        const existing = boardById.get(rb.entity_id);
        if (existing) {
          const nextFloor = Math.max(Number(existing.latest_floor ?? 0), Number(rb.latest_floor ?? rb.last_seq ?? 0));
          const mergedMembers =
            (!existing.members || existing.members.length === 0) && Array.isArray(rb.members) && rb.members.length > 0
              ? this.enrichBoardMemberList(rb.members, convById)
              : existing.members;
          const nextMembersCount = Math.max(
            Number(existing.member_count ?? 0),
            Number(rb.member_count ?? 0),
            mergedMembers?.length ?? 0
          );
          const nextActivity =
            Math.max(Number(existing.last_activity_ms ?? 0), Number(rb.last_activity_ms ?? rb.last_active_at ?? 0)) || null;
          const nextTitle =
            existing.title === existing.board_id && rb.title ? rb.title : existing.title;
          boardById.set(rb.entity_id, {
            ...existing,
            title: nextTitle,
            latest_floor: nextFloor,
            last_seq: nextFloor,
            member_count: nextMembersCount,
            last_active_at: nextActivity,
            last_activity_ms: nextActivity,
            ...(mergedMembers ? { members: mergedMembers } : {}),
          });
          continue;
        }
        const sum = summaryById.get(rb.entity_id);
        const pref = prefById.get(rb.entity_id);
        const lastActivityMs =
          Math.max(Number(rb.last_activity_ms || rb.last_active_at || 0), Number(sum?.last_created_at_ms || 0)) || null;
        const enrichedMembers = Array.isArray(rb.members) ? this.enrichBoardMemberList(rb.members, convById) : undefined;
        boardById.set(rb.entity_id, {
          ...rb,
          source: "board",
          source_kind: "board",
          member_count: Math.max(Number(rb.member_count ?? 0), enrichedMembers?.length ?? 0),
          last_active_at: lastActivityMs,
          last_activity_ms: lastActivityMs,
          unread_count: Math.max(Number(rb.unread_count ?? 0), Number(sum?.unread_count ?? 0)),
          read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
          muted: pref?.muted ?? sum?.muted ?? false,
          pinned: pref?.pinned ?? sum?.pinned ?? false,
          last_message: this.#truncateLastMessagePreview(sum?.last_message ?? null),
          ...(enrichedMembers ? { members: enrichedMembers } : {}),
        });
      }
    }
    const boards = [...boardById.values()];

    const summaries = this.#sanitizeSummaries(rawSummaries, convById, boardById).map((s) => ({
      ...s,
      last_message: this.#truncateLastMessagePreview(s.last_message),
    }));
    const workspaceCounts = new Map();
    const bumpWs = (ws) => {
      if (!ws) return;
      workspaceCounts.set(ws, (workspaceCounts.get(ws) ?? 0) + 1);
    };
    for (const c of conversations) {
      bumpWs(c.workspace);
      if (Array.isArray(c.related_workspaces)) {
        for (const rw of c.related_workspaces) bumpWs(rw);
      }
    }
    const workspaces = [...workspaceCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([ws]) => ws);

    const recent = this.#selectFairRecent(conversations);
    const built = { ownerEntity, summaries, summaryById, prefById, conversations, recent, boards, workspaces };

    if (!this.#closed) {
      // When coreBridge suffered a transient/partial failure, shorten cache freshness timestamp
      // so the next poll retries promptly while keeping complete non-flashing cached items intact.
      const nextCacheAt = coreDirDegraded
        ? Math.max(0, Date.now() - Math.max(0, this.#dirCacheFreshMs - 2_000))
        : Date.now();
      if (directOnly) {
        this.#cachedDirectDir = { ownerEntity, conversations, recent, boards, workspaces };
        this.#cachedDirectDirAt = nextCacheAt;
      } else if (buildGen >= this.#cachedEnrichedDirGen) {
        const nextSig = this.#computeDirectorySignature(built);
        this.#cachedEnrichedDir = { ownerEntity, conversations, recent, boards, workspaces };
        this.#cachedEnrichedDirAt = nextCacheAt;
        this.#cachedEnrichedDirSig = nextSig;
        this.#cachedEnrichedDirGen = buildGen;
      }
    }

    return built;
  }

  overlayFreshSummaries(cachedDir) {
    const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const rawSummaries = this.#pool.listEntitySummaries({ ownerEntity });
    const summaryById = new Map(rawSummaries.map((s) => [s.entity_id, s]));
    const prefs = this.#pool.listConversationPrefs();
    const prefById = new Map(prefs.map((p) => [p.entity_id, p]));

    const convById = new Map();
    const conversations = cachedDir.conversations
      .map((c) => {
        const sum = summaryById.get(c.entity_id);
        const pref = prefById.get(c.entity_id);
        const lastActivityMs = Math.max(Number(c.last_activity_ms || 0), Number(sum?.last_created_at_ms || 0)) || null;
        const merged = {
          ...c,
          last_active_at: lastActivityMs,
          last_activity_ms: lastActivityMs,
          unread_count: sum?.unread_count ?? 0,
          read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
          muted: pref?.muted ?? sum?.muted ?? false,
          pinned: pref?.pinned ?? sum?.pinned ?? false,
          last_message: this.#truncateLastMessagePreview(sum?.last_message ?? c.last_message ?? null),
        };
        convById.set(merged.entity_id, merged);
        return merged;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0);
      });

    const boards = cachedDir.boards.map((b) => {
      const sum = summaryById.get(b.entity_id);
      const pref = prefById.get(b.entity_id);
      const cachedMembers = this.#coreBridge?.getCachedBoardMembers?.(b.machine_id, b.board_id) ?? null;
      const members = Array.isArray(cachedMembers) ? this.enrichBoardMemberList(cachedMembers, convById) : b.members;
      const lastActivityMs = Math.max(Number(b.last_activity_ms || 0), Number(sum?.last_created_at_ms || 0)) || null;
      return {
        ...b,
        member_count: Math.max(Number(b.member_count ?? 0), Array.isArray(members) ? members.length : 0),
        last_active_at: lastActivityMs,
        last_activity_ms: lastActivityMs,
        unread_count: Math.max(Number(b.unread_count ?? 0), Number(sum?.unread_count ?? 0)),
        read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
        muted: pref?.muted ?? sum?.muted ?? false,
        pinned: pref?.pinned ?? sum?.pinned ?? false,
        last_message: sum?.last_message ?? b.last_message ?? null,
        ...(members ? { members } : {}),
      };
    });

    const boardById = new Map(boards.map((b) => [b.entity_id, b]));
    const summaries = this.#sanitizeSummaries(rawSummaries, convById, boardById).map((s) => ({
      ...s,
      last_message: this.#truncateLastMessagePreview(s.last_message),
    }));
    const recent = this.#selectFairRecent(conversations);
    return { ownerEntity, summaries, summaryById, prefById, conversations, recent, boards, workspaces: cachedDir.workspaces };
  }

  refreshInBackground() {
    if (this.#closed) return Promise.resolve();
    if (this.#bgDirRefreshPromise) {
      this.#bgDirRefreshDirty = true;
      return this.#bgDirRefreshPromise;
    }
    this.#bgDirRefreshDirty = false;
    const prevSig = this.#cachedEnrichedDirSig;
    const task = (async () => {
      try {
        const built = await this.buildEnrichedDirectory({ forceRefresh: false, directOnly: false });
        const buildGen = this.#cachedEnrichedDirGen;
        const localWarmBoards = (built.boards ?? []).filter((b) => !b.machine_id || b.machine_id === this.#pool.machineId);
        if (this.#coreBridge?.queryBoardMembers && localWarmBoards.length > 0 && !this.#closed) {
          const toWarm = localWarmBoards.slice(0, 8);
          await Promise.allSettled(
            toWarm.map((b) =>
              this.#coreBridge
                .queryBoardMembers({
                  machineId: b.machine_id,
                  boardId: b.board_id,
                  forceRefresh: false,
                  signal: this.#closeController.signal,
                })
                .catch(() => null)
            )
          );
          if (!this.#closed && this.#cachedEnrichedDir && this.#cachedEnrichedDirGen === buildGen) {
            const convById = new Map(this.#cachedEnrichedDir.conversations.map((c) => [c.entity_id, c]));
            const nextBoards = this.#cachedEnrichedDir.boards.map((b) => {
              const cachedMembers = this.#coreBridge.getCachedBoardMembers(b.machine_id, b.board_id);
              if (!cachedMembers) return b;
              const enriched = this.enrichBoardMemberList(cachedMembers, convById);
              return {
                ...b,
                members: enriched,
                member_count: Math.max(Number(b.member_count ?? 0), enriched.length),
              };
            });
            const updatedCache = { ...this.#cachedEnrichedDir, boards: nextBoards };
            this.#cachedEnrichedDir = updatedCache;
            this.#cachedEnrichedDirSig = this.#computeDirectorySignature(updatedCache);
          }
        }
        if (!this.#closed && this.#cachedEnrichedDirSig !== prevSig && (Boolean(prevSig) || this.#directoryServedCount > 0)) {
          this.#broadcastWs({
            type: "directory_updated",
            data: {
              updated_at_ms: Date.now(),
              conversation_count: this.#cachedEnrichedDir?.conversations?.length ?? built.conversations.length,
              board_count: this.#cachedEnrichedDir?.boards?.length ?? built.boards.length,
              workspaces: this.#cachedEnrichedDir?.workspaces ?? built.workspaces,
            },
          });
        }
      } catch {
        // Best-effort background refresh
      }
    })();
    this.#bgDirRefreshPromise = task;
    task.finally(() => {
      if (this.#bgDirRefreshPromise === task) {
        this.#bgDirRefreshPromise = null;
        if (this.#bgDirRefreshDirty && !this.#closed) {
          this.#bgDirRefreshDirty = false;
          void this.refreshInBackground().catch(() => {});
        }
      }
    });
    return task;
  }

  async handleGetDirectory({ forceRefresh = false, directOnly = false } = {}) {
    let dirData;
    if (directOnly) {
      if (!forceRefresh && this.#cachedDirectDir && Date.now() - this.#cachedDirectDirAt < this.#dirCacheFreshMs) {
        dirData = this.overlayFreshSummaries(this.#cachedDirectDir);
      } else {
        dirData = await this.buildEnrichedDirectory({ forceRefresh, directOnly: true });
      }
    } else {
      if (!forceRefresh && !this.#cachedEnrichedDir && this.#bgDirRefreshPromise) {
        await this.#bgDirRefreshPromise.catch(() => {});
      }
      if (!forceRefresh && this.#cachedEnrichedDir) {
        dirData = this.overlayFreshSummaries(this.#cachedEnrichedDir);
        const peerStale = Boolean(this.#peerSync?.hasStaleOnlinePeerDirectories?.());
        if (Date.now() - this.#cachedEnrichedDirAt >= this.#dirCacheFreshMs || peerStale) {
          void this.refreshInBackground().catch(() => {});
        }
      } else {
        dirData = await this.buildEnrichedDirectory({ forceRefresh, directOnly: false });
        if (this.#coreBridge?.queryBoardMembers && dirData.boards.length > 0 && !this.#closed) {
          void this.refreshInBackground().catch(() => {});
        }
      }
      this.#directoryServedCount += 1;
    }

    const { ownerEntity, summaries, summaryById, prefById, conversations, recent, boards, workspaces } = dirData;
    if (directOnly) {
      // Lean projection for peer-to-peer directory aggregation: strips heavy duplicated last_message/ring_summaries
      const leanConvs = conversations.map(({ last_message: _l, ...rest }) => rest);
      const leanBoards = boards.map(({ last_message: _l, ...rest }) => rest);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            owner_peer_id: ownerEntity,
            bridge_peer_id: this.#pool.peerId,
            local_machine_id: this.#pool.machineId,
            updated_at_ms: Date.now(),
            workspaces,
            sections: {
              inbox: [],
              transfer: [],
              boards: leanBoards,
              conversations: leanConvs,
              recent: [],
              devices: [],
            },
            ring_summaries: [],
          },
        },
      };
    }
    const inboxSum = summaryById.get("owner:inbox");
    const inboxPref = prefById.get("owner:inbox");
    const inbox = [
      {
        entity_id: "owner:inbox",
        kind: "inbox",
        source: "inbox",
        source_kind: "inbox",
        title: "主人通知收件箱",
        unread_count: inboxSum?.unread_count ?? 0,
        read_cursor_seq: inboxPref?.read_cursor_seq ?? inboxSum?.read_cursor_seq ?? 0,
        muted: inboxPref?.muted ?? false,
        pinned: inboxPref ? inboxPref.pinned : true,
        last_message: inboxSum?.last_message ?? null,
        last_activity_ms: inboxSum?.last_created_at_ms ?? null,
      },
    ];

    const transferSum = summaryById.get(TRANSFER_ENTITY_ID);
    const transferPref = prefById.get(TRANSFER_ENTITY_ID);
    const transfer = [
      {
        entity_id: TRANSFER_ENTITY_ID,
        kind: "transfer",
        source: "transfer",
        source_kind: "transfer",
        title: "文件传输助手",
        note: "手机↔电脑双向极速互传文件、图片与备忘，512 MiB 独立空间",
        unread_count: transferSum?.unread_count ?? 0,
        read_cursor_seq: transferPref?.read_cursor_seq ?? transferSum?.read_cursor_seq ?? 0,
        muted: transferPref?.muted ?? false,
        pinned: transferPref ? transferPref.pinned : true,
        last_message: transferSum?.last_message ?? null,
        last_activity_ms: transferSum?.last_created_at_ms ?? null,
      },
    ];

    const poolStatus = this.#pool.getPoolStatus();
    const friendlyTitle = (mId) => {
      const peer = this.#peerSync?.getRemotePeer?.(mId);
      if (peer?.display_name) return String(peer.display_name);
      if (mId === this.#pool.machineId && this.#localDisplayName) return this.#localDisplayName;
      return mId === "development" ? "开发机" : mId === "training" ? "训练机" : mId || "主机";
    };
    const deviceByMachine = new Map();
    deviceByMachine.set(this.#pool.machineId, {
      device_id: this.#pool.peerId,
      machine_id: this.#pool.machineId,
      title: friendlyTitle(this.#pool.machineId),
      role: "desktop",
      online: true,
      link_mode: "local",
      rtt_ms: 1,
      remote_desktop_ready: Boolean(this.#remoteReadyProvider?.()),
    });
    if (Array.isArray(poolStatus.lan_peers)) {
      for (const lp of poolStatus.lan_peers) {
        if (!lp?.machine_id || deviceByMachine.has(lp.machine_id)) continue;
        deviceByMachine.set(lp.machine_id, {
          device_id: lp.peer_id ?? lp.machine_id,
          machine_id: lp.machine_id,
          title: friendlyTitle(lp.machine_id),
          role: "desktop",
          online: Boolean(lp.connected),
          link_mode: lp.connected ? "lan_19443" : "cloud_443",
          rtt_ms: lp.rtt_ms ?? null,
          remote_desktop_ready: false,
        });
      }
    }
    if (this.#peerSync?.listRemoteDevices) {
      for (const rd of this.#peerSync.listRemoteDevices()) {
        if (!rd?.machine_id || rd.machine_id === this.#pool.machineId) continue;
        const prev = deviceByMachine.get(rd.machine_id);
        deviceByMachine.set(rd.machine_id, {
          device_id: rd.device_id || prev?.device_id || rd.machine_id,
          machine_id: rd.machine_id,
          title: friendlyTitle(rd.machine_id),
          role: "desktop",
          online: Boolean(rd.online || prev?.online),
          link_mode: prev?.link_mode || (Array.isArray(rd.lan_ips) && rd.lan_ips.length > 0 ? "lan_tls" : "cloud_443"),
          rtt_ms: prev?.rtt_ms ?? null,
          remote_desktop_ready: Boolean(rd.remote_ready),
          lockscreen_rescue: Boolean(rd.lockscreen_rescue),
        });
      }
    }
    const devices = [...deviceByMachine.values()];
    const friends = this.#socialService ? this.#socialService.buildFriendDirectoryEntries() : [];
    const rooms = [];

    return {
      status: 200,
      body: {
        ok: true,
        data: {
          owner_peer_id: ownerEntity,
          bridge_peer_id: this.#pool.peerId,
          local_machine_id: this.#pool.machineId,
          updated_at_ms: Date.now(),
          workspaces,
          sections: { inbox, transfer, boards, conversations, recent, devices, friends, rooms },
          ring_summaries: summaries,
        },
      },
    };
  }

  async handleSearchConversations(getParam) {
    const q = (getParam("q") ?? "").trim();
    const qLower = q.toLowerCase();
    const qTokens = qLower.split(/\s+/).filter(Boolean);
    const machineFilter = (getParam("machine_id") ?? "").trim().toLowerCase();
    const rawHostFilter = (getParam("host") ?? "").trim();
    const hostFilter =
      rawHostFilter && rawHostFilter.toLowerCase() !== "all" ? normalizeMetadataHost(rawHostFilter) : "";
    const wsFilter = (getParam("workspace") ?? "").trim().toLowerCase();
    const searchBodyFlag = getParam("search_body") === "1" || getParam("search_body") === "true";
    const limit = Math.max(1, Math.min(100, Number(getParam("limit") ?? 30) || 30));

    const cachedPeerDirs = this.#peerSync?.getCachedPeerDirectories ? this.#peerSync.getCachedPeerDirectories() : [];
    const needsPeerDirWarm =
      Boolean(this.#peerSync?.hasOnlinePeers?.()) &&
      (cachedPeerDirs.length === 0 ||
        (Boolean(machineFilter) &&
          machineFilter !== "all" &&
          machineFilter !== this.#pool.machineId.toLowerCase() &&
          Boolean(this.#peerSync?.hasOnlinePeerMachine?.(machineFilter)) &&
          !cachedPeerDirs.some((d) => String(d.machine_id).toLowerCase() === machineFilter)));

    // Single bounded wait inside buildEnrichedDirectory (no double wait!)
    const dir =
      this.#cachedEnrichedDir && !needsPeerDirWarm
        ? this.overlayFreshSummaries(this.#cachedEnrichedDir)
        : await this.buildEnrichedDirectory({ forceRefresh: false, directOnly: false });
    const candidates = new Map();

    const upsertCandidate = (raw, extraSnippet = null) => {
      if (!raw?.entity_id) return;
      const prev = candidates.get(raw.entity_id);
      const ws = raw.workspace_label || raw.workspace || prev?.workspace || null;
      const rawRel = [
        ...(Array.isArray(prev?.related_workspaces) ? prev.related_workspaces : []),
        ...(Array.isArray(raw.related_workspaces) ? raw.related_workspaces : []),
      ];
      const relLabels = [...new Set(rawRel.map((w) => extractWorkspaceLabel(w) || w).filter(Boolean))];
      const alias = raw.alias || prev?.alias || null;
      const cleanRawTitle = raw.title ? cleanConversationTitle(raw.title) : "";
      const title = alias
        ? cleanConversationTitle(alias)
        : prev?.source_kind === "shared_contact" &&
            prev?.title &&
            !looksLikeRawConversationId(prev.title, prev.conversation_id)
          ? prev.title
          : cleanRawTitle && !looksLikeRawConversationId(cleanRawTitle, raw.conversation_id)
            ? cleanRawTitle
            : prev?.title ||
              buildFriendlyFallbackTitle({
                host: raw.host ?? prev?.host,
                workspaceLabel: ws,
                conversationId: raw.conversation_id ?? prev?.conversation_id,
              });
      const lastMs =
        Math.max(Number(raw.last_activity_ms || raw.last_active_at || 0), Number(prev?.last_activity_ms || 0)) || null;
      candidates.set(raw.entity_id, {
        entity_id: raw.entity_id,
        conversation_id: raw.conversation_id || prev?.conversation_id || raw.entity_id,
        title,
        machine_id: raw.machine_id || prev?.machine_id || this.#pool.machineId,
        host: normalizeMetadataHost(raw.host || prev?.host || "antigravity"),
        workspace: ws,
        workspace_label: ws,
        ...(relLabels.length > 0 ? { related_workspaces: relLabels } : {}),
        alias: raw.alias || prev?.alias || null,
        note: raw.note || prev?.note || null,
        group: raw.group || prev?.group || null,
        source: prev?.source === "shared_contact" ? "shared_contact" : raw.source || raw.source_kind || prev?.source || "recent_live",
        source_kind:
          prev?.source_kind === "shared_contact"
            ? "shared_contact"
            : raw.source_kind || raw.source || prev?.source_kind || "recent_live",
        online: raw.online ?? prev?.online ?? null,
        running: raw.running ?? prev?.running ?? null,
        last_activity_ms: lastMs,
        last_active_at: lastMs,
        snippet: extraSnippet || raw.snippet || raw.match_snippet || prev?.snippet || null,
      });
    };

    for (const c of dir.conversations) upsertCandidate(c);
    for (const s of dir.summaries ?? []) {
      if (!s?.entity_id || !s.entity_id.startsWith("conv:")) continue;
      const parts = s.entity_id.split(":");
      const cId = parts.slice(3).join(":");
      const rawSanitizedTitle = typeof s.title === "string" ? cleanConversationTitle(s.title) : "";
      const safeSanitizedTitle =
        rawSanitizedTitle && rawSanitizedTitle !== "主人" && !looksLikeFriendlyFallbackTitle(rawSanitizedTitle, cId)
          ? rawSanitizedTitle
          : null;
      const rawSenderTitle = s.last_message?.sender_display?.title;
      const safeSummaryTitle =
        safeSanitizedTitle ||
        (rawSenderTitle && rawSenderTitle !== "主人" && !looksLikeFriendlyFallbackTitle(rawSenderTitle, cId)
          ? rawSenderTitle
          : null);
      const alreadyHasGoodTitle =
        candidates.has(s.entity_id) &&
        !looksLikeFriendlyFallbackTitle(candidates.get(s.entity_id)?.title, cId);
      upsertCandidate({
        entity_id: s.entity_id,
        machine_id: parts[1] || this.#pool.machineId,
        host: parts[2] || "antigravity",
        conversation_id: cId,
        title: alreadyHasGoodTitle ? candidates.get(s.entity_id).title : safeSummaryTitle,
        ...(s.workspace_label || s.workspace ? { workspace: s.workspace_label || s.workspace } : {}),
        ...(Array.isArray(s.related_workspaces) && s.related_workspaces.length > 0
          ? { related_workspaces: s.related_workspaces }
          : {}),
        last_activity_ms: s.last_created_at_ms ?? 0,
        source: "recent_live",
        source_kind: "recent_live",
      });
    }
    if (this.#metadataBridge) {
      for (const m of this.#metadataBridge.getCachedEntries()) {
        upsertCandidate({
          ...m,
          workspace: m.workspace_label || extractWorkspaceLabel(m.workspace),
          source: "recent_live",
          source_kind: "recent_live",
        });
      }
    }

    if (qLower) {
      const localHits = this.#pool.searchLocalMessages({ query: qLower, limit: 40 });
      for (const lh of localHits) {
        if (!lh.entity_id.startsWith("conv:")) continue;
        const parts = lh.entity_id.split(":");
        upsertCandidate(
          {
            entity_id: lh.entity_id,
            machine_id: parts[1] || this.#pool.machineId,
            host: parts[2] || lh.sender_display?.host || "antigravity",
            conversation_id: parts.slice(3).join(":"),
            title: lh.sender_display?.title || null,
            last_activity_ms: lh.last_active_at,
            source: "recent_live",
            source_kind: "recent_live",
          },
          lh.match_snippet
        );
      }
    }

    const scoreAndFilter = () => {
      const scored = [];
      for (const item of candidates.values()) {
        if (machineFilter && machineFilter !== "all" && String(item.machine_id).toLowerCase() !== machineFilter) continue;
        if (hostFilter && normalizeMetadataHost(item.host) !== hostFilter) continue;
        if (wsFilter && wsFilter !== "all") {
          const wsPool = [
            String(item.workspace ?? ""),
            String(item.group ?? ""),
            ...(Array.isArray(item.related_workspaces) ? item.related_workspaces.map(String) : []),
          ]
            .join("\n")
            .toLowerCase();
          if (!wsPool.includes(wsFilter)) continue;
        }
        let score = 0;
        if (qTokens.length > 0) {
          const titleL = String(item.title ?? "").toLowerCase();
          const aliasL = String(item.alias ?? "").toLowerCase();
          const noteL = String(item.note ?? "").toLowerCase();
          const wsL = [
            String(item.workspace ?? ""),
            String(item.group ?? ""),
            ...(Array.isArray(item.related_workspaces) ? item.related_workspaces.map(String) : []),
          ]
            .join(" ")
            .toLowerCase();
          const cidL = String(item.conversation_id ?? "").toLowerCase();
          const snipL = String(item.snippet ?? "").toLowerCase();
          const combined = `${titleL} ${aliasL} ${noteL} ${wsL} ${cidL} ${snipL}`;
          if (!qTokens.every((tok) => combined.includes(tok))) continue;

          if (titleL === qLower || aliasL === qLower) score += 120;
          else if (titleL.startsWith(qLower) || aliasL.startsWith(qLower)) score += 90;
          else if (qTokens.every((tok) => titleL.includes(tok) || aliasL.includes(tok))) score += 65;
          else if (qTokens.every((tok) => noteL.includes(tok) || wsL.includes(tok))) score += 45;
          else if (qTokens.some((tok) => snipL.includes(tok))) score += 35;
          else score += 25;
        }
        if (item.source_kind === "shared_contact") score += 15;
        if (item.running) score += 10;
        scored.push({ item, score });
      }
      scored.sort((a, b) => b.score - a.score || (b.item.last_activity_ms ?? 0) - (a.item.last_activity_ms ?? 0));
      return scored.map((s) => s.item);
    };

    let matched = scoreAndFilter();
    if (
      this.#metadataBridge &&
      searchBodyFlag &&
      q.length >= 2 &&
      (!machineFilter || machineFilter === "all" || machineFilter === this.#pool.machineId.toLowerCase())
    ) {
      const bodyHits = await this.#metadataBridge
        .searchBody({
          query: q,
          host: hostFilter || null,
          deadlineMs: 4_500,
          limit: Math.min(20, limit),
        })
        .catch(() => []);
      if (bodyHits.length > 0) {
        for (const bh of bodyHits) {
          upsertCandidate(
            {
              ...bh,
              workspace: bh.workspace_label || extractWorkspaceLabel(bh.workspace),
              source: "recent_live",
              source_kind: "recent_live",
            },
            bh.match_snippet
          );
        }
        matched = scoreAndFilter();
      }
    }

    const hits = matched.slice(0, limit);
    return {
      status: 200,
      body: { ok: true, data: { hits, items: hits, total: matched.length, workspaces: dir.workspaces } },
    };
  }

  close() {
    this.#closed = true;
    try {
      this.#closeController.abort();
    } catch {}
    this.#cachedEnrichedDir = null;
    this.#cachedDirectDir = null;
    this.#bgDirRefreshPromise = null;
    this.#bgDirRefreshDirty = false;
  }
}
