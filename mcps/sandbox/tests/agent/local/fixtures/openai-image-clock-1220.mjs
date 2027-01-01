import { mock } from 'node:test';
import { isMainThread, Worker } from 'node:worker_threads';

export const evidenceTime = Date.parse('2027-01-02T03:40:00+08:00');

if (!isMainThread) mock.timers.enable({ apis: ['Date'], now: evidenceTime });

export class ImageLedgerWorker extends Worker {
    constructor(entry, options) {
        const storage = entry instanceof URL && /\/agent-server\/storage\/worker\.(?:ts|js)$/.test(entry.pathname);
        const imports = storage && entry.pathname.endsWith('.ts') ? ['--import', new URL('../storage-register.mjs', import.meta.url).href] : [];
        super(entry, storage ? { ...options, execArgv: [...(options?.execArgv ?? []), ...imports, '--import', import.meta.url] } : options);
    }
}
