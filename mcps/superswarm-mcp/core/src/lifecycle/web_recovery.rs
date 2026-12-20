use crate::{Tx, phase, rpc, sampling, sha, text, uid};
use anyhow::{Context, Result, ensure};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

const MAX_AGE_MS: u64 = 15 * 60_000;

#[derive(Clone)]
pub(crate) struct Signer(Hmac<Sha256>);

impl Signer {
    pub(crate) fn new(key: &[u8; 32]) -> Result<Self> {
        let mut signer = Hmac::<Sha256>::new_from_slice(key)
            .map_err(|_| anyhow::anyhow!("INVALID_RECOVERY_KEY"))?;
        signer.update(b"superswarm/web-claim-recovery/v1\0");
        Ok(Self(signer))
    }

    fn hint(&self, task: &Value) -> Result<Zeroizing<String>> {
        let mut mac = self.0.clone();
        let ticket = &task["recovery_ticket"];
        mac.update(&serde_json::to_vec(&(
            text(task, "id")?,
            text(task, "slot_id")?,
            text(task, "queue")?,
            task["lease_generation"].as_u64().context("LEASE_INVALID")?,
            text(task, "lease_hash")?,
            text(ticket, "nonce")?,
            ticket["sequence"].as_u64().context("LEASE_INVALID")?,
            text(ticket, "op_id")?,
            ticket["expires_at"].as_u64().context("LEASE_INVALID")?,
        ))?);
        Ok(Zeroizing::new(hex::encode(mac.finalize().into_bytes())))
    }

    pub(crate) fn issue(
        &self,
        task: &mut Value,
        sequence: u64,
        operation: &str,
        at: u64,
    ) -> Result<()> {
        let end = task["lease_expires_at"].as_u64().context("LEASE_EXPIRED")?;
        ensure!(eligible(task) && at < end, "NOT_PERMITTED");
        task["recovery_ticket"] = json!({
            "nonce": uid("rc_"), "sequence": sequence, "op_id": operation,
            "expires_at": end.min(at.saturating_add(MAX_AGE_MS))
        });
        task["recovery_claim_hash"] = json!(sha(self.hint(task)?.as_bytes()));
        Ok(())
    }

    pub(crate) fn append_hint(
        &self,
        task: &Value,
        sequence: u64,
        operation: &str,
        at: u64,
        prompt: &mut String,
    ) -> Result<()> {
        let ticket = &task["recovery_ticket"];
        if task["last_auto_nudge_seq"] != sequence
            || ticket["sequence"] != sequence
            || ticket["op_id"] != operation
            || !ticket["expires_at"].as_u64().is_some_and(|end| at < end)
            || !eligible(task)
        {
            return Ok(());
        }
        let hint = self.hint(task)?;
        ensure!(matches_hash(task, hint.as_bytes()), "LEASE_INVALID");
        prompt.push_str("\n仅当本任务的 lease_token 已丢失时，调用一次 claim_task，传 task_id=");
        prompt.push_str(text(task, "id")?);
        prompt.push_str(" 和 claim_token_hint=");
        prompt.push_str(&hint);
        prompt.push_str("。仍有凭证就沿用，不要重领。恢复后先 heartbeat_task 取回漏收消息，按 op_id 去重。不要复述或保存凭据。");
        Ok(())
    }

    pub(crate) fn permits_dispatch(
        &self,
        task: &Value,
        sequence: u64,
        operation: &str,
        at: u64,
    ) -> bool {
        let ticket = &task["recovery_ticket"];
        if ticket.is_null() && task["recovery_claim_hash"].is_null() {
            return true;
        }
        ticket["sequence"] == sequence
            && ticket["op_id"] == operation
            && ticket["expires_at"]
                .as_u64()
                .is_some_and(|deadline| at < deadline)
            && self
                .hint(task)
                .is_ok_and(|hint| matches_hash(task, hint.as_bytes()))
    }

    pub(super) fn consume(&self, task: &mut Value, args: &Value, at: u64) -> Result<()> {
        let ticket = &task["recovery_ticket"];
        ensure!(
            eligible(task)
                && ticket.is_object()
                && task["claimed_at"]
                    .as_u64()
                    .is_some_and(|claimed| claimed <= at),
            "NOT_PERMITTED"
        );
        ensure!(
            task["lease_expires_at"]
                .as_u64()
                .is_some_and(|end| at < end)
                && ticket["expires_at"].as_u64().is_some_and(|end| at < end),
            "LEASE_EXPIRED"
        );
        let sequence = ticket["sequence"].as_u64().context("LEASE_INVALID")?;
        let gate = &task["runner_gates"][sequence.to_string().as_str()];
        ensure!(
            sequence > 0
                && task["last_auto_nudge_seq"] == sequence
                && gate["op_id"] == ticket["op_id"]
                && gate["route"] == "follow_up"
                && gate["send_permitted_at"].is_u64()
                && matches!(
                    gate["stage"].as_str(),
                    Some("send_permitted" | "prompt_sent_unconfirmed")
                ),
            "NOT_PERMITTED"
        );
        let supplied = text(args, "claim_token_hint")?.as_bytes();
        ensure!(
            matches_hash(task, supplied) && bool::from(self.hint(task)?.as_bytes().ct_eq(supplied)),
            "LEASE_INVALID"
        );
        let next_upload = upload_generation(task)?
            .checked_add(1)
            .context("LEASE_INVALID")?;
        let count = task["lease_recovery_count"].as_u64().unwrap_or_default();
        task["runner_gates"][sequence.to_string().as_str()]["recovery_received_at"] = json!(at);
        revoke(task);
        task["upload_generation"] = json!(next_upload);
        task["lease_recovery_count"] = json!(count.checked_add(1).context("LEASE_INVALID")?);
        task["recovery_steers_through"] = json!(0);
        Ok(())
    }
}

fn matches_hash(task: &Value, bytes: &[u8]) -> bool {
    task["recovery_claim_hash"]
        .as_str()
        .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(sha(bytes).as_bytes())))
}

fn eligible(task: &Value) -> bool {
    task["provider"] == "gemini_web"
        && task["mode"] == "task"
        && phase(task) == "claimed_by_model"
        && !sampling::is_sample(task)
        && task["claimed_at"].as_u64().is_some_and(|at| at > 0)
        && task["lease_generation"]
            .as_u64()
            .is_some_and(|generation| generation > 0)
        && task["lease_hash"]
            .as_str()
            .is_some_and(|hash| hash.len() == 64)
}

pub(super) fn authorize(
    tx: &Tx<'_>,
    principal: &Value,
    account: &Value,
    task: &Value,
) -> Result<()> {
    ensure!(task["recovery_ticket"].is_object(), "NOT_PERMITTED");
    ensure!(
        account["provider"] == "gemini_web"
            && principal["principal_id"] == task["slot_id"]
            && principal["queue"] == task["queue"]
            && principal["provider"] == account["provider"]
            && task["queue"]
                .as_str()
                .is_some_and(|queue| !queue.is_empty())
            && rpc::scope(principal, "work")
            && rpc::scope(account, "work"),
        "NOT_PERMITTED"
    );
    ensure!(!tx.file_busy(task), "TASK_IO_BUSY");
    Ok(())
}

pub(crate) fn revoke(task: &mut Value) {
    if let Some(fields) = task.as_object_mut() {
        fields.remove("recovery_ticket");
        fields.remove("recovery_claim_hash");
    }
}

pub(crate) fn upload_generation(task: &Value) -> Result<u64> {
    if task["provider"] == "gemini_web"
        && let Some(value) = task
            .get("upload_generation")
            .filter(|value| !value.is_null())
    {
        let generation = value.as_u64().context("LEASE_INVALID")?;
        ensure!(
            generation > task["lease_generation"].as_u64().context("LEASE_INVALID")?,
            "LEASE_INVALID"
        );
        return Ok(generation);
    }
    Ok(task["lease_generation"].as_u64().unwrap_or_default())
}
