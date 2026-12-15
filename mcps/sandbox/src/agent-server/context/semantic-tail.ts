import type { ChunkDigest, CompactionCandidate, CompactionSnapshot, DigestText, SummaryBatch, SummaryNode } from './contracts.js';
import { derivedContextId, hashContext } from './config.js';
import { sealSummaryNode } from './view.js';
import { ContextFault } from './errors.js';
import { feedbackSourceNodeIds } from './feedback.js';
import { canonicalJson } from '../protocol.js';

export function semanticDigestText(digest: Pick<DigestText, 'body' | 'skeleton' | 'title' | 'reorganizedTail'>) {
    return { body: digest.body, skeleton: digest.skeleton, title: digest.title,
        ...(digest.reorganizedTail ? { reorganizedTail: digest.reorganizedTail } : {}) };
}

export function createSegmentBoundary(snapshot: CompactionSnapshot) {
    const toolRounds = new Set(snapshot.manifest.blocks.filter(block => block.blockId === 'result').map(block => block.roundId));
    const addressed = new Set(snapshot.historyFeedback?.entries.map(entry => entry.target.kind + ':' + entry.target.id));
    const frozen = new WeakMap<SummaryNode, boolean>();
    return (tail: SummaryNode | undefined, roundId: string) => {
        if (!tail || tail.roundIds.includes(roundId)) return false;
        if (!frozen.has(tail)) {
            const hasFeedback = tail.historyFeedback || tail.roundIds.some(id => addressed.has('round:' + id))
                || feedbackSourceNodeIds(tail).some(id => addressed.has('node:' + id));
            frozen.set(tail, tail.kind === 'fold' || Boolean(hasFeedback)
                || Buffer.byteLength(canonicalJson(semanticDigestText(tail))) >= 4096);
        }
        return frozen.get(tail) || toolRounds.has(roundId) && tail.sourceSpans.some(span => span.blockId === 'result');
    };
}

export function sealedPredecessor(tail: SummaryNode) {
    return { nodeId: tail.nodeId, hash: tail.hash, firstSeq: tail.firstSeq, lastSeq: tail.lastSeq,
        title: Array.from(tail.title).slice(0, 120).join('') };
}

export function replaySemanticChunks(nodes: SummaryNode[], chunks: ChunkDigest[], snapshot: CompactionSnapshot,
    reorganization?: CompactionCandidate['semanticTailReorganization'] | CompactionCandidate['semanticTailReorganizations'],
    reorganized?: ChunkDigest | ChunkDigest[]): SummaryNode[] {
    const events = Array.isArray(reorganization) ? reorganization : reorganization ? [reorganization] : [];
    const results = Array.isArray(reorganized) ? reorganized : reorganized ? [reorganized] : [];
    const applyReorganizations = (previous: SummaryNode[], afterChunkId: string | null) => {
        let current = previous;
        for (const event of events.filter(entry => entry.afterChunkId === afterChunkId)) {
            const result = results.find(entry => entry.chunkId === event.chunkId);
            if (!result) continue;
            const tail = current.at(-1);
            if (!tail || tail.nodeId !== event.nodeId || tail.hash !== event.hash || result.inputBodyHash !== event.inputBodyHash
                || result.sourceSpans.length || result.anchors.length || !result.complete) {
                throw new ContextFault('SOURCE_GAP', '末段重整结果与冻结节点或请求不一致');
            }
            const { hash: _hash, ...content } = tail;
            current = [...current.slice(0, -1), sealSummaryNode({ ...content, body: result.digest.body,
                skeleton: result.digest.skeleton, title: result.digest.title })];
        }
        return current;
    };
    let result = applyReorganizations([...nodes], null);
    for (const chunk of chunks) {
        result = applySemanticChunk(result, chunk, snapshot);
        result = applyReorganizations(result, chunk.chunkId);
    }
    return result;
}

export function semanticTailInput(nodes: SummaryNode[], roundId?: string) {
    const tail = nodes.at(-1);
    if (!tail) return null;
    return { nodeId: tail.nodeId, hash: tail.hash, firstSeq: tail.firstSeq, lastSeq: tail.lastSeq,
        roundIds: tail.roundIds, body: tail.body, skeleton: tail.skeleton, title: tail.title,
        sourceSpanCount: tail.sourceSpans.length, anchorCount: tail.anchors.length,
        retrieval: { nodeId: tail.nodeId, hash: tail.hash },
        continuesPreviousRequired: roundId !== undefined && tail.roundIds.includes(roundId) };
}

export function applySemanticChunk(nodes: SummaryNode[], chunk: ChunkDigest, snapshot: CompactionSnapshot): SummaryNode[] {
    const round = snapshot.manifest.rounds.find(entry => entry.roundId === chunk.roundId);
    if (!round) throw new ContextFault('SOURCE_GAP', '语义增量块缺少冻结完整轮来源');
    const tail = nodes.at(-1);
    const sameRound = tail?.roundIds.includes(chunk.roundId) === true;
    if (sameRound && chunk.digest.continuesPrevious === false) throw new ContextFault('SOURCE_GAP', '同一轮的亚轮摘要须接续已有末段');
    const continuing = tail !== undefined && (sameRound || chunk.digest.continuesPrevious === true);
    const prefix = tail && continuing ? nodes.slice(0, -1) : [...nodes];
    if (tail && !continuing && chunk.digest.reorganizedTail) {
        const { hash: _hash, ...content } = tail;
        const reorganized = chunk.digest.reorganizedTail;
        prefix[prefix.length - 1] = sealSummaryNode({ ...content, body: reorganized.body, skeleton: reorganized.skeleton, title: reorganized.title });
    }
    const unique = <Value>(values: Value[]) => [...new Map(values.map(value => [hashContext(value), value])).values()];
    const previous = continuing ? tail : undefined;
    const node = sealSummaryNode<SummaryBatch>({ kind: 'batch', nodeId: derivedContextId([snapshot.semanticCandidateId ?? snapshot.candidateId, chunk.chunkId, 'semantic']),
        firstSeq: previous?.firstSeq ?? round.firstSeq, lastSeq: round.lastSeq,
        roundIds: [...new Set([...(previous?.roundIds ?? []), round.roundId])],
        sourceSpans: unique([...(previous?.sourceSpans ?? []), ...chunk.sourceSpans]),
        chunkIds: [...(previous?.chunkIds ?? []), chunk.chunkId], parentBatchIds: previous ? [previous.nodeId] : snapshot.parentBatchIds,
        modelFingerprint: snapshot.effectiveModelFingerprint, body: chunk.digest.body, skeleton: chunk.digest.skeleton, title: chunk.digest.title,
        unresolved: structuredClone(previous?.unresolved ?? []),
        anchors: unique([...(previous?.anchors ?? []), ...chunk.anchors]),
        exchangeId: previous?.exchangeId ?? previous?.nodeId ?? derivedContextId(['exchange', snapshot.conversationId, snapshot.historyEpoch, round.roundId]),
        ...(previous ? { feedbackSourceNodeIds: feedbackSourceNodeIds(previous) } : {}) });
    return [...prefix, node];
}
