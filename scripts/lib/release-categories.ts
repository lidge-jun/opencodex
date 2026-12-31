export type AssociatedPullRequest = {
  number: number;
  title: string;
  author: string;
  labels: string[];
  merged: boolean;
};

export const CATEGORY_ORDER = [
  "New Features",
  "Bug Fixes",
  "Documentation",
  "Chores",
  "Other Changes",
];

function categoryRank(title: string): number {
  const rank = CATEGORY_ORDER.indexOf(title);
  return rank === -1 ? CATEGORY_ORDER.length : rank;
}

export function compareCategories(a: string, b: string): number {
  return categoryRank(a) - categoryRank(b);
}

const RELEASE_METADATA_COMMIT =
  /^(?:release|chore\(release\)):\s*v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*$/i;
const RELEASE_VERSION = /^v?\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?$/;

export function isReleaseMetadataCommit(subject: string): boolean {
  return RELEASE_METADATA_COMMIT.test(subject.trim());
}

export function isPrereleaseVersion(version: string): boolean {
  return RELEASE_VERSION.exec(version.trim())?.[1] !== undefined;
}

export function categoryForTitle(title: string): string {
  const conventional = /^([a-z]+)(?:\([^)]+\))?!?:\s*/i.exec(title.trim());
  switch (conventional?.[1]?.toLowerCase()) {
    case "feat":
      return "New Features";
    case "fix":
      return "Bug Fixes";
    case "docs":
      return "Documentation";
    case "chore":
    case "build":
    case "ci":
    case "test":
      return "Chores";
    default:
      return "Other Changes";
  }
}

export function categoryForPull(pr: AssociatedPullRequest): string {
  const labels = new Set(pr.labels.map(label => label.toLowerCase()));
  if (labels.has("enhancement")) return "New Features";
  if (labels.has("bug")) return "Bug Fixes";
  if (labels.has("documentation")) return "Documentation";
  if (labels.has("chore")) return "Chores";
  return categoryForTitle(pr.title);
}
