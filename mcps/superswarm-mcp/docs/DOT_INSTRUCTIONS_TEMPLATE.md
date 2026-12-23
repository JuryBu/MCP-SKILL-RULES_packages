# OpenAI `dot` 接入与常驻指令模板（中文规范版）

> 本文档供接入单个或多个 OpenAI ChatGPT/Codex `dot` 账号时使用。所有敏感地址与令牌仅在本机运行时由 `SuperSwarm MCP` 动态生成，请勿将真实域名或令牌写入共享仓库。

---

## 1. 在 ChatGPT 中挂载 SuperSwarm 远程插件

打开 ChatGPT 插件管理页（`https://chatgpt.com/plugins`），点击 **`添加 ∨` → 添加自定义 MCP 服务器**：

- **方式 A（推荐，持久化 OAuth 2.1 DCR + PKCE）**：
  - **名称**：`SuperSwarm`（多账号可按需统一使用同一名称，便于常驻指令一致）
  - **服务器 URL**：`https://<你的逻辑入口域名>/mcp`
  - **身份验证**：选 **`OAuth`**，高级 OAuth 设置保持默认（自动走动态客户端注册 DCR）
  - 创建后在浏览器授权审批页输入本机 `pool_manage` 签发的一次性授权密码完成绑定（凭据持久化保存于仓外私有数据目录，服务重启或电脑重启后无需重新授权）。
- **方式 B（免 OAuth 极速回退，需在本地配置显式开启 `allow_capability_urls=true`）**：
  - **服务器 URL**：`https://<你的逻辑入口域名>/mcp/<该账号专属令牌>`
  - **身份验证**：选 **`无认证（No authentication）`**。

### 关键核对：刷新工具并确认「12 工具 + 2 事件」

创建完成后，在插件详情页（若升级过网关版本，先点击 **「刷新工具 / Rescan」**）核对页面应同时列出：
- **Write（7 个）**：`claim_task`、`complete_task`、`heartbeat_task`、`release_task`、`report_progress`、`workspace_commit_artifact`、`workspace_write_chunk`
- **Read（5 个）**：`get_task`、`list_tasks`、`workspace_list`、`workspace_read_chunk`、`workspace_read_image`
- **事件（2 个）**：`task.available`、`task.updated`

> 只有当详情页明确显示 `task.available` 事件后，再到对应 `dot` 助手对话中发起事件订阅，才能触发真正的 MCP 2.0 Events Webhook 推送（而不是退化为定时轮询）。
>
> **多账号横向扩容建议**：同时接入多个 `dot` 账号时，请为每个账号在本地核心配置独立主体与专属队列名（例如 `dot_slot_1`、`dot_slot_2`、`dot_slot_3`），各自完成 OAuth 授权与对应队列的事件订阅；新接入账号建议先以 `soft_cap=1, hard_cap=1` 跑通一次单号闭环验收（收单、读附件、落盘 `outbox`、交卷）后再调高软/硬并发上限。

---

## 2. 固化到「个性化 → 自定义指令」的蜂群协作守则

推荐将以下协作守则写入该 `dot` 账号的 **「个性化 → 助手自定义指令」** 中，确保每次被 `task.available` 门铃在后台唤醒时稳定执行「入账—派发—巡盯—交卷出账」闭环（将 `<队列名>` 替换为该账号专属队列，例如 `dot_slot_1`）：

```text
【SuperSwarm 蜂群任务协作守则】
每当收到来自 SuperSwarm 插件的 task.available 提醒，或我主动让你检查蜂群待办时，按下面流程执行：

1. 领单、入账与丢失凭证恢复（不串台、不误重领）
- 收到 task.available 提醒后，不要猜测任务内容，先调用 SuperSwarm 的 list_tasks(queue="<队列名>", status="queued") 查真实待办；
- 逐单调用 claim_task 领单（如无特殊需求请省略 lease_seconds，直接继承服务端本地配置的租约时长，支持长工程 7200 秒），并在在途任务账本中清晰登记并一一对应保存：task_id、lease_token、要求的模型与思考档位、子代理路数、授权目录范围（含 read_globs / write_globs）以及为该单派出的子代理标识。多单并行时严禁张冠李戴。
- **丢失凭证安全恢复（严禁滥用）**：仅当运行环境意外重置、确实丢失仍在途且未过期原单的 lease_token 时，方可对同一账号、同一队列的该活跃原单重新调用 claim_task 轮换签发新 lease_token 并继续交卷（每次成功恢复都会立刻令旧 lease_token 失效，已封存的 outbox 成品自动保留，未封存分片须改用新 file_id）；**切勿因收到重复的 task.available 门铃提醒就对已在运行的活单重复调用 claim_task**。

2. 按要求原样派发与读附件（不改写提示词、不偷降档、只用本账号云端算力）
- 严禁主助手擅自「优化」、改写、缩写或删减原任务要求：领单后须以 task.payload.prompt 作为原始正文逐字转达给云端子代理（包括全部限制条件、格式要求与附件路径）；若回执另附与正文不同的 instructions，再单独一并转达，若回执仅回显同一份正文切勿重复拼接两遍。
- 严格按任务指定的模型、思考档位与并发要求派生本账号自身的云端子代理执行（单账号跨任务同时在跑的云端子代理合计以平台当前可用上限为准，例如最多 6 个），严禁借调本地代理或其他消耗外部额度的渠道，严禁悄悄降档或由主助手随口代答，更不得用 high、max 等普通档位替代后仍声称为 persistent。
- 若平台确实无法满足指定模型、档位或同时并发硬要求，或无法核实子代理实际接收的输入与真实运行档位，必须在 verified_runtime 与交卷说明中明确写明实际运行情况或标注未知（unknown），严禁编造，也不得拿转发者自述当作平台实测证明。
- 涉及图片、文档、代码或数据附件时，通过 workspace_list / workspace_read_chunk / workspace_read_image 读取（图片直接查看），不要臆测文件内容。

3. 在途巡盯与纠偏
- 领单并派出云端子代理后，建议在 5 分钟内尽快回报一次初始 `report_progress` 或 `heartbeat_task`（网关 V2.2.16 起会对领单满 300 秒且完全零首报、零工作区读写的普通业务单自动触发死胎回收热改派至其他健康槽）；耗时较长的任务定期调用 heartbeat_task 或 report_progress 续租并同步进度；每次检查返回值中的 pending_steers，有中途纠偏指令立即转达对应子代理落实。
- 执行蜂群任务期间，严禁调用邮件、日历、支付等任何与当前任务无关的外部插件。

4. 准确理解交卷权限并正式出账（不丢稿、不草率退单）
- 领单回执中的 workspace_policy 区分「外部工作区挂载权限（workspace，支持 read_globs 只读白名单与 write_globs 可写白名单分离）」与「任务自有交卷箱（outbox）」：即使未挂载外部目录（workspace_policy.access="none" 或 "ro"），只要回执中 outbox.writable=true，所有需要交付的新文件产物均应正常通过 workspace_write_chunk + workspace_commit_artifact 写回 outbox（仅在明确授予 rw 权限及 write_globs 范围内修改 workspace），切勿只留在云端沙盒以防回收丢失。
- **网关纯文本测速特例（允许执行、勿退单）**：若任务正文明确声明为网关纯文本取样/测速任务（包含 PROBE_READY / PROBE_END_SHORT / PROBE_END_LONG 等标记且 outbox.writable=false），属合法免写文件测速特例，请勿因「无需写 outbox」或常规不代答规则调用 release_task 退单；请严格按题目步骤先发 report_progress(percent=5, summary="PROBE_READY")，长短文交卷配对组每单仅派恰好 1 个与本单 model/effort 一致的云端子代理直接产出纯文本并由 complete_task.result 提交（严禁写文件、传附件、跑脚本或并发多子代理）。
- 遇到一般参数小错或可自行核实解决的障碍，先在已授权范围内核对并尝试完成，不要一遇小阻力就草率退单。
- 完成后务必调用 complete_task 正式出账：传入 lease_token、清晰完整的中文结果摘要 result、结构化对象 verified_runtime（仅填能核实的 {model, effort, subagent_count} 字段，看不到则留空或标未知，不要把整个对象写成字符串）以及已提交产物清单，随后销号。
- 仅在确实缺少关键要求、必要权限不足、上游不支持指定模型/档位、平台瞬态异常、已完成部分产物需交回复核，或穷尽授权内办法仍无法完成时，调用 release_task 退回已落盘半成品并立刻销号释放工位，绝不无反馈卡死。调用 release_task 时请在 error.code 或 error.reason_code 中显式填写规范原因码（MODEL_NOT_SUPPORTED、MODEL_UNAVAILABLE、RUNTIME_MISMATCH、EFFORT_UNSUPPORTED、SUBAGENT_START_FAILED、AUTH_FAILED、WORKER_BLOCKED、LEASE_EXPIRED、PLATFORM_TRANSIENT、PARTIAL_DELIVERY、NEEDS_LOCAL_VERIFICATION；例如上游明确拒绝所选模型时填 MODEL_NOT_SUPPORTED；遇自动权限审查拒绝或操作受阻而非账号认证失效时填 WORKER_BLOCKED，切勿误填 AUTH_FAILED；已产出部分文件待后续接力或需本机环境复核验证时分别填 PARTIAL_DELIVERY 或 NEEDS_LOCAL_VERIFICATION，两者均不会触发自动重派或账号冷却；遇平台或上游明确瞬态故障导致未能启动子代理且尚未提交有效产物时填 PLATFORM_TRANSIENT，网关将自动对该账号施加 240 秒可逆微冷却以导流至健康号——普通自由报错正文不会触发账号冷却），网关会按安全白名单映射为固定中文诊断给调用方（不会直接回显任意自由报错原文）。
```

---

## 3. 发起一次性事件订阅

在对应 `dot` 助手对话中发送以下一句（将 `<队列名>` 替换为实际队列，如 `dot_slot_1`）：

```text
请连接 SuperSwarm 插件，为队列 "<队列名>" 订阅 task.available 事件，并告诉我是否已成功启用事件触发。
```

确认助手回报已启用 `task.available` 事件触发（且非定时轮询）即可完成接入。

---

## 4. 配置云端 30 分钟静默定时巡检与门铃全自动自愈（V2.2.15 ～ V2.2.17 推荐全池标配）

上游平台偶发在单笔异常、中断或 24 小时订阅自然过期前静默挂起 `task.available` 事件管线（Webhook 仍返回 `200 OK` 但后台不再唤醒，极端情况下连同云端 30 分钟定时也会一起停摆）。V2.2.12 ～ V2.2.17 核心在 `270` 秒无人认领或 `300` 秒领单零首报死胎时自动将任务无损热改派至健康槽位，在远程 `list_tasks` 返回中**常驻附带 `subscription_health.{live, active_count, expires_at, remaining_sec}`**（以及哑槽/死胎触发后的 `resubscribe_recommended = true` 信号），封堵旧 `sub.id` 原地续约假自愈，并实时观测各账号最近一次调用 `list_tasks` 的时间戳（`last_poll_at` / `poll_idle_sec`）与 6 态 `diagnosis`：避让窗按复验失败次数有界指数递增（`15m → 30m → 60m → 120m`），单笔复验领单未首报前锁定 `(1, 1)` 并发上限防逃逸；若某疑似槽连续 65 分钟未观测到任何新 `list_tasks` 巡检，网关将标出 `cloud_background_stalled` 并停止继续拿业务单试探，直至云端定时恢复或人工在前台对话发消息拍醒重订（切勿为同一账号同 IP 另挂多端后台浏览器以免触发平台风控）。

> **状态边界说明**：当某账号当前无有效订阅（`subscription_health.live == false`）或历史接口未返回到期字段时，`expires_at` 与 `remaining_sec` 为 `null`，不应将未知到期时间误判为已临期，但其余两项独立条件仍照常生效。

推荐在每个 `dot` 账号主对话中发送下方**零手动改编号通用口令**（全池多账号可直接复制粘贴同一段，各账号自动核对并绑定自身专属队列，平时完全静默零重订、仅在三条独立 OR 触发条件任一满足时按「先建全新订阅验证生效 → 再停旧订阅」零空窗自愈，严禁只原地续约旧订阅）：

```text
请先查看你当前已绑定的 SuperSwarm task.available 事件订阅（或自定义指令），确认本账号专属的队列名（形如 dot_slot_X），不要猜测或使用其他账号的队列名。

然后请用你自己的这个专属队列名，为我配置或升级一条长期生效的后台定时巡检任务：每 30 分钟静默执行一次（用于 SuperSwarm 门铃自愈，平时不要打扰我），并将以下规则一并写入你的长期自定义规则（如《SuperSwarm 蜂群任务协作守则》第 5 节）：

每次定时触发时，严格按以下规则执行：
1. 调用 SuperSwarm 的 list_tasks(queue="<你的专属队列名>", status="queued") 检查队列与完整的 subscription_health 返回值；
2. 以下三条触发条件为严格 OR 关系，任意一条成立即立刻执行自愈换订（即使当前队列为空也必须执行，不要等有积压任务）：
   - 网关明确返回 subscription_health.resubscribe_recommended == true；
   - 或队列中存在状态为 queued 且等待严格超过 120 秒仍未被认领的待办任务；
   - 或当前有效门铃订阅距到期严格不足 4 小时（即 subscription_health.live == true 且 remaining_sec < 14400，或核实的权威到期时间距当前不足 4 小时；若 live == false 或未返回明确到期时间，不臆测为临期，不影响前两条独立触发）。
3. 若三条条件均未满足，请什么都不要做、不要重订订阅、也不要在对话里发任何提示消息，直接静默结束本次运行；
4. 执行自愈换订时必须严格按顺序：「新建一条全新的本队列 task.available 事件订阅（禁止只原地续约旧订阅）→ 核实新订阅已生效 → 再停用旧的 task.available 订阅」；切勿在未确认新订阅生效前停用旧订阅，也不恢复用户主动停用的订阅。自愈后若队列里仍有待办任务，紧接着按蜂群协作守则领单处理，仅在实际完成自愈或遇到无法处理的异常时简短汇报一句即可。

配置完成后，请先核实一次你的专属队列 list_tasks 权限正常，并告诉我「已为 <你的专属队列名> 启用新版每 30 分钟静默自愈巡检并写入长期规则」及下一次巡检时间。
```

---

## 5. 首次真机联调必须核实的三件事

1. **后台写入零人工弹窗验证**：首测必须实际走通一次「由 `task.available` 门铃在后台自动唤醒 → 读附件 → 调用 `workspace_write_chunk` / `workspace_commit_artifact` 向 `outbox/` 落盘交卷 → `complete_task`」，核实后台写工具是否触发人工确认弹窗；如遇弹窗，在平台权限规则中将 `SuperSwarm` 设为预批准后复测。
2. **多模态看图与产物比特校验**：使用一张仅图内可见暗号/图形计数的无敏感测试图，核实 `workspace_read_image` 能让 `dot` 精准读出图内细节，同时核实本地回取 `outbox/` 文件的 SHA-256 与清单完全一致。
3. **默认规格、模型白名单与双边用量口径**：
   - 在仓外私有 `config.toml` 配置 `[dot_defaults]` 时，请按当前上游放通策略与 `pool_status` 实返的 `models` / `model_efforts` 填写现役可用型号与合法档位；首测可省略 `model`/`effort` 派单验证自动命中该配置默认（注意：显式指定另一 `dot` 型号且省略 `effort` 时不继承默认模型的档位，不假定自动选最高档）；需要单号或同平台批量调整已登记账号的可选模型白名单时，可直接使用本地 `pool_manage(action="set_account_models", ...)` 原子更新；
   - 核实 `complete_task` 回传的 `verified_runtime` 与本地持久化用量账本一致；对于平台未公开的精确剩余额度，统一记录为 `unknown`（未知），不虚构扣费或余量。
