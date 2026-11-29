import { describe, expect, it } from "vitest";
import {
  canRunCommand,
  commandAccess,
  helpText,
  parseReviewCommand,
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
