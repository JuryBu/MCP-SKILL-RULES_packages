# Cloud Relay Local App Gateway Contract (`APP_GATEWAY_CONTRACT.md`)

本文档定义 `mcps/cloud-relay/src/app-gateway.mjs` 暴露的本机回环 HTTP + WebSocket 应用网关接口契约，供独立清爽客户端（电脑端浏览器 / Tauri v2 / 手机 PWA 代理入口）直接消费无识别头纯净消息、五段式状态标记轨、电话簿/逻辑群视图以及多云阵列实时监控与一键热插拔能力。

---

## 1. 接入地址与安全鉴权

- **监听地址**：强制仅绑定本机回环地址（默认 `127.0.0.1`，允许 `localhost` / `::1`，显式拒绝绑定公网网卡）。
- **鉴权方式**：除 `GET /api/v1/health` 外，所有 HTTP 与 WebSocket 请求均强制校验本地 Bearer Token（常量时间比对 `crypto.timingSafeEqual`）：
  - **HTTP**：请求头携带 `Authorization: Bearer <auth_token>`。
  - **WebSocket**（`/api/v1/ws`）：请求头携带 `Authorization: Bearer <auth_token>`，或浏览器端原生 WebSocket 使用查询参数 `?token=<auth_token>`。
- **CORS 策略**：按 `new URL(origin)` 严格解析 `hostname` 白名单（仅放行 `127.0.0.1`、`localhost`、`[::1]`、`tauri.localhost` 及 `tauri://localhost`，阻断 `localhost.evil.com` 等前缀绕过）放行 `GET, POST, OPTIONS`。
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
  - 响应 `200 OK`：`{ "ok": true, "service": "cloud-relay-app-gateway", "version": "1.0", "epoch": 3 }`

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
    - `target_entity`（可选）：按逻辑主体过滤（如 `L_board_demo` 或 `M_training`）。
    - `since_cursor`（可选，默认 `0`）：按本机单调游标 `local_cursor_seq` 增量拉取。
    - `limit`（可选，默认 `50`，范围 `1..500`）。
    - `order`（可选，`asc` | `desc`，默认 `asc`）。
  - 响应 `200 OK`：`{ "ok": true, "data": { "messages": CleanMessageView[], "next_cursor": 42 } }`

- **`POST /api/v1/messages`**（需鉴权）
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
  - 请求体：`{ "hook_token": "gh_catcloud_01", "target_entity": "L_event_github", "github_secret": "optional", "target_node_id": "cloud-sh-1" }`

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
| `peer_presence` | `{ nodeId, peer_id, machine_id, online, observed_at_ms }` | 对端机器或人类端上线/离线 |
| `range_sync_complete` | `{ nodeId, pulledCount, pushedCount, statePulledCount, statePushedCount }` | 单节点双向范围指纹反哺对账完成 |
| `pong` | `{ ts_ms }` | 响应客户端 JSON `ping` |
| `subscribed` | `{ entities: string[] }` | 确认客户端按逻辑主体过滤订阅 |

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
| `500` | `NO_ACTIVE_CLOUD_NODES` / `ALL_CLOUD_NODES_FAILED` / `ACCESS_PIN_REQUIRED` | 底层多云连接池投递或管理指令失败 |
