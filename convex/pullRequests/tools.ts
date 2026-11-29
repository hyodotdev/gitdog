import type { ToolDefinition } from "../_ai/model";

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
