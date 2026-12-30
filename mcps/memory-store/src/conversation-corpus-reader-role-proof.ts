import { createHash } from "node:crypto";
import { isExplicitSubagent } from "./codex-child-view.js";
import { codexHistoryPhysicalIdentity, readCodexStreamingSessionMeta, resolveCodexStreamingHistorySource, type CodexHistoryPhysicalIdentity, type CodexStreamingHistorySource, type CodexStreamingHistorySegment } from "./codex-history-source.js";
import { codexRegularFileStat, CodexHistorySourceMismatchError, throwIfCodexReadCancelled } from "./codex-history-integrity.js";
import type { CodexHistoryArchiveOptions } from "./codex-history-archive.js";
import type { CorpusConversation, CorpusMessageRole, CorpusProjection, CorpusReadControl } from "./conversation-corpus-types.js";

export interface CodexSearchBodySource {
    source: CodexStreamingHistorySource;
    metadata: Map<string, Record<string, unknown>>;
    recaptured: boolean;
}

export interface CodexRoleProofOptions {
    roots: string[];
    pathsByRolloutId?: Map<string, string[]>;
    archive?: CodexHistoryArchiveOptions;
    onBodySource?: (snapshot: CodexSearchBodySource) => void;
}

export interface CodexRoleProofSegment extends CodexStreamingHistorySegment {
    metadataSha256: string;
    replicaIdentities: Array<{ path: string; physical: CodexHistoryPhysicalIdentity; metadataSha256: string }>;
}

export interface CodexRoleExcludedProjection extends CorpusProjection {
    projectionKind: "requested-role-exclusion";
    sourceIdentities: Array<{ path: string; identity: string }>;
    roleExclusion: {
        version: "codex-role-exclusion/v1";
        requestedRoles: CorpusMessageRole[];
        sourceContentValidated: false;
        adoptedBoundaries: "declared-metadata";
        fullBodyCachePrepared: false;
        segments: CodexRoleProofSegment[];
    };
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
    return JSON.stringify(value) ?? "null";
}

const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");

export async function readRoleExcludedCodexProjection(
    conversation: CorpusConversation,
    control: CorpusReadControl,
    options: CodexRoleProofOptions,
): Promise<CodexRoleExcludedProjection | null> {
    const isCancelled = () => !!(control.isCancelled?.() || options.archive?.isCancelled?.());
    const checkCancelled = () => throwIfCodexReadCancelled(isCancelled);
    checkCancelled();
    const roles = [...new Set(control.messageRoles ?? ["user", "assistant"])].sort() as CorpusMessageRole[];
    if (!roles.length || roles.some(role => role !== "user" && role !== "assistant") || conversation.source !== "codex" || !conversation.rolloutPath) return null;
    const archive = { ...options.archive, isCancelled };
    const headerRetry = { used: false };
    const resolve = async () => {
        const metadata = new Map<string, Record<string, unknown>>();
        try {
            const source = await resolveCodexStreamingHistorySource(conversation.rolloutPath!, {
                roots: options.roots, pathsByRolloutId: options.pathsByRolloutId,
                archive, isCancelled, headerRetry, onSessionMeta: (path, payload) => metadata.set(path, payload),
            });
            return { source, metadata };
        } catch (error) {
            checkCancelled();
            if (error instanceof CodexHistorySourceMismatchError && error.message === "Codex history changed while reading its session header") {
                throw new CodexHistorySourceMismatchError("Codex role-proof source changed while reading metadata");
            }
            throw error;
        }
    };
    const discovered = await resolve();
    const { source } = discovered;
    checkCancelled();
    const leaf = source.segments.at(-1);
    if (!leaf || leaf.threadId.toLowerCase() !== conversation.id.toLowerCase()) throw new CodexHistorySourceMismatchError("Codex role-proof conversation identity mismatch");
    const sourceSnapshot = canonical(source);
    const segments: CodexRoleProofSegment[] = [];
    const sourceIdentities: CodexRoleExcludedProjection["sourceIdentities"] = [];
    const physicalIdentity = async (filePath: string): Promise<CodexHistoryPhysicalIdentity> => {
        checkCancelled();
        try { return codexHistoryPhysicalIdentity(await codexRegularFileStat(filePath)); }
        catch (error) {
            checkCancelled();
            if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CodexHistorySourceMismatchError("Codex role-proof source disappeared");
            throw error;
        }
    };
    let observedLeaf = leaf.physical;
    const observe = (filePath: string, expected: CodexHistoryPhysicalIdentity, current: CodexHistoryPhysicalIdentity) => {
        const before = filePath === leaf.path ? observedLeaf : expected;
        if (canonical(current) === canonical(before)) return;
        if (filePath !== leaf.path || leaf.replicas.length || !/\.jsonl$/iu.test(filePath)
            || /(?:^|[\\/])archived_sessions[\\/]/iu.test(filePath)
            || !before.ino || before.ino !== current.ino || before.dev !== current.dev
            || before.birthtimeMs !== current.birthtimeMs || current.size <= before.size) {
            throw new CodexHistorySourceMismatchError("Codex role-proof source changed after discovery");
        }
        observedLeaf = current;
    };
    let eligible = true;
    for (const segment of source.segments) {
        checkCancelled();
        if (segment.endOrdinalExclusive !== undefined && segment.endOrdinalExclusive < segment.startOrdinal) throw new CodexHistorySourceMismatchError("Codex role-proof adopted ordinal bounds are reversed");
        if (segment.endByte !== undefined && !/\.zst$/iu.test(segment.path) && segment.endByte > segment.physical.size) throw new CodexHistorySourceMismatchError("Codex role-proof adopted byte bounds exceed the source");
        const metadata = discovered.metadata.get(segment.path);
        if (!metadata) throw new CodexHistorySourceMismatchError("Codex role-proof session metadata unavailable");
        checkCancelled();
        const metadataSha256 = digest(metadata);
        eligible &&= isExplicitSubagent(metadata);
        const replicas: CodexRoleProofSegment["replicaIdentities"] = [];
        for (const replicaPath of segment.replicas) {
            const replicaBefore = await physicalIdentity(replicaPath);
            let replicaMetadata: Record<string, unknown>;
            try { replicaMetadata = await readCodexStreamingSessionMeta(replicaPath, archive); }
            catch (error) {
                checkCancelled();
                if (error instanceof CodexHistorySourceMismatchError && error.message === "Codex history changed while reading its session header") {
                    throw new CodexHistorySourceMismatchError("Codex role-proof replica changed while reading metadata");
                }
                throw error;
            }
            checkCancelled();
            if (digest(replicaMetadata) !== metadataSha256) throw new CodexHistorySourceMismatchError("Conflicting Codex role-proof replica metadata");
            if (canonical(await physicalIdentity(replicaPath)) !== canonical(replicaBefore)) throw new CodexHistorySourceMismatchError("Codex role-proof replica changed while reading metadata");
            eligible &&= isExplicitSubagent(replicaMetadata);
            replicas.push({ path: replicaPath, physical: replicaBefore, metadataSha256 });
            sourceIdentities.push({ path: replicaPath, identity: canonical(replicaBefore) });
        }
        control.onProgress?.({ phase: "role-proof-headers" });
        checkCancelled();
        observe(segment.path, segment.physical, await physicalIdentity(segment.path));
        sourceIdentities.push({ path: segment.path, identity: canonical(segment.physical) });
        segments.push({ ...segment, replicas: [...segment.replicas], physical: { ...segment.physical }, metadataSha256, replicaIdentities: replicas });
    }
    const confirmed = await resolve();
    checkCancelled();
    const latest = confirmed.source.segments.at(-1);
    if (!latest || canonical({ ...confirmed.source, segments: [
        ...confirmed.source.segments.slice(0, -1), { ...latest, physical: leaf.physical },
    ] }) !== sourceSnapshot) throw new CodexHistorySourceMismatchError("Codex role-proof source chain changed while proving roles");
    observe(leaf.path, leaf.physical, latest.physical);
    for (const segment of segments) {
        observe(segment.path, segment.physical, await physicalIdentity(segment.path));
        for (const replica of segment.replicaIdentities) {
            if (canonical(await physicalIdentity(replica.path)) !== canonical(replica.physical)) throw new CodexHistorySourceMismatchError("Codex role-proof replica changed before completion");
        }
    }
    checkCancelled();
    const recaptured = observedLeaf !== leaf.physical || headerRetry.used;
    if (!eligible) {
        options.onBodySource?.({ ...confirmed, recaptured });
        return null;
    }
    if (recaptured) throw new CodexHistorySourceMismatchError("Codex role-proof source chain changed while proving roles");
    sourceIdentities.sort((left, right) => left.path.localeCompare(right.path));
    const roleExclusion: CodexRoleExcludedProjection["roleExclusion"] = {
        version: "codex-role-exclusion/v1", requestedRoles: roles, sourceContentValidated: false,
        adoptedBoundaries: "declared-metadata", fullBodyCachePrepared: false, segments,
    };
    return {
        conversation, revision: `role-excluded:${digest({ conversationId: conversation.id, roleExclusion, sourceIdentities })}`,
        projectionKind: "requested-role-exclusion", roleExclusion, sourceIdentities,
        messages: [], complete: true,
        warnings: ["requested_roles_excluded_by_all_source_headers", "source_content_not_validated", "adopted_boundaries_metadata_only", "full_body_cache_not_prepared", "metadata_read_bytes_not_counted", ...(segments.some(segment => segment.replicas.length) ? ["replica_bodies_not_compared"] : [])],
    };
}
