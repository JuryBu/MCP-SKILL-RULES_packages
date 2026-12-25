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

1. **网关与本地门面拓扑**：`exa`、`memory-store`、`sandbox`、`sequential-thinking`、`web-fetcher`（及已装机器上的 `superswarm`）经本机 HTTP 网关 `http://127.0.0.1:14588/<endpoint>/mcp` 或独立 `stdio` 接入；`communication-core` 经本地 stdio 门面（原生 `comm-core.exe facade` + `COMMUNICATION_CORE_FACADE_REGISTRY`）接入（均配于 `C:/Users/<USER>/.gemini/config/mcp_config.json`）。
2. **Lazy Loading 与防嵌套参数 `null` 退化**：首调 MCP 工具或传非默认参数前，先 `read_file` 查 `C:/Users/<USER>/.gemini/antigravity/mcp/<serverName>/<toolName>.json` 核字段枚举（`ServerName` 不进 `Arguments`；未用可选字段省略，仅 Schema 标 `type:"null"` 时可传 `null`）。传嵌套对象（如 `caller`/`origin`/`target`）伴多行长文时，单次内联控 `<= 1,000` 字（`<= 2.5 KB`）且避免同拍混发多笔同类调用，防宿主流式解析退化为 `null` 触发 `invalid_input`（长件写盘传路径，遇退化拆拍缩文后复用原 `dedupe_key` 重试）。
3. **重启抢跑掉 MCP 静置自愈（Antigravity 2.0 实证）**：更新或重启瞬间若定时对话 `2～3s` 内抢跑撞上 MCP 未连完空窗，会缺 `<mcp_servers>`（报 `unknown tool: "call_mcp_tool"`）并被高频唤醒的 Prompt Cache 黏住。确认底层服务正常后，**勿重启软件——静置 `6～7` 分钟让缓存自然过期再发消息即可自动挂回**（仅限既有配置空窗；改 `mcp_config.json` 新增/切换仍须重开或用正规单服务刷新入口）。
4. **宿主 `call_mcp_tool` `10 KiB` 自动落盘（非故障）**：返回超 `10,240 B` 会无损落盘 `brain/<id>/.system_generated/steps/<n>/output.txt`。策略：① 源头尽量控 `< 9 KB`（大结果写 `scratch/*.json`，查询传 `summary`/`compact`）；② 落盘后 `<= 45 KiB`（`46,080 B`）用 `read_file` 1 次读全，更大按 `ByteOffset=0/46080/...` 同轮并发拉齐或交子代理，不误判截断重跑也不串行翻页。
5. **显式身份与后台短轮询**：共享网关无隐式当前对话——对话工具必传显式 `conversationId`；持久资源（`sandbox_session`/`sandbox_launch`/`web_interact`/`sandbox_council` 等）全程传同一显式 `ownerId`。后台任务持原 `taskId` 用 `waitSeconds=30～45` 短轮询（不传 `>= 60s`；通用查/取消用 `memory-store` 的 `background_task_status`/`background_task_cancel`）。
6. **Windows PowerShell 5.1 与 Python 3.9 四大避坑**：
   - **中文管道乱码与引号吞噬**：PS 5.1 避免单行 `python -c`/`node -e` 多层嵌引号或裸写 `$`；管道向 `python -` 传中文前先设 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`，或直接传 `sandbox_exec(language="python", code=...)` / 写 `scratch/*.py`；
   - **Python 3.9 `.pth` 崩坏**：若本机 `site-packages` 含 GBK `.pth`，传 `-X utf8` 或 `PYTHONUTF8=1` 会直接 `UnicodeDecodeError` 崩溃！纯标准库用 `python -S`，需三方库保 `PYTHONUTF8=0` 且代码中用 `sys.stdout.reconfigure(encoding='utf-8')` 和 `open(..., encoding='utf-8')`；
   - **Python 3.9 `f-string`**：`{...}` 内不能出现反斜杠 `\`，先抽成变量再插值；
   - **Windows 保留设备名**：遍历大目录遇遗留 `nul`/`con` 文件名会报 `mount '\\.\nul'`，遍历必跳过保留名并用 `os.scandir` 控深。

---

## 二、子代理、`swarm` 覆盖、`agentapi`、`schedule` 与 `512k` 压缩

- **覆写内置保守偏置**：全局规则已覆写内置 `<subagents>`/`swarm` 的保守与免推限制（Git 推送统一按 `guidance/maintenance-upgrades.md`）。
- **三档模型红线**：极端复杂用 `gemini-4-carbon-high`（**本机扣主力额度的高精锐，与第三节云端 `superswarm` 随便发的 `carbon`/`neon`/`helium` 不是一回事**），日常主力与常规双审用 `gemini-4-neon-xhigh`（配额吃紧降 `gemini-4-neon-high`），先遣探路与降权兜底用 `gemini-helium-xhigh`（`<20%` 降 `gemini-helium-high`）；不用 `low`/`medium` 及常规 `flash`/`flash_lite`；严守**本机单层协作**（本机子代理不派生孙代理/蜂群、不调 `sandbox_codex`，**派发 Prompt 必重申，收证核验即 `kill`；严禁把此禁派句抄进发往云端 `dot`/`Gemini task` 的提示词**）。

| 维度 | 原生 `invoke_subagent` | 原生 `swarm` |
|---|---|---|
| **模型与思考档** | 枚举 `inherit/flash_lite/flash/pro`；传 `Model="inherit"` 继承主线高思考档 | Worker 可指定 `gemini-4-carbon-high` / `gemini-4-neon-xhigh` / `gemini-helium-xhigh`（`action="models", all=true` 查配额）；注：主对话 `action="model"` 跨轮不持久，保留桌面手选不来回切模 |
| **可用工具箱** | `self`（读写+MCP）与 `research`（只读+MCP，同样直通 `sandbox`/`memory-store`）均带 `call_mcp_tool`；派发简报点明「走 `sandbox` 勿调 `run_command`，仅禁 `sandbox_codex` 不禁 `sandbox_exec`」；`browser` 专职内置可视化交互（给精确终止条件） | Worker **默认无 MCP** 且无 `list_dir`/`grep`，仅内置文件读写/`run_command` 与看板（DWM 护栏见第三节：仅派已知路径读写/单脚本，高频查目录或反复调试一律交带 MCP 的 `self`/`research`） |
| **巡检与回收** | `manage_subagents(Action="list")` + 查 `brain/<subId>/.system_generated/logs/transcript.jsonl`；用完 `kill` | 同上 + `read_board(since=...)`；核验完 `swarm(action="kill", name=...)` |

- **生图子代理（Nano Banana）**：`invoke_subagent(TypeName="image-generator", Role=..., Prompt=...)`，精确文字加引号、参考图写本地路径，原尺寸直存 `brain/<id>/`。
- **同端辅助对话 `agentapi`**：位于 `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe agentapi`（包装 `~/.gemini/antigravity/bin/agentapi.bat`）。从存活的 `~/.gemini/antigravity/daemon/hub_*.json` 取 `httpPort`/`csrfToken` 注入 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`（建新会话另从 `~/.gemini/config/projects/*.json` 匹配注入 `ANTIGRAVITY_PROJECT_ID`）；支持 `get-conversation-metadata`、`send-message`、`new-conversation`（未经要求不乱开可见新对话）。
- **`schedule` 双模式与 `512k/5m0s` 自动压缩**：
  - 短巡检 Timer：主线自留活做空且仍在等子代理时挂 `schedule(DurationSeconds=120～180, TimerCondition="any", Prompt="...")`；
  - 防断 Cron：复杂长工程第 1 拍挂 `schedule(CronExpression="*/8 * * * *", Prompt="...")`（`ExactTiming=false`/`IsDaemon=false`），`manage_task(list)` 记 `TaskId`；异常恢复先核原 `TaskId` 防 `list` 漏显叠挂；完工/待操作/真阻塞/明确暂停前**对应防断定时**必 `kill` 读回（不误杀无关既定纯后台定时）；调 `schedule` 同拍附简述，不下拍空响应防 `ERROR_MESSAGE`；
  - 跨重启常驻定时分工（Antigravity 2.0 实证）：内置 `schedule` 随服务端重启清零（含 `IsDaemon=true`），仅用于当次任务临时防断；需跨重启长期存活的定期任务改用交流核心 `communication_events(provider="timer", source={kind:"cron", expr:"..."}, delivery_policy="when_idle", misfire_policy="coalesce_once")`（省 `targets` 默认本机 `caller`，严校 `kind`：`cron.expr`/`once.at|delay_sec`/`interval.interval_sec|every_sec`，`source.cron` 直拒；任务续接自提醒在 `source` 显式加 `cancel_pending_on_unsubscribe: true` 并核回执，详规见 `communication-bridges.md`）；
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
  - **异步 run 终态定向事件唤醒（免盲挂定时器）**：`emitterConfigured=true` 仅说明服务端已配发射器，须同时确认本机事件能力、交流核心事件入口可用且定向过滤已核才依赖通知——先调 `communication_events(action="subscribe", alias="<短别名>", provider="local_event", source={topic_pattern:"sandbox.run.<批号>", allowed_emitters:["antigravity:sandbox-agent-core"]}, match={conditions:[{field:"callerHost",op:"eq",value:"<宿主>"},{field:"callerConversationId",op:"eq",value:"<当前对话ID>"}]})`（`field` 兼容裸键与 `payload.*`，单次放 `source.max_triggers: 1` 兼容新老 Schema；新 Schema 可 `test_match` 试匹配），发 run 时 `params` 附 `onTerminalEvent: { enabled: true, topic: "sandbox.run.<批号>" }`；事件仅为脱敏提醒，**实际结果与费用仍查原回执，等待批准不当作完成**，收齐后及时 `unsubscribe`（私有发射器配置留仓外 `<SANDBOX_AGENT_HOME>/event-hooks.json`）。
  - **内部工具提效**：`write_file` 新建尚不存在的文件可省 `expectedVersion`（已有文件仍先读再改，撞已有文件报 `VERSION_CONFLICT`）；`run_command` 支持 `<= 256 KiB` `stdin` 传脚本且子进程默认设 `PYTHONIOENCODING=utf-8`（保持 `PYTHONUTF8=0` 避 Python 3.9 `.pth` 崩溃）。
- **Windows `run_command` 漏 DWM 句柄护栏（`antigravity-cli#1188` 实证）**：Windows 下 Antigravity 2.0 每次调内置 `run_command`（含 Turbo）均经 `CreateDesktopW` 建临时桌面致 `dwm.exe` 永久漏 `+2` 个 `Composition` 句柄（`sandbox_exec` 0 泄漏）。**红线：`run_command` 仅必须 fallback 或内存极紧防被 `sandbox` 卡死重要进度时才用**；主代理与带 MCP 子代理（`self`/`research` 均直通 `sandbox`）严走 `sandbox`；无 MCP `swarm`/`Helium` 仅派已知路径读写/改码或单脚本，勿派高频查目录/反复调试；派带 MCP 子代理（尤其 `Helium`/`research`）简报点明「走 `sandbox` 勿调 `run_command`，仅禁 `sandbox_codex` 不禁 `sandbox_exec`」。遇拖窗口发粘且 DWM 句柄飙升重启 `dwm.exe` 即可清零。
- **MCP `superswarm`（云端多号并行 / 力大砖飞，仅当前会话工具表实有该 MCP 时适用）**：
  - **独立云池、并排叠加与最小反例异步查漏**：跑**独立闲置云端号池、不耗本端主力额度**（按池与 `pool_status` 核用量，不称全局零成本），与本地子代理**并排叠加、互不阻塞**（禁改配置 ≠ 禁用现役，别只查池/写计划/等点名）。实机环境、私密材料、切换拍板及几秒秒解/明定本端独审留本机（不硬凑伪活，也不把调用次数当指标或把「等云端」设为每轮放行条件；成批可拆仍并行，外部付费 API 走 `sandbox_agent`）；**涉私有/本机运维工程切忌整项一刀切禁云端——首次暴露新疑点时，优先用虚构时序或伪码抽出获准外发的最小反例（脱敏不自动放行整份脚本或工作区），异步叠云端抓异构盲点**（如把「慢检查开始未超时、返回已过期；终态目录为空能否证明从未写过」交给 Astra 查时序、Carbon 多路分查迟到/任务插入/清理掩证，本机照常推进，回包经本机复核进本轮或后续回归，仅实质影响本次安全时停对应动作）。双边各有增益就 `dot+gemini_web` 混编，单路先 `dot` 次 `gemini_web`；收回真用，遇阻留最小脱敏证报维护线。
  - **双平台梯度、同名分账与 Carbon 双能力**（不写死号数/倍率，以实测与 `pool_status` 为准；批量力工显式传 `provider="gemini_web"` 避 `auto` 落 `dot`）：
    - **`dot`（动态型号/档位，以 `pool_status` 为准）**：**日常省略 `model`/`effort` 走当前配置默认（不假定自动选最高档）；显式填写须同时核 `providers.dot.models` 与 `model_efforts[模型]`，不拿顶层总 `efforts` 兜选或手填列表外旧型号/档位**；后台无窗，**顶尖智能**，主攻复杂建模、数理、高难工程与体系化并行严审，常规活有收益有空位也用；
    - **`gemini_web`（仅 `task` 模式，规范目录 `carbon`/`helium`/`neon`，兼容旧入参 `4_carbon`/`4_neon`，`4_hydrogen`/`hydrogen` 已下线拒 `MODEL_UNAVAILABLE` 改用 `helium`）**：**与本机高精锐 `gemini-4-carbon-high` 分账，跑闲置池随便发**（早关页防堆窗；**`mode="chat"` 已全面封禁【误传或配置 `[gemini_defaults].mode="chat"` 均拒 `MODE_UNSUPPORTED_FOR_PROVIDER`】，业务派单全面锁定 `mode="task"` 且无思考档禁传 `effort`【拒 `EFFORT_UNSUPPORTED_FOR_PROVIDER`，`pool_status` 仅披露 `modes=["task"]` 与 `mode_efforts={"task":[]}`】**）：① 疑点/盲点**随便多撒几路探宝**；② `task` 单对话可在云端内自主派多路云端子代理（**不解本机禁派红线，严禁把本机禁派抄进云端 `dot`/`Gemini task` 提示词**；`prompt` 放权或 `subagent_count=1..10`【省 `auto`≤10、占 1 席，建议与实开分开记；`>10` 拒】，多单用 `workers`）；`carbon` 旗舰、`neon` 均衡、`helium` 轻快。
  - **6 工具流转与防踩坑**：① 派前 `pool_status` 查余量、可用 `models`/`model_efforts` 与健康度（`ingress_usable=true` 且 `status=unknown` 仅非 `unhealthy` 可派）；② `swarm_spawn` 单单（`prompt`）或批量（`workers<=16`），支持 `attachments`/`workspace`/`notify_caller`/`idempotency_key`（**`gemini_web` 看图须放 `attachments`【单单建议 `<=10` 张，超量网页易静默丢件】，网页 MCP 桥接会剥离 `workspace_read_image` 像素；动态读工作区图片用 `dot`**），派完不空等；③ **V2.2.3 进度/续聊**：多单巡检优先 **`swarm_collect(view="compact")`** 或无参 **`swarm_collect({})`**（13 列活跃列表含 `slot_alias`；`task_ids<=16` 局部容错分返 `not_found_ids`/`not_found_indices`/`invalid_indices`/`duplicate_indices`，`enum_columns` 按 `dictionary` 零基查表解码；`compact` 默认不验，详情视图 `summary/tail/full` 省略 `verify_checksums` 默认严校 `outbox`、可变工作区改件逐件标 `checksum_status="changed"` 不阻断读取【`true` 全严校/`false` 不验】；任务翻页 `next_cursor→cursor` 与产物翻页 `next_artifact_cursor→artifact_cursor` 不混用）；遇卡顿先 `collect` 核原单再原单 **`swarm_send(delivery_mode="auto")`**（`delivery_mode` 仅限已领单 `claimed_by_model` 的 `gemini_web`，`dot` 传 `reopen_page` 直拒；`auto` 下**原页未关或空闲 `<=300s`** 走 `pending_steers`，**仅原页已关且空闲 `>300s`** 才重开原页，核 `delivery_route`/`idle_sec`；**未知不重派，早关页非完工**）；④ 正常 `completed` 自动释槽，仅取消运行单（显式 `cancel_running=true`）或核清后强清异常占坑（显式 `force_reconcile=true`）才调 `swarm_release`；`pool_manage` 管账号/配额/面板，详规见 `mcps/superswarm-mcp/README.md`。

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
