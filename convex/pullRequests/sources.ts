import type { VerifiedRepositoryAccess } from "../github/repositoryIdentity";
import {
  ReviewContextLimitError,
  reviewFailureCause,
  runReviewRequest,
  type ModelFailure,
} from "./errors";
import { readReviewFile } from "./github";
import { MAX_FILE_READS, SOURCE_BUDGET_CHARS, SUGGESTED_PATHS } from "./limits";
import type { ChangedFile } from "./review";
import type { ReviewSession } from "./session";

export function readReviewSource(
  access: VerifiedRepositoryAccess,
  path: string,
  commit: string,
  changed?: ChangedFile,
  onWindowed?: () => void,
  windowFrom?: number,
) {
  return runReviewRequest(
    { operation: "Read GitHub source file", file: { path, commit } },
    () => readReviewFile(access, path, commit, changed, onWindowed, windowFrom),
  );
}

export function knownPaths(session: ReviewSession, ref: "head" | "base") {
  return ref === "head" ? session.headPaths : session.basePaths;
}

export function missingPath(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
) {
  const filename = path.split("/").at(-1)?.toLowerCase() ?? "";
  return {
    path,
    ref,
    missing: true,
    suggestedPaths: [...knownPaths(session, ref)]
      .filter((p) => p.split("/").at(-1)?.toLowerCase() === filename)
      .slice(0, SUGGESTED_PATHS),
    warning:
      "This path is absent from the commit file inventory. Discover the actual path with search_paths before reading it. No source was inspected.",
  };
}

export function readCapReached(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
) {
  const { sourceCache, groupSources } = session;
  const key = `${ref}:${path}`;
  return (
    !sourceCache.has(key) &&
    !groupSources.has(key) &&
    session.cappedReads >= MAX_FILE_READS
  );
}

async function read(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
): Promise<string> {
  const { args, sourceCache, groupSources } = session;
  const key = `${ref}:${path}`;
  const cached = sourceCache.get(key);
  if (cached !== undefined) return cached;
  if (readCapReached(session, path, ref))
    throw new Error("Review file-read budget exhausted" satisfies ModelFailure);
  await args.guard();
  const content = await args.read(path, ref);
  sourceCache.set(key, content);
  if (!groupSources.has(key)) session.cappedReads++;
  return content;
}

// Evidence contains exactly the source shown to the reviewer, not fetched
// guide tails or nonmatching search candidates held in the source cache.
export function recordRead(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
  content: string,
) {
  const { reads, sourceCache, incompleteGuides } = session;
  const existing = reads.find((r) => r.path === path && r.ref === ref);
  const additional = content.length - (existing?.content.length ?? 0);
  if (session.readBudget + additional > SOURCE_BUDGET_CHARS)
    throw new Error("Review source budget exhausted" satisfies ModelFailure);
  session.readBudget += additional;
  if (existing) existing.content = content;
  else reads.push({ path, ref, content });
  if (ref === "base" && content === sourceCache.get(`base:${path}`))
    incompleteGuides.delete(path);
}

// Returns null for a source that cannot be shown: unsupported or too large.
// A changed file is judged at head, so only its head read can leave it
// unreviewed; its base version is context.
export async function readOptionalContext(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
) {
  const { args, unavailablePaths, unreadablePaths } = session;
  try {
    return await read(session, path, ref);
  } catch (error) {
    const cause = reviewFailureCause(error);
    const unsupported =
      cause instanceof Error &&
      [
        "Review context is unavailable, binary or too large",
        "Review context is binary or too large",
      ].includes(cause.message);
    if (!(cause instanceof ReviewContextLimitError) && !unsupported)
      throw error;
    if (ref === "head" || !args.files.some((f) => f.filename === path)) {
      unavailablePaths.add(path);
      unreadablePaths.add(path);
    }
    return null;
  }
}
