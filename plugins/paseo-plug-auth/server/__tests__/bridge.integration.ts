// Run with npm run test:bridge after building plugd. Uses real HTTP, SQLite,
// the BuildBetter ontology and broker keys. Only disposable CLI executables receive messages.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../../index.server";
import { plugHeartbeat } from "../../shared/heartbeat";
import { settingsSchema } from "../../shared/settings";
import { LifecycleBridge } from "../lifecycle";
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

test("lifecycle host advertises, rejects altered commands and provisions only the requested principal",
  { timeout: 30000 }, t => checkHandoff(t, "lifecycle"));

test("the real open hook consumes each launch label once and supplies a key before the first turn",
  { timeout: 30000 }, t => checkHandoff(t, "hooks"));

test("a launch failure after the open hook retires that command's pending key",
  { timeout: 30000 }, t => checkHandoff(t, "lostLaunch"));

test("the real schedule handoff renders once as a Plug heartbeat on the addressed host",
  { timeout: 30000 }, t => checkHandoff(t, "heartbeat"));

type Scenario = "heartbeat" | "lostLaunch" | "hooks" | "lifecycle" | "restart" | "diskRecovery" | "mismatch" | "disabled" | "hostSwitch" | "hostSwitchAfterAcceptance" | "disabledAfterClaim" | "disabledAfterAcceptance";
async function checkHandoff(t: TestContext, scenario: Scenario) {
  const root = await mkdtemp(join(tmpdir(), "plug-bridge-test-"));
  const key = join(root, "admin");
  const spaceId = "bridge-test";
  const doc = JSON.parse(await readFile(resolve("../../ontologies/buildbetter-v2.json"), "utf8"));
  const withHooks = scenario === "hooks" || scenario === "lostLaunch";
  if ((scenario === "lifecycle" || withHooks) && !doc.plugins["plug.agents"]?.spawn_when) {
    const patch = JSON.parse(await readFile(resolve("server/__tests__/lifecycle.fixture.json"), "utf8"));
    doc.plugins["plug.agents"] = patch["plug.agents"];
    doc.plugins["std.cel"].policies.push(...patch["std.cel"].policies);
  }
  const fixture = join(root, "fixture.json");
  await writeFile(fixture, JSON.stringify(doc));
  const server = spawn(resolve(process.env.PLUGD_TEST_BIN ?? "../../target/debug/plugd"), [
    "--listen", "127.0.0.1:0", "--sqlite", join(root, "db"),
    "--bootstrap-space", spaceId, "--bootstrap-ontology", fixture,
    "--bootstrap-admin-token-file", key, "--no-paseo", "--no-skills", "--no-editorial-guard", "--no-work-dispatch",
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
    for (let attempt = 0; ; attempt += 1) {
      const res = await fetch(plugServerUrl + "/v1/spaces/" + spaceId + "/rpc", {
        method: "POST", headers: { Authorization: "Bearer " + token, "Plug-RPC": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const data = await res.json();
      if (data.error?.data?.code === "write_conflict" && attempt < 4) {
        await sleep(40 * (attempt + 1));
        continue;
      }
      if (data.error || !res.ok) throw new Error(method + " failed " + (data.error?.code ?? res.status));
      return data.result;
    }
  }
  const seed = await rpc("tx.apply", { changeset: { ops: [
    { op: "create_node", node_type: "human", fields: { name: "Operator", handle: "operator", role: "admin", active: true } },
    { op: "create_node", node_type: "project", fields: { name: "Bridge test", archived: false } },
  ] } });
  const [human, projectId] = seed.results.map((row: { node_id: string }) => row.node_id);
  const config = settingsSchema.parse({ enabled: true, plugServerUrl, spaceId, provisionerTokenFile: key,
    defaultHumanSponsorNodeId: human });
  const makeHost = await disposablePaseo(t);
  if (scenario === "lifecycle" || withHooks) {
    const cli = await makeHost("north", "unrelated");
    const seedHost = await rpc("tx.apply", { changeset: { ops: [{ op: "create_node", node_type: "agent",
      fields: { active: true, role: "observer", name: "North bridge", paseo_agent_id: "north/bridge" } }] } });
    const owner = await rpc("auth.api_key.mint", { actor_id: "bridge:north", principal_node_id: seedHost.results[0].node_id,
      caveats: { allowed_actions: ["read_node"] } });
    const writer = await rpc("auth.api_key.mint", { actor_id: "human:operator", principal_node_id: human });
    const hostTokenFile = join(root, "host");
    await writeFile(hostTokenFile, owner.token, { mode: 0o600 });
    const settings = settingsSchema.parse({ ...config, hostTokenFile, allowSpawn: true, allowStop: true, allowArchive: true,
      allowedWorkspaces: ["ws", "missing"], allowedModels: ["astra"], allowedProviders: ["codex", "disabled"], allowedRoles: ["worker"] });
    const read = async () => settings;
    const broker = new PlugBroker(join(cli.home, "plug-auth"), read, () => cli.runtime.hostId());
    let bridge = new Bridge(broker.store, read, cli.runtime, new LifecycleBridge(cli.runtime, broker, read));
    type Handler = (payload: any, context: any) => Promise<any>;
    const hooks = new Map<string, Handler>();
    if (withHooks) {
      // Drive the registered bridge manually while the disposable CLI waits
      // for the SDK hook. The server uses the same daemon home as the fixture.
      const previous = process.env.PASEO_HOME;
      process.env.PASEO_HOME = cli.home;
      const start = t.mock.method(Bridge.prototype, "start", function (this: Bridge) {
        bridge = this;
        return async () => {};
      });
      try {
        t.after(contribute({
          registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
          addHook: (name: string, fn: Handler) => { hooks.set(name, fn); },
          handle: () => {},
        } as unknown as PluginServerContext));
      } finally {
        start.mock.restore();
        if (previous === undefined) delete process.env.PASEO_HOME;
        else process.env.PASEO_HOME = previous;
      }
    }
    const call = (name: string, params: object = {}) => rpc(name.startsWith("agent.") ? "plugin.command" : "plugin.query",
      { plugin_id: "plug.agents", name, params }, writer.token);
    await bridge.tick();
    const { hosts } = await call("hosts");
    assert.equal(hosts.length, 1);
    assert.deepEqual(hosts[0].workspaces, [{ id: "ws", title: "Studio" }]);
    assert.deepEqual(hosts[0].providers, [{ id: "codex", models: [{ id: "astra", thinking_options: ["high", "low"], features: [] }] }]);
    assert.equal(hosts[0].supports_spawn, true);
    const prompt = "--cwd /private $(echo test) ; exit";
    const spec = { name: "Worker", role: "worker", runtime_provider: "codex", model: "astra", thinking_option_id: "high",
      initial_prompt: prompt, project_id: projectId, workspace_id: "ws" };
    const params = { host_id: "north", spec };
    await assert.rejects(call("agent.spawn", { ...params, spec: { ...spec, model: "hidden" } }));
    const rejected = await call("agent.spawn", params);
    const realFetch = globalThis.fetch;
    const changed = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const response = await realFetch(url, init);
      if (!url.endsWith("/commands/poll")) return response;
      const body = await response.json();
      body.commands[0].spec.workspace_id = "unlisted";
      return Response.json(body);
    });
    await bridge.tick();
    changed.mock.restore();
    assert.equal((await call("lifecycle", { command_id: rejected.command_id })).commands[0].status, "failed");
    assert.equal(await cli.actions(), "");
    const created = await call("agent.spawn", params);
    const target = { agent_node_id: created.agent_node_id };
    const ack = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/complete")) throw new Error("lost response");
      return realFetch(url, init);
    });
    t.mock.method(console, "warn", () => {});
    if (withHooks) {
      const context = { paseo: { hosts: { list: async () => ({ self: { serverId: "north" } }) } } };
      const open = (label: string) => hooks.get("agent.open.before")!({ request: {
        agentId: "made", workspaceId: "ws", provider: "codex", reason: "create", purpose: "interactive",
        labels: { "plug.spawn": label }, tools: [], env: {},
      } }, context);
      await assert.rejects(open("forged"), /Unrecognized lifecycle launch/);
      if (scenario === "lostLaunch") await cli.failLaunch();
      await cli.waitForOpen();
      const pending = bridge.tick();
      try {
        let label: string | undefined;
        for (let i = 0; i < 300 && !label; i++) {
          label = /plug\.spawn=([a-f0-9-]+)/.exec(await cli.actions())?.[1];
          if (!label) await sleep(20);
        }
        assert.ok(label);
        const launch = await open(label);
        assert.equal(launch.env.PLUG_TOKEN_FILE, broker.store.tokenPath("made"));
        assert.equal((await broker.store.load("made"))?.agentNodeId, target.agent_node_id);
        await assert.rejects(open(label), /Unrecognized lifecycle launch/);
        await hooks.get("agent.create.after")!({ agent: { id: "made" } }, context);
      } finally {
        await cli.finishOpen();
        await pending;
      }
    } else {
      await bridge.tick();
    }
    ack.mock.restore();
    const record = await broker.store.load("made");
    if (scenario === "lostLaunch") {
      assert.equal(record, null);
      await assert.rejects(readFile(broker.store.tokenPath("made")), { code: "ENOENT" });
      assert.equal((await rpc("node.get", { node_id: created.agent_node_id })).fields.active, false);
      await bridge.tick();
      assert.equal((await call("lifecycle", { command_id: created.command_id })).commands[0].status, "failed");
      assert.equal((await cli.actions()).split("\n").filter(s => s === "run").length, 1);
      return;
    }
    assert.equal(record?.agentNodeId, created.agent_node_id);
    assert.ok(record && await broker.store.hasToken(record));
    assert.equal((await rpc("node.get", { node_id: created.agent_node_id })).fields.paseo_agent_id, undefined);
    assert.equal(record.awaitingBinding, created.command_id);
    // Replay the saved result from a new session without a second launch.
    await new Bridge(broker.store, read, cli.runtime, new LifecycleBridge(cli.runtime, broker, read)).tick();
    assert.equal((await broker.store.load("made"))?.awaitingBinding, undefined);
    assert.equal((await call("lifecycle", { command_id: created.command_id })).commands[0].status, "succeeded");
    assert.equal((await rpc("node.get", { node_id: created.agent_node_id })).fields.paseo_agent_id, "north/made");
    const args = await cli.actions();
    assert.equal(args.split("\n").filter(s => s === "run").length, 1);
    assert.ok(args.endsWith("--\n" + prompt + "\n"));
    assert.equal((await call("directory")).agents.find((a: any) => a.principal_id === created.agent_node_id).host_id, "north");
    for (const action of ["stop", "archive"]) {
      const op = await call("agent." + action, target);
      await bridge.tick();
      assert.equal((await call("lifecycle", { command_id: op.command_id })).commands[0].status, "succeeded");
      assert.ok((await cli.actions()).includes(action + "\n--json\nmade"));
    }
    assert.equal((await rpc("node.get", { node_id: created.agent_node_id })).fields.active, false);
    assert.equal(await broker.store.load("made"), null);
    return;
  }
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
  if (scenario === "heartbeat") {
    const schedule_id = "morning-review";
    const command = (name: string, params: object) =>
      rpc("plugin.command", { plugin_id: "plug.schedules", name, params }, writer.token);
    await command("schedule.create", {
      schedule_id, name: "Morning review", cron: "0 9 * * MON-FRI",
      target_id: forge.principal.agentNodeId, prompt: "Review pending questions", paused: true,
    });
    await command("schedule.run_once", { schedule_id });
    for (let i = 0; i < 60 && !(await forge.cli.sent()).length; i++) {
      await forge.bridge.tick();
      if (!(await forge.cli.sent()).length) await sleep(200);
    }
    await laptop.bridge.tick();
    await forge.bridge.tick();
    assert.deepEqual(await laptop.cli.sent(), []);
    assert.deepEqual(await forge.cli.sent(), ["same-agent"]);
    const text = await forge.cli.message();
    assert.ok(text.endsWith("Review pending questions"));
    assert.deepEqual(plugHeartbeat({ type: "user_message", text }), { name: "Morning review", text });
    return;
  }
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
    assert.equal(plugHeartbeat({ type: "user_message", text: message }), undefined);
  }
  await forge.broker.revokeAgentPrincipal("same-agent");
  await laptop.broker.revokeAgentPrincipal("same-agent");
}
