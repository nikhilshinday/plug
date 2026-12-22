import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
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

it("shows graph identity, presence, host, provider, model and operation state, and opens the principal", async () => {
  const { w } = await setup([host], [{ ...agent, lifecycle: { command_id: "op", kind: "stop", status: "claimed" } }]);
  fireEvent.click(await screen.findByText("Astra"));
  expect(w.inspect).toHaveBeenCalledWith(w.graph.byId.get("astra"));
  for (const text of ["Busy", "Studio · north", "worker-1", "Worker · code / small", "Stop in progress"]) {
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
  expect(await screen.findByText("No spawn-capable host is online.")).toBeTruthy();
  expect((screen.getByText("Spawn Agent") as HTMLButtonElement).disabled).toBe(true);
  expect(await screen.findByText("worker-1")).toBeTruthy();
  expect(screen.queryByText("Archive")).toBeNull();
});

it("excludes an expired advertisement even when the directory still lists its agent", async () => {
  await setup([{ ...host, expires_at_ms: Date.now() - 1 }]);
  expect(await screen.findByText("No spawn-capable host is online.")).toBeTruthy();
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
  expect(await within(rail).findByText(/Wakes Astra via Paseo on north/)).toBeTruthy();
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
