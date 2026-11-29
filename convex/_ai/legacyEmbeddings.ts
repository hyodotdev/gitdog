/**
 * Gitdog no longer creates embeddings. These identities remain for code and
 * tests that still handle stored vectors and embedding-era fields.
 */
export {
  EmbeddingProviderError,
  type EmbeddingDataProvenance,
  type EmbeddingPolicy,
  type EmbeddingRoute,
} from "./embeddings";

export const EMBEDDING_DIMENSIONS = 1536 as const;
