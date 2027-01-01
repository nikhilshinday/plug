import { ChevronDown, LoaderCircle } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { PlugError, type PlugClient } from "../api/plugClient";
import type { GraphNode, Spec } from "../api/types";
import { checkSavedStatus, isInterruptedStatusRequest } from "../status";
import { cn } from "../lib/utils";
import { field, humanize, nameOf, transitions } from "../model";
import { useWork } from "../workspace";
import { StateBadge, StatusIcon } from "./UI";
import { Button } from "./ui/button";

const pendingTransitions = new WeakMap<PlugClient, Set<string>>();
const transitionListeners = new WeakMap<PlugClient, Set<() => void>>();

function isTransitionPending(client: PlugClient, nodeId: string) {
  return pendingTransitions.get(client)?.has(nodeId) ?? false;
}

function setTransitionPending(client: PlugClient, nodeId: string, active: boolean) {
  let nodes = pendingTransitions.get(client);
  if (!nodes) pendingTransitions.set(client, (nodes = new Set()));
  if (active) nodes.add(nodeId);
  else nodes.delete(nodeId);
  transitionListeners.get(client)?.forEach(fn => fn());
}

function useTransitionPending(client: PlugClient, nodeId: string) {
  return useSyncExternalStore(
    cb => {
      let listeners = transitionListeners.get(client);
      if (!listeners) transitionListeners.set(client, (listeners = new Set()));
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    () => isTransitionPending(client, nodeId),
  );
}

function isPermissionDenial(error: unknown) {
  if (!(error instanceof PlugError)) return false;
  const code = (error.data as { code?: string } | undefined)?.code;
  return error.status === 401 || error.status === 403 || error.code === "forbidden" || code === "forbidden";
}

export function useTransition(spec?: Spec) {
  const { client, graph, refresh, run, session } = useWork();
  const options = (node: GraphNode) => {
    const limits = session.actor?.caveats;
    const permitted = limits?.allowed_actions;
    if (
      !session.actor ||
      (permitted && (!permitted.includes("plugin_command") || !permitted.includes("patch_node"))) ||
      (limits?.allowed_targets && !limits.allowed_targets.includes(node.id)) ||
      (limits?.expires_at_ms != null && limits.expires_at_ms <= Date.now())
    ) return [];
    const actions = spec?.node_type === node.node_type ? spec.actions : undefined;
    return transitions(graph.ontology.node_types[node.node_type], field(node, "state"))
      .filter(t => !actions?.length || actions.includes(t.action));
  };
  const move = async (node: GraphNode, to: string, action?: string) => {
    if (isTransitionPending(client, node.id)) return undefined;
    setTransitionPending(client, node.id, true);
    let failure = "Could not change state. Check the current state and try again.";
    try {
      const ok = await run(async () => {
        const matches = options(node).filter(t => t.to === to && (!action || action === t.action));
        if (!matches.length)
          throw new Error(
            "No transition from " + humanize(field(node, "state")) + " to " + humanize(to),
          );
        if (matches.length > 1) throw new Error("Choose a specific action from the state menu.");
        const [t] = matches;
        try {
          await client.command("std.state_machine", "transition", {
            node_id: node.id,
            action: t.action,
            to_state: to,
            ...(t.machine && { machine: t.machine }),
          });
        } catch (error) {
          if (!isInterruptedStatusRequest(error)) throw error;
          if (await checkSavedStatus(client, node, { state: to }) === "confirmed") return;

          refresh?.();
          failure = "Could not confirm the change. Refresh before trying again.";
          throw new Error(nameOf(node) + " — " + failure);
        }
      });
      return ok ? undefined : failure;
    } finally {
      setTransitionPending(client, node.id, false);
    }
  };
  return { options, move };
}

// Check detail and guarded transitions without querying each unguarded board card.
function useAvailableActions(node: GraphNode, inspect: boolean) {
  const { client, headRev } = useWork();
  const [checked, setChecked] = useState<{ client: PlugClient; id: string; rev: number; actions: Set<string> | null }>();
  const available = checked?.client === client && checked.id === node.id && checked.rev === node.rev
    ? checked.actions : undefined;
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!inspect) return;
    let active = true;
    // Keep the menu open while rechecking guards on unrelated graph updates.
    const update = (actions: Set<string> | null) => {
      if (active) setChecked({ client, id: node.id, rev: node.rev, actions });
    };
    void client.rpc("node.actions", { node_id: node.id }).then(({ actions }) => {
      update(new Set(actions
        .filter(a => a.plugin_id === "std.state_machine" && a.available === true)
        .map(a => String(a.action))));
    }).catch((error: unknown) => update(isPermissionDenial(error) ? new Set() : null));
    return () => { active = false; };
  }, [client, inspect, node.id, node.rev, headRev, attempt]);
  return { available, retry: () => retry(n => n + 1) };
}

interface StateSelectProps {
  node: GraphNode;
  spec?: Spec;
  compact?: boolean;
  detail?: boolean;
}

export function StateSelect({ node, spec, compact, detail }: StateSelectProps) {
  const { client } = useWork();
  const { options, move } = useTransition(spec);
  const busy = useTransitionPending(client, node.id);
  const [failure, setFailure] = useState<{ client: PlugClient; id: string; rev: number; message: string }>();
  const state = field(node, "state");
  const choices = options(node);
  const inspect = !client.demo && choices.length > 0 && (!!detail || choices.some(t => t.guards?.length));
  const { available, retry } = useAvailableActions(node, inspect);
  const allowed = choices.filter(t => !inspect || available?.has(t.action));

  if (!allowed.length) return (
    <>
      {compact ? <span className="inline-flex w-11 shrink-0 justify-center desk:w-9"><StatusIcon state={state} /></span>
        : <StateBadge state={state} className={cn("text-[13px]", !detail && "px-2")} />}
      {inspect && available === null && (
        <Button variant="ghost" size="xs" onClick={retry}>Retry loading states</Button>
      )}
    </>
  );

  return (
    <>
      <label
        className={cn(
          "relative inline-flex h-11 max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap desk:h-8 rounded-md border border-transparent px-1.5 text-[13px] text-subtle-foreground transition-colors hover:border-border hover:bg-accent focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30",
          compact && "w-11 shrink-0 justify-center gap-0.5 px-0 desk:w-9",
          detail && "border-border bg-input px-2.5 font-medium",
        )}
        title={"Change state · " + humanize(state)}
      >
        {busy ? <LoaderCircle aria-label="Updating state" className="size-3.5 animate-spin" /> : <StatusIcon state={state} />}
        {!compact && <span className="truncate">{humanize(state) || "No state"}</span>}
        <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground", compact && "size-3")} />
        <select
          aria-label={"State for " + nameOf(node)}
          value={state}
          disabled={busy}
          onClick={e => e.stopPropagation()}
          onChange={async e => {
            const choice = allowed[e.currentTarget.selectedIndex - 1];
            if (busy || !choice) return;
            setFailure(undefined);
            const message = await move(node, choice.to, choice.action);
            if (message) setFailure({ client, id: node.id, rev: node.rev, message });
          }}
          className="absolute -inset-px cursor-pointer appearance-none text-base opacity-0 disabled:cursor-default"
        >
          <option value={state}>{humanize(state) || "No state"}</option>
          {allowed.map(t => (
            <option key={JSON.stringify([t.action, t.to])} value={t.to}>
              {humanize(t.to)}
              {allowed.some(other => other !== t && other.to === t.to) && " · " + humanize(t.action)}
            </option>
          ))}
        </select>
      </label>
      {detail && failure?.client === client && failure.id === node.id && failure.rev === node.rev && (
        <span role="alert" className="basis-full text-sm text-destructive">
          {failure.message}
        </span>
      )}
    </>
  );
}
