use anyhow::{Result, ensure};
use serde_json::Value;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::SystemTime,
};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

const MAX_CONTROL_BYTES: u64 = 16 * 1024;

#[derive(PartialEq, Eq)]
struct Stamp {
    modified: SystemTime,
    len: u64,
}

impl Stamp {
    fn of(metadata: fs::Metadata) -> std::io::Result<Self> {
        Ok(Self {
            modified: metadata.modified()?,
            len: metadata.len(),
        })
    }
}

pub(in crate::gateway) struct Endpoint {
    stamp: Stamp,
    pub(in crate::gateway) port: u16,
    pub(in crate::gateway) secret: Zeroizing<String>,
}

impl Endpoint {
    fn load(root: &Path, marker: &Path, stamp: Stamp) -> Result<Self> {
        let file = fs::File::open(marker)?;
        ensure!(Stamp::of(file.metadata()?)? == stamp, "CONTROL_CHANGED");
        let mut bytes = Vec::new();
        file.take(MAX_CONTROL_BYTES + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 == stamp.len, "CONTROL_CHANGED");
        let endpoint: Value = serde_json::from_slice(&bytes)?;
        let port = super::super::port(&endpoint, "port", 0)?;
        ensure!(port != 0, "INVALID_PORT");
        let secret = Zeroizing::new(crate::platform::read_control_key(
            root,
            crate::text(&endpoint, "secret")?,
        )?);
        ensure!(
            Stamp::of(fs::metadata(marker)?)? == stamp,
            "CONTROL_CHANGED"
        );
        Ok(Self {
            stamp,
            port,
            secret,
        })
    }
}

pub(in crate::gateway) struct ControlCache {
    root: PathBuf,
    marker: PathBuf,
    cached: Mutex<Option<Arc<Endpoint>>>,
}

impl ControlCache {
    pub(super) fn new(root: &Path) -> Self {
        Self {
            root: root.to_owned(),
            marker: root.join("state/control.json"),
            cached: Mutex::new(None),
        }
    }

    pub(in crate::gateway) async fn endpoint(&self) -> Result<Arc<Endpoint>> {
        let mut cached = self.cached.lock().await;
        let stamp = match tokio::fs::metadata(&self.marker).await.and_then(Stamp::of) {
            Ok(stamp) => stamp,
            Err(error) => {
                cached.take();
                return Err(error.into());
            }
        };
        if let Some(endpoint) = cached.as_ref().filter(|endpoint| endpoint.stamp == stamp) {
            return Ok(Arc::clone(endpoint));
        }
        cached.take();
        ensure!(stamp.len <= MAX_CONTROL_BYTES, "CONTROL_TOO_LARGE");
        let root = self.root.clone();
        let marker = self.marker.clone();
        let endpoint = Arc::new(
            tokio::task::spawn_blocking(move || Endpoint::load(&root, &marker, stamp)).await??,
        );
        *cached = Some(Arc::clone(&endpoint));
        Ok(endpoint)
    }

    pub(in crate::gateway) async fn invalidate(&self, used: &Weak<Endpoint>) {
        let mut cached = self.cached.lock().await;
        if cached
            .as_ref()
            .is_some_and(|current| Arc::as_ptr(current) == used.as_ptr())
        {
            cached.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn publish(app: &crate::App, port: u16, secret: &str) -> Result<()> {
        let bytes = serde_json::to_vec(&json!({
            "port": port,
            "secret": crate::platform::seal(app, secret.as_bytes())?,
        }))?;
        fs::write(app.root().join("state/control.json"), bytes)?;
        Ok(())
    }

    #[tokio::test]
    async fn cache_reuses_current_endpoint_and_invalidates_by_generation() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let app = crate::App::open(directory.path(), json!({}))?;
        let cache = ControlCache::new(app.root());
        publish(&app, 8_100, "first synthetic credential")?;
        let first = cache.endpoint().await?;
        assert!(Arc::ptr_eq(&first, &cache.endpoint().await?));
        let late = Arc::downgrade(&first);
        drop(first);

        publish(
            &app,
            8_101,
            "second synthetic credential with a different marker length",
        )?;
        let current = cache.endpoint().await?;
        assert_eq!(current.port, 8_101);
        assert!(current.secret.as_str().starts_with("second"));
        assert!(late.upgrade().is_none());
        cache.invalidate(&late).await;
        assert!(Arc::ptr_eq(&current, &cache.endpoint().await?));

        let rejected = Arc::downgrade(&current);
        drop(current);
        cache.invalidate(&rejected).await;
        assert!(rejected.upgrade().is_none());
        let fresh = cache.endpoint().await?;
        assert_ne!(Arc::as_ptr(&fresh), rejected.as_ptr());

        let removed = Arc::downgrade(&fresh);
        drop(fresh);
        fs::remove_file(&cache.marker)?;
        assert!(cache.endpoint().await.is_err());
        assert!(removed.upgrade().is_none());
        Ok(())
    }
}
