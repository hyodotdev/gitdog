import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import {
  createLoginListener,
  LOGIN_CALLBACK_PORTS,
  login,
  logout,
  validateAuthRedirect,
} from "../dist/auth.js";
import { GitdogApi, NOT_SIGNED_IN } from "../dist/client.js";
import { SessionStore, validateUrl } from "../dist/storage.js";
import { unreachable } from "../dist/ui.js";
import { CaptureUi, fixture, jwt, mockServer, unusedUrl } from "./helpers.mjs";

/** The CLI's saved tokens as @convex-dev/auth returns them. */
const bundle = ({ token, refreshToken }) => ({
  accessToken: token,
  refreshToken,
  refreshTokenExpiresAt: Date.now() + 86_400_000,
  userId: "user-id",
});

test("loopback listener rejects incorrect state, path, method and duplicate code", async (t) => {
  const listener = await createLoginListener(5000);
  t.after(listener.close);
  const correct = new URL(listener.redirectTo);
  correct.searchParams.set("convexAuthCode", "one-time-code");
  const wrong = new URL(correct);
  wrong.searchParams.set("state", "bad");
  assert.equal((await fetch(wrong)).status, 400);
  const path = new URL(correct);
  path.pathname = "/unexpected";
  assert.equal((await fetch(path)).status, 404);
  assert.equal((await fetch(correct, { method: "POST" })).status, 404);
  const duplicate = new URL(correct);
  duplicate.searchParams.append("convexAuthCode", "second");
  assert.equal((await fetch(duplicate)).status, 400);
  const pending = fetch(correct, { redirect: "manual" });
  assert.equal(await listener.code, "one-time-code");
  assert.equal((await fetch(correct)).status, 410);
  await listener.complete("success");
  const response = await pending;
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    "https://gitdog.dev/cli/login?status=success",
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
});

test("loopback listener reports a failed exchange when it closes", async () => {
  const listener = await createLoginListener(5000, "http://localhost:5173/");
  const callback = new URL(listener.redirectTo);
  callback.searchParams.set("convexAuthCode", "one-time-code");
  const pending = fetch(callback, { redirect: "manual" });
  await listener.code;
  await listener.close();
  assert.equal(
    (await pending).headers.get("location"),
    "http://localhost:5173/cli/login?status=failed",
  );
});

test("loopback listener closes after the browser disconnects", async () => {
  const listener = await createLoginListener(5000);
  const callback = new URL(listener.redirectTo);
  callback.searchParams.set("convexAuthCode", "one-time-code");
  const disconnect = new AbortController();
  const pending = fetch(callback, { signal: disconnect.signal });
  await listener.code;
  disconnect.abort();
  await assert.rejects(pending);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await listener.close();
});

test("loopback listener times out and supports cancellation", async () => {
  const listener = await createLoginListener(20);
  await assert.rejects(listener.code, /timed out/);
  await listener.close();
  const cancelled = await createLoginListener();
  await cancelled.close();
  await assert.rejects(cancelled.code, /cancelled/);
});

// Holds each port another process is not already using.
async function occupy(ports) {
  const servers = [];
  for (const port of ports) {
    const server = createServer();
    const bound = await new Promise((resolve, reject) => {
      server.once("error", (error) =>
        error.code === "EADDRINUSE" ? resolve(false) : reject(error),
      );
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (bound) servers.push(server);
  }
  return async () => {
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    );
  };
}

test("loopback listener falls back to the next fixed port", async (t) => {
  const release = await occupy(LOGIN_CALLBACK_PORTS.slice(0, 1));
  t.after(release);
  const listener = await createLoginListener(5000);
  t.after(listener.close);
  const port = Number(new URL(listener.redirectTo).port);
  assert.ok(LOGIN_CALLBACK_PORTS.slice(1).includes(port));
});

test("loopback listener fails clearly when every fixed port is busy", async (t) => {
  const release = await occupy(LOGIN_CALLBACK_PORTS);
  t.after(release);
  await assert.rejects(createLoginListener(5000), /are all in use/);
});

test("Convex OAuth cancellation without a code fails immediately", async (t) => {
  const listener = await createLoginListener(5000);
  t.after(listener.close);
  const response = await fetch(listener.redirectTo, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    "https://gitdog.dev/cli/login?status=failed",
  );
  await assert.rejects(listener.code, /declined or failed/);
});

test("auth redirects cannot send the browser anywhere but GitHub's authorize page", () => {
  assert.doesNotThrow(() =>
    validateAuthRedirect(
      "https://github.com/login/oauth/authorize?client_id=x&state=y",
    ),
  );
  for (const url of [
    "https://evil.example/login/oauth/authorize",
    "https://github.com/other",
    "https://user:pass@github.com/login/oauth/authorize",
    "https://github.com/login/oauth/authorize#fragment",
    "http://github.com/login/oauth/authorize",
  ])
    assert.throws(() => validateAuthRedirect(url), /unexpected/);
  for (const url of [
    "http://evil.example",
    "https://user:password@example.com",
    "https://example.com/path",
  ])
    assert.throws(() => validateUrl(url, "API URL"));
});

test("real HTTP login exchanges a verifier-bound code and stores private credentials", async (t) => {
  const directory = await fixture(t);
  const oldDirectory = process.env.GITDOG_CONFIG_DIR;
  process.env.GITDOG_CONFIG_DIR = directory;
  t.after(() => {
    if (oldDirectory === undefined) delete process.env.GITDOG_CONFIG_DIR;
    else process.env.GITDOG_CONFIG_DIR = oldDirectory;
  });
  const tokens = { token: jwt(), refreshToken: "private-refresh-token" };
  let callback;
  const server = await mockServer(t, (call) => {
    if (call.path === "auth:startSignInWithGithub") {
      callback = new URL(call.args.redirectTo);
      callback.searchParams.set("convexAuthCode", "exchanged-once");
      return {
        redirect: "https://github.com/login/oauth/authorize?client_id=x",
        state: "flow-state",
      };
    }
    if (call.path === "auth:completeSignInWithGithub") {
      assert.equal(call.args.state, "flow-state");
      assert.equal(call.args.code, "exchanged-once");
      return { status: "complete", tokens: bundle(tokens) };
    }
    if (call.path === "users/query:getCurrentUser") {
      assert.equal(call.authorization, `Bearer ${tokens.token}`);
      return { name: "gitdog-user", requiresCurrentLegalAttestation: false };
    }
    throw new Error(call.path);
  });
  const ui = new CaptureUi();
  Object.defineProperty(ui, "json", { value: false });
  ui.banner = () => {};
  ui.info = (message) => {
    ui.messages.push(message);
    if (message.startsWith("Open this URL"))
      void fetch(callback, { redirect: "manual" });
  };
  await login(server.url, "https://gitdog.dev", ui, true);
  const store = new SessionStore();
  assert.deepEqual(await store.read(), {
    ...tokens,
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  });
  assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal(JSON.stringify(ui.values).includes(tokens.refreshToken), false);
  assert.equal(JSON.stringify(ui.values).includes(tokens.token), false);
  assert.ok(ui.messages.includes("Next: npx gitdog@latest init"));
});

test("concurrent expired clients rotate a refresh token only once", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const tokens = { token: jwt(), refreshToken: "rotated-refresh" };
  let refreshes = 0;
  const server = await mockServer(t, async (call) => {
    if (call.path === "auth:refreshSession") {
      refreshes++;
      assert.equal(call.args.refreshToken, "original-refresh");
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { kind: "rotated", tokens: bundle(tokens) };
    }
    assert.equal(call.authorization, `Bearer ${tokens.token}`);
    return { name: "user" };
  });
  await store.save({
    token: jwt(1),
    refreshToken: "original-refresh",
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  });
  const clients = [
    new GitdogApi(server.url, "https://gitdog.dev", store),
    new GitdogApi(server.url, "https://gitdog.dev", store),
  ];
  await Promise.all(
    clients.map((client) => client.call("query", "users/query:getCurrentUser")),
  );
  assert.equal(refreshes, 1);
  assert.equal((await store.read()).refreshToken, "rotated-refresh");
});

for (const phase of ["start", "exchange", "profile", "lock"]) {
  test(`Ctrl+C during login ${phase} preserves credentials and cancels the whole flow`, async (t) => {
    const directory = await fixture(t);
    const oldDirectory = process.env.GITDOG_CONFIG_DIR;
    process.env.GITDOG_CONFIG_DIR = directory;
    t.after(() => {
      if (oldDirectory === undefined) delete process.env.GITDOG_CONFIG_DIR;
      else process.env.GITDOG_CONFIG_DIR = oldDirectory;
    });
    const store = new SessionStore();
    const original = {
      token: jwt(),
      refreshToken: "existing-refresh",
      apiUrl: "https://existing.convex.cloud",
      siteUrl: "https://gitdog.dev",
    };
    await store.save(original);
    const tokens = { token: jwt(), refreshToken: "new-refresh" };
    let callback;
    const server = await mockServer(t, async (call) => {
      if (call.path === "auth:startSignInWithGithub") {
        callback = new URL(call.args.redirectTo);
        callback.searchParams.set("convexAuthCode", "cancelled-code");
        if (phase === "start") {
          process.emit("SIGINT");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return {
          redirect: "https://github.com/login/oauth/authorize?client_id=x",
          state: "flow-state",
        };
      }
      if (call.path === "auth:completeSignInWithGithub") {
        if (phase === "exchange") {
          process.emit("SIGINT");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return { status: "complete", tokens: bundle(tokens) };
      }
      if (phase === "profile") {
        process.emit("SIGINT");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (phase === "lock") setTimeout(() => process.emit("SIGINT"), 20);
      return { name: "new-user" };
    });
    if (phase === "lock")
      await writeFile(`${store.path}.lock`, "another login owns this lock");
    const ui = new CaptureUi();
    Object.defineProperty(ui, "json", { value: false });
    ui.banner = () => {};
    ui.info = (message) => {
      ui.messages.push(message);
      if (message.startsWith("Open this URL"))
        void fetch(callback, { redirect: "manual" });
    };
    const signalHandlers = process.listenerCount("SIGINT");
    await assert.rejects(
      login(server.url, "https://gitdog.dev", ui, true),
      /cancelled/,
    );
    assert.deepEqual(await store.read(), original);
    assert.equal(process.listenerCount("SIGINT"), signalHandlers);
    assert.equal(ui.values.length, 0);
    if (phase === "start")
      assert(
        !ui.messages.some((message) => message.startsWith("Open this URL")),
      );
    if (phase === "lock")
      assert.equal(
        await readFile(`${store.path}.lock`, "utf8"),
        "another login owns this lock",
      );
  });
}

test("saved credentials are never sent to a different deployment", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  await store.save({
    token: jwt(),
    refreshToken: "refresh",
    apiUrl: "https://trusted.convex.cloud",
    siteUrl: "https://gitdog.dev",
  });
  let contacted = false;
  const server = await mockServer(t, () => {
    contacted = true;
    return {};
  });
  await assert.rejects(
    new GitdogApi(server.url, "https://gitdog.dev", store).call(
      "query",
      "users/query:getCurrentUser",
    ),
    /another API URL/,
  );
  assert.equal(contacted, false);
});

test("a failed refresh preserves the previous session for recovery", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const server = await mockServer(t, () => {
    throw new Error("temporary failure");
  });
  const session = {
    token: jwt(1),
    refreshToken: "keep-me",
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  };
  await store.save(session);
  await assert.rejects(
    new GitdogApi(server.url, "https://gitdog.dev", store).call(
      "query",
      "users/query:getCurrentUser",
    ),
    /refresh/,
  );
  assert.deepEqual(await store.read(), session);
});

test("an already-authenticated client refreshes without sending its expired bearer", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const server = await mockServer(t, (call) => {
    if (call.path === "auth:refreshSession") {
      assert.equal(call.authorization, undefined);
      return {
        kind: "rotated",
        tokens: bundle({ token: jwt(), refreshToken: "new-refresh" }),
      };
    }
    return { name: "user" };
  });
  await store.save({
    token: jwt(),
    refreshToken: "refresh",
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  });
  const api = new GitdogApi(server.url, "https://gitdog.dev", store);
  await api.call("query", "users/query:getCurrentUser");
  now += 2 * 60 * 60 * 1000;
  await api.call("query", "users/query:getCurrentUser");
  assert.equal((await store.read()).refreshToken, "new-refresh");
});

test("a per-call deadline includes token refresh", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const server = await mockServer(t, async (call) => {
    if (call.path === "auth:refreshSession") {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return {
        kind: "rotated",
        tokens: bundle({ token: jwt(), refreshToken: "new-token" }),
      };
    }
    throw new Error("The data query must not run after its deadline.");
  });
  await store.save({
    token: jwt(1),
    refreshToken: "old-token",
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  });
  const api = new GitdogApi(server.url, "https://gitdog.dev", store);
  await assert.rejects(
    api.call("query", "users/query:getCurrentUser", {}, { timeoutMs: 10 }),
    /refresh|timed out/,
  );
  assert.equal(
    server.requests.some((call) => call.path === "users/query:getCurrentUser"),
    false,
  );
});

test("logout can clear damaged credentials locally", async (t) => {
  const directory = await fixture(t);
  const old = process.env.GITDOG_CONFIG_DIR;
  process.env.GITDOG_CONFIG_DIR = directory;
  t.after(() => {
    if (old === undefined) delete process.env.GITDOG_CONFIG_DIR;
    else process.env.GITDOG_CONFIG_DIR = old;
  });
  await writeFile(join(directory, "session.json"), "broken JSON");
  await logout(new CaptureUi(), true);
  await assert.rejects(readFile(join(directory, "session.json")), {
    code: "ENOENT",
  });
});

test("logout serializes revocation and clearing with a concurrent login", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  let entered;
  const requestStarted = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const proceed = new Promise((resolve) => {
    release = resolve;
  });
  const server = await mockServer(t, async (call) => {
    assert.equal(call.path, "auth:signOut");
    assert.equal(call.args.refreshToken, "first-refresh");
    entered();
    await proceed;
    return null;
  });
  const first = {
    token: jwt(),
    refreshToken: "first-refresh",
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  };
  await store.save(first);
  const signingOut = logout(new CaptureUi(), false, store);
  await requestStarted;
  const second = { ...first, refreshToken: "second-refresh" };
  const signingIn = store.locked(() => store.save(second));
  release();
  await Promise.all([signingOut, signingIn]);
  assert.equal((await store.read()).refreshToken, "second-refresh");
});

test("HTTP call deadlines abort requests instead of waiting for the default timeout", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const server = await mockServer(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return {};
  });
  await store.save({
    token: jwt(),
    refreshToken: "refresh",
    apiUrl: server.url,
    siteUrl: "https://gitdog.dev",
  });
  const api = new GitdogApi(server.url, "https://gitdog.dev", store);
  await assert.rejects(
    api.call("query", "users/query:getCurrentUser", {}, { timeoutMs: 10 }),
    /timed out|timeout/i,
  );
});

test("a lock left by a dead process is recovered; a live owner is respected", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const lock = `${store.path}.lock`;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => child.once("exit", resolve));
  await writeFile(lock, String(child.pid));
  assert.equal(await store.locked(async () => "ran"), "ran");
  await assert.rejects(stat(lock), { code: "ENOENT" });
  await writeFile(lock, String(process.ppid));
  await assert.rejects(
    store.locked(async () => "ran", Date.now() + 300),
    /Authentication lock timed out/,
  );
  assert.equal(await readFile(lock, "utf8"), String(process.ppid));
});

test("stale recovery respects another cleaner and keeps waiting callbacks exclusive", async (t) => {
  const directory = await fixture(t);
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(directory, "session.json"),
  });
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => child.once("exit", resolve));
  const lock = `${store.path}.lock`;
  await writeFile(lock, String(child.pid));
  await mkdir(`${lock}.recovery`);
  await assert.rejects(
    store.locked(
      async () => assert.fail("another cleaner owns recovery"),
      Date.now() + 150,
    ),
    /Authentication lock timed out/,
  );
  assert.equal(await readFile(lock, "utf8"), String(child.pid));
  await rmdir(`${lock}.recovery`);
  let active = 0;
  let maximum = 0;
  await Promise.all(
    Array.from({ length: 8 }, () =>
      store.locked(async () => {
        maximum = Math.max(maximum, ++active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
      }),
    ),
  );
  assert.equal(maximum, 1);
  await assert.rejects(stat(lock), { code: "ENOENT" });
});

/** A session store in a fresh directory, saved for the given backend. */
async function savedSession(t, apiUrl) {
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(await fixture(t), "session.json"),
  });
  await store.save({
    token: jwt(),
    refreshToken: "refresh",
    apiUrl,
    siteUrl: "https://gitdog.dev",
  });
  return store;
}

/** Set GITDOG_TOKEN for one test. */
function useToken(t, value) {
  const old = process.env.GITDOG_TOKEN;
  process.env.GITDOG_TOKEN = value;
  t.after(() => {
    if (old === undefined) delete process.env.GITDOG_TOKEN;
    else process.env.GITDOG_TOKEN = old;
  });
}

test("a call without a saved session uses the shared not-signed-in message", async (t) => {
  const store = new SessionStore();
  Object.defineProperty(store, "path", {
    value: join(await fixture(t), "session.json"),
  });
  await assert.rejects(
    new GitdogApi(
      "https://example.convex.cloud",
      "https://gitdog.dev",
      store,
    ).call("query", "users/query:getCurrentUser"),
    (error) => error.message === NOT_SIGNED_IN,
  );
});

test("an unreachable backend is named with the reason instead of fetch failed", async (t) => {
  const url = await unusedUrl();
  const store = await savedSession(t, url);
  await assert.rejects(
    new GitdogApi(url, "https://gitdog.dev", store).call(
      "query",
      "users/query:getCurrentUser",
    ),
    (error) => {
      assert.equal(
        error.message,
        `Cannot reach Gitdog at ${url} (ECONNREFUSED). Check your network connection.`,
      );
      assert.equal(error.cause.message, "fetch failed");
      return true;
    },
  );
  assert.match(
    unreachable(
      "https://example.convex.cloud/api/query",
      new DOMException("The operation timed out.", "TimeoutError"),
    ).message,
    /^The request to Gitdog at https:\/\/example\.convex\.cloud timed out\. It may still finish on the server/,
  );
  assert.match(
    unreachable("https://example.convex.cloud", new TypeError("fetch failed"))
      .message,
    /\(fetch failed\)/,
  );
});

test("a logout that cannot reach the server keeps the session and names logout --local", async (t) => {
  const url = await unusedUrl();
  const store = await savedSession(t, url);
  await assert.rejects(
    logout(new CaptureUi(), false, store),
    /^Error: Cannot reach Gitdog at .*The session was not revoked; run npx gitdog@latest logout --local/,
  );
  assert.equal((await store.read()).refreshToken, "refresh");
  await logout(new CaptureUi(), true, store);
  assert.equal(await store.read(), undefined);
});

test("a damaged session names commands that still work on it", async (t) => {
  const store = await savedSession(t, "https://trusted.convex.cloud");
  for (const content of ["broken JSON", '{"token":"only"}', "[]"]) {
    await writeFile(store.path, content);
    for (const failing of [store.read(), logout(new CaptureUi(), false, store)])
      await assert.rejects(
        failing,
        /^Error: The saved session is damaged\. Run npx gitdog@latest login to replace it, or npx gitdog@latest logout --local to remove it\.$/,
      );
  }
  // Login saves without reading; logout --local clears without reading.
  await store.locked(() =>
    store.save({
      token: jwt(),
      refreshToken: "new",
      apiUrl: "https://trusted.convex.cloud",
      siteUrl: "https://gitdog.dev",
    }),
  );
  assert.equal((await store.read()).refreshToken, "new");
  await writeFile(store.path, "broken JSON");
  await logout(new CaptureUi(), true, store);
  assert.equal(await store.read(), undefined);
});

test("an expired GITDOG_TOKEN is reported before any request", async (t) => {
  const server = await mockServer(t, () => ({ name: "gitdog-user" }));
  const api = () =>
    new GitdogApi(server.url, "https://gitdog.dev", {
      async read() {
        throw new Error("The saved session must not be read");
      },
    });
  const expiry = Math.floor(Date.now() / 1000) - 60;
  useToken(t, jwt(expiry));
  await assert.rejects(
    api().call("query", "users/query:getCurrentUser"),
    (error) => {
      assert.match(
        error.message,
        /^GITDOG_TOKEN expired at \d{4}-.*Z\. Session tokens last one hour/,
      );
      assert.match(error.message, /project API key \(npx gitdog@latest keys/);
      assert.equal(
        error.message.includes(new Date(expiry * 1000).toISOString()),
        true,
      );
      return true;
    },
  );
  assert.equal(server.requests.length, 0);

  for (const token of [jwt(), "opaque-token-without-an-expiry"]) {
    process.env.GITDOG_TOKEN = token;
    assert.deepEqual(await api().call("query", "users/query:getCurrentUser"), {
      name: "gitdog-user",
    });
    assert.equal(server.requests.at(-1).authorization, `Bearer ${token}`);
  }
});

test("a token that expires mid-run stops the next request", async (t) => {
  const server = await mockServer(t, () => ({}));
  useToken(t, jwt());
  const api = new GitdogApi(server.url, "https://gitdog.dev");
  await api.call("query", "users/query:getCurrentUser");
  process.env.GITDOG_TOKEN = jwt(1);
  await assert.rejects(
    api.call("query", "users/query:getCurrentUser"),
    /GITDOG_TOKEN expired/,
  );
  assert.equal(server.requests.length, 1);
});
