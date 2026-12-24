import { getReservationQuotaWeight } from "../_ai/config";
import {
  fetchGitHubAppJsonWithRetry,
  fetchGitHubAppTextWithRetry,
} from "../github/helpers";
import type { VerifiedRepositoryAccess } from "../github/repositoryIdentity";
import type { ChangedFile } from "./review";
import {
  addedLines,
  hasReviewablePatch,
  isLockfileOrGenerated,
  safePath,
  windowChangedSource,
} from "./review";
import { isTrustedAssociation, REVIEW_BOTS } from "./commands";
import { ReviewContextLimitError, runReviewRequest } from "./errors";

export type PullRequest = {
  id: number;
  number: number;
  state: string;
  draft: boolean;
  title: string;
  body: string | null;
  user: { login: string; type?: string };
  head: { sha: string };
  base: { sha: string; repo: { id: number } };
  changed_files: number;
  // Conversation comments, for reading the newest page of them.
  comments?: number;
  // The author's relationship to the repository, such as "MEMBER".
  author_association?: string;
};
export class PullRequestSizeLimitError extends Error {}
/** The whole diff is too large for one review; batches may still cover it. */
export class PullRequestDiffBudgetError extends PullRequestSizeLimitError {
  // Diffs already recovered for files GitHub listed without one, so the
  // batched attempt that follows does not read the whole diff again.
  constructor(
    message: string,
    readonly patches: ReadonlyMap<string, string> = new Map(),
  ) {
    super(message);
  }
}
export function isBotPullRequestAuthor(author: PullRequest["user"]): boolean {
  return author.type?.toLowerCase() === "bot" || /\[bot\]$/i.test(author.login);
}
const sha = (s: unknown): s is string =>
  typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
export function validPullRequest(
  pr: PullRequest,
  access: VerifiedRepositoryAccess,
  number: number,
): boolean {
  return (
    Number.isSafeInteger(pr.id) &&
    pr.id > 0 &&
    pr.number === number &&
    pr.base?.repo?.id === access.githubRepositoryId &&
    sha(pr.head?.sha) &&
    sha(pr.base?.sha) &&
    typeof pr.title === "string" &&
    (pr.body === null || typeof pr.body === "string") &&
    typeof pr.user?.login === "string" &&
    typeof pr.draft === "boolean"
  );
}
// A review read that fails discards the batches already paid for, so a brief
// GitHub outage gets more attempts than the default of two.
const REVIEW_READ_ATTEMPTS = 4;
export function root(access: VerifiedRepositoryAccess): string {
  return `https://api.github.com/repos/${encodeURIComponent(access.owner)}/${encodeURIComponent(access.repo)}`;
}
export function readReviewJson<T>(
  access: VerifiedRepositoryAccess,
  path: string,
  operation: string,
): Promise<T> {
  return runReviewRequest({ operation }, () =>
    fetchGitHubAppJsonWithRetry<T>(
      `${root(access)}${path}`,
      access.token,
      operation,
      { maxAttempts: REVIEW_READ_ATTEMPTS },
    ),
  );
}
export async function getPullRequest(
  access: VerifiedRepositoryAccess,
  number: number,
): Promise<PullRequest> {
  const pr = await readReviewJson<PullRequest>(
    access,
    `/pulls/${number}`,
    "Read pull request",
  );
  if (!validPullRequest(pr, access, number))
    throw new Error("Pull request identity is invalid");
  return pr;
}
/** Open pull requests, the most recently updated first. */
export async function listOpenPullRequests(
  access: VerifiedRepositoryAccess,
): Promise<Array<PullRequest & { updated_at: string }>> {
  const pulls = await readReviewJson<
    Array<PullRequest & { updated_at: string }>
  >(
    access,
    "/pulls?state=open&sort=updated&direction=desc&per_page=30",
    "List open pull requests",
  );
  if (!Array.isArray(pulls)) throw new Error("Open pull requests are invalid");
  return pulls;
}
// Every group is a full model review, so bound the total before any spend.
const MAX_REVIEW_FILES = 300;
/** Whether the pull request changes more files than any review covers. */
export function exceedsReviewFiles(
  pr: Pick<PullRequest, "changed_files">,
): boolean {
  return pr.changed_files >= MAX_REVIEW_FILES;
}
export const BATCH_REVIEW_THRESHOLD = 60;
const REVIEW_BATCH_FILES = 16;
export const REVIEW_DIFF_BUDGET = 100_000;
// A batch's diff shares the review conversation with the source the reviewer
// reads, so several diffs are grouped only up to this size.
const REVIEW_GROUP_DIFF_BUDGET = 40_000;
const DIFF_LIMIT_MESSAGE =
  "Pull request diff exceeds the review budget; split this PR";

// The comparison's whole unified diff is read only to recover file diffs the
// file list left out, and never buffered past this size.
const OMITTED_PATCH_DIFF_BYTES = 5_000_000;

// Each file's hunks, as the file list's `patch` shows them, by new path.
// Quoted paths (unusual characters) are skipped and stay unreviewed.
function filePatches(diff: string, paths: ReadonlySet<string>) {
  const patches = new Map<string, string>();
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const lines = section.split("\n");
    const hunk = lines.findIndex((line) => line.startsWith("@@ "));
    const path = lines
      .slice(0, hunk)
      .find((line) => line.startsWith("+++ b/"))
      ?.slice("+++ b/".length)
      .replace(/\t$/, "");
    if (hunk < 0 || path === undefined || !paths.has(path)) continue;
    const patch = lines.slice(hunk);
    while (patch.at(-1) === "") patch.pop();
    patches.set(path, patch.join("\n"));
  }
  return patches;
}

/**
 * GitHub leaves `patch` out of the file list for a very large file diff, so
 * such a text file is read from the comparison's unified diff of the same
 * pinned commits. Lockfiles and generated files keep today's report as not
 * reviewed, and so does a patch over the single-file budget, which the
 * batch split would drop anyway. A diff GitHub refuses, such as one over its
 * size limit, changes nothing. Patches recovered earlier for the same commits
 * are used without reading the diff again. A failed read leaves the files
 * unreviewed, unless `strict`: publication must not mistake it for a diff
 * without the lines a finding anchors in. `cutOff` files were listed without
 * their line counts too, which are taken from the recovered patch. Returns the
 * characters added and the patches recovered.
 */
async function recoverOmittedPatches(
  access: VerifiedRepositoryAccess,
  pr: Pick<PullRequest, "head" | "base">,
  files: ChangedFile[],
  cutOff: ReadonlySet<ChangedFile>,
  known: ReadonlyMap<string, string> = new Map(),
  strict = false,
): Promise<{ chars: number; patches: Map<string, string> }> {
  const recovered = { chars: 0, patches: new Map<string, string>() };
  const omitted = files.filter(
    (file) =>
      file.patch === undefined &&
      file.status !== "removed" &&
      (file.additions + file.deletions > 0 || cutOff.has(file)) &&
      !isLockfileOrGenerated(file.filename),
  );
  if (!omitted.length) return recovered;
  let read: ReadonlyMap<string, string> = new Map();
  if (omitted.some((file) => !known.has(file.filename))) {
    const operation = "Read omitted file diffs";
    const diff = await runReviewRequest({ operation }, () =>
      fetchGitHubAppTextWithRetry(
        `${root(access)}/compare/${pr.base.sha}...${pr.head.sha}`,
        access.token,
        operation,
        "application/vnd.github.diff",
        OMITTED_PATCH_DIFF_BYTES,
        { maxAttempts: REVIEW_READ_ATTEMPTS },
      ),
    ).catch((error: unknown) => {
      if (strict) throw error;
      return null;
    });
    if (diff !== null)
      read = filePatches(diff, new Set(omitted.map((f) => f.filename)));
  }
  for (const file of omitted) {
    const patch = known.get(file.filename) ?? read.get(file.filename);
    if (patch === undefined) continue;
    const additions = addedLines(patch).size;
    if (cutOff.has(file)) {
      file.additions = additions;
      file.deletions = patch
        .split("\n")
        .filter((line) => line.startsWith("-")).length;
    }
    if (
      additions !== file.additions ||
      JSON.stringify({ ...file, patch }).length + 2 > REVIEW_DIFF_BUDGET
    )
      continue;
    file.patch = patch;
    recovered.patches.set(file.filename, patch);
    recovered.chars += JSON.stringify(patch).length + ',"patch":'.length;
  }
  return recovered;
}

/**
 * Past a total diff size, GitHub lists the remaining files with no patch and
 * no line counts, as if nothing in them changed. Binary files and plain
 * renames look the same, so only the end of a large listing counts as cut off.
 */
function cutOffFiles(
  files: ChangedFile[],
  listingChars: number,
): ReadonlySet<ChangedFile> {
  if (listingChars <= REVIEW_DIFF_BUDGET) return new Set();
  const lastPatched = files
    .map((file) => file.patch !== undefined)
    .lastIndexOf(true);
  return new Set(
    files
      .slice(lastPatched + 1)
      .filter((file) => file.additions + file.deletions === 0),
  );
}

/**
 * The diff of one pinned commit pair, read from the compare API so a review
 * keeps reviewing the commit it started on even after newer pushes.
 * `pr.head.sha` and `pr.base.sha` are that pair, not the live PR.
 */
export async function snapshot(
  access: VerifiedRepositoryAccess,
  pr: Pick<PullRequest, "head" | "base">,
  // A page of the diff (of only `findingPaths` when given, for a batched
  // follow-up), or just the files at `findingPaths`, and the diffs already
  // recovered for files GitHub listed without one. `strict` fails on a whole
  // diff that cannot be read, for publication.
  options: {
    page?: number;
    findingPaths?: ReadonlySet<string>;
    patches?: ReadonlyMap<string, string>;
    strict?: boolean;
  } = {},
): Promise<{
  files: ChangedFile[];
  baseSha: string;
  headSha: string;
  changedFiles: number;
  // The diffs recovered for files GitHub listed without one.
  recoveredPatches: ReadonlyMap<string, string>;
}> {
  if (!sha(pr.head.sha) || !sha(pr.base.sha))
    throw new Error("Pull request diff is incomplete");
  const comparison = await readReviewJson<{
    merge_base_commit?: { sha: string };
    files?: ChangedFile[];
  }>(
    access,
    `/compare/${pr.base.sha}...${pr.head.sha}?per_page=1`,
    "Read pull request diff",
  );
  const rows = comparison.files;
  const mergeBase = comparison.merge_base_commit?.sha;
  if (!sha(mergeBase))
    throw new Error("Pull request merge base is unavailable");
  if (!Array.isArray(rows)) throw new Error("Pull request diff is incomplete");
  if (rows.length < 1)
    throw new PullRequestSizeLimitError(
      "Review requires at least one changed file",
    );
  // The compare API lists at most 300 files.
  if (rows.length >= MAX_REVIEW_FILES)
    throw new PullRequestSizeLimitError(
      "Review covers fewer than 300 changed files; split this PR for complete coverage",
    );
  const all: ChangedFile[] = [];
  const seen = new Set<string>();
  for (const file of rows) {
    if (
      !file ||
      typeof file.filename !== "string" ||
      !safePath(file.filename) ||
      seen.has(file.filename) ||
      (file.previous_filename !== undefined &&
        (typeof file.previous_filename !== "string" ||
          !safePath(file.previous_filename))) ||
      typeof file.status !== "string" ||
      !Number.isSafeInteger(file.additions) ||
      file.additions < 0 ||
      !Number.isSafeInteger(file.deletions) ||
      file.deletions < 0 ||
      (file.patch !== undefined &&
        (typeof file.patch !== "string" ||
          addedLines(file.patch).size !== file.additions))
    )
      throw new Error("Pull request diff is incomplete");
    seen.add(file.filename);
    all.push({
      filename: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      ...(file.previous_filename !== undefined
        ? { previous_filename: file.previous_filename }
        : {}),
      ...(file.patch !== undefined ? { patch: file.patch } : {}),
    });
  }
  const { page: batchPage, findingPaths } = options;
  // A renamed file is in scope when either of its names is.
  const scoped = findingPaths
    ? all.filter(
        (file) =>
          findingPaths.has(file.filename) ||
          (file.previous_filename !== undefined &&
            findingPaths.has(file.previous_filename)),
      )
    : all;
  let files = all;
  if (batchPage !== undefined) {
    if (
      !Number.isSafeInteger(batchPage) ||
      batchPage < 1 ||
      batchPage > Math.ceil(scoped.length / REVIEW_BATCH_FILES)
    )
      throw new Error("Pull request diff is incomplete");
    files = scoped.slice(
      (batchPage - 1) * REVIEW_BATCH_FILES,
      batchPage * REVIEW_BATCH_FILES,
    );
  } else if (findingPaths) files = scoped;
  const whole = batchPage === undefined && !findingPaths;
  // Measured as GitHub returned it, before transport metadata is dropped.
  const listingChars = JSON.stringify(rows).length;
  const overBudget = (recovered: number) =>
    whole &&
    (all.length > BATCH_REVIEW_THRESHOLD ||
      listingChars + recovered > REVIEW_DIFF_BUDGET);
  if (overBudget(0)) throw new PullRequestDiffBudgetError(DIFF_LIMIT_MESSAGE);
  const recovered = await recoverOmittedPatches(
    access,
    pr,
    files,
    cutOffFiles(all, listingChars),
    options.patches,
    options.strict,
  );
  if (recovered.chars > 0 && overBudget(recovered.chars))
    throw new PullRequestDiffBudgetError(DIFF_LIMIT_MESSAGE, recovered.patches);
  return {
    files,
    headSha: pr.head.sha,
    baseSha: mergeBase,
    // The inventory batches page through: the scoped files of a follow-up.
    changedFiles: batchPage !== undefined ? scoped.length : all.length,
    recoveredPatches: recovered.patches,
  };
}

/**
 * Paths whose PR diff may differ from an earlier review: files changed on the
 * head since then, plus files the base changed when a merge of the base branch
 * moved the merge base forward. After a force push or rebase the reviewed
 * head is no longer an ancestor, so the two PR diffs are compared file by
 * file instead. Returns null when the whole PR must be reviewed again: a
 * retargeted or rewound base, a truncated comparison, or any failure to
 * compare.
 */
export async function changedSince(
  access: VerifiedRepositoryAccess,
  since: { headSha: string; mergeBaseSha: string },
  pr: PullRequest,
): Promise<{
  paths: Set<string>;
  mergeBaseSha: string;
  // Files of the PR diff the earlier review saw, or null if unknown.
  previous: Set<string> | null;
} | null> {
  if (!sha(since.headSha) || !sha(since.mergeBaseSha)) return null;
  type Comparison = {
    status: string;
    merge_base_commit?: { sha: string };
    files?: Array<{
      filename: string;
      previous_filename?: string;
      status?: string;
      sha?: string;
    }>;
  };
  const compare = (from: string, to: string) =>
    readReviewJson<Comparison>(
      access,
      `/compare/${from}...${to}?per_page=1`,
      "Read changes since the last review",
    );
  const listed = (comparison: Comparison | null) =>
    comparison &&
    Array.isArray(comparison.files) &&
    comparison.files.length < MAX_REVIEW_FILES &&
    comparison.files.every((file) => typeof file?.filename === "string")
      ? comparison.files
      : null;
  const changedFiles = (comparison: Comparison | null) => {
    const files = listed(comparison);
    if (
      !files ||
      (comparison!.status !== "ahead" && comparison!.status !== "identical")
    )
      return null;
    return files.flatMap((file) =>
      typeof file.previous_filename === "string"
        ? [file.filename, file.previous_filename]
        : [file.filename],
    );
  };
  // Each PR diff file by its status, blob and earlier name, so a rewritten
  // head with the same content is not reviewed again.
  const contents = (comparison: Comparison | null) => {
    const files = listed(comparison);
    if (!files?.every((file) => typeof file.sha === "string")) return null;
    return new Map(
      files.map((f) => [
        f.filename,
        { key: `${f.status}:${f.sha}:${f.previous_filename ?? ""}`, file: f },
      ]),
    );
  };
  const rewritten = (earlier: Comparison | null, current: Comparison) => {
    const before = contents(earlier);
    const after = contents(current);
    if (!before || !after) return null;
    const differs = (
      side: NonNullable<typeof before>,
      other: NonNullable<typeof before>,
    ) =>
      [...side.values()].filter(
        ({ key, file }) => other.get(file.filename)?.key !== key,
      );
    return [...differs(after, before), ...differs(before, after)].flatMap(
      ({ file }) =>
        file.previous_filename === undefined
          ? [file.filename]
          : [file.filename, file.previous_filename],
    );
  };
  try {
    const direct = await compare(since.headSha, pr.head.sha);
    if (direct.status !== "diverged" && !changedFiles(direct)) return null;
    const current = await compare(pr.base.sha, pr.head.sha);
    const mergeBase = current.merge_base_commit?.sha;
    if (!sha(mergeBase)) return null;
    const base =
      mergeBase === since.mergeBaseSha
        ? []
        : changedFiles(await compare(since.mergeBaseSha, mergeBase));
    if (!base) return null;
    const earlier = await compare(since.mergeBaseSha, since.headSha).catch(
      () => null,
    );
    const head = changedFiles(direct) ?? rewritten(earlier, current);
    if (!head) return null;
    const previous = changedFiles(earlier);
    return {
      paths: new Set([...head, ...base]),
      mergeBaseSha: mergeBase,
      previous: previous ? new Set(previous) : null,
    };
  } catch {
    return null;
  }
}

// Production reviews of up to 60 files used a median of about 90k provider
// tokens. The hold is in quota tokens, so it scales with the weight of the
// models that can serve the review at `now`.
export function reviewBatchTokenEstimate(now: number = Date.now()): number {
  return 100_000 * getReservationQuotaWeight(now);
}

export function minimumReviewBatches(changedFiles: number): number {
  return Math.ceil(changedFiles / REVIEW_BATCH_FILES);
}

export function splitReviewDiff(files: ChangedFile[]): ChangedFile[][] {
  const groups: ChangedFile[][] = [];
  let group: ChangedFile[] = [];
  let size = 2;
  let patched = false;
  for (const changed of files) {
    // One oversized diff, usually a lockfile or generated file, is reported as
    // uncovered instead of failing the review of every other file.
    const { patch, ...rest } = changed;
    const file =
      patch !== undefined &&
      JSON.stringify(changed).length + 2 > REVIEW_DIFF_BUDGET
        ? rest
        : changed;
    const fileSize = JSON.stringify(file).length;
    if (fileSize + 2 > REVIEW_DIFF_BUDGET)
      throw new PullRequestSizeLimitError(DIFF_LIMIT_MESSAGE);
    const hasPatch = "patch" in file && file.patch !== undefined;
    // Files without a diff never open a batch of their own.
    if (patched && hasPatch && size + 1 + fileSize > REVIEW_GROUP_DIFF_BUDGET) {
      groups.push(group);
      group = [];
      size = 2;
      patched = false;
    }
    size += fileSize + (group.length ? 1 : 0);
    patched ||= hasPatch;
    group.push(file);
  }
  if (group.length) groups.push(group);
  return groups;
}

/**
 * The size of a group of files with diffs once `file` joins it, as
 * splitReviewDiff measures it, or undefined when it would start a new group.
 * An empty group has size 0.
 */
export function joinReviewGroup(
  size: number,
  file: ChangedFile,
): number | undefined {
  const fileSize = JSON.stringify(file).length;
  if (size === 0) return 2 + fileSize;
  return size + 1 + fileSize <= REVIEW_GROUP_DIFF_BUDGET
    ? size + 1 + fileSize
    : undefined;
}

// A changed file over the 40 KB limit is fetched up to this size, the largest
// GitHub returns inline, then shown to the reviewer only around its diff.
const LARGE_CHANGED_FILE_BYTES = 1_000_000;
const WINDOWED_CHANGED_FILE_BYTES = 24_000;

export async function readFile(
  access: VerifiedRepositoryAccess,
  path: string,
  ref: string,
  maxBytes = 40_000,
): Promise<string> {
  if (!safePath(path) || !sha(ref))
    throw new Error("Invalid commit-pinned file request");
  const value = await fetchGitHubAppJsonWithRetry<{
    type: string;
    encoding: string;
    content: string;
    size: number;
  }>(
    `${root(access)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`,
    access.token,
    "Read review context",
    { maxAttempts: REVIEW_READ_ATTEMPTS },
  );
  if (
    value.type !== "file" ||
    value.encoding !== "base64" ||
    typeof value.content !== "string" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0
  )
    throw new Error("Review context is unavailable, binary or too large");
  if (value.size > maxBytes || value.content.length > maxBytes * 1.5)
    throw new ReviewContextLimitError();
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(value.content.replace(/\s/g, "")), (c) =>
        c.charCodeAt(0),
      ),
    );
  } catch {
    throw new Error("Review source is not valid UTF-8");
  }
  if (content.includes("\0") || content.length > maxBytes)
    throw new Error("Review context is binary or too large");
  return content;
}
/**
 * Reads commit-pinned review source. A changed file over the 40 KB limit, read
 * at head with its diff, is shown around that diff instead of being skipped.
 * Files over 1 MB, or whose changed lines alone do not fit the window, stay
 * unreviewed.
 */
export async function readReviewFile(
  access: VerifiedRepositoryAccess,
  path: string,
  ref: string,
  changed?: ChangedFile,
  onWindowed?: () => void,
  // Evidence saved before 24 KB windowing keeps the earlier 40 KB rule.
  windowFrom = WINDOWED_CHANGED_FILE_BYTES,
): Promise<string> {
  if (!changed?.patch || !hasReviewablePatch(changed))
    return await readFile(access, path, ref);
  const content = await readFile(access, path, ref, LARGE_CHANGED_FILE_BYTES);
  const bytes = new TextEncoder().encode(content).length;
  // Medium files are also shown around their diff, so one review can afford
  // the source of every changed file instead of a few whole ones.
  if (bytes <= windowFrom) return content;
  const windowed = windowChangedSource(content, changed.patch);
  if (windowed !== null) {
    onWindowed?.();
    return windowed;
  }
  if (bytes <= 40_000) return content;
  throw new ReviewContextLimitError();
}

export async function treePaths(
  access: VerifiedRepositoryAccess,
  ref: string,
): Promise<string[]> {
  const value = await readReviewJson<{
    truncated: boolean;
    tree: Array<{ type: string; path: string }>;
  }>(access, `/git/trees/${ref}?recursive=1`, "Read review source paths");
  if (
    value.truncated ||
    !Array.isArray(value.tree) ||
    value.tree.length > 30_000
  )
    throw new Error("Repository tree exceeds the review context limit");
  return value.tree
    .filter((x) => x.type === "blob" && safePath(x.path))
    .map((x) => x.path);
}

type ReviewThreadPage = {
  errors?: unknown[];
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          pageInfo?: { hasNextPage?: boolean };
          nodes?: Array<{
            isResolved?: boolean;
            comments?: {
              nodes?: Array<{ author?: { login?: string } | null }>;
            };
          }>;
        };
      };
    };
  };
};

export type DiscussionEntry = {
  author: string;
  kind: "comment" | "review" | "thread";
  text: string;
  path?: string;
};

// The conversation shown to a reviewer is bounded: newest first, each entry
// trimmed, and the whole within this many characters.
const DISCUSSION_ENTRY_CHARS = 1_200;
const DISCUSSION_CHARS = 8_000;

function discussionText(body: unknown): string {
  return typeof body === "string"
    ? body
        // A command to Gitdog is not a request, but the rest of the comment
        // may be one.
        .replace(/^[ \t]*@gitdog\S*[^\n]*$/gim, " ")
        .replace(/<!--[\s\S]*?(-->|$)/g, " ")
        .replace(/<details[\s\S]*?(<\/details>|$)/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

/**
 * What people and other reviewers said on the pull request: its comments,
 * review summaries and unresolved review threads, without Gitdog's own posts
 * or commands to it. A reviewer checks whether the change does what they
 * asked; the text is untrusted data.
 */
export async function readDiscussion(
  access: VerifiedRepositoryAccess,
  number: number,
  isGitdog: (login: string) => boolean,
  // How many conversation comments the pull request has, so the newest
  // page is read: GitHub lists them oldest first.
  commentCount = 0,
): Promise<DiscussionEntry[]> {
  type Item = { at: string; bot: boolean; entry: DiscussionEntry };
  const items: Item[] = [];
  const add = (
    at: unknown,
    login: unknown,
    bot: boolean,
    kind: DiscussionEntry["kind"],
    body: unknown,
    path?: unknown,
  ) => {
    if (typeof login !== "string" || isGitdog(login)) return;
    const text = discussionText(body);
    if (text.length < 10) return;
    items.push({
      at: typeof at === "string" ? at : "",
      bot: bot || /\[bot\]$/i.test(login),
      entry: {
        author: login.replace(/\[bot\]$/i, ""),
        kind,
        text: text.slice(0, DISCUSSION_ENTRY_CHARS),
        ...(typeof path === "string" ? { path } : {}),
      },
    });
  };
  // Each part is best effort: one failed read keeps the others.
  const [commentsRead, reviewsRead, threadsRead] = await Promise.allSettled([
    readReviewJson<
      Array<{
        created_at?: string;
        user?: { login?: string; type?: string };
        body?: string;
      }>
    >(
      access,
      `/issues/${number}/comments?per_page=100&page=${Math.max(1, Math.ceil(commentCount / 100))}`,
      "Read pull request comments",
    ),
    readReviewJson<
      Array<{
        submitted_at?: string;
        user?: { login?: string; type?: string };
        body?: string;
      }>
    >(
      access,
      `/pulls/${number}/reviews?per_page=100`,
      "Read pull request reviews",
    ),
    runReviewRequest({ operation: "Read review threads" }, () =>
      fetchGitHubAppJsonWithRetry<{
        data?: {
          repository?: {
            pullRequest?: {
              reviewThreads?: {
                nodes?: Array<{
                  isResolved?: boolean;
                  path?: string;
                  comments?: {
                    nodes?: Array<{
                      createdAt?: string;
                      body?: string;
                      author?: { login?: string; __typename?: string };
                    }>;
                  };
                }>;
              };
            };
          };
        };
      }>(
        "https://api.github.com/graphql",
        access.token,
        "Read review threads",
        {
          method: "POST",
          maxAttempts: REVIEW_READ_ATTEMPTS,
          jsonBody: {
            query:
              "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(last:100){nodes{isResolved path comments(first:1){nodes{createdAt body author{__typename login}}}}}}}}",
            variables: { owner: access.owner, repo: access.repo, number },
          },
        },
      ),
    ),
  ]);
  const comments =
    commentsRead.status === "fulfilled" ? commentsRead.value : [];
  const reviews = reviewsRead.status === "fulfilled" ? reviewsRead.value : [];
  const threads =
    threadsRead.status === "fulfilled" ? threadsRead.value : undefined;
  for (const c of Array.isArray(comments) ? comments : [])
    add(
      c?.created_at,
      c?.user?.login,
      c?.user?.type === "Bot",
      "comment",
      c?.body,
    );
  for (const r of Array.isArray(reviews) ? reviews : [])
    add(
      r?.submitted_at,
      r?.user?.login,
      r?.user?.type === "Bot",
      "review",
      r?.body,
    );
  for (const t of threads?.data?.repository?.pullRequest?.reviewThreads
    ?.nodes ?? []) {
    if (t?.isResolved !== false) continue;
    const first = t.comments?.nodes?.[0];
    add(
      first?.createdAt,
      first?.author?.login,
      first?.author?.__typename === "Bot",
      "thread",
      first?.body,
      t.path,
    );
  }
  const result: DiscussionEntry[] = [];
  let size = 0;
  // People first, then bots, each newest first: bot summaries must not crowd
  // out what a person asked for.
  for (const { entry } of items.sort(
    (a, b) => Number(a.bot) - Number(b.bot) || b.at.localeCompare(a.at),
  )) {
    size += entry.text.length;
    if (size > DISCUSSION_CHARS) break;
    result.push(entry);
  }
  return result;
}

/**
 * Whether someone may push to the repository: an organization member or
 * collaborator association alone does not say so, and a failed check means
 * no.
 */
export async function canPush(
  access: VerifiedRepositoryAccess,
  login: string,
  association: string | undefined,
  // Fail instead of answering no when GitHub cannot be asked.
  strict = false,
): Promise<boolean> {
  if (association === "OWNER") return true;
  const { permission } = await readReviewJson<{ permission?: string }>(
    access,
    `/collaborators/${encodeURIComponent(login)}/permission`,
    "Read collaborator permission",
  ).catch((error) => {
    if (strict) throw error;
    return { permission: undefined };
  });
  return permission === "admin" || permission === "write";
}

// Cut by code point, so a stored string never ends in half a surrogate pair.
export const codePoints = (text: string, limit: number) =>
  Array.from(text).slice(0, limit).join("");

/** A maintainer's replies to one of Gitdog's earlier review findings. */
export type FindingReplies = {
  path: string;
  finding: string;
  replies: Array<{ author: string; text: string }>;
};

// Replies are bounded apart from the discussion, so they never crowd out
// what people asked for: of each thread's newest comments, the answers that
// fit a share, each trimmed, and all threads within this many characters.
const THREAD_COMMENTS = 20;
const REPLY_CHARS = 400;
const THREAD_REPLY_CHARS = 1_000;
const FINDING_REPLIES_CHARS = 3_000;
const FINDING_TITLE_CHARS = 160;
const ASKED_REPLIERS = 10;

// What a reply says, line by line. Quoted lines repeat the finding and would
// crowd out the verdict. A line to a review bot or a slash command, such as
// "@coderabbitai, review" or "/gemini review", answers nothing, nor does a
// command to Gitdog; a line that only starts by addressing Gitdog keeps the
// rest.
const COMMAND_WORDS = new Set(["review", "full", "resolve", "help"]);
const BOT_COMMAND = new RegExp(
  `^[ \\t]*(?:@(?:${REVIEW_BOTS})(?=[\\s:,]|$)|/[\\w-]+(?:[ \\t]+[\\w-]+){0,2}[ \\t]*$)`,
  "i",
);
const onlyCommandWords = (text: string) =>
  (
    text
      .replace(/@\S+/g, " ")
      .toLowerCase()
      .match(/[\p{L}\p{N}']+/gu) ?? []
  ).every((w) => COMMAND_WORDS.has(w));
const replyText = (body: unknown) => {
  if (typeof body !== "string") return "";
  const lines = body.split(/\r?\n/).map((line) => {
    if (/^[ \t]*>/.test(line)) return "";
    // Gitdog's own name, "[bot]" included, before other bots' commands.
    const toGitdog = /^[ \t]*@gitdog[\w-]*(?:\[bot\])?[:,]?[ \t]*(.*)$/i.exec(
      line,
    );
    if (toGitdog) return onlyCommandWords(toGitdog[1]) ? "" : toGitdog[1];
    return BOT_COMMAND.test(line) ? "" : line;
  });
  const text = discussionText(lines.join("\n"));
  return onlyCommandWords(text) ? "" : codePoints(text, REPLY_CHARS);
};

/** An answered finding, and when its newest counted answer was written. */
export type AnsweredFinding = { at: string; thread: FindingReplies };

/**
 * What maintainers replied to Gitdog's findings on the given paths, resolved
 * or not, newest first, so a later review does not raise an answered finding
 * again. Only people who can push settle a finding.
 */
export async function readFindingReplies(
  access: VerifiedRepositoryAccess,
  number: number,
  isGitdog: (login: string) => boolean,
  paths: ReadonlySet<string>,
): Promise<FindingReplies[]> {
  const result: FindingReplies[] = [];
  // As the list is sent: brackets, and a comma between threads.
  let size = 2;
  for (const { thread } of await readAnsweredFindings(
    access,
    number,
    isGitdog,
    paths,
  )) {
    const length = JSON.stringify(thread).length + (result.length ? 1 : 0);
    if (size + length > FINDING_REPLIES_CHARS) continue;
    size += length;
    result.push(thread);
  }
  return result;
}

/**
 * Every finding of Gitdog's on the pull request that people who can push
 * answered, newest answer first, on the given paths or on all of them.
 */
export async function readAnsweredFindings(
  access: VerifiedRepositoryAccess,
  number: number,
  isGitdog: (login: string) => boolean,
  paths?: ReadonlySet<string>,
  // Fail when a person's push access cannot be checked, rather than leave
  // their answer out, as stored lessons need.
  strict = false,
): Promise<AnsweredFinding[]> {
  type Comment = {
    id?: string;
    createdAt?: string;
    body?: string;
    authorAssociation?: string;
    author?: { login?: string; __typename?: string } | null;
  };
  const page = await runReviewRequest(
    { operation: "Read review threads" },
    () =>
      fetchGitHubAppJsonWithRetry<{
        data?: {
          repository?: {
            pullRequest?: {
              reviewThreads?: {
                nodes?: Array<{
                  path?: string;
                  head?: { nodes?: Comment[] };
                  tail?: { nodes?: Comment[] };
                }>;
              };
            };
          };
        };
      }>(
        "https://api.github.com/graphql",
        access.token,
        "Read review threads",
        {
          method: "POST",
          maxAttempts: REVIEW_READ_ATTEMPTS,
          jsonBody: {
            query:
              "query($owner:String!,$repo:String!,$number:Int!,$replies:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(last:100){nodes{path head:comments(first:1){nodes{id body author{__typename login}}} tail:comments(last:$replies){nodes{id createdAt body authorAssociation author{__typename login}}}}}}}}",
            variables: {
              owner: access.owner,
              repo: access.repo,
              number,
              replies: THREAD_COMMENTS,
            },
          },
        },
      ),
  );
  // Every reply a person wrote on one of Gitdog's threads, before anyone is
  // asked whether they can push. GitHub reports a member whose membership is
  // private as a contributor, so the association alone settles only owners.
  const candidates: Array<{
    path: string;
    finding: string;
    answers: Array<{
      at: string;
      author: string;
      text: string;
      owner: boolean;
      member: boolean;
    }>;
  }> = [];
  for (const t of page.data?.repository?.pullRequest?.reviewThreads?.nodes ??
    []) {
    const first = t?.head?.nodes?.[0];
    const login = first?.author?.login;
    if (
      typeof t?.path !== "string" ||
      (paths && !paths.has(t.path)) ||
      first?.author?.__typename !== "Bot" ||
      typeof login !== "string" ||
      !isGitdog(login)
    )
      continue;
    const answers = [];
    for (const c of t.tail?.nodes ?? []) {
      const author = c?.author?.login;
      const text = replyText(c?.body);
      if (
        c?.id !== first.id &&
        typeof author === "string" &&
        c.author?.__typename !== "Bot" &&
        !isGitdog(author) &&
        text
      ) {
        answers.push({
          at: c.createdAt ?? "",
          author,
          text,
          owner: c.authorAssociation === "OWNER",
          member: isTrustedAssociation(c.authorAssociation),
        });
      }
    }
    if (answers.length)
      candidates.push({
        path: t.path,
        // The title line, without its markup and priority.
        finding: codePoints(
          discussionText(first.body?.split("\n")[0])
            .replace(/\*\*/g, "")
            .replace(/^\[P\d\]\s*/, ""),
          FINDING_TITLE_CHARS,
        ),
        answers,
      });
  }
  // Each person is asked once, all at the same time, and only so many:
  // members and collaborators first, so newer replies from others cannot
  // crowd them out, then the newest repliers. Anyone left over does not
  // settle a finding.
  const askable = [
    ...new Set(
      candidates
        .flatMap((c) => c.answers)
        .filter((a) => !a.owner)
        .sort(
          (a, b) =>
            Number(b.member) - Number(a.member) || b.at.localeCompare(a.at),
        )
        .map((a) => a.author),
    ),
  ].slice(0, ASKED_REPLIERS);
  const pushers = new Set(
    (
      await Promise.all(
        askable.map(async (login) =>
          (await canPush(access, login, undefined, strict)) ? login : undefined,
        ),
      )
    ).filter((login) => login !== undefined),
  );
  const threads: AnsweredFinding[] = [];
  for (const { path, finding, answers } of candidates) {
    const settled = answers.filter((a) => a.owner || pushers.has(a.author));
    // The newest replies decide, so they are the ones kept.
    const replies: FindingReplies["replies"] = [];
    let size = 0;
    for (const { author, text } of [...settled].reverse()) {
      size += text.length;
      if (size > THREAD_REPLY_CHARS) break;
      replies.unshift({ author, text });
    }
    if (replies.length)
      threads.push({
        at: settled[settled.length - 1].at,
        thread: { path, finding, replies },
      });
  }
  return threads.sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * The replies `readFindingReplies` reads, or nothing when they cannot be read
 * within `waitMs`: they are optional context, and a slow GitHub must not spend
 * the review's own time.
 */
export async function readFindingRepliesWithin(
  waitMs: number,
  ...args: Parameters<typeof readFindingReplies>
): Promise<FindingReplies[] | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readFindingReplies(...args),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether any review thread on the pull request is unresolved, whoever opened
 * it: an approval must not talk over a reviewer's open request.
 */
export async function hasUnresolvedThreads(
  access: VerifiedRepositoryAccess,
  number: number,
): Promise<boolean> {
  const page = await runReviewRequest(
    { operation: "Read review threads" },
    () =>
      fetchGitHubAppJsonWithRetry<ReviewThreadPage>(
        "https://api.github.com/graphql",
        access.token,
        "Read review threads",
        {
          method: "POST",
          maxAttempts: REVIEW_READ_ATTEMPTS,
          jsonBody: {
            query:
              "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}",
            variables: { owner: access.owner, repo: access.repo, number },
          },
        },
      ),
  );
  const threads = page.data?.repository?.pullRequest?.reviewThreads;
  if (
    page.errors?.length ||
    !threads?.nodes ||
    threads.pageInfo?.hasNextPage !== false
  )
    return true;
  return threads.nodes.some((thread) => thread.isResolved !== true);
}

/**
 * Resolve every unresolved review thread Gitdog started among the PR's newest
 * 100 threads, and return how many were resolved. Resolving twice is harmless.
 */
export async function resolveOwnThreads(
  access: VerifiedRepositoryAccess,
  number: number,
  botLogin: string,
): Promise<{ open: number; resolved: number }> {
  const page = await fetchGitHubAppJsonWithRetry<{
    errors?: unknown[];
    data?: {
      repository?: {
        pullRequest?: {
          reviewThreads?: {
            nodes?: Array<{
              id?: string;
              isResolved?: boolean;
              comments?: {
                nodes?: Array<{ author?: { login?: string } | null }>;
              };
            }>;
          };
        };
      };
    };
  }>("https://api.github.com/graphql", access.token, "Read review threads", {
    method: "POST",
    maxAttempts: REVIEW_READ_ATTEMPTS,
    jsonBody: {
      query:
        "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(last:100){nodes{id isResolved comments(first:1){nodes{author{login}}}}}}}}",
      variables: { owner: access.owner, repo: access.repo, number },
    },
  });
  if (page.errors?.length || !page.data?.repository?.pullRequest)
    throw new Error("Review threads could not be read");
  const login = (value: string) => value.toLowerCase().replace(/\[bot\]$/, "");
  const own = login(botLogin);
  if (!own) return { open: 0, resolved: 0 };
  const open = (page.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [])
    .filter(
      (thread) =>
        thread.isResolved !== true &&
        typeof thread.id === "string" &&
        login(thread.comments?.nodes?.[0]?.author?.login ?? "") === own,
    )
    .map((thread) => thread.id as string);
  // GraphQL reports a refused mutation in the body, so count confirmed ones.
  let resolved = 0;
  for (const id of open) {
    const result = await fetchGitHubAppJsonWithRetry<{
      data?: { resolveReviewThread?: { thread?: { isResolved?: boolean } } };
    }>(
      "https://api.github.com/graphql",
      access.token,
      "Resolve review thread",
      {
        method: "POST",
        jsonBody: {
          query:
            "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}",
          variables: { id },
        },
      },
    );
    if (result.data?.resolveReviewThread?.thread?.isResolved === true)
      resolved++;
  }
  return { open: open.length, resolved };
}
