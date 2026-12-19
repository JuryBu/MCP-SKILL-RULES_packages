use crate::{App, Tx, active, ident, now, workspace};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
};

#[cfg(test)]
mod tests;

fn safe(path: &Path) -> Result<bool> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink(),
        "ARCHIVE_UNSAFE_DIRECTORY"
    );
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            metadata.file_attributes() & 0x400 == 0,
            "ARCHIVE_UNSAFE_DIRECTORY"
        );
    }
    Ok(true)
}

fn parent(app: &App, base: &str, id: &str, create: bool) -> Result<PathBuf> {
    let mut directory = app.root().to_owned();
    for item in [base, id] {
        directory.push(item);
        if !safe(&directory)? {
            ensure!(create, "ARCHIVE_DIRECTORY_MISSING");
            fs::create_dir(&directory)?;
        }
        ensure!(
            safe(&directory)? && directory.canonicalize()? == directory,
            "ARCHIVE_UNSAFE_DIRECTORY"
        );
    }
    Ok(directory)
}

fn inventory(
    base: &Path,
    current: &Path,
    files: &mut BTreeSet<PathBuf>,
    depth: usize,
) -> Result<u64> {
    ensure!(depth <= 64 && safe(current)?, "ARCHIVE_UNSAFE_DIRECTORY");
    let mut total = 0u64;
    for entry in fs::read_dir(current)? {
        let path = entry?.path();
        let meta = fs::symlink_metadata(&path)?;
        ensure!(!meta.file_type().is_symlink(), "ARCHIVE_UNSAFE_DIRECTORY");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                meta.file_attributes() & 0x400 == 0,
                "ARCHIVE_UNSAFE_DIRECTORY"
            );
        }
        if meta.is_dir() {
            total = total.saturating_add(inventory(base, &path, files, depth + 1)?);
        } else {
            ensure!(
                meta.is_file() && files.remove(path.strip_prefix(base)?),
                "ARCHIVE_UNTRACKED_FILE"
            );
            total = total.saturating_add(meta.len());
        }
    }
    Ok(total)
}

fn verified_outbox(app: &App, task: &Value) -> Result<Vec<Value>> {
    let mut snapshot = task.clone();
    let manifest = snapshot["manifest"]
        .as_array_mut()
        .context("ARCHIVE_EMPTY")?;
    manifest.retain(|entry| entry["target_root"] != "workspace");
    workspace::verify_artifacts(app, &snapshot)
}

struct Outboxes {
    live: PathBuf,
    saved: PathBuf,
}

impl Outboxes {
    fn location(&self) -> Result<bool> {
        match (safe(&self.live)?, safe(&self.saved)?) {
            (true, false) => Ok(false),
            (false, true) => Ok(true),
            _ => bail!("ARCHIVE_CONFLICT 两处目录同时存在或均不存在，未移动任何文件"),
        }
    }

    fn path(&self, archived: bool) -> &Path {
        if archived { &self.saved } else { &self.live }
    }
}

fn checked_task(tx: &Tx<'_>, id: &str, archive: bool, expected: Option<&Value>) -> Result<Value> {
    let task = tx.require(&format!("task:{id}"))?;
    ensure!(!active(&task), "TASK_RUNNING");
    if archive
        && let Some(group) = task["iteration"]["group_id"].as_str()
        && tx
            .get(&format!("iteration_best:{group}"))?
            .is_some_and(|best| best["task_id"] == id)
    {
        bail!("ARCHIVE_PROTECTED 当前最佳版本不移出工作区");
    }
    if let Some(expected) = expected {
        ensure!(
            [
                "id",
                "manifest",
                "archived",
                "archive_pending",
                "archive_updated_at"
            ]
            .into_iter()
            .all(|field| task.get(field) == expected.get(field)),
            "ARCHIVE_CONFLICT 任务成品或归档状态已变化，请按原任务号复查"
        );
    }
    Ok(task)
}

fn mark_pending(app: &App, id: &str, archive: bool, expected: &Value) -> Result<Value> {
    app.write(|tx| {
        let mut task = checked_task(tx, id, archive, Some(expected))?;
        task["archive_pending"] = json!(true);
        tx.put(&format!("task:{id}"), &task)?;
        Ok(task)
    })
}

fn commit_move(
    app: &App,
    id: &str,
    archive: bool,
    expected: &Value,
    outboxes: &Outboxes,
    on_disk: bool,
) -> Result<()> {
    app.write(|tx| {
        let mut task = checked_task(tx, id, archive, Some(expected))?;
        ensure!(
            outboxes.location()? == on_disk,
            "ARCHIVE_CONFLICT 成品目录已移动"
        );
        if on_disk != archive {
            fs::rename(outboxes.path(on_disk), outboxes.path(archive))
                .context("ARCHIVE_RENAME_FAILED 请保留原目录并按原任务号复查")?;
            workspace::invalidate_space(app);
        }
        task["archived"] = json!(archive);
        task["archive_pending"] = json!(false);
        task["archive_updated_at"] = json!(now());
        tx.put(&format!("task:{id}"), &task)
    })
}

pub fn relocate(app: &App, id: &str, archive: bool) -> Result<()> {
    ensure!(ident(id), "INVALID_TASK_ID");
    let _lane = app.try_assignment_lane().context("TASK_IO_BUSY")?;
    let task = app.read(|tx| checked_task(tx, id, archive, None))?;
    let outboxes = Outboxes {
        live: parent(app, "workspaces", id, !archive)?.join("outbox"),
        saved: parent(app, "archives", id, archive)?.join("outbox"),
    };
    let on_disk = outboxes.location()?;
    ensure!(
        task["archive_pending"] == true || on_disk == (task["archived"] == true),
        "ARCHIVE_CONFLICT"
    );
    let source = outboxes.path(on_disk);
    let mut files = BTreeSet::new();
    for record in verified_outbox(app, &task)? {
        files.insert(PathBuf::from(
            record["rel_path"].as_str().context("INVALID_PATH")?,
        ));
    }
    ensure!(!files.is_empty(), "ARCHIVE_EMPTY");
    let count = files.len();
    let bytes = inventory(source, source, &mut files, 0)?;
    ensure!(files.is_empty(), "ARCHIVE_INCOMPLETE");
    if on_disk && !archive {
        workspace::check_restore(app, id, bytes)?;
    }
    let expected = if on_disk != archive {
        mark_pending(app, id, archive, &task)?
    } else {
        task
    };
    commit_move(app, id, archive, &expected, &outboxes, on_disk)?;
    let verified = app.read(|tx| tx.require(&format!("task:{id}")))?;
    verified_outbox(app, &verified)?;
    println!(
        "{}",
        json!({"task_id":id,"archived":archive,"files":count,"bytes":bytes})
    );
    Ok(())
}
