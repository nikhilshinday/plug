import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowRight, ArrowUp, ChevronDown, History, LockKeyhole, Network, RefreshCw, Server, Sparkles } from "lucide-react";
import type { GraphNode, Ontology } from "../api/types";
import { Avatar } from "../components/Avatar";
import { ChatMessage } from "../components/ChatMessage";
import { DiscussionTimeline } from "../components/Discussion";
import { Button } from "../components/ui/button";
import { Markdown } from "../components/ui/markdown";
import type { useDiscussion } from "../hooks/useDiscussion";
import { field, flatten, humanize, nameOf, typeLabel } from "../model";
import { relationshipLabel } from "../ontology/schema";
import { ontologyViewSettings } from "../shellManifest";
import { useWork } from "../workspace";
import { agentBinding } from "./agentBinding";
import { pluginQuery } from "./agents";

/** Use the same binding fields and schema titles in the directory, profile and editor. */
export function runtimeFields(ontology: Ontology, node?: GraphNode, row?: { runtime_provider?: string; model?: string }) {
  const binding = node && agentBinding(ontology, node.node_type);
  const schema = node && flatten(ontology.node_types[node.node_type]?.fields_schema ?? {}).properties;
  const fields: [string, string][] = [];
  for (const key of binding?.fields ?? ["provider", "model"]) {
    if (key === binding?.id) continue;
    const fallback = key === "provider" ? row?.runtime_provider : key === "model" ? row?.model : undefined;
    const raw = node && Object.hasOwn(node.fields, key) ? node.fields[key] : undefined;
    const value = typeof raw === "object" && raw !== null ? JSON.stringify(raw) : String(raw ?? "") || fallback;
    if (value) fields.push([schema?.[key]?.title || humanize(key), value]);
  }
  return fields;
}

export function RuntimeDetails({ provider, host, id, fields, children }: {
  provider: string; host?: string; id?: string; fields: [string, string][]; children?: ReactNode;
}) {
  return <div className="grid min-w-0 grid-cols-1 gap-3 text-[13px] wrap-anywhere">
    <dl className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-2">
      {([["Host", host || (id ? "Plug server" : "")], ...fields]).map(([label, value], index) =>
        value && <div key={index} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 font-medium select-text">{value}</dd>
        </div>)}
      {id && <>
        <dt className="text-muted-foreground">{provider} agent ID</dt>
        <dd className="min-w-0 font-mono text-xs leading-5 text-subtle-foreground select-all">{id}</dd>
      </>}
    </dl>
    <p className="text-xs leading-5 text-muted-foreground">
      {!id ? "No runtime is bound yet." : host ? "Plug connects to this host through a bridge." :
        "Plug uses the provider on the Plug server. No separate host is specified."}
    </p>
    {children}
  </div>;
}

function AgentRelationships({ node }: { node: GraphNode }) {
  const { graph, inspect } = useWork();
  const followed = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    followed.current?.focus({ preventScroll: true });
    followed.current = null;
  }, []);
  const labels = ontologyViewSettings(graph.ontology).relationships;
  const links = [...(graph.outgoing.get(node.id) ?? []), ...(graph.incoming.get(node.id) ?? [])].flatMap(edge => {
    const outgoing = edge.from === node.id;
    const peer = edge.to.kind === "local" && graph.byId.get(outgoing ? edge.to.value : edge.from);
    return peer && peer.id !== node.id ? [{ edge, peer, outgoing }] : [];
  });
  if (!links.length) return null;
  return <details open className="group @container min-w-0 text-[13px]">
    <summary className="flex min-h-11 cursor-pointer items-center gap-2 font-semibold">
      <Network className="size-4 text-muted-foreground" />Relationships ({links.length})
      <ChevronDown className="ml-auto size-4 text-muted-foreground group-open:rotate-180" />
    </summary>
    <ul aria-label="Relationships" className="grid max-h-48 min-w-0 grid-cols-1 overflow-y-auto">
      {links.map(({ peer, outgoing, edge }) => {
        const verb = relationshipLabel(edge.kind, labels);
        const name = nameOf(peer);
        const self = <span className="flex min-w-0 items-center gap-2" title={nameOf(node)}>
          <Avatar node={node} agent decorative />
          <span className="hidden text-xs text-subtle-foreground @md:block">This {typeLabel(graph.ontology, node.node_type).toLowerCase()}</span>
        </span>;
        const link = <span className="grid min-w-0 gap-0.5">
          <span className="font-semibold text-state-review group-hover/link:underline">{name}</span>
          <span className="text-xs text-muted-foreground">{typeLabel(graph.ontology, peer.node_type)}</span>
        </span>;
        return <li key={JSON.stringify([edge.from, edge.kind, peer.id])}>
          <button type="button" aria-label={outgoing ? nameOf(node) + " " + verb + " " + name : name + " " + verb + " " + nameOf(node)}
            className={"group/link grid min-h-12 w-full items-center gap-2 rounded-md px-1 py-1.5 text-left wrap-anywhere hover:bg-accent focus-visible:-outline-offset-2 " +
              (outgoing ? "grid-cols-[auto_38%_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)_38%_auto]")}
            onClick={event => {
              followed.current = event.currentTarget;
              inspect(peer, { follow: true });
            }}>
            {outgoing ? self : link}
            <span className="flex min-w-0 items-center text-xs text-subtle-foreground">
              <span className="min-w-1 flex-1 border-t border-border-strong" />
              <span className="px-1.5 text-center">{verb}</span>
              <span className="min-w-1 flex-1 border-t border-border-strong" />
              <ArrowRight className="-ml-1 size-3.5 shrink-0" />
            </span>
            {outgoing ? link : self}
          </button>
        </li>;
      })}
    </ul>
  </details>;
}

export function AgentProfile({ node }: { node: GraphNode }) {
  const { graph } = useWork();
  const binding = agentBinding(graph.ontology, node.node_type);
  const links = <AgentRelationships node={node} />;
  if (!binding) return links;
  const address = field(node, binding.id);
  const [host, id] = address.includes("/") ? address.split("/") : [undefined, address];
  const fields = runtimeFields(graph.ontology, node);
  const provider = humanize(binding.provider);
  return <div className="grid min-w-0 grid-cols-1 gap-3 text-[13px]">
    {links}
    <details className="group min-w-0 rounded-lg border border-border bg-input">
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 font-medium wrap-anywhere">
        <Server className="size-4 shrink-0 text-muted-foreground" />
        <span className="max-w-[70%] shrink-0">{provider} connection</span>
        <span className="ml-auto min-w-0 max-w-[40%] truncate text-xs font-normal text-muted-foreground group-open:invisible">
          {host || (id ? "Plug server" : "Awaiting binding")}
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
      </summary>
      <div className="mx-3 border-t border-border py-3">
        <RuntimeDetails provider={provider} host={host} id={id} fields={fields} />
      </div>
    </details>
  </div>;
}

type Page = { messages: { role: "user" | "assistant"; text: string; presentation?: "plug_heartbeat" }[]; before: string | null };

function SessionHistory({ node, address, provider }: { node: GraphNode; address: string; provider: string }) {
  const { client, graph } = useWork();
  const [page, setPage] = useState<Page>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const transcript = useRef<HTMLDivElement>(null);
  const loadingEarlier = useRef(false);
  const [jump, setJump] = useState<"Top" | "Latest">();
  useLayoutEffect(() => {
    const el = transcript.current;
    if (!el || !page) return;
    // Open on the latest exchange. A deliberate request for older messages
    // should instead put the newly loaded beginning in reach.
    el.scrollTop = loadingEarlier.current ? 0 : el.scrollHeight;
    el.scrollIntoView({ block: "nearest" });
    const measure = () => {
      const max = el.scrollHeight - el.clientHeight;
      setJump(max <= 1 ? undefined : el.scrollTop >= max - 1 ? "Top" : "Latest");
    };
    measure();
    el.addEventListener("scroll", measure);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [page]);
  const enabled = Boolean(address.includes("/") && graph.ontology.plugins?.["plug.agents"]?.conversation_when);
  async function load(before?: string | null) {
    const current = ++request.current;
    setPending(true);
    setFailed(false);
    try {
      const next = await pluginQuery<Page>(client, "plug.agents", "conversation", {
        agent_node_id: node.id, expected_address: address, before: before ?? null,
      });
      if (request.current === current) {
        loadingEarlier.current = !!before;
        setPage(old => before && old
          ? { messages: [...next.messages, ...old.messages], before: next.before } : next);
      }
    } catch {
      if (request.current === current) { setPage(undefined); setFailed(true); }
    } finally {
      if (request.current === current) setPending(false);
    }
  }
  useEffect(() => {
    if (enabled) void load();
    return () => {
      request.current++;
      // An inactive detail panel keeps drafts, never a shared transcript.
      setPage(undefined);
    };
  }, [enabled, client, node.id, address]);
  const count = page?.messages.length;
  return <section aria-label={provider + " history"} className="flex min-h-0 min-w-0 flex-1 flex-col px-4 text-sm wrap-anywhere">
    {!enabled ? <div className="mx-auto grid max-w-sm justify-items-center gap-2 py-8 text-center">
      <LockKeyhole className="size-5 text-muted-foreground" />
      <p className="font-medium">{address.includes("/")
        ? provider + " history sharing is off in this space."
        : "Session history requires a connected host and a shared session."}</p>
      <p className="text-[13px] leading-5 text-muted-foreground">{address.includes("/")
        ? "A space administrator can enable history. The host must also share this session with you."
        : "This agent runs on the Plug server. Choose Plug messages for its direct messages."}</p>
    </div> : <>
      <div className="mb-3 flex min-h-12 shrink-0 items-center gap-1 text-xs text-muted-foreground">
        <span className="mr-auto flex items-center gap-1.5" aria-live="polite" title="User and assistant messages only">
          <LockKeyhole className="size-3.5 shrink-0" />
          Read-only{count !== undefined && " · " + (page?.before ? "Last " + count : count + (count === 1 ? " message" : " messages"))}
        </span>
        {page && jump && <Button size="sm" className="min-h-11 px-2 text-xs" variant="ghost"
          onClick={() => {
            const el = transcript.current;
            if (el) {
              el.scrollTop = jump === "Top" ? 0 : el.scrollHeight;
              el.scrollIntoView({ block: "nearest" });
            }
          }}>
          {jump === "Top" ? <ArrowUp className="size-3.5" /> : <ArrowDown className="size-3.5" />}{jump}
        </Button>}
        <Button size="sm" className="-mr-2 min-h-11 text-xs" variant="ghost" disabled={pending} onClick={() => void load()}>
          <RefreshCw className="size-3.5" />{failed ? "Retry" : "Refresh"}
        </Button>
      </div>
      {failed && <p role="alert" className="text-subtle-foreground">Couldn’t read this session. Check that the host is online and has shared the conversation with you.</p>}
      {pending && <p role="status" className="mb-3 text-muted-foreground">Waiting for {provider} history…</p>}
      {page && <div ref={transcript} role="group" aria-label="Session transcript" tabIndex={jump ? 0 : undefined}
        className="min-h-0 overflow-y-auto pb-5 focus-visible:-outline-offset-2">
        {page.before && <Button className="mb-4 min-h-11 w-full focus-visible:-outline-offset-2" variant="outline" disabled={pending} onClick={() => void load(page.before)}>
          <History />Load earlier messages
        </Button>}
        {page.messages.length ? <ol aria-label="User and assistant messages" className="grid min-w-0 grid-cols-1 gap-5">
          {page.messages.map((m, i) => {
            const user = m.role === "user";
            const key = page.messages.length - i;
            if (user && m.presentation === "plug_heartbeat") return <li key={key}>
              <details className="group">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-1 text-[13px] hover:bg-accent desk:min-h-8 [&::-webkit-details-marker]:hidden">
                  <Sparkles className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="shrink-0 font-medium">Plug heartbeat</span>
                  <span className="truncate text-muted-foreground">{m.text.split(/\r?\n/, 1)[0]}</span>
                  <ChevronDown aria-hidden className="size-3.5 shrink-0 -rotate-90 text-muted-foreground group-open:rotate-0" />
                </summary>
                <p className="ml-3 border-l border-border py-1 pl-3 text-[13px] leading-5 wrap-anywhere whitespace-pre-wrap">{m.text}</p>
              </details>
            </li>;
            return <ChatMessage key={key} author={user ? "User" : nameOf(node)}
              portrait={!user && <Avatar node={node} agent decorative />} alignEnd={user}>
              {user ? <p className="whitespace-pre-wrap">{m.text}</p> : <Markdown>{m.text}</Markdown>}
            </ChatMessage>;
          })}
        </ol> : <p className="text-muted-foreground">No user or assistant messages in this session.</p>}
      </div>}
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
  return <div className={details ? "@container grid min-w-0 grid-cols-1 gap-3" : "@container flex min-h-0 flex-1 flex-col"}>
    {tabs.length > 1 && <div role="group" aria-label="Conversation source" className="flex border-b border-border text-[13px] @max-xs:text-xs">
      {tabs.map(([id, label]) => <button key={id} aria-pressed={current === id} onClick={() => {
        if (id === "discussion") setOpenedDiscussion(true);
        setSelected(id);
      }} className="min-h-11 min-w-0 flex-auto border-b-2 border-transparent px-1 font-medium text-subtle-foreground wrap-anywhere hover:bg-accent hover:text-foreground aria-pressed:border-ring aria-pressed:text-foreground">{label}</button>)}
    </div>}
    <div className={current !== "messages" ? "hidden" : details ? "min-w-0" : "flex min-h-0 flex-1 flex-col"}>
      {!active && <p className="px-4 py-3 text-[13px] text-subtle-foreground">This agent is inactive. Messages are read-only.</p>}
      <DiscussionTimeline node={node} discussion={discussion} chatRole="direct_message" canAttach={false} canComment={active} inline={details} />
    </div>
    {current === "session" && address && provider && <div className={details ? "flex max-h-[60dvh] min-w-0 flex-col [&>section]:px-0" : "flex min-h-0 flex-1 flex-col"}>
      <SessionHistory key={JSON.stringify([client.space, session.actor?.id, session.principal_node?.id, node.id, address, provider, graph.ontology.version])}
        node={node} address={address} provider={provider} />
    </div>}
    {openedDiscussion && <div hidden={current !== "discussion"}>
      <DiscussionTimeline node={node} discussion={discussion} hideHeading canAttach={canAttach} />
    </div>}
  </div>;
}
