//! Atomic transitions shared by the outbound bridge and the local worker.
use super::*;
use plug_kernel::Kernel;
use std::time::Duration;
use tokio::sync::watch;

pub(super) async fn lookup(r: &dyn StorageReader, id: &str, now: i64) -> Result<Entry, ApiError> {
    let bytes = r
        .get_plugin_state(&ID.into(), format!("{PREFIX}{id}").as_bytes(), now)
        .await?
        .ok_or_else(denied)?;
    serde_json::from_slice(&bytes).map_err(|_| invalid("invalid lifecycle state"))
}

#[derive(Serialize, Deserialize)]
struct Transition {
    command_id: String,
    session: Option<BridgeSessionId>,
    base: Option<Revision>,
    available: bool,
    result: Option<LifecycleCommandResult>,
}

async fn transition(k: &Kernel, space: &SpaceId, change: Transition) -> Result<(), ApiError> {
    k.invoke_plugin_command(
        &ActorContext::system(SYSTEM),
        space,
        PluginCommand {
            plugin_id: ID.into(),
            name: "checkpoint".into(),
            params: json!(change),
        },
        None,
        false,
    )
    .await?;
    Ok(())
}

pub(super) async fn claim(
    k: &Kernel,
    space: &SpaceId,
    id: &str,
    session: Option<BridgeSessionId>,
    available: bool,
    base: Revision,
) -> Result<bool, ApiError> {
    transition(
        k,
        space,
        Transition {
            command_id: id.into(),
            session,
            base: Some(base),
            available,
            result: None,
        },
    )
    .await?;
    let r = k.storage().snapshot(space).await?;
    Ok(lookup(r.as_ref(), id, SystemClock.now_ms())
        .await?
        .command
        .status
        == LifecycleStatus::Claimed)
}

pub(super) async fn complete(
    k: &Kernel,
    space: &SpaceId,
    id: &str,
    result: &LifecycleCommandResult,
    session: Option<BridgeSessionId>,
) -> Result<(), ApiError> {
    for _ in 0..3 {
        let change = Transition {
            command_id: id.into(),
            session: session.clone(),
            base: None,
            available: false,
            result: Some(result.clone()),
        };
        match transition(k, space, change).await {
            Err(e) if e.code == ErrorCode::WriteConflict => continue,
            outcome => return outcome,
        }
    }
    Err(conflict())
}

pub(super) async fn checkpoint_plan(
    r: &dyn StorageReader,
    cfg: &Settings,
    head: Revision,
    params: &Value,
) -> Result<PluginCommandPlan, ApiError> {
    let change: Transition =
        serde_json::from_value(params.clone()).map_err(|_| invalid("invalid agent checkpoint"))?;
    let now = SystemClock.now_ms();
    let mut entry = lookup(r, &change.command_id, now).await?;
    // The HTTP check can precede a conflicting graph write. Re-read ownership
    // inside the same sequenced snapshot as every claim and completion.
    match (&entry.route.owner, &entry.command.host_id, &change.session) {
        (Some(owner), Some(host), Some(_)) => {
            verify_owner(r, cfg, owner.principal, host, &entry.route.provider).await?;
        }
        (None, None, None) => {}
        _ => return Err(denied()),
    }
    let mut plan = plan(head);
    if let Some(result) = change.result {
        let c = &entry.command;
        if c.status != LifecycleStatus::Claimed
            || c.host_id != result.host_id
            || entry.claimed_by != change.session
            || (c.kind != LifecycleCommandKind::Spawn
                && result.runtime_agent_id.is_some()
                && c.runtime_agent_id != result.runtime_agent_id)
        {
            return Err(denied());
        }
        if result.error.as_ref().is_some_and(|s| s.len() > 512) {
            return Err(invalid("error exceeds 512 bytes"));
        }
        if result.status == CompletionStatus::Succeeded {
            let node = entry.target(r, cfg).await?;
            let mut fields = JsonMap::new();
            if result.error.is_some() {
                return Err(invalid("unexpected error on success"));
            }
            if c.kind == LifecycleCommandKind::Spawn {
                let id = result
                    .runtime_agent_id
                    .as_ref()
                    .ok_or_else(|| invalid("runtime_agent_id required"))?;
                if c.host_id.is_some() && id.as_str() == "bridge" {
                    return Err(denied());
                }
                let address = qualified(c.host_id.as_ref(), id);
                let candidate =
                    Address::parse(entry.route.provider.clone(), &address).ok_or_else(denied)?;
                if cfg.bound_nodes(r).await?.values().any(|a| a == &candidate) {
                    return Err(invalid("runtime already bound"));
                }
                fields.insert(entry.route.id_field.clone(), json!(address));
            } else if c.kind == LifecycleCommandKind::Archive && node.fields.contains_key("active")
            {
                fields.insert("active".into(), json!(false));
            }
            if !fields.is_empty() {
                plan.changeset.ops.push(Op::PatchNode {
                    target: NodeRef::Id(c.agent_node_id),
                    fields,
                });
            }
        }
        entry.result = Some(result);
    } else {
        if change.base != Some(head) || entry.command.status != LifecycleStatus::Pending {
            return Err(conflict());
        }
        let valid = change.available && now < entry.expires();
        let target = entry.target(r, cfg).await;
        if let Err(e) = &target
            && e.code != ErrorCode::WriteConflict
        {
            return Err(e.clone());
        }
        if valid && target.is_ok() {
            entry.command.status = LifecycleStatus::Claimed;
            if let Some(spec) = &mut entry.command.spec {
                spec.initial_prompt.clear();
                spec.metadata.clear();
            }
            entry.claimed_by = change.session;
        } else {
            entry.fail(
                "Command expired, target changed or operation no longer advertised",
                now,
            );
        }
    }
    if let Some(result) = &entry.result {
        entry.command.status = match result.status {
            CompletionStatus::Succeeded => LifecycleStatus::Succeeded,
            CompletionStatus::Failed => LifecycleStatus::Failed,
        };
        entry.command.spec = None;
    }
    entry.stage(&mut plan.plugin_state_ops, now)?;
    Ok(plan)
}

type Management = BTreeMap<ProviderId, Arc<dyn AgentManagement>>;
pub(crate) async fn run_local(
    management: Management,
    k: Arc<Kernel>,
    mut stop: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
        if let Ok(spaces) = k.list_spaces().await {
            for space in spaces {
                if *stop.borrow() {
                    return;
                }
                if let Err(e) = local_tick(&management, &k, &space.space_id).await
                    && e.code != ErrorCode::WriteConflict
                {
                    eprintln!("Local agent operation in {}: {:?}", space.space_id, e.code);
                }
            }
        }
    }
}

async fn local_tick(management: &Management, k: &Kernel, space: &SpaceId) -> Result<(), ApiError> {
    let r = k.storage().snapshot(space).await?;
    let meta = r.space_meta().await?;
    let Some(entry) = next_pending(r.as_ref(), SystemClock.now_ms(), None, None).await? else {
        return Ok(());
    };
    drop(r);
    let c = entry.command;
    let provider = management.get(&entry.route.provider);
    if !claim(
        k,
        space,
        &c.command_id,
        None,
        provider.is_some(),
        meta.head_rev,
    )
    .await?
    {
        return Ok(());
    }
    let provider = provider.ok_or_else(denied)?;
    let result = match (c.kind, c.spec.as_ref(), c.runtime_agent_id.as_ref()) {
        (LifecycleCommandKind::Spawn, Some(spec), _) => provider.spawn_agent(spec).await,
        (LifecycleCommandKind::Stop, _, Some(id)) => {
            provider.stop_agent(id).await.map(|_| id.clone())
        }
        (LifecycleCommandKind::Archive, _, Some(id)) => {
            provider.archive_agent(id).await.map(|_| id.clone())
        }
        _ => Err(AgentError::Rejected),
    };
    let result = LifecycleCommandResult {
        status: if result.is_ok() {
            CompletionStatus::Succeeded
        } else {
            CompletionStatus::Failed
        },
        error: result.as_ref().err().map(|e| format!("{e:?}")),
        host_id: None,
        runtime_agent_id: result.ok(),
        completed_at_ms: SystemClock.now_ms(),
    };
    complete(k, space, &c.command_id, &result, None).await
}
