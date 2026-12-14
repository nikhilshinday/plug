use crate::agents::{BridgeSessionId, BridgeTarget, Presence};
use async_trait::async_trait;
use plug_model::{ApiError, NodeId, SpaceId};
use plug_plugin_api::{ActorContext, PluginCommand, StorageReader};
use serde::{Deserialize, Serialize};

#[non_exhaustive]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReplyTarget {
    pub node_id: NodeId,
    pub target: String,
}
impl ReplyTarget {
    pub fn new(node_id: NodeId, target: &str) -> Self {
        Self {
            node_id,
            target: target.into(),
        }
    }
}

#[non_exhaustive]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Notification {
    pub delivery_id: String,
    pub space_id: SpaceId,
    pub subscription_id: String,
    pub rule_label: String,
    #[serde(default)]
    pub anchor: Option<NodeId>,
    #[serde(default)]
    pub reply: Option<ReplyTarget>,
    #[serde(default)]
    pub trigger_actor: Option<String>,
    pub node_ids: Vec<NodeId>,
    pub item_count: usize,
    #[serde(default)]
    pub event_rev: u64,
    pub instruction: String,
    /// Optional structured data for adapters. Absent on reference-only notifications.
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    pub metadata: serde_json::Value,
}
impl Notification {
    pub fn new(
        delivery_id: String,
        space_id: SpaceId,
        subscription_id: String,
        rule_label: String,
    ) -> Self {
        Self {
            delivery_id,
            space_id,
            subscription_id,
            rule_label,
            anchor: None,
            reply: None,
            trigger_actor: None,
            node_ids: vec![],
            item_count: 0,
            event_rev: 0,
            instruction: String::new(),
            metadata: serde_json::Value::Null,
        }
    }
}
#[non_exhaustive]
pub struct DeliveryRequest<'a> {
    pub notification: &'a Notification,
    pub subscriber_id: NodeId,
    pub reader: &'a dyn StorageReader,
}
impl<'a> DeliveryRequest<'a> {
    pub fn new(
        notification: &'a Notification,
        subscriber_id: NodeId,
        reader: &'a dyn StorageReader,
    ) -> Self {
        Self {
            notification,
            subscriber_id,
            reader,
        }
    }
}

#[non_exhaustive]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Acceptance {
    Queued,
    Started,
}
#[non_exhaustive]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SkipReason {
    RecipientUnbound,
    ProviderMissing,
}
#[non_exhaustive]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeliveryError {
    Unreachable,
    Timeout,
    Rejected,
    Unavailable,
}
#[non_exhaustive]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeliveryOutcome {
    Accepted(Acceptance),
    Skipped(SkipReason),
}

#[async_trait]
pub trait NotificationSink: Send + Sync {
    fn ids(&self) -> &[&str];
    /// Optional read-only diagnostic used by subscription previews.
    async fn binding(
        &self,
        _reader: &dyn StorageReader,
        _subscriber: NodeId,
    ) -> Result<Option<bool>, DeliveryError> {
        Ok(None)
    }
    /// A host-qualified recipient is pulled by the authorized owner. Never also push it.
    async fn bridge_target(
        &self,
        _reader: &dyn StorageReader,
        _subscriber: NodeId,
    ) -> Result<Option<BridgeTarget>, DeliveryError> {
        Ok(None)
    }
    /// Called only after matching an authenticated subscriber to its current target.
    fn heartbeat(
        &self,
        _space: &SpaceId,
        _subscriber: NodeId,
        _target: &BridgeTarget,
        _session: &BridgeSessionId,
        _presence: Presence,
    ) -> Result<(), DeliveryError> {
        Err(DeliveryError::Rejected)
    }
    async fn deliver(&self, req: &DeliveryRequest<'_>) -> Result<DeliveryOutcome, DeliveryError>;
}

/// An authenticated remote owner polling its current target. Trusted sources
/// read private state from the snapshot and check references against the view.
pub struct BridgePoll<'a> {
    pub snapshot: &'a dyn StorageReader,
    pub view: &'a dyn StorageReader,
    pub subscriber: NodeId,
    pub credential: &'a str,
    pub sink: &'a dyn NotificationSink,
    pub target: &'a BridgeTarget,
    pub session: &'a BridgeSessionId,
    pub queued: Option<&'a str>,
    pub now_ms: i64,
}

/// The poll host must commit this source's conditional checkpoint before
/// releasing a notification. A receipt-only update has no notification.
pub struct BridgeClaim {
    pub actor: ActorContext,
    pub checkpoint: PluginCommand,
    pub notification: Option<Notification>,
}

#[async_trait]
pub trait BridgeSource: Send + Sync {
    async fn prepare(&self, poll: &BridgePoll<'_>) -> Result<Option<BridgeClaim>, ApiError>;
}
