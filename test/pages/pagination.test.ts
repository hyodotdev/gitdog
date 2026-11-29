import i18next from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import ko from "../../src/i18n/locales/ko.json";

const instance = i18next.createInstance();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: instance.getFixedT("ko") }),
}));

let Pagination: typeof import("../../src/components/uis/Pagination").Pagination;

beforeAll(async () => {
  await instance.init({
    lng: "ko",
    resources: { ko: { translation: ko } },
    interpolation: { escapeValue: false },
  });
  ({ Pagination } = await import("../../src/components/uis/Pagination"));
});

const render = (hasMore: boolean) =>
  renderToStaticMarkup(
    createElement(Pagination, {
      currentPage: 2,
      totalPages: 3,
      totalItems: 45,
      hasMore,
      itemsPerPage: 20,
      onPageChange: () => {},
    }),
  );

describe("Pagination", () => {
  it("shows the result count and page buttons in the active language", () => {
    const html = render(false);
    expect(html).toContain("전체 45개 중 21-40");
    expect(html).toContain("이전");
    expect(html).toContain("다음");
    expect(html).not.toMatch(/Showing|Previous|Next/);
  });

  it("marks a total that only counts the results loaded so far", () => {
    expect(render(true)).toContain("45개 이상 중 21-40");
  });
});
