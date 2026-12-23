import { describe, expect, it, vi } from "vitest";
import { AppErrorBoundary } from "../../src/components/AppErrorBoundary";

function navigate(hasError: boolean, from: string, to: string) {
  const boundary = new AppErrorBoundary({
    children: null,
    fallback: null,
    resetKey: to,
  });
  boundary.state = { hasError };
  const setState = vi.spyOn(boundary, "setState").mockReturnValue(undefined);
  boundary.componentDidUpdate({
    children: null,
    fallback: null,
    resetKey: from,
  });
  return setState;
}

describe("AppErrorBoundary", () => {
  it("clears the error page on the next navigation", () => {
    expect(navigate(true, "a", "b")).toHaveBeenCalledWith({ hasError: false });
  });

  it("keeps the error page while the location stays the same", () => {
    expect(navigate(true, "a", "a")).not.toHaveBeenCalled();
  });

  it("leaves a healthy page alone", () => {
    expect(navigate(false, "a", "b")).not.toHaveBeenCalled();
  });
});
