import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { PlugClient } from "../api/plugClient";
import { SpaceAccess, formatOidcActorId } from "../components/SpaceAccess";
import { SpacesHub } from "../components/SpacesHub";

beforeEach(() => {
  vi.restoreAllMocks();
});

it("formats raw OIDC sub values with the configured issuer and preserves full oidc: IDs", () => {
  expect(formatOidcActorId("abc-123", "https://auth.example/realms/main")).toBe(
    "oidc:https://auth.example/realms/main|abc-123",
  );
  expect(
    formatOidcActorId("oidc:https://auth.example/realms/main|abc-123", "https://auth.example/realms/main"),
  ).toBe("oidc:https://auth.example/realms/main|abc-123");
});

it("lists accessible spaces, creates a new space with starter template, and opens it", async () => {
  const onSelectSpace = vi.fn();
  const createdPayloads: unknown[] = [];
  let spaces = [
    {
      space_id: "eng-prod",
      head_rev: 42,
      ontology_rev: 3,
      principal_name: "Nikhil",
      principal_role: "admin",
      is_admin: true,
    },
    {
      space_id: "design-ops",
      head_rev: 7,
      ontology_rev: 1,
      principal_name: "Nikhil",
      principal_role: "member",
      is_admin: false,
    },
  ];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/v1/spaces" && (!init?.method || init.method === "GET")) {
        return Response.json({ spaces, can_create_spaces: true });
      }
      if (url === "/v1/space-templates") {
        return Response.json({
          templates: [
            {
              id: "workspace",
              name: "Workspace",
              description: "Projects, tasks, and decisions",
              built_in: true,
              node_types: ["project", "task", "human"],
            },
            {
              id: "minimal",
              name: "Minimal Graph",
              description: "Lightweight graph",
              built_in: true,
              node_types: ["item", "human"],
            },
          ],
          can_create_spaces: true,
        });
      }
      if (url === "/v1/spaces" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        createdPayloads.push(body);
        spaces = [
          ...spaces,
          {
            space_id: body.space_id,
            head_rev: 1,
            ontology_rev: 1,
            principal_name: body.creator_name,
            principal_role: "admin",
            is_admin: true,
          },
        ];
        return Response.json(
          { space: { space_id: body.space_id, head_rev: 1, ontology_rev: 1 }, creator_principal_id: "h-1" },
          { status: 201 },
        );
      }
      return Response.json({ message: "unexpected " + url }, { status: 404 });
    }),
  );

  render(
    <SpacesHub
      session={{
        authenticated: true,
        scope: "host",
        subject: "oidc:https://auth.example/realms/main|sub-1",
        provider: "builtin.oidc",
        claims: { name: "Nikhil Shinday", email: "nikhil@example.com", preferred_username: "nikhil" },
        can_create_spaces: true,
      }}
      onSelectSpace={onSelectSpace}
      onLogout={vi.fn(async () => {})}
    />,
  );

  expect(await screen.findByText("eng-prod")).toBeTruthy();
  expect(screen.getByText("design-ops")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Manage access for eng-prod" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Manage access for design-ops" })).toBeNull();

  // Open space creation modal and create a new space.
  fireEvent.click(screen.getByRole("button", { name: "New space" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/Space ID/i), { target: { value: "customer-beta" } });
  fireEvent.click(within(dialog).getByRole("radio", { name: /Minimal Graph/i }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Create space" }));

  await waitFor(() => expect(onSelectSpace).toHaveBeenCalledWith("customer-beta"));
  expect(createdPayloads[0]).toMatchObject({
    space_id: "customer-beta",
    template: "minimal",
    creator_name: "Nikhil Shinday",
    creator_handle: "nikhil",
    creator_email: "nikhil@example.com",
  });
});

it("shows non-admin empty state with copyable SSO subject when user has no spaces", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/v1/spaces") return Response.json({ spaces: [], can_create_spaces: false });
      if (url === "/v1/space-templates") return Response.json({ templates: [], can_create_spaces: false });
      return Response.json({}, { status: 404 });
    }),
  );

  render(
    <SpacesHub
      session={{
        authenticated: true,
        scope: "host",
        subject: "oidc:https://auth.example/realms/main|new-user",
        provider: "builtin.oidc",
        claims: { email: "new@example.com" },
        can_create_spaces: false,
      }}
      onSelectSpace={vi.fn()}
      onLogout={vi.fn(async () => {})}
    />,
  );

  expect(await screen.findByText("No spaces assigned yet")).toBeTruthy();
  expect(screen.getByText("oidc:https://auth.example/realms/main|new-user")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New space" })).toBeNull();
});

it("manages space members, binds SSO subjects, and warns when revoking active self binding", async () => {
  const client = new PlugClient("eng-prod");
  const rpcCalls: { method: string; params: unknown }[] = [];
  let principals = [
    {
      node: {
        id: "human-1",
        node_type: "human",
        rev: 1,
        fields: { name: "Nikhil", handle: "nikhil", email: "nikhil@example.com", role: "admin", active: true },
      },
      bindings: [
        {
          inner_plugin_id: "builtin.oidc",
          actor_id: "oidc:https://auth.example/realms/main|nikhil-sub",
        },
      ],
    },
  ];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/v1/spaces/eng-prod/auth/bindings") {
        return Response.json({
          issuer: "https://auth.example/realms/main",
          principal_types: [
            {
              node_type: "human",
              display_name: "Human",
              fields_schema: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  handle: { type: "string" },
                  email: { type: "string" },
                  role: { enum: ["admin", "member"] },
                  active: { type: "boolean" },
                },
                required: ["name", "handle", "role", "active"],
              },
            },
          ],
          principals,
        });
      }
      if (url === "/v1/spaces/eng-prod/rpc") {
        const body = JSON.parse(String(init?.body));
        rpcCalls.push({ method: body.method, params: body.params });
        if (body.method === "tx.apply") {
          principals = [
            ...principals,
            {
              node: {
                id: "human-2",
                node_type: "human",
                rev: 1,
                fields: body.params.changeset.ops[0].fields,
              },
              bindings: [],
            },
          ];
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { revision: 2, results: [{ node_id: "human-2" }] },
          });
        }
        if (body.method === "plugin.command" && body.params.name === "bind_credential") {
          const target = principals.find((p) => p.node.id === body.params.params.node_id);
          target?.bindings.push({
            inner_plugin_id: body.params.params.inner_plugin_id,
            actor_id: body.params.params.actor_id,
          });
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { revision: 3, results: [] } });
        }
        if (body.method === "plugin.command" && body.params.name === "revoke_credential") {
          for (const p of principals) {
            p.bindings = p.bindings.filter((b) => b.actor_id !== body.params.params.actor_id);
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { revision: 4, results: [] } });
        }
      }
      return Response.json({}, { status: 404 });
    }),
  );

  render(
    <SpaceAccess
      client={client}
      currentSubject="oidc:https://auth.example/realms/main|nikhil-sub"
    />,
  );

  expect(await screen.findByText("Nikhil")).toBeTruthy();

  // Add a member with an immediate OIDC sub (auto-prefixed with issuer).
  fireEvent.click(screen.getByRole("button", { name: "Add member" }));
  const addDialog = await screen.findByRole("dialog");
  fireEvent.change(within(addDialog).getByLabelText("Name"), { target: { value: "Sam Member" } });
  fireEvent.change(within(addDialog).getByLabelText("Handle"), { target: { value: "sam" } });
  fireEvent.change(within(addDialog).getByLabelText(/SSO subject ID/i), { target: { value: "sam-uuid" } });
  expect(within(addDialog).getByText("Will bind: oidc:https://auth.example/realms/main|sam-uuid")).toBeTruthy();
  fireEvent.click(within(addDialog).getByRole("button", { name: "Add member" }));

  expect(await screen.findByText("Sam Member")).toBeTruthy();
  expect(screen.getByText("oidc:https://auth.example/realms/main|sam-uuid")).toBeTruthy();

  // Revoking own active SSO binding shows explicit self-lockout warning.
  const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
  fireEvent.click(revokeButtons[0]);
  const revokeDialog = await screen.findByRole("dialog");
  expect(within(revokeDialog).getByText("This is your active SSO binding")).toBeTruthy();
  fireEvent.click(within(revokeDialog).getByRole("button", { name: "Cancel" }));
});
