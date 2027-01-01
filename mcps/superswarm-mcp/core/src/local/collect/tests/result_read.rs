use super::{fixture, rpc, rpc_with_id};
use crate::{App, now, sha, test_app};
use anyhow::{Context, Result};
use serde_json::{Value, json};

fn seed(app: &App, index: usize, result: Value) -> Result<String> {
    let mut task = fixture(index, now());
    let id = task["id"].as_str().unwrap().to_string();
    task["name"] = json!("正文回归");
    task["manifest"] = json!([]);
    task["iteration"] = Value::Null;
    task["result"] = result;
    task["internal_phase"] = json!("completed");
    task["status"] = json!("completed");
    task["result_id"] = json!(format!("result_{index}"));
    app.write(|tx| tx.save_task(&task))?;
    app.write(|tx| {
        tx.put(
            &format!("usage:{id}"),
            &json!({"usage_basis":"x".repeat(1680)}),
        )
    })?;
    Ok(id)
}

async fn read_all(app: &App, mut args: Value, raw: &str, req: Value) -> Result<usize> {
    let mut output = String::new();
    let mut count = 0;
    loop {
        let reply = rpc_with_id(app, args.clone(), req.clone()).await?;
        assert!(reply.to_string().len() <= 9_600);
        let page = &reply["result"]["structuredContent"];
        assert_eq!(page["ok"], true, "{page}");
        assert_eq!(page["task_id"], args["task_ids"][0]);
        assert_eq!(page["bytes"], raw.len());
        assert_eq!(page["sha256"], sha(raw));
        assert_eq!(page["offset"], output.len());
        assert_eq!(
            serde_json::from_str::<Value>(reply["result"]["content"][0]["text"].as_str().unwrap())?,
            *page
        );
        let chunk = page["result"].as_str().context("no body")?;
        assert!(!chunk.is_empty());
        output.push_str(chunk);
        count += 1;
        assert!(raw.starts_with(&output));
        if page["next_result_cursor"].is_null() {
            break;
        }
        args["result_cursor"] = page["next_result_cursor"].clone();
    }
    assert_eq!(output, raw);
    Ok(count)
}

#[tokio::test]
async fn both_reported_lengths_are_readable_even_with_no_task_or_file_pages() -> Result<()> {
    let (_dir, app) = test_app()?;
    let mixed = [
        "前".repeat(5),
        "a".repeat(165),
        "文".repeat(310),
        "b".repeat(1805),
        "🎉".into(),
    ]
    .concat();
    let cjk = [
        "题".repeat(57),
        "a".repeat(7),
        "答".repeat(691),
        "b".repeat(65),
    ]
    .concat();
    for (index, content, bytes, chars, shown) in
        [(1, mixed, 2919, 2286, 170), (2, cjk, 2316, 820, 64)]
    {
        assert_eq!((content.len(), content.chars().count()), (bytes, chars));
        let id = seed(&app, index, json!(content))?;
        for view in ["summary", "full", "tail"] {
            let reply = rpc(
                &app,
                json!({"task_ids":[id],"view":view,"verify_checksums":true}),
            )
            .await?;
            assert!(reply.to_string().len() <= 9_600);
            let page = &reply["result"]["structuredContent"];
            let row = &page["tasks"][0];
            assert_eq!(row["result_truncated"], true, "{page}");
            assert!(page["next_cursor"].is_null() && row["next_artifact_cursor"].is_null());
            assert_eq!(row["result_ref"]["bytes"], bytes);
            assert_eq!(row["result_ref"]["sha256"], sha(&content));
            assert_eq!(row["result_ref"]["relative_to"], "data_root");
            let preview = row["result"].as_str().unwrap();
            if view == "tail" {
                assert_eq!(row["result_preview"], "tail");
                assert!(content.ends_with(preview));
            } else {
                assert_eq!(row["result_preview"], "head");
                assert!(content.starts_with(preview));
            }
            if view == "full" {
                assert_eq!(preview.chars().count(), shown);
                assert!(row["usage"]["usage_basis"].is_string());
            }
            assert_eq!(
                read_all(&app, row["result_read"].clone(), &content, json!(1)).await?,
                1
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn body_pages_are_lossless_repeatable_and_bound_to_the_original_task_and_body() -> Result<()>
{
    let (_dir, app) = test_app()?;
    let body = json!({"answer": "题🌸\"e\u{301}\r\n\\尾\u{0003}".repeat(1200)});
    let original = serde_json::to_string_pretty(&body)?;
    let first = seed(&app, 3, body.clone())?;
    let other = seed(&app, 4, body)?;
    let reply = rpc(&app, json!({"task_ids":[first],"view":"tail"})).await?;
    let args = reply["result"]["structuredContent"]["tasks"][0]["result_read"].clone();
    assert!(
        read_all(
            &app,
            args.clone(),
            &original,
            json!("编号\"\\\n".repeat(35))
        )
        .await?
            > 2
    );
    let page = rpc(&app, args.clone()).await?;
    assert_eq!(page, rpc(&app, args.clone()).await?);
    let token = &args["result_cursor"];
    let mid_character = original.find('🌸').unwrap() + 1;
    let mid_digest = sha(format!(
        "result.v1:{first}:{}:{mid_character}",
        sha(&original)
    ));
    for invalid in [
        json!({"task_ids":[first],"result_cursor":format!("{mid_character}:{mid_digest}")}),
        json!({"task_ids":[first],"result_cursor":token,"verify_checksums":true}),
        json!({"result_cursor":token}),
        json!({"task_ids":[first,other],"result_cursor":token}),
        json!({"task_ids":[other],"result_cursor":token}),
        json!({"task_ids":[first],"result_cursor":token,"cursor":0}),
        json!({"task_ids":[first],"result_cursor":token,"artifact_cursor":1}),
        json!({"task_ids":[first],"result_cursor":token,"path":"other.txt"}),
        json!({"task_ids":[first],"result_cursor":""}),
        json!({"task_ids":[first],"result_cursor":null}),
        json!({"task_ids":[first],"result_cursor":"1:wrong"}),
        json!({"task_ids":[first],"result_cursor":token.as_str().unwrap().replacen("0:", "1:", 1)}),
    ] {
        let denied = rpc(&app, invalid).await?;
        let result = &denied["result"];
        assert_eq!(result["isError"], false);
        assert_eq!(result["structuredContent"]["ok"], false);
        assert!(result["structuredContent"].get("result").is_none());
        assert!(!denied.to_string().contains("other.txt"));
    }
    let replacement = seed(&app, 3, json!("changed"))?;
    assert_eq!(replacement, first);
    let stale = rpc(&app, args.clone()).await?;
    assert_eq!(
        stale["result"]["structuredContent"]["error"]["code"],
        "RESULT_CHANGED"
    );
    app.write(|tx| {
        let key = format!("task:{first}");
        let mut task = tx.require(&key)?;
        task["purpose"] = json!("speed_sample");
        tx.put(&key, &task)
    })?;
    let hidden = rpc(&app, args).await?;
    assert_eq!(
        hidden["result"]["structuredContent"]["error"]["code"],
        "TASK_NOT_FOUND"
    );
    Ok(())
}

#[tokio::test]
async fn oversized_collect_ids_do_not_overflow_rejections_or_hide_the_next_request() -> Result<()> {
    let (_dir, app) = test_app()?;
    let id = seed(&app, 8, json!("done"))?;
    let args = json!({"task_ids":[id],"result_cursor":"invalid"});
    for identifier in ["x".repeat(9600), "\u{0002}".repeat(1600)] {
        let response = rpc_with_id(&app, args.clone(), json!(identifier)).await?;
        assert!(response.to_string().len() <= 9_600);
        assert_eq!(response["error"]["code"], -32600);
        assert!(response["id"].is_null());
    }
    let response = rpc(&app, json!({"task_ids":[id]})).await?;
    assert_eq!(
        response["result"]["structuredContent"]["tasks"][0]["result"],
        "done"
    );
    Ok(())
}

#[tokio::test]
async fn reason_codes_follow_the_rows_not_input_positions() -> Result<()> {
    let (_dir, app) = test_app()?;
    let mut ids = Vec::new();
    for (index, reason) in ["PARTIAL_DELIVERY", "private", "NEEDS_LOCAL_VERIFICATION"]
        .iter()
        .enumerate()
    {
        let mut record = fixture(index, now());
        record["internal_phase"] = json!("failed");
        record["status"] = json!("failed");
        record["error"] =
            json!({"stage":"worker_release","code":"TASK_FAILED","reason_code":reason});
        record["manifest"] = json!([]);
        record["progress"] = Value::Null;
        app.write(|tx| tx.save_task(&record))?;
        ids.push(record["id"].clone());
    }
    let batch = json!([ids[0], "", ids[0], "missing", ids[1], ids[2]]);
    let first = rpc(&app, json!({"task_ids":batch,"view":"compact","limit":5})).await?;
    let page = &first["result"]["structuredContent"];
    assert_eq!(page["columns"].as_array().unwrap().len(), 13);
    assert_eq!(page["rows"].as_array().unwrap().len(), 2);
    assert_eq!(page["reason_codes"], json!(["PARTIAL_DELIVERY", null]));
    assert_eq!(page["next_cursor"], 5);
    assert!(!page.to_string().contains("private"));
    let second = rpc(&app, json!({"task_ids":batch,"view":"compact","cursor":5})).await?;
    assert_eq!(
        second["result"]["structuredContent"]["reason_codes"],
        json!(["NEEDS_LOCAL_VERIFICATION"])
    );
    for count in [0, 17] {
        let invalid = rpc(&app, json!({"task_ids":vec![ids[0].clone();count]})).await?;
        let error = &invalid["result"]["structuredContent"]["error"];
        assert_eq!(error["code"], "INVALID_ARGUMENT");
        assert!(
            error["suggested_action"]
                .as_str()
                .unwrap()
                .contains("1 至 16")
        );
    }
    Ok(())
}
