import { Avatar } from "../components/Avatar";
import { PrincipalPicker } from "../components/PrincipalPicker";
import { useEffect, useRef, useState } from "react";
import { PlugError, type PlugClient } from "../api/plugClient";
import type { Fields, GraphNode } from "../api/types";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { NativeSelect } from "../components/ui/input";
import { humanize, nameOf, projectManager } from "../model";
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
  const [result, setResult] = useState<{ client: PlugClient; key: string; data?: T; error?: string }>();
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
        if (active) setResult({ client, key: scope, data });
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

export function usePluginQuery<T>(plugin: string, name: string, params: Fields = {}, enabled = true, refreshKey = 0) {
  const { client, plugins } = useWork();
  const key = enabled && plugins.includes(plugin) ? JSON.stringify([plugin, name, params]) : undefined;
  return useRefreshingQuery(key, () => pluginQuery<T>(client, plugin, name, params), refreshKey, 30000);
}

export function useAgentProviders(enabled = true) {
  return usePluginQuery<{ providers: AgentProvider[] }>("plug.agents", "providers", {}, enabled)?.data?.providers ?? [];
}

export function AgentPresenceDot({ presence }: { presence?: string }) {
  const color = presence === "idle" ? "bg-success" : presence === "working" ? "bg-info" : "bg-muted-foreground";
  return <span aria-label={presenceLabel(presence)} className={"inline-block size-2 rounded-full " + color} />;
}
function presenceLabel(status?: string) {
  return status === "idle" ? "Ready" : status === "working" ? "Busy" : humanize(status || "unknown");
}

export function ChannelContractBar({
  agent,
  provider,
  presence,
}: {
  agent?: string;
  provider?: string;
  presence?: string;
}) {
  return (
    <div className="grid gap-1 break-words text-xs text-muted-foreground" role="status">
      <p>
        {agent && provider
          ? `Replies appear here in Plug · Wakes ${agent} via ${provider}`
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

export function useDiscussionChannel(target: GraphNode, managerChat: boolean, mentions: string[] = []) {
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
  const manager = managerChat ? projectManager(graph, target)?.agent : undefined;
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
  const defaultRecipient = mentions.length ? graph.byId.get(mentions[0]) : manager;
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
  const via = presence?.host_id && provider ? provider.display_name + " on " + presence.host_id : provider?.display_name;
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
  const panel = (managerChat || enabled || mentions.length > 0 || blocked) && (
    <div className="grid min-w-0 grid-cols-1 gap-1.5">
      {showPicker && (
        <div className="flex items-center gap-1.5">
          <PrincipalPicker accessory={provider && selected ? <AgentPresenceDot presence={presence?.presence} /> : undefined} label="Message target" className="shrink text-xs" value={value}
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
          {recipient} is offline on {presence.host_id}. Plug will keep your message here.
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
      ) : !managerChat && enabled && providers.length > 0 && value !== "plug-only" ? (
        <p className="text-xs text-muted-foreground">Replies appear here in Plug · Space rules determine delivery</p>
      ) : (
        <ChannelContractBar agent={recipient} provider={via} presence={presence?.presence} />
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
