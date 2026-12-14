use super::*;
use plug_capability_api::agents::BridgeTarget;
use plug_std_cel::node_value;

#[derive(Serialize)]
pub(super) struct Ready {
    rule_id: String,
    work_node_id: NodeId,
    project_id: Option<NodeId>,
    manager_id: Option<NodeId>,
    active: usize,
    reserved: usize,
    planned: usize,
    load: usize,
    cap: usize,
    eligible: bool,
    reason: Option<Status>,
}

struct Candidate<'a> {
    rule: &'a DispatchRule,
    key: String,
    id: NodeId,
    rev: Revision,
    project: Option<NodeId>,
    manager: Option<NodeId>,
    pending: Option<Attempt>,
}

#[derive(Default)]
struct Load {
    active: BTreeSet<NodeId>,
    reserved: BTreeSet<NodeId>,
    planned: usize,
}

struct Snapshot<'a> {
    plugin: &'a WorkDispatchPlugin,
    reader: &'a dyn StorageReader,
    doc: &'a OntologyDocument,
    now: i64,
}

impl Snapshot<'_> {
    async fn matches(&self, node: &Node, expr: &str) -> Result<bool, ApiError> {
        self.plugin
            .evaluator
            .eval_bool(
                expr,
                &ExprEvalCtx {
                    reader: self.reader,
                    space_id: &node.space_id,
                    actor: &ActorContext::system(SYSTEM),
                    now_ms: self.now,
                    ontology: Some(self.doc),
                    vars: [("node".into(), node_value(node))].into(),
                },
            )
            .await
    }

    async fn active_manager(&self, node: &Node, rule: &DispatchRule) -> Result<bool, ApiError> {
        let ty = self
            .doc
            .node_types
            .get(&node.node_type)
            .ok_or_else(|| invalid("missing recipient type"))?;
        if let Some(principal) = ty
            .compose
            .iter()
            .find(|t| t.trait_key.as_str() == "std.principal")
        {
            if principal.config["authenticatable"] != true {
                return Ok(false);
            }
            if let Some(expr) = principal.config["active_when"].as_str()
                && !self.matches(node, expr).await?
            {
                return Ok(false);
            }
        }
        if let Some(expr) = &rule.manager_route.manager_active_when {
            return self.matches(node, expr).await;
        }
        Ok(true)
    }

    async fn neighbors(
        &self,
        id: NodeId,
        kinds: &[EdgeKindKey],
    ) -> Result<BTreeSet<NodeId>, ApiError> {
        let mut ids = BTreeSet::new();
        for kind in kinds {
            for edge in self.reader.list_edges_out(id, Some(kind)).await? {
                if let Endpoint::Local(to) = edge.to {
                    ids.insert(to);
                    if ids.len() > 5000 {
                        return Err(invalid("dispatch route too large"));
                    }
                }
            }
        }
        Ok(ids)
    }

    // Walk breadth first and count levels bearing recipient edges. Pick a
    // single active recipient deterministically so one item has one owner.
    async fn route(
        &self,
        id: NodeId,
        rule: &DispatchRule,
    ) -> Result<(Option<NodeId>, Option<NodeId>), ApiError> {
        let mut layer = BTreeSet::from([id]);
        let mut seen = layer.clone();
        let mut fallback = None;
        let mut levels = 0;
        for _ in 0..rule.project_route.max_depth {
            let mut next = BTreeSet::new();
            let mut matched = false;
            for parent in layer {
                for project in self.neighbors(parent, &rule.project_route.along).await? {
                    if !seen.insert(project) {
                        continue;
                    }
                    if seen.len() > 5000 {
                        return Err(invalid("dispatch route too large"));
                    }
                    next.insert(project);
                    let recipients = self
                        .neighbors(project, &rule.manager_route.recipient_edges)
                        .await?;
                    if !recipients.is_empty() {
                        matched = true;
                        fallback.get_or_insert(project);
                    } else if fallback.is_none()
                        && let Some(n) = self.reader.get_node(project).await?
                        && rule.manager_route.recipient_edges.iter().any(|k| {
                            self.doc.edge_types.get(k).is_some_and(|edge| {
                                edge.from_types.is_empty() || edge.from_types.contains(&n.node_type)
                            })
                        })
                    {
                        fallback = Some(project);
                    }
                    for recipient in recipients {
                        if let Some(n) = self.reader.get_node(recipient).await?
                            && self.active_manager(&n, rule).await?
                        {
                            return Ok((Some(project), Some(recipient)));
                        }
                    }
                }
            }
            levels += usize::from(matched);
            if levels >= rule.manager_route.levels || next.is_empty() {
                break;
            }
            layer = next;
        }
        Ok((fallback, None))
    }

    async fn delivery_target(
        &self,
        rule: &DispatchRule,
        manager: NodeId,
    ) -> Result<Option<BridgeTarget>, Status> {
        let sink = &self.plugin.sink;
        if !sink.ids().contains(&rule.sink.as_str())
            || sink
                .binding(self.reader, manager)
                .await
                .map_err(|_| Status::Unavailable)?
                == Some(false)
        {
            return Err(Status::Unavailable);
        }
        let target = sink
            .bridge_target(self.reader, manager)
            .await
            .map_err(|_| Status::Unavailable)?;
        if target.is_some() && !self.plugin.bridge_enabled {
            return Err(Status::Unavailable);
        }
        Ok(target)
    }
}

impl Candidate<'_> {
    fn suppress(&self, state: &mut State, status: Status, now: i64) {
        let attempt = state.attempts.get_mut(&self.key);
        if let Some(a) = attempt.as_ref()
            && status == Status::SuppressedCooldown
            && a.last_work_rev == self.rev
        {
            return;
        }
        let dispatch_id = attempt.map(|a| {
            // Consume edits seen during cooldown. Expiring the reservation
            // alone must never trigger another offer for the same revision.
            if status == Status::SuppressedCooldown {
                a.last_work_rev = self.rev;
            }
            a.dispatch_id.clone()
        });
        if state
            .history
            .iter()
            .find(|h| h.rule_id == self.rule.id && h.work_node_id == self.id)
            .is_some_and(|h| {
                h.status == status
                    && h.work_rev == self.rev
                    && h.manager_id == self.manager
                    && h.project_id == self.project
            })
        {
            return;
        }
        state.audit(Record {
            at_ms: now,
            rule_id: self.rule.id.clone(),
            work_node_id: self.id,
            work_rev: self.rev,
            project_id: self.project,
            manager_id: self.manager,
            dispatch_id,
            status,
        });
    }

    async fn admit(self, view: &Snapshot<'_>, load: &mut Load, state: &mut State) -> Ready {
        let now = view.now;
        let cap = self.rule.cap();
        let mut row = Ready {
            rule_id: self.rule.id.clone(),
            work_node_id: self.id,
            project_id: self.project,
            manager_id: self.manager,
            active: load.active.len(),
            reserved: 0,
            planned: load.planned,
            load: 0,
            cap,
            eligible: false,
            reason: None,
        };
        let decision = if state.paused {
            Err(Status::Paused)
        } else if let (Some(project), Some(manager)) = (self.project, self.manager) {
            if state
                .attempts
                .get(&self.key)
                .is_some_and(|a| a.deadline(self.rule) > now || a.last_work_rev == self.rev)
                || load.reserved.contains(&self.id)
            {
                Err(Status::SuppressedCooldown)
            } else if load.active.contains(&self.id)
                || load.active.len() + load.reserved.len() >= cap
            {
                Err(Status::SuppressedConcurrency)
            } else {
                view.delivery_target(self.rule, manager)
                    .await
                    .map(|target| (project, manager, target))
            }
        } else {
            Err(Status::SuppressedNoManager)
        };
        match decision {
            Err(status) => {
                row.reason = Some(status);
                self.suppress(state, status, now);
            }
            Ok((project, manager, target)) => {
                let previous = self.pending.filter(|a| {
                    a.last_manager_id == manager && a.project_id == project && a.target == target
                });
                row.eligible = previous.is_none();
                if row.eligible {
                    load.planned += 1;
                } else {
                    row.reason = Some(Status::SuppressedCooldown);
                }
                let mut a = previous.unwrap_or_else(|| Attempt {
                    rule_id: self.rule.id.clone(),
                    work_node_id: self.id,
                    project_id: project,
                    last_manager_id: manager,
                    last_dispatched_at_ms: now,
                    last_work_rev: self.rev,
                    last_status: Status::Queued,
                    dispatch_id: ulid::Ulid::new().to_string(),
                    target,
                    claimed_by: None,
                });
                a.last_work_rev = self.rev;
                state.wake_at(a.deadline(self.rule));
                load.reserved.insert(self.id);
                state.attempts.insert(self.key, a);
            }
        }
        row
    }
}

impl WorkDispatchPlugin {
    // The worker and read-only preview run the identical plan against one
    // snapshot. Only the worker persists it. Count all active items before
    // admitting even the first candidate, including items on later pages.
    pub(super) async fn plan(
        &self,
        r: &dyn StorageReader,
        doc: &OntologyDocument,
        cfg: &Settings,
        state: &mut State,
        now: i64,
    ) -> Result<Vec<Ready>, ApiError> {
        if !cfg.enabled {
            return Ok(vec![]);
        }
        let view = Snapshot {
            plugin: self,
            reader: r,
            doc,
            now,
        };
        let leases = plug_std_work_lease::list_active_leases(r, now).await?;
        state.next_wake_ms = leases.iter().map(|l| l.expires_at_ms).min();
        let leased: BTreeSet<_> = leases.iter().map(|l| l.node_id).collect();
        let mut loads = BTreeMap::<NodeId, Load>::new();
        let mut candidates = Vec::new();
        let mut present = BTreeSet::new();
        for rule in &cfg.rules {
            for ty in &rule.work_node_types {
                let mut after = None;
                loop {
                    let page = r.scan_nodes(Some(ty), after, 256).await?;
                    if page.is_empty() {
                        break;
                    }
                    after = page.last().map(|n| n.id);
                    for node in page {
                        let key = format!("{}/{}", rule.id, node.id);
                        if state.attempts.contains_key(&key) {
                            present.insert(key.clone());
                        }
                        let pending = state.take_pending(&key, rule, now);
                        let active = leased.contains(&node.id)
                            || match &rule.concurrency.active_work_when {
                                Some(expr) => view.matches(&node, expr).await?,
                                None => false,
                            };
                        if !active && !view.matches(&node, &rule.ready_when).await? {
                            continue;
                        }
                        let (project, manager) = view.route(node.id, rule).await?;
                        if let Some(project) = project {
                            let load = loads.entry(project).or_default();
                            if active {
                                load.active.insert(node.id);
                            } else if let Some(a) = state.attempts.get(&key)
                                && a.reserves(rule, now)
                            {
                                load.reserved.insert(node.id);
                                state.wake_at(a.deadline(rule));
                            }
                        }
                        if !active {
                            candidates.push(Candidate {
                                rule,
                                key,
                                id: node.id,
                                rev: node.rev,
                                project,
                                manager,
                                pending,
                            });
                        }
                    }
                }
            }
        }
        state.attempts.retain(|key, _| present.contains(key));
        // Overlapping rules may observe the same node as active and reserved.
        // Keep the sets disjoint so the cap check is constant time.
        for load in loads.values_mut() {
            load.reserved.retain(|id| !load.active.contains(id));
        }
        // Preserve existing offers first. Stable tie breaking is independent of
        // storage driver, request arrival order and worker restart.
        candidates.sort_by_key(|c| (c.pending.is_none(), c.id));
        let mut rows = Vec::with_capacity(candidates.len());
        for c in candidates {
            let mut empty = Load::default();
            let load = c
                .project
                .and_then(|p| loads.get_mut(&p))
                .unwrap_or(&mut empty);
            rows.push(c.admit(&view, load, state).await);
        }
        // Pending offers that survived revalidation already occupy capacity.
        // Show the same live load on every row and separate new proposals.
        for row in &mut rows {
            if let Some(load) = row.project_id.and_then(|id| loads.get(&id)) {
                row.reserved = load.reserved.len() - load.planned;
                row.load = row.active + row.reserved;
            }
        }
        Ok(rows)
    }

    pub(super) async fn notification(
        &self,
        reader: &dyn StorageReader,
        doc: &OntologyDocument,
        cfg: &Settings,
        a: &Attempt,
        now: i64,
    ) -> Result<Notification, ApiError> {
        let rule = cfg
            .rules
            .iter()
            .find(|r| r.id == a.rule_id)
            .ok_or_else(conflict)?;
        let work = reader
            .get_node(a.work_node_id)
            .await?
            .ok_or_else(conflict)?;
        let view = Snapshot {
            plugin: self,
            reader,
            doc,
            now,
        };
        if !cfg.enabled
            || a.last_work_rev != work.rev
            || a.deadline(rule) <= now
            || !view.matches(&work, &rule.ready_when).await?
            || view.route(work.id, rule).await? != (Some(a.project_id), Some(a.last_manager_id))
            || view.delivery_target(rule, a.last_manager_id).await != Ok(a.target.clone())
        {
            return Err(conflict());
        }
        let mut notice = Notification::new(
            a.dispatch_id.clone(),
            work.space_id.clone(),
            rule.id.clone(),
            rule.label.clone(),
        );
        notice.anchor = Some(a.project_id);
        notice.node_ids.push(work.id);
        notice.item_count = 1;
        notice.event_rev = work.rev.0;
        notice.instruction = rule.render(Some((&work, a.project_id, &a.dispatch_id)))?;
        notice.metadata = json!({
            "plugin_id":ID, "rule_id":rule.id, "dispatch_id":a.dispatch_id, "work_id":work.id,
            "project_id":a.project_id, "manager_id":a.last_manager_id, "spawn_policy":rule.spawn_policy,
        });
        Ok(notice)
    }
}
