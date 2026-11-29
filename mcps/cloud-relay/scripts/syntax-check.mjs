import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function collectMjsFiles(dir) {
  const results = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "target" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectMjsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      results.push(full);
    }
  }
  return results.sort();
}

const files = await collectMjsFiles(rootDir);
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    process.stderr.write(`Syntax check failed for ${file}:\n${res.stderr}\n`);
    process.exit(1);
  }
}
process.stdout.write(`Syntax check passed (${files.length} .mjs files)\n`);
