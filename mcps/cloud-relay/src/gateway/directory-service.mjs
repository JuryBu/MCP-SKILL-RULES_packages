import crypto from "node:crypto";
import { CATLINK_OWNER_ENTITY } from "../catlink-rpc.mjs";
import { extractWorkspaceLabel, normalizeMetadataHost, splitWorkspaceLabels } from "../catlink-metadata-bridge.mjs";
import {
  DEFAULT_DIR_CACHE_FRESH_MS,
  TRANSFER_ENTITY_ID,
  buildFriendlyFallbackTitle,
  cleanConversationTitle,
  looksLikeRawConversationId,
} from "./http-utils.mjs";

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
  #closed = false;
  #closeController = new AbortController();
  #cachedEnrichedDir = null;
  #cachedEnrichedDirAt = 0;
  #cachedEnrichedDirSig = "";
  #bgDirRefreshPromise = null;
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
  }) {
    this.#pool = pool;
    this.#coreBridge = coreBridge ?? null;
    this.#metadataBridge = metadataBridge ?? null;
    this.#ownerSyncEntity = ownerSyncEntity ?? null;
    this.#broadcastWs = broadcastWs;
    this.#dirCacheFreshMs = Math.max(500, Number(dirCacheFreshMs) || DEFAULT_DIR_CACHE_FRESH_MS);
    this.#remoteReadyProvider = typeof remoteReadyProvider === "function" ? remoteReadyProvider : null;
    this.#peerSync = peerSync ?? null;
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

  #computeDirectorySignature(dir) {
    const convSig = (dir.conversations ?? [])
      .map((c) => `${c.entity_id}|${c.title}|${c.workspace ?? ""}|${c.online ? 1 : 0}|${c.running ? 1 : 0}`)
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
    for (const rawItem of mentions) {
      if (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)) {
        out.push(rawItem);
        continue;
      }
      if (typeof rawItem !== "string") continue;
      const trimmed = rawItem.trim().replace(/^@+/, "").trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        out.push(trimmed);
        continue;
      }
      if (/^[^/\s]+\/[^/\s]+\/[^/\s]+(?:\/[^/\s]+)?$/.test(trimmed)) {
        out.push(trimmed);
        continue;
      }

      const lower = trimmed.toLowerCase();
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
        out.push(matched.member_key);
        continue;
      }
      if (trimmed.startsWith("conv:")) {
        const parts = trimmed.split(":");
        if (parts.length >= 4) {
          out.push(`${parts[1]}/${parts[2]}/${parts.slice(3).join(":")}`);
          continue;
        }
      }
      out.push({ contact: trimmed });
    }
    return out;
  }

  #sanitizeSummaries(rawSummaries, convById) {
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
        const rawSender = s.last_message?.sender_display?.title;
        const friendly =
          rawSender && rawSender !== "主人" && !looksLikeRawConversationId(rawSender, cId)
            ? cleanConversationTitle(rawSender)
            : buildFriendlyFallbackTitle({ host: hName, workspaceLabel: null, conversationId: cId });
        return { ...s, title: friendly, machine_id: mId, host: hName, conversation_id: cId };
      }
      return s;
    });
  }

  async buildEnrichedDirectory({ forceRefresh = false } = {}) {
    const ownerEntity = this.#ownerSyncEntity ?? CATLINK_OWNER_ENTITY;
    const rawSummaries = this.#pool.listEntitySummaries({ ownerEntity });
    const summaryById = new Map(rawSummaries.map((s) => [s.entity_id, s]));
    const prefs = this.#pool.listConversationPrefs();
    const prefById = new Map(prefs.map((p) => [p.entity_id, p]));

    let coreDir = { conversations: [], boards: [] };
    if (this.#coreBridge) {
      try {
        coreDir = await this.#coreBridge.getDirectory({ forceRefresh });
      } catch {
        coreDir = { conversations: [], boards: [] };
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

    const convById = new Map();
    const enrichConv = (item) => {
      const sum = summaryById.get(item.entity_id);
      const pref = prefById.get(item.entity_id);
      const isLocalMachine = !item.machine_id || item.machine_id === this.#pool.machineId;
      const meta = isLocalMachine ? this.#metadataBridge?.lookup(item.host, item.conversation_id) ?? null : null;

      const rawWs = item.workspace || meta?.workspace || null;
      const splitFromRaw = splitWorkspaceLabels(rawWs);
      const wsLabel =
        (item.workspace_label ? extractWorkspaceLabel(item.workspace_label) : null) ||
        (meta?.workspace_label ? extractWorkspaceLabel(meta.workspace_label) : null) ||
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

      let resolvedTitle = itemAlias || null;
      if (!resolvedTitle && metaTitle && !looksLikeRawConversationId(metaTitle, item.conversation_id)) {
        resolvedTitle = metaTitle;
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
        last_message: sum?.last_message ?? null,
      };
    };

    for (const c of coreDir.conversations) {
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

    const conversations = [...convById.values()].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0);
    });

    const boards = coreDir.boards.map((item) => {
      const sum = summaryById.get(item.entity_id);
      const pref = prefById.get(item.entity_id);
      const lastActivityMs = Math.max(Number(item.last_active_at || 0), Number(sum?.last_created_at_ms || 0)) || null;
      const rawMembers = this.#coreBridge?.getCachedBoardMembers?.(item.machine_id, item.board_id) ?? null;
      const enrichedMembers = Array.isArray(rawMembers) ? this.enrichBoardMemberList(rawMembers, convById) : undefined;
      return {
        ...item,
        source: "board",
        source_kind: "board",
        last_active_at: lastActivityMs,
        last_activity_ms: lastActivityMs,
        unread_count: Math.max(Number(item.unread_count ?? 0), Number(sum?.unread_count ?? 0)),
        read_cursor_seq: pref?.read_cursor_seq ?? sum?.read_cursor_seq ?? 0,
        muted: pref?.muted ?? sum?.muted ?? false,
        pinned: pref?.pinned ?? sum?.pinned ?? false,
        last_message: sum?.last_message ?? null,
        ...(enrichedMembers ? { members: enrichedMembers } : {}),
      };
    });

    const summaries = this.#sanitizeSummaries(rawSummaries, convById);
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

    const recent = conversations.filter((c) => c.source_kind === "recent_live").slice(0, 30);
    const built = { ownerEntity, summaries, summaryById, prefById, conversations, recent, boards, workspaces };

    if (!this.#closed) {
      const nextSig = this.#computeDirectorySignature(built);
      this.#cachedEnrichedDir = { ownerEntity, conversations, recent, boards, workspaces };
      this.#cachedEnrichedDirAt = Date.now();
      this.#cachedEnrichedDirSig = nextSig;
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
          last_message: sum?.last_message ?? c.last_message ?? null,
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

    const summaries = this.#sanitizeSummaries(rawSummaries, convById);
    const recent = conversations.filter((c) => c.source_kind === "recent_live").slice(0, 30);
    return { ownerEntity, summaries, summaryById, prefById, conversations, recent, boards, workspaces: cachedDir.workspaces };
  }

  refreshInBackground() {
    if (this.#closed) return Promise.resolve();
    if (this.#bgDirRefreshPromise) return this.#bgDirRefreshPromise;
    const prevSig = this.#cachedEnrichedDirSig;
    const task = (async () => {
      try {
        const built = await this.buildEnrichedDirectory({ forceRefresh: false });
        if (this.#coreBridge?.queryBoardMembers && Array.isArray(built.boards) && built.boards.length > 0 && !this.#closed) {
          const toWarm = built.boards.slice(0, 8);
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
          if (!this.#closed && this.#cachedEnrichedDir) {
            const convById = new Map(this.#cachedEnrichedDir.conversations.map((c) => [c.entity_id, c]));
            this.#cachedEnrichedDir.boards = this.#cachedEnrichedDir.boards.map((b) => {
              const cachedMembers = this.#coreBridge.getCachedBoardMembers(b.machine_id, b.board_id);
              return cachedMembers ? { ...b, members: this.enrichBoardMemberList(cachedMembers, convById) } : b;
            });
            this.#cachedEnrichedDirSig = this.#computeDirectorySignature(this.#cachedEnrichedDir);
          }
        }
        if (!this.#closed && this.#cachedEnrichedDirSig !== prevSig && (Boolean(prevSig) || this.#directoryServedCount > 0)) {
          this.#broadcastWs({
            type: "directory_updated",
            data: {
              updated_at_ms: Date.now(),
              conversation_count: built.conversations.length,
              board_count: built.boards.length,
              workspaces: built.workspaces,
            },
          });
        }
      } catch {
        // Best-effort background refresh
      }
    })();
    this.#bgDirRefreshPromise = task;
    task.finally(() => {
      if (this.#bgDirRefreshPromise === task) this.#bgDirRefreshPromise = null;
    });
    return task;
  }

  async handleGetDirectory({ forceRefresh = false } = {}) {
    let dirData;
    if (!forceRefresh && !this.#cachedEnrichedDir && this.#bgDirRefreshPromise) {
      await this.#bgDirRefreshPromise.catch(() => {});
    }
    if (!forceRefresh && this.#cachedEnrichedDir) {
      dirData = this.overlayFreshSummaries(this.#cachedEnrichedDir);
      if (Date.now() - this.#cachedEnrichedDirAt >= this.#dirCacheFreshMs) {
        void this.refreshInBackground().catch(() => {});
      }
    } else {
      dirData = await this.buildEnrichedDirectory({ forceRefresh });
      if (this.#coreBridge?.queryBoardMembers && dirData.boards.length > 0 && !this.#closed) {
        void this.refreshInBackground().catch(() => {});
      }
    }
    this.#directoryServedCount += 1;

    const { ownerEntity, summaries, summaryById, prefById, conversations, recent, boards, workspaces } = dirData;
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
    const friendlyTitle = (mId) =>
      mId === "development" ? "开发机" : mId === "training" ? "训练机" : mId || "主机";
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
        });
      }
    }
    const devices = [...deviceByMachine.values()];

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
          sections: { inbox, transfer, boards, conversations, recent, devices },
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

    const dir = this.#cachedEnrichedDir
      ? this.overlayFreshSummaries(this.#cachedEnrichedDir)
      : await this.buildEnrichedDirectory({ forceRefresh: false });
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
      upsertCandidate({
        entity_id: s.entity_id,
        machine_id: parts[1] || this.#pool.machineId,
        host: parts[2] || "antigravity",
        conversation_id: parts.slice(3).join(":"),
        title: s.last_message?.sender_display?.title || null,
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
    this.#bgDirRefreshPromise = null;
  }
}
