use crate::{App, Tx};
use anyhow::{Result, bail};
use serde_json::Value;

mod cache;
mod journal;
mod ownership;
mod paths;
mod read;
mod reclaim;
mod space;
mod storage;
mod transfer;
mod upload;

#[cfg(test)]
mod tests;

pub(crate) use cache::cache_created;
pub(crate) use ownership::undo_inputs;
pub(crate) use paths::outbox_location;
pub use reclaim::sweep;
pub(crate) use reclaim::{mark_terminal, prepare};
#[cfg(windows)]
pub(crate) use space::FileBatch;
pub(crate) use space::{Space, check_restore, invalidate as invalidate_space};
pub(crate) use transfer::verify_artifact_entry;
pub use transfer::{finish, ingest, verify_artifacts};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum IoEffect {
    None,
    Activity,
    Progress,
}

pub fn read_call(app: &App, task: &Value, name: &str, args: &Value) -> Result<Value> {
    read_with_effect(app, task, name, args).map(|(answer, _)| answer)
}

pub(crate) fn read_with_effect(
    app: &App,
    task: &Value,
    name: &str,
    args: &Value,
) -> Result<(Value, IoEffect)> {
    match name {
        "workspace_list" => Ok((read::list(app, task, args)?, IoEffect::None)),
        "workspace_read_chunk" => read::chunk(app, task, args),
        "workspace_read_image" => Ok((read::image(app, task, args)?, IoEffect::Activity)),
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
        "workspace_write_chunk" | "workspace_commit_artifact" => {
            write_with_effect(app, tx, task, name, args, &|_| Ok(())).map(|(answer, _)| answer)
        }
        _ => read_call(app, task, name, args),
    }
}

pub(crate) fn write_with_effect(
    app: &App,
    tx: &mut Tx<'_>,
    task: &mut Value,
    name: &str,
    args: &Value,
    guard: &impl Fn(IoEffect) -> Result<()>,
) -> Result<(Value, IoEffect)> {
    match name {
        "workspace_write_chunk" => upload::write(app, tx, task, args, guard),
        "workspace_commit_artifact" => upload::commit(app, tx, task, args, guard),
        _ => bail!("UNKNOWN_TOOL"),
    }
}
