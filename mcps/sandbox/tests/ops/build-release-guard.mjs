import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildImmutableRelease, ImmutableReleaseConflictError, sha256File } from "../../ops/build-release.mjs";

function createFakeSandboxRepo(root, options = {}) {
    const repo = path.join(root, "repo-sandbox");
    fs.mkdirSync(path.join(repo, "dist", "agent-server"), { recursive: true });
    fs.mkdirSync(path.join(repo, "rust", "target", "release"), { recursive: true });
    fs.mkdirSync(path.join(repo, "ops"), { recursive: true });
    fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ name: "sandbox-mcp-server", version: options.agentVersion || "1.21.7" }, null, 2),
        "utf8"
    );
    fs.writeFileSync(
        path.join(repo, "rust", "Cargo.toml"),
        `[package]\nname = "sandbox-mcp"\nversion = "${options.rustVersion || "2.1.3"}"\n`,
        "utf8"
    );
    fs.writeFileSync(
        path.join(repo, "rust", "target", "release", "sandbox-mcp.exe"),
        Buffer.from(options.rustBinaryContent || "FAKE-RUST-BIN-2.1.3"),
    );
    fs.writeFileSync(
        path.join(repo, "dist", "index.js"),
        options.indexJsContent || "export const ok = true;\n",
        "utf8"
    );
    fs.writeFileSync(
        path.join(repo, "dist", "agent-server", "main.js"),
        options.agentJsContent || "export const version = '1.21.7';\n",
        "utf8"
    );
    fs.writeFileSync(
        path.join(repo, "ops", "reload-broker-backend.ps1"),
        "# reload script\n",
        "utf8"
    );
    const nmSrc = path.join(root, "nm-source");
    fs.mkdirSync(path.join(nmSrc, "sample-dep"), { recursive: true });
    fs.writeFileSync(path.join(nmSrc, "sample-dep", "index.js"), "module.exports = 1;\n", "utf8");
    return { repo, nmSrc };
}

test("buildImmutableRelease creates once, reuses byte-identical existing release without deleting, and rejects any 1-byte conflict", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-build-release-guard-"));
    try {
        const { repo, nmSrc } = createFakeSandboxRepo(tmp);
        const releasesRoot = path.join(tmp, "releases");
        const verifyStub = (_bin, ver) => `sandbox-mcp-server ${ver}`;

        const first = buildImmutableRelease({
            repoSandbox: repo,
            releasesRoot,
            nodeModulesSource: nmSrc,
            verifyRustVersion: verifyStub,
        });
        assert.equal(first.status, "created");
        assert.equal(first.reusedExisting, false);
        assert.equal(first.rustVersion, "2.1.3");
        assert.equal(first.agentVersion, "1.21.7");
        assert.equal(first.hasNodeModules, true);
        assert.ok(fs.existsSync(path.join(first.releaseDir, "SHA256SUMS.txt")));

        const srcStat = fs.lstatSync(path.join(nmSrc, "sample-dep", "index.js"));
        const dstStat = fs.lstatSync(path.join(first.releaseDir, "node_modules", "sample-dep", "index.js"));
        assert.equal(dstStat.isSymbolicLink(), false);
        assert.notEqual(srcStat.ino, dstStat.ino);

        const markerFile = path.join(first.releaseDir, "dist", "index.js");
        const beforeStat = fs.statSync(markerFile);

        const second = buildImmutableRelease({
            repoSandbox: repo,
            releasesRoot,
            nodeModulesSource: nmSrc,
            verifyRustVersion: verifyStub,
        });
        assert.equal(second.status, "reused");
        assert.equal(second.reusedExisting, true);
        assert.equal(second.releaseDir, first.releaseDir);
        const afterStat = fs.statSync(markerFile);
        assert.equal(afterStat.ino, beforeStat.ino);
        assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

        // 篡改既有目录 1 字节 -> 拒绝覆写并保留原文件不动
        fs.writeFileSync(markerFile, "export const ok = false;\n", "utf8");
        const tamperedSha = sha256File(markerFile);

        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                nodeModulesSource: nmSrc,
                verifyRustVersion: verifyStub,
            }),
            (err) => err instanceof ImmutableReleaseConflictError
                && err.code === "IMMUTABLE_RELEASE_CONFLICT"
                && err.message.includes("dist/index.js")
        );

        assert.equal(sha256File(markerFile), tamperedSha);
        assert.deepEqual(fs.readdirSync(releasesRoot).filter((n) => n.startsWith(".staging-")), []);

        // 显式传 candidateSuffix 安全另建候选目录
        const candidate = buildImmutableRelease({
            repoSandbox: repo,
            releasesRoot,
            nodeModulesSource: nmSrc,
            candidateSuffix: "rc2",
            verifyRustVersion: verifyStub,
        });
        assert.equal(candidate.status, "created");
        assert.ok(candidate.releaseName.endsWith("-rc2"));
        assert.equal(sha256File(markerFile), tamperedSha);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("H1/H2/H3 adversarial guards: blocks concurrent zip overwrite, empty/tampered node_modules, extra empty dir, and path traversal", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-build-release-adv-"));
    try {
        const { repo, nmSrc } = createFakeSandboxRepo(tmp);
        const releasesRoot = path.join(tmp, "releases");
        const zipOutDir = path.join(tmp, "zips");
        const verifyStub = (_bin, ver) => `sandbox-mcp-server ${ver}`;

        // H3: 拒绝路径穿越、单点 "."、纯连字符后缀
        for (const badRustVer of ["../escape", "2.1.3/../../victim", ".", "..", "---"]) {
            assert.throws(
                () => buildImmutableRelease({
                    repoSandbox: repo,
                    releasesRoot,
                    rustVersion: badRustVer,
                    verifyRustVersion: false,
                }),
                /Invalid rustVersion/
            );
        }
        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                releaseNameOverride: ".",
                verifyRustVersion: verifyStub,
            }),
            /Invalid releaseNameOverride/
        );
        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                candidateSuffix: "---",
                verifyRustVersion: verifyStub,
            }),
            /Invalid candidateSuffix/
        );

        // 先构建一个不含 node_modules 的目录
        const base = buildImmutableRelease({
            repoSandbox: repo,
            releasesRoot,
            verifyRustVersion: verifyStub,
        });

        // H2a: 塞入一个空 node_modules 目录再传 nodeModulesSource -> 绝不可假复用！
        fs.mkdirSync(path.join(base.releaseDir, "node_modules"), { recursive: true });
        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                nodeModulesSource: nmSrc,
                verifyRustVersion: verifyStub,
            }),
            (err) => err instanceof ImmutableReleaseConflictError
                && err.code === "IMMUTABLE_RELEASE_CONFLICT"
                && err.message.includes("node_modules")
        );

        // H2b: 塞入多余空目录 -> 必须检出冲突
        fs.rmSync(path.join(base.releaseDir, "node_modules"), { recursive: true, force: true });
        fs.mkdirSync(path.join(base.releaseDir, "dist", "rogue-empty-dir"), { recursive: true });
        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                verifyRustVersion: verifyStub,
            }),
            (err) => err instanceof ImmutableReleaseConflictError
                && err.message.includes("unexpected extra directory: dist/rogue-empty-dir")
        );
        fs.rmdirSync(path.join(base.releaseDir, "dist", "rogue-empty-dir"));

        // H1: 模拟并发窗口在 createZip 过程中抢先写出不同内容的同名 ZIP -> fs.linkSync 必须抛 EEXIST 拒绝静默覆盖！
        const targetZip = path.join(zipOutDir, `sandbox-mcp-${base.releaseName}-win-x64.zip`);
        const raceWinnerContent = JSON.stringify({ "dist/index.js": "f".repeat(64) });
        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                zipOutDir,
                verifyRustVersion: verifyStub,
                createZip: (_stageDir, tmpZip) => {
                    fs.writeFileSync(tmpZip, JSON.stringify({ "dist/index.js": "a".repeat(64) }), "utf8");
                    // 并发对手在 linkSync 前抢先写出了不同内容的同名 zip
                    fs.writeFileSync(targetZip, raceWinnerContent, "utf8");
                },
                inspectZip: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
            }),
            (err) => err instanceof ImmutableReleaseConflictError && err.code === "IMMUTABLE_ZIP_CONFLICT"
        );
        assert.equal(fs.readFileSync(targetZip, "utf8"), raceWinnerContent, "existing zip must never be overwritten on race");
        assert.deepEqual(fs.readdirSync(zipOutDir).filter((n) => n.startsWith(".tmp-")), []);

        // 坏 ZIP 文件也必须抛出 ImmutableReleaseConflictError(IMMUTABLE_ZIP_CONFLICT)
        fs.writeFileSync(targetZip, "NOT-A-VALID-ZIP", "utf8");
        assert.throws(
            () => buildImmutableRelease({
                repoSandbox: repo,
                releasesRoot,
                zipOutDir,
                verifyRustVersion: verifyStub,
            }),
            (err) => err instanceof ImmutableReleaseConflictError && err.code === "IMMUTABLE_ZIP_CONFLICT"
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("Real PowerShell ZipFile end-to-end creation, idempotent reuse, and corruption rejection", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-build-release-realzip-"));
    try {
        const { repo } = createFakeSandboxRepo(tmp);
        const releasesRoot = path.join(tmp, "releases");
        const zipOutDir = path.join(tmp, "zips");
        const verifyStub = (_bin, ver) => `sandbox-mcp-server ${ver}`;

        const first = buildImmutableRelease({
            repoSandbox: repo,
            releasesRoot,
            zipOutDir,
            verifyRustVersion: verifyStub,
        });
        assert.equal(first.status, "created");
        assert.equal(first.zip.reusedExisting, false);
        assert.ok(first.zip.zipBytes > 0);

        const second = buildImmutableRelease({
            repoSandbox: repo,
            releasesRoot,
            zipOutDir,
            verifyRustVersion: verifyStub,
        });
        assert.equal(second.reusedExisting, true);
        assert.equal(second.zip.reusedExisting, true);
        assert.equal(second.zip.zipSha256, first.zip.zipSha256);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
