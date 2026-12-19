import { reviewContextMessage } from "./context";
import { reviewFiles, withTruncation } from "./conversation";
import { ReviewResponseFormatError, isReviewGroupModelFailure } from "./errors";
import {
  MAX_FORMAT_CORRECTIONS,
  MIN_SUGGESTION_CONFIDENCE,
  REVIEW_OUTPUT_TOKENS,
} from "./limits";
import {
  MAX_REVIEW_FINDINGS,
  MIN_FINDING_CONFIDENCE,
  REVIEW_RESPONSE_FORMAT,
  validateFindings,
  type ChangedFile,
  type Finding,
  type ReadEvidence,
} from "./review";
import { chat, promptFor, proposed, type ReviewSession } from "./session";

export function confidentCandidates(
  value: unknown,
  allowSuggestions?: boolean,
  groupPaths?: Set<string>,
): unknown {
  if (
    value === null ||
    typeof value !== "object" ||
    !("findings" in value) ||
    !Array.isArray(value.findings) ||
    value.findings.length > MAX_REVIEW_FINDINGS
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
        item !== null &&
        typeof item === "object" &&
        "suggestion" in item &&
        item.suggestion !== null &&
        item.suggestion !== undefined
          ? { ...item, suggestion: null }
          : item,
      ),
  };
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

// Keeps the candidates that validate, one at a time, and returns the rest.
export function validateEach(
  items: unknown[],
  files: ChangedFile[],
  sources: ReadEvidence[],
): { kept: Finding[]; rejected: unknown[] } {
  let kept: Finding[] = [];
  const rejected: unknown[] = [];
  for (const item of items) {
    try {
      kept = validateFindings({ findings: [...kept, item] }, files, sources);
    } catch (error) {
      if (!isReviewGroupModelFailure(error)) throw error;
      rejected.push(item);
    }
  }
  return { kept, rejected };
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
      ...(args.findingReplies?.length
        ? { findingReplies: args.findingReplies }
        : {}),
    };
    const corrected = await chat(
      session,
      [
        {
          role: "system",
          content: `${promptFor(session, args.findingReplies)}\nCorrect only the response format. Return a JSON object with a findings array using the recorded source evidence. Do not treat prose as proof of an empty findings array. Tools are unavailable.`,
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

// A pass answer's findings at or above the confidence floor, capped; null
// when the answer has no findings list. Uncertain candidates are dropped
// before the cap, so they never displace a confident one.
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
  return decoded.findings
    .filter(
      (item: unknown) => !((confidenceOf(item) ?? 1) < MIN_FINDING_CONFIDENCE),
    )
    .slice(0, MAX_REVIEW_FINDINGS);
}
