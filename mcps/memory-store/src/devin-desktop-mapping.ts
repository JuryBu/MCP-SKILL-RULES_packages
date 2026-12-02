import path from "node:path";
import { columns, DevinReadError, inSnapshot, isDevinDesktopId, isFile, jsonObject, type ReadBudget } from "./devin-sqlite-store.js";
import type { DevinConversationSummary } from "./devin-types.js";

const sessionPrefix = "windsurf.acp.messageStore.session.acp/devin-cli/";
const prefixEnd = sessionPrefix.slice(0, -1) + "0";

export interface DevinDesktopMappings {
    byDesktopId: Map<string, string>;
    bySessionId: Map<string, string>;
    ambiguous: boolean;
}

export function emptyDevinDesktopMappings(): DevinDesktopMappings {
    return { byDesktopId: new Map(), bySessionId: new Map(), ambiguous: false };
}

export async function readDevinDesktopMappings(filename: string | null, desktops: string[], budget: ReadBudget): Promise<DevinDesktopMappings> {
    const mappings = emptyDevinDesktopMappings();
    if (!desktops.length || !isFile(filename)) return mappings;
    const fileCounts = new Map<string, number>();
    for (const filename of desktops) {
        const id = path.parse(filename).name.toLowerCase();
        fileCounts.set(id, (fileCounts.get(id) ?? 0) + 1);
    }
    return inSnapshot(filename, budget, async database => {
        const itemColumns = columns(database, "ItemTable");
        if (!itemColumns.size) return mappings;
        if (!itemColumns.has("key") || !itemColumns.has("value")) {
            throw new DevinReadError("DEVIN_SCHEMA_UNSUPPORTED", "The Devin Desktop session map does not have the supported ItemTable schema.");
        }
        const desktopIds = new Map<string, Set<string>>();
        const sessionIds = new Map<string, Set<string>>();
        const rows = database.prepare(`WITH entries AS (
            SELECT key, value, length(CAST(key AS BLOB)) + coalesce(length(CAST(value AS BLOB)), 0) AS bytes
            FROM ItemTable WHERE key COLLATE BINARY >= ? AND key COLLATE BINARY < ?)
            SELECT bytes, CASE WHEN bytes <= ? THEN key END AS key, CASE WHEN bytes <= ? THEN value END AS value FROM entries`);
        for (const row of rows.iterate(sessionPrefix, prefixEnd, budget.remainingBytes, budget.remainingBytes)) {
            await budget.take(Number(row.bytes));
            if (typeof row.key !== "string" || !row.key.startsWith(sessionPrefix)) continue;
            const sessionId = row.key.slice(sessionPrefix.length);
            if (!/^[a-z]+-[a-z]+$/u.test(sessionId)) continue;
            let desktopId: unknown;
            try { desktopId = jsonObject(row.value, true).uuid; } catch { continue; }
            if (typeof desktopId !== "string" || !isDevinDesktopId(desktopId)) continue;
            const normalized = desktopId.toLowerCase();
            addIdentity(desktopIds, sessionId, normalized);
            addIdentity(sessionIds, normalized, sessionId);
        }
        for (const [sessionId, candidates] of desktopIds) {
            const desktopId = candidates.values().next().value!;
            const count = fileCounts.get(desktopId);
            if (candidates.size !== 1 || sessionIds.get(desktopId)?.size !== 1 || (count ?? 0) > 1) {
                mappings.ambiguous = true;
            } else if (count === 1) {
                mappings.byDesktopId.set(desktopId, sessionId);
                mappings.bySessionId.set(sessionId, desktopId);
            }
        }
        return mappings;
    });
}

function addIdentity(index: Map<string, Set<string>>, key: string, value: string): void {
    const identities = index.get(key) ?? new Set<string>();
    identities.add(value);
    index.set(key, identities);
}

export function mappedDesktopSummary(desktop: DevinConversationSummary, sessionId: string): DevinConversationSummary {
    return { ...desktop, aliases: [...desktop.aliases, sessionId], identityEvidence: "desktop-session-map" };
}

export function mappedCliSummary(cli: DevinConversationSummary, desktop: DevinConversationSummary): DevinConversationSummary {
    return { ...cli, uuid: cli.uuid ?? desktop.uuid, aliases: [...new Set([...cli.aliases, desktop.canonicalId])],
        desktopPaths: [...new Set([...cli.desktopPaths, ...desktop.desktopPaths])], identityEvidence: "desktop-session-map" };
}
