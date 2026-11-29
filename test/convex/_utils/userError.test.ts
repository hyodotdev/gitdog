import { ConvexError } from "convex/values";
import { describe, expect, it } from "vitest";

import { userError } from "../../../convex/_utils/userError";

describe("userError", () => {
  it("throws ConvexError data that survives production redaction", () => {
    let caught: unknown;
    try {
      userError(
        "ALREADY_MEMBER",
        "User is already a member of this repository",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConvexError);
    expect((caught as ConvexError<unknown>).data).toEqual({
      code: "ALREADY_MEMBER",
      message: "User is already a member of this repository",
    });
  });

  it("keeps the message readable for callers that match on text", () => {
    expect(() => userError("NOT_FOUND", "Invitation not found")).toThrow(
      "Invitation not found",
    );
  });
});
