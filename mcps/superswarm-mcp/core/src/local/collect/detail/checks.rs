use crate::{App, local::call, now, sha, test_app};
use anyhow::Result;
use serde_json::{Value, json};
use std::fs;

const ID: &str = "task_11111111111111111111111111111111";
const BODY: &[u8] = b"original";

fn entry(root: &str, name: &str) -> Value {
    json!({"artifact_id":format!("{root}_{name}"), "target_root":root,"rel_path":name,
        "sha256":sha(BODY),"total_bytes":BODY.len(),"mime_type":"text/plain"})
}

fn fixture(iteration: Value) -> Result<(tempfile::TempDir, tempfile::TempDir, App, Value)> {
    let (private, app) = test_app()?;
    let external = tempfile::tempdir()?;
    let outbox = app.root().join("workspaces").join(ID).join("outbox");
    fs::create_dir_all(&outbox)?;
    let proof = outbox.join("proof.txt");
    fs::write(&proof, BODY)?;
    let mut permissions = fs::metadata(&proof)?.permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&proof, permissions)?;
    fs::write(external.path().join("proof.txt"), b"modified")?;
    fs::write(external.path().join("stable.txt"), BODY)?;
    let record = json!({"id":ID,"task_id":ID,"provider":"dot","name":"两处同名文件",
        "internal_phase":"completed","status":"completed","revision":1,"created_at":now(),
        "slot_id":"mixed_test","result":"完成","result_id":"mixed_result","iteration":iteration,
        "workspace":{"root_path":external.path(),"access":"rw","write_globs":["*.txt"]},
        "manifest":[entry("workspace","proof.txt"),entry("outbox","proof.txt"),
                    entry("workspace","stable.txt"),entry("workspace","missing.txt")]});
    app.write(|tx| tx.save_task(&record))?;
    Ok((private, external, app, record))
}

async fn query(app: &App, view: &str, verify: Option<bool>, offset: usize) -> Result<Value> {
    let mut args = json!({"task_ids":[ID],"view":view,"artifact_cursor":offset});
    if let Some(enabled) = verify {
        args["verify_checksums"] = json!(enabled);
    }
    call(app, "swarm_collect", &args).await
}

#[tokio::test]
async fn only_the_changed_workspace_item_loses_its_verified_flag() -> Result<()> {
    let (_private, external, app, record) = fixture(Value::Null)?;
    for view in ["summary", "tail", "full"] {
        let page = query(&app, view, None, 0).await?;
        let files = &page["tasks"][0]["manifest"];
        assert_eq!(files[0]["checksum_verified"], false);
        assert_eq!(files[0]["checksum_status"], "changed");
        assert_eq!(files[0]["sha256"], sha(BODY));
        assert_eq!(files[1]["checksum_verified"], true);
        assert_eq!(files[2]["checksum_verified"], true);
        assert_eq!(files[3]["checksum_status"], "missing");
        assert_eq!(files[3]["checksum_verified"], false);
        assert!(!page.to_string().contains(&sha(b"modified")));
        assert!(!page.to_string().contains("root_path"));
        let error = query(&app, view, Some(true), 2).await.unwrap_err();
        assert_eq!(crate::rpc::error_code(&error), "ARTIFACT_CHECKSUM_MISMATCH");
        let skipped = query(&app, view, Some(false), 0).await?;
        for item in skipped["tasks"][0]["manifest"].as_array().unwrap() {
            assert!(item["checksum_verified"].is_null());
            assert!(item.get("checksum_status").is_none());
        }
    }
    query(&app, "compact", None, 0).await?;
    assert!(query(&app, "compact", Some(true), 0).await.is_err());
    assert!(crate::workspace::verify_artifacts(&app, &record).is_err());
    fs::write(external.path().join("proof.txt"), BODY)?;
    fs::write(external.path().join("missing.txt"), BODY)?;
    let restored = query(&app, "summary", Some(true), 0).await?;
    assert!(
        restored["tasks"][0]["manifest"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["checksum_verified"] == true)
    );
    Ok(())
}

#[tokio::test]
async fn later_outbox_pages_are_strict_even_with_legacy_or_invalid_roots() -> Result<()> {
    let (_private, _external, app, mut record) = fixture(Value::Null)?;
    let mut legacy = entry("outbox", "proof.txt");
    legacy.as_object_mut().unwrap().remove("target_root");
    record["manifest"] = json!(
        (0..20)
            .map(|index| entry("workspace", &format!("edit{index}.txt")))
            .collect::<Vec<_>>()
    );
    record["manifest"].as_array_mut().unwrap().push(legacy);
    app.write(|tx| tx.save_task(&record))?;
    let later = query(&app, "summary", None, 20).await?;
    assert_eq!(later["tasks"][0]["manifest"][0]["checksum_verified"], true);
    for (field, value, code) in [
        ("sha256", json!(sha(b"wrong")), "ARTIFACT_CHECKSUM_MISMATCH"),
        ("rel_path", json!("lost.txt"), "WORKSPACE_NOT_FOUND"),
        ("target_root", Value::Null, "WORKSPACE_LEDGER_INVALID"),
        ("target_root", json!("unknown"), "WORKSPACE_LEDGER_INVALID"),
    ] {
        let mut invalid = record.clone();
        invalid["manifest"][20][field] = value;
        app.write(|tx| tx.save_task(&invalid))?;
        for view in ["summary", "full", "tail"] {
            let failure = query(&app, view, None, 0).await.unwrap_err();
            assert_eq!(crate::rpc::error_code(&failure), code);
        }
    }
    Ok(())
}

#[tokio::test]
async fn iteration_best_uses_the_same_outbox_root_rules_as_verification() -> Result<()> {
    let (_private, _external, app, mut record) =
        fixture(json!({"group_id":"root_checks","round_index":1}))?;
    let select = json!({
        "action":"mark_iteration_best", "iteration_group_id":"root_checks",
        "task_id":ID, "artifact_id":"root_proof",
    });
    for target_root in [
        Some(Value::Null),
        Some(json!("workspace")),
        Some(json!("outbox")),
        None,
    ] {
        let mut proof = entry("outbox", "proof.txt");
        proof["artifact_id"] = json!("root_proof");
        match &target_root {
            Some(root) => proof["target_root"] = root.clone(),
            None => {
                proof.as_object_mut().unwrap().remove("target_root");
            }
        }
        record["manifest"] = json!([proof]);
        app.write(|tx| tx.save_task(&record))?;
        let marked = call(&app, "pool_manage", &select).await;
        if target_root.is_none_or(|root| root == "outbox") {
            let best = marked?;
            assert_eq!(best["best"]["best_artifact_id"], "root_proof");
        } else {
            assert_eq!(
                crate::rpc::error_code(&marked.unwrap_err()),
                "ARTIFACT_NOT_IMMUTABLE"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn read_grants_cannot_verify_a_publication_after_write_access_is_lost() -> Result<()> {
    let (_private, _external, app, mut record) = fixture(Value::Null)?;
    record["workspace"]["read_globs"] = json!(["*.txt"]);
    record["workspace"]["write_globs"] = json!([]);
    app.write(|tx| tx.save_task(&record))?;
    let result = query(&app, "summary", None, 1).await?;
    let items = &result["tasks"][0]["manifest"];
    assert_eq!(items[0]["checksum_verified"], true);
    assert_eq!(items[1]["checksum_verified"], false);
    assert_eq!(items[1]["checksum_status"], "unavailable");
    let failure = query(&app, "summary", Some(true), 1).await.unwrap_err();
    assert_eq!(crate::rpc::error_code(&failure), "WORKSPACE_OUT_OF_BOUNDS");
    Ok(())
}
