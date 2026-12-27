import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompressionChunks } from '../../../src/agent-server/context/compaction.ts';
import { canonicalJson } from '../../../src/agent-server/protocol.ts';
import { hashBytes } from '../../../src/agent-server/context/config.ts';
import { projectHistoryContent } from '../../../src/agent-server/context/sources.ts';
import { compressionRequestView } from '../../../src/agent-server/context/server-adapter.ts';
import { compactTailEvents } from '../../../src/agent-server/rpc-observation.ts';

const original = '已核对这一行的编号和范围，不能断定整个文件没有其它问题。\n'.repeat(40);
function record(index, opts = {}) {
    const { content = original, path = 'audit.mjs', offset = 0, version = 'v1', name = 'read_file', ok = true, round = 'r1' } = opts;
    const data = { content, path, offset, bytesRead: Buffer.byteLength(content), totalBytes: 10000, nextOffset: offset + Buffer.byteLength(content),
        exists: true, encoding: 'utf8', version: { versionToken: version, exists: true }, expectedVersion: version };
    const value = { kind:'tool', result: { name, callId: 'call-' + index, isError: !ok,
        result: { ok, data, disposition: ok ? 'completed' : 'rejected' } } };
    return { round, value };
}

async function arrange(inputs, options = {}) {
    const originals = new Map();
    const blocks = inputs.map(({round, value}, index) => {
        const itemId = 'item-' + index;
        const [part] = projectHistoryContent({itemId, contentId: itemId}, value);
        const {bytes, ...fields} = part;
        if (options.invalidEncoding) bytes[0] = 0xff;
        originals.set(itemId, bytes);
        return { ...fields, itemId, seq: index + 1, byteLength: bytes.length, roundId: round, sha256: hashBytes(bytes) };
    });
    const snapshot = { candidateId: 'selected', manifest: { rounds: [], blocks }, referenceBlocks: [],
        ...(options.legacy ? {} : { readLayout:'file-pages-v1' }),
        config: { policy: { chunkInputTokens: options.limit ?? 80000, hardThreshold:0.9, taskPlanManaged:false,
            readFrameBytes:options.frame ?? 32768, referenceTokens:0 }, rules:'keep facts and evidence',
            model: { contextWindow: 1000000, maxOutputTokens: 16384 } } };
    const sources = { async read({block,startByte,endByte}) { return originals.get(block.itemId).subarray(startByte,endByte); } };
    const chunks = [];
    for await (const chunk of createCompressionChunks({snapshot,sources,signal:new AbortController().signal})) {
        assert.equal(hashBytes(chunk.body),chunk.inputBodyHash);
        assert.equal(chunk.inputTokens,Buffer.byteLength(chunk.body));
        assert.ok(chunk.inputTokens <= snapshot.config.policy.chunkInputTokens);
        chunks.push(chunk);
    }
    const seen=new Map();
    for (const chunk of chunks) {
        const targets=JSON.parse(chunk.body).targets;
        const pages=new Map();
        for (const part of targets) {
            let text=part.text;
            const {itemId,blockId,startByte,endByte,sha256}=part.span;
            if (part.sameContentAs) {
                const prior=pages.get(part.sameContentAs.itemId);
                assert.equal(prior.span.blockId,part.sameContentAs.blockId);
                assert.ok(!prior.sameContentAs);
                const reply=JSON.parse(text);
                assert.equal('content' in reply.result.data,false);
                reply.result.data.content=JSON.parse(prior.text).result.data.content;
                text=canonicalJson(reply);
            }
            assert.equal(hashBytes(text),sha256);
            assert.equal(Buffer.byteLength(text),endByte-startByte);
            assert.equal(startByte,seen.get(itemId)??0);
            seen.set(itemId,endByte);
            if(blockId==='result')pages.set(itemId,part);
        }
    }
    for (const block of blocks) assert.equal(seen.get(block.itemId),block.byteLength);
    return chunks;
}

const parts = chunks => chunks.flatMap(chunk=>JSON.parse(chunk.body).targets);

test('an invalid complete file receipt is a source gap in both layouts',async()=>{
    for (const legacy of [false,true]) {
        await assert.rejects(arrange([record(0)],{legacy,invalidEncoding:true}),{code:'CONTEXT_SOURCE_GAP',name:'ContextFault'});
    }
});

test('regrouping progress preserves the covered count, interval and partial truncation',()=>{
    const events=Array.from({length:5},(_,index)=>({
        type:'run.progress',conversationId:'local',occurredAt:new Date(index).toISOString(),
        payload:{partial:{textDelta:'abcdefghij'}},
    }));
    const first=compactTailEvents(events.slice(0,3),{maxDeltaChars:16});
    const second=compactTailEvents(events.slice(3));
    const [merged]=compactTailEvents([...first,...second]);
    assert.equal(merged.payload.coalescedCount,5);
    assert.equal(merged.payload.firstOccurredAt,events[0].occurredAt);
    assert.equal(merged.payload.lastOccurredAt,events[4].occurredAt);
    assert.equal(merged.payload.partial.textTruncated,true);
    const mixed=compactTailEvents([merged,{...events[1],payload:{coalescedCount:-3}}]);
    assert.equal(mixed[0].payload.coalescedCount,6);
});

test('repeat of the same complete read preserves its own call, range, source span and retrievable content',async()=>{
    const batch = Array.from({length:12},(_,index)=>record(index));
    const prior=await arrange(batch,{legacy:true});
    const current=await arrange(batch);
    const targets=parts(current);
    assert.equal(parts(prior).filter(row=>row.sameContentAs).length,0);
    assert.equal(targets.filter(row=>row.sameContentAs).length,11);
    assert.deepEqual(targets.map(row=>JSON.parse(row.text).callId),batch.map(row=>row.value.result.callId));
    assert.ok(current[0].inputTokens<prior[0].inputTokens/2);
    const one=await arrange(batch.slice(0,1));
    const paired=await arrange(batch.slice(0,2),{limit:one[0].inputTokens+1100});
    assert.equal(paired.length,1);
    assert.equal(parts(paired)[1].sameContentAs.itemId,'item-0');
});

test('changed, unversioned, partial, failed or non-read records do not reuse a page',async()=>{
    const variants=[{}, {content:original+'!'}, {path:'other.mjs'}, {offset:1}, {version:'v2'}, {version:''}, {version:''},
        {ok:false}, {ok:false}, {name:'write_file'}, {name:'write_file'}, {name:'external.read_file'}, {name:'external.read_file'}, {round:'r2'}];
    const batch=variants.map((params,index)=>record(index,params));
    assert.equal(parts(await arrange(batch)).some(row=>row.sameContentAs),false);
    const small=await arrange([record(1),record(2)],{frame:1024,limit:3000});
    assert.ok(small.length>2);
    assert.equal(parts(small).some(row=>row.sameContentAs),false);
});

test('the evidence stays local to its chunk, and a later read still reports the actual version',async()=>{
    const batch=[record(0),record(1),record(2,{version:'new'}),record(3,{version:'new'}),record(4,{round:'r2'})];
    const runs=await arrange(batch);
    assert.deepEqual(parts(runs).map(row=>row.sameContentAs?.itemId),[undefined,'item-0',undefined,'item-2',undefined]);
    assert.equal(parts((await arrange(batch,{legacy:true}))).length,5);
    assert.deepEqual(await arrange(batch),runs);
    const view=compressionRequestView('compatible_chat',{reason:'hard',chunk:runs[0]});
    const raw=JSON.stringify(view);
    assert.match(raw,/sameContentAs/);
    assert.match(raw,/next concrete action/);
    assert.match(raw,/current file version/);
});

test('independent rounds can each reference their own first full page, never the other round',async()=>{
    const batch=[record(0),record(1),record(2,{round:'second'}),record(3,{round:'second'})];
    const actual=parts(await arrange(batch));
    assert.deepEqual(actual.map(part=>part.sameContentAs?.itemId),[undefined,'item-0',undefined,'item-2']);
});

test('brief handoffs scale to the source without enlarging a prior byte budget or dropping scope',()=>{
    const body=(size)=>JSON.stringify({targets:[{text:'测'.repeat(size)}],references:[{text:'extra'.repeat(850)}]});
    const inspect=(length,limit,reason='hard')=>{
        const view=compressionRequestView('compatible_chat',{reason,chunk:{body:body(length),digestByteLimit:limit}});
        return view.messages[0].content;
    };
    const short=inspect(645);
    assert.match(short,/at most 720 characters/);
    assert.match(short,/one third/);
    assert.match(short,/do not add duties/i);
    assert.match(short,/allowed scope.*actual action.*unverified/i);
    assert.match(short,/each affected object.*own result/i);
    assert.match(short,/pending status.*identifier/i);
    assert.match(short,/session settings.*source facts/i);
    assert.match(short,/unresolved.*empty array/i);
    assert.match(inspect(1333),/at most 1333 characters/);
    assert.match(inspect(645,1200),/at most 200 characters/);
    assert.match(inspect(6000),/at most 2400 characters/);
    assert.match(inspect(645,undefined,'fold'),/at most 2400 characters/);
    const merged=compressionRequestView('compatible_chat',{reason:'hard',chunk:{body:JSON.stringify({
        targets:[{text:'continuation'}],semanticTail:{body:'prior decisions'.repeat(300),continuesPreviousRequired:true}
    })}});
    assert.match(merged.messages[0].content,/at most 2400 characters/);
});

test('a short handoff must distinguish a replaced target from its short name and an observation from a cause',()=>{
    for(const protocol of ['compatible_chat','anthropic','gemini','openai_responses']){
        for (const reason of ['background','hard','fold']) {
            const view=compressionRequestView(protocol,{reason,chunk:{body:JSON.stringify({targets:[]})}});
            const instructions=view.system??view.systemInstruction?.parts?.[0]?.text??view.messages?.[0]?.content;
            assert.match(instructions,/skeleton.*complete sentences/);
            assert.match(instructions,/exact replacement path/);
            assert.match(instructions,/observer.*not infer/);
            assert.match(instructions,/preserve prohibitions as prohibitions/);
            assert.match(instructions,/not observed.*did not happen/);
            assert.match(instructions,/skeleton.*literal decision condition/);
            assert.match(instructions,/all joint prerequisites.*order/);
            assert.match(instructions,/changed field.*input.*derived result/);
            assert.match(instructions,/baseline.*retest.*corrected result/);
            assert.match(instructions,/both body and skeleton.*unresolved work/);
            assert.match(instructions,/unanswered request.*pending.*matching receipt/);
            assert.match(instructions,/successful write.*not validation.*future work/);
            assert.match(instructions,/missing test report does not prove a test never ran/);
            assert.match(instructions,/skeleton alone.*numerator.*event count/);
            assert.match(instructions,/chronological evidence trail.*per distinct stage/);
            assert.match(instructions,/ALL conditions.*prohibitions and next work/);
            assert.match(instructions,/"skeleton":"\.\.\.","body":"\.\.\."/);
            assert.match(instructions,/counted unit/);
            assert.match(instructions,/earlier and corrected/);
            assert.match(instructions,/missing.*invalid/);
        }
    }
});
