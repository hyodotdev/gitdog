import { codePoints, type FindingReplies } from "./github";

// Lessons are what maintainers answered to Gitdog's findings on earlier pull
// requests of a repository. One is kept per file and finding, found by its
// exact path, and shown to later reviews of that file only. Every answer is
// kept as written, fixes included, so a newer answer always outranks an older
// one; the review that reads them judges whether the newest declines,
// accepts, defers or questions the finding.

// Starts the key of every lesson, followed by its file and finding.
const LESSON_KEY = "review-lesson:";
// Marks where a lesson came from, followed by the pull request.
const LESSON_SOURCE = "github-review:";
const LESSON_CHARS = 900;
// Lessons shown to one review, and changed files it looks them up for.
export const MAX_LESSONS = 3;
export const LESSON_LOOKUP_PATHS = 100;
// Lessons one file keeps, the newest decisions.
export const LESSONS_PER_FILE = 10;
// Of a lesson, its file and finding take at most this much.
const LESSON_HEADER_CHARS = 400;

/**
 * A stored lesson: its file, what Gitdog reported, and the answers, oldest
 * first. When they do not all fit, the oldest go, and a newest answer too
 * long to fit keeps its end, where the verdict usually is.
 */
export function lessonContent(thread: FindingReplies): string {
  const header = codePoints(
    [`File: ${thread.path}`, `Gitdog reported: "${thread.finding}"`].join("\n"),
    LESSON_HEADER_CHARS,
  );
  const label = "\nMaintainers answered: ";
  const room = LESSON_CHARS - header.length - label.length;
  const answers: string[] = [];
  let size = 0;
  for (const r of [...thread.replies].reverse()) {
    const answer = `${r.author}: ${r.text}`;
    size += answer.length + (answers.length ? 3 : 0);
    if (answers.length && size > room) break;
    answers.unshift(answer);
  }
  const text = answers.join(" / ");
  return `${header}${label}${
    text.length > room
      ? `…${Array.from(text)
          .slice(1 - room)
          .join("")}`
      : text
  }`;
}

export function lessonSource(repository: string, number: number): string {
  return `${LESSON_SOURCE}${repository}#${number}`;
}

/** One lesson per file and finding: a later decision replaces it. */
export function lessonKey(path: string, finding: string): string {
  return `${LESSON_KEY}${path}\n${finding}`;
}

/**
 * The index range that holds every lesson about one file: keys from its
 * prefix up to the character after the separator, which bounds any finding
 * text, whatever characters it uses.
 */
export function lessonKeyRange(path: string): [string, string] {
  return [`${LESSON_KEY}${path}\n`, `${LESSON_KEY}${path}\v`];
}

/** Whether a lesson is about one of these files. */
export function lessonMatches(
  lesson: string,
  paths: readonly string[],
): boolean {
  const file = /^File: (.+)$/m.exec(lesson)?.[1];
  return file !== undefined && paths.includes(file);
}
