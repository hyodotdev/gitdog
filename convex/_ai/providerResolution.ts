import { userKeyModel } from "./config";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import {
  decryptProviderKey,
  ProviderKeyEncryptionError,
  type KeyProvider,
} from "../providerApiKeys/crypto";
import {
  getDefaultAiModel,
  type AiProvider,
  type ChatCompletionOptions,
  type ChatCompletionResult,
  type ChatMessage,
} from "./model";
import { providerOrder } from "../providerApiKeys/priority";
import { isUsableProviderKey } from "../providerApiKeys/usability";
import { ChatProviderRequestError } from "./providerErrors";
import {
  ClaudeProvider,
  CreditFallbackProvider,
  OpenAIProvider,
} from "./providers";

const PROVIDER_NAMES: Record<KeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
};

export type UserApiKeyErrorCode =
  | "invalid"
  | "no_model_access"
  | "out_of_credit"
  | "rate_limited"
  | "removed"
  | "unavailable"
  | "unreadable"
  | "service_unavailable";

function userKeyMessage(code: UserApiKeyErrorCode, provider: KeyProvider) {
  const name = PROVIDER_NAMES[provider];
  switch (code) {
    case "invalid":
      return `Your ${name} API key was rejected. Replace or remove it in Gitdog settings.`;
    case "no_model_access":
      return `Your ${name} API key cannot use the model it is set to. Choose another model in Gitdog settings.`;
    case "out_of_credit":
      return `Your ${name} API key is out of credit. Add credit with ${name} or replace the key in Gitdog settings.`;
    case "rate_limited":
      return `Your ${name} API key hit its rate limit. Try again shortly.`;
    case "removed":
      return "This request started on your own API key, which has been removed. Add a key again in Gitdog settings.";
    case "unavailable":
      return `Your ${name} API key is no longer available. Add it again in Gitdog settings.`;
    case "unreadable":
      return `Your ${name} API key can no longer be read. Enter it again in Gitdog settings.`;
    case "service_unavailable":
      return "Gitdog can't use saved API keys right now. Try again shortly.";
  }
}

/** A failure of the user's own key. Gitdog never retries it on its own key. */
export class UserApiKeyError extends ChatProviderRequestError {
  constructor(
    readonly code: UserApiKeyErrorCode,
    readonly keyProvider: KeyProvider,
    base?: ChatProviderRequestError,
  ) {
    super(
      userKeyMessage(code, keyProvider),
      base?.billingOutcome ?? "not_billed",
      // A key that is rejected, missing or refused its model may still fall
      // back to the user's other key.
      code === "invalid" || code === "unavailable" || code === "no_model_access"
        ? { ...base?.options, unavailable: true }
        : (base?.options ?? {}),
    );
    this.name = "UserApiKeyError";
  }
}

class UserKeyProvider implements AiProvider {
  readonly keySource = "user" as const;
  constructor(
    private readonly ctx: ActionCtx,
    private readonly userId: Id<"users">,
    private readonly keyProvider: KeyProvider,
    private readonly inner: AiProvider,
    // The saved key this provider decrypted (its iv changes on every save),
    // so failures and successes are reported against that key only.
    private readonly keyIv: string,
  ) {}
  get name() {
    return this.inner.name;
  }
  get modelId() {
    return this.inner.modelId;
  }
  get providerId() {
    return this.inner.providerId;
  }

  private async recordFailure(
    code: "invalid" | "out_of_credit" | "rate_limited",
    httpStatus?: number,
  ) {
    try {
      await this.ctx.runMutation(
        internal.providerApiKeys.internalMutation.recordKeyFailure,
        {
          userId: this.userId,
          provider: this.keyProvider,
          code,
          httpStatus,
          keyIv: this.keyIv,
        },
      );
    } catch {
      /* Best effort: the request already failed with an actionable error. */
    }
  }

  async chat(
    messages: ChatMessage[],
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionResult> {
    const requestStartedAt = Date.now();
    try {
      const result = await this.inner.chat(messages, options);
      // Reported on every success: another action may have recorded a
      // failure on this key meanwhile. The mutation only reads when the key
      // is already healthy.
      try {
        await this.ctx.runMutation(
          internal.providerApiKeys.internalMutation.markKeyWorking,
          {
            userId: this.userId,
            provider: this.keyProvider,
            keyIv: this.keyIv,
            requestStartedAt,
          },
        );
      } catch {
        /* Best effort: the next success tries again. */
      }
      return result;
    } catch (error) {
      if (!(error instanceof ChatProviderRequestError)) throw error;
      const status = error.httpStatus;
      switch (true) {
        case status === 401 || status === 403:
          await this.recordFailure("invalid", status);
          throw new UserApiKeyError("invalid", this.keyProvider, error);
        case error.options.modelUnavailable === true:
          throw new UserApiKeyError("no_model_access", this.keyProvider, error);
        case error.options.creditExhausted === true:
          await this.recordFailure("out_of_credit", status);
          throw new UserApiKeyError("out_of_credit", this.keyProvider, error);
        case status === 429:
          await this.recordFailure("rate_limited", status);
          throw new UserApiKeyError("rate_limited", this.keyProvider, error);
        default:
          throw error;
      }
    }
  }
}

let missingEncryptionKeyLogged = false;
function logMissingEncryptionKeyOnce() {
  if (missingEncryptionKeyLogged) return;
  missingEncryptionKeyLogged = true;
  console.error(
    "[ProviderKeys] BYOK_ENCRYPTION_KEY is missing, invalid or not the key saved keys use; saved keys cannot be used",
  );
}

async function userKeyLeaf(
  ctx: ActionCtx,
  row: Doc<"providerApiKeys">,
): Promise<AiProvider | "unreadable" | "service_unavailable"> {
  let apiKey: string;
  try {
    apiKey = await decryptProviderKey(row);
  } catch (error) {
    // A server-side encryption problem says nothing about the provider key,
    // so the saved status is left unchanged; the owner is told once.
    if (!(error instanceof ProviderKeyEncryptionError)) throw error;
    if (error.kind === "not_configured") {
      logMissingEncryptionKeyOnce();
      return "service_unavailable";
    }
    try {
      await ctx.runMutation(
        internal.providerApiKeys.internalMutation.noteUnreadableKey,
        { userId: row.userId, provider: row.provider, keyIv: row.iv },
      );
    } catch {
      /* Best effort: the request still fails with an actionable error. */
    }
    return "unreadable";
  }
  // The owner's model and effort, or the current default; the provider bills
  // this usage.
  const model = userKeyModel(row.provider, row.modelId, row.effort);
  return new UserKeyProvider(
    ctx,
    row.userId,
    row.provider,
    row.provider === "anthropic"
      ? new ClaudeProvider(apiKey, undefined, model)
      : new OpenAIProvider(apiKey, model),
    row.iv,
  );
}

/**
 * Pick the provider for generation billed to `userId` (the repository
 * owner). Saved keys always win; when keys are saved but none is usable the
 * request fails instead of falling back to Gitdog's keys. With one working
 * key only that key runs. With two, the owner's chosen key runs first and
 * the other takes over when it runs out of credit or is rejected.
 */
export async function resolveGenerationProvider(
  ctx: ActionCtx,
  args: { userId: Id<"users">; ticketActionId?: Id<"ticketActions"> },
): Promise<AiProvider> {
  const [savedRows, primaryProvider, action] = await Promise.all([
    ctx.runQuery(internal.providerApiKeys.internalQuery.getEncryptedKeys, {
      userId: args.userId,
    }),
    ctx.runQuery(internal.providerApiKeys.internalQuery.getPrimaryProvider, {
      userId: args.userId,
    }),
    args.ticketActionId
      ? ctx.runQuery(internal.ticketActions.internalQuery.getById, {
          actionId: args.ticketActionId,
        })
      : null,
  ]);
  // In the owner's order, so a failure names the key that would run first.
  const order = providerOrder(primaryProvider);
  const rows = [...savedRows].sort(
    (a, b) => order.indexOf(a.provider) - order.indexOf(b.provider),
  );
  if (rows.length === 0) {
    if (action?.aiKeySource === "user")
      throw new UserApiKeyError("removed", "anthropic");
    return getDefaultAiModel();
  }
  const encryption = await ctx.runQuery(
    internal.providerApiKeys.internalQuery.getEncryptionState,
    {},
  );
  if (!encryption.ok) {
    logMissingEncryptionKeyOnce();
    throw new UserApiKeyError("service_unavailable", rows[0].provider);
  }
  const now = Date.now();
  const leaves = new Map<KeyProvider, AiProvider>();
  let unreadable: KeyProvider | undefined;
  let serviceUnavailable = false;
  for (const row of rows) {
    if (!isUsableProviderKey(row, now)) continue;
    const leaf = await userKeyLeaf(ctx, row);
    if (leaf === "unreadable") unreadable ??= row.provider;
    else if (leaf === "service_unavailable") serviceUnavailable = true;
    else leaves.set(row.provider, leaf);
  }
  const [first, second] = order.map((provider) => leaves.get(provider));
  if (first && second) return new CreditFallbackProvider(first, second);
  const only = first ?? second;
  if (only) return only;
  if (serviceUnavailable)
    throw new UserApiKeyError("service_unavailable", rows[0].provider);
  if (unreadable) throw new UserApiKeyError("unreadable", unreadable);
  const outOfCredit = rows.find((row) => row.status === "out_of_credit");
  if (outOfCredit)
    throw new UserApiKeyError("out_of_credit", outOfCredit.provider);
  throw new UserApiKeyError("invalid", rows[0].provider);
}

/**
 * Where a review Claude's safety filter declined may run instead: the owner's
 * OpenAI key when it is their second key. Gitdog's own key, a single key, or
 * OpenAI first has none.
 */
export function declineFallback(provider: AiProvider): AiProvider | undefined {
  return provider instanceof CreditFallbackProvider &&
    provider.primary.providerId === "anthropic" &&
    provider.fallback.providerId === "openai"
    ? provider.fallback
    : undefined;
}

export function usesUserKey(provider: AiProvider): boolean {
  return provider.keySource === "user";
}
