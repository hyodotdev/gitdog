import { ChatBillingError } from "../_ai/chatBilling";
import {
  confidentCandidates,
  confidentItems,
  validateEach,
} from "./candidates";
import {
  isLifecycleChange,
  isReviewGroupModelFailure,
  reviewFailureCause,
} from "./errors";
import { REVIEW_OUTPUT_TOKENS } from "./limits";
import {
  REVIEW_RESPONSE_FORMAT,
  type Finding,
  type ReadEvidence,
} from "./review";
import {
  beforeOptionalCutoff,
  chat,
  lateRequest,
  type ReviewSession,
} from "./session";
import { verify } from "./verification";

// After the main review, focused second looks at the same source. Each one
// resends the main review's last request with only its closing state
// replaced, so the repository context and sources are read from the prompt
// cache and a look costs little more than its answer.
const SECOND_LOOKS = [
  {
    name: "removed-behavior",
    focus:
      "Removed behavior and cross-file contracts. For every line the diff deletes or replaces, name the guard, invariant, validation or error path it enforced and check that the new code re-establishes it. For each function, type, schema field, constant or message the diff changes, check its callers and callees in the shown source for a new precondition, a changed return shape or unit, a new exception, a removed field or an ordering dependency the change breaks.",
  },
  {
    name: "edge-cases",
    focus:
      "Edge cases and failure paths. For each changed line, find the input, state or timing that makes it wrong: missing, empty, zero or duplicate values, retries and idempotency, concurrent requests and races, partial failure, limits and truncation, and error handling that swallows or misreports a failure.",
  },
] as const;

// Runs SECOND_LOOKS over the source the main review was shown. Returns the
// verified findings that were not already known.
export async function secondLooks(
  session: ReviewSession,
  known: Finding[],
  sources: ReadEvidence[],
): Promise<Finding[]> {
  const { args, reviewTools } = session;
  const found: Finding[] = [];
  const last = session.messages[1]?.content;
  const state = Array.isArray(last) ? last.at(-1) : undefined;
  if (
    !args.secondLooks ||
    session.accountLimited ||
    args.batchGroup ||
    !Array.isArray(last) ||
    state?.type !== "text" ||
    state.cache ||
    // The cached layout ends with a state block after the sources.
    !last.slice(0, -1).some((part) => part.type === "text" && part.cache)
  )
    return found;
  let anchors: unknown;
  try {
    anchors = (JSON.parse(state.text) as Record<string, unknown>)
      .addedLineAnchors;
  } catch {
    return found;
  }
  const prefix = last.slice(0, -1);
  for (const look of SECOND_LOOKS) {
    if (!beforeOptionalCutoff(session)) break;
    await args.guard();
    const reported = [...known, ...found].map((f) => ({
      path: f.path,
      line: f.line,
      title: f.title,
    }));
    try {
      const response = await chat(
        session,
        [
          session.messages[0],
          {
            role: "user",
            content: [
              ...prefix,
              {
                type: "text",
                text: JSON.stringify({
                  addedLineAnchors: anchors,
                  secondLook: {
                    focus: look.focus,
                    alreadyReported: reported,
                    instruction:
                      "The review above is done, and first reviews of a change usually miss real defects. Look again at the same source with only this focus: go through every changed hunk one by one and apply the focus to it. Report each defect not already reported that the shown source supports, with the usual evidence and confidence rules; a separate verification checks every finding. Answer from the source shown; do not call tools. Return an empty findings array only when no hunk has such a defect.",
                  },
                }),
              },
            ],
          },
        ],
        {
          maxTokens: REVIEW_OUTPUT_TOKENS,
          tools: reviewTools,
          billingLabel: `pr-review/look/${look.name}`,
          ...lateRequest(session),
          responseFormat: REVIEW_RESPONSE_FORMAT,
        },
      );
      // A look that wants more source has nothing to add from this one.
      if (response.finishReason !== "stop") continue;
      const items = confidentItems(
        session,
        `look/${look.name}`,
        response.content,
      );
      if (items === null) continue;
      const value = confidentCandidates(
        { findings: items },
        // A look's suggestion could overlap one already reported, which
        // publication refuses, so looks report findings only.
        false,
        new Set(args.files.map((f) => f.filename)),
      ) as { findings: unknown[] };
      // A look may repeat what the review already found.
      const candidates = validateEach(
        value.findings,
        args.files,
        sources,
      ).kept.filter(
        (c) =>
          !reported.some(
            (r) =>
              r.path === c.path && (r.line === c.line || r.title === c.title),
          ),
      );
      if (candidates.length === 0 || !beforeOptionalCutoff(session)) continue;
      found.push(
        ...(await verify(
          session,
          candidates,
          args.files,
          sources,
          `pr-review/look/${look.name}/critique`,
        )),
      );
    } catch (error) {
      if (isLifecycleChange(error)) throw error;
      const cause = reviewFailureCause(error);
      if (cause instanceof ChatBillingError)
        session.accountLimited ||= cause.reason === "limit_reached";
      // A second look is optional: an answer that cannot be used skips it,
      // and any other failure ends the looks with what the review has.
      if (isReviewGroupModelFailure(error)) continue;
      break;
    }
  }
  return found;
}
