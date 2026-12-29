import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitHubAppRateLimitError } from "../../../convex/github/helpers";
import { ChatBillingError } from "../../../convex/_ai/chatBilling";
import { ChatProviderRequestError } from "../../../convex/_ai/providerErrors";
import { UserApiKeyError } from "../../../convex/_ai/providerResolution";
import {
  reviewGenerationError,
  ReviewContextLimitError,
  ReviewQuotaError,
  ReviewResponseFormatError,
  ReviewEvidenceError,
  reviewFailureDetails,
  reviewFailureKind,
  runReviewRequest,
  UninspectedReviewError,
} from "../../../convex/pullRequests/errors";

describe("safe PR generation diagnostics", () => {
  const stage = "AI generation and evidence validation";
  it("does not persist the source metadata carried by evidence recovery errors", () => {
    const message = reviewGenerationError(
      new ReviewEvidenceError(
        "Finding target was not read at the head commit",
        {
          path: "private-source-token.ts",
          ref: "head",
        },
      ),
      stage,
    );
    expect(message).not.toContain("private-source-token");
    expect(message).toContain("No review was published");
  });
  it("distinguishes malformed responses, source limits and changed source", () => {
    expect(
      reviewGenerationError(new ReviewResponseFormatError(), stage),
    ).toContain("not valid JSON");
    expect(
      reviewGenerationError(
        new Error("Review context is unavailable, binary or too large"),
        stage,
      ),
    ).toContain("too large to show around their diff");
    expect(
      reviewGenerationError(
        new Error("Review source, settings or lifecycle changed"),
        stage,
      ),
    ).toContain("changed before verification");
  });
  it("identifies a GitHub access failure without confusing rate limits", () => {
    expect(
      reviewGenerationError(
        new Error("Read review context failed (HTTP 403)"),
        stage,
      ),
    ).toContain("GitHub denied access");
    expect(
      reviewGenerationError(
        new GitHubAppRateLimitError("Read review context", 100, 403),
        stage,
      ),
    ).toContain("rate limited");
    expect(
      reviewGenerationError(
        new Error("Read review context failed (HTTP 404)"),
        stage,
      ),
    ).not.toContain("permissions");
    expect(
      reviewGenerationError(
        new Error("Read pull request diff (page 3) failed (HTTP 403)"),
        stage,
      ),
    ).toContain("GitHub denied access");
  });
  it("never persists arbitrary provider messages or injected source", () => {
    const result = reviewGenerationError(
      new Error("permission denied: secret-token private source"),
      stage,
    );
    expect(result).not.toContain("secret-token");
    expect(result).not.toContain("private source");
    expect(result).not.toContain("permissions");
    expect(result).toContain("No review was published");
  });
  it.each([
    [
      "Unsafe suggestion range or replacement",
      "invalid shape, line range or replacement",
    ],
    [
      "Suggestion original must match the reviewed commit exactly",
      "did not match the reviewed lines",
    ],
    ["Invalid review result", "did not match the required review schema"],
    [
      "Invalid or low-confidence review finding",
      "did not match the required review schema",
    ],
    [
      "Verification introduced an unreviewed finding",
      "not a valid selection of the reviewed findings",
    ],
    [
      "Finding evidence was not present in commit-pinned reads",
      "could not be verified against the source read",
    ],
    [
      "Finding contains unsupported evidence or mentions",
      "did not quote its target line, or referenced an agent instruction file",
    ],
    ["Duplicate review finding", "same finding more than once"],
    ["Review did not finish completely", "did not finish normally"],
    ["Review verification did not finish", "did not finish normally"],
    [
      "Reviewer did not inspect the changed implementation",
      "finished without inspecting a changed file",
    ],
    ["Review history is unavailable", "invalid review history response"],
    ["Review findings are invalid", "valid set of findings"],
    ["Invalid commit-pinned file request", "unsafe path or an invalid commit"],
  ])("names the internal review failure %s", (message, reason) => {
    for (const text of [
      reviewGenerationError(new Error(message), stage),
      reviewFailureDetails(new Error(message), stage),
    ]) {
      expect(text).toContain(reason);
      expect(text).not.toContain("complete, current code evidence");
    }
  });
  it("names every fixed failure the review workflow throws", () => {
    const thrown = [
      "review.ts",
      "workflow.ts",
      "github.ts",
      "internalAction.ts",
    ].flatMap((file) => [
      ...readFileSync(
        join(process.cwd(), "convex/pullRequests", file),
        "utf8",
      ).matchAll(/throw new (?:Error|ReviewEvidenceError)\(\s*"([^"]+)"/g),
    ]);
    expect(thrown.length).toBeGreaterThan(30);
    for (const [, message] of thrown) {
      // The observer's failure goes to the Convex log, not to a stored review.
      if (message.startsWith("PR observation failed")) continue;
      expect(
        reviewFailureDetails(new Error(message), stage),
        message,
      ).not.toContain("complete, current code evidence");
    }
  });
  it("records which limit a review exceeded", () => {
    expect(
      reviewFailureDetails(
        new Error("Review file-read budget exhausted"),
        stage,
      ),
    ).toBe(
      [
        `Stage · ${stage}`,
        "Reason · Review exceeded a source or context limit, or encountered an unsupported file. Files too large to show around their diff are not reviewed; use smaller changes where possible.",
        "Limit · Review file-read budget exhausted",
      ].join("\n"),
    );
    expect(
      reviewFailureDetails(new Error("private source text"), stage),
    ).not.toContain("Limit");
  });
  it("records only the provider status and request label for an upstream rejection", async () => {
    const error = await runReviewRequest(
      { operation: "Request AI review (pr-review/0)" },
      async () => {
        throw new ChatProviderRequestError(
          "Bearer secret-key and private source",
          "not_billed",
          {
            httpStatus: 429,
            providerRequestId: "private-request-id",
          },
        );
      },
    ).catch((error: unknown) => error);
    expect(reviewFailureDetails(error, stage)).toBe(
      [
        `Stage · ${stage}`,
        "Request · Request AI review (pr-review/0)",
        "Reason · The model provider returned HTTP 429.",
      ].join("\n"),
    );
  });
  it("names exhausted provider credit instead of its HTTP status", () => {
    expect(
      reviewFailureDetails(
        new ChatProviderRequestError("private provider text", "not_billed", {
          httpStatus: 400,
          creditExhausted: true,
        }),
        stage,
      ),
    ).toBe(
      [
        `Stage · ${stage}`,
        "Reason · The model provider account is out of credit or has reached its spending limit.",
      ].join("\n"),
    );
  });
  it("uses a fixed bot exclusion diagnostic without copying appended content", () => {
    expect(
      reviewGenerationError(
        new Error("Bot-authored pull requests are not reviewed"),
        stage,
      ),
    ).toContain("Bot-authored pull requests are excluded from AI reviews");
    expect(
      reviewGenerationError(
        new Error(
          "Bot-authored pull requests are not reviewed: private source",
        ),
        stage,
      ),
    ).not.toContain("private source");
  });
});

describe("batch group failure isolation", () => {
  it("isolates only failures of the model's own output", async () => {
    const { isReviewGroupModelFailure, ReviewResponseFormatError } =
      await import("../../../convex/pullRequests/errors");
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    expect(
      isReviewGroupModelFailure(
        new ChatProviderRequestError("Unreadable", "billed"),
      ),
    ).toBe(true);
    expect(isReviewGroupModelFailure(new ReviewResponseFormatError())).toBe(
      true,
    );
    expect(isReviewGroupModelFailure(new Error("Invalid review result"))).toBe(
      true,
    );
    for (const error of [
      new ChatProviderRequestError("Rate limited", "not_billed", {
        httpStatus: 429,
      }),
      new ChatProviderRequestError("Federation failed", "not_billed"),
      new ChatProviderRequestError("Lost", "ambiguous"),
      new Error("Review source, settings or lifecycle changed"),
    ])
      expect(isReviewGroupModelFailure(error)).toBe(false);
  });
});

describe("safety refusals", () => {
  it("names the declined category instead of a processing failure", async () => {
    const { reviewFailureDetails, isReviewRefusal } =
      await import("../../../convex/pullRequests/errors");
    const { ChatProviderRequestError } =
      await import("../../../convex/_ai/providerErrors");
    const refusal = new ChatProviderRequestError(
      "Claude declined the request",
      "billed",
      { refusal: "cyber" },
    );
    expect(reviewFailureDetails(refusal, "Review")).toContain(
      "The model's safety filter declined this content (cyber).",
    );
    expect(isReviewRefusal(refusal)).toBe(true);
    expect(
      isReviewRefusal(new ChatProviderRequestError("Unreadable", "billed")),
    ).toBe(false);
  });
});

describe("review failure kinds", () => {
  const quota = (reason: ReviewQuotaError["reason"]) =>
    new ReviewQuotaError("Owner-only detail", reason);
  const billing = (reason: ChatBillingError["reason"]) =>
    new ChatBillingError("Owner-only detail", reason);
  it.each([
    [quota("insufficient"), "token_limit"],
    [quota("unverified"), "balance_unverified"],
    [quota("busy"), "too_many_reviews"],
    [billing("limit_reached"), "token_limit"],
    [billing("attempt_in_progress"), "account_busy"],
    [billing("provider_attempt_in_progress"), "account_busy"],
    [billing("unresolved_provider_usage"), "usage_pending"],
    [billing("provider_attempt_ambiguous"), "usage_pending"],
    [new ChatProviderRequestError("Lost", "ambiguous"), "usage_pending"],
    [billing("terminal_settlement_pending"), "balance_unverified"],
    [billing("invalid_subscription_balance"), "balance_unverified"],
    [billing("user_key_unavailable"), "provider_settings"],
    [new UserApiKeyError("invalid", "anthropic"), "provider_settings"],
    [new UserApiKeyError("removed", "openai"), "provider_settings"],
    [
      new GitHubAppRateLimitError("Read pull request", 100, 429),
      "github_rate_limit",
    ],
    [new ReviewContextLimitError(), "unreadable"],
    [new UninspectedReviewError(true), "unreadable"],
    [new UninspectedReviewError(false), undefined],
    // Nothing here is the owner's to act on, so the comment stays general.
    [new UserApiKeyError("service_unavailable", "anthropic"), undefined],
    [billing("reservation_closed"), undefined],
    [billing("provider_start_failed"), undefined],
    [
      new ChatProviderRequestError("Down", "not_billed", { httpStatus: 529 }),
      undefined,
    ],
    [new Error("Review source, settings or lifecycle changed"), undefined],
    [new Error("Read pull request failed (HTTP 502)"), undefined],
  ])("reads %s as %s", (error, kind) => {
    expect(reviewFailureKind(error)).toBe(kind);
  });
  it("reads the cause of a failed GitHub request", async () => {
    const failure = await runReviewRequest(
      { operation: "Read pull request diff" },
      async () => {
        throw new GitHubAppRateLimitError("Read pull request diff", 100, 403);
      },
    ).catch((error: unknown) => error);
    expect(reviewFailureKind(failure)).toBe("github_rate_limit");
  });
});
