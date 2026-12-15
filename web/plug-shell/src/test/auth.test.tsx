import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthGate, HostAuthGate, getAssertion, PasskeyStepUp } from "../components/AuthGate";
import { PlugClient, PlugError, decode64 } from "../api/plugClient";

beforeEach(() => {
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
});
const actor = { id: "nikhil", authentication_plugin: "passkey" };
const challenge = {
  space_id: "work",
  credential_id: "AQ",
  target_digest: "a".repeat(64),
  nonce: "n",
  expires_at_ms: 123,
  incarnation: "i",
};
function credentials(c: PlugClient) {
  vi.spyOn(c, "challenge").mockResolvedValue({
    challenge,
    challenge_bytes_b64u: "AQI",
  });
  const get = vi
    .fn()
    .mockResolvedValue({
      response: {
        clientDataJSON: Uint8Array.of(1).buffer,
        authenticatorData: Uint8Array.of(2).buffer,
        signature: Uint8Array.of(3).buffer,
      },
    });
  vi.stubGlobal("navigator", { credentials: { get } });
  return get;
}
it("signs the exact base64url challenge bytes and requires user verification", async () => {
  const c = new PlugClient("work"),
    get = credentials(c);
  const assertion = await getAssertion(c, "AQ", {
    target_digest: challenge.target_digest,
  });
  expect(get.mock.calls[0][0].publicKey).toMatchObject({
    challenge: Uint8Array.of(1, 2),
    userVerification: "required",
    allowCredentials: [{ type: "public-key", id: Uint8Array.of(1) }],
  });
  expect(assertion).toEqual({
    challenge,
    client_data_json: "AQ",
    authenticator_data: "Ag",
    signature: "Aw",
  });
});
it("refuses a challenge for another digest before signing", async () => {
  const c = new PlugClient("work"),
    get = credentials(c);
  await expect(
    getAssertion(c, "AQ", { target_digest: "b".repeat(64) }),
  ).rejects.toThrow("another target");
  expect(get).not.toHaveBeenCalled();
});
it("signs in with verified passkey and requests an HttpOnly server session", async () => {
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ authenticated: false });
  credentials(c);
  vi.mocked(c.challenge).mockResolvedValue({
    challenge: { ...challenge, target_digest: "0".repeat(64) },
    challenge_bytes_b64u: "AQI",
  });
  const post = vi
    .fn()
    .mockResolvedValue(Response.json({ verified: true, actor }));
  vi.stubGlobal("fetch", post);
  render(
    <AuthGate client={c} offline={vi.fn()}>
      {(s) => <p>{s.actor!.id}</p>}
    </AuthGate>,
  );
  fireEvent.change(await screen.findByLabelText("Registered credential ID"), {
    target: { value: "AQ" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByText("nikhil");
  expect(post.mock.calls[0][0]).toMatch(/auth\/webauthn\/verify$/);
  expect(JSON.parse(post.mock.calls[0][1].body).create_session).toBe(true);
});
it("sends the step-up proof on the attestation itself without consuming it via verify", async () => {
  const c = new PlugClient("work");
  credentials(c);
  const verify = vi.spyOn(c, "verify");
  const post = vi
    .fn()
    .mockResolvedValue(Response.json({ jsonrpc: "2.0", id: 1, result: {} }));
  vi.stubGlobal("fetch", post);
  const vote = {
    obligation_id: "id",
    expected_epoch: 2,
    outcome: "approve" as const,
  };
  const done = vi.fn();
  render(
    <PasskeyStepUp
      client={c}
      request={{
        title: "Approve release",
        target: { obligation_attest: vote },
        perform: (a) =>
          c.command("std.obligations", "obligation.attest", vote, a),
      }}
      done={done}
      close={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText("Credential ID"), {
    target: { value: "AQ" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Verify with passkey" }));
  await waitFor(() => expect(done).toHaveBeenCalled());
  expect(c.challenge).toHaveBeenCalledWith("AQ", { obligation_attest: vote });
  expect(verify).not.toHaveBeenCalled();
  const h = post.mock.calls[0][1].headers;
  expect(
    JSON.parse(new TextDecoder().decode(decode64(h["X-Plug-WebAuthn"])))
      .challenge,
  ).toEqual(challenge);
});
it("accepts the loopback actor and keeps auth failures in live mode", async () => {
  const c = new PlugClient("work"),
    offline = vi.fn();
  vi.spyOn(c, "me")
    .mockRejectedValueOnce(new PlugError("Denied", "denied", 403))
    .mockResolvedValue({
      actor: {
        id: "loopback",
        authentication_plugin: "builtin.anonymous_loopback",
      },
    });
  render(
    <AuthGate client={c} offline={offline}>
      {(s) => <p>{s.actor!.id}</p>}
    </AuthGate>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Check loopback access" }),
  );
  await screen.findByText("loopback");
  expect(offline).not.toHaveBeenCalled();
});
it("returns an expired session to sign-in and handles expiry again after token login", async () => {
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ actor });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/login/token") && JSON.parse(String(init.body)).token === "fresh")
      return Response.json({ actor });
    return Response.json({ message: "Invalid credential" }, { status: 401 });
  }));
  render(
    <AuthGate client={c} offline={vi.fn()}>
      {() => <button onClick={() => void c.rpc("space.meta", {}).catch(() => {})}>Load discussion</button>}
    </AuthGate>,
  );
  const expire = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Load discussion" }));
    await screen.findByRole("heading", { name: "Sign in to your space" });
    expect(screen.getByRole("status").textContent).toBe("Your session expired — sign in again to continue");
    expect(screen.queryByRole("alert")).toBeNull();
  };
  await expire();
  fireEvent.click(screen.getByText("Token / OIDC"));
  const login = (token: string) => {
    fireEvent.change(screen.getByLabelText("API token or OIDC JWT"), { target: { value: token } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  };
  login("bad");
  expect((await screen.findByRole("alert")).textContent).toContain("Invalid credential");
  login("fresh");
  await expire();
});

const browserLogin = {
  enabled: true as const,
  display_name: "Organization SSO",
  login_url: "/v1/spaces/work/auth/oidc/start",
};

it("automatically checks silent SSO (prompt=none) on the login screen before showing manual login", async () => {
  history.replaceState(null, "", "/?space=work#work/a?view=open");
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ authenticated: false, oidc: browserLogin });
  const assign = vi.fn();
  vi.stubGlobal("location", { ...location, assign });
  render(<AuthGate client={c} offline={vi.fn()}>{() => null}</AuthGate>);
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith(
      browserLogin.login_url + "?return_to=%23work%2Fa%3Fview%3Dopen&prompt=none",
    ),
  );
  expect(await screen.findByText("Checking Organization SSO session…")).toBeTruthy();
});

it("shows clean login without error after sso_checked=1 and starts interactive SSO on click", async () => {
  history.replaceState(null, "", "/?space=work&sso_checked=1#work/a?view=open");
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ authenticated: false, oidc: browserLogin });
  const assign = vi.fn();
  vi.stubGlobal("location", { ...location, assign });
  render(<AuthGate client={c} offline={vi.fn()}>{() => null}</AuthGate>);
  const btn = await screen.findByRole("button", { name: "Sign in with Organization SSO" });
  expect(assign).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(btn);
  expect(assign).toHaveBeenCalledWith(browserLogin.login_url + "?return_to=%23work%2Fa%3Fview%3Dopen");
  expect(screen.getByText("Passkey")).toBeTruthy();
  expect(screen.getByText("Token / OIDC")).toBeTruthy();
});

it("does not bounce back into silent SSO after explicit Sign out", async () => {
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ authenticated: true, actor, oidc: browserLogin });
  vi.spyOn(c, "logout").mockResolvedValue({ ok: true });
  const assign = vi.fn();
  vi.stubGlobal("location", { ...location, assign });
  render(
    <AuthGate client={c} offline={vi.fn()}>
      {(_s, logout) => <button onClick={() => void logout()}>Sign out</button>}
    </AuthGate>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
  await screen.findByRole("button", { name: "Sign in with Organization SSO" });
  expect(assign).not.toHaveBeenCalled();
  expect(window.sessionStorage.getItem("plug.oidc.signed_out")).toBe("1");
});

it("HostAuthGate runs silent SSO on root and lands cleanly on sign-in when sso_checked=1", async () => {
  const hostOidc = { enabled: true as const, display_name: "BuildBetter", login_url: "/v1/auth/oidc/start" };
  const assign = vi.fn();
  vi.stubGlobal("location", { ...location, assign });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ authenticated: false, oidc: hostOidc })),
  );
  const { unmount } = render(
    <HostAuthGate offline={vi.fn()} fallbackToSpace={vi.fn()}>
      {() => <p>Hub</p>}
    </HostAuthGate>,
  );
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith("/v1/auth/oidc/start?return_to=&prompt=none"),
  );
  unmount();

  assign.mockClear();
  history.replaceState(null, "", "/?sso_checked=1");
  vi.stubGlobal("location", { ...location, assign });
  render(
    <HostAuthGate offline={vi.fn()} fallbackToSpace={vi.fn()}>
      {() => <p>Hub</p>}
    </HostAuthGate>,
  );
  const btn = await screen.findByRole("button", { name: "Sign in with BuildBetter" });
  expect(assign).not.toHaveBeenCalled();
  fireEvent.click(btn);
  expect(assign).toHaveBeenCalledWith("/v1/auth/oidc/start?return_to=");
});

it.each([
  ["not_authorized", "Your account is not bound to a principal in this space. Ask a space admin to grant access."],
  ["idp_error", "SSO sign-in failed. Please try again."],
])("explains %s and removes only the error parameter without auto-retrying SSO", async (reason, message) => {
  history.replaceState(null, "", "/?space=work&auth_error=" + reason + "#tasks");
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ authenticated: false, oidc: browserLogin });
  render(<AuthGate client={c} offline={vi.fn()}>{() => null}</AuthGate>);
  expect((await screen.findByRole("alert")).textContent).toBe(message);
  expect(location.search + location.hash).toBe("?space=work#tasks");
});

it("keeps manual login when browser SSO is absent", async () => {
  history.replaceState(null, "", "/?auth_error=idp_error");
  const c = new PlugClient("work");
  vi.spyOn(c, "me").mockResolvedValue({ authenticated: false });
  render(<AuthGate client={c} offline={vi.fn()}>{() => null}</AuthGate>);
  await screen.findByLabelText("Registered credential ID");
  expect(screen.queryByRole("button", { name: /Sign in with/ })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});
