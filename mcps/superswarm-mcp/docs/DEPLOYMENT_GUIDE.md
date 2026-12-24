# SuperSwarm MCP 完整部署与运维手册

> 适用对象：希望从零部署并长期稳定运行 **SuperSwarm MCP**（纯官方合规多号池云端蜂群调度服务，含 OpenAI `dot` 与 Google Gemini 网页端多号并发）的开发者与运维人员。
>
> 安全红线：本文档示例中的所有域名、隧道 ID、令牌与本地路径均为占位符。**严禁**将真实域名、账号邮箱、Cookie、密钥、OAuth 凭据或仓外配置文件提交至任何 Git 仓库。

---

## 目录

1. [架构总览与部署模式选择](#1-架构总览与部署模式选择)
2. [前置准备与环境要求](#2-前置准备与环境要求)
3. [第一步：编译或获取 Rust 核心程序](#3-第一步编译或获取-rust-核心程序)
4. [第二步：准备仓外私有数据目录与核心配置](#4-第二步准备仓外私有数据目录与核心配置)
5. [第三步：配置公网 HTTPS 入口（Cloudflare Tunnel 推荐方案）](#5-第三步配置公网-https-入口cloudflare-tunnel-推荐方案)
6. [第四步：启动常驻总控服务并验证公网安全隔离](#6-第四步启动常驻总控服务并验证公网安全隔离)
7. [第五步：为本地 AI 客户端接入 SuperSwarm（6 工具独立可选装）](#7-第五步为本地-ai-客户端接入-superswarm6-工具独立可选装)
8. [第六步：接入 OpenAI `dot` 账号（单号 / 多号 Pro & Team 通用）](#8-第六步接入-openai-dot-账号单号--多号-pro--team-通用)
9. [第七步：接入 Google Gemini 网页端多号执行器（`runner-node`）](#9-第七步接入-google-gemini-网页端多号执行器runner-node)
10. [第八步：开机无黑框常驻守护配置（Windows）](#10-第八步开机无黑框常驻守护配置windows)
11. [第九步：本机只读状态与用量看板及日常工具速查](#11-第九步本机只读状态与用量看板及日常工具速查)
12. [第十步：安全升级、备份回退与常见故障排查](#12-第十步安全升级备份回退与常见故障排查)

---

## 1. 架构总览与部署模式选择

SuperSwarm MCP 由两个解耦组件构成，全部运行状态与凭据保存在仓库之外的便携数据目录 `SUPERSWARM_DATA_ROOT`（默认 `~/.codex-toolkit/superswarm`）：

| 组件 | 技术栈 | 职责 | 资源占用 |
|---|---|---|---|
| **核心调度与网关** (`superswarm-core`) | 单一 Rust 二进制 | 本地 MCP (`stdio`) + 一体化远程 OAuth 2.1/MCP 2.0 网关 + `redb` 账本 + 本机回环只读看板 (`panel`) + Windows 进程树托管 (`run-in-job`) | 闲时私有内存 ~2–15 MiB |
| **Gemini 隔离浏览器执行器** (`runner-node`) | Node.js `>= 24` + `playwright-core` + 系统 Chrome | 主动出站 HTTPS 拉单、按账号隔离独立 Chrome Profile 与 CDP 端口、DOM 二次核验选模、领单即早关标签页释放内存 | 闲时 ~60 MiB；活跃页按需启停、默认 0 驻留页 |

### 三种常见部署拓扑（按需选择）

1. **纯 `dot` 极简模式（单机，无需 Node / Chrome）**
   - 仅部署 `superswarm-core` + 公网 HTTPS 隧道即可调度 1 个或多个 OpenAI `dot` 账号，完全后台事件驱动，零浏览器开销。
2. **单机全能模式（`dot` + `Gemini` 同机部署）**
   - 在同一台电脑运行 `superswarm-core`、`cloudflared` 与 `runner-node`（可配置 `machine_role = "training"` 作为常驻主力，或 `dev_fallback` 按需启停）。
3. **双机分离模式（推荐生产形态：主力开发机总控 + 闲置副机跑 Gemini 执行器）**
   - **主控机**：运行 `superswarm-core serve` + `cloudflared` + 客户端 MCP 发起端；不占用浏览器内存。
   - **副机（执行节点）**：仅运行 `runner-node`，通过公网 HTTPS 主动出站拉单（**零局域网 IP 依赖、跨公网自动断线重连**）；副机若仅作远端执行方，无需在副机 AI 客户端安装 6 个发起端工具（如需在副机直接发单再按需安装）。

---

## 2. 前置准备与环境要求

### 基础依赖
- **操作系统**：Windows 10/11 x64（已完整实测，支持 Windows DPAPI 密钥加密与 Job Object 进程托管）；Linux x64 亦支持核心静态编译（`x86_64-unknown-linux-musl`）。
- **构建核心（仅需在有编译环境的机器执行一次）**：Rust 稳定版工具链（推荐 `rustc >= 1.85`，支持 Rust 2024 edition；Windows 需 MSVC Build Tools）。无编译环境的副机可直接拷贝同架构校验过 SHA-256 的 `superswarm-core.exe`。
- **公网 HTTPS 入口**：
  - 准备一个自有域名（任意低价 `.xyz` / `.top` 等均可，约 \$1/年）并免费托管 DNS 至 **Cloudflare**；
  - 安装官方 [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)（零公网服务器费用，无需开放路由器端口）。
  - *替代方案*：如果你已有公网 VPS + Nginx/Caddy 反代，只要满足相同的严格路径白名单与标准 HTTPS 证书即可，架构不绑定任何特定服务商。
- **若接入 Gemini 网页端（`runner-node`）**：
  - Node.js `>= 24.0.0`；
  - 系统已安装标准 Google Chrome 浏览器；
  - 建议执行机物理内存剩余 `>= 4 GiB`（内置 `min_avail_ram_mb = 3584` 保护线，低于此阈值自动暂停拉单但不中断云端已领任务）。
- **可选验证脚本环境**：Python `>= 3.9`（仅用于运行 `generate_client_snippet.py` 与 `check_redaction.py`，纯标准库零第三方依赖）。

### 存储路径红线
- `SUPERSWARM_DATA_ROOT` **必须指向本机常驻磁盘**（如 `C:\Users\<你的用户名>\.codex-toolkit\superswarm`），切勿指向经常拔插的外置移动硬盘。

---

## 3. 第一步：编译或获取 Rust 核心程序

克隆或进入仓库目录后编译 Release 二进制：

```powershell
# 在仓库根目录执行
cargo build --release --manifest-path mcps/superswarm-mcp/core/Cargo.toml
```

将编译产物复制到仓外私有运行目录：

```powershell
$DataRoot = "$env:USERPROFILE\.codex-toolkit\superswarm"
New-Item -ItemType Directory -Force -Path "$DataRoot\bin", "$DataRoot\logs", "$DataRoot\secrets", "$DataRoot\state" | Out-Null

Copy-Item "mcps\superswarm-mcp\core\target\release\superswarm-core.exe" "$DataRoot\bin\superswarm-core.exe" -Force

# 核验命令帮助与可执行性
& "$DataRoot\bin\superswarm-core.exe" --help
```

预期输出应包含全部内置子命令：
```text
superswarm-core serve | stdio | panel | run-in-job -- <程序> [参数] | secret-export | secret-import | archive-task <任务号> | restore-task <任务号>
```

---

## 4. 第二步：准备仓外私有数据目录与核心配置

在 `$SUPERSWARM_DATA_ROOT\config.toml`（例如 `C:\Users\<你的用户名>\.codex-toolkit\superswarm\config.toml`）创建本机私有配置文件。

> **重要语法提醒**：`early_close_verified = true` 与 `logical_ingress_urls` 等顶层键**必须写在首个 `[section]`（如 `[dot_defaults]`）之前**，否则 TOML 会将其归入前一个表头下导致不生效。

### 完整脱敏配置模板（`config.toml`）

```toml
# ========== 顶层核心配置（必须位于所有 [section] 之前） ==========
gateway_port = 18790          # 本地回环网关监听口（由公网隧道反代此端口）
control_port = 0              # 管理回环端口：0 表示随机端口并自动写入 state/control.json（也可固定为 18791）
notify_enabled = false        # 独立部署默认 false；若配合 communication-core 使用任务终态主动唤醒可改为 true

# 逻辑公网入口（可填 1~8 个无路径、无尾斜杠的 HTTPS 域名，支持随时热替换）
logical_ingress_urls = ["https://swarm.example.com"]

# 允许通过浏览器跨域访问 /mcp 的官方源（仅接 dot 可只留 chatgpt.com；接 Gemini 须加上 gemini.google.com）
allowed_origins = ["https://chatgpt.com", "https://gemini.google.com"]

# 可选：若本机访问 OpenAI Webhook 回调需要走本地 HTTP 代理，取消下行注释并改为你的本地代理端口
# webhook_proxy = "http://127.0.0.1:7890"
# doh_via_proxy = true        # 可选：启用经代理的 DoH 解析，防本地 DNS 污染导致事件推送超时

allow_capability_urls = false # 推荐保持 false，强制走持久化 OAuth 2.1（免去静态令牌 URL 泄露风险）
early_close_verified = true   # 接入 runner-node 时设为 true：Gemini 认领任务后即关闭标签页释放 Chrome 内存

# 可选：Dot 门铃静音改派与领单零首报自动回收超时（秒；0 表示关闭）
# dot_reroute_after_sec = 270
# dot_first_report_timeout_sec = 300

# 可选：跨公网大附件传输场景的 Runner 离线与租约窗口（V2.2.16 默认即 60 / 180，可按网络实况调整）
[runner]
offline_threshold_sec = 60
lease_ttl_sec = 180

# ========== 默认模型配置（按当前平台可用型号与 pool_status 实返清单填写） ==========
# 说明：dot 普通派单省略 model 时从 [dot_defaults].model 读取；仅当本次选用模型与此处一致且省略 effort 时
# 才继承下方 effort，显式指定另一 dot 型号且省略 effort 时不继承默认模型的档位。
# Dot 取样优先使用显式指定的型号，省略时读取 [dot_defaults].model，两者都没有则返回 MODEL_UNAVAILABLE；
# 离线标定缺少配置时不推定默认型号。
# 下方为配置示例，请按当前上游可用策略与 pool_status.providers.dot.model_efforts 填写现役可用型号与档位：
[dot_defaults]
model = "gpt-6.2-astra"       # 示例值，按当前平台实际可用型号调整
effort = "ultra"              # 示例值，须与所选型号的 model_efforts 匹配

# gemini_web 未配置时程序内置回退为 carbon + task（全链路双向兼容旧写法 4_carbon / 4_neon）
[gemini_defaults]
model = "carbon"
mode = "task"
```

> **可选：接入 `communication-core` 实现终态主动推送唤醒**
> 若你同时部署了本仓库的 `communication-core`，可将 `notify_enabled` 改为 `true` 并追加 `[communication]`、`[communication.caller]` 与 `[[communication.trusted_scopes]]` 节，任务完成时网关会自动经交流核心唤醒原发起对话。独立部署无需配置此节，直接用 `swarm_collect` 查询即可。

---

## 5. 第三步：配置公网 HTTPS 入口（Cloudflare Tunnel 推荐方案）

OpenAI `dot` 与 Google Gemini 云端需要通过公网 HTTPS 访问你的 `/mcp`、`/oauth/*` 与 `/.well-known/*` 端点。推荐采用 **Cloudflare 免费命名隧道**，零公网 IP 暴露、零端口映射。

### 5.1 Cloudflare 控制台防坑检查
在 Cloudflare 托管好你的域名后，进入域名控制台检查两项设置（避免云端请求被误拦截返回 `403`）：
1. **Security → Bots / AI**：确认允许 `Agents` / `Personal Agents` / 合法自动化代理访问你的子域名（勿开启会强弹 JS 质询盾的「Under Attack Mode」或全局 Bot Fight 拦截 `/mcp`）；
2. **Web Analytics / 页面洞察**：建议对隧道子域关闭自动注入脚本，避免干扰 JSON/SSE 响应。

### 5.2 创建命名隧道与 DNS 路由

将 `cloudflared.exe` 放入 `$DataRoot\bin\`（或加入系统 `PATH`），执行一次性授权与建隧道：

```powershell
$DataRoot = "$env:USERPROFILE\.codex-toolkit\superswarm"

# 1. 弹出浏览器登录 Cloudflare 并选择托管域名
cloudflared tunnel login

# 2. 创建命名隧道（记录返回的 Tunnel UUID）
cloudflared tunnel create superswarm-gateway

# 3. 绑定 DNS 记录（将 swarm.example.com 替换为你的实际域名）
cloudflared tunnel route dns superswarm-gateway swarm.example.com
```

将生成的隧道凭据 JSON（默认位于 `%USERPROFILE%\.cloudflared\<TUNNEL_UUID>.json`）复制至 `$DataRoot\secrets\cloudflared-tunnel.json`。

### 5.3 编写严格路径白名单隧道配置

复制仓库模板 `mcps/superswarm-mcp/scripts/cloudflared-config.example.yml` 至 `$DataRoot\cloudflared-config.yml`，并替换其中的 `<YOUR_TUNNEL_UUID>`、`<SUPERSWARM_DATA_ROOT>` 与 `<YOUR_LOGICAL_HOSTNAME>`：

```yaml
tunnel: <你的隧道UUID>
credentials-file: C:\Users\<你的用户名>\.codex-toolkit\superswarm\secrets\cloudflared-tunnel.json

ingress:
  # 仅放行 /mcp、OAuth 2.1 元信息与跨机执行器 /runner/v1/*
  - hostname: swarm.example.com
    path: ^/mcp(/.*)?$
    service: http://127.0.0.1:18790

  - hostname: swarm.example.com
    path: ^/(oauth|\.well-known)/.*$
    service: http://127.0.0.1:18790

  - hostname: swarm.example.com
    path: ^/runner/v1/.*$
    service: http://127.0.0.1:18790

  # 安全硬底线：其余路径（含本机管理接口 /v1/* 与面板 /ui/*）公网严格返 404
  - service: http_status:404
```

---

## 6. 第四步：启动常驻总控服务并验证公网安全隔离

先在前台或两个终端窗口分别启动核心服务与隧道进行首次验证：

```powershell
# 终端 1：启动 Rust 总控网关
$env:SUPERSWARM_DATA_ROOT = "$env:USERPROFILE\.codex-toolkit\superswarm"
& "$env:SUPERSWARM_DATA_ROOT\bin\superswarm-core.exe" serve
# 预期输出：本机服务已就绪，网关端口 18790，管理端口 <随机或固定端口>。

# 终端 2：启动 Cloudflare 命名隧道（推荐使用 --protocol http2，跨网稳定性优于 QUIC）
cloudflared tunnel --protocol http2 --config "$env:SUPERSWARM_DATA_ROOT\cloudflared-config.yml" run superswarm-gateway
```

### 必须通过的 3 项连通与安全探针

另开终端执行验证（将 `swarm.example.com` 替换为你的域名）：

```powershell
# 1. 本机网关元信息应返回 200
curl.exe -sS -o NUL -w "local_well_known=%{http_code}`n" http://127.0.0.1:18790/.well-known/oauth-protected-resource

# 2. 公网入口元信息应返回 200
curl.exe -4 -sS -o NUL -w "pub_well_known=%{http_code}`n" https://swarm.example.com/.well-known/oauth-protected-resource

# 3. 公网访问管理面板路径必须严格返回 404（验证零公网暴露）
curl.exe -4 -sS -o NUL -w "pub_ui=%{http_code}`n" https://swarm.example.com/ui/
```

确认输出为 `local_well_known=200`、`pub_well_known=200`、`pub_ui=404` 即可继续下一步。

---

## 7. 第五步：为本地 AI 客户端接入 SuperSwarm（6 工具独立可选装）

`superswarm-core.exe` 不带参数直接运行时即进入本地 MCP `stdio` 模式，会自动附着已在运行的常驻 `serve` 控制面（即使未起常驻服务也可独立读本地账本）。

### 7.1 一键生成配置片段并做本地只读探活

```powershell
python mcps/superswarm-mcp/scripts/generate_client_snippet.py --probe
```

该脚本只读打印配置片段（绝不自动修改你的客户端文件），同时发起一次真实的 `initialize + tools/list` 探活，核实全部 **6 个本地工具**齐全且总响应 `< 10 KiB`：
- `pool_status`、`swarm_spawn`、`swarm_send`、`swarm_collect`、`swarm_release`、`pool_manage`

### 7.2 写入你的 AI 客户端配置

- **Antigravity / Claude Code / Windsurf（JSON `mcpServers`）**：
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
- **Codex CLI / Desktop（`~/.codex/config.toml`）**：
  ```toml
  [mcp_servers.superswarm]
  command = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm\\bin\\superswarm-core.exe"
  args = []

  [mcp_servers.superswarm.env]
  SUPERSWARM_DATA_ROOT = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm"
  ```
- **可选：接入共享 HTTP MCP Broker**：若你使用了本仓库 `mcps/broker`，可在仓外 `broker-private.env.json` 中显式设置 `"CODEX_TOOLKIT_ENABLE_SUPERSWARM_MCP": "1"` 与 `"SUPERSWARM_DATA_ROOT"`，客户端统一指向 `http://127.0.0.1:14588/superswarm/mcp` 复用同一常驻 `stdio` 进程（支持最多 8 路并发长查询）。

> **生效提醒**：修改磁盘上的 MCP 配置文件后，**必须重启对应客户端**（或使用宿主提供的单服务热刷新入口）才能加载新工具。重启后调用一次 `pool_status({})`，看到 `"ok": true` 即表示本地发起端通畅。

---

## 8. 第六步：接入 OpenAI `dot` 账号（单号 / 多号 Pro & Team 通用）

接入 OpenAI `dot` 完全走官方 **MCP 2.0 + MCP Events + 持久化 OAuth 2.1**，重启服务或电脑后无需重新授权。以下操作在已接入 SuperSwarm 的本地 AI 客户端与 ChatGPT 网页端配合完成：

### 8.1 在本地登记 `dot` 账号并签发一次性授权密码（OTP）

1. 先用 `soft_cap = 1, hard_cap = 1` 登记首个账号（验证跑通后再放开容量）：
   ```json
   // 调用本地 MCP 工具 pool_manage
   {
     "action": "add_account",
     "principal_id": "dot_1",
     "provider": "dot",
     "queue": "dot_slot_1",
     "scopes": ["read", "subscribe", "work"],
     "soft_cap": 1,
     "hard_cap": 1
   }
   ```
2. 签发一次性 OAuth 审批密码（V2.2.6 起默认有效 **30 分钟 / `1800` 秒**，支持可选整数 `ttl_seconds` 自定义 `60..=3600` 秒，用完即废）：
   ```json
   // 调用本地 MCP 工具 pool_manage（省略 ttl_seconds 默认 1800 秒）
   {
     "action": "issue_oauth_otp",
     "principal_id": "dot_1",
     "ttl_seconds": 1800
   }
   ```
   > 注意区分两套计时：**OTP 有效期**（默认 30 分钟，最长 60 分钟）与**浏览器授权审批页面会话**（固定独立计时 **10 分钟**）。如果页面停留超时报错，只需回到插件管理页重新发起绑定打开新的审批页，即可继续使用同一枚仍在有效期内、尚未消费的原 OTP，无需重签。

### 8.2 在 ChatGPT 网页端绑定插件并核对「12 工具 + 2 事件」

1. 登录该 OpenAI 账号，打开插件管理页 `https://chatgpt.com/plugins` → 点击 **添加 → 添加自定义 MCP 服务器**；
2. 填写：
   - **名称**：`SuperSwarm`
   - **服务器 URL**：`https://swarm.example.com/mcp`
   - **身份验证**：选 **`OAuth`**（高级设置保持默认，自动走动态客户端注册 DCR）
3. 点击创建后会跳转到你网关的授权审批页，输入上一步签发的 OTP 批准即可；
4. 创建成功后在插件详情页点击 **刷新工具（Rescan）**，确认页面同时列出：
   - **7 个写入工具**：`claim_task`、`complete_task`、`heartbeat_task`、`release_task`、`report_progress`、`workspace_commit_artifact`、`workspace_write_chunk`
   - **5 个读取工具**：`get_task`、`list_tasks`、`workspace_list`、`workspace_read_chunk`、`workspace_read_image`
   - **2 个事件**：`task.available`、`task.updated`

### 8.3 写入防改写常驻指令并开启事件订阅

1. 打开 [docs/DOT_INSTRUCTIONS_TEMPLATE.md](DOT_INSTRUCTIONS_TEMPLATE.md) 第 2 节，复制完整【SuperSwarm 蜂群任务协作守则】，将其中 `<队列名>` 替换为 `dot_slot_1`，粘贴保存到该账号的 **「个性化 → dot 自定义指令」** 中（确保主助手不擅自改写原题、不偷降档、准确使用 `outbox` 交卷并登记账本）；
2. 打开该账号的 `dot` 助手对话，发送一次性事件订阅指令：
   ```text
   请连接 SuperSwarm 插件，为队列 "dot_slot_1" 订阅 task.available 事件，并告诉我是否已成功启用事件触发。
   ```
   确认助手回复已启用 `task.available` 事件触发（而非定时轮询）。

### 8.4 首次闭环验收与放开并发 / 多号扩容

1. 派发 1 单轻量无敏测试单：
   ```json
   // 调用本地 MCP 工具 swarm_spawn
   {
     "name": "dot1-smoke",
     "provider": "dot",
     "prompt": "请将「SuperSwarm dot 联调通过」写入 outbox/smoke.txt，然后调用 complete_task 交卷。"
   }
   ```
2. 等待约 30～60 秒，用 `swarm_collect(task_ids=["<任务号>"], view="full", verify_checksums=true)` 核实 `status = "completed"`、产物 SHA-256 通过且全程零人工弹窗；
3. 验收通过后放开并发上限与弹仓权重（如 Pro200 可设 `soft_cap = 3, hard_cap = 6, weight = 5`，Team/Plus 可设 `soft_cap = 2, hard_cap = 6, weight = 1`，`priority` 均为 `0`）：
   ```json
   // 调用本地 MCP 工具 pool_manage
   {
     "action": "set_slot_caps",
     "principal_id": "dot_1",
     "soft_cap": 3,
     "hard_cap": 6,
     "weight": 5,
     "priority": 0
   }
   ```
4. **多号横向扩容与加权分流**：第二个及后续账号按完全相同流程登记 `principal_id = "dot_2"`、`queue = "dot_slot_2"` 并独立授权订阅即可；可通过 `pool_manage(action="set_slot_caps", principal_ids=["dot_2","dot_3"], soft_cap=2, hard_cap=6, weight=1, priority=0)` 原子批量调限与配权（V2.2.5 起支持仅传 `weight`/`priority` 热调分流比例而不改动原有软/硬上限）。

---

## 9. 第七步：接入 Google Gemini 网页端多号执行器（`runner-node`）

如果你有闲置的 Google Gemini（含 Ultra/Pro）网页端账号，可以通过 `runner-node` 将其接入为高并发力工池。**执行器可部署在专用副机，也可部署在主控机本机**（全程主动出站连接公网逻辑入口，不要求同一局域网）。

### 9.1 在总控机登记 Gemini 槽位并配对执行器

1. 逐个登记 Gemini 槽位（示例为 2 个账号，单号支持最高 `hard_cap = 15`）：
   ```json
   // 调用本地 MCP 工具 pool_manage（gemini-1 与 gemini-2 分别调用一次）
   {
     "action": "add_account",
     "principal_id": "gemini-1",
     "provider": "gemini_web",
     "queue": "gemini_slot_1",
     "scopes": ["read", "work"],
     "soft_cap": 5,
     "hard_cap": 15
   }
   ```
   ```json
   {
     "action": "add_account",
     "principal_id": "gemini-2",
     "provider": "gemini_web",
     "queue": "gemini_slot_2",
     "scopes": ["read", "work"],
     "soft_cap": 5,
     "hard_cap": 15
   }
   ```
2. 配对执行器并获取一次性展示的 `runner_token`（**妥善保存在执行器仓外配置中，勿入库**）：
   ```json
   // 调用本地 MCP 工具 pool_manage
   {
     "action": "pair_runner",
     "runner_id": "runner-main-1",
     "machine_role": "training",
     "slots": ["gemini-1", "gemini-2"]
   }
   ```
   > 说明：`machine_role` 取值为 `"training"`（主力常驻执行节点，单机部署也可直接用此角色）或 `"dev_fallback"`（按需后备节点）。

### 9.2 在执行器机器安装 `runner-node` 并准备仓外配置

在执行器机器（确认 Node.js `>= 24.0.0` 且已安装系统 Chrome）上操作：

```powershell
# 1. 安装唯一依赖 playwright-core
cd mcps\superswarm-mcp\runner-node
npm install --no-package-lock

# 2. 若为独立副机，建议将同架构 superswarm-core.exe 拷贝至副机 $DataRoot\bin\
#    用于启用 Windows Job Object 零孤儿进程树托管（run-in-job）
```

在执行器机器的 `$SUPERSWARM_DATA_ROOT\config.toml` 写入执行器配置（若单机与 `superswarm-core` 共用同一份 `config.toml`，将下面 `[runner]` 与 `[[slots]]` 段直接追加到文件末尾即可，顶层 `logical_ingress_urls` 自动复用）：

```toml
# 独立副机需在文件顶部写入逻辑入口；单机共用 config.toml 时沿用顶部已有配置即可
logical_ingress_urls = ["https://swarm.example.com"]

[runner]
runner_id = "runner-main-1"
machine_role = "training"
runner_token = "<上一步 pair_runner 返回的 runner_token>"
min_avail_ram_mb = 3584       # 物理可用内存低于 3.5 GiB 自动暂停拉新单
max_browser_pages = 2         # 同时打开的发单页上限（开启早关页后实际常驻为 0~1 页）
keep_warm_slots = 1
idle_browser_close_sec = 300
local_bridge_port = 19890     # 仅监听 127.0.0.1:19890..19899
prefer_ipv4 = true            # 推荐保持 true，避免 IPv6 无出口时 16s 回退卡顿
# auto_approve_sandbox_run_command = false  # V2.1.2 可选开关（默认 false）；经维护者显式开启 true 后，静默巡检仅对 Gemini 云端一次性沙箱的活跃「运行命令 / Run command」确认卡自动放行，严禁触碰任何 MCP/账号/OAuth 等非沙箱确认
# auto_approve_superswarm_mcp_tool = false  # V2.2.1-B 可选开关（默认 false，严禁未经维护者明确授权开启）；仅针对自家 Superswarm Mcp 官方 12 工具的偶发一次性确认卡分类与受控放行，与沙箱开关解耦并共用单任务上限
# max_auto_approvals_per_task = 8           # 单任务自动放行封顶次数（防死循环）
# core_exe_path = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm\\bin\\superswarm-core.exe"
# proxy_url = "http://127.0.0.1:7890"  # 若需经显式 HTTP 代理访问公网网关时启用；系统 TUN 模式留空即可

[[slots]]
slot_id = "gemini-1"
provider = "gemini_web"
cdp_port = 19230              # 强制避让 9222 等常用端口，分配在 19230..19249
keep_warm = true

[[slots]]
slot_id = "gemini-2"
provider = "gemini_web"
cdp_port = 19231
keep_warm = false
```

执行只读自检，确认 Chrome 路径、端口避让、实时内存与 Job Object 全部正常：

```powershell
npm run self-check
```

### 9.3 一次性登录 Google、挂载远程 MCP 并放行 12/12 工具权限（关键步骤！）

对每个槽位（`gemini-1`、`gemini-2`）依次完成一次即可一劳永逸（登录态与 Profile 永久留存在本机 `$SUPERSWARM_DATA_ROOT\profiles\<slot_id>`）：

1. 独立拉起该槽位的隔离系统 Chrome（命令退出后登录窗口保持打开）：
   ```powershell
   node ./src/cli.mjs login-slot gemini-1
   ```
2. 在弹出的浏览器窗口中登录对应的 Google 账号并打开 `https://gemini.google.com`；
3. 在总控端签发该槽位的 OAuth OTP（默认有效 30 分钟，可按需传 `ttl_seconds: 60..=3600`；审批页会话仍独立计时 10 分钟，页超时重开授权页即可复用未过期原码）：
   ```json
   // 调用本地 MCP 工具 pool_manage
   { "action": "issue_oauth_otp", "principal_id": "gemini-1" }
   ```
4. 在 Gemini 网页端的 **设置 → 应用 / 扩展（或 MCP 连接器）→ 添加自定义远程 MCP** 中填入 `https://swarm.example.com/mcp`，走 OAuth 跳转输入上述 OTP 完成绑定；
5. **【必做防坑】将全部 12/12 工具权限设为「始终允许」**：
   - 在 Gemini 网页端打开刚绑定的 `SuperSwarm` 连接器权限详情页；
   - 将 **只读（5 项）** 与 **写入/删除（7 项）** 共 **12 项工具**逐一切换为 **「始终允许（Always allow）」**；
   - **刷新整页后再次核对**确认 12/12 均为「始终允许」（如果遗漏 `heartbeat_task`、`release_task` 或只读工具，开启早关页后云端无人值守调用该工具时会卡在确认弹窗）；
6. 完成后关闭该手动登录窗口，对 `gemini-2` 重复 1～5 步。

### 9.4 启动执行器并验收早关页高并发

```powershell
# 启动常驻执行器
node ./src/cli.mjs run

# 另开终端核查本机管理桥状态（应显示 online=true, admit_new_dispatch=true）
npm run status
```

回到主控端调 `pool_status(include_slots=true)`，确认 `runners` 中出现 `online: true, admit_reason: "ok"` 后，发一单轻量测试单验通：

```json
// 调用本地 MCP 工具 swarm_spawn
{
  "name": "gemini-smoke",
  "provider": "gemini_web",
  "model": "carbon",
  "mode": "task",
  "subagent_count": 3,
  "prompt": "请将「SuperSwarm Gemini 联调通过」写入 outbox/smoke.txt，并调用 complete_task 交卷。"
}
```

预期现象：执行器自动拉起隔离 Chrome → 新开对话 → DOM 核验选定 `Carbon` + `任务` 模式 → 发单后待云端认领即自动关闭标签页（浏览器活跃页回到 0）→ 云端后台零弹窗完成并交卷回本地 `outbox/smoke.txt`。

---

## 10. 第八步：开机无黑框常驻守护配置（Windows）

验证全部跑通后，建议为总控机与执行器机分别配置 **Windows 任务计划程序（登录时无黑框自启 + 崩后自愈）**，日常开机即可全自动就绪，不占终端窗口。

### 10.1 主控机：托管 `superswarm-core serve` + `cloudflared`

1. 在 `$DataRoot\bin\Start-SuperSwarmServices.ps1` 创建带进程去重检查的启动脚本（检测到已在运行则跳过，避免重复启动第二个隧道或核心）：
   ```powershell
   $ErrorActionPreference = "Stop"
   $dataRoot = if ($env:SUPERSWARM_DATA_ROOT) { $env:SUPERSWARM_DATA_ROOT.Trim() } else { Join-Path $env:USERPROFILE ".codex-toolkit\superswarm" }
   $coreExe  = Join-Path $dataRoot "bin\superswarm-core.exe"
   $cfExe    = Join-Path $dataRoot "bin\cloudflared.exe"
   $cfCfg    = Join-Path $dataRoot "cloudflared-config.yml"
   $logDir   = Join-Path $dataRoot "logs"
   New-Item -ItemType Directory -Force -Path $logDir | Out-Null

   $hasCore = Get-CimInstance Win32_Process -Filter "Name = 'superswarm-core.exe'" -ErrorAction SilentlyContinue |
       Where-Object { [string]$_.CommandLine -match '\bserve\b' }
   if (-not $hasCore) {
       $env:SUPERSWARM_DATA_ROOT = $dataRoot
       Start-Process -FilePath $coreExe -ArgumentList @("serve") -WorkingDirectory $dataRoot `
           -RedirectStandardOutput (Join-Path $logDir "core-stdout.log") `
           -RedirectStandardError (Join-Path $logDir "core-stderr.log") -WindowStyle Hidden
   }

   $hasTunnel = Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue |
       Where-Object { [string]$_.CommandLine -match 'superswarm-gateway' }
   if (-not $hasTunnel -and (Test-Path $cfExe) -and (Test-Path $cfCfg)) {
       Start-Process -FilePath $cfExe -ArgumentList @("tunnel","--protocol","http2","--config",$cfCfg,"run","superswarm-gateway") `
           -WorkingDirectory $dataRoot `
           -RedirectStandardOutput (Join-Path $logDir "tunnel-stdout.log") `
           -RedirectStandardError (Join-Path $logDir "tunnel-stderr.log") -WindowStyle Hidden
   }
   ```
2. 同目录放置无黑框启动包装 `$DataRoot\bin\run-superswarm-hidden.vbs`：
   ```vbscript
   CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""C:\Users\<你的用户名>\.codex-toolkit\superswarm\bin\Start-SuperSwarmServices.ps1""", 0, False
   ```
3. 注册登录自启计划任务 `SuperSwarmServices`：
   ```powershell
   $action  = New-ScheduledTaskAction -Execute "wscript.exe" -Argument '//B //Nologo "C:\Users\<你的用户名>\.codex-toolkit\superswarm\bin\run-superswarm-hidden.vbs"'
   $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
   $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
   Register-ScheduledTask -TaskName "SuperSwarmServices" -Action $action -Trigger $trigger -Settings $settings -Force
   Start-ScheduledTask -TaskName "SuperSwarmServices"
   ```

### 10.2 执行器机：带维护锁的自愈看护（推荐）

在执行器机 `$DataRoot` 下放置循环巡检脚本 `Watch-SuperSwarmRunner.ps1`（配合同类 `.vbs` 注册 `SuperSwarm-Runner-Watchdog` 计划任务）：
- 每 15 秒探测一次 `http://127.0.0.1:19890/health` 与 `node` 进程；
- 若检测到 `$DataRoot\.maintenance-stop` 维护锁文件存在，则暂停自动拉起（方便热升级或人工维护，不与热切冲突）；
- 进程意外崩溃或机器重启后 15 秒内自动无黑框拉起 `node ./src/cli.mjs run`，并自动重连公网网关。

---

## 11. 第九步：本机只读状态与用量看板及日常工具速查

### 11.1 打开本机只读三栏 Web 看板与离线标定（V2.2）

核心内置零外网依赖、零新增常驻进程的本机回环只读看板，支持在仓外 `config.toml` 中设置固定 `control_port`（例如 `control_port = 18791`，默认 `0` 随机分配），并按 **01 实测硬数据 / 02 网关可见字节 / 03 离线标定估算区间** 三栏透明展示空位、历史战绩、Gemini 官方用量页采样与估算量级区间：

```powershell
# 1. 可选：从本机历史精确账本离线生成仓外标定文件（telemetry/calibration-profile.json）
python mcps/superswarm-mcp/scripts/calibrate_local_telemetry.py

# 2. 获取一次性查看码打开本机只读看板
$env:SUPERSWARM_DATA_ROOT = "$env:USERPROFILE\.codex-toolkit\superswarm"
& "$env:SUPERSWARM_DATA_ROOT\bin\superswarm-core.exe" panel
```

控制台会打印**本机回环 `/ui/` 地址**与 **2 分钟内有效的一次性查看码**，在浏览器打开输入即可。本机控制面另提供仅限手动触发的零污染取样接口（`POST /api/sample/trigger`、`GET /api/samples`、`GET /api/calibration`，绝不开启自动定时采样，且与业务用量账本完全隔离；V2.2.1-C 起支持优先挑全空槽、无全空槽时按剩余并发名额新开独立线程带载测速，同时保持跨渠道全机单路测速互斥；有剩余名额时仍以业务优先：Gemini 有排队、占页、可用内存不足 4608 MiB，或同账号任务需要重开网页、临近到期时，仍会暂缓测速；带载样本按 `concurrent_tasks` 独立标注并发数且绝不覆盖空载基线，03 栏在仅含带载样本时诚实标示暂不缩放）；公网入口访问 `/ui/` 与 `/api/sample/*` 均永远返回 `404`。

### 11.2 日常 6 工具核心要点速查（V2.2.19）

| 工具 | 核心用法与 V2.1 ～ V2.2.19 新特性 |
|---|---|
| `pool_status` | 派前查软/硬空位、各账号 `weight`/`priority` 及 V2.2.10 `budget`（本地 15 分钟整桶估算血条，非官方精确余额）与 `subscription` 在线态（`include_slots=true`；V2.2.12 起同步透出 `suspected`/`suspect_until`/`resubscribe_recommended`/`resubscribe_until` 并将疑似哑槽置顶防截断；V2.2.15 起疑似哑槽在避让窗结束后自动收紧有效并发为单笔试探并排在全部健康槽之后，直至全新订阅 ID 验证通过或真实认领成功才解除；V2.2.17 起零写事务观测并透出各 Dot 槽 `last_poll_at`/`poll_idle_sec`、`last_subscribe_error`、`reprobe_failures` 与 6 态 `diagnosis`【紧凑视图省略健康默认态与空键守住预算；`cloud_background_stalled` 仅在实锤连续 65 分钟无巡检且具活订阅时置顶，停止无谓撞墙，首次复验与恢复巡检后按 `15m→30m→60m→120m` 有界指数退避安全单笔复验】）、三态计数（采样占位与业务在途任务计数解耦）、按模型细分合法档位的 `providers.dot.model_efforts`、V2.2.18 起 `providers.gemini_web.modes` 仅列 `["task"]` 且 `mode_efforts` 仅列 `{"task": []}`（规范型号 `carbon`/`helium`/`neon`，全系统业务与测速均已全面禁用 `chat`）、执行器内存、`capabilities`（含 V2.2.11 `gemini_speed_v2`、V2.2.14 `gemini_short_turn_verify`、V2.2.15 `gemini_natural_prompt_v3` 与 V2.2.19 `gemini_task_speed_v1`）与 `admit_reason`、Gemini 用量采样 |
| `swarm_spawn` | 单单（`prompt`）或批量（`workers <= 16`）；支持附件、外部 `workspace(ro/rw)` 与 **`read_globs` / `write_globs` 读写权限分离**（兼容 `allowed_globs`）；**V2.2.6 看图防呆**：Gemini 网页端看图须经 `attachments` 原生直传（单单建议 `<=10` 张），不吃 `workspace_read_image` 图像块，动态读工作区图片用 `dot`；受理 `gemini_web` 时若最终 `inbox_manifest`（含导入产物）超 10 件或零附件但生效读规则（`read_globs` 优先）显式匹配常见图片后缀，回执附不阻断、不改参的 `warnings` 软提示（远端 `workspace_read_image` 亦对 `gemini_web` 附运行时文字警示）；**V2.2.18 全面禁用 `mode="chat"`**：`gemini_web` 业务派单全面锁定 `mode="task"` 且禁传 `effort`（传 `mode="chat"` 或 `[gemini_defaults].mode="chat"` 一律拒为 `MODE_UNSUPPORTED_FOR_PROVIDER`；Dot 如 `gpt-6.2-astra`/`gpt-6.2-sol` 拒 `persistent`；`gemini_web` 双向兼容 `carbon↔4_carbon`/`neon↔4_neon` 并统一规范化点号 `.`，`4_hydrogen` 明拒并引导改用 `helium`）；大工程推荐在本地传 **`lease_ttl_sec = 7200`**（远端领单/续租省略 `lease_seconds` 直接继承），写盘活跃滑窗保底续租扩至 5 分钟窗 / 30 分钟额度且显式心跳可重置；**V2.2.5 平滑加权分流**：在 `soft_cap` 保护与偏好之后按 `priority`（小值优先）→ 瞬时加权载荷 → 单调 Stride 游标分配多号（新入/改权/解冷自动对齐同组基线防暴灌），缺省等权轮转，且精准区分执行器能力不足与槽满；`dot` 滞留 `queued` 90 秒/240 秒自动有限补铃（最多 2 次），单槽连空 2 单自动 15 分钟可逆短冷却、收到无产物 `PLATFORM_TRANSIENT` 显式退单自动 240 秒微冷却导流至健康号；同账号同队列 Dot 活单仅在运行环境重置确失凭证时可重调 `claim_task` 安全换新证；`gemini_web/task` 支持省略自动（上限 10）或显式 `subagent_count=1..10` 建议页内云端子代理（仅占 1 席）；新单撞执行器短时巡检（确认未发 `SLOT_NOT_AVAILABLE`）自动有限重排（5s/15s，最多 2 次），单笔 `unknown_needs_reconcile` 锁槽时允许同槽合法初始 `queued` 新单自动重排至健康槽（原待核单保持不动，未知态严禁重投）；外部 `workspace(rw)` 新建尚不存在文件可直接省略 `expected_base_sha256`（或传 `null`） |
| `swarm_collect` | 支持无参 `{}` 或 `status_filter="active"\|"recent"` 找回活跃单（彻底隐藏采样单）；默认 13 列清晰 `compact`（含真实 `task_id`、清晰进度、阻塞同槽提示与匿名槽位 `slot_alias`；非 `TASK_FAILED` 如 `WORKER_REFUSED` 退单摘要优先展示退单说明、不被旧进度遮盖）；`cancelled` 态透出 `release_reason`；租约到期时如已有交卷成品，清晰区分带产物可取回与零产出失败；批量查多单支持局部容错（按项分列 `not_found_ids`/`not_found_indices`/`invalid_indices`/`duplicate_indices`）；派发失败时本地 `summary`/`tail`/`full` 保留旧码兼容并附白名单诊断（`stage`/`reason_code`/`send_state`，含 `SLOT_NOT_AVAILABLE`/`PLATFORM_TASK_LIMIT_REACHED`，仅许可前确证标 `not_sent`，许可后未决仍 `UNKNOWN_NEEDS_RECONCILE` + `send_state="unknown"` 禁重投，零透传原始详情）；远端 `release_task` 退单按安全白名单（`MODEL_NOT_SUPPORTED`/`MODEL_UNAVAILABLE`/`RUNTIME_MISMATCH`/`EFFORT_UNSUPPORTED`/`SUBAGENT_START_FAILED`/`AUTH_FAILED`/`LEASE_EXPIRED`/`PLATFORM_TRANSIENT`/`PARTIAL_DELIVERY`/`NEEDS_LOCAL_VERIFICATION`，后两者不自动重试不冷却；其余有已提交文件的普通退单提示文件可取回，空手仍提示原因不详，`WORKER_REFUSED` 透传原因码）输出固定中文提示，零自由文本回显；Gemini 早关页停笔忘交卷巡检命中 `finished_without_complete` 后核心按 `>=180s` 冷却最多自动下发 2 次轻量催交，遇未许可 `not_sent`（槽忙/拉单响应丢失预约到期/未建预约页重开）均自动 5 秒冷却待页空补催一次（共用总限 2 次），手动 `swarm_send` 走 `follow_up` 时刷新 `approval_state.manual_message_seq` 与 `nudge_status` 替换旧 `manual_review`；**校验分层（V2.2.3+）**：`summary`/`tail`/`full` 省略 `verify_checksums` 时严校全部 `outbox`（显式 `target_root: null` 与缺失统一视作 `outbox`）、可变 `workspace` 逐件标 `checksum_verified=false` + `checksum_status=changed\|missing\|unavailable` 且保留原 SHA 不阻断完好 `outbox` 读取，显式 `true` 两处全严校、`false` 不验、`compact` 默认不验 |
| `swarm_send` | 原单追加指令或催交；Gemini 已领单支持 `delivery_mode="auto"`（活跃期走心跳 `pending_steers` 防打断，早关页且静默 `>300s` 自动重开页先做双闸门生成态检查）；V2.2.3 ～ V2.2.4 起所有网页 `follow_up` 及 `new_chat + mode==="chat"` 自动键入 `@` 精准点选 `Superswarm Mcp` 插入结构化实体（双兼容新版 Lexical 与旧版 Angular `@Super` 截断过滤/Quill 芯片，含换行正文走合成 `ClipboardEvent('paste')` 原子粘贴防 Island 截断），彻底打通 `chat` 模式 MCP 挂载与子代理唤醒脱落恢复，同时刷新停笔单的手动续催展示状态且不篡改真实活动时间；V2.2.5 解绑 `follow_up` 历史 `delivery_model` 限制 |
| `swarm_release` | 取消运行单（显式 `cancel_running=true`）或在人工核实原任务后释放异常待核占坑（`force_reconcile=true`，`reason` 透出至 `swarm_collect`），主动取消默认静默不推打扰通知 |
| `pool_manage` | 账号登记（含大小写判重及可选 `weight`/`priority`）、启停/冷却（`set_account_state`：V2.2.8 起显式传 `state="enabled"` 默认自动清零旧冷却并返回 `cooldown_cleared`，置为 `cooldown`/`disabled` 自动重排槽内未发合法初始 `queued` 单至同平台健康槽）、单号/批量改限与调权（`set_slot_caps` 支持 `principal_ids` 原子批改 `soft_cap`/`hard_cap`/`weight`/`priority` 与 V2.2.10 `daily_budget_hours`【`0..=168`，本地 15 分钟整桶估算血条，配合全槽 `priority=0` 启用自动血条分流；设 `0` 清除】）、`list_accounts` 分页完整回显 `budget` 与 `subscription` 健康态（超过单页上限时请沿 `next_cursor` 翻页取全）、单号/同平台批量改模型白名单（`set_account_models`，原子拒绝跨平台混批与大小写重名）、签发 OAuth OTP（V2.2.6 默认 `1800` 秒，支持可选 `ttl_seconds: 60..=3600`）、配对执行器、健康探测与用量导出 |

---

## 12. 第十步：安全升级、备份回退与常见故障排查

### 12.1 升级核心（`superswarm-core.exe`）的标准无损步骤

1. 等待在途任务自然交卷（或确认处于无密集写盘的安全短窗口）；
2. 停止正在运行的 `superswarm-core.exe`（包括常驻 `serve` 与被共享网关复用的 `stdio` 子进程，**无需重启共享 Broker 或 Cloudflare 隧道**）；
3. **集中备份至独立目录**（切勿在 `bin/` 留 `.bak`）：备份旧版 `superswarm-core.exe`、`config.toml` 与静态 `state/ledger.redb`，记录 SHA-256 并留存一键回退脚本；
4. 原子替换新版 `superswarm-core.exe` 并核对 SHA-256；
5. 启动 `SuperSwarmServices` 拉起新版 `serve`（下一次客户端调 `pool_status` 时共享 Broker 会自动拉起新版 `stdio`）；
6. **若本次升级修改了远端 `/mcp` 工具描述或参数模式**：升级后需到 Gemini 网页端核查对应变更工具的权限是否被重置为「始终询问」，并仅复锁原已允许的 12/12 工具；若远端工具定义零改动（例如 V2.1、V2.2.14 ～ V2.2.19），则无需任何权限重设；
7. **协议字段与题库版本双向协商及回退顺序（V2.2.14 ～ V2.2.19）**：当新版本引入双向能力协商字段或新版测速模式/题库（如 V2.2.14 `short_turn_verify_supported` / `short_turn_verified`、V2.2.15 `gemini_natural_prompt_v3` / `natural_prose_zh_v1` / `prompt_version: 3`、V2.2.19 `gemini_task_speed_v1` 全迁 `task` 测速）时，**升级遵循「先核心、后执行器」顺序**（V2.2.19 核心仅向声明 `gemini_task_speed_v1: true` 的执行器下发新 `task` 测速，老执行器不误派、在途旧 `chat` 票仍可正常确认关页与限流冷却）；V2.2.16 ～ V2.2.19 仅在核心账本新增向后兼容的独立键（如 `poll:dot:*` / `poll:meta:liveness` / `speed:retryable:task:v1`）与可选字段，紧急保活回退至 V2.2.18/V2.2.17 核心前请确认无在途测速（`speed:pending`）；**若需回退至 V2.2.14 旧核，仍须先确认无在途测速（`speed:pending`，含 `awaiting_close`）与延迟关页补报（`speed:late:*`）残留，或先将执行器回退至旧版**。

### 12.2 常见故障速查表

| 现象 | 常见原因 | 排查与处置 |
|---|---|---|
| 客户端看不到 6 个工具 | 改完配置未重启客户端，或 `SUPERSWARM_DATA_ROOT` 非绝对路径 | 运行 `generate_client_snippet.py --probe` 验证二进制正常，再完整重启对应客户端 |
| 公网 `/.well-known` 返回 `403` / 超时 | Cloudflare Bot 防护拦截、域名未切 HTTP/2 或本地代理未放通 | 检查 Cloudflare Bots/AI 放行设置；隧道启动加 `--protocol http2`；检查 `logs/tunnel-stderr.log` |
| `dot` 任务长期滞留 `queued` 至 900s 过期 | ① OpenAI 平台侧偶发异步批处理/静默吞唤醒（Webhook 返回 `200 OK` 但后台未唤醒，严重时连同云端 30 分钟定时一起静默空转）；② 高强度长跑后同一订阅监听对话上下文过长变钝或达到单号日限；③ 未完成 `task.available` 事件订阅；④ 旧版（V2.2.6 及之前）核心在单槽历史累计超过 256 单后首查仅扫前 256 条历史旧单返回空列表 | V2.2.7 起远端 `list_tasks` 已升级为严格单调循环翻扫直达队尾待领单；V2.2.12 ～ V2.2.16 起在 90s/240s 两次补铃基础上支持默认 `270s` 未领无损热改派与 `300s` 领单零首报自动回收热改派，同时通过 `list_tasks.subscription_health` 常驻透出 `live`/`expires_at`/`remaining_sec`/`resubscribe_recommended` 供 30 分钟云端巡检按「先建新订阅验证生效 → 再停旧订阅」零空窗自愈；V2.2.17 起进一步零写事务观测每个 Dot 槽最近一次 `list_tasks` 巡检时间（`last_poll_at`/`poll_idle_sec`）与 6 态 `diagnosis`：避让窗按复验失败次数指数递增 `15m→30m→60m→120m`（领单未首报前保持单笔上限防逃逸），首次复验保留 1 次安全主动试探打破 24h 死锁；若上游连同云端 30 分钟定时一起静默停摆且连续 65 分钟零新巡检，网关会明确标出 `diagnosis="cloud_background_stalled"` 并停止拿业务单撞死墙，此时在对应账号前台对话发一句唤醒消息触发重新订阅即可秒级恢复（切勿为单个 OpenAI 账号同 IP 另挂多端后台浏览器，以免触发账号降智风控） |
| Gemini 派单偶发卡死、续催反复不交卷或弹确认框 | ① 连接器 12 项工具中有部分仍为「始终询问」，或平台偶发对大参数 MCP 调用弹出一次性确认卡；② 云端 Linux 容器运行命令或调用云端工具触发安全确认卡（旧版 `remy-confirmation-card-v2` 或新版 `StyleX Island` 确认卡）；③ 高并发触发 Google 平台「超出任务数量上限（上限：15 个）」系统拒单；④ 云端子代理唤醒后平台卸载了 `Superswarm Mcp` 自定义连接器（纯文本续催调用工具全返 `not-found`），或带附件时芯片悬浮提示 `.mat-mdc-tooltip-surface` 遮挡输入框聚焦 | 情况 ①：用 `node ./src/cli.mjs login-slot <slot_id>` 打开对应隔离 Chrome，核对 12/12 工具均切为「允许 / 始终允许」并刷新复核；情况 ②：早关页静默满 90s 自动派发巡检并在 `swarm_collect` 露出 `approval_state`，执行器提供三项默认 `false` 的独立仓外私有开关（`auto_approve_sandbox_run_command`、`auto_approve_superswarm_mcp_tool`、`auto_approve_blacklist_mode`），点击后具备三层防砍断跨公网审批 POST 等待机制，其中黑名单硬护栏模式严格拦截支付/账号删改密码 OAuth/个人邮件云盘/外发四类高危卡且物理仅点一次性允许、绝不点选始终允许；情况 ③：V2.2.2 执行器会在发单后与活跃页观察器自动双层秒检（排除侧边栏误杀），命中后秒关页、单槽冷却 60 秒并上报 `reconcile_confirmed_failed` 跳过锁槽；情况 ④：V2.2.3 执行器在所有 `follow_up` 发送前自动键入 `@` 精准点选 `Superswarm Mcp` 插入结构化实体（兼容新版 Lexical 与旧版 Angular `@Super` 截断过滤/Quill 芯片）热重挂连接器，并在聚焦输入前自动消隐无遮罩层附件悬浮提示 |
| 本地编辑工作区文件后 `swarm_collect` 校验异常 | 任务同时写入了可变 `workspace` 与只读 `outbox`，事后本机修改了工作区文件 | V2.2.3 起在 `summary`/`tail`/`full` 省略 `verify_checksums` 时仅严校全部只读 `outbox`，可变 `workspace` 逐件标示 `checksum_verified=false` 及 `checksum_status`（`changed`/`missing`/`unavailable`）且保留原始 SHA，不再阻断读取；显式传 `verify_checksums=true` 时保持两处全严校 |
| 某 Gemini 槽位显示 `unknown_needs_reconcile` 且 `hard_free=0` | 发送确认阶段遇断网/重启触发 Fail-Closed 防双投保护 | V2.2.2 起同槽尚未发出的合法初始 `queued` 新单会自动重排至健康槽、`compact` 标注阻塞数；原待核单仍保持保护，用无参 `swarm_collect({})` 找到对应任务号核实网页端未在跑或已取回产物后，调 `swarm_release(task_ids=[...], force_reconcile=true)` 释放锁槽 |
| 执行器报 `avail_ram_below_threshold` 暂不接单 | 执行器机实时物理可用内存低于 `min_avail_ram_mb`（默认 `3584 MiB`） | 属主动内存熔断保护，云端在途任务不受影响；待内存回升自动恢复接单，或按机器实况调优配置 |
| `dot` 上游退单报 `MODEL_NOT_SUPPORTED` 或需批量切换默认模型 | 上游调整 ChatGPT 账号可用子代理模型策略（例如暂不支持某个最新型号） | 先调用 `pool_manage(action="set_account_models", principal_ids=["dot_1",...], models=[...])` 同平台原子扩展或更新允许模型白名单，再在仓外私有 `config.toml` 的 `[dot_defaults]` 中调整默认 `model` 与 `effort` 并重启核心即可平滑切换，无需重建账号或重做 OAuth 绑定 |
| 某槽闲置后偶发 `claim_task` 撞 `401 Unauthorized` | 上游云端连接器在短期 `access_token` 过期边界或并发刷新 `refresh_token` 时未能透明重试 | V2.2.5 起新签与刷新 `access_token` 有效期延长至 2 小时（`7200s`），并对 `<15s` 同客户端直接前代并发刷新提供防误撤短窗（返回 `400 invalid_grant` 但保留胜出 Grant）；可在 `$SUPERSWARM_DATA_ROOT\logs\core-stderr.log` 查看限流脱敏的 `superswarm_auth` 审计行（含 `time_ms`、`path`、`status`、`reason`，零凭据明文）排查是否因 Grant 吊销需重新绑定 |
| Gemini 看图任务退单称看不到像素或 `workspace_read_image` 仅见元数据 | Google 网页端自定义 MCP 桥接会剥离 `ImageContent` 像素块，仅保留文本元数据 | 给 `gemini_web` 派看图/视觉盲审单请将图片放入 `swarm_spawn.attachments`（由执行器走网页原生 `+` 上传，单单建议 `<=10` 张），动态读取工作区图片请改派 `dot`；V2.2.6 起 `swarm_spawn` 软提示与 `workspace_read_image` 运行时警示均会自动防呆提醒 |
| 绑定插件提交 OTP 时提示审批页过期或 `access_denied` | 浏览器 OAuth 审批页面会话固定独立计时 10 分钟（与 OTP 默认 30 分钟有效期分开计算） | 不要刷新报错页；回到插件管理页重新点击连接打开新的授权审批页，直接填入同一枚仍在有效期内、尚未消费的原 OTP 即可一次通过（也可调用 `issue_oauth_otp` 传入 `ttl_seconds` 最高 3600 秒重签新码） |
| Gemini 网页首轮遇平台临时报错丢失凭证或命中安全指南拒答 | 上游临时报错回滚上下文导致模型丢失首轮 `lease_token` 无法调 `complete_task`，或任务触及平台安全拒答短句反复空转 | V2.2.9 起执行器巡检经 4 重护栏识别 `platform_transient_error` 与 `policy_refusal` 上报核心：命中平台临时报错或停笔未交卷时，核心签发短时一次性恢复 `claim_token_hint` 随自动补催发往原网页（共用每任务 2 次上限、普通 `swarm_send` 不携带且零明文落盘），模型凭恢复码同代安全换发新 `lease_token`（保原 `lease_generation` 并以 `upload_generation` 隔离旧半块、保留已交成品并从已 `ack` 位置补回漏收续问）；命中安全指南拒答则首次即时暴露 `approval_state` 不发无效催交，同一 `message_seq` 下连续 2 次独立巡检确认后自动终结为 `POLICY_REFUSAL` 释放槽位并保留已提交产物；V2.2.10 起自动自愈唤醒与确证生成中（`clear_reason: "generating"`）另享同代有界软续租，防止长闷算误撞租期 |
| Windows `workspace(rw)` 覆写从 `outbox/` 拷贝的文件报 `WORKSPACE_IO_ERROR` | `outbox/` 成品自带只读位，直接拷入外部工作区会继承只读属性致覆写被系统拒绝 | V2.2.10 核心在外部 `workspace(rw)` 显式覆写路径引入 Windows 句柄级安全清只读机制（严格校验非重解析点、非硬链接且仅限 `workspace`，绝不触碰 `outbox/`，失败自动回滚原属性），无需手工提前去除工作区文件只读位 |
| 某型号测速连续无效或看板未显示超时样本 | 上游网页静默无响应/短答，或旧版只展示有速度值样本而吞掉超时尝试 | V2.2.10 起核心与看板按终判组汇总全部尝试并跨未知档累计连续无效次数，`/api/samples` 输出 `group_final` / `released` / `retry_eligible` / `terminal_reason` 与 10 项脱敏诊断字段（仅在 `retry_eligible=true` 时允许单源触发脚本在 15 分钟内至多补测 1 次，且不向业务抢占槽位）；执行器侧亦持久化未关页探针防跨重启漏清；V2.2.11 起进一步升级 `tok_est_v2` 中文工程散文估词与原始字速并列展示、双轨分离 `experience_valid`（云端变载或回执缺字段无冲突时保留体验趋势）与 `baseline_eligible`（严格空载且身份核实基线）、Dot 支持 `requested_effort` 透传与 `dot_progress_diff` `target_bytes`（最高 20,000 B，采样 `summary` 限 24 KiB，与 `dot_result_long` 独立分栏），以及 Gemini 经 `gemini_speed_v2` 能力协商支持 `max_duration_sec` 最高 360 秒与预建长连 `preconnected_stream` 前端滞后观测（`render_lag_ms`）；V2.2.13+ ～ V2.2.14 起彻底解除 Island 状态栏解包误判与现代累积流锚定限制、废除死板的自由文本抽风句式枚举（仅保留限流、鉴权、双锚明确安全/政策拒答与确定性系统 UI 报错 4 道硬拦截），改由核心结构化窄分支配合执行器 5 重本轮采集自证（`short_turn_verified`）对自建固定科普测速中的未知极短答（`1..=160` 码点、`unclassified_short`）签发最多 1 次独立冷却补测票（按原组 `created_at + 15m` 封顶、服务端 60 秒冷却未满返回 `HTTP 409 SAMPLE_RETRY_COOLDOWN` + `retry_after_sec`，脚本绝不循环重发，首测仍记无效）；同通道连续 2 个原组出现同类未知短答自动持久化熔断暂停补测并记 `retry_suppressed_reason="consecutive_unclassified_short"`，任一后续有效成绩立即清零；此外，Gemini 网页端云端并发不影响测速结果，同槽其他云端业务数仅作背景记录，不据此降级或排除有效成绩；V2.2.19 起进一步将后台流式测速全面从 `chat` 迁至 `mode="task"`（经 `gemini_task_speed_v1` 协商、禁传思考档、默认 `max_duration_sec=240` 秒配 `+60` 秒报告裕量、双架构隔离 `spark-thinking-steps` 提纲防折叠回缩并聚合 45 秒 `RST_STREAM` 续连流），彻底消除普通 `chat` 模式能力抽风短答，同时离线标定在严守 `baseline_eligible` 空载契约基础上支持同默认型号缺空载时按「稳定并发优先于变载」采用已核实 `task` 并发实测并明标 `v_cloud_load_status`；执行器 Chrome 同步补齐禁崩溃恢复气泡参数与启前异常状态原子归位 |
| Gemini 网页端正常提问偶发或连续吐出简短能力兜底句（如「我只是一个语言模型/文本 AI…」）或测速反覆命中同一异常槽 / 遭遇 35s `dispatch_expired` | ① 执行器所在网络出口 IP 质量偏低（常见于数据中心/机房共享出口触发网页端软风控或能力抽风降级）；② 冰冷英文/格式化测试口令在特定槽位或时段易触发网页端零思考能力兜底；③ 旧版测速缺少跨槽轮转与失败槽避让，或探针回报遇模型新活动/`file_busy` 未释放 90 秒 `holds_page` 幽灵页锁封死 35s 测速待派窗 | ① 优先核查并优化执行器浏览器使用的合规代理出口 IP 质量：实测对照表明，将数据中心共享出口切换至合规区域的干净住宅出口后，常规无害提问的能力抽风短答率可显著下降；排查时请务必将「能力抽风短答」与「流式正文停推/0 字超时」分开统计与归因；② V2.2.15 起经 `capabilities.gemini_natural_prompt_v3` 双向协商默认升级为去测试腔自然中文科普长文与动态自然中文标题锚点（`natural_prose_zh_v1` / `prompt_version: 3`，老执行器自动兼容 `v2`），并保留全套 V2.2.14 5 重本轮采集自证、单次冷却补测与连续 2 组熔断护栏；③ V2.2.15 核心同步升级测速选槽为通道级单调序号 LRU 跨槽轮转 + 模型/通道双层 60 分钟自动避毒 + Dot 24h 血条分档保护（跳过 24h 疑似哑槽），并根治 `runner/approval.rs` 同源关页回报因模型新活动或 `file_busy` 遗留 90 秒幽灵页锁的问题，大幅提升双池测速有效率与跨槽均衡度 |
| `dot` 任务已领单但长期零进度干挂（云端环境重置未派子代理） | Dot 主会话刚调 `claim_task` 领单瞬间遭遇上游云端运行环境重置中断，未实际派出子代理且门铃管线挂起，在 1 小时长租约下长时间无进展 | V2.2.16 核心新增可配 `dot_first_report_timeout_sec`（默认 `300` 秒、设 `0` 关闭、非零 `60..=3600` 秒）自动回收热改派：当普通业务 Dot 单自认领起满 300 秒且严格确认零心跳、零进度、零工作区读写（含 `workspace_list`）、零产物/半成品/分块上传与零 `verified_runtime`，且池内存在健康活门铃替代 Dot 槽时，自动废除旧租约（旧 `lease_token` 与旧槽重领均被拒）、刷新排队窗并无损热改派至健康槽立即按铃（详情视图可见 `reroute_count` 与 `dot_first_report_reroutes`），同时给原槽自动挂上 `suspected`/`resubscribe_recommended=true`（供 30 分钟云端巡检自动换新门铃）并计入连续失速冷却；若池内暂无健康替代槽则保留原单避免误杀 |
| 多单带大扫描 PDF 并发派发触发跨隧道心跳超时与 `stale_generation` 雪崩 | 多单同时通过跨公网隧道拉取 10+ MiB 扫描 PDF 附件压满单连接带宽，叠加旧版过窄默认 `offline_threshold_sec=20s` / `lease_ttl_sec=45s` 与发前拒发清空本地缓存引发反复重下循环 | V2.2.16 双机同步根治：① 开发机核心默认及 `[runner]` 推荐将 `offline_threshold_sec` / `lease_ttl_sec` 提升至 `60s / 180s`；② 训练机执行器新增全机附件下载并发节流（默认总并发 `2`、大附件 `>512 KiB` 并发上限 `1`、小附件快车道）、本地 SHA-256 缓存无锁秒返预检，以及可重试拒发保留完整缓存仅清 `.part.` 碎片（配 30 分钟 TTL 自动清理）与重复释页消噪 |
| 脱敏发布前自检 | 向共享仓库提交文档或代码前需防止私有信息混入 | 运行 `python mcps/superswarm-mcp/scripts/check_redaction.py mcps/superswarm-mcp`（V2.2.8 起已覆盖 JSON 双反斜杠 Windows 路径、非 UTF-8 混合文本、明文 Bearer/密钥赋值与非保留公网 IPv6），确认 `0 findings` |
