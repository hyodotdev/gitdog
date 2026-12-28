import {
  confidentCandidates,
  findingPath,
  parse,
  traceRejected,
  validateAnswer,
  type RejectedCandidate,
} from "./candidates";
import {
  addObservation,
  initialMessages,
  initialMetadata,
  needsSource,
  rebuildMessages,
  rebuildWithinBudget,
  requestBytes,
  showUninspected,
} from "./conversation";
import { coverUnread, declinedFiles, leftoverFiles } from "./coverage";
import {
  ReviewEvidenceError,
  UninspectedReviewError,
  type ModelFailure,
} from "./errors";
import {
  CARRIED_CANDIDATES_CHARS,
  CONVERSATION_BYTES,
  FINAL_REQUEST_END_MS,
  FINAL_TIMEOUT_MS,
  MAX_EVIDENCE_CORRECTIONS,
  MAX_TOOL_CALLS,
  REVIEW_OUTPUT_TOKENS,
  REVIEW_TURNS,
  TOOL_CALLS_PER_TURN,
} from "./limits";
import { preloadContext } from "./preload";
import {
  byPriority,
  hasReviewablePatch,
  REVIEW_RESPONSE_FORMAT,
  type Finding,
} from "./review";
import { secondLooks } from "./secondLooks";
import {
  accountLimitReached,
  chat,
  createSession,
  promptFor,
  proposed,
  recordOpenRequests,
  slowRequest,
  type ReviewArgs,
  type ReviewResult,
  type ReviewSession,
} from "./session";
import { knownPaths } from "./sources";
import { runTool } from "./tools";
import { verify } from "./verification";

export type { ReviewTraceEvent } from "./session";

// Reviews a pull request, or one group of a batched review. The steps share
// one session (session.ts):
// 1. preload.ts reads the guides and the changed source the first request
//    shows.
// 2. The main review explores with the tools (tools.ts) and answers within
//    its turns; when they run out, a closing request answers without tools.
// 3. finalize verifies that answer (verification.ts), reviews the changed
//    files it never read (coverage.ts) and takes second looks
//    (secondLooks.ts).
export async function reviewWithContext(
  args: ReviewArgs,
): Promise<ReviewResult> {
  const session = createSession(args);
  const { reads, unavailablePaths, incompleteGuides, excludedPaths } = session;
  const headContext = await preloadContext(session);
  // Failed reads do not count toward the preload cap, so every file of a batch
  // group has been tried here; one that cannot be read needs no model call.
  if (
    args.batchGroup &&
    args.files.every(
      (f) =>
        excludedPaths.includes(f.filename) || unavailablePaths.has(f.filename),
    )
  )
    return {
      findings: [],
      reads,
      openRequests: [],
      excludedPaths: [
        ...new Set([
          ...args.files.map((f) => f.filename),
          ...unavailablePaths,
          ...incompleteGuides,
        ]),
      ],
      unreadablePaths: [...session.unreadablePaths],
      leftoverPaths: [],
      declinedPaths: [],
    };
  session.messages = initialMessages(session, headContext);
  session.task = initialMetadata(session, headContext);
  return await finalize(session, await mainReview(session));
}

// The reviewer's turns: each one either calls tools or answers. Returns the
// answer's findings, from a closing request when the turns or the tool calls
// ran out first.
async function mainReview(session: ReviewSession): Promise<Finding[]> {
  const { args, reads, groupPaths, reviewTools } = session;
  // An answer sent back for more source, kept in case the account cannot
  // afford the requests until the next one.
  let earlierAnswer:
    | { readCount: number; answer: ReturnType<typeof validateAnswer> }
    | undefined;
  const endWithEarlierAnswer = (error: unknown): Finding[] => {
    if (!earlierAnswer || !accountLimitReached(error)) throw error;
    // Files shown since then are reported as not reviewed.
    session.accountLimited = true;
    reads.splice(earlierAnswer.readCount);
    return keepValid(session, earlierAnswer.answer, error);
  };
  let calls = 0;
  let evidenceCorrections = 0;
  for (let turn = 0; turn < REVIEW_TURNS; turn++) {
    await args.guard();
    if (turn > 0) {
      session.turnsLeft = REVIEW_TURNS - turn;
      rebuildWithinBudget(session);
    }
    let response: Awaited<ReturnType<typeof chat>>;
    try {
      response = await chat(session, session.messages, {
        maxTokens: REVIEW_OUTPUT_TOKENS,
        tools: reviewTools,
        billingLabel: `pr-review/${turn}`,
        responseFormat: REVIEW_RESPONSE_FORMAT,
      });
    } catch (error) {
      return endWithEarlierAnswer(error);
    }
    if (response.finishReason === "tool_use" && response.toolUse?.length) {
      // Calls past the budget are refused, not fatal: the review answers
      // from the source it already has.
      const allowed = response.toolUse.slice(
        0,
        Math.min(TOOL_CALLS_PER_TURN, MAX_TOOL_CALLS - calls),
      );
      if (allowed.length === 0) break;
      const refused = response.toolUse.length - allowed.length;
      if (refused > 0)
        addObservation(session, {
          error: `${refused} tool calls were not run. Use at most ${TOOL_CALLS_PER_TURN} tool calls per turn; ${MAX_TOOL_CALLS - calls - allowed.length} remain for this review.`,
        });
      for (const tool of allowed) {
        calls++;
        await runTool(session, tool);
      }
      rebuildWithinBudget(session);
      continue;
    }
    if (response.finishReason !== "stop")
      throw new Error(
        "Review did not finish completely" satisfies ModelFailure,
      );
    const answer = recordOpenRequests(
      session,
      proposed(session, `main/${turn}`, await parse(session, response.content)),
    );
    const value = confidentCandidates(
      answer,
      args.allowSuggestions,
      groupPaths,
    );
    const validated = validateAnswer(value, args.files, reads);
    earlierAnswer = { readCount: reads.length, answer: validated };
    if (
      evidenceCorrections < MAX_EVIDENCE_CORRECTIONS &&
      requestMissingSource(session, value, validated.rejected)
    ) {
      evidenceCorrections++;
      continue;
    }
    if (
      needsSource(session) &&
      !session.sourceRetried &&
      turn < REVIEW_TURNS - 1
    ) {
      session.sourceRetried = true;
      // Rejected findings are carried too, or the next answer could look
      // clean without them.
      const proposedNothing =
        validated.kept.length === 0 && validated.rejected.length === 0;
      const fits = JSON.stringify(value).length <= CARRIED_CANDIDATES_CHARS;
      if (
        (proposedNothing || fits) &&
        (await showUninspected(session, proposedNothing ? undefined : value))
      )
        continue;
    }
    return keepValid(session, validated);
  }
  try {
    return await closingSynthesis(session);
  } catch (error) {
    return endWithEarlierAnswer(error);
  }
}

// Asks for the answer again when a finding cites a file nobody has read yet:
// the next turn reads it first. Returns whether that turn is worth taking.
function requestMissingSource(
  session: ReviewSession,
  value: unknown,
  rejected: RejectedCandidate[],
): boolean {
  const missing = rejected
    .map(({ error }) => error)
    .find((error) => error instanceof ReviewEvidenceError);
  if (
    !missing ||
    !knownPaths(session, missing.source.ref).has(missing.source.path) ||
    session.unavailablePaths.has(missing.source.path) ||
    JSON.stringify(value).length > CARRIED_CANDIDATES_CHARS
  )
    return false;
  session.validationFeedback = {
    reason: missing.message,
    requiredRead: missing.source,
    previousCandidates: value,
    instruction:
      "These candidates are unverified data. Read the required source at the specified commit before returning findings. Reconsider all candidates against the inspected source. Do not infer contents or claim complete coverage.",
  };
  rebuildMessages(session);
  if (requestBytes(session) <= CONVERSATION_BYTES) return true;
  session.validationFeedback = undefined;
  rebuildMessages(session);
  return false;
}

// Ends the review with the findings that validated. One that did not, such as
// a finding whose quotes do not match the source, is dropped, and its file
// (every file, when it names none) is reported as not fully reviewed. The
// review fails only when that leaves no finding and no reviewed file, for the
// reason that ended it early if there is one.
function keepValid(
  session: ReviewSession,
  { kept, rejected }: ReturnType<typeof validateAnswer>,
  endedBy?: unknown,
): Finding[] {
  traceRejected(session, "main", rejected);
  const files = session.args.files.map((f) => f.filename);
  const doubtful = new Set(
    rejected.flatMap(({ item }) => {
      const path = findingPath(item);
      return path !== undefined && files.includes(path) ? [path] : files;
    }),
  );
  if (kept.length === 0 && doubtful.size === files.length && rejected.length)
    throw endedBy ?? rejected[0].error;
  for (const file of doubtful) {
    session.doubtfulPaths.add(file);
    if (!session.excludedPaths.includes(file)) session.excludedPaths.push(file);
  }
  return kept;
}

// The request that answers once exploration is over, without tools and from
// the source read so far.
async function closingSynthesis(session: ReviewSession): Promise<Finding[]> {
  const { args, reads, groupPaths } = session;
  await args.guard();
  const readsBeforePass = reads.length;
  const passShown =
    needsSource(session) && !session.sourceRetried
      ? await showUninspected(session)
      : false;
  // Exploration is over, so the turn countdown no longer applies.
  session.turnsLeft = undefined;
  rebuildMessages(session);
  const synthesize = () =>
    chat(
      session,
      [
        {
          role: "system",
          content:
            promptFor(session, session.args) +
            "\nExploration is complete. Tools are unavailable. Return JSON using only the inspected source blocks below. Omit findings that still need context. Do not claim full coverage.",
        },
        session.messages[1],
      ],
      {
        maxTokens: REVIEW_OUTPUT_TOKENS,
        billingLabel: "pr-review/final",
        responseFormat: REVIEW_RESPONSE_FORMAT,
        ...slowRequest(session, FINAL_REQUEST_END_MS, FINAL_TIMEOUT_MS),
      },
    );
  let final: Awaited<ReturnType<typeof chat>>;
  try {
    final = await synthesize();
  } catch (error) {
    if (!passShown || !accountLimitReached(error)) throw error;
    // Synthesize from the source read before the pass; the files it added
    // are reported as not reviewed.
    session.accountLimited = true;
    reads.splice(readsBeforePass);
    rebuildMessages(session);
    final = await synthesize();
  }
  if (final.finishReason !== "stop")
    throw new Error(
      "Review final synthesis did not complete" satisfies ModelFailure,
    );
  const synthesized = confidentCandidates(
    recordOpenRequests(
      session,
      proposed(session, "final", await parse(session, final.content)),
    ),
    args.allowSuggestions,
    groupPaths,
  );
  return keepValid(session, validateAnswer(synthesized, args.files, reads));
}

// Verifies the main review's findings, then adds what the passes after it
// find, and reports what the review could not cover.
async function finalize(
  session: ReviewSession,
  findings: Finding[],
): Promise<ReviewResult> {
  const {
    args,
    reads,
    unavailablePaths,
    unreadablePaths,
    incompleteGuides,
    doubtfulPaths,
    excludedPaths,
  } = session;
  const inspectedChange = reads.some(
    (r) => r.ref === "head" && args.files.some((f) => f.filename === r.path),
  );
  if (!inspectedChange && !(args.batchGroup && findings.length === 0))
    throw new UninspectedReviewError(
      args.files.every(
        (f) => !hasReviewablePatch(f) || unreadablePaths.has(f.filename),
      ),
    );
  if (
    args.allowSuggestions === false &&
    findings.some((f) => f.suggestion !== undefined)
  )
    throw new Error("Commit suggestions are disabled" satisfies ModelFailure);
  const verified = await verify(
    session,
    findings,
    args.files,
    reads,
    "pr-review/critique",
  );
  // Second looks read the source the main review was shown, captured
  // before coverage passes add their own.
  const mainReads = [...reads];
  const covered = await coverUnread(session);
  const looked = await secondLooks(
    session,
    [...verified, ...covered],
    mainReads,
  );
  const uncovered = args.files
    .filter(
      (f) => !reads.some((r) => r.path === f.filename && r.ref === "head"),
    )
    .map((f) => f.filename);
  const coverage = [
    ...new Set([
      ...excludedPaths,
      ...uncovered,
      ...unavailablePaths,
      ...incompleteGuides,
    ]),
  ];
  return {
    openRequests: session.openRequests,
    findings: [...verified, ...covered, ...looked].sort(byPriority),
    reads: reads.filter(
      (r) => !(r.ref === "head" && doubtfulPaths.has(r.path)),
    ),
    excludedPaths: coverage,
    unreadablePaths: [...unreadablePaths],
    leftoverPaths: leftoverFiles(session),
    declinedPaths: declinedFiles(session),
    ...(session.coverageRefusal
      ? { refusalCategory: session.coverageRefusal }
      : {}),
  };
}
