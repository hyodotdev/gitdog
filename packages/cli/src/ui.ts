import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";

export const VERSION = "0.6.0";
export const DOG = String.raw`
  ▗██▄▄                      ▄▄██▖
  ██▀▜██▙▄  ▙▄            ▄▟██▛▀██
 ▐█▌   ▀███▄▐██▄        ▄███▀   ▜█▌
 ▐█▌     ███████▙      ▝▀▀▀     ▐█▌
 ██▌   ▄█████████▌              ▐█▌
 ▐█▌ ▄████████████              ▐█▌
 ▐█▙▟████████████▌              ▜█▘
  ▀▝▀▘     ▀▀███▛

         ▄█▙▖          ▄█▙▖
         ▜██▌    ▄▄    ▜██▘
             ▄███▛▜███▄
           ▗███▌    ▐███▖
           █████▄  ▄█████
  ▗▄       ▝▜██▛▀  ▀▜██▛▘       ▄▖
  ▐██▄▖                      ▗▄██▌
  ▟█████▙▄▖              ▗▄▄█████▙
 ▐█▛███████████▄▄▄▄▄▄███████████▜█▌
  ▀ ▝██████████████████████████▘ ▀
     ▝▜██████████████████████▛▘
       ▝▜██████████████████▀▘
          ▀▀▜█▜██████▛█▛▀▘
                ▀▀▀▀
`;

// Any sk- token long enough for the server to accept as a provider key.
const PROVIDER_KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{20,}/g;
// Known key prefixes, long unbroken tokens, or a letter next to a digit, which
// random keys contain and names such as sk-react-native-components do not.
const PROVIDER_KEY_SIGNS =
  /^sk-(?:(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{20}|[A-Za-z0-9]{40})|[A-Za-z]\d|\d[A-Za-z]/;

export function redactSecrets(value: string): string {
  return value
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[redacted token]")
    .replace(/\bgdk_[a-f0-9]{64}\b/g, "[redacted API key]")
    .replace(PROVIDER_KEY_SHAPE, (token) =>
      PROVIDER_KEY_SIGNS.test(token) ? "[redacted provider key]" : token,
    );
}
// C1 controls and bidirectional overrides can drive or spoof terminals.
const UNSAFE_UNICODE = /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function clean(value: string): string {
  return redactSecrets(
    stripVTControlCharacters(value)
      // eslint-disable-next-line no-control-regex -- strips terminal control characters
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
      .replace(UNSAFE_UNICODE, ""),
  );
}
/**
 * The sentence to show for a failure: the server's own words when it sent
 * any, and something to act on when the deployment redacted them.
 */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Unexpected error.";
  const data = (error as { data?: unknown }).data;
  const sent = typeof data === "string" ? data : asRecord(data)?.message;
  if (typeof sent === "string" && sent.length > 0) return sent;
  const redacted = /^(?:\[Request ID: ([^\]]+)\] )?Server Error$/.exec(
    error.message.trim(),
  );
  if (!redacted) return error.message;
  return `Gitdog could not complete this request${redacted[1] ? ` (request ID ${redacted[1]})` : ""}. Run npx gitdog@latest whoami to check your session, then try again.`;
}

/** A request that got no answer, named by where it was going and why. */
export function unreachable(url: string, error: unknown): Error {
  const failure = asRecord(error);
  const cause = asRecord(failure?.cause);
  const origin = new URL(url).origin;
  if (failure?.name === "TimeoutError")
    return new Error(
      `The request to Gitdog at ${origin} timed out. It may still finish on the server; check its result before running it again.`,
      { cause: error },
    );
  const reason = [cause?.code, cause?.message, failure?.message].find(
    (value) => typeof value === "string" && value.length > 0,
  );
  return new Error(
    `Cannot reach Gitdog at ${origin} (${String(reason ?? "network error")}). Check your network connection.`,
    { cause: error },
  );
}

/** Escape characters JSON.stringify leaves raw; the JSON value is unchanged. */
export function safeJson(value: unknown): string {
  return redactSecrets(JSON.stringify(value ?? null, null, 2)).replace(
    UNSAFE_UNICODE,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export class Ui {
  constructor(public readonly json = false) {}

  color(text: string, code = 36): string {
    return process.stdout.isTTY &&
      !process.env.NO_COLOR &&
      process.env.TERM !== "dumb"
      ? `\x1b[${code}m${text}\x1b[0m`
      : text;
  }

  banner(): void {
    if (this.json || process.env.GITDOG_NO_BANNER === "1") return;
    process.stdout.write(
      this.color(DOG, 1) + this.color(`  G I T D O G  /  ${VERSION}\n`, 1),
    );
    process.stdout.write("  Your repositories. A very good assistant.\n\n");
  }

  info(message: string): void {
    if (!this.json) process.stderr.write(`${clean(message)}\n`);
  }

  /** A notice that must reach the user even when stdout is JSON. */
  warn(message: string): void {
    process.stderr.write(`${clean(message)}\n`);
  }

  output(value: unknown): void {
    if (this.json) {
      process.stdout.write(`${safeJson(value)}\n`);
      return;
    }
    if (typeof value === "string") {
      process.stdout.write(`${clean(value)}\n`);
      return;
    }
    const record = asRecord(value);
    const rows = Array.isArray(value)
      ? value
      : Array.isArray(record?.items)
        ? record.items
        : undefined;
    if (rows) {
      if (rows.length === 0) {
        process.stdout.write("No results.\n");
      } else {
        const preferred = [
          "path",
          "kind",
          "githubRepo",
          "fullName",
          "githubNumber",
          "githubTitle",
          "name",
          "prefix",
          "scopes",
          "expiresAt",
          "revokedAt",
          "type",
          "githubUsername",
          "title",
          "message",
          "status",
          "indexStatus",
          "role",
          "userRole",
          "_id",
        ];
        const keys = preferred.filter((key) =>
          rows.some((row) => asRecord(row)?.[key] !== undefined),
        );
        if (keys.length > 0)
          this.table(
            rows.map((row) => asRecord(row) ?? {}),
            keys,
          );
        else process.stdout.write(`${clean(JSON.stringify(value, null, 2))}\n`);
      }
      if (record?.scanLimited === true)
        this.info(
          "Only your newest tickets were checked, so older matches may be missing.",
        );
      if (typeof record?.total === "number")
        this.info(
          `Showing ${rows.length} of ${record.total}. Use --offset and --limit for more.`,
        );
      if (record?.nextCursor !== undefined && record.nextCursor !== null) {
        this.info(`Next page: --cursor ${JSON.stringify(record.nextCursor)}`);
      }
      if (record?.hasMore === true && record.nextCursor == null)
        this.info(
          `Showing ${rows.length}. More results are available; use --offset and --limit for more.`,
        );
      return;
    }
    process.stdout.write(
      `${clean(JSON.stringify(value, null, 2) ?? "null")}\n`,
    );
  }

  table(rows: Record<string, unknown>[], keys: string[]): void {
    const cell = (value: unknown) =>
      clean(String(value ?? "—"))
        .replace(/\s+/g, " ")
        .slice(0, 90);
    const widths = keys.map((key) =>
      Math.max(key.length, ...rows.map((row) => cell(row[key]).length)),
    );
    const line = (row: Record<string, unknown>) =>
      keys
        .map((key, i) => cell(row[key]).padEnd(widths[i]))
        .join("  ")
        .trimEnd();
    process.stdout.write(
      this.color(line(Object.fromEntries(keys.map((key) => [key, key]))), 1) +
        "\n",
    );
    rows.forEach((row) => process.stdout.write(`${line(row)}\n`));
  }

  /** Whether ask() and confirm() can prompt the user. */
  get interactive(): boolean {
    return !this.json && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  async ask(question: string, fallback?: string): Promise<string> {
    if (!this.interactive)
      throw new Error(
        `The CLI cannot ask for "${question}" with --json or without a terminal. Pass it as an argument instead.`,
      );
    const input = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = (
        await input.question(
          `${clean(question)}${fallback ? ` (${clean(fallback)})` : ""}: `,
        )
      ).trim();
      if (!answer && fallback) return fallback;
      if (!answer) throw new Error("A value is required.");
      return answer;
    } finally {
      input.close();
    }
  }

  /** Read a secret from the terminal without echoing it. */
  async secret(question: string): Promise<string> {
    if (!process.stdin.isTTY || !process.stderr.isTTY)
      throw new Error(
        "This command needs a terminal to read the key. Pipe it with --stdin instead.",
      );
    process.stderr.write(`${clean(question)}: `);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    try {
      return await new Promise<string>((resolve, reject) => {
        let value = "";
        const onData = (chunk: string) => {
          for (const char of chunk) {
            switch (char) {
              case "\r":
              case "\n":
                stdin.off("data", onData);
                process.stderr.write("\n");
                resolve(value.trim());
                return;
              case "\u0003":
                stdin.off("data", onData);
                process.stderr.write("\n");
                reject(new Error("Cancelled."));
                return;
              case "\u007f":
              case "\b":
                value = value.slice(0, -1);
                break;
              default:
                // Drop other control characters such as Ctrl-D or escapes.
                if (char >= " ") value += char;
            }
          }
        };
        stdin.on("data", onData);
      });
    } finally {
      stdin.setRawMode(false);
      stdin.pause();
    }
  }

  /** Read one secret line from standard input for non-interactive use. */
  async readStdin(): Promise<string> {
    if (process.stdin.isTTY)
      throw new Error("--stdin expects the key to be piped in.");
    let value = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) value += chunk;
    return singleSecretLine(value);
  }

  async confirm(message: string, yes = false): Promise<void> {
    if (yes) return;
    if (!this.interactive)
      throw new Error(
        `${message} Pass --yes to confirm; the CLI cannot ask with --json or without a terminal.`,
      );
    const answer = await this.ask(`${message} [y/N]`, "n");
    if (!/^y(es)?$/i.test(answer)) throw new Error("Cancelled.");
  }
}

/** The one non-empty line of piped input; anything more is refused. */
export function singleSecretLine(input: string): string {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length > 1)
    throw new Error("--stdin expects exactly one line containing the key.");
  return lines[0] ?? "";
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function integer(
  value: string,
  minimum = 1,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const result = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(result) ||
    result < minimum ||
    result > maximum
  ) {
    throw new Error(`Expected an integer between ${minimum} and ${maximum}.`);
  }
  return result;
}
