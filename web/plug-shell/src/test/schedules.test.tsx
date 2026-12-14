import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import App from "../App";
import { PlugClient, PlugError } from "../api/plugClient";
import SchedulesView from "../plugins/schedules";
import { demoWork, renderWork } from "./harness";

const id = "plug.schedules";
const row = {
  schedule_id: "daily",
  name: "Morning review",
  target_id: "astra",
  cron: "0 9 * * MON-FRI",
  timezone: "Europe/Paris",
  overlap_policy: "queue",
  max_catchup_slots: 1,
  prompt: "Review blockers",
  next_run_at_ms: 1800000000000,
  last_status: "delivered",
  paused: false,
  can_manage: true,
};
const button = (name: string) => screen.getByRole("button", { name });

it("makes no requests without discovery and drops the editor when the mount disappears", async () => {
  const w = await demoWork();
  const rpc = vi.spyOn(w.client, "rpc").mockResolvedValue({ schedules: [] });
  const view = renderWork(w, <SchedulesView />);
  expect(rpc).not.toHaveBeenCalled();
  expect(view.container.childElementCount).toBe(0);
  view.rerenderWork({ ...w, plugins: [id] });
  expect(await screen.findByText(/No schedules yet/)).toBeTruthy();
  fireEvent.click(button("Create schedule"));
  expect(screen.getByRole("dialog")).toBeTruthy();
  view.rerenderWork(w);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(view.container.childElementCount).toBe(0);
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("opens the discovered view from workspace navigation and keeps other routes usable after removal", async () => {
  history.replaceState(null, "", "/?demo=1#/work/list");
  const discovery = vi.spyOn(PlugClient.prototype, "plugins").mockResolvedValue({ plugins: [id] });
  const original = PlugClient.prototype.rpc;
  vi.spyOn(PlugClient.prototype, "rpc").mockImplementation(function (this: PlugClient, method, p, ...args) {
    if (method === "plugin.query" && p.plugin_id === id) return Promise.resolve({ schedules: [row] });
    return original.call(this, method, p, ...args);
  });
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Schedules" }, { timeout: 4000 }));
  expect(location.hash).toBe("#/schedules");
  expect(await screen.findByText(row.name)).toBeTruthy();
  discovery.mockResolvedValue({ plugins: [] });
  fireEvent.focus(window);
  await screen.findByText(/Schedules are unavailable/);
  expect(screen.queryByRole("button", { name: "Schedules" })).toBeNull();
  fireEvent.click(
    within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("button", { name: /^Decisions/ }),
  );
  expect(await screen.findByRole("heading", { level: 1, name: "Decisions" })).toBeTruthy();
});

it("shows recipient, cadence, delivery history and commands, with explicit confirmation for sends and deletes", async () => {
  const w = await demoWork({ plugins: [id] });
  const current = { ...row };
  const rpc = vi
    .spyOn(w.client, "rpc")
    .mockImplementation(async (_, p) =>
      p.name === "list"
        ? { schedules: [{ ...current }] }
        : {
            runs: [
              {
                run_id: "run-a",
                trigger: "manual",
                status: "failed",
                error: "Timed out",
                scheduled_for_ms: 10,
                started_at_ms: 12,
                finished_at_ms: 32,
              },
            ],
          },
    );
  const cmd = vi.spyOn(w.client, "command").mockImplementation(async (_, action) => {
    if (action === "schedule.pause") current.paused = true;
    return { revision: 5, results: [] };
  });
  renderWork(w, <SchedulesView />);
  expect(await screen.findByText(row.name)).toBeTruthy();
  for (const label of ["Astra", "Active", "Queue one", row.cron, "Delivered"])
    expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByText(/Europe\/Paris/)).toBeTruthy();
  fireEvent.click(button("Pause"));
  fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
  await waitFor(() => expect(cmd).toHaveBeenCalledTimes(2));
  for (const name of ["pause", "resume"])
    expect(cmd).toHaveBeenCalledWith(id, "schedule." + name, { schedule_id: "daily" });
  fireEvent.click(button("Run once"));
  expect(within(screen.getByRole("dialog")).getByText(row.prompt)).toBeTruthy();
  expect(cmd).toHaveBeenCalledTimes(2);
  fireEvent.click(button("Send wake"));
  expect(await screen.findByText("Timed out")).toBeTruthy();
  expect(cmd).toHaveBeenCalledWith(id, "schedule.run_once", { schedule_id: "daily" });
  expect(rpc).toHaveBeenCalledWith("plugin.query", {
    plugin_id: id,
    name: "runs",
    params: { schedule_id: "daily", limit: 100 },
  });
  fireEvent.click(button("Edit"));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New name" } });
  fireEvent.click(button("Save changes"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(cmd).toHaveBeenCalledWith(
    id,
    "schedule.update",
    expect.objectContaining({ name: "New name", schedule_id: "daily", target_id: "astra" }),
  );
  fireEvent.click(button("Delete"));
  fireEvent.click(button("Cancel"));
  expect(cmd).toHaveBeenCalledTimes(4);
  fireEvent.click(button("Delete"));
  fireEvent.click(button("Delete schedule"));
  await waitFor(() => expect(cmd).toHaveBeenCalledWith(id, "schedule.delete", { schedule_id: "daily" }));
});

it("creates paused schedules for a chosen graph principal and preserves the draft on a failed write", async () => {
  const w = await demoWork({ plugins: [id] });
  vi.spyOn(w.client, "rpc").mockResolvedValue({ schedules: [] });
  const cmd = vi
    .spyOn(w.client, "command")
    .mockRejectedValueOnce(new Error("Invalid zone"))
    .mockResolvedValue({ revision: 5, results: [] });
  renderWork(w, <SchedulesView />);
  fireEvent.click(button("Create schedule"));
  fireEvent.keyDown(screen.getByRole("button", { name: /^Target principal/ }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Astra" }));
  for (const [label, value] of [
    ["Name", row.name],
    ["Cron expression", row.cron],
    ["Prompt", row.prompt],
  ])
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByLabelText("Paused"));
  fireEvent.click(button("Create schedule"));
  expect((await screen.findByRole("alert")).textContent).toBe("Invalid zone");
  expect(screen.getByDisplayValue(row.prompt)).toBeTruthy();
  fireEvent.click(button("Create schedule"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(cmd).toHaveBeenCalledWith(id, "schedule.create", {
    name: row.name,
    prompt: row.prompt,
    target_id: "astra",
    schedule_id: expect.any(String),
    cron: row.cron,
    paused: true,
    timezone: "UTC",
    overlap_policy: "skip",
    max_catchup_slots: 1,
  });
  expect(cmd.mock.calls[0][2]).toEqual(cmd.mock.calls[1][2]);
});

it("hides read-only actions and requests rediscovery on an unregistered query", async () => {
  const w = await demoWork({ plugins: [id] });
  const rpc = vi.spyOn(w.client, "rpc").mockResolvedValueOnce({ schedules: [{ ...row, can_manage: false }] });
  const changed = vi.fn();
  w.client.extensionChanges.addEventListener("change", changed);
  renderWork(w, <SchedulesView />);
  await screen.findByText(row.name);
  expect(screen.queryByRole("button", { name: "Run once" })).toBeNull();
  expect(button("Run history")).toBeTruthy();
  rpc.mockRejectedValue(new PlugError("Gone", "not_found", 404, { details: { unregistered_plugin: id } }));
  await act(async () => {
    fireEvent.click(button("Refresh schedules"));
  });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toContain("Gone");
  expect(screen.queryByText(/No schedules yet/)).toBeNull();
});
