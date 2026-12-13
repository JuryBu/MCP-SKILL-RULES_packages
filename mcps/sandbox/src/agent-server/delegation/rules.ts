import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AgentFault } from '../protocol.js';

export interface ModelRuleDocument {
    sourceId: string;
    revision: string;
    text: string;
}

const EXPECTED_RULE_SCHEMA_HINT = {
    rulesVersion: 'sandbox-agent-model-rules/v1',
    entries: [{
        taskKind: 'review',
        profileId: '<profileId>',
        modelId: '<modelId>',
        reasoningEffort: 'medium',
        requiredCapabilities: ['tools'],
        maxOutputTokens: 4096,
    }],
};

export async function readModelRuleDocument(file: string, baseDir?: string): Promise<ModelRuleDocument> {
    const candidatePath = !path.isAbsolute(file) && baseDir ? path.resolve(baseDir, file) : file;
    let handle;
    let resolvedPath: string;
    try {
        resolvedPath = await realpath(candidatePath);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
            throw new AgentFault('MODEL_RULES_INVALID',
                `模型规则文件不存在：${candidatePath}（请确认 options.modelRulesRef 或 profile.globalModelRulesRef 指向可读文件）`,
                { sourceId: file, resolvedPath: candidatePath, reason: 'file_not_found' });
        }
        throw new AgentFault('MODEL_RULES_INVALID',
            `无法访问模型规则文件：${candidatePath}${code ? `（${code}）` : ''}`,
            { sourceId: file, resolvedPath: candidatePath, reason: 'file_unreadable', fsCode: code ?? null });
    }
    try {
        handle = await open(resolvedPath, 'r');
        const before = await handle.stat();
        if (!before.isFile()) {
            throw new AgentFault('MODEL_RULES_INVALID', `模型规则路径不是普通文件：${resolvedPath}`,
                { sourceId: file, resolvedPath, reason: 'not_a_file' });
        }
        if (before.size > 262144) {
            throw new AgentFault('MODEL_RULES_INVALID', `模型规则文件超出 256 KiB 上限（实际 ${before.size} 字节）：${resolvedPath}`,
                { sourceId: file, resolvedPath, reason: 'size_exceeded', bytes: before.size, maxBytes: 262144 });
        }
        const bytes = Buffer.alloc(262145);
        let length = 0;
        while (length < bytes.length) {
            const next = await handle.read(bytes, length, bytes.length - length, length);
            if (!next.bytesRead) break;
            length += next.bytesRead;
        }
        const after = await handle.stat();
        if (length > 262144 || before.size !== after.size || before.mtimeMs !== after.mtimeMs || length !== after.size) {
            throw new AgentFault('MODEL_RULES_INVALID', `模型规则文件在读取期间发生变化或超出 256 KiB：${resolvedPath}`,
                { sourceId: file, resolvedPath, reason: 'file_changed_during_read' });
        }
        let text: string;
        try {
            text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
        } catch {
            throw new AgentFault('MODEL_RULES_INVALID', `模型规则文件不是合法 UTF-8 编码：${resolvedPath}`,
                { sourceId: file, resolvedPath, reason: 'invalid_utf8' });
        }
        const document = { sourceId: resolvedPath, revision: createHash('sha256').update(text).digest('hex'), text };
        parseModelRules(document, 'task');
        return document;
    } catch (error) {
        if (error instanceof AgentFault) throw error;
        throw new AgentFault('MODEL_RULES_INVALID', `读取模型规则文件失败：${resolvedPath}`,
            { sourceId: file, resolvedPath, reason: 'read_failed' });
    } finally { await handle?.close(); }
}

const entrySchema = z.object({ taskKind: z.string().min(1).max(128), profileId: z.string().min(1).max(256), modelId: z.string().min(1).max(256),
    reasoningEffort: z.string().min(1).max(32), requiredCapabilities: z.array(z.string().min(1).max(128)).max(64),
    maxOutputTokens: z.number().int().min(1).max(1048576) }).strict();
const rulesSchema = z.object({ rulesVersion: z.union([z.literal('sandbox-agent-model-rules/v1'), z.literal(1)]), entries: z.array(entrySchema).min(1).max(128) }).strict();

export type DelegationModelRule = z.infer<typeof entrySchema>;

export interface FixedModelRules {
    sourceId: string;
    revision: string;
    hash: string;
    source: 'task' | 'api_global';
    entries: DelegationModelRule[];
}

export function parseModelRules(document: ModelRuleDocument, source: FixedModelRules['source']): FixedModelRules {
    if (!document.sourceId || !document.revision || Buffer.byteLength(document.text) > 262144) {
        throw new AgentFault('MODEL_RULES_INVALID', '模型规则文档缺少标识、修订或超出 256 KiB',
            { sourceId: document.sourceId, revision: document.revision, reason: 'invalid_document_envelope' });
    }
    const text = document.text.trim();
    let candidate: unknown;
    if (text.startsWith('{')) {
        try {
            candidate = JSON.parse(text);
        } catch (error) {
            throw new AgentFault('MODEL_RULES_INVALID',
                `模型规则 JSON 语法无效：${error instanceof Error ? error.message : '解析失败'}`,
                { sourceId: document.sourceId, revision: document.revision, reason: 'json_syntax_error', expectedSchema: EXPECTED_RULE_SCHEMA_HINT });
        }
    } else {
        const blocks: unknown[] = [];
        for (const match of text.matchAll(/```(?:sandbox-agent-model-rules\/v1|json)\s*\n([\s\S]*?)\n```/g)) {
            let block: unknown;
            try { block = JSON.parse(match[1]); }
            catch (error) {
                throw new AgentFault('MODEL_RULES_INVALID',
                    `模型规则 Markdown 代码块 JSON 语法无效：${error instanceof Error ? error.message : '解析失败'}`,
                    { sourceId: document.sourceId, revision: document.revision, reason: 'markdown_block_json_error', expectedSchema: EXPECTED_RULE_SCHEMA_HINT });
            }
            if (block && typeof block === 'object' && !Array.isArray(block)) {
                const version = (block as Record<string, unknown>).rulesVersion;
                if (version === 'sandbox-agent-model-rules/v1' || version === 1) blocks.push(block);
            }
        }
        if (blocks.length !== 1) {
            throw new AgentFault('MODEL_RULES_INVALID',
                `模型规则 Markdown 须包含且仅包含 1 个 rulesVersion 为 "sandbox-agent-model-rules/v1"（或 1）的 JSON 代码块（当前找到 ${blocks.length} 个）`,
                { sourceId: document.sourceId, revision: document.revision, reason: 'markdown_block_count_invalid', foundBlocks: blocks.length, expectedSchema: EXPECTED_RULE_SCHEMA_HINT });
        }
        candidate = blocks[0];
    }
    const result = rulesSchema.safeParse(candidate);
    if (!result.success) {
        const issues = result.error.issues.slice(0, 8).map(issue => ({
            path: issue.path.join('.') || '(root)',
            code: issue.code,
            message: issue.message,
        }));
        const summary = issues.map(item => `${item.path}: ${item.message}`).join('; ');
        throw new AgentFault('MODEL_RULES_INVALID',
            `模型规则字段校验失败（${summary}）；顶层仅允许 rulesVersion 与 entries，每条 entry 必填 taskKind/profileId/modelId/reasoningEffort/requiredCapabilities/maxOutputTokens 且不得含额外字段`,
            { sourceId: document.sourceId, revision: document.revision, reason: 'schema_validation_failed', issues, expectedSchema: EXPECTED_RULE_SCHEMA_HINT });
    }
    const kinds = result.data.entries.map(entry => entry.taskKind);
    const seen = new Set<string>();
    const duplicates = [...new Set(kinds.filter(kind => seen.has(kind) ? true : (seen.add(kind), false)))];
    if (duplicates.length > 0) {
        throw new AgentFault('MODEL_RULES_INVALID', `模型规则存在重复 taskKind：${duplicates.join(', ')}`,
            { sourceId: document.sourceId, revision: document.revision, reason: 'duplicate_task_kind', duplicates });
    }
    return { sourceId: document.sourceId, revision: document.revision, hash: createHash('sha256').update(document.text).digest('hex'),
        source, entries: structuredClone(result.data.entries) };
}

export function selectModelRules(taskDocument?: ModelRuleDocument | null, apiGlobalDocument?: ModelRuleDocument | null): FixedModelRules {
    if (taskDocument !== undefined && taskDocument !== null) return parseModelRules(taskDocument, 'task');
    if (apiGlobalDocument) return parseModelRules(apiGlobalDocument, 'api_global');
    throw new AgentFault('MODEL_RULES_REQUIRED', '内部派发需要本次模型规则文档或API配置的全局模型文档');
}

export function ruleForTask(rules: FixedModelRules, taskKind: string): DelegationModelRule {
    const matching = rules.entries.filter(entry => entry.taskKind === taskKind);
    if (matching.length !== 1) {
        const availableTaskKinds = rules.entries.map(entry => entry.taskKind);
        throw new AgentFault('MODEL_RULES_INVALID',
            `任务类别 "${taskKind}" 未在已固定模型规则中定义（当前可用 taskKind：${availableTaskKinds.join(', ') || '无'}）`,
            { taskKind, availableTaskKinds, sourceId: rules.sourceId });
    }
    return structuredClone(matching[0]);
}
