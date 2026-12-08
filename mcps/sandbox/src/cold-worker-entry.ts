import { coldWorkerMode } from "./cold-worker-mode.js";

if (!coldWorkerMode) {
    throw new Error("The Sandbox cold worker requires its private parent transport.");
}

await import("./index.js");
