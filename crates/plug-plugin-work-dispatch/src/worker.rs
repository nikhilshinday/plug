use super::*;
use plug_capability_api::notify::{
    BridgeClaim, BridgePoll, BridgeSource, DeliveryError, DeliveryOutcome, DeliveryRequest,
};
use std::time::Duration;

// Public revisions omit plugin state. A state-only commit may be a lease
// claim/release or an explicit evaluation. Coalesce relevant revisions into
// one live sweep so a replay never sends work that has since been held.
async fn needs_sweep(
    r: &dyn StorageReader,
    state: &State,
    meta: &SpaceMeta,
    cfg: &Settings,
    now: i64,
) -> Result<bool, ApiError> {
    if state.cursor_rev < meta.history_floor
        || state.ontology_rev != meta.ontology_rev
        || state.next_wake_ms.is_some_and(|t| t <= now)
    {
        return Ok(true);
    }
    let mut cursor = state.cursor_rev;
    while cursor < meta.head_rev {
        let entries = r.scan_revisions(cursor, 128).await?;
        if entries.is_empty() {
            return Ok(true);
        }
        for entry in entries {
            if entry.redacted
                || entry.rev != cursor.next()
                || entry.node_diffs.is_empty() && entry.edge_diffs.is_empty()
                || cfg.rules.iter().any(|rule| rule.watches(&entry))
            {
                return Ok(true);
            }
            cursor = entry.rev;
        }
    }
    Ok(false)
}

async fn checkpoint(k: &Kernel, meta: &SpaceMeta, state: &State) -> Result<(), ApiError> {
    k.invoke_plugin_command(
        &ActorContext::system(SYSTEM),
        &meta.space_id,
        state.checkpoint(meta),
        None,
        false,
    )
    .await?;
    Ok(())
}

impl WorkDispatchPlugin {
    pub(super) async fn run(self, k: Arc<Kernel>, mut stop: watch::Receiver<bool>) {
        while !*stop.borrow() {
            let work = async {
                for space in k.list_spaces().await? {
                    if let Err(err) = self.tick(&k, &space.space_id, &SystemClock).await
                        && err.code != ErrorCode::WriteConflict
                    {
                        eprintln!("dispatch worker in {}: {:?}", space.space_id, err.code);
                    }
                }
                Ok::<(), ApiError>(())
            };
            tokio::select! { biased; _ = stop.changed() => return, _ = work => {} }
            tokio::select! {
                _ = stop.changed() => return,
                _ = self.wake.notified() => {},
                _ = tokio::time::sleep(Duration::from_secs(1)) => {},
            }
        }
    }

    pub(super) async fn tick(
        &self,
        k: &Kernel,
        s: &SpaceId,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        let r = k.storage().snapshot(s).await?;
        let meta = r.space_meta().await?;
        let doc = ontology(r.as_ref(), &meta).await?;
        let cfg = Settings::read(&doc)?;
        if !cfg.enabled {
            return Ok(());
        }
        let now = clock.now_ms();
        let mut state = State::load(r.as_ref(), now).await?;
        let should_checkpoint = state.due(&meta, now);
        if should_checkpoint {
            if needs_sweep(r.as_ref(), &state, &meta, &cfg, now).await? {
                self.plan(r.as_ref(), &doc, &cfg, &mut state, now).await?;
            }
            state.cursor_rev = meta.head_rev;
            state.ontology_rev = meta.ontology_rev;
        }
        drop(r);
        if should_checkpoint {
            checkpoint(k, &meta, &state).await?;
        }
        // A durable queue survives shutdown between admission and claim.
        for (key, _) in state
            .attempts
            .iter()
            .filter(|(_, a)| a.last_status == Status::Queued && a.target.is_none())
            .take(32)
        {
            self.deliver(k, s, key, clock).await?;
        }
        Ok(())
    }

    async fn deliver(
        &self,
        k: &Kernel,
        s: &SpaceId,
        key: &str,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        let r = k.storage().snapshot(s).await?;
        let meta = r.space_meta().await?;
        let now = clock.now_ms();
        let mut state = State::load(r.as_ref(), now).await?;
        if state.paused || state.due(&meta, now) {
            return Err(conflict());
        }
        let Some(a) = state
            .attempts
            .get(key)
            .filter(|a| a.last_status == Status::Queued && a.target.is_none())
        else {
            return Ok(());
        };
        let manager = a.last_manager_id;
        let doc = ontology(r.as_ref(), &meta).await?;
        let cfg = Settings::read(&doc)?;
        let notice = self.notification(r.as_ref(), &doc, &cfg, a, now).await?;
        drop(r);
        // A crash after this point is indeterminate. Never repeat a claim,
        // even if the process exited before recording the provider receipt.
        state.finish(key, Status::Dispatching, now);
        checkpoint(k, &meta, &state).await?;
        let reader = k.storage().snapshot(s).await?;
        let current = reader.space_meta().await?;
        if current.head_rev != meta.head_rev.next() || current.incarnation != meta.incarnation {
            // No call has been made yet. Return the claim to the live planner.
            drop(reader);
            return receipt(
                k,
                s,
                key,
                &notice.delivery_id,
                Status::Queued,
                clock.now_ms(),
            )
            .await;
        }
        let request = DeliveryRequest::new(&notice, manager, reader.as_ref());
        let status = match tokio::time::timeout(
            Duration::from_secs(30),
            self.sink.deliver(&request),
        )
        .await
        {
            Ok(Ok(DeliveryOutcome::Accepted(_))) => Status::Dispatched,
            Ok(Ok(DeliveryOutcome::Skipped(_)) | Err(DeliveryError::Unavailable)) => {
                Status::Unavailable
            }
            _ => Status::Failed,
        };
        drop(reader);
        receipt(k, s, key, &notice.delivery_id, status, clock.now_ms()).await
    }
}

// A competing pause, graph edit or remote claim can win a write race. Retry
// just the receipt against current state, never the external effect.
async fn receipt(
    k: &Kernel,
    s: &SpaceId,
    key: &str,
    id: &str,
    status: Status,
    now: i64,
) -> Result<(), ApiError> {
    loop {
        let r = k.storage().snapshot(s).await?;
        let meta = r.space_meta().await?;
        let mut state = State::load(r.as_ref(), now).await?;
        drop(r);
        if !state
            .attempts
            .get(key)
            .is_some_and(|a| a.dispatch_id == id && a.last_status == Status::Dispatching)
        {
            return Ok(());
        }
        state.finish(key, status, now);
        if matches!(status, Status::Queued | Status::Unavailable) {
            state.next_wake_ms = Some(now);
        }
        match checkpoint(k, &meta, &state).await {
            Err(err) if err.code == ErrorCode::WriteConflict => continue,
            result => return result,
        }
    }
}

#[async_trait]
impl BridgeSource for WorkDispatchPlugin {
    async fn prepare(&self, p: &BridgePoll<'_>) -> Result<Option<BridgeClaim>, ApiError> {
        let meta = p.snapshot.space_meta().await?;
        let doc = ontology(p.snapshot, &meta).await?;
        let cfg = Settings::read(&doc)?;
        if !cfg.enabled || !self.bridge_enabled {
            return Ok(None);
        }
        let mut state = State::load(p.snapshot, p.now_ms).await?;
        let notification = if let Some(id) = p.queued {
            let Some((key, a)) = state.attempts.iter().find(|(_, a)| a.dispatch_id == id) else {
                return Ok(None);
            };
            if a.last_manager_id != p.subscriber
                || a.target.as_ref() != Some(p.target)
                || a.claimed_by.as_ref() != Some(p.session)
            {
                return Err(denied());
            }
            if a.last_status != Status::Dispatching {
                return Ok(None);
            }
            let key = key.clone();
            state.finish(&key, Status::Dispatched, p.now_ms);
            None
        } else {
            if state.paused || state.due(&meta, p.now_ms) {
                return Ok(None);
            }
            let mut delivery = None;
            for (key, a) in &mut state.attempts {
                if a.last_manager_id != p.subscriber
                    || a.last_status != Status::Queued
                    || a.target.as_ref() != Some(p.target)
                    || !cfg
                        .rules
                        .iter()
                        .any(|r| r.id == a.rule_id && p.sink.ids().contains(&r.sink.as_str()))
                    || p.view.get_node(a.last_manager_id).await?.is_none()
                    || p.view.get_node(a.work_node_id).await?.is_none()
                    || p.view.get_node(a.project_id).await?.is_none()
                {
                    continue;
                }
                let notice = self
                    .notification(p.snapshot, &doc, &cfg, a, p.now_ms)
                    .await?;
                a.claimed_by = Some(p.session.clone());
                delivery = Some((key.clone(), notice));
                break;
            }
            let Some((key, notice)) = delivery else {
                return Ok(None);
            };
            state.finish(&key, Status::Dispatching, p.now_ms);
            Some(notice)
        };
        Ok(Some(BridgeClaim {
            actor: ActorContext::system(SYSTEM),
            checkpoint: state.checkpoint(&meta),
            notification,
        }))
    }
}
