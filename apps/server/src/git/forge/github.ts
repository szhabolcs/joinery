/**
 * The GitHub `Forge`: PR discovery via the `gh` CLI. Every function here follows the same
 * rule: a missing or unauthenticated `gh` is data ("no PR known", "gh
 * unavailable"), never a thrown error — the caller never has to wrap these
 * in a try/catch to stay up.
 */
import { z } from 'zod';
import type { CiStatus, PullDetail } from '@joinery/core';
import { cliUnavailable, runCli, unavailableFields } from './cli.ts';
import type {
  Forge,
  ForgeOptions,
  ListOpenPullsResult,
  MergedPrCommits,
  PullSearchHit,
  PullSummary,
  ResolvedPr,
  SearchPullsResult,
  StoredStack,
} from './types.ts';

/** Run `gh` (see `runCli`): stdout on exit 0, `null` on anything else, including a host known to lack `gh`. */
function runGh(args: readonly string[], cwd: string, options?: { readonly quiet?: boolean }): Promise<string | null> {
  return runCli('gh', args, cwd, options);
}

type BaseRepo = { host: string; owner: string; name: string };

/** cwd -> the repo `gh` picks for that clone, so most GraphQL calls cost no extra lookup. Only successes are kept. */
const baseRepos = new Map<string, { repo: BaseRepo; at: number }>();
/** Short enough that a `gh repo set-default` or a changed remote is picked up without a restart. */
const BASE_REPO_TTL_MS = 2 * 60_000;

/**
 * The repo `gh pr …` would use in `cwd`. Asked of `gh` rather than read from
 * the origin, so SSH host aliases, `gh repo set-default` and Enterprise hosts
 * resolve the same way for `gh api graphql`, which takes them explicitly.
 */
async function baseRepoOf(cwd: string): Promise<BaseRepo | null> {
  const cached = baseRepos.get(cwd);
  if (cached !== undefined && Date.now() - cached.at < BASE_REPO_TTL_MS) return cached.repo;
  const stdout = await runGh(['repo', 'view', '--json', 'url'], cwd);
  if (stdout === null) return null;
  try {
    const url = new URL(z.object({ url: z.string() }).parse(JSON.parse(stdout)).url);
    const [owner, name] = url.pathname.split('/').filter((part) => part !== '');
    if (owner === undefined || name === undefined) return null;
    const repo = { host: url.host, owner, name };
    baseRepos.set(cwd, { repo, at: Date.now() });
    return repo;
  } catch {
    return null;
  }
}

/** One GraphQL query against `cwd`'s repo (`$owner`/`$name` filled in); `repository` from the answer, else `null`. */
async function queryRepository(query: string, variables: readonly string[], cwd: string): Promise<unknown> {
  const repo = await baseRepoOf(cwd);
  if (repo === null) return null;
  const stdout = await runGh(
    [
      'api',
      'graphql',
      '--hostname',
      repo.host,
      '-f',
      `owner=${repo.owner}`,
      '-f',
      `name=${repo.name}`,
      ...variables,
      '-f',
      `query=${query}`,
    ],
    cwd,
  );
  if (stdout === null) return null;
  try {
    const parsed = z.object({ data: z.object({ repository: z.unknown() }) }).safeParse(JSON.parse(stdout));
    return parsed.success ? (parsed.data.data.repository ?? null) : null;
  } catch {
    return null;
  }
}

const prForBranchSchema = z.object({ number: z.number().int().positive(), state: z.string() });

/**
 * Resolve the open PR number for `branch`, or `null` if there isn't one (or
 * `gh` isn't installed/authenticated). Never throws: a missing/unauthed
 * `gh` is equivalent to "no PR known yet", not an engine error.
 *
 * `gh pr view <branch>` falls back to the branch's most recent merged or
 * closed PR when none is open, so the state is checked here — otherwise a
 * reused branch name would bind to an old, unrelated PR. The `--` keeps a
 * branch name from being read as a flag.
 */
async function findOpenPrNumberForBranch(
  branch: string,
  options: ForgeOptions,
): Promise<number | null> {
  const stdout = await runGh(['pr', 'view', '--json', 'number,state', '--', branch], options.cwd, { quiet: true });
  if (stdout === null) return null;
  try {
    const parsed = prForBranchSchema.safeParse(JSON.parse(stdout));
    return parsed.success && parsed.data.state === 'OPEN' ? parsed.data.number : null;
  } catch {
    return null;
  }
}

/** GitHub's own roll-up of a commit's checks, as its PR page shows it; `null` when there are none. */
export function deriveCiStatus(state: string | null | undefined): CiStatus | null {
  switch (state) {
    case 'SUCCESS':
      return 'passing';
    case 'FAILURE':
    case 'ERROR':
      return 'failing';
    case 'PENDING':
    case 'EXPECTED':
      return 'pending';
    default:
      return null;
  }
}

/**
 * True when the local `gh` login is among the requested reviewers; when the
 * login isn't known yet (cold cache / no `gh`), true iff anyone was
 * requested — better a false positive nudge than silently hiding it.
 */
export function deriveReviewRequested(
  requests: readonly { login?: string | undefined }[],
  login: string | null,
): boolean {
  if (login === null) return requests.length > 0;
  return requests.some((r) => r.login === login);
}

/**
 * What the list and a single PR both read. CI is only the head commit's
 * rolled-up `state`: the individual checks (what `gh pr list --json
 * statusCheckRollup` fetches) push a large repo's list past GitHub's 10 s
 * limit, and nothing here shows them.
 */
const PULL_FIELDS = `
  number title body url state isDraft updatedAt
  headRefName headRefOid baseRefName
  additions deletions changedFiles
  author { __typename login }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

const pullNodeSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().default(''),
  url: z.string().nullable().default(null),
  /** 'OPEN' | 'CLOSED' | 'MERGED' */
  state: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  headRefName: z.string(),
  headRefOid: z.string().nullable().default(null),
  baseRefName: z.string(),
  additions: z.number().int().nonnegative().nullable().default(null),
  deletions: z.number().int().nonnegative().nullable().default(null),
  changedFiles: z.number().int().nonnegative().nullable().default(null),
  author: z.object({ __typename: z.string(), login: z.string() }).nullable().default(null),
  // An unexpected shape costs this PR its CI, not the whole list.
  commits: z
    .object({
      nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }) })),
    })
    .catch({ nodes: [] }),
});
type PullNode = z.infer<typeof pullNodeSchema>;

/** A bot's login the way `gh` itself prints it (`app/dependabot`). */
function authorLoginOf(author: PullNode['author']): string | null {
  if (author === null) return null;
  return author.__typename === 'Bot' ? `app/${author.login}` : author.login;
}

function ciOf(p: PullNode): CiStatus | null {
  return deriveCiStatus(p.commits.nodes[0]?.commit.statusCheckRollup?.state);
}

const pullPageSchema = z.object({
  pullRequests: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(
      pullNodeSchema.extend({
        reviewRequests: z
          .object({
            // Null for a reviewer the token can't see; a team comes back without a login.
            nodes: z.array(z.object({ requestedReviewer: z.object({ login: z.string().optional() }).nullable() })),
          })
          .catch({ nodes: [] }),
      }),
    ),
  }),
});

/** Small enough that a page stays far from GitHub's 10 s limit even with big PRs. */
const PULLS_PER_PAGE = 50;
/** 200 PRs; older ones are left out. */
const PULLS_MAX_PAGES = 4;

const OPEN_PULLS_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $first, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${PULL_FIELDS}
        reviewRequests(first: 100) { nodes { requestedReviewer { ... on User { login } } } }
      }
    }
  }
}`;

/**
 * Open PRs against this repo, newest first, a page at a time. One failed page
 * fails the list: a partial one would read as the missing PRs being closed.
 * Fork PRs are out of scope (a harder, deliberately deferred case) but not
 * filtered: one that targets this repo is handled like any other, since
 * head/base resolution only needs `headRefName` to name something git can
 * resolve.
 */
async function listOpenPulls(options: ForgeOptions & { login: string | null }): Promise<ListOpenPullsResult> {
  const { cwd, login } = options;
  const pulls: PullSummary[] = [];
  let after: string | null = null;
  for (let page = 0; page < PULLS_MAX_PAGES; page++) {
    const variables: string[] = ['-F', `first=${String(PULLS_PER_PAGE)}`, ...(after === null ? [] : ['-f', `after=${after}`])];
    const parsed = pullPageSchema.safeParse(await queryRepository(OPEN_PULLS_QUERY, variables, cwd));
    if (!parsed.success) {
      return { available: false, pulls: [], ...unavailableFields(await cliUnavailable('gh', cwd)) };
    }
    const { nodes, pageInfo } = parsed.data.pullRequests;
    for (const p of nodes) {
      const updatedAtMs = Date.parse(p.updatedAt);
      pulls.push({
        number: p.number,
        title: p.title,
        body: p.body ?? '',
        url: p.url,
        headRefName: p.headRefName,
        baseRefName: p.baseRefName,
        authorLogin: authorLoginOf(p.author),
        updatedAt: p.updatedAt,
        updatedAtUnix: Number.isFinite(updatedAtMs) ? Math.floor(updatedAtMs / 1000) : 0,
        isDraft: p.isDraft,
        additions: p.additions,
        deletions: p.deletions,
        changedFiles: p.changedFiles,
        ci: ciOf(p),
        headSha: p.headRefOid,
        reviewRequested: deriveReviewRequested(
          p.reviewRequests.nodes.map((r) => ({ login: r.requestedReviewer?.login })),
          login,
        ),
        reviewId: null,
        reviewStatus: null,
      });
    }
    if (!pageInfo.hasNextPage || pageInfo.endCursor === null) break;
    after = pageInfo.endCursor;
  }
  return { available: true, pulls };
}

const pullRefsSchema = z.object({
  headRefName: z.string(),
  baseRefName: z.string(),
});

/**
 * Resolve a single PR number to its `(headRefName, baseRefName)` — the pair
 * that lets `POST /api/reviews` create/find the review at `(repo,
 * headRefName)` with `baseRef` set to the PR's *real* base, not the repo
 * default (stacked PRs diff against their actual base). Returns
 * `null` on any failure (missing/unauthed `gh`, unknown PR number, or a
 * malformed response) — the route turns that into a `badRequest`, since
 * unlike the "detectors" use above, the caller explicitly asked for this
 * one PR and deserves to know it failed rather than silently getting `null`
 * folded into "no PR yet".
 */
async function resolvePr(prNumber: number, options: ForgeOptions): Promise<ResolvedPr | null> {
  const stdout = await runGh(['pr', 'view', String(prNumber), '--json', 'headRefName,baseRefName'], options.cwd);
  if (stdout === null) return null;
  try {
    const parsed = pullRefsSchema.safeParse(JSON.parse(stdout));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const mergedPrSchema = z.object({
  state: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullable().default(null),
  headRefOid: z.string(),
});

/**
 * The merge commit and head of a *merged* PR, for pinning the diff base of a
 * review opened after the merge. `null` for a PR that isn't merged, or on any
 * failure (missing/unauthed `gh`, unknown number, malformed response).
 */
async function viewMergedPrCommits(
  prNumber: number,
  options: ForgeOptions,
): Promise<MergedPrCommits | null> {
  const stdout = await runGh(['pr', 'view', String(prNumber), '--json', 'state,mergeCommit,headRefOid'], options.cwd);
  if (stdout === null) return null;
  try {
    const parsed = mergedPrSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success || parsed.data.state !== 'MERGED' || parsed.data.mergeCommit === null) return null;
    return { mergeCommit: parsed.data.mergeCommit.oid, headRefOid: parsed.data.headRefOid };
  } catch {
    return null;
  }
}

const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { ${PULL_FIELDS} }
  }
}`;

/**
 * One PR in full (description, state, CI, size) for the review's summary
 * card, in a single query. Any state, not just open. `null` on any
 * failure (missing/unauthed `gh`, unknown number, malformed response).
 */
async function viewPull(prNumber: number, options: ForgeOptions): Promise<PullDetail | null> {
  const repository = await queryRepository(PULL_QUERY, ['-F', `number=${String(prNumber)}`], options.cwd);
  const parsed = z.object({ pullRequest: pullNodeSchema }).safeParse(repository);
  if (!parsed.success) return null;
  const p = parsed.data.pullRequest;
  return {
    number: p.number,
    title: p.title,
    body: p.body ?? '',
    state: p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : p.isDraft ? 'draft' : 'open',
    authorLogin: authorLoginOf(p.author),
    baseRefName: p.baseRefName,
    ci: ciOf(p),
    additions: p.additions,
    deletions: p.deletions,
    changedFiles: p.changedFiles,
    url: p.url,
  };
}

const searchHitSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  /** `gh search` says 'open' | 'closed' | 'merged'; `gh pr view` says 'OPEN' | 'CLOSED' | 'MERGED'. */
  state: z.string(),
  isDraft: z.boolean().default(false),
  author: z.object({ login: z.string() }).nullable().default(null),
  updatedAt: z.string(),
  repository: z.object({ nameWithOwner: z.string() }).optional(),
});

function toSearchHit(raw: unknown, slug: string | undefined): PullSearchHit | null {
  const parsed = searchHitSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const hitSlug = slug ?? p.repository?.nameWithOwner;
  if (hitSlug === undefined) return null;
  const state = p.state.toLowerCase();
  const updatedAtMs = Date.parse(p.updatedAt);
  return {
    slug: hitSlug.toLowerCase(),
    number: p.number,
    title: p.title,
    state: state === 'merged' ? 'merged' : state === 'closed' ? 'closed' : p.isDraft ? 'draft' : 'open',
    authorLogin: p.author?.login ?? null,
    updatedAt: p.updatedAt,
    updatedAtUnix: Number.isFinite(updatedAtMs) ? Math.floor(updatedAtMs / 1000) : 0,
  };
}

const SEARCH_LIMIT = 50;
const SEARCH_FIELDS = 'number,title,state,author,updatedAt,isDraft';

/**
 * Search PRs of any state across `repos` (`slug` = `owner/name`, `cwd` = a
 * clone to run `gh` in). A number query asks each repo for that PR in
 * parallel (a repo without it just contributes nothing); anything else is
 * one `gh search prs`. `available: false` means `gh` can't be asked at all.
 */
async function searchPulls(
  query: string,
  repos: readonly { slug: string; cwd: string }[],
): Promise<SearchPullsResult> {
  const first = repos[0];
  if (first === undefined) return { available: true, pulls: [] };

  const numberMatch = /^#?(\d+)$/.exec(query);
  if (numberMatch !== null) {
    const outputs = await Promise.all(
      repos.map((r) =>
        runGh(['pr', 'view', numberMatch[1] ?? '', '--repo', r.slug, '--json', SEARCH_FIELDS], r.cwd, { quiet: true }),
      ),
    );
    const pulls: PullSearchHit[] = [];
    outputs.forEach((stdout, i) => {
      const repo = repos[i];
      if (stdout === null || repo === undefined) return;
      try {
        const hit = toSearchHit(JSON.parse(stdout), repo.slug);
        if (hit !== null) pulls.push(hit);
      } catch {
        // Malformed response: treat as not found.
      }
    });
    // Every repo failing is "not found" when `gh` works, "unavailable" when it doesn't.
    if (pulls.length === 0 && outputs.every((o) => o === null)) {
      const unavailable = await cliUnavailable('gh', first.cwd);
      return { available: unavailable === null, pulls, ...unavailableFields(unavailable) };
    }
    return { available: true, pulls };
  }

  const stdout = await runGh(
    [
      'search',
      'prs',
      ...repos.flatMap((r) => ['--repo', r.slug]),
      '--limit',
      String(SEARCH_LIMIT),
      '--json',
      `${SEARCH_FIELDS},repository`,
      '--',
      query,
    ],
    first.cwd,
  );
  if (stdout === null) {
    return { available: false, pulls: [], ...unavailableFields(await cliUnavailable('gh', first.cwd)) };
  }
  try {
    const raw: unknown = JSON.parse(stdout);
    if (!Array.isArray(raw)) return { available: true, pulls: [] };
    const pulls = raw.flatMap((item) => toSearchHit(item, undefined) ?? []);
    return { available: true, pulls };
  } catch {
    return { available: true, pulls: [] };
  }
}

const stackListItemSchema = z.object({
  number: z.number().int().positive(),
  open: z.boolean().default(true),
  base: z.object({ ref: z.string() }),
  pull_requests: z.array(
    z.object({
      number: z.number().int().positive(),
      state: z.string(),
      draft: z.boolean().default(false),
      merged_at: z.string().nullable().default(null),
      head: z.object({ ref: z.string() }),
    }),
  ),
});

/**
 * The repo's open stacked PRs, from GitHub's stacks API
 * (`GET /repos/{owner}/{repo}/stacks`, every page). A host or repo without
 * the feature answers with an error, and that is `null`: stacks are only
 * shown where GitHub has them, never guessed from base/head chains.
 * `pull_requests` comes bottom to top, the order the stack was built in.
 */
async function listStacks(options: ForgeOptions): Promise<StoredStack[] | null> {
  const stdout = await runGh(
    [
      'api',
      '--paginate',
      '--slurp',
      '-H',
      'X-GitHub-Api-Version: 2026-03-10',
      'repos/{owner}/{repo}/stacks?per_page=100',
    ],
    options.cwd,
    { quiet: true },
  );
  if (stdout === null) return null;
  try {
    // `--slurp` wraps the pages in one array.
    const pages = z.array(z.array(stackListItemSchema)).safeParse(JSON.parse(stdout));
    if (!pages.success) return null;
    return pages.data
      .flat()
      .filter((stack) => stack.open)
      .map((stack) => ({
        number: stack.number,
        baseRefName: stack.base.ref,
        pulls: stack.pull_requests.map((p) => ({
          number: p.number,
          headRefName: p.head.ref,
          state: p.merged_at !== null ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'draft' : 'open',
        })),
      }));
  } catch {
    return null;
  }
}

async function currentLogin(cwd: string): Promise<string | null> {
  const stdout = await runGh(['api', 'user', '--jq', '.login'], cwd);
  const login = stdout?.trim() ?? '';
  return login === '' ? null : login;
}

export const githubForge: Forge = {
  kind: 'github',
  cli: 'gh',
  setupHint: 'Check that `gh` is installed, authenticated (`gh auth status`), and the PR exists in this repo.',
  // GitHub keeps every PR's head here, open or not, even after its branch is deleted.
  pullHeadRef: (prNumber) => `refs/pull/${String(prNumber)}/head`,
  currentLogin,
  findOpenPrNumberForBranch,
  listOpenPulls,
  searchPulls,
  resolvePr,
  viewMergedPrCommits,
  viewPull,
  listStacks,
};
