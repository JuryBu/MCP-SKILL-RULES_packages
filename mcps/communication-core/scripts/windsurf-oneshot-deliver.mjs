#!/usr/bin/env node
/**
 * On-demand short-lived one-shot delivery bridge for Windsurf / Devin ACP (`windsurf_acp`).
 * Invoked ONLY when `comm-core serve` delivers a message targeting `host="windsurf"`,
 * keeping idle resident memory at 0 processes / 0 MB when Devin is not being messaged.
 */
import { WindsurfAcpDeliveryAdapter } from "../src/adapters/windsurf-acp.mjs";
import { WindsurfAcpTransport } from "../src/transports/windsurf-acp-transport.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  const input = JSON.parse(raw);
  const transport = new WindsurfAcpTransport({
    maxActiveClients: 1,
    idleTtlMs: 10_000,
  });
  const adapter = new WindsurfAcpDeliveryAdapter({
    clientForTarget: (target, opts) => transport.clientForTarget(target, opts),
  });
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(30_000, Math.max(3_000, input.timeout_ms || 15_000)));
    try {
      const receipt = await adapter.deliver({
        message: input.message,
        delivery: input.delivery,
        target: input.target,
        signal: controller.signal,
      });
      process.stdout.write(JSON.stringify({ ok: true, receipt }) + "\n");
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await adapter.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({
    ok: false,
    error: String(err?.message || err || "windsurf_oneshot_failed"),
  }) + "\n");
  process.exitCode = 1;
});
