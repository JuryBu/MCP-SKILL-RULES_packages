# Cloud Relay Local App Gateway Contract (`APP_GATEWAY_CONTRACT.md`)

本文档定义 `mcps/cloud-relay/src/app-gateway.mjs` 暴露的本机回环 HTTP + WebSocket 应用网关接口契约，供独立清爽客户端（电脑端浏览器 / Tauri v2 / 手机 PWA 代理入口）直接消费无识别头纯净消息、五段式状态标记轨、电话簿/逻辑群视图以及多云阵列实时监控与一键热插拔能力。

---

## 1. 接入地址与安全鉴权

- **监听地址**：强制仅绑定本机回环地址（默认 `127.0.0.1`，允许 `localhost` / `::1`，显式拒绝绑定公网网卡）。
- **鉴权方式**：除 `GET /api/v1/health` 外，所有 HTTP 与 WebSocket 请求均强制校验本地 Bearer Token（常量时间比对 `crypto.timingSafeEqual`）：
  - **HTTP**：请求头携带 `Authorization: Bearer <auth_token>`。
  - **WebSocket**（`/api/v1/ws`）：请求头携带 `Authorization: Bearer <auth_token>`，或浏览器端原生 WebSocket 使用查询参数 `?token=<auth_token>`。
- **CORS 策略**：按 `new URL(origin)` 严格解析 `hostname` 白名单（仅放行 `127.0.0.1`、`localhost`、`[::1]`、`tauri.localhost` 及 `tauri://localhost`，阻断 `localhost.evil.com` 等前缀绕过）放行 `GET, POST, PUT, DELETE, OPTIONS`（含 `X-CatLink-Scope` 头）。
- **请求体上限**：HTTP JSON Body 上限 `2 MiB`；单条 WebSocket 帧上限 `2 MiB`。
- **通用响应封装**：
  - 成功：`{ "ok": true, "data": ... }`
  - 失败：`{ "ok": false, "error_code": "ERROR_CODE", "error_message": "..." }`

---

## 2. 统一数据结构

### 2.1 无识别头纯净消息视图（`CleanMessageView`）

所有经网关查询与推送的消息均已完成本地 AEAD 解密，**不含任何 QQ/模型转发识别头与竖线转义**，供界面直接按结构化字段渲染：

```json
{
  "msg_id": "msg_1795934400000_a1b2c3d4e5f6",
  "dedupe_key": "dedupe_1795934400000_f6e5d4c3b2a1",
  "target_entity": "L_board_demo",
  "from_peer": "M_development",
  "from_machine": "development",
  "origin_kind": "agent_peer",
  "external_event_id": null,
  "created_at_ms": 1795934400000,
  "local_cursor_seq": 42,
  "plain_sha256": "64-hex",
  "op": "message",
  "source": "antigravity/desktop/cid-1",
  "recipients": ["codex/desktop/cid-2"],
  "in_reply_to": null,
  "body": "纯净正文内容，无任何前缀抬头",
  "meta": {},
  "bundle_ref": {
    "bundle_id": "bnd_...",
    "bundle_sha256": "64-hex",
    "total_bytes": 12840,
    "node_id": "cloud-sh-1",
    "entries": [
      { "name": "report.md", "raw_bytes": 40960, "stored_bytes": 12400, "compression": "deflate", "sha256": "64-hex" }
    ]
  },
  "sender_display": {
    "title": "信道内核主线",
    "host": "antigravity",
    "machine_id": "development"
  },
  "states": [
    {
      "msg_id": "msg_1795934400000_a1b2c3d4e5f6",
      "target_entity": "L_board_demo",
      "from_peer": "M_development",
      "reporter_peer": "M_training",
      "stage": 4,
      "stage_name": "HOST_DELIVERED",
      "ack_seq": 1,
      "result": null,
      "note": null,
      "meta": {},
      "updated_at_ms": 1795934400120
    }
  ]
}
```

### 2.2 五段式状态标记枚举

| `stage` | `stage_name` | 业务含义 | 前端推荐展示 |
|---|---|---|---|
| `1` | `CLOUD_STORED` | 云节点已验签落盘 | 单灰勾（已达云端） |
| `2` | `MACHINE_RECEIVED` | 目标机器传输层已收妥解密 | 双灰勾（已达目标机） |
| `3` | `CORE_INGESTED` | 目标机交流核心已入库去重 | 蓝色单勾（核心已入账） |
| `4` | `HOST_DELIVERED` | 目标宿主对话已注入受理 | 蓝色双勾（已送达对话） |
| `5` | `PROCESSED` | 业务已处理（`result`: `processing` / `done` / `failed`） | 绿勾完成 / 旋转处理中 / 红叉失败 |

---

## 3. REST HTTP 接口规范

### 3.1 健康检查与状态监控

- **`GET /api/v1/health`**（免鉴权）
  - 响应 `200 OK`：`{ "ok": true, "service": "cloud-relay-app-gateway", "version": "1.7", "peer_id": "P_dev_bridge", "machine_id": "development", "epoch": 3 }`

- **`GET /api/v1/status`**（需鉴权）
  - 响应 `200 OK`：返回本机 `peer_id`、`machine_id`、`role`、`epoch`、`subscribed_entities`、全部已连接云节点实时指标（`ewma_rtt_ms`、`last_rtt_ms`、`ewma_upload_bps`、`free_bytes`、`high_bandwidth`、`state`、`failures`、`success_count`）以及本地 7 天环形库统计（`envelopes`、`totalBytes`、`stateTracks`、`tombstones`）。

- **`GET /api/v1/nodes`**（需鉴权）
  - 响应 `200 OK`：`{ "ok": true, "data": { "epoch": 3, "nodes": [...], "manifest_nodes": [...] } }`

### 3.2 电话簿与逻辑群管理

- **`GET /api/v1/contacts`**（需鉴权）
  - 响应 `200 OK`：`{ "ok": true, "data": { "peers": [...], "entities": [...], "updated_at_ms": ... } }`

- **`POST /api/v1/contacts`**（需鉴权）
  - 请求体：`{ "peers": [{ "peer_id": "M_training", "label": "训练机", "machine_id": "training" }], "entities": [{ "entity_id": "L_board_demo", "title": "开发协作板", "kind": "group" }] }`
  - 持久化至本地 `relay-ring.sqlite` `meta` 表并返回保存结果。

### 3.3 纯净消息流查询、发送与状态推进

- **`GET /api/v1/messages`**（需鉴权）
  - 查询参数：
    - `target_entity`（可选）：按逻辑主体过滤（如 `L_board_demo`、`conv:development:antigravity:<id>` 或 `P_owner`）。
    - `since_cursor`（可选，默认 `0`）：按本机单调游标 `local_cursor_seq` 增量拉取。
    - `before_cursor`（可选，v1.1 新增）：向上翻页加载更早消息（严格 `< before_cursor`）。
    - `latest`（可选，v1.1 新增，`1`/`true`）：首次打开会话直接拉取最新 `limit` 条并按 `order` 排列。
    - `limit`（可选，默认 `50`，范围 `1..500`）。
    - `order`（可选，`asc` | `desc`，默认 `asc`）。
  - 响应 `200 OK`：`{ "ok": true, "data": { "messages": CleanMessageView[], "next_cursor": 42, "oldest_cursor": 10, "newest_cursor": 42, "has_more": true } }`

- **`POST /api/v1/messages`**（需鉴权）
  - 请求体除原有字段外，v1.1 新增 `file_ids: string[]`（引用经 `/api/v1/files/upload` 上传的文件，适配手机与 WebView 零绝对路径依赖）与可选 `core_target` / `core_in_reply_to`（挂载 `CommunicationCoreBridge` 时自动投递至真实宿主机对话并推进五段状态轨）。
  - 请求体：
    ```json
    {
      "target_entity": "L_board_demo",
      "body": "直接发纯净正文",
      "recipients": ["M_training"],
      "in_reply_to": null,
      "origin_kind": "human_owner",
      "dedupe_key": "optional-idempotency-key",
      "meta": {},
      "files": [
        { "name": "notes.md", "filePath": "C:/path/to/notes.md" }
      ],
      "expected_receivers": ["M_training"]
    }
    ```
  - 行为说明：
    - 若传入非空 `files[]`，网关自动以 64 KiB 流式封包生成 `PURE-DATA-V2` 归档，通过带宽最高且磁盘充足的活云节点上传，并将返回的 `bundle_ref` 附加到消息体，同时自动清理临时封包目录。
    - 正文经端侧 ChaCha20-Poly1305 AEAD 加密并落本地 7 天环形库后，自动挑最低延迟活云写入（遇超时/排空/断连按同一 `msg_id` & `dedupe_key` 毫秒级故障切换）。
    - 响应 `200 OK`：`{ "ok": true, "data": { "message": CleanMessageView, "node_id": "cloud-sh-1", "ack": { ... } } }`

- **`POST /api/v1/messages/:msgId/state`**（需鉴权）
  - 请求体：`{ "stage": 5, "ack_seq": 2, "result": "done", "note": "已人工确认", "target_entity": "L_board_demo" }`
  - 按单调偏序更新本地状态轨并经最优活云广播 `0x12 STATE_TRACK_UPDATE`。

### 3.4 云阵列热插拔、Webhook 与墓碑运维

- **`POST /api/v1/nodes/add`**（需鉴权）
  - 请求体：
    ```json
    {
      "target_node_id": "cloud-sh-1",
      "node": {
        "node_id": "cloud-hz-2",
        "endpoints": [{ "host": "198.51.100.20", "port": 80, "high_bandwidth": true }],
        "cert_sha256": "64-hex",
        "state": "ACTIVE",
        "priority": 100
      }
    }
    ```
  - 触发云端 `0x30 ADMIN_CONTROL` `add_node`，新名录 `epoch + 1` 全网广播后本地连接池自动接入新节点。

- **`POST /api/v1/nodes/replace`**（需鉴权）
  - 请求体：`{ "old_node_id": "cloud-sh-1", "new_node": { ...NodeDescriptor }, "target_node_id": "cloud-sh-1" }`
  - 触发旧节点进入 `DRAINING`、自动连接新节点移交未读余件与文件包、最终升级名录摘除旧节点进入 `IDLE` 全闭环。

- **`POST /api/v1/nodes/drain`**（需鉴权，兼容别名 `/api/v1/cluster/drain`）
  - 请求体：`{ "old_node_id": "cloud-hz-2", "target_node_id": "cloud-hz-2" }`
  - 无需提供新节点，直接将阵列中指定节点切入 `DRAINING`，自动将未读余件移交其余活跃云节点后归零进入 `IDLE` 安全退场。

- **`POST /api/v1/bundles/download`**（需鉴权）
  - 请求体：`{ "bundle_id": "bnd_...", "out_file_path": "/optional/archive.v2", "extract_dir": "/optional/out_dir", "preferred_node_id": "cloud-sh-1", "expected_sha256": "64-hex" }`
  - 流式拉取文件包并按需自动解压 `PURE-DATA-V2` 条目，校验 SHA-256 后向云端回发释放确认。

- **`POST /api/v1/sync`**（需鉴权）
  - 请求体：`{ "entities": ["L_board_demo", "M_training"] }`（可选，省略默认按当前订阅列表）
  - 立即触发全部活跃云节点执行一次双向范围指纹对账与本地反哺。

- **`POST /api/v1/entities/pin`**（需鉴权）
  - 请求体：`{ "entity_id": "L_private_room", "access_pin": "123456" }`（传 `access_pin: null` 清除口令）
  - 本地派生访问令牌与验证器哈希并通过管理通道更新 `ClusterManifest.entities`。

- **`POST /api/v1/subscriptions`**（需鉴权）
  - 请求体：`{ "entities": ["P_owner", "L_board_demo"], "access_tokens": {} }`
  - 热更新本地连接池实时订阅的逻辑主体集合并平滑重握手生效。

- **`POST /api/v1/webhooks`**（需鉴权）
  - 请求体：`{ "hook_token": "gh_demo_01", "target_entity": "L_event_github", "github_secret": "optional", "target_node_id": "cloud-sh-1" }`

- **`POST /api/v1/tombstones`**（需鉴权）
  - 请求体：`{ "kind": "entity" | "message", "target_id": "L_dead_board" }`
  - 立即在本地环形库物理删除并同步至云端，防范围指纹反哺复活已删数据。

---

## 4. 实时事件流 WebSocket 规范（`WS /api/v1/ws`）

网关采用标准 RFC 6455 零依赖原生 WebSocket 协议，所有文本帧均为 UTF-8 JSON。

### 4.1 服务端主动推送事件

| `type` | `data` 内容 | 触发时机 |
|---|---|---|
| `hello` | `getPoolStatus()` 完整快照 | WebSocket 握手成功瞬间立即推送 |
| `message` | `CleanMessageView` | 收到去重后的新入站消息或本端通过网关发出新消息 |
| `state_update` | `StateTrackView`（含 `stage_name`） | 任一消息的五段状态发生单调推进 |
| `topology_updated` | `{ epoch, nodes, updated_at_ms }` | 集群热插拔 `ClusterManifest` 升级 |
| `drain_notice` | `{ node_id, node_state, epoch, replacement_nodes }` | 某云节点进入 `DRAINING`/`IDLE` |
| `peer_presence` | `{ nodeId, peer_id, machine_id, online, role?, rpc_entities?, observed_at_ms }` | 单云节点报告对端机器或人类端上线/离线（v3.1.0+ 集群与 `full_tenant` 携带 `role`/`rpc_entities`） |
| `machine_presence` | `{ machine_id, online, peers, online_machines, observed_at_ms }` | v3.1.0+ 跨云并集聚合的 RPC 机器上线/离线或同机 `rpc_entities` 变更事件（防单云闪断误报离线） |
| `range_sync_complete` | `{ nodeId, pulledCount, pushedCount, statePulledCount, statePushedCount }` | 单节点双向范围指纹反哺对账完成 |
| `owner_notification` | `CleanMessageView` | 收到发往主人收件箱（`owner:inbox`）的无归属系统提醒或全局通知（v1.2 起不再重复镜像已归属具体 `conv:...` 的私聊出站） |
| `presence_update` | `{ entity_id, target_entity, phase, status, text, note, msg_id, last_msg_id, updated_at_ms }` | 实时对话状态反馈（`queued` / `thinking` / `typing` / `done_no_reply` / `offline` / `idle`） |
| `profile_sync` | `{ sync_version, updated_at_ms, profile }` | 跨端个人配置（备注名、头像、个人通讯录、通知偏好与外观设置）同步更新 |
| `read_sync` | `{ entity_id, read_cursor_seq, muted, pinned, updated_at_ms }` | 跨端已读游标单调推进 |
| `conversation_pref_updated` | `{ entity_id, read_cursor_seq, muted, pinned, updated_at_ms }` | 跨端静音或置顶偏好更新 |
| `directory_updated` | `{ updated_at_ms, conversation_count, board_count, workspaces }` | 后台异步目录刷新发现会话/交流板/工作区变化时推送 |
| `pong` | 顶层字段 `{ type: "pong", ts_ms }`（无 `data` 包装） | 响应客户端 JSON `ping` |
| `subscribed` | 顶层字段 `{ type: "subscribed", entities: string[] }`（无 `data` 包装） | 确认客户端按逻辑主体过滤订阅 |

### 4.2 客户端可发送指令

- **按逻辑主体过滤推送**（空数组表示恢复全量接收）：
  ```json
  { "type": "subscribe", "entities": ["L_board_demo", "M_training"] }
  ```
- **应用层保活**（同时原生支持 RFC 6455 `0x9` Ping 控制帧自动回 `0xA` Pong）：
  ```json
  { "type": "ping" }
  ```

---

## 5. 错误码参考

| HTTP 状态 | `error_code` | 说明 |
|---|---|---|
| `400` | `HTTP_JSON_INVALID` / `TARGET_ENTITY_REQUIRED` / `REPLACE_PARAMS_INVALID` | 请求参数或 JSON 格式错误 |
| `401` | `UNAUTHORIZED` | Bearer Token 缺失或校验不通过 |
| `404` | `NOT_FOUND` | 未知路由 |
| `413` | `HTTP_BODY_TOO_LARGE` | 请求体超过 `2 MiB` 上限 |
| `503` | `NO_ACTIVE_CLOUD_NODES` / `ALL_CLOUD_NODES_FAILED` | 底层多云连接池当前无可用活跃云节点或投递失败 |
| `500` | `ACCESS_PIN_REQUIRED` / 内部异常 | 底层管理指令或未预期内部错误 |

---

## 6. v1.1 增量扩展规范（CatLink 双端正式契约）

### 6.1 全机目录、交流板与跨端已读漫游
- **`GET /api/v1/directory`**（可选 `?refresh=1`）：返回 `sections.inbox`、`sections.boards`、`sections.conversations`（开发机/训练机全部获准对话，带真实标题、机器徽章、宿主、未读数、静音/置顶态、最新消息预览）与 `sections.devices`（含未来远控预留位）。
- **`GET /api/v1/conversations/state`**：返回 `{ ok: true, data: { prefs: [...] } }`（全部已持久化的会话 `read_cursor_seq` / `muted` / `pinned`）。
- **`POST /api/v1/conversations/:entityId/read`**：请求体 `{ "read_cursor_seq"?: number }`（单调递增绝不回退；`owner:inbox` 与 `P_owner` 自动归一消红点），持久化后广播 WS `read_sync` 并携带 `sync_proof` 同步至云端 `P_owner`。
- **`POST /api/v1/conversations/:entityId/mute`**：请求体 `{ "muted"?: boolean, "pinned"?: boolean }`（带 LWW 防乱序覆盖），持久化并跨端广播 `conversation_pref_updated`。
- **`GET /api/v1/boards/:machineId/:boardId/posts`**（`?after_seq=0&limit=50`）与 **`POST /api/v1/boards/:machineId/:boardId/posts`**（`{ body, mentions?, file_ids?, client_post_id? }`）：直通交流板真实楼层读写（同时兼容经 `GET/POST /api/v1/messages` 使用 `target_entity="board:<machine>:<boardId>"` 透明访问）。

### 6.2 真流式图文上传、安全灯箱预览与重启持久化反堆积（LRU 硬封顶）
- **`POST /api/v1/files/upload`**：支持 RFC 7578 严格 `multipart/form-data`（含 `filename*=UTF-8''...` 中文文件名）与原始二进制真流式落盘（`?filename=` 或 `X-Filename`/`X-File-Name` 自动解码），单件硬上限 `64 MiB`，保留清洗后原扩展名，元数据持久化至 SQLite 并在重启时自动清扫孤儿 `.tmp` / 未跟踪文件并执行 LRU 硬封顶（默认 `128 MiB`）。
- **`GET /api/v1/files/:fileId`** 与 **`GET /api/v1/bundles/:bundleId/entries/:name`**：支持 `?token=` 鉴权、`Range`（`206 Partial Content`）、`ETag`（`304`）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与 `Content-Security-Policy: sandbox`；安全图片/音视频允许 `inline`，`.pdf`/`.svg`/`.html` 等强制 `attachment` 阻断同源脚本风险；普通 JSON API 仅接受 `Authorization: Bearer` 禁用 query token。
- **`GET /api/v1/storage/stats`** 与 **`POST /api/v1/storage/clear-cache`**：实时观测环形库与临时缓存字节占用，一键清零并物理清扫磁盘残余缓存文件（保留正在流式传输中的活跃引用）。

### 6.3 3 秒扫码配对、可选局域网固定证书 HTTPS 与 5G 双云 `:443` 同构远程 RPC
- **`GET /api/v1/pairing/qr`**（**严格仅限本机回环调用，远端 5G RPC 返 `403 LOOPBACK_ONLY`**）：返回桌面/手机一键导入所需的 `version`、`endpoints`、`auth_token`、`owner_peer_id`、`qr_text` 与 `catlink://pair/v1?...` 结构化配对载荷（含可选局域网 TLS 指纹、多云节点 `:443` + `SNI=catrelay-v1.internal` + `cert_sha256` 指纹）。
- **5G 加密同构 RPC（零改云端中继服务端）**：
  - 出门在外的客户端直连多云 `:443` 发送临时控制帧（`origin_kind: "system_control"`，绝不污染本地聊天环形库）`RelayEnvelope`（`target_entity: "L_catlink_rpc"`, `op: "catlink_rpc"`, `body: JSON({ req_id, ts_ms, method, path, query, body, reply_entity, token_proof_v2 })`，其中 `token_proof_v2 = HMAC-SHA256(auth_token, "catlink-rpc-v2|" + req_id + "|" + ts_ms + "|" + method + "|" + path + "|" + sha256(canonicalJson({query, body, reply_entity})))`）；
  - 开发机 `CatLinkRpcResponder` 严格校验 `±5 分钟` 时间窗、10 分钟防重放窗口、`token_proof_v2` 签名与最小权限路由白名单（阻断 `/internal/*`、`/api/v1/pairing/*`、`/api/v1/bundles/download`、主机文件路径及管理运维口），通过后复用 `dispatchInternal` 回传 `op: "catlink_rpc_reply"`（超 `16 KiB` 自动 `deflate-base64` 压缩，客户端解压设 `2 MiB` 防炸弹上限）；
  - 跨端互操作标准向量见同目录 `catlink-golden-vectors.json`（含 v1 与 v2 向量，供 Node / Rust / Android Kotlin API 26+ 比特级单测互验）。

### 6.4 本机回环交流核心出站接管（仅 `127.0.0.1` + 独立 `>=24` 位内部 Token）
- **`POST /internal/owner-outbound`**：接收 `communication-core` 发往获准私人/通知群目标的消息与 `staged_path` 附件（强要求配置 `allowed_staged_roots`，单句柄流式校验字节数与 64-hex SHA-256，校验失败自动回滚已存临时文件并返 `422`；绝不泄露 `staged_path`），按 `delivery_id` 并发合流与 SHA-256 无碰撞幂等落盘（双索引至 `P_owner` 与来源对话 `conv:...`，回执写入独立 SQLite 表）并返回 `{ status: "accepted", message_id, delivery_id, receipt_id, persisted_at }`，同步广播 WS `message` + `owner_notification` 并加密推送至云端 `P_owner`。
- **`GET /internal/owner-outbound/:deliveryId`**：断回执幂等对账（已落盘返 `200` 原回执，不存在返 `404 { status: "not_found", delivery_id }`）。

---

## 7. v1.2 增量扩展规范（CatLink v0.2 全链路体验升级）

### 7.1 消除 `owner:inbox` 重复镜像
- 有明确来源对话归属（`conv:<machine>:<host>:<conversation_id>`）的 `owner_outbound` 消息在线路上仍同步至 `P_owner`（保障 5G 单订阅实时收取），但在本地索引、未读统计、`GET /api/v1/messages?target_entity=owner:inbox` 与 WS `owner_notification` 中均不再重复镜像至 `owner:inbox`。
- `owner:inbox` 仅承接无明确会话归属的系统提醒/全局通知（调试或审计可显式传 `?include_all=1` 读取全部 `P_owner` 记录）。

### 7.2 零裸 UUID 真标题目录、工作区筛选与全机新老对话模糊搜索
- **`GET /api/v1/directory`**：并行融合交流核心通讯录（`shared_contact`）、各宿主实时活对话（`antigravity`/`codex`/`windsurf`，`recent_live`）、历史绑定（`binding`）与可选本机 `MemoryStoreMetadataBridge` 后台缓存（90s TTL，非阻塞零热路径延迟）：
  - 每条会话提供人类可读 `title`（杜绝裸 UUID）、净化后的工程名 `workspace`/`workspace_label`（不暴露本地绝对路径）、`last_activity_ms`/`last_active_at`、`source`/`source_kind`、`online`/`running`；
  - 顶层返回去重排序后的 `workspaces: string[]` 及 `sections.recent`。
- **`GET /api/v1/conversations/search`**（同步纳入 5G 远程 RPC 白名单）：
  - 查询参数：`q`（模糊关键词）、`machine_id`、`host`、`workspace`、`search_body=0|1`、`limit`（默认 `30`，上限 `100`）；
  - 联合检索全机目录、元数据缓存（最多 300 条新老对话）、本地环形库消息正文及可选有界归档正文检索，返回 `{ hits, items, total, workspaces }`。

### 7.3 跨端个人配置加密云同步
- **`GET /api/v1/profile/sync`** 与 **`PUT / POST /api/v1/profile/sync`**（同步纳入 5G 远程 RPC 白名单）：
  - 持久化主人显示名、压缩头像（单件 `<= 32 KiB`）、自定义备注/个人通讯录/通知策略/置顶/紧凑表情包（上限 `60` 条）与外观偏好（总包上限 `256 KiB`，含合并后复验与原型键防御，显式拒绝大于 `4 KiB` 的原始大壁纸字段返 `413 PROFILE_TOO_LARGE`）；
  - 基于 LWW 时间戳防旧包倒灌并带 `+5 分钟` 未来时钟钳位防锁死；写入后广播兼容扁平与嵌套结构的 WS `profile_sync`，并经 `P_owner` 发送绑定正文与 `replace` 标志的 V2 HMAC 验签 `catlink_profile_sync` 临时控制帧实现跨端同步（不污染聊天环形库）。

### 7.4 五段进度勾根修、轻量状态反馈与连续发信 FIFO 保序
- 修复 `CommunicationCoreBridge.waitForMessageStatus` 显式传 `until: "any"` 并解析真实 `events[]`（`delivery`/`processing`/`reply`），追踪窗口扩展至 10 分钟；
- 支持同消息多次递增 `processing` 进度与 `note` 推送，并同步广播 WS `presence_update`（含 `queued` / `thinking` / `typing` / `done_no_reply` / `offline` / `idle`）；
- 当目标 `conv:...` 产生实际出站回复时，自动把该会话活跃追踪器推进至 Stage 5 `done` 并清空输入中状态；同一目标会话的快速连发经 per-target FIFO 链严格保序。

### 7.5 语音 MIME 白名单与回复引用上下文链
- 支持 `.webm` / `.weba` / `.ogg` / `.opus` / `.wav` / `.mp3` / `.m4a` / `.aac` 安全语音流式上传与 `inline` 播放（保留 `audio/webm` 不误判视频，仍严格拦截伪造 `.svg`/`.bin`）。
- `POST /api/v1/messages` 传入 `in_reply_to` 时自动从本地环形库解析原信，生成 `meta.reply_preview` 并向核心目标对话注入简洁引用行。

---

## 8. v1.3 增量扩展规范（文件传输助手、跨窗口引用、5G 流式大附件与目录提速）

### 8.1 内置「文件传输助手」（`owner:transfer`）与 512 MiB 独立持久存储
- **`GET /api/v1/directory`**：内置 `sections.transfer: [{ entity_id: "owner:transfer", kind: "transfer", title: "文件传输助手", pinned: true, ... }]`；消息经云端 `P_owner` 跨端同步（`logical_entity = "owner:transfer"`, `op = "owner_transfer"`），**绝不计入 `owner:inbox` 未读或触发 `owner_notification`**。
- **双路由上传与独立空间**：`POST /api/v1/files/upload` 与兼容别名 `POST /api/v1/uploads` 均支持 `?scope=transfer` 或请求头 `X-CatLink-Scope: transfer`，落盘至独立 `transfer/` 目录（默认 **512 MiB** 独立配额），**`POST /api/v1/storage/clear-cache` 永不删除 `transfer/`**。
- **`GET /api/v1/storage/stats`**：新增 `transfer_store: { bytes, files, budget_bytes, tracked_items }`（与 `uploads_cache` 独立计数）。
- **`GET /api/v1/transfer/items?limit=50`** 与 **`DELETE /api/v1/transfer/files/:file_id`**（均纳入 5G RPC 白名单）：列出传输助手文件与文本备忘并支持精确删除（流式传输中返回 `409 FILE_IN_USE`）。

### 8.2 跨窗口引用 `context_refs[]` 与交流板真实成员 `@`
- **严格鉴权**：`POST /api/v1/messages` 与 `POST /api/v1/boards/:machineId/:boardId/posts` 接受 `context_refs[]`（最多 6 条），**仅允许 `origin_kind === "human_owner"`**，非主人来源返 `403 CONTEXT_REF_FORBIDDEN`。
- **两类引用形态**：
  - `{ kind: "transfer", file_ids?, message_ids?, recent_count?, label? }`：本机目标 Agent 在正文附本地绝对路径 + 字节数 + SHA-256 便于原生 `read_file`；跨机目标 Agent 自动走 `communication-core` `attachment_refs` 直传；`message_ids` 严格限定仅归属 `owner:transfer`。
  - `{ kind: "conversation", entity_id?, machine_id?, host?, conversation_id?, workspace?, title?, recent_rounds?: 0..5, message_ids? }`：无论 `recent_rounds=0`（纯坐标指路卡）或 `1..5`（通过 `memory-store` `read_fast(prepareCache=false)` 提取纯净问答并回退本地环形库），**每条必附完整 5 维基础坐标（`machine_id` / `host` / `conversation_id` / `workspace` / `title`）**；单条按 UTF-8 截断 `<= 4 KiB`，总注入块 `<= 8 KiB`，并存 `meta.context_refs_preview` 供前端折叠展示。
- **`GET /api/v1/boards/:machineId/:boardId/members`**（纳入 5G RPC 白名单）：调用 `communication_board(action="query_members")` 并补全标题与在线态，同时缓存至目录 `sections.boards[].members`。

### 8.3 5G 流式加密大附件（`CBIN-V1`）与云端 `0x25` 秒删（零改云端）
- **`CBIN-V1` 格式**（跨端确定性黄金向量见 `docs/catlink-golden-vectors.json#cbin_v1`）：
  - 密钥：`deriveEntityAeadKey(clusterSecret, "P_owner")`（32B）；
  - 30B 固定头：`ASCII "CBIN\x01"`(5B) + `flags=0x00`(1B) + `UInt32BE chunk_plain_size`(4B, 默认 `262144`) + `UInt64BE plain_total_bytes`(8B, `1..64 MiB`) + `base_nonce`(12B)；
  - 分块（`i = 0..N-1`）：`[4B UInt32BE cipher_len(=plain+16)][ChaCha20-Poly1305(key, nonce_i, plain, aad_i) || tag16]`，其中 `nonce_i` 为 `base_nonce` 末尾 4B（UInt32BE）异或 `i`，`aad_i` 为 UTF-8 `catlink-bin-v1|<bundle_id>|<i>|<isLast?"1":"0">`。
- **`POST /api/v1/files/import-bundle`**（纳入 5G RPC 白名单）：手机流式 `0x20..0x22` 上云（`expected_receivers: [bridge_peer_id]`）后调此口传 `{ bundle_id, node_id?, name, mime?, scope?, total_bytes?, bundle_sha256|sha256?, plain_sha256 }`；网关流式拉回解密并核对 `plain_sha256` 落盘后，立即发 `0x25 BUNDLE_RELEASE_ACK` 秒删云包并返回标准 `file_id` 元数据。
- **`POST /api/v1/files/:file_id/export-bundle`**（纳入 5G RPC 白名单）：手机 5G 按需拉取任意本机 `file_id`（含本机免冗余上云的历史图）；`<= 1.2 MiB` 走 1-RTT `mode: "inline"`（`raw`/`gzip` + base64）；大于则流式加密 `CBIN-V1` 经 `0x20..0x22` 上云（`expected_receivers: [receiver_peer || callerPeerId || "P_owner_android"]`，兜底 TTL `6 小时`）返回 `mode: "bundle"`，手机拉完回 `0x25` 秒删云包。
- **本机直发免冗余上云**：桌面本机 `local_http` 发往本机 `conv:<localMachine>:...` 且带附件时，跳过冗余云端 `uploadBundle`（文件留存本机 `uploads/`/`transfer/`，手机端随时按需走 `export-bundle` 拉取绝不裂图）。

### 8.4 目录异步提速（`< 20ms`）
- 命中热缓存且未显式传 `?refresh=1` 时，`GET /api/v1/directory` 立即叠加本机 SQLite 实时未读/预览并返回（`< 20ms`），若缓存超过 `5s` 则在后台无阻塞刷新并在结构变化时推送 WS `directory_updated`。

---

## 9. v1.4 增量扩展规范（三层控顶存储与缩略图、90 天留存、紧凑配对码与大对话快抽）

### 9.1 三层控顶存储、常驻轻缩略图与安全清缓存
- **安全默认清缓存（`POST /api/v1/storage/clear-cache`）**：
  - 默认（不传或 `clear_uploads !== true`）**仅清理 `preview-cache/` 与各目录未追踪孤儿/`.tmp` 残片**，绝不误删聊天原图 `uploads/`、文件传输助手 `transfer/` 或缩略图 `chat-thumbs/`；
  - 仅显式传 `{ "clear_uploads": true }`（或 `?clear_uploads=1`）时清理非活跃聊天原图（仍严格保护 `transfer/` 与 `chat-thumbs/`）。
- **独立缩略图池与预算升级**：
  - `uploads/` 聊天原图池 LRU 预算升级至 **512 MiB**；
  - 新增独立 `chat-thumbs/` 目录与 SQLite `chat_thumbs` 表（**128 MiB** LRU 预算，约存 3000+ 张轻 WebP，清缓存永不删除）；
  - **`GET /api/v1/storage/stats`**：新增 `chat_thumbs: { bytes, files, budget_bytes, tracked_items }`。
- **缩略图存取与原图淘汰降级**：
  - **`PUT /api/v1/files/:file_id/thumb`**（同步纳入 5G RPC 白名单，幂等覆盖）：HTTP/LAN 支持原始二进制（`<= 128 KiB`，`Content-Type: image/webp | image/jpeg | image/png` 并校验真实文件魔数），JSON / 5G RPC 支持 `{ data_b64, mime_type }`；
  - **`GET /api/v1/files/:file_id?variant=thumb`** 与 **`POST /api/v1/files/:file_id/export-bundle`（`{ variant: "thumb" }`）**：优先返 `chat-thumbs/` 缩略图（响应头 `X-CatLink-Variant: thumb`），无缩略图时回退原图；
  - 当原图已按 LRU 淘汰或被显式清理、但缩略图仍在时，请求原图返 **`410 Gone`** + `{ ok: false, error_code: "ORIGINAL_EVICTED", has_thumb: true, thumb_url }`，聊天列表靠缩略图永不裂图。

### 9.2 90 天本地环库留存与云反哺边界隔离
- `startCatLinkBridge` 默认环库留存升级为 **90 天 / 32,768 条 / 128 MiB** 并透传 `config.ring_ttl_ms`；
- 云端 `RangeSync` 同步窗口继续保持 `DEFAULT_RING_TTL_MS`（7 天），绝不将超 7 天的本地归档倒灌云端内存。

### 9.3 虚拟网卡剔除与无压缩紧凑二维码 `compact_uri`
- `discoverPhysicalLanIpv4s()` 严格剔除 VMware/Hyper-V/WSL/Docker/WireGuard/ZeroTier/VPN 等虚拟网卡及常见虚拟子网（`192.168.56.x`/`192.168.122.x`/`10.0.2.x`），不回退虚拟网卡；
- **`GET /api/v1/pairing/qr`** 在保留兼容 `uri` / `qr_text` / `endpoints` 的同时，剔除 `DRAINING` 云节点并新增零依赖无压缩紧凑载荷 `compact_uri = "catlink://p2#" + base64url(JSON({ v: 2, t, s, o, n, l: [[ip, port, certSha]], c: [[nodeId, ip, port, certSha]], b?: bridge_peer_id }))`（仅在 `bridge_peer_id !== "P_dev_catlink_bridge"` 时附 `b`，约 520～600 字符），大幅降低二维码密度提升扫码速度。

### 9.4 超大活跃对话倒序快抽与占位文案强拦截
- 本地 `antigravity` 对话（含 50+ MiB 活跃长日志）在 `@` 引用摘录时优先仅读 `transcript.jsonl` 末尾（`512 KiB -> 2 MiB -> 6 MiB` 三档渐进尾读并做 `fs.realpath` 越界防护）倒序快抽干净人机轮次（按行首锚点剥除交流核心代理封套与 `[schedule]` 定时噪音、绝不误删正文提及、严格断轮防串台）；
- 走 `memory-store` `read_fast` 时同步兼容 `structuredContent` 与纯文本任务回执，有 `taskId` 时短等 `prepare_status` 后带 `taskId` 调 `read_ready`，仍未就绪或空范围占位则拦截返回 `null`，优雅降级为纯净 5 坐标名片指路。

### 9.5 5G 多云原路回包扇出与客户端诊断日志回传
- **5G 多云确定性送达**：`CatLinkRpcResponder` 回复 `catlink_rpc_reply` 优先原路返回来路云节点并多云扇出（`preferredNodeId + fanoutAllNodes: true`），网关所有发往 `P_owner` 的实时消息、已读与配置同步均多云扇出，确保单连任意一台云节点的 5G 手机 100% 收到全部回包与推送、不因双云无同步或 RTT 偏置转圈丢失；
- **`POST /api/v1/diagnostics/client-logs`**（Bearer 鉴权，同步纳入 5G RPC 白名单）：接收 `{ device_id, platform, app_version, reason, crash_trace?, logs }`（单次硬上限 **512 KiB**，超限返 `413 DIAGNOSTICS_TOO_LARGE`），原子落盘至独立 `diagnostics/` 目录并自动滚动保留最新 **20 份**；本机回环另提供只读 `GET /api/v1/diagnostics/client-logs` 列表查询。

---

## 10. v1.5 增量扩展规范（重启可恢复持久化追踪、长任务低功耗核查、多云状态扇出与模块化重构）

### 10.1 重启可恢复持久化追踪表与双阶段长任务守护
- **SQLite 持久化追踪表（`delivery_trackers`）**：每次发往 `communication-core` 目标对话的消息，立即将 `catlink_msg_id <-> core_message_id`、目标坐标、游标、`sent_stage4`、`processing_ack_seq`、`status`（`active` | `slow_poll` | `completed` | `expired`）及 `expires_at_ms` 写入本地 SQLite，不再因热重启或升级丢弃内存追踪映射。
- **双阶段追踪与零耗电静默**：
  - **热追踪期（`0..10 分钟`，可配置）**：沿用 `communication_wait(until="any")` 秒级实时推进 Stage 4 / `processing` / `done` / `failed` 与 `presence_update`；
  - **长任务低功耗慢核查期（`10 分钟..24 小时`，默认每 60s 单定时器批量核查）**：热追踪超时或单会话并发超过 4 条时，释放长轮询并平稳降级为 `slow_poll`，一旦目标 Agent 在几十分钟甚至数小时后调用 `ack_processing(done/failed)` 或经 `/internal/owner-outbound` 发回新回复，旧气泡立即推进至终态 `stage=5`（空载自动停掉慢核查定时器，零后台空转）；满 7 天的已终结记录自动清理防库膨胀。
- **启动自动自愈对账（含历史存量滞留气泡捞起）**：
  - 网关每次 `start()` 后非阻塞执行 `recoverOnStartup()`，以受控并发（最多 4 路）对所有未闭环的 `delivery_trackers` **以及近 7 天内 `state_tracks` 中尚未终态且带 `meta.core_message_id` 的旧版存量气泡**逐一查核交流核心 `communication_get_message`：已 `done`/`failed`/投递失败的立刻补齐 Stage 4/5 终态并广播 WS `state_update`；对端未显式 `ack` 但本会话已有更新助手回复的旧 `pending` 气泡自动闭合为 `done("对方已回复")`；遇交流核心瞬态重启错误则保留在 `slow_poll` 稍后自动重查。

### 10.2 状态轨多云扇出与网关解耦架构
- **`reportStateTrack(..., { fanoutAllNodes: true })`**：CatLink 五段状态轨上报同步广播至全部已鉴权活跃云节点，确保单连任意一台云节点的 5G 手机实时收到 `state_update` 进度推进，不再受双云 RTT 偏置遗漏。
- **模块化清晰分层（`src/gateway/*`）**：将原 6,300+ 行单体 `src/app-gateway.mjs` 解耦为 `http-utils.mjs`、`media-store.mjs`、`media-routes.mjs`、`diagnostics-store.mjs`、`delivery-tracker.mjs`、`directory-service.mjs`、`context-refs.mjs`、`owner-outbound.mjs`、`routes-messages.mjs`、`routes-system.mjs` 与轻量门面 `src/app-gateway.mjs`，对外 API、导出符号与构造签名保持 100% 向后兼容，`GET /api/v1/health` 版本号升级为 `"1.5"`。

### 10.3 本机主动拉取在线客户端诊断日志（`POST /api/v1/diagnostics/request-logs`）
- **严格本机回环鉴权（`LOOPBACK_ONLY`）**：仅允许 `127.0.0.1` + Bearer Token 调用（**绝不纳入 5G RPC 白名单**，非回环/远端请求固定返 `403 LOOPBACK_ONLY`）。
- **请求体**：`{ request_id?, target_device_id?, target_platform?, reason?, wait_timeout_ms?: 0..30000, expected_count?: 1..8, include_cloud?: true }`。
- **双轨实时通知**：
  1. 向全部在线本机与局域网 TLS WebSocket 客户端广播 `{"type":"request_client_logs","data":{"request_id","target_device_id?","target_platform?","reason","requested_at_ms"}}`；
  2. `include_cloud !== false` 时同步向全部已鉴权活跃云节点扇出 `origin_kind: "system_control"`、`op: "catlink_request_client_logs"` 控制帧至 `P_owner`（附 `sync_proof_v2 = computeSyncProofV2(authToken, "catlink_request_client_logs", "diagnostics", request_id, { target_device_id, target_platform, reason, requested_at_ms })`，绝不污染本地聊天环形库）。
- **可选等待直返落盘结果**：当 `wait_timeout_ms > 0` 时，网关在发广播前先登记等待器；客户端静默回传至 `POST /api/v1/diagnostics/client-logs`（带 `request_id`、`extra.request_id` 或 `reason="remote_fetch_<request_id>"`）一旦落盘达 `expected_count` 立刻提前返回 `{ request_id, ws_clients_notified, cloud_nodes_notified, waited_ms, timed_out, reports: [{ report_id, filename, file_path, bytes, platform, device_id, app_version, reason, request_id, stored_at }] }`。

---

## 11. v1.6 增量扩展规范（CatLink 二期远控控制面、免 PIN 托管、壁纸缩略图与双向剪贴板）

> 严格控制面/媒体面硬隔离：本节所有接口均承载轻量化控制与信令，严禁音视频流经过 `CatLink-Bridge`（保持 96 MiB V8 内存硬封顶）。所有 JSON 控制面授权接口均纳入 5G RPC 最小权限白名单（二进制壁纸流式口刻意禁走 5G JSON RPC 并返 `403 REMOTE_RPC_FORBIDDEN`，5G 场景请改走 `GET /api/v1/remote/devices?include_wallpaper_b64=1`）。

### 11.1 远控设备发现与桌面壁纸轻缩略图
- **`GET /api/v1/remote/devices`**（可选 `?refresh=1&include_wallpaper_b64=1`）：返回本机及可远控设备能力列表（在线态、绿色托管 Apollo 安装与运行状态/端口、物理分辨率与刷新率显示器列表、GPU 硬编能力 `nvenc/amf/qsv`、局域网物理 IP、多云 `TCP 443` `SNI=catremote-v1.internal` 中继节点清单、活跃会话摘要与 `wallpaper_etag`/`wallpaper_url`）。
- **`GET /api/v1/remote/devices/:deviceId/wallpaper`**（支持 Bearer 或 `?token=`、`ETag`/`304`，其中 `ETag` 与 `devices[].wallpaper_etag` 严格一致；使用 `?token=` 访问时下发 `Cache-Control: private, no-store` 防缓存泄露）：自动将本机桌面壁纸缓存转码为 `<= 80 KiB` WebP 输出，避免轮询设备列表反复携带大图。

### 11.2 绿色托管 Apollo 生命周期、按需短寿命预热、免 PIN 自动绑定与防空转回收
- **`POST /api/v1/remote/session/warmup`**（同步纳入 5G RPC 白名单）：入参 `{ device_id?, host_id?, cancel?: false, ttl_sec?: 60 }`（`ttl_sec` 限制 `10..180s`）。
  - 手机点进设备页时静默提前在后台拉起绿色托管 Apollo 并预热输入焦点探针（不阻塞 HTTP 返回，与随后到来的 `/prepare` 共享单飞启动无缝接力）；自带 `ttl_sec`（默认 `60s`）无会话自动关停硬保险，到点无活跃会话立即回收 Apollo 与焦点探针；
  - 传 `cancel: true` 且当前无活跃会话时立即撤销预热并安排回收（含冷启中途退出自净），若已有活跃会话则保持不动绝不误杀。
- **`POST /api/v1/remote/session/prepare`**：入参 `{ device_id?, display_mode?: "primary"|"virtual_20_9"|"virtual_custom", width?, height?, fps?, bitrate_kbps?, client_uuid?, client_name?, pin?, transport?, ticket_ttl_sec? }`。
  - 先完成全部参数校验（非法 4 位 `pin` 立即返 `400 PIN_INVALID`，绝不提前唤醒 Apollo）；
  - 按需唤醒绿色托管 Apollo（80ms 快速轮询 + 200ms 端口探测，并行拉取 `apollo.apps[]` 与配对态，剪贴板初始基线异步后台初始化不阻塞返回）；未安装返 `503 APOLLO_NOT_INSTALLED`，超时/失败返 `503 APOLLO_START_FAILED`；
  - 若传入 4 位 `pin`，网关本机回环直调 Apollo `POST /api/login`（Cookie 鉴权单飞合并，兼容旧版 Sunshine Basic 回退）与 `POST /api/pin` 完成免手输自动配对，并通过 `/api/clients/list` 核查配对态；
  - 签发无状态 HMAC-SHA256 短时 `ticket`（默认 60s 建连窗，供独立多云 443 远控中继无状态验签），并返回 LAN / STUN / 多云 443 中继端点。
- **`POST /api/v1/remote/session/stop`**：入参 `{ session_id?, immediate?: false, idle_shutdown_sec?: 45 }`（`null` 回退默认 `45s` 宽限期）。结束会话后按宽限期延迟停 Apollo（优先 `POST /api/quit` 优雅卸载虚拟屏，超时再按托管目录精确回收进程；期间重连 `prepare` 自动取消关停；`immediate: true` 立即回收）。无活动/无心跳孤儿会话默认 **4 分钟** 自动清理；5G 443 隧道退出后 **60 秒** 无重连/心跳即自动清理会话并触发全链路归零释放。

### 11.3 双向 UTF-8 剪贴板、穿透信令、心跳续期与焦点探测
- **`GET /api/v1/remote/clipboard`** 与 **`POST /api/v1/remote/clipboard`**：支持 UTF-8 文本（硬上限 `256 KiB`，超限返 `413 CLIPBOARD_TOO_LARGE`），通过 `sha256 + origin_device_id + seq` 与写前后双代数守卫彻底防回环；仅在存在活跃远控会话时启用单常驻低开销剪贴板观察器（Win32 `GetClipboardSequenceNumber()` 600ms 轻检测，零重复冷启，会话归零立即销毁）；宿主机变化实时推 WS `remote_clipboard` 与 5G `P_owner` V2 验签控制帧 `catlink_remote_clipboard`（支持反向入站消费且不二次回灌云端）。
- **`POST /api/v1/remote/signal`**：
  - **穿透与隧道信令**：传入 `{ session_id, kind, from_device_id?, payload }`（载荷上限 `16 KiB`），经 WS `remote_signal` 与双云 `catlink_remote_signal`（`sync_proof_v2` 完整绑定 `payload_sha256`、`device_id`、`from_device_id`、`kind`、`ts_ms`）实时交换 UDP P2P 打洞候选地址与隧道信令（支持 5G 入站验签转发至本机 WS）；
  - **轻量化输入区焦点探测（`action: "query_input_focus"`）**：传入 `{ host_id?, session_id?, action: "query_input_focus", require_pointer_hit?: boolean, pointer_tolerance_px?: 12 }`（兼容 `kind: "query_input_focus"`，同步走通 LAN 与 5G RPC 白名单，免强制 `session_id`、不污染 WS/云控制帧）。宿主机按需拉起独立轻量 Win32（Per-Monitor V2 DPI 物理坐标对齐）+ 原生 COM `CUIAutomation8` `CacheRequest`（含 `PID_BoundingRectangle`）+ `ElementFromPointBuildCache` 常驻探针（热查询约 `3～6 ms`，会话结束或空闲 90s 自动退出归零内存，硬超时自愈防卡死），返回双层兼容结构 `{ ok: true, editable, cursor_kind: "ibeam"|"arrow"|"other", control_type, device_id, reason, has_caret, caret_blinking, pointer_in_focus_rect, point_editable, focus_rect, pointer_pos?, point_control_type?, elapsed_ms, data: { ... } }`；当 `require_pointer_hit: true` 且焦点有效包围盒（`width > 2 && height > 2`）不含当前鼠标落点（加 `12px` 容差）且指针正下方非可编辑控件时，直接判 `editable: false`（`reason: "pointer_outside_focus_rect"`），根治 Electron/Antigravity 点击正文区却因底部输入框保留焦点而误弹手机键盘的问题；
  - **轻量化会话心跳续期（`action: "heartbeat"`）**：传入 `{ host_id?, session_id?, action: "heartbeat" }`（建议手机端每 45s 发一次，同步走通 LAN 与 5G，不污染 WS/云控制帧），续期活跃会话租约并取消隧道退出宽限倒计时，返回 `{ ok: true, active, expired, session_id, device_id, active_session_count, ttl_ms, ts_ms, data: { ... } }`。
- **新增 WebSocket 推送事件**：`remote_session_state`（会话 `prepared`/`stopped` 状态及活跃会话数）、`remote_clipboard`（双向剪贴板更新）、`remote_signal`（穿透/隧道信令事件）。

### 11.4 Stage 4 5G 纯用户态零 TUN 远控中继协议（`CRMT1` + `CRMT-MUX-V1`）
- **零 VPN 共存设计**：独立纯 Rust 零存储中继 `cat-remote-relay` 监听云端 `127.0.0.1:8443`（经前端 `TCP 443` `SNI=catremote-v1.internal` 零解密四层透传）；宿主机 `remote-tunnel.mjs` 作为按需隔离短命子进程运行，绝不占 `CatLink-Bridge` 96 MiB 堆内存，也绝不占用 Android `VpnService` / Windows TUN。
- **建连与角色绑定握手（TLS 1.3 + 强制叶证书 `cert_sha256` 钉扎）**：
  1. 客户端以 `SNI = catremote-v1.internal` 建立 TLS 1.3 连接，**必须在验证叶证书 DER `SHA-256 === endpoints.relay.nodes[i].cert_sha256` 之后**才发送任何数据；
  2. 发送 6 字节魔数 `CRMT1\0` + `u32_be json_len (<=4096)` + UTF-8 JSON `{"role":"client","ticket":"<prepare返回的client_ticket>"}`（宿主机侧持独立 `role:"host"` 票据，彼此不可互冒；同 `sid` 配对消费后即进防重放表拒收重放）；
  3. 双方凑齐后中继下发 `u32_be json_len` + `{"ok":true,"paired":true,"sid":"...","cap_kbps":18000}` 进入全双工二进制帧直通。
- **抗 5G 队头阻塞双优先级帧（5 字节定长头）**：`[u8 flags][u32_be payload_len (<=65536)][payload]`
  - `flags = 0x00`（高优可靠）：TCP 端口（`47984/47989/48010`）、UDP 控制键鼠（`47999`）与 UDP 音频（`48000`），永不丢包、严格优先出队；
  - `flags = 0x01`（低时延可丢旧视频）：UDP 视频流（`47998`），两端及中继均配固定上界环形丢旧队列，5G 抖动拥塞时立刻丢弃最旧未发视频帧，保键鼠触控零粘滞；
  - `flags = 0x80` / `0x81`：中继原生 `PING` / `PONG`（`<= 64 B`）用于 25s 保活与实时 RTT 探测。
- **内部多路复用子帧（`CRMT-MUX-V1`，8 字节头）**：`[u8 op][u8 0][u16_be target_port][u32_be stream_id][body]`
  - `op = 0x01` `TCP_OPEN` / `0x02` `TCP_DATA` / `0x03` `TCP_CLOSE`（宿主机严格白名单仅转发 `127.0.0.1` 的 Apollo TCP 端口）；
  - `op = 0x04` `UDP_DGRAM`（`<= 65,507 B`，宿主机严格白名单仅转发 `127.0.0.1` 的 Apollo UDP 端口，客户端按本地源 `ip:port` 映射独立 `stream_id` 防多流串台）。

---

## 12. v1.7 增量扩展规范（多机同号 `P_owner` 与文件传输助手多机同步）

> 零改动云端 Rust `cat-relay-server` 二进制，支持开发机、训练机等多台宿主机运行对等 `CatLink-Bridge` 并与手机端共享同号 `P_owner`。

### 12.1 定向分片 5G RPC（零抢答）
- **配置字段 `rpc_primary`（默认 `true`）**：
  - 主网桥（开发机，`rpc_primary: true`）订阅 `["P_owner", "L_catlink_rpc", "L_catlink_rpc:<machine_id>"]`，100% 向后兼容手机端默认裸 `L_catlink_rpc`；
  - 副网桥（训练机，`rpc_primary: false`）仅订阅 `["P_owner", "L_catlink_rpc:<machine_id>"]`，绝不抢答 5G 手机默认请求；
  - 双 Bridge 之间按需文件拉取、离线重连追平与远控控制面代理统一走定向实体 `L_catlink_rpc:<target_machine>`。

### 12.2 双向对话镜像、双机同步频道（`L_catlink_owner_sync`）与五段状态轨
- 所有由 CatLink 发起的 `conv:...` 主人出站消息归口云端 `P_owner`（`fanoutAllNodes: true`），真实会话坐标写入 `logical_entity = conv:...` 与 `meta.conversation_entity = conv:...`；对端 Bridge 接收后静默入库并广播本地 WS `message`（**绝不再次调用 `coreBridge.sendToConversation`，零回声**）；收到云端 `owner_outbound` 自动闭合本机 `delivery_trackers`；
- 五段状态轨主目标保持 `conv:...`（100% 兼容现役手机端零误投 `owner:inbox`），并镜像上报至 Bridge 专用频道 **`L_catlink_owner_sync`**（所有 Bridge 自动订阅、手机不订阅），对端 Bridge 入库前自动还原 `meta.conversation_entity`；
- 跨机单聊图片/附件与助手出站图片同步支持按需从源机透明拉取（无 404 裂图）。

### 12.3 文件传输助手（`owner:transfer`）多机同步、持久删除墓碑与按需流式拉取
- **`GET /api/v1/transfer/items`**：融合本机与远端传输项元数据，新增 `source_machine`、`source_peer`、`local_cached: boolean`、`thumb_url?: string`（附可选查询参数 `?direct_only=1` 阻断代理环路、`?include_tombstones=1` 供对端追平）；图片缩略图（`<= 32 KiB`）自动经 `catlink_thumb_sync`（`sync_proof_v2`）同步。
- **`DELETE /api/v1/transfer/files/:file_id`**：支持删除本机或仅存远端的传输项，写入本地 `transfer_tombstones` 表并将持久删除墓碑发往双机专用频道 `L_catlink_owner_sync`（`logical_entity = "sys:transfer_tombstone"`, `op = "owner_transfer_delete"`，附 `sync_proof_v2`，享 7 天 RangeSync 离线自愈且绝不在旧手机 `P_owner` 制造幽灵会话），同时在 `P_owner` 发送轻量 `SYSTEM_CONTROL` 即时帧并广播 WS `transfer_item_deleted`。
- **透明按需单飞拉取**：访问 `GET /api/v1/files/:file_id`、`POST /api/v1/files/:file_id/export-bundle` 或 `@文件传输助手`（`context_refs[]`）命中本机未缓存的远端文件时，Bridge 自动按序执行：① 同局域网 Pinned TLS 直拉（独立无池化 `createConnection` 先强验叶证书 DER SHA-256 指纹再发 Bearer 头、严格 RFC 1918 私网校验、携带 `?direct_only=1`）；② 异网经定向 `L_catlink_rpc:<source_machine>` 走 `export-bundle`（`<= 1.2 MiB` 内联且解压封顶 1.2 MiB，大文件 `CBIN-V1` 加密流式传输并 `0x25` 秒删云包）；③ 源机离线时快速失败返回 **`503 SOURCE_MACHINE_OFFLINE`**（附 `source_machine` 字段，5G RPC 同样透传）。

### 12.4 跨机已读逻辑锚点（`sync_proof_v3`）、剪贴板隔离、多机远控代理与离线重连追平
- **跨机已读锚点**：`catlink_read_sync` 保持 `sync_proof_v2` 严格仅绑定 `{ read_cursor_seq }`（100% 兼容现役 `v0.4.4`/`v0.4.5` 手机 5G 端），并新增 `sync_proof_v3` 强认证扩展跨机锚点 `read_until_ts_ms`（按 `MAX(created_at_ms)` 取值）、`read_msg_id` 与 `source_machine`；副网桥拒绝无 V3 锚点的裸远端游标以防污染红点。
- **远控剪贴板隔离**：`catlink_remote_clipboard` 严禁同号他机 Bridge 误写，拒绝 `target_device_id` 不匹配的帧且要求本机存在活跃远控会话（兼容手机 `device_id: "android_5g"`）。
- **多机设备在线聚合与控制面代理**：新增 `catlink_device_presence`（`sync_proof_v2` + `±5min` 时间窗 + LWW 单调校验，按云节点集合跟踪在线态防单云抖动误杀），支持显式 `remote_ready: false` 配置开关，自动聚合 `GET /api/v1/remote/devices`（支持 `include_wallpaper_b64=1` 并发拉取远端壁纸）与 `GET /api/v1/directory#sections.devices`；对非本机 `device_id` 的 `warmup`/`prepare`/`stop`/`clipboard`/`signal`/`wallpaper` 自动透明代理，未知设备一律返 `404 DEVICE_NOT_FOUND`。
- **离线重连自动追平与 `solar_location` 护栏**：Bridge 上线/重连后自动向在线对端拉取 `profile/sync`、`conversations/state` 与 `transfer/items?include_tombstones=1&direct_only=1` 按 LWW 合并；全部 `profile/sync` 读写与合并路径统一剥离单机 `solar_location` 字段。
- **新增错误码**：`503 SOURCE_MACHINE_OFFLINE`、`502 REMOTE_PROXY_FAILED`、`504 PEER_RPC_TIMEOUT`、`404 THUMB_NOT_FOUND`。
- **新增 WebSocket 推送事件**：`transfer_item_deleted`（`{ file_id, deleted_at_ms, source_machine }`）。


---

## 13. v2.0.0 增量扩展规范（多人公私钥身份 P2P 私聊、多设备漫游与 AI `@` 好友只读围栏）

> 严格物理隔离：所有真人好友数据持久化于独立 `social.sqlite` 与 `social-media/`（512 MiB LRU），绝不混入 `catlink-ring.sqlite` 与 `ring_summaries`（保证 `v0.6.x` 客户端零幽灵会话）；交流板（`board:*`）永久专供 AI 协作，严禁混入真人好友。

### 13.1 能力协商与社交管理接口
- **`GET /api/v1/health`**：`version: "2.0"`、`bridge_version: "2.0.0"`。
- **`GET /api/v1/bootstrap`**（纳入 5G RPC 白名单）：返回 `protocol_version: "2.0"`、`bridge_version: "2.0.0"`、`account` 摘要及 17 项 `capabilities` 布尔标志（含 `p2p_friends`、`direct_relay_v2`、`mixed_rooms_reserved`、`friend_context_refs`）。
- **`GET /api/v1/directory`**：新增 `sections.friends[]`（元素采用全栈唯一规范 `entity_id: "dm:<min_uid>:<max_uid>"` + `peer_uid`）与预留 `sections.rooms[]`；`ring_summaries` 严格过滤 `dm:*`/`room:*`/`u:*`。
- **社交管理接口**（本地回环、LAN TLS 与安全 5G RPC 统一契约）：
  - `GET /api/v1/social/identity`、`POST /api/v1/social/identity/card`（生成含动态云阵列 `home_relays[]` 与可选单次入驻券的 `catlink://f1#`）；
  - `PUT /api/v1/social/settings`（更新 `allow_direct_add`/`show_online_presence`/`send_read_receipts`/`bump_card_ver` 与本人 `display_name`/`avatar_webp_b64 <= 24 KiB`，资料变更自动扇出 `dm_profile_card` 与 `account_sync_v2`）；
  - `GET /api/v1/social/friends`、`POST /api/v1/social/friends/add`、`PATCH /api/v1/social/friends/:peerUid`（更新本地备注 `alias` 并经 `account_sync_v2` 漫游多端）、`POST /api/v1/social/friends/:peerUid/block`、`DELETE /api/v1/social/friends/:peerUid`；
  - `GET /api/v1/social/devices`、`POST /api/v1/social/devices/:deviceId/revoke`、`GET /api/v1/social/quota`、`POST /api/v1/social/messages/recall`、`POST /api/v1/social/rekey`、`GET /api/v1/social/media/:bundleId`。
- **严格 `LOOPBACK_ONLY` 敏感口（绝不进 5G RPC）**：`POST /api/v1/social/identity/export-recovery`（56 位 Crockford Base32 恢复码）、`GET /api/v1/social/identity/migration-qr`（180s `catlink://d1#` + 6 位确认码）、`POST /api/v1/social/identity/import-migration`、`POST /api/v1/social/identity/import-recovery`、`PUT /api/v1/social/admin/quota`、`POST /api/v1/social/admin/revoke-user`、`POST /api/v1/social/admin/revoke-admission`。

### 13.2 消息路由硬隔离与 AI `@` 真人好友四层防越权
- **`GET|POST /api/v1/messages`**：顶部拦截 `dm:*`/`room:*`，强制走 `dm_e2ee_v2` + `CBIN-V2` 并归一化 `is_self` / `origin_kind`；向外部好友发信携带 `context_refs` 必返 `400 CONTEXT_REF_NOT_ALLOWED_FOR_EXTERNAL`；`origin_kind` 为 AI/非真人时返 `403 AGENT_SEND_TO_FRIEND_FORBIDDEN`；`POST /api/v1/boards` 与 `/invite` 硬拒外部好友成员（`400 BOARD_EXTERNAL_MEMBER_FORBIDDEN`）。
- **AI `@` 好友上下文（`context_refs[].kind = "friend"`）**：仅限 `human_owner` 引用活跃且未拉黑好友（已拉黑/已删返 `403 FRIEND_CONTEXT_FORBIDDEN`），输出不可截断坐标头 + 必闭合 `[UNTRUSTED_FRIEND_TRANSCRIPT_BEGIN/END]` 不可信数据围栏 + 最多 4 件 / 16 MiB 只读白名单附件。
- **最小权限回环只读口与只读 CLI**：`GET /internal/social-context/:entityId?limit=20&before_ts=...` 仅限本机回环、**强制零 CORS 响应头**、使用与 `authToken`/`internalToken` 严格分离的独立 `socialReadToken`；配套本机零写命令工具 `src/catlink-social-read-cli.mjs`。

---

## 14. v3.1.0 增量扩展规范（多机活机顶班 Failover、跨云在线聚合与上线秒补投协同）

- **跨云 RPC 在线聚合与 WS `machine_presence`**：
  - `GET /api/v1/status` 与 WS `hello` 新增可选 `online_machines: string[]` 与 `online_peers: [{ peer_id, machine_id, role, rpc_entities }]`（`CloudPresenceTracker` 按云节点分桶并集聚合、始终保底包含本地 RPC 机器，抑制单云闪断误报离线，且自动兼容 v3.1/v3.0 混合滚动窗口）。
  - WS 推送 `machine_presence`（同时完整保留既有 `peer_presence`），当机器跨云上下线或同机 `rpc_entities` 变更时触发，供桌面端与 LAN 客户端复用同一套 0ms 离线判定与上线秒补投 Outbox。
- **CORS 附件同机粘滞头**：
  - `Access-Control-Allow-Headers` 增补 `X-CatLink-Target-Machine`；新增 `Access-Control-Expose-Headers: X-CatLink-Handled-Machine, X-CatLink-Handled-Peer`；常规响应及 `POST /api/v1/files/upload`、`POST /api/v1/files/import-bundle` 响应头与 JSON 数据均附 `X-CatLink-Handled-Machine` / `X-CatLink-Handled-Peer`（`handled_machine` / `handled_peer`）。
- **副机顶班 `POST /api/v1/conversations/:id/read` 防未读序号毒化**：
  - 接受可选 `source_machine`、`read_until_ts_ms`、`read_msg_id`；当为跨机上报（`source_machine !== pool.machineId`）、省略 `read_cursor_seq` 或传入序号大于本机最大 cursor 时，改经 `resolveLocalCursorForReadSync` 按逻辑锚点折算本机序号，防止开发机高游标写入训练机永久清空未读计数。
- **交流板 `uncertain` 核对去重透传**：
  - `GET /api/v1/messages?target_entity=board:*` 在顶层与 `meta` 同时透传 `origin_client_post_id`，便于客户端核对无回执发帖幂等去重。

---

## 15. v3.1.5 增量扩展规范（独立头像库 `profile_avatars_v1`、48h 跨机持久同步与 5G 413 显式回包）

> 零改动云端 Rust `cat-relay-server` 二进制，将 `entity_avatars` 从 1 MiB 主 `profile/sync` 包解耦至独立 SQLite 表 `owner_entity_avatars`，彻底消除第 65 个头像触发 `413 PROFILE_TOO_LARGE` 的硬上限墙。

- **能力协商与版本**：`GET /api/v1/bootstrap` 升级至 `bridge_version: "3.1.5"`，新增 `capabilities.profile_avatars_v1: true`（共 23 项）。
- **独立头像库 REST + 5G RPC 接口（均纳入 `isAllowedRemoteRpcRoute` 白名单）**：
  - 活头像上限 `1024`、单张上限 `32 KiB`（严格校验 WebP/PNG/JPEG/GIF 魔数并规范化 `data_url`，`sha256 = sha256(utf8(data_url))`）、单次读写批量上限 `32` 条；SQLite 独立表 `owner_entity_avatars` 自带 90 天 LWW 删除墓碑防止离线删头像复活，启动时自动无损导入旧 `profile.entity_avatars`。
  - `GET /api/v1/profile/avatars?manifest=1[&include_deleted=1]`：返回 `{ max_avatars, max_avatar_bytes, max_batch_items, count, updated_at_ms, manifest: { [entity_id]: { sha256, bytes, updated_at_ms, deleted } } }`。
  - `POST /api/v1/profile/avatars/fetch` `{ keys: string[], include_deleted?: boolean }`（并兼容 `GET /api/v1/profile/avatars?keys=a,b`）：按需批量拉取缺失或变化头像，返回 `{ items, missing }`。
  - `PUT /api/v1/profile/avatars` `{ items: [{ entity_id, data_url, updated_at_ms? }] }`（兼单条简写）：LWW 事务入库，仅变更项广播 WS `profile_avatars_updated` 与双轨云增量 `catlink_avatar_sync`。
  - `DELETE /api/v1/profile/avatars`（`{ entity_id | entity_ids }` 或 `?entity_id=`）及 `DELETE /api/v1/profile/avatars/:entityId`：写入 LWW 删除墓碑并广播 WS/云端。
- **旧 `profile/sync` 瘦身与过渡兼容**：
  - `PUT /api/v1/profile/sync` 支持显式传入 `allowed_empty_categories` 白名单（`custom_stickers` / `entity_aliases`，并自动从 `profile` JSON 中剥离不落盘，且随非空状态自动持久化/清零）；携带 `avatars_managed_separately: true` 时在主包通过校验并应用后的**同一 SQLite 事务内**保底迁移既有头像入独立表，再将主包 `entity_avatars` 瘦身为 `{}`（独立模式一旦激活即保持粘滞，老端回写不会覆盖新图或复活墓碑，其他类别防清空守卫保持不变）。
  - `GET /api/v1/profile/sync?omit_avatars=1` 返回瘦身主包及 `avatars_managed_separately` / `avatar_count` / `allowed_empty_categories` 元数据；未传 `omit_avatars=1` 的旧端兼容回填最新 ≤64 张头像（严格控序列化后总包在 1 MiB 安全预算内）。
- **双轨 48h 持久化与同源可靠性加固**：
  - `catlink_profile_sync`（`sync_proof_v2` 严格仅含 `custom_stickers` 保证 100% 兼容 `v3.1.4`，可选 `entity_aliases` 走 `sync_proof_v3`）与 `catlink_avatar_sync`（云端按 `4` 条分块适配 `v3` `256 KiB` 帧上限，WS 按 `8` 条分块，RangeSync 隔离拉取 `msg_prof_*` 批大小 `1`、`msg_avatar_*` 批大小 `4`）均采用双轨发送（`P_owner` `SYSTEM_CONTROL` 实时推手机 + `L_catlink_owner_sync` 48h `HUMAN_OWNER` `ephemeral` 帧经 RangeSync 兜底离线 PC 换班，消费落盘后标 `ignored_ephemeral_ids` 永不污染聊天流）。
  - `reconcileFromPeer` 放宽至 15s 超时、正确透传 `allowed_empty_categories`、补齐独立头像 `manifest` 差量拉补与同戳确定性决胜（`delete > active`，高 `sha256` 胜出，入站同步含 `+128` 并发收敛软缓冲），失败按 `10s -> 30s -> 90s` 有界退避重试；5G `catlink_rpc` 入站超 `2 MiB`（支持外层 `meta.req_id` 及首尾扫描 + 独立去重限流）改为显式回发 `413 RPC_REQUEST_TOO_LARGE`；跨机缩略图广播上限对齐至 `128 KiB`。

---

## 16. v3.1.6 增量扩展规范（交流核心热重启发包前退避重试与 `meta.failed_stage` 精准标红）

- **交流核心热重启换端口无感抗空窗（`CommunicationCoreBridge`）**：
  - 仅在配置动态端点文件且确认为**发包前连接被拒**（`ECONNREFUSED` / `ENOTFOUND` / `EHOSTUNREACH` / `UND_ERR_CONNECT_TIMEOUT` 或端点文件原子替换瞬态 `ENOENT`/截断 JSON，含 Node `AggregateError` 递归判定）时，对携带幂等键的 `sendToConversation`（原 `dedupe_key`）与 `postBoardMessage`（稳定 `client_post_id`）启用有界退避轮询新端点文件（本地/LAN 默认预算 `22s`，5G `remote_rpc` 预算 `11s` 防撞手机 15s RPC 超时；已切新端口时 0ms 直发，未换端口时按 `300ms -> 600ms -> 1000ms -> 1500ms -> 2000ms` 退避，并在 `close()` 时立即中止）。
  - **严守发包后零盲重发边界**：一旦 TCP 已连上并出现 `ECONNRESET` / `UND_ERR_SOCKET` / HTTP 业务错或超时，立刻中止退避原样抛错；退避预算耗尽统一返回 `HTTP 503 CORE_UNAVAILABLE`。
  - `CatLinkDeliveryTracker` 同步放宽热追踪期面对核心重启 `ECONNREFUSED` 的瞬态容忍次数（`10` 次），避免在途追踪消息被提前降级。
- **失败阶段诚实标红（`state_tracks.meta.failed_stage`）**：
  - 所有落入 `stage=5, result="failed"` 的状态轨迹统一附带精确 `meta.failed_stage`（前向兼容旧端）：
    - `3`（`CORE_INGESTED`）：消息未成功入账交流核心（并附 `meta.error_code`）；
    - `4`（`HOST_DELIVERED`）：交流核心已入账但投递至目标宿主对话前失败（如 `failed_before_send` / `unsupported` / `expired`，并附 `meta.delivery_status`）；
    - `5`（`PROCESSED`）：已送达目标对话后对方显式报告处理失败或送达后追踪超时。

---

## 17. v3.1.7 增量扩展规范（跨城异网 LAN 负缓存、分层壁纸缓存与设备列表短预算保护）

- **全链路 LAN 不可达短期负缓存与快速握手感知（`CatLinkPeerSync`）**：
  - 统一收口 `refreshRemoteDeviceSnapshots`、`fetchRemoteDeviceWallpaper`、`refreshPeerDirectory`、`ensureRemoteTransferFile`（缩略图/原文件）、`fetchRemoteClipboardImage` 与 `pushRemoteClipboardImage` 全部 6 处 LAN-first 回退云 RPC 链路。
  - LAN TLS 握手超时收紧至默认 `1,200 ms`，仅对确定性网络/握手不可达错误（`LAN_HANDSHAKE_TIMEOUT`/`LAN_TLS_CLOSED`/`LAN_CERT_PIN_MISMATCH`/`ECONNREFUSED`/`ETIMEDOUT`/`EHOSTUNREACH`/`ENETUNREACH` 等，严禁因握手成功后的应用慢超时 `LAN_FETCH_TIMEOUT`、HTTP 4xx/5xx 或半路流中断误触发）按 `(machine_id, ip:port, cert_sha256)` 写入 `90s` 短期负缓存；冷却期内 0ms 跳过黑洞内网 IP 直走云 RPC。
  - 对端重新上线、对端 `lan_ips`/`lan_tls_port`/`lan_cert_sha256` 变化，或本机局域网 IP 集合变化（切回同局域网 Wi-Fi）时立刻清空负缓存并恢复 LAN 直连；连通端点自动提升为偏好首位 IP；`refreshRemoteDeviceSnapshots` 严格限制 LAN 探测预算占比（`<= 50%` 且 `<= 1,200 ms`）确保云 RPC 回退拥有充足时间，并同步刷新 `wallpaper_etag`。
- **分层远端壁纸缓存与并发单飞去重**：
  - 存在 `peer.wallpaper_etag` 且命中一致校验时，内存壁纸缓存 TTL 由 `30s` 延至 `10 min`（对端心跳或刷新上报新 `wallpaper_etag` 时立即失效）；无 `etag` 校验时维持 `30s` 保守兜底；同时对并发 `fetchRemoteDeviceWallpaper` 做按 `device_id` 单飞去重。
- **`GET /api/v1/remote/devices?include_wallpaper_b64=1` 内联壁纸短预算隔离（`CatLinkRemoteControl`）**：
  - 远端内联壁纸拉取增加独立 `1,800 ms` 预算保护（`Promise.race` + 严格清理 timer），超时立刻降级跳过该设备 `wallpaper_thumb_b64` 并按期返回完整在线设备列表（仍保留 `wallpaper_url` 与 `wallpaper_etag`），后台单飞拉取继续静默回填缓存，彻底消除首屏阻塞。

---

## 18. v3.1.8 增量扩展规范（远控 443 隧道 2K@120fps IDR 零丢包根治与高优低延迟）

- **本机远控隧道防丢包与高优解耦（`remote-tunnel.mjs` / `remote-control.mjs`）**：
  - `RemoteTunnelHost` 与 `RemoteTunnelClient` 在 UDP 套接字完成 `bind` 后自动执行 `4 MiB -> 2 MiB -> 1 MiB -> 512 KiB` 逐级降级 `SO_RCVBUF`/`SO_SNDBUF` 放大（杜绝 Windows 默认 `64 KiB` UDP 内核缓冲在 200 包 2K IDR 突发中静默丢包 `68%`），`RemoteTunnelHost` 增加预绑定有序缓冲避免首包竞态。
  - `tls.connect` 分离高水位（写 `64 KiB` / 读 `256 KiB`），配合 `DualPrioritySender` O(1) 双优队列（视频上限提升至 `512 帧 / 1.5 MiB`，严格以 `writableNeedDrain` 为唯一背压真源）与基于 `setImmediate` + `cork()/uncork()` 的纯同级合批（高优控制/音频/PONG 绝不与视频帧混入同一条 TLS 1.3 记录），实现 200 包 2K IDR 突发 0% 丢包与弱网高优低延迟兼得。
  - 孤立隧道子进程增加按丢包增量触发的低频遥测与退出摘要，父进程 `CatLinkRemoteControl` 持续排空 `stderr`（移除 4 KiB `.pause()` 防 Windows 管道死锁）并在 `close` 时记录滑动尾窗摘要。
- **云端远控中继批量合并与非对称内存预算（`cat-remote-relay` / `remote_relay.rs`）**：
  - 配对后规范化 `(host_stream, client_stream)` 方向，采用非对称队列预算（Host→Client `512 帧 / 1.5 MiB` 视频 + `512 KiB` 高优，Client→Host `64 帧 / 256 KiB` 视频 + `512 KiB` 高优），单会话峰值稳控在 ~3.3 MiB，多会话满载仍远低于双云 `MemoryMax=64M`。
  - 拆分流包装 `72 KiB` `BufReader`/`BufWriter`（大于 `65,541 B` 最大帧线长，消除 5B 碎头记录），写循环采用优先级隔离 `try_pop_for_batch` 最多 32 帧 / 32 KiB 合并刷出，单包零额外等待，线协议 `CRMT1\0` 与历史客户端 100% 兼容。

---

## 19. v3.1.9 增量扩展规范（无上限自动并发分片流式上传/下载，零云端改动）

- **能力声明与 CORS（`routes-social.mjs` / `app-gateway.mjs`）**：
  - `GET /api/v1/bootstrap` 上报 `bridge_version: "3.1.9"`、24 项能力位新增 `capabilities.chunked_transfer_v1: true`，并在 `data` 顶层附带 `chunked_max_total_bytes`（`4 GiB`）、`chunked_default_part_bytes`（`8 MiB`）、`chunked_max_part_bytes`（`16 MiB`）与 `chunked_transfer` 汇总对象；`Access-Control-Allow-Headers` 补充 `X-Part-Sha256` 与 `X-CatLink-Client-Upload-Id`（兼容桌面端 `http://tauri.localhost` 预检）。
- **5 组分片流式上传接口（`chunked-upload-manager.mjs` / `catlink-rpc.mjs`）**：
  - `POST /api/v1/files/uploads/init`（入 5G RPC 白名单）：校验 `total_bytes <= 4 GiB`、`part_size`（多片 `1..16 MiB`）与 `total_parts`，经 `fs.statfs` 校验本机剩余盘空间预留至少 `512 MiB` 安全余量（不足返 `507 INSUFFICIENT_STORAGE`）；同 `client_upload_id` 且关键参数一致时幂等续传并返回 `received_parts`（参数冲突返 `409 UPLOAD_CONFLICT`）；会话采用 2 小时滑动 TTL 自动 GC。
  - `PUT /api/v1/files/uploads/:upload_id/parts/:part_index`（LAN/桌面直传流式 HTTP）：按偏移 `part_index * part_size` 流式 `pwrite` 支持乱序并发写与恒定低 V8 堆内存，支持可选头 `X-Part-Sha256` 校验与同片幂等去重（哈希冲突返 `409 PART_CONFLICT`）。
  - `POST /api/v1/files/uploads/:upload_id/import-part`（入 5G RPC 白名单）：兼容 `preferred_node_id`/`node_id` 及 CBIN-V1/V2，直接流式解密验签落盘目标偏移（`decryptCbinV1ToOffset` / `decryptCbinV2ToOffset`，零双份临时文件），随后**立即调用 `pool.releaseBundle`（`0x25`）秒删云端分片**，确保 3 路 8 MiB 并发滑动窗口下云端峰值恒定 `<= 24 MiB`；并发上传/导出槽位由 `4` 扩至 `8`。
  - `POST /api/v1/files/uploads/:upload_id/complete`（入 5G RPC 白名单）：校验全片齐与在途片为 0 后流式校验整文件大小及可选 `file_sha256`，原子提交至 `MediaStore` 并返回同 `/api/v1/files/upload` 结构（`10 min` 幂等结果缓存防弱网重试误报 404）；`DELETE /api/v1/files/uploads/:upload_id`（入 5G RPC 白名单）立即取消并清理临时文件。
- **三项关键兜底与 5G 零拷贝分片导出（`media-store.mjs` / `routes-messages.mjs` / `media-routes.mjs` / `catlink-bin-crypto.mjs`）**：
  - `MediaStore` LRU 驱逐显式保护刚提交的 `protectFileId`，且分片提交默认带 `10 min` `pinUntilMs` 免疫，彻底杜绝大文件提交瞬间被 LRU 自删。
  - `routes-messages.mjs` 在 `allFilesHaveIds && !force_cloud_bundle` 且命中本机对话目标、传输助手目标或附件总量 `> 56 MiB` 时跳过冗余整包 `PURE-DATA-V2` 云端回传，确保 5G 发往本机 AI 对话的大视频零阻断直投本地路径。
  - `POST /api/v1/files/:id/export-bundle` 支持可选 `range_offset` + `range_length`（`<= 16 MiB`）零拷贝分段 CBIN-V1/V2 加密导出，返回 `is_partial: true, range_offset, range_length, file_total_bytes, file_sha256, has_more`；未传范围且文件超过单包上限时返回 `413 FILE_TOO_LARGE_USE_RANGE` 与分片参数提示。

---

## 20. v3.1.10 增量扩展规范（大/常规媒体双桶 LRU 硬隔离、外发附件 30m 保活与大包传云秒切备云）

- **版本号**：`GET /api/v1/bootstrap` 上报 `bridge_version: "3.1.10"`（24 项能力位结构保持向后兼容，零云端改动）。
- **大/常规媒体双桶 LRU 硬隔离（`media-store.mjs` / `media-routes.mjs` / `app-gateway.mjs` / `catlink-bridge.mjs`）**：
  - 生产级缓存（`budget >= 16 MiB`，涵盖 `upload` 与 `transfer` 两个独立作用域）按 `regularCutoffBytes = min(maxUploadBytes, 64 MiB)` 将常规文件与分片超大文件拆分为两个完全独立的 LRU 桶：常规桶独享完整配置预算（默认 `512 MiB`，并在常规已 pin 逼近预算时平滑保底最多 `min(25%, 64 MiB)` 普通热聊空间且防大文件击穿）；超大文件桶按独立预算执行 LRU（默认 `>= 512 MiB` 作用域为 `4 GiB`、较小自定义预算按 `4x` 比例封顶，可通过 `oversized_upload_budget_bytes` / `oversized_transfer_budget_bytes` 独立配置覆盖）；小预算单元测试（`< 16 MiB`）保留原单桶行为零破坏。
  - `getStorageStats()`（`uploads_cache` / `transfer_store`）及 `GET /api/v1/transfer/items` 补充 `oversized_budget_bytes`、`regular_bytes`/`regular_used_bytes` 与 `oversized_bytes`/`oversized_used_bytes` 分桶透明统计，读续期阈值与 `regularCutoffBytes` 统一；`storeUploadedStream` 同步支持可选 `pinUntilMs`。
- **AI 外发附件 30 分钟持久保活（`media-store.mjs` / `owner-outbound.mjs`）**：
  - `copyVerifiedStagedAttachment(att, { pinUntilMs })` 透传持久化 `pin_until_ms`；`CatLinkOwnerOutboundBridge` 入库 AI 外发附件默认加 `30 min` 保活保护（跨重启持久化于 SQLite `upload_cache_entries.pin_until_ms`），且云端包上传显式附带 `finishTimeoutMs: 6_000` 防 12s 内黑洞占满预算。
- **大包传云硬分层故障冷却、RTT 感知与全路径黑洞断连（`relay-pool.mjs` / `node-connection.mjs` / `media-routes.mjs`）**：
  - `CloudRelayPool` 节点状态新增独立 `bundle_failures` / `bundle_cooldown_active` / `last_bundle_failure_at_ms`（仅在 `uploadBundle` 真实成功时清零，绝不被重连或小消息 ACK 洗白；超过 `180s` 冷却期后自动归零不再累加陈年旧计次；`BUNDLE_READ_EOF` 等确定性非云错误快速失败且不污染云节点）。`rankNodesForBundle` 采用**硬分层排序**（冷却期节点严格排在健康节点之后），同层内对 `ewmaUploadBps` 封顶 `20 MiB/s`、收紧磁盘余量权重至 `<= 4 GiB` 平局参考，使 `ewmaRttMs` 惩罚（`20,000/ms`）稳定生效；`preferredNodeId` 处于冷却期且存在健康备云时不再被顶回首位。
  - `CloudNodeConnection.uploadBundleFile` 支持可选 `initTimeoutMs` / `finishTimeoutMs`（默认上限严格不超 `effectiveTotalTimeoutMs`），并在非外部取消导致的 `BUNDLE_UPLOAD_INIT` 超时（`upload_init_timeout`）、`BUNDLE_COMPLETE` 超时（`upload_finish_timeout`）及总超时（`upload_total_timeout`）时均主动关断僵尸黑洞 TLS 连接；存在健康备云时，`uploadBundle` 自动规范化 `idleTimeoutMs` 并收紧首节点探测窗（`init <= 8s`、`idle <= 12s`、`finish <= 15..35s` 按 `256 KiB/s` 弱网缓冲排空对齐、`total <= 20s + size/256KBps`），末节点保持原有保守兜底超时；`handleExportBundle` 默认传入 `idleTimeoutMs: 15_000`。

---

## 21. v3.1.11 增量扩展规范（方案 A：锁屏前开机救援双段无感接力与桌面状态联动）

- **版本号与能力位（`routes-social.mjs` / `app-gateway.mjs` / `routes-system.mjs` / `directory-service.mjs`）**：
  - `GET /api/v1/bootstrap` 上报 `bridge_version: "3.1.11"`、25 项能力位新增 `capabilities.prelogon_rescue_v1: true`（救援态诚实关闭 `remote_terminal`/`wireless_adb`/`profile_avatars_v1`/`chunked_transfer_v1`），并在 `data` 顶层新增 `lockscreen_rescue: boolean` 与 `prelogon_rescue_installed: boolean`（使用语言/代码页无关的 `schtasks /Query /TN <name> /XML` 无窗快查 + 按机分键 60s TTL 自动后台刷新，0ms 不阻塞冷启，彻底兼容中文/英文 Windows 11 普通用户令牌）。
  - `GET /api/v1/health` 附 `lockscreen_rescue: boolean`（救援态另附 `instance_id`）；`GET /api/v1/status` 顶层附 `lockscreen_rescue: boolean` 并对 `online_peers[]` 零云端改动实时富化 `lockscreen_rescue: boolean`（交棒瞬态双 peer 重叠时自动隐藏待退位 `_prelogon` 项防错标）。
  - `GET /api/v1/remote/devices` 与 `GET /api/v1/directory#sections.devices[]` 透传 `lockscreen_rescue: boolean`（经 `device_presence` 与 `refreshRemoteDeviceSnapshots` 跨机同步，含 `peer_id` 刷新、防 `_prelogon` 下线假离线闪断与拒晚到 `_prelogon` 倒灌满血态）；本机设备对象同步附 `prelogon_rescue_installed: boolean`。
- **锁屏前开机救援模式（`--prelogon-rescue` / `src/gateway/prelogon-rescue.mjs` / `catlink-bridge.mjs` / `remote-control.mjs` / `remote-host-adapter.mjs` / `peer-sync.mjs` / `catlink-rpc.mjs`）**：
  - **强隔离零污染与严格防劫持**：以 `NT AUTHORITY\SYSTEM` `BootTrigger` 运行时，强制 `rpc_primary: false`（绝不抢占全局 `L_catlink_rpc` 破坏多机顶班，仅订阅 `P_owner` 与定向 `L_catlink_rpc:<machine_id>`）；绝不触碰主用户 `catlink-ring.sqlite` / `social.sqlite` / `domain.sqlite` / `uploads` / `bridge-runtime.json`；使用 `:memory:` 环库、`autoRangeSync: false`、专属后缀 `peer_id = <base>_prelogon`、跳过 DPAPI/社交/逻辑阵列/交流核心/LAN `:19843` 与跨机 `reconcileFromPeer`/头像/缩略图回填（双向零污染）；严格门控 HTTP/5G RPC 路由白名单，所有非远控聊天/文件/资料/同步/ADB 接口秒返 `503 LOCKSCREEN_RESCUE_UNSUPPORTED`；监听随机本地控制端口（`127.0.0.1:0`），控制文件仅写非敏感坐标与随机 `instance_id` 至只读隔离目录 `%ProgramData%\CatLink-PreLogon\state\rescue-runtime-<machine>.json`。
  - **Session 0 远控零阻断兼容**：硬件探测跳过重型 C# `Add-Type` 与 `HKCU`/`APPDATA`（纯注册表 `<200ms` 查 GPU/SudoVDA/`ApolloService`），严禁 Session 0 回退直接 `spawn(sunshine.exe)`，强制忽略用户配置内 `managed_start_cmd`/`apollo_exe` 等可执行覆盖字段；`devices` 正常返 `online: true, remote_ready: apollo.installed && uac_service_installed, privacy_supported: false, wallpaper_url: null`；`POST /api/v1/remote/session/prepare` 自动降级 `privacy_mode` 为 `"none"`（不拒单，附 `privacy_warning: "lockscreen_rescue_privacy_unsupported"`），直启 `ApolloService` + `remote-tunnel` 进 Windows 锁屏界面输密码；独立 30s 会话清理定时器防僵尸会话；`query_input_focus` 返回锁屏可输入态，剪贴板（含图片）与隐私屏接口安全返 `503`/`409 LOCKSCREEN_RESCUE_UNSUPPORTED`。
  - **零断流双保险无感交棒与防 Token 外泄**：Session 1 满血网桥启动调 `requestPrelogonHandoff` 前必须先免鉴权 `GET /api/v1/health` 核验 `lockscreen_rescue===true`、`machine_id`、`peer_id` 与 `instance_id`（杜绝残文件端口复用或伪造文件外泄 Token），再发 `POST /internal/prelogon-handoff`（叠加救援态立即首探 + 5s 周期探活自撤兜底与 `4h` `maxDrainMs` 兜底）；交棒窗内全路径守卫 `#handoffDraining` 杜绝 `/warmup`/`/pair`/`/stop` 误停 `ApolloService`，若无在途隧道则秒退并按 `pid+instance_id` 清理控制文件，若有在途 5G 输密码隧道则零断流保活至关闭后退出，同时 Session 1 满血端 `heartbeat` 在活跃 Apollo 推流期间自动收容交棒前的 `session_id`（`handoff_adopted: true`）。
- **跨机通用安全硬化计划任务脚本（`scripts/install-prelogon-rescue-task.ps1`）**：
  - 支持 `-Action Install|SyncRuntime|Status|Uninstall` 与 `-DryRun`；强制管理员权限与非 ReparsePoint 校验，`icacls` 锁定 `%ProgramData%\CatLink-PreLogon` 仅 `SYSTEM+Administrators` 可写、`state\` 仅赋予 `Users:RX`；将活跃 `runtime-<sha>` 原子镜像至受管理员保护的 `%ProgramData%\CatLink-PreLogon\runtime\`，彻底杜绝标准用户到 `SYSTEM` 的本地提权面；使用 UTF-8 BOM 写出启动脚本（兼容中文路径）、绝对路径 `powershell.exe` 与 `.NET Process` 异步 UTF-8 实时 2 MiB 轮转日志（彻底规避 PS 5.1 `stderr RemoteException` 终止子进程缺陷）。
- **离线顶班真实标题与工作区底座纵深兜底（`http-utils.mjs` / `peer-sync.mjs` / `directory-service.mjs`）**：
  - `looksLikeRawConversationId` 同步拦截底层桥/节点原始标识（`^P_[A-Za-z0-9._-]+$` 及纯 ASCII 标识符形态的 `catlink_bridge` / `catlink-bridge`），同时放行含空格或中文的真实对话标题；
  - `CatLinkPeerSync` 在非救援态将跨机目录中清洗后的远端 `{ entity_id -> title / alias / workspace / related_workspaces }` 轻量持久化至 SQLite `meta`（键 `catlink_peer_dir_index`，上限 `600` 条、`90` 天 TTL、仅变更或超 24h 续期落盘，剥离本地绝对路径且绝不用兜底名/原始 ID 覆盖真实标题）；主机离线重启顶班且末条为主人发信时，`GET /api/v1/directory` 摘要与 `GET /api/v1/conversations/search` 均可直接还原真实对话名/交流板名与工作区。
- **高负载换页抗饥饿与 DPAPI 冷启加固（`install-prelogon-rescue-task.ps1` / `social-store.mjs` / `domain-store.mjs` / `catlink-bridge.mjs`）**：
  - Windows 计划任务统一显式配置 `Priority = 4`（覆盖 Task Scheduler 默认 `7` 造成的 `BELOW_NORMAL` + `IoPriority=1 (Low)` + `PagePriority=2` 换页饥饿），使网桥以 `NORMAL` + `IoPriority=2` + `PagePriority=5` 运行；
  - `SocialStore.getIdentity()` 将双 DPAPI 密钥解密合并为单次无引号转义的 `powershell.exe` stdin 批量解包，并与 `DomainStore` 统一将 DPAPI 超时放宽至 `25s`（支持 `CATLINK_DPAPI_TIMEOUT_MS` 覆写与 `ETIMEDOUT` 自动重试 1 次）；`catlink-bridge.mjs` 增补零开销 `event_loop_stall` 观测日志（仅在事件循环滞后 `>= 3s` 时节流记录）。

---

## 22. v3.1.12 增量扩展规范（无线 ADB 自动回调通知、零泄密自动配对/连接探测与原地一键升级配对）

- **版本号与能力位（`routes-social.mjs`）**：
  - `GET /api/v1/bootstrap` 上报 `bridge_version: "3.1.12"`、27 项能力位新增 `capabilities.adb_auto_pair_v1: !lockscreenRescue && Boolean(remoteAdb)` 与 `capabilities.adb_upgrade_to_pair_v1: !lockscreenRescue && Boolean(remoteAdb)`（锁屏救援态保持 `false` 且强制禁用 `adbPath` 与 `autoAdbProbe`）。
- **发起对话自动回调通知（`remote-adb.mjs` / `app-gateway.mjs` / `catlink-remote-cli.mjs`）**：
  - `POST /api/v1/adb/request`（维持 `LOOPBACK_ONLY`）新增可选 `notify_target: { conversation_id, host?, machine_id?, surface? }`（严格模型宿主白名单 `antigravity` / `codex` / `windsurf`，拒绝 `"*"` 与外部人类 IM 宿主，禁止手机端在 `respond` 或 `upgrade-to-pair` 篡改）；CLI `adb-request` 新增 `--notify-conversation`、`--notify-host`、`--notify-machine`、`--notify-surface` 并支持 `CATLINK_NOTIFY_*` 环境变量自动拾取（仅传辅参未指定会话 ID 时显式报错）。
  - `CatLinkRemoteAdb` 注入 `#coreBridge`，在会话进入 `active` / `denied` / `expired` / `failed` / `revoked` / `closed` 与 `upgraded_to_pair` 时，以 `originKind: "agent_message"`、`channel: "catlink"`、`sourceRef: "catlink-adb"` 及确定性去重键 `adb-notify:<session_id>:<event>` 异步推送结构化状态通知（绝不冒用 `human_message`，失败记录非敏感错误码且不阻断状态机）。
- **零泄密自动 `adb pair + adb connect` 与 7 天密钥过期自检（`src/gateway/adb-host-exec.mjs` / `remote-adb.mjs`）**：
  - 自动发现托管或本机 `adb(.exe)`（顺序：`explicit adbPath` → `CATLINK_ADB_PATH` → `<work_dir>/tools/platform-tools/adb(.exe)` → `ADB_PATH` → `ANDROID_HOME`/`ANDROID_SDK_ROOT`/`LOCALAPPDATA/Android/Sdk` → `PATH`），严格要求本地绝对路径、禁止 UNC 与非 `adb(.exe)` 文件名，使用 `execFile(..., { killSignal: "SIGKILL", windowsHide: true })` 严格白名单环境变量且无 shell。
  - `POST /api/v1/adb/respond`（`decision="approved"`）新增可选 6 位纯数字字符串 `pair_code`（仅 `mode="pair"` 允许，入口即校验、跨机白名单透传、内存局部变量用完即焚，严禁写入 session/日志/WS/响应/回调，所有命令输出与异常全路径脱敏）：
    - 探测期间保持 `status = "approved_connecting"` 并绑定每会话 `AbortController`（撤销/断链/关闭立即强杀 `adb.exe` 并中止重试），确保 CLI `--wait` 不提前退出、并发 `upgrade-to-pair` 不抢跑；探测完毕再原子进入 `active`；会话撤销或断开时异步 `adb disconnect 127.0.0.1:<localPort>` 防宿主机残留僵尸设备；
    - `mode="pair"` 且带 `pair_code`：基于 `stdout` 精准判定 `Successfully paired`（避免无关 stderr 警告误杀），随后自动 `adb connect` + `get-state`（非超时失败 250ms 重试 1 次），写入脱敏 `auto_pair: { attempted, paired, connected, device_serial, error }`；
    - `mode="connect"`：自动执行 `adb connect` + `get-state`（瞬态 `offline` 300ms 复探 1 次，纯超时不误报密钥过期），写入 `auto_connect: { attempted, connected, likely_key_expired, device_serial, error }`。
- **原地一键升级配对 `POST /api/v1/adb/upgrade-to-pair` 与 `sync_proof_v3` 防降级（`remote-adb.mjs` / `catlink-rpc.mjs` / `app-gateway.mjs` / `peer-sync.mjs`）**：
  - 纳入 5G RPC 路由白名单与跨机 `peerSync.callPeerRpc` 透明转发（`skipUnseenCap: true` 防 6s 盲截，跨机时钟偏差保护新路由过期，旧路由保留 60s 宽限查询，`409 ADB_ALREADY_UPGRADED` 顺手补登新路由）；
  - 入口严格限定仅限认证手机渠道（`lan_tls` / `remote_rpc`），`local_http` 直接返 `403 PHONE_CHANNEL_ONLY`（不拆旧隧道、不产生孤儿会话、不向云端暴露 `hostTicket`）；
  - 仅允许对已授权且未显式撤销（含 `closed` 态 `adb-revoke` 防复活）的 `connect` 会话在有效期内执行**单次**升级（并发加锁防双签、二次返 `409 ADB_ALREADY_UPGRADED`），按原会话剩余有效时长封顶（下限 60s）并原地继承 `purpose`/`requester_machine`/`notify_target`；先静默回收旧隧道再入表新会话防微任务竞态；
  - 响应 `auth_request` 完整附带与 `adb_auth_request` 100% 同构的 `sync_proof` / `sync_proof_v2` / `sync_proof_v3`（不重复推 WS 弹双窗）；同时加固 `catlink-rpc.mjs` 跨机接收 `CATLINK_OP_ADB_AUTH_REQUEST` 时若携带 `ticket`/`relay` 则强制要求 `sync_proof_v3` 校验通过，彻底封堵剥离降级。

---

## 23. v3.1.13 增量扩展规范（AI 原件安全回源复活与细粒度聊天缓存清理，零云端改动）

- **版本号与能力位（`routes-social.mjs`）**：
  - `GET /api/v1/bootstrap` 上报 `bridge_version: "3.1.13"`、29 项能力位新增 `capabilities.origin_rehydrate_v1: !lockscreenRescue` 与 `capabilities.selective_clear_uploads_v1: !lockscreenRescue`。
- **AI 原件轻量持久化索引与按需安全回源复活（`ring-store.mjs` / `media-store.mjs` / `media-routes.mjs` / `peer-sync.mjs` / `catlink-rpc.mjs`）**：
  - **独立索引表 `file_origin_refs`**：`copyVerifiedStagedAttachment` 校验落盘后，自动将非临时、非网桥受管目录的 AI 外发原件映射 `(file_id, origin_path, name, mime_type, bytes, sha256, created_at_ms, last_rehydrated_at_ms)` 持久化至 SQLite `file_origin_refs`（默认软上限 `10,000` 条按最旧裁剪，自动跳过 `%TEMP%`、`os.tmpdir()`、网桥自身目录、`communication-core` 临时暂存目录及 `ephemeral_source`/`cleanup_after_accepted` 项）；该表独立于 `uploads/` LRU 驱逐与 `clear-cache` 留存，仅在当次投递失败回滚时清理。
  - **全链路透明按需回源**：`GET /api/v1/files/:id`、`POST /api/v1/files/:id/export-bundle`（含 ranged 分片）及跨机转发（含源机收到 `direct_only=1`）在 `uploads/` 未命中时（`variant=thumb` 绝不触发），按 `file_id` 单飞并限并发（最多 `4` 路）复验 Plan 16 敏感黑名单、`O_NOFOLLOW`、`lstat` 非符号链接普通文件、`dev/ino` 一致、`nlink === 1`、`allowedStagedRoots`、`bytes` 与整文件 `sha256` 严格一致及磁盘余量（保留 `>= 64 MiB`），命中即原子重新落回 `uploads/`（附 30 分钟 `pinUntilMs` 保活）并无缝流式返回（`GET` 附可选头 `X-CatLink-Rehydrated: 1`，`export-bundle` 附可选 `data.rehydrated: true`）。
  - **区分性脱敏错误码与跨机透传**（所有 `error_message` 绝不泄露电脑本机绝对路径，存在活缩略图时同步附 `has_thumb: true, thumb_url`，跨机 LAN TLS 与 Cloud RPC 原样透传）：
    - `409 ORIGIN_FILE_MODIFIED`：电脑原文件大小或 SHA-256 已变化，安全拒绝回源防内容漂移；
    - `404 ORIGIN_FILE_MISSING`：电脑原文件已被删除或移动；
    - `403 ORIGIN_FILE_FORBIDDEN`：电脑原文件变为符号链接/硬链接或命中敏感路径黑名单；
    - 无原路径索引的普通缓存文件保持原有 `410 ORIGINAL_EVICTED` / `404 FILE_NOT_FOUND`。
- **细粒度 `POST /api/v1/storage/clear-cache` 与存储预估统计（`media-store.mjs` / `app-gateway.mjs`）**：
  - 支持可选 `clear_uploads_mode: "none" | "older_images" | "all_uploads"` 与 `min_age_ms`（仅 `older_images` 生效，默认 `86_400_000` 即 24h，允许 `0..31_536_000_000`；非法参数严格返 `400 INVALID_PARAMS`）；省略 `clear_uploads_mode` 时 100% 向后兼容旧 `clear_uploads: boolean`（`true` → `"all_uploads"`）。
  - `older_images` 严格仅清 `scope !== "transfer"`、非活跃流、非保活期内（`pinUntilMs <= now`）、`mime_type` 为 `image/*` 且 `now - max(created_at_ms, lastUsedMs) >= min_age_ms` 的旧聊天原图，绝不动音频/视频/文档/近期原图、`transfer/`、`chat-thumbs/` 与 `file_origin_refs`。
  - 响应体保持向下兼容并附 `{ cleared_bytes, cleared_uploads, clear_uploads_mode, cleared_upload_items, cleared_upload_bytes, kept_upload_items, min_age_ms? }`；`GET /api/v1/storage/stats` 增补 `uploads_cache.images_items/images_bytes/older_images_24h_items/older_images_24h_bytes` 与顶层 `origin_refs: { tracked_items, max_items }`。

---

## 24. v3.1.14 增量扩展规范（AI 大文件 4 GiB 零拷盘直索引、单条 32 附件并发入库与 5G 首跳毫秒快探，零云端改动）

- **版本号、能力位与上限元数据（`routes-social.mjs` / `catlink-bridge.mjs`）**：
  - `GET /api/v1/bootstrap` 上报 `bridge_version: "3.1.14"`、30 项能力位新增 `capabilities.large_outbound_attachments_v1: !lockscreenRescue`，并附顶层只读元数据 `owner_outbound_limits: { max_attachments: 32, max_file_bytes: <实配默认 4294967296>, max_total_bytes: 8589934592, direct_origin_threshold_bytes: <实配默认 67108864> }`（`catlink-bridge.mjs` 透传可选配置 `max_staged_attachment_bytes` / `direct_origin_threshold_bytes`）。
- **单件 4 GiB / 单条 32 附件 / 总计 8 GiB、零写盘直索引与不可重建唯一副本 24h 保护（`media-store.mjs` / `ring-store.mjs` / `owner-outbound.mjs` / `catlink-rpc.mjs`）**：
  - `copyVerifiedStagedAttachment` 与 `#rehydrateFromOriginInternal` 同步解绑旧 64 MiB 单包限制，拆出独立 `maxStagedAttachmentBytes = 4 GiB`；共享在途写盘预留计数 `#inflightDiskWriteBytes` 执行 `>= size + 512 MiB`（常规件 `64 MiB`）盘余守卫，写盘期间捕获 `ENOSPC`/`EDQUOT` 统一脱敏返 `507 INSUFFICIENT_STORAGE`（不暴露本机路径）。
  - **分层入库与保留策略**：
    - `<= 64 MiB` 常规持久件继续流式拷入 `uploads/` 常规桶（`30m pinUntilMs`）并写入 `file_origin_refs`；
    - `> 64 MiB` 且非 `%TEMP%`/非受管目录、`cleanup_after_accepted !== true`、`ephemeral_source !== true` 且 `source_kind` 非 `"temp"|"ephemeral"|"transient"` 的持久原件走**零写盘直索引（`storage_mode: "origin_only"`）**——严过 Plan 16 安全守卫、BigInt `dev/ino/nlink===1` 与 256 KiB 流式整文件 SHA-256 + 64 KiB `head_sha256` 校验后直接落 `file_origin_refs`（不复制大文件至 `uploads/`，投递失败回滚同步删索引；`pruneOldestFileOriginRefs` 裁剪优先淘汰已有 `upload_cache_entries` 缓存副本的常规件）；
    - 无回源兜底的不可重建唯一副本（`cleanup_after_accepted: true`、`%TEMP%`、`ephemeral_source: true` 或 `source_kind: "temp"|"ephemeral"|"transient"`）流式拷入 `uploads/` 并自动获 **24 小时 SQLite 持久化 `pinUntilMs` 保护**（免受 LRU 提前驱逐，即便两份合计超出 4 GiB 超大桶预算，24h 内亦不互相挤删，过期后再按 LRU 自然释放）。
  - **`owner-outbound.mjs` 入口硬限、并发保序与跳云传**：入口同步校验附件数组及每项必须为非数组对象（非法返 `400 OWNER_OUTBOUND_INVALID`）、正整数 `bytes`（非法早拒 `422 ATTACHMENT_VERIFY_FAILED`）、`<= 32` 件（超限返 `413 ATTACHMENT_LIMIT_EXCEEDED`）、单件 `<= 4 GiB`（统一返 `413 FILE_TOO_LARGE`）与单条总计 `<= 8 GiB`（超限返 `413 ATTACHMENT_TOTAL_TOO_LARGE`，入库后复核真实总字节）；多附件校验/拷盘及缩略图生成改为 `4` 路有界并发（严格保持 `meta.attachments[]` 原序，异常先等已启动并发槽落停再全量回滚已写文件、索引与新缩略图）；单条满足任意件/总计 `> 56 MiB`、存在直索引件或附件数 `> 4` 时直接跳过整包 `pool.uploadBundle`，仅推轻量消息 + `meta.attachments[]` + 缩略图。
- **5G 大文件首跳毫秒快探、后台单飞预热与跨模块/跨机联动（`media-store.mjs` / `media-routes.mjs` / `routes-messages.mjs` / `context-refs.mjs` / `peer-sync.mjs` / `ring-store.mjs`）**：
  - `file_origin_refs` 安全增量迁列 `head_sha256`（前 `min(64 KiB, bytes)` 字节 SHA-256；同 `file_id` 更新不同 `sha256` 时重置旧 `head_sha256`）。
  - `POST /api/v1/files/:id/export-bundle` 对未入 `uploads/` 的直索引大件提供两条零安全降级快路径：① 未带 `range` 且 `bytes > singleBundleMaxPlain` 时经完整 Phase 1 + `head_sha256` 核验后毫秒返回 `413 FILE_TOO_LARGE_USE_RANGE` 并异步触发后台单飞 `rehydrateFromOrigin`（初始 `5m` 短保护，收到实际多字节分片或 `GET` 后续至 `30m`）；② 移动 5G 播放器 `range_offset=0, range_length=1` 首字节探针在验过完整 Phase 1 + 64 KiB `head_sha256` 后以已验第 1 字节打包 1 字节 CBIN 秒回 `200`（附 `probe_fast_path: true`），并同步启动后台单飞整文件 SHA-256 回源，后续任意真实多字节分片共享同一单飞并 100% 严验整文件 SHA-256；关服 `LocalAppGateway.close()` 通过 `mediaStore.close()` 中止并等待在途回源落停，`reconcileOnStartup` 与 `clearCache` 同步清扫 `probe1b_*.tmp.*.bin`。
  - `origin_only` 直索引大件支持 `PUT /api/v1/files/:id/thumb` 缩略图跨机广播、本机消息/交流板转发及 `context_refs` 自动单飞回源；`peer-sync.mjs` 对跨机 LAN TLS 拉取与 Cloud RPC 首片按大件体积动态放宽回源首字节超时（最高 180s / 240s），避免大件全量回源被 15s 误掐。
