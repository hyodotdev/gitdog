import type { Doc } from "../../convex/_generated/dataModel";

/** The features a repository runs. Their own options do not count. */
export function enabledFeatures(settings: Doc<"repositories">["settings"]) {
  const features = {
    issueAssistant: settings.issueAssistantEnabled,
    discussionAssistant: settings.discussionAssistantEnabled,
    pullRequestReviews: settings.pullRequestReviewsEnabled === true,
  };
  return (Object.keys(features) as (keyof typeof features)[]).filter(
    (feature) => features[feature],
  );
}
