import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const role = z.enum(["coordinator", "worker", "reviewer", "observer"]);
export type Role = z.infer<typeof role>;
export const nodeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
export const serverUrl = z.url({ protocol: /^https?$/ }).refine(value => {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}, "Use HTTPS or a loopback HTTP URL without credentials, query, or fragment.");
export const spaceId = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/);
export const workspaceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
export const providerId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);
export const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/);
export const settingsSchema = z.object({
  enabled: z.boolean().default(false),
  plugServerUrl: serverUrl.default("http://127.0.0.1:7789"),
  spaceId: spaceId.default("buildbetter-eng"),
  provisionerTokenFile: z.union([z.string().startsWith("/"), z.literal("")]).default(""),
  defaultHumanSponsorNodeId: z.union([nodeId, z.literal("")]).default(""),
  hostTokenFile: z.union([z.string().startsWith("/"), z.literal("")]).default(""),
  allowedWorkspaces: z.array(workspaceId).default([]),
  allowedProviders: z.array(providerId).default([]),
  allowedModels: z.array(modelId).default([]),
  allowedRoles: z.array(role).default([]),
  conversationShares: z.array(z.strictObject({
    server: serverUrl, space: spaceId, host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    agent: nodeId, reader: nodeId, session: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  })).max(256).default([]),
  allowSpawn: z.boolean().default(false),
  allowStop: z.boolean().default(false),
  allowArchive: z.boolean().default(false),
  defaultAgentRole: role.default("worker"),
  tokenTtlHours: z.number().positive().refine(hours =>
    Number.isSafeInteger(Math.ceil(hours * 3_600_000) + Date.now())
  ).default(12),
}).refine(values => !values.enabled ||
  (values.defaultHumanSponsorNodeId !== "" && values.provisionerTokenFile.trim() !== ""),
  "Set the sponsor node ID and provisioner token file before enabling the broker.")
  .refine(v => !(v.allowSpawn || v.allowStop || v.allowArchive || v.conversationShares.length) ||
    (v.hostTokenFile !== "" && v.hostTokenFile !== v.provisionerTokenFile),
    "Use a separate host key file for management or conversation sharing.");
export type Settings = z.infer<typeof settingsSchema>;
export const brokerSettings = defineSettings({
  id: "broker", scope: "host", version: 1, schema: settingsSchema,
});
