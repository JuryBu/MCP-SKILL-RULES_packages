use super::{App, lock};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, WAIT_TIMEOUT};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_SIZE,
    FindCloseChangeNotification, FindFirstChangeNotificationW,
};
use windows_sys::Win32::System::Threading::WaitForSingleObject;

pub(super) struct Watch(isize);

impl Watch {
    pub(super) fn start(root: &Path) -> Option<Self> {
        let name: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
        let filter =
            FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_SIZE;
        let handle = unsafe { FindFirstChangeNotificationW(name.as_ptr(), 1, filter) };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            None
        } else {
            Some(Self(handle as isize))
        }
    }

    pub(super) fn changed(&self) -> bool {
        unsafe { WaitForSingleObject(self.0 as _, 0) != WAIT_TIMEOUT }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        unsafe { FindCloseChangeNotification(self.0 as _) };
    }
}

pub(crate) struct FileBatch<'app>(&'app App);

impl<'app> FileBatch<'app> {
    pub(crate) fn begin(app: &'app App) -> anyhow::Result<Self> {
        let mut meter = lock(app)?;
        if meter.watch.take().is_none_or(|watch| watch.changed()) {
            meter.stamp = None;
        }
        Ok(Self(app))
    }
}

impl Drop for FileBatch<'_> {
    fn drop(&mut self) {
        if let Ok(mut meter) = lock(self.0) {
            meter.watch = Watch::start(&self.0.root().join("workspaces"));
            if meter.watch.is_none() || std::thread::panicking() {
                meter.stamp = None;
            }
        }
    }
}
