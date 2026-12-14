use super::*;
use cron::Cron;
use plug_capability_api::agents::{BridgeSessionId, BridgeTarget};
use std::collections::VecDeque;

pub const HISTORY: usize = 100;
const PREFIX: &[u8] = b"schedule/";
const DEADLINES: &[u8] = b"deadline/";

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Overlap {
    #[default]
    Skip,
    Queue,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub name: String,
    pub target_id: NodeId,
    pub cron: String,
    #[serde(default = "utc")]
    pub timezone: String,
    pub prompt: String,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub overlap_policy: Overlap,
    #[serde(default = "one")]
    pub max_catchup_slots: u32,
}
fn utc() -> String {
    "UTC".into()
}
fn one() -> u32 {
    1
}

impl Definition {
    pub fn parse(value: Value) -> Result<Self, ApiError> {
        let def: Self = serde_json::from_value(value).map_err(|_| {
            invalid("expected name, target_id, cron, prompt and optional schedule settings")
        })?;
        if def.name.trim().is_empty() || def.name.len() > 256 || def.name.contains(['\n', '\r']) {
            return Err(invalid("name must be a single line of 1 to 256 bytes"));
        }
        if def.prompt.trim().is_empty() || def.prompt.len() > 16384 {
            return Err(invalid("prompt must be 1 to 16384 bytes"));
        }
        if def.max_catchup_slots > 16 {
            return Err(invalid("max_catchup_slots must be between 0 and 16"));
        }
        Ok(def)
    }
    fn next(&self, now: i64) -> Result<i64, ApiError> {
        Cron::parse(&self.cron, &self.timezone)?.next(now)
    }
}

#[derive(Serialize, Deserialize)]
pub struct Schedule {
    pub schedule_id: String,
    #[serde(flatten)]
    pub def: Definition,
    pub next_run_at_ms: i64,
    pub last_run_at_ms: Option<i64>,
    pub in_flight_delivery_id: Option<String>,
    pub queued_pending: bool,
    pub created_by: ActorId,
    pub updated_at_ms: i64,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trigger {
    Cron,
    Catchup,
    Manual,
    Queued,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Delivered,
    SkippedOverlap,
    Queued,
    Unavailable,
    Failed,
}

#[derive(Serialize, Deserialize)]
pub struct Run {
    run_id: String,
    pub target_id: NodeId,
    schedule_id: String,
    scheduled_for_ms: i64,
    started_at_ms: i64,
    finished_at_ms: i64,
    trigger: Trigger,
    pub status: Status,
    delivery_id: Option<String>,
    error: Option<String>,
}

/// Ready is replayable. Dispatching and a claimed bridge handoff are never
/// replayed, even if we lose the provider response or the daemon restarts.
#[derive(Serialize, Deserialize)]
pub enum Phase {
    Ready,
    Dispatching,
    Bridge {
        target: BridgeTarget,
        claim: Option<(BridgeSessionId, String)>,
    },
}
#[derive(Serialize, Deserialize)]
pub struct Flight {
    pub phase: Phase,
    pub name: String,
    pub prompt: String,
    pub started_at_ms: i64,
    pub scheduled_for_ms: i64,
    pub trigger: Trigger,
}

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub schedule: Schedule,
    pub runs: VecDeque<Run>,
    pub flight: Option<Flight>,
    queued_for_ms: Option<i64>,
    catchup: VecDeque<i64>,
}

fn bridge_prefix(target: NodeId) -> Vec<u8> {
    format!("bridge/{target}/").into_bytes()
}
fn key(id: &str) -> Vec<u8> {
    [PREFIX, id.as_bytes()].concat()
}
fn remove(key: Vec<u8>) -> PluginStateOp {
    PluginStateOp::Delete {
        plugin_id: ID.into(),
        key,
    }
}
fn set(key: Vec<u8>, value: &impl Serialize) -> Result<PluginStateOp, ApiError> {
    Ok(PluginStateOp::Set {
        plugin_id: ID.into(),
        key,
        value: serde_json::to_vec(value).map_err(|_| invalid("cannot encode schedule"))?,
        expires_at_ms: None,
    })
}
fn decode(bytes: &[u8]) -> Result<Record, ApiError> {
    serde_json::from_slice(bytes).map_err(|_| invalid("invalid stored schedule"))
}

impl Record {
    pub async fn get(r: &dyn StorageReader, id: &str, now: i64) -> Result<Option<Self>, ApiError> {
        r.get_plugin_state(&ID.into(), &key(id), now)
            .await?
            .as_deref()
            .map(decode)
            .transpose()
    }
    pub async fn scan(r: &dyn StorageReader, now: i64) -> Result<Vec<Self>, ApiError> {
        r.scan_plugin_state(&ID.into(), PREFIX, now, i64::MAX as usize)
            .await?
            .into_iter()
            .map(|(_, b)| decode(&b))
            .collect()
    }
    pub fn new(
        id: String,
        def: Definition,
        actor: &ActorContext,
        now: i64,
    ) -> Result<Self, ApiError> {
        Ok(Self {
            schedule: Schedule {
                schedule_id: id,
                next_run_at_ms: def.next(now)?,
                def,
                last_run_at_ms: None,
                in_flight_delivery_id: None,
                queued_pending: false,
                created_by: actor.id.clone(),
                updated_at_ms: now,
            },
            runs: VecDeque::new(),
            flight: None,
            queued_for_ms: None,
            catchup: VecDeque::new(),
        })
    }
    // Keep small indexes in the same transaction. An idle worker or a
    // heartbeat from a different principal need not read any run histories.
    fn deadline_key(&self) -> Vec<u8> {
        [DEADLINES, self.schedule.schedule_id.as_bytes()].concat()
    }
    fn bridge_key(&self) -> Vec<u8> {
        [
            bridge_prefix(self.schedule.def.target_id).as_slice(),
            self.schedule.schedule_id.as_bytes(),
        ]
        .concat()
    }
    pub fn delete(&self) -> Vec<PluginStateOp> {
        vec![
            remove(key(&self.schedule.schedule_id)),
            remove(self.deadline_key()),
            remove(self.bridge_key()),
        ]
    }
    pub fn save(&self) -> Result<Vec<PluginStateOp>, ApiError> {
        let id = &self.schedule.schedule_id;
        let due = self.due();
        Ok(vec![
            set(key(id), self)?,
            if due == i64::MAX {
                remove(self.deadline_key())
            } else {
                set(self.deadline_key(), &(id, due))?
            },
            if self
                .flight
                .as_ref()
                .is_some_and(|f| matches!(f.phase, Phase::Bridge { .. }))
            {
                set(self.bridge_key(), id)?
            } else {
                remove(self.bridge_key())
            },
        ])
    }
    pub async fn deadlines(
        r: &dyn StorageReader,
        now: i64,
    ) -> Result<Vec<(String, i64)>, ApiError> {
        r.scan_plugin_state(&ID.into(), DEADLINES, now, i64::MAX as usize)
            .await?
            .into_iter()
            .map(|(_, b)| {
                serde_json::from_slice(&b).map_err(|_| invalid("invalid schedule deadline"))
            })
            .collect()
    }
    pub async fn for_bridge(
        r: &dyn StorageReader,
        target: NodeId,
        now: i64,
    ) -> Result<Vec<Self>, ApiError> {
        let mut records = vec![];
        for (_, bytes) in r
            .scan_plugin_state(&ID.into(), &bridge_prefix(target), now, i64::MAX as usize)
            .await?
        {
            let id: String =
                serde_json::from_slice(&bytes).map_err(|_| invalid("invalid delivery index"))?;
            if let Some(rec) = Self::get(r, &id, now).await? {
                records.push(rec);
            }
        }
        Ok(records)
    }
    pub fn last_status(&self) -> Option<Status> {
        self.runs
            .iter()
            .find(|run| run.target_id == self.schedule.def.target_id)
            .map(|run| run.status)
    }
    pub fn update(&mut self, def: Definition, now: i64) -> Result<(), ApiError> {
        let old = &self.schedule.def;
        let changed =
            def.cron != old.cron || def.timezone != old.timezone || def.target_id != old.target_id;
        if changed || (old.paused && !def.paused) {
            self.schedule.next_run_at_ms = def.next(now)?;
        }
        let pausing = def.paused && !old.paused;
        if changed || pausing {
            self.catchup.clear();
            self.queued_for_ms = None;
            self.schedule.queued_pending = false;
        }
        if pausing
            && self.flight.as_ref().is_some_and(|f| {
                matches!(f.phase, Phase::Ready | Phase::Bridge { claim: None, .. })
            })
        {
            self.finish(now, Status::Unavailable, Some("paused before delivery"));
        }
        self.schedule.def = def;
        self.schedule.updated_at_ms = now;
        Ok(())
    }
    fn log(
        &mut self,
        flight: Flight,
        now: i64,
        status: Status,
        delivery_id: Option<String>,
        error: Option<&str>,
    ) {
        self.runs.push_front(Run {
            run_id: uid(),
            target_id: self.schedule.def.target_id,
            schedule_id: self.schedule.schedule_id.clone(),
            scheduled_for_ms: flight.scheduled_for_ms,
            started_at_ms: flight.started_at_ms,
            finished_at_ms: now,
            trigger: flight.trigger,
            status,
            delivery_id,
            error: error.map(str::to_owned),
        });
        self.runs.truncate(HISTORY);
    }
    pub fn trigger(&mut self, trigger: Trigger, slot: i64, now: i64) {
        let flight = Flight {
            phase: Phase::Ready,
            name: self.schedule.def.name.clone(),
            prompt: self.schedule.def.prompt.clone(),
            started_at_ms: now,
            scheduled_for_ms: slot,
            trigger,
        };
        if self.flight.is_some() {
            match self.schedule.def.overlap_policy {
                Overlap::Skip => self.log(flight, now, Status::SkippedOverlap, None, None),
                Overlap::Queue if self.queued_for_ms.is_none() => {
                    self.queued_for_ms = Some(slot);
                    self.schedule.queued_pending = true;
                    self.log(flight, now, Status::Queued, None, None);
                }
                Overlap::Queue => {}
            }
        } else {
            self.schedule.in_flight_delivery_id = Some(uid());
            self.schedule.last_run_at_ms = Some(now);
            self.flight = Some(flight);
        }
    }
    pub fn finish(&mut self, now: i64, status: Status, error: Option<&str>) {
        let flight = self.flight.take().expect("active delivery");
        let delivery_id = self.schedule.in_flight_delivery_id.take();
        self.log(flight, now, status, delivery_id, error);
        if let Some(slot) = self.catchup.pop_front() {
            self.trigger(Trigger::Catchup, slot, now);
        } else if let Some(slot) = self.queued_for_ms.take() {
            self.schedule.queued_pending = false;
            self.trigger(Trigger::Queued, slot, now);
        }
    }
    /// Jump directly to the future. Only enumerate the bounded number of
    /// requested catch-up slots, never the entire missed interval.
    pub fn advance(&mut self, now: i64) -> Result<bool, ApiError> {
        let slot = self.schedule.next_run_at_ms;
        if self.schedule.def.paused || slot > now {
            return Ok(false);
        }
        let def = &self.schedule.def;
        let cron = Cron::parse(&def.cron, &def.timezone)?;
        self.schedule.next_run_at_ms = cron.next(now)?;
        if now - slot < 60_000 {
            self.trigger(Trigger::Cron, slot, now);
        } else if def.max_catchup_slots > 0 {
            if self.flight.is_none() {
                let mut next = slot;
                for _ in 1..def.max_catchup_slots {
                    next = cron.next(next)?;
                    if next > now {
                        break;
                    }
                    self.catchup.push_back(next);
                }
            }
            self.trigger(Trigger::Catchup, slot, now);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(slots: u32) -> Record {
        let def = Definition::parse(json!({"name":"daily","target_id":"principal","cron":"* * * * *","prompt":"Check","max_catchup_slots":slots})).unwrap();
        Record::new("daily".into(), def, &ActorContext::system("fixture"), 0).unwrap()
    }

    #[test]
    fn catchup_is_bounded_even_across_restart_and_years_of_downtime() {
        let now = 1_800_000_000_001;
        for limit in [0, 1, 3, 16] {
            let mut r = record(limit);
            assert!(r.advance(now).unwrap());
            assert_eq!(r.schedule.next_run_at_ms, now + 59_999);
            let mut deliveries = 0;
            while r.flight.is_some() {
                r = decode(&serde_json::to_vec(&r).unwrap()).unwrap();
                assert!(!r.advance(now).unwrap());
                assert!(matches!(
                    r.flight.as_ref().unwrap().trigger,
                    Trigger::Catchup
                ));
                r.finish(now, Status::Delivered, None);
                deliveries += 1;
                assert!(deliveries <= limit);
            }
            assert_eq!(deliveries, limit);
        }
    }

    #[test]
    fn audit_retains_the_latest_hundred_runs_per_schedule() {
        let mut r = record(1);
        for slot in 0..120 {
            r.trigger(Trigger::Manual, slot, slot);
            r.finish(slot, Status::Failed, Some("rejected"));
        }
        assert_eq!(r.runs.len(), HISTORY);
        assert_eq!(r.runs.front().unwrap().scheduled_for_ms, 119);
        assert_eq!(r.runs.back().unwrap().scheduled_for_ms, 20);
        assert_eq!(r.schedule.last_run_at_ms, Some(119));
        assert!(r.schedule.in_flight_delivery_id.is_none());
    }

    #[test]
    fn pause_cancels_unclaimed_work_and_resume_never_replays_paused_slots() {
        let mut r = record(3);
        r.schedule.def.overlap_policy = Overlap::Queue;
        r.advance(300_000).unwrap();
        r.trigger(Trigger::Manual, 300_001, 300_001);
        assert!(r.schedule.queued_pending);
        let mut def = json!(r.schedule.def);
        def["paused"] = json!(true);
        r.update(Definition::parse(def.clone()).unwrap(), 300_002)
            .unwrap();
        assert!(r.flight.is_none());
        assert!(!r.schedule.queued_pending);
        assert!(!r.advance(600_000).unwrap());
        def["paused"] = json!(false);
        r.update(Definition::parse(def).unwrap(), 600_000).unwrap();
        assert_eq!(r.schedule.next_run_at_ms, 660_000);
        assert!(!r.advance(600_001).unwrap());
    }
}
