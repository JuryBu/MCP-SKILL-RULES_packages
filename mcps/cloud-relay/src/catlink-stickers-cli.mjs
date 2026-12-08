#!/usr/bin/env node
/**
 * CatLink Stickers CLI — loopback helper for AI assistants & scripts to inspect,
 * batch-add (auto-compressed + SHA-256 deduplicated), rename, or delete CatLink
 * custom stickers via the single backend source of truth (`/api/v1/profile/stickers`).
 *
 * Usage:
 *   node catlink-stickers-cli.mjs list [--export <dir>] [--json]
 *   node catlink-stickers-cli.mjs add <img1> [img2...] [--label "标签"] [--labels-json '["标签1","标签2"]'] [--update-dup-label]
 *   node catlink-stickers-cli.mjs rename <id> "<新标签>"
 *   node catlink-stickers-cli.mjs rename --json '[{"id":"stk_...","label":"新标签"}]'
 *   node catlink-stickers-cli.mjs delete <id>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function formatHostForUrl(host) {
  const h = String(host || "127.0.0.1").trim();
  if (!h || h === "0.0.0.0" || h === "::") return "127.0.0.1";
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`;
  return h;
}

function loadBridgeConnection() {
  const explicitUrl = String(process.env.CATLINK_BRIDGE_URL || "").trim();
  const explicitToken = String(process.env.CATLINK_AUTH_TOKEN || "").trim();
  const explicitCfg = String(process.env.CATLINK_BRIDGE_CONFIG || "").trim();
  const explicitRuntime = String(process.env.CATLINK_BRIDGE_RUNTIME || "").trim();

  if (explicitUrl && explicitToken) {
    return { baseUrl: explicitUrl.replace(/\/+$/, ""), authToken: explicitToken };
  }

  const home = os.homedir();
  const defaultCfg = path.join(home, ".gemini", "private", "catlink", "bridge-config.private.json");
  const defaultRuntime = path.join(home, ".gemini", "workstate", "catlink", "bridge-runtime.json");

  let baseUrl = explicitUrl;
  let authToken = explicitToken;

  // 1. Respect explicit runtime file ONLY if explicitUrl was not set
  if (!baseUrl && explicitRuntime && fs.existsSync(explicitRuntime)) {
    try {
      const rt = JSON.parse(fs.readFileSync(explicitRuntime, "utf8").replace(/^\uFEFF/, ""));
      if (typeof rt?.base_url === "string" && rt.base_url.trim()) {
        baseUrl = rt.base_url.trim();
      }
    } catch {}
  }

  // 2. Read explicit config (or default config if no explicit config given)
  const cfgPath = explicitCfg || defaultCfg;
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
      if (!authToken && typeof cfg?.auth_token === "string") authToken = cfg.auth_token.trim();
      if (!baseUrl && cfg?.listen_port) {
        baseUrl = `http://${formatHostForUrl(cfg.listen_host)}:${cfg.listen_port}`;
      }
    } catch {}
  }

  // 3. Fall back to default bridge-runtime.json ONLY when neither CATLINK_BRIDGE_URL nor CATLINK_BRIDGE_CONFIG was explicitly set
  if (!explicitUrl && !explicitCfg && !explicitRuntime && fs.existsSync(defaultRuntime)) {
    try {
      const rt = JSON.parse(fs.readFileSync(defaultRuntime, "utf8").replace(/^\uFEFF/, ""));
      if (rt?.state === "listening" && typeof rt?.base_url === "string" && rt.base_url.trim()) {
        baseUrl = rt.base_url.trim();
      }
    } catch {}
  }

  if (!baseUrl) baseUrl = "http://127.0.0.1:19800";
  if (!authToken) {
    throw new Error("Missing CatLink auth_token (set CATLINK_AUTH_TOKEN or CATLINK_BRIDGE_CONFIG)");
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), authToken };
}

async function apiRequest(method, reqPath, body = undefined) {
  const { baseUrl, authToken } = loadBridgeConnection();
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    signal: AbortSignal.timeout(60_000),
    headers: {
      Authorization: `Bearer ${authToken}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok || !json?.ok) {
    const code = json?.error_code || `HTTP_${res.status}`;
    const msg = json?.error_message || text.slice(0, 200);
    throw new Error(`${code}: ${msg}`);
  }
  return json.data;
}

function usage() {
  console.log([
    "CatLink Stickers CLI",
    "  list [--export <dir>] [--json]",
    "  add <img1> [img2...] [--label \"标签\"] [--labels-json '[\"标签1\",\"标签2\"]'] [--update-dup-label]",
    "  rename <id> \"<新标签>\"",
    "  rename --json '[{\"id\":\"stk_...\",\"label\":\"新标签\"}]'",
    "  delete <id>",
  ].join("\n"));
}

function requireNextValue(args, idx, flagName) {
  if (idx + 1 >= args.length || args[idx + 1].startsWith("--")) {
    throw new Error(`Option ${flagName} requires a value`);
  }
  return args[idx + 1];
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  if (cmd === "list") {
    let exportDir = "";
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--export") {
        exportDir = path.resolve(requireNextValue(args, i, "--export"));
        i += 1;
      } else if (args[i] === "--json") {
        // Default output is already JSON
      } else {
        throw new Error(`Unknown option/argument for 'list': ${args[i]}`);
      }
    }
    const qs = exportDir ? `?export_dir=${encodeURIComponent(exportDir)}` : "";
    const data = await apiRequest("GET", `/api/v1/profile/stickers${qs}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === "add") {
    const files = [];
    let singleLabel = "";
    let labelsList = null;
    let updateDupLabel = false;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--label") {
        singleLabel = requireNextValue(args, i, "--label");
        i += 1;
      } else if (args[i] === "--labels-json") {
        labelsList = JSON.parse(requireNextValue(args, i, "--labels-json"));
        if (!Array.isArray(labelsList)) throw new Error("--labels-json must be a JSON array of strings");
        i += 1;
      } else if (args[i] === "--update-dup-label") {
        updateDupLabel = true;
      } else if (args[i].startsWith("--")) {
        throw new Error(`Unknown option for 'add': ${args[i]}`);
      } else {
        files.push(path.resolve(args[i]));
      }
    }
    if (files.length === 0) throw new Error("At least one image file path is required for 'add'");
    const items = files.map((fp, idx) => ({
      file_path: fp,
      ...(Array.isArray(labelsList) && typeof labelsList[idx] === "string"
        ? { label: labelsList[idx] }
        : singleLabel && files.length === 1
          ? { label: singleLabel }
          : singleLabel
            ? { label: `${singleLabel}-${idx + 1}` }
            : {}),
    }));
    const data = await apiRequest("POST", "/api/v1/profile/stickers", {
      items,
      dedupe: true,
      update_label_if_duplicate: updateDupLabel,
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === "rename") {
    if (args[1] === "--json") {
      if (args.length !== 3) throw new Error("Usage: rename --json '[{\"id\":\"...\",\"label\":\"...\"}]'");
      const updates = JSON.parse(args[2]);
      const data = await apiRequest("PATCH", "/api/v1/profile/stickers", { updates });
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (args.length !== 3 || args[1].startsWith("--") || args[2].startsWith("--")) {
      throw new Error("Usage: rename <id> \"<label>\" OR rename --json '[...]'");
    }
    const data = await apiRequest("PATCH", `/api/v1/profile/stickers/${encodeURIComponent(args[1])}`, { label: args[2] });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === "delete") {
    if (args.length !== 2 || args[1].startsWith("--")) {
      throw new Error("Usage: delete <id>");
    }
    const data = await apiRequest("DELETE", `/api/v1/profile/stickers/${encodeURIComponent(args[1])}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error("CATLINK_STICKERS_ERROR:", err?.message ?? err);
  process.exit(1);
});
