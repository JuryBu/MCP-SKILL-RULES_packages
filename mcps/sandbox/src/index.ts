#!/usr/bin/env node
/**
 * MCP Sandbox Server
 *
 * 代码执行沙箱，解决 Antigravity IDE 中 run_command 的痛点。
 *
 * MCP 工具：
 *   - sandbox_exec: 执行代码片段或系统命令（硬超时、内存限制、输出截断、分段计时）
 *   - sandbox_read: 轻量只读本机小文件、大小/修改时间与单层目录（免起命令行）
 *   - sandbox_session: 持久 REPL 会话（变量状态跨调用保持）
 *   - sandbox_batch: 一次调用并行执行多任务
 *   - sandbox_status: 查看系统状态（环境、GPU、资源、会话）
 *   - sandbox_codex: Codex CLI 专用调用（后台模式、报告检查、进程树清理）
 *   - sandbox_launch: 长任务脱离执行（模型训练、大规模数据处理，进程独立于 MCP）
 *   - smart_search: 三模式代码搜索（exact/fuzzy/smart，支持后台与模型链路）
 *   - sandbox_council: 多模型审议（主持模型控节奏、有限工具、讨论副本落盘）
 *   - sandbox_agent: 外部 API 模型会话与 Agent Server 控制
 *   - sandbox_grok: 现有 Progrok 链路的 Agent 会话入口
 *   - sandbox_opencode: 本机 OpenCode 独立任务和续聊
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { isParentAlive, checkParentAliveWithTolerance, isAntigravityLS, logStdinEvent, touchActivity, getIdleTime, hasNewerSiblingInstance } from "./lifecycle.js";
import { ensureDataDirs, cleanOldTempFiles } from "./temp-store.js";
import { cleanExpiredOutputArtifacts } from "./output-artifact-store.js";
import { detectEnvironment } from "./env-detector.js";
import { closeAllSessions } from "./session-manager.js";
import { cleanOldBgTasks, restoreBackgroundTasksOnStartup } from "./background-tasks.js";

// 工具注册
import { registerExec } from "./tools/exec.js";
import { registerRead } from "./tools/read.js";
import { registerSession } from "./tools/session.js";
import { registerBatch } from "./tools/batch.js";
import { registerStatus } from "./tools/status.js";
import { registerCodex, cleanupCodexTasks } from "./tools/codex.js";
import { registerLaunch } from "./tools/launch.js";
import { registerSmartSearch } from "./tools/smart-search.js";
import { registerCouncil } from "./tools/council.js";
import { registerAgent, cleanupAgentClients } from "./tools/agent.js";
import { registerGrok } from "./tools/grok.js";
import { registerOpenCode, cleanupOpenCode } from "./tools/opencode.js";
import { cleanOldCouncilTasks, scanCouncilTasksOnStartup } from "./council/background.js";
import { runCouncilArtifactGc } from "./council/artifact-gc.js";
import { initParentLs } from "./ls-client.js";
import { coldWorkerMode } from "./cold-worker-mode.js";
import { registerColdWorkerControl } from "./cold-worker-control.js";

// === 进程生命周期 ===
// ppid 绑定：与父 LS 进程同生共死（每 30s 检测一次）

// 创建 MCP Server 实例
const serverVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
if (typeof serverVersion !== "string" || !serverVersion.trim()) throw new Error("Sandbox package version is missing");
const server = new McpServer({
    name: "sandbox-mcp-server",
    version: serverVersion,
});

if (!coldWorkerMode) {
    registerExec(server);
    registerRead(server);
    registerSession(server);
    registerBatch(server);
}
registerStatus(server);
if (!coldWorkerMode) {
    registerCodex(server);
    registerLaunch(server);
}
registerSmartSearch(server);
registerCouncil(server);
registerAgent(server);
registerGrok(server);
registerOpenCode(server);
if (coldWorkerMode) registerColdWorkerControl(server);

// === 使用指南 Resource ===
server.resource(
    "guide",
    "sandbox://guide",
    {
        description: "MCP Sandbox 完整使用指南",
        mimeType: "text/plain",
    },
    async () => ({
        contents: [
            {
                uri: "sandbox://guide",
            text: `# MCP Sandbox v${serverVersion} 使用指南

默认实时水位调度：实际物理/提交余量和Windows压力信号决定接纳，不再因1536MB预估记账或2048MB总观测线单独拒绝；显式24MB按24MB记账。已开始任务经过默认1秒启动观察窗口、被后续系统采样覆盖后退出预估扣账；新增观测增长继续保留到下一采样。小请求在黄色水位继续前进，红色水位、过期采样和恢复未完成仍暂停新执行。单进程树maxMemoryMB硬保护不变。错误正文与结构化结果同时解释有效请求、真实阻断和水位。SANDBOX_ADMISSION_MODE=fixed仅供显式选择旧额度模式。

参数与判断：memoryRequestMB合法范围为16～maxMemoryMB，显式24MB不会提升；普通工具省略时取min(硬上限,max(64,ceil(硬上限/4)))，Codex使用其单独配置的默认请求。admission_timeout只证明启动前等待超时，先看admissionDecision.blockedBy：水位、过期/不完整采样、后台恢复和显式fixed额度是不同原因。按有效retryAfterMs最多重试一次，不为排队而盲目低报估计；memory/execution_timeout等已启动失败先核对副作用。

局部限制：batch仍有本次maxParallel与maxTotalMemoryMB预算，Session仍有会话数和请求总额限制；它们不代表系统缺内存，实时水位模式没有移除这些可配置工具限制。短命令优先exec/batch，持久资源显式传ownerId，不清理他人会话。长任务采用后台taskId，Codex宿主按30～45秒短轮询，不超过60秒。当前会话可能缓存旧说明，实际版本以新连接的tools/list与sandbox://guide为准，不因刷新说明重启整个Codex。

## sandbox_opencode — 调用本机 OpenCode

只在已获准使用外部模型时调用，先确认所选模型、可外发内容、任务范围和费用。安装支持 v2 的 OpenCode 后，使用本机已登录的模型；不在请求里传密码。未安装时其它工具照常可用。

先用 opencode models --standalone 核对本机模型名称；能列出不等于有余额或服务空闲。新提问填当前对话的稳定 ownerId（不能填 global）、可信项目绝对路径 cwd、prompt 和 model（provider/model 或 provider/model#variant）。ownerId 用于本机协作，防止误接别人任务，不是身份认证。默认 mode=read；仅获准编辑时用 workspace。只开放 glob 定位和 read 读取，workspace 另允许文件编辑；仍须符合项目规则。需要手动审批的操作会直接拒绝，不开放全文 grep、命令、网页、子代理或移除工作树。只选择可供模型读取且不含敏感材料的项目。

默认后台执行，建议每次新提问先指定唯一 requestId。收到 taskId 后，用原 ownerId 和 taskId 调 action=status 查询或 action=cancel 取消；没收到 taskId 可改传原 requestId，两者只填一个。断联或结果未知，先用 status、waitSeconds=30 核对原消息。暂未查到不等于没发出，不能用 run 查单。等待 0–45 秒，到期不终止任务，0 仅查本地。长回复用返回的 nextResponseOffset 作为下一次 status 的 responseOffset，直至没有下页。

任务显示 succeeded 表示模型已回复。先看工具失败次数和文件修改回执。即使文件修改成功，此入口也不能运行命令做验收。请在原项目核对实际改动范围，运行对应的测试或实际入口后再交付。

确认终态再续做：保留原 ownerId、cwd、mode 和回执里的 sessionId，换新的 requestId；换目录或读写权限请省略 sessionId 新开会话。已经写入的文件先核对，只补没做完的部分。同一调用方、权限和目录可短时复用独立本机服务。空闲最多保留一份，最长 60 秒；内存紧张会提前回收空闲服务，standalone=true 用后即回收。不会接管手动窗口。启动排队超时或排满时至多自动再等一次，不重投已发出的任务。出现 503 等原生退避提示时可查询或取消，不要另外发一次相同任务。

## 外部模型与 Sandbox Agent

普通辅助工作继续使用宿主原生子代理和工具；用户指定或任务确需外部API模型时，使用sandbox_agent、sandbox_grok或Council API模式。人工CLI的npm bin名为sandbox_agent，与MCP共用独立Agent Server。此处说明源码接口，已安装能力由server.info和新连接tools/list核对。

sandbox_agent显式传callerHost/callerConversationId/action/params，前两项为外部主调用方身份，params.conversationId为Agent会话。公共schema定义运行参数，action与正式RPC同名；server.describeMethod可查看各方法嵌套字段与最小示例（含profiles.put/models.declare等，usage.more返回如profiles.put#update等补充分页方法名）。Agent Server已运行时，11项纯本地无副作用只读元信息查询（server.info/server.describeMethod/server.tools.list/profiles.list|get|validate/models.list|get/budgets.listLimits|get/conversations.list）由Rust原生直连免启Node冷工、不受黄灯256MB冷桥排队阻塞；红灯/低内存态、服务首次冷起与写/重调用仍严格走256MB接纳闸（可用SANDBOX_AGENT_DIRECT_READ=0强制退回冷桥）。sandbox_grok选择已有protocol=progrok配置，多配置时显式选profileId；创建、更新会话或runs.start可选modelId，查询、交互和取消沿原执行身份。

生图支持Gemini与OpenAI官方Images API：OpenAI官方direct openai_responses配置下白名单内gpt-image-2.6-sunburst/flare无需另配profile、文本窗口或maxOutputTokens，直接走Images API（按回执计费入口用runs.startInteractive且免传budget，正式runs.start只接受有界金额不直接塞costMode）；直生图将模型放options.modelId、设options.toolsEnabled:false、官方snake_case参数放options.parameters（如background:"transparent"、output_format:"png"、quality:"high"|"xhigh"|"max"、size:"1024x1024"、n:1，显式支持xhigh/max不默认提高，亦支持complexity、moderation及webp/jpeg的output_compression）；本轮无附图走generations，明确附带参考图走edits（最多16张、守附件限额，不自动带回历史图），输出原图查artifact（SVG暂拒、GIF需预览权限）；文字主模型（须有完整上下文/工具声明）默认不开启生图工具，需单次生图时仅当次显式传options.imageGeneration（如{model:"gpt-image-2.6-flare",action:"generate",background:"transparent",output_format:"png"}，且须当次同传options.toolsEnabled:true与options.tools:[]，图片费独立待核）；目录过期时models.get/list会返catalogGuidance提示先按原profileId做models.refresh。

普通资料按当前账号已有权限读取，写入限批准根及动作声明的路径，危险动作交主调用方批准。CLI新建默认归档，写入根默认当前工作目录，可重复--write-root。控制文件和凭据由可信核心保护，命令和共享工具遵守同一任务规则；可靠检测命中本机禁止动作时保留错误并暂停，交主调用方处理。

内部子任务默认关闭，明确启用后最多一层，主调用方指定模型、推理强度、冻结规则、写入范围和预算。模型规则优先options.modelRulesRef，未提供时取API Profile的globalModelRulesRef；明确提供但无效时返回错误。内部模型禁止递归调用模型工具。

先查看脱敏profile与精确model目录，模型和推理强度分别按实际参数声明选择。执行需要有限根预算及供应商跨任务累计上限；Council的provider=api选择已有profileId/model/params/budget，只讨论准备好的材料并关闭执行工具。

费用默认hard，旧累计额度省略amountMode时保持原定义和回执。只有新累计额度definition.amountMode=estimated与本次根budget.costMode=estimated同时显式时才按估计运行；单次实际费用可能超过估计，完整入账并按累计阈值停止新增。在estimated累计额度下，费用未知或未结算时，原预留保留，其它根任务也停止新增预留和派发。CLI用budget configure-limit --amount-mode estimated设置新额度；已有额度ID切换模式须另建ID。Progrok的max_tokens约束可见输出，完整计费上界缺失时hard会在发送前返回具体缺项。

模型请求断线后，核心按条件查单或在预算内有限重连；仍未知时沿原clientCommandId、conversationId、runId、expectedRunEpoch及预算查回，不重复提交收费或副作用动作。原outcome_unknown执行的本地工作和所属资源确认释放后，主调用方可显式runs.cancel(acknowledgeUnknown=true)结束本地等待。waitEnded=true时CLI仍返回7，原结果、副作用与费用未知状态及预留继续保留；旧error回执保持，新确认使用独立稳定命令号，新任务另行明确提交。

保存方式为temporary、ttl（显式时长）与archive。保存策略变更先预览再确认，普通权限更新按当前版本及空闲资源检查执行。BPC（后台渐进压缩）依次取会话压缩模型、API全局压缩模型、当前任务模型，未另配时自动降思考档并收窄摘要输出以兼顾质量与速度；也可通过conversations.create/update的options.compressionModelSelection与contextPolicy.localContextWindowTokens按单对话精细定制，并用conversations.context查看生效参数与调优提示。服务端已配event-hooks.json时，MCP发起的runs.start/startInteractive默认自动发射6态事件sandbox.run.<state>（无需每次手开，关闭传onTerminalEvent:{enabled:false}；订阅local_event匹配直接写顶层callerHost/callerConversationId，勿加payload.前缀）。查进度与结果首选runs.observe(view="summary"或"tail")（稳控10KiB内且含run.metrics与run.compaction），查近期对话首选conversations.export(format="markdown",lastRounds=5)（默认omit省略思考、fold折叠工具输出，支持thoughtMode/toolOutputMode/jsonl）。完整原文、图片及原生响应引用在所选保存生命周期内保留，用history和artifact命令查回原件。

完整命令、字段和恢复示例见[CLI使用说明](src/agent-cli/README.md)。目标终端IME、字体与实体操作链，以及各真实供应商的模型能力，按对应版本与实际环境分别验收。

## 核心优势（vs run_command）
| 功能 | run_command | sandbox |
|------|-----------|---------|
| 执行代码 | 需写临时文件 | 直接传 code 字符串 |
| 超时处理 | 可能卡死 | 硬超时自动杀进程树 |
| 内存保护 | 无 | 自动监控+超限杀 |
| 输出管理 | 全量返回 | 截断/tail/head/silent |
| 大输出 | 爆上下文 | 自动写临时文件 |
| 多任务 | 逐个调用 | batch 一次并行 |
| 有状态 | 无 | REPL 会话 |
| 失败原因 | 不清晰 | killed + killReason |

## 快速上手

### 执行代码（最常用）
sandbox_exec(code="print('hello')")
sandbox_exec(code="console.log(1+1)", language="node")

### 执行系统命令
sandbox_exec(command="pip install pandas")
sandbox_exec(command="npm run build", cwd="/path/to/project")
sandbox_exec(command="dir /b *.ts", language="cmd")  # 显式指定cmd

⚠️ command 模式智能 Shell 派发（v1.6）:
- 含 && 或 || 的命令 → 自动用 cmd.exe（PS 5.1 不支持这些操作符）
- cd/pushd path && cmd → 自动拆分为 cwd + command
- 显式 language: cmd/bash/powershell → 用对应 shell
- 普通命令 → PowerShell（UTF-8 兼容好）
不再需要担心 PowerShell && 兼容问题！

### 持久 REPL 会话
sandbox_session(action="start") → 得到 sessionId
sandbox_session(sessionId="py-001", code="x = 42")
sandbox_session(sessionId="py-001", code="print(x)")  # 输出 42

### 并行执行
sandbox_batch(tasks=[
  {code: "print(1+1)"},
  {code: "console.log(2+2)", language: "node"},
  {command: "echo hello"}
])

## 工具详细参数

### sandbox_read — 轻量只读本机文件/大小/目录（v2.2.2+）
直接读本机小文件、查大小/修改时间和单层列目录，无需启动 PowerShell/CMD，也不走命令排队。仅接受普通本机绝对路径（拒绝父目录跳转、链接、设备、网络路径和受保护名称；请选已下载本地文件，Windows 独立 Node 兼容入口仅支持系统盘）：
- action="text"（默认）：支持 2 MiB 以内 UTF-8 文本，自动去掉开头 UTF-8 BOM 并保留原换行；每页最多 8192 字节，支持 startLine（从 1 起）或 offset（原文件 UTF-8 字节位置，从 0 起）二选一，limit 默认 100、最大 300。
- action="stat"：查类型（file/directory）、sizeBytes 和 modifiedAtMs（不分页，不可传 offset/limit/ifVersion）。
- action="list"：单层列举目录，按 UTF-8 文件名排序，最多扫描 8192 项，支持 offset（项位置）与 limit（默认 100、最大 300，每页同样受 8192 字节约束）。
- 续读与一致性：hasMore=true 时带回 offset=nextOffset 续读；续页可加 ifVersion=上页返回的 version，text 取 content 原样拼接；若文件内容或目录清单发生变化会报 READ_CHANGED 提醒从首页重读（不传仍可按 offset 续读）。

### sandbox_exec — 执行代码/命令
| 参数 | 默认 | 说明 |
|------|------|------|
| code | - | 代码字符串（和 command 二选一） |
| command | - | 系统命令（和 code 二选一） |
| language | python | python/node/powershell/cmd/bash(需GitBash) |
| cwd | 当前目录 | 工作目录 |
| env | - | conda:名称 / venv:路径 |
| timeout | 30000 | 命令执行超时(ms)，0 表示不主动限制 |
| maxMemoryMB | 256 | 进程树提交内存硬上限(MB)，服务端默认允许最高4096；Windows 在命令恢复运行前挂入 Job Object |
| maxOutput | 自动 | 调用方希望的内联字符预算；元数据预留另计，不填时由 100K 估算 token、2000 行和 1MiB 响应线共同决定 |
| outputMode | full | full/tail/head/silent |
| tailLines | 20 | tail/head 取多少行 |
| maxLines | - | 调用方希望的内联行数预算；超过时返回头尾预览并保留完整 artifact |
| gpu | false | 允许GPU（设置CUDA_VISIBLE_DEVICES） |

### sandbox_session — 持久 REPL
| action | 说明 |
|------|------|
| start | 创建会话（返回 sessionId） |
| exec | 执行代码（需 sessionId + code） |
| status | 查看会话内存/运行时间 |
| close | 关闭会话 |
| list | 列出所有活跃会话 |
默认最多 5 个会话、单会话 256MB、合计预留 1536MB、空闲 5 分钟自动关闭，均可通过 SANDBOX_SESSION_* 环境变量调整；支持 ownerId，未传按 global 兼容，同一 session 的并发 exec 会串行排队

### sandbox_batch — 并行执行
- tasks: 最多20个，每个含独立的 code/command/timeout/maxMemoryMB
- parallel: true(默认)/false
- maxParallel: 默认3
每个任务独立计时、独立超时、独立内存限制，某任务失败不影响其他

### sandbox_status — 系统状态
- overview: CPU/RAM/VRAM + 资源调度 + 单任务内存配置 + 事件循环延迟 + 后台任务 + 活跃会话 + 临时文件 + 输出 artifact 数量与 payload
- envs: Python/Node/conda/bash/CUDA 环境列表
- gpu: GPU/CUDA/DirectML 详情
- gc: 清理过期临时文件与过期输出 artifact，并报告清理、保留和无效数量

## 返回值关键字段
| 字段 | 含义 |
|------|------|
| exitCode | 退出码（0=成功） |
| elapsed | 执行耗时 |
| killed | 是否被强制杀 |
| killReason | timeout/memory/vram/crash |
| peakMemoryMB | 内存峰值（短进程<200ms可能为0） |
| truncated | 输出是否被截断 |
| tempFile | 保留 artifact 时的 manifest 路径；普通 inline 为 null |
| timing | （v2.2.2+）structuredContent.timing 含脱敏随机 traceId、不重叠串联耗时（dispatchMs/preflightMs/admissionWaitMs/prepareMs/runnerSpawnMs/processRunMs/stopWaitMs/outputCollectMs/totalMs，覆盖到收完输出）及 runnerDetail（已包含于运行/停机内，勿与顶层相加）；interpreterStartupSeparable=false 表示解释器启动与脚本首行不可拆分，未观测阶段留 null；超时首行简短附停止等待耗时 |

## 使用技巧
1. **sandbox 可替代 run_command**：sandbox_exec(command=...) 可执行所有非交互式命令，自动继承 PowerShell 环境，且有超时保护、内存限制、输出截断。解决了 Antigravity 中 run_command 的输出检测不到问题
2. 需要装包后立即用：用 sandbox_session 保持环境
3. 同时装多个依赖：用 sandbox_batch 并行
4. 大量输出：设 outputMode="tail" + tailLines=10
5. 只关心成功/失败：设 outputMode="silent"
6. 编码安全：自动设置 PYTHONIOENCODING=utf-8，中文/emoji 无忧
7. 仅允许该入口的宿主调用独立 Codex CLI 时使用 sandbox_codex（不适用于仅接收已登记桌面回合的入口）
8. **输出去重**：连续重复的 stderr/stdout 块自动折叠为 [× N 重复]，节省上下文
9. **行数限制**：设 maxLines=30 控制输出行数，超过时保留头尾、折叠中间
10. **外部命令（pip/git/npm 等）**：如遇 PS NativeCommandError，设 language="cmd" 可避免
11. **PowerShell 兼容性**：PS 5.x 不支持 &&（用 ; 替代），& 需转义或设 language="cmd"

## sandbox_codex — Codex CLI 专用调用

仅供允许该入口的宿主。独立任务不能使用仅接收已登记桌面回合的入口；codex_route_mismatch 表示任务未启动。运行失败时按 error.classification 区分本机未接纳、上游故障、断线与未知，先查原回执，勿自动重投。

调用 Codex CLI 执行审核/生成/重构等长时间任务。

**核心优势**：
- 后台模式（background=true）：启动后立刻返回 taskId，不阻塞
- 自动处理 --dangerously-bypass-approvals-and-sandbox
- 自动检查报告文件生成状态
- stderr 智能过滤（去除 MCP 调试日志）
- 上下文保护（有报告文件时压缩 stdout）
- 进程树自动清理，无孤儿残留

**同步模式**（短任务/向后兼容）：
sandbox_codex(prompt="简单任务", outputFile="报告.md")

**后台模式**（推荐，长任务不阻塞）：
sandbox_codex(prompt="请阅读 任务.md 并执行", outputFile="报告.md", background=true)
→ 返回 taskId，然后：
sandbox_codex(action="check", taskId="codex-001", waitSeconds=45)  — 等待最多45秒后查看（Codex宿主短轮询）
sandbox_codex(action="kill",  taskId="codex-001")  — 终止任务
⚠️ action="wait" 会阻塞MCP直到完成，仅限短任务/调试

**参数说明**：
| 参数 | 默认值 | 说明 |
|------|--------|------|
| prompt | (启动时必须) | 任务提示词 |
| outputFile | 无 | 报告输出路径 |
| background | false | 后台模式，立刻返回 taskId |
| action | 无 | check（推荐）/wait（⚠️阻塞）/kill |
| taskId | 无 | 后台任务 ID（action 时必须） |
| **waitSeconds** | 无 | **check前等待秒数（1-300），Codex宿主建议30～45秒，不超过60秒** |
| cwd | 当前目录 | 工作目录 |
| timeout | 0(无超时) | Codex 子进程执行超时(ms)，不再限制为 30 分钟 |
| model | 无 | 指定模型（-m 参数），不传使用默认 |
| configOverrides | 无 | -c 配置覆盖 |
| maxOutput | 1MiB | MCP 内联展示预算；普通小输出直接返回且不保留 artifact，超预算或中断恢复才保留完整 artifact |
| image | 无 | 图片文件路径（-i），让 Codex 看截图 |
| json | false | JSONL 事件流输出（--json） |
| outputSchema | 无 | JSON Schema 文件路径，约束输出格式 |
| enableFeatures | 无 | 启用 feature flags |
| disableFeatures | 无 | 禁用 feature flags |
| review | false | 启用 exec review 代码审查模式 |
| uncommitted | false | review: 审查未提交变更 |
| base | 无 | review: 对比 base 分支 |
| commit | 无 | review: 审查特定 commit |
| title | 无 | review: 审查标题 |

## sandbox_launch — 长任务脱离执行

适合模型训练、大规模数据处理等需要数小时~数天的任务。
进程完全独立于 MCP，关闭 IDE、换对话、MCP 重启都不影响。

**启动**：
sandbox_launch(command="python train.py --epochs 100", cwd="D:/Projects/MyModel")
→ 返回 taskId + PID + 日志路径

**终态事件自动唤醒（v2.2.1+，推荐！告别 timer 反复轮询）**：
适合 Rust/Go/Android/C++ 编译、长单测、模型训练等长命令。先在 sandbox_status(action="overview") 核对 launch.terminalEvents.registeredSinks 包含 native，再按「先订阅、后启动」两步执行（防短任务竞态）；每次编译换独有 topic 并通过 callerHost/callerConversationId 过滤，避免多对话照抄同一示例互抢触发次数：

第 1 步（先订阅一次通知；Codex 宿主把 caller.host 与 match 中的宿主值改为 codex，allowed_emitters 保持 antigravity:sandbox-launch 不变）：
  communication_events(
    action="subscribe",
    alias="build-rust-<本次短号>",
    provider="local_event",
    source={
      topic_pattern: "sandbox.launch.rust.<本次短号>",
      allowed_emitters: ["antigravity:sandbox-launch"]
    },
    match={
      conditions: [
        { field: "callerHost", op: "eq", value: "antigravity" },
        { field: "callerConversationId", op: "eq", value: "<本对话ID>" }
      ]
    },
    max_triggers=1,
    coalesce_ms=0,
    notify_mode="instant",
    delivery_policy="next_model_boundary",
    caller={ host: "antigravity", conversation_id: "<本对话ID>" }
  )
  （说明：忙着干活也要及时收件用 next_model_boundary；希望把手头事做完、等彻底空闲再自动把对话叫回来用 when_idle。）

第 2 步（启动长命令并开启 onTerminalEvent，topic 与 callerHost/callerConversationId 与上一步完全一致）：
  sandbox_launch(
    action="start",
    ownerId="<本对话ID>",
    cwd="<项目绝对目录>",
    command="cargo build --release -j 1",
    memoryRequestMB=512,
    maxMemoryMB=4096,
    onTerminalEvent={
      enabled: true,
      sink: "native",
      topic: "sandbox.launch.rust.<本次短号>",
      callerHost: "antigravity",
      callerConversationId: "<本对话ID>"
    }
  )

收到唤醒后，拿原 ownerId 与通知摘要里的完整 taskId 调 sandbox_launch(action="status", ownerId="<本对话ID>", taskId="<taskId>", tailLines=30) 查真实退出码与日志，用完（或启动前被拒）拿原 caller 与 subscription_id 调 communication_events(action="unsubscribe") 收尾。
注意事项：
- 云端编译/提交类命令若本地提交完立刻退出，收到的是本地「提交结束」而非远端编译完成；请让本地命令阻塞等待远端终态，或单独对接远端完成通知。
- 事件仅携带脱敏结构化状态（taskId/ownerId/traceId/status/terminalState/exitCode/signal/durationMs/peakMemoryMB/memoryLimitHit/terminalConfirmed/errorCode），绝不外发绝对 cwd、完整命令、日志或凭据；terminalConfirmed=false 表示未获终态确认证据，须先查原任务。
- 若本机未配置 comm-core.exe，普通任务（未传 sink="native"）仍正常执行，可继续按 status/waitSeconds 查询。

**查看进度**（配合 waitSeconds 避免频繁轮询）：
sandbox_launch(action="status", taskId="launch-001", tailLines=5, waitSeconds=45)
→ 等 45s 后返回日志尾部（任务完成时提前返回）

**其他操作**：
sandbox_launch(action="kill", taskId="launch-001")  — 终止
sandbox_launch(action="list")  — 列出所有任务
sandbox_launch(action="clean")  — 清理已完成任务（待发终态事件的任务会自动保留凭据直至发完）

**参数说明**：
| 参数 | 默认值 | 说明 |
|------|--------|------|
| command | (启动时必须) | 要执行的命令 |
| cwd | 当前目录 | 工作目录 |
| logDir | sandbox-data/launches/ | 日志存放目录 |
| action | 无 | start/launch/status/kill/list/clean |
| taskId | 无 | 任务 ID（status/kill/clean 时使用） |
| tailLines | 10 | status 显示日志尾部行数 |
| waitSeconds | 无 | status 前等待秒数（0-300） |
| onTerminalEvent | 关闭(opt-in) | 终态事件唤醒配置：{ enabled: true, topic?, events?, sink?, traceId?, callerHost?, callerConversationId?, metadata? } |

**与 sandbox_codex 的区别**：
| | sandbox_codex | sandbox_launch |
|--|---------------|----------------|
| 适用 | Codex CLI（≤30min） | 任意长任务（无限制） |
| 进程归属 | MCP 子进程 | OS 独立进程 |
| 注册表 | 内存态（MCP 重启丢失） | 磁盘 JSON（持久化） |
| 输出 | 内存缓冲 | 日志文件 |

## 进程生命周期（v1.5+）

MCP 进程与父 LS 进程绑定（ppid），与窗口同生共死：
- **不再有超时自杀**：只要窗口开着，sandbox 就永远不会自行退出
- **窗口关闭时自动清理**：30s 内检测到父 LS 消失，自动 cleanup + exit
- 双保险：stdin 管道断裂（秒级）+ ppid 轮询检测（30s 兜底）
- launch 任务不受影响：进程独立于 MCP，窗口重启后可用 list 找回
- Codex HTTP broker 环境下由共享 broker 管理后端生命周期，不按“同工具新实例杀旧实例”清理
- sandbox_launch 是显式长期资源；status/kill/clean 支持 ownerId，并用 exit marker + PID 创建时间/命令特征避免 PID 复用误杀

## smart_search — 智能代码搜索（v1.7+）

⚠️ **禁止使用 IDE 内置的 grep_search!** 所有代码搜索必须使用 smart_search。

三模式：
- **exact**: ripgrep 精确匹配（支持正则、上下文行、文件过滤）
- **fuzzy**: tree-sitter AST 符号 + fuse.js 模糊搜索
- **smart**: 语义搜索（Antigravity LS / Codex 双链路）

| 参数 | 默认 | 说明 |
|------|------|------|
| query | (必须) | 搜索内容 |
| mode | (必须) | exact/fuzzy/smart |
| searchPath | (必须) | 搜索根目录 |
| includes | - | 文件类型过滤 ["*.ts"] |
| excludes | - | 排除目录/文件 |
| maxResults | 50 | 最大结果数 |
| caseSensitive | false | exact: 大小写敏感 |
| isRegex | false | exact: 正则模式 |
| matchPerLine | true | exact: 行级/文件级 |
| context | 2 | exact: 上下文行数 |
| files | - | smart: 指定文件+范围 |
| modelChain | auto | smart: 模型链路，auto/grok/antigravity/codex/claude-code/cc；未填回退到 chain |
| chain | auto | 兼容旧参数：smart 模型链路，modelChain 未填时使用 |
| background | smart默认true | smart 单查询默认后台，先返回 taskId；设 false 可强制前台 |
| taskId | - | 查询后台 smart_search 任务 |
| waitSeconds | 0 | 查询后台任务时等待秒数 |
| ownerId | global | 后台任务归属 ID |
| **queries** | - | **批量查询数组，内部并行（v1.8+）** |

说明：
- exact / fuzzy 完全不受 modelChain/chain 参数影响，行为保持不变
- modelChain=auto：按 Grok → Antigravity → Codex 自动选择；Grok 通过本机 progrok OpenAI-compatible API（默认 http://127.0.0.1:18645）调用；不会自动调用 Claude Code CLI，避免静默消耗额度
- modelChain=grok：强制走 progrok API；不可用时直接报错，不静默降级。SANDBOX_PROGROK_AUTOSTART=1 才会尝试自动启动 proxy；SANDBOX_PROGROK_PATCH=1 才会写入 progrok ProxyAgent patch
- smart_search 的 Grok 三阶段默认传 reasoning_effort=low；可用 SANDBOX_PROGROK_REASONING_EFFORT / SANDBOX_SMART_GROK_REASONING_EFFORT 覆盖。progrok 超时、截断、429、5xx 时会在 Grok 桥内用 fallback 模型重试一次，默认 grok-4.20-non-reasoning，可用 SANDBOX_PROGROK_FALLBACK_MODEL / SANDBOX_SMART_GROK_FALLBACK_MODEL 覆盖；max_tokens 保持 4096
- progrok 可用性探测默认 8s、瞬态失败重试 1 次，且响应必须包含 ok 才算可用；可用 SANDBOX_PROGROK_PROBE_TIMEOUT_MS / SANDBOX_PROGROK_PROBE_RETRIES 覆盖，避免 Clash/progrok 短暂波动时过早降级到 Codex
- modelChain=antigravity：强制走 Antigravity LS；未发现可连接 LS 时直接报错
- modelChain=codex：强制走 Codex CLI bridge；未发现 codex 时直接报错。短同步模型桥默认用 gpt-5.5 low + fast，并在超时、429/5xx、连接中断、空输出等可重试错误时按同 provider fallback 链降级到 gpt-5.4 low / gpt-5.4-mini low
- modelChain=claude-code/cc：显式走本地 Claude Code CLI；未发现 claude 时直接报错。默认有小额预算保护，适合作为人工确认后的末端 fallback 或 CC 兼容验证
- Windsurf/WSF 只是 MCP 客户端与对话数据来源，不提供 sandbox 模型链路；modelChain=windsurf 不在 schema 中，应被拒绝
- modelChain 未填写时使用 chain，两者都未填写时使用 auto；chain 仅作为模型链路兼容参数保留，不代表数据链路，也不会引入 dataChain
- 大目录或长文件的 smart 单查询默认 background=true；调用方会先拿 taskId，再用 smart_search(taskId="...", waitSeconds=30-45) 轮询
- smart_search 后台任务带 deadline/timedOut，默认 15 分钟超时标记 error；任务状态会写入 sandbox-data/bg-tasks，后端重启后仍可用 taskId 查询，仍在 running 的旧任务会标记为 interrupted
- smart 自动定位默认最多分析 12 个 SearchUnit，可用 maxResults 或 SANDBOX_SMART_DEFAULT_MAX_RESULTS 覆盖；索引阶段先走模型 JSON 索引，失败后拆段 retry，再退化到本地 fuzzy；候选较多时，broad 阶段会跳过完全没有本地证据的 unit，并通过 SANDBOX_SMART_LOCAL_EVIDENCE_EXPLORATION_UNITS 保留少量探索名额；deep 阶段默认最多深挖 8 个 yes/maybe unit，可用 SANDBOX_SMART_DEEP_MAX_UNITS 覆盖
- files[].range 支持 "620-650" 与 "#620-650" 两种写法；无法识别的 range 会回退全文传给模型
- 批量搜索时，顶层 modelChain 可作为默认值，queries[i].modelChain 可单独覆盖；未填时按 chain 兼容规则回退

**批量搜索**（解决 MCP 串行瓶颈）：
顶层 mode/searchPath 为默认值，queries 中可单独覆盖：
smart_search(mode="exact", searchPath="src/", queries=[
  {query: "handleRequest"},
  {query: "parseConfig"},
  {query: "UserService", mode: "fuzzy"},
  {query: "鉴权逻辑在哪里", mode: "smart", modelChain: "codex"}
])
exact/fuzzy 最大并发 5，smart 限并发 2

## sandbox_council — 多模型审议（v1.9+）

用于红蓝黑队讨论、设计审议、做题后审议、实验结果复盘和 Guard 式检查。

核心约束:
- participants 只能发言，不能直接调用工具
- moderator 主持模型决定继续、调用工具、点名补充或 TERMINATE
- Antigravity provider 只走 GetModelResponse，不使用 Cascade
- 本机服务或凭据可用时，推荐常用链路是 antigravityCli（本地 Antigravity CLI / agy，Gemini 系列）或 grok（本机 progrok，默认 grok-4.5）；这不保证外部容量、登录态或本机服务始终可用
- 支持 background/taskId/waitSeconds/ownerId，长讨论建议后台运行；任务未完成时会返回当前讨论进度。启动时使用了 ownerId，后续 taskId 查询必须传同一个 ownerId，避免误以为任务丢失而重复启动
- 支持 resume/resumeTaskId：interrupted 的 council 后台任务会读取 checkpoint 断点继续；上一轮未完整提交时会重试该轮，已完成轮次不会重复
- 完整副本同时写 Markdown + JSON
- 每个 council run 使用稳定 council-artifacts/<runId>/ 根目录和 manifest.json；显式 transcriptPath/outputDir 只登记为外部引用，不由 council GC 删除
- sandbox-data/temp/council-tasks/<taskId>/ 只保存后台状态、checkpoint 和 resume transcript 快照，核心文件包括 spec/progress/done，用于查询、恢复和结束状态，不是完整 artifact 根目录
- 服务启动时自动先执行托管产物的 apply GC（includeLegacy=false），再按 15 天清理过期 council task；legacy 迁移不会自动执行，仍需人工调用 sandbox_status(action="gc", gcScope="council", gcMode="apply")
- sandbox_status 的 council GC 支持 dryRun/apply/restore/purge；TTL 默认 14 天且最小 7 天，只处理终态 run 组，每次最多 100 个，并保护 dependsOn、running、文件名恰为 .preserve 的标记文件与损坏 manifest；legacy apply 会把旧产物逐文件隔离到 council-quarantine/<quarantineId>/，可用 restore 复原或 purge 清除

常用参数:
| 参数 | 说明 |
|------|------|
| participants | 参与模型数组：id/role/provider/model/params/supportsVision |
| moderator | 主持模型配置对象，必须包含 id/role/provider；不能写成 "gpt-5.4" 字符串 |
| input | 审议输入文本 |
| files | 背景文件，可带 range；纯文本直接抽取。PDF/Word/Excel/EPUB/PPTX 默认由 Antigravity CLI (agy) 索引后再走本地结构化解析；PPTX 硬隔离，永不进入 Codex。PDF/Word/Excel/EPUB 仅在 SANDBOX_COUNCIL_STRUCTURED_CODEX_FALLBACK=1 时才允许 Codex 作为最后兜底，视频与未知二进制可在 agy 失败后由 Codex CLI 尝试。索引产物统一写入 sandbox-data/temp/council-indexes 临时目录 |
| images | 图片路径；supportsVision=true 的模型可直接接收，纯文本模型会额外收到 only-text 转述 |
| contextMode | none/summary/full/manual |
| manualContext | 手动附加上下文 |
| largeInput | 大输入分块索引配置；input/manualContext/超长纯文本或 CSV 文件超过阈值时写入临时 source/checkpoint/index 文件，按真实字符切 chunk 并保留 overlap |
| modelTimeoutMs/pressureModelTimeoutMs | 正式模型调用超时；普通任务默认 120s，压力输入默认 600s；单模型可用 params.timeoutMs 覆盖 |
| roles | 角色补充说明 |
| transcriptionModel | 图片观察转述模型 |
| textProjectionModel | 纯文本参与者的专用转述模型，默认 codex/gpt-5.6-luna（reasoning=high、speed=fast） |
| background/taskId/waitSeconds/ownerId | 后台任务与归属查询；taskId 查询需复用启动时的 ownerId |
| mode | red_blue_black/design/review/guard_check/custom |
| tools | webSearch/webFetchText/simpleScript 开关 |
| maxRounds | 最大讨论轮数，默认 4 |
| maxToolCalls | 最大工具调用次数，默认 6 |
| transcriptPath/outputDir | 讨论副本落盘位置 |

Provider:
- antigravity: GetModelResponse 文本链路；model 可传 M132/M20/M18/M16/M36/flash/pro-high/sonnet/opus 等别名，也可传 MODEL_* 编码
- codex: Codex CLI bridge
- grok: 本机 progrok OpenAI-compatible API；默认模型 grok-4.5，supportsVision=true 时支持 image_url 输入
- claudeCode: 本地 Claude Code CLI，显式 provider；默认小额预算，transcript/JSON 会记录 sessionId、实际模型、耗时、预算消耗和临时 stdout/stderr 路径
- Windsurf/WSF 不提供 council provider；需要在 WSF 中使用本工具时，请通过 broker 调用现有 provider，不要传 provider="windsurf"
- openai: Responses API，支持 vision 输入
- anthropic: Messages API，支持 vision 输入
- gemini: generateContent，支持 vision 输入
- antigravityCli: 本地 Antigravity CLI (agy) 的主名称，支持作为 council 参与者/主持人；supportsVision=true 时直接处理图片路径，响应写入 sandbox-data/temp/council-model-calls 临时文件后由宿主校验读取。geminiCli 是一个版本周期的弃用别名，调用同一 agy 实现
- customOpenAICompatible: OpenAI-compatible chat/completions
  - 通过 params.baseUrl 指向 /v1；本地代理建议用 params.body.max_tokens 明确控制输出长度
- agy 代理只注入 agy 子进程环境，不修改宿主环境、注册表、任务计划或登录态。SANDBOX_COUNCIL_ANTIGRAVITY_CLI_PROXY_MODE 支持 off/inherit/system/auto，默认 auto：off 清除子进程代理变量并直连，inherit 只继承已有环境，system 只读 Windows 固定代理，auto 按 HTTP/HTTPS 分协议依次使用专用 SANDBOX_COUNCIL_ANTIGRAVITY_CLI_HTTP_PROXY/HTTPS_PROXY、已有 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY（含小写）、无 PAC 时的 Windows 固定代理，最后直连；NO_PROXY 与 ProxyOverride 合并去重，PAC 不转换为 HTTP_PROXY，代理地址和凭据不写入日志
- agy provider 调用与文件索引共用跨 worker 的全局租约池，默认硬上限为 2；单次 params.concurrency 不能绕过该上限，租约等待可被 AbortSignal 中止，只有确认租约过期且 PID 不存在或进程启动标识不匹配时才回收，身份无法确认时保守保留并报告
- params.fallbackModels: 同 provider 降级链。主模型按 params.retries 重试仍失败，且错误属于超时、429、5xx、空输出、连接中断这类临时问题时，按顺序尝试备用模型；API key 缺失、参数错误、安全拦截、输出截断等不会自动降级
- Antigravity/OpenAI/Anthropic/Gemini/custom provider 的 fallbackModels 必须显式写在对应 participant/moderator 的 params 里；不会因为 model 写了 sonnet/opus 就自动选择备用模型。Antigravity Claude/Sonnet/Opus 不稳定时可传 "params": {"retries": 1, "fallbackModels": ["M132", "M20", "M18", "M16", "M36"]}，否则只重试当前模型。复杂推理/Guard/审议类任务可显式指定 M16 或把 M16 放到自定义 fallback 前段
- Codex provider 未显式传 fallbackModels 时默认按 gpt-5.4 high → medium → low → gpt-5.4-mini medium → low 降级，并跳过当前已使用档位；可用 SANDBOX_COUNCIL_CODEX_DEFAULT_FALLBACKS=0 关闭
- Grok provider 默认不臆造备用模型；只有显式 params.fallbackModels 或 SANDBOX_COUNCIL_GROK_MODEL_CHAIN 才启用同 provider 降级。默认同源并发 2，可用 SANDBOX_COUNCIL_GROK_CONCURRENCY 覆盖
- Claude Code provider 不进入 auto 或 Codex 默认 fallback；只有显式 provider="claudeCode" 才会调用，可用 params.maxBudgetUsd/sessionId/permissionMode/timeoutMs/allowedTools/disallowedTools 控制
- Antigravity CLI provider 未显式传 fallbackModels 时默认按 Gemini 3.1 Pro (High) → Gemini 3.5 Flash (High) → Gemini 3.1 Pro (Low) → Gemini 3.5 Flash (Medium) 降级；可用 SANDBOX_COUNCIL_ANTIGRAVITY_CLI_DEFAULT_FALLBACKS=0 关闭。命令默认是 agy，可用 params.command/params.cli 或 SANDBOX_COUNCIL_ANTIGRAVITY_CLI_COMMAND 覆盖。SANDBOX_COUNCIL_ANTIGRAVITY_CLI_MODEL、_MODEL_CHAIN、_DEFAULT_FALLBACKS、_COMMAND、_TEMP_DIR、_CONCURRENCY、_MAX_BYTES 和 SANDBOX_COUNCIL_ANTIGRAVITY_INDEX_MODELS 为新名称，旧 SANDBOX_COUNCIL_GEMINI_CLI_* 与 SANDBOX_COUNCIL_GEMINI_INDEX_MODELS 兼容一个版本周期且新名称优先。超时或中止会回收 PowerShell 与 agy 进程树
- antigravityCli 的认证/命令缺失/路径拒绝等 terminal failure 会停止 agy 模型重试：PDF/Word/Excel/EPUB 进入本地 Python fallback，PPTX 也进入 Python fallback 且永远不进 Codex，视频与未知二进制可按既有链路尝试 Codex；capacity、timeout、瞬态错误和空产物只按既有同 provider/同 agy 链重试或降级，provider fallback 不跨 provider
- moderator 调用失败时会先走 provider fallback；如果所有主持模型仍失败，会用规则兜底汇总已返回的参与者意见，并标明未经过主持模型二次综合
- CLI 文件索引：Antigravity CLI (agy) 和 Codex CLI 都必须把完整索引写入临时 Markdown，stdout/stderr 只保留短状态；宿主校验临时文件存在、大小上限和 <<<COUNCIL_INDEX>>> 标记。agy 优先当前目录的默认模型，再按可用目录形成去重备用链，可用 SANDBOX_COUNCIL_ANTIGRAVITY_INDEX_MODELS 覆盖，旧环境变量继续兼容。PPTX 始终禁止进入 Codex；PDF/Word/Excel/EPUB 默认也不进入，仅 SANDBOX_COUNCIL_STRUCTURED_CODEX_FALLBACK=1 才允许作为最后兜底
- 大输入处理：默认超过 60000 真实字符的 input、manualContext、纯文本文件或 CSV 文件会写入 sandbox-data/temp/council-large-inputs；source 原文、checkpoint JSON 和 LargeInputIndex Markdown 都落临时文件，注入模型的只是索引摘录和路径。默认 chunkSize=24000、overlap=1200，可用 largeInput 或 SANDBOX_COUNCIL_LARGE_INPUT_* 环境变量覆盖
- 压力输入超时：当存在 large_input_index、agentic_index、structured_extract、promoted_image 或 images 时，正式模型调用默认从 120s 放宽到 600s；可用 pressureModelTimeoutMs / SANDBOX_COUNCIL_PRESSURE_MODEL_TIMEOUT_MS 覆盖，单模型可用 params.timeoutMs 覆盖；后台任务默认 deadline 为 45 分钟
- 前台调用沿链路传递同一 AbortSignal；后台 worker 根据 deadline 创建本地取消控制器，先中止并写入 interrupted，等待清理宽限期后仍存活才由父进程或状态查询强制结束整个 worker 进程树。系统不检查桌面进程名，也不注册桌面自启

最小示例:
\`\`\`json
{
  "mode": "design",
  "input": "讨论这个方案的风险和下一步",
  "participants": [
    {"id":"red","role":"红队，找漏洞","provider":"codex","model":"gpt-5.4"},
    {"id":"blue","role":"蓝队，给建设性方案","provider":"antigravity","model":"default"}
  ],
  "moderator": {"id":"moderator","role":"主持人","provider":"codex","model":"gpt-5.4"},
  "maxRounds": 4,
  "background": true,
  "ownerId": "example-owner"
}
\`\`\`

后台查询时请复用启动返回的 ownerId：
\`\`\`json
{
  "taskId": "council-xxx",
  "ownerId": "example-owner",
  "waitSeconds": 45
}
\`\`\`
如果 council 已经在后台运行，主线程可继续做不重叠的本地检查、读文件、构建或整理证据；不要因为查询漏带 ownerId 就重新启动同一场审议。

常见错误:
- ❌ "moderator": "gpt-5.4"
- ✅ "moderator": {"id":"moderator","role":"主持人","provider":"codex","model":"gpt-5.4"}

Antigravity 常用别名:
- 新版从当前 LS 目录解析 ID、标签及 MODEL_*，不固定绑定 M 编号；旧版 LS 保留原协议和旧别名
- 空值/default/auto/fast/ag-fast -> 现代目录按 Hydrogen XHigh → Hydrogen High → Carbon High，同档版本从新到旧；无 Hydrogen/Carbon 的旧目录保留 Flash 默认及备用档
- flash/gemini-flash -> 当前目录的 Flash High，显式模型和档位保持指定语义
- pro/pro-high/gemini-pro/strong/reasoning -> 优先 Carbon High，其次目录中的 Pro、Argon High
- carbon/hydrogen/argon 及 -high/-xhigh -> 对应系列和档位，显式档位缺失时返回不可用
- sonnet/claude-sonnet/opus/claude-opus -> 当前目录中的对应 Claude 模型
- Council 默认备用链按当前可用目录生成；显式备用链和新旧环境变量保持原优先级，未知受理时停止重发
- 请求 model/lsModel 优先于加载时固定的 SANDBOX_LS_MODEL；自动候选仅在完整明确的拒绝后继续，认证、额度和结果未知时停止

- 若存在 only-text 模型且输入里带 files/images，系统会先用 codex 链路生成纯文本专用转述；支持视觉输入的模型仍直接接收原图
- webSearch: 默认优先走 Exa MCP；Exa 失败或无结果时降级到 360/Bing HTML fallback，并在结果中带降级说明。DuckDuckGo 默认跳过，可用 duckDuckGo=true 强制尝试
- v1.12.1 说明防呆：schema 与文档明确 moderator 必须是对象，并给出最小 JSON 示例；传字符串会得到更明确的错误提示
- v1.12.2 后台查询防呆：background 启动返回带 ownerId 的 taskId 查询示例；schema、README 和 Resource guide 明确查询必须复用同一个 ownerId，避免重复启动
- v1.12.3 provider fallback：params.fallbackModels 支持同 provider 备用模型链，例如 Claude Opus → Sonnet、Gemini Pro high → Pro low / Flash；fallback 可用字符串模型名或 {model, params, supportsVision} 对象
- v1.12.4 Codex 默认 fallback：未显式传 fallbackModels 时，Codex provider 会先降低 gpt-5.4 reasoning 档位，再切到 gpt-5.4-mini；主持模型全部失败时启用规则兜底汇总
- v1.12.5 CLI 文件索引稳定性：复杂文件索引改为临时文件产物协议，Gemini/Codex CLI 有独立 retry/fallback 链；本地结构化兜底产物也统一落到 sandbox-data/temp/council-indexes
- v1.12.6 Gemini CLI provider：新增 provider=geminiCli，让本地 Gemini CLI 像 Codex provider 一样参与 council；响应落到 sandbox-data/temp/council-model-calls 临时文件并保留默认 fallback 链
- v1.12.7 大输入分块索引：input/manualContext/超长纯文本与 CSV 文件会写入 sandbox-data/temp/council-large-inputs，生成 source/checkpoint/index 临时产物，并用真实字符 overlap 保持 chunk 边界连续
- v1.12.8 压力输入长超时：检测到大输入索引、复杂文件索引或图片时，正式模型调用自动使用 pressureModelTimeoutMs（默认 600s），后台任务默认 deadline 放宽到 45 分钟，并支持单模型 params.timeoutMs 覆盖
- v1.12.10 council 后台 worker cwd 修复：后台完成标记不再写入 dist/council/sandbox-data 错误目录；查询旧错位任务时会自动回收 legacy done/progress，避免误报 worker 已退出
- v1.12.11 Antigravity stdio 父进程 cwd 修复：council 后台 task 根目录固定到 mcp-sandbox/sandbox-data/temp/council-tasks，并从旧 process.cwd() 与 dist/council legacy 目录回收 spec/progress/done
- v1.12.12 council 复杂文件索引卡住观感修复：Gemini CLI 索引临时目录改为 ASCII 安全路径，避免中文路径被 CLI 错解；检测到模型容量 429、workspace path rejected、AttachConsole failed 时提前结束当前尝试并进入 fallback，后台进度会显示正在索引的文件和 CLI 链路
- v1.12.13 council 卡死兜底补强：geminiCli 正式参与者/主持链路复用 Gemini CLI 早退和孤儿进程清理；后台 worker 按 deadline 写入中断终态并退出，查询时发现 deadline 过期也会中断任务
- v1.13.0 Claude Code 兼容：smart_search 支持显式 modelChain=claude-code/cc；sandbox_council 支持 provider=claudeCode，并记录 CC session/cost/model metadata。auto 仍只在 Antigravity/Codex 之间选择，不静默消耗 Claude Code 额度
- v1.13.1 Antigravity auto 模型链更新：默认 GetModelResponse 顺序改为 M132 → M20 → M18 → M16 → M36；旧 M37/M47/2.5 flash 入口转到当前可用占位符。复杂推理任务建议显式选择 M16
- v1.13.2 Windsurf/WSF MCP 客户端兼容：文档与 schema 说明 WSF 只通过 HTTP broker 调用 sandbox，不新增 modelChain/provider；新增 WSF 配置与验证文档
- v1.13.3 Codex 模型桥稳定性：smart_search(modelChain="codex") 默认使用低 reasoning 快速首选，并在可重试错误时按 gpt-5.5 low → gpt-5.4 low → gpt-5.4-mini low 降级；sandbox_codex 因可能有副作用，不默认自动重试
- v1.13.4 修复 sandbox_exec code/command 互斥校验：原 === undefined 判定会把客户端传入的空串 "" 误算成"已提供"，触发"必须二选一"错误；现改为非空判定（length > 0），空串归一为 undefined 往下传，顺手统一 handler/executor 两层口径。新增 npm run test:exec-mutex 5 用例锁回归。详见 plans/Plan_9_fix_exec_mutex/
- v1.13.5 修复 webFetchText redirect SSRF：direct backend 改为 redirect:"manual" 并对每一跳重新做公网校验，公网 URL 302 到 localhost/私网会被拒绝；显式 backend=exa / backend=webFetcher 在未证明逐跳私网校验前暂停。同步修复 Codex CLI 启动面，sandbox_codex 与 Codex model bridge 改为 spawn(..., {shell:false}) raw argv，并新增 npm run test:ssrf-redirect / npm run test:shell-injection。
- v1.13.6 修复 batch/executor/exec 互斥一致性、Antigravity LS detailed 错误与 wall-clock 超时、launch cwd 预校验、wrapper spawn error 失败落盘，以及 command 模式 descendant tree 内存汇总。新增 npm run test:batch-mutex / test:council-antigravity / test:launch-cwd。
- v1.13.7 清理 Plan_12 P2/P3 设计风险：smart_search ESM 下改用 shellless spawnSync 探测 rg；background 超时向 runner/model bridge/provider 传播 AbortSignal 并清理 Codex 子进程；sandbox_launch registry 改为 per-task 文件并兼容 legacy registry.json tombstone；sandbox_session 总内存改为按 maxMemoryMB 额度预留；stderr 截断时 tempFile 保留 stdout/stderr 完整原文；缺失图片文件走 unreadable stub；同步修正 guide/status 文档。新增 npm run test:smart-search-rg / test:background-abort / test:session-memory-reservation / test:exec-stderr-tempfile / test:council-missing-image。
- v1.14.0 Plan_13 P0/P1/P2：broker 关机 best-effort 落状态；council 历史清理、启动扫描和 checkpoint resume；普通 background tasks 写入 sandbox-data/bg-tasks，后端重启后可查询 done/error/interrupted。新增 npm run test:council-maintenance / test:council-resume / test:bg-tasks-persist / test:bg-tasks-cleanup。
- v1.14.0 Plan_13 D-11：sandbox_council 新增 provider=grok，复用 progrok API，支持 vision image_url、同源并发限制、显式同 provider fallback 和 fake server 回归测试。
- v1.15.0 Plan_14：本地 CLI 主名称迁移为 antigravityCli（agy），geminiCli 和旧 SANDBOX_COUNCIL_GEMINI_* 环境变量保留一个版本周期兼容；新增 agy 模型链和专项回归脚本。PPTX 改为 agy → Python 的硬隔离路径，永不进入 Codex；其他结构化文件需显式 SANDBOX_COUNCIL_STRUCTURED_CODEX_FALLBACK=1 才允许 Codex 最后兜底。only-text 默认转述器升级为 codex/gpt-5.6-luna，reasoning=high、speed=fast。
- v1.16.0 实现 backend 全局内存接纳、可配置 Session、四类超时、自适应输出、6 小时 artifact 与 Sandbox endpoint scoped reload。
- v1.16.1 修复普通 inline 输出也持久化并展示 artifact 的回归；成功内联后删除执行期 spool，仅超预算、显式文件模式和中断恢复保留 artifact。status overview/gc 增加输出 artifact 统计。
- v1.16.4 在 v1.16.3 的活跃 artifact 保护基础上，消除目录创建到 manifest 初始化之间的状态/GC 竞态，运行中 artifact 统一显示为未完成并受保护，不再短暂误报无效。
- v1.17.0 将调度请求与进程树硬上限拆开，Windows 使用 Job Object 对短命令和多层子进程实施内核级限制并返回可信峰值；调度同时参考物理内存、系统提交余量与 Windows 高低内存信号，允许黄区小任务继续并行，跳过暂时放不下的队首大任务，并对老请求逐步保留额度。接纳等待最长 10 秒且定期上报进度；SDK 提供 MCP session 身份时用作默认 owner，匿名同 owner 也能绕过暂时不可接纳的队首请求。
- v1.17.1 将 4096MB 提交余量改为重任务目标线，新增默认 1536MB 紧急底线；两者之间进入黄区，仅在扣除活动预留、待观测预留和老请求保护额度后仍守住紧急底线时放行不超过 192MB 的小请求，低内存信号或跌破紧急底线仍暂停全部新任务。
- v1.17.2 将 exact 搜索改为流式解析并在全局 maxResults 达到后终止 ripgrep，模糊/语义索引分批让出事件循环并跳过超大文件；后台搜索支持显式取消。Windows helper 缺失不再降级为无保护执行，cwd/helper/payload 启动错误分开报告，commandStarted/mayHaveStarted/runMs 与真实启动状态一致。exec、batch、Session、launch、Codex 的进程树参数上限统一由 SANDBOX_PROCESS_TREE_MAX_MEMORY_MB 配置，默认4096MB，整机接纳线与1536MB紧急底线保持独立。
- v1.17.3 用事故附近压力值回放验证小请求通道：新鲜完整Windows采样、无低内存信号且完整提交预算守住4096MB时，未观测预留按25%计入物理风险，新请求与提交预算不打折；未知采样和后台资源恢复期间暂停新执行，观测抵扣逐租约封顶。launch改为增量异步维护、终态不重写、单任务直读与有界日志尾读；admissionDecision返回具体阻塞条件。
- webFetchText: http/https 页面 text/html/links/tables 非视觉抽取，默认走 sandbox direct 安全路径，手动跟随重定向并逐跳拒绝 localhost / 私有地址；显式 backend=exa/webFetcher 暂停，待补等价逐跳私网校验证明后再恢复
- simpleScript: v1.10 仅受限 Node/Python 子进程片段，Python 走 AST/白名单导入与最小环境；默认 language=node，不是通用命令执行器
- v1.11 稳定性：provider 层有限流和有限 retry。antigravity 默认同源并发 2，codex 默认同源并发 2，customOpenAICompatible 默认同 baseUrl/source 并发 2；支持 params.maxConcurrency、params.source/sourceKey、params.retries、params.retryBackoffMs
- v1.11 诊断：识别常见输出截断/安全拦截信号；主持模型非 JSON 输出会在摘要中显式标记为兜底处理

## 外部配套：stage_guard

stage_guard 属于 memory-store / broker 提供的阶段完整性验证工具，不是本 sandbox MCP 自身注册的工具。项目有 Plan_x + Task.md 时仍建议配套使用：
- Stage 开始前: stage_guard(action="start", taskFiles=[...], planFiles=[...])
- Stage 完成后: stage_guard(action="check") — 自动比对，通过后再标记完成
- 连续 3 次 check 未通过必须上报用户
- 如认为检查误判，可传入 appealNote 说明理由
- 建议 start 时传 stageId（如 "Stage 3"）聚焦检查范围`,
                mimeType: "text/plain",
            },
        ],
    })
);

// === stdin 断开检测（含诊断增强） ===
process.stdin.on("end", async () => {
    if (coldWorkerMode) {
        await cleanup();
        process.exit(0);
    }
    const parentAlive = isParentAlive();
    logStdinEvent(`stdin END — 父 LS ${parentAlive ? "仍存活（LS 内部重置?）" : "已死亡"}`);
    // 等 3 秒做诊断：区分 LS 真死 vs LS 抖动
    await new Promise(r => setTimeout(r, 3000));
    const parentStillAlive = isParentAlive();
    logStdinEvent(`stdin END 等待3s后 — 父 LS ${parentStillAlive ? "仍存活" : "已死亡"}，退出`);
    await cleanup();
    process.exit(0);
});

process.stdin.on("close", async () => {
    if (coldWorkerMode) {
        await cleanup();
        process.exit(0);
    }
    const parentAlive = isParentAlive();
    logStdinEvent(`stdin CLOSE — 父 LS ${parentAlive ? "仍存活" : "已死亡"}`);
    await cleanup();
    process.exit(0);
});

process.stdin.on("error", async (err) => {
    logStdinEvent(`stdin ERROR: ${err.message} — 父 LS ${isParentAlive() ? "仍存活" : "已死亡"}`);
    await cleanup();
    process.exit(0);
});

// === 心跳检测：父 LS 进程存活检测（连续 3 次失败容错） ===
let heartbeatIntervalMs = 30000;
let heartbeatTimer = coldWorkerMode ? undefined : setInterval(heartbeatCheck, heartbeatIntervalMs);
heartbeatTimer?.unref();
let enableDuplicateRetirement = false;
const DUPLICATE_RETIRE_IDLE_MS = 2 * 60 * 1000;

async function heartbeatCheck(): Promise<void> {
    const status = checkParentAliveWithTolerance();
    if (status === "dead") {
        logStdinEvent(`父 LS (PID=${process.ppid}) 连续3次检测失败，确认死亡，MCP 退出`);
        console.error(`[sandbox] 父 LS (PID=${process.ppid}) 连续3次检测失败，自动退出`);
        await cleanup();
        process.exit(0);
    } else if (status === "degraded") {
        // 单次失败，切换快速检测模式（5s 间隔，加速确认）
        if (heartbeatIntervalMs !== 5000) {
            heartbeatIntervalMs = 5000;
            clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(heartbeatCheck, 5000);
            heartbeatTimer.unref();
            logStdinEvent(`ppid 检测失败，切换快速检测模式 (5s)`);
            console.error(`[sandbox] ppid 检测失败，切换快速检测模式 (5s)`);
        }
    } else if (heartbeatIntervalMs !== 30000) {
        // 恢复正常间隔
        heartbeatIntervalMs = 30000;
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(heartbeatCheck, 30000);
        heartbeatTimer.unref();
        logStdinEvent(`ppid 检测恢复正常，切回 30s 间隔`);
        console.error(`[sandbox] ppid 检测恢复正常，切回 30s 间隔`);
    }

    if (enableDuplicateRetirement && getIdleTime() > DUPLICATE_RETIRE_IDLE_MS) {
        const hasNewer = await hasNewerSiblingInstance();
        if (hasNewer) {
            logStdinEvent("检测到同父进程下更新的 sandbox 实例，当前实例空闲超时，主动让位退出");
            console.error("[sandbox] 检测到更新实例，当前实例空闲超时，主动让位退出");
            await cleanup();
            process.exit(0);
        }
    }
}

// === 启动 ===
async function main(): Promise<void> {
    if (coldWorkerMode) {
        await server.connect(new StdioServerTransport());
        return;
    }
console.error(`[sandbox] MCP Server v${serverVersion} 启动中... (ppid=${process.ppid})`);
    logStdinEvent("STARTED");

    // 初始化数据目录
    ensureDataDirs();

    // 清理过期临时文件
    cleanOldTempFiles();

    const reportOutputArtifactCleanup = (result: Awaited<ReturnType<typeof cleanExpiredOutputArtifacts>>) => {
        if (result.removed > 0) console.error(`[sandbox] 已清理 ${result.removed} 个过期输出 artifact`);
    };
    void cleanExpiredOutputArtifacts(Date.now(), true).then(reportOutputArtifactCleanup).catch((error) => {
        console.error(`[sandbox] 输出 artifact 清理失败: ${error}`);
    });
    const cleanOutputArtifacts = () => void cleanExpiredOutputArtifacts().then(reportOutputArtifactCleanup).catch((error) => {
        console.error(`[sandbox] 输出 artifact 清理失败: ${error}`);
    });
    const outputArtifactGcTimer = setInterval(cleanOutputArtifacts, 30 * 60 * 1000);
    outputArtifactGcTimer.unref?.();

    void Promise.resolve().then(() => {
        if (/^(1|true|yes)$/iu.test(process.env.SANDBOX_COUNCIL_AUTO_GC || "")) {
            const artifactGc = runCouncilArtifactGc({ mode: "apply", includeLegacy: false });
            if (artifactGc.changed > 0) {
                console.error(`[sandbox] 已清理 ${artifactGc.changed} 个过期 council artifact run`);
            }
            const cleaned = cleanOldCouncilTasks();
            if (cleaned > 0) {
                console.error(`[sandbox] 已清理 ${cleaned} 个过期council任务`);
            }
        }
        scanCouncilTasksOnStartup((message) => console.error(message));
    }).catch((err) => {
        console.error(`[sandbox] council任务启动维护失败: ${err}`);
    });

    void Promise.resolve().then(() => {
        const cleaned = cleanOldBgTasks();
        if (cleaned > 0) {
            console.error(`[sandbox] 已清理 ${cleaned} 个过期后台任务状态`);
        }
        restoreBackgroundTasksOnStartup((message) => console.error(message));
    }).catch((err) => {
        console.error(`[sandbox] 后台任务启动恢复失败: ${err}`);
    });

    // 环境探测（异步，不阻塞启动）
    detectEnvironment().catch((err) => {
        console.error(`[sandbox] 环境探测失败: ${err}`);
    });

    // LS client 初始化（异步，用于 smart search 的 Flash API）
    initParentLs().catch((err) => {
        console.error(`[sandbox] LS client 初始化失败: ${err}`);
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);

console.error(`[sandbox] MCP Server v${serverVersion} 已启动，绑定父 LS PID=${process.ppid}`);
    logStdinEvent(`BOUND to parent LS PID=${process.ppid}`);

    // === 非 LS 环境兜底超时 ===
    const isLS = await isAntigravityLS();
    if (isLS) {
        console.error(`[sandbox] 检测到 Antigravity LS 环境，纯 ppid 管理`);
    } else {
        console.error(`[sandbox] 非 Antigravity LS 环境，启用 1 小时空闲兜底`);
        logStdinEvent(`非 LS 环境，启用 1 小时空闲超时兜底`);
        enableDuplicateRetirement = process.env.SANDBOX_ENABLE_DUPLICATE_RETIREMENT === "1";
        const idleGuard = setInterval(async () => {
            if (getIdleTime() > 3600000) { // 1 小时
                logStdinEvent("非 LS 环境空闲超过 1 小时，兜底退出");
                console.error("[sandbox] 非 LS 环境空闲超过 1 小时，兜底退出");
                await cleanup();
                process.exit(0);
            }
        }, 60000); // 每分钟检查一次
        idleGuard.unref();
    }
}

main().catch((error) => {
    console.error("[sandbox] 启动失败:", error);
    process.exit(1);
});

// === 优雅关闭 ===
let cleanupPromise: Promise<void> | undefined;
const cleanup = () => cleanupPromise ??= (async () => {
    if (!coldWorkerMode) console.error("[sandbox] 正在关闭...");
    clearInterval(heartbeatTimer);
    await Promise.allSettled([cleanupOpenCode(), cleanupAgentClients()]);
    if (!coldWorkerMode) {
        closeAllSessions();
        cleanupCodexTasks();
    }
})();

process.on("SIGINT", async () => {
    await cleanup();
    process.exit(0);
});

process.on("SIGTERM", async () => {
    await cleanup();
    process.exit(0);
});
