import type { convexTest } from "convex-test";
import type { FunctionArgs, FunctionReference } from "convex/server";
import { vi } from "vitest";

type TestBackend = ReturnType<typeof convexTest>;

// Taken before a test installs fake timers.
const realSetTimeout = globalThis.setTimeout;

/** Observe the same pinned transaction clock as the mutation under test. */
export async function mutationWithTime<
  Ref extends FunctionReference<"mutation", "public" | "internal">,
>(t: TestBackend, reference: Ref, args: FunctionArgs<Ref>) {
  return await t.run(async (ctx) => ({
    now: Date.now(),
    result: await ctx.runMutation(reference, args),
  }));
}

/** Advance only after current work settles, so watchdogs cannot overtake it. */
export async function runNextScheduledFunctions(
  t: TestBackend,
): Promise<boolean> {
  await t.finishInProgressScheduledFunctions();
  const next = await t.run(async (ctx) => {
    const jobs = await ctx.db.system.query("_scheduled_functions").collect();
    return jobs
      .filter((job) => job.state.kind === "pending")
      .sort((a, b) => a.scheduledTime - b.scheduledTime)[0];
  });
  if (!next) return false;
  await vi.advanceTimersByTimeAsync(
    Math.max(1, Math.ceil(next.scheduledTime - Date.now())),
  );
  await t.finishInProgressScheduledFunctions();
  return true;
}

export async function drainScheduledFunctions(t: TestBackend): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (!(await runNextScheduledFunctions(t))) return;
  }
  throw new Error("Scheduled work did not settle within 1,000 batches");
}

/**
 * Advance the clock, then finish everything that is due, including the work it
 * schedules for right away. Real work, such as the first import of a module,
 * can outlast the advance, so time moves on slowly until nothing due is left.
 */
export async function runScheduledFunctionsFor(
  t: TestBackend,
  durationMs: number,
): Promise<void> {
  await vi.advanceTimersByTimeAsync(durationMs);
  const isWorkDue = async () =>
    await t.run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").collect();
      return jobs.some(
        ({ state, scheduledTime }) =>
          state.kind === "inProgress" ||
          (state.kind === "pending" && scheduledTime <= Date.now()),
      );
    });
  while (await isWorkDue()) {
    await new Promise((resolve) => realSetTimeout(resolve, 1));
    await vi.advanceTimersByTimeAsync(10);
  }
}
