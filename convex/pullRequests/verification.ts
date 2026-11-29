import { decode } from "./candidates";
import { reviewContextMessage } from "./context";
import { withTruncation } from "./conversation";
import { isLifecycleChange, type ModelFailure } from "./errors";
import {
  MAX_REFUTATION_QUOTE,
  MIN_REFUTATION_QUOTE,
  REVIEW_OUTPUT_TOKENS,
} from "./limits";
import {
  REVIEW_PROMPT,
  validateFindings,
  type ChangedFile,
  type Finding,
  type ReadEvidence,
} from "./review";
import {
  beforeOptionalCutoff,
  chat,
  lateRequest,
  type ReviewSession,
} from "./session";

// The verification pass, and the second check a refuted candidate gets.
const VERIFY_INSTRUCTION =
  "This is the verification pass. Check each supplied candidate against the source. Return retainedFindingIds for the candidates that hold. A candidate may be dropped only when the source shows it is incorrect, pre-existing or already handled: for each such candidate add a refutation with its id and an exact quote of 12-1500 characters from the SOURCE blocks that shows it. A candidate without a quoted refutation is kept; uncertainty alone is not a reason to drop it. Do not rewrite findings, change anchors or confidence, add suggestions, or introduce new findings.";
const RECHECK_INSTRUCTION =
  "This is a second check of refutations. Each supplied candidate was dropped by an earlier check, which quoted the source in its refutation field. Re-check each refutation independently against the source: it holds only if the quoted code, read with the code around it, shows the candidate is incorrect, pre-existing or already handled on every path the candidate describes. A refutation that misreads the code, covers only some of those paths, or quotes code the defect does not depend on does not hold. Return retainedFindingIds for the candidates whose refutation does not hold, and a refutation with an exact quote of 12-1500 characters from the SOURCE blocks for each candidate that is still refuted. Do not rewrite findings or introduce new ones.";

type VerificationCandidate = {
  id: string;
  finding: Finding;
  refutation?: string;
};

// One verification request. Returns the candidates it refutes with a quote
// of the shown source.
async function refutedCandidates(
  session: ReviewSession,
  request: {
    instruction: string;
    candidates: VerificationCandidate[];
    files: ChangedFile[];
    sources: ReadEvidence[];
    billingLabel: string;
    // A second check must say what it refutes; without that list it has no
    // decision, and the first one stands.
    requireRefutations?: boolean;
    // When it was computed earlier; otherwise computed when sent.
    timing?: ReturnType<typeof lateRequest>;
  },
) {
  const { instruction, candidates, files, sources, billingLabel } = request;
  const critique = await chat(
    session,
    [
      { role: "system", content: `${REVIEW_PROMPT}\n${instruction}` },
      reviewContextMessage(
        {
          candidates,
          changedFiles: files,
        },
        withTruncation(session, sources),
      ),
    ],
    {
      maxTokens: REVIEW_OUTPUT_TOKENS,
      billingLabel,
      ...(request.timing ?? lateRequest(session)),
      responseFormat: {
        name: "pull_request_verification",
        schema: {
          type: "object",
          properties: {
            retainedFindingIds: {
              type: "array",
              items: {
                type: "string",
                enum: candidates.map((candidate) => candidate.id),
              },
            },
            refutations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: {
                    type: "string",
                    enum: candidates.map((candidate) => candidate.id),
                  },
                  quote: { type: "string" },
                },
                required: ["id", "quote"],
                additionalProperties: false,
              },
            },
          },
          required: ["retainedFindingIds", "refutations"],
          additionalProperties: false,
        },
      },
    },
  );
  if (critique.finishReason !== "stop")
    throw new Error(
      "Review verification did not finish" satisfies ModelFailure,
    );
  const selection = decode(critique.content);
  if (
    selection === null ||
    typeof selection !== "object" ||
    Object.keys(selection).some(
      (key) => key !== "retainedFindingIds" && key !== "refutations",
    ) ||
    !("retainedFindingIds" in selection) ||
    !Array.isArray(selection.retainedFindingIds) ||
    selection.retainedFindingIds.length > candidates.length ||
    new Set(selection.retainedFindingIds).size !==
      selection.retainedFindingIds.length ||
    selection.retainedFindingIds.some(
      (id: unknown) => !candidates.some((candidate) => candidate.id === id),
    )
  )
    throw new Error(
      "Verification introduced an unreviewed finding" satisfies ModelFailure,
    );
  const refutations =
    "refutations" in selection && Array.isArray(selection.refutations)
      ? (selection.refutations as unknown[])
      : undefined;
  if (request.requireRefutations && !refutations)
    throw new Error(
      "Verification introduced an unreviewed finding" satisfies ModelFailure,
    );
  // A candidate is dropped only on a refutation quoting the shown source;
  // an unsupported "not retained" keeps it, since in practice verification
  // mostly removed real defects it was merely unsure about.
  // A refutation quotes the candidate's own target or evidence files, and
  // not merely the evidence the candidate already cites.
  const refutes = (id: string, quote: string) => {
    const finding = candidates.find((c) => c.id === id)?.finding;
    if (!finding) return false;
    const paths = new Set([
      finding.path,
      ...finding.evidence.map((e) => e.path),
    ]);
    return (
      !finding.evidence.some((e) => e.quote.includes(quote)) &&
      sources.some(
        (source) => paths.has(source.path) && source.content.includes(quote),
      )
    );
  };
  const refuted = new Map<string, string>();
  for (const r of refutations ?? [])
    if (
      r !== null &&
      typeof r === "object" &&
      "id" in r &&
      typeof r.id === "string" &&
      "quote" in r &&
      typeof r.quote === "string" &&
      r.quote.trim().length >= MIN_REFUTATION_QUOTE &&
      r.quote.length <= MAX_REFUTATION_QUOTE &&
      !refuted.has(r.id) &&
      refutes(r.id, r.quote)
    )
      refuted.set(r.id, r.quote);
  const retained = new Set(selection.retainedFindingIds as string[]);
  return candidates
    .filter((c) => !retained.has(c.id) && refuted.has(c.id))
    .map((c) => ({ ...c, refutation: refuted.get(c.id) }));
}

// A second model pass challenges candidates; deterministic quote/line checks
// remain mandatory. This is self-critique, not an independent review.
export async function verify(
  session: ReviewSession,
  findings: Finding[],
  files: ChangedFile[],
  sources: ReadEvidence[],
  billingLabel: string,
): Promise<Finding[]> {
  const { args } = session;
  if (findings.length === 0) return findings;
  // Timed from when verification was asked for, not after the guard.
  const timing = lateRequest(session);
  await args.guard();
  const candidates = findings.map((finding, index) => ({
    id: `F${index + 1}`,
    finding,
  }));
  const trace = (
    step: string,
    checked: VerificationCandidate[],
    refuted: VerificationCandidate[],
  ) =>
    args.trace?.({
      stage: "verified",
      step,
      kept: checked
        .filter((c) => !refuted.some((r) => r.id === c.id))
        .map((c) => c.finding.title),
      discarded: refuted.map((c) => c.finding.title),
    });
  let dropped = await refutedCandidates(session, {
    instruction: VERIFY_INSTRUCTION,
    candidates,
    files,
    sources,
    billingLabel,
    timing,
  });
  trace(billingLabel, candidates, dropped);
  // A refuted candidate gets a second check of its refutation, so one
  // misread of the source cannot drop a real defect. It is dropped only when
  // that check refutes it again; if the check cannot run, the first
  // decision stands.
  if (dropped.length > 0 && beforeOptionalCutoff(session)) {
    const refuted = dropped;
    try {
      await args.guard();
      dropped = await refutedCandidates(session, {
        instruction: RECHECK_INSTRUCTION,
        candidates: refuted,
        files,
        sources,
        billingLabel: `${billingLabel}/appeal`,
        requireRefutations: true,
      });
      trace(`${billingLabel}/appeal`, refuted, dropped);
    } catch (error) {
      if (isLifecycleChange(error)) throw error;
      dropped = refuted;
    }
  }
  // Selection cannot mutate a previously validated candidate. Validate its
  // original evidence again rather than trusting generated replacement text.
  const droppedIds = new Set(dropped.map((c) => c.id));
  return validateFindings(
    {
      findings: candidates
        .filter((c) => !droppedIds.has(c.id))
        .map((c) => c.finding),
    },
    files,
    sources,
  );
}
