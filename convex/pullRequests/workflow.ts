import { ChatBillingError } from "../_ai/chatBilling";
import {
  confidentCandidates,
  findingPath,
  parse,
  validateEach,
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
import { coverUnread } from "./coverage";
import { ReviewEvidenceError, reviewFailureCause } from "./errors";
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
  REVIEW_RESPONSE_FORMAT,
  validOpenRequests,
  validateFindings,
  type Finding,
} from "./review";
import { secondLooks } from "./secondLooks";
import {
  chat,
  createSession,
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
    };
  session.messages = initialMessages(session, headContext);
  session.task = initialMetadata(session, headContext);
  const findings =
    (await mainReview(session)) ?? (await closingSynthesis(session));
  return await finalize(session, findings);
}

// The reviewer's turns: each one either calls tools or answers. Returns the
// answer's findings, or undefined when the turns or the tool calls ran out
// first.
async function mainReview(
  session: ReviewSession,
): Promise<Finding[] | undefined> {
  const { args, reads, unavailablePaths, groupPaths, reviewTools } = session;
  // The answer given before the one-time source pass, kept in case the
  // account cannot afford the larger request that pass makes.
  let beforeSourcePass: { readCount: number; findings: Finding[] } | undefined;
  let calls = 0;
  let evidenceCorrections = 0;
  for (let turn = 0; turn < REVIEW_TURNS; turn++) {
    await args.guard();
    if (turn > 0) {
      session.turnsLeft = REVIEW_TURNS - turn;
      rebuildWithinBudget(session);
    }
    if (JSON.stringify(session.messages).length > CONVERSATION_BYTES)
      throw new Error("Review conversation exceeds the context budget");
    let response: Awaited<ReturnType<typeof chat>>;
    try {
      response = await chat(session, session.messages, {
        maxTokens: REVIEW_OUTPUT_TOKENS,
        tools: reviewTools,
        billingLabel: `pr-review/${turn}`,
        responseFormat: REVIEW_RESPONSE_FORMAT,
      });
    } catch (error) {
      const cause = reviewFailureCause(error);
      if (
        !beforeSourcePass ||
        !(cause instanceof ChatBillingError) ||
        cause.reason !== "limit_reached"
      )
        throw error;
      // Finish on the earlier answer; the files the pass would have shown
      // are reported as not reviewed.
      session.accountLimited = true;
      reads.splice(beforeSourcePass.readCount);
      return beforeSourcePass.findings;
    }
    beforeSourcePass = undefined;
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
      throw new Error("Review did not finish completely");
    const answer = proposed(
      session,
      `main/${turn}`,
      await parse(session, response.content),
    );
    session.openRequests = validOpenRequests(answer, args.discussion ?? []);
    const value = confidentCandidates(
      answer,
      args.allowSuggestions,
      groupPaths,
    );
    let findings: Finding[];
    try {
      findings = validateFindings(value, args.files, reads);
    } catch (error) {
      if (
        !(error instanceof ReviewEvidenceError) ||
        evidenceCorrections >= MAX_EVIDENCE_CORRECTIONS ||
        !knownPaths(session, error.source.ref).has(error.source.path) ||
        unavailablePaths.has(error.source.path) ||
        JSON.stringify(value).length > CARRIED_CANDIDATES_CHARS
      )
        throw error;
      evidenceCorrections++;
      session.validationFeedback = {
        reason: error.message,
        requiredRead: error.source,
        previousCandidates: value,
        instruction:
          "These candidates are unverified data. Read the required source at the specified commit before returning findings. Reconsider all candidates against the inspected source. Do not infer contents or claim complete coverage.",
      };
      rebuildMessages(session);
      if (requestBytes(session) > CONVERSATION_BYTES) throw error;
      continue;
    }
    if (
      needsSource(session) &&
      !session.sourceRetried &&
      turn < REVIEW_TURNS - 1
    ) {
      session.sourceRetried = true;
      const carried =
        findings.length === 0 ||
        JSON.stringify(value).length > CARRIED_CANDIDATES_CHARS
          ? undefined
          : value;
      const readCount = reads.length;
      if (
        (findings.length === 0 || carried !== undefined) &&
        (await showUninspected(session, carried))
      ) {
        beforeSourcePass = { readCount, findings };
        continue;
      }
    }
    return findings;
  }
  return undefined;
}

// The request that answers once exploration is over, without tools and from
// the source read so far.
async function closingSynthesis(session: ReviewSession): Promise<Finding[]> {
  const { args, reads, doubtfulPaths, groupPaths, excludedPaths } = session;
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
            session.findingsPrompt +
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
    const cause = reviewFailureCause(error);
    if (
      !passShown ||
      !(cause instanceof ChatBillingError) ||
      cause.reason !== "limit_reached"
    )
      throw error;
    // Synthesize from the source read before the pass; the files it added
    // are reported as not reviewed.
    session.accountLimited = true;
    reads.splice(readsBeforePass);
    rebuildMessages(session);
    final = await synthesize();
  }
  if (final.finishReason !== "stop")
    throw new Error("Review final synthesis did not complete");
  const synthesized = confidentCandidates(
    recordOpenRequests(
      session,
      proposed(session, "final", await parse(session, final.content)),
    ),
    args.allowSuggestions,
    groupPaths,
  ) as { findings?: unknown };
  // An answer without a findings list fails with validateFindings' error.
  if (!Array.isArray(synthesized.findings))
    return validateFindings(synthesized, args.files, reads);
  // There is no turn left to correct evidence, so a finding whose quotes do
  // not match the source is dropped, and its file (every file, when it names
  // none) is reported as not fully reviewed, instead of failing a review that
  // has other findings.
  const { kept, rejected } = validateEach(
    synthesized.findings,
    args.files,
    reads,
  );
  for (const item of rejected) {
    const path = findingPath(item);
    const doubtful =
      path !== undefined && args.files.some((f) => f.filename === path)
        ? [path]
        : args.files.map((f) => f.filename);
    for (const file of doubtful) {
      doubtfulPaths.add(file);
      if (!excludedPaths.includes(file)) excludedPaths.push(file);
    }
  }
  return kept;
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
    incompleteGuides,
    doubtfulPaths,
    excludedPaths,
  } = session;
  const inspectedChange = reads.some(
    (r) => r.ref === "head" && args.files.some((f) => f.filename === r.path),
  );
  if (!inspectedChange && !(args.batchGroup && findings.length === 0))
    throw new Error("Reviewer did not inspect the changed implementation");
  if (
    args.allowSuggestions === false &&
    findings.some((f) => f.suggestion !== undefined)
  )
    throw new Error("Commit suggestions are disabled");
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
    // The most severe and certain findings come first, so a cap on what is
    // published keeps them.
    findings: [...verified, ...covered, ...looked].sort(
      (a, b) =>
        a.priority.localeCompare(b.priority) || b.confidence - a.confidence,
    ),
    reads: reads.filter(
      (r) => !(r.ref === "head" && doubtfulPaths.has(r.path)),
    ),
    excludedPaths: coverage,
  };
}
