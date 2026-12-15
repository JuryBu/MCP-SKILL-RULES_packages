use crate::{App, Tx};
use anyhow::{Result, bail};
use serde_json::Value;

mod cache;
mod journal;
mod ownership;
mod paths;
mod read;
mod storage;
mod transfer;
mod upload;

#[cfg(test)]
mod tests;

pub(crate) use cache::cache_created;
pub(crate) use ownership::undo_inputs;
pub(crate) use paths::outbox_location;
pub use storage::sweep;
pub use transfer::{finish, ingest, verify_artifacts};

pub fn read_call(app: &App, task: &Value, name: &str, args: &Value) -> Result<Value> {
    match name {
        "workspace_list" => read::list(app, task, args),
        "workspace_read_chunk" => read::chunk(app, task, args),
        "workspace_read_image" => read::image(app, task, args),
        _ => bail!("UNKNOWN_TOOL"),
    }
}

pub fn call(
    app: &App,
    tx: &mut Tx<'_>,
    task: &mut Value,
    name: &str,
    args: &Value,
) -> Result<Value> {
    match name {
        "workspace_write_chunk" => upload::write(app, tx, task, args),
        "workspace_commit_artifact" => upload::commit(app, tx, task, args),
        _ => read_call(app, task, name, args),
    }
}
