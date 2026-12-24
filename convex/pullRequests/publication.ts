import { GITHUB_API_VERSION } from "../github/helpers";
import type { VerifiedRepositoryAccess } from "../github/repositoryIdentity";
import { root, snapshot, type PullRequest } from "./github";
import type { PublishableProposal } from "./proposal";
import {
  combinedReviewBody,
  openRequestNotes,
  refusalNotes,
  reviewBody,
  reviewComments,
  validateFindings,
  type Finding,
} from "./review";
import { readReviewSource } from "./sources";

// Posting a generated review: its findings are checked against the source
// again, then the review is posted once.

export type Review = {
  id: number;
  html_url: string;
  body: string;
  commit_id: string;
  state?: string;
  user: { type: string; login: string };
};

// A follow-up with no new PR changes posts only to approve again.
export function isNoChangeFollowUp(
  proposal: PublishableProposal,
  findingCount: number,
): boolean {
  return proposal.coverage?.changedFiles === 0 && findingCount === 0;
}

/**
 * Re-reads the diff and evidence the findings need and validates them again,
 * including after human approval. `pr` is pinned to the reviewed commits.
 */
export async function revalidateEvidence(
  access: VerifiedRepositoryAccess,
  pr: PullRequest,
  findings: Finding[],
  // The diffs recovered at generation for files GitHub lists without one.
  patches: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  if (findings.length === 0) return;
  // Re-read only the files the findings need, on the reviewed commit.
  // Evidence in a changed file is re-read around its diff when the review
  // saw it that way, so its diff is needed too. Evidence seen whole needs no
  // diff, so one GitHub refuses cannot fail the review over a quoted file.
  const data = await snapshot(access, pr, {
    findingPaths: new Set(
      findings.flatMap((finding) => [
        finding.path,
        ...finding.evidence
          .filter((e) => e.ref === "head" && e.windowed !== false)
          .map((e) => e.path),
      ]),
    ),
    patches,
    strict: true,
  });
  // Re-read each quoted file the way the review group that quoted it saw it.
  // Two groups can have seen one file differently, so reads are keyed by
  // that view, and findings are checked one by one when views differ.
  const view = (e: Finding["evidence"][number]) =>
    e.ref === "base"
      ? "base"
      : e.windowed === true
        ? "window"
        : e.windowed === false
          ? "whole"
          : "legacy";
  const cache = new Map<string, Promise<string>>();
  const readEvidence = (e: Finding["evidence"][number]) => {
    const key = `${view(e)}:${e.path}`;
    let content = cache.get(key);
    if (!content) {
      const changed = data.files.find((f) => f.filename === e.path);
      content =
        e.ref === "base"
          ? readReviewSource(access, e.path, data.baseSha)
          : e.windowed === false
            ? readReviewSource(access, e.path, data.headSha)
            : readReviewSource(
                access,
                e.path,
                data.headSha,
                changed,
                undefined,
                e.windowed === true ? undefined : 40_000,
              );
      cache.set(key, content);
    }
    return content;
  };
  const evidenceOf = async (finding: Finding) =>
    await Promise.all(
      finding.evidence.map(async (e) => ({
        path: e.path,
        ref: e.ref,
        content: await readEvidence(e),
      })),
    );
  const views = new Map<string, string>();
  let mixed = false;
  for (const finding of findings)
    for (const e of finding.evidence) {
      const seen = views.get(`${e.ref}:${e.path}`);
      if (seen !== undefined && seen !== view(e)) mixed = true;
      views.set(`${e.ref}:${e.path}`, view(e));
    }
  if (mixed)
    for (const finding of findings)
      validateFindings(
        { findings: [finding] },
        data.files,
        await evidenceOf(finding),
      );
  else {
    const evidence = [];
    for (const finding of findings)
      evidence.push(...(await evidenceOf(finding)));
    validateFindings({ findings }, data.files, evidence);
  }
}

/**
 * Posts the review on the reviewed commit, or returns null when a no-change
 * follow-up can no longer approve. POST has no automatic retries: an
 * ambiguous external write must never be repeated and spam the PR. Commit ID
 * binds even a last-millisecond push.
 */
export async function postReview(
  access: VerifiedRepositoryAccess,
  review: {
    number: number;
    headSha: string;
    marker: string;
    proposal: PublishableProposal;
    suggestions: boolean;
    approve: boolean;
    noChange: boolean;
  },
  // Set once a review POST may have reached GitHub. Before that, or when
  // GitHub answered with an error, nothing was posted for certain.
  delivery: { mayHavePosted: boolean },
): Promise<(Review & { approve: boolean; inlineFindings: boolean }) | null> {
  const { number, headSha, marker, proposal, suggestions, noChange } = review;
  const { findings, findingCount, openRequests, coverage } = proposal;
  let { approve } = review;
  const declined = refusalNotes(
    proposal.refusedPaths,
    proposal.refusalCategories,
    proposal.fallbackFiles,
  );
  const body = (approved: boolean) =>
    reviewBody(
      findingCount,
      headSha,
      coverage,
      [
        ...(findingCount > findings.length
          ? [
              `Showing the ${findings.length} highest-priority findings out of ${findingCount}.`,
            ]
          : []),
        ...declined,
        ...openRequestNotes(openRequests),
      ],
      approved,
    );
  // Every finding becomes its own thread unless some are left out or GitHub
  // refuses the inline comments.
  let inlineFindings = findingCount === findings.length;
  const post = (payload: Record<string, unknown>) =>
    fetch(`${root(access)}/pulls/${number}/reviews`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access.token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": "Gitdog",
      },
      body: JSON.stringify({
        commit_id: headSha,
        event: approve ? "APPROVE" : "COMMENT",
        ...payload,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  delivery.mayHavePosted = true;
  let response = await post({
    body: `${body(approve)}\n\n${marker}`,
    ...(findings.length
      ? { comments: reviewComments(findings, suggestions) }
      : {}),
  });
  // GitHub creates nothing when it refuses an approval, for example after a
  // merge, so the same review is posted as a comment.
  if (response.status === 422 && approve) {
    await response.body?.cancel().catch(() => undefined);
    if (noChange) return null;
    approve = false;
    response = await post({ body: `${body(false)}\n\n${marker}` });
  }
  // GitHub creates nothing when it rejects an inline comment, so a batched
  // review that cost many batches falls back to one body.
  if (response.status === 422 && proposal.batch && findings.length) {
    await response.body?.cancel().catch(() => undefined);
    inlineFindings = false;
    response = await post({
      body: `${combinedReviewBody(
        findings,
        headSha,
        proposal.batch,
        suggestions,
        [...declined, ...openRequestNotes(openRequests)],
      )}\n\n${marker}`,
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // A client error means GitHub created no review; a server error may come
    // after it did.
    if (response.status < 500) delivery.mayHavePosted = false;
    throw new Error(`Publish GitHub review failed (HTTP ${response.status})`);
  }
  const result = (await response.json()) as Review;
  if (
    !Number.isSafeInteger(result.id) ||
    result.commit_id !== headSha ||
    !result.body?.includes(marker)
  )
    throw new Error("GitHub review result could not be verified");
  return { ...result, approve, inlineFindings };
}
