use serde_json::Value;

const REASONS: [(&str, &str); 3] = [
    (
        "SLOT_NOT_AVAILABLE",
        "派发前账号的网页位置暂不可用，首条消息确认未发送到模型。",
    ),
    (
        "DOM_VERIFICATION_FAILED",
        "未能核对网页选中的模式或模型，或未确认指定的思考等级，首条消息确认未发送到模型。",
    ),
    (
        "DISPATCH_ERROR",
        "执行器在派发时出错，首条消息确认未发送到模型。",
    ),
];

pub(crate) fn reason(input: &Value) -> Option<(&'static str, &'static str)> {
    let input = input.as_str()?;
    REASONS.into_iter().find(|(code, _)| *code == input)
}
