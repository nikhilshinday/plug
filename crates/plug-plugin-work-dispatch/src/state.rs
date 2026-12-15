use super::*;
use plug_capability_api::agents::{BridgeSessionId, BridgeTarget};
use std::collections::VecDeque;

pub(super) const HISTORY_LIMIT: usize = 256;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct State {
    pub cursor_rev: Revision,
    pub ontology_rev: u64,
    pub paused: bool,
    pub next_wake_ms: Option<i64>,
    pub attempts: BTreeMap<String, Attempt>,
    pub history: VecDeque<Record>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Queued,
    Dispatching,
    Dispatched,
    SuppressedConcurrency,
    SuppressedCooldown,
    SuppressedNoManager,
    Paused,
    Unavailable,
    Failed,
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Attempt {
    pub rule_id: String,
    pub work_node_id: NodeId,
    pub project_id: NodeId,
    pub last_manager_id: NodeId,
    pub last_dispatched_at_ms: i64,
    pub last_work_rev: Revision,
    pub last_status: Status,
    pub dispatch_id: String,
    pub target: Option<BridgeTarget>,
    pub claimed_by: Option<BridgeSessionId>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Record {
    pub at_ms: i64,
    pub rule_id: String,
    pub work_node_id: NodeId,
    pub work_rev: Revision,
    pub project_id: Option<NodeId>,
    pub manager_id: Option<NodeId>,
    pub dispatch_id: Option<String>,
    pub status: Status,
}

impl Attempt {
    pub fn deadline(&self, rule: &DispatchRule) -> i64 {
        self.last_dispatched_at_ms
            .saturating_add(rule.cooldown_ms as i64)
    }

    /// Timeouts can follow acceptance at the destination. Keep their slots
    /// until the cooldown ends, even if the caller never received a receipt.
    pub fn reserves(&self, rule: &DispatchRule, now: i64) -> bool {
        self.deadline(rule) > now
            && matches!(
                self.last_status,
                Status::Dispatching | Status::Dispatched | Status::Failed
            )
    }

    pub fn record(&self, now: i64) -> Record {
        Record {
            at_ms: now,
            rule_id: self.rule_id.clone(),
            work_node_id: self.work_node_id,
            work_rev: self.last_work_rev,
            project_id: Some(self.project_id),
            manager_id: Some(self.last_manager_id),
            dispatch_id: Some(self.dispatch_id.clone()),
            status: self.last_status,
        }
    }
}

impl State {
    pub async fn load(r: &dyn StorageReader, now: i64) -> Result<Self, ApiError> {
        r.get_plugin_state(&ID.into(), b"state", now)
            .await?
            .as_deref()
            .map(serde_json::from_slice)
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(|_| ApiError::new(ErrorCode::InternalError, "invalid dispatch state"))
    }

    pub fn due(&self, meta: &SpaceMeta, now: i64) -> bool {
        self.ontology_rev != meta.ontology_rev
            || self.cursor_rev < meta.head_rev
            || self.next_wake_ms.is_some_and(|t| t <= now)
    }

    /// Remove unclaimed reservations before planning. Reinsert only offers
    /// that still satisfy the live readiness, routing and capacity checks.
    pub fn take_pending(&mut self, key: &str, rule: &DispatchRule, now: i64) -> Option<Attempt> {
        let a = self.attempts.get(key)?;
        match a.last_status {
            Status::Queued if a.deadline(rule) > now => return self.attempts.remove(key),
            Status::Queued => self.finish(key, Status::Unavailable, now),
            Status::Dispatching if a.deadline(rule) <= now => self.finish(key, Status::Failed, now),
            _ => {}
        }
        None
    }

    pub fn wake_at(&mut self, deadline: i64) {
        self.next_wake_ms = Some(self.next_wake_ms.unwrap_or(i64::MAX).min(deadline));
    }

    pub fn audit(&mut self, record: Record) {
        self.history.push_front(record);
        self.history.truncate(HISTORY_LIMIT);
    }

    pub fn finish(&mut self, key: &str, status: Status, now: i64) {
        let attempt = self.attempts.get_mut(key).expect("existing dispatch");
        if status == Status::Dispatching {
            // A remote reservation may wait for a poll. Start the actual
            // cooldown when the manager receives the handoff.
            attempt.last_dispatched_at_ms = now;
        }
        attempt.last_status = status;
        let record = attempt.record(now);
        // Complete the in-flight receipt without counting a second dispatch.
        self.history.retain(|old| {
            old.status != Status::Dispatching || old.dispatch_id != record.dispatch_id
        });
        if status != Status::Queued {
            self.audit(record);
        }
    }

    pub fn checkpoint(&self, meta: &SpaceMeta) -> PluginCommand {
        PluginCommand {
            plugin_id: ID.into(),
            name: "checkpoint".into(),
            params: json!({"base":meta.head_rev,"incarnation":meta.incarnation,"state":self}),
        }
    }
}
