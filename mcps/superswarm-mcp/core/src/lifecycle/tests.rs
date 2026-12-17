use super::*;

#[test]
fn old_tasks_and_explicit_lease_lengths_keep_their_priorities() {
    let mut task = json!({"provider":"gemini_web","mode":"task"});
    assert_eq!(lease_deadline(50, &task, &json!({})), 1_800_050);
    task["mode"] = json!("chat");
    assert_eq!(lease_deadline(50, &task, &json!({})), 900_050);
    task["provider"] = json!("dot");
    assert_eq!(lease_deadline(50, &task, &json!({})), 900_050);
    task["lease_ttl_sec"] = json!(3600);
    assert_eq!(
        lease_deadline(50, &task, &json!({"lease_seconds":null})),
        3_600_050
    );
    assert_eq!(
        lease_deadline(50, &task, &json!({"lease_seconds":60})),
        60_050
    );
    task["lease_ttl_sec"] = json!(7200);
    assert_eq!(lease_deadline(50, &task, &json!({})), 7_200_050);
    assert_eq!(
        lease_deadline(50, &task, &json!({"lease_seconds":7201})),
        7_200_050
    );
}
