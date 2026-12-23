import { describe, expect, it } from "vitest";
import en from "../../src/i18n/locales/en.json";
import ja from "../../src/i18n/locales/ja.json";
import ko from "../../src/i18n/locales/ko.json";

/** Key paths, with plural forms merged: ko and ja have only "other". */
function keys(value: object, prefix = ""): string[] {
  return Object.entries(value).flatMap(([key, child]) =>
    child !== null && typeof child === "object" && !Array.isArray(child)
      ? keys(child as object, `${prefix}${key}.`)
      : [`${prefix}${key.replace(/_(one|other)$/, "")}`],
  );
}

describe("locales", () => {
  it.each([
    ["ko", ko],
    ["ja", ja],
  ])("%s has the same keys as en", (_name, locale) => {
    expect(new Set(keys(locale))).toEqual(new Set(keys(en)));
  });

  it.each([
    ["en", en],
    ["ko", ko],
    ["ja", ja],
  ])("%s terms say where to cancel a subscription", (_name, locale) => {
    expect(locale.legal.terms.section10.description).toContain(
      "https://app.lemonsqueezy.com/my-orders",
    );
  });
});
