// The limits of one pull request review. Sizes are in characters unless the
// name says bytes; bytes use the same request estimate as billing.

// Request timing, measured from when the action started. Convex stops an
// action at 10 minutes, and a request cut off mid-flight leaves its usage
// unknown, which blocks the account's AI work for 30 minutes.
// - No request runs past REQUEST_END_MS, however long it waited to start; the
//   provider enforces it when sending, and does not send one that would get
//   less than its minimum time (30 seconds, SLOW_REQUEST_MIN_MS for slow ones).
// - Requests wait up to REVIEW_REQUEST_TIMEOUT_MS by default: a reasoning model
//   can spend over two minutes on the turn that writes its findings. This
//   replaces the provider's own, shorter default for other requests.
// - Slow requests after the main review aim to end by LATE_REQUEST_END_MS, and
//   the closing synthesis by FINAL_REQUEST_END_MS (up to FINAL_TIMEOUT_MS),
//   each getting at least MIN_SLOW_TIMEOUT_MS.
// - Optional passes (coverage passes, second looks, the second check of a
//   refutation) start only before OPTIONAL_PASS_CUTOFF_MS, leaving room for
//   what has to follow.
export const REQUEST_END_MS = 9 * 60_000;
export const REVIEW_REQUEST_TIMEOUT_MS = 4 * 60_000;
export const FINAL_REQUEST_END_MS = 7 * 60_000;
export const FINAL_TIMEOUT_MS = 5 * 60_000;
export const LATE_REQUEST_END_MS = 8 * 60_000;
export const MIN_SLOW_TIMEOUT_MS = 2 * 60_000;
export const SLOW_REQUEST_MIN_MS = 90_000;
export const OPTIONAL_PASS_CUTOFF_MS = 4 * 60_000;

// Work that only reads GitHub, or writes it safely twice, and failed is tried
// again this many times: after 30 seconds, then 2 and 8 minutes.
export const GITHUB_RETRIES = 3;
export const githubRetryDelayMs = (attempt: number) => 30_000 * 4 ** attempt;

// Output tokens any review request may use; request size estimates add it
// as room for the answer.
export const REVIEW_OUTPUT_TOKENS = 16_384;
// The largest request a review conversation may send.
export const CONVERSATION_BYTES = 180_000;

// The main review's turns. The state each turn shows how many are left, so a
// model that keeps exploring answers before the slower closing synthesis.
export const REVIEW_TURNS = 8;
// From this many turns left, the state warns the model to answer.
export const LAST_TURNS_WARNING = 2;
// Tool calls one review may run; later ones are refused, and the review
// answers from the source it already has.
export const MAX_TOOL_CALLS = 24;
// Tool calls run from one answer; the rest are refused.
export const TOOL_CALLS_PER_TURN = 6;
// Recent tool results kept in the state; older ones are dropped first.
export const TOOL_RESULTS_CHARS = 12_000;
// One wrongly formatted answer is corrected with a request of its own.
export const MAX_FORMAT_CORRECTIONS = 1;
// One answer citing source it was not shown gets a turn to read that source.
export const MAX_EVIDENCE_CORRECTIONS = 1;
// Candidates larger than this are not carried into a later turn's state.
export const CARRIED_CANDIDATES_CHARS = 32_000;
// A suggestion is kept only on a finding at least this certain.
export const MIN_SUGGESTION_CONFIDENCE = 0.95;

// Files one review may fetch besides its own changed files, which bounds its
// GitHub requests. Up to 8 guides plus 8 preloaded files leave 8 of the 24
// file reads for tools.
export const MAX_FILE_READS = 24;
// Guides read for an excerpt.
export const MAX_GUIDES = 8;
// Changed files read for the first request, unless the change is compact.
export const PRELOAD_READS = 8;
// Source the main conversation may show, so its request stays affordable.
export const SOURCE_BUDGET_CHARS = 100_000;
// Past this much shown source, the source pass stops fetching more files.
export const SOURCE_PASS_STOP_CHARS = 96_000;
// Source a tool asks for is shown only while the request stays within these,
// keeping room for the answer. A changed file may use the room that optional
// context may not.
export const SHOWN_CHANGED_FILE_REQUEST_BYTES = 176_000;
export const SHOWN_CONTEXT_REQUEST_BYTES = 150_000;

// A small change gets a short first request: at most this many files, added
// plus deleted lines, and characters of diff.
export const SMALL_CHANGE_FILES = 2;
export const SMALL_CHANGE_LINES = 20;
export const SMALL_CHANGE_DIFF_CHARS = 4000;
// A compact change gets shorter guides and description, and has room for the
// files around it: at most this many files, lines and characters of diff.
export const COMPACT_CHANGE_FILES = 8;
export const COMPACT_CHANGE_LINES = 100;
export const COMPACT_CHANGE_DIFF_CHARS = 12_000;

// The first request, with room for its answer: preloading stops before it
// grows past this. Billing holds up to a quarter more for its cache write.
export const INITIAL_REQUEST_BYTES = 90_000;
// Guide excerpts in the first request: all of them together, and each one.
export const GUIDE_CONTEXT_CHARS = 12_000;
export const GUIDE_EXCERPT_CHARS = 3000;
// The same two limits for a compact change.
export const COMPACT_GUIDE_CONTEXT_CHARS = 4000;
export const COMPACT_GUIDE_EXCERPT_CHARS = 1000;
// Guide paths the state lists as incomplete; the rest are only counted.
export const LISTED_GUIDES = 8;
// Preloaded head source in the first request.
export const HEAD_CONTEXT_CHARS = 60_000;
// A batched group leaves source budget for the reviewer's own tool reads.
export const BATCH_HEAD_CONTEXT_CHARS = 40_000;
// A small change keeps its first request short.
export const SMALL_CHANGE_HEAD_CONTEXT_CHARS = 12_000;
// The title and description as requests show them. read_pr_description
// raises a compact change's excerpt to DESCRIPTION_CHARS.
export const TITLE_CHARS = 500;
export const DESCRIPTION_CHARS = 8000;
export const COMPACT_DESCRIPTION_CHARS = 1200;
// A compact change also preloads this many containers that import its
// files, each up to this size.
export const PRELOAD_CALLERS = 2;
export const PRELOAD_CALLER_CHARS = 8000;
// A changed file larger than this is not searched for its imports.
export const IMPORT_SCAN_CHARS = 8000;
// This many of the files a compact change imports are preloaded, each up to
// this size.
export const PRELOAD_DEPENDENCIES = 4;
export const PRELOAD_DEPENDENCY_CHARS = 4000;

// What tool calls accept and return, so one result cannot crowd out source.
// search_code: the pattern's length, and the files one call may search.
export const MIN_SEARCH_PATTERN = 3;
export const MAX_SEARCH_PATTERN = 100;
export const MAX_SEARCH_FILES = 6;
// search_paths: the query's length, and the paths and characters returned.
export const MAX_PATH_QUERY = 200;
export const SEARCH_PATHS_RESULTS = 80;
export const SEARCH_PATHS_CHARS = 6000;
// Paths suggested in place of one the commit does not have.
export const SUGGESTED_PATHS = 8;

// A refutation's quote, as the verification instructions state it: long
// enough to identify the code, short enough to be a quote.
export const MIN_REFUTATION_QUOTE = 12;
export const MAX_REFUTATION_QUOTE = 1500;

// Changed files the main review never read are reviewed afterwards in fresh
// requests of their own. Each pass shows up to this much head source.
export const COVERAGE_PASS_SOURCE = 90_000;
// A pass's request with room for its answer; its verification, with the
// candidates beside the source, stays within the same size.
export const COVERAGE_PASS_REQUEST = 150_000;
// Passes after the main review of a single review.
export const MAX_COVERAGE_PASSES = 8;
// A batch group covers the few files its main review did not read in at most
// this many passes; the groups themselves cover the rest of a large change.
// The per-batch quota hold does not count these passes: each request's own
// reservation is what keeps spend within the account limit.
export const MAX_BATCH_COVERAGE_PASSES = 2;
// Readable files the passes ran out of time or passes for, and a declined
// pass's files when a fallback model can review them, are reviewed once more
// after the last batch in one continuation group: at most this many files,
// and only what fits one review group. It bills under a batch key; a single
// review holds one batch of quota for it first, while a batched review's
// continuation runs within what its batches already hold.
export const CONTINUATION_FILES = 16;
// Other changed paths a coverage pass lists beside the files it reviews.
export const LISTED_OTHER_PATHS = 80;
