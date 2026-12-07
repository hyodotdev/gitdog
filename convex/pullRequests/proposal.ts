import { v, type Infer } from "convex/values";
import {
  findingValidator,
  MAX_REVIEW_FINDINGS,
  openRequestValidator,
  recoveredPatchValidator,
  type BatchReviewSummary,
  type Finding,
  type OpenRequest,
  type ReviewCoverage,
} from "./review";

// The commits and text a review was generated for.
export const snapshotValidator = v.object({
  headSha: v.string(),
  baseSha: v.string(),
  title: v.string(),
  body: v.string(),
});

/**
 * What `propose` stores as a review's proposedChanges. The schema keeps the
 * field untyped because other action types and older reviews store other
 * shapes there, so readers check each field they use.
 */
export const reviewProposalValidator = v.object({
  source: snapshotValidator,
  // Set for a batched review only.
  batchCount: v.optional(v.number()),
  coverageLimited: v.optional(v.boolean()),
  // Every finding found, when more were found than kept.
  findingCount: v.optional(v.number()),
  changedFiles: v.optional(v.number()),
  uncoveredFiles: v.optional(v.number()),
  // Head of the earlier review; only files changed since then were covered.
  reviewedSince: v.optional(v.string()),
  findings: v.array(findingValidator),
  openRequests: v.optional(v.array(openRequestValidator)),
  excludedPaths: v.array(v.string()),
  refusedPaths: v.optional(v.array(v.string())),
  refusalCategories: v.optional(v.array(v.string())),
  fallbackFiles: v.optional(v.number()),
  filesRead: v.array(v.string()),
  mergeBaseSha: v.optional(v.string()),
  // Recovered diffs of the files the findings anchor in or quote.
  recoveredPatches: v.optional(v.array(recoveredPatchValidator)),
  coverageComplete: v.boolean(),
  // The posted summary and every finding, for approvers to preview.
  suggestedResponse: v.string(),
});
export type ReviewProposal = Infer<typeof reviewProposalValidator>;

// Recovered diffs a proposal keeps, so publication checks its findings
// against the diff the review saw without reading the whole diff again.
// A Convex document holds at most 1 MiB beside the findings and summary, so
// past this many UTF-8 bytes the rest are read again at publication.
const STORED_PATCH_BYTES = 150_000;

/**
 * The recovered diffs of the files the findings anchor in, then of the files
 * they only quote, within the stored size.
 */
export function findingPatches(
  findings: Finding[],
  patches: ReadonlyMap<string, string>,
): Array<{ path: string; patch: string }> {
  const kept: Array<{ path: string; patch: string }> = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  const paths = [
    ...findings.map((finding) => finding.path),
    ...findings.flatMap((finding) =>
      finding.evidence.filter((e) => e.ref === "head").map((e) => e.path),
    ),
  ];
  for (const path of new Set(paths)) {
    const patch = patches.get(path);
    if (patch === undefined) continue;
    const size = encoder.encode(path).length + encoder.encode(patch).length;
    if (bytes + size > STORED_PATCH_BYTES) continue;
    bytes += size;
    kept.push({ path, patch });
  }
  return kept;
}

// What publication reads from a stored proposal.
export type PublishableProposal = {
  findings: Finding[];
  findingCount: number;
  openRequests: OpenRequest[];
  coverage: ReviewCoverage | undefined;
  coverageComplete: boolean;
  // A batched review's totals, which every batched proposal stores together.
  batch: BatchReviewSummary | undefined;
  refusedPaths: string[] | undefined;
  refusalCategories: string[] | undefined;
  fallbackFiles: number | undefined;
  recoveredPatches: ReadonlyMap<string, string>;
};

/**
 * Reads the stored proposal once for publication. Findings are checked again
 * against the source before anything is posted; a field of the wrong type
 * counts as absent.
 */
export function parseReviewProposal(value: unknown): PublishableProposal {
  const proposal = (value ?? {}) as Partial<
    Record<keyof ReviewProposal, unknown>
  >;
  const findings = proposal.findings;
  if (!Array.isArray(findings) || findings.length > MAX_REVIEW_FINDINGS)
    throw new Error("Review findings are invalid");
  const findingCount =
    typeof proposal.findingCount === "number"
      ? proposal.findingCount
      : findings.length;
  const coverage =
    typeof proposal.changedFiles === "number" &&
    typeof proposal.uncoveredFiles === "number"
      ? {
          changedFiles: proposal.changedFiles,
          uncoveredFiles: proposal.uncoveredFiles,
          since:
            typeof proposal.reviewedSince === "string"
              ? proposal.reviewedSince
              : undefined,
        }
      : undefined;
  return {
    findings: findings as Finding[],
    findingCount,
    openRequests: Array.isArray(proposal.openRequests)
      ? (proposal.openRequests as OpenRequest[])
      : [],
    coverage,
    coverageComplete: proposal.coverageComplete === true,
    batch:
      typeof proposal.batchCount === "number" && coverage
        ? { batchCount: proposal.batchCount, findingCount, ...coverage }
        : undefined,
    refusedPaths: Array.isArray(proposal.refusedPaths)
      ? (proposal.refusedPaths as string[])
      : undefined,
    refusalCategories: Array.isArray(proposal.refusalCategories)
      ? (proposal.refusalCategories as string[])
      : undefined,
    fallbackFiles:
      typeof proposal.fallbackFiles === "number"
        ? proposal.fallbackFiles
        : undefined,
    recoveredPatches: new Map(
      (Array.isArray(proposal.recoveredPatches)
        ? (proposal.recoveredPatches as Array<{
            path: unknown;
            patch: unknown;
          }>)
        : []
      ).flatMap(({ path, patch }) =>
        typeof path === "string" && typeof patch === "string"
          ? [[path, patch] as const]
          : [],
      ),
    ),
  };
}
