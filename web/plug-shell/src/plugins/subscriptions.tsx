import { Avatar } from "../components/Avatar";
import { PrincipalPicker, principalOption } from "../components/PrincipalPicker";
import { Fragment, useRef, useState } from "react";
import { ArrowRight, ChevronRight, Network, Plus, Send } from "lucide-react";
import type { Fields, GraphNode } from "../api/types";
import { randomId } from "../api/plugClient";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input, Label, NativeSelect } from "../components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../components/ui/dialog";
import { projectFamily } from "../decisions";
import { humanize, nameOf, projectsFor, relTime, typeLabel } from "../model";
import { endpoint, object, relationshipLabel, type Direction } from "../ontology/schema";
import { formatHash } from "../route";
import { ontologyViewSettings } from "../shellManifest";
import { useWork } from "../workspace";
import { deliveryLabel, pluginQuery, providerFor, type DirectoryAgent, useAgentProviders, usePluginQuery, type DeliveryReceipt } from "./agents";

const plugin = "plug.subscriptions";
type Watch = { events: string[]; node_types: string[] };
type Route = { along: string[]; recipient_edges: string[]; from: string; levels?: number };
interface Rule {
  id: string;
  label: string;
  source?: string;
  paused?: boolean;
  watch: Watch;
  expr?: string;
  when?: string;
  reply?: { target: string };
  route?: Route;
  sink: string;
  subscriber_id?: string;
  anchor_id?: string;
  coalesce_ms: number;
  max_per_hour: number;
  instruction?: string;
}
type Explanation = {
  rules: {
    label: string;
    matched: boolean;
    paused: boolean;
    recipients: {
      principal_id: string;
      authorized: boolean;
      bound: boolean | null;
      active_credential: boolean;
    }[];
  }[];
};
const events: Record<string, string> = {
  create_node: "Created",
  patch_node: "Updated",
  delete_node: "Deleted",
  link_edge: "Relationship added",
  patch_edge: "Relationship updated",
  unlink_edge: "Relationship removed",
};
const conditionExpression = (kind: string) =>
  kind === "any"
    ? "true"
    : `commit.principal_id != null && [node_get(commit.principal_id)].exists(p, p != null && p.type == ${JSON.stringify(kind)})`;

function NodeLink({ id, principal }: { id: string; principal?: boolean }) {
  const { graph } = useWork();
  const node = graph.byId.get(id);
  return (
    <a className="text-state-review hover:underline" href={"#/work/list?node=" + encodeURIComponent(id)}>
      {principal || (node && graph.ontology.node_types[node.node_type]?.compose?.some(t => t.trait === "std.principal")) ? <Avatar node={node} fallback={id} size="xs" full /> : node ? nameOf(node) : id}
    </a>
  );
}

// At each level the walker can follow any link in "along". Show each
// declaration independently so array order doesn't imply a fixed path.
function RuleRoute({ route, channel }: { route: Route; channel: string }) {
  const { graph: { ontology }, project, milestone } = useWork();
  const { relationships } = ontologyViewSettings(ontology);
  const levels = route.levels ?? 1;
  const parentsOnly = route.from === "parents";

  function types(key: string, side: Direction) {
    const declaration = ontology.edge_types?.[key];
    if (!declaration) return <span>{side === "from" ? "Unknown source" : "Unknown target"}</span>;
    const end = endpoint(ontology, object(declaration), side);
    if (end.any) return <span>Any local type</span>;
    if (!end.types.length) return <span>No matching type</span>;
    return end.types.map((type, index) => {
      const name = typeLabel(ontology, type);
      const title = side === "from" ? `Outgoing relationships from ${name}` : `Incoming relationships to ${name}`;
      return (
        <Fragment key={type}>
          {index > 0 && <span className="text-muted-foreground @max-3xl:sr-only"> or </span>}
          <a
            href={formatHash({ project, milestone, node: "", view: { name: "admin", tool: "ontology", type, direction: side } })}
            title={title}
            aria-label={title}
            className="inline-flex min-h-8 max-w-full items-center rounded-md border border-border bg-muted/60 px-1 py-1 font-medium hover:border-ring hover:text-state-review hover:underline focus-visible:outline-ring desk:min-h-7 @lg:px-2"
          >
            {name}
          </a>
        </Fragment>
      );
    });
  }

  function links(keys: string[], label: string) {
    return (
      <ul aria-label={label} className="grid min-w-0 grid-cols-1 gap-y-2">
        {[...new Set(keys)].map((key) => (
          <li key={key} className="grid grid-cols-[1fr_1fr_1.12fr] items-center gap-1.5 @xs:grid-cols-[1fr_1fr_1.35fr] @lg:grid-cols-[9rem_9rem_minmax(0,1fr)] @3xl:grid-cols-[11rem_10rem_minmax(0,1fr)]">
            <div className="flex flex-wrap items-center gap-1 @lg:after:flex-1 @lg:after:border-t @lg:after:border-border-strong">
              {types(key, "from")}
            </div>
            <div className="flex min-w-0 items-center gap-1 text-subtle-foreground">
              <span className="min-w-0">{relationshipLabel(key, relationships)}</span>
              <span className="flex-1 border-t border-border-strong" />
              <ArrowRight className="size-3.5 shrink-0 text-state-review @lg:size-4" aria-hidden />
            </div>
            <div className="flex flex-wrap items-center gap-1">{types(key, "to")}</div>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="@container grid min-w-0 grid-cols-1 gap-3 text-xs">
      {route.along.length > 0 && (
        <details open className="group min-w-0">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 desk:min-h-8">
            <Network className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-[13px] font-semibold">Possible links</span>
            <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground group-open:rotate-90" />
          </summary>
          <p className="mb-2 leading-5 text-muted-foreground">
            {parentsOnly ? "Skip the changed item and start one link away." : "Check the changed item first, then follow any matching link."}
          </p>
          {links(route.along, "Possible links")}
        </details>
      )}
      <div role="group" aria-label="Delivery" className="grid min-w-0 grid-cols-1 gap-2 not-first:border-t not-first:border-border not-first:pt-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex items-center gap-2 text-[13px] font-semibold">
            <Send className="size-4 shrink-0 text-muted-foreground" />
            {!route.along.length
              ? parentsOnly ? "No parent links configured" : "Recipients on the changed item"
              : levels === 1 ? "Recipients at the nearest matching level" : `Recipients at the first ${levels} matching levels`}
          </span>
          <span className="text-subtle-foreground @lg:ml-auto">{channel}</span>
        </div>
        {links(route.recipient_edges, "Recipient links")}
      </div>
    </div>
  );
}

function RuleCard({
  rule,
  change,
  disabled,
  providers,
}: {
  rule: Rule;
  change: (rule: Rule, action: string) => void;
  disabled: boolean;
  providers: string[];
}) {
  const { graph } = useWork();
  const route = rule.route;
  const types = rule.watch.node_types.map((t) => typeLabel(graph.ontology, t));
  const expression = rule.expr || rule.when || "true";
  const agentCondition = graph.ontology.plugins?.[plugin]?.agent_when;
  const condition =
    expression === agentCondition || expression === conditionExpression("agent")
      ? "By agents"
      : expression === conditionExpression("human")
        ? "By humans"
        : undefined;
  const channel =
    rule.sink === "pull"
      ? "Plug inbox"
      : rule.sink === "agent"
        ? "Agent" + (providers.length ? " · " + providers.join(", ") : "")
        : humanize(rule.sink);
  return (
    <li className="@container/rule min-w-0 rounded-xl border border-border bg-card text-sm wrap-anywhere">
      <div className={"grid min-w-0 grid-cols-1 gap-3 p-3 @md/rule:p-4 " +
        (route ? "@[52rem]/rule:grid-cols-[16rem_minmax(0,1fr)] @[52rem]/rule:grid-rows-[auto_1fr] @[52rem]/rule:gap-x-6 @[52rem]/rule:gap-y-4 @[52rem]/rule:p-5" : "")}>
        <div className="grid min-w-0 grid-cols-1 content-start gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight">{rule.label}</h3>
            <Badge tone={rule.paused ? "neutral" : "success"}>{rule.paused ? "Paused" : "Active"}</Badge>
          </div>
          <dl role="group" aria-label="Trigger" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px] leading-5">
            <dt className="text-muted-foreground">Watch</dt>
            <dd>{types.join(", ") || "Any node"}</dd>
            <dt className="text-muted-foreground">Events</dt>
            <dd>{rule.watch.events.map((e) => events[e] || humanize(e)).join(", ") || "Any change"}</dd>
            {expression !== "true" && <>
              <dt className="text-muted-foreground">Filter</dt>
              <dd>{condition ?? (
                <details>
                  <summary className="cursor-pointer">Custom condition</summary>
                  <code className="mt-1 block text-xs whitespace-pre-wrap">{expression}</code>
                </details>)}</dd>
            </>}
            {rule.anchor_id && <>
              <dt className="text-muted-foreground">Within</dt>
              <dd><NodeLink id={rule.anchor_id} /></dd>
            </>}
          </dl>
        </div>
        {route ? (
          <div className="min-w-0 border-t border-border pt-1 @[52rem]/rule:col-start-2 @[52rem]/rule:row-span-2 @[52rem]/rule:row-start-1 @[52rem]/rule:border-t-0 @[52rem]/rule:border-l @[52rem]/rule:pt-0 @[52rem]/rule:pl-6">
            <RuleRoute route={route} channel={channel} />
          </div>
        ) : (
          <p className="text-[13px] text-subtle-foreground">
            {rule.subscriber_id ? (
              <>Notify <NodeLink principal id={rule.subscriber_id} /></>
            ) : "Recipients selected by the space rule"} · {channel}
          </p>
        )}
        <div className="flex min-w-0 flex-wrap content-start items-center gap-x-4 gap-y-1 border-t border-border pt-3 text-xs">
          <p className="leading-5 text-muted-foreground">
            Group for {rule.coalesce_ms / 1000}s · Up to {rule.max_per_hour} per hour
            {rule.reply && <span className="block">
              Reply on {rule.reply.target === "node" ? "the changed node" : "the " + rule.reply.target}
            </span>}
          </p>
          {rule.instruction && (
            <details className="group min-w-0 open:w-full">
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 font-medium text-subtle-foreground desk:min-h-8">
                <ChevronRight className="size-3.5 group-open:rotate-90" />Delivery instruction
              </summary>
              <p className="text-[13px] leading-5 whitespace-pre-wrap">{rule.instruction}</p>
            </details>
          )}
          {rule.source === "runtime" && (
            <div className="ml-auto flex gap-2">
              <Button
                size="xs"
                className="max-desk:min-h-11"
                variant="outline"
                disabled={disabled}
                onClick={() => change(rule, rule.paused ? "resume" : "pause")}
              >
                {rule.paused ? "Resume" : "Pause"}
              </Button>
              <Button size="xs" className="max-desk:min-h-11" variant="ghost" disabled={disabled} onClick={() => change(rule, "unsubscribe")}>
                Delete
              </Button>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

function DeliveryAudit({ project }: { project?: GraphNode }) {
  const { graph } = useWork();
  const result = usePluginQuery<{ deliveries: DeliveryReceipt[] }>(
    plugin,
    "deliveries",
    project ? { node_id: project.id, limit: 200 } : { limit: 200 },
  );
  if (result?.error) return <p role="alert">{result.error}</p>;
  if (!result?.data) return <p role="status">Loading deliveries…</p>;
  const rows = [...result.data.deliveries].sort((a, b) => b.at - a.at);
  return (
    <ul className="grid gap-2" aria-label="Delivery audit log">
      {!rows.length && <li className="text-sm text-muted-foreground">No recent deliveries.</li>}
      {rows.map((r) => {
        const recipient = graph.byId.get(r.subscriber_id);
        return (
          <li key={r.delivery_id} className="grid gap-1 rounded-lg border border-border p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{r.rule_label || r.subscription_id}</strong>
              <Badge tone={deliveryLabel(r) === "Not delivered" ? "warning" : "neutral"}>{deliveryLabel(r)}</Badge>
              <time title={new Date(r.at).toLocaleString()}>{relTime(r.at)}</time>
            </div>
            <p>
              <Avatar node={recipient} fallback={r.subscriber_id} full size="xs" /> · {r.reason}
            </p>
            <div className="flex flex-wrap gap-2">
              {[...new Set([...(r.anchor ? [r.anchor] : []), ...r.node_ids])].map((id) => (
                <NodeLink key={id} id={id} />
              ))}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// The route walker returns every recipient at the nearest matching level.
// ancestors is breadth-first, so the first matching parent's distance sets
// the cutoff even when two different parents at that level have managers.
function previewTargets(route: Route) {
  const along = JSON.stringify(route.along);
  const edge = JSON.stringify(route.recipient_edges[0]);
  const depths = JSON.stringify(Array.from({ length: 16 }, (_, i) => i + 1));
  const hasRecipient = `edge_count(p,"out",${edge}) > 0`;
  return `[ancestors(node.id,${along},16).filter(p,${hasRecipient})].map(parents,
    size(parents) == 0 ? [] :
    [${depths}.filter(d,reachable_any(node.id,${along},parents[0],d))[0]].map(depth,
      ancestors(node.id,${along},depth).filter(p,${hasRecipient}).map(p,ancestors(p,[${edge}],1))
    )[0]
  )[0]`;
}

function WatchFilter({
  label,
  choices,
  selected,
  change,
}: {
  label: string;
  choices: Record<string, string>;
  selected: string[];
  change: (values: string[]) => void;
}) {
  return (
    <details className="rounded-md border border-border px-3 py-2 text-sm">
      <summary className="cursor-pointer">
        {label} · {selected.length ? selected.map((k) => choices[k]).join(", ") : "Any"}
      </summary>
      <fieldset className="mt-2 grid max-h-44 gap-1 overflow-auto" aria-label={label}>
        {Object.entries(choices).map(([key, name]) => (
          <label key={key} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={selected.includes(key)}
              onChange={(e) => change(e.target.checked ? [...selected, key] : selected.filter((k) => k !== key))}
            />
            {name}
          </label>
        ))}
      </fieldset>
    </details>
  );
}

function RuleBuilder({ project, done }: { project?: GraphNode; done: () => void }) {
  const { graph, client, session } = useWork();
  const providers = useAgentProviders();
  const directory = usePluginQuery<{ agents: DirectoryAgent[] }>(
    "plug.agents",
    "directory",
    {},
    providers.length > 0,
  );
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState(project ? "project" : "space");
  const [root, setRoot] = useState(project?.id ?? "");
  const [specific, setSpecific] = useState("");
  const [nodeTypes, setNodeTypes] = useState<string[]>([]);
  const [watchedEvents, setWatchedEvents] = useState<string[]>([]);
  const [condition, setCondition] = useState("any");
  const [routing, setRouting] = useState("agent_manager");
  const [principal, setPrincipal] = useState("");
  const [channel, setChannel] = useState("pull");
  const [instruction, setInstruction] = useState("");
  const [seconds, setSeconds] = useState("30");
  const [hourly, setHourly] = useState("20");
  const [sample, setSample] = useState("");
  const [preview, setPreview] = useState<{
    signature: string;
    matches: number;
    targets: string[];
    unroutable: boolean;
    installed: Explanation;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [id] = useState(() => "rule-" + randomId());
  const attempt = useRef({ signature: "", key: "" });
  const config = graph.ontology.plugins?.[plugin];
  const along = (config?.anchor_edges ?? []) as string[];
  const anchor = scope === "project" ? root : scope === "node" ? specific : undefined;
  const expr = [
    conditionExpression(condition),
    ...(scope === "node" ? ["node.id == " + JSON.stringify(specific)] : []),
  ].join(" && ");
  const route: Route | undefined =
    routing === "specific" ? undefined : { from: "parents", along, recipient_edges: [routing], levels: 1 };
  const subscriber = route ? session.principal_node?.id : principal;
  const params = {
    id,
    label: label.trim(),
    watch: { node_types: nodeTypes, events: watchedEvents },
    expr,
    ...(anchor ? { anchor_id: anchor } : {}),
    ...(subscriber ? { subscriber_id: subscriber } : {}),
    ...(route ? { route } : {}),
    sink: channel === "pull" ? "pull" : "agent",
    reply: { target: route || anchor ? "anchor" : "node" },
    ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
    coalesce_ms: Number(seconds) * 1000,
    max_per_hour: Number(hourly),
  };
  const signature = JSON.stringify([params, channel, sample]);
  const principalTypes = Object.entries(graph.ontology.node_types)
    .filter(([, t]) => t.compose?.some((c) => c.trait === "std.principal"))
    .map(([id]) => id);
  const principals = graph.nodes.filter((n) => principalTypes.includes(n.node_type) && n.fields.active !== false);
  const options = (nodes: GraphNode[]) =>
    nodes.map((n) => (
      <option value={n.id} key={n.id}>
        {nameOf(n)}
      </option>
    ));
  const sampleId = sample || anchor;
  const bound = (id: string) =>
    directory?.data?.agents.some((a) => a.principal_id === id && providerFor(providers, a));
  const channelAvailable = channel === "pull" || providers.length > 0;
  const specificBound = channel === "pull" || bound(principal);
  const ready = (scope === "space" || !!anchor) && (routing !== "specific" || !!principal) && channelAvailable;
  async function test() {
    if (!ready || !sampleId) return;
    setBusy(true);
    setError("");
    setPreview(undefined);
    // 'test' samples actual commits. Include the watch and anchor constraints in
    // its CEL scope because it accepts expressions, not a subscription definition.
    const filters = [expr];
    if (watchedEvents.length) filters.push("event in " + JSON.stringify(watchedEvents));
    if (nodeTypes.length) filters.push("node.type in " + JSON.stringify(nodeTypes));
    if (scope === "project")
      filters.push(`(node.id == anchor.id || anchor.id in ancestors(node.id,${JSON.stringify(along)},16))`);
    const targets = route ? previewTargets(route) : JSON.stringify([[principal]]);
    try {
      const [tested, installed] = await Promise.all([
        pluginQuery<{ results: { rev: number; matched: boolean; targets: string[][] | null }[] }>(
          client,
          plugin,
          "test",
          { scope: filters.join(" && "), target_expr: targets, limit: 25, ...(anchor ? { anchor_id: anchor } : {}), ...(client.demo ? { draft: params } : {}) },
        ),
        pluginQuery<Explanation>(client, plugin, "explain", { target_id: sampleId }),
      ]);
      const matched = tested.results.filter((r) => r.matched);
      const ids = [...new Set(matched.flatMap((r) => r.targets?.flat() ?? []))];
      const unroutable =
        matched.some((r) => !r.targets?.flat().length) || (channel !== "pull" && ids.some((id) => !bound(id)));
      setPreview({ signature, matches: new Set(matched.map((r) => r.rev)).size, targets: ids, unroutable, installed });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!ready || !label.trim()) return;
    setBusy(true);
    setError("");
    try {
      const body = JSON.stringify(params);
      if (attempt.current.signature !== body) attempt.current = { signature: body, key: randomId() };
      await client.command(plugin, "subscribe", params, undefined, attempt.current.key);
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="grid gap-3 rounded-lg border border-border p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 className="font-semibold">New rule</h3>
      <Label>
        Rule name
        <Input required maxLength={128} value={label} onChange={(e) => setLabel(e.target.value)} />
      </Label>
      <div className="grid gap-3 desk:grid-cols-2">
        <Label>
          Scope
          <NativeSelect value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="project">This project &amp; subprojects</option>
            <option value="node">Specific node</option>
            <option value="space">Entire space</option>
          </NativeSelect>
        </Label>
        {scope === "project" && (
          <Label>
            Project
            <NativeSelect required value={root} onChange={(e) => setRoot(e.target.value)}>
              <option value="">Choose project</option>
              {options(graph.nodes.filter((n) => n.node_type === "project"))}
            </NativeSelect>
          </Label>
        )}
        {scope === "node" && (
          <Label>
            Node
            <NativeSelect required value={specific} onChange={(e) => setSpecific(e.target.value)}>
              <option value="">Choose node</option>
              {options(graph.nodes)}
            </NativeSelect>
          </Label>
        )}
        <WatchFilter
          label="Node types"
          selected={nodeTypes}
          change={setNodeTypes}
          choices={Object.fromEntries(
            Object.entries(graph.ontology.node_types).map(([key, def]) => [key, def.display_name || humanize(key)]),
          )}
        />
        <WatchFilter label="Events" selected={watchedEvents} change={setWatchedEvents} choices={events} />
        <Label>
          Condition
          <NativeSelect value={condition} onChange={(e) => setCondition(e.target.value)}>
            <option value="any">Any</option>
            <option value="agent">Agents only</option>
            <option value="human">Humans only</option>
          </NativeSelect>
        </Label>
        <Label>
          Recipient
          <NativeSelect value={routing} onChange={(e) => setRouting(e.target.value)}>
            <option value="agent_manager">Nearest parent's Managing agent</option>
            <option value="human_manager">Parent's Human manager</option>
            <option value="specific">Specific principal</option>
          </NativeSelect>
        </Label>
        {routing === "specific" && (
          <Label>
            Principal
            <PrincipalPicker label="Principal" empty="Select principal…" value={principal}
              onChange={setPrincipal} options={principals.map(principalOption)} />
          </Label>
        )}
        <Label>
          Channel
          <NativeSelect value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="pull">Plug inbox</option>
            {providers.length > 0 && <option value="agent">{providers.map((p) => p.display_name).join(" / ")}</option>}
          </NativeSelect>
        </Label>
      </div>
      {channel !== "pull" && (
        <p className="text-xs text-muted-foreground">
          Agent delivery uses the provider bound to each routed principal.
        </p>
      )}
      {routing === "specific" && principal && !specificBound && (
        <p className="text-sm text-warning">Unroutable · No available provider binding</p>
      )}
      <Label>
        Instruction (optional)
        <Input maxLength={600} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
      </Label>
      <div className="flex gap-1">
        {["{anchor}", "{reply}", "{delivery_id}"].map((chip) => (
          <Button key={chip} variant="outline" size="xs" onClick={() => setInstruction((text) => text + chip)}>
            {chip}
          </Button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Label>
          Group for (seconds)
          <Input
            type="number"
            min={5}
            max={300}
            required
            value={seconds}
            onChange={(e) => setSeconds(e.target.value)}
          />
        </Label>
        <Label>
          Maximum per hour
          <Input type="number" min={1} required value={hourly} onChange={(e) => setHourly(e.target.value)} />
        </Label>
      </div>
      <Label>
        Explain installed rules on
        <NativeSelect value={sampleId ?? ""} onChange={(e) => setSample(e.target.value)}>
          <option value="">Choose a node</option>
          {options(graph.nodes)}
        </NativeSelect>
      </Label>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!ready || !sampleId || busy} onClick={() => void test()}>
          Test &amp; Explain
        </Button>
        <Button type="submit" disabled={!ready || !label.trim() || busy}>
          Create rule
        </Button>
        <Button variant="ghost" onClick={done}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {preview?.signature === signature && (
        <section aria-label="Rule preview" className="grid gap-1 text-sm" role="status">
          <strong>
            Draft matched {preview.matches} recent {preview.matches === 1 ? "commit" : "commits"}
          </strong>
          {preview.targets.map((id) => (
            <NodeLink key={id} id={id} />
          ))}
          {preview.unroutable && <p className="text-warning">Unroutable · Missing recipient or provider binding</p>}
          <strong>Installed rules on the selected node</strong>
          {preview.installed.rules
            .filter((r) => r.matched)
            .map((r) => (
              <p key={r.label}>
                {r.label}
                {r.paused && " · Paused"} ·{" "}
                {!r.recipients.length ? (
                  <span className="text-warning">Unroutable</span>
                ) : (
                  r.recipients.map((p) => (
                    <span key={p.principal_id}>
                      <NodeLink principal id={p.principal_id} />{" "}
                      {(!p.authorized || !p.active_credential || p.bound === false) && (
                        <span className="text-warning">
                          Unroutable · {p.bound === false ? "Unbound recipient" : "No authorized credential"}
                        </span>
                      )}{" "}
                    </span>
                  ))
                )}
              </p>
            ))}
          {!preview.installed.rules.some((r) => r.matched) && <p>No installed rule matched this change.</p>}
        </section>
      )}
    </form>
  );
}

function Rules({ project }: { project?: GraphNode }) {
  const { graph, client, session } = useWork();
  const [tab, setTab] = useState("rules");
  const [builder, setBuilder] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Rule>();
  const providers = useAgentProviders();
  const rules = usePluginQuery<{ rules: Rule[] }>(plugin, "rules", {}, tab === "rules", revision);
  const list = usePluginQuery<{ subscriptions: Rule[] }>(
    plugin,
    "list",
    { include_paused: true },
    tab === "rules",
    revision,
  );
  const merged = new Map(rules?.data?.rules.map((r) => [r.id, r]));
  list?.data?.subscriptions.forEach((r) => merged.set(r.id, { ...r, source: "runtime" }));
  const family = project && projectFamily(graph, project.id);
  const visible = [...merged.values()].filter((r) => {
    if (!r.anchor_id || !family) return true;
    const anchor = graph.byId.get(r.anchor_id);
    return family.has(r.anchor_id) || (!!anchor && projectsFor(graph, anchor).some((p) => family.has(p.id)));
  });
  const principalId = session.principal_node?.id;
  const watchId = project && principalId && `watch-${project.id}-${principalId}`;
  const watching = watchId && merged.has(watchId);
  async function change(action: string, params: Fields) {
    setBusy(true);
    setError("");
    try {
      await client.command(plugin, action, params);
      setDeleting(undefined);
      setRevision((r) => r + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const mutation = (r: Rule, action: string) => {
    if (action === "unsubscribe") setDeleting(r);
    else void change(action, { id: r.id, subscriber_id: r.subscriber_id });
  };
  return (
    <section className="@container grid min-w-0 grid-cols-1 content-start gap-4 px-3 py-4 desk:px-5" aria-label={project ? "Project rules" : "Automations"}>
      <h2 className={project ? "text-lg font-semibold" : "sr-only"}>{project ? "Project rules" : "Automations"}</h2>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Automation views" className="flex gap-1">
          <Button size="sm" className="max-desk:min-h-11" aria-pressed={tab === "rules"}
            variant={tab === "rules" ? "secondary" : "ghost"} onClick={() => setTab("rules")}>Rules</Button>
          <Button size="sm" className="max-desk:min-h-11" aria-label="Delivery Audit Log" aria-pressed={tab === "audit"}
            variant={tab === "audit" ? "secondary" : "ghost"} onClick={() => setTab("audit")}>Delivery log</Button>
        </div>
        {tab === "rules" && (
          <div className="flex items-center gap-2">
            <Button size="sm" className="max-desk:min-h-11" onClick={() => setBuilder(true)}>
              <Plus className="hidden @xs:block" />New rule
            </Button>
            {project && watchId && (
              <Button
                size="sm"
                className="max-desk:min-h-11"
                variant="outline"
                disabled={busy || !list?.data}
                onClick={() =>
                  void (watching
                    ? change("unsubscribe", { id: watchId, subscriber_id: principalId })
                    : change("subscribe", {
                        id: watchId,
                        subscriber_id: principalId,
                        anchor_id: project.id,
                        label: "Project activity",
                        expr: "true",
                        sink: "pull",
                      }))
                }
              >
                {watching ? "Unwatch" : "Watch"}
              </Button>
            )}
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {tab === "audit" ? (
        <DeliveryAudit project={project} />
      ) : (
        <>
          {builder && (
            <RuleBuilder
              project={project}
              done={() => {
                setBuilder(false);
                setRevision((r) => r + 1);
              }}
            />
          )}
          {rules?.error || list?.error ? (
            <p role="alert">{rules?.error || list?.error}</p>
          ) : !rules?.data || !list?.data ? (
            <p role="status">Loading rules…</p>
          ) : (
            <ul className="grid grid-cols-1 gap-4">
              {visible.length ? (
                visible.map((r) => (
                  <RuleCard
                    key={r.id}
                    rule={r}
                    disabled={busy}
                    change={mutation}
                    providers={providers.map((p) => p.display_name)}
                  />
                ))
              ) : (
                <li>No rules in this scope.</li>
              )}
            </ul>
          )}
        </>
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(o) => {
            if (!o) setDeleting(undefined);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete rule?</DialogTitle>
              <DialogDescription>{deleting.label}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleting(undefined)}>
                Cancel
              </Button>
              <Button
                disabled={busy}
                variant="destructive"
                onClick={() => void change("unsubscribe", { id: deleting.id, subscriber_id: deleting.subscriber_id })}
              >
                Delete rule
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

export function AutomationsView() {
  return useWork().plugins.includes(plugin) ? <Rules /> : null;
}
export function ProjectRulesPanel({ project }: { project: GraphNode }) {
  return useWork().plugins.includes(plugin) ? <Rules key={project.id} project={project} /> : null;
}
