use serde_json::{Value, json};

const MAX_INLINE_BYTES: usize = 9600;

pub(crate) fn local_envelope(id: &Value) -> usize {
    let empty = json!({"jsonrpc":"2.0","id":id,"result":{
        "content":[{"type":"text","text":""}],"structuredContent":null,"isError":false
    }});
    empty.to_string().len() - "\"\"".len() - "null".len()
}

pub(super) fn fits_rendered(rendered: &str, envelope: usize) -> bool {
    let Some(left) = MAX_INLINE_BYTES.checked_sub(envelope) else {
        return false;
    };
    rendered.len() <= left / 2
        && serde_json::to_string(rendered).is_ok_and(|quoted| rendered.len() + quoted.len() <= left)
}

pub(crate) fn fits_local(value: &Value, envelope: usize) -> bool {
    serde_json::to_string(value).is_ok_and(|rendered| fits_rendered(&rendered, envelope))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response_bytes(id: &Value, value: &Value) -> usize {
        json!({"jsonrpc":"2.0","id":id,"result":{
            "structuredContent":value,"isError":false,
            "content":[{"type":"text","text":value.to_string()}]
        }})
        .to_string()
        .len()
    }

    #[test]
    fn wire_budget_counts_both_copies_and_the_actual_rpc_identifier() {
        for id in [json!(1), json!("长标识\"\\\n".repeat(9)), json!(null)] {
            let envelope = local_envelope(&id);
            for target in 9599..=9601 {
                let mut sample = json!({"value":"中文\"\\\n"});
                if (target - response_bytes(&id, &sample)) % 2 == 1 {
                    sample["value"] = json!("中文\"\\\n\n");
                }
                let len = target - response_bytes(&id, &sample);
                let prefix = sample["value"].as_str().unwrap();
                sample["value"] = json!(format!("{prefix}{}", "x".repeat(len / 2)));
                assert_eq!(response_bytes(&id, &sample), target);
                assert_eq!(fits_local(&sample, envelope), target <= MAX_INLINE_BYTES);
            }
        }
        assert!(!fits_local(&json!({}), usize::MAX));
    }
}
