# Joinery architecture

Joinery is a local-first code review app. A Bun server does everything
expensive: git, worktrees, Agent SDK runs, language servers and SQLite. A
browser app talks to it over HTTP and a WebSocket. This file lists the rules
the code depends on. The code itself is the reference for everything else.

```
apps/server    Bun + Hono + bun:sqlite: git, engine, agent runs, LSP, event bus
apps/web       Vite + React 19 + Tailwind v4 + Base UI, @pierre/diffs and @pierre/trees
apps/cli       `joinery`, a thin client over the HTTP API (`--json` everywhere), ships SKILL.md
packages/core  zod schemas shared by all three
```

- The server listens on `127.0.0.1:7317` only. It uses a bearer token in `data/token` (mode 0600).
- All state lives in `data/` inside the app, or `JOINERY_DATA_DIR`, never in dot-folders. `data/` is gitignored; never `git add -f` it.
- Agents reach the app through the CLI, the HTTP API and `SKILL.md`. There is no MCP server for outside agents.
- macOS and linux, plus Windows from a source checkout (no release build or background service; `data/token`'s mode 0600 is not enforced there, so it relies on the folder's ACL).

## Reviews

- **A review is `(repo, branch)`**, not a PR and not a directory.
  - A PR attaches to an existing review later as metadata, and adds the `pr` revision.
  - A review of detached work starts as `(repo, sha)` and adopts a branch when one points into its history.
- **Revisions:**
  - `working`: the live tree, including untracked files. It exists only while the branch is checked out somewhere.
  - `head`: the branch's committed tip.
  - `pr`: the PR's head.
  - Each one diffs against `merge-base(origin/<baseRef>, rev)`.
  - Comparisons are always three-dot. Two-dot shows your own commits as deletions.
- **Where code comes from:**
  - If the branch is checked out (in any worktree, wherever it lives), we attach to that directory in place.
  - Otherwise everything renders from the object store (`diff`, `cat-file --batch`, `grep` on a SHA). We never create a checkout just to look at code.
  - `refs/review/<id>` pins the reviewed commit so it survives GC.
- **Our checkouts are caches, never state:**
  - Agent runs with no attached root get a detached worktree under `data/worktrees/`, keyed by `(repo, sha)`. They are swept after an hour unused, or as soon as the branch gets a newer commit.
  - Language servers get detached checkouts under `data/worktrees/lsp/`.
  - Deleting any of them costs one rebuild.
- **A review never holds a branch.** Every worktree we create is `--detach`, so nothing Joinery does can block you or an agent from checking out a branch.
- **Never touch worktrees we didn't create:**
  - No `git worktree prune`, which is global and destroys moved worktrees.
  - No repair, move or remove on someone else's worktree.
  - Cleanup of our own is scoped: delete the directory, then delete exactly our `$GIT_COMMON_DIR/worktrees/<name>` entry.
- **Paths are compared as realpaths.** Git reports `/private/tmp`, not `/tmp`.
- Worktrees are found with `git worktree list --porcelain`, never by scanning the disk.

## The engine (`apps/server/src/engine`)

- **The sorted file list is the state:**
  - Each entry is `{ path, status, old_blob, new_blob }`, plus the base and head SHAs.
  - Change detection compares the new list with the old one; the set difference is the delta.
  - There is no digest, no snapshot protocol and no cache invalidation.
  - Pierre's `cacheKey` is the blob SHA, so new content always gets a new key. Do not write invalidation code.
- **Detectors and ticks:**
  - There are two recursive watches (the attached root and `$GIT_COMMON_DIR`) plus one remote poll per repo (`repoPoller.ts`).
  - Event payloads are ignored. Any signal just schedules a debounced tick (150 ms trailing, 1 s ceiling).
  - A tick is root resolution, then `git status --porcelain=v2 --branch`, then one `hash-object` over the dirty paths. It stops early if the list is unchanged.
  - The remote poll also fetches the default branch; otherwise the base silently drifts as main moves.
- **Revisions and mid-operation states:**
  - All three revisions are kept warm, and each detector rebuilds only the revisions it can affect. Switching revision is a cache read.
  - During a rebase, merge, cherry-pick or bisect, the engine holds the last good list and shows a chip instead of flapping.
- **One writer:**
  - Base and head are decided only in `engine/reviewState.ts` and stored in `review_state` and `repo_state`.
  - Homebase and the API only read them.
  - Every write bumps a version and publishes `topic.changed` after commit.
- **Serialization:** there is one actor per review and ticks run one at a time.
- **Read-only observer:**
  - Every git call sets `GIT_OPTIONAL_LOCKS=0`, so we never take `index.lock`. Don't drop it to make `status` faster.
  - Our only writes are `worktree add --detach` under `data/worktrees`, `checkout --detach` inside our own checkouts, `update-ref refs/review/*`, and scoped removal of our own registry entries.
  - Every other git call goes through the read-only allowlist in `git/run.ts`.
- **Never automatic:**
  - Never switch revision automatically. Remote movement shows a chip.
  - Never auto-scroll. Updates restore a `(path, side, line)` anchor, not a pixel offset.
  - A scroll the reader starts (⌘⇧-click to a definition, stepping its jump history) isn't automatic. Jumps keep the same kind of anchor.
  - Never resolve, delete or hide a thread.
  - Refresh is staged ("N files updated · Refresh"), never applied under the cursor.
- **Remote ahead (`0 N`) and diverged states get a loud banner.** Reviewing stale code is the worst failure.
  - Your own push isn't remote movement: while `origin/<branch>` is exactly the head, the not-yet-refetched PR ref is treated as stale (in sync), and the repo is polled at once so it catches up.
- **Transport (`WS /api/events`):**
  - Clients `watch` topics: `home`, `repo:<id>` and `review:<id>`.
  - `topic.changed` carries only a version; the client refetches through the normal API.
  - A review topic also streams file lists (tagged by revision), `root.rebound`, `thread.*` and `run.*`.
  - The browser never polls. Reconnecting just asks for the list again.
- **Open PRs** are polled as one list per repo (`repo_state`), description and link included, so a review opened from it has its PR at once.
  - GitHub's list is paged GraphQL that asks only for each head's rolled-up CI state. Never fetch the individual checks for a list: on a big repo that runs past GitHub's 10 s limit.
  - A PR the list doesn't have is read directly when its review opens (`readPullNow`), outside the poll queue.
  - A failed list keeps the last good one and backs off for timed rounds only; a kick (opening, focusing, refreshing) always asks. A kick during a round runs another right after it.
  - Failed CLI calls are logged with their stderr, unless the caller expects them to fail.
- **Stacked PRs** come only from a forge that reports them (GitHub's stacks API, `forge.listStacks`), stored with the repo's pulls. Never inferred from base/head chains; a host without the feature is re-asked hourly.
- **Forges:** everything host-specific sits behind one `Forge` seam (`git/forge/`, picked by `forgeFor(repo)`). Nothing outside that module calls `gh`/`glab`/`gt` or hard-codes `refs/pull/`. Gitea calls pass the instance (`--host`) and the `owner/name` path explicitly, from the origin, rather than relying on `gt`'s repo discovery.

## Threads, viewed state, reading order

- **Comments are local only.** SQLite is the only record, and nothing is posted to GitHub.
  - So threads can sit on any line, including uncommitted code, and they survive rebases.
  - `joinery threads --markdown` is the way to share a review.
- **Thread anchors:**
  - An anchor is `(path, side, line range, blob SHA, hash of ±3 context lines)`.
  - When the blob changes, the thread relocates by context hash. If that fails, it is marked `outdated` and kept. A thread is never deleted because the code moved.
  - Re-anchoring writes back only for the review's persisted revision. Other revisions project positions at read time (`GET /threads?rev=`).
- **Viewed state:** `file_viewed` is keyed by `(review, path, blob_sha)`, so a changed file un-views itself.
- **Renames:** a rename rewrites `thread.path` and `file_viewed.path` in the same transaction.
- **Reading order:**
  - Agent-generated, one per review. Regenerating replaces it.
  - There is no step-level progress; progress is per-file viewed checks.
  - The file tree is static (changed files only) and never reorders to follow the reading order.

## Agents (`apps/server/src/agent`)

- **Runs:**
  - The request returns at once with a `running` run.
  - Progress goes out as `run.started`, `run.activity` and `run.ended`.
  - A run's messages are stored in `agent_event` for inspection (`joinery run <id>`).
  - One run per thread at a time; otherwise concurrency is unlimited, and nothing triggers an agent automatically.
- **Sessions (`sessions.ts`):**
  - One session per thread: a follow-up resumes the thread's session with only what is new, instead of starting over.
  - A server restart resumes each in-flight run from its own session, at the last point with no tool call left waiting. A run with nothing saved to resume is marked `error`.
  - Transcripts live in `data/sessions/<review>/` through the SDK's `sessionStore`. The CLI's own copy under its config dir is deleted after each run. The config dir itself is never moved: the user's login lives there.
  - A resumed session is told when the head or any changed file moved since its last turn (`codeKey`), so it re-reads rather than answering from stale reads.
  - Sessions are a cache, like agent worktrees: a thread whose session is gone starts a fresh one. Archiving or deleting a review cancels its runs and deletes its sessions, and the settings page can clear them all while no run is going.
- **One cached prefix (`reviewContext.ts`):**
  - Every run kind is offered the same tools and the same system prompt, so all runs of a review share the prompt cache's tools-and-system prefix. What a kind may call is `canUseTool`'s job, never the tool list's.
  - The reading order submits its plan through `set_reading_order`, not structured output, which would add a tool of its own.
  - The prompt opens with the review context in a fixed order (repo, branch, base, PR, changed files, reading-order steps), then the run's task.
- **The agent is read-only and has no shell:**
  - `disallowedTools` includes `Write`, `Edit`, `NotebookEdit` and `Bash`.
  - `canUseTool` allows only `Read`/`Grep`/`Glob` inside the run's `cwd`, plus the in-process `joinery` tools the run kind may use (`tools.ts`, thin wrappers over the HTTP routes, scoped to the run's review) and the read-only git tools (`gitTools.ts`).
  - Everything else, including tools the SDK adds later, is denied.
  - Every run sets `permissionMode: 'default'`. Left out, Claude Code may start in auto mode, where a classifier approves calls instead of `canUseTool`.
- **Models:** the pickers list what the local Claude Code reports (`supportedModels()`, cached in `cache_entry`), as family aliases (`opus`, `fable`, ...). A run starts on the exact model the alias resolves to. Nothing hard-codes a model version.
- **Settings:**
  - `settingSources: []`, so the reviewed repo's `.claude` settings can't grant tools.
  - `cwd` is the attached root, or else a cached agent worktree.

## Rendering (`apps/web`)

- **Diff view:**
  - There is one Pierre `CodeView` per review, never one `FileDiff` per file.
  - Items keep a stable identity. A content change mutates the item in place and bumps `version`.
  - Never call `parsePatchFiles` during render.
- **Highlighting and themes:**
  - `cacheKey` is the blob SHA everywhere.
  - Highlighting runs in a worker pool, and the pool owns the diff theme (`setRenderOptions`).
  - All 75 themes load lazily.
- **Data loading:**
  - The file list ships first, and per-file patches load on demand.
  - Blob reads are always batched into one `cat-file --batch`.
- **Previews:**
  - Images (SVG included) show both sides rendered; markdown can switch from its diff to the rendered file. The choice is per file, for the session.
  - A preview is still the file's `CodeView` item: a one-line stub diff whose only annotation is file-level (`lineNumber: 0`), with the stub line squashed by CSS (never `display: none`: `CodeView` won't measure an item with a zero-height line). `holdPreviewsByTop` keeps that line from being the scroll anchor. Never a second view beside `CodeView`.
  - Markdown documents (a pull request's description, a previewed file) render the HTML in them. It is anyone's text, so `rehype-sanitize` (GitHub's allow-list) always runs after `rehype-raw`. Comments and agent notes show HTML as text.
  - Previews are view-only. A previewed item carries no thread annotations; they come back with the diff.
  - Image bytes come from `GET /api/reviews/:id/blob`, ETagged by blob SHA and cached client-side by it. They are the reviewed repo's content, so the route serves them inert (`nosniff`, a sandboxing CSP) and the app shows them only through `<img>`, never inline. Over 10 MB waits for a click.
- **Large files:**
  - Binary files are stubs, unless they have a preview.
  - Binary files without a preview, files over 2,000 lines or 500 KB, and generated or vendored files start collapsed.
  - Submodules are ignored.
- **Budget:** on a 300-file review, the file list renders in under 200 ms and the first visible file is highlighted in under 500 ms. Anything that makes either number worse is a regression.
- **UI conventions:** see `CLAUDE.md`.
