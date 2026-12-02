type ProviderStartupWork = () => Promise<void> | void;

export function createProviderControlReadinessBarrier() {
    let readiness: Promise<void> | undefined;
    return {
        start(work: ProviderStartupWork): Promise<void> {
            readiness ??= Promise.resolve().then(work);
            return readiness;
        },
        wait(): Promise<void> {
            return readiness ?? Promise.resolve();
        },
    };
}

export const providerControlReadinessBarrier = createProviderControlReadinessBarrier();

export function waitForProviderControlReadiness(): Promise<void> {
    return providerControlReadinessBarrier.wait();
}

export async function prepareProviderControlForStartup(dataRoot?: string): Promise<boolean> {
    const { initializeProviderControlStore, readProviderControlStore } = await import("./provider-control-store.js");
    const options = dataRoot === undefined ? {} : { dataRoot };
    const stored = await readProviderControlStore(options);
    if (stored.kind !== "repair-required") return false;
    if (stored.repair.reason === "first_install_required") {
        await initializeProviderControlStore({ ...options, initialization: "exclusive-install" });
        return true;
    }
    const { ProviderAdmissionRepairRequiredError } = await import("./provider-admission.js");
    throw new ProviderAdmissionRepairRequiredError(stored.repair.reason);
}
