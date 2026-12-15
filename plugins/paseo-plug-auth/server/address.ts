import { z } from "zod";

// Shared with plug-capability-api. "/" is never part of either component.
export const runtimeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

export function address(agent: string, host?: string) {
  runtimeId.parse(agent);
  if (host === undefined) return agent; // Existing local-only broker record.
  const value = runtimeId.parse(host) + "/" + agent;
  if (value.length + "paseo:".length > 256) throw new Error("Paseo address exceeds Plug actor ID limit.");
  return value;
}
