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
        assert!(body.contains("与当前执行者使用相同的 model 和 effort"));
        assert!(body.contains("不再派发、并发或转派"));
        assert!(body.contains("主代理只转交，不补写"));
        assert!(body.find(READY).unwrap() < body.find("每单恰好启动 1 名子代理").unwrap());
        assert!(!body.contains("不启动子代理"));
    }
    let progress = prompt("dot_progress_diff", "single", "LS", 6000);
    let progress_sl = prompt("dot_progress_diff", "single", "SL", 6000);
    assert_eq!(progress.len(), progress_sl.len());
    assert!(progress.contains("顺序 LS"));
    assert!(progress_sl.contains("顺序 SL"));
    assert!(progress.contains("不启动子代理"));
    assert!(!progress.contains("每单恰好启动"));
    assert!(progress.contains("长段约 6000 UTF-8 字节"));
    assert!(progress.contains("8192"));
    assert!(progress.contains(DONE));
    for body in [&short, &long, &progress] {
        assert!(body.starts_with("【纯文本取样特例】"));
        assert!(body.contains("outbox 只读、无需附件或普通任务默认免派都不是退单理由"));
        assert!(body.contains("不改变账号或宿主的更高层权限"));
        assert!(!body.contains('+'));
        assert!(body.lines().all(|line| !line.starts_with(' ')));
    }
    assert!(!prompt("dot_progress_diff", "short", "SL", 6000).contains(READY));
}
