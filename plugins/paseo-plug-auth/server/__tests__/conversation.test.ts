import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { settingsSchema } from "../../shared/settings";
import { conversationPage, serveConversation, sharesFor } from "../conversation";
import { LifecycleBridge } from "../lifecycle";
import { PlugBroker } from "../plugBroker";
import { disposablePaseo } from "./paseoCli";

test("reads every text turn in order across pages and refuses a rewritten prefix or CLI prefix match", () => {
  const items = Array.from({ length: 201 }, (_, i) => ({ type: "assistant_message", text: String(i) }));
  const read = (before: string | null) => conversationPage(JSON.stringify({ agentId: "made", items }), "made", before);
  const newest = read(null);
  const middle = read(newest.before);
  const first = read(middle.before);
  assert.equal(first.before, null);
  assert.deepEqual([...first.messages, ...middle.messages, ...newest.messages].map(m => m.text), items.map(m => m.text));
  items[0].text = "changed";
  assert.throws(() => read(newest.before));
  assert.throws(() => conversationPage(JSON.stringify({ agentId: "made", items }), "mad", null));
});

test("shares only selected user and assistant text for this host, reader, space and session", async t => {
  const cli = await (await disposablePaseo(t))("north", "made");
  const config = settingsSchema.parse({ enabled: true, defaultHumanSponsorNodeId: "person",
    provisionerTokenFile: join(cli.home, "admin"), hostTokenFile: join(cli.home, "host") });
  assert.deepEqual(sharesFor(config, "north"), []);
  config.conversationShares.push({ server: config.plugServerUrl, space: config.spaceId, host: "north",
    session: "made", reader: "person", agent: "agent" });
  assert.deepEqual(sharesFor(config, "south"), []);
  assert.deepEqual(sharesFor({ ...config, spaceId: "other" }, "north"), []);
  assert.deepEqual(sharesFor({ ...config, plugServerUrl: "https://other.example" }, "north"), []);
  await writeFile(config.hostTokenFile, "host.fixture", { mode: 0o600 });
  await writeFile(join(cli.home, "history"), JSON.stringify({ agentId: "made", items: [
    { type: "user_message", text: "Hello", private: "omit" },
    { type: "reasoning", text: "omit" }, { type: "tool_call", text: "omit" },
    { type: "assistant_message", text: "Welcome" },
  ] }));
  const read = async () => config;
  const broker = new PlugBroker(join(cli.home, "private"), read, () => cli.runtime.hostId());
  const bridge = new LifecycleBridge(cli.runtime, broker, read);
  const [share] = sharesFor(config, "north");
  const request = { request_id: "01J00000000000000000000004", before: null, share };
  const logs = t.mock.method(cli.runtime, "conversation");
  let sent = 0;
  t.mock.method(globalThis, "fetch", async (url: string, req: RequestInit) => {
    const body = JSON.parse(req.body as string);
    if (url.endsWith("capabilities")) {
      assert.deepEqual(body.conversation_shares, [share]);
      return Response.json({ registered: true, conversation: request });
    }
    assert.ok(url.endsWith("/conversation"));
    assert.deepEqual(body.page, { messages: [{ role: "user", text: "Hello" },
      { role: "assistant", text: "Welcome" }], before: null });
    sent++;
    return Response.json({ received: true });
  });
  await bridge.tick(config, "north", "session", () => false);
  assert.equal(sent, 1);
  for (const change of [{ reader_node_id: "other" }, { agent_node_id: "other" }, { runtime_agent_id: "other" }]) {
    await serveConversation({ ...request, share: { ...share, ...change } }, config, "north", "session",
      cli.runtime, async () => true, async () => assert.fail());
  }
  assert.equal(logs.mock.callCount(), 1);
  let checks = 0;
  await serveConversation(request, config, "north", "session", cli.runtime, async () => ++checks === 1, async () => assert.fail());
  assert.equal(checks, 2);
  assert.equal(await cli.actions(), "");
});
