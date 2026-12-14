// Run with npm run test:bridge after building plugd. Uses real HTTP, SQLite,
// the BuildBetter ontology and broker keys. Only disposable CLI executables receive messages.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { settingsSchema } from "../../shared/settings";
import { Bridge } from "../bridge";
import { PlugBroker } from "../plugBroker";
import { AgentStore } from "../state";
import { disposablePaseo } from "./paseoCli";

test("only the addressed host queues a discussion and confirms after restart with a broken agent listing",
  { timeout: 30000 }, t => checkHandoff(t, "restart"));
test("a mismatched CLI result stays indeterminate in Plug with no second send",
  { timeout: 30000 }, t => checkHandoff(t, "mismatch"));
test("disabling during agent discovery keeps the delivery pending until the bridge resumes",
  { timeout: 30000 }, t => checkHandoff(t, "disabled"));
test("a daemon switch during discovery leaves the notification available to the original host",
  { timeout: 30000 }, t => checkHandoff(t, "hostSwitch"));

test("disabling after claim prevents the local send and never confirms or retries it",
  { timeout: 30000 }, t => checkHandoff(t, "disabledAfterClaim"));

test("disabling after acceptance defers confirmation until restart without a second send",
  { timeout: 30000 }, t => checkHandoff(t, "disabledAfterAcceptance"));

test("disk recovery before restart preserves an accepted handoff during a network outage",
  { timeout: 30000 }, t => checkHandoff(t, "diskRecovery"));

test("a host switch after acceptance defers confirmation until the original host returns",
  { timeout: 30000 }, t => checkHandoff(t, "hostSwitchAfterAcceptance"));

type Scenario = "restart" | "diskRecovery" | "mismatch" | "disabled" | "hostSwitch" | "hostSwitchAfterAcceptance" | "disabledAfterClaim" | "disabledAfterAcceptance";
async function checkHandoff(t: TestContext, scenario: Scenario) {
  const root = await mkdtemp(join(tmpdir(), "plug-bridge-test-"));
  const key = join(root, "admin");
  const spaceId = "bridge-test";
  const server = spawn(resolve(process.env.PLUGD_TEST_BIN ?? "../../target/debug/plugd"), [
    "--listen", "127.0.0.1:0", "--sqlite", join(root, "db"),
    "--bootstrap-space", spaceId, "--bootstrap-ontology", resolve("../../ontologies/buildbetter-v2.json"),
    "--bootstrap-admin-token-file", key, "--no-paseo", "--no-skills", "--no-editorial-guard",
  ], { cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => {
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
    await rm(root, { recursive: true, force: true });
  });
  const plugServerUrl = await new Promise<string>((ready, fail) => {
    server.once("error", fail);
    server.once("exit", () => fail(new Error("plugd bootstrap failed")));
    server.stderr.on("data", data => {
      const listen = /listening on (127\.0\.0\.1:\d+)/.exec(data.toString());
      if (listen) ready("http://" + listen[1]);
    });
  });
  const admin = (await readFile(key, "utf8")).trim();
  async function rpc(method: string, params: object, token = admin) {
    const res = await fetch(plugServerUrl + "/v1/spaces/" + spaceId + "/rpc", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Plug-RPC": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const data = await res.json();
    if (data.error || !res.ok) throw new Error(method + " failed " + (data.error?.code ?? res.status));
    return data.result;
  }
  const seed = await rpc("tx.apply", { changeset: { ops: [
    { op: "create_node", node_type: "human", fields: { name: "Operator", handle: "operator", role: "admin", active: true } },
    { op: "create_node", node_type: "project", fields: { name: "Bridge test", archived: false } },
  ] } });
  const [human, projectId] = seed.results.map((row: { node_id: string }) => row.node_id);
  const config = settingsSchema.parse({ enabled: true, plugServerUrl, spaceId, provisionerTokenFile: key,
    defaultHumanSponsorNodeId: human });
  const makeHost = await disposablePaseo(t);
  async function provision(host: string) {
    const cli = await makeHost(host, "same-agent");
    const broker = new PlugBroker(join(root, host), async () => config, () => cli.runtime.hostId());
    const input = { paseoAgentId: "same-agent", name: "Manager", projectId, role: "coordinator" as const };
    const principal = await broker.provisionAgentPrincipal(input);
    assert.ok(principal);
    assert.equal((await broker.provisionAgentPrincipal(input))?.agentNodeId, principal.agentNodeId);
    const restart = () => new Bridge(new AgentStore(join(root, host)), async () => config, cli.runtime);
    return { principal, bridge: restart(), restart, broker, cli };
  }
  const forge = await provision("forge");
  const laptop = await provision("laptop");
  assert.notEqual(forge.principal.agentNodeId, laptop.principal.agentNodeId);
  await rpc("tx.apply", { changeset: { ops: [
    { op: "link_edge", kind: "agent_manager", from: projectId, to: { kind: "local", value: forge.principal.agentNodeId } },
  ] } });
  const writer = await rpc("auth.api_key.mint", { actor_id: "human:operator", principal_node_id: human });
  const opened = await rpc("plugin.command", { plugin_id: "std.threads", name: "thread.open",
    params: { target_id: projectId, anchor: { role: "manager_chat" }, initial_body: "private body" } }, writer.token);
  const thread = opened.results[0].node_id;
  const audit = async () => (await rpc("plugin.query", { plugin_id: "plug.subscriptions", name: "deliveries",
    params: { thread_id: thread } }, writer.token)).deliveries[0];
  for (let i = 0; i < 65 && (await audit())?.reason !== "bridge_pending"; i++) await sleep(200);
  assert.equal((await audit())?.reason, "bridge_pending");
  await laptop.bridge.tick();
  assert.deepEqual(await laptop.cli.sent(), []);
  const receiptFiles = async () => (await readdir(join(root, "forge"))).filter(f => f.endsWith(".queued"));
  const warn = t.mock.method(console, "warn", () => {});
  if (scenario === "disabledAfterAcceptance") {
    const queue = forge.cli.runtime.queue.bind(forge.cli.runtime);
    const paused = t.mock.method(forge.cli.runtime, "queue", async (...args: Parameters<typeof queue>) => {
      await queue(...args);
      config.enabled = false;
    });
    await forge.bridge.tick();
    paused.mock.restore();
    assert.deepEqual(await forge.cli.sent(), ["same-agent"]);
    assert.equal((await audit()).reason, "bridge_indeterminate");
    assert.equal((await receiptFiles()).length, 1);
    config.enabled = true;
    await forge.restart().tick();
    assert.equal((await audit()).status, "queued_in_sink");
  } else if (scenario === "disabledAfterClaim") {
    const list = forge.cli.runtime.agents.bind(forge.cli.runtime);
    let calls = 0;
    const disabled = t.mock.method(forge.cli.runtime, "agents", async () => {
      const agents = await list();
      if (++calls === 2) config.enabled = false;
      return agents;
    });
    await forge.bridge.tick();
    disabled.mock.restore();
    assert.equal(calls, 2);
    assert.deepEqual(await forge.cli.sent(), []);
    assert.equal((await audit()).reason, "bridge_indeterminate");
    config.enabled = true;
    await forge.restart().tick();
    assert.equal((await audit()).reason, "bridge_indeterminate");
  } else if (scenario === "hostSwitchAfterAcceptance") {
    const queue = forge.cli.runtime.queue.bind(forge.cli.runtime);
    const switched = t.mock.method(forge.cli.runtime, "queue", async (...args: Parameters<typeof queue>) => {
      await queue(...args);
      await forge.cli.setHost("laptop");
    });
    await forge.bridge.tick();
    switched.mock.restore();
    assert.deepEqual(await forge.cli.sent(), ["same-agent"]);
    assert.equal((await audit()).reason, "bridge_indeterminate");
    assert.equal((await receiptFiles()).length, 1);
    await forge.cli.setHost("forge");
    await forge.restart().tick();
    assert.equal((await audit()).status, "queued_in_sink");
  } else if (scenario === "hostSwitch") {
    // Both hosts list the same agent ID. Change the CLI's daemon while
    // reading the inventory, before the first claim could reach Plug.
    const list = forge.cli.runtime.agents.bind(forge.cli.runtime);
    const switched = t.mock.method(forge.cli.runtime, "agents", async () => {
      await forge.cli.setHost("laptop");
      return list();
    });
    await forge.bridge.tick();
    switched.mock.restore();
    assert.deepEqual(await forge.cli.sent(), []);
    assert.equal((await audit()).reason, "bridge_pending");
    await forge.cli.setHost("forge");
    // A new session can claim immediately only if no lease was acquired.
    await forge.restart().tick();
    assert.equal((await audit()).status, "queued_in_sink");
  } else if (scenario === "disabled") {
    const list = forge.cli.runtime.agents.bind(forge.cli.runtime);
    const disabled = t.mock.method(forge.cli.runtime, "agents", async () => {
      const agents = await list();
      config.enabled = false;
      return agents;
    });
    await forge.bridge.tick();
    disabled.mock.restore();
    config.enabled = true;
    assert.equal((await audit()).reason, "bridge_pending");
    assert.deepEqual(await forge.cli.sent(), []);
    await forge.bridge.tick();
    assert.equal((await audit()).status, "queued_in_sink");
  } else if (scenario === "restart" || scenario === "diskRecovery") {
    // Keep the network outage confined to queue confirmations.
    const realFetch = globalThis.fetch;
    const lost = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/bridge/poll") && JSON.parse(init.body as string).queued) {
        throw new Error("confirmation not sent");
      }
      return realFetch(url, init);
    });
    if (scenario === "diskRecovery") {
      const disk = t.mock.method(AgentStore.prototype, "saveReceipt", async () => { throw new Error("disk full"); });
      await forge.bridge.tick();
      disk.mock.restore();
      assert.equal((await receiptFiles()).length, 0);
      assert.deepEqual(await forge.cli.sent(), ["same-agent"]);
      assert.equal((await audit()).reason, "bridge_indeterminate");
    }
    await forge.bridge.tick();
    lost.mock.restore();
    assert.equal((await audit()).reason, "bridge_indeterminate");
    const savedBeforeRestart = await receiptFiles();
    // A failed CLI listing for a second principal must not strand the receipt.
    assert.ok(await forge.broker.provisionAgentPrincipal({ paseoAgentId: "second-agent", name: "Worker", projectId }));
    await forge.cli.failListing();
    await forge.restart().tick();
    assert.equal((await audit()).status, "queued_in_sink");
    assert.equal(savedBeforeRestart.length, 1);
    await forge.broker.revokeAgentPrincipal("second-agent");
  } else {
    await forge.cli.respond(JSON.stringify({ agentId: "another-agent", status: "queued" }));
    await forge.bridge.tick();
    assert.equal((await audit()).reason, "bridge_indeterminate");
    await forge.bridge.tick();
    assert.equal((await audit()).reason, "bridge_indeterminate");
  }
  warn.mock.restore();
  assert.equal((await receiptFiles()).length, 0);
  assert.deepEqual(await laptop.cli.sent(), []);
  if (scenario === "disabledAfterClaim") {
    assert.deepEqual(await forge.cli.sent(), []);
  } else {
    assert.deepEqual(await forge.cli.sent(), ["same-agent"]);
    const message = await forge.cli.message();
    assert.ok(message.includes(thread) && !message.includes("private body"));
  }
  await forge.broker.revokeAgentPrincipal("same-agent");
  await laptop.broker.revokeAgentPrincipal("same-agent");
}
