import { beforeAll, describe, expect, it } from "vitest";
import i18next from "i18next";
import { ConvexError } from "convex/values";
import en from "../../src/i18n/locales/en.json";
import {
  getErrorMessage,
  getInviteErrorMessage,
  getServerErrorCode,
  getServerErrorReason,
  translateErrorMessage,
} from "../../src/utils/errorMessages";
import { isLegalPolicyVersionMismatch } from "../../src/utils/legalConsent";

describe("ticket error translation", () => {
  const instance = i18next.createInstance();
  const t = instance.getFixedT("en");
  beforeAll(async () => {
    await instance.init({ lng: "en", resources: {} });
  });
  it("does not turn permission advice into a confirmed permission denial", () => {
    const message =
      "AI generation and evidence validation: Review could not establish complete, current code evidence. Inspect its context and GitHub permissions before requesting another commit review.";
    expect(translateErrorMessage(message, t)).toBe(message);
  });
  it.each([
    "Permission denied",
    "Insufficient permissions",
    "Resource not accessible by integration",
    "GitHub denied access to review source. Check the GitHub App installation and its granted permissions.",
  ])("recognizes confirmed access errors: %s", (message) => {
    expect(translateErrorMessage(message, t)).toBe(
      "errors.generic.permissionDenied",
    );
  });
  it("preserves actionable non-permission review failures", () => {
    for (const message of [
      "AI generation and evidence validation: The AI review response was not valid JSON after one format correction. No review was published.",
      "AI generation and evidence validation: Review exceeded a source or context limit. No review was published.",
    ])
      expect(translateErrorMessage(message, t)).toBe(message);
  });
});

describe("server error messages", () => {
  const instance = i18next.createInstance();
  const t = instance.getFixedT("en");
  beforeAll(async () => {
    await instance.init({ lng: "en", resources: { en: { translation: en } } });
  });

  it("translates a known ConvexError code", () => {
    const error = new ConvexError({
      code: "ALREADY_MEMBER",
      message: "User is already a member of this repository",
    });
    expect(getServerErrorCode(error)).toBe("ALREADY_MEMBER");
    expect(getErrorMessage(error, t)).toBe(en.errors.codes.ALREADY_MEMBER);
  });

  it("reads the api and provider key data shapes", () => {
    const error = new ConvexError({
      code: "BAD_REQUEST",
      reason: "invalid_key",
      message: "Anthropic rejected this API key.",
    });
    expect(getErrorMessage(error, t)).toBe(en.errors.codes.BAD_REQUEST);
  });

  it("shows the server message for a code it does not know", () => {
    const error = new ConvexError({ code: "NEW_CODE", message: "Try later." });
    expect(getErrorMessage(error, t)).toBe("Try later.");
  });

  it("never shows a redacted or raw thrown message", () => {
    const redacted = new Error(
      "[CONVEX M(repositories/mutation:remove)] [Request ID: 1] Server Error",
    );
    expect(getErrorMessage(redacted, t)).toBe(en.errors.generic.unexpected);
    expect(getErrorMessage(redacted, t, "common.error")).toBe(en.common.error);
    expect(getErrorMessage(new ConvexError("plain text"), t)).toBe(
      en.errors.generic.unexpected,
    );
    expect(translateErrorMessage(redacted, t)).toBe(
      en.errors.generic.unexpected,
    );
    expect(translateErrorMessage("Stored failure text.", t)).toBe(
      "Stored failure text.",
    );
  });

  it("reads the reason of a lowercase or uppercase coded error", () => {
    expect(
      getServerErrorReason(
        new ConvexError({ code: "checkout_refused", reason: "past_due" }),
      ),
    ).toBe("past_due");
    expect(
      getServerErrorReason(
        new ConvexError({
          code: "BAD_REQUEST",
          reason: "malformed",
          message: "Not a key",
        }),
      ),
    ).toBe("malformed");
    expect(
      getServerErrorReason(new ConvexError({ code: "ALREADY_MEMBER" })),
    ).toBeNull();
    expect(getServerErrorReason(new Error("reason"))).toBeNull();
  });

  it("names an invalid username when an invitation is a bad request", () => {
    const error = new ConvexError({
      code: "BAD_REQUEST",
      message: "Invalid GitHub username",
    });
    expect(getInviteErrorMessage(error, t)).toBe(
      en.team.inviteModal.invalidUsername,
    );
    expect(
      getInviteErrorMessage(new ConvexError({ code: "USER_NOT_FOUND" }), t),
    ).toBe(en.team.inviteModal.userNotFound);
    expect(getInviteErrorMessage(new Error("Server Error"), t)).toBe(
      en.team.inviteModal.inviteFailed,
    );
  });

  it("detects the legal policy mismatch by code", () => {
    const mismatch = new ConvexError({
      code: "LEGAL_POLICY_VERSION_MISMATCH",
      message: "LEGAL_POLICY_VERSION_MISMATCH: Policies changed",
    });
    expect(isLegalPolicyVersionMismatch(mismatch)).toBe(true);
    expect(
      isLegalPolicyVersionMismatch(new Error("LEGAL_POLICY_VERSION_MISMATCH")),
    ).toBe(false);
  });
});
