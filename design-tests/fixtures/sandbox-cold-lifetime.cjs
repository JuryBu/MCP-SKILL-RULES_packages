const { spawn } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");

const input = readline.createInterface({ input: process.stdin });
const finish = path.join(process.env.SANDBOX_DATA_ROOT, "cold-lifetime-finish");
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const result = (id, value) => send({ id, result: value });
let pending;
process.stderr.write("SANDBOX_COLD_FIXTURE_STARTED\n");

input.on("line", line => {
    const request = JSON.parse(line);
    if (!request.method && request.id === 999 && pending) {
        if (request.result?.ok !== true) process.exit(21);
        send({
            method: "notifications/sandbox/cold/lease",
            params: { action: "started", leaseId: request.result.leaseId },
        });
        if (pending.params.arguments.taskId === "crash-with-lease") {
            send({
                method: "notifications/progress",
                params: { progressToken: pending.params._meta.progressToken, progress: 1, total: 2 },
            });
            setTimeout(() => process.exit(23), 150);
        } else {
            const code = "const fs=require('node:fs');const limit=Date.now()+18000;const timer=setInterval(()=>{if(Date.now()>=limit||fs.existsSync(process.argv[1]))clearInterval(timer)},100)";
            const detached = spawn(process.execPath, ["-e", code, finish], {
                detached: true, windowsHide: true, stdio: "ignore",
            });
            detached.unref();
            send({
                method: "notifications/progress",
                params: {
                    progressToken: pending.params._meta.progressToken,
                    progress: 1,
                    total: 2,
                    message: String(detached.pid),
                },
            });
            setTimeout(() => process.exit(24), 15_000);
        }
        return;
    }
    if (request.method === "initialize") {
        result(request.id, { protocolVersion: "2025-11-25", serverInfo: { name: "cold-lifetime-fixture", version: "1" } });
    } else if (request.method === "sandbox/cold/status") {
        result(request.id, { coldProtocol: 1, canRetire: !pending });
    } else if (request.method === "tools/call") {
        const { taskId } = request.params.arguments;
        if (taskId === "crash-with-lease" || taskId === "busy-shutdown") {
            pending = request;
            send({
                id: 999,
                method: "sandbox/cold/acquire",
                params: { reservationMB: 64, admissionBudgetMs: 5000, ownerId: request.params.arguments.ownerId },
            });
        } else {
            result(request.id, { content: [{ type: "text", text: taskId }], structuredContent: { ok: true, workerPid: process.pid } });
        }
    }
});
