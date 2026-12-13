import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getWindowsJobRunnerPath } from '../../../src/windows-job-runner.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';
import { parseModelRules, readModelRuleDocument, ruleForTask } from '../../../src/agent-server/delegation/rules.ts';

async function withWorkspace(fn) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'sandbox-ergo-1210-'));
    try { return await fn(dir); }
    finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

function makeContext(workspace) {
    return {
        conversationId: randomUUID(),
        runId: randomUUID(),
        roots: [workspace],
        retention: { mode: 'temporary' },
        signal: new AbortController().signal,
    };
}

test('write_file allows omitting expectedVersion for brand-new files but strictly refuses overwriting existing files', async () => {
    await withWorkspace(async workspace => {
        const router = new ToolRouter();
        const context = makeContext(workspace);
        try {
            const target = path.join(workspace, 'created-direct.txt');
            const created = await router.execute('write_file', {
                path: target,
                content: 'hello-1210-中文\n',
            }, context);
            assert.equal(created.ok, true, JSON.stringify(created));
            assert.equal(await fs.readFile(target, 'utf8'), 'hello-1210-中文\n');

            // Re-calling without expectedVersion on an existing file MUST fail with VERSION_CONFLICT and never overwrite
            const conflict = await router.execute('write_file', {
                path: target,
                content: 'should-never-overwrite',
            }, context);
            assert.equal(conflict.ok, false);
            assert.equal(conflict.error?.code, 'VERSION_CONFLICT');
            assert.equal(await fs.readFile(target, 'utf8'), 'hello-1210-中文\n');

            // Reading version and updating with matching expectedVersion succeeds as before
            const read = await router.execute('read_file', { path: target }, context);
            assert.equal(read.ok, true);
            const updated = await router.execute('write_file', {
                path: target,
                content: 'updated-with-version\n',
                expectedVersion: read.data.expectedVersion,
            }, context);
            assert.equal(updated.ok, true, JSON.stringify(updated));
            assert.equal(await fs.readFile(target, 'utf8'), 'updated-with-version\n');
        } finally {
            await router.cleanup(context);
        }
    });
});

test('run_command supports 200 KiB UTF-8 stdin with complex quotes on Windows and exits cleanly when child ignores stdin', { skip: process.platform !== 'win32' }, async t => {
    const sourceHelper = fileURLToPath(new URL('../../../src/native/windows-job-runner.exe', import.meta.url));
    if (process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH === undefined && getWindowsJobRunnerPath() === sourceHelper) {
        process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH = await fs.realpath(fileURLToPath(new URL('../../../dist/native/windows-job-runner.exe', import.meta.url)));
        t.after(() => { delete process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH; });
    }
    await withWorkspace(async workspace => {
        const router = new ToolRouter();
        const context = makeContext(workspace);
        try {
            // 1. 200 KiB JS script over stdin containing Chinese, quotes, $vars, backticks
            const bigComment = '/* ' + '中文测试"\'$`\\'.repeat(10000) + ' */\n';
            const script = bigComment + 'const msg = "OK_200K_中文_\\"quotes\\"_$var_`bt`"; console.log(msg + ":" + ' + Buffer.byteLength(bigComment, 'utf8') + ');\n';
            const stdinBytes = Buffer.byteLength(script, 'utf8');
            assert.ok(stdinBytes > 160 * 1024 && stdinBytes < 262144, `unexpected script size ${stdinBytes}`);
            const res = await router.execute('run_command', {
                application: process.execPath,
                args: ['-'],
                cwd: workspace,
                stdin: script,
                timeoutMs: 12000,
                maxMemoryMB: 256,
                maxOutputBytes: 8192,
            }, context);
            assert.equal(res.ok, true, JSON.stringify(res));
            assert.equal(res.data.childExitCode, 0);
            assert.match(res.data.stdout, /OK_200K_中文_"quotes"_\$var_`bt`:/);

            // 2. Child exits immediately without reading large stdin -> must NOT deadlock or hang
            const earlyExit = await router.execute('run_command', {
                application: process.execPath,
                args: ['-e', 'process.exit(0)'],
                cwd: workspace,
                stdin: 'x'.repeat(180 * 1024),
                timeoutMs: 8000,
                maxMemoryMB: 256,
                maxOutputBytes: 4096,
            }, context);
            assert.equal(earlyExit.ok, true, JSON.stringify(earlyExit));
            assert.equal(earlyExit.data.childExitCode, 0);

            // 3. Exceeding 256 KiB returns clear validation error
            const tooBig = await router.execute('run_command', {
                application: process.execPath,
                args: ['-'],
                cwd: workspace,
                stdin: 'a'.repeat(262145),
                timeoutMs: 5000,
                maxMemoryMB: 256,
                maxOutputBytes: 4096,
            }, context);
            assert.equal(tooBig.ok, false);
        } finally {
            await router.cleanup(context);
        }
    });
});

test('delegation rules report actionable diagnostics for missing files, schema errors, relative paths, and unmatched taskKind', async () => {
    await withWorkspace(async workspace => {
        // 1. Missing relative file resolves against workspace baseDir
        await assert.rejects(
            () => readModelRuleDocument('rules/missing-rules.json', workspace),
            err => err.code === 'MODEL_RULES_INVALID'
                && err.details?.reason === 'file_not_found'
                && String(err.details?.resolvedPath ?? '').includes('missing-rules.json'),
        );

        // 2. Invalid JSON reports json_syntax_error immediately from readModelRuleDocument
        const badJson = path.join(workspace, 'bad.json');
        await fs.writeFile(badJson, '{ "rulesVersion": ', 'utf8');
        await assert.rejects(
            () => readModelRuleDocument('bad.json', workspace),
            err => err.code === 'MODEL_RULES_INVALID' && err.details?.reason === 'json_syntax_error' && Boolean(err.details?.expectedSchema),
        );

        // 3. Schema error lists missing/invalid fields + example skeleton
        const badSchema = path.join(workspace, 'bad-schema.json');
        await fs.writeFile(badSchema, JSON.stringify({ rulesVersion: 'sandbox-agent-model-rules/v1', entries: [{ taskKind: 'coder' }] }), 'utf8');
        await assert.rejects(
            () => readModelRuleDocument('bad-schema.json', workspace),
            err => err.code === 'MODEL_RULES_INVALID'
                && err.details?.reason === 'schema_validation_failed'
                && Array.isArray(err.details?.issues)
                && err.details.issues.length > 0
                && String(err.message).includes('entries.0.'),
        );

        // 4. Valid relative rules file parses and ruleForTask lists availableTaskKinds on miss
        const goodRules = path.join(workspace, 'good-rules.json');
        await fs.writeFile(goodRules, JSON.stringify({
            rulesVersion: 'sandbox-agent-model-rules/v1',
            entries: [{
                taskKind: 'code_review',
                profileId: 'prof-1',
                modelId: 'model-1',
                reasoningEffort: 'medium',
                requiredCapabilities: ['tools'],
                maxOutputTokens: 4096,
            }],
        }), 'utf8');
        const goodDoc = await readModelRuleDocument('good-rules.json', workspace);
        const parsed = parseModelRules(goodDoc, 'task');
        assert.throws(
            () => ruleForTask(parsed, 'unknown_kind'),
            err => err.code === 'MODEL_RULES_INVALID'
                && Array.isArray(err.details?.availableTaskKinds)
                && err.details.availableTaskKinds.includes('code_review'),
        );
    });
});
