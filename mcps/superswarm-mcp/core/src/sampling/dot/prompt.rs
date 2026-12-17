use super::{DONE, END_LONG, END_SHORT, Kind, READY, Role, SHORT_BYTES, SUMMARY_LIMIT, Spec};

const COMMON: &str = concat!(
    "这是一份纯文本取样任务。按任务通知认领后，用同一租约完成下列步骤。",
    "首次报告进度时请在 verified_runtime 据实填写 model、effort 和 subagent_count，不能核实的字段省略，不要照抄请求值。",
    "这些步骤是本任务唯一允许的后续调用：不要心跳、写文件、上传附件、运行脚本、起子任务或转交给其他代理。",
    "正文请现场写成信息丰富、彼此迥异的中英混合段落，讲不同具体人物、地点和事件，内容连贯；",
    "不要复制、续写前一段，不要复读、套模板、机械枚举、输出固定序列或用标点和空白填长度。"
);

pub(crate) fn prompt(kind: &str, role: &str, order: &str, target: u64) -> String {
    let Some(spec) = Spec::parse(kind, role, order, target) else {
        return "采样配置无效，不要执行采样工具调用。".to_owned();
    };
    match spec.sample_kind {
        Kind::DotProgressDiff => format!(
            concat!(
                "{common}\n",
                "1. 先调用 report_progress，percent=5，summary 只填 {ready}，等响应返回。\n",
                "2. 顺序 {order}（S 是短段，L 是长段）。按顺序调用 report_progress 两次，",
                "第一次 percent=35、第二次 percent=85，每次等响应返回。",
                "短段约 {short_len} UTF-8 字节，单独以 {end_short} 为最后一行；",
                "长段约 {target} UTF-8 字节，单独以 {end_long} 为最后一行。",
                "每次 summary 只放对应正文、换行和尾标，整条不得超过 {summary_limit} UTF-8 字节，",
                "不加引号、代码围栏、长度统计或解释。\n",
                "3. 两段都提交后调用 complete_task，result 只填 {done}，不提交附件。"
            ),
            common = COMMON,
            ready = READY,
            order = order,
            short_len = SHORT_BYTES,
            target = target,
            end_short = END_SHORT,
            end_long = END_LONG,
            summary_limit = SUMMARY_LIMIT,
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
                    "{common}\n",
                    "1. 先调用 report_progress，percent=5，summary 只填 {ready}，等响应返回。\n",
                    "2. 本单选择 {selector}，目标约 {target:020} token（十进制，忽略前导零）。",
                    "紧接着只调用一次 complete_task，把全部正文作为 result 字符串；",
                    "S 的最后一行只填 {end_short}，L 的最后一行只填 {end_long}，按本单选择一个。",
                    "不加引号、代码围栏、长度统计或解释，不分片、不发中间进度、不提交附件。"
                ),
                common = COMMON,
                ready = READY,
                selector = selector,
                target = target,
                end_short = END_SHORT,
                end_long = END_LONG,
            )
        }
    }
}
