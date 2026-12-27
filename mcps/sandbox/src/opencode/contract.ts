import path from "node:path";
import { z } from "zod";

export function localAbsolutePath(value: string): boolean {
    return process.platform === "win32" ? /^[A-Za-z]:[/\\]/u.test(value) : path.isAbsolute(value) && !value.startsWith("//");
}

export const openCodeDescription = "通过本机 OpenCode 运行独立任务。不借用手动窗口，不在消息中提交密钥。新任务明确选 model 和 cwd；mode 默认 read，获准修改项目才用 workspace。建议发起前指定唯一 requestId。查询或取消使用原 ownerId 和 taskId；未拿到 taskId 可改用原 requestId。结果不明先用 status，不能用 run 查单。续聊传已结束任务的 sessionId。";
export const openCodeShape = {
    action: z.enum(["run", "status", "cancel"]).optional().describe("发起、查看或取消，默认 run。"),
    ownerId: z.string().trim().min(1).max(256).describe("本机协作的归属标识，不是身份认证。创建、查看、续聊和取消均用原对话的稳定值。"),
    cwd: z.string().min(1).max(32767).optional().describe("工作目录绝对路径。只选可给所选模型读取的项目。"),
    model: z.string().min(1).max(280).optional().describe("安装版 OpenCode 可用的 provider/model 或 provider/model#variant，绝不静默换模型。"),
    prompt: z.string().min(1).max(262144).optional().describe("本次要求，作为输入数据发送；无需自行拼命令。"),
    mode: z.enum(["read", "workspace"]).optional().describe("默认 read；workspace 允许编辑工作区文件。两者均不自动同意运行任意命令。"),
    sessionId: z.string().min(1).max(200).optional().describe("续聊本工具在同一 ownerId 和目录下建立的会话。"),
    requestId: z.string().trim().min(1).max(160).optional().describe("新提问用唯一值。没拿到任务编号时，可用原值查 status 或 cancel，不用 run 重发。"),
    taskId: z.string().min(1).max(180).optional().describe("查询或取消用回执中的任务编号，与 requestId 二选一。"),
    responseOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe("只用于 status。长回复用上一页给出的 nextResponseOffset 继续读取，不会再次提问。"),
    standalone: z.boolean().optional().describe("明确要求使用独立单次进程，结束后回收。"),
    background: z.boolean().optional().describe("默认后台执行。false 时短等首份结果，未结束仍可继续查询。"),
    waitSeconds: z.number().int().min(0).max(45).optional().describe("单次等待 0 到 45 秒，等候结束不取消任务。"),
};

const schema = z.object(openCodeShape).strict();
export type OpenCodeInput = z.infer<typeof schema>;
export type RunInput = OpenCodeInput & { action: "run"; cwd: string; prompt: string; mode: "read" | "workspace" };
export type TaskInput = Pick<OpenCodeInput, "ownerId" | "waitSeconds" | "responseOffset"> & { action: "status" | "cancel" }
    & ({ taskId: string; requestId?: never } | { taskId?: never; requestId: string });
export type OpenCodeCommand = RunInput | TaskInput;

export class OpenCodeFault extends Error {
    constructor(readonly code: string, message: string, readonly hint: string, readonly retryable = false) {
        super(message);
    }
}

function invalid(message: string): never {
    throw new OpenCodeFault("INVALID_PARAMS", message, "检查本次参数；这条要求没有提交给模型。");
}

export function parseCommand(value: unknown): OpenCodeCommand {
    const parsed = schema.safeParse(value);
    if (!parsed.success) invalid("请核对 OpenCode 参数：" + (parsed.error.issues[0]?.path.join(".") || "请求格式"));
    const input = parsed.data;
    const action = input.action ?? "run";
    if (input.ownerId === "global" || /[\x00-\x1f\x7f]/u.test(input.ownerId)) invalid("请使用当前对话的稳定 ownerId。");
    if (input.responseOffset !== undefined && action !== "status") invalid("只有 status 可以翻页，请沿用上一页的 nextResponseOffset。");
    if (input.requestId && /[\x00-\x1f\x7f]/u.test(input.requestId)) invalid("requestId 中不能含控制字符。");
    if (action !== "run") {
        if (Object.keys(input).some(key => !["taskId", "requestId", "action", "ownerId", "waitSeconds", "responseOffset"].includes(key))) invalid("查询或取消只传 action、ownerId 和原编号，可选 waitSeconds；翻页时加 responseOffset。");
        const args = { ownerId: input.ownerId, waitSeconds: input.waitSeconds, responseOffset: input.responseOffset };
        if (input.taskId && !input.requestId && /^oc-[a-f\d-]{36}$/u.test(input.taskId)) return { ...args, action, taskId: input.taskId };
        if (input.requestId && !input.taskId) return { ...args, action, requestId: input.requestId };
        invalid("查询或取消请提供原 taskId 或发起时的 requestId，二选一。");
    }
    if (input.taskId !== undefined) invalid("新提问请不要填 taskId；续聊填 sessionId，查询用 action=status。");
    if (!input.cwd?.trim() || /[\x00-\x1f]/u.test(input.cwd)) invalid("需要工作目录 cwd。");
    if (!input.prompt?.trim() || input.prompt.includes("\0")) invalid("提问内容为空或含无效字符。");
    if (input.sessionId && !/^ses_[A-Za-z0-9_-]+$/u.test(input.sessionId)) invalid("请填写原回执的 sessionId。");
    if (!input.sessionId && !input.model) invalid("新会话需要指定模型 model，格式为 provider/model 或 provider/model#variant。");
    if (input.model && !/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.:+/-]*(?:#[\w.-]+)?$/u.test(input.model)) invalid("模型应写为 provider/model 或 provider/model#variant。");
    return { ...input, action, prompt: input.prompt, cwd: input.cwd, mode: input.mode ?? "read" };
}
