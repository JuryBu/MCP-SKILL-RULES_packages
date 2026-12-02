import assert from 'node:assert/strict';
import { test } from 'node:test';

test('completed background results stay available through their TTL and expire without another task', async (context) => {
    const originalTtl = process.env.WEB_FETCHER_BACKGROUND_TASK_TTL;
    process.env.WEB_FETCHER_BACKGROUND_TASK_TTL = '100';
    context.after(() => {
        if (originalTtl === undefined) delete process.env.WEB_FETCHER_BACKGROUND_TASK_TTL;
        else process.env.WEB_FETCHER_BACKGROUND_TASK_TTL = originalTtl;
    });
    const { startBackgroundTask, waitForBackgroundTask } = await import('../src/background-tasks.ts');
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const task = startBackgroundTask('retention-test', async () => 'fixture result', { ownerId: 'retention-test' });
    await new Promise(resolve => setImmediate(resolve));
    context.mock.timers.tick(100);
    const retained = await waitForBackgroundTask(task.id, 1, 'retention-test');
    assert.equal(retained?.status, 'done');
    assert.equal(retained?.result, 'fixture result');
    context.mock.timers.tick(1);
    assert.equal(await waitForBackgroundTask(task.id, 1, 'retention-test'), null);
});
