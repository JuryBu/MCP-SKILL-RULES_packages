import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const defaultEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const defaultOutputDir = fileURLToPath(new URL("../dist/mcp-contract/", import.meta.url));
const guideUri = "memory-store://guide";
const expectedToolCount = 13;
const requestOptions = { timeout: 10_000 };

function isolatedEnvironment(dataRoot, home, scratch) {
    const homeDrive = parse(home).root.slice(0, -1);
    return {
        MEMORY_STORE_DATA_ROOT: dataRoot,
        MEMORY_STORE_AUTO_RECORD: "0",
        HOME: home,
        XDG_CACHE_HOME: home,
        XDG_CONFIG_HOME: home,
        XDG_DATA_HOME: home,
        XDG_STATE_HOME: home,
        ...(process.platform === "win32" ? {
            USERPROFILE: home,
            HOMEDRIVE: homeDrive,
            HOMEPATH: home.slice(homeDrive.length),
            APPDATA: home,
            LOCALAPPDATA: home,
        } : {}),
        TEMP: scratch,
        TMP: scratch,
        TMPDIR: scratch,
    };
}

async function closeStdio(transport, closed) {
    await transport.close();
    let timer;
    try {
        await Promise.race([
            closed,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("stdio child did not emit close")), 5_000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export async function withIsolatedClient(entry, readContract) {
    if (!(await stat(entry)).isFile()) {
        throw new Error(`MCP entry is not a file: ${entry}`);
    }

    const root = await mkdtemp(join(await realpath(tmpdir()), "memory-store-mcp-contract-"));
    const cwd = join(root, "cwd");
    const dataRoot = join(root, "data");
    const home = join(root, "home");
    const scratch = join(root, "temp");
    let transport;
    let closed;
    let diagnostics = "";
    let contract;
    let failure;
    let phase = "prepare isolated stdio";
    const appendDiagnostic = (chunk) => {
        diagnostics = (diagnostics + chunk).slice(-8192);
    };
    try {
        await Promise.all([cwd, dataRoot, home, scratch].map((directory) => mkdir(directory)));
        transport = new StdioClientTransport({
            command: process.execPath,
            args: [entry],
            cwd,
            env: isolatedEnvironment(dataRoot, home, scratch),
            stderr: "pipe",
        });
        transport.stderr.setEncoding("utf8").on("data", appendDiagnostic);
        transport.onerror = (error) => appendDiagnostic(`\n[stdio] ${error.message}\n`);
        closed = new Promise((resolveClose) => { transport.onclose = resolveClose; });
        const client = new Client({ name: "memory-store-contract-exporter", version: "1.0.0" });
        phase = "initialize";
        await client.connect(transport, requestOptions);
        phase = "read MCP contract";
        contract = await readContract(client, transport);
    } catch (error) {
        failure = `${phase}: ${error.message}`;
    }

    try {
        if (closed) {
            await closeStdio(transport, closed);
        }
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
        const cleanup = `Could not dispose isolated directory ${root}: ${error.message}`;
        failure = failure ? `${failure}\n${cleanup}` : cleanup;
    }

    if (failure) {
        throw new Error(`${entry}: ${failure}${diagnostics ? `\nStdio diagnostics (tail):\n${diagnostics}` : ""}`);
    }
    return contract;
}

async function readContract(client) {
    const version = client.getServerVersion()?.version;
    if (typeof version !== "string" || !version.trim()) {
        throw new Error("initialize did not return a server version");
    }
    const tools = [];
    const cursors = new Set();
    let cursor;
    do {
        const page = await client.listTools(cursor === undefined ? undefined : { cursor }, requestOptions);
        tools.push(...page.tools);
        if (tools.length > expectedToolCount) {
            throw new Error(`tools/list returned more than ${expectedToolCount} tools: ${tools.map(({ name }) => name).join(", ")}`);
        }
        cursor = page.nextCursor;
        if (cursor !== undefined) {
            if (cursors.has(cursor)) {
                throw new Error("tools/list repeated a pagination cursor");
            }
            cursors.add(cursor);
        }
    } while (cursor !== undefined);

    const names = tools.map(({ name }) => name);
    if (names.length !== expectedToolCount || new Set(names).size !== expectedToolCount) {
        throw new Error(`tools/list expected ${expectedToolCount} distinct tools; received ${names.length}: ${names.join(", ")}`);
    }
    const { contents } = await client.readResource({ uri: guideUri }, requestOptions);
    if (contents.length !== 1 || contents[0].uri !== guideUri || !contents[0].text) {
        throw new Error(`resources/read expected one non-empty text resource for ${guideUri}`);
    }
    return { version, tools, guide: contents[0].text };
}

async function main() {
    const { values } = parseArgs({
        options: {
            entry: { type: "string", default: defaultEntry },
            "output-dir": { type: "string", default: defaultOutputDir },
        },
    });
    if (!values.entry.trim() || !values["output-dir"].trim()) {
        throw new Error("--entry and --output-dir require non-empty paths");
    }
    const entry = resolve(values.entry);
    const outputDir = resolve(values["output-dir"]);
    const { version, tools, guide } = await withIsolatedClient(entry, readContract);
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(outputDir, "tools-list-snapshot.json"), `${JSON.stringify({ version, tools }, null, 2)}\n`, "utf8");
    await writeFile(join(outputDir, "guide-text.txt"), guide, "utf8");
    console.log(`Exported Memory Store ${version} contract (${tools.length} tools) to ${outputDir}`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    main().catch((error) => {
        console.error(`Memory Store MCP contract export failed: ${error.message}`);
        process.exitCode = 1;
    });
}
