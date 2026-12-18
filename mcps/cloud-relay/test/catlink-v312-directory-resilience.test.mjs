import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { CommunicationCoreBridge } from "../src/catlink-core-bridge.mjs";
import { CatLinkDirectoryService } from "../src/gateway/directory-service.mjs";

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
