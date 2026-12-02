import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  CLEANUP_PRIORITIES,
  registerCleanupHook,
  resetRuntimeRegistryForTest,
  runRegisteredCleanups,
} from '../src/runtime-registry.ts';

function loadIndexCleanup(runCleanupsImpl) {
  const source = fs.readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('let cleanupPromise:');
  const end = source.indexOf('process.on("SIGINT"', start);
  assert.ok(start > 0 && end > start);
  const code = ts.transpileModule(source.slice(start, end) + '\nexports.run = cleanup;', {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const attempts = [];
  const failures = [];
  const exports = {};
  const context = vm.createContext({
    exports,
    Promise,
    heartbeatTimer: {},
    clearInterval: () => attempts.push('heartbeat'),
    console: { error: value => failures.push(value) },
    runRegisteredCleanups: runCleanupsImpl,
  });
  new vm.Script(code).runInContext(context);
  return { run: exports.run, attempts, failures };
}

test('server cleanup attempts every registered owner in strict priority order even if some throw, and repeated calls share the same completion', async () => {
  resetRuntimeRegistryForTest();
  const order = [];
  // 故意乱序注册，验证按 CLEANUP_PRIORITIES 严格保序
  registerCleanupHook('browser', CLEANUP_PRIORITIES.browser, async () => { order.push('browser'); });
  registerCleanupHook('antigravity-cli', CLEANUP_PRIORITIES.antigravityCli, async () => {
    order.push('antigravity-cli');
    throw new Error('CLI fixture');
  });
  registerCleanupHook('sessions', CLEANUP_PRIORITIES.sessions, async () => {
    order.push('sessions');
    throw new Error('session fixture');
  });
  registerCleanupHook('human-browser', CLEANUP_PRIORITIES.humanBrowser, async () => { order.push('human-browser'); });
  registerCleanupHook('desktop', CLEANUP_PRIORITIES.desktop, async () => { order.push('desktop'); });
  registerCleanupHook('local-server', CLEANUP_PRIORITIES.localServer, () => { order.push('local-server'); });

  const { run, attempts, failures } = loadIndexCleanup(runRegisteredCleanups);
  try {
    const first = run();
    const second = run();
    assert.equal(first, second);
    await first;
    assert.deepEqual(attempts, ['heartbeat']);
    assert.deepEqual(order, ['local-server', 'sessions', 'desktop', 'human-browser', 'antigravity-cli', 'browser']);
    assert.ok(failures.some(message => /sessions.*session fixture/u.test(message)));
    assert.ok(failures.some(message => /antigravity-cli.*CLI fixture/u.test(message)));
  } finally {
    resetRuntimeRegistryForTest();
  }
});

test('idle server cleanup with zero registered modules succeeds without touching heavy owners', async () => {
  resetRuntimeRegistryForTest();
  const { run, attempts, failures } = loadIndexCleanup(runRegisteredCleanups);
  await run();
  assert.deepEqual(attempts, ['heartbeat']);
  assert.deepEqual(failures.filter(msg => /失败/.test(msg)), []);
});
