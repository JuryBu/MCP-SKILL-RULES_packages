import { fileURLToPath } from "node:url";

export const pluginEntry = new URL(import.meta.resolve("../src/opencode/continuity/index.ts"));

export function managedPlugin(route) {
    const directory = new URL(route, "http://127.0.0.1").searchParams.get("location[directory]");
    return { location: { directory }, data: [{ id: "sandbox-mcp.opencode.continuity",
        source: { type: "local", path: fileURLToPath(new URL("./", pluginEntry)) },
        state: { status: "active" }, features: { server: true } }] };
}
