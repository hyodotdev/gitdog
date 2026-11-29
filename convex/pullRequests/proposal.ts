import { v, type Infer } from "convex/values";
import {
  findingValidator,
  MAX_REVIEW_FINDINGS,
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

export const openRequestValidator = v.object({
  author: v.string(),
  request: v.string(),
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
  coverageComplete: v.boolean(),
  // The posted summary and every finding, for approvers to preview.
  suggestedResponse: v.string(),
});
export type ReviewProposal = Infer<typeof reviewProposalValidator>;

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
  };
}
