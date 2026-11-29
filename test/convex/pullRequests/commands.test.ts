import { describe, expect, it } from "vitest";
import { AMBIGUOUS_USAGE_BLOCK_MS } from "../../../convex/_ai/chatBilling";
import {
  canRunCommand,
  commandAccess,
  helpText,
  parseReviewCommand,
  reviewStatusBody,
} from "../../../convex/pullRequests/commands";

describe("pull request commands", () => {
  it.each([
    ["@gitdogbot review", "review"],
    ["@gitdogbot: Review please", "review"],
    ["Thanks!\n@gitdogbot full review", "full_review"],
    ["  @gitdogbot review", "review"],
    // A mention inside a sentence is not a command.
    ["Thanks! @gitdogbot full review", null],
    ["I think @gitdogbot review is broken", null],
    ["~~~\n@gitdogbot review\n~~~", null],
    ["    @gitdogbot review", null],
    ["<!-- @gitdogbot review -->", null],
    ["@GitdogBot FULL REVIEW", "full_review"],
    ["@gitdogbot resolve", "resolve"],
    ["@gitdogbot help", "help"],
    ["@gitdogbot", "help"],
    ["@gitdogbot summarize this", "unknown"],
    ["@gitdog review", "review"],
    ["@gitdogdev full review", "full_review"],
    ["@gitdogdevelop review", null],
    ["@coderabbitai review @gitdogbot review", "review"],
    ["@coderabbitai full review @gitdog full review", "full_review"],
    ["@gitdogbot review @coderabbitai review", "review"],
    ["@alice I think @gitdogbot review is broken", null],
    ["@mai I think @gitdogbot review is broken", null],
    ["@kai please @gitdogbot review", null],
    ["@coderabbitai and @gitdogbot, thanks for the reviews", null],
    ["@coderabbitai @gitdogbot thanks", null],
    ["@renovate[bot] rebase @gitdogbot review", "review"],
    ["@coderabbitai review @gitdogbot full", null],
    ["@coderabbitai @gitdogbot full stop", null],
    ["@cursor review @gitdogbot review", "review"],
    ["@gitdoghouse review", null],
    ["no mention here", null],
    ["@gitdogbot-dev review", null],
    ["email@gitdogbot review", null],
    ["> @gitdogbot review\n\nquoted only", null],
    ["```\n@gitdogbot review\n```", null],
  ])("reads %j as %s", (body, expected) => {
    // The production app answers to its former name after the rename.
    expect(parseReviewCommand(body, "gitdogai")).toBe(expected);
    expect(parseReviewCommand(body, "gitdogbot")).toBe(expected);
  });
  it.each([
    // A longer fence shows a shorter one without ending.
    ["````\n```\n@gitdogbot review\n```\n````", null],
    ["````md\n```\n@gitdogbot review\n```\n````\n@gitdogbot help", "help"],
    ["~~~~\n~~~\n@gitdogbot review\n~~~\n~~~~", null],
    // Only a fence of the same character closes one.
    ["~~~\n```\n@gitdogbot review\n```\n~~~", null],
    ["~~~\n@gitdogbot review\n```\n@gitdogbot review", null],
    ["```\n~~~\n```\n@gitdogbot review", "review"],
    // A closing fence is at least as long and has nothing after it.
    ["```\ncode\n````\n@gitdogbot review", "review"],
    ["````\ncode\n```\n@gitdogbot review", null],
    ["```\ncode\n``` still code\n@gitdogbot review", null],
    ["```\r\n@gitdogbot review\r\n```", null],
    // Without a closing fence the block runs to the end.
    ["Example:\n```sh\n@gitdogbot review", null],
    // Fences indented up to three spaces, as in a list item.
    ["   ```\n@gitdogbot review\n   ```", null],
    ["- Then comment:\n  ```\n  @gitdogbot review\n  ```", null],
    ["```\n@gitdogbot review\n    ```\n@gitdogbot review", null],
    // Four spaces make an indented code block, not a fence.
    ["    ```\n@gitdogbot review", "review"],
    // Backticks inside a line are not a fence.
    ["Wrap it in ``` like so\n@gitdogbot review", "review"],
    ["```js `x`\n@gitdogbot review", "review"],
    // Inline code, also when it wraps onto the next line.
    ["`@gitdogbot review`", null],
    ["Comment `\n@gitdogbot review\n` to ask again", null],
    ["``\n@gitdogbot review `now`\n``", null],
    ["Use `x` first\n@gitdogbot review", "review"],
    ["A stray ` here\n\n@gitdogbot review", "review"],
    ["A stray ` here\n```\ncode `\n```\n@gitdogbot review", "review"],
  ])("reads code in %j as %s", (body, expected) => {
    expect(parseReviewCommand(body, "gitdogbot")).toBe(expected);
  });
  it.each([
    ["@gitdogai review", "review"],
    ["@gitdogai: full review", "full_review"],
    ["@coderabbitai review @gitdogai review", "review"],
    ["@gitdogaix review", null],
  ])("reads the new app name in %j as %s", (body, expected) => {
    expect(parseReviewCommand(body, "gitdogai")).toBe(expected);
    expect(parseReviewCommand(body, "gitdogbot")).toBe(expected);
  });
  it("uses the configured app slug", () => {
    // The extra names belong to the production app only.
    expect(parseReviewCommand("@gitdog review", "gitdogbot-dev")).toBeNull();
    expect(parseReviewCommand("@gitdogdev review", "gitdogbot-dev")).toBeNull();
    expect(parseReviewCommand("@gitdogai review", "gitdogbot-dev")).toBeNull();
    expect(parseReviewCommand("@gitdogbot review", "gitdogbot-dev")).toBeNull();
    expect(parseReviewCommand("@gitdogbot-dev review", "gitdogbot-dev")).toBe(
      "review",
    );
    expect(parseReviewCommand("@gitdogbot review", "")).toBeNull();
  });
  it("lets only the author and collaborators run commands", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"])
      expect(commandAccess(association, 1, 2)).toBe("collaborator");
    expect(commandAccess("CONTRIBUTOR", 1, 2)).toBeNull();
    expect(commandAccess("NONE", 1, 2)).toBeNull();
    // A fork author runs commands, but not a full review or a resolve.
    expect(commandAccess("NONE", 2, 2)).toBe("author");
    expect(commandAccess(undefined, 1, undefined)).toBeNull();
    for (const command of ["review", "full_review", "resolve", "help"] as const)
      expect(canRunCommand(command, "collaborator")).toBe(true);
    expect(canRunCommand("review", "author")).toBe(true);
    expect(canRunCommand("help", "author")).toBe(true);
    expect(canRunCommand("full_review", "author")).toBe(false);
    expect(canRunCommand("resolve", "author")).toBe(false);
  });
  it("lists every command with the app mention", () => {
    const help = helpText("gitdogai");
    for (const command of ["review", "full review", "resolve", "help"])
      expect(help).toContain(`\`@gitdogai ${command}\``);
    expect(help).toContain(
      "`@gitdogbot`, `@gitdogdev` and `@gitdog` work too.",
    );
    expect(helpText("gitdogbot-dev")).not.toContain("work too");
  });
});

describe("public failure reasons", () => {
  const sha = "b".repeat(40);
  const failed = (action: Partial<Parameters<typeof reviewStatusBody>[0]>) =>
    reviewStatusBody(
      {
        status: "failed",
        proposedChanges: { source: { headSha: sha } },
        ...action,
      },
      "gitdogai",
    );
  const account = "the account that connected this repository";
  const retry = (when = "") =>
    ` Comment \`@gitdogai review\` to try again${when}.`;
  it.each([
    ["token_limit", `The token limit of ${account} has been reached.`, retry()],
    [
      "balance_unverified",
      `Gitdog could not verify the token balance of ${account}.`,
      retry(" later"),
    ],
    [
      "too_many_reviews",
      `Too many large reviews are in progress for ${account}.`,
      retry(" later"),
    ],
    [
      "account_busy",
      `Another Gitdog task for ${account} was still running.`,
      retry(" in a few minutes"),
    ],
    [
      "usage_pending",
      `Gitdog is still confirming the usage of an earlier request for ${account}. Reviews resume within 30 minutes.`,
      "",
    ],
    [
      "provider_settings",
      `The AI provider settings of ${account} need attention.`,
      retry(),
    ],
    [
      "too_large",
      "This pull request is too large to review completely. Split it into smaller pull requests.",
      "",
    ],
    [
      "unreadable",
      "Gitdog could not read the changes in this pull request. Binary files and files too large to show around their diff cannot be reviewed.",
      "",
    ],
    [
      "github_rate_limit",
      "GitHub rate limited Gitdog's requests for this repository. Limits usually reset within an hour.",
      retry(" later"),
    ],
    [
      "publication_unconfirmed",
      "Gitdog could not confirm that the review was posted. Check the reviews above before asking again.",
      "",
    ],
  ] as const)("words a %s failure", (reviewFailureKind, reason, hint) => {
    // The owner's own message never reaches the pull request.
    const body = failed({
      reviewFailureKind,
      errorMessage: "Your Anthropic API key was rejected.",
    });
    expect(body).toBe(
      `**Review not completed** for ${sha}\n\n${reason}${hint}`,
    );
  });
  it("promises reviews again after the time usage can stay unknown", () => {
    expect(failed({ reviewFailureKind: "usage_pending" })).toContain(
      `within ${AMBIGUOUS_USAGE_BLOCK_MS / 60_000} minutes`,
    );
  });
  it.each([
    [
      "Not enough tokens remain for this pull request review. No review was published.",
      "token limit",
    ],
    [
      "Token limit reached before review could complete. No review was published.",
      "token limit",
    ],
    ["Your OpenAI API key is out of credit.", "AI provider settings"],
    [
      "GitHub publication outcome requires inspection; no automatic retry was performed",
      "could not confirm that the review was posted",
    ],
    [
      "Pull request diff exceeds the review budget; split this PR",
      "too large to review completely",
    ],
    [
      "Review exceeded its processing deadline",
      "could not complete the review. Comment `@gitdogai review` to try again.",
    ],
    [
      undefined,
      "could not complete the review. Comment `@gitdogai review` to try again.",
    ],
  ])("reads an older review's message %j", (errorMessage, expected) => {
    expect(failed({ errorMessage })).toContain(expected);
  });
});
