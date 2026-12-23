import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The only deployment these runners touch; never production.
export const deployment = "fortunate-chihuahua-679";
const root = path.resolve(import.meta.dirname, "..");
// Created before any paid call, so a bad path cannot lose a report.
const logRoot = path.resolve(
  process.env.GITDOG_E2E_LOG_DIR ?? path.join(tmpdir(), "gitdog-e2e"),
);
mkdirSync(logRoot, { recursive: true });

/**
 * A temporary copy of the backend that adds helpers from e2e/convex and runs
 * them on the development deployment. Call close() however the run ends: it
 * deploys the clean backend again and deletes the copy.
 */
export function createDevWorkspace(name: string, helpers: string[]) {
  const workspace = mkdtempSync(
    path.join(path.dirname(root), `.gitdog-${name}-`),
  );
  const helperDir = path.join(workspace, "convex/e2eSupport");
  const envFile = path.join(workspace, ".env.local");
  const env = { ...process.env };
  delete env.CONVEX_DEPLOY_KEY;
  let deployed = false;

  try {
    for (const file of [
      "package.json",
      "bun.lock",
      "convex.json",
      "tsconfig.json",
    ])
      if (existsSync(path.join(root, file)))
        cpSync(path.join(root, file), path.join(workspace, file));
    cpSync(path.join(root, "convex"), path.join(workspace, "convex"), {
      recursive: true,
    });
    symlinkSync(
      path.join(root, "node_modules"),
      path.join(workspace, "node_modules"),
      "dir",
    );
    mkdirSync(helperDir);
    for (const helper of helpers)
      writeFileSync(
        path.join(helperDir, helper),
        readFileSync(path.join(root, "e2e/convex", helper), "utf8").replaceAll(
          '"../../convex/',
          '"../',
        ),
      );
    writeFileSync(
      envFile,
      `CONVEX_DEPLOYMENT=dev:${deployment}\nVITE_CONVEX_URL=https://${deployment}.convex.cloud\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }

  const convex = (args: string[], timeout: number) =>
    execFileSync("bunx", ["convex", ...args], {
      cwd: workspace,
      env,
      encoding: "utf8",
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const deploy = () => {
    deployed = true;
    convex(
      ["dev", "--once", "--tail-logs", "disable", "--env-file", envFile],
      300_000,
    );
  };

  return {
    convexDir: path.join(workspace, "convex"),
    deploy,
    /** Runs a function of e2e/convex, named "file:function". */
    call<T>(name: string, args: unknown, timeout = 300_000): T {
      const output = convex(
        [
          "run",
          `e2eSupport/${name}`,
          JSON.stringify(args),
          "--deployment",
          deployment,
        ],
        timeout,
      );
      // The CLI prints nothing for a function that returns null.
      return JSON.parse(output || "null");
    },
    close() {
      try {
        if (deployed) {
          rmSync(helperDir, { recursive: true, force: true });
          deploy();
        }
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  };
}

/** What a failed command said; its command line can hold a whole diff. */
export function failureText(error: unknown, limit = 2000): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text =
    typeof stderr === "string" && stderr.trim()
      ? stderr.trim()
      : error instanceof Error
        ? error.message
        : String(error);
  return text.slice(-limit);
}

export function writeReport(name: string, report: unknown): void {
  const file = path.join(logRoot, `${name}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  console.log(`Report: ${file}`);
}
