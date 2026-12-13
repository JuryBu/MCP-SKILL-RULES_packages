import fs from "fs";
import path from "path";
import crypto from "crypto";
import { guardIndexLimits, type GuardEvidenceAssetInput } from "./guard-evidence-index.js";

const MAX_DECLARATION_BYTES = 512 * 1024;
const MAX_DECLARED_ASSETS = 128;

function readDeclarationFile(filePath: string): { text: string; sha256: string } {
    const descriptor = fs.openSync(filePath, "r");
    try {
        const buffer = Buffer.alloc(MAX_DECLARATION_BYTES + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
            const count = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
            if (!count) break;
            bytes += count;
        }
        if (bytes > MAX_DECLARATION_BYTES) throw new Error("evidence declaration exceeds 512KiB");
        const source = buffer.subarray(0, bytes);
        return { text: source.toString("utf8").replace(/^\uFEFF/u, ""), sha256: crypto.createHash("sha256").update(source).digest("hex") };
    } finally {
        fs.closeSync(descriptor);
    }
}

function normalizeDeclaredAsset(value: unknown, basePath: string): GuardEvidenceAssetInput {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("evidence asset must be an object");
    const asset = value as Record<string, unknown>;
    if (typeof asset.path !== "string" || !asset.path.trim() || asset.path.includes("\0")) throw new Error("evidence asset requires a valid path");
    for (const field of ["label", "type", "role", "range"] as const) {
        if (asset[field] !== undefined && typeof asset[field] !== "string") throw new Error(`evidence asset ${field} must be a string`);
    }
    if (asset.type === "manifest") throw new Error("nested evidence manifests are not supported");
    if (asset.visualReview !== undefined && (typeof asset.visualReview !== "string" || !asset.visualReview.trim() || asset.visualReview.includes("\0"))) {
        throw new Error("visualReview 需要本地逐图核对报告路径");
    }
    if (asset.maxChars !== undefined && (!Number.isSafeInteger(asset.maxChars) || Number(asset.maxChars) < 1)) throw new Error("evidence asset maxChars must be a positive integer");
    return {
        path: path.resolve(basePath, asset.path),
        label: asset.label as string | undefined,
        type: asset.type as string | undefined,
        role: asset.role as string | undefined,
        range: asset.range as string | undefined,
        maxChars: asset.maxChars as number | undefined,
        ...(typeof asset.visualReview === "string" ? { visualReview: path.resolve(basePath, asset.visualReview) } : {}),
    };
}

function sameLocalPath(left: string, right: string): boolean {
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function mergeDeclaredSupplements(assets: GuardEvidenceAssetInput[], explicit: Set<GuardEvidenceAssetInput>, gaps: string[]): GuardEvidenceAssetInput[] {
    const declarations = assets.filter(asset => !explicit.has(asset));
    if (!declarations.length) return assets;
    const merged = new Set<GuardEvidenceAssetInput>();
    for (const patch of explicit) {
        if (patch.maxChars === undefined && !patch.visualReview) continue;
        const matches = declarations.filter(asset => sameLocalPath(asset.path, patch.path)
            && (asset.range || "") === (patch.range || "")
            && (!patch.label || !asset.label || patch.label === asset.label)
            && (!patch.type || patch.type === asset.type)
            && (!patch.role || patch.role === (asset.role || "required")));
        if (!matches.length) continue;
        if (matches.length > 1) {
            gaps.push(`同一原件有多项声明，请用原标签、范围和角色指定补交项：${patch.path}`);
            continue;
        }
        const original = matches[0];
        if (patch.visualReview && original.visualReview && !sameLocalPath(original.visualReview, patch.visualReview)) {
            gaps.push(`逐图核对报告与原声明冲突，请在原清单中更新：${patch.path}`);
            continue;
        }
        if (patch.maxChars !== undefined && patch.maxChars > (original.maxChars ?? guardIndexLimits().file)) original.maxChars = patch.maxChars;
        if (patch.visualReview) original.visualReview = patch.visualReview;
        if (patch.label && !original.label) original.label = patch.label;
        merged.add(patch);
    }
    return assets.filter(asset => !merged.has(asset));
}

export function resolveGuardEvidenceDeclarations(input: {
    taskFiles: string[];
    stageId: string;
    childScopeId: string;
    assets?: GuardEvidenceAssetInput[];
    visualReview?: string;
}): { assets: GuardEvidenceAssetInput[]; gaps: string[]; declarations: Array<{ path: string; sha256: string }> } {
    let assets: GuardEvidenceAssetInput[] = [];
    const explicit = new Set<GuardEvidenceAssetInput>();
    const gaps: string[] = [];
    const declarations: Array<{ path: string; sha256: string }> = [];
    const append = (values: unknown, directory: string) => {
        if (!Array.isArray(values) || !values.length) throw new Error("evidence declaration requires a nonempty assets array");
        if (assets.length + values.length > MAX_DECLARED_ASSETS) throw new Error("evidence declarations exceed 128 assets");
        assets.push(...values.map(value => normalizeDeclaredAsset(value, directory)));
    };
    const manifest = (filePath: string) => {
        const { text, sha256 } = readDeclarationFile(filePath);
        const value = JSON.parse(text);
        if (value.version !== 1) throw new Error("evidence manifest version must be 1");
        if (value.stageId !== undefined && value.stageId !== input.stageId) throw new Error("evidence manifest stageId does not match the current stage");
        if (value.childScopeId !== undefined && value.childScopeId !== input.childScopeId) throw new Error("evidence manifest childScopeId does not match the current scope");
        append(value.assets, path.dirname(filePath));
        declarations.push({ path: filePath, sha256 });
    };
    for (const taskFile of input.taskFiles) {
        try {
            const { text } = readDeclarationFile(taskFile);
            for (const match of text.matchAll(/```guard-evidence\s*\r?\n([\s\S]*?)\r?\n```/gu)) {
                const value = JSON.parse(match[1]);
                if (typeof value.stageId !== "string" || !value.stageId.trim()) throw new Error("guard-evidence requires an explicit stageId");
                if (value.childScopeId !== undefined && typeof value.childScopeId !== "string") throw new Error("guard-evidence childScopeId must be a string");
                if (value.stageId !== input.stageId || (value.childScopeId || "main") !== input.childScopeId) continue;
                if (value.version !== 1) throw new Error("guard-evidence version must be 1");
                if (value.manifest !== undefined) {
                    if (typeof value.manifest !== "string" || !value.manifest.trim()) throw new Error("guard-evidence manifest requires a path");
                    manifest(path.resolve(path.dirname(taskFile), value.manifest));
                } else append(value.assets, path.dirname(taskFile));
            }
        } catch (error) {
            gaps.push(`evidence declaration ${taskFile}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    for (const asset of input.assets || []) {
        try {
            if (asset.type === "manifest") manifest(path.resolve(asset.path));
            else {
                append([asset], process.cwd());
                explicit.add(assets[assets.length - 1]);
            }
        } catch (error) {
            gaps.push(`evidence declaration ${asset.path}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    assets = mergeDeclaredSupplements(assets, explicit, gaps);
    if (input.visualReview) {
        const images = assets.filter(asset => asset.type?.trim().toLowerCase() === "image"
            || (!asset.type && /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/iu.test(asset.path)));
        if (!images.length) gaps.push("visualReview 需要一并声明对应的原图文件，不从报告自动添加文件");
        for (const image of images) image.visualReview ??= path.resolve(input.visualReview);
    }
    const unique = new Map(assets.map(asset => [JSON.stringify(asset), asset]));
    return { assets: [...unique.values()], gaps, declarations };
}
