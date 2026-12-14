use crate::{
    Result,
    graph::{compact, nodes},
};
use clap::{Args, Subcommand};
use plug_cli::PlugClient;
use plug_model::Digest;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

const ID: &str = "plug.schedules";

#[derive(Subcommand)]
pub enum Schedule {
    List {
        #[arg(long)]
        target_id: Option<String>,
        #[arg(long, num_args=0..=1, default_missing_value="true")]
        paused: Option<bool>,
    },
    Inspect {
        schedule_id: String,
    },
    /// Create a schedule. Requires --name, --target-id, --cron and --prompt.
    Create {
        #[arg(long, alias = "id")]
        schedule_id: Option<String>,
        #[command(flatten)]
        fields: Fields,
    },
    /// Change only the specified schedule fields.
    Update {
        schedule_id: String,
        #[command(flatten)]
        fields: Fields,
    },
    Pause {
        schedule_id: String,
    },
    Resume {
        schedule_id: String,
    },
    Delete {
        schedule_id: String,
    },
    /// Request a wake without resuming a paused schedule.
    RunOnce {
        schedule_id: String,
    },
    Runs {
        schedule_id: String,
        #[arg(long)]
        limit: Option<u32>,
    },
    /// Import a JSON export. Review mappings before enabling the new schedules.
    ImportPaseo {
        #[arg(long)]
        file: PathBuf,
        /// Use --paused=false only after disabling the old schedules.
        #[arg(long, action=clap::ArgAction::Set, default_value_t=true, num_args=0..=1, default_missing_value="true")]
        paused: bool,
    },
}

#[derive(Args, Serialize)]
pub struct Fields {
    #[arg(long)]
    name: Option<String>,
    /// Graph principal node ID in the selected space.
    #[arg(long)]
    target_id: Option<String>,
    /// Five fields, for example "0 9 * * MON-FRI".
    #[arg(long)]
    cron: Option<String>,
    /// IANA time zone. Defaults to UTC.
    #[arg(long)]
    timezone: Option<String>,
    #[arg(long)]
    prompt: Option<String>,
    #[arg(long, num_args=0..=1, default_missing_value="true")]
    paused: Option<bool>,
    #[arg(long, value_parser=["skip","queue"])]
    overlap_policy: Option<String>,
    #[arg(long, value_parser=clap::value_parser!(u32).range(0..=16))]
    max_catchup_slots: Option<u32>,
}

pub async fn execute(client: &PlugClient, cmd: Schedule, dry: bool) -> Result<Value> {
    if !client.plugins().await?["plugins"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|p| p == ID))
    {
        return Err("plug.schedules is not installed in this space".into());
    }
    let (name, params) = match cmd {
        Schedule::List { target_id, paused } => {
            ("list", json!({"target_id":target_id,"paused":paused}))
        }
        Schedule::Inspect { schedule_id } => ("inspect", json!({"schedule_id":schedule_id})),
        Schedule::Runs { schedule_id, limit } => {
            ("runs", json!({"schedule_id":schedule_id,"limit":limit}))
        }
        Schedule::Create {
            schedule_id,
            fields,
        } => {
            if fields.name.is_none()
                || fields.target_id.is_none()
                || fields.cron.is_none()
                || fields.prompt.is_none()
            {
                return Err(
                    "schedule create needs --name, --target-id, --cron and --prompt".into(),
                );
            }
            let mut p = json!(fields);
            p["schedule_id"] = json!(schedule_id);
            ("schedule.create", p)
        }
        Schedule::Update {
            schedule_id,
            fields,
        } => {
            let mut p = compact(json!(fields));
            if p == json!({}) {
                return Err("schedule update needs at least one field".into());
            }
            p["schedule_id"] = json!(schedule_id);
            ("schedule.update", p)
        }
        Schedule::Pause { schedule_id } => ("schedule.pause", json!({"schedule_id":schedule_id})),
        Schedule::Resume { schedule_id } => ("schedule.resume", json!({"schedule_id":schedule_id})),
        Schedule::Delete { schedule_id } => ("schedule.delete", json!({"schedule_id":schedule_id})),
        Schedule::RunOnce { schedule_id } => {
            ("schedule.run_once", json!({"schedule_id":schedule_id}))
        }
        Schedule::ImportPaseo { file, paused } => return import(client, &file, paused, dry).await,
    };
    if name.starts_with("schedule.") {
        Ok(client
            .plugin_command(ID, name, compact(params), dry)
            .await?)
    } else {
        Ok(client.plugin_query(ID, name, compact(params)).await?)
    }
}

fn text<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row[key].as_str().filter(|s| !s.trim().is_empty())
}

/// The same local runtime ID can legitimately occur on multiple hosts. An
/// unqualified export must match exactly one graph binding across all hosts.
fn map_row(
    row: &Value,
    agents: &[Value],
    paused: bool,
) -> std::result::Result<Value, &'static str> {
    let target = &row["target"];
    let agent = text(row, "agentId")
        .or_else(|| text(target, "agentId"))
        .ok_or("no existing agentId")?;
    if text(target, "agentId").is_some_and(|id| id != agent) {
        return Err("conflicting agentId values");
    }
    let mut hosts = [row, target]
        .into_iter()
        .flat_map(|v| [text(v, "hostId"), text(v, "runtimeHostId")])
        .flatten();
    let host = hosts.next();
    if hosts.any(|id| Some(id) != host) {
        return Err("conflicting host IDs");
    }
    let address = match host {
        Some(host) if !agent.contains('/') => format!("{host}/{agent}"),
        Some(host) if !agent.starts_with(&format!("{host}/")) => {
            return Err("conflicting host and agentId");
        }
        _ => agent.to_owned(),
    };
    let mut matches = agents.iter().filter(|node| {
        let Some(bound) = text(&node["fields"], "paseo_agent_id") else {
            return false;
        };
        match bound.split_once('/') {
            Some((host, local))
                if !host.is_empty() && !local.contains('/') && !local.is_empty() =>
            {
                bound == address || local == address
            }
            None => bound == address,
            _ => false,
        }
    });
    let node = matches
        .next()
        .ok_or("no matching paseo_agent_id in this space")?;
    if matches.next().is_some() {
        return Err("ambiguous paseo_agent_id, supply a host-qualified agentId");
    }
    let cron = text(row, "cron").ok_or("missing cron")?;
    let prompt = text(row, "prompt").ok_or("missing prompt")?;
    let timezone = text(row, "timezone")
        .or_else(|| text(row, "timeZone"))
        .unwrap_or("UTC");
    let id = text(row, "id").map(str::to_owned).unwrap_or_else(|| {
        // Volatile export metadata (such as lastRunAt) must not turn a
        // second import of an unnamed schedule into another wake.
        let identity = json!([address, text(row, "name"), cron, timezone, prompt]);
        Digest::of_bytes(identity.to_string().as_bytes()).to_hex()
    });
    let mut params = json!({
        "schedule_id":format!("paseo-{id}"),"name":text(row,"name").unwrap_or(&id),
        "target_id":node["id"],"cron":cron,"prompt":prompt,
        "paused":paused || row["paused"] == true || row["enabled"] == false || row["status"] == "paused",
        "timezone":timezone
    });
    if let Some(policy) = text(row, "overlapPolicy") {
        params["overlap_policy"] = json!(policy);
    }
    Ok(params)
}

async fn import(client: &PlugClient, file: &Path, paused: bool, dry: bool) -> Result<Value> {
    let doc: Value = serde_json::from_reader(fs::File::open(file)?)?;
    let rows = doc
        .as_array()
        .or_else(|| doc["schedules"].as_array())
        .ok_or("expected an array or an object with a schedules array")?;
    let agents = nodes(client, "agent").await?;
    let mut imported = vec![];
    let mut unmapped = vec![];
    for (index, row) in rows.iter().enumerate() {
        match map_row(row, &agents, paused) {
            Err(reason) => unmapped.push(json!({
                "row":index+1,"id":row["id"],"name":row["name"],
                "agent_id":text(row,"agentId").or_else(||text(&row["target"],"agentId")),
                "reason":reason
            })),
            Ok(params) => {
                let step = client.for_step(&format!("schedule-{index}"));
                let commit = step
                    .plugin_command(ID, "schedule.create", params.clone(), dry)
                    .await
                    .map_err(|e| {
                        format!(
                            "row {} failed after {} successful rows: {e}",
                            index + 1,
                            imported.len()
                        )
                    })?;
                imported.push(json!({"row":index+1,"schedule_id":params["schedule_id"],"target_id":params["target_id"],"paused":params["paused"],"revision":commit["revision"]}));
            }
        }
    }
    Ok(json!({"dry_run":dry,"imported":imported,"unmapped":unmapped}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn import_preserves_disabled_schedules_and_stable_identity_without_an_export_id() {
        let agents = [json!({"id":"a","fields":{"paseo_agent_id":"host/local"}})];
        let mut row =
            json!({"agentId":"host/local","cron":"0 9 * * *","prompt":"Review","enabled":false});
        let paused = map_row(&row, &agents, false).unwrap();
        assert_eq!(paused["paused"], true);
        row["lastRunAt"] = json!(1234);
        row["enabled"] = json!(true);
        let enabled = map_row(&row, &agents, false).unwrap();
        assert_eq!(enabled["paused"], false);
        assert_eq!(enabled["schedule_id"], paused["schedule_id"]);
        row["hostId"] = json!("wrong");
        assert!(map_row(&row, &agents, true).is_err());
    }
}
