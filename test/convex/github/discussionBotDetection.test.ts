import { describe, expect, it } from "vitest";

import { isGitdogBotAuthor } from "../../../convex/github/botIdentity";

// GraphQL names an App without the "[bot]" suffix that REST adds.
describe("discussion comment authors", () => {
  it.each([
    ["the Gitdog App", { __typename: "Bot", login: "gitdogbot" }, true],
    [
      "the Gitdog App with the REST suffix",
      { __typename: "Bot", login: "gitdogbot[bot]" },
      true,
    ],
    [
      "a user account named like the App",
      { __typename: "User", login: "gitdogbot" },
      false,
    ],
    [
      "a user account with a [bot] login",
      { __typename: "User", login: "some-app[bot]" },
      false,
    ],
    ["a person", { __typename: "User", login: "hyochan" }, false],
    [
      "a person with bot in the name",
      { __typename: "User", login: "robotics_developer" },
      false,
    ],
    ["dependabot", { __typename: "Bot", login: "dependabot" }, false],
    ["github-actions", { __typename: "Bot", login: "github-actions" }, false],
    ["a deleted account", null, false],
  ])("recognizes %s", (_label, author, isGitdog) => {
    expect(isGitdogBotAuthor(author)).toBe(isGitdog);
  });
});
