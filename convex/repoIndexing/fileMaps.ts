import type { Doc } from "../_generated/dataModel";

// A stored map whose path left the tree keeps its row, marked with this
// version, until the generation's cleanup deletes it with its chunks.
export const REMOVED_FILE_MAP_VERSION = -1;

/** Whether a file map is still part of the repository's tree. */
export function isCurrentFileMap(fileMap: Doc<"repoFileMap">): boolean {
  return fileMap.indexVersion !== REMOVED_FILE_MAP_VERSION;
}
