<p align="center">
  <a href="https://gitdog.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/gitdog-logo.png">
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/gitdog-logo-dark.png">
      <img src=".github/assets/gitdog-logo-dark.png" alt="Gitdog" width="128" height="128">
    </picture>
  </a>
</p>

<h1 align="center">Gitdog</h1>

<p align="center">
  <strong>The codebase-aware assistant for GitHub issues, discussions and pull requests.</strong>
  <br>
  Grounded in your repository. Drafts are published only when you approve.
</p>

<p align="center">
  <a href="https://gitdog.dev"><img src="https://img.shields.io/badge/website-gitdog.dev-111?style=flat-square" alt="Website"></a>
  <a href="https://github.com/hyodotdev/gitdog/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hyodotdev/gitdog/ci.yml?branch=main&style=flat-square&label=web" alt="Web CI"></a>
  <a href="https://github.com/hyodotdev/gitdog/actions/workflows/cli-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hyodotdev/gitdog/cli-ci.yml?branch=main&style=flat-square&label=cli" alt="CLI CI"></a>
  <a href="https://www.npmjs.com/package/gitdog"><img src="https://img.shields.io/npm/v/gitdog?style=flat-square&color=111&label=npm" alt="npm"></a>
</p>

<p align="center">
  <a href="https://gitdog.dev">Website</a>
  ·
  <a href="packages/cli">CLI</a>
  ·
  <a href="docs/ai-models.md">AI models</a>
  ·
  <a href="CONTRIBUTING.md">Contributing</a>
  ·
  <a href="https://github.com/hyodotdev/gitdog/issues">Issues</a>
</p>

---

## Why Gitdog

Maintainers answer the same questions, triage vague reports and review routine
changes every day. Gitdog indexes your repository and drafts the work for you,
with the actual code as evidence instead of generic advice.

|                          | What it does                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| **Issue assistant**      | Turns rough reports into clear, structured issues and answers questions                     |
| **Discussion assistant** | Replies to GitHub Discussions with context from your codebase                               |
| **Pull request reviews** | Reviews changed code against the repository, suggests fixes and approves clean code         |
| **Review commands**      | `@gitdogai review`, `full review`, `resolve` and `help` in a pull request, or the CLI       |
| **Maintainer tagging**   | Notifies the right people when a request needs a code change                                |
| **Approval first**       | With approval on (the default), drafts wait in your queue until you approve them            |
| **Your own AI keys**     | Run on your Anthropic or OpenAI key with the model and effort you choose, encrypted at rest |
| **Team workspace**       | Share projects with members and keep per-project settings and usage in one place            |

## Get started

**On the web**: sign in with GitHub at [gitdog.dev](https://gitdog.dev), install
the GitHub App and connect a repository.

**From the terminal**: the [`gitdog` CLI](packages/cli) manages projects,
settings, approvals and pull request reviews.

```sh
npx gitdog@latest login
npx gitdog@latest init owner/repo
npx gitdog@latest tickets pending
```

## How it works

```mermaid
flowchart LR
    A[GitHub issue, discussion<br/>or pull request] --> B[Gitdog]
    B --> C[(Repository index<br/>keyword search)]
    C --> D[AI draft with<br/>source evidence]
    D --> E{Your approval}
    E -->|Approve| F[Comment or review<br/>on GitHub]
    E -->|Request changes| D
```

1. **Connect** a repository through the Gitdog GitHub App.
2. **Index**: Gitdog builds a searchable index of your code and keeps it in sync
   with the default branch.
3. **Draft**: new issues, discussions and pull requests get a reply or review
   grounded in the indexed source.
4. **Approve**: review the draft in Gitdog or the CLI, then publish it.
   Pull request reviews post at once unless the owner turns on approval for
   them.

Gitdog reads the source of every changed file. Files that do not fit the main
review are reviewed in further passes, then in one continuation if the passes
run out of time, and a review that still could not read a file says so.

A single review also reads the conversation: people's comments, review
summaries and open review threads. A change a reviewer asked for that the code
does not make yet is listed in the review as not yet addressed, and with
approval on such a review waits for approval like one with findings. A large pull request reviewed
in batches does not read the conversation; open threads and requested changes
still keep it from approving. Every review, batched or not, reads what people
who can push replied to Gitdog's findings on the files it reviews, in the
newest 100 review threads: a finding
they declined is not raised again, and one they call fixed only if the code
still shows it. When a pull request Gitdog posted findings on closes, their
answers there are kept as lessons: a later review of another pull request that
changes the same file sees up to three, each file's newest first, and does not
repeat a finding whose newest answer called it intended or wrong.

A pull request review with no findings and nothing left open needs no approval.
It posts at once and
approves the reviewed commit when the pull request's author has write access
to the repository, every changed file was
reviewed, no review thread from anyone is open, no reviewer has requested
changes, and nothing from the discussion is left unaddressed. Anyone else's
pull request, such as one from a fork, gets the same review as a comment,
never an approval. A later push, including updating the
branch, withdraws that approval until the new commits are reviewed. This also
happens while reviews are off or the repository is paused.

## Pull request commands

Gitdog reviews a pull request once, when it is opened or marked ready for
review. When pull request reviews turn on, it also gives up to five open pull
requests from the last 30 days their first review, skipping drafts and bots.
A pull request with 300 or more changed files is too large to review: Gitdog
says so once, and reviews it on a push that brings it below that.
After that, ask for more in a pull request comment or from the CLI:

| Pull request comment    | CLI                                         | What it does                                     |
| ----------------------- | ------------------------------------------- | ------------------------------------------------ |
| `@gitdogai review`      | `gitdog reviews request <ticket-id>`        | Reviews the commits pushed since the last review |
| `@gitdogai full review` | `gitdog reviews request <ticket-id> --full` | Reviews the whole pull request again             |
| `@gitdogai resolve`     | `gitdog reviews resolve <ticket-id>`        | Resolves Gitdog's threads among the newest 100   |
| `@gitdogai help`        | `gitdog reviews --help`                     | Lists the commands                               |

- **Where**: a comment line in the pull request conversation that starts with
  the mention, or follows another review bot's command on the same line
  (`@coderabbitai review @gitdogai review`). Replies inside a review thread
  are not read as commands.
- **Who**: collaborators can run every command. The pull request author, who
  may work from a fork, can run `review` and `help`, but not `full review` or
  `resolve`.
- **Other names**: `@gitdogbot` (the app's former name), `@gitdogdev` and
  `@gitdog` work too, in commands and in issue or discussion mentions. `@gitdog`
  also notifies the GitHub user of that name, so `@gitdogai` is preferred.
- **Status**: while a review runs, one status comment on the pull request shows
  that it is reviewing or waiting for approval. Once the review is posted the
  comment is removed, so the review is the only result; if no review is posted,
  the comment says why. A review that failed or ran out of tokens can be requested again. For
  automatic reviews, Gitdog posts at most one failure comment a day per pull
  request.
- **Limits**: someone who sends more than 10 commands an hour or 40 a day to
  one repository is paused there for 24 hours. Pull requests opened by bots
  such as Dependabot are not reviewed.

In an issue or discussion, mention `@gitdogai` with a question to get a reply
grounded in the repository. Mentions in quoted replies and code are ignored.
Each new issue or discussion, content edit and mention counts toward a
per-person limit of 10 an hour or 40 a day per repository, then a 24-hour
pause. Pull request commands are counted separately, and the repository owner,
organization members and collaborators are not limited here. Edits are answered
once they settle for 90 seconds, and content written or edited by bots is
ignored. A reply notifies only the issue author, the person it answers and the
repository's maintainers; with approval off, a reply that mentions anyone else
or contains an image or raw HTML still waits for your approval. When your token limit is reached,
Gitdog says so on at most one issue or discussion a day per repository,
without your usage numbers.

## Plans

Start with 100K one-time trial tokens, no credit card required. After that, use
Pro (2.4M tokens a month), prepaid token packs, or your own Anthropic or OpenAI
API key. Gitdog runs on Claude Opus 5.6, where each token counts as 2 Gitdog
tokens, until 2027-01-17 15:00 UTC, and on GPT-6.2 Sol after that or when
Claude credit runs out. Work on your own key never uses Gitdog tokens. See
[AI models and pricing](docs/ai-models.md).

## Your Anthropic and OpenAI keys

If you bring your own provider key, this is exactly how Gitdog handles it:

- **Entry**: only through a hidden prompt or `--stdin` in the CLI, or a
  password field on the web. The CLI refuses a key passed as an argument, so it
  never lands in shell history or process listings.
- **Local copies**: none. The CLI and the browser never write the key to disk
  or browser storage, and the CLI never reads your local Claude Code or Codex
  credentials (`~/.claude`, `~/.codex`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`).
- **Transport**: HTTPS, with redirects refused, to the Gitdog backend you use
  (plain HTTP only to a localhost backend you chose yourself). The CLI asks
  you to confirm any non-default backend before it reads the key.
- **Validation**: one request to the provider's own model endpoint; the
  response body is discarded.
- **Storage**: encrypted with AES-256-GCM, a fresh IV per save, and bound to
  your account and provider so a stored key cannot be moved to another
  account. Gitdog's server operators hold the encryption key, so this protects
  against database leaks, not against the operator.
- **Visibility**: after saving, only the provider, the last four characters,
  the key's status and when it was checked are ever shown, to you alone.
  Project API keys and team members cannot reach it, and Gitdog never logs the
  key or the provider's response to the key check.
- **Use**: only for projects you connected to Gitdog. A request that starts on
  your key never falls back to Gitdog's key, and removing the key stops new
  requests on it. With one key saved only that key runs; with both, the one
  you choose runs first and the other takes over only when it is rejected or
  out of credit.
- **Spending**: usage on your key is billed by the provider, and Gitdog does
  not cap it. Anyone who can open issues or pull requests on a connected public
  repository can trigger generation, so set a spend limit with the provider.

## Documentation

- [CLI reference](packages/cli/docs/REFERENCE.md)
- [AI models and pricing](docs/ai-models.md)
- [GitHub App setup](docs/github-app-setup.md)

## Contributing

Development setup, repository layout and checks are in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please report security issues privately to [hyo@hyo.dev](mailto:hyo@hyo.dev)
instead of opening a public issue.

## License

Copyright (c) 2026 hyodotdev. Gitdog is licensed under the
[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). If you run a
modified version as a network service, you must offer its users the
corresponding source code.
