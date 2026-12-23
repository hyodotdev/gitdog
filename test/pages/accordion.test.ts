import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Accordion } from "../../src/components/uis/Accordion";

const render = (expanded: boolean) =>
  renderToStaticMarkup(
    createElement(
      Accordion,
      { title: "Response style", expanded, children: null },
      createElement("textarea"),
    ),
  );

describe("Accordion", () => {
  it("keeps collapsed content out of keyboard reach", () => {
    expect(render(false)).toMatch(/<div[^>]* inert=""[^>]*>.*<textarea/);
  });

  it("makes expanded content reachable", () => {
    expect(render(true)).not.toContain("inert");
  });
});
