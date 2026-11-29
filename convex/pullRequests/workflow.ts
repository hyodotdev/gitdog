import { ChatBillingError } from "../_ai/chatBilling";
import { ReviewEvidenceError, reviewFailureCause } from "./errors";
import {
  CARRIED_CANDIDATES_CHARS,
  CONVERSATION_BYTES,
  DESCRIPTION_CHARS,
  FINAL_REQUEST_END_MS,
  FINAL_TIMEOUT_MS,
  MAX_EVIDENCE_CORRECTIONS,
  MAX_PATH_QUERY,
  MAX_SEARCH_FILES,
  MAX_SEARCH_PATTERN,
  MAX_TOOL_CALLS,
  MIN_SEARCH_PATTERN,
  REVIEW_OUTPUT_TOKENS,
  REVIEW_TURNS,
  SEARCH_PATHS_CHARS,
  SEARCH_PATHS_RESULTS,
  SUGGESTED_PATHS,
  TOOL_CALLS_PER_TURN,
} from "./limits";
import {
  validOpenRequests,
  OMITTED_SOURCE_MARKER,
  REVIEW_RESPONSE_FORMAT,
  safePath,
  validateFindings,
  type Finding,
} from "./review";
import {
  confidentCandidates,
  findingPath,
  parse,
  validateEach,
} from "./candidates";
import { coverUnread } from "./coverage";
import {
  addObservation,
  initialMessages,
  initialMetadata,
  needsSource,
  rebuildMessages,
  rebuildWithinBudget,
  requestBytes,
  showRead,
  showUninspected,
} from "./conversation";
import {
  knownPaths,
  missingPath,
  readCapReached,
  readOptionalContext,
} from "./sources";
import { preloadContext } from "./preload";
import { verify } from "./verification";
import { secondLooks } from "./secondLooks";
import {
  chat,
  createSession,
  proposed,
  recordOpenRequests,
  slowRequest,
  type ReviewArgs,
  type ReviewResult,
} from "./session";

export type { ReviewTraceEvent } from "./session";

export async function reviewWithContext(
  args: ReviewArgs,
): Promise<ReviewResult> {
  const session = createSession(args);
  const {
    reads,
    unavailablePaths,
    incompleteGuides,
    doubtfulPaths,
    groupPaths,
    excludedPaths,
    descriptionTruncated,
    reviewTools,
    findingsPrompt,
  } = session;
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
  const inspectedChange = () =>
    reads.some(
      (r) => r.ref === "head" && args.files.some((f) => f.filename === r.path),
    );
  const finalize = async (findings: Finding[]) => {
    if (!inspectedChange() && !(args.batchGroup && findings.length === 0))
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
  };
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
      return await finalize(beforeSourcePass.findings);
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
        if (
          tool.name === "read_file" &&
          typeof tool.input.path === "string" &&
          safePath(tool.input.path) &&
          (tool.input.ref === "head" || tool.input.ref === "base")
        ) {
          const { path, ref } = tool.input;
          if (!knownPaths(session, ref).has(path)) {
            addObservation(session, {
              tool: tool.name,
              ...missingPath(session, path, ref),
            });
            continue;
          }
          // A read past the cap is refused, not fatal: the review finishes
          // on the source it already has.
          if (readCapReached(session, path, ref)) {
            addObservation(session, {
              tool: tool.name,
              path,
              ref,
              status: "unavailable",
              warning:
                "The file-read budget is used up, so this source was not read. Do not infer its contents; finish with the source already shown.",
            });
            continue;
          }
          const source = await readOptionalContext(session, path, ref);
          const before = reads.find((r) => r.path === path && r.ref === ref);
          // Some models ask again for a file they were already shown in part,
          // hoping for the rest, and spend every turn doing so.
          if (source !== null && before?.content === source) {
            addObservation(session, {
              tool: tool.name,
              path,
              ref,
              status: "already shown in SOURCE blocks; nothing more to show",
              note: source.includes(OMITTED_SOURCE_MARKER)
                ? "This is all of this file that can be shown at head: lines far from the diff are blank after the omitted-lines marker. Do not request it again. Read the file at base for the code around the change, read other files, or answer from what is shown."
                : "This file is shown in full already. Do not request it again; read other files or answer.",
            });
            continue;
          }
          const shown = source !== null && showRead(session, path, ref, source);
          addObservation(session, {
            tool: tool.name,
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
        } else if (
          tool.name === "search_code" &&
          typeof tool.input.pattern === "string" &&
          tool.input.pattern.length >= MIN_SEARCH_PATTERN &&
          tool.input.pattern.length <= MAX_SEARCH_PATTERN &&
          Array.isArray(tool.input.paths) &&
          tool.input.paths.length <= MAX_SEARCH_FILES &&
          tool.input.paths.every((p) => typeof p === "string" && safePath(p)) &&
          (tool.input.ref === "head" || tool.input.ref === "base")
        ) {
          const matchedPaths: string[] = [];
          const missingPaths: string[] = [];
          const unavailable: string[] = [];
          const suggestions = new Set<string>();
          for (const path of tool.input.paths as string[]) {
            if (!knownPaths(session, tool.input.ref).has(path)) {
              missingPaths.push(path);
              for (const suggestion of missingPath(
                session,
                path,
                tool.input.ref,
              ).suggestedPaths)
                suggestions.add(suggestion);
              continue;
            }
            const source = readCapReached(session, path, tool.input.ref)
              ? null
              : await readOptionalContext(session, path, tool.input.ref);
            if (source === null) {
              unavailable.push(path);
              continue;
            }
            if (source.includes(tool.input.pattern)) {
              if (showRead(session, path, tool.input.ref, source))
                matchedPaths.push(path);
              else unavailable.push(path);
            }
          }
          addObservation(session, {
            tool: tool.name,
            pattern: tool.input.pattern,
            ref: tool.input.ref,
            matchedPaths,
            missingPaths,
            unavailablePaths: unavailable,
            suggestedPaths: [...suggestions].slice(0, SUGGESTED_PATHS),
            warning:
              "Only matching source in SOURCE blocks was inspected. Missing paths were not fetched; use search_paths for actual filenames. Do not infer unavailable contents.",
          });
        } else if (
          tool.name === "read_pr_description" &&
          descriptionTruncated &&
          Object.keys(tool.input).length === 0
        ) {
          session.description = args.body.slice(0, DESCRIPTION_CHARS);
          addObservation(session, {
            tool: tool.name,
            truncated: args.body.length > DESCRIPTION_CHARS,
          });
        } else if (
          tool.name === "search_paths" &&
          typeof tool.input.query === "string" &&
          tool.input.query.length <= MAX_PATH_QUERY
        ) {
          const requested = tool.input.query.trim().toLowerCase();
          const q = requested === "*" || requested === "." ? "" : requested;
          const paths = args.paths.filter((p) => p.toLowerCase().includes(q));
          const visible: string[] = [];
          for (const path of paths.slice(0, SEARCH_PATHS_RESULTS)) {
            if (JSON.stringify([...visible, path]).length > SEARCH_PATHS_CHARS)
              break;
            visible.push(path);
          }
          addObservation(session, {
            tool: tool.name,
            query: requested,
            paths: visible,
            truncated: visible.length < paths.length,
          });
        } else if (
          [
            "read_file",
            "search_code",
            "search_paths",
            "read_pr_description",
          ].includes(tool.name)
        ) {
          addObservation(session, {
            tool: tool.name,
            error:
              "Invalid tool arguments. Use safe repository paths and the exact tool schema. read_pr_description takes no arguments and requires a truncated description.",
          });
        } else throw new Error("Review requested an unsupported tool");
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
    return await finalize(findings);
  }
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
            findingsPrompt +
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
    return await finalize(validateFindings(synthesized, args.files, reads));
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
  return await finalize(kept);
}
