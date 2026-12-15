# SuperSwarm MCP — 隔离浏览器执行器（`runner-node`）

> 所属阶段：**Stage 2（`mcps/superswarm-mcp/runner-node/`）**
> 遵循契约：[正式协议与工程契约（v0.2）](../docs/PROTOCOL_CONTRACT_V02.md) 第 4 节与第 7 节。

`runner-node` 是基于 Node.js v24（ESM）与 `playwright-core` 构建的轻守护隔离浏览器执行器，副机主力模式（`training`）与控制机按需后备模式（`dev_fallback`）共用同一份代码。

## 核心能力与安全护栏

1. **纯主动出站认证 HTTPS 与逻辑入口轮转**：
   - 永不监听公网端口；仅向 `logical_ingress_urls[]` 发起携带 `Authorization: Bearer` 与 `X-Runner-Id` 的认证 HTTPS 长轮询；
   - 显式优先 IPv4 DNS 解析（避免无 IPv6 出口主机触发双栈长回退），支持显式代理与逻辑入口故障自动切换。
2. **隐私不离机硬约束**：
   - 仅向控制面网关上报匿名 `slot_id`（如 `gemini-1`）；
   - Chrome 独立 `UserDataDir`、登录 Cookie、账号信息与会话网址 `chat_url` 100% 留存本机仓外 `SUPERSWARM_DATA_ROOT`，出站客户端内置递归隐私断言禁止外传。
3. **可控系统 Chrome 与固定端口避让**：
   - 按槽位使用独立目录 `$SUPERSWARM_DATA_ROOT/profiles/<slot_id>`（绝不混用 `web-fetcher-profiles`）；
   - 槽位本地 CDP 端口固定映射 `19230..19249`（强制避让 `9222 / 19222 / 19877 / 19878`），支持一次性人工登录留盘与本地维护代理随时附着巡逻；
   - 本地回环管理桥严格绑定 `127.0.0.1:19890..19899`。
4. **两阶段防双投门控与本地原子意图账本**：
   - 点击发送前先原子落盘 `$SUPERSWARM_DATA_ROOT/runner-ledger.json`（临时文件 + `fsync` + 原子重命名），再请求网关持久确认 `begin_send(task_id, lease_generation, message_seq, op_id)`（严禁跨入口自动重发）；
   - 网络重试返回既有放行结果或发送响应未知时严守 Fail-Closed，绝不二次触发网页点击发送；启动或重连首拍通过 `reconcile_query` 批量核对非终态条目。
5. **物理可用内存红线与零依赖 Job Object 防孤儿**：
   - 实时监测系统物理可用内存（Windows `GlobalMemoryStatusEx`），低于 `3584 MiB`（3.5 GiB）自动置 `admit_new_dispatch=false` 停止拉取新租约，且不中断云端已认领任务；
   - 优先通过开发机交付的 `superswarm-core.exe run-in-job -- <cmd> <args...>` 托管 Chrome 进程树，确保强杀后残留进程为 `0`。

## 私有运行目录布局（仓外 `SUPERSWARM_DATA_ROOT`）

```text
$SUPERSWARM_DATA_ROOT/
  config.toml               # 逻辑入口列表、槽位与端口配置（严禁入仓）
  runner-ledger.json        # 本地原子意图账本与本机专属 chat_url 映射
  profiles/<slot_id>/       # 系统 Chrome 独立 UserDataDir
  events/runner-events.jsonl# 16 MiB x 3 份轮转审计日志
  tmp-attachments/          # 流式下载并核验 SHA-256 后的临时兜底附件
```

## 仓外 `config.toml` 脱敏示例

```toml
logical_ingress_urls = [
  "https://ingress-a.example.com",
  "https://ingress-b.example.com",
]

[runner]
runner_id = "runner-training-1"
machine_role = "training"
runner_token = "<paired-runner-token>"
min_avail_ram_mb = 3584
max_browser_pages = 2
keep_warm_slots = 1
idle_browser_close_sec = 300
local_bridge_port = 19890
prefer_ipv4 = true
# core_exe_path = "<path-to-superswarm-core.exe>"
# proxy_url = "http://127.0.0.1:7890"

[[slots]]
slot_id = "gemini-1"
provider = "gemini_web"
cdp_port = 19230
keep_warm = true

[[slots]]
slot_id = "gemini-2"
provider = "gemini_web"
cdp_port = 19231
keep_warm = false
```

## 快速命令与 CLI 参数

```bash
# 安装依赖（仅 playwright-core，位于 .gitignore 忽略目录 node_modules/）
npm install --no-package-lock

# 只读自检（配置、Chrome 路径、Job Object 模式、实时内存）
npm run self-check

# 实时物理内存采样与 Win32 GlobalMemoryStatusEx 交叉核验
npm run probe-memory

# 独立拉起指定槽位系统 Chrome 完成一次性人工登录（退出 CLI 不关闭登录窗）
node ./src/cli.mjs login-slot gemini-1

# 启动常驻执行器与本机回环管理桥
node ./src/cli.mjs run

# 查询本机回环管理桥状态
npm run status

# 运行单元、三断点仿真与真实内存/Job Object 测试
npm test

# 运行真实本机 Chrome 独立临时 Profile CDP 冒烟测试
npm run test:chrome
```

CLI 通用命令行覆盖参数：
`--data-root <dir>`、`--config <path>`、`--runner-id <id>`、`--role <training|dev_fallback>`、`--ingress <url1,url2>`、`--token <token>`、`--min-ram-mb <mb>`、`--bridge-port <port>`、`--core-exe <path>`。

## 本机回环管理桥端点（仅监听 `127.0.0.1:19890..19899`）

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 轻量存活探针（返回协议版本与时间戳） |
| `GET /status` | 执行器实时内存水位、准入状态、三态计数与各槽位详细状态 |
| `GET /slots` | 各槽位匿名状态列表（不含 `profileDir` 与会话网址） |
| `POST /slots/:slotId/login` | 拉起或复用该槽位可控 Chrome 并打开 Gemini 入口供人工补登 |
| `POST /slots/:slotId/resume` | 人工处理完登录或风控后恢复指定槽位 |
| `POST /drain` | 触发优雅排空（停拉新单，待在途活跃页全部回收后退出） |

## 常用环境变量

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `SUPERSWARM_DATA_ROOT` | 仓外私有数据根目录 | `~/.codex-toolkit/superswarm` |
| `SUPERSWARM_RUNNER_ID` | 执行器唯一标识 | `runner-training-1` |
| `SUPERSWARM_MACHINE_ROLE` | 角色（`training` \| `dev_fallback`） | `training` |
| `SUPERSWARM_RUNNER_TOKEN` | 已配对执行器认证令牌 | 空（启动 `run` 必填） |
| `SUPERSWARM_LOGICAL_INGRESS_URLS` | 逗号分隔的逻辑入口 HTTPS URL | 空 |
| `SUPERSWARM_CORE_EXE` | `superswarm-core.exe` 路径（启用 `run-in-job`） | 空（降级进程树清理） |
| `SUPERSWARM_CHROME_PATH` | 显式指定系统 Chrome 可执行文件路径 | 自动探测系统 Chrome |
| `SUPERSWARM_SLOTS_JSON` | 以 JSON 数组覆盖槽位配置 | 默认 2 槽（`19230..19231`） |
| `SUPERSWARM_MIN_AVAIL_RAM_MB` | 物理可用内存熔断阈值（MiB） | `3584` |
| `SUPERSWARM_MAX_BROWSER_PAGES` | 最大活跃浏览器页数 | `2` |
| `SUPERSWARM_PROXY_URL` | 可选显式出站代理 URL | 空（直连 / 系统 TUN） |
| `SUPERSWARM_PREFER_IPV4` | 是否优先 IPv4 DNS 解析（`0` 关闭） | `1` |
| `SUPERSWARM_LOCAL_BRIDGE_PORT` | 本机回环管理桥端口（`19890..19899`） | `19890` |
| `SUPERSWARM_ALLOW_HTTP_LOCALHOST` | 仅本地自动化测试用，设为 `1` 允许 `http://127.0.0.1` 模拟入口 | `0` |
