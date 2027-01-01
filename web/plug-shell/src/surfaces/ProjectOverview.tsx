import { ActorAvatar, Avatar } from "../components/Avatar";
import { createContext, lazy, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { ChevronRight } from "lucide-react";
import type { GraphNode } from "../api/types";
import { CreateMenu, byName } from "../components/Sidebar";
import { shellLayout } from "../shellManifest";
import ManagerChat from "./ManagerChat";
import { StateSelect } from "../components/StateSelect";
import { Button } from "../components/ui/button";
import { Callout } from "../components/ui/callout";
import { Label, NativeSelect } from "../components/ui/input";
import { Markdown } from "../components/ui/markdown";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { Textarea } from "../components/ui/textarea";
import { projectFamily } from "../decisions";
import { checkSavedStatus, isInterruptedStatusRequest } from "../status";
import {
  apply,
  field,
  fieldOptions,
  flatten,
  humanize,
  milestoneProgress,
  nameOf,
  projectLineage,
  projectPlacementEdges,
  projectManager,
  related,
  relTime,
  touchedAt,
  typeLabel,
  type Graph,
} from "../model";
import type { ProjectTab } from "../route";
import { useWork } from "../workspace";
import Decisions from "./Decisions";
import { compareProjects, ProjectMenu, setProjectArchived } from "../projects";
import IssueViews, { type IssueMode } from "./IssueViews";

const ActivityView = lazy(() => import("../activity"));
const ProjectRulesPanel = lazy(() => import("../plugins/subscriptions").then(m => ({default: m.ProjectRulesPanel})));

type OpenProject = (id: string, tab?: ProjectTab, milestone?: string) => void;

function useHealthOptions() {
  const { graph } = useWork();
  const schema = flatten(graph.ontology.node_types.project?.fields_schema ?? {});
  return (fieldOptions(schema.properties?.status_health) ?? [])
    .filter(o => typeof o.value === "string" && o.value)
    .map(o => ({ ...o, value: String(o.value), label: o.label === o.value ? humanize(o.label) : o.label }));
}

function Health({ node }: { node: GraphNode }) {
  const health = field(node, "status_health");
  const option = useHealthOptions().find(o => o.value === health);
  return health ? (
    <span className="health" data-health={health}>
      <i />
      {option?.label ?? humanize(health)}
    </span>
  ) : null;
}

// Track the value seen when each edit started. Other fields follow live updates.
type StatusEdit = { base: string; value: string };
type PendingStatus = { node: GraphNode; fields: Record<string, string> };
type StatusDraft = { note?: StatusEdit; health?: StatusEdit; pending?: PendingStatus; issue?: "different" };

function editStatus(edit: StatusEdit | undefined, saved: string, value: string) {
  if (value === saved) return undefined;
  return { base: edit?.base ?? saved, value };
}

function StatusConflict({ kind, saved, busy, resolve }: {
  kind: "note" | "health";
  saved: string;
  busy: boolean;
  resolve: (keepDraft: boolean) => void;
}) {
  const cleared = kind === "note" && !saved.trim();
  const title = kind === "health" ? "Project health changed"
    : cleared ? "The saved note was cleared" : "The saved note changed";
  return (
    <div className="grid min-w-0 gap-2 rounded-md border bg-muted p-2 text-sm">
      <div role="alert">
        <p className="font-medium">{title}</p>
        {!cleared && <p className="max-h-36 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{saved}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" className="h-11 desk:h-8" disabled={busy} onClick={() => resolve(false)}>
          {cleared ? "Use empty note" : "Use saved " + kind}
        </Button>
        <Button variant="outline" size="sm" className="h-11 desk:h-8" disabled={busy} onClick={() => resolve(true)}>
          {kind === "note" ? "Keep my note" : "Keep my choice"}
        </Button>
      </div>
    </div>
  );
}

// Tabs unmount their panels. Keep only the draft and in-flight save above
// the panel so a return to Overview still checks permissions from scratch.
const StatusEditor = createContext<{
  draft?: StatusDraft;
  setDraft: Dispatch<SetStateAction<StatusDraft | undefined>>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  revRef: { current: number };
} | null>(null);

function StatusEditorScope({ node, children }: { node: GraphNode; children: ReactNode }) {
  const [draft, setDraft] = useState<StatusDraft>();
  const [busy, setBusy] = useState(false);
  const revRef = useRef(node.rev);
  revRef.current = node.rev;
  const note = field(node, "status_note");
  const health = field(node, "status_health");
  // A matching update may be our own write with a lost response. Retire that
  // edit so a later change cannot silently resurrect it. Any newer revision
  // also settles an in-flight optimistic write (expect: rev).
  useEffect(() => {
    setDraft(current => {
      if (!current) return current;
      const matchedNote = current.note?.value === note;
      const matchedHealth = current.health?.value === health;
      const settled = !!current.pending && node.rev > current.pending.node.rev;
      if (!matchedNote && !matchedHealth && !settled) return current;
      const nextNote = matchedNote ? undefined : current.note;
      const nextHealth = matchedHealth ? undefined : current.health;
      if (!settled) {
        return current.issue && !nextNote && !nextHealth ? undefined : { ...current, note: nextNote, health: nextHealth };
      }
      const confirmed = Object.entries(current.pending!.fields).every(([k, v]) => field(node, k) === v);
      if (!nextNote && !nextHealth) return undefined;
      return {
        note: nextNote,
        health: nextHealth,
        pending: undefined,
        issue: confirmed ? undefined : "different",
      };
    });
  }, [node, node.rev, note, health]);

  return <StatusEditor.Provider value={{ draft, setDraft, busy, setBusy, revRef }}>{children}</StatusEditor.Provider>;
}

function ProjectStatus({ node }: { node: GraphNode }) {
  const { graph, client, run, refresh } = useWork();
  const { draft, setDraft, busy, setBusy, revRef } = useContext(StatusEditor)!;
  const [access, setAccess] = useState<"checking" | "allowed" | "blocked" | "failed">("checking");
  const [attempt, setAttempt] = useState(0);
  const [author, setAuthor] = useState<string>();
  // Only the stored note participates in edits. A description is read-only context.
  const note = field(node, "status_note");
  const description = field(node, "description");
  const health = field(node, "status_health");
  const schema = flatten(graph.ontology.node_types.project?.fields_schema ?? {});
  const hasNote = !!schema.properties?.status_note;
  const options = useHealthOptions();
  const choices = options.filter(o => !o.deprecated);
  const firstHealth = choices[0]?.value;
  const savedHealth = options.find(o => o.value === health)?.label ?? (humanize(health) || "Not set");
  const noteEdit = hasNote && draft?.note?.value !== note ? draft?.note : undefined;
  const healthEdit = choices.some(o => o.value === draft?.health?.value && o.value !== health)
    ? draft?.health : undefined;
  const noteConflict = noteEdit && noteEdit.base !== note;
  const healthConflict = healthEdit && healthEdit.base !== health;
  const changes = {
    ...(noteEdit && { status_note: noteEdit.value }),
    ...(healthEdit && { status_health: healthEdit.value }),
  };
  const allowed = access === "allowed";
  const pending = draft?.pending;
  const hasChanges = Object.keys(changes).length > 0;
  const canSave = !busy && allowed && !noteConflict && !healthConflict && hasChanges && !pending;

  async function submitStatus(mode: "save" | "check") {
    const target = mode === "check" ? pending : { node, fields: changes };
    if (busy || !allowed || !target || (mode === "save" && !canSave)) return;
    setBusy(true);
    try {
      let result: "confirmed" | "different" | "unavailable" = "confirmed";
      const ok = await run(async () => {
        if (mode === "save") {
          try {
            await apply(client, [{ op: "patch_node", target: node.id, fields: target.fields }], node);
            return;
          } catch (error) {
            if (!isInterruptedStatusRequest(error)) throw error;
          }
        }
        result = await checkSavedStatus(client, target.node, target.fields);
      });
      if (!ok) refresh?.();
      else if (result === "confirmed") {
        setDraft(current => {
          if (!current) return undefined;
          const nextNote = current.note?.value === target.fields.status_note ? undefined : current.note;
          const nextHealth = current.health?.value === target.fields.status_health ? undefined : current.health;
          return nextNote || nextHealth ? { note: nextNote, health: nextHealth } : undefined;
        });
      } else {
        setDraft(current => {
          if (!current) return undefined;
          const settled = revRef.current > target.node.rev;
          if (!current.note && !current.health) {
            return result === "unavailable" && !settled ? { pending: target } : settled ? undefined : {};
          }
          if (result === "unavailable" && !settled) {
            return { ...current, pending: target, issue: undefined };
          }
          return { ...current, pending: undefined, issue: "different" };
        });
      }
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    let active = true;
    if (!hasNote && !firstHealth) {
      setAccess("blocked");
      return;
    }
    if (client.demo) {
      setAccess("allowed");
      return;
    }
    setAccess("checking");
    // Probe the saved fields only. Retrying access must never submit a draft.
    void client.rpc("tx.apply", {
      dry_run: true,
      changeset: {
        expect: [{ target: node.id, rev: node.rev }],
        ops: [{
          op: "patch_node", target: node.id,
          fields: hasNote ? { status_note: note } : { status_health: health || firstHealth },
        }],
      },
    }).then(() => {
      if (active) setAccess("allowed");
    }).catch((error: unknown) => {
      if (!active) return;
      setAccess(isInterruptedStatusRequest(error) ? "failed" : "blocked");
    });
    return () => { active = false; };
  }, [client, node.id, node.rev, hasNote, note, health, firstHealth, attempt]);

  useEffect(() => {
    let active = true;
    setAuthor(undefined);
    if (!client.demo && node.rev > 0)
      void client
        .rpc("history.list", { after_rev: node.rev - 1, limit: 1 })
        .then(({ entries }) => {
          const entry = entries[0];
          if (
            active &&
            entry?.rev === node.rev &&
            entry.node_diffs.some(
              d => d.node_id === node.id && (d.before?.fields.status_note !== d.after?.fields.status_note ||
                d.before?.fields.status_health !== d.after?.fields.status_health),
            )
          )
            setAuthor(entry.actor_id);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, node.id, node.rev]);
  return (
    <section className="status-card" aria-label="Project status">
      <div className="status-card-meta">
        <div>
          <h2 className="section-title">Project status</h2>
          {author ? (
            <span className="status-card-author"><ActorAvatar actor={author} full size="xs" /></span>
          ) : (
            node.created_by && <span>Project created by <ActorAvatar actor={node.created_by} full size="xs" /></span>
          )}
          {touchedAt(node) > 0 && (
            <time title={new Date(touchedAt(node)).toLocaleString()}>
              {" "}
              · Updated {relTime(touchedAt(node))}
            </time>
          )}
        </div>
        {allowed && !draft && (
          <Button variant="ghost" size="xs" className="h-11 desk:h-7" onClick={() => setDraft({})}>
            Edit status
          </Button>
        )}
      </div>
      {access === "failed" && (
        <Callout role="alert" tone="warning">
          Could not check whether you can edit this status.
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 justify-self-start desk:min-h-8"
            onClick={() => setAttempt(n => n + 1)}
          >
            Retry permission check
          </Button>
        </Callout>
      )}
      {draft && access === "blocked" && (
        <Callout role="alert" tone="warning">Status editing is unavailable.</Callout>
      )}
      {draft ? (
        <form
          className="grid gap-2"
          onSubmit={e => {
            e.preventDefault();
            void submitStatus("save");
          }}
        >
          {allowed && draft.pending && (
            <Callout role="alert" tone="warning">
              Could not confirm the save. Your draft is still here.
              <Button variant="outline" size="touch" className="justify-self-start" disabled={busy}
                onClick={() => void submitStatus("check")}>
                Check saved status
              </Button>
            </Callout>
          )}
          {allowed && hasChanges && draft.issue === "different" && !noteConflict && !healthConflict && (
            <Callout role="alert" tone="warning">
              The saved status differs. Review your draft before saving again.
            </Callout>
          )}
          {choices.length > 0 && (
            <Label>
              Project health
              <NativeSelect
                className="h-11 desk:h-9"
                value={healthEdit?.value ?? health}
                disabled={busy}
                onChange={e => {
                  const nextHealth = editStatus(healthEdit, health, e.target.value);
                  setDraft({ ...draft, health: nextHealth, issue: nextHealth || noteEdit ? draft.issue : undefined });
                }}
              >
                {!choices.some(o => o.value === health) && (
                  <option value={health}>{savedHealth}</option>
                )}
                {choices.map(({ value, label }) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </NativeSelect>
            </Label>
          )}
          {healthConflict && (
            <StatusConflict kind="health" saved={savedHealth} busy={busy}
              resolve={keep => setDraft({ ...draft, issue: undefined, health: keep ? { ...healthEdit, base: health } : undefined })} />
          )}
          {hasNote && (
            <Label>
              Project status note
              <Textarea
                rows={4}
                disabled={busy}
                value={noteEdit?.value ?? note}
                onChange={e => {
                  const nextNote = editStatus(noteEdit, note, e.target.value);
                  setDraft({ ...draft, note: nextNote, issue: nextNote || healthEdit ? draft.issue : undefined });
                }}
              />
            </Label>
          )}
          {noteConflict && (
            <StatusConflict kind="note" saved={note} busy={busy}
              resolve={keep => setDraft({ ...draft, issue: undefined, note: keep ? { ...noteEdit, base: note } : undefined })} />
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" className="h-11 desk:h-8" disabled={busy} onClick={() => setDraft(undefined)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" className="h-11 desk:h-8" disabled={!canSave}>
              Save status
            </Button>
          </div>
        </form>
      ) : note.trim() ? (
        <Markdown className="status-card-body">{note}</Markdown>
      ) : description.trim() ? (
        <>
          <p className="text-xs font-medium text-muted-foreground">Project description</p>
          <Markdown className="status-card-body">{description}</Markdown>
        </>
      ) : (
        <p className="status-card-body">No project update yet.</p>
      )}
    </section>
  );
}

function MilestoneRow({ node, open }: { node: GraphNode; open: () => void }) {
  const { graph } = useWork();
  const [expanded, setExpanded] = useState(false);
  const { done, total, segments } = milestoneProgress(graph, node);
  const name = nameOf(node);
  const code = /^(M(\d+))\b[\s:·–—-]*/i.exec(name);
  const summary = field(node, "summary").trim();
  const description = field(node, "description").trim();
  const text = expanded && description ? description : summary || description;
  const due = new Date(Number(node.fields.due_at_ms));
  return (
    <article className="milestone-row-card">
      <div className="milestone-top">
        <button type="button" className="milestone-id-title min-h-11 flex-1 text-left hover:underline desk:min-h-8" onClick={open}
          aria-label={"View " + typeLabel(graph.ontology, "task").toLowerCase() + "s for " + name}>
          {code && (
            <span className="m-code" style={{ background: "var(--m" + (Number(code[2]) % 8) + ")" }}>
              {code[1]}
            </span>
          )}
          <span className="milestone-name wrap-anywhere">{code ? name.slice(code[0].length) || code[1] : name}</span>
        </button>
        <div className="milestone-right">
          <StateSelect node={node} />
          <span className="milestone-count">{done} / {total}</span>
        </div>
      </div>
      <span className="segmented-bar" aria-label={done + " of " + total + " complete"}>
        {segments.map(({ state, count }) => (
          <span
            key={state}
            title={humanize(state) + " · " + count}
            className="segment"
            data-state={state}
            style={{ flexGrow: count }}
          />
        ))}
      </span>
      {Number.isFinite(due.getTime()) && node.fields.due_at_ms != null && (
        <time className="section-meta" dateTime={due.toISOString()}>
          Due {due.toLocaleDateString()}
        </time>
      )}
      {text && (
        <div className="milestone-summary">
          <div className={expanded ? "" : "line-clamp-3"}>
            <Markdown>{text}</Markdown>
          </div>
          {(description || text.length > 160 || text.split("\n").length > 3) && (
            <button
              type="button"
              className="mt-1 text-xs text-muted-foreground"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? "Show less" : "Read more"}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function projectTasks(graph: Graph, id: string, descendants: boolean) {
  const ids = descendants ? projectFamily(graph, id) : new Set([id]);
  const tasks = new Map<string, GraphNode>();
  for (const projectId of ids) {
    const p = graph.byId.get(projectId);
    if (p)
      for (const n of related(graph, p, "in_project", "in")) {
        if (n.node_type === "task") tasks.set(n.id, n);
        if (n.node_type === "milestone")
          for (const t of related(graph, n, "in_milestone", "in"))
            if (t.node_type === "task" && !related(graph, t, "in_project").length) tasks.set(t.id, t);
      }
  }
  return [...tasks.values()].sort(byName);
}

function OverviewBody({ node, openProject }: { node: GraphNode; openProject: OpenProject }) {
  const { graph, create, inspect } = useWork();
  const [include, setInclude] = useState(false);
  const taskLabel = typeLabel(graph.ontology, "task").toLowerCase();
  const tasksLabel = taskLabel + "s";
  const tasks = useMemo(() => projectTasks(graph, node.id, include), [graph, node.id, include]);
  const milestones = related(graph, node, "in_project", "in")
    .filter((n) => n.node_type === "milestone")
    .sort(byName);
  const children = related(graph, node, "parent_project", "in")
    .filter((n) => n.node_type === "project" && n.fields.archived !== true)
    .sort(compareProjects);
  const manager = projectManager(graph, node);
  const human = related(graph, node, "human_manager")[0];
  return (
    <div className="content-scroll">
      <div className="content-column">
        <header>
          <div className="project-head">
            <div className="project-title-row">
              <h1 className="project-title">{nameOf(node)}</h1>
              <Health node={node} />
            </div>
            <div className="flex items-center gap-1">
              {node.fields.archived !== true && <CreateMenu full label="New in project" project={node.id} create={create} />}
              <ProjectMenu project={node} />
            </div>
          </div>
          <div className="manager-line">
            {human && (
              <span>
                <Avatar node={human} full />
              </span>
            )}
            {manager && (
              <span>
                <Avatar node={manager.agent} full />
                {manager.owner.id !== node.id && <small>Inherited from {nameOf(manager.owner)}</small>}
              </span>
            )}
          </div>
        </header>
        <ProjectStatus node={node} />
        {children.length > 0 && (
          <section className="section">
            <h2 className="section-title">Subprojects</h2>
            <div className="subprojects-row">
              {children.map((child) => {
                const count = projectTasks(graph, child.id, true).length;
                const manager =
                  projectManager(graph, child)?.agent ?? related(graph, child, "human_manager")[0];
                return (
                  <button className="subproject-item" key={child.id} onClick={() => openProject(child.id)}>
                    <span>{nameOf(child)}</span>
                    <Health node={child} />
                    <small>
                      {manager && <><Avatar node={manager} size="xs" full /> · </>}
                      {count} {count === 1 ? taskLabel : tasksLabel}
                    </small>
                  </button>
                );
              })}
            </div>
          </section>
        )}
        {milestones.length > 0 && (
          <section className="section" aria-label="Milestones">
            <h2 className="section-title">Milestones</h2>
            <div className="milestone-list">
              {milestones.map((m) => (
                <MilestoneRow key={m.id} node={m} open={() => openProject(node.id, "work", m.id)} />
              ))}
            </div>
          </section>
        )}
        <section className="section">
          <div className="section-head">
            <h2 className="section-title">Direct {tasksLabel}</h2>
            <label className="section-meta flex items-center gap-2">
              <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
              Include subprojects
            </label>
          </div>
          {tasks.slice(0, 6).map((t) => (
            <div key={t.id} className="flex min-w-0 items-center gap-1.5">
              <StateSelect node={t} compact />
              <button type="button" className="min-h-11 min-w-0 flex-1 text-left wrap-anywhere hover:underline desk:min-h-8"
                onClick={() => inspect(t)}>
                {nameOf(t)}
              </button>
            </div>
          ))}
          {!tasks.length && <p className="section-meta">No {tasksLabel} yet.</p>}
          <Button
            variant="link"
            size="xs"
            className="justify-self-start self-start"
            onClick={() => openProject(node.id, "work")}
          >
            View {tasksLabel} <ChevronRight />
          </Button>
        </section>
      </div>
    </div>
  );
}

export default function ProjectOverview({
  node,
  tab,
  mode,
  onModeChange,
  openProject,
}: {
  node: GraphNode;
  tab: ProjectTab;
  mode?: IssueMode;
  onModeChange?: (mode: IssueMode) => void;
  openProject: OpenProject;
}) {
  const { graph, client, session, inspect, headRev, run, plugins, desktop = true, milestone } = useWork();
  const editorKey = JSON.stringify([client.space, session.actor?.id, session.principal_node?.id, node.id]);
  const chain = projectLineage(graph, node).reverse();
  const canChat = graph.ontology.node_types.project?.compose?.some((t) => t.trait === "std.commentable");
  const rules = plugins.includes("plug.subscriptions");
  const { chat } = shellLayout(graph.ontology, desktop);
  const chatTab = chat === "tab" && canChat;
  const selected = tab === "rules" && !rules || tab === "chat" && !chatTab ? "overview" : tab;
  const tabs = ["overview", "work", "decisions", "activity", ...(rules ? ["rules"] : []), ...(chatTab ? ["chat"] : [])];
  return (
    <Tabs
      className="project-page"
      value={selected}
      onValueChange={(t) => openProject(node.id, t as ProjectTab)}
    >
      <div className="topbar">
        <nav className="breadcrumb" aria-label="Project breadcrumb">
          {chain.map((p) => (
            <span key={p.id}>
              {p.id === node.id ? (
                <strong>{nameOf(p)}</strong>
              ) : (
                <>
                  <button onClick={() => openProject(p.id)}>{nameOf(p)}</button> /{" "}
                </>
              )}
            </span>
          ))}
        </nav>
        <TabsList className="tab-bar" aria-label="Project sections">
          {tabs.map((t) => (
            <TabsTrigger className="tab-btn" key={t} value={t}>
              {t === "work" ? typeLabel(graph.ontology, "task") + "s" : humanize(t)}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {node.fields.archived === true && <div className="flex items-center gap-3 border-b border-border px-4 py-2 text-sm">
        Archived project <Button size="xs" onClick={() => void run(() => setProjectArchived(client, node, false))}>Restore</Button>
      </div>}
      <TabsContent value="activity" className="project-tab-panel px-3 pt-3 desk:px-5 desk:pt-4">
        <ActivityView client={client} graph={graph} scopeNodeId={node.id} scopeLabel={nameOf(node)} placementEdges={projectPlacementEdges} headRev={headRev} onInspectNode={inspect} />
      </TabsContent>
      {rules && <TabsContent value="rules" className="project-tab-panel"><ProjectRulesPanel project={node} /></TabsContent>}
      <StatusEditorScope key={editorKey} node={node}>
        <TabsContent value="overview" className="workspace-body">
          {chat === "left" && canChat && <ManagerChat node={node} side="left" />}
          <OverviewBody node={node} openProject={openProject} />
          {chat === "right" && canChat && <ManagerChat node={node} side="right" />}
        </TabsContent>
      </StatusEditorScope>
      <TabsContent value="work" className="project-tab-panel">
        {milestone && (
          <div className="flex items-center gap-2 border-b border-border px-4 py-2">
            {nameOf(graph.byId.get(milestone))}
            <Button size="xs" variant="ghost" onClick={() => openProject(node.id, "work")}>
              Clear milestone
            </Button>
          </div>
        )}
        <IssueViews mode={mode} onModeChange={onModeChange} spec={{ kind: "board", node_type: "task" }} />
      </TabsContent>
      <TabsContent value="decisions" className="project-tab-panel">
        <Decisions />
      </TabsContent>
      {chatTab && (
        <TabsContent value="chat" className="project-tab-panel">
          <ManagerChat node={node} />
        </TabsContent>
      )}
    </Tabs>
  );
}
