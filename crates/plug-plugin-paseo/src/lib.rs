//! Paseo CLI implementation of the optional agent capabilities.
use async_trait::async_trait;
use plug_capability_api::{agents::*, notify::Acceptance};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{process::Command, sync::Mutex};

pub const PROVIDER_ID: &str = "paseo";

pub struct PaseoProvider {
    id: ProviderId,
    bin: Option<PathBuf>,
    cache: Mutex<Option<(Instant, Vec<PaseoAgent>)>>,
}

#[derive(Clone, Debug)]
struct PaseoAgent {
    runtime: RuntimeAgent,
    can_queue: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentRow {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    status: String,
    archived_at: Option<String>,
    workspace_id: Option<String>,
    workspace_title: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRow {
    workspace_id: String,
    title: Option<String>,
    name: Option<String>,
}

fn display_label(value: String) -> Option<String> {
    let label = value.trim();
    (!label.is_empty()
        && !["/", "~/", "./", "../"]
            .iter()
            .any(|prefix| label.starts_with(prefix)))
    .then_some(value)
}
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
async fn list_json<T: serde::de::DeserializeOwned>(
    bin: &Path,
    args: &[&str],
) -> Result<T, AgentError> {
    let out = tokio::time::timeout(
        Duration::from_secs(if args.starts_with(&["agent", "run"]) {
            60
        } else {
            10
        }),
        Command::new(bin)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| AgentError::Timeout)?
    .map_err(|_| AgentError::Unavailable)?;
    if !out.status.success() {
        return Err(AgentError::Unavailable);
    }
    serde_json::from_slice(&out.stdout).map_err(|_| AgentError::Unavailable)
}

impl PaseoProvider {
    pub fn new(bin: Option<PathBuf>) -> Self {
        Self {
            id: ProviderId::new(PROVIDER_ID).unwrap(),
            bin: bin.or_else(discover_paseo_bin),
            cache: Mutex::new(None),
        }
    }
    async fn agent(&self, id: &RuntimeAgentId) -> Result<PaseoAgent, AgentError> {
        self.agents()
            .await?
            .into_iter()
            .find(|a| &a.runtime.id == id)
            .ok_or(AgentError::NotFound)
    }
    async fn agents(&self) -> Result<Vec<PaseoAgent>, AgentError> {
        let mut cache = self.cache.lock().await;
        if let Some((at, rows)) = &*cache
            && at.elapsed() < Duration::from_secs(5)
        {
            return Ok(rows.clone());
        }
        let bin = self.bin.as_deref().ok_or(AgentError::Unavailable)?;
        let (rows, workspaces) = tokio::join!(
            list_json::<Vec<AgentRow>>(bin, &["--json", "ls"]),
            list_json::<Vec<WorkspaceRow>>(bin, &["workspace", "--json", "ls"])
        );
        let titles: BTreeMap<_, _> = workspaces
            .unwrap_or_default()
            .into_iter()
            .filter_map(|w| {
                Some((
                    w.workspace_id,
                    w.title
                        .and_then(display_label)
                        .or_else(|| w.name.and_then(display_label))?,
                ))
            })
            .collect();
        let observed = now_ms();
        let mut agents = Vec::new();
        for row in rows? {
            let Ok(id) = RuntimeAgentId::new(row.id) else {
                continue;
            };
            // Archived rows can retain their last status. Paseo resumes a closed
            // session on queued send even though its runtime is currently offline.
            let (presence, can_queue) = match (row.status.as_str(), row.archived_at) {
                ("archived", _) | (_, Some(_)) => (Presence::Archived, false),
                ("idle", _) => (Presence::Idle, true),
                ("running" | "working", _) => (Presence::Working, true),
                ("initializing" | "starting", _) => (Presence::Starting, true),
                ("closed", _) => (Presence::Offline, true),
                ("offline" | "stopped" | "error", _) => (Presence::Offline, false),
                _ => (Presence::Unknown, false),
            };
            let name = display_label(row.name).unwrap_or_else(|| id.as_str().to_owned());
            let mut agent = RuntimeAgent::new(id, self.id.clone(), name, presence, observed);
            if let Some(id) = row.workspace_id {
                let title = titles
                    .get(&id)
                    .cloned()
                    .or_else(|| row.workspace_title.and_then(display_label));
                agent.workspace = Some(WorkspaceRef::new(id, title));
            }
            agents.push(PaseoAgent {
                runtime: agent,
                can_queue,
            });
        }
        *cache = Some((Instant::now(), agents.clone()));
        Ok(agents)
    }
}
#[async_trait]
impl AgentMessaging for PaseoProvider {
    fn provider_id(&self) -> &ProviderId {
        &self.id
    }
    fn display_name(&self) -> &str {
        "Paseo"
    }
    fn capabilities(&self) -> MessagingCaps {
        let mut caps = MessagingCaps::default();
        caps.queue = true;
        caps
    }
    async fn send(
        &self,
        to: &RuntimeAgentId,
        msg: &OutboundMessage,
    ) -> Result<SendReceipt, AgentError> {
        if msg.mode != SendMode::Queue {
            return Err(AgentError::Unsupported);
        }
        if !self.agent(to).await?.can_queue {
            return Err(AgentError::Unreachable);
        }
        let mut cmd = Command::new(self.bin.as_deref().ok_or(AgentError::Unavailable)?);
        cmd.args([
            "send",
            "--no-wait",
            "--behavior",
            "queue",
            "--json",
            to.as_str(),
            "--prompt",
            &msg.text,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
        let status = tokio::time::timeout(Duration::from_secs(15), cmd.status())
            .await
            .map_err(|_| AgentError::Timeout)?
            .map_err(|_| AgentError::Unavailable)?;
        if !status.success() {
            return Err(AgentError::Rejected);
        }
        Ok(SendReceipt::new(Acceptance::Queued, now_ms()))
    }
    async fn presence(
        &self,
        ids: &[RuntimeAgentId],
    ) -> Result<Vec<(RuntimeAgentId, Presence)>, AgentError> {
        let rows: BTreeMap<_, _> = self
            .agents()
            .await?
            .into_iter()
            .map(|a| (a.runtime.id, a.runtime.presence))
            .collect();
        Ok(ids
            .iter()
            .map(|id| {
                (
                    id.clone(),
                    rows.get(id).cloned().unwrap_or(Presence::Unknown),
                )
            })
            .collect())
    }
}
#[async_trait]
impl AgentManagement for PaseoProvider {
    fn provider_id(&self) -> &ProviderId {
        &self.id
    }
    fn display_name(&self) -> &str {
        "Paseo"
    }
    fn capabilities(&self) -> ManagementCaps {
        let mut caps = ManagementCaps::default();
        caps.list = true;
        caps.inspect = true;
        caps.workspaces = true;
        caps.spawn = self.bin.as_ref().is_some_and(|bin| bin.is_file());
        caps.stop = caps.spawn;
        caps.archive = caps.spawn;
        caps
    }
    async fn list(&self, filter: &AgentFilter) -> Result<Vec<RuntimeAgent>, AgentError> {
        Ok(self
            .agents()
            .await?
            .into_iter()
            .map(|a| a.runtime)
            .filter(|a| {
                (filter.include_archived || a.presence != Presence::Archived)
                    && filter
                        .workspace
                        .as_ref()
                        .is_none_or(|id| a.workspace.as_ref().is_some_and(|w| &w.id == id))
            })
            .collect())
    }
    async fn list_workspaces(&self) -> Result<Vec<WorkspaceRef>, AgentError> {
        let rows: Vec<WorkspaceRow> = list_json(
            self.bin.as_deref().ok_or(AgentError::Unavailable)?,
            &["workspace", "--json", "ls"],
        )
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                WorkspaceRef::new(
                    row.workspace_id,
                    row.title
                        .and_then(display_label)
                        .or_else(|| row.name.and_then(display_label)),
                )
            })
            .collect())
    }
    async fn spawn_agent(&self, spec: &SpawnAgentSpec) -> Result<RuntimeAgentId, AgentError> {
        let bin = self.bin.as_deref().ok_or(AgentError::Unavailable)?;
        if !spec.features.is_empty() || !spec.metadata.is_empty() {
            return Err(AgentError::Unsupported);
        }
        // --workspace resolves an exact, existing workspace. An empty or
        // whitespace-only ID would make the CLI create a workspace at cwd.
        if spec.workspace_id.is_empty()
            || spec.workspace_id.trim() != spec.workspace_id
            || !self
                .list_workspaces()
                .await?
                .iter()
                .any(|w| w.id == spec.workspace_id)
        {
            return Err(AgentError::Rejected);
        }
        let provider = spec.runtime_provider.as_str();
        let models: Vec<Value> = list_json(
            bin,
            &["provider", "models", provider, "--thinking", "--json"],
        )
        .await?;
        if !models.iter().any(|m| {
            m["id"] == spec.model
                && spec.thinking_option_id.as_ref().is_none_or(|id| {
                    m["thinkingOptionIds"]
                        .as_array()
                        .is_some_and(|ids| ids.iter().any(|v| v == id))
                })
        }) {
            return Err(AgentError::Rejected);
        }
        let mut args = vec![
            "agent",
            "run",
            "--json",
            "--no-wait",
            "--workspace",
            &spec.workspace_id,
            "--provider",
            provider,
            "--model",
            &spec.model,
            "--title",
            &spec.name,
        ];
        if let Some(option) = &spec.thinking_option_id {
            args.extend(["--thinking", option.as_str()]);
        }
        args.extend(["--", &spec.initial_prompt]);
        let result: Value = list_json(bin, &args).await?;
        if !result["error"].is_null()
            || result["provider"] != provider
            || !matches!(result["status"].as_str(), Some("created" | "running"))
        {
            return Err(AgentError::Rejected);
        }
        *self.cache.lock().await = None;
        serde_json::from_value(result["agentId"].clone()).map_err(|_| AgentError::Rejected)
    }
    async fn stop_agent(&self, id: &RuntimeAgentId) -> Result<(), AgentError> {
        *self.cache.lock().await = None;
        let agent = self.inspect(id).await?;
        if agent.presence == Presence::Idle {
            return Ok(());
        }
        let result: Value = list_json(
            self.bin.as_deref().ok_or(AgentError::Unavailable)?,
            &["agent", "stop", "--json", id.as_str()],
        )
        .await?;
        *self.cache.lock().await = None;
        if !result["error"].is_null()
            || result["stoppedCount"] != 1
            || result["agentIds"] != serde_json::json!([id])
        {
            return Err(AgentError::Rejected);
        }
        Ok(())
    }
    async fn archive_agent(&self, id: &RuntimeAgentId) -> Result<(), AgentError> {
        // The CLI also accepts names and prefixes. Require an exact inventory ID.
        *self.cache.lock().await = None;
        self.inspect(id).await?;
        let result: Value = list_json(
            self.bin.as_deref().ok_or(AgentError::Unavailable)?,
            &["agent", "archive", "--json", id.as_str()],
        )
        .await?;
        *self.cache.lock().await = None;
        if !result["error"].is_null()
            || result["agentId"] != id.as_str()
            || result["status"] != "archived"
        {
            return Err(AgentError::Rejected);
        }
        Ok(())
    }
    async fn inspect(&self, id: &RuntimeAgentId) -> Result<RuntimeAgent, AgentError> {
        Ok(self.agent(id).await?.runtime)
    }
}

fn discover_paseo_bin() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join("paseo");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let local = PathBuf::from(home).join(".local/bin/paseo");
        if local.is_file() {
            return Some(local);
        }
    }
    None
}

#[cfg(test)]
mod tests;
