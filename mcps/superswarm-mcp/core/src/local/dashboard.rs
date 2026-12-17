mod history;

use super::pool;
use crate::sampling::{calibration, samples};
use crate::{App, now, sha};
use anyhow::Result;
use serde_json::{Value, json};

fn label(item: &Value, field: &str) -> String {
    sha(item[field].as_str().unwrap_or_default())[..8].to_owned()
}

pub(crate) fn snapshot(
    app: &App,
    period: &str,
    page: usize,
    provider: &str,
    live: bool,
) -> Result<Value> {
    app.read(|tx| {
        let stamp = now();
        let mut active = Vec::new();
        let pool = pool::Pool::load_observing(app, tx, |task| {
            if active.len() >= 40 || !crate::active(task) { return; }
            let Some(source) = task["provider"].as_str().filter(|source| pool::PROVIDERS.contains(source)) else { return; };
            active.push(json!({
                "id": &sha(task["task_id"].as_str().unwrap_or_default())[..10],
                "provider":source, "account":label(task, "slot_id"),
                "phase":crate::phase(task), "created_at":task["created_at"].as_u64(),
                "artifacts":task["manifest"].as_array().map_or(0,Vec::len)
            }));
        })?;
        let mut accounts = Vec::new();
        for account in pool.observed_accounts(tx) {
            let account = account?;
            let Some(source) = account["provider"].as_str().filter(|source| pool::PROVIDERS.contains(source)) else { continue; };
            accounts.push(json!({
                "id":label(&account, "principal_id"),
                "provider":source,
                "quota_observation":account["quota_observation"],
                "enabled":account["enabled"] == true,
                "cooldown_until":account["cooldown_until"].as_u64(),
                "held_units":account["held_units"],
                "soft_cap":account["soft_cap"], "hard_cap":account["hard_cap"],
                "soft_free":account["soft_free"], "hard_free":account["hard_free"]
            }));
        }
        let runners = pool.runners_view().into_iter().map(|runner| {
            let role = match runner["machine_role"].as_str() {
                Some("training") => "training",
                Some("dev_fallback") => "dev_fallback",
                _ => "unknown"
            };
            json!({
                "id":label(&runner, "runner_id"), "role":role,
                "enabled":runner["enabled"] == true,
                "online":runner["online"], "accepting":runner["admit_new_dispatch"],
                "drain":runner["drain"], "avail_ram_mb":runner["avail_ram_mb"],
                "mem_load_pct":runner["mem_load_pct"], "browser_active_pages":runner["browser_active_pages"]
            })
        }).collect::<Vec<_>>();
        let mut response = json!({
            "at": stamp, "providers": pool::counters(&pool), "accounts":accounts, "active":active,
            "runners":runners, "ingress":pool.health_view()
        });
        if !live {
            let aliases = crate::notice::account_aliases(tx, &pool.accounts)?;
            response["history"] = history::report(tx, period, page, provider, stamp, &aliases, &pool.catalog("dot"))?;
            response["calibration"] = calibration::view(app, tx, &samples(tx, 0)?)?;
        }
        Ok(response)
    })
}
