import { PlugError, type PlugClient } from "./api/plugClient";
import type { GraphNode } from "./api/types";
import { isUncertainError } from "./decisions";

export function isInterruptedStatusRequest(error: unknown) {
  if (error instanceof PlugError && (error.status === 401 || error.status === 403)) return false;
  return isUncertainError(error);
}

// Observe the requested fields without repeating the write or attributing it to a writer.
export async function checkSavedStatus(client: PlugClient, node: GraphNode, changes: Record<string, string>) {
  const current = await client.rpc("node.get", { node_id: node.id }).catch(() => undefined);
  if (
    current?.id !== node.id || current.node_type !== node.node_type ||
    (current.space_id !== undefined && current.space_id !== client.space) ||
    !Number.isSafeInteger(current.rev) || current.rev < node.rev || !current.fields
  ) return "unavailable";

  const edits = Object.entries(changes);
  return current.rev > node.rev &&
    edits.some(([key, value]) => node.fields[key] !== value) &&
    edits.every(([key, value]) => current.fields[key] === value)
    ? "confirmed" : "different";
}
