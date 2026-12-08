import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

type ToolBusinessErrorCategory = "invalid_input" | "not_ready";

export class ToolBusinessError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly nextStep: string,
        readonly category: ToolBusinessErrorCategory = "invalid_input",
    ) {
        super(message);
    }
}

export function toolBusinessFailure(
    error: ToolBusinessError,
    fields: Record<string, unknown> = {},
    details: string[] = [],
): CallToolResult {
    const { code, message, nextStep, category } = error;
    return {
        content: [{
            type: "text",
            text: [`**未完成：** ${message}`, "", `**下一步：** ${nextStep}`, ...details, "", `错误码：\`${code}\``].join("\n"),
        }],
        structuredContent: { ...fields, ok: false, code, error: { code, message, nextStep, category, retryable: false } },
    };
}

export function isToolFailure(result: CallToolResult): boolean {
    return result.isError === true || result.structuredContent?.ok === false;
}
