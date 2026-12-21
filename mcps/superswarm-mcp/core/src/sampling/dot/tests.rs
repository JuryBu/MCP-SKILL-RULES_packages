use super::*;
use serde_json::json;

fn probe(kind: &str, role: &str, order: &str, target: u64) -> Value {
    json!({
        "sample_kind": kind,
        "sample_role": role,
        "sample_order": order,
        "target_tokens": target
    })
}

fn with_v2(mut task: Value) -> Value {
    task["sample_prompt_version"] = json!(3);
    task["tokenizer_version"] = json!("tok_est_v2");
    task
}

fn progress(task: &mut Value, summary: &str, percent: u64, elapsed: Option<u64>) {
    step(
        task,
        "report_progress",
        &json!({"summary":summary,"percent":percent}),
        elapsed,
    )
    .unwrap();
}

fn ready(task: &mut Value) {
    progress(task, READY, 5, None);
}

fn complete(task: &mut Value, result: &str, elapsed: Option<u64>) {
    step(task, "complete_task", &json!({"result":result}), elapsed).unwrap();
}

fn han(offset: u32, count: u32) -> String {
    (offset..offset + count)
        .map(|index| char::from_u32(0x4e00 + (index * 7919) % 20_000).unwrap())
        .collect()
}

fn payload(body: &str, marker: &str) -> String {
    format!("{body}\n{marker}")
}

fn result(role: &str, order: &str, target: u64, body: &str, elapsed: Option<u64>) -> Value {
    let mut task = probe("dot_result_long", role, order, target);
    ready(&mut task);
    let marker = if role == "short" { END_SHORT } else { END_LONG };
    complete(&mut task, &payload(body, marker), elapsed);
    task["measurement"].take()
}

fn runtime_probe(kind: &str, role: &str) -> Value {
    let mut task = probe(kind, role, "SL", 6000);
    task["model"] = json!("GPT-6.2 Astra");
    task["requested_runtime"] = json!({
        "requested_model": "GPT-6.2 Astra",
        "requested_effort": "ultra",
        "provider": "dot",
        "subagent_count": 1
    });
    task
}

fn sol_without_requested_effort(kind: &str, role: &str) -> Value {
    let mut task = probe(kind, role, "SL", 6000);
    task["model"] = json!("gpt-6.2-sol");
    task["requested_runtime"] = json!({"model":"gpt-6.2-sol","effort":null});
    task
}

#[test]
fn progress_uses_reported_aliases_and_distinguishes_seats_from_subagents() {
    let mut task = runtime_probe("dot_progress_diff", "single");
    observe_runtime(
        &mut task,
        &json!({
            "summary": READY,
            "verified_runtime": {
                "model": "UNKNOWN", "verified_model": "gpt-6.2-astra",
                "effort": " unknown ", "verified_effort": "Ultra",
                "subagent_count": "unknown"
            }
        }),
        false,
    );
    assert_eq!(task["sample_model_reported"], true);
    assert_eq!(task["sample_verified_effort"], "ultra");
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_fault"], Value::Null);
    assert_eq!(
        task["sample_runtime_evidence"]["ready"]["missing_fields"],
        json!(["subagent_count"])
    );
    observe_runtime(
        &mut task,
        &json!({"percent":35,"verified_runtime":{"verified_subagent_count":0}}),
        false,
    );
    observe_runtime(&mut task, &json!({"result":DONE}), true);
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(
        task["sample_runtime_evidence"]["progress_35"]["matched_fields"],
        json!(["subagent_count"])
    );
    assert_eq!(
        task["sample_runtime_evidence"]["terminal"]["missing_fields"],
        json!(["model", "effort", "subagent_count"])
    );
    for percent in [35, 85] {
        observe_runtime(
            &mut task,
            &json!({"percent":percent,"verified_runtime":{
                "model":"gpt-6.2-astra","effort":"ultra","subagent_count":0
            }}),
            false,
        );
    }
    assert_eq!(task["sample_runtime_verified"], true);
}

#[test]
fn long_ready_is_not_terminal_subagent_evidence_for_either_leg() {
    for role in ["short", "long"] {
        let mut task = runtime_probe("dot_result_long", role);
        observe_runtime(
            &mut task,
            &json!({"summary":READY,"verified_runtime":{
                "model":"gpt-6.2-astra","effort":"ultra","subagent_count":1
            }}),
            false,
        );
        assert_eq!(task["sample_model_reported"], false);
        assert_eq!(task["sample_verified_effort"], Value::Null);
        assert_eq!(task["sample_runtime_verified"], false);

        let mut reported_model_only = task.clone();
        observe_runtime(
            &mut reported_model_only,
            &json!({"verified_runtime":{"verified_model":"gpt-6.2-astra"}}),
            true,
        );
        assert_eq!(reported_model_only["sample_model_reported"], true);
        assert_eq!(reported_model_only["sample_verified_effort"], Value::Null);
        assert_eq!(reported_model_only["sample_runtime_verified"], false);
        assert_eq!(
            reported_model_only["sample_runtime_evidence"]["terminal"]["missing_fields"],
            json!(["effort", "subagent_count"])
        );
        assert_eq!(reported_model_only["sample_fault"], Value::Null);

        observe_runtime(
            &mut task,
            &json!({"verified_runtime":{
                "verified_model":"gpt-6.2-astra","verified_effort":"ultra","verified_subagent_count":1
            }}),
            true,
        );
        assert_eq!(task["sample_model_reported"], true);
        assert_eq!(task["sample_verified_effort"], "ultra");
        assert_eq!(task["sample_runtime_verified"], true);
    }
}

#[test]
fn actual_model_effort_and_count_conflicts_remain_distinct() {
    for (kind, role, reported, field, model_matches, effort) in [
        (
            "dot_result_long",
            "short",
            json!({"model":"gpt-6.3-astra","effort":"ultra","subagent_count":1}),
            "model",
            false,
            "ultra",
        ),
        (
            "dot_result_long",
            "long",
            json!({"model":"gpt-6.2-astra","effort":"max","subagent_count":1}),
            "effort",
            true,
            "max",
        ),
        (
            "dot_result_long",
            "short",
            json!({"model":"gpt-6.2-astra","effort":"ultra","subagent_count":0}),
            "subagent_count",
            true,
            "ultra",
        ),
        (
            "dot_progress_diff",
            "single",
            json!({"model":"gpt-6.2-astra","effort":"ultra","subagent_count":1}),
            "subagent_count",
            true,
            "ultra",
        ),
        (
            "dot_progress_diff",
            "single",
            json!({"model":"gpt-6.2-astra","verified_model":"gpt-6.3-astra","effort":"ultra"}),
            "model",
            false,
            "ultra",
        ),
    ] {
        let mut task = runtime_probe(kind, role);
        observe_runtime(&mut task, &json!({"verified_runtime":reported}), true);
        assert_eq!(task["sample_model_reported"], model_matches);
        assert_eq!(task["sample_verified_effort"], effort);
        assert_eq!(task["sample_runtime_verified"], false);
        assert_eq!(task["sample_fault"], "runtime_mismatch");
        assert_eq!(
            task["sample_runtime_evidence"]["terminal"]["conflict_fields"],
            json!([field])
        );
    }
}

#[test]
fn unknown_and_request_fields_are_not_runtime_evidence() {
    let mut task = runtime_probe("dot_progress_diff", "single");
    task["sample_fault"] = json!("unexpected_heartbeat");
    observe_runtime(
        &mut task,
        &json!({"summary":READY,"verified_runtime":{
            "model":" Unknown ", "effort":"", "verified_subagent_count":null,
            "requested_effort":"ultra", "extra":"SYNTHETIC_UNLISTED_VALUE"
        }}),
        false,
    );
    assert_eq!(task["sample_model_reported"], false);
    assert_eq!(task["sample_verified_effort"], Value::Null);
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_fault"], "unexpected_heartbeat");
    assert_eq!(
        task["sample_runtime_evidence"]["ready"]["missing_fields"],
        json!(["model", "effort", "subagent_count"])
    );
    assert_eq!(
        task["sample_runtime_evidence"]["ready"]["conflict_fields"],
        json!([])
    );
    assert!(!task.to_string().contains("SYNTHETIC_UNLISTED_VALUE"));

    task["requested_runtime"]["requested_effort"] = Value::Null;
    observe_runtime(
        &mut task,
        &json!({"verified_runtime":{
            "model":"gpt-6.2-astra","effort":"ultra","subagent_count":0
        }}),
        true,
    );
    assert_eq!(task["sample_model_reported"], true);
    assert_eq!(task["sample_verified_effort"], "ultra");
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_fault"], "unexpected_heartbeat");
}

#[test]
fn ready_count_cannot_replace_measured_progress_counts() {
    let mut task = sol_without_requested_effort("dot_progress_diff", "single");
    let mut report = json!({"model":"gpt-6.2-sol","effort":"xhigh","subagent_count":0});
    observe_runtime(
        &mut task,
        &json!({"summary":READY,"verified_runtime":report}),
        false,
    );
    report.as_object_mut().unwrap().remove("subagent_count");
    for percent in [35, 85] {
        observe_runtime(
            &mut task,
            &json!({"percent":percent,"verified_runtime":report}),
            false,
        );
    }
    assert_eq!(task["sample_runtime_verified"], false);
}

#[test]
fn omitted_sol_effort_verifies_only_consistent_progress_reports() {
    let mut first = sol_without_requested_effort("dot_progress_diff", "single");
    observe_runtime(
        &mut first,
        &json!({"percent":35,"verified_runtime":{
            "model":"GPT-6.2 Sol","effort":"XHigh","subagent_count":0
        }}),
        false,
    );
    assert_eq!(first["sample_runtime_verified"], false);
    for (second_effort, verified, fault) in [
        ("xhigh", true, Value::Null),
        ("unknown", false, Value::Null),
        ("max", false, json!("runtime_mismatch")),
    ] {
        let mut task = first.clone();
        observe_runtime(
            &mut task,
            &json!({"percent":85,"verified_runtime":{
                "verified_model":"gpt-6.2-sol","verified_effort":second_effort,"subagent_count":0
            }}),
            false,
        );
        observe_runtime(&mut task, &json!({"result":DONE}), true);
        assert_eq!(task["sample_runtime_verified"], verified, "{second_effort}");
        assert_eq!(task["sample_fault"], fault, "{second_effort}");
        if verified {
            assert_eq!(task["sample_verified_effort"], "xhigh");
            assert!(task["requested_runtime"]["effort"].is_null());
        }
    }
}

#[test]
fn omitted_sol_effort_requires_legal_terminal_subagent_evidence_for_both_legs() {
    for role in ["short", "long"] {
        let mut ready = sol_without_requested_effort("dot_result_long", role);
        observe_runtime(
            &mut ready,
            &json!({"summary":READY,"verified_runtime":{"model":"gpt-6.2-sol","effort":"xhigh"}}),
            false,
        );
        assert_eq!(ready["sample_runtime_verified"], false);
        assert!(ready["sample_verified_effort"].is_null());
        for (efforts, verified, fault) in [
            (json!({"verified_effort":"XHIGH"}), true, Value::Null),
            (json!({}), false, Value::Null),
            (json!({"effort":"unknown"}), false, Value::Null),
            (json!({"effort":"max"}), false, json!("runtime_mismatch")),
            (
                json!({"effort":"persistent"}),
                false,
                json!("runtime_mismatch"),
            ),
            (
                json!({"effort":"fictional"}),
                false,
                json!("runtime_mismatch"),
            ),
            (
                json!({"effort":"max","verified_effort":"xhigh"}),
                false,
                json!("runtime_mismatch"),
            ),
            (
                json!({"effort":5,"verified_effort":"xhigh"}),
                false,
                json!("runtime_mismatch"),
            ),
        ] {
            let mut task = ready.clone();
            let mut actual = efforts;
            actual["model"] = json!("gpt-6.2-sol");
            actual["subagent_count"] = json!(1);
            observe_runtime(&mut task, &json!({"verified_runtime":actual}), true);
            assert_eq!(task["sample_model_reported"], true);
            assert_eq!(task["sample_runtime_verified"], verified, "{actual}");
            assert_eq!(task["sample_fault"], fault, "{actual}");
            assert_eq!(
                task["sample_verified_effort"],
                if verified {
                    json!("xhigh")
                } else {
                    Value::Null
                },
            );
        }
    }
}

#[test]
fn terminal_match_does_not_erase_a_ready_runtime_conflict_or_an_existing_fault() {
    let mut task = runtime_probe("dot_result_long", "short");
    task["sample_fault"] = json!("unexpected_heartbeat");
    observe_runtime(
        &mut task,
        &json!({"summary":READY,"verified_runtime":{"model":"gpt-6.3-astra"}}),
        false,
    );
    observe_runtime(
        &mut task,
        &json!({"verified_runtime":{
            "model":"gpt-6.2-astra","effort":"ultra","subagent_count":1
        }}),
        true,
    );
    assert_eq!(task["sample_model_reported"], true);
    assert_eq!(task["sample_runtime_verified"], false);
    assert_eq!(task["sample_fault"], "unexpected_heartbeat");
    assert_eq!(
        task["sample_runtime_evidence"]["ready"]["conflict_fields"],
        json!(["model"])
    );
}

mod receipts;

#[test]
fn progress_both_orders_pair_only_after_close() {
    let short = payload(&han(0, 170), END_SHORT);
    let long = payload(&han(1000, 2000), END_LONG);
    for order in ["SL", "LS"] {
        let mut task = probe("dot_progress_diff", "single", order, 6000);
        ready(&mut task);
        let parts = if order == "SL" {
            [(&short, 1500), (&long, 6500)]
        } else {
            [(&long, 6500), (&short, 1500)]
        };
        for (index, (text, elapsed)) in parts.into_iter().enumerate() {
            progress(&mut task, text, [35, 85][index], Some(elapsed));
        }
        assert_eq!(task["measurement"]["terminal"], false);
        let partial = pair(&task["measurement"], &Value::Null);
        assert_eq!(partial["quality_flag"], "incomplete");
        assert_eq!(partial["marginal_tps"], Value::Null);
        complete(&mut task, DONE, None);
        let aggregate = pair(&task["measurement"], &Value::Null);
        assert_eq!(aggregate["quality_flag"], "ok");
        assert_eq!(aggregate["short"]["utf8_bytes"], 510);
        assert_eq!(aggregate["long"]["utf8_bytes"], 6000);
        assert_eq!(aggregate["short"]["target_utf8_bytes"], 512);
        assert_eq!(aggregate["long"]["target_utf8_bytes"], 6000);
        assert_eq!(aggregate["long"]["target_tokens"], Value::Null);
        assert_eq!(aggregate["delta_tokens"], 1281);
        assert_eq!(aggregate["delta_ms"], 5000);
        assert_eq!(aggregate["marginal_tps"], 256.2);
        assert_eq!(aggregate["ttft_ms"], Value::Null);
        assert_eq!(aggregate["ttft_reason"], "not_observable");
        assert_eq!(
            pair(&task["measurement"], &json!({}))["quality_flag"],
            "invalid_pair"
        );
    }
}

#[test]
fn v2_progress_measures_both_legs_and_rejects_beyond_the_wire_limit() {
    let mut task = with_v2(probe("dot_progress_diff", "single", "SL", 20000));
    ready(&mut task);
    let short = payload(&format!("{}OK", han(0, 170)), END_SHORT);
    let long = payload(&format!("{}OK", han(1000, 6666)), END_LONG);
    progress(&mut task, &short, 35, Some(2000));

    let exact = payload(&"Z".repeat(SUMMARY_LIMIT - END_LONG.len() - 1), END_LONG);
    assert_eq!(exact.len(), 24576);
    let mut companion = task.clone();
    progress(&mut companion, &exact, 85, Some(10000));
    let before = task.clone();
    assert!(
        step(
            &mut task,
            "report_progress",
            &json!({"summary":format!("{exact}\n"),"percent":85}),
            Some(10000),
        )
        .is_err()
    );
    assert_eq!(task, before);

    progress(&mut task, &long, 85, Some(10000));
    complete(&mut task, DONE, None);
    let pair = pair(&task["measurement"], &Value::Null);
    assert_eq!(pair["quality_flag"], "ok");
    assert_eq!(pair["tokenizer_version"], "tok_est_v2");
    assert_eq!(pair["short"]["utf8_bytes"], 512);
    assert_eq!(pair["short"]["est_tokens"], 154);
    assert_eq!(pair["short"]["chars_per_sec"], 86.0);
    assert_eq!(pair["long"]["utf8_bytes"], 20000);
    assert_eq!(pair["long"]["est_tokens"], 6000);
    assert_eq!(pair["long"]["elapsed_ms"], 10000);
    assert_eq!(pair["delta_chars"], 6496);
    assert_eq!(pair["marginal_cps"], 812.0);
    assert_eq!(pair["marginal_tps"], 730.75);
}

#[test]
fn v2_spec_enforces_byte_target_range_and_cannot_change_mid_sample() {
    for (target, accepted) in [(1023, false), (1024, true), (20000, true), (20001, false)] {
        let mut task = with_v2(probe("dot_progress_diff", "single", "SL", target));
        let ready = json!({"summary":READY,"percent":5});
        assert_eq!(
            step(&mut task, "report_progress", &ready, None).is_ok(),
            accepted
        );
        if accepted {
            task["tokenizer_version"] = json!("tok_est_v1");
            assert!(step(&mut task, "report_progress", &ready, None).is_err());
        }
    }
}

#[test]
fn independent_results_pair_in_chronological_order() {
    for order in ["SL", "LS"] {
        let short = result("short", order, 600, &han(0, 500), Some(2000));
        let long = result("long", order, 5000, &han(1000, 4000), Some(9000));
        let (first, second) = if order == "SL" {
            (&short, &long)
        } else {
            (&long, &short)
        };
        let aggregate = pair(first, second);
        assert_eq!(aggregate["quality_flag"], "ok");
        assert_eq!(aggregate["short"]["est_tokens"], 350);
        assert_eq!(aggregate["long"]["est_tokens"], 2800);
        assert_eq!(aggregate["delta_tokens"], 2450);
        assert_eq!(aggregate["delta_ms"], 7000);
        assert_eq!(aggregate["marginal_tps"], 350.0);
        let reversed = pair(second, first);
        assert_eq!(reversed["quality_flag"], "out_of_order");
        assert_eq!(reversed["delta_ms"], 7000);
        assert_eq!(reversed["marginal_tps"], Value::Null);
        assert_eq!(pair(first, &Value::Null)["quality_flag"], "incomplete");
    }
}

#[test]
fn legacy_unmarked_and_v2_half_samples_never_mix() {
    let mut legacy = result("short", "SL", 1, "abcdefghij", Some(500));
    legacy["short"]
        .as_object_mut()
        .unwrap()
        .remove("tokenizer_version");
    legacy["short"]
        .as_object_mut()
        .unwrap()
        .remove("chars_per_sec");
    let old_long = result("long", "SL", 1, &han(1000, 20), Some(1000));
    assert_eq!(pair(&legacy, &old_long)["marginal_tps"], 22.0);

    let mut task = with_v2(probe("dot_result_long", "long", "SL", 1));
    ready(&mut task);
    complete(&mut task, &payload(&han(1000, 5), END_LONG), Some(1000));
    let current = &task["measurement"];
    let mixed = pair(&legacy, current);
    assert_eq!(mixed["quality_flag"], "invalid_pair");
    for field in [
        "delta_tokens",
        "delta_ms",
        "delta_chars",
        "marginal_tps",
        "marginal_cps",
    ] {
        assert!(mixed[field].is_null(), "{field}");
    }
    assert_eq!(mixed["short"]["tokenizer_version"], "tok_est_v1");
    assert_eq!(mixed["long"]["tokenizer_version"], "tok_est_v2");
    let mut new_short = with_v2(probe("dot_result_long", "short", "SL", 1));
    ready(&mut new_short);
    complete(&mut new_short, &payload("abcdefghij", END_SHORT), Some(500));
    let negative_chars = pair(&new_short["measurement"], current);
    assert_eq!(negative_chars["delta_chars"], -5);
    assert_eq!(negative_chars["delta_tokens"], 2);
    assert_eq!(negative_chars["marginal_tps"], 4.0);
    assert!(negative_chars["marginal_cps"].is_null());
}

#[test]
fn progress_uses_bytes_not_token_targets_for_length_gate() {
    for (length, expected) in [(800, "ok"), (799, "short_output")] {
        let mut task = probe("dot_progress_diff", "single", "SL", 6000);
        ready(&mut task);
        progress(&mut task, &payload(&han(0, 69), END_SHORT), 35, Some(500));
        progress(
            &mut task,
            &payload(&han(1000, length), END_LONG),
            85,
            Some(1000),
        );
        complete(&mut task, DONE, None);
        let aggregate = pair(&task["measurement"], &Value::Null);
        assert_eq!(aggregate["long"]["utf8_bytes"], length * 3);
        assert_eq!(aggregate["long"]["est_tokens"], 560);
        assert_eq!(aggregate["quality_flag"], expected);
    }
}

#[test]
fn unicode_estimate_uses_final_shared_coefficient_and_excludes_tail() {
    let body = format!("{}{}{}", han(0, 2100), "A".repeat(4120), "🧪".repeat(200));
    let measurement = result("long", "SL", 5000, &body, Some(100));
    let leg = &measurement["long"];
    assert_eq!(leg["chars_cjk"], 2100);
    assert_eq!(leg["chars_ascii"], 4120);
    assert_eq!(leg["chars_other"], 200);
    assert_eq!(leg["utf8_bytes"], body.len());
    assert_eq!(leg["est_tokens"], 2700);
    assert_eq!(leg["tokenizer_version"], "tok_est_v1");
    assert_eq!(leg["tail_marker_ok"], true);
    assert_eq!(leg["quality_flag"], "low_entropy");

    let body = "\u{3000}\u{303f}\u{3400}\u{4dbf}\u{4e00}\u{9fff}\u{f900}\u{faff}\u{ff00}\u{ffef}\u{7f}Aé🧪\u{3040}";
    let mut task = probe("dot_result_long", "long", "SL", 1);
    ready(&mut task);
    complete(&mut task, &format!("{body}\r\n{END_LONG}\r\n"), Some(10));
    let leg = &task["measurement"]["long"];
    assert_eq!(leg["chars_cjk"], 10);
    assert_eq!(leg["chars_ascii"], 2);
    assert_eq!(leg["chars_other"], 3);
    assert_eq!(leg["utf8_bytes"], body.len());
    assert_eq!(leg["est_tokens"], 11);
}

#[test]
fn repeated_terminology_is_not_a_copied_passage() {
    let prose = concat!(
        "The Blue Heron Field Observatory and Weather Station opened its doors for one wet afternoon in May. ",
        "从溪边回来的孩子把泥鞋留在门外，口袋里的木尺已经泡得发胀。 ",
        "Inside the Blue Heron Field Observatory and Weather Station, a volunteer weighed a handful of hailstones. ",
        "风向仪突然偏向北方，值班员飞奔上楼，发现窗框上挂了一角破帆。 ",
        "By dusk the road past the Blue Heron Field Observatory and Weather Station had turned to ice. ",
        "这时候桥对岸的灯亮了，原来失约的校车正在缓缓爬坡。 ",
        "In a letter to the Blue Heron Field Observatory and Weather Station, the driver enclosed the lost ruler."
    );
    let measurement = result("long", "SL", 80, prose, Some(500));
    assert!(measurement["long"]["dup_ngram_ratio"].as_f64().unwrap() > 0.25);
    assert_eq!(measurement["quality_flag"], "ok");
    let copy = format!("{prose}\n\n{prose}");
    let disguised = copy
        .chars()
        .enumerate()
        .flat_map(|(index, ch)| [ch, char::from_u32(0xe0100 + (index % 240) as u32).unwrap()])
        .collect::<String>();
    for body in [copy, disguised] {
        assert_eq!(
            result("long", "SL", 80, &body, Some(500))["quality_flag"],
            "low_entropy"
        );
    }
}

#[test]
fn changing_fields_and_padding_do_not_make_a_speed_sample() {
    let mut seed = 1_u32;
    let mut next = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed
    };
    let template: String = (0..128)
        .map(|_| {
            format!(
                "先查#{:08x}，再抄#{:08x}，最后核对#{:08x}。\n",
                next(),
                next(),
                next()
            )
        })
        .collect();
    let words = [
        "oak", "ash", "elm", "fir", "yew", "bay", "box", "gum", "rye", "fig", "pea", "nut",
    ];
    let mut shuffled = String::new();
    for _ in 0..128 {
        let mut row = words;
        for index in (1..row.len()).rev() {
            row.swap(index, (next() >> 8) as usize % (index + 1));
        }
        shuffled.push_str(&row.join(" "));
        shuffled.push('\n');
    }
    let ordered: String = (0x4e00..0x5200).filter_map(char::from_u32).collect();
    for body in [
        template,
        shuffled,
        ordered,
        "!? 。\t\n".repeat(160),
        " ".repeat(900),
    ] {
        let measured = result("long", "SL", 300, &body, Some(500));
        assert_eq!(measured["quality_flag"], "low_entropy");
        assert_eq!(measured["long"]["utf8_bytes"], body.len());
    }
}

#[test]
fn padding_and_changing_names_are_not_new_content() {
    let mut padded = han(0, 2082);
    padded.push_str(&" ".repeat(960));
    let mut template = String::new();
    for person in [
        "Mira", "Hana", "Omar", "Tessa", "Ada", "Blair", "Iris", "Finn",
    ] {
        for place in [
            "Larch", "Cedar", "Willow", "Elm", "Alder", "Maple", "Birch", "Walnut",
        ] {
            template.push_str(&format!(
                "At {place} Quay, {person} checks the seal and signs the form. 请到 {place} 把包裹交给 {person}，签收后沿原路返回，不必填写其他内容。\n"
            ));
        }
    }
    for body in [padded, template] {
        let measured = result("long", "SL", 4000, &body, Some(500));
        assert_eq!(measured["quality_flag"], "low_entropy");
    }
}

#[test]
fn length_repeat_and_clock_gates_keep_evidence() {
    let exact_cutoff = result("short", "SL", 350, &han(0, 200), Some(10));
    let below_cutoff = result("short", "SL", 350, &han(0, 198), Some(10));
    assert_eq!(exact_cutoff["quality_flag"], "ok");
    assert_eq!(below_cutoff["quality_flag"], "short_output");
    let at_repeat_limit = result("short", "SL", 1, "abcabca", Some(10));
    let above_repeat_limit = result("long", "SL", 1, "abcabcab", Some(100));
    assert_eq!(at_repeat_limit["short"]["dup_ngram_ratio"], 0.25);
    assert_eq!(at_repeat_limit["quality_flag"], "ok");
    assert_eq!(above_repeat_limit["long"]["dup_ngram_ratio"], 0.4);
    let bad_pair = pair(&at_repeat_limit, &above_repeat_limit);
    assert_eq!(bad_pair["quality_flag"], "low_entropy");
    assert_eq!(bad_pair["marginal_tps"], Value::Null);
    assert!(bad_pair["long"]["gzip_ratio"].as_f64().unwrap() > 0.0);
    let absent = result("long", "SL", 1, "one two one", None);
    let untimed = pair(&at_repeat_limit, &absent);
    assert_eq!(untimed["quality_flag"], "missing_clock");
    assert_eq!(untimed["delta_ms"], Value::Null);
    assert_eq!(untimed["marginal_tps"], Value::Null);
    assert_eq!(untimed["long"]["unique_word_ratio"], 2.0 / 3.0);
    let zero = result("short", "SL", 1, "abcabca", Some(0));
    assert_eq!(zero["short"]["elapsed_ms"], 0);
    assert_eq!(zero["quality_flag"], "missing_clock");
    assert!(zero["short"]["chars_per_sec"].is_null());
}

#[test]
fn deltas_retain_negative_values_and_reject_zero() {
    let short = result("short", "SL", 1, &han(0, 100), Some(200));
    let long = result("long", "SL", 1, &han(1000, 200), Some(100));
    let negative_time = pair(&short, &long);
    assert_eq!(negative_time["delta_tokens"], 70);
    assert_eq!(negative_time["delta_ms"], -100);
    assert_eq!(negative_time["quality_flag"], "non_positive_delta_ms");
    assert_eq!(negative_time["marginal_tps"], Value::Null);
    let small = result("long", "SL", 1, &han(1000, 50), Some(300));
    let negative_tokens = pair(&short, &small);
    assert_eq!(negative_tokens["delta_tokens"], -35);
    assert_eq!(negative_tokens["delta_ms"], 100);
    assert_eq!(negative_tokens["quality_flag"], "non_positive_delta_tokens");
    let equal = result("long", "SL", 1, &han(1000, 100), Some(200));
    let zero = pair(&short, &equal);
    assert_eq!(zero["delta_tokens"], 0);
    assert_eq!(zero["delta_ms"], 0);
    assert_eq!(zero["marginal_tps"], Value::Null);
}

#[test]
fn small_positive_clock_delta_keeps_signed_evidence_without_a_rate() {
    let short = result("short", "SL", 1, &han(0, 100), Some(500));
    let long = |elapsed| result("long", "SL", 1, &han(1000, 200), Some(elapsed));
    let weak = pair(&short, &long(749));
    assert_eq!(weak["delta_ms"], 249);
    assert_eq!(weak["delta_tokens"], 70);
    assert_eq!(weak["quality_flag"], "delta_ms_too_small");
    assert_eq!(weak["marginal_tps"], Value::Null);
    let accepted = pair(&short, &long(750));
    assert_eq!(accepted["delta_ms"], 250);
    assert_eq!(accepted["quality_flag"], "ok");
    assert_eq!(accepted["marginal_tps"], 280.0);
}

#[test]
fn progress_requires_both_percent_checkpoints_tail_line_and_exact_done() {
    let short = payload(&han(0, 170), END_SHORT);
    let long = payload(&han(1000, 2000), END_LONG);
    let wrong_tail = format!("{}\n{END_SHORT} trailing text", han(0, 170));
    for (first, first_percent, second_percent, result, quality) in [
        (&short, Some(85), 85, DONE, "out_of_order"),
        (&short, None, 85, DONE, "out_of_order"),
        (&short, Some(35), 84, DONE, "out_of_order"),
        (&wrong_tail, Some(35), 85, DONE, "missing_tail_marker"),
        (&short, Some(35), 85, "done", "unexpected_result"),
    ] {
        let mut task = probe("dot_progress_diff", "single", "SL", 6000);
        ready(&mut task);
        let mut args = json!({"summary":first});
        if let Some(percent) = first_percent {
            args["percent"] = json!(percent);
        }
        step(&mut task, "report_progress", &args, Some(500)).unwrap();
        progress(&mut task, &long, second_percent, Some(1000));
        complete(&mut task, result, None);
        let aggregate = pair(&task["measurement"], &Value::Null);
        assert_eq!(aggregate["quality_flag"], quality);
        assert_eq!(aggregate["marginal_tps"], Value::Null);
    }
}

#[test]
fn order_replays_and_missing_steps_do_not_report_a_speed() {
    let short = payload(&han(0, 170), END_SHORT);
    let long = payload(&han(1000, 2000), END_LONG);
    let mut wrong = probe("dot_progress_diff", "single", "SL", 6000);
    ready(&mut wrong);
    progress(&mut wrong, &long, 35, Some(1000));
    progress(&mut wrong, &short, 85, Some(500));
    complete(&mut wrong, DONE, None);
    assert_eq!(
        pair(&wrong["measurement"], &Value::Null)["quality_flag"],
        "out_of_order"
    );
    assert_eq!(wrong["measurement"]["terminal"], true);

    let mut duplicate = probe("dot_progress_diff", "single", "SL", 6000);
    ready(&mut duplicate);
    progress(&mut duplicate, &short, 35, Some(500));
    progress(&mut duplicate, &short, 35, Some(9000));
    progress(&mut duplicate, &long, 85, Some(1000));
    complete(&mut duplicate, DONE, None);
    let aggregate = pair(&duplicate["measurement"], &Value::Null);
    assert_eq!(aggregate["short"]["elapsed_ms"], 500);
    assert_eq!(aggregate["quality_flag"], "duplicate_step");
    assert_eq!(aggregate["marginal_tps"], Value::Null);

    let mut missing = probe("dot_progress_diff", "single", "LS", 6000);
    ready(&mut missing);
    complete(&mut missing, DONE, None);
    assert_eq!(missing["measurement"]["terminal"], true);
    assert_eq!(
        pair(&missing["measurement"], &Value::Null)["quality_flag"],
        "missing_sample"
    );
}

#[test]
fn terminal_rejections_never_save_raw_payload_or_artifact_values() {
    let raw = "unique private fixture";
    let mut unready = probe("dot_result_long", "short", "SL", 1);
    complete(&mut unready, &payload(raw, END_SHORT), None);
    assert_eq!(unready["measurement"]["quality_flag"], "missing_ready");
    assert_eq!(unready["measurement"]["terminal"], true);
    assert!(!unready.to_string().contains(raw));
    assert!(!unready.to_string().contains(END_SHORT));

    let mut malformed_tail = probe("dot_result_long", "short", "SL", 1);
    ready(&mut malformed_tail);
    complete(
        &mut malformed_tail,
        &format!("{raw} {END_SHORT}"),
        Some(500),
    );
    assert_eq!(
        malformed_tail["measurement"]["quality_flag"],
        "missing_tail_marker"
    );
    assert_eq!(malformed_tail["measurement"]["terminal"], true);
    assert!(!malformed_tail.to_string().contains(raw));

    let mut artifact = probe("dot_result_long", "short", "SL", 1);
    ready(&mut artifact);
    step(
        &mut artifact,
        "complete_task",
        &json!({"result":payload(raw, END_SHORT),"inline_artifacts":[{"data":raw}]}),
        Some(500),
    )
    .unwrap();
    assert_eq!(artifact["measurement"]["quality_flag"], "contaminated");
    assert!(!artifact.to_string().contains(raw));

    let mut non_text = probe("dot_result_long", "long", "SL", 1);
    ready(&mut non_text);
    step(
        &mut non_text,
        "complete_task",
        &json!({"result":{"body":raw}}),
        Some(30),
    )
    .unwrap();
    assert_eq!(non_text["measurement"]["quality_flag"], "non_text_result");
    assert_eq!(non_text["measurement"]["terminal"], true);
    assert!(!non_text.to_string().contains(raw));
}

#[test]
fn invalid_wire_arguments_do_not_mutate_the_task() {
    let mut task = probe("dot_progress_diff", "single", "SL", 6000);
    let original = task.clone();
    for (name, args) in [
        ("claim_task", json!({})),
        ("report_progress", json!({"summary":5})),
        ("report_progress", json!({"summary":READY,"percent":101})),
        ("report_progress", json!({"summary":"界".repeat(2731)})),
        ("complete_task", json!({"result":null})),
    ] {
        let error = step(&mut task, name, &args, None).unwrap_err();
        assert!(error.to_string().starts_with("INVALID_ARGUMENT"));
        assert_eq!(task, original);
    }
}

#[test]
fn prompts_use_equal_length_inputs_and_explicit_tail_markers() {
    let short = prompt("dot_result_long", "short", "SL", 600);
    let long = prompt("dot_result_long", "long", "LS", 7000);
    assert_eq!(short.len(), long.len());
    assert_eq!(short, prompt("dot_result_long", "short", "LS", 600));
    assert_eq!(long, prompt("dot_result_long", "long", "SL", 7000));
    assert!(short.contains("本单选择 S"));
    assert!(long.contains("本单选择 L"));
    for body in [&short, &long] {
        assert!(body.contains("percent=5"));
        assert!(body.contains(READY));
        assert!(body.contains(END_SHORT));
        assert!(body.contains(END_LONG));
        assert!(body.contains("按 requested_runtime 里的 model 和已指定的 effort 派发"));
        assert!(body.contains("不再派发、并发或转派"));
        assert!(body.contains("主代理只转交，不补写"));
        assert!(body.contains("不能当作子代理证据"));
        assert!(body.contains("只报产出正文的子代理实际 model、effort"));
        assert!(body.find(READY).unwrap() < body.find("每单恰好启动 1 名子代理").unwrap());
        assert!(!body.contains("不启动子代理"));
    }
    let progress = prompt("dot_progress_diff", "single", "LS", 6000);
    let progress_sl = prompt("dot_progress_diff", "single", "SL", 6000);
    assert_eq!(progress.len(), progress_sl.len());
    assert!(progress.contains("顺序 LS"));
    assert!(progress_sl.contains("顺序 SL"));
    assert!(progress.contains("不启动子代理"));
    assert!(progress.contains("subagent_count=0"));
    assert!(progress.contains("预留的 1 席不算子代理"));
    assert!(!progress.contains("每单恰好启动"));
    assert!(progress.contains("长段约 6000 UTF-8 字节"));
    assert!(progress.contains("24576"));
    assert!(progress.contains(DONE));
    for body in [&short, &long, &progress] {
        assert!(body.starts_with("【纯文本取样特例】"));
        assert!(body.contains("outbox 只读、无需附件或普通任务默认免派都不是退单理由"));
        assert!(body.contains("不改变账号或宿主的更高层权限"));
        assert!(body.contains("流畅的中文工程技术散文"));
        assert!(body.contains("不等补证，照常按时交卷"));
        assert!(body.contains("verification_source=platform_receipt"));
        assert!(!body.contains('+'));
        assert!(body.lines().all(|line| !line.starts_with(' ')));
    }
    assert!(!prompt("dot_progress_diff", "short", "SL", 6000).contains(READY));
}

#[test]
fn prompt_for_saved_tasks_keeps_their_original_sampling_protocol() {
    let old_direct = probe("dot_progress_diff", "single", "SL", 512);
    let old_prompt = prompt_for_task(&old_direct);
    assert!(old_prompt.contains("中英混合段落"));
    assert!(old_prompt.contains("8192"));
    assert!(!old_prompt.contains("platform_receipt"));
    assert!(!prompt_for_task(&with_v2(old_direct)).contains(READY));
    let new_direct = with_v2(probe("dot_progress_diff", "single", "LS", 20000));
    assert_eq!(
        prompt_for_task(&new_direct),
        prompt("dot_progress_diff", "single", "LS", 20000)
    );
    let old_second = probe("dot_result_long", "long", "SL", 5000);
    assert!(prompt_for_task(&old_second).contains("与当前执行者使用相同的 model 和 effort"));
}
