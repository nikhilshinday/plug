use crate::notify::Acceptance;
use async_trait::async_trait;
use plug_model::{ActorId, NodeId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

// Validate deserialization as strictly as construction, including CLI option prefixes.
macro_rules! identifier {
    ($name:ident) => {
        #[non_exhaustive]
        #[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize, Deserialize)]
        #[serde(try_from = "String")]
        pub struct $name(String);
        impl $name {
            pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
                value.into().try_into()
            }
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }
        impl TryFrom<String> for $name {
            type Error = &'static str;
            fn try_from(value: String) -> Result<Self, Self::Error> {
                let bytes = value.as_bytes();
                if bytes.len() > 128
                    || !bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                    || !bytes
                        .iter()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(b))
                {
                    return Err("invalid provider or runtime ID");
                }
                Ok(Self(value))
            }
        }
    };
}
#[non_exhaustive]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendMode {
    Queue,
    Interrupt,
}
identifier!(ProviderId);
identifier!(RuntimeAgentId);
identifier!(RuntimeHostId);
identifier!(BridgeSessionId);

/// The provider and daemon are part of the address. A runtime ID alone is local.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeTarget {
    pub provider: ProviderId,
    pub host_id: RuntimeHostId,
    pub runtime_agent_id: RuntimeAgentId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Presence {
    Idle,
    Working,
    Starting,
    Offline,
    Archived,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct RuntimeAgent {
    pub id: RuntimeAgentId,
    pub provider: ProviderId,
    pub name: String,
    pub presence: Presence,
    pub workspace: Option<WorkspaceRef>,
    pub observed_at_ms: i64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct WorkspaceRef {
    pub id: String,
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct OutboundMessage {
    pub text: String,
    pub idempotency_key: String, // providers that cannot dedupe say so in capabilities
    pub mode: SendMode,          // Queue | Interrupt
    pub correlation: Option<String>, // the Plug delivery id; echoed by message_status when supported
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct SendReceipt {
    pub accepted: Acceptance,
    pub provider_message_id: Option<String>,
    pub at_ms: i64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum MessageStatus {
    Queued,
    Started,
    Completed,
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum AgentError {
    Unsupported,
    NotFound,
    Unreachable,
    Timeout,
    Rejected,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
#[derive(Default)]
pub struct MessagingCaps {
    pub queue: bool,
    pub interrupt: bool,
    pub idempotent_send: bool,
    pub message_status: bool,
}

#[async_trait]
pub trait AgentMessaging: Send + Sync {
    fn provider_id(&self) -> &ProviderId;
    fn display_name(&self) -> &str {
        self.provider_id().as_str()
    }
    fn capabilities(&self) -> MessagingCaps;
    async fn send(
        &self,
        to: &RuntimeAgentId,
        msg: &OutboundMessage,
    ) -> Result<SendReceipt, AgentError>;
    async fn presence(
        &self,
        ids: &[RuntimeAgentId],
    ) -> Result<Vec<(RuntimeAgentId, Presence)>, AgentError>;
    async fn message_status(
        &self,
        _to: &RuntimeAgentId,
        _r: &SendReceipt,
    ) -> Result<MessageStatus, AgentError> {
        Err(AgentError::Unsupported) // reserved
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
#[derive(Default)]
pub struct ManagementCaps {
    pub list: bool,
    pub inspect: bool,
    pub workspaces: bool,
    pub spawn: bool,
    pub stop: bool,
    pub archive: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
#[derive(Default)]
pub struct AgentFilter {
    pub include_archived: bool,
    pub workspace: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct SpawnSpec {
    pub name: String,
    pub workspace: Option<String>,
    pub initial_message: Option<OutboundMessage>,
    pub options: BTreeMap<String, Value>,
}

/// A workspace is selected by opaque ID. The runtime owns its location.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvertisedWorkspace {
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvertisedModel {
    pub id: String,
    #[serde(default)]
    pub thinking_options: Vec<String>,
    #[serde(default)]
    pub features: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvertisedProvider {
    pub id: ProviderId,
    pub models: Vec<AdvertisedModel>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostCapabilities {
    pub host_id: RuntimeHostId,
    pub provider: ProviderId,
    pub display_name: String,
    pub workspaces: Vec<AdvertisedWorkspace>,
    pub providers: Vec<AdvertisedProvider>,
    pub allowed_roles: Vec<String>,
    pub supports_spawn: bool,
    pub supports_stop: bool,
    pub supports_archive: bool,
    pub observed_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpawnAgentSpec {
    pub name: String,
    pub role: String,
    pub workspace_id: String,
    pub runtime_provider: ProviderId,
    pub model: String,
    pub thinking_option_id: Option<String>,
    #[serde(default)]
    pub features: Vec<String>,
    pub initial_prompt: String,
    pub project_id: Option<NodeId>,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
}

impl HostCapabilities {
    pub fn allows_spawn(&self, spec: &SpawnAgentSpec) -> bool {
        self.supports_spawn
            && self.allowed_roles.contains(&spec.role)
            && self.workspaces.iter().any(|w| w.id == spec.workspace_id)
            && self.providers.iter().any(|p| {
                p.id == spec.runtime_provider
                    && p.models.iter().any(|m| {
                        m.id == spec.model
                            && spec
                                .thinking_option_id
                                .as_ref()
                                .is_none_or(|id| m.thinking_options.contains(id))
                            && spec.features.iter().all(|f| m.features.contains(f))
                    })
            })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleCommandKind {
    Spawn,
    Stop,
    Archive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleStatus {
    Pending,
    Claimed,
    Succeeded,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionStatus {
    Succeeded,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LifecycleCommand {
    pub command_id: String,
    /// An absent host identifies the local management adapter.
    pub host_id: Option<RuntimeHostId>,
    pub agent_node_id: NodeId,
    pub kind: LifecycleCommandKind,
    pub requested_by: ActorId,
    pub created_at_ms: i64,
    pub status: LifecycleStatus,
    pub spec: Option<SpawnAgentSpec>,
    pub runtime_agent_id: Option<RuntimeAgentId>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LifecycleCommandResult {
    pub status: CompletionStatus,
    pub runtime_agent_id: Option<RuntimeAgentId>,
    pub host_id: Option<RuntimeHostId>,
    pub error: Option<String>,
    pub completed_at_ms: i64,
}

#[async_trait]
pub trait AgentManagement: Send + Sync {
    fn provider_id(&self) -> &ProviderId;
    fn display_name(&self) -> &str {
        self.provider_id().as_str()
    }
    fn capabilities(&self) -> ManagementCaps;
    async fn list(&self, filter: &AgentFilter) -> Result<Vec<RuntimeAgent>, AgentError>;
    async fn inspect(&self, id: &RuntimeAgentId) -> Result<RuntimeAgent, AgentError>;
    async fn list_workspaces(&self) -> Result<Vec<WorkspaceRef>, AgentError> {
        Err(AgentError::Unsupported)
    }
    async fn spawn_agent(&self, _spec: &SpawnAgentSpec) -> Result<RuntimeAgentId, AgentError> {
        Err(AgentError::Unsupported)
    }
    async fn stop_agent(&self, _id: &RuntimeAgentId) -> Result<(), AgentError> {
        Err(AgentError::Unsupported)
    }
    async fn archive_agent(&self, _id: &RuntimeAgentId) -> Result<(), AgentError> {
        Err(AgentError::Unsupported)
    }
    async fn spawn(&self, _spec: &SpawnSpec) -> Result<RuntimeAgent, AgentError> {
        Err(AgentError::Unsupported)
    }
    async fn stop(&self, _id: &RuntimeAgentId) -> Result<(), AgentError> {
        Err(AgentError::Unsupported)
    }
    async fn archive(&self, _id: &RuntimeAgentId) -> Result<(), AgentError> {
        Err(AgentError::Unsupported)
    }
}

impl RuntimeAgent {
    pub fn new(
        id: RuntimeAgentId,
        provider: ProviderId,
        name: String,
        presence: Presence,
        observed_at_ms: i64,
    ) -> Self {
        Self {
            id,
            provider,
            name,
            presence,
            observed_at_ms,
            workspace: None,
        }
    }
}
impl WorkspaceRef {
    pub fn new(id: String, title: Option<String>) -> Self {
        Self { id, title }
    }
}
impl OutboundMessage {
    pub fn queued(text: String, key: String) -> Self {
        Self {
            text,
            correlation: Some(key.clone()),
            idempotency_key: key,
            mode: SendMode::Queue,
        }
    }
}
impl SendReceipt {
    pub fn new(accepted: Acceptance, at_ms: i64) -> Self {
        Self {
            accepted,
            at_ms,
            provider_message_id: None,
        }
    }
}
impl SpawnSpec {
    pub fn new(name: String) -> Self {
        Self {
            name,
            workspace: None,
            initial_message: None,
            options: Default::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spawn_choices_belong_to_the_selected_model() {
        let mut host: HostCapabilities = serde_json::from_value(serde_json::json!({
            "host_id":"host","display_name":"Test","provider":"demo",
            "supports_spawn":true,"supports_stop":false,"supports_archive":false,
            "observed_at_ms":0,"workspaces":[{"id":"desk","title":"Desk"}],"allowed_roles":["worker"],
            "providers":[{"id":"local","models":[{"id":"one","features":["batch"],"thinking_options":["slow"]},
                {"id":"two","features":["other"],"thinking_options":["fast"]}]}]
        })).unwrap();
        let mut spec: SpawnAgentSpec = serde_json::from_value(serde_json::json!({
            "role":"worker","name":"Test","model":"one","runtime_provider":"local","workspace_id":"desk",
            "features":["batch"],"thinking_option_id":"slow","initial_prompt":"Task"
        })).unwrap();
        assert!(host.allows_spawn(&spec));
        spec.thinking_option_id = Some("fast".into());
        assert!(!host.allows_spawn(&spec));
        spec.thinking_option_id = None;
        spec.features = vec!["other".into()];
        assert!(!host.allows_spawn(&spec));
        spec.features.clear();
        host.supports_spawn = false;
        assert!(!host.allows_spawn(&spec));
    }
    #[test]
    fn wire_ids_cannot_bypass_validation() {
        for bad in ["", "--help", "x/y", "a b", "a\nb", &"x".repeat(129)] {
            assert!(RuntimeAgentId::new(bad).is_err());
            assert!(serde_json::from_value::<ProviderId>(serde_json::json!(bad)).is_err());
        }
        let id = RuntimeAgentId::new("agent-1.test").unwrap();
        assert_eq!(serde_json::json!(id), "agent-1.test");
    }
}
