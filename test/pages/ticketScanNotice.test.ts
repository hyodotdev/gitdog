import { getFunctionName, type FunctionReference } from "convex/server";
import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = { useQuery: vi.fn(), status: "all" };

vi.mock("convex/react", () => ({ useQuery: mocks.useQuery }));
vi.mock("react-router", () => ({
  Link: ({ children }: { children: ReactNode }) =>
    createElement("a", null, children),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [
    new URLSearchParams({ status: mocks.status }),
    vi.fn(),
  ],
}));
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en" },
  }),
}));
vi.mock("../../src/components/Layout", () => ({
  Layout: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
}));

function render(scanLimited: boolean) {
  mocks.useQuery.mockImplementation(
    (reference: FunctionReference<"query">, args: unknown) => {
      if (args === "skip") return undefined;
      switch (getFunctionName(reference)) {
        case "tickets/query:list":
          return { items: [], hasMore: false, scanLimited };
        case "tickets/query:listPendingApproval":
          return { items: [], total: 0, scanLimited };
        case "users/query:getCurrentUser":
          return { _id: "user" };
        default:
          return [];
      }
    },
  );
  return renderToStaticMarkup(createElement(TicketsPage));
}

const { TicketsPage } = await import("../../src/pages/tickets");

beforeEach(() => {
  mocks.useQuery.mockReset();
});

describe("ticket scan notice", () => {
  it.each(["all", "pending"])(
    "tells that older tickets were left out of the %s list",
    (status) => {
      mocks.status = status;
      expect(render(true)).toContain("tickets.scanLimited");
      expect(render(false)).not.toContain("tickets.scanLimited");
    },
  );
});
