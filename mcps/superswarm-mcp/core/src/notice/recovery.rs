use super::{Notice, RETRY_DELAYS_MS, State, load_notice, reschedule, transport};
use crate::{App, ident, now};
use anyhow::Result;
use serde_json::Value;
use std::sync::{Arc, Mutex, Weak};

const PREFIX: &str = "notice:";
const PAGE_SIZE: usize = 64;

struct Scan {
    owner: Weak<Value>,
    after: Option<String>,
}

static SCANS: Mutex<Vec<Scan>> = Mutex::new(Vec::new());

fn retry_at(notice: &Notice, settings: &transport::Settings, stamp: u64) -> Option<u64> {
    if notice.state != State::OutcomeUnknown
        || notice.receipt_unconfirmed
        || notice.in_flight.is_some()
        || notice.next_attempt_at.is_some()
        || notice.receipt.is_some()
        || notice.last_failure.as_deref() != Some("NOTICE_RECEIPT_UNCONFIRMED")
    {
        return None;
    }
    let original = notice.route.as_ref()?;
    if settings.route(notice.request.as_ref()?).as_ref() != Some(original) {
        return None;
    }
    let delay = RETRY_DELAYS_MS.get(notice.attempts.checked_sub(1)?)?;
    Some(stamp.max(notice.last_attempt_at?.saturating_add(*delay)))
}

pub(super) fn adopt_legacy(app: &App, settings: &transport::Settings) -> Result<()> {
    let owner = Arc::downgrade(&app.config);
    let after = {
        let mut scans = SCANS
            .lock()
            .map_err(|_| anyhow::anyhow!("NOTICE_SCAN_LOCK_FAILED"))?;
        scans.retain(|scan| scan.owner.strong_count() != 0);
        scans
            .iter()
            .find(|scan| scan.owner.ptr_eq(&owner))
            .map_or_else(|| Some(PREFIX.to_owned()), |scan| scan.after.clone())
    };
    let Some(after) = after else {
        return Ok(());
    };
    let stamp = now();
    let (next, candidates) = app.read(|tx| {
        let page = tx.page(PREFIX, &after, PAGE_SIZE)?;
        let next = if page.len() == PAGE_SIZE {
            page.last().map(|(key, _)| key.clone())
        } else {
            None
        };
        let candidates = page
            .into_iter()
            .filter_map(|(key, value)| {
                let task_id = key.strip_prefix(PREFIX).filter(|id| ident(id))?;
                let notice: Notice = serde_json::from_value(value).ok()?;
                if !notice.has_identity(task_id) {
                    return None;
                }
                retry_at(&notice, settings, stamp)?;
                Some(notice.task_id)
            })
            .collect::<Vec<_>>();
        Ok((next, candidates))
    })?;
    if !candidates.is_empty() {
        app.write(|tx| {
            for task_id in candidates {
                let mut notice = load_notice(tx, &task_id)?;
                if let Some(stamp) = retry_at(&notice, settings, stamp) {
                    notice.receipt_unconfirmed = true;
                    notice.next_attempt_at = Some(stamp);
                    reschedule(tx, &notice, None)?;
                }
            }
            Ok(())
        })?;
    }
    let mut scans = SCANS
        .lock()
        .map_err(|_| anyhow::anyhow!("NOTICE_SCAN_LOCK_FAILED"))?;
    if let Some(scan) = scans.iter_mut().find(|scan| scan.owner.ptr_eq(&owner)) {
        if scan.after.as_ref() == Some(&after) {
            scan.after = next;
        }
    } else {
        scans.push(Scan { owner, after: next });
    }
    Ok(())
}
