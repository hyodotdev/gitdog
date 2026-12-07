import type { Doc } from "../_generated/dataModel";
import type { VerifiedRepositoryAccess } from "../github/repositoryIdentity";
import { snapshot, type PullRequest } from "./github";
import type { ReviewSnapshot } from "./scope";

// The continuation: one more batch run, after a single review or after the
// last batch of a batched one, that reviews the readable files the coverage
// passes ran out of time or passes for, or whose pass the safety filter
// declined. It reviews them as one group and then posts the whole review.

type BatchResult = NonNullable<Doc<"ticketActions">["reviewBatch"]>["result"];

// The continuation's batch cursor; diff pages start at 1.
export const CONTINUATION_PAGE = 0;
export const CONTINUATION = { page: CONTINUATION_PAGE, group: 0 } as const;

/**
 * The continuation's files at the reviewed commits, in the order the review
 * left them. Only exact names count: a file renamed from a left path is
 * another file.
 */
export async function readContinuationDiff(
  access: VerifiedRepositoryAccess,
  pr: Pick<PullRequest, "head" | "base">,
  verificationOnly: boolean,
  previous: Pick<BatchResult, "leftoverPaths" | "recoveredPatches">,
): Promise<ReviewSnapshot> {
  const paths = previous.leftoverPaths ?? [];
  const data = await snapshot(access, pr, verificationOnly, {
    findingPaths: new Set(paths),
    patches: new Map(
      (previous.recoveredPatches ?? []).map(({ path, patch }) => [path, patch]),
    ),
  });
  const byName = new Map(data.files.map((file) => [file.filename, file]));
  return { ...data, files: paths.flatMap((path) => byName.get(path) ?? []) };
}
