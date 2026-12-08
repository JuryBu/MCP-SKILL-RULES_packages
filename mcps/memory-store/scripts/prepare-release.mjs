import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const component = fs.realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const parseJson = filename => JSON.parse(fs.readFileSync(filename, "utf8"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const digestInventory = entries => digest(JSON.stringify(entries));
const relativeSort = (left, right) => left.path.localeCompare(right.path);
const leafPath = (root, relative) => path.join(root, ...relative.split("/"));

function listFiles(root, relative = "", skip = new Set()) {
    const filename = leafPath(root, relative);
    const fileInfo = fs.lstatSync(filename);
    assert.ok(!fileInfo.isSymbolicLink(), "Unexpected linked release input: " + relative);
    if (fileInfo.isFile()) return [relative];
    assert.ok(fileInfo.isDirectory(), "Unexpected release member: " + relative);
    return fs.readdirSync(filename).flatMap(name => {
        const child = relative ? relative + "/" + name : name;
        return skip.has(child) ? [] : listFiles(root, child, skip);
    });
}

function inventory(root, paths) {
    return paths.map(relative => {
        const filename = leafPath(root, relative);
        assert.ok(fs.lstatSync(filename).isFile(), "Expected a regular file: " + relative);
        const bytes = fs.readFileSync(filename);
        return { path: relative, bytes: bytes.length, sha256: digest(bytes) };
    }).sort(relativeSort);
}

function memberPaths(entries) {
    const paths = entries.map(entry => entry.path);
    for (const relative of paths) {
        assert.ok(typeof relative === "string" && !relative.split("/").some(part =>
            !part || part === "." || part === ".." || /[\\:]/u.test(part)), "Invalid build inventory path");
    }
    assert.equal(new Set(paths).size, paths.length, "Repeated member in build inventory");
    return paths;
}

function copyMembers(source, destination, members) {
    for (const relative of members) {
        const output = leafPath(destination, relative);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.copyFileSync(leafPath(source, relative), output, fs.constants.COPYFILE_EXCL);
    }
}

const { values: args } = parseArgs({ options: {
    "build-receipt": { type: "string" },
    "releases-dir": { type: "string" },
    "legacy-release": { type: "string" },
    "native-sha256": { type: "string" },
    "task-id": { type: "string" },
} });
for (const key of ["build-receipt", "releases-dir", "legacy-release", "native-sha256", "task-id"]) {
    assert.ok(args[key]?.trim(), "Missing --" + key);
}
assert.match(args["native-sha256"], /^[a-f0-9]{64}$/u);

const build = parseJson(args["build-receipt"]);
const packageJson = parseJson(path.join(component, "package.json"));
const legacy = fs.realpathSync(args["legacy-release"]);
const oldManifest = parseJson(path.join(legacy, "release-manifest.json"));
const oldPackage = parseJson(path.join(legacy, "package.json"));
const version = packageJson.version;
assert.match(version, /^\d+\.\d+\.\d+$/u);
assert.equal(build.version, version);
assert.match(build.baseCommit, /^[a-f0-9]{40}$/u);
assert.deepEqual(packageJson.dependencies, oldPackage.dependencies, "Cannot reuse a changed dependency set");
const lock = parseJson(path.join(component, "package-lock.json"));
assert.equal(lock.version, version);
assert.equal(lock.packages[""].version, version);
const snapshot = parseJson(path.join(component, "dist/mcp-contract/tools-list-snapshot.json"));
assert.equal(snapshot.version, version);
assert.equal(snapshot.tools.length, 13);

const sourcePaths = memberPaths(build.source);
const currentSource = [
    ...listFiles(component, "src"),
    ...listFiles(component, "rust", new Set(["rust/target"])),
    "package.json", "package-lock.json", "tsconfig.json", "scripts/export-mcp-contract.mjs",
];
assert.deepEqual([...sourcePaths].sort(), currentSource.sort(), "Source paths changed after build");
const source = inventory(component, currentSource);
assert.deepEqual(source, [...build.source].sort(relativeSort), "Source bytes changed after build");
const sourceTreeSha256 = digestInventory(source);

const emitted = memberPaths(build.compiled);
assert.ok(emitted.every(name => name.startsWith("dist/") && !/^dist\/(?:managed-worker-candidate[^/]*|phase68-[^/]*|node_modules|temp)(?:\/|$)/u.test(name)), "Compiled list contains staging");
for (const name of ["dist/index.js", "dist/mcp-contract/tools-list-snapshot.json", "dist/mcp-contract/guide-text.txt"]) {
    assert.ok(emitted.includes(name), "Incomplete build inventory: " + name);
}
assert.deepEqual(inventory(component, emitted), [...build.compiled].sort(relativeSort), "Compiled bytes changed after build");

const docs = execFileSync("git", ["ls-files", "-z", "--", "docs"], { cwd: component, encoding: "utf8", windowsHide: true }).split("\0").filter(Boolean);
const assets = [...emitted, ...docs, "package.json", "package-lock.json", "README.md", "CHANGELOG.md",
    "native/windows-model-runner.cs", "scripts/maintenance-entry.mjs", "scripts/repair-auto-summaries.mjs",
    "scripts/memory-store-entry.ps1"];
const native = path.join(component, "rust/target/release/memory-store.exe");
assert.equal(digest(fs.readFileSync(native)), args["native-sha256"], "Native executable differs from frozen candidate");
const expectedPayload = [...inventory(component, assets),
    { path: "memory-store.exe", bytes: fs.statSync(native).size, sha256: args["native-sha256"] }].sort(relativeSort);
const payloadSha256 = digestInventory(expectedPayload);
const legacyDependencies = path.join(legacy, "node_modules");
const dependencies = inventory(legacyDependencies, listFiles(legacyDependencies));
assert.equal(digestInventory(dependencies), oldManifest.dependenciesSha256, "Legacy dependency bytes differ from manifest");

const parent = fs.realpathSync(args["releases-dir"]);
const identity = digest(JSON.stringify({ sourceTreeSha256, payloadSha256, dependenciesSha256: oldManifest.dependenciesSha256 }));
const releaseRoot = path.join(parent, "memory-store-" + version + "-" + identity.slice(0, 12));
assert.ok(!fs.existsSync(releaseRoot), "Existing immutable candidate; inspect rather than overwrite");
const staging = fs.mkdtempSync(path.join(parent, ".memory-store-prepare-"));
copyMembers(component, staging, assets);
fs.copyFileSync(native, path.join(staging, "memory-store.exe"), fs.constants.COPYFILE_EXCL);
const files = inventory(staging, [...assets, "memory-store.exe"]);
assert.deepEqual(files, expectedPayload, "Copied payload differs from the selected inputs");
const bundledDependencies = path.join(staging, "node_modules");
copyMembers(legacyDependencies, bundledDependencies, dependencies.map(entry => entry.path));
assert.deepEqual(inventory(bundledDependencies, listFiles(bundledDependencies)), dependencies);
assert.deepEqual(inventory(component, currentSource), source, "Source changed while preparing release");
const manifest = { version, commit: "working-tree:" + build.baseCommit + ":" + sourceTreeSha256,
    baseCommit: build.baseCommit, sourceTreeSha256, payloadSha256, taskId: args["task-id"], files,
    rustSourceSha256: digestInventory(source.filter(entry => entry.path.startsWith("rust/"))),
    nativeSha256: args["native-sha256"], dependenciesSha256: digestInventory(dependencies) };
const manifestText = JSON.stringify(manifest, null, 2) + "\n";
fs.writeFileSync(path.join(staging, "release-manifest.json"), manifestText, { flag: "wx" });
assert.equal(path.dirname(fs.realpathSync(staging)), parent);
fs.renameSync(staging, releaseRoot);
console.log(JSON.stringify({ releaseRoot, version, sourceTreeSha256, manifestSha256: digest(manifestText),
    files: files.length, dependencies: dependencies.length, productionChanged: false }));
