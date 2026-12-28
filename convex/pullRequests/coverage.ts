import { ChatBillingError } from "../_ai/chatBilling";
import type { ChatMessage } from "../_ai/model";
import { ChatProviderRequestError } from "../_ai/providerErrors";
import { chatRequestBytes } from "../_ai/requestSize";
import {
  confidentCandidates,
  confidentItems,
  findingPath,
  traceRejected,
  validateEach,
} from "./candidates";
import { reviewContextMessage } from "./context";
import { lessonMatches } from "./lessons";
import { lineAnchors } from "./conversation";
import {
  isLifecycleChange,
  isReviewGroupModelFailure,
  isReviewRefusal,
  reviewFailureCause,
  reviewRefusalCategory,
  type ModelFailure,
} from "./errors";
import {
  COVERAGE_PASS_REQUEST,
  COVERAGE_PASS_SOURCE,
  LISTED_OTHER_PATHS,
  MAX_BATCH_COVERAGE_PASSES,
  MAX_COVERAGE_PASSES,
  REVIEW_OUTPUT_TOKENS,
  TITLE_CHARS,
} from "./limits";
import {
  hasReviewablePatch,
  isLockfileOrGenerated,
  REVIEW_RESPONSE_FORMAT,
  type ChangedFile,
  type Finding,
  type ReadEvidence,
} from "./review";
import {
  accountLimitReached,
  beforeOptionalCutoff,
  chat,
  decisionContext,
  lateRequest,
  promptFor,
  type ReviewSession,
} from "./session";
import { readOptionalContext } from "./sources";
import { verify } from "./verification";

// Implementation first, then tests, then documentation and data, so a pass
// cut short by the limit or the time budget leaves the least important
// files unreviewed.
function coverageRank(path: string): number {
  if (
    /(?:^|\/)(?:test|tests|__tests__|e2e)\/|\.(?:test|spec)\.[^/]+$/.test(path)
  )
    return 1;
  if (
    /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|c|cc|cpp|h|scala|dart|vue|svelte|sql|ya?ml|toml|sh)$/i.test(
      path,
    )
  )
    return 0;
  return 2;
}

const continuable = (f: ChangedFile) =>
  hasReviewablePatch(f) && !isLockfileOrGenerated(f.filename);

/** The files a continuation may review, the most important first. */
export function continuableFiles(files: ChangedFile[]): string[] {
  return files
    .filter(continuable)
    .sort((a, b) => coverageRank(a.filename) - coverageRank(b.filename))
    .map((f) => f.filename);
}

/**
 * Changed files with a reviewable diff that no pass reached, the most
 * important first, which a continuation can still review. Never files a pass
 * gave up on, so a dropped candidate's file cannot later read as clean, and
 * never lockfiles or generated files.
 */
export function leftoverFiles(session: ReviewSession): string[] {
  if (session.accountLimited) return [];
  return unread(session)
    .filter(continuable)
    .map((f) => f.filename);
}

/** Files of a declined coverage pass that another model could review. */
export function declinedFiles(session: ReviewSession): string[] {
  const { args, coverageDeclined } = session;
  return args.files
    .filter((f) => coverageDeclined.has(f.filename) && continuable(f))
    .map((f) => f.filename);
}

// The changed files still to review, the most important first.
function unread(session: ReviewSession) {
  const {
    args,
    reads,
    excludedPaths,
    unreadablePaths,
    coverageSkipped,
    coverageDeclined,
  } = session;
  return args.files
    .filter(
      (f) =>
        !excludedPaths.includes(f.filename) &&
        !unreadablePaths.has(f.filename) &&
        !coverageSkipped.has(f.filename) &&
        !coverageDeclined.has(f.filename) &&
        !reads.some((r) => r.ref === "head" && r.path === f.filename),
    )
    .sort((a, b) => coverageRank(a.filename) - coverageRank(b.filename));
}

function coverageMessages(
  session: ReviewSession,
  files: ChangedFile[],
  sources: ReadEvidence[],
  // Leaves out the diffs of files the pull request adds, which only repeat
  // their source.
  omitDiffs: boolean,
): ChatMessage[] {
  const { args, guideContext } = session;
  // Only the decisions about this pass's files.
  const decisions = {
    findingReplies: args.findingReplies?.filter((r) =>
      files.some((f) => f.filename === r.path),
    ),
    repositoryLessons: args.repositoryLessons?.filter((lesson) =>
      lessonMatches(
        lesson,
        files.map((f) => f.filename),
      ),
    ),
  };
  return [
    {
      role: "system",
      content: `${promptFor(session, decisions)}\nThis is a coverage pass over changed files the main review did not read. Review only the changed files listed here, using their SOURCE blocks and the diff. Tools are unavailable. Return every finding that meets the rules above for these files; an empty findings array is valid. There is no discussion here: return an empty openRequests array.`,
    },
    reviewContextMessage(
      {
        repository: args.repository,
        title: args.title.slice(0, TITLE_CHARS),
        description: session.description,
        descriptionTruncated: session.description.length < args.body.length,
        changedFiles: files.map((file) => ({
          ...file,
          ...(omitDiffs
            ? {
                patch:
                  "Omitted: this file is new, so every line of its SOURCE block is an added line.",
              }
            : {}),
          addedLineAnchors: lineAnchors(
            file,
            sources.find((s) => s.path === file.filename)?.content,
          ),
        })),
        otherChangedPaths: args.files
          .filter((f) => !files.includes(f))
          .map((f) => f.filename)
          .slice(0, LISTED_OTHER_PATHS),
        guideContextWarning:
          "Guide excerpts may be incomplete. Never infer omitted content.",
        ...decisionContext(decisions),
      },
      [...guideContext, ...sources],
    ),
  ];
}

// The main conversation holds at most 100K characters of source, so a large
// change can end with changed files the reviewer never read. Those files are
// reviewed in fresh requests of their own, each verified on its own source.
// A pass the model cannot complete leaves its files reported as not
// reviewed, and the account limit or the time budget ends the passes.
// What the time budget or the pass limit left is reported by leftoverFiles.
export async function coverUnread(session: ReviewSession): Promise<Finding[]> {
  const { args, reads, unavailablePaths, guideContext } = session;
  const found: Finding[] = [];
  if (session.accountLimited) return found;
  const passes = args.batchGroup
    ? MAX_BATCH_COVERAGE_PASSES
    : MAX_COVERAGE_PASSES;
  const skipped = session.coverageSkipped;
  for (let pass = 1; pass <= passes && beforeOptionalCutoff(session); pass++) {
    const pending = unread(session);
    if (pending.length === 0) break;
    await args.guard();
    const files: ChangedFile[] = [];
    const sources: ReadEvidence[] = [];
    let content: string | null;
    let omitDiffs = false;
    for (const file of pending) {
      try {
        content = await readOptionalContext(session, file.filename, "head");
      } catch (error) {
        // A GitHub read failure ends the optional passes; the review keeps
        // what it already has.
        if (isLifecycleChange(error)) throw error;
        return found;
      }
      if (content === null) continue;
      const evidence = {
        path: file.filename,
        ref: "head" as const,
        content,
      };
      const fits = (withoutDiffs: boolean) =>
        JSON.stringify([...sources, evidence]).length <= COVERAGE_PASS_SOURCE &&
        chatRequestBytes(
          coverageMessages(
            session,
            [...files, file],
            [...sources, evidence],
            withoutDiffs,
          ),
          { responseFormat: REVIEW_RESPONSE_FORMAT },
        ) +
          REVIEW_OUTPUT_TOKENS <=
          COVERAGE_PASS_REQUEST;
      if (fits(false)) {
        files.push(file);
        sources.push(evidence);
      } else if (files.length === 0 && file.status === "added" && fits(true)) {
        // A large new file is reviewed alone, from its source.
        files.push(file);
        sources.push(evidence);
        omitDiffs = true;
        break;
      } else if (files.length === 0) {
        // Too large to review alone: reported as not reviewed.
        skipped.add(file.filename);
      } else break;
    }
    if (files.length === 0) continue;
    const passReads = [...guideContext, ...sources];
    // Files whose candidate could not be validated stay reported as not
    // reviewed, so a defect the model saw can never read as a clean file.
    const doubtful = new Set<string>();
    let candidateCount = 0;
    // Reading the files takes time too: check again right before the request.
    if (!beforeOptionalCutoff(session)) break;
    try {
      const response = await chat(
        session,
        coverageMessages(session, files, sources, omitDiffs),
        {
          maxTokens: REVIEW_OUTPUT_TOKENS,
          billingLabel: `pr-review/coverage/${pass}`,
          ...lateRequest(session),
          responseFormat: REVIEW_RESPONSE_FORMAT,
        },
      );
      if (response.finishReason !== "stop")
        throw new Error(
          "Review did not finish completely" satisfies ModelFailure,
        );
      const items = confidentItems(
        session,
        `coverage/${pass}`,
        response.content,
      );
      if (items === null)
        throw new Error("Invalid review result" satisfies ModelFailure);
      const value = confidentCandidates(
        { findings: items },
        args.allowSuggestions,
        new Set(files.map((f) => f.filename)),
      ) as { findings: unknown[] };
      const { kept: candidates, rejected } = validateEach(
        value.findings,
        files,
        passReads,
      );
      candidateCount = candidates.length;
      traceRejected(session, `coverage/${pass}`, rejected);
      for (const { item } of rejected) {
        const path = findingPath(item);
        for (const file of files)
          if (path === undefined || file.filename === path)
            doubtful.add(file.filename);
      }
      if (candidates.length > 0) {
        // Verification needs room for the candidates as well as the source.
        if (
          !beforeOptionalCutoff(session) ||
          JSON.stringify(sources).length + JSON.stringify(candidates).length >
            COVERAGE_PASS_REQUEST
        )
          throw new Error(
            "Review verification did not finish" satisfies ModelFailure,
          );
        found.push(
          ...(await verify(
            session,
            candidates,
            files,
            passReads,
            `pr-review/coverage/${pass}/critique`,
          )),
        );
      }
    } catch (error) {
      if (isLifecycleChange(error)) throw error;
      const cause = reviewFailureCause(error);
      if (cause instanceof ChatBillingError) {
        session.accountLimited ||= accountLimitReached(error);
        break;
      }
      // A timeout or provider outage ends the optional passes; the review
      // keeps what it already has.
      if (
        cause instanceof ChatProviderRequestError &&
        !isReviewGroupModelFailure(error)
      )
        break;
      if (isReviewRefusal(error))
        session.coverageRefusal ??= reviewRefusalCategory(error);
      // The safety filter also declines ordinary code, so a declined pass
      // leaves its files to another model. A decline that came after the
      // pass flagged something gives them up: they must not read as clean.
      if (
        isReviewRefusal(error) &&
        candidateCount === 0 &&
        doubtful.size === 0
      ) {
        for (const file of files) session.coverageDeclined.add(file.filename);
        continue;
      }
      if (!isReviewGroupModelFailure(error)) throw error;
      for (const file of files) skipped.add(file.filename);
      continue;
    }
    for (const source of sources) {
      if (doubtful.has(source.path)) {
        skipped.add(source.path);
        continue;
      }
      reads.push(source);
      unavailablePaths.delete(source.path);
    }
  }
  return found;
}
