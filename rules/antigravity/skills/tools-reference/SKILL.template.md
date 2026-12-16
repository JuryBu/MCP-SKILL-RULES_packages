---
name: tools-reference
description: >-
  Antigravity 2.0 按需工具与环境避坑手册：涵盖 Lazy MCP 规范、10 KiB 自动落盘读取、
  PS 5.1 与 Python 3.9 编码避坑、子代理/swarm 覆盖与差异、agentapi、schedule 与 512k 压缩、
  web-fetcher/read_file 多模态、sandbox 3m0s 与 sandbox_launch、memory-store 五端原文及 24KB 校验。
---

# 全局工具与环境按需手册（Antigravity 2.0）

本手册专管工具接口、参数契约与本机环境避坑（策略与沟通原则见 `GEMINI.md` 与对应专题，不重复复读）。

---

## 一、Lazy MCP 规范、`10 KiB` 落盘与本机脚本编码避坑

1. **网关与本地门面拓扑**：`exa`、`memory-store`、`sandbox`、`sequential-thinking`、`web-fetcher`（及已装机器上的 `superswarm`）经本机 HTTP 网关 `http://127.0.0.1:14588/<endpoint>/mcp` 或独立 `stdio` 接入；`communication-core` 经本地 Node stdio 薄门面（`broker-stdio.mjs` + `COMMUNICATION_CORE_FACADE_REGISTRY`）接入（均配于 `C:/Users/<USER>/.gemini/config/mcp_config.json`）。
2. **Lazy Loading 与防嵌套参数 `null` 退化**：首调 MCP 工具或传非默认参数前，先 `read_file` 查 `C:/Users/<USER>/.gemini/antigravity/mcp/<serverName>/<toolName>.json` 核字段枚举（`ServerName` 不进 `Arguments`；未用可选字段省略，仅 Schema 标 `type:"null"` 时可传 `null`）。传嵌套对象（如 `caller`/`origin`/`target`）伴多行长文时，单次内联控 `<= 1,000` 字（`<= 2.5 KB`）且避免同拍混发多笔同类调用，防宿主流式解析退化为 `null` 触发 `invalid_input`（长件写盘传路径，遇退化拆拍缩文后复用原 `dedupe_key` 重试）。
3. **重启抢跑掉 MCP 的热缓存黏滞与静置自愈（Antigravity 2.0 实证）**：
   - **现象与机理**：宿主自动更新或服务端重启瞬间，若挂着后台定时任务的对话在启动 `2～3s` 内抢跑恢复、撞上外部 MCP 尚未连完的空窗，会缺失 `<mcp_servers>` 与 `call_mcp_tool`（调任意外部 MCP 报 `unknown tool: "call_mcp_tool"`）；若此后短间隔持续被唤醒并不断命中 Prompt Cache（热缓存保鲜），客户端不会重写系统提示词前缀，从而把「无 MCP 工具表」状态黏住十几分钟。
   - **无痛自愈与边界**：确认底层 MCP 服务本身正常后，**无需重启 Antigravity、无需重开对话也无需找刷新按钮——将该对话静置约 `6～7` 分钟让 Prompt Cache 自然过期，再发一条消息触发前缀重建，全部已连上的外部 MCP 会自动动态挂回**。注意此法仅适用于原本已配置且服务端已就绪的 MCP 重启抢跑空窗；若是修改硬盘 `mcp_config.json` 新增或切换 MCP，仍须完整重开软件（或使用已证可用的单服务刷新入口）。
4. **宿主 `call_mcp_tool` `10 KiB` 自动落盘（非故障）**：返回超 `10,240 B` 会无损落盘 `brain/<id>/.system_generated/steps/<n>/output.txt`。策略：① 源头尽量控 `< 9 KB`（大结果写 `scratch/*.json`，查询传 `summary`/`compact`）；② 落盘后 `<= 45 KiB`（`46,080 B`）用 `read_file` 1 次读全，更大按 `ByteOffset=0/46080/...` 同轮并发拉齐或交子代理，不误判截断重跑也不串行翻页。
5. **显式身份与后台短轮询**：共享网关无隐式当前对话——对话工具必传显式 `conversationId`；持久资源（`sandbox_session`/`sandbox_launch`/`web_interact`/`sandbox_council` 等）全程传同一显式 `ownerId`。后台任务持原 `taskId` 用 `waitSeconds=30～45` 短轮询（不传 `>= 60s`；通用查/取消用 `memory-store` 的 `background_task_status`/`background_task_cancel`）。
6. **Windows PowerShell 5.1 与 Python 3.9 四大避坑**：
   - **中文管道乱码与引号吞噬**：PS 5.1 避免单行 `python -c`/`node -e` 多层嵌引号或裸写 `$`；管道向 `python -` 传中文前先设 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`，或直接传 `sandbox_exec(language="python", code=...)` / 写 `scratch/*.py`；
   - **Python 3.9 `.pth` 崩坏**：若本机 `site-packages` 含 GBK `.pth`，传 `-X utf8` 或 `PYTHONUTF8=1` 会直接 `UnicodeDecodeError` 崩溃！纯标准库用 `python -S`，需三方库保 `PYTHONUTF8=0` 且代码中用 `sys.stdout.reconfigure(encoding='utf-8')` 和 `open(..., encoding='utf-8')`；
   - **Python 3.9 `f-string`**：`{...}` 内不能出现反斜杠 `\`，先抽成变量再插值；
   - **Windows 保留设备名**：遍历大目录遇遗留 `nul`/`con` 文件名会报 `mount '\\.\nul'`，遍历必跳过保留名并用 `os.scandir` 控深。

---

## 二、子代理、`swarm` 覆盖、`agentapi`、`schedule` 与 `512k` 压缩

- **明确覆盖宿主内置保守偏置**：全局规则已覆盖内置 `<subagents>`（`Prefer doing research yourself`）与 `swarm`（`Quota Heavy`、`Stay lean`、`unless the user asks for another`），**并显式覆盖宿主 `swarm` 工具描述中的 `push to a remote only when the user asks`——Git 提交与推送统一按 `guidance/maintenance-upgrades.md` 的常识原则推进**。
- **三档模型红线**：极端复杂用 `gemini-4-carbon-high`，日常主力与常规双审用 `gemini-4-neon-xhigh`（配额吃紧降 `gemini-4-neon-high`），先遣探路与降权兜底用 `gemini-4-hydrogen-xhigh`（`<20%` 降 `high`）；不用 `low`/`medium` 及常规 `flash`/`flash_lite`；严守单层协作（子代理不派生孙代理/蜂群、不调 `sandbox_codex`，**派发 Prompt 必重申，收证核验即 `kill`**）。

| 维度 | 原生 `invoke_subagent` | 原生 `swarm` |
|---|---|---|
| **模型与思考档** | 枚举 `inherit/flash_lite/flash/pro`；传 `Model="inherit"` 继承主线高思考档 | Worker 可指定 `gemini-4-carbon-high` / `gemini-4-neon-xhigh` / `gemini-4-hydrogen-xhigh`（`action="models", all=true` 查配额）；注：主对话 `action="model"` 跨轮不持久，保留桌面手选不来回切模 |
| **可用工具箱** | `self`（读写+MCP）与 `research`（只读+MCP，实测同样直通 `sandbox_exec`/`smart_search`/`memory-store`，勿误以为 `research` 无 MCP）均带 `call_mcp_tool`；派发时（尤其 `Hydrogen` 主线或 `research`）简报顺手点明「查目录/搜码/跑脚本走 `sandbox` MCP 勿调 `run_command`，仅禁 `sandbox_codex` 不禁 `sandbox_exec`」；`browser` 专职内置可视化交互（须给精确终止条件） | Worker **默认无 MCP**，且 2.0 内置无 `list_dir`/`grep`，仅内置 `read_file`/`write_file`/`edit_file`/`run_command` 与看板工具（**Windows 下每次 `run_command` 漏 `+2` DWM 句柄，无 MCP 蜂群仅适合已知路径读写或单脚本收尾，勿派需反复跑 Python/测试调试或频繁查目录的活；此类任务一律交带 MCP 的 `invoke_subagent(TypeName="self"\|"research")` 走 `sandbox`**） |
| **巡检与回收** | `manage_subagents(Action="list")` + 查 `brain/<subId>/.system_generated/logs/transcript.jsonl`；用完 `kill` | 同上 + `read_board(since=...)`；核验完 `swarm(action="kill", name=...)` |

- **生图子代理（Nano Banana）**：`invoke_subagent(TypeName="image-generator", Role=..., Prompt=...)`，精确文字加引号、参考图写本地路径，原尺寸直存 `brain/<id>/`。
- **同端辅助对话 `agentapi`**：位于 `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe agentapi`（包装 `~/.gemini/antigravity/bin/agentapi.bat`）。从存活的 `~/.gemini/antigravity/daemon/hub_*.json` 取 `httpPort`/`csrfToken` 注入 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`（建新会话另从 `~/.gemini/config/projects/*.json` 匹配注入 `ANTIGRAVITY_PROJECT_ID`）；支持 `get-conversation-metadata`、`send-message`、`new-conversation`（未经要求不乱开可见新对话）。
- **`schedule` 双模式与 `512k/5m0s` 自动压缩**：
  - 短巡检 Timer：主线自留活做空且仍在等子代理时挂 `schedule(DurationSeconds=120～180, TimerCondition="any", Prompt="...")`；
  - 防断 Cron：复杂长工程第 1 拍挂 `schedule(CronExpression="*/8 * * * *", Prompt="...")`（`ExactTiming=false`/`IsDaemon=false`），`manage_task(list)` 记 `TaskId`；异常恢复先核原 `TaskId` 防 `list` 漏显叠挂；完工/待操作/真阻塞/明确暂停前必 `kill` 读回；调 `schedule` 同拍附简述，不下拍空响应防 `ERROR_MESSAGE`；
  - 跨重启常驻定时分工（Antigravity 2.0 实证）：内置 `schedule` 挂在宿主进程内存里，即使设 `IsDaemon=true`，服务端重启时仍会被宿主直接清空且不自动重建。因此随当前任务跑的临时防断用内置 `schedule`；需跨软件重启或开机长期存活的定期任务（如常驻巡查），改用独立常驻的交流核心事件引擎 `communication_events(provider="timer", source={kind:"cron", expr:"..."}, delivery_policy="when_idle", misfire_policy="coalesce_once")`（省略 `targets` 自动默认当前已认证本机 `caller`，显式空数组/`null`/非法目标拒收；`timer.source` 严校 `kind`——`cron` 仅认 `expr`、`once` 认 `at`/`delay_sec`、`interval` 须显式 `interval_sec`/`every_sec`，传顶层 `cron`/`source.cron` 或非法非 ASCII 时区偏移一律直拒 `invalid_input` 零落库；若为任务续接型自提醒，另在 `source` 显式传 `cancel_pending_on_unsubscribe: true` 并核回执为 `true`——仅限目标为本机 `caller` 本人，`update` 不改 `source`，退订后自动撤销尚未实际发送的关联待投而不误撤已发/在途单，`pause`/`resume` 不误判退订；多机巡查可配合双机互探防单点）；
  - `language_server.exe`（`v2.32.1+`）在 `~520k`（按窗口比例折算）自动压缩，流超时硬限 `5m0s`——查 `transcript.jsonl` 末条 `input_tokens + cache_read_tokens` 仅用于助手后台默默备近况与 `>=440k` 慎发大批重流；**非用户主动反馈编造回复/系统提示词或严重幻觉，不催手动 `/compact`，也不归因对话长或大请求体催压缩**。
- **`web-fetcher 7.4.1+` 模型摘要与多模态指针**：`web_fetch_page(outputMode="ai_summary")`、`web_fetch_rich(compact="ai_summary")`、`web_inspect(mode="ai_review"|"all")` 支持 `model`/`modelChain`（现代链 `Hydrogen XHigh -> Hydrogen High -> Carbon High`，视觉 `Carbon High`）；其中 **`web_fetch_page`/`web_inspect` 长任务传 `background=true` + 30～45s 轮询（`web_fetch_rich` 仅同步无 `background` 字段，长页拆 `page` 后台摘要 + 独立截图）**，核 `_meta.modelCall` 与 `cleanup`。`read_file` 原生直读图/音视频/大 PDF（`PyMuPDF` 切页与 `150 DPI` 瘦身）及 `file://` 排版验收详规见 `guidance/web-visual.md`。

---

## 三、MCP `sandbox`（v2.1.1 / Agent 1.20.10+）：`3m0s` 分界、`sandbox_launch`、`smart_search` 与 `sandbox_agent`

| 状态 / 错误 | 真实含义与处置 |
|---|---|
| `admission_timeout` | 命令未启动，内存/并发排队超时；查 `blockedBy` 按 `retryAfterMs` 最多重试 1 次，仍受阻则拆小或改后台，不绕 `run_command` 跑重命令（仅内存极度稀缺防卡死重要进度时作受控 fallback） |
| `execution_timeout` / `caller_deadline_exceeded` / `broker_backend_timeout` | 命令可能已执行；先核副作用、产物与进程清理，再调高 `timeout`、拆小或改 `sandbox_launch`，不盲重发 |
| 宿主 `timed out after 3m0s` | 反重力 `call_mcp_tool` 默认 **`180s`** 同步 RPC 硬上限（传 `timeout=0` 仍会被掐断）；查清无残留后改用 `sandbox_launch` |
| `commandStarted=false` | 路径或参数越界等调用侧问题，修正后重试，不绕 Sandbox |

- **`sandbox_exec` vs `sandbox_launch`**：`sandbox_exec` 无 `background`，默认 `30s`，同步传 `timeout <= 120000`（不传 `0` 或 `>=180000`）；预估 `>90～120s` 的长任务直接用 **`sandbox_launch`**（仅传 `command`，启动/`status`/`kill`/`clean` 全程带同一 `ownerId`，`status` 的 `waitSeconds` 守 `30～45` 绝不填 `>=60`）。
- **内存与数值库**：`sandbox_exec` 的 `code` 与 `command` 互斥、`language="node"` 为 ESM；默认 `maxMemoryMB=256`，编译/浏览器/科学计算/`git fetch`/`push` 调至 `1024～4096`；Windows Job Object 跑 `numpy/scipy/sklearn/torch` 设 `OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1` 防虚拟地址提交触发 `💀 memory`。
- **`smart_search`**：必传 `searchPath`；`exact`（`<0.5s` 首选）｜`fuzzy`｜`smart`（语义，`background=true`）。
- **`sandbox_codex` / `sandbox_council` / `sandbox_agent`**：`sandbox_codex` 仅主代理可调（`background=true` + `action="check"` + `waitSeconds=45`）；`sandbox_council` 只议不改，托管产物清前先 `gcMode="dryRun"`；`sandbox_agent` 必传真实外层 `callerHost` + `callerConversationId`（`params` 内同时传不一致值会被拒防跨对话串台）。
- **`sandbox_agent`（1.20.10+）适用场景、三层实查、预算边界与异步事件唤醒**：
  - **何时使用与授权/预算红线**：日常辅助继续用宿主原生子代理和工具；当宿主生图额度受限或需多张本地参考图/特定分辨率比例（生图 fallback），或宿主主力模型配额紧张/需跨厂商并行对照与预算隔离（普通模型 fallback）时，评估使用 `sandbox_agent`。**额度不足只触发评估、不等于自动新增付费或外传授权**——动用前核清素材可外发范围、允许供应商、根预算与累计限额；遇结果或扣费未明先沿原回执、执行与预算查清，绝不静默切走付费通道或换供应商重投。
  - **三层能力实查（不写死上限、不跨机假定）**：① 调 `server.info` 查本机服务端版本、已装方法与 `terminalEvents` 配置（各机未升级前不假定具备 `1.20.10+` 能力）；② 核当前调用端实际可用方法/字段（可用 `server.describeMethod` 查任意方法字段与示例）；③ 按具体 `profileId + modelId`（必要时 `routeId`）调 `models.get` 核实真实 `imageGeneration`（多参考图硬上限、分项限制、比例/分辨率支持组合与来源，**以实返为准不写死张数，也不擅自把必需多参考图硬减成单图**）；查历史总限额用 `budgets.listLimits`（CLI：`budget limits` / `profile edit <id> --clear-quota-limit` 保留原账本解绑旧锁）。
  - **多参考图精确传参**：每张本地图分别调 `conversations.references.prepare(kind="file", source="<本地绝对路径>")`，按原顺序写入 `runs.startInteractive` / `runs.start` 的 `input.references: [{ referenceId: 返回的 reference.referenceId }, ...]`，不手抄引用 ID。
  - **异步 run 终态定向事件唤醒（免盲挂定时器）**：`emitterConfigured=true` 仅说明服务端已配发射器，须同时确认本机事件能力、交流核心事件入口可用且定向过滤已核才依赖通知——先调 `communication_events(action="subscribe", alias="<短别名>", provider="local_event", source={topic_pattern:"sandbox.run.<批号>", allowed_emitters:["antigravity:sandbox-agent-core"]}, match={conditions:[{field:"callerHost",op:"eq",value:"<宿主>"},{field:"callerConversationId",op:"eq",value:"<当前对话ID>"}]})`（Rust 核心 `field` 以 `payload` 为根勿加 `payload.` 前缀），发 run 时 `params` 附 `onTerminalEvent: { enabled: true, topic: "sandbox.run.<批号>" }`；事件仅为脱敏提醒，**实际结果与费用仍查原回执，等待批准不当作完成**，收齐后及时 `unsubscribe`（私有发射器配置留仓外 `<SANDBOX_AGENT_HOME>/event-hooks.json`）。
  - **内部工具提效**：`write_file` 新建尚不存在的文件可省 `expectedVersion`（已有文件仍先读再改，撞已有文件报 `VERSION_CONFLICT`）；`run_command` 支持 `<= 256 KiB` `stdin` 传脚本且子进程默认设 `PYTHONIOENCODING=utf-8`（保持 `PYTHONUTF8=0` 避 Python 3.9 `.pth` 崩溃）。
- **Windows `run_command` 泄漏 DWM 句柄护栏（`antigravity-cli#1188` 实证）**：Windows 下 Antigravity 2.0 每次调内置 `run_command`（含 Turbo 模式）均经 `CreateDesktopW` 新建一次性临时桌面 `WinSta0\exebox-*`，导致 `dwm.exe` 永久泄漏 `+2` 个 `Composition` 句柄直至重启 DWM（本机实测 `4,969` 次精准泄漏 `+9,938` 句柄、拖窗口发粘；`sandbox_exec` 实测 `0` 泄漏）。**明确红线：`run_command` 仅在必须 fallback 或本机内存极度稀缺、防止被 `sandbox` 阻塞死重要进度时才用**；主代理与带 MCP 子代理（`self` 与 `research` 均实测直通 `sandbox` MCP）默认严走 `sandbox`；**因 2.0 内置无 `list_dir`/`grep`，无 MCP 的 `swarm`/`Hydrogen` 仅派已知路径读写/改码或单脚本收尾，勿派反复跑脚本调试或高频查目录的活**；派带 MCP 子代理（尤其 `Hydrogen` 主线或 `research`）时简报顺手点明「查目录/搜码/跑脚本走 `sandbox` MCP 勿调 `run_command`，仅禁 `sandbox_codex` 不禁 `sandbox_exec`」，防 `Hydrogen` 抄近路或把「禁 `sandbox_codex`」误读成禁止 `sandbox`。排障备忘：跑完超大波蜂群后若遇拖窗口发粘且 `dwm.exe` 句柄飙升，重启 `dwm.exe` 即可清零，免误查显卡驱动。
- **MCP `superswarm`（云端多号并行 / 力大砖飞，仅当前会话工具表实有该 MCP 时适用）**：
  - **积极鼓励用 vs 常识边界**：**凡是能靠多路并发或后台铺开「力大砖飞」提速、并行试错、多视角调研、批量多模态看图/读文档、多版建模或把长耗时独立任务放云端后台跑的活，都鼓励直接主动用 `superswarm`**（不要把自己框死在几个固定场景里）；仅守住常识红线：**几秒～一两分钟本机直解的随手查改/短脚本/高频交互与原定本端独立对抗审不绕远路**，指定外部付费 API 或精确预算隔离仍走 `sandbox_agent`，且**仅把可独立、已获准外发并在预算内的材料交云端（绝不把本地可读当可上传）**。
  - **两平台真实梯度：`dot`（顶尖智能）vs `gemini_web`（高并发力工）**（默认值均可配、速度与并发以当次实测与 `pool_status` 实返为准，不写死静态倍率或账号数）：
    - **`dot`（默认可配 `GPT-6.3 Astra` + `persistent`，支持模型 + 思考档位）**：免浏览器后台跑，**顶尖智能梯度**，主攻复杂建模、尖端数理逻辑、高难架构/代码工程与严密审校等超级复杂问题；**任务没那么复杂但池里有空位时也鼓励直接用**，不必白白空置；
    - **`gemini_web`（默认可配 `4_carbon` + `task`，仅模式 + 纯模型、无独立思考档位；支持 `4_carbon`/`4_neon`/`4_hydrogen`）**：**高并发力工军团、力大砖飞**（本身实力不差，但网页端无法调高思考档位，实际大致相当于中等思考强度，整体略次于满血 Astra 一档；支持自动早关页零窗口堆积），最适合横向多路铺开探索、批量看图/读文档、多方案试错与交叉复核；其中 `4_carbon`（默认旗舰，长尾与视觉细节最厚）、`4_neon`（较快均衡分析）、`4_hydrogen`（最快轻量批处理，长尾/边缘召回有波动）。
  - **6 工具流转与防坑边界**：① 派前先 `pool_status` 查各平台实返可选模型、实时软/硬余量与执行器健康度（`pool_status` 是可选项与余量，不代单次实核档位；`ingress_usable=true` 且入口 `status=unknown` 仅表示非 `unhealthy`，不代实跑健康）；② 用 `swarm_spawn` 单单（`prompt`）或批量（`workers` 最多 16 路）派发，支持 `attachments`/`workspace`/`notify_caller`/`idempotency_key`，派完不空等；③ 遇疑似卡顿先 `swarm_collect` 查原任务，确认真卡且仍支持续聊才原单 `swarm_send` 催交/追问，**未知结果绝不重派，也别把网页端自动早关页（浏览器 0 页）误当任务完成**；④ 完工用 `swarm_collect` 验校验和、沿 `next_artifact_cursor` 查齐多件分页产物并收交卷箱（`outbox/`），确认无误后 `swarm_release` 释槽（未知结果先核查不盲强清）；`pool_manage` 专司账号/配额/面板运维。详规、附件交卷箱与本机只读状态看板（`superswarm-core panel`）见 `mcps/superswarm-mcp/README.md`。

---

## 四、MCP `memory-store`、五端会话原文与 `stage_guard`

1. **记忆读写**：`memory_query` 的 `scope` 仅 `"workspace"`/`"global"`（不支持 `"all"`），初筛 `depth="summary"`；单条用 `memory_read(id, startLine, endLine)`（无 `depth`）。长期偏好/教训查重后写入，填 `workspace`/`conversationId`/`searchSummary`。
2. **本端与五端原文恢复（v1.28.1+）**：
   - 所有原文操作必传显式 `conversationId` 与 `conversationIds=[<目标ID>]`（不传 `auto`）。
   - **压缩后读本对话最近 3～5 轮纯净原文双入口**：① 首选 `sandbox_exec` 流式倒读 `brain/<id>/.system_generated/logs/transcript.jsonl` 压缩点前 3～5 轮 `USER_INPUT` + `PLANNER_RESPONSE`（兼容 `content`/`response`，遇 `truncated_fields` 定点补读同目录 `transcript_full.jsonl`）；② 或 `conversation_read_original(action="read_fast", dataChain="antigravity", conversationId=<ID>, conversationIds=[<ID>], lastRounds=3~5, prepareCache=false)`。**双入口均先剔除 `[COMMUNICATION_CORE ...]` 代理封套、`[schedule]` 唤醒、工具输出、thinking、Rules 注入与摘要；若首批全被代理/唤醒占满未见无封套原话，向上扩窗或沿源追查**。
   - **跨端原文（`antigravity|codex|windsurf|claude-code|dsh`）**：未知 ID 先 `list`（Devin 填 `windsurf`），搜词用 `search_all` + `read_hit`，读段用 `read_fast`/`prepare` → `read_ready`（2.0 子代理查 `transcript.jsonl` 勿依赖 `threadMode="children"`；活跃 2.0 勿调 `fetch(progressive=false)` 防 `source changed`）。
   - **原生日志 `USER_INPUT` 代理封套甄别**：反重力日志与跨端原文中，用户手输与 `communication-core` 代理信同标 `USER_INPUT`（含 `USER_EXPLICIT`），后者正文带 `[COMMUNICATION_CORE ... 来源类型：agent_message]` 封套。核实授权时必看正文无封套与前后问答，区分真实本人原件与代理转述。
3. **`record_manage` 与 `stage_guard`**：`record_manage` 仅主线维护（不用 `batch_update`/`batch_delete`），查询默认 `scope="workspace"` 必传 `workspace` 绝对路径（通用 `general` / 全范围 `global`）。`stage_guard` 全部操作必传 `conversationId`，顺序 `start(taskFiles, planFiles, stageId)` → 落盘真实证据 → `check`（纯文档/外部产物主证可传 `executionEvidenceRole="reference"`）。

---

## 五、规则位置与字节预算校验

- 全局常驻 `C:/Users/<USER>/.gemini/GEMINI.md`，工作区 `AGENTS.md`/`.agents/rules/*.md`，按需专题 `C:/Users/<USER>/.gemini/guidance/*.md`。
- **单规则硬上限 `24,000 bytes`**（超出按行截断；全局常驻总预算 `20,000 tokens`，且为避免电报黑话窒息，`GEMINI.md` 健康目标控在 **`10,000～16,000 bytes`**，测试硬门禁 `<= 18,000 bytes`）；兼顾 Devin 的共享根 `AGENTS.md <= 7,000 bytes`。改完实测字节数。
