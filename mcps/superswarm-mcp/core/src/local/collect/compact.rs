use super::{
    DEFAULT_BYTES, Snapshot, excerpt, lease_remaining_sec, progress_percent, progress_summary,
    size, task_error,
};
use anyhow::{Result, bail};
use serde_json::{Value, json};

const COLUMNS: [&str; 12] = [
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
];
const ENUM_COLUMNS: [usize; 4] = [2, 3, 4, 11];
const NAME_COLUMN: usize = 1;
const PREVIEW_COLUMN: usize = 10;
const NAME_BYTES: usize = 48;
const PREVIEW_BYTES: usize = 48;
const MCP_WIRE_BYTES: usize = 4 * 1024;
const RPC_ENVELOPE_BYTES: usize = 192;

fn fits(output: &Value) -> bool {
    let body = output.to_string();
    let body_bytes = body.len();
    body_bytes <= DEFAULT_BYTES
        && body_bytes
            .saturating_add(size(&Value::String(body)))
            .saturating_add(RPC_ENVELOPE_BYTES)
            < MCP_WIRE_BYTES
}

fn row(task: &Value, at: u64, dictionary: &mut Vec<String>) -> [Value; COLUMNS.len()] {
    let mut cells = [
        task["id"].clone(),
        Value::Null,
        task["provider"].clone(),
        task["status"].clone(),
        task["internal_phase"].clone(),
        progress_percent(task),
        task["revision"].clone(),
        json!(task["manifest"].as_array().map_or(0, Vec::len)),
        json!(crate::lifecycle::idle_sec(task, at)),
        json!(lease_remaining_sec(task, at)),
        Value::Null,
        task_error(task)["code"].clone(),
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
            .map(|text| excerpt(text, limit, false))
            .filter(|text| !text.is_empty())
    )
}

fn fill_previews(output: &mut Value, tasks: &[(Value, Value)], budget: usize) {
    for (index, (task, _)) in tasks.iter().enumerate() {
        output["rows"][index][NAME_COLUMN] = preview(task["name"].as_str(), budget.min(NAME_BYTES));
        output["rows"][index][PREVIEW_COLUMN] =
            preview(progress_summary(task), (budget / 2).min(PREVIEW_BYTES));
    }
}

fn pack_previews(output: &mut Value, tasks: &[(Value, Value)]) {
    let mut low = 0usize;
    let mut high = NAME_BYTES.max(PREVIEW_BYTES * 2);
    while low < high {
        let middle = (low + high).div_ceil(2);
        fill_previews(output, tasks, middle);
        if fits(output) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    fill_previews(output, tasks, low);
}

pub(super) fn render(
    snapshot: &Snapshot,
    group: Option<&str>,
    offset: usize,
    at: u64,
) -> Result<Value> {
    let total = snapshot.tasks.len();
    for count in (0..=total).rev() {
        if count == 0 && total > 0 {
            break;
        }
        let tasks = &snapshot.tasks[..count];
        let mut dictionary = Vec::new();
        let rows = tasks
            .iter()
            .map(|(task, _)| row(task, at, &mut dictionary))
            .collect::<Vec<_>>();
        let mut output = json!({
            "ok": true, "columns": COLUMNS, "rows": rows,
            "enum_columns": ENUM_COLUMNS, "dictionary": dictionary,
            "next_cursor": (snapshot.more || count < total).then_some(offset + count),
        });
        if let Some(group) = group {
            output["iteration_group_id"] = json!(group);
            output["best_artifact_id"] = snapshot.best["best_artifact_id"].clone();
        }
        if fits(&output) {
            pack_previews(&mut output, tasks);
            return Ok(output);
        }
    }
    bail!("COLLECT_RECORD_TOO_LARGE 单项结果超出安全响应预算")
}
