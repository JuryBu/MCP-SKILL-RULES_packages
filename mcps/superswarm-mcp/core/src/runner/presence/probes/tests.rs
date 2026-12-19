use serde_json::{Value, json};

use crate::{App, sha, test_app};

use super::super::{Credentials, heartbeat, register};
use super::*;

const NOW: u64 = 1_000_000;
const FENCE: u64 = 3;
const LEASE: u64 = 5;
const RUNNER: &str = "probe_runner";
const SLOTS: [&str; 3] = ["probe_slot_a", "probe_slot_b", "probe_slot_c"];

struct Fixture {
    app: App,
    _directory: tempfile::TempDir,
    credentials: Credentials,
    policy: Policy,
    session_gen: u64,
}

impl Fixture {
    fn new(max_pages: u64) -> Result<Self> {
        let (_directory, app) = test_app()?;
        let credentials = Credentials {
            runner_id: RUNNER.to_owned(),
            digest: sha(b"probe-fixture"),
        };
        let policy = Policy {
            heartbeat_sec: 5,
            offline_sec: 20,
            lease_sec: 45,
            grace_sec: 240,
            max_pages,
            early_close_verified: true,
        };
        let registered = app.write(|tx| {
            tx.put(
                &format!("device:{RUNNER}"),
                &json!({
                    "hash": credentials.digest, "slots": SLOTS,
                    "machine_role": "training", "enabled": true
                }),
            )?;
            let slots: Vec<_> = SLOTS
                .iter()
                .enumerate()
                .map(|(index, slot_id)| {
                    json!({
                        "slot_id": slot_id, "provider":"gemini_web",
                        "cdp_port": 19230 + index, "state":"ready"
                    })
                })
                .collect();
            for slot_id in SLOTS {
                tx.put(
                    &format!("acct:{slot_id}"),
                    &json!({
                        "principal_id":slot_id, "provider":"gemini_web", "queue":"fixture",
                        "scopes":["work"], "enabled":true, "hard_cap":5
                    }),
                )?;
            }
            register(
                tx,
                &credentials,
                serde_json::from_value(json!({
                    "runner_id": RUNNER, "machine_role": "training", "boot_instance_id": "boot",
                    "protocol_version": "0.2", "max_browser_pages": max_pages, "slots": slots
                }))?,
                &policy,
                NOW - 10,
            )
        })?;
        let session_gen = registered["session_gen"].as_u64().unwrap();
        Ok(Self {
            app,
            _directory,
            credentials,
            policy,
            session_gen,
        })
    }

    fn task(&self, slot_id: &str, task_id: &str, overrides: Value) -> Result<()> {
        self.app.write(|tx| {
            let mut task = json!({
                "id": task_id, "provider":"gemini_web", "runner_id":RUNNER, "slot_id":slot_id,
                "mode":"task", "queue":"fixture", "internal_phase":"claimed_by_model",
                "slot_fence_gen":FENCE, "lease_generation":LEASE, "revision":7,
                "message_seq":4, "claimed_at":NOW - 120_000, "lease_expires_at":NOW + 600_000,
                "prompt":"仅测试，不得进入派查", "steers":[]
            });
            for (key, value) in overrides.as_object().unwrap() {
                task[key.as_str()] = value.clone();
            }
            tx.save_task(&task)?;
            let mut slot = Slot::load(tx, slot_id)?;
            slot.active_owner_runner_id = Some(RUNNER.to_owned());
            slot.slot_fence_gen = FENCE;
            slot.holds.push(PageHold {
                lease: LeaseRef {
                    task_id: task_id.to_owned(),
                    lease_generation: LEASE,
                },
                has_chat_url: true,
                page_open: false,
                open_requested: false,
                release_notice: None,
                page_sequence: None,
            });
            slot.save(tx, slot_id)
        })
    }

    fn saved_task(&self, task_id: &str) -> Result<Value> {
        self.app.read(|tx| tx.require(&format!("task:{task_id}")))
    }

    fn edit_hold(
        &self,
        slot_id: &str,
        task_id: &str,
        change: impl FnOnce(&mut PageHold),
    ) -> Result<()> {
        self.app.write(|tx| {
            let mut slot = Slot::load(tx, slot_id)?;
            let hold = slot
                .holds
                .iter_mut()
                .find(|hold| hold.lease.task_id == task_id)
                .unwrap();
            change(hold);
            slot.save(tx, slot_id)
        })
    }

    fn beat(&self, sequence: u64, at: u64, overrides: Value) -> Result<Value> {
        let slots: Vec<_> = SLOTS
            .iter()
            .map(|slot_id| json!({"slot_id":slot_id, "state":"ready"}))
            .collect();
        let mut request = json!({
            "session_gen":self.session_gen, "heartbeat_seq":sequence, "avail_ram_mb":8192,
            "mem_load_pct":50, "admit_new_dispatch":true, "counters":{"browser_active_pages":0},
            "slots": slots, "active_leases":[]
        });
        for (key, value) in overrides.as_object().unwrap() {
            request[key.as_str()] = value.clone();
        }
        self.app.write(|tx| {
            heartbeat(
                tx,
                &self.credentials,
                serde_json::from_value(request)?,
                &self.policy,
                at,
            )
        })
    }
}

#[test]
fn probe_sequence_lag_after_heartbeat_delivery_does_not_hide_an_idle_task() -> Result<()> {
    for (dispatched, gates) in [
        (0, json!({})),
        (
            1,
            json!({"1":{
                "route":"follow_up", "session_gen":1, "op_id":"deferred",
                "stage":"busy_pending", "expires_at":NOW-1, "send_permitted_at":null
            }}),
        ),
    ] {
        let fixture = Fixture::new(1)?;
        fixture.task(
            SLOTS[0],
            "idle",
            json!({
                "message_seq":1, "runner_last_dispatch_seq":dispatched, "runner_gates":gates,
                "steers":[{"message_seq":1, "delivery_route":"pending_steers"}]
            }),
        )?;
        if dispatched > 0 {
            fixture.edit_hold(SLOTS[0], "idle", |hold| {
                hold.page_open = true;
                hold.page_sequence = Some(0);
            })?;
        }
        let report = json!({"active_leases":[{
            "task_id":"idle", "lease_generation":LEASE, "slot_id":SLOTS[0],
            "message_seq":0, "page_open":false, "has_chat_url":true
        }]});
        let reply = fixture.beat(1, NOW, report.clone())?;
        assert_eq!(reply["approval_probes"][0]["task_id"], "idle");
        let saved = fixture.saved_task("idle")?;
        assert_eq!(saved["approval_probe_pending"]["message_seq"], 1);
        assert_eq!(saved["runner_last_dispatch_seq"], dispatched);
        assert_eq!(saved["runner_gates"], gates);
        assert!(
            !fixture
                .app
                .read(|tx| Ok(Slot::load(tx, SLOTS[0])?.page_busy()))?
        );
        assert!(fixture.beat(2, NOW + 5_000, report)?["approval_probes"].is_null());
    }
    Ok(())
}

#[test]
fn probe_sequence_lag_respects_open_pages_and_unsettled_dispatches() -> Result<()> {
    for (stage, permitted) in [
        ("reserved", Value::Null),
        ("dispatching", Value::Null),
        ("send_permitted", json!(NOW - 40_000)),
        ("reconcile_unknown", json!(NOW - 40_000)),
    ] {
        let fixture = Fixture::new(1)?;
        fixture.task(
            SLOTS[0],
            "busy",
            json!({
                "message_seq":1, "runner_last_dispatch_seq":1,
                "runner_gates":{"1":{"route":"follow_up","session_gen":fixture.session_gen,
                    "expires_at":NOW-1,"send_permitted_at":permitted,"stage":stage}},
                "steers":[{"message_seq":1,"delivery_route":"pending_steers"}]
            }),
        )?;
        let reply = fixture.beat(
            1,
            NOW,
            json!({"active_leases":[{
                "task_id":"busy", "lease_generation":LEASE, "message_seq":0,"page_open":false
            }]}),
        )?;
        assert!(reply["approval_probes"].is_null(), "{stage}");
    }
    for (sequence, open, requested, has_gate) in [
        (2, false, false, true),
        (0, true, false, true),
        (0, false, true, true),
        (0, false, false, false),
    ] {
        let fixture = Fixture::new(1)?;
        let gates = if has_gate {
            json!({"1":{"route":"follow_up", "session_gen":fixture.session_gen,
                       "stage":"dispatch_failed", "expires_at":NOW-1}})
        } else {
            json!({})
        };
        fixture.task(
            SLOTS[0],
            "protected",
            json!({
                "message_seq":1,"runner_last_dispatch_seq":1,"runner_gates":gates,
                "steers":[{"message_seq":1, "delivery_route":"pending_steers"}]
            }),
        )?;
        fixture.edit_hold(SLOTS[0], "protected", |hold| {
            hold.page_open = open;
            hold.open_requested = requested;
        })?;
        let reply = fixture.beat(1, NOW, json!({"active_leases":[{
            "task_id":"protected", "lease_generation":LEASE,"message_seq":sequence,"page_open":false
        }]}))?;
        assert!(reply["approval_probes"].is_null());
        fixture.app.read(|tx| {
            let slot = Slot::load(tx, SLOTS[0])?;
            assert_eq!(slot.holds[0].page_open, open);
            assert_eq!(slot.holds[0].open_requested, requested);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn probe_payload_is_small_and_same_slot_holds_take_turns() -> Result<()> {
    let fixture = Fixture::new(3)?;
    fixture.task(SLOTS[0], "first", json!({"claimed_at":NOW - 150_000}))?;
    fixture.task(SLOTS[0], "same_slot", json!({"claimed_at":NOW - 149_000}))?;
    fixture.task(SLOTS[1], "another_slot", json!({}))?;
    fixture.task(
        SLOTS[2],
        "remaining_slot",
        json!({"claimed_at":NOW - 95_000}),
    )?;
    let original = fixture.saved_task("first")?;
    let first = fixture.beat(1, NOW, json!({}))?;
    assert_eq!(
        first["approval_probes"],
        json!([
            {"task_id":"first", "lease_generation":LEASE, "slot_id":SLOTS[0], "idle_sec":150},
            {"task_id":"another_slot", "lease_generation":LEASE, "slot_id":SLOTS[1], "idle_sec":120}
        ])
    );
    let mut saved = fixture.saved_task("first")?;
    let fields = saved.as_object_mut().unwrap();
    assert_eq!(fields.remove("last_approval_probe_at"), Some(json!(NOW)));
    assert_eq!(
        fields.remove("approval_probe_pending"),
        Some(
            json!({"session_gen":fixture.session_gen,"lease_generation":LEASE,"at":NOW,"message_seq":4,"heartbeat_seq":1,"first":true})
        )
    );
    assert_eq!(saved, original);

    let replay = fixture.beat(1, NOW + 1000, json!({}))?;
    assert_eq!(
        replay,
        json!({"ok":true,"drain":false,"release_pages":[],"steer_dispatches":[]})
    );
    assert!(fixture.saved_task("same_slot")?["approval_probe_pending"].is_null());
    let next = fixture.beat(2, NOW + 5000, json!({}))?;
    assert_eq!(next["approval_probes"].as_array().unwrap().len(), 1);
    assert_eq!(next["approval_probes"][0]["task_id"], "remaining_slot");
    let unlocked = fixture.beat(3, NOW + 90_000, json!({}))?;
    assert_eq!(unlocked["approval_probes"][0]["task_id"], "same_slot");
    Ok(())
}

#[test]
fn unreported_probe_keeps_the_last_page_until_its_reservation_ends() -> Result<()> {
    let fixture = Fixture::new(1)?;
    fixture.task(SLOTS[0], "first", json!({"claimed_at":NOW-150_000}))?;
    fixture.task(SLOTS[1], "another_slot", json!({}))?;
    let first = fixture.beat(1, NOW, json!({}))?;
    assert_eq!(first["approval_probes"][0]["task_id"], "first");
    assert!(fixture.beat(2, NOW + 5_000, json!({}))?["approval_probes"].is_null());
    let next = fixture.beat(3, NOW + 90_000, json!({}))?;
    assert_eq!(next["approval_probes"][0]["task_id"], "another_slot");
    Ok(())
}

#[test]
fn probe_uses_real_activity_and_respects_interval_boundaries() -> Result<()> {
    for (outcome, generation, interval) in [
        ("clear", LEASE, REGULAR_INTERVAL_MS),
        ("waiting_approval", LEASE, WAITING_INTERVAL_MS),
        ("auto_approved", LEASE, MIN_IDLE_MS),
        ("waiting_approval", LEASE + 1, REGULAR_INTERVAL_MS),
    ] {
        let fixture = Fixture::new(1)?;
        let mut state = json!({
            "last_approval_probe_at":NOW,
            "runner_approval":{"outcome":outcome,"lease_generation":generation,"at":NOW}
        });
        if outcome == "auto_approved" {
            state["last_approval_activity_at"] = json!(NOW);
            state["approval_activity_generation"] = json!(generation);
        } else {
            state["progress"] = json!({"at":NOW});
        }
        fixture.task(SLOTS[0], "boundary", state)?;
        assert!(
            fixture.beat(1, NOW + interval - 1, json!({}))?["approval_probes"].is_null(),
            "{outcome} before boundary"
        );
        assert_eq!(
            fixture.beat(2, NOW + interval, json!({}))?["approval_probes"][0]["idle_sec"],
            interval / 1000
        );
    }
    let fixture = Fixture::new(1)?;
    fixture.task(SLOTS[0], "fresh", json!({"last_heartbeat_at":NOW}))?;
    assert!(fixture.beat(1, NOW + MIN_IDLE_MS - 1, json!({}))?["approval_probes"].is_null());
    assert_eq!(
        fixture.beat(2, NOW + MIN_IDLE_MS, json!({}))?["approval_probes"][0]["idle_sec"],
        90
    );
    Ok(())
}

#[test]
fn an_overdue_recheck_does_not_lose_to_a_newly_eligible_hold() -> Result<()> {
    let fixture = Fixture::new(1)?;
    fixture.task(
        SLOTS[0],
        "first_check",
        json!({"claimed_at":NOW - MIN_IDLE_MS}),
    )?;
    fixture.task(
        SLOTS[0],
        "older_recheck",
        json!({"last_approval_probe_at":NOW - REGULAR_INTERVAL_MS - 1000}),
    )?;
    let response = fixture.beat(1, NOW, json!({}))?;
    assert_eq!(response["approval_probes"][0]["task_id"], "older_recheck");
    Ok(())
}

#[test]
fn probe_does_not_take_an_unavailable_page_or_slot() -> Result<()> {
    let fixture = Fixture::new(2)?;
    fixture.task(SLOTS[0], "open", json!({}))?;
    fixture.edit_hold(SLOTS[0], "open", |hold| hold.page_open = true)?;
    fixture.task(
        SLOTS[1],
        "opening",
        json!({"internal_phase":"lease_reserved"}),
    )?;
    fixture.edit_hold(SLOTS[1], "opening", |hold| hold.open_requested = true)?;
    fixture.task(SLOTS[1], "near_opening", json!({}))?;
    fixture.task(SLOTS[2], "free", json!({}))?;
    assert!(fixture.beat(1, NOW, json!({}))?["approval_probes"].is_null());

    fixture.edit_hold(SLOTS[1], "opening", |hold| hold.open_requested = false)?;
    let with_extra_report = fixture.beat(
        2,
        NOW,
        json!({"active_leases":[{"task_id":"stale","lease_generation":1,"slot_id":SLOTS[1],"page_open":true}]}),
    )?;
    assert!(with_extra_report["approval_probes"].is_null());
    assert_eq!(
        with_extra_report["release_pages"][0]["reason"],
        "stale_generation"
    );
    assert!(
        fixture.beat(3, NOW, json!({"counters":{"browser_active_pages":2}}))?["approval_probes"]
            .is_null()
    );
    let free = fixture.beat(4, NOW, json!({}))?;
    assert_eq!(free["approval_probes"].as_array().unwrap().len(), 1);
    assert_eq!(free["approval_probes"][0]["task_id"], "free");
    Ok(())
}

#[test]
fn probe_skips_wrong_lease_expiry_chat_steers_and_file_reservations() -> Result<()> {
    let fixture = Fixture::new(3)?;
    fixture.task(SLOTS[0], "expired", json!({"lease_expires_at":NOW}))?;
    fixture.task(
        SLOTS[0],
        "wrong_generation",
        json!({"lease_generation":LEASE + 1}),
    )?;
    fixture.task(SLOTS[0], "wrong_fence", json!({"slot_fence_gen":FENCE + 1}))?;
    fixture.task(SLOTS[0], "chat_mode", json!({"mode":"chat"}))?;
    fixture.task(SLOTS[0], "no_url", json!({}))?;
    fixture.edit_hold(SLOTS[0], "no_url", |hold| hold.has_chat_url = false)?;
    fixture.task(
        SLOTS[0],
        "steer",
        json!({"steers":[{"message_seq":4,"delivery_mode":"auto","prompt":"续问"}]}),
    )?;
    fixture.task(SLOTS[1], "file_busy", json!({}))?;
    fixture.task(SLOTS[2], "unrelated", json!({}))?;
    let response = fixture
        .app
        .file_write(Some("file_busy"), |_| fixture.beat(1, NOW, json!({})))?;
    assert_eq!(response["approval_probes"].as_array().unwrap().len(), 1);
    assert_eq!(response["approval_probes"][0]["task_id"], "unrelated");
    assert!(fixture.saved_task("file_busy")?["approval_probe_pending"].is_null());
    Ok(())
}

#[test]
fn probe_checks_admission_and_readiness_without_suppressing_legacy_release() -> Result<()> {
    let mut fixture = Fixture::new(3)?;
    fixture.task(SLOTS[0], "idle", json!({}))?;
    fixture.task(SLOTS[1], "terminal", json!({"internal_phase":"cancelled"}))?;
    let low = fixture.beat(1, NOW, json!({"avail_ram_mb":512}))?;
    assert!(low["approval_probes"].is_null());
    assert_eq!(low["release_pages"][0]["task_id"], "terminal");
    let paused = fixture.beat(
        2,
        NOW,
        json!({"slots":[{"slot_id":SLOTS[0],"state":"reauth_paused"}]}),
    )?;
    assert!(paused["approval_probes"].is_null());
    let mut runner = fixture.app.read(|tx| Runner::load(tx, RUNNER))?.unwrap();
    runner.drain = true;
    assert!(Batch::new(&runner, &fixture.policy, NOW, &[], 0).is_none());
    fixture.policy.early_close_verified = false;
    assert!(fixture.beat(3, NOW, json!({}))?["approval_probes"].is_null());
    Ok(())
}
