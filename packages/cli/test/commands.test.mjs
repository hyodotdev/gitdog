import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  createProgram,
  normalizeArgv,
  jsonArguments,
} from "../dist/commands.js";
import { API_CATALOG, publicOperation } from "../dist/catalog.js";
import { Ui, VERSION, clean, errorMessage, safeJson } from "../dist/ui.js";
import { CaptureUi, fixture, jwt, mockServer, repository } from "./helpers.mjs";

const run = promisify(execFile);
const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

for (const desired of [true, false]) {
  test(`concurrent projects ${desired ? "enable" : "disable"} submits the desired server state`, async () => {
    let state = !desired;
    let reads = 0;
    let release;
    const bothRead = new Promise((resolve) => {
      release = resolve;
    });
    const writes = [];
    const api = {
      async call(_kind, path, args) {
        if (path === "repositories/query:get") {
          if (reads++ < 2) {
            const snapshot = { ...repository, isActive: state };
            if (reads === 2) release();
            await bothRead;
            return snapshot;
          }
          return { ...repository, isActive: state };
        }
        assert.equal(path, "repositories/mutation:toggleActive");
        assert.equal(args.isActive, desired);
        writes.push(args);
        state = args.isActive;
        return repository._id;
      },
    };
    await Promise.all(
      [1, 2].map(() =>
        createProgram({ api, ui: new CaptureUi() }).parseAsync(
          [
            "--project",
            "owner/repo",
            "--yes",
            "projects",
            desired ? "enable" : "disable",
          ],
          { from: "user" },
        ),
      ),
    );
    assert.equal(state, desired);
    assert.equal(writes.length, 2);
  });
}

const scenarios = [
  ["whoami", "query", "users/query:getCurrentUser", {}],
  ["projects list", "query", "repositories/query:list", {}],
  [
    "projects sync",
    "action",
    "repositories/action:syncRepository",
    { repositoryId: repository._id },
  ],
  [
    "index status --wait",
    "query",
    "repoIndexing/query:getIndexingStatus",
    { repositoryId: repository._id },
  ],
  [
    "index logs --limit 7",
    "query",
    "repoIndexing/query:getIndexingLogs",
    { repositoryId: repository._id, limit: 7 },
  ],
  [
    "index file src/index.ts",
    "action",
    "repoIndexing/fileContent:getFileContent",
    { repositoryId: repository._id, filePath: "src/index.ts" },
  ],
  [
    "index restart",
    "mutation",
    "repoIndexing/mutation:initializeIndexing",
    { repositoryId: repository._id },
  ],
  [
    "index learnings",
    "query",
    "repoLearnings/query:countByRepository",
    { repositoryId: repository._id },
  ],
  [
    "tickets list --status open --type issue --search bug --limit 4 --offset 2",
    "query",
    "tickets/query:list",
    {
      githubRepo: "owner/repo",
      status: "open",
      ticketType: "issue",
      search: "bug",
      limit: 4,
      offset: 2,
    },
  ],
  [
    "tickets pending --all --type pull_request",
    "query",
    "tickets/query:listPendingApproval",
    { ticketType: "pull_request", limit: 20, offset: 0 },
  ],
  [
    "tickets pending --all --type discussion",
    "query",
    "tickets/query:listPendingApproval",
    { ticketType: "discussion", limit: 20, offset: 0 },
  ],
  [
    "tickets get ticket-id",
    "query",
    "tickets/query:getById",
    { id: "ticket-id" },
  ],
  [
    "tickets delete ticket-id",
    "mutation",
    "tickets/mutation:softDelete",
    { id: "ticket-id" },
  ],
  [
    "tickets restore ticket-id",
    "mutation",
    "tickets/mutation:restore",
    { id: "ticket-id" },
  ],
  [
    "actions list ticket-id",
    "query",
    "ticketActions/query:listByTicket",
    { ticketId: "ticket-id" },
  ],
  [
    "actions approve action-id",
    "action",
    "ticketActions/action:approve",
    { actionId: "action-id" },
  ],
  [
    "actions reject action-id",
    "action",
    "ticketActions/action:reject",
    { actionId: "action-id" },
  ],
  [
    "reviews request ticket-id --yes",
    "action",
    "pullRequests/action:command",
    { ticketId: "ticket-id", command: "review" },
  ],
  [
    "reviews request ticket-id --full --yes",
    "action",
    "pullRequests/action:command",
    { ticketId: "ticket-id", command: "full_review" },
  ],
  [
    "reviews resolve ticket-id --yes",
    "action",
    "pullRequests/action:command",
    { ticketId: "ticket-id", command: "resolve" },
  ],
  [
    "reviews recheck action-id",
    "action",
    "pullRequests/action:recheck",
    { actionId: "action-id" },
  ],
  [
    "notifications list --unread",
    "query",
    "notifications/query:listUnread",
    {},
  ],
  [
    "notifications read-all",
    "mutation",
    "notifications/mutation:markAllAsRead",
    {},
  ],
  [
    "team members",
    "query",
    "repositoryMembers/query:list",
    { repositoryId: repository._id },
  ],
  [
    "team invite friend",
    "action",
    "invitations/action:create",
    {
      repositoryId: repository._id,
      inviteeGithubUsername: "friend",
      role: "viewer",
    },
  ],
  [
    "team role",
    "query",
    "repositoryMembers/query:getMyRole",
    { repositoryId: repository._id },
  ],
  [
    "team leave",
    "mutation",
    "repositoryMembers/mutation:leave",
    { repositoryId: repository._id },
  ],
  [
    "invitations accept invitation-id",
    "mutation",
    "invitations/mutation:accept",
    { invitationId: "invitation-id" },
  ],
  ["usage summary", "query", "tokenUsage/query:getCurrentMonthUsage", {}],
  ["usage projects", "query", "tokenUsage/query:getUsageByRepository", {}],
  ["billing status", "query", "subscriptions/query:getCurrent", {}],
  ["billing pricing", "query", "subscriptions/query:getPricingInfo", {}],
  ["github installations", "query", "github/query:getUserInstallations", {}],
  [
    "github bind 1234",
    "action",
    "github/action:saveInstallation",
    { installationId: 1234 },
  ],
  [
    "github retry 1234",
    "action",
    "github/action:retryRepositoryAccessReconciliation",
    { installationId: 1234 },
  ],
  ["account sync", "action", "users/action:ensureProfile", {}],
  ["admin status", "query", "admin/query:isAdmin", {}],
  [
    "admin logs --limit 4 --cursor next",
    "query",
    "admin/query:listAiLogs",
    { limit: 4, cursor: "next" },
  ],
];

for (const [input, expectedKind, expectedPath, expectedArgs] of scenarios) {
  test(`command maps to the public API: ${input}`, async () => {
    const calls = [];
    const api = {
      async call(kind, path, args = {}) {
        assert.equal(publicOperation(path).kind, kind);
        calls.push({ kind, path, args });
        if (
          ["repositories/query:get", "repositories/query:getById"].includes(
            path,
          )
        )
          return repository;
        if (path === "repoIndexing/query:getIndexingStatus")
          return { status: "completed", ragStatus: "completed" };
        return { success: true };
      },
    };
    const ui = new CaptureUi();
    const program = createProgram({ api, ui });
    await program.parseAsync(
      ["--yes", "--project", "owner/repo", ...input.split(" ")],
      { from: "user" },
    );
    assert.deepEqual(calls.at(-1), {
      kind: expectedKind,
      path: expectedPath,
      args: expectedArgs,
    });
  });
}

test("github verify starts access verification and accepts only GitHub URLs", async () => {
  const run = async (url) => {
    const calls = [];
    const api = {
      async call(kind, path, args = {}) {
        calls.push({ kind, path, args });
        return { url };
      },
    };
    const ui = new CaptureUi();
    await createProgram({ api, ui }).parseAsync(["github", "verify"], {
      from: "user",
    });
    return { calls, ui };
  };

  const { calls, ui } = await run(
    "https://github.com/login/oauth/authorize?state=x",
  );
  assert.deepEqual(calls, [
    {
      kind: "action",
      path: "github/action:startAccessVerification",
      args: { returnPath: "/repositories/connect" },
    },
  ]);
  assert.equal(
    ui.values[0].url,
    "https://github.com/login/oauth/authorize?state=x",
  );
  await assert.rejects(
    run("https://evil.example/login"),
    /unexpected GitHub authorization URL/,
  );
  await assert.rejects(
    run("https://github.com/evil/login/oauth/authorize"),
    /unexpected GitHub authorization URL/,
  );
  await assert.rejects(run(undefined), /unexpected GitHub authorization URL/);
});

test("mutation confirmation happens before a GitHub action executes", async () => {
  let called = false;
  const api = {
    async call() {
      called = true;
    },
  };
  const program = createProgram({ api, ui: new CaptureUi() });
  await assert.rejects(
    program.parseAsync(["actions", "approve", "id"], { from: "user" }),
    /Confirmation required/,
  );
  assert.equal(called, false);
});

test("API escape hatch excludes internal operations and passes explicit public arguments", async () => {
  const calls = [];
  const api = {
    async call(...args) {
      calls.push(args);
      return {};
    },
  };
  const ui = new CaptureUi();
  await createProgram({ api, ui }).parseAsync(
    ["api", "call", "tickets/query:list", "--data", '{"limit":3}'],
    { from: "user" },
  );
  assert.deepEqual(calls[0], ["query", "tickets/query:list", { limit: 3 }]);
  await assert.rejects(
    createProgram({ api, ui }).parseAsync(
      ["api", "call", "repositories/internalMutation:delete"],
      { from: "user" },
    ),
    /Unknown public/,
  );
  assert.equal(calls.length, 1);
});

test("JSON argument files preserve newlines and reject arrays", async (t) => {
  const path = join(await fixture(t), "args.json");
  await writeFile(
    path,
    JSON.stringify({
      feedback: "Line one\nLine two with `literal` and $(text).",
    }),
  );
  assert.deepEqual(await jsonArguments(`@${path}`), {
    feedback: "Line one\nLine two with `literal` and $(text).",
  });
  await assert.rejects(jsonArguments("[]"), /JSON object/);
  await assert.rejects(jsonArguments("broken"), /JSON object/);
});

test("Firebase-style colon aliases only rewrite the command token", () => {
  assert.deepEqual(
    normalizeArgv(["--project", "owner/repo", "projects:list", "--json"]),
    ["--project", "owner/repo", "projects", "list", "--json"],
  );
  assert.deepEqual(
    normalizeArgv(["--config", "projects:list", "projects:list"]),
    ["--config", "projects:list", "projects", "list"],
  );
  assert.deepEqual(normalizeArgv(["provider-keys:list"]), [
    "provider-keys",
    "list",
  ]);
  assert.deepEqual(normalizeArgv(["ai-keys:check", "openai"]), [
    "ai-keys",
    "check",
    "openai",
  ]);
  assert.deepEqual(
    normalizeArgv(["actions", "request-changes", "id", "api:call"]),
    ["actions", "request-changes", "id", "api:call"],
  );
});

test("terminal output strips control characters from untrusted content", () => {
  assert.equal(
    clean("safe\x1b]52;c;YXR0YWNr\x07\x1b[31mred\x1b[0m\rtext"),
    "saferedtext",
  );
});

test("mascot onboarding, help, version and machine output run under Node", async (t) => {
  const directory = await fixture(t);
  const env = { ...process.env, GITDOG_CONFIG_DIR: directory, NO_COLOR: "1" };
  delete env.GITDOG_TOKEN;
  const banner = await run(process.execPath, [entry], { env });
  assert.match(banner.stdout, /G I T D O G/);
  assert.match(banner.stdout, /[█▄▀▙▟]/u);
  assert.doesNotMatch(banner.stdout, /\ufffd/u);
  assert.match(banner.stdout, /npx gitdog@latest init/);
  const json = await run(process.execPath, [entry, "--json"], { env });
  assert.equal(JSON.parse(json.stdout).version, VERSION);
  assert.equal(json.stderr, "");
  const version = await run(process.execPath, [entry, "--version"], { env });
  assert.equal(version.stdout.trim(), VERSION);
  const help = await run(process.execPath, [entry, "projects:list", "--help"], {
    env,
  });
  assert.match(help.stdout, /List owned and shared/);
  const onboardingHelp = await run(process.execPath, [entry, "--help"], {
    env,
  });
  assert.match(onboardingHelp.stdout, /npx gitdog@latest login/);
});

test("JSON errors have a nonzero exit status and never print a banner", async (t) => {
  const directory = await fixture(t);
  const env = { ...process.env, GITDOG_CONFIG_DIR: directory };
  delete env.GITDOG_TOKEN;
  for (const args of [
    ["--json", "missing-command"],
    ["--json", "tickets", "list", "--limit", "1oops"],
    ["--json", "whoami"],
  ]) {
    await assert.rejects(
      run(process.execPath, [entry, ...args], { env }),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, "");
        assert.equal(typeof JSON.parse(error.stderr).error.message, "string");
        return true;
      },
    );
  }
});

test("all catalog paths are unique public functions and version matches the npm package", async () => {
  assert.equal(
    new Set(API_CATALOG.map((entry) => entry.path)).size,
    API_CATALOG.length,
  );
  assert.equal(API_CATALOG.length, 101);
  assert.equal(
    API_CATALOG.every(
      (entry) =>
        !entry.path.includes("internal") &&
        ["query", "mutation", "action"].includes(entry.kind),
    ),
    true,
  );
  const pkg = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(VERSION, pkg.version);
  const readme = await readFile(
    new URL("../README.md", import.meta.url),
    "utf8",
  );
  const pins = [
    ...readme.matchAll(/(?:gitdog@|terminal\.svg\?v=)(\d+\.\d+\.\d+)/g),
  ].map((match) => match[1]);
  assert.ok(pins.length > 0);
  assert.deepEqual([...new Set(pins)], [VERSION]);
});

test("sync failures are reported as failures rather than successful commands", async () => {
  const api = {
    async call(_kind, path) {
      return path.endsWith(":get")
        ? repository
        : { success: false, message: "Access was revoked." };
    },
  };
  await assert.rejects(
    createProgram({ api, ui: new CaptureUi() }).parseAsync(
      ["--project", "owner/repo", "projects", "sync"],
      { from: "user" },
    ),
    /Access was revoked/,
  );
});

test("table output retains the next-page cursor", () => {
  const ui = new CaptureUi();
  ui.json = false;
  ui.table = () => {};
  Object.getPrototypeOf(Object.getPrototypeOf(ui)).output.call(ui, {
    items: [{ name: "Log" }],
    hasMore: true,
    nextCursor: "next-page",
  });
  assert.match(ui.messages.at(-1), /--cursor "next-page"/);
});

test("table output without a cursor names --offset for the next page", () => {
  const ui = new CaptureUi();
  ui.json = false;
  ui.table = () => {};
  Object.getPrototypeOf(Object.getPrototypeOf(ui)).output.call(ui, {
    items: [{ title: "One" }, { title: "Two" }],
    hasMore: true,
  });
  assert.equal(
    ui.messages.at(-1),
    "Showing 2. More results are available; use --offset and --limit for more.",
  );
});

test("admin page sizes match the backend's 100-record limit", async () => {
  for (const name of ["logs", "payments", "subscriptions"]) {
    const program = createProgram({
      api: {
        async call() {
          throw new Error("Must not call API");
        },
      },
      ui: new CaptureUi(),
    }).exitOverride();
    program.configureOutput({ writeErr: () => {} });
    await assert.rejects(
      program.parseAsync(["admin", name, "--limit", "101"], { from: "user" }),
      /between 1 and 100/,
    );
  }
});

test("index polling passes the remaining deadline into each request", async () => {
  const api = {
    async call(_kind, path, _args, options) {
      if (path.endsWith(":get")) return repository;
      assert.equal(options.timeoutMs <= 1000 && options.timeoutMs > 0, true);
      return { status: "completed", ragStatus: "completed" };
    },
  };
  await createProgram({ api, ui: new CaptureUi() }).parseAsync(
    ["--project", "owner/repo", "index", "status", "--wait", "--timeout", "1"],
    { from: "user" },
  );
});

test("C1 controls and bidi overrides never reach the terminal raw", () => {
  const hostile = "a\u009b31mb\u009d8;;x\u009cc‮d⁦e";
  assert.equal(clean(hostile), "ab8;;xcde");
  const json = safeJson({ title: hostile });
  assert.equal(/[\u0080-\u009f‪-‮⁦-⁩]/.test(json), false);
  assert.deepEqual(JSON.parse(json), { title: hostile });
});

/** Run the built CLI without a terminal and return how it failed. */
async function failure(t, args, extra = {}) {
  const env = {
    ...process.env,
    GITDOG_CONFIG_DIR: await fixture(t),
    NO_COLOR: "1",
    ...extra,
  };
  for (const name of ["GITDOG_TOKEN", "GITDOG_API_KEY", "GITDOG_API_KEY_FILE"])
    if (!(name in extra)) delete env[name];
  try {
    await run(process.execPath, [entry, ...args], { env });
  } catch (error) {
    return error;
  }
  assert.fail(`gitdog ${args.join(" ")} must fail`);
}

test("subcommand usage errors are JSON on stderr with --json", async (t) => {
  for (const [args, expected] of [
    [["tickets", "get"], /missing required argument 'id'/],
    [["tickets"], /needs a subcommand\. Add --help/],
    [["projects", "lst"], /unknown command 'lst'[^]*Did you mean list/],
    [["whoami", "extra"], /too many arguments/],
    [["tickets", "list", "--status", "stale"], /Allowed choices are open/],
  ]) {
    const error = await failure(t, ["--json", ...args]);
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.match(JSON.parse(error.stderr).error.message, expected);
  }
});

test("usage errors redact a secret-looking unknown option", async (t) => {
  const secret = `gdk_${"a".repeat(64)}`;
  const json = await failure(t, [
    "--json",
    "tickets",
    "list",
    `--bogus=${secret}`,
  ]);
  assert.equal(json.stderr.includes(secret), false);
  assert.match(
    JSON.parse(json.stderr).error.message,
    /unknown option '--bogus=\[redacted API key\]'/,
  );
  const plain = await failure(t, ["tickets", "list", `--bogus=${secret}`]);
  assert.equal(plain.code, 1);
  assert.equal(plain.stderr.includes(secret), false);
  assert.match(plain.stderr, /unknown option '--bogus=\[redacted API key\]'/);
  assert.match(plain.stderr, /Usage: gitdog tickets list/);
});

test("an unknown root command is named, with a suggestion", async (t) => {
  const plain = await failure(t, ["projcts", "list"]);
  assert.equal(plain.code, 1);
  assert.equal(plain.stdout, "");
  assert.match(plain.stderr, /unknown command 'projcts'/);
  assert.match(plain.stderr, /Did you mean projects\?/);
  const json = await failure(t, ["--json", "nosuchcmd"]);
  assert.equal(
    JSON.parse(json.stderr).error.message,
    "error: unknown command 'nosuchcmd'",
  );
});

test("server errors show the server's message, or the request ID to report", async (t) => {
  assert.equal(
    errorMessage(
      Object.assign(new Error("[Request ID: abc123] Server Error"), {
        data: { code: "FORBIDDEN", message: "This key cannot do that." },
      }),
    ),
    "This key cannot do that.",
  );
  assert.equal(
    errorMessage(
      Object.assign(new Error("Server Error"), { data: "Plain reason." }),
    ),
    "Plain reason.",
  );
  assert.match(
    errorMessage(new Error("[Request ID: abc123] Server Error")),
    /request ID abc123\)\. Run npx gitdog@latest whoami/,
  );
  const detailed = "[Request ID: abc123] Server Error\nUncaught Error: detail";
  assert.equal(errorMessage(new Error(detailed)), detailed);
  assert.equal(errorMessage("text"), "Unexpected error.");

  const secret = `gdk_${"b".repeat(64)}`;
  const server = await mockServer(t, (call) => {
    if (call.path === "users/query:getCurrentUser")
      throw Object.assign(new Error("[Request ID: abc123] Server Error"), {
        data: { code: "FORBIDDEN", message: `Key ${secret} was revoked.` },
      });
    throw new Error("[Request ID: def456] Server Error");
  });
  const env = { GITDOG_TOKEN: jwt() };
  const readable = await failure(
    t,
    ["--json", "--api-url", server.url, "whoami"],
    env,
  );
  assert.deepEqual(JSON.parse(readable.stderr), {
    error: { message: "Key [redacted API key] was revoked." },
  });
  const redacted = await failure(
    t,
    ["--api-url", server.url, "usage", "summary"],
    env,
  );
  assert.match(redacted.stderr, /^\nError: Gitdog could not complete/);
  assert.match(redacted.stderr, /request ID def456/);
});

test("an approval that posted nothing fails with the reason", async (t) => {
  const approve = (result) =>
    createProgram({
      api: { call: async () => result },
      ui: new CaptureUi(),
    }).parseAsync(["--yes", "actions", "approve", "action-id"], {
      from: "user",
    });
  await assert.rejects(
    approve({ success: false, reason: "Repository is paused" }),
    /^Error: Nothing was posted: Repository is paused\.$/,
  );
  await assert.rejects(
    approve({ success: false, refreshing: true }),
    /Nothing was posted: Gitdog is refreshing this response/,
  );
  await approve({ success: true });

  const server = await mockServer(t, () => ({
    success: false,
    reason: "Ticket is no longer open",
  }));
  const error = await failure(
    t,
    ["--json", "--yes", "--api-url", server.url, "actions", "approve", "id"],
    { GITDOG_TOKEN: jwt() },
  );
  assert.equal(error.code, 1);
  assert.equal(error.stdout, "");
  assert.deepEqual(JSON.parse(error.stderr), {
    error: { message: "Nothing was posted: Ticket is no longer open." },
  });
});

test("a review request that starts no review fails unless the commit is covered", async () => {
  const request = async (status, ...flags) => {
    const ui = new CaptureUi();
    await createProgram({
      api: {
        call: async () => ({ command: "review", status, actionId: null }),
      },
      ui,
    }).parseAsync(["--yes", "reviews", "request", "ticket-id", ...flags], {
      from: "user",
    });
    return ui;
  };
  for (const [status, expected] of [
    ["closed", /Review not started: Gitdog reviews open pull requests/],
    ["bot_author", /Review not started: .*opened by bots/],
    ["stale", /Review not started: .*newer update/],
    ["unavailable", /Review not started: .*pullRequestReviewsEnabled/],
  ])
    await assert.rejects(request(status, "--full"), expected);
  for (const [status, expected] of [
    ["running", /already running/],
    ["up_to_date", /already reviewed\. Add --full/],
    ["awaiting_approval", /waiting for approval/],
  ]) {
    const ui = await request(status);
    assert.equal(ui.values.length, 1);
    assert.equal(ui.values[0].status, status);
    assert.match(ui.messages.at(-1), expected);
  }
  const started = await request("started");
  assert.equal(started.values[0].status, "started");
  assert.deepEqual(started.messages, []);
});

test("whoami fails when the server knows no signed-in user", async () => {
  await assert.rejects(
    createProgram({
      api: { call: async () => null },
      ui: new CaptureUi(),
    }).parseAsync(["whoami"], { from: "user" }),
    /^Error: Not signed in\. Run npx gitdog@latest login\.$/,
  );
});

test("an empty answer is checked against the session once before it is shown", async () => {
  let checks = 0;
  const api = (answer, signedIn) => ({
    call: async (_kind, path) =>
      path === "repositories/query:get" ? repository : answer,
    async assertSignedIn() {
      checks++;
      if (!signedIn) throw new Error("Not signed in.");
    },
  });
  const list = async (dependency) => {
    const ui = new CaptureUi();
    await createProgram({ api: dependency, ui }).parseAsync(
      ["--project", "owner/repo", "tickets", "list"],
      { from: "user" },
    );
    return ui.values;
  };
  for (const empty of [null, [], { items: [], total: 0 }])
    await assert.rejects(list(api(empty, false)), /Not signed in/);
  assert.equal(checks, 3);
  assert.deepEqual(await list(api([], true)), [[]]);
  assert.equal(checks, 4);
  const tickets = { items: [{ githubNumber: 1 }], total: 1 };
  assert.deepEqual(await list(api(tickets, false)), [tickets]);
  assert.equal(checks, 4);
});

test("a session the server no longer accepts is not shown as empty data", async (t) => {
  let signedIn = false;
  const server = await mockServer(t, (call) => {
    switch (call.path) {
      case "auth:isAuthenticated":
        return signedIn;
      case "repositories/query:list":
        return [];
      default:
        return null;
    }
  });
  const directory = await fixture(t);
  await writeFile(
    join(directory, "session.json"),
    JSON.stringify({
      token: jwt(),
      refreshToken: "refresh",
      apiUrl: server.url,
      siteUrl: "https://gitdog.dev",
    }),
  );
  const saved = { GITDOG_CONFIG_DIR: directory };
  for (const args of [
    ["projects", "list"],
    ["whoami"],
    ["--project", "owner/repo", "status"],
    ["account", "sync"],
  ]) {
    const error = await failure(t, ["--json", ...args], saved);
    assert.equal(error.stdout, "");
    assert.deepEqual(JSON.parse(error.stderr), {
      error: { message: "Not signed in. Run npx gitdog@latest login." },
    });
  }
  const token = await failure(
    t,
    ["--json", "--api-url", server.url, "projects", "list"],
    { GITDOG_TOKEN: jwt() },
  );
  assert.match(
    JSON.parse(token.stderr).error.message,
    /did not accept GITDOG_TOKEN/,
  );

  signedIn = true;
  const env = { ...process.env, ...saved };
  delete env.GITDOG_TOKEN;
  const listed = await run(
    process.execPath,
    [entry, "--json", "projects", "list"],
    { env },
  );
  assert.deepEqual(JSON.parse(listed.stdout), []);
  assert.equal(
    server.requests.filter((call) => call.path === "auth:isAuthenticated")
      .length,
    6,
  );
});

test("account sync confirms instead of printing null", async () => {
  const ui = new CaptureUi();
  await createProgram({ api: { call: async () => null }, ui }).parseAsync(
    ["account", "sync"],
    { from: "user" },
  );
  assert.deepEqual(ui.values, [{ synced: true }]);
  assert.match(ui.messages.at(-1), /Your Gitdog profile is ready/);
});

test("a list of only the newest tickets says so", (t) => {
  const notices = [];
  t.mock.method(process.stdout, "write", () => true);
  t.mock.method(process.stderr, "write", (text) => notices.push(text));
  new Ui(false).output({ items: [], hasMore: false, scanLimited: true });
  t.mock.restoreAll();
  assert.match(notices.join(""), /Only your newest tickets were checked/);
});

test("a confirmation that cannot be asked names --yes", async (t) => {
  await assert.rejects(
    new Ui(true).confirm("Revoke project API key abc?"),
    /^Error: Revoke project API key abc\? Pass --yes to confirm;/,
  );
  await new Ui(true).confirm("Revoke project API key abc?", true);
  await assert.rejects(
    new Ui(true).ask("Repository (owner/repo)"),
    /cannot ask for "Repository \(owner\/repo\)".*Pass it as an argument/,
  );
  for (const args of [
    ["keys", "revoke", "a".repeat(24)],
    ["--json", "actions", "approve", "action-id"],
    ["api", "call", "tickets/mutation:restore", "--data", '{"id":"x"}'],
  ]) {
    const error = await failure(t, args);
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Pass --yes to confirm/);
  }
});
