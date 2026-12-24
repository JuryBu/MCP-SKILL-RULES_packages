# SuperSwarm MCP — 正式协议与工程契约（v0.2 · 双审定稿）

> **状态**：已完成 Stage 0 首轮独立对抗双审（排期/原话对齐 + 协议/标准严谨性）并闭环全部缺陷，作为 Stage 1（`superswarm-core` Rust 核心）与 Stage 2（`runner-node` 隔离浏览器执行器）的唯一冻结实施基线。  
> **脱敏红线**：本仓库严禁出现任何个人域名、令牌、密钥、公网 IP、主机名、账号邮箱或真实对话 UUID；所有私密运行态一律收口于仓外 `SUPERSWARM_DATA_ROOT`。

---

## 1. 仓库目录布局、目录所有权与私有运行数据根

### 1.1 公开仓库布局与三方并行所有权（`mcps/superswarm-mcp/`）
- `docs/`、`scripts/`（主控端维护）：公开规范中文文档、脱敏门禁脚本、通道模板、构建打包与故障注入脚本。
- `core/`（Stage 1 工程伙伴主攻）：Rust 单二进制 **`superswarm-core`**（同时支持 Windows x64 `x86_64-pc-windows-msvc` 与 Linux 静态 `x86_64-unknown-linux-musl`）：
  - 统一承担：本地 MCP 控制面、一体化远程 MCP 2.0 + 持久化 OAuth 2.1 DCR 网关、调度器与三态账本、多模态/分块附件引擎、用量明细账本、交流核心完成通知投递、Runner 主动出站协调端、本地管理面板，以及内置零依赖 Windows Job Object 启动子命令 `superswarm-core run-in-job -- <cmd> <args...>`（供无 MSVC 环境的执行机直接托管 Chrome 进程树）。
  - **持久化存储引擎**：首选零 C 依赖纯 Rust 事务库 **`redb`**（与同仓 `cloud-relay` 选型一致，无痛支持 Win64 与 Linux musl 静态编译；实现中须在同一写事务内原子维护主表与所有二级索引，避免扫描退化或脏索引）。如确需改用 SQLite WAL，须在 `core/` 开工首拍明确并自备交叉编译方案。
- `runner-node/`（Stage 2 副机/执行机并行主攻）：Node v24 + `playwright-core` 轻守护，驱动系统 Chrome 执行隔离 Gemini 网页端任务；副机主力模式（`training`）与主控机本机后备模式（`dev_fallback`）共用同一份代码。

### 1.2 私有运行数据根（`SUPERSWARM_DATA_ROOT`，严禁入仓）
默认位于 `~/.codex-toolkit/superswarm`（可通过环境变量重定向）：

```text
$SUPERSWARM_DATA_ROOT/
  config.toml                  # 逻辑入口列表、代理/DoH、软硬并发上限、端口与 TTL 回收配置
  state/
    ledger.redb                # ACID 持久化账本（账号、任务、租约、OAuth、订阅、用量）
  secrets/
    master.key.dpapi           # Windows DPAPI 封装主密钥（Linux musl 为 0600 权限文件或环境变量注入；绝不重启重建）
    runner-credentials.enc     # 各执行器可轮换设备认证密钥（以主密钥加密）
  workspaces/
    <task_id>/
      inbox/                   # 任务只读输入附件（校验 SHA-256）
      staging/                 # 分块写盘暂存区
      outbox/                  # 严格不可变（write-once）已提交产物
      manifest.json            # 任务产物 SHA-256 清单
  profiles/
    <slot_id>/                 # Gemini 账号独立 Chrome UserDataDir（严禁混用其他浏览器工具 Profile）
  events/
    task-completions.jsonl     # 本地任务完成审计日志（按大小轮转封顶，非唤醒唯一依赖）
    runner-events.jsonl        # 本地执行器健康/重验/熔断审计日志（按大小轮转封顶）
  runner-ledger.json           # Runner 本地原子意图账本（临时文件写入 + 原子重命名）
  telemetry/
    usage-records.jsonl        # 每任务精确与估算用量持久化明细（按大小轮转封顶）
```

**跨机密钥迁移与磁盘回收护栏**：
- Windows DPAPI 绑定本机用户，跨机迁移**绝不直接复制 `.dpapi` 文件**；由 `superswarm-core` 提供 `secret-export` / `secret-import` 口令加密重封装命令完成安全跨机迁移。
- 磁盘回收硬护栏：已完成任务 `workspaces/<task_id>/` 默认保留 `7 天`（可配置 `workspace_ttl_hours`），过期自动清理 `inbox/` 与 `staging/`（可按策略保留或归档 `outbox/` 清单），同时设全局 `max_workspaces_disk_mb`（默认 `4096 MiB`）LRU 兜底；所有 `*.jsonl` 日志单文件上限 `16 MiB`、最多滚存 `3` 份。

---

## 2. 逻辑入口、公私路径隔离与持久化 OAuth 2.1 DCR

### 2.1 公网白名单与本机回环严格隔离
绝不硬编码任何物理服务器 IP、主机名或固定节点台数。所有公网接入统一抽象为可热增删替换的 **`logical_ingress_urls[]`**（可挂 Cloudflare 命名隧道或任意逻辑云阵列 HTTPS 入口）。

- **公网白名单路径（入口 → 网关）**：
  - `POST /mcp`、`OPTIONS /mcp` — 标准远程 MCP 2.0 Streamable HTTP 端点（OAuth 2.1 Bearer / 静态令牌 / `x-api-key`）；注意 Cloudflare 隧道匹配正则须精确涵盖无尾斜杠 `/mcp`（`^/mcp(/.*)?$`）。
  - `POST /mcp/{token}`、`OPTIONS /mcp/{token}` — 可选无 OAuth Capability URL 回退端点；**默认关闭**（`allow_capability_urls=false` 时严格返回 HTTP `404`）。
  - `GET/POST/OPTIONS /oauth/*`、`GET/OPTIONS /.well-known/oauth-protected-resource`、`GET/OPTIONS /.well-known/oauth-protected-resource/mcp`、`GET/OPTIONS /.well-known/oauth-authorization-server`、`GET/OPTIONS /.well-known/mcp.json` — 持久化 OAuth 2.1 + PKCE + DCR 与元信息发现。
  - `POST /runner/v1/*` — 跨机/后备 Runner 主动出站认证 HTTPS 接口。
  - `GET /runner/v1/tasks/{task_id}/attachments/{file_id}` — Runner 原生附件兜底流式下载接口（须同时校验 Runner 设备令牌、`X-Runner-Id` 与活跃 `(task_id, lease_generation)` 归属，流式读盘防 OOM）。
- **死守本机回环（`127.0.0.1`，公网入口必须严格返回 HTTP `404`）**：
  - 本地五端 Agent MCP 服务（stdio 与可选本机 HTTP 网关挂载）；
  - 本机管理与状态面板接口（`/v1/*`、`/ui/*`）。

### 2.2 持久化 OAuth 2.1 DCR 最小线缆规范与公网审批锁
1. **CORS 与 `Origin` 精细放行**：绝不全局粗暴拒绝 `Origin`（否则会杀掉 OAuth 授权页与浏览器 CORS 预检）；对 `OPTIONS` 与 `/oauth/*`、`/.well-known/*` 配置明确 CORS 放行头。
2. **未授权发现头（RFC 9728）**：未授权访问 `/mcp` 必须返回 HTTP `401` 并携带：
   ```http
   WWW-Authenticate: Bearer resource_metadata="https://<logical_host>/.well-known/oauth-protected-resource"
   ```
3. **必备端点与编码规范**：
   - `GET /.well-known/oauth-protected-resource`（同时提供 `/.well-known/oauth-protected-resource/mcp` 别名）：返回 `resource`、`authorization_servers`、`bearer_methods_supported: ["header"]`；
   - `GET /.well-known/oauth-authorization-server`（RFC 8414）：声明 `authorization_endpoint`、`token_endpoint`、`registration_endpoint`、`revocation_endpoint`、`code_challenge_methods_supported: ["S256"]`；
   - `POST /oauth/register`（RFC 7591 DCR）：持久化保存动态注册客户端，施加按 IP 限流，并严格校验 `redirect_uris` 仅允许 `https://` 或 `http://127.0.0.1` / `http://localhost`；
   - `GET/POST /oauth/authorize`（**公网越权硬锁**）：仅支持 PKCE `S256`；授权同意页**必须校验由本机管理命令生成的一次性高熵审批码（OTP），且该审批码在生成时已绑定具体账号 `principal_id`（如 `dot-1`、`gemini-1`）**，防止公网陌生人滥用授权与多账号串号；
   - `POST /oauth/token`：**必须接受 `application/x-www-form-urlencoded`**（严禁被 `/mcp` 的 `application/json` 415 校验误杀！），支持 `authorization_code`（核验 PKCE）与 `refresh_token`（支持轮换与重放检测吊销）；
   - `POST /oauth/revoke`：支持主动吊销令牌。
4. **订阅生命周期与短命 Access Token 彻底解耦**：
   - 所有 MCP Events 订阅绑定持久化 `principal_id`（账号/授权身份），绝不绑定短命 `access_token`；刷新 access token 绝不改变 `sub_id` 或中断门铃投递。
   - DCR 客户端、授权 grant、refresh token 哈希、静态/capability 令牌 SHA-256 哈希、主密钥全部持久化存盘，**重启服务与重启电脑均免重授权**。
5. **双轨认证提取与通用 HTTP 安全头**：
   - `/mcp/{token}`（显式启用时）优先取路径 token；`/mcp` 先查 `Authorization: Bearer <token>`（精确 `"Bearer "` 前缀）再回退 `x-api-key`；
   - 状态码边界：无效/过期/吊销凭据 `401`；单 principal 限流超额 `429` + `Retry-After: 60`；`/mcp` 非 `application/json`（剥离 `;charset=...`）返回 `415`；请求体超硬限（默认 `512 KiB`）返回 `413`；读请求体超时 `15s` 返回 `408`；
   - 全部响应附带：`x-request-id`、`cache-control: no-store`、`x-content-type-options: nosniff`。

---

## 3. 远程 MCP 2.0 与 Events 协议（100% 比特级兼容 `dot`）

### 3.1 HTTP 与 JSON-RPC 2.0 传输语义
- `POST /mcp`（及可选 `POST /mcp/{token}`）实现无状态 JSON-RPC 2.0 over HTTP，返回 `application/json`。
- **宽容头部**：`POST /mcp` 放行 `Accept: application/json` 与 `Accept: application/json, text/event-stream`，不强制要求或校验 `Mcp-Session-Id`；未开启 SSE 时 `GET /mcp` 与 `DELETE /mcp` 返回 `405 Method Not Allowed`。
- **通知（Notification）**：JSON 中**完全省略 `"id"` 键**（显式传 `"id": null` 不算通知）必须返回 **HTTP `202 Accepted` 空响应体**。
- **JSON-RPC 错误码表**：
  - `-32700`：JSON 语法错误（HTTP `200`，`id: null`）；
  - `-32600`：信封格式非法或 JSON-RPC batch 数组 `[]`；
  - `-32601`：未知 method；
  - `-32602`：参数校验失败、权限 scope 不足、`_meta` 非对象；
  - **`-32015`**：Webhook Callback 校验或 URL/SSRF 失败，附 `error.data = { "reason": "<枚举值>" }`。
- **全局 `_meta` 与 `arguments` 容忍边界**：
  - `server/discover`、`initialize`、`ping`、`tools/list`、`tools/call`、`events/*` 均须允许并安全剥离对象类型的 `params._meta`（非对象时返回 `-32602`），`_meta` 不参与 `sub_id` 计算、不落库；
  - `initialize` 容忍标准客户端附加字段（如 `clientInfo`、`capabilities`）；`tools/call` 容忍 `arguments` 省略或为 `null`（视作 `{}`）。

### 3.2 双握手（`server/discover` + `initialize`）
1. **`server/discover`**（MCP 2.0 `2026-07-28` 发现接口）：
   ```json
   {
     "resultType": "complete",
     "supportedVersions": ["2026-07-28"],
     "serverInfo": { "name": "superswarm-mcp", "version": "0.2.0" },
     "capabilities": {
       "tools": {},
       "events": {}
     }
   }
   ```
   > **硬约束**：`"events": {}` 必须位于 `capabilities` 顶层（绝不可移入 `experimental`），且当且仅当该 `principal` 同时具备 `read` 与 `subscribe` scope 时包含。
2. **`initialize`**：
   - 支持版本白名单：`["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]`（命中则原样回显，否则回退 `"2025-06-18"`）；
   - 返回 `protocolVersion`、`serverInfo`、`capabilities: { tools: {}, events: {} }` 与精简 `instructions`。
3. **`ping`** → `{}`。

### 3.3 `events/list`、`events/subscribe`、`events/unsubscribe`
1. **`events/list`**：返回 `task.available`（须 `work` + `subscribe` scope）与 `task.updated`（须 `read` + `subscribe` scope）。两者均声明 `delivery: ["webhook"]`，`inputSchema` 严格收敛为 `{ queue: Identifier }` 且 **`additionalProperties: false`**（与 `sub_id` 公式完全一致），`payloadSchema` 为 `{ task_id, queue, status, revision }`。
2. **`events/subscribe`**：
   - 精确入参字段：
     ```json
     {
       "name": "task.available",
       "arguments": { "queue": "dot_slot_1" },
       "delivery": {
         "mode": "webhook",
         "url": "https://callback.example.com/events",
         "secret": "whsec_<base64_24_to_64_bytes>"
       },
       "ttlMs": 86400000,
       "cursor": null
     }
     ```
   - `cursor` 必须省略或为 `null`；`ttlMs` 截顶至 `[1000, subscription_ttl_ms]`（默认 24h）。
   - 确定性 `sub_id`：`canonical = compact_sorted_json([tenant, principal_id, name, queue, url])`；`sub_id = "sub_" + hex(sha256(canonical))[0..40]`。
   - **同步 Challenge 验证 + 300s 缓存 + 事务后复查（防 TOCTOU）**：
     - 仅当同 `sub_id` 活跃、距上次验证不足 300s 且解密后 `secret` 相同才跳过验证；
     - 否则同步向 `delivery.url` 发送 `POST`，正文为紧凑有序 JSON `{"challenge":"<32B_urlsafe_b64>","type":"verification"}`，携带标准签名头（`webhook-id: verify_<32hex>`、`X-MCP-Subscription-Id: <sub_id>`），校验 HTTP `200..299` 且返回 JSON `challenge` 常量时间相等；失败返回 `-32015`（`challenge_failed`）且不落库；
     - **网络 Challenge 返回后，须重新进入数据库写事务复查该 `principal` 未被禁用且仍具备 `subscribe`/`work` 权限，并重读当前 `old_secret` 后再落库**（若有新旧密钥切换，保留旧密钥 300s 双签过渡窗口）。
   - 精确响应字段：`{ "id": "sub_<40hex>", "refreshBefore": "<ISO8601Z>", "cursor": null, "truncated": false }`。
3. **`events/unsubscribe`**：
   - 精确入参结构（与 `subscribe` 同构，但**不要求 `delivery.secret`**，也**不传 `subscriptionId`**，容忍可选 `ttlMs`/`cursor`/`secret`）：
     ```json
     {
       "name": "task.available",
       "arguments": { "queue": "dot_slot_1" },
       "delivery": {
         "mode": "webhook",
         "url": "https://callback.example.com/events"
       }
     }
     ```
   - 通过 `(tenant, principal_id, name, queue, url)` 精确定位并置 `active = 0`，取消该订阅下全部 `pending` 待发门铃，返回 `{}`。

### 3.4 出站门铃投递、Standard Webhooks 签名与 SSRF / FakeIP(代理与 DoH) 护栏
1. **请求头与比特级签名**：
   - 请求头：`Content-Type: application/json`、`webhook-id: <event_id>`、`webhook-timestamp: <unix_epoch_sec>`、`webhook-signature: v1,<b64_sig>[ v1,<b64_old_sig>]`、`X-MCP-Subscription-Id: <sub_id>`。
   - 原始密钥：`key_bytes = base64_std_decode(secret.strip_prefix("whsec_"))`（严格 24..64 字节）；
   - 签名原文：`webhook_id.as_bytes() || b"." || webhook_timestamp.as_bytes() || b"." || exact_body_bytes`；
   - 签名格式：`"v1," + base64_std_encode(HMAC_SHA256(key_bytes, signed_bytes))`；300s 轮换期内双签以单个 ASCII 空格分隔。
2. **门铃事件体**（紧凑有序 JSON 持久化在 outbox，`eventId == webhook-id` 跨所有重试保持不变，绝不夹带 `instructions`/`payload`/`result`/`lease_token`）：
   ```json
   {"cursor":null,"data":{"queue":"dot_slot_1","revision":1,"status":"queued","task_id":"task_<32hex>"},"eventId":"evt_<32hex>","name":"task.available","timestamp":"2026-12-15T20:40:07.000000Z"}
   ```
3. **状态机与退避**：
   - 保留锁 `120s`（`sending`），`attempts += 1`；发前复查订阅未过期/停用且 `principal` 未禁用；
   - `200..299` → `delivered`；`410 Gone` → 标记 `dead` 且**立即停用 `subscriptions.active = 0`**；`413`、其余 `300..499`（`408`/`429` 除外）或 `attempts >= 8` → `dead`；网络/TLS/超时、`408`、`429`、`>=500` → 回队退避 `due = now + min(2^attempts, 300) + uniform(0, 1)`。
4. **SSRF + 显式出站代理 + DoH + IPv4 优先（经本机 FakeIP 实证必配）**：
   - URL 硬检：仅 `https`、非空主机名、端口省略或 `443`、禁用户信息/fragment/反斜杠/控制字符（`<= 0x20`）、**绝对禁止 HTTP 重定向**、请求体与响应体硬限 `256 KiB`、单次超时默认 `10s`。
   - 全量非公网地址拦截：拒绝空解析、环回、RFC1918 私网、链路本地、CGNAT `100.64.0.0/10`、基准/TUN FakeIP `198.18.0.0/15`、组播、文档网段、ULA `fc00::/7`、IPv4 映射 IPv6 `::ffff:0:0/96`、未指定地址；解析结果排序**显式优先 IPv4**，避免无 IPv6 出口主机误拨 IPv6 报连接失败。
   - **直连模式**：解析全量 A/AAAA 并校验全部公网后，直接 IP Pinning 拨号并以原主机名校 TLS SNI 与证书（防 DNS Rebinding）。
   - **代理 / TUN FakeIP 模式**（解决本机 TUN 将域名解析为 `198.19.x.x` FakeIP 的真实问题）：支持配置显式 `webhook_proxy`（如本地代理端口）及可选 `doh_url` + `doh_via_proxy: bool`；在 `reqwest` 配置代理会绕过自定义 `Resolve` 的前提下，**必须在经代理拨号前先以 DoH（经代理或直连按配置）预检全部公网 IP 并拒绝任何非公网主机名/IP，且保持禁用重定向与真实证书主机名校验**。
   - 全部 8 个 `CallbackError.reason` 枚举：`invalid_url`、`payload_too_large`、`dns_failed`、`non_public_address`、`response_too_large`、`timeout`、`connection_failed`、`challenge_failed`。
5. **多号池防惊群唤醒**：每 `dot` 账号拥有独立 `principal_id` 与专属队列（如 `dot_slot_1`），或共享逻辑队列由调度器定向单点投递给唯一选中健康槽位（绝不向全池同时广播同一任务）。

### 3.5 统一远程 MCP 工具面（面向云端 `dot` 与 Gemini Custom Apps）
任务生命周期工具与任务工作区附件工具合一挂载在同一远程端点，减少多插件授权摩擦。

#### 任务状态双视图精确映射表
| 外部 `dot` 视图状态（`Task.status`） | 内部详细调度子状态（`internal_phase`） | 语义说明 |
|---|---|---|
| `queued` | `queued` / `lease_reserved` | 排队中或 Runner 已拿租约尚未获 `begin_send` 许可（超时可回收递增 `lease_generation`） |
| `running` | `send_permitted_unclaimed` | 已持久化发放 `begin_send` 许可但云端尚未调用 `claim_task`（严禁超时自动重派） |
| `running` | `claimed_by_model` | 云端已成功执行 `claim_task`（唯一权威已领单真源） |
| `completed` | `completed` | 网关已原子落盘终态结果、产物清单与 `result_id` |
| `failed` | `failed` / `unknown_needs_reconcile` | 确认失败或 Fail-Closed 挂起待人工/维护对口核查（内部子状态明确区分） |
| `cancelled` | `cancelled` | 已主动取消释放 |
| `expired` | `expired` | 超出 TTL 过期 |

#### 全量远端工具与 `tools/list` `annotations` 规范
（`annotations` 直接影响 `dot` 后台运行是否触发人工确认弹窗，必须全量精确声明）：

| 工具名 | Scope | `RO / Dest / OW / Idem` | 关键入参 & 返回约定 |
|---|---|---|---|
| `list_tasks` | `read` | `T / F / F / T` | `queue*`, `status?`, `after?: u64`（默认 0）, `limit?: 1..100` → `{ tasks, next_cursor: u64\|null }`；`Task` 保留 `id`（可同返 `task_id` 别名）与 `dot2api` 全部核心字段 |
| `get_task` | `read` | `T / F / F / T` | `task_id*` → `{ task }` |
| `claim_task` | `work` | `F / F / F / F` | `task_id*`, `lease_seconds?: 30..3600`, `claim_token_hint?` → `{ task, lease_token, lease_generation, workspace_policy, inbox_manifest }`。**唯一权威认领入口（无旁路认领）** |
| `heartbeat_task` | `work` | `F / F / F / F` | `task_id*`, `lease_token*`, `lease_seconds?` → `{ task, pending_steers[] }` |
| `report_progress` | `work` | `F / F / F / F` | `task_id*`, `lease_token*`, `summary*`, `percent?`, `verified_runtime?` → `{ ok: true, pending_steers[] }` |
| `complete_task` | `work` | `F / F / F / T` | `task_id*`, `lease_token*`, `result*`, `verified_runtime?`, `expected_artifacts[]?`, `inline_artifacts[]?`（若 `dot` 后台写工具真遇确认弹窗的 Fallback 预案） → `{ task, result_id, manifest }`。若 `expected_artifacts` 有未提交文件返错拒绝；同内容重提交幂等返回原 `result_id`，异内容冲突报 `RESULT_CONFLICT` 严禁覆盖 |
| `release_task` | `work` | `F / F / F / F` | `task_id*`, `lease_token*`, `error*`, `retry?: bool`, `delay_seconds?`, `partial_artifacts[]?` → `{ task }` |
| `workspace_list` | `work` | `T / F / F / T` | `task_id*`, `lease_token*`, `root: "inbox"\|"workspace"\|"outbox"`, `subdir?` |
| `workspace_read_chunk` | `work` | `T / F / F / T` | `task_id*`, `lease_token*`, `root*`, `rel_path*`, `offset*`, `length*`（`<= 262144`）, `encoding: "utf8"\|"base64"` → `{ data, offset, length, total_bytes, eof, chunk_sha256, file_sha256 }` |
| `workspace_read_image` | `work` | `T / F / F / T` | `task_id*`, `lease_token*`, `root*`, `rel_path*`, `max_dim?`（默认 `1536`，上限 `2048`）→ MCP `image` 内容块（单响应图体 `<= 192 KiB`）+ 原图尺寸/MIME/`file_sha256`/`rel_path` 文本元数据 |
| `workspace_write_chunk` | `work` | `F / F / F / T` | `task_id*`, `lease_token*`, `file_id*`, `rel_path*`, `offset*`, `data_base64*`（原始字节 `<= 262144`）, `chunk_sha256*`, `target_root?: "outbox"\|"workspace"`。`file_id` 强绑定 `(task_id, target_root, rel_path)`；同区间同哈希幂等通过，**任何部分重叠或同偏移异内容一律拒收 `CHUNK_CONFLICT`** |
| `workspace_commit_artifact` | `work` | `F / F / F / T` | `task_id*`, `lease_token*`, `file_id*`, `rel_path*`, `total_bytes*`, `file_sha256*`, `mime_type?`, `target_root?: "outbox"\|"workspace"`, `expected_base_sha256?`。校验连续完整覆盖与整文件 SHA-256 后原子落盘：**`outbox/` 严格 write-once 不可变**（同路径同哈希幂等返回原 `artifact_id`，异哈希报 `ARTIFACT_CONFLICT`）；**`workspace/`（仅任务获显式 `rw` 授权时允许）须校验 `expected_base_sha256`**（新建为 `null`）乐观锁原子覆盖，不匹配报 `WORKSPACE_BASE_MISMATCH` |

**远端工具大小硬配额与错误语义**：
- 硬配额：`/mcp` 单请求体 `<= 512 KiB`；单分块原始数据 `<= 256 KiB`；单文件默认 `<= 64 MiB`；单任务 staging + outbox 配额 `<= 256 MiB`；严禁任何路径穿越与符号链接/NTFS Junction 逃逸。
- **远端工具 `isError` 语义**：面向云端 `dot`/Gemini 的远程工具遇参数错误、租约失效、校验失败或冲突时，返回 JSON-RPC `result` + **`isError: true`** + 清晰纠偏文本（确保云端模型准确感知操作失败并原地自纠，**切勿照搬第 5 节本地五端工具的 `isError: false`**）。

---

## 4. Runner 主动出站协议（`/runner/v1/*`）与防双投防双活状态机

副机主力（`machine_role: "training"`）与控制机本机后备（`machine_role: "dev_fallback"`）共用同一套代码与协议。

### 4.1 传输、端口、Job Object 与内存护栏
- **纯主动出站认证 HTTPS**：Runner 永不监听公网端口，仅向配置的逻辑入口列表发起认证 HTTPS 长轮询（`Authorization: Bearer <runner_token>` + `X-Runner-Id: <runner_id>`），显式**优先 IPv4 DNS 解析**，支持断线指数退避与逻辑入口自动切换。
- **隐私不离机**：线上仅传匿名 `slot_id`（如 `gemini-1`）；Cookie、账号邮箱、Profile 与 `chat_url` 100% 留存执行机本机。
- **可控系统 Chrome 与端口避让**：
  - 使用系统 Chrome + 按号独立 `UserDataDir`（`$SUPERSWARM_DATA_ROOT/profiles/<slot_id>`）；
  - 槽位本地 CDP 端口固定映射 **`19230..19249`**（避让常用 `9222` 与已有守护 `19222/19877/19878`；双机均已实核空闲），维护对话随时可经 `web_human_browser_attach` 附着巡逻；
  - Runner 本地管理与健康桥绑 `127.0.0.1` 的 **`19890..19899`**。
- **零依赖 Windows Job Object 防孤儿进程**：
  - 因为副机无 MSVC 编译链且 Node 无原生 Job Object API，由开发机编好的 `superswarm-core.exe run-in-job -- <cmd> <args...>`（复用同仓 `windows-sys` `Win32_System_JobObjects`，启用 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 且关闭 `BREAKAWAY_OK`）统一托管 `runner-node` 或其拉起的 Chrome 进程树，确保强杀时 **0 孤儿 Chrome / Crashpad 进程**。
- **内存红线与三态计数解耦**：
  - 始终分离 `queued` / `browser_active_pages` / `cloud_in_flight` 三类计数；单 Gemini 账号默认同刻最多 `1` 个活跃任务，首发活跃浏览器页数 `2..3`；
  - 当实时物理可用内存（`GlobalMemoryStatusEx`）`< 3584 MiB`（3.5 GiB）时，Runner 自动置 `admit_new_dispatch = false` 停拉新租约，不取消已在途云端工作。
- **防双活互斥（`slot_id` 排他租约）与 `dev_fallback` 优雅排空**：
  - 控制器为每个 `slot_id` 维护唯一排他归属 **`(active_owner_runner_id, slot_fence_gen)`**，防止主 Runner 抖动触发 `dev_fallback` 后双活互踩同一账号。
  - 仅当主 Runner 失联超阈值或无健康可用槽位，且 `dev_fallback` 已完成本机一次性登录态就绪时，才按需拉起 `dev_fallback`（平时 `0 MiB` 休眠）；当主 Runner 恢复健康时，控制器对 `dev_fallback` 下发 `drain: true`（停拉新单，保留心跳直到 `browser_active_pages == 0` 优雅退出；排空完成前阻止主 Runner 抢占该 `slot_id`）。

### 4.2 主动出站端点与两阶段防双投契约
1. **`POST /runner/v1/register`**：报 `runner_id`、`machine_role`、`protocol_version: "0.2"`、`boot_instance_id`、`max_browser_pages`、`capabilities`、`slots[{slot_id, provider: "gemini_web", cdp_port, state}]` → 返回 `{ session_gen, heartbeat_interval_sec, offline_threshold_sec, early_close_verified: false }`。新 `session_gen` 替代同 `runner_id` 旧会话写权限但不抹掉在途任务；若 `boot_instance_id` 变更，控制器可立即回收该 Runner 上 `send_permitted_at IS NULL` 的未发送租约。
2. **`POST /runner/v1/heartbeat`**：报 `session_gen`、`heartbeat_seq`（严格递增，旧序忽略）、`avail_ram_mb`、`mem_load_pct`、`admit_new_dispatch`、`counters: { browser_active_pages }`、`slots[]`（`ready|busy|reauth_paused|challenge_paused|cooldown|disabled`）、`active_leases[]` → 返回 `{ ok: true, drain: bool, release_pages: [{ task_id, lease_generation, slot_id, reason }], steer_dispatches: [{ task_id, lease_generation, message_seq, op_id, prompt, fallback_attachments[] }] }`。
3. **`POST /runner/v1/pull_lease`**（长轮询 `<= 25s`，按 `request_id` 幂等去重；仅 `admit_new_dispatch=true` 且非 `drain` 时调用）：返回 `{ lease: null }` 或 `{ lease: { task_id, lease_generation, slot_id, slot_fence_gen, action_kind: "new_chat"|"follow_up", message_seq, mode: "chat"|"task", model: "4_hydrogen"|"4_neon"|"4_carbon", claim_prompt, claim_token_hint, fallback_attachments: [{ file_id, rel_path, sha256, download_path }], lease_ttl_sec } }`。
   - **多轮 `swarm_send` 续聊唯一互斥规则**：正在持有页面的活跃任务**仅**经 `heartbeat.steer_dispatches` 下发续聊（含 `message_seq`、`op_id` 与可选 `fallback_attachments`）；仅当页面已关闭且需重开本机已保存 `chat_url` 续聊时才经 `pull_lease(action_kind="follow_up")` 下发。所有 `follow_up` **强亲和钉死原 `runner_id`**，若原 Runner 离线或本机缺失 `chat_url`，直接向调用方返回 `isError: false` 业务错 `RUNNER_PINNED_OFFLINE` / `CHAT_URL_MISSING`，严禁 failover 错开新对话。
4. **`GET /runner/v1/tasks/{task_id}/attachments/{file_id}`**：Runner 携带 `Authorization`、`X-Runner-Id`、`X-Lease-Generation` 流式下载 `fallback_attachments` 原件并核对 `sha256` 后供原生 `+` 上传兜底。
5. **`POST /runner/v1/begin_send`（每条消息级两阶段防双投门控）**：
   - 执行时机：开新页（或打开绑定 `chat_url`）→ 切模式/模型并 **DOM 二次核验命中** → 填入领单口令/附件 → 原子落盘本地 `runner-ledger.json` → **点击发送按钮前一瞬**调用：
     - 请求：`{ runner_id, session_gen, task_id, lease_generation, message_seq, slot_id, slot_fence_gen, op_id }`
     - 响应：`{ permit_granted: bool, reason?: "stale_generation"|"task_cancelled"|"session_superseded"|"runner_mismatch"|"slot_fenced" }`
   - **硬不变量（Fail-Closed 零双投）**：
     - 门控键为 **`(task_id, lease_generation, message_seq)`**，确保首轮与第 2+ 轮续聊均拥有独立持久门控；
     - 控制器持久化写入 `send_permitted_at` 后才返回 `permit_granted: true`；
     - 未发放过 `begin_send` 许可的租约到期可回收并递增 `lease_generation`；**一旦发放许可，永不因超时自动换号或重发**；
     - 若发放许可后超过 `claim_grace_timeout_sec`（默认 `240s`）仍未见云端 `claim_task`，控制器自动将任务转为 `unknown_needs_reconcile` 并告警（不再永久沉默死锁，允许维护对口/调用方核查后调用 `swarm_release(force_reconcile=true)` 释放 `cloud_in_flight` 席位）。
6. **`POST /runner/v1/report_progress`**：幂等带 `(task_id, lease_generation, message_seq, op_id)`，阶段枚举完整闭环：`dispatching` | `prompt_sent_unconfirmed` | `dispatch_failed` | `slot_paused` | **`reconcile_confirmed_failed`**（只读复查本机 `chat_url` 证实网页报错未发出，安全结案） | **`reconcile_unknown`**（无法确定是否已发出，转 `unknown_needs_reconcile` 挂起待核）。
7. **`POST /runner/v1/reconcile_query`**：Runner 启动/重连首拍把本地 `runner-ledger.json` 中全部非终态条目批量送审，控制器按权威状态返回处置动作（`wait_or_hold_page` / `release_page` / `inspect_readonly_chat_url` / `mark_unknown_needs_reconcile`）。迟到旧代永远不得写入或释放新代。
8. **留页策略**：默认 `early_close_verified = false`，保守留页至网关下发 `release_pages` 再优雅关页；仅当 Stage 2 实测三维矩阵全部通过后方可打开早关页特性开关。

---

## 5. 本地五端 Agent MCP 工具面（极简清爽、零红框业务错）

面向本机全部 AI 宿主（Antigravity / Codex / Claude Code / Windsurf / DSH）提供 stdio 与可选本机 `14588` HTTP 网关挂载；训练机本地 Agent 亦可直接运行开发机交付的 `superswarm-core.exe`（客户端模式连主控入口）统一调用共享号池。

### 5.1 返回体与友好业务错规范
- 单次工具默认返回 **`< 10 KiB`**；超长正文自动落盘产物，默认返回摘要与本地路径（支持 `view: "summary"|"tail"|"full"`）。
- **常规业务错误绝不标 `isError: true`**：遇 `NO_FREE_SLOTS`、`EFFORT_UNSUPPORTED_FOR_PROVIDER`、`MODEL_UNAVAILABLE`、`RUNNER_OFFLINE`、`RUNNER_PINNED_OFFLINE`、`CHAT_URL_MISSING`、`ACCOUNT_COOLDOWN`、`INGRESS_UNHEALTHY`、`WORKSPACE_OUT_OF_BOUNDS`、`TASK_NOT_FOUND`、`ARTIFACT_CONFLICT`、`UNKNOWN_NEEDS_RECONCILE` 时，返回脱敏清晰的中文 Markdown 说明 + `structuredContent: { ok: false, error: { code, message, retryable, retry_after_sec?, suggested_action } }` 且 **`isError: false`**。

### 5.2 六个核心工具
1. **`pool_status`**（`{ include_usage?, include_slots? }`）：返回按 `dot` / `gemini_web` 分组的实时软/硬空位、三态计数、动态模型/模式/档位目录、主/备 Runner 健康态（含副机可用内存）、逻辑入口健康与本地累计战绩摘要。
2. **`swarm_spawn`**：支持单任务或批量 `workers[]`（1..16）并发派发：
   - `name`（如 `swarm-1`，省略自动顺编）、`provider`（`dot` | `gemini_web` | `auto`）、`model`（按动态目录别名解析）；
   - `effort?`：仅 `dot` 有效（`low/medium/high/max/persistent/ultra`）；若对 `gemini_web` 传入 `effort`，直接返回 `isError: false` 业务错 `EFFORT_UNSUPPORTED_FOR_PROVIDER`；
   - `mode?`：仅 `gemini_web` 有效，V2.2.18 起对外业务派单全面锁定 `task`（可省略，`chat` 已禁用并拒为 `MODE_UNSUPPORTED_FOR_PROVIDER`）；
   - `subagent_count?`：`dot` 同号分组并发子代理数（默认 1）；
   - `prompt`、`attachments[]`、`workspace?: { root_path, access: "ro"|"rw", allowed_globs? }`；
   - **原生支持多思路交叉找反例**：`attach_artifacts_from_tasks: [{ task_id, artifact_ids? }]`，使用**同卷只读硬链接（hardlink）、跨卷降级复制**（严禁 symlink）将上轮产物引入本轮 `inbox/`；
   - **原生支持工程迭代版本链**：`iteration?: { group_id, round_index, baseline_artifact_id?, stop_condition?, mark_as_best_criteria? }`，账本按 `group_id` 索引各轮产物、对比依据与当前最佳 `best_artifact_id`，供 `swarm_collect(iteration_group_id=...)` 直接检索续跑；
   - `notify_caller?: { machine_id?, host, surface?, conversation_id }`、`idempotency_key?`。
3. **`swarm_send`**（`{ task_id, message, attachments?, idempotency_key? }`）：分配单调 `message_seq` 发送中途纠偏或续聊指令及补充附件。
4. **`swarm_collect`**（`{ task_ids[]?, iteration_group_id?, view?, wait_seconds?: 0..30, verify_checksums?: true }`）：返回进展/终态、`requested` vs `verified` 运行配置、SHA-256 复核通过的本地产物清单、迭代最佳版本摘要与每任务精确/估算用量明细；重复收取已完工任务严格幂等不重跑模型。
5. **`swarm_release`**（`{ task_ids[], cancel_running?, force_reconcile?, reason? }`）：取消任务、通知 Runner 关页、回收租约与席位；`force_reconcile=true` 用于在人工/维护核查后安全核销 `unknown_needs_reconcile` 席位。
6. **`pool_manage`**（`{ action: "list_accounts"|"add_account"|"set_account_state"|"set_slot_caps"|"issue_oauth_otp"|"list_runners"|"pair_runner"|"set_ingress"|"probe_health"|"export_usage"|"mark_iteration_best", ... }`）：支持运行期热管理与一次性 OAuth 审批码签发，绝不硬编码服务器。

---

## 6. 容错机制、离线补投通知与本地持久化用量明细

### 6.1 `dot` 四层容错与单号自动冷却
1. 独立记录 `requested_model`/`requested_effort` 与 `verified_model`/`verified_effort`，明示任何降档；
2. 领单后临近租约超时仍未 `complete_task` 时，先复查 `outbox/` 已提交产物并发送有次数上限的催交门铃；
3. 云端工具参数/校验错返回可读纠偏引导，支持模型原地自纠重试；
4. 超限强释槽位并交回已落盘半成品与卡点；单号遇限额/429 自动仅将该 `slot_id` 置入 `cooldown`（带 `cooldown_until`），无缝切向同族健康号，全池冷却明报恢复时间绝不盲撞风控。

### 6.2 定向完成唤醒与关机恢复（严格对接交流核心真实接口）
- **主投递通道（实查 `communication-core` 源码修正）**：由于线上 `communication-core` 的 `local_file` 仅报文件修改时间与字节数、不解析 JSONL 内容且不支持按行动态路由目标，**任务完成定向唤醒一律由 `superswarm-core` 复用本机 `communication-core` 的回环端点发现机制（读取 `active-service.endpoint.json` 与本机授权令牌），直接调用 `communication_send_message` 投递给 `notify_caller`**（带幂等键 `dedupe_key = "superswarm:done:<task_id>:<revision>"` 与 `delivery_policy = "next_model_boundary"`），免去调用方预订阅并原生获得交流核心离线队列持久化补投；Runner 单槽重验/风控告警同样优先直投维护对口或猫猫连线，`$SUPERSWARM_DATA_ROOT/events/*.jsonl` 仅作本地轮转审计日志。
- **两档关机恢复口径（坦诚边界，不画空饼）**：
  - **模式 A（开发机主控部署，Stage 1/2 默认）**：
    1. *已完成通知补投*：任务在开发机在线期间完成并送入交流核心后，即便 IDE 已关闭或电脑重启，重新打开 Antigravity / Codex 仍自动收到补投完成通知与产物路径；
    2. *全机关机重启主动复查*：开发机重启启动 `superswarm-core` 后，自动扫描未终态账本对在途任务发起催交门铃 / `reconcile_query` 复查补收，绝不盲目重跑模型。
  - **模式 B（常在线逻辑阵列节点托管主控，可选平滑迁移）**：将同一个 `superswarm-core` 单二进制（Win64 或 Linux musl）部署在常在线节点（如 24h 开机训练机或云端节点），开发机仅以轻量客户端连接——此时开发机关机期间云端实时交卷仍 100% 在线暂收，开机即取。

### 6.3 本地持久化战绩与用量明细（精确实测 vs 透明估算）
所有记录持久化写入 `ledger.redb` 与 `telemetry/usage-records.jsonl`：
- **精确硬数据**：`task_id`、匿名 `slot_id`、`provider`、`requested_runtime` / `verified_runtime`、`created_at` / `claimed_at` / `completed_at`、`wall_duration_ms`、`active_agent_seconds`、`gateway_visible_bytes_in/out`、`gateway_visible_tokens_floor`（过网关文本精确下界）、产物数量与总字节、重试次数、冷却记录；
- **透明云端估算**：`estimated_cloud_tokens`（显式标 `method: "estimated_v1"` 与估算依据）与 `provider_quota_observation`（直接可读时记实测值，不可见**严格记 `"unknown"`**，绝不编造平台隐藏余额）。

---

## 7. 强制自动化、性能与真机验收门禁（拒绝纸面刷绿）

### 7.1 自动化单测、三断点仿真与必红反例（Stage 1 & Stage 2 门禁）
1. **协议比特级与安全反例套件**：覆盖 `server/discover`、`initialize` 协商、顶层 `capabilities.events`、全方法 `_meta` 剥离、HTTP `202` 通知、Standard Webhooks 签名与 300s 双签轮换、Challenge `-32015` 及事务后复查、`410` 自动停用、OAuth DCR 重启存活、表单编码 `/oauth/token`、`OPTIONS` 预检、OTP 审批码绑定 `principal_id` 与 PKCE 重放拒绝；**坏反例必红验证**：路径穿越与 NTFS Junction 逃逸拒收、302 重定向 SSRF 绕过拒收、FakeIP `198.19.0.x` 直连拦截但 DoH+代理放行、公网 `/v1/*`（含编码变体）严格 `404`、本地 MCP 业务错 `isError: false`、远端工具校验错 `isError: true`。
2. **三断点防双投 + 多轮续聊 + 防双活 + Dot 四层容错仿真**：
   - 断点 1（`begin_send` 前崩溃正常递增重派 vs `begin_send` 后无 `chat_url` 崩溃拒重派并超时升 `unknown_needs_reconcile`）与第 2 轮 `message_seq=1` 独立门控；
   - 断点 2（云端已 `claim_task` 后 Runner 重启跳过重派取同结果）；
   - 断点 3（网关已 `complete_task` 丢回执后幂等返同 `result_id` 且拒绝异内容覆盖）；
   - `dev_fallback` 与主 Runner 同 `slot_id` 排他互斥与 `drain` 排空仿真；Dot 四层容错单测。
3. **附件完整性套件**：分块断点续传、部分重叠区间拒收 `CHUNK_CONFLICT`、`outbox/` 异哈希覆盖拒收 `ARTIFACT_CONFLICT`、`workspace/` `rw` 基线不匹配拒收 `WORKSPACE_BASE_MISMATCH`。

### 7.2 性能、内存与强杀零孤儿量化门禁（实测，不靠猜）
- **`superswarm-core`**：Windows 下双口径实测 **`PrivateWorkingSet` 与 `PrivateUsage`** —— 闲时 `<= 24 MiB`，连续 `100 MiB` 分块流式压测持续采样峰值 `<= 64 MiB`，冷启动 `< 100 ms`，本地 `pool_status` / `swarm_spawn` P99 `< 50 ms`，单响应 `< 10 KiB`。
- **`runner-node`**：① 临时调高内存门槛经真实 `GlobalMemoryStatusEx` 触发 `admit_new_dispatch=false` 拒接新单（非 Mock 数字）；② 对运行中的 Runner/包装器执行 **`taskkill /F` / `TerminateProcess` 强杀**后，复查 Chrome 与 Crashpad 残留进程数为 `0`；③ IPv4 优先建连 `< 2s`。

### 7.3 真机端到端验收门禁（零 Mock 签收）
1. **Stage 1（`dot` 真机闭环）**：
   - 使用一份无敏感信息测试图片，验收：① 读出**仅图内可见**细节；② 产物文件写回本地并核对 SHA-256 完全一致；③ **专门实测后台 `workspace_write_chunk`/`commit` 是否触发 `dot` Custom Rule 确认弹窗**（如触发按预案配预批准或启用 `complete_task` 内联小产物兜底并复测）；④ **重启 `superswarm-core` 服务后免重新授权直接跑通第 2 单**（实证持久化 OAuth 2.1 DCR 真有效）；⑤ 记录总耗时、实核模型/档位、双边用量（不可见标 `unknown`）与交流核心完成通知唤醒（含关闭终端重开后的补投验真）。
2. **Stage 2（训练机 Gemini + 本机后备 + 面板）**：
   - 实测每任务新开隔离对话、模式与模型 DOM 二次核验、非文本附件收发、双槽并发 + 单槽限额冷却隔离；
   - **留页 vs 早关页三维实测矩阵**：分别测试 `Chat` 与 `Task` 模式、长耗时（`>= 60s`）交卷以及早关页后 `swarm_send` 重开续聊，全部无损才允许开启 `early_close_verified`；
   - 停止训练机 Runner 实测开发机 `dev_fallback`（须预先完成 1 个备用槽登录态）自动接管与恢复后 `drain` 优雅退场；验证干净 Win64 产出包（附 SHA-256）热切与训练机本地客户端便捷配置。
3. **Stage 3（脱敏入仓、全局规则与双盲验收）**：
   - `scripts/check_redaction.py` 含必红反例验证通过且全仓 `0` 命中，按串行写窗精确提交推送共享仓 `main`；
   - 对接双端全局 RULES 主线补入极简触发边界，并拿无项目背景新对话完成「重活主动并行选用带回真产物 + 随手小题绝不乱派」双盲验收。
