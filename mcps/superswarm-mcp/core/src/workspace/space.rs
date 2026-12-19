use super::paths::{self, Dir, IO_ERROR};
use crate::{App, Tx};
use anyhow::{Context, Result, ensure};
use std::collections::HashMap;
use std::fs;
use std::sync::MutexGuard;
use std::time::SystemTime;

#[cfg(windows)]
mod watch;
#[cfg(windows)]
pub(crate) use watch::FileBatch;

const MIB: u64 = 1024 * 1024;
const TASK_BYTES: u64 = 256 * MIB;

#[derive(Default)]
struct TaskBytes {
    input: u64,
    output: u64,
}

#[derive(Default)]
pub(crate) struct Space {
    total: u64,
    tasks: HashMap<String, TaskBytes>,
    stamp: Option<SystemTime>,
    #[cfg(windows)]
    watch: Option<watch::Watch>,
    #[cfg(test)]
    scans: usize,
}

impl Space {
    pub(super) fn requires_check(&self, root: &Dir, ceiling: u64) -> bool {
        #[cfg(windows)]
        if self.watch.as_ref().is_some_and(watch::Watch::changed) {
            return true;
        }
        self.total > ceiling || self.stamp.is_none() || self.stamp != stamp(root).ok()
    }
}

fn lock(app: &App) -> Result<MutexGuard<'_, Space>> {
    app.storage()
        .lock()
        .map_err(|_| anyhow::anyhow!("FILE_LANE_UNAVAILABLE"))
}

pub(super) fn ceiling(app: &App) -> u64 {
    app.config["max_workspaces_disk_mb"]
        .as_u64()
        .unwrap_or(4096)
        .saturating_mul(MIB)
}

fn stamp(root: &Dir) -> Result<SystemTime> {
    fs::symlink_metadata(root.path())
        .and_then(|meta| meta.modified())
        .context(IO_ERROR)
}

fn visit(dir: &Dir, depth: usize, task: &mut TaskBytes) -> Result<u64> {
    ensure!(depth <= 54, "WORKSPACE_OUT_OF_BOUNDS");
    let mut bytes = 0u64;
    for entry in fs::read_dir(dir.path()).context(IO_ERROR)? {
        let entry = entry.context(IO_ERROR)?;
        let meta = entry.metadata().context(IO_ERROR)?;
        ensure!(!paths::redirected(&meta), "WORKSPACE_OUT_OF_BOUNDS");
        let length = if meta.is_dir() {
            let name = entry.file_name();
            let name = name.to_str().context("WORKSPACE_OUT_OF_BOUNDS")?;
            let child = dir.child(name, false)?.context(IO_ERROR)?;
            let size = visit(&child, depth + 1, task)?;
            if depth == 1 {
                match name {
                    "inbox" => task.input = size,
                    "staging" | "outbox" => task.output = task.output.saturating_add(size),
                    _ => {}
                }
            }
            size
        } else {
            ensure!(meta.is_file(), "WORKSPACE_OUT_OF_BOUNDS");
            meta.len()
        };
        bytes = bytes.checked_add(length).context("WORKSPACES_DISK_LIMIT")?;
    }
    Ok(bytes)
}

fn measure(root: &Dir) -> Result<Space> {
    let mut space = Space {
        stamp: Some(stamp(root)?),
        #[cfg(windows)]
        watch: watch::Watch::start(&root.path()),
        ..Space::default()
    };
    for entry in fs::read_dir(root.path()).context(IO_ERROR)? {
        let entry = entry.context(IO_ERROR)?;
        let meta = entry.metadata().context(IO_ERROR)?;
        ensure!(!paths::redirected(&meta), "WORKSPACE_OUT_OF_BOUNDS");
        let length = if meta.is_dir() {
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("WORKSPACE_OUT_OF_BOUNDS"))?;
            let dir = root.child(&name, false)?.context(IO_ERROR)?;
            let mut task = TaskBytes::default();
            let size = visit(&dir, 1, &mut task)?;
            space.tasks.insert(name, task);
            size
        } else {
            ensure!(meta.is_file(), "WORKSPACE_OUT_OF_BOUNDS");
            meta.len()
        };
        space.total = space
            .total
            .checked_add(length)
            .context("WORKSPACES_DISK_LIMIT")?;
    }
    ensure!(space.stamp == Some(stamp(root)?), "WORKSPACE_IO_ERROR");
    #[cfg(windows)]
    ensure!(
        !space.watch.as_ref().is_some_and(watch::Watch::changed),
        "WORKSPACE_IO_ERROR"
    );
    Ok(space)
}

pub(super) fn refresh(app: &App, root: &Dir) -> Result<u64> {
    let mut space = lock(app)?;
    space.stamp = None;
    let measured = measure(root).context("WORKSPACES_DISK_LIMIT 无法安全核对附件存储占用")?;
    #[cfg(test)]
    let scans = space.scans;
    *space = measured;
    #[cfg(test)]
    {
        space.scans = scans + 1;
    }
    Ok(space.total)
}

pub(crate) fn invalidate(app: &App) {
    if let Ok(mut meter) = app.storage().lock() {
        meter.stamp = None;
    }
}

pub(crate) fn check_restore(app: &App, id: &str, bytes: u64) -> Result<()> {
    let total = refresh(app, &paths::managed(app)?)?;
    ensure!(
        total
            .checked_add(bytes)
            .is_some_and(|size| size <= ceiling(app)),
        "WORKSPACES_DISK_LIMIT"
    );
    let output = lock(app)?.tasks.get(id).map_or(0, |task| task.output);
    ensure!(
        output
            .checked_add(bytes)
            .is_some_and(|size| size <= TASK_BYTES),
        "WORKSPACE_QUOTA_EXCEEDED"
    );
    Ok(())
}

pub(super) fn task_folder(root: &Dir, app: &App, id: &str) -> Result<(Dir, bool)> {
    let before = stamp(root)?;
    let (dir, created) = root.child_status(id, true)?.context(IO_ERROR)?;
    if created {
        let mut meter = lock(app)?;
        if meter.stamp == Some(before) {
            meter.stamp = Some(stamp(root)?);
        }
    }
    Ok((dir, created))
}

pub(super) fn used(app: &App, root: &Dir) -> Result<u64> {
    let meter = lock(app)?;
    if meter.stamp == Some(stamp(root)?) {
        return Ok(meter.total);
    }
    drop(meter);
    refresh(app, root)
}

pub(super) fn reserve(
    app: &App,
    tx: &mut Tx<'_>,
    id: &str,
    required: u64,
    preferred: u64,
    folder: &str,
) -> Result<u64> {
    if required == 0 {
        return Ok(0);
    }
    reserve_under(
        app,
        tx,
        &paths::managed(app)?,
        id,
        required,
        preferred,
        folder,
    )
}

pub(super) fn reserve_under(
    app: &App,
    tx: &mut Tx<'_>,
    root: &Dir,
    id: &str,
    required: u64,
    preferred: u64,
    folder: &str,
) -> Result<u64> {
    if required == 0 {
        return Ok(0);
    }
    ensure!(
        required <= TASK_BYTES,
        "WORKSPACE_QUOTA_EXCEEDED 任务附件已达配额"
    );
    let cap = ceiling(app);
    let maximum = cap
        .checked_sub(required)
        .context("WORKSPACES_DISK_LIMIT 新附件超出存储上限")?;
    let mut total = used(app, root)?;
    if total > maximum {
        total = refresh(app, root)?;
    }
    let room = {
        let space = lock(app)?;
        let size = space.tasks.get(id).map_or(0, |task| match folder {
            "inbox" => task.input,
            "staging" | "outbox" => task.output,
            _ => 0,
        });
        TASK_BYTES.saturating_sub(size)
    };
    ensure!(
        required <= room,
        "WORKSPACE_QUOTA_EXCEEDED 任务附件已达配额"
    );
    if total > maximum {
        super::reclaim::pressure(app, tx, root, maximum, Some(id))?;
        total = used(app, root)?;
        ensure!(
            total <= maximum,
            "WORKSPACES_DISK_LIMIT 已保全正式产物和未确认文件，空间不足以接收新附件"
        );
    }
    Ok(preferred.max(required).min(room).min(cap - total))
}

pub(super) fn check(
    app: &App,
    tx: &mut Tx<'_>,
    id: &str,
    required: u64,
    folder: &str,
) -> Result<()> {
    reserve(app, tx, id, required, required, folder).map(|_| ())
}

pub(super) struct Change<'app> {
    app: &'app App,
    pending: bool,
}

impl<'app> Change<'app> {
    pub(super) fn new(app: &'app App) -> Self {
        Self { app, pending: true }
    }

    pub(super) fn apply(mut self, id: &str, folder: &str, before: u64, after: u64) {
        if let Ok(mut meter) = self.app.storage().lock()
            && meter.stamp.is_some()
        {
            let adjust = |value: u64| value.checked_sub(before)?.checked_add(after);
            if let Some(total) = adjust(meter.total) {
                let task = meter.tasks.entry(id.to_owned()).or_default();
                let bucket = match folder {
                    "inbox" => Some(&mut task.input),
                    "staging" | "outbox" => Some(&mut task.output),
                    _ => None,
                };
                if let Some(bucket) = bucket {
                    let Some(updated) = adjust(*bucket) else {
                        meter.stamp = None;
                        return;
                    };
                    *bucket = updated;
                }
                meter.total = total;
                self.pending = false;
            }
        }
    }
}

impl Drop for Change<'_> {
    fn drop(&mut self) {
        if self.pending {
            invalidate(self.app);
        }
    }
}

#[cfg(test)]
pub(super) fn stats(app: &App) -> (u64, usize) {
    let meter = app.storage().lock().unwrap();
    (meter.total, meter.scans)
}
