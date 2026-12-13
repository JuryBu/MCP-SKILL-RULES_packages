# MCP Sandbox v1.20.11

任务列表读取大量小登记文件时，每批64份使用原生直接读取，批间继续让出事件循环；避免逐文件异步调度带来的冷查询延迟，不新建缓存或索引。

列表的目录枚举与旧登记回退也采用原生读取，避免等待共享异步文件队列；批间让出保持。

启动后的任务恢复扫描同样按原批次使用原生读取，避免文件句柄的多段异步调用拖住首次查询；内容与历史全零记录时间戳仍从同一打开句柄读取，保留严格校验、批间让出和关闭句柄。

已结束任务的列表和状态查询使用保存的结束时刻显示耗时，之后再次查询保持相同数值；旧记录缺少可靠结束时刻时显示「结束时间未知」，运行中的任务继续显示累计时间。该显示修正不回填历史登记，也不额外读取完成标记。

任务列表按每批最多64个登记文件读取，批间让出事件循环，保持原归属筛选、历史兼容和待写记录，写回前核对原快照以保留并发清理或更新。日志严格识别UTF-8和带编码标记的UTF-16；旧GB18030日志可读回中文，并明确标注编码为推测。末尾未写齐的UTF-8字符保留完整前缀并提示，显示时移除终端颜色等控制序列，原始字节保持。未知或非文本字节显示提示及十六进制预览；从文件中部截取的UTF-16尾部仍可能需要直接查原件。

本版任务列表先筛选调用方可见的任务，再查询进程状态；短任务先完成时按本次任务的完成标记返回真实退出结果，进程身份暂时查不到时保留原任务供继续查询。CLI显式请求等待支持125000毫秒，启动等待仍为独立的120000毫秒上限。

本版修复旧版Python执行长中文代码行时的错误编码报告：临时Python脚本缺少编码声明时加入UTF-8 BOM（文件开头的编码标记），保留已有声明、正文和原行号，无需调用方手工转义中文。未升级或修改系统Python及环境变量。相关行为见[CPython问题82936](https://github.com/python/cpython/issues/82936)和[Python编码声明说明](https://docs.python.org/3.9/reference/lexical_analysis.html#encoding-declarations)。

本版整理 Agent 人用 CLI 的首用、模型、工作区与用量显示，补齐原命令行内高清动画和中文输入；上下文按语义末段增量更新，原文查回及有用命中反馈参与后续压缩，主体模型维护实体 Task/Plan。人工交互按实际使用计量，自动调用继续要求明确预算。原回执、未知结果和费用沿原命令保留。

> Grok / ProGrok 支持仅包含客户端桥接代码；本包不提供代理服务、账号、API Key，也不会自动安装、启动或修补接收方的 ProGrok。任何 `yolo` / 自动批准模式都属于高权限执行选项，通用安装不要默认启用。

代码执行与外部模型会话 MCP Server，提供受控进程执行、资源管理、代码搜索和独立的 Sandbox Agent Server。

## 功能

代码与进程：

| 工具 | 功能 |
|------|------|
| `sandbox_exec` | 执行代码片段或系统命令，支持硬超时、内存限制、GPU、自适应输出、重复输出折叠 |
| `sandbox_session` | 持久 REPL 会话，变量状态跨调用保持 |
| `sandbox_batch` | 一次调用并行执行多个任务 |
| `sandbox_status` | 查看系统状态、可用环境、GPU/CUDA 信息 |
| `sandbox_launch` | 长任务脱离执行（模型训练等），进程独立于 MCP，磁盘持久化 |

模型与搜索：

| 工具 | 功能 |
|------|------|
| `sandbox_codex` | Codex CLI 专用调用，后台模式不阻塞，自动报告检查，支持 gpt-5.5/exec review |
| `smart_search` | 三模式代码搜索（exact/fuzzy/smart），smart 支持 `modelChain=auto|grok|antigravity|codex|claude-code|cc` 链路选择，兼容 `chain` |
| `sandbox_council` | 多模型审议工具，主持模型控制轮次和有限工具调用，Markdown/JSON 副本落盘 |
| `sandbox_agent` | 外部 API 模型会话，与人工 CLI 共用控制、存储、工具循环和费用账本 |
| `sandbox_grok` | 选择已有 Progrok 配置，通过同一 Agent Server 使用 Grok |

## Sandbox Agent 与外部模型

普通辅助工作继续使用宿主原有子代理和工具；用户明确指定外部模型，或任务确需该模型时，使用 `sandbox_agent`、`sandbox_grok` 或 Council 的 API 模式。人工入口为 npm bin `sandbox_agent`，完整命令、字段及异常处理见 [CLI 使用说明](src/agent-cli/README.md)。

本节描述源码中的 Agent 接口。安装时核对完整 `dist/`、`assets/agent/`、锁定依赖及支持 `node:sqlite` 的 Node 运行时，再用 CLI `--help/--version`、Agent `server.info` 和新 MCP 连接的 `tools/list` 核对实际能力。构建、安装、进程加载和目标环境验收分别记录，旧客户端可能缓存工具说明。

本包要求 **Node.js >=24.12.0**，版本下限采用当前实际已验范围：源码构建和完整正式验收使用 Node.js **24.12.0**，独立安装运行已在 **24.22.1** 核验，**22 系尚未验收**。依赖包含 `undici@7.30.1`，Agent Core 默认使用 `node:sqlite`，部署时同时保留锁定依赖和对应 Node 运行时。

### 会话、权限与模型选择

MCP 调用显式提供 `callerHost/callerConversationId/action/params`，前两个字段标识外部主调用方，`params.conversationId` 标识 Agent 会话。`action` 使用正式 RPC 方法名，公共 schema 定义运行参数；复杂操作按 CLI 说明和对应方法的实际 schema 执行。

普通资料可按当前系统账号已有权限读取，写入限主调用方批准的根目录及动作声明的路径，修改时核对文件版本。CLI 新建会话默认归档保存、写入根为当前工作目录，`--write-root` 可重复指定。删除、配置及 Git 历史变更等危险动作交主调用方核对批准，控制文件和凭据由可信核心保护。命令和共享工具遵守同一任务规则，可靠检测命中本机禁止动作时保留错误、暂停并交回主调用方。

内部子任务默认关闭，明确启用后最多一层，主调用方指定模型、推理强度、规则、写入范围和父子预算。模型规则优先选择会话的 `options.modelRulesRef`，未提供时选择 API Profile 的 `globalModelRulesRef`，按本次运行冻结来源、版本和哈希；明确提供的任务规则无效时返回错误。普通辅助工作仍沿用宿主原生子代理，内部模型禁止递归调用模型工具。

先用 `profile list/get/validate` 查看已有脱敏配置，再用 `model list/get` 查看精确模型目录。上下文窗口、输出上限、模态、参数和价格随来源及版本记录，未获声明的能力显示 `unknown`。联网刷新目录使用显式 `model refresh`。执行需要有限根预算和供应商跨任务累计上限，模型与推理强度分别按当前条目选择。

`sandbox_grok` 复用已有 `protocol=progrok` 配置，多个配置时显式选择 `profileId`。创建、更新会话或 `runs.start` 可指定 `modelId`；查询、交互和取消沿用原会话及执行身份。Grok 入口沿用 Agent 的权限、保存、预算和回执合同。

供应商累计额度默认 `amountMode=hard`，旧配置省略该字段时保持原有行为，执行前需要可核实的完整计费上界。采用估计金额时，调用方须给新累计额度显式设置 `amountMode=estimated`，并给本次根预算设置 `costMode=estimated`；两处同时选择才生效。已有额度 ID 保持原模式，切换模式需使用新 ID。已发送请求的实际费用可能超过单次估计，账本完整记录实收，累计达到阈值后停止新增；在 `estimated` 累计额度下，费用未知或未结算时，其它任务也停止新增预留和派发，直到原费用查清。

Progrok 刷新合并实际模型目录与可选的语言模型详情，保留价格来源、原始用量和接口回报费用。缺失的协议能力可由带版本与来源的维护者声明补充，目录明示不支持或更窄的参数范围保持原值。`max_tokens` 约束可见输出，完整计费上界缺失时 `hard` 会在发送前返回具体缺项，调用方可据需求显式选择上述双 `estimated` 模式。

### 未知结果、保存与恢复

超时或断连后，沿原客户端、命令号、会话、执行和预算查回（查询会话级写命令 `server.getReceipt` 务必同时传 `conversationId`；漏传且命中同客户端会话时会返回 `scopeMismatch=true` 与 `matchedConversationIds` 提醒，服务端在途写命令返回 `inFlight=true`），停止自动重发收费动作。原执行为 `outcome_unknown` 且本地工作及所属资源确认释放后，主调用方可显式 `runs.cancel(acknowledgeUnknown=true)` 结束本地等待。返回 `waitEnded=true` 时，CLI 仍为退出码 **7**，原结果、副作用和费用未知状态及预留继续保留。旧 `error` 回执保持原内容，本次确认使用独立的稳定命令号；新任务另行明确提交。

| 保存方式 | CLI 选择 | 生命周期 |
|---|---|---|
| 临时 | `--mode temporary` | 正常关闭后清理正文、媒体及所属临时引用，最小核账状态单独保留 |
| 限时 | `--mode ttl --ttl 2h` | 按显式时长和活动执行、未决资源状态处理到期清理 |
| 长期归档 | `--mode archive` | 持久保留原文及原件，按实际状态关闭和重开 |

保存方式变更先预览，再带原 `previewToken/policyRevision` 确认。BPC（后台渐进压缩）整理后续请求所用的较早内容，依次选择会话压缩模型、API 配置的全局压缩模型、当前任务模型；未另配时沿用当前模型。完整原文、媒体及原生响应引用按所选保存生命周期保留，通过 `history` 和 `artifact list/show/save` 查回并校验。临时会话关闭后的内容清理、原费用未知和压缩原候选恢复各按自身状态处理，详细步骤见 [CLI 使用说明](src/agent-cli/README.md)。

Agent 可用 `history_search` 定位自身历史，再用 `history_read` 读取原文；确认内容有用后调用 `mark_history_hit`，供下一次 BPC 调整保留程度。完整原生请求始终按当前模型窗口和明确的本地窗口限制检查。

## 核心优势（vs run_command）

- ✅ 直接传代码字符串，不用写临时文件
- ✅ 硬超时 + 自动杀进程，不会卡死
- ✅ 实时水位接纳与进程树硬上限，降低内存超用风险（不承诺任意负载下整机永不耗尽）
- ✅ 小输出完整内联，大输出自动写入 artifact，不丢原始 stdout/stderr
- ✅ 连续重复输出自动折叠（`[× N 重复]`）
- ✅ maxLines 行数限制（保留头尾，折叠中间）
- ✅ 持久 REPL 会话，有状态交互
- ✅ 并行执行多任务
- ✅ GPU/CUDA 支持
- ✅ 清晰区分资源等待、命令运行、调用方总期限与 broker 通信超时

## 全局资源接纳与超时分类

Sandbox backend 在同一进程内统一管理会创建本机子进程的工具。1.18.0 默认使用实时水位策略：物理可用内存、系统提交余量和 Windows 压力信号决定是否接纳，预估记账和总进程观测不再有 1536/2048MB 固定否决线。`memoryRequestMB` 是启动时的预计开销，显式给 24MB 就按 24MB 记账，不再静默提升到 64MB；未给请求量时仍按硬上限的四分之一估算（默认下限64MB，不超过任务硬上限）。`maxMemoryMB` 仍是整棵进程树的硬保护，不能用小估计绕过。batch 的真实子任务分别参与同一水位接纳。

单任务参数允许的最高硬上限由 `SANDBOX_PROCESS_TREE_MAX_MEMORY_MB` 配置，默认 4096MB，并在 `sandbox_status overview` 的「工具内存配置」中展示。提高这项上限不会放松系统紧急水位；例如 `maxMemoryMB=2048,memoryRequestMB=512` 以 512MB 作为启动估计，实际进程树越过2048MB才会被 Job Object 终止。

工具参数合法范围从16MB起，64MB只是普通工具省略请求量时的推导下限，而且不会超过硬上限；Codex使用其单独配置的默认请求。不要为了等待而低报，只有拆小了实际任务或有证据证明原估计过高时才修正。Session会话数量/请求合计、batch的maxParallel/maxTotalMemoryMB仍是独立可配置局部限制，实时水位模式没有移除它们，也不能把它们的限制误报成系统缺内存。1.18.1补齐工具schema、指南和RULES说明，不改变1.18.0调度算法。发布后用真实`tools/list`、`sandbox://guide`核验，当前会话可能缓存旧说明；长任务在Codex宿主使用30～45秒短轮询，不为刷新说明重启整个宿主。

预估只在启动盲区扣账：同一系统采样期间新获准的请求逐个扣除，未确认开始的任务不会仅因时间过去而免记账。确认进程开始、经过默认1000ms观察窗口且后续系统采样覆盖后，真实系统余量已包含该任务，原预估退出扣账，不因长期高估反复阻塞小命令。首份实际观测大于估计时立即补足启动风险；成熟任务的新观测增长也保留到后续采样覆盖，避免同一采样被重复消费。`SANDBOX_ADMISSION_STARTUP_OBSERVATION_MS` 控制观察窗口，`SANDBOX_ADMISSION_PRESSURE_MAX_AGE_MS` 控制完整样本有效期（默认2000ms）。这不是预测未来任意内存增长的保证，运行时仍靠Windows压力通知、持续采样及单任务硬保护。

`smart_search exact` 逐行解析 ripgrep JSON，达到全局 `maxResults` 后立即停止底层搜索，不再先缓存整棵目录的全部命中。模糊/语义索引使用异步目录读取、分批让出事件循环并默认跳过超过 2MiB 的单文件；后台搜索可用 `taskId + cancel=true` 显式取消。`sandbox_status overview` 同时报告事件循环延迟和后台任务数，便于区分「进程存活」与「后端仍能及时响应」。

Windows 上 helper 或 cwd 缺失会在命令启动前明确失败，禁止退回普通进程绕过内存硬限制。失败结果通过 `commandStarted`、`mayHaveStarted`、`errorType` 与 `runMs` 区分未启动、已经启动和启动状态未知；历史上缺少 cwd 证据的 ENOENT 仍不能被事后反推归因。

Windows 默认保留512MB物理内存和1536MB提交紧急余量；重请求接纳后应保留1536MB物理和4096MB提交余量。进入黄色水位时不超过192MB的小请求仍可前进，不为等待的大任务凭空占住额度；低内存信号、物理低于512MB或提交低于1536MB时暂停新执行。等待队列最多256项用于约束待处理请求本身，不是并发进程数上限。`SANDBOX_ADMISSION_MODE=fixed` 仅供管理员明确选择旧固定额度兼容模式，此时才使用 `SANDBOX_ADMISSION_LIMIT_MB`、`SANDBOX_ADMISSION_HARD_LIMIT_MB` 和旧25%物理折算等设置，默认watermark忽略这些旧封顶设置。

等待队列按调用方轮转，可接纳的老请求优先，但不可接纳的大任务不堵住安全小请求。水位持续不够时不能保证重请求获准，不会用虚拟预留饿死短命令。等待最多10秒，超过1秒后每约2秒尝试发送进度；最终正文和结构化字段同时给出有效申请、实际阻断因素、启动/增长待采样记账、水位和样本年龄。`retryAfterMs=0` 不表示立即循环重试；正数时等待并确认条件变化后最多重试一次。四类超时含义不同：

| 错误类型 | 是否已启动 | 处理方式 |
|---|---|---|
| `admission_timeout` | 否 | 启动前接纳等待超时；先读 `admissionDecision.blockedBy` 区分水位、采样、恢复或显式fixed额度，不一概归因缺内存；按有效 `retryAfterMs` 最多重试一次，不盲目低报估计 |
| `execution_timeout` | 是 | 命令超过自身运行时限；确认已产生的状态或副作用后再决定是否重试 |
| `caller_deadline_exceeded` | 可能 | 排队与执行合计超过调用方总期限；结合 `mayHaveStarted` 判断 |
| `broker_backend_timeout` | 未知 | broker 与 backend 连接或响应超时；先检查持久任务或外部状态 |

这些状态属于 Sandbox/backend 链路，不会替代 Codex、Antigravity、Claude Code 或 Windsurf 各自的外层 MCP 期限。宿主可能先结束一次同步调用，因此长任务仍应使用工具自己的后台模式或 `sandbox_launch`，并按宿主规则短轮询。

`sandbox_session` 默认最多 5 个会话、合计配置额度 1536MB、单会话默认 256MB、空闲 5 分钟关闭；这些 Session 默认值可通过 `templates/env.example.ps1` 中列出的环境变量覆盖。

## 自适应输出与 artifact

默认 `deliveryMode=auto`。结果同时满足以下条件时直接完整返回：轻量估算不超过 100000 tokens、总行数不超过 2000、MCP 单次响应 UTF-8 大小不超过 1MiB。执行期间可使用有界临时 spool 保持流式背压，确认能够内联后会立即删除该目录，不保留持久 artifact，也不向响应追加 artifact 路径。`estimatedTokens` 是跨模型近似值，不是具体模型 tokenizer 的精确计数。

超过任一条件、显式选择 `file|manifest`，或命令被超时/取消中断而需要恢复部分输出时，响应保留有界头尾预览，并把完整 stdout、stderr 与 manifest 写入 `SANDBOX_DATA_ROOT/output-artifacts`。artifact 默认保留 6 小时，返回稳定 ID、绝对路径、SHA256、原始字节数、行数、创建/过期时间与完整性标记；调用方应读取 artifact 获取全文，并可用 SHA256 核对内容。

`maxLines`、`tailLines`、`maxOutput` 继续表示调用方希望的展示预算，不再作为 200 行或 50000 字符的 schema 强制上限。`maxOutput` 按正文字符计算，16KiB 元数据预留另计；`maxLines` 即使配合显式 `deliveryMode=inline` 也不会先删除全文再截断，而会保留完整 artifact。`sandbox_batch` 的任务共享单次响应预算，避免多项各自合规却合并突破 1MiB。`outputMode=full|head|tail|silent` 保持原语义，服务端仍保留可配置的 1MiB 应急保护线。

Windows 在首份完整压力样本到达前、样本过期或仅有物理内存fallback时暂停新执行，不把未知提交余量当无限可用；控制和查询仍可用。已有后台任务的首次记账恢复完成前也暂停新执行，失败时保留保护。进程观测可能来自驻留内存或Job峰值，并不等于当前物理占用，默认只用于诊断与尚未被系统采样覆盖的增长风险，不再拿总观测2048MB当系统枯竭。

验证入口：`npm run test:watermark` 包含默认策略单元测试、固定种子混合场景和正文诊断；`npm run test:watermark-process` 用真实Windows子进程与模拟压力验证1/5/10/20并发、危险状态禁止启动、取消和batch恢复。旧 `test:resource-admission`、`test:low-memory-replay` 明确覆盖fixed兼容策略，不冒充默认watermark验收。没有实际耗尽整机内存；长时间生产负载另行观察。

`sandbox_launch` 周期维护增量处理新文件与运行任务，终态不再反复重写；单任务查询直接定位任务文件，日志尾读有512KiB上限。进程身份核对采用异步调用，避免同步 PowerShell 查询阻塞同一后端的其它请求。

首次恢复兼容一种不可恢复的历史残留：只有内容非空且全部为零、创建和修改时间均早于本次系统启动至少60秒的记录，才只读保留并跳过，数量在状态中显示。它们不可能对应跨越系统重启仍存活的旧进程；当前启动后损坏、普通坏JSON、读取失败和正在跟踪的任务记录不使用此例外，仍保持恢复保护或已有租约，不自动删除或伪造任务状态。

## 安全重拉 Sandbox backend

`ops/reload-broker-backend.ps1` 只访问 loopback broker 控制接口，endpoint 固定为 `sandbox`。脚本不复用 NapCat 的 legacy child recycle、不直接查找或终止任何进程；它在重拉前后核对 broker PID 不变，并重新执行 MCP `initialize` 与真实短 `sandbox_exec` 调用，确认新的 Sandbox backend 已经实际启动。

使用前在接收方私有环境配置 `CODEX_MCP_BROKER_CONTROL_TOKEN`，或放入 broker 的私有环境文件；不要把 token 写进仓库。示例：

```powershell
& .\ops\reload-broker-backend.ps1
```

控制调用会等待正在处理的 Sandbox 请求结束，超时则失败，不会降级为直接杀进程。重拉会保留 broker PID 与其他 backend，但 Sandbox 进程内的 REPL Session 和未持久化状态会丢失，因此执行前先确认没有需要保留的会话。

## 进程生命周期（v1.9）

MCP 进程与父 LS 进程绑定（ppid），容错管理：
- **ppid 容错**: 单次失败不退出，切 5s 快速检测模式，连续 3 次失败确认死亡
- **stdin 诊断**: 管道断裂时记录 ppid 状态，区分 LS 真死 vs 内部重置
- **LS 环境**: 检测到 Antigravity LS → 纯 ppid 管理，无超时限制
- **非 LS 环境**: 其他 IDE 使用时 → 启用 1 小时空闲兜底退出

## smart_search 模型链路

`smart_search` 的 `exact` / `fuzzy` 模式行为保持不变，只有 `smart` 模式使用模型链路参数。新参数是 `modelChain`，旧参数 `chain` 保留兼容：

- `modelChain="auto"`：按 Grok → Antigravity → Codex 自动选择并只在运行期失败时沿该顺序降级；不会自动调用 Claude Code CLI，避免静默消耗额度
- `modelChain="grok"`：强制走本机 progrok OpenAI-compatible API（默认 `http://127.0.0.1:18645`），不可用时直接报错，不静默降级
- `modelChain="antigravity"`：强制走 Antigravity LS 的 `GetModelResponse`
- `modelChain="codex"`：强制走本地 `codex exec` 模型桥
- `modelChain="claude-code"` / `modelChain="cc"`：显式走本地 Claude Code CLI，适合人工确认后做末端 fallback 或 CC 兼容测试
- Windsurf / WSF 只是 MCP 客户端和对话数据来源，不提供 Sandbox 模型链路；`modelChain="windsurf"` 不在 schema 中，应被拒绝
- `modelChain` 未填写时使用 `chain`，两者都未填写时使用 `auto`。
- `chain` 仅作为模型链路兼容参数保留，不代表数据链路，也不会引入 `dataChain`。

补充说明：

- 批量搜索时，顶层 `modelChain` 可作为默认值，`queries[i].modelChain` 可单独覆盖；未填时按 `chain` 兼容规则回退
- `modelChain` 仅影响 `smart` 模式；`exact` / `fuzzy` 完全不受影响
- `modelChain="grok"` 需要本机 progrok API 可用；`modelChain="antigravity"` 需要存在可连接的 Antigravity LS；`modelChain="codex"` 需要本机可调用 `codex` CLI；`modelChain="claude-code"` 需要本机可调用 `claude` CLI。显式链路均为硬约束，不可用时直接报错，不做跨 provider 降级
- Antigravity 从当前 LS 目录解析模型和可用额度。目录含 Hydrogen/Carbon 时，空值及 `default/auto/fast/ag-fast` 按 Hydrogen XHigh → Hydrogen High → Carbon High 自动选择，同档按版本从新到旧排列，只使用高思考档；没有这两个系列的旧目录继续使用 Flash High 及原有备用档。`pro/strong` 仍优先 Carbon High，显式 `flash/pro`、模型 ID、标签和 `MODEL_*` 保持指定语义，缺少显式档位时直接报错。
- 请求级 `model/lsModel` 优先于模块加载时读取的 `SANDBOX_LS_MODEL`；目录中的精确模型遇禁用或额度耗尽时直接拒绝，目录中的显式选择提交后遇容量拒绝也停止自动换模型。`SANDBOX_LS_MODEL_FALLBACKS` 保留旧版 LS 的默认备用链覆盖作用。自动候选只在完整、明确的拒绝（例如 503 `No capacity available for ...`）后继续；认证、额度、未知 503 及已提交但结果未知时停止重发。
- Codex 模型桥默认值：`gpt-5.5` + `model_reasoning_effort=low` + `model_speed_tier=fast`，用于 `smart_search(modelChain="codex")` 这类短同步模型桥；可用 `SANDBOX_CODEX_BRIDGE_REASONING` 覆盖
- Codex 模型桥稳定性：默认 fallback 链为 `gpt-5.5:low → gpt-5.4:low → gpt-5.4-mini:low`，只在超时、429/5xx、连接中断、空输出等可重试错误时降级；可用 `SANDBOX_CODEX_BRIDGE_FALLBACKS`、`SANDBOX_CODEX_BRIDGE_FALLBACKS_ENABLED=0`、`SANDBOX_CODEX_BRIDGE_RETRIES` 调整。`sandbox_codex` 是可执行 agent 入口，可能有文件写入副作用，不默认自动重试，长任务仍建议 `background=true`
- Grok/progrok 模型桥默认 `reasoning_effort=low`，`smart_search(modelChain="grok")` 的 index/broad/deep 三阶段共用该默认值；可用 `SANDBOX_PROGROK_REASONING_EFFORT` 或 `SANDBOX_SMART_GROK_REASONING_EFFORT` 覆盖。progrok 可重试错误（超时、截断、429、5xx）会在桥内尝试一次 fallback 模型，默认 `grok-4.20-non-reasoning`，可用 `SANDBOX_PROGROK_FALLBACK_MODEL` 或 `SANDBOX_SMART_GROK_FALLBACK_MODEL` 覆盖；`max_tokens` 保持 4096
- Claude Code CLI 默认值：`SANDBOX_CLAUDE_CODE_MODEL` 未设置时使用 `sonnet`，默认预算上限 `SANDBOX_CLAUDE_CODE_MAX_BUDGET_USD=0.05`；可通过 `SANDBOX_CLAUDE_CODE_COMMAND`、`SANDBOX_CLAUDE_CODE_TIMEOUT_MS`、`SANDBOX_CLAUDE_CODE_PERMISSION_MODE` 覆盖
- 便携公开版只探测已有 progrok API，不包含自动启动或 ProxyAgent patch 能力；探测默认 8s、瞬态失败重试 1 次，且响应必须包含 `ok` 才算可用，可用 `SANDBOX_PROGROK_PROBE_TIMEOUT_MS`、`SANDBOX_PROGROK_PROBE_RETRIES` 覆盖
- 可覆盖环境变量：`SANDBOX_CODEX_MODEL`、`SANDBOX_CODEX_REASONING`、`SANDBOX_CODEX_SPEED`、`SANDBOX_PROGROK_REASONING_EFFORT`、`SANDBOX_PROGROK_FALLBACK_MODEL`、`SANDBOX_SMART_FILES_TIMEOUT_MS`、`SANDBOX_SMART_STAGE1_TIMEOUT_MS`、`SANDBOX_SMART_STAGE2_TIMEOUT_MS`、`SANDBOX_SMART_GROK_TIMEOUT_MS`、`SANDBOX_SMART_GROK_REASONING_EFFORT`、`SANDBOX_SMART_GROK_FALLBACK_MODEL`、`SANDBOX_SMART_CHAIN_RETRY_ATTEMPTS`、`SANDBOX_SMART_CHAIN_RETRY_TIMEOUT_FACTOR`、`SANDBOX_SMART_INDEX_SPLIT_MAX_CHARS`、`SANDBOX_SMART_DEEP_MAX_UNITS`、`SANDBOX_SMART_DEFAULT_MAX_RESULTS`、`SANDBOX_SMART_LOCAL_EVIDENCE_SKIP_THRESHOLD`、`SANDBOX_SMART_LOCAL_EVIDENCE_EXPLORATION_UNITS`、`SANDBOX_SMART_CODEX_STAGE_TIMEOUT_MS`、`SANDBOX_SMART_CODEX_BACKGROUND_STAGE_TIMEOUT_MS`、`SANDBOX_SMART_CLAUDE_CODE_FILES_TIMEOUT_MS`、`SANDBOX_SMART_CLAUDE_CODE_STAGE_TIMEOUT_MS`
- 默认超时：文件定点 smart 120s、阶段一 90s、阶段二 120s；Grok smart 调用默认 30s；Codex broad/deep 前台与后台阶段默认 15s。Codex CLI 首次启动和 gpt-5.5 推理可能超过 60s，不应按短超时判定链路失败。
- smart 自动定位默认最多分析 12 个 SearchUnit；候选很多时，broad 阶段会跳过完全没有本地 exact/fuzzy/function 证据的 unit，并保留少量探索名额；索引阶段先走模型 JSON 索引，失败后拆段 retry，再退化到本地 fuzzy；deep 阶段保留 yes+maybe 语义，但默认最多深挖 8 个 unit；显式 `files/range` 不参与无证据跳过。
- 批量查询的每个 `queries[i]` 可单独覆盖 `mode/searchPath/modelChain`，smart 查询内部最多 2 并发，避免模型桥阻塞。
- 单个不超过12000字符的文件定点查询直接进行一次语义分析，保留原文片段和行号；无匹配返回空结果，结构无法解析时明确标记本地替代结果。Antigravity 此路径最多等待30秒，已受理但结果未知、额度和明确不可重试错误会原样返回，停止额外模型尝试。
- `smart_search(mode="smart")` 单查询默认后台执行，立即返回 `taskId`；显式 `background=false` 可强制前台。后台任务带 `ownerId`、deadline 与 timedOut，默认 15 分钟超时标记 error，可用 `SANDBOX_SMART_BACKGROUND_MAX_RUN_MS` 覆盖；任务状态会写入 `sandbox-data/bg-tasks`，后端重启后仍可查 done/error/interrupted。
- Codex 侧大目录或长文件 smart 搜索建议使用后台模式，避免同步 MCP 调用超过宿主超时窗口：

```text
smart_search(mode="smart", modelChain="codex", query="...", searchPath="...", background=true)
smart_search(taskId="...", waitSeconds=30)
```

- `files[].range` 支持 `620-650` 与 `#620-650` 两种行号范围写法；无法识别的 range 会回退全文传给模型，避免空 prompt。

### Antigravity LS 模型别名

新版 LS 的 `MODEL_*` 编码随目录变化，以下简称均在调用时解析，精确 ID 和标签也可直接使用：

| 别名 | 选择规则 |
|------|----------|
| `default`, `auto`, `fast`, `ag-fast`, `flash` | 当前目录的 Flash High |
| `pro`, `pro-high`, `gemini-pro`, `strong`, `reasoning` | 优先 Carbon High，其次目录中的 Pro、Argon High |
| `carbon`, `hydrogen`, `argon`，以及 `-high` / `-xhigh` | 指定系列及对应详细档位，缺少显式档位时返回不可用 |
| `sonnet`, `claude-sonnet`, `opus`, `claude-opus` | 当前目录中的对应 Claude 模型 |

旧版 LS 保留已有固定编码和别名兼容；新版只接受当前目录实际存在的编码。Council 默认备用模型取自当前可用目录，显式备用链及新旧环境变量仍按原有优先级生效。结果是否受理未知时停止自动重发。

Antigravity 回归入口为 `npm run test:antigravity`，只使用受控目录和本机只读进程检查。`test:antigravity:runner` 需显式设置 `SANDBOX_AGY_RUNNER_SMOKE_TEST=1`，`test:antigravity:lifecycle` 需显式设置 `SANDBOX_AGY_LIFECYCLE_TEST=1`，后者只启动并正常关闭本任务自己的 CLI LS。

## 生命周期与 owner 边界

- `sandbox_session`、`sandbox_codex`、`sandbox_launch`、`smart_search(background=true)`、`sandbox_council(background=true)` 都支持 `ownerId`；SDK 提供 MCP session 身份时会优先用作默认 owner，拿不到时兼容回退到 `global`。即使多个匿名请求同属 `global`，不可接纳的大请求也不能冻结后续放得下的小请求；需要跨对话严格公平和持久任务隔离时仍应显式传稳定 `ownerId`。后台任务启动时传了 `ownerId`，后续 `taskId` 查询也必须带同一个 `ownerId`。
- `sandbox_session` 同一 REPL 会话的并发 exec 会串行排队，避免 stdout/stderr buffer 混写。
- Windows 上的 `sandbox_codex` 会优先选择修改时间最新的 Codex Desktop bundled 可执行文件，避免被过旧的全局 npm CLI 阻塞；显式 `SANDBOX_CODEX_COMMAND` 仍拥有最高优先级。
- `sandbox_launch` 用短生命周期 bootstrap 启动 detached worker，并由 Windows Job Runner 在真实受控命令启动后回写 PID handshake；原子 done marker 持久化退出状态、内存峰值和是否触发硬上限，因此只重拉 Sandbox backend 时，长期任务与日志仍可恢复。
- `sandbox_launch` 注册表会记录 `createdAtMs`、`commandHash`、`ownerId`、`exitMarkerPath`，状态优先读取 done marker；kill 前校验 PID 创建时间和命令特征，避免 PID 复用误杀。PID 刚消失而 marker 尚未落盘时会短暂等待，身份冲突仍立即失败。
- `sandbox_launch` 是显式长期任务，不会因为后台超时自动杀；需要用 `status/list/kill/clean` 管理。

## Windsurf / WSF MCP 客户端兼容

Windsurf / WSF 通过本机共享 HTTP broker 使用 Sandbox MCP，不新增任何 WSF 模型链路或 council provider。

- WSF MCP 配置文件：客户端自己的 MCP 配置文件
- 推荐配置：`mcpServers.sandbox.serverUrl = "http://127.0.0.1:14588/sandbox/mcp"`
- broker 端点为 `/sandbox/mcp`，通过 MCP `initialize` / `tools/list` 核对连接及实际工具集合；Agent/Grok 的安装与运行范围按对应版本单独验收
- 若 WSF 直连 Streamable HTTP `/mcp` 失败，fallback 是用 `mcp-remote` stdio 包装同一个 broker endpoint；不要把 Sandbox 改成 WSF 专属 stdio 后端
- WSF 只作为 MCP 客户端；`modelChain="windsurf"` 和 `provider="windsurf"` 均不支持，也不应加入 schema
- WSF 侧使用 `sandbox_session`、`sandbox_launch`、`smart_search(background=true)`、`sandbox_council(background=true)` 时必须显式传稳定 `ownerId`，建议形如 `wsf:<project-or-task>`，避免共享 broker 下与 Codex / Antigravity / Claude Code 串任务

使用共享 broker 时，保持同一个 `ownerId` 贯穿会话和后台任务。

## sandbox_council 多模型审议

`sandbox_council` 用于多角度讨论、设计审议、实验结果复盘、做题后审议和 Guard 式检查。参与模型独立发言，`moderator` 主持模型控制讨论节奏；既有 provider 可按配置调用有限工具。

共用 API 模式使用 `provider="api"`，每个参与者及主持人选择已有 `profileId`、目录中的 `model`、实际支持的 `params` 和有限 `budget`，沿用 Agent Server 的供应商累计费用上限。此模式只讨论调用方准备的材料，关闭全部执行工具，图片与原生响应按产物引用保存。未知受理沿原命令、会话及执行查回，费用预留保持，停止自动重发和换模型。配置与预算字段见 [CLI 使用说明](src/agent-cli/README.md)。

核心能力：

- `participants[]`: 每个参与者配置 `id / role / provider / model / params / supportsVision`
- `moderator`: 主持模型配置对象，必须包含 `id / role / provider`，可选 `model / params / supportsVision`；不能写成 `"gpt-5.4"` 字符串
- `provider`: `api`（共用 Agent 配置）、`antigravity`、`codex`、`grok`、`claudeCode`、`openai`、`anthropic`、`gemini`、`antigravityCli`、`geminiCli`（兼容别名）、`customOpenAICompatible`
- WSF 不提供 `provider="windsurf"`；在 WSF Cascade 中调用 council 时仍需显式选择现有 provider
- `files[]`: 背景文件，支持 `range`；纯文本文件直接抽取，图片会自动提升到 `images[]`。复杂文件优先经本地 `agy`（`antigravityCli`）索引，再降级到安全的本地结构化解析；PPTX 始终不交给 Codex。其他结构化文件只有显式启用 `SANDBOX_COUNCIL_STRUCTURED_CODEX_FALLBACK=1` 才允许 Codex 作为最后兜底。索引产物会检查大小和 `<<<COUNCIL_INDEX>>>` 标记，避免把大索引堆进内存
- `manualContext`: 手动粘贴的上下文
- `largeInput`: 大输入处理配置。`input`、`manualContext`、超长纯文本文件和 CSV 超过阈值时，会写入 `sandbox-data/temp/council-large-inputs`，生成 source 原文、checkpoint JSON 和 LargeInputIndex Markdown；分块按真实字符计算，默认 `chunkSize=24000`、`overlap=1200`，模型上下文只收到索引摘录和临时文件路径
- `modelTimeoutMs / pressureModelTimeoutMs`: 正式模型调用超时。普通任务默认 `120000ms`；检测到大输入索引、复杂文件索引或图片时自动使用压力场景超时，默认 `600000ms`。单个 participant/moderator 仍可用 `params.timeoutMs` 覆盖
- `contextMode`: `none` 只带输入和模式，`manual` 只带手动上下文，`summary` 带文件/图片摘要，`full` 带更完整文件/图片转述
- `textProjectionModel`: 纯文本参与者的专用转述模型；默认走 codex/gpt-5.4-mini
- `images[]`: 支持视觉输入的模型每轮可直接接收原图；若存在纯文本模型，系统会先用 codex 链路生成 only-text 转述
- `tools`: `webSearch`、`webFetchText`、`simpleScript`
- 主持人可用 `toolCall` 调一个工具，也可用 `toolCalls[]` 一轮最多调 3 个工具；总次数仍受 `maxToolCalls` 限制；同一轮里主持人会在拿到工具结果后继续决定要不要再调工具
- `afterToolInstruction`: 有效工具结果返回后写入下一轮公共上下文，作为参与模型额外指令
- `maxRounds` + `maxToolCalls`: 双上限控制讨论节奏；默认值调整为 4 轮 / 6 次工具
- `transcriptPath/outputDir`: 同时写 Markdown 和 JSON 副本
- `background/taskId/waitSeconds/ownerId`: 长讨论后台运行；任务未完成时会返回当前轮次、参与者返回情况、主持摘要和工具进度。启动时使用了 `ownerId`，查询必须继续传同一个 `ownerId`。`sandbox_council` 后台任务现已改为磁盘持久 spec/progress/done，跨 MCP 热重启仍可继续查询；`resume/resumeTaskId` 可从 checkpoint 继续 interrupted 任务，未完整提交的当前轮会重试
- Council 运行时目录优先使用 `SANDBOX_COUNCIL_ANTIGRAVITY_CLI_TEMP_DIR`，兼容旧的 `SANDBOX_COUNCIL_GEMINI_CLI_TEMP_DIR`；未设置时复用 `temp-store` 的 `${SANDBOX_DATA_ROOT}/temp`，而 `SANDBOX_DATA_ROOT` 未配置时继续落到 `%USERPROFILE%\.codex-toolkit\sandbox-data`。公开版不会回退到源码目录
- 每次 council run 都会在运行时根的 `council-artifacts/<runId>/` 创建 `manifest.json`，统一记录 transcript、索引、大输入和外部引用；后台任务状态位于 `council-tasks/<taskId>/` 的 `spec.json`、`progress.json`、`done.json`，支持重启后查询与 checkpoint 恢复
- `sandbox_status(action="gc", gcScope="council")` 支持 `dryRun`、`apply`、`restore` 与 `purge`：只清理终态、未被依赖且未标记 `.preserve` 的制品。服务默认关闭 council 自动回收，先执行 `dryRun` 审核、确认后再显式 `apply`；只有设置 `SANDBOX_COUNCIL_AUTO_GC=1` 才会在启动时回收托管制品与过期 task。legacy 内容先移入 `council-quarantine/<quarantineId>/`，可按 manifest 恢复；路径不安全、目标冲突或 manifest 损坏时保留原内容并报告
- `antigravityCli` 的 `agy` 调用和文件索引共享并发租约，取消会沿前台 `AbortSignal` 或后台 deadline 传递，并在必要时回收子进程树。认证缺失、命令不存在或路径拒绝等终态错误不会无休止重试；瞬态超时、容量或空产物才按同 provider 链路重试或降级
- `SANDBOX_COUNCIL_ANTIGRAVITY_CLI_PROXY_MODE=off|inherit|system|auto` 只影响 `agy` 子进程环境，不修改宿主代理设置、注册表、任务计划或登录态；代理地址和凭据不会写入日志
- `customOpenAICompatible`: 通过 `params.baseUrl` 指向 OpenAI-compatible `/v1` 端点；本地代理建议在 `params.body` 明确传 `max_tokens`
- `params.fallbackModels`: provider 同类模型降级链。主模型按 `params.retries` 重试仍失败，且错误属于超时、429、5xx、空输出、连接中断这类临时问题时，按顺序尝试备用模型；API key 缺失、模型/图片参数错误、安全拦截、输出截断等不会自动降级
- Antigravity/OpenAI/Anthropic/Gemini/custom provider 的 fallback 不会按模型别名自动补齐，必须在对应 participant 或 moderator 的 `params.fallbackModels` 显式传入。Antigravity Claude/Sonnet/Opus 不稳定时，建议给该参与者配置例如 `"params": {"retries": 1, "fallbackModels": ["M132", "M20", "M18", "M16", "M36"]}`；否则只会重试当前模型，失败后该参与者本轮为空。复杂推理、Guard、审议类任务若不想优先 Flash，可显式指定 `M16` 或把 `M16` 放在自定义 fallback 前段
- Codex provider 未显式传 `params.fallbackModels` 时会自动使用同 provider 默认降级链：`gpt-5.4 high → gpt-5.4 medium → gpt-5.4 low → gpt-5.4-mini medium → gpt-5.4-mini low`，并跳过当前已使用的同模型/同 reasoning 档位；可用 `SANDBOX_COUNCIL_CODEX_DEFAULT_FALLBACKS=0` 关闭
- Grok provider 使用 `provider="grok"`，走本机 progrok OpenAI-compatible API，默认模型 `grok-4.5`，支持 `supportsVision=true` 的 `image_url` 图片输入；默认同源并发 2，可用 `SANDBOX_COUNCIL_GROK_CONCURRENCY` 覆盖。默认不臆造备用模型；只有显式 `params.fallbackModels` 或 `SANDBOX_COUNCIL_GROK_MODEL_CHAIN` 才启用同 provider 降级
- Claude Code provider 使用 `provider="claudeCode"`，只在显式配置时启用，不进入 `auto` 或 Codex 默认 fallback；默认模型 `sonnet`、默认预算 `0.05 USD`，可用 `params.maxBudgetUsd / params.sessionId / params.permissionMode / params.timeoutMs / params.allowedTools / params.disallowedTools` 控制。transcript 和 JSON 会记录 sessionId、实际模型、耗时、预算消耗与临时 stdout/stderr 路径，方便追溯 CC jsonl
- Antigravity CLI provider 的正式名称是 `provider="antigravityCli"`，通过本地 `agy` 命令运行；`provider="geminiCli"` 和 `SANDBOX_COUNCIL_GEMINI_CLI_*` 环境变量保留一个版本周期的兼容。`params.command`、`params.cli` 或 `SANDBOX_COUNCIL_ANTIGRAVITY_CLI_COMMAND` 可指定 CLI 路径，`supportsVision=true` 时会将原始图片路径交给 CLI。该 provider 只使用本机已经可用的认证与命令，不随包提供账户、凭据或容量承诺
- moderator 调用失败时会先走 provider fallback；若所有主持模型仍失败，council 会用规则兜底汇总已返回的参与者意见，并明确标注该结论未经过主持模型二次综合
- CLI 文件索引降级链可通过环境变量调整：`SANDBOX_COUNCIL_GEMINI_INDEX_MODELS`、`SANDBOX_COUNCIL_GEMINI_INDEX_APPROVAL_MODES`、`SANDBOX_COUNCIL_CODEX_INDEX_MODELS`、`SANDBOX_COUNCIL_CLI_INDEX_RETRIES`、`SANDBOX_COUNCIL_CLI_INDEX_MAX_BYTES`。默认 Gemini 链会优先尝试 `auto-gemini-3`/`gemini-3.1-pro-preview`/`gemini-2.5-pro`，实测慢挂的 `gemini-2.5-flash` 已从默认链移除；默认 Codex 链为 `gpt-5.4:medium → gpt-5.4:low → gpt-5.4-mini:medium → gpt-5.4-mini:low`
- 大输入阈值和分块策略可通过 `largeInput` 参数或环境变量覆盖：`SANDBOX_COUNCIL_LARGE_INPUT_ENABLED=0` 关闭，`SANDBOX_COUNCIL_LARGE_INPUT_THRESHOLD_CHARS` 控制触发阈值，`SANDBOX_COUNCIL_LARGE_INPUT_CHUNK_CHARS` 控制 chunk 大小，`SANDBOX_COUNCIL_LARGE_INPUT_OVERLAP_CHARS` 控制重叠字符数，`SANDBOX_COUNCIL_LARGE_INPUT_INDEX_CONTEXT_CHARS` 控制注入上下文的索引摘录长度
- 压力输入场景的正式模型调用超时可通过 `pressureModelTimeoutMs` 或环境变量 `SANDBOX_COUNCIL_PRESSURE_MODEL_TIMEOUT_MS` 覆盖；普通模型超时仍可用 `modelTimeoutMs` 或 `SANDBOX_COUNCIL_MODEL_TIMEOUT_MS` 覆盖。后台任务默认 deadline 已放宽到 45 分钟，可用 `SANDBOX_COUNCIL_BACKGROUND_MAX_RUN_MS` 覆盖

最小可用示例：

```json
{
  "mode": "design",
  "input": "讨论这个方案的风险和下一步",
  "participants": [
    {"id":"red","role":"红队，找漏洞","provider":"codex","model":"gpt-5.4"},
    {"id":"blue","role":"蓝队，给建设性方案","provider":"antigravity","model":"M132"}
  ],
  "moderator": {"id":"moderator","role":"主持人","provider":"codex","model":"gpt-5.4"},
  "maxRounds": 4,
  "background": true,
  "ownerId": "example-owner"
}
```

后台查询时不要只传 `taskId`；需要复用启动时返回的 `ownerId`：

```json
{
  "taskId": "council-xxx",
  "ownerId": "example-owner",
  "waitSeconds": 45
}
```

如果 council 已经在后台跑，主线程可以继续做不重叠的本地检查、读文件、构建或整理证据，等 council 返回后再合并观点；不要因为一次查询漏带 `ownerId` 就重新启动同一场审议。

常见错误：

- ❌ `"moderator": "gpt-5.4"`
- ✅ `"moderator": {"id":"moderator","role":"主持人","provider":"codex","model":"gpt-5.4"}`

安全边界：

- Antigravity provider 只走 `GetModelResponse`，不使用 Cascade
- `simpleScript` v1.10 只执行受限 Node/Python 子进程片段。Node 启用 permission、禁用字符串代码生成、无文件授权、短超时；Python 走 AST 审查、白名单安全模块、隔离临时目录、最小环境和短超时。默认 `language=node`，不是通用命令执行器
- v1.11 增加 provider 稳定性保护：`antigravity` 默认同源并发 2，`codex` 默认同源并发 2，`customOpenAICompatible` 默认同 `baseUrl/source` 并发 2；可用 `params.maxConcurrency` 或环境变量覆盖。HTTP 5xx/429、超时、空输出和 `GetModelResponse` 失败会按 `params.retries`/`params.retryBackoffMs` 做有限 retry
- v1.11 会识别常见截断/中止信号：OpenAI Responses `incomplete`、OpenAI-compatible `finish_reason=length`、Anthropic `stop_reason=max_tokens`、Gemini `finishReason=MAX_TOKENS/SAFETY`，并在 transcript 错误中显式说明
- v1.12.3 增加 provider fallback：`params.fallbackModels` 可传字符串数组，或 `{ "model": "...", "params": {...}, "supportsVision": false }` 对象数组。例如 Claude Opus 可 fallback 到 Sonnet；Gemini Pro high 可 fallback 到同模型 low 参数或 Flash。fallback 仅允许同 provider，不做跨供应商静默切换
- v1.12.4 增加 Codex 默认 fallback 和主持规则兜底：Codex 在未显式配置 `fallbackModels` 时按 reasoning 逐级减负再切到 `gpt-5.4-mini`；主持模型全部失败时，使用规则汇总已有参与者发言，避免无最终结论
- v1.12.5 增强复杂文件索引稳定性：Gemini CLI / Codex CLI 索引改为临时文件产物协议，不再要求完整索引走 stdout；宿主校验临时文件大小、标记和最短内容，并支持 CLI 模型链 retry/fallback。本地结构化兜底的 JSON/Markdown 也统一写入 `sandbox-data/temp/council-indexes`
- v1.12.6 增加 `geminiCli` provider：Gemini CLI 可像 Codex provider 一样作为正式参与者或主持人进入 council，默认保留 retry/fallback 链，响应同样写入 `sandbox-data/temp/council-model-calls` 临时文件后由宿主校验读取
- v1.12.7 增加大输入分块索引：`input`、`manualContext`、超长纯文本/CSV 文件会生成带 overlap 的临时 source/checkpoint/index 产物，transcript 记录 artifact 路径和覆盖质量，避免把全文直接塞进模型上下文
- v1.12.8 增加压力输入长超时：检测到大输入索引、复杂文件索引或图片时，正式模型调用自动使用 `pressureModelTimeoutMs`（默认 600s），后台任务默认 deadline 放宽到 45 分钟，并支持单模型 `params.timeoutMs` 覆盖
- v1.12.10 修复 council 后台 worker cwd 漂移：后台完成标记不再写入 `dist/council/sandbox-data` 错误目录；查询旧错位任务时会自动回收 legacy `done/progress`，避免误报“worker 已退出但未写入完成标记”
- v1.12.11 修复 Antigravity stdio 父进程 cwd 漂移：council 后台 task 根目录固定到 `mcp-sandbox/sandbox-data/temp/council-tasks`，并从旧 `process.cwd()` 与 `dist/council` legacy 目录回收 `spec/progress/done`。
- v1.12.12 修复 council 复杂文件索引卡住观感：Gemini CLI 索引临时目录改为 ASCII 安全路径，避免中文路径被 CLI 错解；检测到模型容量 429、workspace path rejected、AttachConsole failed 时会提前结束当前尝试并进入 fallback，同时后台进度会显示正在索引哪个文件和使用哪条 CLI 链路。
- v1.12.13 补齐 council 卡死兜底：`geminiCli` 正式参与者/主持链路复用 Gemini CLI 早退和孤儿进程清理；后台 worker 按 deadline 写入中断终态并退出，查询时发现 deadline 过期也会中断任务，避免长期停留在 running。
- v1.13.0 增加 Claude Code 显式链路：`smart_search(modelChain="claude-code"|"cc")` 可走本地 `claude` CLI；`sandbox_council` 新增 `provider="claudeCode"`，并记录 CC session/cost/model metadata。`auto` 仍只在 Antigravity/Codex 之间选择，不会静默调用 Claude Code
- v1.13.1 更新 Antigravity GetModelResponse auto 模型链：默认 `M132 → M20 → M18 → M16 → M36`；同步别名表，旧 `M37/M47/2.5 flash` 入口会转到当前可用占位符。复杂推理任务建议显式选择 `M16`
- v1.13.2 增加 Windsurf / WSF MCP 客户端兼容文档和 schema 防呆说明：WSF 通过 `http://127.0.0.1:14588/sandbox/mcp` 调用 Sandbox，不新增 `modelChain="windsurf"` 或 `provider="windsurf"`
- 以下版本记录中的 `test:*` 名称属于上游开发仓库内部回归测试；公开便携包不复制本机 fixture，接收方使用 `npm run test:portable` 做构建验证，并使用顶层 `design-tests/` 做 HTTP 基础功能验证。
- v1.13.3 增强 Codex 模型桥稳定性：`smart_search(modelChain="codex")` 默认改用低 reasoning 快速首选，并在可重试失败时按同 provider fallback 链降级；`sandbox_codex` 保持无默认自动重试以避免副作用
- v1.13.4 修复 `sandbox_exec` code/command 互斥校验：原 `=== undefined` 判定会把客户端传入的空串 `""` 误算成"已提供"，触发"必须二选一"错误；现改为非空判定（`length > 0`），空串归一为 `undefined` 往下传，顺手统一 handler/executor 两层口径。新增 `npm run test:exec-mutex` 5 用例锁回归。详见 `plans/Plan_9_fix_exec_mutex/`
- v1.13.5 修复 `webFetchText` redirect SSRF：direct backend 改为 `redirect:"manual"` 并对每一跳重新做公网校验，公网 URL 302 到 localhost/私网会被拒绝；显式 `backend=exa` / `backend=webFetcher` 在未证明逐跳私网校验前暂停。同步修复 Codex CLI 启动面，`sandbox_codex` 与 Codex model bridge 改为 `spawn(..., {shell:false})` raw argv，并新增 `npm run test:ssrf-redirect` / `npm run test:shell-injection`。
- v1.13.6 修复功能正确性问题：`execute()` 核心层统一 code/command 归一与互斥校验，`sandbox_batch` 增加 task index 参数错误定位；Antigravity LS 模型调用新增 detailed 错误、wall-clock 超时、HTTP 状态检查与 candidate 聚合；`sandbox_launch` 在写 spec/registry 前校验 cwd，并给 wrapper spawn error 落失败状态；command 模式内存监控改为递归 descendant tree 汇总。新增 `npm run test:batch-mutex` / `npm run test:council-antigravity` / `npm run test:launch-cwd`。
- v1.13.7 清理 P2/P3 设计风险：`smart_search` ESM 下改用 shellless `spawnSync` 探测 `rg`；background 超时向 runner/model bridge/provider 传播 `AbortSignal` 并清理 Codex 子进程；`sandbox_launch` registry 改为 per-task 文件并兼容 legacy `registry.json` tombstone；`sandbox_session` 总内存改为按 `maxMemoryMB` 额度预留；stderr 截断时 `tempFile` 保留 stdout/stderr 完整原文；缺失图片文件走 unreadable stub；同步修正 guide/status 文档。新增 `npm run test:smart-search-rg` / `test:background-abort` / `test:session-memory-reservation` / `test:exec-stderr-tempfile` / `test:council-missing-image`。
- v1.14.0 Plan_13 D-11：`sandbox_council` 新增 `provider="grok"`，复用 progrok API，支持 vision `image_url`、同源并发限制、显式同 provider fallback 和 fake server 回归测试
- v1.14.0 实现 Plan_13 P0/P1/P2：broker 关机 best-effort 落状态；council 历史清理、启动扫描和 checkpoint resume；普通 background tasks 写入 `sandbox-data/bg-tasks`，后端重启后可查询 done/error/interrupted。新增 `npm run test:council-maintenance` / `test:council-resume` / `test:bg-tasks-persist` / `test:bg-tasks-cleanup`。
- v1.15.0：本地 CLI 主名称迁移为 `antigravityCli`（`agy`），`geminiCli` 与旧 `SANDBOX_COUNCIL_GEMINI_*` 环境变量暂时兼容。复杂文件索引优先 `agy`，PPTX 始终走 `agy → 本地解析` 的隔离路径，其他结构化文件须显式开启才可由 Codex 兜底
- v1.15.1：Council 引入 manifest 制品追踪、终态制品回收与 quarantine/restore；补强 Abort、后台 resume、跨 worker 租约、子进程代理隔离和 terminal failure 处理。运行时根支持优先从 `SANDBOX_DATA_ROOT/temp` 解析，broker 部署不会默认把 Council 运行数据写回源码目录；自动 council GC 默认关闭，需显式设置 `SANDBOX_COUNCIL_AUTO_GC=1`
- v1.16.0：实现 Issue #13/#14。Sandbox backend 按64/1536/2048MB默认额度统一接纳本机任务，同时保留默认1024MB系统可用内存底线；压力时按owner公平等待并返回结构化退避，Session默认5个且可配置。exec、batch、Session与Codex改为流式保存完整stdout/stderr，小输出在100K估算token、2000行与1MiB响应线内直接返回，超预算返回6小时artifact、SHA256和头尾预览；移除200行、50000字符与Codex 30分钟schema硬上限。长期 launch 改用 detached bootstrap/worker 与原子 marker，Windows Codex 调用自动选择最新 bundled CLI，并新增只重拉Sandbox endpoint的安全脚本。
- v1.16.1：修复 1.16.0 把所有小输出也持久化并展示为 artifact 的回归。普通 inline 结果完成后立即删除执行期 spool，exec、batch、Session 与 Codex 不再追加 artifact 元数据；超预算、显式文件模式和中断恢复仍保留完整 artifact。`sandbox_status overview/gc` 增加 artifact 数量、payload、保留与无效统计，便于接收方检查和清理。
- v1.16.4：包含 v1.16.3 的输出预算、模型可见性、batch 总响应与孤儿 artifact 清理修复，并消除目录创建到 manifest 初始化之间的统计/GC 竞态；运行中 artifact 统一显示为未完成并受保护，不再短暂误报无效。
- v1.17.0：调度请求与进程树硬上限分离，Windows 使用 Job Object 对短命令和多层子进程实施内核级内存限制并返回可信峰值；接纳器同时参考物理内存、系统提交余量与 Windows 压力通知，在黄区继续放行小任务，跳过暂时不可接纳的队首大任务并为老请求渐进保留额度。接纳等待封顶 10 秒并定期上报进度；SDK 提供 MCP session 身份时会用作默认 owner，匿名同 owner 仍允许小任务绕过暂时放不下的大请求。新增 `npm run test:short-burst`，实测 20 路匿名短 PowerShell 可直接并行且均有真实峰值。
- v1.17.1：修复 4096MB 提交余量目标被误作全局红线的问题。新增默认 1536MB 紧急底线；中间黄区继续放行不超过 192MB、且接纳后仍守住紧急底线的小请求，重任务仍需守住 4096MB 目标线。状态与结构化错误同时展示目标线和紧急底线，新增 `npm run test:resource-admission` 锁定训练机低提交余量场景。
- v1.17.3：按事故附近压力数值回放修复低物理内存、提交空间充足时的小请求接纳；未观测预留仅在新鲜完整样本、低内存信号关闭和完整提交预算守住4096MB时按25%计入物理风险，未知采样不放行，观测抵扣逐租约封顶。launch增量异步维护、终态零重写、直接查询、有界尾读与启动恢复屏障；错误保留具体阻塞条件。增加压力回放、真实子进程与大注册表专项测试。
- v1.17.2：exact 搜索改为流式全局结果上限，索引扫描分批让出事件循环，后台取消会继续传到本地扫描及模型调用；Windows helper 缺失不再绕过 Job Object，cwd/helper/payload 启动错误与 commandStarted 契约分开，取消或超时会等待进程树清理后才释放调度额度，`runMs` 只统计命令实际运行阶段；五类执行工具共享默认 4096MB、服务端可配置的进程树参数天花板，整机接纳与紧急底线不变。新增 `test:smart-search-isolation`、`test:memory-limits` 和启动失败后下一调用回归。
- `webSearch` 现默认优先走 Exa MCP；Exa 失败或无结果时才降级到 360/Bing HTML fallback，并在结果里带降级说明。DuckDuckGo 当前环境常见 403/timeout，默认跳过，可传 `duckDuckGo=true` 强制尝试
- v1.12.1 补充 `sandbox_council` 参数防呆：schema 和文档明确 `moderator` 必须是对象，并给出最小 JSON 示例
- v1.12.2 补充 `sandbox_council` 后台查询防呆：启动返回会直接给出带 `ownerId` 的查询示例；README、Resource guide 和 schema 明确查询必须复用同一个 `ownerId`，避免误判任务丢失后重复启动
- `webFetchText` 现默认走 sandbox direct 安全路径，手动跟随重定向并逐跳拒绝 localhost / 私有地址；显式 `backend=exa` / `backend=webFetcher` 暂停，待补等价逐跳私网校验证明后再恢复

## 开发

```bash
npm install
npm run build
```

Agent 定点回归使用 Node.js >=24.12.0、完整开发依赖及 TS Worker 注册入口：

```bash
node --import ./tests/agent/local/file-operations-register.mjs --test tests/agent/local/context-native-headroom.mjs tests/agent/local/context-requirement-evidence.mjs tests/agent/local/context-requirement-lifecycle.mjs tests/agent/local/context-summary-instructions.mjs tests/agent/local/context-background-finish.mjs tests/agent/local/runtime-stop-epoch.mjs tests/agent/local/cleanup-reconciliation.mjs
```

`context-native-headroom` 的外置历史原件检查仅在设置 `CONTEXT_HEADROOM_ORIGINAL` 时执行，其余测试默认可独立运行。原件目录须含 `result.json`、`current-native-view.json` 和 `future-input-minimum-view.json`，身份断言可另设 `CONTEXT_HEADROOM_EXPECTED_CID`；这些本机原件不随源码发布。

## 相关文档

- LS-Principles.md — LS 进程原理
- LS-Update-Suggestion.md — LS 生命周期与双链路补充说明
