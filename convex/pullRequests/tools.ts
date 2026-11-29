import type { ToolDefinition } from "../_ai/model";
import { addObservation, showRead } from "./conversation";
import type { ModelFailure } from "./errors";
import {
  DESCRIPTION_CHARS,
  MAX_PATH_QUERY,
  MAX_SEARCH_FILES,
  MAX_SEARCH_PATTERN,
  MIN_SEARCH_PATTERN,
  SEARCH_PATHS_CHARS,
  SEARCH_PATHS_RESULTS,
  SUGGESTED_PATHS,
} from "./limits";
import { OMITTED_SOURCE_MARKER, safePath } from "./review";
import type { ReviewSession } from "./session";
import {
  knownPaths,
  missingPath,
  readCapReached,
  readOptionalContext,
} from "./sources";

export const tools: ToolDefinition[] = [
  {
    name: "read_file",
    description:
      "Read the exact entire file at the immutable head or merge-base commit. Source starts at line 1; addedLineAnchors maps allowed finding lines to the shown head text.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        ref: { type: "string", enum: ["head", "base"] },
      },
      required: ["path", "ref"],
    },
  },
  {
    name: "search_code",
    description:
      "Search an exact identifier in up to six chosen repository files at head or base. Returns exact full source for matching files; choose paths using search_paths first.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        paths: { type: "array", items: { type: "string" }, maxItems: 6 },
        ref: { type: "string", enum: ["head", "base"] },
      },
      required: ["pattern", "paths", "ref"],
    },
  },
  {
    name: "search_paths",
    description:
      "Find source, tests, callers or documentation paths in this repository. Use an empty query to list paths. This searches filenames, not source contents.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
];

export const descriptionTool: ToolDefinition = {
  name: "read_pr_description",
  description:
    "Read up to 8,000 characters of the PR description when its initial excerpt omits relevant requirements.",
  input_schema: { type: "object", properties: {}, required: [] },
};

// Runs one tool call and records its result as an observation for the next
// turn. Invalid arguments are reported to the reviewer; only a tool the
// review does not offer fails it.
export async function runTool(
  session: ReviewSession,
  tool: { name: string; input: Record<string, unknown> },
): Promise<void> {
  const { input } = tool;
  switch (tool.name) {
    case "read_file":
      if (
        typeof input.path === "string" &&
        safePath(input.path) &&
        (input.ref === "head" || input.ref === "base")
      )
        return await readFile(session, input.path, input.ref);
      break;
    case "search_code":
      if (
        typeof input.pattern === "string" &&
        input.pattern.length >= MIN_SEARCH_PATTERN &&
        input.pattern.length <= MAX_SEARCH_PATTERN &&
        Array.isArray(input.paths) &&
        input.paths.length <= MAX_SEARCH_FILES &&
        input.paths.every((p) => typeof p === "string" && safePath(p)) &&
        (input.ref === "head" || input.ref === "base")
      )
        return await searchCode(
          session,
          input.pattern,
          input.paths as string[],
          input.ref,
        );
      break;
    case "read_pr_description":
      if (session.descriptionTruncated && Object.keys(input).length === 0)
        return readDescription(session);
      break;
    case "search_paths":
      if (
        typeof input.query === "string" &&
        input.query.length <= MAX_PATH_QUERY
      )
        return searchPaths(session, input.query);
      break;
    default:
      throw new Error(
        "Review requested an unsupported tool" satisfies ModelFailure,
      );
  }
  addObservation(session, {
    tool: tool.name,
    error:
      "Invalid tool arguments. Use safe repository paths and the exact tool schema. read_pr_description takes no arguments and requires a truncated description.",
  });
}

async function readFile(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
) {
  const { reads } = session;
  if (!knownPaths(session, ref).has(path)) {
    addObservation(session, {
      tool: "read_file",
      ...missingPath(session, path, ref),
    });
    return;
  }
  // A read past the cap is refused, not fatal: the review finishes
  // on the source it already has.
  if (readCapReached(session, path, ref)) {
    addObservation(session, {
      tool: "read_file",
      path,
      ref,
      status: "unavailable",
      warning:
        "The file-read budget is used up, so this source was not read. Do not infer its contents; finish with the source already shown.",
    });
    return;
  }
  const source = await readOptionalContext(session, path, ref);
  const before = reads.find((r) => r.path === path && r.ref === ref);
  // Some models ask again for a file they were already shown in part,
  // hoping for the rest, and spend every turn doing so.
  if (source !== null && before?.content === source) {
    addObservation(session, {
      tool: "read_file",
      path,
      ref,
      status: "already shown in SOURCE blocks; nothing more to show",
      note: source.includes(OMITTED_SOURCE_MARKER)
        ? "This is all of this file that can be shown at head: lines far from the diff are blank after the omitted-lines marker. Do not request it again. Read the file at base for the code around the change, read other files, or answer from what is shown."
        : "This file is shown in full already. Do not request it again; read other files or answer.",
    });
    return;
  }
  const shown = source !== null && showRead(session, path, ref, source);
  addObservation(session, {
    tool: "read_file",
    path,
    ref,
    status: shown ? "source shown in SOURCE blocks" : "unavailable",
    ...(shown
      ? {}
      : {
          warning:
            source === null
              ? "This source is unsupported or exceeds the 40 KB limit. Do not infer its contents; it will be excluded."
              : "The review context budget is used up, so this source was not shown. Do not infer its contents; finish with the source already shown.",
        }),
  });
}

async function searchCode(
  session: ReviewSession,
  pattern: string,
  paths: string[],
  ref: "head" | "base",
) {
  const matchedPaths: string[] = [];
  const missingPaths: string[] = [];
  const unavailable: string[] = [];
  const suggestions = new Set<string>();
  for (const path of paths) {
    if (!knownPaths(session, ref).has(path)) {
      missingPaths.push(path);
      for (const suggestion of missingPath(session, path, ref).suggestedPaths)
        suggestions.add(suggestion);
      continue;
    }
    const source = readCapReached(session, path, ref)
      ? null
      : await readOptionalContext(session, path, ref);
    if (source === null) {
      unavailable.push(path);
      continue;
    }
    if (source.includes(pattern)) {
      if (showRead(session, path, ref, source)) matchedPaths.push(path);
      else unavailable.push(path);
    }
  }
  addObservation(session, {
    tool: "search_code",
    pattern,
    ref,
    matchedPaths,
    missingPaths,
    unavailablePaths: unavailable,
    suggestedPaths: [...suggestions].slice(0, SUGGESTED_PATHS),
    warning:
      "Only matching source in SOURCE blocks was inspected. Missing paths were not fetched; use search_paths for actual filenames. Do not infer unavailable contents.",
  });
}

function readDescription(session: ReviewSession) {
  const { args } = session;
  session.description = args.body.slice(0, DESCRIPTION_CHARS);
  addObservation(session, {
    tool: "read_pr_description",
    truncated: args.body.length > DESCRIPTION_CHARS,
  });
}

function searchPaths(session: ReviewSession, query: string) {
  const { args } = session;
  const requested = query.trim().toLowerCase();
  const q = requested === "*" || requested === "." ? "" : requested;
  const paths = args.paths.filter((p) => p.toLowerCase().includes(q));
  const visible: string[] = [];
  for (const path of paths.slice(0, SEARCH_PATHS_RESULTS)) {
    if (JSON.stringify([...visible, path]).length > SEARCH_PATHS_CHARS) break;
    visible.push(path);
  }
  addObservation(session, {
    tool: "search_paths",
    query: requested,
    paths: visible,
    truncated: visible.length < paths.length,
  });
}
