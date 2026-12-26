import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { CommunicationCoreBridge } from "../src/catlink-core-bridge.mjs";
import { CatLinkDirectoryService } from "../src/gateway/directory-service.mjs";
import { looksLikeRawConversationId } from "../src/gateway/http-utils.mjs";
import { CatLinkPeerSync } from "../src/gateway/peer-sync.mjs";
import { RelayRingStore } from "../src/ring-store.mjs";

function makeMcpResult(structuredContent) {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

async function startFakeCoreRpcServer(handler) {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400).end("bad json");
      return;
    }
    const { id, params } = body;
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    try {
      const result = await handler(toolName, toolArgs);
      if (result?.__httpStatus) {
        res.writeHead(result.__httpStatus, { "Content-Type": "text/plain" }).end(result.body ?? "error");
        return;
      }
      if (result?.__rpcError) {
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: result.__rpcError } }));
        return;
      }
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result: makeMcpResult(result) }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain" }).end(String(err?.message ?? err));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test("v3.1.2 CommunicationCoreBridge & DirectoryService preserve cached boards/contacts/live entries on partial or full transient core failures without resurrecting genuinely deleted boards", async () => {
  const failFlags = {
    boards: false,
    contacts: false,
    bindings: false,
    liveAg: false,
    all: false,
  };

  let authoritativeBoards = [
    {
      board_id: "b-dev-alpha",
      host_machine_id: "development",
      title: "开发机协作主线板",
      status: "active",
      member_count: 4,
      board_seq: 42,
      unread_count: 2,
      subscription_state: "active",
      is_member: true,
      last_active_at: "2026-12-19T01:20:00Z",
    },
    {
      board_id: "b-dev-beta",
      host_machine_id: "development",
      title: "双机巡查板",
      status: "active",
      member_count: 3,
      board_seq: 85,
      unread_count: 0,
      subscription_state: "active",
      is_member: true,
      last_active_at: "2026-12-19T01:22:00Z",
    },
  ];

  const rpcServer = await startFakeCoreRpcServer((toolName, args) => {
    if (failFlags.all) {
      return { __httpStatus: 503, body: "core restarting" };
    }
    if (toolName === "communication_board" && args.action === "list") {
      if (failFlags.boards) return { __rpcError: "sqlite busy lock timeout on boards" };
      return { boards: authoritativeBoards };
    }
    if (toolName === "communication_contacts" && args.action === "list") {
      if (failFlags.contacts) return { __rpcError: "contacts temporary failure" };
      return {
        contacts: [
          {
            entry_kind: "conversation",
            alias: "共享好友对话",
            group: "开发协作",
            target: {
              machine_id: "development",
              host: "antigravity",
              surface: "desktop",
              conversation_id: "conv-contact-1",
            },
          },
        ],
      };
    }
    if (toolName === "communication_list_conversations" && args.scope === "bindings") {
      if (failFlags.bindings) return { __rpcError: "bindings temporary failure" };
      return {
        targets: [
          {
            title: "历史绑定对话",
            updated_at: "2026-12-19T01:10:00Z",
            target: {
              machine_id: "development",
              host: "codex",
              surface: "desktop",
              conversation_id: "conv-binding-1",
            },
          },
        ],
      };
    }
    if (toolName === "communication_list_conversations" && args.scope === "host") {
      if (args.host === "antigravity") {
        if (failFlags.liveAg) return { __rpcError: "antigravity host temporary timeout" };
        return {
          conversations: [
            {
              machine_id: "development",
              host: "antigravity",
              surface: "desktop",
              conversation_id: "conv-live-ag-1",
              title: "活跃反重力对话",
              status: "idle",
              updated_at: "2026-12-19T01:23:00Z",
            },
          ],
        };
      }
      return { conversations: [] };
    }
    return { ok: true };
  });

  const coreBridge = new CommunicationCoreBridge({
    endpointUrl: rpcServer.url,
    localMachineId: "development",
    directoryCacheMs: 0,
    timeoutMs: 3_000,
  });

  const wsBroadcasts = [];
  const fakePool = {
    peerId: "P_dev_v312",
    machineId: "development",
    listEntitySummaries: () => [],
    listConversationPrefs: () => [],
  };
  const fakePeerSync = {
    hasOnlinePeers: () => true,
    hasStaleOnlinePeerDirectories: () => false,
    refreshAllPeerDirectories: async () => {},
    getCachedPeerDirectories: () => [
      {
        machine_id: "training",
        conversations: [],
        boards: [
          {
            entity_id: "board:training:b-train-archived",
            board_id: "b-train-archived",
            machine_id: "training",
            kind: "board",
            title: "训练机归档板",
            status: "archived",
            member_count: 2,
            latest_floor: 12,
            last_seq: 12,
          },
        ],
      },
    ],
  };

  const dirService = new CatLinkDirectoryService({
    pool: fakePool,
    coreBridge,
    peerSync: fakePeerSync,
    broadcastWs: (evt) => wsBroadcasts.push(evt),
    dirCacheFreshMs: 5_000,
  });

  try {
    // 1. Healthy baseline: 2 local active boards + 1 remote archived board = 3 boards; 3 conversations
    const baseBuilt = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    assert.equal(baseBuilt.boards.length, 3);
    assert.ok(baseBuilt.boards.some((b) => b.board_id === "b-dev-alpha" && b.latest_floor === 42 && b.member_count === 4));
    assert.ok(baseBuilt.boards.some((b) => b.board_id === "b-dev-beta" && b.latest_floor === 85));
    assert.ok(baseBuilt.boards.some((b) => b.board_id === "b-train-archived"));
    assert.equal(baseBuilt.conversations.length, 3);

    // 2. Reproduce exact 01:24 bug: boardsRes fails transiently while contacts/bindings/live succeed!
    // Must retain BOTH local authoritative boards and emit ZERO spurious directory_updated wipes!
    failFlags.boards = true;
    wsBroadcasts.length = 0;
    await dirService.refreshInBackground();
    const afterBoardsFail = dirService.getCachedDirectory();
    assert.equal(afterBoardsFail.boards.length, 3, "Transient boardsRes failure MUST NOT wipe local boards");
    assert.ok(
      afterBoardsFail.boards.some((b) => b.board_id === "b-dev-alpha" && b.latest_floor === 42 && b.member_count === 4),
      "Authoritative floor & member_count must remain intact during transient boardsRes failure"
    );
    assert.equal(wsBroadcasts.length, 0, "Must NOT broadcast directory_updated wipe when boards are preserved");

    // 3. Single-source failures on contacts, bindings, and liveAg must each preserve their cached entries
    failFlags.boards = false;
    failFlags.contacts = true;
    failFlags.bindings = true;
    failFlags.liveAg = true;
    const afterConvPartFail = await coreBridge.getDirectory({ forceRefresh: true });
    assert.equal(afterConvPartFail.boards.length, 2);
    assert.equal(afterConvPartFail.conversations.length, 3, "contacts/bindings/liveAg transient failures must preserve all 3 conversations");
    assert.deepEqual(afterConvPartFail.partial_failures.sort(), ["bindings", "contacts", "live:antigravity"]);

    // 4. Full 6-way outage (!anySuccess) must return last valid cached directory (stale: true) instead of empty []
    failFlags.all = true;
    const afterAllFail = await coreBridge.getDirectory({ forceRefresh: true });
    assert.equal(afterAllFail.stale, true);
    assert.equal(afterAllFail.boards.length, 2);
    assert.equal(afterAllFail.conversations.length, 3);

    // DirectoryService buildEnrichedDirectory during full outage must STILL keep all 3 boards (2 local + 1 peer)
    const dirDuringOutage = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    assert.equal(dirDuringOutage.boards.length, 3);
    assert.equal(dirDuringOutage.conversations.length, 3);

    // 5. Outer coreBridge.getDirectory() throwing directly must STILL preserve cached local boards/convs
    const origGetDir = coreBridge.getDirectory.bind(coreBridge);
    coreBridge.getDirectory = async () => {
      throw new Error("simulated unexpected bridge throw");
    };
    const dirDuringThrow = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    assert.equal(dirDuringThrow.boards.length, 3, "DirectoryService catch path must preserve local boards instead of clearing to []");
    assert.equal(dirDuringThrow.conversations.length, 3);
    coreBridge.getDirectory = origGetDir;

    // 6. Anti-ghost verification: when core recovers and genuinely deletes/empties local boards,
    //    the authoritative empty list MUST take effect (never resurrect deleted boards!).
    failFlags.all = false;
    failFlags.contacts = false;
    failFlags.bindings = false;
    failFlags.liveAg = false;
    authoritativeBoards = [authoritativeBoards[1]]; // b-dev-alpha genuinely dissolved
    const afterRealDelete = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    assert.equal(afterRealDelete.boards.length, 2);
    assert.ok(!afterRealDelete.boards.some((b) => b.board_id === "b-dev-alpha"), "Genuinely deleted board must NOT be resurrected");
    assert.ok(afterRealDelete.boards.some((b) => b.board_id === "b-dev-beta"));

    authoritativeBoards = []; // all local boards dissolved
    const afterAllDeleted = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    assert.equal(afterAllDeleted.boards.length, 1, "Only training peer board should remain when all local boards are legitimately deleted");
    assert.equal(afterAllDeleted.boards[0].board_id, "b-train-archived");
  } finally {
    dirService.close();
    coreBridge.close();
    await rpcServer.close();
  }
});

test("v3.1.11 offline peer title defense: rejects P_*/catlink_bridge raw peer IDs and persists peer directory title/workspace index across restarts", async () => {
  // 1. looksLikeRawConversationId rejects raw bridge/peer IDs without false positives on real titles
  assert.equal(looksLikeRawConversationId("P_dev_catlink_bridge"), true);
  assert.equal(looksLikeRawConversationId("P_training_catlink_bridge_prelogon"), true);
  assert.equal(looksLikeRawConversationId("P_owner"), true);
  assert.equal(looksLikeRawConversationId("catlink_bridge"), true);
  assert.equal(looksLikeRawConversationId("dev_catlink_bridge"), true);
  assert.equal(looksLikeRawConversationId("2Piano主线对话"), false);
  assert.equal(looksLikeRawConversationId("P_1 实验笔记"), false);
  assert.equal(looksLikeRawConversationId("排查 catlink_bridge 离线标题"), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "catlink-offline-title-idx-"));
  const dbPath = path.join(tmpDir, "ring.sqlite");
  let store1 = null;
  let store2 = null;
  let peerSync1 = null;
  let peerSyncRescue = null;
  let peerSync2 = null;
  let dirService = null;

  try {
    // 2. First boot (training online while development is online): refreshPeerDirectory persists clean title/workspace into SQLite meta
    store1 = new RelayRingStore({ dbPath });
    const makeFakePool = (ringStore) => ({
      peerId: "P_training_catlink_bridge",
      machineId: "training",
      ringStore,
      on() {},
      off() {},
      getAuthenticatedNodeIds: () => [],
      hasAuthoritativeCloudPresence: () => false,
      listEntitySummaries: () => [
        {
          entity_id: "conv:development:antigravity:conv-2piano-1",
          last_created_at_ms: Date.now() - 1_000,
          unread_count: 1,
          last_message: {
            body: "刚刚主机离线前发出的消息",
            sender_display: { title: "主人" },
          },
        },
        {
          entity_id: "conv:development:antigravity:conv-unknown-2",
          last_created_at_ms: Date.now() - 2_000,
          unread_count: 0,
          last_message: {
            body: "历史污染 sender_display",
            sender_display: { title: "P_dev_catlink_bridge" },
          },
        },
        {
          entity_id: "board:development:b-dev-collab-1",
          last_created_at_ms: Date.now() - 3_000,
          unread_count: 0,
          last_message: { body: "协同板记录" },
        },
      ],
      listConversationPrefs: () => [],
      searchLocalMessages: () => [],
    });

    const pool1 = makeFakePool(store1);
    peerSync1 = new CatLinkPeerSync({
      pool: pool1,
      authToken: "tok_test_offline_title_defense_1234",
      mediaStore: null,
    });
    peerSync1.start();
    peerSync1.callPeerRpc = async () => ({
      status: 200,
      body: {
        ok: true,
        data: {
          sections: {
            conversations: [
              {
                entity_id: "conv:development:antigravity:conv-2piano-1",
                conversation_id: "conv-2piano-1",
                machine_id: "development",
                host: "antigravity",
                title: "2Piano主线对话",
                workspace: "C:/Users/Demo/Desktop/2Piano",
                related_workspaces: ["D:/work/music-tools"],
                source_kind: "recent_live",
              },
              {
                entity_id: "conv:development:antigravity:conv-fallback-only",
                conversation_id: "conv-fallback-only",
                machine_id: "development",
                host: "antigravity",
                title: "Antigravity 会话 (conv-fal)",
                source_kind: "binding",
              },
            ],
            boards: [
              {
                entity_id: "board:development:b-dev-collab-1",
                board_id: "b-dev-collab-1",
                machine_id: "development",
                title: "双机研发协同板",
              },
            ],
          },
        },
      },
    });

    const fetched = await peerSync1.refreshPeerDirectory("development", { force: true });
    assert.ok(fetched);
    const savedIndex = store1.getMetaJson("catlink_peer_dir_index", []);
    assert.equal(savedIndex.length, 2, "Only meaningful titles/workspaces should be persisted (skip pure fallback)");
    const savedConv = savedIndex.find((x) => x.entity_id === "conv:development:antigravity:conv-2piano-1");
    assert.ok(savedConv);
    assert.equal(savedConv.title, "2Piano主线对话");
    assert.equal(savedConv.workspace, "2Piano", "Persisted workspace must strip local absolute path");
    assert.deepEqual(savedConv.related_workspaces, ["music-tools"]);

    // Verify fallback title from later degraded sync does NOT clobber persisted real title
    peerSync1.callPeerRpc = async () => ({
      status: 200,
      body: {
        ok: true,
        data: {
          sections: {
            conversations: [
              {
                entity_id: "conv:development:antigravity:conv-2piano-1",
                conversation_id: "conv-2piano-1",
                machine_id: "development",
                host: "antigravity",
                title: "P_dev_catlink_bridge",
                source_kind: "binding",
              },
            ],
            boards: [],
          },
        },
      },
    });
    await peerSync1.refreshPeerDirectory("development", { force: true });
    assert.equal(
      peerSync1.getPersistedPeerEntityMeta("conv:development:antigravity:conv-2piano-1")?.title,
      "2Piano主线对话",
      "Raw peer ID must never overwrite persisted real title"
    );

    // Verify lockscreenRescue skips loading/writing persisted index
    peerSyncRescue = new CatLinkPeerSync({
      pool: pool1,
      authToken: "tok_test_offline_title_defense_1234",
      mediaStore: null,
      lockscreenRescue: true,
    });
    peerSyncRescue.start();
    assert.equal(peerSyncRescue.getPersistedPeerEntityMeta("conv:development:antigravity:conv-2piano-1"), null);
    peerSyncRescue.close();
    peerSyncRescue = null;

    peerSync1.close();
    peerSync1 = null;
    store1.close();
    store1 = null;

    // 3. Fresh restart on training while development is completely offline (zero online peers, empty memory cache)
    store2 = new RelayRingStore({ dbPath });
    const pool2 = makeFakePool(store2);
    peerSync2 = new CatLinkPeerSync({
      pool: pool2,
      authToken: "tok_test_offline_title_defense_1234",
      mediaStore: null,
    });
    peerSync2.start();
    assert.equal(peerSync2.hasOnlinePeers(), false);
    assert.equal(peerSync2.getCachedPeerDirectories().length, 0);

    dirService = new CatLinkDirectoryService({
      pool: pool2,
      coreBridge: null,
      peerSync: peerSync2,
      dirCacheFreshMs: 5_000,
    });

    const dir = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    const sum2Piano = dir.summaries.find((s) => s.entity_id === "conv:development:antigravity:conv-2piano-1");
    assert.ok(sum2Piano);
    assert.equal(sum2Piano.title, "2Piano主线对话");
    assert.equal(sum2Piano.workspace, "2Piano");
    assert.deepEqual(sum2Piano.related_workspaces, ["music-tools"]);

    const sumPolluted = dir.summaries.find((s) => s.entity_id === "conv:development:antigravity:conv-unknown-2");
    assert.ok(sumPolluted);
    assert.notEqual(sumPolluted.title, "P_dev_catlink_bridge");
    assert.equal(sumPolluted.title, "Antigravity 会话 (conv-unk)");

    const sumBoard = dir.summaries.find((s) => s.entity_id === "board:development:b-dev-collab-1");
    assert.ok(sumBoard);
    assert.equal(sumBoard.title, "双机研发协同板");
    assert.equal(sumBoard.machine_id, "development");
    assert.equal(sumBoard.board_id, "b-dev-collab-1");

    // 4. Search while host machine is offline still hits restored title & workspace
    const searchUrl = new URL("http://127.0.0.1:19800/api/v1/conversations/search?q=2Piano");
    const searchRes = await dirService.handleSearchConversations((k) => searchUrl.searchParams.get(k));
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body?.ok, true);
    const hit = searchRes.body?.data?.items?.find((x) => x.entity_id === "conv:development:antigravity:conv-2piano-1");
    assert.ok(hit, "Offline search should find persisted peer conversation by title/workspace");
    assert.equal(hit.title, "2Piano主线对话");
    assert.equal(hit.workspace, "2Piano");

    // 5. Fallback binding title for an offline remote conversation also upgrades via persisted peer index
    const fakeCoreWithFallbackBinding = {
      async getDirectory() {
        return {
          conversations: [
            {
              entity_id: "conv:development:antigravity:conv-2piano-1",
              conversation_id: "conv-2piano-1",
              machine_id: "development",
              host: "antigravity",
              title: "Antigravity 会话 (conv-2pi)",
              source_kind: "binding",
            },
          ],
          boards: [],
        };
      },
      getCachedBoardMembers: () => null,
    };
    dirService.close();
    dirService = new CatLinkDirectoryService({
      pool: pool2,
      coreBridge: fakeCoreWithFallbackBinding,
      peerSync: peerSync2,
      dirCacheFreshMs: 5_000,
    });
    const dirWithBinding = await dirService.buildEnrichedDirectory({ forceRefresh: true });
    const conv2Piano = dirWithBinding.conversations.find(
      (c) => c.entity_id === "conv:development:antigravity:conv-2piano-1"
    );
    assert.ok(conv2Piano);
    assert.equal(conv2Piano.title, "2Piano主线对话");
    assert.equal(conv2Piano.workspace, "2Piano");
    assert.deepEqual(conv2Piano.related_workspaces, ["music-tools"]);
  } finally {
    dirService?.close();
    peerSyncRescue?.close();
    peerSync1?.close();
    peerSync2?.close();
    store1?.close();
    store2?.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
