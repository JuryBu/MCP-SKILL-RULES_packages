use super::{CacheRef, excerpt, result_bytes, task};
use crate::{App, ident, sha};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

fn cursor(id: &str, digest: &str, offset: usize) -> String {
    let tag = sha(format!("result.v1:{id}:{digest}:{offset}"));
    format!("{offset}:{tag}")
}

pub(super) fn preview(row: &mut Value, reference: &CacheRef, text: &str, tail: bool) {
    row["result"] = json!(text);
    row["result_ref"] = reference.view();
    row["result_truncated"] = json!(text.len() < reference.length);
    row["result_preview"] = json!(if tail { "tail" } else { "head" });
    let id = &row["task_id"];
    row["result_read"] = json!({
        "task_ids": [id],
        "result_cursor": cursor(id.as_str().unwrap_or_default(), &reference.digest, 0),
    });
}

pub(super) fn read(app: &App, args: &Value, envelope: usize) -> Result<Value> {
    let invalid = "INVALID_ARGUMENT result_cursor";
    let ids = args["task_ids"].as_array().context(invalid)?;
    ensure!(
        ids.len() == 1 && args.as_object().is_some_and(|fields| fields.len() == 2),
        "{invalid}"
    );
    let id = ids[0].as_str().filter(|id| ident(id)).context(invalid)?;
    let token = args["result_cursor"]
        .as_str()
        .filter(|value| value.len() <= 85)
        .context(invalid)?;
    let (start, _) = token.split_once(':').context(invalid)?;
    let offset = start.parse::<usize>().ok().context(invalid)?;
    let record = app.read(|tx| task(tx, id))?;
    let body = result_bytes(&record)?.context("RESULT_CHANGED")?;
    let digest = sha(&body);
    ensure!(
        record["id"] == id && token == cursor(id, &digest, offset),
        "RESULT_CHANGED"
    );
    ensure!(
        (offset == 0 || offset < body.len()) && body.is_char_boundary(offset),
        "{invalid}"
    );
    let remaining = &body[offset..];
    let render = |limit: usize| {
        let segment = excerpt(remaining, limit, false);
        let end = offset + segment.len();
        let next = (end < body.len()).then(|| cursor(id, &digest, end));
        json!({
            "ok": true, "task_id": id, "sha256": digest, "bytes": body.len(),
            "offset": offset, "result": segment, "next_result_cursor": next,
        })
    };
    let mut high = remaining.len().min(4_800);
    let first = render(high);
    if crate::rpc::fits_local(&first, envelope) {
        return Ok(first);
    }
    let mut low = 0;
    while low < high {
        let middle = (low + high).div_ceil(2);
        if crate::rpc::fits_local(&render(middle), envelope) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    let page = render(low);
    ensure!(
        page["result"].as_str().is_some_and(|text| !text.is_empty()),
        "COLLECT_RECORD_TOO_LARGE"
    );
    Ok(page)
}
