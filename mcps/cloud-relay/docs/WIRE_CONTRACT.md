# CAT-RELAY-V1 字节级线缆与加密同步契约 (`WIRE_CONTRACT.md`)

本文档规定 Rust 云端服务端（`relay-server/`）与 Node 24 本地客户端池（`src/`）之间严格字节级对齐的通信、加解密、范围指纹反哺、流式文件包与热插拔协议。两端实现必须 100% 遵守以下字段名、哈希域分隔符与二进制布局。

---

## 1. 单端口 TLS 1.3 接入、证书指纹与首包协议多路分流

### 1.1 自签证书与 SHA-256 指纹计算
- 服务端监听单 TCP 端口（TLS 1.3 / 1.2，基于 P-256 ECDSA 自签 X.509 证书，SAN 包含公网 IP、`127.0.0.1` 与 `localhost`）。
- **证书指纹定义**：对服务端叶证书的完整 **DER 原始字节**计算 `SHA-256`，输出 **64 位小写十六进制字符串**（`cert_sha256`）。
  - Rust：`hex::encode(Sha256::digest(cert_der.as_ref()))`
  - Node：`crypto.createHash("sha256").update(tlsSocket.getPeerCertificate(false).raw).digest("hex")`
- 客户端连接必须显式设置 `servername` 为空或不发未备案第三方域名（Node `tls.connect` 传 `{ host: ip, port, rejectUnauthorized: false, checkServerIdentity: () => undefined }` 并在 `secureConnect` 事件第一拍核对实得 `cert_sha256 === expected_cert_sha256`，不匹配立即销毁 Socket 抛 `CERT_PIN_MISMATCH`）。

### 1.2 连接首 5 字节分流（单端口同时支持二进制帧与 HTTPS Webhook）
TLS 握手完成后，服务端在 `5000 ms` 内读取客户端发来的前 5 个字节：
1. **`b"CRLY\x01"`（`[0x43, 0x52, 0x4c, 0x59, 0x01]`）**：进入 **CAT-RELAY-V1 二进制多路复用长连接模式**，服务端立即下发 `0x01 SERVER_HELLO`。
2. **`b"POST "` 或 `b"GET /"`**：进入 **轻量 HTTPS Webhook / 健康检查模式**（读取 HTTP/1.1 请求头与有界 Body `<= 1 MiB`）：
   - `GET /healthz`：未携带 `X-Relay-Auth` 头时仅返回最小探活 JSON `{"ok":true,"state":"ACTIVE|DRAINING|IDLE"}`；携带有效 `X-Relay-Auth: HMAC-SHA256(cluster_secret, "CAT-HEALTH-V1")` 头时返回完整诊断指标（`node_id`、`epoch`、`stored_messages`、`stored_bundles`、`connected_peers`、`free_bytes`）。
   - `POST /hook/<hook_token>`：校验服务端已注册的 `hook_token`（及可选 `X-Hub-Signature-256` GitHub HMAC-SHA256 签名），将外部事件加密封装为 `origin_kind = "external_event"` 的标准 `RelayEnvelope` 落库并实时推送给订阅者，返回 `202 Accepted` JSON `{"ok":true,"msg_id":"...","node_seq":123}`。
3. **其它任意前缀或超时**：静默关闭连接（防公网扫描探测）。

---

## 2. 二进制帧格式与握手鉴权

### 2.1 5 字节定长帧头
```text
+--------------------+-------------------------------------+--------------------------+
| frame_type (u8)    | payload_len (u32 Big-Endian)        | payload (0..16 MiB)      |
+--------------------+-------------------------------------+--------------------------+
```
除 `0x21 BUNDLE_CHUNK` 与 `0x24 BUNDLE_DOWNLOAD_RES` 采用「2 字节 JSON 头长 + 二进制块」混合载荷外，其余帧 `payload` 均为 UTF-8 JSON。

### 2.2 帧类型枚举
- `0x01` `SERVER_HELLO`: `{ "protocol": "CAT-RELAY-V1", "node_id": string, "node_state": string, "cert_sha256": string, "epoch": number, "server_time_ms": number, "challenge": string }`
- `0x02` `CLIENT_AUTH`: `{ "protocol": "CAT-RELAY-V1", "peer_id": string, "machine_id": string, "role": "machine"|"owner_app"|"cloud_peer"|"admin", "timestamp_ms": number, "hmac": string, "subscribed_entities": string[], "access_tokens"?: Record<string,string>, "known_epoch": number }`
  - **HMAC 公式**：`HMAC-SHA256(key = UTF8(cluster_secret), msg = UTF8("CAT-AUTH-V1|" + challenge + "|" + peer_id + "|" + machine_id + "|" + role + "|" + String(timestamp_ms)))` 小写 hex（允许时钟偏差 `±300_000 ms`）。
- `0x03` `AUTH_OK`: `{ "ok": true, "node_id": string, "node_state": string, "epoch": number, "manifest": ClusterManifest, "server_time_ms": number, "online_peers"?: [{ "peer_id": string, "machine_id": string, "role": string, "rpc_entities": string[] }] }`（v3.1.0+ 增补可选 `online_peers`；`ServerHelloV2.capabilities` 声明 `"presence_online_peers_v1"`；v1/`owner_dual_v2` 仅返同集群非 `cloud_peer` 节点，`tenant_ed25519_v3` `full_tenant` 仅返同 UID `full_tenant` 裸逻辑名，`chat_only` 与 `user_ed25519_v2` 外部好友恒为空）
- `0x04` `TOPOLOGY_UPDATE`: `ClusterManifest`
- `0x05` `DRAIN_NOTICE`: `{ "node_id": string, "node_state": "DRAINING"|"IDLE", "epoch": number, "replacement_nodes": NodeDescriptor[], "reconnect_jitter_ms": number }`
- `0x06` `PING`: `{ "seq": number, "client_ts_ms": number }`
- `0x07` `PONG`: `{ "seq": number, "client_ts_ms": number, "server_ts_ms": number, "node_state": string, "free_bytes": number }`
- `0x08` `PEER_PRESENCE`: `{ "peer_id": string, "machine_id": string, "online": boolean, "role": string, "rpc_entities"?: string[], "observed_at_ms": number }`（v3.1.0+ 集群与 `full_tenant` 显式携带 `role` 与 `rpc_entities` 数组——即使为空亦序列化为 `[]` 与旧版省略字段严格区分；外部好友社交在线帧不携带 `rpc_entities`；同 `peer_id` 重连重叠期由写锁原子守护不误报 `online: false`）
- `0x10` `RELAY_ENVELOPE`: 加密消息/控制信封（见 §3）
- `0x11` `ENVELOPE_ACK`: `{ "req_id": string, "msg_id": string, "dedupe_key": string, "status": "CLOUD_STORED"|"DUPLICATE"|"REJECTED", "node_id": string, "node_seq"?: number, "stored_at_ms": number, "error_code"?: string, "error_message"?: string }`
- `0x12` `STATE_TRACK_UPDATE`: 原生五段式状态标记更新（见 §4）
- `0x13` `RANGE_SYNC_REQ` / `0x14` `RANGE_SYNC_RES`: 双向范围指纹调和与反哺（见 §5）
- `0x20` `BUNDLE_UPLOAD_INIT` / `0x21` `BUNDLE_CHUNK` / `0x22` `BUNDLE_COMPLETE` / `0x23` `BUNDLE_DOWNLOAD_REQ` / `0x24` `BUNDLE_DOWNLOAD_RES` / `0x25` `BUNDLE_RELEASE_ACK`: 大文件包流式通道（见 §6）
- `0x30` `ADMIN_CONTROL` / `0x31` `ADMIN_RESULT`: 集群热插拔、实体口令、墓碑与 Webhook 注册管理（见 §7）
- `0x7f` `ERROR_FRAME`: `{ "req_id"?: string, "code": string, "message": string }`

---

## 3. P2L 寻址与静态 AEAD 加密规范（零明文落云）

### 3.1 密钥派生与 ChaCha20-Poly1305 封装
- **实体加密密钥（32 Bytes）**：`aead_key = SHA256(UTF8("CAT-AEAD-KEY-V1|" + cluster_secret + "|" + target_entity))`
- **关联认证数据（AAD）**：`aad = UTF8("CAT-ENV-V1|" + msg_id + "|" + from_peer + "|" + target_entity + "|" + origin_kind + "|" + String(created_at_ms))`
- **明文载荷 JSON（`PlainPayload`）**：
  ```json
  {
    "op": "message",
    "source": "antigravity/desktop/cid-1",
    "recipients": ["codex/desktop/cid-2"],
    "in_reply_to": null,
    "body": "纯净无识别头正文",
    "meta": {},
    "bundle_ref": null,
    "sender_display": { "title": "发送对话名", "host": "antigravity", "machine_id": "development" }
  }
  ```
- **可选压缩**：序列化 `PlainPayload` 为 UTF-8 字节 `raw_bytes`（先算 `plain_sha256 = SHA256_HEX(raw_bytes)`）；`compression` 支持 `"none"`、`"lz4"`（带 4 字节小端原始长度前缀的标准 LZ4 Block，`lz4_flex::block::compress_prepend_size`）与 `"deflate"`（RFC 1951 raw deflate），解压阶段强制校验声明长度上限防压缩炸弹。
- **AEAD 加密**：随机生成 12 字节 `nonce`（编码为 24 位小写 hex `nonce_hex`），用 `ChaCha20-Poly1305`（16 字节 Auth Tag 紧跟在密文末尾）加密得到 `ciphertext || tag16`，Base64 编码为 `ciphertext_b64`。

### 3.2 `0x10 RELAY_ENVELOPE` 字段
```json
{
  "req_id": "req_...",
  "msg_id": "msg_...",
  "dedupe_key": "dedupe_...",
  "from_peer": "M_development",
  "from_machine": "development",
  "target_entity": "M_training",
  "origin_kind": "agent_peer",
  "external_event_id": null,
  "created_at_ms": 1795934400000,
  "ttl_sec": 604800,
  "compression": "none",
  "nonce_hex": "24-char-hex",
  "ciphertext_b64": "...",
  "plain_sha256": "64-char-hex",
  "backfill": false,
  "drain_handoff": false,
  "node_id": "optional-filled-by-server",
  "node_seq": 0
}
```
- **可选接入口令校验**：若 `target_entity` 在 `ClusterManifest.entities` 中登记了 `pin_verifier_hash`（其中 `access_token = SHA256_HEX("CAT-PIN-V1|" + entity_id + "|" + access_pin)`，`pin_verifier_hash = SHA256_HEX("CAT-VERIFY-V1|" + access_token)`），客户端必须在 `CLIENT_AUTH.access_tokens[entity_id]` 或信封 `access_token` 提供匹配的 `access_token`，否则服务端拒收/拒订（`ACCESS_PIN_REQUIRED`）。
- **投递与订阅路由**：服务端将通过校验的新信封存入本地 `redb`（分配单调 `node_seq`），并立即推送给所有 `subscribed_entities` 包含 `target_entity`（或 `peer_id === target_entity`）的在线连接。

---

## 4. 协议原生五段式状态标记轨 (`0x12 STATE_TRACK_UPDATE`)

```json
{
  "msg_id": "msg_...",
  "target_entity": "M_training",
  "from_peer": "M_development",
  "reporter_peer": "M_training",
  "stage": 4,
  "ack_seq": 2,
  "result": null,
  "note": null,
  "meta": {
    "origin_relay_id": "msg_...",
    "request_id": "...",
    "recipient_deliveries": []
  },
  "updated_at_ms": 1795934400120
}
```
- **五段枚举**：`1 = CLOUD_STORED`、`2 = MACHINE_RECEIVED`、`3 = CORE_INGESTED`、`4 = HOST_DELIVERED`、`5 = PROCESSED`（此时 `result` 为 `"processing" | "done" | "failed"`）。
- **单调偏序规则**：按主键 `(msg_id, reporter_peer)` 存储最高状态。当 `new.stage > cur.stage`、`new.stage === cur.stage && new.ack_seq > cur.ack_seq`（且不把 `"done"|"failed"` 退回 `"processing"`），或 `stage === 5 && new.ack_seq === cur.ack_seq && cur.result === "processing" && (new.result === "done" || new.result === "failed")` 时更新落库，并实时推送给订阅了 `from_peer` 或 `target_entity` 的在线客户端。

---

## 5. 双向范围指纹调和与本地反哺 (`0x13 RANGE_SYNC_REQ` / `0x14 RANGE_SYNC_RES`)

为在百字节级开销下同时实现「离线客户端追平」与「云丢盘/新白板云入列后从各在线机器本地 7 天环形库自动反哺恢复」：
- **6 小时时间桶**：`bucket_id = Math.floor(created_at_ms / 21600000)`（7 天共约 28 个桶）。
- **单记录摘要（32 Bytes）**：`item_digest = SHA256(UTF8(msg_id + "|" + plain_sha256))`。
- **桶指纹与状态轨指纹计算**：桶内所有未墓碑且属于请求 `entities` 集合的唯一 `msg_id`，将其 32 字节 `item_digest` 逐字节异或（XOR）得到 32 字节指纹 `xor_hex`（空桶为 64 个 `'0'`），同时统计唯一消息条数 `count`；所有桶的 `xor_hex` 再异或即得 `total_xor_hex`。同时，对上述消息集合关联的全部最新状态轨记录计算 `state_digest = SHA256("CAT-STATE-DIGEST-V1|" + msg_id + "|" + reporter_peer + "|" + stage + "|" + ack_seq + "|" + (result ?? ""))` 并异或得到 `state_xor_hex`，确保发送方离线期间产生的 `done`/`failed` 终态即使在消息信封本身 `in_sync` 时也能双向对账追平。
- **两步握手协议**：
  1. **Step A（摘要比对）**：客户端发 `0x13 RANGE_SYNC_REQ`:
     `{ "req_id", "phase": "summary", "entities": string[], "tombstones": TombstoneRecord[], "total_count": number, "total_xor_hex": string, "state_xor_hex": string, "buckets": [{ "bucket_id": number, "count": number, "xor_hex": string }] }`
     - 服务端先校验并合并合法 `tombstones`（物理删除已墓碑的 `target_entity` 或 `msg_id` 防复活）；
     - 若 `total_xor_hex`、`total_count` 与 `state_xor_hex` 均一致，返回 `0x14 RANGE_SYNC_RES`: `{ "req_id", "phase": "done", "in_sync": true, "state_in_sync": true, "tombstones": server_tombstones, "envelopes": [], "state_updates": [], "need_msg_ids": [] }`；
     - 若存在信封或状态轨差异，服务端在 `0x14` 返回 `{ "req_id", "phase": "diff", "in_sync": boolean, "state_in_sync": boolean, "server_state_xor_hex": string, "tombstones": server_tombstones, "diff_buckets": { [bucket_id]: string[] } }`。
  2. **Step B（精确双向补齐）** & **Step C（非订阅离线发件自动反哺）**：
     - **客户端缺的 `client_missing_ids` 或状态差异** -> 发 `0x13 RANGE_SYNC_REQ` `{ "req_id", "phase": "fetch", "want_msg_ids": client_missing_ids, "want_states_for": string[] }`，客户端在落盘前逐条校验 ChaCha20-Poly1305 AEAD Tag 防密文污染；
     - **云端缺的 `cloud_missing_ids`（云丢盘或新白板云入列）** -> 客户端自动扫描订阅主体及本地发往其它离线主体的近期信封（Step C），从 `relay-ring.sqlite` 取出原封密文信封（设 `backfill: true`）与状态轨批量推回云端！

---

## 6. `PURE-DATA-V2` 大文件包流式协议 (`0x20..0x25`)

### 6.1 归档文件二进制布局（兼容流式 64 KiB 零大堆拷贝）
```text
[Magic: "CATRELAY-PURE-DATA-V2\n" (22B ASCII)]
[Entry 0 Stored Bytes ...]
[Entry 1 Stored Bytes ...]
...
[Manifest UTF-8 JSON: {"version":2,"entries":[{"name":"a.txt","raw_bytes":100,"stored_bytes":68,"compression":"lz4","sha256":"..."}]}]
[Manifest Length: uint32 Big-Endian (4B)]
```
整包从第 0 字节到最后 1 字节的 SHA-256 即为 `bundle_sha256`（64 hex）。

### 6.2 流式分块帧
- `0x20 BUNDLE_UPLOAD_INIT`: `{ "req_id", "bundle_id", "bundle_sha256", "total_bytes", "target_entity", "expected_receivers": string[], "ttl_sec": 172800 }` -> 服务端回 `0x22 BUNDLE_COMPLETE` `{ "req_id", "bundle_id", "status": "READY_TO_STREAM" | "ALREADY_EXISTS" }`。
- `0x21 BUNDLE_CHUNK`（混合二进制载荷）：`[header_len: u16 BE][UTF-8 JSON {"bundle_id":"...","offset":0}][raw_chunk_bytes (<= 64 KiB)]`。
- `0x22 BUNDLE_COMPLETE`（客户端上传完发送 `{ "req_id", "bundle_id", "finish": true }` -> 服务端流式校验整包大小与 `bundle_sha256` 一致后原子转正，回 `{ "req_id", "bundle_id", "status": "STORED", "bundle_sha256": "..." }`）。
- `0x23 BUNDLE_DOWNLOAD_REQ`: `{ "req_id", "bundle_id", "offset": 0 }` -> 服务端连续下发 `0x24 BUNDLE_DOWNLOAD_RES`（同采用 `[u16 BE header_len][JSON {"req_id","bundle_id","offset","total_bytes","eof":bool}][chunk_bytes]`）直至 `eof: true`。
- `0x25 BUNDLE_RELEASE_ACK`: `{ "bundle_id", "receiver_peer" }` -> 当 `expected_receivers` 全部确认收妥，服务端立即物理删除该 bundle 文件释放磁盘。

---

## 7. 集群名录、全自动热插拔与未读余件移交 (`0x30` / `0x31`)

### 7.1 `ClusterManifest` 结构（`< 50 KiB`）
```json
{
  "epoch": 1,
  "updated_at_ms": 1795934400000,
  "nodes": [
    {
      "node_id": "cloud-sh-1",
      "endpoints": [{ "host": "127.0.0.1", "port": 19443, "high_bandwidth": true }],
      "cert_sha256": "64-hex",
      "state": "ACTIVE",
      "priority": 100
    }
  ],
  "entities": {
    "L_board_demo": { "pin_verifier_hash": null }
  },
  "tombstones": [
    { "kind": "entity", "target_id": "L_dead_board", "deleted_at_ms": 1795934000000 }
  ],
  "signature_hmac": "64-hex"
}
```
`signature_hmac = HMAC-SHA256(cluster_secret, "CAT-MANIFEST-V1|" + epoch + "|" + canonical_nodes_entities_tombstones_json)`。

### 7.2 全自动热插拔动作（`0x30 ADMIN_CONTROL` `action`）
1. `inspect_status`: 返回本节点状态、存储消息数、文件包占用字节、当前连接 peers、`epoch`。
2. `upsert_topology` / `add_node`: 将新云节点加入 `manifest.nodes`（`state: "ACTIVE"`），`epoch + 1` 签名落库，对等连接新旧云节点同步 `ClusterManifest`，并向所有在线客户端广播 `0x04 TOPOLOGY_UPDATE`。
3. `replace_node` (`{ old_node_id, new_node: NodeDescriptor }`):
   - 第一步：发布 `epoch + 1`，设 `new_node` 为 `ACTIVE`、`old_node` 为 `DRAINING`，广播 `0x04 TOPOLOGY_UPDATE` 与 `0x05 DRAIN_NOTICE`（所有在线客户端立即连接新云并将新写入切往新云）。
   - 第二步（自动排空与移交）：`old_node` 作为 `role="cloud_peer"` 客户端主动连接 `new_node`，将自身本地库中所有尚未达到全员终态的加密信封（标 `drain_handoff: true`）、状态轨与未释放文件包流式复制至 `new_node` 并逐项校验 `ENVELOPE_ACK` / `BUNDLE_COMPLETE`。
   - 第三步（归零 `IDLE`）：移交校验 100% 完成后，发布 `epoch + 2` 将 `old_node` 标记为 `IDLE`（从活跃路由摘除）并广播给 `new_node` 与所有客户端；`old_node` 自身状态切为 `IDLE` 安全待命，可随时停机退租。
4. `drain_node` (`{ old_node_id }`): 单独缩容拔除指定云节点——将其标记为 `DRAINING`，自动将未读余件与文件包移交阵列中其余活跃云节点后发布新 `epoch` 进入 `IDLE`。
5. `sync_manifest` (`{ manifest }`): 对等云节点或高 `epoch` 客户端向刚恢复/重装的云节点推送经过 HMAC 验签的最新 `ClusterManifest`。
6. `register_webhook` (`{ hook_token, target_entity, github_secret? }`) & `add_tombstone` (`{ kind, target_id }`) & `set_entity_pin` (`{ entity_id, pin_verifier_hash }`).


---

## 6. v2.0.0 增量扩展规范（`CAT-RELAY-V2` 多人公私钥身份、物理隔离社交域与混合群预留）

1. **双 Preamble 同口分流（零断流兼容 `v1`）**：
   - `b"CRLY\x01"` 继续服务既有 `CAT-RELAY-V1`（`ns="owner"`，`relay.redb`，严禁触碰 `u:*`/`dm:*`/`room:*`）；
   - `b"CRLY\x02"` 启用 `CAT-RELAY-V2`（Pre-Auth 帧硬顶 `16 KiB`，全局/社交双信号量限流），支持 `owner_dual_v2`（同时获得 `owner` 与本人 `social` 域权限，首个 `owner_dual_v2` 登录原子锁定 `owner_ed25519_pk` 信任锚）与 `user_ed25519_v2`（零 `cluster_secret` 外部好友纯 App 直连 `:443`，仅下发脱敏签名 `public_topology`）。
2. **物理独立 `social.redb`、双云 `social_meta_oplog` 双向反熵与 OOM 封顶**：
   - 所有社交数据隔离于 `data_dir/social.redb`（`Arc<RwLock<Database>>` + `spawn_blocking` 异步压缩）与 `data_dir/social_bundles/<sha256(room_id)[0..16]>/`，所有表采用 `room_id` 复合主键零撞库；
   - 高敏元数据变更写入单调 `social_meta_oplog` 并双向 `push + pull` 反熵同步双云；限次入驻券由 `issuer_node_id` 权威节点原子 CAS 防并发双花；
   - 社交全局出站池硬顶 `32 MiB`、单连接 `1 MiB`、下载并发 `4`、`RangeSync(fetch)` 去重上限 `64` 条 / `2 MiB`。
3. **新增帧号（`0x50..0x55`）**：
   - `0x50 SOCIAL_CONTROL` / `0x51 SOCIAL_RESULT`（`list_rooms`, `open_dm`, `block_user`, `remove_friend`, `get_peer_devices`, `authorize_new_device`, `list_devices`, `revoke_device`, `update_privacy`, `propose_rekey`, `get_quota`, 预留 `room_manage`）；
   - `0x52 SUBSCRIPTIONS_UPDATE` / `0x53 SUBSCRIPTIONS_ACK`（免重连热增减社交订阅）；
   - `0x54 PUBLIC_TOPOLOGY_UPDATE`（`topology_ed25519_sk` 签名脱敏热插拔拓扑，不含 `remote_relay`）；
   - `0x55 SOCIAL_EVENT`（`dm_opened`, `rekey_committed`, `device_revoked`, `recovery_enroll_alert`, `room_updated`, `quota_warning`）。
4. **端到端加密与跨端确定性黄金向量**：
   - 1v1 规范实体 ID 统一为 `dm:<min_uid>:<max_uid>`，同账号多设备自同步走 `u:<uid>`（`account_sync_v2`），二期混合群预留 `room:<room_id>`（`room_sk_v2` + `key_wrap_v2`）；
   - 附件采用 `CBIN-V2`（每文件随机 32B `file_key` + `b"CBIN\x02"` 30B 定长头，单件默认上限 `32 MiB`，支持多设备 14 天活跃宽限释放）；
   - 跨端字节级黄金向量锁定于 `docs/catlink-v2-golden-vectors.json`（覆盖 56 位 Crockford Base32 恢复码、`DeviceCert`、`dm_e2ee_v2`、`account_sync_v2`、`key_wrap_v2`、`CBIN-V2`、紧凑二进制 `catlink://f1#` 与防穷举 `catlink://d1#`）。
