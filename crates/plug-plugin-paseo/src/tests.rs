use super::*;
#[tokio::test]
async fn unavailable_cli_returns_typed_errors() {
    let provider = PaseoProvider::new(Some("/missing/plug-test-paseo".into()));
    assert_eq!(
        provider.agents().await.unwrap_err(),
        AgentError::Unavailable
    );
    assert_eq!(
        provider.list_workspaces().await.unwrap_err(),
        AgentError::Unavailable
    );
    assert!(AgentMessaging::capabilities(&provider).queue);
    let caps = AgentManagement::capabilities(&provider);
    assert!(!caps.spawn && !caps.stop && !caps.archive);
    let id = RuntimeAgentId::new("missing").unwrap();
    assert_eq!(provider.stop_agent(&id).await, Err(AgentError::Unavailable));
    assert_eq!(
        provider.archive_agent(&id).await,
        Err(AgentError::Unavailable)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn queue_resumes_closed_agents_without_treating_all_offline_agents_as_reachable() {
    use std::{fs, os::unix::fs::PermissionsExt};

    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("paseo");
    fs::write(
        &bin,
        r#"#!/bin/sh
case "$1" in
  --json) cat <<'JSON'
[
  {"id":"sleeping","status":"closed","archivedAt":null},
  {"id":"broker","status":"closed"},
  {"id":"archived","status":"archived"},
  {"id":"old","status":"closed","archivedAt":"2026-12-01T00:00:00.000Z"},
  {"id":"old-idle","status":"idle","archivedAt":"2026-12-01T00:00:00.000Z"},
  {"id":"broken","status":"error"},
  {"id":"offline","status":"offline"},
  {"id":"stopped","status":"stopped"},
  {"id":"unknown","status":"unexpected"},
  {"id":"no-status"}
]
JSON
    ;;
  workspace) echo '[]' ;;
  send) echo "$*" >> "$0.log" ;;
  *) exit 1 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    let provider = PaseoProvider::new(Some(bin));
    let log = dir.path().join("paseo.log");
    let msg = OutboundMessage::queued("wake".into(), "delivery".into());

    let listed = provider.list(&AgentFilter::default()).await.unwrap();
    assert!(listed.iter().all(|a| a.presence != Presence::Archived));
    let closed = ["sleeping", "broker"].map(|name| RuntimeAgentId::new(name).unwrap());
    for (id, presence) in provider.presence(&closed).await.unwrap() {
        assert_eq!(presence, Presence::Offline);
        let receipt = provider.send(&id, &msg).await.unwrap();
        assert_eq!(receipt.accepted, Acceptance::Queued);
    }
    for (name, presence) in [
        ("archived", Presence::Archived),
        ("old", Presence::Archived),
        ("old-idle", Presence::Archived),
        ("broken", Presence::Offline),
        ("offline", Presence::Offline),
        ("stopped", Presence::Offline),
        ("unknown", Presence::Unknown),
        ("no-status", Presence::Unknown),
    ] {
        let id = RuntimeAgentId::new(name).unwrap();
        assert_eq!(
            provider.inspect(&id).await.unwrap().presence,
            presence,
            "{name}"
        );
        assert_eq!(
            provider.send(&id, &msg).await,
            Err(AgentError::Unreachable),
            "{name}"
        );
    }
    let missing = RuntimeAgentId::new("sleep").unwrap();
    assert_eq!(
        provider.send(&missing, &msg).await,
        Err(AgentError::NotFound)
    );
    assert_eq!(
        fs::read_to_string(log).unwrap(),
        "send --no-wait --behavior queue --json sleeping --prompt wake\n\
         send --no-wait --behavior queue --json broker --prompt wake\n"
    );
}
