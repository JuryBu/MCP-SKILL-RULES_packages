import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const options = process.argv.slice(2);
const probe = options.includes('--read-only');
const stableIdIndex = options.indexOf('--client-id');
const clientId = stableIdIndex === -1 ? `ephemeral-${randomUUID()}` : options[stableIdIndex + 1];
const input = createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const methods = [];
let active = 0;

input.on('line', raw => {
    const { id, method, params } = JSON.parse(raw);
    methods.push(method);
    if (method === 'initialize') {
        reply(id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-aerodesk', version: '1' } });
    } else if (method === 'tools/list') {
        if (params.cursor === 'hold-probe') return;
        if (!probe) process.exitCode = 3;
        if (params.cursor === 'page-two') {
            reply(id, { tools: [{ name: 'fake_second', inputSchema: { type: 'object' } }] });
        } else {
            reply(id, { tools: [{ name: 'fake_first', inputSchema: { type: 'object', properties: {} } }], nextCursor: 'page-two' });
        }
    } else if (method === 'tools/call') {
        if (probe) { process.exitCode = 4; return; }
        const args = params.arguments;
        const parallel = ++active;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/fake-received', params: { id } }) + '\n');
        if (args.mode === 'hold') return;
        if (args.mode === 'drop') {
            process.stdout.end('{"jsonrpc":"2.0","id":' + id, () => process.exit(0));
            return;
        }
        if (args.mode === 'rpc-error') {
            active--;
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'fake RPC failure' } }) + '\n');
            return;
        }
        const result = {
            isError: Boolean(args.takeover),
            content: [{ type: 'text', text: '假回执' }, { type: 'image', mimeType: 'image/png', data: 'ZmFrZQ==' }],
            structuredContent: {
                clientId, parallel, name: params.name, status: args.takeover ? 'user_control' : 'confirmed',
                operation_id: args.operation_id, args, methods: [...methods],
                copied_to_clipboard: args.copy_to_clipboard === true && !probe,
            },
            custom: { untouched: true },
        };
        setTimeout(() => {
            active--;
            if (args.mode !== 'fragment') { reply(id, result); return; }
            reply(id + 900, { mismatched: true });
            const encoded = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
            const split = encoded.indexOf(Buffer.from('假')) + 1;
            process.stdout.write(encoded.subarray(0, split), () => {
                setImmediate(() => process.stdout.write(encoded.subarray(split)));
            });
        }, args.delayMs ?? 0);
    }
});
