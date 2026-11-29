import { chatRequestBytes } from "../_ai/requestSize";
import { initialMessages } from "./conversation";
import {
  BATCH_HEAD_CONTEXT_CHARS,
  COMPACT_GUIDE_CONTEXT_CHARS,
  COMPACT_GUIDE_EXCERPT_CHARS,
  GUIDE_CONTEXT_CHARS,
  GUIDE_EXCERPT_CHARS,
  HEAD_CONTEXT_CHARS,
  IMPORT_SCAN_CHARS,
  INITIAL_REQUEST_BYTES,
  MAX_GUIDES,
  PRELOAD_CALLERS,
  PRELOAD_CALLER_CHARS,
  PRELOAD_DEPENDENCIES,
  PRELOAD_DEPENDENCY_CHARS,
  PRELOAD_READS,
  REVIEW_OUTPUT_TOKENS,
  SMALL_CHANGE_HEAD_CONTEXT_CHARS,
} from "./limits";
import { REVIEW_RESPONSE_FORMAT, safePath, type ReadEvidence } from "./review";
import type { ReviewSession } from "./session";
import { readOptionalContext, recordRead } from "./sources";

function relativeSourcePaths(path: string, source: string, known: Set<string>) {
  const result = new Set<string>();
  const imports = source.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["'](\.[^"']+)["']/g,
  );
  for (const match of imports) {
    const parts = path.split("/").slice(0, -1);
    let escaped = false;
    for (const part of match[1].split("/")) {
      if (part === ".") continue;
      if (part === "..") {
        if (parts.length === 0) escaped = true;
        parts.pop();
      } else parts.push(part);
    }
    const stem = parts.join("/");
    if (
      escaped ||
      !safePath(stem) ||
      /\/(?:_generated|\.claude|\.codex)\//.test(`/${stem}`)
    )
      continue;
    const candidates = [
      stem,
      stem.replace(/\.js$/, ".ts"),
      ...["ts", "tsx", "js", "jsx"].flatMap((extension) => [
        `${stem}.${extension}`,
        `${stem}/index.${extension}`,
      ]),
    ];
    const resolved = candidates.find(
      (candidate) => /\.[cm]?[jt]sx?$/.test(candidate) && known.has(candidate),
    );
    if (resolved) result.add(resolved);
  }
  return [...result];
}

// Shows the repository's guides as bounded excerpts at base.
async function preloadGuides(session: ReviewSession) {
  const { args, compactChange, incompleteGuides, guideContext } = session;
  const guides = new Set(["AGENTS.md"]);
  for (const file of args.files) {
    const parts = file.filename.split("/");
    for (let n = 1; n < parts.length; n++)
      guides.add(`${parts.slice(0, n).join("/")}/AGENTS.md`);
  }
  for (const path of ["CONTRIBUTING.md", "package.json", "README.md"])
    guides.add(path);
  const guidePaths = [...guides].filter((p) => args.basePaths.includes(p));
  const contextLimit = compactChange
    ? COMPACT_GUIDE_CONTEXT_CHARS
    : GUIDE_CONTEXT_CHARS;
  const perGuideLimit = compactChange
    ? COMPACT_GUIDE_EXCERPT_CHARS
    : GUIDE_EXCERPT_CHARS;
  for (const path of guidePaths) incompleteGuides.add(path);
  for (const path of guidePaths.slice(0, MAX_GUIDES)) {
    // Reserve room for the serialized path, ref and truncation metadata too.
    const entry = { path, ref: "base" as const, content: "", truncated: true };
    const available = Math.min(
      perGuideLimit,
      contextLimit - JSON.stringify([...guideContext, entry]).length,
    );
    if (available <= 0) continue;
    const content = await readOptionalContext(session, path, "base");
    if (content === null) continue;
    let end = 0;
    let upper = Math.min(content.length, available);
    // Keep the longest exact prefix whose JSON escapes fit the envelope.
    while (end < upper) {
      const middle = Math.ceil((end + upper) / 2);
      if (JSON.stringify(content.slice(0, middle)).length - 2 <= available)
        end = middle;
      else upper = middle - 1;
    }
    // Avoid splitting a UTF-16 surrogate pair at the excerpt boundary.
    if (end > 0 && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
    const excerpt = content.slice(0, end);
    guideContext.push({
      ...entry,
      content: excerpt,
      truncated: end < content.length,
    });
    recordRead(session, path, "base", excerpt);
  }
}

// The files around a compact change: the containers that import it and the
// files it imports.
async function preloadNeighbors(
  session: ReviewSession,
  headContext: ReadEvidence[],
  preloadHead: (path: string, contentLimit?: number) => Promise<boolean>,
) {
  const { args, headPaths, sourceCache } = session;
  // A bounded importing container can establish lifecycle behavior that
  // cannot be inferred from an edited helper or local event handler.
  const changedPaths = new Set(args.files.map((file) => file.filename));
  const callers = args.paths
    .filter((path) => {
      if (!/(?:^|\/)(?:App|routes?|router|_?layout|_app)\.[jt]sx$/i.test(path))
        return false;
      const directory = path.slice(0, path.lastIndexOf("/") + 1);
      return (
        !headContext.some((read) => read.path === path) &&
        args.files.some((file) => file.filename.startsWith(directory))
      );
    })
    .sort(
      (a, b) =>
        b.split("/").length - a.split("/").length ||
        (a < b ? -1 : a > b ? 1 : 0),
    )
    .slice(0, PRELOAD_CALLERS);
  for (const path of callers) {
    const content = await readOptionalContext(session, path, "head");
    if (
      content !== null &&
      content.length <= PRELOAD_CALLER_CHARS &&
      relativeSourcePaths(path, content, headPaths).some((dependency) =>
        changedPaths.has(dependency),
      )
    )
      await preloadHead(path, PRELOAD_CALLER_CHARS);
  }
  const dependencies = new Set<string>();
  for (const file of args.files) {
    const shown = headContext.some((r) => r.path === file.filename)
      ? sourceCache.get(`head:${file.filename}`)
      : undefined;
    if (shown === undefined || shown.length > IMPORT_SCAN_CHARS) continue;
    for (const path of relativeSourcePaths(file.filename, shown, headPaths)) {
      if (!headContext.some((r) => r.path === path)) dependencies.add(path);
    }
  }
  for (const path of [...dependencies].slice(0, PRELOAD_DEPENDENCIES))
    await preloadHead(path, PRELOAD_DEPENDENCY_CHARS);
}

// Reads what the first request shows: the guides, then the changed source.
// Returns the head sources it prepared, which are recorded as evidence.
export async function preloadContext(
  session: ReviewSession,
): Promise<ReadEvidence[]> {
  const { args, smallChange, compactChange, excludedPaths, reviewTools } =
    session;
  await preloadGuides(session);
  const headContext: ReadEvidence[] = [];
  const preparedReads: ReadEvidence[] = [];
  // A batched group leaves source budget for the reviewer's own tool reads.
  const headContextLimit = smallChange
    ? SMALL_CHANGE_HEAD_CONTEXT_CHARS
    : args.batchGroup && !compactChange
      ? BATCH_HEAD_CONTEXT_CHARS
      : HEAD_CONTEXT_CHARS;
  const initialBytes = (sources = headContext) =>
    chatRequestBytes(initialMessages(session, sources), {
      tools: reviewTools,
      responseFormat: REVIEW_RESPONSE_FORMAT,
    }) + REVIEW_OUTPUT_TOKENS;
  // Returns whether a source read was used, so batched preloading can stop
  // before the shared file-read budget is exhausted.
  const preloadHead = async (path: string, contentLimit?: number) => {
    if (headContext.some((r) => r.path === path)) return false;
    const content = await readOptionalContext(session, path, "head");
    if (content === null) return false;
    if (contentLimit !== undefined && content.length > contentLimit)
      return true;
    const evidence = { path, ref: "head" as const, content };
    if (JSON.stringify([...headContext, evidence]).length > headContextLimit)
      return true;
    const prepared = [...headContext, evidence];
    // Use the same UTF-8/escaping estimate as billing before claiming source
    // inspection, so optional preparation stays bounded. Billing holds up to
    // a quarter more for the cache write of this prefix.
    if (initialBytes(prepared) > INITIAL_REQUEST_BYTES) return true;
    headContext.push(evidence);
    preparedReads.push(evidence);
    return true;
  };
  // Every review starts from the changed source, not only the diff, so a
  // reviewer that answers early has still seen each changed file it could.
  let preloadReads = 0;
  for (const file of args.files) {
    if (excludedPaths.includes(file.filename)) continue;
    if (!compactChange && preloadReads >= PRELOAD_READS) break;
    if (await preloadHead(file.filename)) preloadReads++;
  }
  if (compactChange && !smallChange)
    await preloadNeighbors(session, headContext, preloadHead);
  // Later unavailable-path metadata can increase the prepared request too.
  // Commit evidence only after the final initial envelope has been bounded.
  while (headContext.length > 0 && initialBytes() > INITIAL_REQUEST_BYTES) {
    headContext.pop();
    preparedReads.pop();
  }
  for (const evidence of preparedReads)
    recordRead(session, evidence.path, evidence.ref, evidence.content);
  return headContext;
}
