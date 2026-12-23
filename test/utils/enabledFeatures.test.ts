import { describe, expect, it } from "vitest";
import { enabledFeatures } from "../../src/utils/enabledFeatures";

// The options of an assistant stay on while the assistant itself is off.
const allOff = {
  issueAssistantEnabled: false,
  autoFormatIssue: true,
  autoAnswerQuestions: true,
  tagMaintainersForCodeChanges: true,
  requireApproval: true,
  discussionAssistantEnabled: false,
  autoFormatDiscussion: true,
  autoAnswerDiscussionQuestions: true,
  tagMaintainersForDiscussionCodeChanges: true,
  requireApprovalForDiscussions: true,
};

describe("enabledFeatures", () => {
  it("ignores options of disabled assistants", () => {
    expect(enabledFeatures(allOff)).toEqual([]);
  });

  it("counts pull request reviews on their own", () => {
    expect(
      enabledFeatures({ ...allOff, pullRequestReviewsEnabled: true }),
    ).toEqual(["pullRequestReviews"]);
  });

  it("lists every enabled feature once", () => {
    expect(
      enabledFeatures({
        ...allOff,
        issueAssistantEnabled: true,
        discussionAssistantEnabled: true,
        pullRequestReviewsEnabled: true,
      }),
    ).toEqual(["issueAssistant", "discussionAssistant", "pullRequestReviews"]);
  });
});
