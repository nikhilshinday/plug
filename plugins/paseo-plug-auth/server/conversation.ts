import { z } from "zod";
import { nodeId, ulid, type Settings } from "../shared/settings";
import { runtimeId } from "./address";
import type { LocalPaseo } from "./localPaseo";
import { plugHeartbeat } from "../shared/heartbeat";
import { hash } from "./state";

const share = z.strictObject({ runtime_agent_id: runtimeId, agent_node_id: nodeId, reader_node_id: nodeId });
const request = z.strictObject({
  request_id: ulid, share, before: z.string().regex(/^\d+\.[a-f0-9]{64}$/).nullable(),
});

export function sharesFor(config: Settings, host: string) {
  return config.conversationShares.filter(s => s.server === config.plugServerUrl && s.space === config.spaceId && s.host === host)
    .map(({ agent, reader, session }) => ({ agent_node_id: agent, reader_node_id: reader, runtime_agent_id: session }));
}

// Only the two text roles may cross the bridge. Even the CLI's text filter
// includes reasoning. Never forward a timeline item, metadata or CLI error.
export function conversationPage(output: string, id: string, before: string | null) {
  const { items } = z.object({
    agentId: z.literal(id), items: z.array(z.object({
      type: z.string(), text: z.string().optional(), images: z.array(z.unknown()).optional(),
    })),
  }).parse(JSON.parse(output));
  const messages = items.flatMap(item => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    if (item.text === undefined) throw new Error("Unexpected message format.");
    return [{ role: item.type === "user_message" ? "user" : "assistant", text: item.text,
      ...(plugHeartbeat(item) && { presentation: "plug_heartbeat" }) }];
  });
  const cursor = (n: number) => n + "." + hash(JSON.stringify(messages.slice(0, n)));
  const end = before ? Number(before.split(".")[0]) : messages.length;
  if (before && (!end || end > messages.length || cursor(end) !== before)) throw new Error("History changed.");
  let start = end;
  let bytes = 0;
  while (start > 0 && end - start < 100) {
    bytes += Buffer.byteLength(JSON.stringify(messages[start - 1])) + 1;
    if (bytes > 480 * 1024) break;
    start--;
  }
  if (end && start === end) throw new Error("Message exceeds page size.");
  return { messages: messages.slice(start, end), before: start ? cursor(start) : null };
}

export async function serveConversation(
  raw: unknown, config: Settings, host: string, session: string, runtime: LocalPaseo,
  current: () => Promise<boolean>, post: (path: string, body: object) => Promise<unknown>,
) {
  const parsed = request.safeParse(raw);
  if (!parsed.success) return;
  const { request_id, share: s, before } = parsed.data;
  const grant = sharesFor(config, host).find(g => g.agent_node_id === s.agent_node_id &&
    g.reader_node_id === s.reader_node_id && g.runtime_agent_id === s.runtime_agent_id);
  if (!grant || !await current()) return;
  let page = null;
  try {
    page = conversationPage(await runtime.conversation(grant.runtime_agent_id), grant.runtime_agent_id, before);
  } catch { /* The requester gets only a generic failure. */ }
  if (await current()) await post("conversation", { host_id: host, provider: "paseo", session, request_id, page });
}
