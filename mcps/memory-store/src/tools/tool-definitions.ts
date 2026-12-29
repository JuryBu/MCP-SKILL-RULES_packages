import path from "node:path";
import { z } from "zod";
import { CHAIN_COMPAT_INPUT_VALUES, DEFAULT_CHAIN, DEFAULT_LINK_MODE, isDshAlias } from "../chain.js";
import type { CorpusSearchExpression } from "../conversation-corpus-types.js";
import { RECORD_SECTION_TYPES } from "../record-reader-contracts.js";
import { dataChainInputSchema, dataChainValueSchema, modelChainInputSchema } from "./schema-utils.js";

export const writeTool = {
    name: "memory_write",
    description: "写入一条新的记忆。自动检测当前工作区下是否有相似记忆并提醒。searchSummary 可选，系统异步按模型链路生成 autoSummary，默认 Grok 优先，并校验服务通知和记录实际来源。",
    inputSchema: {
            title: z.string().describe("简短标题（建议 < 50 字）"),
            content: z.string().describe("markdown 格式正文（上限 15KB）"),
            searchSummary: z.string().optional().describe("AI 撰写的搜索优化摘要（可选，系统会按模型链路生成 autoSummary 补充）"),
            tags: z.array(z.string()).describe("标签数组"),
            workspace: z.string().optional().describe("工作区路径，不传使用 general"),
            category: z.enum(["problem-solution", "technical-note", "conversation", "general"]).optional().describe("分类，默认 general"),
            conversationId: z.string().optional().describe("来源对话 ID"),
            pinned: z.boolean().optional().describe("是否置顶（每个工作区/general 建议最多 3 条）"),
            modelChain: modelChainInputSchema("modelChain", "autoSummary 模型链路；未填回退到 chain，再默认 auto"),
            chain: modelChainInputSchema("chain", "兼容旧参数：autoSummary 模型链路，modelChain 未填时使用"),
        },
};

export const queryTool = {
    name: "memory_query",
    description: "查询记忆。支持三档深度控制、标签过滤、全文搜索、时间范围过滤。无参调用返回当前工作区概览。",
    inputSchema: {
            query: z.string().optional().describe("自然语言查询（搜索 title + searchSummary + tags）"),
            grep: z.string().optional().describe("正文全文搜索（精确匹配，类似 grep）"),
            scope: z.enum(["workspace", "global"]).optional().describe("搜索范围：workspace（默认）/ global"),
            workspace: z.string().optional().describe("工作区路径"),
            depth: z.enum(["index", "summary", "full"]).optional().describe("返回深度：index（默认）/ summary / full"),
            mode: z.enum(["auto", "exact", "fuzzy", "smart"]).optional().describe("query 搜索模式：auto/exact/fuzzy/smart，默认 auto"),
            modelChain: modelChainInputSchema("modelChain", "smart 搜索使用的模型链路；未填回退到 chain，再默认 auto"),
            chain: modelChainInputSchema("chain", "兼容旧参数：smart 搜索使用的模型链路，modelChain 未填时使用"),
            tags: z.array(z.string()).optional().describe("按标签过滤"),
            category: z.string().optional().describe("按类别过滤"),
            after: z.string().optional().describe("时间过滤：只返回此时间之后更新的记忆（ISO格式或 YYYY-MM-DD）"),
            before: z.string().optional().describe("时间过滤：只返回此时间之前更新的记忆（ISO格式或 YYYY-MM-DD）"),
            limit: z.number().optional().describe("返回条数，默认 10"),
            // ===== EP-S 分层置信度 / AND-OR（全 optional，纯字符串 query 零感知）=====
            tiers: z.object({
                high: z.array(z.string()).optional().describe("高置信词（默认权重 2.0）"),
                med: z.array(z.string()).optional().describe("中置信词（基准权重 1.0）"),
                low: z.array(z.string()).optional().describe("低置信词（默认权重 0.3，微弱加分）"),
                required: z.array(z.string()).optional().describe("必含词（硬 AND 过滤，等价 query 里 +词）"),
                exclude: z.array(z.string()).optional().describe("排除词（硬过滤，等价 query 里 -词）"),
            }).optional().describe("分层置信度结构化输入；与 query 行内 +/-/^ 合流，同词取高优先档"),
            tierWeights: z.object({
                high: z.number().optional(),
                med: z.number().optional(),
                low: z.number().optional(),
            }).optional().describe("覆盖各置信层的 default 权重"),
            parseInline: z.boolean().optional().describe("是否解析 query 行内 +/-/^/AND/OR/NOT 操作符，默认 true"),
        },
};

export const readTool = {
    name: "memory_read",
    description: "读取一条记忆的完整内容。支持行范围读取（startLine/endLine）。无范围时写临时文件返回路径。已归档工作区返回归档状态与恢复入口。",
    inputSchema: {
            id: z.string().describe("记忆 ID"),
            startLine: z.number().optional().describe("起始行（1-indexed）"),
            endLine: z.number().optional().describe("结束行（1-indexed）"),
        },
};

export const updateTool = {
    name: "memory_update",
    description: "更新已有记忆的内容、标题、标签、分类或搜索摘要。支持追加模式（append）。",
    inputSchema: {
            id: z.string().describe("记忆 ID"),
            content: z.string().optional().describe("替换全部正文"),
            append: z.string().optional().describe("追加到正文末尾（自动加时间戳分隔）"),
            title: z.string().optional().describe("更新标题"),
            searchSummary: z.string().optional().describe("更新搜索摘要"),
            tags: z.array(z.string()).optional().describe("新增标签（合并到已有，不覆盖）"),
            removeTags: z.array(z.string()).optional().describe("移除指定标签"),
            category: z.enum(["problem-solution", "technical-note", "conversation", "general"]).optional().describe("更新分类"),
            pinned: z.boolean().optional().describe("设置/取消置顶"),
            modelChain: modelChainInputSchema("modelChain", "autoSummary 模型链路；未填回退到 chain，再默认 auto"),
            chain: modelChainInputSchema("chain", "兼容旧参数：autoSummary 模型链路，modelChain 未填时使用"),
        },
};

export const deleteTool = {
    name: "memory_delete",
    description: "删除一条记忆。",
    inputSchema: {
            id: z.string().describe("记忆 ID"),
        },
};

export const OperationSchema = z.object({
    action: z.enum(["write", "read", "query", "update", "delete"]),
    // write 参数
    title: z.string().optional(),
    content: z.string().optional(),
    searchSummary: z.string().optional(),
    tags: z.array(z.string()).optional(),
    workspace: z.string().optional(),
    category: z.enum(["problem-solution", "technical-note", "conversation", "general"]).optional(),
    conversationId: z.string().optional(),
    // read/update/delete 参数
    id: z.string().optional(),
    startLine: z.number().optional(),
    endLine: z.number().optional(),
    append: z.string().optional(),
    // query 参数
    query: z.string().optional(),
    grep: z.string().optional(),
    depth: z.enum(["index", "summary", "full"]).optional(),
    mode: z.enum(["auto", "exact", "fuzzy", "smart"]).optional(),
    modelChain: modelChainInputSchema("modelChain"),
    chain: modelChainInputSchema("chain"),
    limit: z.number().optional(),
    // pinned 参数
    pinned: z.boolean().optional(),
});

export const batchTool = {
    name: "memory_batch",
    description: "一次调用执行多个记忆操作。适用于批量导入、链式查询、多条更新。最多 20 个操作。",
    inputSchema: {
            operations: z.array(OperationSchema).max(20).describe("操作列表（最多 20 个）"),
            workspace: z.string().optional().describe("统一工作区（可被单个操作覆盖）"),
        },
};

export const statsTool = {
    name: "memory_stats",
    description: "查看记忆系统统计信息，管理冷热归档，导出/导入记忆。",
    inputSchema: {
            action: z.enum(["overview", "detail", "gc", "archive", "unarchive", "export", "import", "enhance"]).optional()
                .describe("操作类型，默认 overview。enhance: 为缺少当前有效autoSummary的记忆补缺；保留未核来源、正在生成及需处理原调用状态的项目"),
            workspace: z.string().optional().describe("指定工作区（detail/archive/unarchive/export/enhance 时使用）"),
            ids: z.array(z.string()).optional().describe("指定记忆 ID 列表（export 时使用）"),
            savePath: z.string().optional().describe("导出文件保存路径（export 时必须）"),
            zipPath: z.string().optional().describe("导入文件路径（import 时必须）"),
            modelChain: modelChainInputSchema("modelChain", "enhance 生成 autoSummary 时使用的模型链路；未填回退到 chain，再默认 auto"),
            chain: modelChainInputSchema("chain", "兼容旧参数：enhance 生成 autoSummary 时使用的模型链路"),
        },
};

export const CONVERSATION_DATA_CHAIN_ALLOWED = "auto|antigravity|codex|claude-code|cc|windsurf|wsf|dsh|deepseek-harness";

export const CONVERSATION_MODEL_CHAIN_ALLOWED = "auto|antigravity|codex|claude-code|cc|grok|agy";

export const corpusExpressionSchema: z.ZodType<CorpusSearchExpression> = z.lazy(() => z.object({
    term: z.string().min(1).max(4096).optional(),
    all: z.array(corpusExpressionSchema).max(100).optional(),
    any: z.array(corpusExpressionSchema).max(100).optional(),
    not: corpusExpressionSchema.optional(),
}).strict());

export function conversationDataChainValueSchema(parameterName = "dataChain", description?: string) {
    const schemaDescription = description
        ? `${description}；支持 ${CONVERSATION_DATA_CHAIN_ALLOWED}`
        : `${parameterName} 对话数据链路；支持 ${CONVERSATION_DATA_CHAIN_ALLOWED}`;
    return dataChainValueSchema(parameterName).describe(schemaDescription);
}

export function conversationDataChainInputSchema(parameterName = "dataChain", description?: string) {
    return conversationDataChainValueSchema(parameterName, description).optional();
}

export function conversationModelChainInputSchema(parameterName = "modelChain", description?: string) {
    const schemaDescription = description
        ? `${description}；支持 ${CONVERSATION_MODEL_CHAIN_ALLOWED}`
        : `${parameterName} 模型链路；支持 ${CONVERSATION_MODEL_CHAIN_ALLOWED}`;
    return z.preprocess((input, context) => {
        if (isDshAlias(input)) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                message: `${parameterName} 不支持 dsh/deepseek-harness：DSH（DeepSeek Harness）只提供对话数据链路。请使用 dataChain="dsh"，并把 ${parameterName} 设为 ${CONVERSATION_MODEL_CHAIN_ALLOWED}`,
            });
            return z.NEVER;
        }
        return input;
    }, modelChainInputSchema(parameterName)).describe(schemaDescription);
}

export const conversationTool = {
    name: "conversation_read_original",
    description: `读取对话的原始完整内容（绕过上下文压缩机制）。
操作模式:
  list — 按标题/路径/ID/Record/contextProbe 列出候选对话
  fetch — 拉取对话数据到缓存，返回概览统计
  search — 在对话中关键词搜索，返回匹配的上下文
  read — 读取指定轮次范围的对话内容
  recall — 自动、按轮次或全量恢复 context-only 上下文
  export — 将可读对话原文持久化导出为 Markdown / PDF
  deep_locate — 五个数据源后台有预算地深搜正文片段，Codex/Claude Code 保持流式 JSONL 读取
  search_all — 按具体dataChain或显式dataChains搜索本机五端正文；conversationId是调用者，conversationIds/workspaces限定目标，默认双方正文
  search_all_status/cancel/resume — 使用同一调用者conversationId和原taskId取得动态结果、取消或恢复；页面大小不截断扫描
  read_hit — conversationId填调用者，conversationIds填命中目标，dataChain/sourceRevision/轮次固定同一来源；兼容旧目标conversationId用法
  read_fast — 明确单个dataChain，conversationId指定调用者，conversationIds可选一个目标；末N轮先准备就绪范围，完整历史继续后台构建
  prepare/prepare_status/cancel/resume — 分段准备历史，默认最新优先，buildOrder=oldest可从前构建；同一taskId持续反馈真实就绪范围
  read_ready/search_ready/locate_ready/extract_ready — 在完整历史尚未构建完时使用已就绪范围，返回覆盖、暂计状态和稳定引用
fetch/search/read/recall/export 必须传 conversationId（共享 broker 后端拦截所有无 ID 调用，含 antigravity——跨 session 共享后端无法安全推断「当前对话」）。先用 action="list" 定位 ID。`,
    inputSchema: {
            action: z.enum(["list", "fetch", "search", "read", "recall", "export", "deep_locate", "deep_locate_status", "deep_locate_cancel", "search_all", "search_all_status", "search_all_cancel", "search_all_resume", "read_hit", "read_fast", "read_result", "prepare", "prepare_status", "prepare_cancel", "prepare_resume", "read_ready", "search_ready", "locate_ready", "extract_ready"]).default("search")
                .describe("list/fetch/search/read/recall/export=已有原文功能；deep_locate=有预算定位；search_all及status/cancel/resume=显式单端或多端正文组合搜索和动态任务；read_hit=按命中来源版本/轮次展开；read_fast=无需先完整fetch的指定轮次/近期正文"),
            conversationId: z.string().optional()
                .describe("当前调用者的稳定对话ID，目标使用conversationIds。fetch/search/read/recall/单条export兼容省略conversationIds时把本字段作为目标；WSF接受UUID或词对ID，身份核实状态随结果返回"),
            conversationIds: z.array(z.string()).optional()
                .describe("目标对话ID数组；fetch/search/read/recall/单条export/read_fast/prepare/read_hit最多一个，省略时兼容读取conversationId；list/deep_locate/search_all/批量export可限定多个目标。conversationId保持调用者身份"),
            allTerms: z.array(z.string().min(1).max(4096)).max(100).optional()
                .describe("[search_all] 全部包含的词；默认在同一对话满足，intersectionScope可改同轮/同消息"),
            anyTerms: z.array(z.string().min(1).max(4096)).max(100).optional()
                .describe("[search_all] 至少包含其中一个词，与allTerms和excludeTerms组合"),
            excludeTerms: z.array(z.string().min(1).max(4096)).max(100).optional()
                .describe("[search_all] 排除词；完整扫描后最终确定是否满足"),
            searchExpression: corpusExpressionSchema.optional()
                .describe("[search_all] 可组合布尔表达式：term、all数组、any数组、not子表达式"),
            intersectionScope: z.enum(["conversation", "round", "message"]).optional()
                .describe("[search_all] 组合条件范围，默认conversation；可调round/message"),
            searchSort: z.enum(["latest_match", "activity", "occurrences", "messages"]).optional()
                .describe("[search_all] 默认latest_match按实际命中消息时间；其它按对话活动/词频/消息数"),
            caseSensitive: z.boolean().optional()
                .describe("[search_all] 区分大小写，默认false；中文短词使用原文子串精确计数"),
            afterRevision: z.number().int().min(0).optional()
                .describe("[search_all_status] 首次传0；续取传已消费的changes.throughRevision（或nextAfterRevision），changes.hasMore为true继续取；顶层revision是任务最新版本"),
            sourceRevision: z.string().min(1).optional()
                .describe("[read_hit/往前翻页] 使用命中结果的原版本，或照用 earlier 返回的上一页版本，不手填轮次推算。"),
            lastRounds: z.number().int().min(1).max(100000).optional()
                .describe("[prepare/read_hit/read_fast/read_ready及带progressiveTaskId的read/export] 读取最后几轮，与startRound/endRound择一；旧read未带progressiveTaskId时请改用read_fast，冷来源需扫描采用链以取得正式末轮"),
            beforeTaskId: z.string().optional()
                .describe("[read_fast/prepare] 向前一页，使用上页返回的 earlier 参数（包括原任务 ID 和 sourceRevision）。适用于反重力局部日志和 Codex 本人交流，不改变原任务。"),
            interactionView: z.enum(["all", "personal"]).optional()
                .describe("[Codex read_fast/prepare/read_ready] all或省略沿用原样；personal按可核来源查本人交流（新任务默认3次），未知来源另标。按 earlier 往前翻页，固定rangeRef不变。"),
            prepareCache: z.boolean().optional()
                .describe("[read_fast/prepare] 仅在read_fast配interactionView=personal时默认false，只取本人近期范围。其余默认true，继续准备完整正文缓存。可显式选择并沿原taskId查询、取消或恢复。"),
            progressive: z.boolean().optional()
                .describe("[fetch/read_fast] 默认true，五端fetch先返回分段准备任务并给可读范围的next；false沿用完整fetch缓存路径，完整来源整理建议background=true"),
            progressiveTaskId: z.string().optional()
                .describe("[read/search/export] 使用已就绪范围的原prepare任务；export配rangeRef、lastRounds或明确轮次，仅导出该范围，conversationId填任务调用者"),
            afterProgressRevision: z.string().regex(/^[a-f0-9]{64}$/).optional()
                .describe("[prepare_status] 原样回传上次revision并设置waitSeconds，等待新增就绪内容、状态变化或到期"),
            buildOrder: z.enum(["latest", "oldest"]).optional()
                .describe("[prepare/fetch/read_fast] 分段构建优先顺序，默认latest从最新内容开始，oldest从最早内容开始"),
            blockId: z.string().optional()
                .describe("[read_ready/search_ready] 可选固定已发布块，局部轮号须随blockId使用"),
            rangeRef: z.string().optional()
                .describe("[locate_ready/read_ready/extract_ready/export] 稳定单轮引用；export同时填原progressiveTaskId。locate_ready必填，先search_ready取得hits[].ref与next，旧历史加入后仍指向同一正文"),
            query: z.string().optional()
                .describe("[list/search] 搜索关键词"),
            contextProbe: z.string().optional()
                .describe("[list] 在指定 dataChain(s)/workspaces 中以 50-120 字独特正文匹配五源候选；有时间/字节预算，多命中和 partial 均不自动选中"),
            depth: z.enum(["brief", "normal", "full"]).default("normal")
                .describe("[fetch/search/read] 返回详细度：brief=截断100字 / normal=完整文本 / full=含思考+工具结果"),
            format: z.enum(["markdown", "json"]).optional()
                .describe("[read_fast/read_hit/read_ready/search_all/search_ready/read_result] 默认按轮次与角色返回可读Markdown；json保留完整结构化结果供程序解析。缓存、来源与引用不变"),
            compactionMode: z.enum(["folded", "full", "omit"]).optional()
                .describe("[read] Claude Code 压缩续聊摘要读取方式：folded=默认折叠为临时文件 / full=展开但标记 / omit=仅保留省略标记；未传时 depth=full 自动 full，其余 folded"),
            mode: z.enum(["auto", "exact", "fuzzy", "smart"]).optional()
                .describe("[list/search] 匹配模式：auto/exact/fuzzy/smart，默认 auto"),
            contextRounds: z.number().int().min(0).optional()
                .describe("[search] 显式请求匹配轮次及前后上下文；未传或 0 只返回短匹配摘录"),
            limit: z.number().optional()
                .describe("[list/search] 最多返回多少个匹配"),
            background: z.boolean().optional()
                .describe("[deep_locate/exportBatch] 三态后台：true=强制后台 / false=同步兜底（deep_locate 不支持）/ 不传时自动后台返回 taskId"),
            taskId: z.string().optional()
                .describe("[deep_locate_status/deep_locate_cancel] 后台任务 ID"),
            waitSeconds: z.number().optional()
                .describe("[deep_locate_status] 等待秒数，建议 30-45"),
            maxFiles: z.number().optional()
                .describe("[deep_locate/search_all] 每次执行或恢复的最大扫描对话/文件数；search_all到期保留已核结果并返回partial，可沿原taskId恢复"),
            maxBytes: z.number().optional()
                .describe("[deep_locate/search_all] 每次执行的来源扫描字节预算；[read] 单段交付字节上限，会覆盖默认约100K字符预算"),
            maxHits: z.number().optional()
                .describe("[deep_locate/search] 最大命中数；search的limit别名；[search_ready] 返回的命中轮次引用上限，totalHits保留总数；[search_all] 每次执行新增命中对话数，limit只控制返回页大小"),
            deadlineMs: z.number().int().min(1).max(600000).optional()
                .describe("[list contextProbe/deep_locate/search_all/read_hit/read_fast] 本次执行总时间预算（毫秒）；search_all到期保留已确认结果并暂停为partial，沿原taskId恢复"),
            startRound: z.number().optional()
                .describe("[read/recall manual] 起始轮次（1-indexed）"),
            endRound: z.number().optional()
                .describe("[read/recall manual] 结束轮次"),
            recallMode: z.enum(["auto", "manual", "full"]).optional()
                .describe("[recall] auto=按宿主压缩信号恢复 / manual=按 startRound/endRound / full=全部 context-only 内容写临时文件"),
            continuationCursor: z.string().optional()
                .describe("[read/read_result/search_all_status] 原响应返回的续读光标；read_result配合同一调用者及结果taskId分页取得大结果全文"),
            cacheGeneration: z.string().min(1).optional()
                .describe("[search/read] 固定已发布缓存的同一 generation；可用 search 返回值继续 read，旧代缺失时报恢复建议"),
            forceRefresh: z.boolean().optional()
                .describe("[fetch] true=仅本次显式全量重建原文缓存，修复旧检查点映射；可能耗时较长，旧generation及pin保留。默认继续正常增量，不与source=cache/ls或cacheGeneration合用"),
            exportFormat: z.enum(["markdown", "pdf", "both"]).optional()
                .describe("[export] 导出格式，markdown=只导出 Markdown，pdf=Markdown+PDF 且以 PDF 为目标，both=两者都生成"),
            exportScope: z.enum(["full", "rounds", "search"]).optional()
                .describe("[export] full=整篇对话，rounds=按 startRound/endRound，search=按 query 命中窗口"),
            outputDir: z.string().optional()
                .describe("[export] 自定义导出目录；不存在时自动创建。未传则写入 memory-store/exports/conversations/..."),
            overwrite: z.boolean().optional()
                .describe("[export] true=允许覆盖 outputDir 下本工具生成的同名文件；默认创建时间戳子目录"),
            includeAssets: z.boolean().optional()
                .describe("[export] 是否复制图片/文件到 assets 并重写链接，默认 true"),
            pdfEmbedAttachments: z.enum(["off", "auto", "force"]).optional()
                .describe("[export] PDF 原生附件嵌入策略；auto=可用时尝试，off=只生成链接/清单，force=失败时报 warning/失败状态"),
            extraTypes: z.array(z.enum(["thinking", "tool_results", "code_actions", "code_diffs", "file_views"])).optional()
                .describe("[fetch/search/read] 额外拉取的内容类型"),
            messageRoles: z.array(z.enum(["user", "system", "model", "assistant", "tool", "subagent"])).optional()
                .describe("[search/read/export] 按消息角色选择性匹配、读取或导出。user=用户角色的消息与批注（可能含协作信），system=规则/压缩/自动事件，model/assistant=模型回复，tool=工具/代码/任务事件，subagent=子代理摘要"),
            chain: z.enum(CHAIN_COMPAT_INPUT_VALUES).default(DEFAULT_CHAIN)
                .describe("兼容旧参数：dataChain/modelChain 未填时沿用此链路；chain=\"windsurf\"/\"dsh\"（含别名）只作为 dataChain，chain=\"grok\"/\"agy\" 只作为 modelChain"),
            dataChain: conversationDataChainInputSchema("dataChain", "读取对话数据的宿主链路；未填用 chain。DSH（DeepSeek Harness，含 deepseek-harness 别名）与 Windsurf 只支持 dataChain；agy 与 Grok 只支持 modelChain"),
            source: z.enum(["auto", "local", "ls", "cache"]).optional()
                .describe("原文来源：Codex search/read 未传时只读已发布缓存；显式 auto/local 与 fetch 保持原文校验；ls=旧 Windsurf/Antigravity；cache=固定已发布缓存"),
            dataChains: z.array(conversationDataChainValueSchema("dataChains")).optional()
                .describe("[list/deep_locate/search_all/批量export] 显式限定多个数据源，例如 [\"codex\",\"windsurf\",\"dsh\"]；单目标范围操作使用一个具体dataChain，已有taskId的状态/取消/恢复沿用原来源"),
            workspaces: z.array(z.string()).optional()
                .describe("[list/export] 批量模式：按工作区路径过滤，可传一个或多个目录"),
            workspaceMode: z.enum(["contains", "exact", "under", "any", "all"]).optional()
                .describe("工作区过滤：contains=父子目录任意包含，exact=精确路径，under=候选在指定目录下，any/all=多工作区聚合；默认 contains"),
            workspaceScope: z.enum(["any", "primary"]).optional()
                .describe("工作区过滤范围：any=主工作区或关联工作区任意命中，primary=只匹配主工作区；默认 any，保持旧行为"),
            exportBatch: z.boolean().optional()
                .describe("[export] true=按 dataChains/workspaces/query 过滤后批量导出多条对话，每条对话独立目录"),
            batchLimit: z.number().optional()
                .describe("[export] exportBatch 时最多导出多少条候选，默认沿用 limit"),
            batchConcurrency: z.number().optional()
                .describe("[export] exportBatch 时并发导出数，默认 2，最多 4"),
            sourceFailureMode: z.enum(["warn", "fail"]).optional()
                .describe("多源查询/导出：warn=单源失败只警告并继续，fail=任一源失败即整体失败；默认 warn"),
            idResolutionMode: z.enum(["unique", "priority"]).optional()
                .describe("dataChain=auto 且传 conversationId 时：unique=并行全源唯一匹配，priority=保留旧优先级顺序；默认 unique"),
            threadMode: z.enum(["main", "children", "all"]).optional()
                .describe("[list/deep_locate/search_all/export] 线程过滤：main=主线程，children=parentConversationId的子线程，all=全部；按来源可验证关联过滤"),
            parentConversationId: z.string().optional()
                .describe("[list/search_all/export] threadMode=children时指定父线程conversationId；search_all需要准确ID"),
            parentQuery: z.string().optional()
                .describe("[list/export] threadMode=children 时用标题/ID/工作区唯一定位父线程；不唯一会返回诊断"),
            parentDataChain: conversationDataChainInputSchema("parentDataChain", "预留：父线程定位的数据源；当前主要用于 Codex 子线程过滤。DSH（DeepSeek Harness，含 deepseek-harness 别名）与 Windsurf 只支持 dataChain；agy 与 Grok 只支持 modelChain"),
            modelChain: conversationModelChainInputSchema("modelChain", "smart 搜索调用模型的链路；未填用 chain；agy=本地 agy CLI（三模型内部 fallback），Grok=本机 progrok proxy。Windsurf 与 DSH 只支持 dataChain"),
            link: z.enum(["reference", "summary", "expand_children"]).default(DEFAULT_LINK_MODE)
                .describe("Codex / WSF Devin 原生子代理呈现：reference=只给身份引用，summary=摘要，expand_children=展开可读取的子代理记录"),
            logicalChain: z.enum(["off", "explain", "auto", "strict"]).optional()
                .describe("Claude Code 链路：off=默认只读指定物理 ID；explain=只展示可能续聊候选；auto/strict=强证据时合并为逻辑对话"),
        },
};

export const goldenExtractTool = {
    name: "conversation_golden_extract",
    description: "从对话中提取关键信息（决策、发现、踩坑经验），并与现有记忆对比去重。帮助发现对话中值得持久化但尚未保存的知识。",
    inputSchema: {
            conversationId: z.string().optional().describe("对话 ID；选择progressive范围时必须显式填写当前调用者conversationId，用于任务归属核验"),
            progressiveTaskId: z.string().optional().describe("已发布范围所属的progressive任务ID，必须与非空rangeRefs配套；两者均未提供时保留原完整缓存路线"),
            rangeRefs: z.array(z.string().min(1)).optional().describe("明确选择的已发布pcache轮次引用；只提取所选范围，来源与partial标记随结果返回"),
            stepStart: z.number().optional().describe("起始步骤偏移（从对话的特定位置开始分析）"),
            stepEnd: z.number().optional().describe("结束步骤偏移"),
            autoCompare: z.boolean().optional().describe("是否自动与记忆对比去重（默认 true）"),
            workspace: z.string().optional().describe("搜索去重的目标工作区（默认搜索全部）"),
            chain: z.enum(CHAIN_COMPAT_INPUT_VALUES).optional().describe("兼容旧参数：dataChain/modelChain 未填时沿用此链路；chain=\"windsurf\" 只作为 dataChain，chain=\"grok\"/\"agy\" 只作为 modelChain"),
            dataChain: dataChainInputSchema("dataChain", "读取对话数据的宿主链路；未填用 chain，支持 windsurf；agy 与 Grok 只支持 modelChain"),
            modelChain: modelChainInputSchema("modelChain", "调用模型提取片段的链路；未填用 chain；agy=本地 CLI 的三模型内部 fallback，Grok=本机 progrok proxy。Windsurf 只支持 dataChain"),
            background: z.boolean().optional().describe("三态后台：true=强制后台立即返回 taskId / false=强制同步 / 不传时自动后台排队，后续用 taskId 查询"),
            taskId: z.string().optional().describe("查询后台提取任务的 taskId"),
            waitSeconds: z.number().optional().describe("查询后台任务时等待秒数(1-300)，任务完成时提前返回"),
        },
};

export const ConversationRawSourceSchema = z.enum(["auto", "local", "ls", "cache"]);

export const recordTool = {
    name: "record_manage",
    description: `管理对话记录（Record）。Record 是对话的结构化过程日志，按模型链路生成并保存来源和版本。
action:
- update: 触发 Record 生成/更新（拉取对话内容 → 按 modelChain 生成）
- list: 列出工作区下所有 Record 概览
- read: 读取指定 Record（支持行范围）
- search: 在 Record 中搜索关键词
- guide: 为长 Record 生成带来源的 read/search 阅读建议，不生成事实摘要
- edit: 手动修改 Record（content 替换 / append 追加）
- delete: 删除指定 Record（不传 conversationId 则清空工作区全部 Record）
- audit_ownership: 只读核查指定conversationId；recordIds显式多目标，auditAll=true明确全范围，limit按唯一ID分组，支持auditCursor续页
- repair_ownership: 归属修复，默认 dry-run，只输出迁移计划
- migrate_unknown_chain: 扫描 chain="unknown" 的历史索引，默认只读；仅四宿主权威证据唯一且完整时可显式 apply
- batch_update: 批量更新工作区内多个对话的 Record（按时间/源/工作区筛选候选，后台执行）
- bulk_update: batch_update 的安全别名，用于避开共享 broker 对 batch_update 名称的全局拦截
- recover: 列出或恢复可恢复的 Record 后台任务
- batch_delete: 删除工作区下所有 Record
- task_status: 查询后台任务状态（update/batch_update/bulk_update/guide 返回 taskId 后用此查询）
- cancel: 兼容入口，按 taskId 取消 Record 后台任务；其它后台任务优先使用 background_task_cancel
- stale_check: 检测范围内哪些 Record 已过期（对话有新内容但 Record 未跟进）；近期列表未找到的 Record 标为 unresolved，仅统计不改动`,
    inputSchema: {
            action: z.enum(["update", "list", "read", "search", "guide", "edit", "delete", "batch_update", "bulk_update", "recover", "batch_delete", "task_status", "cancel", "audit_ownership", "repair_ownership", "migrate_unknown_chain", "stale_check"])
                .describe("操作类型"),
            conversationId: z.string().optional()
                .describe("对话 ID（update 不传则自动获取当前对话）；audit默认目标，显式recordIds/auditAll时仅保留调用来源身份"),
            workspace: z.string().optional()
                .describe("Record 存储工作区路径；范围操作默认 scope=workspace，必须显式提供非空路径；共享 broker 不从 cwd 或 conversationId 猜测。audit 的来源工作区仍取原对话元数据"),
            scope: z.enum(["workspace", "global", "general"]).optional()
                .describe("[list/search/guide/audit_ownership/repair_ownership/migrate_unknown_chain/stale_check] 默认 workspace，须提供 workspace；general 显式选择通用区，global 显式选择全部范围"),
            includeGeneral: z.boolean().optional()
                .describe("[list/search/audit_ownership/stale_check] 兼容开关：显式把 general 也并入 workspace 结果，默认 false"),
            query: z.string().optional()
                .describe("[search] 搜索关键词"),
            mode: z.enum(["auto", "exact", "fuzzy", "smart"]).optional()
                .describe("[search] 搜索模式：auto/exact/fuzzy/smart，默认 auto"),
            content: z.string().optional()
                .describe("[edit] 替换全文"),
            append: z.string().optional()
                .describe("[edit] 追加到末尾"),
            startLine: z.number().optional()
                .describe("[read] 起始行号"),
            endLine: z.number().optional()
                .describe("[read] 结束行号"),
            view: z.enum(["raw", "outline", "state", "outputs", "lessons", "risks", "verification", "phase", "custom"]).optional()
                .describe("[read] 结构化视图。未传则保持旧全文读取行为"),
            phaseIds: z.array(z.union([z.string(), z.number()])).optional()
                .describe("[read/search] 限定 Phase，例如 [1] 或 [\"phase-1\"]"),
            startBlockId: z.string().optional()
                .describe("[read] 从指定 reader block 继续读取，通常来自上次结构化读取的 nextReadHint.startBlockId"),
            sectionTypes: z.array(z.enum(RECORD_SECTION_TYPES)).optional()
                .describe("[read/search] 限定 Record 区块类型"),
            include: z.array(z.enum(RECORD_SECTION_TYPES)).optional()
                .describe("[read] 只包含指定区块类型"),
            exclude: z.array(z.enum(RECORD_SECTION_TYPES)).optional()
                .describe("[read] 排除指定区块类型"),
            maxChars: z.number().optional()
                .describe("[read/search/guide] 最大输出字符数，结构化读取会按 block 边界截断"),
            format: z.enum(["text", "json"]).optional()
                .describe("[read/search/guide/audit_ownership] 返回格式，默认 text；audit JSON包含本页全部结果、覆盖范围及继续游标"),
            withCitations: z.boolean().optional()
                .describe("[read] 是否输出 block/行号来源，默认 true"),
            indexMode: z.enum(["auto", "reuse", "rebuild", "off"]).optional()
                .describe("[read/search/guide] reader index 策略，auto=复用新鲜索引或懒重建"),
            recordIds: z.array(z.string()).optional()
                .describe("[search/guide/audit_ownership] 限定多个 Record ID；audit中显式列表覆盖conversationId目标，不能与auditAll并用"),
            auditAll: z.boolean().optional()
                .describe("[audit_ownership] 显式检查所选scope的全部Record，默认false；conversationId此时只作调用来源，按limit分页"),
            auditCursor: z.string().max(1024).optional()
                .describe("[audit_ownership] 上一页返回的nextAuditCursor，须保持范围和目标参数；索引变化时拒绝继续"),
            searchScope: z.enum(["record", "phase", "section", "item"]).optional()
                .describe("[search] 结果粒度，不复用 scope，避免和 workspace/global/general 冲突"),
            goal: z.string().optional()
                .describe("[guide] 阅读目标，用于生成 read/search 建议"),
            maxRecommendations: z.number().optional()
                .describe("[guide] 最多返回建议数量，默认 5"),
            after: z.string().optional()
                .describe("[batch_update/bulk_update] 只处理此时间之后的对话(ISO/YYYY-MM-DD)"),
            before: z.string().optional()
                .describe("[batch_update/bulk_update] 只处理此时间之前的对话"),
            limit: z.number().int().min(1).max(200).optional()
                .describe("[list/search/batch_update/bulk_update/audit_ownership/stale_check] 1..200正整数；audit默认50，实际核查唯一ID数，同ID全部副本保留；批量更新非force上限50、force上限200，默认10/200"),
            force: z.boolean().optional()
                .describe("[update/batch_update/bulk_update] 强制更新已有Record；update 时绕过“已是最新”短路并重新生成"),
            stale_only: z.boolean().optional()
                .describe("[batch_update/bulk_update] 始终只选择已过期的 Record；优先级高于 force"),
            dryRun: z.boolean().optional()
                .describe("[repair_ownership] 默认 true，只报告计划不移动文件"),
            apply: z.boolean().optional()
                .describe("[migrate_unknown_chain] 默认 false，只读扫描四宿主权威 source evidence；true 时仅对唯一完整 Match 的 Patch 逐条执行 index revision/hash CAS，Conflict/Unresolved 永不写入"),
            backup: z.boolean().optional()
                .describe("[repair_ownership] 真正迁移前备份 Record 正文和索引，默认 true"),
            waitSeconds: z.number().optional()
                .describe("[task_status] 后台任务查询等待秒数(1-300)，任务完成时提前返回"),
            background: z.boolean().optional()
                .describe("[update/batch_update/bulk_update] 三态后台：true=接纳后立即返回 taskId / false=先完成 scheduler L2 接纳，再等待同一 ledger 终态 / 不传时保持自动后台"),
            parallelMode: z.enum(["off", "auto", "force"]).optional()
                .describe("[update] 实验性 Record 并行管线：off=关闭(默认)，auto=高密对话自动启用，force=能切出多批时强制启用"),
            logicalChain: z.enum(["off", "explain", "auto", "strict"]).optional()
                .describe("[update] Claude Code Record 更新：off=只用指定物理 ID；auto=强证据时合并逻辑续聊链，默认 claude-code 使用 auto"),
            source: ConversationRawSourceSchema.default("auto")
                .describe("[update/batch_update/bulk_update] 原始对话来源：auto=自动比较 PB/LS/本地源，local=只读本地 JSONL/PB/DSH，ls=只读 LS，cache=只用最新 fetch 缓存"),
            taskId: z.string().optional()
                .describe("[task_status/cancel/recover] 后台任务 ID"),
            chain: z.enum(CHAIN_COMPAT_INPUT_VALUES).default(DEFAULT_CHAIN)
                .describe("兼容旧参数：dataChain/modelChain 未传时沿用；chain=\"windsurf\" 只作为 dataChain，chain=\"grok\"/\"agy\" 只作为 modelChain"),
            dataChain: dataChainInputSchema("dataChain", "对话数据链路：auto=当前宿主优先，支持 antigravity/codex/claude-code/windsurf；agy 与 Grok 只支持 modelChain"),
            modelChain: modelChainInputSchema("modelChain", "模型链路：auto=Grok→（MEMORY_STORE_AGY_AUTO_ENABLED=1 时）agy→Antigravity→Codex→可选 Claude Code CLI；agy=本地 CLI 的三模型内部 fallback，claude-code=显式 Claude Code CLI；Windsurf 只支持 dataChain"),
        },
};

export const StageGuardSchema = z.object({
    action: z.enum(["start", "preflight", "check", "status", "cancel"])
        .describe("start=注册守卫，preflight=可选本地预检附件和送审容量，不计次不调模型；check=正式审核，status=查看，cancel=取消。阶段开始前 start，完成后必须 check 通过才能标记完成。"),
    reuseTaskId: z.string().min(1).optional()
        .describe("preflight/check：沿本守卫的可补交任务复用材料清单，只传变化项；重读原件，不复用结论。查询进度请用 taskId。"),
    visualReview: z.string().trim().min(1).optional()
        .describe("preflight/check：本地独立读图记录 JSON，适用于本次明确列出的整组图片，单件同名字段优先。不会读取只在报告里提及的图片。"),
    taskFiles: z.array(z.string()).optional()
        .describe("start 时必填：至少一个可读Task.md完整绝对路径；check若提供必须与注册一致"),
    planFiles: z.array(z.string()).optional()
        .describe("有Plan/Task的工程在start时显式提供可读Plan完整绝对路径；单文件小任务可省略；check若提供必须与注册一致"),
    stageId: z.string().optional()
        .describe("有Plan或多阶段Task时在start明确具体Stage，如 'Stage 3'；单文件小任务可省略"),
    childScopeId: z.string().optional()
        .describe("可选：子任务 Guard 的稳定范围 ID；传入时必须同时传 scopeSelectors"),
    scopeSelectors: z.array(z.string().min(1)).optional()
        .describe("可选：子任务审核范围的稳定 Task 编号、小标题或任务锚点"),
    force: z.boolean().optional()
        .describe("start 时可选：仅在同一 GuardKey 已活跃时允许精确替换旧 Guard"),
    listAll: z.boolean().optional()
        .describe("status 时可选：直接列出全部活跃 Guard，不读取对话"),
    conversationId: z.string().optional()
        .describe("显式指定要守卫的对话 ID；preflight 必填，跨宿主场景建议传入"),
    chain: z.enum(CHAIN_COMPAT_INPUT_VALUES).default(DEFAULT_CHAIN)
        .describe("兼容旧参数：chain=\"windsurf\" 只作为数据链路；chain=\"grok\"/\"agy\" 只作为模型链路"),
    dataChain: dataChainInputSchema("dataChain", "可选：Guard 读取执行记录的链路，支持 antigravity/codex/claude-code/windsurf；agy 与 Grok 只支持 modelChain，未填默认 auto"),
    modelChain: modelChainInputSchema("modelChain", "模型链路：auto=Grok→（MEMORY_STORE_AGY_AUTO_ENABLED=1 时）agy→Antigravity→Codex→可选 Claude Code CLI；agy=本地 CLI 的三模型内部 fallback；Windsurf 只支持 dataChain"),
    startRound: z.number().optional()
        .describe("start 时可选：起始轮次（默认当前轮次）。可手动设为更早的轮次以覆盖已完成的工作"),
    appealNote: z.string().optional()
        .describe("preflight/check 时可选：AI 申诉说明（附加给审核模型参考）"),
    evidence: z.union([z.string(), z.array(z.string())]).optional()
        .transform(value => Array.isArray(value) ? value.join("\n") : value)
        .describe("preflight/check 时可选：补录证据，支持字符串或字符串数组；数组按换行合并，后台恢复保持相同文本（格式：文件名:行号 内容描述）"),
    evidenceFiles: z.array(z.string()).optional()
        .describe("preflight/check 时可选：外部证据文件路径列表。PDF/Word/Excel/EPUB/图片/视频会先生成纯文本证据索引，再进入 Guard 审查"),
    evidenceAssets: z.array(z.object({
        path: z.string().describe("外部证据文件绝对路径或相对路径"),
        visualReview: z.string().trim().min(1).optional().describe("图片可附独立读图报告 JSON 路径，多图可共用。preflight 可生成含图片摘要的填写样例；默认不发送图片。"),
        label: z.string().optional().describe("证据标签，便于 Guard 报告显示"),
        type: z.string().optional().describe("可选类型提示：text/csv/image/pdf/doc/sheet/epub/video/binary；manifest读取version=1的显式证据清单"),
        role: z.string().optional().describe("reference/context/optional为参考，其它角色及省略值均为必需；如report/screenshot/spec/output"),
        range: z.string().optional().describe("可选范围：1-80、first200、last120；JSON原件可用json:/field或json:[\"/request\",\"/result/status\"]精确取原字段，缺字段在本地报告"),
        maxChars: z.number().optional().describe("单项完整序列化字符硬限，包含正文、路径、标签和诊断；不足时报告完整所需及差额"),
    })).optional()
        .describe("preflight/check 时可选：结构化外部原件；也会自动加载Task内匹配当前stageId/childScopeId的guard-evidence代码块声明，避免重复拼送材料"),
    evidenceIndexMode: z.enum(["auto", "reuse", "rebuild", "off"]).optional()
        .describe("外部证据索引策略：auto=复用新鲜索引或重建，reuse=只复用缓存，rebuild=强制重建，off=只记录未读取提示"),
    executionEvidenceRole: z.enum(["required", "reference"]).optional()
        .describe("preflight/check 时可选，默认 required；仅有显式必需外部证据时可把对话执行记录设为参考，覆盖缺口仍显示"),
        background: z.boolean().optional()
            .describe("true立即返回taskId；false或未填先同步等待最多45秒，未结束返回同一持久taskId继续查，始终以明确通过结果解除锁"),
    taskId: z.string().optional()
        .describe("check 时查询、cancel 时取消同一个后台 Guard 检查任务的 taskId"),
    waitSeconds: z.number().optional()
        .describe("查询后台任务时等待秒数(1-300)，任务完成时提前返回"),
});

export const stageGuardTool = {
    name: "stage_guard",
    description: "任务完整性自动验证：start 注册，check 独立检查。材料多可先 preflight 本地核对缺件和预算，补交用 reuseTaskId。status 查看，cancel 取消。" +
        "配合 RULES 强制调用，每个 Stage 完成前必须 check 通过后才能标记完成。",
    inputSchema: StageGuardSchema.shape,
};

export const BackgroundTaskStatusSchema = {
    taskId: z.string().describe("后台任务 ID"),
    waitSeconds: z.number().optional().describe("查询后台任务时等待秒数(1-300)，任务完成时提前返回"),
};

export const BackgroundTaskCancelSchema = {
    taskId: z.string().describe("后台任务 ID"),
    reason: z.string().optional().describe("取消原因，默认 用户取消"),
};

export const backgroundTaskStatusTool = {
    name: "background_task_status",
    description: "统一查询 task-backed 后台任务状态。兼容旧入口：record_manage(task_status)、stage_guard(check, taskId)、conversation_read_original(deep_locate_status)、conversation_golden_extract(taskId)。",
    inputSchema: BackgroundTaskStatusSchema,
};

export const backgroundTaskCancelTool = {
    name: "background_task_cancel",
    description: "统一取消 task-backed 后台任务。兼容旧入口：conversation_read_original(deep_locate_cancel)；stage_guard(action=\"cancel\") 保留原“取消 Guard 锁”语义，不走这里。",
    inputSchema: BackgroundTaskCancelSchema,
};

