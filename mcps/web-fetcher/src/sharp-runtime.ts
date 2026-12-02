let sharpRuntime: Promise<typeof import("sharp")> | undefined;

export function getSharp(): Promise<typeof import("sharp")> {
    sharpRuntime ??= import("sharp").then(({ default: sharp }) => {
        sharp.cache({ memory: 8, files: 0, items: 8 });
        sharp.concurrency(1);
        return sharp;
    });
    return sharpRuntime;
}
