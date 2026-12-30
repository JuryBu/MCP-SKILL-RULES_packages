import type { ConversationAttachment } from "./conversation-attachments.js";
import type { CorpusSource } from "./conversation-corpus-sources.js";
import type { ConversationRound } from "./trajectory.js";

export type CorpusMessageRole = "user" | "assistant" | "tool" | "subagent";

export type CodexInteractionView = "all" | "personal";

export type CodexInteractionOrigin = {
    kind: "personal" | "collaboration" | "event" | "unknown";
    evidence: "native-composer-pair" | "transport-envelope" | "native-non-user-content" | "bridge-origin-missing" | "missing";
};

export interface CodexPersonalCoverage {
    requested: number;
    matched: number;
    coveredUnknownRounds: number;
    inspectedRounds: number;
    inspectedRecords: number;
    readBytes: number;
    firstObservedOrdinal?: number;
    lastObservedOrdinal?: number;
    personalRows: number[];
    unknownRows: number[];
    historyStartReached: boolean;
    snapshotEndReached: boolean;
    openAtSnapshot: boolean;
    stopReason: "requested" | "history-start" | "scan-limit" | "ancestry-unverified";
    limit?: "bytes" | "records" | "record-size";
    earlierPage?: boolean;
    verificationBytes?: number;
    earlierStopReason?: string;
}

export interface CorpusVerifiedIdentity {
    authority: "devin-sqlite";
    source: "windsurf";
    canonicalId: string;
    aliases: string[];
    evidence: string;
    sourceRevision: string;
}

export interface CorpusSourcePosition {
    path?: string;
    startByte?: number;
    endByte?: number;
    ordinal?: number;
    messageId?: string;
}

export interface CorpusMessage {
    id: string;
    round: number;
    role: CorpusMessageRole;
    text: string;
    timestamp?: string;
    position: CorpusSourcePosition;
    sourceThreadId?: string;
    authorKind?: "user" | "assistant" | "subagent" | "tool";
    childRole?: "user" | "assistant";
    interactionOrigin?: CodexInteractionOrigin;
    interactionContext?: "personal" | "unknown" | "mixed" | "non-personal";
    interactionStep?: number;
    attachments?: Array<Omit<ConversationAttachment, "dataUrl">>;
    mediaAttachments?: string[];
    annotations?: Array<{ selectedText: string; comment: string }>;
}

export interface CorpusConversation {
    id: string;
    title: string;
    workspace: string;
    updatedAt?: string;
    rolloutPath?: string;
    archived?: boolean;
    source: CorpusSource;
    canonicalId?: string;
    aliases?: string[];
    sourceKind?: string;
    sourceWarnings?: string[];
    parentConversationId?: string;
    rootConversationId?: string;
    isChildThread?: boolean;
    agentRole?: string;
    agentNickname?: string;
}

export interface AntigravityAnchorLogProof {
    fileIdentityHash: string;
    capturedSize: number;
    capturedMtimeNs: string;
    capturedCtimeNs: string;
    headEnd: number;
    headSha256: string;
    boundaryStart: number;
    boundaryEnd: number;
    boundarySha256: string;
    prefixSha256?: string;
}

export interface AntigravityEarlierAnchor {
    version: 1;
    conversationId: string;
    beforeStep: number;
    endOffset: number;
    logCount: 1 | 2;
    primary: AntigravityAnchorLogProof;
    mirror?: AntigravityAnchorLogProof & { endOffset?: number };
}

export interface AntigravityLogConflict {
    kind: "step-rollback" | "step-gap" | "step-duplicate" | "broken-record" | "mirror-mismatch";
    olderStep?: number;
    newerStep?: number;
    expectedOlderStep?: number;
    contiguousTailStartStep?: number;
    contiguousTailEndStep?: number;
    contiguousTailRounds?: number;
    fullSourceWithinBudget: boolean;
    hasFullFallbackSource: boolean;
    unrecoveredEarlier: boolean;
}

export interface AntigravityLogWindow {
    capturedAt: string;
    startStep: number;
    endStep: number;
    rounds: number;
    tailBytes: number;
    logBytes: number;
    appended: boolean;
    openTailExcluded: boolean;
    paired: boolean;
    unmergedSources: Array<"db" | "pb">;
    hasEarlierSteps?: boolean;
    earlierAnchor?: AntigravityEarlierAnchor;
    earlierUnavailableReason?: "at_start" | "step_conflict" | "merged_full_snapshot" | "window_budget" | "missing_prefix";
    conflict?: AntigravityLogConflict;
}

export interface CorpusProjection {
    logWindow?: AntigravityLogWindow;
    conversation: CorpusConversation;
    revision: string;
    cacheGeneration?: string;
    messages: CorpusMessage[];
    complete: boolean;
    partial?: boolean;
    requestedRangeComplete?: boolean;
    warnings: string[];
    sourceBytes?: number;
    timings?: Record<string, number>;
    rounds?: ConversationRound[];
    roundNumbering?: "absolute" | "relative";
    totalRounds?: number;
    readableRangeVerified?: boolean;
    fullSourceComplete?: boolean;
    readableRange?: {
        kind: "relative";
        startRound: number;
        endRound: number;
        segments: Array<{ path: string; startOrdinal: number; endOrdinalExclusive: number; endByte: number; prefixSha256: string }>;
        missingHistoryBase?: { rolloutId: string; endOrdinalExclusive: number; endByte: number };
    };
}

export interface CorpusSearchExpression {
    term?: string;
    all?: CorpusSearchExpression[];
    any?: CorpusSearchExpression[];
    not?: CorpusSearchExpression;
}

export interface CorpusSearchRequest {
    dataChains?: CorpusSource[];
    sourceFailureMode?: "warn" | "fail";
    purpose?: "prepare";
    query?: string;
    allTerms?: string[];
    anyTerms?: string[];
    excludeTerms?: string[];
    expression?: CorpusSearchExpression;
    conversationIds?: string[];
    parentConversationId?: string;
    parentDataChain?: CorpusSource;
    threadMode?: "main" | "children" | "all";
    maxFiles?: number;
    maxBytes?: number;
    maxHits?: number;
    deadlineMs?: number;
    workspaces?: string[];
    workspaceMode?: "contains" | "exact" | "under" | "any" | "all";
    messageRoles?: CorpusMessageRole[];
    intersectionScope?: "conversation" | "round" | "message";
    sort?: "latest_match" | "activity" | "occurrences" | "messages";
    caseSensitive?: boolean;
    forceRefresh?: boolean;
}

export interface CorpusInventoryCheck {
    load: (isCancelled: () => boolean) => Promise<ReadonlyMap<string, string[]>>;
    matches: (inventory: ReadonlyMap<string, string[]>) => boolean | Promise<boolean>;
    publish?: () => Promise<void>;
    retainedBytes?: number;
    error: string;
}

export interface CorpusReadControl {
    inventorySession?: object;
    queueInventoryCheck?: (check: CorpusInventoryCheck) => void;
    allowPartialSource?: boolean;
    deadlineAt?: number;
    messageRoles?: CorpusMessageRole[];
    forceRefresh?: boolean;
    isCancelled?: () => boolean;
    onProgress?: (progress: { phase: string; bytes?: number; totalBytes?: number }) => void;
    onChunk?: (chunk: CorpusProjectionChunk) => void | Promise<void>;
}

export interface CorpusProjectionChunk {
    conversation: CorpusConversation;
    revision: string;
    messages: CorpusMessage[];
    warnings: string[];
    sourceBytes?: number;
    replaceFromRound?: number;
    verified?: boolean;
    rounds?: ConversationRound[];
    roundNumbering?: "absolute" | "relative";
}

export interface CorpusProvider {
    semanticVersion?: string;
    sourceStatuses?: () => CorpusSourceStatus[];
    list(request: CorpusSearchRequest, control: CorpusReadControl): Promise<CorpusConversation[]>;
    readCached?(conversation: CorpusConversation, control: CorpusReadControl): Promise<CorpusProjection | null>;
    read(conversation: CorpusConversation, control: CorpusReadControl): Promise<CorpusProjection>;
}

export interface CorpusSourceStatus {
    source: CorpusSource;
    status: "ok" | "partial" | "error";
    candidateCount: number;
    warnings: string[];
    error?: string;
}

export interface CorpusRoundReadRequest {
    messageRoles?: CorpusMessageRole[];
    startRound?: number;
    endRound?: number;
    lastRounds?: number;
    revision: string;
}

export type CorpusFastReadRequest = Omit<CorpusRoundReadRequest, "revision"> & {
    retryAntigravityWal?: true;
    earlierAnchor?: AntigravityEarlierAnchor;
};

export interface CorpusRangeProvider extends CorpusProvider {
    readRounds(conversation: CorpusConversation, request: CorpusRoundReadRequest, control?: CorpusReadControl): Promise<CorpusProjection>;
    readFast(conversation: CorpusConversation, request: CorpusFastReadRequest, control?: CorpusReadControl): Promise<CorpusProjection>;
}
