import { describe, expect, it } from "vitest";

import crons from "../../../convex/crons";

describe("recovery crons", () => {
  // An action cron needs a second function call just to find out there is
  // nothing to do. These only read and schedule, so they run as mutations.
  it("runs the GitHub recovery scans as mutations", () => {
    for (const name of [
      "recover-restored-repository-indexes",
      "recover-repository-removal-jobs",
      "recover-installation-access-removals",
      "recover-installation-webhook-attestations",
      "recover-repository-access-reconciliations",
    ]) {
      expect(crons.crons[name]?.name, name).toMatch(
        /^github\/internalMutation:/,
      );
    }
  });

  // Both only restart work that normally continues on its own schedule.
  it("runs the backstop scans every 15 minutes", () => {
    for (const name of [
      "recover-stale-repository-indexes",
      "recover-stalled-disconnect-cleanups",
    ]) {
      expect(crons.crons[name]?.schedule, name).toEqual({
        type: "interval",
        minutes: 15,
      });
    }
  });
});
