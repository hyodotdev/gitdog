import { reviewContextMessage } from "./context";
import { reviewFiles, withTruncation } from "./conversation";
import { ReviewResponseFormatError, isReviewGroupModelFailure } from "./errors";
import {
  MAX_FORMAT_CORRECTIONS,
  MIN_SUGGESTION_CONFIDENCE,
  REVIEW_OUTPUT_TOKENS,
} from "./limits";
import {
  MIN_FINDING_CONFIDENCE,
  REVIEW_RESPONSE_FORMAT,
  validateFindings,
  type ChangedFile,
  type Finding,
  type ReadEvidence,
} from "./review";
import {
  chat,
  decisionContext,
  promptFor,
  proposed,
  type ReviewSession,
} from "./session";

export function confidentCandidates(
  value: unknown,
  allowSuggestions?: boolean,
  groupPaths?: Set<string>,
): unknown {
  if (
    value === null ||
    typeof value !== "object" ||
    !("findings" in value) ||
    !Array.isArray(value.findings)
  )
    return value;
  return {
    ...value,
    // Discard uncertain candidates, and suggestions that are uncertain or
    // disabled for the repository, without repairing their confidence or
    // relaxing any source, quote, anchor or suggestion validation. An optional
    // suggestion alone must not fail the whole review.
    findings: value.findings
      .filter(
        (item: unknown) =>
          !((confidenceOf(item) ?? 1) < MIN_FINDING_CONFIDENCE),
      )
      // A batched group reports only its own files; another group reviews
      // the rest, so a finding elsewhere is dropped instead of failing all.
      .filter(
        (item: unknown) =>
          !groupPaths ||
          item === null ||
          typeof item !== "object" ||
          !("path" in item) ||
          typeof item.path !== "string" ||
          groupPaths.has(item.path),
      )
      .map((item: unknown) =>
        (allowSuggestions === false ||
          (confidenceOf(item) ?? 1) < MIN_SUGGESTION_CONFIDENCE) &&
        hasSuggestion(item)
          ? { ...item, suggestion: null }
          : item,
      ),
  };
}

function hasSuggestion(item: unknown): item is { suggestion: unknown } {
  return (
    item !== null &&
    typeof item === "object" &&
    "suggestion" in item &&
    item.suggestion !== null &&
    item.suggestion !== undefined
  );
}

// Invalid confidence is left for validation to reject.
function confidenceOf(item: unknown): number | undefined {
  return item !== null &&
    typeof item === "object" &&
    "confidence" in item &&
    typeof item.confidence === "number" &&
    Number.isFinite(item.confidence) &&
    item.confidence >= 0
    ? item.confidence
    : undefined;
}

// The path a finding item names, if any.
export function findingPath(item: unknown): string | undefined {
  return item !== null &&
    typeof item === "object" &&
    "path" in item &&
    typeof item.path === "string"
    ? item.path
    : undefined;
}

export type RejectedCandidate = { item: unknown; error: unknown };

// The most severe and certain candidates first. An invalid priority goes last
// and is left for validation to reject.
function bySeverity(a: unknown, b: unknown): number {
  const rank = (item: unknown) =>
    item !== null &&
    typeof item === "object" &&
    "priority" in item &&
    item.priority === "P1"
      ? 0
      : 1;
  return rank(a) - rank(b) || (confidenceOf(b) ?? 0) - (confidenceOf(a) ?? 0);
}

// Keeps the candidates that validate, one at a time, and returns the rest with
// the reason. An answer longer than was asked for keeps its most severe ones.
// A finding whose suggestion alone is unusable is kept without it.
export function validateEach(
  items: unknown[],
  files: ChangedFile[],
  sources: ReadEvidence[],
): { kept: Finding[]; rejected: RejectedCandidate[] } {
  let kept: Finding[] = [];
  const rejected: RejectedCandidate[] = [];
  const keep = (item: unknown) => {
    kept = validateFindings({ findings: [...kept, item] }, files, sources);
  };
  for (const item of [...items].sort(bySeverity)) {
    try {
      try {
        keep(item);
      } catch (error) {
        if (!hasSuggestion(item)) throw error;
        keep({ ...item, suggestion: null });
      }
    } catch (error) {
      if (!isReviewGroupModelFailure(error)) throw error;
      rejected.push({ item, error });
    }
  }
  return { kept, rejected };
}

// Reports why candidates were dropped before verification. The reasons are
// fixed messages and never quote source.
export function traceRejected(
  session: ReviewSession,
  step: string,
  rejected: RejectedCandidate[],
): void {
  if (rejected.length === 0) return;
  const reasons = new Set(
    rejected.map(({ error }) =>
      error instanceof Error ? error.message : "Unknown reason",
    ),
  );
  session.args.trace?.({
    stage: "failed",
    step: `${step} rejected ${rejected.length}: ${[...reasons].join("; ")}`,
  });
}

// Validates an answer's findings as validateEach does. An answer without a
// findings list fails with validateFindings' error.
export function validateAnswer(
  value: unknown,
  files: ChangedFile[],
  sources: ReadEvidence[],
): ReturnType<typeof validateEach> {
  if (
    value === null ||
    typeof value !== "object" ||
    !("findings" in value) ||
    !Array.isArray(value.findings)
  )
    return { kept: validateFindings(value, files, sources), rejected: [] };
  return validateEach(value.findings, files, sources);
}

export function decode(text: string): unknown {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text.trim());
  try {
    return JSON.parse(fenced ? fenced[1] : text);
  } catch {
    throw new ReviewResponseFormatError();
  }
}

// Decodes an answer. One answer in the wrong format is corrected by a
// request of its own, when the review has read changed source to answer from.
export async function parse(
  session: ReviewSession,
  content: string,
): Promise<unknown> {
  const { args, reads } = session;
  try {
    return decode(content);
  } catch (error) {
    if (!(error instanceof ReviewResponseFormatError)) throw error;
    if (
      session.formatCorrections >= MAX_FORMAT_CORRECTIONS ||
      !reads.some(
        (r) =>
          r.ref === "head" && args.files.some((f) => f.filename === r.path),
      )
    )
      throw error;
    session.formatCorrections++;
    await args.guard();
    const correctionContext = {
      previousResponse: content,
      changedFiles: reviewFiles(session, reads),
      ...decisionContext(args),
    };
    const corrected = await chat(
      session,
      [
        {
          role: "system",
          content: `${promptFor(session, args)}\nCorrect only the response format. Return a JSON object with a findings array using the recorded source evidence. Do not treat prose as proof of an empty findings array. Tools are unavailable.`,
        },
        reviewContextMessage(correctionContext, withTruncation(session, reads)),
      ],
      {
        maxTokens: REVIEW_OUTPUT_TOKENS,
        billingLabel: "pr-review/format",
        responseFormat: REVIEW_RESPONSE_FORMAT,
      },
    );
    if (corrected.finishReason !== "stop")
      throw new ReviewResponseFormatError();
    return decode(corrected.content);
  }
}

// A pass answer's findings at or above the confidence floor; null when the
// answer has no findings list.
export function confidentItems(
  session: ReviewSession,
  step: string,
  content: string,
): unknown[] | null {
  const decoded = proposed(session, step, decode(content));
  if (
    decoded === null ||
    typeof decoded !== "object" ||
    !("findings" in decoded) ||
    !Array.isArray(decoded.findings)
  )
    return null;
  return decoded.findings.filter(
    (item: unknown) => !((confidenceOf(item) ?? 1) < MIN_FINDING_CONFIDENCE),
  );
}
