# Development indexing E2E

Run the committed revision against the existing Convex development deployment:

```sh
bun run test:e2e:dev --repository hyochan/ai-chat --installation 89276866
```

The development GitHub App must already have access to the selected public
repository. Fixtures are limited to 100 files. The runner refuses to reuse an
installation that already has development account data, and never targets
production. Local Convex CLI and GitHub CLI authentication are required.

The runner creates a detached temporary worktree, temporarily deploys internal
fixture helpers, and exercises the real repository connection action, GitHub
source indexing into keyword chunks, BM25 keyword search and the daily-sync
handler. It verifies that no embedding provider is called and that unchanged
content keeps the stored chunks. The synthetic fixture uses the authenticated
deployment-admin CLI identity; it does not exercise browser OAuth or accept
terms for a real user.
Issue and discussion automation stays approval-gated and is disabled for the
fixture. No GitHub repository content or permissions are changed.

Cleanup disconnects only the fixture repository, removes its settled usage and
synthetic account, deletes unshared fixture blobs, removes the temporary backend
helpers, redeploys the clean revision and deletes the worktree. Unknown provider
usage is retained for reconciliation if an external failure makes cleanup unsafe.
The original development deployment and its credentials remain available.

Reports are written to `GITDOG_E2E_LOG_DIR` (default: `gitdog-e2e` in the system
temporary directory). No API keys or JWTs are written to reports.

## PR review evaluation

`bun run test:e2e:pr-review` evaluates the current working tree on the fixed
development deployment with real Claude and OpenAI requests. It uses virtual
source fixtures to check an introduced cache-key defect, its corrected version,
and untrusted PR text. It does not read or write GitHub issues, PRs or comments.
Settled usage, synthetic account/project data and temporary functions are cleaned
up; unresolved provider usage is preserved for reconciliation. Reports include
exact source fingerprints and per-request usage, with no credentials.

## Model check

`bun run test:e2e:models [model ids]` sends every model Gitdog can run, or the
given ones, three fixed requests on the development deployment: a tool call,
the answer after it with its reasoning sent back and tool calls no longer
allowed, and a schema-constrained review. It costs a few cents, records no
usage and sends no user data. Run it before moving to a new model, then
compare review quality with `bun run test:e2e:recall`.

## Review recall

`bun run test:e2e:recall [PR numbers]` replays the reviewer on past commits of
this repository where other reviewers later found issues, and reports how many
of the files with those issues it raised a finding in. `e2e/recall/cases.json`
holds 4 commits from PRs 25, 26 and 28 with 30 expected issues; without
arguments all of them run. Titles are printed in the report because a file-level
hit still needs a person to confirm it is the same issue.

Each replay uses one model from start to finish and reports which: Claude until
Gitdog's Claude access ends (`CLAUDE_API_ENDS_AT` in `convex/_ai/config.ts`),
then OpenAI. These are full reviews with real, paid provider calls on the
development deployment. The code is read from public GitHub through `gh`;
nothing is written there. Compare the scores before and after a model or prompt
change, and expect them to vary between runs.
