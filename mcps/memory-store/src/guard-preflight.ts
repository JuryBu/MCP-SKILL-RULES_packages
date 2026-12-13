import { buildGuardInputBundle, formatCoverageText, formatEvidenceManifest, mergeGuardFinalCoverage, renderGuardPromptForProvider, type GuardPromptInput } from "./guard-engine.js";
import { buildGuardEvidenceIndexes, type GuardEvidenceAssetInput, type GuardEvidenceIndexMode } from "./guard-evidence-index.js";
import { guardAttachmentSummary, isGuardReference, previewProviderCoverage, referenceIndexBlocks, requiredIndexBlocks } from "./guard-evidence-feedback.js";
import type { GuardState } from "./guard-store.js";

interface PreviewRequest {
    assets: GuardEvidenceAssetInput[];
    gaps: string[];
    model: string;
    evidence?: string;
    appealNote?: string;
    evidenceIndexMode?: GuardEvidenceIndexMode;
    executionEvidenceRole?: "required" | "reference";
}

export async function previewGuardEvidence(state: GuardState, request: PreviewRequest): Promise<string> {
    const bundle = buildGuardInputBundle(state.planFiles, state.taskFiles, state.stageId, state.scopeSelectors);
    const external = await buildGuardEvidenceIndexes(request.assets, { indexMode: request.evidenceIndexMode, preview: true });
    const coverage = mergeGuardFinalCoverage(bundle.coverage, external);
    const required = external.items.some(item => !isGuardReference(item.role));
    const invalidReference = request.executionEvidenceRole === "reference" && !required;
    const gaps = [...new Set([...request.gaps, ...(bundle.coverage.requiredGaps || []),
        ...(invalidReference ? ["执行记录作参考时，至少要提供一项必需的外部原件。"] : [])])];
    const input: GuardPromptInput = {
        planContent: bundle.planContent, taskContent: bundle.taskContent, executionRecord: "",
        executionEvidenceRole: request.executionEvidenceRole,
        coverageText: formatCoverageText({ coverage }), coverageState: coverage,
        evidenceText: bundle.evidenceText,
        evidenceTextSourceChars: formatEvidenceManifest(bundle.evidenceManifest, Number.MAX_SAFE_INTEGER).length,
        evidenceIndexText: external.text, evidenceIndexSourceChars: external.coverage.sourceChars,
        hasRequiredExternalAssets: required, requiredExternalBlocks: requiredIndexBlocks(external),
        referenceExternalBlocks: referenceIndexBlocks(external),
        stageId: state.stageId, scopeSelectors: state.scopeSelectors, evidence: request.evidence, appealNote: request.appealNote,
    };
    const providers = request.model === "auto" ? ["grok", "agy", "antigravity", "codex", "claude-code"] : [request.model];
    const budgets = providers.map(provider => {
        try {
            return previewProviderCoverage(external, renderGuardPromptForProvider(input, provider));
        } catch (error) {
            return `- ${provider}：无法容纳审核模板，${error instanceof Error ? error.message : String(error)}`;
        }
    });
    return [
        "## 送审前核对（只读，未调用模型，未计次，不是审核结论）",
        ...gaps.map(gap => `- 目标或声明：${gap}`),
        guardAttachmentSummary(external, true),
        "### 送审容量估计",
        "按本地已知材料估算，未取执行记录、未运行额外索引或模型定位，正式送审仍逐项复核。以下数字为字符数，不代表模型当前可用。",
        ...budgets,
        "原件读不到时补路径或范围；参考项未放入不等于必需项缺失。确认后沿同一守卫用 check，不必重新 start。",
    ].filter(Boolean).join("\n");
}
