use super::*;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Settings {
    pub enabled: bool,
    pub inspect_when: Option<String>,
    pub manage_when: Option<String>,
    pub rules: Vec<DispatchRule>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DispatchRule {
    pub id: String,
    pub label: String,
    pub work_node_types: Vec<TypeKey>,
    pub ready_when: String,
    pub trigger_node_types: Vec<TypeKey>,
    pub trigger_edges: Vec<EdgeKindKey>,
    pub project_route: ProjectRoute,
    pub manager_route: ManagerRoute,
    pub concurrency: Concurrency,
    pub cooldown_ms: u64,
    pub sink: String,
    pub spawn_policy: SpawnPolicy,
    pub instruction: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProjectRoute {
    pub along: Vec<EdgeKindKey>,
    pub max_depth: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ManagerRoute {
    pub recipient_edges: Vec<EdgeKindKey>,
    pub levels: usize,
    pub manager_active_when: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Concurrency {
    pub max_active_per_project: usize,
    pub active_work_when: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SpawnPolicy {
    pub create_agent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_workers_per_project: Option<usize>,
}

fn violation(msg: impl std::fmt::Display) -> ApiError {
    ApiError::new(ErrorCode::OntologyViolation, format!("{ID}: {msg}"))
}

fn unique<T: Ord>(keys: &[T]) -> bool {
    keys.iter().collect::<BTreeSet<_>>().len() == keys.len()
}

impl Settings {
    pub fn read(doc: &OntologyDocument) -> Result<Self, ApiError> {
        doc.plugins
            .get(&ID.into())
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(violation)
    }

    pub fn validate(
        &self,
        doc: &OntologyDocument,
        evaluator: &dyn ExprEvaluator,
    ) -> Result<(), ApiError> {
        if self.enabled && self.rules.is_empty() {
            return Err(violation("enabled dispatch requires rules"));
        }
        let mut ids = BTreeSet::new();
        for expr in self.inspect_when.iter().chain(&self.manage_when) {
            evaluator.validate_expr(expr)?;
        }
        for rule in &self.rules {
            let policy = &rule.spawn_policy;
            if rule.id.is_empty()
                || rule.id.len() > 128
                || !rule
                    .id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
                || !ids.insert(&rule.id)
                || rule.label.trim().is_empty()
                || rule.label.chars().any(char::is_control)
                || rule.sink.trim().is_empty()
                || rule.sink.chars().any(char::is_whitespace)
                || rule.instruction.trim().is_empty()
                || rule.instruction.len() > 4096
                || [
                    &policy.default_role,
                    &policy.default_provider,
                    &policy.default_model,
                ]
                .into_iter()
                .flatten()
                .any(|s| s.trim().is_empty() || s.chars().any(char::is_control))
            {
                return Err(violation(
                    "invalid or duplicate rule ID, label, sink, instruction or spawn policy",
                ));
            }
            if !(1..=16).contains(&rule.project_route.max_depth)
                || !(1..=rule.project_route.max_depth).contains(&rule.manager_route.levels)
                || rule.concurrency.max_active_per_project == 0
                || policy.max_workers_per_project == Some(0)
                || !(1..=i64::MAX as u64).contains(&rule.cooldown_ms)
            {
                return Err(violation(
                    "invalid route depth, levels, capacity or cooldown",
                ));
            }
            if rule.work_node_types.is_empty()
                || !unique(&rule.work_node_types)
                || !unique(&rule.trigger_node_types)
                || rule
                    .work_node_types
                    .iter()
                    .chain(&rule.trigger_node_types)
                    .any(|ty| !doc.node_types.contains_key(ty))
            {
                return Err(violation("unknown, duplicate or missing node type"));
            }
            if rule.project_route.along.is_empty()
                || rule.manager_route.recipient_edges.is_empty()
                || [
                    &rule.trigger_edges,
                    &rule.project_route.along,
                    &rule.manager_route.recipient_edges,
                ]
                .into_iter()
                .any(|kinds| {
                    !unique(kinds) || kinds.iter().any(|kind| !doc.edge_types.contains_key(kind))
                })
            {
                return Err(violation("unknown, duplicate or missing edge kind"));
            }
            for expr in std::iter::once(&rule.ready_when)
                .chain(&rule.manager_route.manager_active_when)
                .chain(&rule.concurrency.active_work_when)
            {
                evaluator.validate_expr(expr)?;
            }
            rule.render(None)?;
        }
        Ok(())
    }
}

impl DispatchRule {
    pub fn cap(&self) -> usize {
        let cap = self.concurrency.max_active_per_project;
        self.spawn_policy
            .max_workers_per_project
            .map_or(cap, |n| n.min(cap))
    }

    pub fn watches(&self, entry: &CommittedEntry) -> bool {
        entry.node_diffs.iter().any(|d| {
            d.before.iter().chain(&d.after).any(|n| {
                self.work_node_types.contains(&n.node_type)
                    || self.trigger_node_types.contains(&n.node_type)
            })
        }) || entry.edge_diffs.iter().any(|d| {
            d.before.iter().chain(&d.after).any(|e| {
                self.trigger_edges.contains(&e.kind)
                    || self.project_route.along.contains(&e.kind)
                    || self.manager_route.recipient_edges.contains(&e.kind)
            })
        })
    }

    // Validate and render in a single pass. Substituted graph text is never
    // interpreted as another placeholder.
    pub fn render(&self, input: Option<(&Node, NodeId, &str)>) -> Result<String, ApiError> {
        let policy = &self.spawn_policy;
        let mut result = String::new();
        let mut rest = self.instruction.as_str();
        while let Some((prefix, tail)) = rest.split_once('{') {
            let Some((key, suffix)) = tail.split_once('}') else {
                return Err(violation("unclosed instruction placeholder"));
            };
            if prefix.contains('}') {
                return Err(violation("unexpected closing brace"));
            }
            result.push_str(prefix);
            let value = match key {
                "work_id" => input.map(|(n, _, _)| n.id.as_str()),
                "work_title" => input.and_then(|(n, _, _)| n.fields.get("title")?.as_str()),
                "project_id" => input.as_ref().map(|(_, p, _)| p.as_str()),
                "dispatch_id" => input.map(|(_, _, id)| id),
                "rule_id" => Some(self.id.as_str()),
                "default_role" => policy.default_role.as_deref(),
                "default_provider" => policy.default_provider.as_deref(),
                "default_model" => policy.default_model.as_deref(),
                "max_workers" => {
                    result.push_str(
                        &policy
                            .max_workers_per_project
                            .unwrap_or(self.cap())
                            .to_string(),
                    );
                    None
                }
                _ => return Err(violation("unknown instruction placeholder")),
            };
            result.push_str(value.unwrap_or_default());
            rest = suffix;
        }
        if rest.contains('}') {
            return Err(violation("unexpected closing brace"));
        }
        result.push_str(rest);
        Ok(result)
    }
}
