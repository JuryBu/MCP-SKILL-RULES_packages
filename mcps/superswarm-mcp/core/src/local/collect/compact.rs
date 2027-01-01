use super::{
    cancelled_release_reason, chars_prefix, gemini_parallelism, lease_remaining_sec,
    progress_percent, progress_preview,
    selection::{Entry, Snapshot},
    task_error,
};
use anyhow::{Result, bail};
use serde_json::{Value, json};

const COLUMNS: [&str; 13] = [
    "task_id",
    "name",
    "provider",
    "status",
    "internal_phase",
    "percent",
    "revision",
    "artifact_count",
    "idle_sec",
    "lease_remaining_sec",
    "progress_preview",
    "error_code",
    "slot_alias",
];
const ENUM_COLUMNS: [usize; 5] = [2, 3, 4, 11, 12];
const NAME_COLUMN: usize = 1;
const PREVIEW_COLUMN: usize = 10;
const MIN_NAME: usize = 8;
const MAX_NAME: usize = 28;
const MIN_PROGRESS: usize = 24;
const MAX_PROGRESS: usize = 48;

fn row(
    task: &Value,
    error: &Value,
    at: u64,
    dictionary: &mut Vec<String>,
) -> [Value; COLUMNS.len()] {
    let mut cells = [
        task["id"].clone(),
        Value::Null,
        task["provider"].clone(),
        task["status"].clone(),
        task["internal_phase"].clone(),
        progress_percent(task),
        task["revision"].clone(),
        json!(
            task["manifest"]
                .as_array()
                .map(|files| files.len() as u64)
                .or_else(|| task["artifact_count"].as_u64())
                .unwrap_or(0)
        ),
        json!(crate::lifecycle::idle_sec(task, at)),
        json!(lease_remaining_sec(task, at)),
        Value::Null,
        error["code"].clone(),
        task["slot_alias"].clone(),
    ];
    for column in ENUM_COLUMNS {
        if let Some(label) = cells[column].as_str() {
            let index = dictionary
                .iter()
                .position(|existing| existing == label)
                .unwrap_or_else(|| {
                    dictionary.push(label.to_owned());
                    dictionary.len() - 1
                });
            cells[column] = json!(index);
        }
    }
    cells
}

fn preview(value: Option<&str>, limit: usize) -> Value {
    json!(
        value
            .filter(|text| !text.is_empty())
            .map(|text| chars_prefix(text, limit))
    )
}

fn set_previews(output: &mut Value, previews: &[Option<&str>], column: usize, limit: usize) {
    for (index, value) in previews.iter().enumerate() {
        output["rows"][index][column] = preview(*value, limit);
    }
}

fn grow_previews(
    output: &mut Value,
    previews: &[Option<&str>],
    column: usize,
    mut min: usize,
    mut max: usize,
    envelope: usize,
) {
    while min < max {
        let middle = (min + max).div_ceil(2);
        set_previews(output, previews, column, middle);
        if crate::rpc::fits_local(output, envelope) {
            min = middle;
        } else {
            max = middle - 1;
        }
    }
    set_previews(output, previews, column, min);
}

pub(super) fn render(snapshot: &Snapshot, at: u64, envelope: usize) -> Result<(Value, usize)> {
    pack(
        snapshot.entries.len(),
        at,
        envelope,
        |consumed| {
            snapshot.entries[..consumed]
                .iter()
                .filter_map(Entry::hit)
                .map(|hit| &hit.task)
                .collect()
        },
        crate::lifecycle::SteerDelivery::compact,
        |output, consumed| {
            if let Some(group) = &snapshot.group {
                output["iteration_group_id"] = json!(group);
                output["best_artifact_id"] = snapshot.best["best_artifact_id"].clone();
            }
            snapshot.page_metadata(output, consumed);
        },
    )
}

pub(super) fn pack<'task>(
    total: usize,
    at: u64,
    envelope: usize,
    tasks_for_prefix: impl Fn(usize) -> Vec<&'task Value>,
    delivery_for_task: impl Fn(&Value) -> Value,
    page_metadata: impl Fn(&mut Value, usize),
) -> Result<(Value, usize)> {
    for consumed in (usize::from(total > 0)..=total).rev() {
        let tasks = tasks_for_prefix(consumed);
        let mut dictionary = Vec::new();
        let mut reason_codes = Vec::with_capacity(tasks.len());
        let rows = tasks
            .iter()
            .map(|task| {
                let error = task_error(task);
                reason_codes.push(error["reason_code"].clone());
                row(task, &error, at, &mut dictionary)
            })
            .collect::<Vec<_>>();
        let mut output = json!({
            "ok": true, "columns": COLUMNS, "rows": rows,
            "enum_columns": ENUM_COLUMNS, "dictionary": dictionary,
        });
        if reason_codes.iter().any(|code| !code.is_null()) {
            output["reason_codes"] = json!(reason_codes);
        }
        let steer_delivery = tasks
            .iter()
            .map(|task| delivery_for_task(task))
            .collect::<Vec<_>>();
        if steer_delivery.iter().any(|delivery| !delivery.is_null()) {
            output["steer_delivery"] = Value::Array(steer_delivery);
        }
        let parallelism = tasks
            .iter()
            .map(|task| gemini_parallelism(task))
            .collect::<Vec<_>>();
        if parallelism.iter().any(Option::is_some) {
            output["gemini_parallelism"] = json!(parallelism);
        }
        let release_reasons = tasks
            .iter()
            .map(|task| {
                cancelled_release_reason(task).map(|reason| chars_prefix(reason, MAX_PROGRESS))
            })
            .collect::<Vec<_>>();
        if release_reasons.iter().any(Option::is_some) {
            output["release_reason_preview"] = json!(release_reasons);
        }
        page_metadata(&mut output, consumed);
        let names = tasks
            .iter()
            .map(|task| task["name"].as_str())
            .collect::<Vec<_>>();
        let progress = tasks
            .iter()
            .map(|task| progress_preview(task, at))
            .collect::<Vec<_>>();
        set_previews(&mut output, &names, NAME_COLUMN, MIN_NAME);
        set_previews(&mut output, &progress, PREVIEW_COLUMN, MIN_PROGRESS);
        if crate::rpc::fits_local(&output, envelope) {
            grow_previews(
                &mut output,
                &names,
                NAME_COLUMN,
                MIN_NAME,
                MAX_NAME,
                envelope,
            );
            grow_previews(
                &mut output,
                &progress,
                PREVIEW_COLUMN,
                MIN_PROGRESS,
                MAX_PROGRESS,
                envelope,
            );
            return Ok((output, consumed));
        }
    }
    bail!("COLLECT_RECORD_TOO_LARGE 单项结果超出安全响应预算")
}
