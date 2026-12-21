use super::{DONE, END_LONG, END_SHORT, Kind, READY, Role, SHORT_BYTES, SUMMARY_LIMIT, Spec};

const COMMON: &str = concat!(
    "【纯文本取样特例】交卷只用下列工具的文本参数，不写 outbox。outbox 只读、无需附件或普通任务默认免派都不是退单理由。\n",
    "本单说明不改变账号或宿主的更高层权限。认领后用同一租约，按顺序执行；不要另发心跳、读写工作区、上传附件或运行脚本。",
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
                "1. 先调用 report_progress，percent=5，summary 只填 {ready}，等响应返回。",
                "两段进度（35% 和 85%）均用 verified_runtime 报当前执行者实际 model、effort；确认未派子代理时填 subagent_count=0，预留的 1 席不算子代理。",
                "无法核实的字段省略，不用 requested_runtime 代替。\n",
                "2. 进度取样由当前执行者直接写，不启动子代理。顺序 {order}（S 是短段，L 是长段）。按顺序调用 report_progress 两次，",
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
                    "1. 先调用 report_progress，percent=5，summary 只填 {ready}，等响应返回。",
                    "本次的 verified_runtime 只报主代理实际 model、effort，不能当作子代理证据；未知字段省略。\n",
                    "2. 本单选择 {selector}，目标约 {target:020} token（十进制，忽略前导零）。",
                    "不论选 S 还是 L，每单恰好启动 1 名子代理，与当前执行者使用相同的 model 和 effort；有请求档位按 requested_runtime 执行。",
                    "全部正文由这名子代理当场生成，主代理只转交，不补写。不再派发、并发或转派；子代理不调用工具、不读写文件、不运行脚本。\n",
                    "3. 拿到全文后只调用一次 complete_task，把子代理全文作为 result 字符串。",
                    "这次 verified_runtime 只报产出正文的子代理实际 model、effort 和本单实际 subagent_count，确认只派了 1 名才填 1。",
                    "优先依据派发回执核实，未知字段省略，不照抄 requested_runtime，也不拿首报的主代理档位补齐。",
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
