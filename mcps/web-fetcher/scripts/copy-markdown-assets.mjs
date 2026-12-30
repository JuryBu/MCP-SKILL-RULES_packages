import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const rootPkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
const lockJson = JSON.parse(await fs.readFile(path.join(repoRoot, "package-lock.json"), "utf8"));
const markedRoot = path.join(repoRoot, "node_modules", "marked");
const markedPkg = JSON.parse(await fs.readFile(path.join(markedRoot, "package.json"), "utf8"));

const expectedDevVersion = rootPkg?.devDependencies?.marked;
const expectedLockVersion = lockJson?.packages?.["node_modules/marked"]?.version;

if (
    markedPkg.name !== "marked"
    || markedPkg.license !== "MIT"
    || typeof expectedDevVersion !== "string"
    || expectedDevVersion !== expectedLockVersion
    || markedPkg.version !== expectedLockVersion
) {
    throw new Error(
        `Unexpected marked metadata: name=${markedPkg.name} version=${markedPkg.version} license=${markedPkg.license} expectedDev=${expectedDevVersion} expectedLock=${expectedLockVersion}`,
    );
}

const markedEntries = await fs.readdir(markedRoot);
const licenseFilename = markedEntries.find((entry) => /^LICENSE(?:\.md|\.txt)?$/i.test(entry));
if (!licenseFilename) {
    throw new Error(`Missing marked license file in ${markedRoot}`);
}

const destination = path.join(repoRoot, "dist", "vendor", "marked");
await fs.mkdir(destination, { recursive: true });
await fs.copyFile(path.join(markedRoot, "lib", "marked.esm.js"), path.join(destination, "marked.esm.js"));
await fs.copyFile(path.join(markedRoot, licenseFilename), path.join(destination, "LICENSE"));
