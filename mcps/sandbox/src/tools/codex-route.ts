import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const routeMismatch = {
    code: "codex_route_mismatch",
    message: "独立 Codex 任务选中了仅接收已登记桌面回合的本机入口，任务尚未启动。",
    hint: "请由调用方核对独立任务的模型入口。",
    retryable: false,
    extra: { commandStarted: false, mayHaveStarted: false },
};

const reasons = {
    local_not_accepted: "本机协调器明确拒收了最后一次请求（COORDINATOR_REQUEST_NOT_ACCEPTED）。",
    upstream_http_error: "最后一次请求收到了上游服务的 HTTP 错误。",
    transport_disconnected: "连接中断，无法确认最后一次请求的受理结果。",
    unknown: "无法从退出回执确认请求的受理结果。",
};

export function diagnoseExit(exitCode: number | null, interrupted: boolean, stderr: string) {
    if (interrupted || !exitCode) return;
    const lines = stderr.split(/\r?\n/u).filter(line => line.trim() && !/^\[× [0-9]+ 重复\]$/u.test(line.trim()));
    const last = lines.pop()?.trimEnd() ?? "";
    while (lines.at(-1)?.startsWith("ERROR: Reconnecting")) lines.pop();
    const priorWebSocket503 = last.startsWith("ERROR: ") && (lines.at(-1)?.startsWith(
        "warning: Falling back from WebSockets to HTTPS transport. unexpected status 503 ",
    ) ?? false);
    let classification: keyof typeof reasons = "unknown";
    const local = /^ERROR: unexpected status 503 Service Unavailable: COORDINATOR_REQUEST_NOT_ACCEPTED, url: http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/(?:backend-api\/codex|v1)\/responses(?:, (?:request id|cf-ray): [^,\r\n]+)*$/u.exec(last);
    if (local && Number(local[1]) <= 65535) {
        classification = "local_not_accepted";
    } else if (/^ERROR: unexpected status 5\d\d [^\r\n]*, url: https:\/\/(?:api\.openai\.com\/v1|chatgpt\.com\/backend-api\/codex)\/responses(?:, (?:request id|cf-ray): [^,\r\n]+)*$/u.test(last)) {
        classification = "upstream_http_error";
    } else if (/^ERROR: (?:stream disconnected before completion|connection reset by peer|connection closed)(?:[: .]|$)/iu.test(last)) {
        classification = "transport_disconnected";
    }
    const message = reasons[classification] + (priorWebSocket503 ? "此前 WebSocket 返回 503，客户端随后改用 HTTP。" : "");
    return { code: "codex_execution_failed", classification, priorWebSocket503, message, retryable: false };
}

function literal(value: string) {
    return /^(?:"([^"\\]+)"|'([^']+)')\s*(?:#.*)?$/u.exec(value)?.slice(1).find(item => item !== undefined);
}

function scanLine(text: string, nesting: string[]) {
    let quote = "";
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (quote) {
            if (quote === '"' && char === "\\") index++;
            else if (char === quote) quote = "";
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === "#") {
            text = text.slice(0, index);
            break;
        } else if (char === "[" || char === "{") {
            if (nesting.length >= 64) return;
            nesting.push(char === "[" ? "]" : "}");
        } else if ((char === "]" || char === "}") && nesting.pop() !== char) {
            return;
        }
    }
    if (!quote && !nesting.includes("}")) return text.trim();
}

const tableName = /^(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')(?:\s*\.\s*(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*'))*$/u;

export function selectedPort(config: string, override?: string) {
    if (config.includes('"""') || config.includes("'''")) return;
    let selected: string | undefined;
    if (override !== undefined) {
        const equal = override.indexOf("=");
        if (equal <= 0) return;
        const key = override.slice(0, equal), value = override.slice(equal + 1);
        if (!/^[\w-]+$/u.test(value)) return;
        if (key === "model_provider") selected = value;
        else if (key !== "model_reasoning_effort" && key !== "service_tier") return;
    }
    let section = "", base: string | undefined, wire: string | undefined;
    let found = false, hasDefault = false;
    const nesting: string[] = [];
    for (const input of config.split(/\r?\n/u)) {
        const continuation = nesting.length > 0;
        const line = scanLine(input, nesting);
        if (line === undefined) return;
        if (continuation || !line) continue;
        if (line.startsWith("[")) {
            if (!selected || nesting.length) return;
            const array = line.startsWith("[[");
            const name = (array ? line.slice(2, -2) : line.slice(1, -1)).trim();
            if (!line.endsWith(array ? "]]" : "]") || !tableName.test(name)) return;
            section = !array && !/["']/u.test(name) ? name.replace(/\s+/gu, "") : "other";
            if (section === "model_providers." + selected) {
                if (found) return;
                found = true;
            }
            continue;
        }
        const equal = line.indexOf("=");
        if (equal <= 0) return;
        const field = line.slice(0, equal).trim();
        const raw = line.slice(equal + 1).trim();
        if (!section) {
            if (!/^[\w-]+$/u.test(field) || field === "profile" || field === "model_providers") return;
            if (field === "model_provider") {
                const declared = literal(raw);
                if (hasDefault || !declared || !/^[\w-]+$/u.test(declared)) return;
                hasDefault = true;
                selected ??= declared;
            }
        } else if (section === "model_providers." + selected) {
            if (!/^[\w-]+$/u.test(field)) return;
            if (field === "base_url" || field === "wire_api") {
                const text = literal(raw);
                if (!text || (field === "base_url" ? base : wire) !== undefined) return;
                if (field === "base_url") base = text;
                else wire = text;
            }
        }
    }
    if (nesting.length || !base || wire !== "responses") return;
    const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/(?:backend-api\/codex|v1)\/?$/u.exec(base)?.[1];
    if (port && Number(port) <= 65535) return Number(port);
}

export function neutralProject(text: string) {
    const fields = new Set<string>();
    let delimiter = "";
    for (const source of text.split(/\r?\n/u)) {
        const line = source.trim();
        if (delimiter) {
            if (line === delimiter) delimiter = "";
            else if (source.includes(delimiter)) return false;
            continue;
        }
        if (!line || line.startsWith("#")) continue;
        const equal = line.indexOf("=");
        if (equal < 0) return false;
        const key = line.slice(0, equal).trim();
        if ((key !== "developer_instructions" && key !== "model_reasoning_summary") || fields.has(key)) return false;
        fields.add(key);
        const value = line.slice(equal + 1).trim();
        if (value === '"""' || value === "'''") delimiter = value;
        else if (literal(value) === undefined) return false;
    }
    return !delimiter;
}

function localPath(file: string) {
    if (process.platform === "win32") {
        if (!/^[a-zA-Z]:[\\/]/u.test(file) || file.slice(2).includes(":")) return false;
    }
    return path.isAbsolute(file) && !/^[\\/]{2}/u.test(file) && !file.split(/[\\/]/u).includes("..");
}

function pathKey(file: string) {
    const normalized = path.normalize(file);
    return process.platform === "win32"
        ? normalized.replace(/\\+$/u, "").replace(/[A-Z]/gu, char => char.toLowerCase())
        : normalized.replace(/\/+$/u, "");
}

function samePath(actual: unknown, expected: string) {
    return typeof actual === "string" && localPath(actual) && pathKey(actual) === pathKey(expected);
}

function plainFile(file: string, cap: number) {
    if (!localPath(file)) return;
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
        if (!fs.lstatSync(dir).isDirectory()) return;
    }
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.size > cap) return;
    const handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const after = fs.fstatSync(handle, { bigint: true });
        if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size) return;
        const bytes = Buffer.alloc(Number(after.size) + 1);
        let used = 0;
        while (used < bytes.length) {
            const count = fs.readSync(handle, bytes, used, bytes.length - used, null);
            if (!count) break;
            used += count;
        }
        const latest = fs.lstatSync(file, { bigint: true });
        if (used !== Number(after.size) || !latest.isFile() || latest.ino !== after.ino ||
            latest.dev !== after.dev || latest.mtimeNs !== after.mtimeNs || latest.size !== after.size) return;
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, -1));
    } finally {
        fs.closeSync(handle);
    }
}

function missing(file: string) {
    try {
        fs.lstatSync(file);
        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
}

export function desktopListener(port: number, home: string, root: string, now = Date.now, read = plainFile) {
    try {
        return matchListener(port, home, root, now, read);
    } catch {
        return false;
    }
}

function matchListener(port: number, home: string, root: string, now: () => number, read: typeof plainFile) {
    if (!localPath(root) || !localPath(home)) return false;
    const startup = JSON.parse(read(path.join(root, "codex-outer-runtime-startup.json"), 65536) ?? "null");
    if (startup?.schemaVersion !== 1 || startup.enabled !== true) return false;
    const file = startup.innerManagedProfilePath;
    if (typeof file !== "string" || !localPath(file) || !pathKey(file).startsWith(pathKey(root) + path.sep)
        || pathKey(path.basename(file)) !== "inner-managed-profile.json") return false;
    const body = read(file, 65536);
    if (!body || createHash("sha256").update(body).digest("hex") !== startup.innerManagedProfileSha256) return false;
    const profile = JSON.parse(body);
    if (profile?.schemaVersion !== 1 || profile.mode !== "production" || !samePath(profile.codexHome, home)
        || !samePath(profile.outerStateRoot, root) || !samePath(profile.stateRoot, path.dirname(file))
        || profile.innerPort !== port || profile.ports?.inner !== port
        || !samePath(profile.managedStatePath, path.join(profile.stateRoot, "managed-runtime.json"))) return false;
    const live = JSON.parse(read(profile.managedStatePath, 524288) ?? "null");
    const stamp = live?.livenessAt;
    if (typeof stamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(stamp)) return false;
    const time = Date.parse(stamp);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== stamp) return false;
    const age = now() - time;
    return live?.schemaVersion === 1 && live.state === "running" && live.healthy === true && age >= 0 && age <= 5000
        && typeof live.ownerId === "string" && !!live.ownerId && live.ownerId === profile.ownerId
        && typeof live.nativeSourceId === "string" && !!live.nativeSourceId && live.nativeSourceId === profile.nativeSourceId
        && Number.isSafeInteger(live.pid) && live.pid > 0 && live.front?.pid === live.pid
        && live.front.host === "127.0.0.1" && live.front.port === port && live.front.listening === true
        && live.innerEndpoint?.host === live.front.host && live.innerEndpoint?.port === port
        && live.nativeSource?.healthy === true && live.coordinator?.running === true && live.coordinator.nativeHealthy === true;
}

function *ancestors(cwd: string) {
    for (let dir = cwd; ; dir = path.dirname(dir)) {
        yield dir;
        if (path.dirname(dir) === dir) return;
    }
}

export function wouldMisroute(cwd: string, override?: string, env: NodeJS.ProcessEnv = process.env,
    user = os.homedir(), directories: Iterable<string> = ancestors(cwd)) {
    try {
        if (["SANDBOX_CODEX_COMMAND", "SANDBOX_CODEX_BIN", "CODEX_PROFILE", "CODEX_CONFIG", "CODEX_CONFIG_PATH",
            "CODEX_CONFIG_OVERRIDES", "CODEX_MODEL_PROVIDER", "OPENAI_BASE_URL", "OPENAI_API_BASE",
            "CODEX_CONFIG_PROFILE", "CODEX_CLI_PROFILE", "CODEX_MANAGED_CONFIG_PATH", "CODEX_REMOTE_URL",
            "CODEX_CONFIG_REQUIREMENTS_PATH", "CODEX_CONFIG_TOML"].some(key => env[key])) return false;
        const home = env.CODEX_HOME || path.join(user, ".codex");
        const data = env.CODEX_TOOLKIT_NAPCAT_DATA_ROOT || path.join(user, ".codex-toolkit", "napcat-mcp");
        if (![cwd, home, data].every(localPath)) return false;
        const config = path.join(home, "config.toml");
        const port = selectedPort(plainFile(config, 524288) ?? "", override);
        if (!port) return false;
        for (const dir of directories) {
            if (!fs.lstatSync(dir).isDirectory()) return false;
            const folder = path.join(dir, ".codex");
            if (!samePath(home, folder) && !missing(folder)) {
                if (!fs.lstatSync(folder).isDirectory()) return false;
                const layer = path.join(folder, "config.toml");
                if (!missing(layer)) {
                    const text = plainFile(layer, 65536);
                    if (text === undefined || !neutralProject(text)) return false;
                }
            }
        }
        const system = env.ProgramData ? path.join(env.ProgramData, "OpenAI", "Codex") : "/etc/codex";
        if (!localPath(system)) return false;
        if (["managed_config.toml", "requirements.toml"].some(name => !missing(path.join(system, name)))) return false;
        return desktopListener(port, home, path.join(data, "state"));
    } catch {
        return false;
    }
}
