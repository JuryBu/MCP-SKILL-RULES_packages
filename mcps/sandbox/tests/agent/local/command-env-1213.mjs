import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rmdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getWindowsJobRunnerPath } from '../../../src/windows-job-runner.ts';
import { ordinaryCommandEnvironment } from '../../../src/agent-server/tools/command-env.ts';
import { helperEnvironment } from '../../../src/agent-server/tools/native.ts';
import { ToolRouter } from '../../../src/agent-server/tools/router.ts';

const windows = { skip: process.platform !== 'win32' };

test('ordinary Windows PATH retains local installs but rejects workspace, protected, relative and junction entries', windows, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-command-path-'));
    const entries = [root];
    t.after(async () => {
        for (const entry of entries.reverse()) await rmdir(entry);
    });
    const install = path.join(root, 'user install');
    const workspace = path.join(root, 'workspace');
    const workspaceBin = path.join(workspace, 'bin');
    const protectedRoot = path.join(root, 'private');
    const workspaceAlias = path.join(root, 'workspace alias');
    const protectedAlias = path.join(root, 'private alias');
    for (const entry of [install, workspace, workspaceBin, protectedRoot]) {
        await mkdir(entry);
        entries.push(entry);
    }
    for (const [target, link] of [[workspaceBin, workspaceAlias], [protectedRoot, protectedAlias]]) {
        await symlink(target, link, 'junction');
        entries.push(link);
    }
    const strict = helperEnvironment();
    const environment = await ordinaryCommandEnvironment(workspace, { roots: [workspace], protectedPaths: [protectedRoot] },
        [workspaceBin, workspaceAlias, protectedAlias, protectedRoot, root, 'relative\\bin', '\\root-relative',
            'C:drive-relative', '', path.join(root, 'missing'), '"' + install + '"', install.toUpperCase()].join(';'));
    assert.deepEqual(environment.PATH.split(';'), [await realpath(strict.PATH), await realpath(install)]);
    assert.deepEqual(Object.keys(environment).sort(), [...Object.keys(strict), 'PATHEXT'].sort());
    assert.equal(strict.PATHEXT, undefined);
    assert.match(environment.PATHEXT, /(?:^|;)\.EXE(?:;|$)/);
});

test('Windows Job through run_command finds an installed Node and captures PowerShell native stdout, stderr and exit code', windows, async t => {
    const sourceHelper = fileURLToPath(new URL('../../../src/native/windows-job-runner.exe', import.meta.url));
    if (process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH === undefined && getWindowsJobRunnerPath() === sourceHelper) {
        process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH = await realpath(fileURLToPath(new URL('../../../dist/native/windows-job-runner.exe', import.meta.url)));
        t.after(() => { delete process.env.SANDBOX_WINDOWS_JOB_RUNNER_PATH; });
    }
    const workspace = await mkdtemp(path.join(tmpdir(), 'sandbox-command-job-env-'));
    t.after(() => rmdir(workspace));
    const router = new ToolRouter();
    const context = { conversationId: randomUUID(), runId: randomUUID(), roots: [workspace],
        retention: { mode: 'temporary' }, signal: new AbortController().signal };
    t.after(() => router.cleanup(context));
    const previousPath = process.env.PATH;
    const secretName = 'SANDBOX_COMMAND_ENV_TEST_SENTINEL';
    const previousSentinel = process.env[secretName];
    process.env.PATH = [path.dirname(process.execPath), previousPath].filter(Boolean).join(';');
    process.env[secretName] = 'synthetic-not-for-child';
    t.after(() => {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousSentinel === undefined) delete process.env[secretName];
        else process.env[secretName] = previousSentinel;
    });
    const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const application = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const executable = path.join(system, 'cmd.exe').replaceAll("'", "''");
    const nodeName = path.basename(process.execPath).replaceAll("'", "''");
    const script = [
        "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
        "$nodeCommand = Get-Command -Name '" + nodeName + "' -CommandType Application -TotalCount 1",
        "Write-Output ('dev-node=' + $nodeCommand.Source)",
        "if ([Environment]::GetEnvironmentVariable('" + secretName + "')) { exit 88 }",
        "$exe = '" + executable + "'",
        "& $exe /d /c 'echo env-stdout & echo env-stderr 1>&2 & exit /b 37'",
        'exit $LASTEXITCODE',
    ].join('; ');
    const options = { application, cwd: workspace, timeoutMs: 8000, maxMemoryMB: 256, maxOutputBytes: 8192 };
    const result = await router.execute('run_command', {
        ...options, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    }, context);
    assert.equal(result.ok, true, JSON.stringify(result));
    const lines = result.data.stdout.trim().split(/\r?\n/);
    assert.equal(lines[0].toLowerCase(), 'dev-node=' + (await realpath(process.execPath)).toLowerCase());
    assert.equal(lines[1], 'env-stdout');
    assert.equal(result.data.stderr.trim(), 'env-stderr');
    assert.equal(Buffer.from(result.data.stdoutBase64, 'base64').toString('utf8'), result.data.stdout);
    assert.equal(Buffer.from(result.data.stderrBase64, 'base64').toString('utf8'), result.data.stderr);
    assert.equal(result.data.childExitCode, 37);
    assert.equal(result.data.cleanupState, 'released');
    assert.equal(result.data.activeProcessesAtRelease, 0);

    const denied = await router.execute('run_command', { ...options, application: path.join(workspace, 'fixture.exe'), args: [] },
        { ...context, protectedPaths: [path.join(workspace, 'fixture.exe')] });
    assert.equal(denied.error?.code, 'TOOL_NOT_ALLOWED');
    assert.equal(denied.error?.details?.commandStarted, false);
    const approval = await router.execute('run_command', { ...options, cwd: path.dirname(workspace), args: [] },
        { ...context, stepId: randomUUID(), roundId: randomUUID(), callId: randomUUID() });
    assert.equal(approval.error?.code, 'APPROVAL_REQUIRED');
    assert.equal(approval.disposition, 'awaiting_approval');
    assert.ok(approval.approval);
    assert.equal(approval.data, undefined);
});
import { decodeCommandOutput } from '../../../src/agent-server/tools/command-output.js';

test('an incorrect explicit encoding keeps its failure but offers a separate readable Windows preview', () => {
    const original = Buffer.from('d6d0cec4b4edcef3', 'hex').toString('base64');
    const preview = decodeCommandOutput(original, 'utf8', 'win32');
    assert.equal(preview.status, 'unresolved');
    assert.equal(preview.encoding, 'utf8');
    assert.equal(preview.previewEncoding, 'gb18030');
    assert.match(preview.text, /候选预览.*\n中文错误$/);
    assert.equal(decodeCommandOutput(original, 'utf8', 'linux').previewEncoding, undefined);
    assert.equal(decodeCommandOutput('1g==', 'utf8', 'win32').previewEncoding, undefined);
});
