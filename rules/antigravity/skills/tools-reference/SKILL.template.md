---
name: tools-reference
description: >-
  Antigravity 2.0 按需工具与环境避坑手册：涵盖 Lazy MCP 规范、10 KiB 自动落盘读取、
  PS 5.1 与 Python 3.9 编码避坑、子代理/swarm 覆盖与差异、agentapi、schedule 与 512k 压缩、
  web-fetcher/read_file 多模态、sandbox 2.2.2(read/timing/launch)、memory-store 五端原文及 24KB 校验。
---

# 全局工具与环境按需手册（Antigravity 2.0）

本手册专管工具接口、参数约定与本机环境避坑（策略与沟通原则见 `GEMINI.md` 和对应专题，不重复写）。

---

## 一、Lazy MCP 规范、`10 KiB` 落盘与本机脚本编码避坑

1. **网关与本地门面拓扑**：`exa`、`memory-store`、`sandbox`、`sequential-thinking`、`web-fetcher`（及已装机器上的 `superswarm`）经本机 HTTP 网关 `http://127.0.0.1:14588/<endpoint>/mcp` 或独立 `stdio` 接入；`communication-core` 经本地 stdio 门面（原生 `comm-core.exe facade` + `COMMUNICATION_CORE_FACADE_REGISTRY`）接入（均配于 `C:/Users/<USER>/.gemini/config/mcp_config.json`）。
2. **Lazy Loading 与防嵌套参数 `null` 退化**：首调 MCP 工具或传非默认参数前，先 `read_file` 查 `C:/Users/<USER>/.gemini/antigravity/mcp/<serverName>/<toolName>.json` 核字段枚举（`ServerName` 不进 `Arguments`；没用到的可选字段直接省略，仅 Schema 标 `type:"null"` 时可传 `null`）。传嵌套对象（如 `caller`/`origin`/`target`）伴多行长文时，单次内联控 `<= 1,000` 字（`<= 2.5 KB`）且避免同拍混发多笔同类调用，防宿主流式解析退化为 `null` 触发 `invalid_input`（长件写盘传路径，遇退化拆拍缩文后复用原 `dedupe_key` 重试）。
3. **重启抢跑掉 MCP 静置自愈（Antigravity 2.0 实证）**：更新或重启瞬间若定时对话 `2～3s` 内抢跑撞上 MCP 未连完空窗，会缺 `<mcp_servers>`（报 `unknown tool: "call_mcp_tool"`）并被高频唤醒的 Prompt Cache 黏住。确认底层服务正常后，不用重启软件——静置 `6～7` 分钟让缓存自然过期再发消息即可自动挂回（仅限既有配置空窗；改 `mcp_config.json` 新增/切换仍须重开或用正规单服务刷新入口）。
4. **宿主 `call_mcp_tool` `10 KiB` 自动落盘（非故障）**：返回超 `10,240 B` 会无损落盘 `brain/<id>/.system_generated/steps/<n>/output.txt`。策略：① 源头尽量控 `< 9 KB`（大结果写 `scratch/*.json`，查询传 `summary`/`compact`）；② 落盘后 `<= 45 KiB`（`46,080 B`）用 `read_file` 1 次读全，更大按 `ByteOffset=0/46080/...` 同轮并发拉齐或交子代理，不误判截断重跑也不串行翻页。
5. **显式身份与后台轮询分界**：共享网关无隐式当前对话——对话工具必传显式 `conversationId`；持久资源（`sandbox_session`/`sandbox_launch`/`web_interact`/`sandbox_council` 等）全程传同一显式 `ownerId`。需轮询的后台任务持原 `taskId` 用 `waitSeconds=30～45`（不传 `>= 60s`；通用查/取消走 `memory-store` 的 `background_task_status`/`background_task_cancel`），长编译/构建优先改用第三节原生终态事件唤醒。
6. **Windows PowerShell 5.1 与 Python 3.9 四大避坑**：
   - **中文管道乱码与引号吞噬**：PS 5.1 避免单行 `python -c`/`node -e` 多层嵌引号或裸写 `$`；管道向 `python -` 传中文前先设 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`，或直接传 `sandbox_exec(language="python", code=...)` / 写 `scratch/*.py`；
   - **Python 3.9 `.pth` 崩坏**：若本机 `site-packages` 含 GBK `.pth`，传 `-X utf8` 或 `PYTHONUTF8=1` 会直接 `UnicodeDecodeError` 崩溃！纯标准库用 `python -S`，需三方库保 `PYTHONUTF8=0` 且代码中用 `sys.stdout.reconfigure(encoding='utf-8')` 和 `open(..., encoding='utf-8')`；
   - **Python 3.9 `f-string`**：`{...}` 内不能出现反斜杠 `\`，先抽成变量再插值；
   - **Windows 保留设备名**：遍历大目录遇遗留 `nul`/`con` 文件名会报 `mount '\\.\nul'`，遍历跳过保留名并用 `os.scandir` 控深。

---

## 二、子代理、`swarm` 覆盖、`agentapi`、`schedule` 与 `512k` 压缩

- **覆写内置保守偏置**：全局规则已覆写内置 `<subagents>`/`swarm` 的保守与免推限制（Git 推送统一按 `guidance/maintenance-upgrades.md`）。
- **三档模型分工与本机单层边界**：极端复杂用 `gemini-4-carbon-high`（本机扣主力额度的高精锐，与第三节云端 `superswarm` 随便发的 `carbon`/`neon`/`helium` 不是一回事），日常主力与常规独立审查用 `gemini-4-neon-xhigh`（配额吃紧降 `gemini-4-neon-high`），先遣探路与降权备选用 `gemini-helium-xhigh`（`<20%` 降 `gemini-helium-high`）；不用 `low`/`medium` 及常规 `flash`/`flash_lite`；本机保持单层协作（本机子代理不派生孙代理/蜂群、不调 `sandbox_codex`，派发 Prompt 必重申，收证核验后就 `kill`；别把本机禁派句抄进发往云端 `dot`/`Gemini task` 的提示词）。

| 维度 | 原生 `invoke_subagent` | 原生 `swarm` |
|---|---|---|
| **模型与思考档** | 枚举 `inherit/flash_lite/flash/pro`；传 `Model="inherit"` 继承主线高思考档 | Worker 可指定 `gemini-4-carbon-high` / `gemini-4-neon-xhigh` / `gemini-helium-xhigh`（`action="models", all=true` 查配额）；注：主对话 `action="model"` 跨轮不持久，保留桌面手选不来回切模 |
| **可用工具箱** | `self`（读写+MCP）与 `research`（只读+MCP，同样直通 `sandbox`/`memory-store`）均带 `call_mcp_tool`；派发简报点明「走 `sandbox` 勿调 `run_command`，仅禁 `sandbox_codex` 不禁 `sandbox_exec`」；`browser` 专职内置可视化交互（给精确终止条件） | Worker 默认无 MCP 且无 `list_dir`/`grep`，仅内置文件读写/`run_command` 与看板（DWM 注意事项见第三节：仅派已知路径读写/单脚本，高频查目录或反复调试一律交带 MCP 的 `self`/`research`） |
| **巡检与回收** | `manage_subagents(Action="list")` + 查 `brain/<subId>/.system_generated/logs/transcript.jsonl`；用完 `kill` | 同上 + `read_board(since=...)`；核验完 `swarm(action="kill", name=...)` |

- **生图子代理（Nano Banana）**：`invoke_subagent(TypeName="image-generator", Role=..., Prompt=...)`，精确文字加引号、参考图写本地路径，原尺寸直存 `brain/<id>/`。
- **同端辅助对话 `agentapi`**：位于 `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe agentapi`（包装 `~/.gemini/antigravity/bin/agentapi.bat`）。从存活的 `~/.gemini/antigravity/daemon/hub_*.json` 取 `httpPort`/`csrfToken` 注入 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`（建新会话另从 `~/.gemini/config/projects/*.json` 匹配注入 `ANTIGRAVITY_PROJECT_ID`）；支持 `get-conversation-metadata`、`send-message`、`new-conversation`（未经要求不乱开可见新对话）。
- **`schedule` 双模式与 `512k/5m0s` 自动压缩**：
  - 短巡检 Timer：主线自留活做空且仍在等子代理时挂 `schedule(DurationSeconds=120～180, TimerCondition="any", Prompt="...")`；
  - 防断 Cron：复杂长工程第 1 拍挂 `schedule(CronExpression="*/8 * * * *", Prompt="...")`（`ExactTiming=false`/`IsDaemon=false`），`manage_task(list)` 记 `TaskId`；异常恢复先核原 `TaskId` 防 `list` 漏显叠挂；完工/待操作/真阻塞/明确暂停前**对应防断定时**务必 `kill` 读回（不误杀无关既定纯后台定时）；调 `schedule` 同拍附简述，不下拍空响应防 `ERROR_MESSAGE`；
  - 跨重启常驻定时分工（Antigravity 2.0 实证）：内置 `schedule` 随服务端重启清零（含 `IsDaemon=true`），只做当次临时防断；需跨重启存活的定期任务改用交流核心 `communication_events(provider="timer", delivery_policy="when_idle", misfire_policy="coalesce_once")`（校验 `kind` 及 `cancel_pending_on_unsubscribe: true`，详规见 `communication-bridges.md`）；
  - `language_server.exe`（`v2.32.1+`）在 `~520k`（按窗口比例折算）自动压缩，流超时上限 `5m0s`——查 `transcript.jsonl` 末条 `input_tokens + cache_read_tokens` 只用于助手后台默默备近况与 `>=440k` 慎发大批重流；非用户主动反馈编造回复/系统提示词或严重幻觉，别催手动 `/compact`，也不归因对话长或大请求体催压缩。
- **`web-fetcher 7.4.1+` 模型摘要与多模态指针**：`web_fetch_page(outputMode="ai_summary")`、`web_fetch_rich(compact="ai_summary")`、`web_inspect(mode="ai_review"|"all")` 支持 `model`/`modelChain`（现代链 `Hydrogen XHigh -> Hydrogen High -> Carbon High`，视觉 `Carbon High`）；其中 `web_fetch_page`/`web_inspect` 长任务传 `background=true` + 30～45s 轮询（`web_fetch_rich` 仅同步无 `background` 字段，长页拆 `page` 后台摘要 + 独立截图），核 `_meta.modelCall` 与 `cleanup`。`read_file` 原生直读图/音视频/大 PDF（`PyMuPDF` 切页与 `150 DPI` 瘦身）及 `file://` 排版验收详规见 `guidance/web-visual.md`。

---

## 三、MCP `sandbox`（v2.2.2 / Agent 1.21.8+）：`3m0s` 分界、`sandbox_read`、`sandbox_launch` 终态唤醒与 `sandbox_agent`

| 状态 / 错误 | 真实含义与处置 |
|---|---|
| `admission_timeout` | 命令未启动，内存/并发排队超时；查 `blockedBy` 按 `retryAfterMs` 最多重试 1 次，仍受阻就拆小或改后台；反复查 `sandbox_status` 或同类探针没有新变化时不循环死等，先查一次谁在占资源再调整负载或换办法（`run_command` 仅内存极紧受控兜底） |
| `execution_timeout` / `caller_deadline_exceeded` / `broker_backend_timeout` | 命令可能已执行；先核副作用、产物与进程清理，再调高 `timeout`、拆小或改 `sandbox_launch`，不盲重发 |
| 宿主 `timed out after 3m0s` | 反重力 `call_mcp_tool` 默认 `180s` 同步 RPC 上限（传 `timeout=0` 仍会被掐断）；查清无残留后改用 `sandbox_launch` |
| `commandStarted=false` | 路径或参数越界等调用侧问题，修正后重试，不绕 Sandbox |

- **`sandbox_exec` / `sandbox_launch`（v2.2.2+）、分段计时与终态唤醒**：12 工具业务错走 `structuredContent.ok=false`（不打 `isError:true`），实际版本以实时 `tools/list` 与 `sandbox://guide` 为准（老会话菜单仍显 11 项时，后端已升 2.2.2 的本端反重力实测可直调 `sandbox_read`，不泛化到所有宿主；未升级机器沿用既有工具，不为刷菜单重开软件）；`launch` 拆锁+冷恢复不堵 `status`，短命 Job 注 `SANDBOX_EPHEMERAL_JOB=1`。`exec` 默认 `30s`（`timeout<=120000`），`>90～120s` 走 **`sandbox_launch`**（同 `ownerId`，`waitSeconds=30～45`）。**v2.2.2+ 计时**：`exec` 查 `structuredContent.timing`、`batch` 查 `structuredContent.tasks[i].timing`，`traceId` 定位单次、`totalMs` 为总数（含 8 段不重叠串联耗时 `dispatchMs`/`preflightMs`/`admissionWaitMs`/`prepareMs`/`runnerSpawnMs`/`processRunMs`/`stopWaitMs`/`outputCollectMs`），`runnerDetail`（含 `childPid`）已含于运行/停机内**勿与顶层相加**；`interpreterStartupSeparable=false` 示解释器与首行不可拆，超时首行附停机耗时，排查慢点直看它。**长编译与盯云端 CI 别短轮询空转**（云端 CI 按本次提交/run ID 核齐全部工作流，别把一条推送当全组完成，未接通整组推入用 `sandbox_launch` 后台等齐远端终态）：核 `sandbox_status` 的 `launch.terminalEvents.registeredSinks` 含 `native`（未见 `launch` 的 `onTerminalEvent` 先核 `tools/list` 或用 `comm-core.cmd emit`），换新短号 `<U>`（`T="sandbox.launch.build.<U>"`）：① `communication_events(action="subscribe")` 订 `provider="local_event"`、`source={topic_pattern:T,allowed_emitters:["antigravity:sandbox-launch"]}`、`match.conditions` 匹顶层 `callerHost="antigravity"` 与 `callerConversationId="<ID>"`、`max_triggers=1`、`coalesce_ms=0`、`delivery_policy="when_idle"`（忙时即收改 `next_model_boundary`）并 `get` 核对；② `sandbox_launch(action="start", ownerId:"<ID>", cwd, command, onTerminalEvent:{enabled:true,sink:"native",topic:T,callerHost:"antigravity",callerConversationId:"<ID>"})`。唤醒后沿原 `ownerId`+`taskId` 查 `status`（`terminalConfirmed=false` 先查原任务），完结 `unsubscribe`；短命令先到用 `read_events`/`list` 找回勿重开（完整原例见 `sandbox://guide`）。
- **`sandbox_read`（v2.2.2+ 轻量只读，零子进程、不排队）**：传本机绝对路径 `path`，查 `stat`（类型/大小/修改时间，禁分页参数）、单层 `list`（UTF-8 排序，最多扫 `8192` 项）或读已知小 UTF-8 `text`（`<=2 MiB`，去开头 BOM 保原换行，免为 `dir`/`stat`/`head` 启壳）；每页 `<=8192 B`（`limit` `1～300` 默认 `100`，`text` 传 `startLine`/`offset` 二选一），`hasMore=true` 续页去 `startLine`、`offset`/`ifVersion` 照抄上页 `nextOffset`/`version`，`text` 原样拼 `structuredContent.content` 不补换行、`list` 累加 `items`，遇 `READ_CHANGED` 弃旧页从首页重读。**勿把所有读取硬改它**：网络路径/跳转/设备名报 `READ_PATH`，受保护路径（`.gemini`/`.codex`/`.git`/`.claude`/`.ssh`/`.env*`/`*.key`/`*.pem`/`*.p12` 等）或链接/硬链接报 `READ_PROTECTED`；这些及 `>2 MiB`、非 UTF-8、图/音视频/PDF 或工具取不到时，按原有权限与入口处理（原生 `read_file` 或授权脚本）。
- **内存与数值库**：`exec` 的 `code`/`command` 互斥、`language="node"` 为 ESM；默认 `maxMemoryMB=256`，编译/浏览器/科学计算/`git fetch`/`push` 调 `1024～4096`；Win Job 跑 `numpy/scipy/sklearn/torch` 设 `OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1` 防触 `💀 memory`。
- **`smart_search`**：必传 `searchPath`；`exact`（`<0.5s` 首选）｜`fuzzy`｜`smart`（语义，`background=true`）。
- **`sandbox_opencode`（v2.2.0+）**：必填非 `global` `ownerId`、`action="run"|"status"|"cancel"`；新单传 `cwd`+`prompt`+`model`（`provider/model[#variant]`）+`requestId`，默认 `mode="read"`（授权改文件才用 `workspace`；开 `glob`/`read`，禁内置 `grep`/shell/网页/子代理，不借手动实例或碰登录；空闲服务留 1 份 ≤60s）；`status`/`cancel` 传原 `ownerId`+`taskId`/`requestId`（>6000 字用 `nextResponseOffset`→`responseOffset` 翻页）；未装返 `OPENCODE_NOT_INSTALLED` 不累余下工具；`succeeded`≠成品验通。
- **`sandbox_codex` / `sandbox_council` / `sandbox_agent`**：`sandbox_codex` 仅主代理可调（`background=true`+`check`+`waitSeconds=45`）；`sandbox_council` 只议不改，清理先 `gcMode="dryRun"`；`sandbox_agent` 必传真实外层 `callerHost`+`callerConversationId`（`params` 不一致会拒）。
- **`sandbox_agent`（1.21.8+）场景、实查与事件唤醒**：
  - **预算与查回执**：日常用宿主工具；生图受限/多参考图或配额紧/跨厂商隔离时评估启用（缺额不扩付费/外传权）。状态或扣费未明沿 `conversationId`+`targetClientCommandId` 查 `server.getReceipt`/`conversations.get`，不换号重投；`runs.resume` 守冻结上限或切小模型。
  - **三层实查与多图**：① `server.info`（版本/`terminalEvents`）；② `server.describeMethod`；③ `models.get` 核 `imageGeneration`；限额查 `budgets.listLimits`（CLI `--clear-quota-limit`）。多参考图逐张 `conversations.references.prepare(kind="file", source="<绝对路径>")` 按序写 `input.references`。
  - **异步终态唤醒**：核 `emitterConfigured=true` 后，按上文订 `provider="local_event"`、`source={topic_pattern:"sandbox.run.<批号>",allowed_emitters:["antigravity:sandbox-agent-core"]}`、`match.conditions` 匹顶层 `callerHost`/`callerConversationId`、`max_triggers:1`，run 附 `onTerminalEvent:{enabled:true,topic:"sandbox.run.<批号>"}`；查原回执，收齐 `unsubscribe`（配置留 `<SANDBOX_AGENT_HOME>/event-hooks.json`）。
  - **1.21.8+ 提效与 `aero-desk`**：`write_file` 新建省 `expectedVersion`；`run_command` 支 `<=256 KiB` stdin 与 `PYTHONIOENCODING=utf-8`（保 `PYTHONUTF8=0`）；终态 `runs.observe(view="summary"|"tail")`（外层裁剪标 `resultPreviewTruncated`/`partial`），历史 `conversations.export(format="markdown", lastRounds=5)`；回环免读注册表代理、429/5xx 遵 `Retry-After`；`options.tools` 显选 `aero-desk.desktop_*`（默认零暴露、固定 `caller_label`，`user_declined` 跨 epoch 挡重弹，异常返 `TOOL_RESULT_UNKNOWN` 停手）。
- **Windows `run_command` 漏 DWM 句柄（`antigravity-cli#1188`）**：每次调内置 `run_command`（含 Turbo）经 `CreateDesktopW` 令 `dwm.exe` 永久漏 `+2` `Composition` 句柄（`sandbox_exec` 0 泄漏）。仅必须 fallback 或内存极紧时用；主代理与带 MCP 子代理一律走 `sandbox`，无 MCP `swarm`/`Helium` 仅派已知路径改码或单脚本。句柄飙升发粘重启 `dwm.exe` 清零。
- **MCP `superswarm`（云端多号并行，仅当前会话工具表实有该 MCP 时适用）**：
  - **独立云池与最小反例异步查漏**：跑独立闲置云池不耗主力额度（`pool_status` 核用量），与本地子代理并排叠用（禁改配置≠禁用现役）。实机、私密、切换与明定独审留本机（不硬凑伪活、不等云端当放行条件，付费 API 走 `sandbox_agent`）；涉私有新疑点抽可外发最小反例/伪码异步叠云端挑错（回包经本机复核）。双边增益混编 `dot+gemini_web`，单路先 `dot` 次 `gemini_web`。
  - **双平台梯度与分账**（以 `pool_status` 为准；批量力工显传 `provider="gemini_web"` 避 `auto` 落 `dot`）：
    - **`dot`**：日常省 `model`/`effort` 走默认；显传须核 `providers.dot.models` 与 `model_efforts[模型]`（勿拿顶层 `efforts` 兜选）；后台无窗主攻复杂建模、数理、高难工程与严审；
    - **`gemini_web`（仅 `task` 模式，`carbon`/`helium`/`neon`，兼容 `4_carbon`/`4_neon`，`4_hydrogen`/`hydrogen` 拒改 `helium`）**：与本机精锐 `gemini-4-carbon-high` 分账，闲置池随便发（早关页；禁 `mode="chat"` 与 `effort`）：① 疑点盲点多路探宝；② 可派云端子代理 `subagent_count=1..10` 占 1 席（勿抄本机禁派，`>10` 拒，多单用 `workers`）。
  - **6 工具防踩坑**：① 派前 `pool_status` 核余量/模型/健康度（`ingress_usable=true` 且非 `unhealthy`）；② `swarm_spawn` 单单或 `workers<=16`（`gemini_web` 看图须放 `attachments<=10`，网页桥接剥离 `workspace_read_image`；动态读工作区图用 `dot`）；③ V2.2.3：巡检用 `swarm_collect(view="compact")` 或 `{}`（`task_ids<=16` 局部容错，`enum_columns` 按 `dictionary` 零基解码；`summary/tail/full` 省 `verify_checksums` 默认校 `outbox`、改件标 `changed` 不阻断；`next_cursor→cursor` 与 `next_artifact_cursor→artifact_cursor` 不混用）；卡顿先 `collect` 再原单 `swarm_send(delivery_mode="auto")`（仅已领单 `gemini_web`，`dot` 传 `reopen_page` 拒；未关或空闲 `<=300s` 走 `pending_steers`，已关且 `>300s` 重开原页；未知不重派，早关页非完工）；④ 正常 `completed` 自动释槽，仅取消运行单（`cancel_running=true`）或强清占坑（`force_reconcile=true`）调 `swarm_release`；详规见 `mcps/superswarm-mcp/README.md`。

---

## 四、MCP `memory-store`、五端会话原文与 `stage_guard`

1. **记忆读写**：`memory_query` 的 `scope` 仅 `"workspace"`/`"global"`（不支持 `"all"`），初筛 `depth="summary"`；单条用 `memory_read(id, startLine, endLine)`（无 `depth`）。长期偏好/教训查重后写入，填 `workspace`/`conversationId`/`searchSummary`。
2. **本端与五端原文恢复（v1.28.1+）**：
   - 所有原文操作必传显式 `conversationId` 与 `conversationIds=[<目标ID>]`（不传 `auto`）。
   - **压缩后读本对话最近 3～5 轮纯净原文双入口**：① 首选 `sandbox_exec` 流式倒读 `brain/<id>/.system_generated/logs/transcript.jsonl` 压缩点前 3～5 轮 `USER_INPUT` + `PLANNER_RESPONSE`（兼容 `content`/`response`，遇 `truncated_fields` 定点补读同目录 `transcript_full.jsonl`）；② 或 `conversation_read_original(action="read_fast", dataChain="antigravity", conversationId=<ID>, conversationIds=[<ID>], lastRounds=3~5, prepareCache=false)`。双入口都先剔除 `[COMMUNICATION_CORE ...]` 代理封套、`[schedule]` 唤醒、工具输出、thinking、Rules 注入与摘要；如果首批全被代理/唤醒占满未见无封套原话，向上扩窗或沿源追查。
   - **跨端原文（`antigravity|codex|windsurf|claude-code|dsh`）**：未知 ID 先 `list`（Devin 填 `windsurf`），搜词用 `search_all` + `read_hit`，读段用 `read_fast`/`prepare` → `read_ready`（2.0 子代理查 `transcript.jsonl` 勿依赖 `threadMode="children"`；活跃 2.0 勿调 `fetch(progressive=false)` 防 `source changed`）。
   - **原生日志 `USER_INPUT` 代理封套甄别**：反重力日志与跨端原文中，用户手输与 `communication-core` 代理信同标 `USER_INPUT`（含 `USER_EXPLICIT`），后者正文带 `[COMMUNICATION_CORE ... 来源类型：agent_message]` 封套。核实授权时必看正文无封套与前后问答，区分真实本人原件与代理转述。
3. **`record_manage`、`stage_guard` 与长任务抗漂移门禁脚本**：`record_manage` 仅主线维护（不用 `batch_update`/`batch_delete`），查询默认 `scope="workspace"` 必传 `workspace` 绝对路径（通用 `general` / 全范围 `global`）。`stage_guard` 全部操作必传 `conversationId`，顺序 `start(taskFiles, planFiles, stageId)` → 落盘真实证据 → `check`（纯文档/外部产物主证可传 `executionEvidenceRole="reference"`）。
4. **长程抗压缩体检与交付验票（`workflow_gate.py`，纯标准库可用 `python -S` 运行）**：位于 `C:/Users/<USER>/.gemini/antigravity/skills/tools-reference/scripts/workflow_gate.py`（仅长任务按需用，小修零打扰）：
   - 建合同：`python -S <script> init-contract --conversation-id <ID> --scope "<项目>" --goal "<总目标>"`
   - 压缩/长跑体检：`python -S <script> resume-check --conversation-id <ID>`（扫真实日志核近况鲜度、首节体积、门禁只读不跑、声明式配比并回显全合同）
   - 交付硬验票：`python -S <script> delivery-check --conversation-id <ID> --receipt <receipt.json>`（验冻结成品 SHA-256 相等、原件成对观察、禁复制空话并穿透审查子代理日志核真实音视频/图片读取，通过后可连同报告送 `stage_guard`；内建回归 `selftest`）。

---

## 五、规则位置与字节预算校验

- 全局常驻 `C:/Users/<USER>/.gemini/GEMINI.md`，工作区 `AGENTS.md`/`.agents/rules/*.md`，按需专题 `C:/Users/<USER>/.gemini/guidance/*.md`。
- **单规则上限 `24,000 bytes`**（超出按行截断；全局常驻总预算 `20,000 tokens`，且为避免电报黑话窒息，`GEMINI.md` 健康目标控在 **`10,000～16,000 bytes`**，测试门禁 `<= 18,000 bytes`）；兼顾 Devin 的共享根 `AGENTS.md <= 7,000 bytes`。改完实测字节数。
