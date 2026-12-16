# SuperSwarm MCP

> 当前状态：**Stage 1（Rust 核心 + OpenAI `dot` 满血云端蜂群）与 Stage 2（双机同源核心 + 训练机 Gemini 多号自动早关页高并发执行器 + 默认 `4_carbon/task` + 本机只读状态看板 + 可选独立/Broker 接入）已全部真机全链路通关**

**SuperSwarm MCP** 是一套独立可选装、高速低内存的 Model Context Protocol (MCP) 调度服务与一体化远程任务网关，让本机各端 AI 代理（Antigravity、Codex、Claude Code、Windsurf/Devin、DeepSeek Harness 等）能够通过纯官方合规机制，按需并行调度多个 **OpenAI ChatGPT/Codex `dot`** 账号与多个 **Google Gemini 网页端** 账号。

---

## 核心设计目标

1. **独立选装、轻量无侵入**：与本机核心工具（如 `sandbox`、共享 HTTP 网关）完全解耦。不需要云端多号蜂群的用户零安装、零内存、零网络负担；需要时只需在客户端 MCP 配置中增加一段独立 `stdio` 配置即可随时开关。
2. **100% 官方合规路径（不做逆向反代）**：
   - 不抓 Cookie、不破解上游私有协议；
   - `dot` 账号通过官方 **MCP 2.0 (`2026-07-28`) + MCP Events**（`task.available` Webhook 门铃）秒级唤醒，任务拉取、工作区文件读写与成果提交走统一授权的远程 MCP 端点；
   - 远程访问与交卷采用持久化 **OAuth 2.1 (DCR + PKCE)** 与任务级临时授权租约，服务或电脑重启后无需重新绑定。
3. **极速响应与极低内存（Rust 核心）**：
   - 核心调度器、号池账本（`redb`）、持久化 OAuth/MCP 网关、逻辑入口路由、Windows Job Object 托管包装器（`run-in-job`）与本机只读状态看板均内置于单一 **Rust** 可执行文件（支持 Windows x64 原生编译与 Linux `x86_64-unknown-linux-musl` 静态编译）；
   - 闲时常驻私有内存约 `2~4 MiB`（硬红线 `<= 24 MiB`），100 MiB 流式附件传输峰值私有内存 `< 7 MiB`，本地 `tools/list` 全量 `< 10 KiB`。
4. **逻辑阵列一等抽象（不锁死任何物理服务器）**：
   - 公网入口与跨机执行节点全部抽象为可动态增删替换的逻辑入口/逻辑阵列，绝不硬编码服务器 IP、主机名或固定节点数量。
5. **非文本附件一等公民**：
   - 发卷输入（图片、PDF、代码目录、数据集、HTML/3D 产物等）与交卷产物均原生支持分块续传、SHA-256 完整性校验与多模态看图检查；任务自有交卷箱（`outbox/`）独立于外部工作区挂载权限，支持安全无弹窗落盘。
6. **任务上下文严格隔离与资源守护**：
   - Gemini 网页端执行器由独立 Node 守护（`runner-node/`）驱动系统 Chrome 独立用户目录与 CDP 端口，默认每任务新开全新对话并隔离回收；内置实时物理内存水位熔断、Windows Job Object 零孤儿回收与开发机按需后备自动排空（`drain`）。

---

## 目录结构

```text
mcps/superswarm-mcp/
├── core/                           # Rust 核心（stdio 本地 MCP + 一体化远程网关 + redb 账本 + run-in-job + 本机回环只读看板）
├── runner-node/                    # Gemini 网页端隔离浏览器执行器（Node + playwright-core + 系统 Chrome CDP）
├── docs/
│   ├── PROTOCOL_CONTRACT_V02.md    # 正式协议与工程契约（v0.2）
│   ├── ARCHITECTURE_DRAFT.md       # 总体拓扑与分阶段架构说明
│   ├── DOT_INSTRUCTIONS_TEMPLATE.md# OpenAI dot 接入与常驻协作指令模板
│   └── COLLAB_BOUNDARY.md          # 共享仓库协作与验收门禁说明
└── scripts/
    ├── check_redaction.py          # 全仓隐私脱敏扫描门禁脚本
    ├── cloudflared-config.example.yml # 命名隧道严格路径白名单示例
    └── generate_client_snippet.py  # 五端独立可选装配置片段生成与本地 stdio 探活脚本
```

---

## 平台能力建模（如实区分，绝不强行拉平）

| 平台类型 | 调度与唤醒方式 | 模型与档位能力 | 并发与额度管理 |
|---|---|---|---|
| **GPT / `dot`** | 纯官方 MCP 2.0 Events（`task.available` 门铃）+ 远程 MCP 工具，无需开浏览器 | **模型 + 思考档位**（如 `GPT-6.3 Astra`、`SOL` 配 `low / medium / high / max / persistent / ultra`，支持私有 `[dot_defaults]` 默认档，并分别记录请求值与实核值） | 单账号硬上限（如 6 路云端子代理）+ 舒适软上限（默认 3 路）+ 单号冷却管理 |
| **Gemini 网页端** | 隔离浏览器执行器（专用副机为主 + 开发机按需后备自动排空）每次新开独立对话、选模式与模型、发简短领单口令；大文件与交卷走统一远程 MCP | **仅模式（`对话` / `任务`）+ 纯模型**（如 `4 Hydrogen`、`4 Neon`、`4 Carbon`；网页端**无独立思考档位**；`[gemini_defaults]` 默认 `4_carbon` + `task` 模式） | 多号自动均衡横向铺开；开启顶层 `early_close_verified = true` 后任务认领即秒关标签页释放 Chrome 内存，支持 `pool_manage(action="set_slot_caps")` 将单号软/硬上限按需调至最高 15（单号已实测同时 13 已领 + 1 已发 = 14 路云端在飞、浏览器活跃页 `<=1`） |

---

## 独立可选装接入指引（五端通用，零侵入）

`SuperSwarm MCP` **不强行绑定共享 HTTP 网关（如 `14588`），也不修改其他 MCP 配置**。所有运行状态、加密凭据（Windows DPAPI / 系统密钥链）、OAuth 客户端、隧道配置、浏览器独立 Profile、任务附件与用量明细均存放在仓库之外的便携数据目录 `SUPERSWARM_DATA_ROOT`（推荐本机常驻磁盘路径，如 `%USERPROFILE%\.codex-toolkit\superswarm`，切勿指向非常驻外置移动硬盘）。

### 第 1 步：构建或放置核心程序

在有 Rust 工具链的机器上构建并安装至仓外私有目录：

```powershell
cargo build --release --manifest-path mcps/superswarm-mcp/core/Cargo.toml
# 将产物复制到仓外私有运行目录，例如：
# $env:USERPROFILE\.codex-toolkit\superswarm\bin\superswarm-core.exe
```

无编译环境的辅助机器（如训练机）可直接拷贝同一架构校验过 SHA-256 的 `superswarm-core.exe` 至本机 `$SUPERSWARM_DATA_ROOT/bin/`，零额外运行库依赖。

### 第 2 步：准备仓外私有配置与启动常驻网关服务

在 `$SUPERSWARM_DATA_ROOT/config.toml` 写入本机私有配置（切勿入库），包含：
- `gateway_port`（本机回环网关端口，如 `18790`）、`control_port`（管理回环端口）；
- `logical_ingress_urls = ["https://<你的逻辑入口域名>"]` 与 `allowed_origins = ["https://chatgpt.com"]`；
- `notify_enabled = true`（开启任务终态主动唤醒通知）；
- `early_close_verified = true`（写在 TOML 顶层首个 `[表名]` 之前或 `[runner]` 内，确认执行器已配套早关页协议后开启，任务被云端认领即自动关页防 Chrome 内存累积）；
- 可选 `[dot_defaults]`（未显式指定模型/档位时默认 `GPT-6.3 Astra` + `persistent`）与 `[gemini_defaults]`（默认 `model = "4_carbon"`、`mode = "task"`，显式指定不受影响）；
- 可通过 `pool_manage(action="set_slot_caps", principal_id=..., soft_cap=..., hard_cap=...)` 按账号调整软/硬并发上限（最高 15）；遇云端高并发偶发停滞单可通过 `swarm_send` 原地重开会话催交。

后台启动常驻核心与严格路径白名单隧道（示例参考 `scripts/cloudflared-config.example.yml`）：

```powershell
$env:SUPERSWARM_DATA_ROOT = "$env:USERPROFILE\.codex-toolkit\superswarm"
& "$env:SUPERSWARM_DATA_ROOT\bin\superswarm-core.exe" serve
```

> 同一份 `superswarm-core.exe` 在不带参数直接以 `stdio` 启动时，会自动附着已在运行的常驻核心控制面；若尚未启动常驻服务，亦可独立工作。

### 第 3 步：按需为本机任意 AI 客户端独立选装（随时一键开关）

可运行内置零依赖脚本生成当前机器路径的配置片段并执行本地只读 `tools/list` 探活（脚本只打印片段，不自动改写你的客户端配置文件）：

```powershell
python mcps/superswarm-mcp/scripts/generate_client_snippet.py --probe
```

- **Antigravity / Claude Code / Windsurf（JSON `mcpServers` 格式）**：

```json
{
  "superswarm": {
    "command": "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm\\bin\\superswarm-core.exe",
    "args": [],
    "env": {
      "SUPERSWARM_DATA_ROOT": "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm"
    }
  }
}
```

- **Codex CLI / Desktop（`config.toml` 格式）**：

```toml
[mcp_servers.superswarm]
command = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm\\bin\\superswarm-core.exe"
args = []

[mcp_servers.superswarm.env]
SUPERSWARM_DATA_ROOT = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm"
```

- **可选通过本机共享 HTTP Broker 统一接入**：若本机已使用 `mcps/broker`，也可在仓外 `broker-private.env.json` 中显式设置 `"CODEX_TOOLKIT_ENABLE_SUPERSWARM_MCP": "1"` 与 `"SUPERSWARM_DATA_ROOT"`（默认关闭，不启用时零占用且返回 404），启用后各客户端直接指向 `http://127.0.0.1:14588/superswarm/mcp` 即可共享复用同一常驻控制面。

- **随时停用 / 卸载**：从对应客户端配置中删除或禁用 `superswarm` 段即可恢复零占用；常驻仓外数据与账本完整保留在 `$SUPERSWARM_DATA_ROOT`，不会污染任何其他工具。

> 提示：修改客户端磁盘上的 MCP 配置文件后，请重启对应客户端（或使用宿主支持的热刷新入口）以加载这 6 个极简本地工具：`pool_status`、`swarm_spawn`、`swarm_send`、`swarm_collect`、`swarm_release`、`pool_manage`。

---

## 日常 6 工具快速调用示例

实际默认模型/模式以本机 `$SUPERSWARM_DATA_ROOT/config.toml` 配置为准（当前推荐默认：`dot` 为 `GPT-6.3 Astra + persistent`，`gemini_web` 为 `4_carbon + task`），实际运行状态与双边用量一律以工具回执及账本记录为准。

1. **派单前查空位与在线执行器（`pool_status`）**：
   ```json
   {}
   ```
2. **后台派发任务（`swarm_spawn`）**：省略 `model`/`mode`/`effort` 自动套用私有默认档；传 `notify_caller` 可在任务终态经交流核心主动唤醒当前会话，发完即可继续干其他活无需死等：
   ```json
   {
     "name": "research-branch-a",
     "provider": "gemini_web",
     "prompt": "请读取 inbox/ref.png 并输出分析报告至 outbox/report.md，完成后调用 complete_task 交卷。",
     "attachments": [{"path": "C:/path/to/ref.png", "alias": "ref.png"}],
     "notify_caller": {
       "machine_id": "development",
       "host": "antigravity",
       "surface": "desktop",
       "conversation_id": "<当前对话ID>"
     },
     "idempotency_key": "research-branch-a-001"
   }
   ```
3. **查收结果与校验 `outbox/` 成品（`swarm_collect`）**：支持 `view="summary"|"full"`、`verify_checksums=true` 与 `cursor` 分页；收到终态通知后按 `manifest[].rel_path` 到本机 `$SUPERSWARM_DATA_ROOT/workspaces/<task_id>/outbox/` 读取已验哈希的成品：
   ```json
   {
     "task_ids": ["task_xxx"],
     "view": "full",
     "verify_checksums": true
   }
   ```
4. **原对话续问 / 催交（`swarm_send`）**：支持在早关页或重启后自动重开原会话追加指令，高并发偶发云端停滞时可原地催交救活：
   ```json
   {
     "task_id": "task_xxx",
     "message": "请补充边界反例并将终稿写入 outbox/report.md 后调用 complete_task 交卷。",
     "idempotency_key": "followup-001"
   }
   ```
5. **取消或释放异常占坑任务（`swarm_release`）**：释放排空队列或确认未发出的 `unknown_needs_reconcile` 单据（`force_reconcile: true`）；管理号池软/硬上限使用 `pool_manage(action="set_slot_caps", ...)`。

---

## 本机只读 Web 状态与战绩明细面板

核心内置零外部依赖、零新增常驻进程的本机回环只读看板，可直观查看各平台实时软/硬空位、三态计数、进行中任务、历史战绩与用量明细（自动对账号和任务做匿名短代号处理，区分精确硬数据与按字节透明估算词元），以及执行器与逻辑入口状态：

```powershell
$env:SUPERSWARM_DATA_ROOT = "$env:USERPROFILE\.codex-toolkit\superswarm"
& "$env:SUPERSWARM_DATA_ROOT\bin\superswarm-core.exe" panel
```

- 控制台会输出**本机回环 `/ui/` 地址**与**两分钟内有效的一次性查看码**；
- 在本机浏览器打开该地址输入查看码即可进入面板，已解锁标签页支持刷新留页（8 小时或服务重启后重新获取）；
- 安全边界：看板仅挂载在回环管理端口，公网监听网关路径全部返回 `404`；页面内零管理密钥、零外部 CDN、强制只读并开启防爆破限频。

---

## 便携数据目录与隐私边界

所有运行状态、加密凭据、OAuth 注册记录、隧道配置、浏览器独立 Profile、任务附件、归档目录与用量明细均存放在仓外 `SUPERSWARM_DATA_ROOT` 下（默认 4 GiB 工作区软配额，审计/用量日志单文件 16 MiB × 3 滚存，且自动保护任务唯一 `outbox/` 成品不误删）。

代码仓库内严禁出现任何个人域名、令牌、私钥、公网 IP、主机名、账号邮箱或真实对话 UUID。每次提交前请运行脱敏门禁校验：

```powershell
python mcps/superswarm-mcp/scripts/check_redaction.py
```

---

## 文档导航

- [正式协议与工程契约（v0.2）](docs/PROTOCOL_CONTRACT_V02.md) — MCP 2.0 Events 握手与签名、持久化 OAuth 2.1 DCR、跨机执行器主动出站协议、两阶段防双投状态机、本地 MCP 工具面、容错与验收门禁。
- [OpenAI `dot` 接入与常驻指令模板](docs/DOT_INSTRUCTIONS_TEMPLATE.md) — 远程插件挂载、刷新工具检查事件清单、自定义指令持久化与真机验真步骤。
- [架构设计说明](docs/ARCHITECTURE_DRAFT.md) — 问题背景、总体拓扑、核心原则、工具概览与分阶段路线。
- [协作与维护边界](docs/COLLAB_BOUNDARY.md) — 共享仓库协作规则、目录隔离与真实验收门禁。
