import { describe, expect, it } from "vitest";

import {
  getGitdogFollowUpFooter,
  isGitdogBot,
} from "../../../convex/github/botIdentity";
import {
  hasGitdogMentionBody,
  isGitdogInvocationUnchanged,
  normalizeGitdogMentionBody,
} from "../../../convex/github/helpers";
import { buildFollowUpChatHistory } from "../../../convex/ticketActions/internalMutation";

describe("follow-up bot identity", () => {
  it("ignores mentions inside quotes and code", () => {
    expect(hasGitdogMentionBody("> @gitdogai can you help?", "gitdogai")).toBe(
      false,
    );
    expect(hasGitdogMentionBody("Run `@gitdogai help`", "gitdogai")).toBe(
      false,
    );
    expect(hasGitdogMentionBody("```\n@gitdogai help\n```", "gitdogai")).toBe(
      false,
    );
    // Only a fence of the same character and at least the same length
    // closes a block, so a shorter one inside it is still code.
    expect(
      hasGitdogMentionBody("````\n```\n@gitdogai help\n````", "gitdogai"),
    ).toBe(false);
    expect(
      hasGitdogMentionBody("~~~\n```\n~~~\n@gitdogai help", "gitdogai"),
    ).toBe(true);
    expect(
      hasGitdogMentionBody("> quoted\n\n@gitdogai please check", "gitdogai"),
    ).toBe(true);
  });

  it("recognizes only allowlisted Gitdog bot logins", () => {
    expect(isGitdogBot("gitdogbot[bot]", "gitdogbot")).toBe(true);
    expect(isGitdogBot("GitDogBot[bot]", "gitdogbot")).toBe(true);
    expect(isGitdogBot("gitdogbot-dev[bot]", "gitdogbot")).toBe(false);
    expect(isGitdogBot("gitdogbot-dev[bot]", "gitdogbot-dev")).toBe(true);
    // Only the configured slug is Gitdog's own account. The former name
    // could be registered by another app after the rename.
    expect(isGitdogBot("gitdogai[bot]", "gitdogai")).toBe(true);
    expect(isGitdogBot("gitdogbot[bot]", "gitdogai")).toBe(false);
    expect(isGitdogBot("gitdogbot[bot]", "gitdogbot-dev")).toBe(false);
    expect(isGitdogBot("dependabot[bot]", "gitdogbot")).toBe(false);
    expect(isGitdogBot("github-actions[bot]", "gitdogbot")).toBe(false);
    expect(isGitdogBot(undefined, "gitdogbot")).toBe(false);
  });

  it("renders follow-up guidance for only the current deployment bot", () => {
    expect(getGitdogFollowUpFooter("gitdogbot")).toContain("`@gitdogbot`");
    expect(getGitdogFollowUpFooter("gitdogbot-dev")).toContain(
      "`@gitdogbot-dev`",
    );
    expect(getGitdogFollowUpFooter("")).toBe(
      "Have more questions? Reply and let me know!",
    );
  });

  it("keeps third-party bot authors in user context", () => {
    const chatHistory = buildFollowUpChatHistory(
      [
        {
          id: 1,
          body: "<!-- gitdog-execution:00000000-0000-4000-8000-000000000000 -->\nGitdog answer",
          author: "gitdogbot[bot]",
          isGitdogBot: true,
          createdAt: "2026-07-11T00:00:00Z",
        },
        {
          id: 2,
          body: "Bump a dependency",
          author: "dependabot[bot]",
          isGitdogBot: false,
          createdAt: "2026-07-11T00:01:00Z",
        },
      ],
      {
        id: 3,
        body: "<!-- gitdog-execution:00000000-0000-4000-8000-000000000000 -->\nPlease re-check",
        author: "maintainer",
      },
      Date.parse("2026-07-11T00:02:00Z"),
    );

    expect(chatHistory).toMatchObject([
      { role: "assistant", content: "Gitdog answer" },
      { role: "user", content: "[dependabot[bot]]: Bump a dependency" },
      { role: "user", content: "[maintainer]: Please re-check" },
    ]);
  });

  it("adds the current issue comment once, after the earlier ones", () => {
    const current = { id: 2, body: "Please re-check", author: "maintainer" };
    const now = Date.parse("2026-07-11T00:02:00Z");
    const latest = {
      role: "user",
      content: "[maintainer]: Please re-check",
      timestamp: now,
    };
    const comment = (id: number, body: string, author: string) => ({
      id,
      body,
      author,
      isGitdogBot: false,
      createdAt: "2026-07-11T00:00:00Z",
    });

    expect(
      buildFollowUpChatHistory(
        [
          comment(1, "First question", "octocat"),
          comment(2, "Please re-check", "maintainer"),
        ],
        current,
        now,
      ),
    ).toEqual([
      {
        role: "user",
        content: "[octocat]: First question",
        timestamp: Date.parse("2026-07-11T00:00:00Z"),
      },
      latest,
    ]);
    expect(buildFollowUpChatHistory([], current, now)).toEqual([latest]);
    expect(buildFollowUpChatHistory(undefined, current, now)).toEqual([latest]);
  });

  it("deduplicates the current discussion comment by GraphQL node ID", () => {
    const chatHistory = buildFollowUpChatHistory(
      [
        {
          id: "DC_kwCurrent",
          body: "Please re-check",
          author: "maintainer",
          isGitdogBot: false,
          createdAt: "2026-07-11T00:02:00Z",
        },
      ],
      {
        id: 123,
        nodeId: "DC_kwCurrent",
        body: "Please re-check",
        author: "maintainer",
      },
      Date.parse("2026-07-11T00:02:00Z"),
    );

    expect(chatHistory).toEqual([
      expect.objectContaining({
        role: "user",
        content: "[maintainer]: Please re-check",
      }),
    ]);
  });

  it("removes only the leading invocation mention", () => {
    expect(
      normalizeGitdogMentionBody(
        "@gitdogbot, Should users mention @gitdogbot in the config?",
        "gitdogbot",
      ),
    ).toBe("Should users mention @gitdogbot in the config?");
    expect(
      normalizeGitdogMentionBody(
        "Should users mention @gitdogbot in the config?",
        "gitdogbot",
      ),
    ).toBe("Should users mention @gitdogbot in the config?");
    expect(normalizeGitdogMentionBody("@gitdogbot: use A", "gitdogbot")).toBe(
      "use A",
    );
    expect(
      normalizeGitdogMentionBody("@gitdogbot-dev: use A", "gitdogbot"),
    ).toBe("@gitdogbot-dev: use A");
    expect(
      normalizeGitdogMentionBody("@gitdogbot-dev: use A", "gitdogbot-dev"),
    ).toBe("use A");
    // Every production name reaches the app, before and after the rename.
    for (const name of ["gitdog", "gitdogdev"]) {
      expect(hasGitdogMentionBody(`@${name} use A`, "gitdogai")).toBe(true);
      expect(normalizeGitdogMentionBody(`@${name}: use A`, "gitdogai")).toBe(
        "use A",
      );
      // A development app answers only to its own slug.
      expect(hasGitdogMentionBody(`@${name} use A`, "gitdogbot-dev")).toBe(
        false,
      );
    }
    expect(hasGitdogMentionBody("@gitdogs use A", "gitdogai")).toBe(false);
    expect(hasGitdogMentionBody("@gitdogai use A", "gitdogbot")).toBe(true);
    expect(hasGitdogMentionBody("@gitdogbot use A", "gitdogai")).toBe(true);
    expect(normalizeGitdogMentionBody("@gitdogbot: use A", "gitdogai")).toBe(
      "use A",
    );
    expect(hasGitdogMentionBody("@gitdogai use A", "gitdogbot-dev")).toBe(
      false,
    );
    expect(hasGitdogMentionBody("@gitdogbot-dev use A", "gitdogai")).toBe(
      false,
    );
    expect(hasGitdogMentionBody("@gitdogbot use A", "gitdogbot")).toBe(true);
    expect(hasGitdogMentionBody("@gitdogbot-dev use A", "gitdogbot")).toBe(
      false,
    );
    expect(hasGitdogMentionBody("@gitdogbot-dev use A", "gitdogbot-dev")).toBe(
      true,
    );
    expect(hasGitdogMentionBody("@gitdogbot use A", "gitdogbot-dev")).toBe(
      false,
    );
    expect(hasGitdogMentionBody("use A", "gitdogbot")).toBe(false);
    expect(hasGitdogMentionBody("@gitdoge use A", "gitdogbot")).toBe(false);
  });

  it("detects withdrawal even when a literal mention remains in the body", () => {
    const rawBody = "@gitdogbot Should users mention @gitdogbot in the config?";
    const promptBody = "Should users mention @gitdogbot in the config?";

    expect(isGitdogInvocationUnchanged(rawBody, rawBody, "gitdogbot")).toBe(
      true,
    );
    expect(isGitdogInvocationUnchanged(promptBody, rawBody, "gitdogbot")).toBe(
      false,
    );
  });
});
