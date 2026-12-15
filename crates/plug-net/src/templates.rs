use plug_model::{ApiError, ErrorCode, OntologyDocument};
use serde_json::{Value, json};
use std::{fs, path::Path};

#[derive(Clone)]
pub struct SpaceTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    pub ontology: OntologyDocument,
    pub built_in: bool,
}

impl SpaceTemplate {
    pub fn summary(&self) -> Value {
        let mut types: Vec<&str> = self
            .ontology
            .node_types
            .keys()
            .map(|k| k.as_str())
            .filter(|k| !k.starts_with('_'))
            .collect();
        types.sort();
        json!({
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "built_in": self.built_in,
            "node_types": types,
        })
    }
}

pub fn built_in() -> Vec<SpaceTemplate> {
    vec![workspace_template(), minimal_template()]
}

pub fn load_dir(dir: &Path) -> Result<Vec<SpaceTemplate>, String> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("failed to read templates directory {}: {e}", dir.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to list templates directory {}: {e}", dir.display()))?;
    entries.sort_by_key(|e| e.file_name());
    let mut out = Vec::new();
    for entry in entries {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("invalid template filename {}", path.display()))?;
        let file = fs::File::open(&path)
            .map_err(|e| format!("failed to open template {}: {e}", path.display()))?;
        let ontology: OntologyDocument = serde_json::from_reader(file)
            .map_err(|e| format!("invalid ontology template {}: {e}", path.display()))?;
        let name = ontology
            .plugins
            .get(&"plug.shell".into())
            .and_then(|v| v.get("title"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| humanize_id(stem));
        let description = format!(
            "Custom ontology template ({} types)",
            ontology
                .node_types
                .keys()
                .filter(|k| !k.as_str().starts_with('_'))
                .count()
        );
        out.push(SpaceTemplate {
            id: stem.to_owned(),
            name,
            description,
            ontology,
            built_in: false,
        });
    }
    Ok(out)
}

fn humanize_id(id: &str) -> String {
    id.split(['-', '_'])
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn cel_policies() -> Value {
    json!([
        {
            "id": "bootstrap_admin",
            "effect": "permit",
            "when": "actor.authentication_plugin == \"kernel.system\" && has(actor.claims.admin) && actor.claims.admin == true"
        },
        {
            "id": "loopback_dev",
            "effect": "permit",
            "when": "actor.authentication_plugin == \"builtin.anonymous_loopback\""
        },
        {
            "id": "human_admin",
            "effect": "permit",
            "when": "has(actor.claims.principal_node_id) && [before != null && before.id == actor.claims.principal_node_id ? before : node_get(actor.claims.principal_node_id)].exists(p, p != null && p.fields.active && p.type == \"human\" && p.fields.role == \"admin\")"
        },
        {
            "id": "principal_reads",
            "effect": "permit",
            "when": "(action in [\"read_node\", \"read_edge\", \"read_blob\"]) && has(actor.claims.principal_node_id) && [node_get(actor.claims.principal_node_id)].exists(p, p != null && p.fields.active)"
        },
        {
            "id": "member_writes",
            "effect": "permit",
            "when": "(action in [\"create_node\", \"patch_node\", \"link_edge\", \"unlink_edge\", \"write_blob\", \"plugin_command\"]) && has(actor.claims.principal_node_id) && [node_get(actor.claims.principal_node_id)].exists(p, p != null && p.fields.active && p.type == \"human\" && p.fields.role == \"member\") && (action != \"plugin_command\" || command.plugin_id != \"std.principals\")"
        }
    ])
}

fn common_principal_types() -> (Value, Value) {
    let human = json!({
        "display_name": "Human",
        "fields_schema": {
            "type": "object",
            "properties": {
                "name": { "type": "string" },
                "email": { "type": "string" },
                "handle": { "type": "string" },
                "role": { "enum": ["admin", "member"] },
                "active": { "type": "boolean" }
            },
            "required": ["name", "handle", "role", "active"],
            "additionalProperties": false
        },
        "compose": [
            {
                "trait": "std.principal",
                "config": {
                    "authenticatable": true,
                    "human_presence_capable": true,
                    "active_when": "node.fields.active == true"
                }
            }
        ],
        "indexes": [
            {
                "name": "human_by_handle",
                "keys": ["fields.handle"],
                "unique": true,
                "sparse": false
            }
        ]
    });
    let agent = json!({
        "display_name": "Agent",
        "fields_schema": {
            "type": "object",
            "properties": {
                "name": { "type": "string" },
                "role": { "enum": ["coordinator", "worker", "reviewer", "observer"] },
                "active": { "type": "boolean" }
            },
            "required": ["name", "role", "active"],
            "additionalProperties": false
        },
        "compose": [
            {
                "trait": "std.principal",
                "config": {
                    "authenticatable": true,
                    "human_presence_capable": false,
                    "active_when": "node.fields.active == true"
                }
            }
        ]
    });
    (human, agent)
}

fn workspace_template() -> SpaceTemplate {
    let (human, agent) = common_principal_types();
    let doc: OntologyDocument = serde_json::from_value(json!({
        "format": "plug.ontology/2",
        "version": 1,
        "node_types": {
            "human": human,
            "agent": agent,
            "project": {
                "display_name": "Project",
                "fields_schema": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "description": { "type": "string" },
                        "archived": { "type": "boolean", "default": false },
                        "status_note": { "type": "string" },
                        "status_health": {
                            "type": "string",
                            "enum": ["on_track", "at_risk", "off_track", "paused", "completed"]
                        }
                    },
                    "required": ["name"],
                    "additionalProperties": false
                },
                "compose": [
                    { "trait": "std.commentable", "config": {} },
                    { "trait": "std.attachable", "config": {} }
                ]
            },
            "milestone": {
                "display_name": "Milestone",
                "fields_schema": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string" },
                        "summary": { "type": "string" },
                        "due_date": { "type": "string" }
                    },
                    "required": ["title"],
                    "additionalProperties": false
                },
                "compose": [
                    { "trait": "std.commentable", "config": {} },
                    { "trait": "std.attachable", "config": {} }
                ]
            },
            "task": {
                "display_name": "Task",
                "fields_schema": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string" },
                        "description": { "type": "string" },
                        "kind": { "type": "string", "enum": ["task", "bug", "spike", "decision"], "default": "task" },
                        "priority": { "type": "integer", "minimum": 0, "maximum": 4, "default": 2 },
                        "state": { "type": "string" }
                    },
                    "required": ["title"],
                    "additionalProperties": false
                },
                "compose": [
                    {
                        "trait": "std.stateful",
                        "config": {
                            "initial": "open",
                            "field": "state",
                            "states": {
                                "open": { "terminal": false },
                                "in_progress": { "terminal": false },
                                "in_review": { "terminal": false },
                                "blocked": { "terminal": false },
                                "done": { "terminal": true },
                                "cancelled": { "terminal": true }
                            },
                            "transitions": [
                                { "action": "start", "from": ["open", "blocked"], "to": "in_progress" },
                                { "action": "submit_review", "from": ["in_progress"], "to": "in_review" },
                                { "action": "complete", "from": ["open", "in_progress", "in_review"], "to": "done" },
                                { "action": "block", "from": ["open", "in_progress", "in_review"], "to": "blocked" },
                                { "action": "reopen", "from": ["done", "cancelled", "blocked"], "to": "open" },
                                { "action": "cancel", "from": ["open", "in_progress", "in_review", "blocked"], "to": "cancelled" }
                            ]
                        }
                    },
                    { "trait": "std.claimable", "config": { "claimable_states": ["open", "in_progress"] } },
                    { "trait": "std.commentable", "config": {} },
                    { "trait": "std.attachable", "config": {} }
                ]
            },
            "thread": {
                "display_name": "Comment Thread",
                "fields_schema": {
                    "type": "object",
                    "required": ["status"],
                    "properties": {
                        "status": { "enum": ["open", "resolved"] },
                        "anchor": { "type": "object" },
                        "title": { "type": "string" },
                        "resolution_reason": { "type": "string" }
                    }
                }
            },
            "comment": {
                "display_name": "Comment",
                "compose": [
                    { "trait": "std.threads.membership", "config": {} },
                    { "trait": "std.attachable", "config": {} }
                ],
                "fields_schema": {
                    "type": "object",
                    "required": ["thread_id", "body"],
                    "properties": {
                        "thread_id": { "type": "string" },
                        "body": { "type": "string", "minLength": 1 },
                        "edited_at_ms": { "type": "integer" },
                        "addressed_to": {
                            "type": "array",
                            "items": { "type": "string" },
                            "maxItems": 16
                        }
                    }
                },
                "indexes": [
                    { "name": "by_thread_time", "keys": ["fields.thread_id", "$created_at_ms"] }
                ]
            },
            "artifact": {
                "display_name": "Artifact",
                "compose": [
                    { "trait": "std.blob_backed", "config": { "digest_field": "blob_digest", "optional": true } },
                    { "trait": "std.immutable", "config": { "lock_fields": ["kind", "blob_digest", "uri", "media_type"] } }
                ],
                "fields_schema": {
                    "type": "object",
                    "required": ["kind", "media_type"],
                    "properties": {
                        "kind": { "type": "string" },
                        "media_type": { "type": "string" },
                        "blob_digest": { "type": "string" },
                        "uri": { "type": "string", "format": "uri" },
                        "size_bytes": { "type": "integer", "minimum": 0 },
                        "summary": { "type": "string" }
                    }
                }
            },
            "_surface": {
                "display_name": "Surface",
                "compose": [{ "trait": "std.surface_record", "config": {} }]
            },
            "_obligation": {
                "display_name": "Obligation",
                "compose": [{ "trait": "std.obligation_record", "config": {} }],
                "fields_schema": {
                    "type": "object",
                    "properties": {
                        "policy_key": { "type": "string" },
                        "epoch": { "type": "integer", "minimum": 1, "maximum": 18446744073709551615_u64 },
                        "status": { "enum": ["pending", "satisfied", "vetoed", "dismissed"] },
                        "sealed_digest": { "type": "string" },
                        "target_node_id": { "type": "string" },
                        "prompt": { "type": "string" },
                        "response_schema": { "type": "object" },
                        "resolved_response": {},
                        "dismiss_reason": { "type": "string" },
                        "dismiss_note": { "type": "string" },
                        "dismissed_by": { "type": "string" },
                        "dismissed_at_ms": { "type": "integer" },
                        "superseded_by": { "type": "string" }
                    },
                    "required": ["policy_key", "epoch", "status", "target_node_id"]
                }
            }
        },
        "edge_types": {
            "parent_project": { "from_types": ["project"], "to_types": ["project"] },
            "human_manager": { "from_types": ["project"], "to_types": ["human"] },
            "agent_manager": { "from_types": ["project"], "to_types": ["agent"] },
            "in_project": { "from_types": ["task", "milestone"], "to_types": ["project"] },
            "in_milestone": { "from_types": ["task"], "to_types": ["milestone"] },
            "owned_by": { "from_types": ["task"], "to_types": ["human", "agent"] },
            "blocks": { "from_types": ["task"], "to_types": ["task"] },
            "discusses": { "from_types": ["thread"], "to_types": ["project", "milestone", "task"] },
            "in_thread": { "from_types": ["comment"], "to_types": ["thread"] },
            "replies_to": { "from_types": ["comment"], "to_types": ["comment"] },
            "attached_to": { "from_types": ["artifact"], "to_types": ["project", "milestone", "task", "comment"] },
            "surface_scope": { "from_types": ["_surface"], "to_types": ["project", "milestone"] },
            "_requires": { "from_types": ["task", "project", "milestone"], "to_types": ["_obligation"] },
            "_attests": { "from_types": ["human", "agent"], "to_types": ["_obligation"] }
        },
        "plugins": {
            "std.threads": {},
            "std.obligations": {
                "policies": {
                    "human_decision": {
                        "eligible_node_types": ["human"],
                        "min_approvals": 1,
                        "veto_on_any_reject": true,
                        "allow_custom_response_schema": true
                    }
                }
            },
            "std.cel": {
                "policies": cel_policies()
            }
        }
    }))
    .expect("built-in workspace ontology is valid JSON");

    SpaceTemplate {
        id: "workspace".into(),
        name: "Workspace".into(),
        description: "Projects, milestones, tasks, human decisions, comments, and principals.".into(),
        ontology: doc,
        built_in: true,
    }
}

fn minimal_template() -> SpaceTemplate {
    let (human, agent) = common_principal_types();
    let doc: OntologyDocument = serde_json::from_value(json!({
        "format": "plug.ontology/2",
        "version": 1,
        "node_types": {
            "human": human,
            "agent": agent,
            "item": {
                "display_name": "Item",
                "fields_schema": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string" },
                        "notes": { "type": "string" }
                    },
                    "required": ["title"],
                    "additionalProperties": false
                },
                "compose": [
                    { "trait": "std.commentable", "config": {} },
                    { "trait": "std.attachable", "config": {} }
                ]
            },
            "thread": {
                "display_name": "Comment Thread",
                "fields_schema": {
                    "type": "object",
                    "required": ["status"],
                    "properties": {
                        "status": { "enum": ["open", "resolved"] },
                        "anchor": { "type": "object" },
                        "title": { "type": "string" },
                        "resolution_reason": { "type": "string" }
                    }
                }
            },
            "comment": {
                "display_name": "Comment",
                "compose": [
                    { "trait": "std.threads.membership", "config": {} },
                    { "trait": "std.attachable", "config": {} }
                ],
                "fields_schema": {
                    "type": "object",
                    "required": ["thread_id", "body"],
                    "properties": {
                        "thread_id": { "type": "string" },
                        "body": { "type": "string", "minLength": 1 },
                        "edited_at_ms": { "type": "integer" }
                    }
                },
                "indexes": [
                    { "name": "by_thread_time", "keys": ["fields.thread_id", "$created_at_ms"] }
                ]
            },
            "artifact": {
                "display_name": "Artifact",
                "compose": [
                    { "trait": "std.blob_backed", "config": { "digest_field": "blob_digest", "optional": true } },
                    { "trait": "std.immutable", "config": { "lock_fields": ["kind", "blob_digest", "uri", "media_type"] } }
                ],
                "fields_schema": {
                    "type": "object",
                    "required": ["kind", "media_type"],
                    "properties": {
                        "kind": { "type": "string" },
                        "media_type": { "type": "string" },
                        "blob_digest": { "type": "string" },
                        "uri": { "type": "string", "format": "uri" },
                        "size_bytes": { "type": "integer", "minimum": 0 },
                        "summary": { "type": "string" }
                    }
                }
            },
            "_surface": {
                "display_name": "Surface",
                "compose": [{ "trait": "std.surface_record", "config": {} }]
            }
        },
        "edge_types": {
            "discusses": { "from_types": ["thread"], "to_types": ["item"] },
            "in_thread": { "from_types": ["comment"], "to_types": ["thread"] },
            "replies_to": { "from_types": ["comment"], "to_types": ["comment"] },
            "attached_to": { "from_types": ["artifact"], "to_types": ["item", "comment"] }
        },
        "plugins": {
            "std.threads": {},
            "std.cel": {
                "policies": cel_policies()
            }
        }
    }))
    .expect("built-in minimal ontology is valid JSON");

    SpaceTemplate {
        id: "minimal".into(),
        name: "Minimal Graph".into(),
        description: "Principals, items, comments, and attachments — ready to extend with your own ontology.".into(),
        ontology: doc,
        built_in: true,
    }
}

pub fn lookup<'a>(templates: &'a [SpaceTemplate], id: &str) -> Result<&'a SpaceTemplate, ApiError> {
    templates
        .iter()
        .find(|t| t.id == id)
        .ok_or_else(|| ApiError::new(ErrorCode::NotFound, format!("unknown space template: {id}")))
}
