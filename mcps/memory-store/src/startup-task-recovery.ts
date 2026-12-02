import { registerLazyBackgroundTaskRecoveryHandler } from "./background-recovery.js";

export function registerStartupTaskRecoveryHandlers(): void {
    const loadConversation = () => import("./tools/conversation.js");
    const loadRecord = () => import("./tools/record.js").then(module => module.ensureRecordRecoveryHandlersRegistered());

    for (const kind of ["conversation-deep-locate", "conversation-fetch", "conversation-batch-export"]) {
        registerLazyBackgroundTaskRecoveryHandler(kind, loadConversation);
    }
    for (const kind of ["record-update", "record-batch-update"]) {
        registerLazyBackgroundTaskRecoveryHandler(kind, loadRecord);
    }
    registerLazyBackgroundTaskRecoveryHandler("conversation-progressive", () => import("./conversation-progressive-task.js"));
    registerLazyBackgroundTaskRecoveryHandler("golden-extract", () => import("./tools/golden-extract.js"));
    registerLazyBackgroundTaskRecoveryHandler("stage-guard-check", () => import("./tools/stage-guard.js"));
}
