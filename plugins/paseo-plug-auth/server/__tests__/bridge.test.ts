import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { settingsSchema } from "../../shared/settings";
import { Bridge } from "../bridge";
import { LocalPaseo, type Runtime } from "../localPaseo";
import { AgentStore, type AgentRecord } from "../state";

const notice = {
  delivery_id: "01J00000000000000000000004", space_id: "demo-space", rule_label: "Task activity",
  subscription_id: "my-rule", anchor: "proj-1", node_ids: ["task-2"],
  reply: { node_id: "thread-1", target: "thread" }, instruction: "Reply in Plug.",
  body: "sensitive extra fields", agent_id: "other",
};
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bridge-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = new AgentStore(root);
  const config = settingsSchema.parse({
    enabled: true, plugServerUrl: "https://example.invalid", spaceId: notice.space_id,
    provisionerTokenFile: join(root, "absent"), defaultHumanSponsorNodeId: "human-1",
  });
  const record: AgentRecord = {
    paseoAgentId: "exact", agentNodeId: "agent-1", runtimeHostId: "forge", phase: "active",
    delegatedBy: { kind: "human", nodeId: "human-1" }, projectId: null, role: "worker",
    mintedAtMs: Date.now(), expiresAtMs: Date.now() + 60000, tokenPrefix: "agent",
    plugServerUrl: config.plugServerUrl, spaceId: config.spaceId, provisionerTokenFile: config.provisionerTokenFile,
  };
  await store.save(record);
  await store.saveToken("exact", "agent.fixture");
  const sent: string[][] = [];
  const runtime: Runtime = {
    hostId: async () => "forge",
    agents: async () => new Map([["exact", "working"]]),
    queue: async (...args) => { sent.push(args); },
  };
  const bridge = new Bridge(store, async () => config, runtime);
  return { bridge, config, runtime, record, sent, store };
}

test("a dropped receipt retries only the receipt, always with the current agent credential", async t => {
  const { bridge, sent, store } = await setup(t);
  const calls: { url: string; agent: boolean; body: any }[] = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const expected = calls.length < 2 ? "agent.fixture" : "agent.rotated";
    calls.push({ url, agent: new Headers(init.headers).get("authorization") === "Bearer " + expected,
      body: JSON.parse(init.body as string) });
    if (calls.length === 2) throw new Error("lost reply");
    return Response.json({ delivery: calls.length === 1 ? notice : null });
  });
  await bridge.tick();
  await store.saveToken("exact", "agent.rotated");
  await bridge.tick();
  assert.deepEqual(calls.map(c => c.body.queued), [undefined, notice.delivery_id, notice.delivery_id]);
  assert.ok(calls.every(c => c.agent && c.url === "https://example.invalid/v1/spaces/demo-space/plugins/plug.subscriptions/bridge/poll"));
  assert.deepEqual(calls[0].body.target, { provider: "paseo", host_id: "forge", runtime_agent_id: "exact" });
  assert.equal(calls[0].body.session, calls[2].body.session);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].slice(0, 2), ["forge", "exact"]);
  assert.match(sent[0][2], /Reference: task-2/);
  assert.match(sent[0][2], /Reply in Plug \(thread\): thread-1/);
  assert.doesNotMatch(sent[0][2], /sensitive|fixture|other/);
});

test("do not poll disabled, legacy, foreign, stale, expired, unbound or misconfigured routes", async t => {
  const { bridge, config, record, store, runtime, sent } = await setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ delivery: notice }));
  config.enabled = false;
  await bridge.tick();
  config.enabled = true;
  for (const changes of [
    { phase: "revoking" as const }, { runtimeHostId: undefined }, { runtimeHostId: "laptop" },
    { expiresAtMs: 1 }, { spaceId: "another" }, { plugServerUrl: "https://elsewhere.invalid" },
  ]) {
    await store.save({ ...record, ...changes });
    await bridge.tick();
  }
  await store.save(record);
  runtime.agents = async () => new Map([["exact-suffix", "idle"]]);
  await bridge.tick();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(sent.length, 0);
});

test("a close during poll or an incorrect space prevents a local enqueue", async t => {
  const { bridge, store, sent } = await setup(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) return Response.json({ delivery: { ...notice, space_id: "different" } });
    await store.removeRecord("exact");
    return Response.json({ delivery: notice });
  });
  await bridge.tick();
  await bridge.tick();
  assert.equal(calls, 2);
  assert.equal(sent.length, 0);
});

test("the local CLI uses only the exact home and ID, queue mode and a private temporary prompt", async t => {
  const home = await mkdtemp(join(tmpdir(), "bridge-cli-"));
  const path = process.env.PATH;
  t.after(async () => { process.env.PATH = path; await rm(home, { force: true, recursive: true }); });
  // Only a disposable CLI is visible in this test.
  await writeFile(join(home, "paseo"), `#!/bin/sh
set -eu
test "$1" = --home && test "$2" = "$PASEO_HOME" || exit 1
shift 2
case "$1" in
  daemon) echo '{"serverId":"forge","localDaemon":"running","connectedDaemon":"reachable","home":"'$PASEO_HOME'"}' ;;
  --json) echo '[{"id":"exact","status":"running"},{"id":"closed","status":"closed"},{"id":"archive","status":"idle","archivedAt":"now"}]' ;;
  send)
    test "$*" = "send --no-wait --behavior queue --json exact --prompt-file $8" || exit 1
    test "$(/usr/bin/stat -c %a "$8")" = 600 || exit 1
    /bin/cat "$8" > "$PASEO_HOME/message"
    echo "$8" > "$PASEO_HOME/path" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.PATH = home;
  const local = new LocalPaseo(home);
  for (const id of ["ex", "closed", "archive", "--option"]) await assert.rejects(local.queue("forge", id, "skip"));
  await assert.rejects(local.queue("laptop", "exact", "skip"));
  await local.queue("forge", "exact", "a reference");
  assert.equal(await readFile(join(home, "message"), "utf8"), "a reference");
  const prompt = (await readFile(join(home, "path"), "utf8")).trim();
  await assert.rejects(readFile(prompt), { code: "ENOENT" });
});
