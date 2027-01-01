import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { PlugClient, PlugError } from "../api/plugClient";
import { apply } from "../model";
import { StateSelect } from "../components/StateSelect";
import DeclarativeRenderer from "../surfaces/DeclarativeRenderer";
import Detail from "../surfaces/Detail";
import IssueViews from "../surfaces/IssueViews";
import ProjectOverview from "../surfaces/ProjectOverview";
import { Timeline } from "../surfaces/Reviews";
import type { Work } from "../workspace";
import { demoWork, renderWork } from "./harness";

const stateLabel = "State for Build the interactive board renderer";

it("changes task state through a permitted action in detail without patching state", async () => {
  const work = await demoWork();
  const command = vi.spyOn(work.client, "command");
  const rpc = vi.spyOn(work.client, "rpc");
  renderWork(work, <DeclarativeRenderer
    spec={{ kind: "detail", node_type: "task", actions: ["submit_review"] }}
    target="issue-145"
  />);
  const select = screen.getByLabelText(stateLabel);
  expect(within(select).getAllByRole("option").map(o => o.textContent)).toEqual([
    "In progress", "In review",
  ]);
  fireEvent.change(select, { target: { value: "in_review" } });
  await waitFor(() => expect(command).toHaveBeenCalledWith("std.state_machine", "transition", {
    node_id: "issue-145", action: "submit_review", to_state: "in_review",
  }));
  expect(rpc.mock.calls.some(([method]) => method === "tx.apply")).toBe(false);
});

it("leaves read-only, terminal and non-workflow items as plain badges in the drawer", async () => {
  const work = await demoWork();
  const task = work.graph.byId.get("issue-145")!;
  const actor = work.session.actor!;
  const { rerenderWork } = renderWork({
    ...work, session: { actor: { ...actor, caveats: { allowed_actions: ["read_node"] } } },
  }, <Detail node={task} />);
  expect(screen.getByText("In progress")).toBeTruthy();
  expect(screen.queryByLabelText(stateLabel)).toBeNull();
  rerenderWork(work, <Detail node={work.graph.byId.get("issue-151")!} />);
  expect(screen.getByText("Done")).toBeTruthy();
  expect(screen.queryByLabelText(/^State for /)).toBeNull();
  rerenderWork(work, <Detail node={work.graph.byId.get("m3")!} />);
  expect(screen.queryByLabelText(/^State for /)).toBeNull();
});

it("does not offer a blocked action, survives a failed guard check and retries", async () => {
  const work = await demoWork({ client: new PlugClient("disposable") });
  const rpc = vi.spyOn(work.client, "rpc")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ actions: [
      { plugin_id: "std.state_machine", action: "submit_review", available: true },
      { plugin_id: "std.state_machine", action: "block", available: false },
      { plugin_id: "other", action: "block", available: true },
    ] });
  renderWork(work, <StateSelect node={work.graph.byId.get("issue-145")!} detail />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry loading states" }));
  const select = await screen.findByLabelText(stateLabel);
  expect(rpc).toHaveBeenCalledWith("node.actions", { node_id: "issue-145" });
  expect(within(select).queryByRole("option", { name: "Blocked" })).toBeNull();
  expect(within(select).getByRole("option", { name: "In review" })).toBeTruthy();
});

it("blocks repeated changes while saving and preserves the previous state on rejection", async () => {
  let finish!: (ok: boolean) => void;
  const work = await demoWork({ run: () => new Promise(resolve => { finish = resolve; }) });
  renderWork(work, <Detail node={work.graph.byId.get("issue-145")!} />);
  const select = screen.getByLabelText(stateLabel) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: "blocked" } });
  expect(select.disabled).toBe(true);
  await act(async () => finish(false));
  expect(select.value).toBe("in_progress");
  expect(select.disabled).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain("Could not change state");
});

async function interruptedTransition(error: Error) {
  const failures: unknown[] = [];
  const refresh = vi.fn();
  const work = await demoWork({ refresh, run: async action => {
    try { await action(); refresh(); return true; }
    catch (e) { failures.push(e); return false; }
  } });
  const task = work.graph.byId.get("issue-145")!;
  const command = vi.spyOn(work.client, "command").mockRejectedValue(error);
  const rpc = vi.spyOn(work.client, "rpc");
  const { rerenderWork } = renderWork(work, <StateSelect node={task} detail />);
  const select = screen.getByLabelText(stateLabel) as HTMLSelectElement;
  const change = () => fireEvent.change(select, { target: { value: "in_review" } });
  return { task, command, rpc, refresh, select, change, failures,
    show: (node: typeof task) => rerenderWork(work, <StateSelect node={node} detail />) };
}

it("checks the current task after a lost response and never replays the transition", async () => {
  const view = await interruptedTransition(new PlugError("Bad gateway", "invalid_response", 502));
  const { task, select, command, rpc } = view;
  const updated = { ...task, rev: task.rev + 1, fields: { ...task.fields, state: "in_review" } };
  let finish!: (value: typeof updated) => void;
  rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  view.change();
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("node.get", { node_id: task.id }));
  expect(select.disabled).toBe(true);
  view.change();
  await act(async () => finish(updated));
  expect(command).toHaveBeenCalledOnce();
  expect(rpc).toHaveBeenCalledOnce();
  expect(view.failures).toEqual([]);
  expect(view.refresh).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(select.value).toBe("in_progress");
  view.show(updated);
  expect(select.value).toBe("in_review");
});

it.each(["unchanged", "stale", "different space", "different task", "different type", "different state", "offline"])(
  "reports an uncertain transition when the read is %s", async reason => {
    const view = await interruptedTransition(new TypeError("Connection lost"));
    const { task, rpc } = view;
    if (reason === "offline") rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
    else rpc.mockResolvedValueOnce({
      ...task,
      rev: reason === "stale" ? task.rev : task.rev + 1,
      space_id: reason === "different space" ? "elsewhere" : view.task.space_id,
      id: reason === "different task" ? "issue-146" : task.id,
      node_type: reason === "different type" ? "project" : task.node_type,
      fields: { ...task.fields, state: reason === "unchanged" ? "in_progress" :
        reason === "different state" ? "blocked" : "in_review" },
    });
    view.change();
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not confirm/i);
    expect(view.failures[0]).toHaveProperty("message", expect.stringMatching(/could not confirm/i));
    expect(view.refresh).toHaveBeenCalledOnce();
    expect(view.command).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledOnce();
    expect(view.select.value).toBe("in_progress");
    expect(view.select.disabled).toBe(false);
    view.show({ ...task, rev: task.rev + 1 });
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

it.each([new PlugError("Not allowed", "invalid_response", 403), new PlugError("Guard failed", -32000, 200)])(
  "keeps a definitive rejection and clears its warning on a different task (%s)", async error => {
    const view = await interruptedTransition(error);
    view.change();
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not change state/i);
    expect(view.failures).toEqual([error]);
    expect(view.rpc).not.toHaveBeenCalled();
    expect(view.refresh).not.toHaveBeenCalled();
    view.show({ ...view.task, id: "issue-146" });
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

it("patches only project health when the note is a description fallback", async () => {
  const work = await demoWork({ project: "identity" });
  const project = work.graph.byId.get("identity")!;
  const rpc = vi.spyOn(work.client, "rpc");
  renderWork(work, <ProjectOverview node={project} tab="overview" openProject={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit status" }));
  fireEvent.change(screen.getByLabelText("Project health"), { target: { value: "at_risk" } });
  fireEvent.click(screen.getByRole("button", { name: "Save status" }));
  await screen.findByRole("button", { name: "Edit status" });
  expect(rpc).toHaveBeenCalledWith("tx.apply", expect.objectContaining({
    changeset: {
      expect: [{ target: project.id, rev: project.rev }],
      ops: [{ op: "patch_node", target: project.id, fields: { status_health: "at_risk" } }],
    },
  }));
});

it("saves a note and schema-defined health atomically, retaining the draft on conflict", async () => {
  const work = await demoWork({ project: "identity", run: async action => {
    try { await action(); return true; } catch { return false; }
  } });
  const project = work.graph.byId.get("identity")!;
  const rev = project.rev;
  work.graph.ontology.node_types.project.fields_schema.properties!.status_health = {
    oneOf: [{ const: "hold", title: "On hold" }, { const: "old", deprecated: true }],
  };
  const rpc = vi.spyOn(work.client, "rpc");
  renderWork(work, <ProjectOverview node={project} tab="overview" openProject={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit status" }));
  const health = screen.getByLabelText("Project health") as HTMLSelectElement;
  const note = screen.getByLabelText("Project status note") as HTMLTextAreaElement;
  expect(within(health).getByText("On hold")).toBeTruthy();
  expect(within(health).queryByText("Old")).toBeNull();
  fireEvent.change(health, { target: { value: "hold" } });
  fireEvent.change(note, { target: { value: "Waiting on review" } });
  rpc.mockRejectedValueOnce(new Error("Revision changed"));
  const save = screen.getByRole("button", { name: "Save status" }) as HTMLButtonElement;
  fireEvent.click(save);
  await waitFor(() => expect(save.disabled).toBe(false));
  expect(work.refresh).toHaveBeenCalledOnce();
  expect(health.value).toBe("hold");
  expect(note.value).toBe("Waiting on review");
  expect(rpc).toHaveBeenCalledWith("tx.apply", expect.objectContaining({
    changeset: {
      expect: [{ target: project.id, rev }],
      ops: [{ op: "patch_node", target: project.id,
        fields: { status_health: "hold", status_note: "Waiting on review" } }],
    },
  }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("Project health")).toBeNull();
});

it("keeps notes editable without inventing health choices for other ontologies", async () => {
  const work = await demoWork({ project: "identity" });
  delete work.graph.ontology.node_types.project.fields_schema.properties!.status_health;
  renderWork(work, <ProjectOverview node={work.graph.byId.get("identity")!} tab="overview" openProject={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit status" }));
  expect(screen.getByLabelText("Project status note")).toBeTruthy();
  expect(screen.queryByLabelText("Project health")).toBeNull();
});

it("respects archived states, named machines and distinct actions to the same state", async () => {
  const work = await demoWork();
  const task = work.graph.byId.get("issue-145")!;
  const config = work.graph.ontology.node_types.task.compose![0];
  config.config = { machines: {
    approval: { field: "approval", states: { in_progress: {} }, transitions: [{ action: "reject", to: "rejected" }] },
    workflow: {
      field: "state", states: { in_progress: { archived: true }, in_review: {}, blocked: {} },
      transitions: [
        { action: "block", to: "blocked" },
        { action: "submit_review", from: ["in_progress"], to: "in_review" },
        { action: "request_review", from: ["in_progress"], to: "in_review" },
      ],
    },
  } };
  const command = vi.spyOn(work.client, "command").mockResolvedValue({ revision: 2, results: [] });
  renderWork(work, <Detail node={task} />);
  const select = screen.getByLabelText(stateLabel) as HTMLSelectElement;
  expect(Array.from(select.options).map(o => o.text)).toEqual([
    "In progress", "In review · Submit review", "In review · Request review",
  ]);
  select.selectedIndex = 2;
  fireEvent.change(select);
  await waitFor(() => expect(command).toHaveBeenCalledWith("std.state_machine", "transition", {
    node_id: task.id, action: "request_review", machine: "workflow", to_state: "in_review",
  }));
});

async function projectEditor(initial: Record<string, string> = {}) {
  const work = await demoWork({ project: "identity" });
  const project = work.graph.byId.get("identity")!;
  const writer = new PlugClient(work.client.space, work.client.demo);
  const rpc = vi.spyOn(work.client, "rpc");
  const update = async (fields: Record<string, string>) => {
    await apply(writer, [{ op: "patch_node", target: project.id, fields }]);
    return writer.rpc("node.get", { node_id: project.id });
  };
  const view = (node: typeof project) => <ProjectOverview node={node} tab="overview" openProject={vi.fn()} />;
  const { rerenderWork } = renderWork(work, view(Object.keys(initial).length ? await update(initial) : project));
  fireEvent.click(screen.getByRole("button", { name: "Edit status" }));
  return {
    project, rpc, writer,
    note: screen.getByLabelText("Project status note") as HTMLTextAreaElement,
    health: screen.getByLabelText("Project health") as HTMLSelectElement,
    save: screen.getByRole("button", { name: "Save status" }) as HTMLButtonElement,
    incoming: async (fields: Record<string, string>) => {
      const latest = await update(fields);
      rerenderWork(work, view(latest));
      return latest;
    },
  };
}

it("follows changes to untouched status fields and saves the draft against the latest revision", async () => {
  const { project, rpc, note, health, save, incoming } = await projectEditor();
  fireEvent.change(note, { target: { value: "New plan" } });
  const latest = await incoming({ status_health: "paused" });
  expect(health.value).toBe("paused");
  fireEvent.click(save);
  await screen.findByRole("button", { name: "Edit status" });
  expect(rpc).toHaveBeenCalledWith("tx.apply", expect.objectContaining({
    changeset: {
      expect: [{ target: project.id, rev: latest.rev }],
      ops: [{ op: "patch_node", target: project.id, fields: { status_note: "New plan" } }],
    },
  }));
});

it("requires a choice for each conflicting field and checks again if the saved value changes", async () => {
  const { project, rpc, writer, health, note, save, incoming } = await projectEditor({
    status_note: "Original", status_health: "on_track",
  });
  fireEvent.change(health, { target: { value: "at_risk" } });
  fireEvent.change(note, { target: { value: "My update" } });
  await incoming({ status_note: "New update", status_health: "paused" });
  expect(save.disabled).toBe(true);
  expect(note.value).toBe("My update");
  expect(health.value).toBe("at_risk");
  expect(screen.getByText("New update")).toBeTruthy();
  fireEvent.submit(save.form!);
  fireEvent.click(screen.getByRole("button", { name: "Use saved health" }));
  expect(health.value).toBe("paused");
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Keep my note" }));
  expect(save.disabled).toBe(false);
  const latest = await incoming({ status_note: "Another change" });
  expect(save.disabled).toBe(true);
  expect(screen.getByText("Another change")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep my note" }));
  expect(rpc.mock.calls.some(([method]) => method === "tx.apply")).toBe(false);
  fireEvent.click(save);
  await screen.findByRole("button", { name: "Edit status" });
  expect((await writer.rpc("node.get", { node_id: project.id })).fields).toMatchObject({
    status_note: "My update", status_health: "paused",
  });
  expect(rpc).toHaveBeenCalledWith("tx.apply", expect.objectContaining({
    changeset: {
      expect: [{ target: project.id, rev: latest.rev }],
      ops: [{ op: "patch_node", target: project.id, fields: { status_note: "My update" } }],
    },
  }));
});

it("does not revive a draft that was already saved by another writer", async () => {
  const { note, save, incoming } = await projectEditor({ status_note: "Initial plan" });
  fireEvent.change(note, { target: { value: "Revised plan" } });
  await incoming({ status_note: "Revised plan" });
  expect(save.disabled).toBe(true);
  await incoming({ status_note: "Initial plan" });
  expect(note.value).toBe("Initial plan");
  expect(save.disabled).toBe(true);
});

it("labels the description fallback and opens an empty status note", async () => {
  const work = await demoWork({ project: "identity" });
  const project = work.graph.byId.get("identity")!;
  const description = String(project.fields.description);
  renderWork(work, <ProjectOverview node={project} tab="overview" openProject={vi.fn()} />);
  const card = within(screen.getByRole("region", { name: "Project status" }));
  expect(card.getByText(description)).toBeTruthy();
  expect(card.getByText("Project description")).toBeTruthy();
  fireEvent.click(card.getByRole("button", { name: "Edit status" }));
  expect((card.getByLabelText("Project status note") as HTMLTextAreaElement).value).toBe("");
  expect((card.getByRole("button", { name: "Save status" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps an unsaved note when the description changes to the same text and back", async () => {
  const { project, writer, note, save, incoming } = await projectEditor();
  fireEvent.change(note, { target: { value: "Ready for review" } });
  await incoming({ description: "Ready for review" });
  expect(save.disabled).toBe(false);
  await incoming({ description: "New project description" });
  expect(note.value).toBe("Ready for review");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(save);
  await screen.findByRole("button", { name: "Edit status" });
  expect((await writer.rpc("node.get", { node_id: project.id })).fields).toMatchObject({
    description: "New project description", status_note: "Ready for review",
  });
});

it("recognizes a cleared note even when its previous text matches the description", async () => {
  const { note, save, incoming } = await projectEditor({ description: "Initial plan", status_note: "Initial plan" });
  fireEvent.change(note, { target: { value: "My new plan" } });
  await incoming({ status_note: "" });
  expect(save.disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("The saved note was cleared");
  expect(note.value).toBe("My new plan");
  fireEvent.click(screen.getByRole("button", { name: "Use empty note" }));
  expect(note.value).toBe("");
  expect(save.disabled).toBe(true);
});

it("preserves Markdown indentation and trailing newlines when editing a saved note", async () => {
  const markdown = "    deploy --check\n";
  const { note, save, incoming } = await projectEditor({ status_note: markdown });
  expect(note.value).toBe(markdown);
  fireEvent.change(note, { target: { value: markdown.trim() } });
  expect(save.disabled).toBe(false);
  await incoming({ status_note: markdown.trim() });
  expect(save.disabled).toBe(true);
});

async function statusAccess(check: () => Promise<void>) {
  const work = await demoWork({ project: "identity", client: new PlugClient("disposable") });
  const project = work.graph.byId.get("identity")!;
  const rpc = vi.spyOn(work.client, "rpc").mockImplementation(async (method, params) => {
    if (method === "tx.apply" && "dry_run" in params && params.dry_run) return check();
    if (method === "history.list") return { entries: [] };
    throw new Error("Unexpected request");
  });
  const view = (rev: number, tab: "overview" | "work" = "overview") => (
    <ProjectOverview node={{ ...project, rev }} tab={tab} openProject={vi.fn()} />
  );
  const { rerenderWork } = renderWork(work, view(10));
  return {
    update: (rev: number, tab?: "overview" | "work") => rerenderWork(work, view(rev, tab)),
    checks: () => rpc.mock.calls.filter(([method]) => method === "tx.apply").map(([, p]) => p),
  };
}

const retryAccess = { name: "Retry permission check" };

it("recovers a project status check after a 502 without making a write", async () => {
  const probe = vi.fn().mockRejectedValueOnce(new PlugError("bad gateway", "invalid_response", 502))
    .mockResolvedValueOnce(undefined);
  const { checks } = await statusAccess(probe);
  fireEvent.click(await screen.findByRole("button", retryAccess));
  await screen.findByRole("button", { name: "Edit status" });
  expect(checks()).toEqual([expect.objectContaining({ dry_run: true }), expect.objectContaining({ dry_run: true })]);
  expect(screen.queryByRole("button", retryAccess)).toBeNull();
});

it("retains an open status draft and blocks saving while a permission retry is in flight", async () => {
  let finish!: () => void;
  const probe = vi.fn().mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new TypeError("network unavailable"))
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const { update, checks } = await statusAccess(probe);
  fireEvent.click(await screen.findByRole("button", { name: "Edit status" }));
  const note = screen.getByLabelText("Project status note") as HTMLTextAreaElement;
  const save = screen.getByRole("button", { name: "Save status" }) as HTMLButtonElement;
  fireEvent.change(note, { target: { value: "Draft still here" } });
  update(11);
  fireEvent.click(await screen.findByRole("button", retryAccess));
  expect(save.disabled).toBe(true);
  fireEvent.submit(save.form!);
  expect(note.value).toBe("Draft still here");
  expect(checks()).toHaveLength(3);
  expect(checks()[2]).toMatchObject({ dry_run: true, changeset: { expect: [{ target: "identity", rev: 11 }] } });
  await act(async () => finish());
  expect(save.disabled).toBe(false);
  expect(note.value).toBe("Draft still here");
});

it("ignores a late retry success after a newer revision denies editing", async () => {
  let finish!: () => void;
  const probe = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new PlugError("Forbidden", -32000, 200, { code: "forbidden" }));
  const { update } = await statusAccess(probe);
  fireEvent.click(await screen.findByRole("button", retryAccess));
  update(11);
  await waitFor(() => expect(probe).toHaveBeenCalledTimes(3));
  await act(async () => finish());
  expect(screen.queryByRole("button", retryAccess)).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit status" })).toBeNull();
});

it("keeps a denied draft visible without retrying the permission denial", async () => {
  const { update } = await statusAccess(vi.fn().mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new PlugError("Forbidden", "invalid_response", 403)));
  fireEvent.click(await screen.findByRole("button", { name: "Edit status" }));
  const note = screen.getByLabelText("Project status note") as HTMLTextAreaElement;
  fireEvent.change(note, { target: { value: "Unsent" } });
  update(11);
  await screen.findByText("Status editing is unavailable.");
  expect(screen.queryByRole("button", retryAccess)).toBeNull();
  expect(note.value).toBe("Unsent");
  expect((screen.getByRole("button", { name: "Save status" }) as HTMLButtonElement).disabled).toBe(true);
});

async function tabEditor(overrides?: Partial<Work>) {
  const work = await demoWork({ project: "identity", ...overrides });
  const project = work.graph.byId.get("identity")!;
  const view = (tab: "overview" | "work", node = project) =>
    <ProjectOverview node={node} tab={tab} openProject={vi.fn()} />;
  const { rerenderWork } = renderWork(work, view("overview"));
  const note = () => screen.getByLabelText("Project status note") as HTMLTextAreaElement;
  const health = () => screen.getByLabelText("Project health") as HTMLSelectElement;
  const save = () => screen.getByRole("button", { name: "Save status" }) as HTMLButtonElement;
  fireEvent.click(screen.getByRole("button", { name: "Edit status" }));
  fireEvent.change(note(), { target: { value: "Review the plan" } });
  return {
    work, project, note, health, save,
    show: (tab: "overview" | "work", node = project, context = work) =>
      rerenderWork(context, view(tab, node)),
  };
}

async function interruptedStatus(error: Error = new PlugError("Bad gateway", "invalid_response", 502)) {
  const rejected: unknown[] = [];
  const view = await tabEditor({ run: async action => {
    try { await action(); return true; }
    catch (e) { rejected.push(e); return false; }
  } });
  fireEvent.change(view.health(), { target: { value: "at_risk" } });
  const { project } = view;
  const saved = {
    ...project, rev: project.rev + 1,
    fields: { ...project.fields, status_note: "Review the plan", status_health: "at_risk" },
  };
  const rpc = vi.spyOn(view.work.client, "rpc").mockRejectedValueOnce(error);
  // Returning to Overview also refreshes the discussion edges.
  const requests = () => rpc.mock.calls.map(([method]) => method).filter(method => method !== "edge.list");
  return { ...view, rpc, saved, rejected, requests };
}

it("checks a lost project save once, locking the draft across tabs until both fields match", async () => {
  const { rpc, saved, save, note, show, rejected, requests } = await interruptedStatus();
  let finish!: (node: typeof saved) => void;
  rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(save());
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("node.get", { node_id: saved.id }));
  show("work");
  show("overview");
  expect(save().disabled).toBe(true);
  expect(note().disabled).toBe(true);
  fireEvent.submit(save().form!);
  await act(async () => finish(saved));
  expect(requests()).toEqual(["tx.apply", "node.get"]);
  expect(rejected).toEqual([]);
  expect(screen.queryByLabelText("Project status note")).toBeNull();
  show("overview", saved);
  expect(screen.getByText("Review the plan")).toBeTruthy();
});

it.each(["note", "health"])("keeps the draft if a read confirms only the %s", async match => {
  const { rpc, saved, save, note, health } = await interruptedStatus(new TypeError("Connection lost"));
  rpc.mockResolvedValueOnce({ ...saved, fields: {
    ...saved.fields, ...(match === "note" ? { status_health: "on_track" } : { status_note: "Another note" }),
  } });
  fireEvent.click(save());
  expect((await screen.findByRole("alert")).textContent).toMatch(/review your draft/i);
  expect(note().value).toBe("Review the plan");
  expect(health().value).toBe("at_risk");
  expect(save().disabled).toBe(false);
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(["tx.apply", "node.get"]);
});

it.each(["unreachable", "wrong project", "wrong space", "wrong type", "old revision"])(
  "only rechecks saved status after a failed save and a read that is %s", async reason => {
    const { rpc, saved, save, show, note, health, project, requests } = await interruptedStatus();
    if (reason === "unreachable") rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
    else rpc.mockResolvedValueOnce({
      ...saved, id: reason === "wrong project" ? "other" : project.id,
      space_id: reason === "wrong space" ? "another" : "demo",
      node_type: reason === "wrong type" ? "task" : project.node_type,
      rev: reason === "old revision" ? project.rev - 1 : saved.rev,
    });
    fireEvent.click(save());
    await screen.findByRole("button", { name: "Check saved status" });
    show("work");
    show("overview");
    expect(save().disabled).toBe(true);
    expect(note().value).toBe("Review the plan");
    expect(health().value).toBe("at_risk");
    fireEvent.submit(save().form!);
    rpc.mockResolvedValueOnce(saved);
    fireEvent.click(screen.getByRole("button", { name: "Check saved status" }));
    await screen.findByRole("button", { name: "Edit status" });
    expect(requests()).toEqual(["tx.apply", "node.get", "node.get"]);
  },
);

it.each(["during", "after"])("retires the interrupted save when both fields arrive %s verification", async when => {
  const { rpc, saved, save, show, requests } = await interruptedStatus();
  let fail!: () => void;
  rpc.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new TypeError("Offline")); }));
  fireEvent.click(save());
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("node.get", { node_id: saved.id }));
  if (when === "during") show("overview", saved);
  await act(async () => fail());
  if (when === "after") {
    await screen.findByRole("button", { name: "Check saved status" });
    show("overview", saved);
  }
  await screen.findByRole("button", { name: "Edit status" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(requests()).toEqual(["tx.apply", "node.get"]);
});

it("keeps the draft on a definitive project denial without treating it as a lost response", async () => {
  const error = new PlugError("Forbidden", "invalid_response", 403);
  const { rpc, save, note, rejected } = await interruptedStatus(error);
  fireEvent.click(save());
  await waitFor(() => expect(rejected).toEqual([error]));
  expect(note().value).toBe("Review the plan");
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(["tx.apply"]);
  expect(screen.queryByRole("button", { name: "Check saved status" })).toBeNull();
});

it("keeps note and health drafts across project tabs without writing until Save", async () => {
  const { work, project, note, health, save, show } = await tabEditor();
  const rpc = vi.spyOn(work.client, "rpc");
  fireEvent.change(health(), { target: { value: "at_risk" } });
  show("work");
  expect(screen.queryByLabelText("Project status note")).toBeNull();
  show("overview");
  expect(note().value).toBe("Review the plan");
  expect(health().value).toBe("at_risk");
  expect(rpc.mock.calls.some(([method]) => method === "tx.apply")).toBe(false);
  fireEvent.click(save());
  await screen.findByRole("button", { name: "Edit status" });
  expect(rpc).toHaveBeenCalledWith("tx.apply", expect.objectContaining({
    changeset: {
      expect: [{ target: project.id, rev: project.rev }],
      ops: [{ op: "patch_node", target: project.id, fields: { status_note: "Review the plan", status_health: "at_risk" } }],
    },
  }));
  show("work");
  show("overview");
  expect(screen.queryByLabelText("Project status note")).toBeNull();
});

it("checks for conflicting updates received on Tasks and clears the draft on Cancel", async () => {
  const { project, note, save, show } = await tabEditor();
  show("work");
  const changed = { ...project, rev: project.rev + 1, fields: { ...project.fields, status_note: "New plan" } };
  show("overview", changed);
  expect(note().value).toBe("Review the plan");
  expect(screen.getByText("New plan")).toBeTruthy();
  expect(save().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  show("work", changed);
  show("overview", changed);
  expect(screen.queryByLabelText("Project status note")).toBeNull();
});

it("retires matched edits even when the note is saved then changed again on another tab", async () => {
  const { project, note, save, show } = await tabEditor();
  show("work");
  show("work", { ...project, rev: project.rev + 1, fields: { ...project.fields, status_note: "Review the plan" } });
  show("work", { ...project, rev: project.rev + 2 });
  show("overview", { ...project, rev: project.rev + 2 });
  expect(note().value).toBe("");
  expect(save().disabled).toBe(true);
});

it("keeps Save locked across tab switches and restores the draft after rejection", async () => {
  let finish!: (ok: boolean) => void;
  const run = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const { note, save, show } = await tabEditor({ run });
  fireEvent.click(save());
  show("work");
  show("overview");
  expect(note().disabled).toBe(true);
  expect(save().disabled).toBe(true);
  fireEvent.submit(save().form!);
  expect(run).toHaveBeenCalledTimes(1);
  await act(async () => finish(false));
  expect(note().value).toBe("Review the plan");
  expect(save().disabled).toBe(false);
});

it.each(["project", "space", "actor"] as const)("drops the status draft when the %s changes", async change => {
  const { project, work, show } = await tabEditor();
  const next = { ...work };
  if (change === "space") next.client = new PlugClient("other", work.client.demo);
  if (change === "actor") next.session = { actor: { ...work.session.actor!, id: "another" } };
  show("overview", change === "project" ? work.graph.byId.get("runtime")! : project, next);
  expect(screen.queryByLabelText("Project status note")).toBeNull();
  show("overview");
  expect(screen.queryByLabelText("Project status note")).toBeNull();
});

it("rechecks permission on return before allowing an existing draft to be saved", async () => {
  const probe = vi.fn().mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new PlugError("Forbidden", -32000, 200, { code: "forbidden" }));
  const { update, checks } = await statusAccess(probe);
  fireEvent.click(await screen.findByRole("button", { name: "Edit status" }));
  fireEvent.change(screen.getByLabelText("Project status note"), { target: { value: "Still local" } });
  update(10, "work");
  expect(probe).toHaveBeenCalledTimes(1);
  update(10, "overview");
  await screen.findByText("Status editing is unavailable.");
  const save = screen.getByRole("button", { name: "Save status" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  expect((screen.getByLabelText("Project status note") as HTMLTextAreaElement).value).toBe("Still local");
  fireEvent.submit(save.form!);
  expect(checks()).toEqual([expect.objectContaining({ dry_run: true }), expect.objectContaining({ dry_run: true })]);
});

it("rechecks the submitted status after further edits and preserves follow-up draft changes when confirmed", async () => {
  const { rpc, saved, save, note, health, show, requests } = await interruptedStatus();
  rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
  fireEvent.click(save());
  await screen.findByRole("button", { name: "Check saved status" });

  fireEvent.change(note(), { target: { value: "Review the plan — v2" } });
  rpc.mockResolvedValueOnce(saved);
  fireEvent.click(screen.getByRole("button", { name: "Check saved status" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Check saved status" })).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(note().value).toBe("Review the plan — v2");

  show("overview", saved);
  expect(health().value).toBe("at_risk");
  fireEvent.click(screen.getByRole("button", { name: "Keep my note" }));
  expect(save().disabled).toBe(false);
  expect(requests()).toEqual(["tx.apply", "node.get", "node.get"]);

  rpc.mockResolvedValueOnce({ rev: saved.rev + 1, results: [] });
  fireEvent.click(save());
  await screen.findByRole("button", { name: "Edit status" });
  expect(rpc).toHaveBeenLastCalledWith("tx.apply", expect.objectContaining({
    changeset: {
      expect: [{ target: saved.id, rev: saved.rev }],
      ops: [{ op: "patch_node", target: saved.id, fields: { status_note: "Review the plan — v2" } }],
    },
  }));
});

it("keeps Check saved status available when reverted while unconfirmed and unlocks fresh edits once settled", async () => {
  const { rpc, project, save, note, health, requests } = await interruptedStatus();
  rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
  fireEvent.click(save());
  await screen.findByRole("button", { name: "Check saved status" });

  fireEvent.change(note(), { target: { value: "" } });
  fireEvent.change(health(), { target: { value: "" } });
  const check = screen.getByRole("button", { name: "Check saved status" });
  expect(save().disabled).toBe(true);

  rpc.mockResolvedValueOnce(project);
  fireEvent.click(check);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Check saved status" })).toBeNull());
  fireEvent.change(note(), { target: { value: "Fresh update" } });
  expect(save().disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(requests()).toEqual(["tx.apply", "node.get", "node.get"]);
});

it("settles an unconfirmed save when a conflicting revision arrives and unlocks Save after resolution", async () => {
  const { rpc, project, save, note, health, show } = await interruptedStatus();
  rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
  fireEvent.click(save());
  await screen.findByRole("button", { name: "Check saved status" });

  const conflict = {
    ...project,
    rev: project.rev + 1,
    fields: { ...project.fields, status_note: "Another note", status_health: "off_track" },
  };
  show("overview", conflict);
  expect(screen.queryByRole("button", { name: "Check saved status" })).toBeNull();
  expect(save().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Keep my note" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep my choice" }));
  expect(note().value).toBe("Review the plan");
  expect(health().value).toBe("at_risk");
  expect(save().disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("settles an unconfirmed save when an unrelated revision advances the project", async () => {
  const { rpc, project, save, show } = await interruptedStatus();
  rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
  fireEvent.click(save());
  await screen.findByRole("button", { name: "Check saved status" });

  const renamed = { ...project, rev: project.rev + 1, fields: { ...project.fields, name: "Renamed" } };
  show("overview", renamed);
  expect(screen.queryByRole("button", { name: "Check saved status" })).toBeNull();
  expect(screen.getByRole("alert").textContent).toMatch(/review your draft/i);
  expect(save().disabled).toBe(false);
});

it("does not resurrect an unconfirmed save when a newer revision arrives during a failed recheck", async () => {
  const { rpc, project, save, show } = await interruptedStatus();
  rpc.mockRejectedValueOnce(new TypeError("Disconnected"));
  fireEvent.click(save());
  const check = await screen.findByRole("button", { name: "Check saved status" });

  let fail!: () => void;
  rpc.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new TypeError("Offline")); }));
  fireEvent.click(check);
  await waitFor(() => expect(rpc.mock.calls.filter(([m]) => m === "node.get")).toHaveLength(2));

  const conflict = {
    ...project,
    rev: project.rev + 1,
    fields: { ...project.fields, status_note: "Another note" },
  };
  show("overview", conflict);
  await act(async () => fail());
  expect(screen.queryByRole("button", { name: "Check saved status" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Keep my note" }));
  expect(save().disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("clears the stale differs warning after resolving a conflict from an interrupted save", async () => {
  const { rpc, saved, save, show } = await interruptedStatus(new TypeError("Connection lost"));
  const conflict = { ...saved, fields: { ...saved.fields, status_note: "Another note" } };
  rpc.mockResolvedValueOnce(conflict);
  fireEvent.click(save());
  expect((await screen.findByRole("alert")).textContent).toMatch(/review your draft/i);

  show("overview", conflict);
  fireEvent.click(screen.getByRole("button", { name: "Keep my note" }));
  expect(save().disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("blocks duplicate transitions across board drops and remounted selectors while one is in flight", async () => {
  let finish!: () => void;
  const work = await demoWork();
  const task = work.graph.byId.get("issue-145")!;
  const command = vi.spyOn(work.client, "command").mockImplementation(
    () => new Promise(resolve => { finish = () => resolve({ revision: task.rev + 1, results: [] }); }),
  );
  const { rerenderWork } = renderWork(work, <>
    <IssueViews spec={{ kind: "board", node_type: "task" }} />
    <StateSelect key="detail-1" node={task} detail />
  </>);
  const selects = () => screen.getAllByLabelText(stateLabel) as HTMLSelectElement[];
  expect(selects()).toHaveLength(2);
  fireEvent.change(selects()[1], { target: { value: "in_review" } });
  expect(command).toHaveBeenCalledTimes(1);
  expect(selects().every(s => s.disabled)).toBe(true);

  const reviewColumn = screen.getByRole("region", { name: "In Review" });
  fireEvent.drop(reviewColumn, {
    dataTransfer: { getData: () => task.id, types: ["text/plug-node"] },
  });
  expect(command).toHaveBeenCalledTimes(1);

  rerenderWork(work, <>
    <IssueViews spec={{ kind: "board", node_type: "task" }} />
    <StateSelect key="detail-2" node={task} detail />
  </>);
  expect(selects().every(s => s.disabled)).toBe(true);
  await act(async () => finish());
  expect(selects().every(s => !s.disabled)).toBe(true);
});

it("does not lock a different task or space while another task transition is in flight", async () => {
  let finish!: () => void;
  const work = await demoWork();
  const first = work.graph.byId.get("issue-145")!;
  const second = work.graph.byId.get("issue-146")!;
  vi.spyOn(work.client, "command").mockImplementation(
    () => new Promise(resolve => { finish = () => resolve({ revision: first.rev + 1, results: [] }); }),
  );
  const { rerenderWork } = renderWork(work, <StateSelect node={first} detail />);
  fireEvent.change(screen.getByLabelText(stateLabel), { target: { value: "in_review" } });
  expect((screen.getByLabelText(stateLabel) as HTMLSelectElement).disabled).toBe(true);

  rerenderWork(work, <StateSelect node={second} detail />);
  expect((screen.getByLabelText(/^State for /) as HTMLSelectElement).disabled).toBe(false);

  const otherSpace = { ...work, client: new PlugClient("other", work.client.demo) };
  rerenderWork(otherSpace, <StateSelect node={first} detail />);
  expect((screen.getByLabelText(stateLabel) as HTMLSelectElement).disabled).toBe(false);
  await act(async () => finish());
});

it.each([
  new PlugError("Forbidden", -32000, 200, { code: "forbidden" }),
  new PlugError("Forbidden", "invalid_response", 403),
  new PlugError("Unauthorized", "invalid_response", 401),
])("omits Retry loading states when node.actions returns a definitive denial (%s)", async error => {
  const work = await demoWork({ client: new PlugClient("disposable") });
  const rpc = vi.spyOn(work.client, "rpc").mockRejectedValueOnce(error);
  renderWork(work, <StateSelect node={work.graph.byId.get("issue-145")!} detail />);
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("node.actions", { node_id: "issue-145" }));
  expect(screen.getByText("In progress")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry loading states" })).toBeNull();
  expect(screen.queryByLabelText(stateLabel)).toBeNull();
});

it("does not reuse cached node.actions across space switches", async () => {
  const clientA = new PlugClient("space-a");
  const clientB = new PlugClient("space-b");
  const workA = await demoWork({ client: clientA });
  const task = workA.graph.byId.get("issue-145")!;
  vi.spyOn(clientA, "rpc").mockResolvedValueOnce({
    actions: [{ plugin_id: "std.state_machine", action: "submit_review", available: true }],
  });
  vi.spyOn(clientB, "rpc").mockImplementation(() => new Promise(() => {}));

  const { rerenderWork } = renderWork(workA, <StateSelect node={task} detail />);
  expect(await screen.findByLabelText(stateLabel)).toBeTruthy();

  rerenderWork({ ...workA, client: clientB }, <StateSelect node={task} detail />);
  expect(screen.queryByLabelText(stateLabel)).toBeNull();
});

it("changes milestone state in a project without opening its tasks", async () => {
  const work = await demoWork({ project: "surfaces" });
  const openProject = vi.fn();
  const command = vi.spyOn(work.client, "command").mockResolvedValue({ revision: 2, results: [] });
  work.graph.ontology.node_types.milestone.compose = [{ trait: "std.stateful", config: {
    field: "state", states: { active: {}, completed: {} },
    transitions: [{ action: "finish", from: ["active"], to: "completed" }],
  } }];
  renderWork(work, <ProjectOverview node={work.graph.byId.get("surfaces")!} tab="overview" openProject={openProject} />);
  const menu = screen.getByLabelText("State for Layer 3");
  expect(menu.closest("button")).toBeNull();
  fireEvent.change(menu, { target: { value: "completed" } });
  await waitFor(() => expect(command).toHaveBeenCalledWith("std.state_machine", "transition", {
    node_id: "m3", action: "finish", to_state: "completed",
  }));
  expect(openProject).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "View tasks for Layer 3" }));
  expect(openProject).toHaveBeenCalledWith("surfaces", "work", "m3");
});

it("shows guarded release actions only after checking availability on the timeline", async () => {
  const work = await demoWork({ client: new PlugClient("disposable") });
  const rpc = vi.spyOn(work.client, "rpc").mockResolvedValue({ actions: [
    { plugin_id: "std.state_machine", action: "deploy", available: false },
    { plugin_id: "std.state_machine", action: "abort", available: true },
  ] });
  const command = vi.spyOn(work.client, "command").mockResolvedValue({ revision: 2, results: [] });
  work.graph.ontology.node_types.release.compose = [{ trait: "std.stateful", config: {
    field: "state", states: { draft: {}, deploying: {}, aborted: {} },
    transitions: [
      { action: "deploy", from: ["draft"], to: "deploying", guards: [{ id: "approved" }] },
      { action: "abort", from: ["draft"], to: "aborted" },
    ],
  } }];
  renderWork(work, <Timeline />);
  const menu = await screen.findByLabelText("State for v2.0.0");
  await waitFor(() => expect(within(menu).getAllByRole("option").map(o => o.textContent)).toEqual(["Draft", "Aborted"]));
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith("node.actions", { node_id: "prod" });
  fireEvent.change(menu, { target: { value: "aborted" } });
  await waitFor(() => expect(command).toHaveBeenCalledWith("std.state_machine", "transition", {
    node_id: "prod", action: "abort", to_state: "aborted",
  }));
  expect(work.inspect).not.toHaveBeenCalled();
});
