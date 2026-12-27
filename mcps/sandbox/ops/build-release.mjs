#!/usr/bin/env node
/**
 * 不可变发布包构建脚本（Immutable Release Builder）
 *
 * 设计目标（消除同名发布目录与同名分发 ZIP 的静默覆写与假复用隐患）：
 * 1. 先在独立暂存目录 `.staging-<releaseName>-<pid>-<nonce>` 完成核心载荷汇编、`SHA256SUMS.txt` 生成与可选 `node_modules` 独立深拷贝。
 * 2. 若目标 `releases/<releaseName>` 已存在（使用 lstat 不跟随符号链接），严禁 `rmSync` 删除重建：
 *    - 校验 `SHA256SUMS.txt` 为常规非符号链接文件、受控目录不含多余空目录、全部核心文件逐件重算磁盘真实 SHA-256 完全一致；
 *    - 传 `--node-modules-source` 时递归校验目标 `node_modules` 无内部符号链接且与源目录文件清单及内容指纹完全一致，杜绝空壳/损坏假复用；
 *    - 全项一致则原样复用（零扰动在用进程与并发复核）；任意 1 字节差异、缺件、多余文件/空目录或依赖不符立即报错 `IMMUTABLE_RELEASE_CONFLICT` 拒写且原目录零触碰。
 * 3. 分发 ZIP 使用 `fs.linkSync(tmpZipPath, zipPath)` 原子发布（同卷已存在即抛 `EEXIST`，彻底杜绝 `renameSync` 对普通文件的静默覆盖）；
 *    若目标 ZIP 已存在，检测重复条目与损坏并逐件校验 SHA-256，一致复用（`reusedExisting: true`），不一致或损坏报 `IMMUTABLE_ZIP_CONFLICT` 拒覆写。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class ImmutableReleaseConflictError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = "ImmutableReleaseConflictError";
        this.code = details.code || "IMMUTABLE_RELEASE_CONFLICT";
        this.details = details;
    }
}

function compareCodePoint(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function pathExistsNoFollow(targetPath) {
    try {
        fs.lstatSync(targetPath);
        return true;
    } catch (err) {
        if (err && err.code === "ENOENT") return false;
        throw err;
    }
}

function assertDirectChildOf(parentDir, childPath, label) {
    const resolvedParent = path.resolve(parentDir);
    const resolvedChild = path.resolve(childPath);
    if (path.dirname(resolvedChild) !== resolvedParent || resolvedChild === resolvedParent) {
        throw new Error(`Unsafe ${label} path escapes root directory: ${resolvedChild} (root=${resolvedParent})`);
    }
}

export function sha256File(filePath) {
    const hash = crypto.createHash("sha256");
    hash.update(fs.readFileSync(filePath));
    return hash.digest("hex");
}

export function sha256Buffer(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

function walkTreeStrict(dir, base = dir, acc = { files: [], dirs: [] }, options = {}) {
    const excludeTopLevel = new Set(options.excludeTopLevel || []);
    const entries = fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => compareCodePoint(a.name, b.name));
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(base, full).replace(/\\/g, "/");
        const top = rel.split("/")[0];
        if (excludeTopLevel.has(top)) continue;
        if (entry.isSymbolicLink()) {
            throw new Error(`Refusing symlink inside immutable tree: ${rel}`);
        }
        if (entry.isDirectory()) {
            acc.dirs.push(rel);
            walkTreeStrict(full, base, acc, options);
        } else if (entry.isFile()) {
            acc.files.push(rel);
        } else {
            throw new Error(`Unsupported non-regular filesystem entry: ${rel}`);
        }
    }
    acc.files.sort(compareCodePoint);
    acc.dirs.sort(compareCodePoint);
    return acc;
}

export function walkFiles(dir, base = dir, acc = [], options = {}) {
    const walked = walkTreeStrict(dir, base, { files: [], dirs: [] }, options);
    acc.push(...walked.files);
    return acc.sort(compareCodePoint);
}

function copyDirPhysicalSync(src, dst, activeRealPaths = new Set()) {
    const srcReal = fs.realpathSync(src);
    if (activeRealPaths.has(srcReal)) {
        throw new Error(`Refusing cyclic symlink during physical copy: ${src}`);
    }
    activeRealPaths.add(srcReal);
    try {
        fs.mkdirSync(dst, { recursive: true });
        const entries = fs.readdirSync(src, { withFileTypes: true })
            .sort((a, b) => compareCodePoint(a.name, b.name));
        for (const entry of entries) {
            const s = path.join(src, entry.name);
            const d = path.join(dst, entry.name);
            if (entry.isSymbolicLink()) {
                const real = fs.realpathSync(s);
                const stat = fs.statSync(real);
                if (stat.isDirectory()) copyDirPhysicalSync(real, d, activeRealPaths);
                else if (stat.isFile()) fs.copyFileSync(real, d);
                else throw new Error(`Unsupported symlink target during physical copy: ${s}`);
            } else if (entry.isDirectory()) {
                copyDirPhysicalSync(s, d, activeRealPaths);
            } else if (entry.isFile()) {
                fs.copyFileSync(s, d);
            }
        }
    } finally {
        activeRealPaths.delete(srcReal);
    }
}

function computeDirectoryTree(rootDir, allowFollowSymlinks = false) {
    const files = new Map();
    const dirs = new Set();
    const activeSymlinkTargets = new Set();

    const visit = (currentDir, relPrefix) => {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true })
            .sort((a, b) => compareCodePoint(a.name, b.name));
        for (const entry of entries) {
            const full = path.join(currentDir, entry.name);
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isSymbolicLink()) {
                if (!allowFollowSymlinks) {
                    throw new Error(`symlink not allowed in physical directory: ${rel}`);
                }
                const targetReal = fs.realpathSync(full);
                if (activeSymlinkTargets.has(targetReal)) {
                    throw new Error(`Cyclic symlink detected while scanning ${full}`);
                }
                const targetStat = fs.statSync(targetReal);
                if (targetStat.isDirectory()) {
                    dirs.add(rel);
                    activeSymlinkTargets.add(targetReal);
                    try {
                        visit(targetReal, rel);
                    } finally {
                        activeSymlinkTargets.delete(targetReal);
                    }
                } else if (targetStat.isFile()) {
                    files.set(rel, { abs: targetReal, size: targetStat.size });
                }
            } else if (entry.isDirectory()) {
                dirs.add(rel);
                visit(full, rel);
            } else if (entry.isFile()) {
                const st = fs.lstatSync(full);
                files.set(rel, { abs: full, size: st.size });
            } else {
                throw new Error(`non-regular entry in directory: ${rel}`);
            }
        }
    };

    visit(rootDir, "");
    return { files, dirs };
}

function compareNodeModulesAgainstSource(existingNmDir, sourceNmDir) {
    const mismatches = [];
    if (!pathExistsNoFollow(existingNmDir)) {
        mismatches.push("missing node_modules directory in existing release");
        return mismatches;
    }
    const nmStat = fs.lstatSync(existingNmDir);
    if (!nmStat.isDirectory() || nmStat.isSymbolicLink()) {
        mismatches.push("existing node_modules is not an independent physical directory");
        return mismatches;
    }
    let existingTree;
    try {
        existingTree = computeDirectoryTree(existingNmDir, false);
    } catch (err) {
        mismatches.push(`existing node_modules integrity error: ${err instanceof Error ? err.message : String(err)}`);
        return mismatches;
    }
    const sourceTree = computeDirectoryTree(sourceNmDir, true);
    if (sourceTree.files.size > 0 && existingTree.files.size === 0) {
        mismatches.push("existing node_modules is empty");
        return mismatches;
    }
    for (const [rel, expected] of sourceTree.files.entries()) {
        const actual = existingTree.files.get(rel);
        if (!actual) {
            mismatches.push(`node_modules missing file: ${rel}`);
        } else if (actual.size !== expected.size) {
            mismatches.push(`node_modules size mismatch: ${rel}`);
        }
        if (mismatches.length >= 10) return mismatches;
    }
    for (const rel of existingTree.files.keys()) {
        if (!sourceTree.files.has(rel)) {
            mismatches.push(`node_modules unexpected file: ${rel}`);
            if (mismatches.length >= 10) return mismatches;
        }
    }
    for (const rel of existingTree.dirs) {
        if (!sourceTree.dirs.has(rel)) {
            mismatches.push(`node_modules unexpected directory: ${rel}`);
            if (mismatches.length >= 10) return mismatches;
        }
    }
    if (mismatches.length > 0) return mismatches;
    // 全部文件结构与尺寸一致后，再逐件全字节比对（Buffer.compare 避免为数千小文件重复分配 OpenSSL hash 上下文）
    for (const [rel, expected] of sourceTree.files.entries()) {
        const actual = existingTree.files.get(rel);
        const aBuf = fs.readFileSync(actual.abs);
        const bBuf = fs.readFileSync(expected.abs);
        if (Buffer.compare(aBuf, bBuf) !== 0) {
            mismatches.push(`node_modules content mismatch: ${rel}`);
            if (mismatches.length >= 10) return mismatches;
        }
    }
    return mismatches;
}

function readRustCargoVersion(cargoTomlPath) {
    const text = fs.readFileSync(cargoTomlPath, "utf8");
    const pkgSection = text.match(/\[package\][\s\S]*?(?=\n\[|\s*$)/);
    const target = pkgSection ? pkgSection[0] : text;
    const match = target.match(/^\s*version\s*=\s*"([^"]+)"/m);
    if (!match) {
        throw new Error(`Unable to read Rust package version from ${cargoTomlPath}`);
    }
    return match[1].trim();
}

export function validateSafeSegment(value, label) {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Invalid ${label}: empty value`);
    }
    if (
        value === "."
        || value === ".."
        || value.includes("..")
        || value.endsWith(".")
        || /^[.-]+$/.test(value)
        || !/^[a-zA-Z0-9._-]+$/.test(value)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
    ) {
        throw new Error(`Invalid ${label}: "${value}" (must match [a-zA-Z0-9._-], cannot be ".", "..", contain "..", end with ".", consist only of "." / "-", or use a Windows reserved device name)`);
    }
    return value;
}

export function parseSha256Sums(text) {
    const map = new Map();
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const match = line.match(/^([a-f0-9]{64})  (.+)$/);
        if (!match) {
            throw new Error(`Malformed SHA256SUMS line: ${line}`);
        }
        if (map.has(match[2])) {
            throw new Error(`Duplicate SHA256SUMS entry: ${match[2]}`);
        }
        map.set(match[2], match[1]);
    }
    return map;
}

function expectedParentDirs(expectedSumsMap) {
    const dirs = new Set();
    for (const rel of expectedSumsMap.keys()) {
        const parts = rel.split("/");
        for (let i = 1; i < parts.length; i++) {
            dirs.add(parts.slice(0, i).join("/"));
        }
    }
    return dirs;
}

function compareExistingReleaseDirectory(releaseDir, expectedSumsMap, expectedSumsText, nodeModulesSource) {
    const mismatches = [];
    const stat = fs.lstatSync(releaseDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        mismatches.push("existing release path is not a regular directory");
        return mismatches;
    }

    const sumsPath = path.join(releaseDir, "SHA256SUMS.txt");
    if (!pathExistsNoFollow(sumsPath)) {
        mismatches.push("missing SHA256SUMS.txt in existing release directory");
    } else {
        const sumsStat = fs.lstatSync(sumsPath);
        if (!sumsStat.isFile() || sumsStat.isSymbolicLink()) {
            mismatches.push("SHA256SUMS.txt in existing release directory is not a regular file");
        } else {
            const actualSums = fs.readFileSync(sumsPath, "utf8");
            if (actualSums !== expectedSumsText) {
                mismatches.push("SHA256SUMS.txt content differs from candidate build");
            }
        }
    }

    let walked;
    try {
        walked = walkTreeStrict(releaseDir, releaseDir, { files: [], dirs: [] }, {
            excludeTopLevel: ["node_modules", "SHA256SUMS.txt"],
        });
    } catch (err) {
        mismatches.push(`failed walking existing release directory: ${err instanceof Error ? err.message : String(err)}`);
        return mismatches;
    }

    const existingSet = new Set(walked.files);
    for (const [rel, expectedSha] of expectedSumsMap.entries()) {
        if (!existingSet.has(rel)) {
            mismatches.push(`missing file: ${rel}`);
            continue;
        }
        const actualSha = sha256File(path.join(releaseDir, rel));
        if (actualSha !== expectedSha) {
            mismatches.push(`sha256 mismatch: ${rel} (existing=${actualSha.slice(0, 12)}, expected=${expectedSha.slice(0, 12)})`);
        }
    }
    for (const rel of walked.files) {
        if (!expectedSumsMap.has(rel)) {
            mismatches.push(`unexpected extra file: ${rel}`);
        }
    }
    const allowedDirs = expectedParentDirs(expectedSumsMap);
    for (const relDir of walked.dirs) {
        if (!allowedDirs.has(relDir)) {
            mismatches.push(`unexpected extra directory: ${relDir}`);
        }
    }

    if (nodeModulesSource) {
        const nmMismatches = compareNodeModulesAgainstSource(path.join(releaseDir, "node_modules"), nodeModulesSource);
        mismatches.push(...nmMismatches);
    }

    return mismatches;
}

function defaultCreateZipFromDirectory(sourceDir, zipFilePath) {
    const escapedSrc = sourceDir.replace(/'/g, "''");
    const escapedZip = zipFilePath.replace(/'/g, "''");
    const psScript = [
        "$ErrorActionPreference='Stop'",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        `[System.IO.Compression.ZipFile]::CreateFromDirectory('${escapedSrc}', '${escapedZip}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
    ].join("\n");
    const res = spawnSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
        { encoding: "utf8", timeout: 120_000 }
    );
    if (res.status !== 0) {
        throw new Error(`Failed creating release zip (${zipFilePath}): ${res.stderr || res.stdout || `exit=${res.status}`}`);
    }
}

function defaultInspectZipChecksums(zipFilePath) {
    const escapedZip = zipFilePath.replace(/'/g, "''");
    const psScript = [
        "$ErrorActionPreference='Stop'",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        `$z = [System.IO.Compression.ZipFile]::OpenRead('${escapedZip}')`,
        "try {",
        "  $sha = [System.Security.Cryptography.SHA256]::Create()",
        "  $out = @{}",
        "  $dups = @()",
        "  foreach ($e in $z.Entries) {",
        "    $name = $e.FullName.Replace('\\','/')",
        "    if ($name.EndsWith('/')) { continue }",
        "    if ($out.ContainsKey($name)) { $dups += $name; continue }",
        "    $s = $e.Open()",
        "    try { $h = ($sha.ComputeHash($s) | ForEach-Object { $_.ToString('x2') }) -join '' } finally { $s.Dispose() }",
        "    $out[$name] = $h",
        "  }",
        "  ConvertTo-Json -InputObject @{ entries = $out; duplicates = $dups } -Depth 4 -Compress",
        "} finally { $z.Dispose() }",
    ].join("\n");
    const res = spawnSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
        { encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }
    );
    if (res.status !== 0) {
        throw new Error(`Failed inspecting existing zip (${zipFilePath}): ${res.stderr || res.stdout || `exit=${res.status}`}`);
    }
    return JSON.parse(res.stdout.replace(/^\uFEFF/u, "").trim());
}

function compareExistingZip(zipPath, expectedSumsMap, expectedSumsSha, inspectZip) {
    const stat = fs.lstatSync(zipPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
        return ["existing zip path is not a regular file"];
    }
    let inspected;
    try {
        inspected = inspectZip(zipPath);
    } catch (err) {
        return [`corrupt or unreadable existing zip: ${err instanceof Error ? err.message : String(err)}`];
    }
    const isWrapped = inspected && typeof inspected === "object" && "entries" in inspected && typeof inspected.entries === "object";
    const entries = isWrapped ? inspected.entries : inspected;
    const duplicates = isWrapped && Array.isArray(inspected.duplicates) ? inspected.duplicates : [];
    const mismatches = [];
    for (const dup of duplicates) {
        mismatches.push(`zip duplicate entry: ${dup}`);
    }
    const expectedAll = new Map(expectedSumsMap);
    expectedAll.set("SHA256SUMS.txt", expectedSumsSha);
    for (const [rel, expectedSha] of expectedAll.entries()) {
        if (!Object.prototype.hasOwnProperty.call(entries, rel)) {
            mismatches.push(`zip missing entry: ${rel}`);
        } else if (entries[rel] !== expectedSha) {
            mismatches.push(`zip sha256 mismatch: ${rel}`);
        }
    }
    for (const rel of Object.keys(entries)) {
        if (!expectedAll.has(rel)) {
            mismatches.push(`zip unexpected entry: ${rel}`);
        }
    }
    return mismatches;
}

/**
 * 构建不可变发布目录（与可选 ZIP）。
 */
export function buildImmutableRelease(options) {
    const repoSandbox = path.resolve(options.repoSandbox || path.resolve(__dirname, ".."));
    if (!options.releasesRoot) {
        throw new Error("releasesRoot is required (--releases-root or SANDBOX_RELEASES_ROOT)");
    }
    const releasesRoot = path.resolve(options.releasesRoot);
    const pkgPath = path.join(repoSandbox, "package.json");
    if (!fs.existsSync(pkgPath)) {
        throw new Error(`Missing package.json: ${pkgPath}`);
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const agentVersion = validateSafeSegment(String(pkg.version || "").trim(), "agentVersion");
    if (options.expectedAgentVersion && agentVersion !== options.expectedAgentVersion) {
        throw new Error(`Expected package.json version ${options.expectedAgentVersion}, got ${agentVersion}`);
    }

    const distDir = path.join(repoSandbox, "dist");
    if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
        throw new Error(`Missing compiled dist directory: ${distDir}`);
    }

    const rawRustVersion = options.rustVersion
        ? String(options.rustVersion).trim()
        : readRustCargoVersion(path.join(repoSandbox, "rust", "Cargo.toml"));
    const rustVersion = validateSafeSegment(rawRustVersion, "rustVersion");
    const rustBin = path.resolve(
        options.rustBin || path.join(repoSandbox, "rust", "target", "release", "sandbox-mcp.exe")
    );
    if (!fs.existsSync(rustBin) || !fs.statSync(rustBin).isFile()) {
        throw new Error(`Rust binary not found: ${rustBin}`);
    }

    if (options.verifyRustVersion !== false) {
        const probeOut = typeof options.verifyRustVersion === "function"
            ? options.verifyRustVersion(rustBin, rustVersion)
            : execFileSync(rustBin, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
        const expectedBanner = `sandbox-mcp-server ${rustVersion}`;
        if (probeOut !== expectedBanner) {
            throw new Error(`Rust binary version mismatch: expected "${expectedBanner}", got "${probeOut}"`);
        }
    }

    let candidateSuffix = "";
    if (options.candidateSuffix !== undefined && options.candidateSuffix !== null && options.candidateSuffix !== "") {
        const stripped = String(options.candidateSuffix).replace(/^-+/, "");
        candidateSuffix = `-${validateSafeSegment(stripped, "candidateSuffix")}`;
    }
    const explicitReleaseName = options.releaseNameOverride
        ? validateSafeSegment(String(options.releaseNameOverride), "releaseNameOverride")
        : null;

    const payloadSources = [];
    const addFile = (rel, abs) => payloadSources.push({ rel: rel.replace(/\\/g, "/"), abs });
    addFile("bin/sandbox-mcp.exe", rustBin);
    addFile("package.json", pkgPath);
    for (const rel of walkFiles(distDir)) {
        addFile(`dist/${rel}`, path.join(distDir, rel));
    }
    for (const folder of ["assets", "grammars"]) {
        const folderPath = path.join(repoSandbox, folder);
        if (fs.existsSync(folderPath) && fs.statSync(folderPath).isDirectory()) {
            for (const rel of walkFiles(folderPath)) {
                addFile(`${folder}/${rel}`, path.join(folderPath, rel));
            }
        }
    }
    const reloadScript = path.join(repoSandbox, "ops", "reload-broker-backend.ps1");
    if (fs.existsSync(reloadScript) && fs.statSync(reloadScript).isFile()) {
        addFile("ops/reload-broker-backend.ps1", reloadScript);
    }
    payloadSources.sort((a, b) => compareCodePoint(a.rel, b.rel));

    const expectedSumsMap = new Map();
    const fingerprintHasher = crypto.createHash("sha256");
    fingerprintHasher.update(`rustVersion:${rustVersion}\n`);
    fingerprintHasher.update(`agentVersion:${agentVersion}\n`);
    for (const item of payloadSources) {
        const sha = sha256File(item.abs);
        expectedSumsMap.set(item.rel, sha);
        fingerprintHasher.update(`${item.rel}:${sha}\n`);
    }
    const shortHash = fingerprintHasher.digest("hex").slice(0, 8);
    const releaseName = validateSafeSegment(
        explicitReleaseName || `${rustVersion}-agent-${agentVersion}-${shortHash}${candidateSuffix}`,
        "releaseName"
    );
    const releaseDir = path.join(releasesRoot, releaseName);
    assertDirectChildOf(releasesRoot, releaseDir, "releaseDir");

    const sumsLines = Array.from(expectedSumsMap.entries()).map(([rel, sha]) => `${sha}  ${rel}`);
    const sumsText = `${sumsLines.join("\n")}\n`;
    const sumsSha = sha256Buffer(Buffer.from(sumsText, "utf8"));

    const nodeModulesSource = options.nodeModulesSource ? path.resolve(options.nodeModulesSource) : null;
    if (nodeModulesSource && (!fs.existsSync(nodeModulesSource) || !fs.statSync(nodeModulesSource).isDirectory())) {
        throw new Error(`nodeModulesSource directory not found: ${nodeModulesSource}`);
    }

    fs.mkdirSync(releasesRoot, { recursive: true });
    let status = "created";
    let reusedExisting = false;

    if (pathExistsNoFollow(releaseDir)) {
        const mismatches = compareExistingReleaseDirectory(
            releaseDir,
            expectedSumsMap,
            sumsText,
            nodeModulesSource
        );
        if (mismatches.length > 0) {
            throw new ImmutableReleaseConflictError(
                `Refusing to overwrite existing immutable release directory "${releaseDir}" (${mismatches.length} mismatch(es)): ${mismatches.slice(0, 5).join("; ")}. Inspect differences or pass --candidate-suffix to create a separate candidate directory.`,
                { code: "IMMUTABLE_RELEASE_CONFLICT", releaseDir, releaseName, mismatches }
            );
        }
        status = "reused";
        reusedExisting = true;
    } else {
        const nonce = crypto.randomBytes(4).toString("hex");
        const stagingDir = path.join(releasesRoot, `.staging-${releaseName}-${process.pid}-${nonce}`);
        assertDirectChildOf(releasesRoot, stagingDir, "stagingDir");
        let stagingCleaned = false;
        const cleanupStaging = () => {
            if (!stagingCleaned && pathExistsNoFollow(stagingDir)) {
                fs.rmSync(stagingDir, { recursive: true, force: true });
            }
            stagingCleaned = true;
        };
        try {
            fs.mkdirSync(stagingDir, { recursive: true });
            for (const item of payloadSources) {
                const dst = path.join(stagingDir, item.rel);
                fs.mkdirSync(path.dirname(dst), { recursive: true });
                fs.copyFileSync(item.abs, dst);
                const stagedSha = sha256File(dst);
                if (stagedSha !== expectedSumsMap.get(item.rel)) {
                    throw new ImmutableReleaseConflictError(
                        `Source file changed during release staging: ${item.rel} (expected=${expectedSumsMap.get(item.rel).slice(0, 12)}, staged=${stagedSha.slice(0, 12)})`,
                        { code: "IMMUTABLE_SOURCE_DRIFT", releaseDir, releaseName, mismatches: [`source drift: ${item.rel}`] }
                    );
                }
            }
            fs.writeFileSync(path.join(stagingDir, "SHA256SUMS.txt"), sumsText, "utf8");
            if (nodeModulesSource) {
                copyDirPhysicalSync(nodeModulesSource, path.join(stagingDir, "node_modules"));
            }
            try {
                fs.renameSync(stagingDir, releaseDir);
                stagingCleaned = true;
            } catch (renameErr) {
                if (pathExistsNoFollow(releaseDir)) {
                    const mismatches = compareExistingReleaseDirectory(
                        releaseDir,
                        expectedSumsMap,
                        sumsText,
                        nodeModulesSource
                    );
                    if (mismatches.length === 0) {
                        status = "reused";
                        reusedExisting = true;
                    } else {
                        throw new ImmutableReleaseConflictError(
                            `Concurrent conflict at immutable release directory "${releaseDir}": ${mismatches.slice(0, 5).join("; ")}`,
                            { code: "IMMUTABLE_RELEASE_CONFLICT", releaseDir, releaseName, mismatches }
                        );
                    }
                } else {
                    throw renameErr;
                }
            }
        } finally {
            cleanupStaging();
        }
    }

    let zipResult = null;
    if (options.zipOutDir) {
        const zipOutDir = path.resolve(options.zipOutDir);
        fs.mkdirSync(zipOutDir, { recursive: true });
        const zipPath = path.join(zipOutDir, `sandbox-mcp-${releaseName}-win-x64.zip`);
        assertDirectChildOf(zipOutDir, zipPath, "zipPath");
        const createZip = options.createZip || defaultCreateZipFromDirectory;
        const inspectZip = options.inspectZip || defaultInspectZipChecksums;

        if (pathExistsNoFollow(zipPath)) {
            const zipMismatches = compareExistingZip(zipPath, expectedSumsMap, sumsSha, inspectZip);
            if (zipMismatches.length > 0) {
                throw new ImmutableReleaseConflictError(
                    `Refusing to overwrite existing release zip "${zipPath}" (${zipMismatches.length} mismatch(es)): ${zipMismatches.slice(0, 5).join("; ")}`,
                    { code: "IMMUTABLE_ZIP_CONFLICT", zipPath, releaseName, mismatches: zipMismatches }
                );
            }
            zipResult = {
                zipPath,
                zipSha256: sha256File(zipPath),
                zipBytes: fs.statSync(zipPath).size,
                reusedExisting: true,
            };
        } else {
            const zipNonce = crypto.randomBytes(4).toString("hex");
            const zipStageDir = fs.mkdtempSync(path.join(os.tmpdir(), `sandbox-zip-stage-${releaseName}-`));
            const tmpZipPath = path.join(zipOutDir, `.tmp-${releaseName}-${process.pid}-${zipNonce}.zip`);
            assertDirectChildOf(zipOutDir, tmpZipPath, "tmpZipPath");
            let zipReusedExisting = false;
            try {
                for (const item of payloadSources) {
                    const srcInRelease = path.join(releaseDir, item.rel);
                    const dst = path.join(zipStageDir, item.rel);
                    fs.mkdirSync(path.dirname(dst), { recursive: true });
                    fs.copyFileSync(srcInRelease, dst);
                    const actualSha = sha256File(dst);
                    if (actualSha !== expectedSumsMap.get(item.rel)) {
                        throw new ImmutableReleaseConflictError(
                            `Release file mutated before zip staging: ${item.rel}`,
                            { code: "IMMUTABLE_RELEASE_CONFLICT", releaseDir, releaseName, mismatches: [`sha256 mismatch: ${item.rel}`] }
                        );
                    }
                }
                fs.writeFileSync(path.join(zipStageDir, "SHA256SUMS.txt"), sumsText, "utf8");
                createZip(zipStageDir, tmpZipPath);
                let linked = false;
                try {
                    // fs.linkSync 在同卷上若目标已存在会原子抛出 EEXIST，绝不静默覆写（renameSync 对普通文件会覆盖）
                    fs.linkSync(tmpZipPath, zipPath);
                    linked = true;
                } catch (linkErr) {
                    if (!linked && ((linkErr && linkErr.code === "EEXIST") || pathExistsNoFollow(zipPath))) {
                        const zipMismatches = compareExistingZip(zipPath, expectedSumsMap, sumsSha, inspectZip);
                        if (zipMismatches.length > 0) {
                            throw new ImmutableReleaseConflictError(
                                `Concurrent conflict at release zip "${zipPath}": ${zipMismatches.slice(0, 5).join("; ")}`,
                                { code: "IMMUTABLE_ZIP_CONFLICT", zipPath, releaseName, mismatches: zipMismatches }
                            );
                        }
                        zipReusedExisting = true;
                    } else {
                        throw linkErr;
                    }
                }
                if (linked) {
                    try {
                        fs.unlinkSync(tmpZipPath);
                    } catch {
                        // Windows 杀软短锁交由 finally 退避清理，绝不误标 reusedExisting 或推翻已成功发布
                    }
                }
                zipResult = {
                    zipPath,
                    zipSha256: sha256File(zipPath),
                    zipBytes: fs.statSync(zipPath).size,
                    reusedExisting: zipReusedExisting,
                };
            } finally {
                if (pathExistsNoFollow(zipStageDir)) {
                    try {
                        fs.rmSync(zipStageDir, { recursive: true, force: true });
                    } catch (cleanErr) {
                        console.error(`[build-release] warning: failed cleaning zip stage dir ${zipStageDir}: ${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`);
                    }
                }
                if (pathExistsNoFollow(tmpZipPath)) {
                    let removed = false;
                    let lastCleanErr = null;
                    for (let attempt = 0; attempt < 5; attempt++) {
                        try {
                            fs.rmSync(tmpZipPath, { force: true });
                            removed = true;
                            break;
                        } catch (cleanErr) {
                            lastCleanErr = cleanErr;
                            if (attempt < 4) {
                                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
                            }
                        }
                    }
                    if (!removed && pathExistsNoFollow(tmpZipPath)) {
                        console.error(`[build-release] warning: temporary zip left behind after 5 retries (${tmpZipPath}): ${lastCleanErr instanceof Error ? lastCleanErr.message : String(lastCleanErr)}`);
                    }
                }
            }
        }
    }

    return {
        status,
        reusedExisting,
        releaseName,
        releaseDir,
        rustVersion,
        agentVersion,
        shortHash,
        rustBinSha256: expectedSumsMap.get("bin/sandbox-mcp.exe"),
        coreFileCount: expectedSumsMap.size,
        sumsSha256: sumsSha,
        hasNodeModules: Boolean(nodeModulesSource) && pathExistsNoFollow(path.join(releaseDir, "node_modules")),
        zip: zipResult,
    };
}

function parseCliArgs(argv) {
    const opts = {
        releasesRoot: process.env.SANDBOX_RELEASES_ROOT || "",
    };
    const expanded = [];
    for (const raw of argv) {
        if (raw.startsWith("--") && raw.includes("=")) {
            const idx = raw.indexOf("=");
            expanded.push(raw.slice(0, idx), raw.slice(idx + 1));
        } else {
            expanded.push(raw);
        }
    }
    for (let i = 0; i < expanded.length; i++) {
        const arg = expanded[i];
        const next = () => {
            if (i + 1 >= expanded.length || expanded[i + 1].startsWith("--")) {
                throw new Error(`Missing value for ${arg}`);
            }
            return expanded[++i];
        };
        if (arg === "--repo-sandbox") opts.repoSandbox = next();
        else if (arg === "--releases-root") opts.releasesRoot = next();
        else if (arg === "--rust-bin") opts.rustBin = next();
        else if (arg === "--rust-version") opts.rustVersion = next();
        else if (arg === "--expected-agent-version") opts.expectedAgentVersion = next();
        else if (arg === "--node-modules-source") opts.nodeModulesSource = next();
        else if (arg === "--zip-out-dir") opts.zipOutDir = next();
        else if (arg === "--candidate-suffix") opts.candidateSuffix = next();
        else if (arg === "--skip-rust-version-probe") opts.verifyRustVersion = false;
        else if (arg === "--help" || arg === "-h") opts.help = true;
        else throw new Error(`Unknown argument: ${arg}`);
    }
    return opts;
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectCli) {
    try {
        const opts = parseCliArgs(process.argv.slice(2));
        if (opts.help) {
            console.log([
                "Usage: node ops/build-release.mjs --releases-root <dir> [options]",
                "  --repo-sandbox <dir>            Sandbox package root (default: parent of ops/)",
                "  --releases-root <dir>           Immutable releases root directory (or SANDBOX_RELEASES_ROOT)",
                "  --rust-bin <file>               Path to sandbox-mcp.exe",
                "  --rust-version <ver>            Expected Rust version (default: rust/Cargo.toml)",
                "  --expected-agent-version <ver>  Assert package.json version matches",
                "  --node-modules-source <dir>     Optional node_modules directory for physical copy",
                "  --zip-out-dir <dir>             Optional output directory for distribution zip",
                "  --candidate-suffix <suffix>     Optional suffix to stage a separate candidate release",
                "  --skip-rust-version-probe       Skip executing rust-bin --version (testing only)",
            ].join("\n"));
            process.exit(0);
        }
        const report = buildImmutableRelease(opts);
        console.log(JSON.stringify(report, null, 2));
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
}
