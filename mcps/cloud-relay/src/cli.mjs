import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_STATES, createRelayError } from "./protocol.mjs";
import { CloudNodeConnection } from "./node-connection.mjs";
import { CloudRelayPool } from "./relay-pool.mjs";
import { LocalAppGateway } from "./app-gateway.mjs";
import { extractPureDataBundle, packPureDataBundle } from "./pure-data-bundle.mjs";

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        appendFlag(flags, key, val);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          appendFlag(flags, key, next);
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] ?? "help", positionals: positionals.slice(1), flags };
}

function appendFlag(flags, key, val) {
  if (flags[key] === undefined) {
    flags[key] = val;
  } else if (Array.isArray(flags[key])) {
    flags[key].push(val);
  } else {
    flags[key] = [flags[key], val];
  }
}

function asArray(val) {
  if (val === undefined) return [];
  return Array.isArray(val) ? val : [val];
}

async function loadConfig(configPath) {
  if (!configPath) {
    throw createRelayError("CLI_CONFIG_REQUIRED", "Provide --config <path.json> or --gateway <url> + --token <token>");
  }
  const raw = await fs.readFile(path.resolve(configPath), "utf8");
  return JSON.parse(raw);
}

async function fetchGatewayJson(gatewayUrl, token, route, method = "GET", body = undefined) {
  const url = `${gatewayUrl.replace(/\/+$/, "")}${route}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  if (!res.ok || json?.ok === false) {
    throw createRelayError(
      json?.error_code ?? `HTTP_${res.status}`,
      json?.error_message ?? `Gateway request failed with HTTP ${res.status}`
    );
  }
  return json;
}

function parseEndpointSpec(spec) {
  let raw = String(spec ?? "").trim();
  let highBandwidth = false;
  if (raw.endsWith(":high")) {
    highBandwidth = true;
    raw = raw.slice(0, -5);
  } else if (raw.endsWith(":low")) {
    raw = raw.slice(0, -4);
  }
  let host;
  let portStr;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]:");
    if (closeIdx === -1) {
      throw createRelayError("CLI_ENDPOINT_INVALID", `Invalid bracketed IPv6 endpoint: ${spec}`);
    }
    host = raw.slice(1, closeIdx);
    portStr = raw.slice(closeIdx + 2);
  } else {
    const lastColon = raw.lastIndexOf(":");
    if (lastColon === -1) {
      throw createRelayError("CLI_ENDPOINT_INVALID", `Endpoint must be <host>:<port>[:high], got: ${spec}`);
    }
    host = raw.slice(0, lastColon);
    portStr = raw.slice(lastColon + 1);
  }
  const port = Number(portStr);
  if (!host || !Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw createRelayError("CLI_ENDPOINT_INVALID", `Invalid host/port in endpoint: ${spec}`);
  }
  return { host, port, high_bandwidth: highBandwidth };
}

function buildNodeDescriptorFromFlags(flags, prefix = "") {
  const rawJson = flags[`${prefix}node-json`] ?? flags["node-json"];
  if (rawJson) return JSON.parse(rawJson);
  const nodeId = flags[`${prefix}node-id`] ?? flags["node-id"];
  const endpointRaw = flags[`${prefix}endpoint`] ?? flags.endpoint;
  const certSha256 = flags[`${prefix}cert-sha256`] ?? flags["cert-sha256"];

  let endpoints = [];
  if (endpointRaw) {
    endpoints = asArray(endpointRaw).map(parseEndpointSpec);
  } else {
    const host = flags[`${prefix}host`] ?? flags.host;
    const port = Number(flags[`${prefix}port`] ?? flags.port);
    if (host && Number.isSafeInteger(port) && port > 0) {
      endpoints = [
        {
          host: String(host),
          port,
          high_bandwidth: Boolean(flags[`${prefix}high-bandwidth`] ?? flags["high-bandwidth"] ?? false),
        },
      ];
    }
  }

  if (!nodeId || endpoints.length === 0 || !certSha256) {
    throw createRelayError(
      "CLI_NODE_ARGS_INVALID",
      `Provide --${prefix}node-json or --${prefix}node-id (--${prefix}endpoint <host>:<port>[:high] | --${prefix}host --${prefix}port) --${prefix}cert-sha256`
    );
  }
  return {
    node_id: String(nodeId),
    endpoints,
    cert_sha256: String(certSha256).toLowerCase(),
    state: String(flags[`${prefix}state`] ?? NODE_STATES.ACTIVE),
    priority: Number(flags[`${prefix}priority`] ?? 100),
  };
}

async function withOneShotPool(configPath, fn, { waitForAll = false } = {}) {
  const cfg = await loadConfig(configPath);
  const pool = new CloudRelayPool({
    clusterSecret: cfg.cluster_secret ?? cfg.clusterSecret,
    peerId: cfg.peer_id ?? cfg.peerId ?? "M_cli_admin",
    machineId: cfg.machine_id ?? cfg.machineId ?? "cli",
    role: "admin",
    subscribedEntities: cfg.subscribed_entities ?? [],
    initialManifest: cfg.manifest ?? cfg.initialManifest ?? null,
    ringStorePath: cfg.ring_store_path ?? ":memory:",
    autoRangeSync: false,
    allowUnsignedBootstrap: Boolean(cfg.allow_unsigned_bootstrap ?? false),
  });
  try {
    await pool.start({ waitForAny: true, waitForAll, timeoutMs: Number(cfg.connect_timeout_ms ?? 5_000) });
    return await fn(pool);
  } finally {
    await pool.close({ closeRingStore: true });
  }
}

export function getHelpText() {
  return [
    "Cloud Relay CLI (Node 24 native ESM)",
    "",
    "Usage: node src/cli.mjs <command> [options]",
    "",
    "Commands:",
    "  status            Query local gateway (--gateway --token) or cluster pool (--config)",
    "  inspect-node      Direct admin inspect_status (--endpoint|--host+--port --cert-sha256 --secret | --config [--node-id])",
    "  add-node          Hot-add a cloud node to the cluster manifest (--node-id --endpoint --cert-sha256)",
    "  replace-node      Drain & handoff old node to new node (--old-node-id --node-id|--new-node-id --endpoint|--new-endpoint ...)",
    "  drain-node        Standalone drain & retire a node to IDLE (--old-node-id)",
    "  register-webhook  Register /hook/<token> mapping (--hook-token --target-entity [--github-secret])",
    "  set-pin           Configure or clear entity access PIN (--entity-id [--pin <pin> | --clear])",
    "  add-tombstone     Add anti-resurrection tombstone (--kind entity|message --target-id <id>)",
    "  serve-gateway     Start localhost HTTP+WS companion gateway (--config --token [--host 127.0.0.1] [--port 17890])",
    "  pack-bundle       Pack files into PURE-DATA-V2 streaming bundle (--work-dir --file ... [--no-compress])",
    "  extract-bundle    Extract PURE-DATA-V2/V1 bundle (--bundle --out-dir [--expected-sha256])",
  ].join("\n");
}

export async function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const { command, positionals, flags } = parseArgs(argv);

  if (command === "help" || flags.help || flags.h) {
    io.stdout.write(`${getHelpText()}\n`);
    return { exitCode: 0, output: getHelpText() };
  }

  let result;
  if (command === "status") {
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/status");
    } else {
      result = await withOneShotPool(
        flags.config,
        async (pool) => {
          await Promise.allSettled(
            pool.getAuthenticatedNodeIds().map((id) => pool.getConnection(id)?.ping({ timeoutMs: 2_000 }))
          );
          return {
            ok: true,
            data: pool.getPoolStatus(),
          };
        },
        { waitForAll: true }
      );
    }
  } else if (command === "inspect-node") {
    const ep = flags.endpoint ? parseEndpointSpec(flags.endpoint) : null;
    const directHost = ep?.host ?? flags.host;
    const directPort = ep?.port ?? (flags.port ? Number(flags.port) : null);
    if (directHost && directPort && flags["cert-sha256"] && flags.secret) {
      const conn = new CloudNodeConnection({
        nodeId: flags["node-id"] ?? `${directHost}:${directPort}`,
        host: directHost,
        port: directPort,
        expectedCertSha256: flags["cert-sha256"],
        clusterSecret: flags.secret,
        peerId: flags["peer-id"] ?? "M_cli_admin",
        machineId: "cli",
        role: "admin",
        autoRangeSync: false,
        pingIntervalMs: 0,
      });
      try {
        await conn.connect();
        result = await conn.sendAdminControl("inspect_status", {});
      } finally {
        await conn.close();
      }
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.inspectNode(flags["node-id"] ?? null);
      });
    }
  } else if (command === "add-node") {
    const node = buildNodeDescriptorFromFlags(flags, "");
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/nodes/add", "POST", {
        node,
        target_node_id: flags["target-node-id"] ?? null,
      });
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.addNode(node, { targetNodeId: flags["target-node-id"] ?? null });
      });
    }
  } else if (command === "replace-node") {
    const oldNodeId = flags["old-node-id"];
    if (!oldNodeId) {
      throw createRelayError("CLI_ARGS_INVALID", "replace-node requires --old-node-id");
    }
    const newNode = buildNodeDescriptorFromFlags(flags, "new-");
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/nodes/replace", "POST", {
        old_node_id: oldNodeId,
        new_node: newNode,
        target_node_id: flags["target-node-id"] ?? null,
      });
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.replaceNode({
          oldNodeId,
          newNode,
          targetNodeId: flags["target-node-id"] ?? null,
        });
      });
    }
  } else if (command === "drain-node") {
    const oldNodeId = flags["old-node-id"] ?? flags["node-id"];
    if (!oldNodeId) {
      throw createRelayError("CLI_ARGS_INVALID", "drain-node requires --old-node-id <id>");
    }
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/nodes/drain", "POST", {
        old_node_id: oldNodeId,
        target_node_id: flags["target-node-id"] ?? null,
      });
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.drainNode({
          oldNodeId,
          targetNodeId: flags["target-node-id"] ?? null,
        });
      });
    }
  } else if (command === "set-pin") {
    const entityId = flags["entity-id"];
    if (!entityId) {
      throw createRelayError("CLI_ARGS_INVALID", "set-pin requires --entity-id <id>");
    }
    const accessPin = flags.clear ? null : (typeof flags.pin === "string" ? flags.pin : null);
    if (!flags.clear && !accessPin) {
      throw createRelayError("CLI_ARGS_INVALID", "set-pin requires --pin <pin> or --clear");
    }
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/entities/pin", "POST", {
        entity_id: entityId,
        access_pin: accessPin,
        target_node_id: flags["target-node-id"] ?? null,
      });
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.setEntityPin({
          entityId,
          accessPin,
          targetNodeId: flags["target-node-id"] ?? null,
        });
      });
    }
  } else if (command === "add-tombstone") {
    const kind = flags.kind === "msg" ? "message" : flags.kind;
    const targetId = flags["target-id"];
    if ((kind !== "entity" && kind !== "message") || !targetId) {
      throw createRelayError("CLI_ARGS_INVALID", "add-tombstone requires --kind entity|message and --target-id <id>");
    }
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/tombstones", "POST", {
        kind,
        target_id: targetId,
        target_node_id: flags["target-node-id"] ?? null,
      });
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.addTombstone({
          kind,
          targetId,
          targetNodeId: flags["target-node-id"] ?? null,
        });
      });
    }
  } else if (command === "serve-gateway") {
    const cfg = await loadConfig(flags.config);
    const token = flags.token ?? cfg.gateway_token;
    if (!token) {
      throw createRelayError("CLI_ARGS_INVALID", "serve-gateway requires --token <auth_token> (>= 8 chars)");
    }
    const pool = new CloudRelayPool({
      clusterSecret: cfg.cluster_secret ?? cfg.clusterSecret,
      peerId: cfg.peer_id ?? cfg.peerId ?? "P_owner",
      machineId: cfg.machine_id ?? cfg.machineId ?? "local",
      role: cfg.role ?? "owner_app",
      subscribedEntities: cfg.subscribed_entities ?? [],
      accessTokens: cfg.access_tokens ?? {},
      initialManifest: cfg.manifest ?? cfg.initialManifest ?? null,
      ringStorePath: cfg.ring_store_path ?? ":memory:",
      autoRangeSync: cfg.auto_range_sync !== false,
    });
    const gateway = new LocalAppGateway({
      pool,
      authToken: String(token),
      host: String(flags.host ?? cfg.gateway_host ?? "127.0.0.1"),
      port: Number(flags.port ?? cfg.gateway_port ?? 17890),
    });
    await pool.start({ waitForAny: false });
    await gateway.start();
    io.stdout.write(`${JSON.stringify({ event: "gateway_listening", base_url: gateway.baseUrl, ws_url: gateway.wsUrl })}\n`);
    await new Promise((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    await gateway.close();
    await pool.close({ closeRingStore: true });
    return { exitCode: 0, result: { ok: true, closed: true } };
  } else if (command === "register-webhook") {
    const hookToken = flags["hook-token"];
    const targetEntity = flags["target-entity"];
    if (!hookToken || !targetEntity) {
      throw createRelayError("CLI_ARGS_INVALID", "register-webhook requires --hook-token and --target-entity");
    }
    if (flags.gateway) {
      result = await fetchGatewayJson(flags.gateway, flags.token ?? "", "/api/v1/webhooks", "POST", {
        hook_token: hookToken,
        target_entity: targetEntity,
        github_secret: flags["github-secret"] ?? null,
        target_node_id: flags["target-node-id"] ?? null,
      });
    } else {
      result = await withOneShotPool(flags.config, async (pool) => {
        return await pool.registerWebhook({
          hookToken,
          targetEntity,
          githubSecret: flags["github-secret"] ?? null,
          targetNodeId: flags["target-node-id"] ?? null,
        });
      });
    }
  } else if (command === "pack-bundle") {
    const fileArgs = [...asArray(flags.file), ...positionals].map((p) => path.resolve(p));
    if (fileArgs.length === 0) {
      throw createRelayError("CLI_ARGS_INVALID", "pack-bundle requires at least one --file <path>");
    }
    const workDir = path.resolve(flags["work-dir"] ?? process.cwd());
    const compress = flags["no-compress"] ? false : (flags.compress ?? true);
    result = await packPureDataBundle({
      workDir,
      files: fileArgs.map((filePath) => ({ name: path.basename(filePath), filePath })),
      compress,
    });
  } else if (command === "extract-bundle") {
    const bundlePath = flags.bundle ?? positionals[0];
    const outDir = flags["out-dir"] ?? positionals[1];
    if (!bundlePath || !outDir) {
      throw createRelayError("CLI_ARGS_INVALID", "extract-bundle requires --bundle <path> and --out-dir <dir>");
    }
    result = await extractPureDataBundle({
      bundlePath: path.resolve(bundlePath),
      outDir: path.resolve(outDir),
      expected: flags["expected-sha256"] ? { sha256: String(flags["expected-sha256"]) } : undefined,
    });
  } else {
    throw createRelayError("CLI_UNKNOWN_COMMAND", `Unknown command: ${command}`);
  }

  const output = `${JSON.stringify(result, null, 2)}\n`;
  io.stdout.write(output);
  return { exitCode: 0, result };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err.code ?? "CLI_ERROR"}: ${err.message}\n`);
    process.exitCode = 1;
  });
}
