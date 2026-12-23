/**
 * Learning extraction from user interactions
 */

import type { AiProvider } from "../model";
import { readJsonObject } from "../utils";
import { LEARNING_EXTRACTION_PROMPT } from "./prompts";

export interface LearningExtractionResult {
  hasLearning: boolean;
  learning: string | null;
  confidence: number;
  sourceType: "comment" | "link" | "correction";
}

export interface ExtractLearningOptions {
  userMessage: string;
  previousResponse?: string;
  beforeProviderCall?: () => Promise<void>;
  provider: AiProvider;
}

/**
 * Extract learning from a user message
 */
export async function extractLearning(
  options: ExtractLearningOptions,
): Promise<{
  result: LearningExtractionResult;
  usage?: { promptTokens: number; completionTokens: number };
}> {
  const provider = options.provider;

  // Filled in one pass, so text inside either message is never a placeholder.
  const values: Record<string, string> = {
    "{userMessage}": options.userMessage,
    "{previousResponse}": options.previousResponse || "(none)",
  };
  const prompt = LEARNING_EXTRACTION_PROMPT.replace(
    /\{(?:userMessage|previousResponse)\}/g,
    (placeholder) => values[placeholder],
  );

  await options.beforeProviderCall?.();
  const result = await provider.chat([{ role: "user", content: prompt }], {
    // Thinking is always on and counts toward the limit.
    maxTokens: 2000,
    temperature: 0.3,
    billingLabel: "learning-extract",
  });

  // Parse the JSON response
  try {
    const parsed = readJsonObject(result.content) as
      LearningExtractionResult | undefined;
    if (!parsed) throw new Error("No JSON object in the response");

    return {
      result: {
        hasLearning: parsed.hasLearning && parsed.confidence >= 0.7,
        learning: parsed.learning,
        confidence: parsed.confidence,
        sourceType: parsed.sourceType || "comment",
      },
      usage: result.usage
        ? {
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
          }
        : undefined,
    };
  } catch {
    console.error("[extractLearning] Failed to parse response");
    return {
      result: {
        hasLearning: false,
        learning: null,
        confidence: 0,
        sourceType: "comment",
      },
      usage: result.usage
        ? {
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
          }
        : undefined,
    };
  }
}

/**
 * Check if a message might contain a teaching (quick heuristic check)
 * Used to avoid unnecessary AI calls
 */
export function mightContainTeaching(message: string): boolean {
  const lowerMessage = message.toLowerCase();

  // Teaching indicators
  const teachingPatterns = [
    // English
    "always",
    "never",
    "don't",
    "do not",
    "should",
    "must",
    "prefer",
    "instead",
    "correct",
    "wrong",
    "actually",
    "in this repo",
    "in this project",
    "we use",
    "we call",
    "convention",
    "guideline",
    "remember",
    "note that",
    "fyi",
    "for future",
    // Korean
    "항상",
    "절대",
    "하지마",
    "하지 마",
    "해줘",
    "해 줘",
    "이렇게",
    "저렇게",
    "틀렸",
    "아니야",
    "아니",
    "맞아",
    "우리는",
    "이 프로젝트",
    "이 레포",
    "규칙",
    "컨벤션",
    "참고",
    "기억",
    // Links (high signal for teaching)
    "github.com",
    "http",
  ];

  return teachingPatterns.some((pattern) => lowerMessage.includes(pattern));
}
