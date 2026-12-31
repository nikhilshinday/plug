import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Fields } from "../api/types";
import { postComment } from "../hooks/useDiscussion";
import { deliveryLabel, type DeliveryReceipt } from "../plugins/agents";
import { AutomationsView, ProjectRulesPanel } from "../plugins/subscriptions";
import ProjectOverview from "../surfaces/ProjectOverview";
import { demoWork, renderWork } from "./harness";
import type { Work } from "../workspace";

function queries(work: Work, query: (name: string, args: Fields) => unknown) {
  const rpc = work.client.rpc.bind(work.client);
  return vi.spyOn(work.client, "rpc").mockImplementation((method, params, ...rest) => {
    if (method !== "plugin.query") return rpc(method, params, ...rest);
    const { name, params: args } = params as { name: string; params: Fields };
    return Promise.resolve(query(name, args)) as ReturnType<typeof rpc>;
  });
}
const provider = { id: "test-provider", display_name: "Test provider" };
const receipt: DeliveryReceipt = {
  delivery_id: "r",
  subscriber_id: "astra",
  subscription_id: "rule",
  node_ids: [],
  status: "acked",
  at: Date.now(),
  reason: "acknowledged",
};

it("sends to graph principals, supports Plug-only replies, and reloads asynchronous delivery receipts", async () => {
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"] });
  const cmd = vi.spyOn(w.client, "command");
  const external = vi.spyOn(globalThis, "fetch");
  let receipts: DeliveryReceipt[] = [];
  const rpc = queries(w, (name, args) => {
    if (name === "providers") return { providers: [provider] };
    if (name === "directory")
      return {
        agents: [
          { principal_id: "cody", provider: provider.id },
          { principal_id: null, name: "Host only", provider: provider.id },
        ],
      };
    if (name === "presence")
      return {
        presence: [
          {
            principal_id: (args.principal_ids as string[])[0],
            provider: provider.id,
            presence: (args.principal_ids as string[])[0] === "astra" ? "idle" : "working",
          },
        ],
      };
    return { deliveries: receipts };
  });
  const project = w.graph.byId.get("surfaces")!;
  const ui = <ProjectOverview node={project} tab="overview" openProject={vi.fn()} />;
  const view = renderWork(w, ui);
  expect(await screen.findByText("Replies appear here in Plug · Wakes Astra via Test provider")).toBeTruthy();
  const to = await screen.findByRole("button", { name: /^Message target/ });
  fireEvent.keyDown(to, { key: "ArrowDown" });
  expect(screen.queryByRole("menuitemradio", { name: /Host only/ })).toBeNull();
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /To: Cody/i }));
  expect(await screen.findByText(/Currently working/)).toBeTruthy();
  const send = async (message: string) => {
    fireEvent.change(screen.getByRole("textbox", { name: "Project message" }), { target: { value: message } });
    const button = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await screen.findByText(message);
  };
  await send("First question");
  expect(cmd.mock.calls[0][2]).toMatchObject({ anchor: { role: "manager_chat" }, to: ["cody"] });
  const commit = await cmd.mock.results[0].value;
  const thread = commit.results.find((r: { temp_key: string }) => r.temp_key === "$thread").node_id;
  const comment = commit.results.find((r: { temp_key: string }) => r.temp_key === "$comment").node_id;
  receipts = [{ ...receipt, thread_id: thread, node_ids: [comment] }];
  view.rerenderWork({ ...w, graph: { ...w.graph, nodes: [...w.graph.nodes] } });
  expect(await screen.findByText("Read")).toBeTruthy();
  fireEvent.keyDown(to, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Plug discussion only" }));
  expect(screen.getByText("Saved in Plug only · No agent will be woken")).toBeTruthy();
  await send("Keep this here");
  expect(cmd.mock.calls[1][2]).toMatchObject({ thread_id: thread, to: [] });
  expect(external).not.toHaveBeenCalled();
  view.unmount();
  renderWork(w, ui);
  expect(await screen.findByText("Read")).toBeTruthy();
  expect(rpc.mock.calls.some(([m, p]) => m === "plugin.query" && (p as Fields).name === "deliveries")).toBe(true);
});

it("keeps thread defaults omitted and preserves explicit empty and principal routes", async () => {
  const w = await demoWork();
  const command = vi.spyOn(w.client, "command").mockResolvedValue({ revision: 2, results: [] });
  for (const to of [undefined, [], ["cody"]]) await postComment(w.client, "surfaces", "Question", [], "Discussion", to);
  const existing = { ...w.graph.byId.get("surfaces")!, fields: { status: "open" } };
  await postComment(w.client, "surfaces", "Reply", [existing], "Discussion", []);
  expect(command.mock.calls.map((c) => c[1])).toEqual(["thread.open", "thread.open", "thread.open", "thread.reply"]);
  expect(command.mock.calls[0][2]).not.toHaveProperty("to");
  expect(command.mock.calls.slice(1).map((c) => (c[2] as Fields).to)).toEqual([[], ["cody"], []]);
});

it("reads the public statuses and only reports a reply when it is recorded", () => {
  const at = 1000;
  const label = (status: DeliveryReceipt["status"], age = 1) => deliveryLabel({ ...receipt, status, at }, at + age);
  expect(label("waiting")).toBe("Queued");
  expect(deliveryLabel({ ...receipt, status: "waiting", reason: "bridge_pending" })).toBe("Waiting for host");
  expect(deliveryLabel({ ...receipt, status: "waiting", reason: "bridge_indeterminate" })).toBe("Delivery unconfirmed");
  expect(label("queued_in_sink", 120001)).toBe("Waiting >2m");
  expect(label("acked", 120001)).toBe("Read");
  expect(label("responded")).toBe("Replied");
  for (const s of ["unroutable", "suppressed", "failed"] as const) expect(label(s)).toBe("Not delivered");
});

it("keeps Plug usable with no providers and hides rule controls without subscriptions", async () => {
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"] });
  queries(w, () => ({ providers: [], deliveries: [] }));
  const node = w.graph.byId.get("surfaces")!;
  const v = renderWork(w, <ProjectOverview node={node} tab="overview" openProject={vi.fn()} />);
  expect(await screen.findByText("Saved in Plug only · No agent will be woken")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Message target/ })).toBeNull();
  v.rerenderWork({ ...w, plugins: [] }, <ProjectRulesPanel project={node} />);
  expect(screen.queryByRole("button", { name: "New rule" })).toBeNull();
});

it("shows possible links separately from the recipient link in global and project rules", async () => {
  const w = await demoWork({ plugins: ["plug.subscriptions", "plug.agents"] });
  const ontology = w.graph.ontology;
  ontology.node_types.thread = { display_name: "Comment Thread", fields_schema: {} };
  ontology.node_types.task.display_name = "Issue";
  Object.assign(ontology.edge_types!, {
    in_thread: { from_types: ["comment"], to_types: ["thread"] },
    discusses: { from_types: ["thread"], to_traits: ["std.commentable"] },
    parent_project: { from_types: ["project"], to_types: ["project"] },
  });
  ontology.plugins!["plug.shell"] = { version: 1, ontology_view: { relationship_labels: { in_project: "belongs to" } } };
  const route = {
    from: "node", along: ["in_thread", "discusses", "in_milestone", "in_project", "parent_project"],
    recipient_edges: ["agent_manager"], levels: 1,
  };
  const rule = {
    id: "activity", label: "Task activity", route, sink: "agent", coalesce_ms: 30000, max_per_hour: 20,
    watch: { node_types: ["task", "comment", "milestone"], events: ["patch_node"] },
  };
  queries(w, () => ({ rules: [rule], subscriptions: [], providers: [provider] }));
  const view = renderWork(w, <AutomationsView />);
  const links = within(await screen.findByRole("list", { name: "Possible links" }));
  expect(screen.getByRole("heading", { name: "Task activity" })).toBeTruthy();
  const triggers = within(screen.getByRole("group", { name: "Trigger" }));
  expect(triggers.getByText("Watch")).toBeTruthy();
  expect(triggers.getByText("Issue, Comment, Milestone")).toBeTruthy();
  expect(triggers.getByText("Updated")).toBeTruthy();
  expect(screen.getByRole("group", { name: "Delivery" }).textContent).toContain("Agent · Test provider");
  const rows = links.getAllByRole("listitem");
  expect(rows).toHaveLength(5);
  expect(rows[0].textContent).toMatch(/Comment.*in thread.*Comment Thread/);
  expect(rows[1].textContent).toMatch(/Comment Thread.*discusses/);
  expect(within(rows[1]).getByText("Issue")).toBeTruthy();
  expect(within(rows[1]).getByText("Project")).toBeTruthy();
  expect(rows[2].textContent).toMatch(/Issue.*in milestone.*Milestone/);
  expect(rows[3].textContent).toMatch(/Issue.*Milestone.*belongs to.*Project/);
  expect(rows[4].textContent).toMatch(/Project.*parent project.*Project/);
  const parent = within(rows[4]);
  expect(parent.getByRole("link", { name: "Outgoing relationships from Project" }).getAttribute("href"))
    .toBe("#/admin/ontology?type=project&direction=from");
  expect(parent.getByRole("link", { name: "Incoming relationships to Project" }).getAttribute("href"))
    .toBe("#/admin/ontology?type=project&direction=to");
  expect(screen.getByRole("list", { name: "Recipient links" }).textContent).toMatch(/Project.*agent manager.*Agent/);
  expect(screen.getByText(/nearest matching level/)).toBeTruthy();
  expect(screen.getByText("Agent · Test provider")).toBeTruthy();
  view.rerenderWork(w, <ProjectRulesPanel project={w.graph.byId.get("surfaces")!} />);
  expect(await screen.findByText("belongs to")).toBeTruthy();
});

it("explains parent starts, multiple matching levels and undeclared links without inventing endpoints", async () => {
  const w = await demoWork({ plugins: ["plug.subscriptions"] });
  const rule = {
    id: "parents", label: "Escalate", sink: "pull", coalesce_ms: 30000, max_per_hour: 20,
    watch: { node_types: [], events: [] },
    route: { from: "parents", along: ["missing_link"], recipient_edges: ["agent_manager", "owned_by"], levels: 2 },
  };
  queries(w, () => ({ rules: [], subscriptions: [rule] }));
  renderWork(w, <AutomationsView />);
  expect(await screen.findByText(/Skip the changed item/)).toBeTruthy();
  expect(screen.getByText("missing link")).toBeTruthy();
  expect(screen.getByText("Unknown source")).toBeTruthy();
  expect(screen.getByText("Unknown target")).toBeTruthy();
  expect(screen.getByText(/first 2 matching levels/)).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Recipient links" })).getAllByRole("listitem")).toHaveLength(2);
});

it("keeps the full filter available when a rule has additional criteria", async () => {
  const w = await demoWork({ plugins: ["plug.subscriptions"] });
  const byAgent = 'commit.principal_id != null && [node_get(commit.principal_id)].exists(p, p != null && p.type == "agent")';
  const rule = {
    id: "filtered", label: "Filtered activity", sink: "pull", coalesce_ms: 1000, max_per_hour: 10,
    watch: { node_types: [], events: [] }, expr: byAgent + ' && node.id == "surfaces"',
  };
  queries(w, () => ({ rules: [rule], subscriptions: [] }));
  renderWork(w, <AutomationsView />);
  const control = await screen.findByText("Custom condition");
  expect(screen.queryByText("By agents")).toBeNull();
  fireEvent.click(control);
  expect(screen.getByText(rule.expr).closest("details")?.open).toBe(true);
});

it("shows only recipient links for a direct lookup and handles unrestricted source types", async () => {
  const w = await demoWork({ plugins: ["plug.subscriptions"] });
  w.graph.ontology.edge_types!.reviewer = { to_traits: ["std.principal"] };
  const rule = {
    id: "direct", label: "Notify reviewers", sink: "pull", coalesce_ms: 30000, max_per_hour: 20,
    watch: { node_types: [], events: [] },
    route: { from: "node", along: [], recipient_edges: ["reviewer"] },
  };
  queries(w, () => ({ rules: [rule], subscriptions: [] }));
  renderWork(w, <AutomationsView />);
  expect(await screen.findByText("Recipients on the changed item")).toBeTruthy();
  expect(screen.queryByText("Possible links")).toBeNull();
  const recipients = within(screen.getByRole("list", { name: "Recipient links" }));
  expect(recipients.getByText("Any local type")).toBeTruthy();
  expect(recipients.getByText("Human")).toBeTruthy();
  expect(recipients.getByText("Agent")).toBeTruthy();
});

it("includes paused runtime rules, previews the draft separately, and writes the configured route", async () => {
  const w = await demoWork({ plugins: ["plug.subscriptions", "plug.agents"] });
  w.graph.ontology.plugins = {
    ...w.graph.ontology.plugins,
    "plug.subscriptions": { anchor_edges: ["in_project", "parent_project"] },
  };
  const rule = {
    id: "review",
    label: "Review tasks",
    watch: { events: ["patch_node"], node_types: ["task"] },
    paused: true,
    subscriber_id: "nikhil",
    sink: "pull",
    coalesce_ms: 30000,
    max_per_hour: 20,
  };
  const expected = vi.fn();
  queries(w, (name, args) => {
    expected(name, args);
    switch (name) {
      case "providers":
        return { providers: [provider] };
      case "directory":
        return { agents: [] };
      case "rules":
        return { rules: [] };
      case "list":
        return { subscriptions: [rule] };
      case "test":
        return { results: [{ rev: 2, matched: true, targets: [] }] };
      case "explain":
        return { rules: [{ label: "Existing", matched: true, recipients: [] }] };
      default:
        return {
          deliveries: [
            {
              ...receipt,
              node_ids: ["issue-153"],
              rule_label: "Task updates",
              reason: "provider_missing",
              status: "unroutable",
            },
          ],
        };
    }
  });
  const cmd = vi.spyOn(w.client, "command").mockResolvedValue({ revision: 5, results: [] });
  renderWork(w, <AutomationsView />);
  await screen.findByText("Paused");
  expect(expected).toHaveBeenCalledWith("list", { include_paused: true });
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(cmd).toHaveBeenCalledWith("plug.subscriptions", "resume", { id: "review", subscriber_id: "nikhil" });
  fireEvent.click(screen.getByRole("button", { name: "New rule" }));
  fireEvent.change(screen.getByLabelText("Rule name"), { target: { value: "My rule" } });
  fireEvent.change(screen.getByLabelText("Scope"), { target: { value: "project" } });
  fireEvent.change(screen.getByRole("combobox", { name: /^Project$/ }), { target: { value: "surfaces" } });
  fireEvent.click(screen.getByText("Node types · Any"));
  fireEvent.click(within(screen.getByRole("group", { name: "Node types" })).getByRole("checkbox", { name: "Task" }));
  fireEvent.click(screen.getByText("Events · Any"));
  fireEvent.click(within(screen.getByRole("group", { name: "Events" })).getByRole("checkbox", { name: "Created" }));
  fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "agent" } });
  fireEvent.click(screen.getByRole("button", { name: "{reply}" }));
  fireEvent.click(screen.getByRole("button", { name: "Test & Explain" }));
  expect(await screen.findByText("Draft matched 1 recent commit")).toBeTruthy();
  expect(screen.getByText(/Missing recipient/)).toBeTruthy();
  expect(expected).toHaveBeenCalledWith("explain", { target_id: "surfaces" });
  fireEvent.click(screen.getByRole("button", { name: "Create rule" }));
  await waitFor(() =>
    expect(cmd).toHaveBeenCalledWith(
      "plug.subscriptions",
      "subscribe",
      expect.objectContaining({
        anchor_id: "surfaces",
        sink: "pull",
        instruction: "{reply}",
        watch: { events: ["create_node"], node_types: ["task"] },
        route: {
          from: "parents",
          along: ["in_project", "parent_project"],
          recipient_edges: ["agent_manager"],
          levels: 1,
        },
      }),
      undefined,
      expect.any(String),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delivery Audit Log" }));
  expect(await screen.findByText("Not delivered")).toBeTruthy();
  expect(screen.getByRole("link").getAttribute("href")).toContain("issue-153");
});

it("shows the host for each remote route and excludes unqualified agents with no local adapter", async () => {
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"] });
  const agents = [
    { principal_id: "astra", provider: provider.id, host_id: "forge", presence: "idle" },
    { principal_id: "cody", provider: provider.id, host_id: "laptop", presence: "offline" },
    { principal_id: "nikhil", provider: provider.id },
  ];
  queries(w, (name, args) => {
    if (name === "providers") return { providers: [{ ...provider, bridge_only: true }] };
    if (name === "directory") return { agents };
    if (name === "presence") return { presence: agents.filter(a => a.principal_id === (args.principal_ids as string[])[0]) };
    return { deliveries: [] };
  });
  renderWork(w, <ProjectOverview node={w.graph.byId.get("surfaces")!} tab="overview" openProject={vi.fn()} />);
  expect(await screen.findByText(/Wakes Astra via Test provider on forge/)).toBeTruthy();
  fireEvent.keyDown(await screen.findByRole("button", { name: /Message target.*forge/ }), { key: "ArrowDown" });
  const laptop = await screen.findByRole("menuitemradio", { name: /Cody · laptop/ });
  expect(screen.queryByRole("menuitemradio", { name: /Nikhil/ })).toBeNull();
  fireEvent.click(laptop);
  expect(await screen.findByText(/Cody is offline on laptop/)).toBeTruthy();
});

async function routedDraft() {
  const refreshGraph = vi.fn();
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"], refresh: refreshGraph });
  const cmd = vi.spyOn(w.client, "command").mockResolvedValue({ revision: 2, results: [] });
  const route = { principal_id: "cody", provider: provider.id, host_id: "laptop", runtime_agent_id: "worker" };
  const state = {
    providers: [provider, { id: "other", display_name: "Other" }] as { id: string; display_name: string; bridge_only?: boolean }[],
    agents: [route] as { principal_id: string; provider: string; host_id?: string; runtime_agent_id?: string }[],
    presence: [{ ...route, presence: "idle" }] as { principal_id: string; provider: string; host_id?: string; presence: string }[],
    active: true,
  };
  const baseRpc = w.client.rpc.bind(w.client);
  vi.spyOn(w.client, "rpc").mockImplementation((method, params, ...rest) => {
    if (method === "node.get" && (params as Fields)?.node_id === "cody") {
      const node = w.graph.byId.get("cody")!;
      return Promise.resolve({ ...node, fields: { ...node.fields, active: state.active } }) as ReturnType<typeof baseRpc>;
    }
    if (method !== "plugin.query") return baseRpc(method, params, ...rest);
    const { name, params: args } = params as { name: string; params: Fields };
    if (name === "providers") return Promise.resolve({ providers: state.providers }) as ReturnType<typeof baseRpc>;
    if (name === "directory") return Promise.resolve({ agents: state.agents }) as ReturnType<typeof baseRpc>;
    if (name === "presence") {
      return Promise.resolve({
        presence: (args.principal_ids as string[])[0] === "cody" ? state.presence : [],
      }) as ReturnType<typeof baseRpc>;
    }
    return Promise.resolve({ deliveries: [] }) as ReturnType<typeof baseRpc>;
  });
  const view = renderWork(w, <ProjectOverview node={w.graph.byId.get("surfaces")!} tab="overview" openProject={vi.fn()} />);
  const refresh = (plugins = w.plugins) => act(async () => {
    view.rerenderWork({ ...w, plugins, graph: { ...w.graph, nodes: [...w.graph.nodes] } });
  });
  const pick = async (name: RegExp) => {
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Message target/ }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  };
  await pick(/Cody · laptop/);
  await screen.findByText(/Wakes Cody via Test provider on laptop/);
  const draft = screen.getByRole("textbox", { name: "Project message" }) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "Check the release" } });
  const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  const checkBlocked = () => {
    fireEvent.click(send);
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(draft, { key: "Enter", metaKey: true });
    expect(cmd).not.toHaveBeenCalled();
    expect(send.disabled).toBe(true);
    expect(screen.getByText(/Confirm the recipient/)).toBeTruthy();
    expect(draft.value).toBe("Check the release");
    expect(screen.queryByText(/Wakes Cody|Saved in Plug only/)).toBeNull();
  };
  return { cmd, route, state, refresh, refreshGraph, pick, send, checkBlocked };
}

it.each([
  ["host", { host_id: "forge" }],
  ["provider", { provider: "other" }],
  ["runtime agent", { runtime_agent_id: "replacement" }],
] as const)("requires a fresh choice when the same principal changes %s", async (_, change) => {
  const { cmd, route, state, refresh, pick, send, checkBlocked } = await routedDraft();
  const next = { ...route, ...change };
  state.agents = [next];
  state.presence = [{ ...next, presence: "offline" }];
  await refresh();
  checkBlocked();
  await pick(new RegExp("Cody · " + next.host_id));
  await screen.findByText("Cody is offline on " + next.host_id + ". Plug will keep your message here.");
  fireEvent.click(send);
  await waitFor(() => expect(cmd).toHaveBeenCalledTimes(1));
  expect(cmd.mock.calls[0][2]).toMatchObject({ to: ["cody"], initial_body: "Check the release" });
});

it.each(["directory", "discovery"])("requires explicit Plug-only consent after losing %s", async loss => {
  const { cmd, state, refresh, pick, send, checkBlocked } = await routedDraft();
  state.agents = [];
  await refresh(loss === "discovery" ? [] : undefined);
  checkBlocked();
  if (loss === "discovery") {
    expect(screen.queryByRole("button", { name: /^Message target/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use Plug discussion only" }));
  } else {
    await pick(/Plug discussion only/);
  }
  fireEvent.click(send);
  await waitFor(() => expect(cmd).toHaveBeenCalledTimes(1));
  expect(cmd.mock.calls[0][2]).toMatchObject({ to: [], initial_body: "Check the release" });
});

it.each([{ host_id: "forge" }, { principal_id: "astra" }, { provider: "other" }])(
  "blocks a contradictory presence response %o until it matches again", async change => {
    const { cmd, state, route, refresh, send, checkBlocked } = await routedDraft();
    state.presence = [{ ...route, ...change, presence: "idle" }];
    await refresh();
    checkBlocked();
    state.presence = [{ ...route, presence: "working" }];
    await refresh();
    await screen.findByText(/Currently working/);
    fireEvent.click(send);
    await waitFor(() => expect(cmd).toHaveBeenCalledTimes(1));
    expect(cmd.mock.calls[0][2]).toMatchObject({ to: ["cody"] });
  },
);

it("checks the remote binding at submit even before the next directory refresh", async () => {
  const { cmd, route, state, send, checkBlocked, pick } = await routedDraft();
  const next = { ...route, host_id: "forge" };
  state.agents = [next];
  state.presence = [{ ...next, presence: "idle" }];
  await act(async () => { fireEvent.click(send); });
  checkBlocked();
  await pick(/Cody · forge/);
  await screen.findByText(/Wakes Cody via Test provider on forge/);
  fireEvent.click(send);
  await waitFor(() => expect(cmd).toHaveBeenCalledTimes(1));
  expect(cmd.mock.calls[0][2]).toMatchObject({ to: ["cody"] });
});

it("blocks submit when the selected principal was deactivated before the graph refreshed", async () => {
  const { state, send, checkBlocked, refreshGraph } = await routedDraft();
  state.active = false;
  await act(async () => { fireEvent.click(send); });
  checkBlocked();
  expect(refreshGraph).toHaveBeenCalled();
});

it("blocks submit when the selected provider disappears before the next discovery poll", async () => {
  const { state, send, checkBlocked } = await routedDraft();
  state.providers = [{ id: "other", display_name: "Other" }];
  await act(async () => { fireEvent.click(send); });
  checkBlocked();
});

it("blocks submit when a local route's provider becomes bridge-only before submit", async () => {
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"] });
  const cmd = vi.spyOn(w.client, "command").mockResolvedValue({ revision: 2, results: [] });
  const localRoute = { principal_id: "cody", provider: provider.id, runtime_agent_id: "worker" };
  let providers: { id: string; display_name: string; bridge_only?: boolean }[] = [provider];
  queries(w, (name, args) => {
    if (name === "providers") return { providers };
    if (name === "directory") return { agents: [localRoute] };
    if (name === "presence") {
      return { presence: (args.principal_ids as string[])[0] === "cody" ? [{ ...localRoute, presence: "idle" }] : [] };
    }
    return { deliveries: [] };
  });
  renderWork(w, <ProjectOverview node={w.graph.byId.get("surfaces")!} tab="overview" openProject={vi.fn()} />);
  fireEvent.keyDown(await screen.findByRole("button", { name: /^Message target/ }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /To: Cody/ }));
  const draft = screen.getByRole("textbox", { name: "Project message" }) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "Local draft" } });
  const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  providers = [{ ...provider, bridge_only: true }];
  await act(async () => { fireEvent.click(send); });
  expect(cmd).not.toHaveBeenCalled();
  expect(send.disabled).toBe(true);
  expect(screen.getByText(/Confirm the recipient/)).toBeTruthy();
  expect(draft.value).toBe("Local draft");
});

it("blocks submit when live presence contradicts the selected host before the next poll", async () => {
  const { route, state, send, checkBlocked } = await routedDraft();
  state.presence = [{ ...route, host_id: "forge", presence: "idle" }];
  await act(async () => { fireEvent.click(send); });
  checkBlocked();
});

it("keeps each route's own host label when directory includes multiple or excluded rows for the same principal", async () => {
  const w = await demoWork({ plugins: ["plug.agents", "plug.subscriptions"] });
  const agents = [
    { principal_id: "cody", provider: provider.id, host_id: "laptop", runtime_agent_id: "w1", presence: "idle" },
    { principal_id: "cody", provider: provider.id, host_id: "forge", runtime_agent_id: "w2", presence: "working" },
    { principal_id: "cody", provider: provider.id, runtime_agent_id: "legacy", presence: "idle" },
  ];
  queries(w, (name, args) => {
    if (name === "providers") return { providers: [{ ...provider, bridge_only: true }] };
    if (name === "directory") return { agents };
    if (name === "presence") return { presence: agents.filter(a => a.principal_id === (args.principal_ids as string[])[0]) };
    return { deliveries: [] };
  });
  renderWork(w, <ProjectOverview node={w.graph.byId.get("surfaces")!} tab="overview" openProject={vi.fn()} />);
  fireEvent.keyDown(await screen.findByRole("button", { name: /^Message target/ }), { key: "ArrowDown" });
  expect(await screen.findByRole("menuitemradio", { name: /To: Cody · laptop/ })).toBeTruthy();
  expect(await screen.findByRole("menuitemradio", { name: /To: Cody · forge/ })).toBeTruthy();
  expect(screen.queryByRole("menuitemradio", { name: /^To: Cody$/ })).toBeNull();
});
