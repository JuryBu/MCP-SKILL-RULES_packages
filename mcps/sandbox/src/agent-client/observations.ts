import type { RpcResult } from '../agent-server/protocol.js';
import type {
    CompactTailEventsOptions,
    ObservedResultArtifact,
    RunCompactionProgress,
    RunObservation,
    RunProcessMetrics,
    RunStepMetricSample,
} from '../agent-server/rpc-observation.js';
import type {
    ExportFormat,
    ExportThoughtMode,
    ExportToolOutputMode,
    renderHistoryExport,
} from '../agent-server/rpc-history-export.js';

export type {
    CompactTailEventsOptions,
    ExportFormat,
    ExportThoughtMode,
    ExportToolOutputMode,
    ObservedResultArtifact,
    RunCompactionProgress,
    RunObservation,
    RunProcessMetrics,
    RunStepMetricSample,
};
export type ConversationExportPage = ReturnType<typeof renderHistoryExport>;

export interface RunObservationOptions {
    afterCursor?: string;
    limit?: number;
    maxBytes?: number;
    view?: 'full' | 'tail' | 'summary';
    maxPreviewChars?: number;
}

export interface ConversationExportOptions {
    cursor?: string;
    limit?: number;
    startRound?: number;
    endRound?: number;
    lastRounds?: number;
    direction?: 'forward' | 'backward';
    format?: ExportFormat;
    thoughtMode?: ExportThoughtMode;
    toolOutputMode?: ExportToolOutputMode;
    toolPreviewChars?: number;
    maxBytes?: number;
}

export interface ReadBatchRequest {
    method: string;
    params?: Record<string, unknown>;
}

export interface ReadBatchResult {
    results: { index: number; method: string | null; result: RpcResult }[];
    source: 'read_dispatch';
    observedAt: string;
}

export interface ConversationContextConfiguration extends Record<string, unknown> {
    modelSource?: 'conversation' | 'global' | 'current';
    profileId?: string;
    modelId?: string;
    reasoningEffort?: string | null;
    maxOutputTokens?: number;
    adjustmentHint?: string;
}

export interface ConversationContextSnapshot extends Record<string, unknown> {
    conversationId?: string;
    source?: 'closed_context_snapshot' | 'closed_conversation_metadata';
    observedAt?: string;
    snapshotCursor?: string;
    final?: boolean;
    partial?: boolean;
    readOnly?: boolean;
    configuration?: ConversationContextConfiguration | null;
}
