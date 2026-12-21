#[cfg(test)]
use super::Tokenizer;
use super::{DONE, END_LONG, END_SHORT, Kind, READY, Role, SHORT_BYTES, Spec};
use serde_json::Value;

const PREAMBLE: &str = concat!(
    "【纯文本取样特例】交卷只用下列工具的文本参数，不写 outbox。outbox 只读、无需附件或普通任务默认免派都不是退单理由。\n",
    "本单说明不改变账号或宿主的更高层权限。认领后用同一租约，按顺序执行；不要另发心跳、读写工作区、上传附件或运行脚本。",
);
const COMMON: &str = concat!(
    "正文请现场写成流畅的中文工程技术散文，可含少量必要英文术语。",
    "以具体系统、约束、操作和结果串起连贯推理，不同段落选不同的技术情境；",
    "不要复制、续写前一段，不要复读、套模板、机械枚举、输出固定序列或用标点和空白填长度。"
);
const LEGACY_COMMON: &str = concat!(
    "正文请现场写成信息丰富、彼此迥异的中英混合段落，讲不同具体人物、地点和事件，内容连贯；",
    "不要复制、续写前一段，不要复读、套模板、机械枚举、输出固定序列或用标点和空白填长度。"
);
const INVALID_SPEC: &str = "采样配置无效，不要执行采样工具调用。";

const RUNTIME: &str = concat!(
    "请求的 model、effort 以认领回包的 requested_runtime 为准，与实报分开，不复制到 verified_runtime。",
    "实报只填写平台回执中能独立核实的实际 model、effort，并在 verified_runtime 内填 verification_source=platform_receipt。",
    "明确看到实报与请求不同也如实填写；缺回执的字段省略，不猜测、不等补证，照常按时交卷。"
);

#[cfg(test)]
pub(crate) fn prompt(kind: &str, role: &str, order: &str, target: u64) -> String {
    let Some(spec) = Spec::parse(kind, role, order, target, Tokenizer::TokEstV2) else {
        return INVALID_SPEC.to_owned();
    };
    render(spec, order)
}

pub(crate) fn prompt_for_task(task: &Value) -> String {
    let Some(spec) = Spec::read(task) else {
        return INVALID_SPEC.to_owned();
    };
    render(spec, task["sample_order"].as_str().unwrap_or_default())
}

fn render(spec: Spec, order: &str) -> String {
    let legacy = spec.tokenizer_version.is_v1();
    let common = if legacy { LEGACY_COMMON } else { COMMON };
    let target = spec.target_tokens;
    match spec.sample_kind {
        Kind::DotProgressDiff => format!(
            concat!(
                "{preamble}{common}\n",
                "1. 先调用 report_progress，percent=5，summary 只填 {ready}，等响应返回。",
                "{progress_runtime}{receipt_rule}\n",
                "2. 进度取样由当前执行者直接写，不启动子代理。顺序 {order}（S 是短段，L 是长段）。按顺序调用 report_progress 两次，",
                "第一次 percent=35、第二次 percent=85，每次等响应返回。",
                "短段约 {short_len} UTF-8 字节，单独以 {end_short} 为最后一行；",
                "长段约 {target} UTF-8 字节，单独以 {end_long} 为最后一行。",
                "每次 summary 只放对应正文、换行和尾标，整条不得超过 {summary_limit} UTF-8 字节，",
                "不加引号、代码围栏、长度统计或解释。\n",
                "3. 两段都提交后调用 complete_task，result 只填 {done}，不提交附件。"
            ),
            preamble = PREAMBLE,
            common = common,
            progress_runtime = if legacy {
                concat!(
                    "两段进度（35% 和 85%）均用 verified_runtime 报当前执行者实际 model、effort；确认未派子代理时填 subagent_count=0，预留的 1 席不算子代理。",
                    "无法核实的字段省略，不用 requested_runtime 代替。"
                )
            } else {
                "两段进度（35% 和 85%）各自报告当前写作者的实报，不用 READY 作证。确认未派子代理时填 subagent_count=0，预留的 1 席不算子代理。"
            },
            receipt_rule = if legacy { "" } else { RUNTIME },
            ready = READY,
            order = order,
            short_len = SHORT_BYTES,
            target = target,
            end_short = END_SHORT,
            end_long = END_LONG,
            summary_limit = spec.summary_limit(),
            done = DONE,
        ),
        Kind::DotResultLong => {
            let selector = if spec.sample_role == Role::Short {
                'S'
            } else {
                'L'
            };
            format!(
                concat!(
                    "{preamble}{common}\n",
                    "1. 先调用 report_progress，percent=5，summary 只填 {ready}，等响应返回。",
                    "{ready_runtime}\n",
                    "2. 本单选择 {selector}，目标约 {target:020} token（十进制，忽略前导零）。",
                    "不论选 S 还是 L，每单恰好启动 1 名子代理，{dispatch}",
                    "全部正文由这名子代理当场生成，主代理只转交，不补写。不再派发、并发或转派；子代理不调用工具、不读写文件、不运行脚本。\n",
                    "3. 拿到全文后只调用一次 complete_task，把子代理全文作为 result 字符串。",
                    "这次 verified_runtime 只报产出正文的子代理实际 model、effort 和本单实际 subagent_count，确认只派了 1 名才填 1。",
                    "{receipt_rule}{terminal_runtime}",
                    "S 的最后一行只填 {end_short}，L 的最后一行只填 {end_long}，按本单选择一个。",
                    "不加引号、代码围栏、长度统计或解释，不分片、不发中间进度、不提交附件。"
                ),
                preamble = PREAMBLE,
                common = common,
                ready_runtime = if legacy {
                    "本次的 verified_runtime 只报主代理实际 model、effort，不能当作子代理证据；未知字段省略。"
                } else {
                    "READY 如有实报只报主代理的实际 model、effort，不能当作子代理证据；未知字段省略。"
                },
                dispatch = if legacy {
                    "与当前执行者使用相同的 model 和 effort；有请求档位按 requested_runtime 执行。"
                } else {
                    "按 requested_runtime 里的 model 和已指定的 effort 派发，不擅自改档。"
                },
                receipt_rule = if legacy { "" } else { RUNTIME },
                terminal_runtime = if legacy {
                    "优先依据派发回执核实，未知字段省略，不照抄 requested_runtime，也不拿首报的主代理档位补齐。"
                } else {
                    "不拿首报的主代理档位补齐。"
                },
                ready = READY,
                selector = selector,
                target = target,
                end_short = END_SHORT,
                end_long = END_LONG,
            )
        }
    }
}
