# Stack Conventions

**This file is the single place that pins the project's tech stack.** The reviewer agents, the workflow rule, and `create-pr` all read their stack-specific conventions from here. When reusing this base config on a project with a different stack, edit **only this file** — the workflow, skills, and agents stay unchanged.

## Assumed stack

- TypeScript (strict) on Cloudflare Workers (`workerd`) and Node.js ≥ 22, ESM (`"type": "module"`, `module: NodeNext`)
- MCP server: `@modelcontextprotocol/server` + `@modelcontextprotocol/core` (`McpServer`, `createMcpHandler` serving MCP `2026-07-28` + `2025-11-25` `legacy: 'stateless'`, Skills over MCP SEP-2640 via `@modelcontextprotocol/server/ext/skills`) over Hono (Web-Standard `Request`/`Response` natively on Workers and via `@hono/node-server` in Node)
- Validation: Zod v4 (`zod@^4`) — for env vars, tool input schemas, and tool output schemas
- Auth: MCP OAuth (Supabase issuer, `jose` for JWT verification, `has_publisher_team` claim for role-filtered `tools/list`, Cloudflare Workers `ratelimits` bindings on `/oauth/*` when translator is enabled) or per-request `X-Presscart-API-Token` header when OAuth is disabled
- Tests: built-in `node:test` + `node:assert/strict`, run via `npm test` (unit/integration/PBT across `src/**/*.test.ts` and `cloudflare/*.test.ts`) and `npm run test:worker` (real `workerd` Miniflare smoke gate bundling `cloudflare/worker.ts` with `esbuild` under production `wrangler.jsonc` flags)
- Dev: `tsx` (`npm run dev`) · Build: `tsc` → `dist/` · Typecheck: `npm run check`
- Deploy: Native stateless Cloudflare Worker (`cloudflare/worker.ts`, `cloudflare/runtime.ts`, `wrangler.jsonc` with `workers_dev: false`, `ratelimits`, and Stage 1 inert `McpContainer` export retained for rollback safety until Stage 2 retirement) · Release: semantic-release from Conventional Commits (enforced by commitlint + husky)

## Project layout

- `cloudflare/` — Native Cloudflare Worker entrypoint (`worker.ts`, `runtime.ts`, `env.d.ts`) serving `createHttpApp` directly on `workerd`, plus Stage 1 rollback-retained container helpers (`forwarding.ts`, `readiness.ts`, removed in Stage 2); typechecked with `@cloudflare/workers-types` (`cloudflare/tsconfig.json`) and Node test types (`cloudflare/tsconfig.test.json`), deployed with `wrangler.jsonc`.
- `src/http.ts` — Node.js entrypoint (`@hono/node-server`): env resolution, Host validation, listen, signals, token-cache cleanup timer.
- `src/http-app.ts` — `createHttpApp`: Hono app, stateless dual-era `createMcpHandler` endpoints (`/mcp` + enabled directory profiles), OAuth wiring, Server Card (`/mcp/server-card` and `/.well-known/mcp/server-card.json`), per-request `ctx.waitUntil` PostHog flush barrier.
- `src/http-path.ts` — Single undecoded raw-pathname classifier enforcing literal exact-path directory routes and canonical tolerance.
- `src/runtime-config.ts` — Shared runtime configuration builder (`resolveRuntimeConfig`) used by both Node and Cloudflare Workers.
- `src/server.ts` — MCP server assembly (`createPresscartMcpServerWithSkills`, `createDirectoryMcpServer`, role-filtered `tools/list`, `cacheHints`, `staticToolsListCache`, exchange completion tracker).
- `src/skills/` — Persona-scoped in-memory Skills over MCP (`SKILL.md` playbooks via `memorySkillFiles`) and canonical `/mcp` server instructions.
- `src/api.ts` — `PresscartApiClient` (Web-Standard `fetch` wrapper around the Presscart backend API) and `PresscartApiError`.
- `src/env.ts` — Zod-validated environment (`parseEnv`, lazy `getProcessEnv()` / `env` proxy; never parses `process.env` at module import time in Workers). Never read `process.env` directly elsewhere.
- `src/tools/` — one file per domain (`campaigns.ts`, `comments.ts`, …), each exporting `register<Domain>Tools(server, options)`, aggregated in `src/tools/index.ts`. Shared schema fragments in `schemas.ts` (`uuidSchema`, `paginationSchema`, `sortSchema`, `teamSlugSchema`), shared tool annotations in `metadata.ts`, and all 86 canonical tool `outputSchema` definitions in `output-schemas.ts`.
- `src/directory/` — directory profile policy, allowlisting result builders, strict `z.strictObject` output schemas, and Stage A directory tools.
- `src/utils/` — Web-Standard cross-cutting helpers (`tool-context.ts`, `tool-result.ts`, `errors.ts`, `query-filters.ts`, `sensitive-fields.ts`, `base64.ts`, `crypto.ts`, `network.ts`, …; zero `node:*` imports so `src/` bundles cleanly for `workerd`).
- ESM rules: relative imports carry the `.js` extension; use `import type` for type-only imports; named exports everywhere (except the Cloudflare Worker default export in `cloudflare/worker.ts`).

## MCP tool conventions

- Register with `server.registerTool(name, { title, description, inputSchema, outputSchema, annotations }, handler)` using Zod v4 `z.object(...)` input schemas and `CANONICAL_TOOL_OUTPUT_SCHEMAS.<tool>` output schemas.
- Tool names and input fields are `snake_case`, mirroring the backend API (`list_comments`, `article_id`).
- Reuse shared schema fragments from `tools/schemas.ts` (`paginationSchema`, `sortSchema`, `teamSlugSchema`, `uuidSchema`) by spreading them into `inputSchema`; add `.describe()` to any non-obvious field.
- Pick the annotation set from `tools/metadata.ts` that matches the operation: `readOnlyTool`, `additiveWriteTool`, `updateTool`, or `replaceTool` (destructive).
- Handler shape, in order: `requirePermission(extra, options, 'domain.action')` → `createPresscartApiClient(extra, options)` → call the API (build query strings with `appendQueryFilters`) → return `jsonResult(response)`.
- Descriptions are written for LLM callers: state prerequisites ("requires article_id; call a listing tool first"), point to sibling tools, and discourage redundant calls. Treat description quality as part of the contract.

## Error handling & security

- Backend errors surface through `PresscartApiError` and are mapped by `formatServerError` — auth failures become `Unauthorized`, 5xx becomes a generic unavailable message. Never leak raw backend error bodies or tokens to MCP clients.
- Strip or mask sensitive fields in responses via `utils/sensitive-fields.ts` rather than ad hoc deletes.
- All configuration enters through `src/env.ts` (`parseEnv` / `resolveRuntimeConfig`); new env vars get a Zod schema entry and, if secret, stay out of git (`.env` is ignored).

## TypeScript quality

- No `any` — use `unknown` plus narrowing or a Zod parse.
- Strict null checks respected; no non-null assertions to silence the compiler.
- Zod v4 canonical output schemas use `z.looseObject(...)` when the backend may add fields; directory output schemas use `z.strictObject(...)`.

## Testing conventions

- Tests are colocated `*.test.ts` files next to the module under test, using `node:test` and `node:assert/strict` — not Vitest/Jest.
- `src/env.ts` parses lazily on first access; tests that rely on `env` / `getProcessEnv()` should set required env vars before calling code that reads them (or pass explicit `parseEnv(...)` / `runtimeEnv` config).
- Mock at the network boundary only: stub `globalThis.fetch` (or spin up a loopback `node:http` mock server), capture calls, and restore the original in `finally`. Never mock the MCP SDK, Zod, or internal utils — let real registration and validation run.
- Exercise tools through their registered handlers (fake server harness or real `McpServer` / `createMcpHandler`) and assert on the actual request: URL pathname, query params, method, and body.
- `npm run check`, `npm test`, `npm run test:worker`, and `npm run build` must all pass before a PR.
