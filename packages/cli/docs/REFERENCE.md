# Command reference

Detailed commands, credentials and development setup for [Gitdog CLI](../README.md).

Every command below works without global installation: replace `gitdog` with
`npx gitdog@latest` (add `--yes` before the package name in non-interactive scripts).
For example: `npx gitdog@latest login`. An optional global installation with
`npm install --global gitdog` provides the shorter `gitdog` command.

## Sign in

`gitdog login` opens GitHub in your browser. Use a browser on the same computer,
or pass `--no-browser` to open the printed URL yourself. Ctrl+C cancels the entire
sign-in flow. The browser callback listens on the first free loopback port from
41721 to 41725 and times out after five minutes. When sign-in
finishes, your browser shows the result on Gitdog and the tab can be closed.

## Projects, like Firebase

A Gitdog project is an authorized GitHub repository connected to your workspace.
Creating one connects it to Gitdog and schedules indexing; it does not create a
new GitHub repository. GitHub App permissions remain controlled by GitHub.

```sh
gitdog github install
gitdog github verify
gitdog github recover
gitdog projects available
gitdog projects create owner/repo
gitdog init owner/repo --alias production

gitdog use owner/another-repo --add staging
gitdog use production
gitdog use --list
gitdog projects list
gitdog status --project staging
gitdog open
```

`init` detects the current checkout's GitHub `origin` and offers it as the default
in interactive mode. Supply `owner/repo` explicitly in scripts. It writes a
portable `gitdog.json`; running from a nested directory finds the nearest parent
configuration. Existing files are preserved unless `--force` is supplied.

```json
{
  "version": 1,
  "defaultProject": "production",
  "projects": {
    "production": {
      "repository": "owner/repo",
      "settings": {
        "requireApproval": true,
        "issueResponseStyle": "Be concise and provide concrete examples."
      }
    }
  }
}
```

The configuration may be committed: it contains project names and settings,
never credentials. `--project` accepts an alias, `owner/repo`, or a Convex
repository ID. `--config` selects an explicit configuration file. Endpoint URLs
are deliberately kept out of project configuration so checking out a repository
cannot redirect saved credentials to another server.

## Project API keys

Create a project and issue a key with an owner login:

```sh
gitdog projects create owner/repo
gitdog init owner/repo
gitdog keys create --name ci --write --expires-in 30
gitdog keys list
```

The one-time secret is saved to a `0600` JSON file in the private credentials
directory. Output contains the key ID, prefix, permissions, expiry and file
path, never the secret. `--out /private/path/key.json` selects another new file.
Existing files are preserved. The server stores only a SHA-256 hash of a random
256-bit secret. Default expiry is 30 days; `--expires-in` accepts 1–365 days.
Each project supports 50 unrevoked keys. Metadata lists support `--limit` and
`--cursor`. Keep key files out of Git and transfer them through a secret manager.

Use the returned file without an owner session:

```sh
gitdog --key-file /private/path/key.json keys check
gitdog --key-file /private/path/key.json projects list
gitdog --key-file /private/path/key.json init owner/repo
gitdog --key-file /private/path/key.json config get --remote
gitdog --key-file /private/path/key.json config set autoFormatIssue false
gitdog --key-file /private/path/key.json config push --yes
gitdog --key-file /private/path/key.json tickets list
gitdog --key-file /private/path/key.json index files
```

Default scope is `read`. `--write` adds project settings and ticket
delete/restore permissions. Keys access only their own project. Project/key
creation, billing, member management and GitHub write approvals require an owner
login, and so do the approval gates (`requireApproval`,
`requireApprovalForDiscussions`, `requireApprovalForPullRequests`) and response
styles (`issueResponseStyle`, `discussionResponseStyle`): a key may resend their
current values, as `config push` does, but not change them. Failed key requests
never fall back to a saved owner session.

```sh
gitdog keys revoke KEY_ID --yes
```

Revocation immediately blocks subsequent requests and is safe to repeat. The
default local copy is also removed; remove custom copies or CI secrets yourself.
Project disconnection immediately invalidates its keys and deletes their metadata
during cleanup. Expired keys, missing owners and revoked GitHub connections fail
authentication too.

`GITDOG_API_KEY_FILE` is an alternative to `--key-file`. CI may supply a raw
`GITDOG_API_KEY` through a secret store and set `GITDOG_API_URL`. Do not combine
raw-key and file modes. Files are bound to their API origin. Unset key variables
to use the owner session for key management. `doctor` identifies the selected
authentication mode; `keys check` verifies it with a live request.

The HTTP endpoint is `https://YOUR_DEPLOYMENT.convex.site/v1/cli`. Supply the key
in `X-Gitdog-Api-Key` with `Content-Type: application/json` and a body such as
`{"kind":"query","path":"repositories/query:list","args":{}}`. Responses are
`{"value":...}` or `{"error":{"code":"UNAUTHORIZED","message":"..."}}` with
appropriate HTTP status codes. Every request checks the key and runs its
operation in the same transaction. Each key allows 60 requests a minute; more
fail with HTTP 429 and `{"error":{"code":"RATE_LIMITED","message":"Too many
requests: ..."}}` until the minute is over.

Key operations cover project list/get/settings, indexing status/logs, cached
files, learning counts, ticket list/pending/get/delete/restore and action reads.
They return what the signed-in commands return: `tickets list` gives a page with
`hasMore` and per-ticket `pendingActionCount`, and `tickets pending` scans up to
1,000 open tickets and gives `total`. Ticket and action reads are bounded to 500
actions per ticket and a 6 MB action read budget; over-limit requests fail
explicitly. Read cached files with `{"kind":"action","path":"repoIndexing/fileContent:getFileContent",...}`. Advanced `api call` secret issuance
is disabled: use `keys create` for secure file output. Custom backends must include the companion `apiKeys` functions, schema and HTTP route.

## Your own AI provider keys

Run generation for the projects you own on your own Anthropic or OpenAI API
key. That usage is billed by your provider and does not use Gitdog tokens.

```sh
gitdog provider-keys list
gitdog provider-keys set anthropic           # prompts without echoing the key
printf %s "$OPENAI_API_KEY" | gitdog provider-keys set openai --stdin
gitdog provider-keys check openai
gitdog provider-keys models                 # models and efforts you can choose
gitdog provider-keys model anthropic claude-sonnet-5-5 --effort high  # no --effort: the model default
gitdog provider-keys model anthropic default  # follow Gitdog's default again
gitdog provider-keys priority               # which key runs first when both are saved
gitdog provider-keys priority openai        # run OpenAI first, Anthropic as backup
gitdog provider-keys remove openai --yes
```

With one key saved, only that key runs. With both, the key chosen by
`priority` runs first (Anthropic unless you change it) and the other takes over
only when the first runs out of credit, is rejected or cannot use its model.
Gitdog never falls back to its own keys while you have a key saved.

Until you choose a model, a key runs Gitdog's default model and effort, also
after they change; `list` then shows `followsDefault`. A model you choose stays,
even if it is the default at that moment.

`ai-keys` is an alias. Keys are never accepted as arguments, so they stay out
of shell history; in scripts pipe them with `--stdin`. `list` shows only the
provider, the last four characters, status (`active`, `invalid`,
`out_of_credit`, `unreadable` or `checks_unavailable`), its role among keys
that work right now (`primary` runs reviews, `backup` takes over; an
out-of-credit key is retried after an hour and regains its role once it works) and when the key was last checked. `check`
asks the provider again, for example after adding credit. Key checks are
limited to five per account every ten minutes. Advanced `api call` refuses
`providerApiKeys/action:save` for the same reason.

The CLI never writes a provider key to `~/.config/gitdog` or anywhere else,
never reads your local Claude Code or Codex credentials (`~/.claude`,
`~/.codex`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), and redacts anything shaped
like a provider key from its output. The key goes over HTTPS (plain HTTP only
to a localhost backend) to the backend chosen by `--api-url`, `GITDOG_API_URL`
or your login. When that is not Gitdog's default backend, `set` names it and
asks for confirmation before it reads the key; where it cannot prompt (with
`--stdin`, `--json` or outside a terminal) it stops unless you pass `--yes`.
Gitdog stores the key encrypted and never returns it. Usage on your key is not
capped by Gitdog, so set a spend limit with your provider.

## Configure every automation setting

```sh
gitdog config keys
gitdog config get
gitdog config get --remote
gitdog config set requireApproval false
gitdog config set issueResponseStyle 'Answer in Korean, with concise examples.'
gitdog config push --dry-run
gitdog config push
gitdog config pull
```

`set` edits local configuration. `push` shows before/after changes, asks for
confirmation, applies them and verifies the saved values. Partial configurations
are merged with current server settings; omitted settings are preserved. Use
`--yes` for a deliberate non-interactive application. `pull` confirms before
replacing local settings. No-op pushes do not write to the server.

| Issue settings                 | Discussion settings                      | Type    |
| ------------------------------ | ---------------------------------------- | ------- |
| `issueAssistantEnabled`        | `discussionAssistantEnabled`             | Boolean |
| `autoFormatIssue`              | `autoFormatDiscussion`                   | Boolean |
| `autoAnswerQuestions`          | `autoAnswerDiscussionQuestions`          | Boolean |
| `tagMaintainersForCodeChanges` | `tagMaintainersForDiscussionCodeChanges` | Boolean |
| `requireApproval`              | `requireApprovalForDiscussions`          | Boolean |
| `issueResponseStyle`           | `discussionResponseStyle`                | String  |

| Pull request settings            | Type    | Default when unset |
| -------------------------------- | ------- | ------------------ |
| `pullRequestReviewsEnabled`      | Boolean | `false`            |
| `pullRequestSuggestionsEnabled`  | Boolean | `true`             |
| `requireApprovalForPullRequests` | Boolean | `false`            |

A setting added by a newer Gitdog server is left out of what an older CLI
reads, so a pinned CLI keeps working; setting it needs a CLI that knows it.

## Feature inventory

The implementation was compared with every public function in the Gitdog
backend (`convex/`). Friendly commands cover normal workflows; `api list`,
`api describe` and `api call` expose the public API catalog. Internal functions
are excluded. All authorization is enforced by the backend.

| Feature                  | Commands                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Authentication           | `login`, `logout`, `whoami`, `doctor`                                                                      |
| Projects                 | `init`, `use`, `status`, `open`, `projects list/available/create/get/reconnect/sync/enable/disable/delete` |
| Project API keys         | `keys create/list/check/revoke`                                                                            |
| Your own AI keys         | `provider-keys list/set/check/models/model/priority/remove`                                                |
| Automation settings      | `config keys/get/set/pull/push`                                                                            |
| Indexing and cached code | `index status/logs/files/file/restart/learnings`                                                           |
| Issues and discussions   | `tickets list/pending/get/delete/restore`                                                                  |
| Assistant approvals      | `actions list/get/approve/reject/request-changes`                                                          |
| Pull request reviews     | `reviews request [--full]/resolve/recheck`                                                                 |
| Notifications            | `notifications list/count/read/read-all`                                                                   |
| Members and sharing      | `team members/role/invite/invitations/remove/leave`                                                        |
| Incoming invitations     | `invitations list/accept/reject/cancel`                                                                    |
| Usage and quota          | `usage summary/projects/estimate/quota`                                                                    |
| Plans and token packs    | `billing status/pricing/checkout`                                                                          |
| Account                  | `account profile/sync/consent`                                                                             |
| GitHub App access        | `github install/installations/verify/recover/bind/retry`                                                   |
| Administration           | `admin status/stats/logs/payments/subscriptions/call` (administrator accounts only)                        |
| Complete public API      | `api list/describe/call`                                                                                   |

`repos` is an alias for `projects`. Firebase-style colon commands work too:
`projects:list`, `projects:create`, `config:push`, `tickets:pending`,
`provider-keys:list`.

```sh
gitdog tickets pending --type issue
gitdog tickets list --all --status open --search regression --limit 20 --offset 20
gitdog actions get ACTION_ID
gitdog actions approve ACTION_ID
gitdog actions request-changes ACTION_ID 'Include a minimal reproduction.'

gitdog index status --wait --timeout 300
gitdog index logs --limit 50
gitdog index file src/index.ts
gitdog projects sync

gitdog team invite username
gitdog team invitations --pending
gitdog invitations accept INVITATION_ID
gitdog usage summary
gitdog billing checkout pro --open
gitdog billing checkout small
```

Approval executes the approved action on GitHub. Project deletion disconnects
the Gitdog project and removes cached Gitdog data; the GitHub repository is
preserved. `index file` prints the cached file's text in `content` (null for
binary files); text past 1 MiB is cut and `truncated` is true. Invitations
expire after 14 days; a member can always `team leave`. Team features and
ownership restrictions follow the web app's plan and access rules. Checkout returns a secure link; purchasing requires completing
the provider's checkout. In `usage summary`, `totalTokens` is the quota used:
Claude Opus 5.6 counts each provider token twice, so it is larger than
`totalInputTokens` plus `totalOutputTokens`, which are raw provider counts.
Account eligibility and policy consent are completed in
the browser using `account consent`, or through an explicitly selected public
API operation. Consent is never inferred from login.

Inspect an operation's validator before sending exact arguments.

```sh
gitdog api list
gitdog api describe tickets/query:list
gitdog api call tickets/query:list --data '{"limit":10,"offset":0}' --json
```

Queries run directly. Advanced mutations and actions require confirmation or
`--yes`; review their arguments before execution. Use `--data @file.json` for
multiline feedback or complex arguments. GitHub webhooks, AI generation,
indexing, learning extraction and scheduled jobs stay on the server; they
are triggered by the same connection, sync and approval flows as the web app.
There is no MCP server or MCP integration in this package.

## Scripting and credentials

```sh
gitdog projects list --json
gitdog config push --project production --yes --json
gitdog tickets pending --project owner/repo --json
```

`--json` emits one JSON result to stdout without banners, colors, progress
messages or interactive questions. Errors are JSON on stderr with a nonzero
exit status. Commands requiring confirmation also need `--yes`. Browser login
is interactive and rejects `--json`. `--help` and `--version` keep their standard
text output.

| Environment variable  | Purpose                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `GITDOG_API_KEY_FILE` | Project API key file; equivalent to `--key-file`                                                          |
| `GITDOG_API_KEY`      | Raw project API key from a secret store; set `GITDOG_API_URL` too                                         |
| `GITDOG_TOKEN`        | An existing Gitdog session token; it expires one hour after it was issued and is never saved or refreshed |
| `GITDOG_CONFIG_DIR`   | Private credentials directory; defaults to `$XDG_CONFIG_HOME/gitdog` or `~/.config/gitdog`                |
| `GITDOG_API_URL`      | Explicit backend override; also available as `--api-url`                                                  |
| `GITDOG_HTTP_URL`     | Project API key endpoint origin; defaults to the API URL with `.convex.cloud` replaced by `.convex.site`  |
| `GITDOG_SITE_URL`     | Explicit website override; also available as `--site-url`                                                 |
| `GITDOG_NO_BANNER=1`  | Hide the dog banner                                                                                       |
| `NO_COLOR=1`          | Disable ANSI color                                                                                        |

`GITDOG_TOKEN` is a Gitdog session token, not a GitHub personal access token. Treat
it as a secret. It lasts one hour and the CLI never refreshes it, so an expired
token is reported before any request; for CI and other long-running automation,
use a project API key (`keys create`) instead. Browser sessions refresh
automatically; rotation and logout are serialized with a credential lock.
Sessions are bound to their API origin. Credential directories use mode `0700`
and files use `0600` on POSIX systems; Windows uses the account's filesystem ACLs.
Credentials are stored locally as JSON, so keep the directory private.

`logout` revokes the current server session before clearing the saved session.
If the server is unavailable or the credential file is damaged, `logout --local`
removes only local credentials. Unset `GITDOG_TOKEN` before revoking a saved
browser session. Stale locks from an interrupted process produce a diagnostic
with the lock path; remove that lock only after the other Gitdog process exits.

For a development backend:

```sh
gitdog login --api-url https://your-deployment.convex.cloud --site-url http://localhost:5173
gitdog github install --app gitdogbot-dev
```

Custom URLs require HTTPS except for loopback development. The CLI opens only
GitHub's `https://github.com/login/oauth/authorize` page for sign-in and
`gitdog github verify`.

## Development and verification

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run test
bun scripts/sync-api.mjs --check
```

Tests run the compiled code under Node, including real local HTTP login and
token-refresh exchanges, state/redirect rejection, concurrent sessions, project
creation, settings round trips, command contracts and JSON errors. They do not
sign in to or modify a live Gitdog account. Set `GITDOG_TEST_DIR` to place
disposable fixtures on an external QA volume.

The separate live development test runs from this repository and requires
Convex administrator access, GitHub CLI access, and a public repository with at
most 100 files that the development GitHub App can already access:

```sh
GITDOG_DEV_DEPLOYMENT=<dev-deployment> GITDOG_TEST_REPORT_DIR=<report-dir> \
  bun run test:dev --repository owner/test-repo --installation INSTALLATION_ID
```

It targets only the named Convex development deployment (and verifies it is a
development deployment before running), refuses an installation with existing
development data, creates isolated test users, connects the real GitHub project,
checks concurrent project enable/disable commands, issues read/write keys,
uses them without owner credentials, verifies cached
file content against GitHub, checks access denial/revocation/expiry/disconnection,
and removes its project, keys, sessions, fixture data and unshared file storage.
It uses server-issued test sessions; browser OAuth is a separate test. Test users
cannot invoke paid AI work. Reports go to `GITDOG_TEST_REPORT_DIR`; temporary credentials stay in
the local private cache and are removed even if remote cleanup fails. Inspect the
report's cleanup result before retrying a failed run.

`scripts/sync-api.mjs` reads the repository's `convex` directory by default. Use
`--backend=/absolute/path/to/convex` for another checkout. Run it without
`--check` to regenerate the catalog when public functions change. The published
CLI includes the catalog and does not require the backend source at runtime.

To prepare a package, run `npm pack`; the prepack hook builds `dist`.

## Release the CLI

Update the version in `package.json` and `src/ui.ts`, and the pinned
`gitdog@VERSION` and `terminal.svg?v=VERSION` in `README.md`, then merge to
`main`.
Publish a GitHub Release tagged `vVERSION`; the Release workflow validates and
tests that commit, packs once, smoke-tests the archive on Node.js 22.14, then
publishes the same archive through npm trusted publishing. Stable releases use
`latest`; GitHub prereleases use `next`. No npm token is needed in GitHub secrets.

The npm trusted publisher is restricted to `hyodotdev/gitdog`, `release.yml`
and the `npm` GitHub environment. The workflow verifies the registry archive and
signed provenance against the release tag and commit. A rerun verifies an already
published matching archive instead of republishing it.

### Pull request reviews

```sh
npx gitdog@latest config set pullRequestReviewsEnabled true
npx gitdog@latest config set pullRequestSuggestionsEnabled true
npx gitdog@latest config set requireApprovalForPullRequests true
npx gitdog@latest config push --dry-run
npx gitdog@latest config push
npx gitdog@latest tickets pending --type pull_request
npx gitdog@latest reviews request TICKET_ID
npx gitdog@latest reviews request TICKET_ID --full
npx gitdog@latest reviews resolve TICKET_ID
npx gitdog@latest reviews recheck ACTION_ID
```

Gitdog reviews a pull request once, when it is opened or marked ready for
review, and turning `pullRequestReviewsEnabled` on also gives up to five open
pull requests from the last 30 days their first review. The `reviews` commands match the pull request comments
`@gitdogai review` (commits since the last review), `@gitdogai full review`
and `@gitdogai resolve` (resolves Gitdog's threads); the CLI prints the result
instead of replying on GitHub. On GitHub, commands go in the pull request
conversation, not in replies inside a review thread, and only collaborators can
comment `full review` or `resolve`. `@gitdogbot` (the app's
former name), `@gitdogdev` and the `@gitdog` shorthand also work. `reviews request` asks
before spending tokens (skip with `--yes`) and prints the queued review's action
id. `reviews recheck` reruns a failed review on the latest commit without
posting.

Reviews are opt-in and require GitHub App pull-request write permission.
Proposals appear in Tickets; approval posts inline comments on the reviewed
commit. GitHub commit suggestions can be applied individually or as a batch by authors
or reviewers with write access. Disable them with
`config set pullRequestSuggestionsEnabled false`. A review with no findings in
fully reviewed changes posts at once and approves the reviewed commit when
the pull request's author is the repository owner, an organization member or a
collaborator, no review thread from anyone is open, no reviewer has requested changes and
nothing from the discussion is left unaddressed (large pull requests reviewed
in batches do not read the discussion); a later
push, including updating the branch, withdraws the approval while pull
request reviews stay on; `reviews request` (or `@gitdogai review`) reviews the
new commits and can approve again. Gitdog does not commit changes automatically or
execute PR code. Incomplete coverage
and failed reviews remain visible. New settings require the corresponding
Gitdog server release.
