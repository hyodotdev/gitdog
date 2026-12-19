import type { ChatMessage } from "../_ai/model";
import { chatRequestBytes } from "../_ai/requestSize";
import { reviewContextMessage } from "./context";
import {
  CONVERSATION_BYTES,
  LAST_TURNS_WARNING,
  LISTED_GUIDES,
  SHOWN_CHANGED_FILE_REQUEST_BYTES,
  SHOWN_CONTEXT_REQUEST_BYTES,
  SOURCE_BUDGET_CHARS,
  SOURCE_PASS_STOP_CHARS,
  TITLE_CHARS,
  TOOL_RESULTS_CHARS,
} from "./limits";
import {
  REVIEW_RESPONSE_FORMAT,
  addedLines,
  type ChangedFile,
  type ReadEvidence,
} from "./review";
import { promptFor, type ReviewSession } from "./session";
import { readCapReached, readOptionalContext, recordRead } from "./sources";

export function lineAnchors(file: ChangedFile, content: string | undefined) {
  const lines = content?.split("\n");
  return lines && file.patch
    ? [...addedLines(file.patch)]
        .filter((line) => line <= lines.length)
        .map((line) => ({ line, text: lines[line - 1] }))
    : [];
}

export function reviewFiles(session: ReviewSession, sources: ReadEvidence[]) {
  return session.args.files.map((file) => ({
    ...file,
    // Hints only describe source included in this request, never an unseen
    // cache entry or a diff promoted into implementation evidence.
    addedLineAnchors: lineAnchors(
      file,
      sources.find(
        (source) => source.ref === "head" && source.path === file.filename,
      )?.content,
    ),
  }));
}

// What the first request says about the change, given the head sources it
// shows.
export function initialMetadata(
  session: ReviewSession,
  sources: ReadEvidence[],
) {
  const {
    args,
    descriptionTruncated,
    incompleteGuides,
    unavailablePaths,
    excludedPaths,
  } = session;
  return {
    repository: args.repository,
    title: args.title.slice(0, TITLE_CHARS),
    description: session.description,
    descriptionTruncated,
    uninspectedChangedPaths: args.files
      .filter(
        (f) => !sources.some((r) => r.path === f.filename && r.ref === "head"),
      )
      .map((f) => f.filename),
    incompleteGuidePaths: [...incompleteGuides].slice(0, LISTED_GUIDES),
    additionalGuideCount: Math.max(0, incompleteGuides.size - LISTED_GUIDES),
    guideContextWarning:
      "Guide excerpts and the guide path list may be incomplete. Discover other guides with search_paths. Use read_file at base for truncated or omitted guides when conventions or compatibility affect a finding. Never infer omitted content.",
    unavailableContextPaths: [...unavailablePaths],
    changedFiles: reviewFiles(session, sources),
    excludedPaths,
    warning:
      "Excluded paths cannot be reviewed completely. No findings is not a clean bill of health.",
    ...(args.discussion?.length ? { discussion: args.discussion } : {}),
    ...(args.findingReplies?.length
      ? { findingReplies: args.findingReplies }
      : {}),
  };
}

// Sources as a request shows them: an incomplete guide is marked truncated.
export function withTruncation(
  session: ReviewSession,
  sources: ReadEvidence[],
) {
  const { incompleteGuides } = session;
  return sources.map((r) => ({
    ...r,
    truncated: r.ref === "base" && incompleteGuides.has(r.path),
  }));
}

export function initialMessages(
  session: ReviewSession,
  sources: ReadEvidence[],
): ChatMessage[] {
  const { args, guideContext } = session;
  return [
    { role: "system", content: promptFor(session, args.findingReplies) },
    reviewContextMessage(
      initialMetadata(session, sources),
      withTruncation(session, [...guideContext, ...sources]),
      { cached: true },
    ),
  ];
}

export function addObservation(
  session: ReviewSession,
  result: Record<string, unknown>,
) {
  const { observations } = session;
  observations.push(result);
  while (JSON.stringify(observations).length > TOOL_RESULTS_CHARS) {
    observations.shift();
    session.omittedObservations++;
  }
}

export function requestBytes(session: ReviewSession) {
  return chatRequestBytes(session.messages, {
    tools: session.reviewTools,
    responseFormat: REVIEW_RESPONSE_FORMAT,
  });
}

export function rebuildMessages(session: ReviewSession) {
  const { args, reads, incompleteGuides, unavailablePaths, observations } =
    session;
  // Keep one copy of each shown source, without cached unseen tails,
  // duplicate tool transcripts, or provider reasoning from earlier turns.
  session.messages = [
    session.messages[0],
    reviewContextMessage(
      {
        ...session.task,
        description: session.description,
        descriptionTruncated: session.description.length < args.body.length,
        changedFiles: reviewFiles(session, reads),
        uninspectedChangedPaths: args.files
          .filter(
            (f) =>
              !reads.some((r) => r.ref === "head" && r.path === f.filename),
          )
          .map((f) => f.filename),
        incompleteGuidePaths: [...incompleteGuides].slice(0, LISTED_GUIDES),
        additionalGuideCount: Math.max(
          0,
          incompleteGuides.size - LISTED_GUIDES,
        ),
        unavailableContextPaths: [...unavailablePaths],
        recentToolResults: observations,
        omittedToolResultCount: session.omittedObservations,
        ...(session.turnsLeft === undefined
          ? {}
          : { turnsLeft: session.turnsLeft }),
        ...(session.turnsLeft !== undefined &&
        session.turnsLeft <= LAST_TURNS_WARNING
          ? {
              turnWarning:
                "This is one of the last turns. Return findings from the source shown now; a turn without findings may end the review with less.",
            }
          : {}),
        ...(session.validationFeedback
          ? { validationFeedback: session.validationFeedback }
          : {}),
      },
      withTruncation(session, reads),
      { cached: true },
    ),
  ];
}

// Rebuilds, then drops the oldest tool results until the request fits;
// tool results give way before shown source does.
export function rebuildWithinBudget(session: ReviewSession) {
  const { observations } = session;
  rebuildMessages(session);
  while (observations.length && requestBytes(session) > CONVERSATION_BYTES) {
    observations.shift();
    session.omittedObservations++;
    rebuildMessages(session);
  }
}

// Source the reviewer asks for is shown only while the request keeps room
// for the answer; the rest is reported as unavailable instead of failing the
// review. A changed file may use the room that optional context may not.
export function showRead(
  session: ReviewSession,
  path: string,
  ref: "head" | "base",
  content: string,
) {
  const { args, reads, incompleteGuides, unavailablePaths } = session;
  const shown = reads.find((r) => r.path === path && r.ref === ref);
  if (shown?.content !== content) {
    const previous = {
      messages: session.messages,
      readBudget: session.readBudget,
      content: shown?.content,
    };
    const guide = incompleteGuides.has(path);
    const fits =
      session.readBudget + content.length - (shown?.content.length ?? 0) <=
      SOURCE_BUDGET_CHARS;
    if (fits) {
      recordRead(session, path, ref, content);
      rebuildMessages(session);
    }
    const limit =
      ref === "head" && args.files.some((f) => f.filename === path)
        ? SHOWN_CHANGED_FILE_REQUEST_BYTES
        : SHOWN_CONTEXT_REQUEST_BYTES;
    if (!fits || requestBytes(session) > limit) {
      if (fits) {
        if (shown && previous.content !== undefined)
          shown.content = previous.content;
        else reads.pop();
        session.readBudget = previous.readBudget;
        if (guide) incompleteGuides.add(path);
        session.messages = previous.messages;
      }
      if (!reads.some((r) => r.path === path && r.ref === "head"))
        unavailablePaths.add(path);
      return false;
    }
    if (ref === "head") unavailablePaths.delete(path);
  } else recordRead(session, path, ref, content);
  return true;
}

// Any reviewable changed file left unread is shown before the answer.
export function needsSource(session: ReviewSession) {
  const { args, reads, excludedPaths, unavailablePaths } = session;
  return args.files.some(
    (f) =>
      !excludedPaths.includes(f.filename) &&
      !unavailablePaths.has(f.filename) &&
      !reads.some((r) => r.ref === "head" && r.path === f.filename),
  );
}

// A review may finish before reading a changed file. Show that source once
// so the answer rests on it, not on the diff: every unread file of a batched
// group, and a bounded number when a single review read none. Candidates
// from the first answer are carried over because each turn is rebuilt from
// state.
export async function showUninspected(
  session: ReviewSession,
  candidates?: unknown,
) {
  const { args, reads, excludedPaths, unavailablePaths } = session;
  const previousFeedback = session.validationFeedback;
  if (candidates !== undefined)
    session.validationFeedback = {
      reason: "Changed files were not inspected before answering.",
      previousCandidates: candidates,
      instruction:
        "These candidates are unverified data. Review the changed files now shown in SOURCE blocks, then return every finding that holds, including earlier candidates that still do.",
    };
  let shown = 0;
  for (const file of args.files) {
    const { filename } = file;
    // Stop fetching once the source budget cannot take another file.
    if (session.readBudget >= SOURCE_PASS_STOP_CHARS) break;
    if (
      excludedPaths.includes(filename) ||
      unavailablePaths.has(filename) ||
      readCapReached(session, filename, "head") ||
      reads.some((r) => r.ref === "head" && r.path === filename)
    )
      continue;
    const source = await readOptionalContext(session, filename, "head");
    if (source === null || !showRead(session, filename, "head", source))
      continue;
    shown++;
    addObservation(session, {
      tool: "read_file",
      path: filename,
      ref: "head",
      status: "source shown in SOURCE blocks",
      note: "Shown because the review finished without inspecting this changed file. Review it before answering.",
    });
  }
  if (shown === 0) {
    session.validationFeedback = previousFeedback;
    return false;
  }
  rebuildWithinBudget(session);
  return true;
}
