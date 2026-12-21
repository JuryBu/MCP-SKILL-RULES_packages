use crate::{App, ident, text};
use anyhow::{Context, Result, bail, ensure};
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use serde_json::{Value, json};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

#[cfg(windows)]
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
#[cfg(unix)]
use std::os::{
    fd::AsRawFd,
    unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_128, FILE_ID_INFO, FILE_READ_ATTRIBUTES,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FileIdInfo, GetFileInformationByHandle,
    GetFileInformationByHandleEx,
};

pub(super) const IO_ERROR: &str = "WORKSPACE_IO_ERROR 无法访问已授权的文件";
const OUTSIDE: &str = "WORKSPACE_OUT_OF_BOUNDS 路径或操作不在工作区授权内";

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Root {
    Inbox,
    Outbox,
    Workspace,
}

impl Root {
    pub(super) fn parse(name: &str) -> Result<Self> {
        match name {
            "inbox" => Ok(Self::Inbox),
            "outbox" => Ok(Self::Outbox),
            "workspace" => Ok(Self::Workspace),
            _ => bail!("INVALID_ARGUMENT root"),
        }
    }

    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Outbox => "outbox",
            Self::Workspace => "workspace",
        }
    }
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub(super) struct FileId(u64, u64);

pub(super) fn file_identity(file: &File) -> Result<(FileId, u64)> {
    #[cfg(windows)]
    {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), &mut info) };
        ensure!(ok != 0, "{IO_ERROR}");
        let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Ok((
            FileId(u64::from(info.dwVolumeSerialNumber), index),
            u64::from(info.nNumberOfLinks),
        ))
    }
    #[cfg(unix)]
    {
        let meta = file.metadata().context(IO_ERROR)?;
        Ok((FileId(meta.dev(), meta.ino()), meta.nlink()))
    }
}

fn proof(file: &File, identity: FileId) -> Result<Value> {
    let created_at = file
        .metadata()
        .context(IO_ERROR)?
        .created()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|time| time.as_millis() as u64);
    Ok(json!([identity.0, identity.1, created_at]))
}

pub(super) fn file_proof(file: &File) -> Result<Value> {
    proof(file, file_identity(file)?.0)
}

pub(super) fn publication_proof(file: &File) -> Result<Value> {
    #[cfg(windows)]
    {
        let mut info = FILE_ID_INFO {
            VolumeSerialNumber: 0,
            FileId: FILE_ID_128 {
                Identifier: [0; 16],
            },
        };
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle().cast(),
                FileIdInfo,
                (&raw mut info).cast(),
                size_of::<FILE_ID_INFO>() as u32,
            )
        };
        ensure!(
            ok != 0,
            "WORKSPACE_RECOVERY_UNVERIFIED 无法获取文件的稳定身份"
        );
        Ok(json!([
            info.VolumeSerialNumber,
            hex::encode(info.FileId.Identifier)
        ]))
    }
    #[cfg(unix)]
    file_proof(file)
}

pub(super) fn redirected(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(unix)]
    {
        meta.file_type().is_symlink()
    }
}

fn component_ok(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch.is_control() || "\\/:<>|\"?*".contains(ch))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) && !stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

pub(super) fn relative(path: &str) -> Result<&str> {
    ensure!(
        path.len() <= 2048 && path.split('/').count() <= 48 && path.split('/').all(component_ok),
        "{OUTSIDE}"
    );
    Ok(path)
}

struct HeldDir {
    file: File,
    identity: FileId,
    parent: Option<Dir>,
    #[cfg(windows)]
    path: PathBuf,
}

#[derive(Clone)]
pub(super) struct Dir(Arc<HeldDir>);

fn dir_open(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    #[cfg(unix)]
    options.custom_flags(0x1_0000 | 0x2_0000 | 0x800);
    options.open(path)
}

fn filename_matches(path: &Path, name: &str) -> Result<()> {
    #[cfg(windows)]
    ensure!(
        path.canonicalize()
            .context(IO_ERROR)?
            .file_name()
            .and_then(|part| part.to_str())
            == Some(name),
        "{OUTSIDE}"
    );
    #[cfg(unix)]
    let _ = (path, name);
    Ok(())
}

fn open_held(path: &Path, parent: Option<Dir>, exact_name: Option<&str>) -> Result<Option<Dir>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => bail!("{IO_ERROR}"),
    };
    ensure!(meta.is_dir() && !redirected(&meta), "{OUTSIDE}");
    let file = dir_open(path).context(IO_ERROR)?;
    let opened_meta = file.metadata().context(IO_ERROR)?;
    ensure!(
        opened_meta.is_dir() && !redirected(&opened_meta),
        "{OUTSIDE}"
    );
    if let Some(name) = exact_name {
        filename_matches(path, name)?;
    }
    let (identity, _) = file_identity(&file)?;
    Ok(Some(Dir(Arc::new(HeldDir {
        file,
        identity,
        parent,
        #[cfg(windows)]
        path: path.to_owned(),
    }))))
}

impl Dir {
    pub(super) fn absolute(path: &Path) -> Result<Self> {
        ensure!(path.is_absolute(), "{OUTSIDE}");
        let mut root = PathBuf::new();
        let mut parts = path.components();
        #[cfg(windows)]
        {
            use std::path::Prefix;
            let Some(Component::Prefix(prefix)) = parts.next() else {
                bail!("{OUTSIDE}")
            };
            ensure!(
                matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
                "{OUTSIDE}"
            );
            root.push(prefix.as_os_str());
        }
        ensure!(
            matches!(parts.next(), Some(Component::RootDir)),
            "{OUTSIDE}"
        );
        root.push(std::path::MAIN_SEPARATOR_STR);
        let mut current = open_held(&root, None, None)?.context("WORKSPACE_NOT_FOUND")?;
        for part in parts {
            let Component::Normal(name) = part else {
                bail!("{OUTSIDE}")
            };
            let name = name.to_str().context(OUTSIDE)?;
            ensure!(component_ok(name), "{OUTSIDE}");
            current = open_held(&current.path().join(name), Some(current.clone()), None)?
                .context("WORKSPACE_NOT_FOUND")?;
        }
        Ok(current)
    }

    pub(super) fn path(&self) -> PathBuf {
        #[cfg(windows)]
        {
            self.0.path.clone()
        }
        #[cfg(unix)]
        {
            PathBuf::from(format!("/proc/self/fd/{}/.", self.0.file.as_raw_fd()))
        }
    }

    pub(super) fn contains(&self, other: &Dir) -> bool {
        let mut item = Some(other);
        while let Some(dir) = item {
            if self.0.identity == dir.0.identity {
                return true;
            }
            item = dir.0.parent.as_ref();
        }
        false
    }

    pub(super) fn child(&self, name: &str, create: bool) -> Result<Option<Self>> {
        Ok(self.child_status(name, create)?.map(|(dir, _)| dir))
    }

    pub(super) fn proof(&self) -> Result<Value> {
        proof(&self.0.file, self.0.identity)
    }

    pub(super) fn parent(&self) -> Option<&Self> {
        self.0.parent.as_ref()
    }

    pub(super) fn child_status(&self, name: &str, create: bool) -> Result<Option<(Self, bool)>> {
        ensure!(component_ok(name), "{OUTSIDE}");
        let path = self.path().join(name);
        if let Some(dir) = open_held(&path, Some(self.clone()), Some(name))? {
            return Ok(Some((dir, false)));
        }
        if !create {
            return Ok(None);
        }
        let created = match fs::create_dir(&path) {
            Ok(()) => {
                self.sync()?;
                true
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => false,
            Err(_) => bail!("{IO_ERROR}"),
        };
        Ok(Some((
            open_held(&path, Some(self.clone()), Some(name))?.context(IO_ERROR)?,
            created,
        )))
    }

    pub(super) fn subdir(&self, subdir: &str, create: bool) -> Result<Option<Self>> {
        let mut current = self.clone();
        if !subdir.is_empty() {
            for name in relative(subdir)?.split('/') {
                let Some(next) = current.child(name, create)? else {
                    return Ok(None);
                };
                current = next;
            }
        }
        Ok(Some(current))
    }

    pub(super) fn parent_for<'a>(
        &self,
        path: &'a str,
        create: bool,
    ) -> Result<Option<(Self, &'a str)>> {
        let (parent, name) = relative(path)?.rsplit_once('/').unwrap_or(("", path));
        Ok(self.subdir(parent, create)?.map(|dir| (dir, name)))
    }

    pub(super) fn sync(&self) -> Result<()> {
        #[cfg(unix)]
        self.0.file.sync_all().context(IO_ERROR)?;
        Ok(())
    }
}

pub(super) fn managed(app: &App) -> Result<Dir> {
    Dir::absolute(app.root())?
        .child("workspaces", false)?
        .context(IO_ERROR)
}

pub(super) fn task_dir(app: &App, id: &str, create: bool) -> Result<Option<Dir>> {
    ensure!(ident(id), "INVALID_TASK_ID");
    let Some(root) = Dir::absolute(app.root())?.child("workspaces", create)? else {
        return Ok(None);
    };
    if create {
        return super::space::task_folder(&root, app, id).map(|(task, _)| Some(task));
    }
    root.child(id, false)
}

pub(super) struct Grant {
    pub(super) dir: Dir,
    globs: Option<GlobSet>,
}

impl Grant {
    pub(super) fn open(app: &App, task: &Value, write: bool) -> Result<Self> {
        let policy = &task["workspace"];
        let access = policy["access"].as_str().context(OUTSIDE)?;
        ensure!(
            matches!(access, "ro" | "rw") && (!write || access == "rw"),
            "{OUTSIDE}"
        );
        let root = Dir::absolute(Path::new(policy["root_path"].as_str().context(OUTSIDE)?))?;
        let private = Dir::absolute(app.root())?;
        ensure!(
            !root.contains(&private) && !private.contains(&root),
            "{OUTSIDE}"
        );
        let field = if write { "write_globs" } else { "read_globs" };
        let patterns = policy.get(field).or_else(|| policy.get("allowed_globs"));
        let globs = if let Some(value) = patterns {
            let patterns = value.as_array().context(OUTSIDE)?;
            ensure!(patterns.len() <= 128, "{OUTSIDE}");
            let mut builder = GlobSetBuilder::new();
            for pattern in patterns {
                let pattern = pattern.as_str().context(OUTSIDE)?;
                ensure!(!pattern.is_empty() && pattern.len() <= 512, "{OUTSIDE}");
                builder.add(
                    GlobBuilder::new(pattern)
                        .literal_separator(true)
                        .backslash_escape(false)
                        .build()
                        .context(OUTSIDE)?,
                );
            }
            Some(builder.build().context(OUTSIDE)?)
        } else if policy.get("read_globs").is_some() || policy.get("write_globs").is_some() {
            Some(GlobSet::empty())
        } else {
            None
        };
        Ok(Self { dir: root, globs })
    }

    pub(super) fn permits(&self, path: &str) -> bool {
        self.globs.as_ref().is_none_or(|globs| globs.is_match(path))
    }

    pub(super) fn check(&self, path: &str) -> Result<()> {
        ensure!(self.permits(relative(path)?), "{OUTSIDE}");
        Ok(())
    }

    pub(super) fn check_list(&self) -> Result<()> {
        ensure!(
            self.globs.as_ref().is_none_or(|globs| !globs.is_empty()),
            "{OUTSIDE}"
        );
        Ok(())
    }
}

pub(super) fn local_file(
    app: &App,
    task: &Value,
    path: &str,
    previous: &mut Option<(PathBuf, Dir)>,
) -> Result<(Dir, String)> {
    let path = Path::new(path);
    if path.is_absolute() {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .context(OUTSIDE)?;
        ensure!(component_ok(name), "{OUTSIDE}");
        let directory = path.parent().context(OUTSIDE)?;
        if let Some((prior, held)) = previous.as_ref()
            && prior.as_os_str() == directory.as_os_str()
        {
            return Ok((held.clone(), name.to_owned()));
        }
        let parent = Dir::absolute(directory)?;
        ensure!(!Dir::absolute(app.root())?.contains(&parent), "{OUTSIDE}");
        *previous = Some((directory.to_owned(), parent.clone()));
        Ok((parent, name.to_owned()))
    } else {
        let grant = Grant::open(app, task, false)?;
        let relative = path.to_str().context(OUTSIDE)?;
        grant.check(relative)?;
        let (parent, name) = grant
            .dir
            .parent_for(relative, false)?
            .context("WORKSPACE_NOT_FOUND")?;
        Ok((parent, name.to_owned()))
    }
}

pub(super) fn root_for(app: &App, task: &Value, root: Root, create: bool) -> Result<Option<Dir>> {
    ensure!(root != Root::Workspace, "{OUTSIDE}");
    Ok(managed_root(app, task, root, create)?.map(|(dir, _)| dir))
}

pub(crate) fn outbox_location(app: &App, task: &Value) -> Result<String> {
    let (_, base) = managed_root(app, task, Root::Outbox, false)?.context("WORKSPACE_NOT_FOUND")?;
    Ok(format!("{base}/{}/outbox", text(task, "id")?))
}

fn managed_root(
    app: &App,
    task: &Value,
    root: Root,
    create: bool,
) -> Result<Option<(Dir, &'static str)>> {
    let id = text(task, "id")?;
    if let Some(dir) = task_dir(app, id, create)?
        && let Some(original) = dir.child(root.name(), create)?
    {
        return Ok(Some((original, "workspaces")));
    }
    if root != Root::Outbox
        || create
        || !(task["archived"] == true || task["archive_pending"] == true)
    {
        return Ok(None);
    }
    let Some(archives) = Dir::absolute(app.root())?.child("archives", false)? else {
        return Ok(None);
    };
    let Some(archived) = archives.child(id, false)? else {
        return Ok(None);
    };
    Ok(archived
        .child("outbox", false)?
        .map(|dir| (dir, "archives")))
}

pub(super) fn regular_meta(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(meta.is_file() && !redirected(&meta), "{OUTSIDE}");
            Ok(Some(meta))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => bail!("{IO_ERROR}"),
    }
}

pub(super) fn file_open(
    dir: &Dir,
    name: &str,
    allow_rename: bool,
    single_link: bool,
) -> Result<Option<File>> {
    ensure!(component_ok(name), "{OUTSIDE}");
    let path = dir.path().join(name);
    if regular_meta(&path)?.is_none() {
        return Ok(None);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ | if allow_rename { FILE_SHARE_DELETE } else { 0 });
    #[cfg(unix)]
    {
        let _ = allow_rename;
        options.custom_flags(0x2_0000 | 0x800);
    }
    let file = options.open(&path).context(IO_ERROR)?;
    let meta = file.metadata().context(IO_ERROR)?;
    ensure!(meta.is_file() && !redirected(&meta), "{OUTSIDE}");
    if single_link {
        ensure!(file_identity(&file)?.1 == 1, "{OUTSIDE}");
    }
    filename_matches(&path, name)?;
    Ok(Some(file))
}

pub(super) fn staging_file(dir: &Dir, name: &str, create_new: bool) -> Result<File> {
    ensure!(component_ok(name), "{OUTSIDE}");
    let path = dir.path().join(name);
    regular_meta(&path)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(create_new);
    #[cfg(windows)]
    options
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ);
    #[cfg(unix)]
    options.custom_flags(0x2_0000 | 0x800).mode(0o600);
    let file = options.open(&path).context(IO_ERROR)?;
    let meta = file.metadata().context(IO_ERROR)?;
    ensure!(
        meta.is_file() && !redirected(&meta) && file_identity(&file)?.1 == 1,
        "{OUTSIDE}"
    );
    Ok(file)
}

pub(super) fn read_only(file: &File) -> Result<()> {
    let mut permissions = file.metadata().context(IO_ERROR)?.permissions();
    #[cfg(windows)]
    permissions.set_readonly(true);
    #[cfg(unix)]
    permissions.set_mode(0o444);
    file.set_permissions(permissions).context(IO_ERROR)?;
    file.sync_all().context(IO_ERROR)
}

#[cfg(windows)]
fn remove_by_handle(path: &Path, proof: Option<&Value>) -> Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
        FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO_EX, FileDispositionInfoEx,
        SetFileInformationByHandle,
    };
    let file = OpenOptions::new()
        .access_mode(0x0001_0000 | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .context(IO_ERROR)?;
    let meta = file.metadata().context(IO_ERROR)?;
    ensure!(meta.is_file() && !redirected(&meta), "{OUTSIDE}");
    if let Some(proof) = proof {
        ensure!(
            &file_proof(&file)? == proof,
            "WORKSPACE_RECOVERY_UNVERIFIED"
        );
    }
    let info = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE
            | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
            | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
    };
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileDispositionInfoEx,
            (&raw const info).cast(),
            size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    };
    ensure!(ok != 0, "{IO_ERROR}");
    Ok(())
}

pub(super) fn remove_owned(parent: &Dir, name: &str, proof: &Value) -> Result<()> {
    #[cfg(windows)]
    remove_by_handle(&parent.path().join(name), Some(proof))?;
    #[cfg(not(windows))]
    {
        let file = file_open(parent, name, false, false)?.context(IO_ERROR)?;
        ensure!(
            &file_proof(&file)? == proof,
            "WORKSPACE_RECOVERY_UNVERIFIED"
        );
        remove_file(&parent.path().join(name))?;
    }
    parent.sync()
}

pub(super) fn remove_file(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        #[cfg(windows)]
        Err(error) if error.kind() == ErrorKind::PermissionDenied => remove_by_handle(path, None),
        Err(_) => bail!("{IO_ERROR}"),
    }
}

#[cfg(windows)]
pub(super) fn clear_readonly_for_replace(
    parent: &Dir,
    name: &str,
    expected_proof: &Value,
) -> Result<Option<u32>> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY, FILE_BASIC_INFO, FILE_WRITE_ATTRIBUTES,
        FileBasicInfo, SetFileInformationByHandle,
    };
    ensure!(component_ok(name), "{OUTSIDE}");
    let target = parent.path().join(name);
    if regular_meta(&target)?.is_none() {
        return Ok(None);
    }
    let file = match OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&target)
    {
        Ok(file) => file,
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::PermissionDenied
            ) =>
        {
            return Ok(None);
        }
        Err(_) => bail!("{IO_ERROR}"),
    };
    let meta = file.metadata().context(IO_ERROR)?;
    ensure!(meta.is_file() && !redirected(&meta), "{OUTSIDE}");
    filename_matches(&target, name)?;
    ensure!(file_identity(&file)?.1 == 1, "{OUTSIDE}");
    ensure!(
        &publication_proof(&file)? == expected_proof,
        "WORKSPACE_BASE_MISMATCH 文件基线已变化"
    );
    let attrs = meta.file_attributes();
    if attrs & FILE_ATTRIBUTE_READONLY == 0 {
        return Ok(None);
    }
    let cleared = attrs & !FILE_ATTRIBUTE_READONLY;
    let info = FILE_BASIC_INFO {
        CreationTime: 0,
        LastAccessTime: 0,
        LastWriteTime: 0,
        ChangeTime: 0,
        FileAttributes: if cleared == 0 {
            FILE_ATTRIBUTE_NORMAL
        } else {
            cleared
        },
    };
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileBasicInfo,
            (&raw const info).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    ensure!(ok != 0, "{IO_ERROR}");
    Ok(Some(attrs))
}

#[cfg(not(windows))]
pub(super) fn clear_readonly_for_replace(
    _parent: &Dir,
    _name: &str,
    _expected_proof: &Value,
) -> Result<Option<u32>> {
    Ok(None)
}

#[cfg(windows)]
pub(super) fn restore_readonly_after_failed_replace(
    parent: &Dir,
    name: &str,
    expected_proof: &Value,
    original_attrs: u32,
) {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_READONLY, FILE_BASIC_INFO, FILE_WRITE_ATTRIBUTES, FileBasicInfo,
        SetFileInformationByHandle,
    };
    if original_attrs & FILE_ATTRIBUTE_READONLY == 0 || !component_ok(name) {
        return;
    }
    let target = parent.path().join(name);
    let Ok(Some(_)) = regular_meta(&target) else {
        return;
    };
    let Ok(file) = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&target)
    else {
        return;
    };
    let Ok(meta) = file.metadata() else {
        return;
    };
    if !meta.is_file()
        || redirected(&meta)
        || filename_matches(&target, name).is_err()
        || !matches!(file_identity(&file), Ok((_, 1)))
        || publication_proof(&file).ok().as_ref() != Some(expected_proof)
    {
        return;
    }
    let info = FILE_BASIC_INFO {
        CreationTime: 0,
        LastAccessTime: 0,
        LastWriteTime: 0,
        ChangeTime: 0,
        FileAttributes: original_attrs,
    };
    unsafe {
        let _ = SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileBasicInfo,
            (&raw const info).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        );
    }
}

#[cfg(not(windows))]
pub(super) fn restore_readonly_after_failed_replace(
    _parent: &Dir,
    _name: &str,
    _expected_proof: &Value,
    _original_attrs: u32,
) {
}
