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
