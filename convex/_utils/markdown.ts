// CommonMark code fences: three or more backticks or tildes, indented at most
// three spaces. A backtick fence's info string holds no backtick, and a
// closing fence is followed by nothing.
const FENCE_OPEN = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// An inline code span: a run of backticks up to the next run of the same
// length in its paragraph.
const CODE_SPAN = /(?<![`\\])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/g;

/**
 * A comment without its quoted replies, code blocks and code spans. Each
 * dropped line stays as an empty one, so a code span never reaches across it.
 */
export function withoutQuotesAndCode(body: string): string {
  // The open fence. Only a fence of the same character and at least the
  // same length closes it, so a longer fence can show a shorter one.
  let fence: string | undefined;
  return body
    .split(/\r?\n/)
    .map((line) => {
      if (line.trimStart().startsWith(">")) return "";
      if (fence) {
        const close = FENCE_CLOSE.exec(line)?.[1];
        if (close?.[0] === fence[0] && close.length >= fence.length)
          fence = undefined;
        return "";
      }
      const open = FENCE_OPEN.exec(line);
      fence = open?.[1] ?? open?.[2];
      return fence || /^( {4}|\t)/.test(line) ? "" : line;
    })
    .join("\n")
    .replace(CODE_SPAN, "`");
}

/**
 * Applies `transform` to the text outside fenced code blocks and inline code
 * spans, leaving code exactly as written.
 */
export function mapOutsideCode(
  text: string,
  transform: (prose: string) => string,
): string {
  const mapProse = (prose: string) => {
    let result = "";
    let start = 0;
    for (const span of prose.matchAll(CODE_SPAN)) {
      result += transform(prose.slice(start, span.index)) + span[0];
      start = span.index + span[0].length;
    }
    return result + transform(prose.slice(start));
  };
  const parts: string[] = [];
  let prose: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    if (fence) {
      parts.push(line);
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length)
        fence = undefined;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    fence = open?.[1] ?? open?.[2];
    if (!fence) {
      prose.push(line);
      continue;
    }
    if (prose.length) parts.push(mapProse(prose.join("\n")));
    prose = [];
    parts.push(line);
  }
  if (prose.length) parts.push(mapProse(prose.join("\n")));
  return parts.join("\n");
}
