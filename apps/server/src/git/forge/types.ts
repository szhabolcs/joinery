/**
 * The seam between Joinery and a code host: everything that talks to
 * GitHub, GitLab or Gitea lives behind `Forge`. Every method follows one
 * rule: a missing or unauthenticated host CLI is data ("unavailable", `null`),
 * never a thrown error — callers never wrap these in a try/catch to stay up.
 * Pick an implementation with `forgeFor(repo)`.
 */
import type { ForgeUnavailableReason, Pull, PullDetail, PullStack, PullState } from '@joinery/core';

export type ForgeOptions = { cwd: string };

/**
 * `Pull` from `@joinery/core` plus the description and page link, so a review
 * opened from the list has its PR in full at once. Those two stay on the
 * server (`GET /pulls` drops them). `reviewId` is always `null` here — the
 * route fills it from the DB.
 */
export type PullSummary = Pull & {
  /** Markdown, empty when there is none; absent only in a list stored before 0.7.4. */
  body?: string;
  url?: string | null;
};

export type ListOpenPullsResult = {
  /**
   * Whether the forge could be asked at all — `false` means "not installed",
   * "not authenticated" or "unsupported remote", which the UI renders as a
   * one-line note, distinct from `true` with an empty `pulls` array ("asked,
   * there just aren't any open PRs").
   */
  available: boolean;
  pulls: PullSummary[];
  /** Why `available` is false, when known; the UI picks its note from it. */
  unavailableReason?: ForgeUnavailableReason;
  /** The origin host `unavailableReason` refers to. */
  unavailableHost?: string | null;
  /**
   * The repo's open stacked PRs, stored with the pulls by the poller. Absent
   * when the forge has no stacks feature (or it isn't enabled there).
   * Members' `title`/`reviewId` are filled at read time, not stored.
   */
  stacks?: StoredStack[];
};

/** A stack as stored: `PullStack` before the route fills in titles and reviews. */
export type StoredStack = Omit<PullStack, 'pulls'> & { pulls: Omit<PullStack['pulls'][number], 'title' | 'reviewId'>[] };

/** What `searchPulls` returns: `ListOpenPullsResult`'s availability fields around search hits. */
export type SearchPullsResult = Omit<ListOpenPullsResult, 'pulls'> & { pulls: PullSearchHit[] };

export type ResolvedPr = {
  headRefName: string;
  baseRefName: string;
};

export type MergedPrCommits = { mergeCommit: string; headRefOid: string };

/** One pull hit from `searchPulls`, before the route maps `slug` back to a Joinery repo. */
export type PullSearchHit = {
  /** `owner/name`, lowercased. */
  slug: string;
  number: number;
  title: string;
  state: PullState;
  authorLogin: string | null;
  updatedAt: string;
  updatedAtUnix: number;
};

export interface Forge {
  /** `'none'`: the repo's remote isn't a supported host; every call reports unavailable. */
  readonly kind: 'github' | 'gitlab' | 'gitea' | 'none';
  /** The host CLI the user needs, for error messages. */
  readonly cli: string;
  /** What to tell the user when a pull can't be resolved. */
  readonly setupHint: string;

  /** Where a fetch finds pull `prNumber`'s head (a refspec source), or `null` if the host has none. */
  pullHeadRef(prNumber: number): string | null;
  /** The authenticated user's login, or `null` if unknown. */
  currentLogin(cwd: string): Promise<string | null>;

  /** The open pull for `branch`, or `null` — only open ones, so a reused branch name never binds an old pull. */
  findOpenPrNumberForBranch(branch: string, options: ForgeOptions): Promise<number | null>;
  /** Open, same-repo pulls, description included, with CI and `reviewRequested` derived against `login`. */
  listOpenPulls(options: ForgeOptions & { login: string | null }): Promise<ListOpenPullsResult>;
  /** Pulls of any state across `repos` (`slug` = `owner/name`, `cwd` = a clone to run the CLI in). */
  searchPulls(
    query: string,
    repos: readonly { slug: string; cwd: string }[],
  ): Promise<SearchPullsResult>;
  /** A pull number's real head/base branch names. */
  resolvePr(prNumber: number, options: ForgeOptions): Promise<ResolvedPr | null>;
  /** Merge commit and head of a *merged* pull; `null` if not merged or on any failure. */
  viewMergedPrCommits(prNumber: number, options: ForgeOptions): Promise<MergedPrCommits | null>;
  /** One pull in full (description, state, CI, size), any state. */
  viewPull(prNumber: number, options: ForgeOptions): Promise<PullDetail | null>;
  /**
   * The repo's open stacked PRs, or `null` when the host has no stacks
   * feature, it isn't enabled for the repo, or the CLI can't be asked.
   * Never inferred from base/head chains: only stacks the host reports.
   */
  listStacks(options: ForgeOptions): Promise<StoredStack[] | null>;
}
