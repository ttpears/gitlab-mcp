# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.1.2] - 2026-12-26

### Fixed
- Preserve the browser origin on OAuth consent submissions and allow the return to the selected web client after approval or denial. Remove any proxy overrides for the consent page's referrer and content security policies.

## [4.1.1] - 2026-12-26

### Changed
- Update ioredis to 6.2.0 and Hono to 4.13.28 in the lockfile.
- Refresh the Node 24 Alpine image pin, Node type definitions and tsx. Existing configuration and Redis data remain compatible.

## [4.1.0] - 2026-12-19

### Added
- Search project code, read bounded file excerpts with commit permalinks, and inspect project or file history. All three read-only tools expose structured results.
- Use the trace-code prompt to locate an implementation, verify source lines, and inspect history at a consistent commit.

### Fixed
- Preserve the configured GitLab path prefix on REST requests for self-managed installations.
- Use `projectPath` and `iid` for `update_merge_request` title and description changes when the GitLab `MergeRequestUpdateInput` schema exposes both fields.

### Security
- Refresh development-only `semver` to 6.3.2 and 7.8.6 to address range-parsing denial of service (GHSA-rfgr-cjwv-66j6) and keep the full dependency audit passing.
- Refresh locked `cross-spawn` to 7.1.2 to address Windows command/argument injection advisories in the MCP SDK dependency tree.
- Refresh development `glob` to 14.0.9 and `minimatch` to 11.0.13 (including their matcher dependency) to address pattern expansion, matching, and memory-exhaustion advisories without changing dependency major versions.

## [4.0.0] - 2026-10-31

### Security
- Atomically consume authorization codes, pending OAuth state, consent grants, and refresh tokens in memory and Redis; concurrent exchanges cannot reuse one-time credentials.
- Bind revocation to the owning client and invalidate the complete token family, including logout racing with refresh. Recheck configured GitLab group membership on refresh and fail closed on denial or upstream errors. Grants have a 30-day absolute lifetime.
- Require explicit approval of each MCP client after GitLab sign-in. Consent shows the client and exact redirect URI, escapes metadata, binds a CSRF nonce to an HttpOnly browser cookie, prevents replay, and disallows framing/scripts and caching.
- Encrypt Redis OAuth values with AES-256-GCM bound to the storage key/namespace. Hash opaque token keys; require an encryption key and TLS unless loopback or explicitly opted into a trusted private network.
- Bound HTTP sessions globally and per credential, request rates and concurrent HTTP work, queued GitLab requests and queue wait, buffered/decompressed response bytes, and in-memory OAuth state. Return clear overload/limit errors instead of allowing unbounded growth.
- Pin GitHub Actions to commit SHAs and Node/Redis images to verified digests. Exercise encrypted state and one-time consumption against real Redis in CI.
- Update development glob/minimatch through tested overrides to remove moderate-severity advisories; CI now gates moderate-or-higher findings across the full dependency tree as well as production. Five low-severity findings remain in Jest/deepmerge pending an upstream fix.

### Breaking changes
- Redis-backed OAuth requires `OAUTH_STORAGE_ENCRYPTION_KEY` (64 hex characters); non-loopback plaintext transport requires explicit `REDIS_ALLOW_INSECURE=true`. All OAuth users reconnect and sign in again after the namespace migration.
- New HTTP and outbound request limits apply by default. Large deployments can tune the documented limits; `GITLAB_MAX_CONCURRENCY=0` remains an explicit concurrency opt-out.
- GitLab login now includes a separate MCP-client consent screen, and refresh failures require reauthentication.

## [3.0.0] - 2026-10-31

### Breaking changes
- Require Node.js 22 or later (the published 2.2.4 package supported older runtimes). Docker uses Node.js 24 LTS.
- HTTP sessions are bound to the bearer credential used at initialization. Every request must carry that credential; changing or removing it returns HTTP 404 and requires reinitialization, including after OAuth refresh.
- Automatically retry reads only. GraphQL mutations and REST writes are sent once to avoid duplicate side effects after ambiguous network/server failures.

### Fixed
- Keep full GraphQL/REST response-body reads inside the request deadline and concurrency slot. Preserve timeout causes and propagate MCP cancellation through in-flight requests, queues, and retry backoff.
- Preserve structured REST errors, including status and retryability; honor numeric and HTTP-date `Retry-After` values and recognize native fetch network error causes.
- Bounded pagination honors its starting cursor, fails on missing connections or non-advancing cursors, and preserves continuation metadata.
- Handle SIGTERM as well as SIGINT, closing sessions and the HTTP listener before exiting.
- Refresh production dependencies and their lockfile to resolve the five audited vulnerable packages, including body-parser and Zod.

### Added
- Output schemas and runtime output validation for ten common project, user, issue, and merge-request tools, preserving their existing result shapes and additional fields.
- Real HTTP regression coverage for slow bodies, concurrency, cancellation, session isolation, credential rotation, termination, and output-schema discovery; retry, pagination, and GraphQL schema compatibility regressions.
- Weekly Dependabot checks for npm, GitHub Actions, and Docker. CI checks production advisories, release metadata consistency, and MCPB packaging; fork PRs skip privileged preview-image publishing.

### Changed
- Synchronize npm, lockfile, Claude plugin, changelog, and deployment examples for 3.0.0; replace the obsolete Compose build/credential example with the published image and current auth settings.

### Added
- Six structured GitLab Achievements tools: list, create, update, delete, award, and revoke. Support cursor pagination, optional recipient previews, exact username lookup, and numeric/global IDs (#51).
- Revoke awards by a specific award ID, or by group + achievement + username. Username lookup scans recipient pages and refuses ambiguous repeated awards or incomplete scans. Writes use the standard credential resolution and reject read-only fallback tokens.

### Fixed
- `execute_rest_write` now accepts JSON-encoded body strings without double-encoding them. Nested JSON object payloads are covered by an end-to-end regression test (#41).
- Tool validation and execution failures return MCP `isError` results; unknown tool names remain protocol errors. Empty REST responses serialize as `null` instead of producing invalid text content.
- HTTP CORS allows the `MCP-Protocol-Version` request header and no longer advertises a fixed protocol version for every response.

### Changed
- Object tool results include `structuredContent` alongside the existing JSON text.
- HTTP requests validate browser origins against localhost, `MCP_SERVER_URL`, and the new comma-separated `MCP_ALLOWED_ORIGINS` setting. Untrusted origins receive HTTP 403.
- OAuth authorization rejects resources other than this server, and bearer validation enforces the configured resource audience.
- Refresh dependencies, including MCP SDK 1.32, graphql-request 7, Express 5.2, Jest 30, Zod 4, ioredis 6, and TypeScript 7; correct GraphQL rate-limit header handling for the new client API.
- Use Zod 4 native JSON Schema conversion and SWC for Jest transforms, replacing zod-to-json-schema and ts-jest.
- Require Node.js 22 or later, test Node 22/24 in CI, and use Node 24 LTS in Docker.

## [2.2.4] - 2026-07-22

### Fixed
- **Release workflow no longer fails on `EBADENGINE`.** The `release` job pinned Node 20 then ran `npm install -g npm@latest`; current `npm@latest` (12.x) requires Node ≥22.22/24.15, so the step failed on every release since ~2.2.1 — breaking `npm publish` and GitHub Release creation (the independent `docker` job still published the image, masking it). The job now runs on Node 24 and pins `npm@^11`, which meets the OIDC trusted-publishing floor (≥11.5.1) without chasing a major that outpaces Node. No functional change to the server; this release also validates the fixed pipeline end-to-end.

## [2.2.3] - 2026-07-22

### Changed
- **Honest pagination guidance in list-tool schemas (descriptions only — no behavior change).** `fetchAll` advertised *"Fetch all pages up to 100 results"* but is bounded by `first` (default 20), so callers trusting it silently undercounted — e.g. merge-request throughput/totals stopped at ~20. The `fetchAll` description now states it fetches multiple pages up to `first` items (max 100) and is **not** exhaustive, and the `after` parameter documents the cursor loop (pass `pageInfo.endCursor`, repeat until `hasNextPage` is false) as the reliable path to complete results and accurate totals.

## [2.2.2] - 2026-07-10

### Fixed
- **Clients now recover automatically after a restart instead of wedging.** HTTP sessions are held in memory, so a redeploy wipes them; a client still holding an `Mcp-Session-Id` would get a generic `400` (GET/DELETE) or have its stale-id POST grafted onto a fresh transport, and never re-initialize — presenting as a total connector outage for that one user while everyone else was fine. Session routing is now spec-correct: an **unknown session id returns HTTP 404** (`code: -32001`) so a compliant client transparently starts a new session, and a session is created **only** for a POST carrying an `initialize` request (gated by the SDK's `isInitializeRequest`). Decision logic extracted into a pure, unit-tested `classifySessionRequest()`. (#49)

## [2.2.1] - 2026-07-09

### Fixed
- **HTTP session teardown no longer recurses into a stack overflow.** The `transport.onclose` handler closed the session's `Server` *before* removing the session from the tracking map. Because the SDK wires `server.close()` → `transport.close()` → `transport.onclose`, that re-entered the same handler with the session still present, recursing until `RangeError: Maximum call stack size exceeded` — emitting thousands of identical "Session … closed" log lines in a single instant and driving the "remaining sessions" counter negative. The handler is now an idempotent `closeHttpSession()` helper that deletes the session from the map first and returns immediately on any re-entrant call, so a session is torn down exactly once.

## [2.2.0] - 2026-06-28

### Added
- Five new MCP prompts, weighted toward team-activity workflows: `team-activity` (per-person activity across a group), `user-activity` (standup-style recap for a teammate), `triage-issues`, `project-health`, and `search-gitlab` — alongside the existing `explore-project`, `find-my-work`, `review-merge-request`.

### Changed
- **All prompt arguments are now optional** with graceful no-argument rendering. Previously `projectPath`/`mrIid` were `required: true`; clients like Claude Desktop could fail to attach a prompt at the brittle argument-collection step. Prompts now attach without input and instruct the model to ask for specifics when an argument is absent. The prompt handler is also data-driven (registry + per-prompt `render()`), and `GetPromptResult` includes a `description`.
- Genericized internal references in docs and CI comments for public open-source consumption.

### Added
- `GITLAB_OAUTH_ALLOWED_GROUPS` — restrict the brokered OAuth connector to members of the named GitLab groups (and their subgroups). The broker checks the authenticated user's group membership after GitLab login and returns `access_denied` to the client if they aren't a member of any allowed group. Empty/unset = any authenticated GitLab user (unchanged default).
- App-level cost guards (soft — they throttle, they don't reject): `GITLAB_MAX_CONCURRENCY` (default 16, `0` = unlimited) bounds concurrent in-flight requests to GitLab across all tools/users via a queueing semaphore at the single outbound chokepoint, protecting GitLab's rate limits and server memory on shared deployments. `GITLAB_ANALYTICS_MAX_PROJECTS` (default 500) caps the per-group analytics project fan-out and now logs when a scan is bounded (the result already exposed `projectsTruncated`). Deep data-mining stays available; the controls are opt-in tuning.
- `REDIS_URL` — back the OAuth broker state (DCR clients, pending flows, codes, tokens) with Redis instead of in-process memory. This lets the connector survive redeploys (users stay signed in) and run more than one replica behind a load balancer. Keys are namespaced by issuer host (override the base with `REDIS_KEY_PREFIX`), so multiple MCP servers can share one Redis while replicas of the same issuer share state. Unset = in-memory (unchanged default; fine for stdio/single-instance). The broker's storage now goes through an async `KvStore` abstraction (`InMemoryKvStore` / `RedisKvStore`).

## [2.0.1] - 2026-06-27

### Added
- `TRUST_PROXY` env var (HTTP mode): sets Express `trust proxy` so `req.ip` and the SDK OAuth endpoints' per-IP rate limiting use the real client IP from `X-Forwarded-For` when running behind a reverse proxy (traefik, nginx). Without it, every client shares the proxy's IP and the shared `/register` rate limit can lock everyone out. Accepts a hop count (`1`), boolean, or an Express trust-proxy string (e.g. `loopback, uniquelocal`). Unset → not trusted (unchanged default). Required for the swarm/traefik-hosted OAuth connector.

## [2.0.0] - 2026-06-27

### Added
- **OAuth 2.1 brokered authentication for remote hosting.** Set `GITLAB_MCP_OAUTH=true` (HTTP mode) and the server becomes its own OAuth Authorization Server in front of GitLab: it advertises Protected Resource Metadata (RFC 9728) and Authorization Server Metadata (RFC 8414), supports Dynamic Client Registration (RFC 7591), runs authorization-code + PKCE against both the MCP client and GitLab (dual-PKCE behind one fixed GitLab callback), and gates the MCP endpoints with bearer-token validation (401 + `WWW-Authenticate` → resource metadata). Each user signs in with their own GitLab identity; the server mints its own opaque bearer tokens and keeps the user's GitLab token server-side (no token passthrough). New env: `MCP_SERVER_URL`, `GITLAB_OAUTH_CLIENT_ID`, `GITLAB_OAUTH_CLIENT_SECRET`, `GITLAB_OAUTH_SCOPES`, `GITLAB_OAUTH_CALLBACK_PATH`. Implemented with the MCP SDK's `mcpAuthRouter` / `requireBearerAuth`.
- Test suite (Jest + ts-jest, ESM): covers config hardening flags, the escape-hatch credential gate, `execute_custom_query` mutation detection, and the full OAuth broker flow (DCR, dual-PKCE authorize, GitLab code exchange, bearer minting/verification). `npm test` previously ran nothing.

### Changed / Security
- **SSRF fix — host pinning.** `GITLAB_PIN_HOST` (default `true`) makes every request target the configured `GITLAB_URL`, ignoring any per-call/header `gitlabUrl`. Previously a caller could point the server at internal/metadata hosts via `X-GitLab-Url`. Set `GITLAB_PIN_HOST=false` to restore multi-instance behavior. **Breaking** for HTTP setups that relied on `X-GitLab-Url`.
- **Escape-hatch tools require per-user credentials by default.** `execute_custom_query`, `execute_rest_read`, and `execute_rest_write` no longer run on the shared `GITLAB_TOKEN` unless `GITLAB_ALLOW_SHARED_ESCAPE_HATCH=true`. **Breaking** for stdio/single-operator setups that used these with a shared token — set the flag to restore.
- **`execute_custom_query` write-gate can no longer be bypassed.** Mutations are detected by parsing the GraphQL document server-side and are always write-gated, regardless of the caller-supplied `requiresWrite` flag (which a caller could previously leave `false` to run a mutation on a read path).
- REST path segments (`iid`) are now URL-encoded, and `restRequest` rejects any resolved path that escapes `/api/v4` (defense-in-depth against path traversal).
- Per-user GraphQL client cache is now LRU-bounded (cap 500) instead of growing one client per distinct token forever.
- `search_issues` now caps `first` at `GITLAB_MAX_PAGE_SIZE` like every other list tool (previously uncapped).
- `get_projects` now defaults to a valid recency sort (`latest_activity_desc`); its `sort` doc previously advertised the invalid `UPDATED_DESC` (that enum is for issues/MRs, not projects).
- Server version is now read from `package.json` at runtime (was hardcoded `1.14.0`); the advertised MCP protocol version comes from the SDK constant instead of a hand-copied string.
- HTTP request logging no longer prints a request-body preview and is gated behind `NODE_ENV=development`; deduplicated the `/` and `/mcp` DELETE handlers; removed an unused import and a dead variable.
- Rewrote `.env.example`, which still documented the `GITLAB_AUTH_MODE` / `GITLAB_SHARED_ACCESS_TOKEN` env vars removed back in 1.14.0.

## [1.19.0] - 2026-05-21

### Added
- `execute_rest_read` and `execute_rest_write` tools — open-ended REST API escape hatches matching the existing `execute_custom_query` for GraphQL. Lets agents reach any `/api/v4` endpoint not covered by a dedicated tool (admin endpoints, repo files, pipeline test reports, etc.) instead of waiting for a curated tool PR. Split into two so the read variant is `readOnlyHint: true` / `requiresWrite: false` and the write variant is `requiresWrite: true` / `destructiveHint: true` — mirrors the GITLAB_TOKEN / GITLAB_READ_TOKEN separation and lets the MCP harness gate destructive calls. Path is validated to be `/api/v4`-relative (no host, no query string, no `..` traversal) before the request runs.
- `restRequest` now accepts `PATCH` in addition to `GET` / `POST` / `PUT` / `DELETE` — some GitLab REST endpoints (e.g. certain MR approval-rule routes) use PATCH.

### Changed
- Removed a no-op `startsWith('gid://')` ternary in `markAllTodosDone` that resolved to `params.targetId` in both branches. Functionally identical; just cleaner.

## [1.18.1] - 2026-05-21

### Fixed
- `list_my_todos` and `list_my_events` no longer reject the call when no per-request `userCredentials` are supplied. Both handlers had a guard that short-circuited the four-step token resolution in `getClient()`, so they failed with `requires user authentication — the to-do inbox is scoped to the caller` even when a valid `GITLAB_TOKEN` was configured. Same bug class as the 1.15.1 fix, which only patched the write tools. Reads now fall back to the env token like every other read tool. Per-call user credentials and HTTP `Authorization: Bearer` flows continue to work unchanged.

## [1.18.0] - 2026-05-21

### Fixed
- `mark_all_todos_done` no longer fails with `Field 'updatedIds' doesn't exist on type 'TodosMarkAllDonePayload'`. The shipped query selected a non-existent payload field on every GitLab instance; it now selects `todos { id state }` (the actual payload shape) and returns the list of updated todos.
- `list_my_todos` `groupPath` / `projectPath` filters now actually filter. The previous implementation passed path strings as the value of the `groupId` / `projectId` arguments (which expect `[ID!]` node GIDs, not paths), causing GitLab to silently ignore the filter and return every todo. Paths are now resolved to GIDs via `group(fullPath:)` / `project(fullPath:)` before the todos query runs.
- `list_my_todos` `target` selection now uses the `Todoable` interface plus inline fragments. Todos targeting `WorkItem`, `Commit`, `AlertManagement::Alert`, etc. previously came back as empty objects; they now return `__typename`, `name`, and `webUrl` from the interface.

### Added
- `list_my_todos` exposes `authorIds`, `isSnoozed`, and `sort` filters that already exist on the GitLab schema but weren't surfaced.
- `list_my_todos` response now includes `targetUrl` (direct deep link to the todo target), `note { id body }` (the comment that triggered mention/directly-addressed todos), and `snoozedUntil` — schema-guarded so older self-hosted GitLab instances that lack the fields still work.
- `mark_all_todos_done` accepts optional scoping args (`groupPath`, `projectPath`, `action`, `type`, `authorIds`, `targetId`) so callers can mark a subset of pending todos done — matching `TodosMarkAllDoneInput`. With no args it still marks every pending todo as before.

## [1.17.0] - 2026-05-21

### Changed
- MCPB (Claude Desktop) bundle now allows write access. The single PAT
  field is mapped to `GITLAB_TOKEN`, so users can supply a `read_api`-scoped
  token for read-only access or an `api`-scoped token to enable writes
  (`create_issue`, `create_merge_request`, etc.). Bundle display name
  changed from "GitLab (community, read-only)" to "GitLab (community)" and
  the manifest `user_config` field was renamed `gitlab_read_token` →
  `gitlab_token`. Existing installs will prompt to re-enter the PAT on
  upgrade because of the renamed config key.

## [1.16.0] - 2026-05-21

### Added
- Todo management tools: `list_my_todos`, `mark_todo_done`, `mark_all_todos_done`, `restore_todo`. Wraps GitLab's GraphQL `currentUser.todos` query and `todoMarkDone` / `todosMarkAllDone` / `todoRestore` mutations. Schema-introspection fallback drops unsupported filters on older self-hosted GitLab and surfaces a `_warning` field in the response.

## [1.15.2] - 2026-05-07

### Added

- MCPB (Claude Desktop / MCP Bundle) build. `npm run build:mcpb`
  produces `gitlab-mcp-community-${VERSION}.mcpb` — a self-contained
  zip with `manifest.json` + pruned `node_modules/`. The Release
  workflow now attaches the bundle to each GitHub Release alongside
  the existing npm and GHCR artifacts, so users can install via
  one-click drag-and-drop into Claude Desktop. The bundle ships as
  **read-only** (`GITLAB_READ_TOKEN` only) and is labeled
  "GitLab (community, read-only)" to disambiguate from GitLab Inc.'s
  first-party MCP server. Users who need write access should install
  via npm or GHCR.

## [1.15.1] - 2026-05-07

### Fixed

- Write tools (`create_merge_request`, `create_issue`, `update_issue`,
  `delete_issue`, `update_merge_request`, `manage_pipeline`, `create_note`,
  `delete_note`, `update_note`, `create_broadcast_message`,
  `update_broadcast_message`, `delete_broadcast_message`, and the
  `requiresWrite` branch of `execute_custom_query`) no longer reject the
  request when no per-call `userCredentials` are supplied. They now fall
  back to `GITLAB_TOKEN` exactly as documented — a handler-level guard
  was short-circuiting the four-step token resolution in `getClient()`,
  so writes failed with "User authentication is required…" even when a
  full-access env token was configured. Reads were unaffected. Per-call
  user credentials and HTTP `Authorization: Bearer` flows continue to
  work unchanged. Fixes #32.

## [1.15.0] - 2026-04-27

### Added

- `analytics_group_summary` tool: aggregated activity summary for an entire
  group (optionally including subgroups) over a time window. Returns
  per-action totals plus breakdowns by project, by contributor, and by day.
  Group-scoped sibling of `analytics_user_summary`.
- `get_issue_context` tool: bundles issue body, notes, related/closing merge
  requests, and linked issues into a single call. Replaces 4–5 fan-out tool
  calls per investigation.
- `get_merge_request_context` tool: bundles MR body, notes, commits, pipelines,
  reviewers, and closes-issues into a single call.
- `search_notes` tool: full-text search across issue and merge request
  comments via REST `/search?scope=notes`. NOTE: self-hosted GitLab requires
  Advanced Search (Elasticsearch) enabled for this scope.
- README badges for CI status, monthly npm downloads, and GHCR container image.

### Removed

- Smithery.ai integration. The `smithery.yaml` config still referenced
  `GITLAB_AUTH_MODE=hybrid`, which 1.14.0 removed as a breaking change, so
  Smithery deployments were already broken. Drops the `@smithery/sdk` dev
  dependency, the `createMcpServer` default export, the `configSchema` export,
  the `/.well-known/mcp-config` HTTP endpoint, and the 17 MB committed
  `.smithery/index.cjs` build artifact.

## [1.14.1] - 2026-04-27

### Fixed

- `delete_issue` now uses the REST API (`DELETE /projects/:id/issues/:iid`)
  instead of a GraphQL mutation. GitLab's GraphQL schema does not expose a
  `destroyIssue` mutation, so the 1.14.0 implementation failed with
  `DestroyIssueInput isn't a defined input type` against any GitLab instance.

## [1.14.0] - 2026-04-27

### Removed

- **BREAKING:** `GITLAB_AUTH_MODE` environment variable. The three-way enum
  (`shared` / `per-user` / `hybrid`) is replaced by two role-named env vars.
- **BREAKING:** `GITLAB_SHARED_ACCESS_TOKEN` environment variable. Renamed
  to either `GITLAB_TOKEN` (full access) or `GITLAB_READ_TOKEN` (read-only)
  depending on intent.

### Added

- `GITLAB_TOKEN` env var: full-access fallback used for both reads and writes
  when no per-call user credentials are present.
- `GITLAB_READ_TOKEN` env var: read-only fallback. Writes are always rejected
  against this token; per-call user credentials are required for writes.
- `delete_issue` tool: destroy an issue by project path + IID.
- `delete_note` tool: destroy a comment on an issue or merge request.
- `update_note` tool: edit the body of an existing comment.
- Container image published to `ghcr.io/ttpears/gitlab-mcp` on every release tag,
  for `linux/amd64` and `linux/arm64`.
- Project logo at `assets/logo.svg`, surfaced via the plugin manifest and README.
- This `CHANGELOG.md`.

### Changed

- `serverInfo.name` bumped from `gitlab-mcp-server` to `GitLab` for nicer
  display in client UIs.
- README rewritten around three concrete deployment shapes: solo Claude Code,
  LibreChat with a read-only service account, and LibreChat strict per-user.
- `Dockerfile` now builds from the repo source instead of self-cloning at
  build time. Adds `EXPOSE 8008`, a real `/health` healthcheck, and runtime
  ENV defaults so `docker run -p 8008:8008 ghcr.io/ttpears/gitlab-mcp` works
  out of the box.

### Migration

| Before (≤1.13.x) | After (1.14.0) |
|---|---|
| `GITLAB_AUTH_MODE=hybrid` + `GITLAB_SHARED_ACCESS_TOKEN=…` | `GITLAB_READ_TOKEN=…` |
| `GITLAB_AUTH_MODE=shared` + `GITLAB_SHARED_ACCESS_TOKEN=…` | `GITLAB_TOKEN=…` |
| `GITLAB_AUTH_MODE=per-user` (no shared token) | (set neither env var) |

Setting both `GITLAB_TOKEN` and `GITLAB_READ_TOKEN` is now a startup error.

Old env vars trigger a deprecation warning at startup and are otherwise ignored.

---

## Older releases

For releases before 1.14.0 see the
[GitHub releases page](https://github.com/ttpears/gitlab-mcp/releases).

[Unreleased]: https://github.com/ttpears/gitlab-mcp/compare/v4.1.2...HEAD
[4.1.2]: https://github.com/ttpears/gitlab-mcp/releases/tag/v4.1.2
[4.1.1]: https://github.com/ttpears/gitlab-mcp/releases/tag/v4.1.1
[4.1.0]: https://github.com/ttpears/gitlab-mcp/releases/tag/v4.1.0
[1.15.0]: https://github.com/ttpears/gitlab-mcp/releases/tag/v1.15.0
[1.14.1]: https://github.com/ttpears/gitlab-mcp/releases/tag/v1.14.1
[1.14.0]: https://github.com/ttpears/gitlab-mcp/releases/tag/v1.14.0
