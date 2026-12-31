import { Avatar } from "../components/Avatar";
import { AgentConversations, RuntimeDetails, runtimeFields } from "./agentProfile";
import { agentBinding } from "./agentBinding";
import { PrincipalPicker } from "../components/PrincipalPicker";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, MessageSquare, Plus, RefreshCw, Search, Server, X } from "lucide-react";
import { PlugError, randomId, type PlugClient } from "../api/plugClient";
import type { Fields, GraphNode } from "../api/types";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input, NativeSelect } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "../components/ui/dialog";
import { useDiscussion } from "../hooks/useDiscussion";
import { field, humanize, nameOf, projectManager } from "../model";
import { useWork } from "../workspace";

export interface AgentProvider {
  id: string;
  display_name: string;
  bridge_only?: boolean;
}
interface Presence {
  host_id?: string;
  principal_id: string;
  presence: string;
  provider: string | null;
}
export interface DirectoryAgent {
  runtime_agent_id?: string;
  host_id?: string;
  principal_id: string | null;
  provider: string;
}
export function providerFor(providers: AgentProvider[], row?: DirectoryAgent | Presence) {
  return providers.find(p => p.id === row?.provider && (!p.bridge_only || !!row.host_id));
}

export interface DeliveryReceipt {
  delivery_id: string;
  subscriber_id: string;
  subscription_id: string;
  rule_label?: string;
  node_ids: string[];
  thread_id?: string;
  anchor?: string;
  at: number;
  status: "waiting" | "queued_in_sink" | "acked" | "responded" | "unroutable" | "suppressed" | "failed";
  reason: string;
  responded_rev?: number | null;
}

export async function pluginQuery<T>(client: PlugClient, plugin_id: string, name: string, params: Fields = {}) {
  try {
    return (await client.rpc("plugin.query", { plugin_id, name, params })) as T;
  } catch (error) {
    const data =
      error instanceof PlugError
        ? (error.data as { details?: { unregistered_plugin?: string } } | undefined)
        : undefined;
    if (data?.details?.unregistered_plugin === plugin_id) client.extensionChanges.dispatchEvent(new Event("change"));
    throw error;
  }
}

// Commit catch-up replaces graph.nodes. Coalesce further commits while a read
// is in flight so a busy space cannot starve a slow presence or receipt query.
function useRefreshingQuery<T>(key: string | undefined, read: () => Promise<T>, tick: number, pollMs: number) {
  const { client, graph } = useWork();
  const latest = useRef(read);
  latest.current = read;
  const refresh = useRef<() => void>(undefined);
  const [result, setResult] = useState<{ client: PlugClient; key: string; updatedAt?: number; data?: T; error?: string }>();
  useEffect(() => {
    if (key === undefined) {
      setResult(undefined);
      return;
    }
    const scope = key;
    let active = true;
    let running = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    async function run() {
      if (!active) return;
      clearTimeout(timer);
      if (running) {
        pending = true;
        return;
      }
      running = true;
      pending = false;
      try {
        const data = await latest.current();
        if (active) setResult({ client, key: scope, data, updatedAt: Date.now() });
      } catch (error) {
        if (active) setResult({ client, key: scope, error: error instanceof Error ? error.message : String(error) });
      } finally {
        running = false;
        if (active) timer = setTimeout(run, pending ? 0 : pollMs);
      }
    }
    refresh.current = run;
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = undefined;
    };
  }, [client, key, pollMs]);
  useEffect(() => {
    refresh.current?.();
  }, [client, key, graph.nodes, tick]);
  return key !== undefined && result?.client === client && result.key === key ? result : undefined;
}

export function usePluginQuery<T>(plugin: string, name: string, params: Fields = {}, enabled = true, refreshKey = 0, pollMs = 30000) {
  const { client, plugins } = useWork();
  const key = enabled && plugins.includes(plugin) ? JSON.stringify([plugin, name, params]) : undefined;
  return useRefreshingQuery(key, () => pluginQuery<T>(client, plugin, name, params), refreshKey, pollMs);
}

export function useAgentProviders(enabled = true) {
  return usePluginQuery<{ providers: AgentProvider[] }>("plug.agents", "providers", {}, enabled)?.data?.providers ?? [];
}

export function AgentPresenceDot({ presence }: { presence?: string }) {
  const color = presence === "idle" ? "bg-success" : presence === "working" ? "bg-info" : "bg-muted-foreground";
  return <span aria-label={presenceLabel(presence)} className={"inline-block size-2 shrink-0 rounded-full " + color} />;
}
function presenceLabel(status?: string) {
  return status === "idle" ? "Ready" : status === "working" ? "Busy" : humanize(status || "unknown");
}

export function ChannelContractBar({
  agent,
  provider,
  presence,
  direct,
}: {
  agent?: string;
  provider?: string;
  presence?: string;
  direct?: boolean;
}) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 text-xs text-subtle-foreground wrap-anywhere" role="status">
      <p>
        {agent && provider
          ? direct ? `Wakes this agent via ${provider}. Replies appear here.`
            : `Replies appear here in Plug · Wakes ${agent} via ${provider}`
          : "Saved in Plug only · No agent will be woken"}
      </p>
      {agent && provider && presence === "working" && (
        <p>Currently working — your message will queue until its turn ends</p>
      )}
    </div>
  );
}

// Only the picker uses the binding. Thread commands still address graph principals.
function routeKey(row: DirectoryAgent) {
  return JSON.stringify([row.principal_id, row.provider, row.host_id, row.runtime_agent_id]);
}

export function useDiscussionChannel(
  target: GraphNode,
  chatMode: boolean | "manager_chat" | "direct_message",
  mentions: string[] = [],
) {
  const isChat = Boolean(chatMode);
  const { client, graph, plugins, refresh: refreshGraph } = useWork();
  const enabled = plugins.includes("plug.subscriptions") && plugins.includes("plug.agents");
  const [refresh, setRefresh] = useState(0);
  const discovery = usePluginQuery<{ providers: AgentProvider[] }>("plug.agents", "providers", {}, enabled, refresh);
  const providers = discovery?.data?.providers ?? [];
  const directory = usePluginQuery<{ agents: DirectoryAgent[] }>(
    "plug.agents",
    "directory",
    {},
    enabled && providers.length > 0,
    refresh,
  );
  const manager = chatMode === true || chatMode === "manager_chat" ? projectManager(graph, target)?.agent : undefined;
  const [selection, setSelection] = useState({ target: target.id, value: "" });
  const value = selection.target === target.id ? selection.value : "";
  function choose(next: string) {
    if (next === value) setRefresh(n => n + 1);
    setSelection({ target: target.id, value: next });
  }
  const directoryRows = directory?.data?.agents ?? [];
  const agents = directoryRows.flatMap((row) => {
    const node = row.principal_id && graph.byId.get(row.principal_id);
    return node && node.fields.active !== false && providerFor(providers, row)
      ? [{ id: routeKey(row), node, row }]
      : [];
  });
  const hosts = new Map(agents.map(({ node, row }) => [node.id, row.host_id]));
  const labelOf = (node: GraphNode, host?: string) => (host ? nameOf(node) + " · " + host : nameOf(node));
  const displayName = (node: GraphNode) => labelOf(node, hosts.get(node.id));
  const defaultRecipient = mentions.length ? graph.byId.get(mentions[0]) : chatMode === "direct_message" ? target : manager;
  const explicit = value !== "" && value !== "plug-only";
  const choice = agents.find(agent => agent.id === value);
  const selected = value === "" ? defaultRecipient : choice?.node;
  const lookup = usePluginQuery<{ presence: Presence[] }>(
    "plug.agents",
    "presence",
    { principal_ids: selected ? [selected.id] : [] },
    enabled && !!selected && providers.length > 0,
    refresh,
  );
  const presence = lookup?.data?.presence.find(row =>
    row.principal_id === selected?.id &&
    (!choice || (row.provider === choice.row.provider && row.host_id === choice.row.host_id))
  );
  const provider = providerFor(providers, presence);
  const direct = chatMode === "direct_message" && !value && !mentions.length;
  const via = provider && humanize(provider.display_name) + (!direct && presence?.host_id ? " on " + presence.host_id : "");
  const recipient = selected && provider ? nameOf(selected) : undefined;
  const blocked = explicit && (!choice || (!!lookup && !presence));
  const addressed = [...new Set([...(choice ? [choice.node.id] : []), ...mentions])];
  const to = value === "plug-only" ? [] : addressed.length ? addressed : undefined;

  // The binding can move, deactivate, or lose its provider between refreshes.
  // Discard a late check if the user changed recipients or navigated away.
  const pending = useRef<symbol>(undefined);
  useEffect(() => () => { pending.current = undefined; }, [client, target.id, value, blocked]);
  async function confirmRecipient() {
    if (!choice) return false;
    const request = Symbol();
    pending.current = request;
    const [current, liveProviders, livePresence, liveNode] = await Promise.all([
      pluginQuery<{ agents: DirectoryAgent[] }>(client, "plug.agents", "directory"),
      pluginQuery<{ providers: AgentProvider[] }>(client, "plug.agents", "providers"),
      pluginQuery<{ presence: Presence[] }>(client, "plug.agents", "presence", { principal_ids: [choice.node.id] }),
      client.rpc("node.get", { node_id: choice.node.id }),
    ]).catch(() => []);
    if (pending.current !== request) return false;
    const matched = current?.agents?.find(row => routeKey(row) === value);
    const activeNode =
      liveNode?.id === choice.node.id &&
      (liveNode.space_id === undefined || liveNode.space_id === client.space) &&
      liveNode.fields.active !== false;
    const validProvider = !!matched && !!liveProviders?.providers && !!providerFor(liveProviders.providers, matched);
    const matchingPresence = !!livePresence?.presence?.some(row =>
      row.principal_id === choice.node.id &&
      row.provider === choice.row.provider &&
      row.host_id === choice.row.host_id,
    );
    if (matched && activeNode && validProvider && matchingPresence) return true;
    choose("unavailable");
    setRefresh(n => n + 1);
    refreshGraph?.();
    return false;
  }
  const addressedNames = to?.map(id => {
    const node = graph.byId.get(id);
    return node ? displayName(node) : id;
  }).join(", ");
  const checking = enabled && (!discovery || (selected && providers.length > 0 && !lookup));
  const uncertain = discovery?.error || lookup?.error;
  const showPicker = enabled && providers.length > 0;
  const panel = (isChat || enabled || mentions.length > 0 || blocked) && (
    <div className="grid min-w-0 grid-cols-1 gap-1.5 wrap-anywhere">
      {showPicker && (
        <div className="flex items-center gap-1.5">
          <PrincipalPicker accessory={provider && selected ? <AgentPresenceDot presence={presence?.presence} /> : undefined} label="Message target" wrap className="shrink text-xs" value={value}
            onChange={choose} options={[
              { id: "", name: defaultRecipient ? nameOf(defaultRecipient) : "Default route", node: defaultRecipient, avatar: !!defaultRecipient,
                label: "To: " + (defaultRecipient ? labelOf(defaultRecipient, presence?.host_id ?? hosts.get(defaultRecipient.id)) : "Default route") + (!value && presence ? " (" + presenceLabel(presence.presence) + ")" : "") },
              { id: "plug-only", name: "Plug discussion only", avatar: false },
              ...agents.map(({ id, node, row }) => ({ id, name: nameOf(node), node, label: "To: " + labelOf(node, row.host_id) + (value === id && presence ? " (" + presenceLabel(presence.presence) + ")" : "") })),
            ]} />
        </div>
      )}
      {blocked ? (
        <div className="grid justify-items-start gap-1">
          <p role="alert" className="text-xs text-destructive">
            Confirm the recipient before sending. The selected agent changed or is unavailable.
          </p>
          {!showPicker && (
            <Button variant="outline" size="sm" onClick={() => choose("plug-only")}>Use Plug discussion only</Button>
          )}
        </div>
      ) : presence?.host_id && presence.presence === "offline" && recipient && (!to || to.length === 1) ? (
        <p role="status" className="break-words text-xs text-muted-foreground">
          {direct
            ? "Agent offline. Messages stay in Plug."
            : <>{recipient} is offline on {presence.host_id}. Plug will keep your message here.</>}
        </p>
      ) : mentions.length > 0 && to?.length ? (
        <p role="status" className="text-xs text-muted-foreground">
          {to.length === 1 && recipient && provider
            ? `Wakes ${recipient} via ${via} · Replies appear here`
            : `Addressed to ${addressedNames} · ${enabled ? "Space rules determine delivery" : "Saved in Plug"}`}
        </p>
      ) : checking ? (
        <p className="text-xs text-muted-foreground">Checking agent availability…</p>
      ) : uncertain ? (
        <p className="text-xs text-muted-foreground">Agent availability is unknown. Replies appear here in Plug.</p>
      ) : !isChat && enabled && providers.length > 0 && value !== "plug-only" ? (
        <p className="text-xs text-muted-foreground">Replies appear here in Plug · Space rules determine delivery</p>
      ) : (
        <ChannelContractBar agent={recipient} provider={via} presence={presence?.presence} direct={direct} />
      )}
    </div>
  );
  return { to, recipient, panel, blocked, confirmRecipient: choice ? confirmRecipient : undefined };
}

export function deliveryLabel(receipt: DeliveryReceipt, now = Date.now()) {
  if (receipt.status === "responded" || receipt.responded_rev != null) return "Replied";
  if (receipt.status === "acked") return "Read";
  if (["failed", "suppressed", "unroutable"].includes(receipt.status)) return "Not delivered";
  if (receipt.reason === "bridge_pending") return "Waiting for host";
  if (receipt.reason === "bridge_indeterminate") return "Delivery unconfirmed";
  return now - receipt.at > 120000 ? "Waiting >2m" : "Queued";
}

export function MessageDeliveryStrip({ receipts }: { receipts: DeliveryReceipt[] }) {
  const { graph } = useWork();
  return (
    <>
      {receipts.map((row) => {
        const label = deliveryLabel(row);
        const recipient = graph.byId.get(row.subscriber_id);
        return (
          <small
            key={row.delivery_id}
            role="status"
            className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
          >
            <Badge
              size="sm"
              tone={["Not delivered", "Waiting >2m", "Delivery unconfirmed"].includes(label) ? "warning" : "neutral"}
              title={row.reason}
            >
              {label}
            </Badge>
            {receipts.length > 1 && <Avatar node={recipient} fallback={row.subscriber_id} size="xs" full />}
            {label === "Not delivered" && row.reason}
          </small>
        );
      })}
    </>
  );
}

export function useThreadDeliveries(threadIds: string[]) {
  const { client, plugins } = useWork();
  const ids = [...new Set(threadIds)].sort();
  const key = plugins.includes("plug.subscriptions") && ids.length ? JSON.stringify(ids) : undefined;
  const result = useRefreshingQuery(
    key,
    async () => {
      const groups = await Promise.allSettled(
        ids.map((thread_id) =>
          pluginQuery<{ deliveries: DeliveryReceipt[] }>(client, "plug.subscriptions", "deliveries", {
            thread_id,
            limit: 200,
          }),
        ),
      );
      return groups.flatMap((g) => (g.status === "fulfilled" ? g.value.deliveries : []));
    },
    0,
    15000,
  );
  return result?.data ?? [];
}

interface Host {
  host_id: string;
  provider: string;
  display_name: string;
  received_at_ms: number;
  expires_at_ms: number;
  workspaces: { id: string; title: string }[];
  providers: { id: string; models: { id: string; thinking_options: string[]; features: string[] }[] }[];
  allowed_roles: string[];
  supports_spawn: boolean;
  supports_stop: boolean;
  supports_archive: boolean;
}
interface HostList {
  hosts: Host[];
  server_time_ms?: number;
  can_spawn: boolean;
  can_manage: boolean;
  project_edge?: string;
}
type Operation = "spawn" | "stop" | "archive";
interface AgentRow extends DirectoryAgent {
  name?: string;
  role?: string;
  model?: string;
  runtime_provider?: string;
  presence?: string;
  active?: boolean;
  management?: { stop: boolean; archive: boolean };
  lifecycle?: {
    command_id: string;
    kind: Operation;
    status: "pending" | "claimed" | "succeeded" | "failed";
    result?: { error?: string };
  };
}

function useAgentCommand(kind: Operation, done: (message: string) => void) {
  const { client, refresh } = useWork();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const retry = useRef<{ payload: string; key: string }>(undefined);
  function toggle(next: boolean) {
    if (sending.current) return;
    setError("");
    setOpen(next);
  }
  const send = async (params: object, name: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    const payload = JSON.stringify(params);
    // Reuse the idempotency key when retrying an uncertain response.
    if (retry.current?.payload !== payload) retry.current = { payload, key: randomId() };
    try {
      const result = await client.command("plug.agents", "agent." + kind, params, undefined, retry.current.key);
      if (!("command_id" in result)) throw new Error("No receipt received. Check the directory before retrying.");
      retry.current = undefined;
      setOpen(false);
      done(humanize(kind) + " requested for " + name + ".");
      refresh?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to confirm the command. Check the directory.");
      if (e instanceof PlugError) client.extensionChanges.dispatchEvent(new Event("change"));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return { open, toggle, send, busy, error };
}

function SpawnDialog({ hosts, reason, projectEdge, done }: {
  hosts: Host[]; reason?: string; projectEdge?: string; done: (message: string) => void;
}) {
  const action = useAgentCommand("spawn", done);
  const { graph } = useWork();
  const [hostId, setHost] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [thinking, setThinking] = useState("");
  const [role, setRole] = useState("");
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [project, setProject] = useState("");
  const selected = hosts.find(h => h.host_id === hostId);
  const models = selected?.providers.find(p => p.id === provider)?.models ?? [];
  const selectedModel = models.find(m => m.id === model);
  const options = selectedModel?.thinking_options ?? [];
  const projects = projectEdge ? graph.nodes.filter(n => n.node_type === "project" && n.fields.archived !== true) : [];
  const valid = !reason && selected && selected.workspaces.some(w => w.id === workspace) && selectedModel &&
    (!thinking || options.includes(thinking)) && selected.allowed_roles.includes(role) && name.trim() && prompt.trim() &&
    (!project || projects.some(p => p.id === project));

  function chooseHost(next: string) {
    setHost(next);
    setWorkspace("");
    setProvider("");
    setModel("");
    setThinking("");
    setRole("");
  }
  function open(next: boolean) {
    if (next) {
      chooseHost(hosts.length === 1 ? hosts[0].host_id : "");
      setName("");
      setPrompt("");
      setProject("");
    }
    action.toggle(next);
  }
  return <Dialog open={action.open} onOpenChange={open}>
    <DialogTrigger asChild>
      <Button disabled={!!reason} title={reason} variant={reason ? "outline" : "default"} size="touch" className="desk:min-h-9 @max-md:size-11 @max-md:px-0 desk:@max-md:size-9" aria-label="Spawn Agent"><Plus /><span className="@max-md:sr-only">Spawn Agent</span></Button>
    </DialogTrigger>
    <DialogContent className="max-w-xl" hideClose={action.busy}>
      <DialogHeader>
        <DialogTitle>Spawn Agent</DialogTitle>
        <DialogDescription>The selected host will create the agent and run the initial prompt in this workspace.</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form id="spawn-agent" onSubmit={event => {
          event.preventDefault();
          if (valid) void action.send({
            host_id: hostId, spec: {
              workspace_id: workspace, runtime_provider: provider, model, thinking_option_id: thinking || null,
              role, name: name.trim(), initial_prompt: prompt, project_id: project || null,
            },
          }, name.trim());
        }}>
          <fieldset disabled={action.busy} className="grid min-w-0 grid-cols-1 gap-3 text-sm font-medium sm:grid-cols-2 [&_label]:grid [&_label]:min-w-0 [&_label]:gap-1">
            <label>Host
              <NativeSelect value={selected?.host_id ?? ""} onChange={e => chooseHost(e.target.value)}>
                <option value="">Choose host</option>
                {hosts.map(h => <option key={h.host_id} value={h.host_id}>{hostLabel(h)}</option>)}
              </NativeSelect>
            </label>
            <label>Workspace
              <NativeSelect disabled={!selected} value={workspace} onChange={e => setWorkspace(e.target.value)}>
                <option value="">Choose workspace</option>
                {selected?.workspaces.map(w => <option key={w.id} value={w.id}>{w.title || w.id}</option>)}
              </NativeSelect>
            </label>
            <label>Provider
              <NativeSelect disabled={!selected} value={provider} onChange={e => {
                setProvider(e.target.value); setModel(""); setThinking("");
              }}>
                <option value="">Choose provider</option>
                {selected?.providers.map(p => <option key={p.id}>{p.id}</option>)}
              </NativeSelect>
            </label>
            <label>Model
              <NativeSelect disabled={!models.length} value={model} onChange={e => { setModel(e.target.value); setThinking(""); }}>
                <option value="">Choose model</option>
                {models.map(m => <option key={m.id}>{m.id}</option>)}
              </NativeSelect>
            </label>
            <label>Thinking
              <NativeSelect disabled={!options.length} value={thinking} onChange={e => setThinking(e.target.value)}>
                <option value="">Model default</option>
                {options.map(id => <option key={id}>{id}</option>)}
              </NativeSelect>
            </label>
            <label>Role
              <NativeSelect value={role} disabled={!selected} onChange={e => setRole(e.target.value)}>
                <option value="">Choose role</option>
                {selected?.allowed_roles.map(id => <option key={id} value={id}>{humanize(id)}</option>)}
              </NativeSelect>
            </label>
            <label className="sm:col-span-2">Name
              <Input required maxLength={256} value={name} onChange={e => setName(e.target.value)} />
            </label>
            <label className="sm:col-span-2">Initial prompt
              <Textarea required rows={4} maxLength={65536} value={prompt} onChange={e => setPrompt(e.target.value)} />
            </label>
            {projectEdge && <label className="sm:col-span-2">Project (optional)
              <NativeSelect value={project} onChange={e => setProject(e.target.value)}>
                <option value="">No project assignment</option>
                {projects.map(p => <option key={p.id} value={p.id}>{nameOf(p)}</option>)}
              </NativeSelect>
            </label>}
          </fieldset>
          {selected && <p className="mt-3 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {hostLabel(selected)} · {workspace || "Choose a workspace"}{model && " · " + model}
            {" · Last seen "}<time dateTime={new Date(selected.received_at_ms).toISOString()}>
              {new Date(selected.received_at_ms).toLocaleTimeString()}
            </time>
          </p>}
          {(reason || (hostId && !selected)) && <p role="alert">{reason || "Selected host is unavailable. Choose another host."}</p>}
          {action.error && <p role="alert" className="mt-2 text-sm text-destructive">{action.error}</p>}
        </form>
      </DialogBody>
      <DialogFooter>
        <Button disabled={action.busy} variant="outline" onClick={() => open(false)}>Cancel</Button>
        <Button type="submit" form="spawn-agent" disabled={!valid || action.busy}>{action.busy ? "Requesting…" : "Spawn Agent"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function ManageDialog({ kind, row, name, disabled, done }: {
  kind: "stop" | "archive"; row: AgentRow; name: string; disabled: boolean; done: (message: string) => void;
}) {
  const action = useAgentCommand(kind, done);
  const label = humanize(kind);
  return <Dialog open={action.open} onOpenChange={action.toggle}>
    <DialogTrigger asChild>
      <Button className="max-desk:min-h-11" variant={kind === "stop" ? "outline" : "ghost"} size="sm" disabled={disabled}>{label}</Button>
    </DialogTrigger>
    <DialogContent hideClose={action.busy}>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">{label} {name}?</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">
          {kind === "stop" ? "Interrupt the current turn. The agent will remain available." :
            "Archive this runtime and mark the agent inactive. Its graph history will remain."}
          <br />{row.host_id || "Plug server"} · {row.runtime_agent_id}
        </DialogDescription>
      </DialogHeader>
      {action.error && <p role="alert" className="px-5 pb-3 text-sm text-destructive">{action.error}</p>}
      <DialogFooter>
        <Button disabled={action.busy} variant="outline" onClick={() => action.toggle(false)}>Cancel</Button>
        <Button disabled={action.busy || disabled} variant="destructive" onClick={() =>
          void action.send({
            agent_node_id: row.principal_id,
            expected_address: row.host_id ? row.host_id + "/" + row.runtime_agent_id : row.runtime_agent_id,
          }, name)}>{action.busy ? "Requesting…" : label + " agent"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function hostLabel(h: Host) {
  return h.display_name && h.display_name.toLowerCase() !== h.host_id.toLowerCase() ?
    h.display_name + " · " + h.host_id : h.host_id;
}

function AgentChat({ node, row, onClose }: {
  node: GraphNode; row?: AgentRow; onClose: () => void;
}) {
  const { client, inspect, desktop = true } = useWork();
  const discussion = useDiscussion(client, node.id, node.rev);
  const rail = useRef<HTMLElement>(null);
  const id = useId();
  const [available, setAvailable] = useState(0);
  const [preferred, setPreferred] = useState(() => Number(localStorage.getItem("plug.agentChat.width")) || 0);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const workspace = rail.current?.parentElement;
    if (!workspace) return;
    const measure = () => setAvailable(workspace.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);

  const min = Math.min(320, Math.floor(available * 0.54));
  // Leave room for the directory's search, refresh and spawn controls.
  const max = Math.max(min, Math.min(640, Math.floor(available * 0.68), available - 260));
  const compact = Math.min(420, Math.floor(available * 0.5));
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const regular = clamp(preferred > max ? compact : preferred || compact);
  const width = expanded ? max : regular;
  const atMax = width === max;
  const resize = (value: number) => {
    setExpanded(false);
    setPreferred(clamp(value));
  };
  const remember = (value: number) => localStorage.setItem("plug.agentChat.width", String(value));
  const toggle = () => {
    if (atMax && regular === max) {
      setPreferred(0);
      remember(0);
    }
    setExpanded(!atMax);
  };
  const name = row?.name || nameOf(node);
  const role = row?.role || field(node, "role");
  const active = row?.active !== false && node.fields.active !== false;
  const presence = active ? row?.presence : "inactive";
  const subtitle = [role && humanize(role), presenceLabel(presence)].filter(Boolean).join(" · ");

  return (
    <aside ref={rail} id={id} className="agent-rail @container" data-side="right" aria-label={"Chat with " + name}
      style={desktop && available ? { width } : undefined}>
      <div role="separator" tabIndex={0} aria-label="Resize agent chat" aria-controls={id}
        aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
        aria-valuetext={width + " pixels"}
        className="max-desk:hidden absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none select-none hover:bg-primary/15 focus-visible:bg-primary/20 active:bg-primary/20"
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId) && rail.current) {
            const rect = rail.current.getBoundingClientRect();
            resize(rect.right - e.clientX);
          }
        }}
        onLostPointerCapture={() => remember(preferred)}
        onKeyDown={e => {
          const next = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: min, End: max }[e.key];
          if (next === undefined) return;
          e.preventDefault();
          resize(next);
          remember(clamp(next));
        }}
      />
      <header className="rail-header">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="icon-touch" className="-ml-2 desk:hidden" aria-label="Back to agents" onClick={onClose}>
            <ArrowLeft className="size-5" />
          </Button>
          <div className="flex min-w-0 items-center gap-2.5">
            <Avatar node={node} size="md" agent decorative />
            <div className="min-w-0">
              <h2 className="text-[15px] leading-5 font-semibold wrap-anywhere">
                <button type="button" title={name} className="line-clamp-2 text-left hover:underline" onClick={() => inspect(node)}>{name}</button>
              </h2>
              <p className="mt-1 flex items-center gap-1.5 text-xs text-subtle-foreground wrap-anywhere">
                {presence && <AgentPresenceDot presence={presence} />}{subtitle || "Direct message"}
              </p>
            </div>
          </div>
        </div>
        <div className="hidden shrink-0 items-center gap-1 desk:flex">
          <Button variant="outline" size="xs" onClick={toggle}
            className="h-8 gap-1 px-2 text-xs"
            aria-label={atMax ? "Restore agent chat width" : "Expand agent chat"} aria-controls={id}>
            {atMax ? <ChevronRight className="size-3.5" /> : <ChevronLeft className="size-3.5" />}
            <span className="hidden @sm:inline">{atMax ? "Restore" : "Expand"}</span>
          </Button>
          <Button variant="ghost" size="icon-sm" className="max-desk:hidden" aria-label="Close chat" onClick={onClose}>
            <X className="size-4" />
          </Button>
        </div>
      </header>
      <AgentConversations node={node} discussion={discussion} active={active} canAttach={false} />
    </aside>
  );
}

function AgentDirectory({ selectedId, onSelect }: {
  selectedId?: string;
  onSelect?: (id?: string, opts?: { replace?: boolean }) => void;
}) {
  const { graph, inspect } = useWork();
  const [expanded, setExpanded] = useState<string>();
  // The chat rail can leave a phone-sized directory even on a desktop.
  // Match the actual cell count, including the expanded row's colSpan.
  const content = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<"full" | "compact" | "stacked">("full");
  const compact = layout !== "full";
  const stacked = layout === "stacked";
  useLayoutEffect(() => {
    const el = content.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      setLayout(!width || width >= 560 ? "full" : width >= 280 ? "compact" : "stacked");
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const [tick, setTick] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [search, setSearch] = useState("");
  const [localSelected, setLocalSelected] = useState<string>();
  const activeChatId = onSelect ? selectedId : localSelected;
  const selectChat = (id?: string) => (onSelect ? onSelect(id) : setLocalSelected(id));
  const canDm = (node?: GraphNode) => !!node && graph.ontology.node_types[node.node_type]?.compose?.some(c => c.trait === "std.commentable");
  const providers = useAgentProviders();
  const directory = usePluginQuery<{ agents: AgentRow[] }>("plug.agents", "directory", {}, true, tick, 10000);
  const discovery = usePluginQuery<HostList>("plug.agents", "hosts", {}, true, tick, 10000);
  // Expire a lease even if the next refresh hangs. Anchor server timestamps
  // to response time so a skewed client clock cannot hide every host.
  const offset = discovery?.updatedAt && discovery.data?.server_time_ms ?
    discovery.data.server_time_ms - discovery.updatedAt : 0;
  const now = Date.now() + offset;
  const hosts = (discovery?.data?.hosts ?? []).filter(h => h.expires_at_ms > now);
  const expires = Math.min(...hosts.map(h => h.expires_at_ms)) - offset;
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const timer = setTimeout(() => setTick(n => n + 1), Math.max(1, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [expires]);
  const eligible = hosts.filter(h => h.supports_spawn && h.workspaces.length && h.allowed_roles.length &&
    h.providers.some(p => p.models.length));
  const reason = !discovery ? "Checking available hosts…" : discovery.error ? "Unable to load host capabilities." :
    !discovery.data?.can_spawn ? "You don’t have permission to spawn agents." :
      !eligible.length ? "No connected host can start an agent." : undefined;
  const done = (message: string) => {
    setFeedback(message);
    setTick(n => n + 1);
  };
  const allRows = (directory?.data?.agents ?? []).map(row => {
    const node = row.principal_id ? graph.byId.get(row.principal_id) : undefined;
    const name = node ? nameOf(node) : row.name || "Unnamed agent";
    const host = hosts.find(h => h.host_id === row.host_id && (!row.provider || row.provider === h.provider));
    const role = row.role || field(node, "role");
    const binding = node && agentBinding(graph.ontology, node.node_type);
    const provider = providers.find(p => p.id === row.provider)?.display_name || row.provider || binding?.provider;
    const connection = provider ? humanize(provider) : "Runtime";
    const hostName = host ? hostLabel(host) : row.host_id || (row.runtime_agent_id ? "Plug server" : "Awaiting binding");
    const fields = runtimeFields(graph.ontology, node, row);
    const active = row.active !== false && node?.fields.active !== false;
    return { row, node, name, host, role, active, hostName, connection, fields };
  }).sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  const rows = allRows.filter(({ row, name, role, fields, hostName, connection }) =>
    [name, role, ...fields.map(([, value]) => value), hostName, connection, row.runtime_agent_id].join(" ").toLowerCase().includes(search.trim().toLowerCase())
  );
  const chatRow = activeChatId ? allRows.find(item => item.node?.id === activeChatId) : undefined;
  const fallback = activeChatId ? graph.byId.get(activeChatId) : undefined;
  const selected = chatRow?.node ?? (fallback && (fallback.node_type === "agent" || agentBinding(graph.ontology, fallback.node_type)) ? fallback : undefined);
  const chatNode = canDm(selected) ? selected : undefined;
  const hasChat = allRows.some(({ node }) => canDm(node));

  return <div className="workspace-body h-full overflow-hidden">
    <section aria-label="Agents" className={`@container min-w-0 flex-1 overflow-y-auto px-3 py-4 desk:px-5${chatNode ? " max-desk:hidden" : ""}`}>
    <div ref={content} className="mx-auto grid max-w-6xl grid-cols-1 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative mr-auto min-w-0 flex-1 @md:max-w-sm">
          <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="h-11 pl-9 desk:h-9" aria-label="Search agents" placeholder={stacked ? "Search" : "Search agents"} type="search"
            value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        <Button variant="outline" size="icon-touch" className="desk:size-9" aria-label="Refresh agents" onClick={() => setTick(n => n + 1)}><RefreshCw /></Button>
        <SpawnDialog hosts={eligible} projectEdge={discovery?.data?.project_edge} reason={reason} done={done} />
      </div>
      {reason && <p className="text-xs text-muted-foreground @2xl:text-right" role="status">{reason}</p>}
      {feedback && <div role="status" className="flex items-center justify-between gap-2 text-sm [overflow-wrap:anywhere]">
        {feedback}<Button variant="ghost" size="sm" onClick={() => setFeedback("")}>Dismiss</Button>
      </div>}
      {!directory ? <p>Loading agents…</p> : directory.error ?
        <p role="alert">Unable to load the directory. {directory.error}</p> :
        !rows.length ? <p>{search ? "No matching agents." : "No agents in this directory yet."}
          {search && <Button variant="link" onClick={() => setSearch("")}>Clear search</Button>}</p> :
        <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
          <table aria-label="Agent directory" className="w-full table-fixed text-left text-sm wrap-anywhere">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr className="[&>th]:py-2.5 [&>th]:font-medium">
                <th scope="col" className="px-2 @xs:px-3">Agent</th>
                {!compact && <th scope="col" className="w-24 px-3">Status</th>}
                {!stacked && <th scope="col" className={compact ? "w-20 px-1 text-center @sm:w-24 @md:w-32 @md:text-left" : "w-[30%] px-3"}>Connection</th>}
                {hasChat && <th scope="col" className="w-12 px-1 text-center @sm:w-14 @2xl:w-20">Chat</th>}
              </tr>
            </thead>
            {rows.map(({ row, node, name, host, role, fields, active, connection, hostName }) => {
              const key = routeKey(row);
              const open = expanded === key;
              const lifecycle = row.lifecycle;
              const pending = lifecycle?.status === "pending" || lifecycle?.status === "claimed";
              const presence = active ? row.presence : "inactive";
              const manage = discovery?.data?.can_manage && row.principal_id && row.runtime_agent_id && active;
              const canStop = row.host_id ? host?.supports_stop : row.management?.stop;
              const canArchive = row.host_id ? host?.supports_archive : row.management?.archive;
              const chatting = !!node && chatNode?.id === node.id;
              const status = <span className="inline-flex min-w-0 items-center gap-1 text-xs text-subtle-foreground @xs:gap-1.5">
                <AgentPresenceDot presence={presence} />{presenceLabel(presence)}
              </span>;
              const toggle = <button type="button"
                className="group inline-flex min-h-11 max-w-full items-center gap-1.5 text-left text-xs font-medium text-subtle-foreground hover:text-foreground aria-expanded:text-state-review"
                aria-expanded={open} aria-label={connection + " connection for " + name} aria-description={hostName}
                onClick={() => setExpanded(open ? undefined : key)}>
                <span className="grid min-w-0 grid-cols-1 gap-0.5">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <Server className="hidden size-3.5 shrink-0 @sm:block" />
                    <span className="min-w-0 group-hover:underline">{connection}</span>
                    <ChevronDown className={open ? "size-3.5 shrink-0 rotate-180" : "size-3.5 shrink-0"} />
                  </span>
                  <span className={"truncate font-normal text-muted-foreground" + (compact ? " hidden @md:block" : "")} title={hostName}>
                    {host?.display_name || hostName}
                  </span>
                </span>
              </button>;
              const identity = <>
                <Avatar node={node} fallback={name} agent size={stacked ? "sm" : "md"} decorative />
                <span className="grid min-w-0 flex-1 grid-cols-1 gap-0.5">
                  <span className="line-clamp-2 font-semibold">{name}</span>
                  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground @xs:gap-x-2">
                    {role && <span>{humanize(role)}</span>}
                    {compact && status}
                  </span>
                </span>
              </>;
              const identityClass = "flex min-h-11 w-full min-w-0 items-center gap-2 text-left @xs:gap-2.5";
              return <tbody key={key} className={"border-t border-border" + (chatting ? " bg-primary/8" : open ? " bg-muted/50" : "")}>
                <tr className="[&>td]:py-2.5">
                  <td className="pr-1 pl-2 @xs:pl-3">
                    {node ? <button type="button" aria-label={name} title={name}
                      aria-description={[role && humanize(role), compact && presenceLabel(presence)].filter(Boolean).join(" · ") || undefined}
                      className={identityClass + " hover:text-state-review"} onClick={() => inspect(node)}>
                      {identity}
                    </button> : <div className={identityClass}>{identity}</div>}
                    {stacked && <div className="ml-7">{toggle}</div>}
                    {lifecycle && <div className="mt-1 ml-9 text-xs" role="status">
                      <Badge tone={lifecycle.status === "failed" ? "danger" : pending ? "warning" : "neutral"}>
                        {humanize(lifecycle.kind)} {lifecycle.status === "claimed" ? "in progress" : lifecycle.status}
                      </Badge> {lifecycle.result?.error}
                    </div>}
                  </td>
                  {!compact && <td className="px-3">{status}</td>}
                  {!stacked && <td className={compact ? "px-1 text-center @md:text-left" : "px-3"}>{toggle}</td>}
                  {hasChat && <td className="text-center">{node && canDm(node) &&
                    <Button variant={chatting ? "secondary" : "ghost"} size="icon-touch" className="aria-pressed:bg-primary/10 aria-pressed:text-state-review" aria-pressed={chatting}
                      aria-label={(active ? "Chat with " : "Read messages with ") + name}
                      onClick={() => selectChat(chatting ? undefined : node.id)}>
                      <MessageSquare className="size-[18px]" />
                    </Button>}
                  </td>}
                </tr>
                {open && <tr><td colSpan={1 + Number(!compact) + Number(!stacked) + Number(hasChat)} className="px-3 pb-3">
                  <div className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border border-border bg-input p-3 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] @2xl:p-4">
                    <strong className="flex items-start gap-2 text-[13px] font-semibold">
                      <Server className="mt-0.5 size-4 shrink-0 text-muted-foreground" />{connection} connection
                    </strong>
                    <RuntimeDetails provider={connection} host={row.host_id ? hostName : undefined} id={row.runtime_agent_id}
                      fields={[...fields, ["Bridge", host ? "Connected" : ""]]}>
                      {manage && <div className="flex flex-wrap gap-2">
                        {canStop && <ManageDialog kind="stop" row={row} name={name} disabled={pending} done={done} />}
                        {canArchive && <ManageDialog kind="archive" row={row} name={name} disabled={pending} done={done} />}
                        {!canStop && !canArchive && <span className="text-xs text-muted-foreground">Management unavailable</span>}
                      </div>}
                    </RuntimeDetails>
                  </div>
                </td></tr>}
              </tbody>;
            })}
          </table>
        </div>}
    </div>
    </section>
    {chatNode && (
      <AgentChat
        key={chatNode.id}
        node={chatNode}
        row={chatRow?.row}
        onClose={() => selectChat(undefined)}
      />
    )}
  </div>;
}

export function AgentsView({ selectedId, onSelect }: {
  selectedId?: string;
  onSelect?: (id?: string, opts?: { replace?: boolean }) => void;
} = {}) {
  const { client, session, plugins } = useWork();
  return plugins.includes("plug.agents") ?
    <AgentDirectory key={JSON.stringify([client.space, session.actor?.id])} selectedId={selectedId} onSelect={onSelect} /> : null;
}
