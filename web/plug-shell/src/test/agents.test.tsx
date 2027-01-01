import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import Detail from "../surfaces/Detail";
import { principalFor } from "../model";
import { AgentsView } from "../plugins/agents";
import { parseHash, formatHash } from "../route";
import { demoWork, renderWork } from "./harness";

const host = {
  provider: "test", received_at_ms: Date.now(), expires_at_ms: Date.now() + 120000,
  host_id: "north", display_name: "Studio", supports_spawn: true, supports_stop: true, supports_archive: true,
  allowed_roles: ["worker", "reviewer"],
  workspaces: [{ id: "ws", title: "Main" }],
  providers: [{ id: "code", models: [{ id: "small", thinking_options: ["low", "high"] }, { id: "large", thinking_options: [] }] }],
};
const agent = { principal_id: "astra", host_id: "north", runtime_agent_id: "worker-1", presence: "working",
  provider: "test", runtime_provider: "code", model: "small" };

async function setup(hosts = [host], rows: object[] = [agent]) {
  const w = await demoWork({ plugins: ["plug.agents"] });
  const command = vi.spyOn(w.client, "command").mockResolvedValue({ revision: 10, results: [], ...{ command_id: "op" } });
  const rpc = vi.spyOn(w.client, "rpc").mockImplementation(async (_, params) => {
    const { name } = params as { name: string };
    if (name === "providers") return { providers: [{id: "test", display_name: "Orbit"}] };
    if (name === "hosts") return { hosts, can_spawn: true, can_manage: true, project_edge: "assigned" };
    if (name === "directory") return { agents: rows };
    throw new Error("Unexpected query");
  });
  return { ...renderWork(w, <AgentsView />), command, rpc, w };
}

it("round-trips the Agents route and keeps directory calls and controls behind discovery", async () => {
  expect(formatHash(parseHash("#/agents"))).toBe("#/agents");
  expect(formatHash(parseHash("#/agents/astra"))).toBe("#/agents/astra");
  const w = await demoWork();
  const rpc = vi.spyOn(w.client, "rpc");
  const view = renderWork(w, <AgentsView />);
  expect(view.container.textContent).toBe("");
  expect(rpc).not.toHaveBeenCalled();
  view.rerenderWork({ ...w, plugins: ["plug.agents"] });
  await screen.findByText("Astra");
  view.rerenderWork(w);
  expect(view.container.textContent).toBe("");
  expect(screen.queryByRole("dialog")).toBeNull();
});

async function toggleConnection() {
  fireEvent.click(await screen.findByRole("button", { name: "Orbit connection for Astra" }));
}

it("shows graph identity, presence, host, provider, model and operation state, and opens the principal", async () => {
  const { w } = await setup([host], [{ ...agent, lifecycle: { command_id: "op", kind: "stop", status: "claimed" } }]);
  fireEvent.click(await screen.findByText("Astra"));
  expect(w.inspect).toHaveBeenCalledWith(w.graph.byId.get("astra"));
  const table = within(screen.getByRole("table", { name: "Agent directory" }));
  expect(table.getAllByRole("columnheader").map(el => el.textContent)).toEqual(["Agent", "Status", "Connection", "Chat"]);
  expect(table.getByText("Busy")).toBeTruthy();
  expect(table.queryByText("worker-1")).toBeNull();
  expect(table.queryByText("small")).toBeNull();
  await toggleConnection();
  for (const text of ["Studio · north", "worker-1", "Worker", "code", "small", "Stop in progress"]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  expect((screen.getByText("Stop") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Search agents"), { target: { value: "other" } });
  expect(screen.getByText("No matching agents.")).toBeTruthy();
  fireEvent.click(screen.getByText("Clear search"));
  expect(screen.getByText("Astra")).toBeTruthy();
});

it("keeps the directory usable when the host is unavailable", async () => {
  await setup([]);
  expect(await screen.findByText("No connected host can start an agent.")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Spawn Agent" }) as HTMLButtonElement).disabled).toBe(true);
  await toggleConnection();
  expect(await screen.findByText("worker-1")).toBeTruthy();
  expect(screen.queryByText("Archive")).toBeNull();
});

it("excludes an expired advertisement even when the directory still lists its agent", async () => {
  await setup([{ ...host, expires_at_ms: Date.now() - 1 }]);
  expect(await screen.findByText("No connected host can start an agent.")).toBeTruthy();
  await toggleConnection();
  expect(await screen.findByText("Management unavailable")).toBeTruthy();
  expect(screen.queryByText("Stop")).toBeNull();
});

it("resets dependent options, submits only the selected host configuration and keeps a failed draft retryable", async () => {
  const { command } = await setup([host, { ...host, host_id: "south", allowed_roles: ["reviewer"] }]);
  await screen.findByText("Astra");
  fireEvent.click(screen.getByRole("button", { name: "Spawn Agent" }));
  const dialog = within(await screen.findByRole("dialog"));
  const change = (label: string, value: string) => fireEvent.change(dialog.getByLabelText(label), { target: { value } });
  change("Host", "north");
  change("Role", "worker");
  change("Provider", "code");
  change("Host", "south");
  expect(dialog.queryByRole("option", { name: "Worker" })).toBeNull();
  expect((dialog.getByLabelText("Provider") as HTMLSelectElement).value).toBe("");
  change("Workspace", "ws");
  change("Provider", "code");
  change("Model", "small");
  change("Thinking", "high");
  change("Model", "large");
  expect((dialog.getByLabelText("Thinking") as HTMLSelectElement).disabled).toBe(true);
  change("Model", "small");
  change("Thinking", "low");
  change("Role", "reviewer");
  change("Name", "Tara");
  change("Initial prompt", "Review the graph");
  change("Project (optional)", "surfaces");
  command.mockRejectedValueOnce(new Error("Connection lost"));
  const submit = () => fireEvent.click(dialog.getByRole("button", { name: "Spawn Agent" }));
  submit();
  expect(await dialog.findByText("Connection lost")).toBeTruthy();
  submit();
  expect(await screen.findByText("Spawn requested for Tara.")).toBeTruthy();
  expect(command.mock.calls[0][4]).toBe(command.mock.calls[1][4]);
  expect(command.mock.calls[0].slice(0, 3)).toEqual(["plug.agents", "agent.spawn", {
    host_id: "south", spec: { workspace_id: "ws", runtime_provider: "code", model: "small", thinking_option_id: "low",
      role: "reviewer", name: "Tara", initial_prompt: "Review the graph", project_id: "surfaces" },
  }]);
});

for (const label of ["Stop", "Archive"]) {
  it("requires confirmation before " + label + " and keeps the graph target stable", async () => {
    const { command } = await setup();
    await toggleConnection();
    fireEvent.click(await screen.findByRole("button", { name: label }));
    expect(screen.getByText(label + " Astra?")).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: label + " agent" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0].slice(0, 3)).toEqual(["plug.agents", "agent." + label.toLowerCase(), {
      agent_node_id: "astra", expected_address: "north/worker-1",
    }]);
    expect(screen.getByText(label + " requested for Astra.")).toBeTruthy();
  });
}

async function openChat() {
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"] });
  const command = vi.spyOn(w.client, "command");
  const origRpc = w.client.rpc.bind(w.client);
  vi.spyOn(w.client, "rpc").mockImplementation(async (method, params) => {
    if (method === "plugin.query" && (params as { plugin_id?: string }).plugin_id === "plug.agents") {
      const { name } = params as { name: string };
      if (name === "hosts") return { hosts: [host], can_spawn: true, can_manage: true, project_edge: "assigned" };
      if (name === "directory") return { agents: [agent] };
      if (name === "providers") return { providers: [{ id: "test", display_name: "Paseo" }] };
      if (name === "presence") return { presence: [{ principal_id: "astra", host_id: "north", provider: "test", presence: "idle" }] };
    }
    return origRpc(method, params);
  });
  const view = renderWork(w, <AgentsView />);
  fireEvent.click(await screen.findByRole("button", { name: "Chat with Astra" }));
  const rail = await screen.findByRole("complementary", { name: "Chat with Astra" });
  return { w, command, rail, ...view };
}

it("keeps chat beside the directory on narrow desktops and releases the width on mobile", async () => {
  // A desktop with a wide navigation sidebar can have less than 768px left.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(700);
  const { w, rail, rerenderWork } = await openChat();
  const directory = screen.getByRole("region", { name: "Agents" });
  expect(directory.nextElementSibling).toBe(rail);
  expect(rail.parentElement?.classList.contains("workspace-body")).toBe(true);
  const chat = within(rail);
  const handle = chat.getByRole("separator", { name: "Resize agent chat" });
  const draft = chat.getByLabelText("Direct message") as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "Follow up" } });
  expect(rail.style.width).toBe("350px");
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  expect(rail.style.width).toBe("366px");
  fireEvent.click(chat.getByRole("button", { name: "Expand agent chat" }));
  expect(rail.style.width).toBe(handle.getAttribute("aria-valuemax") + "px");
  expect(700 - Number(handle.getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(260);
  fireEvent.click(chat.getByRole("button", { name: "Restore agent chat width" }));
  expect(rail.style.width).toBe("366px");

  rerenderWork({ ...w, desktop: false });
  expect(rail.style.width).toBe("");
  expect(draft.value).toBe("Follow up");
  fireEvent.click(chat.getByRole("button", { name: "Back to agents" }));
  expect(screen.queryByRole("complementary", { name: "Chat with Astra" })).toBeNull();
  expect(directory.isConnected).toBe(true);
  localStorage.removeItem("plug.agentChat.width");
});

it("opens a 1:1 DM chat rail for a commentable agent and sends a direct_message thread", async () => {
  const { command, rail } = await openChat();
  expect(await within(rail).findByText("Wakes this agent via Paseo. Replies appear here.")).toBeTruthy();
  const target = within(rail).getByRole("button", { name: /Message target.*Astra.*north/ });
  expect(target.textContent).toContain("Astra");
  expect(target.querySelector(".truncate")).toBeNull();
  const input = within(rail).getByLabelText("Direct message");
  fireEvent.change(input, { target: { value: "Check status" } });
  fireEvent.click(within(rail).getByRole("button", { name: "Send" }));
  await waitFor(() => expect(command).toHaveBeenCalledWith(
    "std.threads",
    "thread.open",
    expect.objectContaining({
      target_id: "astra",
      title: "Direct message",
      anchor: { role: "direct_message" },
      initial_body: "Check status",
    }),
    undefined,
    expect.any(String),
  ));
  expect(await within(rail).findByText("Check status")).toBeTruthy();
  fireEvent.click(within(rail).getByRole("button", { name: "Close chat" }));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "Chat with Astra" })).toBeNull());
});

it("hides the Chat control when the space ontology does not mark agent commentable", async () => {
  const w = await demoWork({ plugins: ["plug.agents"] });
  w.graph.ontology.node_types.agent.compose = [{ trait: "std.principal", config: {} }];
  vi.spyOn(w.client, "rpc").mockImplementation(async (_, params) => {
    const { name } = params as { name: string };
    if (name === "hosts") return { hosts: [host], can_spawn: true, can_manage: true, project_edge: "assigned" };
    if (name === "directory") return { agents: [agent] };
    throw new Error("Unexpected query");
  });
  renderWork(w, <AgentsView />);
  await screen.findByText("Astra");
  expect(screen.queryByRole("button", { name: "Chat with Astra" })).toBeNull();
});

it("explains a server-local binding, keeps inactive conversations readable, and hides the composer", async () => {
  await setup([], [{ ...agent, host_id: undefined, active: false }]);
  await toggleConnection();
  expect(screen.getByText(/provider on the Plug server/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Read messages with Astra" }));
  const rail = within(await screen.findByRole("complementary"));
  expect(rail.getByText(/Messages are read-only/)).toBeTruthy();
  expect(rail.queryByRole("textbox")).toBeNull();
  expect(await rail.findByRole("alert")).toBeTruthy();
  expect(rail.queryByText(/No direct messages/)).toBeNull();
});

it("groups renamed binding fields from the ontology and separates graph messages, comments and a paged runtime session", async () => {
  const w = await demoWork({ plugins: ["plug.agents"] });
  const node = w.graph.byId.get("astra")!;
  const config = { bindings: [{ node_types: ["helper"], id_field: "remote", provider: "orbit", runtime_fields: ["engine"] }],
    conversation_when: "true" };
  w.graph.ontology.plugins!["plug.agents"] = config;
  node.node_type = "helper";
  w.graph.ontology.node_types.helper = { ...w.graph.ontology.node_types.agent, display_name: "Helper",
    indexes: [{ name: "by_remote", keys: ["fields.remote"], unique: true }],
    fields_schema: { properties: { name: { type: "string" }, remote: { type: "string" }, engine: { type: "string", title: "Engine" } } } };
  Object.assign(node.fields, { remote: "north/abc", engine: "X1" });
  expect(principalFor(w.graph, "north/abc")?.id).toBe(node.id);
  for (const dm of [true, false]) {
    await w.client.command("std.threads", "thread.open", { target_id: node.id, title: "Thread",
      ...(dm ? { anchor: { role: "direct_message" } } : {}), initial_body: dm ? "Direct hello" : "General comment" });
  }
  const rpc = w.client.rpc.bind(w.client);
  const page = vi.fn((before?: string) => ({ messages: before ? [{ role: "assistant", text: "First" }] : [
    { role: "user", text: "Check in" },
    { role: "user", presentation: "plug_heartbeat", text: "Morning review\nRead <b>updates</b>." },
    { role: "assistant", text: "Latest" },
  ], before: before ? null : "previous" }));
  vi.spyOn(w.client, "rpc").mockImplementation(async (method, params) => {
    if (method === "plugin.query" && (params as {name: string}).name === "conversation") {
      const input = (params as {params: {before?: string}}).params;
      expect(input).toMatchObject({agent_node_id: "astra", expected_address: "north/abc"});
      return page(input.before);
    }
    return rpc(method, params);
  });
  const view = renderWork(w, <Detail node={node} />);
  expect(await screen.findByText("Direct hello")).toBeTruthy();
  expect(screen.queryByText("General comment")).toBeNull();
  expect(screen.queryByText(/north\/abc/)).toBeNull();
  expect(screen.getByText("Orbit connection").closest("details")?.open).toBe(false);
  expect(screen.getByText("X1").closest("details")).toBe(screen.getByText("Orbit connection").closest("details"));
  expect(page).not.toHaveBeenCalled();
  const draft = screen.getByLabelText("Direct message") as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "Unsent" } });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
  fireEvent.click(screen.getByRole("button", { name: "Orbit history" }));
  expect(await screen.findByText("Latest")).toBeTruthy();
  const history = screen.getByRole("list", { name: "User and assistant messages" }).parentElement!;
  expect(history.scrollTop).toBe(900);
  fireEvent.click(screen.getByRole("button", { name: "Top" }));
  expect(history.scrollTop).toBe(0);
  fireEvent.scroll(history);
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  expect(await screen.findByText("First")).toBeTruthy();
  expect(history.scrollTop).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Latest" }));
  expect(history.scrollTop).toBe(900);
  const transcript = within(screen.getByRole("region", { name: "Orbit history" }));
  expect(transcript.getByRole("list", { name: "User and assistant messages" }).textContent).toMatch(/First.*Latest/s);
  expect(transcript.getByText("Read-only · 4 messages")).toBeTruthy();
  const heartbeat = transcript.getByText("Plug heartbeat").closest("details")!;
  expect(heartbeat.open).toBe(false);
  expect(transcript.getAllByText("User")).toHaveLength(1);
  expect(transcript.getByText("Check in")).toBeTruthy();
  fireEvent.click(within(heartbeat).getByText("Morning review"));
  expect(heartbeat.open).toBe(true);
  expect(heartbeat.querySelector("p")?.textContent).toBe("Morning review\nRead <b>updates</b>.");
  expect(heartbeat.querySelector("b")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Discussion" }));
  expect(await screen.findByText("General comment")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Plug messages" }));
  expect(draft.value).toBe("Unsent");
  fireEvent.click(screen.getByRole("button", { name: "Edit fields" }));
  const group = within(screen.getByRole("group", { name: "Orbit connection" }));
  expect(group.getByLabelText("Remote")).toBeTruthy();
  expect(group.getByLabelText("Engine")).toBeTruthy();
  expect(group.queryByLabelText("Name")).toBeNull();
  view.rerenderWork({ ...w, plugins: [] });
  expect(screen.queryByRole("button", { name: "Orbit history" })).toBeNull();
  expect(screen.queryByText("Latest")).toBeNull();
  expect(screen.getByLabelText("Comment")).toBeTruthy();
});

it.each([[320, 3], [232, 2], [768, 4]])("aligns the expanded connection with the %ipx directory", async (width, count) => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
  await setup();
  await toggleConnection();
  const table = screen.getByRole("table") as HTMLTableElement;
  const profile = within(table).getByRole("button", { name: "Astra" });
  expect(profile.getAttribute("aria-description")).toBe(count === 4 ? "Worker" : "Worker · Busy");
  expect(within(table).getByRole("button", { name: "Orbit connection for Astra" }).getAttribute("aria-description")).toBe("Studio · north");
  expect(Array.from(table.rows).map(row => Array.from(row.cells).reduce((n, cell) => n + cell.colSpan, 0))).toEqual([count, count, count]);
  expect(within(table).queryByRole("columnheader", { name: "Connection" }) !== null).toBe(count >= 3);
  expect(screen.getByText("worker-1")).toBeTruthy();
});

it("names the host in the connection column and keeps the route distinct from agent presence", async () => {
  await setup([host], [
    { ...agent, host_id: "north", presence: "offline" },
    { ...agent, principal_id: "cody", host_id: "east", runtime_agent_id: "worker-2" },
    { ...agent, principal_id: null, name: "Local", host_id: undefined, runtime_agent_id: "worker-3" },
    { ...agent, principal_id: null, name: "Pending", host_id: undefined, runtime_agent_id: undefined },
  ]);
  for (const [name, route] of [["Astra", "Studio"], ["Cody", "east"], ["Local", "Plug server"], ["Pending", "Awaiting binding"]]) {
    const row = (await screen.findByText(name)).closest("tr")!;
    expect(within(row).getByRole("button", { name: "Orbit connection for " + name }).textContent).toContain(route);
  }
  expect(screen.getByText("Offline")).toBeTruthy();
  await toggleConnection();
  expect(screen.getByText("Connected")).toBeTruthy();
  expect(screen.getByText("Offline")).toBeTruthy();
});

it("shows directed graph links before opening runtime details, including for agents without a binding", async () => {
  const w = await demoWork({ plugins: ["plug.agents"] });
  w.graph.ontology.plugins!["plug.agents"] = { bindings: [] };
  w.graph.ontology.plugins!["plug.shell"] = {
    version: 1, ontology_view: { relationship_labels: { agent_manager: "managed by", delegated_by: "reports to" } },
  };
  const node = w.graph.byId.get("astra")!;
  w.graph.outgoing.set(node.id, [
    { from: node.id, kind: "delegated_by", to: { kind: "local", value: "mira" }, props: {} },
    { from: node.id, kind: "external", to: { kind: "external", value: "mira" }, props: {} },
  ]);
  renderWork(w, <Detail node={node} />);
  const links = within(await screen.findByRole("list", { name: "Relationships" }));
  const outgoing = links.getByRole("button", { name: "Astra reports to Mira" });
  expect(outgoing.closest("details")?.open).toBe(true);
  expect(links.getByRole("button", { name: "Web surfaces managed by Astra" })).toBeTruthy();
  expect(links.queryByText("external")).toBeNull();
  expect(screen.queryByText(/ connection$/)).toBeNull();
  fireEvent.click(outgoing);
  expect(w.inspect).toHaveBeenCalledWith(w.graph.byId.get("mira"), { follow: true });
});

it("explains when session sharing is off without querying the host", async () => {
  const w = await demoWork({ plugins: ["plug.agents"] });
  const node = w.graph.byId.get("astra")!;
  w.graph.ontology.plugins!["plug.agents"] = {
    bindings: [{ node_types: ["agent"], id_field: "handle", provider: "orbit" }],
  };
  node.fields.handle = "studio/job";
  const rpc = vi.spyOn(w.client, "rpc");
  renderWork(w, <Detail node={node} />);
  fireEvent.click(screen.getByRole("button", { name: "Orbit history" }));
  expect(screen.getByText(/history sharing is off in this space/)).toBeTruthy();
  expect(screen.getByText(/The host must also share this session with you/)).toBeTruthy();
  expect(screen.getByText("Record history")).toBeTruthy();
  expect(rpc.mock.calls.some(([method, params]) =>
    method === "plugin.query" && (params as {name?: string}).name === "conversation")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Plug messages" }));
  expect(screen.getByLabelText("Direct message")).toBeTruthy();
});

it("uses the space's relationship label in the linked project and its picker", async () => {
  const w = await demoWork();
  w.graph.ontology.plugins!["plug.shell"] = {
    version: 1, ontology_view: { relationship_labels: { agent_manager: "managed by" } },
  };
  renderWork(w, <Detail node={w.graph.byId.get("surfaces")!} />);
  const picker = screen.getByRole("combobox", { name: "Relationship type" });
  expect(within(picker).getByRole("option", { name: "Managed by" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove Managed by Astra" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "Add relationship" }) as HTMLButtonElement).disabled).toBe(true);
});

it("uses custom binding titles, values and bracketed initials in the directory", async () => {
  const { w, rerenderWork } = await setup();
  w.graph.ontology.plugins!["plug.agents"] = {
    bindings: [{ node_types: ["agent"], id_field: "external_id", provider: "test", runtime_fields: ["engine", "quota", "paused", "constructor"] }],
  };
  w.graph.ontology.node_types.agent.fields_schema = {
    allOf: [{ properties: { engine: { type: "string", title: "Execution engine" } } }],
  };
  const node = w.graph.byId.get("astra")!;
  Object.assign(node.fields, { name: "[Advisor] Design review", engine: "Night sky", quota: 0, paused: false, external_id: "north/worker-1" });
  rerenderWork({ ...w });
  const identity = await screen.findByRole("button", { name: "[Advisor] Design review" });
  expect(within(identity).getByText("AR")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search agents"), { target: { value: "Night sky" } });
  expect(screen.queryByText("Night sky")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Orbit connection for [Advisor] Design review" }));
  expect(screen.getByText("Execution engine")).toBeTruthy();
  expect(screen.getByText("Night sky")).toBeTruthy();
  expect(screen.getByText("0")).toBeTruthy();
  expect(screen.getByText("false")).toBeTruthy();
  expect(screen.queryByText("Constructor")).toBeNull();
  expect(screen.queryByText("small")).toBeNull();
  expect(screen.queryByText("north/worker-1")).toBeNull();
});
