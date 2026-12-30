import path from "node:path";
import { guardIndexLimits, type GuardEvidenceIndexItem, type GuardEvidenceIndexResult } from "./guard-evidence-index.js";
import type { GuardPromptRender } from "./guard-engine.js";

export function isGuardReference(role?: string): boolean {
    return ["reference", "context", "optional"].includes((role || "").trim().toLowerCase());
}

export function groupGuardGaps(gaps: string[]): string {
    const groups = new Map<string, string[]>();
    for (const gap of gaps) {
        const match = /^asset (\d+): (.+)$/u.exec(gap);
        const reason = match?.[2] || gap;
        const indices = groups.get(reason) || [];
        if (match) indices.push(match[1]);
        groups.set(reason, indices);
    }
    return [...groups].map(([reason, indices]) => indices.length
        ? `asset ${indices.join(",")}: ${reason}` : reason).join("; ") || "none";
}

function displayName(item: GuardEvidenceIndexItem): string {
    return (item.label || path.basename(item.path)).replace(/[\r\n\t]+/gu, " ");
}

function cost(item: GuardEvidenceIndexItem): string {
    const required = item.budget?.requiredChars;
    if (required === undefined || !item.budget?.completeSourceKnown) return `已放 ${item.includedChars}，完整用量待核`;
    return item.budget.shortfallChars > 0
        ? `需 ${required}，分到 ${item.budget.grantedChars}，差 ${item.budget.shortfallChars}`
        : `${item.includedChars} 字符`;
}

function classifyIssue(item: GuardEvidenceIndexItem): string {
    const reason = item.coverageGaps.join(" ");
    if (reason.includes("visual_review_invalid:")) return item.coverageGaps[0].replace("visual_review_invalid:", "逐图核对未通过：");
    if (reason.includes("image_metadata_only")) return "仅有图片元信息，请用 visualReview 关联独立读图记录";
    if (reason.includes("checksum_manifest_binary:")) return "校验清单含 NUL/非 UTF-8 或非法控制符（疑似二进制），拒绝作为可读文本，请核对原件";
    if (reason.includes("checksum_manifest_empty:")) return "校验清单为空或仅含空白，请核对原件后再提交";
    if (reason.includes("checksum_manifest_symlink:")) return "校验清单为符号链接，请提供常规文本文件原件";
    if (reason.includes("checksum_manifest_changed:")) return "校验清单读取期间发生变化，请稳定后重新提交";
    if (reason.includes("checksum_manifest_truncated:")) return "校验清单超过读取字节上限，尾部内容未核验，请拆小清单后再提交";
    if (reason.includes("当前类型 binary")) return "未识别为可读文本（按 binary 未读取）；若确需为该原件改 type=\"text\"，请不要传 reuseTaskId，直接发起普通 check（不用重新 start）并列齐全部原件及新增项";
    if (reason.includes("preview_only:")) return "需另做索引，预检未调用模型，实际用量待定";
    if (reason.includes("per_file_budget_")) return "单件超额，调整此项 maxChars 或精确指定验收所需范围";
    if (reason.includes("total_budget_")) return "总额不足，先去掉重复参考材料或缩到必需的原文字段";
    if (reason.includes("文件不存在")) return "找不到原件，核对路径";
    return item.coverageGaps[0] || item.warnings[0] || "核对原件的可读范围";
}

export function guardAttachmentSummary(external: GuardEvidenceIndexResult, details = false): string {
    const { items, coverage } = external;
    const limits = guardIndexLimits();
    const required = items.filter(item => !isGuardReference(item.role));
    const groups = new Map<string, string[]>();
    const lines = [
        `附件索引：${coverage.includedChars}/${limits.total} 字符，余 ${Math.max(0, limits.total - coverage.includedChars)}；单件默认 ${limits.file}（含路径及说明）。`,
        `必需 ${required.filter(item => item.readStatus === "complete").length}/${required.length} 份完整；全部 ${items.length} 份中，${coverage.partialAssets} 份只读到部分，${coverage.unreadAssets} 份未读。`,
    ];
    items.forEach((item, index) => {
        if (item.readStatus === "complete") return;
        const action = (isGuardReference(item.role) ? "参考" : "必需") + " · " + classifyIssue(item);
        const names = groups.get(action) || [];
        names.push(`#${index + 1} ${displayName(item)}（${cost(item)}）`);
        groups.set(action, names);
    });
    for (const [reason, names] of groups) {
        lines.push(`- ${reason}：${names.join("、")}`);
    }
    if (coverage.truncated) {
        const largest = items.filter(item => item.includedChars > 0).sort((left, right) => right.includedChars - left.includedChars).slice(0, 3);
        if (largest.length) lines.push("占用最多：" + largest.map(item => `${displayName(item)} ${item.includedChars}`).join("、"));
    }
    if (details) {
        const complete = items.flatMap((item, index) => item.readStatus === "complete"
            ? [`#${index + 1} ${displayName(item)}${item.ingestMode === "visual_review" ? "（已核原图与独立记录）" : ""}：${cost(item)}`] : []);
        if (complete.length) lines.push("已放入：" + complete.join("、"));
        const missingReviews = items.filter(item => item.ingestMode === "image_metadata" && item.sourceSha256);
        if (missingReviews.length) {
            lines.push("可把下列图源信息交给独立审阅者，实际看图后填写观察范围和画面依据。多图共用一份报告，证据项用 visualReview 指向它。空白内容不能通过。",
                JSON.stringify({ version: 1, reviewer: "", images: missingReviews.map(item => ({
                    path: item.path, sha256: item.sourceSha256, sizeBytes: item.sizeBytes, scope: "", observations: "",
                })) }));
        }
    }
    return lines.join("\n");
}

export function requiredIndexBlocks(external: GuardEvidenceIndexResult): string[] {
    return external.items.flatMap(item => !isGuardReference(item.role) && item.includedStart !== undefined && item.includedEnd !== undefined
        ? [external.text.slice(item.includedStart, item.includedEnd)] : []);
}

export function referenceIndexBlocks(external: GuardEvidenceIndexResult): string[] {
    return external.items.filter(item => isGuardReference(item.role)
        && item.includedStart !== undefined && item.includedEnd !== undefined)
        .sort((left, right) => left.includedStart! - right.includedStart!)
        .map(item => external.text.slice(item.includedStart, item.includedEnd));
}

export function previewProviderCoverage(external: GuardEvidenceIndexResult, rendered: GuardPromptRender): string {
    const { budget, prompt } = rendered;
    const section = budget.sections.find(part => part.name === "evidenceIndexText");
    const excluded = external.items.flatMap((item, index) => {
        if (item.includedStart === undefined || item.includedEnd === undefined || !item.includedChars) return [];
        if (prompt.includes(external.text.slice(item.includedStart, item.includedEnd))) return [];
        return [`#${index + 1} ${displayName(item)}（${isGuardReference(item.role) ? "参考" : "必需"}）`];
    });
    const reduced = budget.sections.filter(part => part.name !== "evidenceIndexText" && part.compressedChars > 0)
        .map(part => `${part.name} 少 ${part.compressedChars} 字符`);
    return [
        `- ${budget.provider}：预计 ${budget.promptChars}/${budget.inputBudgetChars}，最多余 ${Math.max(0, budget.inputBudgetChars - budget.promptChars)}；附件放入 ${section?.includedChars || 0}/${external.text.length} 字符。`,
        excluded.length ? "送审放不全：" + excluded.join("、") : "",
        reduced.length ? "其它裁剪：" + reduced.join("；") : "",
    ].filter(Boolean).join(" ");
}
