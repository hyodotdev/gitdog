import { randomUUID } from "node:crypto";
import { GENERATION_MODEL, USER_KEY_MODELS } from "../convex/_ai/config";
import {
  createDevWorkspace,
  deployment,
  failureText,
  writeReport,
} from "./devWorkspace";

// Sends every model Gitdog can run (or the ids given as arguments) the request
// shapes it relies on. Real provider calls on the development deployment, a
// few cents in all. Run it before moving to a new model.
type Model = {
  provider: "anthropic" | "openai";
  modelId: string;
  name: string;
  effort: string;
};
type Step = { step: string; ok: boolean; [detail: string]: unknown };

const only = process.argv.slice(2);
const models = new Map<string, Model>();
for (const provider of ["anthropic", "openai"] as const) {
  for (const model of [
    ...(provider === "anthropic" ? [GENERATION_MODEL] : []),
    ...USER_KEY_MODELS[provider].map((m) => ({
      ...m,
      effort: m.defaultEffort,
    })),
  ])
    if (
      !models.has(model.modelId) &&
      (only.length === 0 || only.includes(model.modelId))
    )
      models.set(model.modelId, {
        provider,
        modelId: model.modelId,
        name: model.name,
        effort: model.effort,
      });
}

const missing = only.filter((id) => !models.has(id));
if (missing.length > 0)
  throw new Error(
    `Not in GENERATION_MODEL or USER_KEY_MODELS: ${missing.join(", ")}`,
  );

const report: Record<string, unknown> = { deployment };
const dev = createDevWorkspace("model-check", ["modelCheck.ts"]);
try {
  dev.deploy();
  for (const model of models.values()) {
    const steps = dev.call<Step[]>("modelCheck:checkModel", model);
    report[model.modelId] = steps;
    for (const { step, ok, ...detail } of steps) {
      console.log(
        `${ok ? "ok  " : "FAIL"} ${model.modelId}: ${step} ${JSON.stringify(detail)}`,
      );
      if (!ok) process.exitCode = 1;
    }
  }
} catch (error) {
  report.error = failureText(error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  try {
    dev.close();
  } catch (error) {
    report.cleanupError = failureText(error);
    console.error(report.cleanupError);
    process.exitCode = 1;
  }
  writeReport(`model-check-${randomUUID()}`, report);
}
