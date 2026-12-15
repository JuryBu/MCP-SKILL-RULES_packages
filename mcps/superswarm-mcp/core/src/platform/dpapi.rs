use anyhow::{Result, bail, ensure};
use std::{ptr, slice};
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
};
use zeroize::{Zeroize, Zeroizing};

struct LocalBlob(CRYPT_INTEGER_BLOB);

impl LocalBlob {
    fn new() -> Self {
        Self(CRYPT_INTEGER_BLOB::default())
    }

    fn bytes(&self) -> Result<&[u8]> {
        ensure!(
            !self.0.pbData.is_null() && self.0.cbData != 0,
            "MASTER_KEY_DPAPI_EMPTY"
        );
        Ok(unsafe { slice::from_raw_parts(self.0.pbData, self.0.cbData as usize) })
    }
}

impl Drop for LocalBlob {
    fn drop(&mut self) {
        if !self.0.pbData.is_null() {
            unsafe {
                slice::from_raw_parts_mut(self.0.pbData, self.0.cbData as usize).zeroize();
                LocalFree(self.0.pbData.cast());
            }
        }
    }
}

fn input(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    }
}

pub(super) fn protect(key: &[u8; 32]) -> Result<Vec<u8>> {
    let mut output = LocalBlob::new();
    let success = unsafe {
        CryptProtectData(
            &input(key),
            ptr::null(),
            ptr::null(),
            ptr::null(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output.0,
        )
    };
    if success == 0 {
        bail!("MASTER_KEY_DPAPI_PROTECT_FAILED");
    }
    Ok(output.bytes()?.to_vec())
}

pub(super) fn unprotect(bytes: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    let mut output = LocalBlob::new();
    let success = unsafe {
        CryptUnprotectData(
            &input(bytes),
            ptr::null_mut(),
            ptr::null(),
            ptr::null(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output.0,
        )
    };
    if success == 0 {
        bail!("MASTER_KEY_DPAPI_UNPROTECT_FAILED");
    }
    let plain = output.bytes()?;
    ensure!(plain.len() == 32, "MASTER_KEY_INVALID");
    let mut key = Zeroizing::new([0; 32]);
    key.copy_from_slice(plain);
    Ok(key)
}
