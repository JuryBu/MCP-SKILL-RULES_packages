import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertModelArguments } from '../../../src/agent-server/security/policy.ts';
import { RestrictedCommandRunner } from '../../../src/agent-server/tools/command-runner.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';
import { MODEL_FUNCTION_SCHEMAS } from '../../../src/agent-server/tools/schemas.ts';
import { hasWindowsJobRunner } from '../../../src/windows-job-runner.ts';

const windowsOnly = { skip: process.platform !== 'win32' };

test('the model sees the same lookup limits as the command runner', () => {
    const commandTool = MODEL_FUNCTION_SCHEMAS.find(tool => tool.name === 'run_command');
    for (const description of [commandTool.description, commandTool.parameters.properties.application.description]) {
        assert.match(description, /Windows.*PATH.*git.*python.*node.*\.exe/);
    }
    assert.equal(commandTool.parameters.properties.cwd.description, '完整绝对路径');
});

function binding(workspace, protectedRoot) {
    const runId = randomUUID();
    return { principalId: 'command-lookup-fixture', conversationId: randomUUID(), runId, rootRunId: runId,
        roundId: randomUUID(), actionId: randomUUID(), attemptId: randomUUID(), runEpoch: 1, policyRevision: 1,
        roots: [workspace], protectedPaths: [protectedRoot], retention: { mode: 'temporary' }, signal: new AbortController().signal };
}

function command(application, cwd, args = []) {
    return { application, cwd, args, timeoutMs: 8000, maxMemoryMB: 256, maxOutputBytes: 8192 };
}

function setEnvironment(testContext, name, value) {
    const previous = process.env[name];
    process.env[name] = value;
    testContext.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
    });
}

async function fixture(testContext) {
    if (!hasWindowsJobRunner() && process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH === undefined) {
        setEnvironment(testContext, 'SANDBOX_WINDOWS_JOB_RUNNER_PATH', await realpath(fileURLToPath(
            new URL('../../../dist/native/windows-job-runner.exe', import.meta.url))));
    }
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-command-lookup-'));
    testContext.after(() => rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    const protectedRoot = path.join(root, 'private');
    const trusted = path.join(root, 'isolated install');
    const cwd = path.join(workspace, '临时 cwd');
    await Promise.all([mkdir(cwd, { recursive: true }), mkdir(protectedRoot), mkdir(trusted)]);
    return { cwd, workspace, protectedRoot, trusted };
}

test('run_command resolves bare Node outside cwd and workspace and passes argv and stdin literally', windowsOnly, async testContext => {
    const { cwd, workspace, protectedRoot, trusted } = await fixture(testContext);
    const alias = path.join(trusted, 'workspace-alias');
    await symlink(cwd, alias, 'junction');
    for (const directory of [cwd, workspace, protectedRoot]) {
        await writeFile(path.join(directory, 'node.exe'), 'not an executable');
    }
    setEnvironment(testContext, 'PATH',
        [cwd, workspace, alias, protectedRoot, '.\\relative-bin', '"' + path.dirname(process.execPath) + '"'].join(';'));
    setEnvironment(testContext, 'B8B_TEST_SENTINEL', 'synthetic-parent-only');
    const router = new ToolRouter();
    const context = binding(workspace, protectedRoot);
    testContext.after(() => router.cleanup(context));
    const literal = '空 格 & "quote" %B8B_TEST_SENTINEL% |';
    const businessData = { owner: 'editorial', stepId: 'draft-1' };
    const stdin = 'const businessData = ' + JSON.stringify(businessData)
        + '; console.log(JSON.stringify({ exe: process.execPath, args: process.argv.slice(2), businessData, inherited: Boolean(process.env.B8B_TEST_SENTINEL) }));';
    const options = { ...command('node', cwd, ['-', literal]), stdin };
    const result = await router.execute('run_command', options, context);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.commandStarted, true);
    assert.equal(result.data.childExitCode, 0);
    assert.equal(result.data.terminalConfirmed, true);
    assert.equal(result.data.cleanupState, 'released');
    assert.equal(result.data.activeProcessesAtRelease, 0);
    const output = JSON.parse(result.data.stdout);
    assert.equal((await realpath(output.exe)).toLowerCase(), (await realpath(process.execPath)).toLowerCase());
    assert.deepEqual(output.args, [literal]);
    assert.deepEqual(output.businessData, businessData);
    assert.equal(output.inherited, false);

    const withExtension = await router.execute('run_command', command('NODE.EXE', cwd, ['--version']),
        { ...context, actionId: randomUUID(), attemptId: randomUUID() });
    assert.equal(withExtension.data?.childExitCode, 0, JSON.stringify(withExtension));
    assert.equal(withExtension.data?.stdout.trim(), process.version);

    process.env.PATH = '';
    const replay = await router.execute('run_command', options, { ...context, attemptId: randomUUID() });
    assert.equal(replay.data?.resourceId, result.data.resourceId);
    const explicit = await router.execute('run_command', command(process.execPath, cwd, ['--version']),
        { ...context, actionId: randomUUID(), attemptId: randomUUID() });
    assert.equal(explicit.data?.childExitCode, 0, JSON.stringify(explicit));
});

test('a bare name cannot find a cwd executable, a batch file, or a caller-supplied PATH', windowsOnly, async testContext => {
    const { cwd, workspace, protectedRoot, trusted } = await fixture(testContext);
    const filename = 'sandbox-b8b-' + randomUUID();
    await writeFile(path.join(cwd, filename + '.exe'), 'not an executable');
    await writeFile(path.join(trusted, filename + '.cmd'), '@echo off\r\necho fixture-not-to-run\r\n');
    const alias = path.join(trusted, 'private-alias');
    await symlink(protectedRoot, alias, 'junction');
    await writeFile(path.join(protectedRoot, filename + '.exe'), 'not an executable');
    setEnvironment(testContext, 'PATH', [cwd, '.\\relative-bin', alias, trusted].join(';'));
    const router = new ToolRouter();
    const context = binding(workspace, protectedRoot);
    testContext.after(() => router.cleanup(context));
    const result = await router.execute('run_command', command(filename, cwd), context);
    assert.equal(result.error?.code, 'COMMAND_START_FAILED', JSON.stringify(result));
    assert.equal(result.error?.details?.startErrorType, 'application_not_found');
    assert.equal(result.error?.details?.commandStarted, false);
    assert.equal(result.error?.details?.terminalConfirmed, true);
    assert.equal(result.error?.details?.cleanupState, 'released');
    assert.equal(result.error?.mayHaveStarted, false);
    for (const application of ['.\\node.exe', '..\\node.exe', '\\node.exe', 'node --version', 'node.cmd']) {
        const invalid = await router.execute('run_command', command(application, cwd), binding(workspace, protectedRoot));
        assert.equal(invalid.error?.code, 'INVALID_PARAMS', JSON.stringify(invalid));
    }
    const injected = await router.execute('run_command', { ...command('node', cwd), env: { PATH: cwd } }, binding(workspace, protectedRoot));
    assert.equal(injected.error?.code, 'INVALID_PARAMS', JSON.stringify(injected));
});

test('bare names still require approved cwd and writes and reject protected arguments', windowsOnly, async testContext => {
    const { cwd, workspace, protectedRoot, trusted } = await fixture(testContext);
    const runner = new RestrictedCommandRunner();
    await assert.rejects(runner.execute(command('node', trusted), binding(workspace, protectedRoot)), {
        code: 'APPROVAL_REQUIRED', details: { decision: 'needs_approval', paths: [trusted] },
    });
    const outsideWrite = path.join(trusted, 'outside.txt');
    await assert.rejects(runner.execute({ ...command('node', cwd), writeSet: [outsideWrite] }, binding(workspace, protectedRoot)), {
        code: 'APPROVAL_REQUIRED', details: { decision: 'needs_approval', paths: [outsideWrite] },
    });
    await assert.rejects(runner.execute(command('node', cwd, [path.join(protectedRoot, 'fixture.txt')]), binding(workspace, protectedRoot)),
        error => error.code === 'TOOL_NOT_ALLOWED' && error.details?.commandStarted === false
            && error.details?.pauseConversation === true && error.details?.stopAutomaticRetry === true);
});

test('an executable link in a PATH directory cannot select a workspace executable', windowsOnly, async testContext => {
    const { cwd, workspace, protectedRoot, trusted } = await fixture(testContext);
    const filename = 'sandbox-b8b-link-' + randomUUID();
    const target = path.join(cwd, filename + '.exe');
    await writeFile(target, 'not an executable');
    try { await symlink(target, path.join(trusted, filename + '.exe'), 'file'); }
    catch (error) {
        if (!['EPERM', 'EACCES'].includes(error?.code)) throw error;
        testContext.skip('Windows file symlinks require local privilege');
        return;
    }
    setEnvironment(testContext, 'PATH', trusted);
    const runner = new RestrictedCommandRunner();
    await assert.rejects(runner.execute(command(filename, cwd), binding(workspace, protectedRoot)), error =>
        error.code === 'COMMAND_START_FAILED' && error.details?.startErrorType === 'application_not_found'
        && error.details?.commandStarted === false && error.details?.cleanupState === 'released');
});

test('the reserved-field guard still rejects top-level and nested binding fields; opaque text remains data', () => {
    for (const key of ['owner', 'stepId', 'ownerId', 'credentialRef', 'authorization', 'apiKey', 'runId', 'writeRoots']) {
        for (const payload of [{ [key]: 'fixture' }, { data: { rows: [{ [key]: 'fixture' }] } }]) {
            assert.throws(() => assertModelArguments(payload), { code: 'TOOL_ARGUMENT_RESERVED', details: { field: key } });
        }
    }
    assert.doesNotThrow(() => assertModelArguments({ stdin: JSON.stringify({ owner: 'editorial', stepId: 'draft-1' }) }));
});
