use super::{error, RelayResult};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const FILE_SHARE_READ: u32 = 1;
#[cfg(windows)]
const FILE_SHARE_WRITE: u32 = 2;

pub(super) fn invalid_windows_component(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_lowercase();
    let reserved = matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
    ) || ["com", "lpt"].iter().any(|prefix| {
        stem.strip_prefix(*prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    });
    name.is_empty()
        || name.ends_with(['.', ' '])
        || reserved
        || name.chars().any(|character| {
            matches!(
                character,
                '\\' | '/' | ':' | '<' | '>' | '"' | '|' | '?' | '*'
            ) || character <= '\u{1f}'
                || character == '\u{7f}'
        })
}

fn local_absolute(path: &Path) -> RelayResult<()> {
    let invalid = || {
        error(
            "RELAY_BUNDLE_PATH_INVALID",
            "bundle path must be an absolute local path without aliases",
        )
    };
    if !path.is_absolute() {
        return Err(invalid());
    }
    for component in path.components() {
        match component {
            Component::ParentDir => return Err(invalid()),
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                use std::path::Prefix;
                if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
                    return Err(invalid());
                }
            }
            #[cfg(windows)]
            Component::Normal(name) => {
                if name.to_str().is_none_or(invalid_windows_component) {
                    return Err(invalid());
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn unsafe_path() -> super::RelayError {
    error(
        "RELAY_BUNDLE_UNSAFE_PATH",
        "bundle paths cannot contain links or reparse points",
    )
}

pub(super) struct HeldDir {
    pub(super) canonical: PathBuf,
    #[cfg(windows)]
    _ancestors: Vec<File>,
}

impl HeldDir {
    pub(super) fn open(path: &Path, create: bool) -> RelayResult<Self> {
        local_absolute(path)?;
        let mut prefix = PathBuf::new();
        #[cfg(windows)]
        let mut ancestors = Vec::new();
        for component in path.components() {
            prefix.push(component.as_os_str());
            if matches!(component, Component::Prefix(_)) {
                continue;
            }
            match fs::symlink_metadata(&prefix) {
                Ok(meta) if is_link(&meta) => return Err(unsafe_path()),
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => {
                    return Err(error(
                        "RELAY_BUNDLE_DIR_INVALID",
                        "bundle path is not a directory",
                    ))
                }
                Err(err)
                    if create
                        && err.kind() == io::ErrorKind::NotFound
                        && matches!(component, Component::Normal(_)) =>
                {
                    match fs::create_dir(&prefix) {
                        Ok(()) => {}
                        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(err) => return Err(err.into()),
                    }
                }
                Err(err) => return Err(err.into()),
            }
            #[cfg(windows)]
            {
                let directory = OpenOptions::new()
                    .read(true)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&prefix)?;
                let meta = directory.metadata()?;
                if is_link(&meta) || !meta.is_dir() {
                    return Err(unsafe_path());
                }
                ancestors.push(directory);
            }
            #[cfg(not(windows))]
            {
                let meta = fs::symlink_metadata(&prefix)?;
                if is_link(&meta) || !meta.is_dir() {
                    return Err(unsafe_path());
                }
            }
        }
        let canonical = fs::canonicalize(path)?;
        Ok(Self {
            canonical,
            #[cfg(windows)]
            _ancestors: ancestors,
        })
    }
}

pub(super) struct AuthorizedRoots {
    roots: Vec<(PathBuf, HeldDir)>,
    unrestricted_local: bool,
    check_sensitive: bool,
}

impl AuthorizedRoots {
    pub(super) fn open(roots: &[PathBuf]) -> RelayResult<Self> {
        if roots.is_empty() {
            return Err(not_authorized());
        }
        let opened = roots
            .iter()
            .map(|path| Ok((path.clone(), HeldDir::open(path, false)?)))
            .collect::<RelayResult<Vec<_>>>()?;
        Ok(Self {
            roots: opened,
            unrestricted_local: false,
            check_sensitive: true,
        })
    }

    /// For outgoing attachment packing: empty `roots` skips only the optional directory allowlist
    /// while STILL enforcing local absolute path, no UNC/reparse/symlink, `is_sensitive_path`,
    /// same-handle TOCTOU verification, and size limits.
    pub(super) fn open_for_pack(roots: &[PathBuf]) -> RelayResult<Self> {
        if roots.is_empty() {
            return Ok(Self {
                roots: Vec::new(),
                unrestricted_local: true,
                check_sensitive: true,
            });
        }
        Self::open(roots)
    }

    /// For inbound archive extraction: callers must always supply non-empty `roots` anchored to
    /// the controlled staging directory holding the downloaded archive. Skips user-file
    /// `is_sensitive_path` heuristics so host-managed staging directories placed under e.g.
    /// `.gemini/private/...` do not self-block inbound bundle extraction, while still enforcing
    /// absolute local path, no network/UNC drive, no symlink/reparse ancestors, single hard link,
    /// strict root containment, and same-handle TOCTOU checks.
    pub(super) fn open_for_extract(roots: &[PathBuf]) -> RelayResult<Self> {
        let mut opened = Self::open(roots)?;
        opened.check_sensitive = false;
        Ok(opened)
    }

    pub(super) fn open_file(&self, path: &Path) -> RelayResult<CheckedFile> {
        local_absolute(path)?;
        if crate::serve::engine::auth::is_remote_or_network_drive(path) {
            return Err(unsafe_path());
        }
        let parent_path = path.parent().ok_or_else(not_authorized)?;
        let name = path.file_name().ok_or_else(not_authorized)?;
        if !self.unrestricted_local
            && !self.roots.iter().any(|(declared, root)| {
                lexically_within(parent_path, declared)
                    || lexically_within(parent_path, &root.canonical)
            })
        {
            return Err(not_authorized());
        }
        let parent = HeldDir::open(parent_path, false)?;
        if !self.unrestricted_local
            && !self
                .roots
                .iter()
                .any(|(_, root)| parent.canonical.starts_with(&root.canonical))
        {
            return Err(not_authorized());
        }
        let path = parent.canonical.join(name);
        if self.check_sensitive && crate::serve::engine::auth::is_sensitive_path(&path) {
            return Err(error(
                "relay_attachment_path_not_allowed",
                "bundle input matches sensitive credential protection rules",
            ));
        }
        let original = fs::symlink_metadata(&path)?;
        if is_link(&original) {
            return Err(unsafe_path());
        }
        if !original.is_file() {
            return Err(error(
                "RELAY_BUNDLE_FILE_INVALID",
                "bundle input must be a regular file",
            ));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        let file = options.open(&path)?;
        let snapshot = file.metadata()?;
        if !same_file(&original, &snapshot) {
            return Err(changed());
        }
        require_single_link(&file, &snapshot)?;
        // Verify OS-resolved final long path on the opened handle to block Windows 8.3 short-name
        // aliases (e.g. CONFIG~1.TOM -> config.toml) and open-window TOCTOU swaps.
        if let Ok(final_path) = crate::serve::engine::auth::final_path_from_handle(&file) {
            if crate::serve::engine::auth::is_remote_or_network_drive(&final_path) {
                return Err(unsafe_path());
            }
            if self.check_sensitive && crate::serve::engine::auth::is_sensitive_path(&final_path) {
                return Err(error(
                    "relay_attachment_path_not_allowed",
                    "bundle input matches sensitive credential protection rules",
                ));
            }
        }
        Ok(CheckedFile {
            file,
            snapshot,
            _parent: parent,
        })
    }
}

#[cfg(windows)]
fn lexically_within(path: &Path, root: &Path) -> bool {
    use std::path::Prefix;

    let drive = |prefix| match prefix {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(letter.to_ascii_uppercase()),
        _ => None,
    };
    let mut child = path.components();
    root.components()
        .all(|expected| match (child.next(), expected) {
            (Some(Component::Prefix(actual)), Component::Prefix(expected)) => {
                drive(actual.kind()) == drive(expected.kind())
            }
            (Some(Component::RootDir), Component::RootDir) => true,
            (Some(Component::Normal(actual)), Component::Normal(expected)) => {
                actual.to_string_lossy().to_lowercase() == expected.to_string_lossy().to_lowercase()
            }
            _ => false,
        })
}

#[cfg(not(windows))]
fn lexically_within(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

fn not_authorized() -> super::RelayError {
    error(
        "relay_attachment_path_not_allowed",
        "bundle input is outside the authorized roots",
    )
}

fn invalid_link_count() -> super::RelayError {
    error(
        "RELAY_BUNDLE_UNSAFE_PATH",
        "bundle input must not have hard-link aliases",
    )
}

#[cfg(windows)]
fn require_single_link(file: &File, _meta: &Metadata) -> RelayResult<()> {
    use std::ffi::c_void;
    use std::mem::MaybeUninit;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct FileInformation {
        attributes: u32,
        creation_time: [u32; 2],
        access_time: [u32; 2],
        write_time: [u32; 2],
        volume_serial_number: u32,
        size_high: u32,
        size_low: u32,
        number_of_links: u32,
        index_high: u32,
        index_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(handle: *mut c_void, info: *mut FileInformation) -> i32;
    }

    let mut info = MaybeUninit::<FileInformation>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    if unsafe { info.assume_init() }.number_of_links != 1 {
        return Err(invalid_link_count());
    }
    Ok(())
}

#[cfg(unix)]
fn require_single_link(_file: &File, meta: &Metadata) -> RelayResult<()> {
    use std::os::unix::fs::MetadataExt;
    if meta.nlink() != 1 {
        return Err(invalid_link_count());
    }
    Ok(())
}

#[cfg(not(any(windows, unix)))]
fn require_single_link(_file: &File, _meta: &Metadata) -> RelayResult<()> {
    Ok(())
}

fn same_file(original: &Metadata, current: &Metadata) -> bool {
    if !current.is_file() || is_link(current) || original.len() != current.len() {
        return false;
    }
    #[cfg(windows)]
    {
        original.last_write_time() == current.last_write_time()
            && original.creation_time() == current.creation_time()
            && original.file_attributes() == current.file_attributes()
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        original.dev() == current.dev()
            && original.ino() == current.ino()
            && original.mtime() == current.mtime()
            && original.mtime_nsec() == current.mtime_nsec()
            && original.ctime() == current.ctime()
            && original.ctime_nsec() == current.ctime_nsec()
    }
    #[cfg(not(any(windows, unix)))]
    {
        original.modified().ok() == current.modified().ok()
    }
}

fn changed() -> super::RelayError {
    error(
        "RELAY_BUNDLE_FILE_CHANGED",
        "bundle input changed during processing",
    )
}

pub(super) struct CheckedFile {
    pub(super) file: File,
    snapshot: Metadata,
    _parent: HeldDir,
}

impl CheckedFile {
    pub(super) fn bytes(&self) -> u64 {
        self.snapshot.len()
    }

    pub(super) fn verify_unchanged(&self) -> RelayResult<()> {
        let current = self.file.metadata()?;
        if same_file(&self.snapshot, &current) {
            require_single_link(&self.file, &current)
        } else {
            Err(changed())
        }
    }
}

pub(super) fn output_dir_target(path: &Path) -> RelayResult<(HeldDir, PathBuf)> {
    local_absolute(path)?;
    let name = path.file_name().ok_or_else(|| {
        error(
            "RELAY_BUNDLE_DIR_INVALID",
            "bundle output must be a new directory",
        )
    })?;
    let parent = HeldDir::open(path.parent().ok_or_else(not_authorized)?, false)?;
    let target = parent.canonical.join(name);
    match fs::symlink_metadata(&target) {
        Ok(_) => Err(error(
            "RELAY_BUNDLE_OUTPUT_EXISTS",
            "bundle output directory already exists",
        )),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok((parent, target)),
        Err(err) => Err(err.into()),
    }
}

pub(super) struct Stage {
    path: PathBuf,
    created: Vec<PathBuf>,
    published: bool,
    #[cfg(windows)]
    handle: Option<File>,
}

impl Stage {
    pub(super) fn new(parent: &HeldDir) -> RelayResult<Self> {
        let path = parent
            .canonical
            .join(format!(".relay-{}.part", Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&path)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&path)?;
        let stage = Self {
            path,
            created: Vec::new(),
            published: false,
            #[cfg(windows)]
            handle: None,
        };
        #[cfg(windows)]
        {
            let mut stage = stage;
            stage.handle = Some(open_staged_dir(&stage.path)?);
            Ok(stage)
        }
        #[cfg(not(windows))]
        Ok(stage)
    }

    pub(super) fn create_file(&mut self, name: &str) -> RelayResult<File> {
        let path = self.path.join(name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(windows)]
        options
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path)?;
        self.created.push(path);
        Ok(file)
    }

    pub(super) fn publish(mut self, target: &Path) -> RelayResult<()> {
        #[cfg(windows)]
        let result = rename_staged_dir(self.handle.as_ref().ok_or_else(unsafe_path)?, target);
        #[cfg(not(windows))]
        let result = rename_new_dir(&self.path, target);
        result.map_err(|err| {
            if err.kind() == io::ErrorKind::AlreadyExists || fs::symlink_metadata(target).is_ok() {
                error(
                    "RELAY_BUNDLE_OUTPUT_EXISTS",
                    "bundle output directory already exists",
                )
            } else {
                err.into()
            }
        })?;
        self.published = true;
        Ok(())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if !self.published {
            for file in &self.created {
                let _ = fs::remove_file(file);
            }
            #[cfg(windows)]
            if let Some(handle) = self.handle.take() {
                const FILE_DISPOSITION_INFO: i32 = 4;
                if set_file_info(&handle, FILE_DISPOSITION_INFO, &1u8, 1).is_ok() {
                    return;
                }
            }
            let _ = fs::remove_dir(&self.path);
        }
    }
}

#[cfg(windows)]
fn open_staged_dir(path: &Path) -> RelayResult<File> {
    const GENERIC_READ: u32 = 0x8000_0000;
    const DELETE: u32 = 0x0001_0000;
    let handle = OpenOptions::new()
        .access_mode(GENERIC_READ | DELETE)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = handle.metadata()?;
    if is_link(&meta) || !meta.is_dir() {
        return Err(unsafe_path());
    }
    Ok(handle)
}

#[cfg(windows)]
fn set_file_info<T>(file: &File, class: i32, data: &T, bytes: u32) -> io::Result<()> {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetFileInformationByHandle(
            handle: *mut c_void,
            info_class: i32,
            info: *const c_void,
            bytes: u32,
        ) -> i32;
    }
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            class,
            (data as *const T).cast(),
            bytes,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(windows)]
fn rename_staged_dir(file: &File, target: &Path) -> io::Result<()> {
    use std::ffi::c_void;
    use std::mem::{offset_of, size_of};
    use std::os::windows::ffi::OsStrExt;

    const FILE_RENAME_INFO: i32 = 3;
    #[repr(C)]
    struct RenameInformation {
        flags: u32,
        root_directory: *mut c_void,
        name_bytes: u32,
        name: [u16; 32_768],
    }

    let mut info = Box::new(RenameInformation {
        flags: 0,
        root_directory: std::ptr::null_mut(),
        name_bytes: 0,
        name: [0; 32_768],
    });
    for (index, unit) in target.as_os_str().encode_wide().enumerate() {
        if unit == 0 || index >= info.name.len() - 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        info.name[index] = unit;
        info.name_bytes += size_of::<u16>() as u32;
    }
    let length = offset_of!(RenameInformation, name) as u32 + info.name_bytes;
    set_file_info(file, FILE_RENAME_INFO, &*info, length)
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn rename_new_dir(source: &Path, target: &Path) -> io::Result<()> {
    use std::ffi::{c_int, c_long, c_uint, CString};
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn syscall(number: c_long, ...) -> c_long;
    }
    const AT_FDCWD: c_int = -100;
    const RENAME_NOREPLACE: c_uint = 1;
    #[cfg(target_arch = "x86_64")]
    const SYS_RENAMEAT2: c_long = 316;
    #[cfg(target_arch = "aarch64")]
    const SYS_RENAMEAT2: c_long = 276;
    let source =
        CString::new(source.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let target =
        CString::new(target.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput)?;
    if unsafe {
        syscall(
            SYS_RENAMEAT2,
            AT_FDCWD,
            source.as_ptr(),
            AT_FDCWD,
            target.as_ptr(),
            RENAME_NOREPLACE,
        )
    } == 0
    {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(
    windows,
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
)))]
fn rename_new_dir(_source: &Path, _target: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}
