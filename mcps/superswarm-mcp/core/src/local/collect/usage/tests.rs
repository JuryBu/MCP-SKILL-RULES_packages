use super::*;
use crate::local::call;
use crate::{App, test_app};
use anyhow::bail;
use serde_json::{Value, json};

fn completed(provider: &str, stamp: u64) -> Value {
    json!({"provider": provider, "status": "completed", "completed_at": stamp})
}

#[test]
fn writes_keep_pool_history_and_calibration_in_the_same_snapshot() -> Result<()> {
    let (_dir, app) = test_app()?;
    let mut older = completed("dot", 10);
    older["gateway_visible_tokens_floor"] = json!(u64::MAX);
    older["active_agent_seconds"] = json!(0.00049);
    let mut newer = completed("dot", 20);
    newer["gateway_visible_tokens_floor"] = json!(1);
    newer["active_agent_seconds"] = json!(0.00049);
    app.write(|tx| {
        tx.put("usage:a", &older)?;
        tx.put("usage:b", &newer)?;
        tx.put("usage:b", &newer)
    })?;
    let aborted: Result<()> = app.write(|tx| {
        tx.del("usage:a")?;
        tx.put("usage:c", &completed("gemini_web", 30))?;
        bail!("ABORT")
    });
    assert!(aborted.is_err());
    app.read(|before| {
        let usage = pool_totals(before)?;
        assert_eq!(usage["dot"]["gateway_visible_tokens_floor"], Value::Null);
        assert_eq!(usage["dot"]["active_agent_seconds"], 0.0);
        assert_eq!(usage["dot"]["timed_tasks"], 2);
        assert_eq!(usage["dot"]["records"], 2);
        assert_eq!(usage["gemini_web"]["records"], 0);
        assert_eq!(calibration(before)?.work[0].seconds(), Some(0.00098));
        assert_eq!(
            history_page(before, "all", HistoryWindow::All, 0, 2)?.keys,
            ["usage:b", "usage:a"]
        );
        app.write(|tx| {
            tx.put("usage:b", &completed("gemini_web", 40))?;
            tx.del("usage:nonexistent")
        })?;
        assert_eq!(pool_totals(before)?, usage);
        assert_eq!(
            history_page(before, "dot", HistoryWindow::All, 0, 2)?.keys,
            ["usage:b", "usage:a"]
        );
        Ok(())
    })?;
    app.read(|tx| {
        let usage = pool_totals(tx)?;
        assert_eq!(usage["dot"]["gateway_visible_tokens_floor"], u64::MAX);
        assert_eq!(usage["gemini_web"]["records"], 1);
        assert_eq!(
            history_page(tx, "gemini_web", HistoryWindow::Epoch(30..41), 0, 2)?.keys,
            ["usage:b"]
        );
        assert_eq!(calibration(tx)?.work[0].seconds(), Some(0.00049));
        Ok(())
    })?;
    app.write(|tx| tx.del("usage:a"))?;
    assert_eq!(app.read(|tx| pool_totals(tx))?["dot"]["timed_tasks"], 0);
    assert_eq!(
        app.read(|tx| pool_totals(tx))?["dot"]["gateway_visible_tokens_floor"],
        Value::Null
    );
    Ok(())
}

fn legacy_write(app: &App, key: &str, record: &Value, without_index: bool) -> Result<()> {
    let writer = app.database.begin_write()?;
    if without_index {
        writer.delete_table(DERIVED)?;
    }
    let encoded = serde_json::to_vec(record)?;
    writer
        .open_table(RECORDS)?
        .insert(key, encoded.as_slice())?;
    writer.commit()?;
    Ok(())
}

#[test]
fn reopening_rebuilds_from_legacy_rows_even_if_a_stale_index_exists() -> Result<()> {
    let (dir, app) = test_app()?;
    let config = (*app.config).clone();
    let original = completed("dot", 100);
    legacy_write(&app, "usage:legacy", &original, true)?;
    drop(app);
    let app = App::open(dir.path(), config.clone())?;
    assert_eq!(app.read(|tx| pool_totals(tx))?["dot"]["records"], 1);
    assert_eq!(app.read(|tx| tx.require("usage:legacy"))?, original);

    let replacement = completed("gemini_web", 300);
    legacy_write(&app, "usage:legacy", &replacement, false)?;
    legacy_write(&app, "usage:another", &completed("dot", 200), false)?;
    drop(app);
    let app = App::open(dir.path(), config)?;
    app.read(|tx| {
        assert_eq!(tx.require("usage:legacy")?, replacement);
        assert_eq!(pool_totals(tx)?["dot"]["records"], 1);
        assert_eq!(
            history_page(tx, "gemini_web", HistoryWindow::All, 0, 10)?.keys,
            ["usage:legacy"]
        );
        assert_eq!(export_keys(tx, Some("dot"), None, 101, 10)?, ["another"]);
        Ok(())
    })
}

#[test]
fn indexed_history_and_both_export_paths_match_the_legacy_sort_and_filter() -> Result<()> {
    let (_dir, app) = test_app()?;
    app.write(|tx| {
        for index in 0..108_u64 {
            let name = format!("usage:row_{index:03}");
            tx.put(&name, &completed("dot", 1_000 + index % 7))?;
        }
        tx.put("usage:reversed_z", &completed("dot", 2_001))?;
        tx.put("usage:reversed_a", &completed("dot", 2_002))?;
        tx.put("usage:tick_zero", &completed("dot", 0))?;
        tx.put(
            "usage:no_time",
            &json!({"provider": "dot", "status": "failed"}),
        )?;
        tx.put("usage:other_provider", &completed("other", 2_003))?;
        tx.put(
            "usage:active",
            &json!({"provider": "dot", "status": "running", "completed_at": 2_004}),
        )
    })?;
    app.read(|tx| {
        let raw = tx.scan(PREFIX)?;
        for since in [0, 1, 2_001, u64::MAX] {
            let expected: Vec<_> = raw
                .iter()
                .filter_map(|(key, record)| {
                    let id = key.strip_prefix(PREFIX)?;
                    (id > "reversed_a"
                        && record["provider"] == "dot"
                        && record["completed_at"].as_u64().unwrap_or_default() >= since)
                        .then_some(id.to_owned())
                })
                .take(21)
                .collect();
            assert_eq!(
                export_keys(tx, Some("dot"), Some("reversed_a"), since, 21)?,
                expected
            );
        }
        assert_eq!(
            history_page(tx, "all", HistoryWindow::Epoch(0..1_000), 0, 20)?.keys,
            ["usage:tick_zero"]
        );
        for offset in [0, 80] {
            let bounds = 1_000..2_004;
            let mut expected: Vec<_> = raw
                .iter()
                .filter_map(|(key, record)| {
                    let stamp = record["completed_at"].as_u64()?;
                    (record["status"] == "completed" && bounds.contains(&stamp))
                        .then_some((stamp, key))
                })
                .collect();
            expected.sort_unstable_by(|left, right| {
                right.0.cmp(&left.0).then_with(|| left.1.cmp(right.1))
            });
            let found = history_page(tx, "all", HistoryWindow::Epoch(bounds), offset, 20)?;
            assert_eq!(found.totals.records, expected.len() as u64);
            assert_eq!(
                found.keys,
                expected
                    .into_iter()
                    .skip(offset)
                    .take(20)
                    .map(|(_, key)| key.clone())
                    .collect::<Vec<_>>()
            );
        }
        Ok(())
    })
}

#[tokio::test]
async fn public_local_calls_keep_default_flags_and_the_id_cursor() -> Result<()> {
    let (_dir, app) = test_app()?;
    app.write(|tx| {
        for (id, stamp) in [("a", 9), ("b", 7), ("c", 8), ("d", 1)] {
            let mut row = completed("dot", stamp);
            row["task_id"] = json!(id);
            tx.put(&format!("usage:{id}"), &row)?;
        }
        Ok(())
    })?;
    let status = call(&app, "pool_status", &json!({})).await?;
    assert_eq!(status["usage"]["dot"]["records"], 4);
    assert!(status.get("slots").is_none());
    let no_usage = call(&app, "pool_status", &json!({"include_usage": false})).await?;
    assert!(no_usage.get("usage").is_none());
    let first = call(
        &app,
        "pool_manage",
        &json!({"action": "export_usage", "since": 7, "limit": 1}),
    )
    .await?;
    assert_eq!(first["records"][0]["task_id"], "a");
    assert_eq!(first["next_cursor"], "a");
    let next = call(
        &app,
        "pool_manage",
        &json!({"action": "export_usage", "since": 7, "after": "a", "limit": 2}),
    )
    .await?;
    assert_eq!(next["records"][0]["task_id"], "b");
    assert_eq!(next["records"][1]["task_id"], "c");
    assert_eq!(next["next_cursor"], Value::Null);
    Ok(())
}
