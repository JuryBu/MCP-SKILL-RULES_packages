import type { ProgressiveTaskPayload } from "../src/conversation-progressive-task-types.js";
import { executeHostProgressivePreparation, type HostProgressiveControl } from "../src/conversation-progressive-worker-hosts.js";

export async function runHostProgressivePhases(payload: ProgressiveTaskPayload, control: HostProgressiveControl): Promise<string> {
    const result = await executeHostProgressivePreparation({ ...payload, phase: "initial" }, control);
    if (!JSON.parse(result).continueFull) return result;
    return executeHostProgressivePreparation({ ...payload, phase: "full" }, control);
}
