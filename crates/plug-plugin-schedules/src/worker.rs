use super::*;
use plug_capability_api::{
    notify::{
        BridgeClaim, BridgePoll, BridgeSource, DeliveryError, DeliveryOutcome, DeliveryRequest,
        SkipReason,
    },
};
use std::time::Duration;
use tokio::task::JoinSet;

const DEADLINE_MS: i64 = 120_000;
const MAX_SENDS: usize = 4;

impl Record {
    pub(super) fn due(&self) -> i64 {
        let next = if self.schedule.def.paused {
            i64::MAX
        } else {
            self.schedule.next_run_at_ms
        };
        match &self.flight {
            None => next,
            Some(f) if matches!(f.phase, Phase::Ready) => i64::MIN,
            Some(f) => next.min(f.started_at_ms + DEADLINE_MS),
        }
    }
    fn notification(&self, space: &SpaceId) -> Notification {
        let s = &self.schedule;
        let flight = self.flight.as_ref().expect("active delivery");
        let mut n = Notification::new(
            s.in_flight_delivery_id.clone().expect("active delivery"),
            space.clone(),
            s.schedule_id.clone(),
            flight.name.clone(),
        );
        n.instruction = flight.prompt.clone();
        n.item_count = 1;
        n
    }
}

impl SchedulesPlugin {
    fn checkpoint_cmd(base: Revision, record: &Record) -> PluginCommand {
        PluginCommand {
            plugin_id: ID.into(),
            name: "checkpoint".into(),
            params: json!({"base":base,"record":record}),
        }
    }
    async fn checkpoint(
        k: &Kernel,
        space: &SpaceId,
        base: Revision,
        record: &Record,
    ) -> Result<(), ApiError> {
        k.invoke_plugin_command(
            &ActorContext::system(SYSTEM),
            space,
            Self::checkpoint_cmd(base, record),
            None,
            false,
        )
        .await?;
        Ok(())
    }
    pub(super) async fn run(self, k: Arc<Kernel>, mut stop: watch::Receiver<bool>) {
        let mut sends = JoinSet::new();
        let mut deadlines = BTreeMap::new();
        loop {
            if *stop.borrow() {
                return;
            }
            let work = async {
                while sends.try_join_next().is_some() {}
                let spaces = k.list_spaces().await?;
                for meta in spaces {
                    let s = &meta.space_id;
                    let now = self.clock.now_ms();
                    if deadlines.get(s).is_some_and(|&(inc, head, next)| {
                        inc == meta.incarnation && head == meta.head_rev && next > now
                    }) {
                        continue;
                    }
                    match self.tick(&k, s, now, &mut sends).await {
                        Ok(next) => {
                            deadlines.insert(s.clone(), (meta.incarnation, meta.head_rev, next));
                        }
                        Err(e) if e.code != ErrorCode::WriteConflict => {
                            eprintln!("schedule worker in {s}: {:?}", e.code)
                        }
                        Err(_) => {}
                    }
                }
                Ok::<(), ApiError>(())
            };
            tokio::select! {
                biased;
                _ = stop.changed() => return,
                result = work => if let Err(e) = result { eprintln!("schedule worker: {:?}", e.code) }
            }
            tokio::select! {
                _ = stop.changed() => return,
                _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                _ = sends.join_next(), if !sends.is_empty() => {},
            }
        }
    }

    async fn tick(
        &self,
        k: &Arc<Kernel>,
        space: &SpaceId,
        now: i64,
        sends: &mut JoinSet<()>,
    ) -> Result<i64, ApiError> {
        let r = k.storage().snapshot(space).await?;
        let deadlines = Record::deadlines(r.as_ref(), now).await?;
        drop(r);
        let mut next = i64::MAX;
        for (id, due) in deadlines {
            next = next.min(due);
            if due > now || sends.len() >= MAX_SENDS {
                continue;
            }
            // Each checkpoint changes the head. Re-read under a fresh snapshot
            // and never send on a stale decision, even with competing daemons.
            let r = k.storage().snapshot(space).await?;
            let head = r.space_meta().await?.head_rev;
            let Some(mut rec) = Record::get(r.as_ref(), &id, now).await? else {
                continue;
            };
            let mut changed = rec.advance(now)?;
            if let Some(f) = &rec.flight
                && !matches!(f.phase, Phase::Ready)
                && f.started_at_ms + DEADLINE_MS <= now
            {
                match f.phase {
                    Phase::Bridge { claim: None, .. } => {
                        rec.finish(now, Status::Unavailable, Some("bridge offline"))
                    }
                    _ => rec.finish(now, Status::Failed, Some("delivery unconfirmed")),
                }
                changed = true;
            }
            let mut local = false;
            if let Some(f) = &mut rec.flight
                && matches!(f.phase, Phase::Ready)
            {
                let target = rec.schedule.def.target_id;
                f.started_at_ms = now;
                if !self
                    .eligible(r.as_ref(), &ActorContext::system(SYSTEM), target, now)
                    .await?
                {
                    rec.finish(
                        now,
                        Status::Unavailable,
                        Some("inactive or missing principal"),
                    );
                } else {
                    match self.sink.bridge_target(r.as_ref(), target).await {
                        Ok(Some(target)) if self.bridge_enabled => {
                            f.phase = Phase::Bridge {
                                target,
                                claim: None,
                            }
                        }
                        Ok(Some(_)) => {
                            rec.finish(now, Status::Unavailable, Some("bridge disabled"))
                        }
                        Err(_) => rec.finish(now, Status::Unavailable, Some("binding unavailable")),
                        Ok(None) => {
                            f.phase = Phase::Dispatching;
                            local = true
                        }
                    }
                }
                changed = true;
            }
            drop(r);
            if !changed {
                continue;
            }
            Self::checkpoint(k, space, head, &rec).await?;
            if local {
                let worker = self.clone();
                let k = k.clone();
                let n = rec.notification(space);
                sends.spawn(async move {
                    if let Err(e) = worker.send(&k, n).await {
                        eprintln!("schedule delivery: {:?}", e.code);
                    }
                });
            }
        }
        Ok(next)
    }

    async fn send(&self, k: &Kernel, n: Notification) -> Result<(), ApiError> {
        let now = self.clock.now_ms();
        let r = k.storage().snapshot(&n.space_id).await?;
        let Some(rec) = Record::get(r.as_ref(), &n.subscription_id, now)
            .await?
            .filter(|rec| rec.schedule.in_flight_delivery_id.as_ref() == Some(&n.delivery_id))
        else {
            return Ok(());
        };
        let target = rec.schedule.def.target_id;
        let (status, error) = if !self
            .eligible(r.as_ref(), &ActorContext::system(SYSTEM), target, now)
            .await?
        {
            (Status::Unavailable, Some("inactive or missing principal"))
        } else {
            let req = DeliveryRequest::new(&n, target, r.as_ref());
            match tokio::time::timeout(Duration::from_secs(45), self.sink.deliver(&req)).await {
                Ok(Ok(DeliveryOutcome::Accepted(_))) => (Status::Delivered, None),
                Ok(Ok(DeliveryOutcome::Skipped(SkipReason::RecipientUnbound))) => {
                    (Status::Unavailable, Some("recipient unbound"))
                }
                Ok(Ok(DeliveryOutcome::Skipped(_))) => {
                    (Status::Unavailable, Some("provider missing"))
                }
                Ok(Err(DeliveryError::Unavailable | DeliveryError::Unreachable)) => {
                    (Status::Unavailable, Some("provider unavailable"))
                }
                Ok(Err(DeliveryError::Timeout)) | Err(_) => {
                    (Status::Failed, Some("delivery timed out"))
                }
                _ => (Status::Failed, Some("delivery rejected")),
            }
        };
        drop(r);
        // Retry only the receipt, never the external send.
        loop {
            let now = self.clock.now_ms();
            let r = k.storage().snapshot(&n.space_id).await?;
            let head = r.space_meta().await?.head_rev;
            let Some(mut rec) = Record::get(r.as_ref(), &n.subscription_id, now)
                .await?
                .filter(|rec| rec.schedule.in_flight_delivery_id.as_ref() == Some(&n.delivery_id))
            else {
                return Ok(());
            };
            drop(r);
            rec.advance(now)?;
            rec.finish(now, status, error);
            match Self::checkpoint(k, &n.space_id, head, &rec).await {
                Err(e) if e.code == ErrorCode::WriteConflict => continue,
                result => return result,
            }
        }
    }

}

#[async_trait]
impl BridgeSource for SchedulesPlugin {
    /// Called by the authenticated bridge after verifying the current binding,
    /// presence lease and credential. Pin the exact claimant before handoff.
    async fn prepare(&self, p: &BridgePoll<'_>) -> Result<Option<BridgeClaim>, ApiError> {
        if !self.bridge_enabled
            || !p
                .sink
                .ids()
                .iter()
                .any(|id| self.sink.ids().contains(id))
        {
            return Ok(None);
        }
        let meta = p.snapshot.space_meta().await?;
        let now = self.clock.now_ms();
        let mut records = Record::for_bridge(p.snapshot, p.subscriber, now).await?;
        records.sort_by_key(|rec| rec.flight.as_ref().map(|f| f.started_at_ms));
        for mut rec in records {
            let Some(f) = &mut rec.flight else { continue };
            let addressed = rec.schedule.def.target_id == p.subscriber;
            let Phase::Bridge {
                target: bound,
                claim,
            } = &mut f.phase
            else {
                continue;
            };
            if let Some(id) = p.queued {
                if rec.schedule.in_flight_delivery_id.as_deref() != Some(id) {
                    continue;
                }
                if !addressed
                    || p.target != bound
                    || !claim
                        .as_ref()
                        .is_some_and(|(s, key)| s == p.session && key == p.credential)
                {
                    return Err(denied());
                }
                rec.advance(now)?;
                rec.finish(now, Status::Delivered, None);
                return Ok(Some(BridgeClaim {
                    actor: ActorContext::system(SYSTEM),
                    checkpoint: Self::checkpoint_cmd(meta.head_rev, &rec),
                    notification: None,
                }));
            }
            if !addressed
                || p.target != bound
                || claim.is_some()
                || f.started_at_ms + DEADLINE_MS <= now
            {
                continue;
            }
            *claim = Some((p.session.clone(), p.credential.to_owned()));
            let notice = rec.notification(&meta.space_id);
            return Ok(Some(BridgeClaim {
                actor: ActorContext::system(SYSTEM),
                checkpoint: Self::checkpoint_cmd(meta.head_rev, &rec),
                notification: Some(notice),
            }));
        }
        Ok(None)
    }
}
