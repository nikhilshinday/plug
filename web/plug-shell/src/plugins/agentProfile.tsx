import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ChevronDown, Server } from "lucide-react";
import type { GraphNode } from "../api/types";
import { DiscussionTimeline } from "../components/Discussion";
import { Button } from "../components/ui/button";
import { Markdown } from "../components/ui/markdown";
import type { useDiscussion } from "../hooks/useDiscussion";
import { field, humanize, nameOf } from "../model";
import { relationshipLabel } from "../ontology/schema";
import { ontologyViewSettings } from "../shellManifest";
import { useWork } from "../workspace";
import { agentBinding } from "./agentBinding";
import { pluginQuery } from "./agents";

export function RuntimeDetails({ provider, host, id, fields, children }: {
  provider: string; host?: string; id?: string; fields: [string, string][]; children?: ReactNode;
}) {
  return <div className="grid min-w-0 gap-3 text-[13px] wrap-anywhere">
    <p className="text-muted-foreground">
      {!id ? "No runtime is bound yet." : host ? "Plug connects to this host through a bridge." :
        "Plug uses the provider on the Plug server. No separate host is specified."}
    </p>
    <dl className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-2">
      {([["Host", host || (id ? "Plug server" : "")], [provider + " agent ID", id], ...fields]).map(([label, value]) =>
        value && <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 select-text">{value}</dd>
        </div>)}
    </dl>
    {children}
  </div>;
}

export function AgentProfile({ node }: { node: GraphNode }) {
  const { graph, inspect } = useWork();
  const binding = agentBinding(graph.ontology, node.node_type);
  const labels = ontologyViewSettings(graph.ontology).relationships;
  const links = [...(graph.outgoing.get(node.id) ?? []), ...(graph.incoming.get(node.id) ?? [])].flatMap(edge => {
    const outgoing = edge.from === node.id;
    const peer = edge.to.kind === "local" && graph.byId.get(outgoing ? edge.to.value : edge.from);
    return peer && peer.id !== node.id ? [{ edge, peer, outgoing }] : [];
  });
  if (!binding) return null;
  const address = field(node, binding.id);
  const [host, id] = address.includes("/") ? address.split("/") : [undefined, address];
  const schema = graph.ontology.node_types[node.node_type]?.fields_schema.properties;
  const fields = [...binding.fields].filter(key => key !== binding.id && field(node, key))
    .map((key): [string, string] => [schema?.[key]?.title || humanize(key), field(node, key)]);
  return <div className="grid min-w-0 grid-cols-1 divide-y divide-border rounded-lg border border-border bg-card text-[13px]">
    {!!links.length && <details className="group">
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 font-medium">
        <ArrowRight className="size-4 text-muted-foreground" />Relationships ({links.length})<ChevronDown className="ml-auto size-4 group-open:rotate-180" />
      </summary>
      <ul className="grid max-h-60 min-w-0 grid-cols-1 gap-1 overflow-y-auto px-3 pb-3">
        {links.map(({ peer, outgoing, edge }) => {
          const link = <button className="min-w-0 text-left font-medium text-state-review hover:underline" onClick={() => inspect(peer)}>{nameOf(peer)}</button>;
          const self = <span title={nameOf(node)}>This {(graph.ontology.node_types[node.node_type].display_name || node.node_type).toLowerCase()}</span>;
          return <li key={[edge.from, edge.kind, peer.id].join("/")} className="flex min-h-10 flex-wrap items-center gap-x-2 wrap-anywhere">
            {outgoing ? self : link}
            <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">{relationshipLabel(edge.kind, labels)} <ArrowRight className="size-3 shrink-0" /></span>
            {outgoing ? link : self}
          </li>;
        })}
      </ul>
    </details>}
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 font-medium wrap-anywhere">
        <Server className="size-4 shrink-0 text-muted-foreground" />{humanize(binding.provider)} connection<ChevronDown className="ml-auto size-4 shrink-0 group-open:rotate-180" />
      </summary>
      <div className="px-3 pb-3"><RuntimeDetails provider={humanize(binding.provider)} host={host} id={id} fields={fields} /></div>
    </details>
  </div>;
}

type Page = { messages: { role: "user" | "assistant"; text: string }[]; before: string | null };

function SessionHistory({ node, address, provider }: { node: GraphNode; address: string; provider: string }) {
  const { client, graph } = useWork();
  const [page, setPage] = useState<Page>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const enabled = Boolean(address.includes("/") && graph.ontology.plugins?.["plug.agents"]?.conversation_when);
  async function load(before?: string | null) {
    const current = ++request.current;
    setPending(true);
    setFailed(false);
    try {
      const next = await pluginQuery<Page>(client, "plug.agents", "conversation", {
        agent_node_id: node.id, expected_address: address, before: before ?? null,
      });
      if (request.current === current) setPage(old => before && old
        ? { messages: [...next.messages, ...old.messages], before: next.before } : next);
    } catch {
      if (request.current === current) { setPage(undefined); setFailed(true); }
    } finally {
      if (request.current === current) setPending(false);
    }
  }
  useEffect(() => {
    if (enabled) void load();
    return () => { request.current++; };
  }, [enabled, client, node.id, address]);
  return <section aria-label={provider + " history"} className="min-w-0 space-y-3 px-3 py-3 text-[13px] wrap-anywhere">
    {!enabled ? <p className="text-muted-foreground">{address.includes("/")
      ? provider + " history sharing is off in this space."
      : "Session history requires a connected host and a shared session."} Plug messages are available separately.</p> : <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">Read-only · User and assistant messages</span>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => void load()}>{failed ? "Retry" : "Refresh"}</Button>
      </div>
      {failed && <p role="alert">Couldn’t read this session. Check that the host is online and has shared the conversation with you.</p>}
      {page?.before && <Button className="w-full" variant="outline" disabled={pending} onClick={() => void load(page.before)}>Load earlier messages</Button>}
      {pending && <p role="status">Waiting for {provider} history…</p>}
      {page && (page.messages.length ? <ol className="grid min-w-0 grid-cols-1 gap-4">
        {page.messages.map((m, i) => <li key={page.messages.length - i} className="grid min-w-0 grid-cols-1 gap-1">
          <strong className="text-xs font-medium text-muted-foreground">{m.role === "user" ? "User" : nameOf(node)}</strong>
          {m.role === "user" ? <p className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2">{m.text}</p> : <Markdown>{m.text}</Markdown>}
        </li>)}
      </ol> : <p>No user or assistant messages in this session.</p>)}
    </>}
  </section>;
}

export function AgentConversations({ node, discussion, details, canAttach, active }: {
  node: GraphNode; discussion: ReturnType<typeof useDiscussion>; details?: boolean; canAttach: boolean; active: boolean;
}) {
  const { graph, client, session } = useWork();
  const binding = agentBinding(graph.ontology, node.node_type);
  const address = binding && field(node, binding.id);
  const provider = binding && humanize(binding.provider);
  const [selected, setSelected] = useState("messages");
  const [openedDiscussion, setOpenedDiscussion] = useState(false);
  const current = selected === "session" && !address ? "messages" : selected;
  const tabs = [["messages", "Plug messages"], ...(address ? [["session", provider + " history"]] : []),
    ...(details ? [["discussion", "Discussion"]] : [])];
  return <div className={details ? "grid min-w-0 grid-cols-1 gap-3" : "flex min-h-0 flex-1 flex-col"}>
    {tabs.length > 1 && <div role="group" aria-label="Conversation source" className="flex border-b border-border text-[13px]">
      {tabs.map(([id, label]) => <button key={id} aria-pressed={current === id} onClick={() => {
        if (id === "discussion") setOpenedDiscussion(true);
        setSelected(id);
      }} className="min-h-11 min-w-0 flex-1 border-b-2 border-transparent px-1 font-medium text-muted-foreground wrap-anywhere hover:text-foreground aria-pressed:border-primary aria-pressed:text-foreground">{label}</button>)}
    </div>}
    <div className={current !== "messages" ? "hidden" : details ? "min-w-0" : "flex min-h-0 flex-1 flex-col"}>
      {!active && <p className="px-3 py-2 text-xs text-muted-foreground">This agent is inactive. Messages are read-only.</p>}
      <DiscussionTimeline node={node} discussion={discussion} chatRole="direct_message" canAttach={false} canComment={active} inline={details} />
    </div>
    {current === "session" && address && provider && <div className="min-h-0 overflow-y-auto">
      <SessionHistory key={JSON.stringify([client.space, session.actor?.id, session.principal_node?.id, node.id, address, provider, graph.ontology.version])}
        node={node} address={address} provider={provider} />
    </div>}
    {openedDiscussion && <div hidden={current !== "discussion"}>
      <DiscussionTimeline node={node} discussion={discussion} canAttach={canAttach} />
    </div>}
  </div>;
}
